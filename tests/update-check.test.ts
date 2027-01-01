import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkForUpdate,
  fetchLatestVersion,
  formatUpdateNotice,
  isNewerVersion,
  isUpdateCheckDisabled,
  parseSemver,
  printCachedUpdateNotice,
  readPackageVersion,
  readUpdateCache,
  refreshUpdateCacheIfStale,
  UPDATE_CHECK_INTERVAL_MS,
} from "../src/cli/update-check.js";

test("semver comparison handles strict major.minor.patch ordering and rejects malformed values", () => {
  assert.deepEqual(parseSemver("0.1.2"), [0, 1, 2]);
  assert.equal(parseSemver("0.1.2-beta.1"), undefined);
  assert.equal(parseSemver("v0.1.2"), undefined);

  assert.equal(isNewerVersion("0.1.2", "0.1.3"), true);
  assert.equal(isNewerVersion("0.1.9", "0.1.10"), true);
  assert.equal(isNewerVersion("0.1.9", "0.2.0"), true);
  assert.equal(isNewerVersion("0.9.9", "1.0.0"), true);

  assert.equal(isNewerVersion("0.1.2", "0.1.2"), false);
  assert.equal(isNewerVersion("0.1.3", "0.1.2"), false);
  assert.equal(isNewerVersion("0.1.2", "0.1.3-rc.1"), false);
  assert.equal(isNewerVersion("bad", "0.1.3"), false);
  assert.match(readPackageVersion(), /^\d+\.\d+\.\d+$/);
});

test("isUpdateCheckDisabled honors BPR_NO_UPDATE_CHECK and CI", () => {
  assert.equal(isUpdateCheckDisabled({}), false);
  assert.equal(isUpdateCheckDisabled({ BPR_NO_UPDATE_CHECK: "1" }), true);
  assert.equal(isUpdateCheckDisabled({ BPR_NO_UPDATE_CHECK: "true" }), true);
  assert.equal(isUpdateCheckDisabled({ BPR_NO_UPDATE_CHECK: "YES" }), true);
  assert.equal(isUpdateCheckDisabled({ BPR_NO_UPDATE_CHECK: "0" }), false);
  assert.equal(isUpdateCheckDisabled({ CI: "true" }), true);
  assert.equal(isUpdateCheckDisabled({ CI: "1" }), true);
});

test("fetchLatestVersion falls back to mirror on failure and ignores malformed payloads", async () => {
  const seenUrls: string[] = [];
  const latest = await fetchLatestVersion({
    urls: ["https://primary.invalid/latest", "https://mirror.invalid/latest"],
    fetch: async (url) => {
      seenUrls.push(String(url));
      if (String(url).includes("primary")) throw new Error("network down");
      return new Response(JSON.stringify({ version: "0.2.0" }), { status: 200 });
    },
  });
  assert.equal(latest, "0.2.0");
  assert.deepEqual(seenUrls, ["https://primary.invalid/latest", "https://mirror.invalid/latest"]);

  const invalid = await fetchLatestVersion({
    urls: ["https://primary.invalid/latest", "https://mirror.invalid/latest"],
    fetch: async (url) => String(url).includes("primary")
      ? new Response(JSON.stringify({ version: "not-a-semver" }), { status: 200 })
      : new Response("server error", { status: 500 }),
  });
  assert.equal(invalid, undefined);
});

test("refreshUpdateCacheIfStale caches for 24h, refreshes when stale, and tolerates failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-update-"));
  const cachePath = join(dir, "runtime", "update-check.json");
  try {
    let fetchCalls = 0;
    let remoteVersion = "0.1.5";
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ version: remoteVersion }), { status: 200 });
    };

    const t0 = 1_800_000_000_000;
    const first = await refreshUpdateCacheIfStale({
      cachePath,
      env: {},
      nowMs: t0,
      fetch: mockFetch,
      urls: ["https://registry.invalid/latest"],
    });
    assert.deepEqual(first, { checkedAt: t0, latestVersion: "0.1.5" });
    assert.equal(fetchCalls, 1);
    assert.deepEqual(await readUpdateCache(cachePath), first);

    // Within 24h TTL: uses cache without network call.
    const second = await refreshUpdateCacheIfStale({
      cachePath,
      env: {},
      nowMs: t0 + UPDATE_CHECK_INTERVAL_MS - 1_000,
      fetch: mockFetch,
      urls: ["https://registry.invalid/latest"],
    });
    assert.deepEqual(second, first);
    assert.equal(fetchCalls, 1);

    // After 24h TTL: re-fetches and persists the newer version.
    remoteVersion = "0.2.0";
    const t1 = t0 + UPDATE_CHECK_INTERVAL_MS + 1_000;
    const third = await refreshUpdateCacheIfStale({
      cachePath,
      env: {},
      nowMs: t1,
      fetch: mockFetch,
      urls: ["https://registry.invalid/latest"],
    });
    assert.deepEqual(third, { checkedAt: t1, latestVersion: "0.2.0" });
    assert.equal(fetchCalls, 2);

    // When network fails on stale refresh, previous cache is kept intact.
    const t2 = t1 + UPDATE_CHECK_INTERVAL_MS + 1_000;
    const fallback = await refreshUpdateCacheIfStale({
      cachePath,
      env: {},
      nowMs: t2,
      fetch: async () => { throw new Error("offline"); },
      urls: ["https://registry.invalid/latest"],
    });
    assert.deepEqual(fallback, third);

    // Corrupted cache file never throws.
    await writeFile(cachePath, "{corrupt", "utf8");
    assert.equal(await readUpdateCache(cachePath), undefined);

    // Opt-out disables network and notice printing.
    const disabled = await checkForUpdate({
      cachePath,
      currentVersion: "0.1.2",
      allowNetwork: true,
      env: { BPR_NO_UPDATE_CHECK: "1" },
      fetch: async () => { throw new Error("must not fetch when disabled"); },
    });
    assert.deepEqual(disabled, { currentVersion: "0.1.2", updateAvailable: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("printCachedUpdateNotice emits one-line upgrade hint only when cached version is newer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-notice-"));
  const cachePath = join(dir, "update-check.json");
  try {
    await writeFile(cachePath, JSON.stringify({ checkedAt: Date.now(), latestVersion: "0.1.9" }), "utf8");

    const lines: string[] = [];
    const shown = await printCachedUpdateNotice(cachePath, "0.1.2", {}, line => lines.push(line));
    assert.equal(shown, true);
    assert.equal(lines.length, 1);
    assert.equal(lines[0], formatUpdateNotice("0.1.2", "0.1.9"));
    assert.match(lines[0]!, /npm i -g bitpirate-relay@latest && bpr serve restart/);

    // Already up to date -> silent.
    const none: string[] = [];
    assert.equal(await printCachedUpdateNotice(cachePath, "0.1.9", {}, line => none.push(line)), false);
    assert.equal(none.length, 0);

    // Disabled -> silent.
    assert.equal(await printCachedUpdateNotice(cachePath, "0.1.2", { BPR_NO_UPDATE_CHECK: "1" }, line => none.push(line)), false);
    assert.equal(none.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
