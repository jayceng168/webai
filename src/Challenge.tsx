import { useEffect, useState, useRef, useMemo } from "react";
import {
  ArrowLeft,
  ArrowRight,
  LoaderCircle,
  ShieldCheck,
  Link2,
  KeyRound,
  Upload,
  Eye,
  EyeOff,
} from "lucide-react";
import {
  providers,
  validModelName,
  type ProviderSettings,
} from "../server/catalog";
import {
  createModel,
  comparisonKey,
  hasDuplicateModels,
  previewImage,
  thinkingReceiptSuffix,
  type AnalysisDiagnostic,
  type Model,
} from "./analysis";
import {
  api,
  ApiError,
  date,
  durationText,
  message,
  percentage,
  type AutoScore,
  type Member,
  type PhotoScores,
  type Picture,
  type Score,
  post,
} from "./api";
import { PhotoActions } from "./Gallery";
import { Rankings } from "./Rankings";
import { ModelFields, EvidenceLine } from "./ModelFields";
import { AnalysisDiagnosticDetails } from "./AnalysisDiagnostic";
import { modelKey } from "../server/metrics";
import {
  challengeStoredModelId,
  effectiveRelayProtocol,
  isCustomRelay,
  normalizeRelayBaseSafe,
  relayIdentitySignature,
  relayModelDisplay,
  relayProtocolLabel,
  relayRequestHeaders,
} from "./relay";
import { ScoringGuide } from "./ScoringGuide";
import type { PrivateAnswer, LocationVault } from "./vault";
import {
  migrateLegacyAnswer,
  migrateLegacyWithRecovery,
  subscribeAnswersRev,
} from "./legacyAnswers";
import { scoreCandidate } from "./scoring";
import { LocationComparison } from "./LocationComparison";
import { thinkingText } from "../server/thinking";
import type { ThinkingChoice } from "../server/capabilities";
import {
  applyRunScores,
  beginBatch,
  cancelBatch,
  endBatch,
  failRun,
  finishRun,
  isRunCancelled,
  startRun,
} from "./testRuns";
import {
  buildMyRunMap,
  ChallengeRunGroups,
  PhotoHistory,
  SummaryScoreList,
} from "./ChallengeHistory";
type Detail = {
  photo: Picture;
  results: Score[];
  answer?: PrivateAnswer;
  vault?: LocationVault;
};

type StoredIdentity = {
  signature: string;
  status: "pending" | "ready" | "error";
  stored?: string;
  error?: string;
};

function ChallengeImage({ photo }: { photo: Picture }) {
  const { id, orientation = 1 } = photo;
  const path = "/api/photos/" + id + "/image";
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (orientation === 1) return;
    const controller = new AbortController();
    let objectUrl = "";
    fetch(path, {
      signal: controller.signal,
      cache: "no-store",
      redirect: "error",
    })
      .then((response) => {
        if (!response.ok) throw Error();
        return response.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(previewImage(blob, orientation));
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [orientation, path]);
  if (failed) return <p role="alert">无法加载照片，请刷新页面。</p>;
  return (
    <img
      className="challenge-image"
      src={orientation === 1 ? path : url || undefined}
      alt={photo.title}
    />
  );
}

export function Challenge({
  id,
  user,
  login,
  settings,
  onDetectBusy,
}: {
  id: string;
  user: Member | null;
  login: () => void;
  settings?: ProviderSettings;
  onDetectBusy?: (busy: boolean) => void;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [revision, setRevision] = useState(0);
  const [answer, setAnswer] = useState<PrivateAnswer>();
  const [scores, setScores] = useState<PhotoScores>();
  const [locationsHidden, setLocationsHidden] = useState(false);
  const [selectedRun, setSelectedRun] = useState(0);
  const [compareToken, setCompareToken] = useState(0);
  const [myModelFilter, setMyModelFilter] = useState<string | null>(null);
  const [ownerModelFilter, setOwnerModelFilter] = useState<string | null>(null);
  const review = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLElement>(null);
  const ownerPanelRef = useRef<HTMLElement>(null);
  const runFormRef = useRef<HTMLDivElement>(null);
  const [recovery, setRecovery] = useState("");
  const [unlockError, setUnlockError] = useState("");
  const [models, setModels] = useState<Model[]>(() => [createModel("openai")]);
  const [identities, setIdentities] = useState<
    Record<string, StoredIdentity>
  >(() => {
    const initial: Record<string, StoredIdentity> = {};
    for (const item of models) {
      const signature = relayIdentitySignature(item);
      initial[item.id] = isCustomRelay(item)
        ? { signature, status: "pending" }
        : { signature, status: "ready", stored: item.model.trim() };
    }
    return initial;
  });
  const [agreed, setAgreed] = useState(false);
  const [repeat, setRepeat] = useState<Set<string>>(() => new Set());
  const [detecting, setDetecting] = useState(false);
  useEffect(() => {
    onDetectBusy?.(detecting);
    return () => onDetectBusy?.(false);
  }, [detecting, onDetectBusy]);
  const [error, setError] = useState("");
  const [hint, setHint] = useState("");
  const [progress, setProgress] = useState("");
  const [runs, setRuns] = useState<
    Array<
      Pick<Score, "model" | "recorded" | "evidence" | "promptVersion" | "thinkingSetting" | "durationMs" | "thinkingChoice" | "thinkingSource" | "thinkingVerified"> & {
        preflight?: Model["preflight"];
        attempts: number;
        thinkingRequest?: ThinkingChoice;
      }
    >
  >([]);
  const [voting, setVoting] = useState(false);
  const [voteRevision, setVoteRevision] = useState(0);
  const [failures, setFailures] = useState<
    Array<{ model: string; text: string; diagnostic?: AnalysisDiagnostic }>
  >([]);
  const current = useRef<AbortController | null>(null);
  const testRunIds = useRef<string[]>([]);
  const loading = !!progress;
  useEffect(
    () => () => {
      // Leaving for 测试记录 (#tests) is a normal SPA navigation, not a cancel.
      // Keep an already consented challenge batch running in the background.
      if (location.hash !== "#tests" && location.hash !== "#test-runs")
        current.current?.abort();
    },
    [],
  );
  // Saved custom-relay records are keyed by an async fingerprinted model ID.
  // Until that ID is resolved for the current endpoint/protocol/model, never
  // treat a row as cached and never enable a potentially billable request.
  useEffect(() => {
    let cancelled = false;
    const signatures = new Map(
      models.map((item) => [item.id, relayIdentitySignature(item)]),
    );
    setIdentities((old) => {
      let changed = false;
      const next: Record<string, StoredIdentity> = {};
      for (const item of models) {
        const signature = signatures.get(item.id)!;
        const prior = old[item.id];
        if (prior?.signature === signature) {
          next[item.id] = prior;
          continue;
        }
        changed = true;
        next[item.id] = isCustomRelay(item)
          ? { signature, status: "pending" }
          : { signature, status: "ready", stored: item.model.trim() };
      }
      if (Object.keys(next).length !== Object.keys(old).length) changed = true;
      return changed ? next : old;
    });
    const custom = models.filter((item) => isCustomRelay(item));
    if (!custom.length) return () => { cancelled = true; };
    void Promise.all(
      custom.map(async (item) => {
        const signature = signatures.get(item.id)!;
        try {
          return {
            id: item.id,
            signature,
            state: {
              signature,
              status: "ready",
              stored: await challengeStoredModelId(item),
            } as StoredIdentity,
          };
        } catch (err) {
          return {
            id: item.id,
            signature,
            state: {
              signature,
              status: "error",
              error: message(err),
            } as StoredIdentity,
          };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      setIdentities((old) => {
        let changed = false;
        const next = { ...old };
        for (const result of results) {
          if (next[result.id]?.signature !== result.signature) continue;
          next[result.id] = result.state;
          changed = true;
        }
        return changed ? next : old;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [models]);
  useEffect(() => {
    setMyModelFilter(null);
    setOwnerModelFilter(null);
    setAnswer(undefined);
    setSelectedRun(0);
    setDetail(undefined);
    setScores(undefined);
  }, [id]);
  useEffect(() => {
    const ctrl = new AbortController();
    setUnlockError("");
    api<Detail>("photos/" + id, { signal: ctrl.signal })
      .then((value) => {
        if (ctrl.signal.aborted) return;
        setDetail(value);
        if (value.photo.mine && value.answer) {
          setAnswer(value.answer);
          return;
        }
        if (value.photo.mine && value.vault) {
          void migrateLegacyAnswer(id, value.vault).then((result) => {
            if (ctrl.signal.aborted || result.status !== "migrated") return;
            setAnswer(result.answer);
            setDetail((old) =>
              old && old.photo.id === id
                ? { ...old, answer: result.answer, vault: undefined }
                : old,
            );
          });
          return;
        }
        setAnswer(undefined);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setDetail(undefined);
          setAnswer(undefined);
          setError(message(err));
        }
      });
    return () => ctrl.abort();
  }, [id, revision]);
  useEffect(
    () => subscribeAnswersRev(() => setRevision((value) => value + 1)),
    [],
  );
  useEffect(() => {
    if (!user) {
      setScores(undefined);
      return;
    }
    const ctrl = new AbortController();
    api<PhotoScores>("photos/" + id + "/scores", { signal: ctrl.signal })
      .then((value) => {
        if (ctrl.signal.aborted) return;
        setScores(value);
        applyRunScores(id, value.myRuns);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setScores(undefined);
      });
    return () => ctrl.abort();
  }, [id, revision, user?.id]);
  function refresh(deleted = false) {
    setRepeat(new Set());
    setAgreed(false);
    if (deleted) {
      location.hash = "gallery";
      return;
    }
    setRevision((v) => v + 1);
  }
  async function unlock(file?: File) {
    if (!detail?.vault || (!file && !recovery.trim())) return;
    setUnlockError("");
    try {
      if (file && file.size > 8192) throw Error("恢复文件过大。");
      const text = file
        ? await file.text()
        : /^[0-9a-f]{64}$/i.test(recovery.trim())
          ? JSON.stringify({
              application: "名侦探AI",
              version: 1,
              photoId: id,
              key: recovery.trim(),
            })
          : recovery.trim();
      const result = await migrateLegacyWithRecovery(
        id,
        detail.vault,
        text,
      );
      if (result.status === "migrated") {
        setAnswer(result.answer);
        setDetail((old) =>
          old && old.photo.id === id
            ? { ...old, answer: result.answer, vault: undefined }
            : old,
        );
        setRecovery("");
      } else if (result.status === "failed") {
        setUnlockError(result.error);
      }
    } catch {
      setUnlockError("恢复失败，请检查恢复文件或密钥是否与当前照片匹配。");
    }
  }
  async function run() {
    if (current.current || !user) return;
    if (detecting)
      return setError(
        "正在自动检测协议，请等待完成或取消检测后再开始推理。",
      );
    setError("");
    setHint("");
    const identityStates = models.map((item) => identityFor(item));
    if (identityStates.some((state) => !state || state.status === "pending"))
      return setError("正在核对模型身份与已有记录，请稍候再试。");
    const identityError = identityStates.find(
      (state) => state?.status === "error",
    );
    if (identityError?.error)
      return setError("无法核对模型身份：" + identityError.error);
    if (billable && !agreed) return setError("请先勾选授权说明。");
    const needsSettings = models.some(
      (item) => !isCached(item) && !isCustomRelay(item),
    );
    if (billable && needsSettings && !settings)
      return setError("模型配置尚未加载完成。");
    if (hasDuplicateModels(models, comparisonKey)) return setError("请移除重复的模型。");
    for (const item of models) {
      if (isCached(item)) continue;
      const customRelay = isCustomRelay(item);
      if (customRelay) {
        const checked = normalizeRelayBaseSafe(item.baseUrl || "");
        if (!checked.base)
          return setError(
            checked.error ||
              "第三方中转地址无效：仅支持 HTTPS，或本机 localhost/127.0.0.1/[::1] 的 HTTP；不能包含账号、查询参数或片段。",
          );
      }
      const config = settings?.[item.provider];
      if (!validModelName.test(item.model.trim()))
        return setError("请从下拉列表中选择模型，并核对接收端。");
      if (!customRelay && !config?.host)
        return setError(
          item.provider === "compatible"
            ? "请填写第三方中转接收端地址，或核对站点默认接收端。"
            : "请从下拉列表中选择模型，并核对接收端。",
        );
      if (item.provider !== "ollama" && item.provider !== "magpie") {
        if (customRelay && !item.key.trim())
          return setError(
            "填写中转地址后，还需要填写该中转站自己的 API Key。",
          );
        if (!item.key.trim() && !config?.configured)
          return setError(
            "请填写 " + providers[item.provider].name + " 的 API Key。",
          );
        if (item.key.length > 8192 || /[^!-~]/.test(item.key.trim()))
          return setError("请检查 API Key 格式。");
      }
    }
    const controller = new AbortController();
    current.current = controller;
    const runIds = beginBatch(
      "challenge",
      models.map((item) => ({
        provider: item.provider,
        model: item.model.trim(),
        thinking: item.thinking,
      })),
      id,
    );
    testRunIds.current = runIds;
    setFailures([]);
    setRuns([]);
    let anyRecorded = false;
    let anyFailure = false;
    try {
      for (const [i, item] of models.entries()) {
        const runId = runIds[i];
        if (controller.signal.aborted) break;
        if (runId && isRunCancelled(runId)) continue;
        const identity = identityFor(item);
        if (!identity || identity.status !== "ready" || !identity.stored) {
          anyFailure = true;
          setFailures((old) => [
            ...old,
            { model: item.model, text: "模型身份尚未核对完成，未发送请求。" },
          ]);
          continue;
        }
        const identityModel = identity.stored;
        const priorKey = resolvedIdentityKey(item, identity);
        const prior = ownGroups.get(priorKey);
        const sameThinking = prior?.[0]?.thinkingChoice === (item.thinking ?? "auto");
        if (prior && sameThinking && !repeat.has(priorKey)) {
          startRun(runIds[i]);
          finishRun(runIds[i], {
            recorded: false,
            attempts: prior.length,
            promptVersion: prior[0].promptVersion,
            thinkingSetting: prior[0].thinkingSetting,
            thinkingChoice: prior[0].thinkingChoice,
            thinkingSource: prior[0].thinkingSource,
            thinkingVerified: prior[0].thinkingVerified,
            evidence: prior[0].evidence,
          });
          setRuns((old) => [
            ...old,
            {
              model: identityModel,
              recorded: false,
              attempts: prior.length,
              promptVersion: prior[0].promptVersion,
              thinkingSetting: prior[0].thinkingSetting,
              thinkingChoice: prior[0].thinkingChoice,
              thinkingSource: prior[0].thinkingSource,
              thinkingVerified: prior[0].thinkingVerified,
              evidence: prior[0].evidence,
            },
          ]);
          continue;
        }
        if (prior && !sameThinking && !repeat.has(priorKey)) {
          anyFailure = true;
          setFailures((old) => [
            ...old,
            { model: item.model, text: "已有结果使用了不同思考档位；请勾选「再次调用」并重新确认可能产生费用。" },
          ]);
          continue;
        }
        setProgress(
          "正在推理 " + (i + 1) + " / " + models.length + " · " + item.model,
        );
        const body = new FormData();
        body.set("model", item.model.trim());
        body.set("provider", item.provider);
        if (item.thinking) body.set("thinking", item.thinking);
        const headers: Record<string, string> = {
          "X-Photo-Consent": "confirmed",
        };
        if (prior) headers["X-Repeat-Run"] = String(prior.length);
        if (item.key.trim() && item.provider !== "ollama")
          headers["X-Provider-Key"] = item.key.trim();
        if (item.provider === "compatible" || item.provider === "magpie") {
          try {
            Object.assign(headers, relayRequestHeaders(item));
          } catch (err) {
            anyFailure = true;
            setFailures((old) => [
              ...old,
              { model: item.model, text: message(err) },
            ]);
            continue;
          }
        }
        if (item.preflight) headers["X-Compare-Model"] = "yes";
        const runHeader = runId ? startRun(runId) : {};
        if (runHeader["X-Test-Run"]) headers["X-Test-Run"] = runHeader["X-Test-Run"];
        try {
          const result = await api<
            Pick<
              Score,
              | "model"
              | "promptVersion"
              | "evidence"
              | "thinkingSetting"
              | "thinkingChoice"
              | "thinkingSource"
              | "thinkingVerified"
              | "durationMs"
              | "candidates"
            > & { recorded: boolean; attempts: number; storedModelId?: string }
          >(
            "photos/" + id + "/analyze",
            { method: "POST", signal: controller.signal, body, headers },
          );
          if (controller.signal.aborted) continue;
          if (runId && isRunCancelled(runId)) continue;
          const primaryScore =
            answer && result.candidates.length
              ? scoreCandidate(result.candidates[0], answer.parts, answer.gps).score
              : undefined;
          if (runId)
            finishRun(runId, {
              durationMs: result.durationMs,
              thinkingSetting: result.thinkingSetting,
              thinkingRequest: item.thinking,
              thinkingChoice: result.thinkingChoice,
              thinkingSource: result.thinkingSource,
              thinkingVerified: result.thinkingVerified,
              evidence: result.evidence,
              recorded: result.recorded,
              candidateCount: result.candidates.length,
              ...(primaryScore !== undefined ? { score: primaryScore } : {}),
            });
          if (result.recorded) anyRecorded = true;
          setRuns((old) => [
            ...old,
            {
              model: isCustomRelay(item)
                ? (result.storedModelId ?? identityModel)
                : result.model,
              recorded: result.recorded,
              attempts: result.attempts,
              promptVersion: result.promptVersion,
              thinkingSetting: result.thinkingSetting,
              thinkingRequest: item.thinking,
              thinkingChoice: result.thinkingChoice,
              thinkingSource: result.thinkingSource,
              thinkingVerified: result.thinkingVerified,
              durationMs: result.durationMs,
              evidence: result.evidence,
              preflight: item.preflight,
            },
          ]);
        } catch (err) {
          if (runId && isRunCancelled(runId)) continue;
          if (!controller.signal.aborted) {
            anyFailure = true;
            if (runId) failRun(runId);
            const apiError = err instanceof ApiError ? err : undefined;
            setFailures((old) => [
              ...old,
              {
                model: item.model,
                text: message(err),
                diagnostic: apiError?.diagnostic,
              },
            ]);
          }
        }
      }
    } finally {
      endBatch(runIds);
      testRunIds.current = [];
      current.current = null;
      setProgress("");
      setAgreed(false);
      setModels((old) =>
        old.map((m) => ({ ...m, key: "", preflight: undefined })),
      );
      if (anyRecorded) refresh();
      else if (!billable && !anyFailure) resultsRef.current?.scrollIntoView({ block: "nearest" });
    }
  }
  async function vote(row: Score, value: 1 | -1) {
    if (
      !user ||
      !detail?.photo.visible ||
      detail.photo.mine ||
      !row.ownRun ||
      voting ||
      loading
    )
      return;
    const next = row.vote === value ? null : value;
    setVoting(true);
    setError("");
    try {
      await post("photos/" + id + "/vote", {
        provider: row.provider,
        model: row.model,
        vote: next ?? 0,
      });
      setDetail((old) =>
        old
          ? {
              ...old,
              results: old.results.map((item) =>
                item.provider === row.provider && item.model === row.model
                  ? { ...item, vote: next }
                  : item,
              ),
            }
          : old,
      );
      setVoteRevision((n) => n + 1);
    } catch (err) {
      setError(message(err));
    } finally {
      setVoting(false);
    }
  }
  const photo = detail?.photo;
  const ownGroups = useMemo(()=> {
    const groups = new Map<string, Score[]>();
    for (const row of detail?.results ?? []) {
      if (!row.ownRun) continue;
      const key = modelKey(row);
      const group = groups.get(key);
      if (group) group.push(row); else groups.set(key,[row]);
    }
    for (const list of groups.values()) list.sort((a,b)=>b.attempt-a.attempt);
    return groups;
  },[detail]);
  function identityFor(item: Model) {
    const state = identities[item.id];
    return state && state.signature === relayIdentitySignature(item)
      ? state
      : undefined;
  }
  function resolvedIdentityKey(item: Model, state: StoredIdentity) {
    return modelKey({
      provider: item.provider,
      model: state.stored || item.model.trim(),
    });
  }
  function priorFor(item: Model) {
    const state = identityFor(item);
    if (!state || state.status !== "ready" || !state.stored) return undefined;
    const prior = ownGroups.get(resolvedIdentityKey(item, state));
    if (!prior?.length) return prior;
    return prior;
  }
  function isCached(item: Model) {
    const state = identityFor(item);
    if (!state || state.status !== "ready" || !state.stored) return false;
    const key = resolvedIdentityKey(item, state);
    const prior = ownGroups.get(key);
    return !!prior?.length && prior[0]?.thinkingChoice === (item.thinking ?? "auto") && !repeat.has(key);
  }
  const priorModels = models.filter((item) => (priorFor(item)?.length ?? 0) > 0);
  const identitiesResolved = models.every(
    (item) => identityFor(item)?.status === "ready",
  );
  const identityFailure = models
    .map((item) => identityFor(item))
    .find((state) => state?.status === "error");
  const billable = models.filter((item) => !isCached(item)).length;
  const myScores = scores?.myScores ?? [];
  const myRuns = scores?.myRuns ?? [];
  const myRunMap = useMemo(() => buildMyRunMap(myRuns), [myRuns]);
  const myScoreMap = useMemo(() => {
    const map = new Map<string, AutoScore>();
    for (const item of myScores) map.set(modelKey(item), item);
    return map;
  }, [myScores]);
  const ownGroupList = useMemo(() => Array.from(ownGroups.values()), [ownGroups]);
  const ownCount = useMemo(
    () => ownGroupList.reduce((sum, list) => sum + list.length, 0),
    [ownGroupList],
  );
  const distinctModelCount = useMemo(() => {
    const keys = new Set<string>();
    for (const row of detail?.results ?? []) keys.add(modelKey(row));
    return keys.size;
  }, [detail]);
  const headlineScores = photo?.mine && scores?.photoScores?.length
    ? scores.photoScores
    : myScores;
  const bestHeadlineScore = headlineScores.length
    ? Math.max(...headlineScores.map((item) => item.value))
    : undefined;
  const handleSelectMySummary = (item: AutoScore) => {
    const key = modelKey(item);
    setMyModelFilter((current) => (current === key ? null : key));
  };
  const handleSelectOwnerSummary = (item: AutoScore) => {
    const key = modelKey(item);
    setOwnerModelFilter((current) => (current === key ? null : key));
  };
  return (
    <section className="subpage challenge-page">
      <div className="head">
        <a href="#gallery">
          <ArrowLeft />
          照片广场
        </a>
        {!!photo?.visible && (
          <button
            className="reset"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(location.href);
                setHint("挑战链接已复制。");
              } catch {
                setHint("可复制浏览器地址栏中的挑战链接。");
              }
            }}
          >
            <Link2 />
            复制挑战链接
          </button>
        )}
      </div>
      {hint && <small>{hint}</small>}
      {photo && detail ? (
        <>
          <div className="panel challenge challenge-overview">
            <div className="challenge-media">
              <ChallengeImage key={photo.id} photo={photo} />
            </div>
            <div className="challenge-meta">
              <div className="challenge-title-row">
                <h1>{photo.title}</h1>
                <p className="challenge-subtitle">
                  <span>
                    {photo.author} · {date(photo.created)}
                  </span>
                  <span
                    className={`challenge-visibility-pill${
                      photo.visible ? "" : " is-private"
                    }`}
                  >
                    {photo.visible ? "公开挑战" : "私密照片"}
                  </span>
                </p>
              </div>
              <PhotoActions
                photo={photo}
                user={user}
                login={login}
                refresh={refresh}
              />
              {user && (
                <div className="challenge-kpis" aria-label="本图挑战统计">
                  <div className="challenge-kpi">
                    <span>{photo.mine ? "本图成功记录" : "全站成功记录"}</span>
                    <strong>
                      {(photo.mine ? detail.results.length : photo.runs).toLocaleString()}
                    </strong>
                  </div>
                  <div className="challenge-kpi">
                    <span>我的成功记录</span>
                    <strong>{ownCount.toLocaleString()}</strong>
                  </div>
                  <div className="challenge-kpi">
                    <span>{photo.mine ? "已测模型数" : "我的模型数"}</span>
                    <strong>
                      {(photo.mine ? distinctModelCount : ownGroups.size).toLocaleString()}
                    </strong>
                  </div>
                  <div className="challenge-kpi">
                    <span>{photo.mine && scores?.photoScores?.length ? "最高模型均分" : "我的最高均分"}</span>
                    <strong>
                      {bestHeadlineScore !== undefined ? percentage(bestHeadlineScore) : "—"}
                    </strong>
                  </div>
                </div>
              )}
              <div className="challenge-jumps">
                <button
                  type="button"
                  onClick={() => resultsRef.current?.scrollIntoView({ block: "start" })}
                >
                  跳至我的结果
                </button>
                {!!photo.mine && user && (
                  <button
                    type="button"
                    onClick={() => ownerPanelRef.current?.scrollIntoView({ block: "start" })}
                  >
                    跳至答案与记录
                  </button>
                )}
                {user && (
                  <button
                    type="button"
                    onClick={() => runFormRef.current?.scrollIntoView({ block: "start" })}
                  >
                    前往推理
                  </button>
                )}
              </div>
            </div>
          </div>
          <section
            className="panel challenge-results-panel"
            ref={resultsRef}
            id="challenge-my-results"
          >
            <div className="challenge-section-head">
              <div>
                <h2>我的模型结果</h2>
                <small>
                  {ownCount > 0
                    ? `${ownCount.toLocaleString()} 次成功 · ${ownGroups.size.toLocaleString()} 个模型 · 完成时间均为北京时间`
                    : user
                      ? "还没有你账号的推理记录。"
                      : "登录后可查看你的推理记录。"}
                  {!!ownGroups.size && !!photo.visible && !photo.mine &&
                    " · 可按使用体验投票，再点一次撤回。信心不等于准确率。"}
                </small>
              </div>
            </div>
            {!!myScores.length && (
              <SummaryScoreList
                title="我的自动评分摘要"
                className="my-scores-summary"
                items={myScores}
                entity="模型评分摘要"
                guideLabel="自动评分怎么算？"
                activeModelKey={myModelFilter}
                onSelectModel={handleSelectMySummary}
              />
            )}
            {ownGroupList.length > 0 && (
              <ChallengeRunGroups
                groups={ownGroupList}
                myScoreMap={myScoreMap}
                myRunMap={myRunMap}
                photoMine={!!photo.mine}
                locationsHidden={locationsHidden}
                voting={voting}
                loading={loading}
                onVote={(item, value) => void vote(item, value)}
                filterModelKey={myModelFilter}
                onClearModelFilter={() => setMyModelFilter(null)}
              />
            )}
          </section>
          {!!photo.mine && user && (
            <section
              className="panel vault-panel challenge-owner-panel"
              ref={ownerPanelRef}
              id="challenge-owner-panel"
              translate="no"
            >
              <h2>
                <KeyRound />
                上传者答案
              </h2>
              <p>只有照片主人能看到这里的真实拍摄地址、GPS 和完整自动评分。</p>
              {answer ? (
                <>
                  <div className="location-review" ref={review}>
                    <button className="subtle" aria-expanded={!locationsHidden} onClick={()=>setLocationsHidden(!locationsHidden)}>
                      {locationsHidden ? <Eye/> : <EyeOff/>}
                      {locationsHidden ? "显示位置对照" : "隐藏位置对照"}
                    </button>
                    {locationsHidden ? <small>本页暂时隐藏位置（含对照卡片、预测坐标与距离明细）。</small> :
                      <LocationComparison answer={answer} rows={detail.results} selected={selectedRun} choose={setSelectedRun} myRuns={myRuns} compareToken={compareToken} />}
                  </div>
                  {!!scores?.photoScores?.length && (
                    <SummaryScoreList
                      title="本图自动评分（全部账号等权）"
                      className=""
                      items={scores.photoScores}
                      entity="本图自动评分"
                      guideLabel="多次识别怎么算？"
                      showPeople
                      activeModelKey={ownerModelFilter}
                      onSelectModel={handleSelectOwnerSummary}
                    />
                  )}
                </>
              ) : detail.vault ? (
                <>
                  <p>
                    这是旧版加密保存的答案。选择之前下载的恢复文件或输入恢复密钥，恢复后会自动升级为服务器答案。升级前仍可在这里核对。
                  </p>
                  <label className="recovery-upload">
                    <Upload />
                    选择旧版答案恢复文件
                    <input
                      type="file"
                      accept="application/json,.json"
                      onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        if (file) void unlock(file);
                        e.currentTarget.value = "";
                      }}
                    />
                  </label>
                  <label>
                    也可粘贴 64 位恢复密钥
                    <input
                      className="recovery-key"
                      type="password"
                      maxLength={64}
                      value={recovery}
                      onChange={(e) => setRecovery(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <button
                    className="reset"
                    disabled={!recovery}
                    onClick={() => void unlock()}
                  >
                    恢复旧版答案
                  </button>
                  {unlockError && <p role="alert">{unlockError}</p>}
                </>
              ) : (
                <p>这张照片还没有保存答案，暂时没有自动评分。</p>
              )}
              {detail.results.length ? (
                <PhotoHistory
                  rows={detail.results}
                  answer={answer}
                  hidden={locationsHidden}
                  myRuns={myRuns}
                  externalModelKey={ownerModelFilter}
                  onClearExternalModel={() => setOwnerModelFilter(null)}
                  compare={(index) => {
                    setSelectedRun(index);
                    setCompareToken((n) => n + 1);
                    setLocationsHidden(false);
                    requestAnimationFrame(() =>
                      review.current?.scrollIntoView({ block: "start" }),
                    );
                  }}
                />
              ) : !answer && <p>还没有成功的识别记录。在本页完成挑战后即可查看。</p>}
            </section>
          )}
          {user ? (
            <div ref={runFormRef} id="challenge-run-form">
              <ModelFields
                settings={settings}
                models={models}
                loading={loading}
                onDetectBusy={setDetecting}
                updateModels={(next, keys) => {
                  setError("");
                  setModels(next);
                  if (!keys) { setAgreed(false); setRepeat(new Set()); }
                }}
              />
              <section className="panel consent">
                <h2>
                  <ShieldCheck />
                  挑战授权与免责
                </h2>
                <p>
                  发送的照片不含答案。每次成功都会保存服务商、模型、推测、完成时间和耗时，仅本人和上传者可查看明细。相同模型多次成功先算个人均分，再按账号等权汇总，不会增加参与次数或票数。上传者保存的答案只用于服务器自动计分，仅上传者本人可查看答案与全部分数。推理可能有误，请勿用于追踪他人。进度可在顶部「测试记录」查看；刷新不会重复调用。单次模型调用最长约 60 分钟，临时任务记录最长约 70 分钟，可能因容量提前淘汰。单轮调用时长不代表多轮代理会话总时长。
                </p>
                {!identitiesResolved && (
                  <p className="model-identity-status" role="status">
                    {identityFailure?.error
                      ? "无法核对模型身份：" + identityFailure.error
                      : "正在核对中转模型身份与已有记录，核对完成前不会发送推理请求。"}
                  </p>
                )}
                {priorModels.length>0 && <div className="repeat-choices">
                  <strong>已有结果默认复用，不再次收费</strong>
                  {priorModels.map(item=>{
                    const state = identityFor(item);
                    if (!state || state.status !== "ready" || !state.stored) return null;
                    const key = resolvedIdentityKey(item, state);
                    const prior = ownGroups.get(key);
                    if (!prior) return null;
                     const sameThinking = prior[0]?.thinkingChoice === (item.thinking ?? "auto");
                     return <label key={item.id}><input type="checkbox" disabled={loading || !identitiesResolved} checked={repeat.has(key)} onChange={event=>{
                      const next = new Set(repeat);
                      if (event.target.checked) next.add(key); else next.delete(key);
                      setRepeat(next); setAgreed(false);
                     }} />再次调用 {providers[item.provider].name} · {item.model}{item.provider === "magpie" || item.provider === "compatible" ? " · " + relayProtocolLabel(effectiveRelayProtocol(item)) : ""} · {item.thinking ?? "自动"}（已有 {prior.length} 次{sameThinking ? "" : " · 思考档位不同"}，可能计费）</label>;
                  })}
                </div>}
                <ScoringGuide topic="repeat" label="查看重复挑战计算方式" />
                {billable>0 && <label>
                  <input
                    type="checkbox"
                    checked={agreed}
                    disabled={loading}
                    onChange={(e) => setAgreed(e.target.checked)}
                  />
                  我已阅读并同意以上说明，授权将照片发送给 {billable} 个模型，可能产生费用。
                </label>}
              </section>
              <div className="actions">
                {loading ? (
                  <>
                    <span role="status" className="run-progress">
                      <LoaderCircle className="spin" />
                      {progress}
                    </span>
                    <button
                      onClick={() => {
                        if (testRunIds.current.length)
                          cancelBatch(testRunIds.current);
                        current.current?.abort();
                        setHint("已取消后续推理，已发送的照片无法撤回。");
                      }}
                    >
                      取消分析
                    </button>
                  </>
                ) : (
                  <button className="primary" disabled={voting || !identitiesResolved || detecting} onClick={run}>
                    {!billable ? "查看已有结果" : repeat.size ? "确认再次调用" : "开始挑战"}
                    <ArrowRight />
                  </button>
                )}
              </div>
              {runs.length > 0 && (
                <section className="panel run-receipt" aria-live="polite" translate="no">
                  <h2>本次模型推理</h2>
                  {runs.map((row, i) => (
                    <p key={i} className="model-receipt-row">
                        {relayModelDisplay(row.model)} · {row.promptVersion} · {thinkingText(row.thinkingSetting as Parameters<typeof thinkingText>[0])}{thinkingReceiptSuffix(row.thinkingChoice ?? row.thinkingRequest, row.thinkingVerified)} ·{" "}
                      {typeof row.durationMs === "number" && <>{durationText(row.durationMs)} · </>}
                      {row.recorded
                        ? row.attempts===1 ? "已记录首次结果" : `已记录第 ${row.attempts} 次结果，按个人均分计入`
                        : "已读取已有结果，未重复调用"}
                      <EvidenceLine {...row} />
                    </p>
                  ))}
                  <button
                    className="reset"
                    onClick={() =>
                      resultsRef.current?.scrollIntoView({ block: "start" })
                    }
                  >
                    查看我的结果
                  </button>
                </section>
              )}
              {failures.map((failure, i) => (
                <div className="failed" key={i}>
                  <p role="alert">{failure.model} · {failure.text}</p>
                  {failure.diagnostic && (
                    <AnalysisDiagnosticDetails diagnostic={failure.diagnostic} />
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="actions">
              <button className="primary" onClick={login}>
                登录后挑战
                <ArrowRight />
              </button>
            </div>
          )}
          {!!photo.visible && (
            <Rankings
              user={user}
              photo={id}
              login={login}
              refreshToken={voteRevision}
            />
          )}
        </>
      ) : (
        !error && <p>读取照片中…</p>
      )}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
