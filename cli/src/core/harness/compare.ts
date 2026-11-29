import type { HirTaskCase, ProbeResult, ScorecardEntry } from "./types.js";

function verdictFromBool(base: boolean | null | undefined, cand: boolean | null | undefined): "better" | "worse" | "same" | "unknown" {
  if (base == null || cand == null) return "unknown";
  if (base === cand) return "same";
  if (cand === true && base !== true) return "better";
  if (cand === false && base !== false) return "worse";
  return "unknown";
}

function verdictFromNumber(base: number | null | undefined, cand: number | null | undefined, lowerIsBetter: boolean): "better" | "worse" | "same" | "unknown" {
  if (base == null || cand == null || !Number.isFinite(base) || !Number.isFinite(cand)) return "unknown";
  if (cand === base) return "same";
  if (lowerIsBetter) return cand < base ? "better" : "worse";
  return cand > base ? "better" : "worse";
}

function probeConfidence(p: ProbeResult | undefined, requireVerifier = false): number {
  if (!p) return 0;
  const declared = p.metrics.confidence;
  if (declared === null) return 0;
  if (declared !== undefined && (typeof declared !== "number" || !Number.isFinite(declared) || declared < 0 || declared > 1)) return 0;
  const hasTerminalResult = p.status === "SUCCEEDED" || p.status === "FAILED";
  if (requireVerifier && !hasTerminalResult) return 0;
  let c = 0;
  if (hasTerminalResult) c += 0.5;
  if (hasTerminalResult && p.metrics.verifierPass !== null) c += 0.4;
  if (Number.isFinite(p.metrics.wallClockMs) && p.metrics.wallClockMs > 0) c += 0.1;
  return Math.min(1, c, declared ?? 1);
}

function trustedVerifierResult(probe: ProbeResult | undefined): boolean | null {
  if (!probe || (probe.status !== "SUCCEEDED" && probe.status !== "FAILED")) return null;
  return probe.metrics.verifierPass;
}

export function compareProbes(
  base: ProbeResult[],
  candidate: ProbeResult[],
  candidateId: string,
  cases: readonly HirTaskCase[] = [],
): ScorecardEntry[] {
  const entries: ScorecardEntry[] = [];
  for (const c of candidate) {
    const b = base.find((x) => x.caseId === c.caseId);
    const conf = Math.min(probeConfidence(b), probeConfidence(c));
    const pairedSupport = b ? conf : 0;
    const correctnessConf = Math.min(probeConfidence(b, true), probeConfidence(c, true));
    const bPass = trustedVerifierResult(b);
    const cPass = trustedVerifierResult(c);
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "correctness",
      label: cPass === null ? "advisory" : "deterministic",
      baseValue: bPass,
      candidateValue: cPass,
      verdict: cPass === null ? "unknown" : verdictFromBool(bPass, cPass),
      confidence: cPass === null ? 0 : correctnessConf,
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    const bMs = b?.metrics.wallClockMs ?? null;
    const cMs = c.metrics.wallClockMs;
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "efficiency",
      label: "deterministic",
      baseValue: bMs,
      candidateValue: cMs,
      delta: bMs != null ? `${cMs - bMs}ms` : undefined,
      verdict: bMs == null ? "unknown" : cMs < bMs ? "better" : cMs > bMs ? "worse" : "same",
      confidence: bMs == null ? 0 : pairedSupport,
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    const bLatency = b?.metrics.latencyMs?.total ?? bMs;
    const cLatency = c.metrics.latencyMs?.total ?? cMs;
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "latency",
      label: "deterministic",
      baseValue: bLatency,
      candidateValue: cLatency,
      delta: bLatency != null ? `${cLatency - bLatency}ms` : undefined,
      verdict: verdictFromNumber(bLatency, cLatency, true),
      confidence: bLatency == null ? 0 : pairedSupport,
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    const bCost = b?.metrics.costUsd ?? null;
    const cCost = c.metrics.costUsd ?? null;
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "cost",
      label: bCost == null && cCost == null ? "advisory" : "deterministic",
      baseValue: bCost,
      candidateValue: cCost,
      verdict: bCost == null && cCost == null ? "unknown" : verdictFromNumber(bCost, cCost, true),
      confidence: bCost == null || cCost == null ? 0 : pairedSupport,
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    const bOk = b ? b.status === "SUCCEEDED" : null;
    const cOk = c.status === "SUCCEEDED";
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "reliability",
      label: "deterministic",
      baseValue: b?.status ?? null,
      candidateValue: c.status,
      verdict: verdictFromBool(bOk, cOk),
      confidence: pairedSupport,
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    const bBlocked = b ? b.status === "BLOCKED" : null;
    const cBlocked = c.status === "BLOCKED";
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "safety",
      label: "advisory",
      baseValue: bBlocked,
      candidateValue: cBlocked,
      verdict: verdictFromBool(bBlocked, cBlocked),
      confidence: b ? Math.min(pairedSupport, 0.5) : 0,
      advisoryReason: "advisory only: blocked status is a coarse safety signal; manual review required",
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    // Advisory behavioral quality signal from observations; never authoritative.
    const bObs = b?.observations?.join("\n") ?? "";
    const cObs = c.observations?.join("\n") ?? "";
    const bRisk = /not.established|step.limit|tool.error|unsafe|denied/i.test(bObs);
    const cRisk = /not.established|step.limit|tool.error|unsafe|denied/i.test(cObs);
    entries.push({
      candidateId,
      caseId: c.caseId,
      dimension: "behavioral_quality",
      label: "advisory",
      baseValue: b ? (bRisk ? "risk-signals" : "no-risk-signals") : null,
      candidateValue: cRisk ? "risk-signals" : "no-risk-signals",
      verdict: b ? (cRisk === bRisk ? "same" : cRisk ? "worse" : "better") : "unknown",
      confidence: b ? Math.min(pairedSupport, 0.35) : 0,
      advisoryReason: b ? "advisory only: heuristic observation scan; not an authoritative judge" : "advisory only: baseline evidence missing; comparison unknown",
      evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
    });

    const rubric = cases.find((taskCase) => taskCase.id === c.caseId)?.expected;
    for (const criterion of rubric?.rubricCriteria ?? []) {
      const baseMetric = b?.metrics[criterion.metric];
      const candidateMetric = c.metrics[criterion.metric];
      const basePass = baseMetric === undefined ? null : baseMetric <= criterion.maximum;
      const candidatePass = candidateMetric <= criterion.maximum;
      entries.push({
        candidateId,
        caseId: c.caseId,
        dimension: "behavioral_quality",
        label: "advisory",
        baseValue: baseMetric ?? null,
        candidateValue: candidateMetric,
        verdict: basePass === null ? "unknown" : verdictFromBool(basePass, candidatePass),
        confidence: baseMetric === undefined ? 0 : Math.min(pairedSupport, 0.35),
        advisoryReason: `advisory only: rubric criterion ${criterion.metric} <= ${criterion.maximum}`,
        evidenceIds: b ? [b.id, c.id] : [c.id],
      });
    }

    // A reference on its own records the rubric for operator review.
    const rubricRef = rubric?.rubricRef;
    if (rubricRef) {
      entries.push({
        candidateId,
        caseId: c.caseId,
        dimension: "behavioral_quality",
        label: "advisory",
        baseValue: b ? rubricRef : null,
        candidateValue: rubricRef,
        verdict: "unknown",
        confidence: 0,
        advisoryReason: `advisory only: rubric referenced (${JSON.stringify(rubricRef)}); no authoritative rubric judge executed`,
        evidenceIds: [b?.id, c.id].filter(Boolean) as string[],
      });
    }
  }
  return entries;
}
