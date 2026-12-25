import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";

import { app } from "../server/app.ts";

// Wire contract checked against the installed Magpie v0.1.7030 (local
// magpie.exe FileVersion 0.1.7030), tag v0.1.7030 at
// f16355b9d82da112e3c24538a276c41286f6d64c:
// - internal/gateway/chat.go: cRequest.ReasoningEffort `json:"reasoning_effort"`;
//   chatEffort reads reasoning_effort first, and outbound Chat writes
//   out["reasoning_effort"] = r.Effort.
// - internal/gateway/responses.go: rRequest.Reasoning.Effort
//   `json:"reasoning"`; outbound Responses writes
//   out["reasoning"] = {"effort": effort, "summary": "auto"}.
// These loopback captures pin the app's emitted JSON for both protocols.

type Captured = {
  method: string;
  path: string;
  body: Record<string, unknown>;
};

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const directory = {
  object: "list",
  data: [
    {
      id: "workbuddy-ai/deepseek-v4.1-flash",
      object: "model",
      reasoning: true,
      reasoning_levels: ["none", "low", "high", "max"],
      supported_reasoning_levels: [
        { effort: "none" },
        { effort: "low" },
        { effort: "high" },
        { effort: "max" },
      ],
      supported_parameters: ["tools", "tool_choice", "reasoning"],
      native_endpoints: ["/v1/chat/completions"],
    },
    {
      id: "12zx/gpt-6.2-sol",
      object: "model",
      reasoning: true,
      reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
      supported_reasoning_levels: [
        { effort: "low" },
        { effort: "medium" },
        { effort: "high" },
        { effort: "xhigh" },
        { effort: "max" },
      ],
      supported_parameters: ["tools", "tool_choice", "reasoning"],
      native_endpoints: ["/v1/chat/completions", "/v1/responses"],
    },
  ],
};

test(
  "Magpie loopback requests use reasoning_effort for Chat and reasoning.effort for Responses, including max",
  { timeout: 30_000 },
  async (t) => {
    const requests: Captured[] = [];
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      if (raw) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // Recorded as {} so the request itself still appears in assertions.
        }
      }
      const path = request.url ?? "";
      requests.push({ method: request.method ?? "", path, body });
      if (path.endsWith("/models")) {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(directory));
        return;
      }
      if (path.endsWith("/chat/completions")) {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ choices: [] }));
        return;
      }
      if (path.endsWith("/responses")) {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ object: "response", status: "completed", output: [] }));
        return;
      }
      response.writeHead(404).end("{}");
    });

    const oldEnv = {
      base: process.env.MAGPIE_BASE_URL,
      key: process.env.MAGPIE_API_KEY,
    };
    const upstream = await listen(mock);
    // Point Magpie at the loopback mock only; no real credentials are used.
    process.env.MAGPIE_BASE_URL = upstream + "/v1";
    delete process.env.MAGPIE_API_KEY;

    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mock.close();
      mock.closeAllConnections();
      if (oldEnv.base === undefined) delete process.env.MAGPIE_BASE_URL;
      else process.env.MAGPIE_BASE_URL = oldEnv.base;
      if (oldEnv.key === undefined) delete process.env.MAGPIE_API_KEY;
      else process.env.MAGPIE_API_KEY = oldEnv.key;
    });
    const origin = await listen(server);

    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "magpie-wire-" + randomUUID().slice(0, 12),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];

    const catalog = (protocol: "chat" | "responses") =>
      fetch(origin + "/api/models/catalog", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "Content-Type": "application/json",
          "X-Model-Consent": "catalog",
          "X-Relay-Protocol": protocol,
        },
        body: JSON.stringify({ provider: "magpie" }),
      });
    const check = (body: Record<string, unknown>, protocol: "chat" | "responses") =>
      fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "Content-Type": "application/json",
          "X-Model-Consent": "check",
          "X-Relay-Protocol": protocol,
        },
        body: JSON.stringify(body),
      });

    // ---- Chat Completions: highest and explicit max both send root reasoning_effort.
    let response = await catalog("chat");
    assert.equal(response.status, 200);
    requests.length = 0;

    response = await check(
      {
        provider: "magpie",
        model: "workbuddy-ai/deepseek-v4.1-flash",
        thinking: "highest",
      },
      "chat",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      thinkingSetting: "max",
      resolvedThinkingSetting: "max",
      thinkingSource: "declared",
      thinkingChoice: "highest",
      thinkingVerified: false,
    });
    assert.equal(requests.length, 1);
    const chatHighest = requests[0]!;
    assert.equal(chatHighest.method, "POST");
    assert.equal(chatHighest.path, "/v1/chat/completions");
    assert.equal(chatHighest.body.model, "workbuddy-ai/deepseek-v4.1-flash");
    assert.equal(chatHighest.body.reasoning_effort, "max");
    assert.equal(chatHighest.body.stream, true);
    // Exactly one carrier is sent. No Responses-shaped reasoning object, no
    // budget/thinking switch, and no time/performance instruction is added.
    assert.deepEqual(Object.keys(chatHighest.body).sort(), [
      "messages",
      "model",
      "reasoning_effort",
      "stream",
    ]);
    for (const field of [
      "reasoning",
      "thinking",
      "thinking_budget",
      "output_config",
      "max_tokens",
      "max_completion_tokens",
    ]) {
      assert.equal(field in chatHighest.body, false, `unexpected Chat field ${field}`);
    }

    requests.length = 0;
    response = await check(
      {
        provider: "magpie",
        model: "workbuddy-ai/deepseek-v4.1-flash",
        thinking: "max",
      },
      "chat",
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).thinkingChoice, "max");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.path, "/v1/chat/completions");
    // Explicit max is not transformed: it is the same Chat JSON as highest.
    assert.deepEqual(requests[0]!.body, chatHighest.body);

    // ---- Responses: highest and explicit max both send reasoning.effort.
    response = await catalog("responses");
    assert.equal(response.status, 200);
    requests.length = 0;

    response = await check(
      {
        provider: "magpie",
        model: "12zx/gpt-6.2-sol",
        thinking: "highest",
      },
      "responses",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      thinkingSetting: "max",
      resolvedThinkingSetting: "max",
      thinkingSource: "declared",
      thinkingChoice: "highest",
      thinkingVerified: false,
    });
    assert.equal(requests.length, 1);
    const responsesHighest = requests[0]!;
    assert.equal(responsesHighest.method, "POST");
    assert.equal(responsesHighest.path, "/v1/responses");
    assert.equal(responsesHighest.body.model, "12zx/gpt-6.2-sol");
    assert.deepEqual(responsesHighest.body.reasoning, { effort: "max" });
    assert.equal(responsesHighest.body.stream, true);
    assert.deepEqual(Object.keys(responsesHighest.body).sort(), [
      "input",
      "model",
      "reasoning",
      "store",
      "stream",
    ]);
    for (const field of [
      "reasoning_effort",
      "thinking",
      "thinking_budget",
      "output_config",
      "max_output_tokens",
      "max_tokens",
    ]) {
      assert.equal(field in responsesHighest.body, false, `unexpected Responses field ${field}`);
    }

    requests.length = 0;
    response = await check(
      {
        provider: "magpie",
        model: "12zx/gpt-6.2-sol",
        thinking: "max",
      },
      "responses",
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).thinkingChoice, "max");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.path, "/v1/responses");
    // Explicit max is not transformed: it is the same Responses JSON as highest.
    assert.deepEqual(requests[0]!.body, responsesHighest.body);
  },
);

test(
  "Magpie without a declared effort sends provider default; explicit unsupported effort is rejected",
  { timeout: 30_000 },
  async (t) => {
    const requests: Captured[] = [];
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const path = request.url ?? "";
      requests.push({ method: request.method ?? "", path, body });
      if (path.endsWith("/chat/completions")) {
        if (body.stream !== true) {
          response.writeHead(400, { "Content-Type": "application/json" }).end(
            JSON.stringify({ error: { code: "stream_required", message: "stream=true required" } }),
          );
          return;
        }
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        response.write(
          `data: ${JSON.stringify({ id: "cmpl_1", model: body.model, choices: [{ delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
        );
        response.write(
          `data: ${JSON.stringify({ id: "cmpl_1", model: body.model, choices: [{ delta: { content: "OK" }, finish_reason: null }] })}\n\n`,
        );
        response.write(
          `data: ${JSON.stringify({ id: "cmpl_1", model: body.model, choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        );
        response.end("data: [DONE]\n\n");
        return;
      }
      if (path.endsWith("/responses")) {
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" }).end([
          "event: response.incomplete",
          `data: ${JSON.stringify({ type: "response.incomplete", response: { model: body.model, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } })}`,
          "",
        ].join("\n"));
        return;
      }
      response.writeHead(404).end("{}");
    });

    const oldEnv = {
      base: process.env.MAGPIE_BASE_URL,
      key: process.env.MAGPIE_API_KEY,
    };
    const upstream = await listen(mock);
    process.env.MAGPIE_BASE_URL = upstream + "/v1";
    delete process.env.MAGPIE_API_KEY;
    const server = http.createServer(app);
    t.after(() => {
      server.close();
      server.closeAllConnections();
      mock.close();
      mock.closeAllConnections();
      if (oldEnv.base === undefined) delete process.env.MAGPIE_BASE_URL;
      else process.env.MAGPIE_BASE_URL = oldEnv.base;
      if (oldEnv.key === undefined) delete process.env.MAGPIE_API_KEY;
      else process.env.MAGPIE_API_KEY = oldEnv.key;
    });
    const origin = await listen(server);

    const registered = await fetch(origin + "/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Detective": "web" },
      body: JSON.stringify({
        name: "magpie-p-" + randomUUID().slice(0, 10),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];

    // No /api/models/catalog call beforehand: dynamic DeepSeek route has no
    // confirmed effort policy, so automatic means provider default and sends
    // no reasoning field. Explicit highest/max must fail before upstream I/O.
    let response = await fetch(origin + "/api/models/check", {
      method: "POST",
      headers: {
        cookie,
        "X-Detective": "web",
        "Content-Type": "application/json",
        "X-Model-Consent": "check",
        "X-Relay-Protocol": "chat",
      },
      body: JSON.stringify({
        provider: "magpie",
        model: "workbuddy-ai/deepseek-v4.1-flash",
      }),
    });
    assert.equal(response.status, 200);
    const preflight = (await response.json()) as Record<string, unknown>;
    assert.equal(preflight.reportedModel, "workbuddy-ai/deepseek-v4.1-flash");
    assert.equal("reasoning_effort" in requests.at(-1)!.body, false);
    assert.equal(requests.at(-1)!.body.stream, true);
    assert.equal("reasoning_effort" in requests.at(-1)!.body, false);
    const beforeRejectedChoice = requests.length;
    for (const thinking of ["highest", "max"]) {
      const rejected = await fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "Content-Type": "application/json",
          "X-Model-Consent": "check",
          "X-Relay-Protocol": "chat",
        },
        body: JSON.stringify({
          provider: "magpie",
          model: "workbuddy-ai/deepseek-v4.1-flash",
          thinking,
        }),
      });
      assert.equal(rejected.status, 400);
    }
    assert.equal(requests.length, beforeRejectedChoice);

    // Text-only preflight hitting max_output_tokens on a Responses reasoning model succeeds.
    response = await fetch(origin + "/api/models/check", {
      method: "POST",
      headers: {
        cookie,
        "X-Detective": "web",
        "Content-Type": "application/json",
        "X-Model-Consent": "check",
        "X-Relay-Protocol": "responses",
      },
      body: JSON.stringify({
        provider: "magpie",
        model: "workbuddy/hy4flash-free",
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      reportedModel: "workbuddy/hy4flash-free",
    });
    assert.equal(requests.at(-1)!.body.max_output_tokens, 16);
    assert.equal(requests.at(-1)!.body.stream, true);
  },
);
