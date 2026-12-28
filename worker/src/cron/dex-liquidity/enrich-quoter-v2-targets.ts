import { z } from "zod";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { canonicalExitRouteChain, canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { DEX_MEASURED_FRESHNESS_MAX_SEC, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import type { SlotDeadline } from "../../lib/cron-timeouts";
import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import type { DexApiPool } from "../../lib/dex-api-types";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { buildMeasuredPoolDirectionKey, buildPancakeMeasuredExecutionTargets, buildSlipstreamMeasuredExecutionTargets, buildUniV3DirectMeasuredExecutionTargets, type PricingOnlyCapture } from "../measured-execution/inventory";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible, isPricingProbeQuoterDeployment, isTickSpacingQuoterV2Profile, type DexMeasuredExecutionDeployment } from "../measured-execution/registry";
import { createDexMeasuredExecutionRpcBudget } from "../measured-execution/profiles";
import { captureQuoterV2Pools, QUOTER_V2_CAPTURE_MAX_POOLS, QUOTER_V2_CAPTURE_MAX_REQUESTS, QUOTER_V2_CAPTURE_MAX_WALL_MS } from "./quoter-v2-pool-capture";
import { normalizeProtocol } from "./pool-helpers";
import { readDexSourcePaginationState, type DexSourcePaginationState, type PendingDexSourcePaginationUpdate } from "./source-pagination-state";
import type { SourcePoolGraph, PoolEntry, SymbolLookups } from "./types";
import { incrementReason, type TargetEnrichmentTelemetry } from "./route-telemetry";

function isPricingOnlyOnlyGroup(group: QuoterTargetGroup): boolean {
  for (const refs of group.pools.values()) {
    if (refs.some((ref) => !ref.pricingOnlyOnly)) return false;
  }
  return true;
}

/**
 * Each scored group continues after the last pool it moved past, whatever its pool count does meanwhile, so every listed
 * pool gets a turn. Off-slot pricing-only shadow groups only spend capacity left over after scored groups, ordered by
 * pool TVL so the deepest pools are read first without mutating scored shadow cursors. Selection is never execution evidence.
 */
function selectQuoterV2EnrichmentCandidates(
  groups: ReadonlyMap<string, QuoterTargetGroup>,
  positions: ReadonlyMap<string, DexSourcePaginationState>,
): Map<string, `0x${string}`[]> {
  const selected = new Map<string, `0x${string}`[]>();
  const scored: Array<{ key: string; addresses: `0x${string}`[]; offset: number; turnAt: number; used: number; shadow: number }> = [];
  const pricingOnly: Array<{ key: string; addresses: `0x${string}`[]; topTvl: number; used: number }> = [];
  for (const [key, group] of groups) {
    if (isPricingOnlyOnlyGroup(group)) {
      const ranked = [...group.pools.entries()].map(([address, refs]) => ({
        address,
        tvl: Math.max(...refs.map((ref) => ref.pool.tvlUsd)),
      }));
      ranked.sort((left, right) => right.tvl - left.tvl || left.address.localeCompare(right.address));
      pricingOnly.push({
        key,
        addresses: ranked.map((entry) => entry.address),
        topTvl: ranked[0]?.tvl ?? 0,
        used: 0,
      });
      continue;
    }
    const addresses = [...group.pools.keys()].sort();
    const cursor = positions.get(key)?.cursor;
    // Compared by order, so a stored pool that has left the list still marks its place. No position starts at the head.
    const next = cursor ? addresses.findIndex((address) => address > cursor) : 0;
    scored.push({
      key, addresses, offset: Math.max(0, next), turnAt: positions.get(key)?.updatedAt ?? 0, used: 0,
      shadow: Number(!isDexMeasuredExecutionDeploymentScoreEligible(group.adapterProfileId, group.chain)),
    });
  }
  // Longest wait first: a group that a stopped run cut short or did not reach leads the next one. Shadow groups wait a
  // day between turns, so they go last and cannot take a scored group's turn.
  scored.sort((left, right) => left.shadow - right.shadow || left.turnAt - right.turnAt || left.key.localeCompare(right.key));
  let remaining = QUOTER_V2_CAPTURE_MAX_POOLS;
  while (remaining > 0) {
    let added = false;
    for (const group of scored) {
      if (remaining === 0) break;
      if (group.used === group.addresses.length) continue;
      const addresses = selected.get(group.key) ?? [];
      addresses.push(group.addresses[(group.offset + group.used) % group.addresses.length]);
      selected.set(group.key, addresses);
      group.used++;
      remaining--;
      added = true;
    }
    if (!added) break;
  }
  pricingOnly.sort((left, right) => right.topTvl - left.topTvl || left.key.localeCompare(right.key));
  while (remaining > 0) {
    let added = false;
    for (const group of pricingOnly) {
      if (remaining === 0) break;
      if (group.used === group.addresses.length) continue;
      const addresses = selected.get(group.key) ?? [];
      addresses.push(group.addresses[group.used]);
      selected.set(group.key, addresses);
      group.used++;
      remaining--;
      added = true;
    }
    if (!added) break;
  }
  return selected;
}

function positionKey(groupKey: string): string {
  return `quoter-v2-enrichment:${groupKey}`;
}

const SLIPSTREAM_DESCRIPTOR_CACHE_MAX_AGE_SEC = 7 * 24 * 60 * 60;
const SLIPSTREAM_DESCRIPTOR_CACHE_MAX_ENTRIES = 500;

const SlipstreamTokenDescriptorSchema = z.object({
  address: z.string().regex(/^0x[a-f0-9]{40}$/),
  symbol: z.string().min(1),
  decimals: z.number().int().min(0).max(255),
});

const SlipstreamPoolDescriptorSchema = z.object({
  poolAddress: z.string().regex(/^0x[a-f0-9]{40}$/),
  tickSpacing: z.number().int().min(1).max(8_388_607),
  tokens: z.tuple([SlipstreamTokenDescriptorSchema, SlipstreamTokenDescriptorSchema]),
  spotToken1PerToken0: z.number().finite().positive(),
  verifiedAt: z.number().int().positive(),
});

const SlipstreamDescriptorCacheSchema = z.object({
  version: z.literal(1),
  descriptors: z.array(SlipstreamPoolDescriptorSchema),
});

type SlipstreamPoolDescriptor = z.infer<typeof SlipstreamPoolDescriptorSchema>;

function slipstreamDescriptorCacheKey(groupKey: string): string {
  return `dex:slipstream-pool-descriptors:v1:${groupKey}`;
}

async function loadSlipstreamDescriptors(
  db: D1Database | undefined,
  groupKey: string,
  nowSec: number,
  signal?: AbortSignal,
): Promise<Map<`0x${string}`, SlipstreamPoolDescriptor>> {
  const result = new Map<`0x${string}`, SlipstreamPoolDescriptor>();
  if (!db) return result;
  try {
    const cached = await getCache(db, slipstreamDescriptorCacheKey(groupKey), signal);
    if (!cached) return result;
    const parsed = SlipstreamDescriptorCacheSchema.safeParse(JSON.parse(cached.value));
    if (!parsed.success) return result;
    for (const descriptor of parsed.data.descriptors) {
      if (descriptor.verifiedAt > nowSec || nowSec - descriptor.verifiedAt > SLIPSTREAM_DESCRIPTOR_CACHE_MAX_AGE_SEC) {
        continue;
      }
      result.set(descriptor.poolAddress as `0x${string}`, descriptor);
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("lib", "warn", `[quoter-v2-enrichment] failed to read Slipstream descriptor cache for ${groupKey}:`, error);
  }
  return result;
}

async function saveSlipstreamDescriptors(
  db: D1Database | undefined,
  groupKey: string,
  descriptors: ReadonlyMap<`0x${string}`, SlipstreamPoolDescriptor>,
  capturedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!db) return;
  const trimmed = [...descriptors.values()]
    .filter((entry) => entry.verifiedAt <= capturedAt && capturedAt - entry.verifiedAt <= SLIPSTREAM_DESCRIPTOR_CACHE_MAX_AGE_SEC)
    .sort((left, right) => right.verifiedAt - left.verifiedAt || left.poolAddress.localeCompare(right.poolAddress))
    .slice(0, SLIPSTREAM_DESCRIPTOR_CACHE_MAX_ENTRIES);
  try {
    await setCacheIfNewer(
      db,
      slipstreamDescriptorCacheKey(groupKey),
      JSON.stringify({ version: 1, descriptors: trimmed }),
      capturedAt,
      signal,
    );
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("lib", "warn", `[quoter-v2-enrichment] failed to save Slipstream descriptor cache for ${groupKey}:`, error);
  }
}

function isExcludedNonClQuoterCandidate(protocol: string, pool: PoolEntry): boolean {
  // Staging already flags V2/Solidly constant-product pools before enrichEvmV2ExecutionModels runs.
  if (pool.extra?.evmV2ExecutionCandidate) return true;
  if (protocol !== "pancakeswap" && protocol !== "aerodrome") return false;
  const descriptor = `${pool.project} ${pool.poolType}`.toLowerCase();
  return (
    /(^|[\s_-])v2([\s_-]|$)|stableswap/.test(descriptor) ||
    /^(cg|gt)-(stable-)?amm$/.test(pool.poolType.trim().toLowerCase())
  );
}

/** Address-bound recovery only; fingerprints continue through the unique-source candidate resolver. */
type QuoterTargetReferences = Array<{ stablecoinId: string; pool: PoolEntry; pricingOnlyOnly?: boolean }>;
type QuoterTargetGroup = { chain: string; adapterProfileId: DexMeasuredExecutionDeployment["adapterProfileId"]; pools: Map<`0x${string}`, QuoterTargetReferences> };

export async function enrichQuoterV2ExecutionTargets(input: {
  /** Holds each group's rotation position; without it every run starts at the head. */
  db?: D1Database;
  metrics: Map<string, SourcePoolGraph>;
  chainAddressToId: SymbolLookups["chainAddressToId"];
  stablecoinPriceById: Map<string, number>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  capturedAt: number;
  deadline?: SlotDeadline;
  pancakeMeasuredTargets: Map<string, DexMeasuredExecutionTarget>;
  slipstreamMeasuredTargets: Map<string, DexMeasuredExecutionTarget>;
  /** Exact `chain:address` keys whose staged tokens include an untracked ERC-20 counterparty. */
  untrackedCounterpartyPoolKeys?: ReadonlySet<string>;
  /** When false, skip score-ineligible shadow deployments whose targets are discarded outside the daily shadow slot. */
  includeShadowDeployments?: boolean;
  /** Receives freshly read pools that cannot back a scored target. */
  pricingOnly?: PricingOnlyCapture;
}): Promise<{
  exactPoolCount: number; exactCapableAssets: string[]; telemetry: TargetEnrichmentTelemetry;
  /** Acknowledge only once the stage that carries this run's targets is durable. */
  positionUpdates: PendingDexSourcePaginationUpdate[];
}> {
  const groups = new Map<string, QuoterTargetGroup>();
  for (const [stablecoinId, metric] of input.metrics) {
    for (const pool of metric.pools) {
      if (pool.extra?.measuredExecutionTarget || pool.extra?.ammExecutionModel || pool.extra?.measurement?.synthetic) continue;
      const protocol = normalizeProtocol(pool.project);
      if (isExcludedNonClQuoterCandidate(protocol, pool)) continue;
      const adapterProfileId = protocol === "uniswap-v3" ? "uniswap-v3-quoter-v2"
        : protocol === "pancakeswap" ? "pancakeswap-v3-quoter-v2"
        : protocol === "aerodrome" ? "aerodrome-slipstream-quoter-v2"
        : protocol === "hyperswap-v3" ? "hyperswap-v3-quoter-v2"
        // Aero's Metaquoter profile is registered but not routed here: attached
        // shadow targets gate their pools (`activation-pending`/`quote-missing`)
        // and would enter the active exit-route coverage denominator (#1630).
        : protocol === "kodiak-v3" ? "kodiak-v3-quoter-v2" : null;
      if (!adapterProfileId) continue;
      const chain = canonicalExitRouteChain(pool.chain);
      const deployment = getDexMeasuredExecutionDeployment(adapterProfileId, chain);
      if (!deployment) continue;
      const shadowSkippedForScoring =
        input.includeShadowDeployments === false && !isDexMeasuredExecutionDeploymentScoreEligible(adapterProfileId, chain);
      if (shadowSkippedForScoring && (pool.tvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD ||
        !input.pricingOnly?.hasSizedCoin(stablecoinId) ||
        !isPricingProbeQuoterDeployment(deployment.protocol, chain, adapterProfileId, true))) continue;
      // Never peel the final address off a fingerprint or other synthetic id.
      const address = canonicalEvmAddress(pool.poolId.startsWith(`${chain}:`) ? pool.poolId.slice(chain.length + 1) : pool.poolId);
      if (!address) continue;
      // PancakeSwap target construction strictly requires measured USD references on both legs;
      // pricing-only probes only pair with trusted USDC/USDT.
      if (
        (adapterProfileId === "pancakeswap-v3-quoter-v2" || shadowSkippedForScoring) &&
        input.untrackedCounterpartyPoolKeys?.has(canonicalExitRouteAssetKey(chain, address))
      ) continue;
      const key = `${adapterProfileId}:${chain}`;
      const group = groups.get(key) ?? { chain, adapterProfileId, pools: new Map<`0x${string}`, QuoterTargetReferences>() };
      const references = group.pools.get(address) ?? [];
      references.push({ stablecoinId, pool, ...(shadowSkippedForScoring ? { pricingOnlyOnly: true } : {}) });
      group.pools.set(address, references);
      groups.set(key, group);
    }
  }
  const telemetry: TargetEnrichmentTelemetry = [...groups.values()].flatMap((group) => {
    const candidates = [...group.pools.values()].reduce(
      (sum, refs) => sum + refs.filter((ref) => !ref.pricingOnlyOnly).length, 0,
    );
    return candidates > 0
      ? [{ adapterProfileId: group.adapterProfileId, chain: group.chain, candidates, attempted: 0, enriched: 0, dropReasons: {} }]
      : [];
  });
  const attempted = new Set<PoolEntry>();
  const answered = new Set<PoolEntry>();
  const assets = new Set<string>();
  let exactPoolCount = 0;
  const positionUpdates: PendingDexSourcePaginationUpdate[] = [];
  const positions = new Map<string, DexSourcePaginationState>(
    await mapWithConcurrency(
      [...groups].filter(([, group]) => !isPricingOnlyOnlyGroup(group)),
      4,
      async ([key]) => [key, await readDexSourcePaginationState(input.db, positionKey(key))] as const,
    ),
  );
  const slipstreamDescriptorsByGroup = new Map<string, Map<`0x${string}`, SlipstreamPoolDescriptor>>(
    await mapWithConcurrency(
      [...groups].filter(([, group]) => isTickSpacingQuoterV2Profile(group.adapterProfileId)),
      4,
      async ([key]) => [key, await loadSlipstreamDescriptors(input.db, key, input.capturedAt, input.signal)] as const,
    ),
  );
  const dirtySlipstreamGroups = new Set<string>();
  const selectedByGroup = selectQuoterV2EnrichmentCandidates(groups, positions);
  const nowMs = Date.now();
  const deadline = nowMs + (input.deadline?.childCeilingMs(QUOTER_V2_CAPTURE_MAX_WALL_MS, nowMs) ?? QUOTER_V2_CAPTURE_MAX_WALL_MS);
  const rpcBudget = createDexMeasuredExecutionRpcBudget({ maxRequests: QUOTER_V2_CAPTURE_MAX_REQUESTS, deadlineMs: deadline });
  const [leader] = selectedByGroup.keys();
  for (const [key, selected] of selectedByGroup) {
    throwIfAborted(input.signal);
    const group = groups.get(key)!;
    const groupTelemetry = telemetry.find((entry) => entry.adapterProfileId === group.adapterProfileId && entry.chain === group.chain);
    if (rpcBudget.remainingRequests === 0 || rpcBudget.stopReason || Date.now() >= deadline) break;
    for (const address of selected) for (const reference of group.pools.get(address)!) {
      if (reference.pricingOnlyOnly) continue;
      attempted.add(reference.pool);
      if (groupTelemetry) groupTelemetry.attempted++;
    }
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const result = await captureQuoterV2Pools({
      adapterProfileId: group.adapterProfileId, chain: group.chain,
      candidates: selected.map((poolAddress) => ({ poolAddress })),
      chainAddressToId: input.chainAddressToId, trackedStablecoinPrices: input.stablecoinPriceById,
      chainRpcs: input.chainRpcs, signal, rpcBudget,
    }).catch((error: unknown) => {
      // Our local deadline defers the remaining identities; caller cancellation must propagate.
      throwIfAborted(input.signal);
      if (!timeout.aborted) throw error;
      return null;
    });
    const position = positions.get(key);
    // A failed read gets one more try at the same place. Then the group moves on, so one bad pool cannot hold it.
    const held = !result?.ok && (position?.updatedAt == null || position.pagesFetched > 0);
    // A group cut short by the groups before it has not had its turn. The leader had the whole run, so its turn counts
    // even then, and a slow group cannot lead twice in a row.
    const cutShort = !result?.ok && key !== leader && (timeout.aborted || rpcBudget.stopReason != null || Date.now() >= deadline);
    if (position?.revision && !cutShort && groupTelemetry) positionUpdates.push({
      sourceKey: positionKey(key), cursor: held ? position.cursor : selected.at(-1)!,
      cycleStartedAt: position.cycleStartedAt ?? input.capturedAt, nowSec: input.capturedAt, completed: false,
      pagesFetched: held ? 0 : selected.length, diagnostics: [],
      expectedRevision: position.revision, generation: crypto.randomUUID(),
    });
    if (!result?.ok) {
      if (groupTelemetry) {
        incrementReason(groupTelemetry.dropReasons, result === null ? "deadline-exhausted" : "source-failure",
          selected.reduce((sum, address) => sum + group.pools.get(address)!.filter((ref) => !ref.pricingOnlyOnly).length, 0));
      }
      continue;
    }
    const builderInput = { pools: result.pools, chainAddressToId: input.chainAddressToId,
      symbolToChainScopedIds: new Map<string, Map<string, string[]>>(),
      stablecoinPriceById: input.stablecoinPriceById, capturedAt: input.capturedAt, adapterProfileId: group.adapterProfileId };
    const buildTargets = group.adapterProfileId === "pancakeswap-v3-quoter-v2" ? buildPancakeMeasuredExecutionTargets
      : isTickSpacingQuoterV2Profile(group.adapterProfileId) ? buildSlipstreamMeasuredExecutionTargets
      : buildUniV3DirectMeasuredExecutionTargets;
    const targets = buildTargets(builderInput);
    const pricingOnlyTargets = input.pricingOnly?.buildFromPools(buildTargets, builderInput);
    const verifiedPoolByAddress = new Map<`0x${string}`, DexApiPool>();
    for (const capturedPool of result.pools) {
      const addr = canonicalEvmAddress(capturedPool.poolAddress);
      if (addr) verifiedPoolByAddress.set(addr, capturedPool);
    }
    const descriptorCache = slipstreamDescriptorsByGroup.get(key);
    if (descriptorCache) {
      for (const address of selected) {
        const capturedPool = verifiedPoolByAddress.get(address);
        if (
          capturedPool &&
          capturedPool.tokens.length === 2 &&
          Number.isInteger(capturedPool.tickSpacing) &&
          capturedPool.tickSpacing != null &&
          capturedPool.tickSpacing > 0 &&
          capturedPool.price != null &&
          Number.isFinite(capturedPool.price) &&
          capturedPool.price > 0
        ) {
          const [t0, t1] = capturedPool.tokens;
          const a0 = canonicalEvmAddress(t0.address);
          const a1 = canonicalEvmAddress(t1.address);
          if (a0 && a1 && t0.symbol.trim() && t1.symbol.trim()) {
            descriptorCache.set(address, {
              poolAddress: address,
              tickSpacing: capturedPool.tickSpacing,
              tokens: [
                { address: a0, symbol: t0.symbol.trim(), decimals: t0.decimals },
                { address: a1, symbol: t1.symbol.trim(), decimals: t1.decimals },
              ],
              spotToken1PerToken0: capturedPool.price,
              verifiedAt: input.capturedAt,
            });
            dirtySlipstreamGroups.add(key);
          }
        } else if (descriptorCache.delete(address)) {
          dirtySlipstreamGroups.add(key);
        }
      }
    }
    const deployment = getDexMeasuredExecutionDeployment(group.adapterProfileId, group.chain);
    const canEvictPricingOnly = deployment != null && isPricingProbeQuoterDeployment(deployment.protocol, group.chain, group.adapterProfileId, true);
    for (const address of selected) {
      let attached = false;
      const capturedPool = verifiedPoolByAddress.get(address);
      const confirmedSubFloor = capturedPool != null && capturedPool.tvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD;
      const confirmedDisqualified = result.disqualifiedAddresses?.has(address) === true;
      for (const reference of group.pools.get(address)!) {
        const physicalId = canonicalExitRouteAssetKey(group.chain, address);
        const directionKey = buildMeasuredPoolDirectionKey(reference.stablecoinId, physicalId);
        if (reference.pricingOnlyOnly) {
          const pricingTarget = pricingOnlyTargets?.get(directionKey);
          if (pricingTarget) {
            const effectiveTvl = Math.min(pricingTarget.retainedTvlUsd, reference.pool.tvlUsd);
            input.pricingOnly?.add(pricingTarget, effectiveTvl, {
              authoritative: confirmedSubFloor || effectiveTvl >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD,
            });
          } else if (canEvictPricingOnly && confirmedDisqualified) {
            input.pricingOnly?.evict(reference.stablecoinId, physicalId);
          } else if (canEvictPricingOnly && confirmedSubFloor) {
            input.pricingOnly?.evictSubFloorPool(group.chain, physicalId, capturedPool.tokens, reference.stablecoinId);
          }
          continue;
        }
        answered.add(reference.pool);
        const target = targets.get(directionKey);
        if (!target) {
          const pricingTarget = pricingOnlyTargets?.get(directionKey);
          if (pricingTarget) {
            const effectiveTvl = Math.min(pricingTarget.retainedTvlUsd, reference.pool.tvlUsd);
            input.pricingOnly?.add(pricingTarget, effectiveTvl, {
              authoritative: confirmedSubFloor || effectiveTvl >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD,
            });
          } else if (canEvictPricingOnly && confirmedDisqualified) {
            input.pricingOnly?.evict(reference.stablecoinId, physicalId);
          } else if (canEvictPricingOnly && confirmedSubFloor) {
            input.pricingOnly?.evictSubFloorPool(group.chain, physicalId, capturedPool.tokens, reference.stablecoinId);
          }
          if (groupTelemetry) incrementReason(groupTelemetry.dropReasons, "descriptor-builder-unresolved");
          continue;
        }
        if (canEvictPricingOnly && confirmedSubFloor) {
          input.pricingOnly?.evictSubFloorPool(group.chain, physicalId, capturedPool.tokens, reference.stablecoinId);
        }
        const retainedTarget = { ...target, retainedTvlUsd: reference.pool.tvlUsd };
        const extra = { ...(reference.pool.extra ?? {}) };
        // Factory membership has now proved the exact CL family; a preexisting
        // diagnostic V2 join refusal must not hide the current identity proof.
        delete extra.executionCapabilityGate;
        extra.measuredExecutionTarget = retainedTarget;
        extra.measuredExecutionPhysicalPoolId = physicalId;
        reference.pool.extra = extra;
        const accumulator = group.adapterProfileId === "pancakeswap-v3-quoter-v2" ? input.pancakeMeasuredTargets : input.slipstreamMeasuredTargets;
        accumulator.set(directionKey, retainedTarget);
        if (isDexMeasuredExecutionDeploymentScoreEligible(group.adapterProfileId, group.chain)) assets.add(reference.stablecoinId);
        attached = true;
        if (groupTelemetry) groupTelemetry.enriched++;
      }
      if (attached) exactPoolCount++;
    }
  }
  // Carry forward verified immutable Slipstream pool descriptors for pools not read in this
  // 128-pool cursor rotation so Aerodrome pools never rotate to zero overlap between generations.
  const carriedPools = new Set<PoolEntry>();
  for (const [key, group] of groups) {
    const descriptorCache = slipstreamDescriptorsByGroup.get(key);
    const groupTelemetry = telemetry.find((entry) => entry.adapterProfileId === group.adapterProfileId && entry.chain === group.chain);
    if (!descriptorCache || descriptorCache.size === 0 || !groupTelemetry) continue;
    const syntheticPools: DexApiPool[] = [];
    const carriedPoolAddresses = new Set<string>();
    const carryReferences = new Map<`0x${string}`, QuoterTargetReferences>();
    for (const [address, references] of group.pools) {
      const pendingRefs = references.filter((ref) => !ref.pricingOnlyOnly && !answered.has(ref.pool));
      if (pendingRefs.length === 0) continue;
      const descriptor = descriptorCache.get(address);
      if (!descriptor) continue;
      const maxTvl = Math.max(...pendingRefs.map((ref) => ref.pool.tvlUsd));
      if (!Number.isFinite(maxTvl) || maxTvl <= 0) continue;
      carriedPoolAddresses.add(address);
      carryReferences.set(address, pendingRefs);
      syntheticPools.push({
        source: "aerodrome-slipstream",
        chain: group.chain,
        poolAddress: descriptor.poolAddress,
        poolType: "aerodrome-slipstream-unknown-fee",
        tokens: descriptor.tokens.map((token) => ({ ...token })),
        tvlUsd: maxTvl,
        price: descriptor.spotToken1PerToken0,
        volume24hUsd: null,
        feeRate: null,
        tickSpacing: descriptor.tickSpacing,
        balances: null,
      });
    }
    if (syntheticPools.length === 0) continue;
    const carriedTargets = buildSlipstreamMeasuredExecutionTargets({
      pools: syntheticPools,
      chainAddressToId: input.chainAddressToId,
      symbolToChainScopedIds: new Map<string, Map<string, string[]>>(),
      stablecoinPriceById: input.stablecoinPriceById,
      capturedAt: input.capturedAt,
      adapterProfileId: group.adapterProfileId,
      carriedPoolAddresses,
    });
    for (const [address, references] of carryReferences) {
      const physicalId = canonicalExitRouteAssetKey(group.chain, address);
      let attached = false;
      for (const reference of references) {
        const target = carriedTargets.get(buildMeasuredPoolDirectionKey(reference.stablecoinId, physicalId));
        if (!target) continue;
        const retainedTarget = { ...target, retainedTvlUsd: reference.pool.tvlUsd };
        const extra = { ...(reference.pool.extra ?? {}) };
        delete extra.executionCapabilityGate;
        extra.measuredExecutionTarget = retainedTarget;
        extra.measuredExecutionPhysicalPoolId = physicalId;
        reference.pool.extra = extra;
        input.slipstreamMeasuredTargets.set(buildMeasuredPoolDirectionKey(reference.stablecoinId, physicalId), retainedTarget);
        if (isDexMeasuredExecutionDeploymentScoreEligible(group.adapterProfileId, group.chain)) assets.add(reference.stablecoinId);
        carriedPools.add(reference.pool);
        attached = true;
        groupTelemetry.enriched++;
      }
      if (attached) exactPoolCount++;
    }
  }
  for (const key of dirtySlipstreamGroups) {
    const descriptorCache = slipstreamDescriptorsByGroup.get(key);
    if (descriptorCache) {
      await saveSlipstreamDescriptors(input.db, key, descriptorCache, input.capturedAt, input.signal);
    }
  }
  // A turn's quotes last about three more hourly runs. In a group too large to come round in that time, an older quote
  // would switch routes on and off instead of keeping them; one extra run stops a group at the edge from flipping.
  const activeGroupCount = [...groups.values()].filter((group) =>
    isDexMeasuredExecutionDeploymentScoreEligible(group.adapterProfileId, group.chain)).length;
  const maxDeferrablePools = (DEX_MEASURED_FRESHNESS_MAX_SEC / 3600 + 1) *
    Math.floor(QUOTER_V2_CAPTURE_MAX_POOLS / Math.max(1, activeGroupCount));
  for (const [key, group] of groups) {
    const entry = telemetry.find((row) => row.adapterProfileId === group.adapterProfileId && row.chain === group.chain);
    if (!entry) continue;
    const admitted = new Set(selectedByGroup.get(key) ?? []);
    for (const [address, references] of group.pools) {
      const scoredRefs = references.filter((ref) => !ref.pricingOnlyOnly);
      for (const { pool } of scoredRefs) {
        // Never read this run, unlike a pool the probe read and refused: an older quote may still stand.
        if (!answered.has(pool) && !carriedPools.has(pool) && group.pools.size <= maxDeferrablePools) {
          pool.extra = { ...(pool.extra ?? {}), measuredExecutionTargetDeferred: true };
        }
      }
      const deferred = scoredRefs.filter((reference) => !attempted.has(reference.pool) && !carriedPools.has(reference.pool)).length;
      if (deferred > 0) incrementReason(entry.dropReasons,
        !admitted.has(address) ? "enrichment-cap" : Date.now() >= deadline ? "deadline-exhausted" : "request-budget-exhausted", deferred);
    }
  }
  return { exactPoolCount, exactCapableAssets: [...assets].sort(), telemetry, positionUpdates };
}
