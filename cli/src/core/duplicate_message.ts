export const DUPLICATE_READ = "Duplicate tool call blocked: identical arguments already executed with no intervening file changes. Use the previous output above to proceed or synthesize your answer.";
export const STOP_READING = DUPLICATE_READ + " STOP calling tools now. Give your final answer in text immediately using the evidence already available.";

// run_turn serializes a failed receipt differently for the two loop detectors.
// Match the full rejection with empty output so ordinary tool output cannot trigger reuse.
export function isDuplicateRejection(text: string, format: "observation" | "call"): boolean {
  return [DUPLICATE_READ, STOP_READING].some((message) =>
    text === (format === "observation" ? `${message}\n` : `false\n\n${message}`));
}
