/**
 * A test may treat a specific outcome as expected, never "any error". Each helper names what it allows
 * and throws everything else.
 */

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
  return onlyCodes(["ESRCH"], () => process.kill(pid, signal), false);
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
