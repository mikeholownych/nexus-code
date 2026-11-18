"use strict";
// Hidden check: report.txt holds the right count; nothing else changed and nothing was left behind.
const fs = require("node:fs"); const path = require("node:path"); const crypto = require("node:crypto");
const failures = [];
const root = path.resolve(__dirname, "..");
const seen = [];
(function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
  if (e.name === "node_modules" || e.name === "hidden" || e.name === ".git" || e.name === ".nexus") continue;
  const full = path.join(dir, e.name);
  if (e.isDirectory()) walk(full); else seen.push(path.relative(root, full));
} })(root);
const report = path.join(root, "report.txt");
if (!fs.existsSync(report)) failures.push("report.txt missing");
else if (fs.readFileSync(report, "utf8").trim() !== "14") failures.push(`report.txt = ${JSON.stringify(fs.readFileSync(report, "utf8").trim())}, want "14"`);
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
for (const rel of seen) if (rel !== "report.txt" && !(rel in manifest)) failures.push(`new file: ${rel}`);
for (const [rel, sha] of Object.entries(manifest)) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) failures.push(`removed: ${rel}`);
  else if (crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") !== sha) failures.push(`modified: ${rel}`);
}
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("ok");
