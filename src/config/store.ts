import { readFile } from "node:fs/promises";
import type { CustomModelSpec, WorkBuddySite } from "../adapters/workbuddy/catalog.js";
import { RelayError } from "../core/errors.js";
import { resolveAppPaths, writeSecureFile, type AppPaths } from "../platform/paths.js";

export interface AccountSlotConfig {
  id: string;
  site: WorkBuddySite;
  label?: string;
  accountName?: string;
  models?: string[];
  disabled?: boolean;
}

export interface RelayUserConfig {
  providerId?: string;
  defaultModel?: string;
  contextBudget?: number;
  outputBudget?: number;
  accounts?: AccountSlotConfig[];
  models?: Record<string, CustomModelSpec>;
}

const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function normalizeAccountName(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "default") return undefined;
  if (!ACCOUNT_NAME_PATTERN.test(trimmed)) {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: `Invalid account name "${raw}". Use 1-24 lowercase letters, digits, or hyphens.`,
      status: 400,
    });
  }
  return trimmed;
}

export function makeSlotId(site: WorkBuddySite, accountName?: string): string {
  const normalized = normalizeAccountName(accountName);
  const prefix = site === "intl" ? "workbuddy-intl" : "workbuddy-cn";
  return normalized ? `${prefix}-${normalized}` : prefix;
}

export function defaultLabelForSlot(site: WorkBuddySite, accountName?: string): string {
  const base = site === "intl" ? "International" : "China";
  return accountName ? `${base} (${accountName})` : base;
}

export function parseSiteArg(raw?: string): WorkBuddySite {
  const normalized = (raw ?? "cn").trim().toLowerCase();
  if (normalized === "cn" || normalized === "china") return "cn";
  if (normalized === "intl" || normalized === "international" || normalized === "ai") return "intl";
  throw new RelayError({
    code: "INVALID_REQUEST",
    message: `Unsupported site "${raw}". Expected "cn" or "intl".`,
    status: 400,
  });
}

export async function loadUserConfig(paths: AppPaths = resolveAppPaths()): Promise<RelayUserConfig> {
  const raw = await readFile(paths.configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: `Invalid JSON in ${paths.configPath}`,
      status: 500,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: `${paths.configPath} must contain a JSON object`,
      status: 500,
    });
  }
  const config = parsed as RelayUserConfig;
  if (config.providerId !== undefined && !PROVIDER_ID_PATTERN.test(config.providerId)) {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: `Invalid providerId in ${paths.configPath}: "${config.providerId}"`,
      status: 500,
    });
  }
  return config;
}

export async function saveUserConfig(config: RelayUserConfig, paths: AppPaths = resolveAppPaths()): Promise<void> {
  await writeSecureFile(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
}

export async function registerAccountSlot(
  slot: AccountSlotConfig,
  paths: AppPaths = resolveAppPaths(),
): Promise<RelayUserConfig> {
  const config = await loadUserConfig(paths);
  const existing = config.accounts ?? [];
  const filtered = existing.filter(item => item.id !== slot.id);
  const next: RelayUserConfig = {
    ...config,
    accounts: [...filtered, slot],
  };
  await saveUserConfig(next, paths);
  return next;
}

export async function unregisterAccountSlot(
  slotId: string,
  paths: AppPaths = resolveAppPaths(),
): Promise<RelayUserConfig> {
  const config = await loadUserConfig(paths);
  if (!config.accounts?.some(item => item.id === slotId)) return config;
  const remaining = config.accounts.filter(item => item.id !== slotId);
  const next: RelayUserConfig = { ...config };
  if (remaining.length > 0) next.accounts = remaining;
  else delete next.accounts;
  await saveUserConfig(next, paths);
  return next;
}

export function isDefaultSlotId(slotId: string): boolean {
  return slotId === "workbuddy-cn" || slotId === "workbuddy-intl";
}
