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
  const required = new Set(selected);
  for (let i = 0; i + 2 < hunk.lines.length; i++) {
    if (hunk.lines[i].startsWith("-") && hunk.lines[i + 1].startsWith("\\") &&
      hunk.lines[i + 2].startsWith("+") && hunk.lines[i].slice(1) === hunk.lines[i + 2].slice(1) &&
      [...selected].some(index => index > i + 2 && hunk.lines[index]?.startsWith("+"))) {
      required.add(i); required.add(i + 2);
    }
  }
  const result: string[] = []; let oldCount = 0, newCount = 0, includeMarker = false, changed = false;
  hunk.lines.forEach((line, i) => {
    if (line.startsWith("\\")) { if (includeMarker) result.push(line); includeMarker = false; return; }
    includeMarker = false;
    if (line.startsWith("-")) {
      if (required.has(i)) { result.push(line); oldCount++; changed = true; includeMarker = true; }
      else if (!reverse) { result.push(" " + line.slice(1)); oldCount++; newCount++; }
    } else if (line.startsWith("+")) {
      if (required.has(i)) { result.push(line); newCount++; changed = true; includeMarker = true; }
      else if (reverse) { result.push(" " + line.slice(1)); oldCount++; newCount++; }
    } else if (line.startsWith(" ")) { result.push(line); oldCount++; newCount++; includeMarker = true; }
  });
  if (!changed) return "";
  const source = Number(reverse ? match[2] : match[1]);
  const oldStart = reverse ? source - (newCount === 0 ? 1 : 0) : source;
  const newStart = reverse ? source : source + (oldCount === 0 ? 1 : 0);
  const selectedPrefix = prefix.split("\n").filter(line =>
    !/^(?:old mode |new mode |new file mode |deleted file mode |similarity index |rename from |rename to |copy from |copy to )/.test(line)).join("\n");
  return selectedPrefix + "\n@@ -" + Math.max(0, oldStart) + "," + oldCount + " +" + Math.max(0, newStart) + "," + newCount + " @@" + match[3] + "\n" + result.join("\n") + "\n";
}
