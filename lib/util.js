import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const PREFIX = "[dsh-common-remote]";
export const COOKIE_NAME = "dsh_remote_token";
export const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export function log(...args) {
  try {
    console.log(PREFIX, ...args);
  } catch {
    // Logging must never be able to take the host down.
  }
}

export function logWarn(...args) {
  try {
    console.warn(PREFIX, ...args);
  } catch {
    // ignore
  }
}

export function logError(scope, error) {
  try {
    const message = error instanceof Error ? (error.stack || error.message) : String(error);
    console.error(PREFIX, `[${scope}]`, message);
  } catch {
    // ignore
  }
}

export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return path.resolve(fromEnv);
  return path.join(os.homedir(), ".dsh");
}

export function remoteDir() {
  return path.join(dshHome(), "remote");
}

export function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest();
}

export function sha256Hex(value) {
  return sha256(value).toString("hex");
}

export function safeEqualText(a, b) {
  // Hash both sides first so different lengths do not leak through timing.
  const left = sha256(a);
  const right = sha256(b);
  return crypto.timingSafeEqual(left, right);
}

export function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function randomDeviceId() {
  return `dev-${crypto.randomBytes(8).toString("hex")}`;
}

export function sixDigitCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

export function nowMs() {
  return Date.now();
}

export function sanitizeDeviceName(value, userAgent = "") {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw !== "") return raw.slice(0, 64);
  const ua = String(userAgent);
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android 设备";
  return "浏览器设备";
}

export function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== "string" || header === "") return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name !== "") out[name] = value;
  }
  return out;
}

export function tokenFromRequest(req) {
  const cookies = parseCookies(req?.headers?.cookie);
  return typeof cookies[COOKIE_NAME] === "string" ? cookies[COOKIE_NAME] : "";
}

export function clientIp(req, publicHost = "") {
  const raw = req?.socket?.remoteAddress || req?.connection?.remoteAddress || "unknown";
  const remote = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  const loopback = remote === "127.0.0.1" || remote === "::1";
  if (!loopback || typeof publicHost !== "string" || publicHost === "") return remote;
  const hostHeader = req?.headers?.host;
  if (typeof hostHeader !== "string") return remote;
  const host = hostHeader.startsWith("[")
    ? hostHeader.slice(1, hostHeader.indexOf("]"))
    : hostHeader.split(":")[0];
  if (host.toLowerCase() !== publicHost.toLowerCase()) return remote;
  // A loopback peer alone is not proof of a Cloudflare proxy: any local
  // process can connect and spoof CF-Connecting-IP. Require the additional
  // Cloudflare request marker (cf-ray) before trusting the header. The header
  // is not a secret, but it is not forwarded by arbitrary local proxies, and
  // combined with the Host/publicHost check it narrows the trust boundary to
  // requests actually proxied for this tunnel hostname.
  const ray = req?.headers?.["cf-ray"];
  if (typeof ray !== "string" || !/^[0-9a-f]{8,}-[a-z0-9]{3,}$/i.test(ray.trim())) return remote;
  const forwarded = req?.headers?.["cf-connecting-ip"];
  if (typeof forwarded !== "string") return remote;
  const value = forwarded.trim();
  if (value === "" || value.length > 64 || /[\s,]/.test(value)) return remote;
  return net.isIP(value) > 0 ? value : remote;
}

export function readJsonBody(req, limitBytes = 8 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const stream = req;
    stream.on("data", (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limitBytes) {
        fail(Object.assign(new Error("request body too large"), { code: "BODY_TOO_LARGE" }));
        try { stream.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buffer);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("JSON body must be an object"));
          return;
        }
        resolve(parsed);
      } catch (error) {
        reject(Object.assign(new Error(`invalid JSON body: ${error.message}`), { code: "BAD_JSON" }));
      }
    });
    stream.on("error", fail);
  });
}

export function sendJson(res, status, body, extraHeaders = {}) {
  try {
    if (res.headersSent) {
      res.end();
      return;
    }
    const payload = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
    res.setHeader("Content-Length", String(payload.length));
    res.end(payload);
  } catch (error) {
    logError("sendJson", error);
    try { res.destroy(); } catch { /* ignore */ }
  }
}

export function sendText(res, status, text, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  try {
    if (res.headersSent) {
      res.end();
      return;
    }
    const payload = Buffer.from(String(text), "utf8");
    res.statusCode = status;
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
    res.setHeader("Content-Length", String(payload.length));
    res.end(payload);
  } catch (error) {
    logError("sendText", error);
    try { res.destroy(); } catch { /* ignore */ }
  }
}

export function truncate(value, max = 200) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeStat(pathname) {
  try {
    return fs.statSync(pathname);
  } catch {
    return undefined;
  }
}
