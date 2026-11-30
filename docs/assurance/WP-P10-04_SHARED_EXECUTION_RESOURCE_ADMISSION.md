# WP-P10-04: Shared operation CPU and memory reservations

## Scope

This slice extends the existing `SharedResourceAdmission` boundary to coordinate declared execution-resource estimates
across durable operation runners that share one Nexus credential home and local admission directory.

Each active operation unit holds one weighted lease containing both `cpuMilli` and `memoryBytes`. Admission reads and
updates the active lease set under the existing per-resource kernel guard, so concurrent processes cannot reserve the
same remaining capacity. A work unit with no declared `executionResources` reserves the full operator capacity; this
keeps legacy and otherwise unmeasured work exclusive while it runs. A temporary aggregate shortage leaves the unit
unstarted and enters the operation's existing wait path. A request that cannot fit even when the resource is otherwise
idle fails before dispatch. The lease is released after the executor result is persisted, including cancellation and
provider-admission failure paths. A later admission reconciles stale metadata after process death by probing the
kernel-owned lease guard.

## Operator settings

- `NEXUS_MAX_SHARED_OPERATION_CPU_MILLI`: positive safe integer; defaults to `os.availableParallelism() * 1000`.
- `NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES`: positive safe integer; defaults to Node's reported constrained memory
  when it is a safe positive integer, otherwise `os.totalmem()`.

These are operator settings, not workspace operation-spec fields. An operation's `executionResources` can consume only
the configured shared capacity; it cannot raise that capacity. Active operations that declare different capacities
for the same shared admission store fail closed until the active leases end.

## Evidence

- Source baseline: release `4b9c90740cdab7d0643c4f3b43b52e0b17c71333`.
- Implementation references at this branch revision: `cli/src/core/shared_resource_admission.ts:40-68,251-341` and `cli/src/core/operation_runner.ts:152-172,483-518`.
- Focused tests: `test_home="$(mktemp -d)"; HOME="$test_home" XDG_CONFIG_HOME="$test_home/.config" TMPDIR=/var/tmp node --import tsx --test test/operation_resource_admission.test.ts` — **24/24 passed**, Node 24.11.1.
- `npm run build` — passed, including both TypeScript builds and generated CLI data.
- `git diff --check` — passed.
- Cross-process weighted admission test proves concurrent processes cannot overbook the shared CPU/memory vector.
- Process-crash test proves the next admission can reclaim the abandoned weighted lease.
- Operation-runner tests prove temporary shortage leaves work unstarted, an impossible request does not reach the executor, provider-slot denial releases weighted capacity, and ordinary completion releases it.

## Limits

The lease bounds declared reservations, not measured CPU time or resident memory. It does not install cgroups or other OS
quotas. A task can exceed its declaration; non-Nexus processes and older Nexus binaries are outside this boundary. The
default memory value may reflect host memory when the OS or Node runtime cannot report a process limit; operators running
inside a constrained environment should set `NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES` to that environment's actual
budget. A process that terminates while an untracked child continues may release the operation lease before that child
exits; process cleanup and unknown-side-effect recovery remain separate P10-02/P10-04 work.

This branch-level evidence is not hosted CI, a release qualification, or an independent review. The repository remains
single-maintainer; no independent approval is claimed or required by this slice.
