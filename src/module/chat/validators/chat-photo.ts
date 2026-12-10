import { HttpError } from "../../../utils/httpError";
import type { ChatPhoto } from "../types/chat.types";

type Size = readonly [number, number];

// The shared upload pipeline has already checked extension, MIME, magic bytes
// and scanner policy. Inspect bounded headers without inflating client images.
function pngSize(data: Buffer): Size | undefined {
  if (data.length < 45 || data.readUInt32BE(8) !== 13 || data.toString("latin1", 12, 16) !== "IHDR") return;
  let pixels = false;
  for (let i = 33; i + 12 <= data.length;) {
    const length = data.readUInt32BE(i);
    const type = data.toString("latin1", i + 4, i + 8);
    i += 12 + length;
    if (type === "acTL" || type === "IHDR") return;
    if (type === "IDAT" && length) pixels = true;
    if (type === "IEND" && !length && pixels && i === data.length) return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
}

function jpegSize(data: Buffer): Size | undefined {
  let size: Size | undefined;
  for (let i = 2; i + 4 < data.length;) {
    if (data[i++] !== 0xff) return;
    while (data[i] === 0xff) i++;
    const marker = data[i++];
    if (i + 2 > data.length) return;
    const length = data.readUInt16BE(i);
    if (length < 2 || i + length >= data.length - 2) return;
    if (marker === 0xda) return length >= 6 ? size : undefined;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size || length < 11) return;
      size = [data.readUInt16BE(i + 5), data.readUInt16BE(i + 3)];
    }
    i += length;
  }
}

function webpSize(data: Buffer): Size | undefined {
  if (data.length < 20 || data.readUInt32LE(4) !== data.length - 8) return;
  let canvas: Size | undefined;
  let size: Size | undefined;
  let i = 12;
  while (i + 8 <= data.length) {
    const type = data.toString("latin1", i, i + 4);
    const length = data.readUInt32LE(i + 4);
    i += 8;
    if (i + length > data.length || type === "ANIM" || type === "ANMF") return;
    if (type === "VP8X") {
      if (i !== 20 || length !== 10 || (data[i] & 2)) return;
      canvas = [1 + data.readUIntLE(i + 4, 3), 1 + data.readUIntLE(i + 7, 3)];
    } else if (type === "VP8 ") {
      if (size || length <= 10 || data.readUIntBE(i + 3, 3) !== 0x9d012a) return;
      size = [data.readUInt16LE(i + 6) & 0x3fff, data.readUInt16LE(i + 8) & 0x3fff];
    } else if (type === "VP8L") {
      if (size || length <= 5 || data[i] !== 0x2f) return;
      const bits = data.readUInt32LE(i + 1);
      size = [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
    }
    i += length + (length % 2);
  }
  if (i !== data.length || (canvas && (canvas[0] !== size?.[0] || canvas[1] !== size?.[1]))) return;
  return size;
}

export function readChatPhoto(file?: Express.Multer.File): ChatPhoto {
  if (!file?.buffer?.length) throw new HttpError(400, "PHOTO_REQUIRED", "Choisissez une photo.");
  if (file.buffer.length > 5 * 1024 * 1024) throw new HttpError(413, "PHOTO_TOO_LARGE", "La photo dépasse 5 Mio.");
  const mime = file.mimetype;
  if (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/webp") {
    throw new HttpError(415, "INVALID_PHOTO_TYPE", "Choisissez une image JPEG, PNG ou WebP.");
  }
  const size = (mime === "image/png" ? pngSize : mime === "image/webp" ? webpSize : jpegSize)(file.buffer);
  if (!size || !size[0] || !size[1]) throw new HttpError(415, "INVALID_PHOTO", "Photo illisible ou animée.");
  if (Math.max(...size) > 4096 || size[0] * size[1] > 16_000_000) {
    throw new HttpError(413, "PHOTO_DIMENSIONS", "Limite de 4096 pixels par côté et 16 mégapixels.");
  }
  return { mime_type: mime, content: file.buffer };
}
