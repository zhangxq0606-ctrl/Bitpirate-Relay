import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CHAT_TIMEOUTS, withChatBudget, withStreamRetry } from "../src/api/chat-lifecycle.js";
import { RelayError } from "../src/core/errors.js";
import type { CanonicalEvent } from "../src/core/types.js";

test("withStreamRetry replays pre-content transient failures once and deduplicates message_start", async () => {
  let attempts = 0;
  let retries = 0;
  const events: CanonicalEvent[] = [];
  const stream = withStreamRetry(async function* () {
    attempts += 1;
    yield { type: "message_start", id: `id-${attempts}`, model: "m" };
    if (attempts === 1) {
      yield { type: "reasoning_delta", text: "thinking" };
      throw new RelayError({ code: "UPSTREAM_UNAVAILABLE", message: "dropped", status: 502, retryable: true });
    }
    yield { type: "text_delta", text: "final" };
    yield { type: "message_end", finishReason: "stop" };
  }, new AbortController().signal, () => { retries += 1; }, [0, 0]);

  for await (const e of stream) events.push(e);
  assert.equal(attempts, 2);
  assert.equal(retries, 1);
  assert.equal(events.filter(e => e.type === "message_start").length, 1);
  assert.ok(events.some(e => e.type === "text_delta" && e.text === "final"));
});

test("withStreamRetry never replays after text output or on RATE_LIMITED", async () => {
  let attempts = 0;
  await assert.rejects(async () => {
    for await (const _ of withStreamRetry(async function* () {
      attempts += 1;
      yield { type: "text_delta", text: "partial" };
      throw new RelayError({ code: "UPSTREAM_UNAVAILABLE", message: "dropped", status: 502, retryable: true });
    }, new AbortController().signal, undefined, [0])) { /* drain */ }
  }, { code: "UPSTREAM_UNAVAILABLE" });
  assert.equal(attempts, 1);

  attempts = 0;
  await assert.rejects(async () => {
    for await (const _ of withStreamRetry(async function* () {
      attempts += 1;
      throw new RelayError({ code: "RATE_LIMITED", message: "429", status: 429, retryable: true });
    }, new AbortController().signal, undefined, [0])) { /* drain */ }
  }, { code: "RATE_LIMITED" });
  assert.equal(attempts, 1);

  // Deterministic HTTP 4xx mapped to UPSTREAM_UNAVAILABLE (retryable: false) must fail immediately.
  attempts = 0;
  await assert.rejects(async () => {
    for await (const _ of withStreamRetry(async function* () {
      attempts += 1;
      throw new RelayError({ code: "UPSTREAM_UNAVAILABLE", message: "HTTP 400", status: 400, retryable: false });
    }, new AbortController().signal, undefined, [0, 0])) { /* drain */ }
  }, { code: "UPSTREAM_UNAVAILABLE", status: 400 });
  assert.equal(attempts, 1);

  // Pre-content PROTOCOL_INCOMPATIBLE still replays.
  attempts = 0;
  const recovered: CanonicalEvent[] = [];
  for await (const e of withStreamRetry(async function* () {
    attempts += 1;
    if (attempts === 1) throw new RelayError({ code: "PROTOCOL_INCOMPATIBLE", message: "malformed", status: 502 });
    yield { type: "message_start", id: "ok", model: "m" };
    yield { type: "text_delta", text: "ok" };
    yield { type: "message_end", finishReason: "stop" };
  }, new AbortController().signal, undefined, [0])) {
    recovered.push(e);
  }
  assert.equal(attempts, 2);
  assert.ok(recovered.some(e => e.type === "text_delta" && e.text === "ok"));
});

test("withChatBudget enforces first-event timeout and uses 30s default", async () => {
  assert.equal(DEFAULT_CHAT_TIMEOUTS.firstEventMs, 30_000);
  const controller = new AbortController();
  await assert.rejects(async () => {
    const never = (async function* () {
      await new Promise(() => {});
      yield { type: "text_delta" as const, text: "never" };
    })();
    for await (const _ of withChatBudget(never, controller, { firstEventMs: 30, idleMs: 200, totalMs: 500 })) { /* drain */ }
  }, { code: "UPSTREAM_UNAVAILABLE", status: 504 });
});
