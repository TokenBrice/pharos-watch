import { formatPercentFromRatio } from "@shared/lib/format";
import { getLiveReserveAdapterMaxUnknownExposurePct } from "@shared/lib/live-reserve-adapter-metadata";
import { canonicalizeDecimal } from "@shared/lib/protocol-api-sources/decimal";
import { accountableInstant, EXPOSURE_SPLIT_TIMELINE_MAX_GAP_SECONDS } from "../../lib/live-reserves/accountable-evidence";
import { decimalNumberFromBigInt } from "../../lib/bigint";

import type { AccountableReserves } from "./accountable-types";
import { extractOptionalReserveScalar, reserveTotalValue } from "./accountable-buckets";
import { computeUnknownExposurePct, reserveDegradedWarning, reserveInfoWarning } from "./helpers";

const TOTAL_RESERVES_RELATIVE_TOLERANCE = 0.01;
export const TOTAL_RESERVES_ABSOLUTE_TOLERANCE = 1;
/** The dashboard publishes `collateralization` to six decimals, so cent-level rounding of the
 *  reserve/supply inputs moves a derived ratio by <1e-6. This stays far below the ~2e-2 spread
 *  between the gross and net-of-protocol-owned bases it has to tell apart. */
const COLLATERALIZATION_RECONCILIATION_TOLERANCE = 1e-4;

/** Which denominator the dashboard's headline `collateralization` is actually built on.
 *  Most Accountable feeds report gross total_reserves/total_supply, but the self-hosted Apyx
 *  instance reports the ratio net of protocol-owned inventory and liquidity on *both* sides,
 *  which reads ~2pp lower than the gross ratio. Deriving the basis instead of assuming it keeps
 *  the reported number from being curated as a gross coverage fact. */
type CollateralizationBasis = "gross" | "net-of-protocol-owned" | "unreconciled" | "underived";

interface CollateralizationReconciliation {
  basis: CollateralizationBasis;
  reportedRatio: number;
  supplyUsd?: number;
  totalReservesUsd?: number;
  protocolOwnedUsd?: number;
  grossRatio?: number;
  netRatio?: number;
}

export function reconcileCollateralization(
  reportedRatio: number,
  totalReserves: number | undefined,
  totalSupply: number | undefined,
  protocolOwnedUsd: number | undefined,
): CollateralizationReconciliation {
  if (totalReserves == null || totalSupply == null) {
    return { basis: "underived", reportedRatio };
  }

  const grossRatio = totalReserves / totalSupply;
  const netDenominator = protocolOwnedUsd == null ? null : totalSupply - protocolOwnedUsd;
  const netRatio =
    protocolOwnedUsd != null && netDenominator != null && netDenominator > 0
      ? (totalReserves - protocolOwnedUsd) / netDenominator
      : null;
  const matches = (candidate: number) =>
    Math.abs(candidate - reportedRatio) <= COLLATERALIZATION_RECONCILIATION_TOLERANCE;

  return {
    basis: matches(grossRatio)
      ? "gross"
      : netRatio != null && matches(netRatio)
        ? "net-of-protocol-owned"
        : "unreconciled",
    reportedRatio,
    supplyUsd: totalSupply,
    totalReservesUsd: totalReserves,
    ...(protocolOwnedUsd != null ? { protocolOwnedUsd } : {}),
    grossRatio,
    ...(netRatio != null ? { netRatio } : {}),
  };
}

/** The only ratios allowed to populate the canonical `collateralizationRatio` field - and the
 *  coverage warnings built from it: a gross or reviewed-net basis, recomputable by any reader
 *  from the published reserve/supply totals. An `unreconciled` headline (matches no derivable
 *  denominator) and an `underived` one (no totals published at all) have no reproducible basis,
 *  so they publish `reportedCollateralizationRatio` instead of claiming measured coverage. */
export function canonicalCollateralizationRatio(reconciliation: CollateralizationReconciliation): number | null {
  switch (reconciliation.basis) {
    case "gross":
      return reconciliation.grossRatio!;
    case "net-of-protocol-owned":
      return reconciliation.netRatio!;
    default:
      return null;
  }
}

/** Suffix appended to the undercollateralization warning so the headline percentage can never be
 *  read as gross liability coverage without the denominator it was computed on. */
export function collateralizationBasisSuffix(reconciliation: CollateralizationReconciliation): string {
  return reconciliation.basis === "net-of-protocol-owned"
    ? ` net of protocol-owned reserves (gross reserves/supply ${formatPercentFromRatio(reconciliation.grossRatio!)})`
    : "";
}

export function buildCollateralizationReconciliationWarning(
  reconciliation: CollateralizationReconciliation,
) {
  if (reconciliation.basis !== "unreconciled") return null;
  const derived = [
    `gross reserves/supply ${reconciliation.grossRatio!.toFixed(6)}`,
    ...(reconciliation.netRatio != null
      ? [`net-of-protocol-owned ${reconciliation.netRatio.toFixed(6)}`]
      : []),
  ].join(", ");
  return reserveDegradedWarning(
    "collateralization-unreconciled",
    `Accountable dashboard collateralization ${reconciliation.reportedRatio} matches no derivable denominator (${derived}); the reported ratio is not a reproducible coverage measurement`,
  );
}

/** Coverage guard for the composition buckets. Under-coverage means the feed's own breakdown is
 *  incomplete relative to the reserve total, so the published mix would silently omit backing:
 *  that fails closed unless an unsigned exposure split declares a residual band.
 *  Over-coverage on a signed (netted) book is the issuer's own
 *  readable inconsistency - the levered gross legs are netted by the negative buckets, so the
 *  net can sit above the reserve total; it returns the signed residual for a degraded warning
 *  instead of failing the snapshot. */
export function validateBucketTotalAgainstReserves(
  breakdown: Array<{ name: string; value: number }>,
  totalReserves: number,
  bucket: string,
  options?: {
    excludeBuckets?: ReadonlySet<string>;
    hasSignedBuckets?: boolean;
    maxUnattributedResidualShare?: number;
  },
): number | null {
  const totalValue = sumReconciledBuckets(breakdown, options?.excludeBuckets);
  const exact = options?.maxUnattributedResidualShare == null ? null : reconcileUnattributedBacking(
    breakdown.filter((entry) => !options.excludeBuckets?.has(entry.name)).map((entry) => entry.value),
    totalReserves, options.maxUnattributedResidualShare,
  );
  const residual = exact ? -exact.residual : totalValue - totalReserves;
  if (exact && residual < 0) {
    if (exact.withinBand) return residual;
  } else if (isWithinTotalReservesTolerance(totalValue, totalReserves)) {
    return null;
  }
  if (residual > 0 && options?.hasSignedBuckets) return residual;
  throw new Error(`Accountable ${bucket} bucket total ${totalValue} does not match total_reserves ${totalReserves}`);
}

export function sumReconciledBuckets(
  breakdown: Array<{ name: string; value: number }>,
  excludeBuckets?: ReadonlySet<string>,
): number {
  return breakdown
    .filter((entry) => !(excludeBuckets?.has(entry.name)))
    .reduce((sum, entry) => sum + entry.value, 0);
}

function reconcileUnattributedBacking(values: readonly number[], totalReserves: number, maxShare: number) {
  const decimals = [...values, totalReserves, maxShare].map((value) => canonicalizeDecimal(String(value)).split("."));
  const scale = Math.max(...decimals.map(([, fraction = ""]) => fraction.length));
  const units = decimals.map(([whole, fraction = ""]) => BigInt(whole + fraction.padEnd(scale, "0")));
  const band = units.pop()!;
  const total = units.pop()!;
  const residual = total - units.reduce((sum, value) => sum + value, 0n);
  return {
    residual: decimalNumberFromBigInt(residual, scale),
    withinBand: residual > 0n && residual * 10n ** BigInt(scale) <= total * band,
  };
}

function isWithinTotalReservesTolerance(bucketTotal: number, totalReserves: number): boolean {
  const tolerance = Math.max(TOTAL_RESERVES_ABSOLUTE_TOLERANCE, totalReserves * TOTAL_RESERVES_RELATIVE_TOLERANCE);
  return Math.abs(bucketTotal - totalReserves) <= tolerance;
}

/** Reconciles a periodic exposure split against the dated timeline points that
 *  bracket its exposure_split_ts (latest at/before, earliest at/after). The live
 *  point stamped with the dashboard envelope `ts` moves on every fetch, so it is
 *  never a reconciliation anchor. The split is accepted when it matches either
 *  bracket within tolerance, then an explicitly permitted residual band;
 *  otherwise the nearer bracket is returned so the
 *  bucket-total guard reports the real gap. */
export function findExposureSplitBracketReserveTotal(
  reserves: AccountableReserves,
  sourceTimestamp: number,
  liveTimestamp: number | null,
  bucketTotal: number,
  maxUnattributedResidualShare?: number,
  bucketValues?: readonly number[],
): { totalReserves: number; timestamp: number } {
  if (liveTimestamp == null) throw new Error("Accountable exposure_split cannot exclude the live point without a dashboard timestamp");
  const timeline = Array.isArray(reserves.timeline) ? reserves.timeline : [];
  const candidates = timeline.flatMap((point) => {
    const timestamp = accountableInstant(point?.ts);
    const totalReserves = reserveTotalValue(point?.reserves);
    return timestamp != null && timestamp !== liveTimestamp && totalReserves != null && totalReserves > 0
      ? [{ totalReserves, timestamp }]
      : [];
  });
  if (candidates.length === 0) {
    throw new Error("Accountable exposure_split has no valid timeline reserve total for reconciliation");
  }
  const before = candidates.filter((point) => point.timestamp <= sourceTimestamp)
    .reduce<typeof candidates[number] | null>((best, point) => (!best || point.timestamp > best.timestamp ? point : best), null);
  const after = candidates.filter((point) => point.timestamp >= sourceTimestamp)
    .reduce<typeof candidates[number] | null>((best, point) => (!best || point.timestamp < best.timestamp ? point : best), null);
  const brackets = [before, after]
    .filter((point): point is typeof candidates[number] => point != null
      && Math.abs(point.timestamp - sourceTimestamp) <= EXPOSURE_SPLIT_TIMELINE_MAX_GAP_SECONDS)
    .sort((left, right) => Math.abs(left.timestamp - sourceTimestamp) - Math.abs(right.timestamp - sourceTimestamp));
  if (brackets.length === 0) {
    throw new Error("Accountable exposure_split has no contemporaneous timeline reserve total for reconciliation");
  }
  return brackets.find((point) => isWithinTotalReservesTolerance(bucketTotal, point.totalReserves))
    ?? brackets.find((point) => maxUnattributedResidualShare != null && bucketValues != null
      && reconcileUnattributedBacking(bucketValues, point.totalReserves, maxUnattributedResidualShare).withinBand)
    ?? brackets[0]!;
}

/** Signed buckets are always omitted from slice weights and named in metadata; the degraded
 *  effect is reserved for material omissions. Materiality rides the same adapter policy
 *  ceiling the `unmapped-bucket` warning uses (5% unless the declaration overrides it), so a
 *  fully unwound loop that nets to dust (observed: -$0.11 on a $64M book) stays informational
 *  while levered books whose netted legs move whole percents of reserves still degrade. A
 *  signed net above the reconciled reserve total is already material by the reconciliation
 *  tolerance, so it keeps the degraded effect regardless of the percentage. */
export function buildSignedBucketWarning(
  signedBuckets: Array<{ name: string; value: number }>,
  totalValue: number,
  signedResidual: number | null,
) {
  const signedValue = signedBuckets.reduce((sum, entry) => sum + Math.abs(entry.value), 0);
  const exposurePct = computeUnknownExposurePct(signedValue, totalValue);
  const residualSuffix = signedResidual == null
    ? ""
    : `; their signed total is ${signedResidual.toFixed(2)} USD above the reconciled reserve total`;
  const message = `Accountable signed exposure buckets are omitted from reserve slices: ${
    signedBuckets.map((entry) => entry.name).sort().join(", ")
  } (${exposurePct.toFixed(2)}% of positive reserve buckets)${residualSuffix}`;
  return exposurePct > getLiveReserveAdapterMaxUnknownExposurePct("accountable") || signedResidual != null
    ? reserveDegradedWarning("signed-negative-bucket", message)
    : reserveInfoWarning("signed-negative-bucket", message);
}

export const APYX_SOURCE_PROFILE = {
  coinId: "apxusd-apyx",
  layout: "reserves-types",
  bucket: "reserves_split",
  basis: "net-external-reserves",
  selfClaims: [["Inventory", "inventory"], ["Protocol Owned Liquidity", "pol"]],
  requestOrigin: "https://accountable.apyx.fi",
  requestReferer: "https://accountable.apyx.fi/",
} as const;

/** Reviewed Apyx non-reserve own claims: https://docs.apyx.fi/collateral-and-custody/accountable-dashboard */
export function reconcileApyxExternalReserves(
  reserves: AccountableReserves,
  breakdown: Array<{ name: string; value: number }>,
  reportedRatio: number,
) {
  const grossReservesUsd = extractOptionalReserveScalar(reserves.total_reserves, "total_reserves", { requirePositive: true });
  const grossSupplyUsd = extractOptionalReserveScalar(reserves.total_supply, "total_supply", { requirePositive: true });
  const excludedSelfClaims = APYX_SOURCE_PROFILE.selfClaims.map(([name, field]) => {
    const rows = breakdown.filter((row) => row.name === name);
    const scalar = extractOptionalReserveScalar(reserves[field], field);
    if (rows.length !== 1 || scalar == null || !Number.isFinite(scalar) || scalar < 0 || !Number.isFinite(rows[0]!.value) || rows[0]!.value < 0 || Math.abs(rows[0]!.value - scalar) > 1) {
      throw new Error(`Accountable Apyx self-claim ${name} does not reconcile to its reserve scalar`);
    }
    return { name: name!, valueUsd: scalar };
  });
  const excludedSelfClaimsUsd = excludedSelfClaims.reduce((sum, row) => sum + row.valueUsd, 0);
  const grossBucketSum = breakdown.reduce((sum, row) => sum + row.value, 0);
  if (grossReservesUsd == null || grossSupplyUsd == null || !Number.isFinite(grossReservesUsd) || !Number.isFinite(grossSupplyUsd)
    || !Number.isFinite(grossBucketSum) || !Number.isFinite(excludedSelfClaimsUsd)
    || breakdown.some((row) => !Number.isFinite(row.value) || row.value < 0)
    || Math.abs(grossBucketSum - grossReservesUsd) > 1) {
    throw new Error("Accountable Apyx gross asset/supply accounting is incomplete");
  }
  const netExternalReservesUsd = grossReservesUsd - excludedSelfClaimsUsd;
  const netRedeemableClaimsUsd = grossSupplyUsd - excludedSelfClaimsUsd;
  const netCoverageRatio = netExternalReservesUsd / netRedeemableClaimsUsd;
  if (netExternalReservesUsd <= 0 || netRedeemableClaimsUsd <= 0 || !Number.isFinite(netCoverageRatio) || !Number.isFinite(reportedRatio)
    || Math.abs(netCoverageRatio - reportedRatio) > COLLATERALIZATION_RECONCILIATION_TOLERANCE) {
    throw new Error("Accountable Apyx net reserve/claim denominator does not reconcile to collateralization");
  }
  return { basis: APYX_SOURCE_PROFILE.basis, grossReservesUsd, grossSupplyUsd, excludedSelfClaims,
    excludedSelfClaimsUsd, netExternalReservesUsd, netRedeemableClaimsUsd, netCoverageRatio };
}
