#!/usr/bin/env bash
set -euo pipefail
INSTALLER=${1:?usage: installer-smoke.sh INSTALLER ARCHIVE}
INSTALLER=$(cd "$(dirname "$INSTALLER")" && pwd)/$(basename "$INSTALLER")
ARCHIVE=${2:?usage: installer-smoke.sh INSTALLER ARCHIVE}
TMP=$(mktemp -d)
SERVER_PID=
cleanup() { [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT
NAME=$(basename "$ARCHIVE")
VERSION=${NAME#nexus-linux-x86_64-}
VERSION=${VERSION%.tar.gz}
# This fixture uses locally generated, unattested packages except in the explicit
# trusted-gh case below. Make that test-only opt-out visible to every installer run.
export NEXUS_VERIFY_ATTESTATION=0
mkdir -p "$TMP/release/download/$VERSION" "$TMP/prefix/bin"
cp "$ARCHIVE" "$TMP/release/download/$VERSION/$NAME"
(cd "$TMP/release/download/$VERSION" && sha256sum "$NAME" > SHA256SUMS)
# A live upgrade can own the prefix before publishing its journal.
mkdir -p "$TMP/prefix/lib/nexus"
lock="$TMP/prefix/lib/nexus/.upgrade.lock"
printf '{"pid":%s,"token":"fixture"}' "$$" > "$lock"
cp "$lock" "$TMP/expected-lock"
if NEXUS_PREFIX="$TMP/prefix" sh "$INSTALLER" --force --binary "$ARCHIVE" > "$TMP/locked.out" 2>&1; then
  echo "installer ignored a live upgrade lock" >&2
  exit 1
fi
grep -q 'upgrade lock' "$TMP/locked.out"
cmp "$TMP/expected-lock" "$lock"
[ ! -e "$TMP/prefix/lib/nexus/$VERSION" ] && [ ! -L "$TMP/prefix/bin/nexus" ] || exit 1
rm "$lock"
# Create the log before starting the server: the backgrounded redirect may not have created it by the
# first poll, and under `set -e` a failed sed on a missing file aborts the script (exit 2).
: > "$TMP/http.log"
: > "$TMP/http.headers"
NEXUS_HEADER_LOG="$TMP/http.headers" python3 "$(dirname "$0")/package-smoke-http.py" "$TMP/release" > "$TMP/http.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  PORT=$(sed -n 's/^PORT=//p' "$TMP/http.log" | head -n 1)
  [ -n "$PORT" ] && break
  sleep 0.1
done
[ -n "${PORT:-}" ] || { cat "$TMP/http.log" >&2; echo "HTTP fixture did not start" >&2; exit 1; }
run_installer() {
  NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
    sh "$INSTALLER"
}
run_installer
REPORTED_VERSION=$("$TMP/prefix/bin/nexus" --version)
[ "${REPORTED_VERSION%%[[:space:]]*}" = "${VERSION#v}" ]

# Attestation defaults to auto: verify with a trusted gh when one exists, otherwise install with a
# visible notice. NEXUS_VERIFY_ATTESTATION=1 requires provenance; a PATH shim is never trusted.
# Relocate only the fixed trusted binary locations in a private installer copy so this
# fixture exercises every branch without depending on whether the host has gh installed.
mkdir -p "$TMP/trusted/usr/bin" "$TMP/trusted/usr/local/bin" "$TMP/path-shim" "$TMP/attestation-prefix/bin"
sed "s|/usr/bin/gh|$TMP/trusted/usr/bin/gh|g; s|/usr/local/bin/gh|$TMP/trusted/usr/local/bin/gh|g" \
  "$INSTALLER" > "$TMP/install-test.sh"
chmod +x "$TMP/install-test.sh"
cat > "$TMP/path-shim/gh" <<EOF
#!/bin/sh
printf 'PATH shim invoked\\n' >> '$TMP/path-shim.log'
exit 0
EOF
chmod +x "$TMP/path-shim/gh"
env -u NEXUS_VERIFY_ATTESTATION \
  NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/auto-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  PATH="$TMP/path-shim:$PATH" sh "$TMP/install-test.sh" > "$TMP/auto-no-gh.out" 2>&1 \
  || { echo "default auto mode refused to install without a trusted gh" >&2; cat "$TMP/auto-no-gh.out" >&2; exit 1; }
grep -F "build provenance was not verified: no trusted GitHub CLI" "$TMP/auto-no-gh.out" >/dev/null
[ -L "$TMP/auto-prefix/bin/nexus" ] || { echo "default auto mode did not install" >&2; exit 1; }
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/attestation-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" NEXUS_VERIFY_ATTESTATION=1 \
  PATH="$TMP/path-shim:$PATH" sh "$TMP/install-test.sh" > "$TMP/no-trusted-gh.out" 2>&1; then
  echo "installer accepted required provenance without a trusted gh" >&2
  exit 1
fi
grep -F "no trusted GitHub CLI was found" "$TMP/no-trusted-gh.out" >/dev/null
[ ! -e "$TMP/path-shim.log" ] || { echo "installer invoked PATH gh shim" >&2; exit 1; }
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/invalid-mode" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" NEXUS_VERIFY_ATTESTATION=yes \
  sh "$INSTALLER" > "$TMP/invalid-mode.out" 2>&1; then
  echo "installer accepted an unsupported attestation mode" >&2
  exit 1
fi
grep -F "NEXUS_VERIFY_ATTESTATION must be" "$TMP/invalid-mode.out" >/dev/null
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/empty-mode" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" NEXUS_VERIFY_ATTESTATION= \
  sh "$INSTALLER" > "$TMP/empty-mode.out" 2>&1; then
  echo "installer treated an explicitly empty attestation mode as auto" >&2
  exit 1
fi
grep -F "NEXUS_VERIFY_ATTESTATION must be" "$TMP/empty-mode.out" >/dev/null
cat > "$TMP/trusted/usr/bin/gh" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod +x "$TMP/trusted/usr/bin/gh"
env -u NEXUS_VERIFY_ATTESTATION \
  NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/auto-failing-gh-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$TMP/install-test.sh" > "$TMP/auto-failing-gh.out" 2>&1 \
  || { echo "default auto mode refused to install when gh could not verify" >&2; cat "$TMP/auto-failing-gh.out" >&2; exit 1; }
grep -F "could not verify the attestation" "$TMP/auto-failing-gh.out" >/dev/null
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/required-failing-gh-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" NEXUS_VERIFY_ATTESTATION=1 \
  sh "$TMP/install-test.sh" > "$TMP/required-failing-gh.out" 2>&1; then
  echo "installer accepted a failed required provenance check" >&2
  exit 1
fi
grep -F "provenance attestation verification failed" "$TMP/required-failing-gh.out" >/dev/null
[ ! -e "$TMP/required-failing-gh-prefix/bin/nexus" ] || { echo "failed required provenance still installed" >&2; exit 1; }
cat > "$TMP/trusted/usr/bin/gh" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$TRUSTED_GH_LOG"
exit 0
EOF
chmod +x "$TMP/trusted/usr/bin/gh"
NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/attestation-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" NEXUS_VERIFY_ATTESTATION=1 \
  TRUSTED_GH_LOG="$TMP/trusted-gh.log" PATH="$TMP/path-shim:$PATH" \
  sh "$TMP/install-test.sh" > "$TMP/trusted-gh.out" 2>&1
grep -F "verified build provenance" "$TMP/trusted-gh.out" >/dev/null
[ "$(wc -l < "$TMP/trusted-gh.log")" -eq 2 ] || { echo "installer did not verify both provenance subjects" >&2; exit 1; }
[ ! -e "$TMP/path-shim.log" ] || { echo "installer invoked PATH gh shim" >&2; exit 1; }
node - "$TMP/prefix/lib/nexus/$VERSION/.provenance.json" "$VERSION" "$TMP/prefix" "$TMP/prefix/lib/nexus/$VERSION" "$TMP/prefix/bin/nexus" "$NAME" "$TMP/release/download/$VERSION/$NAME" <<'NODE'
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const [recordPath, version, prefix, installedPath, binPath, archive, archivePath] = process.argv.slice(2);
const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
assert.equal(record.formatVersion, 1);
assert.equal(record.method, "installer");
assert.equal(record.product, "nexus-code");
assert.equal(record.version, version);
assert.equal(record.prefix, prefix);
assert.equal(record.installedPath, installedPath);
assert.equal(record.binPath, binPath);
assert.equal(record.managed, true);
assert.equal(record.archive, archive);
assert.match(record.archiveSha256, /^[a-f0-9]{64}$/);
assert.equal(record.archiveSha256, crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex"));
NODE
# A subset of valid checksums must not authorize reuse of a managed install.
manifest="$TMP/prefix/lib/nexus/$VERSION/MANIFEST.sha256"
cp "$manifest" "$TMP/full-manifest"
sed '1d' "$TMP/full-manifest" > "$manifest"
run_installer
cmp "$TMP/full-manifest" "$manifest" || { echo "incomplete manifest was reused" >&2; exit 1; }

# A same-version install is reused only when its recorded package digest matches the downloaded archive.
node - "$TMP/prefix/lib/nexus/$VERSION/.provenance.json" <<'NODE'
const fs = require("node:fs");
const file = process.argv[2];
const record = JSON.parse(fs.readFileSync(file, "utf8"));
record.archiveSha256 = "0".repeat(64);
fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
NODE
run_installer
cmp "$TMP/full-manifest" "$manifest"
node - "$TMP/prefix/lib/nexus/$VERSION/.provenance.json" <<'NODE'
const record = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
if (record.archiveSha256 === "0".repeat(64)) throw new Error("stale package was reused");
NODE

# ACC-PKG-05: bad tag v1.2.3/../x is rejected before network
if NEXUS_VERSION="v1.2.3/../x" sh "$INSTALLER" > "$TMP/bad-tag.out" 2>&1; then
  echo "bad tag unexpectedly accepted" >&2
  exit 1
fi
grep -F "version must be a release tag" "$TMP/bad-tag.out" >/dev/null

# ACC-UPG-07: unsupported compatibility metadata schemas fail before installation.
SCHEMA_VERSION="$VERSION-unsupported-schema"
mkdir -p "$TMP/release/download/$SCHEMA_VERSION" "$TMP/schema-unpack"
tar -xzf "$ARCHIVE" -C "$TMP/schema-unpack"
printf '%s\n' "$SCHEMA_VERSION" > "$TMP/schema-unpack/nexus/VERSION"
node - "$TMP/schema-unpack/nexus" "$SCHEMA_VERSION" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [root, tag] = process.argv.slice(2);
const version = tag.replace(/^v/, "");
const pkgPath = path.join(root, "lib/cli/package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
pkg.version = version;
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
const file = path.join(root, "compatibility.json");
const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
metadata.version = version;
for (const component of Object.keys(metadata.components)) metadata.components[component] = version;
metadata.platforms["linux-x86_64"].archive = `nexus-linux-x86_64-${tag}.tar.gz`;
metadata.schemaVersion = 2;
fs.writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`);
NODE
(cd "$TMP/schema-unpack/nexus" && find . -type f ! -path './MANIFEST.sha256' | LC_ALL=C sort | while IFS= read -r file; do sha256sum "$file"; done > MANIFEST.sha256)
SCHEMA_ARCHIVE="nexus-linux-x86_64-$SCHEMA_VERSION.tar.gz"
tar -C "$TMP/schema-unpack" -czf "$TMP/release/download/$SCHEMA_VERSION/$SCHEMA_ARCHIVE" nexus
(cd "$TMP/release/download/$SCHEMA_VERSION" && sha256sum "$SCHEMA_ARCHIVE" > SHA256SUMS)
if NEXUS_VERSION="$SCHEMA_VERSION" NEXUS_PREFIX="$TMP/prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/unsupported-schema.out" 2>&1; then
  echo "installer accepted unsupported compatibility metadata schema" >&2
  exit 1
fi
grep -F "release compatibility metadata is invalid or mismatched" "$TMP/unsupported-schema.out" >/dev/null

# ACC-PKG-05: deleting a dist file then reinstalling repairs it
DELETED="$TMP/prefix/lib/nexus/$VERSION/lib/cli/dist/index.js"
if [ -f "$DELETED" ]; then
  rm "$DELETED"
  [ ! -f "$DELETED" ]
  run_installer
  [ -f "$DELETED" ] || { echo "manifest repair failed to restore deleted file" >&2; exit 1; }
fi

# ACC-PKG-05: NEXUS_FORCE=1 forces re-extraction even when intact
cp "$TMP/prefix/lib/nexus/$VERSION/.provenance.json" "$TMP/before-force"
NEXUS_FORCE=1 run_installer
cmp "$TMP/before-force" "$TMP/prefix/lib/nexus/$VERSION/.provenance.json"
extra="$TMP/prefix/lib/nexus/$VERSION/extra.txt"
printf 'operator data\n' > "$extra"
if NEXUS_FORCE=1 run_installer > "$TMP/mixed.out" 2>&1; then
  echo "forced install replaced a mixed directory" >&2
  exit 1
fi
grep -q 'ownership' "$TMP/mixed.out"
grep -qx 'operator data' "$extra"
rm "$extra"

# ACC-PKG-05: no-version with only prereleases prints the latest-prerelease hint
mkdir -p "$TMP/release/api"
printf '[{"tag_name":"v0.1.0-alpha.2","prerelease":true}]\n' > "$TMP/release/api/rel"
if NEXUS_RELEASES_API="http://127.0.0.1:$PORT/api/rel" NEXUS_PREFIX="$TMP/prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/no-stable.out" 2>&1; then
  echo "installer unexpectedly succeeded when latest stable is 404" >&2
  exit 1
fi
grep -F "no stable release yet; latest prerelease is v0.1.0-alpha.2 — rerun with NEXUS_VERSION=v0.1.0-alpha.2" "$TMP/no-stable.out" >/dev/null

# Distinct from the version under test, whatever it is, so the upgrade path is always exercised.
UPGRADE_VERSION="$VERSION-upgrade-smoke"
mkdir -p "$TMP/release/download/$UPGRADE_VERSION" "$TMP/upgrade-unpack"
tar -xzf "$ARCHIVE" -C "$TMP/upgrade-unpack"
printf '%s\n' "$UPGRADE_VERSION" > "$TMP/upgrade-unpack/nexus/VERSION"
node - "$TMP/upgrade-unpack/nexus" "$UPGRADE_VERSION" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [root, tag] = process.argv.slice(2);
const version = tag.replace(/^v/, "");
const packagePath = path.join(root, "lib/cli/package.json");
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
pkg.version = version;
fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
const metadataPath = path.join(root, "compatibility.json");
const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
metadata.version = version;
for (const component of Object.keys(metadata.components)) metadata.components[component] = version;
metadata.platforms["linux-x86_64"].archive = `nexus-linux-x86_64-${tag}.tar.gz`;
fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
NODE
(cd "$TMP/upgrade-unpack/nexus" && find . -type f ! -path './MANIFEST.sha256' | LC_ALL=C sort | while IFS= read -r file; do sha256sum "$file"; done > MANIFEST.sha256)
UPGRADE_ARCHIVE="nexus-linux-x86_64-$UPGRADE_VERSION.tar.gz"
tar -C "$TMP/upgrade-unpack" -czf "$TMP/release/download/$UPGRADE_VERSION/$UPGRADE_ARCHIVE" nexus
(cd "$TMP/release/download/$UPGRADE_VERSION" && sha256sum "$UPGRADE_ARCHIVE" > SHA256SUMS)
NEXUS_VERSION="$UPGRADE_VERSION" NEXUS_PREFIX="$TMP/prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER"
[ "$(readlink "$TMP/prefix/bin/nexus")" = "$TMP/prefix/lib/nexus/$UPGRADE_VERSION/bin/nexus" ]
printf 'preserve-me\n' > "$TMP/prefix/bin/other"
grep -Fx preserve-me "$TMP/prefix/bin/other" >/dev/null
cp "$TMP/release/download/$VERSION/SHA256SUMS" "$TMP/good-sums"
printf 'bad  %s\n' "nexus-linux-x86_64-$VERSION.tar.gz" > "$TMP/release/download/$VERSION/SHA256SUMS"
LINK_BEFORE=$(readlink "$TMP/prefix/bin/nexus")
if run_installer > "$TMP/bad-checksum.out" 2>&1; then echo "checksum mismatch unexpectedly installed" >&2; exit 1; fi
[ "$(readlink "$TMP/prefix/bin/nexus")" = "$LINK_BEFORE" ]
mv "$TMP/good-sums" "$TMP/release/download/$VERSION/SHA256SUMS"
mkdir -p "$TMP/conflict/bin"
printf 'unrelated file\n' > "$TMP/conflict/bin/nexus"
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/conflict" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/conflict.out" 2>&1; then echo "installer overwrote a non-Nexus path" >&2; exit 1; fi
grep -Fx 'unrelated file' "$TMP/conflict/bin/nexus" >/dev/null

# INSTALL_POLICY_01: sudo from a regular user's shell is refused unless the
# caller explicitly opts in. Plain root (no SUDO_USER) is left alone.
mkdir -p "$TMP/fake-id-bin"
cat > "$TMP/fake-id-bin/id" <<EOF
#!/bin/sh
if [ "\$1" = "-u" ]; then printf '0\\n'; exit 0; fi
exec /usr/bin/id "\$@"
EOF
chmod +x "$TMP/fake-id-bin/id"
if PATH="$TMP/fake-id-bin:$PATH" SUDO_USER=regular \
  NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/sudo-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/sudo.out" 2>&1; then
  echo "installer accepted sudo from a regular user's shell" >&2
  exit 1
fi
grep -F "do not run this installer with sudo" "$TMP/sudo.out" >/dev/null
[ ! -e "$TMP/sudo-prefix/bin/nexus" ] || { echo "sudo refusal still installed" >&2; exit 1; }
PATH="$TMP/fake-id-bin:$PATH" SUDO_USER=regular NEXUS_INSTALL_ALLOW_SUDO=1 \
  NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/sudo-allowed-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/sudo-allowed.out" 2>&1
[ -L "$TMP/sudo-allowed-prefix/bin/nexus" ] || { echo "explicit sudo opt-in did not install" >&2; exit 1; }

# A pending upgrade journal is read-only to the installer and must be resolved
# by `nexus upgrade --recover` before another install repoints the launcher.
JOURNAL_PREFIX="$TMP/journal-prefix"
mkdir -p "$JOURNAL_PREFIX/lib/nexus"
UPGRADE_JOURNAL="$JOURNAL_PREFIX/lib/nexus/.upgrade-journal.json"
printf '{"formatVersion":1,"state":"downloading"}\n' > "$UPGRADE_JOURNAL"
JOURNAL_BEFORE=$(cat "$UPGRADE_JOURNAL")
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$JOURNAL_PREFIX" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/journal.out" 2>&1; then
  echo "installer ignored a pending upgrade journal" >&2
  exit 1
fi
grep -F "pending upgrade journal" "$TMP/journal.out" >/dev/null
[ "$(cat "$UPGRADE_JOURNAL")" = "$JOURNAL_BEFORE" ] || { echo "installer modified the upgrade journal" >&2; exit 1; }
printf '{"formatVersion":1,"state":"complete"}\n' > "$UPGRADE_JOURNAL"
NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$JOURNAL_PREFIX" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" > "$TMP/journal-complete.out" 2>&1
[ -L "$JOURNAL_PREFIX/bin/nexus" ] || { echo "closed upgrade journal blocked a fresh install" >&2; exit 1; }

# Signals during a download use the shell's conventional exit codes, and the
# download is the first place a long-running child can be interrupted.
REAL_CURL=$(command -v curl)
mkdir -p "$TMP/signal-curl-bin"
cat > "$TMP/signal-curl-bin/curl" <<EOF
#!/bin/sh
if [ "\${NEXUS_SIGNAL_FIXTURE:-}" = 1 ]; then
  printf '%s\\n' "\$\$" > "\$NEXUS_SIGNAL_READY"
  exec sleep 5
fi
exec "$REAL_CURL" "\$@"
EOF
chmod +x "$TMP/signal-curl-bin/curl"
expect_signal_exit() {
  local signal=$1 expected=$2 label=$3
  rm -f "$TMP/signal.ready"
  # A shell started as an async list inherits SIGINT as ignored, which would
  # hide the installer's trap. Python resets both dispositions before exec.
  PATH="$TMP/signal-curl-bin:$PATH" NEXUS_SIGNAL_FIXTURE=1 NEXUS_SIGNAL_READY="$TMP/signal.ready" \
    NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/signal-prefix-$expected" \
    NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
    python3 - sh "$INSTALLER" > "$TMP/signal-$expected.out" 2>&1 <<'PY' &
import os
import signal
import sys
signal.signal(signal.SIGINT, signal.SIG_DFL)
signal.signal(signal.SIGTERM, signal.SIG_DFL)
os.execvp(sys.argv[1], sys.argv[1:])
PY
  local pid=$!
  local ready=0
  for _ in $(seq 1 50); do
    if [ -s "$TMP/signal.ready" ]; then ready=1; break; fi
    sleep 0.1
  done
  if [ "$ready" -ne 1 ]; then
    echo "$label fixture did not start" >&2
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    exit 1
  fi
  local curl_pid
  curl_pid=$(cat "$TMP/signal.ready")
  kill -"$signal" "$pid"
  kill -"$signal" "$curl_pid" 2>/dev/null || true
  set +e
  wait "$pid"
  local status=$?
  set -e
  if [ "$status" -ne "$expected" ]; then
    echo "$label exited $status, expected $expected" >&2
    cat "$TMP/signal-$expected.out" >&2
    exit 1
  fi
  [ ! -e "$TMP/signal-prefix-$expected/bin/nexus" ] || { echo "$label still installed" >&2; exit 1; }
}
expect_signal_exit INT 130 SIGINT
expect_signal_exit TERM 143 SIGTERM

# A caller token fixes GitHub's rate limit but must never be printed or sent
# to a custom (often loopback) release API.
if GITHUB_TOKEN=nexus-token-canary NEXUS_RELEASES_API="http://127.0.0.1:$PORT/api/rel" \
  NEXUS_PREFIX="$TMP/token-prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" > "$TMP/token.out" 2>&1; then
  echo "installer unexpectedly succeeded with only prereleases" >&2
  exit 1
fi
grep -F "no stable release yet" "$TMP/token.out" >/dev/null
if grep -F 'nexus-token-canary' "$TMP/token.out" >/dev/null; then
  echo "installer printed the GitHub token" >&2
  exit 1
fi
if grep -F 'Authorization:' "$TMP/http.headers" >/dev/null; then
  echo "installer sent GITHUB_TOKEN to a custom release API" >&2
  cat "$TMP/http.headers" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# INS-2: --help and flag parsing
# ---------------------------------------------------------------------------
if ! sh "$INSTALLER" --help > "$TMP/help.out" 2>&1; then
  echo "--help did not exit 0" >&2; cat "$TMP/help.out" >&2; exit 1
fi
grep -q 'Usage:' "$TMP/help.out" || { echo "--help missing usage block" >&2; exit 1; }
grep -q 'NEXUS_VERSION' "$TMP/help.out" || { echo "--help missing env var documentation" >&2; exit 1; }
grep -q -- '--modify-path' "$TMP/help.out" || { echo "--help missing new flags" >&2; exit 1; }

# Unknown flag fails closed and does not install.
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/unknown-prefix" \
   NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
   sh "$INSTALLER" --bogus > "$TMP/unknown.out" 2>&1; then
  echo "unknown flag did not abort the install" >&2; cat "$TMP/unknown.out" >&2; exit 1
fi
grep -q 'unknown option: --bogus' "$TMP/unknown.out" || { echo "unknown flag message missing" >&2; exit 1; }
[ ! -e "$TMP/unknown-prefix/bin/nexus" ] || { echo "unknown flag installed anyway" >&2; exit 1; }

# --version behaves like NEXUS_VERSION (a bad tag is rejected).
if sh "$INSTALLER" --version not-a-tag > "$TMP/flag-bad.out" 2>&1; then
  echo "bad --version accepted" >&2; exit 1
fi
grep -q 'version must be a release tag' "$TMP/flag-bad.out" || { echo "bad --version message missing" >&2; exit 1; }

# ---------------------------------------------------------------------------
# INS-1: opt-in PATH modification (idempotent, default off)
# ---------------------------------------------------------------------------
unset NEXUS_MODIFY_PATH
PATHHOME="$TMP/path-home"; mkdir -p "$PATHHOME"
if ! HOME="$PATHHOME" XDG_CONFIG_HOME= ZDOTDIR= SHELL=/bin/zsh NEXUS_VERSION="$VERSION" \
   NEXUS_PREFIX="$TMP/path-prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
   sh "$INSTALLER" --modify-path > "$TMP/path1.out" 2>&1; then
  echo "modify-path install failed" >&2; cat "$TMP/path1.out" >&2; exit 1
fi
grep -q 'export PATH=' "$PATHHOME/.zshrc" || { echo "modify-path did not write zshrc" >&2; exit 1; }
HOME="$PATHHOME" XDG_CONFIG_HOME= ZDOTDIR= SHELL=/bin/zsh NEXUS_VERSION="$VERSION" \
  NEXUS_PREFIX="$TMP/path-prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" --modify-path > "$TMP/path2.out" 2>&1
[ "$(grep -c 'export PATH=' "$PATHHOME/.zshrc")" -eq 1 ] || { echo "modify-path duplicated the PATH line" >&2; exit 1; }
grep -q 'already exists' "$TMP/path2.out" || { echo "modify-path idempotency message missing" >&2; exit 1; }
NOFLAGHOME="$TMP/noflag-home"; mkdir -p "$NOFLAGHOME"
HOME="$NOFLAGHOME" XDG_CONFIG_HOME= ZDOTDIR= SHELL=/bin/zsh NEXUS_VERSION="$VERSION" \
  NEXUS_PREFIX="$TMP/noflag-prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" > "$TMP/noflag.out" 2>&1
[ ! -e "$NOFLAGHOME/.zshrc" ] || { echo "default install modified a shell profile" >&2; exit 1; }
grep -q 'Add this to your shell profile' "$TMP/noflag.out" || { echo "default PATH hint missing" >&2; exit 1; }
FISHHOME="$TMP/fish-home"; mkdir -p "$FISHHOME"
HOME="$FISHHOME" XDG_CONFIG_HOME= SHELL=/usr/bin/fish NEXUS_VERSION="$VERSION" \
  NEXUS_PREFIX="$TMP/fish-prefix" NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" --modify-path > "$TMP/fish.out" 2>&1
grep -q 'fish_add_path' "$FISHHOME/.config/fish/config.fish" || { echo "fish PATH setup missing" >&2; exit 1; }

# ---------------------------------------------------------------------------
# INS-5: offline --binary install (archive verified, single binary warned)
# ---------------------------------------------------------------------------
BINHOME="$TMP/bin-home"; mkdir -p "$BINHOME"
if ! HOME="$BINHOME" NEXUS_PREFIX="$TMP/bin-prefix" \
   sh "$INSTALLER" --binary "$TMP/release/download/$VERSION/$NAME" > "$TMP/bin1.out" 2>&1; then
  echo "--binary archive install failed" >&2; cat "$TMP/bin1.out" >&2; exit 1
fi
REPORTED_VERSION=$("$TMP/bin-prefix/bin/nexus" --version)
[ "${REPORTED_VERSION%%[[:space:]]*}" = "${VERSION#v}" ] || { echo "--binary version mismatch" >&2; exit 1; }
# Resolve a relative flag against the installer cwd exactly once. Reinstall,
# then use a different cwd for launch and compare persisted absolute paths.
(
  cd "$TMP"
  for attempt in 1 2; do
    HOME="$BINHOME" NEXUS_PREFIX="$TMP/wrong" sh "$INSTALLER" --prefix "relative prefix" \
      --binary "$TMP/release/download/$VERSION/$NAME" > "$TMP/relative-$attempt.out" 2>&1
  done
  cd "$BINHOME"
  REPORTED_VERSION=$("$TMP/relative prefix/bin/nexus" --version)
[ "${REPORTED_VERSION%%[[:space:]]*}" = "${VERSION#v}" ]
  node - "$TMP/relative prefix" "$VERSION" <<'NODE'
const fs = require("node:fs");
const assert = require("node:assert/strict");
const [, , prefix, version] = process.argv;
const root = prefix + "/lib/nexus/" + version;
const record = JSON.parse(fs.readFileSync(root + "/.provenance.json", "utf8"));
assert.equal(record.prefix, prefix);
assert.equal(record.installedPath, root);
assert.equal(record.binPath, prefix + "/bin/nexus");
assert.equal(fs.readlinkSync(record.binPath), root + "/bin/nexus");
NODE
)
mkdir -p "$TMP/badbin"
cp "$TMP/release/download/$VERSION/$NAME" "$TMP/badbin/$NAME"
printf 'bad  %s\n' "$NAME" > "$TMP/badbin/SHA256SUMS"
if HOME="$BINHOME" NEXUS_PREFIX="$TMP/badbin-prefix" \
   sh "$INSTALLER" --binary "$TMP/badbin/$NAME" > "$TMP/binbad.out" 2>&1; then
  echo "--binary accepted a bad checksum" >&2; exit 1
fi
grep -q 'SHA-256 verification failed' "$TMP/binbad.out" || { echo "--binary bad-checksum message missing" >&2; exit 1; }
printf '#!/bin/sh\necho 9.9.9 single\n' > "$TMP/single"; chmod +x "$TMP/single"
HOME="$BINHOME" NEXUS_PREFIX="$TMP/single-prefix" \
  sh "$INSTALLER" --binary "$TMP/single" > "$TMP/single.out" 2>&1
grep -q 'single binary; provenance not verified' "$TMP/single.out" || { echo "single-binary warning missing" >&2; exit 1; }
REPORTED_VERSION=$("$TMP/single-prefix/bin/nexus" --version)
[ "${REPORTED_VERSION%%[[:space:]]*}" = "9.9.9" ] || { echo "single-binary install failed" >&2; exit 1; }

# ---------------------------------------------------------------------------
# INS-6: source-checkout warning and package-manager protection
# ---------------------------------------------------------------------------
CO="$TMP/co"; mkdir -p "$CO/core"; : > "$CO/core/Cargo.toml"; printf '{}\n' > "$CO/package.json"
( cd "$CO" && NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/co-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" sh "$INSTALLER" ) > "$TMP/co.out" 2>&1
grep -q 'looks like a Nexus source checkout' "$TMP/co.out" || { echo "source-checkout warning missing" >&2; exit 1; }
PMPREFIX="$TMP/pm-prefix"; mkdir -p "$PMPREFIX/lib/nexus/v9.9.9"
printf '{"formatVersion":1,"method":"package-manager","product":"nexus-code","version":"v9.9.9","prefix":"%s","installedPath":"%s","binPath":"x","managed":false,"packageManager":"apt"}\n' \
  "$PMPREFIX" "$PMPREFIX/lib/nexus/v9.9.9" > "$PMPREFIX/lib/nexus/v9.9.9/.provenance.json"
if NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$PMPREFIX" \
   NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
   sh "$INSTALLER" > "$TMP/pm.out" 2>&1; then
  echo "installer overwrote a package-manager install" >&2; exit 1
fi
grep -q "managed by 'apt'" "$TMP/pm.out" || { echo "package-manager refusal message missing" >&2; exit 1; }
NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$PMPREFIX" NEXUS_FORCE=1 \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" > "$TMP/pm-force.out" 2>&1
grep -q 'overriding a package-manager install' "$TMP/pm-force.out" || { echo "package-manager override warning missing" >&2; exit 1; }

# ---------------------------------------------------------------------------
# INS-4: curl timeout flags present
# ---------------------------------------------------------------------------
grep -q -- '--connect-timeout' "$INSTALLER" || { echo "installer missing --connect-timeout" >&2; exit 1; }
grep -q -- '--max-time' "$INSTALLER" || { echo "installer missing --max-time" >&2; exit 1; }

# ---------------------------------------------------------------------------
# INS-9: TTY-aware visual experience
# ---------------------------------------------------------------------------
VISHOME="$TMP/vis-home"; mkdir -p "$VISHOME"
HOME="$VISHOME" NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/vis-prefix" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" > "$TMP/vis.out" 2>&1
if grep -q $'\033' "$TMP/vis.out"; then
  echo "non-TTY output contained ANSI escape bytes" >&2; exit 1
fi
grep -q 'Installed Nexus Code' "$TMP/vis.out" || { echo "visual install message missing" >&2; exit 1; }
grep -q 'Run .nexus doctor. to check the setup' "$TMP/vis.out" || { echo "next-steps hint missing" >&2; exit 1; }
# NEXUS_COLOR=always forces color even when stderr is not a TTY.
HOME="$VISHOME" NEXUS_COLOR=always NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/vis-prefix2" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" > "$TMP/vis-color.out" 2>&1
grep -q $'\033' "$TMP/vis-color.out" || { echo "NEXUS_COLOR=always did not emit color" >&2; exit 1; }
# --no-color beats NEXUS_COLOR=always.
HOME="$VISHOME" NEXUS_COLOR=always NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/vis-prefix3" \
  NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
  sh "$INSTALLER" --no-color > "$TMP/vis-nocolor.out" 2>&1
if grep -q $'\033' "$TMP/vis-nocolor.out"; then
  echo "--no-color did not disable color" >&2; exit 1
fi
# NO_COLOR disables color under auto even if a TTY is simulated via script(1).
if command -v script >/dev/null 2>&1; then
  HOME="$VISHOME" NO_COLOR=1 NEXUS_VERSION="$VERSION" NEXUS_PREFIX="$TMP/vis-prefix4" \
    NEXUS_RELEASE_BASE_URL="http://127.0.0.1:$PORT" \
    script -qec "sh '$INSTALLER'" "$TMP/vis-tty.out" >/dev/null 2>&1 || true
  if grep -q $'\033' "$TMP/vis-tty.out"; then
    echo "NO_COLOR did not disable color on a TTY" >&2; exit 1
  fi
fi

printf 'INSTALLER_SMOKE_PASS\n'
