// Shared by the browser and the Node server. Keep this module free of Node-only
// APIs so the same identity can be computed before a saved photo is submitted.

export const relayModelPrefix = "relayv1:";
const relayModelSuffix = /--m[0-9a-f]{16}--relay-[0-9a-f]{16}$/;
const legacyRelayModelSuffix = /--relay-[0-9a-f]{16}$/;
const maxModelNameLength = 120;
const maxRelayBaseLength = 2048;
const relayTagLength = 16;
const readableModelLength =
  maxModelNameLength -
  relayModelPrefix.length -
  "--m".length -
  relayTagLength -
  "--relay-".length -
  relayTagLength;
const allowedModelCharacter = /[a-zA-Z0-9._:/-]/;
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function invalidBase(): Error {
  return new Error(
    "第三方中转地址无效：仅支持 HTTPS，或本机 localhost/127.0.0.1/[::1] 的 HTTP；不能包含账号、查询参数或片段。",
  );
}

/**
 * Canonical OpenAI-compatible relay root used for identity comparisons.
 * - trims whitespace and trailing slashes
 * - adds /v1 to a bare origin or a root-level endpoint
 * - strips a complete /chat/completions or /responses endpoint, keeping prefixes
 * - accepts HTTPS, or HTTP only for loopback hosts
 * - rejects credentials, queries, fragments and non-HTTP(S) schemes
 */
export function normalizeRelayBase(raw: string): string {
  if (typeof raw !== "string") throw invalidBase();
  const value = raw.trim();
  if (!value || value.length > maxRelayBaseLength) throw invalidBase();
  if (/[\u0000-\u0020\u007f\\]/.test(value)) throw invalidBase();
  // Reject empty delimiters too (`?` / `#` with nothing after them).
  if (value.includes("?") || value.includes("#")) throw invalidBase();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidBase();
  }
  const scheme = url.protocol;
  if (scheme !== "https:" && scheme !== "http:") throw invalidBase();
  if (scheme === "http:" && !localHosts.has(url.hostname)) throw invalidBase();
  // URL.username/password cover encoded userinfo; also reject an empty `@`
  // authority marker, which the URL parser otherwise drops.
  const authority = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").split("/")[0];
  if (url.username || url.password || authority.includes("@")) throw invalidBase();
  if (!url.hostname) throw invalidBase();

  let path = url.pathname.replace(/\/+$/, "");
  if (!path) {
    path = "/v1";
  } else {
    path = path
      .replace(/\/(?:chat\/completions|responses)$/i, "")
      .replace(/\/+$/, "");
    if (!path) path = "/v1";
  }
  return url.origin + path;
}

/**
 * Determine the relay protocol. An explicit choice wins; otherwise a complete
 * /responses endpoint means responses, and everything else defaults to chat.
 */
export function relayProtocol(
  raw: string,
  explicit?: "chat" | "responses",
): "chat" | "responses" {
  if (explicit !== undefined) {
    if (explicit !== "chat" && explicit !== "responses")
      throw new TypeError("中转协议只能是 chat 或 responses。");
    return explicit;
  }
  const path = String(raw ?? "")
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  return /\/responses$/i.test(path) ? "responses" : "chat";
}

async function sha256Hex(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("当前环境不支持 Web Crypto，无法生成中转模型标记。");
  const bytes = new TextEncoder().encode(value);
  const digest = await subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Build an irreversible, storage-safe model ID for a saved custom relay run.
 * The `relayv1:` namespace is reserved: raw user model IDs must not start with
 * it, so a stored ID can never collide with a user-supplied model ID.
 *
 * Format: `relayv1:<readable model (max 69 chars)>--m<16 hex model tag>--relay-<16 hex relay tag>`
 * The relay tag is SHA-256 over the canonical relay URL and protocol. The
 * model tag is SHA-256 over the full trimmed model name, so long names that
 * share their first 69 characters still receive different IDs.
 */
export async function storedModelId(
  model: string,
  baseUrl: string,
  protocol: "chat" | "responses",
): Promise<string> {
  if (typeof model !== "string" || !model.trim())
    throw new Error("模型名称不能为空。");
  if (protocol !== "chat" && protocol !== "responses")
    throw new TypeError("中转协议只能是 chat 或 responses。");
  const normalizedModel = model.trim();
  const base = normalizeRelayBase(baseUrl);
  const readable = Array.from(normalizedModel)
    .map((char) => (allowedModelCharacter.test(char) ? char : "_"))
    .join("")
    .slice(0, readableModelLength);
  const [modelTag, relayTag] = await Promise.all([
    sha256Hex(JSON.stringify(["webai-relay-model-name-v1", normalizedModel])),
    sha256Hex(JSON.stringify(["webai-relay-model-v1", protocol, base])),
  ]);
  return (
    `${relayModelPrefix}${readable}--m${modelTag.slice(0, relayTagLength)}` +
    `--relay-${relayTag.slice(0, relayTagLength)}`
  );
}

/**
 * Display helper: remove the reserved prefix and integrity suffix from a
 * stored relay model ID. Raw/non-relay IDs pass through unchanged.
 */
export function relayModelLabel(value: string): string {
  if (typeof value !== "string" || !value.startsWith(relayModelPrefix))
    return value;
  const body = value.slice(relayModelPrefix.length);
  const match = body.match(relayModelSuffix) ?? body.match(legacyRelayModelSuffix);
  return match ? body.slice(0, -match[0].length) : value;
}
