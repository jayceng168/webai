import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";

import { app } from "../server/app.ts";
import { providers } from "../server/catalog.ts";
import {
  MODEL_CATALOG_TIMEOUT_MS,
  MODEL_CHECK_TIMEOUT_MS,
  MODEL_CLIENT_TIMEOUT_MS,
  MODEL_INFERENCE_TIMEOUT_MS,
  MODEL_TRANSPORT_TIMEOUT_MS,
  TEST_RUN_TTL_MS,
  createModelDispatcher,
  modelFetch,
  withTimeout,
} from "../server/timeouts.ts";
import { RUN_POLL_INTERVAL_MS, RUN_POLL_LIMIT } from "../src/testRuns.ts";
import { analyzePhoto, createModel } from "../src/analysis.ts";

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

test("单模型调用 60 分钟 timeout 常量与各阶段预算", () => {
  assert.equal(MODEL_INFERENCE_TIMEOUT_MS, 60 * 60_000);
  assert.equal(MODEL_CHECK_TIMEOUT_MS, 30_000);
  assert.equal(MODEL_CATALOG_TIMEOUT_MS, 12_000);
  assert.equal(MODEL_TRANSPORT_TIMEOUT_MS, MODEL_INFERENCE_TIMEOUT_MS + 30_000);
  assert.ok(MODEL_TRANSPORT_TIMEOUT_MS > MODEL_INFERENCE_TIMEOUT_MS);
  assert.equal(MODEL_CLIENT_TIMEOUT_MS, MODEL_INFERENCE_TIMEOUT_MS + 60_000);
  assert.ok(MODEL_CLIENT_TIMEOUT_MS > MODEL_TRANSPORT_TIMEOUT_MS);
  assert.equal(TEST_RUN_TTL_MS, MODEL_INFERENCE_TIMEOUT_MS + 10 * 60_000);
  assert.ok(TEST_RUN_TTL_MS > MODEL_INFERENCE_TIMEOUT_MS);
  assert.equal(
    RUN_POLL_LIMIT,
    Math.ceil(MODEL_CLIENT_TIMEOUT_MS / RUN_POLL_INTERVAL_MS),
  );
  assert.ok(RUN_POLL_LIMIT * RUN_POLL_INTERVAL_MS >= MODEL_CLIENT_TIMEOUT_MS);
  assert.ok(RUN_POLL_LIMIT * RUN_POLL_INTERVAL_MS > MODEL_INFERENCE_TIMEOUT_MS);
});

test(
  "withTimeout：本地模拟响应的成功 / 超时 / 显式取消边界",
  { timeout: 10_000 },
  async (t) => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://local");
      const delay = Number(url.searchParams.get("delay") ?? 0);
      const timer = setTimeout(() => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
      }, delay);
      response.on("close", () => clearTimeout(timer));
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = await listen(server);

    // Responds before the boundary: succeeds.
    const ok = await fetch(origin + "/?delay=20", {
      signal: withTimeout(new AbortController().signal, 1000),
    });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "ok");

    // Stalls past the boundary: the timeout reason is a TimeoutError.
    const started = Date.now();
    await assert.rejects(
      fetch(origin + "/?delay=1000", {
        signal: withTimeout(new AbortController().signal, 60),
      }),
      (error: unknown) => (error as { name?: string }).name === "TimeoutError",
    );
    assert.ok(Date.now() - started < 1500);

    // Explicit cancellation before the boundary: an AbortError, not a timeout.
    const controller = new AbortController();
    const pending = fetch(origin + "/?delay=5000", {
      signal: withTimeout(controller.signal, 10_000),
    });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, (error: unknown) => {
      return (error as { name?: string }).name === "AbortError";
    });
  },
);

test(
  "modelFetch 的 undici dispatcher 覆盖 60 分钟传输 guard，且缩短后真的触发 HeadersTimeoutError",
  { timeout: 15_000 },
  async (t) => {
    const dispatcher = await createModelDispatcher();
    assert.ok(dispatcher);
    const optionsSymbol = Object.getOwnPropertySymbols(dispatcher).find((symbol) =>
      String(symbol).includes("options"),
    );
    assert.ok(optionsSymbol);
    const options = (dispatcher as unknown as Record<symbol, unknown>)[
      optionsSymbol
    ] as { headersTimeout?: number; bodyTimeout?: number };
    assert.equal(options.headersTimeout, MODEL_TRANSPORT_TIMEOUT_MS);
    assert.equal(options.bodyTimeout, MODEL_TRANSPORT_TIMEOUT_MS);
    await dispatcher.close();

    // A short (test-only) dispatcher timeout proves the option is honoured.
    const server = http.createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200);
        response.end("late");
      }, 5000);
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = await listen(server);
    const shortDispatcher = await createModelDispatcher(1200);
    assert.ok(shortDispatcher);
    const started = Date.now();
    let failure: unknown;
    try {
      await fetch(origin, { dispatcher: shortDispatcher });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure);
    const error = failure as { name?: string; cause?: { name?: string } };
    assert.equal(error.name, "TypeError");
    assert.equal(error.cause?.name, "HeadersTimeoutError");
    assert.ok(Date.now() - started >= 1000);
    await shortDispatcher.close();

    // The production wrapper still succeeds against a prompt local server.
    const fast = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("pong");
    });
    t.after(() => {
      fast.closeAllConnections();
      fast.close();
    });
    const fastOrigin = await listen(fast);
    const response = await modelFetch(fastOrigin);
    assert.equal(await response.text(), "pong");
  },
);

test(
  "路由接线：analyze 用 60 分钟，check 用 30 秒，catalog 用 12 秒",
  { timeout: 30_000 },
  async (t) => {
    const upstream = http.createServer(async (request, response) => {
      for await (const _chunk of request) {
        // drain the request body
      }
      const url = request.url ?? "";
      response.writeHead(200, { "content-type": "application/json" });
      if (url === "/v1/models") {
        response.end(JSON.stringify({ data: [{ id: providers.openai.model }] }));
        return;
      }
      if (url === "/v1/chat/completions") {
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    candidates: [
                      {
                        address: [{ label: "country", value: "中国" }],
                        confidence: 0.5,
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end("{}");
    });
    const upstreamOrigin = await listen(upstream);
    const server = http.createServer(app);
    t.after(() => {
      server.closeAllConnections();
      server.close();
      upstream.closeAllConnections();
      upstream.close();
    });
    const origin = await listen(server);

    const savedBase = process.env.OPENAI_BASE_URL;
    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_BASE_URL = upstreamOrigin + "/v1";
    process.env.OPENAI_API_KEY = "timeout-test-key";
    t.after(() => {
      if (savedBase === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = savedBase;
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedKey;
    });

    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "timeout-" + randomUUID().slice(0, 8),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];
    const baseHeaders = { cookie, "X-Detective": "web" };

    const image = await sharp({
      create: { width: 64, height: 64, channels: 3, background: "#808080" },
    })
      .jpeg()
      .toBuffer();
    const form = new FormData();
    form.append("provider", "openai");
    form.append("model", providers.openai.model);
    form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");

    const captured: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ((ms: number) => {
      captured.push(ms);
      return originalTimeout(ms);
    }) as typeof AbortSignal.timeout;
    try {
      const analyze = await fetch(origin + "/api/analyze", {
        method: "POST",
        headers: { ...baseHeaders, "X-Photo-Consent": "confirmed" },
        body: form,
      });
      assert.equal(analyze.status, 200, await analyze.text());

      const check = await fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
          "X-Model-Consent": "check",
        },
        body: JSON.stringify({ provider: "openai", model: providers.openai.model }),
      });
      assert.equal(check.status, 200, await check.text());

      const catalog = await fetch(origin + "/api/models/catalog", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
          "X-Model-Consent": "catalog",
        },
        body: JSON.stringify({ provider: "openai" }),
      });
      assert.equal(catalog.status, 200, await catalog.text());
    } finally {
      AbortSignal.timeout = originalTimeout;
    }

    assert.ok(captured.includes(MODEL_INFERENCE_TIMEOUT_MS), String(captured));
    assert.ok(captured.includes(MODEL_CHECK_TIMEOUT_MS), String(captured));
    assert.ok(captured.includes(MODEL_CATALOG_TIMEOUT_MS), String(captured));
    assert.equal(captured.includes(90_000), false);
    assert.equal(captured.includes(120_000), false);
  },
);

test(
  "analyze 的 60 分钟超时触发后返回超时文案并释放并发槽",
  { timeout: 30_000 },
  async (t) => {
    let mode: "hang" | "ok" = "hang";
    const upstream = http.createServer(async (request, response) => {
      for await (const _chunk of request) {
        // drain the request body
      }
      if (mode === "hang") return; // stall until the model timeout fires
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  candidates: [
                    {
                      address: [{ label: "country", value: "中国" }],
                      confidence: 0.5,
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
    });
    const upstreamOrigin = await listen(upstream);
    const server = http.createServer(app);
    t.after(() => {
      server.closeAllConnections();
      server.close();
      upstream.closeAllConnections();
      upstream.close();
    });
    const origin = await listen(server);

    const savedBase = process.env.OPENAI_BASE_URL;
    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_BASE_URL = upstreamOrigin + "/v1";
    process.env.OPENAI_API_KEY = "timeout-test-key";
    t.after(() => {
      if (savedBase === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = savedBase;
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedKey;
    });

    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "timeout-" + randomUUID().slice(0, 8),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];
    const baseHeaders = { cookie, "X-Detective": "web" };

    const image = await sharp({
      create: { width: 64, height: 64, channels: 3, background: "#808080" },
    })
      .jpeg()
      .toBuffer();
    const makeForm = () => {
      const form = new FormData();
      form.append("provider", "openai");
      form.append("model", providers.openai.model);
      form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
      return form;
    };
    const analyze = (signal?: AbortSignal) =>
      fetch(origin + "/api/analyze", {
        method: "POST",
        headers: { ...baseHeaders, "X-Photo-Consent": "confirmed" },
        body: makeForm(),
        signal,
      });

    // Shrink only the 60-minute budget so the boundary can be exercised locally.
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ((ms: number) => {
      return originalTimeout(ms === MODEL_INFERENCE_TIMEOUT_MS ? 120 : ms);
    }) as typeof AbortSignal.timeout;
    let timedOut: Response;
    try {
      timedOut = await analyze();
    } finally {
      AbortSignal.timeout = originalTimeout;
    }
    assert.equal(timedOut.status, 502);
    assert.deepEqual(await timedOut.json(), { error: "模型响应超时，请稍后重试。" });

    // The finally block must have released the single-analysis slot.
    mode = "ok";
    const retry = await analyze();
    assert.equal(retry.status, 200, await retry.text());

    // Explicit cancellation also releases the slot before its timeout.
    mode = "hang";
    const controller = new AbortController();
    const cancelled = analyze(controller.signal);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(cancelled, { name: "AbortError" });
    mode = "ok";
    let afterCancel: Response | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      afterCancel = await analyze();
      if (afterCancel.status === 200) break;
      await afterCancel.text();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(afterCancel?.status, 200);
    await afterCancel?.text();
  },
);

test(
  "analyzePhoto 的浏览器兜底超时使用模型预算并在触发后给出超时文案",
  { timeout: 10_000 },
  async () => {
    const originalTimeout = AbortSignal.timeout;
    const originalFetch = globalThis.fetch;
    const captured: number[] = [];
    AbortSignal.timeout = ((ms: number) => {
      captured.push(ms);
      return originalTimeout(ms === MODEL_CLIENT_TIMEOUT_MS ? 30 : ms);
    }) as typeof AbortSignal.timeout;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("missing signal"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })) as typeof fetch;
    try {
      const result = await analyzePhoto(
        new Blob(["x"], { type: "image/jpeg" }),
        createModel("openai"),
        new AbortController().signal,
      );
      assert.equal(result.error, "模型响应超时，请稍后重试。");
      assert.ok(captured.includes(MODEL_CLIENT_TIMEOUT_MS));
    } finally {
      AbortSignal.timeout = originalTimeout;
      globalThis.fetch = originalFetch;
    }
  },
);
