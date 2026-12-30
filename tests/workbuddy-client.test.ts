import assert from "node:assert/strict";
import test from "node:test";
import { WorkBuddyClient } from "../src/adapters/workbuddy/client.js";
import { WORKBUDDY_CHINA_OAUTH_SITE, WORKBUDDY_INTL_OAUTH_SITE } from "../src/adapters/workbuddy/auth.js";

test("WorkBuddyClient adds x-conversation-* UUID headers only for international OAuth", async () => {
  const captured: Array<Record<string, string>> = [];
  const sseBody = 'data: {"id":"1","model":"m","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const mockFetch: typeof fetch = async (_url, init) => {
    const h: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { h[k] = v; });
    captured.push(h);
    return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const creds = { getCredential: async () => ({ accessToken: "tok", refreshToken: "ref", expiresAt: 9999999999 }) };
  const intlClient = new WorkBuddyClient({ baseUrl: "https://www.workbuddy.ai/v2", credentialProvider: creds, oauthSite: WORKBUDDY_INTL_OAUTH_SITE, fetch: mockFetch });
  const cnClient = new WorkBuddyClient({ baseUrl: "https://copilot.tencent.com/v2", credentialProvider: creds, oauthSite: WORKBUDDY_CHINA_OAUTH_SITE, fetch: mockFetch });

  for await (const _ of intlClient.stream({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true }, new AbortController().signal)) { /* drain */ }
  for await (const _ of cnClient.stream({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true }, new AbortController().signal)) { /* drain */ }

  assert.match(captured[0]!["x-conversation-id"] ?? "", /^[0-9a-f-]{36}$/);
  assert.match(captured[0]!["x-conversation-request-id"] ?? "", /^[0-9a-f-]{36}$/);
  assert.match(captured[0]!["x-conversation-message-id"] ?? "", /^[0-9a-f-]{36}$/);
  assert.equal(captured[1]!["x-conversation-id"], undefined);
});

test("WorkBuddyClient parses Retry-After and redacts long tokens in upstream error details", async () => {
  const longToken = "a".repeat(60);
  const mockFetch: typeof fetch = async () => new Response(
    JSON.stringify({ code: 14003, msg: `busy ${longToken}` }),
    { status: 429, headers: { "retry-after": "12" } },
  );
  const client = new WorkBuddyClient({ baseUrl: "https://copilot.tencent.com/v2", apiKey: "k", fetch: mockFetch });
  await assert.rejects(async () => {
    for await (const _ of client.stream({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }, new AbortController().signal)) { /* drain */ }
  }, (error: Error & { code?: string; retryAfterMs?: number }) => {
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.retryAfterMs, 12_000);
    assert.match(error.message, /14003/);
    assert.match(error.message, /\[REDACTED\]/);
    assert.ok(!error.message.includes(longToken));
    return true;
  });
});
