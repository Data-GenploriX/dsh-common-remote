# Changelog

All notable changes to `dsh-common-remote` are documented here. The project follows
Semantic Versioning while the DSH host API is still pre-1.0.

## 1.0.0 — 2026-12-31

First stable release. Includes the full CR fix batch (security, backend
reliability, PWA/UX) and a dependency audit.

### Security

- WebSocket `send`/`cancel`/`thread.open` now validate the thread against
  configured agents **before** subscribing. Non-configured or removed agents'
  sessions can no longer be subscribed to, receive broadcasts, trigger push, or
  be bridged for approvals.
- Approvals: the matching DSH `approval/asked` is claimed via `callId`
  (concurrent approvals no longer share an id/outcome); without a confident
  mapping the request is delegated to the desktop answerer. The in-memory
  「本会话允许」 auto-allow option was removed — only one-time allow/deny.
- OpenClaw credentials: URLs with embedded userinfo are rejected; remote
  gateways require `wss://` (loopback may use `ws://`); `tokenFile` must stay
  inside the OpenClaw home; the settings `test` endpoint and `/remote/api/config`
  only reuse a stored token when the connection source is unchanged, and
  `clearToken` removes it.
- `/remote/api/*` routes now declare `auth: "required"`; `engines.dsh` raised to
  `>=0.2.3-0 <0.5.0-0` (DSH 0.2.3 is the first release whose WebServer enforces
  authentication by default).
- PWA `/api/*` validates `Origin`/`Sec-Fetch-Site` and `Host`; `/api/devices`
  only lists/revokes the caller's own device; startup no longer logs the pairing
  code; pairing has a global failure budget on top of the per-IP limiter.
- `CF-Connecting-IP` is trusted only with loopback peer, matching `Host` and a
  Cloudflare `CF-Ray` header.
- Attachments: quota accounting is serialized so concurrent uploads cannot
  exceed the budget; a message is capped at 6 attachments (24 blocks, 20k text
  chars) and inbound public blocks are capped too.
- Dependency audit: `ws` updated to `8.23.4` (fixes High-severity DoS
  advisories); extraneous packages pruned; `npm audit --omit=dev` reports 0.

### Backend fixes

- DSH 0.4 compatibility: channel context appends carry `{ surfaceOp: "append" }`;
  localized approval `displayReason` supported; title snapshots read the object
  shape; resume uses the current `presetForSession`.
- DSH cancel now passes `{ keepInbox: true }` so queued followups are not
  discarded while their outbox records were already marked delivered.
- OpenClaw: handshake timeout clears `connecting`; closed instances reject
  connect and clear pending requests; reconnect restores subscriptions;
  transient offline/timeout errors are deferred instead of failing after 3
  attempts.
- Multiple in-flight messages each get their own channel context injection
  (pending injections are keyed per host message id).
- Interrupted assistant messages are marked `aborted`; retried/rejected
  `assistant/attempt` streams are not finalized as complete replies.
- Pure image/file messages survive outbox reload; outbox persists `"sending"`
  before delivery and reconciles on restart; write/flush failures propagate.
- `config.update` is serialized and atomic (temp file + rename), and memory is
  committed only after the write succeeds.
- WebSocket subscription changes are await-safe; closing sockets no longer leak
  open counts. Router rebuilds detach old adapter hooks and stop old instances
  before creating new ones.

### PWA / settings UI

- Partial `thread.updated.messages` updates are merged per message instead of
  replacing the open conversation (fixes history being wiped).
- 「更新」 waits for the Service Worker to rebuild the shell cache before
  reloading; the SW only caches successful HTML navigations.
- Offline cold start keeps the paired threads view instead of jumping to the
  pairing page; foreground push no longer hijacks navigation or clears unread.
- Client-side pending message queue: resends unacknowledged messages after
  reconnect and supports manual retry on timeout; history open failures/timeouts
  show an error with retry instead of a stuck loading state.
- Attachment uploads are scoped to their thread, serialized while uploading, and
  re-check the 6-item limit after each await.
- Non-image file attachments open with `?download=1` so standalone PWAs stay in
  the app; right-swipe back gesture implemented; settings form input heights
  fixed; clear-saved-token checkbox added to the agent editor.

### Changed

- Version 1.0.0; PWA shell cache bumped to v27.
- Minimum DSH `>=0.2.3-0 <0.5.0-0` (verified on `0.4.0-rc.2`); DSH 0.4 requires
  Node `^24.22.3 || >=26.13.1`.
- README and SECURITY.md updated for the new limits and proxy assumptions.

## 0.8.1 — 2026-12-31

### Fixed

- **DSH 0.4.0-rc.2 compatibility**: widened `engines.dsh` (and the DSH peer range)
  from `<0.4.0-0` to `<0.5.0-0`, so the plugin is no longer skipped as
  `incompatible-version` on the 0.4 line.
- Channel context injection now passes `{ surfaceOp: "append" }` to
  `session.append("developer/message" | "user/message", …)`, as required by
  DSH 0.4's session surface validation (without it the injection silently
  skipped).
- Approval detail text accepts DSH 0.4's localized `displayReason` record
  (`{ en, "zh-CN", … }`) as well as the older plain string.

### Changed

- Version 0.8.1; PWA shell cache bumped to v26.
- README: Node.js requirement note for DSH 0.4 (`^24.22.3 || >=26.13.1`).

## 0.8.0 — 2026-12-30

### Added

- **Android adaptation for the PWA**:
  - Platform detection (iOS / Android / desktop) in `public/app.js`.
  - Install guidance for Android and desktop; `beforeinstallprompt` is captured
    and a「安装到主屏幕」button is shown when the browser allows it, while iOS
    keeps the Safari add-to-home hint. The hint hides once launched standalone.
  - Platform-neutral copy: device-name placeholder, notification hint, and the
    default channel context text now say「手机 PWA」instead of「iPhone PWA」.
  - New monochrome `public/icons/badge-96.png` used as the default Web Push
    notification `badge` (Android status-bar small icon), added to the shell
    precache and generated by `scripts/make-icons.mjs`.
- README: usage steps and troubleshooting for Android, plus a note that Android
  Chrome does not support the Badging API (no home-screen unread badge).

### Changed

- Version 0.8.0; PWA shell cache bumped to v25.

## 0.7.0 — 2026-12-30

### Added

- **Adapter abstraction**: `lib/adapters/base.js` (`AgentAdapter`) + `registry.js`;
  DSH and OpenClaw moved to `lib/adapters/dsh.js` / `lib/adapters/openclaw.js`.
  Each adapter declares `static type`, `meta` (`name`, `description`,
  `configSchema`, `capabilities`) and `normalizeConfig`. `BackendRouter` builds
  one adapter instance per configured agent and routes by `config.sessionId`;
  unknown or disabled agents no longer fall back to DSH.
- **Settings "智能体" menu** (DSH → 手机连接 → 智能体): list agents with status
  and capabilities, add / edit / delete / disable, a form generated from the
  selected adapter's `configSchema`, and a test-connection button. New same-origin
  endpoints: `/remote/api/adapters`, `/remote/api/agents`,
  `/remote/api/agents/delete`, `/remote/api/agents/toggle`,
  `/remote/api/agents/test`.
- **Per-agent OpenClaw connection config**: optional `url`, `tokenFile`,
  `tokenPath`, `token` (the token is never returned by the API); without them it
  still reads `~/.openclaw/openclaw.json`. Multiple OpenClaw instances or remote
  gateways are now possible.
- **Thread capabilities**: `threads` / `thread.updated` carry `type`, `typeName`
  and a `capabilities` array; the PWA hides the attachment button for adapters
  that do not declare `attachments`.
- `agents` entries migrate from `backend` + top-level `sessionId` to `type` +
  `config` on load. An explicit empty array is preserved; invalid rows are
  skipped on load and rejected when saved from the settings page.

### Changed

- Version 0.7.0; PWA shell cache bumped to v24.

## 0.6.0 — 2026-12-29

### Added

- **DSH 0.3 compatibility**: `engines.dsh` widened to `>=0.2.1-0 <0.4.0-0`; the
  cached title/timestamp read now uses `ctx.sessionProjections.getProjectionsFromCache`
  (with the old `sessionProjectionCache.cachedSnapshot` kept as a fallback) because
  0.3 removed that cache method.
- **Agent list instead of session list**: `agents` in `$DSH_HOME/remote/config.json`
  maps each backend agent to one fixed conversation. The PWA shows one card per
  agent (DSH, 小龙虾, …) and never lists DSH's other sessions.
- **OpenClaw adapter (P6)**: gateway WS client (`protocol 4`, `gateway-client` /
  `backend`) with `sessions.describe/create/preview/send/abort/messages.subscribe`.
  Live `session.message` events are pushed to the open PWA thread. Subscribe
  before send, otherwise the assistant reply is missed. Assistant messages trigger
  Web Push and the `replying` state; history is read from the session JSONL for
  real timestamps (`toolResult` rows are filtered).
- **Backend router**: thread operations are dispatched by the configured agent's
  backend; DSH and OpenClaw sessions coexist in one thread list.
- **Approval sync**: decisions made on either side are reconciled from the
  session's `approval/decided` events and broadcast to every connected device.
- **PWA**: conversation view is now header / scrollable message area / fixed
  composer; back button and history state make iOS edge-swipe return to the list
  instead of leaving the site; late layout shifts re-pin the message list to the
  newest item; keyboard pan compensation; pull-to-refresh on the agent list;
  messages can be copied (whole-message 复制 button + native text selection).
- `public/version.txt` is served so a stale iOS shell can detect a new shell and
  reload itself.

### Changed

- `config.json` gains `agents` and `phoneApprovalGraceMs`.
- README rewritten for the multi-agent (DSH + OpenClaw) setup, tunnel and PWA usage.

## 0.5.0 — 2026-11-13

### Added

- **QR pairing**: the 手机连接 settings page renders an offline QR code for
  `https://<publicHost>/pair?code=<code>`. The PWA serves `/pair`, prefills the
  six-digit code from the URL, and focuses the 连接 button without auto-submitting.
- **Push endpoint allowlist**: `POST /api/push/subscribe` only accepts known push
  service hosts (`fcm.googleapis.com`, `web.push.apple.com`, `*.notify.windows.com`,
  `updates.push.services.mozilla.com`, and Mozilla/Apple wildcards). The list is
  extensible through `pushAllowedHosts` in `$DSH_HOME/remote/config.json`. Existing
  subscriptions outside the list are skipped and logged at send time.
- **Channel context injection**: a PWA-triggered turn injects one developer
  message through `agent/pre-step` on its first step only. Desktop messages and
  later steps are not injected. Failure to inject never fails the turn. The text
  and the on/off switch are editable in settings.
- Packaging: MIT `LICENSE`, `CHANGELOG.md`, `SECURITY.md`,
  `examples/config.example.json`, a tightened `files` list, and installation
  verification through a local `dsh plugin add` path.
- WebSocket command frames from one socket are now handled in order, and `send`
  subscribes the socket before the turn can start, so an immediate reply cannot
  lose its stream frames.
- Protocol version `5`; WebSocket feature list includes `channel-context`.

### Changed

- Settings status exposes `context.enabled/injected/lastAt` for the channel
  injection counter.
- Web Push status and settings text document the allowlist behavior.
- PWA service-worker cache bumped to `v5`; `/pair` is part of the app shell.

### Preserved

- P1 pairing/device token semantics, P2 send/outbox/stream/cancel semantics,
  P3 approval/attachments/unread semantics, and P4 Web Push/badge/tunnel
  semantics are unchanged.

## 0.4.0 — 2026-11-12

- Web Push (VAPID, subscriptions, 404/410 cleanup), app badge, `visibility`
  foreground tracking, Cloudflare tunnel `publicHost`, trusted `CF-Connecting-IP`
  handling, settings notification section, P4 docs.

## 0.3.0 — 2026-11-11

- Approval bridge, image/file attachments, thread unread counts, P3 docs.

## 0.2.0 — 2026-11-10

- Sending, streaming, cancel, session switching, offline outbox, P2 docs.

## 0.1.0 — 2026-11-09

- Plugin skeleton, pairing, device cookies, WebSocket hub, PWA shell, DSH session
  list, P1 docs.
