import { Router, type Request, type Response } from "express";
import multer from "multer";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { db, removeScores, type User } from "./community.js";
import { currentUser, signedIn } from "./accounts.js";
import {
  prepareStorage,
  orientedInput,
  imageMime,
  limitImageWork,
} from "./images.js";
import { maxPhotoBytes } from "./cleanImage.js";
import {
  photoStorageFullResponse,
  photoStorageStatus,
  storePhotoWithinQuota,
} from "./storage.js";
import { providers, validModelName } from "./catalog.js";
import {
  SERVER_ANSWER_PROOF,
  migratePhotoAnswer,
  parseAnswerText,
  parseLegacyV1Proof,
  readOwnerAnswer,
  storePhotoAnswer,
} from "./answers.js";

export const gallery = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 1,
    fileSize: maxPhotoBytes + 1,
    fields: 3,
    fieldSize: 400000,
  },
});
const columns = `p.id,p.title,p.visible,p.created,p.orientation,u.name AS author,p.owner=@uid AS mine,
 (SELECT count(*) FROM results WHERE photo=p.id) AS runs,
 (SELECT count(*) FROM stars WHERE photo=p.id) AS stars,
 EXISTS(SELECT 1 FROM stars WHERE photo=p.id AND uid=@uid) AS starred,
 EXISTS(SELECT 1 FROM results WHERE photo=p.id AND uid=@uid) AS played,
 CASE WHEN @admin THEN (SELECT group_concat(DISTINCT reason) FROM reports WHERE photo=p.id) END AS reports`;
function identity(user?: User) {
  return { uid: user?.id ?? 0, admin: user?.admin ?? 0 };
}
const byId = db.prepare(
  "SELECT " +
    columns +
    " FROM photos p JOIN users u ON u.id=p.owner WHERE p.id=@id AND (p.visible=1 OR p.owner=@uid OR @admin=1)",
);
const titleMaxLength = 40;
function readPhotoTitle(value: unknown) {
  if (typeof value !== "string") return { error: "请输入照片标题。" as const };
  const title = value.trim();
  if (!title) return { error: "照片标题不能为空。" as const };
  if (title.length > titleMaxLength)
    return { error: "照片标题最多 40 个字符。" as const };
  if (/[\u0000-\u001f\u007f]/.test(title))
    return { error: "照片标题不能包含换行或控制字符。" as const };
  return { title };
}
function updatePhotoTitle(req: Request, res: Response) {
  const user: User = res.locals.user;
  const id = req.params.id;
  // 沿用 byId 的可见性：不可见照片对无关用户仍按不存在处理。
  const photo = byId.get({ ...identity(user), id }) as
    | { mine: number }
    | undefined;
  if (!photo) {
    res.status(404).json({ error: "找不到这张照片。" });
    return;
  }
  if (!photo.mine && !user.admin) {
    res.status(403).json({ error: "仅上传者和管理员可以修改照片标题。" });
    return;
  }
  const body: unknown = req.body;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== "title")
  ) {
    res.status(400).json({ error: "请求只能包含照片标题。" });
    return;
  }
  const parsed = readPhotoTitle((body as { title?: unknown }).title);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  db.prepare("UPDATE photos SET title=? WHERE id=?").run(parsed.title, id);
  res.json({ ok: true, title: parsed.title });
}
gallery.post("/photos/:id/title", signedIn, updatePhotoTitle);
gallery.patch("/photos/:id/title", signedIn, updatePhotoTitle);
gallery.get("/storage", signedIn, (_req, res) => {
  if (!res.locals.user.admin) {
    res.status(403).json({ error: "仅管理员可查看全站容量。" });
    return;
  }
  res.json(photoStorageStatus());
});
gallery.get("/photos", (req, res) => {
  const user = currentUser(req);
  const scope = String(req.query.scope ?? "all");
  const filters: Record<string, string> = {
    all: "p.visible=1",
    mine: "p.owner=@uid",
    stars: "starred AND (p.visible=1 OR p.owner=@uid)",
    played: "played AND (p.visible=1 OR p.owner=@uid)",
    reports: "@admin=1 AND reports IS NOT NULL",
    manage: "@admin=1",
  };
  if (!Object.hasOwn(filters, scope)) {
    res.status(400).json({ error: "无效的筛选。" });
    return;
  }
  if (scope !== "all" && !user) {
    res.status(401).json({ error: "请先登录账号。" });
    return;
  }
  if ((scope === "manage" || scope === "reports") && !user?.admin) {
    res.sendStatus(403);
    return;
  }
  const order = req.query.sort === "popular" ? "runs DESC,stars DESC," : "";
  const page = Math.max(
    1,
    Math.min(1000000, Math.trunc(Number(req.query.page)) || 1),
  );
  const sql =
    "SELECT " +
    columns +
    " FROM photos p JOIN users u ON u.id=p.owner WHERE " +
    filters[scope] +
    " AND (instr(lower(p.title),lower(@q))>0 OR instr(lower(u.name),lower(@q))>0) ORDER BY " +
    order +
    "p.created DESC,p.id DESC LIMIT 13 OFFSET @offset";
  const list = db.prepare(sql).all({
    ...identity(user),
    q: String(req.query.q ?? "")
      .trim()
      .slice(0, 60),
    offset: (page - 1) * 12,
  });
  res.json({ items: list.slice(0, 12), more: list.length > 12 });
});
gallery.post(
  "/photos",
  signedIn,
  limitImageWork,
  upload.single("image"),
  async (req, res) => {
    const user: User = res.locals.user;
    if (
      req.get("X-Photo-Consent") !== "store" ||
      !req.file ||
      !["image/jpeg", "image/png", "image/webp"].includes(req.file.mimetype) ||
      !["0", "1"].includes(req.body.visible) ||
      typeof req.body.title !== "string" ||
      req.body.title.length > 40 ||
      Object.keys(req.body).some(
        (k) => !["visible", "title", "proof", "answer"].includes(k),
      )
    ) {
      res.status(400).json({ error: "请选择照片并确认保存范围。" });
      return;
    }
    // New saves send the plaintext answer for the server to seal; legacy
    // clients still send their v1 browser-encrypted proof. Exactly one form.
    const hasAnswer = req.body.answer !== undefined;
    const hasProof = req.body.proof !== undefined;
    if (hasAnswer === hasProof) {
      res.status(400).json({ error: "请提交答案或加密答案。" });
      return;
    }
    let proof: string;
    let answer: ReturnType<typeof parseAnswerText> = null;
    if (hasAnswer) {
      answer = parseAnswerText(req.body.answer);
      if (!answer) {
        res.status(400).json({ error: "答案格式无效。" });
        return;
      }
      proof = SERVER_ANSWER_PROOF;
    } else {
      const legacy = parseLegacyV1Proof(req.body.proof);
      if (!legacy) {
        res.status(400).json({ error: "无法读取加密后的答案。" });
        return;
      }
      proof = JSON.stringify(legacy);
    }
    // 已满时不再解码/处理图片；原有授权、字段和 proof 校验仍先执行。
    const available = photoStorageStatus();
    if (available.full) {
      res.status(507).json(photoStorageFullResponse(user.admin ? available : undefined));
      return;
    }
    let image: Buffer, thumb: Buffer, orientation: number;
    try {
      ({ image, orientation } = await prepareStorage(
        req.file.buffer,
        req.get("X-Photo-Orientation"),
      ));
      thumb = await sharp(orientedInput(image, orientation))
        .autoOrient()
        .flatten({ background: "#fff" })
        .resize({
          width: 540,
          height: 380,
          fit: "inside",
          withoutEnlargement: true,
        })
        .jpeg({ quality: 80 })
        .toBuffer();
    } catch {
      res.status(415).json({ error: "图片无法解码，请检查文件。" });
      return;
    }
    if (res.destroyed) return;
    const id = randomUUID();
    const title =
      req.body.title.trim() || "线索照片 " + id.slice(0, 6).toUpperCase();
    let stored: ReturnType<typeof storePhotoWithinQuota>;
    try {
      stored = db.transaction(() => {
        const result = storePhotoWithinQuota({
          id,
          owner: user.id,
          title,
          visible: Number(req.body.visible),
          created: Date.now(),
          image,
          orientation,
          thumb,
          proof,
        });
        if (result.stored && answer) storePhotoAnswer(id, user.id, answer);
        return result;
      })();
    } catch {
      res.status(500).json({ error: "答案保存失败，请稍后重试。" });
      return;
    }
    if (!stored.stored) {
      res.status(507).json(photoStorageFullResponse(user.admin ? stored.storage : undefined));
      return;
    }
    res.status(201).json({
      ...(byId.get({ ...identity(user), id }) as object),
      ...(answer ? { answer } : {}),
    });
  },
);
gallery.get("/photos/:id/image", (req, res) => {
  const user = currentUser(req);
  const field = req.query.size === "thumb" ? "thumb" : "image";
  const row = db
    .prepare<
      [string, number, number],
      { data: Buffer }
    >("SELECT " + field + " AS data FROM photos WHERE id=? AND (visible=1 OR owner=? OR ?=1)")
    .get(req.params.id, user?.id ?? 0, user?.admin ?? 0);
  if (!row) {
    res.sendStatus(404);
    return;
  }
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.type(imageMime(row.data)).send(row.data);
});
gallery.get("/photos/:id", (req, res) => {
  const user = currentUser(req);
  const photo = byId.get({ ...identity(user), id: req.params.id });
  if (!photo) {
    res.status(404).json({ error: "照片已删除或仅上传者可见。" });
    return;
  }
  const owner = Number((photo as { mine: number }).mine) === 1;
  const results = user
    ? db
        .prepare(
            `SELECT r.id AS anchor,r.provider,r.model,r.candidates,r.created,r.attempt,r.prompt_version AS promptVersion,r.thinking_setting AS thinkingSetting,r.thinking_choice AS thinkingChoice,r.duration_ms AS durationMs,r.uid=? AS ownRun,v.vote
           FROM model_attempts r LEFT JOIN model_votes v ON v.photo=r.photo AND v.uid=r.uid AND v.uid=? AND v.provider=r.provider AND v.model=r.model
           WHERE r.photo=? AND (r.uid=? OR ?=1) ORDER BY r.created DESC,r.id DESC,r.attempt DESC`,
        )
        .all(user.id, user.id, req.params.id, user.id, Number(owner))
    : [];
  const vault =
    owner && user
      ? db
          .prepare<
            [string, number],
            { proof: string }
          >("SELECT proof FROM photos WHERE id=? AND owner=?")
          .get(req.params.id, user.id)
      : undefined;
  const legacyVault = vault ? parseLegacyV1Proof(vault.proof) : null;
  const answer = owner && user ? readOwnerAnswer(req.params.id, user.id) : null;
  // Photo-local ordinals let the owner average retries without disclosing
  // account identifiers or linking another person's activity across photos.
  const groups = new Map<number,number>();
  res.json({
    photo,
    results: results.map(({anchor,...row}: any) => {
      if (!groups.has(anchor)) groups.set(anchor, groups.size+1);
      return {...row, group:groups.get(anchor), candidates: JSON.parse(row.candidates)};
    }),
    ...(legacyVault ? { vault: legacyVault } : {}),
    ...(answer ? { answer } : {}),
  });
});
gallery.post("/photos/:id/answer", signedIn, (req, res) => {
  const user: User = res.locals.user;
  const id = typeof req.params.id === "string" ? req.params.id : "";
  // Read the owner before answering: wrong owners and unknown ids both get
  // the same 404 and never reach decryption or migration code.
  const photo = db
    .prepare("SELECT owner FROM photos WHERE id=?")
    .get(id) as { owner: number } | undefined;
  if (!photo || Number(photo.owner) !== user.id) {
    res.status(404).json({ error: "找不到这张照片。" });
    return;
  }
  const result = migratePhotoAnswer(id, user.id, req.body);
  if (!result.ok) {
    if (result.reason === "invalid") {
      res.status(400).json({ error: "答案格式无效。" });
    } else if (result.reason === "conflict") {
      res.status(409).json({ error: "这张照片已经保存了另一个答案。" });
    } else {
      res.status(409).json({ error: "这张照片没有可迁移的旧版加密答案。" });
    }
    return;
  }
  res.json({ answer: result.answer });
});
gallery.delete("/photos/:id", signedIn, (req, res) => {
  const user: User = res.locals.user;
  // photos 的 AFTER DELETE 触发器会在同一条语句中释放原图与缩略图占用的配额。
  const removed = db
    .prepare("DELETE FROM photos WHERE id=? AND (owner=? OR ?=1)")
    .run(req.params.id, user.id, user.admin);
  if (!removed.changes) {
    res.status(403).json({ error: "仅上传者和管理员可以删除照片。" });
    return;
  }
  res.json({ ok: true });
});
gallery.post("/photos/:id/:action", signedIn, (req, res, next) => {
  const { id, action } = req.params;
  if (action === "analyze") {
    next();
    return;
  }
  const user: User = res.locals.user;
  const photo = byId.get({ ...identity(user), id }) as
    | { mine: number; visible: number }
    | undefined;
  if (!photo) {
    res.status(404).json({ error: "找不到这张照片。" });
    return;
  }
  if (
    action === "vote" &&
    photo.visible &&
    !photo.mine &&
    typeof req.body?.provider === "string" &&
    Object.hasOwn(providers, req.body.provider) &&
    typeof req.body?.model === "string" &&
    validModelName.test(req.body.model) &&
    [1, -1, 0].includes(req.body?.vote) &&
    Object.keys(req.body).length === 3 &&
    db
      .prepare(
        "SELECT 1 FROM results WHERE photo=? AND uid=? AND provider=? AND model=?",
      )
      .get(id, user.id, req.body.provider, req.body.model)
  ) {
    if (req.body.vote === 0) {
      db.prepare(
        "DELETE FROM model_votes WHERE photo=? AND uid=? AND provider=? AND model=?",
      ).run(id, user.id, req.body.provider, req.body.model);
    } else
      db.prepare(
        "INSERT INTO model_votes(photo,uid,provider,model,vote,created) VALUES(?,?,?,?,?,?) ON CONFLICT(photo,uid,provider,model) DO UPDATE SET vote=excluded.vote,created=excluded.created WHERE model_votes.vote<>excluded.vote",
      ).run(
        id,
        user.id,
        req.body.provider,
        req.body.model,
        Number(req.body.vote),
        Date.now(),
      );
  } else if (action === "star" && typeof req.body?.active === "boolean") {
    db.prepare(
      req.body.active
        ? "INSERT OR IGNORE INTO stars(photo,uid) VALUES(?,?)"
        : "DELETE FROM stars WHERE photo=? AND uid=?",
    ).run(id, user.id);
  } else if (
    action === "visibility" &&
    photo.mine &&
    typeof req.body?.visible === "boolean" &&
    (!req.body.visible || req.get("X-Photo-Consent") === "publish")
  ) {
    const visible = req.body.visible;
    db.transaction(() => {
      db.prepare("UPDATE photos SET visible=?,single_public=CASE WHEN ?=0 THEN 0 ELSE single_public END,accuracy_single_public=CASE WHEN ?=0 THEN 0 ELSE accuracy_single_public END,speed_public=CASE WHEN ?=0 THEN 0 ELSE speed_public END WHERE id=? AND owner=?").run(
        Number(visible),
        Number(visible),
        Number(visible),
        Number(visible),
        id,
        user.id,
      );
      if (!visible) {
        db.prepare("UPDATE photos SET speed_small=0,single_speed_small=0 WHERE id=?").run(id);
        db.prepare("DELETE FROM solo_timing WHERE photo=?").run(id);
        removeScores(String(id));
      }
    })();
  } else if (
    action === "report" &&
    photo.visible &&
    !photo.mine &&
    ["隐私风险", "侵权内容", "不当内容", "答案异常"].includes(req.body?.reason)
  ) {
    db.prepare(
      "INSERT OR REPLACE INTO reports(photo,uid,reason,created) VALUES(?,?,?,?)",
    ).run(id, user.id, req.body.reason, Date.now());
  } else if (action === "dismiss" && user.admin) {
    db.prepare("DELETE FROM reports WHERE photo=?").run(id);
  } else {
    res.status(403).json({ error: "没有权限或操作无效。" });
    return;
  }
  res.json({ ok: true });
});
