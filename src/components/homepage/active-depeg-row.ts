import { classifyOpenIncidentCoverage, classifyOpenIncidentTier } from "@shared/lib/active-depegs";
import type { OpenIncidentSnapshot, PegSummaryCoin } from "@shared/types/peg";
import { holderExposureUsd } from "@/components/depeg/depeg-resolver-book-summary";
import { readUnroundedPublishedDeviation } from "@/lib/current-peg";

export function buildActiveDepegRow(
  coin: PegSummaryCoin,
  incident: OpenIncidentSnapshot | undefined,
  marketCapUsd: number | null,
  clockSec: number,
  horizonClockSec: number,
) {
  const { deviationBps: bps, referenceNote } = readUnroundedPublishedDeviation(
    coin.pegCurrency, coin, undefined, clockSec > 0 ? clockSec : undefined,
  );
  return {
    id: coin.id,
    symbol: coin.symbol ?? coin.id,
    pegCurrency: coin.pegCurrency,
    bps,
    referenceNote,
    marketCapUsd,
    exposureUsd: holderExposureUsd(marketCapUsd, bps),
    evidence: classifyOpenIncidentCoverage(incident?.coverage, clockSec),
    tier: classifyOpenIncidentTier(incident, horizonClockSec),
  };
}
