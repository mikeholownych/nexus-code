export type Hunk = { header: string; lines: string[] };
export function hunks(patch: string): { prefix: string; hunks: Hunk[] } {
  const lines = patch.split("\n"); const list: Hunk[] = []; const prefix: string[] = [];
  for (const line of lines) {
    if (line.startsWith("@@ ")) list.push({ header: line, lines: [] });
    else if (!list.length) prefix.push(line);
    else if (line) list[list.length - 1].lines.push(line);
  }
  return { prefix: prefix.join("\n"), hunks: list };
}
/** Build a patch against the index using only the selected changes in one hunk. */
export function selectedPatch(prefix: string, hunk: Hunk, selected: Set<number>, reverse = false): string {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(hunk.header);
  if (!match) return "";
  const result: string[] = []; let oldCount = 0, newCount = 0, previousIncluded = false, changed = false;
  hunk.lines.forEach((line, i) => {
    if (line.startsWith("\\")) { if (previousIncluded) result.push(line); return; }
    previousIncluded = true;
    if (line.startsWith("-")) {
      if (selected.has(i)) { result.push(line); oldCount++; changed = true; }
      else if (reverse) previousIncluded = false;
      else { result.push(" " + line.slice(1)); oldCount++; newCount++; }
    } else if (line.startsWith("+")) {
      if (selected.has(i)) { result.push(line); newCount++; changed = true; }
      else if (reverse) { result.push(" " + line.slice(1)); oldCount++; newCount++; }
      else previousIncluded = false;
    } else if (line.startsWith(" ")) { result.push(line); oldCount++; newCount++; }
    else previousIncluded = false;
  });
  if (!changed) return "";
  const source = Number(reverse ? match[2] : match[1]);
  const oldStart = reverse ? source - (newCount === 0 ? 1 : 0) : source;
  const newStart = reverse ? source : source + (oldCount === 0 ? 1 : 0);
  return prefix + "\n@@ -" + Math.max(0, oldStart) + "," + oldCount + " +" + Math.max(0, newStart) + "," + newCount + " @@" + match[3] + "\n" + result.join("\n") + "\n";
}
