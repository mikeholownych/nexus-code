#!/usr/bin/env bash
set -euo pipefail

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

VERSION=${1:?usage: package-macos.sh VERSION OUTPUT_DIR}
OUT=${2:?usage: package-macos.sh VERSION OUTPUT_DIR}
TARGET_TRIPLE=${NEXUS_MACOS_TARGET:-aarch64-apple-darwin}

case "$VERSION" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "version must look like v1.2.3" >&2; exit 2 ;;
esac

case "$TARGET_TRIPLE" in
  aarch64-apple-darwin)
    PLATFORM_KEY="macos-arm64"
    PLATFORM_ARCH="arm64"
    ;;
  *)
    echo "Unsupported NEXUS_MACOS_TARGET '$TARGET_TRIPLE' (supported: aarch64-apple-darwin)" >&2
    exit 2
    ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  SHA256_CMD=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  SHA256_CMD=(shasum -a 256)
else
  echo "sha256sum or shasum is required" >&2
  exit 2
fi

mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd -P)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

npm --prefix "$ROOT/cli" ci
npm --prefix "$ROOT/cli" run build

cargo build --locked --release --target "$TARGET_TRIPLE" --manifest-path "$ROOT/core/Cargo.toml" --bin harness-core --bin nexus-tui
RUST_CORE_TARGET="${CARGO_TARGET_DIR:-$ROOT/core/target}/$TARGET_TRIPLE/release"

PKG="$WORK/nexus"
mkdir -p "$PKG/bin" "$PKG/lib/core" "$PKG/lib/cli"
cp -R "$ROOT/cli/dist" "$PKG/lib/cli/dist"
cp "$ROOT/cli/package.json" "$ROOT/cli/package-lock.json" "$PKG/lib/cli/"
npm ci --omit=dev --prefix "$PKG/lib/cli"
rm -rf "$PKG/lib/cli/node_modules/.bin"
cp "$RUST_CORE_TARGET/harness-core" "$RUST_CORE_TARGET/nexus-tui" "$PKG/lib/core/"
node "$ROOT/scripts/stage_eval_runtime.mjs" "$ROOT" "$PKG"
cp "$ROOT/LICENSE" "$PKG/LICENSE"
cp "$ROOT/core/LICENSE-APACHE" "$PKG/LICENSE-APACHE"
printf '%s\n' "$VERSION" > "$PKG/VERSION"

SOURCE_DATE_EPOCH=$(git -C "$ROOT" log -1 --format=%ct)
export SOURCE_DATE_EPOCH
GIT_COMMIT=$(git -C "$ROOT" rev-parse HEAD)
BUILD_DATE=$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ)
ARCHIVE="nexus-code-$VERSION-$PLATFORM_KEY.tar.gz"
STATE_SCHEMA_VERSION=$(node --input-type=module - "$PKG/lib/cli/dist/core/state.js" <<'EOF'
import { pathToFileURL } from 'node:url';
const { CURRENT_STATE_SCHEMA_VERSION: version } = await import(pathToFileURL(process.argv[2]).href);
if (!Number.isSafeInteger(version) || version < 1) throw new Error('packaged client has no valid state schema');
process.stdout.write(String(version));
EOF
)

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
      "os": "darwin",
      "arch": "$PLATFORM_ARCH"
    }
  }
}
EOF
node "$ROOT/scripts/validate_compatibility.mjs" "$PKG/compatibility.json"

cat > "$PKG/bin/nexus" <<'EOF'
#!/bin/sh
set -eu
_self="$0"
if _resolved=$(readlink -f -- "$_self" 2>/dev/null); then
  _self="$_resolved"
else
  while [ -L "$_self" ]; do
    _dir=$(CDPATH= cd -- "$(dirname -- "$_self")" && pwd)
    _target=$(readlink -- "$_self")
    case "$_target" in
      /*) _self="$_target" ;;
      *) _self="$_dir/$_target" ;;
    esac
  done
fi
NEXUS_HOME=$(CDPATH= cd -- "$(dirname -- "$_self")/.." && pwd)
unset _self _resolved _dir _target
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

find "$PKG" -depth -mindepth 1 -type d -empty -delete
(cd "$PKG" && find . -type f ! -name MANIFEST.sha256 | LC_ALL=C sort | xargs "${SHA256_CMD[@]}" > MANIFEST.sha256)

if command -v gtar >/dev/null 2>&1; then
  gtar --sort=name --format=pax --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
    --pax-option=delete=atime,delete=ctime -C "$WORK" -cf - nexus | gzip -n > "$OUT/$ARCHIVE"
else
  COPYFILE_DISABLE=1 tar -C "$WORK" -cf - nexus | gzip -n > "$OUT/$ARCHIVE"
fi

(cd "$OUT" && "${SHA256_CMD[@]}" "$ARCHIVE" > "$ARCHIVE.sha256")

printf 'Built %s\n' "$OUT/$ARCHIVE"
