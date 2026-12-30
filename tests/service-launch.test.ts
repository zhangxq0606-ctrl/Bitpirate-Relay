import assert from "node:assert/strict";
import test from "node:test";
import { inspectGlobalRelayConfig } from "../src/cli/service-launch.js";

test("inspectGlobalRelayConfig checks alignment for custom provider IDs and JSONC comments", () => {
  const aligned = inspectGlobalRelayConfig(`{
  // OpenCode global config
  "model": "bitpirate-relay/workbuddy-cn/kimi-k3.2-flash",
  "provider": {
    "bitpirate-relay": {
      "options": { "baseURL": "http://127.0.0.1:17878/v1", "apiKey": "k1234567890123456" },
      "models": { "workbuddy-cn/kimi-k3.2-flash": {} }
    }
  }
}`, 17878, "k1234567890123456", "bitpirate-relay");
  assert.equal(aligned.validJson, true);
  assert.equal(aligned.portMatches, true);
  assert.equal(aligned.apiKeyMatches, true);
  assert.equal(aligned.modelCount, 1);

  const stale = inspectGlobalRelayConfig(JSON.stringify({
    providers: {
      "bitpirate-relay": {
        settings: { baseURL: "http://127.0.0.1:19999/v1", apiKey: "wrong" },
        models: {},
      },
    },
  }), 17878, "k1234567890123456", "bitpirate-relay");
  assert.equal(stale.portMatches, false);
  assert.equal(stale.apiKeyMatches, false);
  assert.equal(inspectGlobalRelayConfig("", 17878, "x").validJson, false);
});
