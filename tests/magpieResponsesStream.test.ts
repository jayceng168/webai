import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";

import { app } from "../server/app.ts";
import {
  PublicError,
  readChatStream,
  readResponsesStream,
  responsesRequestBody,
  responsesStreamLimitBytes,
  streamTransportLimitBytes,
} from "../server/relay.ts";
import type { ThinkingPlan } from "../server/thinking.ts";

const encoder = new TextEncoder();

function sseEvent(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseResponse(payload: string, chunkSize = 17): Response {
  const bytes = encoder.encode(payload);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize)
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      controller.close();
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

const failureMessage =
  "Magpie 返回了失败的 Responses 结果，请检查模型名称、API Key 或切换协议后重试。";
const incompleteMessage = "Magpie 的 Responses 回答未完成，请更换模型或稍后重试。";
const contentFilterMessage =
  "Magpie 因内容过滤未完成回答，请更换照片或模型后重试。";
const invalidFormatMessage =
  "Magpie 返回的数据格式无效，请检查中转是否支持 Responses 协议。";
const tooLargeMessage = "服务商返回的内容过大，无法解析，请更换模型或稍后重试。";

test("responsesRequestBody adds stream only when asked and keeps reasoning.effort", () => {
  const plan: ThinkingPlan = {
    setting: "max",
    options: { reasoning_effort: "max" },
  };
  const plain = responsesRequestBody("m", null, plan, "schema", "ping", true);
  assert.equal("stream" in plain, false);
  assert.deepEqual(plain.reasoning, { effort: "max" });
  assert.equal("max_output_tokens" in plain, false);

  const streamed = responsesRequestBody("m", null, plan, "schema", "ping", true, true);
  assert.equal(streamed.stream, true);
  assert.deepEqual(streamed.reasoning, { effort: "max" });
  assert.equal("max_output_tokens" in streamed, false);
});

test("readResponsesStream joins split UTF-8 deltas, multiline data and CRLF events", async () => {
  const created = {
    type: "response.created",
    response: {
      id: "resp_1",
      model: "jvs-free/gpt-6.1-sol",
      system_fingerprint: "fp_test_safe",
      status: "in_progress",
      output: [],
    },
  };
  const delta = { type: "response.output_text.delta", delta: "北京市朝阳区" };
  const pretty = JSON.stringify(delta, null, 2)
    .split("\n")
    .map((line) => `data: ${line}`)
    .join("\n");
  const completed = {
    type: "response.completed",
    response: {
      id: "resp_1",
      model: "jvs-free/gpt-6.1-sol",
      status: "completed",
      // Deliberately empty: the accumulated deltas are the answer.
      output: [],
    },
  };
  const payload = [
    ": keepalive",
    "",
    sseEvent("response.created", created).replace(/\n/g, "\r\n"),
    pretty + "\n\n",
    sseEvent("response.completed", completed).replace(/\n/g, "\r\n"),
  ].join("");

  // Split every 5 bytes so multi-byte Chinese characters and CRLF pairs are
  // split across reads.
  const result = await readResponsesStream(
    sseResponse(payload, 5),
    "secret-key",
    "Magpie",
    true,
  );
  assert.equal(result.text, "北京市朝阳区");
  assert.equal(result.evidence.reportedModel, "jvs-free/gpt-6.1-sol");
  assert.equal(result.evidence.fingerprint, "fp_test_safe");
  assert.equal(JSON.stringify(result).includes("secret-key"), false);
});

test("readResponsesStream accepts the final response.completed text when no deltas arrive", async () => {
  const payload =
    sseEvent("response.created", {
      type: "response.created",
      response: { model: "jvs-free/gpt-6.1-sol", status: "in_progress" },
    }) +
    sseEvent("response.completed", {
      type: "response.completed",
      response: {
        status: "completed",
        model: "jvs-free/gpt-6.1-sol",
        output: [
          { type: "message", content: [{ type: "output_text", text: "上海浦东新区" }] },
        ],
      },
    });
  const result = await readResponsesStream(
    sseResponse(payload),
    "",
    "Magpie",
    true,
  );
  assert.equal(result.text, "上海浦东新区");
});

test("readResponsesStream accepts a non-SSE JSON response like the old path", async () => {
  const json = JSON.stringify({
    status: "completed",
    model: "jvs-free/gpt-6.1-sol",
    output: [{ type: "message", content: [{ type: "output_text", text: "广州天河" }] }],
  });
  const result = await readResponsesStream(
    new Response(json, { headers: { "content-type": "application/json" } }),
    "",
    "Magpie",
    true,
  );
  assert.equal(result.text, "广州天河");
  assert.equal(result.evidence.reportedModel, "jvs-free/gpt-6.1-sol");

  await assert.rejects(
    readResponsesStream(
      new Response(
        JSON.stringify({
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
        }),
        { headers: { "content-type": "application/json" } },
      ),
      "",
      "Magpie",
      true,
    ),
    (error: unknown) =>
      error instanceof PublicError && error.message === contentFilterMessage,
  );
});

test("readResponsesStream maps failed and incomplete terminals to fixed safe messages", async () => {
  const cases: Array<{ name: string; payload: string; expected: string }> = [
    {
      name: "response.failed",
      payload: sseEvent("response.failed", {
        type: "response.failed",
        response: { status: "failed", error: { message: "SECRET upstream detail" } },
      }),
      expected: failureMessage,
    },
    {
      name: "error event",
      payload: sseEvent("error", { type: "error", message: "SECRET upstream detail" }),
      expected: failureMessage,
    },
    {
      name: "response.incomplete content_filter",
      payload: sseEvent("response.incomplete", {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
        },
      }),
      expected: contentFilterMessage,
    },
    {
      name: "response.incomplete other",
      payload: sseEvent("response.incomplete", {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      }),
      expected: incompleteMessage,
    },
    {
      name: "response.completed incomplete",
      payload: sseEvent("response.completed", {
        type: "response.completed",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
        },
      }),
      expected: contentFilterMessage,
    },
    {
      name: "stream closes without a terminal",
      payload: sseEvent("response.output_text.delta", {
        type: "response.output_text.delta",
        delta: "部分",
      }),
      expected: incompleteMessage,
    },
    {
      name: "malformed event JSON",
      payload: "event: response.output_text.delta\ndata: {not json\n\n",
      expected: invalidFormatMessage,
    },
  ];

  for (const item of cases) {
    await assert.rejects(
      readResponsesStream(sseResponse(item.payload), "secret-key", "Magpie", true),
      (error: unknown) => {
        assert.ok(error instanceof PublicError, item.name);
        assert.equal(error.message, item.expected, item.name);
        assert.equal(error.message.includes("SECRET"), false, item.name);
        return true;
      },
      item.name,
    );
  }
});

test("readResponsesStream aborts a pending read and rejects an already-aborted signal", async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      controller.enqueue(
        encoder.encode(
          sseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            delta: "部分",
          }),
        ),
      );
    },
  });
  assert.ok(streamController);
  const controller = new AbortController();
  const pending = readResponsesStream(
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
    "",
    "Magpie",
    true,
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.equal((error as { name?: string }).name, "AbortError");
    return true;
  });

  const already = new AbortController();
  already.abort();
  await assert.rejects(
    readResponsesStream(
      new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }),
      "",
      "Magpie",
      true,
      { signal: already.signal },
    ),
    (error: unknown) => (error as { name?: string }).name === "AbortError",
  );
});

test("readResponsesStream enforces the response size limit", async () => {
  assert.equal(responsesStreamLimitBytes, 1024 * 1024);
  assert.equal(streamTransportLimitBytes, 16 * responsesStreamLimitBytes);
  const payload = "data: " + "x".repeat(500) + "\n\n";
  await assert.rejects(
    readResponsesStream(sseResponse(payload, 13), "", "Magpie", true, {
      limitBytes: 100,
    }),
    (error: unknown) => error instanceof PublicError && error.message === tooLargeMessage,
  );
  await assert.rejects(
    readResponsesStream(
      new Response(payload, {
        headers: { "content-type": "text/event-stream", "content-length": "999999" },
      }),
      "",
      "Magpie",
      true,
      { limitBytes: 100 },
    ),
    (error: unknown) => error instanceof PublicError && error.message === tooLargeMessage,
  );
});

test("readResponsesStream allows large reasoning SSE frames when the answer stays bounded", async () => {
  const reasoning = "x".repeat(responsesStreamLimitBytes + 4096);
  const payload = [
    sseEvent("response.reasoning_text.delta", {
      type: "response.reasoning_text.delta",
      delta: reasoning,
    }),
    sseEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      delta: "Kyoto Station",
    }),
    sseEvent("response.completed", {
      type: "response.completed",
      response: { status: "completed" },
    }),
  ].join("");
  assert.ok(encoder.encode(payload).byteLength > responsesStreamLimitBytes);
  assert.ok(encoder.encode(payload).byteLength < streamTransportLimitBytes);
  const result = await readResponsesStream(
    sseResponse(payload, 4097),
    "",
    "Magpie",
    true,
  );
  assert.equal(result.text, "Kyoto Station");
  assert.equal(result.evidence.reasoningObserved, true);
});

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test(
  "Magpie Responses-only model: the app sends stream:true and decodes the loopback SSE answer",
  { timeout: 30_000 },
  async (t) => {
    const directory = {
      object: "list",
      data: [
        {
          id: "jvs-free/gpt-6.1-sol",
          object: "model",
          reasoning: true,
          reasoning_levels: ["low", "medium", "high", "max"],
          supported_reasoning_levels: [
            { effort: "low" },
            { effort: "medium" },
            { effort: "high" },
            { effort: "max" },
          ],
          supported_parameters: ["reasoning"],
          native_endpoints: ["/v1/responses"],
        },
      ],
    };
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const mock = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        // Kept as an empty object: the captured request is still appended.
      }
      const path = request.url ?? "";
      requests.push({ path, body });
      if (path.endsWith("/models")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(directory));
        return;
      }
      if (path.endsWith("/responses")) {
        if (body.stream !== true) {
          response.writeHead(400, { "Content-Type": "application/json" });
          response.end(
            JSON.stringify({
              error: {
                code: "stream_required",
                message: "stream=true required",
                type: "invalid_request_error",
              },
            }),
          );
          return;
        }
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        response.write(
          sseEvent("response.created", {
            type: "response.created",
            response: {
              id: "resp_test",
              model: "jvs-free/gpt-6.1-sol",
              status: "in_progress",
              output: [],
            },
          }),
        );
        response.write(
          sseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            delta: "OK",
          }),
        );
        response.end(
          sseEvent("response.completed", {
            type: "response.completed",
            response: {
              id: "resp_test",
              model: "jvs-free/gpt-6.1-sol",
              status: "completed",
              output: [],
            },
          }),
        );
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
        name: "magpie-sse-" + randomUUID().slice(0, 12),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];

    const catalog = await fetch(origin + "/api/models/catalog", {
      method: "POST",
      headers: {
        cookie,
        "X-Detective": "web",
        "Content-Type": "application/json",
        "X-Model-Consent": "catalog",
        "X-Relay-Protocol": "responses",
      },
      body: JSON.stringify({ provider: "magpie" }),
    });
    assert.equal(catalog.status, 200);

    const response = await fetch(origin + "/api/models/check", {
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
        model: "jvs-free/gpt-6.1-sol",
        thinking: "highest",
      }),
    });
    assert.equal(response.status, 200);
    const result = (await response.json()) as Record<string, unknown>;
    assert.equal(result.reportedModel, "jvs-free/gpt-6.1-sol");
    assert.equal(result.thinkingSetting, "max");

    const responses = requests.filter((entry) => entry.path.endsWith("/responses"));
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.body.stream, true);
    assert.equal(responses[0]!.body.model, "jvs-free/gpt-6.1-sol");
    assert.deepEqual(responses[0]!.body.reasoning, { effort: "max" });
  },
);

test("readResponsesStream accepts max_output_tokens incomplete only on text-only preflight", async () => {
  const payload = sseEvent("response.incomplete", {
    type: "response.incomplete",
    response: {
      model: "workbuddy/hy4flash-free",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
    },
  });
  const preflight = await readResponsesStream(sseResponse(payload), "", "Magpie", false);
  assert.equal(preflight.text, "");
  assert.equal(preflight.evidence.reportedModel, "workbuddy/hy4flash-free");

  const filterPayload = sseEvent("response.incomplete", {
    type: "response.incomplete",
    response: {
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
    },
  });
  await assert.rejects(
    readResponsesStream(sseResponse(filterPayload), "", "Magpie", false),
    (error: unknown) => error instanceof PublicError && error.message === contentFilterMessage,
  );
});

test("readChatStream handles split UTF-8 SSE chunks, CRLF, JSON fallback and safe errors", async () => {
  const sse = [
    ": keepalive",
    "",
    `data: ${JSON.stringify({ model: "12zx-0-06/gpt-6.3-astra", system_fingerprint: "fp_chat", choices: [{ delta: { reasoning_content: "思考中" }, finish_reason: null }] })}`.replace(/\n/g, "\r\n"),
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { content: "北京" }, finish_reason: null }] })}`,
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { content: [{ type: "text", text: "海淀" }] }, finish_reason: "stop" }] })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\r\n");
  const result = await readChatStream(sseResponse(sse, 5), "secret-key", "Magpie", true);
  assert.equal(result.text, "北京海淀");
  assert.equal(result.evidence.reportedModel, "12zx-0-06/gpt-6.3-astra");
  assert.equal(result.evidence.fingerprint, "fp_chat");

  const jsonResp = new Response(
    JSON.stringify({
      model: "workbuddy-ai/deepseek-v4.1-flash",
      choices: [{ message: { content: "杭州西湖" } }],
    }),
    { headers: { "content-type": "application/json" } },
  );
  const jsonResult = await readChatStream(jsonResp, "", "Magpie", true);
  assert.equal(jsonResult.text, "杭州西湖");

  await assert.rejects(
    readChatStream(
      sseResponse(`data: ${JSON.stringify({ error: { message: "SECRET detail" } })}\n\n`),
      "secret-key",
      "Magpie",
      true,
    ),
    (error: unknown) =>
      error instanceof PublicError && !error.message.includes("SECRET"),
  );

  await assert.rejects(
    readChatStream(
      sseResponse(`data: ${JSON.stringify({ choices: [{ delta: { content: "半截" }, finish_reason: null }] })}\n\n`),
      "",
      "Magpie",
      true,
    ),
    (error: unknown) => error instanceof PublicError && error.message.includes("未完成"),
  );

  await assert.rejects(
    readChatStream(
      sseResponse(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "content_filter" }] })}\n\n`),
      "",
      "Magpie",
      true,
    ),
    (error: unknown) => error instanceof PublicError && error.message.includes("内容过滤"),
  );
});
