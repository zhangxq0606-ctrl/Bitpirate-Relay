import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildMacOSLaunchAgentPlist, buildWindowsVbsLauncher } from "../src/platform/autostart.js";
import {
  buildKeychainInteractiveAddCommand,
  buildKeychainServiceName,
  decodeKeychainSecret,
  MacOSKeychainCredentialStore,
} from "../src/platform/macos-keychain.js";

test("MacOS LaunchAgent plist snapshots node, script, logs, and domestic NO_PROXY", () => {
  const plist = buildMacOSLaunchAgentPlist({
    nodeExe: "/opt/homebrew/bin/node",
    scriptPath: "/Users/demo/Bitpirate-Relay/dist/src/cli/service-launch.js",
    outLogPath: "/Users/demo/Library/Application Support/BitpirateRelay/runtime/service.out.log",
    errLogPath: "/Users/demo/Library/Application Support/BitpirateRelay/runtime/service.err.log",
    env: { HTTPS_PROXY: "http://proxy.example:8080", NO_PROXY: "corp.internal" },
  });
  assert.match(plist, /<string>dev\.bitpirate\.relay<\/string>/);
  assert.match(plist, /<string>--use-env-proxy<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>HTTPS_PROXY<\/key>\s*<string>http:\/\/proxy\.example:8080<\/string>/);
  assert.match(plist, /corp\.internal,localhost,127\.0\.0\.1,::1,copilot\.tencent\.com,www\.codebuddy\.cn/);

  const vbs = buildWindowsVbsLauncher("C:\\Program Files\\nodejs\\node.exe", "C:\\app\\service-launch.js");
  assert.match(vbs, /WScript\.Shell/);
  assert.match(vbs, /, 0, False/);
});

test("MacOSKeychainCredentialStore passes base64 payload via stdin, handles exit 44, and keeps versionTracksMissing=false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bpr-kc-"));
  try {
    const credential = { accessToken: "secret-access-token", refreshToken: "secret-refresh", expiresAt: 1999999999, uid: "u-1" };
    const service = buildKeychainServiceName("workbuddy-cn");
    assert.equal(service, "dev.bitpirate.relay.workbuddy-cn");
    const cmd = buildKeychainInteractiveAddCommand(service, "China", credential);
    assert.match(cmd, /^add-generic-password -U -s "dev\.bitpirate\.relay\.workbuddy-cn" -a "default"/);
    assert.ok(!cmd.includes("secret-access-token"), "plaintext secret must not appear in security command");
    const b64 = cmd.match(/-w "([^"]+)"/)?.[1];
    assert.ok(b64);
    assert.deepEqual(decodeKeychainSecret(b64), credential);
    assert.deepEqual(decodeKeychainSecret(JSON.stringify(credential)), credential);

    let savedPayload = "";
    const store = new MacOSKeychainCredentialStore("workbuddy-cn", "China", {
      runtimeDir: dir,
      locksDir: join(dir, "locks"),
      securityRunner: async (args, stdin) => {
        if (args[0] === "-i") {
          savedPayload = stdin ?? "";
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "find-generic-password") {
          const match = savedPayload.match(/-w "([^"]+)"/)?.[1];
          return match ? { code: 0, stdout: match, stderr: "" } : { code: 44, stdout: "", stderr: "" };
        }
        if (args[0] === "delete-generic-password") {
          savedPayload = "";
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });
    assert.equal(store.versionTracksMissing, false);
    assert.equal(await store.load(), undefined);
    await store.save(credential);
    assert.ok(await store.version());
    assert.deepEqual(await store.load(), credential);
    await store.delete();
    assert.equal(await store.load(), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
