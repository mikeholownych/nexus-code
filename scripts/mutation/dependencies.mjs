import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function dependencyTreeDigest(directory) {
  const root = fs.realpathSync(directory);
  const hash = createHash("sha256");
  function visit(relative) {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      const resolved = fs.realpathSync(file);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error("Escaping dependency link");
      hash.update(JSON.stringify(["link", relative, fs.readlinkSync(file)]) + "\n");
    } else if (stat.isDirectory()) {
      hash.update(JSON.stringify(["directory", relative]) + "\n");
      for (const name of fs.readdirSync(file).sort()) visit(path.join(relative, name));
    } else if (stat.isFile()) {
      const content = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      hash.update(JSON.stringify(["file", relative, stat.mode & 0o111, content]) + "\n");
    } else throw new Error("Unsupported dependency entry");
  }
  visit("");
  return hash.digest("hex");
}
