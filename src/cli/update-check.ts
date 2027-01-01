import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeSecureFile } from "../platform/paths.js";

export const PACKAGE_NAME = "bitpirate-relay";
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_FETCH_TIMEOUT_MS = 2_000;
export const DEFAULT_REGISTRY_URLS: readonly string[] = [
  `https://registry.npmjs.org/${PACKAGE_NAME}/latest`,
  `https://registry.npmmirror.com/${PACKAGE_NAME}/latest`,
];

const STRICT_SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export interface UpdateCache {
  checkedAt: number;
  latestVersion: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
}

let cachedPackageVersion: string | undefined;

export function readPackageVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, "../.."), resolve(here, "../../..")]) {
    try {
      const pkg = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8")) as { version?: string };
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        cachedPackageVersion = pkg.version.trim();
        return cachedPackageVersion;
      }
    } catch { /* Try next candidate. */ }
  }
  return "0.0.0";
}

export function isUpdateCheckDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const optOut = env.BPR_NO_UPDATE_CHECK?.trim().toLowerCase();
  if (optOut === "1" || optOut === "true" || optOut === "yes") return true;
  const ci = env.CI?.trim().toLowerCase();
  return ci === "1" || ci === "true";
}

export function parseSemver(version: string): readonly [number, number, number] | undefined {
  const match = STRICT_SEMVER.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
}

export function isNewerVersion(current: string, latest: string): boolean {
  const cur = parseSemver(current);
  const nxt = parseSemver(latest);
  if (!cur || !nxt) return false;
  if (nxt[0] !== cur[0]) return nxt[0] > cur[0];
  if (nxt[1] !== cur[1]) return nxt[1] > cur[1];
  return nxt[2] > cur[2];
}

export function formatUpdateNotice(currentVersion: string, latestVersion: string): string | undefined {
  if (!isNewerVersion(currentVersion, latestVersion)) return undefined;
  return `Update available: v${currentVersion} -> v${latestVersion} — run: npm i -g ${PACKAGE_NAME}@latest && bpr serve restart`;
}

export async function readUpdateCache(cachePath: string): Promise<UpdateCache | undefined> {
  const raw = await readFile(cachePath, "utf8").catch(() => undefined);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<UpdateCache>;
    if (
      typeof parsed.checkedAt === "number"
      && Number.isFinite(parsed.checkedAt)
      && typeof parsed.latestVersion === "string"
      && parseSemver(parsed.latestVersion) !== undefined
    ) {
      return { checkedAt: parsed.checkedAt, latestVersion: parsed.latestVersion.trim() };
    }
  } catch { /* Ignore corrupted cache. */ }
  return undefined;
}

export async function fetchLatestVersion(options: {
  fetch?: typeof fetch;
  urls?: readonly string[];
  timeoutMs?: number;
} = {}): Promise<string | undefined> {
  const fetchFn = options.fetch ?? fetch;
  const urls = options.urls ?? DEFAULT_REGISTRY_URLS;
  const timeoutMs = options.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS;
  for (const url of urls) {
    try {
      const response = await fetchFn(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) continue;
      const data = await response.json() as { version?: unknown };
      if (typeof data.version === "string" && parseSemver(data.version) !== undefined) {
        return data.version.trim();
      }
    } catch {
      // Best-effort network probe: try next mirror or give up silently.
    }
  }
  return undefined;
}

export async function refreshUpdateCacheIfStale(options: {
  cachePath: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  intervalMs?: number;
  fetch?: typeof fetch;
  urls?: readonly string[];
  timeoutMs?: number;
}): Promise<UpdateCache | undefined> {
  const env = options.env ?? process.env;
  if (isUpdateCheckDisabled(env)) return undefined;
  const nowMs = options.nowMs ?? Date.now();
  const intervalMs = options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  const cached = await readUpdateCache(options.cachePath);
  if (cached && nowMs - cached.checkedAt >= 0 && nowMs - cached.checkedAt < intervalMs) {
    return cached;
  }
  const latestVersion = await fetchLatestVersion({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.urls ? { urls: options.urls } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (!latestVersion) return cached;
  const next: UpdateCache = { checkedAt: nowMs, latestVersion };
  await writeSecureFile(options.cachePath, `${JSON.stringify(next, null, 2)}\n`).catch(() => undefined);
  return next;
}

export async function checkForUpdate(options: {
  cachePath: string;
  currentVersion?: string;
  allowNetwork?: boolean;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  intervalMs?: number;
  fetch?: typeof fetch;
  urls?: readonly string[];
  timeoutMs?: number;
}): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion ?? readPackageVersion();
  const env = options.env ?? process.env;
  if (isUpdateCheckDisabled(env)) {
    return { currentVersion, updateAvailable: false };
  }
  const cache = options.allowNetwork
    ? await refreshUpdateCacheIfStale(options)
    : await readUpdateCache(options.cachePath);
  if (!cache) return { currentVersion, updateAvailable: false };
  return {
    currentVersion,
    latestVersion: cache.latestVersion,
    updateAvailable: isNewerVersion(currentVersion, cache.latestVersion),
  };
}

export async function printCachedUpdateNotice(
  cachePath: string,
  currentVersion: string = readPackageVersion(),
  env: NodeJS.ProcessEnv = process.env,
  write: (line: string) => void = line => console.error(line),
): Promise<boolean> {
  const result = await checkForUpdate({ cachePath, currentVersion, allowNetwork: false, env });
  if (!result.updateAvailable || !result.latestVersion) return false;
  const notice = formatUpdateNotice(currentVersion, result.latestVersion);
  if (!notice) return false;
  write(notice);
  return true;
}
