import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, MapPin, ScanSearch, Search, X } from "lucide-react";
import { providers } from "../server/catalog";
import { modelKey } from "../server/metrics";
import { addressLabels } from "../server/predictions";
import { thinkingText } from "../server/thinking";
import { relayModelDisplay } from "./relay";
import { levels } from "./address";
import { completionTime, durationText, percentage, type PhotoAnswer, type RunScore, type Score } from "./api";
import { formatGPS } from "./geocoding";
import { ScoreBreakdown } from "./LocationTools";
import { scoreCandidate, type GuessedPart, type Coordinates } from "./scoring";
import "./location-comparison.css";

// Render saved values locally. In particular, do not load map tiles, look up
// missing addresses or turn the private coordinates into external links.
function LocationCard({ parts, gps, prediction = false }: {
  parts: GuessedPart[];
  gps?: Coordinates | null;
  prediction?: boolean;
}) {
  const fields = parts.filter((part) => part.value.trim());
  const absent = prediction ? "模型未提供" : "保存时未填写";
  return (
    <section className={prediction ? "location-guess" : "location-truth"}>
      <h4>{prediction ? <ScanSearch /> : <MapPin />}{prediction ? "模型预测拍摄位置" : "真实拍摄位置"}</h4>
      <dl>
        {fields.length ? fields.map(({label, value}, i) => (
          <div key={i}>
            <dt>{(prediction && levels[addressLabels.indexOf(label)]) || label || "地址"}</dt>
            <dd>{value}</dd>
          </div>
        )) : <div><dt>地址</dt><dd>{absent}</dd></div>}
        <div className="location-coordinates"><dt>GPS</dt><dd>{gps ? formatGPS(gps) : absent}</dd></div>
      </dl>
    </section>
  );
}

function CandidateComparison({answer, row}: {answer: PhotoAnswer; row: Score}) {
  const [index, setIndex] = useState(0);
  const prediction = scoreCandidate(row.candidates[index], answer.parts, answer.gps);
  return (
    <>
      <div className="location-options">
        {row.candidates.map((_, i) => (
          <button key={i} type="button" aria-pressed={i === index} onClick={() => setIndex(i)}>
            {i === 0 ? "首选" : `备选 ${i}`}
          </button>
        ))}
        <small>模型信心 {percentage(prediction.confidence * 100)} · 仅首选计入排名</small>
      </div>
      <div className="location-pair">
        <LocationCard {...answer} />
        <LocationCard prediction parts={prediction.address} gps={prediction.gps} />
      </div>
      <div className="location-verdict">
        <strong>{index === 0 ? "首选得分" : "备选参考分"} {percentage(prediction.score)}</strong>
        {prediction.parts.length > 0 && <span>地址命中 {prediction.parts.filter(p => p.matched).length} / {prediction.parts.length} 层</span>}
        <ScoreBreakdown result={prediction} hasGPS={!!answer.gps} showCoordinates={false} />
      </div>
      {prediction.reasoning && <p className="location-clues">模型依据：{prediction.reasoning}</p>}
    </>
  );
}

/** Opaque local filter keys so raw relayv1 IDs/hashes never enter DOM attributes. */
function buildModelOptions(rows: Score[]) {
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
  let ordinal = 0;
  for (const [key, info] of counts) {
    const display = relayModelDisplay(info.model);
    const siblings = byDisplay.get(display)!;
    const dupIndex = siblings.length > 1 ? siblings.indexOf(key) + 1 : 0;
    const label = dupIndex
      ? `${display} · ${providers[info.provider].name}（配置 ${dupIndex}）`
      : `${display} · ${providers[info.provider].name}`;
    options.push({ id: String(ordinal++), key, label, count: info.count });
  }
  options.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"));
  return options;
}

export function LocationComparison({answer, rows, selected, choose, myRuns = [], compareToken = 0}: {
  answer: PhotoAnswer;
  rows: Score[];
  selected: number;
  choose: (index: number) => void;
  myRuns?: RunScore[];
  compareToken?: number;
}) {
  const row = rows[selected];
  const [query, setQuery] = useState("");
  const [modelFilterId, setModelFilterId] = useState("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | "own" | "anon">("all");
  const [page, setPage] = useState(0);
  const [jumpDraft, setJumpDraft] = useState("1");
  const pageSize = 10;

  const myRunMap = useMemo(() => {
    const map = new Map<string, RunScore>();
    for (const run of myRuns) map.set(`${run.provider}\0${run.model}\0${run.attempt}`, run);
    return map;
  }, [myRuns]);

  const modelOptions = useMemo(() => buildModelOptions(rows), [rows]);
  const hasBothSources = useMemo(() => {
    let own = false;
    let anon = false;
    for (const item of rows) {
      if (item.ownRun) own = true;
      else anon = true;
      if (own && anon) return true;
    }
    return false;
  }, [rows]);

  // Precompute searchable text once per rows change so typing over 1,000 rows stays instant.
  const indexed = useMemo(() => rows.map((item, index) => {
    const display = relayModelDisplay(item.model);
    const providerName = providers[item.provider].name;
    const sourceText = item.ownRun ? "我的挑战" : `匿名组 ${item.group}`;
    const timeText = completionTime(item.created);
    const thinkingLabel = thinkingText(item.thinkingSetting as Parameters<typeof thinkingText>[0]);
    return {
      item,
      index,
      mKey: modelKey(item),
      display,
      providerName,
      sourceText,
      timeText,
      search: `${display} ${providerName} ${sourceText} 第 ${item.attempt} 次 ${item.attempt} ${timeText} ${thinkingLabel} ${item.thinkingChoice ?? ""}`.toLocaleLowerCase(),
    };
  }), [rows]);

  const activeModelKey = useMemo(
    () => (modelFilterId === "all" ? null : modelOptions.find((opt) => opt.id === modelFilterId)?.key ?? null),
    [modelFilterId, modelOptions],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return indexed.filter((entry) => {
      if (activeModelKey && entry.mKey !== activeModelKey) return false;
      if (sourceFilter === "own" && !entry.item.ownRun) return false;
      if (sourceFilter === "anon" && entry.item.ownRun) return false;
      if (needle && !entry.search.includes(needle)) return false;
      return true;
    });
  }, [indexed, query, activeModelKey, sourceFilter]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * pageSize, (current + 1) * pageSize);

  // Sync the selector page whenever `selected` changes (for example from PhotoHistory's "对照位置").
  useEffect(() => {
    if (!rows.length) return;
    const pos = filtered.findIndex((entry) => entry.index === selected);
    if (pos >= 0) {
      setPage(Math.floor(pos / pageSize));
    } else if (selected >= 0 && selected < rows.length) {
      setQuery("");
      setModelFilterId("all");
      setSourceFilter("all");
      setPage(Math.floor(selected / pageSize));
    }
    // Intentionally react to external selection/compare clicks only, not manual filter edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, compareToken]);

  useEffect(() => {
    if (page >= pages) setPage(Math.max(0, pages - 1));
  }, [page, pages]);

  useEffect(() => {
    setJumpDraft(String(current + 1));
  }, [current]);

  const selectedFilteredPos = filtered.findIndex((entry) => entry.index === selected);
  const selectedVisible = visible.some((entry) => entry.index === selected);
  const hasFilter = !!query.trim() || modelFilterId !== "all" || sourceFilter !== "all";
  const showFilters = rows.length > pageSize || modelOptions.length > 1 || hasBothSources || hasFilter;

  const stepWithin = (delta: -1 | 1) => {
    if (!filtered.length) return;
    if (selectedFilteredPos >= 0) {
      const nextPos = selectedFilteredPos + delta;
      if (nextPos >= 0 && nextPos < filtered.length) choose(filtered[nextPos].index);
      return;
    }
    choose(delta > 0 ? filtered[0].index : filtered[filtered.length - 1].index);
  };

  const resetFilters = () => {
    setQuery("");
    setModelFilterId("all");
    setSourceFilter("all");
    setPage(Math.floor(selected / pageSize));
  };

  const submitJump = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = Number.parseInt(jumpDraft.trim(), 10);
    if (!Number.isFinite(parsed)) {
      setJumpDraft(String(current + 1));
      return;
    }
    const clamped = Math.min(pages, Math.max(1, parsed));
    setJumpDraft(String(clamped));
    setPage(clamped - 1);
  };

  return (
    <div className="location-comparison" translate="no">
      {row && <div className="location-record-browser">
        <div className="location-record-top">
          <div className="location-record-meta">
            <strong>识别记录</strong>
            <small>
              {filtered.length
                ? `${(current * pageSize + 1).toLocaleString()}–${Math.min((current + 1) * pageSize, filtered.length).toLocaleString()} / ${filtered.length.toLocaleString()} 条`
                : "0 条匹配"}
            </small>
          </div>
          {showFilters && (
            <div className="location-record-filters">
              <label className="location-record-search">
                <Search aria-hidden="true"/>
                <input
                  type="search"
                  aria-label="搜索位置对照记录"
                  placeholder="搜索模型、档位、次数或日期"
                  value={query}
                  onChange={event => {
                    setQuery(event.currentTarget.value);
                    setPage(0);
                  }}
                />
              </label>
              {modelOptions.length > 1 && (
                <select
                  aria-label="按模型筛选位置对照记录"
                  value={modelFilterId}
                  onChange={event => {
                    setModelFilterId(event.currentTarget.value);
                    setPage(0);
                  }}
                >
                  <option value="all">全部模型 ({rows.length.toLocaleString()})</option>
                  {modelOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label} ({option.count})
                    </option>
                  ))}
                </select>
              )}
              {hasBothSources && (
                <select
                  aria-label="按来源筛选位置对照记录"
                  value={sourceFilter}
                  onChange={event => {
                    setSourceFilter(event.currentTarget.value as "all" | "own" | "anon");
                    setPage(0);
                  }}
                >
                  <option value="all">全部来源</option>
                  <option value="own">我的挑战</option>
                  <option value="anon">匿名他组</option>
                </select>
              )}
              {hasFilter && (
                <button type="button" className="location-record-reset" onClick={resetFilters}>
                  <X aria-hidden="true" />
                  清空
                </button>
              )}
            </div>
          )}
          <div className="location-record-steppers">
            <button
              type="button"
              disabled={selectedFilteredPos === 0 || !filtered.length}
              aria-label="上一条对照记录"
              onClick={() => stepWithin(-1)}
            >
              <ChevronLeft aria-hidden="true" />
              上一条
            </button>
            <button
              type="button"
              disabled={selectedFilteredPos >= filtered.length - 1 || !filtered.length}
              aria-label="下一条对照记录"
              onClick={() => stepWithin(1)}
            >
              下一条
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="location-record-bottom">
          <select
            className="location-record-select"
            aria-label="选择位置对照记录"
            value={selectedVisible ? selected : ""}
            onChange={event => {
              if (event.currentTarget.value !== "") choose(Number(event.currentTarget.value));
            }}
          >
            {!filtered.length && <option value="">没有匹配记录</option>}
            {filtered.length > 0 && !selectedVisible && (
              <option value="">选择当前页中的记录…</option>
            )}
            {visible.map(({item: r, index: i, display, providerName, sourceText, timeText}) => {
              const score =
                myRunMap.get(`${r.provider}\0${r.model}\0${r.attempt}`)?.score ??
                r.score ??
                (r.candidates[0] ? scoreCandidate(r.candidates[0], answer.parts, answer.gps).score : undefined);
              return (
                <option key={`${r.group}:${r.attempt}:${i}`} value={i}>
                  {display} · {providerName} · {sourceText} · 第 {r.attempt} 次 · {durationText(r.durationMs)}
                  {score !== undefined ? ` · ${percentage(score)}` : ""} · {timeText}
                </option>
              );
            })}
          </select>
          {pages > 1 && (
            <nav className="location-record-pager" aria-label="位置对照记录分页">
              <button
                type="button"
                aria-label="上一页位置对照记录"
                disabled={current === 0}
                onClick={() => setPage(current - 1)}
              >
                <ChevronLeft />
              </button>
              <span>第 {current + 1} / {pages} 页</span>
              <button
                type="button"
                aria-label="下一页位置对照记录"
                disabled={current + 1 >= pages}
                onClick={() => setPage(current + 1)}
              >
                <ChevronRight />
              </button>
              {pages > 2 && (
                <form className="location-record-jump" onSubmit={submitJump}>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="跳转位置对照记录页码"
                    value={jumpDraft}
                    onChange={event => setJumpDraft(event.currentTarget.value.replace(/[^\d]/g, ""))}
                  />
                  <button type="submit">跳转</button>
                </form>
              )}
            </nav>
          )}
        </div>
        {!selectedVisible && filtered.length > 0 && (
          <button
            className="location-record-current"
            type="button"
            onClick={() => {
              if (selectedFilteredPos >= 0) {
                setPage(Math.floor(selectedFilteredPos / pageSize));
              } else {
                resetFilters();
              }
            }}
          >
            返回当前正在对照的记录
          </button>
        )}
      </div>}
      {row ? <CandidateComparison key={selected} answer={answer} row={row} /> : (
        <div className="location-pair">
          <LocationCard {...answer} />
          <section className="location-guess">
            <h4><ScanSearch />模型预测拍摄位置</h4>
            <p>暂无预测。完成一次照片挑战后，就能在这里对照拍摄地址和 GPS 坐标。</p>
          </section>
        </div>
      )}
      <small>真实拍摄位置来自上传者保存的答案，仅照片主人可见。预测目标为拍摄时的地址与 WGS84 GPS（纬度在前、经度在后），而非画面中被拍到的远方景物。</small>
    </div>
  );
}
