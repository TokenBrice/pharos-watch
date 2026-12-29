import { boundTelemetryEntries } from "./route-telemetry";
import type { DexLiquidityCronMetadata } from "../../lib/schemas";
import { DEX_LIQUIDITY_POOL_MIN_TVL_USD } from "./constants";
import {
  POOL_REJECTION_POOL_ID_LIMIT,
  type PoolProcessingRejection,
  type PoolRejectionDetail,
} from "./process-pool-types";

export * from "./process-pool-execution-capability";

const REJECTION_DETAIL_LIMIT = 8;
const REJECTION_DETAIL_BYTES = 1_024;

function compareRejectionDetails(a: PoolRejectionDetail, b: PoolRejectionDetail): number {
  return Number(a.scope === "non-dex-project") - Number(b.scope === "non-dex-project")
    || (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0);
}

/** Only affirmative non-DEX evidence may exclude a rejected project from health. */
export function scopePoolRejections(
  rejections: readonly PoolProcessingRejection[], dexProjects: ReadonlySet<string>,
  nonDexProjects: ReadonlySet<string> = new Set(),
): PoolProcessingRejection[] {
  const groups = new Map<string, PoolProcessingRejection>();
  for (const { project, ...row } of rejections) {
    const projectReadable = typeof project === "string" && project.trim().length > 0;
    const scope = !projectReadable
      ? "unknown-project" : dexProjects.has(project) ? "dex-project"
        : nonDexProjects.has(project) ? "non-dex-project" : "unknown-project";
    const key = `${row.reason}:${scope}`;
    const scoped = { ...row, scope,
      tvlUsdByStablecoin: row.tvlUsdByStablecoin == null ? undefined : { ...row.tvlUsdByStablecoin },
      attributionUnavailable: !projectReadable || row.attributionUnavailable || row.tvlUsdByStablecoin == null,
      details: (row.details ?? []).map((detail) => ({ ...detail, scope })),
    } satisfies PoolProcessingRejection;
    const group = groups.get(key);
    if (!group) { groups.set(key, scoped); continue; }
    group.count += row.count;
    group.tvlUsd += row.tvlUsd;
    group.attributionUnavailable ||= scoped.attributionUnavailable;
    group.unavailableTvlCount = group.unavailableTvlCount == null || row.unavailableTvlCount == null
      ? undefined : group.unavailableTvlCount + row.unavailableTvlCount;
    for (const [id, tvl] of Object.entries(row.tvlUsdByStablecoin ?? {})) {
      group.tvlUsdByStablecoin ??= {};
      group.tvlUsdByStablecoin[id] = (group.tvlUsdByStablecoin[id] ?? 0) + tvl;
    }
    group.poolIds = [...new Set([...group.poolIds, ...row.poolIds])].slice(0, POOL_REJECTION_POOL_ID_LIMIT);
    group.details = boundTelemetryEntries([...(group.details ?? []), ...scoped.details]
      .sort(compareRejectionDetails), REJECTION_DETAIL_LIMIT, REJECTION_DETAIL_BYTES);
  }
  const scoped = [...groups.values()];
  const kept = new Set(boundTelemetryEntries(scoped.flatMap((row) => row.details ?? [])
    .sort(compareRejectionDetails), REJECTION_DETAIL_LIMIT, REJECTION_DETAIL_BYTES));
  for (const row of scoped) row.details = row.details?.filter((detail) => kept.has(detail));
  return scoped;
}

export function getDexPoolRejectionCandidates(rejections: readonly PoolProcessingRejection[]): PoolProcessingRejection[] {
  return rejections.filter((row) => row.scope !== "non-dex-project");
}

export const POOL_REJECTION_MATERIAL_TVL_USD =
  DEX_LIQUIDITY_POOL_MIN_TVL_USD;

export function hasMaterialPoolRejections(
  rejections: readonly PoolProcessingRejection[] | undefined,
): boolean {
  return (
    rejections?.reduce(
      (totalTvlUsd, rejection) => totalTvlUsd + rejection.tvlUsd,
      0,
    ) ?? 0
  ) >= POOL_REJECTION_MATERIAL_TVL_USD;
}

/** Health-only loss threshold, evaluated per affected coin against accepted liquidity. */
export const POOL_REJECTION_MATERIAL_SHARE = 0.1;
type RejectionCoverage = NonNullable<DexLiquidityCronMetadata["sourceCoverage"]["poolRejectionCoverage"]>;

export function isMaterialPoolRejectionLoss(baselineTvlUsd: number, currentTvlUsd: number): boolean {
  const lossUsd = baselineTvlUsd - currentTvlUsd;
  return lossUsd >= POOL_REJECTION_MATERIAL_TVL_USD && lossUsd / baselineTvlUsd >= POOL_REJECTION_MATERIAL_SHARE;
}

export function assessPoolRejectionCoverage(
  rejections: readonly PoolProcessingRejection[],
  previous: ReadonlyMap<string, number> | null,
  current: ReadonlyMap<string, number>,
  carried?: RejectionCoverage,
  baselineBeforeSec = carried?.baselineBeforeSec ?? Math.floor(Date.now() / 1000),
): RejectionCoverage {
  rejections = getDexPoolRejectionCandidates(rejections);
  const affected = new Set(rejections.flatMap((row) => Object.keys(row.tvlUsdByStablecoin ?? {})));
  const anchors = new Map(Object.entries(carried?.baselineTvlUsdByCoin ?? {}));
  const nextAnchors: RejectionCoverage["baselineTvlUsdByCoin"] = {};
  const unattributed = rejections.some((row) => row.attributionUnavailable
    || row.tvlUsdByStablecoin == null);
  const coins: RejectionCoverage["coins"] = [];
  let baselineMissing = false;
  for (const id of new Set([...affected, ...anchors.keys()])) {
    const baselineTvlUsd = anchors.get(id) ?? previous?.get(id) ?? (previous?.size === 0 ? 0 : undefined);
    if (baselineTvlUsd == null) { baselineMissing = true; nextAnchors[id] = null; continue; }
    const currentTvlUsd = current.get(id) ?? 0;
    const lossUsd = Math.max(0, baselineTvlUsd - currentTvlUsd);
    const lossRatio = baselineTvlUsd > 0 ? lossUsd / baselineTvlUsd : 0;
    const material = isMaterialPoolRejectionLoss(baselineTvlUsd, currentTvlUsd);
    // Keep the original loss anchor even after a degraded publication overwrites the table.
    if (affected.has(id) || lossUsd > 0) {
      nextAnchors[id] = Math.max(baselineTvlUsd, currentTvlUsd);
      coins.push({ stablecoinId: id, baselineTvlUsd, currentTvlUsd, lossUsd, lossRatio, material });
    }
  }
  // An unassignable loss cannot be cleared merely by a later absent row.
  const reason = carried?.reason === "pool-rejection-attribution-unavailable"
    || (unattributed && (hasMaterialPoolRejections(rejections)
      || rejections.some((row) => (row.unavailableTvlCount ?? 0) > 0)))
    ? "pool-rejection-attribution-unavailable"
    : baselineMissing || ((affected.size > 0 || anchors.size > 0) && previous == null)
      ? "pool-rejection-baseline-unavailable"
      : coins.some((coin) => coin.material) ? "material-pool-rejections" : null;
  const boundedCoins = boundTelemetryEntries(coins.sort((a, b) => b.lossRatio - a.lossRatio), 32, 8_192);
  return { reason, material: reason === null ? false : reason === "material-pool-rejections" ? true : null, baselineBeforeSec, baselineTvlUsdByCoin: nextAnchors,
    coins: boundedCoins, coinsOmitted: coins.length - boundedCoins.length };
}

export function buildPoolRejectionMetadata(
  rejections: readonly PoolProcessingRejection[],
  coverage?: RejectionCoverage,
): Record<string, unknown> {
  const rejectedPoolCount = rejections.reduce((sum, row) => sum + row.count, 0);
  const candidates = getDexPoolRejectionCandidates(rejections);
  const outOfScope = rejections.filter((row) => !candidates.includes(row));
  const poolRejections = boundTelemetryEntries(rejections.flatMap((row) => row.details ?? [])
    .sort(compareRejectionDetails), REJECTION_DETAIL_LIMIT, REJECTION_DETAIL_BYTES);
  return { poolRejections, poolRejectionMateriality: {
    thresholdTvlUsd: POOL_REJECTION_MATERIAL_TVL_USD, thresholdShare: POOL_REJECTION_MATERIAL_SHARE,
    rejectedPoolCount, rejectedPoolTvlUsd: rejections.reduce((sum, row) => sum + row.tvlUsd, 0),
    candidateRejectedPoolCount: candidates.reduce((sum, row) => sum + row.count, 0),
    candidateRejectedPoolTvlUsd: candidates.reduce((sum, row) => sum + row.tvlUsd, 0),
    outOfScopeRejectedPoolCount: outOfScope.reduce((sum, row) => sum + row.count, 0),
    outOfScopeRejectedPoolTvlUsd: outOfScope.reduce((sum, row) => sum + row.tvlUsd, 0),
    reasons: rejections.map(({ reason, scope, count, tvlUsd }) => ({ reason, scope, count, tvlUsd })),
    detailsOmitted: rejectedPoolCount - poolRejections.length,
    unavailableTvlCount: rejections.some((row) => row.unavailableTvlCount == null)
      ? null : rejections.reduce((sum, row) => sum + row.unavailableTvlCount!, 0),
    attributionUnavailable: candidates.some((row) => row.attributionUnavailable || row.tvlUsdByStablecoin == null),
    assessment: coverage == null ? "pending-publisher" : "accepted-coin-liquidity",
    material: coverage ? coverage.material : candidates.length === 0 ? false : null, reason: coverage?.reason ?? null,
  } };
}
