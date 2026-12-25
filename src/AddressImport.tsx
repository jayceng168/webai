import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { createPart, splitAddress } from "./address";
import type { LocationPart } from "./scoring";

export function AddressImport({
  onCancel,
  onApply,
}: {
  onCancel: () => void;
  onApply: (parts: LocationPart[]) => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState("");
  const rows = splitAddress(text);
  useEffect(() => {
    modal.current?.showModal();
  }, []);
  return (
    <dialog
      ref={modal}
      aria-labelledby="paste-title"
      onCancel={onCancel}
      translate="no"
    >
      <div className="head">
        <h2 id="paste-title">粘贴分段地址</h2>
        <button aria-label="取消导入" onClick={onCancel}>
          <X />
        </button>
      </div>
      <p>
        从大到小每行一段，也可用逗号、箭头或中文地名间的短横线分隔。跳过层级时可写「城市：杭州」。
      </p>
      <textarea
        autoFocus
        rows={4}
        aria-label="分段地址"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="中国-浙江省-杭州市-西湖区"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {rows.length > 0 && (
        <div className="import-preview">
          {rows.map(({ label, value }, i) => (
            <div key={i}>
              <span>{label}</span>
              {value || "请补充地点"}
            </div>
          ))}
        </div>
      )}
      <p>仅在本机拆分，应用后会替换现有地址。可在真实地点栏调整层级名称。</p>
      <div className="actions">
        <button
          className="primary"
          disabled={
            !rows.length ||
            rows.some((row) => !row.value || row.label.length > 50)
          }
          onClick={() =>
            onApply(rows.map(({ label, value }) => createPart(label, value)))
          }
        >
          应用 {rows.length} 个层级
        </button>
      </div>
    </dialog>
  );
}
