import { spawn } from "node:child_process";
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { RelayError } from "../core/errors.js";
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from "../adapters/workbuddy/auth.js";
import { withNamedLock } from "./lock.js";
import { resolveAppPaths } from "./paths.js";
import { resolveWindowsPowerShell } from "./windows-shell.js";

const SAVE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
$path = $env:BPR_CREDENTIAL_PATH
$plain = [Console]::In.ReadToEnd()
$encrypted = [System.Security.Cryptography.ProtectedData]::Protect(
  [System.Text.Encoding]::UTF8.GetBytes($plain), $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$directory = [System.IO.Path]::GetDirectoryName($path)
[System.IO.Directory]::CreateDirectory($directory) | Out-Null
$temporary = $path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
try {
  [System.IO.File]::WriteAllBytes($temporary, $encrypted)
  if ([System.IO.File]::Exists($path)) {
    [System.IO.File]::Replace($temporary, $path, [NullString]::Value)
  } else {
    [System.IO.File]::Move($temporary, $path)
  }
} finally {
  if ([System.IO.File]::Exists($temporary)) { [System.IO.File]::Delete($temporary) }
}
`;

const LOAD_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$path = $env:BPR_CREDENTIAL_PATH
if (-not [System.IO.File]::Exists($path)) { [Console]::Out.Write('BPR_CREDENTIAL_MISSING'); exit 2 }
$encrypted = [System.IO.File]::ReadAllBytes($path)
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $encrypted, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))
`;

export class WindowsDpapiCredentialStore implements WorkBuddyCredentialStore {
  readonly #path: string;
  readonly versionTracksMissing = true;

  constructor(slotId: string, credentialsDir?: string) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slotId)) {
      throw storeError(`Invalid credential slot identifier: ${slotId}`);
    }
    const dir = credentialsDir ?? resolveAppPaths().credentialsDir;
    this.#path = join(dir, `${slotId}.bin`);
  }

  get location(): string { return this.#path; }

  async load(): Promise<WorkBuddyCredential | undefined> {
    const result = await runPowerShell(LOAD_SCRIPT, this.#path);
    if (result.code === 2 && result.stdout === "BPR_CREDENTIAL_MISSING") {
      if (await this.version() !== undefined) {
        throw storeError(`PowerShell cannot access an existing Windows credential file: ${this.#path}`);
      }
      return undefined;
    }
    if (result.code !== 0) {
      throw storeError(`Unable to read credential from Windows secure storage (helper exit ${result.code}, file: ${this.#path})`);
    }
    return parseStoredCredential(result.stdout, "The credential in Windows secure storage is invalid");
  }

  async save(credential: WorkBuddyCredential): Promise<void> {
    const result = await runPowerShell(SAVE_SCRIPT, this.#path, JSON.stringify(credential));
    if (result.code !== 0) {
      throw storeError("Unable to save credential to Windows secure storage");
    }
  }

  async delete(): Promise<void> {
    try {
      await unlink(this.#path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw storeError(`Unable to delete Windows credential file: ${this.#path}`);
    }
  }

  async version(): Promise<string | undefined> {
    try {
      const info = await stat(this.#path, { bigint: true });
      return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw storeError("Unable to inspect credential in Windows secure storage");
    }
  }

  withRefreshLock<T>(operation: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    return withNamedLock("refresh", this.#path, 60_000, operation);
  }
}

export function parseStoredCredential(raw: string, errorMessage: string): WorkBuddyCredential {
  try {
    const value = JSON.parse(raw) as Partial<WorkBuddyCredential>;
    if (typeof value.accessToken !== "string" || !value.accessToken
      || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)
      || (value.refreshToken !== undefined && typeof value.refreshToken !== "string")) {
      throw new Error("invalid fields");
    }
    return {
      accessToken: value.accessToken,
      refreshToken: value.refreshToken ?? "",
      expiresAt: value.expiresAt,
      ...(typeof value.domain === "string" ? { domain: value.domain } : {}),
      ...(typeof value.uid === "string" ? { uid: value.uid } : {}),
      ...(typeof value.enterpriseId === "string" ? { enterpriseId: value.enterpriseId } : {}),
    };
  } catch {
    throw storeError(errorMessage);
  }
}

function runPowerShell(script: string, path: string, input?: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      resolveWindowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      {
        env: { ...process.env, BPR_CREDENTIAL_PATH: path },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(storeError("Windows secure storage operation timed out"));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", () => {
      clearTimeout(timer);
      reject(storeError("PowerShell is required for Windows secure storage"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout });
    });
    child.stdin.end(input);
  });
}

function storeError(message: string): RelayError {
  return new RelayError({ code: "UPSTREAM_AUTH_FAILED", message, status: 500 });
}
