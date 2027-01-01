import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createRelayServer } from "../src/api/server.js";
import { RelayError } from "../src/core/errors.js";
import type { CanonicalEvent } from "../src/core/types.js";

async function startTestServer(apiKey = "test-local-key-123456") {
  const seenEfforts: Array<string | undefined> = [];
  const logs: Array<Record<string, unknown>> = [];
  const server = createRelayServer(
    { host: "127.0.0.1", port: 0, apiKey },
    {
      retryDelaysMs: [0],
      logSink: line => logs.push(JSON.parse(line) as Record<string, unknown>),
      models: [
        {
          id: "workbuddy-cn/minimax-m4",
          upstreamModel: "minimax-m4",
          ownedBy: "workbuddy-cn",
          supportsImages: true,
          reasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "low",
          backend: {
            async *stream(req): AsyncGenerator<CanonicalEvent> {
              seenEfforts.push(req.generation?.reasoningEffort);
              yield { type: "message_start", id: "c1", model: req.model };
              yield { type: "text_delta", text: "hi" };
              yield { type: "usage", inputTokens: 10, outputTokens: 2, cachedInputTokens: 8 };
              yield { type: "message_end", finishReason: "stop" };
            },
          },
        },
        {
          id: "workbuddy-cn/limited",
          upstreamModel: "limited",
          ownedBy: "workbuddy-cn",
          backend: {
            async *stream(): AsyncGenerator<CanonicalEvent> {
              throw new RelayError({ code: "RATE_LIMITED", message: "slow down", status: 429, retryable: true, retryAfterMs: 7000 });
            },
          },
        },
        {
          id: "workbuddy-cn/hang",
          upstreamModel: "hang",
          ownedBy: "workbuddy-cn",
          backend: {
            async *stream(req, signal): AsyncGenerator<CanonicalEvent> {
              yield { type: "message_start", id: "h1", model: req.model };
              await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
            },
          },
        },
      ],
      statusProvider: () => ({ pid: process.pid, models: ["workbuddy-cn/minimax-m4"] }),
    },
  );
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, apiKey, seenEfforts, logs };
}

test("Relay server enforces auth, injects route defaultReasoningEffort, and exposes cached tokens", async () => {
  const { server, url, apiKey, seenEfforts, logs } = await startTestServer();
  try {
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.equal((await fetch(`${url}/v1/models`)).status, 401);

    const statusResp = await fetch(`${url}/v1/status`, { headers: { authorization: `Bearer ${apiKey}` } });
    assert.equal(statusResp.status, 200);

    const chatResp = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "workbuddy-cn/minimax-m4", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chatResp.status, 200);
    const body = await chatResp.json() as { model: string; usage: { prompt_tokens_details: { cached_tokens: number } } };
    assert.equal(body.model, "workbuddy-cn/minimax-m4");
    assert.equal(body.usage.prompt_tokens_details.cached_tokens, 8);
    assert.deepEqual(seenEfforts, ["low"]);

    const rejected = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "workbuddy-cn/minimax-m4", reasoning_effort: "max", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rejected.status, 400);

    const rateLimited = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "workbuddy-cn/limited", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get("retry-after"), "7");

    // Verify structured telemetry fields on ok, error, and client-aborted requests.
    const okLog = logs.find(entry => entry.status === "ok" && entry.model === "workbuddy-cn/minimax-m4");
    assert.equal(okLog?.reasoningEffort, "low");
    assert.equal(okLog?.finishReason, "stop");
    assert.equal(okLog?.httpStatus, undefined);
    const errLog = logs.find(entry => entry.status === "error" && entry.model === "workbuddy-cn/limited");
    assert.equal(errLog?.errorCode, "RATE_LIMITED");
    assert.equal(errLog?.httpStatus, 429);

    const abortController = new AbortController();
    const abortResp = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "workbuddy-cn/hang", stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: abortController.signal,
    });
    abortController.abort();
    await abortResp.body?.cancel().catch(() => undefined);
    for (let i = 0; i < 50 && !logs.some(entry => entry.status === "aborted"); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const abortLog = logs.find(entry => entry.status === "aborted");
    assert.ok(abortLog);
    assert.equal(abortLog?.errorCode, undefined);
    assert.equal(abortLog?.httpStatus, undefined);

    // Clients sending query strings or trailing slashes still match routes cleanly.
    const modelsQuery = await fetch(`${url}/v1/models?foo=1`, { headers: { authorization: `Bearer ${apiKey}` } });
    assert.equal(modelsQuery.status, 200);
    const chatQuery = await fetch(`${url}/v1/chat/completions/?api-version=2025`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "workbuddy-cn/minimax-m4", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chatQuery.status, 200);

    // Reject non-loopback Host headers (DNS-rebinding protection).
    const port = new URL(url).port;
    const statusForHost = (hostHeader: string) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, path: "/health", headers: { host: hostHeader } }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(await statusForHost(`127.0.0.1:${port}`), 200);
    assert.equal(await statusForHost(`localhost:${port}`), 200);
    assert.equal(await statusForHost(`[::1]:${port}`), 200);
    assert.equal(await statusForHost(`evil.example:${port}`), 403);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
