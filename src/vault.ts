import { validPoint, type Coordinates, type LocationPart } from "./scoring";
// Legacy v1 browser-encrypted answers. New saves never call encryptLocation,
// store a local key, or download a recovery file; the server now encrypts the
// answer for the owner's account instead. These helpers remain only to let an
// owner migrate an old photo and are removed from storage after migration.
export type PrivateAnswer = { parts: LocationPart[]; gps?: Coordinates };
export type LocationVault = { version: 1; nonce: string; ciphertext: string };
export type RecoveryKey = {
  application: "名侦探AI";
  version: 1;
  photoId: string;
  key: string;
};
const encoder = new TextEncoder();
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
const fromHex = (value: string) => {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw Error("恢复密钥文件不正确。");
  return Uint8Array.from(value.match(/../g)!, (part) => parseInt(part, 16));
};
const toBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (value) => String.fromCharCode(value)).join(""));
const fromBase64 = (value: string) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
export function localVaultKey(photoId: string) {
  return "detective-vault-v1:" + photoId;
}
function usableLocation(
  parts: unknown,
  gps?: unknown,
): parts is LocationPart[] {
  return (
    Array.isArray(parts) &&
    (gps === undefined || validPoint(gps)) &&
    parts.length <= 128 &&
    parts.every(
      (p) =>
        p &&
        typeof p.label === "string" &&
        typeof p.value === "string" &&
        p.label.length <= 50 &&
        p.value.length <= 200 &&
        (!p.value.trim() || !!p.label.trim()),
    ) &&
    (validPoint(gps) || parts.some((p) => p.value.trim()))
  );
}
export async function encryptLocation(
  parts: LocationPart[],
  gps?: Coordinates,
) {
  if (!crypto.subtle) throw Error("保存挑战需要浏览器安全上下文。");
  if (!usableLocation(parts, gps)) {
    throw Error(
      "请填写 1–128 层地点，层级名不超过 50 字、每层地点不超过 200 字。",
    );
  }
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
  ]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      encoder.encode(JSON.stringify(gps ? { parts, gps } : parts)),
    ),
  );
  return {
    vault: {
      version: 1 as const,
      nonce: toHex(nonce),
      ciphertext: toBase64(ciphertext),
    },
    key: toHex(raw),
  };
}
export async function decryptAnswer(
  vault: LocationVault,
  raw: string,
): Promise<PrivateAnswer> {
  if (
    vault.version !== 1 ||
    !/^[a-f0-9]{24}$/i.test(vault.nonce) ||
    typeof vault.ciphertext !== "string" ||
    vault.ciphertext.length > 300000
  )
    throw Error("密文格式不正确。");
  const key = await crypto.subtle.importKey(
    "raw",
    fromHex(raw),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const value = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: Uint8Array.from(vault.nonce.match(/../g)!, (v) => parseInt(v, 16)),
    },
    key,
    fromBase64(vault.ciphertext),
  );
  const data = JSON.parse(new TextDecoder().decode(value));
  // Version 1 originally encrypted only an array of address levels.
  const { parts, gps } = Array.isArray(data)
    ? { parts: data, gps: undefined }
    : (data ?? {});
  if (!usableLocation(parts, gps)) throw Error("私密答案格式无效。");
  return { parts, gps };
}
export async function decryptLocation(vault: LocationVault, raw: string) {
  return (await decryptAnswer(vault, raw)).parts;
}
export function parseRecovery(text: string, photoId: string) {
  let item: RecoveryKey;
  // Do not echo fragments of a malformed recovery file in an error message.
  try {
    item = JSON.parse(text) as RecoveryKey;
  } catch {
    throw Error("无法读取恢复文件，请选择之前下载的 JSON 文件。");
  }
  if (
    !item ||
    typeof item.key !== "string" ||
    item.application !== "名侦探AI" ||
    item.version !== 1 ||
    item.photoId !== photoId
  )
    throw Error("恢复文件与这张照片不匹配。");
  fromHex(item.key);
  return item.key;
}
export function recoveryFile(photoId: string, key: string, title: string) {
  const file = new Blob(
    [
      JSON.stringify(
        { application: "名侦探AI", version: 1, photoId, key },
        null,
        2,
      ),
    ],
    { type: "application/json" },
  );
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download =
    "名侦探AI-答案恢复-" +
    title.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 30) +
    ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
