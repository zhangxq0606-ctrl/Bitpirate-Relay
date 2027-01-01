import assert from "node:assert/strict";
import test from "node:test";
import {
  prefixDigests,
  prefixFingerprint,
  rawPrefixFingerprint,
  rawToolFingerprint,
  writeChatRequestLog,
} from "../src/observability/logger.js";
import type { CanonicalMessage, CanonicalToolDefinition } from "../src/core/types.js";

test("prefix normalization keeps fingerprint invariant across tool reordering and empty assistant content", () => {
  const toolA: CanonicalToolDefinition = { name: "alpha", parameters: { type: "object" } };
  const toolB: CanonicalToolDefinition = { name: "beta", parameters: { type: "object" } };
  const msgEmpty: CanonicalMessage[] = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "alpha", arguments: "{}" }] },
  ];
  const msgNull: CanonicalMessage[] = [
    { role: "user", content: "hi" },
    { role: "assistant", content: null, toolCalls: [{ id: "c1", name: "alpha", arguments: "{}" }] },
  ];

  assert.equal(prefixFingerprint(msgEmpty, [toolB, toolA], "sys"), prefixFingerprint(msgNull, [toolA, toolB], "sys"));
  assert.notEqual(rawPrefixFingerprint(msgEmpty, [toolB, toolA], "sys"), rawPrefixFingerprint(msgEmpty, [toolA, toolB], "sys"));
  assert.equal(rawPrefixFingerprint(msgEmpty, [toolA, toolB], "sys"), prefixFingerprint(msgEmpty, [toolA, toolB], "sys"));
  assert.notEqual(rawToolFingerprint([toolB, toolA]), rawToolFingerprint([toolA, toolB]));

  for (const tools of [undefined, [], [toolA, toolB], [toolB, toolA]] as const) {
    const combined = prefixDigests(msgEmpty, tools, "sys");
    assert.equal(combined.prefixFingerprint, prefixFingerprint(msgEmpty, tools, "sys"));
    assert.equal(combined.rawPrefixFingerprint, rawPrefixFingerprint(msgEmpty, tools, "sys"));
    assert.equal(combined.rawToolFingerprint, rawToolFingerprint(tools));
  }
});

test("writeChatRequestLog emits only allowlisted structured metadata", () => {
  const lines: string[] = [];
  writeChatRequestLog({
    requestId: "req-1",
    model: "workbuddy-cn/kimi-k3.2-flash",
    source: "workbuddy-cn",
    stream: true,
    durationMs: 120,
    firstEventMs: 30.4,
    firstTextMs: 55.8,
    status: "ok",
    inputTokens: 1000,
    outputTokens: 50,
    cachedInputTokens: 900,
    cacheHitRatio: 0.9,
    credit: 0.02,
    prefixFingerprint: "abc123",
    reasoningEffort: "low",
    finishReason: "stop",
  }, line => lines.push(line));
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(parsed.event, "chat.completion");
  assert.equal(parsed.firstEventMs, 30);
  assert.equal(parsed.firstTextMs, 56);
  assert.equal(parsed.cacheHitRatio, 0.9);
  assert.equal(parsed.reasoningEffort, "low");
  assert.equal(parsed.finishReason, "stop");
  assert.equal(parsed.messages, undefined);
});
