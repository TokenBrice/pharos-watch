import type { DigestInputData, DigestNextTrigger } from "@shared/types/digest";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { PSI_NATIVE_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/depeg-quote-domain";

type Depeg = DigestInputData["topDepegs"][number];

/** Run-local canonical evidence, never the prompt's capped presentation sets. */
export interface DigestEvidence {
  activeDepegs?: Depeg[];
  recoveredDepegs?: NonNullable<DigestInputData["resolvedDepegs"]>;
  dews?: Array<{ stablecoinId: string; symbol: string; band: string }>;
  yields?: Array<{ stablecoinId: string; symbol: string; currentApy: number }>;
  liquidity?: Array<{ stablecoinId: string; symbol: string; currentScore: number }>;
}

export function describeDigestDepeg(depeg: Depeg) {
  const bps = depeg.currentBps ?? depeg.bps;
  const fallback = depeg.severityBasis === "peak-fallback";
  const peerPeak = depeg.peakBasis === "peer-relative";
  const direction = bps >= 0 ? "above" : "below";
  const reference = fallback && peerPeak ? "the peer median" : "peg";
  const qualifier = fallback ? " (stored peak; live price unavailable)" : "";
  const severity = `${Math.abs(bps)} bps ${direction} ${reference}${qualifier}`;
  const { peakBps } = depeg;
  let historicalPeak: string | null = null;
  if (!fallback && peakBps != null && (peerPeak || Math.abs(peakBps) !== Math.abs(bps))) {
    historicalPeak = `${Math.abs(peakBps)} bps`;
    if (peerPeak) historicalPeak += ` ${peakBps >= 0 ? "above" : "below"} the peer median`;
  }
  return { severity, historicalPeak, fallback };
}

export function currentDepegBps(depeg: Depeg, generatedAt?: number): number | null {
  const observedAt = depeg.priceObservedAt;
  // The collector admitted a native-peg quote under the event-native policy
  // (six hours); a USD-reference row uses the depeg primary-price budget.
  const maxAgeSec = depeg.quoteMode === "native-peg"
    ? PSI_NATIVE_EVIDENCE_MAX_AGE_SEC
    : DEPEG_PRIMARY_PRICE_MAX_AGE_SEC;
  if (depeg.severityBasis !== "current" || !Number.isFinite(depeg.currentBps)
    || !(depeg.pegReference != null && depeg.pegReference > 0)
    || observedAt == null || generatedAt == null || observedAt > generatedAt
    || generatedAt - observedAt > maxAgeSec) return null;
  return Math.abs(depeg.currentBps!);
}

export function comparableDepegs(current: Depeg, previous: Depeg, data: DigestInputData, previousData: DigestInputData): boolean {
  return current.stablecoinId != null && current.stablecoinId === previous.stablecoinId
    && current.startedAt != null && current.startedAt === previous.startedAt
    // Two current-basis USD rows were each measured against that run's reference;
    // anything else (native-quote or legacy latched rows) must share the reference.
    && (current.pegReference === previous.pegReference
      || (current.quoteMode === "usd" && previous.quoteMode === "usd"
        && current.pegReferenceBasis === "current" && previous.pegReferenceBasis === "current"))
    && current.direction === previous.direction
    && currentDepegBps(current, data.dataQuality?.generatedAt) != null
    && currentDepegBps(previous, previousData.dataQuality?.generatedAt) != null
    && current.priceObservedAt! > previous.priceObservedAt!;
}

/** Never fall back to a colliding symbol when an ID is available. */
export function findTriggerTarget<T extends { stablecoinId?: string; symbol: string }>(rows: readonly T[], trigger: Pick<DigestNextTrigger, "symbol" | "stablecoinId">): T | undefined {
  if (trigger.stablecoinId) return rows.find((row) => row.stablecoinId === trigger.stablecoinId);
  const matches = rows.filter((row) => row.symbol.toUpperCase() === trigger.symbol?.toUpperCase());
  return matches.length === 1 ? matches[0] : undefined;
}
