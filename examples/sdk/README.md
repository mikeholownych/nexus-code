# NexusClient SDK Example

`sdk.mjs` demonstrates the high-level `NexusClient` API exposed by `cli/src/lib.ts`:

1. Connects to the Nexus sidecar (`client.connect()`).
2. Runs a task (`client.runTask(...)`) with an `authoritativeVerifier` (`node --test`) and strict per-call `onApproval` (configured verifier only; model-declared verifiers are denied; no allow-always path).
3. Reads the sidecar evidence receipt (`client.receipt()`) and confirms `TaskResult.receiptId` matches the recorded validation receipt (`null` / `none` when unverified).
4. Prints `usage` only when the provider reported usage on the turn.
5. When `NEXUS_EXPERIMENTAL=1` is set, opts into experimental capabilities and prints the explicit `client.verifyReceiptChain()` verdict.
6. Exits `0` only when `result.outcome === "VERIFIED"` and `TaskResult.receiptId` matches the recorded validation receipt.

```bash
# Against a checkout after `npm --prefix cli run build`
NEXUS_LIB="$PWD/cli/dist/lib.js" node examples/sdk/sdk.mjs

# Enable experimental receipt-chain verification
NEXUS_LIB="$PWD/cli/dist/lib.js" NEXUS_EXPERIMENTAL=1 node examples/sdk/sdk.mjs
```

Environment variables:
- `NEXUS_LIB`: path to the built library entry point (`cli/dist/lib.js`), defaults to importing `local-code-harness`.
- `NEXUS_ENDPOINT`: inference endpoint URL passed to `NexusClientOptions.endpoint`.
- `NEXUS_MODEL`: model identifier passed to `NexusClientOptions.model`.
- `NEXUS_EXPERIMENTAL`: set to `1` to enable experimental `verifyReceiptChain()` probing (adds `--record-flight` so the session records a chained `.flightlog`).
- `NEXUS_ARGS`: extra sidecar flags passed in `NexusClientOptions.extraArgs`.
