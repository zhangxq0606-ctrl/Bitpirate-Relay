import { appendFile, chmod, rename, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { CanonicalFinishReason, CanonicalMessage, CanonicalToolDefinition, ReasoningEffort } from "../core/types.js";
import { canonicalMessages, canonicalPrefix, canonicalToolView, rawCanonicalPrefix } from "../core/prefix.js";
import { ensureSecureDir, resolveAppPaths } from "../platform/paths.js";

export interface ChatRequestLogEntry {
  requestId: string;
  model: string;
  source: string;
  stream: boolean;
  durationMs: number;
  status: "ok" | "error" | "aborted";
  inputTokens?: number;
  outputTokens?: number;
  /** Input tokens served from the upstream prompt prefix cache. */
  cachedInputTokens?: number;
  /** Share of input tokens served from cache, rounded to 4 decimals (0-1). */
  cacheHitRatio?: number;
  /** Upstream-reported charge for this request, when available. */
  credit?: number;
  /** Short fingerprint of the outgoing prefix; changes invalidate the cache. */
  prefixFingerprint?: string;
  /**
   * Fingerprint of the client-supplied prefix *before* normalization. Comparing
   * it with prefixFingerprint shows whether the client reordered tools (which the
   * adapter absorbs) or genuinely changed the conversation.
   */
  rawPrefixFingerprint?: string;
  /**
   * Fingerprint of the tool definitions alone, in the order the client sent them.
   */
  rawToolFingerprint?: string;
  /** Number of tool definitions the client supplied. */
  toolCount?: number;
  reasoningEffort?: ReasoningEffort;
  finishReason?: CanonicalFinishReason;
  httpStatus?: number;
  errorCode?: string;
  /** The stalled stream was replayed automatically before this outcome. */
  autoRetried?: boolean;
  /** Upstream-supplied wait before retrying, present only on some 429 responses. */
  retryAfterMs?: number;
  /**
   * Flagged when a large prompt was served almost entirely uncached.
   */
  coldPrefix?: boolean;
  firstEventMs?: number;
  firstTextMs?: number;
  refreshWaitMs?: number;
}

export type LogSink = (line: string) => void;

export function prefixFingerprint(
  messages: readonly CanonicalMessage[],
  tools: readonly CanonicalToolDefinition[] | undefined,
  defaultSystemPrompt?: string,
): string {
  return digest(canonicalPrefix(messages, tools, defaultSystemPrompt));
}

export function rawPrefixFingerprint(
  messages: readonly CanonicalMessage[],
  tools: readonly CanonicalToolDefinition[] | undefined,
  defaultSystemPrompt?: string,
): string {
  return digest(rawCanonicalPrefix(messages, tools, defaultSystemPrompt));
}

function digest(value: unknown): string {
  return digestText(JSON.stringify(value));
}

function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * Computes normalized prefix, raw prefix, and raw tool digests in a single pass,
 * serializing the canonical message array once without deep-cloning tool schemas.
 * Digests are byte-for-byte identical to calling the three standalone functions.
 */
export function prefixDigests(
  messages: readonly CanonicalMessage[],
  tools: readonly CanonicalToolDefinition[] | undefined,
  defaultSystemPrompt?: string,
): { prefixFingerprint: string; rawPrefixFingerprint: string; rawToolFingerprint?: string } {
  const messagesJson = JSON.stringify(canonicalMessages(messages, defaultSystemPrompt));
  if (!tools?.length) {
    const fingerprint = digestText(`{"messages":${messagesJson}}`);
    return { prefixFingerprint: fingerprint, rawPrefixFingerprint: fingerprint };
  }
  const rawTools = tools.map(canonicalToolView);
  const sortedTools = [...rawTools].sort((left, right) =>
    left.function.name < right.function.name ? -1 : left.function.name > right.function.name ? 1 : 0);
  const rawToolsJson = JSON.stringify(rawTools);
  const alreadySorted = rawTools.every((tool, index) => tool === sortedTools[index]);
  const sortedToolsJson = alreadySorted ? rawToolsJson : JSON.stringify(sortedTools);
  const normalized = digestText(`{"messages":${messagesJson},"tools":${sortedToolsJson}}`);
  const raw = alreadySorted ? normalized : digestText(`{"messages":${messagesJson},"tools":${rawToolsJson}}`);
  return {
    prefixFingerprint: normalized,
    rawPrefixFingerprint: raw,
    rawToolFingerprint: digest(tools),
  };
}

export function rawToolFingerprint(tools: readonly CanonicalToolDefinition[] | undefined): string | undefined {
  return tools?.length ? digest(tools) : undefined;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/**
 * Emits one redacted, structured line per chat request.
 * Fields come from a fixed allowlist, so message content and credentials cannot reach the log.
 */
export function writeChatRequestLog(entry: ChatRequestLogEntry, sink: LogSink): void {
  const payload: Record<string, unknown> = {
    event: "chat.completion",
    timestamp: new Date().toISOString(),
    requestId: entry.requestId,
    model: entry.model,
    source: entry.source,
    stream: entry.stream,
    durationMs: entry.durationMs,
    status: entry.status,
  };
  if (entry.inputTokens !== undefined) payload.inputTokens = entry.inputTokens;
  if (entry.outputTokens !== undefined) payload.outputTokens = entry.outputTokens;
  if (entry.cachedInputTokens !== undefined) payload.cachedInputTokens = entry.cachedInputTokens;
  if (entry.cacheHitRatio !== undefined) payload.cacheHitRatio = entry.cacheHitRatio;
  if (entry.credit !== undefined) payload.credit = entry.credit;
  if (entry.prefixFingerprint !== undefined) payload.prefixFingerprint = entry.prefixFingerprint;
  if (entry.rawPrefixFingerprint !== undefined) payload.rawPrefixFingerprint = entry.rawPrefixFingerprint;
  if (entry.rawToolFingerprint !== undefined) payload.rawToolFingerprint = entry.rawToolFingerprint;
  if (entry.toolCount !== undefined) payload.toolCount = entry.toolCount;
  if (entry.reasoningEffort !== undefined) payload.reasoningEffort = entry.reasoningEffort;
  if (entry.finishReason !== undefined) payload.finishReason = entry.finishReason;
  if (entry.httpStatus !== undefined) payload.httpStatus = entry.httpStatus;
  if (entry.errorCode !== undefined) payload.errorCode = entry.errorCode;
  if (entry.autoRetried !== undefined) payload.autoRetried = entry.autoRetried;
  if (entry.retryAfterMs !== undefined) payload.retryAfterMs = Math.round(entry.retryAfterMs);
  if (entry.coldPrefix !== undefined) payload.coldPrefix = entry.coldPrefix;
  if (entry.firstEventMs !== undefined) payload.firstEventMs = Math.round(entry.firstEventMs);
  if (entry.firstTextMs !== undefined) payload.firstTextMs = Math.round(entry.firstTextMs);
  if (entry.refreshWaitMs !== undefined) payload.refreshWaitMs = Math.round(entry.refreshWaitMs);
  sink(JSON.stringify(payload));
}

export function defaultLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveAppPaths(env).logPath;
}

export interface UsageLedgerEntry {
  timestamp: string;
  model: string;
  source: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  credit?: number;
}

export type LedgerSink = (entry: UsageLedgerEntry) => void;

export function defaultLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveAppPaths(env).ledgerPath;
}

/**
 * Append-only usage ledger. It never rotates, so lifetime totals survive the
 * request log's size-capped rotation. One line per completed request.
 */
export function createUsageLedger(path: string | undefined = defaultLedgerPath()): LedgerSink | undefined {
  if (!path) return undefined;
  let pending: Promise<void> = Promise.resolve();
  let ready = false;
  return (entry) => {
    const line = JSON.stringify(entry);
    pending = pending.then(async () => {
      try {
        if (!ready) {
          await ensureSecureDir(dirname(path));
          ready = true;
        }
        await appendFile(path, `${line}\n`, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
      } catch {
        // Intentionally ignored: a failed ledger write must not break the request.
      }
    });
  };
}

/**
 * Append-only local log sink with a single size-capped rotation.
 * Logging must never affect request handling, so all I/O errors are swallowed.
 */
export function createFileSink(path: string | undefined = defaultLogPath()): LogSink | undefined {
  if (!path) return undefined;
  let pending: Promise<void> = Promise.resolve();
  let ready = false;
  return (line) => {
    pending = pending.then(async () => {
      try {
        if (!ready) {
          await ensureSecureDir(dirname(path));
          ready = true;
        }
        const info = await stat(path).catch(() => undefined);
        if (info && info.size > MAX_LOG_BYTES) await rename(path, `${path}.1`).catch(() => undefined);
        await appendFile(path, `${line}\n`, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
      } catch {
        // Intentionally ignored: a failed log write must not break the request.
      }
    });
  };
}
