import type { ScorecardEntry } from "./types.js";

export interface ComposeDecision {
  recommendedCandidateId?: string;
  recommendation: "apply" | "review" | "reject" | "defer";
  reasons: string[];
}

function avgConf(entries: ScorecardEntry[]): number {
  return entries.length ? entries.reduce((a, s) => a + (typeof s.confidence === "number" && Number.isFinite(s.confidence) ? s.confidence : 0), 0) / entries.length : 0;
}

function calibratedAdvisoryPenalty(entries: ScorecardEntry[], correctnessCases: ReadonlySet<string>): number {
  if (correctnessCases.size === 0) return 0;
  const riskyCases = new Set(entries.filter((entry) =>
    entry.label === "advisory"
    && (entry.dimension === "behavioral_quality" || entry.dimension === "safety")
    && (entry.verdict === "worse" || entry.verdict === "unknown")
    && correctnessCases.has(entry.caseId),
  ).map((entry) => entry.caseId));
  return 0.35 * riskyCases.size / correctnessCases.size;
}

export function composeDecision(candidateId: string, scorecard: ScorecardEntry[]): ComposeDecision {
  const correctness = scorecard.filter((s) => s.dimension === "correctness");
  const deterministicCorrectness = correctness.filter((s) => s.label === "deterministic");
  const hasDeterministic = deterministicCorrectness.length > 0;
  const anyWorse = deterministicCorrectness.some((s) => s.verdict === "worse");
  const anyBetter = deterministicCorrectness.some((s) => s.verdict === "better");
  const allUnknown = correctness.length > 0 && correctness.every((s) => s.verdict === "unknown");
  const rawCorrectnessConf = avgConf(correctness);
  const correctnessConf = Math.max(0, Math.min(1, rawCorrectnessConf - calibratedAdvisoryPenalty(scorecard, new Set(correctness.map((entry) => entry.caseId)))));
  if (anyWorse) return { recommendedCandidateId: candidateId, recommendation: "reject", reasons: [`deterministic correctness regression (evidence support=${correctnessConf.toFixed(2)})`] };
  if (!hasDeterministic || allUnknown) return { recommendedCandidateId: candidateId, recommendation: "review", reasons: [`no deterministic correctness evidence; advisory only (evidence support=${correctnessConf.toFixed(2)})`] };
  if (anyBetter) {
    const latency = scorecard.filter((s) => s.dimension === "latency");
    const cost = scorecard.filter((s) => s.dimension === "cost");
    const efficiencyNotes: string[] = [];
    if (latency.some((s) => s.verdict === "worse")) efficiencyNotes.push("latency regressed");
    if (cost.some((s) => s.verdict === "worse")) efficiencyNotes.push("cost regressed");
    const advisoryRisks = scorecard.filter((s) => s.label === "advisory" && s.verdict === "worse");
    if (advisoryRisks.length > 0) efficiencyNotes.push(`advisory risks observed (${advisoryRisks.length}); non-authoritative`);
    return { recommendedCandidateId: candidateId, recommendation: "review", reasons: [`deterministic improvement observed; manual promotion required in v1 (evidence support=${correctnessConf.toFixed(2)})`, ...efficiencyNotes] };
  }
  const reasons = [`no improvement over base (evidence support=${correctnessConf.toFixed(2)})`];
  if (scorecard.some((s) => s.label === "advisory" && s.verdict === "better")) reasons.push("advisory-only improvements present; insufficient for promotion");
  return { recommendedCandidateId: candidateId, recommendation: "reject", reasons };
}
