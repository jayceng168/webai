import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { app } from "../server/app.ts";
import { db, saveRun, type User } from "../server/community.ts";
import {
  allAutoScores,
  photoAutoScores,
  photoRuns,
  userAutoScores,
} from "../server/autoScores.ts";
import { getPhotoAnswer } from "../server/answers.ts";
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
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  fixture = await sharp({
    create: { width: 300, height: 200, channels: 3, background: "teal" },
  })
    .jpeg()
    .toBuffer();
});

after(() => {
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
  const name = prefix.slice(0, 8) + "-" + ++accountSeq + "-" + randomUUID().slice(0, 5);
  const password = "temporary-password";
  const response = await api("register", {
    method: "POST",
    json: { name, password },
  });
  assert.equal(response.status, 200, response.text);
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  const id = Number(response.data.user.id);
  const user: User = { id, name, admin: 0 };
  return { name, password, cookie, id, user };
}

async function upload(
  cookie: string,
  fields: Record<string, string>,
  expected = 201,
) {
  const form = new FormData();
  form.set("title", fields.title ?? "自动计分照片");
  form.set("visible", fields.visible ?? "0");
  form.set("image", new Blob([fixture], { type: "image/jpeg" }), "score.jpg");
  for (const [key, value] of Object.entries(fields)) {
    if (key !== "title" && key !== "visible") form.set(key, value);
  }
  const response = await api("photos", {
    cookie,
    method: "POST",
    form,
    consent: "store",
  });
  assert.equal(response.status, expected, response.text);
  return response;
}

async function setVisible(cookie: string, id: string, visible: boolean) {
  const response = await api("photos/" + id + "/visibility", {
    cookie,
    method: "POST",
    json: { visible },
    consent: "publish",
  });
  assert.equal(response.status, 200, response.text);
  return response;
}

const facts = [
  { id: "country", label: "国家", value: "中国" },
  { id: "city", label: "城市", value: "杭州" },
];
const exact = {
  address: [
    { label: "国家", value: "中国" },
    { label: "城市", value: "杭州" },
  ],
  confidence: 0.9,
};
const half = {
  address: [
    { label: "国家", value: "中国" },
    { label: "城市", value: "宁波" },
  ],
  confidence: 0.8,
};
const zero = {
  address: [
    { label: "国家", value: "美国" },
    { label: "城市", value: "纽约" },
  ],
  confidence: 0.7,
};

test("photoAutoScores：同一账号的重复尝试先取均值，再让各账号等权，照片级只出一行", async () => {
  const owner = await account("score-owner");
  const alice = await account("score-alice");
  const bob = await account("score-bob");
  const created = await upload(owner.cookie, {
    answer: JSON.stringify({ parts: facts }),
  });
  const id = created.data.id as string;
  const model = "auto-score-model-" + randomUUID().slice(0, 8);

  assert.equal(
    saveRun({ id }, alice.user, "ollama", model, [exact], 1000).recorded,
    true,
  );
  assert.equal(
    saveRun({ id }, alice.user, "ollama", model, [half], 2000, 1).recorded,
    true,
  );
  assert.equal(
    saveRun({ id }, bob.user, "ollama", model, [zero], 3000).recorded,
    true,
  );

  const scores = photoAutoScores(id);
  assert.equal(scores.length, 1);
  const score = scores[0];
  assert.equal(score.kind, "accuracy");
  assert.equal(score.photo, id);
  assert.equal(score.provider, "ollama");
  assert.equal(score.model, model);
  // alice = (100 + 50) / 2 = 75; bob = 0; photo = (75 + 0) / 2 = 37.5
  // (attempt-weighted would be 50, so this checks accounts have equal weight).
  assert.equal(score.value, 37.5);
  assert.equal(score.best, 37.5);
  assert.equal(score.attempts, 3);
  assert.equal(score.people, 2);
  assert.equal(score.timedValue, 37.5);
  assert.equal(score.timedAttempts, 3);
  assert.equal(score.timedPeople, 2);
  assert.equal(score.medianMs, 2250);
  assert.equal(Object.hasOwn(score, "uid"), false);

  const mine = userAutoScores(id, alice.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].value, 75);
  assert.equal(mine[0].attempts, 2);
  assert.equal(mine[0].people, 1);
  assert.equal(mine[0].timedValue, 75);
  assert.equal(mine[0].medianMs, 1500);
  assert.equal(userAutoScores(id, bob.id)[0].value, 0);

  const runs = photoRuns(id, alice.id);
  assert.deepEqual(
    runs.map((run) => [run.attempt, run.score, run.best, run.durationMs]),
    [
      [1, 100, 100, 1000],
      [2, 50, 50, 2000],
    ],
  );
  assert.equal(Object.hasOwn(runs[0], "uid"), false);
  assert.deepEqual(photoRuns(id, bob.id).map((run) => run.score), [0]);
  assert.deepEqual(userAutoScores(id, owner.id), []);
  assert.equal(
    allAutoScores().some((row) => row.photo === id),
    false,
    "未公开照片不进入自动分数",
  );
});

test("公开排行自动纳入可见照片的分数；隐藏立即移除；任何响应不含答案", async () => {
  const owner = await account("rank-owner");
  const worker = await account("rank-worker");
  const model = "auto-rank-" + randomUUID().slice(0, 8);
  const secret = "秘密城-" + randomUUID();
  const parts = [{ id: "secret-city", label: "城市", value: secret }];
  const created = await upload(owner.cookie, {
    answer: JSON.stringify({ parts }),
  });
  const id = created.data.id as string;

  // 只有答案没有尝试：没有任何分数，也不出现空统计。
  assert.deepEqual(photoAutoScores(id), []);
  assert.equal(
    (await api("rankings?view=summary")).data.models.some(
      (row: any) => row.model === model,
    ),
    false,
  );

  saveRun(
    { id },
    worker.user,
    "ollama",
    model,
    [{ address: [{ label: "城市", value: secret }], confidence: 0.9 }],
    1200,
  );

  // 私有照片：自动分数存在，但不进入公开榜。
  let summary = await api("rankings?view=summary");
  assert.equal(summary.status, 200);
  assert.equal(
    summary.data.models.some((row: any) => row.model === model),
    false,
  );

  await setVisible(owner.cookie, id, true);
  summary = await api("rankings?view=summary");
  assert.equal(summary.status, 200);
  const found = summary.data.models.find((row: any) => row.model === model);
  assert.ok(found, "可见后自动进入公开 summary");
  assert.equal(found.accuracy.score, 100);
  assert.equal(found.accuracy.photos, 1);
  assert.equal(found.accuracy.attempts, 1);
  assert.equal(summary.text.includes(secret), false);

  const ranking = await api("rankings?metric=accuracy");
  assert.equal(ranking.status, 200);
  const item = ranking.data.items.find((row: any) => row.model === model);
  assert.ok(item);
  assert.equal(item.score, 100);
  assert.equal(item.rank, 1);
  assert.equal(Object.hasOwn(item, "uid"), false);
  assert.equal(ranking.text.includes(secret), false);

  // 隐藏：下一次读取立即离开排行（无 TTL、无需清快照）。
  await setVisible(owner.cookie, id, false);
  summary = await api("rankings?view=summary");
  assert.equal(
    summary.data.models.some((row: any) => row.model === model),
    false,
  );
  const afterHide = await api("rankings?metric=accuracy");
  assert.equal(
    afterHide.data.items.some((row: any) => row.model === model),
    false,
  );
});

test("历史旧 proof 的已有尝试在迁移答案后自动计分并进入公开排行", async () => {
  const owner = await account("legacy-score-owner");
  const worker = await account("legacy-score-worker");
  const model = "auto-legacy-" + randomUUID().slice(0, 8);
  const secret = "旧谜底-" + randomUUID();
  const parts = [{ id: "legacy-city", label: "城市", value: secret }];
  const gps = { lat: 30.2506, lng: 120.1502 };
  const encrypted = await encryptLocation(parts, gps);

  const created = await upload(owner.cookie, {
    proof: JSON.stringify(encrypted.vault),
    visible: "1",
  });
  const id = created.data.id as string;
  assert.equal(getPhotoAnswer(id), null);
  saveRun(
    { id },
    worker.user,
    "ollama",
    model,
    [{ address: [{ label: "城市", value: secret }], confidence: 0.9 }],
    1500,
  );
  assert.deepEqual(photoAutoScores(id), []);
  let summary = await api("rankings?view=summary");
  // Visible results still contribute participation counts, but with no
  // answer there must be no accuracy statistics at all.
  assert.equal(
    summary.data.models.find((row: any) => row.model === model)?.accuracy ??
      null,
    null,
  );

  const migrated = await api("photos/" + id + "/answer", {
    cookie: owner.cookie,
    method: "POST",
    json: { parts, gps },
  });
  assert.equal(migrated.status, 200, migrated.text);
  assert.deepEqual(getPhotoAnswer(id), { parts, gps });

  const scores = photoAutoScores(id);
  assert.equal(scores.length, 1);
  assert.equal(scores[0].value, 100);
  summary = await api("rankings?view=summary");
  const found = summary.data.models.find((row: any) => row.model === model);
  assert.ok(found, "迁移后已有结果自动参与公开排行");
  assert.equal(found.accuracy.score, 100);
  assert.equal(summary.text.includes(secret), false);
});

test("全局排行榜每张照片等权：照片内账号等权，跨照片也等权而不是按尝试数加权", async () => {
  const owner = await account("weight-owner");
  const first = await account("weight-first");
  const second = await account("weight-second");
  const third = await account("weight-third");
  const model = "auto-weight-" + randomUUID().slice(0, 8);
  const secret = "权重城-" + randomUUID();
  const parts = [{ id: "weight-city", label: "城市", value: secret }];
  const answer = JSON.stringify({ parts });
  const candidate = {
    address: [{ label: "城市", value: secret }],
    confidence: 0.9,
  };

  const photoA = (
    await upload(owner.cookie, { answer, visible: "1" })
  ).data.id as string;
  const photoB = (
    await upload(owner.cookie, { answer, visible: "1" })
  ).data.id as string;
  saveRun({ id: photoA }, first.user, "ollama", model, [candidate], 1000);
  saveRun({ id: photoB }, second.user, "ollama", model, [candidate], 1000);
  saveRun({ id: photoB }, second.user, "ollama", model, [zero], 1000, 1);
  saveRun({ id: photoB }, third.user, "ollama", model, [zero], 1000);

  // photoA: 1 account × 100 = 100.
  // photoB: second = (100 + 0) / 2 = 50; third = 0; photo = (50 + 0) / 2 = 25.
  // Global = (100 + 25) / 2 = 62.5 (not 50 from attempt-weighted averaging).
  assert.equal(photoAutoScores(photoA)[0].value, 100);
  assert.equal(photoAutoScores(photoB)[0].value, 25);
  const summary = await api("rankings?view=summary");
  const found = summary.data.models.find((row: any) => row.model === model);
  assert.ok(found);
  assert.equal(found.accuracy.score, 62.5);
  assert.equal(found.accuracy.photos, 2);
  assert.equal(found.accuracy.attempts, 4);
  assert.equal(found.accuracy.count, 2);
});

test("/photos/:id/scores 只给本人运行分，owner 另得匿名聚合；/rankings/private 返回安全自动汇总", async () => {
  const owner = await account("detail-owner");
  const worker = await account("detail-worker");
  const stranger = await account("detail-stranger");
  const model = "auto-detail-" + randomUUID().slice(0, 8);
  const secret = "细节城-" + randomUUID();
  const parts = [{ id: "detail-city", label: "城市", value: secret }];
  const created = await upload(owner.cookie, {
    answer: JSON.stringify({ parts }),
    visible: "1",
  });
  const id = created.data.id as string;
  saveRun(
    { id },
    worker.user,
    "ollama",
    model,
    [{ address: [{ label: "城市", value: secret }], confidence: 0.9 }],
    900,
  );

  const own = await api("photos/" + id + "/scores", {
    cookie: worker.cookie,
  });
  assert.equal(own.status, 200, own.text);
  assert.equal(own.data.myScores.length, 1);
  assert.equal(own.data.myScores[0].value, 100);
  assert.equal(own.data.myRuns.length, 1);
  assert.equal(own.data.myRuns[0].score, 100);
  assert.equal(own.data.myRuns[0].attempt, 1);
  assert.equal(Object.hasOwn(own.data, "photoScores"), false);
  assert.equal(own.text.includes(secret), false);
  assert.equal(own.text.includes('"uid"'), false);

  const ownerView = await api("photos/" + id + "/scores", {
    cookie: owner.cookie,
  });
  assert.equal(ownerView.status, 200, ownerView.text);
  assert.equal(ownerView.data.photoScores.length, 1);
  assert.equal(ownerView.data.photoScores[0].value, 100);
  assert.equal(ownerView.data.myRuns.length, 0);

  const str = await api("photos/" + id + "/scores", {
    cookie: stranger.cookie,
  });
  assert.equal(str.status, 200, str.text);
  assert.deepEqual(str.data.myScores, []);
  assert.equal(Object.hasOwn(str.data, "photoScores"), false);
  assert.equal((await api("photos/" + id + "/scores")).status, 401);

  const priv = await api("rankings/private", { cookie: owner.cookie });
  assert.equal(priv.status, 200, priv.text);
  const row = priv.data.photos.find((photo: any) => photo.id === id);
  assert.ok(row);
  assert.equal(row.visible, true);
  assert.equal(row.hasAnswer, true);
  assert.equal(row.scores.length, 1);
  assert.equal(row.scores[0].value, 100);
  for (const old of ["vault", "results", "revision", "shared", "singleAccuracy"])
    assert.equal(Object.hasOwn(row, old), false);
  assert.equal(priv.text.includes(secret), false);

  assert.equal((await api("rankings/private")).status, 401);
  const other = await api("rankings/private", { cookie: stranger.cookie });
  assert.equal(other.status, 200);
  assert.equal(
    other.data.photos.some((photo: any) => photo.id === id),
    false,
  );
});
