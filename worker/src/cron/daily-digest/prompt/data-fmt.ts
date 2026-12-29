import type { DigestInputData, DigestRedemptionBackstopContext } from "@shared/types/digest";
import { formatCurrency } from "@shared/lib/format";
import { round1 } from "@shared/lib/math";
import { formatDigestDataNote } from "@shared/lib/digest-data-notes";
import { selectMomentumCandidates } from "../../digest/editorial/editorial-candidates";
import type { classifyRegime } from "./regime";

export function formatDigestUsdPrice(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  const decimals = Math.abs(value) < 0.1 ? 4 : 3;
  return `$${value.toFixed(decimals)}`;
}

function formatDateTime(ts: number): string {
  return new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function formatExitContextSummary(exit: DigestRedemptionBackstopContext): string {
  const parts: string[] = [];
  if (exit.effectiveExitScore != null) parts.push(`exit score ${Math.round(exit.effectiveExitScore)}`);
  if (exit.immediateCapacityUsd != null) parts.push(`immediate capacity ${formatCurrency(exit.immediateCapacityUsd)}`);
  if (exit.immediateCapacityRatio != null) parts.push(`${round1(exit.immediateCapacityRatio * 100)}% of supply`);
  if (exit.slippage1mBps != null) parts.push(`$1M DEX slippage ${Math.round(exit.slippage1mBps)} bps`);
  if (exit.queueEnabled) parts.push("queue enabled");
  if (exit.settlementDelaySec != null && exit.settlementDelaySec > 0) {
    const delayLabel = exit.settlementDelaySec >= 3600
      ? `~${Math.max(1, Math.round(exit.settlementDelaySec / 3600))}h`
      : `~${Math.max(1, Math.round(exit.settlementDelaySec / 60))}m`;
    parts.push(`settlement delayed ${delayLabel}`);
  }
  if (exit.feeBps != null && exit.feeBps > 0) parts.push(`fee ${Math.round(exit.feeBps)} bps`);
  if (exit.routeFamily) parts.push(`route ${exit.routeFamily}`);
  return parts.join(", ");
}

export function pushDataQualityLines(lines: string[], data: DigestInputData): void {
  if (!data.dataQuality) return;

  const quality = data.dataQuality;
  lines.push("", "Data quality notes:");
  if (quality.stablecoinsCacheAgeSec != null) {
    lines.push(`  Stablecoins cache age: ${Math.round(quality.stablecoinsCacheAgeSec / 60)} minutes`);
  }
  if (quality.degradedSources && quality.degradedSources.length > 0) {
    lines.push(`  Missing/degraded collectors: ${quality.degradedSources.join(", ")}`);
    lines.push("  Do not infer calm from missing sections. Avoid claims about unavailable categories.");
  } else {
    lines.push("  No degraded collectors reported.");
  }
  lines.push(`  Blacklist window: ${quality.windows.blacklistActivity.label}, ${formatDateTime(quality.windows.blacklistActivity.start)} to ${formatDateTime(quality.windows.blacklistActivity.end)}`);
  const mintBurnWindow = quality.windows.mintBurnFlows;
  lines.push(mintBurnWindow.start != null && mintBurnWindow.end != null
    ? `  Mint/burn window: ${mintBurnWindow.label}, ${formatDateTime(mintBurnWindow.start)} to ${formatDateTime(mintBurnWindow.end)}`
    : "  Mint/burn window: unavailable (producer window provenance missing or unreadable)");
  lines.push(`  PSI source: ${quality.windows.psi.label}; sample=${quality.windows.psi.sampleAt ? formatDateTime(quality.windows.psi.sampleAt) : "n/a"}, daily=${quality.windows.psi.dailySnapshotAt ? formatDateTime(quality.windows.psi.dailySnapshotAt) : "n/a"}`);

  if (data.dataNotes && data.dataNotes.length > 0) {
    lines.push(
      "  Deterministic Data Notes (published separately in the Data Notes footer; keep out of prose unless lead-critical):",
      ...data.dataNotes.map((note) => `    - ${formatDigestDataNote(note)}`),
    );
  }
}

export function pushStoryClusterLines(lines: string[], data: DigestInputData): void {
  const clusters = (data.storyClusters ?? []).filter((cluster) => !cluster.suppressReason).slice(0, 6);
  if (clusters.length === 0) return;

  lines.push("", "Story Clusters (multi-pipeline joined stories; lead from the highest-ranked eligible cluster and cite its primary member candidate ID as meta.leadSignalId):");
  for (const cluster of clusters) {
    const symbols = cluster.symbols.length > 0 ? ` | coins=${cluster.symbols.join(",")}` : "";
    lines.push(
      `  ${cluster.id} | ${cluster.kind}/${cluster.novelty}${symbols} | pipelines=${cluster.corroboratingPipelines.join("+")} (${cluster.corroboratingPipelines.length}) | impact=${cluster.impactScore} | confidence=${cluster.confidence} | artifactRisk=${cluster.artifactRisk}`,
    );
    lines.push(`    facts: ${cluster.headlineFacts.join("; ")}`);
    if (cluster.exitContext) {
      const exitSummary = formatExitContextSummary(cluster.exitContext);
      if (exitSummary) lines.push(`    exit context: ${exitSummary}`);
    }
    if (cluster.memberCandidateIds.length > 0) {
      lines.push(`    member candidate IDs: ${cluster.memberCandidateIds.join(", ")}`);
    }
  }
}

export function pushEditorialCandidateLines(lines: string[], data: DigestInputData): void {
  const candidates = data.editorialCandidates ?? [];
  if (candidates.length === 0) return;

  const usable = candidates.filter((candidate) => !candidate.suppressReason).slice(0, 8);
  const suppressed = candidates.filter((candidate) => candidate.suppressReason).slice(0, 5);

  lines.push("", "Editorial Candidates (lead from these unless a higher candidate is suppressed):");
  for (const candidate of usable) {
    const symbols = candidate.symbols.length > 0 ? ` | coins=${candidate.symbols.join(",")}` : "";
    lines.push(
      `  ${candidate.id} | ${candidate.kind}/${candidate.novelty}${symbols} | impact/severity=${candidate.impactScore} | confidence=${candidate.confidence} | artifactRisk=${candidate.artifactRisk}`,
    );
    lines.push(`    facts: ${candidate.headlineFacts.join("; ")}`);
    lines.push(`    why: ${candidate.whyItMatters}`);
  }

  if (suppressed.length > 0) {
    lines.push("Suppressed or noisy candidates (do NOT lead with these):");
    for (const candidate of suppressed) {
      lines.push(
        `  ${candidate.id} | ${candidate.kind}/${candidate.novelty} | impact=${candidate.impactScore} | artifactRisk=${candidate.artifactRisk} | reason=${candidate.suppressReason}`,
      );
      lines.push(`    facts: ${candidate.headlineFacts.join("; ")}`);
    }
  }
}

export function pushMomentumLines(lines: string[], data: DigestInputData): void {
  const candidates = data.editorialCandidates ?? [];
  const momentum = selectMomentumCandidates(candidates);
  if (momentum.length === 0) return;
  lines.push("", "Momentum Candidates (active developing signals):");
  for (const candidate of momentum) {
    const symbols = candidate.symbols.length > 0 ? ` | coins=${candidate.symbols.join(",")}` : "";
    lines.push(
      `  ${candidate.id} | ${candidate.kind}/${candidate.novelty}${symbols} | impact=${candidate.impactScore}`,
    );
    lines.push(`    why it may keep moving: ${candidate.whyItMatters}`);
  }
}

export function pushDigestIntelligenceLines(lines: string[], data: DigestInputData, regime: ReturnType<typeof classifyRegime>): void {
  if (data.riskTape && data.riskTape.length > 0) {
    lines.push("", "Risk Tape (compact reader-facing state):");
    for (const item of data.riskTape) {
      lines.push(`  ${item.label}: ${item.value} | tone=${item.tone}${item.detail ? ` | ${item.detail}` : ""}`);
    }
  }

  const change = data.changeSummary;
  if (change) {
    lines.push("", `What changed since yesterday${change.previousDate ? ` (${change.previousDate})` : ""}:`);
    if (change.newSignals.length > 0) {
      lines.push(`  New: ${change.newSignals.map((item) => `${item.label} (${item.detail})`).join("; ")}`);
    }
    if (change.worsenedSignals.length > 0) {
      lines.push(`  Worsened: ${change.worsenedSignals.map((item) => `${item.label} (${item.detail})`).join("; ")}`);
    }
    if (change.improvedSignals.length > 0) {
      lines.push(`  Improved: ${change.improvedSignals.map((item) => `${item.label} (${item.detail})`).join("; ")}`);
    }
    if (change.resolvedSignals.length > 0) {
      lines.push(`  Cleared: ${change.resolvedSignals.map((item) => `${item.label} (${item.detail})`).join("; ")}`);
    }
    if (change.repeatedSignals.length > 0) {
      lines.push(`  Still present: ${change.repeatedSignals.map((item) => item.label).join("; ")}`);
    }
  }

  if (data.forwardLookOutcomes && data.forwardLookOutcomes.length > 0) {
    lines.push("", "Yesterday's watch-level outcomes:");
    for (const outcome of data.forwardLookOutcomes) {
      lines.push(`  ${outcome.status.toUpperCase()}: ${outcome.label} | ${outcome.detail}`);
    }
  }

  if (data.nextTriggers && data.nextTriggers.length > 0) {
    lines.push("", "Watch Levels (optional; include one in market/holder terms only if material, never force a threshold ending):");
    for (const trigger of data.nextTriggers) {
      lines.push(`  ${trigger.id} | ${trigger.label} | ${trigger.thresholdLabel} | ${trigger.detail}`);
    }
  }

  if (data.calmNarrativeFrame && regime === "CALM") {
    lines.push("", `Calm Narrative Frame: ${data.calmNarrativeFrame.label} | ${data.calmNarrativeFrame.detail}`);
  }
}
