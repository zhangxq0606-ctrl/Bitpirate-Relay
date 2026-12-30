import type { ModelRoute } from "../../core/backend.js";
import { createCredentialStore } from "../../platform/credentials.js";
import type { ResolvedAccountSlot } from "../../config/env.js";
import {
  RefreshingOAuthProvider,
  WORKBUDDY_CHINA_OAUTH_SITE,
  WORKBUDDY_INTL_OAUTH_SITE,
  type WorkBuddyCredentialStore,
  type WorkBuddyOAuthSite,
} from "./auth.js";
import type { ModelCapability, WorkBuddySite } from "./catalog.js";
import { WorkBuddyClient } from "./client.js";
import { createWorkBuddyModelRoutes } from "./model-routes.js";

export const WORKBUDDY_CHINA_BASE_URL = "https://copilot.tencent.com/v2";
export const WORKBUDDY_INTL_BASE_URL = "https://www.workbuddy.ai/v2";

export interface WorkBuddyProviderEntry {
  slotId: string;
  site: WorkBuddySite;
  label: string;
  provider: RefreshingOAuthProvider;
}

export interface WorkBuddyRuntime {
  routes: ModelRoute[];
  providers: WorkBuddyProviderEntry[];
}

export function oauthSiteFor(site: WorkBuddySite): WorkBuddyOAuthSite {
  return site === "intl" ? WORKBUDDY_INTL_OAUTH_SITE : WORKBUDDY_CHINA_OAUTH_SITE;
}

export function baseUrlFor(site: WorkBuddySite): string {
  return site === "intl" ? WORKBUDDY_INTL_BASE_URL : WORKBUDDY_CHINA_BASE_URL;
}

export function loginCommandFor(slot: Pick<ResolvedAccountSlot, "site" | "accountName">): string {
  return slot.accountName ? `bpr auth login ${slot.site} --account ${slot.accountName}` : `bpr auth login ${slot.site}`;
}

export function refreshCommandFor(slot: Pick<ResolvedAccountSlot, "site" | "accountName">): string {
  return slot.accountName ? `bpr auth refresh ${slot.site} --account ${slot.accountName}` : `bpr auth refresh ${slot.site}`;
}

export function createWorkBuddyRuntime(
  accounts: readonly ResolvedAccountSlot[],
  catalog: readonly ModelCapability[],
  options: {
    chinaApiKey?: string;
    storeFactory?: (slot: ResolvedAccountSlot) => WorkBuddyCredentialStore;
  } = {},
): WorkBuddyRuntime {
  const routes: ModelRoute[] = [];
  const providers: WorkBuddyProviderEntry[] = [];
  const storeFactory = options.storeFactory ?? ((slot) => createCredentialStore(slot.id, slot.label));

  for (const slot of accounts) {
    if (slot.models.length === 0) continue;
    const oauthSite = oauthSiteFor(slot.site);
    const useApiKey = slot.id === "workbuddy-cn" && Boolean(options.chinaApiKey);
    const provider = useApiKey
      ? undefined
      : new RefreshingOAuthProvider({
        site: oauthSite,
        loginCommand: loginCommandFor(slot),
        store: storeFactory(slot),
      });
    if (provider) {
      providers.push({ slotId: slot.id, site: slot.site, label: slot.label, provider });
    }
    const client = new WorkBuddyClient({
      baseUrl: baseUrlFor(slot.site),
      ...(useApiKey
        ? { apiKey: options.chinaApiKey! }
        : { credentialProvider: provider!, ...(slot.site === "intl" ? { oauthSite } : {}) }),
    });
    routes.push(...createWorkBuddyModelRoutes({
      slotId: slot.id,
      site: slot.site,
      models: slot.models,
      catalog,
      backend: client,
    }));
  }

  return { routes, providers };
}
