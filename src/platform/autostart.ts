import { execFile } from "node:child_process";
import { access, readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { LAUNCH_AGENT_LABEL, resolveAppPaths, WINDOWS_AUTOSTART_NAME, writeSecureFile } from "./paths.js";
import { snapshotProxyEnv } from "./proxy.js";

const exec = promisify(execFile);

export interface LaunchAgentOptions {
  label?: string;
  nodeExe: string;
  scriptPath: string;
  outLogPath: string;
  errLogPath: string;
  env?: NodeJS.ProcessEnv;
}

export function buildWindowsVbsLauncher(nodeExecutable: string, serviceScriptPath: string): string {
  const escapeVbs = (value: string) => value.replaceAll("\"", "\"\"");
  return [
    "Set shell = CreateObject(\"WScript.Shell\")",
    `shell.Run """${escapeVbs(nodeExecutable)}"" --use-env-proxy ""${escapeVbs(serviceScriptPath)}"" start", 0, False`,
    "",
  ].join("\r\n");
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function buildMacOSLaunchAgentPlist(options: LaunchAgentOptions): string {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const proxyEnv = snapshotProxyEnv(options.env ?? process.env);
  const envEntries = Object.entries(proxyEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`);

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXml(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    `    <string>${escapeXml(options.nodeExe)}</string>`,
    `    <string>--use-env-proxy</string>`,
    `    <string>${escapeXml(options.scriptPath)}</string>`,
    `    <string>--serve</string>`,
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ProcessType</key>`,
    `  <string>Background</string>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXml(options.outLogPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXml(options.errLogPath)}</string>`,
    ...(envEntries.length > 0
      ? [
        `  <key>EnvironmentVariables</key>`,
        `  <dict>`,
        ...envEntries,
        `  </dict>`,
      ]
      : []),
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");
}

function guiDomain(): string {
  return `gui/${process.getuid?.() ?? 501}`;
}

export async function isLaunchAgentLoaded(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await exec("launchctl", ["print", `${guiDomain()}/${LAUNCH_AGENT_LABEL}`], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function hasLaunchAgentPlist(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  return access(resolveAppPaths().launchAgentPath).then(() => true).catch(() => false);
}

export async function startMacOSLaunchAgent(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const paths = resolveAppPaths();
  if (!(await hasLaunchAgentPlist())) return false;
  if (await isLaunchAgentLoaded()) {
    await exec("launchctl", ["kickstart", "-k", `${guiDomain()}/${LAUNCH_AGENT_LABEL}`], { timeout: 15_000 }).catch(() => undefined);
  } else {
    await exec("launchctl", ["bootstrap", guiDomain(), paths.launchAgentPath], { timeout: 15_000 });
  }
  return true;
}

export async function stopMacOSLaunchAgent(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  if (!(await isLaunchAgentLoaded())) return false;
  await exec("launchctl", ["bootout", `${guiDomain()}/${LAUNCH_AGENT_LABEL}`], { timeout: 15_000 }).catch(() => undefined);
  return true;
}

export async function installAutostart(
  serviceScriptPath: string,
  options: { stopDetached?: () => Promise<void> } = {},
): Promise<string> {
  const paths = resolveAppPaths();
  if (process.platform === "win32") {
    await writeSecureFile(paths.vbsPath, buildWindowsVbsLauncher(process.execPath, serviceScriptPath));
    try {
      await exec("schtasks.exe", [
        "/Create", "/TN", WINDOWS_AUTOSTART_NAME, "/SC", "ONLOGON",
        "/TR", `wscript.exe //B //Nologo "${paths.vbsPath}"`, "/RL", "LIMITED", "/F",
      ], { windowsHide: true, timeout: 15_000 });
      return `Registered windowless login task ${WINDOWS_AUTOSTART_NAME} (launcher: ${paths.vbsPath})`;
    } catch {
      await exec("reg.exe", [
        "add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
        "/v", WINDOWS_AUTOSTART_NAME, "/t", "REG_SZ", "/d", `wscript.exe //B //Nologo "${paths.vbsPath}"`, "/f",
      ], { windowsHide: true, timeout: 15_000 });
      return `schtasks registration failed; registered HKCU Run key ${WINDOWS_AUTOSTART_NAME} instead`;
    }
  }
  if (process.platform === "darwin") {
    const plist = buildMacOSLaunchAgentPlist({
      nodeExe: process.execPath,
      scriptPath: serviceScriptPath,
      outLogPath: paths.serviceOutLogPath,
      errLogPath: paths.serviceErrLogPath,
      env: process.env,
    });
    await writeSecureFile(paths.launchAgentPath, plist);
    const loaded = await isLaunchAgentLoaded();
    if (!loaded && options.stopDetached) await options.stopDetached();
    await exec("launchctl", ["bootout", `${guiDomain()}/${LAUNCH_AGENT_LABEL}`], { timeout: 15_000 }).catch(() => undefined);
    await exec("launchctl", ["bootstrap", guiDomain(), paths.launchAgentPath], { timeout: 15_000 });
    return `Registered macOS LaunchAgent ${LAUNCH_AGENT_LABEL} (${paths.launchAgentPath})`;
  }
  throw new Error(`Autostart is not supported on platform "${process.platform}".`);
}

export async function uninstallAutostart(): Promise<string[]> {
  const paths = resolveAppPaths();
  const done: string[] = [];
  if (process.platform === "win32") {
    try {
      await exec("schtasks.exe", ["/Delete", "/TN", WINDOWS_AUTOSTART_NAME, "/F"], { windowsHide: true, timeout: 15_000 });
      done.push(`Deleted scheduled task ${WINDOWS_AUTOSTART_NAME}`);
    } catch { /* Not installed. */ }
    try {
      await exec("reg.exe", ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", WINDOWS_AUTOSTART_NAME, "/f"], { windowsHide: true, timeout: 15_000 });
      done.push(`Deleted HKCU Run key ${WINDOWS_AUTOSTART_NAME}`);
    } catch { /* Not installed. */ }
    await rm(paths.vbsPath, { force: true }).catch(() => undefined);
  } else if (process.platform === "darwin") {
    if (await stopMacOSLaunchAgent()) {
      done.push(`Unloaded LaunchAgent ${LAUNCH_AGENT_LABEL}`);
    }
    try {
      await access(paths.launchAgentPath);
      await rm(paths.launchAgentPath, { force: true });
      done.push(`Removed ${paths.launchAgentPath}`);
    } catch { /* Not installed. */ }
  }
  if (!done.length) done.push("No autostart entry found");
  return done;
}

export async function inspectAutostart(): Promise<{ summary: string; installed: boolean }> {
  const paths = resolveAppPaths();
  if (process.platform === "win32") {
    const vbsExists = await readFile(paths.vbsPath, "utf8").then(() => true).catch(() => false);
    let taskPresent = false;
    try {
      await exec("schtasks.exe", ["/Query", "/TN", WINDOWS_AUTOSTART_NAME], { windowsHide: true, timeout: 5_000 });
      taskPresent = true;
    } catch { /* Not installed. */ }
    return {
      installed: taskPresent,
      summary: `scheduled task=${taskPresent ? "registered" : "not registered"}, launcher script=${vbsExists ? "present" : "missing"}`,
    };
  }
  if (process.platform === "darwin") {
    const plistExists = await hasLaunchAgentPlist();
    const loaded = await isLaunchAgentLoaded();
    return {
      installed: plistExists && loaded,
      summary: `LaunchAgent=${plistExists ? "present" : "missing"}, loaded=${loaded ? "yes" : "no"} (${paths.launchAgentPath})`,
    };
  }
  return { installed: false, summary: `unsupported on ${process.platform}` };
}
