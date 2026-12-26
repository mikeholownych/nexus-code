#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const requireDigest = args.includes("--require-digest");
const fileArg = args.find((arg) => arg !== "--require-digest");
const filePath = fileArg ? path.resolve(fileArg) : path.resolve(__dirname, "../dist/compatibility.json");

if (!fs.existsSync(filePath)) {
  console.error(`Error: compatibility file not found: ${filePath}`);
  process.exit(1);
}

const semver = (v) => typeof v === "string" && !/^[vV]/.test(v) &&
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(v) &&
  v.split("+")[0].split("-").slice(1).join("-").split(".").every(p => !/^0\d+$/.test(p) && (!/^\d+$/.test(p) || Number.isSafeInteger(Number(p)))) &&
  v.split(/[.+-]/).slice(0, 3).every(p => Number.isSafeInteger(Number(p)));

try {
  const content = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (content.product !== "nexus-code") {
    throw new Error(`Invalid product: ${content.product}`);
  }
  if (!content.version || typeof content.version !== "string") {
    throw new Error("Missing or invalid version");
  }
  if (!semver(content.version)) throw new Error("Version is not valid SemVer");
  if (content.schemaVersion !== 1) {
    throw new Error("Unsupported schemaVersion; expected 1");
  }
  if (typeof content.revision !== "string" || !/^[a-f0-9]{7,64}$/i.test(content.revision)) {
    throw new Error("Missing or invalid source revision");
  }
  if (typeof content.builtAt !== "string" || Number.isNaN(Date.parse(content.builtAt))) {
    throw new Error("Missing or invalid build timestamp");
  }
  if (content.minimumUpdaterVersion !== undefined && !semver(content.minimumUpdaterVersion)) {
    throw new Error("minimumUpdaterVersion is not valid SemVer");
  }
  if (!content.components || ["cli", "core", "tui", "harness"].some(name => !semver(content.components[name]))) {
    throw new Error("Missing or invalid component SemVer");
  }
  for (const name of ["cli", "core", "tui", "harness"]) {
    if (content.components[name] !== content.version) {
      throw new Error(`Component '${name}' version must match release version '${content.version}'`);
    }
  }
  if (!content.compatibility || typeof content.compatibility.stateSchemaVersion !== "number") {
    throw new Error("Missing compatibility.stateSchemaVersion");
  }
  for (const [versionKey, minimumKey] of [["stateSchemaVersion", "minSupportedStateVersion"], ["configSchemaVersion", "minSupportedConfigVersion"]]) {
    const version = content.compatibility[versionKey];
    const minimum = content.compatibility[minimumKey];
    if (!Number.isSafeInteger(version) || version < 0 || !Number.isSafeInteger(minimum) || minimum < 0 || minimum > version) {
      throw new Error(`Invalid compatibility.${versionKey}/${minimumKey}`);
    }
  }
  if (!content.platforms || typeof content.platforms !== "object" || Object.keys(content.platforms).length === 0) {
    throw new Error("Missing platforms section");
  }
  for (const [key, asset] of Object.entries(content.platforms)) {
    if (!asset || typeof asset.archive !== "string" || typeof asset.os !== "string" || typeof asset.arch !== "string") {
      throw new Error(`Invalid platforms.${key} asset`);
    }
    const platforms = { "linux-x86_64": ["linux", "x86_64"], "linux-arm64": ["linux", "arm64"], "macos-arm64": ["darwin", "arm64"] };
    const expected = Object.hasOwn(platforms, key) ? platforms[key] : undefined;
    if (!expected || asset.os !== expected[0] || asset.arch !== expected[1] ||
        ![ `nexus-${asset.os}-${asset.arch}-v${content.version}.tar.gz`, `nexus-code-v${content.version}-${key}.tar.gz` ].includes(asset.archive)) {
      throw new Error(`Invalid platforms.${key} identity or archive`);
    }
    if (asset.libc !== undefined && (typeof asset.libc !== "string" || !asset.libc.trim())) throw new Error(`Invalid platforms.${key}.libc`);
    if (asset.sha256 !== undefined && (typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(asset.sha256))) {
      throw new Error(`Invalid platforms.${key}.sha256`);
    }
    if (requireDigest && !asset.sha256) throw new Error(`Missing platforms.${key}.sha256`);
  }
  console.log(`✔ Compatibility metadata at ${filePath} is valid (version ${content.version}, schema ${content.schemaVersion}).`);
  process.exit(0);
} catch (err) {
  console.error(`✖ Compatibility metadata validation failed: ${err.message}`);
  process.exit(1);
}
