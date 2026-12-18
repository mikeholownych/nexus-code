// The root package.json version is the single source of truth (REQ-REL-103). This writes it into cli/package.json,
// cli/package-lock.json, core/Cargo.toml and core/Cargo.lock; `--check` only reports drift and exits 1 when any file
// disagrees (run in CI and the release workflow). `--tag vX.Y.Z` additionally requires the tag to match.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let check = false;
let tag;
for (let i = 0; i < args.length; i++) {
  const flag = args[i];
  if (flag === "--check") {
    check = true;
  } else if (flag === "--tag") {
    if (tag !== undefined || !args[i + 1]?.trim() || args[i + 1].startsWith("-")) {
      throw new Error("--tag requires exactly one nonempty release tag");
    }
    tag = args[++i];
  } else {
    throw new Error("unexpected version synchronization argument: " + flag);
  }
}

// This script runs before npm ci. Match the component compatibility parser's
// numeric range and identifiers without depending on the compiled CLI.
function validComponentVersion(value) {
  if (typeof value !== "string") return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match || !match.slice(1, 4).every(n => Number.isSafeInteger(Number(n)))) return false;
  const identifiers = match[4]?.split(".") ?? [];
  return identifiers.every(id => !/^\d+$/.test(id) || (!/^0\d/.test(id) && Number.isSafeInteger(Number(id))));
}

const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
if (!validComponentVersion(version)) throw new Error("package.json version is not supported SemVer");
if (tag !== undefined && version.includes("+")) throw new Error("release tags exclude build metadata");

const drift = new Map();
const update = (rel, transform) => {
  const file = path.join(root, rel);
  const before = fs.readFileSync(file, "utf8");
  const after = transform(before);
  if (after === before) return;
  drift.set(rel, after);
};

const jsonVersion = (text, paths) => {
  const data = JSON.parse(text);
  for (const p of paths) {
    let node = data;
    for (const key of p.slice(0, -1)) node = node?.[key];
    const key = p.at(-1);
    if (!node || Array.isArray(node) || typeof node !== "object" || !Object.hasOwn(node, key) ||
        typeof node[key] !== "string" || !node[key].trim()) {
      throw new Error("missing or invalid version at " + JSON.stringify(p));
    }
    node[key] = version;
  }
  return JSON.stringify(data, null, 2) + "\n";
};

update("cli/package.json", (t) => jsonVersion(t, [["version"]]));
update("cli/package-lock.json", (t) => jsonVersion(t, [["version"], ["packages", "", "version"]]));
// This also runs in a detached RC checkout before npm ci. Support the
// repository's single-line Cargo fields and refuse ambiguous layouts.
function cargoVersion(text, lock) {
  const lines = text.split("\n");
  const packages = [];
  let current;
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (/"""|'''/.test(line)) throw new Error("unsupported multiline Cargo string");
    if (/^\s*\[/.test(line)) {
      current = undefined;
      const header = line.split("#", 1)[0].replace(/\s+/g, "");
      if (header === (lock ? "[[package]]" : "[package]")) {
        current = {};
        packages.push(current);
      } else if (lock || !/^\[\[?[\w.-]+(?:'[^']+'[\w.-]*)?\]\]?$/.test(header)) {
        throw new Error("unsupported Cargo table");
      }
      continue;
    }
    if (!current) continue;
    const field = /^\s*(name|version)\s*=\s*(["'])([^"']+)\2\s*(?:#.*)?$/.exec(line);
    if (!field) {
      if (/^\s*["']?(?:name|version)["']?\s*[.=]/.test(line)) throw new Error("unsupported Cargo package field");
      continue;
    }
    const [, key, quote, value] = field;
    if (Object.hasOwn(current, key)) throw new Error("duplicate Cargo package field");
    current[key] = { index, quote, value };
  }
  const matches = packages.filter(pkg => pkg.name?.value === "harness-core");
  if ((!lock && packages.length !== 1) || matches.length !== 1 || !matches[0].version) {
    throw new Error("expected exactly one harness-core package with a version");
  }
  const { index, quote, value } = matches[0].version;
  lines[index] = lines[index].replace(quote + value + quote, quote + version + quote);
  return lines.join("\n");
}

update("core/Cargo.toml", (text) => cargoVersion(text, false));
update("core/Cargo.lock", (text) => cargoVersion(text, true));

if (tag !== undefined && tag !== `v${version}`) {
  console.error(`tag ${tag} does not match package.json version ${version}`);
  process.exit(1);
}
if (drift.size) {
  if (!check) for (const [rel, text] of drift) fs.writeFileSync(path.join(root, rel), text);
  console.error(`${check ? "version drift" : "updated to " + version}: ${[...drift.keys()].join(", ")}`);
  if (check) process.exit(1);
} else {
  console.log(`all components at ${version}`);
}
