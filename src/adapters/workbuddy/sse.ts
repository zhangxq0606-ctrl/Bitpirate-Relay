import { RelayError } from "../../core/errors.js";
import type { CanonicalEvent, CanonicalFinishReason } from "../../core/types.js";

type ByteChunk = string | Uint8Array;
type UnknownRecord = Record<string, unknown>;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export async function* parseWorkBuddySse(source: AsyncIterable<ByteChunk>): AsyncGenerator<CanonicalEvent> {
  let started = false;
  let validFrames = 0;
  let finished = false;
  const openTools = new Set<number>();

  for await (const payload of readSseData(source)) {
    if (payload === "[DONE]") break;

    const frame = parseFrame(payload);
    if (isErrorEnvelope(frame)) throw mapEnvelopeError(frame);
    if (frame.choices !== undefined && !Array.isArray(frame.choices)) protocolError("WorkBuddy SSE choices are invalid");
    if (!Array.isArray(frame.choices) && !asRecord(frame.usage)) protocolError("WorkBuddy SSE frame has no choices or usage");
    validFrames += 1;

    if (!started) {
      started = true;
      yield {
        type: "message_start",
        id: stringValue(frame.id) ?? "chatcmpl_relay",
        model: stringValue(frame.model) ?? "unknown",
      };
    }

    const usage = asRecord(frame.usage);
    if (usage) {
      const usageEvent: Extract<CanonicalEvent, { type: "usage" }> = { type: "usage" };
      const inputTokens = numberValue(usage.prompt_tokens);
      const outputTokens = numberValue(usage.completion_tokens);
      if (inputTokens !== undefined) usageEvent.inputTokens = inputTokens;
      if (outputTokens !== undefined) usageEvent.outputTokens = outputTokens;
      const cachedInputTokens = cachedTokens(usage);
      if (cachedInputTokens !== undefined) usageEvent.cachedInputTokens = cachedInputTokens;
      const credit = numberValue(usage.credit);
      if (credit !== undefined) usageEvent.credit = credit;
      yield usageEvent;
    }

    const choices = Array.isArray(frame.choices) ? frame.choices : [];
    const choice = asRecord(choices[0]);
    if (!choice) {
      if (choices.length) protocolError("WorkBuddy SSE choice is invalid");
      continue;
    }
    const delta = asRecord(choice.delta) ?? asRecord(choice.message) ?? {};
    for (const key of ["content", "reasoning_content"]) {
      if (delta[key] !== undefined && delta[key] !== null && typeof delta[key] !== "string") protocolError("WorkBuddy returned a non-text chat delta");
    }
    if (delta.tool_calls !== undefined && delta.tool_calls !== null && !Array.isArray(delta.tool_calls)) protocolError("WorkBuddy tool deltas are invalid");
    if (finished && (Object.keys(delta).length || choice.finish_reason)) protocolError("WorkBuddy sent content after its finish reason");

    const reasoning = stringValue(delta.reasoning_content);
    if (reasoning) yield { type: "reasoning_delta", text: reasoning };
    const content = stringValue(delta.content);
    if (content) yield { type: "text_delta", text: content };

    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls) {
        const call = asRecord(rawCall);
        if (!call) protocolError("WorkBuddy tool call is invalid");
        if (call.index !== undefined && (!Number.isInteger(call.index) || (call.index as number) < 0)) protocolError("WorkBuddy tool index is invalid");
        const index = Number.isInteger(call.index) ? (call.index as number) : 0;
        if (!openTools.has(index)) {
          openTools.add(index);
          yield { type: "tool_call_start", index, id: stringValue(call.id) ?? `call_${index}` };
        }
        const fn = asRecord(call.function) ?? {};
        const nameDelta = stringValue(fn.name);
        const argumentsDelta = stringValue(fn.arguments);
        if (nameDelta || argumentsDelta) {
          yield {
            type: "tool_call_delta",
            index,
            ...(nameDelta ? { nameDelta } : {}),
            ...(argumentsDelta ? { argumentsDelta } : {}),
          };
        }
      }
    }

    const rawFinishReason = stringValue(choice.finish_reason);
    if (rawFinishReason) {
      for (const index of [...openTools].sort((left, right) => left - right)) {
        yield { type: "tool_call_end", index };
      }
      yield { type: "message_end", finishReason: normalizeFinishReason(rawFinishReason) };
      finished = true;
    }
  }

  if (validFrames === 0) protocolError("WorkBuddy returned an empty or unreadable SSE stream");
  if (!finished) protocolError("WorkBuddy SSE stream ended before a finish reason was received");
}

async function* readSseData(source: AsyncIterable<ByteChunk>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let dataLines: string[] = [];
  let dataBytes = 0;

  const flush = (): string | undefined => {
    if (dataLines.length === 0) return undefined;
    const payload = dataLines.join("\n");
    dataLines = [];
    dataBytes = 0;
    return payload;
  };

  for await (const chunk of source) {
    try { buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }); }
    catch { protocolError("WorkBuddy SSE stream contains invalid UTF-8"); }
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const rawLine = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") {
        const payload = flush();
        if (payload !== undefined) yield payload;
      } else if (line.startsWith("data:")) {
        dataBytes += Buffer.byteLength(line, "utf8");
        if (dataBytes > MAX_FRAME_BYTES) protocolError("WorkBuddy SSE frame exceeds 8 MiB");
        dataLines.push(line.slice(5).trimStart());
      }
      newline = buffer.indexOf("\n");
    }
    if (dataBytes + Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) protocolError("WorkBuddy SSE frame exceeds 8 MiB");
  }

  try { buffer += decoder.decode(); }
  catch { protocolError("WorkBuddy SSE stream ended with incomplete UTF-8"); }
  if (dataBytes + Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) protocolError("WorkBuddy SSE frame exceeds 8 MiB");
  if (buffer.length > 0) {
    const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  const payload = flush();
  if (payload !== undefined) yield payload;
}

function parseFrame(payload: string): UnknownRecord {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    protocolError("WorkBuddy SSE frame contains invalid JSON");
  }
  const frame = asRecord(value);
  if (!frame) protocolError("WorkBuddy SSE frame is not an object");
  return frame;
}

function isErrorEnvelope(frame: UnknownRecord): boolean {
  return !Array.isArray(frame.choices) && (frame.code !== undefined || frame.error !== undefined);
}

function mapEnvelopeError(frame: UnknownRecord): RelayError {
  const status = numberValue(frame.code) ?? numberValue(frame.status) ?? 502;
  const message = "WorkBuddy returned an upstream error";
  if (status === 401 || status === 403) {
    return new RelayError({ code: "UPSTREAM_AUTH_FAILED", message, status });
  }
  if (status === 402) return new RelayError({ code: "QUOTA_EXHAUSTED", message, status });
  if (status === 429) return new RelayError({ code: "RATE_LIMITED", message, status, retryable: true });
  return new RelayError({ code: "UPSTREAM_UNAVAILABLE", message, status: 502, retryable: true });
}

function normalizeFinishReason(reason: string): CanonicalFinishReason {
  if (reason === "tool_calls" || reason === "length" || reason === "content_filter" || reason === "stop") {
    return reason;
  }
  protocolError("WorkBuddy returned an unsupported finish reason");
}

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Order matters: the top-level `cached_tokens` field can stay 0 even on a cache hit.
 */
function cachedTokens(usage: UnknownRecord): number | undefined {
  const details = asRecord(usage.prompt_tokens_details);
  return nonNegativeInteger(usage.prompt_cache_hit_tokens)
    ?? nonNegativeInteger(details?.cached_tokens)
    ?? nonNegativeInteger(usage.cached_tokens);
}

function nonNegativeInteger(value: unknown): number | undefined {
  const number = numberValue(value);
  return number !== undefined && Number.isInteger(number) && number >= 0 ? number : undefined;
}

function protocolError(message: string): never {
  throw new RelayError({ code: "PROTOCOL_INCOMPATIBLE", message, status: 502 });
}
