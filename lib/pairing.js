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
 * Sliding-window failure limiter. Five failures per minute are allowed per
 * client IP; in addition a global budget caps failures across all IPs (60 per
 * 10 minutes by default) so a distributed attacker cannot brute-force the
 * six-digit code from many addresses. Both budgets refuse new attempts until
 * their oldest relevant failure leaves the window.
 */
export class FailureLimiter {
  constructor({
    limit = 5,
    windowMs = 60_000,
    globalLimit = 60,
    globalWindowMs = 10 * 60_000,
  } = {}) {
    this.limit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 5;
    this.windowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 60_000;
    this.globalLimit = Number.isFinite(globalLimit) && globalLimit >= 1 ? Math.floor(globalLimit) : 60;
    this.globalWindowMs = Number.isFinite(globalWindowMs) && globalWindowMs > 0
      ? globalWindowMs
      : 10 * 60_000;
    this.failures = new Map();
    this.globalFailures = [];
  }

  prune(now = nowMs()) {
    if (this.failures.size < 128) return;
    for (const [ip, times] of this.failures) {
      const kept = times.filter((time) => now - time < this.windowMs);
      if (kept.length === 0) this.failures.delete(ip);
      else this.failures.set(ip, kept);
    }
  }

  pruneGlobal(now = nowMs()) {
    this.globalFailures = this.globalFailures.filter((time) => now - time < this.globalWindowMs);
  }

  allow(ip) {
    const now = nowMs();
    this.prune(now);
    this.pruneGlobal(now);
    const times = this.failures.get(ip) || [];
    if (times.filter((time) => now - time < this.windowMs).length >= this.limit) return false;
    return this.globalFailures.length < this.globalLimit;
  }

  fail(ip) {
    const now = nowMs();
    const times = (this.failures.get(ip) || []).filter((time) => now - time < this.windowMs);
    times.push(now);
    this.failures.set(ip, times);
    this.prune(now);
    this.globalFailures.push(now);
    this.pruneGlobal(now);
  }

  /** True once the global failure budget is exhausted for the current window. */
  globalBlocked(now = nowMs()) {
    this.pruneGlobal(now);
    return this.globalFailures.length >= this.globalLimit;
  }

  retryAfterSeconds(ip) {
    const now = nowMs();
    let seconds = 1;
    const times = this.failures.get(ip) || [];
    const inWindow = times.filter((time) => now - time < this.windowMs);
    if (inWindow.length >= this.limit) {
      const oldest = Math.min(...inWindow);
      seconds = Math.max(seconds, Math.ceil((oldest + this.windowMs - now) / 1000));
    }
    const globalInWindow = this.globalFailures.filter((time) => now - time < this.globalWindowMs);
    if (globalInWindow.length >= this.globalLimit) {
      const oldest = Math.min(...globalInWindow);
      seconds = Math.max(seconds, Math.ceil((oldest + this.globalWindowMs - now) / 1000));
    }
    return seconds;
  }
}
