import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Resolves PowerShell on Windows: prefers PowerShell 7 (`pwsh.exe`) when on PATH,
 * and falls back transparently to built-in Windows PowerShell 5.1 (`powershell.exe`).
 */
export function resolveWindowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BPR_POWERSHELL_EXE?.trim();
  if (override) return override;

  const pathEntries = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const candidate = join(entry, "pwsh.exe");
    if (existsSync(candidate)) return candidate;
  }

  const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
  const ps51 = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (existsSync(ps51)) return ps51;

  return "powershell.exe";
}
