import { useEffect, useState, useSyncExternalStore } from "react";
import {
  ArrowRight,
  Check,
  CircleAlert,
  Eye,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type { Member } from "./api";
import { completionTime, durationText, percentage } from "./api";
import { providers } from "../server/catalog";
import { thinkingText } from "../server/thinking";
import { relayModelDisplay } from "./relay";
import { reasoningReceipt, thinkingReceiptSuffix } from "./analysis";
import {
  batchHasLive,
  batchProgressText,
  batchStatus,
  cancelAllActiveRuns,
  cancelBatch,
  clearAllRuns,
  clearBatch,
  detectBatchHasNoPass,
  getBatchStats,
  getRunBatches,
  getRunCounts,
  getRunSnapshot,
  isDuplicateCandidateSummary,
  isRunAuthLost,
  isRunStorageUsable,
  loadRunResult,
  retryRun,
  resumeRuns,
  rowHasNoPassingProtocol,
  RUN_BATCH_STATUS_TEXT,
  RUN_KIND_TEXT,
  RUN_STATUS_TEXT,
  subscribeRuns,
  type RunBatch,
  type RunResultView,
  type RunStatus,
} from "./testRuns";
import "./test-runs.css";

type ViewEntry = {
  loading?: boolean;
  view?: RunResultView;
};

function confidenceText(value: number): string {
  const pct = value <= 1 ? value * 100 : value;
  return `${Math.round(pct)}%`;
}

export function TestRuns({
  user,
  login,
}: {
  user: Member | null;
  login: () => void;
}) {
  const snapshot = useSyncExternalStore(subscribeRuns, getRunSnapshot, getRunSnapshot);
  const batches = getRunBatches();
  const counts = getRunCounts();
  const storageUsable = isRunStorageUsable();
  const authLost = isRunAuthLost();
  const [views, setViews] = useState<Record<string, ViewEntry>>({});
  const activeCount = counts.running + counts.pending;
  const endedBatchCount = batches.filter((batch) => !batchHasLive(batch)).length;

  useEffect(() => {
    resumeRuns();
    const onVisible = () => {
      if (document.visibilityState === "visible") resumeRuns();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // Never let a previous account's on-demand model detail linger in memory.
  useEffect(() => {
    setViews({});
  }, [user?.id]);
  useEffect(() => {
    if (authLost) setViews({});
  }, [authLost]);

  void snapshot;

  async function toggleView(id: string) {
    if (views[id]?.loading) return;
    if (views[id]?.view) {
      setViews((old) => {
        const next = { ...old };
        delete next[id];
        return next;
      });
      return;
    }
    setViews((old) => ({ ...old, [id]: { loading: true } }));
    const view = await loadRunResult(id);
    setViews((old) => ({ ...old, [id]: { view } }));
  }

  function refreshAll() {
    for (const batch of batches) {
      for (const row of batch.rows) {
        if (row.status === "running" || row.status === "interrupted") void retryRun(row.id);
      }
    }
  }

  async function clearEverything() {
    setViews({});
    await clearAllRuns();
  }

  async function clearOne(batchId: string) {
    setViews({});
    await clearBatch(batchId);
  }

  function showBatch(batch: RunBatch) {
    const status: RunStatus = batchStatus(batch);
    const stats = getBatchStats(batch);
    const percent = stats.total > 0 ? Math.round((stats.ended / stats.total) * 100) : 0;
    const isLive = batchHasLive(batch);
    const noPassDetect = status === "succeeded" && detectBatchHasNoPass(batch);
    const liveIds = batch.rows
      .filter((row) => row.status === "pending" || row.status === "running")
      .map((row) => row.id);
    return (
      <article
        key={batch.id}
        className={`test-run-batch test-run-batch-${status}`}
        data-testid="test-run-batch"
        data-batch-id={batch.id}
        data-kind={batch.kind}
        data-status={status}
      >
        <div className="test-run-batch-head">
          <div className="test-run-batch-info">
            <div className="test-run-batch-title">
              <span className="test-run-kind">{RUN_KIND_TEXT[batch.kind]}</span>
              <span
                className={`test-run-badge${noPassDetect ? " test-run-badge-warn" : ""}`}
                data-testid="test-run-badge"
              >
                {noPassDetect ? "检测已完成 · 无通过项" : RUN_BATCH_STATUS_TEXT[status]}
              </span>
              <time className="test-run-time" dateTime={new Date(batch.createdAt).toISOString()}>
                {completionTime(batch.createdAt)}
              </time>
            </div>
            <div
              className="test-run-progressbar"
              role="progressbar"
              aria-label="本批进度"
              aria-valuemin={0}
              aria-valuemax={stats.total}
              aria-valuenow={stats.ended}
              aria-valuetext={`已结束 ${stats.ended} / ${stats.total} 项`}
              data-testid="test-run-progress"
            >
              <span style={{ width: `${percent}%` }} />
            </div>
            <p className="test-run-progress" data-testid="test-run-progress-text">
              {batchProgressText(batch)}
            </p>
          </div>
          <div className="test-run-batch-actions">
            <button
              type="button"
              className="test-run-action"
              data-testid="test-run-cancel-batch"
              disabled={liveIds.length === 0}
              onClick={() => cancelBatch(liveIds)}
            >
              取消本批
            </button>
            <button
              type="button"
              className="test-run-action"
              data-testid="test-run-clear-batch"
              disabled={isLive}
              title={isLive ? "请先取消本批中仍在进行的测试" : undefined}
              onClick={() => void clearOne(batch.id)}
            >
              清除
            </button>
          </div>
        </div>
        {batch.photoId && (
          <a className="test-run-challenge-link" href={`#photo/${batch.photoId}`}>
            回到挑战照片
          </a>
        )}
        <ul className="test-run-rows">
          {batch.rows.map((row) => {
            const view = views[row.id];
            const isLive = row.status === "pending" || row.status === "running";
            const noProtocolPass =
              batch.kind === "detect" && row.status === "succeeded" && rowHasNoPassingProtocol(row);
            const modelLabel = relayModelDisplay(row.model);
            return (
              <li
                key={row.id}
                className={`test-run-row test-run-row-${row.status}`}
                data-testid="test-run-row"
                data-run-id={row.id}
                data-status={row.status}
                data-provider={row.provider}
                data-model={modelLabel}
              >
                <div className="test-run-row-main">
                  <div className="test-run-row-title">
                    <span className="test-run-provider">
                      {providers[row.provider]?.name ?? row.provider}
                    </span>
                    <span className="test-run-model-name">{modelLabel}</span>
                    <span
                      className={`test-run-status${noProtocolPass ? " test-run-status-warn" : ""}`}
                      data-testid="test-run-status"
                    >
                      {noProtocolPass ? "检测已完成 · 无通过项" : RUN_STATUS_TEXT[row.status]}
                    </span>
                  </div>
                  <div className="test-run-row-meta">
                    {row.status === "succeeded" && typeof row.durationMs === "number" && (
                      <span className="test-run-duration">耗时 {durationText(row.durationMs)}</span>
                    )}
                    {row.status === "succeeded" &&
                      (row.thinkingSetting || row.evidence || row.thinkingVerified !== undefined) && (() => {
                        const thinkingSuffix = thinkingReceiptSuffix(row.thinkingRequest, row.thinkingVerified);
                        const evidenceText = reasoningReceipt(row.evidence, row.thinkingSetting);
                        const text = row.thinkingSetting
                          ? `${thinkingText(row.thinkingSetting as Parameters<typeof thinkingText>[0])}${thinkingSuffix}${evidenceText}`
                          : `${thinkingSuffix}${evidenceText}`.replace(/^ · /, "");
                        return text ? (
                          <span className="test-run-thinking">{text}</span>
                        ) : null;
                      })()}
                    {row.status === "succeeded" &&
                      row.protocolResults?.map((item) => (
                        <span
                          key={item.protocol}
                          className={`test-run-protocol ${item.ok ? "is-ok" : "is-fail"}`}
                          data-testid="test-run-protocol"
                          data-protocol={item.protocol}
                          data-ok={item.ok ? "true" : "false"}
                        >
                          {item.protocol === "chat" ? "Chat" : "Responses"} {item.ok ? "通过" : "失败"} ·{" "}
                          {durationText(item.durationMs)}
                        </span>
                      ))}
                    {row.status === "succeeded" && row.candidateCount !== undefined && (
                      <span className="test-run-candidates">候选 {row.candidateCount} 个地点</span>
                    )}
                    {typeof row.score === "number" && (
                      <span className="test-run-score">得分 {percentage(row.score)}</span>
                    )}
                    {typeof row.best === "number" && (
                      <span className="test-run-best">最佳候选 {percentage(row.best)}</span>
                    )}
                    {batch.kind === "challenge" && row.recorded !== undefined && (
                      <span className="test-run-recorded">
                        {row.remote === false
                          ? "复用已有结果，未重复调用"
                          : row.recorded
                            ? "已记录本次结果"
                            : "未记录本次结果"}
                      </span>
                    )}
                    {row.summary && !row.protocolResults && (
                      <span
                        className={`test-run-summary${
                          isDuplicateCandidateSummary(row) ? " test-run-summary-duplicate" : ""
                        }`}
                        aria-hidden={isDuplicateCandidateSummary(row) ? "true" : undefined}
                      >
                        {row.summary}
                      </span>
                    )}
                  </div>
                </div>
                <div className="test-run-row-actions">
                  {isLive && (
                    <button
                      type="button"
                      className="test-run-action test-run-cancel"
                      data-testid="test-run-cancel"
                      onClick={() => cancelBatch([row.id])}
                    >
                      取消
                    </button>
                  )}
                  {row.status === "succeeded" && row.remote !== false && (
                    <button
                      type="button"
                      className="test-run-action test-run-view-button"
                      data-testid="test-run-view"
                      onClick={() => void toggleView(row.id)}
                    >
                      <Eye />
                      {view?.view ? "收起模型返回" : "查看模型返回"}
                    </button>
                  )}
                </div>
                {view?.loading && (
                  <p className="test-run-result-loading" data-testid="test-run-result-loading" role="status">
                    <LoaderCircle />
                    正在读取模型返回…
                  </p>
                )}
                {view?.view && (
                  <div className="test-run-result" data-testid="test-run-result">
                    <p className="test-run-result-message">
                      {view.view.ok ? <Check /> : <CircleAlert />}
                      {view.view.message}
                    </p>
                    {view.view.candidates.length > 0 && (
                      <ol className="test-run-result-list">
                        {view.view.candidates.map((candidate, index) => (
                          <li key={index} className="test-run-result-item">
                            <div className="test-run-result-name">
                              <span className="test-run-result-rank">{index + 1}</span>
                              {candidate.name}
                            </div>
                            <div className="test-run-result-meta">
                              {candidate.confidence !== undefined && (
                                <span>模型自评信心 {confidenceText(candidate.confidence)}</span>
                              )}
                              {candidate.hasGps && <span>模型返回含坐标</span>}
                            </div>
                            {candidate.reasoning && (
                              <p className="test-run-result-reasoning">{candidate.reasoning}</p>
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                    {view.view.protocols && view.view.protocols.length > 0 && (
                      <ul className="test-run-result-protocols" data-testid="test-run-result-protocols">
                        {view.view.protocols.map((item) => (
                          <li key={item.protocol} data-protocol={item.protocol} data-ok={item.ok ? "true" : "false"}>
                            {item.protocol === "chat" ? "Chat" : "Responses"} {item.ok ? "通过" : "失败"} ·{" "}
                            {durationText(item.durationMs)}
                          </li>
                        ))}
                      </ul>
                    )}
                    {view.view.photoId && (
                      <a className="test-run-challenge-link" href={`#photo/${view.view.photoId}`}>
                        回到挑战照片
                      </a>
                    )}
                    <p className="test-run-result-note">以上为模型当时的输出，不是标准答案，也不会写入本机记录。</p>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </article>
    );
  }

  return (
    <section
      id="test-runs-page"
      className="subpage test-runs-page"
      data-testid="test-runs-page"
      aria-labelledby="test-runs-title"
    >
      <div className="head test-runs-head">
        <div className="test-runs-heading">
          <p className="test-runs-eyebrow">本机 · 当前标签页</p>
          <h1 id="test-runs-title">
            <ShieldCheck />
            测试记录
          </h1>
        </div>
        <div className="test-runs-actions">
          {user && (
            <button
              type="button"
              className="reset"
              data-testid="test-run-refresh"
              onClick={refreshAll}
            >
              <RefreshCw />
              刷新状态
            </button>
          )}
          {user && activeCount > 0 && (
            <button
              type="button"
              className="reset test-runs-danger"
              data-testid="test-run-cancel-all"
              onClick={() => cancelAllActiveRuns()}
            >
              取消全部进行中
            </button>
          )}
          {user && endedBatchCount > 0 && (
            <button
              type="button"
              className="reset test-runs-danger"
              data-testid="test-run-clear-all"
              disabled={activeCount > 0}
              title={activeCount > 0 ? "请先取消仍在进行的测试，再清除已结束的批次" : undefined}
              onClick={() => void clearEverything()}
            >
              <Trash2 />
              清除全部
            </button>
          )}
          <a className="test-runs-back" href="#home">
            继续推理
            <ArrowRight />
          </a>
        </div>
      </div>

      <p className="test-runs-lead">
        这里显示本标签页最近的模型调用摘要，按账号分开保存。退出登录或切换账号会清除。单次模型调用最长约 60 分钟；服务端临时记录保留约 70 分钟，刷新后可回看。
      </p>

      {!storageUsable && (
        <p className="test-runs-storage-warning" data-testid="test-run-storage-warning" role="status">
          <CircleAlert />
          浏览器禁用了会话存储：记录只保留在本页内存，刷新页面后会丢失。
        </p>
      )}
      {user && authLost && (
        <p className="test-runs-storage-warning" data-testid="test-run-auth-warning" role="alert">
          <CircleAlert />
          登录状态已失效。请重新登录后再点「刷新状态」。
        </p>
      )}
      {user && counts.running > 0 && (
        <p className="test-runs-running-note" data-testid="test-run-running-note">
          <LoaderCircle />
          有 {counts.running} 个测试任务在后台继续，页面会自动刷新状态。
        </p>
      )}

      <details className="test-runs-help">
        <summary>状态说明</summary>
        <ul>
          <li>等待发送、未发送：请求还没有发出，不会计费。</li>
          <li>正在运行：请求已发出，页面会自动更新进度。</li>
          <li>已中断：服务端已查不到这条记录（约 70 分钟后过期）。</li>
          <li>刷新或离开页面不会取消任务；点「取消」才会通知服务端。</li>
        </ul>
      </details>

      {!user ? (
        <div className="panel test-runs-guest" data-testid="test-run-guest">
          <h2>登录后查看测试记录</h2>
          <p>测试记录属于账号私有数据。登录后会读取这个标签页里属于该账号的记录。</p>
          <button type="button" className="solid" data-testid="test-run-login" onClick={login}>
            去登录
          </button>
        </div>
      ) : batches.length === 0 ? (
        <div className="panel test-runs-empty" data-testid="test-run-empty">
          {storageUsable ? (
            <>
              <h2>还没有测试记录</h2>
              <p>在首页或挑战页发起模型推理后，这里会出现每个模型的进度和结果摘要。</p>
            </>
          ) : (
            <>
              <h2>无法读取测试记录</h2>
              <p>当前浏览器禁用了会话存储，无法确认这个标签页里是否有旧记录。</p>
            </>
          )}
          <a className="solid" href="#home">
            去发起推理
          </a>
        </div>
      ) : (
        <ol className="test-runs-list" data-testid="test-runs-list">
          {batches.map(showBatch)}
        </ol>
      )}

      <div className="test-runs-notes">
        <p>
          <strong>只在此标签页：</strong>
          最多约 50 批、24 小时，关闭标签页即消失；只记服务商、模型、状态、时间、耗时、思考档和数字分数，不保存照片、文件名、候选地址、坐标、推理内容、答案、Key、URL、协议配置或原始错误。
        </p>
        <p>
          <strong>刷新不会重发：</strong>
          已发出的请求不会因刷新或离开页面而取消，也不会重发；只有点「取消」才通知服务端。
        </p>
        <p>
          <strong>「查看模型返回」：</strong>
          仅从服务端约 70 分钟的私有过期记录里按需读取（只有候选数量等脱敏摘要，不含地址、坐标或推理），不写入本机存储，也不是标准答案。
        </p>
      </div>
    </section>
  );
}

export default TestRuns;
