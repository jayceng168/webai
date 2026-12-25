import assert from "node:assert/strict";
import { test } from "node:test";
import {
  thinkingPlan,
  thinkingText,
  openAIThinkingOptions,
  geminiThinkingOptions,
  anthropicThinkingOptions,
  ollamaThinkingOptions,
} from "../server/thinking.ts";
import { modelPresets, providerIds } from "../server/catalog.ts";

test("思考策略按服务商和型号选择最高兼容档位", () => {
  assert.equal(thinkingPlan("openai", "gpt-6.3-astra").setting, "xhigh");
  assert.equal(thinkingPlan("openai", "gpt-5.5-pro").setting, "default");
  assert.equal(thinkingPlan("qwen", "qwen3.8-max").setting, "xhigh");
  assert.equal(thinkingPlan("qwen", "qwen3.6-flash").setting, "enabled");
  assert.equal(thinkingPlan("gemini", "gemini-2.5-flash").setting, "budget-24576");
  assert.equal(thinkingPlan("anthropic", "claude-sonnet-4-5").setting, "budget-32768");
  assert.equal(thinkingPlan("magpie", "workbuddy-ai/deepseek-v4.1-flash").setting, "default");
  assert.equal(thinkingPlan("magpie", "workbuddy/hy4flash-free").setting, "default");
  assert.equal(thinkingPlan("magpie", "workbuddy-ai/hy4flash-free").setting, "default");
});

test("思考选项只转发适配器支持的字段", () => {
  const open = thinkingPlan("openai", "gpt-6.3-astra");
  assert.deepEqual(openAIThinkingOptions(open), { reasoning_effort: "xhigh" });
  const gemini = thinkingPlan("gemini", "gemini-2.5-flash");
  assert.deepEqual(geminiThinkingOptions(gemini), { thinkingConfig: { thinkingBudget: 24576 } });
  const anthropic = thinkingPlan("anthropic", "claude-sonnet-4-5");
  assert.deepEqual(anthropicThinkingOptions(anthropic), {
    thinking: { type: "enabled", budget_tokens: 32768 },
  });
});

test("Chat 适配器转发 thinking 类型字段，所有内置最高计划都有可发送的选项", () => {
  assert.deepEqual(openAIThinkingOptions(thinkingPlan("zhipu", "glm-5v-turbo")), {
    thinking: { type: "enabled" },
  });
  assert.deepEqual(openAIThinkingOptions(thinkingPlan("minimax", "MiniMax-M3")), {
    thinking: { type: "adaptive" },
  });

  let nonDefault = 0;
  for (const provider of providerIds) {
    for (const model of modelPresets[provider] ?? []) {
      const plan = thinkingPlan(provider, model);
      if (plan.setting === "default") continue;
      nonDefault++;
      const options =
        provider === "anthropic"
          ? anthropicThinkingOptions(plan)
          : provider === "gemini"
            ? geminiThinkingOptions(plan)
            : provider === "ollama"
              ? ollamaThinkingOptions(plan)
              : openAIThinkingOptions(plan);
      assert.ok(
        Object.keys(options).length > 0,
        `${provider}/${model} (${plan.setting}) must produce a request field`,
      );
    }
  }
  assert.ok(nonDefault > 0);
});

test("思考档位标签可用于历史记录", () => {
  assert.equal(thinkingText("xhigh"), "思考档位 · xhigh");
  assert.equal(thinkingText("budget-32768"), "思考预算 · 32,768 tokens");
  assert.equal(thinkingText(undefined), "未记录思考配置");
});
