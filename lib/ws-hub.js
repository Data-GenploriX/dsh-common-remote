import { WebSocketServer } from "ws";
import { log, logError } from "./util.js";

const PROTOCOL_VERSION = 5;
const MAX_FRAME_BYTES = 64 * 1024;
const HEARTBEAT_MS = 30_000;
const WS_OPEN = 1;

function writeHttpError(socket, status, message) {
  try {
    const body = Buffer.from(`${message}\n`, "utf8");
    socket.write(
      `HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : status === 404 ? "Not Found" : "Bad Request"}\r\n`
      + "Connection: close\r\n"
      + "Content-Type: text/plain; charset=utf-8\r\n"
      + `Content-Length: ${body.length}\r\n\r\n`,
    );
    socket.write(body);
  } catch {
    // ignore
  } finally {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

function sameOrigin(req) {
  const origin = req?.headers?.origin;
  if (typeof origin !== "string" || origin === "") return true;
  try {
    const parsed = new URL(origin);
    const host = req.headers.host;
    if (typeof host === "string" && parsed.host === host) return true;
    // localhost and 127.0.0.1 are the same local service; allow the paired
    // variants only when both sides are loopback.
    const loopback = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
    if (loopback.has(parsed.hostname) && typeof host === "string") {
      const hostname = host.split(":")[0];
      if (loopback.has(hostname)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class WsHub {
  constructor({ adapter, threadService, authenticateRequest, findDeviceById, version = "1.0.0" }) {
    this.adapter = adapter;
    this.threadService = threadService;
    this.authenticateRequest = authenticateRequest;
    this.findDeviceById = findDeviceById;
    this.version = version;
    this.server = undefined;
    this.wss = undefined;
    this.heartbeat = undefined;
    this.onUpgrade = undefined;
  }

  attach(server) {
    this.server = server;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

    this.wss.on("error", (error) => {
      logError("ws.server", error);
    });

    this.onUpgrade = (req, socket, head) => {
      try {
        this.handleUpgrade(req, socket, head);
      } catch (error) {
        logError("ws.upgrade", error);
        try { socket.destroy(); } catch { /* ignore */ }
      }
    };
    server.on("upgrade", this.onUpgrade);

    this.heartbeat = setInterval(() => {
      try {
        for (const ws of this.wss.clients) {
          if (ws.isAlive === false) {
            try { ws.terminate(); } catch { /* ignore */ }
            continue;
          }
          ws.isAlive = false;
          try { ws.ping(); } catch { /* ignore */ }
        }
      } catch (error) {
        logError("ws.heartbeat", error);
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
    log("WebSocket hub attached to /ws");
  }

  handleUpgrade(req, socket, head) {
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      writeHttpError(socket, 400, "bad request");
      return;
    }
    if (pathname !== "/ws") {
      writeHttpError(socket, 404, "not found");
      return;
    }
    if (!sameOrigin(req)) {
      writeHttpError(socket, 403, "origin not allowed");
      return;
    }

    let device;
    try {
      device = this.authenticateRequest(req);
    } catch (error) {
      logError("ws.auth", error);
      writeHttpError(socket, 401, "unauthorized");
      return;
    }
    if (!device) {
      writeHttpError(socket, 401, "unauthorized");
      return;
    }

    try {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.accept(ws, device);
      });
    } catch (error) {
      logError("ws.handleUpgrade", error);
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }

  accept(ws, device) {
    try {
      ws.isAlive = true;
      ws.deviceId = device.id;
      ws.openThreadId = null;
      ws.visible = true;
      ws.on("pong", () => {
        ws.isAlive = true;
      });
      ws.on("error", (error) => {
        logError(`ws.client(${device.id})`, error);
      });
      // Frames from one socket are commands and must be handled in order:
      // `thread.open` swaps the subscription before a following `send`, so
      // handling them concurrently can lose the stream frames of that send.
      ws.messageChain = Promise.resolve();
      ws.on("message", (data) => {
        ws.messageChain = ws.messageChain
          .then(() => this.handleMessage(ws, data))
          .catch((error) => {
            logError(`ws.message(${device.id})`, error);
            this.send(ws, {
              type: "error",
              code: "INTERNAL",
              message: "服务器处理消息时出错",
              serverTime: Date.now(),
            });
          });
      });
      ws.on("close", () => {
        try {
          ws.isAlive = false;
          this.releaseSubscription(ws, ws.openThreadId);
        } catch (error) {
          logError("ws.closeCleanup", error);
        }
      });
      this.sendPresence(ws, device, false);
      log(`WebSocket connected: ${device.name} (${device.id})`);
    } catch (error) {
      logError("ws.accept", error);
      try { ws.close(1011, "server error"); } catch { /* ignore */ }
    }
  }

  async handleMessage(ws, data) {
    if (!ws || ws.readyState !== 1) return;
    const size = typeof data?.length === "number" ? data.length : 0;
    if (size > MAX_FRAME_BYTES) {
      this.sendError(ws, "FRAME_TOO_LARGE", "消息过大");
      return;
    }

    let message;
    try {
      const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
      message = JSON.parse(text);
    } catch {
      this.sendError(ws, "BAD_JSON", "消息不是合法 JSON");
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      this.sendError(ws, "BAD_MESSAGE", "消息必须是对象");
      return;
    }

    const type = typeof message.type === "string" ? message.type : "";
    const requestId = typeof message.requestId === "string" ? message.requestId.slice(0, 80) : undefined;
    try {
      switch (type) {
        case "hello": {
          const device = this.findDevice(ws);
          if (typeof message.visible === "boolean") ws.visible = message.visible;
          this.sendPresence(ws, device, false);
          return;
        }
        case "visibility": {
          ws.visible = message.visible !== false;
          return;
        }
        case "threads.list": {
          const result = await this.adapter.listThreads({ force: message.force === true });
          if (!result.ok) {
            this.send(ws, {
              type: "error",
              code: result.code,
              message: result.message,
              ...(requestId ? { requestId } : {}),
              serverTime: Date.now(),
            });
            return;
          }
          this.threadService?.noteThreads(result.threads);
          const threads = result.threads.map((thread) => ({
            ...thread,
            replying: this.threadService?.isReplying(thread.id) === true,
            unread: this.threadService?.unread?.get?.(thread.id) || 0,
            pendingApproval: (this.threadService?.pendingApprovalsForThread?.(thread.id) || []).length > 0,
          }));
          this.send(ws, {
            type: "threads",
            threads,
            count: threads.length,
            source: result.source,
            ...(requestId ? { requestId } : {}),
            serverTime: Date.now(),
          });
          return;
        }
        case "thread.open": {
          const threadId = typeof message.threadId === "string" ? message.threadId : "";
          if (!this.threadService) {
            this.sendProtocolError(ws, { code: "SERVICE_UNAVAILABLE", message: "thread service 不可用", threadId });
            return;
          }
          if (!threadId) {
            this.sendProtocolError(ws, { code: "THREAD_ID_REQUIRED", message: "缺少 threadId", threadId });
            return;
          }
          if (!this.isKnownThread(threadId)) {
            this.sendProtocolError(ws, { code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体", threadId });
            return;
          }
          const snapshot = await this.threadService.snapshotThread(threadId);
          if (!snapshot.ok) {
            this.sendProtocolError(ws, {
              threadId,
              code: snapshot.code,
              message: snapshot.message,
            });
            return;
          }
          // The socket may have closed while the snapshot was loading; do not
          // mutate subscriptions after the await in that case.
          if (ws.readyState !== WS_OPEN) return;
          if (!this.isKnownThread(threadId)) {
            this.sendProtocolError(ws, { code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体", threadId });
            return;
          }
          this.swapSubscription(ws, threadId);
          this.send(ws, {
            type: "thread.updated",
            thread: snapshot.thread,
            messages: snapshot.messages,
            truncated: snapshot.truncated === true,
            history: true,
            ...(requestId ? { requestId } : {}),
            serverTime: Date.now(),
          });
          return;
        }
        case "send": {
          const threadId = typeof message.threadId === "string" ? message.threadId : "";
          const clientMsgId = typeof message.clientMsgId === "string" ? message.clientMsgId : "";
          if (!this.threadService) {
            this.sendProtocolError(ws, { code: "SERVICE_UNAVAILABLE", message: "thread service 不可用", threadId, clientMsgId });
            return;
          }
          // Reject unknown/unconfigured sessions BEFORE any subscription
          // change, so a stale DSH session can never start receiving frames.
          if (threadId !== "" && !this.isKnownThread(threadId)) {
            this.sendProtocolError(ws, { code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体", threadId, clientMsgId });
            return;
          }
          // Subscribe before handing the message to the outbox: the turn can
          // start immediately and emit `assistant-stream` before `send`
          // returns, and this socket must already receive those frames.
          const alreadySubscribed = ws.openThreadId === threadId;
          if (threadId !== "") {
            if (ws.readyState !== WS_OPEN) return;
            this.swapSubscription(ws, threadId);
          }
          // Do not require a successful read here: when the host/agent service
          // is unavailable the message must still reach the durable outbox and
          // stay queued. threadService.send validates an available host itself.
          const result = await this.threadService.send({
            threadId,
            clientMsgId,
            blocks: message.blocks,
            deviceId: ws.deviceId,
          });
          if (!result.ok) {
            // Undo a subscription that was only opened optimistically by this
            // failing send (an already opened thread stays subscribed).
            if (!alreadySubscribed) this.releaseSubscription(ws, threadId);
            this.sendProtocolError(ws, {
              threadId,
              clientMsgId,
              code: result.code,
              message: result.message,
            });
            return;
          }
          if (ws.readyState !== WS_OPEN) return;
          this.swapSubscription(ws, threadId);
          return;
        }
        case "cancel": {
          const threadId = typeof message.threadId === "string" ? message.threadId : "";
          if (!this.threadService) {
            this.sendProtocolError(ws, { code: "SERVICE_UNAVAILABLE", message: "thread service 不可用", threadId });
            return;
          }
          const subscribed = await this.ensureSubscribed(ws, threadId);
          if (!subscribed.ok) {
            this.sendProtocolError(ws, {
              threadId,
              code: subscribed.code,
              message: subscribed.message,
            });
            return;
          }
          const result = await this.threadService.cancel(threadId);
          if (!result.ok) {
            this.sendProtocolError(ws, {
              threadId,
              code: result.code,
              message: result.message,
            });
          }
          return;
        }
        case "approval.decide": {
          const threadId = typeof message.threadId === "string" ? message.threadId : (ws.openThreadId || "");
          const approvalId = typeof message.approvalId === "string" ? message.approvalId : "";
          const decision = typeof message.decision === "string" ? message.decision : "";
          if (!this.threadService) {
            this.sendProtocolError(ws, { code: "SERVICE_UNAVAILABLE", message: "thread service 不可用", threadId });
            return;
          }
          if (!ws.openThreadId || ws.openThreadId !== threadId) {
            this.sendProtocolError(ws, {
              threadId,
              code: "APPROVAL_NOT_SUBSCRIBED",
              message: "当前连接没有订阅该会话",
            });
            return;
          }
          const result = this.threadService.decideApproval({
            approvalId,
            decision,
            deviceId: ws.deviceId,
          });
          if (!result.ok) {
            this.sendProtocolError(ws, {
              threadId,
              code: result.code,
              message: result.message,
            });
          }
          return;
        }
        case "ping": {
          const device = this.findDevice(ws);
          this.sendPresence(ws, device, true);
          return;
        }
        default:
          this.send(ws, {
            type: "error",
            code: "UNSUPPORTED_TYPE",
            message: `不支持的消息类型：${type || "(空)"}`,
            ...(requestId ? { requestId } : {}),
            serverTime: Date.now(),
          });
      }
    } catch (error) {
      logError("ws.handleMessage", error);
      this.send(ws, {
        type: "error",
        code: "INTERNAL",
        message: "处理消息失败",
        ...(requestId ? { requestId } : {}),
        serverTime: Date.now(),
      });
    }
  }

  /**
   * True only for sessions bound to a configured agent. Both the thread
   * service and the adapter can answer; if either says no, the thread is
   * rejected. Harnesses with neither registry method keep legacy behavior.
   */
  isKnownThread(threadId) {
    if (typeof threadId !== "string" || threadId === "") return false;
    try {
      if (typeof this.threadService?.isAgentThread === "function") {
        if (this.threadService.isAgentThread(threadId) !== true) return false;
      }
      if (typeof this.adapter?.entryForThread === "function") {
        if (!this.adapter.entryForThread(threadId)) return false;
      }
      return true;
    } catch (error) {
      logError("ws.isKnownThread", error);
      return false;
    }
  }

  swapSubscription(ws, threadId) {
    try {
      if (!this.threadService) return;
      if (!ws || ws.readyState !== WS_OPEN) return;
      if (!this.isKnownThread(threadId)) return;
      if (ws.openThreadId && ws.openThreadId !== threadId) {
        const previous = ws.openThreadId;
        ws.openThreadId = null;
        this.threadService.unsubscribe(previous);
      }
      if (ws.openThreadId !== threadId) {
        this.threadService.subscribe(threadId);
        ws.openThreadId = threadId;
      }
    } catch (error) {
      logError("ws.swapSubscription", error);
    }
  }

  /** Idempotently release one socket's subscription (safe after close). */
  releaseSubscription(ws, threadId) {
    try {
      if (!ws || typeof threadId !== "string" || threadId === "") return;
      if (ws.openThreadId !== threadId) return;
      ws.openThreadId = null;
      this.threadService?.unsubscribe?.(threadId);
    } catch (error) {
      logError("ws.releaseSubscription", error);
    }
  }

  async ensureSubscribed(ws, threadId) {
    if (!this.threadService) return { ok: false, code: "SERVICE_UNAVAILABLE", message: "thread service 不可用" };
    if (typeof threadId !== "string" || threadId === "") {
      return { ok: false, code: "THREAD_ID_REQUIRED", message: "缺少 threadId" };
    }
    if (!this.isKnownThread(threadId)) {
      return { ok: false, code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体" };
    }
    if (ws.openThreadId === threadId) return { ok: true };
    let check;
    try {
      check = await this.adapter.getThread(threadId, { force: false });
    } catch (error) {
      logError("ws.ensureSubscribed", error);
      return {
        ok: false,
        code: error && typeof error === "object" && error.code ? error.code : "THREAD_CHECK_FAILED",
        message: error instanceof Error ? error.message : "会话检查失败",
      };
    }
    if (!check || !check.ok) return check || { ok: false, code: "THREAD_NOT_FOUND", message: "会话不存在" };
    // Never mutate subscriptions after an await if the socket went away.
    if (!ws || ws.readyState !== WS_OPEN) {
      return { ok: false, code: "CONNECTION_CLOSED", message: "连接已关闭" };
    }
    // The agent may have been removed while the host check was in flight.
    if (!this.isKnownThread(threadId)) {
      return { ok: false, code: "THREAD_NOT_FOUND", message: "该会话不属于已配置的智能体" };
    }
    this.swapSubscription(ws, threadId);
    return { ok: true };
  }

  sendProtocolError(ws, { threadId, clientMsgId, messageId, code, message }) {
    this.send(ws, {
      type: "message.error",
      ...(threadId ? { threadId } : {}),
      ...(clientMsgId ? { clientMsgId } : {}),
      ...(messageId ? { messageId } : {}),
      code,
      message,
      serverTime: Date.now(),
    });
  }

  broadcast(payload) {
    if (!this.wss) return;
    for (const ws of this.wss.clients) this.send(ws, payload);
  }

  sendToThread(threadId, payload) {
    if (!this.wss || typeof threadId !== "string" || threadId === "") return;
    for (const ws of this.wss.clients) {
      if (ws.openThreadId === threadId) this.send(ws, payload);
    }
  }

  isThreadForeground(threadId) {
    if (!this.wss || typeof threadId !== "string" || threadId === "") return false;
    for (const ws of this.wss.clients) {
      if (ws.openThreadId === threadId && ws.visible !== false) return true;
    }
    return false;
  }

  findDevice(ws) {
    const id = ws?.deviceId;
    if (typeof id !== "string") return undefined;
    try {
      return this.findDeviceById ? this.findDeviceById(id) : undefined;
    } catch {
      return undefined;
    }
  }

  sendPresence(ws, device, pong) {
    this.send(ws, {
      type: "presence",
      online: true,
      protocol: PROTOCOL_VERSION,
      features: ["threads", "thread.open", "send", "cancel", "stream", "approvals", "attachments", "unread", "push", "channel-context"],
      ...(pong ? { pong: true } : {}),
      serverTime: Date.now(),
      heartbeatSec: HEARTBEAT_MS / 1000,
      ...(device ? { device: { id: device.id, name: device.name } } : {}),
    });
  }

  sendError(ws, code, message) {
    this.send(ws, {
      type: "error",
      code,
      message,
      serverTime: Date.now(),
    });
  }

  send(ws, payload) {
    try {
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify(payload));
    } catch (error) {
      logError("ws.send", error);
    }
  }

  closeDevice(deviceId) {
    if (!this.wss) return;
    for (const ws of this.wss.clients) {
      if (ws.deviceId !== deviceId) continue;
      try {
        ws.close(4001, "device revoked");
        setTimeout(() => {
          try { ws.terminate(); } catch { /* ignore */ }
        }, 1000).unref?.();
      } catch (error) {
        logError("ws.closeDevice", error);
      }
    }
  }

  async close() {
    try {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      if (this.server && this.onUpgrade) {
        try { this.server.off("upgrade", this.onUpgrade); } catch { /* ignore */ }
      }
      if (this.wss) {
        for (const ws of this.wss.clients) {
          try { ws.terminate(); } catch { /* ignore */ }
        }
        await new Promise((resolve) => {
          try {
            this.wss.close(() => resolve());
          } catch {
            resolve();
          }
        });
      }
    } catch (error) {
      logError("ws.close", error);
    }
  }
}
