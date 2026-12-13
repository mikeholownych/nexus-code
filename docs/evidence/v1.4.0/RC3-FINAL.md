# v1.4.0-rc.3 qualification record

**E-6 PASS (owner-scoped)** under the owner's independent review disposition. This closes the outstanding review row in the [RC2 replay](RC2-FINAL.md). The RC3 archive still needs verification after tagging. G-7 remains **ledger closed, qualification pending**.

## Review of #1309

Codex performed a separate post-merge code and security review of [#1309](https://github.com/mikeholownych/nexus-code/pull/1309) at `95c25716620382b319100d229ac185b94fb17b18` against `34eef3263896580d3121631a9a788767186a10f6`. This was an AI review authorized by the owner. The earlier admin merge supplied no GitHub approval.

The review covered command and worker routing, namespace isolation, proxy environment handling, Unix socket permissions and cleanup, destination policy, DNS pinning, HTTP and CONNECT forwarding, SNI checks, and the changed tests. The files worker stays networkless. The command worker retains network isolation with proxy access. Docker and Seatbelt refuse proxy opt-in. Allowed hosts can receive uploads.

**Finding and resolution.** The default per-user install was hidden by the home mask. The child tried to start the bridge by its host path (cli/src/sandbox.ts lines 1441 and 1519 at the reviewed head). With a fresh home outside the system temporary directory, the official RC2 Linux x86_64 archive (SHA-256 `e3c2b964003bdf6697f0f29f6bc4c4de128db93ce58beb0a57f175f120c478b7`) ran a network-disabled command successfully. Proxy opt-in returned exit 1 with MODULE_NOT_FOUND for sandbox_network_bridge.js. Both controls passed from the checkout.

[Fix #1317](https://github.com/mikeholownych/nexus-code/pull/1317) at `8333b6ded83a7088c583db78fa01914b1ca863ce` mounts only Node and the standalone bridge read-only. Host policy modules load only on the host. The new regression failed before the fix and passed afterward, including the hidden sibling check. A separate RC2 fixture with the two rebuilt modules passed live registry HTTP and HTTPS. No blocking finding remains from this review.

[Manual CodeRabbit review](https://github.com/mikeholownych/nexus-code/pull/1317#issuecomment-7660500034) covered the fix head with no actionable comments after an initial rate limit. Security review workflow 49030085146 reported startup_failure. [PR CI](https://github.com/mikeholownych/nexus-code/actions/runs/49030085140) and [release CI](https://github.com/mikeholownych/nexus-code/actions/runs/49033912821) passed. The merged tree at `2f552bcbc066ac464b21051741b69c3805aa3f86` equals the reviewed tree.

## Linux requalification

The CLI build passed. From cli with isolated HOME and XDG configuration, the following command passed 133 tests with zero failures and six native macOS skips.

```sh
NEXUS_TEST_LIVE_SANDBOX_EGRESS=1 node --import tsx --test test/sandbox_network_{bridge,proxy,allowlist}.test.ts test/sandbox_profiles.test.ts test/verify_sandbox.test.ts test/sandbox_confine.test.ts
```

Direct TCP, IPv6 and UDP returned ENETUNREACH. DNS returned EAI_AGAIN. Direct curl exited 7 and the off-list request exited 22. Both allowlisted registry protocols succeeded. These results supplement the six passing NF-11 scenarios, inventory, parser, native and fuzz evidence in the RC2 replay.

## Release boundary

E-1 through E-5, E-7 through E-9 and E-11 retain their [RC2 evidence](RC2-FINAL.md). E-10 remains closed under the [owner decision](../../v1.4.0/SECURITY_SCOPE.md). The external eight-ecosystem lockfile, T4 fault-injection and multi-distro matrices move to v1.4.1. ACP remains experimental pending Zed and JetBrains AI Assistant. npm stays private.

Verify the official RC3 archive and its inner manifest, installed version, proxy-enabled launch, network isolation and SDK behavior before accepting the candidate. Record post-tag results on the promotion PR to preserve the version-only stable commit.

## Worker test correction during preparation

[CI run 49035365572, attempt 1](https://github.com/mikeholownych/nexus-code/actions/runs/49035365572/attempts/1) failed the Node 24 worker assertion. The loopback probe printed CONNECTED with proxy access enabled. The log did not identify the responding listener. A controlled same-port replay in separate namespaces reproduced CONNECTED with HTTP 400 from the bridge, zero host accepts and a successful direct host control. The original failure's cause remains unconfirmed.

The Linux tests now use a different host loopback address from the bridge and retain the unconfined positive control. An initial local run with an RC2 core and RC3 CLI was invalid setup (empty baseline). With a matching locked RC3 core build, all three focused cases passed. The full worker isolation, network bridge and release workflow parity files passed 45 tests with zero failures and one live registry skip. The change affects tests only.

## E-6 applicability and smoke verification

The [RC3 owner disposition](../../v1.4.0/SECURITY_SCOPE.md#rc3-owner-disposition) supersedes the RC2 GOV-1 status and narrows the applicability of SDK §11.1.6. All unrun external S-2 rows remain NOT RUN and move to v1.4.1. These include the default, corporate and private-registry ecosystem matrices, remaining real-project and evaluator coverage, T4, per-install overhead and platform qualification.

On source `1fd5f9d51c18a5aefb768689dd81cc0c84361b5a`, the [first smoke attempt](https://github.com/mikeholownych/nexus-code/actions/runs/49045588248/attempts/1) returned REGRESSION_FREE on three projects and NOT_ESTABLISHED for Python pytest. The [unchanged retry](https://github.com/mikeholownych/nexus-code/actions/runs/49045588248/attempts/2) returned REGRESSION_FREE on all four. The initial cause is unconfirmed. The command was `node scripts/real_project_smoke.mjs --require-all --json`. A local run at `37bfb78254774a52199f51da586cf64def38f4e0` with a symlinked debug core returned NOT_REQUIRED four times (INVALID SETUP). A local copy of that binary in the expected location passed all four. This is scripted source smoke evidence.

The 133 passing tests above used the tree of `8333b6ded83a7088c583db78fa01914b1ca863ce`. The 45 passing tests used the worker test revision in `37bfb78254774a52199f51da586cf64def38f4e0`. After building the CLI and matching core, the command from cli was `node --import tsx --test test/worker_isolation.test.ts test/sandbox_network_bridge.test.ts test/release_workflow_parity.test.ts`.
