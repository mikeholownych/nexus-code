# EC-1 offline review dispositions

These findings concern offline qualification helpers. Mutation IDs refer to
`scripts/mutation/registry.json` and their exact named tests in
`cli/test/ec1_boundary_mutation_invariants.test.ts`. They do not establish
provider runtime enforcement.

| Review | Source revision | Reproduction and cause | Correction and regression |
|---|---|---|---|
| [5073621963](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5073621963) | `4c7c9741` | Return a promise from synchronous close. Its result was discarded. | Reject asynchronous cleanup in the synchronous checker, C22, C26. |
| [5073621971](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5073621971) | `4c7c9741` | Put an unsupported dialect in a nested schema resource. Only the root was checked. | Walk schema positions and referenced targets, C23, C24, C39. |
| [5073621982](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5073621982) | `4c7c9741` | Run the documented commands without a disposable home. The instructions omitted isolation. | Document HOME and XDG isolation. Documentation-only finding, no mutation. |
| [5074533713](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5074533713) | `fb10e2fc` | Mismatch a response and return a cleanup promise. Cleanup replaced the mismatch. | Preserve the original failure and observe rejection, C25, C26, C38. |
| [5074533720](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5074533720) | `fb10e2fc` | Resolve a recursive root with a relative ID. The ID was applied twice. | Track resource bases and reject ambiguous IDs, C27, C28. |
| [5076846407](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5076846407) | `4bf09810` | Return a rejected promise from a synchronous invoke. Its rejection was unobserved. | Block synchronous use (C40) and observe rejection (C62). |
| [5076846418](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5076846418) | `c513ccc2` | Reference an intermediate schema with an unsupported dialect. Resolver traversal skipped it. | Inspect original targets before resolving, C24, C39. |
| [5076846425](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5076846425) | `4bf09810` | Fail an asynchronous observation and cleanup together. The prior mutation did not exercise that path. | Add the distinct asynchronous precedence test, C38. |
| [5077224253](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5077224253) | `4bf09810` | Return a rejected promise from the synchronous opener. It was used as a session. | Block synchronous opening (C41), clean up late objects (C42) and observe rejection (C59). |
| [5078492333](https://github.com/mikeholownych/nexus-code/pull/1681#discussion_r5078492333) | `4bf09810` | Resolve an asynchronous opener to a callable with a close method. The object-only guard skipped cleanup. | Accept callable sessions for cleanup, C45. C46 separately checks exactly one late close after timeout in the asynchronous runner. |

The independent source review reproduced the callable leak and identified the
late-open coverage gap. The focused tests also exercise rejection after timeout
without changing the already returned result. A timed-out adapter remains
cleanup-unconfirmed until its own resource owner establishes termination.
The dispositions above describe historical reviews through `4bf09810`.
[CI 52976819540](https://github.com/mikeholownych/nexus-code/actions/runs/52976819540)
tested head `99cf4a2518ef9df223c704a93db0edebbd7ea0bb` at merge candidate
`4c9fd23a842666b3eee8460d9d34ff55d7c75e84`. Later changes require fresh checks.
