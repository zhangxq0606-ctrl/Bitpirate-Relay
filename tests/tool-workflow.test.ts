import assert from "node:assert/strict";
import test from "node:test";
import { aggregateOpenAIResponse, OpenAIStreamEncoder } from "../src/protocol/openai-response.js";
import type { CanonicalEvent } from "../src/core/types.js";

test("OpenAIStreamEncoder holds tool_call_start until non-empty function name arrives", () => {
  const encoder = new OpenAIStreamEncoder();
  assert.ok(encoder.encode({ type: "message_start", id: "id1", model: "m1" }));
  assert.equal(encoder.encode({ type: "tool_call_start", index: 0, id: "call_1" }), null);
  assert.equal(encoder.encode({ type: "tool_call_delta", index: 0, argumentsDelta: "{\"a\":" }), null);
  const firstTool = encoder.encode({ type: "tool_call_delta", index: 0, nameDelta: "read_file", argumentsDelta: "1}" });
  assert.ok(firstTool);
  const choices = firstTool.choices as Array<{ delta: { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
  assert.equal(choices[0]?.delta.tool_calls[0]?.id, "call_1");
  assert.equal(choices[0]?.delta.tool_calls[0]?.function.name, "read_file");
  assert.equal(choices[0]?.delta.tool_calls[0]?.function.arguments, "{\"a\":1}");
  assert.ok(encoder.encode({ type: "message_end", finishReason: "tool_calls" }));
});

test("aggregateOpenAIResponse rejects nameless tool calls and preserves cached token usage", async () => {
  async function* good(): AsyncGenerator<CanonicalEvent> {
    yield { type: "message_start", id: "id1", model: "m1" };
    yield { type: "tool_call_start", index: 0, id: "c1" };
    yield { type: "tool_call_delta", index: 0, nameDelta: "ls", argumentsDelta: "{}" };
    yield { type: "usage", inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 };
    yield { type: "message_end", finishReason: "tool_calls" };
  }
  const result = await aggregateOpenAIResponse(good());
  assert.deepEqual(result.usage, {
    prompt_tokens: 100,
    completion_tokens: 10,
    total_tokens: 110,
    prompt_tokens_details: { cached_tokens: 80 },
  });

  async function* nameless(): AsyncGenerator<CanonicalEvent> {
    yield { type: "message_start", id: "id2", model: "m1" };
    yield { type: "tool_call_start", index: 0, id: "c1" };
    yield { type: "tool_call_delta", index: 0, argumentsDelta: "{}" };
    yield { type: "message_end", finishReason: "tool_calls" };
  }
  await assert.rejects(() => aggregateOpenAIResponse(nameless()), { code: "PROTOCOL_INCOMPATIBLE" });
});
