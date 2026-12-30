import { randomUUID } from "node:crypto";
import type { ChatBackend } from "../../core/backend.js";
import { RelayError } from "../../core/errors.js";
import type { CanonicalEvent, CanonicalRequest } from "../../core/types.js";
import type { WorkBuddyCredentialProvider, WorkBuddyOAuthSite } from "./auth.js";
import { oauthChatHeaders } from "./auth.js";
import { toWorkBuddyRequest } from "./request.js";
import { parseWorkBuddySse } from "./sse.js";

export interface WorkBuddyClientOptions {
  apiKey?: string;
  credentialProvider?: WorkBuddyCredentialProvider;
  oauthSite?: WorkBuddyOAuthSite;
  baseUrl: string;
  fetch?: typeof fetch;
}

export class WorkBuddyClient implements ChatBackend {
  readonly #apiKey: string;
  readonly #credentialProvider: WorkBuddyCredentialProvider | undefined;
  readonly #oauthSite: WorkBuddyOAuthSite | undefined;
  readonly #endpoint: string;
  readonly #fetch: typeof fetch;

  constructor(options: WorkBuddyClientOptions) {
    if (!options.apiKey && !options.credentialProvider) {
      throw new RelayError({ code: "INVALID_REQUEST", message: "WorkBuddy authentication is not configured", status: 500 });
    }
    this.#apiKey = options.apiKey ?? "";
    this.#credentialProvider = options.credentialProvider;
    this.#oauthSite = options.oauthSite;
    this.#endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.#fetch = options.fetch ?? fetch;
  }

  async *stream(request: CanonicalRequest, signal: AbortSignal): AsyncGenerator<CanonicalEvent> {
    let refreshWaitMs = 0;
    let headers: Record<string, string>;
    if (this.#credentialProvider) {
      try {
        headers = oauthChatHeaders(
          await this.#credentialProvider.getCredential(signal, duration => { refreshWaitMs = duration; }),
          this.#oauthSite,
        );
        if (this.#oauthSite?.id === "workbuddy-intl") {
          // Each request carries complete history as a standalone conversation.
          headers["x-conversation-id"] = randomUUID();
          headers["x-conversation-request-id"] = randomUUID();
          headers["x-conversation-message-id"] = randomUUID();
        }
      } catch (error) {
        if (refreshWaitMs > 0) yield { type: "auth_timing", refreshWaitMs };
        throw error;
      }
    } else {
      headers = {
        accept: "text/event-stream",
        authorization: `Bearer ${this.#apiKey}`,
        "content-type": "application/json",
        "x-api-key": this.#apiKey,
      };
    }
    if (refreshWaitMs > 0) yield { type: "auth_timing", refreshWaitMs };
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(toWorkBuddyRequest(request)),
        signal,
      });
    } catch (error) {
      throw new RelayError({
        code: "UPSTREAM_UNAVAILABLE",
        message: signal.aborted ? "WorkBuddy request was aborted" : "WorkBuddy network request failed",
        status: 502,
        retryable: !signal.aborted,
        cause: error,
      });
    }

    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw mapHttpError(response.status, response.headers.get("retry-after"), detail);
    }
    if (!response.body) {
      throw new RelayError({
        code: "PROTOCOL_INCOMPATIBLE",
        message: "WorkBuddy returned a response without an SSE body",
        status: 502,
      });
    }

    try {
      yield* parseWorkBuddySse(response.body);
    } catch (error) {
      if (error instanceof RelayError) throw error;
      throw new RelayError({
        code: "UPSTREAM_UNAVAILABLE",
        message: signal.aborted ? "WorkBuddy stream was aborted" : "WorkBuddy stream was interrupted",
        status: 502,
        retryable: !signal.aborted,
        cause: error,
      });
    }
  }
}

function mapHttpError(status: number, retryAfter: string | null, detail?: UpstreamErrorDetail): RelayError {
  const seconds = retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter.trim()) ? Number(retryAfter) : undefined;
  const parsed = seconds === undefined
    ? (retryAfter && /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter.trim()) ? Date.parse(retryAfter) - Date.now() : undefined)
    : seconds * 1000;
  const retryAfterMs = parsed !== undefined && Number.isFinite(parsed) ? Math.max(0, parsed) : undefined;
  const suffix = formatErrorDetail(detail);
  if (status === 401 || status === 403) {
    return new RelayError({
      code: "UPSTREAM_AUTH_FAILED",
      message: `WorkBuddy rejected the configured credentials${suffix}`,
      status,
    });
  }
  if (status === 402) {
    return new RelayError({ code: "QUOTA_EXHAUSTED", message: `WorkBuddy quota is exhausted${suffix}`, status });
  }
  if (status === 429) {
    const message = retryAfterMs === undefined
      ? `WorkBuddy rate limit was reached; the upstream did not provide a wait time${suffix}`
      : `WorkBuddy rate limit was reached; retry in about ${Math.ceil(retryAfterMs / 1000)} second(s) if the upstream recovers${suffix}`;
    return new RelayError({
      code: "RATE_LIMITED",
      message,
      status,
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  return new RelayError({
    code: "UPSTREAM_UNAVAILABLE",
    message: `WorkBuddy request failed with HTTP ${status}${suffix}`,
    status: status >= 500 ? 502 : status,
    retryable: status >= 500,
  });
}

interface UpstreamErrorDetail {
  code?: number | string;
  message?: string;
}

const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_ERROR_DETAIL_CHARS = 200;

async function readErrorDetail(response: Response): Promise<UpstreamErrorDetail | undefined> {
  if (!response.body) return undefined;
  let text: string;
  try {
    text = await readLimitedText(response.body, MAX_ERROR_BODY_BYTES);
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const code = typeof record.code === "number" && Number.isFinite(record.code)
    ? record.code
    : typeof record.code === "string" && /^[\w.-]{1,32}$/.test(record.code) ? record.code : undefined;
  const rawMessage = typeof record.msg === "string" ? record.msg : typeof record.message === "string" ? record.message : undefined;
  const message = rawMessage === undefined ? undefined : sanitizeErrorDetail(rawMessage);
  if (code === undefined && message === undefined) return undefined;
  return {
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

async function readLimitedText(body: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= merged.length) break;
    const slice = chunk.subarray(0, Math.min(chunk.byteLength, merged.length - offset));
    merged.set(slice, offset);
    offset += slice.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function sanitizeErrorDetail(value: string): string | undefined {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  const redacted = collapsed.replace(/[A-Za-z0-9+/=_-]{40,}/g, "[REDACTED]");
  return redacted.length > MAX_ERROR_DETAIL_CHARS ? `${redacted.slice(0, MAX_ERROR_DETAIL_CHARS)}…` : redacted;
}

function formatErrorDetail(detail: UpstreamErrorDetail | undefined): string {
  if (!detail) return "";
  const code = detail.code === undefined ? undefined : String(detail.code);
  if (code !== undefined && detail.message !== undefined) return ` (code ${code}: ${detail.message})`;
  if (code !== undefined) return ` (code ${code})`;
  if (detail.message !== undefined) return ` (${detail.message})`;
  return "";
}
