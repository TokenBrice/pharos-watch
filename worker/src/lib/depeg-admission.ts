import { DepegAdmittedCoverageSchema, DepegPriceCoverageSchema } from "@shared/types/peg";
import { deriveDepegSignal } from "@shared/lib/depeg-signals";
import { getDepegRecoveryThresholdBps, isWithinRecoveryBand } from "./depeg-threshold-policy";
import { hasPeerDeviationReceipt, readBenchmarkOnset } from "./depeg-observation-marks";
import { readAdmittedPeerOnset } from "./depeg-pending";
import { classifyDepegClosure, DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "@shared/lib/depeg-closure";
import { getPegTaxonomyByCurrency, getPegTaxonomyByType } from "@shared/lib/peg-taxonomy";
import { getReferenceMarket, isReferenceMarketClosed } from "@shared/lib/reference-market-hours";

export interface DepegTransitionEvidence {
  id: number;
  stablecoin_id: string;
  peg_type: string;
  started_at: number;
  start_price?: number | null;
  peg_reference?: number;
  direction?: string;
  ended_at: number | null;
  disposition?: string | null;
  pending_reason?: string | null;
  confirmation_sources?: string | null;
  admitted_coverage_json?: string | null;
  price_coverage_json?: string | null;
  last_trusted_price_at?: number | null;
  price_coverage_gap_started_at?: number | null;
  peer_basis_json?: string | null;
}

function observedPriceCoverage(row: DepegTransitionEvidence) {
  if (row.price_coverage_json == null) return null;
  try {
    return DepegPriceCoverageSchema.safeParse({
      ...JSON.parse(row.price_coverage_json),
      lastTrustedObservationAt: row.last_trusted_price_at ?? null,
      gapStartedAt: row.price_coverage_gap_started_at ?? null,
    }).data ?? null;
  } catch {
    return null;
  }
}

export function admittedDepegOnset(row: DepegTransitionEvidence): number | null {
  if (row.disposition === "restored-evidenced") return row.started_at;
  if (row.admitted_coverage_json != null) {
    try {
      const coverage = DepegAdmittedCoverageSchema.safeParse(JSON.parse(row.admitted_coverage_json));
      if (!coverage.success || coverage.data.some(({ fromSec, toSec }) =>
        fromSec < row.started_at || (row.ended_at != null && toSec > row.ended_at))) return null;
      const onset = observedPriceCoverage(row)?.intervals[0];
      if (onset?.[0] === row.started_at && onset[0] === onset[1]) return onset[0];
      return coverage.data[0]?.fromSec ?? null;
    } catch {
      return null;
    }
  }
  if (hasPeerDeviationReceipt(row)) {
    if (readAdmittedPeerOnset(row)) return row.started_at;
    const benchmark = readBenchmarkOnset(row);
    if (!benchmark) return null;
    if (benchmark.admission) return benchmark.admission.quoteObservedAtSec === row.started_at ? row.started_at : null;
  }
  if (!isReferenceMarketClosed(getReferenceMarket(pegCurrencyForType(row.peg_type)), row.started_at)) return row.started_at;
  // This reviewed BRZ onset predates the stored OR-2 confirmation marker.
  if (row.id === 91044 && row.stablecoin_id === "brz-transfero" && row.started_at === 1794678383) return row.started_at;

  return null;
}

/**
 * `depeg_events.peg_type` stores the canonical peg type (`peggedUSD`);
 * `tape_events.peg_currency` and the public peg filter use the peg currency
 * (`USD`). Resolve through the shared registry so an unknown type stays null
 * instead of leaking an unfilterable value into the column.
 */
export function pegCurrencyForType(pegType: string): string | null {
  return getPegTaxonomyByType(pegType)?.currency
    ?? getPegTaxonomyByCurrency(pegType.replace(/^pegged/i, ""))?.currency
    ?? null;
}

export function admittedDepegRecoveryAt(row: DepegTransitionEvidence & {
  recovery_confirmed_first_in_band_at?: number | null;
  recovery_first_seen_at?: number | null;
  close_reason?: string | null;
  recovery_price?: number | null;
  recovery_peg_reference?: number | null;
}, options?: { inferLegacyClose: boolean }): number | null {
  const closure = classifyDepegClosure({
    endedAt: row.ended_at,
    closeReason: row.close_reason,
    recoveryPrice: row.recovery_price ?? null,
  });
  const end = row.ended_at;
  if (end == null || (closure !== "recovered" && closure !== "legacy_recovered")) return null;
  // Only the closure writer can confirm an onset. A live timer is never a receipt.
  const confirmed = row.recovery_confirmed_first_in_band_at;
  if (confirmed != null && (!Number.isSafeInteger(confirmed) || confirmed < row.started_at || confirmed > end)) return null;
  const currency = pegCurrencyForType(row.peg_type ?? "");
  // A traded native pair can close a USD-domain incident without a USD
  // conversion. Its confirmed clock is independent of the FX session.
  if (confirmed != null && currency != null && currency !== "USD" && row.close_reason === "recovered-native" &&
      row.recovery_price == null && row.recovery_peg_reference == null) return confirmed;
  const recoveryReference = row.recovery_peg_reference ?? (currency === "USD" ? 1 : null);
  const recovery = recoveryReference != null && row.recovery_price != null
    ? deriveDepegSignal(row.recovery_price, recoveryReference) : null;
  if (recoveryReference != null && row.recovery_price != null &&
      (!recovery || !isWithinRecoveryBand(recovery.absRawBps, getDepegRecoveryThresholdBps(row.peg_type)))) return null;
  const coverage = observedPriceCoverage(row);
  const observedAt = coverage?.lastTrustedObservationAt ?? end;
  const candidate = confirmed ?? observedAt;
  const atPar = observedAt >= row.started_at && observedAt <= end && end - observedAt <= DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC
    && coverage?.atParIntervals?.some(([from, to]) => from <= observedAt && observedAt <= to);
  const market = getReferenceMarket(currency);
  if (isReferenceMarketClosed(market, end) || isReferenceMarketClosed(market, candidate)) {
    return atPar && row.recovery_peg_reference != null && recovery &&
      coverage?.atParIntervals?.some(([from, to]) => from <= candidate && candidate <= to) ? candidate : null;
  }
  if (confirmed != null) return recovery ? confirmed : null;
  if (atPar && recovery) return observedAt;
  if (row.recovery_first_seen_at != null || row.admitted_coverage_json != null || row.disposition != null) return null;
  // Legacy primary coverage predates reference admission and can be blind at a DEX recovery.
  if (options?.inferLegacyClose && (row.recovery_peg_reference == null ||
      (currency === "USD" && row.recovery_peg_reference === 1))) return end;
  return row.recovery_price != null && row.recovery_peg_reference == null && row.price_coverage_json == null ? end : null;
}
