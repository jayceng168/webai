import { providers, validModelName, type Provider } from "./catalog.js";
import { readRelayErrorBody, relay403Message } from "./relay.js";
import {
  parseModelCapability,
  thinkingCapabilityProvider,
  type ModelCapability,
} from "./capabilities.js";

const MAX_MODELS = 200;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 4;
const PAGE_SIZE = 100;
const MAX_CURSOR_LENGTH = 1024;

const INVALID_FORMAT = "服务商返回的模型列表格式无效。";
const TOO_LARGE = "服务商返回的模型列表超过大小限制。";

export class ModelCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCatalogError";
  }
}

type JsonObject = Record<string, unknown>;
type Headers = Record<string, string>;
type ByteBudget = { remaining: number };

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function abortFailure(signal: AbortSignal): Error {
  const timedOut =
    signal.reason instanceof DOMException &&
    signal.reason.name === "TimeoutError";
  return new DOMException(
    timedOut ? "获取模型列表超时。" : "获取模型列表已取消。",
    timedOut ? "TimeoutError" : "AbortError",
  );
}

function headerValue(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ModelCatalogError("API Key 格式无效。");
  }
  return value;
}

function buildUrl(
  root: string,
  path: string,
  params: Record<string, string> = {},
): string {
  const url = new URL(root + path);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  return url.href;
}

function usableCursor(value: unknown, seen: Set<string>): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CURSOR_LENGTH ||
    seen.has(value)
  ) {
    return null;
  }
  seen.add(value);
  return value;
}

class ModelCollector {
  private readonly seen = new Set<string>();
  readonly names: string[] = [];

  get full(): boolean {
    return this.names.length >= MAX_MODELS;
  }

  add(value: unknown): void {
    if (this.full || typeof value !== "string") return;
    if (value.length === 0 || value.length > 120) return;
    if (!validModelName.test(value) || this.seen.has(value)) return;
    this.seen.add(value);
    this.names.push(value);
  }
}

export async function readLimitedBody(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new ModelCatalogError(TOO_LARGE);
    }
  }
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new ModelCatalogError(TOO_LARGE);
      }
      chunks.push(value);
    }
  } finally {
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
  return bytes;
}

async function fetchJson(
  url: string,
  label: string,
  headers: Headers,
  signal: AbortSignal,
  budget: ByteBudget,
  relayProvider?: Provider,
): Promise<JsonObject> {
  if (signal.aborted) throw abortFailure(signal);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch {
    if (signal.aborted) throw abortFailure(signal);
    throw new ModelCatalogError(
      `无法连接 ${label} 获取模型列表，请检查地址和网络；出于安全考虑不会跟随重定向。`,
    );
  }
  if (!response.ok) {
    if (
      response.status === 403 &&
      relayProvider !== undefined &&
      thinkingCapabilityProvider(relayProvider)
    ) {
      const detail = await readRelayErrorBody(response, signal);
      if (signal.aborted) throw abortFailure(signal);
      throw new ModelCatalogError(
        relay403Message(providers[relayProvider].name, "catalog", undefined, detail),
      );
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 401)
      throw new ModelCatalogError(
        `${label} 返回 HTTP ${response.status}：鉴权失败，请检查该服务商或中转自己的 API Key。`,
      );
    if (response.status === 404 || response.status === 405)
      throw new ModelCatalogError(
        `${label} 返回 HTTP ${response.status}：未找到模型目录接口。请检查中转地址是否为根域或 /v1 前缀，或直接从预设列表选择模型。`,
      );
    if (response.status === 429)
      throw new ModelCatalogError(
        `${label} 返回 HTTP ${response.status}：请求过于频繁或额度不足，请稍后重试。`,
      );
    if (response.status >= 500)
      throw new ModelCatalogError(
        `${label} 返回 HTTP ${response.status}：服务商暂时不可用，请稍后重试。`,
      );
    throw new ModelCatalogError(
      `${label} 返回 HTTP ${response.status}，无法获取模型列表。`,
    );
  }
  const limit = Math.min(MAX_RESPONSE_BYTES, budget.remaining);
  if (limit <= 0) {
    await response.body?.cancel().catch(() => {});
    throw new ModelCatalogError(TOO_LARGE);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readLimitedBody(response, limit);
  } catch (error) {
    if (error instanceof ModelCatalogError) throw error;
    if (signal.aborted) throw abortFailure(signal);
    throw new ModelCatalogError(`读取 ${label} 的模型列表失败。`);
  }
  if (signal.aborted) throw abortFailure(signal);
  budget.remaining -= bytes.byteLength;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw new ModelCatalogError(INVALID_FORMAT);
  }
  const object = asObject(parsed);
  if (!object) throw new ModelCatalogError(INVALID_FORMAT);
  return object;
}

function openAiHeaders(apiKey: string): Headers {
  const headers: Headers = { Accept: "application/json" };
  if (apiKey !== "") {
    headers.Authorization = "Bearer " + headerValue(apiKey);
  }
  return headers;
}

async function listOpenAiCompatible(
  root: string,
  label: string,
  apiKey: string,
  signal: AbortSignal,
  budget: ByteBudget,
  collector: ModelCollector,
  relayProvider?: Provider,
  capture?: Map<string, ModelCapability>,
): Promise<void> {
  const headers = openAiHeaders(apiKey);
  const seenCursors = new Set<string>();
  let afterId: string | null = null;
  for (let page = 0; page < MAX_PAGES && !collector.full; page += 1) {
    const params: Record<string, string> =
      afterId !== null ? { after_id: afterId } : {};
    const data = await fetchJson(
      buildUrl(root, "/models", params),
      label,
      headers,
      signal,
      budget,
      relayProvider,
    );
    if (!Array.isArray(data.data)) throw new ModelCatalogError(INVALID_FORMAT);
    for (const entry of data.data) {
      if (collector.full) break;
      const item = asObject(entry);
      if (item) {
        const before = collector.names.length;
        collector.add(item.id);
        if (
          capture &&
          collector.names.length > before &&
          typeof item.id === "string"
        ) {
          const capability = parseModelCapability(item);
          if (capability) capture.set(item.id, capability);
        }
      }
    }
    if (collector.full || data.has_more !== true) break;
    const next = usableCursor(data.last_id, seenCursors);
    if (next === null) break;
    afterId = next;
  }
}

async function listAnthropic(
  root: string,
  apiKey: string,
  signal: AbortSignal,
  budget: ByteBudget,
  collector: ModelCollector,
): Promise<void> {
  const label = providers.anthropic.name;
  const headers: Headers = {
    Accept: "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (apiKey !== "") headers["x-api-key"] = headerValue(apiKey);
  const seenCursors = new Set<string>();
  let afterId: string | null = null;
  for (let page = 0; page < MAX_PAGES && !collector.full; page += 1) {
    const params: Record<string, string> = { limit: String(PAGE_SIZE) };
    if (afterId !== null) params.after_id = afterId;
    const data = await fetchJson(
      buildUrl(root, "/models", params),
      label,
      headers,
      signal,
      budget,
    );
    if (!Array.isArray(data.data)) throw new ModelCatalogError(INVALID_FORMAT);
    for (const entry of data.data) {
      if (collector.full) break;
      const item = asObject(entry);
      if (item) collector.add(item.id);
    }
    if (collector.full || data.has_more !== true) break;
    const next = usableCursor(data.last_id, seenCursors);
    if (next === null) break;
    afterId = next;
  }
}

async function listGemini(
  root: string,
  apiKey: string,
  signal: AbortSignal,
  budget: ByteBudget,
  collector: ModelCollector,
): Promise<void> {
  const label = providers.gemini.name;
  const headers: Headers = { Accept: "application/json" };
  if (apiKey !== "") headers["x-goog-api-key"] = headerValue(apiKey);
  const seenTokens = new Set<string>();
  let pageToken: string | null = null;
  for (let page = 0; page < MAX_PAGES && !collector.full; page += 1) {
    const params: Record<string, string> = { pageSize: String(PAGE_SIZE) };
    if (pageToken !== null) params.pageToken = pageToken;
    const data = await fetchJson(
      buildUrl(root, "/models", params),
      label,
      headers,
      signal,
      budget,
    );
    if (!Array.isArray(data.models)) throw new ModelCatalogError(INVALID_FORMAT);
    for (const entry of data.models) {
      if (collector.full) break;
      const item = asObject(entry);
      if (!item || typeof item.name !== "string") continue;
      const name = item.name.startsWith("models/")
        ? item.name.slice("models/".length)
        : item.name;
      collector.add(name);
    }
    if (collector.full) break;
    const next = usableCursor(data.nextPageToken, seenTokens);
    if (next === null) break;
    pageToken = next;
  }
}

async function listOllama(
  root: string,
  signal: AbortSignal,
  budget: ByteBudget,
  collector: ModelCollector,
): Promise<void> {
  const data = await fetchJson(
    buildUrl(root, "/api/tags"),
    providers.ollama.name,
    { Accept: "application/json" },
    signal,
    budget,
  );
  if (!Array.isArray(data.models)) throw new ModelCatalogError(INVALID_FORMAT);
  for (const entry of data.models) {
    if (collector.full) break;
    const item = asObject(entry);
    if (!item) continue;
    collector.add(typeof item.name === "string" ? item.name : item.model);
  }
}

/**
 * Lists the models a provider reports for an already-validated, fixed base URL.
 * Only GET requests are made: no inference, uploads or redirects are issued.
 * Errors carry fixed messages and never include upstream bodies or API keys.
 */
export async function listProviderModels(
  provider: Provider,
  baseUrl: string,
  apiKey: string,
  signal: AbortSignal,
  capabilities?: Map<string, ModelCapability>,
): Promise<string[]> {
  if (typeof provider !== "string" || !Object.hasOwn(providers, provider)) {
    throw new ModelCatalogError("不支持的服务商。");
  }
  if (signal.aborted) throw abortFailure(signal);
  const root = baseUrl.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(root);
  } catch {
    throw new ModelCatalogError("服务商地址无效。");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new ModelCatalogError("服务商地址无效。");
  }
  const collector = new ModelCollector();
  const budget: ByteBudget = { remaining: MAX_TOTAL_BYTES };
  switch (provider) {
    case "anthropic":
      await listAnthropic(root, apiKey, signal, budget, collector);
      break;
    case "gemini":
      await listGemini(root, apiKey, signal, budget, collector);
      break;
    case "ollama":
      await listOllama(root, signal, budget, collector);
      break;
    default:
      await listOpenAiCompatible(
        root,
        providers[provider].name,
        apiKey,
        signal,
        budget,
        collector,
        thinkingCapabilityProvider(provider) ? provider : undefined,
        thinkingCapabilityProvider(provider) ? capabilities : undefined,
      );
  }
  return collector.names;
}
