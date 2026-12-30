import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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

const ps51Path = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

test("WindowsDpapiCredentialStore works with built-in Windows PowerShell 5.1 including overwrite, UTF-8, and lock", { skip: process.platform !== "win32" || !existsSync(ps51Path) }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-dpapi-ps51-"));
  const previous = process.env.BPR_POWERSHELL_EXE;
  process.env.BPR_POWERSHELL_EXE = ps51Path;
  try {
    const store = new WindowsDpapiCredentialStore("workbuddy-cn", dir);
    const first = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 1999999999, uid: "u-中文" };
    const second = { accessToken: "tok-2", refreshToken: "ref-2", expiresAt: 2000000000, uid: "u-中文-2" };
    await store.save(first);
    assert.deepEqual(await store.load(), first);
    // Overwrite exercises System.IO.File.Replace on PowerShell 5.1.
    await store.save(second);
    assert.deepEqual(await store.load(), second);

    const locked = await store.withRefreshLock(async () => "lock-ok");
    assert.equal(locked, "lock-ok");

    await store.delete();
    assert.equal(await store.load(), undefined);
  } finally {
    if (previous === undefined) delete process.env.BPR_POWERSHELL_EXE;
    else process.env.BPR_POWERSHELL_EXE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
