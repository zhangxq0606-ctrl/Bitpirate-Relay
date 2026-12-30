import assert from "node:assert/strict";
import test from "node:test";
import { parseOpenAIChatRequest } from "../src/protocol/openai-chat.js";

// 1x1 valid transparent PNG
const ONE_PIXEL_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("parseOpenAIChatRequest accepts text, tools, valid image data URLs, and reasoning effort", () => {
  const req = parseOpenAIChatRequest({
    model: "workbuddy-cn/kimi-k3.2-flash",
    stream: true,
    reasoning_effort: "high",
    messages: [
      { role: "system", content: "You are concise." },
      {
        role: "user",
        content: [
          { type: "text", text: "Describe" },
          { type: "image_url", image_url: { url: ONE_PIXEL_PNG, detail: "low" } },
        ],
      },
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
  });
  assert.equal(req.stream, true);
  assert.equal(req.generation?.reasoningEffort, "high");
  assert.ok(Array.isArray(req.messages[1]?.content));
  assert.equal(req.messages[2]?.content, null);
});

test("parseOpenAIChatRequest rejects spoofed MIME images, remote URLs, >8 images, and invalid efforts", () => {
  assert.throws(() => parseOpenAIChatRequest({
    model: "m",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
  }), /base64 PNG, JPEG, or WebP/);

  assert.throws(() => parseOpenAIChatRequest({
    model: "m",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,iVBORw0KGgo=" } }] }],
  }), /does not match its MIME type/);

  assert.throws(() => parseOpenAIChatRequest({
    model: "m",
    messages: [{
      role: "user",
      content: Array.from({ length: 9 }, () => ({ type: "image_url", image_url: { url: ONE_PIXEL_PNG } })),
    }],
  }), /at most 8 images/);

  assert.throws(() => parseOpenAIChatRequest({
    model: "m",
    reasoning_effort: "turbo",
    messages: [{ role: "user", content: "hi" }],
  }), /reasoning_effort/);
});

test("parseOpenAIChatRequest tolerates explicit null for optional OpenAI SDK fields", () => {
  const req = parseOpenAIChatRequest({
    model: "workbuddy-cn/kimi-k3.2-flash",
    messages: [{ role: "user", content: "hello" }],
    tools: null,
    tool_choice: null,
    max_tokens: null,
    max_completion_tokens: null,
    temperature: null,
    top_p: null,
    stop: null,
    parallel_tool_calls: null,
    reasoning_effort: null,
    reasoningEffort: null,
    top_logprobs: null,
    seed: null,
    response_format: null,
    n: null,
  });
  assert.equal(req.model, "workbuddy-cn/kimi-k3.2-flash");
  assert.equal(req.tools, undefined);
  assert.equal(req.generation, undefined);

  assert.throws(() => parseOpenAIChatRequest({
    model: "m",
    logprobs: true,
    messages: [{ role: "user", content: "hi" }],
  }), /logprobs/);
});
