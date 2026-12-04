import fs from "node:fs";
import path from "node:path";
import { isolatedProcessArgv, runIsolatedProcess, runSetfacl } from "./isolate.mjs";

export function permissionNormalizationSpec(uid) {
  if (!Number.isSafeInteger(uid) || uid < 1) throw new Error("invalid evaluator uid");
  return {
    command: "/usr/bin/find",
    argv: ["/workspace", "-mindepth", "1", "-uid", String(uid), "(", "-type", "d", "-o", "-type", "f", ")", "-exec", "/usr/bin/chmod", "u+rwX,g+rwX,o-rwx", "--", "{}", "+"],
    timeoutMs: 60_000,
  };
}

function evaluatorUid(user) {
  const account = fs.readFileSync("/etc/passwd", "utf8").split("\n").map((line) => line.split(":"))
    .find((fields) => fields[0] === user);
  const uid = Number(account?.[2]);
  if (!Number.isSafeInteger(uid) || uid < 1) throw new Error(`evaluator account ${user} has no valid uid`);
  return uid;
}

/** Restore traversal for the evaluator and operator on the disposable run root before entering its sandbox. */
export function restoreRunDirectoryAccess(user, directory, { operatorUid = process.getuid?.(), setfacl = runSetfacl } = {}) {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error("invalid evaluator account");
  if (!Number.isSafeInteger(operatorUid) || operatorUid < 1) throw new Error("invalid operator uid");
  const entry = fs.lstatSync(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("run cleanup path must be a real directory");
  const resolved = fs.realpathSync(directory);
  setfacl(["-m", `u:${user}:rwx,u:${operatorUid}:rwx,m::rwx`, resolved], "run-directory cleanup access ACL");
  return resolved;
}

/** Make evaluator-owned descendants removable by the harness without changing the host-owned mount root. */
export async function normalizeRunAsPermissions(user, dir, wrapSpec) {
  restoreRunDirectoryAccess(user, dir);
  const command = permissionNormalizationSpec(evaluatorUid(user));
  const spec = isolatedProcessArgv({ cwd: dir, ...command });
  const result = await runIsolatedProcess(wrapSpec(user, spec), { outputLimit: 1_000_000 });
  if (result.status !== 0 || result.timedOut || result.error) {
    throw new Error(`could not normalise evaluator file permissions (${result.error ?? result.stderr?.trim() ?? `exit ${result.status}`})`);
  }
  return result;
}

/** Normalize evaluator-owned files when access was prepared, then always try to remove the disposable run directory. */
export async function cleanupRunDirectory(dir, normalizePermissions = null) {
  const problems = [];
  if (normalizePermissions) {
    try {
      await normalizePermissions();
    } catch (error) {
      problems.push(`permission normalization failed: ${String(error?.message ?? error)}`);
    }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    problems.push(`directory removal failed: ${String(error?.message ?? error)}`);
  }
  return problems.length ? `run cleanup failed for ${path.basename(dir)}: ${problems.join("; ")}` : null;
}
