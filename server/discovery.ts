import { providers } from "./catalog.js";
import { readLimitedBody } from "./modelCatalog.js";
import {
  parseResponsesText,
  providerHttpMessage,
  readRelayErrorBody,
  relay403Message,
  responsesRequestBody,
  type RelayProtocol,
} from "./relay.js";
import type { ThinkingPlan } from "./thinking.js";

export type DetectionResult = {
  protocol: RelayProtocol;
  ok: boolean;
  durationMs: number;
  error?: string;
};

export type DetectionReport = {
  results: DetectionResult[];
  recommended: RelayProtocol | null;
};

/** The only text ever sent by protocol detection: no photo, prompt or answer. */
export const detectionText = "Reply with OK.";
export const detectionTimeoutMs = 20_000;
const detectionResponseLimit = 1024 * 1024;
const detectionPlan: ThinkingPlan = { setting: "default", options: {} };

// OpenAI's newer reasoning models reject `max_tokens` in Chat Completions and
// expect `max_completion_tokens`. Keep this list deliberately narrow and
// aligned with the model names thinking.ts already recognises as reasoning
// models; everything else keeps the broadly compatible `max_tokens` field.
const modernOpenAIReasoningModel =
  /^(?:openai\/)?(?:gpt-(?:6(?:\.[123])?|5\.6)-(?:astra|sol|terra|luna)(?:-pro)?|gpt-5\.(?:2|4|5)(?:-pro|-mini|-nano)?|gpt-5(?:\.1|-mini|-nano)?|o3|o4-mini)$/;
export function usesMaxCompletionTokens(model: string): boolean {
  return modernOpenAIReasoningModel.test(model);
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function hasResponseError(root: JsonObject): boolean {
  return root.error !== undefined && root.error !== null && root.error !== false && root.error !== "";
}

/**
 * A Chat Completions response is usable only when it has the protocol's real
 * choices[].message.content shape with non-empty assistant text. A 200 error
 * envelope, empty body, HTML or another protocol's JSON does not count.
 */
export function isValidChatCompletionResponse(data: unknown): boolean {
  const root = asObject(data);
  if (!root || hasResponseError(root)) return false;
  if (!Array.isArray(root.choices) || root.choices.length === 0) return false;
  const first = asObject(root.choices[0]);
  const message = asObject(first?.message);
  if (!message) return false;
  const content = message.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  let text = "";
  for (const part of content) {
    const block = asObject(part);
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text.trim().length > 0;
}

/**
 * A Responses response must carry recognizable Responses output text. Reuse
 * the same parser as photo inference so plain-text checks accept exactly the
 * shapes the real Responses path understands.
 */
export function isValidResponsesResponse(data: unknown): boolean {
  const root = asObject(data);
  if (!root || hasResponseError(root)) return false;
  try {
    return parseResponsesText(data, providers.compatible.name, true).trim().length > 0;
  } catch {
    return false;
  }
}

function chatDetectionBody(model: string): Record<string, unknown> {
  return {
    model,
    ...(usesMaxCompletionTokens(model)
      ? { max_completion_tokens: 16 }
      : { max_tokens: 16 }),
    messages: [{ role: "user", content: detectionText }],
  };
}

function detectionBody(protocol: RelayProtocol, model: string): Record<string, unknown> {
  return protocol === "chat"
    ? chatDetectionBody(model)
    : responsesRequestBody(
        model,
        null,
        detectionPlan,
        "",
        detectionText,
      );
}

function elapsed(started: number): number {
  return Math.max(1, Math.round(performance.now() - started));
}

async function probe(
  protocol: RelayProtocol,
  baseUrl: string,
  model: string,
  key: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<DetectionResult> {
  const started = performance.now();
  const timed = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const name = providers.compatible.name;
  const fail = (error: string): DetectionResult => ({
    protocol,
    ok: false,
    durationMs: elapsed(started),
    error,
  });
  try {
    const response = await fetch(
      baseUrl + (protocol === "chat" ? "/chat/completions" : "/responses"),
      {
        method: "POST",
        signal: timed,
        redirect: "error",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(detectionBody(protocol, model)),
      },
    );
    if (!response.ok) {
      if (response.status === 403) {
        const detail = await readRelayErrorBody(response, timed);
        if (signal.aborted) throw signal.reason;
        return fail(relay403Message(name, "preflight", protocol, detail));
      }
      await response.body?.cancel().catch(() => {});
      return fail(providerHttpMessage(name, response.status, protocol));
    }
    let bytes: Uint8Array;
    try {
      bytes = await readLimitedBody(response, detectionResponseLimit);
    } catch {
      if (signal.aborted) throw signal.reason;
      if (timed.aborted) return fail("协议检测超时，请稍后重试。");
      return fail("协议检测的响应内容过大，无法确认该协议可用。");
    }
    if (signal.aborted) throw signal.reason;
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return fail("协议检测的响应不是有效 JSON，无法确认该协议可用。");
    }
    const usable =
      protocol === "chat"
        ? isValidChatCompletionResponse(data)
        : isValidResponsesResponse(data);
    if (!usable)
      return fail(
        protocol === "chat"
          ? "返回的内容不符合 Chat Completions 响应结构，该协议不可用。"
          : "返回的内容不符合 Responses 响应结构，该协议不可用。",
      );
    return { protocol, ok: true, durationMs: elapsed(started) };
  } catch (error) {
    if (signal.aborted) throw error;
    const timeout =
      timed.reason instanceof DOMException && timed.reason.name === "TimeoutError";
    return fail(
      timeout
        ? "协议检测超时，请稍后重试。"
        : "无法连接该中转，请检查接收端地址和网络；出于安全考虑不会跟随重定向。",
    );
  }
}

/**
 * Probe both OpenAI-compatible protocol paths exactly once each, in a fixed
 * order (Chat Completions then Responses), with the same text-only request.
 * The caller owns auth/authorization and rate limiting.
 */
export async function detectRelayProtocols(options: {
  baseUrl: string;
  model: string;
  key: string;
  signal: AbortSignal;
  currentProtocol?: RelayProtocol;
  timeoutMs?: number;
}): Promise<DetectionReport> {
  const timeoutMs = options.timeoutMs ?? detectionTimeoutMs;
  const results: DetectionResult[] = [];
  results.push(
    await probe(
      "chat",
      options.baseUrl,
      options.model,
      options.key,
      options.signal,
      timeoutMs,
    ),
  );
  results.push(
    await probe(
      "responses",
      options.baseUrl,
      options.model,
      options.key,
      options.signal,
      timeoutMs,
    ),
  );
  const chat = results[0].ok;
  const responses = results[1].ok;
  const recommended: RelayProtocol | null =
    chat && responses
      ? (options.currentProtocol ?? "chat")
      : chat
        ? "chat"
        : responses
          ? "responses"
          : null;
  return { results, recommended };
}
