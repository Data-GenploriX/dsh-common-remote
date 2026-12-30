import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const outDir = path.join(root, "public", "icons");
fs.mkdirSync(outDir, { recursive: true });

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function blendPixel(buffer, width, x, y, color, alpha = 1) {
  if (x < 0 || y < 0 || x >= width || y >= width) return;
  const index = (y * width + x) * 4;
  const a = Math.max(0, Math.min(1, alpha));
  const inv = 1 - a;
  buffer[index] = Math.round(color[0] * a + buffer[index] * inv);
  buffer[index + 1] = Math.round(color[1] * a + buffer[index + 1] * inv);
  buffer[index + 2] = Math.round(color[2] * a + buffer[index + 2] * inv);
  buffer[index + 3] = Math.round(255 * a + buffer[index + 3] * inv);
}

function insideRoundedRect(px, py, x, y, w, h, r) {
  if (px < x || py < y || px >= x + w || py >= y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
}

function insideTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

function makeIcon(size, opaque) {
  const buffer = Buffer.alloc(size * size * 4);
  const bg = [24, 27, 34];
  const fg = [247, 247, 248];
  const radius = opaque ? 0 : Math.round(size * 0.22);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const inside = opaque || insideRoundedRect(x + 0.5, y + 0.5, 0, 0, size, size, radius);
      if (inside) blendPixel(buffer, size, x, y, bg, 1);
    }
  }

  const bubbleX = size * 0.18;
  const bubbleY = size * 0.27;
  const bubbleW = size * 0.64;
  const bubbleH = size * 0.38;
  const bubbleR = size * 0.12;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const bubble = insideRoundedRect(px, py, bubbleX, bubbleY, bubbleW, bubbleH, bubbleR);
      const tail = insideTriangle(
        px,
        py,
        size * 0.32,
        size * 0.61,
        size * 0.32,
        size * 0.76,
        size * 0.47,
        size * 0.64,
      );
      if (bubble || tail) blendPixel(buffer, size, x, y, fg, 1);
    }
  }

  const dotY = size * 0.46;
  const dotR = size * 0.035;
  for (const dotX of [size * 0.36, size * 0.5, size * 0.64]) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const dx = x + 0.5 - dotX;
        const dy = y + 0.5 - dotY;
        if (dx * dx + dy * dy <= dotR * dotR) blendPixel(buffer, size, x, y, bg, 1);
      }
    }
  }

  return encodePng(size, size, buffer);
}

/**
 * Android / Web Push notification badge: a white silhouette on a transparent
 * background. Android tints this as a small monochrome status-bar icon.
 */
function makeBadge(size) {
  const buffer = Buffer.alloc(size * size * 4);
  const white = [255, 255, 255];
  const s = size / 96;
  const bubbleX = 12 * s;
  const bubbleY = 26 * s;
  const bubbleW = 72 * s;
  const bubbleH = 40 * s;
  const bubbleR = 12 * s;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const bubble = insideRoundedRect(px, py, bubbleX, bubbleY, bubbleW, bubbleH, bubbleR);
      const tail = insideTriangle(px, py, 32 * s, 65 * s, 32 * s, 82 * s, 49 * s, 67 * s);
      if (bubble || tail) blendPixel(buffer, size, x, y, white, 1);
    }
  }
  return encodePng(size, size, buffer);
}

for (const [name, size, opaque] of [
  ["icon-192.png", 192, false],
  ["icon-512.png", 512, false],
  ["apple-touch-icon.png", 180, true],
]) {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, makeIcon(size, opaque));
  console.log(`wrote ${path.relative(root, file)} (${size}x${size})`);
}

for (const [name, size] of [["badge-96.png", 96]]) {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, makeBadge(size));
  console.log(`wrote ${path.relative(root, file)} (${size}x${size}, monochrome badge)`);
}
