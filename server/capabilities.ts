import type { Provider } from "./catalog.js";
import { thinkingPlan, type Effort, type ThinkingPlan } from "./thinking.js";

/** The two OpenAI-compatible relay protocols this application supports. */
export type ThinkingProtocol = "chat" | "responses";

/**
 * A normalized, allow-listed summary of what a third-party relay's /models
 * entry claims about thinking effort levels. Raw upstream text never leaves
 * the parser: only the six known effort names are kept.
 *
 * - `efforts` applies to both protocols; `chat` / `responses` are
 *   protocol-specific and take precedence over `efforts`.
 * - An empty array means a declaration exists but lists no usable level;
 *   `undefined` means the directory did not declare this field at all.
 * - `reasoning: false` is an explicit "reasoning not supported" statement.
 */
export type ModelCapability = {
  efforts?: string[];
  chat?: string[];
  responses?: string[];
  reasoning?: boolean;
  /** Per-protocol explicit reasoning support; undefined falls back to `reasoning`. */
  chatReasoning?: boolean;
  responsesReasoning?: boolean;
  /** Native protocol endpoints a Magpie model declares (normalized, allow-listed). */
  nativeEndpoints?: ThinkingProtocol[];
  /** The directory's boolean free tag; undefined means the field was absent. */
  free?: boolean;
  /** Allow-listed per-token price fields, kept as short decimal strings for display. */
  pricing?: Record<string, string>;
};

/** Known effort names, ascending. Anything else in an upstream payload is dropped. */
export const THINKING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const EFFORT_RANK = new Map<string, number>(
  THINKING_EFFORTS.map((effort, index) => [effort, index]),
);

// Field names that directly carry an effort list (or a protocol split).
const EFFORT_FIELDS = [
  "supported_efforts",
  "supported_reasoning_efforts",
  "reasoning_effort",
  "reasoning_effort_options",
  "reasoning_efforts",
  "reasoning_effort_levels",
  "supported_effort_levels",
  "effort_levels",
  "reasoning_levels",
  "supported_reasoning_levels",
  "thinking_efforts",
  "thinking_effort_levels",
] as const;

// Objects that wrap an enum-like list, e.g. { enum: ["low", "high"] }.
const ENUM_WRAPPER_FIELDS = [
  "enum",
  "enum_values",
  "values",
  "options",
  "allowed",
  "allowed_values",
  "choices",
] as const;

// Objects that can contain effort declarations.
const CONTAINER_FIELDS = [
  "reasoning",
  "thinking",
  "capabilities",
  "protocols",
  "protocol",
  "endpoints",
  "features",
] as const;

const SUPPORT_FLAG_FIELDS = [
  "supports_reasoning",
  "supports_thinking",
  "reasoning_supported",
  "thinking_supported",
] as const;

type Scope = "general" | "chat" | "responses";
type Draft = {
  values: Record<Scope, Set<string>>;
  declared: Record<Scope, boolean>;
  reasoning: Record<Scope, boolean | undefined>;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortEfforts(values: Iterable<string>): string[] {
  return [...new Set(values)]
    .filter((value) => EFFORT_RANK.has(value))
    .sort((left, right) => EFFORT_RANK.get(left)! - EFFORT_RANK.get(right)!);
}

function readEffortList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const found: string[] = [];
  for (const item of value.slice(0, 64)) {
    const candidate =
      typeof item === "string"
        ? item
        : isObject(item) && typeof item.effort === "string"
          ? item.effort
          : undefined;
    if (candidate === undefined) continue;
    const normalized = candidate.trim().toLowerCase();
    if (EFFORT_RANK.has(normalized)) found.push(normalized);
  }
  return sortEfforts(found);
}

function readNativeEndpoints(value: unknown): ThinkingProtocol[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const found = new Set<ThinkingProtocol>();
  for (const item of value.slice(0, 16)) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase().replace(/\/+$/, "");
    if (
      normalized === "/v1/chat/completions" ||
      normalized === "/chat/completions" ||
      normalized === "chat"
    ) {
      found.add("chat");
    } else if (
      normalized === "/v1/responses" ||
      normalized === "/responses" ||
      normalized === "responses"
    ) {
      found.add("responses");
    }
  }
  return (["chat", "responses"] as const).filter((protocol) => found.has(protocol));
}

const PRICING_FIELDS = ["prompt", "completion", "input_cache_read", "input_cache_write"] as const;

function readPricing(value: unknown): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  const pricing: Record<string, string> = {};
  for (const field of PRICING_FIELDS) {
    const raw = value[field];
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const text = String(raw).trim();
    if (!text || text.length > 40 || !Number.isFinite(Number(text))) continue;
    pricing[field] = text;
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

function declareEfforts(draft: Draft, scope: Scope, list: string[]): void {
  draft.declared[scope] = true;
  for (const effort of list) draft.values[scope].add(effort);
}

function noteReasoning(draft: Draft, value: unknown, scope: Scope): void {
  if (typeof value !== "boolean") return;
  if (value === false) draft.reasoning[scope] = false;
  else if (draft.reasoning[scope] === undefined) draft.reasoning[scope] = true;
}

function visit(draft: Draft, node: Record<string, unknown>, scope: Scope, depth: number): void {
  if (depth > 5) return;

  for (const field of EFFORT_FIELDS) {
    if (Object.hasOwn(node, field)) visitEffortValue(draft, node[field], scope, depth + 1, true);
  }

  for (const protocol of ["chat", "responses"] as const) {
    if (Object.hasOwn(node, protocol)) {
      visitEffortValue(draft, node[protocol], protocol, depth + 1, false);
    }
  }

  for (const container of CONTAINER_FIELDS) {
    if (!Object.hasOwn(node, container)) continue;
    const nested = node[container];
    if (typeof nested === "boolean") {
      if (container === "reasoning" || container === "thinking") noteReasoning(draft, nested, scope);
    } else if (isObject(nested)) {
      visit(draft, nested, scope, depth + 1);
      if (container === "reasoning" || container === "thinking") {
        noteReasoning(draft, nested.supported, scope);
        noteReasoning(draft, nested.enabled, scope);
      }
    }
  }

  for (const flag of SUPPORT_FLAG_FIELDS) {
    if (Object.hasOwn(node, flag)) noteReasoning(draft, node[flag], scope);
  }

  if (Array.isArray(node.supported_parameters)) {
    for (const parameter of node.supported_parameters.slice(0, 64)) {
      if (typeof parameter !== "string") continue;
      const name = parameter.trim().toLowerCase();
      if (name === "reasoning" || name === "reasoning_effort" || name === "include_reasoning") {
        noteReasoning(draft, true, scope);
        break;
      }
    }
  }
}

function visitEffortValue(
  draft: Draft,
  value: unknown,
  scope: Scope,
  depth: number,
  explicit: boolean,
): void {
  if (Array.isArray(value)) {
    const list = readEffortList(value)!;
    // An empty or all-unknown array is a declaration only when it came from
    // an effort-specific field. A generic chat/responses array (e.g. protocol
    // names) must not masquerade as an explicit empty declaration.
    if (explicit || list.length > 0) declareEfforts(draft, scope, list);
    return;
  }
  if (!isObject(value)) return;

  // Per-protocol split: { chat: [...], responses: [...] }.
  let protocolMap = false;
  for (const protocol of ["chat", "responses"] as const) {
    if (!Object.hasOwn(value, protocol)) continue;
    protocolMap = true;
    const entryValue = value[protocol];
    if (Array.isArray(entryValue)) {
      const list = readEffortList(entryValue)!;
      if (explicit || list.length > 0) declareEfforts(draft, protocol, list);
    } else if (isObject(entryValue)) {
      visit(draft, entryValue, protocol, depth + 1);
    }
  }
  if (protocolMap) return;

  // A map of effort name to flag: { low: true, high: true }.
  const named = Object.keys(value).filter(
    (key) => EFFORT_RANK.has(key.toLowerCase()) && value[key] === true,
  );
  if (named.length > 0) {
    declareEfforts(draft, scope, sortEfforts(named.map((key) => key.toLowerCase())));
    return;
  }

  // An enum wrapper: { enum: ["low", "high"] } or similar.
  for (const key of ENUM_WRAPPER_FIELDS) {
    if (Object.hasOwn(value, key)) visitEffortValue(draft, value[key], scope, depth + 1, explicit);
  }

  visit(draft, value, scope, depth + 1);
}

/**
 * Normalize one /models item from a compatible relay into a ModelCapability.
 * Returns undefined when the item carries no recognized declaration at all.
 * Unknown strings and raw upstream values are dropped, never copied.
 */
export function parseModelCapability(entry: unknown): ModelCapability | undefined {
  if (!isObject(entry)) return undefined;
  const draft: Draft = {
    values: { general: new Set(), chat: new Set(), responses: new Set() },
    declared: { general: false, chat: false, responses: false },
    reasoning: { general: undefined, chat: undefined, responses: undefined },
  };
  visit(draft, entry, "general", 0);

  const capability: ModelCapability = {};
  if (draft.declared.general) capability.efforts = sortEfforts(draft.values.general);
  if (draft.declared.chat) capability.chat = sortEfforts(draft.values.chat);
  if (draft.declared.responses) capability.responses = sortEfforts(draft.values.responses);
  if (draft.reasoning.general !== undefined) capability.reasoning = draft.reasoning.general;
  if (draft.reasoning.chat !== undefined) capability.chatReasoning = draft.reasoning.chat;
  if (draft.reasoning.responses !== undefined) {
    capability.responsesReasoning = draft.reasoning.responses;
  }
  const nativeEndpoints = readNativeEndpoints(entry.native_endpoints);
  if (nativeEndpoints !== undefined) capability.nativeEndpoints = nativeEndpoints;
  if (typeof entry.free === "boolean") capability.free = entry.free;
  const pricing = readPricing(entry.pricing);
  if (pricing !== undefined) capability.pricing = pricing;
  return Object.keys(capability).length > 0 ? capability : undefined;
}

/** Declared effort levels for a protocol: protocol-specific list first, then the shared one. */
export function capabilityEfforts(
  protocol: ThinkingProtocol,
  capability?: ModelCapability,
): string[] | undefined {
  if (!capability) return undefined;
  const specific = protocol === "chat" ? capability.chat : capability.responses;
  const list = specific !== undefined ? specific : capability.efforts;
  return list === undefined ? undefined : sortEfforts(list);
}

function highestEffort(list: readonly string[] | undefined): Effort | undefined {
  if (!list) return undefined;
  let best: Effort | undefined;
  let bestRank = -1;
  for (const value of list) {
    if (typeof value !== "string") continue;
    const normalized = value.trim().toLowerCase();
    const rank = EFFORT_RANK.get(normalized);
    if (rank !== undefined && rank > bestRank) {
      best = normalized as Effort;
      bestRank = rank;
    }
  }
  return best;
}

function defaultPlan(): ThinkingPlan {
  return { setting: "default", options: {} };
}

function protocolReasoning(
  capability: ModelCapability,
  protocol: ThinkingProtocol,
): boolean | undefined {
  const specific = protocol === "chat" ? capability.chatReasoning : capability.responsesReasoning;
  return specific !== undefined ? specific : capability.reasoning;
}

function planFromCapability(
  protocol: ThinkingProtocol,
  capability: ModelCapability,
): ThinkingPlan | undefined {
  if (protocolReasoning(capability, protocol) === false) return defaultPlan();
  const list = capabilityEfforts(protocol, capability);
  if (list === undefined) return undefined;
  const effort = highestEffort(list);
  if (effort === undefined) return defaultPlan();
  // openAIThinkingOptions reads options.reasoning_effort for Chat;
  // responsesThinkingOptions turns it into { reasoning: { effort } }.
  return { setting: effort, options: { reasoning_effort: effort } };
}

/**
 * Highest thinking plan for a provider/model/protocol.
 *
 * - Non-compatible providers keep the existing built-in thinkingPlan policy.
 * - For a compatible relay with a declared capability, only the highest
 *   allow-listed effort for that protocol is used (never probes upstream).
 *   An explicit empty declaration or reasoning:false means "default".
 * - For dynamic Magpie routing, without a declaration use provider default;
 *   do not infer an effort from an alias/preset.
 * - Other providers retain their established built-in policy.
 */
/** Providers whose explicit thinking choices come from a declared capability. */
export function thinkingCapabilityProvider(provider: Provider): boolean {
  return provider === "compatible" || provider === "magpie";
}

export function highestThinking(
  provider: Provider,
  model: string,
  protocol: ThinkingProtocol,
  capability?: ModelCapability,
): ThinkingPlan {
  if (provider === "magpie" && capability === undefined) return defaultPlan();
  if (!thinkingCapabilityProvider(provider) || capability === undefined) {
    return thinkingPlan(provider, model);
  }
  return planFromCapability(protocol, capability) ?? thinkingPlan(provider, model);
}

/**
 * The optional `thinking` request field's accepted values.
 *
 * `thinking: "highest"` is the user's explicit choice to use the highest
 * supported level. Omitting the field keeps the existing automatic policy.
 * For providers with declared capabilities (compatible relays and Magpie),
 * one of the model's declared effort names can also be chosen explicitly.
 * Every other value must be rejected by the caller rather than downgraded.
 */
export type ThinkingChoice = "highest" | Effort;

export function isThinkingChoice(value: unknown): value is ThinkingChoice {
  return (
    value === "highest" ||
    (typeof value === "string" &&
      (THINKING_EFFORTS as readonly string[]).includes(value))
  );
}

export type ThinkingSource = "declared" | "unsupported" | "builtin" | "default";

/** Where highestThinking's result came from, for display only. */
export function thinkingSource(
  provider: Provider,
  model: string,
  protocol: ThinkingProtocol,
  capability?: ModelCapability,
): ThinkingSource {
  if (thinkingCapabilityProvider(provider) && capability !== undefined) {
    if (protocolReasoning(capability, protocol) === false) return "unsupported";
    const list = capabilityEfforts(protocol, capability);
    if (list !== undefined) return highestEffort(list) === undefined ? "unsupported" : "declared";
  }
  if (provider === "magpie") return "default";
  return thinkingPlan(provider, model).setting === "default" ? "default" : "builtin";
}

/**
 * Whether an explicit `thinking: "highest"` choice can be honoured for this
 * provider/model/protocol. A declared or built-in top level is required:
 * callers must not turn an unsupported choice into a silent no-op request.
 */
export function thinkingChoiceSupported(
  provider: Provider,
  model: string,
  protocol: ThinkingProtocol,
  capability?: ModelCapability,
): boolean {
  const source = thinkingSource(provider, model, protocol, capability);
  return source === "declared" || source === "builtin";
}

/**
 * Whether one exact declared effort level can be chosen explicitly for this
 * provider/model/protocol. Never accepts a level outside the declaration.
 */
export function thinkingLevelSupported(
  provider: Provider,
  protocol: ThinkingProtocol,
  capability: ModelCapability | undefined,
  level: string,
): boolean {
  if (!thinkingCapabilityProvider(provider) || capability === undefined) return false;
  if (protocolReasoning(capability, protocol) === false) return false;
  return capabilityEfforts(protocol, capability)?.includes(level) === true;
}

/**
 * The plan for an explicit thinking choice: an exact declared level is sent
 * through the same `reasoning_effort` carrier as the automatic highest plan;
 * "highest" and omission keep the existing highestThinking policy.
 */
export function thinkingPlanForChoice(
  provider: Provider,
  model: string,
  protocol: ThinkingProtocol,
  capability?: ModelCapability,
  choice?: ThinkingChoice,
): ThinkingPlan {
  if (
    choice !== undefined &&
    choice !== "highest" &&
    thinkingLevelSupported(provider, protocol, capability, choice)
  ) {
    return { setting: choice, options: { reasoning_effort: choice } };
  }
  return highestThinking(provider, model, protocol, capability);
}
