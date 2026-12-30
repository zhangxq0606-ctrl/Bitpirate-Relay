import { setTimeout as delay } from "node:timers/promises";
import { WorkBuddyOAuthFlow, type WorkBuddyCredential, type WorkBuddyCredentialStore, type WorkBuddyOAuthSite } from "../adapters/workbuddy/auth.js";
import { openBrowser } from "../platform/browser.js";

export interface OAuthLoginOptions {
  site: WorkBuddyOAuthSite;
  store: WorkBuddyCredentialStore;
  commandName: string;
  label?: string;
  otherAccountStores?: WorkBuddyCredentialStore[];
  onSaved?: () => Promise<void>;
}

export async function saveOAuthCredential(
  options: Pick<OAuthLoginOptions, "store" | "otherAccountStores">,
  credential: WorkBuddyCredential,
): Promise<void> {
  for (const otherStore of options.otherAccountStores ?? []) {
    const other = await otherStore.load();
    if (other) {
      if (!other.uid || !credential.uid) {
        throw new Error("Could not verify that the authorized account differs from another saved slot. Nothing was overwritten.");
      }
      if (other.uid === credential.uid) {
        throw new Error("This browser session belongs to an account already saved in another slot. Switch accounts in the browser and retry.");
      }
    }
  }
  await options.store.save(credential);
}

export async function runOAuthLogin(options: OAuthLoginOptions): Promise<number> {
  const abortController = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => abortController.abort());
  }

  try {
    console.info(`Creating browser OAuth session for ${options.label ?? options.site.id}...`);
    const flow = new WorkBuddyOAuthFlow({ site: options.site });
    const session = await flow.start(abortController.signal);
    console.info(`Complete authorization in your browser: ${session.authUrl}`);
    try {
      await openBrowser(session.authUrl);
    } catch {
      console.info("Could not open browser automatically; visit the URL above manually.");
    }

    while (Date.now() < session.expiresAt) {
      const credential = await flow.poll(session, abortController.signal);
      if (credential) {
        await saveOAuthCredential(options, credential);
        if (options.onSaved) await options.onSaved();
        console.info(`${options.label ?? options.site.id} OAuth succeeded; credential saved to ${options.store.location ?? "OS secure storage"}.`);
        return 0;
      }
      await delay(2_000, undefined, { signal: abortController.signal });
    }
    console.error(`Authorization timed out. Run ${options.commandName} again.`);
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown authentication error";
    console.error(`OAuth login failed: ${message}`);
    return 1;
  }
}
