import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RelayError } from "../core/errors.js";
import { resolveAppPaths } from "./paths.js";
import { resolveWindowsPowerShell } from "./windows-shell.js";

export type LockNamespace = "refresh" | "build";

export interface PosixLockOptions {
  locksDir?: string;
  staleMs?: number;
  heartbeatMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

interface LockPayload {
  pid: number;
  token: string;
  updatedAt: number;
}

const DEFAULT_STALE_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 2_000;

const WINDOWS_MUTEX_SCRIPT = `
$ErrorActionPreference = 'Stop'
$timeoutMs = [int]$env:BPR_LOCK_TIMEOUT_MS
$mutex = New-Object System.Threading.Mutex($false, $env:BPR_LOCK_MUTEX_NAME)
$held = $false
try {
  try { $held = $mutex.WaitOne($timeoutMs) }
  catch [System.Threading.AbandonedMutexException] { $held = $true }
  if (-not $held) { exit 3 }
  [Console]::Out.WriteLine('LOCKED')
  [Console]::Out.Flush()
  [Console]::In.ReadToEnd() | Out-Null
} finally {
  if ($held) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
`;

export function withNamedLock<T>(
  namespace: LockNamespace,
  key: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
  options: { locksDir?: string } = {},
): Promise<T> {
  if (process.platform === "win32") {
    return withWindowsMutex(namespace, key, timeoutMs, operation);
  }
  return withPosixFileLock(namespace, key, timeoutMs, operation, options);
}

function withWindowsMutex<T>(
  namespace: LockNamespace,
  key: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const identity = createHash("sha256").update(key.toLowerCase()).digest("hex");
  const name = namespace === "build" ? `Local\\BitpirateRelay.Build.${identity}` : `Local\\BitpirateRelay.Refresh.${identity}`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      resolveWindowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_MUTEX_SCRIPT, "utf16le").toString("base64")],
      {
        env: {
          ...process.env,
          BPR_LOCK_MUTEX_NAME: name,
          BPR_LOCK_TIMEOUT_MS: String(Math.max(1, Math.floor(timeoutMs))),
        },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    let acquired = false;
    let completed = false;
    let output = "";
    const controller = new AbortController();
    const timer = setTimeout(() => {
      child.kill();
      reject(lockError(namespace, `timed out waiting for ${namespace} lock`));
    }, timeoutMs + 5_000);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (acquired || !output.includes("LOCKED")) return;
      acquired = true;
      clearTimeout(timer);
      void (async () => {
        try {
          resolve(await operation(controller.signal));
        } catch (error) {
          reject(error);
        } finally {
          completed = true;
          child.stdin.end();
        }
      })();
    });
    child.once("error", () => {
      clearTimeout(timer);
      reject(lockError(namespace, "PowerShell is required for Windows cross-process locking"));
    });
    child.once("close", () => {
      clearTimeout(timer);
      if (!acquired) {
        reject(lockError(namespace, `unable to acquire ${namespace} lock`));
      } else if (!completed) {
        const error = lockError(namespace, `${namespace} lock was lost unexpectedly`);
        controller.abort(error);
        reject(error);
      }
    });
  });
}

/**
 * Pure Node.js zero-dependency atomic lockfile for POSIX platforms.
 * Exported directly so concurrency and stale-PID recovery are unit-testable on any OS.
 */
export async function withPosixFileLock<T>(
  namespace: LockNamespace,
  key: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
  options: PosixLockOptions = {},
): Promise<T> {
  const locksDir = options.locksDir ?? resolveAppPaths().locksDir;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const pollMinMs = options.pollMinMs ?? 50;
  const pollMaxMs = options.pollMaxMs ?? 150;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const lockPath = join(locksDir, `${namespace}-${digest}.lock`);
  const token = randomUUID();
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        const payload: LockPayload = { pid: process.pid, token, updatedAt: Date.now() };
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw lockError(namespace, `failed to create ${namespace} lock file`, error);
      const removedStale = await tryRemoveStaleLock(lockPath, staleMs, isPidAlive);
      if (removedStale) continue;
      if (Date.now() >= deadline) {
        throw lockError(namespace, `timed out waiting for ${namespace} lock`);
      }
      const waitMs = pollMinMs + Math.floor(Math.random() * Math.max(1, pollMaxMs - pollMinMs + 1));
      await delayMs(Math.min(waitMs, Math.max(1, deadline - Date.now())));
    }
  }

  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    void refreshLockHeartbeat(lockPath, token).then((alive) => {
      if (!alive && !controller.signal.aborted) {
        controller.abort(lockError(namespace, `${namespace} lock was lost unexpectedly`));
      }
    });
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    return await operation(controller.signal);
  } finally {
    clearInterval(heartbeat);
    await releaseOwnedLock(lockPath, token);
  }
}

async function tryRemoveStaleLock(
  lockPath: string,
  staleMs: number,
  isPidAlive: (pid: number) => boolean,
): Promise<boolean> {
  const payload = await readLockPayload(lockPath);
  if (!payload) return false;
  const alive = isPidAlive(payload.pid);
  const expired = Date.now() - payload.updatedAt > staleMs;
  if (alive && !expired) return false;
  // Recheck right before unlinking so we minimize races with a fresh lock.
  const current = await readLockPayload(lockPath);
  if (!current || current.token !== payload.token) return false;
  await unlink(lockPath).catch(() => undefined);
  return true;
}

async function refreshLockHeartbeat(lockPath: string, token: string): Promise<boolean> {
  const current = await readLockPayload(lockPath);
  if (!current || current.token !== token) return false;
  const next: LockPayload = { pid: process.pid, token, updatedAt: Date.now() };
  await writeFile(lockPath, JSON.stringify(next), { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
  return true;
}

async function releaseOwnedLock(lockPath: string, token: string): Promise<void> {
  const current = await readLockPayload(lockPath);
  if (current?.token === token) {
    await unlink(lockPath).catch(() => undefined);
  }
}

async function readLockPayload(lockPath: string): Promise<LockPayload | undefined> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid)
      && typeof parsed.token === "string" && parsed.token.length > 0
      && typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)) {
      return { pid: parsed.pid, token: parsed.token, updatedAt: parsed.updatedAt };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function lockError(namespace: LockNamespace, message: string, cause?: unknown): RelayError {
  if (namespace === "build") {
    return new RelayError({ code: "INTERNAL_ERROR", message: `Runtime build lock error: ${message}`, status: 500, cause });
  }
  return new RelayError({ code: "UPSTREAM_UNAVAILABLE", message: `Credential refresh lock error: ${message}`, status: 503, retryable: true, cause });
}
