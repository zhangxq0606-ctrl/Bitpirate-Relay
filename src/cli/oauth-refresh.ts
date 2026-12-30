import { RefreshingOAuthProvider, type WorkBuddyCredentialStore, type WorkBuddyOAuthSite } from "../adapters/workbuddy/auth.js";

export async function runOAuthRefresh(options: {
  site: WorkBuddyOAuthSite;
  store: WorkBuddyCredentialStore;
  label?: string;
  loginCommand?: string;
}): Promise<number> {
  const abortController = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => abortController.abort());
  }
  try {
    const provider = new RefreshingOAuthProvider({
      store: options.store,
      site: options.site,
      ...(options.loginCommand ? { loginCommand: options.loginCommand } : {}),
    });
    await provider.refreshNow(abortController.signal);
    console.info(`${options.label ?? options.site.id} OAuth credential refreshed (${options.store.location ?? "OS secure storage"}).`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown authentication error";
    console.error(`OAuth refresh failed: ${message}`);
    return 1;
  }
}
