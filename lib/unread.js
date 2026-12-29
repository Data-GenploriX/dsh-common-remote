import fs from "node:fs/promises";
import path from "node:path";
import { log, logError } from "./util.js";

export class UnreadStore {
  constructor({ dir }) {
    this.file = path.join(dir, "unread.json");
    this.counts = new Map();
    this.saveChain = Promise.resolve();
  }

  async load() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8"));
      for (const [id, value] of Object.entries(parsed?.counts || {})) {
        if (typeof id === "string" && Number.isSafeInteger(value) && value > 0) this.counts.set(id, value);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") logError("unread.load", error);
    }
    log(`unread loaded: ${this.counts.size} thread(s)`);
  }

  get(id) {
    return this.counts.get(id) || 0;
  }

  total() {
    let total = 0;
    for (const count of this.counts.values()) total += count;
    return total;
  }

  increment(id) {
    if (typeof id !== "string" || id === "") return 0;
    const next = this.get(id) + 1;
    this.counts.set(id, next);
    void this.save();
    return next;
  }

  clear(id) {
    if (!this.counts.has(id)) return;
    this.counts.delete(id);
    void this.save();
  }

  snapshot() {
    return Object.fromEntries(this.counts);
  }

  async save() {
    this.saveChain = this.saveChain
      .then(async () => {
        const tmp = `${this.file}.tmp`;
        await fs.writeFile(tmp, `${JSON.stringify({ counts: this.snapshot() }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        await fs.rename(tmp, this.file);
      })
      .catch((error) => logError("unread.save", error));
    return this.saveChain;
  }

  async flush() {
    try {
      await this.saveChain;
      await this.save();
    } catch (error) {
      logError("unread.flush", error);
    }
  }
}
