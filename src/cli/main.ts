import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAuthCli } from "./auth-cli.js";
import { runInit } from "./init-cli.js";
import { launchOpenCode } from "./opencode-launch.js";
import { runService } from "./service-launch.js";
import { runUsageSummary } from "./usage-summary.js";

function readVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, "../.."), resolve(here, "../../..")]) {
    try {
      const pkg = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8")) as { version?: string };
      if (typeof pkg.version === "string") return pkg.version;
    } catch { /* Try next candidate. */ }
  }
  return "0.0.0";
}

function printHelp(): void {
  console.log(`Bitpirate Relay (bpr) — Local OpenAI-compatible relay for WorkBuddy & OpenCode

Usage:
  bpr init [options]                            One-step interactive setup (login, daemon, client config)
  bpr [opencode args...]                        Launch OpenCode with an ephemeral loopback relay
  bpr run -m <provider/model> <prompt>          Run a one-shot OpenCode task through the relay
  bpr auth login [cn|intl] [--account <name>]   Authorize a WorkBuddy slot via browser OAuth
  bpr auth refresh [cn|intl] [--account <name>] Refresh stored OAuth token
  bpr auth status                               Show readiness of all configured slots
  bpr auth logout [cn|intl] [--account <name>]  Remove stored credential (and custom slot)
  bpr serve <install|start|stop|restart|status|autostart|off|uninstall|doctor|print-config>
                                                Manage persistent daemon, autostart, and client configs
  bpr usage                                     Summarize lifetime token/cache/credit ledger
  bpr config [--dir <path>]                     Inspect effective OpenCode Relay configuration
  bpr models [--raw]                            List configured model routes (--raw omits provider prefix)
  bpr --version                                 Print version
  bpr --help                                    Print this help`);
}

export async function runCli(args: string[]): Promise<number> {
  const first = args[0];
  try {
    if (first === "--help" || first === "-h" || first === "help") {
      printHelp();
      return 0;
    }
    if (first === "--version" || first === "-v" || first === "version") {
      console.log(readVersion());
      return 0;
    }
    if (first === "init") {
      return await runInit(args.slice(1));
    }
    if (first === "auth") {
      return await runAuthCli(args.slice(1));
    }
    if (first === "serve") {
      await runService(args.slice(1));
      return typeof process.exitCode === "number" ? process.exitCode : 0;
    }
    if (first === "usage") {
      return await runUsageSummary();
    }
    return await launchOpenCode(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`bpr failed: ${message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
