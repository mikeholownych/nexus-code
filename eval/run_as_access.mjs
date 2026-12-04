/** Prepare access once for a logical run; a resume attempt reuses the same evaluator-owned paths. */
export async function runWithPreparedAccess({ runAs, targets, grantAccess, run }) {
  if (runAs) grantAccess(runAs, targets);
  return run();
}
