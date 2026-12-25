// Shared by the browser and the server. Keep image data, not filenames, profiles,
// thumbnails, notes, EXIF/XMP/IPTC, or data appended after the last frame.
export const maxPixels = 30_000_000;
export const maxPhotoBytes = 24 * 1024 * 1024;

// Some cameras, editors, and messaging apps emit EXIF Orientation 0 (unknown)
// or out-of-range values on otherwise valid photos; treat those as upright.
export function normalizeOrientation(value: unknown): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 8
    ? value
    : 1;
}

// For a local decoder only. Rebuild one fixed TIFF tag from a number, never
// copy an original EXIF block. Replaces the JPEG SOI. Not stored/uploaded.
export function displayHeader(orientation: number) {
  if (!Number.isInteger(orientation) || orientation < 2 || orientation > 8)
    invalid();
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe1,
    0,
    34,
    69,
    120,
    105,
    102,
    0,
    0,
    0x4d,
    0x4d,
    0,
    42,
    0,
    0,
    0,
    8,
    0,
    1,
    1,
    0x12,
    0,
    3,
    0,
    0,
    0,
    1,
    0,
    orientation,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
}

function invalid(): never {
  throw new Error(
    "图片格式无效、已损坏或包含动画。请使用静态 JPG、PNG 或 WebP。",
  );
}
function ascii(data: Uint8Array, offset: number) {
  return String.fromCharCode(...data.subarray(offset, offset + 4));
}
function join(parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

// Walk *every* scan, including progressive JPEGs with metadata between scans.
function jpeg(data: Uint8Array, view: DataView) {
  const parts = [data.subarray(0, 2)];
  let offset = 2,
    scans = 0;
  while (offset < data.length && parts.length < 4096) {
    if (data[offset++] !== 255) invalid();
    while (data[offset] === 255) offset++;
    const start = offset - 1;
    const marker = data[offset++];
    if (marker === 0xd9 && scans) {
      parts.push(data.subarray(start, offset));
      return join(parts);
    }
    if (offset + 2 > data.length) invalid();
    const size = view.getUint16(offset);
    offset += size;
    if (size < 2 || offset > data.length) invalid();
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) continue;
    if (![0xc0, 0xc1, 0xc2, 0xc4, 0xda, 0xdb, 0xdd].includes(marker)) invalid();
    if (marker === 0xda) {
      scans++;
      while (offset < data.length) {
        if (data[offset] !== 255) {
          offset++;
          continue;
        }
        const code = data[offset + 1];
        if (code === 0 || (code >= 0xd0 && code <= 0xd7)) offset += 2;
        else break;
      }
    }
    parts.push(data.subarray(start, offset));
  }
  return invalid();
}

export function cleanImageBytes(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 12) invalid();
  if (view.getUint16(0) === 0xffd8)
    return { type: "image/jpeg", bytes: jpeg(data, view) };
  if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    const parts = [data.subarray(0, 8)];
    for (let pos = 8; pos + 12 <= data.length && parts.length < 65536; ) {
      const name = ascii(data, pos + 4);
      const size = view.getUint32(pos);
      const end = pos + size + 12;
      if (
        end > data.length ||
        name === "acTL" ||
        (pos === 8 && (name !== "IHDR" || size !== 13))
      )
        invalid();
      if (["IHDR", "PLTE", "IDAT", "tRNS", "IEND"].includes(name))
        parts.push(data.subarray(pos, end));
      if (name === "IEND" && !size)
        return { type: "image/png", bytes: join(parts) };
      pos = end;
    }
    invalid();
  }
  if (ascii(data, 0) === "RIFF" && ascii(data, 8) === "WEBP") {
    const parts = [data.subarray(0, 12)];
    const limit = view.getUint32(4, true) + 8;
    if (limit > data.length) invalid();
    for (let pos = 12; pos + 8 <= limit; ) {
      const name = ascii(data, pos);
      const size = view.getUint32(pos + 4, true);
      const end = pos + 8 + size + (size & 1);
      if (end > limit || name === "ANIM" || name === "ANMF") invalid();
      if (name === "VP8X" || name === "ALPH") {
        if (parts.length > 2 || (name === "VP8X" && size !== 10)) invalid();
        parts.push(data.subarray(pos, end));
      }
      if (name === "VP8 " || name === "VP8L") {
        parts.push(data.subarray(pos, end));
        const bytes = join(parts);
        if (ascii(bytes, 12) === "VP8X") {
          if (bytes[20] & 2) invalid();
          bytes[20] &= 0x10; // alpha only
          bytes.fill(0, 21, 24);
        }
        new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
        return { type: "image/webp", bytes };
      }
      pos = end;
    }
  }
  return invalid();
}
