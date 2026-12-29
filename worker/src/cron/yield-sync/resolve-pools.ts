import { EXTERNAL_OPPORTUNITY_YIELD_TYPES } from "@shared/lib/yield-opportunity-risk";
import { MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CHAIN_META, normalizeChainId } from "@shared/types/chain-identity";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { YieldType } from "@shared/types/yield-vocabulary";
import { normalizeDexSymbol } from "../../lib/dex-cron-constants";
import { normalizeTokenAddress } from "../../lib/dex-liquidity-token-resolution";
import { logWorkerEventArgs, logWorkerEvent } from "../../lib/structured-log";
import type { DlPool, ResolvedYieldCandidate, ResolvedYieldEntry, SafetyScoreSnapshot } from "./types";
import { indexUniqueDlPools } from "../../lib/dl-yield-pools-cache";
import { resolveYieldSourceLabel, resolveYieldTypeLabel } from "./source-risk";
import { meetsYieldSafetyFloor, MIN_LENDING_POOL_APY, MIN_LENDING_POOL_TVL_SHARE_OF_STABLECOIN_SUPPLY, MIN_LENDING_POOL_TVL_USD, MIN_LENDING_POOL_TVL_USD_SMALL_ECOSYSTEM, MIN_SAFETY_SCORE_FOR_YIELD } from "../../lib/yield-config/policy";
import { corroboratesUnderlyingSet, findBestLendingPool, isBlockedYieldOpportunitySource, meetsLendingPoolCoreEligibility, resolvePoolChain } from "../yield-helpers";
import { type StablecoinSupplyMapState } from "./state";
import { AUTO_LENDING_POOL_MAP, AUTO_LENDING_SAFETY_BYPASS_IDS, isAutoLendingCollisionBlockedForStablecoin, LENDING_PROTOCOL_ALLOWLIST } from "../../lib/yield-config/yield-config-lending-protocols";
import { EXPLICIT_YIELD_SOURCE_POOL_MAP, type ExplicitYieldPoolConfig } from "../../lib/yield-config/yield-config-explicit-pools";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { buildYieldIdentityLookups, canUseSymbolOnlyYieldMatch, resolveYieldCandidateStablecoinId, type YieldIdentityLookups } from "./identity";
import { getTrackedContracts } from "../../lib/tracked-contract-index";
import {
  isAdmittedCompoundV3Candidate,
  isCompoundV3SupplementalCandidate,
  isSupplementalVaultYieldSource,
  resolveYieldSourceKeyRoute,
  SOMNIALEND_RESERVE,
} from "../../lib/yield-config/family-registry";

export function buildDlChainFilter(
  meta: Pick<StablecoinMeta, "contracts" | "tradedContracts">,
): Set<string> | undefined {
  const chainIds = new Set<string>();
  for (const contract of getTrackedContracts(meta)) {
    const chainId = normalizeChainId(contract.chain);
    if (!chainId) continue;
    if (CHAIN_META[chainId]) {
      chainIds.add(chainId);
    }
  }

  return chainIds.size > 0 ? chainIds : undefined;
}

export function getTrackedContractAddresses(
  meta: Pick<StablecoinMeta, "contracts" | "tradedContracts">,
): Map<string, Set<string>> {
  const byChain = new Map<string, Set<string>>();
  for (const contract of getTrackedContracts(meta)) {
    const chain = normalizeChainId(contract.chain);
    const address = normalizeTokenAddress(contract.address);
    if (!chain || !address) continue;
    const addresses = byChain.get(chain) ?? new Set<string>();
    addresses.add(address);
    byChain.set(chain, addresses);
  }
  return byChain;
}

const MIN_VARIANT_TVL_USD = 500_000;

const WRAPPER_PREFIX_PATTERNS = ["s", "st", "w"];

const WRAPPER_SUFFIX_PATTERNS = ["SAVE", "VAULT", "EARN", "STAKE"];

interface DiscoveredVariant {
  baseSymbol: string;
  variantSymbol: string;
  poolId: string;
  chain: string;
  project: string;
  tvlUsd: number;
  apy: number;
}

type VariantMatchOutcome = "added" | "duplicate";

function maybeAddVariant(
  pool: DlPool,
  seen: Set<string>,
  trackedSymbols: Set<string>,
  candidateSymbol: string,
  normalizedSymbol: string,
  results: DiscoveredVariant[],
): VariantMatchOutcome | null {
  if (!trackedSymbols.has(candidateSymbol)) {
    return null;
  }
  if (seen.has(normalizedSymbol)) {
    return "duplicate";
  }

  results.push({
    baseSymbol: candidateSymbol,
    variantSymbol: pool.symbol,
    poolId: pool.pool,
    chain: resolvedVenueChain(pool),
    project: pool.project,
    tvlUsd: pool.tvlUsd,
    apy: pool.apy,
  });
  seen.add(normalizedSymbol);
  return "added";
}

/**
 * C20 — the same wrapper symbol can appear on several chains with different TVL, and
 * DeFiLlama's iteration order is arbitrary. Scan the deepest pool first so the
 * reported variant is the largest one (the previous first-wins rule kept a $500k row
 * over its $900k twin) and log how many same-symbol duplicates were dropped.
 */
export function scanForNewVariants(
  dlPools: DlPool[],
  trackedSymbols: Set<string>,
  knownVariantSymbols: Set<string>,
): DiscoveredVariant[] {
  const results: DiscoveredVariant[] = [];
  const seen = new Set<string>();
  let discardedDuplicateCount = 0;

  for (const pool of [...dlPools].sort((a, b) => b.tvlUsd - a.tvlUsd)) {
    if (pool.exposure !== "single") continue;
    if (pool.tvlUsd < MIN_VARIANT_TVL_USD) continue;
    if (pool.apy <= 0) continue;

    const sym = pool.symbol.toUpperCase();
    if (knownVariantSymbols.has(sym)) continue;

    for (const prefix of WRAPPER_PREFIX_PATTERNS) {
      const prefixUpper = prefix.toUpperCase();
      if (sym.startsWith(prefixUpper) && sym.length > prefixUpper.length) {
        const outcome = maybeAddVariant(pool, seen, trackedSymbols, sym.slice(prefixUpper.length), sym, results);
        if (outcome === "duplicate") discardedDuplicateCount += 1;
      }
    }

    for (const suffix of WRAPPER_SUFFIX_PATTERNS) {
      const suffixUpper = suffix.toUpperCase();
      if (sym.endsWith(suffixUpper) && sym.length > suffixUpper.length) {
        const outcome = maybeAddVariant(pool, seen, trackedSymbols, sym.slice(0, -suffixUpper.length), sym, results);
        if (outcome === "duplicate") discardedDuplicateCount += 1;
      }
    }
  }

  if (discardedDuplicateCount > 0) {
    logWorkerEventArgs("handler", "info",
      `[sync-yield-data] Variant scanner kept the highest-TVL pool for ${discardedDuplicateCount} duplicate wrapper symbol match(es)`,
    );
  }
  return results;
}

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

export function buildReservedYieldPoolIds(): Set<string> {
  return new Set([
    ...Object.values(YIELD_POOL_MAP),
    ...Object.values(AUTO_LENDING_POOL_MAP),
    ...Object.values(EXPLICIT_YIELD_SOURCE_POOL_MAP)
      .flat()
      .map((config) => config.poolId),
  ]);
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

export type AutoLendingEligibilityReasonCode =
  | "collision"
  | "safety-score"
  | "pool-exposure"
  | "pool-stablecoin"
  | "protocol-allowlist"
  | "apy-floor"
  | "tvl-floor"
  | "supply-map-unavailable"
  | "source-blocked";

export interface AutoLendingEligibilityVerdict {
  eligible: boolean;
  reasonCodes: AutoLendingEligibilityReasonCode[];
  requiredMinTvlUsd: number;
}

/** Canonical explained verdict for deterministic auto-lending publication. */
export function explainDeterministicAutoLendingEligibility(params: {
  stablecoinId: string;
  pool: DlPool;
  safetyScore?: number;
  safetySnapshotAvailable: boolean;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
}): AutoLendingEligibilityVerdict {
  const requiredMinTvlUsd = getRequiredLendingOpportunityTvlUsd({
    stablecoinId: params.stablecoinId,
    poolChain: resolvePoolChain(params.pool),
    stablecoinSupplyById: params.stablecoinSupplyById,
    stablecoinSupplyMapState: params.stablecoinSupplyMapState,
  });
  const reasonCodes: AutoLendingEligibilityReasonCode[] = [];
  if (params.stablecoinSupplyMapState !== "ok") reasonCodes.push("supply-map-unavailable");

  if (isAutoLendingCollisionBlockedForStablecoin(params.stablecoinId, params.pool)) {
    reasonCodes.push("collision");
  }
  if (
    params.safetySnapshotAvailable &&
    !AUTO_LENDING_SAFETY_BYPASS_IDS.has(params.stablecoinId) &&
    (params.safetyScore ?? 0) < MIN_SAFETY_SCORE_FOR_YIELD
  ) {
    reasonCodes.push("safety-score");
  }
  if (params.pool.exposure !== "single") reasonCodes.push("pool-exposure");
  if (!params.pool.stablecoin) reasonCodes.push("pool-stablecoin");
  if (!LENDING_PROTOCOL_ALLOWLIST.has(params.pool.project)) reasonCodes.push("protocol-allowlist");
  if (params.pool.apy < MIN_LENDING_POOL_APY) reasonCodes.push("apy-floor");
  if (params.pool.tvlUsd < requiredMinTvlUsd) reasonCodes.push("tvl-floor");
  if (isBlockedYieldOpportunitySource(params.pool)) {
    reasonCodes.push("source-blocked");
  }

  return {
    eligible: reasonCodes.length === 0,
    reasonCodes,
    requiredMinTvlUsd,
  };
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

export function finalOpportunityTvlFloor(stablecoinId: string, chain: string | null | undefined, supply: Map<string, number>) {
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
 * Discovery-time size gates keep their absolute-floor fallback when supply is missing.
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

function matchesExplicitYieldPool(
  pool: DlPool,
  config: ExplicitYieldPoolConfig,
  meta: NonNullable<ReturnType<typeof getActiveStablecoinMeta>>,
): boolean {
  const expectedChain = config.expectedChain ? normalizeYieldPoolChain(config.expectedChain) : null;

  if (pool.exposure !== "single") return false;
  if (config.expectedProject && pool.project !== config.expectedProject) return false;
  if (config.expectedSymbol && pool.symbol.trim().toLowerCase() !== config.expectedSymbol.trim().toLowerCase()) {
    return false;
  }
  const chain = resolvePoolChain(pool);
  if (!chain || (expectedChain && chain !== expectedChain)) return false;
  if (config.requireSafetyScore && (!pool.stablecoin || pool.underlyingTokens?.length !== 1)) return false;
  if (!pool.underlyingTokens?.length) return true;
  if (pool.underlyingTokens.some((token) => !token.trim())) return false;

  // Hydration identifies the Polkadot asset by CoinGecko ID instead of a contract.
  if (meta.id === "paxg-paxos" && chain === "polkadot" && config.expectedProject === "hydration-dex") {
    return !!meta.geckoId && pool.underlyingTokens.every((token) => token === `coingecko:${meta.geckoId}`);
  }
  const byChain = getTrackedContractAddresses(meta);
  const addresses = byChain.get(resolvePoolChain(pool, byChain)) ?? new Set<string>();
  const variant = YIELD_VARIANT_MAP[meta.id];
  if (variant?.variantAddress && normalizeChainId(variant.variantChain) === chain &&
      variant.variantSymbol.toLowerCase() === config.expectedSymbol?.toLowerCase()) {
    addresses.add(normalizeTokenAddress(variant.variantAddress));
  }
  return corroboratesUnderlyingSet(pool, addresses);
}

export function explainExplicitYieldPoolEligibility(
  stablecoinId: string,
  config: ExplicitYieldPoolConfig,
  pool: DlPool,
  supply: Map<string, number>,
  safetyScore?: number,
) {
  const meta = getActiveStablecoinMeta(stablecoinId);
  if (!meta || pool.pool !== config.poolId || !matchesExplicitYieldPool(pool, config, meta)) {
    return { reason: "identity-mismatch", requiredMinTvlUsd: null };
  }
  if (config.requireSafetyScore && !meetsYieldSafetyFloor(safetyScore)) {
    const reason = safetyScore == null || !Number.isFinite(safetyScore) ? "safety-score-unavailable" : "below-safety-score";
    return { reason, requiredMinTvlUsd: null };
  }
  if (!Number.isFinite(pool.apy) || pool.apy < (config.minApy ?? MIN_LENDING_POOL_APY)) {
    return { reason: "below-apy-floor", requiredMinTvlUsd: null };
  }
  const floor = EXTERNAL_OPPORTUNITY_YIELD_TYPES.has(config.yieldType)
    ? finalOpportunityTvlFloor(stablecoinId, resolvePoolChain(pool), supply)
    : 0;
  if (floor == null) return { reason: "supply-unavailable", requiredMinTvlUsd: null };
  const requiredMinTvlUsd = Math.max(config.minTvlUsd ?? MIN_LENDING_POOL_TVL_USD, floor);
  const reason = !Number.isFinite(pool.tvlUsd) || pool.tvlUsd < requiredMinTvlUsd ? "below-tvl-floor" : null;
  return { reason, requiredMinTvlUsd };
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

// Preserve provider display names except where the pool proves a different chain.
function resolvedVenueChain(pool: DlPool): string {
  const chain = resolvePoolChain(pool);
  return chain !== normalizeYieldPoolChain(pool.chain) ? chain : pool.chain;
}

function appendResolvedAutoDiscoveredYield(
  resolved: ResolvedYieldEntry[],
  autoDiscoveredIds: Set<string>,
  meta: { id: string; symbol: string },
  pool: DlPool,
): void {
  const yieldType = resolveYieldTypeLabel({ id: meta.id, dataSource: "defillama-auto", pool });
  resolved.push({
    id: meta.id,
    symbol: meta.symbol,
    yield: {
      currentApy: pool.apy,
      apyBase: pool.apyBase,
      apyReward: pool.apyReward,
      sourcePool: pool.pool,
      sourceTvlUsd: pool.tvlUsd,
      dataSource: "defillama-auto",
      yieldType,
      yieldSource: resolveYieldSourceLabel({
        id: meta.id,
        dataSource: yieldType === "lending-opportunity" ? "defillama-auto" : "defillama",
        project: pool.project,
      }),
      exchangeRate: null,
      sourceKey: pool.pool,
      sourceObservedAt: null,
      project: pool.project,
      chain: resolvedVenueChain(pool),
    },
  });
  autoDiscoveredIds.add(meta.id);
}

function isAlreadyResolved(resolved: ResolvedYieldEntry[], id: string, sourceKey: string): boolean {
  return resolved.some((entry) => entry.id === id && entry.yield?.sourceKey === sourceKey);
}

function appendExplicitPoolSources(
  resolved: ResolvedYieldEntry[],
  poolsById: ReadonlyMap<string, DlPool>,
  stablecoinSupplyById: Map<string, number>,
  stablecoinSupplyMapState: StablecoinSupplyMapState,
  safetyScores: ReadonlyMap<string, SafetyScoreSnapshot> | null,
): void {
  for (const [stablecoinId, configs] of Object.entries(EXPLICIT_YIELD_SOURCE_POOL_MAP)) {
    const meta = getActiveStablecoinMeta(stablecoinId);
    if (!meta) continue;

    for (const config of configs) {
      if (isAlreadyResolved(resolved, stablecoinId, config.poolId)) {
        continue;
      }

      const pool = poolsById.get(config.poolId);
      if (!pool || (EXTERNAL_OPPORTUNITY_YIELD_TYPES.has(config.yieldType) && stablecoinSupplyMapState !== "ok")) continue;
      if (explainExplicitYieldPoolEligibility(stablecoinId, config, pool, stablecoinSupplyById, safetyScores?.get(stablecoinId)?.score).reason) continue;

      resolved.push({
        id: meta.id,
        symbol: meta.symbol,
        yield: {
          currentApy: pool.apy,
          apyBase: pool.apyBase,
          apyReward: pool.apyReward,
          sourcePool: pool.pool,
          sourceTvlUsd: pool.tvlUsd,
          dataSource: config.dataSource ?? "defillama",
          exchangeRate: null,
          sourceKey: pool.pool,
          sourceObservedAt: null,
          yieldSource: config.yieldSource,
          yieldType: config.yieldType,
          project: pool.project,
          chain: resolvedVenueChain(pool),
        },
      });
    }
  }
}

function appendDeterministicAutoLending(params: {
  resolved: ResolvedYieldEntry[];
  poolsById: ReadonlyMap<string, DlPool>;
  safetyScores: Map<string, SafetyScoreSnapshot>;
  safetySnapshotAvailable: boolean;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
  autoDiscoveredIds: Set<string>;
}): number {
  let deterministicCount = 0;

  for (const [stablecoinId, poolId] of Object.entries(AUTO_LENDING_POOL_MAP).sort(([a], [b]) => a.localeCompare(b))) {
    if (params.autoDiscoveredIds.has(stablecoinId)) continue;

    const pool = params.poolsById.get(poolId);
    if (!pool) continue;
    const eligibility = explainDeterministicAutoLendingEligibility({
      stablecoinId,
      pool,
      safetyScore: params.safetyScores.get(stablecoinId)?.score,
      safetySnapshotAvailable: params.safetySnapshotAvailable,
      stablecoinSupplyById: params.stablecoinSupplyById,
      stablecoinSupplyMapState: params.stablecoinSupplyMapState,
    });
    if (!eligibility.eligible) continue;

    if (isAlreadyResolved(params.resolved, stablecoinId, poolId)) {
      continue;
    }

    const meta = getActiveStablecoinMeta(stablecoinId);
    if (!meta) continue;

    appendResolvedAutoDiscoveredYield(params.resolved, params.autoDiscoveredIds, meta, pool);
    deterministicCount++;
  }

  return deterministicCount;
}

function appendDynamicAutoLending(params: {
  poolsById: ReadonlyMap<string, DlPool>;
  resolved: ResolvedYieldEntry[];
  dlPools: DlPool[];
  safetyScores: Map<string, SafetyScoreSnapshot>;
  safetySnapshotAvailable: boolean;
  stablecoinSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
  autoDiscoveredIds: Set<string>;
  reservedPoolIds: Set<string>;
  identityLookups: YieldIdentityLookups;
}): number {
  let dynamicCount = 0;

  const lendingCandidates = WORKER_ACTIVE_STABLECOINS.filter(
    (meta) =>
      !params.autoDiscoveredIds.has(meta.id)
      && meta.flags.pegCurrency !== "GOLD"
      && meta.flags.pegCurrency !== "SILVER"
      && (
        !params.safetySnapshotAvailable
        || (params.safetyScores.get(meta.id)?.score ?? 0) >= MIN_SAFETY_SCORE_FOR_YIELD
      ),
  );
  const { identityLookups } = params;

  // Build single-exposure symbol-chain counts and eligible lending pool indexes once per pass.
  const sameSymbolCountsBySymbol = new Map<string, Map<string, number>>();
  const lendingPoolsBySymbol = new Map<string, DlPool[]>();
  const lendingPoolsByUnderlyingAddress = new Map<string, DlPool[]>();
  const lendingPoolOrdinal = new Map<DlPool, number>();
  for (let ordinal = 0; ordinal < params.dlPools.length; ordinal++) {
    const candidate = params.dlPools[ordinal]!;
    if (candidate.exposure !== "single") continue;
    const symbolKey = normalizeDexSymbol(candidate.symbol);
    const chain = resolvePoolChain(candidate);
    if (chain) {
      let byChain = sameSymbolCountsBySymbol.get(symbolKey);
      if (!byChain) {
        byChain = new Map<string, number>();
        sameSymbolCountsBySymbol.set(symbolKey, byChain);
      }
      byChain.set(chain, (byChain.get(chain) ?? 0) + 1);
    }
    if (
      !meetsLendingPoolCoreEligibility(candidate, {
        allowlist: LENDING_PROTOCOL_ALLOWLIST,
        minApy: MIN_LENDING_POOL_APY,
        minTvlUsd: 0,
      }) ||
      isBlockedYieldOpportunitySource(candidate) ||
      params.reservedPoolIds.has(candidate.pool)
    ) {
      continue;
    }
    lendingPoolOrdinal.set(candidate, ordinal);
    const bySym = lendingPoolsBySymbol.get(symbolKey) ?? [];
    bySym.push(candidate);
    lendingPoolsBySymbol.set(symbolKey, bySym);
    for (const rawAddress of candidate.underlyingTokens ?? []) {
      const normalizedAddress = normalizeTokenAddress(rawAddress);
      if (!normalizedAddress) continue;
      const byAddr = lendingPoolsByUnderlyingAddress.get(normalizedAddress) ?? [];
      if (byAddr[byAddr.length - 1] !== candidate) byAddr.push(candidate);
      lendingPoolsByUnderlyingAddress.set(normalizedAddress, byAddr);
    }
  }

  for (const meta of lendingCandidates) {
    const chainFilter = buildDlChainFilter(meta);
    const contractAddresses = getTrackedContractAddresses(meta);
    const symbolKey = normalizeDexSymbol(meta.symbol);
    const sameSymbolCounts = sameSymbolCountsBySymbol.get(symbolKey) ?? new Map<string, number>();
    const indexedCandidates = new Set<DlPool>();
    for (const candidate of lendingPoolsBySymbol.get(symbolKey) ?? []) {
      indexedCandidates.add(candidate);
    }
    for (const addresses of contractAddresses.values()) {
      for (const address of addresses) {
        for (const candidate of lendingPoolsByUnderlyingAddress.get(address) ?? []) {
          indexedCandidates.add(candidate);
        }
      }
    }
    const orderedCandidates = [...indexedCandidates].sort(
      (a, b) => (lendingPoolOrdinal.get(a) ?? 0) - (lendingPoolOrdinal.get(b) ?? 0),
    );
    const pool = findBestLendingPool(
      meta.symbol,
      orderedCandidates,
      LENDING_PROTOCOL_ALLOWLIST,
      {
        minApy: MIN_LENDING_POOL_APY,
        minTvlUsd: 0,
        contractAddresses,
        chainFilter,
        allowSymbolMatch: (chain) => chainFilter
          ? !!chain && canUseSymbolOnlyYieldMatch(meta, identityLookups, chain)
          : canUseSymbolOnlyYieldMatch(meta, identityLookups, null),
        reservedPoolIds: params.reservedPoolIds,
        isBlockedPool: (candidate) => {
          if (isAutoLendingCollisionBlockedForStablecoin(meta.id, candidate)) return true;
          const chain = resolvePoolChain(candidate);
          if (
            meta.flags.yieldBearing
            && normalizeDexSymbol(candidate.symbol) === symbolKey
            && (YIELD_POOL_MAP[meta.id] != null || (chain && (sameSymbolCounts.get(chain) ?? 0) > 1))
            && candidate.pool !== YIELD_POOL_MAP[meta.id]
          ) return true;
          return !passesLendingOpportunitySizeGate({
            stablecoinId: meta.id,
            poolChain: chain,
            sourceTvlUsd: candidate.tvlUsd,
            stablecoinSupplyById: params.stablecoinSupplyById,
            stablecoinSupplyMapState: params.stablecoinSupplyMapState,
          });
        },
      },
    );
    if (!pool) continue;

    if (isAlreadyResolved(params.resolved, meta.id, pool.pool)) {
      continue;
    }

    const fullPool = params.poolsById.get(pool.pool);
    if (!fullPool) continue;
    appendResolvedAutoDiscoveredYield(params.resolved, params.autoDiscoveredIds, meta, fullPool);
    dynamicCount++;
  }

  return dynamicCount;
}

function logNewVariantScan(dlPools: DlPool[]): void {
  const trackedSymbols = new Set(WORKER_ACTIVE_STABLECOINS.map((meta) => meta.symbol.toUpperCase()));
  const knownVariantSymbols = new Set(
    Object.values(YIELD_VARIANT_MAP).map((variant) => variant.variantSymbol.toUpperCase()),
  );
  const newVariants = scanForNewVariants(dlPools, trackedSymbols, knownVariantSymbols);
  if (newVariants.length > 0) {
    logWorkerEventArgs("handler", "info",
      `[sync-yield-data] Variant scanner found ${newVariants.length} new wrapper tokens:`,
      newVariants.map((variant) => `${variant.variantSymbol} (${variant.baseSymbol}, ${variant.chain}, $${(variant.tvlUsd / 1e6).toFixed(1)}M)`).join(", "),
    );
  }
}

export function appendPoolFamilyYieldSources(params: {
  resolved: ResolvedYieldEntry[];
  dlPools: DlPool[];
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

  if (params.dlPools.length === 0) return;

  // Native and variant matches are already in resolved. Apply the same venue
  // identity before linked projections copy them, leaving provider inputs intact.
  const poolsById = indexUniqueDlPools(params.dlPools);
  const dlPools = [...poolsById.values()];
  for (const { yield: source } of params.resolved) {
    if (source?.dataSource !== "defillama" || source.sourcePool !== source.sourceKey) continue;
    const pool = poolsById.get(source.sourceKey);
    if (pool) source.chain = resolvedVenueChain(pool);
  }

  appendExplicitPoolSources(
    params.resolved,
    poolsById,
    params.stablecoinSupplyById,
    params.stablecoinSupplyMapState,
    params.safetySnapshotAvailable ? params.safetyScores : null,
  );

  const reservedExplicitPoolIds = buildReservedYieldPoolIds();
  const autoDiscoveredIds = new Set<string>();
  if (!params.safetySnapshotAvailable) {
    logWorkerEventArgs("handler", "warn", JSON.stringify({
      scope: "sync-yield-data",
      message: "V9 safety snapshot unavailable; retaining eligible auto-lending candidates as unrated",
    }));
  }

  const deterministicCount = appendDeterministicAutoLending({
    resolved: params.resolved,
    poolsById,
    safetyScores: params.safetyScores,
    safetySnapshotAvailable: params.safetySnapshotAvailable,
    stablecoinSupplyById: params.stablecoinSupplyById,
    stablecoinSupplyMapState: params.stablecoinSupplyMapState,
    autoDiscoveredIds,
  });

  const dynamicCount = appendDynamicAutoLending({
    resolved: params.resolved,
    poolsById,
    dlPools,
    safetyScores: params.safetyScores,
    safetySnapshotAvailable: params.safetySnapshotAvailable,
    stablecoinSupplyById: params.stablecoinSupplyById,
    stablecoinSupplyMapState: params.stablecoinSupplyMapState,
    autoDiscoveredIds,
    reservedPoolIds: reservedExplicitPoolIds,
    identityLookups,
  });

  logWorkerEventArgs("handler", "info",
    `[sync-yield-data] Auto-discovery: ${deterministicCount + dynamicCount} lending pools (${deterministicCount} deterministic, ${dynamicCount} dynamic)`,
  );

  logNewVariantScan(dlPools);
}
