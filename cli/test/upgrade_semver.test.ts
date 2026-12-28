// Pure SemVer checks. The unit coverage tier runs this file and not upgrade.test.ts,
// whose installer and download tests are outside that tier.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseSemver,
  compareSemver,
  normalizeTag,
  isValidTag,
  compareInstallationWithRelease,
  PublishedRelease,
  InstalledProductInfo,
} from "../src/upgrade.js";

describe("SemVer 2.0.0 parser and comparator", () => {
  it("normalizes and validates release tags", () => {
    assert.equal(normalizeTag("1.0.0"), "v1.0.0");
    assert.equal(normalizeTag("v1.0.0"), "v1.0.0");
    assert.equal(normalizeTag("v0.1.0-alpha.2"), "v0.1.0-alpha.2");
    assert.equal(normalizeTag("0.1.0-alpha.2"), "v0.1.0-alpha.2");

    assert.equal(isValidTag("v1.0.0"), true);
    assert.equal(isValidTag("v0.1.0-alpha.2"), true);
    assert.equal(isValidTag("v1.2.3-rc.1"), true);
    assert.equal(isValidTag("v1.2.3/../x"), false);
    assert.equal(isValidTag("1.0.0"), false); // must start with v per tag convention
    assert.equal(isValidTag("latest"), false);
    assert.equal(isValidTag("invalid-tag"), false);
  });

  it("parses valid SemVer strings with and without prerelease or build tags", () => {
    const s1 = parseSemver("1.0.0");
    assert.ok(s1);
    assert.equal(s1.major, 1);
    assert.equal(s1.minor, 0);
    assert.equal(s1.patch, 0);
    assert.deepEqual(s1.prerelease, []);

    const s2 = parseSemver("v0.1.0-alpha.2");
    assert.ok(s2);
    assert.equal(s2.major, 0);
    assert.equal(s2.minor, 1);
    assert.equal(s2.patch, 0);
    assert.deepEqual(s2.prerelease, ["alpha", 2]);

    const s3 = parseSemver("v1.0.0-rc.1+build.123");
    assert.ok(s3);
    assert.equal(s3.major, 1);
    assert.equal(s3.minor, 0);
    assert.equal(s3.patch, 0);
    assert.deepEqual(s3.prerelease, ["rc", 1]);
    assert.equal(s3.build, "build.123");

    assert.equal(parseSemver("not-semver"), null);
    assert.equal(parseSemver(""), null);
  });

  it("DR32 keeps annotated launcher output separate from strict release tags", () => {
    for (const tag of ["v01.2.3", "v1.02.3", "v1.2.03", "v1.2.3-rc..1", "v1.2.3-rc.01",
      "v1.2.3-.rc", "v1.2.3-rc.", "v9007199254740992.0.0"]) {
      assert.equal(isValidTag(tag), false, tag);
      assert.equal(parseSemver(tag), null, tag);
    }
    assert.equal(parseSemver("1.2.3+build..1"), null);
    assert.equal(parseSemver("1.2.3+build.01")?.build, "build.01");
    assert.equal(isValidTag("v1.2.3+build.01"), false);
    assert.equal(isValidTag("v1.2.3-beta-test.0"), true);
    assert.equal(isValidTag("v1.2.3 (revision)"), false);
    assert.deepEqual(parseSemver("1.2.3-rc.2 (revision)")?.prerelease, ["rc", 2]);
  });

  it("DR32 orders large prerelease identifiers exactly and selects the corresponding action", () => {
    const versions = ["rc.9", "rc.9007199254740991", "rc.9007199254740992", "rc.9007199254740993",
      "rc.10000000000000000", "rc.1a"].map(id => "v1.2.3-" + id).concat("v1.2.3");
    const installed = (version: string): InstalledProductInfo => ({
      version, normalizedVersion: version, semver: parseSemver(version), isPrerelease: version.includes("-"),
      provenance: "packaged", installRoot: "/fake/lib/nexus/" + version, prefix: "/fake",
      binLink: "/fake/bin/nexus", writable: true,
    });
    const target = (tag_name: string): PublishedRelease => ({
      tag_name, prerelease: tag_name.includes("-"), draft: false, assets: [],
    });
    for (const [i, a] of versions.entries()) {
      const current = installed(a);
      assert.ok(current.semver);
      for (const [j, b] of versions.entries()) {
        assert.equal(compareSemver(current.semver, parseSemver(b)!), Math.sign(i - j), a + " vs " + b);
        assert.equal(compareInstallationWithRelease(current, target(b)).action,
          i === j ? "none" : i < j ? "upgrade" : "downgrade", a + " to " + b);
      }
    }
    for (const tag of ["v1.2.3-rc..1", "v1.2.3 (revision)", "v1.2.3+build.1"]) {
      assert.throws(() => compareInstallationWithRelease(installed(versions[0]), target(tag)), /not valid SemVer/);
    }
  });

  it("correctly orders semantic versions according to SemVer 2.0.0 rules", () => {
    const v010a1 = parseSemver("0.1.0-alpha.1")!;
    const v010a2 = parseSemver("0.1.0-alpha.2")!;
    const v010b = parseSemver("0.1.0-beta.1")!;
    const v010 = parseSemver("0.1.0")!;
    const v020 = parseSemver("0.2.0")!;
    const v100rc1 = parseSemver("1.0.0-rc.1")!;
    const v100 = parseSemver("1.0.0")!;
    const v200 = parseSemver("2.0.0")!;

    // Major / Minor / Patch differences
    assert.equal(compareSemver(v100, v200), -1);
    assert.equal(compareSemver(v200, v100), 1);
    assert.equal(compareSemver(v010, v020), -1);
    assert.equal(compareSemver(v020, v010), 1);
    assert.equal(compareSemver(v100, v100), 0);

    // Prerelease vs release: normal release always has higher precedence than prerelease
    assert.equal(compareSemver(v010, v010a2), 1);
    assert.equal(compareSemver(v010a2, v010), -1);
    assert.equal(compareSemver(v100rc1, v100), -1);
    assert.equal(compareSemver(v100, v100rc1), 1);

    // Prerelease identifier comparison
    assert.equal(compareSemver(v010a1, v010a2), -1);
    assert.equal(compareSemver(v010a2, v010a1), 1);
    assert.equal(compareSemver(v010a2, v010b), -1);
  });
});
