import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, appendFile, chmod, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWorkBuddyRuntime, type WorkBuddyProviderEntry } from "../adapters/workbuddy/backends.js";
import { closeRelayServer, resolveChatTimeouts } from "../api/chat-lifecycle.js";
import { createRelayServer } from "../api/server.js";
import {
  DEFAULT_PROVIDER_ID,
  DEFAULT_SERVICE_PORT,
  MIN_API_KEY_LENGTH,
  resolveConfiguredAccounts,
  resolveContextBudget,
  resolveOutputBudget,
  resolveProviderId,
} from "../config/env.js";
import { loadUserConfig } from "../config/store.js";
import { createFileSink, createUsageLedger } from "../observability/logger.js";
import {
  hasLaunchAgentPlist,
  inspectAutostart,
  installAutostart,
  startMacOSLaunchAgent,
  stopMacOSLaunchAgent,
  uninstallAutostart,
} from "../platform/autostart.js";
import { ensureSecureDir, resolveAppPaths, writeSecureFile } from "../platform/paths.js";
import { mergeDomesticNoProxy } from "../platform/proxy.js";
import { buildAuthStatusEntries } from "./auth-cli.js";
import {
  buildOpenAIClientSummary,
  buildPiModelsConfig,
  mergePiModelsConfig,
  removeProviderFromOpenCodeConfig,
  removeProviderFromPiModelsConfig,
} from "./client-config.js";
import { collectAuthStatus } from "./oauth-status.js";
import { buildOpenCodeInlineConfig, buildRouteDescriptors, resolveDefaultRouteId, stripJsonc } from "./opencode-launch.js";
import {
  checkForUpdate,
  formatUpdateNotice,
  isNewerVersion,
  isUpdateCheckDisabled,
  printCachedUpdateNotice,
  readPackageVersion,
  refreshUpdateCacheIfStale,
  UPDATE_CHECK_INTERVAL_MS,
} from "./update-check.js";

const LOOPBACK = "127.0.0.1";
const PRE_REFRESH_WINDOW_SECONDS = 30 * 60;
const PRE_REFRESH_INTERVAL_MS = 10 * 60_000;
const PRE_REFRESH_INITIAL_DELAY_MS = 15_000;
const UPDATE_CHECK_INITIAL_DELAY_MS = 30_000;
const MAX_SERVICE_LOG_BYTES = 1024 * 1024;
const serviceScriptPath = fileURLToPath(import.meta.url);

type StableState = { port: number; apiKey: string };
type LiveState = { port: number; pid: number; startedAt: string };

function sanitizeServiceDetail(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value);
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const redacted = collapsed.replace(/[A-Za-z0-9+/=_-]{40,}/g, "[REDACTED]");
  return redacted.length > 300 ? `${redacted.slice(0, 300)}…` : redacted;
}

function createServiceLogger(path = resolveAppPaths().serviceLogPath): (event: string, fields?: Record<string, unknown>) => Promise<void> {
  let pending: Promise<void> = Promise.resolve();
  let ready = false;
  return (event, fields = {}) => {
    const line = JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields });
    pending = pending.then(async () => {
      try {
        if (!ready) {
          await ensureSecureDir(dirname(path));
          ready = true;
        }
        const info = await stat(path).catch(() => undefined);
        if (info && info.size > MAX_SERVICE_LOG_BYTES) await rename(path, `${path}.1`).catch(() => undefined);
        await appendFile(path, `${line}\n`, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
      } catch {
        // Logging failures must never break daemon execution.
      }
    });
    return pending;
  };
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid BPR_SERVICE_PORT: ${value}`);
  return port;
}

async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(path, "utf8").catch(() => undefined);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`Corrupted ${path}; delete it and rerun bpr serve install`);
  }
}

async function stableState(): Promise<StableState> {
  const paths = resolveAppPaths();
  const stored = await readJson(paths.stableStatePath) as StableState | undefined;
  const requestedPort = parsePort(process.env.BPR_SERVICE_PORT);
  if (stored) {
    if (requestedPort !== undefined && stored.port !== requestedPort) {
      throw new Error(`service-key.json points at port ${stored.port}; delete it to switch BPR_SERVICE_PORT, then rerun bpr serve install`);
    }
    if (typeof stored.port !== "number" || typeof stored.apiKey !== "string" || stored.apiKey.length < MIN_API_KEY_LENGTH) {
      throw new Error(`Corrupted ${paths.stableStatePath}; delete it and rerun bpr serve install`);
    }
    return stored;
  }
  const state: StableState = {
    port: requestedPort ?? DEFAULT_SERVICE_PORT,
    apiKey: randomBytes(32).toString("hex"),
  };
  await writeSecureFile(paths.stableStatePath, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

async function probe(): Promise<LiveState | undefined> {
  const paths = resolveAppPaths();
  const stored = await readJson(paths.liveStatePath) as LiveState | undefined;
  if (!stored || !Number.isInteger(stored.pid)) return undefined;
  try {
    process.kill(stored.pid, 0);
  } catch {
    return undefined;
  }
  try {
    const response = await fetch(`http://${LOOPBACK}:${stored.port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return undefined;
  } catch {
    return undefined;
  }
  return stored;
}

async function waitForProbe(timeoutMs = 10_000): Promise<LiveState | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = await probe();
    if (live) return live;
    await new Promise<void>(resolve => setTimeout(resolve, 200));
  }
  return undefined;
}

function startPreRefreshLoop(
  providers: readonly WorkBuddyProviderEntry[],
  logService: (event: string, fields?: Record<string, unknown>) => Promise<void>,
): () => void {
  let active = false;
  const sweep = async () => {
    if (active) return;
    active = true;
    try {
      for (const entry of providers) {
        try {
          const outcome = await entry.provider.refreshIfNeeded(PRE_REFRESH_WINDOW_SECONDS);
          if (outcome === "refreshed") {
            await logService("auth.pre_refresh", { source: entry.slotId, outcome });
          }
        } catch (error) {
          await logService("auth.pre_refresh_failed", {
            source: entry.slotId,
            error: sanitizeServiceDetail(error),
          });
        }
      }
    } finally {
      active = false;
    }
  };
  const initialTimer = setTimeout(() => void sweep(), PRE_REFRESH_INITIAL_DELAY_MS);
  initialTimer.unref?.();
  const intervalTimer = setInterval(() => void sweep(), PRE_REFRESH_INTERVAL_MS);
  intervalTimer.unref?.();
  return () => {
    clearTimeout(initialTimer);
    clearInterval(intervalTimer);
  };
}

function startUpdateCheckLoop(
  cachePath: string,
  currentVersion: string,
  logService: (event: string, fields?: Record<string, unknown>) => Promise<void>,
): () => void {
  if (isUpdateCheckDisabled(process.env)) return () => {};
  let active = false;
  let lastLoggedVersion: string | undefined;
  const sweep = async () => {
    if (active) return;
    active = true;
    try {
      const cache = await refreshUpdateCacheIfStale({ cachePath });
      if (cache && isNewerVersion(currentVersion, cache.latestVersion) && cache.latestVersion !== lastLoggedVersion) {
        lastLoggedVersion = cache.latestVersion;
        await logService("update.available", { currentVersion, latestVersion: cache.latestVersion });
      }
    } finally {
      active = false;
    }
  };
  const initialTimer = setTimeout(() => void sweep(), UPDATE_CHECK_INITIAL_DELAY_MS);
  initialTimer.unref?.();
  const intervalTimer = setInterval(() => void sweep(), UPDATE_CHECK_INTERVAL_MS);
  intervalTimer.unref?.();
  return () => {
    clearTimeout(initialTimer);
    clearInterval(intervalTimer);
  };
}

async function childMain(): Promise<void> {
  const paths = resolveAppPaths();
  const logService = createServiceLogger(paths.serviceLogPath);
  const stable = await stableState();
  const userConfig = await loadUserConfig(paths);
  const { accounts, catalog } = resolveConfiguredAccounts(userConfig, process.env);
  const runtime = createWorkBuddyRuntime(
    accounts,
    catalog,
    process.env.WORKBUDDY_API_KEY?.trim() ? { chinaApiKey: process.env.WORKBUDDY_API_KEY.trim() } : {},
  );
  const logSink = createFileSink(paths.logPath);
  const ledgerSink = createUsageLedger(paths.ledgerPath);
  const startedAt = new Date().toISOString();
  const currentVersion = readPackageVersion();
  const server = createRelayServer(
    { host: LOOPBACK, port: stable.port, apiKey: stable.apiKey },
    {
      models: runtime.routes,
      chatTimeouts: resolveChatTimeouts(process.env),
      ...(logSink ? { logSink } : {}),
      ...(ledgerSink ? { ledgerSink } : {}),
      statusProvider: async () => {
        const update = await checkForUpdate({ cachePath: paths.updateCheckPath, currentVersion, allowNetwork: false });
        return {
          pid: process.pid,
          version: currentVersion,
          ...(update.updateAvailable && update.latestVersion ? { latestVersion: update.latestVersion } : {}),
          startedAt,
          models: runtime.routes.map(route => route.id),
          auth: await Promise.all(runtime.providers.map(async entry => ({
            source: entry.slotId,
            ...(await entry.provider.inspect()),
          }))),
        };
      },
    },
  );
  await new Promise<void>(resolve => server.listen(stable.port, LOOPBACK, resolve));
  const live: LiveState = { port: stable.port, pid: process.pid, startedAt };
  await writeSecureFile(paths.liveStatePath, `${JSON.stringify(live, null, 2)}\n`);
  const stopPreRefresh = startPreRefreshLoop(runtime.providers, logService);
  const stopUpdateCheck = startUpdateCheckLoop(paths.updateCheckPath, currentVersion, logService);
  void logService("daemon.started", { port: stable.port, pid: process.pid, version: currentVersion, modelCount: runtime.routes.length });
  process.send?.({ port: stable.port });

  let exiting = false;
  const exit = async (code = 0): Promise<void> => {
    if (exiting) return;
    exiting = true;
    stopPreRefresh();
    stopUpdateCheck();
    await rm(paths.liveStatePath, { force: true }).catch(() => undefined);
    process.exit(code);
  };
  process.on("uncaughtException", (error) => {
    void (async () => {
      await logService("daemon.uncaught_exception", { error: sanitizeServiceDetail(error) });
      await exit(1);
    })();
  });
  process.on("unhandledRejection", (reason) => {
    void (async () => {
      await logService("daemon.unhandled_rejection", { error: sanitizeServiceDetail(reason) });
      await exit(1);
    })();
  });
  process.on("SIGTERM", () => {
    void (async () => {
      await logService("daemon.stopping", { signal: "SIGTERM" });
      await closeRelayServer(server).catch(() => undefined);
      await exit(0);
    })();
  });
  process.on("SIGINT", () => {
    void (async () => {
      await logService("daemon.stopping", { signal: "SIGINT" });
      await closeRelayServer(server).catch(() => undefined);
      await exit(0);
    })();
  });
  process.on("message", (message: unknown) => {
    if (message !== "shutdown") return;
    void (async () => {
      await logService("daemon.stopping", { signal: "shutdown" });
      await closeRelayServer(server).catch(() => undefined);
      await exit(0);
    })();
  });
}

/**
 * Returns a copy of `env` with loopback and domestic WorkBuddy endpoints merged
 * into NO_PROXY so detached daemons launched via Windows VBS autostart bypass
 * ambient proxies consistently with `bin/bpr.js` and macOS LaunchAgent plists.
 */
export function daemonSpawnEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return mergeDomesticNoProxy({ ...env });
}

async function start(): Promise<LiveState> {
  const existing = await probe();
  if (existing) return existing;
  const stable = await stableState();

  if (process.platform === "darwin" && await hasLaunchAgentPlist()) {
    await startMacOSLaunchAgent();
    const live = await waitForProbe(10_000);
    if (live) return live;
    throw new Error("launchd could not start Bitpirate Relay; check service.err.log and service.log");
  }

  const child = spawn(process.execPath, [...process.execArgv, serviceScriptPath, "--serve"], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: daemonSpawnEnv(process.env),
    windowsHide: true,
  });
  return await new Promise<LiveState>((resolveState, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("bpr serve timed out while starting")); }, 10_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("message", message => {
      clearTimeout(timer);
      const port = (message as { port?: unknown }).port;
      if (port !== stable.port) { reject(new Error(`bpr serve started on unexpected port (${String(port)})`)); return; }
      child.disconnect();
      child.unref();
      void probe().then(live => {
        if (live) resolveState(live);
        else reject(new Error("bpr serve started but did not become reachable"));
      });
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`bpr serve exited during startup (${code ?? "signal"}); the port may already be in use`));
    });
  });
}

export async function isDaemonPidVerified(
  port: number,
  expectedPid: number,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchFn(`http://${LOOPBACK}:${port}/v1/status`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const payload = await response.json() as { pid?: unknown };
    return payload.pid === expectedPid;
  } catch {
    return false;
  }
}

async function stop(): Promise<void> {
  const paths = resolveAppPaths();
  // Unload macOS LaunchAgent before killing so KeepAlive does not respawn the daemon.
  await stopMacOSLaunchAgent();
  const stored = await readJson(paths.liveStatePath) as LiveState | undefined;
  if (!stored) {
    console.log("bpr serve: no running daemon");
    return;
  }
  try {
    process.kill(stored.pid, 0);
  } catch {
    await rm(paths.liveStatePath, { force: true });
    console.log("bpr serve: removed stale daemon state (process already exited)");
    return;
  }
  const stable = await readJson(paths.stableStatePath).catch(() => undefined) as Partial<StableState> | undefined;
  const verified = typeof stable?.apiKey === "string"
    && await isDaemonPidVerified(stored.port, stored.pid, stable.apiKey);
  if (!verified) {
    await rm(paths.liveStatePath, { force: true }).catch(() => undefined);
    console.log("bpr serve: removed stale daemon state (stored PID does not match a running Bitpirate Relay daemon)");
    return;
  }
  process.kill(stored.pid, "SIGTERM");
  for (let wait = 0; wait < 25; wait++) {
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    try { process.kill(stored.pid, 0); } catch {
      await rm(paths.liveStatePath, { force: true }).catch(() => undefined);
      console.log("bpr serve: daemon stopped");
      return;
    }
  }
  throw new Error("bpr serve: SIGTERM sent but process is still exiting");
}

async function status(): Promise<void> {
  const paths = resolveAppPaths();
  const live = await probe();
  const autostart = await inspectAutostart();
  if (live) {
    console.log(`bpr serve: running (port ${live.port}, pid ${live.pid}, started ${live.startedAt})`);
    console.log(`autostart: ${autostart.summary}`);
    await printCachedUpdateNotice(paths.updateCheckPath);
    return;
  }
  const configured = await readJson(paths.stableStatePath) as StableState | undefined;
  console.log(`bpr serve: stopped (${configured ? `configured port ${configured.port}` : "not initialized; run bpr serve install"})`);
  console.log(`autostart: ${autostart.summary}`);
  await printCachedUpdateNotice(paths.updateCheckPath);
  process.exitCode = 1;
}

interface ConfigTarget { path: string; content: string }

async function globalConfigTarget(): Promise<ConfigTarget> {
  const directory = resolveAppPaths().opencodeConfigDir;
  const candidates = ["opencode.jsonc", "opencode.json"];
  for (const name of candidates) {
    const path = join(directory, name);
    const content = await readFile(path, "utf8").catch(() => undefined);
    if (content !== undefined) return { path, content };
  }
  return { path: join(directory, candidates[0]!), content: "" };
}

async function writeGlobalConfig(stable: StableState): Promise<string> {
  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);
  const providerId = resolveProviderId(userConfig, process.env);
  const { accounts, catalog } = resolveConfiguredAccounts(userConfig, process.env);
  const descriptors = buildRouteDescriptors(accounts, catalog);
  const preferredModel = resolveDefaultRouteId(descriptors, userConfig);
  const target = await globalConfigTarget();

  const merged = buildOpenCodeInlineConfig({
    port: stable.port,
    providerId,
    existingContent: target.content,
    descriptors,
    ...(preferredModel ? { preferredModel } : {}),
    apiKey: stable.apiKey,
    contextBudget: resolveContextBudget(userConfig),
    outputBudget: resolveOutputBudget(userConfig),
  });
  const text = `${JSON.stringify(JSON.parse(merged), null, 2)}\n`;
  const backup = `${target.path}.bpr-serve.bak`;
  const hasBackup = await access(backup).then(() => true).catch(() => false);
  if (!hasBackup && target.content) {
    await writeSecureFile(backup, target.content);
  }
  await writeSecureFile(target.path, text);
  return `Updated ${target.path} (provider "${providerId}"${!hasBackup && target.content ? `, backup saved to ${backup}` : ""})`;
}

export function inspectGlobalRelayConfig(
  rawContent: string,
  expectedPort: number,
  expectedApiKey: string,
  providerId = DEFAULT_PROVIDER_ID,
): {
  validJson: boolean;
  model?: string;
  baseURL?: string;
  portMatches: boolean;
  apiKeyMatches: boolean;
  modelCount: number;
} {
  if (!rawContent.trim()) return { validJson: false, portMatches: false, apiKeyMatches: false, modelCount: 0 };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripJsonc(rawContent)) as Record<string, unknown>;
  } catch {
    return { validJson: false, portMatches: false, apiKeyMatches: false, modelCount: 0 };
  }
  const provider = (parsed.provider ?? parsed.providers) as Record<string, unknown> | undefined;
  const entry = provider?.[providerId] as Record<string, unknown> | undefined;
  const options = (entry?.options ?? entry?.settings) as Record<string, unknown> | undefined;
  const baseURL = typeof options?.baseURL === "string" ? options.baseURL : undefined;
  const apiKey = typeof options?.apiKey === "string" ? options.apiKey : undefined;
  const modelCount = entry?.models && typeof entry.models === "object" && !Array.isArray(entry.models)
    ? Object.keys(entry.models as Record<string, unknown>).length
    : 0;
  return {
    validJson: true,
    ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
    ...(baseURL === undefined ? {} : { baseURL }),
    portMatches: baseURL === `http://${LOOPBACK}:${expectedPort}/v1`,
    apiKeyMatches: apiKey === expectedApiKey,
    modelCount,
  };
}

export type ServiceClientTarget = "opencode" | "pi" | "all" | "none";

function parseClientTarget(args: readonly string[], fallback: ServiceClientTarget): ServiceClientTarget {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg === "--client") {
      value = args[++i];
    } else if (arg.startsWith("--client=")) {
      value = arg.slice("--client=".length);
    } else {
      throw new Error(`Unexpected option: ${arg}`);
    }
    if (value !== "opencode" && value !== "pi" && value !== "all" && value !== "none") {
      throw new Error(`Invalid --client value "${value ?? ""}". Expected opencode, pi, all, or none.`);
    }
    return value;
  }
  return fallback;
}

async function writePiConfig(stable: StableState): Promise<string> {
  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);
  const providerId = resolveProviderId(userConfig, process.env);
  const { accounts, catalog } = resolveConfiguredAccounts(userConfig, process.env);
  const descriptors = buildRouteDescriptors(accounts, catalog);
  const existing = await readFile(paths.piModelsPath, "utf8").catch(() => "");
  const merged = mergePiModelsConfig(existing, {
    baseUrl: `http://${LOOPBACK}:${stable.port}/v1`,
    providerId,
    descriptors,
    contextBudget: resolveContextBudget(userConfig),
    outputBudget: resolveOutputBudget(userConfig),
    apiKey: stable.apiKey,
  });
  const backup = `${paths.piModelsPath}.bpr-serve.bak`;
  const hasBackup = await access(backup).then(() => true).catch(() => false);
  if (!hasBackup && existing) {
    await writeSecureFile(backup, existing);
  }
  await writeSecureFile(paths.piModelsPath, merged);
  return `Updated ${paths.piModelsPath} (provider "${providerId}"${!hasBackup && existing ? `, backup saved to ${backup}` : ""})`;
}

export async function installService(options: { client?: ServiceClientTarget } = {}): Promise<void> {
  const client = options.client ?? "opencode";
  const stable = await stableState();
  if (await probe()) await stop();
  const live = await start();
  console.log(`bpr serve: running (port ${live.port}, pid ${live.pid})`);
  if (client === "opencode" || client === "all") {
    console.log(await writeGlobalConfig(stable));
  }
  if (client === "pi" || client === "all") {
    console.log(await writePiConfig(stable));
  }
  if (client === "none") {
    console.log(`Daemon ready at http://${LOOPBACK}:${stable.port}/v1 (key file: ${resolveAppPaths().stableStatePath})`);
  }
}

export async function installServiceAutostart(): Promise<void> {
  console.log(await installAutostart(serviceScriptPath, {
    stopDetached: async () => {
      if (await probe()) await stop();
    },
  }));
  if (process.platform === "darwin") {
    const live = await waitForProbe(10_000);
    if (live) console.log(`bpr serve: running via LaunchAgent (port ${live.port}, pid ${live.pid})`);
  }
}

export async function uninstallService(options: { client?: Exclude<ServiceClientTarget, "none"> } = {}): Promise<void> {
  const client = options.client ?? "all";
  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);
  const providerId = resolveProviderId(userConfig, process.env);

  await stop();
  console.log((await uninstallAutostart()).join("; "));

  if (client === "opencode" || client === "all") {
    const target = await globalConfigTarget();
    if (target.content.trim()) {
      const updated = removeProviderFromOpenCodeConfig(target.content, providerId);
      if (updated.changed) {
        await writeSecureFile(target.path, updated.content);
        console.log(`Removed provider "${providerId}" from ${target.path}`);
      } else {
        console.log(`Provider "${providerId}" not present in ${target.path}`);
      }
    }
  }

  if (client === "pi" || client === "all") {
    const existing = await readFile(paths.piModelsPath, "utf8").catch(() => undefined);
    if (existing !== undefined && existing.trim()) {
      const updated = removeProviderFromPiModelsConfig(existing, providerId);
      if (updated.changed) {
        await writeSecureFile(paths.piModelsPath, updated.content);
        console.log(`Removed provider "${providerId}" from ${paths.piModelsPath}`);
      } else {
        console.log(`Provider "${providerId}" not present in ${paths.piModelsPath}`);
      }
    }
  }

  console.log("Note: OAuth credentials and usage.jsonl were kept. Run `bpr auth logout` to remove stored credentials.");
}

export async function runDoctor(options: { expectOpenCodeConfig?: boolean } = {}): Promise<boolean> {
  const expectOpenCodeConfig = options.expectOpenCodeConfig ?? true;
  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);
  const providerId = resolveProviderId(userConfig, process.env);
  const configured = await readJson(paths.stableStatePath).catch(() => undefined) as StableState | undefined;
  const live = await probe();
  let liveStatus: Record<string, unknown> | undefined;
  if (live && configured) {
    try {
      const response = await fetch(`http://${LOOPBACK}:${live.port}/v1/status`, {
        headers: { authorization: `Bearer ${configured.apiKey}` },
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) liveStatus = await response.json() as Record<string, unknown>;
    } catch { /* Reported below. */ }
  }
  const target = await globalConfigTarget();
  const configSummary = configured
    ? inspectGlobalRelayConfig(target.content, configured.port, configured.apiKey, providerId)
    : undefined;
  const authLines = await collectAuthStatus(buildAuthStatusEntries(userConfig));
  const autostart = await inspectAutostart();
  const currentVersion = readPackageVersion();
  const update = await checkForUpdate({ cachePath: paths.updateCheckPath, currentVersion, allowNetwork: true });

  console.log(`Version:       v${currentVersion}`);
  if (update.updateAvailable && update.latestVersion) {
    const notice = formatUpdateNotice(currentVersion, update.latestVersion);
    if (notice) console.log(`Update:        ${notice}`);
  } else if (update.latestVersion) {
    console.log(`Update:        up to date (latest v${update.latestVersion})`);
  }
  console.log(`Daemon:        ${live ? `running (port ${live.port}, pid ${live.pid}, started ${live.startedAt})` : "stopped"}`);
  if (liveStatus && Array.isArray(liveStatus.models)) {
    console.log(`Loaded routes: ${liveStatus.models.length}`);
  }
  console.log(`Provider ID:   ${providerId}`);
  console.log(`Global config: ${target.content ? target.path : "not found"}`);
  if (configSummary) {
    console.log(`  Check:       json=${configSummary.validJson}, port=${configSummary.portMatches}, key=${configSummary.apiKeyMatches}, models=${configSummary.modelCount}, default=${configSummary.model ?? "unset"}`);
  }
  console.log(`Autostart:     ${autostart.summary}`);
  console.log(`Data dir:      ${paths.dataDir}`);
  console.log("Auth slots:");
  for (const line of authLines) {
    console.log(`  - ${line.siteId} (${line.label}): ${line.state} — ${line.detail}`);
  }
  const anyUsable = authLines.some(line => line.state === "authorized" || line.state === "expiring");
  const prefix = `${providerId}/`;
  const defaultSlot = configSummary?.model?.startsWith(prefix)
    ? configSummary.model.slice(prefix.length).split("/")[0]
    : undefined;
  const defaultSlotHealthy = defaultSlot
    ? authLines.some(line => line.siteId === defaultSlot && (line.state === "authorized" || line.state === "expiring"))
    : anyUsable;
  const configHealthy = !expectOpenCodeConfig || Boolean(configSummary?.validJson && configSummary.portMatches && configSummary.apiKeyMatches);
  const healthy = Boolean(live && configHealthy && defaultSlotHealthy);
  if (!healthy) process.exitCode = 1;
  return healthy;
}

async function printClientConfig(target: string | undefined): Promise<void> {
  if (target !== "pi" && target !== "openai") {
    console.error("Usage: bpr serve print-config <pi|openai>");
    process.exitCode = 2;
    return;
  }
  const paths = resolveAppPaths();
  const userConfig = await loadUserConfig(paths);
  const providerId = resolveProviderId(userConfig, process.env);
  const { accounts, catalog } = resolveConfiguredAccounts(userConfig, process.env);
  const descriptors = buildRouteDescriptors(accounts, catalog);
  const stored = await readJson(paths.stableStatePath).catch(() => undefined) as Partial<StableState> | undefined;
  const port = typeof stored?.port === "number" && Number.isInteger(stored.port)
    ? stored.port
    : (parsePort(process.env.BPR_SERVICE_PORT) ?? DEFAULT_SERVICE_PORT);
  const baseUrl = `http://${LOOPBACK}:${port}/v1`;

  if (target === "pi") {
    console.log(JSON.stringify(buildPiModelsConfig({
      baseUrl,
      providerId,
      descriptors,
      contextBudget: resolveContextBudget(userConfig),
      outputBudget: resolveOutputBudget(userConfig),
    }), null, 2));
    return;
  }

  console.log(JSON.stringify(buildOpenAIClientSummary({
    baseUrl,
    keyFilePath: paths.stableStatePath,
    models: descriptors.map(d => d.id),
  }), null, 2));
}

function usage(): void {
  console.log(`Usage: bpr serve <install|start|stop|restart|status|autostart|off|uninstall|doctor|print-config>
  install [--client <opencode|pi|all|none>]
                         Start/restart the persistent daemon and merge provider config (default: opencode)
  start                  Start the persistent daemon if not already running
  stop                   Stop the daemon (unloads LaunchAgent first on macOS)
  restart                Stop and restart the daemon
  status                 Show daemon and autostart status
  autostart              Register login autostart (windowless VBS/schtasks on Windows, LaunchAgent on macOS)
  off                    Stop the daemon and remove autostart (keeps client configs)
  uninstall [--client <opencode|pi|all>]
                         Stop daemon, remove autostart, and remove provider entry from client configs (default: all)
  doctor                 Read-only diagnostics for daemon, config alignment, autostart, and auth slots
  print-config <target>  Print secret-free client config snippet (pi | openai)`);
  process.exitCode = 2;
}

export async function runService(args: string[]): Promise<void> {
  if (args[0] === "--serve") return await childMain();
  const command = args[0];
  if (command === "start") {
    const live = await start();
    console.log(`bpr serve: running (port ${live.port}, pid ${live.pid})`);
    await printCachedUpdateNotice(resolveAppPaths().updateCheckPath);
    return;
  }
  if (command === "stop") return await stop();
  if (command === "restart") {
    if (await probe()) await stop();
    const live = await start();
    console.log(`bpr serve: restarted (port ${live.port}, pid ${live.pid})`);
    await printCachedUpdateNotice(resolveAppPaths().updateCheckPath);
    return;
  }
  if (command === "status") return await status();
  if (command === "doctor") { await runDoctor(); return; }
  if (command === "print-config") return await printClientConfig(args[1]);
  if (command === "install") {
    const client = parseClientTarget(args.slice(1), "opencode");
    await installService({ client });
    await printCachedUpdateNotice(resolveAppPaths().updateCheckPath);
    return;
  }
  if (command === "autostart") {
    await installServiceAutostart();
    return;
  }
  if (command === "off") {
    await stop();
    console.log((await uninstallAutostart()).join("; "));
    return;
  }
  if (command === "uninstall") {
    const client = parseClientTarget(args.slice(1), "all");
    if (client === "none") throw new Error('Invalid --client value "none" for uninstall. Expected opencode, pi, or all.');
    await uninstallService({ client });
    return;
  }
  usage();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runService(process.argv.slice(2));
  } catch (error) {
    console.error(`bpr serve failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
