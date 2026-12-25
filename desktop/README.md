# Nexus Desktop

The Desktop workbench provides local and SSH workspaces, a persistent three-zone layout, Monaco editing, file search and revision checked saves, Git review, native terminals and tasks, and language and debug bridges. The agent rail provides scoped sessions, context attachments, action review, change previews and receipt inspection.

Use the activity rail to switch views. Ctrl/Cmd+P opens files, Ctrl/Cmd+Shift+P opens commands, Ctrl/Cmd+S saves the active buffer, Ctrl/Cmd+1 toggles the explorer, and Ctrl/Cmd+` toggles output. Ctrl/Cmd plus or minus changes zoom; Ctrl/Cmd+0 resets it. Drafts are saved locally for recovery. Resolve external conflicts in the editor before saving.

Language and debug tools run on the selected host. Install and expose `typescript-language-server`, `rust-analyzer`, `js-debug-adapter`, or `lldb-dap` on that host as needed. Debug adapter support depends on the installed adapter's stdio protocol. Tasks and tests execute project code after confirmation. Git staging binds selections to the reviewed HEAD and index.
## Agent sessions

Plan and Verify use read-only sessions. Execute requires a qualified host sandbox and reviews each action once. Changing modes can restart the sidecar and restore the saved session. Model discovery runs only on request; a selected route must be reset before switching to a read-only session. Unknown usage and unavailable child details remain labeled as such. Scoped waiver review is available only when an operator enables `approval.scoped_waivers` in system or user policy and the host has a qualified sandbox. A review binds the host, workspace, generation, turn, request and action digest. It expires and can be decided once. The sandbox remains enforced. Stale, cross-workspace and unrecorded decisions are rejected. Decisions are durably audited and their receipt IDs appear in the turn receipt.

Attachments show the saved revision or the unsaved buffer being sent to the selected host. Approval checks the current workspace and target again. Receipt previews retain the reported outcome separately from execution; refreshing the gate checks the current worktree receipt. Export previews contain bounded metadata and omit raw tool output and prompts.

## Development

Use Node 22 or 24 and install the locked dependencies with `npm ci` from this directory. Run `npm run electron:install` to download and verify the platform binary. Run `npm run build`, `npm run lint`, `npm run typecheck` and `npm test`. Launch with `npm start`. Linux builds also require a C compiler for the terminal parent-death guard. On Linux the enforcement tests require Bubblewrap, working user namespaces and OpenSSH server/client tools. The window smoke test requires a graphical display, or `xvfb-run -a npm run smoke` on Linux.

Run tests and probes with a disposable HOME and XDG directories. Preserve the operating system sandbox. The smoke test launches an isolated Electron window and a local host. The SSH integration test uses disposable keys and an ephemeral loopback listener.

## Runtime and packaging

The pins and initial platform floors are in `packaging/baseline.json`. The floors are qualification targets until the installed platform matrix passes. Runtime manifests bind every file to a SHA-256 digest and an Ed25519 signature. The release owner supplies the public trust root and keeps the signing key outside the repository. Never commit private keys or runtime payloads.

The SSH transport test authenticates to a local `sshd` as a dedicated OS account. Run it only in a Linux test job with root and a disposable account whose passwd home is the disposable `NEXUS_DESKTOP_SSH_TEST_HOME`; set `NEXUS_DESKTOP_SSH_TEST_USER` to that account. The fixture sets `PermitUserRC no` and skips with a prerequisite message when an isolated account is unavailable. A throwaway process `HOME` alone does not isolate the server-side account.

Build the CLI and core from the exact source commit on each native target. `npm run build` compiles the Linux Landlock and conflict-safe replacement helpers into `dist/`. For a direct helper build, use `cc -O2 -Wall -Wextra -Werror packaging/linux-helper/landlock.c -o landlock-helper` and `cc -O2 -Wall -Wextra -Werror packaging/linux-helper/file-replace.c -o file-replace`. On Windows publish the helper with `dotnet publish packaging/windows-helper -c Release -r win-x64` or `win-arm64`. The helper creates a kill-on-close job and can launch an AppContainer with no network capabilities. Its workspace and runtime ACLs must already permit the container SID access. Failed probes block execution. No ACL is silently changed.

From the desktop directory, stage each runtime with `node scripts/stage-runtime.mjs` and the following arguments.

- `--target local` on the client target, or `--target linux-x64` or `linux-arm64` on the matching Linux host.
- `--node`, `--core`, `--cli` identify the pinned standalone Node executable, built Rust worker and built CLI directory.
- `--landlock` supplies the Linux helper, or `--helper` supplies the Windows helper.
- `--key` and `--trust` identify the private signing key and matching public key. `--notices` identifies the reviewed Rust and runtime third-party notices. `--source-sha` identifies the full source commit. `--output` must be a new directory.
- On a protected macOS signing host, `--mac-sign-identity` signs nested binaries before manifest hashing. The Electron packaging configuration excludes those already signed runtime files from re-signing.

Copy the local output to `packaging/staged/local` and the public key to `packaging/staged/trust.pem`. On each Linux target use `node scripts/archive-remote.mjs RUNTIME_DIRECTORY OUTPUT_PREFIX` to create the tar, manifest and signature. Place the resulting `linux-x64` and `linux-arm64` files in `packaging/staged/remote`. Run `npm run package` on the native client host. Packaging verifies the signed inputs and never publishes. The native CI workflow uses disposable test keys and produces unsigned test packages. Verify the exact installed artifact, nested signatures, entitlements and teardown on each target. On a protected macOS host, use `scripts/sign-macos.sh` with the app and disk image and the configured notarization profile. The packaging evidence step requires `NEXUS_INSTALLER_SIGNING_KEY`, which must contain the protected installer signing key.

## Trust and recovery

Main owns the native picker, trust prompts, profile store and per-window connection. The renderer receives named operations over a sandboxed preload. Host RPC uses bounded byte frames and scoped identifiers. File reads reject traversal and links. SSH imports only explicit safe fields from a user-selected configuration. Verify the first host fingerprint through a trusted channel. Changed keys block connection until explicitly reset and verified again. Profile removal preserves remote files.

SSH provisioning requires Python 3 and OpenSSL on the remote Linux host. It streams the bundled archive, verifies the signed inventory and activates an immutable generation after a successful handshake. The previous generation is retained and can be verified and reconnected through the rollback action. Activation follows a successful handshake. Each active session uses one SSH stdio connection. Authentication uses the configured identity or SSH agent. Connection cancellation stops the local SSH process and the remote lease expires independently.

Bubblewrap uses separate namespaces and can add Landlock restrictions. The Linux facility probe reports Landlock and unshare availability separately. Seatbelt and Windows AppContainer are probed on their execution hosts. The probe checks allowed writes, denied outside access, descendant inheritance and network denial. Sandbox posture stays blocked when enforcement cannot be observed. Agent execution requires a successful host probe; Windows agent execution remains blocked pending qualified integration.

The source tests and development smoke do not establish signed installed qualification. Native macOS and Windows execution, signing, notarization, remote ARM qualification, and installer upgrade and removal require their respective protected environments.

Native CI verifies signed runtime inventories and installer evidence using disposable test keys, installs or extracts the package, checks the bundled runtime and removes the test installation. Release signing and notarization still require protected credentials.
