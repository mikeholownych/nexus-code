# WP-P10-04: Per-flight log byte bound

## Control

Each newly written flight log is limited to 64 MiB by default. `NEXUS_MAX_FLIGHT_LOG_BYTES` can lower or raise that limit up to a hard maximum of 512 MiB. Values below 1 KiB or not written as a positive integer use the default; larger values are capped at the hard maximum.

Before appending a sanitized, hash-linked event, `FlightRecorder` checks the current file size and reserves 512 bytes for one payload-free `recording_gap` marker. When the next event will not fit, Nexus appends that marker with reason `size_limit`, stops writing to that flight, and emits the existing recording-degraded warning. Resume recognizes the marker and cannot restart appending. Existing bytes are preserved; old evidence is never truncated to make room.

If the marker itself cannot be written, the warning is the only surviving notice, as with other storage failures. An already oversized legacy log is not shrunk or extended; the marker is written only when it fits under the configured limit. This limit therefore bounds growth from a new log to its configured size, while a legacy oversized file can remain oversized.

## Evidence and limits

- `cli/src/flight.ts`: size is checked at the append boundary, after sanitization and hash-link construction; skipped events do not write caller payloads.
- `cli/test/flight_sanitization.test.ts`: exercises the exact cap, persisted gap, absence of rejected payload, no writes after the cap, no reset after reopening, and no extension of an already oversized legacy log.
- The 64 MiB default is a per-flight safeguard. It is not a total disk quota: many flight logs can still exceed the existing retention target before cleanup runs. Aggregate write-time disk admission and cleanup outside existing lease boundaries remain open in WP-P10-04.
- The size preflight assumes the normal unique flight ID has one writer. Concurrent processes deliberately reusing the same flight ID are not covered by a shared per-file admission lease.

## Reference coding

OpenCode's `packages/util/src/observability/logging.ts:86-108` trims old log content under a concurrent lock. Nexus does not use that truncation approach because its flight logs are hash-chained evidence. The implementation instead preserves prior bytes and records a visible gap before stopping the log. XERJ search results were lexical; the inspected snippet was used as a design comparison, not as proof of Nexus behavior.
