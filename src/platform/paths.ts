import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const APP_DIR_NAME = "BitpirateRelay";
export const LAUNCH_AGENT_LABEL = "dev.bitpirate.relay";
export const WINDOWS_AUTOSTART_NAME = "BitpirateRelay";
export const KEYCHAIN_SERVICE_PREFIX = "dev.bitpirate.relay";

export interface AppPaths {
  dataDir: string;
  configPath: string;
  credentialsDir: string;
  logsDir: string;
  logPath: string;
  serviceLogPath: string;
  ledgerPath: string;
  runtimeDir: string;
  locksDir: string;
  stableStatePath: string;
  liveStatePath: string;
  updateCheckPath: string;
  vbsPath: string;
  launchAgentPath: string;
  serviceOutLogPath: string;
  serviceErrLogPath: string;
  opencodeConfigDir: string;
  piModelsPath: string;
}

export function resolveAppPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): AppPaths {
  const customHome = env.BPR_HOME?.trim();
  const dataDir = customHome
    ? customHome
    : platform === "win32"
      ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), APP_DIR_NAME)
      : platform === "darwin"
        ? join(home, "Library", "Application Support", APP_DIR_NAME)
        : join(env.XDG_STATE_HOME || join(home, ".local", "state"), APP_DIR_NAME);

  const logsDir = join(dataDir, "logs");
  const runtimeDir = join(dataDir, "runtime");
  return {
    dataDir,
    configPath: join(dataDir, "config.json"),
    credentialsDir: join(dataDir, "credentials"),
    logsDir,
    logPath: env.BPR_LOG_PATH?.trim() || join(logsDir, "relay.log"),
    serviceLogPath: join(logsDir, "service.log"),
    ledgerPath: env.BPR_USAGE_PATH?.trim() || join(dataDir, "usage.jsonl"),
    runtimeDir,
    locksDir: join(runtimeDir, "locks"),
    stableStatePath: join(runtimeDir, "service-key.json"),
    liveStatePath: join(runtimeDir, "service-state.json"),
    updateCheckPath: join(runtimeDir, "update-check.json"),
    vbsPath: join(runtimeDir, "start-relay.vbs"),
    launchAgentPath: join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`),
    serviceOutLogPath: join(runtimeDir, "service.out.log"),
    serviceErrLogPath: join(runtimeDir, "service.err.log"),
    opencodeConfigDir: join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode"),
    piModelsPath: join(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"), "models.json"),
  };
}

export async function ensureSecureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dir, 0o700).catch(() => undefined);
  }
}

export async function writeSecureFile(filePath: string, content: string): Promise<void> {
  await ensureSecureDir(dirname(filePath));
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(temp, 0o600).catch(() => undefined);
    }
    await rename(temp, filePath);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
