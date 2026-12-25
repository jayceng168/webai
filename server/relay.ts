import { validModelName, type ModelEvidence } from "./catalog.js";
import { isThinkingChoice } from "./capabilities.js";
import type { ThinkingPlan } from "./thinking.js";
import { responsesThinkingOptions } from "./thinking.js";

export type RelayProtocol = "chat" | "responses";

/** Safe message that may be shown to the signed-in user. */
export class PublicError extends Error {}

export const relayModelNamespace = "relayv1:";

/**
 * Saved relay runs use `relayv1:` IDs generated on the server. A raw client
 * model name must never use that namespace, otherwise it could impersonate a
 * stored run or be mistaken for a provider model ID.
 */
export function isReservedRelayModel(model: string): boolean {
  return model.startsWith(relayModelNamespace);
}

export type RelayErrorStage = "catalog" | "preflight" | "photo";

export type Relay403Reason =
  | "endpoint_disabled"
  | "model_permission"
  | "model_unavailable"
  | "permission_related"
  | "image_unsupported"
  | "image_rejected"
  | "image_too_large"
  | "quota"
  | "rate_limit"
  | "unknown";

const relay403EndpointTokens = new Set([
  "endpoint_disabled",
  "endpoint_not_enabled",
  "endpoint_not_supported",
  "unsupported_endpoint",
]);

const relay403ModelTokens = new Set([
  "model_not_allowed",
  "model_not_permitted",
  "model_permission_denied",
  "model_access_denied",
  "model_forbidden",
]);

const relay403ModelUnavailableTokens = new Set([
  "model_not_found",
  "model_not_available",
  "model_not_supported",
  "model_does_not_exist",
  "model_not_exist",
  "unknown_model",
  "invalid_model",
]);

const relay403PermissionTokens = new Set([
  "permission_denied",
  "permission_error",
  "access_denied",
  "forbidden",
  "forbidden_error",
  "insufficient_permissions",
  "insufficient_permission",
  "token_permission_denied",
  "token_not_allowed",
  "token_forbidden",
  "token_access_denied",
]);

const relay403ImageUnsupportedTokens = new Set([
  "image_not_supported",
  "image_unsupported",
  "unsupported_image",
  "image_input_not_supported",
  "image_input_unsupported",
  "model_not_support_image",
  "model_not_support_vision",
  "vision_not_supported",
]);

const relay403ImageRejectedTokens = new Set([
  "invalid_image",
  "invalid_image_url",
  "invalid_image_format",
  "unsupported_image_format",
  "image_size_invalid",
]);

const relay403ImageTooLargeTokens = new Set([
  "image_too_large",
]);

const relay403QuotaTokens = new Set([
  "insufficient_quota",
  "insufficient_user_quota",
  "quota_exceeded",
  "quota_exhausted",
  "insufficient_balance",
  "balance_insufficient",
  "billing_hard_limit_reached",
]);

const relay403RateLimitTokens = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "too_many_requests",
]);

function relay403Tokens(body: unknown): string[] {
  const root = asObject(body);
  if (!root) return [];
  const candidates: JsonObject[] = [root];
  const first = asObject(root.error);
  if (first) {
    candidates.push(first);
    const nested = asObject(first.error);
    if (nested) candidates.push(nested);
  }
  const tokens: string[] = [];
  for (const candidate of candidates) {
    for (const key of ["code", "type", "status"]) {
      const value = candidate[key];
      if (typeof value !== "string") continue;
      const token = value.trim().toLowerCase().replace(/-/g, "_");
      if (token && token.length <= 64) tokens.push(token);
    }
  }
  return tokens;
}

/**
 * Only structured, allow-listed error fields are considered. Upstream prose
 * (message, raw text, HTML) is never matched and can never become a reason.
 */
export function relay403Reason(
  body: unknown,
  stage: RelayErrorStage,
): Relay403Reason {
  const tokens = relay403Tokens(body);
  const has = (set: Set<string>) => tokens.some((token) => set.has(token));
  if (has(relay403EndpointTokens)) return "endpoint_disabled";
  if (has(relay403ModelTokens)) return "model_permission";
  if (has(relay403ModelUnavailableTokens)) return "model_unavailable";
  if (stage === "photo") {
    if (has(relay403ImageUnsupportedTokens)) return "image_unsupported";
    if (has(relay403ImageRejectedTokens)) return "image_rejected";
    if (has(relay403ImageTooLargeTokens)) return "image_too_large";
  }
  if (has(relay403QuotaTokens)) return "quota";
  if (has(relay403RateLimitTokens)) return "rate_limit";
  if (has(relay403PermissionTokens)) return "permission_related";
  return "unknown";
}

function relay403ReasonText(
  reason: Relay403Reason,
  stage: RelayErrorStage,
): string {
  if (reason === "endpoint_disabled")
    return stage === "catalog"
      ? "模型目录接口未开放。请按该网关的文档或公告确认该接口是否已开通。"
      : "接口未开放。请按该网关的文档或公告确认所选模型与所选协议是否已开通。";
  if (reason === "model_permission")
    return "该模型被权限策略拒绝。请在网关控制台核对令牌可用的模型范围与分组权限。";
  if (reason === "model_unavailable")
    return "模型不存在或不可用。请核对模型名称，或刷新网关提供的模型列表。";
  if (reason === "permission_related")
    return "上游返回了权限相关错误码，但无法确认具体是哪一级权限。请逐项核对网关控制台的令牌权限、分组、模型与接口设置。";
  if (reason === "image_unsupported")
    return "该模型或接口不支持图片输入。请更换支持图片输入的模型。";
  if (reason === "image_rejected")
    return "图片被拒绝。请检查图片格式、大小与内容是否符合该网关的要求。";
  if (reason === "image_too_large")
    return "图片过大。请压缩或缩小图片后重试。";
  if (reason === "quota")
    return "额度或配额不足。请在网关控制台核对账户余额与令牌额度。";
  if (reason === "rate_limit")
    return "请求触发限流。请稍后重试，并查看网关的限流说明。";
  return stage === "catalog"
    ? "无法从响应中确认具体原因。请查看网关控制台中的令牌权限与模型目录接口是否开放，或直接使用预设模型列表，稍后再试。"
    : "无法从响应中确认具体原因。请核对网关控制台中的令牌权限、所选模型与所选协议是否已开放，以及账户配额与限流；如仍无法确认，请查看网关文档或联系网关管理员。";
}

function relayStageLabel(
  stage: RelayErrorStage,
  protocol?: RelayProtocol,
): string {
  if (stage === "catalog") return "模型目录请求（GET /models）";
  const stageName = stage === "preflight" ? "文本预检" : "照片推理";
  if (protocol === "responses") return `${stageName}（Responses 协议）`;
  if (protocol === "chat") return `${stageName}（Chat Completions 协议）`;
  return stageName;
}

/** Fixed safe text for a 403 with the stage and an allow-listed reason only. */
export function relay403Message(
  providerName: string,
  stage: RelayErrorStage,
  protocol: RelayProtocol | undefined,
  body: unknown,
): string {
  const reason = relay403Reason(body, stage);
  return `${providerName} ${relayStageLabel(stage, protocol)}被拒绝（HTTP 403）：${relay403ReasonText(reason, stage)}`;
}

const relayErrorBodyLimit = 8 * 1024;
const relayErrorBodyTimeoutMs = 1000;

/**
 * Read a small, strictly bounded structured error body for classification.
 * Returns null for HTML, invalid JSON, oversized bodies, timeouts or aborts.
 * Callers must never echo the returned data.
 */
export async function readRelayErrorBody(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  const body = response.body;
  if (!body || signal.aborted) {
    await body?.cancel().catch(() => {});
    return null;
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > relayErrorBodyLimit) {
      await body.cancel().catch(() => {});
      return null;
    }
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void reader.cancel().catch(() => {});
  };
  const timer = setTimeout(stop, relayErrorBodyTimeoutMs);
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (stopped) return null;
      total += value.byteLength;
      if (total > relayErrorBodyLimit) {
        stop();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  if (stopped) return null;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(combined));
  } catch {
    return null;
  }
}

/**
 * Fixed, actionable HTTP error text. Upstream bodies, headers and URLs are
 * deliberately never included: relays may echo API keys or private text.
 */
export function providerHttpMessage(
  providerName: string,
  status: number,
  protocol?: RelayProtocol,
): string {
  const prefix = `${providerName} 返回 HTTP ${status}`;
  if (status === 401)
    return `${prefix}：鉴权失败，请检查该服务商或中转自己的 API Key 是否正确。`;
  if (status === 403)
    return `${prefix}：鉴权失败或无权访问所选接口。请检查该服务商或中转自己的 API Key、账户权限，以及所选协议是否已开放（可核对服务商文档后尝试切换协议）。`;
  if (status === 404 || status === 405) {
    if (protocol === "responses")
      return `${prefix}：未找到 Responses 接口。请检查中转地址是否为根域或 /v1 前缀，或改用 Chat Completions 协议后重试。`;
    if (protocol === "chat")
      return `${prefix}：未找到 Chat Completions 接口。请检查中转地址是否为根域或 /v1 前缀，或改用 Responses 协议后重试。`;
    return `${prefix}：未找到接口，请检查服务商地址、模型名称、API Key 和账户状态。`;
  }
  if (status === 429)
    return `${prefix}：请求过于频繁或额度不足，请稍后重试。`;
  if (status === 400 || status === 422)
    return `${prefix}：请求被拒绝，请确认模型名称、模型是否支持图片输入，以及所选协议是否受支持。`;
  if (status >= 500)
    return `${prefix}：服务商暂时不可用，请稍后重试。`;
  return `${prefix}，请检查模型名称、API Key 和服务商账户状态。`;
}

/** Request body for an OpenAI-compatible Responses endpoint. */
export function responsesRequestBody(
  model: string,
  image: Buffer | null,
  plan: ThinkingPlan,
  schema: string,
  checkText: string,
  thinkingOnCheck = false,
  stream = false,
): Record<string, unknown> {
  return {
    model,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: image ? schema : checkText },
          ...(image
            ? [
                {
                  type: "input_image",
                  image_url:
                    "data:image/jpeg;base64," + image.toString("base64"),
                },
              ]
            : []),
        ],
      },
    ],
    store: false,
    ...(stream ? { stream: true } : {}),
    ...(image
      ? responsesThinkingOptions(plan)
      : thinkingOnCheck
        ? responsesThinkingOptions(plan)
        : { max_output_tokens: 16 }),
  };
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/**
 * Extract assistant text from a Responses API payload. Handles message output
 * items with output_text/text parts as well as relays that expose the SDK's
 * top-level `output_text` convenience field. Throws only fixed safe messages.
 */
export function parseResponsesText(
  data: unknown,
  providerName: string,
  image: boolean,
): string {
  const root = asObject(data);
  if (!root)
    throw new PublicError(
      `${providerName} 返回的数据格式无效，请检查中转是否支持 Responses 协议。`,
    );
  if (root.error != null && root.error !== false && root.error !== "")
    throw new PublicError(
      `${providerName} 返回了失败的 Responses 结果，请检查模型名称、API Key 或切换协议后重试。`,
    );
  const status = typeof root.status === "string" ? root.status : "";
  if (status === "failed")
    throw new PublicError(
      `${providerName} 返回了失败的 Responses 结果，请检查模型名称、API Key 或切换协议后重试。`,
    );

  let text = "";
  let refusal = false;
  if (typeof root.output === "string") text = root.output;
  if (Array.isArray(root.output)) {
    for (const entry of root.output) {
      const item = asObject(entry);
      if (!item || item.type === "reasoning") continue;
      if (item.type === "output_text" && typeof item.text === "string") {
        text += item.text;
        continue;
      }
      if (typeof item.content === "string") {
        text += item.content;
        continue;
      }
      if (!Array.isArray(item.content)) continue;
      for (const part of item.content) {
        const block = asObject(part);
        if (!block) continue;
        if (
          (block.type === "output_text" || block.type === "text") &&
          typeof block.text === "string"
        )
          text += block.text;
        else if (block.type === "refusal") refusal = true;
      }
    }
  }
  if (!text && typeof root.output_text === "string") text = root.output_text;

  if (!image) return "";
  if (status === "incomplete") {
    const details = asObject(root.incomplete_details);
    const reason =
      typeof details?.reason === "string" ? details.reason : "";
    throw new PublicError(
      reason === "content_filter"
        ? `${providerName} 因内容过滤未完成回答，请更换照片或模型后重试。`
        : `${providerName} 的 Responses 回答未完成，请更换模型或稍后重试。`,
    );
  }
  if (!text && refusal)
    throw new PublicError(
      `${providerName} 拒绝回答此请求，请更换模型后重试。`,
    );
  if (!text)
    throw new PublicError(
      `${providerName} 没有返回地点猜测，请确认该中转支持 Responses 协议并更换模型后重试。`,
    );
  return text;
}

/** Upper bound for a streamed Responses answer (matches the JSON envelope). */
export const responsesStreamLimitBytes = 1024 * 1024;
// Repeated SSE framing and discarded reasoning can dwarf a small JSON answer.
// Bound both independently; do not extend the limit on non-streaming JSON.
export const streamTransportLimitBytes = 16 * responsesStreamLimitBytes;

function streamedAnswer() {
  let bytes = 0;
  let text = "";
  return {
    get text() { return text; },
    append(part: string) {
      bytes += Buffer.byteLength(part, "utf8");
      if (bytes > responsesStreamLimitBytes) throw new PublicError(responsesTooLargeMessage);
      text += part;
    },
  };
}

export type ResponsesStreamOptions = {
  signal?: AbortSignal;
  limitBytes?: number;
};

export type ResponsesStreamResult = {
  text: string;
  evidence: ModelEvidence;
};

const responsesTooLargeMessage =
  "服务商返回的内容过大，无法解析，请更换模型或稍后重试。";

function responsesInvalidFormatMessage(providerName: string): string {
  return `${providerName} 返回的数据格式无效，请检查中转是否支持 Responses 协议。`;
}

function responsesFailedMessage(providerName: string): string {
  return `${providerName} 返回了失败的 Responses 结果，请检查模型名称、API Key 或切换协议后重试。`;
}

function responsesIncompleteMessage(
  providerName: string,
  payload: JsonObject,
): string {
  const details = asObject(payload.incomplete_details);
  const reason = typeof details?.reason === "string" ? details.reason : "";
  return reason === "content_filter"
    ? `${providerName} 因内容过滤未完成回答，请更换照片或模型后重试。`
    : `${providerName} 的 Responses 回答未完成，请更换模型或稍后重试。`;
}

// A usage-only terminal chunk may arrive *after* finish_reason. Merge only
// present fields and never copy generated reasoning text or the usage object.
export function providerEvidence(data: JsonObject, key: string): ModelEvidence {
  const safe = (value: unknown) =>
    typeof value === "string" &&
    validModelName.test(value) &&
    !(key && value.includes(key))
      ? value
      : undefined;
  const result: ModelEvidence = {};
  const model = safe(data.modelVersion ?? data.model);
  const fingerprint = safe(data.system_fingerprint);
  if (model) result.reportedModel = model;
  if (fingerprint) result.fingerprint = fingerprint;

  const effort = data.reasoning_effort ?? asObject(data.reasoning)?.effort;
  if (isThinkingChoice(effort) && effort !== "highest") result.reportedEffort = effort;
  const usage = asObject(data.usage);
  const tokens = asObject(usage?.completion_tokens_details)?.reasoning_tokens ??
    asObject(usage?.output_tokens_details)?.reasoning_tokens ??
    usage?.reasoning_tokens ?? usage?.completion_thinking_tokens ??
    asObject(data.usageMetadata)?.thoughtsTokenCount;
  if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0)
    result.reasoningTokens = tokens;

  const first = Array.isArray(data.choices) ? asObject(data.choices[0]) : null;
  const message = asObject(first?.delta) ?? asObject(first?.message);
  if ((typeof message?.reasoning_content === "string" && message.reasoning_content.length > 0) ||
      (typeof message?.reasoning === "string" && message.reasoning.length > 0) ||
      (Array.isArray(data.output) && data.output.some(item => asObject(item)?.type === "reasoning")))
    result.reasoningObserved = true;
  return result;
}

async function readResponsesJson(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<JsonObject> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new PublicError(responsesTooLargeMessage);
    }
  }
  const body = response.body;
  if (!body) throw new PublicError("服务商返回的内容不是有效 JSON，请检查接收端地址和所选协议。");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new PublicError(responsesTooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      reader.releaseLock();
    } catch {
      // The stream is already released or cancelled.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new PublicError(
      "服务商返回的内容不是有效 JSON，请检查接收端地址和所选协议。",
    );
  }
  const data = asObject(parsed);
  if (!data)
    throw new PublicError(
      "服务商返回的数据格式无效，请检查接收端地址和所选协议。",
    );
  return data;
}

/**
 * Read the answer to a Magpie Responses call. Magpie may answer with
 * `text/event-stream` when `stream: true` is requested; its SSE text deltas are
 * the answer. A plain JSON response is still accepted (old gateways and models
 * that ignore `stream`). Only fixed, safe messages escape to the caller; raw
 * upstream payloads, prose and credentials are never surfaced.
 */
export async function readResponsesStream(
  response: Response,
  key: string,
  providerName: string,
  image: boolean,
  options: ResponsesStreamOptions = {},
): Promise<ResponsesStreamResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const data = await readResponsesJson(
      response,
      options.limitBytes ?? responsesStreamLimitBytes,
      signal,
    );
    const text = parseResponsesText(data, providerName, image);
    return {
      text: image ? text : "",
      evidence: providerEvidence(data, key),
    };
  }

  const limit = options.limitBytes ?? streamTransportLimitBytes;
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new PublicError(responsesTooLargeMessage);
    }
  }
  const body = response.body;
  if (!body) throw new PublicError(responsesInvalidFormatMessage(providerName));
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  let total = 0;
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  const answer = streamedAnswer();
  let completed = false;
  let refused = false;
  const evidence: ModelEvidence = {};
  const mergeEvidence = (data: JsonObject) => Object.assign(evidence, providerEvidence(data, key));

  const handleEvent = (name: string, data: string): void => {
    if (data === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new PublicError(responsesInvalidFormatMessage(providerName));
    }
    const root = asObject(parsed);
    if (!root) throw new PublicError(responsesInvalidFormatMessage(providerName));
    const type = typeof root.type === "string" ? root.type : name;

    if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") {
      if (typeof root.delta === "string" && root.delta.length) evidence.reasoningObserved = true;
      return;
    }
    if (type === "response.output_text.delta") {
      if (typeof root.delta === "string") answer.append(root.delta);
      return;
    }
    if (type === "response.output_text.done") {
      if (!answer.text && typeof root.text === "string") answer.append(root.text);
      return;
    }
    if (type === "response.refusal.delta") {
      refused = true;
      return;
    }
    if (
      type === "response.created" ||
      type === "response.in_progress" ||
      type === "response.queued"
    ) {
      const snapshot = asObject(root.response);
      if (snapshot) mergeEvidence(snapshot);
      return;
    }
    if (type === "response.completed") {
      const snapshot = asObject(root.response) ?? root;
      mergeEvidence(snapshot);
      if (
        snapshot.error != null &&
        snapshot.error !== false &&
        snapshot.error !== ""
      )
        throw new PublicError(responsesFailedMessage(providerName));
      if (snapshot.status === "failed")
        throw new PublicError(responsesFailedMessage(providerName));
      if (snapshot.status === "incomplete") {
        const details = asObject(snapshot.incomplete_details);
        if (!image && details?.reason === "max_output_tokens") {
          completed = true;
          return;
        }
        throw new PublicError(responsesIncompleteMessage(providerName, snapshot));
      }

      let parsedText = "";
      try {
        parsedText = parseResponsesText(snapshot, providerName, image);
      } catch (error) {
        // Some gateways omit the duplicated final output in the terminal
        // event; the incremental deltas are the authoritative text.
        if (!(error instanceof PublicError) || !answer.text) throw error;
      }
      if (!answer.text) answer.append(parsedText);
      if (image && !answer.text) {
        // Reuse the exact fixed message from the non-streaming parser.
        parseResponsesText(snapshot, providerName, image);
      }
      completed = true;
      return;
    }
    if (type === "response.failed")
      throw new PublicError(responsesFailedMessage(providerName));
    if (type === "response.incomplete") {
      const snapshot = asObject(root.response) ?? root;
      mergeEvidence(snapshot);
      const details = asObject(snapshot.incomplete_details);
      if (!image && details?.reason === "max_output_tokens") {
        completed = true;
        return;
      }
      throw new PublicError(responsesIncompleteMessage(providerName, snapshot));
    }
    if (
      type === "error" ||
      type === "response.error" ||
      type === "response.errored"
    )
      throw new PublicError(responsesFailedMessage(providerName));
    // Unknown event types are ignored so new event kinds remain compatible.
  };

  const dispatchEvent = (): void => {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const data = dataLines.join("\n");
    const name = eventName;
    eventName = "";
    dataLines = [];
    if (completed) return;
    handleEvent(name, data);
  };

  const processLine = (line: string): void => {
    if (line === "") {
      dispatchEvent();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
  };

  const feed = (text: string): void => {
    if (!text) return;
    buffer += text;
    let cursor = 0;
    for (let index = 0; index < buffer.length; index++) {
      const code = buffer.charCodeAt(index);
      if (code === 10 /* LF */) {
        processLine(buffer.slice(cursor, index));
        cursor = index + 1;
      } else if (code === 13 /* CR */) {
        // A CR at the end of a chunk may be the first half of CRLF.
        if (index + 1 === buffer.length) break;
        processLine(buffer.slice(cursor, index));
        if (buffer.charCodeAt(index + 1) === 10) index++;
        cursor = index + 1;
      }
    }
    buffer = buffer.slice(cursor);
  };

  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new PublicError(responsesTooLargeMessage);
      }
      let text: string;
      try {
        text = decoder.decode(value, { stream: true });
      } catch {
        throw new PublicError(responsesInvalidFormatMessage(providerName));
      }
      feed(text);
      if (completed) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!completed) {
      let tail: string;
      try {
        tail = decoder.decode();
      } catch {
        throw new PublicError(responsesInvalidFormatMessage(providerName));
      }
      feed(tail);
      if (buffer.length > 0) {
        if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
        processLine(buffer);
        buffer = "";
      }
      dispatchEvent();
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      reader.releaseLock();
    } catch {
      // The stream is already released or cancelled.
    }
  }

  if (!completed)
    throw new PublicError(
      `${providerName} 的 Responses 回答未完成，请更换模型或稍后重试。`,
    );
  if (!answer.text && refused)
    throw new PublicError(
      `${providerName} 拒绝回答此请求，请更换模型后重试。`,
    );
  return { text: image ? answer.text : "", evidence };
}

function extractChatContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  return raw
    .filter((part): part is JsonObject => {
      const block = asObject(part);
      return !!block && block.type === "text" && typeof block.text === "string";
    })
    .map((part) => part.text as string)
    .join("");
}

/**
 * Read the answer to a Magpie Chat Completions call. Magpie answers with
 * `text/event-stream` when `stream: true` is requested (keeping long-running
 * upstream proxy connections alive, matching local DSH). A plain JSON response
 * is still accepted as fallback for mocks or gateways that ignore `stream`.
 * Only fixed, safe messages escape; upstream prose and keys are never surfaced.
 */
export async function readChatStream(
  response: Response,
  key: string,
  providerName: string,
  image: boolean,
  options: ResponsesStreamOptions = {},
): Promise<ResponsesStreamResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const data = await readResponsesJson(
      response,
      options.limitBytes ?? responsesStreamLimitBytes,
      signal,
    );
    if (data.error != null && data.error !== false && data.error !== "") {
      throw new PublicError(
        `${providerName} 返回了失败的 Chat Completions 结果，请检查模型名称或切换协议后重试。`,
      );
    }
    const evidence = providerEvidence(data, key);
    if (!image) return { text: "", evidence };
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first = asObject(choices[0]);
    const message = asObject(first?.message);
    const content = extractChatContent(message?.content);
    if (!content)
      throw new PublicError(
        `${providerName} 没有返回地点猜测，请更换模型后重试。`,
      );
    return { text: content, evidence };
  }

  const limit = options.limitBytes ?? streamTransportLimitBytes;
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new PublicError(responsesTooLargeMessage);
    }
  }
  const body = response.body;
  if (!body) {
    throw new PublicError(
      `${providerName} 返回的数据格式无效，请检查接收端地址和所选协议。`,
    );
  }
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const invalidMessage = `${providerName} 返回的数据格式无效，请检查接收端地址和所选协议。`;
  const failedMessage = `${providerName} 返回了失败的 Chat Completions 结果，请检查模型名称或切换协议后重试。`;

  let total = 0;
  let buffer = "";
  let dataLines: string[] = [];
  const answer = streamedAnswer();
  let finished = false;
  let doneMarker = false;
  let finishReason = "";
  const evidence: ModelEvidence = {};

  const handleData = (data: string): void => {
    if (data === "[DONE]") {
      doneMarker = true;
      finished = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new PublicError(invalidMessage);
    }
    const root = asObject(parsed);
    if (!root) throw new PublicError(invalidMessage);
    if (root.error != null && root.error !== false && root.error !== "") {
      throw new PublicError(failedMessage);
    }
    Object.assign(evidence, providerEvidence(root, key));
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = asObject(choices[0]);
    if (!first) return;
    const delta = asObject(first.delta);
    if (delta) {
      answer.append(extractChatContent(delta.content));
    } else if (!answer.text) {
      const message = asObject(first.message);
      if (message) answer.append(extractChatContent(message.content));
    }
    if (typeof first.finish_reason === "string" && first.finish_reason !== "") {
      finishReason = first.finish_reason;
      finished = true;
    }
  };

  const dispatchEvent = (): void => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (doneMarker) return;
    handleData(data);
  };

  const processLine = (line: string): void => {
    if (line === "") {
      dispatchEvent();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
  };

  const feed = (text: string): void => {
    if (!text) return;
    buffer += text;
    let cursor = 0;
    for (let index = 0; index < buffer.length; index++) {
      const code = buffer.charCodeAt(index);
      if (code === 10 /* LF */) {
        processLine(buffer.slice(cursor, index));
        cursor = index + 1;
      } else if (code === 13 /* CR */) {
        if (index + 1 === buffer.length) break;
        processLine(buffer.slice(cursor, index));
        if (buffer.charCodeAt(index + 1) === 10) index++;
        cursor = index + 1;
      }
    }
    buffer = buffer.slice(cursor);
  };

  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new PublicError(responsesTooLargeMessage);
      }
      let text: string;
      try {
        text = decoder.decode(value, { stream: true });
      } catch {
        throw new PublicError(invalidMessage);
      }
      feed(text);
      if (doneMarker) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!doneMarker) {
      let tail: string;
      try {
        tail = decoder.decode();
      } catch {
        throw new PublicError(invalidMessage);
      }
      feed(tail);
      if (buffer.length > 0) {
        if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
        processLine(buffer);
        buffer = "";
      }
      dispatchEvent();
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      reader.releaseLock();
    } catch {
      // The stream is already released or cancelled.
    }
  }

  if (!finished) {
    throw new PublicError(`${providerName} 的回答未完成，请更换模型或稍后重试。`);
  }
  if (!image) return { text: "", evidence };
  if (!answer.text && finishReason === "content_filter") {
    throw new PublicError(
      `${providerName} 因内容过滤未完成回答，请更换照片或模型后重试。`,
    );
  }
  if (!answer.text) {
    throw new PublicError(`${providerName} 没有返回地点猜测，请更换模型后重试。`);
  }
  return { text: answer.text, evidence };
}

async function readSseEvents(
  response: Response,
  signal: AbortSignal | undefined,
  limit: number,
  invalidMessage: string,
  onData: (data: string) => boolean | void,
): Promise<void> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new PublicError(responsesTooLargeMessage);
    }
  }
  const body = response.body;
  if (!body) throw new PublicError(invalidMessage);
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  let total = 0;
  let buffer = "";
  let dataLines: string[] = [];
  let stop = false;

  const dispatchEvent = (): void => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (stop) return;
    if (onData(data) === true) stop = true;
  };

  const processLine = (line: string): void => {
    if (line === "") {
      dispatchEvent();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
  };

  const feed = (text: string): void => {
    if (!text) return;
    buffer += text;
    let cursor = 0;
    for (let index = 0; index < buffer.length; index++) {
      const code = buffer.charCodeAt(index);
      if (code === 10 /* LF */) {
        processLine(buffer.slice(cursor, index));
        cursor = index + 1;
      } else if (code === 13 /* CR */) {
        if (index + 1 === buffer.length) break;
        processLine(buffer.slice(cursor, index));
        if (buffer.charCodeAt(index + 1) === 10) index++;
        cursor = index + 1;
      }
    }
    buffer = buffer.slice(cursor);
  };

  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new PublicError(responsesTooLargeMessage);
      }
      let text: string;
      try {
        text = decoder.decode(value, { stream: true });
      } catch {
        throw new PublicError(invalidMessage);
      }
      feed(text);
      if (stop) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!stop) {
      let tail: string;
      try {
        tail = decoder.decode();
      } catch {
        throw new PublicError(invalidMessage);
      }
      feed(tail);
      if (buffer.length > 0) {
        if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
        processLine(buffer);
        buffer = "";
      }
      dispatchEvent();
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      reader.releaseLock();
    } catch {
      // The stream is already released or cancelled.
    }
  }
}

/**
 * Read an Anthropic `/v1/messages` response. Streams `text/event-stream` when
 * returned, and accepts plain JSON as a fallback if an upstream ignores `stream`.
 */
export async function readAnthropicStream(
  response: Response,
  key: string,
  image: boolean,
  options: ResponsesStreamOptions = {},
): Promise<ResponsesStreamResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const data = await readResponsesJson(
      response,
      options.limitBytes ?? responsesStreamLimitBytes,
      signal,
    );
    if (data.error != null && data.error !== false && data.error !== "") {
      throw new PublicError("Anthropic 返回了失败的结果，请检查模型名称或稍后重试。");
    }
    const evidence = providerEvidence(data, key);
    if (
      Array.isArray(data.content) &&
      data.content.some((block) => {
        const type = asObject(block)?.type;
        return type === "thinking" || type === "redacted_thinking";
      })
    ) {
      evidence.reasoningObserved = true;
    }
    if (!image) return { text: "", evidence };
    const text = Array.isArray(data.content)
      ? data.content
          .map((block) => asObject(block))
          .filter((block) => block?.type === "text" && typeof block.text === "string")
          .map((block) => block!.text as string)
          .join("")
      : "";
    if (!text)
      throw new PublicError("Anthropic 没有返回地点猜测，请更换模型后重试。");
    return { text, evidence };
  }

  const invalidMessage = "Anthropic 返回的数据格式无效，请检查模型名称或稍后重试。";
  const failedMessage = "Anthropic 返回了失败的结果，请检查模型名称或稍后重试。";
  const answer = streamedAnswer();
  const evidence: ModelEvidence = {};
  let finished = false;
  let stopReason = "";

  await readSseEvents(
    response,
    signal,
    options.limitBytes ?? streamTransportLimitBytes,
    invalidMessage,
    (data) => {
      if (data === "[DONE]") {
        finished = true;
        return true;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        throw new PublicError(invalidMessage);
      }
      const root = asObject(parsed);
      if (!root) throw new PublicError(invalidMessage);
      if (root.type === "ping") return;
      if (root.type === "error" || (root.error != null && root.error !== false && root.error !== "")) {
        throw new PublicError(failedMessage);
      }
      if (root.type === "message_start") {
        const message = asObject(root.message);
        if (message) Object.assign(evidence, providerEvidence(message, key));
        return;
      }
      if (root.type === "content_block_start") {
        const block = asObject(root.content_block);
        if (!block) return;
        if (block.type === "thinking" || block.type === "redacted_thinking") {
          evidence.reasoningObserved = true;
        } else if (block.type === "text" && typeof block.text === "string") {
          answer.append(block.text);
        }
        return;
      }
      if (root.type === "content_block_delta") {
        const delta = asObject(root.delta);
        if (!delta) return;
        if (delta.type === "thinking_delta") {
          evidence.reasoningObserved = true;
        } else if (delta.type === "text_delta" && typeof delta.text === "string") {
          answer.append(delta.text);
        }
        return;
      }
      if (root.type === "message_delta") {
        Object.assign(evidence, providerEvidence(root, key));
        const delta = asObject(root.delta);
        if (typeof delta?.stop_reason === "string" && delta.stop_reason !== "") {
          stopReason = delta.stop_reason;
          finished = true;
        }
        return;
      }
      if (root.type === "message_stop") {
        finished = true;
        return true;
      }
    },
  );

  if (!finished) {
    throw new PublicError("Anthropic 的回答未完成，请更换模型或稍后重试。");
  }
  if (!image) return { text: "", evidence };
  if (!answer.text && stopReason === "refusal") {
    throw new PublicError("Anthropic 因内容过滤未完成回答，请更换照片或模型后重试。");
  }
  if (!answer.text) {
    throw new PublicError("Anthropic 没有返回地点猜测，请更换模型后重试。");
  }
  return { text: answer.text, evidence };
}

/**
 * Read a Gemini `:streamGenerateContent?alt=sse` response. Accepts plain JSON
 * as a fallback if a gateway or mock ignores streaming.
 */
export async function readGeminiStream(
  response: Response,
  key: string,
  image: boolean,
  options: ResponsesStreamOptions = {},
): Promise<ResponsesStreamResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  const extractGemini = (
    root: JsonObject,
    evidence: ModelEvidence,
    append: (chunk: string) => void,
  ): string => {
    Object.assign(evidence, providerEvidence(root, key));
    const candidates = Array.isArray(root.candidates) ? root.candidates : [];
    const first = asObject(candidates[0]);
    const content = asObject(first?.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const rawPart of parts) {
      const part = asObject(rawPart);
      if (!part) continue;
      if (part.thought === true) {
        evidence.reasoningObserved = true;
      } else if (typeof part.text === "string") {
        append(part.text);
      }
    }
    return typeof first?.finishReason === "string" ? first.finishReason : "";
  };

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const data = await readResponsesJson(
      response,
      options.limitBytes ?? responsesStreamLimitBytes,
      signal,
    );
    if (data.error != null && data.error !== false && data.error !== "") {
      throw new PublicError("Gemini 返回了失败的结果，请检查模型名称或稍后重试。");
    }
    const evidence: ModelEvidence = {};
    const answer = streamedAnswer();
    const finishReason = extractGemini(data, evidence, (chunk) => answer.append(chunk));
    if (!image) return { text: "", evidence };
    if (!answer.text && (finishReason === "SAFETY" || asObject(data.promptFeedback)?.blockReason)) {
      throw new PublicError("Gemini 因内容过滤未完成回答，请更换照片或模型后重试。");
    }
    if (!answer.text) {
      throw new PublicError("Gemini 没有返回地点猜测，请更换模型后重试。");
    }
    return { text: answer.text, evidence };
  }

  const invalidMessage = "Gemini 返回的数据格式无效，请检查模型名称或稍后重试。";
  const failedMessage = "Gemini 返回了失败的结果，请检查模型名称或稍后重试。";
  const answer = streamedAnswer();
  const evidence: ModelEvidence = {};
  let finished = false;
  let finishReason = "";
  let blocked = false;

  await readSseEvents(
    response,
    signal,
    options.limitBytes ?? streamTransportLimitBytes,
    invalidMessage,
    (data) => {
      if (data === "[DONE]") {
        finished = true;
        return true;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        throw new PublicError(invalidMessage);
      }
      const root = asObject(parsed);
      if (!root) throw new PublicError(invalidMessage);
      if (root.error != null && root.error !== false && root.error !== "") {
        throw new PublicError(failedMessage);
      }
      if (asObject(root.promptFeedback)?.blockReason) {
        blocked = true;
        finished = true;
      }
      const reason = extractGemini(root, evidence, (chunk) => answer.append(chunk));
      if (reason !== "") {
        finishReason = reason;
        finished = true;
      }
    },
  );

  if (!finished) {
    throw new PublicError("Gemini 的回答未完成，请更换模型或稍后重试。");
  }
  if (!image) return { text: "", evidence };
  if (!answer.text && (blocked || finishReason === "SAFETY" || finishReason === "PROHIBITED_CONTENT")) {
    throw new PublicError("Gemini 因内容过滤未完成回答，请更换照片或模型后重试。");
  }
  if (!answer.text) {
    throw new PublicError("Gemini 没有返回地点猜测，请更换模型后重试。");
  }
  return { text: answer.text, evidence };
}
