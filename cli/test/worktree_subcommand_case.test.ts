import { test } from "node:test";
import assert from "node:assert/strict";
import { runWorktreeCommand, runWorktreeCommandAsync } from "../src/worktrunk/command.js";

for (const token of ["MERGE", "Merge", "RM", "List", "merge", "rm"]) {
  test(`exact CLI and case-insensitive slash matching for ${token}`, async () => {
    for (const dispatch of [runWorktreeCommand, runWorktreeCommandAsync]) {
      for (const caseSensitive of [true, false]) {
        const result = await dispatch([token, "--unknown"], { cwd: process.cwd(), caseSensitive });
        assert.equal(result.success, false);
        assert.match(result.output, caseSensitive && token !== token.toLowerCase() ? /unknown subcommand/ : /unknown option/);
      }
    }
  });
}
