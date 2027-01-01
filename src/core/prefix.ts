import type { CanonicalMessage, CanonicalToolDefinition, JsonValue } from "./types.js";

export interface CanonicalToolFunction {
  name: string;
  description?: string;
  parameters: Record<string, JsonValue>;
}

export interface CanonicalTool {
  type: "function";
  function: CanonicalToolFunction;
}

export interface CanonicalMessageShape {
  role: "system" | "user" | "assistant" | "tool";
  content: CanonicalMessage["content"];
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

/**
 * The single canonical form of an outgoing conversation prefix.
 *
 * Upstream prompt caches key on the serialized prefix, so every producer of
 * that prefix must agree byte-for-byte. Two representational normalizations apply:
 *   - tool definitions are sorted by name, because tool order carries no meaning;
 *   - an assistant turn that only calls tools reports `content` as null whether
 *     the client sent "" or null.
 *
 * Both the WorkBuddy request builder and the prefix fingerprint consume this, so
 * a fingerprint change always means the upstream would see a different prefix.
 */
export function canonicalPrefix(
  messages: readonly CanonicalMessage[],
  tools: readonly CanonicalToolDefinition[] | undefined,
  defaultSystemPrompt?: string,
): { messages: CanonicalMessageShape[]; tools?: CanonicalTool[] } {
  const prefix: { messages: CanonicalMessageShape[]; tools?: CanonicalTool[] } = {
    messages: canonicalMessages(messages, defaultSystemPrompt),
  };
  if (tools?.length) prefix.tools = canonicalTools(tools);
  return prefix;
}

export function canonicalMessages(
  messages: readonly CanonicalMessage[],
  defaultSystemPrompt?: string,
): CanonicalMessageShape[] {
  const mapped = messages.map(canonicalMessage);
  if (defaultSystemPrompt !== undefined && mapped[0]?.role !== "system") {
    mapped.unshift({ role: "system", content: defaultSystemPrompt });
  }
  return mapped;
}

export function canonicalTools(tools: readonly CanonicalToolDefinition[]): CanonicalTool[] {
  return [...tools]
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    .map(canonicalTool);
}

export function canonicalToolView(tool: CanonicalToolDefinition): CanonicalTool {
  return {
    type: "function" as const,
    function: {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      parameters: tool.parameters,
    },
  };
}

function canonicalTool(tool: CanonicalToolDefinition): CanonicalTool {
  return {
    type: "function" as const,
    function: {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      parameters: structuredClone(tool.parameters),
    },
  };
}

/**
 * The canonical prefix with the client's tool order preserved.
 *
 * Serialization is otherwise identical to canonicalPrefix, so the two digests
 * are comparable: equal values mean the client sent the prefix exactly as the
 * adapter normalized it, while a difference pins the change to tool order.
 */
export function rawCanonicalPrefix(
  messages: readonly CanonicalMessage[],
  tools: readonly CanonicalToolDefinition[] | undefined,
  defaultSystemPrompt?: string,
): { messages: CanonicalMessageShape[]; tools?: CanonicalTool[] } {
  const prefix: { messages: CanonicalMessageShape[]; tools?: CanonicalTool[] } = {
    messages: canonicalMessages(messages, defaultSystemPrompt),
  };
  if (tools?.length) prefix.tools = tools.map(canonicalTool);
  return prefix;
}

function canonicalMessage(message: CanonicalMessage): CanonicalMessageShape {
  const content = message.role === "assistant" && message.toolCalls?.length && (message.content === "" || message.content === null)
    ? null
    : message.content;
  const shape: CanonicalMessageShape = {
    role: message.role === "developer" ? "system" : message.role,
    content: content === null || typeof content === "string"
      ? content
      : content.map((part) => part.type === "text"
        ? { type: "text" as const, text: part.text }
        : { type: "image_url" as const, image_url: { ...part.image_url } }),
  };
  if (message.toolCallId !== undefined) shape.tool_call_id = message.toolCallId;
  if (message.toolCalls !== undefined) {
    shape.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  return shape;
}
