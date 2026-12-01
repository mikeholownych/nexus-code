# WP-131-10 package smoke evidence

Measured 2026-11-30 on the exact `release/v1.3.1` source commit `d09a3771fbd092def1d1ed6fbd81a80cd2a684f1`.

## Build and packed contents

- Runtime: Node `v24.11.1`; npm `11.21.3`.
- Installed locked CLI dependencies with `npm ci --ignore-scripts --no-audit --no-fund` under an isolated `HOME`, npm cache, and `/dev/null` user config. Result: 31 packages added.
- `npm --prefix cli run build` exited 0.
- Ran `npm pack --ignore-scripts --json --pack-destination <temporary-directory>` from `cli/`. The package was `@nexus-code-ai/nexus-code@1.3.1`; the tarball was 1,914,379 bytes (8,288,288 unpacked) with 543 entries. It included `dist/index.js` and `dist/lib.js`; all entries were within `dist/`, `README.md`, `LICENSE`, or npm's generated `package.json`. No `eval/`, `core/`, `.github/`, or `docs/` paths were present.
- Tarball SHA-256: `49e5cae6452edaf87ba8a85d1bbb44a14298e9da42d87010035b577df8b8795e`.
- npm emitted its normal `gitignore-fallback` warning because the package has no `.npmignore`; the package `files` allowlist constrained the observed contents as above.

## Install smoke

- Installed that local tarball into a fresh temporary directory with `npm install --ignore-scripts --no-audit --no-fund <tarball>`. An offline attempt first stopped with `ENOTCACHED` because the isolated cache lacked registry metadata. The successful retry used the public npm registry for dependencies, with a fresh `HOME`, `NPM_CONFIG_USERCONFIG=/dev/null`, an empty `NPM_CONFIG_GLOBALCONFIG`, and `NPM_TOKEN`/`NODE_AUTH_TOKEN` removed from the process environment. Result: 21 packages added. No publish was attempted.
- `node ./node_modules/.bin/harness --version` exited 0 and printed `1.3.1 (d09a3771fbd0)`.
- `node ./node_modules/.bin/harness --help` exited 0 and printed CLI usage.

## Disposition and limits

**PASS** for exact-head TypeScript build, package file allowlist inspection, local tarball installation, and basic CLI startup/version/help. No package was published and no provider inference was used. The package commands used `--ignore-scripts`; the build was run explicitly before packing. This does not verify registry publication, npm Trusted Publishing/OIDC, package provenance, Rust core availability, or feature behavior beyond startup/help.

An initial packaging command invoked from the repository root with `npm --prefix cli pack` selected the root package. That temporary artifact was discarded and was not used for this result; the measured CLI pack was run with `cli/` as the working directory. No tracked source or configuration was changed during the experiment.
