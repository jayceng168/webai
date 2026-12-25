import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Map, LocateFixed, X, Search, Check } from "lucide-react";
import { formatGPS, reversePoint } from "./geocoding";
import {
  canPickMap,
  canRemoveCoordinates,
  confirmMapLookup,
  type LocationSource,
  type Selection,
} from "./location";
import { message, percentage } from "./api";
import type { Coordinates, LocationPart, RankedCandidate } from "./scoring";

export type { Selection } from "./location";
const PointMap = lazy(() => import("./PointMap"));

type Mode = "map" | "lookup";
type Suggestion = {
  point: Coordinates;
  source: LocationSource;
  rows: LocationPart[];
};
const NO_ADDRESS =
  "该点附近未找到具体地址，未修改任何地址或坐标。";

// The lookup error must say what actually stays in place: a photo's own GPS
// is locked and untouched, an existing map point is kept, and with no GPS
// nothing at all is written.
function lookupFailure(
  err: unknown,
  hasPhotoGps: boolean,
  hasMapGps: boolean,
) {
  const raw = err instanceof Error && err.message ? message(err) : "";
  const noAddress = raw.includes("未找到具体地址");
  const unavailable = raw.includes("查址服务暂时不可用");
  if (!noAddress && !unavailable) return raw || NO_ADDRESS;
  const what = noAddress
    ? "该点附近未找到具体地址"
    : "查址服务暂时不可用";
  if (hasPhotoGps)
    return `${what}，未修改地址栏；原图 GPS 保持不变，可重试或手动填写地址，原图 GPS 仍参与评分。`;
  if (hasMapGps)
    return `${what}，未修改地址栏；当前地图坐标和地址仍保留，可重试或更换选点，也可关闭后手动填写地址（仅按地址评分）。`;
  return `${what}，未写入任何坐标或地址。请更换选点重试，或关闭后手动填写地址（仅按地址评分）。`;
}

export function LocationTools({
  selection,
  disabled,
  update,
}: {
  selection?: Selection;
  disabled: boolean;
  update: (
    selection?: Selection,
    rows?: LocationPart[],
    notice?: string,
  ) => void;
}) {
  const [mode, setMode] = useState<Mode>();
  return (
    <div className="location-tools">
      {canPickMap(selection) && (
        <button
          disabled={disabled}
          title={
            selection?.source === "地图"
              ? "重新在地图上选择拍摄位置"
              : "在地图上选择拍摄位置并联网查址"
          }
          onClick={() => setMode("map")}
        >
          <Map />
          地图选点
        </button>
      )}
      {selection && (
        <>
          <button
            className="lookup"
            disabled={disabled}
            onClick={() => setMode("lookup")}
          >
            <Search />
            联网查址
          </button>
          {canRemoveCoordinates(selection) && (
            <button
              className="subtle"
              disabled={disabled}
              onClick={() =>
                update(
                  undefined,
                  undefined,
                  "已移除地图坐标，当前地址保留；仅按地址评分。",
                )
              }
            >
              移除坐标
            </button>
          )}
        </>
      )}
      {mode && (
        <LocationDialog
          key={mode}
          mode={mode}
          initial={selection}
          close={() => setMode(undefined)}
          apply={(next, rows, notice) => {
            update(next, rows, notice);
            setMode(undefined);
          }}
        />
      )}
    </div>
  );
}

function LocationDialog({
  mode,
  initial,
  close,
  apply,
}: {
  mode: Mode;
  initial?: Selection;
  close: () => void;
  apply: (selection: Selection, rows?: LocationPart[], notice?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  // Re-opening the map on an already confirmed map point keeps that point as
  // a provisional pin; a photo's own GPS is never edited through this dialog.
  const start = mode === "lookup" || initial?.source === "地图" ? initial : undefined;
  const [online, setOnline] = useState(false);
  const [picked, setPicked] = useState<Selection | undefined>(start);
  const [text, setText] = useState(start ? formatGPS(start.point) : "");
  const [suggestion, setSuggestion] = useState<Suggestion>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => {
      controller.current?.abort();
      controller.current = null;
    };
  }, []);
  function choose(next: Selection) {
    controller.current?.abort();
    controller.current = null;
    setBusy(false);
    setError("");
    setSuggestion(undefined);
    setPicked(next);
    setText(formatGPS(next.point));
  }
  async function lookup() {
    if (!picked || busy) return;
    controller.current?.abort();
    const ctrl = new AbortController();
    controller.current = ctrl;
    const request = { point: { ...picked.point }, source: picked.source };
    const hasPhotoGps = request.source === "照片";
    const hasMapGps = request.source === "地图" && initial?.source === "地图";
    setBusy(true);
    setError("");
    setSuggestion(undefined);
    try {
      const rows = await reversePoint(request.point, ctrl.signal);
      if (ctrl.signal.aborted || controller.current !== ctrl) return;
      if (request.source === "地图") {
        const confirmed = confirmMapLookup(request.point, rows);
        if (!confirmed) throw Error(NO_ADDRESS);
        setSuggestion({
          point: confirmed.selection.point,
          source: "地图",
          rows: confirmed.rows,
        });
      } else {
        // A photo's own GPS stays locked; only address rows are suggested.
        setSuggestion({ point: request.point, source: "照片", rows });
      }
    } catch (err) {
      if (!ctrl.signal.aborted && controller.current === ctrl)
        setError(lookupFailure(err, hasPhotoGps, hasMapGps));
    } finally {
      if (controller.current === ctrl) setBusy(false);
    }
  }
  function confirmSuggestion() {
    if (!suggestion) return;
    if (suggestion.source === "照片") {
      apply(
        { point: suggestion.point, source: "照片" },
        suggestion.rows,
        "已填入查址建议，原图 GPS 保持不变；可在下方逐层修正。",
      );
      return;
    }
    const confirmed = confirmMapLookup(suggestion.point, suggestion.rows);
    if (!confirmed) {
      setError(lookupFailure(new Error(NO_ADDRESS), false, initial?.source === "地图"));
      return;
    }
    apply(
      confirmed.selection,
      confirmed.rows,
      initial?.source === "地图"
        ? "已更新地图查址地址，仍关联此地图坐标；修改地址后会解除坐标关联。"
        : "已按地图选点查址结果带入地址和 GPS；修改地址后会解除地图坐标关联。",
    );
  }
  return (
    <dialog
      className="point-dialog"
      ref={dialog}
      onCancel={close}
      aria-labelledby="point-title"
    >
      <div className="head">
        <h2 id="point-title">
          <LocateFixed />
          {mode === "map" ? "地图选点并查址" : "联网查址"}
        </h2>
        <button onClick={close} aria-label="关闭定位">
          <X />
        </button>
      </div>
      {mode === "map" ? (
        <>
          {!online ? (
            <div className="map-consent">
              <p>
                在线地图由 OpenStreetMap 提供。同意并加载后，地图服务会收到浏览区域和
                IP，可能推断所在位置。此步骤只加载地图，不会发送你选择的拍摄点。
              </p>
              <button className="reset" onClick={() => setOnline(true)}>
                <Map />
                同意并加载地图
              </button>
            </div>
          ) : (
            <>
              <Suspense fallback={<p>正在载入地图…</p>}>
                <PointMap
                  point={picked?.point}
                  select={(point) => choose({ point, source: "地图" })}
                />
              </Suspense>
              <p className="map-pending" aria-live="polite">
                {picked ? (
                  <>
                    <b>待确认选点</b> <span>{text}</span>
                  </>
                ) : (
                  "请在地图上点击拍摄位置。仅选点不会写入坐标或地址，查到具体地址并确认后才会带入。"
                )}
              </p>
            </>
          )}
        </>
      ) : (
        <>
          {picked && (
            <p className="dialog-point">
              <b>{picked.source} GPS</b> <span>{formatGPS(picked.point)}</span>
            </p>
          )}
          <p>
            {picked?.source === "地图"
              ? "可联网查找附近地址更新地址栏。确认后仍关联此地图坐标；之后修改地址会解除坐标关联。"
              : "可联网查找附近地址填入地址栏。原图有效 GPS 会保持不变，不会被修改或移除。"}
          </p>
        </>
      )}
      <p>
        联网查址需要单独同意：浏览器会把{picked ? "此点的精确坐标" : "所选点的精确坐标"}
        直接发给 OpenStreetMap 的 Nominatim 服务。对方可见 IP 和本站域名，不会收到照片、账号、API
        Key 或已有地址。敏感位置请勿使用。
      </p>
      {!suggestion && (
        <button
          className="solid"
          disabled={!picked || busy}
          onClick={() => void lookup()}
        >
          <Search />
          {busy ? "正在查址…" : "同意发送此坐标并查址"}
        </button>
      )}
      {error && <div role="alert">{error}</div>}
      {suggestion && (
        <div className="address-preview">
          <b>附近地址 · 请核对</b>
          <p>
            {suggestion.rows
              .map((row) => row.value)
              .filter(Boolean)
              .join(" · ")}
          </p>
          <small className="osm-credit">
            ©{" "}
            <a
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noreferrer"
            >
              OpenStreetMap 贡献者
            </a>{" "}
            · 可能是附近道路或建筑，不一定是拍摄点。
          </small>
          <p>
            {suggestion.source === "照片"
              ? "确认后只替换地址栏；原图 GPS 保持不变。"
              : "确认后将同时带入以上地址和地图选点坐标，作为本次评分答案；之后修改地址会解除坐标关联。"}
          </p>
          <button className="solid" onClick={confirmSuggestion}>
            <Check />
            {suggestion.source === "照片"
              ? "确认并填入地址栏"
              : "确认并带入地址和 GPS"}
          </button>
        </div>
      )}
      <button className="subtle" onClick={close}>
        取消，保留原答案
      </button>
    </dialog>
  );
}

export function ScoreBreakdown({
  result,
  hasGPS,
  showCoordinates = true,
}: {
  result: RankedCandidate;
  hasGPS: boolean;
  showCoordinates?: boolean;
}) {
  const { meters, gps, addressScore, gpsScore, basis, parts } = result;
  const distance =
    meters === undefined
      ? ""
      : meters < 1000
        ? `${meters > 20 && meters < 20.05 ? ">20" : Number(meters.toFixed(1))} 米`
        : `${Number((meters / 1000).toFixed(2))} 公里`;
  if (!hasGPS && !gps) return null;
  return (
    <div className="score-breakdown">
      {showCoordinates && gps && <small>预测坐标 {formatGPS(gps)}</small>}
      {!!parts.length && <small>地址 {percentage(addressScore)}</small>}
      {hasGPS && (
        <small>
          {gpsScore === undefined
            ? "模型未给有效坐标"
            : `相距 ${distance} · GPS ${percentage(gpsScore)}`}
        </small>
      )}
      {hasGPS && (
        <strong>
          {basis === "both"
            ? "两项同分"
            : basis === "gps"
              ? gpsScore === undefined
                ? "无有效预测，得 0 分"
                : "采用 GPS 分"
              : "采用地址分"}
        </strong>
      )}
    </div>
  );
}
