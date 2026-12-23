const DEFAULT_LLM_TURN_TIMEOUT_MS = 90_000;
const DEFAULT_LLM_STREAM_TIMEOUT_MS = 120_000;

function parsePositiveTimeoutMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs;
  return Math.floor(parsed);
}

export function getLlmTurnTimeoutMs(): number {
  return parsePositiveTimeoutMs(process.env.LLM_TURN_TIMEOUT_MS, DEFAULT_LLM_TURN_TIMEOUT_MS);
}

export function getLlmStreamTimeoutMs(): number {
  return parsePositiveTimeoutMs(process.env.LLM_STREAM_TIMEOUT_MS, DEFAULT_LLM_STREAM_TIMEOUT_MS);
}

/**
 * Composes an optional caller AbortSignal with a server-side AbortSignal.timeout(timeoutMs).
 */
export function combineAbortSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_LLM_TURN_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError";
}

export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError";
}

export interface RouteAbortController {
  controller: AbortController;
  signal: AbortSignal;
  abort: (reason?: unknown) => void;
  cleanup: () => void;
}

/**
 * Links an incoming Request.signal to a route-scoped AbortController so both
 * client disconnects (req.signal) and SSE ReadableStream.cancel() abort the same signal.
 */
export function createRouteAbortController(reqSignal?: AbortSignal): RouteAbortController {
  const controller = new AbortController();
  const onReqAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(reqSignal?.reason ?? new DOMException("Client disconnected", "AbortError"));
    }
  };

  if (reqSignal) {
    if (reqSignal.aborted) {
      onReqAbort();
    } else {
      reqSignal.addEventListener("abort", onReqAbort, { once: true });
    }
  }

  return {
    controller,
    signal: controller.signal,
    abort(reason?: unknown) {
      if (!controller.signal.aborted) {
        controller.abort(reason ?? new DOMException("Client disconnected", "AbortError"));
      }
    },
    cleanup() {
      if (reqSignal) {
        reqSignal.removeEventListener("abort", onReqAbort);
      }
    },
  };
}
