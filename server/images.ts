import type { RequestHandler } from "express";
import sharp, { type Metadata, type Sharp } from "sharp";
import {
  cleanImageBytes,
  displayHeader,
  maxPixels,
  normalizeOrientation,
} from "./cleanImage.js";

sharp.concurrency(1);
sharp.cache({ memory: 16, files: 0, items: 16 });

// Queue before multer buffers a file. A bounded queue provides backpressure
// rather than holding several uncompressed photos in memory at the same time.
let active = false;
const waiting = new Set<() => void>();
export const limitImageWork: RequestHandler = (req, res, next) => {
  function start() {
    waiting.delete(start);
    active = true;
    res.once("close", release);
    res.once("finish", release);
    next();
  }
  function release() {
    res.off("finish", release);
    res.off("close", release);
    active = false;
    waiting.values().next().value?.();
  }
  if (!active) return start();
  if (waiting.size >= 4 || req.path.endsWith("/analyze")) {
    res.status(429).json({ error: "正在处理其他照片，请稍后重试。" });
    return;
  }
  waiting.add(start);
  res.once("close", () => waiting.delete(start));
};

async function inspect(buffer: Buffer) {
  const source = sharp(buffer, {
    limitInputPixels: maxPixels,
    failOn: "error",
  });
  const meta = await source.metadata();
  if (
    !["jpeg", "png", "webp"].includes(meta.format ?? "") ||
    !meta.width ||
    !meta.height ||
    (meta.pages ?? 1) > 1
  )
    throw Error("无效图片");
  return { source, meta };
}

export function imageMime(buffer: Buffer) {
  return buffer[0] === 0xff
    ? "image/jpeg"
    : buffer[0] === 0x89
      ? "image/png"
      : "image/webp";
}

export function orientedInput(image: Buffer, orientation: number) {
  return orientation === 1
    ? image
    : Buffer.concat([displayHeader(orientation), image.subarray(2)]);
}

export async function prepareStorage(buffer: Buffer, direction?: string) {
  const { source, meta } = await inspect(buffer);
  if (
    direction !== undefined &&
    (!/^[1-8]$/.test(direction) || meta.format !== "jpeg")
  )
    throw Error("方向无效");
  // A rotated phone JPEG can otherwise balloon to a 30+ MiB PNG. Preserve
  // its scan data and store a single display direction separately.
  const jpeg = meta.format === "jpeg" && meta.space !== "cmyk";
  const orientation = jpeg
    ? direction !== undefined
      ? Number(direction)
      : normalizeOrientation(meta.orientation)
    : 1;
  if (!Number.isInteger(orientation) || orientation < 1 || orientation > 8)
    throw Error("方向无效");
  const image = await optimize(buffer, source, meta);
  return { image, orientation };
}

export async function optimizeStorage(buffer: Buffer) {
  return (await prepareStorage(buffer)).image;
}

// No quality parameter, resampling or lossy transcode on the storage path.
async function optimize(buffer: Buffer, source: Sharp, meta: Metadata) {
  const { bytes } = cleanImageBytes(buffer);
  const clean = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    (meta.format !== "jpeg" && normalizeOrientation(meta.orientation) !== 1) ||
    meta.space === "cmyk"
  ) {
    return source.autoOrient().png({ compressionLevel: 6 }).toBuffer();
  }
  if (meta.format === "jpeg") {
    // Recode the same quantized DCT coefficients, not the decoded RGB pixels.
    // Some low-end Linux hosts don't have a matching optional native binary.
    const optimized = await import("@napi-rs/image")
      .then(({ compressJpeg }) => compressJpeg(clean))
      .catch(() => null);
    if (optimized) {
      const stripped = cleanImageBytes(optimized).bytes;
      if (stripped.length < clean.length)
        return Buffer.from(
          stripped.buffer,
          stripped.byteOffset,
          stripped.length,
        );
    }
    return clean;
  }
  // Retain the source encoding if it is smaller (notably lossy WebP). Avoid
  // reducing >8-bit PNG depth or hidden RGB channels under transparent pixels.
  if (meta.depth !== "uchar") return clean;
  // libwebp holds full frames in memory. For large PNGs prefer the streaming
  // encoder; a large existing WebP is already densely compressed.
  const large = meta.width * meta.height > 8_000_000;
  if (large && meta.format === "webp") return clean;
  const pixels = sharp(clean, {
    limitInputPixels: maxPixels,
    failOn: "error",
  });
  const optimized =
    large || meta.hasAlpha || meta.width > 16383 || meta.height > 16383
      ? await pixels
          .png({ compressionLevel: large ? 6 : 8, adaptiveFiltering: true })
          .toBuffer()
      : await pixels.webp({ lossless: true, effort: 2 }).toBuffer();
  return optimized.length < clean.length ? optimized : clean;
}

// The inference copy is separate and bounded for provider limits. Every
// provider receives the same pixels, including challenges from old databases.
export async function sanitize(buffer: Buffer) {
  const { source } = await inspect(buffer);
  return source
    .autoOrient()
    .resize({
      width: 1800,
      height: 1800,
      fit: "inside",
      withoutEnlargement: true,
    })
    .flatten({ background: "#fff" })
    .jpeg({ quality: 88 })
    .toBuffer();
}
