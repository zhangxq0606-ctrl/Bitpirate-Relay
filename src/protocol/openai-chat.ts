import { RelayError } from "../core/errors.js";
import type {
  CanonicalContent,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalToolCall,
  CanonicalToolDefinition,
  JsonValue,
} from "../core/types.js";

type UnknownRecord = Record<string, unknown>;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 8;

export function parseOpenAIChatRequest(input: unknown): CanonicalRequest {
  const body = record(input, "request body");
  if (body.stream !== undefined && typeof body.stream !== "boolean") invalid("stream must be a boolean");
  if (body.n !== undefined && body.n !== null && body.n !== 1) invalid("Relay supports only n=1");
  if (body.response_format !== undefined && body.response_format !== null && record(body.response_format, "response_format").type !== "text") {
    invalid("Relay supports only response_format.type=text");
  }
  if (body.logprobs === true || (body.top_logprobs !== undefined && body.top_logprobs !== null) || (body.seed !== undefined && body.seed !== null)) {
    invalid("Relay does not support logprobs, top_logprobs, or seed");
  }
  const model = requiredString(body.model, "model");
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    invalid("messages must be a non-empty array");
  }

  const request: CanonicalRequest = {
    model,
    messages: body.messages.map(parseMessage),
    stream: body.stream === true,
  };
  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) invalid("tools must be an array");
    request.tools = body.tools.map(parseTool);
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) request.toolChoice = parseToolChoice(body.tool_choice);

  const generation: NonNullable<CanonicalRequest["generation"]> = {};
  const maxTokens = optionalNumber(body.max_completion_tokens ?? body.max_tokens, "max_tokens");
  const temperature = optionalNumber(body.temperature, "temperature");
  const topP = optionalNumber(body.top_p, "top_p");
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) invalid("max_tokens must be a positive integer");
  if (temperature !== undefined && (temperature < 0 || temperature > 2)) invalid("temperature must be between 0 and 2");
  if (topP !== undefined && (topP < 0 || topP > 1)) invalid("top_p must be between 0 and 1");
  const stop = parseStop(body.stop);
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, "parallel_tool_calls");
  const reasoningEffort = body.reasoning_effort ?? body.reasoningEffort;
  if (reasoningEffort !== undefined && reasoningEffort !== null && reasoningEffort !== "none" && reasoningEffort !== "low" && reasoningEffort !== "high" && reasoningEffort !== "max") {
    invalid("reasoning_effort must be none, low, high, or max");
  }
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== null && body.reasoningEffort !== undefined && body.reasoningEffort !== null && body.reasoning_effort !== body.reasoningEffort) {
    invalid("reasoning_effort and reasoningEffort must match");
  }
  if (maxTokens !== undefined) generation.maxTokens = maxTokens;
  if (temperature !== undefined) generation.temperature = temperature;
  if (topP !== undefined) generation.topP = topP;
  if (stop !== undefined) generation.stop = stop;
  if (parallelToolCalls !== undefined) generation.parallelToolCalls = parallelToolCalls;
  if (reasoningEffort !== undefined && reasoningEffort !== null) generation.reasoningEffort = reasoningEffort;
  if (Object.keys(generation).length) request.generation = generation;

  return request;
}

function parseMessage(value: unknown, index: number): CanonicalMessage {
  const message = record(value, `messages[${index}]`);
  const role = requiredString(message.role, `messages[${index}].role`);
  if (!isRole(role)) invalid(`unsupported messages[${index}].role: ${role}`);

  const content = parseContent(
    message.content === undefined && role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      ? null
      : message.content,
    role,
    index,
  );

  const parsed: CanonicalMessage = { role, content };
  if (role === "tool") {
    parsed.toolCallId = requiredString(message.tool_call_id, `messages[${index}].tool_call_id`);
  }
  if (message.tool_calls !== undefined) {
    if (role !== "assistant" || !Array.isArray(message.tool_calls)) {
      invalid(`messages[${index}].tool_calls is only valid on assistant messages`);
    }
    parsed.toolCalls = message.tool_calls.map(parseToolCall);
  }
  return parsed;
}

function parseContent(value: unknown, role: string, index: number): CanonicalContent {
  if (value === null || typeof value === "string") return value;
  if (!Array.isArray(value) || value.length === 0) {
    invalid(`messages[${index}].content must be a string, null, or non-empty content array`);
  }

  const parts: CanonicalContentPart[] = value.map((rawPart, partIndex) => {
    const name = `messages[${index}].content[${partIndex}]`;
    const part = record(rawPart, name);
    if (part.type === "text") {
      if (typeof part.text !== "string") invalid(`${name}.text must be a string`);
      return { type: "text", text: part.text };
    }
    if (part.type === "image_url") {
      if (role !== "user") invalid(`${name} images are only supported in user messages`);
      const image = record(part.image_url, `${name}.image_url`);
      if (typeof image.url !== "string") invalid(`${name}.image_url.url must be a data URL`);
      validateImageDataUrl(image.url, name);
      if (image.detail !== undefined && image.detail !== "auto" && image.detail !== "low" && image.detail !== "high") {
        invalid(`${name}.image_url.detail must be auto, low, or high`);
      }
      return {
        type: "image_url",
        image_url: {
          url: image.url,
          ...(image.detail === undefined ? {} : { detail: image.detail }),
        },
      };
    }
    invalid(`${name}.type is not supported`);
  });

  if (parts.filter((part) => part.type === "image_url").length > MAX_IMAGES_PER_MESSAGE) {
    invalid(`messages[${index}].content supports at most ${MAX_IMAGES_PER_MESSAGE} images`);
  }

  return parts.some((part) => part.type === "image_url")
    ? parts
    : parts.map((part) => part.type === "text" ? part.text : "").join("");
}

function validateImageDataUrl(url: string, name: string): void {
  if (url.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 32) invalid(`${name} image exceeds 4 MiB`);
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match) invalid(`${name} must contain a base64 PNG, JPEG, or WebP data URL`);
  const mime = match[1];
  const encoded = match[2];
  if (!mime || !encoded) invalid(`${name} has invalid image data`);
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) invalid(`${name} image exceeds 4 MiB`);
  if (encoded.length % 4 !== 0) invalid(`${name} has invalid base64 data`);
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) invalid(`${name} image exceeds 4 MiB`);
  if (bytes.toString("base64") !== encoded) invalid(`${name} has invalid base64 data`);
  const validSignature = mime === "png"
    ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mime === "jpeg"
      ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!validSignature) invalid(`${name} image data does not match its MIME type`);
}

function parseToolCall(value: unknown, index: number): CanonicalToolCall {
  const call = record(value, `tool_calls[${index}]`);
  const fn = record(call.function, `tool_calls[${index}].function`);
  if (call.type !== undefined && call.type !== "function") invalid("only function tool calls are supported");
  return {
    id: requiredString(call.id, `tool_calls[${index}].id`),
    name: requiredString(fn.name, `tool_calls[${index}].function.name`),
    arguments: requiredString(fn.arguments, `tool_calls[${index}].function.arguments`),
  };
}

function parseTool(value: unknown, index: number): CanonicalToolDefinition {
  const tool = record(value, `tools[${index}]`);
  if (tool.type !== "function") invalid("only function tools are supported");
  const fn = record(tool.function, `tools[${index}].function`);
  if (fn.strict === true) invalid("Relay does not support strict tool schemas");
  const parsed: CanonicalToolDefinition = {
    name: requiredString(fn.name, `tools[${index}].function.name`),
    parameters: jsonObject(fn.parameters ?? {}, `tools[${index}].function.parameters`),
  };
  if (fn.description !== undefined) {
    parsed.description = requiredString(fn.description, `tools[${index}].function.description`);
  }
  return parsed;
}

function parseToolChoice(value: unknown): NonNullable<CanonicalRequest["toolChoice"]> {
  if (value === "auto" || value === "none" || value === "required") return value;
  const choice = record(value, "tool_choice");
  if (choice.type !== "function") invalid("tool_choice must be auto, none, required, or a named function");
  const fn = record(choice.function, "tool_choice.function");
  return { name: requiredString(fn.name, "tool_choice.function.name") };
}

function parseStop(value: unknown): string | string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  invalid("stop must be a string or an array of strings");
}

function optionalNumber(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(`${name} must be a finite number`);
  return value;
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") invalid(`${name} must be a boolean`);
  return value;
}

function record(value: unknown, name: string): UnknownRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(`${name} must be an object`);
  return value as UnknownRecord;
}

function jsonObject(value: unknown, name: string): Record<string, JsonValue> {
  const result = record(value, name);
  try {
    JSON.stringify(result);
  } catch {
    invalid(`${name} must be JSON serializable`);
  }
  return result as Record<string, JsonValue>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) invalid(`${name} must be a non-empty string`);
  return value;
}

function isRole(value: string): value is CanonicalMessage["role"] {
  return ["system", "developer", "user", "assistant", "tool"].includes(value);
}

function invalid(message: string): never {
  throw new RelayError({ code: "INVALID_REQUEST", message, status: 400 });
}
