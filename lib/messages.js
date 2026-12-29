import crypto from "node:crypto";
import { sha256 } from "./util.js";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * The host message id is derived from the client id so a retry never creates a
 * second host message. PWA clients normally send a UUID, which is reused as-is.
 */
export function hostMessageIdFor(clientMsgId) {
  const text = String(clientMsgId);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) {
    return text.toLowerCase();
  }
  const bytes = Buffer.from(sha256(text).subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function createUserMessage({ id, blocks, source = { kind: "user" } }) {
  return deepFreeze(structuredClone({
    id,
    role: "user",
    content: blocks,
    source,
  }));
}

export function textBlocksOf(blocks, max = 20_000) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  let used = 0;
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== "text" || typeof block.text !== "string") continue;
    const remaining = max - used;
    if (remaining <= 0) break;
    const text = block.text.slice(0, remaining);
    used += text.length;
    if (text !== "") out.push({ type: "text", text });
  }
  return out;
}

export function textFromBlocks(blocks, max = 20_000) {
  return textBlocksOf(blocks, max).map((block) => block.text).join("\n");
}

export function messageId(prefix = "msg") {
  return `${prefix}-${crypto.randomUUID()}`;
}
