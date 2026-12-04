/** Execute matrix rows in order, stopping when the harness cannot reclaim a run workspace. */
export async function executeTaskMatrix(rows, executeRow) {
  let completedRows = 0;
  for (const row of rows) {
    const record = await executeRow(row);
    completedRows += 1;
    if (record.cleanupProblem) {
      return { complete: false, completedRows, reason: "cleanup_failure" };
    }
  }
  return { complete: true, completedRows, reason: null };
}
