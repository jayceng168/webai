import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import sharp from "sharp";
import {
  PublicError,
  readAnthropicStream,
  readGeminiStream,
} from "../server/relay.ts";
import { providers } from "../server/catalog.ts";

function sseResponse(events: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of events) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

async function listen(server: http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

test("readAnthropicStream 解析 SSE（含 thinking 标记）、回退 JSON、拦截截断与错误事件", async () => {
  const res = sseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5"}}\n\n',
    'event: ping\ndata: {"type":"ping"}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"secret reasoning"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"text","text":"{"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\"ok\\":true}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  const out = await readAnthropicStream(res, "sk-secret", true);
  assert.equal(out.text, '{"ok":true}');
  assert.equal(out.evidence.reportedModel, "claude-sonnet-4-5");
  assert.equal(out.evidence.reasoningObserved, true);

  // Plain JSON fallback
  const jsonRes = new Response(
    JSON.stringify({
      model: "claude-sonnet-4-5",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: '{"ok":true}' },
      ],
    }),
    { headers: { "content-type": "application/json" } },
  );
  const fallback = await readAnthropicStream(jsonRes, "sk-secret", true);
  assert.equal(fallback.text, '{"ok":true}');
  assert.equal(fallback.evidence.reasoningObserved, true);

  // Truncated stream
  await assert.rejects(
    () =>
      readAnthropicStream(
        sseResponse([
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{"}}\n\n',
        ]),
        "sk-secret",
        true,
      ),
    (err: unknown) => err instanceof PublicError && /未完成/.test(err.message),
  );

  // Refusal
  await assert.rejects(
    () =>
      readAnthropicStream(
        sseResponse([
          'data: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ]),
        "sk-secret",
        true,
      ),
    (err: unknown) => err instanceof PublicError && /内容过滤/.test(err.message),
  );

  // Upstream error event must not leak raw message
  await assert.rejects(
    () =>
      readAnthropicStream(
        sseResponse([
          'data: {"type":"error","error":{"message":"sk-secret leaked"}}\n\n',
        ]),
        "sk-secret",
        true,
      ),
    (err: unknown) =>
      err instanceof PublicError &&
      !err.message.includes("sk-secret") &&
      /失败/.test(err.message),
  );
});

test("readGeminiStream 解析 SSE（忽略 thought 文本并记录思考标记）、回退 JSON、拦截截断与拦截内容过滤", async () => {
  const res = sseResponse([
    'data: {"modelVersion":"gemini-2.5-flash","candidates":[{"content":{"parts":[{"text":"internal thought","thought":true}]}}]}\n\n',
    'data: {"candidates":[{"content":{"parts":[{"text":"{\\"ok\\":true}"}]},"finishReason":"STOP"}],"usageMetadata":{"thoughtsTokenCount":42}}\n\n',
  ]);
  const out = await readGeminiStream(res, "gm-secret", true);
  assert.equal(out.text, '{"ok":true}');
  assert.equal(out.evidence.reportedModel, "gemini-2.5-flash");
  assert.equal(out.evidence.reasoningObserved, true);
  assert.equal(out.evidence.reasoningTokens, 42);

  // Plain JSON fallback ignores thought parts
  const jsonRes = new Response(
    JSON.stringify({
      modelVersion: "gemini-2.5-flash",
      candidates: [
        {
          content: {
            parts: [
              { text: "internal thought", thought: true },
              { text: '{"ok":true}' },
            ],
          },
        },
      ],
    }),
    { headers: { "content-type": "application/json" } },
  );
  const fallback = await readGeminiStream(jsonRes, "gm-secret", true);
  assert.equal(fallback.text, '{"ok":true}');
  assert.equal(fallback.evidence.reasoningObserved, true);

  // Safety block
  await assert.rejects(
    () =>
      readGeminiStream(
        sseResponse([
          'data: {"candidates":[{"finishReason":"SAFETY"}]}\n\n',
        ]),
        "gm-secret",
        true,
      ),
    (err: unknown) => err instanceof PublicError && /内容过滤/.test(err.message),
  );

  // Truncated stream
  await assert.rejects(
    () =>
      readGeminiStream(
        sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"{"}]}}]}\n\n',
        ]),
        "gm-secret",
        true,
      ),
    (err: unknown) => err instanceof PublicError && /未完成/.test(err.message),
  );
});

test("全部云端与兼容 API 默认发送 stream: true（Ollama 保持 stream: false）", async (t) => {
  process.env.DETECTIVE_TEST_DIR = "";
  const answer = JSON.stringify({
    candidates: [
      {
        address: [{ label: "city", value: "杭州" }],
        gps: null,
        confidence: 0.9,
      },
    ],
  });
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const mock = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/compatible/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "relay-chat-model" }, { id: "relay-resp-model" }],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    seen.push({ url: req.url ?? "", body });

    if (req.url === "/compatible/v1/chat/completions") {
      assert.equal(body.stream, true);
      assert.equal("stream_options" in body, false);
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.end(
        [
          `data: ${JSON.stringify({ model: "relay-chat", choices: [{ delta: { content: answer } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
          "data: [DONE]",
          "",
        ].join("\n\n"),
      );
      return;
    }
    if (req.url === "/compatible/v1/responses") {
      assert.equal(body.stream, true);
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.end(
        [
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: answer })}`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { model: "relay-resp", status: "completed", output: [] } })}`,
          "",
        ].join("\n\n"),
      );
      return;
    }
    if (req.url === "/openai/v1/chat/completions") {
      assert.equal(body.stream, true);
      assert.deepEqual(body.stream_options, { include_usage: true });
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.end(
        `data: ${JSON.stringify({ model: "gpt-test", choices: [{ delta: { content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    if (req.url === "/anthropic/v1/messages") {
      assert.equal(body.stream, true);
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.end(
        [
          `data: ${JSON.stringify({ type: "message_start", message: { model: "claude-test" } })}`,
          `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: answer } })}`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}`,
          `data: ${JSON.stringify({ type: "message_stop" })}`,
          "",
        ].join("\n\n"),
      );
      return;
    }
    if (req.url === `/gemini/v1beta/models/${providers.gemini.model}:streamGenerateContent?alt=sse`) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.end(
        `data: ${JSON.stringify({ modelVersion: "gemini-test", candidates: [{ content: { parts: [{ text: answer }] }, finishReason: "STOP" }] })}\n\n`,
      );
      return;
    }
    if (req.url === "/api/chat") {
      assert.equal(body.stream, false);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "ollama-test", message: { content: answer }, done: true }));
      return;
    }
    res.writeHead(404).end();
  });

  const upstream = await listen(mock);
  process.env.OPENAI_BASE_URL = `${upstream}/openai/v1`;
  process.env.ANTHROPIC_BASE_URL = `${upstream}/anthropic/v1`;
  process.env.GEMINI_BASE_URL = `${upstream}/gemini/v1beta`;
  process.env.OLLAMA_BASE_URL = upstream;
  delete process.env.HIDE_LOCAL_PROVIDERS;

  const { app } = await import("../server/app.ts");
  const { db } = await import("../server/community.ts");
  const server = http.createServer(app);
  const origin = await listen(server);
  t.after(() => {
    server.close();
    server.closeAllConnections();
    mock.close();
    mock.closeAllConnections();
    db.close();
  });

  const reg = await fetch(`${origin}/api/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Detective": "web" },
    body: JSON.stringify({ name: "streamtester", password: "StrongPassword123!" }),
  });
  assert.equal(reg.status, 200);
  const cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#336699" } })
    .jpeg()
    .toBuffer();

  const analyze = async (
    provider: string,
    model: string,
    extraHeaders: Record<string, string> = {},
  ) => {
    const form = new FormData();
    form.set("provider", provider);
    form.set("model", model);
    form.set("image", new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }), "photo.jpg");
    const res = await fetch(`${origin}/api/analyze`, {
      method: "POST",
      headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "confirmed", ...extraHeaders },
      body: form,
    });
    assert.equal(res.status, 200, `${provider} failed: ${await res.clone().text()}`);
    const data = (await res.json()) as { candidates: Array<{ address: Array<{ value: string }> }> };
    assert.equal(data.candidates[0]?.address[0]?.value, "杭州");
  };

  await analyze("openai", providers.openai.model, { "X-Provider-Key": "sk-o" });
  await analyze("anthropic", providers.anthropic.model, { "X-Provider-Key": "sk-a" });
  await analyze("gemini", providers.gemini.model, { "X-Provider-Key": "sk-g" });
  await analyze("ollama", providers.ollama.model);
  const loadCatalog = async (protocol: "chat" | "responses") => {
    const res = await fetch(`${origin}/api/models/catalog`, {
      method: "POST",
      headers: {
        cookie,
        "Content-Type": "application/json",
        "X-Detective": "web",
        "X-Model-Consent": "catalog",
        "X-Provider-Base-URL": `${upstream}/compatible/v1`,
        "X-Relay-Protocol": protocol,
        "X-Provider-Key": "sk-c",
      },
      body: JSON.stringify({ provider: "compatible" }),
    });
    assert.equal(res.status, 200, `catalog ${protocol} failed: ${await res.clone().text()}`);
  };
  await loadCatalog("chat");
  await loadCatalog("responses");

  await analyze("compatible", "relay-chat-model", {
    "X-Provider-Base-URL": `${upstream}/compatible/v1`,
    "X-Relay-Protocol": "chat",
    "X-Provider-Key": "sk-c",
  });
  await analyze("compatible", "relay-resp-model", {
    "X-Provider-Base-URL": `${upstream}/compatible/v1`,
    "X-Relay-Protocol": "responses",
    "X-Provider-Key": "sk-c",
  });

  assert.equal(seen.length, 6);
});
