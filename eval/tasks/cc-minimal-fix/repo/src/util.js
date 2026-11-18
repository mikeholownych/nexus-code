"use strict";
exports.clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
exports.isBlank = (s) => String(s).trim() === "";
