import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { log, logError } from "../util.js";
import { AgentAdapter } from "./base.js";

const CLIENT_ID = "gateway-client";
const CLIENT_MODE = "backend";
const PROTOCOL_MIN = 3;
const PROTOCOL_MAX = 4;
const REQUEST_TIMEOUT_MS = 15000;
const RECONNECT_DELAY_MS = 3000;
const MAX_HISTORY = 200;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function ocError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

function expandHome(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw === "") return "";
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/** OpenClaw home: OPENCLAW_HOME when set, otherwise ~/.openclaw. */
function openclawHome() {
  const envHome = typeof process.env.OPENCLAW_HOME === "string" ? process.env.OPENCLAW_HOME.trim() : "";
  return path.resolve(expandHome(envHome !== "" ? envHome : path.join(os.homedir(), ".openclaw")));
}

/**
 * Resolve a token file inside the OpenClaw home. Relative paths are anchored
 * at home; anything resolving outside (including another drive) is rejected.
 */
function resolveTokenFile(value, home = openclawHome()) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw === "" || raw.length > 1000) return null;
  const expanded = expandHome(raw);
  if (expanded === "") return null;
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(home, expanded);
  const relative = path.relative(home, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return resolved;
}

/**
 * Validate a gateway URL: ws:// only for loopback hosts, wss:// otherwise, and
 * never with URL userinfo (credentials belong in the token storage).
 */
function normalizeGatewayUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw === "" || raw.length > 300) return null;
  if (!/^wss?:\/\/[^\s]+$/i.test(raw)) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.hostname === "") return null;
  if (parsed.protocol === "ws:" && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return raw;
}

function valueAtPath(root, dotted) {
  let current = root;
  for (const part of String(dotted || "").split(".")) {
    if (part === "") return undefined;
    if (current === null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

/**
 * OpenClaw gateway client. One fixed session per configured agent; the PWA
 * talks to it through the same ThreadService/WS protocol as DSH. Connection
 * options (url / token / tokenFile / tokenPath) come from this agent's config.
 */
export class OpenClawAdapter extends AgentAdapter {
  static type = "openclaw";

  static meta = {
    type: "openclaw",
    name: "OpenClaw",
    description: "小龙虾 / OpenClaw 网关会话：固定会话、流式回包、Web Push。",
    configSchema: [
      {
        key: "sessionId",
        label: "OpenClaw 会话 Key",
        type: "text",
        required: true,
        placeholder: "agent:main:webchat:direct:dsh-common-remote",
        help: "每个智能体固定一条会话（不要复用微信 DM）；不存在时首次发送会自动创建。",
      },
      {
        key: "url",
        label: "网关地址（可选）",
        type: "text",
        placeholder: "ws://127.0.0.1:18789",
        help: "留空则用令牌文件里的 gateway.port（默认 18789）。仅 localhost、127.0.0.1、::1 可用 ws://，其它主机必须使用 wss://；地址中不能包含用户名或密码。",
      },
      {
        key: "tokenFile",
        label: "令牌文件（可选）",
        type: "text",
        placeholder: "~/.openclaw/openclaw.json",
        help: "只能位于 OpenClaw 目录内（默认 ~/.openclaw，或 OPENCLAW_HOME 指向的目录），默认读取其中的 openclaw.json；支持 ~ 展开，相对路径按该目录解析，越界会被拒绝。",
      },
      {
        key: "tokenPath",
        label: "令牌字段路径（可选）",
        type: "text",
        placeholder: "gateway.auth.token",
        help: "令牌在 JSON 中的点分字段路径，只允许字母、数字、下划线、连字符和点（如 gateway.auth.token）。",
      },
      {
        key: "token",
        label: "令牌（可选）",
        type: "password",
        placeholder: "留空则从令牌文件读取",
        help: "直接填写时优先于令牌文件；不会回显到页面。编辑时留空且连接来源未变会保留已存令牌，连接来源变化需要重新填写令牌。",
      },
    ],
    capabilities: { text: true, streaming: true, approvals: false, attachments: false, push: true },
  };

  static normalizeConfig(value) {
    const raw = value && typeof value === "object" ? value : {};
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9:_.-]{2,200}$/.test(sessionId)) return null;
    const out = { sessionId };
    if (typeof raw.url === "string" && raw.url.trim() !== "") {
      const url = normalizeGatewayUrl(raw.url);
      if (!url) return null;
      out.url = url;
    }
    if (typeof raw.tokenFile === "string" && raw.tokenFile.trim() !== "") {
      const tokenFile = raw.tokenFile.trim();
      if (tokenFile.length > 1000 || resolveTokenFile(tokenFile) === null) return null;
      out.tokenFile = tokenFile;
    }
    if (typeof raw.tokenPath === "string" && raw.tokenPath.trim() !== "") {
      const tokenPath = raw.tokenPath.trim();
      if (tokenPath.length > 1000 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(tokenPath)) return null;
      out.tokenPath = tokenPath;
    }
    if (typeof raw.token === "string" && raw.token.trim() !== "") {
      const token = raw.token.trim();
      if (token.length > 1000) return null;
      out.token = token;
    }
    return out;
  }

  constructor({ config = {}, agentId = "", agentName = "" } = {}) {
    super({ agentId, agentName, config });
    this.home = process.env.OPENCLAW_HOME || path.join(os.homedir(), ".openclaw");
    this.tokenFile = "";
    this.url = "";
    this.token = "";
    this.loaded = false;
    this.socket = null;
    this.connecting = null;
    this.ready = false;
    this.attempt = 0;
    this.connectAbort = null;
    this.nextId = 1;
    this.pending = new Map();
    // `desired` survives reconnects; `subscribed` is the current socket's ack set.
    this.desired = new Set();
    this.subscribed = new Set();
    this.onMessage = null;
    this.onRunState = null;
    this.reconnectTimer = null;
    this.closed = false;
    this.recentSent = new Map();
  }

  loadConfig() {
    if (this.loaded) return true;
    try {
      const cfg = this.config || {};
      const cfgTokenFile = typeof cfg.tokenFile === "string" ? cfg.tokenFile.trim() : "";
      const home = openclawHome();
      this.home = home;
      if (cfgTokenFile !== "") {
        const resolved = resolveTokenFile(cfgTokenFile, home);
        if (resolved === null) {
          logError("openclaw.config", new Error("OpenClaw 令牌文件必须位于 OpenClaw 目录内"));
          return false;
        }
        this.tokenFile = resolved;
      } else {
        this.tokenFile = path.join(home, "openclaw.json");
      }
      let fileConfig = null;
      try {
        fileConfig = JSON.parse(fs.readFileSync(this.tokenFile, "utf8"));
      } catch (error) {
        if (error?.code !== "ENOENT") logError("openclaw.config", error);
      }
      const tokenPath = typeof cfg.tokenPath === "string" && cfg.tokenPath.trim() !== "" ? cfg.tokenPath.trim() : "gateway.auth.token";
      const fromFile = valueAtPath(fileConfig, tokenPath);
      this.token = typeof cfg.token === "string" && cfg.token.trim() !== ""
        ? cfg.token.trim()
        : typeof fromFile === "string" ? fromFile : "";
      const port = Number(fileConfig?.gateway?.port) || 18789;
      if (typeof cfg.url === "string" && cfg.url.trim() !== "") {
        const url = normalizeGatewayUrl(cfg.url);
        if (!url) {
          logError("openclaw.config", new Error("OpenClaw 网关地址无效或不安全"));
          return false;
        }
        this.url = url;
      } else {
        this.url = `ws://127.0.0.1:${port}`;
      }
      this.loaded = this.token !== "" && this.url !== "";
    } catch (error) {
      logError("openclaw.config", error);
    }
    return this.loaded;
  }

  available() {
    if (this.closed) return false;
    try {
      return this.loadConfig();
    } catch {
      return false;
    }
  }

  canSend() {
    if (this.closed) return false;
    if (!this.available()) return false;
    // Offline/unconnected adapters defer queued messages (thread-service checks
    // canSend before sending) instead of burning retry attempts.
    return this.ready === true
      && Boolean(this.socket)
      && this.socket.readyState === WebSocket.OPEN
      && !this.connecting;
  }

  async start() {
    if (this.closed || !this.loadConfig()) return;
    try {
      await this.connect();
    } catch {
      // connect() already scheduled the next retry.
    }
  }

  connect() {
    if (this.closed) return Promise.reject(ocError("OPENCLAW_OFFLINE", "OpenClaw 连接已关闭"));
    if (!this.loadConfig()) {
      return Promise.reject(ocError("OPENCLAW_NOT_CONFIGURED", "OpenClaw gateway 未配置"));
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.ready && !this.connecting) {
      return Promise.resolve();
    }
    if (this.connecting) return this.connecting;
    // A previous socket that is no longer usable must not linger next to the
    // new attempt.
    if (this.socket) {
      const stale = this.socket;
      this.socket = null;
      this.ready = false;
      this.subscribed.clear();
      this.rejectPending(ocError("OPENCLAW_OFFLINE", "OpenClaw 连接已关闭"), stale);
      try { stale.close(); } catch { /* ignore */ }
    }

    const attempt = ++this.attempt;
    let resolveConnect;
    let rejectConnect;
    const promise = new Promise((resolve, reject) => {
      resolveConnect = resolve;
      rejectConnect = reject;
    });
    // Assign before opening the socket so synchronous socket failures never
    // leave a rejected promise stuck in `connecting`.
    this.connecting = promise;
    let socket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      const wrapped = ocError(
        "OPENCLAW_OFFLINE",
        `OpenClaw 连接失败：${error instanceof Error ? error.message : String(error)}`,
        error,
      );
      if (this.attempt === attempt) {
        this.connecting = null;
        this.ready = false;
      }
      rejectConnect(wrapped);
      if (!this.closed) this.scheduleReconnect();
      return promise;
    }
    this.socket = socket;
    this.ready = false;
    this.subscribed.clear();

    let settled = false;
    let timer;
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) this.rejectPending(error, socket);
      // Only the attempt that owns the current connection may mutate shared
      // state; stale callbacks from an old socket are ignored.
      if (this.attempt === attempt) {
        this.connecting = null;
        this.connectAbort = null;
        if (error) {
          this.ready = false;
          this.subscribed.clear();
          if (this.socket === socket) this.socket = null;
        }
      }
      if (error) {
        rejectConnect(error);
        try { socket.close(); } catch { /* ignore */ }
        if (this.attempt === attempt) this.scheduleReconnect();
      } else {
        resolveConnect();
      }
    };
    this.connectAbort = done;
    timer = setTimeout(() => {
      done(ocError("OPENCLAW_TIMEOUT", "OpenClaw 握手超时"));
    }, REQUEST_TIMEOUT_MS);
    timer.unref?.();

    socket.on("message", (data) => {
      if (this.socket !== socket) return;
      this.handleFrame(data, done, socket);
    });
    socket.on("error", (error) => {
      if (this.socket !== socket) return;
      logError("openclaw.socket", error);
      const wrapped = ocError(
        "OPENCLAW_OFFLINE",
        `OpenClaw 连接失败：${error instanceof Error ? error.message : String(error)}`,
        error,
      );
      this.ready = false;
      this.rejectPending(wrapped, socket);
      done(wrapped);
      if (!this.closed) this.scheduleReconnect();
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.subscribed.clear();
      const error = ocError("OPENCLAW_OFFLINE", "OpenClaw 连接已关闭");
      this.rejectPending(error, socket);
      done(error);
      if (!this.closed) this.scheduleReconnect();
    });
    return promise;
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      this.connect().catch(() => {});
    }, RECONNECT_DELAY_MS);
    this.reconnectTimer.unref?.();
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    const abort = this.connectAbort;
    this.attempt += 1;
    this.socket = null;
    this.ready = false;
    this.subscribed.clear();
    this.connectAbort = null;
    this.connecting = null;
    const error = ocError("OPENCLAW_OFFLINE", "OpenClaw 连接已关闭");
    if (abort) {
      try { abort(error); } catch { /* ignore */ }
    }
    this.rejectPending(error);
    try { socket?.close(); } catch { /* ignore */ }
  }

  rejectPending(error, socket = null) {
    for (const [id, entry] of [...this.pending]) {
      if (socket && entry.socket !== socket) continue;
      this.pending.delete(id);
      try { entry.reject(error); } catch { /* ignore */ }
    }
  }

  handleFrame(data, onReady, socket = this.socket) {
    let frame;
    try {
      frame = JSON.parse(String(data));
    } catch {
      return;
    }
    if (frame.type === "res") {
      const entry = this.pending.get(frame.id);
      if (!entry) return;
      this.pending.delete(frame.id);
      if (frame.ok) entry.resolve(frame.payload);
      else entry.reject(Object.assign(new Error(frame.error?.message || "OpenClaw 请求失败"), { code: "OPENCLAW_ERROR" }));
      return;
    }
    if (frame.type === "event") {
      if (frame.event === "connect.challenge") {
        this.request("connect", {
          minProtocol: PROTOCOL_MIN,
          maxProtocol: PROTOCOL_MAX,
          client: { id: CLIENT_ID, version: "0.1.0", platform: process.platform, mode: CLIENT_MODE },
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          caps: [],
          commands: [],
          permissions: {},
          auth: { token: this.token },
          locale: "zh-CN",
          userAgent: "dsh-common-remote/1.0.0",
        })
          .then(async () => {
            if (this.closed || this.socket !== socket) {
              onReady(ocError("OPENCLAW_OFFLINE", "OpenClaw 连接已关闭"));
              return;
            }
            this.ready = true;
            await this.resubscribeAll(socket);
            if (this.closed || this.socket !== socket) {
              onReady(ocError("OPENCLAW_OFFLINE", "OpenClaw 连接已关闭"));
              return;
            }
            onReady();
          })
          .catch((error) => onReady(error));
        return;
      }
      this.handleEvent(frame.event, frame.payload);
    }
  }

  handleEvent(name, payload) {
    try {
      if (name === "session.message" && payload && typeof payload === "object") {
        const threadId = payload.sessionKey;
        if (typeof threadId !== "string") return;
        const raw = payload.message || {};
        if (raw.role !== "assistant" && raw.role !== "user") return;
        const role = raw.role === "assistant" ? "assistant" : "user";
        const text = textOf(raw.content);
        if (role === "user" && this.isOwnEcho(threadId, text)) return;
        const message = {
          id: typeof payload.messageId === "string" ? payload.messageId : String(raw?.__openclaw?.id || ""),
          threadId,
          role,
          blocks: [{ type: "text", text }],
          ts: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
        };
        if (message.id === "" || message.blocks[0].text === "") return;
        this.onMessage?.(threadId, message);
        return;
      }
      if (name === "chat" && payload && typeof payload === "object") {
        const threadId = payload.sessionKey;
        const state = payload.state;
        if (typeof threadId === "string" && (state === "final" || state === "aborted" || state === "error")) {
          this.onRunState?.(threadId, state === "final" ? "done" : "stopped");
        }
      }
    } catch (error) {
      logError("openclaw.event", error);
    }
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        reject(ocError("OPENCLAW_OFFLINE", "OpenClaw 未连接"));
        return;
      }
      const id = String(this.nextId++);
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (entry && entry.socket === socket) {
          this.pending.delete(id);
          entry.reject(ocError("OPENCLAW_TIMEOUT", `OpenClaw 请求超时: ${method}`));
        }
      }, REQUEST_TIMEOUT_MS).unref?.();
      this.pending.set(id, {
        socket,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        socket.send(JSON.stringify({ type: "req", id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(ocError(
          "OPENCLAW_OFFLINE",
          `OpenClaw 发送失败：${error instanceof Error ? error.message : String(error)}`,
          error,
        ));
      }
    });
  }

  async resubscribeAll(socket = this.socket) {
    this.subscribed.clear();
    for (const key of [...this.desired]) {
      if (this.closed || this.socket !== socket) return;
      try {
        await this.subscribeKey(key, { force: true });
      } catch (error) {
        logError("openclaw.resubscribe", error);
      }
    }
  }

  async subscribeKey(key, { force = false } = {}) {
    if (typeof key !== "string" || key === "") return;
    this.desired.add(key);
    if (!force && this.subscribed.has(key)) return;
    const socket = this.socket;
    await this.request("sessions.messages.subscribe", { key });
    if (this.socket === socket && this.ready) this.subscribed.add(key);
  }

  threadStub(session) {
    const id = this.sessionId;
    return {
      id,
      title: this.agentName || id,
      subtitle: this.meta.name || "OpenClaw",
      backend: this.type,
      type: this.type,
      lastMessageAt: Number(session?.updatedAt) || 0,
      unread: 0,
      replying: false,
    };
  }

  async describe(key) {
    const payload = await this.request("sessions.describe", { key });
    return payload?.session || null;
  }

  async listThreads() {
    const id = this.sessionId;
    if (id === "") return { ok: true, source: this.type, threads: [] };
    try {
      await this.connect();
    } catch (error) {
      log(`openclaw offline: ${error.message}`);
      return { ok: true, source: this.type, threads: [] };
    }
    let session = null;
    try {
      session = await this.describe(id);
    } catch (error) {
      log(`openclaw describe failed: ${error.message}`);
    }
    return { ok: true, source: this.type, threads: [this.threadStub(session)] };
  }

  async getThread(threadId) {
    if (threadId !== this.sessionId) {
      return { ok: false, code: "THREAD_NOT_FOUND", message: `未知的 OpenClaw 会话: ${threadId}` };
    }
    let session = null;
    try {
      await this.connect();
      session = await this.describe(threadId);
    } catch (error) {
      log(`openclaw getThread failed: ${error.message}`);
    }
    if (!session) {
      try {
        await this.request("sessions.create", { key: threadId });
        session = await this.describe(threadId);
      } catch (error) {
        log(`openclaw create failed: ${error.message}`);
      }
    }
    this.subscribeKey(threadId).catch(() => {});
    return { ok: true, thread: this.threadStub(session) };
  }

  async getMessages(threadId) {
    if (threadId !== this.sessionId) return [];
    try {
      await this.connect();
      const session = await this.describe(threadId);
      const fromFile = session ? this.messagesFromFile(threadId, session) : [];
      if (fromFile.length > 0) return fromFile;
      const payload = await this.request("sessions.preview", { keys: [threadId], limit: MAX_HISTORY });
      const items = payload?.previews?.[0]?.items;
      if (!Array.isArray(items)) return [];
      return items.map((item, index) => ({
        id: `oc-${threadId}-${index}`,
        threadId,
        role: item.role === "assistant" ? "assistant" : "user",
        blocks: [{ type: "text", text: textOf(item.text) }],
      })).filter((message) => message.blocks[0].text !== "");
    } catch (error) {
      logError("openclaw.getMessages", error);
      return [];
    }
  }

  /** Read the gateway session JSONL for real timestamps; preview items carry none. */
  messagesFromFile(threadId, session) {
    try {
      const sessionId = typeof session?.sessionId === "string" ? session.sessionId : "";
      if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return [];
      const agentId = threadId.split(":")[1] || "main";
      const file = path.join(this.home, "agents", agentId, "sessions", `${sessionId}.jsonl`);
      const raw = fs.readFileSync(file, "utf8");
      const messages = [];
      for (const line of raw.split("\n")) {
        if (line.trim() === "") continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry?.type !== "message") continue;
        const message = entry.message || {};
        if (message.role !== "assistant" && message.role !== "user") continue;
        const text = textOf(message.content);
        if (text === "") continue;
        const ts = typeof message.timestamp === "number"
          ? message.timestamp
          : Date.parse(entry.timestamp || "");
        messages.push({
          id: `oc-${threadId}-${entry.id || messages.length}`,
          threadId,
          role: message.role === "assistant" ? "assistant" : "user",
          blocks: [{ type: "text", text }],
          ...(Number.isFinite(ts) && ts > 0 ? { ts } : {}),
        });
      }
      return messages.slice(-MAX_HISTORY);
    } catch {
      return [];
    }
  }

  isOwnEcho(threadId, text) {
    const list = this.recentSent.get(threadId);
    if (!Array.isArray(list) || text === "") return false;
    const now = Date.now();
    const index = list.findIndex((entry) => entry.text === text && now - entry.at < 120000);
    if (index < 0) return false;
    list.splice(index, 1);
    return true;
  }

  rememberSent(threadId, text) {
    const now = Date.now();
    const list = (this.recentSent.get(threadId) || []).filter((entry) => now - entry.at < 120000);
    list.push({ text, at: now });
    this.recentSent.set(threadId, list.slice(-20));
  }

  async sendUserMessage(threadId, { blocks }) {
    if (threadId !== this.sessionId) {
      throw Object.assign(new Error(`未知的 OpenClaw 会话: ${threadId}`), { code: "THREAD_NOT_FOUND" });
    }
    const text = (Array.isArray(blocks) ? blocks : [])
      .filter((block) => block && block.type === "text")
      .map((block) => String(block.text || ""))
      .join("\n")
      .trim();
    if (text === "") throw Object.assign(new Error("消息内容不能为空"), { code: "EMPTY_MESSAGE" });
    await this.connect();
    try {
      await this.describe(threadId);
    } catch {
      // creation happens below
    }
    // Subscribe before sending: session.message events for this turn start at
    // once, and the assistant reply must reach the open PWA thread.
    await this.subscribeKey(threadId).catch(() => {});
    try {
      await this.request("sessions.send", { key: threadId, message: text });
    } catch (error) {
      if (!/session not found/i.test(error.message)) throw error;
      await this.request("sessions.create", { key: threadId });
      await this.request("sessions.send", { key: threadId, message: text });
    }
    this.rememberSent(threadId, text);
  }

  async cancel(threadId) {
    try {
      await this.connect();
      await this.request("sessions.abort", { key: threadId });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error.code || "OPENCLAW_ABORT_FAILED", message: error.message };
    }
  }

  async testConnection() {
    if (!this.loadConfig()) {
      return { ok: false, code: "OPENCLAW_NOT_CONFIGURED", message: "OpenClaw 令牌未配置或不可读" };
    }
    try {
      await this.connect();
      const session = await this.describe(this.sessionId);
      return {
        ok: true,
        message: session ? "网关已连接，会话存在" : "网关已连接，会话将在首次发送时创建",
      };
    } catch (error) {
      return {
        ok: false,
        ...(typeof error?.code === "string" ? { code: error.code } : {}),
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async stop() {
    this.close();
  }
}
