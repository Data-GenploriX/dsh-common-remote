import { log, logError, readJsonBody, sendJson } from "./util.js";
import { listAdapterTypes } from "./adapters/registry.js";

const VERSION = "1.0.0";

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

const TOKEN_SOURCE_FIELDS = ["url", "tokenFile", "tokenPath"];

function sourceValue(config, key) {
  const value = config && typeof config === "object" ? config[key] : undefined;
  return typeof value === "string" ? value.trim() : "";
}

function hasStoredToken(config) {
  return Boolean(
    config
    && typeof config === "object"
    && typeof config.token === "string"
    && config.token.trim() !== "",
  );
}

function sameTokenSource(left, right) {
  return TOKEN_SOURCE_FIELDS.every((key) => sourceValue(left, key) === sourceValue(right, key));
}

function agentTypeOf(agent) {
  if (!agent || typeof agent !== "object") return "";
  if (typeof agent.type === "string" && agent.type.trim() !== "") return agent.type.trim();
  return typeof agent.backend === "string" ? agent.backend.trim() : "";
}

/**
 * Merge a stored secret into an incoming agent config:
 * - a non-empty incoming token wins;
 * - clearToken:true drops the stored token and is never persisted;
 * - a blank token keeps the stored one only for the same type and identical
 *   connection source (url / tokenFile / tokenPath);
 * - changing the source while a stored token exists requires a new token, so
 *   a masked edit can never silently point the old secret at a new host.
 */
function mergeAgentConfig({ config, existing, type }) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return config;
  const next = { ...config };
  const clearToken = next.clearToken === true;
  delete next.clearToken;
  const incomingToken = typeof next.token === "string" ? next.token.trim() : "";
  if (incomingToken !== "") {
    next.token = incomingToken;
    return next;
  }
  delete next.token;
  if (clearToken) return next;
  const existingConfig = existing && typeof existing.config === "object" ? existing.config : {};
  if (!hasStoredToken(existingConfig)) return next;
  // A type change never carries the old secret over.
  if (!existing || existing.type !== type) return next;
  if (!sameTokenSource(existingConfig, next)) {
    throw Object.assign(new Error("连接地址或令牌来源已变更，请重新填写令牌"), { code: "TOKEN_REQUIRED" });
  }
  next.token = existingConfig.token;
  return next;
}

async function refreshAdapter(adapter, label) {
  try {
    await adapter?.refresh?.();
  } catch (error) {
    // Saving the config already succeeded; a failed rebuild must not turn that
    // into a failed save or lose the stored settings.
    logError(label, error);
  }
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
          auth: "required",
          handler: wrap((_req, res) => {
            sendJson(res, 200, status());
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/pairing/rotate",
          auth: "required",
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
          auth: "required",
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
          auth: "required",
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
              const patch = body && typeof body === "object" ? { ...body } : {};
              const hasAgents = Array.isArray(patch.agents);
              if (hasAgents) {
                const current = Array.isArray(config.get("agents")) ? config.get("agents") : [];
                const existingById = new Map(current.map((agent) => [agent.id, agent]));
                patch.agents = patch.agents.map((incoming) => {
                  if (!incoming || typeof incoming !== "object") return incoming;
                  const id = typeof incoming.id === "string" ? incoming.id.trim() : incoming.id;
                  const nextAgent = { ...incoming };
                  nextAgent.config = mergeAgentConfig({
                    config: incoming.config,
                    existing: existingById.get(id),
                    type: agentTypeOf(incoming),
                  });
                  return nextAgent;
                });
              }
              const next = await config.update(patch);
              if (hasAgents) await refreshAdapter(adapter, "settings.configRefresh");
              onConfig?.(next);
              sendJson(res, 200, { ok: true, config: maskedConfig(config), agents: agentList(config, adapter) });
            } catch (error) {
              logError("settings.config", error);
              sendJson(res, 400, {
                ok: false,
                code: error?.code === "TOKEN_REQUIRED" ? "TOKEN_REQUIRED" : "CONFIG_INVALID",
                message: error instanceof Error ? error.message : "配置保存失败",
              });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/adapters",
          auth: "required",
          handler: wrap((_req, res) => {
            sendJson(res, 200, { ok: true, adapters: listAdapterTypes() });
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents",
          auth: "required",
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
            try {
              nextAgent.config = mergeAgentConfig({
                config: nextAgent.config,
                existing,
                type: typeof nextAgent.type === "string" ? nextAgent.type.trim() : nextAgent.type,
              });
              const next = existing
                ? current.map((agent) => (agent.id === id ? nextAgent : agent))
                : [...current, nextAgent];
              await config.update({ agents: next });
              await refreshAdapter(adapter, "settings.agentsRefresh");
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), agentTypes: listAdapterTypes(), message: "智能体已保存" });
            } catch (error) {
              if (error?.code === "TOKEN_REQUIRED") {
                sendJson(res, 400, { ok: false, code: "TOKEN_REQUIRED", message: error.message });
              } else {
                logError("settings.agents", error);
                sendJson(res, 400, { ok: false, code: "AGENT_INVALID", message: error instanceof Error ? error.message : "智能体配置无效" });
              }
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents/delete",
          auth: "required",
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
              await refreshAdapter(adapter, "settings.agentsRefresh");
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), message: "智能体已删除" });
            } catch (error) {
              sendJson(res, 400, { ok: false, code: "AGENT_INVALID", message: error instanceof Error ? error.message : "删除失败" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents/toggle",
          auth: "required",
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
              await refreshAdapter(adapter, "settings.agentsRefresh");
              sendJson(res, 200, { ok: true, agents: agentList(config, adapter), message: body.disabled === true ? "已停用" : "已启用" });
            } catch (error) {
              sendJson(res, 400, { ok: false, code: "AGENT_INVALID", message: error instanceof Error ? error.message : "操作失败" });
            }
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/agents/test",
          auth: "required",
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
            const id = typeof body?.id === "string" ? body.id.trim() : "";
            const clearToken = rawConfig.clearToken === true;
            delete rawConfig.clearToken;
            const incomingToken = typeof rawConfig.token === "string" ? rawConfig.token.trim() : "";
            if (incomingToken !== "") {
              rawConfig.token = incomingToken;
            } else {
              delete rawConfig.token;
            }
            const current = Array.isArray(config.get("agents")) ? config.get("agents") : [];
            const existing = current.find((agent) => agent.id === id && agent.type === type);
            // Only reuse a stored token when the id, type, and every connection
            // source match; never send it to a caller-supplied new URL.
            if (incomingToken === "" && !clearToken && existing
              && hasStoredToken(existing.config) && sameTokenSource(existing.config, rawConfig)) {
              rawConfig.token = existing.config.token;
            }
            const result = await adapter.testAgent({ type, config: rawConfig });
            sendJson(res, result.ok ? 200 : 400, result);
          }),
        });

        register({
          kind: "exact",
          path: "/remote/api/push/test",
          auth: "required",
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
