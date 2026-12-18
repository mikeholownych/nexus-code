# DM1 Git policy and legacy state writers

Base `da4ac8588`. Policy and tests at `0bde99b18`. This work covers preview and verification. It does not authorize, publish or stage memory changes.

In a disposable repository, start with the wildcard, the two nested exceptions and the documented block. Running `ensureGitExclude` on the base changed the winning pattern for facts from `!/memory/facts.jsonl` to `.nexus/` in Git metadata. The visibility assertion exited 1. The same probe on the patched code retained the exception and exited 0.

A second control preloaded the legacy metadata rule and replaced the recursive root rule with the documented six lines. Git 2.43 still excluded the ancestor. The optional operator preview inserts `!/.nexus/` before `/.nexus/*` to open only the root directory. The nested guard remains in place. No metadata edit is required.

On Linux with throwaway homes, Node 22.24.0 and 24.11.1 each passed 12/12 manual Git scenarios, 10/10 preview assertions and 9/9 invalid input refusals, exit 0. Cross legacy initialization present or absent with recursive, anchored or absent root rules and LF or CRLF. After applying the preview in the fixture, initialize usage, flight and worktree exclusion. Check exact visible paths, tracked facts, tracked then removed working state, a symlink and a conflicting deeper ignore. The regression cases live in `cli/test/flight_exclude.test.ts` and `cli/test/git_exclude.test.ts`.

The CLI build, Rust workspace test compilation, strict all-target Clippy and debug binary build exited 0. Full execution awaits the suite claim. No installed, remote or cross-platform qualification is implied.

The session writer must still enforce trust, bind approval to current bytes, perform atomic publication and verify the actual destination under lock. The read-only check covers Git policy and selected paths. It cannot certify arbitrary runtime filenames or guarantee a future write. Use private state on refusal.
