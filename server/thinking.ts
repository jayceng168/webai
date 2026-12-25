import type { Provider } from "./catalog.js";

// The selector and the actual image request use the same policy. Persist the
// requested setting, never a model's claim about how much reasoning it did.
export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingSetting = Effort | "enabled" | "adaptive" | "budget-24576" | "budget-32768" | "default";
export type ThinkingPlan = {
  setting: ThinkingSetting;
  // Adapter-specific options, applied only to photo inference. Gemini puts
  // these under generationConfig, the other protocols at the request root.
  options: {
    reasoning_effort?: Effort;
    reasoning?: { effort: Effort; exclude?: true } | { enabled: true; exclude: true };
    output_config?: { effort: Effort };
    thinking?: { type: "adaptive" } | { type: "enabled"; budget_tokens?: number };
    thinkingConfig?: { thinkingLevel: "HIGH" | "XHIGH" } | { thinkingBudget: number };
    max_tokens?: number;
    enable_thinking?: true;
    thinking_budget?: number;
    think?: true;
  };
};

const fallback = (): ThinkingPlan => ({ setting: "default", options: {} });
function chat(effort: Effort): ThinkingPlan {
  return { setting: effort, options: { reasoning_effort: effort } };
}

/**
 * Options allowed by the currently used OpenAI-compatible Chat adapter.
 * Magpie 0.1.7030 reads Chat reasoning_effort (and only falls back to
 * reasoning.effort/output_config.effort/thinking when it is absent), then
 * sends Chat upstreams the root reasoning_effort or Responses upstreams
 * reasoning.effort. Keep this request carrier as reasoning_effort.
 */
export function openAIThinkingOptions(plan: ThinkingPlan): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (plan.options.reasoning_effort) options.reasoning_effort = plan.options.reasoning_effort;
  if (plan.options.reasoning) options.reasoning = plan.options.reasoning;
  if (plan.options.enable_thinking) options.enable_thinking = true;
  if (plan.options.thinking_budget) options.thinking_budget = plan.options.thinking_budget;
  if (plan.options.thinking) options.thinking = plan.options.thinking;
  return options;
}

/**
 * Options allowed by the OpenAI-compatible Responses adapter.
 * Magpie 0.1.7030 reads only reasoning.effort from a Responses request and
 * writes it back as reasoning.effort (also when translating to Chat).
 * "max" is a requested effort level, not a guaranteed duration.
 */
export function responsesThinkingOptions(plan: ThinkingPlan): Record<string, unknown> {
  return plan.options.reasoning_effort
    ? { reasoning: { effort: plan.options.reasoning_effort } }
    : {};
}

export function anthropicThinkingOptions(plan: ThinkingPlan): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (plan.options.thinking) options.thinking = plan.options.thinking;
  if (plan.options.output_config) options.output_config = plan.options.output_config;
  return options;
}

export function geminiThinkingOptions(plan: ThinkingPlan): Record<string, unknown> {
  return plan.options.thinkingConfig ? { thinkingConfig: plan.options.thinkingConfig } : {};
}

export function ollamaThinkingOptions(plan: ThinkingPlan): Record<string, unknown> {
  return plan.options.think ? { think: true } : {};
}

// https://developers.openai.com/api/docs/guides/reasoning
// Some models accept max in Responses but not in Chat Completions.
function openAIEffort(model: string): Effort | undefined {
  if (/^gpt-(?:6(?:\.[123])?|5\.6)-(?:astra|sol|terra|luna)(?:-pro)?$/.test(model)) return "xhigh";
  if (/^gpt-5\.(?:2|4|5)(?:-pro|-mini|-nano)?$/.test(model)) return "xhigh";
  if (/^(?:gpt-5(?:\.1|-mini|-nano)?|o3|o4-mini)$/.test(model)) return "high";
}

function geminiEffort(model: string) {
  if (/^gemini-(?:4-(?:neon|hydrogen)|helium)$/.test(model)) return "xhigh";
  if (/^gemini-(?:4-(?:carbon|argon)|3(?:\.[15678])?-(?:pro|flash|flash-lite)(?:-preview)?)$/.test(model)) return "high";
}

function grokEffort(model: string) {
  if (/^grok-4\.[67]$/.test(model)) return "xhigh";
  if (/^grok-4\.[35]$/.test(model)) return "high";
}

// https://openrouter.ai/api/v1/models → reasoning.supported_efforts. Router
// slugs and supported controls are not interchangeable with native endpoints.
function routerEffort(id: string): Effort | undefined {
  const [vendor, name] = id.split("/");
  if (!name || id !== `${vendor}/${name}`) return;
  switch (vendor) {
    case "openai": return openAIEffort(name);
    case "google": return geminiEffort(name);
    case "x-ai": return grokEffort(name);
    case "anthropic":
      if (/^claude-(?:fable-5(?:\.[12])?|(?:opus|sonnet)-(?:5(?:\.5)?|4\.[678])|haiku-5\.5)$/.test(name)) return "max";
      break;
    case "qwen":
      if (/^qwen(?:4-max|3\.8-max(?:-0902|-prime)?)$/.test(name)) return "xhigh";
      break;
    case "z-ai": if (/^glm-5\.(?:4|3-flashx?(?:-legal)?)$/.test(name)) return "max"; break;
    case "moonshotai": if (/^kimi-k3(?:\.1-pro)?$/.test(name)) return "max"; break;
    case "minimax": if (/^minimax-m(?:4|3\.1-flash)$/.test(name)) return "max"; break;
    case "deepseek": if (/^deepseek-v4\.1-flash(?:-1214|-1017)?$/.test(name)) return "max"; break;
    case "mistralai": if (name === "mistral-large-4-0") return "high";
  }
}

export function thinkingPlan(provider: Provider, model: string): ThinkingPlan {
  switch (provider) {
    case "openai": {
      const id = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
      const effort = openAIEffort(id);
      if (!effort) return fallback();
      // This application deliberately uses Chat Completions for every
      // provider. Responses-only Pro models must stay at their service
      // default rather than receiving an option that Chat rejects.
      if (id.endsWith("-pro")) return fallback();
      return chat(effort === "max" ? "xhigh" : effort);
    }
    case "compatible": {
      // Chat-only gateway: do not assume support for Responses or native
      // vendor extensions, even if an alias contains a vendor name.
      const effort = openAIEffort(model.replace(/^openai\//, ""));
      return effort ? chat(effort === "max" ? "xhigh" : effort) : fallback();
    }
    case "openrouter": {
      const effort = routerEffort(model);
      if (effort) return { setting: effort, options: { reasoning: { effort, exclude: true } } };
      if (/^(?:anthropic\/claude-(?:sonnet|haiku)-4\.5|minimax\/minimax-m3|qwen\/qwen3\.7-plus)$/.test(model)) {
        return { setting: "enabled", options: { reasoning: { enabled: true, exclude: true } } };
      }
      break;
    }
    case "anthropic": {
      // https://platform.claude.com/docs/en/build-with-claude/effort
      const id = model.replace(/-\d{8}$/, "");
      if (/^claude-(?:fable-5(?:-[12])?|(?:opus|sonnet)-(?:5(?:-5)?|4-[678])|haiku-5-5)$/.test(id)) {
        return { setting: "max", options: {
          thinking: { type: "adaptive" }, output_config: { effort: "max" }, max_tokens: 32768,
        } };
      }
      // Manual thinking only. Reserve space for the JSON answer in addition
      // to the budget. This is a token limit, not a named effort level.
      if (/^claude-(?:sonnet|haiku)-4-5$/.test(id)) {
        return { setting: "budget-32768", options: {
          thinking: { type: "enabled", budget_tokens: 32768 }, max_tokens: 36864,
        } };
      }
      break;
    }
    case "gemini": {
      // https://ai.google.dev/gemini-api/docs/generate-content/thinking
      const effort = geminiEffort(model);
      if (effort) return { setting: effort, options: { thinkingConfig: { thinkingLevel: effort === "xhigh" ? "XHIGH" : "HIGH" } } };
      if (/^gemini-2\.5-flash(?:-lite)?$/.test(model)) return { setting: "budget-24576", options: { thinkingConfig: { thinkingBudget: 24576 } } };
      if (model === "gemini-2.5-pro") return { setting: "budget-32768", options: { thinkingConfig: { thinkingBudget: 32768 } } };
      break;
    }
    case "qwen":
      // DashScope forbids combining a budget and an effort level. Models
      // with only a switch use their native full budget when left uncapped.
      if (/^qwen(?:4-max|3\.8-(?:max(?:-0902)?|flash)|3\.6-flash)$/.test(model)) {
        // DashScope documents reasoning_effort and thinking_budget as
        // mutually exclusive. Use the highest named effort, without a second
        // switch that would make some compatible endpoints reject the body.
        if (/^qwen3\.8-/.test(model)) return { setting: "xhigh", options: { reasoning_effort: "xhigh" } };
        if (model === "qwen3.6-flash") return { setting: "enabled", options: { enable_thinking: true } };
        return { setting: "max", options: { reasoning_effort: "max" } };
      }
      if (/^qwen(?:3\.[567]-(?:plus|flash)|3-vl-plus)$/.test(model)) return { setting: "enabled", options: { enable_thinking: true } };
      break;
    case "deepseek":
      if (/^deepseek-(?:flash|v4\.1-flash(?:-1214)?)$/.test(model)) {
        return { setting: "max", options: { thinking: { type: "enabled" }, reasoning_effort: "max" } };
      }
      break;
    case "zhipu":
      if (/^glm-5\.(?:4|3(?:-flashx?(?:-legal)?)?|2)$/.test(model)) {
        return { setting: "max", options: { thinking: { type: "enabled" }, reasoning_effort: "max" } };
      }
      if (/^glm-(?:5v-turbo|4\.6v(?:-flash)?)$/.test(model)) return { setting: "enabled", options: { thinking: { type: "enabled" } } };
      break;
    case "moonshot":
      if (/^kimi-k3(?:\.1-pro(?:-highspeed)?)?$/.test(model)) return chat("max");
      break;
    case "doubao":
      if (model === "doubao-seed-2-2-turbo-261215") return chat("max");
      if (/^doubao-seed-2-(?:1-(?:(?:pro|lite)-260915|turbo-260628)|0-pro-260215)$/.test(model)) return chat("high");
      break;
    case "mistral":
      if (model === "mistral-large-4-0") return chat("high");
      break;
    case "xai": {
      const effort = grokEffort(model);
      if (effort) return chat(effort);
      break;
    }
    case "minimax":
      if (/^MiniMax-M(?:4(?:-Highspeed)?|3\.1-Flash)$/.test(model)) return chat("max");
      if (model === "MiniMax-M3") return { setting: "adaptive", options: { thinking: { type: "adaptive" } } };
      break;
    case "siliconflow":
      if (model === "Pro/moonshotai/Kimi-K2.6") return { setting: "budget-32768", options: { enable_thinking: true, thinking_budget: 32768 } };
      break;
    case "ollama":
      if (/^(?:gemma4|qwen3-vl)(?::(?:latest|[e0-9]+b(?:-thinking)?))?$/.test(model)) return { setting: "enabled", options: { think: true } };
      break;
    case "magpie":
      // Magpie aliases can route dynamically. Until a fresh /models directory
      // declares an effort for this receiver/protocol, do not infer a level
      // from a preset name or claim that the provider default is "highest".
      break;
  }
  return fallback();
}

export function thinkingText(setting?: ThinkingSetting | null): string {
  switch (setting) {
    case "none": case "minimal": case "low": case "medium": case "high": case "xhigh": case "max": return `思考档位 · ${setting}`;
    case "budget-24576": return "思考预算 · 24,576 tokens";
    case "budget-32768": return "思考预算 · 32,768 tokens";
    case "enabled": return "开启思考 · 不指定档位";
    case "adaptive": return "自适应思考";
    case "default": return "服务商默认 · 不指定档位";
    default: return "未记录思考配置";
  }
}
