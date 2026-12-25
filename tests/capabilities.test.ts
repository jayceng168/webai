import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";

import type { Provider } from "../server/catalog.ts";
import {
  capabilityEfforts,
  highestThinking,
  isThinkingChoice,
  parseModelCapability,
  thinkingChoiceSupported,
  thinkingLevelSupported,
  thinkingPlanForChoice,
  thinkingSource,
  type ModelCapability,
} from "../server/capabilities.ts";
import { listProviderModels } from "../server/modelCatalog.ts";
import {
  openAIThinkingOptions,
  responsesThinkingOptions,
  thinkingPlan,
  thinkingText,
} from "../server/thinking.ts";

test("parseModelCapability reads flat effort declarations and drops unknown names", () => {
  assert.deepEqual(
    parseModelCapability({
      id: "relay-a",
      reasoning: { supported_efforts: ["low", "medium", "high"] },
    }),
    { efforts: ["low", "medium", "high"] },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "relay-b",
      supported_reasoning_efforts: ["HIGH", " low ", "ultra", 42],
    }),
    { efforts: ["low", "high"] },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "relay-c",
      reasoning_efforts: ["medium", "minimal", "turbo"],
    }),
    { efforts: ["minimal", "medium"] },
  );
  const raw = parseModelCapability({
    id: "relay-d",
    supported_efforts: ["bogus-only"],
  });
  assert.deepEqual(raw, { efforts: [] });
  assert.equal(JSON.stringify(raw).includes("bogus"), false);
});

test("parseModelCapability reads per-protocol and nested declarations", () => {
  assert.deepEqual(
    parseModelCapability({
      id: "relay-b",
      reasoning: {
        supported_efforts: {
          chat: ["low", "medium", "high"],
          responses: ["high", "xhigh", "max"],
        },
      },
    }),
    {
      chat: ["low", "medium", "high"],
      responses: ["high", "xhigh", "max"],
    },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "relay-d",
      capabilities: {
        chat: { reasoning: { supported_efforts: ["low", "medium"] } },
        responses: { reasoning: { supported_efforts: ["medium", "high"] } },
      },
    }),
    { chat: ["low", "medium"], responses: ["medium", "high"] },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "relay-e",
      protocols: {
        chat: { reasoning_efforts: ["low"] },
        responses: { reasoning_efforts: ["high"] },
      },
    }),
    { chat: ["low"], responses: ["high"] },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "relay-f",
      capabilities: { reasoning: { supported_efforts: ["low", "high"] } },
    }),
    { efforts: ["low", "high"] },
  );
});

test("parseModelCapability isolates a per-protocol negative reasoning flag", () => {
  const capability = parseModelCapability({
    id: "relay-g",
    protocols: {
      chat: { reasoning: false },
      responses: { reasoning: { supported_efforts: ["high", "xhigh"] } },
    },
  });
  assert.deepEqual(capability, {
    chatReasoning: false,
    responses: ["high", "xhigh"],
  });
  assert.deepEqual(highestThinking("compatible", "relay-g", "chat", capability), {
    setting: "default",
    options: {},
  });
  assert.deepEqual(highestThinking("compatible", "relay-g", "responses", capability), {
    setting: "xhigh",
    options: { reasoning_effort: "xhigh" },
  });
  assert.equal(thinkingSource("compatible", "relay-g", "chat", capability), "unsupported");
  assert.equal(thinkingSource("compatible", "relay-g", "responses", capability), "declared");

  // A protocol-scoped denial must not erase a shared declaration for the other protocol.
  const shared = parseModelCapability({
    id: "relay-h",
    supported_efforts: ["low", "medium"],
    protocols: { chat: { reasoning: false } },
  });
  assert.deepEqual(shared, { efforts: ["low", "medium"], chatReasoning: false });
  assert.equal(highestThinking("compatible", "relay-h", "chat", shared).setting, "default");
  assert.equal(highestThinking("compatible", "relay-h", "responses", shared).setting, "medium");

  assert.deepEqual(
    parseModelCapability({
      id: "relay-i",
      protocols: { chat: { reasoning: true }, responses: { reasoning: true } },
    }),
    { chatReasoning: true, responsesReasoning: true },
  );
});

test("parseModelCapability accepts reasoning_effort arrays and enum wrappers, not a scalar current value", () => {
  assert.deepEqual(parseModelCapability({ reasoning_effort: ["low", "high"] }), {
    efforts: ["low", "high"],
  });
  assert.deepEqual(parseModelCapability({ reasoning_effort: { enum: ["low", "medium"] } }), {
    efforts: ["low", "medium"],
  });
  assert.deepEqual(parseModelCapability({ reasoning_effort_options: ["minimal", "xhigh"] }), {
    efforts: ["minimal", "xhigh"],
  });
  assert.deepEqual(parseModelCapability({ reasoning_effort: { low: true, high: true } }), {
    efforts: ["low", "high"],
  });
  // A single string is a current/default setting, not a set of supported levels.
  assert.equal(parseModelCapability({ reasoning_effort: "high" }), undefined);
  assert.equal(parseModelCapability({ reasoning_effort: { default: "high" } }), undefined);
});

test("parseModelCapability ignores non-effort chat/response-shaped content", () => {
  assert.equal(
    parseModelCapability({
      id: "x",
      description: "chat and responses reasoning high",
      chat: "enabled",
      response: "enabled",
      chat_modalities: ["text"],
      supported_parameters: ["chat", "response"],
    }),
    undefined,
  );
  // A plain word list in a field merely named like a protocol is not an effort declaration.
  assert.equal(parseModelCapability({ chat: ["text"], responses: ["chat.completions"] }), undefined);
  assert.equal(
    parseModelCapability({
      id: "x",
      capabilities: { chat: { max: 4096 } },
      protocols: { responses: { status: "enabled" } },
    }),
    undefined,
  );
  // Non-boolean values in a named map do not count, and cannot override a declared list.
  const capability = parseModelCapability({
    id: "x",
    protocols: { chat: { supported_efforts: ["high"] } },
    capabilities: { chat: { max: 4096, high: 1 } },
  });
  assert.deepEqual(capability, { chat: ["high"] });
  assert.equal(highestThinking("compatible", "x", "chat", capability).setting, "high");
});

test("parseModelCapability distinguishes empty declarations from missing ones", () => {
  assert.equal(parseModelCapability({ id: "plain", object: "model" }), undefined);
  assert.equal(parseModelCapability(null), undefined);
  assert.deepEqual(
    parseModelCapability({ id: "x", reasoning: { supported_efforts: [] } }),
    { efforts: [] },
  );
  assert.deepEqual(parseModelCapability({ id: "x", reasoning: false }), {
    reasoning: false,
  });
  assert.deepEqual(parseModelCapability({ id: "x", supports_reasoning: false }), {
    reasoning: false,
  });
  assert.deepEqual(parseModelCapability({ id: "x", reasoning: true }), {
    reasoning: true,
  });
  assert.deepEqual(
    parseModelCapability({ id: "x", capabilities: { reasoning: false } }),
    { reasoning: false },
  );
  assert.deepEqual(
    parseModelCapability({ id: "x", reasoning: { supported: false } }),
    { reasoning: false },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "x",
      supported_parameters: ["temperature", "reasoning"],
    }),
    { reasoning: true },
  );
});

test("highestThinking prefers the highest declared effort for the chosen protocol", () => {
  const chatCap: ModelCapability = { efforts: ["low", "medium", "high"] };
  assert.deepEqual(highestThinking("compatible", "gpt-5.4", "chat", chatCap), {
    setting: "high",
    options: { reasoning_effort: "high" },
  });
  assert.deepEqual(highestThinking("compatible", "gpt-5.4", "responses", chatCap), {
    setting: "high",
    options: { reasoning_effort: "high" },
  });

  const split: ModelCapability = {
    chat: ["low", "medium", "high"],
    responses: ["high", "xhigh", "max"],
  };
  assert.equal(highestThinking("compatible", "relay-b", "chat", split).setting, "high");
  assert.equal(highestThinking("compatible", "relay-b", "responses", split).setting, "max");
  assert.deepEqual(highestThinking("compatible", "relay-b", "responses", split).options, {
    reasoning_effort: "max",
  });

  // Protocol-specific declaration beats the shared one.
  assert.equal(
    highestThinking("compatible", "x", "chat", {
      efforts: ["max"],
      chat: ["low"],
    }).setting,
    "low",
  );
  // A missing protocol entry falls back to the shared declaration.
  assert.equal(
    highestThinking("compatible", "x", "responses", {
      efforts: ["medium"],
      chat: ["high"],
    }).setting,
    "medium",
  );
});

test("highestThinking treats explicit emptiness as default and undeclared as built-in", () => {
  assert.deepEqual(
    highestThinking("compatible", "gpt-5.4", "chat", { efforts: [] }),
    { setting: "default", options: {} },
  );
  assert.deepEqual(
    highestThinking("compatible", "gpt-5.4", "chat", { reasoning: false }),
    { setting: "default", options: {} },
  );
  assert.deepEqual(
    highestThinking("compatible", "gpt-5.4", "chat", { chat: [], responses: ["high"] }),
    { setting: "default", options: {} },
  );
  assert.deepEqual(
    highestThinking("compatible", "gpt-5.4", "chat", { efforts: ["ultra"] }),
    { setting: "default", options: {} },
  );

  // No declaration: the reliable existing built-in rule still applies.
  assert.deepEqual(
    highestThinking("compatible", "gpt-5.4", "chat"),
    thinkingPlan("compatible", "gpt-5.4"),
  );
  assert.equal(highestThinking("compatible", "gpt-5.4", "chat").setting, "xhigh");
  assert.equal(
    highestThinking("compatible", "gpt-5.4", "chat", { reasoning: true }).setting,
    "xhigh",
  );
});

test("highestThinking leaves non-compatible providers on thinkingPlan", () => {
  assert.deepEqual(
    highestThinking("openai", "gpt-6.3-astra", "chat", { efforts: ["low"] }),
    thinkingPlan("openai", "gpt-6.3-astra"),
  );
  assert.equal(
    highestThinking("openai", "gpt-6.3-astra", "chat", { efforts: ["low"] }).setting,
    "xhigh",
  );
  assert.equal(highestThinking("qwen", "qwen3.8-max", "responses").setting, "xhigh");
  assert.equal(highestThinking("anthropic", "claude-sonnet-4-5", "chat").setting, "budget-32768");
});

test("Magpie has no inferred maximum without a fresh declared capability", () => {
  assert.deepEqual(highestThinking("magpie", "workbuddy-ai/deepseek-v4.1-flash", "chat"), {
    setting: "default",
    options: {},
  });
  assert.equal(thinkingSource("magpie", "auto/deepseek-v4.1-flash", "chat"), "default");
  assert.equal(thinkingChoiceSupported("magpie", "auto/deepseek-v4.1-flash", "chat"), false);
  assert.deepEqual(
    highestThinking("magpie", "workbuddy-ai/deepseek-v4.1-flash", "chat", {
      efforts: ["none", "low", "high", "max"],
    }),
    { setting: "max", options: { reasoning_effort: "max" } },
  );
});

test("isThinkingChoice accepts highest or an effort name", () => {
  assert.equal(isThinkingChoice("highest"), true);
  for (const valid of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(isThinkingChoice(valid), true);
  }
  for (const invalid of ["HIGHEST", " high ", "", null, undefined, 1, {}]) {
    assert.equal(isThinkingChoice(invalid), false);
  }
});

test("thinkingChoiceSupported accepts only a declared or built-in top level", () => {
  assert.equal(
    thinkingChoiceSupported("compatible", "relay-capable", "chat", { efforts: ["low", "high"] }),
    true,
  );
  assert.equal(
    thinkingChoiceSupported("compatible", "relay-capable", "chat", { efforts: [] }),
    false,
  );
  assert.equal(
    thinkingChoiceSupported("compatible", "relay-capable", "chat", { reasoning: false }),
    false,
  );
  assert.equal(thinkingChoiceSupported("compatible", "gpt-5.4", "chat"), true);
  assert.equal(thinkingChoiceSupported("compatible", "gpt-4o", "chat"), false);
  assert.equal(thinkingChoiceSupported("openai", "gpt-6.3-astra", "chat"), true);
});

test("highestThinking maps the real request fields for both protocols", () => {
  const chatPlan = highestThinking("compatible", "relay-a", "chat", {
    efforts: ["low", "medium", "high"],
  });
  assert.deepEqual(openAIThinkingOptions(chatPlan), { reasoning_effort: "high" });

  const responsesPlan = highestThinking("compatible", "relay-b", "responses", {
    responses: ["high", "xhigh", "max"],
  });
  assert.deepEqual(responsesThinkingOptions(responsesPlan), {
    reasoning: { effort: "max" },
  });

  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    assert.equal(thinkingText(effort), `思考档位 · ${effort}`);
  }
});

test("capabilityEfforts and thinkingSource describe the resolved declaration", () => {
  assert.deepEqual(
    capabilityEfforts("chat", { chat: ["medium", "low"], efforts: ["high"] }),
    ["low", "medium"],
  );
  assert.deepEqual(capabilityEfforts("responses", { efforts: ["high"] }), ["high"]);
  assert.equal(capabilityEfforts("responses", {}), undefined);

  assert.equal(
    thinkingSource("compatible", "x", "chat", { efforts: ["high"] }),
    "declared",
  );
  assert.equal(
    thinkingSource("compatible", "x", "chat", { efforts: [] }),
    "unsupported",
  );
  assert.equal(
    thinkingSource("compatible", "x", "chat", { reasoning: false }),
    "unsupported",
  );
  assert.equal(thinkingSource("compatible", "gpt-5.4", "chat"), "builtin");
  assert.equal(thinkingSource("compatible", "gpt-4o", "chat"), "default");
  assert.equal(thinkingSource("openai", "gpt-6.3-astra", "chat"), "builtin");
});

async function withMockServer(
  payload: unknown,
  run: (baseUrl: string, requests: string[]) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const server = createServer((request, response: ServerResponse) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind");
  try {
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("listProviderModels fills capabilities only for compatible from the same /models response", { timeout: 10_000 }, async () => {
  const payload = {
    object: "list",
    data: [
      { id: "relay-a", object: "model", reasoning: { supported_efforts: ["low", "medium", "high"] } },
      {
        id: "relay-b",
        object: "model",
        reasoning: {
          supported_efforts: { chat: ["low", "medium", "high"], responses: ["high", "xhigh", "max"] },
        },
      },
      { id: "relay-e", object: "model", reasoning: false },
      { id: "relay-f", object: "model" },
      { id: "bad name", object: "model", reasoning: { supported_efforts: ["max"] } },
    ],
  };
  await withMockServer(payload, async (baseUrl, requests) => {
    const capabilities = new Map<string, ModelCapability>();
    const models = await listProviderModels(
      "compatible",
      `${baseUrl}/v1`,
      "sk-test-local-only",
      new AbortController().signal,
      capabilities,
    );
    assert.deepEqual(models, ["relay-a", "relay-b", "relay-e", "relay-f"]);
    assert.deepEqual(Object.fromEntries(capabilities), {
      "relay-a": { efforts: ["low", "medium", "high"] },
      "relay-b": { chat: ["low", "medium", "high"], responses: ["high", "xhigh", "max"] },
      "relay-e": { reasoning: false },
    });
    assert.deepEqual(requests, ["GET /v1/models"]);
    assert.deepEqual(
      highestThinking("compatible", "relay-b", "responses", capabilities.get("relay-b")),
      { setting: "max", options: { reasoning_effort: "max" } },
    );
  });

  await withMockServer(payload, async (baseUrl) => {
    const capabilities = new Map<string, ModelCapability>();
    const provider: Provider = "openai";
    const models = await listProviderModels(
      provider,
      `${baseUrl}/v1`,
      "sk-test-local-only",
      new AbortController().signal,
      capabilities,
    );
    assert.deepEqual(models, ["relay-a", "relay-b", "relay-e", "relay-f"]);
    assert.equal(capabilities.size, 0);
    // The original four-argument call stays compatible.
    assert.deepEqual(
      await listProviderModels(provider, `${baseUrl}/v1`, "sk-test-local-only", new AbortController().signal),
      models,
    );
  });
});

test("parseModelCapability reads Magpie supported_reasoning_levels objects and keeps none", () => {
  assert.deepEqual(
    parseModelCapability({
      id: "auto/deepseek-v4.1-flash",
      reasoning: true,
      reasoning_levels: ["none", "low", "high", "max"],
      supported_reasoning_levels: [
        { effort: "none" },
        { effort: "low" },
        { effort: "high" },
        { effort: "max" },
      ],
      supported_parameters: ["tools", "tool_choice", "reasoning"],
    }),
    { efforts: ["none", "low", "high", "max"], reasoning: true },
  );
  assert.deepEqual(
    parseModelCapability({
      id: "declared-only-as-objects",
      supported_reasoning_levels: [{ effort: "LOW" }, { effort: "unknown" }, { effort: "high" }],
    }),
    { efforts: ["low", "high"] },
  );
});

test("thinkingLevelSupported and thinkingPlanForChoice only accept declared effort levels", () => {
  const capability: ModelCapability = { efforts: ["none", "low", "high"] };
  assert.equal(thinkingLevelSupported("magpie", "chat", capability, "low"), true);
  assert.equal(thinkingLevelSupported("magpie", "chat", capability, "none"), true);
  assert.equal(thinkingLevelSupported("magpie", "chat", capability, "max"), false);
  assert.equal(thinkingLevelSupported("magpie", "chat", undefined, "low"), false);
  assert.equal(thinkingLevelSupported("openai", "chat", capability, "low"), false);
  assert.equal(thinkingLevelSupported("magpie", "chat", { ...capability, reasoning: false }, "low"), false);
  assert.deepEqual(thinkingPlanForChoice("magpie", "m", "chat", capability, "low"), {
    setting: "low",
    options: { reasoning_effort: "low" },
  });
  assert.deepEqual(
    thinkingPlanForChoice("magpie", "m", "chat", capability, "highest"),
    highestThinking("magpie", "m", "chat", capability),
  );
  assert.deepEqual(
    thinkingPlanForChoice("magpie", "m", "chat", capability),
    highestThinking("magpie", "m", "chat", capability),
  );
  assert.equal(thinkingSource("magpie", "m", "chat", capability), "declared");
  assert.equal(thinkingChoiceSupported("magpie", "m", "chat", capability), true);
});
