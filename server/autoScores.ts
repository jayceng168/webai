import { db } from "./community.js";
import { getPhotoAnswer, type ServerAnswer } from "./answers.js";
import { rankCandidates, type Candidate } from "./scoring.js";
import {
  photoStatistics,
  rankingModelKey,
  type Identity,
  type Sample,
  type ScoredAttempt,
} from "./metrics.js";
import { relayModelLabel } from "./relayIdentity.js";

/**
 * Server-side automatic photo scores.
 *
 * An attempt counts only when it was actually saved for a visible photo and
 * the photo has a server-sealed answer to score against (answers.ts). Truth
 * and per-user values never leave this module: callers receive only the
 * photo-level aggregates below.
 */
export type AutoScore = Extract<Sample, { kind: "accuracy" }> & {
  best: number;
  attempts: number;
  people: number;
  timedValue: number | null;
  medianMs: number | null;
  timedAttempts: number;
  timedPeople: number;
};

export type AutoRun = {
  provider: Identity["provider"];
  model: string;
  attempt: number;
  score: number;
  best: number;
  durationMs: number | null;
  thinkingSetting: string;
  thinkingChoice: "auto" | "highest" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
};

type AttemptRow = {
  id: number;
  photo: string;
  uid: number;
  provider: Identity["provider"];
  model: string;
  attempt: number;
  candidates: string;
  created: number;
  durationMs: number | null;
  thinkingSetting: string;
  thinkingChoice: AutoRun["thinkingChoice"];
};

type ScoredRow = AttemptRow & { score: number; best: number };

function attemptRows(photoId: string): AttemptRow[] {
  return db
    .prepare(
      `SELECT r.id,r.photo,r.uid,r.provider,r.model,r.attempt,r.candidates,r.created,r.duration_ms AS durationMs,r.thinking_setting AS thinkingSetting,r.thinking_choice AS thinkingChoice
       FROM model_attempts r WHERE r.photo=? ORDER BY r.created,r.id,r.attempt`,
    )
    .all(photoId) as AttemptRow[];
}

function scoreRows(rows: AttemptRow[], answer: ServerAnswer): ScoredRow[] {
  const scored: ScoredRow[] = [];
  for (const row of rows) {
    let candidates: Candidate[];
    try {
      const parsed: unknown = JSON.parse(row.candidates);
      if (!Array.isArray(parsed) || !parsed.length) continue;
      candidates = parsed as Candidate[];
    } catch {
      continue;
    }
    let ranked: ReturnType<typeof rankCandidates>;
    try {
      ranked = rankCandidates(candidates, answer.parts, answer.gps);
    } catch {
      continue;
    }
    // The model's first answer is its primary prediction. rankCandidates
    // preserves the original array position in `index` after sorting.
    const primary = ranked.find((item) => item.index === 0);
    if (!primary) continue;
    scored.push({ ...row, score: primary.score, best: ranked[0].score });
  }
  return scored;
}

export type RankingAutoScore = AutoScore & { sourceModels: string[] };

function aggregate(
  photoId: string,
  scored: ScoredRow[],
  canonical = false,
): RankingAutoScore[] {
  const grouped = new Map<
    string,
    {
      provider: Identity["provider"];
      model: string;
      sourceModels: Set<string>;
      created: number;
      rows: ScoredAttempt[];
    }
  >();
  for (const row of scored) {
    const key = canonical
      ? rankingModelKey(row)
      : row.provider + "\u0000" + row.model;
    const batch = grouped.get(key) ?? {
      provider: row.provider,
      model: canonical && row.provider === "compatible" ? relayModelLabel(row.model) : row.model,
      sourceModels: new Set<string>(),
      created: row.created,
      rows: [] as ScoredAttempt[],
    };
    batch.sourceModels.add(row.model);
    // One group per participating account: repeats of that account and
    // model are averaged first, then each account has equal weight.
    batch.rows.push({
      group: row.uid,
      score: row.score,
      best: row.best,
      durationMs: row.durationMs,
    });
    batch.created = Math.max(batch.created, row.created);
    grouped.set(key, batch);
  }
  return Array.from(grouped.values(), ({ rows, sourceModels, ...model }) => ({
    kind: "accuracy" as const,
    photo: photoId,
    ...model,
    sourceModels: [...sourceModels].sort(),
    ...photoStatistics(rows),
  })).sort(
    (left, right) =>
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model),
  );
}

function stripSources(rows: RankingAutoScore[]): AutoScore[] {
  return rows.map(({ sourceModels: _sources, ...rest }) => rest);
}

/** Whole-photo per-model aggregates over every saved attempt (all accounts). */
export function photoAutoScores(photoId: string): AutoScore[] {
  const answer = getPhotoAnswer(photoId);
  if (!answer) return [];
  return stripSources(aggregate(photoId, scoreRows(attemptRows(photoId), answer)));
}

/** Whole-photo aggregates merged by canonical ranking model identity (attempt-level equal weight). */
export function rankingPhotoAutoScores(photoId: string): RankingAutoScore[] {
  const answer = getPhotoAnswer(photoId);
  if (!answer) return [];
  return aggregate(photoId, scoreRows(attemptRows(photoId), answer), true);
}

/** Per-model aggregates for one account only (never another account's data). */
export function userAutoScores(photoId: string, uid: number): AutoScore[] {
  const answer = getPhotoAnswer(photoId);
  if (!answer) return [];
  return stripSources(
    aggregate(
      photoId,
      scoreRows(
        attemptRows(photoId).filter((row) => row.uid === uid),
        answer,
      ),
    ),
  );
}

/** The signed-in requester's own attempt-level scores for a photo. */
export function photoRuns(photoId: string, uid: number): AutoRun[] {
  const answer = getPhotoAnswer(photoId);
  if (!answer) return [];
  return scoreRows(
    attemptRows(photoId).filter((row) => row.uid === uid),
    answer,
  ).map((row) => ({
    provider: row.provider,
    model: row.model,
    attempt: row.attempt,
    score: row.score,
    best: row.best,
    durationMs: row.durationMs,
    thinkingSetting: row.thinkingSetting,
    thinkingChoice: row.thinkingChoice,
  }));
}

// Public statistics read every visible photo with an answer. SQLite bumps
// total_changes for writes on this connection and data_version for another
// connection, so a new attempt, a hidden photo or a migrated answer is seen
// on the next read without a TTL window.
const changeCounter = db.prepare("SELECT total_changes()").pluck();
let scoreCache: { version: string; value: AutoScore[] } | undefined;
let rankingScoreCache: { version: string; value: RankingAutoScore[] } | undefined;

function databaseVersion(): string {
  const local = changeCounter.get() as number;
  const external = db.pragma("data_version", { simple: true }) as number;
  return local + ":" + external;
}

/** All automatic scores of visible photos, one per photo and model. */
export function allAutoScores(): AutoScore[] {
  if (scoreCache?.version === databaseVersion()) return scoreCache.value;
  const photos = db
    .prepare(
      `SELECT p.id FROM photos p JOIN photo_answers a ON a.photo=p.id
       WHERE p.visible=1 ORDER BY p.created,p.id`,
    )
    .all() as Array<{ id: string }>;
  const value: AutoScore[] = [];
  for (const photo of photos) value.push(...photoAutoScores(photo.id));
  // Read the version after decrypting: a first read may lazily provision an
  // account key (answer_keys insert) and bump total_changes.
  scoreCache = { version: databaseVersion(), value };
  return value;
}

/** All automatic scores of visible photos merged by canonical ranking model identity. */
export function allRankingAutoScores(): RankingAutoScore[] {
  if (rankingScoreCache?.version === databaseVersion()) return rankingScoreCache.value;
  const photos = db
    .prepare(
      `SELECT p.id FROM photos p JOIN photo_answers a ON a.photo=p.id
       WHERE p.visible=1 ORDER BY p.created,p.id`,
    )
    .all() as Array<{ id: string }>;
  const value: RankingAutoScore[] = [];
  for (const photo of photos) value.push(...rankingPhotoAutoScores(photo.id));
  rankingScoreCache = { version: databaseVersion(), value };
  return value;
}
