import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withPosixFileLock } from "../src/platform/lock.js";

test("withPosixFileLock serializes concurrent callers and recovers stale dead-PID locks", async () => {
  const locksDir = await mkdtemp(join(tmpdir(), "bpr-lock-"));
  try {
    let active = 0;
    let maxActive = 0;
    await Promise.all([1, 2, 3].map(() => withPosixFileLock("refresh", "slot-a", 3_000, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 40));
      active -= 1;
    }, { locksDir, pollMinMs: 10, pollMaxMs: 25 })));
    assert.equal(maxActive, 1);

    // Pre-seed a stale lock belonging to a dead PID.
    const digest = createHash("sha256").update("slot-stale").digest("hex").slice(0, 32);
    await writeFile(join(locksDir, `refresh-${digest}.lock`), JSON.stringify({
      pid: 99999999,
      token: "stale-token",
      updatedAt: Date.now() - 60_000,
    }), "utf8");
    const recovered = await withPosixFileLock("refresh", "slot-stale", 1_000, async () => "ok", {
      locksDir,
      isPidAlive: () => false,
      pollMinMs: 10,
      pollMaxMs: 20,
    });
    assert.equal(recovered, "ok");

    // Alive, fresh lock causes timeout rather than stealing.
    await writeFile(join(locksDir, `build-${digest}.lock`), JSON.stringify({
      pid: process.pid,
      token: "live-token",
      updatedAt: Date.now(),
    }), "utf8");
    await assert.rejects(() => withPosixFileLock("build", "slot-stale", 80, async () => "bad", {
      locksDir,
      isPidAlive: () => true,
      pollMinMs: 15,
      pollMaxMs: 25,
    }), /timed out/);
  } finally {
    await rm(locksDir, { recursive: true, force: true });
  }
});
