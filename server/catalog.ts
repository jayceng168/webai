export const providers = {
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
  deepseek: {
    name: "DeepSeek（深度求索）",
    model: "deepseek-flash",
    url: "https://api.deepseek.com",
  },
  zhipu: {
    name: "智谱 GLM",
    model: "glm-5.4",
    url: "https://open.bigmodel.cn/api/paas/v4",
  },
  moonshot: {
    name: "Kimi（月之暗面）",
    model: "kimi-k3.1-pro",
    url: "https://api.moonshot.cn/v1",
  },
  doubao: {
    name: "豆包（火山方舟）",
    model: "doubao-seed-2-1-pro-260915",
    url: "https://ark.cn-beijing.volces.com/api/v3",
  },
  mistral: {
    name: "Mistral AI",
    model: "mistral-large-4-0",
    url: "https://api.mistral.ai/v1",
  },
  xai: {
    name: "xAI Grok",
    model: "grok-4.7",
    url: "https://api.grok.com/v1",
  },
  minimax: {
    name: "MiniMax",
    model: "MiniMax-M4",
    url: "https://api.minimax.cn/v1",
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
  magpie: {
    name: "Magpie 本机网关",
    model: "workbuddy-ai/deepseek-v4.1-flash",
    url: "http://127.0.0.1:3425/v1",
  },
  compatible: { name: "第三方中转（OpenAI 兼容）", model: "", url: "" },
};
export type Provider = keyof typeof providers;
export const providerIds = Object.keys(providers) as Provider[];
export const localProviderIds: readonly Provider[] = ["ollama", "magpie"];
export const isLocalProvider = (id: Provider): boolean =>
  localProviderIds.includes(id);
export const validModelName = /^[a-zA-Z0-9._:/-]{1,120}$/;
export const promptVersion = "geo-v6";
/** Structured fields from the response, not a verification of provider execution. */
export type ModelEvidence = {
  reportedModel?: string;
  fingerprint?: string;
  reportedEffort?: import("./thinking.js").Effort;
  reasoningTokens?: number;
  reasoningObserved?: true;
};
export type ProviderSettings = Record<
  Provider,
  { host: string; configured: boolean }
>;

// Suggested IDs, not a guarantee of availability for a particular account.
// Use the provider's directory for other names; the default is providers[id].model.
export const modelPresets: Record<Provider, readonly string[]> = {
  // https://developers.openai.com/api/docs/models/all
  openai: [
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.5-pro",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-pro",
    "gpt-5.2",
    "gpt-5.2-pro",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4o",
    "gpt-4o-mini",
  ],
  // https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions
  anthropic: [
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-sonnet-4-5",
    "claude-haiku-4-5",
  ],
  // https://ai.google.dev/gemini-api/docs/models
  gemini: [
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-helium",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.1-pro-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-flash",
    "gemini-2.5-pro",
  ],
  // https://help.aliyun.com/zh/model-studio/vision
  qwen: [
    "qwen4-max",
    "qwen3.8-max",
    "qwen3.7-plus",
    "qwen3.7-flash",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "qwen3.5-plus",
    "qwen3-vl-plus",
    "qwen-vl-max-latest",
    "qwen-vl-plus",
  ],
  // https://api-docs.deepseek.com/zh-cn/guides/vision/
  deepseek: ["deepseek-flash"],
  // https://docs.bigmodel.cn/cn/guide/start/model-overview
  zhipu: [
    "glm-5.4",
    "glm-5.3-flash",
    "glm-5.3-flashx",
    "glm-5.3-flashx-legal",
    "glm-5v-turbo",
    "glm-4.6v",
    "glm-4.6v-flash",
    "glm-4.1v-thinking-flash",
    "glm-4.1v-thinking-flashx",
  ],
  // https://platform.kimi.com/docs/models
  moonshot: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3"],
  // https://docs.volcengine.com/docs/ark/model-list?lang=zh
  doubao: [
    "doubao-seed-2-1-pro-260915",
    "doubao-seed-2-1-lite-260915",
    "doubao-seed-2-1-turbo-260628",
    "doubao-seed-2-2-turbo-261215",
    "doubao-seed-2-0-pro-260215",
  ],
  // https://docs.mistral.ai/inference/conversations/vision
  mistral: [
    "mistral-large-4-0",
    "mistral-large-2512",
    "mistral-medium-2508",
    "mistral-small-2506",
    "mistral-small-latest",
    "ministral-14b-2512",
    "ministral-8b-2512",
    "ministral-3b-2512",
  ],
  // https://docs.grok.com/developers/model-capabilities/images/understanding
  xai: [
    "grok-4.7",
    "grok-4.6",
    "grok-4.5",
    "grok-4.3",
    "grok-4.20-0309-reasoning",
  ],
  // https://platform.minimaxi.com/docs/guides/models-intro
  minimax: [
    "MiniMax-M4",
    "MiniMax-M4-Highspeed",
    "MiniMax-M3.1-Flash",
    "MiniMax-M3",
  ],
  siliconflow: ["Qwen/Qwen2.5-VL-72B-Instruct", "Pro/moonshotai/Kimi-K2.6"],
  // https://openrouter.ai/api/v1/models (architecture.input_modalities includes image)
  openrouter: [
    "openai/gpt-6.3-astra",
    "openai/gpt-6.2-sol",
    "openai/gpt-6.1-terra",
    "openai/gpt-6-luna",
    "openai/gpt-5.6-sol",
    "openai/gpt-5.5",
    "openai/gpt-5.4",
    "openai/gpt-5.2",
    "openai/gpt-4.1",
    "openai/gpt-4.1-mini",
    "openai/gpt-4o",
    "openai/gpt-4o-mini",
    "anthropic/claude-fable-5.2",
    "anthropic/claude-opus-5.5",
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-haiku-5.5",
    "anthropic/claude-sonnet-5",
    "anthropic/claude-opus-4.8",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-sonnet-4.5",
    "anthropic/claude-haiku-4.5",
    "google/gemini-4-carbon",
    "google/gemini-4-neon",
    "google/gemini-helium",
    "google/gemini-4-hydrogen",
    "google/gemini-3.8-flash",
    "google/gemini-3.6-flash",
    "google/gemini-3.1-pro-preview",
    "qwen/qwen3-vl-235b-a22b-instruct",
    "qwen/qwen4-max",
    "qwen/qwen3.8-max",
    "qwen/qwen3.7-plus",
    "qwen/qwen2.5-vl-72b-instruct",
    "z-ai/glm-5.4",
    "z-ai/glm-5.3-flashx",
    "moonshotai/kimi-k3.1-pro",
    "moonshotai/kimi-k3",
    "mistralai/mistral-large-4-0",
    "mistralai/mistral-large-2512",
    "mistralai/ministral-14b-2512",
    "x-ai/grok-4.7",
    "x-ai/grok-4.6",
    "x-ai/grok-4.5",
    "x-ai/grok-4.3",
    "minimax/minimax-m4",
    "minimax/minimax-m3.1-flash",
    "minimax/minimax-m3",
    "deepseek/deepseek-v4.1-flash-1214",
  ],
  // Local Ollama keeps its original default. Tags verified at
  // https://ollama.com/library/{qwen2.5vl,llava,gemma3,llama3.2-vision}/tags
  ollama: [
    "qwen2.5vl:7b",
    "qwen2.5vl:3b",
    "qwen2.5vl:32b",
    "qwen2.5vl:72b",
    "llava:7b",
    "llava:13b",
    "llava:34b",
    "gemma3:4b",
    "gemma3:12b",
    "gemma3:27b",
    "llama3.2-vision:11b",
    "llama3.2-vision:90b",
  ],
  // Magpie's optional loopback gateway (GET http://127.0.0.1:3425/v1/models).
  // Only free-tagged models verified against the live directory are presets;
  // read the directory to discover the rest and each model's declared
  // thinking levels and native protocol endpoints.
  magpie: [
    "workbuddy-ai/deepseek-v4.1-flash",
    "workbuddy-ai/hy4flash-free",
    "workbuddy/hy4flash-free",
  ],
  // Third-party OpenAI-compatible relay: common gateway naming styles, with
  // and without a vendor prefix. The receiver can be supplied per request;
  // COMPATIBLE_BASE_URL is only an optional site-wide default.
  compatible: [
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-5.4",
    "gpt-5.5",
    "claude-sonnet-4-5",
    "claude-sonnet-4.5",
    "claude-opus-4-7",
    "claude-haiku-4-5",
    "gemini-2.5-flash",
    "gemini-3.8-flash",
    "qwen-vl-max-latest",
    "qwen3-vl-plus",
    "glm-5.4",
    "kimi-k3.1-pro",
    "mistral-large-4-0",
    "grok-4.7",
    "MiniMax-M4",
    "doubao-seed-2-1-pro-260915",
    "deepseek-flash",
    "deepseek-v4.1-flash-1214",
    "openai/gpt-4o",
    "openai/gpt-4o-mini",
    "openai/gpt-4.1-mini",
    "openai/gpt-5.4",
    "anthropic/claude-sonnet-4.5",
    "anthropic/claude-opus-5",
    "google/gemini-4-carbon",
    "google/gemini-3.8-flash",
    "qwen/qwen2.5-vl-72b-instruct",
    "z-ai/glm-5.4",
    "moonshotai/kimi-k3.1-pro",
    "mistralai/mistral-large-4-0",
    "x-ai/grok-4.7",
    "minimax/minimax-m4",
    "deepseek/deepseek-v4.1-flash-1214",
  ],
};

export function isPresetModel(provider: Provider, model: string): boolean {
  const presets = modelPresets[provider];
  return Array.isArray(presets) && presets.includes(model);
}
