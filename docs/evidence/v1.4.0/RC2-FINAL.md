# RC2 final qualification replay

This record supersedes the gate assessment in [RC2 readiness](RC2-READINESS.md). The original failures remain part of the history. The release maintainer owns the decision. G-7 remains **ledger closed, qualification pending**.

## Candidate and method

[Release run 49013817596](https://github.com/mikeholownych/nexus-code/actions/runs/49013817596) succeeded on `1d453eb3032780b283a538012629e8c849e377f1` (annotated tag object `f93dfd5c2345b2b86edf8ad97d30d450767ad278`). The downloaded Linux x86_64 archive SHA-256 was `e3c2b964003bdf6697f0f29f6bc4c4de128db93ce58beb0a57f175f120c478b7`. The compatibility JSON digest was `e543aab8b1e416cc50ca3a28ddf183b6d86dc164b7ea00eb2fd9f239a9394318`. Both passed `sha256sum -c SHA256SUMS`. All 860 inner entries passed `sha256sum --quiet -c MANIFEST.sha256`. The extracted launcher printed `1.4.0-rc.2 (1d453eb30327)` with `--version`.

The Linux replay used a temporary git archive of the tag, locked CLI test dependencies and a link from cli/dist to the extracted lib/cli/dist. Static checks used the tagged source, schemas, fixtures and ledgers. In the disposable test copy, runtime imports from src were redirected to dist, including dynamic imports. The two helpers that clear product variables restored NEXUS_HOME to the extracted package root, as the launcher does. The silent child fixture used the same JavaScript bytes with an .mjs suffix. No package or assertion was modified. Each invocation used fresh HOME and XDG_CONFIG_HOME directories. The scripted provider ran locally without paid inference.

From the temporary cli directory with NEXUS_HOME set, the final command was

```sh
node --import tsx --test --test-concurrency=2 test/{sdk_example,sdk_gate_bypass,sdk_scenario_parity,sdk1*,sdk2*,sidecar_client,nexus_client_lifecycle,nexus_client_turns,sidecar_initialize,acp_mapping,protocol_wire,sdk_parser_fuzz,protocol_schema,protocol_parity,sdk_surface,sdk_bypass_inventory,lib_entry,sdk_first_gate,acp_schema,sandbox_profiles}.test.ts
```

304 tests, 298 passed, 0 failed, 6 native Seatbelt cases skipped on Linux, 193772.833699 ms. Separate `node --import tsx --test test/keychain.test.ts` passed 52/52.

Initial runs were INVALID SETUP. The first runtime group passed 184/191. Five examples returned NOT_ESTABLISHED and a sidecar case returned NOT_REQUIRED with the package root stripped. The silent TypeScript child could not resolve the development loader tsx from the package. The schema and profile group passed 107 with six platform skips. Restoring the launcher environment in the example yielded 48/49 in the focused retry, leaving the loader error. Restoring the sidecar environment and renaming the fixture yielded 45/45 across lifecycle, example and sidecar before the complete rerun.

## Decisions

| Gate | Result | Basis |
|---|---|---|
| E-1 | PASS | Protocol 1 schema, wire samples, Rust commands, ACP verification metadata, resume, usage, receipt and experimental verification tests passed. Compared package lib.js and lib.d.ts to API 2 ledger directly. All 8 runtime and 24 type exports matched. Release package job 150759114744 passed 441 Rust TUI tests. |
| E-2 | PASS | The example suite passed 8/8 including the documentation check and a mismatched-receipt stub. The packaged client and sidecar used a scripted gateway and trusted verifier to check receipt binding, usage presence and absence, verification refusal and chain verdict. No live-provider claim. |
| E-3 | PASS | SDK-7 covered absent, throwing, rejecting, non-approve and timed-out handlers, late approval, denial on wire, no allow-always and no public raw send. |
| E-4 | PASS | Child exit, missing hello, negotiation, unknown and busy resume, socket refusal, experimental gating, engine selection and missing-engine refusal passed. macOS selection was tested as policy on Linux. |
| E-5 | PASS | Both SDK-7 hostile suites passed against the packaged client and protocol server, including saved-session authority and verification-file protection. These are the repository G-3 tests. No separate held-out evaluation is claimed. |
| E-6 | NOT READY | All six NF-11 scenarios passed (approval, denial, sandbox denial, verdict, cancel, resume). Inventory and TypeScript parser properties passed. The remaining second-review gap is below. |
| E-7 | PASS | Packaged private flag, guard and dry-run refusal passed. No npm publish. |
| E-8 | PASS | RC2 compatibility policy and private reporting setting as recorded in RC2 readiness. |
| E-9 | PASS | Source documentation and CI example, with residual limits corrected in #1315. |
| E-10 | CLOSED by owner | Linux Bubblewrap proxy-only enforcement (#1306, #1309) and seccomp (#1307) accepted with [focused evidence](S2_PROXY_QUALIFICATION.md). External eight-ecosystem lockfile, T4 fault injection and multi-distro OS qualification move to v1.4.1 under [the scope decision](../../v1.4.0/SECURITY_SCOPE.md). No fail-open path or partial surface is authorized. |
| E-11 | PASS | The complete schema command/event table and client export checks passed. Inspected both client prototypes, shipped declarations, protocol schema and integrator docs. Resume is present. Session list/fork, gate status, pre-execution decisions, outputSchema and image input are absent from the public contract. ACP remains experimental pending Zed and JetBrains AI Assistant. |

## Control evidence and promotion

Main CI 49012343430 passed SDK-first, new-any, changed-line coverage, macOS, and Rust fuzz compilation. Native workflow 49010431427 jobs 150747982322 and 150747982699 passed real Secret Service and Keychain storage, retrieval, deletion and migration. Their checkout 9978cf98ccb3d9c6f5c1f386f0a712ffefd30ce3 and RC2 share tree 79c6dd2f6c83aab70020a676f7eb28fc9a403a6f.

GOV-1 remains open under SDK §11.1.6. PR #1309 had no completed second review at 95c25716620382b319100d229ac185b94fb17b18. The admin merge exception allowed landing. It supplied no independent review.

The preflight `node scripts/check-version-only-diff.mjs v1.4.0-rc.2 HEAD` on release head a6be83d44a2acd7132c3acd58d40fefb4084c8e2 rejected the parent relationship. Changes from #1314 and #1315 already include workflow, inventory, test and documentation changes. A version bump on that branch cannot be a direct child of RC2. A new candidate incorporating these changes can establish a new baseline. No stable tag was created.

In a disposable RC2 source archive with isolated Cargo output, cargo-fuzz 0.13.2 ran `cargo +nightly-2026-12-10 fuzz run <target> -- -max_total_time=60` from core. Cargo updated the temporary fuzz lockfile's local harness-core entry from 1.3.2 to 1.4.0-rc.2. Each process exited 0 after 61 seconds. unified_diff completed 795,106 executions, safe_path 414,583 and patch_file 74,108. These bounded source runs complement the replay of packaged TypeScript parsers.
