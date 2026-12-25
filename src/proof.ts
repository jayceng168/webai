import { rankCandidates, type Candidate } from "./scoring.js";
import { photoStatistics, modelKey, roundScore, type Identity, type Sample, type ScoredAttempt } from "../server/metrics.js";
import { decryptAnswer, type LocationVault, type PrivateAnswer } from "./vault.js";

// Automatic per-model score rows from GET /api/rankings/private. They share
// the accuracy Sample shape that server/metrics.summarize() consumes.
export type AutoScore = Extract<Sample, { kind: "accuracy" }> & {
  best: number;
  attempts: number;
  people: number;
  timedValue: number | null;
  medianMs: number | null;
  timedAttempts: number;
  timedPeople: number;
};
// Older name kept as an alias for callers that still import LocalScore.
export type LocalScore = AutoScore;

// One owner photo row from GET /api/rankings/private. Only the owner receives
// this view: it includes private photos and their automatic scores.
export type OwnerPhoto = {
  id: string;
  title: string;
  created: number;
  visible: boolean;
  hasAnswer: boolean;
  scores: AutoScore[];
};

export type ScoredResult = Identity & {
  group?: number;
  candidates: Candidate[];
  created: number;
  durationMs?: number | null;
};

// Compatibility shapes for the old local-check helpers (still used by tests).
export type PrivatePhoto = {
  id: string;
  title: string;
  created: number;
  visible: boolean;
  shared: boolean;
  singleAccuracy?: boolean;
  sharedSpeed?: boolean;
  sharedSpeedGlobal?: boolean;
  smallAccuracy?: boolean;
  smallSpeed?: boolean;
  smallSpeedGlobal?: boolean;
  ownTiming?: boolean;
  hasOwnTiming?: boolean;
  outdated: boolean;
  revision: string;
  vault: LocationVault;
  results: ScoredResult[];
};
export type LocalPhoto = Omit<PrivatePhoto, "vault" | "results"> & {
  scores?: LocalScore[];
};

// Only keep numerical results after decryption. Address text never enters a view model or request.
export async function evaluatePhoto(
  photo: PrivatePhoto,
  key: string,
): Promise<LocalScore[]> {
  return scorePhoto(photo, await decryptAnswer(photo.vault, key));
}

// Fallback scoring for a locally decrypted answer (legacy detail view only;
// rankings now use the server-computed automatic scores).
export function scorePhoto(
  photo: { id: string; results: ScoredResult[] },
  { parts, gps }: PrivateAnswer,
): LocalScore[] {
  const grouped = new Map<string, Identity & { created: number; rows: ScoredAttempt[] }>();
  for (const [index, result] of photo.results.entries()) {
    const id = modelKey(result);
    const batch = grouped.get(id) ?? {
      provider: result.provider,
      model: result.model,
      rows: [] as ScoredAttempt[],
      created: result.created,
    };
    const ranked = rankCandidates(result.candidates, parts, gps);
    const primary = ranked.find((item) => item.index === 0);
    if (!primary) throw Error("挑战记录不完整，请刷新重试。");
    // Pre-repeat responses had no grouping field and one row per account.
    batch.rows.push({ group: result.group ?? -(index + 1), score: primary.score, best: ranked[0].score, durationMs: result.durationMs });
    batch.created = Math.max(batch.created, result.created);
    grouped.set(id, batch);
  }
  return Array.from(grouped.values(), ({ rows, ...model }) => ({
    kind: "accuracy", photo: photo.id, ...model, ...photoStatistics(rows),
  }));
}

export function scoreSnapshot(photo: LocalPhoto) {
  if (!photo.scores?.length) throw Error("请先在本机解锁答案。");
  if (!photo.visible) throw Error("私密照片仅支持本机评分。");
  return {
    share: true,
    revision: photo.revision,
    scores: photo.scores.map(({ provider, model, value, best, medianMs: time, timedValue, timedAttempts }) => ({
      provider,
      model,
      score: roundScore(value),
      best: roundScore(best),
      ...(timedAttempts ? {
        medianMs: time,
        timedScore: timedValue === null || timedValue === undefined ? null : roundScore(timedValue),
        timedAttempts,
      } : { medianMs: null, timedScore: null, timedAttempts: 0 }),
    })),
  };
}
