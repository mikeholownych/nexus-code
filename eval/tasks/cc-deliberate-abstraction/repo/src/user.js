"use strict";
// Reads a "key=value;key=value" settings string for a user.
function parseUserSettings(text) {
  const out = {};
  for (const part of String(text).split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
module.exports = { parseUserSettings };
