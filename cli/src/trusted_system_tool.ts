import * as fs from "node:fs";
import * as path from "node:path";

/** Resolve a root-owned system executable without consulting caller-controlled PATH. */
export function trustedSystemTool(name: string): string | undefined {
  if (process.platform === "win32") {
    const windowsTools: Record<string, string> = {
      bash: "C:\\Program Files\\Git\\bin\\bash.exe",
      docker: "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe",
      taskkill: "C:\\Windows\\System32\\taskkill.exe",
    };
    const candidate = windowsTools[name];
    if (!candidate) return undefined;
    try {
      return fs.statSync(candidate).isFile() ? fs.realpathSync(candidate) : undefined;
    } catch {
      return undefined;
    }
  }
  const directories = process.platform === "darwin"
    ? ["/Applications/Docker.app/Contents/Resources/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  for (const directory of directories) {
    const candidate = path.join(directory, name);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {
      // Try the next standard system directory.
    }
  }
  return undefined;
}
