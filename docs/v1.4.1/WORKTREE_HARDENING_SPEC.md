# Worktree merge hardening: v1.4.1 spec

**Status:** proposed for v1.4.1; owner review on the PR that adds it.<br>
**Owner:** worktree and verification track (security-boundary lane: `cli/src/worktrunk/**`)<br>
**Related:** [`PLAN.md`](PLAN.md), [`GUARD_INTEGRATION_SPEC.md`](GUARD_INTEGRATION_SPEC.md), [`../WORKTREES.md`](../WORKTREES.md), [`../v1.4.0/SDK.md`](../v1.4.0/SDK.md)

**Evidence base.** Every line reference below was checked on `release/v1.4.1` at `5986c1e2` (2026-12-13). The code under `cli/src` and `core/src` there is identical to the `v1.4.0` tag (`83c62d7a`).

## 1. Why

`nexus worktree merge` refuses to merge without a recorded passing verification for the exact branch, head and tree. v1.4.0 also signs each record with the operator receipt key (`cli/src/worktrunk/verification.ts`, `RECEIPT_MAC_VERSION`). A sandboxed agent therefore cannot forge a record.

That leaves one way to merge without verification: the waiver `--no-verify-receipt --reason "why"`. The waiver is meant for people, but nothing restricts it to people.

| # | Finding on v1.4.0 | Evidence |
| --- | --- | --- |
| W1 | Any caller can use the waiver, including an agent's shell tool, because it needs only a reason of 3 or more characters. `nexus operation waive-verification`, the other waiver, requires an interactive terminal and the typed word `waive`. | `cli/src/worktrunk/merge.ts` L184–192; `cli/src/operation_cli.ts` L689–695 |
| W2 | Subcommand case is ignored. `canonical()` lowercases its input, so `nexus worktree MERGE` runs a merge. Any exact-match policy over command text misses it, including Nexus's own `command_rules.json` prefixes and HOL Guard's command extensions. | `cli/src/worktrunk/command.ts` L54–58, L111 |
| W3 | Where `-w/--workspace` may appear on `nexus worktree` is not pinned by a test. Commander parses it with `allowUnknownOption()`, and the worktree parser rejects unknown options itself. | `cli/src/index.ts` (`program.command("worktree")`); `cli/src/worktrunk/command.ts` `parse()` |

`runWorktreeCommand` has three callers: the CLI (`cli/src/index.ts`, the `worktree` action), the REPL slash command (`cli/src/repl.ts` L1226), and the sidecar and TUI slash command (`cli/src/slash/workspace_commands.ts` L345). The slash commands are typed by an operator, so the changes below apply to the CLI path only.

## 2. Changes

### P1 — The CLI waiver requires a person at a terminal (Must)

**Behaviour.** When `nexus worktree merge` is run from the CLI and needs the waiver, because no matching verification record exists and `--no-verify-receipt` was given, Nexus now does the following, in order:

1. It runs all the existing checks unchanged: a reason of 3 or more characters, the conflict check, and the target check. The waiver is still checked before anything changes.
2. It refuses unless both `process.stdin.isTTY` and `process.stderr.isTTY` are true. Message: `Confirm the merge waiver from an interactive terminal.` Exit status 1, and nothing is changed.
3. It prompts on stderr: `Merge <branch> at <head12> into <target> without a verification record? Type waive to confirm.` It refuses unless the answer is exactly `waive`. Message: `Merge waiver was not confirmed.`
4. It records the waiver as it does today, in the registry's `waivers` and in the merge notes.

When a matching verification record exists, `--no-verify-receipt` is ignored, exactly as on v1.4.0. No prompt appears, and scripts that merge verified work keep working.

**Where the code goes.** The CLI action in `cli/src/index.ts` passes an `interactiveWaiver` callback in the `RunContext`. `resolveMergeContext` calls it only on the waiver path. The REPL and slash callers pass nothing, so their existing operator path is unchanged. `runWorktreeCommand` itself never reads a terminal, which keeps it testable and keeps the sidecar free of terminal I/O.

**Limits (state them in `docs/WORKTREES.md`).**

- A process that runs outside the sandbox with the user's rights can fake a terminal, for example with `script`. This is the same limit that `docs/HOOKS.md` records for `nexus hooks approve`. P1 stops a tool call that simply runs the command, not a hostile process with the operator's rights.
- A harness whose shell tool runs in a pseudo-terminal (PTY) passes the TTY check. The typed `waive` still has to come from that harness's input. HOL Guard's `command.nexus-code` extension keeps reviewing the waiver for that case, as defense in depth.

**Compatibility.** This is a breaking change for scripts that use the waiver without a terminal. Record it under "Changed" in `CHANGELOG.md`, with the migration: record a verification instead (run the verifier through a Nexus session in the worktree), or merge with plain git outside Nexus, which leaves no Nexus waiver record. No flag or environment variable re-enables the non-interactive waiver, because any such switch is one an agent can set. *Open question for the owner (WH-Q1):* is there a supported unattended use of the waiver, such as CI, that needs another route? If so, it has to be an operator-held credential, not a flag.

**Tests** (`cli/test/worktree_merge_waiver_tty.test.ts`, throwaway `HOME`, invented branch names):

- A non-TTY waiver is refused, the repository head and the registry are byte-identical before and after, and no waiver record is added.
- A TTY waiver with the wrong word is refused, with nothing changed. Use an injected `interactiveWaiver` that answers `yes`.
- A TTY waiver with `waive` merges and records the reason.
- A verified merge with `--no-verify-receipt` merges with no prompt.
- The slash path (`runWorktreeCommand` without the callback) keeps v1.4.0 behaviour.

### P2 — Exact lowercase subcommands on the CLI (Must)

**Behaviour.** On the CLI path, `nexus worktree` matches subcommands and aliases (`rm`) exactly, in lowercase only. `nexus worktree MERGE` and `nexus worktree Merge` fail with the existing `unknown subcommand` error and change nothing. The slash gates (`firstWord()`, `isReadOnlyWorktreeArgs()`, and the REPL and slash callers) keep lowercasing, because an operator types those.

**Where the code goes.** `canonical(sub, { exactCase })`. `runWorktreeCommand` and `runWorktreeCommandAsync` take the mode from `RunContext` (`caseSensitive: true` from `cli/src/index.ts`, absent elsewhere). Update the comment on `canonical()` (L53). Today it says that matching is case-insensitive, and that the slash gates lowercase their input while the CLI does not.

**Why exact match is the right fix.** Exact matching is what downstream policy assumes: `command_rules.json` prefixes, HOL Guard's command matchers (which compare subcommands exactly), and any reviewer reading a log. Making the parser stricter removes the mismatch for all of them at once. Teaching every matcher to fold case would not.

**Tests** (`cli/test/worktree_subcommand_case.test.ts`): `MERGE`, `Merge`, `RM` and `List` are refused on the CLI path and change nothing. The same words are accepted on the slash path. `merge` and `rm` are accepted on both.

### P3 — Pin where `-w/--workspace` is accepted (Should)

**Behaviour.** No change. A test records what the parser accepts today, so that matchers and docs rely on evidence:

- `nexus -w D worktree merge`
- `nexus worktree -w D merge`
- `nexus worktree merge -w D`
- `nexus worktree merge --no-verify-receipt -w D --reason r`

For each form, the test records whether it is accepted and which directory is used. If a form is accepted but ignores `-w`, the test fails with a message naming the form, and the fix goes in the same PR.

**Test:** `cli/test/worktree_workspace_option_placement.test.ts`.

### P4 — Record the authority split in `docs/WORKTREES.md` (Could)

Add a short section, "Reviews by other tools". Nexus alone decides whether a merge is eligible. A security layer such as HOL Guard's `command.nexus-code` extension may add a human review step before the waiver runs, but it never makes a merge eligible. P1's terminal requirement and its limits belong in the same section.

## 3. Threat statement (security-boundary lane)

- **What an attacker controls:** the model's tool calls in a session, and any non-interactive command text run through a harness's shell tool, including subcommand case and option order.
- **What changes:** P1 forbids a non-interactive caller from waiving verification. P2 forbids case variants that slip past exact-match policy. Neither change can make a refused merge succeed.
- **How it fails:** an unreadable terminal, EOF on the prompt or a wrong word refuses the merge before anything changes. A missing `interactiveWaiver` callback on the CLI path is a programming error, and it refuses the waiver.

## 4. Done when

- [ ] P1 and P2 are implemented with the tests above, all passing under the required checks `test-matrix (22)`, `test-matrix (24)` and `linux-x86_64`.
- [ ] `docs/WORKTREES.md` and `CHANGELOG.md` are updated in the same PR.
- [ ] The P3 test is merged, and its recorded forms are quoted in `docs/WORKTREES.md`.
- [ ] Installed check after v1.4.1 ships: the released build refuses `nexus worktree merge --no-verify-receipt --reason test` with stdin redirected from `/dev/null`, and refuses `nexus worktree MERGE`. Record the exact version and date on the PR.
