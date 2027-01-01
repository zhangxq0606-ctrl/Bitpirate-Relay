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

test("WorkBuddyClient performs one reactive refresh on OAuth HTTP 401 and skips HTTP 403", async () => {
  const seenAuth: string[] = [];
  let refreshCalls = 0;
  const sseBody = 'data: {"id":"1","model":"m","choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const client = new WorkBuddyClient({
    baseUrl: "https://copilot.tencent.com/v2",
    credentialProvider: {
      async getCredential() { return { accessToken: "stale", refreshToken: "r1", expiresAt: 9_999_999_999 }; },
      async refreshRejected(rejected, _signal, onRefreshWait) {
        refreshCalls += 1;
        assert.equal(rejected.accessToken, "stale");
        onRefreshWait?.(14);
        return { accessToken: "fresh", refreshToken: "r2", expiresAt: 9_999_999_999 };
      },
    },
    fetch: async (_url, init) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenAuth.push(auth);
      if (auth === "Bearer stale") return new Response(JSON.stringify({ code: 40101, msg: "expired" }), { status: 401 });
      return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  const events = [];
  for await (const event of client.stream({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }, new AbortController().signal)) {
    events.push(event);
  }
  assert.equal(refreshCalls, 1);
  assert.deepEqual(seenAuth, ["Bearer stale", "Bearer fresh"]);
  assert.ok(events.some(e => e.type === "auth_timing" && e.refreshWaitMs === 14));
  assert.ok(events.some(e => e.type === "text_delta" && e.text === "recovered"));

  // HTTP 403 must never trigger reactive refresh.
  let forbiddenRefresh = 0;
  let forbiddenPosts = 0;
  const forbiddenClient = new WorkBuddyClient({
    baseUrl: "https://copilot.tencent.com/v2",
    credentialProvider: {
      async getCredential() { return { accessToken: "tok", refreshToken: "r1", expiresAt: 9_999_999_999 }; },
      async refreshRejected() { forbiddenRefresh += 1; return { accessToken: "new", refreshToken: "r2", expiresAt: 9_999_999_999 }; },
    },
    fetch: async () => {
      forbiddenPosts += 1;
      return new Response(JSON.stringify({ code: 40309, msg: "restricted" }), { status: 403 });
    },
  });
  await assert.rejects(async () => {
    for await (const _ of forbiddenClient.stream({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }, new AbortController().signal)) { /* drain */ }
  }, { code: "UPSTREAM_AUTH_FAILED", status: 403 });
  assert.equal(forbiddenRefresh, 0);
  assert.equal(forbiddenPosts, 1);

  // Repeated 401 after rotation never loops.
  let loopRefresh = 0;
  let loopPosts = 0;
  const loopClient = new WorkBuddyClient({
    baseUrl: "https://copilot.tencent.com/v2",
    credentialProvider: {
      async getCredential() { return { accessToken: "old", refreshToken: "r1", expiresAt: 9_999_999_999 }; },
      async refreshRejected() { loopRefresh += 1; return { accessToken: "rotated", refreshToken: "r2", expiresAt: 9_999_999_999 }; },
    },
    fetch: async () => {
      loopPosts += 1;
      return new Response(JSON.stringify({ code: 40102, msg: "revoked" }), { status: 401 });
    },
  });
  await assert.rejects(async () => {
    for await (const _ of loopClient.stream({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true }, new AbortController().signal)) { /* drain */ }
  }, { code: "UPSTREAM_AUTH_FAILED", status: 401 });
  assert.equal(loopRefresh, 1);
  assert.equal(loopPosts, 2);
});
