import type { RouteDescriptor } from "./opencode-launch.js";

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
