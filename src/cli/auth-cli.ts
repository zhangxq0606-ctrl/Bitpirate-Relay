import { loginCommandFor, oauthSiteFor, refreshCommandFor } from "../adapters/workbuddy/backends.js";
import { resolveConfiguredAccounts } from "../config/env.js";
import {
  defaultLabelForSlot,
  isDefaultSlotId,
  loadUserConfig,
  makeSlotId,
  normalizeAccountName,
  parseSiteArg,
  registerAccountSlot,
  unregisterAccountSlot,
  type RelayUserConfig,
} from "../config/store.js";
import { createCredentialStore } from "../platform/credentials.js";
import { resolveAppPaths } from "../platform/paths.js";
import { runOAuthLogin } from "./oauth-login.js";
import { runOAuthRefresh } from "./oauth-refresh.js";
import { runAuthStatus, type AuthStatusEntry } from "./oauth-status.js";

export interface ParsedAuthTarget {
  site: "cn" | "intl";
  accountName?: string;
  slotId: string;
  label: string;
}

export function parseAuthTarget(args: readonly string[]): ParsedAuthTarget {
  let siteRaw: string | undefined;
  let accountRaw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--account" || arg === "-a") {
      const next = args[++i];
      if (!next || next.startsWith("-")) throw new Error(`${arg} requires an account name`);
      accountRaw = next;
    } else if (arg.startsWith("--account=")) {
      accountRaw = arg.slice("--account=".length);
      if (!accountRaw) throw new Error("--account requires an account name");
    } else if (!arg.startsWith("-") && siteRaw === undefined) {
      siteRaw = arg;
    } else {
      throw new Error(`Unexpected argument for auth command: ${arg}`);
    }
  }
  const site = parseSiteArg(siteRaw);
  const accountName = normalizeAccountName(accountRaw);
  const slotId = makeSlotId(site, accountName);
  const label = defaultLabelForSlot(site, accountName);
  return { site, ...(accountName === undefined ? {} : { accountName }), slotId, label };
}

export function buildAuthStatusEntries(
  userConfig: RelayUserConfig,
  env: NodeJS.ProcessEnv = process.env,
): AuthStatusEntry[] {
  const { accounts } = resolveConfiguredAccounts(userConfig, env);
  return accounts.map(slot => ({
    accountId: slot.id,
    label: slot.label,
    site: oauthSiteFor(slot.site),
    store: createCredentialStore(slot.id, slot.label),
    loginCommand: loginCommandFor(slot),
    refreshCommand: refreshCommandFor(slot),
  }));
}

function authUsage(): number {
  console.log(`Usage:
  bpr auth login [cn|intl] [--account <name>]    Authorize a WorkBuddy account via browser OAuth
  bpr auth refresh [cn|intl] [--account <name>]  Refresh stored OAuth token for a slot
  bpr auth status                                Inspect all configured slots (read-only, offline)
  bpr auth logout [cn|intl] [--account <name>]   Delete stored credential and unregister custom slot`);
  return 2;
}

export async function runAuthCli(args: string[]): Promise<number> {
  const subcommand = args[0];
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    return authUsage();
  }
  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);

  if (subcommand === "status") {
    return await runAuthStatus(buildAuthStatusEntries(userConfig));
  }

  if (subcommand === "login") {
    const target = parseAuthTarget(args.slice(1));
    const { accounts } = resolveConfiguredAccounts(userConfig);
    const otherAccountStores = accounts
      .filter(slot => slot.site === target.site && slot.id !== target.slotId)
      .map(slot => createCredentialStore(slot.id, slot.label));
    const loginCommand = loginCommandFor(target);
    return await runOAuthLogin({
      site: oauthSiteFor(target.site),
      store: createCredentialStore(target.slotId, target.label),
      commandName: loginCommand,
      label: target.label,
      otherAccountStores,
      onSaved: async () => {
        if (!isDefaultSlotId(target.slotId)) {
          await registerAccountSlot({
            id: target.slotId,
            site: target.site,
            label: target.label,
            ...(target.accountName === undefined ? {} : { accountName: target.accountName }),
          }, paths);
        }
      },
    });
  }

  if (subcommand === "refresh") {
    const target = parseAuthTarget(args.slice(1));
    return await runOAuthRefresh({
      site: oauthSiteFor(target.site),
      store: createCredentialStore(target.slotId, target.label),
      label: target.label,
      loginCommand: loginCommandFor(target),
    });
  }

  if (subcommand === "logout") {
    const target = parseAuthTarget(args.slice(1));
    const store = createCredentialStore(target.slotId, target.label);
    await store.delete?.();
    if (!isDefaultSlotId(target.slotId)) {
      await unregisterAccountSlot(target.slotId, paths);
    }
    console.info(`Removed stored credential for ${target.slotId} (${target.label}).`);
    return 0;
  }

  return authUsage();
}
