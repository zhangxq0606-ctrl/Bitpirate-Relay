import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error("Browser URL must be HTTP or HTTPS");
  if (platform === "win32") {
    await execFileAsync("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
    return;
  }
  if (platform === "darwin") {
    await execFileAsync("/usr/bin/open", [url]);
    return;
  }
  await execFileAsync("xdg-open", [url]);
}
