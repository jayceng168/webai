import { useState, useEffect, useRef } from "react";
import {
  Heart,
  LockKeyhole,
  Images,
  Trash2,
  Plus,
  ArrowRight,
  Globe2,
  Flag,
  Pencil,
  Check,
  RefreshCw,
  X,
} from "lucide-react";
import { api, date, message, post, type Member, type Picture } from "./api";
import { localVaultKey } from "./vault";
import { bumpAnswersRev, subscribeAnswersRev } from "./legacyAnswers";

export function PhotoActions({
  photo,
  user,
  refresh,
  login,
}: {
  photo: Picture;
  user: Member | null;
  refresh: (deleted?: boolean) => void;
  login: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [action, setAction] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState("隐私风险");
  const [draftTitle, setDraftTitle] = useState("");
  function ask(next: string) {
    setAction(next);
    setError("");
    if (next === "title") setDraftTitle(photo.title);
    dialog.current?.showModal();
  }
  async function act(next: string) {
    if (!user) {
      login();
      return;
    }
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const path = "photos/" + photo.id;
      if (next === "delete") {
        await api(path, { method: "DELETE" });
        if (photo.mine)
          try {
            localStorage.removeItem(localVaultKey(photo.id));
          } catch {
            /* Storage may be disabled. */
          }
      } else if (next === "visibility")
        await post(
          path + "/visibility",
          { visible: !photo.visible },
          { "X-Photo-Consent": "publish" },
        );
      else if (next === "star")
        await post(path + "/star", { active: !photo.starred });
      else if (next === "title")
        await post(path + "/title", { title: draftTitle.trim() });
      else await post(path + "/" + next, { reason });
      dialog.current?.close();
      if (next === "delete" || next === "visibility") bumpAnswersRev();
      if (next === "report") setNotice("举报已提交，管理员可在审核列表查看。");
      else if (next === "title") {
        setNotice("照片标题已更新。");
        refresh();
      } else refresh(next === "delete");
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="photo-actions">
        <button
          disabled={busy}
          onClick={() => act("star")}
          aria-pressed={!!photo.starred}
        >
          <Heart fill={photo.starred ? "currentColor" : "none"} />
          {photo.starred ? "已收藏" : "收藏"} {photo.stars}
        </button>
        {!!photo.mine && (
          <button disabled={busy} onClick={() => ask("visibility")}>
            {photo.visible ? <LockKeyhole /> : <Globe2 />}
            {photo.visible ? "转为私密" : "公开照片"}
          </button>
        )}
        {(!!photo.mine || !!user?.admin) && (
          <button disabled={busy} onClick={() => ask("title")}>
            <Pencil />
            修改标题
          </button>
        )}
        {!photo.mine && !!photo.visible && (
          <button
            disabled={busy}
            onClick={() => (user ? ask("report") : login())}
          >
            <Flag />
            举报
          </button>
        )}
        {!!user?.admin && photo.reports && (
          <button disabled={busy} onClick={() => act("dismiss")}>
            <Check />
            处理完毕
          </button>
        )}
        {(!!photo.mine || !!user?.admin) && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => ask("delete")}
          >
            <Trash2 />
            删除
          </button>
        )}
      </div>
      {notice && <small>{notice}</small>}
      {error && !dialog.current?.open && <p role="alert">{error}</p>}
      <dialog
        ref={dialog}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <div className="head">
          <h2>
            {action === "title"
              ? "修改标题"
              : action === "delete"
                ? "删除照片"
                : action === "report"
                  ? "举报照片"
                  : photo.visible
                    ? "转为私密"
                    : "公开照片"}
          </h2>
          <button
            aria-label="取消操作"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            <X />
          </button>
        </div>
        <strong>{photo.title}</strong>
        <p>
          {action === "title"
            ? "输入新的照片标题（最多 40 个字符）。修改后立即生效，请勿在标题中填写真实地点。"
            : action === "delete"
              ? "照片、收藏及相关成绩将一并删除，此操作无法撤销。"
              : action === "report"
                ? "请选择提交给管理员的举报原因。"
                : photo.visible
                  ? "从照片广场和公开排行榜移除，仅你和管理员可查看。相关成绩将退出公开排行，再次公开会自动重新计入。"
                  : "所有访客都可查看图片和标题，登录用户可以将照片提交给所选模型推理。挑战次数与投票将参与排行；公开照片上的成功挑战会自动按你保存的答案计分并计入公开排行。请确认图片使用权和画面隐私。"}
        </p>
        {action === "title" && (
          <input
            aria-label="新的照片标题"
            maxLength={40}
            placeholder="请输入新的照片标题"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
          />
        )}
        {action === "report" && (
          <select
            aria-label="举报原因"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          >
            {["隐私风险", "侵权内容", "不当内容", "答案异常"].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          <button disabled={busy} onClick={() => dialog.current?.close()}>
            取消
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() => act(action)}
          >
            {action === "title"
              ? "保存标题"
              : action === "delete"
                ? "确认删除"
                : action === "report"
                  ? "提交举报"
                  : photo.visible
                    ? "确认转为私密"
                    : "确认公开"}
          </button>
        </div>
      </dialog>
    </>
  );
}
export function Gallery({
  user,
  login,
  initial,
}: {
  user: Member | null;
  login: () => void;
  initial: string;
}) {
  const [scope, setScope] = useState(initial),
    [order, setOrder] = useState("latest"),
    [query, setQuery] = useState(""),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0);
  const [items, setItems] = useState<Picture[]>(),
    [more, setMore] = useState(false),
    [error, setError] = useState("");
  const tabs = [
    ["all", "全部照片"],
    ["mine", "我的照片"],
    ["stars", "我的收藏"],
    ["played", "参与过的"],
    ...(user?.admin
      ? [
          ["reports", "举报审核"],
          ["manage", "全部管理"],
        ]
      : []),
  ];
  useEffect(() => {
    if (!user && scope !== "all") return;
    const ctrl = new AbortController();
    setError("");
    const timer = setTimeout(() => {
      api<{ items: Picture[]; more: boolean }>(
        "photos?" +
          new URLSearchParams({
            scope,
            sort: order,
            q: query,
            page: String(page),
          }),
        { signal: ctrl.signal },
      )
        .then((data) => {
          if (ctrl.signal.aborted) return;
          if (!data.items.length && page > 1) {
            setPage(page - 1);
            return;
          }
          setItems(data.items);
          setMore(data.more);
        })
        .catch((err) => {
          if (!ctrl.signal.aborted) setError(message(err));
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [user, scope, order, query, page, revision]);
  useEffect(() => subscribeAnswersRev(() => setRevision((v) => v + 1)), []);
  function refresh() {
    setRevision((v) => v + 1);
  }
  return (
    <section className="subpage">
      <div className="head">
        <h1>
          <Images />
          照片广场
        </h1>
        <a className="solid" href="#home">
          <Plus />
          上传照片
        </a>
      </div>
      <div className="gallery-tabs">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            aria-pressed={key === scope}
            onClick={() => {
              if (!user && key !== "all") {
                login();
                return;
              }
              setScope(key);
              setItems(undefined);
              setQuery("");
              setPage(1);
              refresh();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="toolbar">
        <input
          value={query}
          maxLength={60}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(1);
          }}
          placeholder="搜索照片标题或上传者"
          aria-label="搜索照片"
        />
        <select
          value={order}
          aria-label="照片排序"
          onChange={(e) => {
            setOrder(e.target.value);
            setPage(1);
          }}
        >
          <option value="latest">最新上传</option>
          <option value="popular">最多参与</option>
        </select>
        <button onClick={refresh} className="reset">
          <RefreshCw />
          刷新
        </button>
      </div>
      {!user && scope !== "all" ? (
        <button className="solid" onClick={login}>
          登录后查看
        </button>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : !items ? (
        <p>正在读取照片…</p>
      ) : !items.length ? (
        <div className="panel empty">
          <Images />
          <h2>{query ? "没有找到匹配的照片" : "这里暂时没有照片"}</h2>
          <p>上传照片并保存为公开挑战，其他用户就能参与推理。</p>
          <a className="solid" href="#home">
            去上传
            <ArrowRight />
          </a>
        </div>
      ) : (
        <>
          <div className="cards">
            {items.map((p) => (
              <article key={p.id} className="panel photo-card">
                <a href={"#photo/" + p.id}>
                  <img
                    src={"/api/photos/" + p.id + "/image?size=thumb"}
                    loading="lazy"
                    alt={p.title}
                  />
                  <span>
                    <strong>{p.title}</strong>
                    {!p.visible && <LockKeyhole />}
                    <ArrowRight />
                  </span>
                </a>
                <small>
                  {p.author} · {date(p.created)} · {p.runs} 次参与（去重）
                </small>
                {p.reports && <p>举报原因 · {p.reports}</p>}
                <PhotoActions
                  photo={p}
                  user={user}
                  login={login}
                  refresh={refresh}
                />
              </article>
            ))}
          </div>
          {(page > 1 || more) && (
            <div className="actions">
              <button disabled={page === 1} onClick={() => setPage(page - 1)}>
                上一页
              </button>
              第 {page} 页
              <button disabled={!more} onClick={() => setPage(page + 1)}>
                下一页
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
