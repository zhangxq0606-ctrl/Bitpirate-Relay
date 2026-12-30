import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveConfiguredAccounts, resolveProviderId } from "../src/config/env.js";
import {
  makeSlotId,
  registerAccountSlot,
  unregisterAccountSlot,
  loadUserConfig,
} from "../src/config/store.js";
import { resolveAppPaths } from "../src/platform/paths.js";

test("makeSlotId validates account names and keeps default slots simple", () => {
  assert.equal(makeSlotId("cn"), "workbuddy-cn");
  assert.equal(makeSlotId("intl", "default"), "workbuddy-intl");
  assert.equal(makeSlotId("cn", "Work"), "workbuddy-cn-work");
  assert.throws(() => makeSlotId("cn", "../bad"), /Invalid account name/);
});

test("resolveConfiguredAccounts merges defaults, extra accounts, custom models, and env overrides", () => {
  const { accounts, catalog } = resolveConfiguredAccounts({
    accounts: [{ id: "workbuddy-cn-work", site: "cn", label: "China (work)", models: ["custom-x"] }],
    models: {
      "custom-x": { sites: ["cn"], images: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
    },
  }, {
    BPR_INTL_MODELS: "",
  });
  const cn = accounts.find(a => a.id === "workbuddy-cn");
  const intl = accounts.find(a => a.id === "workbuddy-intl");
  const work = accounts.find(a => a.id === "workbuddy-cn-work");
  assert.ok(cn?.models.includes("kimi-k3.2-flash"));
  assert.ok(cn?.models.includes("custom-x"));
  assert.deepEqual(intl?.models, []);
  assert.deepEqual(work?.models, ["custom-x"]);
  assert.ok(catalog.some(m => m.model === "custom-x" && m.defaultReasoningEffort === "low"));
  assert.equal(resolveProviderId({ providerId: "my-relay" }, {}), "my-relay");
  assert.equal(resolveProviderId({ providerId: "my-relay" }, { BPR_PROVIDER_ID: "env-relay" }), "env-relay");
});

test("registerAccountSlot and unregisterAccountSlot persist cleanly under BPR_HOME", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-config-"));
  try {
    const paths = resolveAppPaths({ BPR_HOME: dir });
    await registerAccountSlot({ id: "workbuddy-cn-work", site: "cn", accountName: "work", label: "China (work)" }, paths);
    const loaded = await loadUserConfig(paths);
    assert.equal(loaded.accounts?.length, 1);
    assert.equal(loaded.accounts?.[0]?.id, "workbuddy-cn-work");
    await unregisterAccountSlot("workbuddy-cn-work", paths);
    const after = await loadUserConfig(paths);
    assert.equal(after.accounts, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
