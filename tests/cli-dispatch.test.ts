import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseAuthTarget } from "../src/cli/auth-cli.js";
import { mergeDomesticNoProxy, snapshotProxyEnv } from "../src/platform/proxy.js";

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

test("mergeDomesticNoProxy preserves caller proxy settings and adds loopback + China hosts", () => {
  const env: NodeJS.ProcessEnv = { HTTPS_PROXY: "http://proxy.example:8888", NO_PROXY: "internal.local" };
  mergeDomesticNoProxy(env);
  assert.equal(env.HTTPS_PROXY, "http://proxy.example:8888");
  assert.equal(env.NO_PROXY, "internal.local,localhost,127.0.0.1,::1,copilot.tencent.com,www.codebuddy.cn");
  const snap = snapshotProxyEnv(env);
  assert.equal(snap.HTTPS_PROXY, "http://proxy.example:8888");
  assert.equal(snap.NO_PROXY, env.NO_PROXY);
});

test("parseAuthTarget parses site and named account options", () => {
  assert.deepEqual(parseAuthTarget([]), { site: "cn", slotId: "workbuddy-cn", label: "China" });
  assert.deepEqual(parseAuthTarget(["intl", "--account", "team"]), {
    site: "intl",
    accountName: "team",
    slotId: "workbuddy-intl-team",
    label: "International (team)",
  });
  assert.throws(() => parseAuthTarget(["unknown"]), /Unsupported site/);
});

test("bin/bpr.js runs offline commands under isolated BPR_HOME without modifying global config", async () => {
  const home = await mkdtemp(join(tmpdir(), "bpr-cli-"));
  try {
    const bpr = join(repoRoot, "bin", "bpr.js");
    const env = { ...process.env, BPR_HOME: home, BPR_SKIP_BUILD: "1" };
    const version = await exec(process.execPath, [bpr, "--version"], { env });
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
    const models = await exec(process.execPath, [bpr, "models"], { env });
    assert.match(models.stdout, /bitpirate-relay\/workbuddy-cn\/kimi-k3\.2-flash/);
    assert.match(models.stdout, /bitpirate-relay\/workbuddy-intl\/deepseek-v4\.1-flash/);

    const rawModels = await exec(process.execPath, [bpr, "models", "--raw"], { env });
    assert.match(rawModels.stdout, /^workbuddy-cn\/kimi-k3\.2-flash$/m);
    assert.ok(!rawModels.stdout.includes("bitpirate-relay/"));

    const piOut = await exec(process.execPath, [bpr, "serve", "print-config", "pi"], { env });
    const piConfig = JSON.parse(piOut.stdout) as {
      $schema: string;
      providers: Record<string, { api: string; apiKey: string; authHeader: boolean; baseUrl: string; models: Array<{ id: string; reasoning: boolean; input: string[]; compat: { maxTokensField: string; supportsStore: boolean; supportsReasoningEffort: boolean } }> }>;
    };
    const piProvider = piConfig.providers["bitpirate-relay"];
    assert.equal(piConfig.$schema, "https://pi.dev/schemas/models.schema.json");
    assert.equal(piProvider?.api, "openai-completions");
    assert.equal(piProvider?.apiKey, "$BPR_API_KEY");
    assert.equal(piProvider?.authHeader, true);
    assert.equal(piProvider?.baseUrl, "http://127.0.0.1:17878/v1");
    const kimi = piProvider?.models.find(m => m.id === "workbuddy-cn/kimi-k3.2-flash");
    assert.equal(kimi?.reasoning, true);
    assert.deepEqual(kimi?.input, ["text", "image"]);
    assert.equal(kimi?.compat.maxTokensField, "max_tokens");
    assert.equal(kimi?.compat.supportsStore, false);
    assert.equal(kimi?.compat.supportsReasoningEffort, true);

    const openaiOut = await exec(process.execPath, [bpr, "serve", "print-config", "openai"], { env });
    const openaiSummary = JSON.parse(openaiOut.stdout) as { baseURL: string; apiKeyFile: string; models: string[] };
    assert.equal(openaiSummary.baseURL, "http://127.0.0.1:17878/v1");
    assert.ok(openaiSummary.apiKeyFile.includes("service-key.json"));
    assert.ok(openaiSummary.models.includes("workbuddy-cn/kimi-k3.2-flash"));
    assert.equal(existsSync(openaiSummary.apiKeyFile), false, "print-config must be read-only and never create service-key.json");

    // Verify the re-exec path (--use-env-proxy) invokes main.js entrypoint properly.
    await assert.rejects(
      () => exec(process.execPath, [bpr, "serve", "status"], { env }),
      (error: Error & { stdout?: string; code?: number }) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout ?? "", /bpr serve: stopped/);
        return true;
      },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
