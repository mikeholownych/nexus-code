import { isolatedProcessArgv, runIsolatedProcess } from "./isolate.mjs";

export function permissionNormalizationSpec() {
  return {
    command: "/usr/bin/find",
    argv: ["/workspace", "-mindepth", "1", "(", "-type", "d", "-o", "-type", "f", ")", "-exec", "/usr/bin/chmod", "u+rwX,g+rwX,o-rwx", "--", "{}", "+"],
    timeoutMs: 60_000,
  };
}

/** Make evaluator-owned descendants removable by the harness without changing the host-owned mount root. */
export async function normalizeRunAsPermissions(user, dir, wrapSpec) {
  const command = permissionNormalizationSpec();
  const spec = isolatedProcessArgv({ cwd: dir, ...command });
  const result = await runIsolatedProcess(wrapSpec(user, spec), { outputLimit: 1_000_000 });
  if (result.status !== 0 || result.timedOut || result.error) {
    throw new Error(`could not normalise evaluator file permissions (${result.error ?? result.stderr?.trim() ?? `exit ${result.status}`})`);
  }
  return result;
}
