import type { ReasoningEffort } from "../../core/types.js";

export type WorkBuddySite = "cn" | "intl";

export interface ModelCapability {
  model: string;
  sites: readonly WorkBuddySite[];
  images: boolean;
  reasoningEfforts: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
  /** Site-specific Direct gateway context/output caps are not inferred from publisher specs. */
  limitsVerification: "pending";
}

export interface CustomModelSpec {
  sites?: readonly WorkBuddySite[];
  images?: boolean;
  reasoningEfforts?: readonly ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
}

/**
 * Built-in presets capturing verified WorkBuddy Direct gateway behavior.
 * MiniMax M4 requires an explicit reasoning effort for reliable native tool calls:
 * a bare request can drop the tool call (empty `function_call` frame, `finish_reason: stop`),
 * so `low` is injected whenever the caller omits reasoning_effort.
 * Kimi K3.2 Flash treats `none` as roughly `low` with reasoning still emitted, so only
 * `low`/`high`/`max` are exposed with `low` as default.
 */
export const DEFAULT_MODEL_CATALOG: readonly ModelCapability[] = [
  {
    model: "kimi-k3.2-flash",
    sites: ["cn"],
    images: true,
    reasoningEfforts: ["low", "high", "max"],
    defaultReasoningEffort: "low",
    limitsVerification: "pending",
  },
  {
    model: "deepseek-v4.1-flash",
    sites: ["cn", "intl"],
    images: true,
    reasoningEfforts: ["none", "high", "max"],
    limitsVerification: "pending",
  },
  {
    model: "minimax-m4",
    sites: ["cn"],
    images: true,
    reasoningEfforts: ["low", "high"],
    defaultReasoningEffort: "low",
    limitsVerification: "pending",
  },
  {
    model: "glm-5.3-flash",
    sites: ["cn"],
    images: true,
    reasoningEfforts: ["low", "high"],
    defaultReasoningEffort: "low",
    limitsVerification: "pending",
  },
];

export const PREFERRED_DEFAULT_MODELS: readonly string[] = [
  "kimi-k3.2-flash",
  "deepseek-v4.1-flash",
  "minimax-m4",
  "glm-5.3-flash",
];

export function defaultModelsForSite(site: WorkBuddySite): string[] {
  return DEFAULT_MODEL_CATALOG.filter(entry => entry.sites.includes(site)).map(entry => entry.model);
}

export function mergeModelCatalog(customModels?: Record<string, CustomModelSpec>): ModelCapability[] {
  const merged = new Map<string, ModelCapability>();
  for (const entry of DEFAULT_MODEL_CATALOG) merged.set(entry.model, entry);
  if (!customModels) return [...merged.values()];
  for (const [model, spec] of Object.entries(customModels)) {
    if (!model.trim()) continue;
    const base = merged.get(model);
    const sites = spec.sites && spec.sites.length > 0 ? spec.sites : (base?.sites ?? ["cn", "intl"]);
    const reasoningEfforts = spec.reasoningEfforts ?? base?.reasoningEfforts ?? [];
    const defaultReasoningEffort = spec.defaultReasoningEffort ?? (
      base?.defaultReasoningEffort && reasoningEfforts.includes(base.defaultReasoningEffort)
        ? base.defaultReasoningEffort
        : undefined
    );
    merged.set(model, {
      model,
      sites,
      images: spec.images ?? base?.images ?? false,
      reasoningEfforts,
      ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
      limitsVerification: "pending",
    });
  }
  return [...merged.values()];
}

export function lookupModelCapability(
  upstreamModel: string,
  site: WorkBuddySite,
  catalog: readonly ModelCapability[] = DEFAULT_MODEL_CATALOG,
): ModelCapability | undefined {
  return catalog.find(entry => entry.model === upstreamModel && entry.sites.includes(site));
}

export function modelVariants(capability: Pick<ModelCapability, "reasoningEfforts"> | undefined): Record<string, { reasoningEffort: ReasoningEffort }> {
  return Object.fromEntries(
    (capability?.reasoningEfforts ?? []).map(effort => [effort === "none" ? "fast" : effort, { reasoningEffort: effort }]),
  );
}
