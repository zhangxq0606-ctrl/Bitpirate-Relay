import assert from "node:assert/strict";
import test from "node:test";
import { daemonSpawnEnv, inspectGlobalRelayConfig, isDaemonPidVerified } from "../src/cli/service-launch.js";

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

test("isDaemonPidVerified accepts only matching /v1/status PID responses", async () => {
  const okFetch: typeof fetch = async () => new Response(JSON.stringify({ status: "ok", pid: 4321 }), { status: 200 });
  const wrongPidFetch: typeof fetch = async () => new Response(JSON.stringify({ status: "ok", pid: 9999 }), { status: 200 });
  const unauthorizedFetch: typeof fetch = async () => new Response("nope", { status: 401 });
  const failingFetch: typeof fetch = async () => { throw new Error("ECONNREFUSED"); };

  assert.equal(await isDaemonPidVerified(17878, 4321, "local-key", okFetch), true);
  assert.equal(await isDaemonPidVerified(17878, 4321, "local-key", wrongPidFetch), false);
  assert.equal(await isDaemonPidVerified(17878, 4321, "local-key", unauthorizedFetch), false);
  assert.equal(await isDaemonPidVerified(17878, 4321, "local-key", failingFetch), false);
});

test("daemonSpawnEnv merges loopback and domestic NO_PROXY hosts without mutating caller env", () => {
  const callerEnv: NodeJS.ProcessEnv = { HTTPS_PROXY: "http://127.0.0.1:7897", NO_PROXY: "localhost,.corp.example" };
  const childEnv = daemonSpawnEnv(callerEnv);
  assert.equal(callerEnv.NO_PROXY, "localhost,.corp.example");
  assert.equal(childEnv.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(childEnv.NO_PROXY, "localhost,.corp.example,127.0.0.1,::1,copilot.tencent.com,www.codebuddy.cn");
});
