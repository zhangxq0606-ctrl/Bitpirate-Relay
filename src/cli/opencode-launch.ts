import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createWorkBuddyRuntime } from "../adapters/workbuddy/backends.js";
import { lookupModelCapability, modelVariants, PREFERRED_DEFAULT_MODELS, type ModelCapability } from "../adapters/workbuddy/catalog.js";
import { closeRelayServer, resolveChatTimeouts } from "../api/chat-lifecycle.js";
import { createRelayServer } from "../api/server.js";
import {
  DEFAULT_PROVIDER_ID,
  resolveConfiguredAccounts,
  resolveContextBudget,
  resolveOutputBudget,
  resolveProviderId,
  type ResolvedAccountSlot,
} from "../config/env.js";
import { loadUserConfig, type RelayUserConfig } from "../config/store.js";
import { createFileSink, createUsageLedger } from "../observability/logger.js";
import { resolveAppPaths } from "../platform/paths.js";
import { printCachedUpdateNotice, refreshUpdateCacheIfStale } from "./update-check.js";
import {
  describeOpenCodeConfig,
  describeShadowedRelayTransport,
  extractOpenCodePreferences,
  filterOpenCodeModels,
  launchOption,
  readOpenCodePreferences,
  resolveLaunchDirectory,
  type OpenCodePreferences,
} from "./opencode-config.js";

const LOOPBACK = "127.0.0.1";
type JsonObject = Record<string, unknown>;

export interface RouteDescriptor {
  id: string;
  slotId: string;
  slotLabel: string;
  upstreamModel: string;
  capability?: ModelCapability;
}

export function buildRouteDescriptors(
  accounts: readonly ResolvedAccountSlot[],
  catalog: readonly ModelCapability[],
): RouteDescriptor[] {
  const descriptors: RouteDescriptor[] = [];
  for (const slot of accounts) {
    for (const model of slot.models) {
      const capability = lookupModelCapability(model, slot.site, catalog);
      descriptors.push({
        id: `${slot.id}/${model}`,
        slotId: slot.id,
        slotLabel: slot.label,
        upstreamModel: model,
        ...(capability ? { capability } : {}),
      });
    }
  }
  return descriptors;
}

export function resolveDefaultRouteId(
  descriptors: readonly RouteDescriptor[],
  userConfig: RelayUserConfig = {},
  authorizedSlotIds?: ReadonlySet<string>,
): string | undefined {
  if (descriptors.length === 0) return undefined;
  const ids = descriptors.map(d => d.id);
  if (userConfig.defaultModel && ids.includes(userConfig.defaultModel)) return userConfig.defaultModel;

  const pickPreferred = (candidates: readonly RouteDescriptor[]): string | undefined => {
    for (const model of PREFERRED_DEFAULT_MODELS) {
      const match = candidates.find(d => d.upstreamModel === model);
      if (match) return match.id;
    }
    return candidates[0]?.id;
  };

  if (authorizedSlotIds && authorizedSlotIds.size > 0) {
    const authRoutes = descriptors.filter(d => authorizedSlotIds.has(d.slotId));
    const found = pickPreferred(authRoutes);
    if (found) return found;
  }
  return pickPreferred(descriptors);
}

function stripVariant(value: string, providerId: string): string {
  const prefix = `${providerId}/`;
  const id = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  const hash = id.indexOf("#");
  return hash === -1 ? id : id.slice(0, hash);
}

export interface BuildInlineConfigOptions {
  port: number;
  providerId?: string;
  existingContent?: string;
  descriptors: readonly RouteDescriptor[];
  preferredModel?: string;
  preferences?: OpenCodePreferences;
  cliModel?: string;
  apiKey?: string;
  contextBudget?: number;
  outputBudget?: number;
}

export function buildOpenCodeInlineConfig(options: BuildInlineConfigOptions): string {
  const providerId = options.providerId ?? DEFAULT_PROVIDER_ID;
  const prefix = `${providerId}/`;
  const apiKey = options.apiKey ?? "{env:BPR_API_KEY}";
  const preferences = options.preferences ?? {};
  const contextBudget = options.contextBudget ?? resolveContextBudget();
  const outputBudget = options.outputBudget ?? resolveOutputBudget();

  const existing = parseInlineConfig(options.existingContent);
  const existingProviders = asObject(existing.provider);
  const existingRelay = asObject(existingProviders[providerId]);
  const existingModels = asObject(existingRelay.models);
  const inlinePreferences = extractOpenCodePreferences(existing, providerId);

  const descriptorById = new Map(options.descriptors.map(d => [d.id, d]));
  const filteredIds = filterOpenCodeModels(
    options.descriptors.map(d => d.id),
    preferences,
    inlinePreferences,
    providerId,
  );
  if (filteredIds.length === 0) {
    throw new Error(`Provider "${providerId}" requires at least one enabled model; check model lists and OpenCode whitelist/blacklist`);
  }

  const relayModels = Object.fromEntries(filteredIds.map(id => {
    const descriptor = descriptorById.get(id)!;
    const capability = descriptor.capability;
    const inherited = preferences.models?.[id] ?? {};
    const custom = asObject(existingModels[id]);
    const defaults = modelVariants(capability);
    const inheritedVariants = asObject(inherited.variants);
    const customVariants = asObject(custom.variants);
    const variants = Object.fromEntries(
      [...new Set([...Object.keys(defaults), ...Object.keys(inheritedVariants), ...Object.keys(customVariants)])]
        .map(name => [name, { ...defaults[name], ...asObject(inheritedVariants[name]), ...asObject(customVariants[name]) }]),
    );
    const allowedEfforts = capability?.reasoningEfforts ?? [];
    for (const variant of Object.values(variants)) {
      if ((variant as JsonObject).disabled === true) continue;
      const effort = (variant as JsonObject).reasoningEffort;
      if (effort !== undefined && (typeof effort !== "string" || !allowedEfforts.includes(effort as never))) {
        throw new Error(`Unsupported reasoning effort in model configuration: ${id}`);
      }
    }
    const limit = { context: contextBudget, output: outputBudget, ...asObject(inherited.limit), ...asObject(custom.limit) };
    if ((limit as JsonObject).output === 0) (limit as JsonObject).output = outputBudget;
    for (const key of ["context", "output", "input"] as const) {
      const value = (limit as JsonObject)[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        throw new Error(`Invalid ${key} limit in model configuration: ${id}`);
      }
    }
    return [id, {
      ...custom,
      name: typeof custom.name === "string"
        ? custom.name
        : typeof inherited.name === "string"
          ? inherited.name
          : `${descriptor.upstreamModel} · ${descriptor.slotLabel}`,
      limit,
      modalities: { input: capability?.images ? ["text", "image"] : ["text"], output: ["text"] },
      ...(Object.keys(variants).length ? { variants } : {}),
    }];
  }));

  if (options.cliModel?.startsWith(prefix) && !filteredIds.includes(stripVariant(options.cliModel, providerId))) {
    throw new Error(`Requested model is disabled or not configured: ${options.cliModel}`);
  }
  const requested = options.cliModel ?? (typeof existing.model === "string" ? existing.model : preferences.model);
  const preferred = options.preferredModel && filteredIds.includes(options.preferredModel) ? options.preferredModel : filteredIds[0];
  const selected = requested && (!requested.startsWith(prefix) || filteredIds.includes(stripVariant(requested, providerId)))
    ? requested
    : `${prefix}${preferred}`;
  const compaction = { auto: true, ...preferences.compaction, ...asObject(existing.compaction) };
  if (typeof compaction.auto !== "boolean") throw new Error("OpenCode compaction.auto must be a boolean");

  return JSON.stringify({
    ...existing,
    model: selected,
    compaction,
    provider: {
      ...existingProviders,
      [providerId]: {
        ...existingRelay,
        name: typeof existingRelay.name === "string" ? existingRelay.name : "Bitpirate Relay",
        npm: "@ai-sdk/openai-compatible",
        options: {
          ...asObject(existingRelay.options),
          baseURL: `http://${LOOPBACK}:${options.port}/v1`,
          apiKey,
        },
        models: relayModels,
      },
    },
  });
}

export async function launchOpenCode(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const userConfig = await loadUserConfig();
  const providerId = resolveProviderId(userConfig, env);
  const { accounts, catalog } = resolveConfiguredAccounts(userConfig, env);
  const descriptors = buildRouteDescriptors(accounts, catalog);

  if (args[0] === "models") {
    const raw = args.includes("--raw");
    for (const descriptor of descriptors) console.log(raw ? descriptor.id : `${providerId}/${descriptor.id}`);
    return 0;
  }

  const skipAuthCheck = args.includes("--no-auth-check");
  const forwardArgs = skipAuthCheck ? args.filter(arg => arg !== "--no-auth-check") : args;

  const executable = resolveOpenCodeExecutable(env);
  const directory = resolveLaunchDirectory(forwardArgs);
  const shadowed = describeShadowedRelayTransport(directory, providerId);
  if (shadowed) console.error(shadowed);
  const preferences = await readOpenCodePreferences(executable, env, directory, providerId);
  const cliModel = ["auth", "providers"].includes(forwardArgs[0] ?? "") ? undefined : launchOption(forwardArgs, ["--model", "-m"]);

  const inlinePrefs = extractOpenCodePreferences(parseInlineConfig(env.OPENCODE_CONFIG_CONTENT), providerId);
  const enabledIds = new Set(filterOpenCodeModels(descriptors.map(d => d.id), preferences, inlinePrefs, providerId));
  const enabledDescriptors = descriptors.filter(d => enabledIds.has(d.id));
  const filteredAccounts = accounts.map(slot => ({
    ...slot,
    models: slot.models.filter(model => enabledIds.has(`${slot.id}/${model}`)),
  }));
  const chinaApiKey = env.WORKBUDDY_API_KEY?.trim();
  const runtime = createWorkBuddyRuntime(
    filteredAccounts,
    catalog,
    chinaApiKey ? { chinaApiKey } : {},
  );

  // Best-effort local inspection to prefer an already-authorized slot and fail fast if none exist.
  const authorizedSlots = new Set<string>();
  for (const entry of runtime.providers) {
    const snapshot = await entry.provider.inspect();
    if (snapshot.state === "authorized" || snapshot.state === "expiring") authorizedSlots.add(entry.slotId);
  }
  const isConfigOnly = forwardArgs[0] === "config";
  if (!isConfigOnly && !skipAuthCheck && !chinaApiKey && runtime.providers.length > 0 && authorizedSlots.size === 0) {
    console.error('No authorized WorkBuddy account found. Run "bpr init" (or "bpr auth login cn") first, or pass --no-auth-check to skip.');
    return 1;
  }
  const preferredModel = resolveDefaultRouteId(enabledDescriptors, userConfig, authorizedSlots);
  const inlineConfig = (port: number) => buildOpenCodeInlineConfig({
    port,
    providerId,
    ...(env.OPENCODE_CONFIG_CONTENT !== undefined ? { existingContent: env.OPENCODE_CONFIG_CONTENT } : {}),
    descriptors: enabledDescriptors,
    ...(preferredModel ? { preferredModel } : {}),
    preferences,
    ...(cliModel ? { cliModel } : {}),
    contextBudget: resolveContextBudget(userConfig),
    outputBudget: resolveOutputBudget(userConfig),
  });

  const preview = inlineConfig(0);
  if (isConfigOnly) {
    console.log(JSON.stringify(describeOpenCodeConfig(preview, providerId), null, 2));
    return 0;
  }

  const updateCachePath = resolveAppPaths(env).updateCheckPath;
  await printCachedUpdateNotice(updateCachePath, undefined, env);
  void refreshUpdateCacheIfStale({ cachePath: updateCachePath, env }).catch(() => undefined);

  const relayKey = randomBytes(32).toString("hex");
  const logSink = createFileSink();
  const ledgerSink = createUsageLedger();
  const relay = createRelayServer(
    { host: LOOPBACK, port: 0, apiKey: relayKey },
    {
      ...(logSink ? { logSink } : {}),
      ...(ledgerSink ? { ledgerSink } : {}),
      chatTimeouts: resolveChatTimeouts(env),
      models: runtime.routes,
    },
  );

  await listen(relay);
  const address = relay.address() as AddressInfo;
  let child: ChildProcess | undefined;
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const onSigint = () => forwardSignal("SIGINT");
  const onSigterm = () => forwardSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    child = spawn(executable, withStandalone(forwardArgs), {
      env: {
        ...env,
        BPR_API_KEY: relayKey,
        OPENCODE_CONFIG_CONTENT: inlineConfig(address.port),
      },
      stdio: "inherit",
    });
    return await waitForChild(child);
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closeRelayServer(relay);
  }
}

export function resolveOpenCodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathEntries = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const architecture = process.arch === "arm64" ? "arm64" : "x64";
  if (platform === "win32") {
    const candidates = [
      ...pathEntries.map(entry => join(entry, "opencode.exe")),
      ...(env.APPDATA ? [
        join(env.APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
        join(env.APPDATA, "npm", "node_modules", `opencode-windows-${architecture}`, "bin", "opencode.exe"),
      ] : []),
    ];
    const executable = candidates.find(existsSync);
    if (!executable) throw new Error("OpenCode executable was not found; install OpenCode 2.x and verify `opencode --version`");
    return executable;
  }
  const candidates = [
    ...pathEntries.map(entry => join(entry, "opencode")),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
    join(env.HOME ?? homedir(), ".opencode", "bin", "opencode"),
  ];
  return candidates.find(existsSync) ?? "opencode";
}

export function detectAvailableClients(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): { opencode: boolean; pi: boolean } {
  let opencode = false;
  try {
    const resolved = resolveOpenCodeExecutable(env, platform);
    opencode = existsSync(resolved);
  } catch {
    opencode = false;
  }
  const pathEntries = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const piBinNames = platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  const piOnPath = pathEntries.some(entry => piBinNames.some(name => existsSync(join(entry, name))));
  const piDirExists = existsSync(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi"));
  return { opencode, pi: piOnPath || piDirExists };
}

export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length) {
        const look = text[j]!;
        if (/\s/.test(look)) { j++; continue; }
        if (look === "/" && text[j + 1] === "/") {
          j += 2;
          while (j < text.length && text[j] !== "\n") j++;
          continue;
        }
        if (look === "/" && text[j + 1] === "*") {
          j += 2;
          while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j++;
          j += 2;
          continue;
        }
        break;
      }
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function parseInlineConfig(content: string | undefined): JsonObject {
  if (!content || !content.trim()) return {};
  try {
    const parsed = JSON.parse(stripJsonc(content)) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as JsonObject;
  } catch {
    throw new Error("OPENCODE_CONFIG_CONTENT must contain a JSON object");
  }
}

function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function listen(server: ReturnType<typeof createRelayServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, LOOPBACK, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

function waitForChild(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

const STANDALONE_AFTER = new Set(["models", "run", "providers", "stats", "agent", "api", "export", "import", "github", "pr", "web", "mini", "upgrade", "reload"]);
const STANDALONE_REJECT = new Set(["auth", "mcp", "debug", "session", "plugin", "uninstall", "pair", "service"]);

export function withStandalone(args: string[]): string[] {
  const [first] = args;
  if (first === "serve" || first === "acp") return args;
  if (first && STANDALONE_AFTER.has(first)) return [first, "--standalone", ...args.slice(1)];
  if (first && STANDALONE_REJECT.has(first)) return args;
  return ["--standalone", ...args];
}
