import { defaultModelsForSite, mergeModelCatalog, type ModelCapability, type WorkBuddySite } from "../adapters/workbuddy/catalog.js";
import { RelayError } from "../core/errors.js";
import { defaultLabelForSlot, type AccountSlotConfig, type RelayUserConfig } from "./store.js";

export const DEFAULT_PROVIDER_ID = "bitpirate-relay";
export const DEFAULT_STANDALONE_PORT = 8787;
export const DEFAULT_SERVICE_PORT = 17878;
export const DEFAULT_CONTEXT_BUDGET = 256 * 1024;
export const DEFAULT_OUTPUT_BUDGET = 64 * 1024;
export const MIN_API_KEY_LENGTH = 16;

export interface ResolvedAccountSlot {
  id: string;
  site: WorkBuddySite;
  label: string;
  accountName?: string;
  models: string[];
}

export interface StandaloneRelayConfig {
  host: "127.0.0.1";
  port: number;
  apiKey: string;
  chinaApiKey?: string;
  accounts: ResolvedAccountSlot[];
  catalog: ModelCapability[];
}

export function resolveProviderId(config: RelayUserConfig = {}, env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.BPR_PROVIDER_ID?.trim() || config.providerId?.trim() || DEFAULT_PROVIDER_ID;
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(raw)) {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: `Invalid provider ID "${raw}". Use lowercase letters, digits, and hyphens.`,
      status: 500,
    });
  }
  return raw;
}

export function resolveContextBudget(config: RelayUserConfig = {}): number {
  return isPositiveNumber(config.contextBudget) ? config.contextBudget : DEFAULT_CONTEXT_BUDGET;
}

export function resolveOutputBudget(config: RelayUserConfig = {}): number {
  return isPositiveNumber(config.outputBudget) ? config.outputBudget : DEFAULT_OUTPUT_BUDGET;
}

function slotEnvVarName(slotId: string): string {
  return `BPR_ACCOUNT_${slotId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_MODELS`;
}

function parseModelList(raw: string): string[] {
  return [...new Set(raw.split(",").map(item => item.trim()).filter(Boolean))];
}

function inferAccountName(slot: AccountSlotConfig): string | undefined {
  if (slot.accountName) return slot.accountName;
  const prefix = slot.site === "intl" ? "workbuddy-intl-" : "workbuddy-cn-";
  return slot.id.startsWith(prefix) ? slot.id.slice(prefix.length) : undefined;
}

function defaultCatalogModelsForSite(site: WorkBuddySite, catalog: readonly ModelCapability[]): string[] {
  const list = catalog.filter(entry => entry.sites.includes(site)).map(entry => entry.model);
  return list.length > 0 ? list : defaultModelsForSite(site);
}

/**
 * Merges built-in default `cn` and `intl` slots with any extra account slots
 * declared in `config.json`, then applies environment overrides.
 */
export function resolveConfiguredAccounts(
  config: RelayUserConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): { accounts: ResolvedAccountSlot[]; catalog: ModelCapability[] } {
  const catalog = mergeModelCatalog(config.models);
  const byId = new Map<string, AccountSlotConfig>();
  byId.set("workbuddy-cn", { id: "workbuddy-cn", site: "cn", label: "China" });
  byId.set("workbuddy-intl", { id: "workbuddy-intl", site: "intl", label: "International" });

  for (const extra of config.accounts ?? []) {
    if (!extra || typeof extra.id !== "string" || (extra.site !== "cn" && extra.site !== "intl")) continue;
    byId.set(extra.id, { ...byId.get(extra.id), ...extra });
  }

  const accounts: ResolvedAccountSlot[] = [];
  for (const slot of byId.values()) {
    if (slot.disabled === true) continue;
    const accountName = inferAccountName(slot);
    const label = slot.label?.trim() || defaultLabelForSlot(slot.site, accountName);

    const slotEnv = env[slotEnvVarName(slot.id)];
    const siteEnv = slot.id === "workbuddy-cn"
      ? env.BPR_CN_MODELS
      : slot.id === "workbuddy-intl"
        ? env.BPR_INTL_MODELS
        : undefined;

    let models: string[];
    if (slotEnv !== undefined) models = parseModelList(slotEnv);
    else if (siteEnv !== undefined) models = parseModelList(siteEnv);
    else if (slot.models !== undefined) models = [...new Set(slot.models.map(item => item.trim()).filter(Boolean))];
    else models = defaultCatalogModelsForSite(slot.site, catalog);

    accounts.push({
      id: slot.id,
      site: slot.site,
      label,
      ...(accountName === undefined ? {} : { accountName }),
      models,
    });
  }

  return { accounts, catalog };
}

export function loadStandaloneConfig(
  env: NodeJS.ProcessEnv = process.env,
  userConfig: RelayUserConfig = {},
): StandaloneRelayConfig {
  const apiKey = env.BPR_API_KEY ?? env.RELAY_API_KEY;
  if (!apiKey || apiKey.length < MIN_API_KEY_LENGTH) {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: `BPR_API_KEY must contain at least ${MIN_API_KEY_LENGTH} characters`,
      status: 500,
    });
  }

  const rawPort = env.BPR_PORT ?? env.RELAY_PORT;
  const port = rawPort === undefined ? DEFAULT_STANDALONE_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RelayError({
      code: "INVALID_REQUEST",
      message: "BPR_PORT must be an integer between 1 and 65535",
      status: 500,
    });
  }

  const { accounts, catalog } = resolveConfiguredAccounts(userConfig, env);
  const chinaApiKey = env.WORKBUDDY_API_KEY?.trim();
  return {
    host: "127.0.0.1",
    port,
    apiKey,
    ...(chinaApiKey ? { chinaApiKey } : {}),
    accounts,
    catalog,
  };
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
