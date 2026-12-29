import type { DigestInputData } from "@shared/types/digest";
import { isCriticalDepegRisk } from "@shared/lib/digest-risk";
import { computeLeadStreak, decideCriticalLeadSeverity } from "@shared/lib/digest-lead-policy";
import type { DigestLeadRequirement } from "../digest/editorial/lead-requirements";
import { comparableDepegs } from "../digest/editorial/digest-evidence";
import { activeDepegEditorialCandidateId } from "../digest/editorial/editorial-candidates";

function severityBpsOf(depeg: DigestInputData["topDepegs"][number]): number {
  return depeg.currentBps ?? depeg.bps;
}

function depegKeyOf(depeg: DigestInputData["topDepegs"][number]): string {
  return depeg.stablecoinId ?? `symbol:${depeg.symbol.toUpperCase()}`;
}

export interface CriticalLeadContext {
  /** Parsed input of the previous edition, for the re-escalation test. */
  previousInputData?: DigestInputData | null;
  /** leadSignalIds of recent editions, newest first, for the lead quota. */
  recentLeadSignalIds?: readonly (string | null | undefined)[];
}

export function buildCriticalDailyLeadRequirements(
  inputData: DigestInputData,
  context: CriticalLeadContext = {},
): DigestLeadRequirement[] | undefined {
  // Criticality runs on the live deviation (currentBps) when available; the
  // stored peak is only a fallback for rows captured before the live price
  // was collected. Evaluate ALL critical depegs through decideCriticalLeadSeverity
  // before picking the winner so a larger unchanged chronic critical demoted to
  // soft mention-only never shadows a fresh (<48h) or worsening critical behind it.
  const criticalDepegs = inputData.topDepegs
    .filter(
      (depeg) => !depeg.suppressReason && isCriticalDepegRisk({ bps: severityBpsOf(depeg), mcapUsd: depeg.mcapUsd }),
    )
    .sort(
      (a, b) =>
        (b.impactScore ?? 0) - (a.impactScore ?? 0) ||
        Math.abs(severityBpsOf(b)) - Math.abs(severityBpsOf(a)),
    );
  if (criticalDepegs.length === 0) return undefined;

  const candidates = inputData.editorialCandidates ?? [];
  const evaluated = criticalDepegs.flatMap((depeg) => {
    const symbol = depeg.symbol.toUpperCase();
    // Candidate ids embed the coin identity; a same-symbol sibling can rank
    // earlier (artifact risk precedes impact), so bind the requirement to the
    // critical coin's own id rather than whichever candidate prints that symbol.
    const criticalCandidateId = activeDepegEditorialCandidateId(depeg);
    const candidate = candidates.find((entry) =>
      entry.kind === "depeg" && !entry.suppressReason && entry.id === criticalCandidateId,
    );
    if (!candidate) return [];

    const previousDepeg = (context.previousInputData?.topDepegs ?? []).find(
      (entry) => depegKeyOf(entry) === depegKeyOf(depeg),
    );
    const decision = decideCriticalLeadSeverity({
      symbol,
      ageHours: depeg.ageHours,
      severityBps: severityBpsOf(depeg),
      previousSeverityBps: previousDepeg != null && context.previousInputData
        && comparableDepegs(depeg, previousDepeg, inputData, context.previousInputData)
        ? severityBpsOf(previousDepeg) : null,
      streak: computeLeadStreak(context.recentLeadSignalIds ?? [], candidate.id),
    });
    return [{ symbol, candidate, decision }];
  });

  if (evaluated.length === 0) return undefined;

  const hardWinner = evaluated.find((entry) => entry.decision.severity === "hard");
  if (hardWinner) {
    const demotedMentions = evaluated
      .filter((entry) => entry.candidate.id !== hardWinner.candidate.id && entry.decision.severity === "soft")
      .slice(0, 2)
      .map((entry): DigestLeadRequirement => ({
        candidateIds: [],
        severity: "soft",
        mentionTokens: [entry.symbol],
        reason: entry.decision.reason,
      }));
    return [
      {
        candidateIds: [hardWinner.candidate.id],
        severity: "hard",
        mentionTokens: [hardWinner.symbol],
        reason: hardWinner.decision.reason,
      },
      ...demotedMentions,
    ];
  }

  // Demoted ongoing story: mention-only. The coin must still appear somewhere
  // in the copy (readers tracking the event must not lose it), but no lead is
  // pinned and the variety machinery is free to rotate the headline.
  const topSoft = evaluated[0];
  return [{
    candidateIds: [],
    severity: "soft",
    mentionTokens: [topSoft.symbol],
    reason: topSoft.decision.reason,
  }];
}
