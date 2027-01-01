import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { isAuthorized } from "../auth/local.js";
import type { ModelRoute } from "../core/backend.js";
import { RelayError } from "../core/errors.js";
import type { CanonicalEvent, CanonicalFinishReason } from "../core/types.js";
import { prefixDigests, writeChatRequestLog, type LedgerSink, type LogSink } from "../observability/logger.js";
import { parseOpenAIChatRequest } from "../protocol/openai-chat.js";
import { aggregateOpenAIResponse, OpenAIStreamEncoder } from "../protocol/openai-response.js";
import { DEFAULT_SYSTEM_PROMPT } from "../adapters/workbuddy/request.js";
import { trackChatRequests, withChatBudget, withStreamRetry, writeSse, type ChatTimeouts } from "./chat-lifecycle.js";

export interface RelayDependencies {
  models?: ModelRoute[];
  /** Optional structured request log sink; omitted in tests so nothing is written. */
  logSink?: LogSink;
  /** Optional lifetime usage ledger; never rotated, unlike the request log. */
  ledgerSink?: LedgerSink;
  chatTimeouts?: Partial<ChatTimeouts>;
  retryDelaysMs?: readonly number[];
  defaultSystemPrompt?: string;
  statusProvider?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface RelayServerConfig {
  host: "127.0.0.1";
  port: number;
  apiKey: string;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const COLD_PREFIX_MIN_INPUT_TOKENS = 60_000;
const COLD_PREFIX_MAX_HIT_RATIO = 0.2;

export function createRelayServer(config: RelayServerConfig, dependencies: RelayDependencies = {}): Server {
  const controllers = new Set<AbortController>();
  const server = createServer((request, response) => {
    void route(request, response, config, dependencies, controllers).catch((error: unknown) => sendError(response, error));
  });
  trackChatRequests(server, controllers);
  return server;
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  config: RelayServerConfig,
  dependencies: RelayDependencies,
  controllers: Set<AbortController>,
): Promise<void> {
  if (!isAllowedLoopbackHost(request.headers.host)) {
    writeJson(response, 403, {
      error: { code: "INVALID_REQUEST", message: "Forbidden Host header" },
    });
    return;
  }

  const pathname = normalizePathname(request.url);
  if (request.method === "GET" && pathname === "/health") {
    writeJson(response, 200, { status: "ok" });
    return;
  }

  if (!isAuthorized(request.headers.authorization, config.apiKey)) {
    writeJson(response, 401, {
      error: { code: "LOCAL_AUTH_FAILED", message: "Invalid local Relay credential" },
    });
    return;
  }

  if (request.method === "GET" && pathname === "/v1/models") {
    writeJson(response, 200, {
      object: "list",
      data: (dependencies.models ?? []).map((model) => ({
        id: model.id,
        object: "model",
        owned_by: model.ownedBy,
      })),
    });
    return;
  }

  if (request.method === "GET" && pathname === "/v1/status") {
    const extra = dependencies.statusProvider ? await dependencies.statusProvider() : {};
    writeJson(response, 200, { status: "ok", ...extra });
    return;
  }

  if (request.method === "POST" && pathname === "/v1/chat/completions") {
    const body = parseOpenAIChatRequest(await readJsonBody(request));
    const model = dependencies.models?.find((candidate) => candidate.id === body.model);
    if (!model) {
      throw new RelayError({
        code: "MODEL_NOT_FOUND",
        message: `Relay model is not configured: ${body.model}`,
        status: 404,
      });
    }
    const allowedEfforts = model.reasoningEfforts ?? [];
    if (body.generation?.reasoningEffort !== undefined && !allowedEfforts.includes(body.generation.reasoningEffort)) {
      throw new RelayError({
        code: "INVALID_REQUEST",
        message: `Reasoning effort is not enabled for Relay model: ${body.model}`,
        status: 400,
      });
    }
    if (!model.supportsImages && body.messages.some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"))) {
      throw new RelayError({
        code: "INVALID_REQUEST",
        message: `Image input is not enabled for Relay model: ${body.model}`,
        status: 400,
      });
    }
    if (model.defaultReasoningEffort !== undefined) {
      body.generation = { ...body.generation, reasoningEffort: body.generation?.reasoningEffort ?? model.defaultReasoningEffort };
    }

    const requestId = randomUUID();
    const started = performance.now();
    let firstEventMs: number | undefined;
    let firstTextMs: number | undefined;
    let refreshWaitMs: number | undefined;
    let finishReason: CanonicalFinishReason | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cachedInputTokens: number | undefined;
    let credit: number | undefined;
    const recordUsage = (input?: number, output?: number, cached?: number, charged?: number) => {
      if (input !== undefined) inputTokens = input;
      if (output !== undefined) outputTokens = output;
      if (cached !== undefined) cachedInputTokens = cached;
      if (charged !== undefined) credit = charged;
    };
    const systemPrompt = dependencies.defaultSystemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const {
      prefixFingerprint: fingerprint,
      rawPrefixFingerprint: rawFingerprint,
      rawToolFingerprint: toolFingerprint,
    } = prefixDigests(body.messages, body.tools, systemPrompt);
    const logRequest = (status: "ok" | "error" | "aborted", errorCode?: string, retryAfterMs?: number, httpStatus?: number) => {
      const cacheHitRatio = inputTokens && cachedInputTokens !== undefined
        ? Math.round((cachedInputTokens / inputTokens) * 10_000) / 10_000
        : undefined;
      const coldPrefix = (inputTokens ?? 0) >= COLD_PREFIX_MIN_INPUT_TOKENS
        && cacheHitRatio !== undefined && cacheHitRatio < COLD_PREFIX_MAX_HIT_RATIO;
      if (dependencies.logSink) {
        writeChatRequestLog({
          requestId,
          model: model.id,
          source: model.ownedBy,
          stream: body.stream,
          durationMs: Math.round(performance.now() - started),
          ...(firstEventMs === undefined ? {} : { firstEventMs }),
          ...(firstTextMs === undefined ? {} : { firstTextMs }),
          ...(refreshWaitMs === undefined ? {} : { refreshWaitMs }),
          status,
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(cacheHitRatio === undefined ? {} : { cacheHitRatio }),
          ...(credit === undefined ? {} : { credit }),
          prefixFingerprint: fingerprint,
          rawPrefixFingerprint: rawFingerprint,
          ...(toolFingerprint === undefined ? {} : { rawToolFingerprint: toolFingerprint }),
          ...(body.tools?.length ? { toolCount: body.tools.length } : {}),
          ...(body.generation?.reasoningEffort === undefined ? {} : { reasoningEffort: body.generation.reasoningEffort }),
          ...(finishReason === undefined ? {} : { finishReason }),
          ...(autoRetried ? { autoRetried: true } : {}),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          ...(coldPrefix ? { coldPrefix: true } : {}),
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(errorCode === undefined ? {} : { errorCode }),
        }, dependencies.logSink);
      }
      if (status === "ok" && (inputTokens !== undefined || outputTokens !== undefined)) {
        dependencies.ledgerSink?.({
          timestamp: new Date().toISOString(),
          model: model.id,
          source: model.ownedBy,
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(credit === undefined ? {} : { credit }),
        });
      }
    };

    const abortController = new AbortController();
    controllers.add(abortController);
    request.once("aborted", () => abortController.abort());
    response.once("close", () => {
      if (!response.writableEnded) abortController.abort();
    });
    if (response.destroyed || request.aborted) abortController.abort();
    let autoRetried = false;
    const startAttempt = (clientSignal: AbortSignal) => {
      const attemptController = new AbortController();
      const attemptSignal = AbortSignal.any([clientSignal, attemptController.signal]);
      return withChatBudget(
        model.backend.stream({ ...body, model: model.upstreamModel }, attemptSignal),
        attemptController,
        dependencies.chatTimeouts,
      );
    };
    try {
      const events = observeUsage(
        exposePublicModel(
          withStreamRetry(startAttempt, abortController.signal, () => { autoRetried = true; }, dependencies.retryDelaysMs),
          model.id,
        ),
        recordUsage,
        event => {
          if (event.type === "auth_timing") refreshWaitMs = (refreshWaitMs ?? 0) + event.refreshWaitMs;
          else firstEventMs ??= performance.now() - started;
          if (event.type === "text_delta" && event.text.length) firstTextMs ??= performance.now() - started;
          if (event.type === "message_end") finishReason = event.finishReason;
        },
      );

      if (body.stream) {
        const startStream = () => {
          if (!response.headersSent) response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
        };
        const encoder = new OpenAIStreamEncoder();
        try {
          for await (const event of events) {
            const chunk = encoder.encode(event);
            if (chunk) { startStream(); await writeSse(response, `data: ${JSON.stringify(chunk)}\n\n`, abortController.signal); }
          }
          logRequest("ok");
        } catch (error) {
          const relayError = requestError(error, abortController.signal);
          const aborted = abortController.signal.aborted && !(abortController.signal.reason instanceof RelayError);
          logRequest(
            aborted ? "aborted" : "error",
            aborted ? undefined : relayError.code,
            aborted ? undefined : relayError.retryAfterMs,
            aborted ? undefined : relayError.status,
          );
          if (!response.headersSent) throw relayError;
          if (!response.destroyed && !response.writableEnded) {
            response.write(`data: ${JSON.stringify({ error: errorBody(relayError) })}\n\n`);
          }
        }
        if (!response.destroyed) { startStream(); response.end("data: [DONE]\n\n"); }
        return;
      }

      try {
        const aggregated = await aggregateOpenAIResponse(events);
        logRequest("ok");
        writeJson(response, 200, aggregated);
      } catch (error) {
        const relayError = requestError(error, abortController.signal);
        const aborted = abortController.signal.aborted && !(abortController.signal.reason instanceof RelayError);
        logRequest(
          aborted ? "aborted" : "error",
          aborted ? undefined : relayError.code,
          aborted ? undefined : relayError.retryAfterMs,
          aborted ? undefined : relayError.status,
        );
        throw relayError;
      }
      return;
    } finally {
      controllers.delete(abortController);
    }
  }

  writeJson(response, 404, {
    error: { code: "INVALID_REQUEST", message: "Route not implemented" },
  });
}

async function* exposePublicModel(events: AsyncIterable<CanonicalEvent>, model: string) {
  for await (const event of events) {
    yield event.type === "message_start" ? { ...event, model } : event;
  }
}

async function* observeUsage(
  events: AsyncIterable<CanonicalEvent>,
  record: (input?: number, output?: number, cached?: number, credit?: number) => void,
  timing: (event: CanonicalEvent) => void,
) {
  for await (const event of events) {
    if (event.type === "usage") record(event.inputTokens, event.outputTokens, event.cachedInputTokens, event.credit);
    timing(event);
    yield event;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new RelayError({ code: "INVALID_REQUEST", message: "Request body exceeds 64 MiB", status: 413 });
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RelayError({ code: "INVALID_REQUEST", message: "Request body must be valid JSON", status: 400 });
  }
}

function sendError(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.end();
    return;
  }
  const relayError = normalizeError(error);
  if (relayError.retryAfterMs !== undefined) response.setHeader("retry-after", String(Math.ceil(relayError.retryAfterMs / 1000)));
  writeJson(response, relayError.status, { error: errorBody(relayError) });
}

function normalizeError(error: unknown): RelayError {
  if (error instanceof RelayError) return error;
  return new RelayError({ code: "INTERNAL_ERROR", message: "Relay internal error", status: 500, cause: error });
}

function requestError(error: unknown, signal: AbortSignal): RelayError {
  if (signal.reason instanceof RelayError) return signal.reason;
  if (signal.aborted) return new RelayError({ code: "UPSTREAM_UNAVAILABLE", message: "Chat request cancelled", status: 499 });
  return normalizeError(error);
}

function errorBody(error: RelayError): Record<string, unknown> {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  };
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function normalizePathname(rawUrl: string | undefined): string {
  const pathname = new URL(rawUrl ?? "/", "http://127.0.0.1").pathname;
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function isAllowedLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return true;
  return LOOPBACK_HOST_PATTERN.test(host.trim());
}
