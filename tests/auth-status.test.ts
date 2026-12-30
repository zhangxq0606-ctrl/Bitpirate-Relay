import assert from "node:assert/strict";
import test from "node:test";
import { authStatusExitCode, describeAuthStatus } from "../src/cli/oauth-status.js";
import { saveOAuthCredential } from "../src/cli/oauth-login.js";
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from "../src/adapters/workbuddy/auth.js";

function memStore(initial?: WorkBuddyCredential): WorkBuddyCredentialStore & { value: WorkBuddyCredential | undefined } {
  const store = {
    value: initial,
    async load() { return store.value; },
    async save(c: WorkBuddyCredential) { store.value = c; },
  };
  return store;
}

test("authStatusExitCode succeeds when at least one slot is usable and none errored", () => {
  const ok = describeAuthStatus({
    siteId: "workbuddy-cn", label: "China", authorized: true, accessTokenPresent: true,
    refreshTokenPresent: true, expiresAt: 2000, uidPresent: true, enterpriseIdPresent: false,
  }, 1000, { loginCommand: "bpr auth login cn", refreshCommand: "bpr auth refresh cn" });
  const missing = describeAuthStatus({
    siteId: "workbuddy-intl", label: "International", authorized: false, accessTokenPresent: false,
    refreshTokenPresent: false, uidPresent: false, enterpriseIdPresent: false,
  }, 1000, { loginCommand: "bpr auth login intl", refreshCommand: "bpr auth refresh intl" });
  const err = describeAuthStatus({
    siteId: "workbuddy-intl", label: "International", authorized: false, accessTokenPresent: false,
    refreshTokenPresent: false, uidPresent: false, enterpriseIdPresent: false, error: "boom",
  }, 1000, { loginCommand: "bpr auth login intl", refreshCommand: "bpr auth refresh intl" });

  assert.equal(authStatusExitCode([ok, missing]), 0);
  assert.equal(authStatusExitCode([missing]), 1);
  assert.equal(authStatusExitCode([ok, err]), 1);
});

test("saveOAuthCredential prevents duplicate or unverifiable UIDs across slots of the same site", async () => {
  const existing = memStore({ accessToken: "a", refreshToken: "r", expiresAt: 99999, uid: "uid-1" });
  const target = memStore();
  await assert.rejects(() => saveOAuthCredential({ store: target, otherAccountStores: [existing] }, {
    accessToken: "b", refreshToken: "r", expiresAt: 99999, uid: "uid-1",
  }), /already saved in another slot/);
  await assert.rejects(() => saveOAuthCredential({ store: target, otherAccountStores: [existing] }, {
    accessToken: "b", refreshToken: "r", expiresAt: 99999,
  }), /Could not verify/);
  assert.equal(target.value, undefined);

  await saveOAuthCredential({ store: target, otherAccountStores: [existing] }, {
    accessToken: "b", refreshToken: "r", expiresAt: 99999, uid: "uid-2",
  });
  const saved = target.value as WorkBuddyCredential | undefined;
  assert.equal(saved?.uid, "uid-2");
});
