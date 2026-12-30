import assert from "node:assert/strict";
import test from "node:test";
import { summarizeLedger } from "../src/cli/usage-summary.js";

test("summarizeLedger aggregates tokens, cache hit ratio, credits without float noise, and ignores malformed lines", () => {
  const summary = summarizeLedger([
    JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", model: "workbuddy-cn/kimi-k3.2-flash", source: "workbuddy-cn", inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100, credit: 0.1 }),
    "not json",
    JSON.stringify({ timestamp: "2026-12-02T11:00:00Z", model: "workbuddy-cn/kimi-k3.2-flash", source: "workbuddy-cn", inputTokens: 1000, cachedInputTokens: 900, outputTokens: 200, credit: 0.2 }),
    JSON.stringify({ timestamp: "2026-12-02T12:00:00Z", model: "workbuddy-intl/deepseek-v4.1-flash", source: "workbuddy-intl", inputTokens: 500, cachedInputTokens: 0, outputTokens: 50, credit: 0.05 }),
  ]);
  assert.equal(summary.requests, 3);
  assert.equal(summary.inputTokens, 2500);
  assert.equal(summary.cachedInputTokens, 1700);
  assert.equal(summary.outputTokens, 350);
  assert.equal(summary.credit, 0.35);
  assert.equal(summary.cacheHitRatio, 0.68);
  assert.equal(summary.bySource["workbuddy-cn"]?.requests, 2);
  assert.equal(summary.byDay["2026-12-02"]?.requests, 2);
});
