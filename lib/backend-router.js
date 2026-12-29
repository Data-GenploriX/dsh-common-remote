/**
 * Routes thread operations to the backend that owns the session. DSH sessions
 * and OpenClaw sessions look the same to ThreadService/ws-hub; only the id
 * namespace and the configured agent list decide where a call goes.
 */
export class BackendRouter {
  constructor({ config, dsh, openclaw }) {
    this.config = config;
    this.dsh = dsh;
    this.openclaw = openclaw;
  }

  agents() {
    const agents = this.config?.get?.("agents");
    return Array.isArray(agents) ? agents : [];
  }

  backendOf(threadId) {
    const agent = this.agents().find((entry) => entry && entry.sessionId === threadId);
    return agent?.backend === "openclaw" ? this.openclaw : this.dsh;
  }

  available() {
    try {
      return this.dsh?.available?.() === true || this.openclaw?.available?.() === true;
    } catch {
      return false;
    }
  }

  canSend() {
    try {
      return this.dsh?.canSend?.() === true || this.openclaw?.canSend?.() === true;
    } catch {
      return false;
    }
  }

  async listThreads(options = {}) {
    const threads = [];
    const dshAgents = this.agents().filter((agent) => agent && agent.backend === "dsh");
    if (dshAgents.length > 0 && this.dsh) {
      try {
        const result = await this.dsh.listThreads(options);
        if (result?.ok && Array.isArray(result.threads)) threads.push(...result.threads);
      } catch (error) {
        // A broken DSH list must not hide working OpenClaw agents.
      }
    }
    if (this.openclaw) {
      try {
        const result = await this.openclaw.listThreads(options);
        if (result?.ok && Array.isArray(result.threads)) threads.push(...result.threads);
      } catch (error) {
        // Same for OpenClaw.
      }
    }
    return { ok: true, source: "merged", threads };
  }

  getThread(threadId, options) {
    return this.backendOf(threadId).getThread(threadId, options);
  }

  getMessages(threadId) {
    return this.backendOf(threadId).getMessages(threadId);
  }

  sendUserMessage(threadId, payload) {
    return this.backendOf(threadId).sendUserMessage(threadId, payload);
  }

  cancel(threadId) {
    return this.backendOf(threadId).cancel(threadId);
  }
}
