import { api, post } from "./api";
import { decryptAnswer, localVaultKey, parseRecovery, type LocationVault, type PrivateAnswer } from "./vault";

/** Broadcast key for answer-related invalidations (same tab and other tabs). */
export const ANSWERS_REV_KEY = "detective-answers-rev";
export const ANSWERS_REV_EVENT = "detective:answers-rev";

export type LegacyAnswerResult =
  | { status: "migrated"; answer: PrivateAnswer }
  | { status: "no-key" }
  | { status: "failed"; error: string };

const LEGACY_KEY_PREFIX = "detective-vault-v1:";

function errorText(err: unknown) {
  return err instanceof Error ? err.message : "旧版答案迁移失败，请稍后重试。";
}

/** Tell this tab and any other tab that an answer changed (or was migrated). */
export function bumpAnswersRev() {
  try {
    localStorage.setItem(
      ANSWERS_REV_KEY,
      Date.now().toString(36) + ":" + Math.random().toString(36).slice(2),
    );
  } catch {
    /* Storage may be disabled; the same-tab event below still works. */
  }
  window.dispatchEvent(new Event(ANSWERS_REV_EVENT));
}

export function subscribeAnswersRev(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === ANSWERS_REV_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(ANSWERS_REV_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(ANSWERS_REV_EVENT, listener);
  };
}

async function submitLegacyAnswer(photoId: string, answer: PrivateAnswer) {
  await post<{ answer: PrivateAnswer }>(
    `photos/${encodeURIComponent(photoId)}/answer`,
    answer,
  );
  // Only after the server confirmed the migration is the old browser key gone.
  try {
    localStorage.removeItem(localVaultKey(photoId));
  } catch {
    /* Storage may be disabled. */
  }
  bumpAnswersRev();
  return { status: "migrated" as const, answer };
}

/**
 * Migrate one legacy (v1 client-encrypted) photo using the old key that is
 * still in this browser. On any failure the old key is left untouched.
 */
export async function migrateLegacyAnswer(
  photoId: string,
  vault: LocationVault,
  isCurrent: () => boolean = () => true,
): Promise<LegacyAnswerResult> {
  let key: string | null = null;
  try {
    key = localStorage.getItem(localVaultKey(photoId));
  } catch {
    /* Storage may be disabled. */
  }
  if (!key) return { status: "no-key" };
  try {
    const answer = await decryptAnswer(vault, key);
    // A session change while the key was being decrypted must not write a
    // stale answer into the new account's photo.
    if (!isCurrent()) return { status: "failed", error: "登录状态已变化。" };
    return await submitLegacyAnswer(photoId, answer);
  } catch (err) {
    return { status: "failed", error: errorText(err) };
  }
}

/**
 * Migrate one legacy photo with a previously downloaded recovery file.
 * The recovery file (the user's own file) is never modified or removed.
 */
export async function migrateLegacyWithRecovery(
  photoId: string,
  vault: LocationVault,
  recoveryText: string,
): Promise<LegacyAnswerResult> {
  try {
    const key = parseRecovery(recoveryText, photoId);
    const answer = await decryptAnswer(vault, key);
    return await submitLegacyAnswer(photoId, answer);
  } catch (err) {
    return { status: "failed", error: errorText(err) };
  }
}

function legacyVaultIds(): string[] {
  const ids: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(LEGACY_KEY_PREFIX)) {
        ids.push(key.slice(LEGACY_KEY_PREFIX.length));
      }
    }
  } catch {
    /* Storage may be disabled. */
  }
  return ids;
}

type LegacyPhotoDetail = {
  photo: { mine?: number };
  vault?: LocationVault;
  answer?: PrivateAnswer;
};

/**
 * Sweep every old browser key after login and silently migrate its photo.
 * `isCurrent` lets the caller stop a stale sweep after a session change.
 */
export async function migrateLegacyAnswers(
  isCurrent: () => boolean = () => true,
): Promise<string[]> {
  const migrated: string[] = [];
  for (const photoId of legacyVaultIds()) {
    if (!isCurrent()) break;
    let detail: LegacyPhotoDetail;
    try {
      detail = await api<LegacyPhotoDetail>(
        `photos/${encodeURIComponent(photoId)}`,
      );
    } catch {
      continue;
    }
    if (!isCurrent()) break;
    if (!detail.photo?.mine || !detail.vault) continue;
    const result = await migrateLegacyAnswer(photoId, detail.vault, isCurrent);
    if (result.status === "migrated") migrated.push(photoId);
  }
  return migrated;
}
