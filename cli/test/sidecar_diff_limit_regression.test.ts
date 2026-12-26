import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_SLASH_OUTPUT } from "../src/protocol.js";
import { formatSafeSidecarEvent } from "../src/sidecar.js";

test("diff truncation is explicit and preserves complete lines", () => {
  const output = "+ordinary line\n".repeat(Math.ceil(MAX_SLASH_OUTPUT / 8));
  const event = formatSafeSidecarEvent({ type: "slash.result", id: "test", command: "diff", success: true, output, format: "diff" });
  assert.ok(event && event.type === "slash.result");
  assert.equal(event.format, "diff_truncated");
  assert.ok(event.output.length <= MAX_SLASH_OUTPUT);
  assert.ok(event.output.endsWith("\n"));
});

test("a newline exactly at the limit does not push the kept diff over it", () => {
  const output = `+${"x".repeat(98)}\n`.repeat(MAX_SLASH_OUTPUT / 100) + "\n+tail\n";
  assert.equal(output[MAX_SLASH_OUTPUT], "\n");
  const event = formatSafeSidecarEvent({ type: "slash.result", id: "test", command: "diff", success: true, output, format: "diff" });
  assert.ok(event && event.type === "slash.result");
  assert.equal(event.format, "diff_truncated");
  assert.equal(event.output.length, MAX_SLASH_OUTPUT);
});

test("literal truncation markers do not change diff metadata", () => {
  const event = formatSafeSidecarEvent({ type: "slash.result", id: "test", command: "diff", success: true, output: "+…[truncated 42 chars]", format: "diff" });
  assert.ok(event && event.type === "slash.result");
  assert.equal(event.format, "diff");
});
