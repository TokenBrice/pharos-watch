import { coerceFiniteNumber, isRecord } from "@shared/lib/type-guards";
import type { AccountableData, AccountableParams, AccountableReserves } from "./accountable-types";

const NESTED_HOLDINGS_ABSOLUTE_TOLERANCE_USD = 0.01;
const NESTED_HOLDINGS_RELATIVE_TOLERANCE = 1e-9;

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
 * carries the chain totals in assetBreakdown and the constituent values in nested_split;
 * Unitas carries its venue totals in reserves_split. */
export function extractNestedEntries(
  roots: Array<{ name: string; value: unknown }>,
  data: AccountableData,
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
  for (const { name, value } of roots) walk(name, value);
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

export function extractBucketEntries(
  reserves: AccountableReserves,
  bucket: NonNullable<AccountableParams["bucket"]>,
): Array<{ name: string; value: number }> {
  return bucket === "reserves_split"
    ? extractReservesSplitEntries(reserves.reserves_split)
    : extractRecordBucketEntries(reserves[bucket], bucket);
}

// A total is a scalar, never a sum of whichever component keys survive
// (e.g. Yuzu's value_rwa is only a subset of the backing assets).
export function reserveTotalValue(value: unknown): number | null {
  if (!isRecord(value)) return coerceFiniteNumber(value);
  const field = ["value", "usd", "amount", "total", ""].find((key) => key in value);
  return field == null ? null : coerceFiniteNumber(value[field]);
}

export function extractOptionalReserveScalar(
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
export function extractProtocolOwnedUsd(
  reserves: AccountableReserves,
): number | undefined {
  const inventory = extractOptionalReserveScalar(reserves.inventory, "inventory");
  const pol = extractOptionalReserveScalar(reserves.pol, "pol");
  if (inventory == null && pol == null) return undefined;
  return (inventory ?? 0) + (pol ?? 0);
}

/** A mapped bucket the dashboard reports as exactly zero would vanish from the published mix
 *  without any trace, so it still fails closed. Signed buckets are a distinct, reported case:
 *  they are excluded from slice weights and surfaced as a `signed-negative-bucket` warning
 *  (degraded only when the omitted exposure is material) instead. */
export function validateMappedBucketValues(
  mapped: Array<{ name: string; value: number }>,
  bucket: string,
  privateZeroBucket?: string,
): void {
  const invalid = mapped.filter((entry) => entry.value === 0 && entry.name !== privateZeroBucket);
  if (invalid.length > 0) {
    throw new Error(`Accountable ${bucket} mapped bucket has zero value: ${invalid.map((entry) => entry.name).sort().join(", ")}`);
  }
}

export function buildDeploymentSnapshotMetadata(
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
