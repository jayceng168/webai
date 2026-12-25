import { useEffect, useRef, useState } from "react";
import { validModelName, type ProviderSettings } from "../server/catalog";
import type { Model } from "./analysis";
import { api, message } from "./api";
import {
  effectiveRelayProtocol,
  normalizeRelayBaseSafe,
  relayDetectMatch,
  relayDetectSignature,
  relayProtocolLabel,
  relayRequestHeaders,
  type RelayDetectResponse,
  type RelayProtocol,
} from "./relay";
import {
  beginBatch,
  cancelBatch,
  endBatch,
  failRun,
  finishRun,
  startRun,
} from "./testRuns";

function detectDuration(ms: number): string {
  const value = Number(ms);
  return Number.isFinite(value) && value >= 0 ? `${Math.round(value)} ms` : "耗时未知";
}

function detectRunSummary(response: RelayDetectResponse): string {
  const results = response.results ?? [];
  if (!results.length) return "未返回检测结果";
  return results
    .map((result) => {
      const short = result.protocol === "chat" ? "Chat" : "Responses";
      return `${short} ${result.ok ? "通过" : "失败"}`;
    })
    .join(" · ")
    .slice(0, 80);
}

function outcomeText(response: RelayDetectResponse, current: RelayProtocol): string {
  const passed = new Set(
    (response.results ?? []).filter((result) => result.ok).map((result) => result.protocol),
  );
  if (passed.size === 1) {
    const [only] = passed;
    const label = relayProtocolLabel(only as RelayProtocol);
    return current === only
      ? `已自动选择 ${label} 作为当前中转协议。`
      : `只有一个协议通过（${label}）；当前仍为 ${relayProtocolLabel(current)}，可手动选择 ${label}。`;
  }
  if (passed.size >= 2)
    return `两种协议均可用，已保留当前选择：${relayProtocolLabel(current)}。`;
  return `两种协议均未通过，已保留当前选择：${relayProtocolLabel(current)}。`;
}

/**
 * Opt-in protocol detection shared by the home page and saved-photo
 * challenge. The first button only opens the disclosure; the request is sent
 * only after the separate explicit confirmation button.
 */
export function ProtocolDetection({
  item,
  loading,
  config,
  onProtocol,
  onBusy,
}: {
  item: Model;
  loading: boolean;
  config?: ProviderSettings["compatible"];
  onProtocol: (protocol: RelayProtocol) => void;
  onBusy?: (busy: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [response, setResponse] = useState<RelayDetectResponse | null>(null);
  const controller = useRef<AbortController | null>(null);
  const runIds = useRef<string[]>([]);
  const signature = relayDetectSignature(item);
  const signatureRef = useRef(signature);
  const applyProtocol = useRef(onProtocol);
  applyProtocol.current = onProtocol;
  const notifyBusy = useRef(onBusy);
  notifyBusy.current = onBusy;
  const currentProtocol = effectiveRelayProtocol(item);
  const protocolRef = useRef(currentProtocol);

  // Changing the receiver, credential, provider or model invalidates a
  // discovery. A protocol change (including the automatic match) does not.
  useEffect(() => {
    if (signatureRef.current === signature) return;
    signatureRef.current = signature;
    controller.current?.abort();
    controller.current = null;
    runIds.current = [];
    setBusy(false);
    setError("");
    setResponse(null);
  }, [signature]);

  useEffect(() => {
    notifyBusy.current?.(busy);
  }, [busy]);

  useEffect(
    () => () => {
      notifyBusy.current?.(false);
      controller.current?.abort();
    },
    [],
  );

  // A manual protocol change while a request is in flight must invalidate its
  // late result. The automatic match's own protocol change happens after
  // busy is cleared, so it is not treated as an external change.
  useEffect(() => {
    if (protocolRef.current === currentProtocol) return;
    protocolRef.current = currentProtocol;
    if (!busy) return;
    controller.current?.abort();
    controller.current = null;
    runIds.current = [];
    setBusy(false);
    setResponse(null);
    setError("协议已更改，本次协议检测已取消。");
  }, [currentProtocol, busy]);

  // If a formal inference starts anyway, cancel any late detection result so
  // it cannot rewrite the selected protocol mid-run.
  useEffect(() => {
    if (!loading || !busy) return;
    controller.current?.abort();
    controller.current = null;
    runIds.current = [];
    setBusy(false);
    setResponse(null);
    setError("已开始正式推理，尚未完成的协议检测已取消。");
  }, [loading, busy]);

  function cancelDetection() {
    if (runIds.current.length) cancelBatch(runIds.current);
    controller.current?.abort();
    controller.current = null;
    runIds.current = [];
    setBusy(false);
    setResponse(null);
    setError("已取消协议检测。");
  }

  async function detect() {
    if (loading || busy) return;
    const model = item.model.trim();
    if (!model)
      return setError(
        "请先在上方选择模型。若下拉没有可用型号，请展开下方「高级工具：模型目录与型号预检」，读取服务商模型目录后再选型。",
      );
    if (!validModelName.test(model))
      return setError("请先选择有效的模型名称。");
    const rawBase = item.baseUrl?.trim() || "";
    if (rawBase) {
      const checked = normalizeRelayBaseSafe(rawBase);
      if (!checked.base)
        return setError(
          "中转接收端地址格式无效：仅支持 HTTPS 或本机回环 HTTP，不能包含账号、查询参数或片段。",
        );
    } else if (!config?.host) {
      return setError("请先填写第三方中转接收端地址，或等待站点默认配置。");
    }
    const key = item.key.trim();
    if (rawBase && !key)
      return setError("填写中转地址后，还需要填写该中转站自己的 API Key。");
    if (!key && !config?.configured)
      return setError("请填写第三方中转的 API Key，或等待站点默认配置。");
    if (key.length > 8192 || /[^!-~]/.test(key))
      return setError("请检查 API Key 格式。");

    const sentProtocol = effectiveRelayProtocol(item);
    setBusy(true);
    setError("");
    setResponse(null);
    const ctrl = new AbortController();
    controller.current = ctrl;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Model-Consent": "detect",
      ...relayRequestHeaders({
        provider: item.provider,
        baseUrl: rawBase,
        relayProtocol: sentProtocol,
      }),
    };
    if (key) headers["X-Provider-Key"] = key;
    const ids = beginBatch("detect", [{ provider: item.provider, model }]);
    runIds.current = ids;
    if (ids[0]) Object.assign(headers, startRun(ids[0]));
    try {
      const data = await api<RelayDetectResponse>("models/detect", {
        method: "POST",
        signal: ctrl.signal,
        headers,
        body: JSON.stringify({ provider: "compatible", model }),
      });
      if (ctrl.signal.aborted) return;
      setResponse(data);
      if (ids[0])
        finishRun(ids[0], data, { summary: detectRunSummary(data) });
      const match = relayDetectMatch(data);
      if (match) applyProtocol.current(match);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setError(message(err));
      if (ids[0]) failRun(ids[0]);
    } finally {
      if (!ctrl.signal.aborted) {
        setBusy(false);
        controller.current = null;
      }
      if (ids.length) endBatch(ids);
      if (runIds.current === ids) runIds.current = [];
    }
  }

  const hasModel = !!item.model.trim();
  const passedCount = new Set(
    (response?.results ?? []).filter((result) => result.ok).map((result) => result.protocol),
  ).size;

  return (
    <div className="model-detect">
      <div className="model-detect-entry">
        <button
          type="button"
          className="model-detect-toggle"
          aria-expanded={open}
          disabled={loading || busy}
          onClick={() => setOpen((value) => !value)}
        >
          自动检测协议
        </button>
        <span>不确定该中转支持 Chat Completions 还是 Responses？可用当前模型检测。</span>
      </div>
      {open && (
        <div className="model-detect-panel">
          {hasModel ? (
            <p>
              确认后将用当前模型向 Chat Completions 与 Responses API 各发送最多一次短文本，不含照片或地点，可能计费。只有点击下方「同意并检测协议」后才会发送，不会因填写地址或切换选项而自动请求。
            </p>
          ) : (
            <p>
              请先在上方选择模型。若下拉没有可用型号，请展开下方「高级工具：模型目录与型号预检」，读取服务商模型目录后再选型。
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="model-controls">
            {hasModel && (
              <button
                type="button"
                className="reset model-detect-confirm"
                disabled={busy || loading}
                onClick={() => void detect()}
              >
                同意并检测协议
              </button>
            )}
            <button
              type="button"
              className="subtle model-detect-close"
              onClick={() => {
                if (busy) cancelDetection();
                else setOpen(false);
              }}
            >
              {busy ? "取消检测" : "收起"}
            </button>
          </div>
          {busy && <p className="model-detect-progress">正在逐项检测，请稍候…</p>}
        </div>
      )}
      {response && (
        <div
          className="model-detect-result"
          role="status"
          aria-live="polite"
          data-detect-outcome={
            passedCount === 1 ? "single" : passedCount >= 2 ? "both" : "none"
          }
        >
          <ul className="model-detect-results">
            {response.results.map((result) => (
              <li
                key={result.protocol}
                className="model-detect-row"
                data-protocol={result.protocol}
                data-ok={String(!!result.ok)}
              >
                <strong>
                  {relayProtocolLabel(result.protocol)}：{result.ok ? "可用" : "不可用"}
                </strong>
                <span> · {detectDuration(result.durationMs)}</span>
                {!result.ok && result.error ? (
                  <span className="model-detect-reason"> · 原因：{result.error}</span>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="model-detect-status">
            {outcomeText(response, currentProtocol)}
          </p>
          <p className="model-detect-safety">
            检测只发送短文本，不上传照片或地点；每个协议最多一次，可能计费。
          </p>
          <p className="model-detect-caveat">
            短文本通过只说明当前模型和账号下该协议可用，不等于支持图片。
            403 或超时只代表本次在当前模型和账号下未通过，不代表中转站永久不可用。
          </p>
        </div>
      )}
    </div>
  );
}
