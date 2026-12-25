import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { db } from "./community.js";
import {
  validPoint,
  type Coordinates,
  type LocationPart,
} from "./scoring.js";

/**
 * Server-owned answers for challenge photos.
 *
 * The browser used to encrypt the answer with a key kept only in its own
 * localStorage. That made the answer unrecoverable after switching browsers
 * or clearing storage. Answers that the uploader chooses to keep on the
 * server are instead sealed here with AES-256-GCM.
 *
 * The wrapping key is a random 32-byte account secret. It is deliberately
 * NOT derived from the account password: the password can be changed (which
 * invalidates every login session) while the saved answer must remain
 * readable by the same account. Each photo gets its own HKDF subkey and its
 * own random 96-bit nonce; the photo id + owner id are authenticated as AAD.
 *
 * Legacy v1 values remain in photos.proof untouched until their owner
 * successfully migrates via migratePhotoAnswer(). Only after the encrypted
 * row is committed does a single transaction replace the old ciphertext
 * with the non-sensitive placeholder SERVER_ANSWER_PROOF.
 */

export type ServerAnswer = { parts: LocationPart[]; gps?: Coordinates };

/** Alias for server-internal scoring callers. */
export type PrivateAnswer = ServerAnswer;

export type LegacyV1Proof = {
  version: 1;
  nonce: string;
  ciphertext: string;
};

/** Placeholder kept in photos.proof once an answer is server-sealed. */
export const SERVER_ANSWER_PROOF = JSON.stringify({ version: 2 });

const ANSWER_VERSION = 2;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_PARTS = 128;
const MAX_LABEL = 50;
const MAX_VALUE = 200;

db.exec(`
  CREATE TABLE IF NOT EXISTS answer_keys (
    uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS photo_answers (
    photo TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    nonce TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    created INTEGER NOT NULL
  );
`);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate an answer payload and return a canonical, JSON-safe copy.
 * Mirrors the old client-side `usableLocation` rules so a migrated answer
 * is as strict as a freshly typed one.
 */
export function normalizeAnswer(value: unknown): ServerAnswer | null {
  if (!isRecord(value)) return null;
  if (Object.keys(value).some((key) => key !== "parts" && key !== "gps"))
    return null;
  const parts = value.parts;
  const gps = value.gps;
  if (!Array.isArray(parts) || parts.length > MAX_PARTS) return null;
  if (gps !== undefined && !validPoint(gps)) return null;
  const clean: LocationPart[] = [];
  for (const part of parts) {
    if (!isRecord(part)) return null;
    if (typeof part.label !== "string" || typeof part.value !== "string")
      return null;
    if (part.label.length > MAX_LABEL || part.value.length > MAX_VALUE)
      return null;
    if (part.value.trim() && !part.label.trim()) return null;
    if (part.id !== undefined && typeof part.id !== "string") return null;
    clean.push({
      id: typeof part.id === "string" ? part.id : "",
      label: part.label,
      value: part.value,
    });
  }
  if (!validPoint(gps) && !clean.some((part) => part.value.trim())) return null;
  return gps === undefined
    ? { parts: clean }
    : { parts: clean, gps: { lat: gps.lat, lng: gps.lng } };
}

/** Parse the multipart `answer` JSON text and validate it. */
export function parseAnswerText(text: unknown): ServerAnswer | null {
  if (typeof text !== "string" || text.length > 200000) return null;
  try {
    return normalizeAnswer(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Validate and canonicalise the legacy client-encrypted v1 proof object. */
export function parseLegacyV1Proof(text: unknown): LegacyV1Proof | null {
  if (typeof text !== "string" || text.length > 200000) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (
    Object.keys(value).sort().join(",") !== "ciphertext,nonce,version" ||
    value.version !== 1 ||
    typeof value.ciphertext !== "string" ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value.ciphertext) ||
    value.ciphertext.length > 180000 ||
    value.ciphertext.length < 24 ||
    Buffer.from(value.ciphertext, "base64").toString("base64") !==
      value.ciphertext ||
    typeof value.nonce !== "string" ||
    !/^[a-f0-9]{24}$/i.test(value.nonce)
  )
    return null;
  return value as LegacyV1Proof;
}

export function isLegacyV1Proof(text: unknown): boolean {
  return parseLegacyV1Proof(text) !== null;
}

export function isServerAnswerProof(text: unknown): boolean {
  return text === SERVER_ANSWER_PROOF;
}

/**
 * Read the existing per-account secret. Decryption and every other read
 * path must use this: when the row is missing the answer is unreadable, but
 * silently creating a new secret would permanently destroy every old answer.
 */
function readAccountKey(uid: number): Buffer | null {
  const found = db
    .prepare<[number], { key: string }>(
      "SELECT key FROM answer_keys WHERE uid=?",
    )
    .get(uid);
  if (!found) return null;
  const key = Buffer.from(found.key, "hex");
  return key.length === KEY_BYTES ? key : null;
}

/**
 * Provision the per-account random 32-byte secret for a new answer write.
 * Only write paths (storePhotoAnswer / migratePhotoAnswer, inside their
 * transaction) may call this. Never call it from decryption.
 */
function ensureAccountKey(uid: number): Buffer {
  const found = readAccountKey(uid);
  if (found) return found;
  db.prepare(
    "INSERT OR IGNORE INTO answer_keys(uid,key,created) VALUES(?,?,?)",
  ).run(uid, randomBytes(KEY_BYTES).toString("hex"), Date.now());
  const after = readAccountKey(uid);
  if (!after) throw new Error("answer key unavailable");
  return after;
}

function derivePhotoAnswerKey(
  account: Buffer,
  ownerId: number,
  photoId: string,
): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      account,
      Buffer.alloc(0),
      Buffer.from("detective-answer-key:v1:" + photoId + ":" + ownerId, "utf8"),
      KEY_BYTES,
    ),
  );
}

function readPhotoAnswerKey(ownerId: number, photoId: string): Buffer | null {
  const account = readAccountKey(ownerId);
  return account ? derivePhotoAnswerKey(account, ownerId, photoId) : null;
}

function answerAad(ownerId: number, photoId: string): Buffer {
  return Buffer.from(
    "detective-answer-aad:v1:" + photoId + ":" + ownerId,
    "utf8",
  );
}

type SealedAnswer = { version: number; nonce: string; ciphertext: string };

function sealAnswer(
  ownerId: number,
  photoId: string,
  answer: ServerAnswer,
): SealedAnswer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(
    "aes-256-gcm",
    derivePhotoAnswerKey(ensureAccountKey(ownerId), ownerId, photoId),
    nonce,
  );
  cipher.setAAD(answerAad(ownerId, photoId));
  const plain = Buffer.from(JSON.stringify(answer), "utf8");
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: ANSWER_VERSION,
    nonce: nonce.toString("hex"),
    ciphertext: Buffer.concat([encrypted, tag]).toString("base64"),
  };
}

function openAnswer(
  ownerId: number,
  photoId: string,
  row: { version: number; nonce: string; ciphertext: string },
): ServerAnswer | null {
  try {
    if (
      row.version !== ANSWER_VERSION ||
      typeof row.nonce !== "string" ||
      !/^[a-f0-9]{24}$/i.test(row.nonce) ||
      typeof row.ciphertext !== "string"
    )
      return null;
    const raw = Buffer.from(row.ciphertext, "base64");
    if (raw.length <= TAG_BYTES) return null;
    const key = readPhotoAnswerKey(ownerId, photoId);
    if (!key) return null;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(row.nonce, "hex"),
    );
    decipher.setAAD(answerAad(ownerId, photoId));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(0, raw.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return normalizeAnswer(JSON.parse(plain.toString("utf8")));
  } catch {
    return null;
  }
}

type AnswerRow = {
  version: number;
  nonce: string;
  ciphertext: string;
  owner: number;
};

/**
 * Server-internal plaintext read for trusted server features (for example
 * automatic scoring). Never return this value directly over HTTP without an
 * ownership check: use readOwnerAnswer() for the owner-facing detail route.
 */
export function getPhotoAnswer(photoId: string): ServerAnswer | null {
  const row = db
    .prepare(
      `SELECT a.version,a.nonce,a.ciphertext,p.owner AS owner
       FROM photo_answers a JOIN photos p ON p.id=a.photo WHERE a.photo=?`,
    )
    .get(photoId) as AnswerRow | undefined;
  if (!row) return null;
  return openAnswer(row.owner, photoId, row);
}

/** Decrypt only if the photo is owned by the authenticated account. */
export function readOwnerAnswer(
  photoId: string,
  ownerId: number,
): ServerAnswer | null {
  const row = db
    .prepare(
      `SELECT a.version,a.nonce,a.ciphertext,p.owner AS owner
       FROM photo_answers a JOIN photos p ON p.id=a.photo
       WHERE a.photo=? AND p.owner=?`,
    )
    .get(photoId, ownerId) as AnswerRow | undefined;
  if (!row) return null;
  return openAnswer(ownerId, photoId, row);
}

export function hasPhotoAnswer(photoId: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM photo_answers WHERE photo=?")
    .get(photoId);
}

/**
 * Seal a brand-new photo's answer. The caller has already validated and
 * inserted the photo row in the same transaction; any error should abort it.
 */
export function storePhotoAnswer(
  photoId: string,
  ownerId: number,
  answer: ServerAnswer,
): void {
  const normalized = normalizeAnswer(answer);
  if (!normalized) throw new Error("invalid answer");
  const sealed = sealAnswer(ownerId, photoId, normalized);
  db.prepare(
    "INSERT INTO photo_answers(photo,version,nonce,ciphertext,created) VALUES(?,?,?,?,?)",
  ).run(
    photoId,
    sealed.version,
    sealed.nonce,
    sealed.ciphertext,
    Date.now(),
  );
}

export type MigrationResult =
  | { ok: true; answer: ServerAnswer; migrated: boolean }
  | { ok: false; reason: "invalid" | "not-found" | "conflict" | "not-legacy" };

function sameAnswer(a: ServerAnswer, b: ServerAnswer): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * One-time, owner-only migration of a legacy v1 client-encrypted proof.
 *
 * The caller must already have authenticated the owner (and we also verify
 * the photo owner here). Failure never touches photos.proof. Success writes
 * the new sealed row and replaces the legacy ciphertext with a placeholder
 * in one transaction; a retry with the same answer is idempotent, a
 * differing answer is rejected as a conflict.
 */
export function migratePhotoAnswer(
  photoId: string,
  ownerId: number,
  input: unknown,
): MigrationResult {
  const answer = normalizeAnswer(input);
  if (!answer) return { ok: false, reason: "invalid" };
  const photo = db
    .prepare("SELECT owner,proof FROM photos WHERE id=?")
    .get(photoId) as { owner: number; proof: string } | undefined;
  if (!photo || Number(photo.owner) !== ownerId)
    return { ok: false, reason: "not-found" };

  const existing = readOwnerAnswer(photoId, ownerId);
  if (existing) {
    return sameAnswer(existing, answer)
      ? { ok: true, answer: existing, migrated: false }
      : { ok: false, reason: "conflict" };
  }
  if (!isLegacyV1Proof(photo.proof)) return { ok: false, reason: "not-legacy" };

  return db.transaction((): MigrationResult => {
    // Re-read inside the transaction: never replace a proof that changed.
    const fresh = db
      .prepare("SELECT proof FROM photos WHERE id=? AND owner=?")
      .get(photoId, ownerId) as { proof: string } | undefined;
    if (!fresh || fresh.proof !== photo.proof)
      return { ok: false, reason: "conflict" };
    const sealed = sealAnswer(ownerId, photoId, answer);
    db.prepare(
      "INSERT INTO photo_answers(photo,version,nonce,ciphertext,created) VALUES(?,?,?,?,?)",
    ).run(
      photoId,
      sealed.version,
      sealed.nonce,
      sealed.ciphertext,
      Date.now(),
    );
    const changed = db
      .prepare("UPDATE photos SET proof=? WHERE id=? AND owner=? AND proof=?")
      .run(SERVER_ANSWER_PROOF, photoId, ownerId, fresh.proof);
    if (changed.changes !== 1) throw new Error("legacy proof did not migrate");
    return { ok: true, answer, migrated: true };
  })();
}
