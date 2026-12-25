import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import sharp from "sharp";
import { app } from "../server/app.ts";
import { db } from "../server/community.ts";
import { detectLocation } from "../src/metadata.ts";
import { createPart } from "../src/address.ts";
import { decryptLocation, encryptLocation } from "../src/vault.ts";
async function sample() {
  return sharp({
    create: { width: 300, height: 200, channels: 3, background: "teal" },
  })
    .withExif({
      IFD0: { ImageDescription: "PRIVATE_PHOTO_LOCATION" },
      IFD3: {
        GPSLatitudeRef: "N",
        GPSLatitude: "30/1 15/1 0/1",
        GPSLongitudeRef: "E",
        GPSLongitude: "120/1 10/1 0/1",
      },
    })
    .jpeg()
    .toBuffer();
}
test("带 GPS 的照片先提取地点，再清除元数据", async () => {
  const file = new File([await sample()], "fixture.jpg", {
    type: "image/jpeg",
  });
  const result = await detectLocation(file);
  assert.ok(result.gps);
  assert.ok(result.approximate);
  assert.deepEqual(
    result.parts.map((p) => p.value),
    ["中国", "浙江", "杭州", ""],
  );
});
test("答案以 AES-GCM 密文保存并可用独立密钥恢复", async () => {
  const parts = [
    createPart("国家", "中国"),
    createPart("自定义地标", "私人答案"),
  ];
  const encrypted = await encryptLocation(parts);
  assert.doesNotMatch(JSON.stringify(encrypted.vault), /中国|私人答案/);
  assert.deepEqual(
    await decryptLocation(encrypted.vault, encrypted.key),
    parts,
  );
  await assert.rejects(() => decryptLocation(encrypted.vault, "0".repeat(64)));
  assert.equal(Object.hasOwn(encrypted.vault, "key"), false);
});
test("账号、照片授权、加密答案、匿名模型结果、投票与删除权限", async (t) => {
  assert.ok(db.memory);
  const image = await sample();
  const goodModel = "qwen2.5vl:7b";
  let calls = 0;
  let failNext = false;
  const provider = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const data of req) chunks.push(Buffer.from(data));
    const raw = Buffer.concat(chunks).toString();
    assert.doesNotMatch(raw, /私人答案|杭州|答案密文/);
    const body = JSON.parse(raw);
    calls++;
    if (failNext) {
      failNext = false;
      return res.writeHead(503).end();
    }
    const city = body.model === goodModel ? "杭州市" : "上海市";
    res.end(
      JSON.stringify({
        message: {
          content: JSON.stringify({
            candidates: [
              {
                address: [
                  { label: "country", value: "中国" },
                  { label: "city", value: city },
                ],
                confidence: 0.8,
              },
            ],
          }),
        },
      }),
    );
  });
  const server = http.createServer(app);
  for (const current of [server, provider]) {
    current.listen(0, "127.0.0.1");
    await once(current, "listening");
    t.after(() => {
      current.close();
      current.closeAllConnections();
    });
  }
  const origin = (current: http.Server) =>
    "http://127.0.0.1:" + (current.address() as { port: number }).port;
  process.env.OLLAMA_BASE_URL = origin(provider);
  async function request(
    path: string,
    cookie = "",
    body?: object | FormData,
    consent = "",
    method = body ? "POST" : "GET",
    expected = 200,
    repeat?: number,
  ) {
    const multipart = body instanceof FormData;
    const response = await fetch(origin(server) + "/api/" + path, {
      method,
      headers: {
        "X-Detective": "web",
        cookie,
        "X-Photo-Consent": consent,
        ...(repeat === undefined ? {} : {"X-Repeat-Run": String(repeat)}),
        ...(body && !multipart ? { "Content-Type": "application/json" } : {}),
      },
      body: multipart ? body : body ? JSON.stringify(body) : undefined,
    });
    if (response.status !== expected)
      assert.fail(path + " " + response.status + " " + (await response.text()));
    return response;
  }
  async function account(name: string) {
    const response = await request("register", "", {
      name,
      password: "temporary-password",
      admin: true,
    });
    assert.equal(((await response.json()) as any).user.admin, 0);
    return response.headers.get("set-cookie")!.split(";")[0];
  }
  const owner = await account("上传者");
  const worker = await account("参与者");
  const intruder = await account("旁观者");
  const admin = await account("测试管理员");
  db.prepare("UPDATE users SET admin=1 WHERE name=?").run("测试管理员");
  await request(
    "register",
    "",
    { name: "上传者", password: "temporary-password" },
    "",
    "POST",
    409,
  );
  const encrypted = await encryptLocation([
    createPart("国家", "中国"),
    createPart("城市", "杭州"),
    createPart("自定义地标", "私人答案"),
  ]);
  const form = new FormData();
  form.set("title", "风景");
  form.set("visible", "0");
  form.set("image", new Blob([image], { type: "image/jpeg" }), "sensitive.jpg");
  form.set("proof", JSON.stringify(encrypted.vault));
  await request("photos", owner, form, "store", "POST", 201);
  const malformed = new FormData();
  malformed.set("title", "x");
  malformed.set("visible", "0");
  malformed.set(
    "image",
    new Blob([image], { type: "image/jpeg" }),
    "photo.jpg",
  );
  malformed.set(
    "proof",
    JSON.stringify({ ...encrypted.vault, key: encrypted.key }),
  );
  await request("photos", owner, malformed, "store", "POST", 400);
  const saved = (await (
    await request("photos", owner, form, "store", "POST", 201)
  ).json()) as any;
  const path = "photos/" + saved.id;
  assert.equal(saved.mine, 1);
  assert.equal(saved.visible, 0);
  assert.equal(Object.hasOwn(saved, "proof"), false);
  const stored = db.prepare("SELECT proof,image FROM photos").get() as any;
  assert(!stored.proof.includes("私人答案"));
  assert(!stored.proof.includes("杭州"));
  const metadata = await sharp(stored.image).metadata();
  assert(!metadata.exif && !metadata.xmp && !metadata.iptc);
  await request(path, intruder, undefined, "", "GET", 404);
  await request(path + "/image", intruder, undefined, "", "GET", 404);
  await request(path, worker, undefined, "", "DELETE", 403);
  const ownerDetail = (await (await request(path, owner)).json()) as any;
  assert.deepEqual(ownerDetail.vault, encrypted.vault);
  await request(path + "/visibility", owner, { visible: true }, "publish");
  await request(path, worker, undefined, "", "GET", 200);
  await request(
    path + "/visibility",
    owner,
    { visible: true },
    "",
    "POST",
    403,
  );
  async function run(model: string, cookie: string, repeat?: number, expected=200) {
    const body = new FormData();
    body.set("provider", "ollama");
    body.set("model", model);
    const response = await request(
      path + "/analyze",
      cookie,
      body,
      "confirmed",
      "POST",expected,repeat,
    );
    return (await response.json()) as any;
  }
  await run("not-listed",worker,undefined,400);
  await run(goodModel,worker,1,409);
  assert.equal(calls,0);
  const good = await run(goodModel, worker);
  assert.equal(good.recorded, true);
  assert.ok(Number.isSafeInteger(good.created) && good.created > 0);
  assert.ok(Number.isSafeInteger(good.durationMs) && good.durationMs > 0);
  assert.equal(Array.isArray(good.candidates), true);
  assert.equal(Object.hasOwn(good, "hits"), false);
  await run("llava:7b", intruder);
  const replay = await run(goodModel, worker);
  assert.equal(replay.recorded,false);
  assert.equal(replay.created,good.created);
  assert.deepEqual(replay.candidates,good.candidates);
  const hidden = (await (await request(path, worker)).json()) as any;
  assert.equal(hidden.results.length, 1);
  assert.equal(hidden.results[0].vote, null);
  assert.equal(Object.hasOwn(hidden, "vault"), false);
  assert.equal(calls,2);
  failNext=true;
  await run(goodModel,worker,1,502);
  const second = await run(goodModel,worker,1);
  assert.equal(second.recorded,true);
  assert.equal(second.attempts,2);
  await run(goodModel,worker,1,409);
  const latest=await run(goodModel,worker);
  assert.equal(latest.attempts,2);
  assert.equal(latest.recorded,false);
  assert.equal(calls,4,"失败不计成功次数，旧页面重放与复用不触发调用");
  const repeated = await (await request(path,worker)).json();
  assert.equal(repeated.photo.runs,2,"同人同模型的重复成功不增加参与数");
  assert.deepEqual(repeated.results.map((r:any)=>r.attempt),[2,1]);
  assert.equal(repeated.results[0].group,repeated.results[1].group);
  assert.deepEqual(repeated.results.map((r:any)=>[r.provider,r.model,r.created,r.durationMs,r.promptVersion]),
    [second,good].map(r=>["ollama",goodModel,r.created,r.durationMs,r.promptVersion]));
  assert.ok(second.created>=good.created);
  assert.equal(latest.created,second.created);
  assert.equal(latest.durationMs,second.durationMs);
  const ownerHistory=(await (await request(path,owner)).json()).results;
  assert.equal(ownerHistory.length,3);
  assert.ok(ownerHistory.every((r:any)=>!r.ownRun));
  assert.doesNotMatch(JSON.stringify(ownerHistory),/"anchor"|"uid"/);
  for(const viewer of ["",admin]) assert.deepEqual((await (await request(path,viewer)).json()).results,[]);
  assert.doesNotMatch(JSON.stringify(repeated.results),/"anchor"|"uid"/);
  assert.equal(db.prepare("SELECT count(*) FROM result_repeats").pluck().get(),1);
  await request(path + "/vote", worker, {
    provider: "ollama",
    model: goodModel,
    vote: 1,
  });
  await request(path + "/vote", intruder, {provider:"ollama",model:goodModel,vote:-1},"","POST",403);
  await run(goodModel,intruder);
  await request(path + "/vote", intruder, {
    provider: "ollama",
    model: goodModel,
    vote: -1,
  });
  const board = ((await (await request("rankings")).json()) as any).items;
  const goodRow = board.find((row: any) => row.model === goodModel);
  assert.equal(goodRow.score, 50);
  assert.equal(goodRow.votes, 2);
  const mine = (
    (await (await request("rankings?scope=mine", worker)).json()) as any
  ).items;
  assert.equal(mine.find((row: any) => row.model === goodModel).score, 100);
  await request(
    path + "/vote",
    owner,
    { provider: "ollama", model: goodModel, vote: 1 },
    "",
    "POST",
    403,
  );
  await request(
    path + "/vote",
    worker,
    { provider: "ollama", model: "unknown", vote: 1 },
    "",
    "POST",
    403,
  );
  await request(path + "/visibility", owner, { visible: false });
  assert.equal(
    ((await (await request("rankings")).json()) as any).items.length,
    0,
  );
  await request(path, admin, undefined, "", "DELETE");
  assert.equal(db.prepare("SELECT count(*) FROM results").pluck().get(), 0);
  assert.equal(db.prepare("SELECT count(*) FROM result_repeats").pluck().get(), 0);
  assert.equal(db.prepare("SELECT count(*) FROM model_votes").pluck().get(), 0);
  await request("password", worker, {
    previous: "temporary-password",
    password: "other-password",
  });
  assert.equal(
    ((await (await request("session", worker)).json()) as any).user,
    null,
  );
  const login = await request("login", "", {
    name: "参与者",
    password: "other-password",
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  await request("logout", cookie, {});
  assert.equal(
    ((await (await request("session", cookie)).json()) as any).user,
    null,
  );
});
