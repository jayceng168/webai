import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { api, date, message } from "./api";
import {
  rankingBaseModel,
  rankingModelKey,
  summarize,
  type ModelSummary,
} from "../server/metrics";
import type { AutoScore, OwnerPhoto } from "./proof";

type Page = { more: boolean; photos: OwnerPhoto[] };
type DecoratedScore = AutoScore & { mergedCount?: number; variants?: string[] };

// The owner-only personal board source. GET /api/rankings/private already
// returns the automatic per-model scores (public and private photos alike),
// merged per photo at attempt level. Canonicalize across all loaded pages too
// so >20 photos never split identical models into separate ranking rows.
export function OwnerScores({
  render,
}: {
  render: (samples: AutoScore[], models: ModelSummary[]) => ReactNode;
}) {
  const [photos, setPhotos] = useState<OwnerPhoto[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const items: OwnerPhoto[] = [];
      for (let page = 0; ; page++) {
        const data = await api<Page>("rankings/private?page=" + page, {
          signal,
        });
        items.push(...data.photos);
        if (!data.more || signal.aborted) break;
      }
      if (!signal.aborted) setPhotos(items);
    }
    load().catch((err) => {
      if (!signal.aborted) setError(message(err));
    });
    return () => controller.abort();
  }, []);

  const merged = useMemo(() => {
    const raw = (photos ?? []).flatMap((photo) => photo.scores as DecoratedScore[]);
    const sources = new Map<string, Set<string>>();
    const counts = new Map<string, number>();
    for (const row of raw) {
      const key = rankingModelKey(row);
      const set = sources.get(key) ?? new Set<string>();
      if (row.variants?.length) {
        for (const v of row.variants) set.add(v);
      } else if (row.provider !== "compatible") {
        set.add(row.model);
      }
      sources.set(key, set);
      counts.set(key, Math.max(counts.get(key) ?? 1, row.mergedCount ?? 1, set.size));
    }
    const samples: AutoScore[] = raw.map((row) => {
      const key = rankingModelKey(row);
      const count = counts.get(key) ?? 1;
      const model =
        count > 1 || row.provider === "compatible"
          ? rankingBaseModel(row.provider, row.model)
          : row.model;
      return { ...row, model };
    });
    const models: ModelSummary[] = summarize(samples, 1).map((summary) => {
      const key = rankingModelKey(summary);
      const set = sources.get(key);
      const count = counts.get(key) ?? 1;
      if (count <= 1) return summary;
      return {
        ...summary,
        mergedCount: count,
        ...(summary.provider !== "compatible" && set && set.size > 1
          ? { variants: [...set].sort() }
          : {}),
      };
    });
    return { samples, models };
  }, [photos]);

  if (error) return <p role="alert">{error}</p>;
  if (!photos) return <p role="status">正在读取我的评分…</p>;
  if (!photos.length)
    return (
      <div className="panel empty">
        <h2>还没有可查看的照片</h2>
        <p>保存照片并在详情页完成挑战后，成绩会出现在这里。</p>
        <a className="solid" href="#mine">
          查看我的照片
        </a>
      </div>
    );

  return (
    <>
      <p className="ranking-note">
        只统计你上传的照片（含私密照片），仅你可见。照片公开后会自动计入全站榜；这里按同一套规则汇总你的全部照片。
      </p>
      <section className="panel owner-panel" translate="no">
        <div className="head">
          <h2>我的照片 · {photos.length} 张</h2>
        </div>
        {photos.map((photo) => (
          <div className="owner-photo" key={photo.id}>
            <div className="owner-pick">
              <span>
                <strong>{photo.title}</strong>
                <small>
                  {date(photo.created)} · {photo.visible ? "公开" : "私密"} ·{" "}
                  {photo.scores.length
                    ? photo.scores.length + " 个模型有成绩"
                    : photo.hasAnswer
                      ? "暂无成绩"
                      : "未保存答案"}
                </small>
              </span>
            </div>
            <div className="owner-actions">
              <a href={"#photo/" + photo.id}>
                查看照片
                <ChevronRight />
              </a>
            </div>
          </div>
        ))}
      </section>
      {merged.samples.length ? (
        render(merged.samples, merged.models)
      ) : (
        <p className="rank-notice">
          你的照片还没有可计入的成绩记录。完成一次挑战后会自动出现在这里。
        </p>
      )}
    </>
  );
}
