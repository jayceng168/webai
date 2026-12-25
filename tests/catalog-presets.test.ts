import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  isPresetModel,
  modelPresets,
  providerIds,
  providers,
  validModelName,
  type Provider,
} from "../server/catalog.ts";

const originalProviders = {
  openai: {
    name: "OpenAI",
    model: "gpt-4.1-mini",
    url: "https://api.openai.com/v1",
  },
  anthropic: {
    name: "Anthropic",
    model: "claude-sonnet-4-5",
    url: "https://api.anthropic.com/v1",
  },
  gemini: {
    name: "Google Gemini",
    model: "gemini-2.5-flash",
    url: "https://generativelanguage.googleapis.com/v1beta",
  },
  qwen: {
    name: "阿里云百炼",
    model: "qwen-vl-max-latest",
    url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
  siliconflow: {
    name: "硅基流动",
    model: "Qwen/Qwen2.5-VL-72B-Instruct",
    url: "https://api.siliconflow.cn/v1",
  },
  openrouter: {
    name: "OpenRouter",
    model: "openai/gpt-4o-mini",
    url: "https://openrouter.ai/api/v1",
  },
  ollama: {
    name: "Ollama",
    model: "qwen2.5vl:7b",
    url: "http://127.0.0.1:11434",
  },
} as const;

test("原有 provider、名称、默认模型与地址保持不变", () => {
  for (const [id, original] of Object.entries(originalProviders)) {
    assert.ok(providerIds.includes(id as Provider), `缺少原有 provider ${id}`);
    assert.deepEqual(providers[id as keyof typeof originalProviders], original);
  }
});

test("至少 15 个服务入口并覆盖主要图片模型服务", () => {
  assert.ok(providerIds.length >= 15, `只有 ${providerIds.length} 个服务入口`);
  for (const id of [
    "openai",
    "anthropic",
    "gemini",
    "qwen",
    "deepseek",
    "zhipu",
    "moonshot",
    "doubao",
    "mistral",
    "xai",
    "minimax",
    "openrouter",
  ]) {
    assert.ok(providerIds.includes(id as Provider), `缺少服务 ${id}`);
  }
  const names = providerIds.map((id) => providers[id].name).join(" ");
  assert.match(names, /OpenAI/i);
  assert.match(names, /Anthropic/i);
  assert.match(names, /Gemini/i);
  assert.match(names, /智谱/i);
  assert.match(names, /Kimi/i);
  assert.match(names, /豆包/i);
  assert.match(names, /Mistral/i);
});

test("每个 provider 都有非空且无重复的预设，总数至少 50 且全部通过 validModelName", () => {
  let total = 0;
  for (const id of providerIds) {
    const presets = modelPresets[id];
    assert.ok(presets.length > 0, `${id} 没有预设`);
    assert.equal(new Set(presets).size, presets.length, `${id} 预设重复`);
    for (const model of presets) {
      assert.match(model, validModelName, `${id} 的 ${model} 不是合法模型 ID`);
    }
    total += presets.length;
  }
  assert.ok(total >= 50, `预设总数只有 ${total}`);
});

test("默认模型对每个可调用服务都在它的预设中，compatible 支持请求时配置", () => {
  for (const id of providerIds) {
    if (id === "compatible") continue;
    const model = providers[id].model;
    assert.ok(model.length > 0, `${id} 默认模型为空`);
    assert.ok(isPresetModel(id, model), `${id} 默认模型 ${model} 不在预设`);
  }
  assert.equal(providers.compatible.url, "");
  assert.match(providers.compatible.name, /第三方中转/);
  assert.match(providers.compatible.name, /OpenAI 兼容/);
});

test("isPresetModel 只认精确预设：命中为 true，非预设为 false", () => {
  for (const id of providerIds) {
    for (const model of modelPresets[id]) assert.equal(isPresetModel(id, model), true);
    assert.equal(isPresetModel(id, "definitely-not-a-preset-model"), false);
  }
  assert.equal(isPresetModel("openai", "gpt-4o-mini "), false);
  assert.equal(isPresetModel("openai", "GPT-4O-MINI"), false);
});

test("compatible 是第三方中转，同时列出带与不带厂商前缀的常用预设", () => {
  const presets = modelPresets.compatible;
  assert.ok(presets.some((model) => model.includes("/")));
  assert.ok(presets.some((model) => !model.includes("/")));
  assert.ok(presets.includes("gpt-4o-mini"));
  assert.ok(presets.includes("openai/gpt-4o-mini"));
  for (const model of presets) assert.match(model, validModelName);
});

test("Ollama 保留本地入口并含常用图像模型预设", () => {
  assert.equal(providers.ollama.url, "http://127.0.0.1:11434");
  assert.equal(providers.ollama.model, "qwen2.5vl:7b");
  for (const model of ["qwen2.5vl:7b", "llava:7b", "gemma3:4b"]) {
    assert.ok(modelPresets.ollama.includes(model), `Ollama 缺少 ${model}`);
    assert.equal(isPresetModel("ollama", model), true);
  }
});

test("compatible 未选模型时有明确的空选提示", () => {
  const source = readFileSync(
    new URL("../src/ModelFields.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /请选择模型/);
});

test("新增服务只使用 HTTPS 的 OpenAI 兼容入口（Ollama 与 Magpie 保留本地）", () => {
  for (const id of providerIds) {
    if (id === "compatible") continue;
    const url = new URL(providers[id].url);
    if (id === "ollama" || id === "magpie") assert.equal(url.protocol, "http:");
    else assert.equal(url.protocol, "https:", `${id} 不是 HTTPS`);
    assert.equal(url.username, "");
    assert.equal(url.password, "");
  }
  assert.equal(new URL(providers.magpie.url).hostname, "127.0.0.1");
  for (const id of ["zhipu", "moonshot", "doubao", "mistral", "xai", "minimax"]) {
    assert.ok(providers[id as Provider].url.endsWith("/v1") || providers[id as Provider].url.endsWith("/v4") || providers[id as Provider].url.endsWith("/v3"), `${id} 不是常见 OpenAI 兼容路径`);
  }
});

test("catalog.ts 可以在浏览器加载：没有 Node 专属导入或运行时", () => {
  const source = readFileSync(new URL("../server/catalog.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["']node:/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\bprocess\./);
  assert.doesNotMatch(source, /\bBuffer\b/);
});
