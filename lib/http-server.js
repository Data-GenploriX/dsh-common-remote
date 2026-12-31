import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COOKIE_MAX_AGE_SECONDS,
  COOKIE_NAME,
  clientIp,
  log,
  logError,
  randomDeviceId,
  randomToken,
  readJsonBody,
  sendJson,
  sendText,
  sanitizeDeviceName,
  sha256Hex,
  tokenFromRequest,
} from "./util.js";

const BIND_HOST = "127.0.0.1";
const configuredPort = Number(process.env.DSH_REMOTE_PORT || 3210);
const BIND_PORT = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort < 65536
  ? configuredPort
  : 3210;
const VERSION = "1.0.0";
const PUBLIC_DIR = path.resolve(fileURLToPath(new URL("../public/", import.meta.url)));

const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".txt", "text/plain; charset=utf-8"],
]);

function parseHostHeader(value) {
  if (typeof value !== "string") return undefined;
  const text = value.trim().toLowerCase();
  if (text === "" || text.length > 255) return undefined;
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end <= 1) return undefined;
    const hostname = text.slice(1, end);
    const rest = text.slice(end + 1);
    if (rest === "") return { hostname, port: "" };
    if (!/^:\d{1,5}$/.test(rest)) return undefined;
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { hostname, port: String(port) };
  }
  if (!/^[a-z0-9._-]+(?::\d{1,5})?$/.test(text)) return undefined;
  const colon = text.lastIndexOf(":");
  if (colon === -1) return { hostname: text, port: "" };
  const hostname = text.slice(0, colon);
  const port = Number(text.slice(colon + 1));
  if (hostname === "" || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { hostname, port: String(port) };
}

function normalizeAuthority(value) {
  const parsed = parseHostHeader(value);
  if (!parsed) return "";
  // Origin serialization omits default ports; Host may include them. Treat
  // :80 and :443 as equivalent to no port for protocol-agnostic comparison.
  const port = parsed.port === "80" || parsed.port === "443" ? "" : parsed.port;
  return `${parsed.hostname}${port === "" ? "" : `:${port}`}`;
}

function normalizeConfiguredHost(value) {
  if (typeof value !== "string") return "";
  let raw = value.trim().toLowerCase();
  if (raw === "") return "";
  if (raw.includes("://")) {
    try {
      raw = new URL(raw).hostname.toLowerCase();
    } catch {
      return "";
    }
    if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);
    return raw;
  }
  raw = raw.split(/[/?#]/, 1)[0];
  const parsed = parseHostHeader(raw);
  return parsed ? parsed.hostname : "";
}

function originAllowed(req) {
  const origin = req?.headers?.origin;
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const originAuthority = normalizeAuthority(parsed.host);
  const requestAuthority = normalizeAuthority(req?.headers?.host);
  return originAuthority !== "" && originAuthority === requestAuthority;
}

function secFetchSiteAllowed(req) {
  const value = req?.headers?.["sec-fetch-site"];
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  const site = value.trim().toLowerCase();
  return site === "same-origin" || site === "none";
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function setSecurityHeaders(res) {
  try {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  } catch {
    // ignore
  }
}

function setCookie(res, token) {
  const value = `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
  res.setHeader("Set-Cookie", value);
}

function clearCookie(res) {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt ?? null,
  };
}

export class RemoteHttpServer {
  constructor({ store, pairing, limiter, adapter, wsHub, attachments, push, config }) {
    this.store = store;
    this.pairing = pairing;
    this.limiter = limiter;
    this.adapter = adapter;
    this.wsHub = wsHub;
    this.attachments = attachments;
    this.push = push;
    this.config = config;
    this.publicHost = config?.get?.("publicHost") || "";
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        logError("http.unhandled", error);
        try {
          if (!res.headersSent) sendJson(res, 500, { ok: false, code: "INTERNAL", message: "服务器内部错误" });
          else res.destroy();
        } catch {
          // ignore
        }
      });
    });
    this.server.requestTimeout = 120_000;
    this.server.headersTimeout = 10_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.on("clientError", (error, socket) => {
      try {
        logError("http.clientError", error);
        if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      } catch {
        // ignore
      }
    });
    this.server.on("error", (error) => {
      this.listenError = error;
      logError("http.server", error);
    });
    this.listenError = undefined;
  }

  setPublicHost(host) {
    this.publicHost = typeof host === "string" ? host : "";
  }

  get status() {
    const listening = Boolean(this.server.listening);
    return {
      listening,
      host: BIND_HOST,
      port: BIND_PORT,
      url: `http://${BIND_HOST}:${BIND_PORT}`,
      error: this.listenError ? String(this.listenError.message || this.listenError) : null,
    };
  }

  async start() {
    try {
      this.wsHub.attach(this.server);
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          this.listenError = error;
          reject(error);
        };
        this.server.once("error", onError);
        this.server.listen(BIND_PORT, BIND_HOST, () => {
          this.server.off("error", onError);
          resolve();
        });
      });
      this.listenError = undefined;
      log(`PWA server listening on http://${BIND_HOST}:${BIND_PORT}`);
      return true;
    } catch (error) {
      this.listenError = error;
      logError("http.start", error);
      return false;
    }
  }

  async stop() {
    try {
      await this.wsHub.close();
      if (this.server.listening) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { this.server.closeAllConnections?.(); } catch { /* ignore */ }
            resolve();
          }, 2000);
          timer.unref?.();
          this.server.close(() => {
            clearTimeout(timer);
            resolve();
          });
          try { this.server.closeIdleConnections?.(); } catch { /* ignore */ }
        });
      }
    } catch (error) {
      logError("http.stop", error);
    }
  }

  authenticate(req) {
    try {
      const token = tokenFromRequest(req);
      const device = this.store.findActiveByToken(token);
      if (device) this.store.touchDevice(device.id);
      return device;
    } catch (error) {
      logError("http.authenticate", error);
      return undefined;
    }
  }

  hostAllowed(hostHeader) {
    const parsed = parseHostHeader(hostHeader);
    if (!parsed) return false;
    if ((parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
      && parsed.port === String(BIND_PORT)) {
      return true;
    }
    // config stores publicHost as a bare hostname, so a tunnel/proxy may add
    // :443 (or another port) to Host without changing the trusted hostname.
    const publicHost = normalizeConfiguredHost(this.publicHost);
    return publicHost !== "" && parsed.hostname === publicHost;
  }

  checkApiRequest(req) {
    const headers = req?.headers || {};
    if (!this.hostAllowed(headers.host)) {
      return { code: "HOST_REJECTED", message: "请求 Host 不在允许范围内" };
    }
    if (!originAllowed(req) || !secFetchSiteAllowed(req)) {
      return { code: "ORIGIN_REJECTED", message: "跨站请求被拒绝" };
    }
    return undefined;
  }

  async handleRequest(req, res) {
    setSecurityHeaders(res);
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
    } catch {
      sendText(res, 400, "bad request");
      return;
    }

    if (pathname === "/ws") {
      sendText(res, 426, "WebSocket upgrade required", "text/plain; charset=utf-8", { Upgrade: "websocket" });
      return;
    }

    if (pathname.startsWith("/api/")) {
      await this.handleApi(req, res, pathname);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "method not allowed", "text/plain; charset=utf-8", { Allow: "GET, HEAD" });
      return;
    }

    await this.serveStatic(req, res, pathname);
  }

  async handleApi(req, res, pathname) {
    try {
      const rejected = this.checkApiRequest(req);
      if (rejected) {
        sendJson(res, 403, { ok: false, code: rejected.code, message: rejected.message });
        return;
      }

      if (pathname === "/api/health") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "GET" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          service: "dsh-common-remote",
          version: VERSION,
          serverTime: Date.now(),
          listening: this.server.listening,
        });
        return;
      }

      if (pathname === "/api/pair") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
          return;
        }
        await this.handlePair(req, res);
        return;
      }

      if (pathname === "/api/me") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "GET" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        sendJson(res, 200, { ok: true, device: publicDevice(device), serverTime: Date.now() });
        return;
      }

      if (pathname === "/api/devices") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "GET" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        // Device management for the desktop settings page lives in
        // settings-api.js. The PWA-facing endpoint only exposes the caller's
        // own device so a stolen pairing cannot enumerate other devices.
        sendJson(res, 200, { ok: true, devices: [publicDevice(device)], serverTime: Date.now() });
        return;
      }

      if (pathname === "/api/push/public-key" || pathname === "/api/push/status") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "GET" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        if (!this.push) {
          sendJson(res, 503, { ok: false, code: "PUSH_UNAVAILABLE" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          publicKey: this.push.publicKey(),
          ...this.push.status(device.id),
          serverTime: Date.now(),
        });
        return;
      }

      if (pathname === "/api/push/subscribe") {
        if (req.method !== "POST" && req.method !== "DELETE") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST, DELETE" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        if (!this.push) {
          sendJson(res, 503, { ok: false, code: "PUSH_UNAVAILABLE" });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req, 32 * 1024);
        } catch {
          sendJson(res, 400, { ok: false, code: "BAD_JSON" });
          return;
        }
        if (req.method === "DELETE") {
          const endpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
          const removed = await this.push.removeEndpoint(device.id, endpoint);
          sendJson(res, 200, { ok: true, removed, ...this.push.status(device.id) });
          return;
        }
        const result = await this.push.subscribe(device.id, body?.subscription ?? body);
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/push/test") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        if (!this.push) {
          sendJson(res, 503, { ok: false, code: "PUSH_UNAVAILABLE" });
          return;
        }
        const result = await this.push.test(device.id);
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (pathname === "/api/attachments") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        if (!this.attachments) {
          sendJson(res, 503, { ok: false, code: "ATTACHMENTS_UNAVAILABLE" });
          return;
        }
        await this.attachments.handleUpload(req, res);
        return;
      }

      const attachmentMatch = /^\/api\/attachments\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (attachmentMatch) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "GET, HEAD" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        const id = attachmentMatch[1];
        const name = attachmentMatch[2];
        if (!name || name.includes("..") || name.includes("/") || name.includes("\\") || name.includes("\u0000")) {
          sendJson(res, 403, { ok: false, code: "INVALID_ATTACHMENT_PATH" });
          return;
        }
        if (!this.attachments) {
          sendJson(res, 503, { ok: false, code: "ATTACHMENTS_UNAVAILABLE" });
          return;
        }
        let download = false;
        try {
          download = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("download") === "1";
        } catch {
          download = false;
        }
        await this.attachments.sendDownload(req, res, id, name, download);
        return;
      }

      const revokeMatch = /^\/api\/devices\/([^/]+)\/revoke$/.exec(pathname);
      if (revokeMatch) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" }, { Allow: "POST" });
          return;
        }
        const device = this.authenticate(req);
        if (!device) {
          sendJson(res, 401, { ok: false, code: "UNAUTHORIZED" });
          return;
        }
        const id = revokeMatch[1];
        if (id !== device.id) {
          sendJson(res, 403, { ok: false, code: "FORBIDDEN", message: "只能吊销当前设备" });
          return;
        }
        const found = this.store.revokeDevice(id);
        if (!found) {
          sendJson(res, 404, { ok: false, code: "DEVICE_NOT_FOUND" });
          return;
        }
        this.wsHub.closeDevice(id);
        try { await this.push?.removeDevice?.(id); } catch (error) { logError("http.revokePush", error); }
        sendJson(res, 200, { ok: true, revoked: id, serverTime: Date.now() });
        return;
      }

      sendJson(res, 404, { ok: false, code: "NOT_FOUND" });
    } catch (error) {
      logError("http.api", error);
      sendJson(res, 500, { ok: false, code: "INTERNAL", message: "服务器内部错误" });
    }
  }

  async handlePair(req, res) {
    const ip = clientIp(req, this.publicHost);
    const sendLimited = () => {
      const retryAfter = this.limiter.retryAfterSeconds(ip);
      sendJson(
        res,
        429,
        { ok: false, code: "TOO_MANY_ATTEMPTS", message: "配对失败次数过多，请稍后再试" },
        { "Retry-After": String(retryAfter) },
      );
    };
    if (!this.limiter.allow(ip)) {
      sendLimited();
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error?.code === "BODY_TOO_LARGE") {
        sendJson(res, 413, { ok: false, code: "BODY_TOO_LARGE", message: "请求体过大" });
        return;
      }
      sendJson(res, 400, { ok: false, code: "BAD_JSON", message: "请求体不是合法 JSON" });
      return;
    }

    // Re-check after awaiting the body: concurrent requests must not overrun
    // either failure budget between the first check and consume().
    if (!this.limiter.allow(ip)) {
      sendLimited();
      return;
    }

    const result = this.pairing.consume(body.code);
    if (result.status !== "ok") {
      this.limiter.fail(ip);
      if (this.limiter.globalBlocked?.()) {
        // The global budget is exhausted, which means the active code may
        // have been observed through a distributed guessing run. Rotate it
        // immediately; requests stay blocked until the global window slides.
        try {
          this.pairing.rotate();
        } catch (error) {
          logError("http.pair.rotate", error);
        }
      }
      if (result.status === "used") {
        sendJson(res, 410, { ok: false, code: "PAIR_CODE_USED", message: "配对码已使用，请查看设置页获取新码" });
        return;
      }
      sendJson(res, 401, {
        ok: false,
        code: result.status === "expired" ? "PAIR_CODE_EXPIRED" : "PAIR_CODE_INVALID",
        message: result.status === "expired" ? "配对码已过期" : "配对码不正确",
      });
      return;
    }

    try {
      const token = randomToken();
      const device = {
        id: randomDeviceId(),
        name: sanitizeDeviceName(body.name, req.headers["user-agent"]),
        tokenHash: sha256Hex(token),
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      this.store.addDevice(device);
      // Persist the consumed code and the new device before handing out the
      // cookie, so a restart cannot resurrect a one-time code.
      await this.store.flush();
      setCookie(res, token);
      res.statusCode = 204;
      res.setHeader("Cache-Control", "no-store");
      res.end();
      log(`device paired: ${device.name} (${device.id})`);
    } catch (error) {
      logError("http.pair.createDevice", error);
      clearCookie(res);
      sendJson(res, 500, { ok: false, code: "PAIR_FAILED", message: "创建设备失败" });
    }
  }

  async serveStatic(req, res, pathname) {
    let relative;
    if (pathname === "/" || pathname === "/index.html" || pathname === "/pair" || pathname === "/pair/") relative = "index.html";
    else if (pathname === "/manifest.webmanifest") relative = "manifest.webmanifest";
    else if (pathname === "/manifest-dark.webmanifest") relative = "manifest-dark.webmanifest";
    else if (pathname === "/sw.js") relative = "sw.js";
    else if (pathname === "/app.js") relative = "app.js";
    else if (pathname === "/styles.css") relative = "styles.css";
    else if (pathname === "/version.txt") relative = "version.txt";
    else if (/^\/icons\/[a-z0-9._-]+$/i.test(pathname)) relative = pathname.slice(1);
    else {
      sendText(res, 404, "not found");
      return;
    }

    const filePath = path.resolve(PUBLIC_DIR, relative);
    if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`) && filePath !== PUBLIC_DIR) {
      sendText(res, 403, "forbidden");
      return;
    }

    let data;
    try {
      data = await fs.readFile(filePath);
    } catch (error) {
      if (error?.code !== "ENOENT") logError("http.static", error);
      sendText(res, 404, "not found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const type = CONTENT_TYPES.get(ext) || "application/octet-stream";
    const cacheControl = ext === ".png" || ext === ".svg"
      ? "public, max-age=604800"
      : "no-cache";

    res.statusCode = 200;
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", String(data.length));
    res.setHeader("Cache-Control", cacheControl);
    if (relative === "sw.js") res.setHeader("Service-Worker-Allowed", "/");
    if (type.startsWith("text/html")) res.setHeader("Content-Security-Policy", CSP);
    if (type === "application/manifest+json" || type.startsWith("text/html")) {
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    }
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(data);
  }
}
