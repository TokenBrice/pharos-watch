import { toTokenUnits } from "@shared/lib/math";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveAdapterKey, LiveReserveWarning } from "@shared/types/live-reserves";
import { getLiveReserveAdapterMetadata } from "@shared/lib/live-reserve-adapter-metadata";
import { MATERIAL_UNKNOWN_EXPOSURE_PCT, PCT_SUM_ERROR_TOLERANCE } from "@shared/types/live-reserve-adapter-policy";
import { reserveDegradedWarning, reserveFatalWarning, reserveInfoWarning } from "./warnings";
import { decimalNumberFromBigInt, decimalStringFromBigInt } from "../../lib/bigint";
import { parseDecimalNumber } from "./strict-amount";
export { PCT_SUM_ERROR_TOLERANCE };
export { decimalNumberFromBigInt, decimalStringFromBigInt };

const RISK_SEVERITY: Record<ReserveSlice["risk"], number> = {
  "very-low": 0,
  low: 1,
  medium: 2,
  high: 3,
  "very-high": 4,
};

const MAX_DECIMALS = 36;
const RATIO_SCALE = 1_000_000_000_000n;

export function worseRisk(a: ReserveSlice["risk"], b: ReserveSlice["risk"]): ReserveSlice["risk"] {
  return RISK_SEVERITY[a] >= RISK_SEVERITY[b] ? a : b;
}

/**
 * Canonical sourceKey suffix slug: lowercase, every character outside
 * [a-z0-9._-] folded to "-" with repeats collapsed, so the result always
 * satisfies the ReserveSliceSchema sourceKey pattern.
 */
export function sourceKeySlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
}

interface UnknownExposureWarningOptions {
  code: string;
  message: string;
  unknownExposurePct: number;
  adapterKey: LiveReserveAdapterKey;
}

export function parseBoundedDecimals(value: unknown): number | null {
  if (typeof value === "bigint") {
    return value >= 0n && value <= BigInt(MAX_DECIMALS) ? Number(value) : null;
  }
  if (typeof value !== "number") return null;
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_DECIMALS ? value : null;
}
export function decimalFromDigitString(value: unknown, decimals: number): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null;
  const parsed = decimalNumberFromBigInt(BigInt(value), decimals);
  return Number.isFinite(parsed) ? parsed : null;
}


export function validateDecimals(value: unknown, context = "token decimals"): number {
  const decimals = parseBoundedDecimals(value);
  if (decimals == null) {
    throw new Error(`${context} invalid: ${String(value)} (expected safe integer 0-${MAX_DECIMALS})`);
  }
  return decimals;
}

export function ratioFromRaw(numerator: bigint, denominator: bigint): number | undefined {
  if (denominator <= 0n) return undefined;
  if (numerator >= denominator) return 1;
  const ratio = Number((numerator * RATIO_SCALE) / denominator) / Number(RATIO_SCALE);
  return Number.isFinite(ratio) ? ratio : undefined;
}

/**
 * Raw-amount ratio between two tokens, decimaling each side independently.
 * Equal-decimals pairs use the lossless bigint path; mixed decimals fall back
 * to float division and clamp the result at 1 (a backing amount can never
 * exceed the liability it covers).
 */
function ratioFromTokenAmounts(
  numeratorRaw: bigint,
  numeratorDecimals: number,
  denominatorRaw: bigint,
  denominatorDecimals: number,
): number | undefined {
  if (denominatorRaw <= 0n) return undefined;
  if (numeratorDecimals === denominatorDecimals) {
    return ratioFromRaw(numeratorRaw, denominatorRaw);
  }
  const numerator = decimalNumberFromBigInt(numeratorRaw, numeratorDecimals);
  const denominator = decimalNumberFromBigInt(denominatorRaw, denominatorDecimals);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return undefined;
  return Math.min(1, numerator / denominator);
}

/**
 * Unclamped collateralization ratio between two token amounts: the raw
 * USD-denominated backing divided by the USD-denominated supply.
 */
export function collateralizationRatioFromTokenAmounts(
  numeratorRaw: bigint,
  numeratorDecimals: number,
  denominatorRaw: bigint,
  denominatorDecimals: number,
): number | undefined {
  const numerator = decimalNumberFromBigInt(numeratorRaw, numeratorDecimals);
  const denominator = decimalNumberFromBigInt(denominatorRaw, denominatorDecimals);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return undefined;
  return numerator / denominator;
}

/**
 * Composition share (percent) of two raw amounts of the same unit, computed from
 * a high-precision bigint quotient so a positive numerator never quantizes to
 * zero. A positive numerator whose share is not finite and strictly positive
 * rejects; an observed zero numerator is a valid 0.
 */
export function compositionPctFromRaw(numerator: bigint, denominator: bigint, context: string): number {
  if (denominator <= 0n) throw new Error(`${context} denominator must be positive`);
  if (numerator < 0n) throw new Error(`${context} numerator must not be negative`);
  if (numerator === 0n) return 0;
  // Parse the decimal expansion rather than dividing floats, so exact shares (94.4) stay exact.
  const scaled = numerator * 10n ** 38n / denominator;
  const pct = Number(`${scaled / 10n ** 36n}.${(scaled % 10n ** 36n).toString().padStart(36, "0")}`);
  if (!Number.isFinite(pct) || pct <= 0) throw new Error(`${context} share is not representable`);
  return pct;
}

export interface TokenCapacityRatios {
  capacityUsd: number;
  capacityRatioOfSupply: number | undefined;
  collateralizationRatio: number | undefined;
}

/**
 * Wrapper capacity triple: the USD value of a raw backing amount plus its
 * clamped capacity ratio and unclamped collateralization ratio against a raw
 * supply amount.
 */
export function capacityFromTokenAmounts(
  backingRaw: bigint,
  backingDecimals: number,
  supplyRaw: bigint,
  supplyDecimals: number,
): TokenCapacityRatios {
  return {
    capacityUsd: decimalNumberFromBigInt(backingRaw, backingDecimals),
    capacityRatioOfSupply: ratioFromTokenAmounts(backingRaw, backingDecimals, supplyRaw, supplyDecimals),
    collateralizationRatio: collateralizationRatioFromTokenAmounts(backingRaw, backingDecimals, supplyRaw, supplyDecimals),
  };
}

export function assertFiniteNonNegativeReserveRows<Value>(
  values: readonly Value[],
  valueOf: (value: Value) => number,
  context: string,
): void {
  const invalidIndex = values.findIndex((value) => {
    const numeric = valueOf(value);
    return !Number.isFinite(numeric) || numeric < 0;
  });
  if (invalidIndex < 0) return;
  throw new Error(
    `${context} row ${invalidIndex + 1} has invalid value: ${String(valueOf(values[invalidIndex]!))}`,
  );
}

/**
 * Deduplicate reserve slices, merging every identity and risk field by pct.
 * The default (null) preserves source percentages without quantization or
 * remainder correction, so positive dust survives; an explicit numeric precision
 * opts into rounded mode, which repairs the remainder to 100%. Both modes validate source totals
 * and return slices sorted by pct descending.
 */
export function normalizeSlices(slices: ReserveSlice[], decimals: number | null = null): ReserveSlice[] {
  assertFiniteNonNegativeReserveRows(slices, (slice) => slice.pct, "reserve percentages");
  const rawTotal = slices.reduce((sum, slice) => sum + slice.pct, 0);
  if (rawTotal > 0 && Math.abs(rawTotal - 100) > PCT_SUM_ERROR_TOLERANCE) {
    throw new Error(
      `reserve percentages sum to ${rawTotal.toFixed(1)}% (expected 100% ± ${PCT_SUM_ERROR_TOLERANCE}%)`,
    );
  }
  const grouped = new Map<string, ReserveSlice>();

  for (const slice of slices) {
    if (slice.pct === 0) continue;
    const key = JSON.stringify([
      slice.name,
      slice.risk,
      slice.sourceKey,
      slice.assetClass,
      slice.issuerOrObligor,
      slice.coinId,
      slice.depType,
      slice.blacklistable,
      slice.blacklistabilityExposure,
      slice.riskFactors ? [...slice.riskFactors].sort() : undefined,
      slice.liquidityHorizon,
      slice.maturityDaysMax,
      slice.boundedFacts,
      slice.selfReferential,
    ]);
    const existing = grouped.get(key);
    if (existing) {
      existing.pct += slice.pct;
    } else {
      grouped.set(key, { ...slice });
    }
  }

  // Preserve source percentages, including positive dust, when precision is
  // explicitly unrounded. The same input-total and identity gates still apply.
  if (decimals === null) return [...grouped.values()].sort((a, b) => b.pct - a.pct);

  const factor = 10 ** decimals;

  const normalized = Array.from(grouped.values())
    .map((slice) => ({ ...slice, pctUnits: Math.round(slice.pct * factor) }))
    .filter((slice) => slice.pctUnits > 0);

  if (normalized.length === 0) return [];

  const sumUnits = normalized.reduce((acc, slice) => acc + slice.pctUnits, 0);
  const maxIdx = normalized.reduce(
    (maxIndex, slice, index, arr) => (slice.pctUnits > arr[maxIndex].pctUnits ? index : maxIndex),
    0,
  );
  // The raw-total check above bounds this correction to ordinary rounding
  // drift; the clamp remains defense-in-depth against arithmetic edge cases.
  normalized[maxIdx].pctUnits = Math.max(0, normalized[maxIdx].pctUnits + (100 * factor) - sumUnits);

  return normalized
    .map(({ pctUnits, ...slice }) => ({ ...slice, pct: pctUnits / factor }))
    .filter((slice) => slice.pct > 0)
    .sort((a, b) => b.pct - a.pct);
}

/** Absolute percentage-point drift before rounding or normalization repair. */
export function calculateRawPercentageSumDeviation(percentages: readonly number[]): number {
  return Math.abs(percentages.reduce((sum, pct) => sum + pct, 0) - 100);
}

export function normalizeSlicesWithDiagnostics(slices: ReserveSlice[], decimals: number | null = null): {
  slices: ReserveSlice[];
  rawSumDeviation: number;
} {
  const normalized = normalizeSlices(slices, decimals);
  return {
    slices: normalized,
    rawSumDeviation: calculateRawPercentageSumDeviation(slices.map((slice) => slice.pct)),
  };
}

export function valueUsdFromBigIntPrice(value: bigint, decimals: number, priceUsd: number): number {
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
    return Number.NaN;
  }

  const safeDecimals = parseBoundedDecimals(decimals);
  if (safeDecimals == null) {
    return Number.NaN;
  }

  const priceMicros = BigInt(Math.round(priceUsd * 1_000_000));
  if (priceMicros <= 0n) {
    return Number.NaN;
  }

  const scale = 10n ** BigInt(safeDecimals);
  const usdMicros = (value * priceMicros + scale / 2n) / scale;
  // Above ~$9.007B the micros bigint exceeds Number.MAX_SAFE_INTEGER, so a
  // direct Number() cast loses precision in the integer-dollar part. Split into
  // dollars + sub-dollar micros so only the sub-dollar tail incurs rounding.
  const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
  if (usdMicros < MAX_SAFE && usdMicros > -MAX_SAFE) {
    return Number(usdMicros) / 1_000_000;
  }
  const dollars = usdMicros / 1_000_000n;
  const remainder = usdMicros % 1_000_000n;
  return Number(dollars) + Number(remainder) / 1_000_000;
}

export function parsePositiveNumericLike(value: unknown): number | null {
  const parsed = parseDecimalNumber(value);
  return parsed != null && parsed > 0 ? parsed : null;
}

export function slicesFromPercentages(
  values: Array<{
    pct: number;
    sourceKey?: string;
    name: string;
    risk: ReserveSlice["risk"];
    coinId?: string;
    depType?: ReserveSlice["depType"];
    blacklistable?: boolean;
  }>,
  options?: {
    decimals?: number | null;
    tolerancePct?: number;
    context?: string;
  },
): ReserveSlice[] {
  const context = options?.context ?? "reserve percentages";
  assertFiniteNonNegativeReserveRows(values, (value) => value.pct, context);
  const filtered = values.filter((value) => value.pct > 0);
  const total = filtered.reduce((acc, value) => acc + value.pct, 0);
  if (total <= 0) return [];

  const tolerancePct = options?.tolerancePct ?? 1.5;
  if (Math.abs(total - 100) > tolerancePct) {
    throw new Error(
      `${context} sum to ${total.toFixed(1)}% (expected 100% ± ${tolerancePct}%)`,
    );
  }

  return normalizeSlices(
    filtered.map((value) => ({
      ...(value.sourceKey ? { sourceKey: value.sourceKey } : {}),
      name: value.name,
      pct: value.pct,
      risk: value.risk,
      ...(value.coinId ? { coinId: value.coinId } : {}),
      ...(value.depType ? { depType: value.depType } : {}),
      ...(value.blacklistable != null ? { blacklistable: value.blacklistable } : {}),
    })),
    options?.decimals ?? null,
  );
}

/**
 * Convert absolute values into percentage-based ReserveSlice[].
 * Filters out zero-value entries, calculates pct relative to total, and normalizes
 * so percentages sum to 100%. Used by adapters that receive dollar amounts from APIs.
 */
export function slicesFromValues(
  values: Array<{
    value: number;
    sourceKey?: string;
    name: string;
    risk: ReserveSlice["risk"];
    coinId?: string;
    depType?: ReserveSlice["depType"];
    assetClass?: ReserveSlice["assetClass"];
    issuerOrObligor?: string;
    blacklistable?: boolean;
    selfReferential?: true;
  }>,
  decimals: number | null = null,
): ReserveSlice[] {
  assertFiniteNonNegativeReserveRows(values, (value) => value.value, "reserve values");
  const filtered = values.filter((value) => value.value > 0);
  const total = filtered.reduce((acc, value) => acc + value.value, 0);
  if (!Number.isFinite(total)) {
    throw new Error("reserve values total is not finite");
  }
  if (total <= 0) return [];

  return normalizeSlices(filtered.map((value) => ({
    ...(value.sourceKey ? { sourceKey: value.sourceKey } : {}),
    name: value.name,
    pct: (value.value / total) * 100,
    risk: value.risk,
    ...(value.coinId ? { coinId: value.coinId } : {}),
    ...(value.depType ? { depType: value.depType } : {}),
    ...(value.assetClass ? { assetClass: value.assetClass } : {}),
    ...(value.issuerOrObligor ? { issuerOrObligor: value.issuerOrObligor } : {}),
    ...(value.blacklistable != null ? { blacklistable: value.blacklistable } : {}),
    ...(value.selfReferential ? { selfReferential: value.selfReferential } : {}),
  })), decimals);
}

export function buildBucketSlices<Bucket extends string>(
  bucketTotals: ReadonlyMap<Bucket, number>,
  values: Array<{
    name: string;
    risk: ReserveSlice["risk"];
    bucket?: Bucket;
    value?: number;
    sourceKey?: string;
    coinId?: string;
    depType?: ReserveSlice["depType"];
    blacklistable?: boolean;
  }>,
  immediateRedeemableBucket: Bucket,
  decimals: number | null = null,
): { slices: ReserveSlice[]; immediateRedeemableUsd: number } {
  const immediateRedeemableUsd = bucketTotals.get(immediateRedeemableBucket) ?? 0;

  return {
    slices: slicesFromValues(
      values.map((value) => ({
        ...value,
        value: value.value ?? (value.bucket ? bucketTotals.get(value.bucket) ?? 0 : 0),
      })),
      decimals,
    ),
    immediateRedeemableUsd,
  };
}

export function isReserveRisk(value: unknown): value is ReserveSlice["risk"] {
  return value === "very-low"
    || value === "low"
    || value === "medium"
    || value === "high"
    || value === "very-high";
}

export function computeUnknownExposurePct(unknownValue: number, totalValue: number): number {
  if (!Number.isFinite(unknownValue) || unknownValue < 0 || !Number.isFinite(totalValue) || totalValue <= 0) {
    throw new Error("Invalid unknown exposure amount or denominator");
  }
  const pct = (unknownValue / totalValue) * 100;
  if (!Number.isFinite(pct)) throw new Error("Invalid unknown exposure percentage");
  return pct;
}

export function buildUnknownExposureWarning({
  code,
  message,
  unknownExposurePct,
  adapterKey,
}: UnknownExposureWarningOptions): LiveReserveWarning {
  const definition = getLiveReserveAdapterMetadata(adapterKey);
  const thresholdPct = definition && "validation" in definition && "maxUnknownExposurePct" in definition.validation
    ? definition.validation.maxUnknownExposurePct
    : MATERIAL_UNKNOWN_EXPOSURE_PCT;
  const roundedPct = unknownExposurePct.toFixed(2);
  const fullMessage = `${message} (${roundedPct}% of reserves)`;
  return thresholdPct != null && unknownExposurePct > thresholdPct
    ? reserveDegradedWarning(code, fullMessage)
    : reserveInfoWarning(code, fullMessage);
}

/**
 * Tolerance, in percent of the source total, within which an adapter's
 * disclosed value rows and the source's own published total count as
 * reconciled (upstream rounding and valuation-timing drift).
 */
export const SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT = 0.5;

const SOURCE_ROWS_EXCEED_TOTAL_WARNING_CODE = "source-rows-exceed-total";

interface SourceTotalReconciliationOptions {
  /** Signed sum of the disclosed value rows: contra rows are netted, never dropped. */
  rowTotalUsd: number;
  /** The source's own published total; callers guarantee it is finite and positive. */
  sourceTotalUsd: number;
  /** Operator-facing statement of the contradiction, e.g. "Reservoir asset rows exceed totalAssets". */
  exceedsMessage: string;
}

export interface SourceTotalReconciliation {
  /** Source total above the rows; zero when the rows reach or exceed it. */
  gapUsd: number;
  /** `gapUsd` as a percentage of the source total. */
  gapPct: number;
  /**
   * Fatal warning when the rows exceed the source total by more than the
   * tolerance. The source then contradicts its own headline, so no
   * composition, collateral total or ratio from this read may publish.
   */
  rowsExceedTotalWarning: LiveReserveWarning | null;
}

/**
 * Reconcile an adapter's disclosed rows against the source's published total
 * in both directions. A shortfall is returned as a non-negative gap the adapter
 * surfaces as explicit unknown exposure; a material overstatement fails the
 * attempt through a machine-readable fatal warning instead of being clamped
 * away.
 */
export function reconcileRowsWithSourceTotal({
  rowTotalUsd,
  sourceTotalUsd,
  exceedsMessage,
}: SourceTotalReconciliationOptions): SourceTotalReconciliation {
  const signedGapUsd = sourceTotalUsd - rowTotalUsd;
  const signedGapPct = (signedGapUsd / sourceTotalUsd) * 100;
  const rowsExceedTotalWarning = signedGapPct < -SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT
    ? reserveFatalWarning(
        SOURCE_ROWS_EXCEED_TOTAL_WARNING_CODE,
        `${exceedsMessage} by ${(-signedGapPct).toFixed(2)}%; composition withheld`,
      )
    : null;
  return {
    gapUsd: Math.max(0, signedGapUsd),
    gapPct: Math.max(0, signedGapPct),
    rowsExceedTotalWarning,
  };
}

interface CoverageShortfallWarningOptions {
  code: string;
  /** Renders the warning message from the coverage percentage pre-formatted to two decimals. */
  message: (coveragePct: string) => string;
  coverageRatio: number | null | undefined;
  thresholdRatio?: number;
}

/** Absorbs binary rounding in assets ÷ liability so an exact 1.0 coverage
 *  computed from bigint-scaled inputs (0.9999999999999999) cannot degrade
 *  against a `thresholdRatio` of 1. Any real shortfall is far larger. */
const COVERAGE_RATIO_EPSILON = 1e-9;

export function buildCoverageShortfallWarnings({
  code,
  message,
  coverageRatio,
  thresholdRatio = 0.995,
}: CoverageShortfallWarningOptions): LiveReserveWarning[] {
  if (coverageRatio == null || coverageRatio >= thresholdRatio - COVERAGE_RATIO_EPSILON) {
    return [];
  }
  return [reserveDegradedWarning(code, message((coverageRatio * 100).toFixed(2)))];
}

export function safeInt256ToNumber(value: bigint, label: string): number {
  const asNumber = Number(value);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error(`${label} out of safe integer range: ${value.toString()}`);
  }
  return asNumber;
}

export function tokenUnitsOrThrow(raw: bigint, decimals: number, errorMessage: string): number {
  const amount = raw === 0n ? 0 : toTokenUnits(raw, decimals);
  if (amount == null) throw new Error(errorMessage);
  return amount;
}

export function wholeSlice(sourceKey: string, descriptor: Pick<ReserveSlice, "name" | "risk" | "coinId" | "depType">): ReserveSlice {
  return {
    sourceKey, name: descriptor.name, pct: 100, risk: descriptor.risk,
    ...(descriptor.coinId ? { coinId: descriptor.coinId } : {}),
    ...(descriptor.depType ? { depType: descriptor.depType } : {}),
  };
}
