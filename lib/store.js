import fs from "node:fs/promises";
import path from "node:path";
import {
  log,
  logError,
  nowMs,
  remoteDir,
  safeEqualHex,
  sha256Hex,
} from "./util.js";

const STATE_VERSION = 1;

function asNumber(value, fallback) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function asString(value, max = 512) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function normalizePairing(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const code = asString(raw.code, 16);
  if (!/^\d{6}$/.test(code)) return null;
  const createdAt = asNumber(raw.createdAt, nowMs());
  const expiresAt = asNumber(raw.expiresAt, createdAt + 10 * 60 * 1000);
  const usedAt = raw.usedAt === undefined ? undefined : asNumber(raw.usedAt, undefined);
  return { code, createdAt, expiresAt, ...(usedAt === undefined ? {} : { usedAt }) };
}

function normalizeUsedCodes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const hash = asString(entry.hash, 64).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    out.push({
      hash,
      usedAt: asNumber(entry.usedAt, 0),
      expiresAt: asNumber(entry.expiresAt, 0),
    });
  }
  return out;
}

function normalizeDevices(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const id = asString(entry.id, 80);
    const tokenHash = asString(entry.tokenHash, 64).toLowerCase();
    if (!/^dev-[0-9a-f]{16}$/.test(id)) continue;
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) continue;
    const createdAt = asNumber(entry.createdAt, nowMs());
    const lastSeenAt = asNumber(entry.lastSeenAt, createdAt);
    const revokedAt = entry.revokedAt === undefined ? undefined : asNumber(entry.revokedAt, undefined);
    out.push({
      id,
      name: asString(entry.name, 64) || "未命名设备",
      tokenHash,
      createdAt,
      lastSeenAt,
      ...(revokedAt === undefined ? {} : { revokedAt }),
    });
  }
  return out;
}

function normalizeState(raw) {
  const source = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    version: STATE_VERSION,
    createdAt: asNumber(source.createdAt, nowMs()),
    pairing: normalizePairing(source.pairing),
    usedCodes: normalizeUsedCodes(source.usedCodes),
    devices: normalizeDevices(source.devices),
  };
}

function stateForDisk(state) {
  return {
    version: STATE_VERSION,
    createdAt: state.createdAt,
    pairing: state.pairing,
    usedCodes: state.usedCodes,
    devices: state.devices,
  };
}

export class RemoteStore {
  constructor({ home } = {}) {
    this.dir = home ? path.join(home, "remote") : remoteDir();
    this.statePath = path.join(this.dir, "state.json");
    this.state = normalizeState(null);
    this.loaded = false;
    this.saveChain = Promise.resolve();
    this.lastSaveError = null;
  }

  async load() {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      logError("store.mkdir", error);
      this.loaded = true;
      return this.state;
    }

    try {
      const text = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(text);
      this.state = normalizeState(parsed);
      this.loaded = true;
      log(`state loaded from ${this.statePath}`);
      return this.state;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        this.loaded = true;
        log(`no state yet at ${this.statePath}; starting fresh`);
        return this.state;
      }
      logError("store.load", error);
      try {
        const backup = `${this.statePath}.corrupt-${nowMs()}`;
        await fs.rename(this.statePath, backup);
        log(`corrupt state moved to ${backup}`);
      } catch (backupError) {
        logError("store.load.backup", backupError);
      }
      this.state = normalizeState(null);
      this.loaded = true;
      return this.state;
    }
  }

  snapshot() {
    return this.state;
  }

  update(mutator) {
    try {
      mutator(this.state);
    } catch (error) {
      logError("store.update", error);
    }
    this.scheduleSave();
  }

  scheduleSave() {
    this.saveChain = this.saveChain
      .then(() => this.writeNow())
      .catch((error) => {
        this.lastSaveError = error;
        logError("store.save", error);
      });
    return this.saveChain;
  }

  async writeNow() {
    const payload = `${JSON.stringify(stateForDisk(this.state), null, 2)}\n`;
    const tmp = `${this.statePath}.tmp`;
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tmp, 0o600).catch(() => {});
    await fs.rename(tmp, this.statePath);
    this.lastSaveError = null;
  }

  async flush() {
    try {
      await this.saveChain;
      await this.writeNow();
    } catch (error) {
      this.lastSaveError = error;
      logError("store.flush", error);
      throw error;
    }
  }

  addDevice(device) {
    this.update((state) => {
      state.devices.push(device);
    });
  }

  revokeDevice(id) {
    let found = false;
    this.update((state) => {
      for (const device of state.devices) {
        if (device.id !== id) continue;
        found = true;
        if (device.revokedAt === undefined) device.revokedAt = nowMs();
      }
    });
    return found;
  }

  findActiveById(id) {
    const device = this.state.devices.find((entry) => entry.id === id);
    return device && device.revokedAt === undefined ? device : undefined;
  }

  findActiveByToken(token) {
    if (typeof token !== "string" || token.length < 32) return undefined;
    const hash = sha256Hex(token);
    for (const device of this.state.devices) {
      if (device.revokedAt !== undefined) continue;
      if (safeEqualHex(device.tokenHash, hash)) return device;
    }
    return undefined;
  }

  touchDevice(id, minIntervalMs = 30_000) {
    const device = this.state.devices.find((entry) => entry.id === id);
    if (!device || device.revokedAt !== undefined) return;
    const now = nowMs();
    if (now - device.lastSeenAt < minIntervalMs) return;
    device.lastSeenAt = now;
    this.scheduleSave();
  }

  publicDevices() {
    return this.state.devices
      .slice()
      .sort((a, b) => {
        const aActive = a.revokedAt === undefined ? 0 : 1;
        const bActive = b.revokedAt === undefined ? 0 : 1;
        return aActive - bActive || b.createdAt - a.createdAt;
      })
      .map((device) => ({
        id: device.id,
        name: device.name,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
        revokedAt: device.revokedAt ?? null,
      }));
  }
}

export function emptyState() {
  return normalizeState(null);
}
