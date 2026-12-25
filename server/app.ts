import "dotenv/config";
import express, {
  type ErrorRequestHandler,
  type Request,
  type Response,
} from "express";
import multer from "multer";

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  isLocalProvider,
  providers,
  providerIds,
  isPresetModel,
  validModelName,
  promptVersion,
  type ModelEvidence,
  type Provider,
} from "./catalog.js";
import { rankings } from "./rankings.js";
import { accounts, currentUser, signedIn } from "./accounts.js";
import { gallery } from "./gallery.js";
import { orientedInput, sanitize } from "./images.js";
import { categoryForLabel, coordinates, type Candidate } from "./scoring.js";
import { normalizeAddress, responseSchema } from "./predictions.js";
export { responseSchema };
import {
  listProviderModels,
  ModelCatalogError,
  readLimitedBody,
} from "./modelCatalog.js";
import {
  accessiblePhoto,
  challengeImage,
  digest,
  latestRun,
  saveRun,
} from "./community.js";
import {
  anthropicThinkingOptions,
  geminiThinkingOptions,
  openAIThinkingOptions,
  ollamaThinkingOptions,
  type ThinkingPlan,
  type ThinkingSetting,
} from "./thinking.js";
import {
  isThinkingChoice,
  thinkingChoiceSupported,
  thinkingLevelSupported,
  thinkingPlanForChoice,
  thinkingSource,
  type ModelCapability,
  type ThinkingChoice,
  type ThinkingSource,
} from "./capabilities.js";
import { detectRelayProtocols, usesMaxCompletionTokens } from "./discovery.js";
import {
  MODEL_CATALOG_TIMEOUT_MS,
  MODEL_CHECK_TIMEOUT_MS,
  MODEL_INFERENCE_TIMEOUT_MS,
  modelFetch,
  withTimeout,
} from "./timeouts.js";
import {
  isTrackedTestRun,
  reasoningEvidence,
  runController,
  testRuns,
  trackTestRun,
} from "./testRuns.js";
import {
  isReservedRelayModel,
  parseResponsesText,
  providerEvidence,
  providerHttpMessage,
  PublicError,
  readAnthropicStream,
  readChatStream,
  readGeminiStream,
  readRelayErrorBody,
  readResponsesStream,
  relay403Message,
  responsesRequestBody,
  type RelayErrorStage,
  type RelayProtocol,
} from "./relay.js";
import {
  normalizeRelayBase,
  relayProtocol,
  storedModelId,
} from "./relayIdentity.js";
export const app = express();
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1, fields: 3, fieldSize: 512 },
});

app.disable("x-powered-by");
app.use((_request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' blob: data: https://tile.openstreetmap.org; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' https://nominatim.openstreetmap.org; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'",
  );
  if (_request.path.startsWith("/api/")) {
    response.setHeader("Cache-Control", "no-store, max-age=0");
    response.setHeader("Pragma", "no-cache");
  }
  next();
});

app.use(
  "/api",
  (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.get("Origin");
      if (
        req.get("Sec-Fetch-Site") === "cross-site" ||
        (origin &&
          (!URL.canParse(origin) || new URL(origin).host !== req.get("host")))
      ) {
        res.status(403).json({ error: "请通过本站操作。" });
        return;
      }
      if (req.get("X-Detective") !== "web") {
        res.status(403).json({ error: "请从网站发起请求。" });
        return;
      }
    }
    next();
  },
  express.json({ limit: "256kb" }),
  accounts,
  rankings,
  gallery,
);
app.use("/api", testRuns);

const baseUrlHeader = "X-Provider-Base-URL";
const protocolHeader = "X-Relay-Protocol";
const maxBaseUrlLength = 2048;
const invalidRelayAddress =
  "第三方中转地址无效：仅支持 HTTPS，或本机 localhost/127.0.0.1/[::1] 的 HTTP；不能包含账号、查询参数或片段。";
const relayProtocolError =
  "不支持的 X-Relay-Protocol：仅支持 chat（Chat Completions）或 responses（Responses）。";

function fixedEndpoint(provider: Exclude<Provider, "compatible">) {
  // Non-compatible providers stay bound to the server's trusted
  // catalog/environment URL and never accept a client-supplied receiver.
  const configured = process.env[provider.toUpperCase() + "_BASE_URL"]?.trim();
  const value = configured || providers[provider].url;
  if (!value || value.length > maxBaseUrlLength) return "";
  try {
    if (provider === "magpie") return normalizeRelayBase(value);
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))
    )
      return "";
    return url.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}
function endpoint(provider: Provider) {
  if (provider === "compatible") {
    const configured = process.env.COMPATIBLE_BASE_URL?.trim();
    if (!configured) return "";
    try {
      return normalizeRelayBase(configured);
    } catch {
      return "";
    }
  }
  return fixedEndpoint(provider);
}
function envKey(provider: Provider) {
  return process.env[provider.toUpperCase() + "_API_KEY"]?.trim() || "";
}
function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && Object.hasOwn(providers, value);
}

type RelayAccess = {
  base: string;
  protocol: RelayProtocol;
  key: string;
  custom: boolean;
};
type RelayAccessResult =
  | { ok: true; value: RelayAccess }
  | { ok: false; error: string };

// A compatible relay is user-configurable per request. Whenever the user
// supplies an address they must also supply that relay's own key: the site's
// COMPATIBLE_API_KEY is never used as a fallback for a user-supplied receiver.
function hideLocalProviders(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.HIDE_LOCAL_PROVIDERS?.trim() ?? "");
}

function relayAccess(req: Request, provider: Provider): RelayAccessResult {
  if (hideLocalProviders() && isLocalProvider(provider)) {
    return {
      ok: false,
      error: "当前站点已隐藏本机模型服务（Ollama / Magpie），请选择云服务或第三方中转。",
    };
  }
  const requestedBase = req.get(baseUrlHeader);
  const custom = requestedBase !== undefined;
  const requestedProtocol = req.get(protocolHeader)?.trim().toLowerCase();
  if (
    requestedProtocol &&
    requestedProtocol !== "chat" &&
    requestedProtocol !== "responses"
  )
    return { ok: false, error: relayProtocolError };
  if (provider !== "compatible") {
    if (requestedProtocol && provider !== "magpie")
      return {
        ok: false,
        error:
          "只有第三方中转（OpenAI 兼容）或 Magpie 本机网关支持选择 Chat Completions 或 Responses 协议。",
      };
    if (custom)
      return { ok: false, error: "只有第三方中转服务允许填写自定义接收端。" };
    const base = fixedEndpoint(provider);
    if (!base)
      return {
        ok: false,
        error:
          "请先在服务端配置有效的 " + provider.toUpperCase() + "_BASE_URL。",
      };
    const headerKey = req.get("X-Provider-Key");
    if (headerKey && (headerKey.length > 8192 || /[^!-~]/.test(headerKey)))
      return { ok: false, error: "请检查 API Key 格式。" };
    if (provider === "ollama")
      return { ok: true, value: { base, protocol: "chat", key: "", custom } };
    const key = headerKey || envKey(provider);
    if (provider === "magpie") {
      if (key.length > 8192 || /[^!-~]/.test(key))
        return { ok: false, error: "请检查 API Key 格式。" };
      return {
        ok: true,
        value: {
          base,
          protocol: requestedProtocol === "responses" ? "responses" : "chat",
          key,
          custom,
        },
      };
    }
    if (!key)
      return {
        ok: false,
        error: "请在页面填写该服务商的 API Key，或在服务器环境变量中配置。",
      };
    if (key.length > 8192 || /[^!-~]/.test(key))
      return { ok: false, error: "请检查 API Key 格式。" };
    return { ok: true, value: { base, protocol: "chat", key, custom } };
  }

  const raw = custom
    ? requestedBase!.trim()
    : process.env.COMPATIBLE_BASE_URL?.trim() || "";
  if (!raw)
    return {
      ok: false,
      error:
        "请填写第三方中转的接收端地址（HTTPS，或本机 localhost/127.0.0.1 的 HTTP）。",
    };
  if (raw.length > maxBaseUrlLength)
    return {
      ok: false,
      error: custom
        ? invalidRelayAddress
        : "请先在服务端配置有效的 COMPATIBLE_BASE_URL。",
    };
  let base: string;
  let protocol: RelayProtocol;
  try {
    // Accept the origin, a gateway prefix, or a complete chat/responses URL.
    // Directory and inference always share the same normalized root.
    base = normalizeRelayBase(raw);
    protocol = relayProtocol(
      raw,
      requestedProtocol === "chat" || requestedProtocol === "responses"
        ? requestedProtocol
        : undefined,
    );
  } catch {
    return {
      ok: false,
      error: custom
        ? invalidRelayAddress
        : "请先在服务端配置有效的 COMPATIBLE_BASE_URL。",
    };
  }
  if (protocol !== "chat" && protocol !== "responses")
    return { ok: false, error: relayProtocolError };
  const headerKey = req.get("X-Provider-Key");
  if (headerKey && (headerKey.length > 8192 || /[^!-~]/.test(headerKey)))
    return { ok: false, error: "请检查 API Key 格式。" };
  if (custom && !headerKey)
    return {
      ok: false,
      error:
        "填写中转地址后，还需要填写该中转站自己的 API Key；不会使用服务器的密钥。",
    };
  const key = headerKey || (custom ? "" : envKey("compatible"));
  if (!key)
    return {
      ok: false,
      error: "请填写该第三方中转的 API Key；不会使用服务器的密钥。",
    };
  if (key.length > 8192 || /[^!-~]/.test(key))
    return { ok: false, error: "请检查 API Key 格式。" };
  return { ok: true, value: { base, protocol, key, custom } };
}

// A model name in the client is never a grant. Bind discovered IDs to the
// requesting account, endpoint, key and protocol, without persisting the API key.
type DirectoryEntry = {
  expires: number;
  models: Set<string>;
  capabilities: Map<string, ModelCapability>;
};
const directories = new Map<string, DirectoryEntry>();
const directoryId = (
  uid: number,
  provider: Provider,
  base: string,
  key: string,
  protocol: RelayProtocol,
) => digest(JSON.stringify([uid, provider, base, key, protocol]));
function rememberDirectory(
  id: string,
  names: string[],
  capabilities: Map<string, ModelCapability> = new Map(),
  expiresAt?: number,
) {
  const now = Date.now();
  for (const [k, value] of directories) if (value.expires <= now) directories.delete(k);
  directories.delete(id);
  if (directories.size >= 128) directories.delete(directories.keys().next().value!);
  directories.set(id, {
    expires: expiresAt ?? now + 15 * 60_000,
    models: new Set(names),
    capabilities: new Map(capabilities),
  });
}
function selectable(
  uid: number,
  provider: Provider,
  base: string,
  key: string,
  model: string,
  protocol: RelayProtocol,
) {
  if (isReservedRelayModel(model)) return false;
  if (isPresetModel(provider, model)) return true;
  const listed = directories.get(directoryId(uid, provider, base, key, protocol));
  return !!listed && listed.expires > Date.now() && listed.models.has(model);
}
function capabilityFor(
  uid: number,
  provider: Provider,
  base: string,
  key: string,
  model: string,
  protocol: RelayProtocol,
): ModelCapability | undefined {
  const listed = directories.get(directoryId(uid, provider, base, key, protocol));
  if (!listed || listed.expires <= Date.now()) return undefined;
  return listed.capabilities.get(model);
}
function authorizeDetectedProtocol(
  uid: number,
  provider: Provider,
  base: string,
  key: string,
  fromProtocol: RelayProtocol,
  protocol: RelayProtocol,
  model: string,
  capability?: ModelCapability,
) {
  const now = Date.now();
  // Detection is about this one model only. Other directory-listed names were
  // never probed and must not become selectable for the other protocol.
  if (fromProtocol === protocol) return;
  const source = directories.get(
    directoryId(uid, provider, base, key, fromProtocol),
  );
  const liveSource = source && source.expires > now ? source : undefined;
  const targetId = directoryId(uid, provider, base, key, protocol);
  const existing = directories.get(targetId);
  if (existing && existing.expires > now) {
    existing.models.add(model);
    if (capability) existing.capabilities.set(model, capability);
    return;
  }
  // A preset is selectable without a directory entry. Do not create an entry
  // for it unless detection actually learned a capability to retain.
  if (!liveSource && !capability) return;
  rememberDirectory(
    targetId,
    [model],
    capability ? new Map([[model, capability]]) : new Map(),
    // Use the existing listing's expiry when there is one; the detection
    // never extends a directory's lifetime.
    liveSource?.expires,
  );
}
const selectionError = "请选择列表中的模型。若使用服务商目录，请用相同密钥重新读取列表。";
app.get("/api/providers", (_req, res) => {
  const hideLocal = hideLocalProviders();
  res.json(
    Object.fromEntries(
      providerIds
        .filter((id) => !hideLocal || !isLocalProvider(id))
        .map((id) => {
          const url = endpoint(id);
          return [
            id,
            { host: url ? new URL(url).host : "", configured: !!envKey(id) },
          ];
        }),
    ),
  );
});
let activeAnalyses = 0;
let receivingAnalysis = false;

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length > 100000)
    throw new PublicError("模型返回过长，请更换模型后重试。");
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some models wrap otherwise valid JSON in an explanation.
  }

  let attempts = 0;
  for (let start = 0; start < trimmed.length && attempts < 8; start += 1) {
    const opening = trimmed[start];
    if (opening !== "{" && opening !== "[") continue;
    attempts++;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const character = trimmed[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === '"') {
          inString = false;
        }
        continue;
      }
      if (character === '"') {
        inString = true;
        continue;
      }
      if (character === "{" || character === "[") {
        depth += 1;
      } else if (character === "}" || character === "]") {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, index + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  throw new PublicError("模型返回的内容无法解析为地点结果，请重试或更换模型。");
}

export type InvalidFirstCandidateReason =
  | "candidate_not_object"
  | "address_missing"
  | "address_has_no_entries"
  | "address_entries_invalid_shape"
  | "address_labels_unrecognized"
  | "address_values_empty_or_invalid"
  | "gps_missing_or_invalid";

export type ModelResponseDiagnostic =
  | { code: "empty_candidates"; candidateCount: 0 }
  | {
      code: "invalid_first_candidate";
      candidateCount: number;
      candidateCountCapped: boolean;
      firstCandidate: {
        shape: "object" | "array" | "null" | "primitive";
        addressType: "missing" | "array" | "string" | "object" | "other";
        normalizedAddressCount: number;
        addressEntryCount: number;
        recognizedLabelCount: number;
        nonEmptyValueCount: number;
        placeholderValueCount: number;
        invalidValueCount: number;
        invalidEntryCount: number;
        gpsFieldPresent: boolean;
        gpsValid: boolean;
        reasons: InvalidFirstCandidateReason[];
      };
    };

function modelResponseFailureMessage(diagnostic: ModelResponseDiagnostic): string {
  if (diagnostic.code === "empty_candidates")
    return "模型响应经安全解析后未包含候选结果（候选数：0）；这与接口连接失败不同。诊断码：empty_candidates。";
  const detail = diagnostic.firstCandidate.reasons.map((reason) => ({
    candidate_not_object: "首候选不是对象",
    address_missing: "地址字段缺失",
    address_has_no_entries: "地址列表为空",
    address_entries_invalid_shape: "地址项结构无效",
    address_labels_unrecognized: "地址标签不受支持",
    address_values_empty_or_invalid: "地址值为空、类型无效或仅为未知/占位内容",
    gps_missing_or_invalid: "首候选 GPS 缺失或无效",
  })[reason]).join("；");
  return `模型返回 ${diagnostic.candidateCount} 个候选，但首选无效：${detail}。为避免把较弱备选冒充首选，系统没有自动提升后续候选。诊断码：invalid_first_candidate。`;
}

export function parseModelResponseDetailed(text: string): {
  candidates: Candidate[];
  diagnostic?: ModelResponseDiagnostic;
} {
  const parsed = extractJson(text) as { candidates?: unknown } | unknown[];
  const candidates = Array.isArray(parsed) ? parsed : parsed?.candidates;

  if (!Array.isArray(candidates)) {
    throw new PublicError(
      "模型返回的 JSON 缺少 candidates 列表，请重试或更换模型。",
    );
  }

  if (candidates.length === 0)
    return { candidates: [], diagnostic: { code: "empty_candidates", candidateCount: 0 } };

  const parsedSlots = candidates.slice(0, 3)
    .map((item): Candidate[] => {
      if (!item || typeof item !== "object") return [];
      const candidate = item as Record<string, unknown>;
      const point = Object.hasOwn(candidate, "gps") ? candidate.gps : candidate.coordinates ?? candidate;
      const raw =
        typeof point === "object" && point
          ? (point as Record<string, unknown>)
          : {};
      const gps = coordinates(
        raw.lat ?? raw.latitude,
        raw.lng ?? raw.lon ?? raw.longitude,
      );

      const address = normalizeAddress(candidate.address);
      if (!gps && !address.length) return [];
      const confidence =
        typeof candidate.confidence === "number" &&
        Number.isFinite(candidate.confidence)
          ? Math.min(
              1,
              Math.max(
                0,
                candidate.confidence > 1
                  ? candidate.confidence / 100
                  : candidate.confidence,
              ),
            )
          : 0;
      const reasoning =
        typeof candidate.reasoning === "string"
          ? candidate.reasoning.trim().slice(0, 500)
          : undefined;

      return [
        {
          address,
          confidence,
          gps: gps ?? null,
          reasoning: reasoning ?? "",
        },
      ];
    });
  // Never promote a valid alternative over an invalid first prediction.
  if (parsedSlots[0]?.length) return { candidates: parsedSlots.flat() };

  const first = candidates[0];
  const firstIsObject = !!first && typeof first === "object" && !Array.isArray(first);
  const firstRecord = firstIsObject ? first as Record<string, unknown> : undefined;
  const addressValue = firstRecord?.address;
  const addressType: "missing" | "array" | "string" | "object" | "other" = addressValue === undefined
      ? "missing"
      : Array.isArray(addressValue)
        ? "array"
        : typeof addressValue === "string"
          ? "string"
          : addressValue !== null && typeof addressValue === "object"
            ? "object"
            : "other";
  const point = firstRecord && Object.hasOwn(firstRecord, "gps")
    ? firstRecord.gps
    : firstRecord?.coordinates ?? firstRecord;
  const rawPoint = point && typeof point === "object"
    ? point as Record<string, unknown>
    : {};
  const gps = coordinates(
    rawPoint.lat ?? rawPoint.latitude,
    rawPoint.lng ?? rawPoint.lon ?? rawPoint.longitude,
  );
  const normalizedAddressCount = normalizeAddress(addressValue).length;
  const addressEntries: unknown[] = typeof addressValue === "string"
    ? (addressValue.trim() ? [addressValue] : [])
    : Array.isArray(addressValue)
      ? addressValue.slice(0, 128)
      : addressValue && typeof addressValue === "object"
        ? Object.entries(addressValue).slice(0, 128).map(([label, value]) => ({ label, value }))
        : [];
  let recognizedLabelCount = 0;
  let nonEmptyValueCount = 0;
  let placeholderValueCount = 0;
  let invalidValueCount = 0;
  let invalidEntryCount = 0;
  if (addressType === "string" && typeof addressValue === "string") {
    const value = addressValue.trim().slice(0, 200);
    if (value) {
      recognizedLabelCount++;
      if (/^(?:unknown|null|n\/?a|未知|不详|未识别|无法判断|[-.]+)$/i.test(value))
        placeholderValueCount++;
      else nonEmptyValueCount++;
    }
  } else {
    for (const entry of addressEntries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        invalidEntryCount++;
        continue;
      }
      const item = entry as Record<string, unknown>;
      const label = item.label ?? item.type;
      const value = item.value ?? item.name;
      if (typeof label !== "string") {
        invalidEntryCount++;
        continue;
      }
      if (!categoryForLabel(label.trim().slice(0, 60))) continue;
      recognizedLabelCount++;
      if (typeof value !== "string") {
        invalidValueCount++;
        continue;
      }
      if (!value.trim()) continue;
      const normalizedValue = value.trim().slice(0, 200);
      if (/^(?:unknown|null|n\/?a|未知|不详|未识别|无法判断|[-.]+)$/i.test(normalizedValue))
        placeholderValueCount++;
      else nonEmptyValueCount++;
    }
  }
  const reasons: InvalidFirstCandidateReason[] = [];
  if (!firstIsObject) reasons.push("candidate_not_object");
  if (addressValue === undefined) reasons.push("address_missing");
  else if (!addressEntries.length) {
    if (addressType === "other") reasons.push("address_entries_invalid_shape");
    else reasons.push("address_has_no_entries");
  }
  else if (invalidEntryCount === addressEntries.length) reasons.push("address_entries_invalid_shape");
  else if (!recognizedLabelCount) reasons.push("address_labels_unrecognized");
  else if (!normalizedAddressCount) reasons.push("address_values_empty_or_invalid");
  if (!gps) reasons.push("gps_missing_or_invalid");
  return {
    candidates: [],
    diagnostic: {
      code: "invalid_first_candidate",
      candidateCount: Math.min(candidates.length, 128),
      candidateCountCapped: candidates.length > 128,
      firstCandidate: {
        shape: first === null
          ? "null"
          : Array.isArray(first)
            ? "array"
            : typeof first === "object"
              ? "object"
              : "primitive",
        addressType,
        normalizedAddressCount,
        addressEntryCount: addressEntries.length,
        recognizedLabelCount,
        nonEmptyValueCount,
        placeholderValueCount,
        invalidValueCount,
        invalidEntryCount,
        gpsFieldPresent: !!firstRecord && (
          Object.hasOwn(firstRecord, "gps") ||
          Object.hasOwn(firstRecord, "coordinates") ||
          Object.hasOwn(firstRecord, "lat") ||
          Object.hasOwn(firstRecord, "latitude")
        ),
        gpsValid: !!gps,
        reasons,
      },
    },
  };
}

export function parseModelResponse(text: string): Candidate[] {
  return parseModelResponseDetailed(text).candidates;
}

app.get("/api/prompt", (_req, res) =>
  res.json({ version: promptVersion, text: responseSchema }),
);

const checkText = "Reply with OK.";
type ProviderReply = {
  text: string;
  evidence: ModelEvidence;
  thinkingSetting?: ThinkingSetting;
  thinkingSource?: ThinkingSource;
  thinkingChoice?: ThinkingChoice | "auto";
};
// Only structured provider metadata is evidence. Never use generated text as
// the model's identity, or return arbitrary headers, keys or raw responses.
async function providerEnvelope<T>(response: globalThis.Response, key: string) {
  let bytes: Uint8Array;
  try {
    bytes = await readLimitedBody(response, 1024 * 1024);
  } catch (error) {
    if (error instanceof ModelCatalogError)
      throw new PublicError("服务商返回的内容过大，无法解析，请更换模型或稍后重试。");
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new PublicError(
      "服务商返回的内容不是有效 JSON，请检查接收端地址和所选协议。",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new PublicError(
      "服务商返回的数据格式无效，请检查接收端地址和所选协议。",
    );
  return {
    data: parsed as T,
    evidence: providerEvidence(parsed as Record<string, unknown>, key),
  };
}

function providerHttpError(
  providerName: string,
  status: number,
  protocol?: RelayProtocol,
) {
  return new PublicError(providerHttpMessage(providerName, status, protocol));
}

async function providerResponseError(
  response: Awaited<ReturnType<typeof fetch>>,
  providerName: string,
  protocol: RelayProtocol | undefined,
  stage: RelayErrorStage,
  signal: AbortSignal,
): Promise<PublicError> {
  if (response.status === 403 && protocol !== undefined) {
    const detail = await readRelayErrorBody(response, signal);
    return new PublicError(relay403Message(providerName, stage, protocol, detail));
  }
  return providerHttpError(providerName, response.status, protocol);
}

const supportsStreamOptions = new Set<Provider>([
  "magpie",
  "openai",
  "openrouter",
  "deepseek",
  "qwen",
  "siliconflow",
]);

async function requestOpenAI(
  baseUrl: string,
  model: string,
  key: string,
  image: Buffer | null,
  signal: AbortSignal,
  provider: Provider,
  plan: ThinkingPlan,
  thinkingOnCheck = false,
): Promise<ProviderReply> {
  // Stream Chat Completions for all OpenAI-compatible APIs to satisfy
  // stream-only models and avoid proxy read timeouts (e.g. HTTP 504/524) on
  // long reasoning calls. `readChatStream` falls back to plain JSON responses.
  const stream = true;
  const modelTail =
    provider === "magpie" ? model.slice(model.lastIndexOf("/") + 1) : model;
  const response = await modelFetch(baseUrl + "/chat/completions", {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      ...(key ? { Authorization: "Bearer " + key } : {}),
      "Content-Type": "application/json",
      ...(stream ? { Accept: "text/event-stream" } : {}),
    },
    body: JSON.stringify({
      model,
      ...(stream ? { stream: true } : {}),
      ...(stream && image && supportsStreamOptions.has(provider)
        ? { stream_options: { include_usage: true } }
        : {}),
      ...(image || thinkingOnCheck ? openAIThinkingOptions(plan) : {}),
      ...(!image
        ? thinkingOnCheck
          ? {}
          : provider === "openai" ||
              ((provider === "compatible" || provider === "magpie") &&
                usesMaxCompletionTokens(modelTail))
            ? { max_completion_tokens: 16 }
            : { max_tokens: 16 }
        : provider === "openai"
          ? { response_format: { type: "json_object" } }
          : {}),
      messages: [
        {
          role: "user",
          content: !image
            ? checkText
            : [
                { type: "text", text: responseSchema },
                {
                  type: "image_url",
                  image_url: {
                    url: "data:image/jpeg;base64," + image.toString("base64"),
                    ...(provider === "openai" ? { detail: "high" } : {}),
                  },
                },
              ],
        },
      ],
    }),
  });
  if (!response.ok)
    throw await providerResponseError(
      response,
      providers[provider].name,
      provider === "compatible" || provider === "magpie" ? "chat" : undefined,
      image ? "photo" : "preflight",
      signal,
    );
  if (stream) {
    return await readChatStream(
      response,
      key,
      providers[provider].name,
      !!image,
      { signal },
    );
  }
  const { data, evidence } = await providerEnvelope<{
    choices?: Array<{ message?: { content?: string | Array<{type?: string; text?: string}> } }>;
  }>(response, key);
  if (!image) return { text: "", evidence };
  const raw = data.choices?.[0]?.message?.content;
  const content = Array.isArray(raw)
    ? raw.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("")
    : typeof raw === "string" ? raw : "";
  if (!content)
    throw new PublicError(
      providers[provider].name + " 没有返回地点猜测，请更换模型后重试。",
    );
  return { text: content, evidence };
}

async function requestResponses(
  baseUrl: string,
  model: string,
  key: string,
  image: Buffer | null,
  signal: AbortSignal,
  provider: Provider,
  plan: ThinkingPlan,
  thinkingOnCheck = false,
): Promise<ProviderReply> {
  const name = providers[provider].name;
  // Stream Responses calls for all providers to support `stream_required`
  // models and keep long reasoning calls alive. `readResponsesStream` also
  // accepts a plain JSON answer if a gateway ignores `stream`.
  const stream = true;
  const response = await modelFetch(baseUrl + "/responses", {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      ...(key ? { Authorization: "Bearer " + key } : {}),
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
    },
    body: JSON.stringify(
      responsesRequestBody(
        model,
        image,
        plan,
        responseSchema,
        checkText,
        thinkingOnCheck,
        stream,
      ),
    ),
  });
  if (!response.ok)
    throw await providerResponseError(
      response,
      name,
      "responses",
      image ? "photo" : "preflight",
      signal,
    );
  if (stream) return await readResponsesStream(response, key, name, !!image, { signal });
  const { data, evidence } = await providerEnvelope<Record<string, unknown>>(
    response,
    key,
  );
  // A failed Responses envelope is an error even for a plain-text preflight.
  const text = parseResponsesText(data, name, !!image);
  if (!image) return { text: "", evidence };
  return { text, evidence };
}

async function requestAnthropic(
  baseUrl: string,
  model: string,
  key: string,
  image: Buffer | null,
  signal: AbortSignal,
  plan: ThinkingPlan,
  thinkingOnCheck = false,
): Promise<ProviderReply> {
  const response = await modelFetch(baseUrl + "/messages", {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      model,
      stream: true,
        max_tokens: image || thinkingOnCheck ? (plan.options.max_tokens ?? 2400) : 16,
        ...(image || thinkingOnCheck ? anthropicThinkingOptions(plan) : {}),
      messages: [
        {
          role: "user",
          content: !image
            ? checkText
            : [
                { type: "text", text: responseSchema },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/jpeg",
                    data: image.toString("base64"),
                  },
                },
              ],
        },
      ],
    }),
  });
  if (!response.ok) throw providerHttpError("Anthropic", response.status);
  return await readAnthropicStream(response, key, !!image, { signal });
}

async function requestGemini(
  baseUrl: string,
  model: string,
  key: string,
  image: Buffer | null,
  signal: AbortSignal,
  plan: ThinkingPlan,
  thinkingOnCheck = false,
): Promise<ProviderReply> {
  const response = await modelFetch(
    baseUrl + "/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
    {
      method: "POST",
      signal,
      redirect: "error",
      headers: {
        "x-goog-api-key": key,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        contents: [
          {
            parts: !image
              ? [{ text: checkText }]
              : [
                  { text: responseSchema },
                  {
                    inlineData: {
                      mimeType: "image/jpeg",
                      data: image.toString("base64"),
                    },
                  },
                ],
          },
        ],
        generationConfig: !image && !thinkingOnCheck
          ? { maxOutputTokens: 16 }
           : {
               responseMimeType: "application/json",
               temperature: 0.2,
               ...geminiThinkingOptions(plan),
             },
      }),
    },
  );
  if (!response.ok) throw providerHttpError("Gemini", response.status);
  return await readGeminiStream(response, key, !!image, { signal });
}

async function requestOllama(
  baseUrl: string,
  model: string,
  image: Buffer | null,
  signal: AbortSignal,
  plan: ThinkingPlan,
  thinkingOnCheck = false,
): Promise<ProviderReply> {
  const response = await modelFetch(baseUrl + "/api/chat", {
    method: "POST",
    signal,
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      ...(image
        ? { format: "json" }
        : thinkingOnCheck
          ? {}
          : { options: { num_predict: 16 } }),
      ...(image || thinkingOnCheck ? ollamaThinkingOptions(plan) : {}),
      messages: [
        {
          role: "user",
          content: image ? responseSchema : checkText,
          ...(image ? { images: [image.toString("base64")] } : {}),
        },
      ],
    }),
  });
  if (!response.ok)
    throw new PublicError(
      response.status === 404
        ? "Ollama 找不到该模型，请检查本机已安装的模型名称。"
        : "Ollama 返回 HTTP " +
          response.status +
          "，请确认模型支持图片输入且本机资源充足。",
    );
  const { data, evidence } = await providerEnvelope<{
    message?: { content?: string };
  }>(response, "");
  if (!image) return { text: "", evidence };
  if (!data.message?.content)
    throw new PublicError("Ollama 没有返回地点猜测，请确认模型可用。");
  return { text: data.message.content, evidence };
}

async function invokeProvider(
  provider: Provider,
  baseUrl: string,
  model: string,
  apiKey: string,
  image: Buffer | null,
  signal: AbortSignal,
  protocol: RelayProtocol = "chat",
  capability?: ModelCapability,
  choice?: ThinkingChoice,
) {
  const plan = thinkingPlanForChoice(provider, model, protocol, capability, choice);
  const thinkingOnCheck = choice !== undefined;
  const reply = await (async () => {
  switch (provider) {
    case "ollama":
      return requestOllama(baseUrl, model, image, signal, plan, thinkingOnCheck);
    case "anthropic":
      return requestAnthropic(baseUrl, model, apiKey, image, signal, plan, thinkingOnCheck);
    case "gemini":
      return requestGemini(baseUrl, model, apiKey, image, signal, plan, thinkingOnCheck);
    default:
      return (provider === "compatible" || provider === "magpie") &&
        protocol === "responses"
        ? requestResponses(baseUrl, model, apiKey, image, signal, provider, plan, thinkingOnCheck)
        : requestOpenAI(baseUrl, model, apiKey, image, signal, provider, plan, thinkingOnCheck);
  }
  })();
  return {
    ...reply,
    thinkingSetting: plan.setting,
    thinkingSource: thinkingSource(provider, model, protocol, capability),
    thinkingChoice: choice ?? "auto",
  };
}

let checksInFlight = 0;
app.post(
  "/api/models/detect",
  signedIn,
  trackTestRun,
  async (req, res) => {
    if (req.get("X-Model-Consent") !== "detect") {
      res.status(403).json({ error: "请先确认发起中转协议检测。" });
      return;
    }
    const { provider, model } = req.body ?? {};
    if (
      !req.is("application/json") ||
      provider !== "compatible" ||
      Object.keys(req.body ?? {}).sort().join(",") !== "model,provider" ||
      typeof model !== "string" ||
      !validModelName.test(model)
    ) {
      res.status(400).json({
        error: "请检查服务商和模型 ID。此操作不接受照片、地址或自定义提示词。",
      });
      return;
    }
    if (isReservedRelayModel(model)) {
      res
        .status(400)
        .json({ error: "该模型 ID 为保留格式，请使用原始模型名称。" });
      return;
    }
    const access = relayAccess(req, "compatible");
    if (!access.ok) {
      res.status(400).json({ error: access.error });
      return;
    }
    const { base, protocol: currentProtocol, key } = access.value;
    const uid: number = res.locals.user.id;
    if (!selectable(uid, "compatible", base, key, model, currentProtocol)) {
      res.status(400).json({ error: selectionError });
      return;
    }
    if (checksInFlight >= 2 || receivingAnalysis || activeAnalyses) {
      res.status(429).json({ error: "服务繁忙，请稍后重试。" });
      return;
    }
    const controller = runController(res);
    const signal = controller.signal;
    checksInFlight++;
    activeAnalyses++;
    try {
      const report = await detectRelayProtocols({
        baseUrl: base,
        model,
        key,
        signal,
        currentProtocol,
      });
      if (signal.aborted) return;
      const capability = capabilityFor(
        uid,
        "compatible",
        base,
        key,
        model,
        currentProtocol,
      );
      for (const result of report.results) {
        if (result.ok) {
          authorizeDetectedProtocol(
            uid,
            "compatible",
            base,
            key,
            currentProtocol,
            result.protocol,
            model,
            capability,
          );
        }
      }
      res.json(report);
    } catch (error) {
      if (!controller.signal.aborted) {
        res.status(502).json({
          error:
            error instanceof PublicError
              ? error.message
              : "协议检测失败，请稍后重试。",
        });
      }
    } finally {
      checksInFlight--;
      activeAnalyses--;
    }
  },
);
app.post(
  ["/api/models/catalog", "/api/models/check"],
  signedIn,
  trackTestRun,
  async (req, res) => {
  const check = req.path.endsWith("/check");
  if (req.get("X-Model-Consent") !== (check ? "check" : "catalog")) {
    res.status(403).json({ error: "请先确认读取目录或发起型号预检。" });
    return;
  }
  const { provider, model, thinking } = req.body ?? {};
  const fields = Object.keys(req.body ?? {}).sort().join(",");
  const fieldsAllowed =
    fields === (check ? "model,provider" : "provider") ||
    (check && fields === "model,provider,thinking");
  if (
    !req.is("application/json") ||
    !isProvider(provider) ||
    !fieldsAllowed ||
    (check && (typeof model !== "string" || !validModelName.test(model)))
  ) {
    res
      .status(400)
      .json({
        error: "请检查服务商和模型 ID。此操作不接受照片、地址或自定义提示词。",
      });
    return;
  }
  if (check && thinking !== undefined && !isThinkingChoice(thinking)) {
    res.status(400).json({
      error: "thinking 只能是 highest（最高档位）、该模型已声明的思考档位，或省略使用自动最高档位。",
    });
    return;
  }
  const thinkingChoice: ThinkingChoice | undefined = isThinkingChoice(thinking)
    ? thinking
    : undefined;
  if (check && isReservedRelayModel(model)) {
    res
      .status(400)
      .json({ error: "该模型 ID 为保留格式，请使用原始模型名称。" });
    return;
  }
  const access = relayAccess(req, provider);
  if (!access.ok) {
    res.status(400).json({ error: access.error });
    return;
  }
  const { base, protocol, key } = access.value;
  const uid: number = res.locals.user.id;
  if (check && !selectable(uid, provider, base, key, model, protocol)) {
    res.status(400).json({ error: selectionError });
    return;
  }
  const capability = check
    ? capabilityFor(uid, provider, base, key, model, protocol)
    : undefined;
  if (check && thinkingChoice !== undefined) {
    const supported =
      thinkingChoice === "highest"
        ? thinkingChoiceSupported(provider, model, protocol, capability)
        : thinkingLevelSupported(provider, protocol, capability, thinkingChoice);
    if (!supported) {
      res.status(400).json({
        error:
          thinkingChoice === "highest"
            ? "该模型在当前服务商与协议下没有可确认的最高思考档位，不能使用 thinking: highest。"
            : `该模型在当前服务商与协议下没有声明思考档位 ${thinkingChoice}，不能使用 thinking: ${thinkingChoice}。请读取当前模型目录并选择声明档位，或省略该字段使用服务商默认。`,
      });
      return;
    }
  }
  if (checksInFlight >= 2 || (check && (receivingAnalysis || activeAnalyses))) {
    res.status(429).json({ error: "服务繁忙，请稍后重试。" });
    return;
  }
  const controller = runController(res);
  const signal = withTimeout(
    controller.signal,
    check ? MODEL_CHECK_TIMEOUT_MS : MODEL_CATALOG_TIMEOUT_MS,
  );
  checksInFlight++;
  if (check) activeAnalyses++;
  try {
    if (check) {
      const {
        evidence,
        thinkingSetting,
        thinkingSource: source,
        thinkingChoice: choice,
      } = await invokeProvider(
        provider,
        base,
        model,
        key,
        null,
        signal,
        protocol,
        capability,
        thinkingChoice,
      );
      res.json(
        thinkingChoice === undefined
          ? evidence
          : {
              ...evidence,
              thinkingSetting,
              resolvedThinkingSetting: thinkingSetting,
              thinkingSource: source,
              thinkingChoice: choice,
              thinkingVerified: false,
            },
      );
    } else {
      const capabilities = new Map<string, ModelCapability>();
      const names = await listProviderModels(
        provider,
        base,
        key,
        signal,
        capabilities,
      );
      const models = names.filter(
        (id) =>
          validModelName.test(id) &&
          !isReservedRelayModel(id) &&
          (!key || !id.includes(key)),
      );
      const allowedCapabilities = new Map<string, ModelCapability>();
      for (const id of models) {
        const declared = capabilities.get(id);
        if (declared) allowedCapabilities.set(id, declared);
      }
      const catalogExpiresAt =
        provider === "magpie" ? Date.now() + 60 * 60_000 : undefined;
      rememberDirectory(
        directoryId(uid, provider, base, key, protocol),
        models,
        allowedCapabilities,
        catalogExpiresAt,
      );
      // Magpie serves one protocol-agnostic /models directory: the same names
      // and raw capabilities describe both Chat Completions and Responses.
      // Remember the verified listing for both protocol keys so a listed
      // model (for example a Responses-only one) stays selectable after the
      // client switches protocol. Compatible relays keep per-protocol grants
      // because their two endpoints may expose different model sets.
      if (provider === "magpie") {
        rememberDirectory(
          directoryId(
            uid,
            provider,
            base,
            key,
            protocol === "chat" ? "responses" : "chat",
          ),
          models,
          allowedCapabilities,
          catalogExpiresAt,
        );
      }
      res.json(
        allowedCapabilities.size
          ? { models, capabilities: Object.fromEntries(allowedCapabilities) }
          : { models },
      );
    }
  } catch (error) {
    if (!controller.signal.aborted)
      res
        .status(502)
        .json({
          error: signal.aborted
            ? "服务商请求超时，请稍后重试。"
            : error instanceof PublicError ||
                (!check && error instanceof ModelCatalogError)
              ? error.message
              : "无法读取服务商信息，请从预设列表选择模型。",
        });
  } finally {
    checksInFlight--;
    if (check) activeAnalyses--;
  }
  },
);

app.post(
  ["/api/analyze", "/api/photos/:id/analyze"],
  signedIn,
  trackTestRun,
  (req, res, next) => {
    if (
      req.get("X-Photo-Consent") !== "confirmed" ||
      req.get("Sec-Fetch-Site") === "cross-site"
    ) {
      res.status(403).json({ error: "请在本站阅读并确认照片处理说明。" });
      return;
    }
    // Reject before buffering multipart uploads on small machines.
    if (receivingAnalysis || activeAnalyses) {
      res.status(429).json({ error: "当前分析请求较多，请稍后重试。" });
      return;
    }
    receivingAnalysis = true;
    function received() {
      res.off("finish", received);
      res.off("close", received);
      receivingAnalysis = false;
    }
    res.once("finish", received);
    res.once("close", received);
    next();
  },
  upload.single("image"),
  async (request: Request, response: Response) => {
    if (
      Object.keys(request.body ?? {}).some(
        (field) =>
          field !== "provider" && field !== "model" && field !== "thinking",
      )
    ) {
      response.status(400).json({
        error:
          "请求只能携带 provider、model 字段和图片；服务端不接受任何地址字段。",
      });
      return;
    }
    const photoId =
      typeof request.params.id === "string" ? request.params.id : "";
    const user = response.locals.user;
    const saved = photoId && user ? accessiblePhoto(photoId, user) : undefined;
    if (photoId && !saved) {
      response
        .status(user ? 404 : 401)
        .json({ error: user ? "照片不可用。" : "请先登录。" });
      return;
    }
    if (request.file && photoId) {
      response
        .status(400)
        .json({ error: "挑战照片已保存在网站中，请勿重复附加图片。" });
      return;
    }
    if (!request.file && !saved) {
      response.status(400).json({ error: "请上传一张照片后再分析。" });
      return;
    }
    if (activeAnalyses >= 1) {
      response.status(429).json({
        error: "当前分析请求较多，请稍后重试。",
      });
      return;
    }

    const { provider, model, thinking } = (request.body ?? {}) as {
      provider?: string;
      model?: string;
      thinking?: unknown;
    };
    if (thinking !== undefined && !isThinkingChoice(thinking)) {
      response.status(400).json({
        error: "thinking 只能是 highest（最高档位）、该模型已声明的思考档位，或省略使用自动最高档位。",
      });
      return;
    }
    const thinkingChoice: ThinkingChoice | undefined = isThinkingChoice(thinking)
      ? thinking
      : undefined;
    if (!isProvider(provider)) {
      response.status(400).json({ error: "请选择受支持的模型服务商。" });
      return;
    }
    if (typeof model !== "string" || !validModelName.test(model)) {
      response.status(400).json({ error: selectionError });
      return;
    }
    if (isReservedRelayModel(model)) {
      response
        .status(400)
        .json({ error: "该模型 ID 为保留格式，请使用原始模型名称。" });
      return;
    }
    if (
      request.file &&
      !["image/jpeg", "image/png", "image/webp"].includes(request.file.mimetype)
    ) {
      response
        .status(415)
        .json({ error: "请使用 JPG、PNG 或 WebP 格式的照片。" });
      return;
    }

    const access = relayAccess(request, provider);
    if (!access.ok) {
      response.status(400).json({ error: access.error });
      return;
    }
    const {
      base: baseUrl,
      protocol,
      key: apiKey,
      custom: hasOverride,
    } = access.value;
    if (!selectable(user.id, provider, baseUrl, apiKey, model, protocol)) {
      response.status(400).json({ error: selectionError });
      return;
    }
    const capability = capabilityFor(
      user.id,
      provider,
      baseUrl,
      apiKey,
      model,
      protocol,
    );
    if (thinkingChoice !== undefined) {
      const supported =
        thinkingChoice === "highest"
          ? thinkingChoiceSupported(provider, model, protocol, capability)
          : thinkingLevelSupported(provider, protocol, capability, thinkingChoice);
      if (!supported) {
        response.status(400).json({
          error:
            thinkingChoice === "highest"
              ? "该模型在当前服务商与协议下没有可确认的最高思考档位，不能使用 thinking: highest。"
              : `该模型在当前服务商与协议下没有声明思考档位 ${thinkingChoice}，不能使用 thinking: ${thinkingChoice}。请读取当前模型目录并选择声明档位，或省略该字段使用服务商默认。`,
        });
        return;
      }
    }
    // A saved run from a user-supplied relay is keyed by an irreversible ID
    // that includes the receiver and protocol, never by the raw URL or key.
    // The upstream still receives the original model name.
    let storedId = model;
    if (saved && hasOverride) {
      try {
        storedId = await storedModelId(
          model,
          request.get(baseUrlHeader)!,
          protocol,
        );
      } catch {
        response.status(400).json({ error: invalidRelayAddress });
        return;
      }
    }
    const receiptIdentity =
      saved && hasOverride
        ? { storedModelId: storedId, rawModel: model }
        : {};
    const repeat = request.get("X-Repeat-Run");
    const previous = saved
      ? latestRun(saved.id, user.id, provider, storedId)
      : undefined;
    const requestedChoice = thinkingChoice ?? "auto";
    if (previous && repeat === undefined) {
      if (previous.thinkingChoice !== requestedChoice) {
        response.status(409).json({ error: "该模型已有不同思考档位的结果；请勾选再次调用并确认可能产生费用。" });
        return;
      }
      response.json({
        provider,
        model: storedId,
        ...receiptIdentity,
        recorded: false,
        thinkingSource: thinkingSource(provider, model, protocol, capability),
        ...previous,
        resolvedThinkingSetting: previous.thinkingSetting,
        thinkingVerified: false,
      });
      return;
    }
    // A deliberate paid retry must name the number of results just reviewed.
    // A stale tab or a replay of the same request cannot trigger another bill.
    if (repeat !== undefined && (!previous || repeat !== String(previous.attempts))) {
      response.status(409).json({ error: "挑战次数已变化，请刷新并重新确认再次调用。" });
      return;
    }

    if (response.destroyed && !isTrackedTestRun(response)) return;
    activeAnalyses += 1;
    const controller = runController(response);
    const signal = withTimeout(controller.signal, MODEL_INFERENCE_TIMEOUT_MS);
    let decoding = true;
    try {
      const stored = saved && user ? challengeImage(saved.id, user) : undefined;
      if (saved && !stored) {
        response.status(404).json({ error: "照片不可用。" });
        return;
      }
      const sanitizedImage = await sanitize(
        stored
          ? orientedInput(stored.image, stored.orientation)
          : request.file!.buffer,
      );
      decoding = false;
      signal.throwIfAborted();
      const started = performance.now();
      const { text, evidence, thinkingSetting, thinkingSource: source } =
        await invokeProvider(
        provider,
        baseUrl,
        model,
        apiKey,
        sanitizedImage,
        signal,
        protocol,
        capability,
        thinkingChoice,
      );
      const durationMs = Math.max(1, Math.round(performance.now() - started));
      const parsedResponse = parseModelResponseDetailed(text);
      const candidates = parsedResponse.candidates;
      if (!candidates.length) {
        const diagnostic = parsedResponse.diagnostic;
        response.status(502).json({
          error: diagnostic
            ? modelResponseFailureMessage(diagnostic)
            : "模型没有识别出有效地点，请更换照片或模型后重试。",
          ...(diagnostic ? { diagnostic } : {}),
        });
        return;
      }
      signal.throwIfAborted();
      if (
        (currentUser(request)?.id !== user.id ||
          (photoId && !accessiblePhoto(photoId, user)))
      ) {
        response
          .status(403)
          .json({ error: "会话已失效或照片已停止公开，请刷新。" });
        return;
      }
      // Only preflight comparisons opt into receiving upstream identifiers.
      // Other receipts share the same narrow allow-list as the test log.
      const receipt = reasoningEvidence(evidence);
      const identity = request.get("X-Compare-Model") === "yes"
        ? { evidence }
        : receipt ? { evidence: receipt } : {};
      if (saved && user)
        response.json({
          provider,
          model: storedId,
          ...receiptIdentity,
          ...identity,
          thinkingSource: source,
          resolvedThinkingSetting: thinkingSetting,
          thinkingVerified: false,
          ...saveRun(saved, user, provider, storedId, candidates, durationMs, previous?.attempts ?? 0, thinkingSetting, requestedChoice),
        });
      else
        response.json({
          provider,
          model,
          candidates,
          promptVersion,
          durationMs,
          thinkingSetting,
          resolvedThinkingSetting: thinkingSetting,
          thinkingSource: source,
          thinkingChoice: thinkingChoice ?? "auto",
          thinkingVerified: false,
          created: Date.now(),
          ...identity,
          recorded: false,
        });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (decoding) {
        response
          .status(415)
          .json({ error: "图片无法解码，请检查格式和大小。" });
        return;
      }
      const message =
        error instanceof PublicError
          ? error.message
          : signal.aborted
            ? "模型响应超时，请稍后重试。"
            : provider === "ollama"
              ? "请确认 Ollama 已启动，且已安装所选模型。"
              : provider === "magpie"
                ? "无法连接 Magpie 本机网关，请确认 Magpie 已启动并监听本机端口。"
                : provider === "compatible"
                  ? "无法连接第三方中转，请检查接收端地址、网络或所选协议后重试。"
                  : "模型连接失败，请检查服务商配置或稍后重试。";
      response.status(502).json({ error: message });
    } finally {
      activeAnalyses -= 1;
    }
  },
);

app.use("/api", (_request, response) => {
  response.status(404).json({ error: "接口不存在。" });
});

// Vite emits only content-hashed URLs here. Pre-compressed at build time so
// repeated visits do not burn CPU on a small server. Never cache private APIs.
app.use(
  "/assets",
  (req, res, next) => {
    if (!/^\/[\w.-]+\.(js|css|json)$/.test(req.path)) return next();
    res.vary("Accept-Encoding");
    if (req.acceptsEncodings("gzip", "identity") === "gzip") {
      res.type(req.path.split(".").pop()!);
      res.set("Content-Encoding", "gzip");
      req.url = req.path + ".gz";
    }
    next();
  },
  express.static(resolve(projectRoot, "dist/assets"), {
    maxAge: "1y",
    immutable: true,
    index: false,
    fallthrough: false,
  }),
);
app.use(
  express.static(resolve(projectRoot, "dist"), { index: false, maxAge: "1h" }),
);
app.use((request, response, next) => {
  if (request.method !== "GET" || request.path.startsWith("/api/")) {
    next();
    return;
  }
  response.sendFile(resolve(projectRoot, "dist", "index.html"), (error) => {
    if (error) next(error);
  });
});

const errorHandler: ErrorRequestHandler = (
  error,
  _request,
  response,
  _next,
) => {
  if (error instanceof multer.MulterError) {
    const message =
      error.code === "LIMIT_FILE_SIZE"
        ? _request.originalUrl === "/api/photos"
          ? "清理后照片超过 24 MiB，未保存，仍可临时推理。"
          : "推理副本过大，请控制在 12 MiB 以内。"
        : "请只上传一张照片，且不要附加地址等额外表单字段。";
    response.status(400).json({ error: message });
    return;
  }
  if (
    error?.type === "entity.parse.failed" ||
    error?.type === "entity.too.large"
  ) {
    response
      .status(error.status === 413 ? 413 : 400)
      .json({ error: "请求数据格式或大小不正确。" });
    return;
  }
  response.status(500).json({ error: "请求处理失败，请稍后重试。" });
};
app.use(errorHandler);
