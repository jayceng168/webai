import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import express from "express";

import {
  MAX_TEST_RUNS,
  MAX_TEST_RUNS_PER_SESSION,
  TEST_RUN_TTL_MS,
  isTrackedTestRun,
  resetTestRunsForTests,
  runController,
  sweepTestRuns,
  testRuns,
  trackTestRun,
} from "../server/testRuns.ts";
import { MODEL_INFERENCE_TIMEOUT_MS } from "../server/timeouts.ts";

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeout = 2000,
): Promise<T> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await probe();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw new Error("timed out waiting for condition");
}

const candidate = {
  address: [
    { label: "国家", value: "中国" },
    { label: "城市", value: "杭州" },
  ],
  gps: { lat: 30.25, lng: 120.1 },
  confidence: 0.8,
  reasoning: "沿海城市",
};

function analyzeBody() {
  return {
    provider: "test-provider",
    model: "test-model",
    candidates: [candidate],
    promptVersion: "geo-v1",
    durationMs: 1234,
    thinkingSetting: "xhigh",
    created: 1700000000000,
    recorded: false,
    secret: "SHOULD_NOT_STORE",
    apiKey: "sk-SHOULD-NOT-STORE",
    relayUrl: "https://relay.example.com/v1/secret",
  };
}

type Harness = {
  app: express.Express;
  counts: Record<string, number>;
  controllers: AbortController[];
  lastTracked: boolean;
  analyzeGate?: Deferred;
  analyzeStarted?: Deferred;
  analyzeStatus: number;
  analyzeBody: unknown;
};

function createHarness(): Harness {
  const h: Harness = {
    app: express(),
    counts: {},
    controllers: [],
    lastTracked: false,
    analyzeStatus: 200,
    analyzeBody: analyzeBody(),
  };
  const bump = (key: string) => {
    h.counts[key] = (h.counts[key] ?? 0) + 1;
  };

  h.app.use(express.json());
  // Stand-in for the real accounts middleware: signedIn sets res.locals.user.
  h.app.use((req, res, next) => {
    const who = req.get("x-test-user");
    if (who) res.locals.user = { id: Number(who), name: `u${who}`, admin: 0 };
    next();
  });
  h.app.use("/api", testRuns);

  const signedIn: express.RequestHandler = (req, res, next) => {
    if (!res.locals.user) {
      res.status(401).json({ error: "请先登录账号。" });
      return;
    }
    next();
  };

  h.app.post("/api/analyze", signedIn, trackTestRun, async (req, res) => {
    bump("analyze");
    h.lastTracked = isTrackedTestRun(res);
    const controller = runController(res);
    h.controllers.push(controller);
    h.analyzeStarted?.resolve();
    if (h.analyzeGate) await h.analyzeGate.promise;
    if (controller.signal.aborted) return;
    res.status(h.analyzeStatus).json(h.analyzeBody);
  });

  h.app.post(
    "/api/photos/:id/analyze",
    signedIn,
    trackTestRun,
    (req, res) => {
      bump("photo");
      res.json({
        provider: "p",
        model: "m",
        photoId: req.params.id,
        recorded: false,
        attempts: 1,
        candidates: [candidate],
        promptVersion: "geo-v1",
        durationMs: 99,
        thinkingSetting: "default",
        created: 1,
        answer: "SECRET_ANSWER",
      });
    },
  );

  h.app.post("/api/models/catalog", signedIn, trackTestRun, (req, res) => {
    bump("catalog");
    res.json({ models: [{ name: "a" }, { name: "b" }, { name: "c" }] });
  });

  h.app.post("/api/models/check", signedIn, trackTestRun, (req, res) => {
    bump("check");
    res.json({ ok: true, model: "m", evidence: { fingerprint: "fp" } });
  });

  h.app.post("/api/models/detect", signedIn, trackTestRun, (req, res) => {
    bump("detect");
    res.json({
      results: [
        { protocol: "chat", ok: true, durationMs: 12 },
        { protocol: "responses", ok: false, durationMs: 30, error: "该协议不可用。" },
      ],
      recommended: "chat",
      secret: "SHOULD_NOT_STORE",
    });
  });

  return h;
}

let harness: Harness;
let server: Server;
let baseUrl: string;

beforeEach(async () => {
  resetTestRunsForTests();
  harness = createHarness();
  server = harness.app.listen(0);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections?.();
  await closed;
  resetTestRunsForTests();
});

function headers(user = 1, token = TOKEN_A): Record<string, string> {
  return {
    "x-test-user": String(user),
    cookie: `detective=${token}`,
  };
}

async function post(
  path: string,
  runId: string | undefined,
  opts: { user?: number; token?: string | null } = {},
) {
  const h: Record<string, string> = {
    "content-type": "application/json",
    ...headers(opts.user ?? 1, opts.token ?? TOKEN_A),
  };
  if (runId !== undefined) h["x-test-run"] = runId;
  return fetch(`${baseUrl}${path}`, { method: "POST", headers: h, body: "{}" });
}

async function view(id: string, user = 1, token = TOKEN_A) {
  const res = await fetch(`${baseUrl}/api/test-runs/${id}`, {
    headers: headers(user, token),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test("X-Test-Run /api/analyze 成功：白名单摘要可查，重复同号 409 不重发", async () => {
  const id = randomUUID();
  const first = await post("/api/analyze", id);
  assert.equal(first.status, 200);
  const reply = (await first.json()) as Record<string, any>;
  assert.equal(reply.secret, "SHOULD_NOT_STORE"); // the real reply is untouched
  assert.equal(harness.counts.analyze, 1);
  assert.equal(harness.lastTracked, true);

  const got = await view(id);
  assert.equal(got.status, 200);
  assert.equal(got.body.state, "succeeded");
  assert.equal(typeof got.body.started, "number");
  assert.equal(typeof got.body.finished, "number");
  assert.ok(got.body.finished >= got.body.started);
  assert.deepEqual(got.body.result, {
    provider: "test-provider",
    model: "test-model",
    promptVersion: "geo-v1",
    thinkingSetting: "xhigh",
    durationMs: 1234,
    created: 1700000000000,
    recorded: false,
    candidateCount: 1,
  });
  const storedJson = JSON.stringify(got.body);
  for (const forbidden of [
    "SHOULD_NOT_STORE",
    "sk-",
    "relay.example.com",
    "中国",
    "杭州",
    "30.25",
    "120.1",
    "沿海城市",
    "candidates",
  ]) {
    assert.equal(storedJson.includes(forbidden), false, `test run must not store ${forbidden}`);
  }
  assert.equal(storedJson.includes('"address"'), false);
  assert.equal(storedJson.includes('"gps"'), false);

  const again = await post("/api/analyze", id);
  assert.equal(again.status, 409);
  const dup = (await again.json()) as Record<string, any>;
  assert.equal(dup.state, "succeeded");
  assert.equal(harness.counts.analyze, 1); // never dispatched upstream twice
});

test("tracked 请求：客户端断线后不 abort，继续跑完并可查询", async () => {
  const id = randomUUID();
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();

  const client = new AbortController();
  const pending = fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { ...headers(), "x-test-run": id, "content-type": "application/json" },
    body: "{}",
    signal: client.signal,
  }).catch((error) => error);

  await harness.analyzeStarted.promise;
  client.abort();
  await pending;
  await delay(30);

  assert.equal(harness.controllers[0].signal.aborted, false);
  const whileRunning = await view(id);
  assert.equal(whileRunning.status, 200);
  assert.equal(whileRunning.body.state, "running");
  assert.equal("result" in whileRunning.body, false);
  assert.equal("finished" in whileRunning.body, false);

  harness.analyzeGate.resolve();
  const done = await waitFor(async () => {
    const v = await view(id);
    return v.body.state === "succeeded" ? v : undefined;
  });
  assert.equal(done.body.result.candidateCount, 1);
  assert.equal("candidates" in done.body.result, false);
  assert.equal(done.body.result.durationMs, 1234);
});

test("tracked 请求 running 时重复同号 409，且不触发第二次处理", async () => {
  const id = randomUUID();
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();

  const pending = fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { ...headers(), "x-test-run": id, "content-type": "application/json" },
    body: "{}",
  });
  await harness.analyzeStarted.promise;
  assert.equal(harness.counts.analyze, 1);

  const dup = await post("/api/analyze", id);
  assert.equal(dup.status, 409);
  assert.equal(((await dup.json()) as any).state, "running");
  assert.equal(harness.counts.analyze, 1);

  harness.analyzeGate.resolve();
  assert.equal((await pending).status, 200);
  await waitFor(async () => {
    const v = await view(id);
    return v.body.state === "succeeded" ? v : undefined;
  });
});

test("无 X-Test-Run：旧行为不变，断连仍立即 abort 且不建记录", async () => {
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();
  const client = new AbortController();
  const pending = fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: "{}",
    signal: client.signal,
  }).catch((error) => error);

  await harness.analyzeStarted.promise;
  assert.equal(harness.lastTracked, false);
  client.abort();
  await pending;
  await waitFor(async () =>
    harness.controllers[0].signal.aborted ? true : undefined,
  );
  assert.equal(harness.controllers[0].signal.aborted, true);

  harness.analyzeGate.resolve();
  await delay(20);
  const unknown = await view(randomUUID());
  assert.equal(unknown.status, 404);

  // A normal legacy (no header) call is still just a normal 200 response.
  harness.analyzeGate = undefined;
  const ok = await post("/api/analyze", undefined);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), analyzeBody());
  assert.equal(harness.counts.analyze, 2);
});

test("显式取消：POST cancel 立即 abort、幂等；DELETE 清除幂等", async () => {
  const id = randomUUID();
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();

  const pending = fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { ...headers(), "x-test-run": id, "content-type": "application/json" },
    body: "{}",
  }).catch((error) => error);
  await harness.analyzeStarted.promise;

  const cancel1 = await fetch(`${baseUrl}/api/test-runs/${id}/cancel`, {
    method: "POST",
    headers: headers(),
  });
  assert.equal(cancel1.status, 200);
  const c1 = (await cancel1.json()) as Record<string, any>;
  assert.equal(c1.state, "cancelled");
  assert.equal(typeof c1.finished, "number");
  assert.equal(harness.controllers[0].signal.aborted, true);
  // The original POST still waiting gets a definite answer instead of hanging.
  const cancelledResponse = await pending;
  assert.equal((cancelledResponse as Response).status, 499);
  assert.deepEqual(await (cancelledResponse as Response).json(), {
    error: "测试任务已取消。",
  });

  const cancel2 = await fetch(`${baseUrl}/api/test-runs/${id}/cancel`, {
    method: "POST",
    headers: headers(),
  });
  assert.equal(cancel2.status, 200);
  const c2 = (await cancel2.json()) as Record<string, any>;
  assert.deepEqual(c2, c1); // idempotent: same terminal view

  harness.analyzeGate.resolve();
  await delay(20);
  const after = await view(id);
  assert.equal(after.body.state, "cancelled");
  assert.equal("result" in after.body, false);

  const del1 = await fetch(`${baseUrl}/api/test-runs/${id}`, {
    method: "DELETE",
    headers: headers(),
  });
  assert.equal(del1.status, 200);
  assert.deepEqual(await del1.json(), { ok: true });
  assert.equal((await view(id)).status, 404);

  const del2 = await fetch(`${baseUrl}/api/test-runs/${id}`, {
    method: "DELETE",
    headers: headers(),
  });
  assert.equal(del2.status, 200);
  assert.deepEqual(await del2.json(), { ok: true });
  assert.equal(
    (await fetch(`${baseUrl}/api/test-runs/${id}/cancel`, { method: "POST", headers: headers() })).status,
    404,
  );
});

test("TTL 70min：覆盖 60min 推理；未到期仍可查，到期/清扫后 404；跑着的到期也会 abort", async () => {
  assert.equal(TEST_RUN_TTL_MS, 70 * 60 * 1000);
  assert.equal(TEST_RUN_TTL_MS, MODEL_INFERENCE_TIMEOUT_MS + 10 * 60 * 1000);
  assert.ok(TEST_RUN_TTL_MS > MODEL_INFERENCE_TIMEOUT_MS);

  const id = randomUUID();
  assert.equal((await post("/api/models/check", id)).status, 200);
  const got = await view(id);
  assert.equal(got.body.state, "succeeded");

  sweepTestRuns(got.body.started + TEST_RUN_TTL_MS - 1);
  assert.equal((await view(id)).status, 200);
  sweepTestRuns(got.body.started + TEST_RUN_TTL_MS);
  assert.equal((await view(id)).status, 404);

  // A running record is aborted when its TTL elapses.
  const liveId = randomUUID();
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();
  const pending = fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { ...headers(), "x-test-run": liveId, "content-type": "application/json" },
    body: "{}",
  }).catch((error) => error);
  await harness.analyzeStarted.promise;
  const live = await view(liveId);
  assert.equal(live.body.state, "running");
  sweepTestRuns(live.body.started + TEST_RUN_TTL_MS);
  assert.equal(harness.controllers[0].signal.aborted, true);
  assert.equal((await view(liveId)).status, 404);
  harness.analyzeGate.resolve();
  await pending;
});

test("归属隔离：401/400/404，同用户换登录会话也看不到，越权删不影响", async () => {
  const id = randomUUID();
  assert.equal((await post("/api/models/check", id)).status, 200);

  const anon = await fetch(`${baseUrl}/api/test-runs/${id}`);
  assert.equal(anon.status, 401);
  assert.deepEqual(await anon.json(), { error: "请先登录账号。" });

  const bad = await fetch(`${baseUrl}/api/test-runs/not-a-uuid`, {
    headers: headers(),
  });
  assert.equal(bad.status, 400);

  assert.equal((await view(randomUUID())).status, 404);
  assert.equal((await view(id, 1, TOKEN_B)).status, 404); // another login session
  assert.equal((await view(id, 2, TOKEN_A)).status, 404); // another user

  const cancel = await fetch(`${baseUrl}/api/test-runs/${id}/cancel`, {
    method: "POST",
    headers: headers(2, TOKEN_A),
  });
  assert.equal(cancel.status, 404);
  assert.equal((await view(id)).body.state, "succeeded"); // untouched

  const strangerDelete = await fetch(`${baseUrl}/api/test-runs/${id}`, {
    method: "DELETE",
    headers: headers(2, TOKEN_A),
  });
  assert.equal(strangerDelete.status, 200); // same generic ok, no existence leak
  assert.equal((await view(id)).status, 200); // owner's record survives

  const anonCancel = await fetch(`${baseUrl}/api/test-runs/${id}/cancel`, {
    method: "POST",
  });
  assert.equal(anonCancel.status, 401);
  const anonDelete = await fetch(`${baseUrl}/api/test-runs/${id}`, {
    method: "DELETE",
  });
  assert.equal(anonDelete.status, 401);

  const badHeader = await fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { ...headers(), "x-test-run": "not-a-uuid", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(badHeader.status, 400);
  assert.equal(harness.counts.analyze, undefined);

  const headerNoUser = await fetch(`${baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "x-test-run": randomUUID(), "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(headerNoUser.status, 401);
  assert.equal(harness.counts.analyze, undefined);
});

test("其它路由只存最小安全摘要：挑战无 candidate、catalog modelCount、check ok、detect 浅层", async () => {
  const challengeId = randomUUID();
  assert.equal(
    (await post("/api/photos/photo-123/analyze", challengeId)).status,
    200,
  );
  const challengeView = await view(challengeId);
  assert.deepEqual(challengeView.body.result, {
    photoId: "photo-123",
    recorded: false,
    attempts: 1,
    durationMs: 99,
    thinkingSetting: "default",
  });
  const challengeJson = JSON.stringify(challengeView.body);
  assert.equal(challengeJson.includes("SECRET_ANSWER"), false);
  assert.equal(challengeJson.includes("candidates"), false);

  const catalogId = randomUUID();
  assert.equal((await post("/api/models/catalog", catalogId)).status, 200);
  assert.deepEqual((await view(catalogId)).body.result, { modelCount: 3 });

  const checkId = randomUUID();
  assert.equal((await post("/api/models/check", checkId)).status, 200);
  assert.deepEqual((await view(checkId)).body.result, { ok: true });

  const detectId = randomUUID();
  assert.equal((await post("/api/models/detect", detectId)).status, 200);
  const detectView = await view(detectId);
  assert.equal(detectView.body.state, "succeeded");
  assert.deepEqual(detectView.body.result, {
    results: [
      { protocol: "chat", ok: true, durationMs: 12 },
      { protocol: "responses", ok: false, durationMs: 30, error: "该协议不可用。" },
    ],
    recommended: "chat",
  });
  assert.equal(JSON.stringify(detectView.body).includes("SHOULD_NOT_STORE"), false);
});

test("失败响应：state failed + 截断 error，不保存未净化/额外响应内容", async () => {
  const id = randomUUID();
  harness.analyzeStatus = 502;
  harness.analyzeBody = {
    error: "模型连接失败，请稍后再试。",
    detail: "internal sk-SECRET upstream raw body",
  };
  assert.equal((await post("/api/analyze", id)).status, 502);
  const got = await view(id);
  assert.equal(got.body.state, "failed");
  assert.equal(got.body.error, "模型连接失败，请稍后再试。");
  assert.equal("result" in got.body, false);
  assert.equal(JSON.stringify(got.body).includes("SECRET"), false);

  const longId = randomUUID();
  harness.analyzeBody = { error: "x".repeat(5000) };
  await post("/api/analyze", longId);
  const long = await view(longId);
  assert.equal(long.body.state, "failed");
  assert.equal(long.body.error.length, 200);
});

test("满额优先淘汰最早终态（不再锁 429）：被淘汰号可查且同号仍去重", async () => {
  const ids: string[] = [];
  for (let i = 0; i < MAX_TEST_RUNS_PER_SESSION; i++) {
    const id = randomUUID();
    ids.push(id);
    const r = await post("/api/models/check", id);
    assert.equal(r.status, 200);
  }
  const extra = randomUUID();
  assert.equal((await post("/api/models/check", extra)).status, 200);
  assert.equal((await view(extra)).body.state, "succeeded");

  // The evicted terminal record survives as a small tombstone and still
  // blocks a same-id replay (no second upstream call).
  assert.equal((await view(ids[0])).status, 200);
  const replay = await post("/api/models/check", ids[0]);
  assert.equal(replay.status, 409);

  const otherSession = await fetch(`${baseUrl}/api/models/check`, {
    method: "POST",
    headers: {
      ...headers(1, TOKEN_B),
      "x-test-run": randomUUID(),
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(otherSession.status, 200);
});

test("已淘汰归档记录也只能由原登录会话 DELETE：错误会话删后记录与去重不变", async () => {
  const ids: string[] = [];
  for (let i = 0; i < MAX_TEST_RUNS_PER_SESSION; i++) {
    const id = randomUUID();
    ids.push(id);
    assert.equal((await post("/api/models/check", id)).status, 200);
  }
  const extra = randomUUID();
  assert.equal((await post("/api/models/check", extra)).status, 200);
  const evicted = ids[0];
  const before = await view(evicted);
  assert.equal(before.status, 200); // retired tombstone

  // Same account, different login session.
  const wrongSession = await fetch(`${baseUrl}/api/test-runs/${evicted}`, {
    method: "DELETE",
    headers: headers(1, TOKEN_B),
  });
  assert.equal(wrongSession.status, 200);
  assert.deepEqual(await wrongSession.json(), { ok: true });

  // Another account, same cookie token.
  const wrongUser = await fetch(`${baseUrl}/api/test-runs/${evicted}`, {
    method: "DELETE",
    headers: headers(2, TOKEN_A),
  });
  assert.equal(wrongUser.status, 200);
  assert.deepEqual(await wrongUser.json(), { ok: true });

  // Neither wrong caller changed the owner's tombstone or its dedup guard.
  assert.deepEqual(await view(evicted), before);
  assert.equal((await post("/api/models/check", evicted)).status, 409);
  assert.equal(harness.counts.check, MAX_TEST_RUNS_PER_SESSION + 1);

  // Only the original login session can clear the retired entry.
  const ownerDelete = await fetch(`${baseUrl}/api/test-runs/${evicted}`, {
    method: "DELETE",
    headers: headers(),
  });
  assert.equal(ownerDelete.status, 200);
  assert.deepEqual(await ownerDelete.json(), { ok: true });
  assert.equal((await view(evicted)).status, 404);
  assert.equal((await post("/api/models/check", evicted)).status, 200);
});

test("会话 16 条全在途且无终态可淘汰时才 429，另一登录会话正常", async () => {
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();
  const pending: Promise<any>[] = [];
  try {
    for (let i = 0; i < MAX_TEST_RUNS_PER_SESSION; i++) {
      pending.push(post("/api/analyze", randomUUID()));
      await waitFor(async () =>
        harness.counts.analyze === i + 1 ? true : undefined,
      );
    }
    const blocked = await post("/api/analyze", randomUUID());
    assert.equal(blocked.status, 429);

    const otherSession = await post("/api/models/check", randomUUID(), {
      token: TOKEN_B,
    });
    assert.equal(otherSession.status, 200);
  } finally {
    harness.analyzeGate.resolve();
    await Promise.all(pending);
  }
});

test("全局 200 条满额也淘汰最早终态，不返回 429", async () => {
  const tokenFor = (n: number) => n.toString(16).padStart(64, "0");
  let count = 0;
  let firstId = "";
  let firstToken = "";
  for (let s = 0; count < MAX_TEST_RUNS; s++) {
    const token = tokenFor(s + 1);
    for (let i = 0; i < MAX_TEST_RUNS_PER_SESSION && count < MAX_TEST_RUNS; i++) {
      const id = randomUUID();
      if (!firstId) {
        firstId = id;
        firstToken = token;
      }
      const r = await post("/api/models/check", id, { token });
      assert.equal(r.status, 200);
      count++;
    }
  }
  const fresh = await post("/api/models/check", randomUUID(), {
    token: tokenFor(99),
  });
  assert.equal(fresh.status, 200);
  assert.equal((await view(firstId, 1, firstToken)).status, 200); // tombstone
});

test("跟踪上传中途断线：记录转 failed，不长期占 running", async () => {
  const id = randomUUID();
  harness.analyzeStarted = deferred();
  harness.analyzeGate = deferred();
  const url = new URL(`${baseUrl}/api/analyze`);
  const req = httpRequest({
    hostname: url.hostname,
    port: url.port,
    path: url.pathname + url.search,
    method: "POST",
    headers: {
      ...headers(),
      "x-test-run": id,
      "content-type": "multipart/form-data; boundary=----testrun",
      "content-length": "100000",
    },
  });
  req.on("error", () => {});
  req.write('------testrun\r\nContent-Disposition: form-data; name="x"\r\n\r\npart');
  await harness.analyzeStarted.promise;
  assert.equal((await view(id)).body.state, "running");

  req.destroy();
  const done = await waitFor(async () => {
    const v = await view(id);
    return v.body.state !== "running" ? v : undefined;
  });
  assert.equal(done.body.state, "failed");
  assert.equal(typeof done.body.finished, "number");
  assert.ok(done.body.error);
  assert.equal("result" in done.body, false);
  assert.equal(harness.controllers[0].signal.aborted, true);

  harness.analyzeGate.resolve();
  await delay(20);
});

test("Magpie DeepSeek 安全回执：analyze/challenge/check 保留 thinking* 与白名单 evidence，保留 0 并剔除指纹/型号/原文/key/URL", async () => {
  const forbidden = [
    "deepseek-v4.1-flash-served",
    "fp_magpie_secret",
    "RAW_THINKING_TEXT",
    "sk-magpie-secret",
    "https://relay.example.com",
    "杭州西湖",
  ];
  const assertNoForbidden = (payload: unknown) => {
    const json = JSON.stringify(payload);
    for (const token of forbidden) {
      assert.equal(json.includes(token), false, `test run must not store ${token}`);
    }
  };

  // 1) /api/analyze: formal analysis passes evidence under data.evidence
  harness.analyzeBody = {
    provider: "magpie",
    model: "workbuddy-ai/deepseek-v4.1-flash",
    candidates: [candidate],
    promptVersion: "geo-v3",
    durationMs: 4200,
    thinkingSetting: "max",
    thinkingChoice: "max",
    thinkingSource: "declared",
    thinkingVerified: false,
    created: 1700000000100,
    recorded: false,
    evidence: {
      reportedModel: "deepseek-v4.1-flash-served",
      fingerprint: "fp_magpie_secret",
      reportedEffort: "high",
      reasoningTokens: 0,
      reasoningObserved: true,
      reasoning: "RAW_THINKING_TEXT",
      apiKey: "sk-magpie-secret",
      url: "https://relay.example.com",
    },
  };
  const analyzeId = randomUUID();
  assert.equal((await post("/api/analyze", analyzeId)).status, 200);
  const analyzeView = await view(analyzeId);
  assert.deepEqual(analyzeView.body.result, {
    provider: "magpie",
    model: "workbuddy-ai/deepseek-v4.1-flash",
    promptVersion: "geo-v3",
    thinkingSetting: "max",
    thinkingChoice: "max",
    thinkingSource: "declared",
    thinkingVerified: false,
    durationMs: 4200,
    created: 1700000000100,
    recorded: false,
    candidateCount: 1,
    evidence: {
      reportedEffort: "high",
      reasoningTokens: 0,
      reasoningObserved: true,
    },
  });
  assertNoForbidden(analyzeView.body);

  // Invalid values are dropped and empty evidence is omitted
  harness.analyzeBody = {
    provider: "magpie",
    model: "workbuddy-ai/deepseek-v4.1-flash",
    candidates: [],
    promptVersion: "geo-v3",
    durationMs: 100,
    thinkingSetting: "max",
    thinkingChoice: "bogus",
    thinkingSource: "custom",
    thinkingVerified: "false",
    evidence: {
      reportedEffort: "highest",
      reasoningTokens: -1,
      reasoningObserved: false,
      reportedModel: "deepseek-v4.1-flash-served",
      fingerprint: "fp_magpie_secret",
      reasoning: "RAW_THINKING_TEXT",
    },
  };
  const invalidId = randomUUID();
  assert.equal((await post("/api/analyze", invalidId)).status, 200);
  const invalidView = await view(invalidId);
  assert.equal("thinkingChoice" in invalidView.body.result, false);
  assert.equal("thinkingSource" in invalidView.body.result, false);
  assert.equal("thinkingVerified" in invalidView.body.result, false);
  assert.equal("evidence" in invalidView.body.result, false);
  assertNoForbidden(invalidView.body);

  // 2) /api/photos/:id/analyze & /api/models/check (top-level preflight evidence)
  const localApp = express();
  localApp.use(express.json());
  localApp.use((req, res, next) => {
    res.locals.user = { id: 1, name: "u1", admin: 0 };
    next();
  });
  localApp.use("/api", testRuns);
  localApp.post("/api/photos/:id/analyze", trackTestRun, (req, res) => {
    res.json({
      provider: "magpie",
      model: "workbuddy-ai/deepseek-v4.1-flash",
      recorded: true,
      attempts: 2,
      durationMs: 3100,
      thinkingSetting: "max",
      thinkingChoice: "auto",
      thinkingSource: "builtin",
      thinkingVerified: false,
      evidence: {
        reportedModel: "deepseek-v4.1-flash-served",
        fingerprint: "fp_magpie_secret",
        reportedEffort: "max",
        reasoningTokens: 256,
        reasoningObserved: true,
        reasoning: "RAW_THINKING_TEXT",
      },
      candidates: [{ address: [{ label: "city", value: "杭州西湖" }] }],
    });
  });
  localApp.post("/api/models/check", trackTestRun, (_req, res) => {
    res.json({
      reportedModel: "deepseek-v4.1-flash-served",
      fingerprint: "fp_magpie_secret",
      reportedEffort: "low",
      reasoningTokens: 0,
      reasoningObserved: true,
      reasoning: "RAW_THINKING_TEXT",
      apiKey: "sk-magpie-secret",
      url: "https://relay.example.com",
      thinkingSetting: "low",
      thinkingChoice: "low",
      thinkingSource: "declared",
      thinkingVerified: false,
    });
  });
  const localServer = localApp.listen(0);
  await once(localServer, "listening");
  try {
    const localBase = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}`;
    const challengeId = randomUUID();
    assert.equal(
      (
        await fetch(`${localBase}/api/photos/photo-magpie/analyze`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headers(),
            "x-test-run": challengeId,
          },
          body: "{}",
        })
      ).status,
      200,
    );
    const challengeView = (await (
      await fetch(`${localBase}/api/test-runs/${challengeId}`, { headers: headers() })
    ).json()) as Record<string, any>;
    assert.deepEqual(challengeView.result, {
      photoId: "photo-magpie",
      recorded: true,
      attempts: 2,
      durationMs: 3100,
      thinkingSetting: "max",
      thinkingChoice: "auto",
      thinkingSource: "builtin",
      thinkingVerified: false,
      evidence: {
        reportedEffort: "max",
        reasoningTokens: 256,
        reasoningObserved: true,
      },
    });
    assertNoForbidden(challengeView);

    const checkId = randomUUID();
    assert.equal(
      (
        await fetch(`${localBase}/api/models/check`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headers(),
            "x-test-run": checkId,
          },
          body: "{}",
        })
      ).status,
      200,
    );
    const checkView = (await (
      await fetch(`${localBase}/api/test-runs/${checkId}`, { headers: headers() })
    ).json()) as Record<string, any>;
    assert.deepEqual(checkView.result, {
      ok: true,
      thinkingSetting: "low",
      thinkingChoice: "low",
      thinkingSource: "declared",
      thinkingVerified: false,
      evidence: {
        reportedEffort: "low",
        reasoningTokens: 0,
        reasoningObserved: true,
      },
    });
    assertNoForbidden(checkView);
  } finally {
    const closed = new Promise<void>((resolve) => localServer.close(() => resolve()));
    localServer.closeAllConnections?.();
    await closed;
  }
});
