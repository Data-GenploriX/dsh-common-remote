import fs from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import webpush from "web-push";
import { DEFAULT_PUSH_ALLOWED_HOSTS } from "./config.js";
import { log, logError, logWarn, nowMs } from "./util.js";

const VAPID_FILE = "vapid.json";
const SUBSCRIPTIONS_FILE = "push-subscriptions.json";
const MAX_SUBSCRIPTIONS_PER_DEVICE = 10;
const MAX_SUBSCRIPTIONS = 500;

function normalizeSubscription(value) {
  if (!value || typeof value !== "object") return undefined;
  let url;
  try {
    url = new URL(value.endpoint);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const p256dh = value.keys?.p256dh;
  const auth = value.keys?.auth;
  if (typeof p256dh !== "string" || p256dh === "" || typeof auth !== "string" || auth === "") return undefined;
  return {
    endpoint: url.toString(),
    expirationTime: typeof value.expirationTime === "number" ? value.expirationTime : null,
    keys: { p256dh, auth },
  };
}

function normalizeStore(raw) {
  const devices = {};
  const source = raw && typeof raw === "object" && raw.devices && typeof raw.devices === "object" ? raw.devices : {};
  for (const [deviceId, list] of Object.entries(source)) {
    if (typeof deviceId !== "string" || !Array.isArray(list)) continue;
    const items = [];
    for (const item of list) {
      const subscription = normalizeSubscription(item?.subscription ?? item);
      if (!subscription) continue;
      items.push({
        subscription,
        createdAt: Number.isSafeInteger(item?.createdAt) ? item.createdAt : nowMs(),
        lastSeenAt: Number.isSafeInteger(item?.lastSeenAt) ? item.lastSeenAt : nowMs(),
      });
      if (items.length >= MAX_SUBSCRIPTIONS_PER_DEVICE) break;
    }
    if (items.length > 0) devices[deviceId] = items;
  }
  return devices;
}

function hostPatternMatches(pattern, host) {
  if (typeof pattern !== "string" || pattern === "") return false;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return host.endsWith(suffix) || host === pattern.slice(2);
  }
  return host === pattern;
}

export class PushService {
  constructor({ dir, config, unread }) {
    this.dir = dir;
    this.config = config;
    this.unread = unread;
    this.vapidFile = path.join(dir, VAPID_FILE);
    this.subscriptionsFile = path.join(dir, SUBSCRIPTIONS_FILE);
    this.vapid = undefined;
    this.devices = {};
    this.ready = false;
    this.agent = process.env.DSH_REMOTE_PUSH_TEST_ALLOW_SELF_SIGNED === "1"
      ? new https.Agent({ rejectUnauthorized: false })
      : undefined;
    this.saveChain = Promise.resolve();
  }

  async start() {
    await this.loadVapid();
    await this.loadSubscriptions();
    if (this.vapid) {
      try {
        webpush.setVapidDetails("mailto:dsh-common-remote@localhost", this.vapid.publicKey, this.vapid.privateKey);
        this.ready = true;
      } catch (error) {
        logError("push.setVapidDetails", error);
        this.ready = false;
      }
    }
    log(`push ${this.ready ? "enabled" : "disabled"}; ${this.subscriptionCount()} subscription(s)`);
  }

  async loadVapid() {
    try {
      const raw = JSON.parse(await fs.readFile(this.vapidFile, "utf8"));
      if (typeof raw?.publicKey === "string" && typeof raw?.privateKey === "string") {
        this.vapid = { publicKey: raw.publicKey, privateKey: raw.privateKey };
        return;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") logError("push.loadVapid", error);
    }
    try {
      const keys = webpush.generateVAPIDKeys();
      this.vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey };
      await fs.writeFile(this.vapidFile, `${JSON.stringify({ ...this.vapid, createdAt: nowMs() }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.chmod(this.vapidFile, 0o600).catch(() => {});
      log("push VAPID keypair generated");
    } catch (error) {
      logError("push.generateVapid", error);
      this.vapid = undefined;
    }
  }

  async loadSubscriptions() {
    try {
      this.devices = normalizeStore(JSON.parse(await fs.readFile(this.subscriptionsFile, "utf8")));
    } catch (error) {
      if (error?.code !== "ENOENT") logError("push.loadSubscriptions", error);
      this.devices = {};
    }
  }

  subscriptionCount() {
    let count = 0;
    for (const list of Object.values(this.devices)) count += list.length;
    return count;
  }

  deviceCount() {
    return Object.keys(this.devices).length;
  }

  status(deviceId) {
    return {
      configured: Boolean(this.vapid) && this.ready,
      subscriptions: this.subscriptionCount(),
      devices: this.deviceCount(),
      ownSubscriptions: deviceId ? (this.devices[deviceId]?.length || 0) : 0,
      mode: this.config?.get("notifyMode") || "summary",
      notifyAssistant: this.config?.get("notifyAssistant") !== false,
      notifyApproval: this.config?.get("notifyApproval") !== false,
      notifySchedule: this.config?.get("notifySchedule") !== false,
    };
  }

  publicKey() {
    return this.vapid?.publicKey || "";
  }

  allowedHosts() {
    const configured = this.config?.get?.("pushAllowedHosts");
    return Array.isArray(configured) ? configured : DEFAULT_PUSH_ALLOWED_HOSTS;
  }

  isAllowedEndpoint(endpoint) {
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "https:") return false;
      const host = url.hostname.toLowerCase();
      return this.allowedHosts().some((pattern) => hostPatternMatches(pattern, host));
    } catch {
      return false;
    }
  }

  endpointHost(endpoint) {
    try {
      return new URL(endpoint).hostname.toLowerCase();
    } catch {
      return "(invalid)";
    }
  }

  async save() {
    this.saveChain = this.saveChain
      .then(async () => {
        const body = {
          version: 1,
          devices: this.devices,
        };
        await fs.writeFile(this.subscriptionsFile, `${JSON.stringify(body, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        await fs.chmod(this.subscriptionsFile, 0o600).catch(() => {});
      })
      .catch((error) => logError("push.save", error));
    return this.saveChain;
  }

  async subscribe(deviceId, subscription) {
    if (!this.ready) return { ok: false, code: "PUSH_DISABLED", message: "推送未配置" };
    const normalized = normalizeSubscription(subscription);
    if (!deviceId || !normalized) return { ok: false, code: "SUBSCRIPTION_INVALID", message: "订阅格式不正确" };
    if (!this.isAllowedEndpoint(normalized.endpoint)) {
      const host = this.endpointHost(normalized.endpoint);
      return {
        ok: false,
        code: "PUSH_ENDPOINT_NOT_ALLOWED",
        message: `推送服务 ${host} 不在允许列表内；请在 config.json 的 pushAllowedHosts 中添加该域名后重试。`,
      };
    }
    for (const [otherId, list] of Object.entries(this.devices)) {
      const kept = list.filter((entry) => entry.subscription.endpoint !== normalized.endpoint);
      if (kept.length === 0) delete this.devices[otherId];
      else this.devices[otherId] = kept;
    }
    const list = this.devices[deviceId] || [];
    const existing = list.find((entry) => entry.subscription.endpoint === normalized.endpoint);
    if (existing) {
      existing.subscription = normalized;
      existing.lastSeenAt = nowMs();
    } else {
      list.push({ subscription: normalized, createdAt: nowMs(), lastSeenAt: nowMs() });
    }
    this.devices[deviceId] = list.slice(-MAX_SUBSCRIPTIONS_PER_DEVICE);
    let total = this.subscriptionCount();
    if (total > MAX_SUBSCRIPTIONS) {
      const oldestDevice = Object.entries(this.devices)
        .sort(([, a], [, b]) => (a[0]?.lastSeenAt || 0) - (b[0]?.lastSeenAt || 0))[0];
      if (oldestDevice) {
        oldestDevice[1].shift();
        if (oldestDevice[1].length === 0) delete this.devices[oldestDevice[0]];
      }
    }
    await this.save();
    return { ok: true, subscriptions: this.subscriptionCount(), ownSubscriptions: this.devices[deviceId]?.length || 0 };
  }

  async removeDevice(deviceId) {
    if (!deviceId || !this.devices[deviceId]) return false;
    delete this.devices[deviceId];
    await this.save();
    return true;
  }

  async removeEndpoint(deviceId, endpoint) {
    const list = this.devices[deviceId] || [];
    const next = endpoint
      ? list.filter((entry) => entry.subscription.endpoint !== endpoint)
      : [];
    if (next.length === 0) delete this.devices[deviceId];
    else this.devices[deviceId] = next;
    await this.save();
    return list.length !== next.length;
  }

  payload({ kind, threadId, summary }) {
    const mode = this.config?.get("notifyMode") || "summary";
    const body = mode === "summary" && typeof summary === "string"
      ? summary.replace(/\s+/g, " ").trim().slice(0, 120)
      : "";
    const badge = this.unread?.total?.() ?? 0;
    return {
      title: "DSH",
      body,
      tag: typeof threadId === "string" ? threadId : "dsh-remote",
      data: {
        threadId: typeof threadId === "string" ? threadId : null,
        kind,
        badge,
      },
      badge,
      icon: "/icons/icon-192.png",
      renotify: true,
      timestamp: nowMs(),
    };
  }

  notify({ kind, threadId, summary }) {
    try {
      if (process.env.DSH_REMOTE_DEBUG_PUSH === "1") {
        log(`push notify ${kind} ready=${this.ready} subscriptions=${this.subscriptionCount()}`);
      }
      if (!this.ready) return;
      if (kind === "assistant" && this.config?.get("notifyAssistant") === false) return;
      if (kind === "approval" && this.config?.get("notifyApproval") === false) return;
      if (kind === "schedule" && this.config?.get("notifySchedule") === false) return;
      if (this.subscriptionCount() === 0) return;
      const data = this.payload({ kind, threadId, summary });
      void this.deliver(data).catch((error) => logError("push.deliver", error));
    } catch (error) {
      logError("push.notify", error);
    }
  }

  async deliver(payload, onlyDeviceId) {
    const jobs = [];
    for (const [deviceId, list] of Object.entries(this.devices)) {
      if (onlyDeviceId && deviceId !== onlyDeviceId) continue;
      for (const entry of list) jobs.push({ deviceId, entry, subscription: entry.subscription });
    }
    let sent = 0;
    let removed = 0;
    let skipped = 0;
    for (const job of jobs) {
      if (!this.isAllowedEndpoint(job.subscription.endpoint)) {
        skipped += 1;
        logWarn(`push skipped: ${this.endpointHost(job.subscription.endpoint)} is not in pushAllowedHosts`);
        continue;
      }
      try {
        await webpush.sendNotification(job.subscription, JSON.stringify(payload), {
          TTL: 3600,
          urgency: "high",
          ...(this.agent ? { agent: this.agent } : {}),
        });
        sent += 1;
        const list = this.devices[job.deviceId] || [];
        const current = list.find((entry) => entry.subscription.endpoint === job.subscription.endpoint);
        if (current) current.lastSeenAt = nowMs();
      } catch (error) {
        const statusCode = error?.statusCode || error?.status;
        if (statusCode === 404 || statusCode === 410) {
          await this.removeEndpoint(job.deviceId, job.subscription.endpoint);
          removed += 1;
        } else {
          logError("push.send", error);
        }
      }
    }
    if (sent > 0) await this.save();
    return { sent, removed, skipped, total: jobs.length };
  }

  async test(deviceId) {
    if (!this.ready) return { ok: false, code: "PUSH_DISABLED", message: "推送未配置" };
    if (deviceId && !(this.devices[deviceId]?.length)) {
      return { ok: false, code: "NO_SUBSCRIPTION", message: "该设备还没有订阅" };
    }
    if (!deviceId && this.subscriptionCount() === 0) {
      return { ok: false, code: "NO_SUBSCRIPTION", message: "还没有任何订阅" };
    }
    const payload = {
      title: "DSH",
      body: "测试推送：通知链路正常",
      tag: "dsh-test",
      data: { threadId: null, kind: "test", badge: this.unread?.total?.() ?? 0 },
      badge: this.unread?.total?.() ?? 0,
      icon: "/icons/icon-192.png",
      timestamp: nowMs(),
    };
    const result = await this.deliver(payload, deviceId);
    return { ok: result.sent > 0, ...result };
  }
}
