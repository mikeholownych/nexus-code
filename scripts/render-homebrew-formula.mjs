#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TEMPLATE_PATH = path.resolve(__dirname, "../packaging/homebrew/nexus-code.rb.tmpl");

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function normalizeVersion(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Missing required --version argument");
  }
  const stripped = raw.trim().replace(/^v/, "");
  if (!SEMVER_RE.test(stripped)) {
    throw new Error(`Invalid version '${raw}': expected SemVer like 1.3.2 or v1.3.2`);
  }
  return stripped;
}

export function validateSha256(label, raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`Missing SHA-256 digest for ${label}`);
  }
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_RE.test(normalized)) {
    throw new Error(`Invalid SHA-256 digest for ${label}: expected 64 lowercase hex characters`);
  }
  return normalized;
}

export function parseSha256File(filePath, expectedFilename) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`SHA-256 file not found: ${filePath}`);
  }
  const lines = fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error(`SHA-256 file is empty: ${filePath}`);
  }

  if (expectedFilename) {
    for (const line of lines) {
      const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
      if (match && match[2].trim() === expectedFilename) {
        return match[1].toLowerCase();
      }
    }
  }

  const single = /^([0-9a-fA-F]{64})(?:\s+\*?.+)?$/.exec(lines[0]);
  if (!single) {
    throw new Error(`Could not parse SHA-256 digest from ${filePath}`);
  }
  return single[1].toLowerCase();
}

export function renderHomebrewFormula({
  version,
  macosArm64Sha256,
  linuxX8664Sha256,
  linuxArm64Sha256,
  templatePath = DEFAULT_TEMPLATE_PATH,
}) {
  const normalizedVersion = normalizeVersion(version);
  const macosSha = validateSha256("macos-arm64", macosArm64Sha256);
  const linuxX64Sha = validateSha256("linux-x86_64", linuxX8664Sha256);
  const linuxArmSha = validateSha256("linux-arm64", linuxArm64Sha256);

  const template = fs.readFileSync(templatePath, "utf8");
  const rendered = template
    .replaceAll("{{VERSION}}", normalizedVersion)
    .replaceAll("{{MACOS_ARM64_SHA256}}", macosSha)
    .replaceAll("{{LINUX_X86_64_SHA256}}", linuxX64Sha)
    .replaceAll("{{LINUX_ARM64_SHA256}}", linuxArmSha);

  const leftover = /\{\{[A-Z0-9_]+\}\}/.exec(rendered);
  if (leftover) {
    throw new Error(`Unreplaced template placeholder remaining: ${leftover[0]}`);
  }

  return rendered;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    const eqIndex = arg.indexOf("=");
    let key;
    let value;
    if (arg.startsWith("--") && eqIndex !== -1) {
      key = arg.slice(2, eqIndex);
      value = arg.slice(eqIndex + 1);
    } else if (arg.startsWith("--")) {
      key = arg.slice(2);
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Option --${key} requires a value`);
      }
      i += 1;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    opts[key] = value;
  }
  return opts;
}

function usage() {
  return [
    "Usage: render-homebrew-formula.mjs [options]",
    "",
    "Required:",
    "  --version <semver|vSemver>",
    "  --macos-arm64-sha256 <hex>   or --macos-arm64-sha256-file <path>",
    "  --linux-x86_64-sha256 <hex>  or --linux-x86_64-sha256-file <path>",
    "  --linux-arm64-sha256 <hex>   or --linux-arm64-sha256-file <path>",
    "",
    "Optional:",
    "  --template <path>            Template path (default: packaging/homebrew/nexus-code.rb.tmpl)",
    "  --output <path>              Write rendered formula to file instead of stdout",
  ].join("\n");
}

function resolveDigest(opts, key, expectedFilename) {
  const direct = opts[key];
  const fileOpt = opts[`${key}-file`];
  if (direct && fileOpt) {
    throw new Error(`Specify either --${key} or --${key}-file, not both`);
  }
  if (fileOpt) {
    return parseSha256File(path.resolve(fileOpt), expectedFilename);
  }
  return direct;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(usage());
      process.exit(0);
    }

    const version = normalizeVersion(opts.version);
    const rendered = renderHomebrewFormula({
      version,
      macosArm64Sha256: resolveDigest(opts, "macos-arm64-sha256", `nexus-code-v${version}-macos-arm64.tar.gz`),
      linuxX8664Sha256: resolveDigest(opts, "linux-x86_64-sha256", `nexus-linux-x86_64-v${version}.tar.gz`),
      linuxArm64Sha256: resolveDigest(opts, "linux-arm64-sha256", `nexus-code-v${version}-linux-arm64.tar.gz`),
      templatePath: opts.template ? path.resolve(opts.template) : DEFAULT_TEMPLATE_PATH,
    });

    if (opts.output) {
      const outputPath = path.resolve(opts.output);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, rendered, "utf8");
    } else {
      process.stdout.write(rendered);
    }
  } catch (err) {
    console.error(`render-homebrew-formula: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
