import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  ArrowRight,
  ChartNoAxesCombined,
  Check,
  ChevronLeft,
  ChevronRight,
  GitCompareArrows,
  Medal,
  RefreshCw,
  Search,
  Target,
  ThumbsUp,
  Trophy,
  Timer,
  Gauge,
  UsersRound,
  X,
} from "lucide-react";
import { api, activityDate, durationText, message, percentage, type Member } from "./api";
import { ScoringGuide } from "./ScoringGuide";
import { providers } from "../server/catalog";
import {
  compareModels,
  metrics,
  rankingBaseModel,
  rankingModelKey,
  rankModels,
  type Comparison,
  type Identity,
  type Metric,
  type ModelSummary,
  type Statistics,
} from "../server/metrics";
import { OwnerScores } from "./OwnerScores";
import type { AutoScore } from "./proof";
import { relayModelDisplay } from "./relay";
import "./rankings.css";

const labels = {
  accuracy: "准确率榜",
  speed: "识别耗时榜",
  balanced: "准确·速度榜",
  participation: "参与榜",
  recommendation: "推荐榜",
};
const scores = {
  accuracy: "首选准确率",
  speed: "照片等权平均耗时",
  balanced: "准确·速度综合分",
  participation: "成功挑战",
  recommendation: "推荐率",
};
const icons = {
  accuracy: Target,
  speed: Timer,
  balanced: Gauge,
  participation: UsersRound,
  recommendation: ThumbsUp,
};
const descriptions = {
  accuracy: "按上传者保存的答案自动评分，取地址与 GPS 较高分。同一人多次成功取均分，再按账号、照片等权平均。",
  speed: "越快越好。每图先取各账号的耗时中位数，再取这些数的中位数，最后按图等权平均。",
  balanced: "用同一批计时记录计算每图综合分，再按图等权平均。",
  participation:
    "同一账号用同一模型挑战同一张照片，成功多次仍只计一次参与。",
  recommendation:
    "按参与者的平均推荐率排名。先算每人对该模型的推荐比例，再按账号等权平均。上传者不能给自己的照片投票。",
};
const format = (metric: Metric, value: number) =>
  metric === "participation" ? value + " 次" : metric === "speed" ? durationText(value) : percentage(value);
const isMeasured = (metric: Metric) =>
  metric === "accuracy" || metric === "speed" || metric === "balanced";
type BoardProps = {
  metric: Metric;
  query: string;
  compact: boolean;
  models: ModelSummary[];
  samples?: AutoScore[];
};

export function Rankings({
  user,
  photo = "",
  login,
  local = false,
  refreshToken = 0,
}: {
  user: Member | null;
  photo?: string;
  login: () => void;
  local?: boolean;
  refreshToken?: number;
}) {
  const [active, setMetric] = useState<Metric>(
    photo ? "participation" : "accuracy",
  );
  const metric = local && !isMeasured(active) ? "accuracy" : active;
  const [mine, setMine] = useState(false);
  const scope = local ? "local" : mine && !isMeasured(metric) ? "mine" : "all";
  const [period, setPeriod] = useState("all");
  const [revision, setRevision] = useState(0);
  const query = new URLSearchParams({
    scope,
    period,
    ...(photo ? { photo } : {}),
  }).toString();
  function showAll() {
    setMine(false);
    if (!photo && location.hash === "#rankings/local")
      location.hash = "rankings";
  }
  function showPersonal() {
    if (!user) {
      login();
      return;
    }
    if (isMeasured(metric)) location.hash = "rankings/local";
    else setMine(true);
  }
  function switchTab(next: Metric) {
    if (next === metric) return;
    setMetric(next);
    if (isMeasured(next)) setMine(false);
  }
  return (
    <section className={photo ? "board compact" : "board subpage"}>
      <div className="head board-head">
        {local ? (
          <h1>
            <Trophy />
            我的评分
          </h1>
        ) : photo ? (
          <h2>
            <Trophy />
            本图模型排行
          </h2>
        ) : (
          <h1>
            <Trophy />
            模型排行榜
          </h1>
        )}
        <button className="reset" onClick={() => setRevision((n) => n + 1)}>
          <RefreshCw />
          刷新
        </button>
      </div>
      <div className="metric-tabs" role="group" aria-label="排行榜类型">
        {metrics
          .filter((key) => !local || isMeasured(key))
          .map((key) => {
            const Icon = icons[key];
            return (
              <button
                key={key}
                aria-pressed={key === metric}
                onClick={() => switchTab(key)}
              >
                <Icon />
                {labels[key]}
              </button>
            );
          })}
      </div>
      <div className="rank-scope">
        <div className="switch" role="group" aria-label="统计范围">
          <button aria-pressed={scope === "all"} onClick={showAll}>
            {photo ? "本图全部" : "全站"}
          </button>
        <button aria-pressed={scope !== "all"} onClick={showPersonal}>
            {isMeasured(metric) ? (
              "我的评分"
            ) : metric === "participation" ? (
              "我的参与"
            ) : (
              "我的投票"
            )}
          </button>
        </div>
        {!local && (
          <select
            aria-label="统计周期"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
          >
            <option value="all">全部时间</option>
            <option value="7">最近 7 天</option>
            <option value="30">最近 30 天</option>
          </select>
        )}
        <ScoringGuide topic={metric} label="本榜怎么算？" />
      </div>
      {local ? (
        <OwnerScores
          key={revision}
          render={(samples, merged) => (
            <Board
              key={metric}
              samples={samples}
              metric={metric}
              models={merged}
              query=""
              compact={false}
            />
          )}
        />
      ) : (
        <>
          <p className="ranking-note">
            {isMeasured(metric) && (
              <strong>{photo ? "本图公开照片的挑战自动计入。" : "所有公开照片的挑战自动计入，1 张起算。"}</strong>
            )}
            {descriptions[metric]}
          </p>
          <PublicScores
            key={query + ":" + revision + ":" + refreshToken}
            metric={metric}
            compact={!!photo}
            query={query}
          />
        </>
      )}
    </section>
  );
}
function PublicScores(props: Omit<BoardProps, "models" | "samples">) {
  const [models, setModels] = useState<ModelSummary[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api<{ models: ModelSummary[] }>("rankings?view=summary&" + props.query, {
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) setModels(data.models);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(message(err));
      });
    return () => controller.abort();
  }, [props.query]);
  if (error) return <p role="alert">{error}</p>;
  if (!models) return <p role="status">正在统计模型表现…</p>;
  return <Board {...props} models={models} key={props.metric} />;
}
function mergeSummaryNote(row: Pick<ModelSummary, "provider" | "mergedCount">) {
  if (!row.mergedCount || row.mergedCount <= 1) return "";
  return row.provider === "compatible"
    ? `已合并 ${row.mergedCount} 个中转`
    : `已合并 ${row.mergedCount} 个渠道`;
}

// Defensive client-side merge so cached summaries or OwnerScores pages never
// show two rows for the same canonical model on the leaderboard.
function mergeClientModels(models: ModelSummary[]): ModelSummary[] {
  const byKey = new Map<string, ModelSummary[]>();
  for (const row of models) {
    const key = rankingModelKey(row);
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  const merged: ModelSummary[] = [];
  for (const list of byKey.values()) {
    if (list.length === 1) {
      merged.push(list[0]);
      continue;
    }
    const base = list[0];
    const variants = new Set<string>();
    let mergedCount = 0;
    for (const item of list) {
      if (item.variants?.length) {
        for (const v of item.variants) variants.add(v);
      } else if (base.provider !== "compatible") {
        variants.add(item.model);
      }
      mergedCount += item.mergedCount && item.mergedCount > 1 ? item.mergedCount : 1;
    }
    const displayModel = rankingBaseModel(base.provider, list.map((i) => i.model).sort()[0]);
    const combined: ModelSummary = {
      provider: base.provider,
      model: displayModel,
      accuracy: base.accuracy,
      speed: base.speed,
      balanced: base.balanced,
      participation: base.participation,
      recommendation: base.recommendation,
      mergedCount,
      ...(base.provider !== "compatible" && variants.size > 1
        ? { variants: [...variants].sort() }
        : {}),
    };
    for (const m of metrics) {
      if (!combined[m]) combined[m] = list.find((item) => item[m])?.[m] ?? null;
    }
    merged.push(combined);
  }
  return merged;
}

function Board({ models, metric, query, compact, samples }: BoardProps) {
  const defaultPageSize = compact ? 6 : 10;
  const pageSizeOptions = compact ? [6, 12] : [10, 20];
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(defaultPageSize);
  const [detail, setDetail] = useState<ModelSummary>();
  const [selected, setSelected] = useState<Identity[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const compareRef = useRef<HTMLElement>(null);
  const canonicalModels = useMemo(() => mergeClientModels(models), [models]);
  const ranked = useMemo(() => rankModels(canonicalModels, metric), [metric, canonicalModels]);
  const rankCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const row of ranked) counts.set(row.rank, (counts.get(row.rank) ?? 0) + 1);
    return counts;
  }, [ranked]);
  const needle = search.trim().toLowerCase();
  const rows = useMemo(
    () => ranked.filter((row) =>
      (
        relayModelDisplay(row.model) +
        " " +
        providers[row.provider].name +
        " " +
        row.provider +
        (row.variants?.length ? " " + row.variants.join(" ") : "")
      )
        .toLowerCase()
        .includes(needle),
    ),
    [needle, ranked],
  );
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  const end = Math.min(rows.length, start + pageSize);
  const visibleRows = rows.slice(start, end);
  const peak = ranked[0]?.stats.score || 1;
  function goToPage(next: number) {
    const clamped = Math.min(totalPages, Math.max(1, next));
    if (clamped === safePage) return;
    setPage(clamped);
    const top = listRef.current?.getBoundingClientRect().top ?? 0;
    if (top < 0) listRef.current?.scrollIntoView({ block: "start" });
  }
  function clearSelected() {
    setSelected([]);
  }
  function toggle({ provider, model }: Identity) {
    const id = { provider, model };
    setSelected((list) =>
      list.some((v) => rankingModelKey(v) === rankingModelKey(id))
        ? list.filter((v) => rankingModelKey(v) !== rankingModelKey(id))
        : list.length < 4
          ? [...list, id]
          : list,
    );
  }
  if (!ranked.length) {
    if (samples) return <p className="rank-notice">你的照片还没有可用于此榜的成绩记录。</p>;
    const title = isMeasured(metric)
      ? "暂无" + labels[metric].replace(/榜$/, "") + "数据"
      : metric === "participation"
        ? "暂无成功挑战"
        : "暂无有效投票";
    const note = isMeasured(metric)
      ? "公开一张照片并完成挑战，成绩就会自动计入排行榜。"
      : metric === "participation"
        ? "登录后选择公开照片，完成一次模型推理即可上榜。"
        : "挑战其他人发布的照片后，可以对使用过的模型投票。";
    return (
      <div className="panel empty">
        <Medal />
        <h2>{title}</h2>
        <p>{note}</p>
        {!compact && (
          <a className="solid" href="#gallery">
            前往照片广场
            <ArrowRight />
          </a>
        )}
      </div>
    );
  }
  return (
    <>
      <div className="rank-list panel" ref={listRef} aria-label={labels[metric]}>
        <div className="rank-heading">
          <strong>
            {rows.length}
            {needle ? " / " + ranked.length : ""} 个模型
          </strong>
          <label className="rank-search">
            <Search />
            <input
              type="search"
              aria-label="搜索模型"
              placeholder="搜索模型或服务商"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </label>
        </div>
        {selected.length > 0 && (
          <div className="rank-pick-bar has-picks">
            <span aria-live="polite">
              已选 <strong>{selected.length}</strong> / 4 个模型
              {selected.length < 2 ? "（再选 1 个可对比）" : ""}
            </span>
            <div className="rank-pick-actions">
              <button
                type="button"
                className="rank-pick-clear"
                onClick={clearSelected}
              >
                清空
              </button>
              <button
                type="button"
                className="rank-pick-jump"
                onClick={() => compareRef.current?.scrollIntoView({ block: "nearest" })}
              >
                前往对比
              </button>
            </div>
          </div>
        )}
        <div className="rank-columns" aria-hidden="true">
          <span>名次</span>
          <span>模型 / 服务商</span>
          <span>{scores[metric]}</span>
          <span>覆盖照片</span>
          <span>
            {metric === "accuracy"
              ? "满分照片"
              : metric === "speed"
                ? "计时请求"
                : metric === "balanced"
                  ? "平均耗时"
                  : metric === "participation"
                    ? "参与人数"
                    : "有效投票"}
          </span>
          <span>最近活动</span>
          <span>操作</span>
        </div>
        {rows.length === 0 && (
          <div className="rank-missing">
            未找到相关模型
            <button
              className="reset"
              onClick={() => {
                setSearch("");
                setPage(1);
              }}
            >
              清空搜索
            </button>
          </div>
        )}
        {visibleRows.map((row) => {
          const s = row.stats;
          const displayName = relayModelDisplay(row.model);
          const providerName = providers[row.provider].name;
          const mergeNote = mergeSummaryNote(row);
          const providerSubtitle = mergeNote ? `${providerName} · ${mergeNote}` : providerName;
          const picked = selected.some((v) => rankingModelKey(v) === rankingModelKey(row));
          const tied = (rankCounts.get(row.rank) ?? 0) > 1;
          return (
            <article
              key={rankingModelKey(row)}
              className={"rank-columns rank-entry" + (picked ? " picked" : "")}
            >
              <b
                className={"position position-" + row.rank}
                aria-label={`第 ${row.rank} 名${tied ? "（并列）" : ""}`}
              >
                {row.rank}
              </b>
              <div className="rank-model">
                <strong title={displayName}>{displayName}</strong>
                <small title={providerSubtitle}>{providerSubtitle}</small>
              </div>
              <div className="rank-measure">
                <b>{format(metric, s.score)}</b>
                <progress
                  aria-label={scores[metric]}
                  max={metric === "participation" ? peak : 100}
                  value={metric === "speed" ? 100 * Math.round(peak) / Math.round(s.score) : s.score}
                  aria-valuetext={format(metric, s.score)}
                />
              </div>
              <div className="rank-extras">
                <span className="rank-extra">
                  <span className="rank-extra-prefix">覆盖 </span>
                  {s.photos} 张
                </span>
                <span className="rank-extra">
                  {metric === "accuracy"
                    ? s.perfect + " 张满分"
                    : metric === "speed"
                      ? s.count + " 次（每图中位数）"
                      : metric === "balanced"
                        ? format("speed", s.meanMs ?? 0)
                        : metric === "participation"
                          ? s.people + " 人参与"
                          : s.count + " 票"}
                </span>
                <span className="rank-extra rank-extra-recent">
                  {activityDate(s.recent)}
                </span>
              </div>
              <div className="rank-actions">
                <label>
                  <input
                    type="checkbox"
                    aria-label={"比较 " + displayName + " " + providerName}
                    checked={picked}
                    disabled={!picked && selected.length >= 4}
                    onChange={() => toggle(row)}
                  />
                  比较
                </label>
                <button
                  onClick={() => setDetail(row)}
                  aria-label={"详情 " + displayName + " " + providerName}
                >
                  详情
                  <ChevronRight />
                </button>
              </div>
            </article>
          );
        })}
        {rows.length > defaultPageSize && (
          <div className="rank-pager" role="navigation" aria-label="排行榜分页">
            <span className="rank-page-range">
              第 {start + 1}–{end} / 共 {rows.length} 个
            </span>
            <div className="rank-page-controls">
              <label className="rank-page-size">
                <span>每页</span>
                <select
                  aria-label="每页显示数量"
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(1);
                  }}
                >
                  {pageSizeOptions.map((size) => (
                    <option key={size} value={size}>
                      {size}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={safePage <= 1}
                aria-label="上一页"
                onClick={() => goToPage(safePage - 1)}
              >
                <ChevronLeft />
                上一页
              </button>
              <span className="rank-page-status" aria-live="polite">
                {safePage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages}
                aria-label="下一页"
                onClick={() => goToPage(safePage + 1)}
              >
                下一页
                <ChevronRight />
              </button>
            </div>
          </div>
        )}
      </div>
      <ComparePanel
        key={JSON.stringify(selected)}
        panelRef={compareRef}
        selected={selected}
        samples={samples}
        toggle={toggle}
        clear={clearSelected}
        metric={metric}
        query={query}
      />
      {detail && (
        <ModelDetail
          model={detail}
          models={canonicalModels}
          local={!!samples}
          close={() => setDetail(undefined)}
        />
      )}
    </>
  );
}

function ModelDetail({
  model,
  models,
  local,
  close,
}: {
  model: ModelSummary;
  models: ModelSummary[];
  local: boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const shown = metrics.filter((metric) => !local || isMeasured(metric));
  return (
    <dialog
      className="model-detail"
      ref={dialog}
      onCancel={close}
      aria-labelledby="model-detail-title"
    >
      <div className="head">
        <h2 id="model-detail-title">
          <ChartNoAxesCombined />
          模型详情
        </h2>
        <button aria-label="关闭详情" onClick={close}>
          <X />
        </button>
      </div>
      <div className="model-detail-body">
        <div className="detail-name">
          <strong>{relayModelDisplay(model.model)}</strong>
          <small>
            {providers[model.provider].name}
            {mergeSummaryNote(model) ? ` · ${mergeSummaryNote(model)}` : ""} ·{" "}
            {local ? "我的评分" : "当前筛选范围"}
          </small>
          {model.variants && model.variants.length > 1 ? (
            <small className="detail-variants">
              已合并入口：{model.variants.join("、")}
            </small>
          ) : model.mergedCount && model.mergedCount > 1 ? (
            <small className="detail-variants">
              已合并 {model.mergedCount} 个同模型中转配置（不展示中转地址与标识）。
            </small>
          ) : null}
        </div>
        <div className="detail-stats">
          {shown.map((metric) => {
            const stat = model[metric];
            const rank = rankModels(models, metric).find(
              (item) => rankingModelKey(item) === rankingModelKey(model),
            )?.rank;
            return (
              <article key={metric}>
                <div>
                  <strong>{labels[metric]}</strong>
                  {rank && <span>第 {rank} 名</span>}
                </div>
                {stat ? (
                  <>
                    <b>{format(metric, stat.score)}</b>
                    <StatLines metric={metric} row={stat} />
                    <small>最近活动 {activityDate(stat.recent)}</small>
                  </>
                ) : (
                  <p>
                    {metric === "accuracy" ? "当前范围无公开汇总" : "暂无记录"}
                  </p>
                )}
              </article>
            );
          })}
        </div>
        {model.accuracy?.distribution && (
          <div className="distribution">
            <h3>首选得分分布</h3>
            {[
              "低于 25%",
              "25% 至 <50%",
              "50% 至 <75%",
              "75% 至 <100%",
              "100%",
            ].map((label, i) => {
              const value = model.accuracy!.distribution![i];
              return (
                <div key={label}>
                  <span>{label}</span>
                  <progress
                    value={value}
                    max={model.accuracy!.photos}
                    aria-label={label}
                  />
                  <span>{value} 张</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </dialog>
  );
}
function StatLines({ metric, row }: { metric: Metric; row: Statistics }) {
  return (
    <>
      <small>覆盖 {row.photos} 张照片</small>
      {metric === "accuracy" ? (
        <>
          <small>
            共 {row.attempts} 条推理 · {row.perfect} 张满分
          </small>
          <small>含备选的最佳均值 {percentage(row.best ?? row.score)}</small>
          <small>标准差 {Number((row.spread ?? 0).toFixed(1))} 个百分点</small>
        </>
      ) : metric === "speed" ? (
        <>
          <small>每图中位数等权 · {row.count} 条已计时请求</small>
        </>
      ) : metric === "balanced" ? (
        <>
          <small>平均准确率 {percentage(row.meanAccuracy ?? row.score)}</small>
          <small>平均耗时 {format("speed", row.meanMs ?? 0)}</small>
        </>
      ) : metric === "participation" ? (
        <>
          <small>参与 {row.people} 人</small>
          <small>平均信心 {percentage(row.confidence ?? 0)}</small>
        </>
      ) : (
        <>
          <small>
            投票 {row.people} 人 · {row.count} 票
          </small>
          <small>推荐 {row.positive} 票</small>
          <small>不推荐 {row.count - (row.positive ?? 0)} 票</small>
        </>
      )}
    </>
  );
}
function ComparePanel({
  panelRef,
  selected,
  metric,
  query,
  samples,
  toggle,
  clear,
}: {
  panelRef?: RefObject<HTMLElement | null>;
  selected: Identity[];
  metric: Metric;
  query: string;
  samples?: AutoScore[];
  toggle: (model: Identity) => void;
  clear: () => void;
}) {
  const [result, setResult] = useState<Comparison>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function compare() {
    if (busy || selected.length < 2) return;
    const ctrl = new AbortController();
    controller.current = ctrl;
    setBusy(true);
    setError("");
    try {
      const data = samples
        ? compareModels(samples, selected, metric, 1)
        : await api<Comparison>("rankings/compare?" + query, {
            method: "POST",
            signal: ctrl.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ metric, models: selected }),
          });
      if (!ctrl.signal.aborted) setResult(data);
    } catch (err) {
      if (!ctrl.signal.aborted) setError(message(err));
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }
  return (
    <section className="rank-compare panel" ref={panelRef}>
      <div className="head">
        <h2>
          <GitCompareArrows />
          同图模型对比
        </h2>
        <ScoringGuide topic="compare" label="胜场与并列怎么算？" />
        <button
          className="solid"
          disabled={busy || selected.length < 2}
          onClick={compare}
        >
          {busy ? "对比中…" : "比较所选"}
          {selected.length ? " · " + selected.length : ""}
        </button>
      </div>
      <p>
        选择 2–4 个模型，只比较它们都有
        {metric === "accuracy" || metric === "balanced"
          ? "得分"
          : metric === "speed"
            ? "有效计时"
            : metric === "participation"
            ? "成功挑战"
            : "有效投票"}
        的共同照片。
      </p>
      {!!selected.length && (
        <div className="comparison-picks">
          {selected.map((item) => {
            const displayName = relayModelDisplay(item.model);
            const providerName = providers[item.provider].name;
            const fullLabel = displayName + " · " + providerName;
            return (
              <button
                key={rankingModelKey(item)}
                title={fullLabel}
                onClick={() => toggle(item)}
                aria-label={"移除 " + displayName}
              >
                <Check />
                <span>{fullLabel}</span>
                <X />
              </button>
            );
          })}
          <button
            type="button"
            className="comparison-clear"
            onClick={clear}
          >
            清空已选
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {result && (
        <div aria-live="polite">
          {!result.common ? (
            <p className="rank-notice">
              没有共同照片，请调整所选模型或统计范围。
            </p>
          ) : (
            <>
              <h3>
                共同照片 {result.common} 张 · {scores[metric]}
              </h3>
              <div className="compare-grid">
                {result.items.map((row) => (
                  <article key={rankingModelKey(row)}>
                    <div className="rank-model">
                      <strong title={relayModelDisplay(row.model)}>
                        {relayModelDisplay(row.model)}
                      </strong>
                      <small>{providers[row.provider].name}</small>
                    </div>
                    <b>{format(metric, row.score)}</b>
                    <progress
                      max={metric === "participation" ? result.items[0].score : 100}
                      value={metric === "speed"
                        ? 100 * Math.round(result.items[0].score) / Math.round(row.score)
                        : row.score}
                      aria-valuetext={format(metric, row.score)}
                      aria-label={relayModelDisplay(row.model)}
                    />
                    <div>
                      单独胜出 {row.wins} 张 · 并列第一 {row.ties} 张
                    </div>
                    <small>
                      {metric === "accuracy"
                        ? "含备选最佳 " +
                          percentage(row.best ?? row.score) +
                          " · 满分 " +
                          row.perfect +
                          " 张"
                        : metric === "speed"
                          ? "每图中位数等权 · " + row.count + " 条已计时请求"
                          : metric === "balanced"
                            ? "平均准确率 " + percentage(row.meanAccuracy ?? row.score) + " · 平均耗时 " + format("speed", row.meanMs ?? 0)
                        : metric === "participation"
                          ? "参与 " +
                            row.people +
                            " 人 · 平均信心 " +
                            percentage(row.confidence ?? 0)
                          : row.people +
                            " 人投票 · 推荐 " +
                            row.positive +
                            " / " +
                            row.count +
                            " 票"}
                    </small>
                  </article>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
