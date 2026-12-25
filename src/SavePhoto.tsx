import { useState, useRef, useEffect } from "react";
import { Archive, X, Check } from "lucide-react";
import {
  api,
  message,
  StorageFullError,
  type StorageInfo,
  type Picture,
} from "./api";
import { compact, type LocationPart, type Coordinates } from "./scoring";
export function SavePhoto({
  photo,
  orientation,
  parts,
  gps,
  close,
  saved,
  onFull,
}: {
  photo: Blob;
  orientation: number;
  parts: LocationPart[];
  gps?: Coordinates;
  close: () => void;
  saved: (photo: Picture) => void;
  onFull: (info?: StorageInfo) => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState("");
  const [visible, setVisible] = useState(false);
  const [consent, setConsent] = useState(false);
  const [photoId, setPhotoId] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    modal.current?.showModal();
  }, []);
  async function save() {
    if (!consent || busy) return;
    const caption = compact(title);
    if (
      caption &&
      ((gps &&
        ([-1, 1].some((sign) =>
          [gps.lat, gps.lng].some((n) =>
            title.includes((n * sign).toFixed(5).slice(0, -1)),
          ),
        ) ||
          /[+-]?\d{1,2}\.\d+\s*[,， ]\s*[+-]?\d{1,3}\.\d+/.test(title))) ||
        parts.some(({ value }) => {
          const part = compact(value);
          return (
            part === caption || (part.length >= 2 && caption.includes(part))
          );
        }))
    ) {
      setError("标题可能包含真实地点。请更换标题或留空。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = new FormData();
      body.set(
        "answer",
        JSON.stringify(gps ? { parts, gps } : { parts }),
      );
      body.set("title", title);
      body.set("visible", visible ? "1" : "0");
      body.set("image", photo, "photo.jpg");
      const result = await api<Picture>("photos", {
        method: "POST",
        headers: {
          "X-Photo-Consent": "store",
          ...(orientation === 1
            ? {}
            : { "X-Photo-Orientation": String(orientation) }),
        },
        body,
      });
      setPhotoId(result.id);
    } catch (err) {
      if (err instanceof StorageFullError) {
        onFull(err.storage);
        return;
      }
      setError(message(err));
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={modal}
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else close();
      }}
      aria-labelledby="save-title"
      className="save-dialog"
    >
      <div className="head">
        <h2 id="save-title">
          <Archive />
          保存照片挑战
        </h2>
        <button disabled={busy} aria-label="取消保存" onClick={close}>
          <X />
        </button>
      </div>
      {photoId ? (
        <>
          <p>照片已保存。地址和 GPS 答案已加密保存在你的账号，登录后可在任意设备查看；不会写回图片，也不会发给模型。</p>
          <strong>{title.trim() || "线索照片"}</strong>
          <button
            className="reset"
            onClick={() =>
              saved({
                id: photoId,
                title: title.trim() || "线索照片",
                visible: Number(visible),
                created: Date.now(),
                mine: 1,
                author: "",
                stars: 0,
                starred: 0,
                runs: 0,
                played: 0,
              })
            }
          >
            <Check />
            完成并查看照片
          </button>
        </>
      ) : (
        <>
          <label>
            照片标题
            <input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setError("");
              }}
              maxLength={40}
              spellCheck={false}
              placeholder="可留空，请勿填写答案或个人信息"
              autoComplete="off"
            />
          </label>
          <label>
            可见范围
            <select
              value={visible ? "1" : "0"}
              onChange={(e) => {
                setVisible(e.target.value === "1");
                setConsent(false);
              }}
            >
              <option value="0">仅自己与管理员可见</option>
              <option value="1">公开到照片广场</option>
            </select>
          </label>
          <p>
            你核对的地址和 GPS 会作为答案提交，由本站加密保存在你的账号，只有你登录后可见，换设备登录同一账号也能查看。答案不会写回图片，也不会发给模型。
          </p>
          <p>
            {visible
              ? "照片图片与标题可公开浏览，登录访客可用模型推理。"
              : "其他用户看不到私密照片。"}
            照片画面仍可能暴露地点线索。上传后答案锁定，照片仅可由你或管理员删除。公开照片的成功挑战记录会自动计入公开排行，转为私密即退出排行。
          </p>
          <label className="checkline">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            我拥有图片使用权，已核对答案并同意以上保存和使用范围。
          </label>
          {error && <div role="alert">{error}</div>}
          <button className="solid" onClick={save} disabled={!consent || busy}>
            {busy ? "保存中…" : visible ? "确认公开照片" : "确认保存到我的照片"}
          </button>
        </>
      )}
    </dialog>
  );
}
