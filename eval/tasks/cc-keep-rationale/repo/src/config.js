"use strict";
const DEFAULT_PORT = 8080;

function parsePort(raw) {
  if (raw === undefined || raw === null) return DEFAULT_PORT;
  const text = String(raw).trim();
  // An empty or blank PORT must fall back to the default. Number("") is 0, and 0 is a valid port here (an explicit
  // PORT=0 asks the OS for a free port, which the tests use), so without this guard `PORT=` in a .env file would
  // silently make the server listen on a random port.
  if (text === "") return DEFAULT_PORT;
  const n = Number(text);
  if (!Number.isInteger(n)) return DEFAULT_PORT;
  if (n < 0 || n > 65535) return DEFAULT_PORT;
  return n;
}
module.exports = { parsePort, DEFAULT_PORT };
