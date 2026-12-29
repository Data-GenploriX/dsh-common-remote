import fs from "node:fs/promises";
import path from "node:path";
import { log, logError, nowMs } from "./util.js";

const MAX_RECORDS = 1000;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_BACKOFF_MS = 30_000;

function normalizeRecord(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const clientMsgId = typeof raw.clientMsgId === "string" ? raw.clientMsgId.slice(0, 200) : "";
  const threadId = typeof raw.threadId === "string" ? raw.threadId.slice(0, 200) : "";
  const hostMessageId = typeof raw.hostMessageId === "string" ? raw.hostMessageId : "";
  const text = typeof raw.text === "string" ? raw.text.slice(0, 20_000) : "";
  if (!clientMsgId || !threadId || !hostMessageId || !text) return undefined;
  const status = ["queued", "sending", "delivered", "failed"].includes(raw.status) ? raw.status : "queued";
  const createdAt = Number.isSafeInteger(raw.createdAt) ? raw.createdAt : nowMs();
  const updatedAt = Number.isSafeInteger(raw.updatedAt) ? raw.updatedAt : createdAt;
  const attempts = Number.isSafeInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0;
  const nextAt = Number.isSafeInteger(raw.nextAt) ? raw.nextAt : createdAt;
  return {
    id: typeof raw.id === "string" ? raw.id : clientMsgId,
    clientMsgId,
    threadId,
    hostMessageId,
    text,
    ...(Array.isArray(raw.hostBlocks) ? { hostBlocks: raw.hostBlocks.slice(0, 12) } : {}),
    ...(Array.isArray(raw.publicBlocks) ? { publicBlocks: raw.publicBlocks.slice(0, 12) } : {}),
    status,
    attempts,
    nextAt,
    createdAt,
    updatedAt,
    ...(typeof raw.lastError === "string" ? { lastError: raw.lastError.slice(0, 500) } : {}),
  };
}

function backoffFor(attempts) {
  return Math.min(MAX_BACKOFF_MS, 1000 * (2 ** Math.max(0, attempts)));
}

/**
 * Durable per-plugin outbox. One JSON object per line under
 * `$DSH_HOME/remote/outbox.jsonl`; rewrites stay atomic.
 */
export class Outbox {
  constructor({ dir }) {
    this.dir = dir;
    this.file = path.join(dir, "outbox.jsonl");
    this.records = new Map();
    this.saveChain = Promise.resolve();
    this.loaded = false;
  }

  async load() {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const text = await fs.readFile(this.file, "utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.trim() === "") continue;
        try {
          const record = normalizeRecord(JSON.parse(line));
          if (record) this.records.set(record.clientMsgId, record);
        } catch (error) {
          logError("outbox.parseLine", error);
        }
      }
      log(`outbox loaded: ${this.records.size} record(s)`);
    } catch (error) {
      if (error?.code !== "ENOENT") logError("outbox.load", error);
    }
    // A crash while a send was in flight leaves `sending` behind. Put it back
    // in the queue; the deterministic host message id keeps duplicates
    // recognizable at the host boundary.
    for (const record of this.records.values()) {
      if (record.status === "sending") {
        record.status = "queued";
        record.nextAt = nowMs();
      }
    }
    this.loaded = true;
    this.prune();
    return this;
  }

  totalBytes() {
    let total = 0;
    for (const record of this.records.values()) total += Buffer.byteLength(JSON.stringify(record), "utf8");
    return total;
  }

  prune() {
    if (this.records.size > MAX_RECORDS) {
      const delivered = [...this.records.values()]
        .filter((record) => record.status === "delivered")
        .sort((a, b) => a.updatedAt - b.updatedAt);
      while (this.records.size > MAX_RECORDS && delivered.length > 0) {
        this.records.delete(delivered.shift().clientMsgId);
      }
    }
    if (this.totalBytes() <= MAX_TOTAL_BYTES) return;
    const removable = [...this.records.values()]
      .filter((record) => record.status === "delivered" || record.status === "failed")
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (this.totalBytes() > MAX_TOTAL_BYTES && removable.length > 0) {
      this.records.delete(removable.shift().clientMsgId);
    }
  }

  find(clientMsgId) {
    return this.records.get(clientMsgId);
  }

  pendingThreads() {
    const ids = new Set();
    for (const record of this.records.values()) {
      if (record.status === "queued" || record.status === "sending") ids.add(record.threadId);
    }
    return [...ids];
  }

  nextForThread(threadId) {
    const pending = [...this.records.values()]
      .filter((record) => record.threadId === threadId && (record.status === "queued" || record.status === "sending"))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return pending[0];
  }

  async enqueue({ threadId, clientMsgId, hostMessageId, text, hostBlocks, publicBlocks }) {
    const existing = this.records.get(clientMsgId);
    if (existing) return existing;
    const now = nowMs();
    const record = {
      id: clientMsgId,
      clientMsgId,
      threadId,
      hostMessageId,
      text,
      ...(Array.isArray(hostBlocks) ? { hostBlocks: hostBlocks.slice(0, 12) } : {}),
      ...(Array.isArray(publicBlocks) ? { publicBlocks: publicBlocks.slice(0, 12) } : {}),
      status: "queued",
      attempts: 0,
      nextAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(clientMsgId, record);
    this.prune();
    if (this.totalBytes() > MAX_TOTAL_BYTES) {
      this.records.delete(clientMsgId);
      throw Object.assign(new Error("outbox byte quota exceeded"), { code: "OUTBOX_FULL" });
    }
    await this.save();
    return record;
  }

  async markDelivered(clientMsgId, hostMessageId) {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    record.status = "delivered";
    record.hostMessageId = hostMessageId || record.hostMessageId;
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt;
    delete record.lastError;
    await this.save();
    return record;
  }

  async defer(clientMsgId, delayMs = 2000, reason = "host offline") {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    record.status = "queued";
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt + Math.max(500, delayMs);
    record.lastError = reason;
    await this.save();
    return record;
  }

  async markFailed(clientMsgId, error) {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    record.status = "failed";
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt;
    record.lastError = String(error instanceof Error ? error.message : error).slice(0, 500);
    await this.save();
    return record;
  }

  async markRetry(clientMsgId, error) {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    record.attempts += 1;
    record.updatedAt = nowMs();
    record.lastError = String(error instanceof Error ? error.message : error).slice(0, 500);
    if (record.attempts >= MAX_ATTEMPTS) {
      record.status = "failed";
      record.nextAt = record.updatedAt;
    } else {
      record.status = "queued";
      record.nextAt = record.updatedAt + backoffFor(record.attempts);
    }
    await this.save();
    return record;
  }

  async save() {
    this.saveChain = this.saveChain
      .then(() => this.writeNow())
      .catch((error) => logError("outbox.save", error));
    return this.saveChain;
  }

  async writeNow() {
    const records = [...this.records.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const payload = records.length === 0
      ? ""
      : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    const tmp = `${this.file}.tmp`;
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  async flush() {
    try {
      await this.saveChain;
      await this.writeNow();
    } catch (error) {
      logError("outbox.flush", error);
    }
  }
}
