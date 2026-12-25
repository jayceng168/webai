// Client-side ledger for the private "test runs" page.
//
// This module only keeps a small, sanitized summary of runs started in this
// tab. It uses sessionStorage (never a long-lived browser store), scoped per
// signed-in account. Results from the server are fetched on demand and are
// never copied into storage.
import { providerIds, validModelName } from "../server/catalog";
import type { ModelEvidence, Provider } from "../server/catalog";
import {
  isThinkingChoice,
  THINKING_EFFORTS,
  type ThinkingChoice,
  type ThinkingSource,
} from "../server/capabilities";
import { relayModelLabel, relayModelPrefix } from "../server/relayIdentity";
import { MODEL_CLIENT_TIMEOUT_MS } from "../server/timeouts";

export type RunKind = "home" | "challenge" | "catalog" | "check" | "detect";
export type RunStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unsent"
  | "interrupted";

export type RunProtocolCheck = {
  protocol: "chat" | "responses";
  ok: boolean;
  durationMs: number;
};

export type RunEvidence = Pick<
  ModelEvidence,
  "reportedEffort" | "reasoningTokens" | "reasoningObserved"
>;

export type RunTrack = {
  id: string;
  provider: Provider;
  model: string;
  status: RunStatus;
  started?: number;
  finished?: number;
  durationMs?: number;
  thinkingSetting?: string;
  /** The thinking level this client explicitly requested. */
  thinkingRequest?: ThinkingChoice;
  thinkingChoice?: "auto" | ThinkingChoice;
  thinkingSource?: ThinkingSource;
  thinkingVerified?: boolean;
  evidence?: RunEvidence;
  recorded?: boolean;
  score?: number;
  /** Highest-scored candidate for this attempt (0–100), filled by applyRunScores. */
  best?: number;
  summary?: string;
  candidateCount?: number;
  protocolResults?: RunProtocolCheck[];
  /** false = a local cache hit that was never submitted to the run service. */
  remote?: boolean;
};

export type RunBatch = {
  id: string;
  kind: RunKind;
  photoId?: string;
  createdAt: number;
  rows: RunTrack[];
};

export type FinishOptions = {
  summary?: string;
  score?: number;
  thinkingSetting?: string;
  thinkingRequest?: ThinkingChoice;
  thinkingChoice?: "auto" | ThinkingChoice;
  thinkingSource?: ThinkingSource;
  thinkingVerified?: boolean;
  evidence?: ModelEvidence;
  recorded?: boolean;
};

export type RunCandidateView = {
  name: string;
  confidence?: number;
  reasoning?: string;
  hasGps?: boolean;
};

export type RunResultView = {
  ok: boolean;
  candidates: RunCandidateView[];
  message: string;
  photoId?: string;
  protocols?: RunProtocolCheck[];
};

export const RUN_STORAGE_PREFIX = "detective.testRuns.v1.";
export const RUN_ACTIVE_KEY = "detective.testRuns.active";
export const RUN_LEDGER_VERSION = 1;
export const MAX_RUN_BATCHES = 50;
export const RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const RUN_POLL_INTERVAL_MS = 1500;
// Keep polling past the browser backstop (formal inference + 60 s grace),
// so a still-running tracked test run is not abandoned while it can finish.
export const RUN_POLL_LIMIT = Math.ceil(
  MODEL_CLIENT_TIMEOUT_MS / RUN_POLL_INTERVAL_MS,
);
export const RUN_POLL_NOT_FOUND_GRACE = 4;

export const RUN_KIND_TEXT: Record<RunKind, string> = {
  home: "首页推理",
  challenge: "挑战推理",
  catalog: "模型目录",
  check: "型号预检",
  detect: "协议检测",
};

export const RUN_STATUS_TEXT: Record<RunStatus, string> = {
  pending: "等待发送",
  running: "正在运行",
  succeeded: "成功",
  failed: "失败",
  cancelled: "已取消",
  unsent: "未发送",
  interrupted: "已中断",
};

export const RUN_BATCH_STATUS_TEXT: Record<RunStatus, string> = {
  pending: "等待发送",
  running: "进行中",
  succeeded: "已完成",
  failed: "有失败",
  cancelled: "已取消",
  unsent: "未发送",
  interrupted: "已中断",
};

export function rowHasNoPassingProtocol(row: RunTrack): boolean {
  return (
    row.protocolResults !== undefined &&
    row.protocolResults.length > 0 &&
    row.protocolResults.every((item) => !item.ok)
  );
}

export function detectBatchHasNoPass(batch: RunBatch): boolean {
  return (
    batch.kind === "detect" &&
    batch.rows.length > 0 &&
    batch.rows.every((row) => rowHasNoPassingProtocol(row))
  );
}

export function isDuplicateCandidateSummary(row: RunTrack): boolean {
  if (row.candidateCount === undefined || !row.summary) return false;
  return (
    row.summary === "模型未返回候选地点" ||
    row.summary === `模型返回 ${row.candidateCount} 个候选地点`
  );
}

const KINDS: RunKind[] = ["home", "challenge", "catalog", "check", "detect"];
const STATUSES: RunStatus[] = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "unsent",
  "interrupted",
];

let currentUid: number | null = null;
let initialized = false;
let batches: RunBatch[] = [];
let version = 0;
let storageFailed = false;
let authLost = false;
const listeners = new Set<() => void>();
// Ids that must never start another billable call, even after their row has
// been cleared or its account switched. isRunCancelled() also treats any id
// that is no longer present as stopped, so an old async loop can never
// continue with a stale batch.
const stoppedIds = new Set<string>();

type PollState = {
  attempts: number;
  misses: number;
  timer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
};
const polls = new Map<string, PollState>();

function emit(): void {
  version += 1;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // A broken subscriber must not break the ledger.
    }
  }
}

export function subscribeRuns(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRunSnapshot(): number {
  return version;
}

export function getRunBatches(): RunBatch[] {
  return batches;
}

export function getRunUser(): number | null {
  return currentUid;
}

export function isRunAuthLost(): boolean {
  return authLost;
}

export function getRunCounts(): {
  batches: number;
  running: number;
  pending: number;
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  unsent: number;
  interrupted: number;
} {
  let running = 0;
  let pending = 0;
  let total = 0;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let unsent = 0;
  let interrupted = 0;
  for (const batch of batches) {
    for (const row of batch.rows) {
      total += 1;
      if (row.status === "running") running += 1;
      if (row.status === "pending") pending += 1;
      if (row.status === "succeeded") succeeded += 1;
      if (row.status === "failed") failed += 1;
      if (row.status === "cancelled") cancelled += 1;
      if (row.status === "unsent") unsent += 1;
      if (row.status === "interrupted") interrupted += 1;
    }
  }
  return { batches: batches.length, running, pending, total, succeeded, failed, cancelled, unsent, interrupted };
}

export function isRunCancelled(id: string): boolean {
  if (typeof id !== "string" || !id) return true;
  if (authLost) return true;
  const row = findRow(id);
  if (!row) return true;
  return row.status === "cancelled" || stoppedIds.has(id);
}

export function isBatchCancelled(ids: readonly string[]): boolean {
  return ids.length > 0 && ids.every((id) => isRunCancelled(id));
}

function rememberStopped(ids: Iterable<string>): void {
  for (const id of ids) if (typeof id === "string" && id) stoppedIds.add(id);
}

function batchRunIds(batch: RunBatch): string[] {
  return batch.rows.map((row) => row.id);
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function ledgerKey(uid: number): string {
  return RUN_STORAGE_PREFIX + String(uid);
}

function getSessionStorage(): Storage | null {
  try {
    return (globalThis as unknown as { sessionStorage?: Storage }).sessionStorage ?? null;
  } catch {
    storageFailed = true;
    return null;
  }
}

export function isRunStorageUsable(): boolean {
  if (storageFailed) return false;
  const storage = getSessionStorage();
  if (!storage) return false;
  try {
    const probe = "__detective_test_runs_probe__";
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return true;
  } catch {
    storageFailed = true;
    return false;
  }
}

function storageGet(key: string): string | null {
  try {
    const storage = getSessionStorage();
    if (!storage) return null;
    return storage.getItem(key);
  } catch {
    storageFailed = true;
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    const storage = getSessionStorage();
    if (!storage) {
      storageFailed = true;
      return;
    }
    storage.setItem(key, value);
  } catch {
    storageFailed = true;
  }
}

function storageRemove(key: string): void {
  try {
    const storage = getSessionStorage();
    if (!storage) return;
    storage.removeItem(key);
  } catch {
    storageFailed = true;
  }
}

function readActiveUid(): number | null {
  const raw = storageGet(RUN_ACTIVE_KEY);
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function writeActiveUid(uid: number | null): void {
  if (uid === null) storageRemove(RUN_ACTIVE_KEY);
  else storageSet(RUN_ACTIVE_KEY, String(uid));
}

function clearLedger(uid: number): void {
  storageRemove(ledgerKey(uid));
  if (readActiveUid() === uid) storageRemove(RUN_ACTIVE_KEY);
}

function persistLedger(): void {
  if (currentUid === null) return;
  storageSet(ledgerKey(currentUid), JSON.stringify({ v: RUN_LEDGER_VERSION, batches }));
}

// ---------------------------------------------------------------------------
// Sanitization helpers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clipText(value: string, max: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

// Only short, generated phrases are allowed in sessionStorage. A summary can
// never carry arbitrary server text, URLs or protocol configuration.
const SUMMARY_PATTERNS: readonly RegExp[] = [
  /^请求已发出，等待结果$/,
  /^模型(?:未)?返回 \d+ 个候选地点$/,
  /^模型未返回候选地点$/,
  /^模型目录返回 \d+ 个模型$/,
  /^读取到 \d+ 个模型$/,
  /^(?:预检通过|预检未通过|型号预检已完成)$/,
  /^(?:服务端已记录本次结果|服务端未记录本次结果)$/,
  /^挑战已提交（第 \d+ 次）$/,
  /^已完成$/,
  /^本次调用失败（未记录错误详情）$/,
  /^未发送（未开始|页面刷新前尚未发出）$/,
  /^已取消（用户取消|服务端确认）$/,
  /^已中断：服务端已找不到这条记录（可能已过期或已清除）$/,
  /^暂时无法确认状态，可点「刷新状态」重试$/,
  /^正在重新查询状态$/,
  /^已读取已有结果，未重复调用$/,
  /^未返回检测结果$/,
  /^(?:Chat|Responses) (?:通过|失败)(?: · (?:Chat|Responses) (?:通过|失败))*$/,
];

function summaryText(value: unknown, max = 160): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = clipText(value, max);
  if (!text) return undefined;
  if (!SUMMARY_PATTERNS.some((pattern) => pattern.test(text))) return undefined;
  return text;
}

function protocolResultsFrom(value: unknown): RunProtocolCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RunProtocolCheck[] = [];
  for (const item of value.slice(0, 8)) {
    const entry = asRecord(item);
    if (!entry) continue;
    if (entry.protocol !== "chat" && entry.protocol !== "responses") continue;
    if (typeof entry.ok !== "boolean") continue;
    const durationMs = numberValue(entry.durationMs);
    if (durationMs === undefined || durationMs < 0) continue;
    out.push({ protocol: entry.protocol, ok: entry.ok, durationMs });
    if (out.length >= 4) break;
  }
  return out.length > 0 ? out : undefined;
}

function isLocalChallengeReuse(obj: Record<string, unknown>): boolean {
  return (
    obj.recorded === false &&
    numberValue(obj.attempts) !== undefined &&
    obj.durationMs === undefined &&
    typeof obj.promptVersion === "string"
  );
}

const THINKING_SOURCES: readonly ThinkingSource[] = [
  "declared",
  "unsupported",
  "builtin",
  "default",
];

function thinkingValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = clipText(value, 40);
  return text || undefined;
}

function thinkingChoiceValue(value: unknown): "auto" | ThinkingChoice | undefined {
  return value === "auto" || isThinkingChoice(value) ? value : undefined;
}

function thinkingSourceValue(value: unknown): ThinkingSource | undefined {
  return typeof value === "string" &&
    THINKING_SOURCES.includes(value as ThinkingSource)
    ? (value as ThinkingSource)
    : undefined;
}

function reasoningEvidence(value: unknown): RunEvidence | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const out: RunEvidence = {};
  if (
    typeof obj.reportedEffort === "string" &&
    (THINKING_EFFORTS as readonly string[]).includes(obj.reportedEffort)
  ) {
    out.reportedEffort = obj.reportedEffort as RunEvidence["reportedEffort"];
  }
  if (
    typeof obj.reasoningTokens === "number" &&
    Number.isSafeInteger(obj.reasoningTokens) &&
    obj.reasoningTokens >= 0
  ) {
    out.reasoningTokens = obj.reasoningTokens;
  }
  if (obj.reasoningObserved === true) out.reasoningObserved = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && providerIds.includes(value as Provider);
}

function modelName(value: unknown): string {
  const text = typeof value === "string" ? relayModelLabel(value.trim()) : "";
  if (text.startsWith(relayModelPrefix)) return "unknown-model";
  return validModelName.test(text) ? text : "unknown-model";
}

function isRunKind(value: unknown): value is RunKind {
  return typeof value === "string" && KINDS.includes(value as RunKind);
}

function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && STATUSES.includes(value as RunStatus);
}

function sanitizeRow(raw: unknown): RunTrack | null {
  const row = asRecord(raw);
  if (!row || typeof row.id !== "string" || !row.id) return null;
  if (!isProvider(row.provider)) return null;
  if (typeof row.model !== "string") return null;
  const status = isRunStatus(row.status) ? row.status : "interrupted";
  const next: RunTrack = {
    id: row.id.slice(0, 80),
    provider: row.provider,
    model: modelName(row.model),
    status,
  };
  const started = numberValue(row.started);
  const finished = numberValue(row.finished);
  const durationMs = numberValue(row.durationMs);
  const score = numberValue(row.score);
  const best = numberValue(row.best);
  const candidateCount = numberValue(row.candidateCount);
  const thinkingSetting = thinkingValue(row.thinkingSetting);
  const thinkingRequest = isThinkingChoice(row.thinkingRequest) ? row.thinkingRequest : undefined;
  const thinkingChoice = thinkingChoiceValue(row.thinkingChoice);
  const thinkingSource = thinkingSourceValue(row.thinkingSource);
  const thinkingVerified = typeof row.thinkingVerified === "boolean" ? row.thinkingVerified : undefined;
  const evidence = reasoningEvidence(row.evidence);
  const summary = summaryText(row.summary);
  if (started !== undefined) next.started = started;
  if (finished !== undefined) next.finished = finished;
  if (durationMs !== undefined && durationMs >= 0) next.durationMs = durationMs;
  if (thinkingSetting) next.thinkingSetting = thinkingSetting;
  if (thinkingRequest) next.thinkingRequest = thinkingRequest;
  if (thinkingChoice) next.thinkingChoice = thinkingChoice;
  if (thinkingSource) next.thinkingSource = thinkingSource;
  if (typeof thinkingVerified === "boolean") next.thinkingVerified = thinkingVerified;
  if (evidence) next.evidence = evidence;
  if (typeof row.recorded === "boolean") next.recorded = row.recorded;
  if (score !== undefined) next.score = score;
  if (best !== undefined) next.best = best;
  if (summary) next.summary = summary;
  if (candidateCount !== undefined && candidateCount >= 0) next.candidateCount = candidateCount;
  const protocolResults = protocolResultsFrom(row.protocolResults);
  if (protocolResults) next.protocolResults = protocolResults;
  if (typeof row.remote === "boolean") next.remote = row.remote;
  return next;
}

function sanitizeBatch(raw: unknown): RunBatch | null {
  const batch = asRecord(raw);
  if (!batch || typeof batch.id !== "string" || !batch.id) return null;
  if (!isRunKind(batch.kind)) return null;
  const createdAt = numberValue(batch.createdAt);
  if (createdAt === undefined) return null;
  const rawRows = Array.isArray(batch.rows) ? batch.rows : [];
  const rows: RunTrack[] = [];
  for (const rawRow of rawRows) {
    const row = sanitizeRow(rawRow);
    if (row) rows.push(row);
  }
  if (!rows.length) return null;
  const next: RunBatch = {
    id: batch.id.slice(0, 80),
    kind: batch.kind,
    createdAt,
    rows,
  };
  if (typeof batch.photoId === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(batch.photoId)) {
    next.photoId = batch.photoId;
  }
  return next;
}

function pruneBatches(list: RunBatch[], now: number): RunBatch[] {
  const fresh = list.filter((batch) => now - batch.createdAt <= RUN_MAX_AGE_MS && batch.createdAt <= now + 60_000);
  return fresh.slice(0, MAX_RUN_BATCHES);
}

function loadLedger(uid: number): RunBatch[] {
  const raw = storageGet(ledgerKey(uid));
  if (!raw) return [];
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed || parsed.v !== RUN_LEDGER_VERSION || !Array.isArray(parsed.batches)) return [];
    const loaded: RunBatch[] = [];
    for (const item of parsed.batches) {
      const batch = sanitizeBatch(item);
      if (!batch) continue;
      // A pending row left by a tab that went away was never sent: startRun()
      // marks a row running before its request goes out.
      for (const row of batch.rows) {
        if (row.status === "pending") {
          row.status = "unsent";
          row.summary = "未发送（页面刷新前尚未发出）";
        }
      }
      loaded.push(batch);
    }
    return pruneBatches(loaded, Date.now());
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Account lifecycle
// ---------------------------------------------------------------------------

export function setRunUser(uid: number | null): void {
  storageFailed = false;
  authLost = false;
  if (uid === null) {
    const previous = currentUid;
    const active = readActiveUid();
    stopAllPolls();
    if (previous !== null) {
      rememberStopped(batches.flatMap(batchRunIds));
      clearLedger(previous);
    }
    // A fresh visit with no signed-in account must also erase the ledger of
    // whoever was active in this tab before (never show their old details).
    if (active !== null) clearLedger(active);
    currentUid = null;
    batches = [];
    initialized = true;
    emit();
    return;
  }
  if (!Number.isSafeInteger(uid) || uid <= 0) return;
  if (currentUid === uid) {
    initialized = true;
    resumeRuns();
    return;
  }
  // A leftover active marker from another account means the previous tab
  // session ended without a clean logout: never show that account's ledger.
  const previousActive = readActiveUid();
  if (previousActive !== null && previousActive !== uid) clearLedger(previousActive);
  if (currentUid !== null) {
    rememberStopped(batches.flatMap(batchRunIds));
    clearLedger(currentUid);
  }
  stopAllPolls();
  currentUid = uid;
  initialized = true;
  batches = loadLedger(uid);
  writeActiveUid(uid);
  persistLedger();
  emit();
  resumeRuns();
}

export function __initializedForTests(): boolean {
  return initialized;
}

// ---------------------------------------------------------------------------
// Batch and row lifecycle (all synchronous)
// ---------------------------------------------------------------------------

export function newRunId(): string {
  const cryptoObj = (globalThis as unknown as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  // RFC 4122 v4 fallback (only for environments without Web Crypto).
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function findRow(id: string): RunTrack | undefined {
  for (const batch of batches) {
    for (const row of batch.rows) if (row.id === id) return row;
  }
  return undefined;
}

function patchRow(id: string, change: (row: RunTrack) => RunTrack): boolean {
  let changed = false;
  const next = batches.map((batch) => {
    const index = batch.rows.findIndex((row) => row.id === id);
    if (index < 0) return batch;
    const previous = batch.rows[index];
    const updated = change(previous);
    if (updated === previous) return batch;
    changed = true;
    return { ...batch, rows: batch.rows.map((row, i) => (i === index ? updated : row)) };
  });
  if (!changed) return false;
  batches = next;
  persistLedger();
  emit();
  return true;
}

export function beginBatch(
  kind: RunKind,
  rows: ReadonlyArray<{ provider: Provider; model: string; thinking?: ThinkingChoice }>,
  photoId?: string,
): string[] {
  if (currentUid === null || !isRunKind(kind) || rows.length === 0) return [];
  const createdAt = Date.now();
  const batch: RunBatch = {
    id: newRunId(),
    kind,
    createdAt,
    rows: rows.map((item) => ({
      id: newRunId(),
      provider: isProvider(item.provider) ? item.provider : "compatible",
      model: modelName(item.model),
      status: "pending",
      ...(isThinkingChoice(item.thinking) ? { thinkingRequest: item.thinking } : {}),
    })),
  };
  if (kind === "challenge" && typeof photoId === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(photoId)) {
    batch.photoId = photoId;
  }
  batches = pruneBatches([batch, ...batches], createdAt);
  persistLedger();
  emit();
  return batch.rows.map((row) => row.id);
}

export function startRun(id: string): Record<string, string> {
  const row = findRow(id);
  if (!row || row.status !== "pending") return {};
  const started = Date.now();
  patchRow(id, (old) =>
    old.status === "pending"
      ? { ...old, status: "running", started, summary: "请求已发出，等待结果" }
      : old,
  );
  return { "X-Test-Run": id };
}

function protocolSummaryText(protocols: RunProtocolCheck[]): string {
  return protocols
    .map((item) => `${item.protocol === "chat" ? "Chat" : "Responses"} ${item.ok ? "通过" : "失败"}`)
    .join(" · ");
}

function summarizeResult(obj: Record<string, unknown>): string {
  if (Array.isArray(obj.candidates)) {
    const count = obj.candidates.length;
    return count > 0 ? `模型返回 ${count} 个候选地点` : "模型未返回候选地点";
  }
  const protocols = protocolResultsFrom(obj.results);
  if (protocols) return protocolSummaryText(protocols);
  if (Array.isArray(obj.results)) return "未返回检测结果";
  if (numberValue(obj.modelCount) !== undefined) return `模型目录返回 ${numberValue(obj.modelCount)} 个模型`;
  if (typeof obj.ok === "boolean") return obj.ok ? "预检通过" : "预检未通过";
  if (isLocalChallengeReuse(obj)) return "已读取已有结果，未重复调用";
  if (typeof obj.recorded === "boolean") return obj.recorded ? "服务端已记录本次结果" : "服务端未记录本次结果";
  if (numberValue(obj.attempts) !== undefined) return `挑战已提交（第 ${numberValue(obj.attempts)} 次）`;
  return "已完成";
}

function successRow(
  row: RunTrack,
  result: unknown,
  options: FinishOptions | undefined,
  now: number,
  startedHint?: number,
  finishedHint?: number,
): RunTrack {
  const obj = asRecord(result) ?? {};
  const started = startedHint ?? row.started ?? now;
  const finished = finishedHint ?? now;
  const next: RunTrack = { ...row, status: "succeeded", started, finished };
  const resultDuration = numberValue(obj.durationMs);
  next.durationMs =
    resultDuration !== undefined && resultDuration >= 0 ? resultDuration : Math.max(0, finished - started);
  const thinking = thinkingValue(obj.thinkingSetting) ?? row.thinkingSetting;
  if (thinking) next.thinkingSetting = thinking;
  const thinkingRequest = isThinkingChoice(obj.thinkingChoice)
    ? obj.thinkingChoice
    : isThinkingChoice(obj.thinkingRequest)
      ? obj.thinkingRequest
      : options?.thinkingRequest ?? row.thinkingRequest;
  if (thinkingRequest) next.thinkingRequest = thinkingRequest;
  const thinkingChoice =
    thinkingChoiceValue(obj.thinkingChoice) ??
    thinkingChoiceValue(options?.thinkingChoice) ??
    row.thinkingChoice;
  if (thinkingChoice) next.thinkingChoice = thinkingChoice;
  const thinkingSource =
    thinkingSourceValue(obj.thinkingSource) ??
    thinkingSourceValue(options?.thinkingSource) ??
    row.thinkingSource;
  if (thinkingSource) next.thinkingSource = thinkingSource;
  const thinkingVerified =
    typeof obj.thinkingVerified === "boolean"
      ? obj.thinkingVerified
      : typeof options?.thinkingVerified === "boolean"
        ? options.thinkingVerified
        : row.thinkingVerified;
  if (typeof thinkingVerified === "boolean") next.thinkingVerified = thinkingVerified;
  const incomingEvidence = Object.hasOwn(obj, "evidence")
    ? reasoningEvidence(obj.evidence)
    : reasoningEvidence(obj);
  const evidence =
    incomingEvidence ?? reasoningEvidence(options?.evidence) ?? row.evidence;
  if (evidence) next.evidence = evidence;
  const recorded = typeof obj.recorded === "boolean" ? obj.recorded : options?.recorded;
  if (typeof recorded === "boolean") next.recorded = recorded;
  const score = numberValue(obj.score) ?? numberValue(options?.score);
  if (score !== undefined) next.score = score;
  if (Array.isArray(obj.candidates)) next.candidateCount = obj.candidates.length;
  else if (numberValue(obj.candidateCount) !== undefined) next.candidateCount = numberValue(obj.candidateCount);
  const protocolChecks = protocolResultsFrom(obj.results);
  if (protocolChecks) next.protocolResults = protocolChecks;
  next.remote = !isLocalChallengeReuse(obj);
  next.summary = summaryText(options?.summary) ?? summarizeResult(obj);
  return next;
}

function failureRow(row: RunTrack, now: number, message?: string, startedHint?: number, finishedHint?: number): RunTrack {
  const started = startedHint ?? row.started ?? now;
  const finished = finishedHint ?? now;
  return {
    ...row,
    status: "failed",
    started,
    finished,
    durationMs: Math.max(0, finished - started),
    summary: summaryText(message) ?? "本次调用失败（未记录错误详情）",
  };
}

export function finishRun(id: string, result: unknown, options?: FinishOptions): void {
  const row = findRow(id);
  if (!row || row.status === "cancelled" || row.status === "succeeded" || row.status === "failed") return;
  const obj = asRecord(result);
  if (obj && typeof obj.error === "string" && obj.error.trim() !== "") {
    const now = Date.now();
    patchRow(id, (old) => (old.status === "running" || old.status === "pending" ? failureRow(old, now) : old));
    return;
  }
  const now = Date.now();
  patchRow(id, (old) =>
    old.status === "running" || old.status === "pending" ? successRow(old, result, options, now) : old,
  );
}

/**
 * Fill the signed-in account's own challenge scores after
 * GET /api/photos/:id/scores succeeds. Only already-succeeded challenge rows
 * of this photo with the same provider/model are touched: the newest rows
 * (in call order) receive the server's 1-based attempt numbers' scores.
 * Status, summary and timestamps are never changed; values are 0–100 on the
 * same scale as the old accuracy percentage. Callers must pass only the
 * signed-in requester's own myRuns payload.
 */
export function applyRunScores(
  photoId: string,
  myRuns: ReadonlyArray<{
    provider: string;
    model: string;
    attempt: number;
    score: number;
    best: number;
    durationMs: number | null;
  }>,
): void {
  if (currentUid === null || !Array.isArray(myRuns) || myRuns.length === 0) return;
  const wanted = new Map<string, Array<{ attempt: number; score: number; best: number }>>();
  for (const run of myRuns) {
    if (!run || !isProvider(run.provider)) continue;
    const model = modelName(run.model);
    const attempt = numberValue(run.attempt);
    const score = numberValue(run.score);
    const best = numberValue(run.best);
    if (attempt === undefined || attempt < 1 || score === undefined) continue;
    const key = run.provider + "\u0000" + model;
    const list = wanted.get(key) ?? [];
    list.push({ attempt, score, best: best === undefined ? score : best });
    wanted.set(key, list);
  }
  if (!wanted.size) return;

  const rowsByModel = new Map<string, RunTrack[]>();
  for (let index = batches.length - 1; index >= 0; index -= 1) {
    const batch = batches[index];
    if (batch.kind !== "challenge" || batch.photoId !== photoId) continue;
    for (const row of batch.rows) {
      if (row.status !== "succeeded" || row.remote === false) continue;
      const key = row.provider + "\u0000" + row.model;
      if (!wanted.has(key)) continue;
      const list = rowsByModel.get(key) ?? [];
      list.push(row);
      rowsByModel.set(key, list);
    }
  }

  let touched = false;
  for (const [key, rows] of rowsByModel) {
    const runs = wanted.get(key)!;
    runs.sort((left, right) => left.attempt - right.attempt);
    const tail = rows.slice(-runs.length);
    for (let index = 0; index < tail.length; index += 1) {
      const run = runs[runs.length - tail.length + index];
      const row = tail[index];
      if (!run) continue;
      if (row.score === run.score && row.best === run.best) continue;
      row.score = run.score;
      row.best = run.best;
      touched = true;
    }
  }
  if (!touched) return;
  persistLedger();
  emit();
}

export function failRun(id: string, summary?: string): void {
  const row = findRow(id);
  if (!row || row.status === "succeeded" || row.status === "failed" || row.status === "cancelled") return;
  const now = Date.now();
  patchRow(id, (old) => (old.status === "running" || old.status === "pending" ? failureRow(old, now, summary) : old));
}

export function endBatch(ids: readonly string[]): void {
  let changed = false;
  for (const id of ids) {
    const row = findRow(id);
    if (row && row.status === "pending") {
      patchRow(id, (old) =>
        old.status === "pending" ? { ...old, status: "unsent", summary: "未发送（未开始）" } : old,
      );
      changed = true;
    }
  }
  if (!changed) return;
  persistLedger();
  emit();
}

// ---------------------------------------------------------------------------
// Cancel / clear
// ---------------------------------------------------------------------------

function cancelRemote(id: string): void {
  try {
    void fetch(`/api/test-runs/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-Detective": "web" },
    }).catch(() => {});
  } catch {
    // A failed cancellation notice must not break the local cancel state.
  }
}

function deleteRemote(id: string): Promise<void> {
  try {
    return fetch(`/api/test-runs/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-Detective": "web" },
    })
      .then(() => {})
      .catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

export function cancelBatch(ids: readonly string[]): void {
  const now = Date.now();
  for (const id of ids) {
    const row = findRow(id);
    if (!row || (row.status !== "pending" && row.status !== "running")) continue;
    rememberStopped([id]);
    const wasRunning = row.status === "running";
    stopPoll(id);
    patchRow(id, (old) =>
      old.status === "pending" || old.status === "running"
        ? {
            ...old,
            status: "cancelled",
            finished: now,
            durationMs: old.started ? Math.max(0, now - old.started) : old.durationMs,
            summary: "已取消（用户取消）",
          }
        : old,
    );
    if (wasRunning) cancelRemote(id);
  }
  persistLedger();
  emit();
}

export function cancelAllActiveRuns(): void {
  const ids: string[] = [];
  for (const batch of batches) {
    for (const row of batch.rows) {
      if (row.status === "pending" || row.status === "running") ids.push(row.id);
    }
  }
  if (ids.length > 0) cancelBatch(ids);
}

export function batchHasLive(batch: RunBatch): boolean {
  return batch.rows.some((row) => row.status === "pending" || row.status === "running");
}

export async function clearBatch(batchId: string): Promise<boolean> {
  const batch = batches.find((item) => item.id === batchId);
  if (!batch) return false;
  // Never erase a live batch: it could still start another paid request.
  // The user must cancel it first, which also stops the old async loop.
  if (batchHasLive(batch)) return false;
  rememberStopped(batchRunIds(batch));
  const requests: Promise<void>[] = [];
  for (const row of batch.rows) {
    stopPoll(row.id);
    if (row.status !== "unsent" && row.status !== "pending") requests.push(deleteRemote(row.id));
  }
  batches = batches.filter((item) => item.id !== batchId);
  persistLedger();
  emit();
  await Promise.all(requests);
  return true;
}

export async function clearAllRuns(): Promise<number> {
  const removable = batches.filter((batch) => !batchHasLive(batch));
  if (removable.length === 0) return 0;
  const removableIds = new Set(removable.map((batch) => batch.id));
  const requests: Promise<void>[] = [];
  for (const batch of removable) {
    rememberStopped(batchRunIds(batch));
    for (const row of batch.rows) {
      stopPoll(row.id);
      if (row.status !== "unsent" && row.status !== "pending") requests.push(deleteRemote(row.id));
    }
  }
  batches = batches.filter((batch) => !removableIds.has(batch.id));
  persistLedger();
  emit();
  await Promise.all(requests);
  return removable.length;
}

// ---------------------------------------------------------------------------
// Polling (bounded) and result viewing
// ---------------------------------------------------------------------------

function stopPoll(id: string): void {
  const state = polls.get(id);
  if (state?.timer != null) clearTimeout(state.timer);
  polls.delete(id);
}

function stopAllPolls(): void {
  for (const id of Array.from(polls.keys())) stopPoll(id);
  polls.clear();
}

function schedulePoll(id: string, delay: number): void {
  let state = polls.get(id);
  if (!state) {
    state = { attempts: 0, misses: 0, timer: null, busy: false };
    polls.set(id, state);
  }
  if (state.timer !== null) return;
  state.timer = setTimeout(() => {
    const current = polls.get(id);
    if (current) current.timer = null;
    void pollOnce(id);
  }, delay);
}

function markInterrupted(id: string): void {
  patchRow(id, (row) =>
    row.status === "running" || row.status === "pending"
      ? {
          ...row,
          status: "interrupted",
          finished: Date.now(),
          summary: "已中断：服务端已找不到这条记录（可能已过期或已清除）",
        }
      : row,
  );
}

function exhaustPoll(id: string): void {
  stopPoll(id);
  patchRow(id, (row) =>
    row.status === "running" ? { ...row, summary: "暂时无法确认状态，可点「刷新状态」重试" } : row,
  );
}

export function applyRunRecord(id: string, raw: unknown): void {
  const data = asRecord(raw);
  if (!data || typeof data.state !== "string") return;
  const row = findRow(id);
  if (!row) return;
  if (row.status !== "running" && row.status !== "pending") return;
  const state = data.state;
  const started = numberValue(data.started);
  const finished = numberValue(data.finished);
  if (state === "running") {
    if (started !== undefined) {
      patchRow(id, (old) =>
        old.status === "running" && old.started === undefined ? { ...old, started } : old,
      );
    }
    return;
  }
  if (state === "succeeded") {
    const now = Date.now();
    patchRow(id, (old) =>
      old.status === "running" || old.status === "pending"
        ? successRow(old, data.result, undefined, now, started, finished)
        : old,
    );
    stopPoll(id);
    return;
  }
  if (state === "failed") {
    const now = Date.now();
    patchRow(id, (old) =>
      old.status === "running" || old.status === "pending"
        ? {
            ...failureRow(old, now, undefined, started, finished),
            summary: "本次调用失败（未记录错误详情）",
          }
        : old,
    );
    stopPoll(id);
    return;
  }
  if (state === "cancelled") {
    const now = Date.now();
    patchRow(id, (old) =>
      old.status === "running" || old.status === "pending"
        ? {
            ...old,
            status: "cancelled",
            finished: finished ?? now,
            durationMs: old.started ? Math.max(0, (finished ?? now) - old.started) : old.durationMs,
            summary: "已取消（服务端确认）",
          }
        : old,
    );
    stopPoll(id);
  }
}

async function pollOnce(id: string): Promise<void> {
  const state = polls.get(id);
  if (!state || state.busy) return;
  const row = findRow(id);
  if (!row || row.status !== "running") {
    stopPoll(id);
    return;
  }
  if (state.attempts >= RUN_POLL_LIMIT) {
    exhaustPoll(id);
    return;
  }
  state.attempts += 1;
  state.busy = true;
  let next: number | null = null;
  try {
    const response = await fetch(`/api/test-runs/${encodeURIComponent(id)}`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-Detective": "web" },
    });
    if (response.status === 401) {
      authLost = true;
      emit();
      stopPoll(id);
      return;
    }
    if (response.status === 404) {
      // Switching from a running page to this page can race the POST: its
      // X-Test-Run record may not exist for a few seconds. Allow a short
      // grace before declaring the record interrupted.
      state.misses += 1;
      if (state.misses >= RUN_POLL_NOT_FOUND_GRACE) {
        markInterrupted(id);
        stopPoll(id);
        return;
      }
      next = RUN_POLL_INTERVAL_MS;
    } else {
      if (!response.ok) throw new Error("poll failed");
      const data: unknown = await response.json();
      state.misses = 0;
      applyRunRecord(id, data);
      const updated = findRow(id);
      if (updated && updated.status === "running") next = RUN_POLL_INTERVAL_MS;
    }
  } catch {
    const updated = findRow(id);
    if (updated && updated.status === "running") next = RUN_POLL_INTERVAL_MS;
  } finally {
    state.busy = false;
  }
  if (next === null) {
    stopPoll(id);
    return;
  }
  const after = polls.get(id);
  if (after && after.attempts >= RUN_POLL_LIMIT) exhaustPoll(id);
  else if (after && findRow(id)?.status === "running") schedulePoll(id, next);
}

export function resumeRuns(): void {
  for (const batch of batches) {
    for (const row of batch.rows) {
      if (row.status === "running" && !polls.has(row.id)) schedulePoll(row.id, 0);
    }
  }
}

export async function retryRun(id: string): Promise<void> {
  const row = findRow(id);
  if (!row) return;
  if (row.status === "interrupted") {
    patchRow(id, (old) =>
      old.status === "interrupted" ? { ...old, status: "running", summary: "正在重新查询状态" } : old,
    );
  } else if (row.status !== "running") {
    return;
  }
  stopPoll(id);
  const state: PollState = { attempts: 0, misses: 0, timer: null, busy: false };
  polls.set(id, state);
  await pollOnce(id);
}

function candidateName(candidate: Record<string, unknown>): string {
  const address = candidate.address;
  if (Array.isArray(address)) {
    const parts = address.filter((part): part is Record<string, unknown> => asRecord(part) !== null);
    const full = parts.find((part) => part.label === "full_address");
    if (typeof full?.value === "string" && full.value.trim()) return clipText(full.value, 300);
    return (
      clipText(
        parts
          .map((part) => (typeof part.value === "string" ? part.value : ""))
          .filter(Boolean)
          .join(" · "),
        300,
      ) || "（模型未返回可读地址）"
    );
  }
  if (typeof address === "string") return clipText(address, 300) || "（模型未返回可读地址）";
  return "（模型未返回可读地址）";
}

export function resultViewFrom(result: unknown, photoId?: string): RunResultView {
  const obj = asRecord(result);
  if (!obj) return { ok: true, candidates: [], message: "这次响应没有可展示的模型返回。", photoId };
  const rawCandidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  const candidates: RunCandidateView[] = [];
  for (const raw of rawCandidates.slice(0, 8)) {
    const candidate = asRecord(raw);
    if (!candidate) continue;
    const view: RunCandidateView = { name: candidateName(candidate) };
    const confidence = numberValue(candidate.confidence);
    if (confidence !== undefined) view.confidence = confidence;
    if (typeof candidate.reasoning === "string" && candidate.reasoning.trim()) {
      view.reasoning = candidate.reasoning.trim().slice(0, 600);
    }
    if (candidate.gps && typeof candidate.gps === "object") view.hasGps = true;
    candidates.push(view);
  }
  const protocols = protocolResultsFrom(obj.results);
  let message: string;
  if (candidates.length > 0) message = "以下是模型当时返回的候选地点，不是标准答案。";
  else if (numberValue(obj.candidateCount) !== undefined)
    message = `模型本次返回了 ${numberValue(obj.candidateCount)} 个候选地点；测试记录只保留数量，不保存地址、坐标或推理内容。`;
  else if (protocols) message = "以下是当时协议检测的回执，不是标准答案。";
  else if (Array.isArray(obj.results)) message = "协议检测没有返回可展示的结果。";
  else if (numberValue(obj.modelCount) !== undefined) message = `模型目录返回 ${numberValue(obj.modelCount)} 个模型。`;
  else if (typeof obj.ok === "boolean") message = obj.ok ? "预检通过。" : "预检未通过。";
  else if (typeof obj.recorded === "boolean") message = obj.recorded ? "服务端已记录本次结果。" : "服务端未记录本次结果。";
  else if (numberValue(obj.attempts) !== undefined) message = `挑战已提交（第 ${numberValue(obj.attempts)} 次）。`;
  else message = "这次响应没有可回看的模型地点。";
  return { ok: true, candidates, message, photoId, ...(protocols ? { protocols } : {}) };
}

export async function loadRunResult(id: string): Promise<RunResultView> {
  const row = findRow(id);
  const photoId = batches.find((batch) => batch.rows.some((item) => item.id === id))?.photoId;
  try {
    const response = await fetch(`/api/test-runs/${encodeURIComponent(id)}`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-Detective": "web" },
    });
    if (response.status === 401) {
      authLost = true;
      emit();
      return { ok: false, candidates: [], message: "登录状态已失效，请重新登录后再查看。" };
    }
    if (response.status === 404) {
      return { ok: false, candidates: [], message: "这条记录的详细返回已过期或已被清除。" };
    }
    if (!response.ok) return { ok: false, candidates: [], message: "暂时无法读取模型返回，请稍后再试。" };
    const data = asRecord(await response.json());
    if (!data) return { ok: false, candidates: [], message: "暂时无法读取模型返回，请稍后再试。" };
    if (data.state !== "succeeded") {
      return {
        ok: false,
        candidates: [],
        message: data.state === "running" ? "这次运行还在进行中。" : "这次运行没有成功的返回结果。",
      };
    }
    if (!row) return { ok: false, candidates: [], message: "这条记录不在当前账号的测试记录里。" };
    return resultViewFrom(data.result, photoId);
  } catch {
    return { ok: false, candidates: [], message: "网络异常，暂时无法读取模型返回。" };
  }
}

// ---------------------------------------------------------------------------
// Presentation helpers (shared by the page and its unit tests)
// ---------------------------------------------------------------------------

export function batchStatus(batch: RunBatch): RunStatus {
  const statuses = batch.rows.map((row) => row.status);
  if (statuses.includes("running")) return "running";
  if (statuses.includes("pending")) return "pending";
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("cancelled")) return "cancelled";
  if (statuses.includes("interrupted")) return "interrupted";
  if (statuses.includes("unsent")) return "unsent";
  return "succeeded";
}

export type BatchStats = {
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  interrupted: number;
  unsent: number;
  pending: number;
  running: number;
  ended: number;
};

export function getBatchStats(batch: RunBatch): BatchStats {
  const stats: BatchStats = {
    total: batch.rows.length,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
    unsent: 0,
    pending: 0,
    running: 0,
    ended: 0,
  };
  for (const row of batch.rows) {
    if (row.status === "pending") stats.pending += 1;
    else if (row.status === "running") stats.running += 1;
    else {
      stats.ended += 1;
      if (row.status === "succeeded") stats.succeeded += 1;
      else if (row.status === "failed") stats.failed += 1;
      else if (row.status === "cancelled") stats.cancelled += 1;
      else if (row.status === "interrupted") stats.interrupted += 1;
      else if (row.status === "unsent") stats.unsent += 1;
    }
  }
  return stats;
}

export function batchProgressText(batch: RunBatch): string {
  const stats = getBatchStats(batch);
  const parts: string[] = [];
  if (stats.running > 0) parts.push(`运行中 ${stats.running}`);
  if (stats.pending > 0) parts.push(`等待发送 ${stats.pending}`);
  if (stats.succeeded > 0) parts.push(`成功 ${stats.succeeded}`);
  if (stats.failed > 0) parts.push(`失败 ${stats.failed}`);
  if (stats.cancelled > 0) parts.push(`已取消 ${stats.cancelled}`);
  if (stats.interrupted > 0) parts.push(`已中断 ${stats.interrupted}`);
  if (stats.unsent > 0) parts.push(`未发送 ${stats.unsent}`);
  const head = `已结束 ${stats.ended}/${stats.total} 项`;
  return parts.length > 0 ? `${head} · ${parts.join(" · ")}` : head;
}
