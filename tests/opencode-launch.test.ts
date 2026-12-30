import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MODEL_CATALOG } from "../src/adapters/workbuddy/catalog.js";
import {
  buildOpenCodeInlineConfig,
  buildRouteDescriptors,
  resolveDefaultRouteId,
  stripJsonc,
  withStandalone,
} from "../src/cli/opencode-launch.js";

test("buildOpenCodeInlineConfig sets provider ID, budgets, variants, and preserves non-relay models", () => {
  const descriptors = buildRouteDescriptors([
    { id: "workbuddy-cn", site: "cn", label: "China", models: ["kimi-k3.2-flash", "minimax-m4"] },
    { id: "workbuddy-intl", site: "intl", label: "International", models: ["deepseek-v4.1-flash"] },
  ], DEFAULT_MODEL_CATALOG);

  assert.equal(resolveDefaultRouteId(descriptors, {}, new Set(["workbuddy-intl"])), "workbuddy-intl/deepseek-v4.1-flash");

  const config = JSON.parse(buildOpenCodeInlineConfig({
    port: 17878,
    providerId: "bitpirate-relay",
    descriptors,
    preferredModel: "workbuddy-cn/kimi-k3.2-flash",
    apiKey: "local-key",
  })) as {
    model: string;
    compaction: { auto: boolean };
    provider: Record<string, { options: { baseURL: string; apiKey: string }; models: Record<string, { limit: { context: number; output: number }; variants?: Record<string, unknown> }> }>;
  };
  assert.equal(config.model, "bitpirate-relay/workbuddy-cn/kimi-k3.2-flash");
  assert.equal(config.compaction.auto, true);
  assert.equal(config.provider["bitpirate-relay"]?.options.baseURL, "http://127.0.0.1:17878/v1");
  assert.equal(config.provider["bitpirate-relay"]?.models["workbuddy-cn/kimi-k3.2-flash"]?.limit.output, 65536);
  assert.deepEqual(Object.keys(config.provider["bitpirate-relay"]?.models["workbuddy-intl/deepseek-v4.1-flash"]?.variants ?? {}), ["fast", "high", "max"]);
});

test("withStandalone places flag according to OpenCode V2 command rules and stripJsonc handles comments", () => {
  assert.deepEqual(withStandalone([]), ["--standalone"]);
  assert.deepEqual(withStandalone(["run", "hi"]), ["run", "--standalone", "hi"]);
  assert.deepEqual(withStandalone(["serve"]), ["serve"]);
  assert.deepEqual(withStandalone(["auth", "login"]), ["auth", "login"]);
  assert.deepEqual(JSON.parse(stripJsonc('{ // comment\n "a": "http://x", /* block */ }')), { a: "http://x" });
});
