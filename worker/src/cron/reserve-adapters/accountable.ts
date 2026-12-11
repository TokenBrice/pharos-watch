import { z } from "zod";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { formatPercentFromRatio } from "@shared/lib/format";
import { getLiveReserveAdapterMaxUnknownExposurePct, parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import type { AdapterContext, AdapterResult } from "./types";
import {
  buildCoverageShortfallWarnings,
  buildUnknownExposureWarning,
  computeUnknownExposurePct,
  fetchJsonAdapterInput,
  freshnessMetadataFromTimestamp,
  parseTimestampLikeToUnixSeconds,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
  sourceKeySlug,
} from "./helpers";
import { buildBrowserHeaders } from "./request";
import { coerceFiniteNumber, isRecord } from "@shared/lib/type-guards";
import { canonicalizeDecimal } from "@shared/lib/protocol-api-sources/decimal";
import { accountableInstant, EXPOSURE_SPLIT_TIMELINE_MAX_GAP_SECONDS } from "../../lib/live-reserves/accountable-evidence";
import { decimalNumberFromBigInt } from "../../lib/bigint";

const AccountableTimelinePointSchema = z.object({
  ts: z.unknown().optional(),
  reserves: z.unknown().optional(),
});

const AccountableReservesSchema = z.object({
  interval: z.string().optional(),
  verifiability: z.union([z.string(), z.number()]).optional(),
  total_reserves: z.unknown().optional(),
  total_supply: z.unknown().optional(),
  inventory: z.unknown().optional(),
  pol: z.unknown().optional(),
  type: z.record(z.string(), z.unknown()).nullish(),
  reserves_split: z.unknown().optional(),
  deployment: z.record(z.string(), z.unknown()).nullish(),
  type_split: z.record(z.string(), z.unknown()).nullish(),
  stablecoin_split: z.record(z.string(), z.unknown()).nullish(),
  exposure_split: z.record(z.string(), z.unknown()).nullish(),
  exposure_split_ts: z.unknown().optional(),
  protocol_split: z.record(z.string(), z.unknown()).nullish(),
  nested_split: z.record(z.string(), z.unknown()).nullish(),
  timeline: z.array(AccountableTimelinePointSchema).optional(),
});

/** Envelope of the Accountable dashboard. Bucket values stay `unknown` because
 *  `requireAccountableBucketValue` parses each reviewed bucket shape itself. */
const AccountableDashboardResponseSchema = z.object({
  res: z.string(),
  data: z.object({
    collateralization: z.union([z.number(), z.string()]).nullish(),
    ts: z.union([z.string(), z.number()]).optional(),
    reserves: AccountableReservesSchema.optional(),
    /** Root-level category breakdown used by the `asset-breakdown` layout. Each key is a
     *  strategy/custody category whose value is an object whose nested entries sum to the
     *  category's USD value (e.g. Tori's four categories). */
    assetBreakdown: z.record(z.string(), z.unknown()).nullish(),
  }).optional(),
});
type AccountableDashboardResponse = z.output<typeof AccountableDashboardResponseSchema>;

type AccountableParams = LiveReserveAdapterParamsByKey["accountable"];

const TORI_PRIVATE_EQUITY_BUCKET = "Delta-Neutral Equity Arbitrage";
/** Relative tolerance (10 bps) for admitting Tori's zero equity-arbitrage bucket when
 *  remaining positive buckets reconcile to `total_reserves` across live on-chain/off-chain ticks. */
const TORI_PRIVATE_ZERO_RELATIVE_TOLERANCE = 0.001;

const VALID_BUCKETS = new Set(["type", "reserves_split", "deployment", "type_split", "stablecoin_split", "exposure_split", "protocol_split"]);
const TOTAL_RESERVES_RELATIVE_TOLERANCE = 0.01;
const TOTAL_RESERVES_ABSOLUTE_TOLERANCE = 1;
const NESTED_HOLDINGS_ABSOLUTE_TOLERANCE_USD = 0.01;
const NESTED_HOLDINGS_RELATIVE_TOLERANCE = 1e-9;
/** The dashboard publishes `collateralization` to six decimals, so cent-level rounding of the
 *  reserve/supply inputs moves a derived ratio by <1e-6. This stays far below the ~2e-2 spread
 *  between the gross and net-of-protocol-owned bases it has to tell apart. */
const COLLATERALIZATION_RECONCILIATION_TOLERANCE = 1e-4;

function parseAccountableParams(config: LiveReservesConfig): AccountableParams {
  const params = parseLiveReserveAdapterParams("accountable", config.params);
  if (params.bucket != null && !VALID_BUCKETS.has(params.bucket)) {
    throw new Error(`accountable: invalid bucket "${params.bucket}", expected one of: ${[...VALID_BUCKETS].join(", ")}`);
  }
  return params;
}

/** Bucket values arrive in several reviewed shapes: a bare number, the empty-key wrapper the
 *  hosted Accountable feeds now publish for every bucket (`{ "": -7311212.03 }`), a
 *  `{ value: n }` / `{ usd: n }` record, a category-labelled map, or Tori's nested
 *  asset-breakdown tree. Anything that does not resolve to a finite number is a parse failure
 *  and throws; signed values resolve like any other and are reported downstream instead of
 *  failing the snapshot. */
function extractAccountableBucketValue(value: unknown, depth = 0): number | null {
  const direct = coerceFiniteNumber(value);
  if (direct != null) return direct;
  if (depth > 1) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === "") return coerceFiniteNumber(record[""]);

  for (const key of ["value", "usd", "amount", "total"]) {
    const numeric = coerceFiniteNumber(record[key]);
    if (numeric != null) return numeric;
  }

  const childValues = Object.values(record).map((nested) => extractAccountableBucketValue(nested, depth + 1));
  if (childValues.length === 0 || childValues.some((numeric) => numeric == null)) return null;
  return (childValues as number[]).reduce((sum, numeric) => sum + numeric, 0);
}

function requireAccountableBucketValue(name: string, value: unknown, bucket: string, rowIndex?: number): number {
  const numeric = extractAccountableBucketValue(value);
  if (numeric == null) {
    const field = rowIndex == null ? `${bucket} bucket "${name}"` : `${bucket}[${rowIndex}].value`;
    const valueType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    throw new Error(`Accountable ${field} has invalid value (${valueType})`);
  }
  return numeric;
}

function extractRecordBucketEntries(
  entries: Record<string, unknown> | null | undefined,
  bucket: string,
): Array<{ name: string; value: number }> {
  return Object.entries(entries ?? {}).map(([name, value]) => ({
    name,
    value: requireAccountableBucketValue(name, value, bucket),
  }));
}

/** Split only categories with explicitly reviewed descendant keys. Tori's dashboard
 * carries the chain totals in assetBreakdown and the constituent values in nested_split. */
function extractAssetBreakdownEntries(
  data: NonNullable<AccountableDashboardResponse["data"]>,
  params: AccountableParams,
): Array<{ name: string; value: number }> {
  const entries: Array<{ name: string; value: number }> = [];
  const walk = (name: string, value: unknown): void => {
    const reviewedChildren = Object.keys(params.riskMap ?? {}).some((key) => key.startsWith(`${name}/`));
    if (!reviewedChildren) {
      entries.push({ name, value: requireAccountableBucketValue(name, value, "asset-breakdown") });
      return;
    }
    const tree = typeof value === "object" && value != null
      ? value
      : data.reserves?.nested_split?.[name.slice(name.lastIndexOf("/") + 1)];
    if (!tree || typeof tree !== "object" || Array.isArray(tree)) {
      throw new Error(`Accountable nested holdings unavailable for "${name}"`);
    }
    const children = Object.entries(tree);
    const childTotal = children.reduce((sum, [key, child]) =>
      sum + requireAccountableBucketValue(`${name}/${key}`, child, "asset-breakdown"), 0);
    const parentTotal = requireAccountableBucketValue(name, value, "asset-breakdown");
    const tolerance = Math.max(
      NESTED_HOLDINGS_ABSOLUTE_TOLERANCE_USD,
      NESTED_HOLDINGS_RELATIVE_TOLERANCE * Math.abs(parentTotal),
    );
    if (children.length === 0 || Math.abs(childTotal - parentTotal) > tolerance) {
      throw new Error(`Accountable nested holdings do not reconcile for "${name}"`);
    }
    for (const [key, child] of children) walk(`${name}/${key}`, child);
  };
  for (const [name, value] of Object.entries(data.assetBreakdown ?? {})) walk(name, value);
  return entries;
}

function extractReservesSplitEntries(value: unknown): Array<{ name: string; value: number }> {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new Error("Accountable reserves_split bucket must be an array");
  }

  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Accountable reserves_split entry ${index} is invalid`);
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim() === "") {
      throw new Error(`Accountable reserves_split entry ${index} has invalid name`);
    }
    return {
      name: record.name,
      value: requireAccountableBucketValue(record.name, record.value, "reserves_split", index),
    };
  });
}

function extractBucketEntries(
  reserves: NonNullable<NonNullable<AccountableDashboardResponse["data"]>["reserves"]>,
  bucket: NonNullable<AccountableParams["bucket"]>,
): Array<{ name: string; value: number }> {
  switch (bucket) {
    case "type":
      return extractRecordBucketEntries(reserves.type, bucket);
    case "reserves_split":
      return extractReservesSplitEntries(reserves.reserves_split);
    case "deployment":
      return extractRecordBucketEntries(reserves.deployment, bucket);
    case "type_split":
      return extractRecordBucketEntries(reserves.type_split, bucket);
    case "stablecoin_split":
      return extractRecordBucketEntries(reserves.stablecoin_split, bucket);
    case "exposure_split":
      return extractRecordBucketEntries(reserves.exposure_split, bucket);
    case "protocol_split":
      return extractRecordBucketEntries(reserves.protocol_split, bucket);
    default:
      return [];
  }
}

// A total is a scalar, never a sum of whichever component keys survive
// (e.g. Yuzu's value_rwa is only a subset of the backing assets).
function reserveTotalValue(value: unknown): number | null {
  if (!isRecord(value)) return coerceFiniteNumber(value);
  const field = ["value", "usd", "amount", "total", ""].find((key) => key in value);
  return field == null ? null : coerceFiniteNumber(value[field]);
}

function extractOptionalReserveScalar(
  value: unknown,
  field: string,
  options?: { requirePositive?: boolean },
): number | undefined {
  if (value == null) return undefined;
  const numeric = field === "total_reserves" ? reserveTotalValue(value) : extractAccountableBucketValue(value);
  if (numeric == null || numeric < 0 || (options?.requirePositive && numeric === 0)) {
    throw new Error(`Accountable ${field} has invalid value: ${String(value)}`);
  }
  return numeric;
}

/** Sum of the reserve components the issuer holds itself (unsold inventory plus
 *  protocol-owned liquidity). Absent unless the feed publishes at least one of them. */
function extractProtocolOwnedUsd(
  reserves: NonNullable<NonNullable<AccountableDashboardResponse["data"]>["reserves"]>,
): number | undefined {
  const inventory = extractOptionalReserveScalar(reserves.inventory, "inventory");
  const pol = extractOptionalReserveScalar(reserves.pol, "pol");
  if (inventory == null && pol == null) return undefined;
  return (inventory ?? 0) + (pol ?? 0);
}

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

function reconcileCollateralization(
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

/** The only ratios allowed to populate the canonical `collateralizationRatio` field — and the
 *  coverage warnings built from it: a gross or reviewed-net basis, recomputable by any reader
 *  from the published reserve/supply totals. An `unreconciled` headline (matches no derivable
 *  denominator) and an `underived` one (no totals published at all) have no reproducible basis,
 *  so they publish `reportedCollateralizationRatio` instead of claiming measured coverage. */
function canonicalCollateralizationRatio(reconciliation: CollateralizationReconciliation): number | null {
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
function collateralizationBasisSuffix(reconciliation: CollateralizationReconciliation): string {
  return reconciliation.basis === "net-of-protocol-owned"
    ? ` net of protocol-owned reserves (gross reserves/supply ${formatPercentFromRatio(reconciliation.grossRatio!)})`
    : "";
}

function buildCollateralizationReconciliationWarning(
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

/** A mapped bucket the dashboard reports as exactly zero would vanish from the published mix
 *  without any trace, so it still fails closed. Signed buckets are a distinct, reported case:
 *  they are excluded from slice weights and surfaced as a `signed-negative-bucket` warning
 *  (degraded only when the omitted exposure is material) instead. */
function validateMappedBucketValues(
  mapped: Array<{ name: string; value: number }>,
  bucket: string,
  privateZeroBucket?: string,
): void {
  const invalid = mapped.filter((entry) => entry.value === 0 && entry.name !== privateZeroBucket);
  if (invalid.length > 0) {
    throw new Error(`Accountable ${bucket} mapped bucket has zero value: ${invalid.map((entry) => entry.name).sort().join(", ")}`);
  }
}

/** Coverage guard for the composition buckets. Under-coverage means the feed's own breakdown is
 *  incomplete relative to the reserve total, so the published mix would silently omit backing:
 *  that fails closed unless an unsigned exposure split declares a residual band.
 *  Over-coverage on a signed (netted) book is the issuer's own
 *  readable inconsistency — the levered gross legs are netted by the negative buckets, so the
 *  net can sit above the reserve total; it returns the signed residual for a degraded warning
 *  instead of failing the snapshot. */
function validateBucketTotalAgainstReserves(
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

function sumReconciledBuckets(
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
function findExposureSplitBracketReserveTotal(
  reserves: NonNullable<NonNullable<AccountableDashboardResponse["data"]>["reserves"]>,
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
function buildSignedBucketWarning(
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

function buildDeploymentSnapshotMetadata(
  breakdown: Array<{ name: string; value: number }>,
  dashboardTimestamp: string | number | undefined,
  totalReserves: number | undefined,
) {
  const bucketTotal = breakdown.reduce((sum, entry) => sum + entry.value, 0);
  return {
    buckets: breakdown.map(({ name, value }) => ({ name, value })),
    bucketTotal,
    totalReserves: totalReserves ?? null,
    reconciliationResidual: totalReserves != null ? totalReserves - bucketTotal : null,
    dashboardTimestamp,
  };
}

const APYX_SOURCE_PROFILE = {
  coinId: "apxusd-apyx",
  layout: "reserves-types",
  bucket: "reserves_split",
  basis: "net-external-reserves",
  selfClaims: [["Inventory", "inventory"], ["Protocol Owned Liquidity", "pol"]],
  requestOrigin: "https://accountable.apyx.fi",
  requestReferer: "https://accountable.apyx.fi/",
} as const;

/** The Unitas dashboard API answers its own dashboard origin; non-browser egress can get a non-ok envelope. */
const UNITAS_XGLD_REQUEST_PROFILE = {
  coinId: "xgld-unitas",
  requestOrigin: "https://accountable.unitas.so",
  requestReferer: "https://accountable.unitas.so/",
} as const;

/** Reviewed Apyx non-reserve own claims: https://docs.apyx.fi/collateral-and-custody/accountable-dashboard */
function reconcileApyxExternalReserves(
  reserves: NonNullable<NonNullable<AccountableDashboardResponse["data"]>["reserves"]>,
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

export function adaptAccountableDashboard(
  payload: AccountableDashboardResponse | null,
  params: AccountableParams,
  coinId?: string,
  responseContext = "",
): AdapterResult {
  const invalidEnvelope = (reason: string) => new Error(`Accountable dashboard returned an invalid response: ${reason}${responseContext}`);
  if (!isRecord(payload)) throw invalidEnvelope("expected a JSON object");
  if (payload.res !== "ok") {
    const status = payload.res;
    // Name short status words (err, error, fail, forbidden); never echo arbitrary upstream text.
    const statusToken = typeof status === "string" && /^[a-z]{1,16}$/.test(status) ? status : null;
    throw invalidEnvelope(status === undefined ? "missing res status" :
      `non-ok res status (${statusToken ?? (status === null ? "null" : typeof status)})`);
  }
  if (!isRecord(payload.data)) throw invalidEnvelope("missing or non-object data field");
  if (!isRecord(payload.data.reserves)) throw invalidEnvelope("missing or non-object data.reserves field");

  const layout = params.layout ?? "reserves-types";
  const bucket = params.bucket ?? "type";
  const breakdownBucket = layout === "asset-breakdown" ? "asset-breakdown" : bucket;
  const breakdown = layout === "asset-breakdown"
    ? extractAssetBreakdownEntries(payload.data, params)
    : extractBucketEntries(payload.data.reserves, bucket);
  const nestedHoldings = layout === "asset-breakdown" && Object.keys(params.riskMap ?? {}).some((key) => key.includes("/"));
  if (breakdown.length === 0) {
    throw new Error(
      layout === "asset-breakdown"
        ? "Accountable asset-breakdown layout returned no asset categories"
        : `Unsupported Accountable bucket: ${bucket}`,
    );
  }

  const { riskMap = {}, renameMap = {}, sourceKeyMap = {}, coinIdMap = {}, depTypeMap = {} } = params;
  const totalReservesExcludeBuckets = new Set(params.totalReservesExcludeBuckets ?? []);
  if (params.accountingMode && (layout !== APYX_SOURCE_PROFILE.layout || bucket !== APYX_SOURCE_PROFILE.bucket || totalReservesExcludeBuckets.size > 0)) {
    throw new Error("Accountable Apyx accounting requires an unmodified reserves_split");
  }
  const collateralizationRatio = coerceFiniteNumber(payload.data.collateralization);
  if (collateralizationRatio == null || collateralizationRatio < 0) {
    throw new Error(`Accountable dashboard returned invalid collateralization: ${String(payload.data.collateralization)}`);
  }
  const selfIssuedAccounting = params.accountingMode
    ? reconcileApyxExternalReserves(payload.data.reserves, breakdown, collateralizationRatio)
    : null;
  const ownClaimNames = new Set<string>(selfIssuedAccounting?.excludedSelfClaims.map((row) => row.name) ?? []);
  const signedBuckets = breakdown.filter((entry) => entry.value < 0);
  // Signed net gaps cannot be added to positive slice weights without double counting.
  const maxUnattributedResidualShare = bucket === "exposure_split" && signedBuckets.length === 0
    ? params.maxUnattributedResidualShare : undefined;
  const reconciledBreakdown = breakdown.filter((entry) => !(totalReservesExcludeBuckets.has(entry.name) || ownClaimNames.has(entry.name)));
  const positiveBreakdown = reconciledBreakdown.filter((entry) => entry.value > 0);
  const mapped = positiveBreakdown.filter(({ name }) => name in riskMap);
  const totalReserves = extractOptionalReserveScalar(payload.data.reserves.total_reserves, "total_reserves", {
    requirePositive: true,
  });
  const toriEquity = coinId === "trusd-tori" && layout === "asset-breakdown"
    ? payload.data.assetBreakdown?.[TORI_PRIVATE_EQUITY_BUCKET] : undefined;
  const privateEquity = isRecord(toriEquity) && isRecord(toriEquity[TORI_PRIVATE_EQUITY_BUCKET])
    ? toriEquity[TORI_PRIVATE_EQUITY_BUCKET] : toriEquity;
  const toriPrivateZeroValue = privateEquity === 0 || (
    isRecord(privateEquity) && privateEquity.value === 0 &&
    (privateEquity.status == null || privateEquity.status === "private")
  );
  const toriZeroTolerance = totalReserves == null
    ? 0
    : Math.max(TOTAL_RESERVES_ABSOLUTE_TOLERANCE, totalReserves * TORI_PRIVATE_ZERO_RELATIVE_TOLERANCE);
  const verifiedPrivateZero = TORI_PRIVATE_EQUITY_BUCKET in riskMap &&
    toriPrivateZeroValue &&
    breakdown.some(({ name, value }) => name === TORI_PRIVATE_EQUITY_BUCKET && value === 0) &&
    totalReserves != null && signedBuckets.length === 0 &&
    positiveBreakdown.length > 0 && mapped.length > 0 &&
    Math.abs(sumReconciledBuckets(positiveBreakdown) - totalReserves) <= toriZeroTolerance;
  validateMappedBucketValues(
    breakdown.filter(({ name }) => name in riskMap && !ownClaimNames.has(name)),
    breakdownBucket,
    verifiedPrivateZero ? TORI_PRIVATE_EQUITY_BUCKET : undefined,
  );
  const totalSupply = extractOptionalReserveScalar(payload.data.reserves.total_supply, "total_supply", {
    requirePositive: true,
  });
  const protocolOwnedUsd = extractProtocolOwnedUsd(payload.data.reserves);
  const isExposureSplit = breakdownBucket === "exposure_split";
  const exposureSplitSourceTimestamp = isExposureSplit
    ? accountableInstant(payload.data.reserves.exposure_split_ts)
    : null;
  if (isExposureSplit && exposureSplitSourceTimestamp == null) {
    throw new Error(`Accountable exposure_split_ts is invalid: ${String(payload.data.reserves.exposure_split_ts)}`);
  }
  const exposureSplitTimelineTotal = exposureSplitSourceTimestamp != null
    ? findExposureSplitBracketReserveTotal(
        payload.data.reserves,
        exposureSplitSourceTimestamp,
        accountableInstant(payload.data.ts),
        sumReconciledBuckets(breakdown, totalReservesExcludeBuckets),
        maxUnattributedResidualShare,
        maxUnattributedResidualShare != null ? reconciledBreakdown.map((entry) => entry.value) : undefined,
      )
    : null;
  const bookTotal = exposureSplitTimelineTotal?.totalReserves ?? totalReserves;
  if (bookTotal == null) throw new Error(`Accountable ${breakdownBucket} is missing total_reserves for reconciliation`);
  const reconciliationResidual = validateBucketTotalAgainstReserves(
    breakdown,
    bookTotal,
    breakdownBucket,
    { excludeBuckets: totalReservesExcludeBuckets, hasSignedBuckets: signedBuckets.length > 0, maxUnattributedResidualShare },
  );
  const unattributedBackingUsd = reconciliationResidual != null && reconciliationResidual < 0 ? -reconciliationResidual : 0;
  const unattributedBackingShare = unattributedBackingUsd > 0
    ? unattributedBackingUsd / bookTotal : 0;
  const undercoverageWarning = unattributedBackingUsd > 0
    ? reserveDegradedWarning("exposure-split-undercovered", `Accountable exposure_split has unattributed backing share ${unattributedBackingShare}`)
    : null;
  const unknown = positiveBreakdown.filter(({ name }) => !(name in riskMap));
  const totalValue = positiveBreakdown.reduce((sum, entry) => sum + entry.value, 0);
  const unknownValue = unknown.reduce((sum, entry) => sum + entry.value, 0);
  const unknownExposurePct = unattributedBackingUsd > 0
    ? computeUnknownExposurePct(unknownValue + unattributedBackingUsd, bookTotal)
    : computeUnknownExposurePct(unknownValue, totalValue);
  const signedBucketWarning = signedBuckets.length > 0
    ? buildSignedBucketWarning(signedBuckets, totalValue, reconciliationResidual)
    : null;
  const derivedReconciliation = reconcileCollateralization(
    collateralizationRatio,
    totalReserves,
    totalSupply,
    protocolOwnedUsd,
  );
  const reconciliation = selfIssuedAccounting
    ? { ...derivedReconciliation, basis: "net-of-protocol-owned" as const }
    : derivedReconciliation;
  const canonicalRatio = canonicalCollateralizationRatio(reconciliation);
  const basisSuffix = collateralizationBasisSuffix(reconciliation);
  const collateralizationWarnings = canonicalRatio == null
    ? []
    : buildCoverageShortfallWarnings({
        code: "reserve-undercollateralized",
        message: (pct) => `Accountable dashboard reports ${pct}% collateralization${basisSuffix}`,
        coverageRatio: canonicalRatio,
      });
  const reconciliationWarning = buildCollateralizationReconciliationWarning(reconciliation);
  const protocolOwnedDenominator = totalReserves ?? totalValue;
  const protocolOwnedPct = protocolOwnedUsd == null
    ? 0
    : computeUnknownExposurePct(protocolOwnedUsd, protocolOwnedDenominator);
  const protocolOwnedWarning = protocolOwnedPct > 0 && !selfIssuedAccounting
    ? buildUnknownExposureWarning({ adapterKey: "accountable", code: "protocol-owned-bucket",
    message:
      `Accountable reserves include ${protocolOwnedUsd!.toFixed(2)} USD of issuer-held inventory and protocol-owned liquidity that is not itemized third-party backing`,
    unknownExposurePct: protocolOwnedPct, })
    : null;

  const slices = slicesFromValues(
    [
      ...mapped.map(({ name, value }) => ({
        ...(sourceKeyMap[name] ? { sourceKey: sourceKeyMap[name] } : {}),
        name: renameMap[name] ?? name,
        value,
        risk: riskMap[name]!,
        ...(coinIdMap[name] ? { coinId: coinIdMap[name] } : {}),
        ...(depTypeMap[name] ? { depType: depTypeMap[name] } : {}),
      })),
      ...(unattributedBackingUsd > 0
        ? [{ name: "Unattributed backing", value: unattributedBackingUsd, risk: "very-high" as const }]
        : []),
      ...(nestedHoldings
        ? unknown.map(({ name, value }) => ({
            sourceKey: `accountable:asset-breakdown:${sourceKeySlug(name)}`,
            name,
            value,
            risk: "high" as const,
          }))
        : unknownValue > 0
          ? [{
              name: "Unknown / unmapped Accountable buckets",
              value: unknownValue,
              risk: "high" as const,
            }]
          : []),
    ],
  );

  if (unattributedBackingUsd > 0) {
    const residual = slices.find((slice) => slice.name === "Unattributed backing")!;
    residual.unclassifiedResidual = true;
    residual.residualReason = "insufficient-evidence";
  }

  const sourceTimestamp = exposureSplitSourceTimestamp ?? parseTimestampLikeToUnixSeconds(payload.data.ts);

  return {
    slices,
    ...((unknownExposurePct > 0
      || signedBucketWarning
      || undercoverageWarning
      || protocolOwnedWarning
      || reconciliationWarning
      || collateralizationWarnings.length > 0)
      ? {
          warnings: [
            ...(unknownExposurePct > 0 && (unattributedBackingUsd === 0 || unknownValue > 0)
              ? [nestedHoldings
                ? reserveInfoWarning("unmapped-nested-holding", `Accountable holdings remain unlinked: ${unknown.map((entry) => entry.name).sort().join(", ")}`)
                : buildUnknownExposureWarning({ adapterKey: "accountable", code: "unmapped-bucket",
                    message: `Accountable bucket mapping is missing: ${unknown.map((entry) => entry.name).sort().join(", ")}`,
                    unknownExposurePct, })]
              : []),
            ...(signedBucketWarning ? [signedBucketWarning] : []),
            ...(undercoverageWarning ? [undercoverageWarning] : []),
            ...(protocolOwnedWarning ? [protocolOwnedWarning] : []),
            ...(reconciliationWarning ? [reconciliationWarning] : []),
            ...collateralizationWarnings,
          ],
        }
      : {}),
    metadata: {
      bucket: breakdownBucket,
      layout,
      breakdownCount: breakdown.length,
      mappedBucketCount: mapped.length,
      ...(unknown.length > 0 ? { unknownBucketCount: unknown.length } : {}),
      ...(unknown.length > 0 ? { unknownBucketNames: unknown.map((entry) => entry.name).sort() } : {}),
      ...(unknownExposurePct > 0 ? { unknownExposurePct } : {}),
      collateralization: payload.data.collateralization,
      ...(canonicalRatio != null
        ? { collateralizationRatio: canonicalRatio }
        : { reportedCollateralizationRatio: collateralizationRatio }),
      collateralizationBasis: reconciliation.basis,
      ...(selfIssuedAccounting ? { selfIssuedAccounting } : {}),
      collateralizationReconciliation: reconciliation,
      interval: payload.data.reserves.interval,
      verifiability: payload.data.reserves.verifiability,
      totalReserves,
      accountableBookBasis: isExposureSplit ? "timeline-scalar" : "headline-scalar",
      ...(verifiedPrivateZero ? { privateZeroMappedBucket: TORI_PRIVATE_EQUITY_BUCKET } : {}),
      ...(unattributedBackingUsd > 0 ? { unattributedBackingUsd, unattributedBackingShare } : {}),
      ...(exposureSplitSourceTimestamp != null
        ? {
            newestSourceTimestamp: Math.max(exposureSplitSourceTimestamp, exposureSplitTimelineTotal!.timestamp),
            exposureSplitTimestamp: payload.data.reserves.exposure_split_ts,
            exposureSplitTimelineTimestamp: exposureSplitTimelineTotal!.timestamp,
            exposureSplitTimelineTotalReserves: exposureSplitTimelineTotal!.totalReserves,
          }
        : {}),
      ...(totalSupply != null ? { supplyUsd: totalSupply } : {}),
      ...(protocolOwnedUsd != null
        ? { protocolOwnedUsd, protocolOwnedPctOfReserves: protocolOwnedPct }
        : {}),
      ...(layout === "reserves-types" && bucket === "deployment"
        ? {
            deploymentSnapshot: buildDeploymentSnapshotMetadata(
              breakdown,
              payload.data.ts,
              totalReserves,
            ),
          }
        : {}),
      ...(totalReservesExcludeBuckets.size > 0
        ? { totalReservesExcludedBuckets: Array.from(totalReservesExcludeBuckets).sort() }
        : {}),
      ...(signedBuckets.length > 0
        ? {
            signedBucketCount: signedBuckets.length,
            signedBucketNames: signedBuckets.map((entry) => entry.name).sort(),
            signedBucketValue: signedBuckets.reduce((sum, entry) => sum + entry.value, 0),
            ...(reconciliationResidual != null ? { signedBucketTotalResidual: reconciliationResidual } : {}),
          }
        : {}),
      dashboardTimestamp: payload.data.ts,
      ...freshnessMetadataFromTimestamp(
        sourceTimestamp,
        "accountable-dashboard",
        "Accountable dashboard payload does not expose a readable upstream timestamp",
      ),
    },
  };
}

export async function fetchAccountableReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const params = parseAccountableParams(config);
  let responseContext = "";
  const rawPayload = await fetchJsonAdapterInput<unknown>(
    config,
    "accountable",
    signal,
    12_000,
    ctx,
    coin.id === APYX_SOURCE_PROFILE.coinId
      ? { headers: buildBrowserHeaders(APYX_SOURCE_PROFILE.requestOrigin, APYX_SOURCE_PROFILE.requestReferer) }
      : coin.id === UNITAS_XGLD_REQUEST_PROFILE.coinId
        ? {
            headers: buildBrowserHeaders(UNITAS_XGLD_REQUEST_PROFILE.requestOrigin, UNITAS_XGLD_REQUEST_PROFILE.requestReferer),
            onResponse: (response) => {
              const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
              const kind = mediaType === "text/html" ? "HTML" :
                mediaType === "application/json" || mediaType?.endsWith("+json") ? "JSON" :
                  mediaType ? "other content type" : "no content type";
              responseContext = ` (HTTP ${response.status}, ${kind})`;
            },
          }
        : undefined,
  ).catch((error: unknown) => {
    if (responseContext && error instanceof Error) {
      if (error.message.startsWith("JSON parse failed")) {
        throw new Error(`Accountable dashboard JSON parse failed${responseContext}`);
      }
      if (/^HTTP [45]\d{2} for /.test(error.message)) {
        throw new Error(`Accountable dashboard request failed${responseContext}`);
      }
    }
    throw error;
  });
  // A JSON `null` body still reaches the adapter so its own envelope diagnostics name it.
  const parsed = AccountableDashboardResponseSchema.nullable().safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(`Accountable dashboard returned an invalid response: failed schema validation (${parsed.error.issues[0]?.message})${responseContext}`);
  }
  return adaptAccountableDashboard(parsed.data, params, coin.id, responseContext);
}
