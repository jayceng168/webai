import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import sharp from "sharp";
import { app } from "../server/app.ts";
import { db } from "../server/community.ts";

let server: http.Server;
let origin = "";
let fixture: Buffer;
let accountSeq = 0;

before(async () => {
  assert.ok((db as { memory?: boolean }).memory);
  server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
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

type Reply = { status: number; text: string; data: any; headers: Headers };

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
  const response = await api("register", {
    method: "POST",
    json: { name, password: "temporary-password" },
  });
  assert.equal(response.status, 200, response.text);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  return { name, cookie, id: Number(response.data.user.id) };
}

async function uploadPhoto(cookie: string, title = "原始标题", visible = "1") {
  const form = new FormData();
  form.set("title", title);
  form.set("visible", visible);
  form.set("image", new Blob([fixture], { type: "image/jpeg" }), "title.jpg");
  form.set(
    "answer",
    JSON.stringify({ parts: [{ id: "p1", label: "城市", value: "杭州" }] }),
  );
  const response = await api("photos", {
    cookie,
    method: "POST",
    form,
    consent: "store",
  });
  assert.equal(response.status, 201, response.text);
  return response.data;
}

function storedTitle(id: string) {
  return (
    db.prepare("SELECT title FROM photos WHERE id=?").get(id) as {
      title: string;
    }
  ).title;
}

test("照片标题：上传者第一次修改后仍可继续修改", async () => {
  const owner = await account("title-owner");
  const photo = await uploadPhoto(owner.cookie);
  const path = "photos/" + photo.id + "/title";

  const first = await api(path, {
    cookie: owner.cookie,
    method: "POST",
    json: { title: "第一次修改" },
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.title, "第一次修改");
  assert.equal(storedTitle(photo.id), "第一次修改");

  // 回归点：第一次修改成功后，上传者仍能再次修改，而不是一次就锁死。
  const second = await api(path, {
    cookie: owner.cookie,
    method: "POST",
    json: { title: "  第二次修改  " },
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.data.title, "第二次修改");
  assert.equal(storedTitle(photo.id), "第二次修改");

  // 其他列不受影响。
  const row = db.prepare("SELECT * FROM photos WHERE id=?").get(photo.id) as any;
  assert.equal(row.owner, owner.id);
  assert.equal(row.visible, 1);
});

test("照片标题：管理员可以反复修改他人的照片标题", async () => {
  const owner = await account("title-admin-owner");
  const admin = await account("title-admin");
  db.prepare("UPDATE users SET admin=1 WHERE name=?").run(admin.name);
  const photo = await uploadPhoto(owner.cookie, "管理员测试原标题");
  const path = "photos/" + photo.id + "/title";

  const first = await api(path, {
    cookie: admin.cookie,
    method: "POST",
    json: { title: "管理员第一次修改" },
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(storedTitle(photo.id), "管理员第一次修改");

  const second = await api(path, {
    cookie: admin.cookie,
    method: "PATCH",
    json: { title: "管理员第二次修改" },
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(storedTitle(photo.id), "管理员第二次修改");
});

test("照片标题：非上传者不能修改，未登录和私密照片按权限拒绝", async () => {
  const owner = await account("title-denied-owner");
  const intruder = await account("title-intruder");
  const publicPhoto = await uploadPhoto(owner.cookie);
  const path = "photos/" + publicPhoto.id + "/title";

  const denied = await api(path, {
    cookie: intruder.cookie,
    method: "POST",
    json: { title: "他人篡改" },
  });
  assert.equal(denied.status, 403, denied.text);
  assert.equal(storedTitle(publicPhoto.id), "原始标题");

  const anonymous = await api(path, {
    method: "POST",
    json: { title: "匿名篡改" },
  });
  assert.equal(anonymous.status, 401, anonymous.text);
  assert.equal(storedTitle(publicPhoto.id), "原始标题");

  const privatePhoto = await uploadPhoto(owner.cookie, "私密原标题", "0");
  const hidden = await api("photos/" + privatePhoto.id + "/title", {
    cookie: intruder.cookie,
    method: "POST",
    json: { title: "私密篡改" },
  });
  assert.equal(hidden.status, 404, hidden.text);
  assert.equal(storedTitle(privatePhoto.id), "私密原标题");
});

test("照片标题：非法标题返回 400 且不改动已有标题", async () => {
  const owner = await account("title-invalid-owner");
  const photo = await uploadPhoto(owner.cookie, "合法原标题");
  const path = "photos/" + photo.id + "/title";
  const invalid: unknown[] = [
    {},
    { title: 123 },
    { title: null },
    { title: "   " },
    { title: "长".repeat(41) },
    { title: "换行\n标题" },
    { title: "合法新标题", visible: false },
  ];
  for (const body of invalid) {
    const response = await api(path, {
      cookie: owner.cookie,
      method: "POST",
      json: body,
    });
    assert.equal(response.status, 400, JSON.stringify(body) + " " + response.text);
    assert.equal(storedTitle(photo.id), "合法原标题");
  }

  const longest = await api(path, {
    cookie: owner.cookie,
    method: "POST",
    json: { title: "长".repeat(40) },
  });
  assert.equal(longest.status, 200, longest.text);
  assert.equal(storedTitle(photo.id), "长".repeat(40));

  const missing = await api("photos/no-such-photo/title", {
    cookie: owner.cookie,
    method: "POST",
    json: { title: "不存在" },
  });
  assert.equal(missing.status, 404, missing.text);
});
