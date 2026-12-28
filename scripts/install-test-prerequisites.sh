#!/usr/bin/env bash
# Tools the test suite needs on a Linux CI job. A test that lacks one skips, so a missing tool fails here instead,
# and NEXUS_LSP_REQUIRE turns an unusable language server into a test failure.
# zsh, fish and python3-pytest come from the job's apt step. Everything else is pinned (as in lsp-real-servers.yml)
# and installed under RUNNER_TEMP, except the Rust component, which goes to the rustup home in use. Go and npm keep
# their caches where they are configured to.
set -euo pipefail

prefix="${RUNNER_TEMP:?}/test-tools"
mkdir -p "$prefix/bin"

npm install --global --prefix "$prefix" --no-audit --no-fund typescript@5.6.3 typescript-language-server@4.3.4 pyright@1.1.390

for attempt in 1 2 3; do
  GOBIN="$prefix/bin" GOTOOLCHAIN=go1.27.4 go install golang.org/x/tools/gopls@v0.24.0 && break
  [ "$attempt" = 3 ] && exit 1
  sleep 15
done

# The real binary, not the rustup proxy: the tests run outside this repository, where the proxy picks another toolchain.
rustup toolchain install 1.95.0 --profile minimal --component rust-analyzer
ln -sfn "$(rustup which --toolchain 1.95.0 rust-analyzer)" "$prefix/bin/rust-analyzer"

export PATH="$prefix/bin:$PATH"
for tool in typescript-language-server pyright-langserver gopls rust-analyzer zsh fish; do
  command -v "$tool" >/dev/null || { echo "::error::test prerequisite missing: $tool"; exit 1; }
done
python3 -m pytest --version

echo "$prefix/bin" >> "$GITHUB_PATH"
{
  echo "NEXUS_LSP_REQUIRE=typescript,python,go,rust"
  # The rustup proxies find their toolchains through these; the tests' throwaway HOME hides the defaults.
  echo "RUSTUP_HOME=$(rustup show home)"
  echo "CARGO_HOME=${CARGO_HOME:-$HOME/.cargo}"
} >> "$GITHUB_ENV"
