import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import sharp from "sharp";

import { app } from "../server/app.ts";
import {
  detectionText,
  detectRelayProtocols,
  isValidChatCompletionResponse,
  isValidResponsesResponse,
  usesMaxCompletionTokens,
} from "../server/discovery.ts";

type Recorded = {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  raw: string;
};

async function listen(server: http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const candidateText = JSON.stringify({
  candidates: [
    {
      address: [{ label: "country", value: "中国 (China)" }],
      confidence: 0.6,
      gps: { lat: 30.25, lng: 120.19 },
      reasoning: "测试用候选地点。",
    },
  ],
});

const chatOk = { choices: [{ message: { content: candidateText } }] };
const responsesOk = {
  output: [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: candidateText }],
    },
  ],
};

test("protocol response validators accept only the real response shapes", () => {
  assert.equal(isValidChatCompletionResponse(chatOk), true);
  assert.equal(
    isValidChatCompletionResponse({
      choices: [{ message: { content: [{ type: "text", text: "OK" }] } }],
    }),
    true,
  );
  for (const bad of [
    null,
    {},
    { error: { message: "x" } },
    { choices: [] },
    { choices: [{ message: { content: "" } }] },
    { choices: [{ message: { content: 42 } }] },
    responsesOk,
  ]) {
    assert.equal(isValidChatCompletionResponse(bad), false);
  }
  assert.equal(isValidResponsesResponse(responsesOk), true);
    assert.equal(isValidResponsesResponse({ output_text: "OK" }), true);
    assert.equal(isValidResponsesResponse({ output: "OK" }), true);
  for (const bad of [
    null,
    {},
    { error: { message: "x" } },
    { status: "failed", output: [] },
    { ...responsesOk, status: "incomplete" },
    chatOk,
  ]) {
    assert.equal(isValidResponsesResponse(bad), false);
  }
  assert.equal(usesMaxCompletionTokens("gpt-5.4"), true);
  assert.equal(usesMaxCompletionTokens("openai/gpt-5.4"), true);
  assert.equal(usesMaxCompletionTokens("gpt-4o"), false);
  assert.equal(usesMaxCompletionTokens("relay-capable"), false);
});

test(
  "POST /api/models/detect probes both protocols once and authorizes only usable winners",
  { timeout: 30_000 },
  async (t) => {
    const requests: Recorded[] = [];
    let redirectHits = 0;
    const sentinel = "DISCOVERY_UPSTREAM_SECRET_TEXT";
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // invalid JSON is still recorded for the assertions
      }
      const path = request.url ?? "";
      requests.push({ path, headers: request.headers, body, raw });
      if (path === "/redirect-target") {
        redirectHits++;
        response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
        return;
      }
      if (path === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            data: [
              {
                id: "relay-capable",
                supported_reasoning_efforts: ["low", "high", "ultra"],
              },
              { id: "relay-both" },
              { id: "relay-chat-only" },
              { id: "relay-responses-only" },
              { id: "relay-none" },
              { id: "relay-403" },
              { id: "relay-html" },
              { id: "relay-redirect" },
              { id: "relay-fail" },
              { id: "bad id" },
              { id: "relayv1:spoof--relay-0123456789abcdef" },
              { id: "contains-relay-user-key" },
            ],
          }),
        );
        return;
      }

      const chat = path === "/v1/chat/completions";
      const responses = path === "/v1/responses";
      if (!chat && !responses) {
        response.writeHead(404).end();
        return;
      }
      const model = String(body.model ?? "");

      if (model === "relay-403") {
        response.writeHead(403, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            error: { code: "model_not_allowed", message: sentinel },
          }),
        );
        return;
      }
      if (model === "relay-html") {
        response.writeHead(200, { "Content-Type": "text/html" }).end(
          `<html>${sentinel}</html>`,
        );
        return;
      }
      if (model === "relay-redirect" && chat) {
        response.writeHead(302, { Location: "/redirect-target" }).end();
        return;
      }
      if (model === "relay-fail") {
        response.writeHead(chat ? 500 : 401, {
          "Content-Type": "application/json",
        }).end(JSON.stringify({ error: { message: sentinel } }));
        return;
      }
      if (model === "relay-chat-only" && responses) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ ok: true }),
        );
        return;
      }
      if (model === "relay-responses-only" && chat) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify(responsesOk),
        );
        return;
      }
      if (model === "relay-none" || model === "relay-redirect") {
        if (model === "relay-none") {
          response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
          return;
        }
      }

      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify(chat ? chatOk : responsesOk),
      );
    });

    const oldEnv = {
      base: process.env.COMPATIBLE_BASE_URL,
      key: process.env.COMPATIBLE_API_KEY,
    };
    process.env.COMPATIBLE_BASE_URL = "";
    process.env.COMPATIBLE_API_KEY = "site-key-sentinel";
    const upstream = await listen(mock);
    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mock.close();
      mock.closeAllConnections();
      if (oldEnv.base === undefined) delete process.env.COMPATIBLE_BASE_URL;
      else process.env.COMPATIBLE_BASE_URL = oldEnv.base;
      if (oldEnv.key === undefined) delete process.env.COMPATIBLE_API_KEY;
      else process.env.COMPATIBLE_API_KEY = oldEnv.key;
    });
    const origin = await listen(server);
    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({ name: "检测测试", password: "temporary-password" }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];

    const headers = {
      cookie,
      "X-Detective": "web",
      "Content-Type": "application/json",
      "X-Model-Consent": "detect",
      "X-Provider-Base-URL": upstream,
      "X-Provider-Key": "relay-user-key",
      "X-Relay-Protocol": "chat",
    };
    const detect = (model: string, overrides: Record<string, string> = {}) =>
      fetch(origin + "/api/models/detect", {
        method: "POST",
        headers: { ...headers, ...overrides },
        body: JSON.stringify({ provider: "compatible", model }),
      });
    const detectAndCount = async (
      model: string,
      overrides: Record<string, string> = {},
    ) => {
      const before = requests.length;
      const response = await detect(model, overrides);
      const report = (await response.json()) as {
        results: Array<{
          protocol: string;
          ok: boolean;
          durationMs: number;
          error?: string;
        }>;
        recommended: string | null;
      };
      assert.equal(response.status, 200);
      assert.equal(requests.length - before, 2, "detect makes exactly one probe per protocol");
      assert.deepEqual(report.results.map((item) => item.protocol), [
        "chat",
        "responses",
      ]);
      for (const item of report.results) {
        assert.equal(typeof item.durationMs, "number");
        assert(item.durationMs >= 1);
      }
      return report;
    };

    assert.equal((await detect("relay-capable", { cookie: "" })).status, 401);
    assert.equal(
      (await detect("relay-capable", { "X-Model-Consent": "check" })).status,
      403,
    );
    retry: {
      for (const [label, init] of [
        ["extra field", { provider: "compatible", model: "relay-capable", extra: 1 }],
        ["wrong provider", { provider: "openai", model: "relay-capable" }],
        ["missing model", { provider: "compatible" }],
        ["reserved model", { provider: "compatible", model: "relayv1:spoof" }],
      ] as const) {
        const response = await fetch(origin + "/api/models/detect", {
          method: "POST",
          headers,
          body: JSON.stringify(init),
        });
        assert.equal(response.status, 400, label);
      }
      const missingKey = await detect("relay-capable", {
        "X-Provider-Key": "",
      });
      assert.equal(missingKey.status, 400);
      const badProtocol = await detect("relay-capable", {
        "X-Relay-Protocol": "bogus",
      });
      assert.equal(badProtocol.status, 400);
      assert.equal(requests.length, 0);
      break retry;
    }
    assert.equal((await detect("relay-capable")).status, 400, "not selectable before catalog");
    assert.equal(requests.length, 0);

    const catalogResponse = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: { ...headers, "X-Model-Consent": "catalog" },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(catalogResponse.status, 200);
    const catalog = (await catalogResponse.json()) as {
      models: string[];
      capabilities?: Record<string, unknown>;
    };
    assert(catalog.models.includes("relay-capable"));
    assert.equal(catalog.models.includes("bad id"), false);
    assert.equal(catalog.models.includes("contains-relay-user-key"), false);
    assert.equal(
      catalog.models.some((name) => name.startsWith("relayv1:")),
      false,
    );
    assert.deepEqual(catalog.capabilities?.["relay-capable"], {
      efforts: ["low", "high"],
    });
    assert.equal("relay-both" in (catalog.capabilities ?? {}), false);

    const image = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 90, g: 110, b: 120 },
      },
    })
      .jpeg()
      .toBuffer();
    const analyzeCapable = async (protocol: "chat" | "responses") => {
      const form = new FormData();
      form.append("provider", "compatible");
      form.append("model", "relay-capable");
      form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
      const response = await fetch(origin + "/api/analyze", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "X-Photo-Consent": "confirmed",
          "X-Provider-Base-URL": upstream,
          "X-Provider-Key": "relay-user-key",
          "X-Relay-Protocol": protocol,
        },
        body: form,
      });
      return response;
    };

    // Capability is applied to a real Chat photo request (highest allowed effort).
    let before = requests.length;
    const chatAnalyze = await analyzeCapable("chat");
    assert.equal(chatAnalyze.status, 200);
    assert.equal(requests.length, before + 1);
    assert.equal(
      (requests[before].body as Record<string, unknown>).reasoning_effort,
      "high",
    );

    const capable = await detectAndCount("relay-capable");
    assert.equal(capable.results.every((item) => item.ok), true);
    assert.equal(capable.recommended, "chat");
    const chatProbe = requests[requests.length - 2];
    assert.equal(chatProbe.path, "/v1/chat/completions");
    assert.equal(chatProbe.headers.authorization, "Bearer relay-user-key");
    assert.deepEqual(chatProbe.body, {
      model: "relay-capable",
      max_tokens: 16,
      messages: [{ role: "user", content: detectionText }],
    });
    const responsesProbe = requests[requests.length - 1];
    assert.equal(responsesProbe.path, "/v1/responses");
    assert.equal(responsesProbe.body.model, "relay-capable");
    assert.equal(responsesProbe.body.store, false);
    assert.equal(responsesProbe.body.max_output_tokens, 16);
    assert.deepEqual(responsesProbe.body.input, [
      { role: "user", content: [{ type: "input_text", text: detectionText }] },
    ]);
    assert.equal("image" in responsesProbe.body, false);
    assert.equal("messages" in responsesProbe.body, false);

    // A successful detection authorizes the winner protocol for the selected
    // model and carries the already-declared capability into that protocol.
    before = requests.length;
    const responseCheck = await fetch(origin + "/api/models/check", {
      method: "POST",
      headers: {
        ...headers,
        "X-Model-Consent": "check",
        "X-Relay-Protocol": "responses",
      },
      body: JSON.stringify({ provider: "compatible", model: "relay-capable" }),
    });
    assert.equal(responseCheck.status, 200);

    // Both usable: choosing Responses as current recommends Responses.
    const bothAsResponses = await detectAndCount("relay-capable", {
      "X-Relay-Protocol": "responses",
    });
    assert.equal(bothAsResponses.results.every((item) => item.ok), true);
    assert.equal(bothAsResponses.recommended, "responses");

    const chatOnly = await detectAndCount("relay-chat-only");
    assert.deepEqual(chatOnly.results.map((item) => item.ok), [true, false]);
    assert.equal(chatOnly.recommended, "chat");
    assert(chatOnly.results[1].error);

    // Cannot use the Responses protocol's directory before a successful detect.
    assert.equal(
      (
        await fetch(origin + "/api/models/check", {
          method: "POST",
          headers: {
            ...headers,
            "X-Model-Consent": "check",
            "X-Relay-Protocol": "responses",
          },
          body: JSON.stringify({
            provider: "compatible",
            model: "relay-responses-only",
          }),
        })
      ).status,
      400,
    );
    const responsesOnly = await detectAndCount("relay-responses-only");
    assert.deepEqual(responsesOnly.results.map((item) => item.ok), [false, true]);
    assert.equal(responsesOnly.recommended, "responses");
    assert.equal(
      (
        await fetch(origin + "/api/models/check", {
          method: "POST",
          headers: {
            ...headers,
            "X-Model-Consent": "check",
            "X-Relay-Protocol": "responses",
          },
          body: JSON.stringify({
            provider: "compatible",
            model: "relay-responses-only",
          }),
        })
      ).status,
      200,
    );

    const none = await detectAndCount("relay-none");
    assert.deepEqual(none.results.map((item) => item.ok), [false, false]);
    assert.equal(none.recommended, null);
    assert.equal(
      (
        await fetch(origin + "/api/models/check", {
          method: "POST",
          headers: {
            ...headers,
            "X-Model-Consent": "check",
            "X-Relay-Protocol": "responses",
          },
          body: JSON.stringify({ provider: "compatible", model: "relay-none" }),
        })
      ).status,
      400,
    );

    const denied = await detectAndCount("relay-403");
    assert.equal(denied.recommended, null);
    assert.match(denied.results[0].error ?? "", /该模型被权限策略拒绝/);
    assert.match(denied.results[1].error ?? "", /Responses/);
    assert.equal(JSON.stringify(denied).includes(sentinel), false);
    const html = await detectAndCount("relay-html");
    assert.match(html.results[0].error ?? "", /不是有效 JSON/);
    assert.equal(JSON.stringify(html).includes(sentinel), false);
    const failed = await detectAndCount("relay-fail");
    assert.match(failed.results[0].error ?? "", /HTTP 500/);
    assert.match(failed.results[1].error ?? "", /HTTP 401/);
    assert.equal(JSON.stringify(failed).includes(sentinel), false);
    const redirected = await detectAndCount("relay-redirect");
    assert.equal(redirected.recommended, "responses");
    assert.match(redirected.results[0].error ?? "", /不会跟随重定向/);
    assert.equal(redirectHits, 0);

    // The analyze route also receives the declared highest effort after a
    // protocol-switch authorization (no protocol guessing from the client).
    before = requests.length;
    const analyzed = await analyzeCapable("responses");
    assert.equal(analyzed.status, 200);
    assert.equal(requests.length, before + 1);
    assert.deepEqual(
      (requests[before].body as Record<string, unknown>).reasoning,
      { effort: "high" },
    );

    // Known modern OpenAI reasoning models need max_completion_tokens in the
    // Chat preflight contract; classic names keep the broadly accepted field.
    before = requests.length;
    const modernReport = await detectAndCount("gpt-5.4");
    assert.equal(modernReport.results.every((item) => item.ok), true);
    assert.equal(modernReport.recommended, "chat");
    const modernChatProbe = requests[before];
    assert.equal(modernChatProbe.path, "/v1/chat/completions");
    assert.equal(modernChatProbe.body.max_completion_tokens, 16);
    assert.equal("max_tokens" in modernChatProbe.body, false);
    const modernCheck = await fetch(origin + "/api/models/check", {
      method: "POST",
      headers: { ...headers, "X-Model-Consent": "check" },
      body: JSON.stringify({ provider: "compatible", model: "gpt-5.4" }),
    });
    assert.equal(modernCheck.status, 200);
    assert.equal(requests.length, before + 3);
    assert.equal(requests[requests.length - 1].body.max_completion_tokens, 16);
    assert.equal("max_tokens" in requests[requests.length - 1].body, false);
  },
);

test("detectRelayProtocols times out both probes without retrying", { timeout: 10_000 }, async (t) => {
  const hits: string[] = [];
  const mock = http.createServer((request) => {
    hits.push(request.url ?? "");
    // Intentionally never respond: per-probe timeout must settle.
  });
  const upstream = await listen(mock);
  t.after(() => {
    mock.close();
    mock.closeAllConnections();
  });
  const report = await detectRelayProtocols({
    baseUrl: upstream,
    model: "timeout-model",
    key: "timeout-key",
    signal: new AbortController().signal,
    timeoutMs: 50,
  });
  assert.deepEqual(report.results.map((item) => item.ok), [false, false]);
  assert.match(report.results[0].error ?? "", /协议检测超时/);
  assert.match(report.results[1].error ?? "", /协议检测超时/);
  assert.equal(report.recommended, null);
  assert.deepEqual(hits, ["/chat/completions", "/responses"]);
});

test(
  "explicit cancel ends a waiting tracked detect and releases slots for the next analysis",
  { timeout: 20_000 },
  async (t) => {
    const requests: Recorded[] = [];
    let releaseFirstHit!: () => void;
    const firstHit = new Promise<void>((resolve) => {
      releaseFirstHit = resolve;
    });
    let hold = true;
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // recorded for assertions
      }
      const path = request.url ?? "";
      requests.push({ path, headers: request.headers, body, raw });
      if (path === "/v1/models") {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ data: [{ id: "cancel-model" }] }));
        return;
      }
      if (path === "/v1/chat/completions" && body.model === "cancel-model" && hold) {
        releaseFirstHit();
        // Leave this request pending until the tracked test run is cancelled.
        return;
      }
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(path === "/v1/responses" ? responsesOk : chatOk));
    });
    const oldEnv = {
      base: process.env.COMPATIBLE_BASE_URL,
      key: process.env.COMPATIBLE_API_KEY,
    };
    process.env.COMPATIBLE_BASE_URL = "";
    process.env.COMPATIBLE_API_KEY = "";
    const upstream = await listen(mock);
    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mock.close();
      mock.closeAllConnections();
      if (oldEnv.base === undefined) delete process.env.COMPATIBLE_BASE_URL;
      else process.env.COMPATIBLE_BASE_URL = oldEnv.base;
      if (oldEnv.key === undefined) delete process.env.COMPATIBLE_API_KEY;
      else process.env.COMPATIBLE_API_KEY = oldEnv.key;
    });
    const origin = await listen(server);
    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({ name: "取消测试", password: "temporary-password" }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];
    const relayHeaders = {
      cookie,
      "X-Detective": "web",
      "Content-Type": "application/json",
      "X-Provider-Base-URL": upstream,
      "X-Provider-Key": "relay-user-key",
      "X-Relay-Protocol": "chat",
    };
    const catalog = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: { ...relayHeaders, "X-Model-Consent": "catalog" },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(catalog.status, 200);

    const runId = randomUUID();
    const pendingDetect = fetch(origin + "/api/models/detect", {
      method: "POST",
      headers: {
        ...relayHeaders,
        "X-Model-Consent": "detect",
        "X-Test-Run": runId,
      },
      body: JSON.stringify({ provider: "compatible", model: "cancel-model" }),
    });
    await firstHit;
    const running = await fetch(origin + `/api/test-runs/${runId}`, {
      headers: { cookie, "X-Detective": "web" },
    });
    assert.equal(running.status, 200);
    assert.equal(((await running.json()) as { state: string }).state, "running");

    const cancelled = await fetch(origin + `/api/test-runs/${runId}/cancel`, {
      method: "POST",
      headers: { cookie, "X-Detective": "web" },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(((await cancelled.json()) as { state: string }).state, "cancelled");
    const firstOutcome = await Promise.race([
      pendingDetect.then((response) => response.status),
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 1500)),
    ]);
    assert.equal(firstOutcome, 499, "the original POST must not hang after cancel");
    const afterCancel = await fetch(origin + `/api/test-runs/${runId}`, {
      headers: { cookie, "X-Detective": "web" },
    });
    assert.equal(((await afterCancel.json()) as { state: string }).state, "cancelled");

    hold = false;
    const image = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 80, g: 100, b: 120 },
      },
    })
      .jpeg()
      .toBuffer();
    const form = new FormData();
    form.append("provider", "compatible");
    form.append("model", "cancel-model");
    form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
    const afterAnalyze = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: {
        cookie,
        "X-Detective": "web",
        "X-Photo-Consent": "confirmed",
        "X-Provider-Base-URL": upstream,
        "X-Provider-Key": "relay-user-key",
        "X-Relay-Protocol": "chat",
      },
      body: form,
    });
    assert.equal(afterAnalyze.status, 200, "cancelled request must release its concurrency slot");
  },
);

test(
  "a probe timeout while reading a response body is reported as timeout, not oversize",
  { timeout: 10_000 },
  async (t) => {
    const hits: string[] = [];
    const mock = http.createServer((request, response) => {
      hits.push(request.url ?? "");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"output":');
    });
    const upstream = await listen(mock);
    t.after(() => {
      mock.close();
      mock.closeAllConnections();
    });
    const report = await detectRelayProtocols({
      baseUrl: upstream,
      model: "stalled-body",
      key: "stalled-key",
      signal: new AbortController().signal,
      timeoutMs: 50,
    });
    assert.deepEqual(report.results.map((item) => item.ok), [false, false]);
    for (const result of report.results) {
      assert.match(result.error ?? "", /协议检测超时/);
      assert.doesNotMatch(result.error ?? "", /过大/);
    }
    assert.equal(report.recommended, null);
    assert.deepEqual(hits, ["/chat/completions", "/responses"]);
  },
);
