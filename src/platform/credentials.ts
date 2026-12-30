import type { WorkBuddyCredentialStore } from "../adapters/workbuddy/auth.js";
import { RelayError } from "../core/errors.js";
import { MacOSKeychainCredentialStore } from "./macos-keychain.js";
import { WindowsDpapiCredentialStore } from "./windows-dpapi.js";

export function createCredentialStore(
  slotId: string,
  label: string,
  options: { platform?: NodeJS.Platform; credentialsDir?: string; runtimeDir?: string } = {},
): WorkBuddyCredentialStore {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return new WindowsDpapiCredentialStore(slotId, options.credentialsDir);
  }
  if (platform === "darwin") {
    return new MacOSKeychainCredentialStore(
      slotId,
      label,
      options.runtimeDir ? { runtimeDir: options.runtimeDir } : {},
    );
  }
  throw new RelayError({
    code: "UPSTREAM_AUTH_FAILED",
    message: `No built-in OS credential store for platform "${platform}". Implement WorkBuddyCredentialStore to add support.`,
    status: 500,
  });
}
