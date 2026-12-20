# Markdown rules resolution, prompt projection and /rules inspection

Base `99473804681a899c2646213e5bb4fd6a972385d1` (release/v1.4.2 after GOAL2). Implementation `6bdddc34773a6f969fbc0cce6cbf55c1633fba01`; review follow-up `c10e5ebc56808e72d5e9f70a4ed5542d285e2885`; startup follow-up `a2fd6668d01695da8ace0d8bdaba2a5922326f5d`; CI follow-up `b55ad1ea0346f76d5de0d551e4024c3f84834c92`.

This slice completes the bounded Markdown-rules path over the already-landed RULES1a/b/c discovery, import and scope modules:

- `cli/src/rules/config.ts` reads a bounded, rules-only `[rules]` table from operator `nexus.toml` and, only for trusted workspaces, project `nexus.toml`. It validates `instruction_files` (AGENTS.md first, 1-8 literal basenames), `max_bytes` (1-262144) and `max_tokens` (1-32768), rejects unknown/duplicate/malformed/oversize input with field/source diagnostics, ignores unrelated tables, rejects project symlinks, and resolves defaults -> operator -> trusted project -> explicit operator flags. A project can narrow the instruction allowlist and tighten limits but cannot expand or raise them. `buildConfig` attaches the effective `HarnessConfig.rules` and the CLI accepts `--rules-max-bytes`/`--rules-max-tokens`.
- `cli/src/rules/projection.ts` resolves one deterministic projection: discovery (global, project, modular `.nexus/rules`, subpath ancestors, ignored local override), trust-gated file reads (untrusted workspaces never read project files), module-only YAML frontmatter parsing, `@path` import containment/refusal reporting, injection scanning/fencing, stage/path/ancestor selection, per-source status, and byte/token budgeting. Active high-priority sources allocate first and render low-to-high precedence. Advisory prose is truncated only at balanced paragraph boundaries with an explicit omitted-byte marker; injection-fenced and mandatory unscoped always blocks are omitted whole rather than splitting wrappers or silently truncating invariants, and a mandatory overflow sets `contextLimitReached`/`blocksCertification` with a warning. Rules receive at most 20% of supplied remaining input capacity, bounded by the configured token/byte ceilings.
- `cli/src/startup_trust.ts` now builds the system-prompt rules section through the resolver. Global guidance may apply without project trust, project/module/subpath/local content stays fenced as untrusted repository data, and untrusted workspaces with no global rules keep the previous null behavior.
- `cli/src/rules/command.ts` and `cli/src/slash/rules_commands.ts` add read-only `/rules`, `/rules list [--json]`, `/rules show <id>` and `/rules explain <relative-path> [--stage dev|test|release] [--json]` through the shared slash router (REPL and sidecar/TUI catalogue). Output is content-free and sanitized (no rule bodies, commands in JSON, home paths or absolute workspace paths), reports warnings and check obligations without evaluating approval or executing any command, and is allowed in read-only contexts without blocking a running turn.
- Existing `getProjectRules` remains the legacy facade for callers that have not moved; module frontmatter and scoped selection apply to the new resolver path.

## Independent review follow-up

`c10e5ebc5` addresses Antigravity's findings on `45b5af5be`:

- `readBoundedToml` opens with `O_NOFOLLOW` when symlinks are not allowed and always with `O_NONBLOCK`, then verifies the opened descriptor's `isFile()` plus `(dev, ino)` matches the lstat/stat identity before reading. A FIFO or swapped path fails closed without blocking.
- `HarnessConfig.rules` and `readOnly` now reach `trustedProjectRules` from `agent.ts`, so `--rules-max-bytes`/`--rules-max-tokens` bound the system prompt; `/rules` forwards `config.rules` and computes trust with the same `readOnly` flag as `buildConfig`.
- Projection allocation accounts for the 2-byte `\n\n` separator between blocks in both byte and token budgets; the final overflow fallback checks actual `blocksBytes`/`blocksTokens` and a multi-block exact-boundary regression test covers the one-byte-under case.
- Minor findings: new test files are registered in `UNIT_FILES` for T0 diff coverage and the `/rules explain` target is redacted in display output.

`a2fd6668d` addresses the second independent review on `2c5e8b548`:

- Startup resolution returns a typed decision (`resolveTrustedProjectRules`) carrying `contextLimitReached`/warnings; `agent.ts` throws `RulesContextLimitError` (`RULES_CONTEXT_LIMIT`) before inference when mandatory rules cannot fit, even when the warning itself is larger than the tiny rules budget.
- `agent.ts` computes available input capacity from the active context limit minus completion and tool-response reserves and passes it to the resolver, so the 20% context-relative rules ceiling applies at startup.
- Projection generation includes effective import digests and the expanded body digest, so editing only an `@import` file advances the generation/content identity. Regression tests cover tiny-budget startup overflow, small-context 20% enforcement, and import-only generation changes.

`b55ad1ea0` addresses CI integration found on that push: `--rules-max-bytes`/`--rules-max-tokens` are registered in `GLOBAL_VALUE_OPTIONS` for the evaluator CLI parser, the new rules test imports the leak guard and the agent constructor releases its native bridge/clients when system-prompt construction throws (including `RULES_CONTEXT_LIMIT`), and the GOAL2 changed-HEAD fixture uses distinct byte lengths across attempts to avoid the Git stat-cache race. Validation on the final head: `npx --prefix cli tsc --noEmit -p cli/tsconfig.json`, `npm --prefix cli run build`, `make lint`, `check_no_new_any.mjs`, `check_sdk_first.mjs` and `check_critical_complexity.ts` exit 0; rules + startup + eval/leak suites pass 373/373 on Node 24 and 367/367 on Node 22 (leak_guard is run on Node 24).

## Validation

Run at `a2fd6668d` with throwaway `HOME` and `TMPDIR`:

- Node 24.21.0, `cd cli && node --import tsx --test test/rules_config.test.ts test/rules_resolution.test.ts test/rules_discovery.test.ts test/rules_imports.test.ts test/rules_scope.test.ts test/project_rules_imports.test.ts test/startup_trust_prompt.test.ts`: 352 passed, 0 failed.
- Node 22.22.2, same command: 352 passed, 0 failed.
- `test/config.test.ts`, `test/operator_config_startup.test.ts` and `test/context_discovery.test.ts`: 33 passed after a transient startup-spawn timeout was rerun alone (8/8 passed in isolation).
- `npx --prefix cli tsc --noEmit -p cli/tsconfig.json`, `npm --prefix cli run build`: exit 0.
- `node cli/scripts/check_no_new_any.mjs --base origin/release/v1.4.2`, `node cli/scripts/check_sdk_first.mjs --base origin/release/v1.4.2` and `cli/scripts/check_critical_complexity.ts`: exit 0.
- `make lint`: exit 0 (Rust sources unchanged).

## Scope notes

This slice covers RULES1 rules-only configuration/trust/import confinement/ordering/accounting, RULES2 module frontmatter/path-stage selection/bounded prompt projection, and the RULES4 `/rules` inspection command shared with the TUI sidecar catalogue. Receipt-binding and mandatory execution of YAML `verify` checks (RULES3), `/init --preview`/`--rules` manifest scaffolding, sidecar `session.state` rules summary and the Ratatui inspector row remain follow-up RULES3/RULES4 slices; check obligations are surfaced as metadata and never executed by discovery or inspection.
