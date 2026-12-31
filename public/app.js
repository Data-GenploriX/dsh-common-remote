"use strict";

const pairView = document.getElementById("pair-view");
const threadsView = document.getElementById("threads-view");
const threadView = document.getElementById("thread-view");
const pairForm = document.getElementById("pair-form");
const pairCode = document.getElementById("pair-code");
const pairButton = document.getElementById("pair-button");
const pairNotice = document.getElementById("pair-notice");
const pairError = document.getElementById("pair-error");
const threadList = document.getElementById("thread-list");
const threadsCount = document.getElementById("threads-count");
const threadsEmpty = document.getElementById("threads-empty");
const connectionDot = document.getElementById("connection-dot");
const refreshButton = document.getElementById("refresh-button");
const hardRefreshButton = document.getElementById("hard-refresh-button");
const offlineBanner = document.getElementById("offline-banner");
const toast = document.getElementById("toast");
const installHint = document.getElementById("install-hint");
const installHintText = document.getElementById("install-hint-text");
const installButton = document.getElementById("install-button");
const backButton = document.getElementById("back-button");
const threadTitle = document.getElementById("thread-title");
const threadSubtitle = document.getElementById("thread-subtitle");
const threadReply = document.getElementById("thread-reply");
const messageList = document.getElementById("message-list");
const scrollBottomButton = document.getElementById("scroll-bottom");
const messageInput = document.getElementById("message-input");
const composer = document.getElementById("composer");
const sendButton = document.getElementById("send-button");
const stopButton = document.getElementById("stop-button");
const threadEmpty = document.getElementById("thread-empty");
const threadLoading = document.getElementById("thread-loading");
const fileInput = document.getElementById("file-input");
const attachButton = document.getElementById("attach-button");
const pendingAttachmentBox = document.getElementById("pending-attachment");
const notifyButton = document.getElementById("notify-button");
const notifyPanel = document.getElementById("notify-panel");
const notifyClose = document.getElementById("notify-close");
const notifyStatus = document.getElementById("notify-status");
const notifyEnable = document.getElementById("notify-enable");
const notifyResubscribe = document.getElementById("notify-resubscribe");
const notifyTest = document.getElementById("notify-test");
const imageOverlay = document.getElementById("image-overlay");
const imageOverlayImg = document.getElementById("image-overlay-img");
const imageOverlayClose = document.getElementById("image-overlay-close");
const threadError = document.getElementById("thread-error");
const threadErrorText = document.getElementById("thread-error-text");
const threadErrorRetry = document.getElementById("thread-error-retry");

const DRAFT_KEY = "dsh-remote-drafts";
const DRAFT_MAX = 20000;
const PAIRED_KEY = "dsh-remote-paired";
const OUTBOX_KEY = "dshCommonRemotePending";
const OUTBOX_MAX = 50;
const SEND_TIMEOUT_MS = 12_000;
const THREAD_OPEN_TIMEOUT_MS = 11_000;

let socket = null;
let reconnectTimer = null;
let toastTimer = null;
let renderTimer = null;
let paired = false;
let threads = [];
let currentThreadId = null;
let messages = [];
let replying = false;
let historyLoading = false;
let pendingAttachments = [];
let activeUploads = 0;
const uploadsByThread = new Map();
const outboxTimers = new Map();
let pendingOutbox = loadOutbox();
let threadAttachmentsAllowed = true;
let hardRefreshBusy = false;
let threadOpenTimer = null;
let threadOpenThreadId = "";
let threadOpenError = "";
let swRegistration = null;
let pendingOpenThread = "";
let stickBottom = true;
let pushBusy = false;
let unreadMarkerFromEnd = 0;
let draftTimer = null;
let drafts = loadDrafts();

function loadDrafts() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function persistDrafts() {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
  } catch {
    // Storage may be full or blocked; drafts stay in memory.
  }
}

function saveDraftSoon() {
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 250);
}

function saveDraftNow() {
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (!currentThreadId || !messageInput) return;
  const value = messageInput.value.slice(0, DRAFT_MAX);
  if (value.trim() === "") delete drafts[currentThreadId];
  else drafts[currentThreadId] = value;
  persistDrafts();
}

function restoreDraft(threadId) {
  if (!messageInput) return;
  messageInput.value = threadId && typeof drafts[threadId] === "string" ? drafts[threadId] : "";
  resizeComposer();
}

function dropDraft(threadId) {
  if (!threadId) return;
  if (Object.prototype.hasOwnProperty.call(drafts, threadId)) {
    delete drafts[threadId];
    persistDrafts();
  }
}

function hasPairedFlag() {
  try {
    return localStorage.getItem(PAIRED_KEY) === "1";
  } catch {
    return false;
  }
}

function setPairedFlag(value) {
  try {
    if (value) localStorage.setItem(PAIRED_KEY, "1");
    else localStorage.removeItem(PAIRED_KEY);
  } catch {
    // Storage may be blocked (private mode); pairing still works in memory.
  }
}

function setHidden(element, hidden) {
  if (!element) return;
  element.classList.toggle("hidden", hidden);
  if ("hidden" in element) element.hidden = Boolean(hidden);
}

function showToast(message, timeout = 3200) {
  if (!toast) return;
  toast.textContent = String(message || "");
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, timeout);
}

function setConnection(state) {
  if (!connectionDot) return;
  connectionDot.classList.toggle("online", state === "online");
  connectionDot.classList.toggle("offline", state === "offline");
}

function makeId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    const value = char === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function idsMatch(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left === "" || right === "") return false;
  if (left === right) return true;
  return UUID_RE.test(left) && UUID_RE.test(right) && left.toLowerCase() === right.toLowerCase();
}

function messageIds(message) {
  if (!message || typeof message !== "object") return [];
  const out = [];
  if (typeof message.id === "string" && message.id !== "") out.push(message.id);
  if (typeof message.clientMsgId === "string" && message.clientMsgId !== "") out.push(message.clientMsgId);
  return out;
}

function normalizeBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
      out.push({ type: "text", text: block.text });
    } else if ((block.type === "image" || block.type === "file") && block.attachment && typeof block.attachment === "object") {
      out.push({ type: block.type, attachment: { ...block.attachment } });
    } else if (block.type === "approval" && block.approval && typeof block.approval === "object") {
      out.push({ type: "approval", approval: { ...block.approval } });
    }
  }
  return out;
}

function normalizeMessage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const role = raw.role === "user" || raw.role === "assistant" || raw.role === "tool" ? raw.role : "";
  if (!role) return null;
  const blocks = normalizeBlocks(raw.blocks);
  return {
    id: typeof raw.id === "string" ? raw.id : makeId(),
    threadId: typeof raw.threadId === "string" ? raw.threadId : currentThreadId,
    role,
    blocks,
    ts: typeof raw.ts === "number" ? raw.ts : Date.now(),
    state: typeof raw.state === "string" ? raw.state : "done",
    ...(typeof raw.clientMsgId === "string" ? { clientMsgId: raw.clientMsgId } : {}),
  };
}

function findMessage(raw) {
  if (!raw) return undefined;
  const wanted = [];
  if (typeof raw.clientMsgId === "string" && raw.clientMsgId !== "") wanted.push(raw.clientMsgId);
  if (typeof raw.id === "string" && raw.id !== "") wanted.push(raw.id);
  if (wanted.length === 0) return undefined;
  return messages.find((message) => {
    const existing = messageIds(message);
    return existing.some((id) => wanted.some((key) => idsMatch(id, key)));
  });
}

function upsertMessage(raw, { render = true } = {}) {
  const message = normalizeMessage(raw);
  if (!message) return;
  const existing = findMessage(message);
  if (existing) {
    existing.id = message.id || existing.id;
    existing.role = message.role || existing.role;
    existing.blocks = message.blocks.length > 0 ? message.blocks : existing.blocks;
    existing.ts = message.ts;
    existing.state = message.state;
    if (message.clientMsgId) existing.clientMsgId = message.clientMsgId;
  } else {
    messages.push(message);
  }
  messages.sort((a, b) => a.ts - b.ts);
  if (render) scheduleRenderMessages();
}

function mergeHistory(history) {
  const incoming = history.map(normalizeMessage).filter(Boolean);
  const known = new Set();
  for (const message of incoming) {
    if (message.id) known.add(message.id.toLowerCase());
    if (message.clientMsgId) known.add(message.clientMsgId.toLowerCase());
  }
  const localOnly = messages.filter((message) => {
    const existing = messageIds(message);
    if (existing.some((id) => known.has(id.toLowerCase()))) return false;
    return true;
  });
  messages = [...incoming, ...localOnly];
  messages.sort((a, b) => a.ts - b.ts);
  // A host snapshot is authoritative: any pending client message that shows up
  // there (usually via the UUID pass-through host id) is already delivered.
  for (const message of incoming) {
    for (const id of messageIds(message)) acknowledgeOutbox(id);
  }
}

function textFromOutboxBlocks(blocks) {
  const parts = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function normalizeOutboxBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
      out.push({ type: "text", text: block.text });
    } else if ((block.type === "image" || block.type === "file")
      && typeof block.attachmentId === "string" && block.attachmentId !== "") {
      out.push({ type: block.type, attachmentId: block.attachmentId });
    }
  }
  return out;
}

function localBlocksForOutboxEntry(entry) {
  const normalizedLocal = normalizeBlocks(entry.localBlocks);
  if (normalizedLocal.length > 0) return normalizedLocal;
  const fallback = [];
  for (const block of Array.isArray(entry.blocks) ? entry.blocks : []) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") fallback.push({ type: "text", text: block.text });
    else if ((block.type === "image" || block.type === "file") && block.attachmentId) {
      fallback.push({ type: block.type, attachment: { id: block.attachmentId, name: "附件" } });
    }
  }
  return normalizeBlocks(fallback);
}

function loadOutbox() {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    const out = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      if (typeof item.threadId !== "string" || item.threadId === "") continue;
      if (typeof item.clientMsgId !== "string" || item.clientMsgId === "") continue;
      const blocks = normalizeOutboxBlocks(item.blocks);
      if (blocks.length === 0 && typeof item.text === "string" && item.text !== "") {
        blocks.push({ type: "text", text: item.text });
      }
      if (blocks.length === 0) continue;
      const entry = {
        threadId: item.threadId,
        clientMsgId: item.clientMsgId,
        text: typeof item.text === "string" ? item.text : textFromOutboxBlocks(blocks),
        blocks,
        localBlocks: [],
        ts: typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : now,
        state: item.state === "failed" ? "failed" : "sending",
      };
      entry.localBlocks = localBlocksForOutboxEntry({ ...item, blocks });
      out.push(entry);
    }
    out.sort((a, b) => a.ts - b.ts);
    return out.slice(-OUTBOX_MAX);
  } catch {
    return [];
  }
}

function persistOutbox() {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(pendingOutbox.slice(-OUTBOX_MAX)));
  } catch {
    // Storage may be full or blocked; the queue still lives in memory.
  }
}

function findOutboxEntry(clientMsgId) {
  if (typeof clientMsgId !== "string" || clientMsgId === "") return undefined;
  return pendingOutbox.find((entry) => idsMatch(entry.clientMsgId, clientMsgId));
}

function clearOutboxTimer(clientMsgId) {
  for (const [key, timer] of outboxTimers) {
    if (!idsMatch(key, clientMsgId)) continue;
    clearTimeout(timer);
    outboxTimers.delete(key);
  }
}

function acknowledgeOutbox(identifier) {
  if (typeof identifier !== "string" || identifier === "") return false;
  let removed = false;
  for (let index = pendingOutbox.length - 1; index >= 0; index -= 1) {
    const entry = pendingOutbox[index];
    if (!idsMatch(entry.clientMsgId, identifier)) continue;
    clearOutboxTimer(entry.clientMsgId);
    pendingOutbox.splice(index, 1);
    removed = true;
  }
  if (removed) persistOutbox();
  return removed;
}

function applyOutboxStateToMessage(clientMsgId, state) {
  const entry = findOutboxEntry(clientMsgId);
  if (entry && entry.threadId !== currentThreadId) return;
  const local = messages.find((message) => (
    message.role === "user"
    && typeof message.clientMsgId === "string"
    && idsMatch(message.clientMsgId, clientMsgId)
  ));
  if (!local || local.state === state) return;
  local.state = state;
  scheduleRenderMessages();
}

function markOutboxTimedOut(clientMsgId) {
  const entry = findOutboxEntry(clientMsgId);
  if (!entry) return;
  if (entry.state !== "failed") {
    entry.state = "failed";
    persistOutbox();
  }
  applyOutboxStateToMessage(entry.clientMsgId, "failed");
}

function scheduleOutboxTimeout(clientMsgId) {
  clearOutboxTimer(clientMsgId);
  const timer = setTimeout(() => {
    if (outboxTimers.get(clientMsgId) === timer) outboxTimers.delete(clientMsgId);
    markOutboxTimedOut(clientMsgId);
  }, SEND_TIMEOUT_MS);
  outboxTimers.set(clientMsgId, timer);
}

function armRestoredOutboxTimers() {
  for (const entry of pendingOutbox) {
    if (entry.state === "failed") continue;
    scheduleOutboxTimeout(entry.clientMsgId);
  }
}

function pendingMessagesForThread(threadId) {
  const list = [];
  for (const entry of pendingOutbox) {
    if (entry.threadId !== threadId) continue;
    list.push({
      id: entry.clientMsgId,
      clientMsgId: entry.clientMsgId,
      threadId,
      role: "user",
      blocks: localBlocksForOutboxEntry(entry),
      ts: entry.ts,
      state: entry.state === "failed" ? "failed" : "sending",
    });
  }
  list.sort((a, b) => a.ts - b.ts);
  return list;
}

function outboundBlocksFromLocal(blocks) {
  const out = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
      out.push({ type: "text", text: block.text });
    } else if ((block.type === "image" || block.type === "file")
      && block.attachment && typeof block.attachment.id === "string" && block.attachment.id !== "") {
      out.push({ type: block.type, attachmentId: block.attachment.id });
    }
  }
  return out;
}

function flushOutbox(threadId = "") {
  if (!paired || !socket || socket.readyState !== WebSocket.OPEN) return;
  if (pendingOutbox.length === 0) return;
  let changed = false;
  for (const entry of pendingOutbox) {
    if (threadId && entry.threadId !== threadId) continue;
    const sent = send({
      type: "send",
      threadId: entry.threadId,
      clientMsgId: entry.clientMsgId,
      blocks: entry.blocks,
    });
    if (sent) {
      if (entry.state !== "sending") {
        entry.state = "sending";
        changed = true;
      }
      scheduleOutboxTimeout(entry.clientMsgId);
      applyOutboxStateToMessage(entry.clientMsgId, "sending");
    } else {
      if (entry.state !== "failed") {
        entry.state = "failed";
        changed = true;
      }
      clearOutboxTimer(entry.clientMsgId);
      applyOutboxStateToMessage(entry.clientMsgId, "failed");
    }
  }
  if (changed) persistOutbox();
}

function retryLocalMessage(message) {
  if (!message || !currentThreadId || message.role !== "user") return;
  if (typeof message.clientMsgId !== "string" || message.clientMsgId === "") return;
  if (message.threadId && message.threadId !== currentThreadId) return;
  const clientMsgId = message.clientMsgId;
  let entry = findOutboxEntry(clientMsgId);
  if (!entry) {
    if (pendingOutbox.length >= OUTBOX_MAX) {
      showToast("待确认消息过多，请先恢复连接后再重试");
      return;
    }
    const blocks = outboundBlocksFromLocal(message.blocks);
    if (blocks.length === 0) {
      showToast("消息内容为空，无法重试");
      return;
    }
    entry = {
      threadId: currentThreadId,
      clientMsgId,
      text: textFromOutboxBlocks(blocks),
      blocks,
      localBlocks: normalizeBlocks(message.blocks),
      ts: typeof message.ts === "number" ? message.ts : Date.now(),
      state: "sending",
    };
    pendingOutbox.push(entry);
  }
  if (entry.threadId !== currentThreadId) return;
  entry.state = "sending";
  message.state = "sending";
  persistOutbox();
  renderMessagesNow();
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    clearOutboxTimer(clientMsgId);
    entry.state = "failed";
    message.state = "failed";
    persistOutbox();
    renderMessagesNow();
    showToast("连接未就绪，稍后重试或重连后会自动重发");
    return;
  }
  scheduleOutboxTimeout(clientMsgId);
  if (!send({ type: "send", threadId: currentThreadId, clientMsgId, blocks: entry.blocks })) {
    clearOutboxTimer(clientMsgId);
    entry.state = "failed";
    message.state = "failed";
    persistOutbox();
    renderMessagesNow();
    showToast("连接未就绪，稍后重试或重连后会自动重发");
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index);
  return output;
}

function updateBadgeCount(value) {
  const total = typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  try {
    if (total > 0 && typeof navigator.setAppBadge === "function") {
      navigator.setAppBadge(total).catch(() => {});
    } else if (total === 0 && typeof navigator.clearAppBadge === "function") {
      navigator.clearAppBadge().catch(() => {});
    }
  } catch {
    // Badging API is optional.
  }
}

function recomputeBadge() {
  let total = 0;
  for (const thread of threads) total += Number(thread.unread) || 0;
  updateBadgeCount(total);
}

function pushUnsupportedText() {
  if (!("serviceWorker" in navigator)) return "此浏览器不支持 Service Worker";
  if (!("PushManager" in window)) return "此浏览器不支持 Web Push";
  return "";
}

async function refreshNotifyStatus() {
  if (!notifyStatus) return;
  const unsupported = pushUnsupportedText();
  if (unsupported) {
    notifyStatus.textContent = unsupported;
    if (notifyEnable) notifyEnable.disabled = true;
    if (notifyResubscribe) notifyResubscribe.disabled = true;
    if (notifyTest) notifyTest.disabled = true;
    return;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    swRegistration = registration;
    const subscription = await registration.pushManager.getSubscription();
    const { body } = await api("/api/push/status");
    const permission = typeof Notification !== "undefined" ? Notification.permission : "default";
    const count = body?.ownSubscriptions || 0;
    if (permission === "denied") {
      notifyStatus.textContent = "通知权限已被拒绝；请在浏览器站点设置里重新允许，再点「重新订阅」。";
    } else if (subscription) {
      notifyStatus.textContent = `已订阅（本设备 ${count} 个订阅，服务端共 ${body?.subscriptions || 0} 个）。`;
    } else if (permission === "granted") {
      notifyStatus.textContent = "通知权限已允许，但本设备尚未订阅；点「开启通知」。";
    } else {
      notifyStatus.textContent = "尚未订阅。点「开启通知」会请求权限并注册推送。";
    }
    if (notifyEnable) notifyEnable.disabled = pushBusy || Boolean(subscription);
    if (notifyResubscribe) notifyResubscribe.disabled = pushBusy || !subscription;
    if (notifyTest) notifyTest.disabled = pushBusy || !subscription;
  } catch (error) {
    notifyStatus.textContent = `无法读取通知状态：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function subscribePush({ resubscribe = false } = {}) {
  if (pushBusy) return;
  const unsupported = pushUnsupportedText();
  if (unsupported) {
    showToast(unsupported);
    return;
  }
  pushBusy = true;
  if (notifyEnable) notifyEnable.disabled = true;
  if (notifyResubscribe) notifyResubscribe.disabled = true;
  if (notifyTest) notifyTest.disabled = true;
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      await Notification.requestPermission();
    }
    if (typeof Notification !== "undefined" && Notification.permission !== "granted") {
      throw new Error("通知权限未允许");
    }
    const registration = await navigator.serviceWorker.ready;
    swRegistration = registration;
    if (resubscribe) {
      const old = await registration.pushManager.getSubscription();
      if (old) await old.unsubscribe();
    }
    const keyResponse = await api("/api/push/public-key");
    const publicKey = keyResponse.body?.publicKey;
    if (!publicKey) throw new Error("服务端没有可用的 VAPID 公钥");
    const subscription = await Promise.race([
      registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      }),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("订阅超时：浏览器推送服务不可达或被系统阻止")), 20_000);
      }),
    ]);
    const { response, body } = await api("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
    if (!response.ok || !body?.ok) throw new Error(body?.message || "订阅登记失败");
    showToast(resubscribe ? "已重新订阅通知" : "通知已开启");
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pushBusy = false;
    await refreshNotifyStatus();
  }
}

async function testPush() {
  if (pushBusy) return;
  pushBusy = true;
  if (notifyTest) notifyTest.disabled = true;
  try {
    const { response, body } = await api("/api/push/test", { method: "POST" });
    if (!response.ok || !body?.ok) throw new Error(body?.message || "测试推送失败");
    showToast(`测试推送已发送（成功 ${body.sent}，跳过 ${body.skipped || 0}，清理 ${body.removed}）`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pushBusy = false;
    await refreshNotifyStatus();
  }
}

function openThreadFromPush(threadId) {
  if (typeof threadId !== "string" || threadId === "") return;
  const thread = threads.find((entry) => entry.id === threadId);
  if (thread) {
    showThread(threadId);
    return;
  }
  pendingOpenThread = threadId;
}

async function api(path, options = {}) {
  const headers = {
    Accept: "application/json",
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers,
  });
  let body = null;
  const type = response.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      body = await response.json();
    } catch {
      body = null;
    }
  }
  return { response, body };
}

function setThreadOpen(open) {
  document.body.classList.toggle("thread-open", Boolean(open));
}

function showPair(message) {
  paired = false;
  currentThreadId = null;
  historyLoading = false;
  clearThreadOpenTimer();
  clearThreadOpenError();
  setThreadOpen(false);
  closeSocket();
  setHidden(pairView, false);
  setHidden(threadsView, true);
  setHidden(threadView, true);
  setConnection("offline");
  if (pairNotice) pairNotice.hidden = true;
  if (message) {
    pairError.textContent = message;
    pairError.hidden = false;
  } else {
    pairError.hidden = true;
  }
  try {
    pairCode.focus({ preventScroll: true });
  } catch {
    // ignore
  }
}

function pairRouteCode() {
  try {
    if (location.pathname !== "/pair" && location.pathname !== "/pair/") return "";
    const code = (new URLSearchParams(location.search).get("code") || "").replace(/\D/g, "").slice(0, 6);
    return /^\d{6}$/.test(code) ? code : "";
  } catch {
    return "";
  }
}

function leavePairRoute() {
  try {
    if (location.pathname === "/pair" || location.pathname === "/pair/") {
      history.replaceState(null, "", "/");
    }
  } catch {
    // ignore
  }
}

function showThreads() {
  paired = true;
  currentThreadId = null;
  messages = [];
  historyLoading = false;
  clearThreadOpenTimer();
  clearThreadOpenError();
  setThreadOpen(false);
  setHidden(pairView, true);
  setHidden(threadsView, false);
  setHidden(threadView, true);
  setConnection("online");
  try {
    if (!history.state || history.state.view !== "list") history.replaceState({ view: "list" }, "", location.href);
  } catch {
    // ignore
  }
  renderThreadList();
}

function updateReplyUi() {
  if (threadReply) threadReply.hidden = !replying;
  if (stopButton) stopButton.hidden = !replying;
  if (sendButton) sendButton.disabled = activeUploads > 0;
}

function clearRenderTimer() {
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
}

function clearThreadOpenTimer() {
  if (threadOpenTimer) {
    clearTimeout(threadOpenTimer);
    threadOpenTimer = null;
  }
  threadOpenThreadId = "";
}

function clearThreadOpenError() {
  threadOpenError = "";
  if (threadErrorText) threadErrorText.textContent = "";
  setHidden(threadError, true);
}

function armThreadOpenTimer(threadId) {
  clearThreadOpenTimer();
  threadOpenThreadId = threadId;
  threadOpenTimer = setTimeout(() => {
    threadOpenTimer = null;
    if (threadOpenThreadId !== threadId || currentThreadId !== threadId || !historyLoading) return;
    failThreadOpen(threadId, "加载会话历史超时，请重试");
  }, THREAD_OPEN_TIMEOUT_MS);
}

function openThreadNow(threadId) {
  if (!threadId || threadId !== currentThreadId) return;
  armThreadOpenTimer(threadId);
  if (!send({ type: "thread.open", threadId })) connectSocket();
}

function failThreadOpen(threadId, text) {
  if (threadId && threadId !== currentThreadId) return;
  if (!currentThreadId) return;
  clearThreadOpenTimer();
  historyLoading = false;
  threadOpenError = typeof text === "string" && text !== "" ? text : "无法加载会话历史，请重试";
  if (threadErrorText) threadErrorText.textContent = threadOpenError;
  setHidden(threadError, false);
  if (threadLoading) threadLoading.hidden = true;
  if (threadEmpty) threadEmpty.hidden = true;
  renderMessagesNow();
}

function retryThreadOpen() {
  if (!currentThreadId) return;
  clearThreadOpenError();
  historyLoading = true;
  renderMessagesNow();
  openThreadNow(currentThreadId);
}

function showThread(threadId, { history: pushHistory = true } = {}) {
  const thread = threads.find((entry) => entry.id === threadId);
  if (!thread) return;
  saveDraftNow();
  paired = true;
  currentThreadId = threadId;
  unreadMarkerFromEnd = typeof thread.unread === "number" && thread.unread > 0 ? thread.unread : 0;
  thread.unread = 0;
  messages = pendingMessagesForThread(threadId);
  stickBottom = true;
  setThreadOpen(true);
  restoreDraft(threadId);
  replying = thread.replying === true;
  pendingAttachments = [];
  renderPendingAttachment();
  renderThreadList();
  recomputeBadge();
  historyLoading = true;
  clearThreadOpenError();
  setHidden(pairView, true);
  setHidden(threadsView, true);
  setHidden(threadView, false);
  if (threadTitle) threadTitle.textContent = thread.agentName || thread.title || "会话";
  if (threadSubtitle) threadSubtitle.textContent = withShellVersion(thread.subtitle || "");
  applyThreadCapabilities(thread);
  if (threadEmpty) threadEmpty.hidden = true;
  if (threadLoading) threadLoading.hidden = false;
  updateReplyUi();
  renderMessagesNow();
  if (messageList) messageList.scrollTop = messageList.scrollHeight;
  requestAnimationFrame(() => {
    if (messageList) messageList.scrollTop = messageList.scrollHeight;
  });
  if (pushHistory) pushThreadHistory(threadId);
  openThreadNow(threadId);
  if (socket && socket.readyState === WebSocket.OPEN) flushOutbox(threadId);
}

function pushThreadHistory(threadId) {
  try {
    const state = history.state;
    if (state && state.view === "thread" && state.threadId === threadId) return;
    history.pushState({ view: "thread", threadId }, "", location.href);
  } catch {
    // ignore
  }
}

function threadSupports(thread, capability) {
  if (!thread || !Array.isArray(thread.capabilities)) return true;
  return thread.capabilities.includes(capability);
}

function applyThreadCapabilities(thread) {
  const canAttach = threadSupports(thread, "attachments");
  threadAttachmentsAllowed = canAttach;
  if (attachButton) attachButton.hidden = !canAttach;
  if (!canAttach && Array.isArray(pendingAttachments) && pendingAttachments.length > 0) {
    pendingAttachments = [];
    renderPendingAttachment();
  }
  updateAttachmentControls();
}

function updateAttachmentControls() {
  const disabled = activeUploads > 0 || !threadAttachmentsAllowed;
  if (attachButton) attachButton.disabled = disabled;
  if (fileInput) fileInput.disabled = disabled;
  if (sendButton) sendButton.disabled = activeUploads > 0;
}

function backToThreads() {
  try {
    if (history.state && history.state.view === "thread") {
      history.back();
      return;
    }
  } catch {
    // fall through to the direct switch
  }
  renderThreadsView();
}

function renderThreadsView() {
  saveDraftNow();
  currentThreadId = null;
  messages = [];
  replying = false;
  historyLoading = false;
  clearThreadOpenTimer();
  clearThreadOpenError();
  pendingAttachments = [];
  setThreadOpen(false);
  renderPendingAttachment();
  setHidden(threadView, true);
  setHidden(threadsView, false);
  setHidden(pairView, true);
  clearRenderTimer();
  send({ type: "threads.list" });
  renderThreadList();
}

function formatTime(ts) {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "";
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function dayKey(ts) {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "";
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function dayLabel(ts) {
  const date = new Date(ts);
  const today = new Date();
  const startOf = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diffDays = Math.round((startOf(today) - startOf(date)) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const sameYear = date.getFullYear() === today.getFullYear();
  return sameYear
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function dividerNode(text, extraClass) {
  const divider = document.createElement("div");
  divider.className = `day-divider${extraClass ? ` ${extraClass}` : ""}`;
  const label = document.createElement("span");
  label.textContent = text;
  divider.appendChild(label);
  return divider;
}

function relativeTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const diff = Date.now() - value;
  if (diff < 45_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const date = new Date(value);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function messageStateText(message) {
  if (message.role === "tool") return "附件";
  if (message.role === "assistant") {
    if (message.state === "approval") return "等待审批";
    if (message.state === "streaming") return "正在生成…";
    if (message.state === "aborted") return "已中止";
    if (message.state === "failed") return "生成失败";
    return formatTime(message.ts);
  }
  if (message.state === "queued" || message.state === "sending") return "排队中";
  if (message.state === "failed") return "发送失败";
  if (message.state === "delivered") return "已发送";
  return formatTime(message.ts);
}

function scheduleRenderMessages() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderMessagesNow();
  }, 120);
}

function isNearBottom() {
  if (!messageList) return true;
  return messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
}

function updateScrollBottom() {
  stickBottom = isNearBottom();
  if (!scrollBottomButton) return;
  scrollBottomButton.hidden = stickBottom || messages.length === 0;
}

/** Re-pin to the newest message after late layout shifts (fonts, code blocks). */
function pinMessageList() {
  if (!messageList || !stickBottom) return;
  messageList.scrollTop = messageList.scrollHeight;
}

let pinUntil = 0;
let pinLoopRunning = false;

/** Keep pinning for a while: images and fonts keep growing the list after paint. */
function pinMessageListBurst(ms = 4000) {
  pinUntil = Math.max(pinUntil, Date.now() + ms);
  if (pinLoopRunning) return;
  pinLoopRunning = true;
  const tick = () => {
    if (Date.now() >= pinUntil) {
      pinLoopRunning = false;
      return;
    }
    pinMessageList();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function pinMessageListLater() {
  pinMessageListBurst();
  requestAnimationFrame(pinMessageList);
  setTimeout(pinMessageList, 120);
  setTimeout(pinMessageList, 400);
}

function scrollToLatest() {
  if (!messageList) return;
  messageList.scrollTo({ top: messageList.scrollHeight, behavior: "smooth" });
}

/** Keep the layout above the iOS keyboard: shrink the app to the visual viewport. */
function syncViewportHeight() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  // Pinch zoom shrinks the visual viewport too; never treat that as a keyboard.
  if (viewport.scale && Math.abs(viewport.scale - 1) > 0.01) {
    document.documentElement.style.removeProperty("--app-height");
    return;
  }
  const height = Math.round(viewport.height);
  // iOS keeps layout height when the keyboard opens but shrinks the visual
  // viewport, so follow the visual viewport unconditionally.
  if (height > 0) {
    document.documentElement.style.setProperty("--app-height", `${height}px`);
  }
  const offset = Math.max(0, Math.round(viewport.offsetTop || 0));
  document.documentElement.style.setProperty("--kb-offset", `${offset}px`);
  // iOS also pans the layout viewport when the keyboard opens; that pan is what
  // pushes the header off-screen. Snap it back after the height change.
  try { window.scrollTo(0, 0); } catch { /* ignore */ }
  if (currentThreadId && messageList) {
    if (stickBottom) messageList.scrollTop = messageList.scrollHeight;
  }
}

function formatBytes(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function openImageOverlay(url, alt) {
  if (!imageOverlay || !imageOverlayImg || typeof url !== "string" || url === "") return;
  imageOverlayImg.src = url;
  imageOverlayImg.alt = alt || "附件预览";
  imageOverlay.hidden = false;
}

function closeImageOverlay() {
  if (!imageOverlay) return;
  imageOverlay.hidden = true;
  if (imageOverlayImg) imageOverlayImg.removeAttribute("src");
}

function attachmentDownloadUrl(url) {
  if (typeof url !== "string" || url === "") return "#";
  try {
    const parsed = new URL(url, location.href);
    parsed.searchParams.set("download", "1");
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return `${url}${url.includes("?") ? "&" : "?"}download=1`;
  }
}

function attachmentNode(block) {
  const attachment = block.attachment || {};
  if (block.type === "image" && typeof attachment.url === "string") {
    const image = document.createElement("img");
    image.className = "attachment-image";
    image.src = attachment.url;
    image.alt = attachment.name || "图片附件";
    image.loading = "lazy";
    image.addEventListener("click", () => openImageOverlay(attachment.url, attachment.name));
    return image;
  }
  const link = document.createElement("a");
  link.className = "attachment-file";
  const fileUrl = typeof attachment.url === "string" ? attachment.url : "";
  link.href = fileUrl === "" ? "#" : attachmentDownloadUrl(fileUrl);
  if (fileUrl !== "") link.setAttribute("download", attachment.name || "file");
  link.target = "_self";
  link.rel = "noreferrer";
  link.textContent = "";
  const icon = document.createElement("span");
  icon.textContent = "📎";
  const name = document.createElement("span");
  name.className = "attachment-name";
  name.textContent = attachment.name || "文件";
  const size = document.createElement("span");
  size.className = "attachment-size";
  size.textContent = formatBytes(attachment.bytes);
  link.append(icon, name, size);
  return link;
}

function approvalStatusText(status) {
  switch (status) {
    case "pending": return "等待你的决定";
    case "approved": return "已允许";
    case "denied": return "已拒绝";
    case "timed-out": return "超时，默认拒绝";
    case "cancelled": return "请求已取消";
    case "unavailable": return "已由桌面端处理";
    case "resolved": return "已由桌面端处理";
    case "deciding": return "正在提交…";
    default: return "已结束";
  }
}

function decideApproval(approval, decision) {
  if (!currentThreadId || approval.threadId !== currentThreadId) return;
  if (approval.status !== "pending") return;
  if (!send({ type: "approval.decide", threadId: currentThreadId, approvalId: approval.id, decision })) {
    showToast("连接未就绪，无法提交审批");
  }
}

function approvalCard(approval) {
  const card = document.createElement("div");
  card.className = "approval-card";
  const title = document.createElement("div");
  title.className = "approval-title";
  title.textContent = approval.title || "需要审批";
  const detail = document.createElement("div");
  detail.className = "approval-detail";
  detail.textContent = approval.detail || "";
  const actions = document.createElement("div");
  actions.className = "approval-actions";
  const status = document.createElement("div");
  status.className = `approval-status ${approval.status || ""}`;
  status.textContent = approvalStatusText(approval.status);

  if (approval.status === "pending") {
    for (const option of Array.isArray(approval.options) ? approval.options : []) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `button ${option.id === "deny" ? "danger" : "ghost"}`;
      button.textContent = option.label || option.id;
      button.addEventListener("click", () => {
        for (const other of actions.querySelectorAll("button")) other.disabled = true;
        status.className = "approval-status deciding";
        status.textContent = approvalStatusText("deciding");
        decideApproval(approval, option.id);
      });
      actions.appendChild(button);
    }
  }
  card.append(title, detail, actions, status);
  if (approval.status === "pending" && typeof approval.expiresAt === "number") {
    const countdown = document.createElement("div");
    countdown.className = "approval-countdown";
    countdown.dataset.expiresAt = String(approval.expiresAt);
    countdown.textContent = countdownText(approval.expiresAt);
    card.appendChild(countdown);
  }
  return card;
}

function countdownText(expiresAt) {
  const left = Math.max(0, expiresAt - Date.now());
  if (left <= 0) return "已过期，等待服务端判定";
  const total = Math.ceil(left / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss} 后自动拒绝`;
}

function refreshCountdowns() {
  for (const node of document.querySelectorAll(".approval-countdown")) {
    const expiresAt = Number(node.dataset.expiresAt);
    if (!Number.isFinite(expiresAt)) continue;
    node.textContent = countdownText(expiresAt);
  }
}

const INLINE_TOKEN = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;

function inlineBlock(text) {
  const block = document.createElement("div");
  block.className = "message-text";
  let last = 0;
  let match;
  INLINE_TOKEN.lastIndex = 0;
  while ((match = INLINE_TOKEN.exec(text)) !== null) {
    if (match.index > last) block.appendChild(document.createTextNode(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      block.appendChild(code);
    } else {
      const bold = document.createElement("strong");
      bold.textContent = token.slice(2, -2);
      block.appendChild(bold);
    }
    last = match.index + token.length;
  }
  if (last < text.length) block.appendChild(document.createTextNode(text.slice(last)));
  return block;
}

/** Minimal markdown: fenced code blocks, inline code, bold. Everything else stays literal text. */
function richTextNode(text) {
  const wrap = document.createElement("div");
  wrap.className = "message-text-wrap";
  const fence = /```([a-zA-Z0-9+#-]*)\n?([\s\S]*?)```/g;
  let last = 0;
  let match;
  let fenced = false;
  while ((match = fence.exec(text)) !== null) {
    fenced = true;
    const before = text.slice(last, match.index);
    if (before.trim() !== "") wrap.appendChild(inlineBlock(before.replace(/^\n+|\n+$/g, "")));
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = match[2].replace(/\n$/, "");
    pre.appendChild(code);
    wrap.appendChild(pre);
    last = match.index + match[0].length;
  }
  if (!fenced) return inlineBlock(text);
  const rest = text.slice(last);
  if (rest.trim() !== "") wrap.appendChild(inlineBlock(rest.replace(/^\n+/, "")));
  return wrap;
}

function renderMessagesNow() {
  if (!messageList) return;
  const nearBottom = isNearBottom();
  messageList.replaceChildren();
  const markerIndex = unreadMarkerFromEnd > 0 && messages.length > unreadMarkerFromEnd
    ? messages.length - unreadMarkerFromEnd
    : -1;
  let lastDay = "";
  messages.forEach((message, index) => {
    const day = dayKey(message.ts);
    if (day !== "" && day !== lastDay) {
      lastDay = day;
      messageList.appendChild(dividerNode(dayLabel(message.ts)));
    }
    if (index === markerIndex) messageList.appendChild(dividerNode("以下是新消息", "unread-divider"));
    const item = document.createElement("div");
    item.className = `message ${message.role} ${message.state === "streaming" ? "streaming" : ""} ${message.state === "failed" ? "failed" : ""} ${message.state === "aborted" ? "aborted" : ""}`;
    item.dataset.messageId = message.id || "";

    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    const textBlocks = blocks.filter((block) => block.type === "text");
    const mediaBlocks = blocks.filter((block) => block.type === "image" || block.type === "file");
    const approvalBlocks = blocks.filter((block) => block.type === "approval");
    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    if (textBlocks.length > 0 || mediaBlocks.length > 0) {
      const content = document.createElement("div");
      content.className = "message-blocks";
      if (textBlocks.length > 0) {
        const raw = textBlocks.map((block) => block.text).join("\n");
        content.appendChild(richTextNode(raw !== "" ? raw : message.state === "streaming" ? "…" : ""));
      }
      for (const block of mediaBlocks) content.appendChild(attachmentNode(block));
      bubble.appendChild(content);
      item.appendChild(bubble);
    }
    for (const block of approvalBlocks) item.appendChild(approvalCard(block.approval || {}));

    if (approvalBlocks.length === 0) {
      const meta = document.createElement("div");
      meta.className = "message-meta";
      const stateText = messageStateText(message);
      if (stateText !== "") meta.appendChild(document.createTextNode(stateText));
      if (textBlocks.length > 0 && textBlocks.some((block) => String(block.text || "").trim() !== "")) {
        if (stateText !== "") meta.appendChild(document.createTextNode(" · "));
        const copyButton = document.createElement("button");
        copyButton.type = "button";
        copyButton.className = "message-copy";
        copyButton.textContent = "复制";
        copyButton.addEventListener("click", () => copyMessageText(bubble));
        meta.appendChild(copyButton);
      }
      if (message.role === "user" && message.state === "failed"
        && typeof message.clientMsgId === "string" && message.clientMsgId !== "") {
        if (meta.childNodes.length > 0) meta.appendChild(document.createTextNode(" · "));
        const retryButton = document.createElement("button");
        retryButton.type = "button";
        retryButton.className = "message-retry";
        retryButton.textContent = "重试";
        retryButton.addEventListener("click", () => retryLocalMessage(message));
        meta.appendChild(retryButton);
      }
      if (meta.childNodes.length > 0) item.appendChild(meta);
    }
    messageList.appendChild(item);
  });
  unreadMarkerFromEnd = 0;
  if (threadErrorText) threadErrorText.textContent = threadOpenError;
  if (threadError) setHidden(threadError, threadOpenError === "");
  if (threadEmpty) threadEmpty.hidden = messages.length !== 0 || historyLoading || threadOpenError !== "";
  if (threadLoading) threadLoading.hidden = !historyLoading;
  messageList.querySelectorAll("img").forEach((img) => {
    if (!img.complete) {
      img.addEventListener("load", () => {
        if (stickBottom) pinMessageList();
      }, { once: true });
    }
  });
  if (nearBottom) {
    messageList.scrollTop = messageList.scrollHeight;
    pinMessageListLater();
  }
  updateScrollBottom();
}

function renderThreadList() {
  if (!threadList) return;
  threadList.replaceChildren();
  setHidden(threadsEmpty, threads.length !== 0);
  if (threadsCount) {
    const time = new Date();
    const hh = String(time.getHours()).padStart(2, "0");
    const mm = String(time.getMinutes()).padStart(2, "0");
    threadsCount.textContent = threads.length === 0
      ? "当前没有接入的智能体"
      : `共 ${threads.length} 个智能体 · ${hh}:${mm} 更新`;
  }

  for (const thread of threads) {
    const item = document.createElement("li");
    item.className = "thread";
    item.dataset.threadId = thread.id;
    item.addEventListener("click", () => showThread(thread.id));

    const title = typeof thread.title === "string" && thread.title.trim() !== ""
      ? thread.title.trim()
      : "未命名会话";

    const avatar = document.createElement("span");
    avatar.className = "thread-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = title.slice(0, 1).toUpperCase();

    const main = document.createElement("div");
    main.className = "thread-main";

    const heading = document.createElement("p");
    heading.className = "thread-title";
    heading.textContent = title;
    heading.title = title;

    const meta = document.createElement("div");
    meta.className = "thread-meta";

    const backendLabel = thread.typeName || thread.adapterName || thread.backend || thread.type || "DSH";
    if (backendLabel.toLowerCase() !== title.toLowerCase()) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = backendLabel;
      meta.appendChild(tag);
    }

    if (thread.pendingApproval) {
      const pending = document.createElement("span");
      pending.className = "tag tag-approval";
      pending.textContent = "待审批";
      meta.appendChild(pending);
    }

    if (typeof thread.subtitle === "string" && thread.subtitle.trim() !== "") {
      const subtitle = document.createElement("span");
      subtitle.textContent = thread.subtitle.trim();
      meta.appendChild(subtitle);
    }

    main.appendChild(heading);
    main.appendChild(meta);

    const side = document.createElement("div");
    side.className = "thread-side";

    if (thread.replying) {
      const typing = document.createElement("span");
      typing.className = "typing";
      typing.textContent = "正在回复";
      side.appendChild(typing);
    }

    const time = document.createElement("span");
    time.className = "thread-time";
    time.textContent = relativeTime(thread.lastMessageAt);
    side.appendChild(time);

    if (typeof thread.unread === "number" && thread.unread > 0) {
      const unread = document.createElement("span");
      unread.className = "unread";
      unread.textContent = String(thread.unread);
      side.appendChild(unread);
    }

    item.appendChild(avatar);
    item.appendChild(main);
    item.appendChild(side);
    threadList.appendChild(item);
  }
}

function updateThreadRow(raw) {
  if (!raw || typeof raw.id !== "string") return;
  const existing = threads.find((thread) => thread.id === raw.id);
  if (existing) Object.assign(existing, raw);
  else threads.push({ ...raw });
  threads.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
  if (currentThreadId === raw.id) {
    if (threadTitle && typeof raw.title === "string") threadTitle.textContent = raw.agentName || raw.title || "会话";
    if (threadSubtitle && typeof raw.subtitle === "string") threadSubtitle.textContent = withShellVersion(raw.subtitle);
    applyThreadCapabilities(existing);
    if (typeof raw.replying === "boolean") {
      replying = raw.replying;
      updateReplyUi();
    }
  }
  renderThreadList();
}

function appendDelta(threadId, messageIdValue, text) {
  if (threadId !== currentThreadId || typeof text !== "string" || text === "") return;
  let message = messages.find((entry) => entry.id === messageIdValue);
  if (!message) {
    message = {
      id: messageIdValue,
      threadId,
      role: "assistant",
      blocks: [{ type: "text", text: "" }],
      ts: Date.now(),
      state: "streaming",
    };
    messages.push(message);
  }
  if (!message.blocks || message.blocks.length === 0) {
    message.blocks = [{ type: "text", text: "" }];
  }
  message.blocks[0].text += text;
  message.state = "streaming";
  replying = true;
  updateReplyUi();
  if (threadEmpty) threadEmpty.hidden = true;
  if (threadLoading) threadLoading.hidden = true;
  scheduleRenderMessages();
}

function handleFrame(message) {
  if (!message || typeof message !== "object") return;
  const type = message.type;

  if (type === "presence") {
    setConnection("online");
    setHidden(offlineBanner, true);
    return;
  }

  if (type === "threads") {
    threads = Array.isArray(message.threads) ? message.threads : [];
    renderThreadList();
    recomputeBadge();
    if (pendingOpenThread) {
      const thread = threads.find((entry) => entry.id === pendingOpenThread);
      pendingOpenThread = "";
      if (thread) showThread(thread.id);
    }
    return;
  }

  if (type === "thread.updated") {
    if (message.thread) updateThreadRow(message.thread);
    recomputeBadge();
    const id = message.thread?.id;
    if (id && id === currentThreadId) {
      if (typeof message.thread?.replying === "boolean") {
        replying = message.thread.replying;
        updateReplyUi();
      }
      if (message.history === true) {
        stickBottom = true;
        clearThreadOpenTimer();
        clearThreadOpenError();
        if (Array.isArray(message.messages)) mergeHistory(message.messages);
        historyLoading = false;
        if (threadLoading) threadLoading.hidden = true;
        renderMessagesNow();
        // First paint of a conversation must land on the newest message.
        pinMessageListLater();
        if (message.truncated) showToast("历史较长，已显示最近部分");
      } else if (Array.isArray(message.messages)) {
        // A live push (for example an OpenClaw message) may carry only the
        // newest message. Merge it row by row and keep the rest of the history
        // plus any local unconfirmed bubbles.
        for (const raw of message.messages) {
          if (!raw || typeof raw !== "object") continue;
          const incoming = raw.threadId ? raw : { ...raw, threadId: id };
          upsertMessage(incoming, { render: false });
          const ackId = typeof incoming.clientMsgId === "string" && incoming.clientMsgId !== ""
            ? incoming.clientMsgId
            : (incoming.role === "user" && typeof incoming.id === "string" ? incoming.id : "");
          if (ackId) acknowledgeOutbox(ackId);
        }
        scheduleRenderMessages();
      }
    }
    return;
  }

  if (type === "message.delta") {
    if (message.threadId !== currentThreadId) return;
    appendDelta(message.threadId, message.messageId, message.delta?.text);
    return;
  }

  if (type === "message.done") {
    if (message.thread?.id) updateThreadRow(message.thread);
    const ackId = typeof message.clientMsgId === "string" && message.clientMsgId !== ""
      ? message.clientMsgId
      : (typeof message.message?.clientMsgId === "string" && message.message.clientMsgId !== ""
        ? message.message.clientMsgId
        : (message.message?.role === "user" && typeof message.message.id === "string" ? message.message.id : ""));
    if (ackId) acknowledgeOutbox(ackId);
    if (message.threadId && message.threadId !== currentThreadId) return;
    if (!message.message) {
      if (message.state === "aborted") {
        replying = false;
        updateReplyUi();
        showToast("已停止生成");
      }
      return;
    }
    const incoming = {
      ...message.message,
      ...(message.clientMsgId || message.message.clientMsgId
        ? { clientMsgId: message.clientMsgId || message.message.clientMsgId }
        : {}),
    };
    upsertMessage(incoming);
    if (message.message.role === "assistant") {
      replying = false;
      updateReplyUi();
    }
    if (message.message.role === "user" && message.message.state === "failed") {
      showToast("消息发送失败");
    }
    return;
  }

  if (type === "message.error") {
    const clientMsgId = typeof message.clientMsgId === "string" ? message.clientMsgId : "";
    if (clientMsgId !== "") acknowledgeOutbox(clientMsgId);
    const hasMessageTarget = Boolean(message.clientMsgId || message.messageId);
    const errorThreadId = typeof message.threadId === "string" ? message.threadId : "";
    const belongsToCurrent = errorThreadId === "" || errorThreadId === currentThreadId;
    if (!hasMessageTarget && belongsToCurrent && historyLoading && currentThreadId) {
      failThreadOpen(currentThreadId, message.message || "无法加载会话历史，请重试");
      return;
    }
    if (message.threadId && message.threadId !== currentThreadId) {
      if (message.message) showToast(message.message);
      return;
    }
    const target = findMessage({ clientMsgId: message.clientMsgId, id: message.messageId });
    if (target) {
      target.state = "failed";
      scheduleRenderMessages();
      showToast(message.message || "消息处理失败");
    } else if (message.message) {
      showToast(message.message);
    }
    return;
  }

  if (type === "error") {
    showToast(message.message || "服务器返回错误");
  }
}

function send(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function closeSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    try {
      socket.onclose = null;
      socket.close();
    } catch {
      // ignore
    }
    socket = null;
  }
}

function scheduleReconnect() {
  if (!paired || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    checkAuthThenConnect().catch(() => scheduleReconnect());
  }, 2500);
}

async function checkAuthThenConnect() {
  try {
    const { response } = await api("/api/me");
    if (response.status === 401) {
      setPairedFlag(false);
      showPair("登录已失效，请重新输入配对码。");
      return;
    }
    if (!response.ok) {
      scheduleReconnect();
      return;
    }
    setPairedFlag(true);
    connectSocket();
  } catch {
    scheduleReconnect();
  }
}

function connectSocket() {
  if (!paired) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let ws;
  try {
    ws = new WebSocket(`${protocol}//${location.host}/ws`);
  } catch {
    setConnection("offline");
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.addEventListener("open", () => {
    if (socket !== ws) return;
    setConnection("online");
    setHidden(offlineBanner, true);
    send({
      type: "hello",
      protocol: 5,
      visible: document.visibilityState === "visible",
      client: { name: "dsh-remote-pwa", version: "1.0.0" },
    });
    // Refresh authoritative unread counts/badges on every (re)connect.
    send({ type: "threads.list" });
    flushOutbox();
    if (currentThreadId) openThreadNow(currentThreadId);
  });

  ws.addEventListener("message", (event) => {
    if (socket !== ws) return;
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    try {
      handleFrame(message);
    } catch (error) {
      showToast(`处理消息失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    setConnection("offline");
    if (paired) {
      setHidden(offlineBanner, false);
      scheduleReconnect();
    }
  });

  ws.addEventListener("error", () => {
    setConnection("offline");
  });
}

async function pair(event) {
  event.preventDefault();
  if (!pairButton) return;
  const code = (pairCode?.value || "").replace(/\D/g, "");
  if (!/^\d{6}$/.test(code)) {
    pairError.textContent = "请输入 6 位数字配对码。";
    pairError.hidden = false;
    return;
  }

  pairButton.disabled = true;
  pairError.hidden = true;
  try {
    const nameInput = document.getElementById("device-name");
    const name = (nameInput?.value || "").trim();
    const { response, body } = await api("/api/pair", {
      method: "POST",
      body: JSON.stringify({ code, ...(name ? { name } : {}) }),
    });

    if (response.status === 204 || response.status === 200) {
      setPairedFlag(true);
      if (pairCode) pairCode.value = "";
      if (pairNotice) pairNotice.hidden = true;
      leavePairRoute();
      showThreads();
      connectSocket();
      return;
    }

    if (response.status === 401) {
      showPair(body?.message || "配对码不正确或已过期。");
      return;
    }
    if (response.status === 410) {
      showPair(body?.message || "这个配对码已经用过了，请查看电脑上的新码。");
      return;
    }
    if (response.status === 429) {
      showPair(body?.message || "尝试次数过多，请等一分钟再试。");
      return;
    }
    showPair(body?.message || `配对失败（HTTP ${response.status}）。`);
  } catch (error) {
    showPair(`无法连接电脑：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    pairButton.disabled = false;
  }
}

function renderPendingAttachment() {
  if (!pendingAttachmentBox) return;
  pendingAttachmentBox.replaceChildren();
  const uploadsHere = uploadsInThread(currentThreadId);
  if (pendingAttachments.length === 0 && uploadsHere === 0) {
    pendingAttachmentBox.hidden = true;
    return;
  }
  pendingAttachmentBox.hidden = false;
  pendingAttachments.forEach((item, index) => {
    const chip = document.createElement("div");
    chip.className = "pending-chip";
    if (item.kind === "image" && item.url) {
      const img = document.createElement("img");
      img.src = item.url;
      img.alt = item.name || "附件";
      chip.appendChild(img);
    } else {
      const icon = document.createElement("span");
      icon.className = "pending-icon";
      icon.textContent = "📎";
      chip.appendChild(icon);
    }
    const name = document.createElement("span");
    name.className = "pending-name";
    name.textContent = `${item.name || "附件"} · ${formatBytes(item.bytes)}`;
    chip.appendChild(name);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "pending-remove";
    remove.setAttribute("aria-label", "移除这个附件");
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      pendingAttachments.splice(index, 1);
      renderPendingAttachment();
    });
    chip.appendChild(remove);
    pendingAttachmentBox.appendChild(chip);
  });
  if (uploadsHere > 0) {
    const label = document.createElement("span");
    label.className = "pending-name";
    label.textContent = uploadsHere > 1 ? `正在上传（${uploadsHere}）…` : "正在上传…";
    pendingAttachmentBox.appendChild(label);
  }
}

function uploadsInThread(threadId) {
  if (!threadId) return 0;
  return uploadsByThread.get(threadId) || 0;
}

async function uploadAttachment(file, threadId = currentThreadId) {
  if (!file || !threadId) return;
  if (file.size > 20 * 1024 * 1024) {
    showToast("单个附件不能超过 20MB");
    return;
  }
  if (threadId === currentThreadId && pendingAttachments.length + uploadsInThread(threadId) >= 6) {
    showToast("一次最多带 6 个附件");
    return;
  }
  activeUploads += 1;
  uploadsByThread.set(threadId, uploadsInThread(threadId) + 1);
  updateAttachmentControls();
  updateReplyUi();
  renderPendingAttachment();
  let uploaded = null;
  let failure = "";
  try {
    const form = new FormData();
    form.append("file", file, file.name || "file");
    const response = await fetch("/api/attachments", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      body: form,
    });
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || !body?.ok) {
      throw new Error(body?.message || `上传失败（HTTP ${response.status}）`);
    }
    uploaded = body;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    activeUploads = Math.max(0, activeUploads - 1);
    const remaining = uploadsInThread(threadId) - 1;
    if (remaining > 0) uploadsByThread.set(threadId, remaining);
    else uploadsByThread.delete(threadId);
    updateAttachmentControls();
    updateReplyUi();
    if (failure !== "") {
      showToast(failure);
    } else if (uploaded) {
      if (threadId !== currentThreadId) {
        showToast("已切换会话，丢弃了上一个会话的附件上传结果");
      } else if (pendingAttachments.length >= 6) {
        showToast("一次最多带 6 个附件，已丢弃多出的上传结果");
      } else {
        pendingAttachments.push(uploaded);
      }
    }
    renderPendingAttachment();
  }
}

async function sendMessage(event) {
  event.preventDefault();
  if (!currentThreadId || !messageInput) return;
  const threadId = currentThreadId;
  const text = messageInput.value.trim();
  if (text === "" && pendingAttachments.length === 0) return;
  if (activeUploads > 0) {
    showToast("附件还在上传，请稍等");
    return;
  }
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    showToast("连接未就绪，请稍后重试");
    return;
  }
  if (pendingOutbox.length >= OUTBOX_MAX) {
    showToast("待确认消息过多，请先恢复连接后再发送");
    return;
  }

  const blocks = [];
  if (text !== "") blocks.push({ type: "text", text });
  const localBlocks = [];
  if (text !== "") localBlocks.push({ type: "text", text });
  for (const item of pendingAttachments) {
    blocks.push({ type: item.kind, attachmentId: item.id });
    localBlocks.push({
      type: item.kind,
      attachment: {
        id: item.id,
        name: item.name,
        mime: item.mime,
        bytes: item.bytes,
        url: item.url,
        ...(item.kind === "image" ? { width: item.width, height: item.height } : {}),
      },
    });
  }

  const clientMsgId = makeId();
  const now = Date.now();
  const local = {
    id: clientMsgId,
    clientMsgId,
    threadId,
    role: "user",
    blocks: localBlocks,
    ts: now,
    state: "sending",
  };
  const outboxEntry = {
    threadId,
    clientMsgId,
    text,
    blocks,
    localBlocks,
    ts: now,
    state: "sending",
  };
  messages.push(local);
  renderMessagesNow();
  dropDraft(threadId);
  messageInput.value = "";
  pendingAttachments = [];
  renderPendingAttachment();
  resizeComposer();
  pendingOutbox.push(outboxEntry);
  persistOutbox();
  scheduleOutboxTimeout(clientMsgId);

  if (!send({ type: "send", threadId, clientMsgId, blocks })) {
    clearOutboxTimer(clientMsgId);
    outboxEntry.state = "failed";
    local.state = "failed";
    persistOutbox();
    renderMessagesNow();
    showToast("发送失败：连接已断开，重连后会自动重发或点「重试」");
  }
}

function stopGeneration() {
  if (!currentThreadId) return;
  if (stopButton) stopButton.disabled = true;
  if (!send({ type: "cancel", threadId: currentThreadId })) {
    showToast("连接未就绪，无法停止");
  } else {
    showToast("正在停止…");
  }
  setTimeout(() => {
    if (stopButton) stopButton.disabled = false;
  }, 2000);
}

function resizeComposer() {
  if (!messageInput) return;
  messageInput.style.height = "auto";
  messageInput.style.height = `${Math.min(150, messageInput.scrollHeight)}px`;
}

function applyManifest() {
  const link = document.getElementById("manifest-link");
  if (!link) return;
  const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  link.href = dark ? "/manifest-dark.webmanifest" : "/manifest.webmanifest";
  try {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", () => {
        link.href = media.matches ? "/manifest-dark.webmanifest" : "/manifest.webmanifest";
      });
    }
  } catch {
    // ignore
  }
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // A shell update landed: reload once so the new CSS/JS actually runs.
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register("/sw.js").then((registration) => {
    registration.update().catch(() => {});
  }).catch(() => {
    // The app still works without the shell cache.
  });
}

// Keep in sync with public/version.txt. A restored iOS PWA resumes the old page
// instead of reloading it, so an outdated shell asks for a reload by itself.
const SHELL_VERSION = "27";

function withShellVersion(text) {
  return [String(text || "").trim(), `v${SHELL_VERSION}`].filter(Boolean).join(" · ");
}

function paintShellVersion(text) {
  const badge = document.getElementById("shell-version");
  if (badge) badge.textContent = text;
}

function waitForTimeout(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Ask the active worker to refill the current shell cache. The worker replies
 *  {type:"shell-rebuilt", ok}; the promise settles on the reply or a timeout. */
function rebuildShellWithWorker(worker, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let channel = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("message", onMessage);
      try {
        if (channel) channel.port1.close();
      } catch {
        // ignore
      }
      resolve(Boolean(ok));
    };
    const onMessage = (event) => {
      const data = event.data;
      if (!data || typeof data !== "object" || data.type !== "shell-rebuilt") return;
      finish(data.ok === true);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    timer = setTimeout(() => finish(false), timeoutMs);
    try {
      if (typeof MessageChannel === "function") {
        channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          const data = event.data;
          if (data && typeof data === "object" && data.type === "shell-rebuilt") finish(data.ok === true);
        };
        worker.postMessage({ type: "rebuild-shell" }, [channel.port2]);
      } else {
        worker.postMessage({ type: "rebuild-shell" });
      }
    } catch {
      finish(false);
    }
  });
}

/** Manual update: pull a new worker, rebuild the shell cache through the active
 *  worker, wait briefly for its reply, then reload. Never wipes Cache Storage, so
 *  a failed/offline rebuild still falls back to the existing offline shell. The
 *  push subscription is untouched (the registration is never unregistered). */
async function hardRefresh() {
  if (hardRefreshBusy) return;
  hardRefreshBusy = true;
  if (hardRefreshButton) hardRefreshButton.disabled = true;
  showToast("正在更新离线缓存…", 5000);
  let rebuilt = false;
  try {
    if ("serviceWorker" in navigator) {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          try {
            await Promise.race([registration.update().catch(() => {}), waitForTimeout(3500)]);
          } catch {
            // Offline or update failed: still try the active worker.
          }
          const worker = registration.active || registration.waiting || registration.installing;
          if (worker) rebuilt = await rebuildShellWithWorker(worker, 4500);
        }
      } catch {
        rebuilt = false;
      }
    }
    if (!rebuilt) showToast("未能在后台重建离线缓存，保留现有缓存并继续更新", 2500);
  } finally {
    hardRefreshBusy = false;
    if (hardRefreshButton) hardRefreshButton.disabled = false;
  }
  location.reload();
}

async function checkShellVersion() {  paintShellVersion(`v${SHELL_VERSION}`);
  try {
    const response = await fetch("/version.txt", { cache: "no-store" });
    if (!response.ok) return;
    const live = (await response.text()).trim();
    if (live === "" || live === SHELL_VERSION) return;
    paintShellVersion(`v${SHELL_VERSION}→v${live}`);
    const last = Number(sessionStorage.getItem("dsh-shell-reload-at") || 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem("dsh-shell-reload-at", String(Date.now()));
    location.reload();
  } catch {
    // Offline: the shell keeps working from cache.
  }
}

const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
const isAndroid = /Android/i.test(navigator.userAgent);
let deferredInstallPrompt = null;

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  detectInstallHint();
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  detectInstallHint();
});

if (installButton) {
  installButton.addEventListener("click", async () => {
    if (!deferredInstallPrompt) {
      detectInstallHint();
      return;
    }
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    try {
      promptEvent.prompt();
      await promptEvent.userChoice.catch(() => {});
    } catch {
      // The browser may cancel the prompt; the menu install path still works.
    }
    detectInstallHint();
  });
}

function detectInstallHint() {
  if (!installHint) return;
  const standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches)
    || navigator.standalone === true;
  if (standalone) {
    installHint.hidden = true;
    return;
  }
  if (isIos) {
    if (installHintText) installHintText.textContent = "在 Safari 里点「分享」→「添加到主屏幕」，以后就能像 App 一样打开。";
    if (installButton) installButton.hidden = true;
    installHint.hidden = false;
    return;
  }
  if (isAndroid || deferredInstallPrompt) {
    if (installHintText) {
      installHintText.textContent = deferredInstallPrompt
        ? "安装到主屏幕后可像 App 一样独立打开并接收通知。"
        : "在浏览器菜单（Chrome 通常在右上角 ⋮）里选「安装应用」或「添加到主屏幕」，以后就能像 App 一样打开。";
    }
    if (installButton) installButton.hidden = !deferredInstallPrompt;
    installHint.hidden = false;
    return;
  }
  installHint.hidden = true;
}

function refreshThreadListFromPush() {
  if (!paired) return;
  if (socket && socket.readyState === WebSocket.OPEN) {
    // Authoritative unread counts for the list and badge; never open a thread
    // just because a foreground push arrived (opening clears server unread).
    send({ type: "threads.list" });
    return;
  }
  if (!reconnectTimer) connectSocket();
}

function setupPushUi() {
  try {
    const params = new URLSearchParams(location.search);
    const requestedThread = params.get("thread");
    if (requestedThread) pendingOpenThread = requestedThread;
  } catch {
    // ignore malformed query
  }
  if (notifyButton) {
    notifyButton.addEventListener("click", () => {
      if (!notifyPanel) return;
      const opening = notifyPanel.hidden;
      notifyPanel.hidden = !opening;
      if (opening) refreshNotifyStatus().catch(() => {});
    });
  }
  if (notifyClose) notifyClose.addEventListener("click", () => { if (notifyPanel) notifyPanel.hidden = true; });
  if (notifyEnable) notifyEnable.addEventListener("click", () => { subscribePush().catch(() => {}); });
  if (notifyResubscribe) notifyResubscribe.addEventListener("click", () => { subscribePush({ resubscribe: true }).catch(() => {}); });
  if (notifyTest) notifyTest.addEventListener("click", () => { testPush().catch(() => {}); });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "push") {
        updateBadgeCount(Number(data.badge) || 0);
        if (data.threadId) refreshThreadListFromPush();
      } else if (data.type === "open-thread" && data.threadId) {
        openThreadFromPush(data.threadId);
      }
    });
    navigator.serviceWorker.ready.then((registration) => {
      swRegistration = registration;
    }).catch(() => {});
  }
  document.addEventListener("visibilitychange", () => {
    send({ type: "visibility", visible: document.visibilityState === "visible" });
  });
}

async function init() {
  applyManifest();
  registerServiceWorker();
  checkShellVersion();
  detectInstallHint();
  setupPushUi();
  recomputeBadge();

  const routeCode = pairRouteCode();
  if (location.pathname === "/pair" || location.pathname === "/pair/") {
    // A scanned QR must only prefill the code; the user still taps 连接.
    showPair();
    if (routeCode) {
      if (pairCode) pairCode.value = routeCode;
      if (pairNotice) {
        pairNotice.textContent = "已从二维码填入配对码，请点「连接」完成配对。";
        pairNotice.hidden = false;
      }
      try {
        pairButton.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    } else if (pairNotice) {
      pairNotice.textContent = "二维码里没有有效的 6 位配对码，请手动输入。";
      pairNotice.hidden = false;
    }
    return;
  }

  try {
    const { response } = await api("/api/me");
    if (response.ok) {
      setPairedFlag(true);
      showThreads();
      connectSocket();
      return;
    }
    if (response.status === 401) {
      setPairedFlag(false);
      showPair("登录已失效，请重新输入配对码。");
      return;
    }
  } catch {
    // Network failure: fall through to the remembered-pairing check below.
  }
  if (hasPairedFlag()) {
    // Offline cold start with a remembered pairing: keep the list view and let
    // the reconnect loop refresh threads.list once the host answers again.
    showThreads();
    setConnection("offline");
    setHidden(offlineBanner, false);
    scheduleReconnect();
    return;
  }
  showPair();
}

if (pairCode) {
  pairCode.addEventListener("input", () => {
    pairCode.value = pairCode.value.replace(/\D/g, "").slice(0, 6);
  });
}
if (pairForm) pairForm.addEventListener("submit", (event) => {
  pair(event).catch(() => {
    pairButton.disabled = false;
  });
});
if (refreshButton) {
  refreshButton.addEventListener("click", () => {
    if (!send({ type: "threads.list", force: true })) {
      showToast("连接还没准备好，正在重试…");
      connectSocket();
    }
  });
}
// Pull-to-refresh on the agent list: the 刷新 button is redundant with this.
(function initPullToRefresh() {
  const view = document.getElementById("threads-view");
  const indicator = document.getElementById("pull-indicator");
  const label = document.getElementById("pull-text");
  if (!view || !indicator || !label) return;
  let startY = null;
  let distance = 0;
  let refreshing = false;
  const reset = () => {
    indicator.classList.remove("visible");
    indicator.hidden = true;
    indicator.style.height = "";
    distance = 0;
  };
  const refresh = () => {
    refreshing = true;
    label.textContent = "刷新中…";
    indicator.classList.add("visible");
    indicator.hidden = false;
    indicator.style.height = "36px";
    if (!send({ type: "threads.list", force: true })) connectSocket();
    setTimeout(() => { refreshing = false; reset(); }, 700);
  };
  view.addEventListener("touchstart", (event) => {
    if (refreshing || view.scrollTop > 0 || !paired) return;
    startY = event.touches[0].clientY;
    distance = 0;
  }, { passive: true });
  view.addEventListener("touchmove", (event) => {
    if (startY === null || refreshing) return;
    const delta = event.touches[0].clientY - startY;
    if (delta <= 0) {
      reset();
      return;
    }
    distance = Math.min(90, delta);
    indicator.hidden = false;
    indicator.classList.add("visible");
    indicator.style.height = `${Math.min(36, distance)}px`;
    label.textContent = distance >= 60 ? "松开刷新" : "下拉刷新";
  }, { passive: true });
  const finish = () => {
    if (startY === null) return;
    startY = null;
    if (distance >= 60) refresh();
    else reset();
  };
  view.addEventListener("touchend", finish);
  view.addEventListener("touchcancel", finish);
})();

// Edge swipe right returns to the agent list. Only a touch that starts near the
// left edge and is clearly horizontal triggers it, so vertical scrolling, text
// inputs, links/pre blocks and the image overlay stay untouched.
(function initSwipeBack() {
  const view = document.getElementById("thread-view");
  if (!view) return;
  let tracking = false;
  let startX = 0;
  let startY = 0;
  const reset = () => {
    tracking = false;
    startX = 0;
    startY = 0;
  };
  const interactive = (target) => (
    target && typeof target.closest === "function"
    && Boolean(target.closest("input, textarea, select, button, a, pre, [contenteditable='true']"))
  );
  view.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    if (imageOverlay && !imageOverlay.hidden) {
      reset();
      return;
    }
    if (view.classList.contains("hidden") || !currentThreadId) {
      reset();
      return;
    }
    const touch = event.touches[0];
    if (touch.clientX > 28 || interactive(event.target)) {
      reset();
      return;
    }
    tracking = true;
    startX = touch.clientX;
    startY = touch.clientY;
  }, { passive: true });
  view.addEventListener("touchmove", (event) => {
    if (!tracking) return;
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    const touch = event.touches[0];
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    if ((dy > 24 && Math.abs(dy) > Math.abs(dx)) || dx < -20) reset();
  }, { passive: true });
  view.addEventListener("touchend", (event) => {
    if (!tracking) return;
    const touch = event.changedTouches && event.changedTouches[0];
    const dx = touch ? touch.clientX - startX : 0;
    const dy = touch ? touch.clientY - startY : 0;
    reset();
    if (dx > 70 && dx > Math.abs(dy) * 1.5) backToThreads();
  }, { passive: true });
  view.addEventListener("touchcancel", reset, { passive: true });
})();

if (backButton) backButton.addEventListener("click", backToThreads);
if (threadErrorRetry) threadErrorRetry.addEventListener("click", retryThreadOpen);
if (hardRefreshButton) hardRefreshButton.addEventListener("click", () => {
  hardRefresh().catch(() => location.reload());
});
if (scrollBottomButton) scrollBottomButton.addEventListener("click", scrollToLatest);
if (messageList) messageList.addEventListener("scroll", updateScrollBottom, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncViewportHeight);
  window.visualViewport.addEventListener("scroll", syncViewportHeight);
}
if (imageOverlay) imageOverlay.addEventListener("click", closeImageOverlay);
if (imageOverlayClose) imageOverlayClose.addEventListener("click", closeImageOverlay);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && imageOverlay && !imageOverlay.hidden) closeImageOverlay();
});

// Text selection is native again (long press on iOS shows the system menu).
// A per-message 复制 button copies the whole bubble in one tap.
function legacyCopy(text) {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function copyMessageText(bubble) {
  const text = (bubble?.innerText || "").trim();
  if (text === "") return;
  const done = () => showToast("已复制");
  const fail = () => showToast("复制失败，请长按选择文本");
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    navigator.clipboard.writeText(text).then(done, () => {
      if (legacyCopy(text)) done();
      else fail();
    });
    return;
  }
  if (legacyCopy(text)) done();
  else fail();
}

setInterval(refreshCountdowns, 1000);
if (attachButton) attachButton.addEventListener("click", () => fileInput?.click());
if (fileInput) fileInput.addEventListener("change", () => {
  const threadId = currentThreadId;
  const files = fileInput.files ? Array.from(fileInput.files) : [];
  if (!threadId || files.length === 0) {
    fileInput.value = "";
    return;
  }
  const slots = Math.max(0, 6 - pendingAttachments.length);
  if (files.length > slots) {
    showToast(slots > 0 ? `一次最多带 6 个附件，本次只上传前 ${slots} 个` : "一次最多带 6 个附件");
  }
  const chosen = slots > 0 ? files.slice(0, slots) : [];
  (async () => {
    try {
      for (const file of chosen) {
        if (currentThreadId !== threadId) break;
        await uploadAttachment(file, threadId);
      }
    } finally {
      if (fileInput) fileInput.value = "";
    }
  })().catch(() => {
    updateAttachmentControls();
    updateReplyUi();
    renderPendingAttachment();
  });
});
if (composer) composer.addEventListener("submit", (event) => {
  sendMessage(event).catch(() => {
    showToast("发送失败");
  });
});
if (stopButton) stopButton.addEventListener("click", stopGeneration);
if (messageInput) {
  messageInput.addEventListener("input", () => {
    resizeComposer();
    saveDraftSoon();
  });
  messageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (composer) composer.requestSubmit();
    }
  });
  messageInput.addEventListener("focus", () => {
    // iOS pans the page to reveal the caret; undo the pan once the keyboard settles.
    setTimeout(() => {
      try { window.scrollTo(0, 0); } catch { /* ignore */ }
      if (messageList && stickBottom) messageList.scrollTop = messageList.scrollHeight;
      syncViewportHeight();
    }, 120);
    setTimeout(() => {
      try { window.scrollTo(0, 0); } catch { /* ignore */ }
      syncViewportHeight();
    }, 420);
  });
}
window.addEventListener("pagehide", saveDraftNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkShellVersion();
});
window.addEventListener("online", () => {
  if (paired) checkAuthThenConnect().catch(() => scheduleReconnect());
});
window.addEventListener("offline", () => {
  setConnection("offline");
  if (paired) setHidden(offlineBanner, false);
});
window.addEventListener("popstate", () => {
  const state = history.state;
  if (state && state.view === "thread") {
    if (threads.some((thread) => thread.id === state.threadId)) {
      showThread(state.threadId, { history: false });
    }
    return;
  }
  if (currentThreadId || (threadView && !threadView.classList.contains("hidden"))) {
    renderThreadsView();
  }
});

armRestoredOutboxTimers();

init().catch(() => {
  showPair("页面初始化失败，请刷新重试。");
});
