import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { cleanImageBytes } from "../server/cleanImage.ts";
import {
  imageMime,
  prepareStorage,
  sanitize,
  orientedInput,
} from "../server/images.ts";

const marker = "EXIF_PRIVATE_PHOTO_MARKER";
function source(width: number, height: number, channels: 3 | 4 = 3) {
  const data = Buffer.alloc(width * height * channels);
  for (let i = 0; i < data.length; i++)
    data[i] = Math.floor((i * i) / 405 + (i % 211) ** 2 / 50) % 256;
  return sharp(data, { raw: { width, height, channels } }).withExif({
    IFD0: { ImageDescription: marker },
  });
}
async function verify(original: Buffer) {
  const input = Buffer.concat([original, Buffer.from(marker)]);
  const clean = Buffer.from(cleanImageBytes(input).bytes);
  assert.ok(!clean.includes(marker));
  const { image, orientation } = await prepareStorage(input);
  assert.ok(image.length <= clean.length);
  assert.ok(!image.includes(marker));
  const info = await sharp(image).metadata();
  assert.ok(!info.exif && !info.xmp && !info.iptc && !info.icc);
  assert.equal(imageMime(image), "image/" + info.format);
  const raw = (b: Buffer) =>
    sharp(b).autoOrient().raw().toBuffer({ resolveWithObject: true });
  const a = await raw(original),
    b = await raw(orientedInput(image, orientation));
  assert.equal(a.info.width, b.info.width);
  assert.equal(a.info.height, b.info.height);
  assert.ok(a.data.equals(b.data), "decoded pixels must be identical");
  return { image, orientation };
}

test("基线和渐进 JPEG 保留原分辨率和解码像素，剥离 EXIF、注释、尾部数据", async (t) => {
  for (const progressive of [false, true]) {
    const original = await source(2023, 1005)
      .jpeg({ progressive, optimiseCoding: false, quality: 91 })
      .toBuffer();
    // Comments between scans or immediately before EOI are still metadata.
    const input = Buffer.concat([
      original.subarray(0, -2),
      Buffer.from([255, 254, 0, marker.length + 2]),
      Buffer.from(marker),
      original.subarray(-2),
    ]);
    const { image } = await verify(input);
    const ai = await sharp(await sanitize(image)).metadata();
    assert.equal(ai.width, 1800);
    assert.equal(ai.exif, undefined);
    t.diagnostic(
      `${progressive ? "渐进" : "基线"} JPEG ${input.length} → ${image.length} B`,
    );
  }
});

test("全部八种手机方向单独保存，JPEG 不转 PNG；推理副本转正且无 EXIF", async () => {
  for (let direction = 1; direction <= 8; direction++) {
    const original = await source(327, 193)
      .withMetadata({ orientation: direction })
      .jpeg()
      .toBuffer();
    const { image, orientation } = await verify(original);
    assert.equal(orientation, direction);
    assert.equal(imageMime(image), "image/jpeg");
    const incoming = await prepareStorage(image, String(direction));
    const ai = await sharp(
      await sanitize(orientedInput(incoming.image, incoming.orientation)),
    ).metadata();
    assert.equal(ai.width, direction > 4 ? 193 : 327);
    assert.equal(ai.exif, undefined);
  }
});

test("PNG / WebP（含透明通道）无损优化；无效格式、方向和截断数据不入库", async () => {
  await verify(await source(133, 81).png().toBuffer());
  await verify(await source(133, 81, 4).png().toBuffer());
  await verify(await source(133, 81).webp().toBuffer());
  await verify(await source(133, 81, 4).webp({ lossless: true }).toBuffer());
  const image = await source(70, 50).jpeg().toBuffer();
  await assert.rejects(prepareStorage(image, "99"));
  await assert.rejects(prepareStorage(image.subarray(0, -3)));
  assert.throws(() => cleanImageBytes(new Uint8Array(50)));
});

test("异常 EXIF 方向（0 或越界值）按正向 1 容错，不拒收正常照片", async () => {
  const patchOrientation = async (target: number) => {
    const buf = Buffer.from(
      await source(120, 80).withMetadata({ orientation: 6 }).jpeg().toBuffer(),
    );
    const be = buf.indexOf(
      Buffer.from([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06]),
    );
    const le = buf.indexOf(
      Buffer.from([0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00]),
    );
    if (be >= 0) buf[be + 9] = target;
    else if (le >= 0) buf[le + 8] = target;
    else assert.fail("fixture JPEG missing EXIF Orientation tag");
    return buf;
  };
  for (const rawOri of [0, 9]) {
    const res = await prepareStorage(await patchOrientation(rawOri));
    assert.equal(res.orientation, 1);
    assert.equal(imageMime(res.image), "image/jpeg");
  }
});
