import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Search, ThumbsDown, ThumbsUp, X } from "lucide-react";
import { providers } from "../server/catalog";
import { medianMs, modelKey } from "../server/metrics";
import { thinkingText } from "../server/thinking";
import { thinkingReceiptSuffix } from "./analysis";
import {
  completionTime,
  durationText,
  percentage,
  type AutoScore,
  type PhotoScores,
  type RunScore,
  type Score,
} from "./api";
import { formatGPS } from "./geocoding";
import { ScoreBreakdown } from "./LocationTools";
import { relayModelDisplay } from "./relay";
import { scoreCandidate } from "./scoring";
import { ScoringGuide } from "./ScoringGuide";
import type { PrivateAnswer } from "./vault";
import "./challenge-history.css";

const PAGE_SIZES = [10, 25, 50] as const;

export function runScoreKey(entry: { provider: string; model: string; attempt: number }) {
  return `${entry.provider}\0${entry.model}\0${entry.attempt}`;
}

export function buildMyRunMap(myRuns: RunScore[]) {
  const map = new Map<string, RunScore>();
  for (const run of myRuns) map.set(runScoreKey(run), run);
  return map;
}

function CompletedAt({ stamp }: { stamp: number }) {
  return (
    <time dateTime={new Date(stamp).toISOString()} title="完成时间（北京时间）">
      {completionTime(stamp)}
    </time>
  );
}

function thinkingLabel(value?: string) {
  return thinkingText(value as Parameters<typeof thinkingText>[0]);
}

function thinkingFilterValue(row: Pick<Score, "thinkingChoice" | "thinkingSetting">) {
  return row.thinkingChoice ?? row.thinkingSetting ?? "default";
}

function thinkingFilterDisplay(value: string) {
  if (value === "auto") return "自动 / 未指定";
  if (value === "default") return "服务商默认";
  if (value === "highest") return "最高兼容档";
  return thinkingLabel(value);
}

/** Opaque local model filter descriptors — never expose raw relayv1 IDs or hashes. */
function buildModelOptions(rows: Array<{ provider: Score["provider"]; model: string }>) {
  const counts = new Map<string, { provider: Score["provider"]; model: string; count: number }>();
  for (const row of rows) {
    const key = modelKey(row);
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { provider: row.provider, model: row.model, count: 1 });
  }
  const byDisplay = new Map<string, string[]>();
  for (const [key, info] of counts) {
    const label = relayModelDisplay(info.model);
    const list = byDisplay.get(label);
    if (list) list.push(key);
    else byDisplay.set(label, [key]);
  }
  const options: Array<{ id: string; key: string; label: string; count: number }> = [];
  const keyToId = new Map<string, string>();
  let ordinal = 0;
  for (const [key, info] of counts) {
    const display = relayModelDisplay(info.model);
    const siblings = byDisplay.get(display)!;
    const dupIndex = siblings.length > 1 ? siblings.indexOf(key) + 1 : 0;
    const label = dupIndex
      ? `${display} · ${providers[info.provider].name}（配置 ${dupIndex}）`
      : `${display} · ${providers[info.provider].name}`;
    const id = String(ordinal++);
    options.push({ id, key, label, count: info.count });
    keyToId.set(key, id);
  }
  options.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"));
  return { options, keyToId };
}

function compareNullableAsc(a?: number | null, b?: number | null) {
  const va = typeof a === "number" && Number.isFinite(a) ? a : Number.POSITIVE_INFINITY;
  const vb = typeof b === "number" && Number.isFinite(b) ? b : Number.POSITIVE_INFINITY;
  return va - vb;
}

function compareNullableDesc(a?: number | null, b?: number | null) {
  const va = typeof a === "number" && Number.isFinite(a) ? a : Number.NEGATIVE_INFINITY;
  const vb = typeof b === "number" && Number.isFinite(b) ? b : Number.NEGATIVE_INFINITY;
  return vb - va;
}

function HistoryPager({
  entity,
  page,
  pages,
  total,
  pageSize,
  onPage,
}: {
  entity: string;
  page: number;
  pages: number;
  total: number;
  pageSize: number;
  onPage: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(page + 1));
  useEffect(() => {
    setDraft(String(page + 1));
  }, [page]);
  if (pages <= 1) return null;
  const start = page * pageSize + 1;
  const end = Math.min((page + 1) * pageSize, total);
  const submitJump = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = Number.parseInt(draft.trim(), 10);
    if (!Number.isFinite(parsed)) {
      setDraft(String(page + 1));
      return;
    }
    const clamped = Math.min(pages, Math.max(1, parsed));
    setDraft(String(clamped));
    onPage(clamped - 1);
  };
  return (
    <nav className="history-pager" aria-label={`${entity}分页`}>
      <span className="history-range-text">
        显示 {start.toLocaleString()}–{end.toLocaleString()} / {total.toLocaleString()} 条
      </span>
      <div className="history-pager-buttons">
        {pages > 2 && (
          <button
            type="button"
            disabled={page === 0}
            aria-label={`首页${entity}`}
            onClick={() => onPage(0)}
          >
            首页
          </button>
        )}
        <button
          type="button"
          disabled={page === 0}
          aria-label={`上一页${entity}`}
          onClick={() => onPage(page - 1)}
        >
          上一页
        </button>
        <span className="history-pager-status">
          第 {page + 1} / {pages} 页
        </span>
        <button
          type="button"
          disabled={page + 1 >= pages}
          aria-label={`下一页${entity}`}
          onClick={() => onPage(page + 1)}
        >
          下一页
        </button>
        {pages > 2 && (
          <button
            type="button"
            disabled={page + 1 >= pages}
            aria-label={`末页${entity}`}
            onClick={() => onPage(pages - 1)}
          >
            末页
          </button>
        )}
      </div>
      {pages > 2 && (
        <form className="history-page-jump" onSubmit={submitJump}>
          <label>
            跳至{" "}
            <input
              type="text"
              inputMode="numeric"
              aria-label={`跳转到${entity}页码`}
              value={draft}
              onChange={(event) => setDraft(event.target.value.replace(/[^\d]/g, ""))}
            />{" "}
            页
          </label>
          <button type="submit">跳转</button>
        </form>
      )}
    </nav>
  );
}

type SummarySort = "default" | "score-desc" | "score-asc" | "speed-asc" | "attempts-desc";

export function SummaryScoreList({
  title,
  className,
  items,
  entity,
  guideLabel,
  activeModelKey,
  onSelectModel,
  showPeople = false,
}: {
  title: string;
  className: string;
  items: AutoScore[];
  entity: string;
  guideLabel: string;
  activeModelKey?: string | null;
  onSelectModel?: (item: AutoScore) => void;
  showPeople?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SummarySort>("default");
  const [pageSize, setPageSize] = useState<number>(10);
  const [page, setPage] = useState(0);

  const indexed = useMemo(
    () =>
      items.map((item) => ({
        item,
        key: modelKey(item),
        display: relayModelDisplay(item.model),
        providerName: providers[item.provider].name,
        search: `${relayModelDisplay(item.model)} ${providers[item.provider].name}`.toLocaleLowerCase(),
      })),
    [items],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matched = needle ? indexed.filter((entry) => entry.search.includes(needle)) : indexed;
    if (sort === "default") return matched;
    const copy = matched.slice();
    if (sort === "score-desc") copy.sort((a, b) => b.item.value - a.item.value);
    else if (sort === "score-asc") copy.sort((a, b) => a.item.value - b.item.value);
    else if (sort === "speed-asc")
      copy.sort((a, b) => compareNullableAsc(a.item.medianMs, b.item.medianMs));
    else if (sort === "attempts-desc") copy.sort((a, b) => b.item.attempts - a.item.attempts);
    return copy;
  }, [indexed, query, sort]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);

  useEffect(() => {
    if (page >= pages) setPage(Math.max(0, pages - 1));
  }, [page, pages]);

  const showToolbar = items.length > 10;
  const hasFilter = !!query.trim() || sort !== "default";
  const compactMode = items.length <= 6 && !hasFilter;

  return (
    <div className={`photo-means challenge-summary-box${compactMode ? " is-compact" : ""} ${className}`}>
      <div className="challenge-summary-head">
        <h3>{title}</h3>
        <ScoringGuide topic="repeat" label={guideLabel} />
      </div>
      {showToolbar && (
        <div className="history-toolbar">
          <label className="history-search">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label={`搜索${entity}`}
              placeholder="搜索模型或服务商"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
            />
          </label>
          <label className="history-filter-select">
            排序
            <select
              aria-label={`${entity}排序方式`}
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as SummarySort);
                setPage(0);
              }}
            >
              <option value="default">默认顺序</option>
              <option value="score-desc">准确率最高</option>
              <option value="score-asc">准确率最低</option>
              <option value="speed-asc">中位耗时最短</option>
              <option value="attempts-desc">成功次数最多</option>
            </select>
          </label>
          <label className="history-page-size">
            每页
            <select
              aria-label={`${entity}每页显示数量`}
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(0);
              }}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
          <span className="history-range" aria-live="polite">
            {filtered.length.toLocaleString()} / {items.length.toLocaleString()} 个模型
          </span>
          {hasFilter && (
            <button
              type="button"
              className="history-clear"
              onClick={() => {
                setQuery("");
                setSort("default");
                setPage(0);
              }}
            >
              <X aria-hidden="true" />
              清空
            </button>
          )}
        </div>
      )}
      {visible.length === 0 ? (
        <div className="history-empty">
          <span>没有匹配的{entity}。</span>
          {hasFilter && (
            <button
              type="button"
              className="history-clear"
              onClick={() => {
                setQuery("");
                setSort("default");
                setPage(0);
              }}
            >
              清空筛选
            </button>
          )}
        </div>
      ) : compactMode ? (
        <div className="score-summary-strip">
          {visible.map(({ item, key, display, providerName }) => {
            const active = activeModelKey === key;
            const labelTitle = `${display} · ${providerName}${showPeople ? ` · ${item.people} 人` : ""} · ${item.attempts} 次成功 · 最佳候选 ${percentage(item.best)} · 中位耗时 ${durationText(item.medianMs)}`;
            const inner = (
              <>
                <span className="score-pill-name">{display}</span>
                <b className="score-pill-value">{percentage(item.value)}</b>
              </>
            );
            return onSelectModel ? (
              <button
                key={key}
                type="button"
                className={`score-summary-pill${active ? " is-active" : ""}`}
                aria-pressed={active}
                title={labelTitle}
                onClick={() => onSelectModel(item)}
              >
                {inner}
              </button>
            ) : (
              <div key={key} className="score-summary-pill" title={labelTitle}>
                {inner}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="score-summary-grid">
          {visible.map(({ item, key, display, providerName }) => {
            const active = activeModelKey === key;
            const inner = (
              <>
                <span className="score-summary-info">
                  <strong>
                    {display}
                    {active && <span className="score-summary-active-tag">筛选中</span>}
                  </strong>
                  <small>
                    {providerName}
                    {showPeople ? ` · ${item.people} 人` : ""} · {item.attempts.toLocaleString()} 次成功 · 最佳候选{" "}
                    {percentage(item.best)} · 中位耗时 {durationText(item.medianMs)}
                  </small>
                </span>
                <b className="score-summary-value">{percentage(item.value)}</b>
              </>
            );
            return onSelectModel ? (
              <button
                key={key}
                type="button"
                className={`score-summary-card${active ? " is-active" : ""}`}
                aria-pressed={active}
                title={active ? "点击取消筛选" : "点击只查看该模型的记录"}
                onClick={() => onSelectModel(item)}
              >
                {inner}
              </button>
            ) : (
              <div key={key} className="score-summary-card">
                {inner}
              </div>
            );
          })}
        </div>
      )}
      <HistoryPager
        entity={entity}
        page={current}
        pages={pages}
        total={filtered.length}
        pageSize={pageSize}
        onPage={setPage}
      />
    </div>
  );
}

type AttemptSort =
  | "attempt-desc"
  | "attempt-asc"
  | "duration-asc"
  | "duration-desc"
  | "score-desc"
  | "score-asc";

function ChallengeRunGroup({
  history,
  summary,
  myRunMap,
  photoMine,
  locationsHidden,
  voting,
  loading,
  onVote,
  defaultExpanded = true,
}: {
  history: Score[];
  summary?: AutoScore;
  myRunMap: Map<string, RunScore>;
  photoMine: boolean;
  locationsHidden: boolean;
  voting: boolean;
  loading: boolean;
  onVote: (row: Score, value: 1 | -1) => void;
  defaultExpanded?: boolean;
}) {
  const row = history[0];
  const model = relayModelDisplay(row.model);
  const providerName = providers[row.provider].name;
  const groupMedian = useMemo(
    () => medianMs(history.flatMap((item) => (item.durationMs ? [item.durationMs] : []))),
    [history],
  );

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [query, setQuery] = useState("");
  const [thinkingFilter, setThinkingFilter] = useState("all");
  const [sort, setSort] = useState<AttemptSort>("attempt-desc");
  const [pageSize, setPageSize] = useState<number>(10);
  const [page, setPage] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);

  const indexed = useMemo(
    () =>
      history.map((entry) => {
        const scored = myRunMap.get(runScoreKey(entry));
        const score = scored?.score ?? entry.score;
        const thinkingKey = thinkingFilterValue(entry);
        const addrText =
          photoMine && locationsHidden
            ? ""
            : entry.candidates
                .map((candidate) => candidate.address.map((part) => part.value).join(" "))
                .join(" ");
        const search = `${model} ${providerName} 第 ${entry.attempt} 次 ${entry.attempt} ${entry.promptVersion ?? ""} ${thinkingLabel(entry.thinkingSetting)} ${entry.thinkingChoice ?? ""} ${completionTime(entry.created)} ${addrText}`.toLocaleLowerCase();
        return { entry, scored, score, thinkingKey, search };
      }),
    [history, myRunMap, model, providerName, photoMine, locationsHidden],
  );

  const thinkingOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of indexed) counts.set(item.thinkingKey, (counts.get(item.thinkingKey) ?? 0) + 1);
    return Array.from(counts.entries());
  }, [indexed]);

  const hasScores = useMemo(
    () => indexed.some((item) => item.score !== undefined),
    [indexed],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matched = indexed.filter((item) => {
      if (thinkingFilter !== "all" && item.thinkingKey !== thinkingFilter) return false;
      if (needle && !item.search.includes(needle)) return false;
      return true;
    });
    if (sort === "attempt-desc") return matched;
    const copy = matched.slice();
    if (sort === "attempt-asc") copy.sort((a, b) => a.entry.attempt - b.entry.attempt);
    else if (sort === "duration-asc")
      copy.sort((a, b) => compareNullableAsc(a.entry.durationMs, b.entry.durationMs));
    else if (sort === "duration-desc")
      copy.sort((a, b) => compareNullableDesc(a.entry.durationMs, b.entry.durationMs));
    else if (sort === "score-desc") copy.sort((a, b) => compareNullableDesc(a.score, b.score));
    else if (sort === "score-asc") copy.sort((a, b) => compareNullableAsc(a.score, b.score));
    return copy;
  }, [indexed, query, thinkingFilter, sort]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);

  useEffect(() => {
    if (page >= pages) setPage(Math.max(0, pages - 1));
  }, [page, pages]);

  const showToolbar = history.length > 10;
  const hasFilter =
    !!query.trim() || thinkingFilter !== "all" || sort !== "attempt-desc";
  const resetFilters = () => {
    setQuery("");
    setThinkingFilter("all");
    setSort("attempt-desc");
    setPage(0);
  };
  const goToPage = (next: number) => {
    setPage(next);
    if (pageSize > 10) listRef.current?.scrollIntoView({ block: "nearest" });
  };

  return (
    <article className="challenge-run" translate="no">
      <header className={`challenge-run-head${expanded ? " is-open" : ""}`}>
        <div className="challenge-run-identity">
          <strong>{model}</strong>
          <small>
            {providerName} · {history.length.toLocaleString()} 次成功 · 中位耗时{" "}
            {durationText(groupMedian)} · 最近首选信心{" "}
            {percentage((row.candidates[0]?.confidence ?? 0) * 100)}
          </small>
          {summary && (
            <small className="my-score-summary">
              我的自动评分 · 首选准确率 <b>{percentage(summary.value)}</b> · 最佳候选{" "}
              {percentage(summary.best)} · {summary.attempts.toLocaleString()} 次成功
            </small>
          )}
        </div>
        <div className="challenge-run-right">
          {summary && (
            <span className="challenge-run-score" aria-label={`首选准确率 ${percentage(summary.value)}`}>
              {percentage(summary.value)}
            </span>
          )}
          <button
            type="button"
            className="challenge-run-toggle"
            aria-expanded={expanded}
            aria-label={`${expanded ? "收起" : "展开"} ${model} 识别记录（${history.length.toLocaleString()} 次）`}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? "收起记录" : `展开记录 (${history.length.toLocaleString()})`}
            <ChevronDown aria-hidden="true" />
          </button>
          {!photoMine && (
            <div className="vote-actions">
              {([1, -1] as const).map((value) => {
                const Icon = value === 1 ? ThumbsUp : ThumbsDown;
                const label = value === 1 ? "推荐" : "不推荐";
                return (
                  <button
                    key={value}
                    type="button"
                    title={row.vote === value ? "撤回" + label : label}
                    aria-label={`${label} ${model} ${providerName}`}
                    disabled={voting || loading}
                    aria-pressed={row.vote === value}
                    onClick={() => onVote(row, value)}
                  >
                    <Icon />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </header>
      {expanded && <div className="challenge-attempt-list" ref={listRef}>
        {showToolbar && (
          <div className="history-toolbar">
            <label className="history-search">
              <Search aria-hidden="true" />
              <input
                type="search"
                aria-label={`搜索${model}识别记录`}
                placeholder={
                  photoMine && locationsHidden
                    ? "搜索次数、档位或日期"
                    : "搜索次数、档位、日期或预测地址"
                }
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setPage(0);
                }}
              />
            </label>
            {thinkingOptions.length > 1 && (
              <label className="history-filter-select">
                档位
                <select
                  aria-label={`${model}思考档位筛选`}
                  value={thinkingFilter}
                  onChange={(event) => {
                    setThinkingFilter(event.target.value);
                    setPage(0);
                  }}
                >
                  <option value="all">全部档位</option>
                  {thinkingOptions.map(([key, count]) => (
                    <option key={key} value={key}>
                      {thinkingFilterDisplay(key)} ({count})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="history-filter-select">
              排序
              <select
                aria-label={`${model}记录排序`}
                value={sort}
                onChange={(event) => {
                  setSort(event.target.value as AttemptSort);
                  setPage(0);
                }}
              >
                <option value="attempt-desc">最新次数优先</option>
                <option value="attempt-asc">最早次数优先</option>
                <option value="duration-asc">耗时最短</option>
                <option value="duration-desc">耗时最长</option>
                {hasScores && <option value="score-desc">准确率最高</option>}
                {hasScores && <option value="score-asc">准确率最低</option>}
              </select>
            </label>
            <label className="history-page-size">
              每页
              <select
                aria-label={`${model}每页显示数量`}
                value={pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value));
                  setPage(0);
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
            <span className="history-range" aria-live="polite">
              {filtered.length.toLocaleString()} / {history.length.toLocaleString()} 条
            </span>
            {hasFilter && (
              <button type="button" className="history-clear" onClick={resetFilters}>
                <X aria-hidden="true" />
                清空
              </button>
            )}
          </div>
        )}
        {visible.length === 0 ? (
          <div className="history-empty">
            <span>没有匹配的{model}识别记录。</span>
            {hasFilter && (
              <button type="button" className="history-clear" onClick={resetFilters}>
                清空筛选
              </button>
            )}
          </div>
        ) : (
          visible.map(({ entry, score }) => (
            <details className="challenge-attempt" key={entry.attempt}>
              <summary>
                <span className="challenge-attempt-no">第 {entry.attempt} 次</span>
                {score !== undefined ? (
                  <span
                    className={`challenge-attempt-score${score < 50 ? " is-low" : ""}`}
                    title={`首选准确率 ${percentage(score)}`}
                  >
                    首选 {percentage(score)}
                  </span>
                ) : (
                  <span />
                )}
                <span className="challenge-attempt-meta">
                  {durationText(entry.durationMs)}
                  {entry.promptVersion ? ` · ${entry.promptVersion}` : ""} ·{" "}
                  {thinkingLabel(entry.thinkingSetting)}
                </span>
                <CompletedAt stamp={entry.created} />
                <ChevronDown aria-hidden="true" />
              </summary>
              <div className="challenge-attempt-body">
                {photoMine && locationsHidden ? (
                  <small>位置已隐藏。可在下方上传者区域重新显示。</small>
                ) : (
                  entry.candidates.map((candidate, index) => (
                    <div className="attempt-candidate" key={index}>
                      <div className="attempt-candidate-head">
                        <span className={`attempt-rank-tag${index > 0 ? " is-backup" : ""}`}>
                          {index === 0 ? "首选" : `备选 ${index}`}
                        </span>
                        <span>信心 {percentage(candidate.confidence * 100)}</span>
                        {candidate.gps && <span>预测坐标 {formatGPS(candidate.gps)}</span>}
                      </div>
                      <p>
                        {candidate.address.find((part) => part.label === "full_address")?.value ||
                          candidate.address
                            .map((part) => part.value)
                            .filter(Boolean)
                            .join(" · ")}
                      </p>
                      {candidate.reasoning && (
                        <small className="attempt-reasoning">{candidate.reasoning}</small>
                      )}
                    </div>
                  ))
                )}
              </div>
            </details>
          ))
        )}
        <HistoryPager
          entity={`${model}识别记录`}
          page={current}
          pages={pages}
          total={filtered.length}
          pageSize={pageSize}
          onPage={goToPage}
        />
      </div>}
    </article>
  );
}

type GroupSort = "recent" | "attempts-desc" | "median-asc" | "score-desc";

export function ChallengeRunGroups({
  groups,
  myScoreMap,
  myRunMap,
  photoMine,
  locationsHidden,
  voting,
  loading,
  onVote,
  filterModelKey,
  onClearModelFilter,
}: {
  groups: Score[][];
  myScoreMap: Map<string, AutoScore>;
  myRunMap: Map<string, RunScore>;
  photoMine: boolean;
  locationsHidden: boolean;
  voting: boolean;
  loading: boolean;
  onVote: (row: Score, value: 1 | -1) => void;
  filterModelKey: string | null;
  onClearModelFilter: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<GroupSort>("recent");
  const [pageSize, setPageSize] = useState<number>(10);
  const [page, setPage] = useState(0);

  const indexed = useMemo(
    () =>
      groups.map((history) => {
        const row = history[0];
        const key = modelKey(row);
        const display = relayModelDisplay(row.model);
        const providerName = providers[row.provider].name;
        const summary = myScoreMap.get(key);
        const median = medianMs(history.flatMap((item) => (item.durationMs ? [item.durationMs] : [])));
        const search = `${display} ${providerName} ${row.promptVersion ?? ""} ${thinkingLabel(row.thinkingSetting)} ${row.thinkingChoice ?? ""}`.toLocaleLowerCase();
        return { history, key, display, summary, median, search };
      }),
    [groups, myScoreMap],
  );

  const activeFilterEntry = useMemo(
    () => (filterModelKey ? indexed.find((item) => item.key === filterModelKey) : undefined),
    [indexed, filterModelKey],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matched = indexed.filter((item) => {
      if (filterModelKey && item.key !== filterModelKey) return false;
      if (needle && !item.search.includes(needle)) return false;
      return true;
    });
    if (sort === "recent") return matched;
    const copy = matched.slice();
    if (sort === "attempts-desc") copy.sort((a, b) => b.history.length - a.history.length);
    else if (sort === "median-asc") copy.sort((a, b) => compareNullableAsc(a.median, b.median));
    else if (sort === "score-desc")
      copy.sort((a, b) => compareNullableDesc(a.summary?.value, b.summary?.value));
    return copy;
  }, [indexed, query, sort, filterModelKey]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);

  useEffect(() => {
    if (page >= pages) setPage(Math.max(0, pages - 1));
  }, [page, pages]);

  useEffect(() => {
    setPage(0);
  }, [filterModelKey]);

  const showToolbar = groups.length > 10;
  const hasFilter = !!query.trim() || sort !== "recent" || !!filterModelKey;

  return (
    <>
      {activeFilterEntry && (
        <div className="history-active-filter">
          <span>
            正在只看模型：<strong>{activeFilterEntry.display}</strong>（
            {activeFilterEntry.history.length.toLocaleString()} 次成功）
          </span>
          <button type="button" onClick={onClearModelFilter}>
            显示全部模型
          </button>
        </div>
      )}
      {showToolbar && (
        <div className="history-toolbar">
          <label className="history-search">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索我的模型结果"
              placeholder="搜索模型名或服务商"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
            />
          </label>
          <label className="history-filter-select">
            排序
            <select
              aria-label="我的模型结果排序"
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as GroupSort);
                setPage(0);
              }}
            >
              <option value="recent">最近运行优先</option>
              <option value="attempts-desc">成功次数最多</option>
              <option value="median-asc">中位耗时最短</option>
              {myScoreMap.size > 0 && <option value="score-desc">准确率最高</option>}
            </select>
          </label>
          <label className="history-page-size">
            每页
            <select
              aria-label="模型结果每页显示数量"
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(0);
              }}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
          <span className="history-range" aria-live="polite">
            {filtered.length.toLocaleString()} / {groups.length.toLocaleString()} 个模型
          </span>
          {hasFilter && (
            <button
              type="button"
              className="history-clear"
              onClick={() => {
                setQuery("");
                setSort("recent");
                onClearModelFilter();
                setPage(0);
              }}
            >
              <X aria-hidden="true" />
              清空
            </button>
          )}
        </div>
      )}
      <div className="challenge-result-groups">
        {visible.length === 0 ? (
          <div className="history-empty">
            <span>没有匹配的模型结果。</span>
            {hasFilter && (
              <button
                type="button"
                className="history-clear"
                onClick={() => {
                  setQuery("");
                  setSort("recent");
                  onClearModelFilter();
                  setPage(0);
                }}
              >
                清空筛选
              </button>
            )}
          </div>
        ) : (
          visible.map(({ history, key, summary }) => (
            <ChallengeRunGroup
              key={key}
              history={history}
              summary={summary}
              myRunMap={myRunMap}
              photoMine={photoMine}
              locationsHidden={locationsHidden}
              voting={voting}
              loading={loading}
              onVote={onVote}
              defaultExpanded={groups.length <= 2 || !!filterModelKey}
            />
          ))
        )}
      </div>
      <HistoryPager
        entity="模型结果"
        page={current}
        pages={pages}
        total={filtered.length}
        pageSize={pageSize}
        onPage={setPage}
      />
    </>
  );
}

type HistorySort =
  | "created-desc"
  | "created-asc"
  | "duration-asc"
  | "duration-desc"
  | "score-desc"
  | "score-asc";

// The uploader can review the full log without unlocking or mutating the answer.
// Detailed layer-by-layer breakdowns are computed only for the visible page;
// primary scores across all rows are computed lazily only if the user sorts by score.
export function PhotoHistory({
  rows,
  answer,
  hidden,
  compare,
  myRuns = [],
  externalModelKey = null,
  onClearExternalModel,
}: {
  rows: Score[];
  answer?: PrivateAnswer;
  hidden: boolean;
  compare: (index: number) => void;
  myRuns?: RunScore[];
  externalModelKey?: string | null;
  onClearExternalModel?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [modelFilterId, setModelFilterId] = useState("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | "own" | "anon">("all");
  const [thinkingFilter, setThinkingFilter] = useState("all");
  const [sort, setSort] = useState<HistorySort>("created-desc");
  const [pageSize, setPageSize] = useState<number>(10);
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const sectionRef = useRef<HTMLDivElement>(null);

  const myRunMap = useMemo(() => buildMyRunMap(myRuns), [myRuns]);
  const modelCatalog = useMemo(() => buildModelOptions(rows), [rows]);

  // Sync clicks from the "本图自动评分" summary cards into the opaque model filter.
  const prevExternalRef = useRef<string | null>(externalModelKey);
  useEffect(() => {
    const prev = prevExternalRef.current;
    prevExternalRef.current = externalModelKey;
    if (!externalModelKey) {
      if (prev) {
        setModelFilterId("all");
        setPage(0);
      }
      return;
    }
    const mapped = modelCatalog.keyToId.get(externalModelKey);
    if (mapped !== undefined) {
      setModelFilterId(mapped);
      setPage(0);
    }
  }, [externalModelKey, modelCatalog]);

  const indexed = useMemo(
    () =>
      rows.map((row, index) => {
        const mKey = modelKey(row);
        const display = relayModelDisplay(row.model);
        const providerName = providers[row.provider].name;
        const thinkingKey = thinkingFilterValue(row);
        const scored = myRunMap.get(runScoreKey(row));
        const sourceText = row.ownRun ? "我的挑战" : `匿名组 ${row.group}`;
        const search = `${display} ${providerName} ${row.promptVersion ?? ""} ${thinkingLabel(row.thinkingSetting)} ${row.thinkingChoice ?? ""} ${sourceText} 第 ${row.attempt} 次 ${row.attempt} ${completionTime(row.created)}`.toLocaleLowerCase();
        return {
          row,
          index,
          rowKey: `${row.group ?? "x"}:${row.attempt}:${index}`,
          mKey,
          display,
          providerName,
          thinkingKey,
          scored,
          search,
        };
      }),
    [rows, myRunMap],
  );

  const hasBothSources = useMemo(() => {
    let own = false;
    let anon = false;
    for (const row of rows) {
      if (row.ownRun) own = true;
      else anon = true;
      if (own && anon) return true;
    }
    return false;
  }, [rows]);

  const thinkingOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of indexed) counts.set(item.thinkingKey, (counts.get(item.thinkingKey) ?? 0) + 1);
    return Array.from(counts.entries());
  }, [indexed]);

  const canScore = !!answer || myRuns.length > 0;
  const needAllScores = sort === "score-desc" || sort === "score-asc";

  const lazyPrimaryScores = useMemo(() => {
    if (!needAllScores || !answer) return null;
    const map = new Map<number, number>();
    for (const item of indexed) {
      const known = item.scored?.score ?? item.row.score;
      if (known !== undefined) {
        map.set(item.index, known);
      } else if (item.row.candidates[0]) {
        map.set(
          item.index,
          scoreCandidate(item.row.candidates[0], answer.parts, answer.gps).score,
        );
      }
    }
    return map;
  }, [needAllScores, answer, indexed]);

  const activeModelOption =
    modelFilterId === "all"
      ? undefined
      : modelCatalog.options.find((opt) => opt.id === modelFilterId);
  const activeModelFilterKey = activeModelOption?.key ?? null;

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matched = indexed.filter((item) => {
      if (activeModelFilterKey && item.mKey !== activeModelFilterKey) return false;
      if (sourceFilter === "own" && !item.row.ownRun) return false;
      if (sourceFilter === "anon" && item.row.ownRun) return false;
      if (thinkingFilter !== "all" && item.thinkingKey !== thinkingFilter) return false;
      if (needle && !item.search.includes(needle)) return false;
      return true;
    });
    if (sort === "created-desc") return matched;
    const copy = matched.slice();
    if (sort === "created-asc") copy.reverse();
    else if (sort === "duration-asc")
      copy.sort((a, b) => compareNullableAsc(a.row.durationMs, b.row.durationMs));
    else if (sort === "duration-desc")
      copy.sort((a, b) => compareNullableDesc(a.row.durationMs, b.row.durationMs));
    else if (sort === "score-desc")
      copy.sort((a, b) =>
        compareNullableDesc(
          a.scored?.score ?? a.row.score ?? lazyPrimaryScores?.get(a.index),
          b.scored?.score ?? b.row.score ?? lazyPrimaryScores?.get(b.index),
        ),
      );
    else if (sort === "score-asc")
      copy.sort((a, b) =>
        compareNullableAsc(
          a.scored?.score ?? a.row.score ?? lazyPrimaryScores?.get(a.index),
          b.scored?.score ?? b.row.score ?? lazyPrimaryScores?.get(b.index),
        ),
      );
    return copy;
  }, [
    indexed,
    query,
    activeModelFilterKey,
    sourceFilter,
    thinkingFilter,
    sort,
    lazyPrimaryScores,
  ]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);

  useEffect(() => {
    if (page >= pages) setPage(Math.max(0, pages - 1));
  }, [page, pages]);

  const hasFilter =
    !!query.trim() ||
    modelFilterId !== "all" ||
    sourceFilter !== "all" ||
    thinkingFilter !== "all" ||
    sort !== "created-desc";
  const showToolbar = rows.length > 10 || hasFilter || modelCatalog.options.length > 1 || hasBothSources;

  const resetFilters = () => {
    setQuery("");
    setModelFilterId("all");
    setSourceFilter("all");
    setThinkingFilter("all");
    setSort("created-desc");
    setPage(0);
    onClearExternalModel?.();
  };

  const toggleRow = (key: string) => {
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const goToPage = (next: number) => {
    setPage(next);
    if (pageSize > 10) sectionRef.current?.scrollIntoView({ block: "nearest" });
  };

  const colCount = 3 + (canScore ? 1 : 0) + (answer ? 1 : 0);

  return (
    <div className="photo-history" ref={sectionRef} id="challenge-photo-history">
      <h3>本图识别记录 · {rows.length.toLocaleString()} 次成功</h3>
      <small>
        {sort === "created-desc" ? "按完成时间倒序（北京时间）。" : "已完成自定义排序，时间均为北京时间。"}
        重复调用逐次列出，查看已有结果不新增记录。
        {!answer && "自动评分由服务器按上传者答案计算。"}
      </small>
      {activeModelOption && externalModelKey && (
        <div className="history-active-filter">
          <span>
            正在筛选模型：<strong>{activeModelOption.label}</strong>（
            {activeModelOption.count.toLocaleString()} 条）
          </span>
          <button
            type="button"
            onClick={() => {
              setModelFilterId("all");
              setPage(0);
              onClearExternalModel?.();
            }}
          >
            显示全部模型
          </button>
        </div>
      )}
      {showToolbar && (
        <div className="history-toolbar">
          <label className="history-search">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索本图识别记录"
              placeholder="搜索模型、档位、次数或日期"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
            />
          </label>
          {modelCatalog.options.length > 1 && (
            <label className="history-filter-select">
              模型
              <select
                aria-label="按模型筛选识别记录"
                value={modelFilterId}
                onChange={(event) => {
                  const val = event.target.value;
                  setModelFilterId(val);
                  setPage(0);
                  if (val === "all") onClearExternalModel?.();
                }}
              >
                <option value="all">全部模型 ({rows.length.toLocaleString()})</option>
                {modelCatalog.options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label} ({option.count})
                  </option>
                ))}
              </select>
            </label>
          )}
          {hasBothSources && (
            <label className="history-filter-select">
              来源
              <select
                aria-label="按来源筛选识别记录"
                value={sourceFilter}
                onChange={(event) => {
                  setSourceFilter(event.target.value as "all" | "own" | "anon");
                  setPage(0);
                }}
              >
                <option value="all">全部来源</option>
                <option value="own">我的挑战</option>
                <option value="anon">匿名他组</option>
              </select>
            </label>
          )}
          {thinkingOptions.length > 1 && (
            <label className="history-filter-select">
              档位
              <select
                aria-label="按思考档位筛选识别记录"
                value={thinkingFilter}
                onChange={(event) => {
                  setThinkingFilter(event.target.value);
                  setPage(0);
                }}
              >
                <option value="all">全部档位</option>
                {thinkingOptions.map(([key, count]) => (
                  <option key={key} value={key}>
                    {thinkingFilterDisplay(key)} ({count})
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="history-filter-select">
            排序
            <select
              aria-label="识别记录排序方式"
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as HistorySort);
                setPage(0);
              }}
            >
              <option value="created-desc">完成时间倒序</option>
              <option value="created-asc">完成时间正序</option>
              <option value="duration-asc">耗时最短</option>
              <option value="duration-desc">耗时最长</option>
              {canScore && <option value="score-desc">准确率最高</option>}
              {canScore && <option value="score-asc">准确率最低</option>}
            </select>
          </label>
          {rows.length > 10 && (
            <label className="history-page-size">
              每页
              <select
                aria-label="识别记录每页显示数量"
                value={pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value));
                  setPage(0);
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span className="history-range" aria-live="polite">
            {filtered.length
              ? `${(current * pageSize + 1).toLocaleString()}–${Math.min(
                  (current + 1) * pageSize,
                  filtered.length,
                ).toLocaleString()}`
              : "0"}{" "}
            / {filtered.length.toLocaleString()} 条
          </span>
          {hasFilter && (
            <button type="button" className="history-clear" onClick={resetFilters}>
              <X aria-hidden="true" />
              清空筛选
            </button>
          )}
        </div>
      )}
      <div className="history-table-wrap">
        <table className="history-table">
          <thead>
            <tr>
              <th>模型 / 配置</th>
              <th>耗时</th>
              <th>完成时间</th>
              {canScore && <th>准确率</th>}
              {answer && <th>核对</th>}
            </tr>
          </thead>
          <tbody>
            {visible.length ? (
              visible.flatMap(({ row, index, rowKey, display, providerName, scored }) => {
                const primary = answer
                  ? scoreCandidate(row.candidates[0], answer.parts, answer.gps)
                  : undefined;
                const bestScore =
                  scored?.best ??
                  row.best ??
                  (answer && row.candidates.length > 0
                    ? Math.max(
                        ...row.candidates.map(
                          (cand) => scoreCandidate(cand, answer.parts, answer.gps).score,
                        ),
                      )
                    : undefined);
                const shownScore = scored?.score ?? row.score ?? primary?.score;
                const hitCount = primary?.parts.filter((part) => part.matched).length ?? 0;
                const totalLayers = primary?.parts.length ?? 0;
                const isOpen = expanded.has(rowKey);
                const detailId = `history-detail-${index}`;

                const mainRow = (
                  <tr
                    key={rowKey}
                    className={`history-row${isOpen ? " is-expanded" : ""}`}
                  >
                    <td className="history-col-model">
                      <div className="history-model-title">
                        <strong>{display}</strong>
                        <span className={`history-source-tag${row.ownRun ? "" : " is-anon"}`}>
                          {row.ownRun ? "我的挑战" : `匿名组 ${row.group}`}
                        </span>
                        <span className="history-attempt-tag">第 {row.attempt} 次</span>
                      </div>
                      <small>
                        {providerName}
                        {row.promptVersion ? ` · ${row.promptVersion}` : ""} ·{" "}
                        {thinkingLabel(row.thinkingSetting)}
                        {thinkingReceiptSuffix(
                          row.thinkingChoice ?? row.thinkingRequest,
                          row.thinkingVerified,
                        )}
                      </small>
                    </td>
                    <td className="history-col-duration">{durationText(row.durationMs)}</td>
                    <td className="history-col-time">
                      <CompletedAt stamp={row.created} />
                    </td>
                    {canScore && (
                      <td className="history-col-score">
                        {shownScore !== undefined ? (
                          <>
                            <b>{percentage(shownScore)}</b>
                            <small>
                              {bestScore !== undefined ? `最佳 ${percentage(bestScore)}` : ""}
                              {totalLayers > 0
                                ? `${bestScore !== undefined ? " · " : ""}地址 ${hitCount}/${totalLayers}`
                                : ""}
                            </small>
                          </>
                        ) : (
                          <small>—</small>
                        )}
                      </td>
                    )}
                    {answer && (
                      <td className="history-col-actions">
                        <div className="history-row-actions">
                          {primary && (
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              aria-controls={detailId}
                              onClick={() => toggleRow(rowKey)}
                            >
                              {isOpen ? "收起明细" : "逐层明细"}
                              <ChevronDown aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="compare-location"
                            onClick={() => compare(index)}
                          >
                            对照位置
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                );

                if (!isOpen || !primary) return [mainRow];

                return [
                  mainRow,
                  <tr key={`${rowKey}:detail`} id={detailId} className="history-detail-row">
                    <td colSpan={colCount}>
                      <div className="history-layer-list">
                        {primary.parts.map((part, i) => {
                          const status = part.matched ? "hit" : part.guessed ? "miss" : "blank";
                          const text = part.matched ? "命中" : part.guessed ? "未命中" : "未识别";
                          return (
                            <span
                              key={i}
                              className={`history-layer-chip${
                                status === "hit"
                                  ? " is-hit"
                                  : status === "miss"
                                    ? " is-miss"
                                    : ""
                              }`}
                            >
                              第 {i + 1} 层：{text}
                            </span>
                          );
                        })}
                      </div>
                      {hidden ? (
                        <small>
                          位置已隐藏，仅显示逐层命中状态；点击上方“显示位置对照”可查看距离与坐标明细。
                        </small>
                      ) : (
                        <ScoreBreakdown result={primary} hasGPS={!!answer?.gps} />
                      )}
                    </td>
                  </tr>,
                ];
              })
            ) : (
              <tr className="history-empty-tr">
                <td colSpan={colCount} className="history-table-empty">
                  没有匹配的识别记录。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <HistoryPager
        entity="本图识别记录"
        page={current}
        pages={pages}
        total={filtered.length}
        pageSize={pageSize}
        onPage={goToPage}
      />
    </div>
  );
}

export type { PhotoScores };
