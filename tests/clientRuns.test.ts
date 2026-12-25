// Client-side "测试记录" contract tests (no DOM/browser needed).
//
// The module is a plain TypeScript singleton; these tests drive it directly
// with an in-memory sessionStorage and a scripted fetch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as runs from "../src/testRuns.ts";
import { providerIds } from "../server/catalog.ts";
import { storedModelId } from "../server/relayIdentity.ts";

const P = providerIds[0];

class MemoryStorage {
  private data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) ?? null) : null;
  }
  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(String(key), String(value));
  }
}

function installStorage(storage: MemoryStorage = new MemoryStorage()): MemoryStorage {
  Object.defineProperty(globalThis, "sessionStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

/** Start from a clean module state (belt and braces) with a fresh storage. */
function fresh(uid: number | null = null): MemoryStorage {
  runs.setRunUser(null);
  const storage = installStorage(new MemoryStorage());
  if (uid !== null) runs.setRunUser(uid);
  return storage;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

type FetchCall = { url: string; method: string; headers: Record<string, string>; init: any };

function stubFetch(
  handler: (url: string, init: any) => Response | Promise<Response>,
  calls: FetchCall[] = [],
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      init,
    });
    return await handler(url, init);
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function ledger(storage: MemoryStorage, uid: number): any {
  const raw = storage.getItem(runs.RUN_STORAGE_PREFIX + String(uid));
  assert.ok(raw, "ledger must exist");
  return JSON.parse(raw!);
}

// ---------------------------------------------------------------------------
// Account lifecycle
// ---------------------------------------------------------------------------

test("setRunUser: 同账号刷新保留，换号/登出/无登录启动清理，旧 id 视为已取消", () => {
  const storage = fresh(101);
  const ids = runs.beginBatch("home", [{ provider: P, model: "gpt-5" }]);
  assert.equal(ids.length, 1);
  assert.deepEqual(runs.startRun(ids[0]), { "X-Test-Run": ids[0] });
  runs.finishRun(ids[0], { durationMs: 50 });
  assert.ok(storage.getItem(runs.RUN_STORAGE_PREFIX + "101"));
  assert.equal(storage.getItem(runs.RUN_ACTIVE_KEY), "101");

  // Same account again is the refresh path: records survive.
  runs.setRunUser(101);
  assert.equal(runs.getRunBatches().length, 1);

  // Another account must never read the previous account's ledger.
  runs.setRunUser(202);
  assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "101"), null);
  assert.equal(storage.getItem(runs.RUN_ACTIVE_KEY), "202");
  assert.equal(runs.getRunUser(), 202);
  assert.equal(runs.getRunBatches().length, 0);
  assert.equal(runs.isRunCancelled(ids[0]), true);
  assert.equal(runs.isBatchCancelled(ids), true);
  assert.equal(runs.isRunCancelled("not-a-real-id"), true);
  assert.equal(runs.isRunCancelled(""), true);

  // Logging out wipes the current account's ledger and the active marker.
  const next = runs.beginBatch("home", [{ provider: P, model: "gpt-5" }]);
  assert.ok(storage.getItem(runs.RUN_STORAGE_PREFIX + "202")!.includes(next[0]));
  runs.setRunUser(null);
  assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "202"), null);
  assert.equal(storage.getItem(runs.RUN_ACTIVE_KEY), null);
  assert.equal(runs.getRunBatches().length, 0);

  // A cold start with no login must also erase a leftover active ledger.
  storage.setItem(runs.RUN_STORAGE_PREFIX + "777", JSON.stringify({ v: 1, batches: [] }));
  storage.setItem(runs.RUN_ACTIVE_KEY, "777");
  runs.setRunUser(null);
  assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "777"), null);
  assert.equal(storage.getItem(runs.RUN_ACTIVE_KEY), null);
});

test("sessionStorage 重载：按账号读回摘要，遗留 pending 变成未发送", () => {
  const storage = fresh(303);
  const ids = runs.beginBatch("home", [
    { provider: P, model: "m1" },
    { provider: P, model: "m2" },
  ]);
  runs.startRun(ids[0]);
  runs.finishRun(ids[0], { durationMs: 12, thinkingSetting: "low" });
  const saved = ledger(storage, 303);

  runs.setRunUser(null); // page goes away
  storage.setItem(runs.RUN_STORAGE_PREFIX + "303", JSON.stringify(saved));
  storage.setItem(runs.RUN_ACTIVE_KEY, "303");
  runs.setRunUser(303); // new page load for the same account

  const batch = runs.getRunBatches()[0];
  assert.equal(batch.rows.length, 2);
  const done = batch.rows.find((row) => row.id === ids[0])!;
  const pending = batch.rows.find((row) => row.id === ids[1])!;
  assert.equal(done.status, "succeeded");
  assert.equal(done.durationMs, 12);
  assert.equal(done.thinkingSetting, "low");
  assert.equal(pending.status, "unsent");
  assert.equal(pending.summary, "未发送（页面刷新前尚未发出）");
  assert.equal(storage.getItem(runs.RUN_ACTIVE_KEY), "303");
});

test("手动最高思考档位：beginBatch 记录 thinkingRequest，刷新后仍可读回", () => {
  const storage = fresh(304);
  const ids = runs.beginBatch("home", [
    { provider: P, model: "m1", thinking: "highest" },
    { provider: P, model: "m2" },
  ]);
  runs.startRun(ids[0]);
  runs.finishRun(ids[0], {
    durationMs: 12,
    thinkingSetting: "high",
    thinkingRequest: "highest",
  });
  assert.equal(runs.getRunBatches()[0].rows[0].thinkingRequest, "highest");
  assert.equal(runs.getRunBatches()[0].rows[1].thinkingRequest, undefined);

  const saved = ledger(storage, 304);
  runs.setRunUser(null);
  storage.setItem(runs.RUN_STORAGE_PREFIX + "304", JSON.stringify(saved));
  storage.setItem(runs.RUN_ACTIVE_KEY, "304");
  runs.setRunUser(304);
  const reloaded = runs.getRunBatches()[0].rows[0];
  assert.equal(reloaded.thinkingSetting, "high");
  assert.equal(reloaded.thinkingRequest, "highest");

  // Unknown values never get persisted as a request flag.
  const [other] = runs.beginBatch("home", [
    { provider: P, model: "m3", thinking: "not-a-level" as any },
  ]);
  assert.equal(runs.getRunBatches()[0].rows.find((row) => row.id === other)!.thinkingRequest, undefined);
});

// ---------------------------------------------------------------------------
// Sanitised summaries
// ---------------------------------------------------------------------------

test("finishRun 只保存白名单摘要：候选地址、坐标、推理、Prompt 等不进 sessionStorage", () => {
  const storage = fresh(201);
  const [id] = runs.beginBatch("home", [{ provider: P, model: "model-a" }]);
  assert.deepEqual(runs.startRun(id), { "X-Test-Run": id });
  assert.deepEqual(runs.startRun(id), {});

  runs.finishRun(id, {
    durationMs: 1234,
    thinkingSetting: "high",
    score: 87.5,
    recorded: true,
    candidates: [
      {
        address: [{ label: "full_address", value: "上海市机密路 1 号" }],
        gps: { lat: 31.23041, lng: 121.4737 },
        confidence: 0.91,
        reasoning: "机密推理",
      },
    ],
    promptVersion: "secret prompt",
    evidence: { raw: "large evidence body" },
    error: "",
  });

  const raw = storage.getItem(runs.RUN_STORAGE_PREFIX + "201")!;
  for (const forbidden of ["上海市机密路", "31.23041", "121.4737", "机密推理", "secret prompt", "large evidence body", "relayv1:", "candidates"]) {
    assert.equal(raw.includes(forbidden), false, `must not store ${forbidden}`);
  }
  const row = JSON.parse(raw).batches[0].rows[0];
  assert.equal(row.status, "succeeded");
  assert.equal(row.durationMs, 1234);
  assert.equal(row.thinkingSetting, "high");
  assert.equal(row.score, 87.5);
  assert.equal(row.recorded, true);
  assert.equal(row.candidateCount, 1);
  assert.equal(row.summary, "模型返回 1 个候选地点");
  assert.equal("candidates" in row, false);
  assert.equal("evidence" in row, false);
  assert.equal("promptVersion" in row, false);
  assert.equal("reasoning" in row, false);

  // Unknown/free-text summary from a caller is never persisted either.
  const [other] = runs.beginBatch("catalog", [{ provider: P, model: "model-b" }]);
  runs.startRun(other);
  runs.finishRun(other, { modelCount: 3 }, { summary: "<script>alert(1)</script>" });
  const otherRow = JSON.parse(storage.getItem(runs.RUN_STORAGE_PREFIX + "201")!).batches[0].rows[0];
  assert.equal(otherRow.summary, "模型目录返回 3 个模型");
  assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "201")!.includes("script"), false);
});

test("finishRun 的 error 只置失败不存原文；failRun 与 endBatch 同样安全", () => {
  const storage = fresh(211);
  const ids = runs.beginBatch("home", [
    { provider: P, model: "m1" },
    { provider: P, model: "m2" },
    { provider: P, model: "m3" },
  ]);
  runs.startRun(ids[0]);
  runs.finishRun(ids[0], { error: "上游返回：sk-secret-key http://evil.example/x" });
  assert.equal(runs.getRunBatches()[0].rows[0].status, "failed");
  assert.equal(runs.getRunBatches()[0].rows[0].summary, "本次调用失败（未记录错误详情）");

  runs.startRun(ids[1]);
  runs.failRun(ids[1], "http://evil.example/sk-secret-key");
  assert.equal(runs.getRunBatches()[0].rows[1].status, "failed");
  assert.equal(runs.getRunBatches()[0].rows[1].summary, "本次调用失败（未记录错误详情）");

  runs.endBatch(ids);
  assert.equal(runs.getRunBatches()[0].rows[2].status, "unsent");
  assert.equal(runs.getRunBatches()[0].rows[2].summary, "未发送（未开始）");

  const raw = storage.getItem(runs.RUN_STORAGE_PREFIX + "211")!;
  assert.equal(raw.includes("sk-secret-key"), false);
  assert.equal(raw.includes("evil.example"), false);
  assert.equal(raw.includes("上游返回"), false);
});

// ---------------------------------------------------------------------------
// Cancel / clear
// ---------------------------------------------------------------------------

test("取消批量会显式 POST；活动批次拒绝清除；取消后才能清除", async () => {
  fresh(404);
  const calls: FetchCall[] = [];
  const restore = stubFetch(() => jsonResponse(200, { ok: true }), calls);
  try {
    const ids = runs.beginBatch("home", [
      { provider: P, model: "a" },
      { provider: P, model: "b" },
    ]);
    const batchId = runs.getRunBatches()[0].id;
    runs.startRun(ids[0]);
    runs.startRun(ids[1]);
    runs.cancelBatch(ids);

    assert.deepEqual(
      runs.getRunBatches()[0].rows.map((row) => row.status),
      ["cancelled", "cancelled"],
    );
    assert.equal(runs.isRunCancelled(ids[0]), true);
    const posts = calls.filter((call) => call.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(posts[0].url, "/api/test-runs/" + ids[0] + "/cancel");
    assert.equal(posts[0].headers["X-Detective"], "web");
    assert.equal(posts[0].init.credentials, "same-origin");
    assert.equal(posts[0].init.cache, "no-store");

    // A cancelled terminal batch can now be cleared; DELETE is best-effort.
    assert.equal(await runs.clearBatch(batchId), true);
    assert.equal(runs.getRunBatches().length, 0);
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 2);

    // Live batches are refused by clearBatch / skipped by clearAllRuns.
    const live = runs.beginBatch("home", [{ provider: P, model: "live" }]);
    const liveId = runs.getRunBatches()[0].id;
    assert.equal(runs.batchHasLive(runs.getRunBatches()[0]), true);
    assert.equal(runs.isRunCancelled(live[0]), false);
    assert.equal(await runs.clearBatch(liveId), false);
    assert.equal(runs.getRunBatches().length, 1);

    const ended = runs.beginBatch("check", [{ provider: P, model: "done" }]);
    runs.startRun(ended[0]);
    runs.finishRun(ended[0], { ok: true });
    assert.equal(await runs.clearAllRuns(), 1);
    assert.equal(runs.getRunBatches().length, 1);
    assert.equal(runs.getRunBatches()[0].id, liveId);

    runs.cancelAllActiveRuns();
    assert.equal(runs.getRunBatches()[0].rows[0].status, "cancelled");
    assert.equal(await runs.clearAllRuns(), 1);
    assert.equal(runs.getRunBatches().length, 0);
  } finally {
    restore();
    runs.setRunUser(null);
  }
});

// ---------------------------------------------------------------------------
// Capacity, storage failure, poisoned storage
// ---------------------------------------------------------------------------

test("最多保留约 50 批，超过 24 小时的旧批读回时被清理", () => {
  const storage = fresh(510);
  let last: string[] = [];
  for (let i = 0; i < 55; i += 1) {
    last = runs.beginBatch("catalog", [{ provider: P, model: "m" + i }]);
  }
  assert.equal(runs.getRunBatches().length, runs.MAX_RUN_BATCHES);
  assert.equal(runs.getRunBatches()[0].rows[0].id, last[0]);

  const sample = runs.getRunBatches()[0];
  const old = JSON.parse(JSON.stringify(sample));
  old.id = "old-batch";
  old.createdAt = Date.now() - runs.RUN_MAX_AGE_MS - 5000;
  runs.setRunUser(null);
  storage.setItem(runs.RUN_STORAGE_PREFIX + "511", JSON.stringify({ v: 1, batches: [old] }));
  runs.setRunUser(511);
  assert.equal(runs.getRunBatches().length, 0);
});

test("sessionStorage 不可用时安全降级到内存，不抛错", () => {
  runs.setRunUser(null);
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("denied");
    },
  });
  runs.setRunUser(505);
  assert.equal(runs.isRunStorageUsable(), false);
  const [id] = runs.beginBatch("home", [{ provider: P, model: "m" }]);
  assert.equal(id.length > 0, true);
  runs.startRun(id);
  runs.finishRun(id, { durationMs: 5 });
  assert.equal(runs.getRunBatches()[0].rows[0].status, "succeeded");
  assert.equal(runs.getRunBatches().length, 1);
  installStorage(new MemoryStorage());
  runs.setRunUser(null);
});

test("读回 sessionStorage 时会清洗：非法模型名、任意 summary、字符串数字都被丢弃", () => {
  runs.setRunUser(null);
  const storage = installStorage(new MemoryStorage());
  storage.setItem(
    runs.RUN_STORAGE_PREFIX + "808",
    JSON.stringify({
      v: 1,
      batches: [
        {
          id: "b1",
          kind: "home",
          createdAt: Date.now(),
          note: "secret note",
          rows: [
            {
              id: "r1",
              provider: P,
              model: "bad model <script>",
              status: "pending",
              summary: "秘密 http://evil.example/x",
              thinkingSetting: "h",
              candidateCount: "9",
              score: "7",
              protocolResults: [
                { protocol: "chat", ok: true, durationMs: 1, error: "secret error text" },
              ],
              remote: "no",
              candidates: [{ address: "秘密地址" }],
            },
          ],
        },
        { id: "b2", kind: "weird", createdAt: Date.now(), rows: [] },
      ],
    }),
  );
  runs.setRunUser(808);
  assert.equal(runs.getRunBatches().length, 1);
  const row = runs.getRunBatches()[0].rows[0];
  assert.equal(row.model, "unknown-model");
  assert.equal(row.status, "unsent");
  assert.equal(row.summary, "未发送（页面刷新前尚未发出）");
  assert.equal("candidateCount" in row, false);
  assert.equal("score" in row, false);
  assert.equal("remote" in row, false);
  assert.deepEqual(row.protocolResults, [{ protocol: "chat", ok: true, durationMs: 1 }]);
  const raw = storage.getItem(runs.RUN_STORAGE_PREFIX + "808")!;
  for (const forbidden of ["secret note", "evil.example", "secret error text", "秘密地址"]) {
    assert.equal(raw.includes(forbidden), false, `must drop ${forbidden}`);
  }
});

// ---------------------------------------------------------------------------
// Protocol detection and local-challenge reuse
// ---------------------------------------------------------------------------

test("协议检测刷新后保留 Chat/Responses 各自通过与耗时；本地挑战缓存不显示查看", () => {
  const storage = fresh(601);
  const [did] = runs.beginBatch("detect", [{ provider: P, model: "m" }]);
  runs.startRun(did);
  runs.finishRun(did, {
    ok: true,
    results: [
      { protocol: "chat", ok: true, durationMs: 120 },
      { protocol: "responses", ok: false, durationMs: 450, error: "secret raw error" },
    ],
    recommended: "chat",
  });
  const drow = runs.getRunBatches()[0].rows[0];
  assert.deepEqual(drow.protocolResults, [
    { protocol: "chat", ok: true, durationMs: 120 },
    { protocol: "responses", ok: false, durationMs: 450 },
  ]);
  assert.equal(drow.summary, "Chat 通过 · Responses 失败");
  assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "601")!.includes("secret raw error"), false);

  const view = runs.resultViewFrom({
    results: [{ protocol: "chat", ok: true, durationMs: 120 }],
  });
  assert.equal(view.protocols?.length, 1);
  assert.match(view.message, /协议检测/);

  // A local cached challenge answer was never submitted: no view button.
  const [cid] = runs.beginBatch(
    "challenge",
    [{ provider: P, model: "m" }],
    "550e8400-e29b-41d4-a716-446655440000",
  );
  runs.startRun(cid);
  runs.finishRun(cid, { recorded: false, attempts: 2, promptVersion: "v1" });
  const crow = runs.getRunBatches()[0].rows[0];
  assert.equal(crow.remote, false);
  assert.equal(crow.summary, "已读取已有结果，未重复调用");
  assert.equal(crow.recorded, false);

  const [cid2] = runs.beginBatch(
    "challenge",
    [{ provider: P, model: "m" }],
    "550e8400-e29b-41d4-a716-446655440000",
  );
  runs.startRun(cid2);
  runs.finishRun(cid2, {
    photoId: "550e8400-e29b-41d4-a716-446655440000",
    recorded: true,
    attempts: 1,
    durationMs: 50,
    thinkingSetting: "high",
  });
  const crow2 = runs.getRunBatches()[0].rows[0];
  assert.equal(crow2.remote, true);
  assert.equal(crow2.thinkingSetting, "high");
  assert.equal(crow2.summary, "服务端已记录本次结果");
});

// ---------------------------------------------------------------------------
// Bounded polling with the 404 grace period
// ---------------------------------------------------------------------------

type TimerEntry = { id: number; fn: () => void; delay: number };

function installFakeTimers() {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  let queue: TimerEntry[] = [];
  let seq = 1;
  (globalThis as any).setTimeout = (fn: (...args: any[]) => void, delay = 0, ...args: any[]) => {
    const id = seq++;
    queue.push({ id, fn: () => fn(...args), delay });
    return id;
  };
  (globalThis as any).clearTimeout = (id: number) => {
    queue = queue.filter((item) => item.id !== id);
  };
  const settle = async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  };
  return {
    pending: () => queue.length,
    async step() {
      const item = queue.shift();
      assert.ok(item, "expected a scheduled timer");
      item.fn();
      await settle();
      return item.delay;
    },
    restore() {
      queue = [];
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    },
  };
}

test("轮询：首次 404 不立即判中断，4 次宽限后成功则照常更新并停止", async () => {
  fresh(909);
  const [id] = runs.beginBatch("home", [{ provider: P, model: "poll-model" }]);
  runs.startRun(id);
  const timers = installFakeTimers();
  const calls: FetchCall[] = [];
  let n = 0;
  const restore = stubFetch(async (url, init) => {
    n += 1;
    assert.equal(url, "/api/test-runs/" + id);
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "same-origin");
    if (n < 4) return jsonResponse(404, { error: "测试记录不存在。" });
    return jsonResponse(200, {
      state: "succeeded",
      started: 1,
      finished: 2,
      result: { durationMs: 345, thinkingSetting: "high", candidates: [] },
    });
  }, calls);

  try {
    runs.resumeRuns();
    assert.equal(timers.pending(), 1);
    await timers.step();
    assert.equal(runs.getRunBatches()[0].rows[0].status, "running");
    await timers.step();
    await timers.step();
    assert.equal(runs.getRunBatches()[0].rows[0].status, "running");
    assert.equal(n, 3);
    await timers.step();
    const row = runs.getRunBatches()[0].rows[0];
    assert.equal(row.status, "succeeded");
    assert.equal(row.durationMs, 345);
    assert.equal(row.thinkingSetting, "high");
    assert.equal(row.summary, "模型未返回候选地点");
    assert.equal(n, 4);
    assert.equal(timers.pending(), 0);
  } finally {
    timers.restore();
    restore();
    runs.setRunUser(null);
  }
});

test("轮询：连续 4 次 404 才标记已中断并停止；401 标记登录失效", async () => {
  fresh(910);
  const [id] = runs.beginBatch("home", [{ provider: P, model: "poll-model" }]);
  runs.startRun(id);
  const timers = installFakeTimers();
  const restore = stubFetch(async () => jsonResponse(404, { error: "测试记录不存在。" }));
  try {
    runs.resumeRuns();
    for (let i = 0; i < 3; i += 1) {
      await timers.step();
      assert.equal(runs.getRunBatches()[0].rows[0].status, "running");
    }
    await timers.step();
    assert.equal(runs.getRunBatches()[0].rows[0].status, "interrupted");
    assert.match(runs.getRunBatches()[0].rows[0].summary ?? "", /已中断/);
    assert.equal(timers.pending(), 0);
  } finally {
    timers.restore();
    restore();
  }

  runs.setRunUser(null);
  installStorage(new MemoryStorage());
  runs.setRunUser(911);
  const [id2] = runs.beginBatch("home", [{ provider: P, model: "poll-model" }]);
  runs.startRun(id2);
  const restore2 = stubFetch(async () => jsonResponse(401, { error: "请先登录账号。" }));
  try {
    await runs.retryRun(id2);
    assert.equal(runs.isRunAuthLost(), true);
    assert.equal(runs.isRunCancelled(id2), true);
    assert.equal(runs.getRunBatches()[0].rows[0].status, "running");
  } finally {
    restore2();
    runs.setRunUser(null);
  }
});

// ---------------------------------------------------------------------------
// On-demand result view must never be persisted
// ---------------------------------------------------------------------------

test("loadRunResult 临时读取候选地点，不写入 sessionStorage", async () => {
  const storage = fresh(1001);
  const [id] = runs.beginBatch("home", [{ provider: P, model: "m" }]);
  runs.startRun(id);
  runs.finishRun(id, { durationMs: 1, candidates: [] });
  const before = storage.getItem(runs.RUN_STORAGE_PREFIX + "1001")!;
  const calls: FetchCall[] = [];
  const restore = stubFetch(
    async () =>
      jsonResponse(200, {
        state: "succeeded",
        result: {
          candidates: [
            {
              address: [{ label: "full_address", value: "北京一个秘密地址" }],
              confidence: 0.8,
              reasoning: "推理内容",
              gps: { lat: 39.9, lng: 116.4 },
            },
          ],
        },
      }),
    calls,
  );
  try {
    const view = await runs.loadRunResult(id);
    assert.equal(view.ok, true);
    assert.equal(view.candidates.length, 1);
    assert.equal(view.candidates[0].name, "北京一个秘密地址");
    assert.equal(view.candidates[0].hasGps, true);
    assert.equal(view.photoId, undefined);
    assert.equal(calls.length, 1);
    assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "1001"), before);
    assert.equal(storage.getItem(runs.RUN_STORAGE_PREFIX + "1001")!.includes("北京"), false);
  } finally {
    restore();
    runs.setRunUser(null);
  }
});

// ---------------------------------------------------------------------------
// Presentation helpers and static UI contract
// ---------------------------------------------------------------------------

test("getBatchStats / batchProgressText 不把未发送和中断算作有结果", () => {
  const batch = {
    id: "b",
    kind: "home",
    createdAt: 1,
    rows: [
      { id: "1", provider: P, model: "m", status: "succeeded" },
      { id: "2", provider: P, model: "m", status: "running" },
      { id: "3", provider: P, model: "m", status: "unsent" },
      { id: "4", provider: P, model: "m", status: "interrupted" },
      { id: "5", provider: P, model: "m", status: "pending" },
    ],
  } as unknown as runs.RunBatch;
  const stats = runs.getBatchStats(batch);
  assert.equal(stats.total, 5);
  assert.equal(stats.ended, 3);
  assert.equal(stats.succeeded, 1);
  assert.equal(stats.unsent, 1);
  assert.equal(stats.interrupted, 1);
  assert.equal(stats.running, 1);
  assert.equal(stats.pending, 1);
  const text = runs.batchProgressText(batch);
  assert.match(text, /^已结束 3\/5 项/);
  assert.match(text, /成功 1/);
  assert.match(text, /未发送 1/);
  assert.match(text, /已中断 1/);
  assert.equal(text.includes("有结果"), false);
  assert.equal(runs.batchStatus(batch), "running");
  assert.equal(runs.RUN_STATUS_TEXT.unsent, "未发送");
  assert.equal(runs.RUN_STATUS_TEXT.interrupted, "已中断");
});

test("TestRuns.tsx 保留必需的 data-testid 与样式钩子，且四个文件不碰 localStorage", () => {
  const ui = readFileSync(new URL("../src/TestRuns.tsx", import.meta.url), "utf8");
  const module = readFileSync(new URL("../src/testRuns.ts", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/test-runs.css", import.meta.url), "utf8");

  for (const id of [
    "test-runs-page",
    "test-runs-list",
    "test-run-batch",
    "test-run-badge",
    "test-run-progress",
    "test-run-progress-text",
    "test-run-row",
    "test-run-status",
    "test-run-cancel",
    "test-run-cancel-batch",
    "test-run-clear-batch",
    "test-run-clear-all",
    "test-run-cancel-all",
    "test-run-refresh",
    "test-run-view",
    "test-run-empty",
    "test-run-guest",
    "test-run-login",
    "test-run-storage-warning",
    "test-run-auth-warning",
    "test-run-running-note",
    "test-run-result",
    "test-run-result-loading",
    "test-run-result-protocols",
    "test-run-protocol",
  ]) {
    assert.ok(ui.includes(`data-testid="${id}"`), `missing data-testid=${id}`);
  }
  assert.ok(ui.includes("export function TestRuns("));
  assert.ok(ui.includes("TEST_RUNS") || ui.includes("test-runs-page"));
  assert.ok(ui.includes("test-run-duration"));
  assert.ok(ui.includes("test-run-thinking"));
  assert.ok(ui.includes("test-run-summary"));
  assert.ok(ui.includes("useSyncExternalStore"));
  assert.ok(ui.includes("还没有测试记录"));
  assert.ok(ui.includes("登录后查看测试记录"));
  assert.ok(css.includes("@media (max-width: 740px)"));
  assert.ok(css.includes(".test-run-progressbar"));
  assert.ok(css.includes(".test-run-protocol"));
  for (const text of [ui, module, css]) assert.equal(text.includes("localStorage"), false);
});

test("展示优化：协议检测全失败标无通过项、候选摘要去重、分数用一位小数百分比、recorded 仅挑战显示", () => {
  const track = (patch: Partial<runs.RunTrack>): runs.RunTrack => ({
    id: "r",
    provider: P,
    model: "m",
    status: "succeeded",
    ...patch,
  });

  const allFail = track({
    protocolResults: [
      { protocol: "chat", ok: false, durationMs: 120 },
      { protocol: "responses", ok: false, durationMs: 240 },
    ],
  });
  assert.equal(runs.rowHasNoPassingProtocol(allFail), true);
  const failedBatch = { id: "b", kind: "detect", createdAt: 1, rows: [allFail] } as runs.RunBatch;
  assert.equal(runs.detectBatchHasNoPass(failedBatch), true);
  assert.equal(runs.detectBatchHasNoPass({ ...failedBatch, kind: "home" }), false);

  const mixed = track({
    protocolResults: [
      { protocol: "chat", ok: true, durationMs: 120 },
      { protocol: "responses", ok: false, durationMs: 240 },
    ],
  });
  assert.equal(runs.rowHasNoPassingProtocol(mixed), false);
  assert.equal(runs.detectBatchHasNoPass({ ...failedBatch, rows: [mixed] }), false);
  assert.equal(runs.rowHasNoPassingProtocol(track({ protocolResults: [] })), false);

  assert.equal(
    runs.isDuplicateCandidateSummary(track({ candidateCount: 1, summary: "模型返回 1 个候选地点" })),
    true,
  );
  assert.equal(
    runs.isDuplicateCandidateSummary(track({ candidateCount: 1, summary: "模型未返回候选地点" })),
    true,
  );
  assert.equal(
    runs.isDuplicateCandidateSummary(track({ candidateCount: 2, summary: "模型返回 1 个候选地点" })),
    false,
  );
  assert.equal(
    runs.isDuplicateCandidateSummary(track({ candidateCount: 1, summary: "已完成" })),
    false,
  );

  const ui = readFileSync(new URL("../src/TestRuns.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/test-runs.css", import.meta.url), "utf8");
  for (const token of [
    "percentage(row.score)",
    "test-run-status-warn",
    "test-run-badge-warn",
    "test-run-summary-duplicate",
    'batch.kind === "challenge"',
    'row.remote === false',
    "检测已完成 · 无通过项",
  ]) {
    assert.ok(ui.includes(token), `missing presentation token: ${token}`);
  }
  assert.ok(css.includes(".test-run-badge-warn"));
  assert.ok(css.includes(".test-run-status-warn"));
  assert.ok(css.includes(".test-run-summary-duplicate"));
  assert.ok(ui.includes("得分 {percentage(row.score)}"));
  assert.equal(ui.includes("得分 {row.score}"), false);
  assert.ok(ui.includes("最佳候选 {percentage(row.best)}"));
});

test("applyRunScores：按 attempt 把本人 myRuns 的自动得分填到最近的成功挑战记录，不改状态", () => {
  const storage = fresh(1201);
  const photoId = "550e8400-e29b-41d4-a716-446655440000";
  const otherPhoto = "550e8400-e29b-41d4-a716-446655440001";

  const [id1] = runs.beginBatch("challenge", [{ provider: P, model: "model-a" }], photoId);
  runs.startRun(id1);
  runs.finishRun(id1, { recorded: true, attempts: 1, durationMs: 10, photoId });
  const [id2] = runs.beginBatch("challenge", [{ provider: P, model: "model-a" }], photoId);
  runs.startRun(id2);
  runs.finishRun(id2, { recorded: true, attempts: 2, durationMs: 20, photoId });

  const [other] = runs.beginBatch("challenge", [{ provider: P, model: "model-a" }], otherPhoto);
  runs.startRun(other);
  runs.finishRun(other, { recorded: true, attempts: 1, durationMs: 30, photoId: otherPhoto });
  const [failed] = runs.beginBatch("challenge", [{ provider: P, model: "model-a" }], photoId);
  runs.startRun(failed);
  runs.failRun(failed, "上游失败");

  runs.applyRunScores(photoId, [
    { provider: P, model: "model-a", attempt: 1, score: 60, best: 80, durationMs: 10 },
    { provider: P, model: "model-a", attempt: 2, score: 80, best: 90, durationMs: 20 },
  ]);

  const rows = runs.getRunBatches().map((batch) => batch.rows[0]);
  const newest = rows.find((row) => row.id === id2)!;
  const oldest = rows.find((row) => row.id === id1)!;
  assert.equal(newest.score, 80);
  assert.equal(newest.best, 90);
  assert.equal(oldest.score, 60);
  assert.equal(oldest.best, 80);
  assert.equal(newest.status, "succeeded");
  assert.equal(rows.find((row) => row.id === other)!.score, undefined);
  assert.equal(rows.find((row) => row.id === failed)!.score, undefined);
  assert.deepEqual(
    ledger(storage, 1201).batches.map((batch: any) => batch.rows[0].score ?? null),
    [null, null, 80, 60],
  );

  const [id3] = runs.beginBatch("challenge", [{ provider: P, model: "model-a" }], photoId);
  runs.startRun(id3);
  runs.finishRun(id3, { recorded: true, attempts: 3, durationMs: 30, photoId });
  runs.applyRunScores(photoId, [
    { provider: P, model: "model-a", attempt: 1, score: 60, best: 80, durationMs: 10 },
    { provider: P, model: "model-a", attempt: 2, score: 80, best: 90, durationMs: 20 },
    { provider: P, model: "model-a", attempt: 3, score: 30, best: 95, durationMs: 30 },
  ]);
  assert.equal(runs.getRunBatches()[0].rows[0].id, id3);
  assert.equal(runs.getRunBatches()[0].rows[0].score, 30);
  assert.equal(runs.getRunBatches()[0].rows[0].best, 95);

  // 本地复用的旧结果不是新尝试，绝不按 attempt 赋分。
  const [reuse] = runs.beginBatch("challenge", [{ provider: P, model: "model-a" }], photoId);
  runs.startRun(reuse);
  runs.finishRun(reuse, { recorded: false, attempts: 3, promptVersion: "v1" });
  runs.applyRunScores(photoId, [
    { provider: P, model: "model-a", attempt: 1, score: 60, best: 80, durationMs: 10 },
    { provider: P, model: "model-a", attempt: 2, score: 80, best: 90, durationMs: 20 },
    { provider: P, model: "model-a", attempt: 3, score: 30, best: 95, durationMs: 30 },
  ]);
  assert.equal(runs.getRunBatches()[0].rows[0].id, reuse);
  assert.equal(runs.getRunBatches()[0].rows[0].score, undefined);

  runs.setRunUser(null);
  runs.applyRunScores(photoId, [
    { provider: P, model: "model-a", attempt: 1, score: 1, best: 1, durationMs: 1 },
  ]);
});

test("已保存中转的 relayv1 身份在测试记录中还原为可读模型名，并能在重载后填回自动得分", async () => {
  const stored = await storedModelId("gpt-6-astra", "https://relay.example.com/v1", "chat");
  const photoId = "550e8400-e29b-41d4-a716-446655440002";
  const storage = fresh(1202);

  const [id] = runs.beginBatch("challenge", [{ provider: P, model: "gpt-6-astra" }], photoId);
  runs.startRun(id);
  runs.finishRun(id, { recorded: true, attempts: 1, durationMs: 10, photoId });
  assert.equal(runs.getRunBatches()[0].rows[0].model, "gpt-6-astra");

  // The server's myRuns carries the stored relayv1 identity, not the raw name.
  runs.applyRunScores(photoId, [
    { provider: P, model: stored, attempt: 1, score: 77, best: 88, durationMs: 10 },
  ]);
  assert.equal(runs.getRunBatches()[0].rows[0].score, 77);
  assert.equal(runs.getRunBatches()[0].rows[0].best, 88);

  // Reload the ledger from sessionStorage: the label stays readable and the
  // same saved myRuns identity can still fill the attempt's score.
  const saved = ledger(storage, 1202);
  runs.setRunUser(null);
  storage.setItem(runs.RUN_STORAGE_PREFIX + "1202", JSON.stringify(saved));
  runs.setRunUser(1202);
  assert.equal(runs.getRunBatches()[0].rows[0].model, "gpt-6-astra");
  runs.applyRunScores(photoId, [
    { provider: P, model: stored, attempt: 1, score: 91, best: 99, durationMs: 10 },
  ]);
  assert.equal(runs.getRunBatches()[0].rows[0].score, 91);
  assert.equal(runs.getRunBatches()[0].rows[0].best, 99);

  // A legacy or malformed relayv1-looking value must not leak its suffix.
  const badStorage = installStorage(new MemoryStorage());
  badStorage.setItem(
    runs.RUN_STORAGE_PREFIX + "1203",
    JSON.stringify({
      v: 1,
      batches: [{
        id: "b1",
        kind: "home",
        createdAt: Date.now(),
        rows: [{ id: "r1", provider: P, model: "relayv1:broken--m0000", status: "succeeded" }],
      }],
    }),
  );
  runs.setRunUser(null);
  runs.setRunUser(1203);
  assert.equal(runs.getRunBatches()[0].rows[0].model, "unknown-model");

  // Stored ledgers written before this fix may contain a relayv1 value.
  badStorage.setItem(runs.RUN_STORAGE_PREFIX + "1204", JSON.stringify({
    v: 1,
    batches: [{
      id: "b1",
      kind: "home",
      createdAt: Date.now(),
      rows: [{ id: "r1", provider: P, model: stored, status: "succeeded" }],
    }],
  }));
  runs.setRunUser(1204);
  assert.equal(runs.getRunBatches()[0].rows[0].model, "gpt-6-astra");
  runs.setRunUser(null);

  const ui = readFileSync(new URL("../src/TestRuns.tsx", import.meta.url), "utf8");
  assert.ok(ui.includes("relayModelDisplay(row.model)"), "test-run rows must use the readable display");
  assert.equal(ui.includes(">{row.model}</span>"), false, "test-run rows must not render the raw stored model");
});

test("Magpie DeepSeek 安全回执：记录、恢复、轮询均保留 thinking* 与白名单 evidence，剔除禁用字段", () => {
  const storage = fresh(1301);
  const magpie = "magpie" as const;
  const model = "workbuddy-ai/deepseek-v4.1-flash";
  const forbidden = [
    "deepseek-v4.1-flash-served",
    "fp_magpie_secret",
    "RAW_THINKING_TEXT",
    "sk-magpie-secret",
    "https://relay.example.com",
  ];

  // Formal analyze: evidence nested under data.evidence, reasoningTokens: 0 preserved
  const [analyzeId] = runs.beginBatch("home", [{ provider: magpie, model, thinking: "max" }]);
  runs.startRun(analyzeId);
  runs.finishRun(analyzeId, {
    durationMs: 1200,
    thinkingSetting: "max",
    thinkingChoice: "max",
    thinkingSource: "declared",
    thinkingVerified: false,
    candidates: [],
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
  });

  // Preflight check: evidence at response top level
  const [checkId] = runs.beginBatch("check", [{ provider: magpie, model, thinking: "low" }]);
  runs.startRun(checkId);
  runs.finishRun(checkId, {
    durationMs: 300,
    reportedModel: "deepseek-v4.1-flash-served",
    fingerprint: "fp_magpie_secret",
    reportedEffort: "low",
    reasoningTokens: 128,
    reasoningObserved: true,
    reasoning: "RAW_THINKING_TEXT",
    apiKey: "sk-magpie-secret",
    url: "https://relay.example.com",
    thinkingSetting: "low",
    thinkingChoice: "low",
    thinkingSource: "declared",
    thinkingVerified: false,
  });

  // Server polling recovery via applyRunRecord (thinkingChoice: "auto")
  const [pollId] = runs.beginBatch("challenge", [{ provider: magpie, model }], "550e8400-e29b-41d4-a716-446655440010");
  runs.startRun(pollId);
  runs.applyRunRecord(pollId, {
    state: "succeeded",
    started: 10,
    finished: 50,
    result: {
      recorded: true,
      attempts: 1,
      durationMs: 40,
      thinkingSetting: "max",
      thinkingChoice: "auto",
      thinkingSource: "builtin",
      thinkingVerified: false,
      evidence: {
        reportedEffort: "max",
        reasoningTokens: 0,
        reasoningObserved: true,
        fingerprint: "fp_magpie_secret",
        reportedModel: "deepseek-v4.1-flash-served",
      },
    },
  });

  const persisted = storage.getItem(runs.RUN_STORAGE_PREFIX + "1301")!;
  for (const token of forbidden) {
    assert.equal(persisted.includes(token), false, `sessionStorage must drop ${token}`);
  }

  // Reload from sessionStorage and verify every allow-listed field survived
  runs.setRunUser(null);
  storage.setItem(runs.RUN_STORAGE_PREFIX + "1301", persisted);
  storage.setItem(runs.RUN_ACTIVE_KEY, "1301");
  runs.setRunUser(1301);

  const byId = new Map(
    runs.getRunBatches().flatMap((batch) => batch.rows.map((row) => [row.id, row])),
  );
  const analyzeRow = byId.get(analyzeId)!;
  assert.equal(analyzeRow.thinkingChoice, "max");
  assert.equal(analyzeRow.thinkingSource, "declared");
  assert.equal(analyzeRow.thinkingVerified, false);
  assert.deepEqual(analyzeRow.evidence, {
    reportedEffort: "high",
    reasoningTokens: 0,
    reasoningObserved: true,
  });

  const checkRow = byId.get(checkId)!;
  assert.equal(checkRow.thinkingChoice, "low");
  assert.equal(checkRow.thinkingSource, "declared");
  assert.equal(checkRow.thinkingVerified, false);
  assert.deepEqual(checkRow.evidence, {
    reportedEffort: "low",
    reasoningTokens: 128,
    reasoningObserved: true,
  });

  const pollRow = byId.get(pollId)!;
  assert.equal(pollRow.thinkingChoice, "auto");
  assert.equal(pollRow.thinkingRequest, undefined);
  assert.equal(pollRow.thinkingSource, "builtin");
  assert.equal(pollRow.thinkingVerified, false);
  assert.deepEqual(pollRow.evidence, {
    reportedEffort: "max",
    reasoningTokens: 0,
    reasoningObserved: true,
  });

  // Poisoned sessionStorage strips invalid enum/number/boolean and forbidden fields
  runs.setRunUser(null);
  storage.setItem(
    runs.RUN_STORAGE_PREFIX + "1302",
    JSON.stringify({
      v: 1,
      batches: [{
        id: "b-bad",
        kind: "home",
        createdAt: Date.now(),
        rows: [{
          id: "r-bad",
          provider: magpie,
          model,
          status: "succeeded",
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
        }],
      }],
    }),
  );
  runs.setRunUser(1302);
  const badRow = runs.getRunBatches()[0].rows[0];
  assert.equal("thinkingChoice" in badRow, false);
  assert.equal("thinkingSource" in badRow, false);
  assert.equal("thinkingVerified" in badRow, false);
  assert.equal("evidence" in badRow, false);

  // Additional invalid reasoningTokens forms (non-integer, string, > MAX_SAFE_INTEGER)
  for (const invalidTokens of [1.5, "0", Number.MAX_SAFE_INTEGER + 1, null, true]) {
    runs.setRunUser(null);
    storage.setItem(
      runs.RUN_STORAGE_PREFIX + "1303",
      JSON.stringify({
        v: 1,
        batches: [{
          id: "b-tok",
          kind: "home",
          createdAt: Date.now(),
          rows: [{
            id: "r-tok",
            provider: magpie,
            model,
            status: "succeeded",
            evidence: { reasoningTokens: invalidTokens },
          }],
        }],
      }),
    );
    runs.setRunUser(1303);
    assert.equal("evidence" in runs.getRunBatches()[0].rows[0], false, String(invalidTokens));
  }
  runs.setRunUser(null);

  const ui = readFileSync(new URL("../src/TestRuns.tsx", import.meta.url), "utf8");
  assert.match(ui, /reasoningReceipt\(\s*row\.evidence,\s*row\.thinkingSetting,?\s*\)/);
});
