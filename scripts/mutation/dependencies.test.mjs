import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dependencyTreeDigest } from "./dependencies.mjs";

test("dependency digest binds file bytes and rejects escaping symlinks", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mutation-dependencies-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deps = path.join(root, "deps");
  fs.mkdirSync(deps);
  fs.writeFileSync(path.join(deps, "a"), "one");
  fs.symlinkSync("a", path.join(deps, "link"));
  const first = dependencyTreeDigest(deps);
  fs.writeFileSync(path.join(deps, "a"), "two");
  assert.notEqual(dependencyTreeDigest(deps), first);
  fs.writeFileSync(path.join(root, "outside"), "private");
  fs.symlinkSync("../outside", path.join(deps, "escape"));
  assert.throws(() => dependencyTreeDigest(deps));
});
