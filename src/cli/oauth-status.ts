import type { WorkBuddyCredentialStore, WorkBuddyOAuthSite } from "../adapters/workbuddy/auth.js";

export interface AuthStatusEntry {
  site: WorkBuddyOAuthSite;
  store: WorkBuddyCredentialStore;
  loginCommand: string;
  refreshCommand: string;
  accountId: string;
  label: string;
}

export interface AuthStatusLine {
  siteId: string;
  label: string;
  state: "authorized" | "expiring" | "expired" | "missing" | "error";
  detail: string;
}

export function describeAuthStatus(
  status: {
    siteId: string;
    label: string;
    authorized: boolean;
    accessTokenPresent: boolean;
    refreshTokenPresent: boolean;
    expiresAt?: number;
    uidPresent: boolean;
    enterpriseIdPresent: boolean;
    error?: string;
  },
  nowSeconds: number,
  commands: { loginCommand: string; refreshCommand: string },
): AuthStatusLine {
  if (status.error) {
    return { siteId: status.siteId, label: status.label, state: "error", detail: status.error };
  }
  if (!status.authorized) {
    return { siteId: status.siteId, label: status.label, state: "missing", detail: `not signed in; run: ${commands.loginCommand}` };
  }

  const remaining = (status.expiresAt ?? 0) - nowSeconds;
  const scope = [
    status.accessTokenPresent ? "access" : "",
    status.refreshTokenPresent ? "refresh" : "",
    status.uidPresent ? "uid" : "",
    status.enterpriseIdPresent ? "enterpriseId" : "",
  ].filter(Boolean).join("/");
  const expiresText = remaining >= 0
    ? `expires in ${formatDuration(remaining)}`
    : `expired ${formatDuration(-remaining)} ago`;

  if (remaining < 0) {
    return {
      siteId: status.siteId,
      label: status.label,
      state: "expired",
      detail: `${expiresText} (${scope}); ${status.refreshTokenPresent ? `run: ${commands.refreshCommand}` : `no refresh token; run: ${commands.loginCommand}`}`,
    };
  }
  if (remaining <= 5 * 60) {
    return {
      siteId: status.siteId,
      label: status.label,
      state: "expiring",
      detail: `${expiresText} (${scope}); auto-refreshes before expiry`,
    };
  }
  return {
    siteId: status.siteId,
    label: status.label,
    state: "authorized",
    detail: `${expiresText} (${scope}); auto-refreshes within 5 min of expiry`,
  };
}

export async function collectAuthStatus(
  entries: AuthStatusEntry[],
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AuthStatusLine[]> {
  const lines: AuthStatusLine[] = [];
  for (const entry of entries) {
    try {
      const credential = await entry.store.load();
      lines.push(describeAuthStatus({
        siteId: entry.accountId,
        label: entry.label,
        authorized: Boolean(credential),
        accessTokenPresent: Boolean(credential?.accessToken),
        refreshTokenPresent: Boolean(credential?.refreshToken),
        ...(credential ? { expiresAt: credential.expiresAt } : {}),
        uidPresent: Boolean(credential?.uid),
        enterpriseIdPresent: Boolean(credential?.enterpriseId),
      }, nowSeconds, entry));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown credential store error";
      lines.push(describeAuthStatus({
        siteId: entry.accountId,
        label: entry.label,
        authorized: false,
        accessTokenPresent: false,
        refreshTokenPresent: false,
        uidPresent: false,
        enterpriseIdPresent: false,
        error: message,
      }, nowSeconds, entry));
    }
  }
  return lines;
}

/**
 * Returns 0 when at least one slot is authorized/expiring and no slot failed to read.
 */
export function authStatusExitCode(lines: readonly AuthStatusLine[]): number {
  const hasError = lines.some(line => line.state === "error");
  const hasUsable = lines.some(line => line.state === "authorized" || line.state === "expiring");
  return !hasError && hasUsable ? 0 : 1;
}

export async function runAuthStatus(entries: AuthStatusEntry[]): Promise<number> {
  const lines = await collectAuthStatus(entries);
  for (const line of lines) {
    console.info(`${line.siteId} (${line.label}): ${line.state} — ${line.detail}`);
  }
  return authStatusExitCode(lines);
}

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${Math.floor(hours / 24)}d`;
}
