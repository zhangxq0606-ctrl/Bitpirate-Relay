import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

test("bilingual READMEs link to each other, package license matches LICENSE, and docs resolve cleanly", async () => {
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { license: string };
  const license = await readFile(join(repoRoot, "LICENSE"), "utf8");
  assert.equal(pkg.license, "MIT");
  assert.match(license, /MIT License/);

  const zh = await readFile(join(repoRoot, "README.md"), "utf8");
  const en = await readFile(join(repoRoot, "README_EN.md"), "utf8");
  assert.match(zh, /\(README_EN\.md\)/);
  assert.match(en, /\(README\.md\)/);

  const docs = ["README.md", "README_EN.md", "ARCHITECTURE.md", "docs/OPERATIONS.md", "SECURITY.md"];
  for (const rel of docs) {
    const abs = join(repoRoot, rel);
    const content = await readFile(abs, "utf8");
    assert.doesNotMatch(content, /船长|~\/\.agents|check_public_repo/, `${rel} contains internal collaboration wording`);
    const clean = content.replace(/```[\s\S]*?```/g, "").replace(/`[^`\r\n]+`/g, "");
    for (const match of clean.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
      const target = match[1]!;
      if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
      const filePart = target.split("#")[0]!;
      if (!filePart) continue;
      await assert.doesNotReject(() => stat(resolve(dirname(abs), filePart)), `${rel} has broken link: ${target}`);
    }
  }
});
