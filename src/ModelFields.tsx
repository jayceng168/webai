import { useState, useEffect, useRef } from "react";
import {
  BrainCircuit,
  Plus,
  X,
  List,
  RefreshCw,
  Fingerprint,
  NotebookText,
} from "lucide-react";
import {
  isLocalProvider,
  promptVersion,
  providers,
  providerIds,
  validModelName,
  modelPresets,
  isPresetModel,
  type ProviderSettings,
  type Provider,
  type ModelEvidence,
} from "../server/catalog";
import { relayModelLabel } from "../server/relayIdentity";
import {
  capabilityEfforts,
  highestThinking,
  thinkingSource,
  type ThinkingChoice,
  type ModelCapability,
} from "../server/capabilities";
import { thinkingText } from "../server/thinking";
import { createModel, reasoningReceipt, type Model } from "./analysis";
import { api, message } from "./api";
import { ProtocolDetection } from "./ProtocolDetection";
import {
  detectRelayProtocol,
  effectiveRelayProtocol,
  magpieAutoProtocol,
  magpieEndpointAllowed,
  magpieProtocolSelectable,
  normalizeRelayBaseSafe,
  relayCatalogSignature,
  relayPreflightSignature,
  relayRequestHeaders,
  relayProtocolLabel,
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
import "./model-fields.css";

function PromptPreview() {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || text) return;
    const controller = new AbortController();
    api<{ text: string }>("prompt", { signal: controller.signal })
      .then((result) => setText(result.text))
      .catch(() => {
        if (!controller.signal.aborted) setText("暂时无法读取提示词。");
      });
    return () => controller.abort();
  }, [open, text]);
  return (
    <div className="prompt-preview">
      <button
        className="subtle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <NotebookText />
        {open ? "收起" : "查看"}统一提示词 · {promptVersion}
      </button>
      {open && (
        <pre translate="no">{text || "正在读取…"}</pre>
      )}
    </div>
  );
}

export function EvidenceLine({
  model,
  evidence,
  preflight,
  thinkingSetting,
}: {
  model: string;
  evidence?: ModelEvidence;
  preflight?: ModelEvidence;
  thinkingSetting?: string;
}) {
  const usage = reasoningReceipt(evidence, thinkingSetting);
  if (!preflight) return usage ? (
    <small className="model-evidence">{usage.slice(3)}</small>
  ) : null;
  if (!evidence) return (
    <small className="model-evidence">当前响应未提供可比上游型号字段，仅作参考。</small>
  );
  const changed =
    (preflight.fingerprint &&
      evidence.fingerprint &&
      preflight.fingerprint !== evidence.fingerprint) ||
    (preflight.reportedModel &&
      evidence.reportedModel &&
      preflight.reportedModel !== evidence.reportedModel);
  const sameFingerprint =
    preflight.fingerprint && preflight.fingerprint === evidence.fingerprint;
  const requested = relayModelLabel(model);
  return (
      <small className="model-evidence">
      本次返回：{evidence.reportedModel || "未标识型号"}
      {evidence.reportedModel && requested !== evidence.reportedModel
        ? "（与请求 ID 不同）"
        : ""}{" "}
      ·{" "}
      {changed
        ? "与预检信息不同，请核对服务端路由"
        : sameFingerprint
          ? "指纹与预检相同"
          : "缺少可比指纹"}
      。仅作参考。{usage}
    </small>
  );
}

function isKnownModel(
  provider: Provider,
  model: string,
  dynamic: readonly string[],
): boolean {
  return isPresetModel(provider, model) || dynamic.includes(model);
}

function relayAddressHelp(
  customRelay: boolean,
  config?: ProviderSettings[Provider],
): string {
  if (customRelay)
    return "已填写自定义中转地址，必须同时填写该中转的 API Key，不会使用站点默认 Key。";
  if (config?.host)
    return config.configured
      ? "未填写地址时可使用站点默认中转，API Key 可留空；填写自己的地址后，必须同时填写该中转的 API Key，不会使用站点默认 Key。"
      : "未填写地址时可使用站点默认中转，但须填写该中转的 API Key；填写自己的地址后，也必须使用该中转的 API Key，不会使用站点默认 Key。";
  return config
    ? "未填写地址且站点未提供默认中转：请填写中转地址及该中转的 API Key。"
    : "未填写地址：站点默认中转可用时可直接使用，否则请填写中转地址及该中转的 API Key。";
}

function thinkingReadout(
  provider: Provider,
  model: string,
  protocol: RelayProtocol,
  capability?: ModelCapability,
): string {
  const plan = highestThinking(provider, model, protocol, capability);
  const source = thinkingSource(provider, model, protocol, capability);
  const setting = thinkingText(plan.setting);
  if (source === "declared") {
    const list = capabilityEfforts(protocol, capability)?.join(" / ") || "无";
    return `思考档位（只读）：服务商声明可选档位 ${list}；自动最高 ${setting}。`;
  }
  if (source === "unsupported")
    return "思考档位（只读）：服务商声明不支持思考档位，使用服务商默认。";
  if (source === "builtin")
    return `思考档位（只读）：服务商未声明，按内置策略自动最高 ${setting}。`;
  return `思考档位（只读）：服务商未声明，${setting}。`;
}

function thinkingChoiceNote(
  provider: Provider,
  model: string,
  protocol: RelayProtocol,
  capability: ModelCapability | undefined,
  choice: "auto" | ThinkingChoice,
): string {
  const plan = highestThinking(provider, model, protocol, capability);
  const source = thinkingSource(provider, model, protocol, capability);
  const setting = thinkingText(plan.setting);
  if (choice !== "auto" && choice !== "highest") {
    const declared = capabilityEfforts(protocol, capability) ?? [];
    if (declared.includes(choice))
      return `已选「思考档位 ${choice}」：请求会显式发送 thinking=${choice}，该档位来自服务商声明的可选档位。厂商是否按该档位执行未经验证，不保证生效；响应 thinkingSetting 是服务端解析记录，不是厂商执行证明。`;
    return "当前模型与协议下没有声明这个思考档位，请重新读取目录并选择可用档位，或使用服务商默认。";
  }
  if (choice === "highest") {
    if (source === "declared")
      return `已选「请求最高兼容档位（服务端解析）」：请求会显式发送 thinking=highest，服务端按服务商声明的最高可用档位（${setting}）解析。厂商是否按此档位执行未经验证，不保证生效；响应 thinkingSetting 是服务端解析记录，不是厂商执行证明。`;
    if (source === "builtin")
      return `已选「请求最高兼容档位（服务端解析）」：请求会显式发送 thinking=highest（当前按内置策略解析：${setting}）。服务商未声明思考档位能力，是否支持并执行该档位未经验证，不保证生效；响应 thinkingSetting 是服务端解析记录，不是厂商执行证明。`;
    if (source === "unsupported")
      return "服务商声明该协议不支持思考档位，不能请求最高兼容档位；当前按服务商默认发送。";
    return "服务商未声明思考档位能力，也没有可指定的最高兼容档位；当前按默认发送。";
  }
  if (source === "declared")
    return `默认：不在请求中指定 thinking，由服务端按服务商声明自动采用最高可用档位（${setting}）。`;
  if (source === "builtin")
    return `默认：不在请求中指定 thinking，按内置策略自动最高（${setting}）。服务商未声明思考档位能力。`;
  if (source === "unsupported")
    return "服务商声明该协议不支持思考档位，当前按服务商默认发送。";
  return "服务商未声明思考档位能力，也没有可指定的最高兼容档位；当前使用服务商默认，不在请求中指定思考档位。";
}

function ModelLookup({
  item,
  loading,
  config,
  dynamic,
  capability,
  detectedOnly,
  change,
  onCatalog,
}: {
  item: Model;
  loading: boolean;
  config?: ProviderSettings[Provider];
  dynamic: readonly string[];
  capability?: ModelCapability;
  detectedOnly?: boolean;
  change: (patch: Partial<Model>) => void;
  onCatalog: (
    names: string[],
    capabilities?: Record<string, ModelCapability>,
  ) => void;
}) {
  const { provider, key, model, baseUrl, preflight } = item;
  const protocol = effectiveRelayProtocol(item);
  const customRelay = provider === "compatible" && !!baseUrl?.trim();
  const [mode, setMode] = useState<"check" | "catalog">();
  const [names, setNames] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const runIds = useRef<string[]>([]);
  // A different comparison row can be edited while this request is pending.
  const applyLatest = useRef(change);
  applyLatest.current = change;
  const applyCatalog = useRef(onCatalog);
  applyCatalog.current = onCatalog;
  const current = useRef({
    provider,
    key: key.trim(),
    model: model.trim(),
    baseUrl: baseUrl?.trim() || "",
    protocol,
    thinking: item.thinking ?? "",
  });
  current.current = {
    provider,
    key: key.trim(),
    model: model.trim(),
    baseUrl: baseUrl?.trim() || "",
    protocol,
    thinking: item.thinking ?? "",
  };
  useEffect(() => {
    controller.current?.abort();
    runIds.current = [];
    setMode(undefined);
    setNames(undefined);
    setError("");
    setBusy(false);
    return () => controller.current?.abort();
  }, [provider, key, model, baseUrl, protocol, item.thinking, loading]);
  function toggle(next: "check" | "catalog") {
    controller.current?.abort();
    setBusy(false);
    setError("");
    setNames(undefined);
    setMode(mode === next ? undefined : next);
  }
  function cancelLookup() {
    if (runIds.current.length) cancelBatch(runIds.current);
    runIds.current = [];
    controller.current?.abort();
    controller.current = null;
    setBusy(false);
    setNames(undefined);
    setError("已取消请求。");
  }
  async function lookup() {
    if (!mode || loading || busy) return;
    setError("");
    if (provider === "compatible") {
      if (customRelay) {
        const checked = normalizeRelayBaseSafe(baseUrl || "");
        if (!checked.base)
          return setError(
            "中转接收端地址格式无效：仅支持 HTTPS 或本机回环 HTTP，不能包含账号、查询参数或片段。",
          );
      } else if (!config?.host) {
        return setError("请先填写第三方中转接收端地址，或等待站点默认配置。");
      }
    } else if (!config?.host) {
      return setError("请先在服务端配置接收端。");
    }
    if (provider !== "ollama" && provider !== "magpie") {
      if (customRelay && !key.trim())
        return setError("填写中转地址后，还需要填写该中转站自己的 API Key。");
      if (!key.trim() && !config?.configured)
        return setError(
          provider === "compatible"
            ? "请填写第三方中转的 API Key，或等待站点默认配置。"
            : "请先填写该服务商的 API Key。",
        );
      if (key.length > 8192 || /[^!-~]/.test(key.trim()))
        return setError("请检查 API Key 格式。");
    }
    if (mode === "check" && !validModelName.test(model.trim()))
      return setError("请先从下拉列表选择要预检的模型。");
    setBusy(true);
    const ctrl = new AbortController();
    controller.current = ctrl;
    const sent = {
      provider,
      key: key.trim(),
      model: model.trim(),
      baseUrl: baseUrl?.trim() || "",
      protocol,
      thinking: item.thinking ?? "",
    };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Model-Consent": mode,
    };
    if (provider !== "ollama" && key.trim())
      headers["X-Provider-Key"] = key.trim();
    if (provider === "compatible" || provider === "magpie")
      Object.assign(
        headers,
        relayRequestHeaders({
          provider,
          baseUrl: baseUrl?.trim() || "",
          relayProtocol: protocol,
        }),
      );
    const ids = beginBatch(mode, [
      {
        provider,
        model: model.trim() || provider,
        ...(mode === "check" && item.thinking
          ? { thinking: item.thinking }
          : {}),
      },
    ]);
    runIds.current = ids;
    if (ids[0]) Object.assign(headers, startRun(ids[0]));
    const options: RequestInit = {
      method: "POST",
      signal: ctrl.signal,
      headers,
      body: JSON.stringify(
        mode === "check"
          ? {
              provider,
              model: model.trim(),
              ...(item.thinking ? { thinking: item.thinking } : {}),
            }
          : { provider },
      ),
    };
    const isCurrent = () =>
      !ctrl.signal.aborted &&
      current.current.provider === sent.provider &&
      current.current.key === sent.key &&
      current.current.model === sent.model &&
      current.current.baseUrl === sent.baseUrl &&
      current.current.protocol === sent.protocol &&
      current.current.thinking === sent.thinking;
    try {
      if (mode === "catalog") {
        const data = await api<{
          models: string[];
          capabilities?: Record<string, ModelCapability>;
        }>(
          "models/catalog",
          options,
        );
        const list = (data.models ?? []).filter(
          (id) =>
            validModelName.test(id) &&
            (!key.trim() || !id.includes(key.trim())),
        );
        if (ids[0])
          finishRun(ids[0], data, { summary: `读取到 ${list.length} 个模型` });
        if (isCurrent()) {
          setNames(list);
          applyCatalog.current(list, data.capabilities);
        }
      } else {
        const evidence = await api<ModelEvidence>("models/check", options);
        if (ids[0]) finishRun(ids[0], evidence, { summary: "型号预检已完成" });
        if (isCurrent()) applyLatest.current({ preflight: evidence });
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        if (isCurrent()) setError(message(err));
        if (ids[0]) failRun(ids[0]);
      }
    } finally {
      if (!ctrl.signal.aborted) {
        setBusy(false);
        controller.current = null;
      }
      if (ids.length) endBatch(ids);
      if (runIds.current === ids) runIds.current = [];
    }
  }
  return (
    <>
      <details className="model-advanced">
        <summary>高级工具：模型目录与型号预检</summary>
        <div className="model-advanced-body">
          <p className="model-advanced-hint">
            仅在点击下方按钮并同意后才发起。模型目录会读取服务商返回的型号名及随目录提供的思考档声明；型号预检只发送一段固定短文本；能列出型号或预检通过，都不代表账号有调用或图片输入权限。两者与正式识别使用同一接收端和协议，手动修改服务、地址、协议或密钥后需重新读取或预检。
          </p>
          {model.trim() && (
            <p className="model-thinking">
              {thinkingReadout(provider, model.trim(), protocol, capability)}
            </p>
          )}
          {detectedOnly && (
            <p className="model-thinking">
              协议检测只验证了当前型号；此协议下其它型号请重新读取模型目录。
            </p>
          )}
          <div className="model-controls">
            <button
              disabled={loading}
              aria-expanded={mode === "catalog"}
              onClick={() => toggle("catalog")}
            >
              <List />
              从服务商列表选择
            </button>
            <button
              disabled={loading}
              aria-expanded={mode === "check"}
              onClick={() => toggle("check")}
            >
              <Fingerprint />
              型号预检
            </button>
          </div>
          {mode && (
            <div className="lookup-panel">
              <p>
                {mode === "catalog"
                  ? "将向当前接收端读取模型目录（不发送照片或推理）；返回的型号会加入上方「模型」下拉，请选择支持图片的型号。"
                  : "确认后将向当前接收端发送一次固定短文本，不含照片或地点，可能计费；返回的型号与指纹仅供参考，不能证明真实型号。"}
              </p>
              {mode === "catalog" && names && (
                <p className="model-catalog-result" role="status">
                  {names.length
                    ? `已读取 ${names.length} 个模型，可在上方「模型」下拉中选择。`
                    : "服务商没有返回可用的模型 ID，请从预设中选择。"}
                </p>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="model-controls">
                <button
                  className="reset"
                  disabled={busy || loading}
                  onClick={() => void lookup()}
                >
                  {busy
                    ? "请求中…"
                    : mode === "catalog"
                      ? "确认读取模型列表"
                      : "同意调用并预检"}
                </button>
                <button
                  className="subtle"
                  onClick={() => (busy ? cancelLookup() : toggle(mode))}
                >
                  {busy ? "取消请求" : "收起"}
                </button>
              </div>
            </div>
          )}
        </div>
      </details>
      {preflight && (
        <div className="model-evidence" role="status">
          <p>
            预检返回型号：{preflight.reportedModel || "未提供"} · 响应指纹：
            {preflight.fingerprint || "未提供"}。
            {preflight.reportedModel &&
            preflight.reportedModel !== model.trim()
              ? "返回型号与所选型号不同，可能是别名。"
              : "不能据此验证真实型号。"}{" "}
            排行按发起请求所选的 ID 统计。
          </p>
          {preflight.reportedModel &&
            preflight.reportedModel !== model.trim() &&
            !isKnownModel(provider, preflight.reportedModel, dynamic) && (
              <p className="model-returned-blocked">
                返回的型号不在预设或服务商目录中，不能选用。
              </p>
            )}
          <div className="model-controls">
            {preflight.reportedModel &&
              preflight.reportedModel !== model.trim() &&
              isKnownModel(provider, preflight.reportedModel, dynamic) && (
                <button
                  disabled={loading || busy}
                  className="reset"
                  onClick={() =>
                    change({
                      model: preflight.reportedModel as string,
                      preflight: undefined,
                    })
                  }
                >
                  改用返回的型号
                </button>
              )}
            <button
              disabled={loading || busy}
              onClick={() => change({ preflight: undefined })}
            >
              清除预检
            </button>
          </div>
        </div>
      )}
    </>
  );
}
export function ModelFields({
  models,
  loading,
  settings,
  updateModels,
  onDetectBusy,
}: {
  models: Model[];
  loading: boolean;
  settings?: ProviderSettings;
  updateModels: (next: Model[], keyOnly?: boolean) => void;
  onDetectBusy?: (busy: boolean) => void;
}) {
  const [catalogs, setCatalogs] = useState<
    Record<
      string,
      {
        names: string[];
        signature: string;
        validUntil: number;
        capabilities?: Record<string, ModelCapability>;
        detectedOnly?: boolean;
        detectedModel?: string;
      }
    >
  >({});
  const [catalogClock, setCatalogClock] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const nextExpiry = Object.values(catalogs)
      .map((entry) => entry.validUntil)
      .filter((expiry) => expiry > now)
      .sort((a, b) => a - b)[0];
    if (nextExpiry === undefined) return;
    const timer = window.setTimeout(
      () => setCatalogClock(Date.now()),
      Math.max(0, nextExpiry - now + 1),
    );
    return () => window.clearTimeout(timer);
  }, [catalogs, catalogClock]);
  const [detectingIds, setDetectingIds] = useState<Set<string>>(
    () => new Set(),
  );
  // Auto-load catalogs for local zero-key gateways (Magpie / Ollama) and
  // server-configured built-in providers so users don't have to dig into
  // "高级工具" just to pick a model. Custom third-party relay URLs/keys stay
  // manual so credentials are never sent silently to an unconfirmed endpoint.
  const [autoStates, setAutoStates] = useState<
    Record<string, { status: "loading" | "error"; error?: string }>
  >({});
  // Keyed by row id -> last attempted catalog signature so switching providers
  // away and back always triggers a fresh auto-load, while staying on the same
  // failing provider still avoids retry loops.
  const autoAttemptedRef = useRef<Map<string, string>>(new Map());
  const autoControllersRef = useRef<Map<string, AbortController>>(new Map());
  const modelsRef = useRef(models);
  modelsRef.current = models;
  useEffect(() => {
    const controllers = autoControllersRef.current;
    return () => {
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
    };
  }, []);
  function canAutoLoadCatalog(item: Model) {
    const config = settings?.[item.provider];
    if (!config?.host) return false;
    if (item.provider === "magpie" || item.provider === "ollama") return true;
    if (item.provider === "compatible") return false;
    return !!config.configured && !item.key.trim();
  }
  async function loadCatalogNow(item: Model, force = false) {
    const config = settings?.[item.provider];
    if (!config?.host && !(item.provider === "compatible" && item.baseUrl?.trim())) {
      setAutoStates((old) => ({
        ...old,
        [item.id]: {
          status: "error",
          error:
            item.provider === "compatible"
              ? "请先填写中转接收端地址。"
              : "服务端未配置接收端地址。",
        },
      }));
      return;
    }
    if (item.provider === "compatible") {
      if (item.baseUrl?.trim()) {
        const checked = normalizeRelayBaseSafe(item.baseUrl);
        if (!checked.base) {
          setAutoStates((old) => ({
            ...old,
            [item.id]: {
              status: "error",
              error: "中转地址格式无效，请检查后重试。",
            },
          }));
          return;
        }
        if (!item.key.trim()) {
          setAutoStates((old) => ({
            ...old,
            [item.id]: {
              status: "error",
              error: "请先填写该中转的 API Key。",
            },
          }));
          return;
        }
      } else if (!config?.configured && !item.key.trim()) {
        setAutoStates((old) => ({
          ...old,
          [item.id]: {
            status: "error",
            error: "请先填写 API Key。",
          },
        }));
        return;
      }
    } else if (
      item.provider !== "ollama" &&
      item.provider !== "magpie" &&
      !item.key.trim() &&
      !config?.configured
    ) {
      setAutoStates((old) => ({
        ...old,
        [item.id]: {
          status: "error",
          error: "请先填写该服务商的 API Key。",
        },
      }));
      return;
    }
    const sig = relayCatalogSignature(item);
    if (!force && autoAttemptedRef.current.get(item.id) === sig) return;
    autoAttemptedRef.current.set(item.id, sig);
    const previousCtrl = autoControllersRef.current.get(item.id);
    previousCtrl?.abort();
    const ctrl = new AbortController();
    autoControllersRef.current.set(item.id, ctrl);
    setAutoStates((old) => ({ ...old, [item.id]: { status: "loading" } }));
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Model-Consent": "catalog",
    };
    if (item.provider !== "ollama" && item.key.trim()) {
      headers["X-Provider-Key"] = item.key.trim();
    }
    if (item.provider === "compatible" || item.provider === "magpie") {
      Object.assign(
        headers,
        relayRequestHeaders({
          provider: item.provider,
          baseUrl: item.baseUrl?.trim() || "",
          relayProtocol: effectiveRelayProtocol(item),
        }),
      );
    }
    try {
      const data = await api<{
        models: string[];
        capabilities?: Record<string, ModelCapability>;
      }>("models/catalog", {
        method: "POST",
        signal: ctrl.signal,
        headers,
        body: JSON.stringify({ provider: item.provider }),
      });
      if (ctrl.signal.aborted) return;
      const latest = modelsRef.current.find((m) => m.id === item.id);
      if (!latest || relayCatalogSignature(latest) !== sig) return;
      const trimmedKey = latest.key.trim();
      const list = (data.models ?? []).filter(
        (id) => validModelName.test(id) && (!trimmedKey || !id.includes(trimmedKey)),
      );
      setCatalog(latest.id, list, sig, data.capabilities, latest.provider);
      setAutoStates((old) => {
        if (!(latest.id in old)) return old;
        const next = { ...old };
        delete next[latest.id];
        return next;
      });
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const latest = modelsRef.current.find((m) => m.id === item.id);
      if (!latest || relayCatalogSignature(latest) !== sig) return;
      setAutoStates((old) => ({
        ...old,
        [latest.id]: { status: "error", error: message(err) },
      }));
    } finally {
      if (autoControllersRef.current.get(item.id) === ctrl) {
        autoControllersRef.current.delete(item.id);
      }
    }
  }
  useEffect(() => {
    if (loading || !settings) return;
    for (const item of models) {
      if (!canAutoLoadCatalog(item)) continue;
      const sig = relayCatalogSignature(item);
      const existing = catalogFor(item);
      if (existing && existing.signature === sig && !existing.detectedOnly) continue;
      if (autoAttemptedRef.current.get(item.id) === sig) continue;
      void loadCatalogNow(item, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models, settings, loading, catalogs]);
  const reportDetectBusy = useRef(onDetectBusy);
  reportDetectBusy.current = onDetectBusy;
  useEffect(() => {
    reportDetectBusy.current?.(detectingIds.size > 0);
  }, [detectingIds]);
  useEffect(
    () => () => {
      reportDetectBusy.current?.(false);
    },
    [],
  );
  function setRowDetectBusy(id: string, busy: boolean) {
    setDetectingIds((old) => {
      if (busy === old.has(id)) return old;
      const next = new Set(old);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  // Preflight is owned by the parent model state. Remember which identity it
  // belonged to so an external clear (for example after a run) cannot leave a
  // stale fingerprint or an X-Compare-Model flag behind.
  const preflightSignatures = useRef<Record<string, string>>({});
  useEffect(() => {
    let changed = false;
    const next = models.map((item) => {
      const signature = relayPreflightSignature(item);
      const previous = preflightSignatures.current[item.id];
      if (item.preflight && previous !== undefined && previous !== signature) {
        changed = true;
        return { ...item, preflight: undefined };
      }
      return item;
    });
    preflightSignatures.current = Object.fromEntries(
      models.map((item) => [item.id, relayPreflightSignature(item)]),
    );
    if (changed) updateModels(next, true);
  }, [models, updateModels]);
  // Magpie's directory declares native protocol endpoints per model. When a
  // model supports exactly one protocol, switch to it automatically; the
  // protocol selector is only rendered when both endpoints are declared.
  useEffect(() => {
    const next = models.map((item) => {
      if (item.provider !== "magpie") return item;
       const catalog = catalogFor(item);
      if (!catalog || catalog.signature !== relayCatalogSignature(item)) {
        return item;
      }
      const currentModel = item.model.trim();
      const capability = catalog.capabilities?.[currentModel];
      const endpoints = capability?.nativeEndpoints;
      const nextProtocol = magpieAutoProtocol(
        endpoints,
        effectiveRelayProtocol(item),
      );
      if (nextProtocol === undefined) return item;
      const nextSource = thinkingSource(
        item.provider,
        currentModel,
        nextProtocol,
        capability,
      );
      const nextCanForce =
        nextSource === "declared" || nextSource === "builtin";
      const nextDeclared = capabilityEfforts(nextProtocol, capability) ?? [];
      const keepThinking =
        item.thinking === undefined ||
        (item.thinking === "highest"
          ? nextCanForce
          : nextDeclared.includes(item.thinking));
      return {
        ...item,
        relayProtocol: nextProtocol,
        preflight: undefined,
        thinking: keepThinking ? item.thinking : undefined,
      };
    });
    if (!next.some((item, index) => item !== models[index])) return;
    const thinkingChanged = next.some(
      (item, index) => item.thinking !== models[index].thinking,
    );
    setCatalogs((old) => {
      const updated = { ...old };
      for (const [index, item] of next.entries()) {
        if (item === models[index]) continue;
        const current = old[item.id];
        if (current) {
          updated[item.id] = {
            ...current,
            signature: relayCatalogSignature(item),
          };
        }
      }
      return updated;
    });
    updateModels(next, !thinkingChanged);
  }, [models, catalogs, updateModels]);
  function setCatalog(
    id: string,
    names: string[],
    signature: string,
    capabilities?: Record<string, ModelCapability>,
    provider?: Provider,
  ) {
    setCatalogs((old) => ({
      ...old,
      [id]: {
        names,
        signature,
        capabilities,
        // The server's Magpie grant lasts 60 minutes; invalidate locally a
        // little earlier so an explicit effort cannot outlive its grant.
        validUntil: Date.now() + (provider === "magpie" ? 55 : 13) * 60_000,
      },
    }));
  }
  function dropCatalog(id: string) {
    const previousCtrl = autoControllersRef.current.get(id);
    if (previousCtrl) {
      previousCtrl.abort();
      autoControllersRef.current.delete(id);
    }
    autoAttemptedRef.current.delete(id);
    setCatalogs((old) => {
      if (!(id in old)) return old;
      const next = { ...old };
      delete next[id];
      return next;
    });
    setAutoStates((old) => {
      if (!(id in old)) return old;
      const next = { ...old };
      delete next[id];
      return next;
    });
  }
  // A directory is bound to the receiver/protocol/key, not to one visual row.
  // Reuse a still-valid listing when another comparison row selects the same
  // Magpie or compatible receiver; this preserves declared thinking levels
  // without broadening a catalog to a different endpoint or credential.
  function catalogFor(item: Model) {
    const signature = relayCatalogSignature(item);
    const own = catalogs[item.id];
    const now = Date.now();
    if (own?.signature === signature && own.validUntil > now) return own;
    return Object.values(catalogs).find(
      (entry) =>
        entry.signature === signature &&
        entry.validUntil > now &&
        !entry.detectedOnly,
    );
  }
  function changeModel(
    id: string,
    patch: Partial<Model>,
    keyOnly = false,
  ) {
    updateModels(
      models.map((m) => (m.id === id ? { ...m, ...patch } : m)),
      keyOnly,
    );
  }
  function adoptDetectedProtocol(id: string, next: RelayProtocol) {
    const item = models.find((candidate) => candidate.id === id);
    if (!item || effectiveRelayProtocol(item) === next) return;
    const currentSignature = relayCatalogSignature(item);
    const currentModel = item.model.trim();
    // Detection only proves the currently tested model on the newly selected
    // protocol. Only carry that one entry and its capability across, and only
    // when the existing catalog is valid for this exact current configuration
    // (never revive a stale key/endpoint catalog).
    setCatalogs((old) => {
      const current = old[id];
      if (
        !current ||
        current.signature !== currentSignature ||
        !currentModel
      )
        return old;
      const capability = current.capabilities?.[currentModel];
      return {
        ...old,
        [id]: {
          names: [currentModel],
          signature: relayCatalogSignature({
            ...item,
            relayProtocol: next,
          }),
          validUntil: current.validUntil,
          capabilities: capability
            ? { [currentModel]: capability }
            : undefined,
          detectedOnly: true,
          detectedModel: currentModel,
        },
      };
    });
    // A real protocol change invalidates the home photo consent and any
    // challenge "call again" selection. Keep the confirmed key for this same
    // receiver, but require the user to review and consent again.
    changeModel(id, {
      relayProtocol: next,
      preflight: undefined,
      thinking: undefined,
    });
  }
  const visibleProviderIds = settings
    ? providerIds.filter(
        (id) =>
          !isLocalProvider(id) ||
          Object.prototype.hasOwnProperty.call(settings, id),
      )
    : providerIds;
  function addModel() {
    const provider =
      visibleProviderIds.find(
        (id) => id !== "compatible" && !models.some((m) => m.provider === id),
      ) || "openai";
    updateModels([...models, createModel(provider)]);
  }
  return (
    <section className="panel models">
      <div className="head">
        <h2>
          <BrainCircuit />
          推理模型
        </h2>
        <button className="add-model" disabled={loading} onClick={addModel}>
          <Plus />
          添加对比模型
        </button>
      </div>
      <p className="model-selection-note">
        选定本机网关或已配置服务后自动读取目录；失败可点「读取目录」或展开高级工具。未声明时使用服务商默认且不指定思考档。
      </p>
      <PromptPreview />
      {models.map((item, i) => {
        const { provider, model, key, baseUrl, id } = item;
        const config = settings?.[provider];
         const catalog = catalogFor(item);
        const catalogValid =
          !!catalog && catalog.signature === relayCatalogSignature(item);
        const dynamic = catalogValid ? catalog.names : [];
        const capability = catalogValid
          ? catalog.capabilities?.[model.trim()]
          : undefined;
        const protocol = effectiveRelayProtocol(item);
        const nativeEndpoints = capability?.nativeEndpoints;
        // Magpie declares which native protocol each model supports. Once a
        // fresh directory is loaded, filter multi-endpoint choices by the
        // current protocol; a one-endpoint model stays selectable from either
        // state because selecting it auto-switches. A model without a
        // native_endpoints field is not declared unavailable: it stays
        // selectable on the default Chat protocol. Before the first catalog,
        // the presets remain selectable (they are chat-only gateway presets).
        const endpointAllowed = (name: string) => {
          if (provider !== "magpie") return true;
          if (!catalogValid) return modelPresets.magpie.includes(name);
          return magpieEndpointAllowed(
            catalog?.capabilities?.[name]?.nativeEndpoints,
            protocol,
          );
        };
        const presetChoices = modelPresets[provider].filter(endpointAllowed);
        const extraChoices = dynamic.filter(
          (name) =>
            !modelPresets[provider].includes(name) &&
            validModelName.test(name) &&
            endpointAllowed(name),
        );
        const hasCurrent =
          presetChoices.includes(model) || extraChoices.includes(model);
        const thinkingPlan = highestThinking(
          provider,
          model.trim(),
          protocol,
          capability,
        );
        const thinkingSourceValue = thinkingSource(
          provider,
          model.trim(),
          protocol,
          capability,
        );
        const canForceThinking =
          thinkingSourceValue === "declared" ||
          thinkingSourceValue === "builtin";
        const declaredEfforts = capabilityEfforts(protocol, capability) ?? [];
        const thinkingChoice: "auto" | ThinkingChoice = item.thinking ?? "auto";
        const customRelay =
          provider === "compatible" && !!baseUrl?.trim();
        const relay = provider === "compatible";
        const magpie = provider === "magpie";
        const protocolSelectable =
          provider === "compatible" ||
          (provider === "magpie" &&
            catalogValid &&
            magpieProtocolSelectable(nativeEndpoints));
        const protocolLabel = relay ? "中转协议" : "接口协议";
        const apiKeyField =
          provider === "ollama" ? (
            <p className="model-field-note">
              请先启动 Ollama 并安装所选模型。
            </p>
          ) : provider === "magpie" ? (
            <p className="model-field-note">
              本机 Magpie 网关无需 API Key，请先在本机启动 Magpie。
            </p>
          ) : (
            <label className="model-field model-field-key">
              API Key
              <input
                name="apiKey"
                disabled={loading}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  provider === "compatible" && customRelay
                    ? "填写该中转的 API Key"
                    : config?.configured
                      ? "服务端已配置，可留空"
                      : "仅用于本次调用"
                }
                value={key}
                onChange={(e) => {
                  dropCatalog(id);
                  changeModel(
                    id,
                    { key: e.target.value, preflight: undefined },
                    true,
                  );
                }}
              />
            </label>
          );
        return (
          <div className="model" key={id}>
            <div
              className={
                "model-fields" +
                (relay ? " model-fields-relay" : "") +
                (magpie ? " model-fields-magpie" : "") +
                (protocolSelectable ? " model-fields-dual-protocol" : "") +
                (models.length > 1 ? " model-fields-removable" : "")
              }
            >
        <div className="model-field-rows">
                <div className="model-field-row model-field-row-main">
                  <label className="model-field model-field-provider">
                    模型服务
                    <select
                      name="provider"
                      aria-label="模型服务"
                      disabled={loading}
                      value={provider}
                      onChange={(e) => {
                        const next = e.target.value as Provider;
                        dropCatalog(id);
                        changeModel(id, {
                          provider: next,
                          model: providers[next].model,
                          key: "",
                          baseUrl: "",
                          relayProtocol:
                            next === "compatible" || next === "magpie"
                              ? "chat"
                              : undefined,
                          preflight: undefined,
                          thinking: undefined,
                        });
                      }}
                    >
                      {visibleProviderIds.map((value) => (
                        <option key={value} value={value}>
                          {providers[value].name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="model-field model-field-model">
                    <span className="model-field-label-row">
                      <span>模型</span>
                      <button
                        type="button"
                        className="model-catalog-refresh"
                        disabled={loading || autoStates[id]?.status === "loading"}
                        title="读取或刷新当前服务商的模型目录"
                        aria-label={`读取 ${providers[provider].name} 模型目录`}
                        onClick={() => void loadCatalogNow(item, true)}
                      >
                        <RefreshCw
                          className={
                            autoStates[id]?.status === "loading" ? "spin" : undefined
                          }
                          aria-hidden="true"
                        />
                        {autoStates[id]?.status === "loading"
                          ? "读取中…"
                          : catalogValid
                            ? "刷新目录"
                            : "读取目录"}
                      </button>
                    </span>
                    <select
                      name="model"
                      aria-label="模型"
                      disabled={loading}
                      value={model}
                      onChange={(e) =>
                        changeModel(id, {
                          model: e.target.value,
                          preflight: undefined,
                          thinking: undefined,
                        })
                      }
                    >
                      <optgroup label="预设模型">
                        {presetChoices.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </optgroup>
                      {extraChoices.length > 0 && (
                        <optgroup label="服务商目录">
                          {extraChoices.map((name) => (
                            <option key={name} value={name}>
                              {name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {!hasCurrent && !model && (
                        <option value="" disabled>
                          请选择模型
                        </option>
                      )}
                      {!hasCurrent && model && (
                        <option value={model}>{model}（当前值）</option>
                      )}
                    </select>
                  </label>
                  {protocolSelectable && (
                    <label className="model-field model-field-protocol">
                      {protocolLabel}
                      <select
                        name="protocol"
                        aria-label={protocolLabel}
                        disabled={loading}
                        value={protocol}
                        onChange={(e) => {
                          const nextProtocol = e.target.value as RelayProtocol;
                          if (provider === "magpie") {
                            // Magpie shares one protocol-agnostic directory across
                            // chat and responses; keep the loaded catalog and any
                            // thinking choice still valid for the new protocol.
                            const currentModel = model.trim();
                            const nextCapability = catalogValid
                              ? catalog?.capabilities?.[currentModel]
                              : undefined;
                            const nextSource = thinkingSource(
                              provider,
                              currentModel,
                              nextProtocol,
                              nextCapability,
                            );
                            const nextCanForce =
                              nextSource === "declared" ||
                              nextSource === "builtin";
                            const nextDeclared =
                              capabilityEfforts(nextProtocol, nextCapability) ??
                              [];
                            const keepThinking =
                              item.thinking === undefined ||
                              (item.thinking === "highest"
                                ? nextCanForce
                                : nextDeclared.includes(item.thinking));
                            if (catalogValid && catalog) {
                              setCatalogs((old) => ({
                                ...old,
                                [id]: {
                                  ...catalog,
                                  signature: relayCatalogSignature({
                                    ...item,
                                    relayProtocol: nextProtocol,
                                  }),
                                  validUntil: catalog.validUntil,
                                },
                              }));
                            }
                            changeModel(id, {
                              relayProtocol: nextProtocol,
                              preflight: undefined,
                              thinking: keepThinking
                                ? item.thinking
                                : undefined,
                            });
                            return;
                          }
                          const checked = normalizeRelayBaseSafe(baseUrl || "");
                          const nextBase =
                            checked.base && detectRelayProtocol(baseUrl || "")
                              ? checked.base
                              : baseUrl || "";
                          dropCatalog(id);
                          changeModel(id, {
                            relayProtocol: nextProtocol,
                            baseUrl: nextBase,
                            key: "",
                            preflight: undefined,
                            thinking: undefined,
                          });
                        }}
                      >
                        <option value="chat">Chat Completions（默认）</option>
                        <option value="responses">
                          Responses API（显式选择）
                        </option>
                      </select>
                    </label>
                  )}
                </div>
                {autoStates[id]?.status === "error" && (
                  <p className="model-catalog-auto-error" role="status">
                    未能自动读取目录：{autoStates[id].error}
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void loadCatalogNow(item, true)}
                    >
                      重试
                    </button>
                  </p>
                )}
                {magpie && (
                  <div className="model-route-meta" role="status">
                    <strong>{relayProtocolLabel(protocol)}</strong>
                    <span>{catalogValid ? `已读目录 · ${dynamic.length} 个模型` : "预设模型"}</span>
                    {catalogValid && capability?.nativeEndpoints === undefined && (
                      <span>原生端点未声明 · 此协议尚未验证</span>
                    )}
                    {capability?.free === true ? (
                      <span>网关标注免费</span>
                    ) : capability?.free === false ? (
                      <span>网关标注计费</span>
                    ) : (
                      <span>费用未标注</span>
                    )}
                  </div>
                )}
        {magpie && !catalogValid && (
          <p className="model-thinking-note model-thinking-unverified" role="note">
            {autoStates[id]?.status === "loading"
              ? "正在自动读取 Magpie 目录与思考档位声明…"
              : "此模型的具体上游路由与思考策略尚未由当前目录确认；现在的“服务商默认”不会指定最高档。可点上方「读取目录」或展开高级工具读取后再选档位。"}
          </p>
        )}
                <div className="model-thinking-choice">
                  <label className="model-field model-field-thinking">
                    思考档位
                    <select
                      name="thinking"
                      aria-label="思考档位"
                      disabled={loading}
                      value={thinkingChoice}
                      onChange={(e) =>
                        changeModel(
                          id,
                            {
                              thinking:
                                e.target.value === "auto"
                                  ? undefined
                                  : (e.target.value as ThinkingChoice),
                            },
                          )
                      }
                    >
                      <option value="auto">
                        {thinkingSourceValue === "default" || thinkingSourceValue === "unsupported"
                          ? "服务商默认（当前不指定思考档）"
                          : `自动最高（${thinkingText(thinkingPlan.setting)}）`}
                      </option>
                      {declaredEfforts.map((effort) => (
                        <option key={effort} value={effort}>
                          服务商声明档位：{effort}
                        </option>
                      ))}
                      {thinkingChoice !== "auto" &&
                        thinkingChoice !== "highest" &&
                        !declaredEfforts.includes(thinkingChoice) && (
                          <option value={thinkingChoice}>
                            已选档位：{thinkingChoice}（需重新读取目录确认）
                          </option>
                        )}
                      <option value="highest" disabled={!canForceThinking}>
                        请求最高兼容档位（服务端解析）
                      </option>
                    </select>
                  </label>
                  <p className="model-thinking-note" role="note">
                    {thinkingChoiceNote(
                      provider,
                      model.trim(),
                      protocol,
                      capability,
                      thinkingChoice,
                    )}
                  </p>
                </div>
                <div className="model-field-row model-field-row-credentials">
                  {provider === "compatible" && (
                    <label className="model-field model-field-address">
                      中转接收端地址（仅本页内存）
                      <input
                        name="relayBaseUrl"
                        disabled={loading}
                        type="url"
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="请输入中转接收端地址"
                        value={baseUrl || ""}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const detectedNext = detectRelayProtocol(raw);
                          const nextProtocol: RelayProtocol = raw.trim()
                            ? detectedNext ?? (item.relayProtocol ?? "chat")
                            : "chat";
                          dropCatalog(id);
                          changeModel(id, {
                            baseUrl: raw,
                            relayProtocol: nextProtocol,
                            key: "",
                            preflight: undefined,
                            thinking: undefined,
                          });
                        }}
                      />
                    </label>
                  )}
                  {apiKeyField}
                </div>
              </div>
              {models.length > 1 && (
                <button
                  className="remove"
                  disabled={loading}
                  aria-label={"移除模型 " + (i + 1)}
                  onClick={() => {
                    dropCatalog(id);
                    updateModels(models.filter((m) => m.id !== id));
                  }}
                >
                  <X />
                </button>
              )}
            </div>
            {relay && (
              <>
                <p className="model-relay-help model-relay-notes">
                  {relayAddressHelp(customRelay, config)}{" "}
                  地址与协议只留本页内存，手动修改服务、地址或协议会清空 Key、目录和预检；
                  自动检测匹配到新协议时，会保留同接收端此次 Key 和当前型号，但需重新确认照片授权。
                  可粘贴完整接口识别协议，默认 Chat Completions，不会自动回退或重试计费请求。
                </p>
                <p className="model-relay-help">
                  不知道有哪些模型时，可先展开下方「高级工具：模型目录与型号预检」读取服务商目录，并查看当前型号的思考档。
                </p>
                <ProtocolDetection
                  item={item}
                  loading={loading}
                  config={config}
                  onProtocol={(match) => adoptDetectedProtocol(id, match)}
                  onBusy={(busy) => setRowDetectBusy(id, busy)}
                />
              </>
            )}
            <ModelLookup
              item={item}
              loading={loading}
              config={config}
              dynamic={dynamic}
              capability={capability}
              detectedOnly={
                catalogValid &&
                !!catalog?.detectedOnly &&
                catalog.detectedModel === model.trim()
              }
              change={(patch) => changeModel(id, patch)}
              onCatalog={(names, capabilities) =>
                 setCatalog(
                   id,
                   names,
                   relayCatalogSignature(item),
                   capabilities,
                   item.provider,
                 )
              }
            />
          </div>
        );
      })}
    </section>
  );
}
