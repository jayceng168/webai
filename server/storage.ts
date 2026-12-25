import Database from "better-sqlite3";
import { db } from "./community.js";

/** 全站照片原图 + 缩略图的默认存储上限：15 GiB。 */
export const DEFAULT_PHOTO_STORAGE_LIMIT_BYTES = 15 * 1024 ** 3;

export type PhotoStorageStatus = {
  usedBytes: number;
  limitBytes: number;
  remainingBytes: number;
  full: boolean;
};

export type NewPhoto = {
  id: string;
  owner: number;
  title: string;
  visible: number;
  created: number;
  image: Buffer;
  orientation?: number;
  thumb: Buffer;
  proof: string;
};

export type StorePhotoResult =
  | { stored: true }
  | { stored: false; storage: PhotoStorageStatus };

export const PHOTO_STORAGE_FULL_CODE = "PHOTO_STORAGE_FULL";
export const PHOTO_STORAGE_FULL_ERROR =
  "照片存储空间已满，本次照片未保存；你仍可临时推理，或清理旧照片后再保存。";

/**
 * PHOTO_STORAGE_LIMIT_BYTES 只允许把全站上限调低（用于测试或临时收紧），
 * 不能把上限调高到默认值以上。非法值、小数、负数、超出安全整数的值均忽略。
 */
export function photoStorageLimit(): number {
  const raw = process.env.PHOTO_STORAGE_LIMIT_BYTES?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const value = Number(raw);
    if (
      Number.isSafeInteger(value) &&
      value < DEFAULT_PHOTO_STORAGE_LIMIT_BYTES
    )
      return value;
  }
  return DEFAULT_PHOTO_STORAGE_LIMIT_BYTES;
}

export function photoStorageFullResponse(storage?: PhotoStorageStatus) {
  return {
    code: PHOTO_STORAGE_FULL_CODE,
    error: storage ? PHOTO_STORAGE_FULL_ERROR : "暂时无法保存这张照片，照片未保存。仍可临时推理，请稍后重试。",
    ...(storage ? { storage } : {}),
  };
}

function statusOf(usedBytes: number, limitBytes: number): PhotoStorageStatus {
  return {
    usedBytes,
    limitBytes,
    remainingBytes: Math.max(0, limitBytes - usedBytes),
    full: usedBytes >= limitBytes,
  };
}

function assertLimit(limitBytes: number) {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0)
    throw new RangeError("无效的照片存储上限。");
}

/**
 * 为一个照片表创建配额计数器。
 *
 * `photo_storage` 只有一行，记录原图与缩略图的字节总数。首次初始化（升级旧库）
 * 会一次性汇总已有照片；之后由 photos 表上的触发器在每次 INSERT / DELETE /
 * UPDATE 的同一语句、同一事务里原子增减，不再扫描全表。触发器也让所有删除路径
 * （包括外键级联）自动释放配额。
 */
export function createPhotoStorage(database: Database.Database) {
  // 让 INSERT OR REPLACE 等冲突删除也触发 AFTER DELETE，避免漏减旧照片。
  database.pragma("recursive_triggers=ON");
  const setup = database.transaction(() => {
    const columns = database.pragma("table_info(photos)") as { name: string }[];
    if (!columns.some((column) => column.name === "orientation"))
      database.exec(
        "ALTER TABLE photos ADD COLUMN orientation INTEGER NOT NULL DEFAULT 1 CHECK(orientation BETWEEN 1 AND 8)",
      );
    database.exec(
      [
        "CREATE TABLE IF NOT EXISTS photo_storage(id INTEGER PRIMARY KEY CHECK(id=1),used_bytes INTEGER NOT NULL CHECK(used_bytes>=0))",
        "CREATE TRIGGER IF NOT EXISTS photo_storage_photos_insert AFTER INSERT ON photos BEGIN UPDATE photo_storage SET used_bytes=used_bytes+length(NEW.image)+length(NEW.thumb) WHERE id=1; END",
        "CREATE TRIGGER IF NOT EXISTS photo_storage_photos_delete AFTER DELETE ON photos BEGIN UPDATE photo_storage SET used_bytes=used_bytes-length(OLD.image)-length(OLD.thumb) WHERE id=1; END",
        "CREATE TRIGGER IF NOT EXISTS photo_storage_photos_update AFTER UPDATE OF image,thumb ON photos BEGIN UPDATE photo_storage SET used_bytes=used_bytes-length(OLD.image)-length(OLD.thumb)+length(NEW.image)+length(NEW.thumb) WHERE id=1; END",
      ].join(";"),
    );
    const seeded = !database
      .prepare("SELECT 1 FROM photo_storage WHERE id=1")
      .get();
    if (seeded)
      database
        .prepare(
          "INSERT INTO photo_storage(id,used_bytes) SELECT 1,COALESCE(SUM(length(image)+length(thumb)),0) FROM photos",
        )
        .run();
    return seeded;
  });
  setup.immediate();

  const readUsed = database.prepare<[], { used_bytes: number }>(
    "SELECT used_bytes FROM photo_storage WHERE id=1",
  );
  const updateUsed = database.prepare(
    "UPDATE photo_storage SET used_bytes=? WHERE id=1",
  );
  const insertPhoto = database.prepare(
    "INSERT INTO photos(id,owner,title,visible,created,image,thumb,proof,orientation) VALUES(?,?,?,?,?,?,?,?,?)",
  );

  // BEGIN IMMEDIATE 先拿到写锁：并发请求/多连接在同一事务里核对额度并插入，
  // 插入成功才由 AFTER INSERT 触发器增加计数，插入失败或回滚都不会留下计数。
  const insertWithinQuota = database.transaction(
    (photo: NewPhoto, limitBytes: number): StorePhotoResult => {
      const usedBytes = Number(readUsed.get()?.used_bytes ?? 0);
      const bytes = photo.image.byteLength + photo.thumb.byteLength;
      if (!Number.isSafeInteger(bytes) || bytes < 0)
        throw new RangeError("无效的照片大小。");
      if (usedBytes + bytes > limitBytes) {
        return { stored: false, storage: statusOf(usedBytes, limitBytes) };
      }
      insertPhoto.run(
        photo.id,
        photo.owner,
        photo.title,
        photo.visible,
        photo.created,
        photo.image,
        photo.thumb,
        photo.proof,
        photo.orientation ?? 1,
      );
      return { stored: true };
    },
  );

  const reconcileTransaction = database.transaction(() => {
    const row = database
      .prepare(
        "SELECT COALESCE(SUM(length(image)+length(thumb)),0) AS total FROM photos",
      )
      .get() as { total: number };
    const total = Number(row.total);
    updateUsed.run(total);
    return total;
  });

  function usedBytes(): number {
    return Number(readUsed.get()?.used_bytes ?? 0);
  }

  return {
    /** 建表、建触发器并在首次运行时汇总旧照片；已初始化时不会重复累加。 */
    initialize: () => setup.immediate(),
    /** 人工核对/修复计数器（启动初始化之外不应在请求路径调用）。 */
    reconcile: () => reconcileTransaction.immediate(),
    status(limitBytes: number = photoStorageLimit()): PhotoStorageStatus {
      assertLimit(limitBytes);
      return statusOf(usedBytes(), limitBytes);
    },
    store(
      photo: NewPhoto,
      limitBytes: number = photoStorageLimit(),
    ): StorePhotoResult {
      assertLimit(limitBytes);
      return insertWithinQuota.immediate(photo, limitBytes);
    },
  };
}

const sitePhotoStorage = createPhotoStorage(db);

export function photoStorageStatus(
  limitBytes: number = photoStorageLimit(),
): PhotoStorageStatus {
  return sitePhotoStorage.status(limitBytes);
}

export function storePhotoWithinQuota(
  photo: NewPhoto,
  limitBytes: number = photoStorageLimit(),
): StorePhotoResult {
  return sitePhotoStorage.store(photo, limitBytes);
}

/** 手动按当前 photos 表重算全站用量；仅供维护脚本或测试使用。 */
export function reconcilePhotoStorage(): number {
  return sitePhotoStorage.reconcile();
}
