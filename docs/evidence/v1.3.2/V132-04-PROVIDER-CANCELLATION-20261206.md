# V132-04 Provider Cancellation Conformance

## Result

**PASS — deterministic client-side cancellation behavior across five stream protocols.** At source commit `e2f30d7579ff767f074ce303919a518eafca17ea` (based on `release/v1.3.2` at `d3f034f4c013dd0edb5d2e48efb77614a10ba928`), the focused test exercised OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Gemini GenerateContent, and Bedrock Converse. Each local fixture delivered one partial text event, waited for the client to emit it, then observed operator cancellation. Every case rejected with `kind=aborted`, `origin=operator`, the expected request ID and partial text; the server observed response closure and exactly one request.

## Reproduction and outcomes

The test requires the repository's CLI dependencies and uses no external provider. In this checkout, `cli/node_modules` was temporarily linked to the existing `/home/mike/nexus-code/cli/node_modules` solely to run checks; that link was removed afterward. Each test command used a throwaway `HOME`.

- Node 24.11.1: `HOME=$(mktemp -d) node --import tsx --test test/provider_cancel_conformance.test.ts` — 5 passed, 0 failed.
- Node 22.23.5: `HOME=$(mktemp -d) NPM_CONFIG_CACHE=$(mktemp -d) npm exec --yes --package=node@22 -- node --import tsx --test test/provider_cancel_conformance.test.ts` — 5 passed, 0 failed.
- Node 24.11.1: `HOME=$(mktemp -d) npm run build` — passed.
- `git diff --check` — passed.

For Bedrock, the test supplies disposable synthetic AWS environment values to sign the loopback request; no real credentials are used. Other fixtures use local HTTP servers and do not contact model providers.

## Limits

This proves that Nexus's client aborts each tested local response stream after cancellation and does not resend the request. It does not prove that a real remote provider stops generation or billing, that the operation-level durable ledger records an unknown outcome correctly, or that cancellation/recovery is safe across process or host loss. Those remain separate V132-02, V132-03, and V132-05 evidence requirements.
