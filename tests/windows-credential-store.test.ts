import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WindowsDpapiCredentialStore } from "../src/platform/windows-dpapi.js";

test("WindowsDpapiCredentialStore round-trips, versions, isolates, deletes, and rejects corrupted data", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-dpapi-"));
  try {
    const a = new WindowsDpapiCredentialStore("workbuddy-cn", dir);
    const b = new WindowsDpapiCredentialStore("workbuddy-intl", dir);
    assert.equal(a.versionTracksMissing, true);
    assert.equal(await a.load(), undefined);
    const cred = { accessToken: "synthetic-token", refreshToken: "synthetic-refresh", expiresAt: 1999999999, uid: "u-1" };
    await a.save(cred);
    const v1 = await a.version();
    assert.ok(v1);
    assert.deepEqual(await a.load(), cred);
    assert.equal(await b.load(), undefined);

    await a.delete();
    assert.equal(await a.load(), undefined);

    await writeFile(a.location, "not-dpapi-bytes", "utf8");
    await assert.rejects(() => a.load(), /Windows secure storage/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
