import assert from "node:assert/strict";
import test from "node:test";
import {
  oauthChatHeaders,
  oauthCompatibilityHeaders,
  RefreshingOAuthProvider,
  WORKBUDDY_CHINA_OAUTH_SITE,
  WORKBUDDY_INTL_OAUTH_SITE,
  WorkBuddyOAuthFlow,
  type WorkBuddyCredential,
  type WorkBuddyCredentialStore,
} from "../src/adapters/workbuddy/auth.js";

class MemoryStore implements WorkBuddyCredentialStore {
  credential: WorkBuddyCredential | undefined;
  loads = 0;
  saves = 0;
  ver = 1;
  versionTracksMissing: boolean;
  constructor(initial?: WorkBuddyCredential, versionTracksMissing = true) {
    this.credential = initial;
    this.versionTracksMissing = versionTracksMissing;
  }
  async load(): Promise<WorkBuddyCredential | undefined> { this.loads += 1; return this.credential; }
  async save(credential: WorkBuddyCredential): Promise<void> { this.saves += 1; this.credential = credential; this.ver += 1; }
  async version(): Promise<string | undefined> {
    if (!this.credential) return undefined;
    return `v${this.ver}`;
  }
}

test("oauth headers use BitpirateRelay user agent and exact allowlisted compatibility fields", () => {
  const cn = oauthCompatibilityHeaders(WORKBUDDY_CHINA_OAUTH_SITE);
  assert.equal(cn["user-agent"], "BitpirateRelay/0.1");
  assert.equal(cn.origin, "https://www.codebuddy.cn");
  const chat = oauthChatHeaders({ accessToken: "tok", refreshToken: "ref", expiresAt: 9999999999 }, WORKBUDDY_INTL_OAUTH_SITE);
  assert.equal(chat["x-product"], "SaaS");
  assert.equal(chat["x-no-user-id"], "1");
  assert.equal(chat["x-no-enterprise-id"], "1");
  assert.equal(chat["x-no-department-info"], "1");
});

test("WorkBuddyOAuthFlow keeps cookies in memory across start/poll and returns credential", async () => {
  const seenCookies: Array<string | null> = [];
  const flow = new WorkBuddyOAuthFlow({
    site: WORKBUDDY_CHINA_OAUTH_SITE,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      seenCookies.push(headers.get("cookie"));
      const u = String(url);
      if (u.includes("/auth/state")) {
        return new Response(JSON.stringify({ code: 0, data: { state: "st1", authUrl: "https://example.com/login" } }), {
          headers: { "set-cookie": "session=abc; Path=/; HttpOnly" },
        });
      }
      if (u.includes("/auth/token")) {
        return new Response(JSON.stringify({ code: 0, data: { accessToken: "at", refreshToken: "rt", expiresIn: 3600 } }));
      }
      return new Response(JSON.stringify({ code: 0, data: { uid: "u1" } }));
    },
  });
  const session = await flow.start();
  const credential = await flow.poll(session);
  assert.equal(credential?.accessToken, "at");
  assert.equal(credential?.uid, "u1");
  assert.equal(seenCookies[1], "session=abc");
});

test("RefreshingOAuthProvider caches warm reads, single-flights refreshes, and respects versionTracksMissing=false", async () => {
  const now = Math.floor(Date.now() / 1000);
  const store = new MemoryStore({ accessToken: "old", refreshToken: "rt", expiresAt: now + 3600 });
  let refreshCalls = 0;
  const provider = new RefreshingOAuthProvider({
    store,
    fetch: async () => {
      refreshCalls += 1;
      return new Response(JSON.stringify({ code: 0, data: { accessToken: "new", refreshToken: "rt2", expiresIn: 7200 } }));
    },
  });
  const c1 = await provider.getCredential(new AbortController().signal);
  const c2 = await provider.getCredential(new AbortController().signal);
  assert.equal(c1.accessToken, "old");
  assert.equal(c2.accessToken, "old");
  assert.equal(store.loads, 1);

  // Near expiry triggers single-flight refresh independent of caller cancellation.
  store.credential = { accessToken: "expiring", refreshToken: "rt", expiresAt: now + 60 };
  store.ver += 1;
  const aborted = new AbortController();
  const [r1, r2] = await Promise.all([
    provider.getCredential(aborted.signal),
    provider.getCredential(new AbortController().signal),
  ]);
  assert.equal(r1.accessToken, "new");
  assert.equal(r2.accessToken, "new");
  assert.equal(refreshCalls, 1);
  assert.equal(store.saves, 1);

  // Keychain-like store where missing version stamp does NOT prove absence.
  const keychainLike = new MemoryStore({ accessToken: "kc", refreshToken: "rt", expiresAt: now + 3600 }, false);
  keychainLike.version = async () => undefined;
  const kcProvider = new RefreshingOAuthProvider({ store: keychainLike });
  const snap = await kcProvider.inspect();
  assert.equal(snap.state, "authorized");
  assert.equal(keychainLike.loads, 1);
});

test("RefreshingOAuthProvider.refreshRejected rotates a locally-unexpired token once and coalesces concurrent callers", async () => {
  const now = Math.floor(Date.now() / 1000);
  const rejected: WorkBuddyCredential = { accessToken: "early-revoked", refreshToken: "rt1", expiresAt: now + 7200 };
  const store = new MemoryStore(rejected);
  let refreshCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider = new RefreshingOAuthProvider({
    store,
    fetch: async () => {
      refreshCalls += 1;
      await gate;
      return new Response(JSON.stringify({ code: 0, data: { accessToken: "rotated", refreshToken: "rt2", expiresIn: 7200 } }));
    },
  });

  const signal = new AbortController().signal;
  const first = provider.refreshRejected(rejected, signal);
  const second = provider.refreshRejected(rejected, signal);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.accessToken, "rotated");
  assert.equal(b.accessToken, "rotated");
  assert.equal(refreshCalls, 1);

  const late = await provider.refreshRejected(rejected, signal);
  assert.equal(late.accessToken, "rotated");
  assert.equal(refreshCalls, 1);
});
