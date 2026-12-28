let captured = false;

/** Set while a machine-readable run collects console output into the result's `logs` instead of printing it. */
export function setDiagnosticLogCapture(on: boolean): void {
  captured = on;
}

/**
 * Whether internal diagnostics (`[context_admission]`, `[token_count]`, ...) are written. They go to the `logs` of a
 * `--json` result, or to the terminal with NEXUS_DEBUG=1; the plain-text output of a run is for its reader and never
 * carries them, piped or not.
 */
export function diagnosticLogEnabled(): boolean {
  return captured || process.env.NEXUS_DEBUG === "1";
}
