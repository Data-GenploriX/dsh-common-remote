import { hostMessageIdFor, messageId, textBlocksOf, textFromBlocks } from "./messages.js";
import { log, logError, nowMs } from "./util.js";

const WORKER_MS = 1000;
const MAX_HISTORY_MESSAGES = 120;
const MAX_HISTORY_BYTES = 48 * 1024;
const MAX_OPEN_THREADS = 500;
const MAX_CLIENT_MAP = 1000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

class SendRateLimiter {
  constructor({ limit = 20, windowMs = 60_000 } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  allow(deviceId) {
    if (typeof deviceId !== "string" || deviceId === "") return true;
    const now = nowMs();
    const times = (this.hits.get(deviceId) || []).filter((time) => now - time < this.windowMs);
    if (times.length >= this.limit) {
      this.hits.set(deviceId, times);
      return false;
    }
    times.push(now);
    this.hits.set(deviceId, times);
    if (this.hits.size > 128) {
      for (const [id, entries] of this.hits) {
        const kept = entries.filter((time) => now - time < this.windowMs);
        if (kept.length === 0) this.hits.delete(id);
        else this.hits.set(id, kept);
      }
    }
    return true;
  }
}

function sessionIdFrom(session) {
  if (!session || typeof session !== "object") return undefined;
  const candidates = [session.id, session.header?.id, session.session?.header?.id, session.session?.id];
  for (const value of candidates) {
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * Approval detail text. DSH 0.4 passes `displayReason` as a localized record
 * (`{ en, "zh-CN", ... }`), older versions passed a plain string.
 */
function approvalDetailFrom(req) {
  const display = req?.displayReason;
  if (typeof display === "string" && display.trim() !== "") return display.trim();
  if (display && typeof display === "object") {
    for (const key of ["zh-CN", "zh", "en"]) {
      const text = display[key];
      if (typeof text === "string" && text.trim() !== "") return text.trim();
    }
    for (const text of Object.values(display)) {
      if (typeof text === "string" && text.trim() !== "") return text.trim();
    }
  }
  if (typeof req?.reason === "string" && req.reason.trim() !== "") return req.reason.trim();
  return "该操作需要你的确认。";
}

function errorResult(code, message) {
  return { ok: false, code, message };
}

function cleanThreadId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : "";
}

function cleanClientMsgId(value) {
  return typeof value === "string" && value.length >= 8 && value.length <= 200 ? value : "";
}

export class ThreadService {
  constructor({ ctx, adapter, outbox, attachments, unread, config, approvalTimeoutMs }) {
    this.ctx = ctx;
    this.adapter = adapter;
    this.outbox = outbox;
    this.attachments = attachments;
    this.unread = unread;
    this.config = config;
    this.broadcast = undefined;
    this.sendToThread = undefined;
    this.disposers = [];
    this.started = false;
    this.worker = undefined;
    this.queues = new Map();
    this.openCounts = new Map();
    this.knownThreads = new Set();
    this.replying = new Set();
    this.externalReplying = new Set();
    this.cancelling = new Set();
    this.streams = new Map();
    this.hostToClient = new Map();
    this.approvals = new Map();
    this.sessionAllows = new Set();
    this.notifier = undefined;
    this.foregroundCheck = undefined;
    this.pendingInjection = new Map();
    this.lastSkip = null;
    this.injectedTurns = new Set();
    this.injectionCount = 0;
    this.lastInjectionAt = 0;
    this.sendLimiter = new SendRateLimiter();
    const configured = Number(process.env.DSH_REMOTE_APPROVAL_TIMEOUT_MS || DEFAULT_APPROVAL_TIMEOUT_MS);
    this.approvalTimeoutMs = Number.isFinite(configured) && configured >= 1000 && configured <= 600_000
      ? Math.floor(configured)
      : DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  /** How long the phone gets to answer before the desktop answerer is consulted. */
  phoneGraceMs() {
    try {
      const raw = Number(this.config?.get?.("phoneApprovalGraceMs"));
      if (!Number.isFinite(raw)) return 4000;
      return Math.min(30_000, Math.max(0, Math.floor(raw)));
    } catch {
      return 4000;
    }
  }

  setBroadcast(fn) {
    this.broadcast = fn;
  }

  setSendToThread(fn) {
    this.sendToThread = fn;
  }

  setNotifier(fn) {
    this.notifier = fn;
  }

  setForegroundCheck(fn) {
    this.foregroundCheck = fn;
  }

  isForeground(threadId) {
    try {
      if (typeof this.foregroundCheck === "function") return this.foregroundCheck(threadId) === true;
    } catch (error) {
      logError("threads.foregroundCheck", error);
    }
    return this.isOpen(threadId);
  }

  injectionStatus() {
    return {
      enabled: this.config?.get?.("contextInjection") !== false,
      injected: this.injectionCount,
      lastAt: this.lastInjectionAt,
      lastSkip: this.lastSkip ?? null,
    };
  }

  /**
   * Inject the mobile-channel context into the first step of a PWA-triggered
   * turn only. The DSH `agent/pre-step` waterfall returns the claimed messages
   * and later appends the assembled system context; this hook is prepended so
   * its post-processing runs after the default decision is known.
   *
   * Every failure path returns the original decision: a prompt injection must
   * never make the user's turn fail.
   */
  applyChannelContext(payload, decision) {
    try {
      const skip = (reason) => {
        this.lastSkip = reason;
        return decision;
      };
      if (!decision || decision.kind !== "enter" || !Array.isArray(decision.messages)) return skip("no-decision");
      const agent = payload?.agent;
      const agentId = typeof agent?.id === "string" ? agent.id : "";
      // Remote sends key `pendingInjection` by the session id (record.threadId),
      // while agent.id is the agent handle (agent:main:webchat:...). Resolve both
      // so the lookup cannot silently miss.
      const threadId = sessionIdFrom(agent?.session) || agentId;
      if (threadId === "") return skip("no-agent");
      const pending = this.pendingInjection.get(threadId)
        || (agentId !== "" ? this.pendingInjection.get(agentId) : undefined);
      if (!pending) return skip("no-pending");
      const pendingKey = this.pendingInjection.get(threadId) === pending ? threadId : agentId;

      if (nowMs() - pending.at > 10 * 60 * 1000) {
        this.pendingInjection.delete(pendingKey);
        return skip("pending-expired");
      }
      if (payload.step !== 1) return skip(`step-${String(payload.step)}`);

      const carriesMessage = decision.messages.some((message) => message
        && message.role === "user"
        && message.id === pending.hostMessageId);
      if (!carriesMessage) return skip("no-message");

      this.pendingInjection.delete(pendingKey);
      const turnKey = `${threadId}\u0000${String(payload.turn ?? "")}`;
      if (this.injectedTurns.has(turnKey)) return skip("duplicate-turn");

      if (this.config?.get?.("contextInjection") === false) {
        log(`channel context skipped (disabled): ${threadId} turn=${payload.turn}`);
        return skip("disabled");
      }
      const configured = this.config?.get?.("contextText");
      const text = typeof configured === "string" && configured.trim() !== ""
        ? configured.trim()
        : "本条来自手机 PWA：回复保持简短、先结论、不铺长表格或大段代码；需要细节时先问是否展开。";

      const developer = {
        id: messageId("ctx"),
        role: "developer",
        content: [{ type: "text", text }],
        source: { kind: "dsh-common-remote", form: "instructions" },
      };
      // A developer message cannot ride in `decision.messages`: the agent loop
      // persists every decision message as a `user/message` event, and DSH
      // rejects a user/message whose role is developer. Append it directly to
      // the session instead, which is the same path DSH uses for its own
      // developer messages; if that is rejected, fall back to a runtime-context
      // user message, which is also a valid persisted shape.
      let session;
      try {
        session = agent?.session;
      } catch (error) {
        session = undefined;
      }
      if (!session || typeof session.append !== "function") {
        try {
          session = this.ctx?.get?.("agents")?.get?.(agentId || threadId)?.session;
        } catch (error) {
          session = undefined;
        }
      }
      if (!session || typeof session.append !== "function") return skip("no-session");

      let mode = "injected-developer";
      try {
        session.append("developer/message", {
          turn: payload.turn,
          step: payload.step,
          message: developer,
        }, { surfaceOp: "append" });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        try {
          session.append("user/message", {
            id: messageId("ctx"),
            role: "user",
            content: [{ type: "text", text }],
            source: { kind: "runtime-context", form: "channel-context" },
          }, { surfaceOp: "append" });
          mode = `injected-runtime-context (developer rejected: ${reason})`;
        } catch (fallbackError) {
          return skip(`append-failed: ${reason} / ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
        }
      }
      this.injectedTurns.add(turnKey);
      if (this.injectedTurns.size > 1000) {
        this.injectedTurns.delete(this.injectedTurns.keys().next().value);
      }
      this.injectionCount += 1;
      this.lastInjectionAt = nowMs();
      this.lastSkip = mode;
      log(`channel context ${mode}: ${threadId} turn=${payload.turn} chars=${text.length}`);
      return decision;
    } catch (error) {
      logError("threads.channelContext", error);
      return decision;
    }
  }

  notifyPush(kind, threadId, summary) {
    try {
      if (process.env.DSH_REMOTE_DEBUG_PUSH === "1") {
        log(`push trigger ${kind} thread=${threadId} foreground=${this.isForeground(threadId)}`);
      }
      this.notifier?.({ kind, threadId, summary });
    } catch (error) {
      logError("threads.notifier", error);
    }
  }

  sendToOpenThread(threadId, payload) {
    try {
      if (typeof this.sendToThread === "function") this.sendToThread(threadId, payload);
      else this.broadcast?.(payload);
    } catch (error) {
      logError("threads.sendToThread", error);
    }
  }

  approvalOptions(toolName) {
    return [
      { id: "approve", label: "允许一次" },
      { id: "deny", label: "拒绝" },
      { id: "allow-session", label: `本会话允许 ${toolName || "此工具"}` },
    ];
  }

  approvalBlock(record) {
    return {
      type: "approval",
      approval: {
        id: record.id,
        threadId: record.threadId,
        toolName: record.toolName,
        title: record.toolName ? `需要审批：${record.toolName}` : "需要审批",
        detail: record.detail,
        options: record.options,
        status: record.status,
        ...(record.outcome ? { outcome: record.outcome } : {}),
        ...(record.selected ? { selected: record.selected } : {}),
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      },
    };
  }

  approvalFrame(record, status) {
    return {
      type: "message.done",
      threadId: record.threadId,
      message: {
        id: record.messageId,
        threadId: record.threadId,
        role: "assistant",
        blocks: [this.approvalBlock({ ...record, status })],
        ts: record.createdAt,
        state: "approval",
      },
      state: "approval",
      serverTime: nowMs(),
    };
  }

  settleApproval(record, outcome, status, selected) {
    if (!record || record.status !== "pending") return;
    record.status = status;
    record.outcome = outcome;
    if (selected) record.selected = selected;
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    try { record.abortCleanup?.(); } catch { /* ignore */ }
    // Broadcast, not just to the subscribed sockets: the same approval may be
    // open on another device (or the phone may have re-opened the thread after
    // the desktop answered) and every view must drop its pending card.
    this.sendFrame(this.approvalFrame(record, status));
    const timer = setTimeout(() => {
      if (this.approvals.get(record.id) === record) this.approvals.delete(record.id);
    }, 5 * 60 * 1000);
    timer.unref?.();
  }

  /** Approval outcomes recorded by the host (whoever answered them). */
  decidedOutcomes(threadId) {
    const decided = new Map();
    try {
      const agents = this.ctx?.get?.("agents");
      const session = agents?.get?.(threadId)?.session;
      const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : [];
      const from = Math.max(0, events.length - 500);
      for (let index = from; index < events.length; index += 1) {
        const event = events[index];
        if (event?.type === "approval/decided" && typeof event.data?.id === "string") {
          decided.set(event.data.id, event.data.outcome);
        }
      }
    } catch (error) {
      logError("threads.decidedOutcomes", error);
    }
    return decided;
  }

  /** Reconcile cards when the decision happened elsewhere (desktop GUI, timeout). */
  syncExternalApprovals() {
    if (this.approvals.size === 0) return;
    const byThread = new Map();
    for (const record of this.approvals.values()) {
      if (!record || record.status !== "pending") continue;
      if (!byThread.has(record.threadId)) byThread.set(record.threadId, []);
      byThread.get(record.threadId).push(record);
    }
    for (const [threadId, records] of byThread) {
      const decided = this.decidedOutcomes(threadId);
      if (decided.size === 0) continue;
      for (const record of records) {
        if (record.status !== "pending") continue;
        const outcome = decided.get(record.id);
        if (outcome === undefined) continue;
        const status = outcome === "allowed-once"
          ? "approved"
          : outcome === "rejected"
            ? "denied"
            : outcome === "cancelled"
              ? "cancelled"
              : "unavailable";
        this.settleApproval(record, outcome, status);
        try { record.resolve?.({ source: "pwa", outcome }); } catch (error) { logError("threads.approvalResolve", error); }
        log(`approval ${status} elsewhere: ${record.toolName} (${threadId})`);
      }
    }
  }

  findApprovalId(req, threadId) {
    try {
      const session = req?.agent?.session;
      if (!session || typeof session.snapshotEvents !== "function") return undefined;
      const events = session.snapshotEvents();
      const decided = new Set();
      for (const event of events) {
        if (event?.type === "approval/decided" && typeof event.data?.id === "string") decided.add(event.data.id);
      }
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type !== "approval/asked" || !event.data || typeof event.data.id !== "string") continue;
        if (decided.has(event.data.id)) continue;
        if (req?.callId !== undefined && event.data.callId !== undefined && req.callId !== event.data.callId) continue;
        return event.data.id;
      }
    } catch (error) {
      logError("threads.findApprovalId", error);
    }
    return undefined;
  }

  async onApprovalRequest(req, next) {
    const threadId = sessionIdFrom(req?.agent?.session) || (typeof req?.agent?.id === "string" ? req.agent.id : undefined);
    const toolName = typeof req?.toolName === "string" && req.toolName ? req.toolName : "tool";
    // Bridge to the phone for open threads and for every session bound to an
    // agent card, so an approval raised while the app is closed still shows up
    // (with a push + a pending card) as soon as the conversation is opened.
    if (!threadId || (!this.isOpen(threadId) && !this.isAgentThread(threadId))) return next();
    if (req?.signal?.aborted) return "cancelled";

    const allowKey = `${threadId}\u0000${toolName}`;
    if (this.sessionAllows.has(allowKey)) return "allowed-once";

    const openNow = this.isOpen(threadId);
    const id = this.findApprovalId(req, threadId) || messageId("approval");
    const record = {
      id,
      threadId,
      toolName,
      detail: approvalDetailFrom(req),
      messageId: `approval-${id}`,
      options: this.approvalOptions(toolName),
      status: "pending",
      outcome: undefined,
      selected: undefined,
      createdAt: nowMs(),
      // Only auto-deny on a timeout when the phone is actually watching; an
      // approval raised while the app is closed must wait for the desktop
      // answerer instead of preempting it.
      expiresAt: openNow ? nowMs() + this.approvalTimeoutMs : undefined,
      resolve: undefined,
      timer: undefined,
      abortCleanup: undefined,
    };
    // A duplicate id can only come from a replayed/duplicate request; keep the
    // existing pending record and let the GUI answerer proceed.
    if (this.approvals.has(id)) return next();

    const pwa = new Promise((resolve) => {
      record.resolve = resolve;
    });
    this.approvals.set(id, record);
    this.sendToOpenThread(threadId, this.approvalFrame(record, "pending"));
    if (!this.isForeground(threadId)) {
      this.notifyPush("approval", threadId, record.detail);
    }
    void this.broadcastThread(threadId);

    // Give an open, foregrounded phone a head start; the desktop answerer is
    // consulted only after that window, so a phone tap actually wins.
    const grace = openNow && this.isForeground(threadId) ? this.phoneGraceMs() : 0;
    const gui = new Promise((resolve) => {
      const consultDesktop = () => {
        if (record.status !== "pending") {
          resolve({ source: "gui", outcome: "cancelled" });
          return;
        }
        Promise.resolve()
          .then(() => next())
          .then((outcome) => resolve({ source: "gui", outcome }))
          .catch((error) => {
            logError("threads.approvalNext", error);
            resolve({ source: "gui", outcome: "unavailable" });
          });
      };
      if (grace > 0) {
        record.timer = setTimeout(consultDesktop, grace);
        record.timer.unref?.();
      } else {
        consultDesktop();
      }
    });
    const timeout = openNow
      ? new Promise((resolve) => {
        record.timer = setTimeout(() => resolve({ source: "timeout" }), this.approvalTimeoutMs);
        record.timer.unref?.();
      })
      : new Promise(() => {});
    const aborted = new Promise((resolve) => {
      if (!req?.signal) return;
      const onAbort = () => resolve({ source: "aborted" });
      req.signal.addEventListener("abort", onAbort, { once: true });
      record.abortCleanup = () => req.signal.removeEventListener("abort", onAbort);
    });

    const winner = await Promise.race([pwa, gui, timeout, aborted]);
    if (record.status === "pending") {
      if (winner.source === "timeout") {
        this.settleApproval(record, "rejected", "timed-out");
        log(`approval timed out and was denied: ${toolName} (${threadId})`);
        return "rejected";
      }
      if (winner.source === "aborted") {
        this.settleApproval(record, "cancelled", "cancelled");
        return "cancelled";
      }
      if (winner.source === "gui") {
        const status = winner.outcome === "allowed-once"
          ? "approved"
          : winner.outcome === "rejected"
            ? "denied"
            : winner.outcome === "cancelled"
              ? "cancelled"
              : "unavailable";
        this.settleApproval(record, winner.outcome, status);
        return winner.outcome;
      }
    }
    return winner.source === "pwa" ? winner.outcome : "unavailable";
  }

  decideApproval({ approvalId, decision, deviceId }) {
    const record = this.approvals.get(approvalId);
    if (!record) return errorResult("APPROVAL_NOT_FOUND", "审批请求不存在或已结束");
    if (record.status !== "pending") return errorResult("APPROVAL_ALREADY_DECIDED", "审批已经处理过");
    if (!this.isOpen(record.threadId)) return errorResult("APPROVAL_NOT_SUBSCRIBED", "当前连接没有订阅该会话");
    let outcome;
    let status;
    let selected;
    if (decision === "approve") {
      outcome = "allowed-once";
      status = "approved";
      selected = "approve";
    } else if (decision === "deny") {
      outcome = "rejected";
      status = "denied";
      selected = "deny";
    } else if (decision === "allow-session") {
      outcome = "allowed-once";
      status = "approved";
      selected = "allow-session";
      this.sessionAllows.add(`${record.threadId}\u0000${record.toolName}`);
      if (this.sessionAllows.size > 500) {
        this.sessionAllows.delete(this.sessionAllows.keys().next().value);
      }
    } else {
      return errorResult("APPROVAL_DECISION_INVALID", "无效的审批选项");
    }
    this.settleApproval(record, outcome, status, selected);
    try {
      record.resolve?.({ source: "pwa", outcome });
    } catch (error) {
      logError("threads.approvalResolve", error);
    }
    log(`approval ${selected} by ${deviceId || "device"}: ${record.toolName} (${record.threadId})`);
    return { ok: true };
  }

  pendingApprovalsForThread(threadId) {
    const frames = [];
    for (const record of this.approvals.values()) {
      if (record.threadId === threadId && record.status === "pending") {
        frames.push(this.approvalFrame(record, "pending"));
      }
    }
    return frames;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    try {
      await this.outbox.load();
    } catch (error) {
      logError("threads.outboxLoad", error);
    }
    this.registerListeners();
    this.worker = setInterval(() => {
      this.pumpAll().catch((error) => logError("threads.worker", error));
    }, WORKER_MS);
    this.worker.unref?.();
    this.approvalSync = setInterval(() => this.syncExternalApprovals(), 1000);
    this.approvalSync.unref?.();
    setTimeout(() => {
      this.pumpAll().catch((error) => logError("threads.initialPump", error));
    }, 200).unref?.();
    log("thread service started");
  }

  async stop() {
    this.started = false;
    if (this.worker) clearInterval(this.worker);
    this.worker = undefined;
    if (this.approvalSync) clearInterval(this.approvalSync);
    this.approvalSync = undefined;
    for (const record of this.approvals.values()) {
      if (record.status !== "pending") continue;
      try { clearTimeout(record.timer); } catch { /* ignore */ }
      try { record.abortCleanup?.(); } catch { /* ignore */ }
      try { record.resolve?.({ source: "pwa", outcome: "unavailable" }); } catch { /* ignore */ }
      record.status = "cancelled";
    }
    this.approvals.clear();
    for (const dispose of this.disposers.splice(0)) {
      try { dispose(); } catch (error) { logError("threads.disposeListener", error); }
    }
    try {
      const pending = [...this.queues.values()];
      if (pending.length > 0) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => setTimeout(resolve, 2000).unref?.()),
        ]);
      }
    } catch (error) {
      logError("threads.stopQueues", error);
    }
    try {
      await this.outbox.flush();
    } catch (error) {
      logError("threads.stopOutbox", error);
    }
    try {
      await this.unread?.flush?.();
    } catch (error) {
      logError("threads.stopUnread", error);
    }
    log("thread service stopped");
  }

  registerListeners() {
    const on = this.ctx?.on;
    if (typeof on !== "function") {
      log("ctx.on unavailable; live streaming disabled");
      return;
    }
    const add = (name, handler, options) => {
      try {
        const dispose = options === undefined
          ? on.call(this.ctx, name, handler)
          : on.call(this.ctx, name, handler, options);
        if (typeof dispose === "function") this.disposers.push(dispose);
      } catch (error) {
        logError(`threads.on(${name})`, error);
      }
    };

    add("session/event", (session, event) => {
      try {
        this.onSessionEvent(session, event);
      } catch (error) {
        logError("threads.sessionEvent", error);
      }
    });

    add("agent/assistant-stream", (payload) => {
      try {
        this.onAssistantStream(payload);
      } catch (error) {
        logError("threads.assistantStream", error);
      }
    });

    add("agent/status", (payload) => {
      try {
        this.onAgentStatus(payload);
      } catch (error) {
        logError("threads.agentStatus", error);
      }
    });

    add("agent/error", (payload) => {
      try {
        this.onAgentError(payload);
      } catch (error) {
        logError("threads.agentError", error);
      }
    });

    add("approval/request", async (req, next) => {
      try {
        return await this.onApprovalRequest(req, next);
      } catch (error) {
        logError("threads.approvalRequest", error);
        return next();
      }
    }, { prepend: true });

    add("agent/pre-step", async (payload, next) => {
      const decision = await next();
      return this.applyChannelContext(payload, decision);
    }, { prepend: true });
  }

  noteThreads(threads) {
    try {
      const ids = new Set(this.knownThreads);
      for (const thread of Array.isArray(threads) ? threads : []) {
        if (typeof thread?.id === "string") ids.add(thread.id);
      }
      this.knownThreads = new Set([...ids].slice(-MAX_OPEN_THREADS));
    } catch (error) {
      logError("threads.noteThreads", error);
    }
  }

  subscribe(threadId) {
    if (!threadId) return;
    this.knownThreads.add(threadId);
    this.openCounts.set(threadId, (this.openCounts.get(threadId) || 0) + 1);
  }

  unsubscribe(threadId) {
    if (!threadId) return;
    const count = (this.openCounts.get(threadId) || 1) - 1;
    if (count <= 0) this.openCounts.delete(threadId);
    else this.openCounts.set(threadId, count);
  }

  isOpen(threadId) {
    return (this.openCounts.get(threadId) || 0) > 0;
  }

  /** True for the sessions bound to a phone-side agent card, even when nobody is watching them. */
  isAgentThread(threadId) {
    try {
      if (typeof this.adapter?.entryForThread === "function") return Boolean(this.adapter.entryForThread(threadId));
      const agents = this.config?.get?.("agents");
      if (!Array.isArray(agents)) return false;
      return agents.some((entry) => entry && entry.config?.sessionId === threadId);
    } catch {
      return false;
    }
  }

  isReplying(threadId) {
    return this.replying.has(threadId) || this.streams.has(threadId) || this.externalReplying.has(threadId);
  }

  /** True when this thread belongs to a non-DSH backend agent. */
  isExternalThread(threadId) {
    try {
      const type = this.adapter?.typeForThread?.(threadId);
      return typeof type === "string" && type !== "dsh";
    } catch {
      return false;
    }
  }

  /** Backend run started/stopped for a non-DSH thread. */
  noteExternalRunState(threadId, state) {
    try {
      if (typeof threadId !== "string") return;
      if (state === "stopped" || state === "done") this.externalReplying.delete(threadId);
      else this.externalReplying.add(threadId);
      void this.broadcastThread(threadId);
    } catch (error) {
      logError("threads.noteExternalRunState", error);
    }
  }

  sendFrame(payload) {
    try {
      this.broadcast?.(payload);
    } catch (error) {
      logError("threads.broadcast", error);
    }
  }

  sendError({ threadId, clientMsgId, messageId: mid, code, message, retryable = false }) {
    this.sendFrame({
      type: "message.error",
      ...(threadId ? { threadId } : {}),
      ...(clientMsgId ? { clientMsgId } : {}),
      ...(mid ? { messageId: mid } : {}),
      code,
      message,
      retryable,
      serverTime: nowMs(),
    });
  }

  async snapshotThread(threadId) {
    const id = cleanThreadId(threadId);
    if (!id) return errorResult("THREAD_ID_REQUIRED", "缺少 threadId");
    const result = await this.adapter.getThread(id, { force: true });
    if (!result.ok) return result;
    this.unread.clear(id);
    let messages = await this.adapter.getMessages(id);
    const pendingFrames = this.pendingApprovalsForThread(id);
    const pendingIds = new Set(pendingFrames.map((frame) => frame.message?.id).filter(Boolean));
    if (pendingIds.size > 0) messages = messages.filter((message) => !pendingIds.has(message.id));
    for (const frame of pendingFrames) {
      if (frame.message) messages.push(frame.message);
    }
    const stream = this.streams.get(id);
    if (stream && stream.text.trim() !== "" && !messages.some((entry) => entry.id === stream.messageId)) {
      messages = [
        ...messages,
        {
          id: stream.messageId,
          threadId: id,
          role: "assistant",
          blocks: [{ type: "text", text: stream.text }],
          ts: stream.startedAt,
          state: "streaming",
        },
      ];
    }
    const trimmed = this.trimHistory(messages);
    this.knownThreads.add(id);
    return {
      ok: true,
      thread: this.decorateAgent({
      ...result.thread,
      replying: this.isReplying(id),
      unread: 0,
      pendingApproval: this.pendingApprovalsForThread(id).length > 0,
    }),
      messages: trimmed.messages,
      truncated: trimmed.truncated,
    };
  }

  async send({ threadId, clientMsgId, blocks, deviceId }) {
    const id = cleanThreadId(threadId);
    const clientId = cleanClientMsgId(clientMsgId);
    if (!id) return errorResult("THREAD_ID_REQUIRED", "缺少 threadId");
    if (!clientId) return errorResult("CLIENT_MSG_ID_REQUIRED", "clientMsgId 必须是 8-200 字符");
    if (!this.sendLimiter.allow(deviceId)) {
      return errorResult("RATE_LIMITED", "发送过于频繁，请稍后再试");
    }

    let prepared;
    try {
      prepared = this.attachments
        ? await this.attachments.prepareClientBlocks(blocks)
        : {
          hostBlocks: textBlocksOf(blocks, 20_000),
          publicBlocks: textBlocksOf(blocks, 20_000),
          text: textFromBlocks(blocks, 20_000),
        };
    } catch (error) {
      logError("threads.prepareAttachments", error);
      return errorResult(error?.code || "ATTACHMENT_FAILED", error instanceof Error ? error.message : "附件处理失败");
    }
    if (prepared.hostBlocks.length === 0) return errorResult("EMPTY_MESSAGE", "消息内容不能为空");

    let check = await this.adapter.getThread(id, { force: false });
    if (!check.ok && check.code === "THREAD_NOT_FOUND") {
      // A session created after the 4s list cache was filled is still valid.
      check = await this.adapter.getThread(id, { force: true });
    }
    if (!check.ok && check.code === "THREAD_NOT_FOUND") return check;

    const hostMessageId = hostMessageIdFor(clientId);
    let record = this.outbox.find(clientId);
    const existed = Boolean(record);
    if (record && record.threadId !== id) {
      return errorResult("CLIENT_MSG_ID_CONFLICT", "同一个 clientMsgId 已经用于另一个会话");
    }
    if (!record) {
      try {
        record = await this.outbox.enqueue({
          threadId: id,
          clientMsgId: clientId,
          hostMessageId,
          text: prepared.text,
          hostBlocks: prepared.hostBlocks,
          publicBlocks: prepared.publicBlocks,
        });
      } catch (error) {
        logError("threads.outboxEnqueue", error);
        return errorResult("OUTBOX_FULL", "离线队列已满，请稍后再试");
      }
    }

    this.knownThreads.add(id);
    if (record.status === "failed") {
      return errorResult("SEND_FAILED", record.lastError || "消息发送失败");
    }
    this.ackUser(record);
    if (record.status === "delivered") return { ok: true, duplicate: true, record };
    this.pumpThread(id).catch((error) => logError("threads.pumpAfterSend", error));
    return { ok: true, duplicate: existed, record };
  }

  async cancel(threadId) {
    const id = cleanThreadId(threadId);
    if (!id) return errorResult("THREAD_ID_REQUIRED", "缺少 threadId");
    return this.runThread(id, async () => {
      this.cancelling.add(id);
      const hadStream = this.streams.has(id);
      try {
        const result = await this.adapter.cancel(id);
        if (!result.ok) return result;
        if (this.streams.has(id)) {
          this.finalizeStream(id, "aborted", { reason: "user" });
        } else if (!hadStream) {
          this.replying.delete(id);
          this.sendFrame({
            type: "message.done",
            threadId: id,
            message: null,
            state: "aborted",
            reason: "user",
            serverTime: nowMs(),
          });
          void this.broadcastThread(id);
        }
        return { ok: true };
      } catch (error) {
        logError("threads.cancel", error);
        return errorResult("CANCEL_FAILED", error instanceof Error ? error.message : String(error));
      } finally {
        this.cancelling.delete(id);
      }
    });
  }

  ackUser(record, overrideState) {
    const state = overrideState
      ?? (record.status === "delivered" ? "delivered" : record.status === "failed" ? "failed" : "queued");
    const blocks = Array.isArray(record.publicBlocks) && record.publicBlocks.length > 0
      ? record.publicBlocks
      : [{ type: "text", text: record.text }];
    this.sendFrame({
      type: "message.done",
      threadId: record.threadId,
      clientMsgId: record.clientMsgId,
      message: {
        id: record.hostMessageId,
        threadId: record.threadId,
        role: "user",
        blocks,
        ts: record.createdAt,
        state,
      },
      state,
      ...(record.nextAt > nowMs() ? { retryAt: record.nextAt } : {}),
      serverTime: nowMs(),
    });
  }

  async pumpAll() {
    for (const threadId of this.outbox.pendingThreads()) {
      this.pumpThread(threadId).catch((error) => logError("threads.pump", error));
    }
  }

  async pumpThread(threadId) {
    return this.runThread(threadId, async () => {
      for (let index = 0; index < 50; index += 1) {
        const record = this.outbox.nextForThread(threadId);
        if (!record) return;
        if (record.nextAt > nowMs()) return;
        const delivered = await this.deliverRecord(record);
        if (!delivered) return;
      }
    });
  }

  async deliverRecord(record) {
    if (!this.adapter.canSend()) {
      const next = await this.outbox.defer(record.clientMsgId, 2000, "DSH host/agent unavailable");
      if (next) this.ackUser(next);
      return false;
    }

    let check;
    try {
      check = await this.adapter.getThread(record.threadId, { force: false });
      if (!check.ok && check.code === "THREAD_NOT_FOUND") {
        check = await this.adapter.getThread(record.threadId, { force: true });
      }
    } catch (error) {
      logError("threads.deliverCheck", error);
      const next = await this.outbox.defer(record.clientMsgId, 2000, "thread check failed");
      if (next) this.ackUser(next);
      return false;
    }

    if (!check.ok) {
      if (check.code === "THREAD_NOT_FOUND") {
        await this.outbox.markFailed(record.clientMsgId, check.message);
        this.sendError({
          threadId: record.threadId,
          clientMsgId: record.clientMsgId,
          code: "THREAD_NOT_FOUND",
          message: check.message,
        });
        return false;
      }
      const next = await this.outbox.defer(record.clientMsgId, 2000, check.message);
      if (next) this.ackUser(next);
      return false;
    }

    const injectionMark = { hostMessageId: record.hostMessageId, at: nowMs() };
    const external = this.isExternalThread(record.threadId);
    if (!external) this.pendingInjection.set(record.threadId, injectionMark);
    try {
      // Record the mapping before followup: the host may emit `user/message`
      // synchronously while enqueueing, and the PWA needs its client id to
      // reconcile the local echo with that event.
      this.rememberHostMessage(record.hostMessageId, record.clientMsgId);
      await this.adapter.sendUserMessage(record.threadId, {
        messageId: record.hostMessageId,
        blocks: Array.isArray(record.hostBlocks) && record.hostBlocks.length > 0
          ? record.hostBlocks
          : [{ type: "text", text: record.text }],
      });
      if (external) this.externalReplying.add(record.threadId);
      const delivered = await this.outbox.markDelivered(record.clientMsgId, record.hostMessageId);
      if (delivered) this.ackUser(delivered, "delivered");
      void this.broadcastThread(record.threadId);
      return true;
    } catch (error) {
      if (this.pendingInjection.get(record.threadId) === injectionMark) {
        this.pendingInjection.delete(record.threadId);
      }
      const code = error && typeof error === "object" ? error.code : undefined;
      if (code === "AGENTS_UNAVAILABLE" || code === "RESUME_UNAVAILABLE") {
        const next = await this.outbox.defer(record.clientMsgId, 2000, error.message);
        if (next) this.ackUser(next);
        return false;
      }
      const next = await this.outbox.markRetry(record.clientMsgId, error);
      if (!next) return false;
      if (next.status === "failed") {
        this.sendError({
          threadId: record.threadId,
          clientMsgId: record.clientMsgId,
          code: "SEND_FAILED",
          message: next.lastError || "消息发送失败",
        });
        return false;
      }
      this.ackUser(next);
      return false;
    }
  }

  rememberHostMessage(hostMessageId, clientMsgId) {
    if (!hostMessageId || !clientMsgId) return;
    this.hostToClient.set(hostMessageId, clientMsgId);
    if (this.hostToClient.size > MAX_CLIENT_MAP) {
      this.hostToClient.delete(this.hostToClient.keys().next().value);
    }
  }

  runThread(threadId, fn) {
    const previous = this.queues.get(threadId) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    this.queues.set(threadId, tail);
    void tail.then(() => {
      if (this.queues.get(threadId) === tail) this.queues.delete(threadId);
    });
    return run;
  }

  onSessionEvent(session, event) {
    const threadId = sessionIdFrom(session);
    if (!threadId || !event || typeof event !== "object") return;
    const open = this.isOpen(threadId) || this.streams.has(threadId);
    const known = this.knownThreads.has(threadId);

    if (!open) {
      if (event.type === "turn/start") {
        this.replying.add(threadId);
        if (known) void this.broadcastThread(threadId);
      } else if (event.type === "turn/end") {
        this.replying.delete(threadId);
        if (known) void this.broadcastThread(threadId);
      } else if (event.type === "assistant/message" && known) {
        const message = event.data?.message;
        const blocks = this.attachments
          ? this.attachments.publicBlocksFromContent(message?.content)
          : textBlocksOf(message?.content);
        if (blocks.length > 0) {
          this.finalizeStream(threadId, "done", {
            blocks,
            messageId: typeof message?.id === "string" ? message.id : messageId("asst"),
            ts: typeof event.time === "number" ? event.time : nowMs(),
          });
        }
      }
      return;
    }

    if (event.type === "user/message") {
      const data = event.data;
      const sourceKind = data?.source?.kind;
      if (sourceKind !== undefined && sourceKind !== "user") return;
      const blocks = this.attachments
        ? this.attachments.publicBlocksFromContent(data?.content)
        : textBlocksOf(data?.content);
      if (blocks.length === 0) return;
      const hostId = typeof data?.id === "string" ? data.id : `user-${event.seq}`;
      const clientMsgId = this.hostToClient.get(hostId);
      this.sendFrame({
        type: "message.done",
        threadId,
        ...(clientMsgId ? { clientMsgId } : {}),
        message: {
          id: hostId,
          threadId,
          role: "user",
          blocks,
          ts: typeof event.time === "number" ? event.time : nowMs(),
          state: "delivered",
        },
        state: "delivered",
        serverTime: nowMs(),
      });
      void this.broadcastThread(threadId);
      return;
    }

    if (event.type === "turn/start") {
      this.replying.add(threadId);
      void this.broadcastThread(threadId);
      return;
    }

    if (event.type === "assistant/message") {
      const message = event.data?.message;
      const blocks = this.attachments
        ? this.attachments.publicBlocksFromContent(message?.content)
        : textBlocksOf(message?.content);
      if (blocks.length === 0) return;
      const stream = this.streams.get(threadId);
      const mid = stream?.messageId || (typeof message?.id === "string" ? message.id : messageId("asst"));
      this.finalizeStream(threadId, "done", {
        blocks,
        messageId: mid,
        ts: typeof event.time === "number" ? event.time : nowMs(),
      });
      return;
    }

    if (event.type === "turn/end") {
      this.replying.delete(threadId);
      const reason = event.data?.reason;
      const state = this.cancelling.has(threadId) || reason?.kind === "aborted"
        ? "aborted"
        : reason?.kind === "error" ? "failed" : "done";
      if (this.streams.has(threadId)) this.finalizeStream(threadId, state, { reason: reason?.kind });
      if (reason?.kind === "error") {
        this.sendError({
          threadId,
          code: "TURN_FAILED",
          message: reason?.error?.message || "会话执行失败",
        });
      }
      void this.broadcastThread(threadId);
    }
  }

  onAssistantStream(payload) {
    const threadId = payload?.agent?.id;
    const frame = payload?.frame;
    if (!threadId || !frame) return;
    if (!this.isOpen(threadId) && !this.streams.has(threadId)) return;

    if (frame.type === "start") {
      if (this.streams.has(threadId)) this.finalizeStream(threadId, "done");
      this.streams.set(threadId, {
        messageId: messageId("asst"),
        attemptId: frame.attemptId,
        revision: typeof frame.revision === "number" ? frame.revision : 0,
        turn: frame.turn,
        step: frame.step,
        text: "",
        blockHasDelta: new Set(),
        startedAt: nowMs(),
        ended: false,
      });
      this.replying.add(threadId);
      this.knownThreads.add(threadId);
      void this.broadcastThread(threadId);
      return;
    }

    const stream = this.streams.get(threadId);
    if (!stream || stream.attemptId !== frame.attemptId) return;
    if (typeof frame.revision === "number" && frame.revision <= stream.revision) return;
    if (typeof frame.revision === "number") stream.revision = frame.revision;

    if (frame.type === "end") {
      stream.ended = true;
      if (frame.outcome?.kind === "abandoned") this.finalizeStream(threadId, "aborted");
      return;
    }

    if (frame.type !== "chunk") return;
    const chunk = frame.chunk;
    if (!chunk || typeof chunk !== "object") return;
    const index = typeof chunk.index === "number" ? chunk.index : -1;

    if (chunk.type === "text-delta" && typeof chunk.text === "string") {
      if (chunk.text === "") return;
      stream.text += chunk.text;
      if (index >= 0) stream.blockHasDelta.add(index);
      this.sendDelta(threadId, stream, chunk.text);
      return;
    }

    if (chunk.type === "block-end" && chunk.block?.type === "text" && typeof chunk.block.text === "string") {
      if (index >= 0 && stream.blockHasDelta.has(index)) return;
      if (chunk.block.text === "") return;
      stream.text += chunk.block.text;
      if (index >= 0) stream.blockHasDelta.add(index);
      this.sendDelta(threadId, stream, chunk.block.text);
    }
  }

  sendDelta(threadId, stream, text) {
    this.knownThreads.add(threadId);
    this.sendFrame({
      type: "message.delta",
      threadId,
      messageId: stream.messageId,
      delta: { type: "text", text },
      serverTime: nowMs(),
    });
  }

  finalizeStream(threadId, state, options = {}) {
    const stream = this.streams.get(threadId);
    const blocks = options.blocks
      ?? (stream?.text.trim() ? [{ type: "text", text: stream.text }] : []);
    const mid = options.messageId ?? stream?.messageId ?? messageId("asst");
    if (stream) this.streams.delete(threadId);
    this.replying.delete(threadId);
    if (blocks.length > 0 && !this.isForeground(threadId)) {
      this.unread?.increment(threadId);
      const summary = textFromBlocks(blocks, 120);
      if (summary) this.notifyPush("assistant", threadId, summary);
    }
    if (blocks.length > 0) {
      this.sendFrame({
        type: "message.done",
        threadId,
        message: {
          id: mid,
          threadId,
          role: "assistant",
          blocks,
          ts: options.ts ?? nowMs(),
          state,
          ...(options.reason ? { reason: options.reason } : {}),
        },
        state,
        serverTime: nowMs(),
      });
    }
    void this.broadcastThread(threadId);
  }

  onAgentStatus(payload) {
    const threadId = payload?.agent?.id;
    const status = payload?.status;
    if (!threadId || !status) return;
    if (status === "running") {
      this.replying.add(threadId);
      if (this.isOpen(threadId) || this.knownThreads.has(threadId)) void this.broadcastThread(threadId);
      return;
    }
    if (status === "idle") {
      this.replying.delete(threadId);
      // Do not synthesize a done frame here: the committed assistant/message
      // or turn/end event is the authority. Synthesizing on idle can race the
      // committed event and show the same reply twice.
      if (this.isOpen(threadId) || this.knownThreads.has(threadId)) void this.broadcastThread(threadId);
    }
  }

  onAgentError(payload) {
    const threadId = payload?.agent?.id;
    if (!threadId) return;
    this.replying.delete(threadId);
    if (this.streams.has(threadId)) this.finalizeStream(threadId, "failed");
    if (this.isOpen(threadId)) {
      this.sendError({
        threadId,
        code: "AGENT_ERROR",
        message: payload?.error?.message || String(payload?.error || "agent error"),
      });
    }
    void this.broadcastThread(threadId);
  }

  async broadcastThread(threadId) {
    try {
      let thread = { id: threadId, lastMessageAt: nowMs(), unread: 0 };
      const result = await this.adapter.getThread(threadId, { force: false });
      if (result.ok) {
        thread = {
          ...result.thread,
          lastMessageAt: Math.max(result.thread.lastMessageAt, nowMs()),
        };
      }
      this.sendFrame({
        type: "thread.updated",
        thread: this.decorateAgent({
          ...thread,
          unread: this.unread.get(threadId),
          replying: this.isReplying(threadId),
          pendingApproval: this.pendingApprovalsForThread(threadId).length > 0,
        }),
        serverTime: nowMs(),
      });
    } catch (error) {
      logError("threads.broadcastThread", error);
    }
  }

  /** Push a live message that another backend (OpenClaw) produced. */
  pushExternalMessage(threadId, message) {
    try {
      if (typeof threadId !== "string" || !message || typeof message !== "object") return;
      if (!this.isOpen(threadId) && !this.knownThreads.has(threadId)) return;
      this.knownThreads.add(threadId);
      const ts = typeof message.ts === "number" ? message.ts : nowMs();
      if (message.role === "assistant") {
        this.externalReplying.delete(threadId);
        const summary = textFromBlocks(message.blocks, 120);
        if (!this.isForeground(threadId)) {
          this.unread?.increment(threadId);
          if (summary) this.notifyPush("assistant", threadId, summary);
        }
        this.sendFrame({
          type: "message.done",
          threadId,
          message: { ...message, state: "done" },
          state: "done",
          serverTime: nowMs(),
        });
        void this.broadcastThread(threadId);
        return;
      }
      this.sendFrame({
        type: "thread.updated",
        thread: this.decorateAgent({
          id: threadId,
          lastMessageAt: ts,
          unread: this.unread?.get?.(threadId) || 0,
          replying: this.isReplying(threadId),
        }),
        messages: [message],
        serverTime: nowMs(),
      });
    } catch (error) {
      logError("threads.pushExternalMessage", error);
    }
  }

  /** Rename a fixed agent session to the agent name the PWA shows. */
  decorateAgent(thread) {
    try {
      if (typeof this.adapter?.decorateThread === "function") return this.adapter.decorateThread(thread);
      return thread;
    } catch (error) {
      logError("threads.decorateAgent", error);
      return thread;
    }
  }

  trimHistory(messages) {
    const trimmed = (Array.isArray(messages) ? messages : [])
      .slice(-MAX_HISTORY_MESSAGES)
      .map((message) => ({
        ...message,
        blocks: Array.isArray(message.blocks)
          ? message.blocks
            .filter((block) => block && (block.type === "text" || block.type === "image" || block.type === "file" || block.type === "approval"))
            .map((block) => block.type === "text"
              ? { type: "text", text: String(block.text || "").slice(0, 4000) }
              : block)
          : [],
      }))
      .filter((message) => message.blocks.length > 0);
    let bytes = JSON.stringify(trimmed).length;
    let truncated = trimmed.length < (Array.isArray(messages) ? messages.length : 0);
    while (trimmed.length > 1 && bytes > MAX_HISTORY_BYTES) {
      trimmed.shift();
      truncated = true;
      bytes = JSON.stringify(trimmed).length;
    }
    return { messages: trimmed, truncated };
  }
}
