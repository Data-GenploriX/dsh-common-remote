import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import Busboy from "busboy";
import { log, logError, nowMs, sendJson } from "./util.js";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 200;
const MAX_SEND_BLOCKS = 24;
const MAX_SEND_ATTACHMENTS = 6;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_PUBLIC_BLOCKS = 12;
const MAX_LOCAL_ID = /^att_[0-9a-f]{16}$/;
const MIME_EXT = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".json", "application/json"],
  [".zip", "application/zip"],
]);

function safeName(value) {
  const raw = typeof value === "string" ? value : "";
  const base = raw.replace(/^.*[\\/]/, "").replace(/[\u0000-\u001f<>:"|?*]/g, "_").trim();
  const name = base.replace(/[. ]+$/g, "").slice(0, 160);
  if (name === "" || name === "." || name === "..") return "file";
  return name;
}

function asciiName(value) {
  return safeName(value).replace(/[^\x20-\x7e]/g, "_");
}

function isSafeId(value) {
  return typeof value === "string" && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
}

function sniffMime(buffer, filename) {
  const b = buffer;
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b.subarray(0, 6).toString("ascii") === "GIF87a") return "image/gif";
  if (b.length >= 6 && b.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (b.length >= 5 && b.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (b.length >= 2 && b[0] === 0x50 && b[1] === 0x4b) return "application/zip";
  const ext = path.extname(filename).toLowerCase();
  if (b.length > 0 && !b.includes(0)) {
    const text = b.toString("utf8");
    if (!text.includes("\ufffd")) return MIME_EXT.get(ext) || "text/plain; charset=utf-8";
  }
  return MIME_EXT.get(ext) || "application/octet-stream";
}

function isImageMime(mime) {
  return /^image\/(png|jpeg|gif|webp)$/.test(String(mime).split(";")[0]);
}

function attachmentUrl(id, name) {
  return `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(name)}`;
}

export class RemoteAttachments {
  constructor({ ctx, dir }) {
    this.ctx = ctx;
    this.root = path.join(dir, "attachments");
    this.metas = new Map();
    this.outbound = new Map();
    this.totalBytes = 0;
    this.loaded = false;
    this.commitQueue = Promise.resolve();
  }

  async start() {
    try {
      await fsPromises.mkdir(this.root, { recursive: true, mode: 0o700 });
      const entries = await fsPromises.readdir(this.root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !MAX_LOCAL_ID.test(entry.name)) continue;
        try {
          const meta = JSON.parse(await fsPromises.readFile(path.join(this.root, entry.name, "meta.json"), "utf8"));
          if (meta.id !== entry.name || !meta.name || !Number.isSafeInteger(meta.bytes)) continue;
          this.metas.set(meta.id, meta);
          this.totalBytes += meta.bytes;
        } catch (error) {
          if (error?.code !== "ENOENT") logError("attachments.loadMeta", error);
        }
      }
    } catch (error) {
      logError("attachments.start", error);
    }
    this.loaded = true;
    log(`attachments loaded: ${this.metas.size} local, ${this.totalBytes} bytes`);
  }

  async stop() {
    // Local attachments are durable by design; nothing to flush.
  }

  hostService() {
    const service = this.ctx?.get?.("attachments");
    if (!service) throw Object.assign(new Error("DSH attachments 服务不可用"), { code: "HOST_ATTACHMENTS_UNAVAILABLE" });
    return service;
  }

  localMeta(id) {
    return this.metas.get(id);
  }

  localPath(meta) {
    if (!meta || !MAX_LOCAL_ID.test(meta.id)) return undefined;
    const dir = path.resolve(this.root, meta.id);
    const file = path.resolve(dir, safeName(meta.name));
    if (!file.startsWith(`${dir}${path.sep}`)) return undefined;
    return file;
  }

  async saveMeta(meta) {
    const dir = path.join(this.root, meta.id);
    await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, "meta.json.tmp");
    await fsPromises.writeFile(tmp, `${JSON.stringify(meta)}\n`, { encoding: "utf8", mode: 0o600 });
    await fsPromises.rename(tmp, path.join(dir, "meta.json"));
  }

  /**
   * Serialize upload commits. The critical section covers the authoritative
   * quota check, moving the staged file into place, writing meta.json and
   * updating the in-memory accounting. No other upload can commit while one
   * is between its check and its accounting update.
   */
  async withCommitLock(task) {
    const previous = this.commitQueue;
    let unlock;
    this.commitQueue = new Promise((resolve) => { unlock = resolve; });
    await previous;
    try {
      return await task();
    } finally {
      unlock();
    }
  }

  async removeAttachmentDir(dir) {
    try {
      await fsPromises.rm(dir, { recursive: true, force: true });
    } catch (error) {
      logError("attachments.cleanup", error);
    }
  }

  async handleUpload(req, res) {
    if (!/^multipart\/form-data/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { ok: false, code: "MULTIPART_REQUIRED", message: "请使用 multipart/form-data 上传" });
      return;
    }

    const id = `att_${crypto.randomBytes(8).toString("hex")}`;
    const dir = path.join(this.root, id);
    const tmp = path.join(this.root, `${id}.part`);
    let filename = "file";
    let fileSeen = false;
    let tooLarge = false;
    let writePromise;
    let settled = false;
    let aborted = false;
    const finish = (status, body) => {
      if (settled) return;
      settled = true;
      sendJson(res, status, body);
    };
    const removeTmp = () => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    };

    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 4, parts: 6 },
      });
    } catch (error) {
      sendJson(res, 400, { ok: false, code: "BAD_MULTIPART", message: "multipart 请求格式不正确" });
      return;
    }

    busboy.on("file", (field, stream, info) => {
      if (fileSeen) {
        stream.resume();
        return;
      }
      fileSeen = true;
      filename = safeName(info.filename);
      let bytes = 0;
      const out = fs.createWriteStream(tmp, { mode: 0o600 });
      writePromise = new Promise((resolve, reject) => {
        out.once("finish", resolve);
        out.once("error", reject);
        stream.once("error", reject);
      });
      stream.on("limit", () => {
        tooLarge = true;
      });
      stream.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_FILE_BYTES) tooLarge = true;
      });
      stream.pipe(out);
    });

    busboy.on("error", (error) => {
      logError("attachments.multipart", error);
      aborted = true;
      removeTmp();
      finish(400, { ok: false, code: "BAD_MULTIPART", message: "上传解析失败" });
    });

    busboy.on("close", async () => {
      try {
        if (settled || aborted) {
          removeTmp();
          return;
        }
        if (!fileSeen) {
          finish(400, { ok: false, code: "FILE_REQUIRED", message: "缺少文件字段" });
          return;
        }
        if (writePromise) await writePromise;
        if (settled || aborted) {
          removeTmp();
          return;
        }
        if (tooLarge) {
          removeTmp();
          finish(413, { ok: false, code: "FILE_TOO_LARGE", message: "单文件不能超过 20MB" });
          return;
        }
        const stat = await fsPromises.stat(tmp);
        if (stat.size === 0) {
          removeTmp();
          finish(400, { ok: false, code: "EMPTY_FILE", message: "文件为空" });
          return;
        }
        if (stat.size > MAX_FILE_BYTES) {
          removeTmp();
          finish(413, { ok: false, code: "FILE_TOO_LARGE", message: "单文件不能超过 20MB" });
          return;
        }

        const handle = await fsPromises.open(tmp, "r");
        const head = Buffer.alloc(512);
        let read = 0;
        try {
          ({ bytesRead: read } = await handle.read(head, 0, head.length, 0));
        } finally {
          await handle.close();
        }
        const mime = sniffMime(head.subarray(0, read), filename);
        const image = isImageMime(mime);

        // Quota check and commit share one mutex. Concurrent uploads may finish
        // writing their .part files at the same time, but only one can observe
        // and update the quota at a time, so 200 files / 200MB cannot be
        // exceeded by a burst.
        const committed = await this.withCommitLock(async () => {
          if (settled || aborted) return { ok: false, code: "ABORTED" };
          if (this.metas.size >= MAX_FILES || this.totalBytes + stat.size > MAX_TOTAL_BYTES) {
            return { ok: false, code: "ATTACHMENT_QUOTA" };
          }
          const meta = {
            id,
            name: filename,
            mime,
            bytes: stat.size,
            kind: image ? "image" : "file",
            createdAt: nowMs(),
          };
          try {
            await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
            const filePath = path.join(dir, filename);
            await fsPromises.rename(tmp, filePath);
            await fsPromises.chmod(filePath, 0o600);
            await this.saveMeta(meta);
            if (settled || aborted) throw Object.assign(new Error("upload aborted"), { code: "ABORTED" });
            this.metas.set(id, meta);
            this.totalBytes += meta.bytes;
            return { ok: true, meta };
          } catch (error) {
            logError("attachments.commit", error);
            if (this.metas.get(id) === meta) {
              this.metas.delete(id);
              this.totalBytes = Math.max(0, this.totalBytes - meta.bytes);
            }
            await this.removeAttachmentDir(dir);
            return { ok: false, code: "UPLOAD_FAILED" };
          }
        });

        if (!committed.ok) {
          removeTmp();
          await this.removeAttachmentDir(dir);
          if (committed.code === "ABORTED") return;
          if (committed.code === "ATTACHMENT_QUOTA") {
            finish(413, { ok: false, code: "ATTACHMENT_QUOTA", message: "附件总量超过配额" });
            return;
          }
          finish(500, { ok: false, code: "UPLOAD_FAILED", message: "上传保存失败" });
          return;
        }
        const meta = committed.meta;
        finish(201, {
          ok: true,
          id: meta.id,
          name: meta.name,
          mime: meta.mime,
          bytes: meta.bytes,
          kind: meta.kind,
          url: attachmentUrl(meta.id, meta.name),
        });
      } catch (error) {
        logError("attachments.finishUpload", error);
        removeTmp();
        await this.removeAttachmentDir(dir);
        finish(500, { ok: false, code: "UPLOAD_FAILED", message: "上传保存失败" });
      }
    });

    const onAborted = (error) => {
      if (error) logError("attachments.request", error);
      aborted = true;
      removeTmp();
      finish(400, { ok: false, code: "UPLOAD_ABORTED", message: "上传中断" });
    };
    req.on("error", onAborted);
    req.on("aborted", () => onAborted());
    req.pipe(busboy);
  }

  async hostBlockFor(localId) {
    const meta = this.metas.get(localId);
    if (!meta) throw Object.assign(new Error("附件不存在"), { code: "ATTACHMENT_NOT_FOUND" });
    if (meta.hostBlock) return meta.hostBlock;
    const service = this.hostService();
    const filePath = this.localPath(meta);
    if (!filePath) throw Object.assign(new Error("附件路径无效"), { code: "ATTACHMENT_INVALID" });
    let hostBlock;
    if (meta.kind === "image") {
      const data = await fsPromises.readFile(filePath);
      const ref = await service.saveImage({ data, mediaType: meta.mime, name: meta.name });
      hostBlock = { type: "image", attachment: ref };
    } else {
      const ref = await service.saveFileStream({
        data: fs.createReadStream(filePath),
        name: meta.name,
      });
      hostBlock = { type: "file", attachment: ref };
    }
    meta.hostBlock = hostBlock;
    await this.saveMeta(meta);
    return hostBlock;
  }

  registerOutbound(block) {
    try {
      if (!block || (block.type !== "image" && block.type !== "file")) return;
      const ref = block.attachment;
      if (!ref || !isSafeId(ref.attachmentId)) return;
      this.outbound.set(ref.attachmentId, { type: block.type, attachment: { ...ref } });
      if (this.outbound.size > 1000) {
        this.outbound.delete(this.outbound.keys().next().value);
      }
    } catch (error) {
      logError("attachments.registerOutbound", error);
    }
  }

  publicHostBlock(block) {
    if (!block || (block.type !== "image" && block.type !== "file")) return undefined;
    const ref = block.attachment;
    if (!ref || !isSafeId(ref.attachmentId)) return undefined;
    this.registerOutbound(block);
    const name = safeName(ref.name || (block.type === "image" ? "image" : "file"));
    const mime = block.type === "image"
      ? ref.mediaType || "image/png"
      : MIME_EXT.get(path.extname(name).toLowerCase()) || "application/octet-stream";
    return {
      type: block.type,
      attachment: {
        id: ref.attachmentId,
        name,
        mime,
        bytes: ref.bytes,
        ...(block.type === "image" ? { width: ref.width, height: ref.height } : {}),
        url: attachmentUrl(ref.attachmentId, name),
      },
    };
  }

  publicLocalBlock(meta) {
    if (!meta) return undefined;
    return {
      type: meta.kind,
      attachment: {
        id: meta.id,
        name: meta.name,
        mime: meta.mime,
        bytes: meta.bytes,
        ...(meta.kind === "image" && meta.hostBlock?.attachment?.width
          ? { width: meta.hostBlock.attachment.width, height: meta.hostBlock.attachment.height }
          : {}),
        url: attachmentUrl(meta.id, meta.name),
      },
    };
  }

  async prepareClientBlocks(blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    if (list.length > MAX_SEND_BLOCKS) {
      throw Object.assign(new Error(`单条消息最多包含 ${MAX_SEND_BLOCKS} 个内容块`), { code: "TOO_MANY_BLOCKS" });
    }

    // Validate all limits before touching host attachments, so an oversized
    // request cannot leave partially imported files behind.
    let textLength = 0;
    let attachmentBlocks = 0;
    const attachmentIds = new Set();
    for (const block of list) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text === "") continue;
        textLength += block.text.length;
        if (textLength > MAX_MESSAGE_CHARS) {
          throw Object.assign(
            new Error(`单条消息文本不能超过 ${MAX_MESSAGE_CHARS} 字符`),
            { code: "MESSAGE_TOO_LARGE" },
          );
        }
        continue;
      }
      if (block.type === "image" || block.type === "file") {
        attachmentBlocks += 1;
        if (attachmentBlocks > MAX_SEND_ATTACHMENTS) {
          throw Object.assign(
            new Error(`单条消息最多携带 ${MAX_SEND_ATTACHMENTS} 个附件`),
            { code: "TOO_MANY_ATTACHMENTS" },
          );
        }
        if (typeof block.attachmentId === "string" && block.attachmentId !== "") {
          attachmentIds.add(block.attachmentId);
        }
      }
    }
    for (const attachmentId of attachmentIds) {
      if (!this.metas.has(attachmentId)) {
        throw Object.assign(new Error("附件不存在或已过期"), { code: "ATTACHMENT_NOT_FOUND" });
      }
    }

    const hostBlocks = [];
    const publicBlocks = [];
    const seen = new Set();
    let text = "";
    for (const block of list) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text === "") continue;
        text += block.text;
        hostBlocks.push({ type: "text", text: block.text });
        publicBlocks.push({ type: "text", text: block.text });
        continue;
      }
      if ((block.type === "image" || block.type === "file") && typeof block.attachmentId === "string") {
        if (seen.has(block.attachmentId)) continue;
        seen.add(block.attachmentId);
        const meta = this.metas.get(block.attachmentId);
        if (!meta) {
          throw Object.assign(new Error("附件不存在或已过期"), { code: "ATTACHMENT_NOT_FOUND" });
        }
        const hostBlock = await this.hostBlockFor(meta.id);
        hostBlocks.push(hostBlock);
        publicBlocks.push(this.publicHostBlock(hostBlock));
      }
    }
    return { hostBlocks, publicBlocks, text: text.trim() };
  }

  publicBlocksFromContent(content) {
    const blocks = [];
    for (const block of Array.isArray(content) ? content : []) {
      if (blocks.length >= MAX_PUBLIC_BLOCKS) break;
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        const text = block.text.slice(0, 20_000);
        if (text !== "") blocks.push({ type: "text", text });
        continue;
      }
      if (block.type === "image" || block.type === "file") {
        const converted = this.publicHostBlock(block);
        if (converted) blocks.push(converted);
      }
    }
    return blocks;
  }

  async sendDownload(req, res, id, name, download = false) {
    if (!isSafeId(id)) {
      sendJson(res, 403, { ok: false, code: "INVALID_ATTACHMENT_ID" });
      return;
    }
    const requestedName = safeName(name);
    const local = this.metas.get(id);
    if (local) {
      const filePath = this.localPath(local);
      if (!filePath) {
        sendJson(res, 403, { ok: false, code: "INVALID_ATTACHMENT_PATH" });
        return;
      }
      let stat;
      try {
        stat = await fsPromises.stat(filePath);
      } catch {
        sendJson(res, 404, { ok: false, code: "ATTACHMENT_NOT_FOUND" });
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", local.mime);
      res.setHeader("Content-Length", String(stat.size));
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader("Content-Disposition", `${download || local.kind !== "image" ? "attachment" : "inline"}; filename="${asciiName(requestedName || local.name)}"; filename*=UTF-8''${encodeURIComponent(local.name)}`);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    const outbound = this.outbound.get(id);
    if (!outbound) {
      sendJson(res, 404, { ok: false, code: "ATTACHMENT_NOT_FOUND" });
      return;
    }
    try {
      const ref = outbound.attachment;
      const filename = safeName(requestedName || ref.name || "file");
      if (outbound.type === "image") {
        const stored = await this.hostService().readImage(ref);
        const data = Buffer.from(stored.data);
        res.statusCode = 200;
        res.setHeader("Content-Type", ref.mediaType || "application/octet-stream");
        res.setHeader("Content-Length", String(data.length));
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.setHeader("Content-Disposition", `inline; filename="${asciiName(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
        if (req.method === "HEAD") res.end();
        else res.end(data);
        return;
      }
      const stream = this.hostService().readFileStream(ref);
      res.statusCode = 200;
      res.setHeader("Content-Type", MIME_EXT.get(path.extname(filename).toLowerCase()) || "application/octet-stream");
      res.setHeader("Content-Length", String(ref.bytes));
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${asciiName(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      Readable.from(stream).on("error", (error) => {
        logError("attachments.downloadStream", error);
        try { res.destroy(); } catch { /* ignore */ }
      }).pipe(res);
    } catch (error) {
      logError("attachments.download", error);
      if (!res.headersSent) sendJson(res, 404, { ok: false, code: "ATTACHMENT_NOT_FOUND" });
      else res.destroy();
    }
  }
}
