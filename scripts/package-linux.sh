#!/usr/bin/env bash
set -euo pipefail

# An externally selected package tool may target a separate immutable RC checkout, but it must
# still run from that checkout so version, source and lockfile identity stay bound together.
ROOT=${NEXUS_PACKAGE_SOURCE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
ROOT=$(cd "$ROOT" && pwd -P)
if [[ -n "${NEXUS_PACKAGE_SOURCE:-}" ]]; then
  CALLER_ROOT=$(git rev-parse --show-toplevel)
  SOURCE_ROOT=$(git -C "$ROOT" rev-parse --show-toplevel)
  if [[ "$ROOT" != "$CALLER_ROOT" || "$ROOT" != "$SOURCE_ROOT" ]]; then
    echo "NEXUS_PACKAGE_SOURCE must be the current Git worktree root" >&2
    exit 2
  fi
fi
VERSION=${1:?usage: package-linux.sh VERSION OUTPUT_DIR}
OUT=${2:?usage: package-linux.sh VERSION OUTPUT_DIR}
NEXUS_TARGET_ARCH=${NEXUS_TARGET_ARCH:-x86_64}
case "$NEXUS_TARGET_ARCH" in
  x86_64|amd64)
    TARGET_ARCH_CANON=x86_64
    PLATFORM_KEY=linux-x86_64
    DOCKER_PLATFORM=linux/amd64
    IS_PRIMARY_X86_64=1
    ;;
  aarch64|arm64)
    TARGET_ARCH_CANON=arm64
    PLATFORM_KEY=linux-arm64
    DOCKER_PLATFORM=linux/arm64
    IS_PRIMARY_X86_64=0
    ;;
  *)
    echo "Unsupported NEXUS_TARGET_ARCH '$NEXUS_TARGET_ARCH' (supported: x86_64, aarch64)" >&2
    exit 2
    ;;
esac
APPROVED_RUST_BUILD_IMAGE='rust:1.95.0-bookworm@sha256:4c2fd73ef19c5ef9d54bee03b06b2839a392604fbfcd578ed948b71b37c1d7fb'
APPROVED_RELEASE_TOOLS_IMAGE='node:24.22.2-bookworm-slim@sha256:a43f7fc3e52e87d12a905f46eea0275def84ca8f2981a5b53fed44d7fb398ee0'
case "$VERSION" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "version must look like v1.2.3" >&2; exit 2 ;; esac
SOURCE_VERSION=$(node -p "require(process.argv[1]).version" "$ROOT/package.json")
CLI_VERSION=$(node -p "require(process.argv[1]).version" "$ROOT/cli/package.json")
CORE_VERSION=$(sed -n 's/^version = "\([^"]*\)"/\1/p' "$ROOT/core/Cargo.toml" | head -n 1)
if [[ "$VERSION" != "v$SOURCE_VERSION" || "$CLI_VERSION" != "$SOURCE_VERSION" || "$CORE_VERSION" != "$SOURCE_VERSION" ]]; then
  echo "release tag must match synchronized source versions" >&2
  exit 2
fi
if [[ -z "${NEXUS_BUILD_CONTAINER_IMAGE:-}" ]]; then
  if [[ "${NEXUS_ALLOW_HOST_RUST_BUILD:-}" != "1" ]]; then
    echo "NEXUS_BUILD_CONTAINER_IMAGE must use the approved digest-pinned Rust 1.95 Bookworm builder (set NEXUS_ALLOW_HOST_RUST_BUILD=1 only for local development)" >&2
    exit 2
  fi
elif [[ "$NEXUS_BUILD_CONTAINER_IMAGE" != "$APPROVED_RUST_BUILD_IMAGE" ]]; then
  echo "NEXUS_BUILD_CONTAINER_IMAGE must use the approved digest-pinned Rust 1.95 Bookworm builder" >&2
  exit 2
fi
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd -P)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

npm --prefix "$ROOT/cli" ci
npm --prefix "$ROOT/cli" run build
# Compile the package inventory into an empty directory. Existing dist files
# may belong to deleted sources.
"$ROOT/cli/node_modules/.bin/tsc" -p "$ROOT/cli/tsconfig.json" --outDir "$WORK/cli-dist"
"$ROOT/cli/node_modules/.bin/tsc" -p "$ROOT/cli/tsconfig.lib.json" --declarationDir "$WORK/cli-dist/types"
node --input-type=module - "$ROOT" "$WORK/cli-dist" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';
const [root, dest] = process.argv.slice(2);
for (const name of fs.readdirSync(path.join(root, 'cli/src')).filter(n => n.endsWith('.json')))
  fs.copyFileSync(path.join(root, 'cli/src', name), path.join(dest, name));
const prompts = path.join(dest, 'data/quality-prompts/v1');
fs.mkdirSync(prompts, { recursive: true });
for (const name of ['ai-slop.md', 'security.md', 'code.md'])
  fs.copyFileSync(path.join(root, 'docs/v1.3.2/engineering-quality-prompts/v1', name), path.join(prompts, name));
fs.copyFileSync(path.join(root, 'cli/dist/build-info.json'), path.join(dest, 'build-info.json'));
EOF

if [[ -n "${NEXUS_BUILD_CONTAINER_IMAGE:-}" ]]; then
  if [[ ! "$NEXUS_BUILD_CONTAINER_IMAGE" =~ @sha256:[0-9a-f]{64}$ ]]; then
    echo "NEXUS_BUILD_CONTAINER_IMAGE must be pinned by sha256 digest" >&2
    exit 2
  fi
  command -v docker >/dev/null || { echo "docker is required for the pinned Rust build image" >&2; exit 2; }
  mkdir -p "$WORK/rust-build"
  docker run --rm --pull=always --platform "$DOCKER_PLATFORM" \
    --user "$(id -u):$(id -g)" \
    --mount "type=bind,src=$ROOT,dst=/nexus-source,readonly" \
    --mount "type=bind,src=$WORK/rust-build,dst=/nexus-build" \
    --workdir /nexus-source \
    --env HOME=/tmp/nexus-package-build-home \
    --env CARGO_HOME=/nexus-build/cargo-home \
    --env CARGO_TARGET_DIR=/nexus-build/target \
    --env RUSTUP_HOME=/usr/local/rustup \
    "$NEXUS_BUILD_CONTAINER_IMAGE" \
    cargo build --locked --release --manifest-path /nexus-source/core/Cargo.toml --bin harness-core --bin nexus-tui
  RUST_CORE_TARGET="$WORK/rust-build/target/release"
else
  host=$(uname -m)
  case "$host" in
    x86_64|amd64) native=x86_64 ;;
    aarch64|arm64) native=arm64 ;;
    *) native=unsupported ;;
  esac
  if [[ "$(uname -s)" != Linux || "$native" != "$TARGET_ARCH_CANON" ]]; then
    echo "Linux host architecture $host cannot build $PLATFORM_KEY natively" >&2
    exit 2
  fi
  # Cargo resolves target-dir, relative paths and target triples. Consume this
  # invocation's executable paths, even for fresh (cached) artifacts.
  cargo build --locked --release --manifest-path "$ROOT/core/Cargo.toml" --bin harness-core --bin nexus-tui \
    --message-format=json-render-diagnostics > "$WORK/artifacts.jsonl"
  RUST_CORE_TARGET="$WORK/native"
  mkdir "$RUST_CORE_TARGET"
  node --input-type=module - "$WORK/artifacts.jsonl" "$RUST_CORE_TARGET" "$native" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';
const [messages, destination, arch] = process.argv.slice(2);
const names = ['harness-core', 'nexus-tui'];
const outputs = new Map();
for (const line of fs.readFileSync(messages, 'utf8').split('\n')) {
  if (!line) continue;
  const { reason, target, executable } = JSON.parse(line);
  if (reason !== 'compiler-artifact' || !target.kind.includes('bin') || !names.includes(target.name) || !executable) continue;
  if (outputs.has(target.name)) throw new Error('ambiguous Cargo executable for ' + target.name);
  outputs.set(target.name, executable);
}
for (const name of names) {
  const file = outputs.get(name);
  if (!file) throw new Error('missing Cargo executable for ' + name);
  const copy = path.join(destination, name);
  fs.copyFileSync(file, copy);
  const fd = fs.openSync(copy, 'r');
  try {
    // ELF64 little endian, ET_EXEC or ET_DYN (PIE), EM_X86_64 or EM_AARCH64.
    const header = Buffer.alloc(64);
    if (fs.readSync(fd, header) !== header.length || header.readUInt32BE(0) !== 0x7f454c46 ||
        header[4] !== 2 || header[5] !== 1 || ![2, 3].includes(header.readUInt16LE(16)) ||
        header.readUInt16LE(18) !== (arch === 'x86_64' ? 62 : 183)) {
      throw new Error(name + ' does not match Linux architecture ' + arch);
    }
  } finally {
    fs.closeSync(fd);
  }
}
EOF
fi

PKG="$WORK/nexus"
mkdir -p "$PKG/bin" "$PKG/lib/core" "$PKG/lib/cli"
cp -R "$WORK/cli-dist" "$PKG/lib/cli/dist"
cp "$ROOT/cli/package.json" "$ROOT/cli/package-lock.json" "$PKG/lib/cli/"
npm ci --omit=dev --prefix "$PKG/lib/cli"
# The packaged application loads its runtime modules directly; npm's .bin
# command shims are not used at runtime. npm creates them as symlinks, while
# the package manifest intentionally records and verifies regular files only.
# Keep the archive regular-file-only so managed uninstall can verify the exact
# install tree before deleting it.
rm -rf "$PKG/lib/cli/node_modules/.bin"
cp "$RUST_CORE_TARGET/harness-core" "$RUST_CORE_TARGET/nexus-tui" "$PKG/lib/core/"
node "$ROOT/scripts/stage_eval_runtime.mjs" "$ROOT" "$PKG"

STAGED_CLI_VERSION=$(node -p "require(process.argv[1]).version" "$PKG/lib/cli/package.json")
[[ "$STAGED_CLI_VERSION" = "${VERSION#v}" ]] || { echo "staged CLI version mismatch" >&2; exit 1; }
for binary in harness-core nexus-tui; do
  if [[ -n "${NEXUS_BUILD_CONTAINER_IMAGE:-}" ]]; then
    reported=$(docker run --rm --platform "$DOCKER_PLATFORM" --user "$(id -u):$(id -g)" \
      --mount "type=bind,src=$PKG/lib/core,dst=/nexus-package,readonly" \
      "$NEXUS_BUILD_CONTAINER_IMAGE" "/nexus-package/$binary" --version)
  else
    reported=$("$PKG/lib/core/$binary" --version)
  fi
  [[ "${reported##* }" = "${VERSION#v}" ]] || { echo "staged $binary version mismatch: $reported" >&2; exit 1; }
done

command -v readelf >/dev/null || { echo "readelf is required to verify package glibc compatibility" >&2; exit 2; }
for binary in "$PKG/lib/core/harness-core" "$PKG/lib/core/nexus-tui"; do
  required_glibc=$(readelf --version-info --wide "$binary" | grep -oE 'Name: GLIBC_[0-9]+(\.[0-9]+)+' | sed 's/.*GLIBC_//' | sort -V | tail -n 1) || { echo "Unable to inspect $binary" >&2; exit 1; }
  [[ -n "$required_glibc" ]] || { echo "No GLIBC version evidence for $binary" >&2; exit 1; }
  IFS=. read -r glibc_major glibc_minor _ <<< "$required_glibc"
  if (( glibc_major > 2 || (glibc_major == 2 && glibc_minor > 35) )); then
    echo "$binary requires GLIBC_$required_glibc, above the GLIBC_2.35 compatibility ceiling" >&2
    exit 1
  fi
done
bash "$ROOT/scripts/stage-package-license.sh" "$ROOT" "$PKG"
printf '%s\n' "$VERSION" > "$PKG/VERSION"

SOURCE_DATE_EPOCH=$(git -C "$ROOT" log -1 --format=%ct)
export SOURCE_DATE_EPOCH
GIT_COMMIT=$(git -C "$ROOT" rev-parse HEAD)
BUILD_DATE=$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ)
if [[ "$IS_PRIMARY_X86_64" = "1" ]]; then
  ARCHIVE="nexus-linux-x86_64-$VERSION.tar.gz"
else
  ARCHIVE="nexus-code-$VERSION-$PLATFORM_KEY.tar.gz"
fi
STATE_SCHEMA_VERSION=$(node --input-type=module - "$PKG/lib/cli/dist/core/state.js" <<'EOF'
import { pathToFileURL } from 'node:url';
const { CURRENT_STATE_SCHEMA_VERSION: version } = await import(pathToFileURL(process.argv[2]).href);
if (!Number.isSafeInteger(version) || version < 1) throw new Error('packaged client has no valid state schema');
process.stdout.write(String(version));
EOF
)

# Embed the compatibility contract in the attested archive. The detached asset
# adds the archive digest after the archive is built and is covered by SHA256SUMS.
cat > "$PKG/compatibility.json" <<EOF
{
  "schemaVersion": 1,
  "product": "nexus-code",
  "version": "${VERSION#v}",
  "revision": "$GIT_COMMIT",
  "builtAt": "$BUILD_DATE",
  "minimumUpdaterVersion": "0.1.0-alpha.2",
  "components": {
    "cli": "${VERSION#v}",
    "core": "${VERSION#v}",
    "tui": "${VERSION#v}",
    "harness": "${VERSION#v}"
  },
  "compatibility": {
    "configSchemaVersion": 1,
    "stateSchemaVersion": $STATE_SCHEMA_VERSION,
    "minSupportedConfigVersion": 1,
    "minSupportedStateVersion": 0
  },
  "platforms": {
    "$PLATFORM_KEY": {
      "archive": "$ARCHIVE",
      "os": "linux",
      "arch": "$TARGET_ARCH_CANON",
      "libc": "glibc-2.35"
    }
  }
}
EOF
node "$ROOT/scripts/validate_compatibility.mjs" "$PKG/compatibility.json"

if [[ "$IS_PRIMARY_X86_64" = "1" ]]; then
cargo about generate -m "$ROOT/core/Cargo.toml" -c "$ROOT/about.toml" "$ROOT/about.hbs" > "$WORK/notices-rust.txt"
# Keep the full release-tool dependency graph and runtime fixed across RC builds.
# Product npm builds above continue to use the workflow's pinned Node 22/npm 10.
RELEASE_TOOLS="$WORK/release-tools"
mkdir -p "$RELEASE_TOOLS"
cp "$ROOT/scripts/release-tools/package.json" "$ROOT/scripts/release-tools/package-lock.json" "$RELEASE_TOOLS/"
node "$ROOT/scripts/check_deprecated_lock.mjs" "$ROOT/scripts/release-tools/package-lock.json"
if [[ -n "${NEXUS_RELEASE_TOOLS_NODE24_BIN:-}" ]]; then
  RELEASE_TOOLS_NODE="$NEXUS_RELEASE_TOOLS_NODE24_BIN/node"
  RELEASE_TOOLS_NPM="$NEXUS_RELEASE_TOOLS_NODE24_BIN/npm"
  [[ -x "$RELEASE_TOOLS_NODE" && -x "$RELEASE_TOOLS_NPM" ]] || {
    echo "NEXUS_RELEASE_TOOLS_NODE24_BIN must contain executable node and npm binaries" >&2
    exit 2
  }
  RELEASE_TOOLS_PATH="$NEXUS_RELEASE_TOOLS_NODE24_BIN:$PATH"
  [[ "$("$RELEASE_TOOLS_NODE" --version)" = "v24.22.2" ]] || {
    echo "release tools require Node v24.22.2" >&2
    exit 2
  }
  [[ "$(PATH="$RELEASE_TOOLS_PATH" "$RELEASE_TOOLS_NPM" --version)" = "11.19.1" ]] || {
    echo "release tools require npm 11.19.1" >&2
    exit 2
  }
  PATH="$RELEASE_TOOLS_PATH" "$RELEASE_TOOLS_NPM" ci --ignore-scripts --prefix "$RELEASE_TOOLS" >&2
  PATH="$RELEASE_TOOLS_PATH" "$RELEASE_TOOLS/node_modules/.bin/license-checker-rseidelsohn" \
    --production --plainVertical --start "$PKG/lib/cli" > "$WORK/notices-npm.txt"
else
  command -v docker >/dev/null || { echo "docker is required for the isolated, digest-pinned Node 24 release-tools runtime" >&2; exit 2; }
  docker run --rm --pull=always --platform linux/amd64 \
    --user "$(id -u):$(id -g)" \
    --mount "type=bind,src=$RELEASE_TOOLS,dst=/release-tools" \
    --mount "type=bind,src=$PKG/lib/cli,dst=/package,readonly" \
    --workdir /release-tools \
    --env HOME=/tmp \
    "$APPROVED_RELEASE_TOOLS_IMAGE" \
    sh -ec '
      test "$(node --version)" = "v24.22.2"
      test "$(npm --version)" = "11.19.1"
      npm ci --ignore-scripts >&2
      exec ./node_modules/.bin/license-checker-rseidelsohn --production --plainVertical --start /package
    ' > "$WORK/notices-npm.txt"
fi
cat > "$PKG/THIRD_PARTY_NOTICES.txt" <<'EOF'
================================================================================
Nexus Code Third-Party Software Notices and Licenses
================================================================================

This package contains third-party software components licensed under open-source
licenses. The following sections provide notices and license texts for all
runtime and statically-linked dependencies included in this distribution.

================================================================================
Section 1: Rust Components (harness-core & nexus-tui)
================================================================================
EOF
cat "$WORK/notices-rust.txt" >> "$PKG/THIRD_PARTY_NOTICES.txt"
cat >> "$PKG/THIRD_PARTY_NOTICES.txt" <<'EOF'

================================================================================
Section 2: Node.js / npm Components (CLI Runtime)
================================================================================
EOF
cat "$WORK/notices-npm.txt" >> "$PKG/THIRD_PARTY_NOTICES.txt"
cp "$PKG/THIRD_PARTY_NOTICES.txt" "$OUT/THIRD_PARTY_NOTICES.txt"
fi
cat > "$PKG/bin/nexus" <<'EOF'
#!/bin/sh
set -eu
NEXUS_HOME=$(CDPATH= cd -- "$(dirname -- "$(readlink -f -- "$0")")/.." && pwd)
export NEXUS_HOME
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ] && [ -n "${HOME:-}" ] && [ -f "$HOME/.config/nexus/config.env" ]; then
  _ca=$(sed -n 's/^[[:space:]]*NODE_EXTRA_CA_CERTS[[:space:]]*=[[:space:]]*//p' "$HOME/.config/nexus/config.env" | tail -n 1 | sed "s/^['\"]//;s/['\"]$//")
  if [ -n "$_ca" ]; then
    case "$_ca" in
      "~/"*) _ca="$HOME/${_ca#\~/}" ;;
    esac
    export NODE_EXTRA_CA_CERTS="$_ca"
  fi
  unset _ca
fi
exec node "$NEXUS_HOME/lib/cli/dist/index.js" "$@"
EOF
chmod 0755 "$PKG/bin/nexus" "$PKG/lib/core/harness-core" "$PKG/lib/core/nexus-tui"
# The uninstall verifier derives the directory tree from manifested files. npm can leave
# empty package-scope directories behind (for example, optional platform packages), so
# remove those before recording and archiving the package.
find "$PKG" -depth -mindepth 1 -type d -empty -delete
(cd "$PKG" && find . -type f ! -path './MANIFEST.sha256' | LC_ALL=C sort | while IFS= read -r file; do sha256sum "$file"; done > MANIFEST.sha256)
# The RC build runs on multiple Ubuntu images. Their host tar versions encode
# the unused PAX device-number fields differently, which changes the archive
# digest even when every packaged file is identical. Use the same digest-pinned
# image as the Rust build for tar and gzip so the complete archive format is
# independent of the host runner. The explicitly opted-in local development
# path remains host-built and must not be used as reproducibility evidence.
if [[ -n "${NEXUS_BUILD_CONTAINER_IMAGE:-}" ]]; then
  docker run --rm --pull=always --platform "$DOCKER_PLATFORM" \
    --user "$(id -u):$(id -g)" \
    --mount "type=bind,src=$WORK,dst=/nexus-package,readonly" \
    --mount "type=bind,src=$OUT,dst=/nexus-output" \
    --workdir /nexus-package \
    --env "SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH" \
    --env "ARCHIVE=$ARCHIVE" \
    "$NEXUS_BUILD_CONTAINER_IMAGE" \
    sh -ec 'tmp=$(mktemp); tar --sort=name --format=pax --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner --pax-option=delete=atime,delete=ctime -cf "$tmp" nexus; gzip -n -c "$tmp" > "/nexus-output/$ARCHIVE"'
else
  tar --sort=name --format=pax --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
    --pax-option=delete=atime,delete=ctime -C "$WORK" -cf - nexus | gzip -n > "$OUT/$ARCHIVE"
fi

if [[ "$IS_PRIMARY_X86_64" = "1" ]]; then
  # The detached metadata repeats only the authenticated in-archive contract and
  # adds the digest of the exact archive. The release checksum index covers both.
  ARCHIVE_SHA=$(sha256sum "$OUT/$ARCHIVE" | awk '{print $1}')
  node - "$PKG/compatibility.json" "$OUT/compatibility.json" "$ARCHIVE" "$ARCHIVE_SHA" <<'NODE'
const fs = require("node:fs");
const [source, destination, archive, sha256] = process.argv.slice(2);
const metadata = JSON.parse(fs.readFileSync(source, "utf8"));
metadata.platforms["linux-x86_64"].sha256 = sha256;
if (metadata.platforms["linux-x86_64"].archive !== archive) throw new Error("compatibility archive name mismatch");
fs.writeFileSync(destination, `${JSON.stringify(metadata, null, 2)}\n`);
NODE
  (cd "$OUT" && sha256sum "$ARCHIVE" compatibility.json > SHA256SUMS)

  # Generate lockfile-derived merged CycloneDX SBOM (REQ-REL-108, ACC-SUP-02)
  "$ROOT/scripts/generate_sbom.sh" "$OUT/sbom.cdx.json"

  # Publish install.sh as release asset (REQ-REL-109)
  cp "$ROOT/install.sh" "$OUT/install.sh"

  node "$ROOT/scripts/validate_compatibility.mjs" "$OUT/compatibility.json" --require-digest
else
  (cd "$OUT" && sha256sum "$ARCHIVE" > "$ARCHIVE.sha256")
fi

printf 'Built %s\n' "$OUT/$ARCHIVE"
