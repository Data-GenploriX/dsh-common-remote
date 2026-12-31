import { getAdapterClass } from "./adapters/registry.js";
import { capabilityList } from "./adapters/base.js";
import { logError } from "./util.js";

/**
 * Builds one adapter instance per configured agent and routes thread
 * operations by the adapter's fixed `config.sessionId`. No backend type is
 * named here: adding an adapter is a registry entry, not a router change.
 */
export class BackendRouter {
  constructor({ config, host = {} } = {}) {
    this.config = config;
    this.host = host;
    this.hooks = { onMessage: null, onRunState: null };
    this.instances = [];
    this.bySession = new Map();
    this.generation = 0;
    this.rebuildSeq = 0;
    this.rebuildChain = Promise.resolve();
    this.stopped = false;
    // The initial build is synchronous so the router is usable right away.
    this.build();
  }

  agents() {
    const agents = this.config?.get?.("agents");
    return Array.isArray(agents) ? agents : [];
  }

  setHooks({ onMessage = null, onRunState = null } = {}) {
    this.hooks = { onMessage, onRunState };
  }

  /** Stop an old adapter's events from reaching the router hooks again. */
  detach(instance) {
    try { instance.adapter.onMessage = null; } catch { /* ignore */ }
    try { instance.adapter.onRunState = null; } catch { /* ignore */ }
  }

  build() {
    this.instances = [];
    this.bySession = new Map();
    const generation = ++this.generation;
    for (const agent of this.agents()) {
      if (!agent || agent.disabled === true) continue;
      const cls = getAdapterClass(agent.type);
      if (!cls) {
        logError("adapter.type", new Error(`未知适配器类型: ${agent.type}`));
        continue;
      }
      let adapter;
      try {
        adapter = new cls({ agentId: agent.id, agentName: agent.name, config: agent.config, ...this.host });
      } catch (error) {
        logError("adapter.create", error);
        continue;
      }
      adapter.onMessage = (threadId, message) => {
        if (this.generation !== generation) return;
        try { this.hooks.onMessage?.(threadId, message); } catch (error) { logError("adapter.onMessage", error); }
      };
      adapter.onRunState = (threadId, state) => {
        if (this.generation !== generation) return;
        try { this.hooks.onRunState?.(threadId, state); } catch (error) { logError("adapter.onRunState", error); }
      };
      const meta = cls.meta || {};
      const entry = {
        agent,
        adapter,
        type: agent.type,
        meta,
        capabilities: capabilityList(meta.capabilities),
        generation,
      };
      this.instances.push(entry);
      const sessionId = agent.config?.sessionId;
      if (typeof sessionId === "string" && sessionId !== "") this.bySession.set(sessionId, entry);
      try { Promise.resolve(adapter.start?.()).catch((error) => logError("adapter.start", error)); } catch { /* ignore */ }
    }
  }

  /**
   * Rebuild from the current config. Old hooks are detached synchronously;
   * old adapters are stopped before new ones are created. Rebuilds are
   * serialized so a slow stop cannot interleave with a newer refresh.
   */
  rebuild() {
    const seq = ++this.rebuildSeq;
    this.generation += 1;
    for (const instance of this.instances) this.detach(instance);
    const run = this.rebuildChain.then(async () => {
      const previous = this.instances;
      this.instances = [];
      this.bySession = new Map();
      for (const instance of previous) {
        this.detach(instance);
        try { await instance.adapter.stop?.(); } catch (error) { logError("adapter.stop", error); }
      }
      // A newer rebuild (or stop) superseded this one while awaiting stop.
      if (seq === this.rebuildSeq && !this.stopped) this.build();
    });
    this.rebuildChain = run.catch(() => {});
    return run;
  }

  refresh() {
    return this.rebuild();
  }

  async stop() {
    this.stopped = true;
    this.rebuildSeq += 1;
    this.generation += 1;
    for (const instance of this.instances) this.detach(instance);
    const run = this.rebuildChain.then(async () => {
      const previous = this.instances;
      this.instances = [];
      this.bySession = new Map();
      for (const instance of previous) {
        this.detach(instance);
        try { await instance.adapter.stop?.(); } catch (error) { logError("adapter.stop", error); }
      }
    });
    this.rebuildChain = run.catch(() => {});
    await run;
  }

  entryForThread(threadId) {
    return typeof threadId === "string" ? this.bySession.get(threadId) || null : null;
  }

  typeForThread(threadId) {
    return this.entryForThread(threadId)?.type || null;
  }

  capabilitiesForThread(threadId) {
    return this.entryForThread(threadId)?.capabilities || [];
  }

  decorateThread(thread) {
    if (!thread || typeof thread.id !== "string") return thread;
    const entry = this.entryForThread(thread.id);
    if (!entry) return thread;
    const typeName = entry.meta?.name || entry.type;
    return {
      ...thread,
      type: entry.type,
      backend: entry.type,
      typeName,
      adapterName: typeName,
      agentId: entry.agent.id,
      agentName: entry.agent.name,
      title: entry.agent.name,
      capabilities: entry.capabilities,
    };
  }

  available() {
    try {
      return this.instances.some((instance) => instance.adapter.available?.() === true);
    } catch {
      return false;
    }
  }

  canSend() {
    try {
      return this.instances.some((instance) => instance.adapter.canSend?.() === true);
    } catch {
      return false;
    }
  }

  agentsStatus() {
    return this.instances.map((instance) => ({
      id: instance.agent.id,
      name: instance.agent.name,
      type: instance.type,
      typeName: instance.meta?.name || instance.type,
      sessionId: instance.agent.config?.sessionId || "",
      available: instance.adapter.available?.() === true,
      canSend: instance.adapter.canSend?.() === true,
      capabilities: [...instance.capabilities],
    }));
  }

  async listThreads(options = {}) {
    const threads = [];
    for (const instance of this.instances) {
      try {
        const result = await instance.adapter.listThreads(options);
        if (result?.ok && Array.isArray(result.threads)) {
          for (const thread of result.threads) {
            threads.push(this.decorateThread({
              ...thread,
              id: typeof thread.id === "string" && thread.id !== "" ? thread.id : instance.agent.config?.sessionId,
            }));
          }
        }
      } catch (error) {
        // One broken backend must not hide the other agents.
        logError(`adapter.listThreads(${instance.type})`, error);
      }
    }
    threads.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
    return { ok: true, source: "adapters", threads };
  }

  async getThread(threadId, options) {
    const entry = this.entryForThread(threadId);
    if (!entry) return { ok: false, code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体" };
    const result = await entry.adapter.getThread(threadId, options);
    if (!result?.ok) return result;
    return { ...result, thread: this.decorateThread(result.thread || { id: threadId }) };
  }

  async getMessages(threadId) {
    const entry = this.entryForThread(threadId);
    if (!entry) return [];
    return entry.adapter.getMessages(threadId);
  }

  async sendUserMessage(threadId, payload) {
    const entry = this.entryForThread(threadId);
    if (!entry) {
      throw Object.assign(new Error("该会话不属于已配置的智能体"), { code: "THREAD_NOT_FOUND" });
    }
    return entry.adapter.sendUserMessage(threadId, payload);
  }

  async cancel(threadId) {
    const entry = this.entryForThread(threadId);
    if (!entry) return { ok: false, code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体" };
    return entry.adapter.cancel(threadId);
  }

  /** Instantiate a temporary adapter from unsaved settings and probe it. */
  async testAgent({ type, config } = {}) {
    const cls = getAdapterClass(type);
    if (!cls) return { ok: false, code: "ADAPTER_UNKNOWN", message: "未知的适配器类型" };
    const normalized = cls.normalizeConfig(config);
    if (!normalized) return { ok: false, code: "CONFIG_INVALID", message: "适配器配置无效" };
    let adapter;
    try {
      adapter = new cls({ type, config: normalized, ...this.host });
    } catch (error) {
      return { ok: false, code: "ADAPTER_ERROR", message: error instanceof Error ? error.message : String(error) };
    }
    try {
      const result = await adapter.testConnection?.();
      if (result && typeof result === "object") {
        return {
          ok: result.ok === true,
          ...(result.ok === true || typeof result.code !== "string" || result.code === "" ? {} : { code: result.code }),
          message: result.message || "",
        };
      }
      return { ok: result === true, message: result === true ? "连接正常" : "连接失败" };
    } catch (error) {
      return { ok: false, code: "ADAPTER_ERROR", message: error instanceof Error ? error.message : String(error) };
    } finally {
      try { await adapter.stop?.(); } catch { /* ignore */ }
    }
  }
}
