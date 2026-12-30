export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type CanonicalRole = "system" | "developer" | "user" | "assistant" | "tool";
export type ReasoningEffort = "none" | "low" | "high" | "max";

export interface CanonicalToolDefinition {
  name: string;
  description?: string;
  parameters: Record<string, JsonValue>;
}

export interface CanonicalToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type CanonicalContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export type CanonicalContent = string | null | CanonicalContentPart[];

export interface CanonicalMessage {
  role: CanonicalRole;
  content: CanonicalContent;
  toolCallId?: string;
  toolCalls?: CanonicalToolCall[];
}

export interface CanonicalRequest {
  model: string;
  messages: CanonicalMessage[];
  stream: boolean;
  tools?: CanonicalToolDefinition[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  generation?: {
    maxTokens?: number;
    temperature?: number;
    topP?: number;
    stop?: string | string[];
    parallelToolCalls?: boolean;
    reasoningEffort?: ReasoningEffort;
  };
}

export type CanonicalEvent =
  | { type: "auth_timing"; refreshWaitMs: number }
  | { type: "message_start"; id: string; model: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; index: number; id: string }
  | { type: "tool_call_delta"; index: number; nameDelta?: string; argumentsDelta?: string }
  | { type: "tool_call_end"; index: number }
  | {
    type: "usage";
    inputTokens?: number;
    outputTokens?: number;
    /** Input tokens the upstream served from its prompt prefix cache. */
    cachedInputTokens?: number;
    /** Upstream-reported charge for this request, when the upstream exposes one. */
    credit?: number;
  }
  | { type: "message_end"; finishReason: CanonicalFinishReason };

export type CanonicalFinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "error";
