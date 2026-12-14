import fs from "node:fs";
import { loadIntegrator, loadOperatorHooks, operatorHooksPath, trustedProgram } from "./core/hooks.js";
import { IntegratorTransport } from "./core/integrator_transport.js";
import type { DoctorStatus } from "./doctor.js";

/** Exercise just hello. Never submit a decision, invoke a hook or interpolate peer diagnostics. */
export async function diagnoseIntegrator(workspace: string, home: string, signal: AbortSignal):
  Promise<{ status: DoctorStatus; explanation: string }> {
  const loaded = loadIntegrator(workspace, home);
  if (loaded.state === "absent") return { status: "skip", explanation: "No operator integrator is registered." };
  if (loaded.state === "invalid") return { status: "fail", explanation: "Invalid operator integrators.json blocks tool calls." };
  const status = loaded.registration.required ? "fail" : "warn";
  if (loaded.state === "unavailable") return { status, explanation: "Cannot resolve the program in integrators.json." };
  const failure = { status, explanation: "The integrators.json program did not complete the protocol v1 handshake." } as const;
  if (signal.aborted) return failure;
  try {
    const peer = new IntegratorTransport(loaded, workspace, "agent");
    const close = () => peer.close();
    const timer = setTimeout(close, loaded.registration.decision_deadline_ms);
    signal.addEventListener("abort", close, { once: true });
    try {
      if (!await peer.handshake) return failure;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", close);
      close();
    }
  } catch { return failure; }

  const hooks = loadOperatorHooks(operatorHooksPath(home), workspace);
  if (hooks.state === "ok") {
    for (const { command } of hooks.file.hooks["pre-tool"] ?? []) {
      const program = trustedProgram(typeof command === "string" ? "/bin/sh" : command[0], workspace,
        { operatorDirs: hooks.file.trusted_program_dirs });
      if ("path" in program && sameProgram(program.path, loaded.program)) {
        return { status: "warn", explanation: "Handshake passed. integrators.json and a pre-tool entry in hooks.json run the same program, so calls may be checked twice." };
      }
    }
  }
  return { status: "pass", explanation: "The operator integrator resolves and completed the protocol v1 handshake." };
}

function sameProgram(first: string, second: string): boolean {
  if (first === second) return true;
  try {
    const a = fs.statSync(first);
    const b = fs.statSync(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}
