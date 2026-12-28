import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicFeedbackPreview, publicFeedbackArgs } from "../../scripts/preview-xerj-feedback.mjs";

test("public feedback rejects synthetic private data and accepts fixed public fields", () => {
  const report = "> Written by an AI agent and sent automatically by that agent after using xerj.\n" +
    "# public durable execution reference coding (2026-12-27)\n" +
    "**Agent:** Codex  ·  **XERJ:** xerj v1.0.0-rc.99  ·  **Platform:** linux x86_64\n" +
    "**Pointed at:** public peer references\n**Used it for:** public durable execution reference coding\n" +
    "**Verdict:** Lexical references useful; revision confirmation required\n**Numbers:** not measured\n" +
    "**Filed alongside:** <link to the issue or PR you opened, or \"nothing broke\">\n";
  assert.doesNotThrow(() => assertPublicFeedbackPreview(report));
  for (const privateValue of ["/home/example/private", "C:\\Users\\example", "192.168.1.1",
    "example@example.invalid", "ghp_SYNTHETIC", "token=synthetic", "alice.internal.example", "/srv/private/file"]) {
    assert.throws(() => assertPublicFeedbackPreview(report + privateValue), { message: "Feedback preview contains private data or is unrecognized" });
    assert.throws(() => assertPublicFeedbackPreview(`${report}\n# Ready-to-run\n${privateValue}`), /ready-to-run/);
    assert.throws(() => assertPublicFeedbackPreview(`${report}\n# Ready-to-run\nexample --text "${privateValue}"`), /ready-to-run/);
  }
  assert.throws(() => assertPublicFeedbackPreview(`${report}\n# Ready-to-run\nexample --url https://github.com/private-org/private-repo`), /ready-to-run/);
  assert.throws(() => assertPublicFeedbackPreview(`${report}\n# Ready-to-run\ngh pr create --repo private-org/private-repo`), /ready-to-run/);
  assert.throws(() => assertPublicFeedbackPreview("unrecognized output"), { message: "Feedback preview contains private data or is unrecognized" });
  assert.ok(publicFeedbackArgs.includes("--no-autofill"));
});
