import test from "node:test";
import * as path from "node:path";
import assert from "node:assert/strict";
import { importAlias } from "../src/ssh/aliases.js";

test("SSH alias import reads only explicit safe fields", () => {
  const p = importAlias('Host demo\n HostName example.test\n User dev\n Port 2222\n IdentityFile "~/keys/id"\n', "demo", path.resolve("example"));
  assert.equal(p.host, "example.test"); assert.equal(p.port, 2222); assert.equal(p.user, "dev");
  assert.throws(() => importAlias("Host demo\n User dev\n ProxyCommand evil\n", "demo", "/home/example"), /Unsupported/);
  assert.throws(() => importAlias("Host demo\n User dev\n Include other\n", "demo", "/home/example"), /Unsupported/);
});
