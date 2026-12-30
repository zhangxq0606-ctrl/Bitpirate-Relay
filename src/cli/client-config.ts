import { stripJsonc, type RouteDescriptor } from "./opencode-launch.js";

export interface PiModelsConfigOptions {
  baseUrl: string;
  providerId: string;
  descriptors: readonly RouteDescriptor[];
  contextBudget: number;
  outputBudget: number;
}

export interface OpenAIClientSummaryOptions {
  baseUrl: string;
  keyFilePath: string;
  models: readonly string[];
}

/**
 * Generates a `~/.pi/agent/models.json` snippet for the Pi coding agent.
 * Uses `"$BPR_API_KEY"` instead of emitting the literal daemon secret.
 */
export function buildPiModelsConfig(options: PiModelsConfigOptions): Record<string, unknown> {
  return {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      [options.providerId]: {
        name: "Bitpirate Relay",
        baseUrl: options.baseUrl,
        api: "openai-completions",
        apiKey: "$BPR_API_KEY",
        authHeader: true,
        models: options.descriptors.map(descriptor => {
          const supportsReasoning = Boolean(descriptor.capability?.reasoningEfforts.length);
          const supportsImages = descriptor.capability?.images === true;
          return {
            id: descriptor.id,
            name: `${descriptor.upstreamModel} · ${descriptor.slotLabel}`,
            reasoning: supportsReasoning,
            input: supportsImages ? ["text", "image"] : ["text"],
            contextWindow: options.contextBudget,
            maxTokens: options.outputBudget,
            compat: {
              supportsStore: false,
              supportsDeveloperRole: true,
              supportsReasoningEffort: supportsReasoning,
              maxTokensField: "max_tokens",
            },
          };
        }),
      },
    },
  };
}

/**
 * Generates a secret-free connection summary for generic OpenAI-compatible clients.
 */
export function buildOpenAIClientSummary(options: OpenAIClientSummaryOptions): Record<string, unknown> {
  return {
    baseURL: options.baseUrl,
    apiKeyFile: options.keyFilePath,
    authHeader: "Authorization: Bearer <apiKey from apiKeyFile>",
    models: [...options.models],
  };
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    throw new Error(`${label} must contain valid JSON or JSONC`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Merges this Relay's provider entry into `~/.pi/agent/models.json` with a literal
 * loopback API key so Pi works directly without manually exporting `$BPR_API_KEY`.
 */
export function mergePiModelsConfig(
  existingRaw: string,
  options: PiModelsConfigOptions & { apiKey: string },
): string {
  const existing = parseJsonObject(existingRaw, "Pi models.json");
  const generated = buildPiModelsConfig(options);
  const existingProviders = (existing.providers && typeof existing.providers === "object" && !Array.isArray(existing.providers))
    ? existing.providers as Record<string, unknown>
    : {};
  const generatedProviders = generated.providers as Record<string, Record<string, unknown>>;
  const providerEntry = {
    ...generatedProviders[options.providerId],
    apiKey: options.apiKey,
  };
  const merged: Record<string, unknown> = {
    $schema: typeof existing.$schema === "string" ? existing.$schema : generated.$schema,
    ...existing,
    providers: {
      ...existingProviders,
      [options.providerId]: providerEntry,
    },
  };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

export function removeProviderFromPiModelsConfig(
  existingRaw: string,
  providerId: string,
): { changed: boolean; content: string } {
  const parsed = parseJsonObject(existingRaw, "Pi models.json");
  const providers = parsed.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return { changed: false, content: existingRaw };
  }
  const map = providers as Record<string, unknown>;
  if (!(providerId in map)) return { changed: false, content: existingRaw };
  const nextProviders = { ...map };
  delete nextProviders[providerId];
  const next: Record<string, unknown> = { ...parsed, providers: nextProviders };
  return { changed: true, content: `${JSON.stringify(next, null, 2)}\n` };
}

export function removeProviderFromOpenCodeConfig(
  existingRaw: string,
  providerId: string,
): { changed: boolean; content: string } {
  const parsed = parseJsonObject(existingRaw, "OpenCode config");
  let changed = false;
  const next: Record<string, unknown> = { ...parsed };

  for (const section of ["provider", "providers"] as const) {
    const map = next[section];
    if (map && typeof map === "object" && !Array.isArray(map) && providerId in (map as Record<string, unknown>)) {
      const updated = { ...(map as Record<string, unknown>) };
      delete updated[providerId];
      next[section] = updated;
      changed = true;
    }
  }

  const prefix = `${providerId}/`;
  if (typeof next.model === "string" && next.model.startsWith(prefix)) {
    delete next.model;
    changed = true;
  }

  return changed ? { changed: true, content: `${JSON.stringify(next, null, 2)}\n` } : { changed: false, content: existingRaw };
}
