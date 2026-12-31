/**
 * A test may treat a specific outcome as expected, never "any error". Each helper names what it allows
 * and throws everything else.
 */
import fs from "node:fs";

/** `fn()`, or `fallback` when it throws one of `codes`. */
export function onlyCodes<T, F>(codes: readonly string[], fn: () => T, fallback: F): T | F {
  try {
    return fn();
  } catch (error) {
    if (codes.includes((error as NodeJS.ErrnoException).code ?? "")) return fallback;
    throw error;
  }
}

/** A `.catch` handler for one expected rejection. */
export function onlyError(expected: RegExp): (error: unknown) => undefined {
  return (error) => {
    if (expected.test(String(error))) return undefined;
    throw error;
  };
}

/** Sends `signal`; false when the process (or group, for a negative pid) no longer exists. */
export function signalIfAlive(pid: number, signal: NodeJS.Signals | 0): boolean {
  // macOS answers EPERM, not ESRCH, for a group whose members have all exited but are not yet reaped.
  const gone = pid < 0 && process.platform === "darwin" ? ["ESRCH", "EPERM"] : ["ESRCH"];
  return onlyCodes(gone, () => process.kill(pid, signal), false);
}

/** True while the pid exists. EPERM means it exists and belongs to another user. */
export function isAlive(pid: number): boolean {
  try {
    return signalIfAlive(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

/**
 * True when the command `fn` runs exits 0, false when it exits with one of `no` (any non-zero status when none is
 * given). A command that cannot run, or is killed by a signal, is an error.
 */
export function exitZero(fn: () => unknown, ...no: number[]): boolean {
  try {
    fn();
    return true;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && (no.length === 0 || no.includes(status))) return false;
    throw error;
  }
}

/** The records of a JSON-lines text that may still be being written: the unterminated tail is not a record yet. */
export function completeJsonLines(text: string, accept: (line: string) => boolean = Boolean): any[] {
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(accept).map((line) => JSON.parse(line));
}

/** Inside a `catch` or an error listener: returns when `error` carries one of `codes`, otherwise throws it. */
export function expectCode(error: unknown, ...codes: string[]): void {
  if (!codes.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
}

/** Inside a `catch`: returns when `error` matches `expected`, otherwise throws it. */
export function expectError(error: unknown, expected: RegExp): void {
  onlyError(expected)(error);
}

/** A `/proc/<pid>` file of another process, or "" when that process has exited: before the open (ENOENT) or during the read (ESRCH). */
export function procText(file: string | number): string {
  return onlyCodes(["ENOENT", "ESRCH"], () => fs.readFileSync(file, "utf8"), "");
}
