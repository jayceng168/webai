import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Undo2, X, Check } from "lucide-react";
import { encodePhoto } from "./analysis";

type Point = { x: number; y: number };
type Box = { from: Point; to: Point };
type EditorProps = {
  preview: string;
  onCancel: () => void;
  onApply: (photo: Blob) => void;
};

function point(event: PointerEvent<HTMLCanvasElement>) {
  const canvas = event.currentTarget;
  const bounds = canvas.getBoundingClientRect();
  return {
    x: Math.round(
      ((event.clientX - bounds.left) * canvas.width) / bounds.width,
    ),
    y: Math.round(
      ((event.clientY - bounds.top) * canvas.height) / bounds.height,
    ),
  };
}
function largeEnough(box: Box) {
  return (
    Math.abs(box.to.x - box.from.x) > 2 && Math.abs(box.to.y - box.from.y) > 2
  );
}

export function PhotoEditor({ preview, onCancel, onApply }: EditorProps) {
  const modal = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const original = useRef<HTMLImageElement>(null);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [start, setStart] = useState<Point>();
  const [end, setEnd] = useState<Point>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    modal.current?.showModal();
  }, []);
  function paint() {
    const surface = canvas.current;
    const image = original.current;
    if (!surface || !image?.naturalWidth) return false;
    const ctx = surface.getContext("2d");
    if (!ctx) {
      setError("浏览器无法编辑照片，请更换浏览器。");
      return false;
    }
    ctx.clearRect(0, 0, surface.width, surface.height);
    ctx.drawImage(image, 0, 0);
    ctx.fillStyle = "#16201d";
    for (const { from, to } of boxes)
      ctx.fillRect(from.x, from.y, to.x - from.x, to.y - from.y);
    if (start) {
      if (end) ctx.fillRect(start.x, start.y, end.x - start.x, end.y - start.y);
      ctx.fillStyle = "#f47743";
      const radius =
        (5 * surface.width) / surface.getBoundingClientRect().width;
      ctx.fillRect(start.x - radius, start.y - radius, 2 * radius, 2 * radius);
    }
    return true;
  }
  useEffect(() => {
    paint();
  }, [boxes, start, end]);
  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (!event.isPrimary || !start || saving) return;
    const box = { from: start, to: point(event) };
    if (largeEnough(box)) {
      setBoxes((old) => [...old, box]);
      setStart(undefined);
    }
    setEnd(undefined);
  }
  async function save() {
    if (!canvas.current || saving || start || !boxes.length || !paint()) return;
    setSaving(true);
    try {
      const edited = await encodePhoto(canvas.current);
      if (modal.current?.open) onApply(edited);
    } catch {
      setError("遮挡处理失败，请重试。");
      setSaving(false);
    }
  }
  return (
    <dialog
      className="editor"
      ref={modal}
      onCancel={onCancel}
      aria-labelledby="edit-title"
    >
      <div className="head">
        <h2 id="edit-title">遮挡敏感区域</h2>
        <button aria-label="取消编辑" onClick={onCancel}>
          <X />
        </button>
      </div>
      <p>
        拖动画框，或依次点选矩形的两个对角。可添加多个区域，应用后仅发送遮挡后的画面。
      </p>
      <img
        ref={original}
        src={preview}
        hidden
        alt=""
        onLoad={(e) => {
          const surface = canvas.current;
          if (!surface) return;
          surface.width = e.currentTarget.naturalWidth;
          surface.height = e.currentTarget.naturalHeight;
          paint();
        }}
      />
      <canvas
        ref={canvas}
        aria-label="框选照片中的敏感区域"
        onPointerDown={(e) => {
          if (!e.isPrimary || saving || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          if (!start) setStart(point(e));
        }}
        onPointerMove={(e) => {
          if (start && e.isPrimary && e.buttons) setEnd(point(e));
        }}
        onPointerUp={finish}
        onPointerCancel={() => {
          setStart(undefined);
          setEnd(undefined);
        }}
      />
      <p role="status">
        {start ? "请选择另一个对角" : "已遮挡 " + boxes.length + " 处"}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          disabled={saving || (!start && !boxes.length)}
          onClick={() => {
            if (start) {
              setStart(undefined);
              setEnd(undefined);
            } else setBoxes(boxes.slice(0, -1));
          }}
        >
          <Undo2 />
          撤销
        </button>
        <button
          className="primary"
          disabled={saving || !!start || !boxes.length}
          onClick={save}
        >
          <Check />
          应用遮挡
        </button>
      </div>
    </dialog>
  );
}
