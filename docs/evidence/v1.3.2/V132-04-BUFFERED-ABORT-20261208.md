# V132-04 Buffered-Response Cancellation Regression (2026-12-08)

## Finding and reproduction

- Tested release base: `a650a1b5f783a6c054750135340ccac3722a6403` (tree `c5ffc14ea9743e05e7107056014dbea000cac46d`).
- A local HTTP fixture returned one buffered response containing partial text, a later text event, and valid terminal events. The first token callback synchronously aborted the operator signal.
- Before the fix, the focused test failed: the client emitted both `partial` and `late` even though cancellation had been requested during the first callback. In that run the request still rejected as aborted; the reproduced defect is the extra text escaping after cancellation, not a demonstrated false-success result.
- Exact pre-fix command, from `cli/`: `node --import tsx --test --test-name-pattern='abort during a buffered chunk' test/provider_wire_matrix.test.ts`.
- This is a deterministic loopback fixture. No live model or provider was used.

## Change

The OpenAI Chat and native protocol stream paths now wrap token delivery with a cancellation guard. It checks the operator signal before delivering a token and again immediately after the callback, because that callback can synchronously abort while the parser is processing bytes already returned by one stream read. The normal operator-aborted error unwinds the parser before it can emit later buffered events or accept their terminal event.

The regression covers OpenAI Chat, OpenAI Responses, Anthropic Messages, Gemini, and Bedrock Converse.

## Verification

Source and test changes were made on top of the release base above. Every command used an isolated temporary `HOME` and `XDG_CONFIG_HOME`.

| Command | Runtime | Result |
|---|---|---|
| `node --import tsx --test --test-name-pattern='abort during a buffered response' test/provider_wire_matrix.test.ts` | Node 24.11.1 | PASS, 5/5 protocols |
| `node --import tsx --test test/provider_wire_matrix.test.ts` | Node 24.11.1 | PASS, 168/168 |
| `npx --yes node@22 --import tsx --test test/provider_wire_matrix.test.ts` | Node 22.23.5 | PASS, 168/168 |
| `npm --prefix cli run typecheck` | Node 24.11.1 | PASS |
| `npm --prefix cli run build` | Node 24.11.1 | PASS |
| `git diff --check` | — | PASS |

The source-and-test patch SHA-256 before this evidence file was added was `249f1539abad84c4c991af0ad4985b1a3deb924623aa69e2d666c9fe839844ad`.

## Scope and limits

The test demonstrates that already-buffered output does not escape after the operator cancels from a token callback, across all five stream adapters. It does not measure whether a remote provider stops generation after the connection is closed, and it does not replace the existing durable-operation cancellation tests or live-provider qualification.
