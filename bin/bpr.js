#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DOMESTIC_NO_PROXY_HOSTS = [
  "localhost",
  "127.0.0.1",
  "::1",
  "copilot.tencent.com",
  "www.codebuddy.cn",
];

function mergeDomesticNoProxy(env) {
  const existing = env.NO_PROXY ?? env.no_proxy ?? "";
  const entries = existing.split(",").map((item) => item.trim()).filter(Boolean);
  const seen = new Set(entries.map((item) => item.toLowerCase()));
  for (const host of DOMESTIC_NO_PROXY_HOSTS) {
    if (!seen.has(host.toLowerCase())) {
      entries.push(host);
      seen.add(host.toLowerCase());
    }
  }
  const merged = entries.join(",");
  env.NO_PROXY = merged;
  if (env.no_proxy !== undefined) env.no_proxy = merged;
}

function isOfflineCommand(args) {
  const first = args[0];
  if (first === "--help" || first === "-h" || first === "help") return true;
  if (first === "--version" || first === "-v" || first === "version") return true;
  if (first === "usage" || first === "models") return true;
  if (first === "auth" && args[1] === "status") return true;
  if (first === "serve" && args[1] === "print-config") return true;
  if (first === "init" && (args.includes("--help") || args.includes("-h"))) return true;
  return false;
}

const major = Number(process.versions.node.split(".")[0]);
if (!Number.isInteger(major) || major < 24) {
  console.error(`bpr requires Node.js 24 or newer (detected ${process.versions.node}). Install Node.js 24+ from https://nodejs.org or run "nvm install 24".`);
  process.exit(1);
}

const binDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(binDir, "..");
const args = process.argv.slice(2);
const mainJs = join(root, "dist", "src", "cli", "main.js");
const devMainTs = join(root, "src", "cli", "main.ts");
const ensureBuildTs = join(root, "src", "cli", "ensure-build.ts");
const runtimeTsconfig = join(root, "tsconfig.runtime.json");

if (existsSync(devMainTs) && existsSync(runtimeTsconfig) && process.env.BPR_SKIP_BUILD !== "1") {
  const build = spawnSync(process.execPath, [ensureBuildTs, root], {
    stdio: "inherit",
    env: process.env,
  });
  if (build.error) {
    console.error(`bpr build failed: ${build.error.message}`);
    process.exit(1);
  }
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }
}

if (!existsSync(mainJs)) {
  console.error(`bpr runtime entry not found: ${mainJs}. Run "npm run build:runtime" first.`);
  process.exit(1);
}

const offline = isOfflineCommand(args);
if (!offline) {
  mergeDomesticNoProxy(process.env);
}

if (!offline && process.env.BPR_BOOTSTRAPPED !== "1") {
  const child = spawn(process.execPath, ["--use-env-proxy", mainJs, ...args], {
    stdio: "inherit",
    env: { ...process.env, BPR_BOOTSTRAPPED: "1" },
  });
  const forward = (signal) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  child.once("error", (error) => {
    console.error(`bpr failed: ${error.message}`);
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    process.exit(code ?? (signal ? 128 : 1));
  });
} else {
  const cli = await import(pathToFileURL(mainJs).href);
  process.exitCode = await cli.runCli(args);
}
