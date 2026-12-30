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
        help: "留空则用令牌文件里的 gateway.port（默认 18789）；支持 ws:// 与 wss://。",
      },
      {
        key: "tokenFile",
        label: "令牌文件（可选）",
        type: "text",
        placeholder: "~/.openclaw/openclaw.json",
        help: "默认读取 ~/.openclaw/openclaw.json（或 OPENCLAW_HOME 指向的目录）。",
      },
      {
        key: "tokenPath",
        label: "令牌字段路径（可选）",
        type: "text",
        placeholder: "gateway.auth.token",
      },
      {
        key: "token",
        label: "令牌（可选）",
        type: "password",
        placeholder: "留空则从令牌文件读取",
        help: "直接填写时优先于令牌文件；不会回显到页面。",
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
      const url = raw.url.trim();
      if (!/^wss?:\/\/[^\s]+$/i.test(url) || url.length > 300) return null;
      out.url = url;
    }
    for (const key of ["tokenFile", "tokenPath", "token"]) {
      if (typeof raw[key] === "string" && raw[key].trim() !== "") {
        const value = raw[key].trim();
        if (value.length > 1000) return null;
        out[key] = value;
      }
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
    this.nextId = 1;
    this.pending = new Map();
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
      const defaultHome = process.env.OPENCLAW_HOME || path.join(os.homedir(), ".openclaw");
      this.tokenFile = cfgTokenFile !== "" ? expandHome(cfgTokenFile) : path.join(defaultHome, "openclaw.json");
      this.home = cfgTokenFile !== "" ? path.dirname(this.tokenFile) : defaultHome;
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
      this.url = typeof cfg.url === "string" && cfg.url.trim() !== "" ? cfg.url.trim() : `ws://127.0.0.1:${port}`;
      this.loaded = this.token !== "" && this.url !== "";
    } catch (error) {
      logError("openclaw.config", error);
    }
    return this.loaded;
  }

  available() {
    try {
      return this.loadConfig();
    } catch {
      return false;
    }
  }

  canSend() {
    return this.available();
  }

  connect() {
    if (!this.loadConfig()) return Promise.reject(new Error("OpenClaw gateway 未配置"));
    if (this.socket && this.socket.readyState === WebSocket.OPEN && !this.connecting) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(this.url);
      this.socket = socket;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("OpenClaw 握手超时"));
        try { socket.close(); } catch { /* ignore */ }
      }, REQUEST_TIMEOUT_MS);
      const done = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connecting = null;
        if (error) {
          reject(error);
          this.scheduleReconnect();
        } else {
          resolve();
        }
      };
      socket.on("message", (data) => this.handleFrame(data, done));
      socket.on("error", (error) => {
        logError("openclaw.socket", error);
        done(error);
      });
      socket.on("close", () => {
        this.subscribed.clear();
        if (this.socket === socket) this.socket = null;
        done(new Error("OpenClaw 连接已关闭"));
        this.scheduleReconnect();
      });
    });
    return this.connecting;
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {});
    }, RECONNECT_DELAY_MS);
    this.reconnectTimer.unref?.();
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try { this.socket?.close(); } catch { /* ignore */ }
  }

  handleFrame(data, onReady) {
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
          userAgent: "dsh-common-remote/0.7.0",
        })
          .then(() => {
            for (const key of this.subscribed) this.subscribeKey(key).catch(() => {});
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
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        reject(Object.assign(new Error("OpenClaw 未连接"), { code: "OPENCLAW_OFFLINE" }));
        return;
      }
      const id = String(this.nextId++);
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ type: "req", id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(Object.assign(new Error(`OpenClaw 请求超时: ${method}`), { code: "OPENCLAW_TIMEOUT" }));
        }
      }, REQUEST_TIMEOUT_MS).unref?.();
    });
  }

  async subscribeKey(key) {
    if (this.subscribed.has(key)) return;
    await this.request("sessions.messages.subscribe", { key });
    this.subscribed.add(key);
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
      return { ok: false, message: "OpenClaw 令牌未配置或不可读" };
    }
    try {
      await this.connect();
      const session = await this.describe(this.sessionId);
      return {
        ok: true,
        message: session ? "网关已连接，会话存在" : "网关已连接，会话将在首次发送时创建",
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async stop() {
    this.close();
  }
}
