import { useEffect, useRef, useState, useMemo, lazy, Suspense, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import {
  ScanSearch,
  ImagePlus,
  UploadCloud,
  MapPin,
  ShieldCheck,
  Eye,
  EyeOff,
  X,
  Plus,
  Check,
  CircleHelp,
  ArrowRight,
  RotateCcw,
  Archive,
  UserRound,
  LoaderCircle,
  ChevronDown,
  Trophy,
  LockKeyhole,
  Trash2,
  OctagonX,
  RefreshCw,
  CircleAlert,
  ClipboardPaste,
  Scan,
} from "lucide-react";
import {
  providers,
  validModelName,
  type ProviderSettings,
} from "../server/catalog";
import {
  analyzePhoto,
  createModel,
  comparisonKey,
  hasDuplicateModels,
  reasoningReceipt,
  leaderboard,
  inferenceCopy,
  previewImage,
  removeImageMetadata,
  thinkingReceiptSuffix,
  type Model,
  type Outcome,
} from "./analysis";
import { type LocationPart } from "./scoring";

import { createPart, initialParts, levels } from "./address";
import { AddressImport } from "./AddressImport";
import { PhotoEditor } from "./PhotoEditor";
import { detectLocation } from "./metadata";
import { LocationTools, ScoreBreakdown } from "./LocationTools";
import {
  afterAddressEdit,
  selectionFromPhoto,
  type Selection,
} from "./location";
import { formatGPS } from "./geocoding";
import "./features.css";
import { maxPhotoBytes } from "../server/cleanImage";
import { Account, type AccountMode } from "./Account";
import { SavePhoto } from "./SavePhoto";
import { migrateLegacyAnswers } from "./legacyAnswers";
import { ModelFields, EvidenceLine } from "./ModelFields";
import { AnalysisDiagnosticDetails } from "./AnalysisDiagnostic";
import { ScoringGuide } from "./ScoringGuide";
import { rankValue } from "../server/metrics";
import {
  normalizeRelayBaseSafe,
  relayModelLabel,
  relayProtocolLabel,
} from "./relay";
import { api, completionTime, durationText, formatSize, percentage as percent, type StorageInfo, type Member } from "./api";
import { thinkingText } from "../server/thinking";
import {
  beginBatch,
  cancelBatch,
  endBatch,
  failRun,
  finishRun,
  getRunBatches,
  isRunCancelled,
  setRunUser,
  startRun,
  subscribeRuns,
} from "./testRuns";
declare const __HERO_SRCSET__: string;
const Gallery = lazy(() =>
  import("./Gallery").then((m) => ({ default: m.Gallery })),
);
const Rankings = lazy(() =>
  import("./Rankings").then((m) => ({ default: m.Rankings })),
);
const Challenge = lazy(() =>
  import("./Challenge").then((m) => ({ default: m.Challenge })),
);
const TestRuns = lazy(() =>
  import("./TestRuns.tsx").then((m) => ({ default: m.TestRuns })),
);
function route() {
  const value = location.hash.slice(1);
  if (value === "test-runs") return "tests";
  return ["rankings", "rankings/local", "gallery", "mine", "tests"].includes(value) ||
    /^photo\/[a-f0-9-]{36}$/.test(value)
    ? value
    : "home";
}
// The server is the authority; validate here too so an invalid custom relay
// fails before any photo or key leaves the browser.
function relayBaseError(raw: string) {
  return normalizeRelayBaseSafe(raw).error ?? "";
}
// A neutral relay-kind hint for a temporary result: whether it came through a
// custom relay or the site default, plus the protocol. It never shows the
// relay address, its API key, or the internal identity fingerprint.
function RelayLabel({
  item,
}: {
  item: {
    provider: string;
    model: string;
    baseUrl?: string;
    relayProtocol?: "chat" | "responses";
  };
}) {
  const protocol = relayProtocolLabel(
    item.relayProtocol === "responses" ? "responses" : "chat",
  );
  if (item.provider === "magpie")
    return (
      <small className="result-relay">Magpie 本机网关 · {protocol}</small>
    );
  if (item.provider !== "compatible") return null;
  const custom = !!item.baseUrl?.trim();
  return (
    <small className="result-relay">
      {custom ? `自定义中转 · ${protocol}` : `站点默认中转 · ${protocol}`}
    </small>
  );
}
export default function App() {
  const [page, setPage] = useState(route);
  const isHome = page === "home";
  const [user, setUser] = useState<Member | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [sessionError, setSessionError] = useState(false);
  const [account, setAccount] = useState<AccountMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [storage, setStorage] = useState<StorageInfo>();
  const [insufficient, setInsufficient] = useState(false);
  const [storageRevision, refreshStorage] = useState(0);
  const [selection, setSelection] = useState<Selection>();
  const gps = selection?.point;
  const [locationNotice, setLocationNotice] = useState("");
  const login = () => setAccount("login");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [orientation, setOrientation] = useState(1);
  const [preview, setPreview] = useState("");
  const [editing, setEditing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const [processing, setProcessing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [parts, setParts] = useState(initialParts);
  const [masked, setMasked] = useState(false);
  const [models, setModels] = useState<Model[]>(() => [createModel("openai")]);
  const [settings, setSettings] = useState<ProviderSettings>();
  const [settingsError, setSettingsError] = useState(false);
  const needsSettings = !!user && (isHome || page.startsWith("photo/"));
  const [agreed, setAgreed] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showDetails, setShowDetails] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const alertPanel = useRef<HTMLDivElement>(null);
  const resultPanel = useRef<HTMLElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const current = useRef<AbortController | null>(null);
  const photoVersion = useRef(0);
  const [detectBusy, setDetectBusy] = useState(false);
  const loading = !!progress;
  const testRunIds = useRef<string[]>([]);
  const runBatches = useSyncExternalStore(subscribeRuns, getRunBatches);
  const activeTestRuns = useMemo(
    () =>
      runBatches.reduce(
        (count, batch) =>
          count +
          batch.rows.filter(
            (row) => row.status === "running" || row.status === "pending",
          ).length,
        0,
      ),
    [runBatches],
  );
  const filled = parts.filter((p) => p.value.trim()).length;
  const valid =
    (filled > 0 || !!gps) &&
    parts.every((p) => !p.value.trim() || p.label.trim());
  const shownOutcomes = useMemo(() => {
    const selected = new Set(models.map(comparisonKey));
    return outcomes.filter(o => selected.has(comparisonKey(o)));
  }, [models, outcomes]);
  const ranked = useMemo(
    () => leaderboard(shownOutcomes, parts, gps),
    [shownOutcomes, parts, gps],
  );
  useEffect(() => {
    if (!isHome || !user?.admin) {
      setStorage(undefined);
      return;
    }
    const controller = new AbortController();
    api<StorageInfo>("storage", { signal: controller.signal })
      .then((info) => {
        if (!controller.signal.aborted) {
          setStorage(info);
          setInsufficient(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStorage(undefined);
      });
    return () => controller.abort();
  }, [isHome, storageRevision, photo, user?.admin, user?.id]);
  useEffect(() => {
    if (!needsSettings || settings || settingsError) return;
    const controller = new AbortController();
    api<ProviderSettings>("providers", { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setSettings(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSettingsError(true);
      });
    return () => controller.abort();
  }, [needsSettings, settings, settingsError]);
  // Old photos keep only a v1 browser-encrypted proof. A signed-in owner's
  // browser still holds the old key; migrate silently and keep the key until
  // the server has accepted the plaintext answer. Stop on any session change.
  useEffect(() => {
    if (!sessionReady || !user) return;
    let active = true;
    void migrateLegacyAnswers(() => active);
    return () => {
      active = false;
    };
  }, [sessionReady, user?.id]);
  useEffect(() => {
    function navigate() {
      const page = route();
      if (page !== "home" && page !== "tests" && current.current) stop();
      setPage(page);
      if (location.hash !== "#privacy") window.scrollTo({ top: 0 });
    }
    window.addEventListener("hashchange", navigate);
    // Wait for the account before mounting an account-specific route. A
    // direct link should not open a guest view and immediately fetch it again.
    let controller: AbortController;
    let timeout: number;
    function readSession() {
      // Keep first load usable on browsers without AbortSignal.any/timeout.
      const request = new AbortController();
      controller = request;
      const { signal } = request;
      timeout = window.setTimeout(() => {
        request.abort();
        setSessionError(true);
        setSessionReady(true);
      }, 10_000);
      api<{ user: Member | null }>("session", { signal })
        .then((result) => {
          if (!signal.aborted) {
            setUser(result.user);
            setRunUser(result.user?.id ?? null);
          }
        })
        .catch(() => {
          if (!signal.aborted) setSessionError(true);
        })
        .finally(() => {
          if (!signal.aborted) {
            window.clearTimeout(timeout);
            setSessionReady(true);
          }
        });
    }
    readSession();
    function forget() {
      window.clearTimeout(timeout);
      controller.abort();
      flushSync(() => {
        resetSession();
        setAccount(null);
        setUser(null);
        setSessionReady(false);
        setSessionError(false);
        setSettings(undefined);
        setSettingsError(false);
      });
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) readSession();
    }
    window.addEventListener("pagehide", forget);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("hashchange", navigate);
      window.clearTimeout(timeout);
      controller.abort();
      current.current?.abort();
      window.removeEventListener("pagehide", forget);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  function resetStatus() {
    setError("");
    setNotice("");
  }
  function clearPhoto(keepAddress = false) {
    photoVersion.current++;
    if (!keepAddress) setParts(initialParts());
    setSaving(false);
    setInsufficient(false);
    // A new photo never inherits GPS from the previous one; its own metadata
    // is read again below. keepAddress only keeps a hand-typed first address.
    setSelection(undefined);
    setLocationNotice("");
    setPhotoError("");
    setPhoto(null);
    setOrientation(1);
    setPreview("");
    setProcessing(false);
    setAgreed(false);
    setOutcomes([]);
    resetStatus();
    if (input.current) input.current.value = "";
  }
  function stop() {
    current.current?.abort();
    current.current = null;
    testRunIds.current = [];
    setProgress("");
    setAgreed(false);
    setModels((old) =>
      old.map((m) => ({ ...m, key: "", preflight: undefined })),
    );
    setNotice("已取消后续请求。已发送的照片可能已由服务商处理。");
  }
  function cancelActiveRun() {
    const ids = testRunIds.current;
    if (ids.length) cancelBatch(ids);
    stop();
  }
  function resetSession() {
    stop();
    clearPhoto();
    setEditing(false);
    setImporting(false);
    setMasked(false);
    setShowDetails(false);
    setModels([createModel("openai")]);
  }
  function restart() {
    resetSession();
    window.scrollTo({ top: 0 });
  }
  function applyRedaction(cleaned: Blob) {
    setOrientation(1);
    setPhoto(cleaned);
    setPreview(URL.createObjectURL(cleaned));
    setEditing(false);
    setAgreed(false);
    setOutcomes([]);
    resetStatus();
  }
  async function choose(file?: File) {
    if (!file || loading) return;
    if (!user) return login();
    // Only an address typed before the very first photo survives an upload.
    // Everything from a previous photo is cleared before the new metadata is
    // read, so a late result can never overwrite the new photo's answer/GPS.
    const keepTypedAddress =
      !photo && !processing && parts.some((p) => p.value.trim());
    clearPhoto(keepTypedAddress);
    const version = photoVersion.current;
    if (file.size > maxPhotoBytes) {
      setPhotoError("照片超过 24 MiB，请选择更小的文件。");
      return;
    }
    setProcessing(true);
    try {
      const [detected, cleaned] = await Promise.all([
        detectLocation(file).catch(() => undefined),
        removeImageMetadata(file),
      ]);
      if (version !== photoVersion.current) return;
      const photoSelection = selectionFromPhoto(detected?.point);
      if (photoSelection) setSelection(photoSelection);
      const hasAddress = !!detected?.parts.some((p) => p.value.trim());
      const resizedNote = cleaned.resized
        ? photoSelection
          ? " 超清原图已自动等比缩放至 3000 万像素以内，原图 GPS 已保留。"
          : " 超清原图已自动等比缩放至 3000 万像素以内。"
        : "";
      if (keepTypedAddress) {
        setLocationNotice(
          (photoSelection
            ? "已读取照片 GPS，保留先前填写的地址，请核对；原图 GPS 保持不变。"
            : "已保留先前填写的地点；未读到照片 GPS，仅按地址评分。") +
            resizedNote,
        );
      } else if (detected && hasAddress) {
        setParts(detected.parts);
        setLocationNotice(
          (detected.approximate
            ? "已读取照片 GPS，并按附近城市估算地址，请核对；原图 GPS 保持不变。"
            : photoSelection
              ? "已从照片读取地点和 GPS，请核对后再使用；原图 GPS 只读。"
              : "已从照片读取地址，未读到有效 GPS，仅按地址评分。") +
            resizedNote,
        );
      } else if (photoSelection) {
        setLocationNotice(
          "未读到照片中的地址。可联网查址填入地址栏，原图 GPS 保持不变；或仅用 GPS 评分。" +
            resizedNote,
        );
      } else {
        setLocationNotice(
          "未读到位置元数据，可手填地址（仅按地址评分），或地图选点并联网查址后带入地址和 GPS。" +
            resizedNote,
        );
      }
      setPhoto(cleaned.photo);
      setOrientation(cleaned.orientation);
      setPreview(
        URL.createObjectURL(previewImage(cleaned.photo, cleaned.orientation)),
      );
    } catch (err) {
      if (version === photoVersion.current) {
        const msg = err instanceof Error ? err.message : "";
        setPhotoError(
          /暂不支持|图片格式无效|万像素|亿像素|超过 24 MiB|动画|方向无效/.test(msg)
            ? msg
            : "图片无法解码，请换一张有效的静态 JPG、PNG 或 WebP 照片。",
        );
      }
    } finally {
      if (version === photoVersion.current) setProcessing(false);
    }
  }
  function updateModels(next: Model[]) {
    setModels(next);
    setAgreed(false);
    resetStatus();
    // Switching rows must not let a later attempt replace previous successes.
    setOutcomes(old=>old.filter(o=>!o.error));
  }
  function updatePart(id: string, patch: Partial<LocationPart>) {
    resetStatus();
    const row = parts.find((p) => p.id === id);
    if (
      row &&
      patch.value !== undefined &&
      patch.value !== row.value &&
      selection?.source === "地图"
    ) {
      setSelection(afterAddressEdit(selection));
      setLocationNotice(
        "已修改地图地址，已解除地图坐标关联；可重新地图选点，或仅按当前地址评分。",
      );
    }
    setParts(parts.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }
  async function run(batch: Model[]) {
    if (current.current || processing) return;
    if (detectBusy)
      return setError(
        "正在自动检测协议，请等待完成或取消检测后再开始推理。",
      );
    if (!user) return login();
    resetStatus();
    const showValidationError = (text: string) => {
      setError(text);
      requestAnimationFrame(() =>
        alertPanel.current?.scrollIntoView({ block: "nearest" }),
      );
    };
    if (!photo) return showValidationError("请先选择一张照片。");
    if (!valid)
      return showValidationError(
        "请填写真实地址（仅按地址评分），或通过地图选点查址带入地址和 GPS，并为已填地址标明层级名称。",
      );
    if (!agreed) return showValidationError("请阅读并勾选隐私与免责说明。");
    if (!settings) return showValidationError(settingsError ? "请先重新读取模型配置。" : "正在读取模型配置，请稍后重试。");
    if (hasDuplicateModels(models, comparisonKey))
      return showValidationError("存在重复的模型，请选择不同的思考档位、协议或移除重复项。");
    for (const item of batch) {
      const { provider, model, key } = item;
      const name = providers[provider].name;
      if (
        (provider === "compatible" || provider === "magpie") &&
        item.relayProtocol !== undefined &&
        item.relayProtocol !== "chat" &&
        item.relayProtocol !== "responses"
      )
        return showValidationError("接口协议无效，请选择 Chat Completions 或 Responses API。");
      if (provider === "compatible" && item.baseUrl?.trim()) {
        const problem = relayBaseError(item.baseUrl);
        if (problem) return showValidationError(problem);
      }
      if (
        !settings[provider]?.host &&
        !(provider === "compatible" && item.baseUrl?.trim())
      )
        return showValidationError(
          provider === "compatible"
            ? "请填写第三方中转接收端地址，或核对站点默认接收端。"
            : "请先设置服务端 " + provider.toUpperCase() + "_BASE_URL。",
        );
      if (!validModelName.test(model.trim()))
        return showValidationError("请从 " + name + " 的下拉列表中选择模型。");
      if (
        provider !== "ollama" &&
        provider !== "magpie" &&
        (!settings[provider].configured || (provider === "compatible" && item.baseUrl?.trim())) &&
        !key.trim()
      )
        return showValidationError("请填写 " + name + " 的 API Key。");
      if (key.length > 8192 || /[^!-~]/.test(key.trim()))
        return showValidationError("请检查 " + name + " 的 API Key 格式。");
    }
    const controller = new AbortController();
    current.current = controller;
    let anySuccess = false;
    const runIds = beginBatch(
      "home",
      batch.map((item) => ({
        provider: item.provider,
        model: item.model.trim(),
        thinking: item.thinking,
      })),
    );
    testRunIds.current = runIds;
    try {
      setProgress("正在本机准备推理副本…");
      const inference = await inferenceCopy(photo, orientation);
      controller.signal.throwIfAborted();
      for (const [i, item] of batch.entries()) {
        const runId = runIds[i];
        if (controller.signal.aborted) break;
        if (runId && isRunCancelled(runId)) continue;
        setProgress(
          "正在识别 · " +
            providers[item.provider].name + " · " + item.model + " · " + (item.thinking ?? "自动") +
            " " +
            (i + 1) +
            " / " +
            batch.length,
        );
        let outcome: Outcome;
        try {
          outcome = await analyzePhoto(
            inference,
            item,
            controller.signal,
            runId ? startRun(runId)["X-Test-Run"] : undefined,
          );
        } catch (error) {
          if (controller.signal.aborted) throw error;
          if (runId && isRunCancelled(runId)) continue;
          if (runId) failRun(runId);
          throw error;
        }
        if (controller.signal.aborted) return;
        if (runId && isRunCancelled(runId)) continue;
        if (runId) {
          if (outcome.error) finishRun(runId, { error: outcome.error });
          else {
            anySuccess = true;
            finishRun(runId, {
              durationMs: outcome.durationMs,
              thinkingSetting: outcome.thinkingSetting,
              thinkingRequest: outcome.thinkingRequest,
              thinkingChoice: outcome.thinkingChoice,
              thinkingSource: outcome.thinkingSource,
              thinkingVerified: outcome.thinkingVerified,
              evidence: outcome.evidence,
              candidateCount: outcome.candidates.length,
              score: leaderboard([outcome], parts, gps)[0]?.score,
            });
          }
        }
        setOutcomes((old) => [
          ...old.filter((previous) => !previous.error || comparisonKey(previous) !== comparisonKey(outcome)),
          outcome,
        ]);
      }
    } catch {
      if (!controller.signal.aborted) setError("分析中断，请重试。");
    } finally {
      endBatch(runIds);
      if (current.current === controller) {
        current.current = null;
        testRunIds.current = [];
        setProgress("");
        setModels((old) =>
          old.map((m) =>
             batch.some((item) => item.id === m.id)
               ? { ...m, key: "", preflight: undefined }
               : m,
          ),
        );
        if (anySuccess && !controller.signal.aborted) {
          requestAnimationFrame(() =>
            resultPanel.current?.scrollIntoView({ block: "nearest" }),
          );
        }
      }
    }
  }
  const weight = 100 / (filled || parts.length);
  const pending = models.filter((m) => !shownOutcomes.some((o) => comparisonKey(o) === comparisonKey(m)));
  return (
    <>
      <header>
        <div className="wrap bar">
          <a href="#top" className="brand">
            <span>
              <ScanSearch size={24} />
            </span>
            名侦探<b>AI</b>
          </a>
          <nav className="site-nav">
            <a href="#home" aria-current={isHome ? "page" : undefined}>
              上传推理
            </a>
            <a
              href="#gallery"
              aria-current={
                page === "gallery" || page.startsWith("photo/")
                  ? "page"
                  : undefined
              }
            >
              照片广场
            </a>
            <a
              href="#rankings"
              aria-current={page.startsWith("rankings") ? "page" : undefined}
            >
              排行榜
            </a>
            {user && (
              <a
                href="#mine"
                aria-current={page === "mine" ? "page" : undefined}
              >
                我的照片
              </a>
            )}
            <a
              href="#tests"
              aria-current={page === "tests" ? "page" : undefined}
            >
              测试记录
            </a>
          </nav>
          <div className="user-bar">
            <button
              aria-label="使用说明"
              title="使用说明"
              onClick={() => help.current?.showModal()}
            >
              <CircleHelp />
            </button>
            {!sessionReady ? null : user ? (
              <button className="reset" onClick={() => setAccount("profile")}>
                <UserRound />
                {user.name}
              </button>
            ) : (
              <>
                <button onClick={login}>登录</button>
                <button
                  className="solid"
                  onClick={() => setAccount("register")}
                >
                  注册
                </button>
              </>
            )}
          </div>
        </div>
      </header>
      <main className="wrap" id="top">
        {sessionError && <p role="alert">账号服务连接失败，请刷新页面。</p>}
        {settingsError && needsSettings && <p role="alert">暂时无法读取模型配置。<button className="reset" onClick={() => setSettingsError(false)}>重新读取</button></p>}
        {!sessionReady && !isHome && <p role="status">正在加载…</p>}
        {(isHome || page.startsWith("photo/")) && runBatches.length > 0 && (
          <p className="test-run-banner">
            {activeTestRuns > 0
              ? `有 ${activeTestRuns} 个测试任务在后台继续。`
              : "最近有测试记录。"}
            <a className="test-run-link" href="#tests">查看测试记录</a>
          </p>
        )}
        {account && (
          <Account
            initial={account}
            user={user}
            close={() => setAccount(null)}
            change={(next) => {
              if (!next || (user && user.id !== next.id)) resetSession();
              if (!next) {
                setSettings(undefined);
                setSettingsError(false);
              }
              setUser(next);
              setRunUser(next?.id ?? null);
              setSessionError(false);
            }}
          />
        )}
        <Suspense fallback={<p role="status">正在加载…</p>}>
          {sessionReady && page.startsWith("rankings") && (
            <Rankings
              user={user}
              key={user?.id}
              login={login}
              local={page === "rankings/local" && !!user}
            />
          )}
          {sessionReady && (page === "gallery" || page === "mine") && (
            <Gallery
              user={user}
              login={login}
              initial={page === "mine" ? "mine" : "all"}
              key={page + user?.id}
            />
          )}
          {sessionReady && page.startsWith("photo/") && (
            <Challenge
              key={page + user?.id}
              user={user}
              settings={settings}
              login={login}
              id={page.slice(6)}
              onDetectBusy={setDetectBusy}
            />
          )}
          {sessionReady && page === "tests" && (
            <TestRuns user={user} login={login} />
          )}
        </Suspense>
        {isHome && (
          <>
            <section className="hero">
              <div>
                <h1>
                  一张照片，
                  <br />
                  推理<span>拍摄机位</span>
                </h1>
                <p>让不同模型根据画面线索推理照片的拍摄机位，看看谁定位最准。</p>
              </div>
              <img
                src="/clues.webp"
                srcSet={__HERO_SRCSET__ || undefined}
                sizes="(max-width: 620px) min(86vw, 410px), min(50vw, 600px)"
                alt=""
                width="1922"
                height="818"
                fetchPriority="high"
              />
            </section>
            {!sessionReady ? <p role="status">正在加载…</p> : !user ? (
              <section className="panel guest-panel" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();login();}}>
                <div className="guest-welcome">
                  <span className="cloud"><LockKeyhole /></span>
                  <h2>登录后上传照片</h2>
                  <p>注册并登录后即可上传照片、调用模型或发起挑战。</p>
                  <div className="guest-buttons">
                    <button className="solid" onClick={()=>setAccount("register")}>立即注册<ArrowRight /></button>
                    <button className="reset" onClick={login}>已有账号，去登录</button>
                  </div>
                </div>
                <div className="guest-steps">
                  <h2><ShieldCheck /> 答案不会交给模型</h2>
                  <p>浏览器先读取拍摄位置，再从图片中移除 EXIF 和 GPS。保存照片时，答案加密存入你的登录账号，只有你登录后可见，不会发给模型。</p>
                  <p>想先看看其他人发布的挑战？无需登录即可浏览公开照片和榜单。</p>
                  <div className="guest-buttons"><a href="#gallery">浏览照片广场<ArrowRight /></a><a href="#rankings">查看排行榜<ArrowRight /></a></div>
                </div>
              </section>
            ) : (<>
            <div className="workspace">
              <section className="panel photo-panel">
                <div className="head">
                  <h2>
                    <ImagePlus />
                    线索照片
                  </h2>
                  {preview && (
                    <div className="tools">
                      <button
                        className="subtle"
                        disabled={loading}
                        onClick={() => setEditing(true)}
                      >
                        <Scan />
                        局部遮挡
                      </button>
                      <button
                        className="subtle"
                        onClick={() => clearPhoto()}
                        disabled={loading}
                      >
                        <Trash2 />
                        移除照片
                      </button>
                    </div>
                  )}
                </div>
                {editing && (
                  <PhotoEditor
                    preview={preview}
                    onCancel={() => setEditing(false)}
                    onApply={applyRedaction}
                  />
                )}
                <div
                  className="drop"
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (!loading) setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragging(false);
                    void choose(event.dataTransfer.files[0]);
                  }}
                >
                  <button
                    className={
                      "upload " +
                      (dragging ? "drag " : "") +
                      (preview ? "with-photo" : "")
                    }
                    onClick={() => input.current?.click()}
                    disabled={loading}
                  >
                    {preview ? (
                      <>
                        <img src={preview} alt="已移除元数据的照片预览" />
                        <span className="swap">
                          <RefreshCw />
                          更换照片
                        </span>
                      </>
                    ) : processing ? (
                      <>
                        <LoaderCircle className="spin" />
                        正在本机读取拍摄位置并清理照片…
                      </>
                    ) : (
                      <>
                        <span className="cloud">
                          <UploadCloud size={34} />
                        </span>
                        <strong>拖拽照片到这里</strong>
                        <span>
                          或 <u>点击选择照片</u>
                        </span>
                        <small>静态 JPG、PNG、WebP · 24 MiB 以内（超 3000 万像素自动缩放）</small>
                      </>
                    )}
                  </button>
                </div>
                <input
                  hidden
                  type="file"
                  ref={input}
                  accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                  onChange={(e) => void choose(e.target.files?.[0])}
                />
                {photoError && (
                  <div role="alert">
                    <CircleAlert />
                    {photoError}
                  </div>
                )}
                <p className="safe">
                  <ShieldCheck />
                  {photo
                    ? `已去除元数据 · ${formatSize(photo.size)}。保存时无损优化，推理使用独立副本。`
                    : "先在本机读取拍摄位置，再移除图片中的 EXIF 和 GPS。确认保存后才保留照片。"}
                </p>
              </section>
              <section className="panel address" translate="no">
                <div className="head">
                  <h2>
                    <MapPin />
                    拍摄机位
                  </h2>
                  <div className="tools">
                    {!masked && (
                      <button
                        className="subtle"
                        disabled={loading || processing}
                        onClick={() => setImporting(true)}
                      >
                        <ClipboardPaste />
                        粘贴地址
                      </button>
                    )}
                    <button
                      className="subtle"
                      onClick={() => {
                        setMasked(!masked);
                      }}
                      aria-pressed={masked}
                    >
                      {masked ? <Eye /> : <EyeOff />}
                      {masked ? "显示答案" : "隐藏答案"}
                    </button>
                  </div>
                </div>
                {!masked && photo && (
                  <LocationTools
                    selection={selection}
                    disabled={loading || processing}
                    update={(next, rows, notice) => {
                      setSelection(next);
                      if (rows) setParts(rows);
                      setLocationNotice(notice ?? "");
                      resetStatus();
                    }}
                  />
                )}
                {photo && !masked && (locationNotice || selection) && (
                  <div className="location-note" aria-live="polite">
                    {selection && (
                      <div
                        className="gps-main"
                        data-location-source={
                          selection.source === "照片" ? "photo" : "map"
                        }
                      >
                        <b>{selection.source} GPS</b>{" "}
                        <span>{formatGPS(selection.point)}</span>
                      </div>
                    )}
                    {locationNotice && <span>{locationNotice}</span>}
                  </div>
                )}
                {importing && (
                  <AddressImport
                    onCancel={() => setImporting(false)}
                    onApply={(rows) => {
                      setParts(rows);
                      setImporting(false);
                      if (selection?.source === "地图") {
                        setSelection(afterAddressEdit(selection));
                        setLocationNotice(
                          "已修改地图地址，已解除地图坐标关联；可重新地图选点，或仅按当前地址评分。",
                        );
                      } else {
                        setLocationNotice("");
                      }
                      resetStatus();
                    }}
                  />
                )}
                {masked ? (
                  <div className="locked">
                    <LockKeyhole />
                    <strong>已隐藏拍摄机位</strong>
                    <span>显示答案后可继续编辑</span>
                  </div>
                ) : (
                  <div className="levels">
                    {parts.map((p, i) => (
                      <div className="row" key={p.id}>
                        <input
                          aria-label={"第 " + (i + 1) + " 层级名称"}
                          list="levels"
                          className="level-input"
                          disabled={loading || processing}
                          placeholder="层级名称"
                          autoComplete="off"
                          autoCorrect="off"
                          spellCheck={false}
                          value={p.label}
                          maxLength={50}
                          onChange={(e) =>
                            updatePart(p.id, { label: e.target.value })
                          }
                        />
                        <input
                          className="value-input"
                          aria-label={"真实地址 " + (p.label || i + 1)}
                          placeholder={"填写" + (p.label || "真实地点")}
                          value={p.value}
                          maxLength={200}
                          autoComplete="off"
                          autoCorrect="off"
                          spellCheck={false}
                          disabled={loading || processing}
                          onChange={(e) =>
                            updatePart(p.id, { value: e.target.value })
                          }
                        />
                        <button
                          disabled={parts.length === 1 || loading || processing}
                          aria-label={"删除第 " + (i + 1) + " 层"}
                          onClick={() => {
                            resetStatus();
                            setParts(parts.filter((item) => item.id !== p.id));
                            if (selection?.source === "地图") {
                              setSelection(afterAddressEdit(selection));
                              setLocationNotice(
                                "已修改地图地址，已解除地图坐标关联；可重新地图选点，或仅按当前地址评分。",
                              );
                            }
                          }}
                        >
                          <X />
                        </button>
                      </div>
                    ))}
                    <datalist id="levels">
                      {levels.map((name) => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                  </div>
                )}
                <div className="add">
                  <button
                    disabled={
                      loading || processing || masked || parts.length >= 128
                    }
                    onClick={() => {
                      resetStatus();
                      setParts([...parts, createPart()]);
                    }}
                  >
                    <Plus />
                    添加地址层级
                  </button>
                  <span>
                    {gps && !filled
                      ? "仅按 GPS 评分"
                      : `${filled ? filled + " 层" : "填满 " + parts.length + " 层"} · 每层 ${percent(weight)}`}
                  </span>
                </div>
                <p className="safe">
                  <LockKeyhole />
                  {gps
                    ? selection?.source === "地图"
                      ? "地址与地图 GPS 分开算，取较高分。20 米内（含）GPS 满分；修改地址会解除地图坐标关联。"
                      : "地址与原图 GPS 分开算，取较高分。20 米内（含）GPS 满分；原图 GPS 不会被修改或移除。"
                    : "手填地址仅按地址评分和保存，不会生成 GPS；地址原文仅留在本页。层级可改名，留空不计分。"}
                </p>
                <ScoringGuide topic="address" label="地址和 GPS 怎么计分？" />
              </section>
            </div>
            <section className="panel save-strip" aria-live="polite">
              <div>
                <h2>
                  <Archive />
                  保存为照片挑战
                </h2>
                <p>
                  {storage?.full || insufficient ? (
                    <strong>
                      {!user.admin ? "暂时无法保存这张照片" : storage?.full
                        ? "全站存储已满"
                        : "剩余空间不足以保存这张照片"}
                      ，照片未保存。仍可在下方临时推理，不计入榜单。
                    </strong>
                  ) : photo && photo.size > maxPhotoBytes ? (
                    "处理后超过 24 MiB，不能保存，仍可在下方临时推理。"
                  ) : (
                    "照片可设为私密或公开。地址和 GPS 随答案加密保存在你的账号，登录后可在任意设备查看，不写回图片，也不发给模型。公开照片的成功挑战记录自动计入模型排行，转为私密即退出。下方临时推理不保存照片和答案。"
                  )}
                </p>
                {!!user.admin && storage && (
                  <div className="storage-usage">
                    <progress
                      max={storage.limitBytes || 1}
                      value={
                        storage.full
                          ? storage.limitBytes || 1
                          : storage.usedBytes
                      }
                      aria-label="全站照片空间"
                    />
                    <small>
                      全站已用 {formatSize(storage.usedBytes)} /{" "}
                      {formatSize(storage.limitBytes)}
                    </small>
                    <button
                      className="subtle"
                      onClick={() => refreshStorage((n) => n + 1)}
                    >
                      刷新容量
                    </button>
                  </div>
                )}
              </div>
              {insufficient && !user.admin && <button className="reset" onClick={()=>setInsufficient(false)}>稍后重新尝试</button>}
              <button className="solid" disabled={
                  loading ||
                  processing ||
                  storage?.full ||
                  insufficient ||
                  (!!photo && photo.size > maxPhotoBytes)
                }
                onClick={() => {
                  if (!photo || !valid) {
                    setPhotoError(
                      "请先选择照片，并填写有效地址，或通过地图选点查址带入地址和 GPS。",
                    );
                    return;
                  }
                  setSaving(true);
                }}
              >
                <Archive />
                保存照片
              </button>
            </section>
            {saving && photo && (
              <SavePhoto
                photo={photo}
                orientation={orientation}
                parts={parts}
                gps={gps}
                onFull={(info) => {
                  setStorage(user.admin ? info : undefined);
                  setInsufficient(true);
                  setSaving(false);
                }}
                close={() => setSaving(false)}
                saved={(saved) => {
                  resetSession();
                  location.hash = "photo/" + saved.id;
                }}
              />
            )}
            <ModelFields
              models={models}
              loading={loading}
              settings={settings}
              onDetectBusy={setDetectBusy}
              updateModels={(next, keyOnly) => {
                if (keyOnly) {
                  setModels(next);
                  resetStatus();
                } else updateModels(next);
              }}
            />
            <section className="panel consent" id="privacy">
              <h2>
                <ShieldCheck />
                隐私与免责说明
              </h2>
              <p>
                <strong>首页临时推理不写入照片挑战记录，也不上榜。</strong>要保留记录，请先保存照片，再进入照片详情发起挑战。
                请确认拥有图片使用权，避免上传他人隐私或敏感内容。画面中的人脸、路牌和地标仍可被识别。本站将处理后的照片和模型
                API Key
                转发给所选服务，不发送填写的答案；答案加密保存在你的账号，仅你登录后可见。数据保留和费用以服务商政策为准。地点推测可能有误，请勿用于追踪他人或安全决策。
                使用自定义中转时，接收端地址和所选协议也会随请求发送给本站用于转发，不会写入浏览器存储。
              </p>
              <p>
                <strong>测试记录只做临时任务跟踪。</strong>单次模型调用最长约 60 分钟。开始推理会在本机会话存储留下脱敏摘要（最多约 50 批，24 小时清理）；临时任务状态按登录会话暂存约 70 分钟（容量不足会提前淘汰）。刷新不会自动重发：已发出的继续，未发出的标「未发送」；关闭标签页清空本机记录，未发队列不再发送。测试记录不保存照片、API Key 或中转地址，详情见「使用说明」。单轮时长不代表整段多轮代理任务的总时长。
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={agreed}
                  disabled={loading}
                  onChange={(e) => {
                    setAgreed(e.target.checked);
                    resetStatus();
                  }}
                />
                我已阅读并同意以上说明，授权将照片发送给所选的 {models.length}{" "}
                个模型。
              </label>
            </section>
            {error && (
              <div ref={alertPanel} role="alert">
                <CircleAlert />
                {error}
              </div>
            )}
            {notice && <p role="status">{notice}</p>}
            <div className="actions">
              {loading ? (
                <>
                  <span role="status" className="run-progress">
                    <LoaderCircle className="spin" />
                    {progress}
                  </span>
                  <button onClick={cancelActiveRun}>
                    <OctagonX />
                    取消分析
                  </button>
                </>
              ) : (
                <>
                  {pending.length > 0 && pending.length < models.length && (
                    <button
                      disabled={processing || detectBusy}
                      onClick={() => run(pending)}
                    >
                      只运行新增模型
                    </button>
                  )}
                  <button
                    className="primary"
                    disabled={processing || detectBusy}
                    onClick={() => run(models)}
                  >
                    {shownOutcomes.length
                      ? "重新运行全部模型"
                      : models.length === 1
                        ? "开始拍摄定位"
                        : "依次运行 " + models.length + " 个模型"}
                    <ArrowRight />
                  </button>
                </>
              )}
            </div>
            <section
              className="results"
              translate="no"
              ref={resultPanel}
              aria-live="polite"
            >
              {shownOutcomes.length > 0 && (
                <>
                  <div className="head">
                    <h2>
                      <Trophy />
                      模型排名
                    </h2>
                    {!masked && (
                      <div className="result-actions">
                        <button
                          className="subtle"
                          aria-expanded={showDetails}
                          onClick={() => setShowDetails(!showDetails)}
                        >
                          {showDetails ? <EyeOff /> : <Eye />}
                          {showDetails ? "隐藏预测拍摄位置" : "显示预测拍摄位置"}
                        </button>
                        <button className="subtle" onClick={restart}>
                          <Trash2 /> 清空本次
                        </button>
                      </div>
                    )}
                  </div>
                  {valid ? (
                    <p>
                      同一模型按协议和所选档位分别统计。按本图历次成功的首选均分排名，同分并列，不计入公开榜。
                    </p>
                  ) : (
                    <p>请补全真实地点及层级名称以重新评分。</p>
                  )}
                  <ScoringGuide topic="repeat" label="多次识别怎么算？" />
                  {valid &&
                    ranked.map((item) => {
                      const rank =
                        ranked.findIndex(
                          (other) => rankValue("accuracy",other.score) === rankValue("accuracy",item.score),
                        ) + 1;
                      return (
                        <article className="panel" key={comparisonKey(item)}>
                          <div className="rank">
                            <b>{rank}</b>
                            <div>
                              <strong>{relayModelLabel(item.model)}</strong>
                              {(item.provider === "compatible" || item.provider === "magpie") && (
                                <RelayLabel item={item} />
                              )}
                              <small>
                                {(item.provider !== "compatible" && item.provider !== "magpie") &&
                                  `${providers[item.provider].name} · `}
                                {item.promptVersion} · {thinkingText(item.thinkingSetting as Parameters<typeof thinkingText>[0])}{thinkingReceiptSuffix(item.thinkingChoice ?? item.thinkingRequest, item.thinkingVerified)}
                              </small>
                              <small className="result-measures">
                                {item.history.length > 1 ? `${item.history.length} 次均分 · 中位耗时 ` : "耗时 "}{durationText(item.typicalMs)} ·{" "}
                                 {item.history.length > 1 && "最近一次"}
                                {filled
                                  ? `首选命中 ${item.primary.parts.filter((p) => p.matched).length} / ${filled} 层`
                                  : "首选 GPS"}
                                {item.created && <> · 完成 <time dateTime={new Date(item.created).toISOString()}>{completionTime(item.created)}</time></>}
                              </small>
                              <EvidenceLine {...item} />
                            </div>
                             <strong>{percent(item.score)}</strong>
                           </div>
                           {item.history.length>1 && <details><summary>历次首选得分 · 共 {item.history.length} 次<ChevronDown /></summary>
                                {item.history.map((entry,i)=><p key={i}>第 {i+1} 次 · {percent(entry.primary.score)} · {durationText(entry.durationMs)} · {thinkingText(entry.thinkingSetting as Parameters<typeof thinkingText>[0])}{thinkingReceiptSuffix(entry.thinkingChoice ?? entry.thinkingRequest, entry.thinkingVerified)}{reasoningReceipt(entry.evidence, entry.thinkingSetting)}{entry.created && <> · <time dateTime={new Date(entry.created).toISOString()}>{completionTime(entry.created)}</time></>}</p>)}
                           </details>}
                          {!masked &&
                            showDetails &&
                            item.predictions.map((prediction) => (
                              <details key={prediction.index}>
                                <summary>
                                  {prediction.index === 0
                                     ? (item.history.length > 1 ? "最近一次首选答案" : "首选答案")
                                    : "备选 " + prediction.index}{" "}
                                  · 正确率 {percent(prediction.score)}
                                  <ChevronDown />
                                </summary>
                                <div className="prediction">
                                  <strong>
                                    {prediction.address.find(
                                      (p) => p.label === "full_address",
                                    )?.value ||
                                      prediction.address
                                        .map((p) => p.value)
                                        .filter(Boolean)
                                        .join(" · ")}
                                  </strong>
                                  <ScoreBreakdown
                                    result={prediction}
                                    hasGPS={!!gps}
                                  />
                                  {prediction.parts.map((p, i) => (
                                    <div className="match" key={i}>
                                      <span>{p.label}</span>
                                      <span>{p.guessed || "未识别"}</span>
                                      {p.matched ? (
                                        <Check aria-label="正确" />
                                      ) : (
                                        <X
                                          aria-label="未命中"
                                          className="wrong"
                                        />
                                      )}
                                    </div>
                                  ))}
                                  {prediction.reasoning && (
                                    <p>{prediction.reasoning}</p>
                                  )}
                                  <small>
                                    模型自评信心{" "}
                                    {percent(prediction.confidence * 100)}
                                  </small>
                                </div>
                              </details>
                            ))}
                        </article>
                      );
                    })}
                  {shownOutcomes
                    .filter((item) => item.error)
                    .map((item) => (
                      <article className="panel failed" key={item.id}>
                        <strong>
                          {providers[item.provider].name} ·{" "}
                          {relayModelLabel(item.model)} · {item.thinkingRequest ?? "自动"}
                        </strong>
                        {(item.provider === "compatible" || item.provider === "magpie") && (
                          <RelayLabel item={item} />
                        )}
                        <p>{item.error}</p>
                        {item.diagnostic && (
                          <AnalysisDiagnosticDetails diagnostic={item.diagnostic} />
                        )}
                        {item.provider !== "ollama" &&
                          item.provider !== "magpie" &&
                          (!settings?.[item.provider]?.configured ||
                            !!item.baseUrl) && (
                            <p>
                              本次 API Key 已清空，请在模型设置中重新填写后重试。
                            </p>
                          )}
                        <button
                          disabled={loading || detectBusy}
                          onClick={() => {
                            const config = models.find((m) => m.id === item.id);
                            if (config) void run([config]);
                          }}
                        >
                          <RefreshCw />
                          单独重试
                        </button>
                      </article>
                    ))}
                  <button className="reset results-reset" onClick={restart}>
                    <Trash2 />
                    清空本次数据
                  </button>
                </>
              )}
            </section>
            </>)}
          </>
        )}
        <footer>
          <span>名侦探AI</span>
          {isHome && user && (
            <button onClick={restart}>
              <RotateCcw />
              重新开始
            </button>
          )}
          <button onClick={() => help.current?.showModal()}>使用说明</button>
          <ScoringGuide />
        </footer>
      </main>
      <dialog ref={help} aria-labelledby="guide">
        <div className="head">
          <h2 id="guide">使用说明</h2>
          <button aria-label="关闭说明" onClick={() => help.current?.close()}>
            <X />
          </button>
        </div>
        <h3>上传照片，私下填写答案</h3>
        <p>
          选择照片后可用「局部遮挡」盖住车牌、人脸等内容；遮挡不会修改或移除照片原有的有效
          GPS。浏览器在本机读取位置、清除元数据，请核对自动填写的地点。每行一段，可留空、改名或添加层级。首页临时推理不写入照片挑战记录，也不上榜，事后保存照片也不会补录。保存挑战时，你填写的地址和 GPS 会随照片提交，由本站加密保存在你的账号；只有你登录后可见，不会写回图片或发给模型。
        </p>
        <p>
          原图有效 GPS 只读：不可手动修改或移除，也不受遮挡、修改或清空地址、联网查址影响，也不会提供「移除坐标」；更换照片会重新读取新照片的位置。无
          GPS 时不能手动输入坐标，也不使用离线估算坐标；可直接手填地址，仅按地址评分和保存，不会生成
          GPS。只有在地图上选点、单独同意把所选点坐标发给 OpenStreetMap Nominatim
          查址、得到具体地址并确认后，才会同时带入地址和地图 GPS；只选点、取消、关闭或查址失败都不写入。修改地图带入的地址（含删除层级或粘贴导入）会解除地图坐标关联，仅保留地址评分，可重新选点；原图
          GPS 不受地址修改影响。在线地图会向 OpenStreetMap 请求所浏览区域。
        </p>
        <h3>保存与参与挑战</h3>
        <p>
          注册登录后才可上传、临时推理或参与挑战。先保存照片，再在详情页挑战。每次成功都会记录服务商、模型、完成时间和耗时。本人可查看自己的推测；上传者可查看本图全部匿名记录，登录后可在照片详情查看自己保存的答案。查看已有结果不重复计费；选择再次调用可能产生费用。删除照片会一并删除记录。
        </p>
        <h3>测试记录</h3>
        <p>
          测试记录只是临时任务跟踪，不是识别结果存档。开始模型推理会在当前标签页、当前账号的会话存储中留下脱敏摘要（最多约 50 批，24 小时后清理），可在顶部「测试记录」查看各模型的排队、进行中、成功、失败、已取消或未发送状态，以及耗时和结果摘要。
          服务端按登录会话在内存中保留临时任务状态最长约 70 分钟（单次模型调用上限约 60 分钟），容量不足时可能提前淘汰；候选地点只在临时请求/结果处理路径中使用，不承诺可在刷新后回看。答案对照和评分由服务器按上传者保存的答案自动计算。脱敏摘要不包含照片、API Key、中转地址或端点。单轮调用时间与多轮代理会话时间不同。
          刷新不会自动重新发请求：已发出的任务由服务端继续，刷新后可在「测试记录」找回；尚未发出的模型标为「未发送」，不会自动补发。关闭标签页会清空本机测试记录，未发出的队列不再发送。是否计费以服务商实际为准。
        </p>
        <h3>五类排行与同图对比</h3>
        <p>
          参与榜统计去重后的挑战，推荐榜统计使用评价。准确率、耗时和综合榜按图等权，1 张公开照片即可参榜，1–2 张会标为小样本。公开照片上的成功挑战由服务器按你保存的答案自动计分并计入全站榜，无需另行授权或设置；转为私密即退出全站榜，只计入上传者自己的「我的评分」。可选择 2–4 个模型对比共同照片。
        </p>
        <ScoringGuide label="查看全部计算方式" />
        <h3>设置模型</h3>
        <p>
          使用自己的 API Key 或服务端密钥。使用 Ollama 时，请先运行 ollama pull
           qwen2.5vl:7b。第三方中转站可在模型面板填写接收端地址、选择 Chat Completions（默认）或
          Responses API，并填写该中转自己的 API Key；站点维护者也可用
            COMPATIBLE_BASE_URL / COMPATIBLE_API_KEY 设置可选默认值。请核对每一行的接收端与协议。已有当前目录声明时，自动档按声明解析；没有声明时使用服务商默认，不指定最高档。Magpie 是动态路由：未读到当前目录声明时，显式档位和「请求最高兼容档位」会被拒绝，而不是假装生效。读取目录声明只说明服务商提供的可选值，不证明上游执行；回执里的 thinkingSetting 是服务端解析记录。自动检测协议需单独同意，向 Chat Completions 与 Responses API 各发送最多一次短文本（不含照片或地点，可能计费）；手动切换协议会清空 Key，自动检测匹配成功并采用时只保留本次已确认的同一接收端 Key。
          首页填写的中转地址和协议只保留在本页内存，推理结束后仍保留供后续调用与结果辨认；切换地址、协议或模型服务会清空已填
          API Key。结果卡只标「自定义中转」或「站点默认中转」与协议，不显示中转地址或内部身份指纹。刷新、离开页面、退出登录或点击「重新开始」会清空中转地址、协议和
          Key。
        </p>
        <p>
          只能选择预设模型或从服务商读取的型号。可单独同意一次可能计费的短文本预检，返回型号和响应指纹不是身份证明。正式调用按列表顺序使用同一张处理过的照片和统一提示词，每次调用可能产生费用。本轮推理结束或取消后清空参与行的
          API Key 与预检信息，中转地址和协议仍保留在本页内存，直到刷新、离开、退出登录或重新开始。
        </p>
        <h3>查看得分</h3>
        <p>
          若双方都有 WGS84 坐标，按球面距离计 GPS 分：20 米内（含）100%，200 米
          80%，2 公里 60%，20 公里 40%，200 公里 20%，2000 公里起
          0%。中间按距离的对数连续递减。地址分与 GPS
          分取高，不叠加。缺少坐标时只算地址；只有 GPS 答案而模型未给有效坐标得
          0 分。模型自评信心不计分。
        </p>
        <p>
          每层等权，命中 3 / 4 层即为
          75%。按层级名称及常见别名对照，自定义名称无法对齐时按行号匹配。缺失的预测计为未命中，完整地址作为一层。不同译名可能影响得分。
        </p>
        <p>
          模型排名采用首选答案，展开可核对其他猜测。点击「重新开始」清空本轮照片、API
          Key、地址和结果，不影响已保存的照片或答案。
        </p>
      </dialog>
    </>
  );
}
