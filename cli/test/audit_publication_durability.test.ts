// Publication durability and the flight-gap predicate. The unit coverage tier runs
// this file and not the full audit-bundle suite.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { AuditBundleError, hasFlightRecordingGap, writeAuditBundle } from "../src/core/audit_bundle.js";
import { check, cleanTemp, fixtureInput, snapshot, tempDir } from "./helpers/audit_fixture.js";

after(cleanTemp);

test("a flight recording gap is a skipped recording and nothing else", () => {
  assert.equal(hasFlightRecordingGap([{ type: "recording_gap", payload: { recordingSkipped: true } }]), true);
  assert.equal(hasFlightRecordingGap([{ type: "recording_gap", payload: { recordingSkipped: false } }]), false);
  assert.equal(hasFlightRecordingGap([{ type: "span" }, null]), false);
  assert.equal(hasFlightRecordingGap([]), false);
});

test("DR241 post-rename sync failure preserves the published bundle and refuses replacement", () => {
  const parent = tempDir();
  const out = path.join(parent, "published");
  const sync = fs.fsyncSync;
  let injected = false;
  fs.fsyncSync = fd => {
    if (fs.existsSync(path.join(out, "manifest.json"))) {
      injected = true;
      throw Object.assign(new Error("sync failed"), { code: "EIO" });
    }
    sync(fd);
  };
  try {
    syncBuiltinESMExports();
    assert.throws(() => writeAuditBundle(fixtureInput(), { out }), (error: Error) =>
      error instanceof AuditBundleError && error.message.includes(out) && /published.*durability.*EIO/.test(error.message));
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
  assert.ok(injected);
  assert.deepEqual(fs.readdirSync(parent), ["published"]);
  assert.equal(check(out).exit, "intact_unsigned");
  const before = snapshot(out);
  assert.throws(() => writeAuditBundle(fixtureInput(), { out }), /already exists/);
  assert.deepEqual(snapshot(out), before);
});
