// Flight source-health checks. The unit coverage tier runs this file and not the
// rest of audit_export.test.ts, which also drives Git metadata and is outside that tier.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AuditExportError, exportAuditBundle, type AuditExportRequest } from "../src/audit_export.js";
import { readChainedLogRecords } from "../src/core/audit_bundle.js";
import { verifyChain } from "../src/core/hash_chain.js";
import { FlightRecorder } from "../src/flight.js";
import { bundleTexts, check, cleanTemp, exportChecked, savedSubject } from "./helpers/audit_fixture.js";

after(cleanTemp);

const FLIGHT = "flights/flight-in-window.flightlog";

function refused(request: AuditExportRequest, exit: "usage" | "subject_not_found" | "error", message?: RegExp): AuditExportError {
  let caught: unknown;
  try {
    exportAuditBundle(request);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof AuditExportError, `expected the export to be refused, got ${caught === undefined ? "a bundle" : String(caught)}`);
  assert.equal(caught.exit, exit, caught.message);
  if (message) assert.match(caught.message, message);
  return caught;
}

test("DR239 a bounded prefix cannot hide a real recorder gap or a broken source chain", () => {
  const subject = savedSubject({ flight: false });
  const id = "flight-gap";
  const recorder = new FlightRecorder(subject.workspace, id, 2048);
  recorder.startSession({ model: "m", endpoint: "http://localhost", taskPrompt: "test" });
  const log = path.join(subject.workspace, ".nexus/flights", id + ".flightlog");
  const first = fs.readFileSync(log);
  assert.equal(verifyChain(readChainedLogRecords(first).records).status, "intact");
  recorder.recordTurnStart(1, "x".repeat(4096));
  const records = readChainedLogRecords(fs.readFileSync(log)).records;
  assert.equal(records.length, 2);
  assert.equal((records[1] as { type: string }).type, "recording_gap");
  const full = exportChecked(subject.request({ flights: [id] }));
  const verified = check(full.written.dir);
  assert.equal(verified.exit, "tampered");
  assert.ok(verified.kinds.includes("log_recording_gap_at_export"));
  const bounded = () => subject.request({ flights: [id], flightCopyBytes: first.length });
  refused(bounded(), "error", /recording gap/);

  fs.writeFileSync(log, first);
  new FlightRecorder(subject.workspace, id).recordSessionEnd("healthy", true);
  const good = exportChecked(bounded());
  assert.equal(check(good.written.dir).exit, "intact_unsigned");
  assert.equal(bundleTexts(good.written.dir)["flights/" + id + ".flightlog"], first.toString());
  const bytes = fs.readFileSync(log, "utf8");
  assert.ok(bytes.includes("healthy"));
  fs.writeFileSync(log, bytes.replace("healthy", "altered"));
  refused(bounded(), "error", /broken chain/);
});

test("DR239 an incomplete first record is indeterminate even beside an in-window flight", () => {
  const subject = savedSubject();
  const dir = path.join(subject.workspace, ".nexus/flights");
  const unknown = path.join(dir, "unknown.flightlog");
  fs.writeFileSync(unknown, '{"type":"session_start"');
  const withValid = exportChecked(subject.request());
  assert.ok(withValid.written.manifest.chained_logs.some(log => log.path === FLIGHT));
  const reasons = (out: typeof withValid) => out.document.omitted.filter(o => o.artefact === "flights").map(o => o.reason).join("\n");
  assert.match(reasons(withValid), /start time could not be determined/);
  const explicit = exportChecked(subject.request({ flights: ["unknown"] }));
  assert.ok(explicit.document.omitted.some(o => o.artefact === "flights/unknown.flightlog" && /no complete record/.test(o.reason)));
  fs.unlinkSync(path.join(dir, "flight-in-window.flightlog"));
  const only = reasons(exportChecked(subject.request()));
  assert.match(only, /start time could not be determined/);
  assert.doesNotMatch(only, /no flight log in the workspace started/);
  fs.writeFileSync(unknown, JSON.stringify({ type: "session_start", payload: { recordedAt: "2020-01-01T00:00:00Z" } }) + "\n");
  const outside = reasons(exportChecked(subject.request()));
  assert.match(outside, /no flight log in the workspace started/);
  assert.doesNotMatch(outside, /could not be determined/);
});
