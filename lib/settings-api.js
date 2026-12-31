import { log, logError, readJsonBody, sendJson } from "./util.js";
import { listAdapterTypes } from "./adapters/registry.js";

const VERSION = "0.8.1";

function maskAgent(agent) {
  const config = agent && typeof agent.config === "object" ? { ...agent.config } : {};
  const hasToken = typeof config.token === "string" && config.token !== "";
  if (typeof config.token === "string" && config.token !== "") config.token = "";
  return {
    id: agent.id,
    name: agent.name,
    type: agent.type,
    config,
    ...(hasToken ? { hasToken: true } : {}),
    ...(agent.disabled === true ? { disabled: true } : {}),
  };
}

function maskedConfig(config) {
  const all = config?.all?.() ?? {};
  const agents = Array.isArray(config?.get?.("agents")) ? config.get("agents") : [];
  return { ...all, agents: agents.map(maskAgent) };
}

function agentList(config, adapter) {
  const agents = Array.isArray(config?.get?.("agents")) ? config.get("agents") : [];
  const statusList = adapter?.agentsStatus?.() || [];
  const types = listAdapterTypes();
  return agents.map((agent) => {
    const status = statusList.find((item) => item.id === agent.id);
    const meta = types.find((item) => item.type === agent.type);
    const caps = status?.capabilities || (meta ? Object.keys(meta.capabilities || {}).filter((key) => meta.capabilities[key] === true) : []);
    return {
      ...maskAgent(agent),
      typeName: status?.typeName || meta?.name || agent.type,
      available: status ? status.available === true : false,
      canSend: status ? status.canSend === true : false,
      capabilities: caps,
      active: Boolean(status) && agent.disabled !== true,
    };
  });
}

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
    config: maskedConfig(config),
    agents: agentList(config, adapter),
    agentTypes: listAdapterTypes(),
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
              sendJson(res, 200, { ok: true, config: maskedConfig(config) });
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
              if (Array.isArray(body?.agents)) adapter?.refresh?.();
              onConfig?.(next);
              sendJson(res, 200, { ok: true, config: maskedConfig(config), agents: agentList(config, adapter) });
            } catch (error) {
              logError("settings.config", error);
              sendJson(res, 400, { ok: false, code: "CONFIG_INVALID", message: error instanceof Error ? error.message : "配置保存失败" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/adapters",
          handler: wrap((_req, res) => {
            sendJson(res, 200, { ok: true, adapters: listAdapterTypes() });
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents",
          handler: wrap(async (req, res) => {
            if (req.method === "GET") {
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), agentTypes: listAdapterTypes() });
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
            const incoming = body?.agent && typeof body.agent === "object" ? body.agent : body;
            if (!incoming || typeof incoming !== "object") {
              sendJson(res, 400, { ok: false, code: "AGENT_REQUIRED", message: "缺少智能体配置" });
              return;
            }
            const current = Array.isArray(config.get("agents")) ? config.get("agents") : [];
            const id = typeof incoming.id === "string" ? incoming.id.trim() : "";
            const existing = current.find((agent) => agent.id === id);
            const nextAgent = {
              id: incoming.id,
              name: incoming.name,
              type: incoming.type,
              config: incoming.config && typeof incoming.config === "object" ? { ...incoming.config } : incoming.config,
              ...(incoming.disabled === true ? { disabled: true } : {}),
            };
            // A blank token field in the edit form keeps the stored token.
            if (existing && existing.type === nextAgent.type && nextAgent.config && typeof nextAgent.config === "object"
              && !nextAgent.config.token && existing.config?.token) {
              nextAgent.config.token = existing.config.token;
            }
            const next = existing
              ? current.map((agent) => (agent.id === id ? nextAgent : agent))
              : [...current, nextAgent];
            try {
              await config.update({ agents: next });
              adapter?.refresh?.();
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), agentTypes: listAdapterTypes(), message: "智能体已保存" });
            } catch (error) {
              sendJson(res, 400, { ok: false, code: "AGENT_INVALID", message: error instanceof Error ? error.message : "智能体配置无效" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents/delete",
          handler: wrap(async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch {
              sendJson(res, 400, { ok: false, code: "BAD_JSON", message: "请求体不是合法 JSON" });
              return;
            }
            const id = typeof body?.id === "string" ? body.id : "";
            const current = Array.isArray(config.get("agents")) ? config.get("agents") : [];
            const next = current.filter((agent) => agent.id !== id);
            if (next.length === current.length) {
              sendJson(res, 404, { ok: false, code: "AGENT_NOT_FOUND", message: "智能体不存在" });
              return;
            }
            try {
              await config.update({ agents: next });
              adapter?.refresh?.();
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), message: "智能体已删除" });
            } catch (error) {
              sendJson(res, 400, { ok: false, code: "AGENT_INVALID", message: error instanceof Error ? error.message : "删除失败" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents/toggle",
          handler: wrap(async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch {
              sendJson(res, 400, { ok: false, code: "BAD_JSON", message: "请求体不是合法 JSON" });
              return;
            }
            const id = typeof body?.id === "string" ? body.id : "";
            const current = Array.isArray(config.get("agents")) ? config.get("agents") : [];
            if (!current.some((agent) => agent.id === id)) {
              sendJson(res, 404, { ok: false, code: "AGENT_NOT_FOUND", message: "智能体不存在" });
              return;
            }
            const next = current.map((agent) => (agent.id === id
              ? { ...agent, ...(body.disabled === true ? { disabled: true } : { disabled: false }) }
              : agent));
            try {
              await config.update({ agents: next });
              adapter?.refresh?.();
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), message: body.disabled === true ? "已停用" : "已启用" });
            } catch (error) {
              sendJson(res, 400, { ok: false, code: "AGENT_INVALID", message: error instanceof Error ? error.message : "操作失败" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents/test",
          handler: wrap(async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch {
              sendJson(res, 400, { ok: false, code: "BAD_JSON", message: "请求体不是合法 JSON" });
              return;
            }
            const type = typeof body?.type === "string" ? body.type : "";
            const rawConfig = body?.config && typeof body.config === "object" ? { ...body.config } : {};
            const id = typeof body?.id === "string" ? body.id : "";
            const current = Array.isArray(config.get("agents")) ? config.get("agents") : [];
            const existing = current.find((agent) => agent.id === id && agent.type === type);
            if (existing?.config?.token && !rawConfig.token) rawConfig.token = existing.config.token;
            const result = await adapter.testAgent({ type, config: rawConfig });
            sendJson(res, result.ok ? 200 : 400, result);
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
