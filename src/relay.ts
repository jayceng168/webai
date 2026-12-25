import type { Model } from "./analysis";
import {
  normalizeRelayBase,
  relayProtocol,
  relayModelLabel,
  storedModelId,
} from "../server/relayIdentity";

export { relayModelLabel };

/**
 * User-facing model label for leaderboards, receipts and history: the
 * readable model name only. Stored relay IDs keep their integrity suffix for
 * identity isolation on the server, but it is never shown to users.
 */
export function relayModelDisplay(value: string): string {
  return relayModelLabel(value);
}

export type RelayProtocol = "chat" | "responses";

export const relayProtocolLabel = (protocol: RelayProtocol) =>
  protocol === "responses" ? "Responses API" : "Chat Completions";

/** One line of the opt-in protocol detection result. */
export type RelayDetectResult = {
  protocol: RelayProtocol;
  ok: boolean;
  durationMs: number;
  error?: string;
};

export type RelayDetectResponse = {
  results: RelayDetectResult[];
  recommended: RelayProtocol | null;
  currentProtocol?: RelayProtocol;
};

/**
 * Detection stays valid while the relay receiver, credential and model stay
 * the same. A protocol switch (manual or the automatic match) must not hide
 * the discovery result.
 */
export function relayDetectSignature(
  item: Pick<Model, "provider" | "model" | "baseUrl" | "key">,
): string {
  return JSON.stringify([
    item.provider,
    item.model.trim(),
    relayBaseSignature(item.baseUrl),
    item.key.trim(),
  ]);
}

/** The protocol to auto-select: only when exactly one side passed. */
export function relayDetectMatch(
  response: RelayDetectResponse,
): RelayProtocol | null {
  const passed = new Set(
    (response.results ?? [])
      .filter((result) => result.ok === true)
      .map((result) => result.protocol),
  );
  if (passed.size !== 1) return null;
  const [only] = passed;
  return only === "chat" || only === "responses" ? only : null;
}

/** Protocol shown and sent for a row. Non-relay providers always use chat. */
export function effectiveRelayProtocol(
  item: Pick<Model, "provider" | "baseUrl" | "relayProtocol">,
): RelayProtocol {
  if (item.provider === "magpie")
    return item.relayProtocol === "responses" ? "responses" : "chat";
  if (item.provider !== "compatible") return "chat";
  try {
    return relayProtocol(item.baseUrl?.trim() ?? "", item.relayProtocol);
  } catch {
    return item.relayProtocol === "responses" ? "responses" : "chat";
  }
}

/**
 * The recognized native endpoints of a Magpie model declaration. An absent
 * field returns undefined ("not declared"); an explicit list without any
 * recognized endpoint returns [] (declared, but none of the protocols).
 */
function magpieNativeProtocols(
  nativeEndpoints: readonly string[] | undefined,
): RelayProtocol[] | undefined {
  if (nativeEndpoints === undefined) return undefined;
  return [
    ...new Set(
      nativeEndpoints.filter(
        (value): value is RelayProtocol =>
          value === "chat" || value === "responses",
      ),
    ),
  ];
}

/**
 * A missing endpoint declaration is not proof that a route supports either
 * protocol, but it is also not proof that it does not. Let the user choose
 * explicitly in that case; the UI must keep the choice visibly unverified.
 */
export function magpieProtocolSelectable(
  nativeEndpoints: readonly string[] | undefined,
): boolean {
  const declared = magpieNativeProtocols(nativeEndpoints);
  return declared === undefined || declared.length === 2;
}

/**
 * Whether a Magpie model can be selected while `protocol` is the current
 * protocol. A missing native_endpoints field means "not declared": the model
 * stays selectable, and without a declared endpoint the default Chat protocol
 * applies. A model that declares exactly one recognized endpoint stays
 * selectable from either protocol state: picking it lets the auto-switch
 * effect move the row to that endpoint. Models that declare both endpoints are
 * filtered by the current protocol; an explicit list with no recognized
 * endpoint is conservatively hidden.
 */
export function magpieEndpointAllowed(
  nativeEndpoints: readonly string[] | undefined,
  protocol: RelayProtocol,
): boolean {
  const declared = magpieNativeProtocols(nativeEndpoints);
  if (declared === undefined) return true;
  if (declared.length === 0) return false;
  if (declared.length === 1) return true;
  return declared.includes(protocol);
}

/** The protocol a Magpie model must auto-switch to, if exactly one is declared. */
export function magpieAutoProtocol(
  nativeEndpoints: readonly string[] | undefined,
  protocol: RelayProtocol,
): RelayProtocol | undefined {
  const declared = magpieNativeProtocols(nativeEndpoints);
  if (declared?.length !== 1) return undefined;
  const only = declared[0];
  return only === protocol ? undefined : only;
}

/** A user-supplied relay receiver (as opposed to the optional site default). */
export function isCustomRelay(
  item: Pick<Model, "provider" | "baseUrl">,
): boolean {
  return item.provider === "compatible" && !!item.baseUrl?.trim();
}

/**
 * Detect a pasted complete interface URL. A plain origin or prefix is not a
 * complete endpoint and returns undefined so an explicit choice can remain.
 */
export function detectRelayProtocol(raw: string): RelayProtocol | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  let path = value;
  try {
    path = new URL(value).pathname;
  } catch {
    // Keep the partial input for detection while the user is still typing.
  }
  path = path.replace(/\/+$/, "");
  if (/\/responses$/i.test(path)) return "responses";
  if (/\/chat\/completions$/i.test(path)) return "chat";
  return undefined;
}

export function normalizeRelayBaseSafe(raw: string): {
  base?: string;
  error?: string;
} {
  try {
    return { base: normalizeRelayBase(raw) };
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : "第三方中转地址无效：仅支持 HTTPS，或本机 localhost/127.0.0.1/[::1] 的 HTTP；不能包含账号、查询参数或片段。",
    };
  }
}

function relayBaseSignature(raw?: string): string {
  const value = raw?.trim() ?? "";
  if (!value) return "";
  const normalized = normalizeRelayBaseSafe(value);
  return normalized.base ?? value;
}

/** Identity of a row for catalog/preflight invalidation (includes the key). */
export function relayCatalogSignature(
  item: Pick<Model, "provider" | "baseUrl" | "relayProtocol" | "key">,
): string {
  return JSON.stringify([
    item.provider,
    relayBaseSignature(item.baseUrl),
    effectiveRelayProtocol(item),
    item.key.trim(),
  ]);
}

/** A preflight for another model or effort is not a valid comparison. */
export function relayPreflightSignature(
  item: Pick<
    Model,
    "provider" | "model" | "baseUrl" | "relayProtocol" | "key" | "thinking"
  >,
): string {
  return JSON.stringify([
    item.provider,
    item.model.trim(),
    relayBaseSignature(item.baseUrl),
    effectiveRelayProtocol(item),
    item.key.trim(),
    item.thinking ?? "auto",
  ]);
}

/**
 * Headers shared by directory, preflight, and saved-photo inference. Every
 * compatible request states its effective protocol explicitly, including chat,
 * so a site-default URL ending in /responses cannot override the user's choice.
 * The URL, when supplied, is always sent as a normalized root.
 */
export function relayRequestHeaders(
  item: Pick<Model, "provider" | "baseUrl" | "relayProtocol">,
): Record<string, string> {
  if (item.provider !== "compatible" && item.provider !== "magpie") return {};
  const headers: Record<string, string> = {};
  const raw = item.baseUrl?.trim();
  if (item.provider === "compatible" && raw)
    headers["X-Provider-Base-URL"] = normalizeRelayBase(raw);
  headers["X-Relay-Protocol"] = effectiveRelayProtocol(item);
  return headers;
}

/**
 * Signature used to invalidate asynchronous stored-model identities. It
 * excludes the API key: changing only the credential does not change which
 * historical relay model a run belongs to, but endpoint and protocol do.
 */
export function relayIdentitySignature(
  item: Pick<Model, "provider" | "model" | "baseUrl" | "relayProtocol">,
): string {
  return JSON.stringify([
    item.provider,
    item.model.trim(),
    isCustomRelay(item) ? relayBaseSignature(item.baseUrl) : "",
    effectiveRelayProtocol(item),
  ]);
}

/**
 * Saved-photo challenge identity. Only a custom compatible relay uses the
 * reserved fingerprinted ID; every other provider keeps the raw model name.
 */
export async function challengeStoredModelId(
  item: Pick<Model, "provider" | "model" | "baseUrl" | "relayProtocol">,
): Promise<string> {
  const model = item.model.trim();
  if (!isCustomRelay(item)) return model;
  const base = normalizeRelayBase(item.baseUrl ?? "");
  return storedModelId(model, base, effectiveRelayProtocol(item));
}
