import type { CanonicalContent, CanonicalRequest, JsonValue } from "../../core/types.js";
import { canonicalPrefix } from "../../core/prefix.js";

export const DEFAULT_SYSTEM_PROMPT = "You are a helpful AI assistant.";

export interface WorkBuddyChatRequest {
  model: string;
  messages: WorkBuddyMessage[];
  stream: true;
  tools?: Array<{
    type: "function";
    function: { name: string; description?: string; parameters: Record<string, JsonValue> };
  }>;
  tool_choice?: string;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  parallel_tool_calls?: boolean;
  reasoning_effort?: "low" | "high" | "max";
}

export interface WorkBuddyMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: CanonicalContent;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export function toWorkBuddyRequest(
  request: CanonicalRequest,
  defaultSystemPrompt = DEFAULT_SYSTEM_PROMPT,
): WorkBuddyChatRequest {
  const prefix = canonicalPrefix(request.messages, request.tools, defaultSystemPrompt);
  const messages = prefix.messages as WorkBuddyMessage[];

  const body: WorkBuddyChatRequest = {
    model: request.model,
    messages,
    stream: true,
  };

  if (request.toolChoice !== "none" && prefix.tools) {
    body.tools = prefix.tools;
  }
  if (request.toolChoice && request.toolChoice !== "none") {
    body.tool_choice = typeof request.toolChoice === "string" ? request.toolChoice : request.toolChoice.name;
  }

  const generation = request.generation;
  if (generation?.maxTokens !== undefined) body.max_tokens = generation.maxTokens;
  if (generation?.temperature !== undefined) body.temperature = generation.temperature;
  if (generation?.topP !== undefined) body.top_p = generation.topP;
  if (generation?.stop !== undefined) body.stop = structuredClone(generation.stop);
  if (generation?.parallelToolCalls !== undefined) body.parallel_tool_calls = generation.parallelToolCalls;
  if (generation?.reasoningEffort === "low" || generation?.reasoningEffort === "high" || generation?.reasoningEffort === "max") {
    body.reasoning_effort = generation.reasoningEffort;
  }
  return body;
}
