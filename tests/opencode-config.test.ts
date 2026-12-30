import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  describeOpenCodeConfig,
  describeShadowedRelayTransport,
  extractOpenCodePreferences,
  filterOpenCodeModels,
} from "../src/cli/opencode-config.js";

test("extractOpenCodePreferences and filterOpenCodeModels support custom provider IDs and V2 shapes", () => {
  const prefs = extractOpenCodePreferences({
    model: { providerID: "bitpirate-relay", model: "workbuddy-cn/kimi-k3.2-flash" },
    providers: {
      "bitpirate-relay": {
        blacklist: ["workbuddy-cn/glm-5.3-flash"],
        models: {
          "workbuddy-cn/minimax-m4": {
            disabled: true,
            variants: [{ id: "high", settings: { reasoningEffort: "high" } }],
          },
        },
      },
    },
  }, "bitpirate-relay");
  assert.equal(prefs.model, "bitpirate-relay/workbuddy-cn/kimi-k3.2-flash");
  const filtered = filterOpenCodeModels(
    ["workbuddy-cn/kimi-k3.2-flash", "workbuddy-cn/glm-5.3-flash", "workbuddy-cn/minimax-m4"],
    prefs,
    {},
    "bitpirate-relay",
  );
  assert.deepEqual(filtered, ["workbuddy-cn/kimi-k3.2-flash"]);

  const summary = describeOpenCodeConfig(JSON.stringify({
    model: "bitpirate-relay/workbuddy-cn/kimi-k3.2-flash",
    compaction: { auto: true },
    provider: {
      "bitpirate-relay": {
        options: { baseURL: "http://127.0.0.1:17878/v1", apiKey: "secret" },
        models: { "workbuddy-cn/kimi-k3.2-flash": { limit: { context: 262144, output: 65536 } } },
      },
    },
  }), "bitpirate-relay");
  assert.equal(summary.contextTokens, 262144);
  assert.equal(summary.outputTokens, 65536);
  assert.ok(!JSON.stringify(summary).includes("secret"));
});

test("describeShadowedRelayTransport warns on pinned project baseURL/apiKey and ignores commented lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-shadow-"));
  try {
    await writeFile(join(dir, "opencode.jsonc"), `{
  // "provider": { "bitpirate-relay": { "options": { "baseURL": "http://127.0.0.1:9999/v1" } } }
  "model": "x"
}`);
    assert.equal(describeShadowedRelayTransport(dir, "bitpirate-relay"), undefined);

    await writeFile(join(dir, "opencode.jsonc"), JSON.stringify({
      provider: { "bitpirate-relay": { options: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "x" } } },
    }));
    const warning = describeShadowedRelayTransport(dir, "bitpirate-relay");
    assert.match(warning ?? "", /pins the transport for provider "bitpirate-relay"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
