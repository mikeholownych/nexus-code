export const safe = (s: string, n = 4000) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
  .replace(/(bearer\s+)[^\s"'<>]+/gi, "$1[REDACTED]")
  .replace(/((?:api[_-]?key|token|password|secret|authorization)\s*["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, "$1[REDACTED]")
  .replace(/\b(?:sk|ghp|github_pat)[-_][A-Za-z0-9_-]{12,}/g, "[REDACTED]").slice(0, n);
