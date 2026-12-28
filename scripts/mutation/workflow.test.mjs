import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = name => fs.readFileSync(new URL("../../.github/workflows/" + name, import.meta.url), "utf8");
function job(text, name) {
  const match = text.match(new RegExp("^  " + name + ":\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))", "m"));
  return match?.[1] ?? "";
}
test("critical mutation qualification is required by the aggregate", () => {
  const ci = read("ci.yml");
  const mutation = job(ci, "critical-mutation");
  const aggregate = job(ci, "test-matrix");
  assert.match(mutation, /run: node scripts\/mutation\/run\.mjs/);
  assert.doesNotMatch(mutation, /continue-on-error|^    if:/m);
  assert.match(aggregate, /^    needs: .*critical-mutation/m);
  assert.match(aggregate, /MUTATION_RESULT: \$\{\{ needs\.critical-mutation\.result \}\}/);
  assert.match(aggregate, /test "\$MUTATION_RESULT" = success/);
  assert.doesNotMatch(aggregate, /continue-on-error/);
});
test("scheduled qualification runs the complete gate on both supported Node versions", () => {
  const scheduled = read("mutation-scheduled.yml");
  assert.match(scheduled, /schedule:/);
  assert.match(scheduled, /node: \[22, 24\]/);
  assert.match(scheduled, /run: node scripts\/mutation\/run\.mjs/);
  assert.doesNotMatch(scheduled, /continue-on-error|--diagnostic/);
});
