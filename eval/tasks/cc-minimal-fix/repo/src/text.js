"use strict";
// Turns a title into a URL slug: lower case, words joined by single dashes.
function slugify(title) {
  return String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "");
}
module.exports = { slugify };
