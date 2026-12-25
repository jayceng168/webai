import type { Provider, ModelEvidence } from "../server/catalog";
import type { ThinkingChoice } from "../server/capabilities";
import { roundScore } from "../server/metrics.js";
import { sanitizeAnalysisDiagnostic, type AnalysisDiagnostic } from "./analysis";
export type Member = { id: number; name: string; admin: number };
export type Picture = {
  id: string;
  orientation?: number;
  title: string;
  visible: number;
  created: number;
  mine: number;
  author: string;
  stars: number;
  starred: number;
  runs: number;
  played: number;
  reports?: string;
};
import type { Candidate, Coordinates, LocationPart } from "./scoring";
export type Score = {
  provider: Provider;
  model: string;
  candidates: Candidate[];
  created: number;
  vote: 1 | -1 | null;
  ownRun: number;
  attempt: number;
  group?: number;
  recorded?: boolean;
  durationMs?: number | null;
  thinkingSetting?: string;
  thinkingChoice?: "auto" | ThinkingChoice;
  thinkingSource?: "declared" | "unsupported" | "builtin" | "default";
  thinkingRequest?: ThinkingChoice;
  thinkingVerified?: boolean;
  resolvedThinkingSetting?: string;
  evidence?: ModelEvidence;
  promptVersion?: string;
  score?: number;
  best?: number;
};
/** Owner-only private answer returned by GET /api/photos/:id. */
export type PhotoAnswer = { parts: LocationPart[]; gps?: Coordinates };
/** Server-side automatic accuracy summary for one model. */
export type AutoScore = {
  kind: "accuracy";
  photo: string;
  provider: Provider;
  model: string;
  value: number;
  best: number;
  attempts: number;
  people: number;
  timedValue: number | null;
  medianMs: number | null;
  timedAttempts: number;
  timedPeople: number;
  created: number;
};
/** One scored own attempt, keyed to a detail row by provider/model/attempt. */
export type RunScore = {
  provider: Provider;
  model: string;
  attempt: number;
  score: number;
  best: number;
  durationMs: number | null;
  thinkingSetting?: string;
  thinkingChoice: "auto" | ThinkingChoice;
};
/** GET /api/photos/:id/scores; photoScores is present for the owner only. */
export type PhotoScores = {
  myScores: AutoScore[];
  myRuns: RunScore[];
  photoScores?: AutoScore[];
};
export const date = (stamp: number) =>
  new Date(stamp).toLocaleDateString("zh-CN");
const chinaDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});
const chinaTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
export const activityDate = (stamp:number) => chinaDate.format(stamp);
export const completionTime = (stamp:number) => `${activityDate(stamp)} ${chinaTime.format(stamp)}`;
export const percentage = (score: number) => roundScore(score) + "%";
export function durationText(ms?: number | null) {
  if (!ms || !Number.isFinite(ms) || ms < 0) return "未计时";
  const rounded = Math.round(ms);
  return rounded < 1000 ? `${rounded} 毫秒` : `${rounded / 1000} 秒`;
}
export type StorageInfo = {
  usedBytes: number;
  limitBytes: number;
  remainingBytes: number;
  full: boolean;
};
export class ApiError extends Error {
  readonly diagnostic?: AnalysisDiagnostic;
  constructor(text: string, diagnostic?: AnalysisDiagnostic) {
    super(text);
    this.name = "ApiError";
    this.diagnostic = diagnostic;
  }
}
export function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const i = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${Number((bytes / 1024 ** i).toFixed(2))} ${["B", "KiB", "MiB", "GiB"][i]}`;
}
export class StorageFullError extends Error {
  constructor(
    text: string,
    readonly storage?: StorageInfo,
  ) {
    super(text);
  }
}
export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch("/api/" + path, {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    ...options,
    headers: { "X-Detective": "web", ...options.headers },
  });
  const data = await response
    .json()
    .catch(() => ({ error: "服务暂时不可用。" }));
  if (
    response.status === 507 &&
    data.code === "PHOTO_STORAGE_FULL"
  )
    throw new StorageFullError(data.error, data.storage);
  if (!response.ok || data.error) {
    const text = typeof data.error === "string" ? data.error : "操作失败，请重试。";
    throw new ApiError(text, sanitizeAnalysisDiagnostic(data.diagnostic));
  }
  return data;
}
export function post<T>(
  path: string,
  body: object = {},
  headers: Record<string, string> = {},
) {
  return api<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
export const message = (err: unknown) =>
  err instanceof Error ? err.message : "操作失败，请稍后重试。";
