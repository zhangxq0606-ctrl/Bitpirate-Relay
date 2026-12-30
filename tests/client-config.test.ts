import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MODEL_CATALOG } from "../src/adapters/workbuddy/catalog.js";
import {
  mergePiModelsConfig,
  removeProviderFromOpenCodeConfig,
  removeProviderFromPiModelsConfig,
} from "../src/cli/client-config.js";
import { buildRouteDescriptors } from "../src/cli/opencode-launch.js";

test("mergePiModelsConfig and removeProviderFromPiModelsConfig preserve unrelated providers", () => {
  const descriptors = buildRouteDescriptors([
    { id: "workbuddy-cn", site: "cn", label: "China", models: ["kimi-k3.2-flash"] },
  ], DEFAULT_MODEL_CATALOG);

  const existing = `{
  // existing comment
  "providers": {
    "other": { "baseUrl": "https://api.example.com/v1", "models": [{ "id": "m1" }] }
  }
}`;
  const mergedText = mergePiModelsConfig(existing, {
    baseUrl: "http://127.0.0.1:17878/v1",
    providerId: "bitpirate-relay",
    descriptors,
    contextBudget: 262144,
    outputBudget: 65536,
    apiKey: "loopback-key-123456",
  });
  const merged = JSON.parse(mergedText) as { providers: Record<string, { apiKey: string; models: Array<{ id: string }> }> };
  assert.ok(merged.providers.other);
  assert.equal(merged.providers["bitpirate-relay"]?.apiKey, "loopback-key-123456");
  assert.equal(merged.providers["bitpirate-relay"]?.models[0]?.id, "workbuddy-cn/kimi-k3.2-flash");

  const removed = removeProviderFromPiModelsConfig(mergedText, "bitpirate-relay");
  assert.equal(removed.changed, true);
  const after = JSON.parse(removed.content) as { providers: Record<string, unknown> };
  assert.ok(after.providers.other);
  assert.equal(after.providers["bitpirate-relay"], undefined);
  assert.equal(removeProviderFromPiModelsConfig(removed.content, "bitpirate-relay").changed, false);
});

test("removeProviderFromOpenCodeConfig removes only target provider and clears dangling default model", () => {
  const raw = JSON.stringify({
    model: "bitpirate-relay/workbuddy-cn/kimi-k3.2-flash",
    provider: {
      "bitpirate-relay": { options: { baseURL: "http://127.0.0.1:17878/v1" } },
      keepme: { options: { baseURL: "https://keep.example/v1" } },
    },
  });
  const removed = removeProviderFromOpenCodeConfig(raw, "bitpirate-relay");
  assert.equal(removed.changed, true);
  const parsed = JSON.parse(removed.content) as { model?: string; provider: Record<string, unknown> };
  assert.equal(parsed.model, undefined);
  assert.equal(parsed.provider["bitpirate-relay"], undefined);
  assert.ok(parsed.provider.keepme);

  const otherModel = JSON.stringify({
    model: "keepme/m1",
    provider: { "bitpirate-relay": {}, keepme: {} },
  });
  const kept = JSON.parse(removeProviderFromOpenCodeConfig(otherModel, "bitpirate-relay").content) as { model?: string };
  assert.equal(kept.model, "keepme/m1");
});
