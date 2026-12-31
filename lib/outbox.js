import fs from "node:fs/promises";
import path from "node:path";
import { log, logError, nowMs } from "./util.js";

const MAX_RECORDS = 1000;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_BACKOFF_MS = 30_000;
// Must stay >= the send-path block limit enforced by attachments.js
// (currently 24 blocks per message) so durable records never lose blocks.
const MAX_STORED_BLOCKS = 24;

function validAttachmentBlock(block) {
  if (!block || typeof block !== "object") return false;
  if (block.type !== "image" && block.type !== "file") return false;
  const ref = block.attachment;
  const refId = ref && typeof ref === "object"
    ? (typeof ref.attachmentId === "string" ? ref.attachmentId : ref.id)
    : undefined;
  return (typeof refId === "string" && refId !== "")
    || (typeof block.attachmentId === "string" && block.attachmentId !== "");
}

/**
 * Keep only the block kinds the PWA can render and the host can accept.
 * Image/file blocks are the reason a record may legitimately have no text.
 */
function normalizeBlocks(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const block of value.slice(0, MAX_STORED_BLOCKS)) {
    if (!block || typeof block !== "object" || typeof block.type !== "string") continue;
    if (block.type === "text") {
      if (typeof block.text !== "string" || block.text === "") continue;
      out.push({ type: "text", text: block.text.slice(0, 20_000) });
      continue;
    }
    if (validAttachmentBlock(block)) out.push(block);
  }
  return out;
}

function normalizeRecord(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const clientMsgId = typeof raw.clientMsgId === "string" ? raw.clientMsgId.slice(0, 200) : "";
  const threadId = typeof raw.threadId === "string" ? raw.threadId.slice(0, 200) : "";
  const hostMessageId = typeof raw.hostMessageId === "string" ? raw.hostMessageId : "";
  const text = typeof raw.text === "string" ? raw.text.slice(0, 20_000) : "";
  // `blocks` is accepted as a legacy alias for older records; the current
  // send path stores hostBlocks/publicBlocks.
  const hostBlocks = normalizeBlocks(Array.isArray(raw.hostBlocks) ? raw.hostBlocks : raw.blocks);
  const publicBlocks = normalizeBlocks(Array.isArray(raw.publicBlocks) ? raw.publicBlocks : raw.blocks);
  const hasBlocks = hostBlocks.length > 0 || publicBlocks.length > 0;
  // Pure image/file messages have no text but are still valid, durable sends.
  if (!clientMsgId || !threadId || !hostMessageId || (!text && !hasBlocks)) return undefined;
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
    ...(hostBlocks.length > 0 ? { hostBlocks } : {}),
    ...(publicBlocks.length > 0 ? { publicBlocks } : {}),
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
  constructor({ dir, adapter } = {}) {
    this.dir = dir;
    this.file = path.join(dir, "outbox.jsonl");
    // Optional for embedders that construct the outbox with its adapter; the
    // thread service passes it explicitly to load()/reconcileSending().
    this.adapter = adapter;
    this.records = new Map();
    this.saveChain = Promise.resolve();
    this.loaded = false;
  }

  async load(options = {}) {
    const adapter = options && typeof options.getMessages === "function"
      ? options
      : (options?.adapter || this.adapter);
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
    this.loaded = true;
    this.prune();
    // A crash while a send was in flight leaves `sending` behind. Do not
    // blindly re-deliver: reconcile against host history first. Without an
    // adapter the record stays `sending`; the delivery pump reconciles it
    // again through reconcileSending() before any resend.
    if (adapter) await this.reconcileSending(adapter);
    return this;
  }

  /**
   * Resolve in-flight (`sending`) records left by a crash or a failed save.
   *
   * - The deterministic host message id is checked against the adapter's
   *   history (`getMessages`). Found => the host already accepted it, mark
   *   delivered and never send it again.
   * - Confirmed absent => put it back in the queue so it is not lost.
   * - History unavailable (host offline) => leave `sending`; the caller must
   *   reconcile again later instead of resending blindly.
   *
   * OpenClaw history ids are synthesized (`oc-...`), not the host message id,
   * so a lookup there can never confirm delivery. Absence on such a backend is
   * not proof of non-delivery; we requeue (at-least-once) so a message is
   * never silently lost. OpenClaw's gateway send has no idempotency key, so a
   * crash between send and markDelivered can duplicate one message; that is
   * preferred over dropping it. DSH records its deterministic id in history,
   * so the check is exact there.
   */
  async reconcileSending(adapter, { clientMsgId } = {}) {
    const outcomes = [];
    let changed = false;
    for (const record of [...this.records.values()]) {
      if (record.status !== "sending") continue;
      if (clientMsgId !== undefined && record.clientMsgId !== clientMsgId) continue;
      let checked = false;
      let found = false;
      if (adapter && typeof adapter.getMessages === "function") {
        try {
          const messages = await adapter.getMessages(record.threadId);
          if (Array.isArray(messages)) {
            checked = true;
            found = messages.some((message) => message && message.id === record.hostMessageId);
          }
        } catch (error) {
          logError("outbox.reconcileSending", error);
        }
      }
      if (found) {
        record.status = "delivered";
        record.updatedAt = nowMs();
        record.nextAt = record.updatedAt;
        delete record.lastError;
        changed = true;
        outcomes.push({ clientMsgId: record.clientMsgId, status: "delivered" });
      } else if (checked) {
        record.status = "queued";
        record.updatedAt = nowMs();
        record.nextAt = record.updatedAt;
        changed = true;
        outcomes.push({ clientMsgId: record.clientMsgId, status: "queued" });
      } else {
        outcomes.push({ clientMsgId: record.clientMsgId, status: "sending" });
      }
    }
    if (changed) await this.save();
    return outcomes;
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
    const previous = new Map(this.records);
    const record = {
      id: clientMsgId,
      clientMsgId,
      threadId,
      hostMessageId,
      text,
      ...(Array.isArray(hostBlocks) ? { hostBlocks: hostBlocks.slice(0, MAX_STORED_BLOCKS) } : {}),
      ...(Array.isArray(publicBlocks) ? { publicBlocks: publicBlocks.slice(0, MAX_STORED_BLOCKS) } : {}),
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
    try {
      await this.save();
    } catch (error) {
      // The record was never durable: roll back so a subsequent retry does
      // not see it as an existing accepted message and the caller can tell
      // the client the enqueue failed.
      this.records = previous;
      throw error;
    }
    return record;
  }

  /** Persist the transition to `sending` before handing the message to the host. */
  async markSending(clientMsgId) {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    if (record.status === "sending") return record;
    const before = { ...record };
    record.status = "sending";
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt;
    try {
      await this.save();
    } catch (error) {
      restoreRecord(record, before);
      throw error;
    }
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
    try {
      await this.save();
    } catch (error) {
      // The host already accepted the message. Keep the in-memory record
      // delivered (never downgrade it to failed/queued) and surface the write
      // failure; the on-disk `sending` record is reconciled on next load.
      throw error;
    }
    return record;
  }

  async defer(clientMsgId, delayMs = 2000, reason = "host offline") {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    const before = { ...record };
    record.status = "queued";
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt + Math.max(500, delayMs);
    record.lastError = reason;
    try {
      await this.save();
    } catch (error) {
      restoreRecord(record, before);
      throw error;
    }
    return record;
  }

  /**
   * Keep a `sending` record in reconciliation state and retry the history
   * check later. Used when the host is offline and history cannot be read.
   */
  async scheduleReconcile(clientMsgId, delayMs = 2000, reason = "history unavailable") {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    const before = { ...record };
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt + Math.max(500, delayMs);
    record.lastError = reason;
    try {
      await this.save();
    } catch (error) {
      restoreRecord(record, before);
      throw error;
    }
    return record;
  }

  async markFailed(clientMsgId, error) {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    const before = { ...record };
    record.status = "failed";
    record.updatedAt = nowMs();
    record.nextAt = record.updatedAt;
    record.lastError = String(error instanceof Error ? error.message : error).slice(0, 500);
    try {
      await this.save();
    } catch (saveError) {
      restoreRecord(record, before);
      throw saveError;
    }
    return record;
  }

  async markRetry(clientMsgId, error) {
    const record = this.records.get(clientMsgId);
    if (!record) return undefined;
    const before = { ...record };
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
    try {
      await this.save();
    } catch (saveError) {
      restoreRecord(record, before);
      throw saveError;
    }
    return record;
  }

  /**
   * Queue one atomic rewrite. The returned promise rejects when the write
   * fails (callers must handle it); the internal chain recovers so later
   * writes still run.
   */
  async save() {
    const write = this.saveChain.then(() => this.writeNow());
    this.saveChain = write.catch(() => {});
    return write;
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
    await this.saveChain;
    await this.writeNow();
  }
}

function restoreRecord(record, before) {
  for (const key of Object.keys(record)) {
    if (!(key in before)) delete record[key];
  }
  Object.assign(record, before);
}
