import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { app } from "../server/app.ts";
import { db } from "../server/community.ts";
import {
  getPhotoAnswer,
  hasPhotoAnswer,
  SERVER_ANSWER_PROOF,
} from "../server/answers.ts";
import { encryptLocation } from "../src/vault.ts";

let server: http.Server;
let origin = "";
let fixture: Buffer;
let accountSeq = 0;

before(async () => {
  assert.ok((db as { memory?: boolean }).memory);
  server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  fixture = await sharp({
    create: { width: 300, height: 200, channels: 3, background: "teal" },
  })
    .jpeg()
    .toBuffer();
});

after(async () => {
  server.close();
  server.closeAllConnections();
});

type Reply = {
  status: number;
  text: string;
  data: any;
  headers: Headers;
};

async function api(
  path: string,
  options: {
    cookie?: string;
    method?: string;
    json?: unknown;
    form?: FormData;
    consent?: string;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { "X-Detective": "web" };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.consent) headers["X-Photo-Consent"] = options.consent;
  let body: BodyInit | undefined;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.form) {
    body = options.form;
  }
  const response = await fetch(origin + "/api/" + path, {
    method: options.method ?? "GET",
    headers,
    body,
  });
  const text = await response.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: response.status, text, data, headers: response.headers };
}

async function account(prefix: string) {
  const name = prefix + "-" + ++accountSeq;
  const password = "temporary-password";
  const response = await api("register", {
    method: "POST",
    json: { name, password },
  });
  assert.equal(response.status, 200, response.text);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  return { name, password, cookie, id: Number(response.data.user.id) };
}

async function login(name: string, password: string) {
  const response = await api("login", {
    method: "POST",
    json: { name, password },
  });
  assert.equal(response.status, 200, response.text);
  return response.headers.get("set-cookie")!.split(";")[0];
}

function uploadForm(fields: Record<string, string>) {
  const form = new FormData();
  form.set("title", fields.title ?? "答案照片");
  form.set("visible", fields.visible ?? "0");
  form.set("image", new Blob([fixture], { type: "image/jpeg" }), "answer.jpg");
  for (const [key, value] of Object.entries(fields)) {
    if (key !== "title" && key !== "visible") form.set(key, value);
  }
  return form;
}

async function upload(
  cookie: string,
  fields: Record<string, string>,
  expected = 201,
) {
  const response = await api("photos", {
    cookie,
    method: "POST",
    form: uploadForm(fields),
    consent: "store",
  });
  assert.equal(response.status, expected, response.text);
  return response;
}

async function makeVisible(cookie: string, id: string) {
  const response = await api("photos/" + id + "/visibility", {
    cookie,
    method: "POST",
    json: { visible: true },
    consent: "publish",
  });
  assert.equal(response.status, 200, response.text);
}

test("新答案由服务端加密：owner 换浏览器/重登可读，其他人/管理员/匿名都拿不到答案", async () => {
  const owner = await account("owner");
  const other = await account("other");
  const admin = await account("admin");
  db.prepare("UPDATE users SET admin=1 WHERE name=?").run(admin.name);
  const secret = "绝对秘密-孤山-" + randomUUID();
  const answer = {
    parts: [
      { id: "p1", label: "城市", value: secret },
      { id: "p2", label: "地标", value: "西湖" },
    ],
    gps: { lat: 30.2506, lng: 120.1502 },
  };
  const created = await upload(owner.cookie, {
    answer: JSON.stringify(answer),
  });
  const id = created.data.id as string;
  assert.equal(created.data.mine, 1);
  assert.deepEqual(created.data.answer, answer);
  assert.equal(Object.hasOwn(created.data, "proof"), false);

  // 数据落库是 AES-GCM 密文，不是明文，也不是可 JSON.parse 的旧 proof。
  const stored = db
    .prepare("SELECT proof FROM photos WHERE id=?")
    .get(id) as { proof: string };
  assert.equal(stored.proof, SERVER_ANSWER_PROOF);
  assert.equal(stored.proof.includes(secret), false);
  const sealed = db
    .prepare("SELECT version,nonce,ciphertext FROM photo_answers WHERE photo=?")
    .get(id) as { version: number; nonce: string; ciphertext: string };
  assert.equal(sealed.version, 2);
  assert.match(sealed.nonce, /^[a-f0-9]{24}$/);
  assert.equal(
    Buffer.from(sealed.ciphertext, "base64").toString("utf8").includes(secret),
    false,
  );
  assert.deepEqual(getPhotoAnswer(id), answer);
  assert.equal(hasPhotoAnswer(id), true);

  let detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.answer, answer);
  assert.equal(Object.hasOwn(detail.data, "vault"), false);

  // 同一 owner 另一台浏览器：重新 login 的新 cookie 读到同一份真实答案。
  const freshCookie = await login(owner.name, owner.password);
  assert.notEqual(freshCookie, owner.cookie);
  detail = await api("photos/" + id, { cookie: freshCookie });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.answer, answer);

  // 未登录/不是 owner 的未知人：可见前 404，看不到任何 secret。
  let denied = await api("photos/" + id, { cookie: other.cookie });
  assert.equal(denied.status, 404);
  assert.equal(denied.text.includes(secret), false);
  denied = await api("photos/" + id, {
    cookie: "detective=" + "0".repeat(64),
  });
  assert.equal(denied.status, 404);

  // 非 owner 不能通过 migration 端点覆盖 answer。
  let attack = await api("photos/" + id + "/answer", {
    method: "POST",
    json: answer,
  });
  assert.equal(attack.status, 401);
  attack = await api("photos/" + id + "/answer", {
    cookie: other.cookie,
    method: "POST",
    json: answer,
  });
  assert.equal(attack.status, 404);
  attack = await api("photos/" + id + "/answer", {
    cookie: admin.cookie,
    method: "POST",
    json: answer,
  });
  assert.equal(attack.status, 404);
  assert.deepEqual(getPhotoAnswer(id), answer);

  // 公开后，匿名/路人/管理员都看得到 photo，但永远没有 answer 字段。
  await makeVisible(owner.cookie, id);
  const anon = await api("photos/" + id);
  assert.equal(anon.status, 200);
  assert.equal(Object.hasOwn(anon.data, "answer"), false);
  assert.equal(anon.text.includes(secret), false);
  for (const viewer of [other.cookie, admin.cookie]) {
    const asOther = await api("photos/" + id, { cookie: viewer });
    assert.equal(asOther.status, 200);
    assert.equal(Object.hasOwn(asOther.data, "answer"), false);
    assert.equal(asOther.text.includes(secret), false);
  }
  const list = await api("photos");
  assert.equal(list.status, 200);
  assert.equal(list.text.includes(secret), false);
  assert.equal(Object.hasOwn(list.data.items[0], "answer"), false);
  // owner 在公开后仍然读到 answer。
  detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.deepEqual(detail.data.answer, answer);

  // GCM 认证：改密文字节会失败，不返回任何答案（随后恢复）。
  const original = sealed.ciphertext;
  const raw = Buffer.from(original, "base64");
  raw[0] ^= 1;
  db.prepare("UPDATE photo_answers SET ciphertext=? WHERE photo=?").run(
    raw.toString("base64"),
    id,
  );
  assert.equal(getPhotoAnswer(id), null);
  detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.equal(Object.hasOwn(detail.data, "answer"), false);
  db.prepare("UPDATE photo_answers SET ciphertext=? WHERE photo=?").run(
    original,
    id,
  );
  assert.deepEqual(getPhotoAnswer(id), answer);

  // 随机 nonce：同 owner 的第二张照片密文 nonce 不同。
  const second = await upload(owner.cookie, { answer: JSON.stringify(answer) });
  const secondSealed = db
    .prepare("SELECT nonce FROM photo_answers WHERE photo=?")
    .get(second.data.id) as { nonce: string };
  assert.notEqual(secondSealed.nonce, sealed.nonce);
});

test("旧 v1 proof 只能 owner 一次性迁移；失败绝不丢原 proof，成功后才有 answer", async () => {
  const owner = await account("legacy");
  const other = await account("legacyother");
  const parts = [
    { id: "l1", label: "城市", value: "宁波" },
    { id: "l2", label: "城区", value: "海曙区" },
  ];
  const gps = { lat: 29.87, lng: 121.55 };
  const encrypted = await encryptLocation(parts, gps);
  const legacyProof = JSON.stringify(encrypted.vault);
  const created = await upload(owner.cookie, { proof: legacyProof });
  const id = created.data.id as string;
  const proofBefore = (
    db.prepare("SELECT proof FROM photos WHERE id=?").get(id) as {
      proof: string;
    }
  ).proof;
  assert.equal(proofBefore, legacyProof);
  assert.equal(getPhotoAnswer(id), null);

  let detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.deepEqual(detail.data.vault, encrypted.vault);
  assert.equal(Object.hasOwn(detail.data, "answer"), false);

  // 失败路径：未登录 401、非 owner 404、无效 body 400、未知 id 404。
  let failed = await api("photos/" + id + "/answer", {
    method: "POST",
    json: { parts, gps },
  });
  assert.equal(failed.status, 401);
  failed = await api("photos/" + id + "/answer", {
    cookie: other.cookie,
    method: "POST",
    json: { parts, gps },
  });
  assert.equal(failed.status, 404);
  for (const bad of [
    {},
    { parts: [] },
    { parts, gps: { lat: 999, lng: 0 } },
    { parts, gps, extra: true },
    { parts: [{ label: "   ", value: "x" }] },
  ]) {
    failed = await api("photos/" + id + "/answer", {
      cookie: owner.cookie,
      method: "POST",
      json: bad,
    });
    assert.equal(failed.status, 400, JSON.stringify(bad) + " " + failed.text);
    assert.equal(
      (db.prepare("SELECT proof FROM photos WHERE id=?").get(id) as any).proof,
      proofBefore,
    );
  }
  failed = await api("photos/does-not-exist/answer", {
    cookie: owner.cookie,
    method: "POST",
    json: { parts, gps },
  });
  assert.equal(failed.status, 404);
  assert.equal(getPhotoAnswer(id), null);
  detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.deepEqual(detail.data.vault, encrypted.vault);
  assert.equal(Object.hasOwn(detail.data, "answer"), false);

  // owner 成功迁移：同一事务写密文 + 用占位替换旧 proof。
  const migrated = await api("photos/" + id + "/answer", {
    cookie: owner.cookie,
    method: "POST",
    json: { parts, gps },
  });
  assert.equal(migrated.status, 200, migrated.text);
  assert.deepEqual(migrated.data.answer, { parts, gps });
  assert.equal(
    (db.prepare("SELECT proof FROM photos WHERE id=?").get(id) as any).proof,
    SERVER_ANSWER_PROOF,
  );
  assert.deepEqual(getPhotoAnswer(id), { parts, gps });
  detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.deepEqual(detail.data.answer, { parts, gps });
  assert.equal(Object.hasOwn(detail.data, "vault"), false);

  // 同值重放 200 幂等；不同值 409 且不覆盖。
  const again = await api("photos/" + id + "/answer", {
    cookie: owner.cookie,
    method: "POST",
    json: { parts, gps },
  });
  assert.equal(again.status, 200);
  const different = await api("photos/" + id + "/answer", {
    cookie: owner.cookie,
    method: "POST",
    json: { parts: [{ id: "z", label: "x", value: "另一个答案" }] },
  });
  assert.equal(different.status, 409);
  assert.deepEqual(getPhotoAnswer(id), { parts, gps });
  assert.equal(
    (db.prepare("SELECT proof FROM photos WHERE id=?").get(id) as any).proof,
    SERVER_ANSWER_PROOF,
  );
});

test("修改密码并重新登录后 owner 仍然能读回 server-sealed 答案", async () => {
  const owner = await account("pw");
  const answer = {
    parts: [{ id: "p1", label: "地点", value: "密码变更后仍可读" }],
    gps: { lat: 31.2, lng: 121.4 },
  };
  const created = await upload(owner.cookie, {
    answer: JSON.stringify(answer),
  });
  const id = created.data.id as string;
  const keyBefore = (
    db.prepare("SELECT key FROM answer_keys WHERE uid=?").get(owner.id) as {
      key: string;
    }
  ).key;

  const changed = await api("password", {
    cookie: owner.cookie,
    method: "POST",
    json: { previous: owner.password, password: "new-password-123" },
  });
  assert.equal(changed.status, 200, changed.text);
  const newCookie = changed.headers.get("set-cookie")!.split(";")[0];
  // 旧 cookie 随改密全部失效。
  const session = await api("session", { cookie: owner.cookie });
  assert.equal(session.data.user, null);
  // 改密响应里的新会话仍然可以读 answer。
  let detail = await api("photos/" + id, { cookie: newCookie });
  assert.deepEqual(detail.data.answer, answer);
  // 用新密码重新登录（又一浏览器）也还可以读。
  const relogin = await login(owner.name, "new-password-123");
  detail = await api("photos/" + id, { cookie: relogin });
  assert.deepEqual(detail.data.answer, answer);
  assert.equal(
    (db.prepare("SELECT key FROM answer_keys WHERE uid=?").get(owner.id) as
      | { key: string }
      | undefined)?.key,
    keyBefore,
  );
});

test("带 server-sealed 答案的公开照片，模型请求原料里绝不含隐藏 answer", async () => {
  const secret = "MODEL-LEAK-CANARY-" + randomUUID();
  const owner = await account("leakowner");
  const worker = await account("leakworker");
  const answer = {
    parts: [
      { id: "p1", label: "城市", value: secret },
      { id: "p2", label: "地标", value: "秘密小巷" },
    ],
    gps: { lat: 30.9, lng: 120.1 },
  };
  const created = await upload(owner.cookie, {
    answer: JSON.stringify(answer),
    visible: "1",
  });
  const id = created.data.id as string;

  const seen: string[] = [];
  const provider = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    seen.push(raw);
    res.end(
      JSON.stringify({
        message: {
          content: JSON.stringify({
            candidates: [
              {
                address: [{ label: "country", value: "中国" }],
                confidence: 0.8,
              },
            ],
          }),
        },
      }),
    );
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const previous = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL =
    "http://127.0.0.1:" + (provider.address() as { port: number }).port;
  try {
    const form = new FormData();
    form.set("provider", "ollama");
    form.set("model", "qwen2.5vl:7b");
    const response = await api("photos/" + id + "/analyze", {
      cookie: worker.cookie,
      method: "POST",
      form,
      consent: "confirmed",
    });
    assert.equal(response.status, 200, response.text);
    assert.ok(seen.length >= 1);
    for (const raw of seen) {
      assert.equal(raw.includes(secret), false);
      assert.equal(raw.includes("秘密小巷"), false);
    }
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previous;
    provider.close();
    provider.closeAllConnections();
  }
});

test("删除 answer_keys 后 getPhotoAnswer 返回 null 且读路径绝不重建密钥", async () => {
  const owner = await account("lostkey");
  const answer = {
    parts: [{ id: "k1", label: "城市", value: "丢失密钥的答案" }],
    gps: { lat: 30.3, lng: 120.2 },
  };
  const created = await upload(owner.cookie, {
    answer: JSON.stringify(answer),
  });
  const id = created.data.id as string;
  assert.deepEqual(getPhotoAnswer(id), answer);
  const ciphertextBefore = (
    db.prepare("SELECT ciphertext FROM photo_answers WHERE photo=?").get(id) as {
      ciphertext: string;
    }
  ).ciphertext;

  const removed = db
    .prepare("DELETE FROM answer_keys WHERE uid=?")
    .run(owner.id);
  assert.equal(removed.changes, 1);
  const keyCount = () =>
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM answer_keys WHERE uid=?")
        .get(owner.id) as { n: number }
    ).n;
  assert.equal(keyCount(), 0);

  assert.equal(getPhotoAnswer(id), null);
  assert.equal(keyCount(), 0, "getPhotoAnswer 不能重建丢失的 account key");

  const detail = await api("photos/" + id, { cookie: owner.cookie });
  assert.equal(detail.status, 200);
  assert.equal(Object.hasOwn(detail.data, "answer"), false);
  assert.equal(keyCount(), 0, "owner 详情读路径也不能重建丢失的 account key");

  assert.equal(
    (
      db.prepare("SELECT ciphertext FROM photo_answers WHERE photo=?").get(id) as {
        ciphertext: string;
      }
    ).ciphertext,
    ciphertextBefore,
  );
});
