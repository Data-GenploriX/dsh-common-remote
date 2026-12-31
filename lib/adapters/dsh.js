import { createUserMessage, textBlocksOf } from "../messages.js";
import { logError, truncate } from "../util.js";
import { AgentAdapter } from "./base.js";

const CACHE_TTL_MS = 4_000;
const HISTORY_LIMIT = 120;

function basenameOf(value) {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : undefined;
}

/**
 * Title snapshots changed shape across DSH versions: some carry the title as a
 * string, newer ones wrap it (`value.title.title` / `{ title }`).
 */
function titleStringOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.title === "string") return value.title;
    if (value.title && typeof value.title === "object" && typeof value.title.title === "string") {
      return value.title.title;
    }
  }
  return "";
}

function sessionEvents(session) {
  if (!session) return [];
  if (typeof session.snapshotEvents === "function") {
    try {
      const snapshot = session.snapshotEvents();
      if (Array.isArray(snapshot)) return snapshot;
    } catch {
      // fall through to the legacy array
    }
  }
  return Array.isArray(session.events) ? session.events : [];
}

function hostError(code, message) {
  return Object.assign(new Error(message), { code });
}

function approvalStatus(outcome) {
  if (outcome === "allowed-once") return "approved";
  if (outcome === "rejected") return "denied";
  if (outcome === "cancelled") return "cancelled";
  if (outcome === "unavailable") return "unavailable";
  return outcome ? String(outcome) : "expired";
}

function foldMessages(threadId, events, attachments) {
  const list = Array.isArray(events) ? events : [];
  const decisions = new Map();
  for (const event of list) {
    if (event?.type === "approval/decided" && typeof event.data?.id === "string") {
      decisions.set(event.data.id, event.data.outcome);
    }
  }

  const messages = [];
  for (const event of list) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "user/message") {
      const data = event.data;
      const sourceKind = data?.source?.kind;
      if (sourceKind !== undefined && sourceKind !== "user") continue;
      const blocks = attachments
        ? attachments.publicBlocksFromContent(data?.content)
        : textBlocksOf(data?.content);
      if (blocks.length === 0) continue;
      messages.push({
        id: typeof data?.id === "string" ? data.id : `user-${event.seq}`,
        threadId,
        role: "user",
        blocks,
        ts: typeof event.time === "number" ? event.time : Date.now(),
        state: "done",
      });
    } else if (event.type === "assistant/message") {
      const message = event.data?.message;
      const blocks = attachments
        ? attachments.publicBlocksFromContent(message?.content)
        : textBlocksOf(message?.content);
      if (blocks.length === 0) continue;
      messages.push({
        id: typeof message?.id === "string" ? message.id : `assistant-${event.seq}`,
        threadId,
        role: "assistant",
        blocks,
        ts: typeof event.time === "number" ? event.time : Date.now(),
        state: event.data?.interrupted === true ? "aborted" : "done",
      });
    } else if (event.type === "tool/result") {
      const message = event.data?.message;
      const all = attachments
        ? attachments.publicBlocksFromContent(message?.content)
        : [];
      const blocks = all.filter((block) => block.type === "image" || block.type === "file");
      if (blocks.length === 0) continue;
      messages.push({
        id: typeof message?.id === "string" ? message.id : `tool-${event.seq}`,
        threadId,
        role: "tool",
        blocks,
        ts: typeof event.time === "number" ? event.time : Date.now(),
        state: "done",
      });
    } else if (event.type === "approval/asked") {
      const data = event.data;
      if (!data || typeof data.id !== "string") continue;
      const outcome = decisions.get(data.id);
      messages.push({
        id: `approval-${data.id}`,
        threadId,
        role: "assistant",
        blocks: [{
          type: "approval",
          approval: {
            id: data.id,
            threadId,
            toolName: typeof data.toolName === "string" ? data.toolName : "tool",
            title: `需要审批：${typeof data.toolName === "string" ? data.toolName : "tool"}`,
            detail: typeof data.reason === "string" && data.reason ? data.reason : "该操作需要你的确认。",
            options: [
              { id: "approve", label: "允许一次" },
              { id: "deny", label: "拒绝" },
            ],
            status: approvalStatus(outcome),
            ...(outcome ? { outcome } : {}),
            createdAt: typeof event.time === "number" ? event.time : Date.now(),
            expiresAt: 0,
          },
        }],
        ts: typeof event.time === "number" ? event.time : Date.now(),
        state: "approval",
      });
    }
  }
  return messages.slice(-HISTORY_LIMIT);
}

/**
 * The host-side setup needed for `agents.resume` to mount a usable agent.
 * Kept structural/no-import so a host minor-version drift fails only the send,
 * never plugin loading.
 */
function seedModelSelection(agentCtx, agent) {
  try {
    const model = agent?.model;
    const logged = agent?.session?.requestHeader?.()?.config;
    const loggedSelection = logged?.provider && logged.model
      ? {
        provider: logged.provider,
        model: logged.model,
        ...(logged.reasoningEffort ? { reasoningEffort: logged.reasoningEffort } : {}),
      }
      : undefined;

    if (model && typeof model.current === "function" && typeof model.select === "function") {
      if (model.current() !== undefined) return;
      const selected = loggedSelection ?? agentCtx.get?.("agentDefaultModel")?.currentSelection();
      if (selected?.provider && selected.model) model.select(selected);
      return;
    }

    // DSH 0.2.1 fallback: fill the route at request time when the session has
    // no durable model accessor.
    const selected = loggedSelection ?? agentCtx.get?.("agentDefaultModel")?.currentSelection();
    if (!selected?.provider || !selected.model || typeof agentCtx.on !== "function") return;
    agentCtx.on("agent/request", async (_payload, next) => {
      const resolved = await next();
      return {
        ...resolved,
        provider: selected.provider,
        model: selected.model,
        ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
      };
    });
  } catch (error) {
    logError("adapter.seedModelSelection", error);
  }
}

async function setupAgent(agentCtx, agent) {
  const live = agent ?? agentCtx?.agent;
  try {
    const presets = agentCtx.get?.("agentPresets");
    if (presets && typeof presets.mount === "function") {
      let presetId;
      try {
        presetId = await presets.presetForSession?.(live?.session);
      } catch (error) {
        logError("adapter.presetForSession", error);
      }
      if (presetId === undefined || presetId === null || presetId === "") {
        presetId = live?.session?.header?.agentPreset;
      }
      await presets.mount(agentCtx, presetId);
    }
  } catch (error) {
    logError("adapter.presetMount", error);
  }
  seedModelSelection(agentCtx, live);
  // `setup` is a composition hook, not a handle factory. Returning the Agent
  // here makes the host treat it as a setupCommit object.
}

/**
 * Read-only DSH adapter for P1.
 *
 * The only public surface used here is the host's `sessionQuery` service
 * (`listSessions`, optionally `readTitleSnapshots`) plus the projection cache
 * the GUI sidebar already reads. No @deepseek-ai runtime import is made, so a
 * host minor-version change degrades to an empty list instead of a load error.
 */
export class DshAdapter extends AgentAdapter {
  static type = "dsh";

  static meta = {
    type: "dsh",
    name: "DSH",
    description: "本机 DeepSeek Harness 会话：流式回复、审批与附件。",
    configSchema: [
      {
        key: "sessionId",
        label: "DSH 会话 ID",
        type: "text",
        required: true,
        placeholder: "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        help: "必须是 DSH 里存在、未归档的顶层会话。",
      },
    ],
    capabilities: { text: true, streaming: true, approvals: true, attachments: true, push: true },
  };

  static normalizeConfig(value) {
    const sessionId = typeof value?.sessionId === "string" ? value.sessionId.trim() : "";
    if (!/^session-[A-Za-z0-9-]{8,80}$/.test(sessionId)) return null;
    return { sessionId };
  }

  constructor({ ctx, attachments, config = {}, agentId = "", agentName = "" } = {}) {
    super({ agentId, agentName, config, host: { ctx, attachments } });
    this.ctx = ctx;
    this.attachments = attachments;
    this.cache = { at: 0, value: undefined };
  }

  get(name) {
    try {
      return this.ctx?.get?.(name);
    } catch (error) {
      logError(`adapter.get(${name})`, error);
      return undefined;
    }
  }

  available() {
    try {
      return Boolean(this.get("sessionQuery"));
    } catch {
      return false;
    }
  }

  canSend() {
    try {
      return Boolean(this.get("agents") && this.get("sessionQuery"));
    } catch {
      return false;
    }
  }

  archivedIds() {
    try {
      const registry = this.get("workspaceRegistry");
      const ids = registry?.archivedSessionIds;
      return new Set(Array.isArray(ids) ? ids : []);
    } catch {
      return new Set();
    }
  }

  async getThread(threadId, { force = false } = {}) {
    if (typeof threadId !== "string" || threadId === "") {
      return { ok: false, code: "THREAD_ID_REQUIRED", message: "缺少 threadId" };
    }
    const result = await this.listThreads({ force });
    if (!result.ok) return result;
    const thread = result.threads.find((entry) => entry.id === threadId);
    if (!thread) {
      return { ok: false, code: "THREAD_NOT_FOUND", message: "会话不存在、已归档或不可见" };
    }
    return { ok: true, thread };
  }

  async getMessages(threadId) {
    if (typeof threadId !== "string" || threadId === "") return [];
    let events = [];
    try {
      const agents = this.get("agents");
      const live = agents?.get?.(threadId)?.session;
      events = sessionEvents(live);
    } catch (error) {
      logError("adapter.liveMessages", error);
    }

    if (events.length === 0) {
      const query = this.get("sessionQuery");
      if (query && typeof query.readSession === "function") {
        try {
          const snapshot = await query.readSession(threadId);
          events = Array.isArray(snapshot?.events) ? snapshot.events : [];
        } catch (error) {
          logError("adapter.readSession", error);
        }
      }
    }
    return foldMessages(threadId, events, this.attachments);
  }

  async ensureAgent(threadId) {
    const agents = this.get("agents");
    if (!agents || typeof agents.get !== "function") {
      throw hostError("AGENTS_UNAVAILABLE", "DSH agents 服务不可用");
    }
    const live = agents.get(threadId);
    if (live) return live;
    if (typeof agents.resume !== "function") {
      throw hostError("RESUME_UNAVAILABLE", "DSH agents.resume 不可用");
    }
    const handle = await agents.resume({
      resumeSessionId: threadId,
      setup: setupAgent,
    });
    const agent = handle?.agent ?? handle;
    if (!agent) throw hostError("RESUME_FAILED", "恢复会话失败");
    return agent;
  }

  async sendUserMessage(threadId, { messageId, blocks }) {
    const agent = await this.ensureAgent(threadId);
    if (typeof agent.followup !== "function") {
      throw hostError("FOLLOWUP_UNAVAILABLE", "agent.followup 不可用");
    }
    const message = createUserMessage({ id: messageId, blocks, source: { kind: "user" } });
    await Promise.resolve(agent.followup(message));
    return { ok: true, agent, message };
  }

  async cancel(threadId) {
    try {
      const agents = this.get("agents");
      const agent = agents?.get?.(threadId);
      if (!agent) return { ok: false, code: "NOT_RUNNING", message: "当前没有运行中的 agent" };
      if (typeof agent.cancel !== "function") {
        return { ok: false, code: "CANCEL_UNAVAILABLE", message: "agent.cancel 不可用" };
      }
      // DSH 0.4: keep queued inbox work instead of discarding it. Older hosts
      // ignore the second argument and keep their original behavior.
      await Promise.resolve(agent.cancel({ kind: "user" }, { keepInbox: true }));
      return { ok: true };
    } catch (error) {
      logError("adapter.cancel", error);
      return {
        ok: false,
        code: "CANCEL_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  cachedFacts(header) {
    try {
      let snapshot;
      // 0.3.x moved the persisted cache read to the projection registry; the
      // old sessionProjectionCache.cachedSnapshot(header) was removed.
      const projections = this.get("sessionProjections");
      if (projections && typeof projections.getProjectionsFromCache === "function") {
        snapshot = projections.getProjectionsFromCache(header, ["title", "sessionListMetadata", "timeContext"], { acceptLowerFormatVersion: true });
      } else {
        const cache = this.get("sessionProjectionCache");
        if (cache && typeof cache.cachedSnapshot === "function") snapshot = cache.cachedSnapshot(header);
      }
      const values = snapshot?.values;
      if (!values || typeof values !== "object") return {};
      const title = titleStringOf(values.title).trim() || undefined;
      const meta = values.sessionListMetadata;
      const lastPromptAt = meta && typeof meta === "object" && typeof meta.lastPromptAt === "number"
        ? meta.lastPromptAt
        : undefined;
      const lastMessageTime = values.timeContext && typeof values.timeContext.lastMessageTime === "number"
        ? values.timeContext.lastMessageTime
        : undefined;
      return { title, lastPromptAt, lastMessageTime };
    } catch {
      return {};
    }
  }

  async titlesFor(ids) {
    if (ids.length === 0) return new Map();
    const query = this.get("sessionQuery");
    if (!query || typeof query.readTitleSnapshots !== "function") return new Map();
    try {
      const results = await query.readTitleSnapshots(ids);
      const titles = new Map();
      if (!Array.isArray(results)) return titles;
      for (const result of results) {
        if (!result || result.status !== "fulfilled") continue;
        const value = result.value;
        const title = (titleStringOf(value?.title) || titleStringOf(value)).trim();
        if (title !== "") titles.set(result.sessionId, title);
      }
      return titles;
    } catch (error) {
      logError("adapter.readTitleSnapshots", error);
      return new Map();
    }
  }

  async listThreads({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.cache.value !== undefined && now - this.cache.at < CACHE_TTL_MS) {
      return this.cache.value;
    }

    const query = this.get("sessionQuery");
    if (!query || typeof query.listSessions !== "function") {
      return {
        ok: false,
        code: "ADAPTER_UNAVAILABLE",
        message: "DSH sessionQuery 服务不可用（宿主版本不匹配或会话查询后端未挂载）",
        threads: [],
      };
    }

    let records;
    try {
      records = await query.listSessions();
    } catch (error) {
      logError("adapter.listSessions", error);
      return {
        ok: false,
        code: "ADAPTER_READ_FAILED",
        message: `读取 DSH 会话列表失败：${error instanceof Error ? error.message : String(error)}`,
        threads: [],
      };
    }

    try {
      const archived = this.archivedIds();
      let rows = [];
      for (const record of Array.isArray(records) ? records : []) {
        const header = record?.header ?? record;
        if (!header || typeof header !== "object") continue;
        if (typeof header.id !== "string" || header.id === "") continue;
        if (header.origin === "subagent") continue;
        if (archived.has(header.id)) continue;
        rows.push({ header, record });
      }
      const wanted = this.sessionId;
      rows = wanted === "" ? [] : rows.filter(({ header }) => header.id === wanted);

      const titles = new Map();
      const missingTitleIds = [];
      for (const { header } of rows) {
        const facts = this.cachedFacts(header);
        if (facts.title && facts.title.trim() !== "") titles.set(header.id, facts.title.trim());
        else missingTitleIds.push(header.id);
      }

      const foldedTitles = await this.titlesFor(missingTitleIds);
      for (const [id, title] of foldedTitles) titles.set(id, title);

      const threads = rows.map(({ header }) => {
        const facts = this.cachedFacts(header);
        const title = truncate(titles.get(header.id) || "未命名会话", 200);
        const lastMessageAt = facts.lastPromptAt
          ?? facts.lastMessageTime
          ?? (typeof header.createdAt === "number" ? header.createdAt : Date.now());
        const cwd = typeof header.cwd === "string" ? header.cwd : undefined;
        return {
          id: header.id,
          backend: "dsh",
          remoteRef: header.id,
          title,
          ...(cwd ? { subtitle: basenameOf(cwd) } : {}),
          lastMessageAt,
          unread: 0,
          capabilities: [],
        };
      });

      threads.sort((a, b) => b.lastMessageAt - a.lastMessageAt || a.id.localeCompare(b.id));
      const value = {
        ok: true,
        source: "sessionQuery",
        threads,
        count: threads.length,
        fetchedAt: Date.now(),
      };
      this.cache = { at: now, value };
      return value;
    } catch (error) {
      logError("adapter.mapThreads", error);
      return {
        ok: false,
        code: "ADAPTER_MAP_FAILED",
        message: `整理 DSH 会话列表失败：${error instanceof Error ? error.message : String(error)}`,
        threads: [],
      };
    }
  }
}
