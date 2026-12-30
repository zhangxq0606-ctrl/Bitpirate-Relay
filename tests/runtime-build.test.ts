import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureRuntimeBuild } from "../src/cli/ensure-build.js";

test("ensureRuntimeBuild caches unchanged inputs and rebuilds when source changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "bpr-build-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "dist", "src"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp" }), "utf8");
    await writeFile(join(root, "package-lock.json"), "{}", "utf8");
    await writeFile(join(root, "tsconfig.runtime.json"), "{}", "utf8");
    await writeFile(join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");

    let compiles = 0;
    const fakeCompiler = async (dir: string) => {
      compiles += 1;
      const out = join(dir, "dist", "src", "index.js");
      await writeFile(out, `export const x = ${compiles};\n`, "utf8");
      return [out];
    };

    assert.deepEqual(await ensureRuntimeBuild(root, fakeCompiler), { rebuilt: true });
    assert.deepEqual(await ensureRuntimeBuild(root, fakeCompiler), { rebuilt: false });
    assert.equal(compiles, 1);

    await writeFile(join(root, "src", "index.ts"), "export const x = 2;\n", "utf8");
    assert.deepEqual(await ensureRuntimeBuild(root, fakeCompiler), { rebuilt: true });
    assert.equal(compiles, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
