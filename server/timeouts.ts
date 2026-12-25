import type { Dispatcher } from "undici-types";

/**
 * A single formal model inference may legitimately think for a long time:
 * local GPT models can spend more than ten minutes reasoning. Every provider
 * path therefore shares one generous 60 minute ceiling. The short catalog /
 * check probes keep their own small budgets below; do not reuse this for them.
 */
export const MODEL_INFERENCE_TIMEOUT_MS = 60 * 60_000; // 3,600,000 ms
export const MODEL_CHECK_TIMEOUT_MS = 30_000;
export const MODEL_CATALOG_TIMEOUT_MS = 12_000;

/**
 * Node's built-in fetch (undici) has its own five minute headers/body timeout
 * unless a dispatcher overrides it. Keep the transport guard slightly above
 * the model budget so the model timeout (and its user-facing message) always
 * fires first while the transport can still cover the whole call.
 */
export const MODEL_TRANSPORT_TIMEOUT_MS = MODEL_INFERENCE_TIMEOUT_MS + 30_000;
/**
 * Browser-side backstop above the server's own timeout so a dropped response
 * cannot leave the page waiting indefinitely. It must be the last guard to
 * fire; the server's timeout message should win whenever it responds.
 */
export const MODEL_CLIENT_TIMEOUT_MS = MODEL_INFERENCE_TIMEOUT_MS + 60_000;

/**
 * A tracked test run must stay readable for the whole inference plus enough
 * time for a refreshed client to fetch its final result. Keeping it 10 minutes
 * above the inference ceiling prevents sweeping an in-flight call.
 */
export const TEST_RUN_TTL_MS = MODEL_INFERENCE_TIMEOUT_MS + 10 * 60_000;

/** Combine the caller's abort signal with a hard per-request timeout. */
export function withTimeout(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

type DispatcherCtor = new (options: {
  headersTimeout: number;
  bodyTimeout: number;
}) => Dispatcher;

function currentGlobalDispatcher(): DispatcherCtor | undefined {
  const value = (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_DISPATCHER];
  if (typeof value !== "object" || value === null) return undefined;
  return (value as { constructor: DispatcherCtor }).constructor;
}

/**
 * Build a dispatcher whose header/body timeouts cover the 60 minute model
 * budget. Node's global fetch dispatcher is installed lazily on first use;
 * probing a data: URL exposes its constructor without any network traffic.
 */
export async function createModelDispatcher(
  timeoutMs: number = MODEL_TRANSPORT_TIMEOUT_MS,
): Promise<Dispatcher | undefined> {
  let Agent = currentGlobalDispatcher();
  if (!Agent) {
    try {
      await (await fetch("data:text/plain,")).arrayBuffer();
    } catch {
      // Fall through: plain fetch still works, only its default guard applies.
    }
    Agent = currentGlobalDispatcher();
  }
  if (!Agent) return undefined;
  try {
    return new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  } catch {
    return undefined;
  }
}

let modelDispatcher: Promise<Dispatcher | undefined> | undefined;

/**
 * fetch() for provider model calls. A bare Node fetch would be cut off after
 * five minutes by undici's default headersTimeout/bodyTimeout, long before the
 * 60 minute model budget, so route those requests through a dispatcher whose
 * timeouts cover the budget.
 */
export async function modelFetch(
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  modelDispatcher ??= createModelDispatcher();
  const dispatcher = await modelDispatcher;
  if (!dispatcher) return fetch(input, init);
  // The DOM RequestInit type does not know undici's dispatcher option.
  const withDispatcher = { ...init, dispatcher } as unknown as RequestInit;
  return fetch(input, withDispatcher);
}
