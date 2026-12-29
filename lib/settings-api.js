import { log, logError, readJsonBody, sendJson } from "./util.js";

const VERSION = "0.6.0";

function statusPayload({ server, pairing, store, adapter, config, push, threads }) {
  let pairingStatus;
  try {
    pairingStatus = pairing.status();
  } catch (error) {
    logError("settings.pairingStatus", error);
    pairingStatus = { code: "------", createdAt: 0, expiresAt: 0, remainingMs: 0 };
  }

  return {
    ok: true,
    version: VERSION,
    server: typeof server === "function" ? server() : { listening: false },
    pairing: pairingStatus,
    devices: store.publicDevices(),
    adapter: adapter?.available?.() ?? null,
    config: config?.all?.() ?? {},
    push: push?.status?.() ?? { configured: false, subscriptions: 0, devices: 0 },
    context: threads?.injectionStatus?.() ?? { enabled: true, injected: 0, lastAt: 0 },
    serverTime: Date.now(),
  };
}

function sameOriginRequest(req) {
  try {
    const site = req.headers["sec-fetch-site"];
    if (typeof site === "string" && site !== "" && site !== "same-origin" && site !== "none") {
      return false;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "") {
      const parsed = new URL(origin);
      const host = req.headers.host;
      if (typeof host !== "string" || parsed.host !== host) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function wrap(handler) {
  return async (req, res) => {
    try {
      if (!sameOriginRequest(req)) {
        sendJson(res, 403, { ok: false, code: "ORIGIN_REJECTED", message: "请求来源不允许" });
        return;
      }
      await handler(req, res);
    } catch (error) {
      logError("settings.handler", error);
      sendJson(res, 500, { ok: false, code: "INTERNAL", message: "设置接口处理失败" });
    }
  };
}

/**
 * Register the same-origin settings API on the DSH GUI webserver. The PWA
 * server on 127.0.0.1:3210 is intentionally not used by the settings page:
 * the GUI lives on a different port, so the DSH webserver avoids CORS and
 * keeps the pairing code on the already-authenticated desktop origin.
 */
export function registerSettingsApi(ctx, { server, pairing, store, adapter, config, push, threads, onRevoke, onConfig }) {
  try {
    if (typeof ctx?.inject !== "function") {
      log("ctx.inject unavailable; settings API disabled");
      return;
    }
    ctx.inject(["webServer"], (httpCtx) => {
      try {
        const webServer = httpCtx.get("webServer");
        if (!webServer || typeof webServer.register !== "function") {
          log("webServer unavailable; settings API disabled");
          return;
        }

        const status = () => statusPayload({ server, pairing, store, adapter, config, push, threads });

        const register = (route) => {
          try {
            webServer.register(route);
          } catch (error) {
            logError(`settings.register(${route.path})`, error);
          }
        };

        register({
          kind: "exact",
          path: "/remote/api/status",
          handler: wrap((_req, res) => {
            sendJson(res, 200, status());
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/pairing/rotate",
          handler: wrap(async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
              return;
            }
            pairing.rotate();
            sendJson(res, 200, status());
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/devices/revoke",
          handler: wrap(async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch (error) {
              sendJson(res, 400, { ok: false, code: "BAD_JSON", message: "请求体不是合法 JSON" });
              return;
            }
            const id = typeof body.id === "string" ? body.id : "";
            if (!id) {
              sendJson(res, 400, { ok: false, code: "DEVICE_ID_REQUIRED" });
              return;
            }
            const found = store.revokeDevice(id);
            if (!found) {
              sendJson(res, 404, { ok: false, code: "DEVICE_NOT_FOUND" });
              return;
            }
            try {
              onRevoke?.(id);
            } catch (error) {
              logError("settings.onRevoke", error);
            }
            sendJson(res, 200, status());
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/config",
          handler: wrap(async (req, res) => {
            if (req.method === "GET") {
              sendJson(res, 200, { ok: true, config: config?.all?.() ?? {} });
              return;
            }
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "GET, POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch {
              sendJson(res, 400, { ok: false, code: "BAD_JSON", message: "请求体不是合法 JSON" });
              return;
            }
            try {
              const next = await config.update(body || {});
              onConfig?.(next);
              sendJson(res, 200, { ok: true, config: next });
            } catch (error) {
              logError("settings.config", error);
              sendJson(res, 400, { ok: false, code: "CONFIG_INVALID", message: "配置保存失败" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/push/test",
          handler: wrap(async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
              return;
            }
            const result = await push.test();
            sendJson(res, result.ok ? 200 : 400, result);
          }),
        });

        log("settings API registered at /remote/api/*");
      } catch (error) {
        logError("settings.inject", error);
      }
    });
  } catch (error) {
    logError("settings.registerSettingsApi", error);
  }
}
