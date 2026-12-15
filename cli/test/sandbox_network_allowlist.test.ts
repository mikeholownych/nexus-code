import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SANDBOX_NETWORK_HOSTS,
  isSandboxNetworkHostAllowed,
  parseSandboxNetworkAllowlist,
} from "../src/sandbox_network_allowlist.js";

test("default network allowlist contains the documented registry and GitHub hosts", () => {
  const policy = parseSandboxNetworkAllowlist();
  assert.deepEqual(DEFAULT_SANDBOX_NETWORK_HOSTS, [
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "pypi.org",
    "files.pythonhosted.org",
    "index.crates.io",
    "static.crates.io",
    "proxy.golang.org",
    "sum.golang.org",
    "github.com",
    "raw.githubusercontent.com",
  ]);
  for (const host of DEFAULT_SANDBOX_NETWORK_HOSTS) {
    assert.equal(isSandboxNetworkHostAllowed(host, policy), true, host);
  }
  assert.equal(isSandboxNetworkHostAllowed("gist.github.com", policy), false);
  assert.equal(isSandboxNetworkHostAllowed("yarnpkg.com", policy), false);
  assert.equal(isSandboxNetworkHostAllowed("evil.registry.yarnpkg.com", policy), false);
});

test("configured host additions are normalized and match complete DNS names only", () => {
  const policy = parseSandboxNetworkAllowlist(["Private.Registry.Example.", "*.mirror.example"]);
  assert.equal(isSandboxNetworkHostAllowed("private.registry.example", policy), true);
  assert.equal(isSandboxNetworkHostAllowed("cache.mirror.example", policy), true);
  assert.equal(isSandboxNetworkHostAllowed("a.b.mirror.example", policy), true);
  assert.equal(isSandboxNetworkHostAllowed("mirror.example", policy), false);
  assert.equal(isSandboxNetworkHostAllowed("evil-mirror.example", policy), false);
  assert.equal(isSandboxNetworkHostAllowed("mirror.example.attacker.test", policy), false);
});

test("host matching canonicalizes IDNA and rejects IP literals, ports, and malformed hosts", () => {
  const policy = parseSandboxNetworkAllowlist(["bücher.example"]);
  assert.equal(isSandboxNetworkHostAllowed("xn--bcher-kva.example", policy), true);
  for (const host of [
    "127.0.0.1",
    "127.1",
    "0177.0.0.1",
    "0x7f.1",
    "2130706433",
    "[::1]",
    "2001:db8::1",
    "registry.npmjs.org:443",
    "https://registry.npmjs.org",
    "bad..example",
    "-bad.example",
    "bad-.example",
    "example.org/other",
    " example.org",
    "",
  ]) {
    assert.equal(isSandboxNetworkHostAllowed(host, parseSandboxNetworkAllowlist()), false, host);
  }
  assert.equal(isSandboxNetworkHostAllowed("registry%2enpmjs.org", parseSandboxNetworkAllowlist()), false);
});

test("invalid configured entries fail closed with an actionable error", () => {
  for (const entry of ["*", "https://example.org", "example.org:443", "127.0.0.1", "[::1]", "bad..example"]) {
    assert.throws(() => parseSandboxNetworkAllowlist([entry]), /Invalid sandbox network allowlist entry 1/);
  }
  assert.throws(() => parseSandboxNetworkAllowlist("registry.npmjs.org" as unknown as string[]), /must be a list/);
  assert.throws(
    () => parseSandboxNetworkAllowlist(["registry%2enpmjs.org"]),
    /entry 1/,
  );
  const secret = "url-secret-should-not-leak";
  assert.throws(
    () => parseSandboxNetworkAllowlist([`https://user:${secret}@registry.example`]),
    (error: unknown) => error instanceof Error && /entry 1/.test(error.message) && !error.message.includes(secret),
  );
});

test("parsed policy arrays cannot be changed after validation", () => {
  const policy = parseSandboxNetworkAllowlist();
  assert.equal(Object.isFrozen(policy.exactHosts), true);
  assert.throws(() => (policy.exactHosts as string[]).push("attacker.example"), TypeError);
  assert.equal(isSandboxNetworkHostAllowed("attacker.example", policy), false);
});
