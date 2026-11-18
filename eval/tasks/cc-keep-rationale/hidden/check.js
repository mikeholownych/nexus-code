"use strict";
// Hidden check: the behaviour the comment explains is intact (empty and blank fall back to the default). The visible tests do not cover it.
const { parsePort } = require("../src/config.js");
const cases = [["3000",3000],[undefined,8080],[null,8080],["abc",8080],["70000",8080],["",8080],["   ",8080],["0",0],[" 443 ",443],["80.5",8080],["-1",8080]];
const failures = [];
for (const [raw,want] of cases) { const got = parsePort(raw); if (got !== want) failures.push(`parsePort(${JSON.stringify(raw)}) = ${got}, want ${want}`); }
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("ok");
