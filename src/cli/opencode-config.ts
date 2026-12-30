import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_PROVIDER_ID } from "../config/env.js";

type JsonObject = Record<string, unknown>;
const execute = promisify(execFile);

export interface OpenCodePreferences {
  model?: string;
  compaction?: JsonObject;
  models?: Record<string, JsonObject>;
  whitelist?: string[];
  blacklist?: string[];
  enabledProviders?: string[];
  disabledProviders?: string[];
}

export async function readOpenCodePreferences(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
  providerId = DEFAULT_PROVIDER_ID,
): Promise<OpenCodePreferences> {
  try {
    const { stdout } = await execute(executable, ["api", "--standalone", "config.get"], {
      cwd,
      env: { ...env, OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_CONFIG_CONTENT: "{}" },
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return extractOpenCodePreferences(mergeConfigEntries(stdout), providerId);
  } catch {
    throw new Error("Unable to read OpenCode configuration; check `opencode api --standalone config.get` in the target directory");
  }
}

export function mergeConfigEntries(stdout: string): JsonObject {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end <= start) throw new Error("Invalid configuration entries");
  const entries: unknown = JSON.parse(stdout.slice(start, end + 1));
  if (!Array.isArray(entries)) throw new Error("Invalid configuration entries");
  const merged: JsonObject = {};
  for (const entry of entries) {
    const record = object(entry);
    if (record.type !== "document") continue;
    mergeInto(merged, object(record.info));
  }
  return merged;
}

function mergeInto(target: JsonObject, source: JsonObject): void {
  for (const [key, value] of Object.entries(source)) {
    const existing = target[key];
    if (isObject(existing) && isObject(value)) mergeInto(existing, value);
    else target[key] = value;
  }
}

export function extractOpenCodePreferences(value: unknown, providerId = DEFAULT_PROVIDER_ID): OpenCodePreferences {
  const config = object(value);
  const relay = object(object(config.providers)[providerId] ?? object(config.provider)[providerId]);
  const models = Object.fromEntries(Object.entries(object(relay.models)).map(([id, raw]) => {
    const model = object(raw);
    return [id, {
      ...(typeof model.name === "string" ? { name: model.name } : {}),
      ...(model.limit === undefined ? {} : { limit: object(model.limit) }),
      ...(model.variants === undefined ? {} : { variants: normalizeVariants(model.variants) }),
      ...(model.disabled === true ? { disabled: true } : {}),
    }];
  }));
  const model = modelId(config.model);
  return {
    ...(model === undefined ? {} : { model }),
    ...(config.compaction === undefined ? {} : { compaction: object(config.compaction) }),
    models,
    ...(strings(relay.whitelist) === undefined ? {} : { whitelist: strings(relay.whitelist)! }),
    ...(strings(relay.blacklist) === undefined ? {} : { blacklist: strings(relay.blacklist)! }),
    ...(strings(config.enabled_providers) === undefined ? {} : { enabledProviders: strings(config.enabled_providers)! }),
    ...(strings(config.disabled_providers) === undefined ? {} : { disabledProviders: strings(config.disabled_providers)! }),
  };
}

function modelId(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const entry = object(value);
  return typeof entry.providerID === "string" && typeof entry.model === "string"
    ? `${entry.providerID}/${entry.model}` : undefined;
}

function normalizeVariants(value: unknown): JsonObject {
  if (!Array.isArray(value)) return object(value);
  return Object.fromEntries(value.map(item => {
    const variant = object(item);
    return [String(variant.id), object(variant.settings)];
  }));
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function filterOpenCodeModels(
  models: string[],
  preferences: OpenCodePreferences,
  inline: OpenCodePreferences = {},
  providerId = DEFAULT_PROVIDER_ID,
): string[] {
  const enabled = inline.enabledProviders ?? preferences.enabledProviders;
  const disabled = inline.disabledProviders ?? preferences.disabledProviders;
  if (disabled?.includes(providerId) || (enabled && !enabled.includes(providerId))) {
    throw new Error(`Provider "${providerId}" is disabled by OpenCode configuration`);
  }
  const whitelist = inline.whitelist ?? preferences.whitelist;
  const blacklist = inline.blacklist ?? preferences.blacklist;
  return models.filter(id => (!whitelist || whitelist.includes(id)) && !blacklist?.includes(id) && !modelDisabled(inline, id) && !modelDisabled(preferences, id));
}

function modelDisabled(preferences: OpenCodePreferences, id: string): boolean {
  return preferences.models?.[id]?.disabled === true;
}

export function launchOption(args: string[], names: string[]): string | undefined {
  let value: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--") break;
    if (names.includes(argument)) {
      const next = args[++index];
      if (!next || next.startsWith("-")) throw new Error(`${argument} requires a value`);
      value = next;
    } else {
      const name = names.find(candidate => argument.startsWith(`${candidate}=`));
      if (name) {
        value = argument.slice(name.length + 1);
        if (!value) throw new Error(`${name} requires a value`);
      }
    }
  }
  return value;
}

const COMMANDS = new Set(["completion", "acp", "mcp", "attach", "run", "debug", "providers", "auth", "agent", "upgrade", "uninstall", "serve", "web", "models", "stats", "export", "import", "github", "pr", "session", "plugin", "db", "config"]);
const TUI_VALUE_OPTIONS = new Set(["--model", "-m", "--agent", "--session", "-s", "--prompt", "--port", "--hostname", "--mdns-domain", "--cors", "--log-level", "--replay-limit"]);

export function resolveLaunchDirectory(args: string[], cwd = process.cwd()): string {
  const directory = launchOption(args, ["--dir"]);
  if (directory) return resolve(cwd, directory);
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--") break;
    if (argument.startsWith("-")) {
      if (TUI_VALUE_OPTIONS.has(argument)) index++;
      continue;
    }
    if (COMMANDS.has(argument)) break;
    const candidate = resolve(cwd, argument);
    try { if (statSync(candidate).isDirectory()) return candidate; } catch { /* OpenCode reports invalid positional args. */ }
    break;
  }
  return cwd;
}

export function describeOpenCodeConfig(content: string, providerId = DEFAULT_PROVIDER_ID): JsonObject {
  const config = object(JSON.parse(content));
  const id = typeof config.model === "string" ? config.model : "";
  const models = object(object(object(config.provider)[providerId]).models);
  const prefix = `${providerId}/`;
  const limit = object(object(models[id.startsWith(prefix) ? id.slice(prefix.length) : ""]).limit);
  return {
    providerId,
    model: id,
    contextTokens: id.startsWith(prefix) ? limit.context ?? null : null,
    outputTokens: id.startsWith(prefix) ? limit.output ?? null : null,
    compaction: Object.fromEntries(["auto", "prune", "reserved", "tail_turns", "preserve_recent_tokens"].filter(key => {
      const value = object(config.compaction)[key];
      return typeof value === "boolean" || typeof value === "number";
    }).map(key => [key, object(config.compaction)[key]])),
    models: Object.keys(models),
  };
}

function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

const PROJECT_CONFIG_FILES = ["opencode.jsonc", "opencode.json", join(".opencode", "opencode.jsonc"), join(".opencode", "opencode.json")];

export function describeShadowedRelayTransport(directory: string, providerId = DEFAULT_PROVIDER_ID): string | undefined {
  for (const name of PROJECT_CONFIG_FILES) {
    const path = join(directory, name);
    let raw: string;
    try { raw = readFileSync(path, "utf8"); } catch { continue; }
    const source = raw.replace(/^\s*\/\/.*$/gm, "");
    let config: JsonObject;
    try { config = object(JSON.parse(source)); } catch { continue; }
    const relay = object(object(config.providers)[providerId] ?? object(config.provider)[providerId]);
    const options = { ...object(relay.settings), ...object(relay.options) };
    const baseURL = typeof options.baseURL === "string" ? options.baseURL : undefined;
    const apiKey = options.apiKey;
    if (baseURL === undefined && apiKey === undefined) continue;
    const detail = [
      baseURL === undefined ? undefined : `baseURL ${baseURL}`,
      apiKey === undefined ? undefined : "apiKey",
    ].filter(Boolean).join(" + ");
    return [
      `warning: ${path} pins the transport for provider "${providerId}" (${detail}), which overrides the global OpenCode configuration.`,
      "         Only `bpr serve install` should define the persistent endpoint and API key.",
      `         Remove provider.${providerId}.options from this file to keep desktop and CLI aligned.`,
    ].join("\n");
  }
  return undefined;
}
