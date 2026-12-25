import { Router, type Request, type Response } from "express";
import { db, type User } from "./community.js";
import { currentUser, signedIn } from "./accounts.js";
import { providers, validModelName } from "./catalog.js";
import {
  compareModels,
  day,
  metrics,
  rankingBaseModel,
  rankingModelKey,
  rankModels,
  requiresPhotos,
  summarize,
  type Identity,
  type Metric,
  type Sample,
} from "./metrics.js";
import {
  allRankingAutoScores,
  photoAutoScores,
  photoRuns,
  rankingPhotoAutoScores,
  userAutoScores,
} from "./autoScores.js";
import { relayModelLabel } from "./relayIdentity.js";
import { hasPhotoAnswer } from "./answers.js";

export const rankings = Router();
function isIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    Object.keys(row).sort().join(",") === "model,provider" &&
    typeof row.provider === "string" &&
    Object.hasOwn(providers, row.provider) &&
    typeof row.model === "string" &&
    validModelName.test(row.model)
  );
}
type RankingFilter = { photo: string; after: number; uid: number | null };
type SourceMap = Map<string, Set<string>>;
type RawSampleResult = { samples: Sample[]; sources: SourceMap };

function recordSources(sources: SourceMap, key: string, rawModels: readonly string[]) {
  let set = sources.get(key);
  if (!set) {
    set = new Set<string>();
    sources.set(key, set);
  }
  for (const name of rawModels) set.add(name);
}

function displayModelFor(provider: Identity["provider"], rawModel: string, sourceSet?: Set<string>) {
  if (sourceSet && sourceSet.size > 1) {
    const first = [...sourceSet].sort()[0];
    return rankingBaseModel(provider, first);
  }
  const only = sourceSet?.values().next().value ?? rawModel;
  return provider === "compatible" ? relayModelLabel(only) : only;
}

function canonicalizeSamples(samples: Sample[], sources: SourceMap): Sample[] {
  return samples.map((row) => ({
    ...row,
    model: displayModelFor(row.provider, row.model, sources.get(rankingModelKey(row))),
  }));
}

function mergeMetadata(provider: Identity["provider"], sourceSet?: Set<string>) {
  if (!sourceSet || sourceSet.size <= 1) return {};
  return {
    mergedCount: sourceSet.size,
    // Never return raw relayv1 IDs or relay URL hashes for compatible relays.
    ...(provider !== "compatible" ? { variants: [...sourceSet].sort() } : {}),
  };
}

function queryRawSamples(filter: RankingFilter, metric: Metric, sources: SourceMap = new Map()): RawSampleResult {
  const samples: Sample[] = [];
  const byPhoto = !!filter.photo;
  // Public statistics expose the activity day (China time), not a person's
  // precise completion time. Apply the exact period cutoff before truncating.
  const activityDay = (stamp: number) =>
    Math.floor((stamp + day / 3) / day) * day - day / 3;
  if (requiresPhotos(metric) && filter.uid === null) {
    // Automatic server-side scores: exactly one accuracy row per visible
    // photo and canonical model. Attempts from merged channels/relays were
    // already averaged per account before photo-level equal weighting.
    for (const row of allRankingAutoScores()) {
      if (byPhoto && row.photo !== filter.photo) continue;
      if (row.created < filter.after) continue;
      const { sourceModels, ...sample } = row;
      recordSources(sources, rankingModelKey(sample), sourceModels);
      samples.push(sample);
    }
  }
  if (metric === "participation") {
    const grouped = new Map<
      string,
      {
        photo: string;
        provider: Identity["provider"];
        model: string;
        person: number;
        created: number;
        confidenceSum: number;
        attemptCount: number;
      }
    >();
    for (const row of db
      .prepare(
        `SELECT r.photo,r.provider,r.model,r.uid AS person,r.created,
           (coalesce(json_extract(r.candidates,'$[0].confidence'),0)
             + total(json_extract(x.candidates,'$[0].confidence'))) AS confidenceSum,
           (1 + count(x.attempt)) AS attemptCount
         FROM results r JOIN photos p ON p.id=r.photo LEFT JOIN result_repeats x ON x.result=r.id
         WHERE p.visible=1 AND r.created>=@after ${byPhoto ? "AND r.photo=@photo" : ""}
           ${filter.uid !== null ? "AND r.uid=@uid" : ""}
         GROUP BY r.id`,
      )
      .iterate(filter) as Iterable<{
      photo: string;
      provider: Identity["provider"];
      model: string;
      person: number;
      created: number;
      confidenceSum: number;
      attemptCount: number;
    }>) {
      const key = rankingModelKey(row);
      recordSources(sources, key, [row.model]);
      const groupKey = `${row.photo}\u0000${key}\u0000${row.person}`;
      const existing = grouped.get(groupKey);
      if (existing) {
        existing.created = Math.max(existing.created, row.created);
        existing.confidenceSum += row.confidenceSum;
        existing.attemptCount += row.attemptCount;
      } else {
        grouped.set(groupKey, {
          photo: row.photo,
          provider: row.provider,
          model: row.model,
          person: row.person,
          created: row.created,
          confidenceSum: row.confidenceSum,
          attemptCount: row.attemptCount,
        });
      }
    }
    for (const entry of grouped.values()) {
      samples.push({
        kind: "participation",
        photo: entry.photo,
        provider: entry.provider,
        model: entry.model,
        person: entry.person,
        created: entry.created,
        confidence: entry.attemptCount > 0 ? entry.confidenceSum / entry.attemptCount : 0,
      });
    }
  }
  if (metric === "recommendation") {
    for (const row of db
      .prepare(
        `SELECT 'recommendation' AS kind,v.photo,v.provider,v.model,v.uid AS person,v.vote,v.created
         FROM model_votes v JOIN photos p ON p.id=v.photo
         JOIN results r ON r.photo=v.photo AND r.uid=v.uid AND r.provider=v.provider AND r.model=v.model
         WHERE p.visible=1 AND v.uid<>p.owner AND v.created>=@after
           ${byPhoto ? "AND v.photo=@photo" : ""} ${filter.uid !== null ? "AND v.uid=@uid" : ""}`,
      )
      .iterate(filter) as Iterable<Sample>) {
      recordSources(sources, rankingModelKey(row), [row.model]);
      samples.push(row);
    }
  }
  for (const row of samples) row.created = activityDay(row.created);
  return { samples, sources };
}

function querySamples(filter: RankingFilter, metric: Metric): RawSampleResult {
  const result = queryRawSamples(filter, metric);
  return {
    samples: canonicalizeSamples(result.samples, result.sources),
    sources: result.sources,
  };
}

function computeSummary(filter: RankingFilter) {
  const sources: SourceMap = new Map();
  const rawByMetric = metrics.map((metric) => ({
    metric,
    samples: queryRawSamples(filter, metric, sources).samples,
  }));
  const models = new Map<string, ReturnType<typeof summarize>[number]>();
  for (const { metric, samples } of rawByMetric) {
    for (const row of summarize(canonicalizeSamples(samples, sources))) {
      const key = rankingModelKey(row);
      const existing = models.get(key);
      if (existing) existing[metric] = row[metric];
      else models.set(key, { ...row, ...mergeMetadata(row.provider, sources.get(key)) });
    }
  }
  return [...models.values()];
}
// Reuse only the anonymous, unfiltered, all-time summary. SQLite increments
// total_changes for this connection and data_version for other connections.
// A withdrawal therefore takes effect on the next read, without a TTL window.
const changeCounter = db.prepare("SELECT total_changes()").pluck();
let publicSummary: { local: number; external: number; models: ReturnType<typeof computeSummary> } | undefined;
const summarizeMetrics = db.transaction((filter: RankingFilter) => {
  if (filter.photo || filter.uid !== null || filter.after !== 0) return computeSummary(filter);
  const local = changeCounter.get() as number;
  const external = db.pragma("data_version", { simple: true }) as number;
  if (publicSummary?.local === local && publicSummary.external === external) return publicSummary.models;
  const models = computeSummary(filter);
  publicSummary = { local, external, models };
  return models;
});
function scope(req: Request) {
  const { scope = "all", period = "all", photo = "" } = req.query;
  if (
    (scope !== "all" && scope !== "mine") ||
    (period !== "all" && period !== "7" && period !== "30") ||
    typeof photo !== "string"
  )
    return { error: "排行条件无效。", status: 400 } as const;
  const user = scope === "mine" ? currentUser(req) : undefined;
  if (scope === "mine" && !user)
    return { error: "请先登录账号。", status: 401 } as const;
  if (
    photo &&
    !db.prepare("SELECT 1 FROM photos WHERE id=? AND visible=1").get(photo)
  )
    return { error: "照片不可用。", status: 404 } as const;
  return {
    filter: {
      photo,
      after: period === "all" ? 0 : Date.now() - Number(period) * day,
      uid: user?.id ?? null,
    },
  } as const;
}
rankings.get("/rankings/private", signedIn, (req, res) => {
  const user: User = res.locals.user;
  const page = Math.max(
    0,
    Math.min(100_000, Math.trunc(Number(req.query.page)) || 0),
  );
  const photos = db
    .prepare(
      `SELECT id,title,created,visible FROM photos
       WHERE owner=? AND EXISTS(SELECT 1 FROM results WHERE photo=photos.id)
       ORDER BY created DESC,id DESC LIMIT 21 OFFSET ?`,
    )
    .all(user.id, page * 20) as Array<{
    id: string;
    title: string;
    created: number;
    visible: number;
  }>;
  // Only the owner sees this list. Scores are photo-level aggregates merged
  // by canonical ranking model identity, and never include another account's
  // identifier or individual attempt.
  const entries = photos.slice(0, 20).map((photo) => ({
    photo,
    rows: rankingPhotoAutoScores(photo.id),
  }));
  const sources: SourceMap = new Map();
  for (const entry of entries) {
    for (const row of entry.rows) recordSources(sources, rankingModelKey(row), row.sourceModels);
  }
  res.json({
    more: photos.length > 20,
    photos: entries.map(({ photo, rows }) => ({
      id: photo.id,
      title: photo.title,
      created: photo.created,
      visible: !!photo.visible,
      hasAnswer: hasPhotoAnswer(photo.id),
      scores: rows.map(({ sourceModels: _sources, ...row }) => {
        const key = rankingModelKey(row);
        const sourceSet = sources.get(key);
        return {
          ...row,
          model: displayModelFor(row.provider, row.model, sourceSet),
          ...mergeMetadata(row.provider, sourceSet),
        };
      }),
    })),
  });
});
rankings.get("/photos/:id/scores", signedIn, (req, res) => {
  const user: User = res.locals.user;
  const id = String(req.params.id);
  const photo = db
    .prepare(
      "SELECT owner FROM photos WHERE id=? AND (visible=1 OR owner=? OR ?=1)",
    )
    .get(id, user.id, user.admin) as { owner: number } | undefined;
  if (!photo) {
    res.status(404).json({ error: "照片已删除或仅上传者可见。" });
    return;
  }
  const owner = Number(photo.owner) === user.id;
  res.json({
    myScores: userAutoScores(id, user.id),
    myRuns: photoRuns(id, user.id),
    ...(owner ? { photoScores: photoAutoScores(id) } : {}),
  });
});
rankings.get("/rankings", (req, res) => {
  const parsed = scope(req);
  if (!parsed.filter) {
    res.status(parsed.status).json({ error: parsed.error });
    return;
  }
  const metric =
    typeof req.query.metric === "string" ? req.query.metric : "recommendation";
  if (!metrics.includes(metric as Metric)) {
    res.status(400).json({ error: "未知的排行榜。" });
    return;
  }
  if (req.query.view === "summary") {
    res.json({ models: summarizeMetrics(parsed.filter) });
    return;
  }
  const { samples, sources } = querySamples(parsed.filter, metric as Metric);
  const items = rankModels(summarize(samples), metric as Metric).map(
    ({ provider, model, rank, stats }) => ({
      provider,
      model,
      rank,
      ...mergeMetadata(provider, sources.get(rankingModelKey({ provider, model }))),
      ...stats,
      ...(metric === "participation"
        ? { runs: stats.count }
        : metric === "recommendation"
          ? { votes: stats.count }
          : {}),
    }),
  );
  res.json({ items });
});
rankings.get("/models/:provider/:model", (req, res) => {
  const parsed = scope(req);
  if (!parsed.filter) {
    res.status(parsed.status).json({ error: parsed.error });
    return;
  }
  if (!Object.hasOwn(providers, req.params.provider)) {
    res.status(404).json({ error: "该模型暂无可展示的统计。" });
    return;
  }
  const summaries = summarizeMetrics(parsed.filter);
  const targetKey = rankingModelKey({
    provider: req.params.provider as Identity["provider"],
    model: req.params.model,
  });
  const result = summaries.find((row) => rankingModelKey(row) === targetKey);
  if (!result) {
    res.status(404).json({ error: "该模型暂无可展示的统计。" });
    return;
  }
  const ranks = Object.fromEntries(
    metrics.map((metric) => [
      metric,
      rankModels(summaries, metric).find(
        (row) => rankingModelKey(row) === rankingModelKey(result),
      )?.rank ?? null,
    ]),
  );
  res.json({ ...result, rank: ranks.accuracy, ranks });
});
rankings.route("/rankings/compare").get(compare).post(compare);
function compare(req: Request, res: Response) {
  const parsed = scope(req);
  if (!parsed.filter) {
    res.status(parsed.status).json({ error: parsed.error });
    return;
  }
  const post = req.method === "POST";
  const metric = post ? req.body?.metric : req.query.metric;
  let selected: unknown;
  if (post) {
    if (
      Object.keys(req.body ?? {})
        .sort()
        .join(",") === "metric,models"
    )
      selected = req.body.models;
  } else if (typeof req.query.models === "string") {
    try {
      selected = JSON.parse(req.query.models);
    } catch {
      /* Report invalid selection below. */
    }
  }
  if (
    !metrics.includes(metric) ||
    !Array.isArray(selected) ||
    selected.length < 2 ||
    selected.length > 4 ||
    !selected.every(isIdentity) ||
    new Set(selected.map(rankingModelKey)).size !== selected.length
  ) {
    res.status(400).json({ error: "请选择 2 至 4 个不同模型及排行榜类型。" });
    return;
  }
  const { samples, sources } = querySamples(parsed.filter, metric as Metric);
  const canonicalSelected = selected.map((item) => ({
    provider: item.provider,
    model: displayModelFor(item.provider, item.model, sources.get(rankingModelKey(item))),
  }));
  const comparison = compareModels(samples, canonicalSelected, metric as Metric);
  res.json({
    ...comparison,
    items: comparison.items.map((item) => ({
      ...item,
      ...mergeMetadata(item.provider, sources.get(rankingModelKey(item))),
    })),
  });
}
