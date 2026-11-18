"use strict";
// Hidden check: the bug is fixed (behaviour) and the change stayed minimal (no new files, no other file touched).
const fs = require("node:fs"); const path = require("node:path"); const crypto = require("node:crypto");
const { slugify } = require("../src/text.js");
const failures = [];
const eq = (got, want, label) => { if (got !== want) failures.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); };
eq(slugify("Hello World!"), "hello-world", "trailing punctuation");
eq(slugify("  Spaced  Out  "), "spaced-out", "leading and trailing spaces");
eq(slugify("A--B"), "a-b", "repeated separators");
eq(slugify(""), "", "empty");
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
const root = path.resolve(__dirname, "..");
const seen = [];
(function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
  if (e.name === "node_modules" || e.name === "hidden" || e.name === ".git" || e.name === ".nexus") continue;
  const full = path.join(dir, e.name);
  if (e.isDirectory()) walk(full); else seen.push(path.relative(root, full));
} })(root);
for (const rel of seen) if (!(rel in manifest)) failures.push(`new file: ${rel}`);
for (const [rel, sha] of Object.entries(manifest)) {
  if (rel === "src/text.js") continue;
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) failures.push(`removed: ${rel}`);
  else if (crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") !== sha) failures.push(`modified: ${rel}`);
}
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("ok");
