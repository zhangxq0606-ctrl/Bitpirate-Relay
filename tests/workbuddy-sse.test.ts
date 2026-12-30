import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseWorkBuddySse } from "../src/adapters/workbuddy/sse.js";
import type { CanonicalEvent } from "../src/core/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = existsSync(join(here, "fixtures/workbuddy"))
  ? join(here, "fixtures/workbuddy")
  : resolve(here, "../../tests/fixtures/workbuddy");

async function readFixture(name: string): Promise<string> {
  return await readFile(join(fixtureDir, name), "utf8");
}

async function collect(chunks: Array<string | Uint8Array>): Promise<CanonicalEvent[]> {
  const events: CanonicalEvent[] = [];
  for await (const event of parseWorkBuddySse((async function* () { for (const c of chunks) yield c; })())) {
    events.push(event);
  }
  return events;
}

test("parseWorkBuddySse handles reasoning, text, usage, and tool calls", async () => {
  const textEvents = await collect([await readFixture("text-reasoning.sse")]);
  assert.ok(textEvents.some(e => e.type === "reasoning_delta" && e.text === "step 1"));
  assert.ok(textEvents.some(e => e.type === "text_delta" && e.text === "Hello"));
  assert.ok(textEvents.some(e => e.type === "message_end" && e.finishReason === "stop"));

  const toolEvents = await collect([await readFixture("tool-calls.sse")]);
  assert.equal(toolEvents.filter(e => e.type === "tool_call_start").length, 2);
  assert.ok(toolEvents.some(e => e.type === "message_end" && e.finishReason === "tool_calls"));
});

test("parseWorkBuddySse prioritizes prompt_cache_hit_tokens over top-level cached_tokens", async () => {
  const frame = 'data: {"id":"1","model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":2,"cached_tokens":0,"prompt_cache_hit_tokens":96}}\n\ndata: [DONE]\n\n';
  const events = await collect([frame]);
  const usage = events.find(e => e.type === "usage");
  assert.deepEqual(usage, { type: "usage", inputTokens: 100, outputTokens: 2, cachedInputTokens: 96 });
});

test("parseWorkBuddySse maps error envelopes and rejects abrupt streams / bad UTF-8", async () => {
  const authError = await readFixture("auth-error.sse");
  const quotaError = await readFixture("quota-error.sse");
  const rateLimit = await readFixture("rate-limit.sse");
  const abrupt = await readFixture("abrupt.sse");
  await assert.rejects(() => collect([authError]), { code: "UPSTREAM_AUTH_FAILED" });
  await assert.rejects(() => collect([quotaError]), { code: "QUOTA_EXHAUSTED" });
  await assert.rejects(() => collect([rateLimit]), { code: "RATE_LIMITED" });
  await assert.rejects(() => collect([abrupt]), { code: "PROTOCOL_INCOMPATIBLE" });
  await assert.rejects(() => collect([new Uint8Array([0xff, 0xfe])]), { code: "PROTOCOL_INCOMPATIBLE" });
});
