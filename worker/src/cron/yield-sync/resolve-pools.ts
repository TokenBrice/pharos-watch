import { EXTERNAL_OPPORTUNITY_YIELD_TYPES } from "@shared/lib/yield-opportunity-risk";
import { MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { normalizeChainId } from "@shared/types/chain-identity";
import type { YieldType } from "@shared/types/yield-vocabulary";
import { logWorkerEventArgs, logWorkerEvent } from "../../lib/structured-log";
import type { ResolvedYieldCandidate, ResolvedYieldEntry, SafetyScoreSnapshot } from "./types";
import {
  meetsYieldSafetyFloor,
  MIN_LENDING_POOL_TVL_SHARE_OF_STABLECOIN_SUPPLY,
  MIN_LENDING_POOL_TVL_USD,
  MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  MIN_SAFETY_SCORE_FOR_YIELD,
} from "../../lib/yield-config/policy";
import { isBlockedYieldOpportunitySource } from "../yield-helpers";
import { type StablecoinSupplyMapState } from "./state";
import { buildYieldIdentityLookups, resolveYieldCandidateStablecoinId, type YieldIdentityLookups } from "./identity";
import {
  isAdmittedCompoundV3Candidate,
  isCompoundV3SupplementalCandidate,
  isSupplementalVaultYieldSource,
  resolveYieldSourceKeyRoute,
  SOMNIALEND_RESERVE,
} from "../../lib/yield-config/family-registry";

const CHAIN_LENDING_TVL_FLOOR_USD: Record<string, number> = {
  aptos: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  berachain: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  cardano: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  ink: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  monad: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  plasma: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  solana: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  stacks: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  stellar: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
  sui: MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM,
};

export function getActiveStablecoinMeta(stablecoinId: string) {
  return WORKER_ACTIVE_STABLECOINS.find((meta) => meta.id === stablecoinId);
}

export function normalizeYieldPoolChain(chain: string | null | undefined): string | null {
  if (!chain) return null;
  return normalizeChainId(chain);
}

export function getLendingOpportunityAbsoluteTvlFloor(chain: string | null | undefined): number {
  const normalizedChain = normalizeYieldPoolChain(chain);
  return normalizedChain && CHAIN_LENDING_TVL_FLOOR_USD[normalizedChain] != null
    ? CHAIN_LENDING_TVL_FLOOR_USD[normalizedChain]
    : MIN_LENDING_POOL_TVL_USD;
}

export function getRequiredLendingOpportunityTvlUsd(params: {
  stablecoinId: string;
  poolChain?: string | null;
  baseMinTvlUsd?: number;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
}): number {
  const absoluteFloor = params.baseMinTvlUsd ?? getLendingOpportunityAbsoluteTvlFloor(params.poolChain);
  if (params.stablecoinSupplyMapState !== "ok") {
    return Number.POSITIVE_INFINITY;
  }
  const supplyUsd = params.stablecoinSupplyById.get(params.stablecoinId);
  if (typeof supplyUsd !== "number" || !Number.isFinite(supplyUsd) || supplyUsd <= 0) {
    // A coin absent from an otherwise valid map keeps the absolute-floor policy.
    return absoluteFloor;
  }

  return Math.max(absoluteFloor, supplyUsd * MIN_LENDING_POOL_TVL_SHARE_OF_STABLECOIN_SUPPLY);
}

function passesLendingOpportunitySizeGate(params: {
  stablecoinId: string;
  poolChain?: string | null;
  sourceTvlUsd: number | null | undefined;
  baseMinTvlUsd?: number;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
}): boolean {
  if (typeof params.sourceTvlUsd !== "number" || !Number.isFinite(params.sourceTvlUsd) || params.sourceTvlUsd <= 0) {
    return false;
  }

  return params.sourceTvlUsd >= getRequiredLendingOpportunityTvlUsd({
    stablecoinId: params.stablecoinId,
    poolChain: params.poolChain,
    baseMinTvlUsd: params.baseMinTvlUsd,
    stablecoinSupplyById: params.stablecoinSupplyById,
    stablecoinSupplyMapState: params.stablecoinSupplyMapState,
  });
}

const FINAL_TVL_ELIGIBILITY_YIELD_TYPES: Record<string, true> = Object.fromEntries(
  [...EXTERNAL_OPPORTUNITY_YIELD_TYPES].map((yieldType) => [yieldType, true as const]),
);

function finalOpportunityTvlFloor(stablecoinId: string, chain: string | null | undefined, supply: Map<string, number>) {
  const supplyUsd = supply.get(stablecoinId);
  if (supplyUsd == null || !Number.isFinite(supplyUsd) || supplyUsd <= 0) return null;
  return Math.max(
    getLendingOpportunityAbsoluteTvlFloor(chain),
    supplyUsd * MIN_LENDING_POOL_TVL_SHARE_OF_STABLECOIN_SUPPLY,
  );
}

/**
 * Final fail-closed TVL eligibility pass for external venue rows.
 * Removes lending-opportunity / fixed-yield / structured-tranche candidates when
 * stablecoin supply is unavailable, measured sourceTvlUsd is missing, or TVL is
 * below max(chain absolute floor, supply share). Never admits on absolute floor alone.
 * Non-publishable `anchor-only` history seeds bypass this floor so transient price
 * outages do not interrupt 7-day anchor continuity; publishable observations still pass.
 * Native yield types (nav-appreciation, rebase, governance-set, lending-vault) are untouched.
 */
export function enforceExternalOpportunityTvlEligibility(
  resolved: ResolvedYieldEntry[],
  stablecoinSupplyById: Map<string, number>,
): { "tvl-null": number; "tvl-thin": number; "supply-unavailable": number } {
  let tvlNullDrops = 0;
  let tvlThinDrops = 0;
  let supplyUnavailableDrops = 0;
  let writeIdx = 0;

  for (let readIdx = 0; readIdx < resolved.length; readIdx += 1) {
    const entry = resolved[readIdx]!;
    const source = entry.yield;
    const yieldType = source?.yieldType;
    if (!source || !yieldType || source.observationKind === "anchor-only" || !FINAL_TVL_ELIGIBILITY_YIELD_TYPES[yieldType]) {
      resolved[writeIdx] = entry;
      writeIdx += 1;
      continue;
    }

    const requiredTvlUsd = finalOpportunityTvlFloor(entry.id, source.chain, stablecoinSupplyById);
    if (requiredTvlUsd == null) {
      supplyUnavailableDrops += 1;
      continue;
    }

    const sourceTvlUsd = source.sourceTvlUsd;
    if (typeof sourceTvlUsd !== "number" || !Number.isFinite(sourceTvlUsd)) {
      tvlNullDrops += 1;
      continue;
    }

    if (sourceTvlUsd < requiredTvlUsd) {
      tvlThinDrops += 1;
      continue;
    }

    resolved[writeIdx] = entry;
    writeIdx += 1;
  }

  resolved.length = writeIdx;

  if (tvlNullDrops > 0 || tvlThinDrops > 0 || supplyUnavailableDrops > 0) {
    logWorkerEvent({
      scope: "handler",
      level: "info",
      event: "external-opportunity-tvl-eligibility",
      message: "Dropped external opportunity candidates failing final TVL eligibility",
      job: "sync-yield-data",
      metadata: {
        "tvl-null": tvlNullDrops,
        "tvl-thin": tvlThinDrops,
        "supply-unavailable": supplyUnavailableDrops,
      },
    });
  }

  return {
    "tvl-null": tvlNullDrops,
    "tvl-thin": tvlThinDrops,
    "supply-unavailable": supplyUnavailableDrops,
  };
}

export type YieldCandidateAppendStatus = "appended" | "duplicate" | "size-gated" | "missing-meta";

function isExternalYieldOpportunityType(yieldType: YieldType | undefined): boolean {
  return yieldType === "lending-opportunity" || yieldType === "fixed-yield";
}

export function isThirdPartyYieldOpportunityType(yieldType: YieldType | undefined): boolean {
  return isExternalYieldOpportunityType(yieldType) || yieldType === "structured-tranche";
}

interface AppendOptionalYieldCandidateInput {
  resolved: ResolvedYieldEntry[];
  entry: ResolvedYieldCandidate;
  meta: { id: string; symbol: string; contracts?: Array<{ chain?: string }>; } | null;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
}

export function appendOptionalYieldCandidate(input: AppendOptionalYieldCandidateInput): YieldCandidateAppendStatus {
  const { resolved, entry, meta } = input;
  if (!meta) {
    return "missing-meta";
  }

  if (
    isExternalYieldOpportunityType(entry.yield.yieldType) &&
    !passesLendingOpportunitySizeGate({
      stablecoinId: meta.id,
      poolChain: entry.chain ?? meta.contracts?.[0]?.chain ?? null,
      sourceTvlUsd: entry.yield.sourceTvlUsd,
      stablecoinSupplyById: input.stablecoinSupplyById,
      stablecoinSupplyMapState: input.stablecoinSupplyMapState,
    })
  ) {
    return "size-gated";
  }

  if (resolved.some((resolvedEntry) => resolvedEntry.id === meta.id && resolvedEntry.yield?.sourceKey === entry.yield.sourceKey)) {
    return "duplicate";
  }

  const legacyVaultClock = entry.yield.sourceFetchedAt == null && entry.yield.sourceObservedAt != null &&
    isSupplementalVaultYieldSource(entry.yield.sourceKey);
  resolved.push({
    id: meta.id,
    symbol: meta.symbol,
    yield: {
      ...entry.yield,
      ...(legacyVaultClock ? { sourceFetchedAt: entry.yield.sourceObservedAt, sourceObservedAt: null } : {}),
      chain: entry.yield.chain ?? entry.chain ?? null,
    },
  });

  return "appended";
}

function appendResolvedYieldCandidates(
  resolved: ResolvedYieldEntry[],
  entries: ResolvedYieldCandidate[],
  safetyScores: Map<string, SafetyScoreSnapshot> | null,
  stablecoinSupplyById: Map<string, number>,
  stablecoinSupplyMapState: StablecoinSupplyMapState,
  identityLookups: YieldIdentityLookups,
): void {
  let blockedDrops = 0;
  let ambiguousDrops = 0;
  let unresolvedDrops = 0;
  let sizeGateDrops = 0;
  const trackedMorphoVaultKeys = new Set<string>(Object.values(MORPHO_NET_YIELD_SOURCES).map(({ supplementalSourceKey }) => supplementalSourceKey));

  for (const entry of entries) {
    const isCompoundV3 = isCompoundV3SupplementalCandidate(entry.yield.sourceKey);
    if (isCompoundV3 && !isAdmittedCompoundV3Candidate(entry)) {
      blockedDrops += 1;
      continue;
    }
    if (entry.yield.sourceKey.startsWith(SOMNIALEND_RESERVE.venue.sourceKeyPrefix) &&
        (entry.stablecoinId !== SOMNIALEND_RESERVE.stablecoinId || !meetsYieldSafetyFloor(safetyScores?.get(entry.stablecoinId)?.score))) {
      blockedDrops += 1;
      continue;
    }
    if (entry.yield.sourceKey.endsWith(":v2") && resolveYieldSourceKeyRoute(entry.yield.sourceKey)?.family === "morpho") {
      const score = entry.stablecoinId ? safetyScores?.get(entry.stablecoinId)?.score : undefined;
      if (score == null || !Number.isFinite(score) || score < MIN_SAFETY_SCORE_FOR_YIELD) {
        blockedDrops += 1;
        continue;
      }
    }
    // Tracked Morpho vaults reach the deposit asset through linked projection.
    if (trackedMorphoVaultKeys.has(entry.yield.sourceKey)) continue;
    if (
      isExternalYieldOpportunityType(entry.yield.yieldType) &&
      isBlockedYieldOpportunitySource({
        project: entry.yield.project ?? entry.yield.venueProtocol,
        pool: entry.yield.sourcePool,
        yieldSource: entry.yield.yieldSource,
      })
    ) {
      blockedDrops += 1;
      continue;
    }

    let stablecoinId = entry.stablecoinId;
    if (!stablecoinId) {
      const resolution = resolveYieldCandidateStablecoinId(entry, identityLookups);
      if (resolution.status !== "matched" || !resolution.stablecoinId) {
        if (resolution.status === "ambiguous") ambiguousDrops += 1;
        else unresolvedDrops += 1;
        continue;
      }
      stablecoinId = resolution.stablecoinId;
    }
    if (isCompoundV3 && !isAdmittedCompoundV3Candidate(entry, stablecoinId)) {
      blockedDrops += 1;
      continue;
    }
    const meta = getActiveStablecoinMeta(stablecoinId);
    if (!meta) {
      if (entry.stablecoinId) unresolvedDrops += 1;
      continue;
    }

    const result = appendOptionalYieldCandidate({
      resolved,
      entry,
      meta,
      stablecoinSupplyById,
      stablecoinSupplyMapState,
    });
    if (result === "size-gated") {
      sizeGateDrops += 1;
    }
  }

  if (blockedDrops > 0 || ambiguousDrops > 0 || unresolvedDrops > 0 || sizeGateDrops > 0) {
    logWorkerEventArgs("handler", "warn",
      `[yield-sync] Dropped optional protocol candidates: blocked=${blockedDrops}, ambiguous=${ambiguousDrops}, unresolved=${unresolvedDrops}, sizeGate=${sizeGateDrops}`,
    );
  }
}

export function appendPoolFamilyYieldSources(params: {
  resolved: ResolvedYieldEntry[];
  supplementalCandidates: ResolvedYieldCandidate[];
  safetyScores: Map<string, SafetyScoreSnapshot>;
  safetySnapshotAvailable: boolean;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
}): void {
  const identityLookups = buildYieldIdentityLookups();
  appendResolvedYieldCandidates(
    params.resolved,
    params.supplementalCandidates,
    params.safetySnapshotAvailable ? params.safetyScores : null,
    params.stablecoinSupplyById,
    params.stablecoinSupplyMapState,
    identityLookups,
  );
}
