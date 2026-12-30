# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately
through GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab and choose **Report a vulnerability**.
2. Include:
   - affected version (`package.json` or `GET /api/health`);
   - a minimal reproduction;
   - impact and any suggested fix.

You should receive an acknowledgement within a few days. Please allow time for a
fix before public disclosure.

## Threat model and design boundaries

`dsh-common-remote` is a single-user bridge between a DSH desktop process and a
phone PWA. It is not a multi-tenant service.

- **Loopback only.** The PWA server binds `127.0.0.1` (configurable test port still
  binds loopback). Public access is expected through a Cloudflare tunnel or a
  comparable reverse proxy that preserves `Host`.
- **Trusted proxy header.** `CF-Connecting-IP` is trusted only when the socket peer
  is loopback **and** the `Host` header equals `publicHost`. Other sources fall back
  to the socket address.
- **Pairing.** A six-digit code is valid for 10 minutes, is one-time, and is rate
  limited per client IP. Device tokens are 32 random bytes; only their SHA-256 hash
  is stored. Cookies are `HttpOnly; Secure; SameSite=Lax`.
- **WebSocket.** `/ws` requires the device cookie and validates `Origin` against
  `Host` (loopback aliases allowed). Command frames are serialized per socket.
- **Push.** VAPID private key and subscriptions are stored in `$DSH_HOME/remote`
  with mode `0600` where the platform supports it. APIs return the public key only.
  Subscription endpoints must match `pushAllowedHosts`; the default list covers
  Chrome/FCM, Apple, Firefox, and Windows WNS.
- **Channel context.** Only PWA-triggered turns inject the configured developer
  message, once, on the first step. Desktop turns are untouched.
- **Approvals.** PWA approval interception only happens for an open/subscribed
  thread. The GUI answerer remains in the race; first decision wins.
- **Attachments.** Uploads are size-limited, MIME-sniffed, path-sanitized, and
  served only with a device cookie. The host attachment store remains the source
  of truth.

## Privacy: Cloudflare and push providers

- A Cloudflare tunnel terminates TLS at Cloudflare. **Cloudflare can see the
  plaintext HTTP/WebSocket traffic**, including message text and attachment bytes,
  unless you add end-to-end encryption yourself. This is a deliberate tradeoff for
  not opening a port. Tailscale/WireGuard is a stronger-privacy alternative.
- Web Push payloads are encrypted end-to-end between this process and the browser
  push service/subscription using VAPID and the subscription keys. Apple/Google/
  Mozilla still see metadata (timing, endpoint, size) and deliver the notification.
- `notifyMode: "none"` removes the message body from the push payload. The service
  worker still shows the notification with the configured title/badge.

## Secrets and repository hygiene

Never commit or publish:

- `$DSH_HOME/remote/vapid.json` (VAPID private key);
- `$DSH_HOME/remote/state.json` (device token hashes and pairing state);
- `$DSH_HOME/remote/push-subscriptions.json` (endpoint and subscription keys);
- `$DSH_HOME/remote/config.json` if it contains a private hostname you consider
  sensitive;
- `$DSH_HOME/remote/outbox.jsonl`, attachments, Chrome profiles, or `.dev-home*`
  test trees;
- real tunnel credentials, `cert.pem`, or `*.cloudflared` files.

The package `files` allowlist excludes tests, screenshots, profiles, and runtime
state. `.gitignore` additionally excludes `node_modules/`, `.dev-home*/`,
`.chrome-profile*/`, `artifacts/`, and logs.

## Operational hardening

- Use a dedicated domain/subdomain for the tunnel; do not reuse a cookie domain
  shared with unrelated apps.
- Keep `publicHost` configured so proxy headers and Origin checks are meaningful.
- Revoke unused devices in 设置 → 手机连接. Revocation deletes their push
  subscriptions and closes their WebSocket.
- Keep DSH and this plugin updated; the host API is pre-1.0 and may change.
- Do not set `DSH_REMOTE_PUSH_TEST_ALLOW_SELF_SIGNED=1` in production. It
  disables TLS verification for push endpoints and is only meant for local
  testing against a self-signed endpoint.
