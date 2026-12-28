# Named worktrees

`nexus worktree` (and `/worktree` inside a session) manages named git worktrees: one directory per branch, so several
tasks can run side by side without disturbing your checkout. It is a native subset of the ideas in
[Worktrunk](https://worktrunk.dev) (a separate Rust CLI by its own authors); Nexus does not bundle, call or copy it.

The speculative `nexus run --worktree` task worktrees (`nexus/<task-id>` under `.nexus/worktrees/`) are unchanged, and
`/worktree status`, a bare `/worktree merge` and `/worktree discard` still act on them. `/worktree merge ^` (or `merge <target>`, or `merge` with any option) is the named merge described below; run it from inside the named worktree.

## Commands

```
nexus worktree switch -c feature/login          # create branch + worktree from the default branch
nexus worktree switch feature/login             # print/refresh the worktree of an existing branch
nexus worktree list --json                      # dirty, ahead/behind, integrated, age (schema 1)
nexus worktree path feature/login
nexus worktree remove feature/login
nexus worktree copy-ignored --to feature/login --dry-run
nexus worktree merge                            # from inside the worktree: squash, rebase, fast-forward, clean up
nexus worktree prune --dry-run --min-age 1d
```

On macOS, Seatbelt grants access to the linked checkout. When the main repository is outside the profile’s existing read grants, a command inside the sandbox cannot read its Git configuration or worktree registry. For the current branch and commit, use `/worktree list --json` in the Nexus session, or `nexus worktree list --json` from the host in the linked checkout. Read `branch` and `head` from the item with `current: true`. This also works in a speculative task worktree and in read-only mode.

Shortcuts work wherever a branch is accepted: `^` the default branch, `@` the branch of the current worktree, `-` the
branch that was active before the last `switch`. A worktree path is accepted too.

`remove` refuses a worktree with changes, untracked or ignored files (`--force` overrides), a branch that is not merged
into the default branch (`--delete-unmerged` overrides), the main checkout, the worktree you are standing in, a locked
worktree and a speculative task worktree (unless `--force`).

For a merge, all four placements below select worktree `D`. You can replace
`-w` with `--workspace` in any of them. Policy matchers should handle all eight forms.

```text
nexus -w D worktree merge
nexus worktree -w D merge
nexus worktree merge -w D
nexus worktree merge --no-verify-receipt -w D --reason r
```

The last line illustrates parsing only. Its one-character reason fails the
three-character minimum before confirmation.

## Running a task in a named worktree

`nexus run --worktree-branch feature/login "task"` (also on `nexus repl` and `nexus live`) runs the task inside the named worktree
for that branch, creating it from the default branch when it does not exist and reusing it when it does. It has the same
sandbox requirement as `--worktree`. The branch must not be the one checked out in the primary checkout (`--worktree-branch main`
is refused: running there would not be isolated). Unlike the ephemeral task worktree, a named worktree is never auto-merged or
discarded: when the task ends it stays, later runs and follow-up `repl`/`live` prompts in the same session continue inside it, and a
passing verifier run inside it records the verification that `nexus worktree merge` needs. After an in-session merge
of that branch removes the worktree, a later turn in a session still started with `--worktree-branch` creates the branch
again (it is created when missing). The
task state records a binding of kind `named` (binding version 1); builds that predate it ignore the kind and cannot merge or discard
it, because their paths are derived from `nexus/<task-id>`.

## Shared build caches

`switch -c` copies the files that are both git-ignored and matched by the source checkout's `.worktreeinclude` (gitignore
syntax, for example `target/` or `node_modules/`) into the new worktree; `--no-copy` skips it. `copy-ignored` does the same on
demand (`--from`/`--to` default to the main checkout and the current worktree). Existing files are kept unless `--force`.
Copies use a reflink where the file system has one, keep modification times so incremental builds do not restart, and
stop with an error beyond 50,000 files or 4 GiB (under `switch -c`, a warning: the worktree is still created). `.git`, `.nexus`, `.entire`, nested worktrees and Python virtualenvs
(absolute paths) are never copied, and a symbolic link is copied only if its real target (resolved through other links, not just
as text) is inside the tree. `--force` never overwrites a file that is tracked in the destination (it is reported and skipped).
Every file is staged under `.nexus-copy-<pid>-<id>.tmp` in its directory and moved into place, so a killed run never leaves a
truncated file under its real name; the next run removes leftovers whose owner process is gone (a running copy's staging file is never touched), including those in the destination root. Nothing is written at or below a submodule or a nested repository
of the destination, and a destination file where a source directory would go skips that subtree with a report. `--dry-run` runs the same checks as the
real run (kept files, tracked files, a symbolic link or directory in the way), so its counts match. Hard links, including pnpm
store links, are copied as ordinary files: the bytes are counted per file and can reach the size limit sooner than the disk use
suggests. `--all-ignored` copies every
ignored file and can therefore carry secrets such as `.env` into each worktree; it is never the default.

## Merge and prune

Use lowercase CLI subcommands and aliases, including `merge` and `rm`. The interactive `/worktree` command still accepts mixed case.

When verification is missing, the CLI requires both stdin and stderr to be terminals for a waiver. Check the displayed branch, commit and target, then type exactly `waive`. Redirected input, EOF or any other answer stops the merge. A matching receipt takes precedence and skips the prompt. For unattended merges, record a passing verification through a Nexus session in the worktree. Plain Git outside Nexus records no Nexus waiver.

A merge stops before backup when a staged path differs from both HEAD and the proposed working tree. Commit that staged version separately or reconcile the two versions first. A verification waiver does not override this check. Rebase replays apparent cherry-picks so that whitespace differences can produce a conflict. If the target already contains the exact change, Git can drop the empty commit.

A terminal check cannot establish who typed the answer. A harness with a pseudo-terminal can supply input, and a process with the operator's rights can create a terminal.

`merge [target]` (default: the default branch) commits uncommitted changes with a deterministic message (or `-m`), squashes
the branch to one commit (`--no-squash` keeps them), rebases onto the target (`--no-rebase` skips it), fast-forwards the
target (never a merge commit) and removes the worktree and branch (`--no-remove` keeps them). The target's worktree must be
clean. The state being merged (HEAD, plus uncommitted work) needs a recorded passing verification: a Nexus session records one
when its deliverable-bound verifier passes inside that worktree (the verifier must be the configured `--authoritative-verifier` or an independent one, never a discovered generic command), keyed by branch, head and tree and authenticated with an HMAC-SHA256 under `~/.config/nexus/receipt.key` (mode 0600; the sandbox does not mount `~/.config/nexus`). Receipts only resist sandboxed sessions: an unsandboxed process running as you can read that key, or create one, and sign its own receipt. A row with no mac, or a mac that does not match that key, does not authorise a merge, so a later edit or commit
The receipt also names a composite proof, stored under the common Git directory in `nexus/proofs/` and covered by the
signature. It lists the commit and tree, the rules in effect, every check with its exit code, output digest and whether
all of its output was read, and each mandatory review with the candidate it read. `merge` reads it back and refuses with
`proof_invalid` when it is missing, altered or incomplete. A pass whose output could not be read to the end earns no
receipt. Receipts recorded before proofs existed name none and stay valid for their exact state.
If recording or merge reports that the key is invalid or unavailable, inspect it with `stat -c '%a %n' ~/.config/nexus/receipt.key` (Linux) or `stat -f '%Lp %N' ~/.config/nexus/receipt.key` (macOS). A valid existing key is mode `600`; preserve its contents and repair only permissions with `chmod 600 ~/.config/nexus/receipt.key`, then rerun the configured verifier. If the key contents are malformed, do not replace it silently: stop and preserve the existing key for operator recovery. No receipt is issued while the key remains invalid. Without a valid receipt, merge refuses unless you pass `--no-verify-receipt --reason "why"`; the waiver (branch, head,
reason) is recorded in the registry. A session that starts in a worktree that already holds uncommitted work (or one that cannot be certified, such as one with a nested repository or a missing or replaced `.git`; judged where the session starts, so its own later verified work does not count) verifies as usual, but its baseline came from files the agent may have rewritten, so no receipt is issued and that merge needs the waiver. `--ai-message` asks your configured model (`nexus worktree merge` takes the endpoint from your operator settings, never from a `.env` inside the worktree; a session's `/worktree merge` uses the settings the session started with) for the commit message instead: it receives the diffstat and a diff of what will be
committed, capped at 20,000 characters and redacted, labelled as untrusted data; the reply is validated (at most 100
characters for the subject line, no control, C1 or bidi-override characters) and redacted; body lines shaped like commit trailers or release directives (`Release-As: ...`, `Co-Authored-By: ...`, `BREAKING CHANGE`) are dropped, and so is any ordinary line that happens to look like one. Any failure or a 30 second timeout falls
back with a note to the deterministic message, and an explicit `-m` always wins. No external command is run. Before history is rewritten the branch, including swept-in working-tree changes, is saved to
`refs/nexus-backup/<name>-<hash>`: one flat ref per branch, where `<name>` is the branch name with every character outside
`A-Za-z0-9._-` turned into `-` (at most 40 characters) and `<hash>` is the first 12 hex digits of the SHA-1 of the
branch name, so `foo` and `foo/bar` never collide (Git cannot hold both as refs). Find yours with
`git for-each-ref refs/nexus-backup`. Tracked Nexus state under `.nexus/` is left out of both the backup and the automatic commit, as `/commit` does. A submodule is backed up as its recorded commit only, so a worktree whose submodule holds a commit that is on no remote branch is kept after the merge (its objects live in the worktree and would go with it); push it, then run `remove`. `--no-squash` with merge commits in the branch and a moved target is refused, because a plain rebase would drop edits only the merge commits carry. The source branch is merged as `refs/heads/<branch>`, never as a same-named tag. A rebase conflict stops the
command and leaves the rebase open in the worktree. Ignored leftovers (build caches) are deleted with the worktree after
a successful merge, but never while tracked, staged, untracked or submodule changes remain: then the worktree is kept
and the command says so. When `merge` removes the worktree an interactive session (`/worktree merge ^` in the REPL or the TUI) is standing in, the session moves to the worktree of the branch it was merged into and its checkpoints and session saves keep working.

Patch-ID matches alone cannot authorize removal. Git ignores whitespace in those comparisons, including indentation and spaces inside strings. Automatic branch deletion verifies both the checked branch and the integration target in one Git transaction. If the target moves after checkout removal, inspect the retained branch before retrying.

`prune` removes worktrees whose HEAD is already integrated into the default branch (same commit, ancestor, empty diff,
or identical tree), that have no changes or untracked files, and that were last touched longer ago than
`--min-age` (default `1d`). It never touches the main checkout, the worktree you are in, locked worktrees or speculative
task worktrees; worktrees holding ignored files are kept unless `--discard-ignored`; `--limit` bounds one run (default 100). `--discard-ignored` removes ignored files only: tracked, staged and untracked changes are checked again under the removal lock, so an edit made while prune waited keeps the worktree. Worktrees whose directory was deleted by hand are judged too: a detached one is cleared only if its HEAD is integrated and old enough (its administrative HEAD may be the only reference to its commits), a branch one always (the branch stays), and only the selected entries are cleared, never every stale one at once.

## Reviews by other tools

Nexus alone decides whether a merge is eligible. An external security layer
such as HOL Guard can require an additional human review before the waiver.
Its approval cannot substitute for a passing verification or the interactive
CLI waiver. A pseudo-terminal can supply confirmation input, so tools that
control a terminal should review waiver requests too.

## Where worktrees go

By default under `<repo>/.nexus/worktrees/<branch>` (branch names are sanitised for the file system). A sibling layout
(`../<repo>.<branch>`) is opt-in through one line in your own `~/.config/nexus/config.json`; a file inside a repository
can never change it:

```json
{ "version": 1, "worktree": { "layout": "sibling" } }
```

`worktree.pathTemplate` accepts `{{ repo_path }}`, `{{ repo }}`, `{{ owner }}`, `{{ branch }}` and the filters
`sanitize`, `hash_port`, `codename`. A rendered path outside the layout's directory is refused unless
`worktree.allowOutside` is `true`.

## Safety

* Every Git call goes through one helper: replace objects, hooks (`core.hooksPath` and configured hooks), fsmonitor and
  external transport helpers are switched off; branch names and paths follow `--end-of-options`.
* Git hooks never run while Nexus creates or removes a worktree.
* The agent can write its worktree, including its `.git` pointer. Nexus refuses (with "not a trusted worktree") to run Git
  in a worktree whose `.git` leads anywhere the agent could have planted, whose `.git` was replaced or deleted, or that
  holds a repository nested inside it. A custom layout whose main repository is neither an ancestor of the worktree, nor
  the repository named by the worktree's own name beside it (`<repo>.<branch>`), nor one this process has already opened
  is not recognised when its `.git` was deleted or replaced: use the default or sibling layout where the agent runs
  unattended, or run a Nexus command from the main checkout first.
* A modification that Git's own index or configuration hides (`--assume-unchanged`, `--skip-worktree`,
  `core.fileMode=false`) is in no commit and no backup. `merge` (with or without a receipt or a waiver), `remove` and
  `prune` refuse a worktree that holds one; `remove --force` discards it knowingly.
* The repository is found from `git rev-parse --git-common-dir`, so commands behave the same inside any linked worktree.
* Created worktrees are recorded in `<git-common-dir>/nexus/worktrees.json` (64 KiB cap, no symbolic links).
* Human-readable output (the `list` table, messages, errors) passes branch names and paths through the secret
  redactor and shows your home as `~`. Machine output is printed exactly as Git has it: `path` (so `cd "$(nexus
  worktree path feature/x)"` works) and `list --json`. Treat `--json` output as you would `git worktree list`.
* Read-only mode (`--read-only`, `/mode read-only`) allows only `list` and `path`.

## Locking, stale and detached worktrees, and limits

* **One lock, two minutes of patience.** `switch`, `remove` and every registry write take `<git-common-dir>/nexus/worktrees.lock`.
  `switch` holds it across the whole checkout and `remove` across the whole removal (worktree directory, branch, registry
  record), so a second command waits up to two minutes and then fails with "locked by another process; retry" having
  changed nothing.
* **When a lock is taken over.** Only when the process id written in it no longer exists on this host, or the file is
  older than ten minutes (a lock whose pid cannot be read, because its holder died before writing it, is taken over after 30 seconds). A live holder is never displaced
  sooner, however long its checkout runs. Takeovers are serialised through a kernel-owned
  guard (`worktrees.lock.reclaim`, an `flock` that Nexus never deletes), and the lock is judged again under it and deleted
  only if it is still the same file, so two waiters cannot both reclaim it and a lock another process has just taken is
  not removed. Without the `flock` utility a stale lock is reported with its path instead of being taken. A holder in another PID namespace (a container,
  `unshare`) has a pid that does not exist here and is therefore read as gone; run Nexus commands on one repository from
  one namespace, or rely on the ten-minute rule alone.
* **A commit that lands during removal is not lost.** After the checks and just before `git worktree remove`, `HEAD` is
  read again. If it moved and the new commit is not integrated into the default branch, nothing is removed and the
  command says to run it again; a branch is deleted only while it still points at the commit that was checked. A
  detached worktree is first put on a temporary branch `nexus-removed/<id>`, so a commit that lands after that check
  advances the branch instead of vanishing with the worktree; the branch is deleted again unless it moved, in which case
  the command names it. The protected commit is the one verified under the lock: if `HEAD` differs right after the switch, the
  branch is kept with the new commit and nothing is removed. A guard branch (`nexus-removed/<id>`) that already exists is never reused, moved or deleted: removal refuses
  before changing anything and prints the branch, its commit and the commands to inspect (`git log`) and delete
  (`git branch -D`) it. `git switch` is not atomic with a concurrent `git commit`, so after the switch the `HEAD` reflog
  is checked as well: a commit that is in the reflog but not on the branch keeps the worktree and the branch and removes
  nothing. If the detached HEAD cannot be restored after a refused removal, the message names the branch and how to
  undo it. What was read before waiting for the lock is re-read under it: a worktree that changed
  meanwhile (a stale registration recreated by `switch`, for example) is not removed.
* **Deleted and detached worktrees.** A worktree whose directory was deleted by hand is listed as prunable. `remove`
  accepts its absolute path (a detached one has no branch name) and drops that one registration, never the other stale
  ones. A worktree is removed only if its `.git` file (absolute, or relative as Git writes with
  `worktree.useRelativePaths`) leads to its own entry under `<git-common-dir>/worktrees/` and that entry points back at
  the same `.git` file.
* **A damaged registry is kept.** If `worktrees.json` does not parse, the next change renames it to
  `worktrees.json.corrupt-<time>` and starts a new one, so `previous` and per-branch variables can be recovered by hand.
  `list` shows a warning while it is damaged. `-` and `^` are checked like a typed branch name; names that begin with
  `refs/` or are pseudo-refs (`HEAD`, `FETCH_HEAD`, `ORIG_HEAD`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`) are refused.
* **Trusted configuration.** Status checks run with Git's configuration as it is: hooks, fsmonitor and external transports
  are pinned off, but `.git/config`, your user config and the system config are trusted like Git itself trusts them, so a
  `filter.<name>.clean` command configured there still runs when `git status` compares content (a repository cannot add
  one by itself: `.gitattributes` only names a filter, it cannot define its command).
* **Limit: separate git directories.** A repository whose git directory is not `<checkout>/.git`
  (`git init --separate-git-dir`) is refused by `nexus worktree`: Git records no path from that directory back to the main
  checkout, so the anchor cannot be found from a linked worktree. `nexus run --worktree` there stores its task worktrees
  under the checkout it runs in.

## Inspect a verification record

Run `nexus worktree gate-status --json` inside a linked worktree, or
`nexus worktree gate-status feature/example --json` from the main checkout.
The command is available in read-only mode. It checks the branch, current
commit, working tree and signature without creating a receipt key. A successful
query can report `valid: false`. Check the JSON result before relying on it.

A match establishes that the receipt gate passes at the time of the check.
Other merge checks still apply, and merge checks the state again.
