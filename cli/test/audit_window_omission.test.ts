// A time-window flight whose source is unhealthy is left out and reported. Only an explicit selection refuses.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AuditExportError, exportAuditBundle } from "../src/audit_export.js";
import { readChainedLogRecords } from "../src/core/audit_bundle.js";
import { FlightRecorder } from "../src/flight.js";
import { check, cleanTemp, exportChecked, savedSubject } from "./helpers/audit_fixture.js";

after(cleanTemp);

test("DR239 a window-selected flight with a source failure is omitted, not a reason to refuse the export", () => {
  const host = savedSubject({ flight: false });
  const id = "flight-gap-window";
  const recorder = new FlightRecorder(host.workspace, id, 2048);
  recorder.startSession({ model: "m", endpoint: "http://localhost", taskPrompt: "test" });
  const log = path.join(host.workspace, ".nexus/flights", id + ".flightlog");
  const firstBytes = fs.readFileSync(log).length;
  recorder.recordTurnStart(1, "x".repeat(4096));
  assert.equal((readChainedLogRecords(fs.readFileSync(log)).records[1] as { type: string }).type, "recording_gap");
  // Saved after the flight, with a creation time well before it, so the flight starts inside the subject's window.
  const subject = savedSubject({ beside: host, id: "task-audit-2", state: { createdAt: new Date(Date.now() - 3_600_000).toISOString() } });

  const out = exportChecked(subject.request({ flightCopyBytes: firstBytes }));
  const left = out.document.omitted.find(o => o.artefact === `flights/${id}.flightlog`);
  assert.ok(left, "the unhealthy flight is reported as omitted");
  assert.match(left.reason, /recording gap/);
  assert.ok(!out.written.manifest.chained_logs.some(l => l.path === `flights/${id}.flightlog`));
  assert.equal(check(out.written.dir).exit, "intact_unsigned");

  let caught: unknown;
  try {
    exportAuditBundle(subject.request({ flights: [id], flightCopyBytes: firstBytes }));
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof AuditExportError, "an explicit selection still refuses");
  assert.match(caught.message, /recording gap/);
});
