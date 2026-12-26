import { DesktopError, id } from "./protocol.js";

function invalid(): never { throw new DesktopError("invalid", "Invalid workspace URI"); }
function segment(s: string): string {
  if (!s || s === "." || s === ".." || /[\\/\x00-\x1f\x7f]/.test(s)) return invalid();
  return s;
}
export function workspaceUri(workspaceId: string, segments: readonly string[] = []): string {
  if (!id.safeParse(workspaceId).success) return invalid();
  return `nexus-fs://${workspaceId}/${segments.map(s => encodeURIComponent(segment(s))).join("/")}`;
}
export function parseWorkspaceUri(value: string, expected: string): string[] {
  const match = /^nexus-fs:\/\/([a-zA-Z0-9_-]+)\/(.*)$/.exec(value);
  if (!match || match[1] !== expected || !id.safeParse(expected).success) return invalid();
  if (!match[2]) return [];
  try { return match[2].split("/").map(s => segment(decodeURIComponent(s))); } catch { return invalid(); }
}
/** Native roots stay on the execution host. Reject Windows special paths at the boundary. */
export function nativeSegments(segments: readonly string[], platform: NodeJS.Platform): string[] {
  return segments.map(s => {
    segment(s);
    if (platform === "win32" && (/[<>:"|?*]/.test(s) || /[. ]$/.test(s) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) return invalid();
    return s;
  });
}
