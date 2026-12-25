import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import http from "node:http";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { app } from "../server/app.ts";
import { db, prepareCommunityDatabase, saveRun } from "../server/community.ts";
import Database from "better-sqlite3";
import {
  balancedScore,
  compareModels,
  day,
  legacyMinimumPhotos,
  minimumPublicPhotos,
  photoStatistics,
  rankModels,
  rankValue,
  summarize,
  type Identity,
  type Sample,
} from "../server/metrics.ts";
import { createPart } from "../src/address.ts";
import { activityDate, completionTime, durationText, percentage } from "../src/api.ts";
import {
  evaluatePhoto,
  scoreSnapshot,
  type PrivatePhoto,
} from "../src/proof.ts";
import { encryptLocation, parseRecovery } from "../src/vault.ts";
import { SERVER_ANSWER_PROOF } from "../server/answers.ts";

const a: Identity = { provider: "ollama", model: "map/vision:1" };
const b: Identity = { provider: "compatible", model: a.model };
const c: Identity = { provider: "openai", model: "vision-c" };
const guess = (city: string) => ({
  address: [{ label: "city", value: city }],
  confidence: 0.75,
  reasoning: "MODEL_EXPLANATION",
});

test("本地评分按照片与模型聚合；候选第一项是首选，不以最佳项替换", async () => {
  const { vault, key } = await encryptLocation([
    createPart("城市", "杭州"),
    createPart("区县", "私人答案"),
  ]);
  const photo: PrivatePhoto = {
    id: "photo-a",
    title: "a",
    created: 1,
    revision: "v1",
    visible: true,
    shared: false,
    outdated: false,
    vault,
    results: [
      { ...a, candidates: [guess("上海"), guess("杭州")], created: 1 },
      { ...a, candidates: [guess("杭州")], created: 3 },
      { ...b, candidates: [guess("杭州")], created: 2 },
    ],
  };
  const scores = await evaluatePhoto(photo, key);
  assert.deepEqual(
    scores.map((r) => [r.value, r.best, r.attempts, r.created]),
    [
      [25, 50, 2, 3],
      [50, 50, 1, 2],
    ],
  );
  assert.deepEqual(scoreSnapshot({ ...photo, scores }), {
    share: true,
    revision: "v1",
    scores: [
      { ...a, score: 25, best: 50, medianMs: null, timedScore: null, timedAttempts: 0 },
      { ...b, score: 50, best: 50, medianMs: null, timedScore: null, timedAttempts: 0 },
    ],
  });
  assert.doesNotMatch(
    JSON.stringify(scores),
    /杭州|私人答案|MODEL_EXPLANATION|vault|key|candidates/,
  );
  assert.throws(() => scoreSnapshot({ ...photo, scores, visible: false }));
  assert.throws(() => scoreSnapshot(photo));
  assert.throws(
    () => parseRecovery("BAD_PRIVATE_TEXT", photo.id),
    /无法读取恢复文件/,
  );
  await assert.rejects(evaluatePhoto(photo, "not-a-key"));
  await assert.rejects(encryptLocation([createPart("城市", "x".repeat(201))]));
});

test("本机显示、授权快照、并列与同图对比统一按十分位四舍五入", () => {
  const sample = { ...a, kind: "accuracy" as const, photo: "one", created: 1,
    value: 99.85, best: 99.85, timedValue: 99.85, medianMs: 2000, timedAttempts: 1, attempts: 1, people: 1 };
  const rows = [sample, {...sample, ...b, value: 99.9}];
  assert.equal(percentage(sample.value), "99.9%");
  assert.equal(rankValue("balanced", sample.value), 99.9);
  const snapshot = scoreSnapshot({id: "one", title: "", created: 1, visible: true,
    shared: false, outdated: false, revision: "v1", scores: [sample]}).scores[0];
  assert.deepEqual([snapshot.score, snapshot.best, snapshot.timedScore], [99.9, 99.9, 99.9]);
  assert.deepEqual(rankModels(summarize(rows, 1), "accuracy").map(r => r.rank), [1, 1]);
  assert.deepEqual(compareModels(rows, [a, b], "accuracy", 1).items.map(r => r.ties), [1, 1]);
});

test("多次调用按账号而非请求数等权，先取个人中位数，旧记录仅进入准确率", () => {
  const attempts = [
    { group: 1, score: 100, best: 100, durationMs: 100 },
    { group: 1, score: 0, best: 100, durationMs: 200 },
    { group: 1, score: 50, best: 100, durationMs: 9000 },
    { group: 2, score: 100, best: 100, durationMs: 1000 },
  ];
  const fair = photoStatistics(attempts);
  assert.deepEqual(fair, {value:75,best:100,attempts:4,people:2,timedValue:75,medianMs:600,timedPeople:2,timedAttempts:4});
  // Duplicating the entire first person's history must not give them any more weight.
  const same = photoStatistics([...attempts, ...attempts.slice(0,3)]);
  assert.deepEqual(same, {...fair,attempts:7,timedAttempts:7});
  const legacy = photoStatistics([...attempts, {group:3,score:0,best:0,durationMs:null}]);
  assert.deepEqual(legacy, {...fair,value:50,best:200/3,people:3,attempts:5});
  const zero = photoStatistics([{group:1,score:0,best:0,durationMs:500}]);
  const [summary] = summarize([{...a,photo:"one",created:3,kind:"accuracy", ...zero}],1);
  assert.equal(summary.balanced?.score,0);
});

test("完成时间精确到秒，日期按北京时间跨日；无历史耗时不显示为零", () => {
  const stamp = Date.parse("2026-12-21T16:00:03.454Z");
  assert.equal(completionTime(stamp), "2026/12/22 00:00:03");
  assert.equal(activityDate(stamp - 4000), "2026/12/21");
  assert.equal(durationText(null), "未计时");
  assert.equal(durationText(1123), "1.123 秒");
});

test("准确率按照片等权、同分并列；一张可见照片即可上榜", () => {
  const samples = (model: Identity, values: number[]): Sample[] =>
    values.map((value, i) => ({
      ...model,
      kind: "accuracy",
      value,
      best: 100,
      created: i,
      photo: "p" + i,
      attempts: i === 0 ? 10 : 1,
    }));
  const rows = [
    ...samples(a, [100, 50, 0, 100]),
    ...samples(b, [50, 50, 100]),
    ...samples(c, [25, 75]),
    ...samples({ ...c, model: "tied" }, [0, 100, 100]),
  ];
  const ranking = rankModels(summarize(rows), "accuracy");
  assert.deepEqual(
    ranking.map((r) => r.rank),
    [1, 1, 3, 4],
  );
  const stats = ranking[2].stats;
  assert.equal(stats.score, 62.5);
  assert.equal(stats.attempts, 13);
  assert.deepEqual(stats.distribution, [1, 0, 1, 0, 2]);
  assert.equal(stats.perfect, 2);
  assert.equal(stats.best, 100);
  const comparison = compareModels(rows, [a, b], "accuracy");
  assert.equal(comparison.common, 3);
  assert.deepEqual(
    comparison.items.map((r) => [r.provider, r.score, r.wins, r.ties]),
    [
      ["compatible", 200 / 3, 1, 1],
      ["ollama", 50, 1, 1],
    ],
  );
  assert.equal(compareModels(rows, [a, b, c], "accuracy").common, 2);
  // 自动计分没有三张照片的旧门槛：同图同模型的单张样本就能参与排行与对比。
  assert.equal(minimumPublicPhotos, 1);
  assert.equal(legacyMinimumPhotos, 3, "旧常量仅为旧调用方保留");
  const onePhoto = [
    { ...a, kind: "accuracy" as const, photo: "only", created: 1, value: 80, best: 80, attempts: 1 },
    { ...b, kind: "accuracy" as const, photo: "only", created: 1, value: 60, best: 60, attempts: 1 },
  ];
  assert.equal(rankModels(summarize(onePhoto), "accuracy").length, 2);
  assert.equal(compareModels(onePhoto, [a, b], "accuracy").common, 1);
  assert.throws(() => compareModels(rows, [a, a], "accuracy"));
  assert.throws(() => compareModels(rows, [a], "accuracy"));
});

test("推荐榜按账号等权而非原始票率；参与、推荐对比用各自的共同照片", () => {
  const vote = (
    model: Identity,
    photo: string,
    person: number,
    vote: 1 | -1,
  ): Sample => ({
    ...model,
    kind: "recommendation",
    photo,
    person,
    vote,
    created: 1,
  });
  const run = (model: Identity, photo: string, person: number): Sample => ({
    ...model,
    kind: "participation",
    photo,
    person,
    confidence: 0.7,
    created: 2,
  });
  const rows = [
    vote(a, "x", 1, 1),
    vote(a, "y", 1, 1),
    vote(a, "z", 1, 1),
    vote(a, "x", 2, -1),
    vote(b, "x", 1, 1),
    run(a, "x", 1),
    run(a, "x", 2),
    run(a, "y", 1),
    run(a, "z", 1),
    run(b, "x", 1),
    run(b, "y", 1),
  ];
  const summary = summarize(rows);
  assert.equal(summary[0].recommendation?.score, 50);
  assert.equal(summary[0].recommendation?.positive, 3);
  assert.equal(summary[0].participation?.score, 4);
  assert.equal(summary[0].participation?.people, 2);
  const participation = compareModels(rows, [a, b], "participation");
  assert.equal(participation.common, 2);
  assert.deepEqual(
    participation.items.map((r) => [r.score, r.wins, r.ties]),
    [
      [3, 1, 1],
      [2, 0, 1],
    ],
  );
  const recommendation = compareModels(rows, [a, b], "recommendation");
  assert.equal(recommendation.common, 1);
  assert.equal(recommendation.items[0].score, 100);
  assert.equal(recommendation.items[1].score, 50);
});

test("耗时按单图中位数等权；综合分只配对同图同模型已计时准确率", () => {
  const rows: Sample[] = [];
  for (let i = 0; i < 3; i++) {
    rows.push({
      ...a,
      kind: "speed",
      photo: "speed-photo-" + i,
      durationMs: 1000 + i * 1000,
      attempts: 2,
      created: i + 1,
    });
    rows.push({
      ...a,
      kind: "balanced",
      photo: "speed-photo-" + i,
      value: 80 - i * 10,
      medianMs: 1000 + i * 1000,
      attempts: 2,
      created: i + 1,
    });
  }
  const [summary] = summarize(rows);
  assert.equal(summary.speed?.photos, 3);
  assert.equal(summary.speed?.count, 6);
  assert.equal(summary.speed?.score, 2000);
  assert.equal(summary.balanced?.photos, 3);
  assert.equal(
    summary.balanced?.score,
    (balancedScore(80, 1000) + balancedScore(70, 2000) + balancedScore(60, 3000)) / 3,
  );
  const single=summarize(rows.slice(0,2))[0];
  assert.equal(single.speed?.score,1000);
  assert.equal(single.balanced?.score,balancedScore(80,1000));
  assert.equal(summarize(rows.slice(0,4))[0].speed?.photos,2);
  assert.equal(summarize(rows.slice(0,2))[0].balanced?.photos, 1, "一张可见照片即可上榜，不再要求三张");
});

test("旧库迁移保留原有投票与准确率，新模型可独立投票", () => {
  const old = new Database(":memory:");
  try {
    old.exec(`CREATE TABLE photos(id TEXT PRIMARY KEY); INSERT INTO photos VALUES('p');
      CREATE TABLE results(id INTEGER PRIMARY KEY,photo TEXT,uid INTEGER,provider TEXT,model TEXT,candidates TEXT,created INTEGER,UNIQUE(photo,uid,provider,model));
      INSERT INTO results VALUES(7,'p',1,'ollama','m','[]',500);
      CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1);
      CREATE TABLE model_votes(photo TEXT,uid INTEGER,provider TEXT,model TEXT,vote INTEGER,created INTEGER,PRIMARY KEY(photo,uid));
      INSERT INTO model_votes VALUES('p',1,'ollama','m',1,1);
      CREATE TABLE accuracy_samples(photo TEXT,owner INTEGER,provider TEXT,model TEXT,score REAL,created INTEGER,PRIMARY KEY(photo,provider,model));
      INSERT INTO accuracy_samples VALUES('p',1,'ollama','m',75,1);`);
    prepareCommunityDatabase(old);
    prepareCommunityDatabase(old);
    assert.deepEqual(old.prepare("SELECT id,attempt,prompt_version,duration_ms,thinking_choice FROM model_attempts").get(),
      {id:7,attempt:1,prompt_version:"geo-v1",duration_ms:null,thinking_choice:"auto"});
    assert.deepEqual(old.prepare("SELECT timed_people,needs_refresh FROM accuracy_samples").get(),{timed_people:0,needs_refresh:0});
    assert.deepEqual(old.prepare("SELECT accuracy_small,speed_small,single_speed_small FROM photos").get(),
      {accuracy_small:0,speed_small:0,single_speed_small:0});
    assert.equal(old.prepare("SELECT COUNT(*) FROM solo_timing").pluck().get(),0);
    old.exec("INSERT INTO model_votes VALUES('p',1,'ollama','n',-1,2)");
    assert.equal(
      old.prepare("SELECT count(*) FROM model_votes").pluck().get(),
      2,
    );
    assert.equal(
      old.prepare("SELECT accuracy_public FROM photos").pluck().get(),
      0,
    );
    assert.deepEqual(
      old.prepare("SELECT best,attempts FROM accuracy_samples").get(),
      { best: 75, attempts: 1 },
    );
  } finally {
    old.close();
  }
});

test("HTTP：自动计分随公开可见性即时上榜；重试、隐藏、恢复、删除与旧 proof 迁移", async (t) => {
  assert.ok(db.memory);
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  type Reply = { status: number; text: string; data: any; headers: Headers };
  async function call(
    path: string,
    opts: { cookie?: string; method?: string; json?: unknown; form?: FormData; consent?: string } = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = { "X-Detective": "web" };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.consent) headers["X-Photo-Consent"] = opts.consent;
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) body = opts.form;
    const response = await fetch(base + path, {
      method: opts.method ?? (body ? "POST" : "GET"),
      headers,
      body,
    });
    const text = await response.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch {}
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    return { status: response.status, text, data, headers: response.headers };
  }
  async function register(name: string) {
    const r = await call("register", { method: "POST", json: { name, password: "fixture-password" } });
    assert.equal(r.status, 200, r.text);
    return { id: Number(r.data.user.id), name, cookie: r.headers.get("set-cookie")!.split(";")[0] };
  }
  const owner = await register("自动计分-owner");
  const player = await register("自动计分-player");
  const timer = await register("自动计分-timer");
  const admin = await register("自动计分-admin");
  db.prepare("UPDATE users SET admin=1 WHERE id=?").run(admin.id);

  const fixture = await sharp({ create: { width: 300, height: 200, channels: 3, background: "teal" } }).jpeg().toBuffer();
  async function upload(cookie: string, fields: Record<string, string>) {
    const form = new FormData();
    form.set("title", "自动计分照片");
    form.set("visible", "0");
    form.set("image", new Blob([fixture], { type: "image/jpeg" }), "auto.jpg");
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    const r = await call("photos", { cookie, form, consent: "store" });
    assert.equal(r.status, 201, r.text);
    return r;
  }
  async function setVisible(id: string, visible: boolean) {
    const r = await call("photos/" + id + "/visibility", { cookie: owner.cookie, method: "POST", json: { visible }, consent: "publish" });
    assert.equal(r.status, 200, r.text);
    return r;
  }
  const board = async (query: string) => {
    const r = await call("rankings?" + query);
    assert.equal(r.status, 200, r.text);
    return r.data;
  };
  const rowOf = (items: any[], identity: Identity) => items.find((row) => row.provider === identity.provider && row.model === identity.model);

  const city = "机密城市-" + randomUUID();
  const district = "机密区县-" + randomUUID();
  const truth = { lat: 30.266772, lng: 120.140221 };
  const answer = {
    parts: [{ id: "p1", label: "城市", value: city }, { id: "p2", label: "区县", value: district }],
    gps: truth,
  };
  const exact = { address: [{ label: "city", value: city }, { label: "district", value: district }], gps: truth, confidence: 0.9 };
  const half = { address: [{ label: "city", value: city }], confidence: 0.8 };
  const zero = { address: [{ label: "city", value: "上海" }], confidence: 0.4 };

  const created = await upload(owner.cookie, { title: "自动计分-甲", answer: JSON.stringify(answer) });
  const id = created.data.id as string;
  assert.equal(created.data.mine, 1);
  assert.deepEqual(created.data.answer, answer);

  // 授权/登录边界
  assert.equal((await call("rankings/private")).status, 401);
  assert.equal((await call("photos/" + id + "/scores")).status, 401);
  // 旧的手动授权接口已经退役。
  for (const [path, body] of [
    ["photos/" + id + "/accuracy-sharing", { share: true }],
    ["photos/" + id + "/ranking-sharing", {}],
    ["photos/" + id + "/own-timing", { enabled: true }],
  ] as Array<[string, object]>) {
    assert.equal((await call(path, { cookie: owner.cookie, method: "PUT", json: body })).status, 404, path);
  }

  await setVisible(id, true);

  // 非 owner／管理员公开详情永远不含真相；owner 仍可读答案。
  const anonDetail = await call("photos/" + id);
  assert.equal(anonDetail.status, 200);
  assert.equal(Object.hasOwn(anonDetail.data, "answer"), false);
  assert.equal(anonDetail.text.includes(city), false);
  for (const cookie of [player.cookie, admin.cookie, timer.cookie]) {
    const v = await call("photos/" + id, { cookie });
    assert.equal(v.status, 200);
    assert.equal(Object.hasOwn(v.data, "answer"), false);
    assert.equal(v.text.includes(city), false);
  }
  assert.deepEqual((await call("photos/" + id, { cookie: owner.cookie })).data.answer, answer);
  assert.equal((await call("photos")).text.includes(city), false);
  // 非上传者（包括管理员）不能读取或通过迁移接口碰答案。
  assert.equal((await call("photos/" + id + "/answer", { cookie: player.cookie, method: "POST", json: answer })).status, 404);
  assert.equal((await call("photos/" + id + "/answer", { cookie: admin.cookie, method: "POST", json: answer })).status, 404);

  // 公开且尚无成功记录：不上榜。
  assert.deepEqual((await board("metric=accuracy")).items, []);

  const playerUser = { id: player.id, name: player.name, admin: 0 };
  const timerUser = { id: timer.id, name: timer.name, admin: 0 };

  let saved = saveRun({ id }, playerUser as any, a.provider, a.model, [exact], 1500, 0);
  assert.equal(saved.recorded, true);
  assert.equal(saved.attempts, 1);
  let accuracy = await board("metric=accuracy");
  let row = rowOf(accuracy.items, a);
  assert.equal(row.score, 100);
  assert.equal(row.best, 100);
  assert.equal(row.attempts, 1);
  assert.equal(row.photos, 1);
  assert.equal(row.rank, 1);
  assert.equal(accuracy.items.length, 1);
  assert.equal(JSON.stringify(accuracy).includes(city), false);

  assert.equal(rowOf((await board("metric=speed")).items, a).score, 1500);
  assert.equal(rowOf((await board("metric=balanced")).items, a).score, balancedScore(100, 1500));
  assert.equal((await board("view=summary")).models.length, 1);

  let scores = await call("photos/" + id + "/scores", { cookie: player.cookie });
  assert.equal(scores.status, 200);
  assert.deepEqual(Object.keys(scores.data).sort(), ["myRuns", "myScores"]);
  assert.equal(scores.data.myScores[0].value, 100);
  assert.deepEqual(scores.data.myRuns, [{ provider: a.provider, model: a.model, attempt: 1, score: 100, best: 100, durationMs: 1500, thinkingSetting: "default", thinkingChoice: "auto" }]);
  const ownScores = await call("photos/" + id + "/scores", { cookie: owner.cookie });
  assert.equal(ownScores.data.photoScores[0].value, 100);
  assert.equal(Object.hasOwn((await call("photos/" + id + "/scores", { cookie: timer.cookie })).data, "photoScores"), false);
  assert.deepEqual((await call("photos/" + id + "/scores", { cookie: timer.cookie })).data.myScores, []);

  let privateList = await call("rankings/private", { cookie: owner.cookie });
  assert.equal(privateList.status, 200);
  assert.equal(privateList.data.more, false);
  assert.equal(privateList.data.photos.length, 1);
  const privatePhoto = privateList.data.photos[0];
  assert.deepEqual(Object.keys(privatePhoto).sort(), ["created", "hasAnswer", "id", "scores", "title", "visible"]);
  assert.equal(privatePhoto.id, id);
  assert.equal(privatePhoto.hasAnswer, true);
  assert.equal(privatePhoto.visible, true);
  assert.equal(privatePhoto.scores[0].value, 100);
  assert.deepEqual((await call("rankings/private", { cookie: player.cookie })).data.photos, []);

  // 重试：同一账号第二次成功记录立即取代旧分，不保留旧快照。
  saved = saveRun({ id }, playerUser as any, a.provider, a.model, [zero], 2500, 1);
  assert.equal(saved.recorded, true);
  assert.equal(saved.attempts, 2);
  accuracy = await board("metric=accuracy");
  row = rowOf(accuracy.items, a);
  assert.equal(row.score, 50, "重试后立刻按全部成功记录重算，不是上次的 100");
  assert.equal(row.best, 50);
  assert.equal(row.attempts, 2);
  scores = await call("photos/" + id + "/scores", { cookie: player.cookie });
  assert.deepEqual(
    [scores.data.myScores[0].value, scores.data.myScores[0].best, scores.data.myScores[0].attempts,
     scores.data.myScores[0].timedValue, scores.data.myScores[0].medianMs, scores.data.myScores[0].timedAttempts,
     scores.data.myScores[0].timedPeople],
    [50, 50, 2, 50, 2000, 2, 1],
  );
  assert.deepEqual(scores.data.myRuns.map((run: any) => [run.attempt, run.score, run.best, run.durationMs]), [[1, 100, 100, 1500], [2, 0, 0, 2500]]);

  // 第二个账号参与：账号等权，照片级聚合 75。
  saved = saveRun({ id }, timerUser as any, a.provider, a.model, [exact], 500, 0);
  assert.equal(saved.recorded, true);
  accuracy = await board("metric=accuracy");
  row = rowOf(accuracy.items, a);
  assert.equal(row.score, 75);
  assert.equal(row.best, 75);
  assert.equal(row.attempts, 3);
  const allScores = (await call("photos/" + id + "/scores", { cookie: owner.cookie })).data.photoScores.find((s: any) => s.provider === a.provider && s.model === a.model);
  assert.deepEqual([allScores.value, allScores.best, allScores.attempts, allScores.people, allScores.timedValue, allScores.medianMs, allScores.timedAttempts, allScores.timedPeople], [75, 75, 3, 2, 75, 1250, 3, 2]);

  // 第二个模型加入：同图对比和速度/综合榜自动生效。
  saved = saveRun({ id }, playerUser as any, b.provider, b.model, [half], 800, 0);
  assert.equal(saved.recorded, true);
  accuracy = await board("metric=accuracy");
  assert.deepEqual(accuracy.items.map((r: any) => [r.provider, r.model, r.score]), [[a.provider, a.model, 75], [b.provider, b.model, 50]]);
  const speedBoard = await board("metric=speed");
  assert.equal(rowOf(speedBoard.items, a).score, 1250);
  assert.equal(rowOf(speedBoard.items, b).score, 800);
  const balancedBoard = await board("metric=balanced");
  assert.equal(rowOf(balancedBoard.items, a).score, balancedScore(75, 1250));
  assert.equal(rowOf(balancedBoard.items, b).score, balancedScore(50, 800));
  const compare = await call("rankings/compare", { method: "POST", json: { metric: "accuracy", models: [a, b] } });
  assert.equal(compare.status, 200, compare.text);
  assert.equal(compare.data.common, 1);
  assert.deepEqual(compare.data.items.map((r: any) => [r.provider, r.score, r.wins, r.ties]), [[a.provider, 75, 1, 0], [b.provider, 50, 0, 0]]);
  assert.equal((await board("metric=accuracy&period=7")).items.length, 2);
  assert.equal((await board("metric=accuracy&period=30")).items.length, 2);

  // hidden：整张照片立刻从所有公开榜消失，非 owner 的分数接口 404；owner 仍可看自己的照片成绩。
  await setVisible(id, false);
  assert.deepEqual((await board("metric=accuracy")).items, []);
  assert.deepEqual((await board("view=summary")).models, []);
  assert.equal((await call("photos/" + id + "/scores", { cookie: player.cookie })).status, 404);
  assert.equal((await call("photos/" + id + "/scores", { cookie: owner.cookie })).status, 200);

  // unhide：无需重交，成绩原样恢复。
  await setVisible(id, true);
  accuracy = await board("metric=accuracy");
  assert.equal(rowOf(accuracy.items, a).score, 75);
  assert.equal(accuracy.items.length, 2);

  // 删除：级联清掉 attempts/answer，所有榜与分数接口立刻消失。
  assert.equal((await call("photos/" + id, { cookie: admin.cookie, method: "DELETE" })).status, 200);
  assert.deepEqual((await board("metric=accuracy")).items, []);
  assert.deepEqual((await board("view=summary")).models, []);
  assert.equal((await call("photos/" + id + "/scores", { cookie: owner.cookie })).status, 404);
  assert.equal((await call("rankings/private", { cookie: owner.cookie })).data.photos.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM photo_answers WHERE photo=?").pluck().get(id), 0);

  // 旧 v1 proof：迁移前不参与自动计分（即使有历史 results），owner 迁移后历史自动重算。
  const legacyCity = "旧城-" + randomUUID();
  const legacyDistrict = "旧区-" + randomUUID();
  const legacyGps = { lat: 29.87, lng: 121.55 };
  const legacyParts = [{ id: "l1", label: "城市", value: legacyCity }, { id: "l2", label: "区县", value: legacyDistrict }];
  const encrypted = await encryptLocation(legacyParts, legacyGps);
  const legacyProof = JSON.stringify(encrypted.vault);
  const legacyCreated = await upload(owner.cookie, { title: "旧 proof 照片", proof: legacyProof });
  const legacyId = legacyCreated.data.id as string;
  await setVisible(legacyId, true);
  assert.deepEqual((await call("photos/" + legacyId, { cookie: owner.cookie })).data.vault, encrypted.vault);
  assert.equal(Object.hasOwn((await call("photos/" + legacyId, { cookie: owner.cookie })).data, "answer"), false);
  saveRun({ id: legacyId }, playerUser as any, c.provider, c.model,
    [{ address: [{ label: "city", value: legacyCity }, { label: "district", value: legacyDistrict }], gps: legacyGps, confidence: 0.9 }], 700, 0);
  // 旧的 accuracy_samples 快照数据不再影响任何榜单（dormant）。
  db.prepare("INSERT INTO accuracy_samples(photo,owner,provider,model,score,created) VALUES(?,?,?,?,?,?)")
    .run(legacyId, owner.id, c.provider, c.model, 1, Date.now());
  assert.equal(rowOf((await board("metric=accuracy")).items, c), undefined, "未迁移的旧 proof 不能自动计分");

  const migrated = await call("photos/" + legacyId + "/answer", {
    cookie: owner.cookie, method: "POST", json: { parts: legacyParts, gps: legacyGps },
  });
  assert.equal(migrated.status, 200, migrated.text);
  accuracy = await board("metric=accuracy");
  row = rowOf(accuracy.items, c);
  assert.equal(row.score, 100);
  assert.equal(row.photos, 1);
  assert.equal(row.attempts, 1);
  const legacyScores = await call("photos/" + legacyId + "/scores", { cookie: player.cookie });
  assert.equal(legacyScores.status, 200);
  assert.equal(legacyScores.data.myScores[0].value, 100);
  assert.equal(legacyScores.data.myRuns[0].attempt, 1);
  assert.equal(db.prepare("SELECT proof FROM photos WHERE id=?").pluck().get(legacyId), SERVER_ANSWER_PROOF);
});

test("排行榜合并同模型不同渠道与同中转模型名，但保持版本差异与详情页记录隔离", async (t) => {
  assert.ok(db.memory);
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  async function call(
    path: string,
    opts: { cookie?: string; method?: string; json?: unknown; form?: FormData; consent?: string } = {},
  ) {
    const headers: Record<string, string> = { "X-Detective": "web" };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.consent) headers["X-Photo-Consent"] = opts.consent;
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) body = opts.form;
    const response = await fetch(base + path, {
      method: opts.method ?? (body ? "POST" : "GET"),
      headers,
      body,
    });
    const text = await response.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch {}
    return { status: response.status, text, data, headers: response.headers };
  }
  async function register(name: string) {
    const r = await call("register", { method: "POST", json: { name, password: "fixture-password" } });
    assert.equal(r.status, 200, r.text);
    return { id: Number(r.data.user.id), name, cookie: r.headers.get("set-cookie")!.split(";")[0] };
  }
  const owner = await register("合并榜单-owner");
  const playerA = await register("合并榜单-playerA");
  const playerB = await register("合并榜单-playerB");
  const fixture = await sharp({ create: { width: 120, height: 90, channels: 3, background: "#335544" } }).jpeg().toBuffer();

  const city = "杭州";
  const district = "西湖区";
  const answer = {
    parts: [
      { id: "p1", label: "城市", value: city },
      { id: "p2", label: "区县", value: district },
    ],
  };
  const uploadPublic = async (title: string) => {
    const form = new FormData();
    form.set("title", title);
    form.set("visible", "1");
    form.set("image", new Blob([fixture], { type: "image/jpeg" }), "merge.jpg");
    form.set("answer", JSON.stringify(answer));
    const r = await call("photos", { cookie: owner.cookie, form, consent: "store" });
    assert.equal(r.status, 201, r.text);
    return r.data.id as string;
  };
  const p1 = await uploadPublic("合并图一");
  const p2 = await uploadPublic("合并图二");

  const full = { address: [{ label: "city", value: city }, { label: "district", value: district }], confidence: 0.9 };
  const miss = { address: [{ label: "city", value: "上海" }], confidence: 0.5 };
  const userA = { id: playerA.id, name: playerA.name, admin: 0 } as any;
  const userB = { id: playerB.id, name: playerB.name, admin: 0 } as any;

  // Same Magpie base model across 3 channel prefixes:
  // On p1: playerA runs auto/ (100%) and workbuddy/ (0%) => playerA mean 50% (NOT 2 votes / 2 participations!).
  //        playerB runs workbuddy-ai/ (100%) => playerB mean 100%.
  //        p1 equal-weight photo mean = (50 + 100) / 2 = 75%!
  // On p2: playerA runs workbuddy/ (0%) => p2 photo mean = 0%.
  // Across p1 & p2 (equal weight per photo): (75 + 0) / 2 = 37.5%!
  saveRun({ id: p1 }, userA, "magpie", "auto/deepseek-v4.1-flash", [full], 1000, 0);
  saveRun({ id: p1 }, userA, "magpie", "workbuddy/deepseek-v4.1-flash", [miss], 3000, 0);
  saveRun({ id: p1 }, userB, "magpie", "workbuddy-ai/deepseek-v4.1-flash", [full], 2000, 0);
  saveRun({ id: p2 }, userA, "magpie", "workbuddy/deepseek-v4.1-flash", [miss], 4000, 0);

  // Distinct base model and single-route model stay separate.
  saveRun({ id: p1 }, userA, "magpie", "qwenwork/deepseek-flash", [full], 1500, 0);

  // Two distinct compatible relay stored IDs with the same model name merge on rankings without leaking relayv1/hashes.
  const relayA = "relayv1:gpt-6.3-astra--m1111222233334444--relay-aaaa000011112222";
  const relayB = "relayv1:gpt-6.3-astra--m1111222233334444--relay-bbbb333344445555";
  saveRun({ id: p1 }, userA, "compatible", relayA, [full], 900, 0);
  saveRun({ id: p1 }, userA, "compatible", relayB, [miss], 1100, 0);
  // Distinct model version stays separate.
  saveRun({ id: p1 }, userA, "compatible", "gpt-6-astra", [miss], 1200, 0);

  // Votes on merged Magpie channels still stay separate in DB, merged in recommendation board.
  assert.equal((await call(`photos/${p1}/vote`, { cookie: playerA.cookie, method: "POST", json: { provider: "magpie", model: "auto/deepseek-v4.1-flash", vote: 1 } })).status, 200);
  assert.equal((await call(`photos/${p1}/vote`, { cookie: playerA.cookie, method: "POST", json: { provider: "magpie", model: "workbuddy/deepseek-v4.1-flash", vote: -1 } })).status, 200);

  const acc = await call("rankings?metric=accuracy");
  assert.equal(acc.status, 200);
  const magpieRows = acc.data.items.filter((row: any) => row.provider === "magpie");
  assert.equal(magpieRows.length, 2, JSON.stringify(magpieRows));
  const mergedDeepseek = magpieRows.find((row: any) => row.model === "deepseek-v4.1-flash");
  assert.ok(mergedDeepseek);
  assert.equal(mergedDeepseek.score, 37.5);
  assert.equal(mergedDeepseek.photos, 2);
  assert.equal(mergedDeepseek.attempts, 4);
  assert.equal(mergedDeepseek.mergedCount, 3);
  assert.deepEqual(mergedDeepseek.variants, [
    "auto/deepseek-v4.1-flash",
    "workbuddy-ai/deepseek-v4.1-flash",
    "workbuddy/deepseek-v4.1-flash",
  ]);
  assert.ok(magpieRows.some((row: any) => row.model === "qwenwork/deepseek-flash"), "single-route model keeps its original ID");

  const compatRows = acc.data.items.filter((row: any) => row.provider === "compatible");
  assert.equal(compatRows.length, 2, JSON.stringify(compatRows));
  const mergedAstra = compatRows.find((row: any) => row.model === "gpt-6.3-astra");
  assert.ok(mergedAstra);
  assert.equal(mergedAstra.score, 50);
  assert.equal(mergedAstra.mergedCount, 2);
  assert.equal(mergedAstra.variants, undefined, "compatible relays must never expose stored variants");
  assert.ok(!acc.text.includes("relayv1:"), "rankings response must not expose relayv1");
  assert.ok(!acc.text.includes("aaaa000011112222"), "rankings response must not expose relay fingerprint");
  assert.ok(compatRows.some((row: any) => row.model === "gpt-6-astra"), "distinct model version stays separate");

  // Participation counts playerA ONCE on p1 for deepseek-v4.1-flash (total 3 = p1:A, p1:B, p2:A).
  const part = await call("rankings?metric=participation");
  const partDeepseek = part.data.items.find((row: any) => row.provider === "magpie" && row.model === "deepseek-v4.1-flash");
  assert.equal(partDeepseek.score, 3);
  assert.equal(partDeepseek.people, 2);

  // Recommendation merges playerA's +1 and -1 votes => 50%.
  const rec = await call("rankings?metric=recommendation");
  const recDeepseek = rec.data.items.find((row: any) => row.provider === "magpie" && row.model === "deepseek-v4.1-flash");
  assert.equal(recDeepseek.score, 50);
  assert.equal(recDeepseek.count, 2);

  // Summary, detail, and compare all operate on merged canonical models.
  const summary = await call("rankings?view=summary");
  assert.equal(summary.data.models.filter((r: any) => r.provider === "magpie").length, 2);
  const detail = await call("models/magpie/deepseek-v4.1-flash");
  assert.equal(detail.status, 200);
  assert.equal(detail.data.accuracy.score, 37.5);
  assert.equal(detail.data.mergedCount, 3);

  const dupCompare = await call("rankings/compare", {
    method: "POST",
    json: {
      metric: "accuracy",
      models: [
        { provider: "magpie", model: "auto/deepseek-v4.1-flash" },
        { provider: "magpie", model: "workbuddy/deepseek-v4.1-flash" },
      ],
    },
  });
  assert.equal(dupCompare.status, 400);

  const validCompare = await call("rankings/compare", {
    method: "POST",
    json: {
      metric: "accuracy",
      models: [
        { provider: "magpie", model: "deepseek-v4.1-flash" },
        { provider: "magpie", model: "qwenwork/deepseek-flash" },
      ],
    },
  });
  assert.equal(validCompare.status, 200);
  assert.equal(validCompare.data.common, 1);

  // Owner private rankings also merge per photo at attempt level.
  const priv = await call("rankings/private", { cookie: owner.cookie });
  assert.equal(priv.status, 200);
  const p1Scores = priv.data.photos.find((p: any) => p.id === p1).scores;
  const p1Deepseek = p1Scores.find((s: any) => s.provider === "magpie" && s.model === "deepseek-v4.1-flash");
  assert.equal(p1Deepseek.value, 75);
  assert.equal(p1Deepseek.mergedCount, 3);
  assert.ok(!priv.text.includes("relayv1:"));

  // Challenge page detail & per-photo scores STILL keep raw route/relay identities isolated!
  const challengeScores = await call(`photos/${p1}/scores`, { cookie: playerA.cookie });
  assert.equal(challengeScores.status, 200);
  assert.equal(
    challengeScores.data.myScores.filter((s: any) => s.provider === "magpie" && s.model.includes("deepseek-v4.1-flash")).length,
    2,
    "challenge page myScores must stay isolated per route",
  );
  assert.equal(
    challengeScores.data.myScores.filter((s: any) => s.provider === "compatible").length,
    3,
    "challenge page myScores must stay isolated per relay and model version",
  );
});
