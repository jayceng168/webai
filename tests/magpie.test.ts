import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import sharp from "sharp";

import { app } from "../server/app.ts";
import { isPresetModel, modelPresets, providerIds, providers } from "../server/catalog.ts";
import {
  magpieAutoProtocol,
  magpieEndpointAllowed,
  magpieProtocolSelectable,
} from "../src/relay.ts";

type Seen = {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
};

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

async function listen(server: http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("Magpie 是本机可选入口，预设与 provider 列表可见", () => {
  assert.ok(providerIds.includes("magpie"));
  assert.equal(providers.magpie.name, "Magpie 本机网关");
  assert.equal(providers.magpie.url, "http://127.0.0.1:3425/v1");
  assert.ok(modelPresets.magpie.includes(providers.magpie.model));
  assert.equal(isPresetModel("magpie", providers.magpie.model), true);
    for (const model of [
      "workbuddy-ai/deepseek-v4.1-flash",
      "workbuddy-ai/hy4flash-free",
      "workbuddy/hy4flash-free",
    ]) {
      assert.ok(modelPresets.magpie.includes(model), `Magpie 缺少预设 ${model}`);
    }
    assert.equal(providers.magpie.model, "workbuddy-ai/deepseek-v4.1-flash");
    for (const retired of [
      "auto/gpt-6.1-sol",
      "auto/smart",
      "auto/gpt-6.3-astra",
      "auto/gpt-6.2-sol",
      "auto/gpt-6.2-astra",
      "auto/hy4flash-free",
      "auto/deepseek-v4.1-flash",
      "auto/balanced",
    ]) {
      assert.equal(isPresetModel("magpie", retired), false, `Magpie 不应预设 ${retired}`);
    }
});

test("Magpie 未声明 native_endpoints 的模型保留可选，显式空声明仍隐藏", () => {
  // Missing native_endpoints is "not declared", not "declared unavailable".
  assert.equal(magpieEndpointAllowed(undefined, "chat"), true);
  assert.equal(magpieEndpointAllowed(undefined, "responses"), true);
  assert.equal(magpieAutoProtocol(undefined, "chat"), undefined);
  assert.equal(magpieProtocolSelectable(undefined), true);
  // Explicit empty / unrecognized declarations remain conservatively hidden.
  assert.equal(magpieEndpointAllowed([], "chat"), false);
  assert.equal(magpieProtocolSelectable([]), false);
  assert.equal(magpieEndpointAllowed(["/v1/responses"], "chat"), false);
  assert.equal(magpieEndpointAllowed(["unknown"], "responses"), false);
  assert.equal(magpieAutoProtocol([], "chat"), undefined);
  assert.equal(magpieAutoProtocol(["/v1/responses"], "chat"), undefined);
  // One recognized endpoint is selectable from the opposite protocol and auto-switches.
  assert.equal(magpieEndpointAllowed(["responses"], "chat"), true);
  assert.equal(magpieEndpointAllowed(["responses"], "responses"), true);
  assert.equal(magpieAutoProtocol(["responses"], "chat"), "responses");
  assert.equal(magpieEndpointAllowed(["chat"], "responses"), true);
  assert.equal(magpieAutoProtocol(["chat"], "responses"), "chat");
  // Unknown entries do not turn a single recognized endpoint into a dual one.
  assert.equal(magpieEndpointAllowed(["chat", "unknown"], "responses"), true);
  assert.equal(magpieAutoProtocol(["chat", "unknown"], "responses"), "chat");
  // Two recognized endpoints stay filtered by the current protocol.
  assert.equal(magpieEndpointAllowed(["chat", "responses"], "chat"), true);
  assert.equal(magpieEndpointAllowed(["chat", "responses"], "responses"), true);
  assert.equal(magpieProtocolSelectable(["chat", "responses"]), true);
  assert.equal(magpieAutoProtocol(["chat", "responses"], "chat"), undefined);
});

type DirectoryFixture = { id: string; native_endpoints?: string[] };

// The rest of the live Magpie directory (36 exact IDs in total) after the
// detailed fixtures below. Same-name routes are different gateway model IDs:
// jvs-free is Responses-only, 12zx is dual-endpoint, 12zx-0-06 is Chat-only,
// codex is Responses-only, and every auto/* entry declares no endpoint at all.
const liveMagpieDirectory: DirectoryFixture[] = [
  { id: "auto/smart" },
  { id: "auto/gpt-6.3-astra" },
  { id: "auto/gpt-6.2-sol" },
  { id: "auto/gpt-6.2-astra" },
  { id: "auto/hy4flash-free" },
  { id: "auto/deepseek-v4.1-flash" },
  { id: "jvs-free/gpt-6.1-sol", native_endpoints: ["/v1/responses"] },
  { id: "jvs-free/gpt-6-astra", native_endpoints: ["/v1/responses"] },
  { id: "jvs-free/gpt-6.3-astra", native_endpoints: ["/v1/responses"] },
  { id: "12zx/gpt-6.3-astra", native_endpoints: ["/v1/chat/completions", "/v1/responses"] },
  { id: "12zx/gpt-6-astra", native_endpoints: ["/v1/chat/completions", "/v1/responses"] },
  { id: "12zx/gpt-6.1-sol", native_endpoints: ["/v1/chat/completions", "/v1/responses"] },
  { id: "12zx/gpt-6.2-astra", native_endpoints: ["/v1/chat/completions", "/v1/responses"] },
  { id: "12zx-0-06/gpt-6.3-astra", native_endpoints: ["/v1/chat/completions"] },
  { id: "12zx-0-06/gpt-6.2-astra", native_endpoints: ["/v1/chat/completions"] },
  { id: "12zx-0-06/gpt-6.1-sol", native_endpoints: ["/v1/chat/completions"] },
  { id: "12zx-0-06/gpt-6-astra", native_endpoints: ["/v1/chat/completions"] },
  { id: "12zx-0-06/gpt-6.2-sol", native_endpoints: ["/v1/chat/completions"] },
  { id: "codex/gpt-6.2-astra", native_endpoints: ["/v1/responses"] },
  { id: "codex/gpt-6.2-sol", native_endpoints: ["/v1/responses"] },
  { id: "codex/gpt-6.1-sol", native_endpoints: ["/v1/responses"] },
  { id: "codex/gpt-6-astra", native_endpoints: ["/v1/responses"] },
  { id: "workbuddy/deepseek-v4.1-flash", native_endpoints: ["/v1/chat/completions"] },
  { id: "workbuddy-ai/deepseek-v4.1-flash-sg", native_endpoints: ["/v1/chat/completions"] },
  { id: "workbuddy-ai/glm-5.3-flash", native_endpoints: ["/v1/chat/completions"] },
  { id: "qwenwork/deepseek-flash", native_endpoints: ["/v1/chat/completions"] },
  { id: "aws-quick/balanced", native_endpoints: ["/v1/chat/completions"] },
  { id: "aws-quick/smart", native_endpoints: ["/v1/chat/completions"] },
];

test(
  "Magpie 本机网关读取声明档位并支持显式思考档位",
  { timeout: 30_000 },
  async (t) => {
    const requests: Seen[] = [];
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
      requests.push({ path, authorization: request.headers.authorization, body });
      if (path.endsWith("/models")) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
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
                free: true,
                pricing: {
                  prompt: "0.00000015",
                  completion: "0.0000006",
                  input_cache_read: "0.000000003",
                },
              },
              {
                id: "workbuddy-ai/hy4flash-free",
                object: "model",
                reasoning: true,
                reasoning_levels: ["high"],
                supported_reasoning_levels: [{ effort: "high" }],
                native_endpoints: ["/v1/chat/completions"],
                free: true,
              },
              {
                id: "workbuddy/hy4flash-free",
                object: "model",
                reasoning: true,
                reasoning_levels: ["high"],
                supported_reasoning_levels: [{ effort: "high" }],
                native_endpoints: ["/v1/chat/completions"],
                free: true,
              },
              {
                id: "12zx/gpt-6.2-sol",
                object: "model",
                reasoning: true,
                reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
                native_endpoints: ["/v1/chat/completions", "/v1/responses"],
              },
              {
                id: "codex/gpt-6.3-astra",
                object: "model",
                reasoning: true,
                reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
                native_endpoints: ["/v1/responses"],
              },
              {
                id: "auto/gpt-6.1-sol",
                object: "model",
                reasoning: true,
                reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
                supported_reasoning_levels: [
                  { effort: "low" },
                  { effort: "high" },
                  { effort: "max" },
                ],
              },
              {
                id: "auto/deepseek-v4.1-flash",
                object: "model",
                reasoning: true,
                reasoning_levels: ["none", "low", "high", "max"],
                supported_reasoning_levels: [
                  { effort: "none" },
                  { effort: "low" },
                  { effort: "high" },
                  { effort: "max" },
                ],
              },
              {
                id: "auto/balanced",
                object: "model",
                reasoning: true,
                reasoning_levels: [],
                supported_reasoning_levels: [],
              },
              { id: "dumate/dm-auto-model/text.L0", object: "model", reasoning: false },
              { id: "auto/no-decl", object: "model" },
              { id: "empty/native-endpoints", object: "model", native_endpoints: [] },
              { id: "unknown/native-endpoint", object: "model", native_endpoints: ["/v1/embeddings"] },
              ...liveMagpieDirectory.map((entry) => ({ ...entry, object: "model" })),
            ],
          }),
        );
        return;
      }
      if (path.endsWith("/chat/completions")) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify(chatOk),
        );
        return;
      }
      if (path.endsWith("/responses")) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          object: "response",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: candidateText }] }],
        }));
        return;
      }
      response.writeHead(404).end("{}");
    });

    const oldEnv = {
      base: process.env.MAGPIE_BASE_URL,
      key: process.env.MAGPIE_API_KEY,
    };
    const upstream = await listen(mock);
    process.env.MAGPIE_BASE_URL = upstream;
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
        name: "magpie-test-" + Date.now().toString(36),
        password: "temporary-password",
      }),
    });
    assert.equal(registered.status, 200);
    const cookie = registered.headers.get("set-cookie")!.split(";")[0];

    const catalog = (protocol?: "responses") =>
      fetch(origin + "/api/models/catalog", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "Content-Type": "application/json",
          "X-Model-Consent": "catalog",
          ...(protocol ? { "X-Relay-Protocol": protocol } : {}),
        },
        body: JSON.stringify({ provider: "magpie" }),
      });
    const check = (body: Record<string, unknown>, protocol?: "responses") =>
      fetch(origin + "/api/models/check", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "Content-Type": "application/json",
          "X-Model-Consent": "check",
          ...(protocol ? { "X-Relay-Protocol": protocol } : {}),
        },
        body: JSON.stringify(body),
      });

    let response = await catalog();
    assert.equal(response.status, 200);
    const directory = (await response.json()) as {
      models: string[];
      capabilities?: Record<string, unknown>;
    };
    assert.ok(directory.models.includes("workbuddy-ai/deepseek-v4.1-flash"));
    assert.deepEqual(directory.capabilities?.["workbuddy-ai/deepseek-v4.1-flash"], {
      efforts: ["none", "low", "high", "max"],
      reasoning: true,
      nativeEndpoints: ["chat"],
      free: true,
      pricing: {
        prompt: "0.00000015",
        completion: "0.0000006",
        input_cache_read: "0.000000003",
      },
    });
    assert.deepEqual(directory.capabilities?.["workbuddy-ai/hy4flash-free"], {
      efforts: ["high"],
      reasoning: true,
      nativeEndpoints: ["chat"],
      free: true,
    });
    assert.deepEqual(directory.capabilities?.["12zx/gpt-6.2-sol"], {
      efforts: ["low", "medium", "high", "xhigh", "max"],
      reasoning: true,
      nativeEndpoints: ["chat", "responses"],
    });
    assert.deepEqual(directory.capabilities?.["codex/gpt-6.3-astra"], {
      efforts: ["low", "medium", "high", "xhigh", "max"],
      reasoning: true,
      nativeEndpoints: ["responses"],
    });
    assert.deepEqual(directory.capabilities?.["auto/gpt-6.1-sol"], {
      efforts: ["low", "medium", "high", "xhigh", "max"],
      reasoning: true,
    });
    assert.equal(
      (directory.capabilities?.["auto/gpt-6.1-sol"] as { nativeEndpoints?: unknown })
        .nativeEndpoints,
      undefined,
    );
    assert.deepEqual(directory.capabilities?.["auto/balanced"], {
      efforts: [],
      reasoning: true,
    });
    assert.deepEqual(directory.capabilities?.["dumate/dm-auto-model/text.L0"], {
      reasoning: false,
    });
    assert.equal(directory.capabilities?.["auto/no-decl"], undefined);
    const nativeOf = (id: string) =>
      (directory.capabilities?.[id] as { nativeEndpoints?: string[] } | undefined)
        ?.nativeEndpoints;
    // The live directory has 36 exact IDs with namespace collisions; each
    // namespace is a distinct gateway model ID with its own endpoints.
    assert.ok(directory.models.includes("jvs-free/gpt-6.1-sol"));
    assert.deepEqual(nativeOf("jvs-free/gpt-6.1-sol"), ["responses"]);
    assert.deepEqual(nativeOf("12zx/gpt-6.1-sol"), ["chat", "responses"]);
    assert.deepEqual(nativeOf("12zx-0-06/gpt-6.1-sol"), ["chat"]);
    assert.deepEqual(nativeOf("codex/gpt-6.1-sol"), ["responses"]);
    for (const id of [
      "auto/smart",
      "auto/gpt-6.3-astra",
      "auto/gpt-6.2-sol",
      "auto/gpt-6.2-astra",
      "auto/hy4flash-free",
      "auto/deepseek-v4.1-flash",
    ]) {
      assert.equal(nativeOf(id), undefined, `Magpie ${id} 无 native_endpoints 声明`);
    }
    // Explicit empty and unrecognized endpoint arrays remain hidden.
    assert.deepEqual(directory.capabilities?.["empty/native-endpoints"], {
      nativeEndpoints: [],
    });
    assert.deepEqual(directory.capabilities?.["unknown/native-endpoint"], {
      nativeEndpoints: [],
    });
    const selectableOnChat = directory.models.filter((name) =>
      magpieEndpointAllowed(nativeOf(name), "chat"),
    );
    assert.ok(selectableOnChat.includes("auto/gpt-6.1-sol"));
    assert.ok(selectableOnChat.includes("auto/no-decl"));
    assert.ok(selectableOnChat.includes("jvs-free/gpt-6.1-sol"));
    assert.ok(selectableOnChat.includes("12zx-0-06/gpt-6.1-sol"));
    assert.equal(selectableOnChat.includes("empty/native-endpoints"), false);
    assert.equal(selectableOnChat.includes("unknown/native-endpoint"), false);
    assert.equal(selectableOnChat.length, directory.models.length - 2);
    assert.equal(magpieAutoProtocol(nativeOf("jvs-free/gpt-6.1-sol"), "chat"), "responses");
    assert.equal(requests.at(-1)!.path.endsWith("/models"), true);
    assert.equal(requests.at(-1)!.authorization, undefined);

    // Omitted-thinking check stays the existing preflight: no thinking fields.
    requests.length = 0;
    response = await check({ provider: "magpie", model: "workbuddy-ai/deepseek-v4.1-flash" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
    assert.equal("reasoning_effort" in requests.at(-1)!.body, false);

    // An exact declared level is sent back as the compatible wire field.
    response = await check({ provider: "magpie", model: "workbuddy-ai/deepseek-v4.1-flash", thinking: "low" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      thinkingSetting: "low",
      resolvedThinkingSetting: "low",
      thinkingSource: "declared",
      thinkingChoice: "low",
      thinkingVerified: false,
    });
    assert.equal(requests.at(-1)!.body.reasoning_effort, "low");
    assert.equal(requests.at(-1)!.authorization, undefined);

    // "highest" still resolves to the highest declared level.
    response = await check({ provider: "magpie", model: "workbuddy-ai/deepseek-v4.1-flash", thinking: "highest" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).thinkingSetting, "max");
    assert.equal(requests.at(-1)!.body.reasoning_effort, "max");

    // Magpie declares "none" as a real level and it can be chosen exactly.
    response = await check({
      provider: "magpie",
      model: "workbuddy-ai/deepseek-v4.1-flash",
      thinking: "none",
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).thinkingSetting, "none");
    assert.equal(requests.at(-1)!.body.reasoning_effort, "none");

    // A level the model did not declare is rejected before any upstream call.
    const before = requests.length;
    response = await check({ provider: "magpie", model: "workbuddy-ai/deepseek-v4.1-flash", thinking: "minimal" });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /没有声明思考档位/u);
    assert.equal(requests.length, before);

    // Responses protocol is accepted for Magpie and carries reasoning.effort.
    response = await catalog("responses");
    assert.equal(response.status, 200);
    requests.length = 0;
    response = await check(
      { provider: "magpie", model: "12zx/gpt-6.2-sol", thinking: "medium" },
      "responses",
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).thinkingSetting, "medium");
    assert.equal(requests.at(-1)!.path, "/v1/responses");
    assert.deepEqual(requests.at(-1)!.body.reasoning, { effort: "medium" });
    assert.equal("reasoning_effort" in requests.at(-1)!.body, false);

    // The analyze path shares the same declared-level validation and response.
    const image = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 90, g: 110, b: 120 } },
    })
      .jpeg()
      .toBuffer();
    const form = new FormData();
    form.append("provider", "magpie");
    form.append("model", "workbuddy-ai/deepseek-v4.1-flash");
    form.append("thinking", "low");
    form.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
    response = await fetch(origin + "/api/analyze", {
      method: "POST",
      headers: { cookie, "X-Detective": "web", "X-Photo-Consent": "confirmed" },
      body: form,
    });
    assert.equal(response.status, 200);
    const analyzed = (await response.json()) as Record<string, unknown>;
    assert.equal(analyzed.thinkingSetting, "low");
    assert.equal(analyzed.thinkingChoice, "low");
    assert.equal(analyzed.thinkingSource, "declared");
    assert.equal(analyzed.thinkingVerified, false);
    assert.equal(requests.at(-1)!.path, "/v1/chat/completions");
    assert.equal(requests.at(-1)!.body.reasoning_effort, "low");

    // The same Magpie DeepSeek route can be exercised over either protocol
    // when the gateway leaves native_endpoints undeclared. The UI exposes the
    // protocol choice as unverified; this integration test only proves that
    // the website sends the same selected effort through both wire adapters.
    const matchingProtocolBodies: Array<Record<string, unknown>> = [];
    for (const protocol of ["chat", "responses"] as const) {
      const sameImage = new FormData();
      sameImage.append("provider", "magpie");
      sameImage.append("model", "auto/deepseek-v4.1-flash");
      sameImage.append("thinking", "max");
      sameImage.append("image", new Blob([image], { type: "image/jpeg" }), "photo.jpg");
      response = await fetch(origin + "/api/analyze", {
        method: "POST",
        headers: {
          cookie,
          "X-Detective": "web",
          "X-Photo-Consent": "confirmed",
          ...(protocol === "responses" ? { "X-Relay-Protocol": "responses" } : {}),
        },
        body: sameImage,
      });
      assert.equal(response.status, 200, `Magpie DeepSeek ${protocol} analyze`);
      const receipt = (await response.json()) as Record<string, unknown>;
      assert.equal(receipt.thinkingChoice, "max");
      assert.equal(receipt.thinkingVerified, false);
      matchingProtocolBodies.push(requests.at(-1)!.body);
      assert.equal(
        requests.at(-1)!.path,
        protocol === "chat" ? "/v1/chat/completions" : "/v1/responses",
      );
    }
    assert.equal(matchingProtocolBodies[0].model, "auto/deepseek-v4.1-flash");
    assert.equal(matchingProtocolBodies[0].reasoning_effort, "max");
    assert.equal(matchingProtocolBodies[1].model, "auto/deepseek-v4.1-flash");
    assert.deepEqual(matchingProtocolBodies[1].reasoning, { effort: "max" });

    // A missing/unreachable gateway fails gracefully instead of crashing.
    process.env.MAGPIE_BASE_URL = "http://127.0.0.1:1";
    response = await catalog();
    assert.equal(response.status, 502);
    const failed = (await response.json()) as { error?: string };
    assert.equal(typeof failed.error, "string");
    assert.ok(failed.error!.length > 0);
  },
);
