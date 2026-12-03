import { test } from "node:test";
import assert from "node:assert/strict";

test("evaluator cleanup normalization changes descendants without chmodding the operator-owned mount root", async () => {
  const { permissionNormalizationSpec } = await import("../../eval/cleanup.mjs");
  assert.deepEqual(permissionNormalizationSpec(985), {
    command: "/usr/bin/find",
    argv: ["/workspace", "-mindepth", "1", "-uid", "985", "(", "-type", "d", "-o", "-type", "f", ")", "-exec", "/usr/bin/chmod", "u+rwX,g+rwX,o-rwx", "--", "{}", "+"],
    timeoutMs: 60_000,
  });
});
