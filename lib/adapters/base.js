/**
 * Common contract for an agent backend. A backend subclass implements this
 * interface; routing, settings and the PWA never branch on a backend name.
 *
 * A configured agent = one adapter instance + one fixed conversation
 * (`config.sessionId`). New backends only need to:
 *   1. subclass AgentAdapter,
 *   2. declare static `type` / `meta` (name, configSchema, capabilities),
 *   3. implement static `normalizeConfig` and the conversation methods,
 *   4. register the class in `./registry.js`.
 */
export class AgentAdapter {
  static type = "";

  static meta = {
    type: "",
    name: "",
    description: "",
    configSchema: [],
    capabilities: {},
  };

  /** Validate and normalize one agent's `config` object; null when invalid. */
  static normalizeConfig() {
    return null;
  }

  constructor({ agentId = "", agentName = "", config = {}, host = {} } = {}) {
    this.agentId = agentId;
    this.agentName = agentName;
    this.config = config && typeof config === "object" ? config : {};
    this.host = host && typeof host === "object" ? host : {};
    this.onMessage = null;
    this.onRunState = null;
  }

  get type() {
    return this.constructor.type;
  }

  get meta() {
    return this.constructor.meta;
  }

  get capabilities() {
    return this.constructor.meta.capabilities || {};
  }

  get sessionId() {
    return typeof this.config.sessionId === "string" ? this.config.sessionId : "";
  }

  async start() {}

  async stop() {}

  available() {
    return false;
  }

  canSend() {
    return this.available();
  }

  async listThreads() {
    return { ok: true, source: this.type, threads: [] };
  }

  async getThread(threadId) {
    return { ok: false, code: "THREAD_NOT_FOUND", message: `会话不存在：${threadId}` };
  }

  async getMessages() {
    return [];
  }

  async sendUserMessage() {
    throw Object.assign(new Error("该适配器不支持发送消息"), { code: "NOT_SUPPORTED" });
  }

  async cancel() {
    return { ok: false, code: "NOT_SUPPORTED", message: "该适配器不支持取消" };
  }

  async testConnection() {
    if (!this.available()) return { ok: false, message: "服务不可用" };
    const result = await this.getThread(this.sessionId);
    if (result?.ok) return { ok: true, message: "连接正常" };
    return { ok: false, message: result?.message || "连接失败" };
  }
}

/** Enabled capability names as a plain array (safe for JSON frames). */
export function capabilityList(capabilities) {
  return Object.keys(capabilities || {}).filter((key) => capabilities[key] === true);
}
