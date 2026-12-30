import { RelayError } from "../core/errors.js";
import type { CanonicalEvent, CanonicalFinishReason } from "../core/types.js";

interface ToolState {
  id: string;
  name: string;
  arguments: string;
}

export class OpenAIStreamEncoder {
  #id = "chatcmpl_relay";
  #model = "unknown";
  #created = Math.floor(Date.now() / 1000);
  #pendingTools = new Map<number, { id: string; arguments: string }>();

  encode(event: CanonicalEvent): Record<string, unknown> | null {
    if (event.type === "message_start") {
      this.#id = event.id;
      this.#model = event.model;
      return this.#chunk({ role: "assistant" }, null);
    }
    if (event.type === "reasoning_delta") return this.#chunk({ reasoning_content: event.text }, null);
    if (event.type === "text_delta") return this.#chunk({ content: event.text }, null);
    if (event.type === "tool_call_start") {
      this.#pendingTools.set(event.index, { id: event.id, arguments: "" });
      return null;
    }
    if (event.type === "tool_call_delta") {
      const pending = this.#pendingTools.get(event.index);
      if (pending) {
        pending.arguments += event.argumentsDelta ?? "";
        if (event.nameDelta === undefined || event.nameDelta.length === 0) return null;
        this.#pendingTools.delete(event.index);
        return this.#chunk(
          {
            tool_calls: [{
              index: event.index,
              id: pending.id,
              type: "function",
              function: { name: event.nameDelta, arguments: pending.arguments },
            }],
          },
          null,
        );
      }
      return this.#chunk(
        {
          tool_calls: [
            {
              index: event.index,
              function: {
                ...(event.nameDelta === undefined ? {} : { name: event.nameDelta }),
                ...(event.argumentsDelta === undefined ? {} : { arguments: event.argumentsDelta }),
              },
            },
          ],
        },
        null,
      );
    }
    if (event.type === "usage") {
      return {
        id: this.#id,
        object: "chat.completion.chunk",
        created: this.#created,
        model: this.#model,
        choices: [],
        usage: usageObject(event.inputTokens, event.outputTokens, event.cachedInputTokens),
      };
    }
    if (event.type === "message_end") {
      if (this.#pendingTools.size > 0) protocolError("tool call ended before a function name was received");
      return this.#chunk({}, event.finishReason);
    }
    return null;
  }

  #chunk(delta: Record<string, unknown>, finishReason: CanonicalFinishReason | null): Record<string, unknown> {
    return {
      id: this.#id,
      object: "chat.completion.chunk",
      created: this.#created,
      model: this.#model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
  }
}

export async function aggregateOpenAIResponse(events: AsyncIterable<CanonicalEvent>): Promise<Record<string, unknown>> {
  let id: string | undefined;
  let model: string | undefined;
  let content = "";
  let reasoning = "";
  let finishReason: CanonicalFinishReason | undefined;
  let usage: Record<string, unknown> | undefined;
  const tools = new Map<number, ToolState>();

  for await (const event of events) {
    if (event.type === "message_start") {
      id = event.id;
      model = event.model;
    } else if (event.type === "text_delta") {
      content += event.text;
    } else if (event.type === "reasoning_delta") {
      reasoning += event.text;
    } else if (event.type === "tool_call_start") {
      tools.set(event.index, { id: event.id, name: "", arguments: "" });
    } else if (event.type === "tool_call_delta") {
      const tool = tools.get(event.index);
      if (!tool) protocolError(`tool delta arrived before tool start at index ${event.index}`);
      tool.name += event.nameDelta ?? "";
      tool.arguments += event.argumentsDelta ?? "";
    } else if (event.type === "usage") {
      usage = usageObject(event.inputTokens, event.outputTokens, event.cachedInputTokens);
    } else if (event.type === "message_end") {
      finishReason = event.finishReason;
    }
  }

  if (!id || !model || !finishReason) protocolError("canonical event stream is incomplete");
  if ([...tools.values()].some(tool => !tool.name)) protocolError("tool call ended before a function name was received");
  const toolCalls = [...tools.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, tool]) => ({
      id: tool.id,
      type: "function",
      function: { name: tool.name, arguments: tool.arguments || "{}" },
    }));

  const message: Record<string, unknown> = {
    role: "assistant",
    content: content || (toolCalls.length ? null : ""),
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage === undefined ? {} : { usage }),
  };
}

function usageObject(inputTokens?: number, outputTokens?: number, cachedInputTokens?: number): Record<string, unknown> {
  const promptTokens = inputTokens ?? 0;
  const completionTokens = outputTokens ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(cachedInputTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: cachedInputTokens } }),
  };
}

function protocolError(message: string): never {
  throw new RelayError({ code: "PROTOCOL_INCOMPATIBLE", message, status: 502 });
}
