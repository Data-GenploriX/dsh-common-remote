/* dsh-common-remote P5 service worker: shell cache + Web Push. */
"use strict";

const CACHE_NAME = "dsh-common-remote-shell-v27";
const SHELL = [
  "/",
  "/index.html",
  "/pair",
  "/styles.css",
  "/app.js",
  "/manifest.webmanifest",
  "/manifest-dark.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
  "/icons/badge-96.png",
];

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index);
  return output;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

async function rebuildShell() {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(SHELL);
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object" || data.type !== "rebuild-shell") return;
  const reply = (ok) => {
    const payload = { type: "shell-rebuilt", ok: Boolean(ok) };
    for (const port of event.ports || []) {
      try { port.postMessage(payload); } catch { /* port already closed */ }
    }
    try {
      if (event.source && typeof event.source.postMessage === "function") {
        event.source.postMessage(payload);
      }
    } catch {
      // The requesting page may already be gone.
    }
  };
  event.waitUntil(
    rebuildShell()
      .then(() => reply(true), () => reply(false)),
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const threadId = payload?.data?.threadId || null;
  const badge = Number(payload?.badge || payload?.data?.badge || 0);
  const title = payload?.title || "DSH";
  const options = {
    body: payload?.body || "",
    tag: payload?.tag || threadId || "dsh-remote",
    data: {
      ...(payload?.data || {}),
      threadId,
      url: threadId ? `/?thread=${encodeURIComponent(threadId)}` : "/",
    },
    icon: payload?.icon || "/icons/icon-192.png",
    badge: payload?.badgeIcon || "/icons/badge-96.png",
    renotify: true,
    timestamp: typeof payload?.timestamp === "number" ? payload.timestamp : Date.now(),
  };
  event.waitUntil((async () => {
    await self.registration.showNotification(title, options);
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: "push", badge, threadId });
    }
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const threadId = event.notification.data?.threadId || null;
  const url = event.notification.data?.url || (threadId ? `/?thread=${encodeURIComponent(threadId)}` : "/");
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = clients.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      await existing.focus();
      existing.postMessage({ type: "open-thread", threadId });
      if (typeof existing.navigate === "function") {
        await existing.navigate(url).catch(() => {});
      }
      return;
    }
    await self.clients.openWindow(url);
  })());
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    try {
      const response = await fetch("/api/push/public-key", { credentials: "same-origin" });
      if (!response.ok) return;
      const body = await response.json();
      if (!body?.publicKey) return;
      const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(body.publicKey),
      });
      await fetch("/api/push/subscribe", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
    } catch {
      // The page's "重新订阅" button remains the recovery path.
    }
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (url.pathname === "/ws") return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // Only a successful HTML document may replace the shell entry.
          // Tunnel error pages / JSON / 5xx responses must not poison it.
          const type = (response.headers.get("content-type") || "").toLowerCase();
          if (response.ok && type.includes("text/html")) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("/", copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => (await caches.match("/")) || (await caches.match("/index.html")) || Response.error()),
    );
    return;
  }

  event.respondWith(
    fetch(request).catch(async () => (await caches.match(request)) || Response.error()),
  );
});
