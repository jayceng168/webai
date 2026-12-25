import assert from "node:assert/strict";
import test from "node:test";

import {
  readRelayErrorBody,
  relay403Message,
  relay403Reason,
  responsesRequestBody,
} from "../server/relay.ts";
import { thinkingPlan } from "../server/thinking.ts";

test("relay 403 classification uses only allow-listed structured fields", () => {
  assert.equal(
    relay403Reason({ error: { code: "endpoint_disabled" } }, "photo"),
    "endpoint_disabled",
  );
  assert.equal(
    relay403Reason({ error: { type: "endpoint-disabled" } }, "preflight"),
    "endpoint_disabled",
  );
  assert.equal(
    relay403Reason({ error: { code: "model_not_allowed" } }, "photo"),
    "model_permission",
  );
  assert.equal(
    relay403Reason({ error: { type: "permission_denied" } }, "photo"),
    "permission_related",
  );
  assert.equal(
    relay403Reason({ error: { code: "forbidden" } }, "photo"),
    "permission_related",
  );
  assert.equal(
    relay403Reason({ error: { code: "access_denied" } }, "photo"),
    "permission_related",
  );
  assert.equal(
    relay403Reason({ error: { type: "permission_error" } }, "photo"),
    "permission_related",
  );
  assert.equal(
    relay403Reason({ error: { code: "model_not_found" } }, "photo"),
    "model_unavailable",
  );
  assert.equal(
    relay403Reason({ error: { code: "insufficient_quota" } }, "photo"),
    "quota",
  );
  assert.equal(
    relay403Reason({ error: { error: { code: "insufficient_quota" } } }, "photo"),
    "quota",
  );
  assert.equal(
    relay403Reason({ error: { code: "image_not_supported" } }, "photo"),
    "image_unsupported",
  );
  assert.equal(
    relay403Reason({ error: { code: "invalid_image" } }, "photo"),
    "image_rejected",
  );
  assert.equal(
    relay403Reason({ error: { code: "image_too_large" } }, "photo"),
    "image_too_large",
  );
  assert.equal(
    relay403Reason({ error: { code: "image_size_invalid" } }, "photo"),
    "image_rejected",
  );
  assert.equal(
    relay403Reason({ error: { code: "rate_limit_exceeded" } }, "photo"),
    "rate_limit",
  );
  // A generic endpoint-ish code is not proof that the endpoint is disabled.
  assert.equal(
    relay403Reason({ error: { code: "endpoint_unavailable" } }, "photo"),
    "unknown",
  );
  // An image-only code is not trusted for a text preflight.
  assert.equal(
    relay403Reason({ error: { code: "image_not_supported" } }, "preflight"),
    "unknown",
  );
  // Prose and unknown fields never become a reason.
  assert.equal(
    relay403Reason(
      { error: { message: "endpoint_disabled insufficient_quota" } },
      "photo",
    ),
    "unknown",
  );
  assert.equal(
    relay403Reason({ error: { code: "totally_new_code" } }, "photo"),
    "unknown",
  );
  assert.equal(
    relay403Reason({ error: { type: "invalid_request_error" } }, "photo"),
    "unknown",
  );
  assert.equal(relay403Reason(null, "photo"), "unknown");
  assert.equal(relay403Reason("<html>endpoint_disabled</html>", "photo"), "unknown");
});

test("relay 403 messages carry stage/protocol and never upstream text", () => {
  const secret = "SECRET_UPSTREAM_ERROR_TEXT";
  const body = {
    error: { message: secret, type: "new_api_error", code: "endpoint_disabled" },
  };
  for (const [stage, protocol, label] of [
    ["preflight", "chat", "文本预检（Chat Completions 协议）"],
    ["preflight", "responses", "文本预检（Responses 协议）"],
    ["photo", "chat", "照片推理（Chat Completions 协议）"],
    ["photo", "responses", "照片推理（Responses 协议）"],
    ["catalog", undefined, "模型目录请求（GET /models）"],
  ] as const) {
    const message = relay403Message("第三方中转（OpenAI 兼容）", stage, protocol, body);
    assert.match(message, new RegExp(label.replace(/[()]/g, "\\$&"), "u"));
    assert.match(message, /被拒绝（HTTP 403）/u);
    assert.match(message, /接口未开放/u);
    assert.doesNotMatch(message, /endpoint_disabled| 等）/u);
    assert.ok(!message.includes(secret));
  }
  const unknown = relay403Message("第三方中转（OpenAI 兼容）", "photo", "responses", {
    error: { message: secret, code: "brand_new_upstream_code" },
  });
  assert.match(unknown, /无法从响应中确认具体原因/u);
  assert.ok(!unknown.includes(secret));
  assert.ok(!unknown.includes("brand_new_upstream_code"));
  assert.doesNotMatch(unknown, /鉴权失败|API Key|切换协议/u);
});

test("relay 403 messages separate permission, model, image and rate-limit reasons", () => {
  const generic = relay403Message("第三方中转（OpenAI 兼容）", "photo", "responses", {
    error: { code: "access_denied" },
  });
  assert.match(generic, /权限相关错误码/u);
  assert.match(generic, /无法确认具体是哪一级权限/u);
  assert.doesNotMatch(generic, /令牌权限不足|令牌无权|无权访问所选接口|鉴权失败|API Key/u);

  const missing = relay403Message("第三方中转（OpenAI 兼容）", "photo", "chat", {
    error: { code: "model_not_found" },
  });
  assert.match(missing, /模型不存在或不可用/u);
  assert.doesNotMatch(missing, /模型权限不足/u);

  const invalidImage = relay403Message("第三方中转（OpenAI 兼容）", "photo", "chat", {
    error: { code: "invalid_image" },
  });
  assert.match(invalidImage, /图片被拒绝/u);
  assert.doesNotMatch(invalidImage, /不支持图片输入|不支持图片/u);
  const invalidSize = relay403Message("第三方中转（OpenAI 兼容）", "photo", "chat", {
    error: { code: "image_size_invalid" },
  });
  assert.match(invalidSize, /图片被拒绝/u);
  assert.doesNotMatch(invalidSize, /图片过大|不支持图片/u);

  const tooLarge = relay403Message("第三方中转（OpenAI 兼容）", "photo", "chat", {
    error: { code: "image_too_large" },
  });
  assert.match(tooLarge, /图片过大/u);
  assert.doesNotMatch(tooLarge, /不支持图片输入|不支持图片/u);

  const limited = relay403Message("第三方中转（OpenAI 兼容）", "photo", "chat", {
    error: { code: "rate_limit_exceeded" },
  });
  assert.match(limited, /请求触发限流/u);
  assert.doesNotMatch(limited, /余额|额度不足/u);
  for (const message of [generic, missing, invalidImage, invalidSize, tooLarge, limited]) {
    assert.doesNotMatch(message, /[a-z]+_[a-z_]+| 等）/u);
  }
});

test("readRelayErrorBody accepts small JSON only and stays bounded", async () => {
  const small = new Response(JSON.stringify({ error: { code: "endpoint_disabled" } }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
  assert.deepEqual(await readRelayErrorBody(small, new AbortController().signal), {
    error: { code: "endpoint_disabled" },
  });

  const html = new Response("<html>endpoint_disabled " + "x".repeat(100) + "</html>", {
    status: 403,
    headers: { "Content-Type": "text/html" },
  });
  assert.equal(await readRelayErrorBody(html, new AbortController().signal), null);

  const huge = new Response(
    JSON.stringify({ error: { message: "x".repeat(9000), code: "endpoint_disabled" } }),
    { status: 403, headers: { "Content-Type": "application/json" } },
  );
  assert.equal(await readRelayErrorBody(huge, new AbortController().signal), null);

  const empty = new Response(null, { status: 403 });
  assert.equal(await readRelayErrorBody(empty, new AbortController().signal), null);
});

test("readRelayErrorBody resolves null on abort without reading forever", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":'));
    },
  });
  const controller = new AbortController();
  const pending = readRelayErrorBody(new Response(stream, { status: 403 }), controller.signal);
  setTimeout(() => controller.abort(), 20);
  assert.equal(await pending, null);

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    await readRelayErrorBody(new Response('{"error":{"code":"x"}}', { status: 403 }), aborted.signal),
    null,
  );
});

test("Responses request body does not request server-side response storage", () => {
  const body = responsesRequestBody(
    "gpt-5.4",
    null,
    thinkingPlan("compatible", "gpt-5.4"),
    "schema",
    "Reply with OK.",
  );
  assert.equal(body.store, false);
  assert.equal(body.model, "gpt-5.4");
});
