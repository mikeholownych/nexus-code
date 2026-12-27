#!/bin/sh
set -eu

REPO=mikeholownych/nexus-code
BASE=${NEXUS_RELEASE_BASE_URL:-"https://github.com/$REPO/releases"}
VERSION=${NEXUS_VERSION:-latest}
PREFIX=${NEXUS_PREFIX:-"$HOME/.local"}

# Network timeouts (seconds). Override with NEXUS_CONNECT_TIMEOUT / NEXUS_MAX_TIME.
CONNECT_TIMEOUT=${NEXUS_CONNECT_TIMEOUT:-15}
MAX_TIME=${NEXUS_MAX_TIME:-120}
# curl timeout options as a plain string (POSIX sh has no arrays).
CURL_TIMEOUTS="--max-time $MAX_TIME --connect-timeout $CONNECT_TIMEOUT"

BINARY_PATH=
MODIFY_PATH=${NEXUS_MODIFY_PATH:-0}
FORCE_FLAG=0

# Color is resolved after argument parsing (so --no-color/--color apply).
# Variables stay empty until then; fail() works with or without them.
C_RESET=; C_DIM=; C_RED=; C_GREEN=; C_YELLOW=; C_CYAN=; C_BOLD=

fail() { printf '%snexus installer:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Nexus Code installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh
  sh install.sh [options]
  curl -fsSL .../install.sh | sh -s -- [options]

Options:
  -h, --help                 Show this help and exit
  -v, --version <tag>        Install a specific release tag (e.g. v1.3.1)
  --prefix <dir>             Install prefix (default: ~/.local)
  --force                    Reinstall even if the version is already present
  --modify-path              Add the bin directory to your shell profile (opt-in)
  --no-modify-path           Do not modify any shell profile (default)
  --binary <path>            Install from a local release archive, no network
  --allow-sudo               Permit an intentional root install
  --verify-attestation <m>   auto (default) | 1 (require) | 0 (skip)
  --no-color                 Disable colored output
  --color                    Force colored output

Environment variables (flags override; env still works):
  NEXUS_VERSION              Release tag (default: latest stable)
  NEXUS_PREFIX               Install prefix (default: ~/.local)
  NEXUS_FORCE=1              Same as --force
  NEXUS_MODIFY_PATH=1        Same as --modify-path
  NEXUS_VERIFY_ATTESTATION   auto | 1 | 0
  NEXUS_INSTALL_ALLOW_SUDO=1 Same as --allow-sudo
  NEXUS_COLOR                auto (default) | always | never
  NO_COLOR                   When set, disables color (https://no-color.org)
  NEXUS_RELEASE_BASE_URL     Override the release download base URL
  NEXUS_RELEASES_API         Override the releases API base URL
  NEXUS_CONNECT_TIMEOUT      curl connect timeout in seconds (default 15)
  NEXUS_MAX_TIME             curl total timeout in seconds (default 120)
  GITHUB_TOKEN               Raises the API rate limit; never printed
  TMPDIR                     Temporary directory
EOF
}

install_single_binary() {
  src=$1
  [ -f "$src" ] || fail "binary not found at $src"
  sbin=$BIN_DIR
  slink=$LINK
  mkdir -p "$sbin"
  if [ -e "$slink" ] && [ ! -L "$slink" ]; then
    fail "$slink exists and is not a symlink; left it unchanged."
  fi
  if [ -L "$slink" ]; then
    sold=$(readlink "$slink")
    case "$sold" in "$PREFIX/lib/nexus/"*) ;; *) fail "$slink points outside the Nexus installation; left it unchanged." ;; esac
    warn "replacing a managed launcher with a single binary"
  fi
  snext="$sbin/.nexus-link.$$"
  cp "$src" "$snext"
  chmod 0755 "$snext"
  mv -f "$snext" "$slink"
  sync
  good "Installed Nexus Code from $src (single binary; provenance not verified)"
}

modify_path() {
  shell_name=$(basename "${SHELL:-/bin/sh}")
  # Quote literal paths for both Bourne shells and fish. Fish also interprets
  # paired backslashes inside single quotes.
  quoted=$(node - "$BIN_DIR" "$shell_name" <<'NODE'
let [, , dir, shell] = process.argv;
if (shell === "fish") dir = dir.replaceAll("\\", "\\\\");
process.stdout.write("'" + dir.replaceAll("'", "'\\''") + "'");
NODE
)
  cmd="case \":\$PATH:\" in *:$quoted:*) ;; *) export PATH=$quoted:\"\$PATH\" ;; esac"
  if [ "$shell_name" = fish ]; then cmd="fish_add_path --path $quoted"; fi
  if [ "$MODIFY_PATH" != "1" ]; then
    note "Add this to your shell profile if needed: $cmd"
    return 0
  fi
  config=
  case "$shell_name" in
    fish)
      config=${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish
      ;;
    zsh)
      for f in "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zshenv" "${XDG_CONFIG_HOME:-$HOME/.config}/zsh/.zshrc" "${XDG_CONFIG_HOME:-$HOME/.config}/zsh/.zshenv"; do
        [ -f "$f" ] && { config=$f; break; }
      done
      [ -n "$config" ] || config=${ZDOTDIR:-$HOME}/.zshrc
      ;;
    bash)
      for f in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" "${XDG_CONFIG_HOME:-$HOME/.config}/bash/.bashrc" "${XDG_CONFIG_HOME:-$HOME/.config}/bash/.bash_profile"; do
        [ -f "$f" ] && { config=$f; break; }
      done
      [ -n "$config" ] || config=$HOME/.bashrc
      ;;
    ash|sh)
      for f in "$HOME/.ashrc" "$HOME/.profile"; do
        [ -f "$f" ] && { config=$f; break; }
      done
      [ -n "$config" ] || config=$HOME/.profile
      ;;
    *)
      note "add this to your shell profile: $cmd"
      return 0
      ;;
  esac
  if [ -f "$config" ]; then
    if grep -Fxq "$cmd" "$config" 2>/dev/null; then
      note "command already exists in $config, skipping"
      return 0
    fi
    if [ -w "$config" ]; then
      printf '\n# nexus\n%s\n' "$cmd" >> "$config"
      good "added $BIN_DIR to PATH in $config"
    else
      warn "cannot write $config; add manually: $cmd"
    fi
    return 0
  fi
  # No config file yet: create only user-owned ones (zsh/fish).
  case "$shell_name" in
    zsh|fish)
      mkdir -p "$(dirname "$config")" 2>/dev/null || true
      if : >> "$config" 2>/dev/null; then
        printf '\n# nexus\n%s\n' "$cmd" >> "$config"
        good "added $BIN_DIR to PATH in $config"
        return 0
      fi
      ;;
  esac
  note "add this to your shell profile: $cmd"
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -v|--version) [ $# -ge 2 ] || fail "--version requires a tag argument"; VERSION=$2; shift 2 ;;
    --version=*) VERSION=${1#--version=}; shift ;;
    --prefix) [ $# -ge 2 ] || fail "--prefix requires a directory argument"; PREFIX=$2; shift 2 ;;
    --prefix=*) PREFIX=${1#--prefix=}; shift ;;
    --force) FORCE_FLAG=1; shift ;;
    --modify-path) MODIFY_PATH=1; shift ;;
    --no-modify-path) MODIFY_PATH=0; shift ;;
    --binary) [ $# -ge 2 ] || fail "--binary requires a path argument"; BINARY_PATH=$2; shift 2 ;;
    --binary=*) BINARY_PATH=${1#--binary=}; shift ;;
    --allow-sudo) NEXUS_INSTALL_ALLOW_SUDO=1; shift ;;
    --verify-attestation) [ $# -ge 2 ] || fail "--verify-attestation requires auto, 0 or 1"; NEXUS_VERIFY_ATTESTATION=$2; shift 2 ;;
    --verify-attestation=*) NEXUS_VERIFY_ATTESTATION=${1#--verify-attestation=}; shift ;;
    --no-color) NEXUS_COLOR=never; shift ;;
    --color) NEXUS_COLOR=always; shift ;;
    *) fail "unknown option: $1" ;;
  esac
done

# --force flag mirrors NEXUS_FORCE.
if [ "$FORCE_FLAG" = "1" ]; then NEXUS_FORCE=1; fi
FORCE=${NEXUS_FORCE:-0}

# --- INS-9: resolve the color policy and define the visual helpers ---
NEXUS_COLOR=${NEXUS_COLOR:-auto}
use_color=0
case "$NEXUS_COLOR" in
  always) use_color=1 ;;
  never) use_color=0 ;;
  auto)
    if [ -z "${NO_COLOR:-}" ] && [ -t 2 ]; then use_color=1; fi
    ;;
  *) fail "NEXUS_COLOR must be auto, always or never (got: $NEXUS_COLOR)." ;;
esac
if [ "$use_color" = "1" ]; then
  C_RESET=$(printf '\033[0m'); C_DIM=$(printf '\033[2m'); C_RED=$(printf '\033[31m')
  C_GREEN=$(printf '\033[32m'); C_YELLOW=$(printf '\033[33m'); C_CYAN=$(printf '\033[36m')
  C_BOLD=$(printf '\033[1m')
fi

section() { printf '%s%s%s\n' "$C_BOLD$C_CYAN" "$*" "$C_RESET" >&2; }
good()    { printf '%s✓%s %s\n' "$C_GREEN" "$C_RESET" "$*" >&2; }
note()    { printf '%s·%s %s\n' "$C_DIM" "$C_RESET" "$*" >&2; }
warn()    { printf '%s!%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }

banner() {
  if [ -n "${BANNER_SHOWN:-}" ]; then return 0; fi
  BANNER_SHOWN=1
  printf '%s%s Nexus Code%s  %sinstaller%s\n' "$C_BOLD$C_CYAN" "$C_RESET" "$C_DIM" "$C_RESET" >&2
}

# Download one asset. In a TTY use curl's native progress bar; otherwise stay
# silent and log-friendly. Always fail on HTTP errors and surface the message.
download() {
  if [ "$use_color" = "1" ] && [ -t 2 ]; then
    curl -fL --progress-bar $CURL_TIMEOUTS --retry 2 "$1" -o "$2"
  else
    curl -fsSL $CURL_TIMEOUTS --retry 2 "$1" -o "$2"
  fi
}

# Report interruption with the shell's conventional signal exit codes. The EXIT
# trap still removes temporary files; re-arm these after any trap reset so a
# later Ctrl-C or `kill -TERM` cannot leave a half-written installation.
exit_on_int() { trap - INT; exit 130; }
exit_on_term() { trap - TERM; exit 143; }
arm_signal_exits() { trap exit_on_int INT; trap exit_on_term TERM; }
arm_signal_exits

# This installer writes only under $HOME. Under sudo, $HOME usually points at
# root's home, so the launcher would not be visible to the invoking user.
# Plain root (containers, CI) is left alone; an intentional root install can
# opt in explicitly.
if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && [ "${NEXUS_INSTALL_ALLOW_SUDO:-0}" != "1" ]; then
  warn "do not run this installer with sudo."
  note "Nexus installs into your home directory and does not need root access."
  note "Re-run without sudo. To install for root intentionally, set NEXUS_INSTALL_ALLOW_SUDO=1 (or pass --allow-sudo)."
  exit 1
fi

UNAME_S=${NEXUS_INSTALL_OS:-$(uname -s)}
UNAME_M=${NEXUS_INSTALL_ARCH:-$(uname -m)}
case "$UNAME_S:$UNAME_M" in
  Linux:x86_64|Linux:amd64)
    PLATFORM_KEY=linux-x86_64
    PLATFORM_OS=linux
    PLATFORM_ARCH=x86_64
    ;;
  Linux:aarch64|Linux:arm64)
    PLATFORM_KEY=linux-arm64
    PLATFORM_OS=linux
    PLATFORM_ARCH=arm64
    ;;
  Darwin:arm64|Darwin:aarch64)
    PLATFORM_KEY=macos-arm64
    PLATFORM_OS=darwin
    PLATFORM_ARCH=arm64
    ;;
  *)
    fail "unsupported system $UNAME_S/$UNAME_M; supported: Linux x86_64, Linux arm64, macOS arm64."
    ;;
esac
command -v node >/dev/null 2>&1 || fail "Node.js 22 or newer is required; install Node.js and retry."
NODE_MAJOR=$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || printf 0)
[ "$NODE_MAJOR" -ge 22 ] || fail "Node.js 22 or newer is required (found $(node --version 2>/dev/null || echo unknown))."
command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v tar >/dev/null 2>&1 || fail "tar is required."
if command -v sha256sum >/dev/null 2>&1; then
  SHA256_TOOL=sha256sum
elif command -v shasum >/dev/null 2>&1; then
  SHA256_TOOL=shasum
else
  fail "sha256sum or shasum is required."
fi

# Resolve flags and environment once, before consulting any installation state.
PREFIX=$(node - "$PREFIX" <<'NODE'
const selected = process.argv[2];
const absolute = require("node:path").resolve(selected);
if (!selected || /[:\r\n]/.test(absolute)) process.exit(1);
process.stdout.write(absolute);
NODE
) || fail "prefix must be a nonempty path without colons or line breaks."
BIN_DIR="$PREFIX/bin"
LINK="$BIN_DIR/nexus"

# INS-6: detect an existing package-manager install or a source checkout before
# writing anything. Read-only; --force overrides with a loud warning.
detect_install_conflicts() {
  for prov in "$PREFIX"/lib/nexus/*/.provenance.json; do
    [ -e "$prov" ] || continue
    pkgmgr=$(node - "$prov" <<'NODE' 2>/dev/null || true
const fs = require("node:fs");
try {
  const r = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  if (r && r.managed === false && r.packageManager) process.stdout.write(String(r.packageManager));
} catch {}
NODE
)
    if [ -n "$pkgmgr" ]; then
      if [ "$FORCE" != "1" ]; then
        fail "Nexus is managed by '$pkgmgr' at $PREFIX; use $pkgmgr to update it, or pass --force to override."
      fi
      warn "overriding a package-manager install managed by $pkgmgr (--force)"
    fi
  done
  dir=$PWD
  while [ -n "$dir" ] && [ "$dir" != "/" ]; do
    if [ -f "$dir/core/Cargo.toml" ] && [ -f "$dir/package.json" ]; then
      warn "$dir looks like a Nexus source checkout; use \"git pull && make build\" to update it"
      break
    fi
    dir=$(dirname "$dir")
  done
}
# Match upgrade, rollback and uninstall. Publish a complete owner record
# without replacing another process's lock, even in --force mode.
UPGRADE_LOCK="$PREFIX/lib/nexus/.upgrade.lock"
LOCK_TOKEN=$(node -p 'require("node:crypto").randomUUID()')
release_install_lock() {
  node - "$UPGRADE_LOCK" "$LOCK_TOKEN" "$$" <<'NODE' || warn "could not release the installer lock"
const fs = require("node:fs");
const [, , file, token, pid] = process.argv;
try {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) process.exit(0);
  const owner = JSON.parse(fs.readFileSync(file, "utf8"));
  if (owner.pid === Number(pid) && owner.token === token && fs.lstatSync(file).ino === stat.ino) fs.unlinkSync(file);
} catch (err) { if (err.code !== "ENOENT") throw err; }
NODE
}
trap release_install_lock EXIT
trap 'exit 129' HUP
if ! node - "$UPGRADE_LOCK" "$LOCK_TOKEN" "$$" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [, , file, token, pid] = process.argv;
const dir = path.dirname(file);
const prefix = path.dirname(path.dirname(dir));
fs.mkdirSync(prefix, { recursive: true });
for (const parent of [path.dirname(dir), dir]) {
  try { fs.mkdirSync(parent); } catch (err) { if (err.code !== "EEXIST") throw err; }
  if (!fs.lstatSync(parent).isDirectory()) throw new Error("redirected install directory");
}
const tmp = file + "." + token;
let boot;
try { boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch {}
const fd = fs.openSync(tmp, "wx", 0o600);
try {
  fs.writeFileSync(fd, JSON.stringify({ pid: Number(pid), token, boot }));
  fs.fsyncSync(fd);
  fs.linkSync(tmp, file);
}
catch (err) {
  if (err.code !== "EEXIST") throw err;
  // Recover from a stale lock held by a dead process (or from a previous boot),
  // serialized through the shared kernel-owned .upgrade.lock.guard file.
  let replaced = false;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error("not a regular file");
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error("invalid lock pid");
    let stale = false;
    if (typeof owner.boot === "string" && boot && owner.boot !== boot) stale = true;
    else {
      try { process.kill(owner.pid, 0); }
      catch (killErr) { if (killErr && killErr.code === "ESRCH") stale = true; else throw killErr; }
    }
    if (stale) {
      const cp = require("node:child_process");
      const guardPath = file + ".guard";
      const nofollow = fs.constants.O_NOFOLLOW ?? 0;
      const nonblock = fs.constants.O_NONBLOCK ?? 0;
      let gfd, created = false;
      try {
        gfd = fs.openSync(guardPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | nonblock, 0o600);
        created = true;
      } catch (openErr) {
        if (openErr.code !== "EEXIST") throw openErr;
        gfd = fs.openSync(guardPath, fs.constants.O_RDWR | nonblock | nofollow);
      }
      try {
        if (created) fs.fchmodSync(gfd, 0o600);
        const checkGuard = () => {
          const self = fs.fstatSync(gfd);
          const cur = fs.lstatSync(guardPath);
          if (!self.isFile() || !cur.isFile() || (typeof process.getuid === "function" && self.uid !== process.getuid()) ||
              (self.mode & 0o077) !== 0 || self.nlink !== 1 || cur.ino !== self.ino || cur.dev !== self.dev) {
            throw new Error("invalid reclaim guard");
          }
        };
        checkGuard();
        let locked = cp.spawnSync("python3", ["-c", "import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)"], { stdio: ["ignore", "ignore", "ignore", gfd] });
        if (locked.error) locked = cp.spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", gfd] });
        if (locked.status === 0) {
          checkGuard();
          const curLock = fs.lstatSync(file);
          if (curLock.isFile() && curLock.ino === stat.ino && JSON.parse(fs.readFileSync(file, "utf8")).pid === owner.pid) {
            fs.unlinkSync(file);
            fs.linkSync(tmp, file);
            replaced = true;
          }
        }
      } finally {
        try { fs.closeSync(gfd); } catch {}
      }
    }
  } catch {}
  if (!replaced) process.exitCode = 1;
}
finally { fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch {} }
NODE
then
  fail "cannot acquire upgrade lock at $UPGRADE_LOCK; another launcher update may be in progress."
fi
detect_install_conflicts

# An in-flight `nexus upgrade` owns this journal and the launcher symlink. A
# concurrent install would repoint the launcher underneath recovery and make
# rollback target the wrong package. Inspect the journal read-only: an absent
# or closed journal is fine, but a pending or unrecognised journal must be
# resolved by the upgrade path before another install is allowed.
UPGRADE_JOURNAL="$PREFIX/lib/nexus/.upgrade-journal.json"
if [ -e "$UPGRADE_JOURNAL" ] || [ -L "$UPGRADE_JOURNAL" ]; then
  JOURNAL_STATE=$(node - "$UPGRADE_JOURNAL" <<'NODE' || printf unrecognized
const fs = require("node:fs");
const path = require("node:path");
const file = process.argv[2];
try {
  if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== path.resolve(file)) process.exit(1);
  const state = JSON.parse(fs.readFileSync(file, "utf8")).state;
  process.stdout.write(["idle", "complete", "rolled_back"].includes(state) ? state : "unrecognized");
} catch { process.exit(1); }
NODE
)
  case "$JOURNAL_STATE" in
    idle|complete|rolled_back) ;;
    *) fail "pending upgrade journal at $UPGRADE_JOURNAL (state: $JOURNAL_STATE); run 'nexus upgrade --recover' before installing another version." ;;
  esac
fi

VERIFY_ATTESTATION=${NEXUS_VERIFY_ATTESTATION-auto}
case "$VERIFY_ATTESTATION" in
  auto|0|1) ;;
  *) fail "NEXUS_VERIFY_ATTESTATION must be auto (verify when a trusted GitHub CLI is present), 1 (require verification) or 0 (skip verification)." ;;
esac
TRUSTED_GH=
if [ -x /usr/bin/gh ]; then
  TRUSTED_GH=/usr/bin/gh
elif [ -x /usr/local/bin/gh ]; then
  TRUSTED_GH=/usr/local/bin/gh
elif [ -x /opt/homebrew/bin/gh ]; then
  TRUSTED_GH=/opt/homebrew/bin/gh
fi
if [ "$VERIFY_ATTESTATION" = "1" ] && [ -z "$TRUSTED_GH" ]; then
  fail "provenance attestation is required (NEXUS_VERIFY_ATTESTATION=1) but no trusted GitHub CLI was found at /usr/bin/gh or /usr/local/bin/gh; install gh or set NEXUS_VERIFY_ATTESTATION=0."
fi

validate_tag() {
  printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[-0-9A-Za-z.]+)?$' || fail "version must be a release tag like v1.2.3 or v1.2.3-alpha.1 (got: $1)."
}

# Resolve the version and the local archive path. In --binary mode no network
# is used: an archive is taken from disk, a single binary is installed directly.
banner
BINARY_MODE=0
if [ -n "$BINARY_PATH" ]; then
  case "$BINARY_PATH" in
    *.tar.gz|*.tgz) ;;
    *)
      install_single_binary "$BINARY_PATH"
      case ":$PATH:" in *":$BIN_DIR:"*) ;; *) modify_path ;; esac
      if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ -n "${GITHUB_PATH:-}" ]; then
        printf '%s\n' "$BIN_DIR" >> "$GITHUB_PATH"
      fi
      exit 0
      ;;
  esac
  [ -f "$BINARY_PATH" ] || fail "release archive not found: $BINARY_PATH"
  BINARY_MODE=1
  ARCHIVE=$(basename "$BINARY_PATH")
  case "$ARCHIVE" in
    nexus-linux-x86_64-*.tar.gz) DERIVED=${ARCHIVE#nexus-linux-x86_64-}; DERIVED=${DERIVED%.tar.gz} ;;
    nexus-linux-x86_64-*.tgz) DERIVED=${ARCHIVE#nexus-linux-x86_64-}; DERIVED=${DERIVED%.tgz} ;;
    nexus-code-*-linux-arm64.tar.gz) DERIVED=${ARCHIVE#nexus-code-}; DERIVED=${DERIVED%-linux-arm64.tar.gz} ;;
    nexus-code-*-linux-arm64.tgz) DERIVED=${ARCHIVE#nexus-code-}; DERIVED=${DERIVED%-linux-arm64.tgz} ;;
    nexus-code-*-macos-arm64.tar.gz) DERIVED=${ARCHIVE#nexus-code-}; DERIVED=${DERIVED%-macos-arm64.tar.gz} ;;
    nexus-code-*-macos-arm64.tgz) DERIVED=${ARCHIVE#nexus-code-}; DERIVED=${DERIVED%-macos-arm64.tgz} ;;
    *) fail "--binary archive must be named nexus-linux-x86_64-<version>.tar.gz or nexus-code-<version>-<platform>.tar.gz (got: $ARCHIVE)" ;;
  esac
  if [ "$VERSION" != "latest" ] && [ "$VERSION" != "$DERIVED" ]; then
    fail "--version $VERSION does not match the archive version $DERIVED."
  fi
  VERSION=$DERIVED
  validate_tag "$VERSION"
  NORMALIZED_VERSION=${VERSION#v}
else
  if [ "$VERSION" != "latest" ]; then
    validate_tag "$VERSION"
  fi
  if [ "$VERSION" = "latest" ]; then
    API_BASE=${NEXUS_RELEASES_API:-"https://api.github.com/repos/$REPO/releases"}
    API_AUTH=
    # Only the real GitHub API receives a caller-supplied token; a custom
    # NEXUS_RELEASES_API is often a local fixture and must not harvest it.
    if [ -z "${NEXUS_RELEASES_API:-}" ] && [ -n "${GITHUB_TOKEN:-}" ]; then
      case "$GITHUB_TOKEN" in
        *[!A-Za-z0-9._~-]*)
          printf 'nexus installer: ignoring GITHUB_TOKEN with unexpected characters; set NEXUS_VERSION instead if the rate limit persists.\n' >&2 ;;
        *) API_AUTH="Bearer $GITHUB_TOKEN" ;;
      esac
    fi
    api_get() {
      if [ -n "$API_AUTH" ]; then
        curl -sSL --show-error $CURL_TIMEOUTS -H 'Accept: application/vnd.github+json' -H "Authorization: $API_AUTH" "$@"
      else
        curl -sSL --show-error $CURL_TIMEOUTS -H 'Accept: application/vnd.github+json' "$@"
      fi
    }
    API_TMP=$(mktemp -d "${TMPDIR:-/tmp}/nexus-api.XXXXXX") || fail "could not create temporary directory."
    api_cleanup() { rm -rf "$API_TMP"; }
    trap 'api_cleanup || true; release_install_lock || true' EXIT
    arm_signal_exits

    section "Resolving latest stable release…"
    LATEST_CODE=$(api_get -D "$API_TMP/headers" -o "$API_TMP/latest.json" -w "%{http_code}" "$API_BASE/latest" 2>"$API_TMP/curl.err" || echo "000")

    if [ "$LATEST_CODE" = "200" ]; then
      VERSION=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$API_TMP/latest.json" | head -n 1)
      [ -n "$VERSION" ] || fail "GitHub returned no stable release tag."
      validate_tag "$VERSION"
    elif [ "$LATEST_CODE" = "403" ]; then
      if grep -qiE 'x-ratelimit-remaining:[[:space:]]*0' "$API_TMP/headers" 2>/dev/null; then
        fail "GitHub API rate limit exceeded; set NEXUS_VERSION=vX to bypass the release lookup, or set GITHUB_TOKEN when using GitHub's API."
      fi
      fail "GitHub API returned HTTP 403; set NEXUS_VERSION=vX to bypass the release lookup."
    elif [ "$LATEST_CODE" = "404" ]; then
      PREREL_CODE=$(api_get -o "$API_TMP/releases.json" -w "%{http_code}" "$API_BASE?per_page=1" 2>/dev/null || echo "000")
      if [ "$PREREL_CODE" = "200" ]; then
        PREREL_TAG=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$API_TMP/releases.json" | head -n 1)
        if [ -n "$PREREL_TAG" ]; then
          fail "no stable release yet; latest prerelease is $PREREL_TAG — rerun with NEXUS_VERSION=$PREREL_TAG"
        fi
      fi
      fail "could not find latest stable release (HTTP 404 from $API_BASE/latest)."
    else
      fail "could not query GitHub releases API (HTTP $LATEST_CODE); network failure or host unreachable."
    fi
    rm -rf "$API_TMP"
    trap release_install_lock EXIT
    arm_signal_exits
  fi
  if [ "$PLATFORM_KEY" = "linux-x86_64" ]; then
    ARCHIVE="nexus-linux-x86_64-$VERSION.tar.gz"
    SUMS_ASSET="SHA256SUMS"
  else
    ARCHIVE="nexus-code-$VERSION-$PLATFORM_KEY.tar.gz"
    SUMS_ASSET="$ARCHIVE.sha256"
  fi
  NORMALIZED_VERSION=${VERSION#v}
fi

URL="$BASE/download/$VERSION"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/nexus-install.XXXXXX") || fail "could not create temporary directory."
STAGE=
NEXT=
OLD=
ACTIVATING=0
restore_install() {
  node - "$STAGE" "$VERSION_DIR" "$LINK" "$OLD" "$NEXT" <<'NODE'
const fs = require("node:fs");
const [stage, root, link, old, next] = process.argv.slice(2);
// Use the actual rename results. A signal can arrive before the shell
// records success. Never discard the prior tree if recovery itself fails.
if (stage) {
  if (!fs.existsSync(stage + "/unpack/nexus") && fs.existsSync(root)) {
    fs.renameSync(root, stage + "/rejected");
  }
  if (fs.existsSync(stage + "/previous")) fs.renameSync(stage + "/previous", root);
}
if (next && !fs.existsSync(next)) {
  let current;
  try { current = fs.readlinkSync(link); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  if (current === root + "/bin/nexus" && current !== old) {
    if (old) {
      fs.symlinkSync(old, next);
      fs.renameSync(next, link);
    } else fs.unlinkSync(link);
  }
}
NODE
}
cleanup() {
  trap '' HUP INT TERM
  if [ "$ACTIVATING" = 1 ]; then
    if restore_install; then
      sync
    else
      warn "could not restore the previous installation; retained recovery files in $STAGE"
      STAGE=
    fi
  fi
  if [ -n "$NEXT" ]; then rm -f "$NEXT"; fi
  if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
  rm -rf "$TMP"
}
trap 'cleanup; release_install_lock' EXIT
arm_signal_exits

if [ "$BINARY_MODE" = "1" ]; then
  LOCAL_ARCHIVE=$BINARY_PATH
  ADJACENT_SUMS=$(dirname "$BINARY_PATH")/SHA256SUMS
  if [ -f "$BINARY_PATH.sha256" ]; then
    SHA_PATH="$BINARY_PATH.sha256"
    HAVE_SUM=1
  elif [ -f "$ADJACENT_SUMS" ]; then
    SHA_PATH=$ADJACENT_SUMS
    HAVE_SUM=1
  else
    SHA_PATH=
    HAVE_SUM=0
  fi
else
  section "Downloading $ARCHIVE"
  download "$URL/$ARCHIVE" "$TMP/$ARCHIVE" || fail "download failed for $ARCHIVE."
  download "$URL/$SUMS_ASSET" "$TMP/$SUMS_ASSET" || fail "could not download release checksums."
  LOCAL_ARCHIVE="$TMP/$ARCHIVE"
  SHA_PATH="$TMP/$SUMS_ASSET"
  HAVE_SUM=1
fi

if [ "$HAVE_SUM" = "1" ]; then
  EXPECTED_SHA=$(awk -v a="$ARCHIVE" 'NF == 1 { print $1; exit } { n=$2; sub(/^\*/,"",n); if (n==a) { print $1; exit } }' "$SHA_PATH")
  [ -n "$EXPECTED_SHA" ] || fail "checksum entry for $ARCHIVE is missing."
  if [ "$SHA256_TOOL" = "sha256sum" ]; then
    ACTUAL_SHA=$(sha256sum "$LOCAL_ARCHIVE" | awk '{print $1}')
  else
    ACTUAL_SHA=$(shasum -a 256 "$LOCAL_ARCHIVE" | awk '{print $1}')
  fi
  [ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || fail "SHA-256 verification failed; no installation was changed."
  ARCHIVE_SHA256=$ACTUAL_SHA
  good "Verified SHA-256 checksum"
else
  if [ "$SHA256_TOOL" = "sha256sum" ]; then
    ARCHIVE_SHA256=$(sha256sum "$LOCAL_ARCHIVE" | awk '{print $1}')
  else
    ARCHIVE_SHA256=$(shasum -a 256 "$LOCAL_ARCHIVE" | awk '{print $1}')
  fi
  warn "no SHA256SUMS found next to $ARCHIVE; skipping checksum verification"
fi

if [ "$BINARY_MODE" = "1" ]; then
  note "build provenance attestation skipped in --binary mode."
elif [ "$VERIFY_ATTESTATION" != "0" ] && [ -n "$TRUSTED_GH" ]; then
  if "$TRUSTED_GH" attestation verify "$LOCAL_ARCHIVE" -R "$REPO" >/dev/null 2>&1 && \
     "$TRUSTED_GH" attestation verify "$SHA_PATH" -R "$REPO" >/dev/null 2>&1; then
    good "verified build provenance for $ARCHIVE and its checksum index"
  elif [ "$VERIFY_ATTESTATION" = "1" ]; then
    fail "provenance attestation verification failed for $ARCHIVE or SHA256SUMS."
  else
    warn "build provenance was not verified: $TRUSTED_GH could not verify the attestation (it may need gh auth login); the SHA-256 checksum was verified. Set NEXUS_VERIFY_ATTESTATION=1 to require provenance."
  fi
elif [ "$VERIFY_ATTESTATION" = "auto" ]; then
  warn "build provenance was not verified: no trusted GitHub CLI at /usr/bin/gh or /usr/local/bin/gh; the SHA-256 checksum was verified. Set NEXUS_VERIFY_ATTESTATION=1 to require provenance."
fi

VERSION_DIR="$PREFIX/lib/nexus/$VERSION"
mkdir -p "$PREFIX/lib/nexus" "$BIN_DIR"
if [ -e "$LINK" ] && [ ! -L "$LINK" ]; then
  fail "$LINK exists and is not a symlink; left it unchanged."
fi
if [ -L "$LINK" ]; then
  OLD=$(readlink "$LINK")
  case "$OLD" in "$PREFIX/lib/nexus/"*) ;; *) fail "$LINK points outside the Nexus installation; left it unchanged." ;; esac
fi

# A checksum tool checks listed rows only. Match the managed uninstaller's
# complete file inventory before trusting either the candidate or a cached copy.
check_inventory() {
  node - "$1" "$2" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [root, mode] = process.argv.slice(2);
const manifest = "MANIFEST.sha256";
const provenance = ".provenance.json";
const reject = () => process.exit(1);
if (!fs.lstatSync(root).isDirectory()) reject();
const files = new Set();
function visit(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(name);
    else if (entry.isFile()) files.add(name);
    else reject(); // Release packages contain regular files and directories only.
  }
}
visit("");
if (!files.delete(manifest)) reject();
if (mode === "reuse") {
  if (!files.delete(provenance)) reject();
} else if (fs.existsSync(path.join(root, provenance))) reject();
const rows = fs.readFileSync(path.join(root, manifest), "utf8").split(/\r?\n/);
for (const row of rows) {
  if (!row) continue;
  const match = row.match(/^[0-9a-f]{64} [ *](.+)$/i);
  if (!match) reject();
  const name = match[1].replace(/^\.\//, "");
  // Exact membership rejects escapes, aliases, duplicate and reserved rows.
  if (name.includes("\\") || !files.delete(name)) reject();
}
if (files.size) reject();
NODE
}

# Only an installer-owned tree may be reused or repaired. A damaged tree
# can be a subset of the incoming package, never a container for other data.
owned_install() {
  node - "$VERSION_DIR" "$PREFIX" "$LINK" "$VERSION" "$1" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [root, prefix, link, version, candidate] = process.argv.slice(2);
const reject = () => process.exit(1);
if (!fs.lstatSync(root).isDirectory()) reject();
const provenance = path.join(root, ".provenance.json");
if (!fs.lstatSync(provenance).isFile() || fs.lstatSync(provenance).nlink !== 1) reject();
const record = JSON.parse(fs.readFileSync(provenance, "utf8"));
if (record.formatVersion !== 1 || record.product !== "nexus-code" ||
    !["installer", "upgrade"].includes(record.method) || record.managed !== true ||
    record.prefix !== prefix || record.installedPath !== root ||
    record.version !== version || record.binPath !== link ||
    !/^[0-9a-f]{64}$/.test(record.archiveSha256)) reject();
  // These are metadata checks on the provenance record (fields, file type and
  // link count); they do not cryptographically authenticate the record.
  // When repairing an existing tree, require prior ownership evidence for any
  // installed file whose path is also present in the incoming archive: a row
  // in the installed manifest or byte-identical content. An incoming path by
  // itself never proves the installed file is installer-owned.
  if (candidate) {
    const owned = new Set();
    try {
      for (const row of fs.readFileSync(path.join(root, "MANIFEST.sha256"), "utf8").split(/\r?\n/)) {
        const match = row.match(/^[0-9a-f]{64} [ *](.+)$/i);
        if (match) owned.add(match[1].replace(/^\.\//, ""));
      }
    } catch {}
    const sameContent = (a, b) => {
      try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
    };
    function check(dir) {
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const name = path.join(dir, entry.name);
        if (name === ".provenance.json") continue;
        const expected = fs.lstatSync(path.join(candidate, name));
        if (entry.isDirectory() && expected.isDirectory()) { check(name); continue; }
        if (!entry.isFile() || !expected.isFile()) reject();
        if (name === "MANIFEST.sha256") continue;
        if (!owned.has(name) && !sameContent(path.join(root, name), path.join(candidate, name))) reject();
      }
    }
    check("");
  }
NODE
}

if [ -e "$VERSION_DIR" ] || [ -L "$VERSION_DIR" ]; then
  owned_install "" 2>/dev/null || fail "cannot establish ownership of $VERSION_DIR; left it unchanged."
fi

NEEDS_EXTRACT=1
if [ -d "$VERSION_DIR" ] && [ "$FORCE" != "1" ]; then
  if [ -x "$VERSION_DIR/bin/nexus" ] && \
     [ -x "$VERSION_DIR/lib/core/harness-core" ] && \
     [ -x "$VERSION_DIR/lib/core/nexus-tui" ] && \
     [ "$(cat "$VERSION_DIR/VERSION" 2>/dev/null || true)" = "$VERSION" ]; then
    if check_inventory "$VERSION_DIR" reuse; then
      if [ "$SHA256_TOOL" = "sha256sum" ]; then
        if (cd "$VERSION_DIR" && sha256sum --check --status MANIFEST.sha256 2>/dev/null); then
          NEEDS_EXTRACT=0
        fi
      else
        if (cd "$VERSION_DIR" && shasum -a 256 --check --status MANIFEST.sha256 2>/dev/null); then
          NEEDS_EXTRACT=0
        fi
      fi
      if [ "$NEEDS_EXTRACT" = "0" ]; then
        if ! node - "$VERSION_DIR/.provenance.json" "$ARCHIVE_SHA256" <<'NODE'
const fs = require("node:fs");
const [file, archiveSha256] = process.argv.slice(2);
try {
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  if (record.archiveSha256 !== archiveSha256) process.exit(1);
} catch { process.exit(1); }
NODE
        then
          NEEDS_EXTRACT=1
        fi
      fi
    fi
  fi
fi

if [ "$NEEDS_EXTRACT" = "1" ]; then
  STAGE=$(mktemp -d "$PREFIX/lib/nexus/.install.XXXXXX") || fail "cannot stage the package beside its destination."
  mkdir "$STAGE/unpack"
  tar -xzf "$LOCAL_ARCHIVE" -C "$STAGE/unpack" || fail "archive extraction failed."
  PACKAGE="$STAGE/unpack/nexus"
  [ -x "$PACKAGE/bin/nexus" ] && [ -x "$PACKAGE/lib/core/harness-core" ] && [ -x "$PACKAGE/lib/core/nexus-tui" ] && [ "$(cat "$PACKAGE/VERSION" 2>/dev/null || true)" = "$VERSION" ] || fail "release archive is incomplete or has a mismatched version."
  check_inventory "$PACKAGE" candidate || fail "release archive is missing a complete, valid manifest."
  if [ "$SHA256_TOOL" = "sha256sum" ]; then
    (cd "$PACKAGE" && sha256sum --check --status MANIFEST.sha256) || fail "release archive failed manifest checksum verification."
  else
    (cd "$PACKAGE" && shasum -a 256 --check --status MANIFEST.sha256) || fail "release archive failed manifest checksum verification."
  fi
  PACKAGE_VERSION_OUTPUT=$("$PACKAGE/bin/nexus" --version 2>&1) || fail "release binary failed its pre-install self-test."
  PACKAGE_VERSION_REPORTED=$(printf '%s\n' "$PACKAGE_VERSION_OUTPUT" | sed -n '1s/[[:space:]].*$//p')
  [ "$PACKAGE_VERSION_REPORTED" = "$NORMALIZED_VERSION" ] || fail "release binary reported version '$PACKAGE_VERSION_REPORTED' instead of '$NORMALIZED_VERSION' during self-test."
  if [ -f "$PACKAGE/compatibility.json" ]; then
    node - "$PACKAGE/compatibility.json" "$VERSION" "$ARCHIVE" "$PLATFORM_KEY" "$PLATFORM_OS" "$PLATFORM_ARCH" <<'NODE' || fail "release compatibility metadata is invalid or mismatched."
const fs = require("node:fs");
const [file, version, archive, platformKey, platformOs, platformArch] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(file, "utf8"));
const asset = data.platforms?.[platformKey];
const identities = { "linux-x86_64": ["linux", "x86_64"], "linux-arm64": ["linux", "arm64"], "macos-arm64": ["darwin", "arm64"] };
const platformsValid = data.platforms && typeof data.platforms === "object" &&
  Object.keys(data.platforms).length > 0 && Object.entries(data.platforms).every(([key, entry]) => {
    const identity = Object.hasOwn(identities, key) && identities[key];
    return identity && entry && entry.os === identity[0] && entry.arch === identity[1] &&
      [`nexus-${entry.os}-${entry.arch}-v${data.version}.tar.gz`, `nexus-code-v${data.version}-${key}.tar.gz`].includes(entry.archive) &&
      (entry.libc === undefined || (typeof entry.libc === "string" && entry.libc.trim().length > 0)) &&
      (entry.sha256 === undefined || (typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/i.test(entry.sha256)));
  });
const compatible = data.schemaVersion === 1 && data.product === "nexus-code" && platformsValid &&
  data.version === version.replace(/^v/, "") &&
  typeof data.revision === "string" && /^[a-f0-9]{7,64}$/i.test(data.revision) &&
  typeof data.builtAt === "string" && !Number.isNaN(Date.parse(data.builtAt)) &&
  asset?.archive === archive && asset.os === platformOs && asset.arch === platformArch &&
  (asset.libc === undefined || (typeof asset.libc === "string" && asset.libc.trim().length > 0)) &&
  ["cli", "core", "tui", "harness"].every(name => data.components?.[name] === data.version) &&
  data.compatibility && Number.isSafeInteger(data.compatibility.configSchemaVersion) &&
  Number.isSafeInteger(data.compatibility.stateSchemaVersion) &&
  Number.isSafeInteger(data.compatibility.minSupportedConfigVersion) &&
  Number.isSafeInteger(data.compatibility.minSupportedStateVersion) &&
  ["configSchemaVersion", "stateSchemaVersion", "minSupportedConfigVersion", "minSupportedStateVersion"].every(k => data.compatibility[k] >= 0) &&
  data.compatibility.minSupportedConfigVersion <= data.compatibility.configSchemaVersion &&
  data.compatibility.minSupportedStateVersion <= data.compatibility.stateSchemaVersion;
if (!compatible) process.exit(1);
NODE
  fi
  if [ -e "$VERSION_DIR" ] || [ -L "$VERSION_DIR" ]; then
    owned_install "$PACKAGE" 2>/dev/null || fail "cannot establish ownership of all contents of $VERSION_DIR; left it unchanged."
  fi
  node - "$PACKAGE/compatibility.json" "$VERSION" "$PREFIX" "$VERSION_DIR" "$LINK" "$ARCHIVE" "$ARCHIVE_SHA256" "$PACKAGE/.provenance.json" <<'NODE'
const fs = require("node:fs");
const [metadataPath, version, prefix, installedPath, binPath, archive, archiveSha256, output] = process.argv.slice(2);
let metadata = null;
try { metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")); } catch {}
const record = {
  formatVersion: 1,
  method: "installer",
  product: "nexus-code",
  version,
  ...(metadata?.revision ? { revision: metadata.revision } : {}),
  ...(metadata?.builtAt ? { builtAt: metadata.builtAt } : {}),
  prefix,
  installedPath,
  binPath,
  managed: true,
  archive,
  archiveSha256,
};
fs.writeFileSync(output, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
fs.chmodSync(output, 0o644);
NODE
  # Flush package data and provenance before activation. Keep the old
  # tree under the private staging directory until the real launcher works.
  sync
  ACTIVATING=1
  if [ -d "$VERSION_DIR" ]; then
    mv "$VERSION_DIR" "$STAGE/previous"
    sync
  fi
  mv "$PACKAGE" "$VERSION_DIR"
  sync
fi
ACTIVATING=1
NEXT="$BIN_DIR/.nexus-link.$LOCK_TOKEN"
ln -s "$VERSION_DIR/bin/nexus" "$NEXT"
mv -f "$NEXT" "$LINK"
sync
VERSION_OUTPUT=$("$LINK" --version) || fail "installed launcher failed its version check."
[ "$(printf '%s\n' "$VERSION_OUTPUT" | sed -n '1s/[[:space:]].*$//p')" = "$NORMALIZED_VERSION" ] || fail "installed launcher reported a different version."
ACTIVATING=0
good "Installed Nexus Code $VERSION in $VERSION_DIR"

# INS-1: PATH setup is opt-in. Default prints a hint and writes nothing.
case ":$PATH:" in *":$BIN_DIR:"*) note "PATH already includes $BIN_DIR" ;; *) modify_path ;; esac
if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ -n "${GITHUB_PATH:-}" ]; then
  printf '%s\n' "$BIN_DIR" >> "$GITHUB_PATH"
fi
# Report a missing or blocked sandbox now rather than at the first session, and offer to fix it. The same system
# directories Nexus trusts are checked. These are the only steps that can use sudo, and each runs only after an explicit yes.
sandbox_as_root="sudo "
if [ "$(id -u)" -eq 0 ]; then sandbox_as_root=; fi
# Ask only a person at a terminal who can run the commands. Under `curl | sh` stdin is this script, so the answer and
# the commands' input come from /dev/tty.
sandbox_can_ask() {
  [ -z "${CI:-}" ] && [ -t 2 ] && (: </dev/tty) 2>/dev/null && { [ -z "$sandbox_as_root" ] || command -v sudo >/dev/null 2>&1; }
}
sandbox_confirm() {
  printf '  %s [y/N] ' "$1" >&2
  answer=
  read -r answer </dev/tty || printf '\n' >&2
  case "$answer" in y|Y|yes|Yes|YES) return 0 ;; *) return 1 ;; esac
}
sandbox_find() {
  sandbox_bwrap=
  for d in /usr/bin /bin /usr/sbin /sbin; do
    if [ -x "$d/bwrap" ]; then sandbox_bwrap=$d/bwrap; return 0; fi
  done
  return 1
}
offer_sandbox_install() {
  if sandbox_find; then return 0; fi
  warn "Bubblewrap (bwrap) is not installed. It is the default sandbox; without it, v1.4.2 and later start only with --sandbox docker or --sandbox none."
  if command -v apt-get >/dev/null 2>&1; then sandbox_cmd="${sandbox_as_root}apt-get update && ${sandbox_as_root}apt-get install -y bubblewrap"
  elif command -v dnf >/dev/null 2>&1; then sandbox_cmd="${sandbox_as_root}dnf install -y bubblewrap"
  elif command -v pacman >/dev/null 2>&1; then sandbox_cmd="${sandbox_as_root}pacman -S bubblewrap"
  elif command -v zypper >/dev/null 2>&1; then sandbox_cmd="${sandbox_as_root}zypper install bubblewrap"
  else note "Install the bubblewrap package with your package manager."; return 0
  fi
  if ! sandbox_can_ask; then note "Install it: $sandbox_cmd"; return 0; fi
  if ! sandbox_confirm "Install it now? This runs: $sandbox_cmd"; then note "Not installed. To install it later: $sandbox_cmd"; return 0; fi
  # Nexus itself is already installed, so a failure here is reported and does not fail the installer.
  # The package manager asks its own question and its exit status may not show a no, so look for bwrap itself.
  if sh -c "$sandbox_cmd" </dev/tty >&2 && sandbox_find; then good "Installed Bubblewrap"
  else warn "Bubblewrap was not installed. To try again: $sandbox_cmd"
  fi
}
# Whether bwrap can create a sandbox here; it prints why not. A bwrap that is stuck, or ignores the first signal, is killed
# so that it cannot hold up the installer. offer_sandbox_profile checks that `timeout` exists.
# `</dev/null`: under `curl | sh`, stdin is the rest of this script.
sandbox_probe() {
  LC_ALL=C timeout -k 2 10 "$sandbox_bwrap" --ro-bind / / --unshare-user --unshare-net true 2>&1 </dev/null
}
# Ubuntu 23.10 and newer let AppArmor refuse an installed bwrap. Offer the profile Ubuntu ships for it, with the steps
# `nexus doctor` prints (cli/src/sandbox_guidance.ts, which explains the `sed`). Any other failure is left to `nexus doctor`.
offer_sandbox_profile() {
  sandbox_find || return 0
  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] || return 0
  command -v timeout >/dev/null 2>&1 || return 0
  # This may run as root, so run only what Nexus itself would: a root-owned file that no one else can write.
  [ -n "$(find -L "$sandbox_bwrap" -prune -type f -user 0 ! -perm -020 ! -perm -002 2>/dev/null)" ] || return 0
  if sandbox_error=$(sandbox_probe); then return 0; fi
  case "$sandbox_error" in
    *[Pp]"ermission denied"*|*[Oo]"peration not permitted"*|*[Nn]"o permissions"*) ;;
    *) return 0 ;;
  esac
  warn "Bubblewrap is installed, but it was denied permission to create a sandbox, most likely by AppArmor. Until that is fixed, sessions start only with --sandbox docker or --sandbox none."
  # A profile that is already there may be the administrator's own: load it, never replace it.
  if [ -e /etc/apparmor.d/bwrap-userns-restrict ]; then
    note "A profile file for it is already there. This command loads that file, without changing it:"
    sandbox_cmd="${sandbox_as_root}apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict"
  elif command -v apt-get >/dev/null 2>&1; then
    note "These commands load the AppArmor profile Ubuntu ships for it, with one fix from newer Ubuntu releases:"
    # Prepared under a name AppArmor ignores, then moved with `-n`: a profile that appears in the meantime is loaded as it is.
    # Some versions of `mv` call that a failure, hence the `test`.
    sandbox_cmd="${sandbox_as_root}apt-get update &&
${sandbox_as_root}apt-get install -y apparmor-profiles &&
${sandbox_as_root}install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/.bwrap-userns-restrict.new &&
${sandbox_as_root}sed -i '/mediate_deleted/!s/flags=(/flags=(mediate_deleted,/' /etc/apparmor.d/.bwrap-userns-restrict.new &&
{ ${sandbox_as_root}mv -n /etc/apparmor.d/.bwrap-userns-restrict.new /etc/apparmor.d/bwrap-userns-restrict || test -e /etc/apparmor.d/bwrap-userns-restrict; } &&
${sandbox_as_root}apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict"
  else
    note "Load an AppArmor profile that lets bwrap create user namespaces. Your distribution's AppArmor documentation says how."
    return 0
  fi
  printf '%s\n' "$sandbox_cmd" | sed 's/^/    /' >&2
  note "The profile applies to every program that uses Bubblewrap, such as Flatpak. Other programs stay restricted as they are now."
  if ! sandbox_can_ask; then return 0; fi
  if ! sandbox_confirm "Run this now?"; then note "These commands were not run. 'nexus doctor' prints them again."; return 0; fi
  sandbox_failed=
  sh -c "$sandbox_cmd" </dev/tty >&2 || sandbox_failed=1
  if sandbox_error=$(sandbox_probe); then good "Bubblewrap can create sandboxes now"
  elif [ -n "$sandbox_failed" ]; then warn "One of these commands failed, so Bubblewrap is still blocked. The error is above; commands after it were not run. 'nexus doctor' prints the steps that are left."
  else warn "The commands ran, but Bubblewrap still cannot create a sandbox ($(printf '%s\n' "${sandbox_error:-bwrap did not answer}" | sed 1q)). Run 'nexus doctor' to see what to do."
  fi
}
if [ "$PLATFORM_OS" = linux ]; then
  # Nexus is in place: do not hold the install lock while waiting for an answer.
  release_install_lock
  offer_sandbox_install
  offer_sandbox_profile
fi
note "Run 'nexus doctor' to check the setup, then 'nexus' to start."
printf '%s\n' "$VERSION_OUTPUT"
