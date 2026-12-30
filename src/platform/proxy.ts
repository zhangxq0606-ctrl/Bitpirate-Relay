export const DOMESTIC_NO_PROXY_HOSTS = [
  "localhost",
  "127.0.0.1",
  "::1",
  "copilot.tencent.com",
  "www.codebuddy.cn",
] as const;

export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

/**
 * Ensures loopback and China WorkBuddy endpoints bypass ambient proxy settings
 * while preserving all caller-configured proxy URLs and existing NO_PROXY items.
 */
export function mergeDomesticNoProxy(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const merged = appendHosts(env.NO_PROXY ?? env.no_proxy ?? "", DOMESTIC_NO_PROXY_HOSTS);
  env.NO_PROXY = merged;
  if (env.no_proxy !== undefined) env.no_proxy = merged;
  return env;
}

export function snapshotProxyEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value.length > 0) snapshot[key] = value;
  }
  snapshot.NO_PROXY = appendHosts(snapshot.NO_PROXY ?? snapshot.no_proxy ?? "", DOMESTIC_NO_PROXY_HOSTS);
  if (snapshot.no_proxy !== undefined) snapshot.no_proxy = snapshot.NO_PROXY;
  return snapshot;
}

function appendHosts(existing: string, hosts: readonly string[]): string {
  const entries = existing
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  const seen = new Set(entries.map(item => item.toLowerCase()));
  for (const host of hosts) {
    if (!seen.has(host.toLowerCase())) {
      entries.push(host);
      seen.add(host.toLowerCase());
    }
  }
  return entries.join(",");
}
