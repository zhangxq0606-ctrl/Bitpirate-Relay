import { createInterface } from "node:readline/promises";
import { loginCommandFor, oauthSiteFor } from "../adapters/workbuddy/backends.js";
import type { WorkBuddySite } from "../adapters/workbuddy/catalog.js";
import { resolveConfiguredAccounts } from "../config/env.js";
import {
  defaultLabelForSlot,
  isDefaultSlotId,
  loadUserConfig,
  makeSlotId,
  normalizeAccountName,
  parseSiteArg,
  registerAccountSlot,
} from "../config/store.js";
import { createCredentialStore } from "../platform/credentials.js";
import { resolveAppPaths } from "../platform/paths.js";
import { runOAuthLogin } from "./oauth-login.js";
import { detectAvailableClients } from "./opencode-launch.js";
import {
  installService,
  installServiceAutostart,
  runDoctor,
  type ServiceClientTarget,
} from "./service-launch.js";

export interface InitOptions {
  site?: WorkBuddySite;
  accountName?: string;
  client?: ServiceClientTarget;
  autostart?: boolean;
  yes: boolean;
  help: boolean;
}

export function parseInitOptions(args: readonly string[]): InitOptions {
  const options: InitOptions = { yes: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
    } else if (arg === "--autostart") {
      options.autostart = true;
    } else if (arg === "--no-autostart") {
      options.autostart = false;
    } else if (arg === "--site" || arg.startsWith("--site=")) {
      const value = arg === "--site" ? args[++i] : arg.slice("--site=".length);
      if (!value) throw new Error("--site requires cn or intl");
      options.site = parseSiteArg(value);
    } else if (arg === "--account" || arg.startsWith("--account=")) {
      const value = arg === "--account" ? args[++i] : arg.slice("--account=".length);
      if (!value) throw new Error("--account requires an account name");
      const normalized = normalizeAccountName(value);
      if (normalized !== undefined) options.accountName = normalized;
    } else if (arg === "--client" || arg.startsWith("--client=")) {
      const value = arg === "--client" ? args[++i] : arg.slice("--client=".length);
      if (value !== "opencode" && value !== "pi" && value !== "all" && value !== "none") {
        throw new Error(`Invalid --client value "${value ?? ""}". Expected opencode, pi, all, or none.`);
      }
      options.client = value;
    } else {
      throw new Error(`Unexpected option for init: ${arg}`);
    }
  }
  return options;
}

function defaultClientFromDetection(detected: { opencode: boolean; pi: boolean }): ServiceClientTarget {
  if (detected.opencode && detected.pi) return "all";
  if (detected.opencode) return "opencode";
  if (detected.pi) return "pi";
  return "none";
}

function printInitHelp(): void {
  console.log(`Usage: bpr init [options]

Interactive one-step setup: checks environment, authorizes WorkBuddy via browser OAuth
(skipped if already signed in), starts the persistent daemon, writes client config, and runs doctor.

Options:
  --site <cn|intl>                Account region (default: cn)
  --account <name>                Optional named account slot
  --client <opencode|pi|all|none> Target client config to update (default: auto-detected)
  --autostart / --no-autostart    Register or skip login autostart (default: no)
  --yes, -y                       Accept defaults without prompting`);
}

export async function runInit(args: string[]): Promise<number> {
  const options = parseInitOptions(args);
  if (options.help) {
    printInitHelp();
    return 0;
  }

  const detected = detectAvailableClients();
  const autoClient = defaultClientFromDetection(detected);
  console.log(`Environment: ${process.platform} / Node ${process.versions.node}`);
  console.log(`Detected clients: OpenCode=${detected.opencode ? "yes" : "no"}, Pi=${detected.pi ? "yes" : "no"}`);

  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;

  let site: WorkBuddySite;
  let client: ServiceClientTarget;
  let autostart: boolean;
  try {
    if (options.site) {
      site = options.site;
    } else if (rl) {
      const answer = (await rl.question("WorkBuddy region [cn/intl] (default: cn): ")).trim();
      site = answer ? parseSiteArg(answer) : "cn";
    } else {
      site = "cn";
    }

    if (options.client) {
      client = options.client;
    } else if (rl) {
      const answer = (await rl.question(`Configure client [opencode/pi/all/none] (default: ${autoClient}): `)).trim().toLowerCase();
      if (!answer) {
        client = autoClient;
      } else if (answer === "opencode" || answer === "pi" || answer === "all" || answer === "none") {
        client = answer;
      } else {
        throw new Error(`Invalid client "${answer}". Expected opencode, pi, all, or none.`);
      }
    } else {
      client = autoClient;
    }

    if (options.autostart !== undefined) {
      autostart = options.autostart;
    } else if (rl) {
      const answer = (await rl.question("Enable login autostart? [y/N]: ")).trim().toLowerCase();
      autostart = answer === "y" || answer === "yes";
    } else {
      autostart = false;
    }
  } finally {
    rl?.close();
  }

  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);
  const slotId = makeSlotId(site, options.accountName);
  const label = defaultLabelForSlot(site, options.accountName);
  const store = createCredentialStore(slotId, label);

  const nowSeconds = Math.floor(Date.now() / 1000);
  const existing = await store.load().catch(() => undefined);
  if (existing && existing.expiresAt > nowSeconds) {
    console.log(`Account ${slotId} (${label}) is already authorized; skipping browser login.`);
  } else {
    const { accounts } = resolveConfiguredAccounts(userConfig);
    const otherAccountStores = accounts
      .filter(slot => slot.site === site && slot.id !== slotId)
      .map(slot => createCredentialStore(slot.id, slot.label));
    const loginCode = await runOAuthLogin({
      site: oauthSiteFor(site),
      store,
      commandName: loginCommandFor({ site, ...(options.accountName ? { accountName: options.accountName } : {}) }),
      label,
      otherAccountStores,
      onSaved: async () => {
        if (!isDefaultSlotId(slotId)) {
          await registerAccountSlot({
            id: slotId,
            site,
            label,
            ...(options.accountName ? { accountName: options.accountName } : {}),
          }, paths);
        }
      },
    });
    if (loginCode !== 0) return loginCode;
  }

  await installService({ client });
  if (autostart) {
    await installServiceAutostart();
  }

  console.log("\n--- Doctor ---");
  await runDoctor({ expectOpenCodeConfig: client === "opencode" || client === "all" });
  console.log("\nSetup complete.");
  if (client === "opencode" || client === "all") {
    console.log('Next: run `opencode` (or `bpr run "Summarize this repository"`).');
  } else if (client === "pi") {
    console.log("Next: run `pi` and select a Bitpirate Relay model with `/model`.");
  } else {
    console.log("Next: run `bpr serve print-config openai` for endpoint and key file path.");
  }
  return 0;
}
