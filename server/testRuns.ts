import { createHash } from "node:crypto";
import express, {
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { currentUser } from "./accounts.js";
import type { ModelEvidence } from "./catalog.js";
import {
  isThinkingChoice,
  THINKING_EFFORTS,
  type ThinkingChoice,
  type ThinkingSource,
} from "./capabilities.js";
import { TEST_RUN_TTL_MS } from "./timeouts.js";

export { TEST_RUN_TTL_MS };

/**
 * Short-lived, in-process records for requests the client may lose across a
 * page refresh. Nothing here is written to disk, and no result is stored
 * beyond a small whitelisted summary of the reply. That summary never keeps
 * the answer, candidate addresses/GPS/reasoning, or relay URLs and keys.
 */

export const TEST_RUN_HEADER = "X-Test-Run";
export const MAX_TEST_RUNS = 200;
export const MAX_TEST_RUNS_PER_SESSION = 16;
export const MAX_TEST_RUN_RESULT_BYTES = 16 * 1024;
export const MAX_TEST_RUN_ERROR_CHARS = 200;
const SWEEP_INTERVAL_MS = 60_000;
const MAX_RETIRED_TEST_RUNS = MAX_TEST_RUNS * 2;

export type TestRunState = "running" | "succeeded" | "failed" | "cancelled";

export type TestRunView = {
  state: TestRunState;
  started: number;
  finished?: number;
  result?: Record<string, unknown>;
  error?: string;
};

type TestRunKind = "analyze" | "challenge" | "catalog" | "check" | "detect" | "other";

type TestRunRecord = {
  id: string;
  uid: number;
  session: string;
  kind: TestRunKind;
  photoId?: string;
  state: TestRunState;
  started: number;
  finished?: number;
  expires: number;
  controller: AbortController;
  result?: Record<string, unknown>;
  error?: string;
  // Present only while state==="running"; weak so the record never keeps a
  // response/request (and its upload buffer) alive after the work finishes.
  stopResponse?: () => void;
};

const runs = new Map<string, TestRunRecord>();
type RetiredTestRun = {
  uid: number;
  session: string;
  view: TestRunView;
  expires: number;
};
const retired = new Map<string, RetiredTestRun>();
let contexts = new WeakMap<Response, TestRunRecord>();
let sweeper: ReturnType<typeof setInterval> | undefined;

const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return uuidV4.test(value) ? value.toLowerCase() : undefined;
}

// The session is the sha256 of the `detective` cookie token, exactly the
// value accounts.ts stores in sessions.hash. Neither the token nor the hash
// is ever included in a response.
function sessionHash(req: Request): string {
  const token = req.headers.cookie?.match(
    /(?:^|;\s*)detective=([a-f0-9]{64})(?:;|$)/,
  )?.[1];
  return token
    ? createHash("sha256").update(token).digest("hex")
    : "";
}

type Viewer = { id: number };

function viewer(req: Request, res: Response): Viewer | undefined {
  const local = (res.locals as { user?: { id?: unknown } }).user;
  if (local && typeof local.id === "number" && Number.isInteger(local.id))
    return { id: local.id };
  const user = currentUser(req);
  return user ? { id: user.id } : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function clean(text: unknown, max: number): string | undefined {
  return typeof text === "string" ? text.slice(0, max) : undefined;
}

const THINKING_SOURCES: readonly ThinkingSource[] = [
  "declared",
  "unsupported",
  "builtin",
  "default",
];

type ReasoningEvidence = Pick<
  ModelEvidence,
  "reportedEffort" | "reasoningTokens" | "reasoningObserved"
>;

function thinkingChoiceValue(value: unknown): "auto" | ThinkingChoice | undefined {
  return value === "auto" || isThinkingChoice(value) ? value : undefined;
}

function thinkingSourceValue(value: unknown): ThinkingSource | undefined {
  return typeof value === "string" &&
    THINKING_SOURCES.includes(value as ThinkingSource)
    ? (value as ThinkingSource)
    : undefined;
}

export function reasoningEvidence(value: unknown): ReasoningEvidence | undefined {
  if (!isObject(value)) return undefined;
  const out: ReasoningEvidence = {};
  if (
    typeof value.reportedEffort === "string" &&
    (THINKING_EFFORTS as readonly string[]).includes(value.reportedEffort)
  ) {
    out.reportedEffort = value.reportedEffort as ReasoningEvidence["reportedEffort"];
  }
  if (
    typeof value.reasoningTokens === "number" &&
    Number.isSafeInteger(value.reasoningTokens) &&
    value.reasoningTokens >= 0
  ) {
    out.reasoningTokens = value.reasoningTokens;
  }
  if (value.reasoningObserved === true) out.reasoningObserved = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

function copyThinkingReceipt(
  body: Record<string, unknown>,
  out: Record<string, unknown>,
  evidenceSource: unknown,
): void {
  const thinkingChoice = thinkingChoiceValue(body.thinkingChoice);
  if (thinkingChoice !== undefined) out.thinkingChoice = thinkingChoice;
  const thinkingSource = thinkingSourceValue(body.thinkingSource);
  if (thinkingSource !== undefined) out.thinkingSource = thinkingSource;
  if (typeof body.thinkingVerified === "boolean") {
    out.thinkingVerified = body.thinkingVerified;
  }
  const evidence = reasoningEvidence(evidenceSource);
  if (evidence) out.evidence = evidence;
}

/* ---------- bounded, whitelisted result summaries ---------- */

function summarizeAnalyze(body: unknown): Record<string, unknown> {
  if (!isObject(body)) return {};
  const out: Record<string, unknown> = {};
  for (const key of ["provider", "model", "promptVersion", "thinkingSetting"]) {
    const text = clean(body[key], 200);
    if (text !== undefined) out[key] = text;
  }
  for (const key of ["durationMs", "created"]) {
    if (typeof body[key] === "number" && Number.isFinite(body[key]))
      out[key] = body[key];
  }
  if (typeof body.recorded === "boolean") out.recorded = body.recorded;
  // Candidate addresses, GPS and reasoning are guesses about the answer:
  // never copy them into a test-run record. Only the count is kept.
  out.candidateCount = Array.isArray(body.candidates) ? body.candidates.length : 0;
  copyThinkingReceipt(body, out, body.evidence);
  return out;
}

function summarizeChallenge(
  body: unknown,
  photoId: string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { photoId: photoId ?? "" };
  if (!isObject(body)) return out;
  if (typeof body.recorded === "boolean") out.recorded = body.recorded;
  if (typeof body.attempts === "number" && Number.isFinite(body.attempts))
    out.attempts = body.attempts;
  if (typeof body.durationMs === "number" && Number.isFinite(body.durationMs))
    out.durationMs = body.durationMs;
  const thinkingSetting = clean(body.thinkingSetting, 200);
  if (thinkingSetting !== undefined) out.thinkingSetting = thinkingSetting;
  copyThinkingReceipt(body, out, body.evidence);
  return out;
}

function summarizeCheck(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { ok: true };
  if (!isObject(body)) return out;
  const thinkingSetting = clean(body.thinkingSetting, 200);
  if (thinkingSetting !== undefined) out.thinkingSetting = thinkingSetting;
  copyThinkingReceipt(body, out, body);
  return out;
}

// Detection reports are small and fixed-shape: extract only the whitelisted
// fields instead of copying arbitrary (possibly future, sensitive) response
// properties.
function summarizeDetect(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObject(body)) return out;
  if (typeof body.ok === "boolean") out.ok = body.ok;
  if (Array.isArray(body.results)) {
    out.results = body.results.slice(0, 3).flatMap((entry) => {
      if (!isObject(entry)) return [];
      const row: Record<string, unknown> = {};
      if (typeof entry.protocol === "string")
        row.protocol = entry.protocol.slice(0, 20);
      if (typeof entry.ok === "boolean") row.ok = entry.ok;
      if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs))
        row.durationMs = entry.durationMs;
      if (typeof entry.error === "string")
        row.error = entry.error.slice(0, MAX_TEST_RUN_ERROR_CHARS);
      return [row];
    });
  }
  if (body.recommended === null) out.recommended = null;
  else if (typeof body.recommended === "string")
    out.recommended = body.recommended.slice(0, 20);
  return out;
}

function boundResult(result: Record<string, unknown>): Record<string, unknown> {
  try {
    if (Buffer.byteLength(JSON.stringify(result)) <= MAX_TEST_RUN_RESULT_BYTES)
      return result;
  } catch {
    // fall through to the tiny marker
  }
  return { truncated: true };
}

function summaryFor(
  kind: TestRunKind,
  body: unknown,
  photoId: string | undefined,
): Record<string, unknown> {
  switch (kind) {
    case "analyze":
      return boundResult(summarizeAnalyze(body));
    case "challenge":
      return boundResult(summarizeChallenge(body, photoId));
    case "catalog":
      return {
        modelCount:
          isObject(body) && Array.isArray(body.models) ? body.models.length : 0,
      };
    case "check":
      return boundResult(summarizeCheck(body));
    case "detect":
      return boundResult(summarizeDetect(body));
    default:
      return { ok: true };
  }
}

/* ---------- record lifecycle ---------- */

function viewOf(record: TestRunRecord): TestRunView {
  const view: TestRunView = { state: record.state, started: record.started };
  if (record.finished !== undefined) view.finished = record.finished;
  if (record.result !== undefined) view.result = record.result;
  if (record.error !== undefined) view.error = record.error;
  return view;
}

function stopRecord(record: TestRunRecord, now: number): void {
  if (record.state !== "running") return;
  record.state = "cancelled";
  record.finished = now;
  const stop = record.stopResponse;
  record.stopResponse = undefined;
  record.controller.abort();
  // Explicit cancel must also end the still-waiting original POST response:
  // otherwise its 429-slot (receivingAnalysis) would never be released.
  stop?.();
}

function retire(record: TestRunRecord): void {
  retired.set(record.id, {
    uid: record.uid,
    session: record.session,
    view: viewOf(record),
    expires: record.expires,
  });
  while (retired.size > MAX_RETIRED_TEST_RUNS) {
    const oldest = retired.keys().next().value;
    if (oldest === undefined) break;
    retired.delete(oldest);
  }
}

/** Drop every record older than its TTL (also aborting its work). */
export function sweepTestRuns(now: number = Date.now()): void {
  for (const [id, record] of runs) {
    if (record.expires <= now) {
      stopRecord(record, now);
      runs.delete(id);
    }
  }
  for (const [id, record] of retired) {
    if (record.expires <= now) retired.delete(id);
  }
}

function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => sweepTestRuns(), SWEEP_INTERVAL_MS);
  sweeper.unref?.();
}

/** Test helper: forget all records and stop the periodic sweep. */
export function resetTestRunsForTests(): void {
  for (const record of runs.values())
    if (record.state === "running") record.controller.abort();
  runs.clear();
  retired.clear();
  contexts = new WeakMap<Response, TestRunRecord>();
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

function ownedRecord(
  id: string,
  uid: number,
  session: string,
): TestRunRecord | undefined {
  sweepTestRuns();
  const record = runs.get(id);
  if (!record) return undefined;
  if (record.uid !== uid || record.session !== session) return undefined;
  return record;
}

function ownedRetired(
  id: string,
  uid: number,
  session: string,
): RetiredTestRun | undefined {
  const record = retired.get(id);
  if (!record) return undefined;
  return record.uid === uid && record.session === session ? record : undefined;
}

function oldestTerminal(
  filter: (record: TestRunRecord) => boolean,
): TestRunRecord | undefined {
  let oldest: TestRunRecord | undefined;
  for (const record of runs.values()) {
    if (record.state === "running" || !filter(record)) continue;
    if (
      !oldest ||
      (record.finished ?? record.started) < (oldest.finished ?? oldest.started)
    )
      oldest = record;
  }
  return oldest;
}

/**
 * Keep the fixed limits without locking a normal user out for the whole TTL:
 * make room by retiring the oldest terminal record(s) of this login session
 * and then, if needed, the oldest terminal record globally. Only a still-live
 * capacity with no terminal record left returns false (caller gives 429).
 */
function makeRoom(uid: number, session: string): boolean {
  let mine = 0;
  for (const record of runs.values())
    if (record.uid === uid && record.session === session) mine++;
  while (mine >= MAX_TEST_RUNS_PER_SESSION) {
    const victim = oldestTerminal(
      (record) => record.uid === uid && record.session === session,
    );
    if (!victim) return false;
    retire(victim);
    runs.delete(victim.id);
    mine--;
  }
  while (runs.size >= MAX_TEST_RUNS) {
    const victim = oldestTerminal(() => true);
    if (!victim) return false;
    retire(victim);
    runs.delete(victim.id);
  }
  return true;
}

/* ---------- request tracking middleware ---------- */

function kindOf(req: Request): { kind: TestRunKind; photoId?: string } {
  const pathname = (req.originalUrl || req.url || "").split("?")[0];
  const photo = /^\/api\/photos\/([^/]+)\/analyze$/.exec(pathname);
  if (photo) return { kind: "challenge", photoId: decodeURIComponent(photo[1]) };
  if (/\/analyze$/.test(pathname)) return { kind: "analyze" };
  if (pathname.endsWith("/api/models/catalog")) return { kind: "catalog" };
  if (pathname.endsWith("/api/models/check")) return { kind: "check" };
  if (pathname.endsWith("/api/models/detect")) return { kind: "detect" };
  return { kind: "other" };
}

function captureJson(record: TestRunRecord, statusCode: number, body: unknown): void {
  if (record.state !== "running") return;
  record.stopResponse = undefined;
  const now = Date.now();
  if (statusCode < 400) {
    record.state = "succeeded";
    record.finished = now;
    try {
      record.result = summaryFor(record.kind, body, record.photoId);
    } catch {
      record.result = { truncated: true };
    }
  } else {
    record.state = "failed";
    record.finished = now;
    const message =
      isObject(body) && typeof body.error === "string" ? body.error : "";
    record.error = (message || "请求失败。").slice(0, MAX_TEST_RUN_ERROR_CHARS);
  }
}

function failAbortedRequest(record: TestRunRecord): void {
  if (record.state !== "running") return;
  record.state = "failed";
  record.finished = Date.now();
  record.error = "上传或请求体中断，请重试。";
  record.stopResponse = undefined;
  record.controller.abort();
}

/**
 * Optional middleware for the five POST endpoints that accept X-Test-Run.
 * Put it after signedIn and before any handler/rate-limit work.
 * Without the header it does nothing and the endpoint behaves as before.
 */
export const trackTestRun: RequestHandler = (
  req: Request,
  res: Response,
  next,
) => {
  const raw = req.get(TEST_RUN_HEADER);
  if (raw === undefined) {
    next();
    return;
  }
  const id = normalizeId(raw);
  if (!id) {
    res.status(400).json({ error: "测试任务编号无效。" });
    return;
  }
  const user = viewer(req, res);
  const session = sessionHash(req);
  if (!user || !session) {
    res.status(401).json({ error: "请先登录账号。" });
    return;
  }

  sweepTestRuns();
  const existing = runs.get(id);
  if (existing) {
    if (existing.uid === user.id && existing.session === session) {
      res.status(409).json({
        error: "该测试编号已有记录，请查询该记录。",
        state: existing.state,
      });
    } else {
      res.status(404).json({ error: "测试记录不存在。" });
    }
    return;
  }
  const existingRetired = retired.get(id);
  if (existingRetired) {
    if (existingRetired.uid === user.id && existingRetired.session === session) {
      res.status(409).json({
        error: "该测试编号已有记录，请查询该记录。",
        state: existingRetired.view.state,
      });
    } else {
      res.status(404).json({ error: "测试记录不存在。" });
    }
    return;
  }

  if (!makeRoom(user.id, session)) {
    res.status(429).json({ error: "测试记录过多，请清理旧记录后再试。" });
    return;
  }

  const started = Date.now();
  const { kind, photoId } = kindOf(req);
  const record: TestRunRecord = {
    id,
    uid: user.id,
    session,
    kind,
    photoId,
    state: "running",
    started,
    expires: started + TEST_RUN_TTL_MS,
    controller: new AbortController(),
  };
  runs.set(id, record);
  contexts.set(res, record);
  ensureSweeper();

  const weakResponse = new WeakRef(res);
  record.stopResponse = () => {
    const response = weakResponse.deref();
    if (!response || response.writableEnded || response.destroyed) return;
    try {
      if (response.headersSent) response.end();
      else response.status(499).json({ error: "测试任务已取消。" });
    } catch {
      try {
        response.destroy();
      } catch {
        // The connection is already gone.
      }
    }
  };

  // A multipart upload that is cut before it is fully received never reaches
  // an error response. Give the record a definite terminal state instead of
  // leaving it "running" until its TTL expires.
  const onRequestAborted = () => failAbortedRequest(record);
  req.once("aborted", onRequestAborted);
  req.once("close", () => {
    if (!req.complete) onRequestAborted();
  });

  const originalJson = res.json.bind(res);
  res.json = ((body?: unknown) => {
    try {
      captureJson(record, res.statusCode, body);
    } catch {
      // Recording must never change the real response.
    }
    if (res.writableEnded || res.destroyed) return res;
    return originalJson(body);
  }) as typeof res.json;

  next();
};

/**
 * Controller for one request's upstream work. Tracked requests keep running
 * after the browser leaves (the record owns the controller and only an
 * explicit cancel/DELETE aborts it). Untracked requests keep the old rule:
 * the connection closing aborts the work immediately.
 */
export function runController(res: Response): AbortController {
  const tracked = contexts.get(res);
  if (tracked) return tracked.controller;
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  return controller;
}

/** True when this response belongs to an X-Test-Run tracked request. */
export function isTrackedTestRun(res: Response): boolean {
  return contexts.has(res);
}

/* ---------- HTTP routes: GET / cancel / DELETE ---------- */

function auth(req: Request, res: Response): { id: number; session: string } | undefined {
  const user = viewer(req, res);
  const session = sessionHash(req);
  if (!user || !session) {
    res.status(401).json({ error: "请先登录账号。" });
    return undefined;
  }
  return { id: user.id, session };
}

export const testRuns = express.Router();

testRuns.get("/test-runs/:id", (req, res) => {
  const id = normalizeId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "测试任务编号无效。" });
    return;
  }
  const who = auth(req, res);
  if (!who) return;
  const record = ownedRecord(id, who.id, who.session);
  if (!record) {
    const retiredRecord = ownedRetired(id, who.id, who.session);
    if (retiredRecord) {
      res.json(retiredRecord.view);
      return;
    }
    res.status(404).json({ error: "测试记录不存在。" });
    return;
  }
  res.json(viewOf(record));
});

testRuns.post("/test-runs/:id/cancel", (req, res) => {
  const id = normalizeId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "测试任务编号无效。" });
    return;
  }
  const who = auth(req, res);
  if (!who) return;
  const record = ownedRecord(id, who.id, who.session);
  if (!record) {
    const retiredRecord = ownedRetired(id, who.id, who.session);
    if (retiredRecord) {
      res.json(retiredRecord.view);
      return;
    }
    res.status(404).json({ error: "测试记录不存在。" });
    return;
  }
  if (record.state === "running") stopRecord(record, Date.now());
  res.json(viewOf(record));
});

testRuns.delete("/test-runs/:id", (req, res) => {
  const id = normalizeId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "测试任务编号无效。" });
    return;
  }
  const who = auth(req, res);
  if (!who) return;
  const record = ownedRecord(id, who.id, who.session);
  if (record) {
    if (record.state === "running") stopRecord(record, Date.now());
    runs.delete(id);
  } else if (ownedRetired(id, who.id, who.session)) {
    // An evicted (retired) record belongs to the same login session as the
    // active one: only that session may clear it. Wrong-owner DELETEs stay
    // an indistinguishable, idempotent success without touching the entry.
    retired.delete(id);
  }
  // Idempotent: a repeated or unknown id is the same successful clear.
  res.json({ ok: true });
});
