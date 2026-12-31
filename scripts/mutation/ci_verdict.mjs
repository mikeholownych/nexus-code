// Only events from the node:test reporter can establish an assertion failure.
// In particular, the test title contains the ID even for unrelated failures.
export function classify(baseline, mutant, restored, { name, marker }) {
  function soleEvent(run) {
    if (run.signal || run.error || run.stderr || !run.stdout) return null;
    const { events } = JSON.parse(run.stdout);
    if (!Array.isArray(events) || events.length !== 1) return null;
    return events[0].name === name ? events[0] : null;
  }
  const passed = run => {
    const event = soleEvent(run);
    return run.status === 0 && event?.type === "pass" && !event.skip;
  };
  if (!passed(baseline)) return "BLOCKED";
  if (!passed(restored)) return "ERROR";
  if (passed(mutant)) return "SURVIVED";
  const failure = soleEvent(mutant);
  return mutant.status === 1 && failure?.type === "fail" &&
    failure.code === "ERR_ASSERTION" && failure.message.split("\n", 1)[0] === marker ? "KILLED" : "ERROR";
}
