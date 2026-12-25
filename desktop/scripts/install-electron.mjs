// Use the platform archive tools after checking Electron's pinned checksum.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
const require = createRequire(import.meta.url);
const electron = path.dirname(require.resolve("electron/package.json"));
const pkg = JSON.parse(await fs.readFile(path.join(electron, "package.json"), "utf8"));
const checksums = JSON.parse(await fs.readFile(path.join(electron, "checksums.json"), "utf8"));
const platform = process.platform, arch = process.arch;
const executable = { linux: "electron", darwin: "Electron.app/Contents/MacOS/Electron", win32: "electron.exe" }[platform];
if (!executable) throw new Error("Unsupported Electron platform");
const dest = path.join(electron, "dist");
try {
  await fs.access(path.join(dest, executable));
  // Electron's launcher reads path.txt even when the executable is already present.
  await fs.writeFile(path.join(electron, "path.txt"), executable);
  console.log("Electron already installed");
  process.exit(0);
} catch { /* download */ }
const get = await import(pathToFileURL(require.resolve("@electron/get", { paths: [electron] })).href);
const archive = await get.downloadArtifact({ version: pkg.version, artifactName: "electron", platform, arch, checksums });
const hash = createHash("sha256");
for await (const chunk of createReadStream(archive)) hash.update(chunk);
const name = `electron-v${pkg.version}-${platform}-${arch}.zip`;
if (!checksums[name] || hash.digest("hex") !== checksums[name]) throw new Error("Electron archive checksum mismatch");
const tmp = await fs.mkdtemp(path.join(electron, ".extract-"));
try {
  if (platform === "linux") execFileSync("unzip", ["-q", archive, "-d", tmp]);
  else if (platform === "darwin") execFileSync("ditto", ["-x", "-k", archive, tmp]);
  else {
    // GNU tar interprets a drive-qualified D:\\ path as a remote host:path.
    // Validate every member before using the Windows ZIP implementation so a
    // checksum-valid archive still cannot write outside the temporary root.
    const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;
    const archiveLiteral = quotePowerShell(path.resolve(archive));
    const destinationLiteral = quotePowerShell(path.resolve(tmp));
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `$archive = ${archiveLiteral}`,
      `$destination = [IO.Path]::GetFullPath(${destinationLiteral})`,
      "$root = $destination.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar",
      "$zip = [IO.Compression.ZipFile]::OpenRead($archive)",
      "try {",
      "  foreach ($entry in $zip.Entries) {",
      "    $name = $entry.FullName.Replace('/', [IO.Path]::DirectorySeparatorChar)",
      "    if ([IO.Path]::IsPathRooted($name) -or $name -match '^[A-Za-z]:' -or $name.Split([IO.Path]::DirectorySeparatorChar) -contains '..') { throw 'Unsafe ZIP member path' }",
      "    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($destination, $name))",
      "    if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and $target -ne $destination) { throw 'ZIP member escapes extraction directory' }",
      "  }",
      "} finally { $zip.Dispose() }",
      "[IO.Compression.ZipFile]::ExtractToDirectory($archive, $destination)",
    ].join("; ");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { stdio: "inherit" });
  }
  await fs.access(path.join(tmp, executable));
  try { await fs.rmdir(dest); } catch (e) { if (e.code !== "ENOENT") throw new Error("Remove incomplete Electron installation with npm ci"); }
  await fs.rename(tmp, dest);
  await fs.writeFile(path.join(electron, "path.txt"), executable);
} finally { await fs.rm(tmp, { recursive: true, force: true }); }
