import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import Database from "better-sqlite3";
import sharp from "sharp";
import { app } from "../server/app.ts";
import { db } from "../server/community.ts";
import { imageMime, optimizeStorage } from "../server/images.ts";
import {
  DEFAULT_PHOTO_STORAGE_LIMIT_BYTES,
  createPhotoStorage,
  photoStorageLimit,
  photoStorageStatus,
} from "../server/storage.ts";

const LIMIT_ENV = "PHOTO_STORAGE_LIMIT_BYTES";
const PROOF = JSON.stringify({
  version: 1,
  ciphertext: Buffer.from("photo-storage-test-proof-0001").toString("base64"),
  nonce: "0123456789abcdef01234567",
});

type StorageInfo = {
  usedBytes: number;
  limitBytes: number;
  remainingBytes: number;
  full: boolean;
};

let origin = "";
let server: http.Server;
let cookie = "";
let otherCookie = "";
let adminCookie = "";
let savedLimit: string | undefined;

async function makeImage(width: number, height: number, background: string) {
  return sharp({ create: { width, height, channels: 3, background } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** 按 gallery 的存储管线算出原图 + 缩略图的精确字节数。 */
async function storedBytes(image: Buffer) {
  const original = await optimizeStorage(image);
  const thumb = await sharp(original)
    .resize({
      width: 540,
      height: 380,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: 80 })
    .toBuffer();
  return original.byteLength + thumb.byteLength;
}

function photoForm(
  image: Buffer,
  overrides: { title?: string; visible?: string; proof?: string } = {},
) {
  const form = new FormData();
  form.set("title", overrides.title ?? "配额测试照片");
  form.set("visible", overrides.visible ?? "0");
  form.set("image", new Blob([image], { type: "image/jpeg" }), "quota.jpg");
  form.set("proof", overrides.proof ?? PROOF);
  return form;
}

async function storageInfo(): Promise<StorageInfo> {
  const response = await fetch(origin + "/api/storage", {headers:{cookie:adminCookie}});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  return (await response.json()) as StorageInfo;
}

async function upload(
  image: Buffer,
  options: {
    cookie?: string;
    title?: string;
    visible?: string;
    proof?: string;
    expected?: number;
  } = {},
) {
  const { expected = 201, cookie: who = cookie, ...formOptions } = options;
  const response = await fetch(origin + "/api/photos", {
    method: "POST",
    headers: {
      "X-Detective": "web",
      "X-Photo-Consent": "store",
      cookie: who,
    },
    body: photoForm(image, formOptions),
  });
  const text = await response.text();
  if (response.status !== expected)
    assert.fail(
      `POST /api/photos 期望 ${expected}，实际 ${response.status}: ${text}`,
    );
  return JSON.parse(text);
}

async function remove(id: string, who = cookie, expected = 200) {
  const response = await fetch(origin + "/api/photos/" + id, {
    method: "DELETE",
    headers: { "X-Detective": "web", cookie: who },
  });
  if (response.status !== expected)
    assert.fail(
      `DELETE /api/photos/${id} 期望 ${expected}，实际 ${response.status}: ${await response.text()}`,
    );
  return response;
}

async function register(name: string) {
  const response = await fetch(origin + "/api/register", {
    method: "POST",
    headers: { "X-Detective": "web", "Content-Type": "application/json" },
    body: JSON.stringify({ name, password: "temporary-password" }),
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie")!.split(";")[0];
}

before(async () => {
  assert.ok(db.memory, "测试必须使用内存 SQLite 数据库");
  savedLimit = process.env[LIMIT_ENV];
  server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  cookie = await register("配额上传者");
  otherCookie = await register("配额旁观者");
  adminCookie = await register("配额管理员");
  db.prepare("UPDATE users SET admin=1 WHERE name=?").run("配额管理员");
});

after(() => {
  server.close();
  server.closeAllConnections();
  if (savedLimit === undefined) delete process.env[LIMIT_ENV];
  else process.env[LIMIT_ENV] = savedLimit;
});

beforeEach(() => {
  delete process.env[LIMIT_ENV];
  db.exec("DELETE FROM photos");
  assert.equal(photoStorageStatus().usedBytes, 0);
});

test("旧库首次初始化核对已有照片，只计原图+缩略图，之后原子增量维护", () => {
  const legacy = new Database(":memory:");
  try {
    legacy.exec(
      "CREATE TABLE photos(id TEXT PRIMARY KEY,owner INTEGER NOT NULL,title TEXT NOT NULL,visible INTEGER NOT NULL,created INTEGER NOT NULL,image BLOB NOT NULL,thumb BLOB NOT NULL,proof TEXT NOT NULL,accuracy_public INTEGER NOT NULL DEFAULT 0)",
    );
    const insert = legacy.prepare(
      "INSERT INTO photos(id,owner,title,visible,created,image,thumb,proof) VALUES(?,?,?,?,?,?,?,?)",
    );
    // 标题、答案等文字不计入；只计 image + thumb 的 BLOB 字节数。
    insert.run(
      "old-1",
      1,
      "很长的标题".repeat(100),
      1,
      1,
      Buffer.alloc(700, 1),
      Buffer.alloc(123, 2),
      "答案".repeat(5000),
    );
    insert.run(
      "old-2",
      2,
      "旧照片二",
      0,
      2,
      Buffer.alloc(1500, 3),
      Buffer.alloc(222, 4),
      "x".repeat(9000),
    );
    const expected = 700 + 123 + 1500 + 222;
    const storage = createPhotoStorage(legacy);
    assert.deepEqual(storage.status(10_000), {
      usedBytes: expected,
      limitBytes: 10_000,
      remainingBytes: 10_000 - expected,
      full: false,
    });
    // 上限低于已有用量时：用量如实报告，剩余为 0，视为已满。
    assert.deepEqual(storage.status(1000), {
      usedBytes: expected,
      limitBytes: 1000,
      remainingBytes: 0,
      full: true,
    });
    // 再次初始化不会把旧照片重复累加。
    const again = createPhotoStorage(legacy);
    assert.equal(again.status(10_000).usedBytes, expected);

    // 直接 INSERT / UPDATE / DELETE photos 也由同一语句的触发器增量维护。
    insert.run(
      "new-1",
      1,
      "新照片",
      0,
      3,
      Buffer.alloc(400, 5),
      Buffer.alloc(100, 6),
      "y".repeat(1000),
    );
    assert.equal(storage.status(10_000).usedBytes, expected + 500);
    legacy
      .prepare("UPDATE photos SET image=? WHERE id=?")
      .run(Buffer.alloc(900, 7), "new-1");
    assert.equal(storage.status(10_000).usedBytes, expected + 1000);
    legacy.prepare("DELETE FROM photos WHERE id=?").run("old-2");
    const afterDelete = expected + 1000 - (1500 + 222);
    assert.equal(storage.status(10_000).usedBytes, afterDelete);

    // 计数器漂移时可人工按表重算修复（不在请求路径调用）。
    legacy
      .prepare("UPDATE photo_storage SET used_bytes=999999 WHERE id=1")
      .run();
    assert.equal(storage.reconcile(), afterDelete);
    assert.equal(storage.status(10_000).usedBytes, afterDelete);
  } finally {
    legacy.close();
  }
});

test("GET /api/storage 仅管理员能读用量；PHOTO_STORAGE_LIMIT_BYTES 只能下调上限", async () => {
  for(const [who,status] of [["",401],[cookie,403]] as const){
    const denied=await fetch(origin+"/api/storage",{headers:{cookie:who}});
    assert.equal(denied.status,status);
    assert.doesNotMatch(await denied.text(), /usedBytes|limitBytes|remainingBytes|\d+ GiB/);
  }
  const defaultInfo = {
    usedBytes: 0,
    limitBytes: DEFAULT_PHOTO_STORAGE_LIMIT_BYTES,
    remainingBytes: DEFAULT_PHOTO_STORAGE_LIMIT_BYTES,
    full: false,
  };
  assert.equal(DEFAULT_PHOTO_STORAGE_LIMIT_BYTES, 15 * 1024 ** 3);
  delete process.env[LIMIT_ENV];
  assert.equal(photoStorageLimit(), DEFAULT_PHOTO_STORAGE_LIMIT_BYTES);
  assert.deepEqual(await storageInfo(), defaultInfo);

  const fiveGiB = 5 * 1024 ** 3;
  process.env[LIMIT_ENV] = String(fiveGiB);
  assert.equal(photoStorageLimit(), fiveGiB);
  assert.deepEqual(await storageInfo(), {
    usedBytes: 0,
    limitBytes: fiveGiB,
    remainingBytes: fiveGiB,
    full: false,
  });

  // 等于或高于默认值、非法值都不能放大上限。
  for (const ignored of [
    String(DEFAULT_PHOTO_STORAGE_LIMIT_BYTES),
    String(DEFAULT_PHOTO_STORAGE_LIMIT_BYTES + 1),
    "",
    "abc",
    "-1",
    "1.5",
    "0x100",
    "1e6",
    "  ",
    "9007199254740992",
  ]) {
    process.env[LIMIT_ENV] = ignored;
    assert.equal(
      photoStorageLimit(),
      DEFAULT_PHOTO_STORAGE_LIMIT_BYTES,
      `应忽略环境变量值 ${JSON.stringify(ignored)}`,
    );
  }

  process.env[LIMIT_ENV] = " 4096 ";
  assert.equal(photoStorageLimit(), 4096);
  assert.deepEqual(await storageInfo(), {
    usedBytes: 0,
    limitBytes: 4096,
    remainingBytes: 4096,
    full: false,
  });

  process.env[LIMIT_ENV] = "0";
  assert.deepEqual(await storageInfo(), {
    usedBytes: 0,
    limitBytes: 0,
    remainingBytes: 0,
    full: true,
  });
});

test("全站共享额度：恰好上限允许保存，超出返回 507 且不入库、不改变用量", async () => {
  const imageA = await makeImage(640, 480, "#0f766e");
  const imageB = await makeImage(800, 600, "#7c2d12");
  const imageC = await makeImage(500, 500, "#1d4ed8");
  const sizeA = await storedBytes(imageA);
  const sizeB = await storedBytes(imageB);
  assert.ok(sizeA > 0 && sizeB > 0 && sizeA !== sizeB);

  // 恰好占满：允许保存，保存后 full=true。
  process.env[LIMIT_ENV] = String(sizeA);
  const savedA = await upload(imageA, { title: "恰好占满" });
  assert.equal(typeof savedA.id, "string");
  let info = await storageInfo();
  assert.deepEqual(info, {
    usedBytes: sizeA,
    limitBytes: sizeA,
    remainingBytes: 0,
    full: true,
  });
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 1);

  // 额度低于已有用量：usedBytes 如实报告、remaining 归零、full=true。
  process.env[LIMIT_ENV] = "1";
  assert.deepEqual(await storageInfo(), {
    usedBytes: sizeA,
    limitBytes: 1,
    remainingBytes: 0,
    full: true,
  });
  process.env[LIMIT_ENV] = String(sizeA);

  // 普通用户只看通用提示，管理员可看到具体容量。
  const rejectedFull = await upload(imageB, {
    cookie: otherCookie,
    title: "已满后上传",
    expected: 507,
  });
  assert.equal(rejectedFull.code, "PHOTO_STORAGE_FULL");
  assert.match(rejectedFull.error, /未保存/);
  assert.match(rejectedFull.error, /临时推理/);
  assert.equal("storage" in rejectedFull, false);
  assert.doesNotMatch(JSON.stringify(rejectedFull), /usedBytes|limitBytes|remainingBytes|\d+ GiB/);
  assert.deepEqual((await upload(imageB,{ cookie: adminCookie, expected:507 })).storage, info);
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 1);

  // 已满时未登录请求仍先返回 401，授权优先级不变。
  const unauth = await fetch(origin + "/api/photos", {
    method: "POST",
    headers: { "X-Detective": "web", "X-Photo-Consent": "store" },
    body: photoForm(imageB),
  });
  assert.equal(unauth.status, 401);
  assert.deepEqual(await storageInfo(), info);

  // 尚未 full、但剩余空间放不下新照片：解码后由事务拒绝，不写入、不改变用量。
  const limitNotFull = sizeA + sizeB - 1;
  process.env[LIMIT_ENV] = String(limitNotFull);
  info = {
    usedBytes: sizeA,
    limitBytes: limitNotFull,
    remainingBytes: sizeB - 1,
    full: false,
  };
  assert.deepEqual(await storageInfo(), info);
  const rejectedOver = await upload(imageB, {
    title: "剩余不足",
    expected: 507,
  });
  assert.equal(rejectedOver.code, "PHOTO_STORAGE_FULL");
  assert.match(rejectedOver.error, /未保存/);
  assert.match(rejectedOver.error, /临时推理/);
  assert.equal("storage" in rejectedOver,false);
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 1);
  assert.deepEqual(await storageInfo(), info);

  // 原有 proof 校验仍然生效：额度未满但 proof 非法返回 400，用量不变。
  await upload(imageB, { title: "坏答案", proof: "{}", expected: 400 });
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 1);
  assert.deepEqual(await storageInfo(), info);

  // 临界相等：剩余空间刚好等于新照片大小，允许保存并恰好填满。
  const exactLimit = sizeA + sizeB;
  process.env[LIMIT_ENV] = String(exactLimit);
  const savedB = await upload(imageB, { title: "恰好填满剩余" });
  assert.equal(typeof savedB.id, "string");
  info = {
    usedBytes: exactLimit,
    limitBytes: exactLimit,
    remainingBytes: 0,
    full: true,
  };
  assert.deepEqual(await storageInfo(), info);
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 2);

  // 满后第三张（包括更小的照片）被拒且不持久化。
  const rejectedAgain = await upload(imageC, {
    title: "满后第三张",
    expected: 507,
  });
  assert.equal(rejectedAgain.code, "PHOTO_STORAGE_FULL");
  assert.equal("storage" in rejectedAgain,false);
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 2);

  // 删除 B 精确释放其原图+缩略图字节数，额度可被同尺寸照片复用。
  await remove(savedB.id);
  info = {
    usedBytes: sizeA,
    limitBytes: exactLimit,
    remainingBytes: sizeB,
    full: false,
  };
  assert.deepEqual(await storageInfo(), info);
  const reused = await upload(imageB, { title: "释放后复用" });
  assert.equal(typeof reused.id, "string");
  assert.deepEqual(await storageInfo(), {
    usedBytes: exactLimit,
    limitBytes: exactLimit,
    remainingBytes: 0,
    full: true,
  });
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 2);
});

test("读取图片按真实 MIME 返回、缩略图保持 JPEG；越权删除不释放，合法删除释放额度", async () => {
  const image = await makeImage(720, 540, "#475569");
  const size = await storedBytes(image);
  process.env[LIMIT_ENV] = String(size);
  const saved = await upload(image, { title: "类型与删除" });
  const row = db
    .prepare("SELECT image,thumb FROM photos WHERE id=?")
    .get(saved.id) as { image: Buffer; thumb: Buffer };
  assert.equal(row.image.byteLength + row.thumb.byteLength, size);

  const imageResponse = await fetch(
    origin + "/api/photos/" + saved.id + "/image",
    { headers: { cookie } },
  );
  assert.equal(imageResponse.status, 200);
  assert.equal(
    imageResponse.headers.get("content-type"),
    imageMime(row.image),
  );
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), row.image);

  const thumbResponse = await fetch(
    origin + "/api/photos/" + saved.id + "/image?size=thumb",
    { headers: { cookie } },
  );
  assert.equal(thumbResponse.status, 200);
  assert.equal(thumbResponse.headers.get("content-type"), "image/jpeg");
  const thumbBytes = Buffer.from(await thumbResponse.arrayBuffer());
  assert.deepEqual(thumbBytes, row.thumb);
  assert.equal((await sharp(thumbBytes).metadata()).format, "jpeg");

  // 非上传者不能删除，用量不变。
  await remove(saved.id, otherCookie, 403);
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 1);
  assert.deepEqual(await storageInfo(), {
    usedBytes: size,
    limitBytes: size,
    remainingBytes: 0,
    full: true,
  });

  // 上传者删除后配额全部释放，图片不可再读取，且可以重新存入同尺寸照片。
  await remove(saved.id);
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 0);
  assert.deepEqual(await storageInfo(), {
    usedBytes: 0,
    limitBytes: size,
    remainingBytes: size,
    full: false,
  });
  const gone = await fetch(origin + "/api/photos/" + saved.id + "/image", {
    headers: { cookie },
  });
  assert.equal(gone.status, 404);
  const again = await upload(image, { title: "删除后重新保存" });
  assert.equal(typeof again.id, "string");
  assert.equal((await storageInfo()).usedBytes, size);
});

test("并发上传时额度检查与写入在同一事务，只有放得下的照片被保存", async () => {
  const image = await makeImage(800, 600, "#065f46");
  const size = await storedBytes(image);
  process.env[LIMIT_ENV] = String(size * 2);
  const responses = await Promise.all(
    [1, 2, 3, 4].map((index) =>
      fetch(origin + "/api/photos", {
        method: "POST",
        headers: {
          "X-Detective": "web",
          "X-Photo-Consent": "store",
          cookie,
        },
        body: photoForm(image, { title: "并发-" + index }),
      }),
    ),
  );
  const results = await Promise.all(
    responses.map(async (response) => ({
      status: response.status,
      body: await response.json(),
    })),
  );
  const created = results.filter((result) => result.status === 201);
  const rejected = results.filter((result) => result.status === 507);
  assert.equal(created.length, 2, JSON.stringify(results));
  assert.equal(rejected.length, 2, JSON.stringify(results));
  for (const result of rejected) {
    assert.equal(result.body.code, "PHOTO_STORAGE_FULL");
    assert.equal("storage" in result.body,false);
  }
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 2);
  assert.deepEqual(await storageInfo(), {
    usedBytes: size * 2,
    limitBytes: size * 2,
    remainingBytes: 0,
    full: true,
  });
  // 删除其中一张只释放一份，另一张仍计入。
  await remove(created[0].body.id);
  assert.deepEqual(await storageInfo(), {
    usedBytes: size,
    limitBytes: size * 2,
    remainingBytes: size,
    full: false,
  });
});

test("存储已满不影响未保存照片的临时推理 /api/analyze", async (t) => {
  const provider = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // 只消费请求体；模型返回固定地点。
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        message: {
          content: JSON.stringify({
            candidates: [
              {
                address: [
                  { label: "country", value: "中国" },
                  { label: "city", value: "杭州市" },
                ],
                confidence: 0.9,
              },
            ],
          }),
        },
      }),
    );
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => {
    provider.close();
    provider.closeAllConnections();
  });
  const previousBaseUrl = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL =
    "http://127.0.0.1:" + (provider.address() as { port: number }).port;
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previousBaseUrl;
  });

  process.env[LIMIT_ENV] = "0";
  assert.deepEqual(await storageInfo(), {
    usedBytes: 0,
    limitBytes: 0,
    remainingBytes: 0,
    full: true,
  });

  const image = await makeImage(320, 240, "#334155");
  const form = new FormData();
  form.set("provider", "ollama");
  form.set("model", "qwen2.5vl:7b");
  form.set("image", new Blob([image], { type: "image/jpeg" }), "temp.jpg");
  const response = await fetch(origin + "/api/analyze", {
    method: "POST",
    headers: {
      "X-Detective": "web",
      "X-Photo-Consent": "confirmed",
      cookie,
    },
    body: form,
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const result = JSON.parse(text);
  assert.equal(result.provider, "ollama");
  assert.equal(result.model, "qwen2.5vl:7b");
  assert.equal(result.recorded, false);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].address[1].value, "杭州市");
  // 临时推理不写 photos / results，不消耗也不改变存储状态。
  assert.equal(db.prepare("SELECT count(*) FROM photos").pluck().get(), 0);
  assert.equal(db.prepare("SELECT count(*) FROM results").pluck().get(), 0);
  assert.deepEqual(await storageInfo(), {
    usedBytes: 0,
    limitBytes: 0,
    remainingBytes: 0,
    full: true,
  });
});
