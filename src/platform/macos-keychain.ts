import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { RelayError } from "../core/errors.js";
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from "../adapters/workbuddy/auth.js";
import { withNamedLock } from "./lock.js";
import { KEYCHAIN_SERVICE_PREFIX, resolveAppPaths, writeSecureFile } from "./paths.js";
import { parseStoredCredential } from "./windows-dpapi.js";

const SECURITY_BIN = "/usr/bin/security";
const KEYCHAIN_ACCOUNT = "default";
const KEYCHAIN_TIMEOUT_MS = 10_000;

export interface SecurityRunnerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SecurityRunner = (args: string[], stdin?: string) => Promise<SecurityRunnerResult>;

export function buildKeychainServiceName(slotId: string): string {
  return `${KEYCHAIN_SERVICE_PREFIX}.${slotId}`;
}

/**
 * Formats an interactive `/usr/bin/security -i` command with a base64-encoded payload
 * so credentials stay off the process command line (`ps` / argv) and avoid quote pitfalls.
 */
export function buildKeychainInteractiveAddCommand(
  service: string,
  label: string,
  credential: WorkBuddyCredential,
): string {
  const encoded = Buffer.from(JSON.stringify(credential), "utf8").toString("base64");
  const safeLabel = label.replace(/[\r\n"\\]/g, " ").trim() || "Bitpirate Relay";
  return `add-generic-password -U -s "${escapeSecurityArg(service)}" -a "${KEYCHAIN_ACCOUNT}" -l "${safeLabel}" -w "${encoded}"\n`;
}

export function decodeKeychainSecret(raw: string): WorkBuddyCredential {
  const trimmed = raw.trim();
  if (!trimmed) throw storeError("The credential in macOS Keychain is empty");
  const jsonText = trimmed.startsWith("{")
    ? trimmed
    : Buffer.from(trimmed, "base64").toString("utf8");
  return parseStoredCredential(jsonText, "The credential in macOS Keychain is invalid");
}

function escapeSecurityArg(value: string): string {
  return value.replace(/[\r\n"\\]/g, "");
}

export class MacOSKeychainCredentialStore implements WorkBuddyCredentialStore {
  readonly #service: string;
  readonly #label: string;
  readonly #stampPath: string;
  readonly #runSecurity: SecurityRunner;
  readonly #locksDir: string | undefined;
  /** External edits or missing stamp files cannot prove absence in Keychain. */
  readonly versionTracksMissing = false;

  constructor(
    slotId: string,
    label: string,
    options: {
      service?: string;
      runtimeDir?: string;
      locksDir?: string;
      securityRunner?: SecurityRunner;
    } = {},
  ) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slotId)) {
      throw storeError(`Invalid credential slot identifier: ${slotId}`);
    }
    const paths = resolveAppPaths();
    this.#service = options.service ?? buildKeychainServiceName(slotId);
    this.#label = `Bitpirate Relay - ${label}`;
    this.#stampPath = join(options.runtimeDir ?? paths.runtimeDir, `cred-version-${slotId}.txt`);
    this.#locksDir = options.locksDir;
    this.#runSecurity = options.securityRunner ?? defaultSecurityRunner;
  }

  get location(): string { return `macOS Keychain (${this.#service})`; }
  get service(): string { return this.#service; }

  async load(): Promise<WorkBuddyCredential | undefined> {
    const result = await this.#runSecurity([
      "find-generic-password",
      "-s", this.#service,
      "-a", KEYCHAIN_ACCOUNT,
      "-w",
    ]);
    // errSecItemNotFound
    if (result.code === 44) return undefined;
    if (result.code !== 0) {
      throw storeError(`Unable to read credential from macOS Keychain (security exit ${result.code})`);
    }
    return decodeKeychainSecret(result.stdout);
  }

  async save(credential: WorkBuddyCredential): Promise<void> {
    const command = buildKeychainInteractiveAddCommand(this.#service, this.#label, credential);
    const result = await this.#runSecurity(["-i"], command);
    // `security -i` can emit command errors to stderr even while exiting 0.
    if (result.code !== 0 || result.stderr.trim().length > 0) {
      throw storeError(`Unable to save credential to macOS Keychain (security exit ${result.code})`);
    }
    await writeSecureFile(this.#stampPath, `${randomUUID()}\n`).catch(() => undefined);
  }

  async delete(): Promise<void> {
    const result = await this.#runSecurity([
      "delete-generic-password",
      "-s", this.#service,
      "-a", KEYCHAIN_ACCOUNT,
    ]);
    if (result.code !== 0 && result.code !== 44) {
      throw storeError(`Unable to delete credential from macOS Keychain (security exit ${result.code})`);
    }
    await unlink(this.#stampPath).catch(() => undefined);
  }

  async version(): Promise<string | undefined> {
    try {
      const info = await stat(this.#stampPath, { bigint: true });
      return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}`;
    } catch {
      return undefined;
    }
  }

  withRefreshLock<T>(operation: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    return withNamedLock(
      "refresh",
      this.#service,
      60_000,
      operation,
      this.#locksDir ? { locksDir: this.#locksDir } : {},
    );
  }
}

function defaultSecurityRunner(args: string[], stdin?: string): Promise<SecurityRunnerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY_BIN, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(storeError("macOS Keychain operation timed out"));
    }, KEYCHAIN_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", () => {
      clearTimeout(timer);
      reject(storeError("macOS /usr/bin/security is unavailable"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

function storeError(message: string): RelayError {
  return new RelayError({ code: "UPSTREAM_AUTH_FAILED", message, status: 500 });
}
