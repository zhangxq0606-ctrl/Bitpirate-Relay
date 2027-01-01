import type { Server, ServerResponse } from "node:http";
import { RelayError } from "../core/errors.js";
import type { CanonicalEvent } from "../core/types.js";

export interface ChatTimeouts { firstEventMs: number; idleMs: number; totalMs: number }
export const DEFAULT_CHAT_TIMEOUTS: ChatTimeouts = { firstEventMs: 30_000, idleMs: 120_000, totalMs: 30 * 60_000 };
export const DEFAULT_STREAM_RETRY_DELAYS_MS: readonly number[] = [400, 1200];

export function resolveChatTimeouts(env: NodeJS.ProcessEnv = process.env): Partial<ChatTimeouts> {
  const timeouts: Partial<ChatTimeouts> = {};
  const firstEventMs = parsePositiveTimeout(
    env.BPR_FIRST_EVENT_TIMEOUT_MS ?? env.RELAY_FIRST_EVENT_TIMEOUT_MS,
    env.BPR_FIRST_EVENT_TIMEOUT_MS !== undefined ? "BPR_FIRST_EVENT_TIMEOUT_MS" : "RELAY_FIRST_EVENT_TIMEOUT_MS",
  );
  const idleMs = parsePositiveTimeout(
    env.BPR_IDLE_TIMEOUT_MS ?? env.RELAY_IDLE_TIMEOUT_MS,
    env.BPR_IDLE_TIMEOUT_MS !== undefined ? "BPR_IDLE_TIMEOUT_MS" : "RELAY_IDLE_TIMEOUT_MS",
  );
  const totalMs = parsePositiveTimeout(
    env.BPR_TOTAL_TIMEOUT_MS ?? env.RELAY_TOTAL_TIMEOUT_MS,
    env.BPR_TOTAL_TIMEOUT_MS !== undefined ? "BPR_TOTAL_TIMEOUT_MS" : "RELAY_TOTAL_TIMEOUT_MS",
  );
  if (firstEventMs !== undefined) timeouts.firstEventMs = firstEventMs;
  if (idleMs !== undefined) timeouts.idleMs = idleMs;
  if (totalMs !== undefined) timeouts.totalMs = totalMs;
  return timeouts;
}

function parsePositiveTimeout(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new RelayError({ code: "INVALID_REQUEST", message: `${name} must be a positive integer`, status: 500 });
  }
  return value;
}

/**
 * Upstream failure codes that justify an automatic replay before answer content
 * reaches the client. RATE_LIMITED must honor Retry-After, auth/quota errors
 * never recover by resending the same request, and non-retryable 4xx errors
 * mapped to UPSTREAM_UNAVAILABLE must fail immediately instead of wasting backoff.
 */

export async function* withStreamRetry(
  startAttempt: (clientSignal: AbortSignal) => AsyncIterable<CanonicalEvent>,
  clientSignal: AbortSignal,
  onRetry?: (error: RelayError) => void,
  retryDelaysMs: readonly number[] = DEFAULT_STREAM_RETRY_DELAYS_MS,
): AsyncGenerator<CanonicalEvent> {
  let messageStarted = false;
  let contentForwarded = false;
  for (let attempt = 0; ; attempt++) {
    try {
      for await (const event of startAttempt(clientSignal)) {
        if (event.type === "message_start") {
          if (messageStarted) continue;
          messageStarted = true;
        }
        if (event.type === "text_delta" ? event.text.length > 0 : event.type.startsWith("tool_call_")) contentForwarded = true;
        yield event;
      }
      return;
    } catch (error) {
      const relayError = error instanceof RelayError ? error : undefined;
      // Non-retryable UPSTREAM_UNAVAILABLE (such as deterministic HTTP 4xx) must fail immediately.
      const canRetry = relayError !== undefined
        && (relayError.code === "PROTOCOL_INCOMPATIBLE"
          || (relayError.code === "UPSTREAM_UNAVAILABLE" && relayError.retryable));
      if (contentForwarded || clientSignal.aborted || !canRetry || attempt >= retryDelaysMs.length) throw error;
      onRetry?.(relayError);
      const delayMs = retryDelaysMs[attempt] ?? 0;
      if (delayMs > 0) await waitAbortable(delayMs, clientSignal);
    }
  }
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Chat cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("Chat cancelled")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function* withChatBudget(
  events: AsyncIterable<CanonicalEvent>,
  controller: AbortController,
  overrides: Partial<ChatTimeouts> = {},
): AsyncGenerator<CanonicalEvent> {
  const budgets = { ...DEFAULT_CHAT_TIMEOUTS, ...overrides };
  const iterator = events[Symbol.asyncIterator]();
  const started = performance.now();
  let receivedEvent = false;
  let completed = false;
  const timeout = (stage: string) => controller.abort(new RelayError({ code: "UPSTREAM_UNAVAILABLE", message: `Chat ${stage} timeout; retry or reduce the task size`, status: 504, retryable: true }));
  const total = setTimeout(() => timeout("total request"), budgets.totalMs);
  try {
    while (true) {
      const remaining = receivedEvent ? budgets.idleMs : Math.max(0, budgets.firstEventMs - (performance.now() - started));
      const timer = setTimeout(() => timeout(receivedEvent ? "idle stream" : "first event"), remaining);
      let result: IteratorResult<CanonicalEvent>;
      try { result = await nextWithSignal(iterator, controller.signal); }
      finally { clearTimeout(timer); }
      if (result.done) { completed = true; return; }
      if (result.value.type !== "auth_timing") receivedEvent = true;
      yield result.value;
    }
  } finally {
    clearTimeout(total);
    if (!completed) void iterator.return?.().catch(() => undefined);
  }
}

function nextWithSignal(iterator: AsyncIterator<CanonicalEvent>, signal: AbortSignal): Promise<IteratorResult<CanonicalEvent>> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason ?? new Error("Chat cancelled")); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    try {
      Promise.resolve(iterator.next()).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    } catch (error) { signal.removeEventListener("abort", abort); reject(error); }
  });
}

export async function writeSse(response: ServerResponse, payload: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (response.write(payload)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { response.off("drain", drain); response.off("close", closed); response.off("error", failed); signal.removeEventListener("abort", aborted); };
    const drain = () => { cleanup(); resolve(); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const closed = () => failed(new Error("Chat client disconnected"));
    const aborted = () => failed(signal.reason ?? new Error("Chat cancelled"));
    response.once("drain", drain);
    response.once("close", closed);
    response.once("error", failed);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    else if (response.destroyed) closed();
    else if (!response.writableNeedDrain) drain();
  });
}

const activeRequests = new WeakMap<Server, Set<AbortController>>();
export function trackChatRequests(server: Server, controllers: Set<AbortController>): void { activeRequests.set(server, controllers); }

export function closeRelayServer(server: Server, graceMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      for (const controller of activeRequests.get(server) ?? []) controller.abort(new Error("Relay is shutting down"));
      server.closeAllConnections();
    }, graceMs);
    server.close(error => { clearTimeout(timer); if (error) reject(error); else resolve(); });
  });
}
