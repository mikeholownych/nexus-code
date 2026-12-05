/** Prepare access once for a logical run; a resume attempt reuses the same evaluator-owned paths. */
export async function runWithPreparedAccess({ runAs, targets, grantAccess, onPrepared = () => {}, run }) {
  if (runAs) {
    grantAccess(runAs, targets);
    onPrepared();
  }
  return run();
}
