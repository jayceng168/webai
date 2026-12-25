import {
  providers,
  type Provider,
  type ModelEvidence,
} from "../server/catalog";
import { modelKey, rankValue, medianMs } from "../server/metrics";
import {
  normalizeRelayBase,
  relayProtocol,
} from "../server/relayIdentity";
import {
  cleanImageBytes,
  displayHeader,
  maxPhotoBytes,
  maxPixels,
  normalizeOrientation,
} from "../server/cleanImage";
import {
  rankCandidates,
  type Candidate,
  type Coordinates,
  type LocationPart,
} from "./scoring";
import { MODEL_CLIENT_TIMEOUT_MS } from "../server/timeouts";
import type { ThinkingChoice } from "../server/capabilities";
export type Model = {
  id: string;
  provider: Provider;
  model: string;
  key: string;
  /** Per-request OpenAI-compatible relay root; never persisted or sent elsewhere. */
  baseUrl?: string;
  /** Wire protocol for a custom compatible relay; chat is the default. */
  relayProtocol?: "chat" | "responses";
  /** Explicit thinking choice: "highest" or a server-declared effort level. Undefined keeps the automatic default. */
  thinking?: ThinkingChoice;
  preflight?: ModelEvidence;
};
export type AnalysisDiagnosticReason =
  | "candidate_not_object"
  | "address_missing"
  | "address_has_no_entries"
  | "address_entries_invalid_shape"
  | "address_labels_unrecognized"
  | "address_values_empty_or_invalid"
  | "gps_missing_or_invalid";
export type AnalysisDiagnostic =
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
        reasons: AnalysisDiagnosticReason[];
      };
    };
const diagnosticReasons: readonly AnalysisDiagnosticReason[] = [
  "candidate_not_object",
  "address_missing",
  "address_has_no_entries",
  "address_entries_invalid_shape",
  "address_labels_unrecognized",
  "address_values_empty_or_invalid",
  "gps_missing_or_invalid",
];
const diagnosticShapes = ["object", "array", "null", "primitive"] as const;
const diagnosticAddressTypes = [
  "missing",
  "array",
  "string",
  "object",
  "other",
] as const;
const diagnosticCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 128;
/** Runtime guard for the small, server-produced diagnostic allow-list. */
export function isAnalysisDiagnostic(value: unknown): value is AnalysisDiagnostic {
  if (!value || typeof value !== "object") return false;
  const diagnostic = value as Record<string, unknown>;
  if (diagnostic.code === "empty_candidates")
    return diagnostic.candidateCount === 0;
  if (
    diagnostic.code !== "invalid_first_candidate" ||
    !diagnosticCount(diagnostic.candidateCount) ||
    typeof diagnostic.candidateCountCapped !== "boolean"
  )
    return false;
  const first = diagnostic.firstCandidate;
  if (!first || typeof first !== "object") return false;
  const item = first as Record<string, unknown>;
  return (
    diagnosticShapes.includes(item.shape as (typeof diagnosticShapes)[number]) &&
    diagnosticAddressTypes.includes(item.addressType as (typeof diagnosticAddressTypes)[number]) &&
    diagnosticCount(item.normalizedAddressCount) &&
    diagnosticCount(item.addressEntryCount) &&
    diagnosticCount(item.recognizedLabelCount) &&
    diagnosticCount(item.nonEmptyValueCount) &&
    diagnosticCount(item.placeholderValueCount) &&
    diagnosticCount(item.invalidValueCount) &&
    diagnosticCount(item.invalidEntryCount) &&
    typeof item.gpsFieldPresent === "boolean" &&
    typeof item.gpsValid === "boolean" &&
    Array.isArray(item.reasons) &&
    item.reasons.length <= diagnosticReasons.length &&
    item.reasons.every((reason) =>
      typeof reason === "string" && diagnosticReasons.includes(reason as AnalysisDiagnosticReason),
    )
  );
}
export function sanitizeAnalysisDiagnostic(value: unknown): AnalysisDiagnostic | undefined {
  if (!isAnalysisDiagnostic(value)) return undefined;
  if (value.code === "empty_candidates")
    return { code: "empty_candidates", candidateCount: 0 };
  return {
    code: "invalid_first_candidate",
    candidateCount: value.candidateCount,
    candidateCountCapped: value.candidateCountCapped,
    firstCandidate: {
      shape: value.firstCandidate.shape,
      addressType: value.firstCandidate.addressType,
      normalizedAddressCount: value.firstCandidate.normalizedAddressCount,
      addressEntryCount: value.firstCandidate.addressEntryCount,
      recognizedLabelCount: value.firstCandidate.recognizedLabelCount,
      nonEmptyValueCount: value.firstCandidate.nonEmptyValueCount,
      placeholderValueCount: value.firstCandidate.placeholderValueCount,
      invalidValueCount: value.firstCandidate.invalidValueCount,
      invalidEntryCount: value.firstCandidate.invalidEntryCount,
      gpsFieldPresent: value.firstCandidate.gpsFieldPresent,
      gpsValid: value.firstCandidate.gpsValid,
      reasons: [...value.firstCandidate.reasons],
    },
  };
}
export type Outcome = {
  id: string;
  provider: Provider;
  model: string;
  baseUrl?: string;
  relayProtocol?: "chat" | "responses";
  candidates: Candidate[];
  created?: number;
  durationMs?: number | null;
  thinkingSetting?: string;
  /** The exact thinking choice this client sent, when not automatic. */
  thinkingRequest?: ThinkingChoice;
  /** Server echo: whether the request omitted thinking (auto) or sent a choice. */
  thinkingChoice?: "auto" | ThinkingChoice;
  /** Server report of which policy resolved the level. */
  thinkingSource?: "declared" | "unsupported" | "builtin" | "default";
  /** Server report: whether the resolved level was verified against provider execution. */
  thinkingVerified?: boolean;
  /** Server-resolved thinking level; equals thinkingSetting in current responses. */
  resolvedThinkingSetting?: string;
  promptVersion?: string;
  evidence?: ModelEvidence;
  diagnostic?: AnalysisDiagnostic;
  preflight?: ModelEvidence;
  error?: string;
};
/** Compact receipt shown next to the resolved level. */
export function thinkingReceiptSuffix(
  choice?: string,
  verified?: boolean,
): string {
  const parts: string[] = [];
  if (choice && choice !== "auto")
    parts.push(
      choice === "highest"
        ? "请求最高兼容档位（服务端解析）"
        : `已请求思考档位 ${choice}（服务端解析）`,
    );
  if (verified === false) parts.push("厂商执行未验证");
  return parts.length ? ` · ${parts.join(" · ")}` : "";
}
/**
 * Show only explicitly observed upstream metadata. `reasoningObserved` means a
 * reasoning delta/output block was seen; it does not assert that a provider
 * obeyed the requested setting.  Absent fields stay silent rather than being
 * inferred from the server-side plan.
 */
export function reasoningReceipt(
  evidence?: ModelEvidence,
  requestedSetting?: string,
): string {
  if (!evidence) return "";
  const parts: string[] = [];
  if (evidence.reportedEffort) {
    const mismatch = requestedSetting && requestedSetting !== "default" && requestedSetting !== evidence.reportedEffort;
    parts.push(`上游回报档位 ${evidence.reportedEffort}${mismatch ? `（与请求 ${requestedSetting} 不同）` : ""}`);
  }
  if (typeof evidence.reasoningTokens === "number" && Number.isSafeInteger(evidence.reasoningTokens) && evidence.reasoningTokens >= 0)
    parts.push(`上游推理 tokens ${evidence.reasoningTokens.toLocaleString("zh-CN")}`);
  else if (evidence.reasoningObserved === true) parts.push("观察到推理输出，未报告用量");
  if (!parts.length) return "";
  return ` · ${parts.join(" · ")}`;
}
let nextId = 0;
export function rowId() {
  return String(++nextId);
}
export function createModel(provider: Provider): Model {
  return { id: rowId(), provider, model: providers[provider].model, key: "" };
}
// Home comparisons are per configuration, not the public ranking's model ID.
// Match the choice sent even for failures (no server echo) and older receipts.
export function comparisonKey(item: Model | Outcome): string {
  const choice = "candidates" in item
    ? item.thinkingRequest ?? item.thinkingChoice
    : item.thinking;
  return JSON.stringify([
    modelKey(item),
    item.provider === "magpie" ? item.relayProtocol ?? "chat" : null,
    choice ?? "auto",
  ]);
}
export function leaderboard(
  outcomes: Outcome[],
  parts: LocationPart[],
  gps?: Coordinates,
) {
  // Temporary comparisons are single-account and single-photo. Recompute all
  // primary guesses on answer edits, not just the latest or best result.
  const groups = new Map<string, Outcome[]>();
  for (const outcome of outcomes) {
    if (!outcome.candidates.length) continue;
    const identity = comparisonKey(outcome);
    const group = groups.get(identity);
    if (group) group.push(outcome);
    else groups.set(identity, [outcome]);
  }
  return Array.from(groups.values(), (group) => {
    const history = group.map(item => {
      const predictions = rankCandidates(item.candidates, parts, gps);
      return { ...item, primary: predictions.find(p=>p.index===0)!, predictions };
    });
    const score = history.reduce((sum, entry) => sum + entry.primary.score, 0) / history.length;
    const typicalMs = medianMs(history.flatMap(entry=>entry.durationMs ? [entry.durationMs] : []));
    return { ...history[history.length - 1], score, typicalMs, history };
  }).sort((a,b)=>rankValue("accuracy",b.score)-rankValue("accuracy",a.score));
}
export function hasDuplicateModels(models: Model[], key: (item: Model) => string = modelKey) {
  const identities = models.map(key);
  return new Set(identities).size !== models.length;
}
export function photoRequest(
  photo: Blob,
  config: Model,
  signal: AbortSignal,
  run?: string,
): RequestInit {
  const body = new FormData();
  body.set("provider", config.provider);
  body.set("model", config.model.trim());
  if (config.thinking) body.set("thinking", config.thinking);
  body.set("image", photo, "photo.jpg");
  const headers: Record<string, string> = { "X-Detective": "web", "X-Photo-Consent": "confirmed" };
  if (config.preflight) headers["X-Compare-Model"] = "yes";
  if (config.provider === "compatible") {
    const rawBase = config.baseUrl?.trim();
    if (rawBase) {
      let relayBase = rawBase;
      try {
        relayBase = normalizeRelayBase(rawBase);
      } catch {
        // Keep invalid input for the server to reject consistently.
      }
      headers["X-Provider-Base-URL"] = relayBase;
    }
    // Always state the protocol explicitly for a custom relay. This keeps a
    // site-default URL ending in /responses from overriding an explicit chat
    // choice, and works the same when no base URL is sent.
    headers["X-Relay-Protocol"] = relayProtocol(
      config.baseUrl ?? "",
      config.relayProtocol,
    );
  }
  if (config.provider === "magpie") {
    headers["X-Relay-Protocol"] = config.relayProtocol === "responses" ? "responses" : "chat";
  }
  if (config.provider !== "ollama" && config.key.trim())
    headers["X-Provider-Key"] = config.key.trim();
  // Test-run tracking is opt-in: old callers keep the exact same request.
  // The only extra header is the per-request run id.
  if (run) headers["X-Test-Run"] = run;
  return {
    method: "POST",
    headers,
    body,
    signal,
    redirect: "error",
    cache: "no-store",
    credentials: "same-origin",
  };
}
export async function analyzePhoto(
  photo: Blob,
  config: Model,
  signal: AbortSignal,
  run?: string,
): Promise<Outcome> {
  const rawBase =
    config.provider === "compatible" ? config.baseUrl?.trim() || undefined : undefined;
  let baseUrl = rawBase;
  if (rawBase) {
    try {
      baseUrl = normalizeRelayBase(rawBase);
    } catch {
      // Keep the draft visible; the server remains the validation authority.
    }
  }
  const result = {
    id: config.id,
    provider: config.provider,
    model: config.model.trim(),
    baseUrl,
    relayProtocol:
      config.provider === "compatible"
        ? relayProtocol(rawBase ?? "", config.relayProtocol)
        : config.provider === "magpie"
          ? config.relayProtocol === "responses"
            ? "responses"
            : "chat"
        : undefined,
    ...(config.thinking ? { thinkingRequest: config.thinking } : {}),
  };
  // The server's 60 minute timeout is authoritative; this later browser guard
  // only prevents an indefinitely pending fetch if the response is lost.
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(MODEL_CLIENT_TIMEOUT_MS),
  ]);
  try {
    const response = await fetch(
      "/api/analyze",
      photoRequest(photo, config, deadline, run),
    );
    const data = (await response.json()) as {
      candidates?: Candidate[];
      created?: number;
      durationMs?: number | null;
      thinkingSetting?: string;
      thinkingChoice?: "auto" | ThinkingChoice;
      thinkingSource?: "declared" | "unsupported" | "builtin" | "default";
      thinkingVerified?: boolean;
      resolvedThinkingSetting?: string;
      promptVersion?: string;
      evidence?: ModelEvidence;
      error?: string;
      diagnostic?: unknown;
    };
    if (response.ok && data.candidates?.length)
      return {
        ...result,
        candidates: data.candidates,
        created: data.created,
        durationMs: data.durationMs,
        thinkingSetting: data.thinkingSetting,
        thinkingChoice: data.thinkingChoice,
        thinkingSource: data.thinkingSource,
        thinkingVerified: data.thinkingVerified,
        resolvedThinkingSetting: data.resolvedThinkingSetting,
        promptVersion: data.promptVersion,
        evidence: data.evidence,
        preflight: config.preflight,
      };
    const diagnostic = sanitizeAnalysisDiagnostic(data.diagnostic);
    return {
      ...result,
      candidates: [],
      error: data.error || "没有得到有效地点，请重试。",
      ...(diagnostic ? { diagnostic } : {}),
    };
  } catch {
    signal.throwIfAborted();
    return {
      ...result,
      candidates: [],
      error: deadline.aborted
        ? "模型响应超时，请稍后重试。"
        : "请求中断，请检查网络与服务状态。",
    };
  }
}
async function drawPhoto(file: Blob, cap = Infinity) {
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width * bitmap.height > maxPixels)
      throw Error("照片超过 3000 万像素，请先缩小照片。");
    const scale = Math.min(1, cap / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("浏览器无法读取这张图片。");
    if (Number.isFinite(cap)) {
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

export function previewImage(photo: Blob, orientation = 1) {
  if (orientation === 1) return photo;
  return new Blob([displayHeader(orientation), photo.slice(2)], {
    type: "image/jpeg",
  });
}

const maxClientDecodePixels = 250_000_000;

function isSupportedMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return true;
  return (
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === "RIFF" &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === "WEBP"
  );
}

function detectUnsupportedFormat(bytes: Uint8Array, file: File): string | null {
  if (isSupportedMagic(bytes)) return null;
  const ext = file.name.toLowerCase();
  const mime = file.type.toLowerCase();
  const head4 =
    bytes.length >= 4
      ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
      : "";
  const brand =
    bytes.length >= 12 &&
    String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === "ftyp"
      ? String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase()
      : "";
  if (
    /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand) ||
    mime === "image/heic" ||
    mime === "image/heif" ||
    /\.(heic|heif)$/.test(ext)
  )
    return "暂不支持 HEIC/HEIF 格式（常见于 iPhone 原图），请先导出或另存为 JPG/PNG 后再上传。";
  if (brand === "avif" || brand === "avis" || mime === "image/avif" || ext.endsWith(".avif"))
    return "暂不支持 AVIF 格式，请先另存为 JPG、PNG 或 WebP 后再上传。";
  if (head4 === "GIF8" || mime === "image/gif" || ext.endsWith(".gif"))
    return "暂不支持 GIF 动图，请先截取单帧 JPG 或 PNG 后再上传。";
  if ((bytes[0] === 0x42 && bytes[1] === 0x4d) || mime === "image/bmp" || ext.endsWith(".bmp"))
    return "暂不支持 BMP 格式，请先另存为 JPG、PNG 或 WebP 后再上传。";
  if (
    head4 === "II*\0" ||
    head4 === "MM\0*" ||
    mime === "image/tiff" ||
    /\.(tif|tiff)$/.test(ext)
  )
    return "暂不支持 TIFF 格式，请先另存为 JPG、PNG 或 WebP 后再上传。";
  return null;
}

async function downscaleOversizedPhoto(
  source: Blob,
  type: string,
  width: number,
  height: number,
) {
  if (width * height > maxClientDecodePixels)
    throw Error("照片分辨率过高（超过 2.5 亿像素），请先在本地缩小后再上传。");
  const bitmap = await createImageBitmap(source);
  try {
    const bw = bitmap.width;
    const bh = bitmap.height;
    if (bw * bh > maxClientDecodePixels)
      throw Error("照片分辨率过高（超过 2.5 亿像素），请先在本地缩小后再上传。");
    const scale = Math.min(1, Math.sqrt((maxPixels * 0.95) / (bw * bh)));
    const targetW = Math.max(1, Math.floor(bw * scale));
    const targetH = Math.max(1, Math.floor(bh * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("浏览器无法读取这张图片。");
    if (type !== "image/png") {
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    const encode = (mime: string, quality?: number) =>
      new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, mime, quality),
      );
    let blob =
      type === "image/png"
        ? await encode("image/png")
        : await encode("image/jpeg", 0.92);
    if (!blob || blob.size > maxPhotoBytes) {
      if (type === "image/png") {
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      }
      blob = await encode("image/jpeg", 0.9);
    }
    if (!blob || blob.size > maxPhotoBytes)
      throw Error("缩放后照片仍超过 24 MiB，请先压缩后再上传。");
    return blob;
  } finally {
    bitmap.close();
  }
}

export async function removeImageMetadata(file: File): Promise<{
  photo: Blob;
  orientation: number;
  resized?: boolean;
}> {
  const raw = new Uint8Array(await file.arrayBuffer());
  const unsupported = detectUnsupportedFormat(raw, file);
  if (unsupported) throw Error(unsupported);
  const { type, bytes } = cleanImageBytes(raw);
  const clean = new Blob([bytes], { type });
  const url = URL.createObjectURL(clean);
  let naturalWidth = 0;
  let naturalHeight = 0;
  try {
    const probe = new Image();
    probe.src = url;
    await probe.decode();
    naturalWidth = probe.naturalWidth;
    naturalHeight = probe.naturalHeight;
  } finally {
    URL.revokeObjectURL(url);
  }
  const { default: exifr } = await import("exifr");
  const orientation = normalizeOrientation(
    await exifr.orientation(file).catch(() => undefined),
  );
  if (naturalWidth * naturalHeight > maxPixels) {
    const source =
      type === "image/jpeg"
        ? previewImage(clean, orientation)
        : orientation !== 1
          ? file
          : clean;
    const resizedPhoto = await downscaleOversizedPhoto(
      source,
      type,
      naturalWidth,
      naturalHeight,
    );
    return { photo: resizedPhoto, orientation: 1, resized: true };
  }
  if (type === "image/jpeg") return { photo: clean, orientation };
  return {
    photo: orientation !== 1 ? await encodePhoto(await drawPhoto(file)) : clean,
    orientation: 1,
  };
}
export async function encodePhoto(canvas: HTMLCanvasElement) {
  const png = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!png) throw new Error("图片处理失败，请换一张照片重试。");
  return png;
}
export async function inferenceCopy(photo: Blob, orientation = 1) {
  if (orientation === 1 && photo.size < 2 * 1024 * 1024) return photo;
  const canvas = await drawPhoto(previewImage(photo, orientation), 1800);
  const copy = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.94),
  );
  if (!copy) throw Error("无法生成推理副本。");
  return orientation !== 1 || copy.size < photo.size ? copy : photo;
}
