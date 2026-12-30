import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import * as nodePath from "node:path";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import * as nodeUrl from "node:url";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const CACHE_VERSION = 1;
const LOCK_TIMEOUT_MS = 120_000;
const STALE_LOCK_MS = 15_000;

type Compiler = (root: string, signal: AbortSignal) => Promise<string[]>;
interface Inputs { hash: string; required: string[] }
interface BuildCache { version: number; inputHash: string; outputs: Record<string, string> }
interface LockPayload { pid: number; token: string; updatedAt: number }

/**
 * Self-contained bootstrap runnable directly under Node 24+ (zero relative imports)
 * so a fresh checkout can build `dist/` even before any compiled files exist.
 */
export async function ensureRuntimeBuild(directory: string, compile: Compiler = compileRuntime): Promise<{ rebuilt: boolean }> {
  const root = await realpath(resolve(directory));
  const cachePath = join(root, "dist", ".bpr-build.json");
  if (await fresh(root, cachePath, await inputs(root))) return { rebuilt: false };
  return withBuildLock(root, async signal => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await inputs(root);
      if (await fresh(root, cachePath, before)) return { rebuilt: false };
      const emitted = await compile(root, signal);
      signal.throwIfAborted();
      const outputs: Record<string, string> = {};
      for (const file of emitted) {
        const path = resolve(root, file);
        if (!path.startsWith(join(root, "dist") + sep)) throw new Error("Runtime compiler emitted output outside dist");
        outputs[relative(root, path).replaceAll("\\", "/")] = await digestFile(path);
      }
      if (before.required.some(file => !outputs[file])) {
        throw new Error("Runtime compiler did not produce all required JavaScript files");
      }
      if ((await inputs(root)).hash !== before.hash) continue;
      const temporary = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: CACHE_VERSION, inputHash: before.hash, outputs } satisfies BuildCache), "utf8");
        signal.throwIfAborted();
        await rename(temporary, cachePath);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return { rebuilt: true };
    }
    throw new Error("Build inputs kept changing; retry bpr after edits finish");
  });
}

async function inputs(root: string): Promise<Inputs> {
  const source = await sourceFiles(join(root, "src"));
  const configs = (await readdir(root)).filter(file => /^tsconfig.*\.jsonc?$/.test(file));
  const files = [...source, ...configs.map(file => join(root, file)), ...["package.json", "package-lock.json"].map(file => join(root, file))].sort();
  const hash = createHash("sha256").update(`${CACHE_VERSION}:${process.version}:${process.platform}:${process.arch}`);
  for (const file of files) hash.update(relative(root, file)).update("\0").update(await digestFile(file).catch(() => "missing"));
  for (const file of ["node_modules/.package-lock.json", "node_modules/typescript/package.json", "node_modules/typescript/lib/getExePath.js", "node_modules/@types/node/package.json"]) {
    hash.update(file).update("\0").update(await digestFile(join(root, file)).catch(() => "missing"));
  }
  const native = join(root, "node_modules", "@typescript", `typescript-${process.platform}-${process.arch}`, "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
  const nativeInfo = await stat(native, { bigint: true }).catch(() => undefined);
  hash.update(nativeInfo ? `${nativeInfo.size}:${nativeInfo.mtimeNs}` : "missing native compiler");
  return {
    hash: hash.digest("hex"),
    required: source.filter(file => file.endsWith(".ts") && !file.endsWith(".d.ts")).map(file => `dist/${relative(root, file).replaceAll("\\", "/").slice(0, -3)}.js`),
  };
}

async function sourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function digestFile(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function fresh(root: string, cachePath: string, current: Inputs): Promise<boolean> {
  try {
    const cache = JSON.parse(await readFile(cachePath, "utf8")) as BuildCache;
    if (cache.version !== CACHE_VERSION || cache.inputHash !== current.hash || !cache.outputs || typeof cache.outputs !== "object") return false;
    if (current.required.some(file => !cache.outputs[file])) return false;
    for (const [file, digest] of Object.entries(cache.outputs)) {
      const path = resolve(root, file);
      if (isAbsolute(file) || !path.startsWith(join(root, "dist") + sep) || typeof digest !== "string") return false;
      if (await digestFile(path) !== digest) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function compileRuntime(root: string, signal: AbortSignal): Promise<string[]> {
  const resolver = await import(pathToFileURL(join(root, "node_modules/typescript/lib/getExePath.js")).href) as {
    default: (modules: { fs: typeof nodeFs; module: typeof nodeModule; path: typeof nodePath; url: typeof nodeUrl }) => string;
  };
  const exePath = resolver.default({ fs: nodeFs, module: nodeModule, path: nodePath, url: nodeUrl });
  const { stdout } = await execute(exePath, ["-p", join(root, "tsconfig.runtime.json"), "--listEmittedFiles"], {
    cwd: root,
    signal,
    windowsHide: true,
    timeout: 90_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.split(/\r?\n/).filter(line => line.startsWith("TSFILE: ")).map(line => line.slice(8));
}

const WINDOWS_LOCK_SCRIPT = `
$ErrorActionPreference = 'Stop'
$mutex = New-Object System.Threading.Mutex($false, $env:BPR_BUILD_MUTEX)
$held = $false
try {
  try { $held = $mutex.WaitOne(120000) }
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

function resolveWindowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BPR_POWERSHELL_EXE?.trim();
  if (override) return override;
  const pathEntries = (env.PATH ?? env.Path ?? "").split(nodePath.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const candidate = join(entry, "pwsh.exe");
    if (nodeFs.existsSync(candidate)) return candidate;
  }
  const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
  const ps51 = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return nodeFs.existsSync(ps51) ? ps51 : "powershell.exe";
}

function withBuildLock<T>(root: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (process.platform === "win32") return withWindowsBuildLock(root, operation);
  return withPosixBuildLock(root, operation);
}

function withWindowsBuildLock<T>(root: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const identity = createHash("sha256").update(root.toLowerCase()).digest("hex");
  return new Promise((resolveResult, reject) => {
    const child = spawn(
      resolveWindowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_LOCK_SCRIPT, "utf16le").toString("base64")],
      {
        env: { ...process.env, BPR_BUILD_MUTEX: `Local\\BitpirateRelay.Build.${identity}` },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    let acquired = false;
    let completed = false;
    let output = "";
    const controller = new AbortController();
    const timer = setTimeout(() => { child.kill(); reject(new Error("Runtime build lock timed out; retry bpr")); }, 125_000);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (acquired || !output.includes("LOCKED")) return;
      acquired = true;
      clearTimeout(timer);
      void (async () => {
        try { resolveResult(await operation(controller.signal)); }
        catch (error) { reject(error); }
        finally { completed = true; child.stdin.end(); }
      })();
    });
    child.once("error", () => { clearTimeout(timer); reject(new Error("PowerShell is required to coordinate runtime builds on Windows")); });
    child.once("close", () => {
      clearTimeout(timer);
      if (!acquired) reject(new Error("Unable to acquire the runtime build lock"));
      else if (!completed) {
        const error = new Error("Runtime build lock was lost");
        controller.abort(error);
        reject(error);
      }
    });
  });
}

async function withPosixBuildLock<T>(root: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const dataBase = process.env.BPR_HOME?.trim()
    || (process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "BitpirateRelay")
      : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "BitpirateRelay"));
  const locksDir = join(dataBase, "runtime", "locks");
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const digest = createHash("sha256").update(root).digest("hex").slice(0, 32);
  const lockPath = join(locksDir, `build-${digest}.lock`);
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, updatedAt: Date.now() } satisfies LockPayload), "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const payload = await readLockPayload(lockPath);
      if (payload && (!isAlive(payload.pid) || Date.now() - payload.updatedAt > STALE_LOCK_MS)) {
        const again = await readLockPayload(lockPath);
        if (again?.token === payload.token) await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw new Error("Runtime build lock timed out; retry bpr");
      await new Promise(resolveWait => setTimeout(resolveWait, 50 + Math.floor(Math.random() * 100)));
    }
  }

  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    void (async () => {
      const current = await readLockPayload(lockPath);
      if (current?.token !== token) {
        if (!controller.signal.aborted) controller.abort(new Error("Runtime build lock was lost"));
        return;
      }
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, token, updatedAt: Date.now() } satisfies LockPayload), { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
    })();
  }, 2_000);
  heartbeat.unref?.();

  try {
    return await operation(controller.signal);
  } finally {
    clearInterval(heartbeat);
    const current = await readLockPayload(lockPath);
    if (current?.token === token) await unlink(lockPath).catch(() => undefined);
  }
}

async function readLockPayload(lockPath: string): Promise<LockPayload | undefined> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, "utf8")) as Partial<LockPayload>;
    if (typeof parsed.pid === "number" && typeof parsed.token === "string" && typeof parsed.updatedAt === "number") {
      return { pid: parsed.pid, token: parsed.token, updatedAt: parsed.updatedAt };
    }
  } catch { /* Missing or unreadable lock file. */ }
  return undefined;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const root = process.argv[2] ?? process.cwd();
    await ensureRuntimeBuild(root);
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    console.error(`bpr build failed: ${failure.message}`);
    if (failure.stdout) console.error(failure.stdout.trim());
    if (failure.stderr) console.error(failure.stderr.trim());
    process.exitCode = 1;
  }
}
