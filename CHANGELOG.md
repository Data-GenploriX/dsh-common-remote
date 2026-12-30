# Changelog

All notable changes to `dsh-common-remote` are documented here. The project follows
Semantic Versioning while the DSH host API is still pre-1.0.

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
