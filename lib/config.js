import fs from "node:fs/promises";
import path from "node:path";
import { log, logError } from "./util.js";
import { getAdapterClass } from "./adapters/registry.js";

export const DEFAULT_PUSH_ALLOWED_HOSTS = [
  "fcm.googleapis.com",
  "web.push.apple.com",
  "*.push.apple.com",
  "*.notify.windows.com",
  "updates.push.services.mozilla.com",
  "*.push.services.mozilla.com",
];

export const DEFAULT_CONTEXT_TEXT = "本条来自手机 PWA：回复保持简短、先结论、不铺长表格或大段代码；需要细节时先问是否展开。";

/**
 * One card per backend agent. The PWA shows only these sessions; each agent
 * keeps a single fixed conversation instead of exposing DSH's session list.
 */
export const DEFAULT_AGENTS = [
  { id: "dsh", name: "DSH", type: "dsh", config: { sessionId: "session-00000000-0000-4000-8000-000000000000" } },
  { id: "openclaw", name: "小龙虾", type: "openclaw", config: { sessionId: "agent:main:webchat:direct:dsh-common-remote" } },
];

const HELP = "publicHost 是 Cloudflare 隧道域名，例如 dsh.example.com；只有请求来自 127.0.0.1 且 Host 等于该域名时，才信任 CF-Connecting-IP。通知内容 summary=摘要，none=不显示正文。pushAllowedHosts 是允许订阅的推送服务域名，支持 *.example.com 通配；列表外的 endpoint 会被拒绝。contextInjection/contextText 控制 PWA 消息是否向本轮模型注入“手机端、简短回复”的通道上下文。agents 是手机端展示的智能体列表，每项 = { id, name, type, config: { sessionId, ... } }，固定映射到一条会话；type 是已安装的适配器类型（dsh / openclaw），各适配器的字段由类型注册表给出。phoneApprovalGraceMs 是手机端抢答审批的提前量（毫秒，0 表示不提前），手机开着会话且在前台时，桌面端会等这么久才弹审批。";

function cleanHost(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "") return "";
  if (raw.includes("://") || raw.includes("/") || raw.includes("?") || raw.includes("#") || raw.includes(" ")) return "";
  if (raw.includes(":")) {
    const [host, port] = raw.split(":");
    if (port && !/^\d+$/.test(port)) return "";
    return host;
  }
  return raw;
}

function bool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

/** Phone head start before the desktop approval answerer is consulted (0 disables). */
function cleanGrace(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 4000;
  return Math.min(30_000, Math.max(0, Math.floor(number)));
}

function cleanAllowedHost(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "" || raw.length > 253) return "";
  const wildcard = raw.startsWith("*.");
  const host = wildcard ? raw.slice(2) : raw;
  if (host === "" || host.includes("/") || host.includes(":") || host.includes("?") || host.includes("#") || host.includes(" ")) return "";
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) return "";
  if (host.includes("..")) return "";
  return wildcard ? `*.${host}` : host;
}

function cleanAllowedHosts(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  for (const item of value) {
    const host = cleanAllowedHost(item);
    if (host !== "" && !out.includes(host)) out.push(host);
    if (out.length >= 100) break;
  }
  return out;
}

function cleanContextText(value, fallback) {
  if (typeof value !== "string") return fallback;
  const text = value.replace(/\r\n/g, "\n").trim();
  if (text === "") return fallback;
  return text.slice(0, 800);
}

function cloneAgent(agent) {
  return {
    id: agent.id,
    name: agent.name,
    type: agent.type,
    config: { ...(agent.config || {}) },
    ...(agent.disabled === true ? { disabled: true } : {}),
  };
}

function normalizeAgent(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return { error: "不是对象" };
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) return { error: "id 需为小写字母/数字/下划线/连字符（1-40 字符，以字母或数字开头）" };
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (name === "" || name.length > 60) return { error: "名称不能为空（≤60 字符）" };
  const legacyType = typeof item.backend === "string" ? item.backend.trim() : "";
  const type = typeof item.type === "string" && item.type.trim() !== "" ? item.type.trim() : legacyType;
  const cls = getAdapterClass(type);
  if (!cls) return { error: `未知的适配器类型：${type || "(空)"}` };
  const rawConfig = item.config && typeof item.config === "object"
    ? item.config
    : (typeof item.sessionId === "string" ? { sessionId: item.sessionId } : undefined);
  const config = cls.normalizeConfig(rawConfig);
  if (!config) return { error: `${cls.meta?.name || type} 的配置无效` };
  return {
    agent: {
      id,
      name,
      type,
      config: { ...config },
      ...(item.disabled === true ? { disabled: true } : {}),
    },
  };
}

/**
 * Validate + normalize an agents array. Strict mode throws on the first
 * invalid row (used by the settings API); load mode skips bad rows.
 * Legacy rows (`backend` + top-level `sessionId`) are migrated to `type` + `config`.
 */
export function normalizeAgents(value, { strict = false } = {}) {
  if (!Array.isArray(value)) {
    if (strict) throw new Error("agents 必须是数组");
    return [];
  }
  const out = [];
  const ids = new Set();
  const sessions = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const { agent, error } = normalizeAgent(value[index]);
    if (error) {
      if (strict) throw new Error(`第 ${index + 1} 个智能体配置无效：${error}`);
      continue;
    }
    if (ids.has(agent.id) || sessions.has(agent.config.sessionId)) {
      if (strict) throw new Error(`第 ${index + 1} 个智能体的 id 或会话与前面的重复`);
      continue;
    }
    ids.add(agent.id);
    sessions.add(agent.config.sessionId);
    out.push(agent);
    if (out.length >= 20) break;
  }
  return out;
}

function cleanAgents(value, fallback, { strict = false } = {}) {
  if (value === undefined || value === null) return fallback.map(cloneAgent);
  if (!Array.isArray(value)) {
    if (strict) throw new Error("agents 必须是数组");
    return fallback.map(cloneAgent);
  }
  return normalizeAgents(value, { strict });
}

export class RemoteConfig {
  constructor({ dir, overrides = {} }) {
    this.file = path.join(dir, "config.json");
    this.overrides = overrides && typeof overrides === "object" ? overrides : {};
    this.data = {
      publicHost: "",
      notifyMode: "summary",
      notifyAssistant: true,
      notifyApproval: true,
      notifySchedule: true,
      pushAllowedHosts: [...DEFAULT_PUSH_ALLOWED_HOSTS],
      contextInjection: true,
      contextText: DEFAULT_CONTEXT_TEXT,
      agents: DEFAULT_AGENTS.map(cloneAgent),
      phoneApprovalGraceMs: 4000,
    };
    this.loaded = false;
    // Serializes update() calls so concurrent settings patches cannot lose
    // each other's changes between snapshot, disk write, and commit.
    this.updateChain = Promise.resolve();
  }

  async load() {
    let fromFile = {};
    try {
      fromFile = JSON.parse(await fs.readFile(this.file, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") logError("config.load", error);
    }
    const merged = { ...this.data, ...(fromFile && typeof fromFile === "object" ? fromFile : {}) };
    this.data = {
      publicHost: cleanHost(merged.publicHost),
      notifyMode: merged.notifyMode === "none" ? "none" : "summary",
      notifyAssistant: bool(merged.notifyAssistant, true),
      notifyApproval: bool(merged.notifyApproval, true),
      notifySchedule: bool(merged.notifySchedule, true),
      pushAllowedHosts: cleanAllowedHosts(merged.pushAllowedHosts, DEFAULT_PUSH_ALLOWED_HOSTS),
      contextInjection: bool(merged.contextInjection, true),
      contextText: cleanContextText(merged.contextText, DEFAULT_CONTEXT_TEXT),
      agents: cleanAgents(merged.agents, DEFAULT_AGENTS),
      phoneApprovalGraceMs: cleanGrace(merged.phoneApprovalGraceMs),
    };
    const overrideHost = cleanHost(this.overrides.publicHost);
    if (overrideHost) this.data.publicHost = overrideHost;
    if (this.overrides.notifyMode === "summary" || this.overrides.notifyMode === "none") {
      this.data.notifyMode = this.overrides.notifyMode;
    }
    for (const key of ["notifyAssistant", "notifyApproval", "notifySchedule", "contextInjection"]) {
      if (typeof this.overrides[key] === "boolean") this.data[key] = this.overrides[key];
    }
    if (Array.isArray(this.overrides.pushAllowedHosts)) {
      this.data.pushAllowedHosts = cleanAllowedHosts(this.overrides.pushAllowedHosts, this.data.pushAllowedHosts);
    }
    if (typeof this.overrides.contextText === "string") {
      this.data.contextText = cleanContextText(this.overrides.contextText, this.data.contextText);
    }
    if (Array.isArray(this.overrides.agents)) {
      this.data.agents = cleanAgents(this.overrides.agents, this.data.agents);
    }
    this.loaded = true;
    await this.ensureFile(fromFile);
    log(`config loaded; publicHost=${this.data.publicHost || "(none)"}, pushHosts=${this.data.pushAllowedHosts.length}`);
  }

  async ensureFile(existing) {
    try {
      await fs.access(this.file);
      return;
    } catch {
      // Create the documented defaults once; never overwrite an existing file.
    }
    const body = {
      _help: HELP,
      ...this.data,
      ...(existing && typeof existing === "object" ? { _note: "existing file was missing; defaults written" } : {}),
    };
    try {
      await fs.writeFile(this.file, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.chmod(this.file, 0o600).catch(() => {});
    } catch (error) {
      logError("config.ensureFile", error);
    }
  }

  get(key) {
    return this.data[key];
  }

  all() {
    return { ...this.data, pushAllowedHosts: [...this.data.pushAllowedHosts], agents: this.data.agents.map(cloneAgent) };
  }

  async update(patch) {
    // Build `next` inside the serialized task so a queued update applies to
    // the latest committed data rather than a stale snapshot.
    const run = this.updateChain.then(() => this.applyUpdate(patch));
    this.updateChain = run.catch(() => {});
    return run;
  }

  async applyUpdate(patch) {
    const next = {
      ...this.data,
      pushAllowedHosts: [...this.data.pushAllowedHosts],
      agents: this.data.agents.map(cloneAgent),
    };
    if (patch && typeof patch === "object") {
      if (typeof patch.publicHost === "string") next.publicHost = cleanHost(patch.publicHost);
      if (patch.notifyMode === "summary" || patch.notifyMode === "none") next.notifyMode = patch.notifyMode;
      for (const key of ["notifyAssistant", "notifyApproval", "notifySchedule", "contextInjection"]) {
        if (typeof patch[key] === "boolean") next[key] = patch[key];
      }
      if (Array.isArray(patch.pushAllowedHosts)) {
        next.pushAllowedHosts = cleanAllowedHosts(patch.pushAllowedHosts, next.pushAllowedHosts);
      }
      if (typeof patch.contextText === "string") {
        next.contextText = cleanContextText(patch.contextText, next.contextText);
      }
      if (Array.isArray(patch.agents)) {
        next.agents = cleanAgents(patch.agents, next.agents, { strict: true });
      }
      if (patch.phoneApprovalGraceMs !== undefined) {
        next.phoneApprovalGraceMs = cleanGrace(patch.phoneApprovalGraceMs);
      }
    }
    const body = {
      _help: HELP,
      ...next,
      pushAllowedHosts: [...next.pushAllowedHosts],
      agents: next.agents.map(cloneAgent),
    };
    // Write to a temporary file and rename atomically. If anything fails the
    // in-memory config is left at its previous committed value.
    const tmp = `${this.file}.tmp`;
    try {
      await fs.writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.chmod(tmp, 0o600).catch(() => {});
      await fs.rename(tmp, this.file);
    } catch (error) {
      try { await fs.unlink(tmp); } catch { /* ignore cleanup failure */ }
      logError("config.save", error);
      throw error;
    }
    this.data = next;
    return this.all();
  }
}
