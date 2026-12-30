import type { ChatBackend, ModelRoute } from "../../core/backend.js";
import { lookupModelCapability, type ModelCapability, type WorkBuddySite } from "./catalog.js";

export function createWorkBuddyModelRoutes(options: {
  slotId: string;
  site: WorkBuddySite;
  models: readonly string[];
  catalog: readonly ModelCapability[];
  backend: ChatBackend;
}): ModelRoute[] {
  return options.models.map((upstreamModel) => {
    const capability = lookupModelCapability(upstreamModel, options.site, options.catalog);
    const route: ModelRoute = {
      id: `${options.slotId}/${upstreamModel}`,
      upstreamModel,
      ownedBy: options.slotId,
      supportsImages: capability?.images === true,
      backend: options.backend,
    };
    if (capability?.reasoningEfforts.length) route.reasoningEfforts = capability.reasoningEfforts;
    if (capability?.defaultReasoningEffort !== undefined) route.defaultReasoningEffort = capability.defaultReasoningEffort;
    return route;
  });
}
