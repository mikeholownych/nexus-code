import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicFeedbackPreview, publicFeedbackArgs } from "../../scripts/preview-xerj-feedback.mjs";

test("public feedback rejects synthetic private data and accepts fixed public fields", () => {
  const report = "**Used it for:** public coding\n**Verdict:** public reference\n";
  assert.doesNotThrow(() => assertPublicFeedbackPreview(report));
  for (const privateValue of ["/home/example/private", "C:\\Users\\example", "192.168.1.1",
    "example@example.invalid", "ghp_SYNTHETIC", "token=synthetic"]) {
    assert.throws(() => assertPublicFeedbackPreview(report + privateValue));
  }
  assert.throws(() => assertPublicFeedbackPreview("unrecognized output"));
  assert.ok(publicFeedbackArgs.includes("--no-autofill"));
});
