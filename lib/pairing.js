import {
  log,
  nowMs,
  safeEqualHex,
  safeEqualText,
  sha256Hex,
  sixDigitCode,
} from "./util.js";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const USED_CODE_RETENTION_MS = 60 * 60 * 1000;

function makePairing(now, ttlMs) {
  return {
    code: sixDigitCode(),
    createdAt: now,
    expiresAt: now + ttlMs,
  };
}

export class PairingManager {
  constructor({ store, ttlMs = DEFAULT_TTL_MS }) {
    this.store = store;
    this.ttlMs = ttlMs;
  }

  pruneUsedCodes(now = nowMs()) {
    const cutoff = now - USED_CODE_RETENTION_MS;
    const state = this.store.snapshot();
    const kept = state.usedCodes.filter((entry) => entry.expiresAt >= cutoff);
    if (kept.length !== state.usedCodes.length) {
      this.store.update((next) => {
        next.usedCodes = kept;
      });
    }
  }

  current() {
    this.pruneUsedCodes();
    const state = this.store.snapshot();
    let pairing = state.pairing;
    const now = nowMs();
    if (!pairing || pairing.usedAt !== undefined || pairing.expiresAt <= now) {
      pairing = this.rotate();
    }
    return pairing;
  }

  rotate() {
    const now = nowMs();
    const pairing = makePairing(now, this.ttlMs);
    this.store.update((state) => {
      state.pairing = pairing;
    });
    log(`pairing code rotated, expires at ${new Date(pairing.expiresAt).toISOString()}`);
    return pairing;
  }

  status() {
    const pairing = this.current();
    const now = nowMs();
    return {
      code: pairing.code,
      createdAt: pairing.createdAt,
      expiresAt: pairing.expiresAt,
      remainingMs: Math.max(0, pairing.expiresAt - now),
    };
  }

  /**
   * Consume a pairing code. Returns one of:
   *   { status: "ok" }
   *   { status: "used" }     -> 410
   *   { status: "expired" }  -> 401
   *   { status: "invalid" }  -> 401
   */
  consume(input) {
    const code = typeof input === "string" ? input.trim() : "";
    if (!/^\d{6}$/.test(code)) return { status: "invalid" };

    this.pruneUsedCodes();
    const now = nowMs();
    const state = this.store.snapshot();
    const pairing = state.pairing;

    if (pairing && safeEqualText(code, pairing.code)) {
      if (pairing.usedAt !== undefined) return { status: "used" };
      if (pairing.expiresAt <= now) {
        this.rotate();
        return { status: "expired" };
      }

      const usedHash = sha256Hex(code);
      const nextPairing = makePairing(now, this.ttlMs);
      this.store.update((next) => {
        next.usedCodes.push({
          hash: usedHash,
          usedAt: now,
          expiresAt: pairing.expiresAt,
        });
        next.pairing = nextPairing;
      });
      log("pairing code consumed; a fresh code is now active");
      return { status: "ok" };
    }

    const hash = sha256Hex(code);
    for (const entry of state.usedCodes) {
      if (safeEqualHex(entry.hash, hash)) return { status: "used" };
    }
    return { status: "invalid" };
  }
}

/**
 * Sliding-window failure limiter keyed by client IP. Five failures per minute
 * are allowed; the sixth attempt is refused until the window slides.
 */
export class FailureLimiter {
  constructor({ limit = 5, windowMs = 60_000 } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.failures = new Map();
  }

  prune(now = nowMs()) {
    if (this.failures.size < 128) return;
    for (const [ip, times] of this.failures) {
      const kept = times.filter((time) => now - time < this.windowMs);
      if (kept.length === 0) this.failures.delete(ip);
      else this.failures.set(ip, kept);
    }
  }

  allow(ip) {
    const now = nowMs();
    this.prune(now);
    const times = this.failures.get(ip) || [];
    return times.filter((time) => now - time < this.windowMs).length < this.limit;
  }

  fail(ip) {
    const now = nowMs();
    const times = (this.failures.get(ip) || []).filter((time) => now - time < this.windowMs);
    times.push(now);
    this.failures.set(ip, times);
    this.prune(now);
  }

  retryAfterSeconds(ip) {
    const times = this.failures.get(ip) || [];
    if (times.length === 0) return 1;
    const oldest = Math.min(...times);
    return Math.max(1, Math.ceil((oldest + this.windowMs - nowMs()) / 1000));
  }
}
