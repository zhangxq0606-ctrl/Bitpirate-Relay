import type { CanonicalEvent, CanonicalRequest, ReasoningEffort } from "./types.js";

export interface ChatBackend {
  stream(request: CanonicalRequest, signal: AbortSignal): AsyncIterable<CanonicalEvent>;
}

export interface ModelRoute {
  /** Model ID exposed by this Relay. */
  id: string;
  /** Model ID understood by the selected upstream. */
  upstreamModel: string;
  /** Account/provider slot label returned from GET /v1/models. */
  ownedBy: string;
  /** Whether this route accepts image input in user messages. */
  supportsImages?: boolean;
  /** Allowed reasoning effort values for this route; empty or omitted means unsupported. */
  reasoningEfforts?: readonly ReasoningEffort[];
  /** Effort injected when the client omits reasoning_effort. */
  defaultReasoningEffort?: ReasoningEffort;
  backend: ChatBackend;
}
