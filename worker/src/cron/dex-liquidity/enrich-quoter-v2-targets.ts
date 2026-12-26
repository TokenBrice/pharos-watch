import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { canonicalExitRouteChain, canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { DEX_MEASURED_FRESHNESS_MAX_SEC, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { throwIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import type { SlotDeadline } from "../../lib/cron-timeouts";
import { buildMeasuredPoolDirectionKey, buildPancakeMeasuredExecutionTargets, buildSlipstreamMeasuredExecutionTargets, buildUniV3DirectMeasuredExecutionTargets } from "../measured-execution/inventory";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible, isTickSpacingQuoterV2Profile, type DexMeasuredExecutionDeployment } from "../measured-execution/registry";
import { createDexMeasuredExecutionRpcBudget } from "../measured-execution/profiles";
import { captureQuoterV2Pools, QUOTER_V2_CAPTURE_MAX_POOLS, QUOTER_V2_CAPTURE_MAX_REQUESTS, QUOTER_V2_CAPTURE_MAX_WALL_MS } from "./quoter-v2-pool-capture";
import { normalizeProtocol } from "./pool-helpers";
import { readDexSourcePaginationState, type DexSourcePaginationState, type PendingDexSourcePaginationUpdate } from "./source-pagination-state";
import type { SourcePoolGraph, PoolEntry, SymbolLookups } from "./types";
import { incrementReason, type TargetEnrichmentTelemetry } from "./route-telemetry";

/**
 * Each group continues after the last pool it moved past, whatever its pool count does meanwhile, so every listed pool
 * gets a turn. Selection is never execution evidence.
 */
function selectQuoterV2EnrichmentCandidates(
  groups: ReadonlyMap<string, QuoterTargetGroup>,
  positions: ReadonlyMap<string, DexSourcePaginationState>,
): Map<string, `0x${string}`[]> {
  const selected = new Map<string, `0x${string}`[]>();
  const ordered = [...groups].map(([key, { adapterProfileId, chain, pools }]) => {
    const addresses = [...pools.keys()].sort();
    const cursor = positions.get(key)?.cursor;
    // Compared by order, so a stored pool that has left the list still marks its place. No position starts at the head.
    const next = cursor ? addresses.findIndex((address) => address > cursor) : 0;
    return { key, addresses, offset: Math.max(0, next), turnAt: positions.get(key)?.updatedAt ?? 0, used: 0,
      shadow: Number(!isDexMeasuredExecutionDeploymentScoreEligible(adapterProfileId, chain)) };
  });
  // Longest wait first: a group that a stopped run cut short or did not reach leads the next one. Shadow groups wait a
  // day between turns, so they go last and cannot take a scored group's turn.
  ordered.sort((left, right) => left.shadow - right.shadow || left.turnAt - right.turnAt || left.key.localeCompare(right.key));
  let remaining = QUOTER_V2_CAPTURE_MAX_POOLS;
  while (remaining > 0) {
    let added = false;
    for (const group of ordered) {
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
  return selected;
}

function positionKey(groupKey: string): string {
  return `quoter-v2-enrichment:${groupKey}`;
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
type QuoterTargetReferences = Array<{ stablecoinId: string; pool: PoolEntry }>;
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
      if (!getDexMeasuredExecutionDeployment(adapterProfileId, chain)) continue;
      if (input.includeShadowDeployments === false && !isDexMeasuredExecutionDeploymentScoreEligible(adapterProfileId, chain)) continue;
      // Never peel the final address off a fingerprint or other synthetic id.
      const address = canonicalEvmAddress(pool.poolId.startsWith(`${chain}:`) ? pool.poolId.slice(chain.length + 1) : pool.poolId);
      if (!address) continue;
      // PancakeSwap target construction strictly requires measured USD references on both legs.
      if (
        adapterProfileId === "pancakeswap-v3-quoter-v2" &&
        input.untrackedCounterpartyPoolKeys?.has(canonicalExitRouteAssetKey(chain, address))
      ) continue;
      const key = `${adapterProfileId}:${chain}`;
      const group = groups.get(key) ?? { chain, adapterProfileId, pools: new Map<`0x${string}`, QuoterTargetReferences>() };
      const references = group.pools.get(address) ?? [];
      references.push({ stablecoinId, pool });
      group.pools.set(address, references);
      groups.set(key, group);
    }
  }
  const telemetry: TargetEnrichmentTelemetry = [...groups.values()].map((group) => ({
    adapterProfileId: group.adapterProfileId, chain: group.chain,
    candidates: [...group.pools.values()].reduce((sum, refs) => sum + refs.length, 0),
    attempted: 0, enriched: 0, dropReasons: {},
  }));
  const attempted = new Set<PoolEntry>();
  const answered = new Set<PoolEntry>();
  const assets = new Set<string>();
  let exactPoolCount = 0;
  const positionUpdates: PendingDexSourcePaginationUpdate[] = [];
  const positions = new Map<string, DexSourcePaginationState>(
    await mapWithConcurrency([...groups.keys()], 4, async (key) => [
      key,
      await readDexSourcePaginationState(input.db, positionKey(key)),
    ] as const),
  );
  const selectedByGroup = selectQuoterV2EnrichmentCandidates(groups, positions);
  const nowMs = Date.now();
  const deadline = nowMs + (input.deadline?.childCeilingMs(QUOTER_V2_CAPTURE_MAX_WALL_MS, nowMs) ?? QUOTER_V2_CAPTURE_MAX_WALL_MS);
  const rpcBudget = createDexMeasuredExecutionRpcBudget({ maxRequests: QUOTER_V2_CAPTURE_MAX_REQUESTS, deadlineMs: deadline });
  const [leader] = selectedByGroup.keys();
  for (const [key, selected] of selectedByGroup) {
    throwIfAborted(input.signal);
    const group = groups.get(key)!;
    const groupTelemetry = telemetry.find((entry) => entry.adapterProfileId === group.adapterProfileId && entry.chain === group.chain)!;
    if (rpcBudget.remainingRequests === 0 || rpcBudget.stopReason || Date.now() >= deadline) break;
    for (const address of selected) for (const reference of group.pools.get(address)!) {
      attempted.add(reference.pool);
      groupTelemetry.attempted++;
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
    const position = positions.get(key)!;
    // A failed read gets one more try at the same place. Then the group moves on, so one bad pool cannot hold it.
    const held = !result?.ok && (position.updatedAt == null || position.pagesFetched > 0);
    // A group cut short by the groups before it has not had its turn. The leader had the whole run, so its turn counts
    // even then, and a slow group cannot lead twice in a row.
    const cutShort = !result?.ok && key !== leader && (timeout.aborted || rpcBudget.stopReason != null || Date.now() >= deadline);
    if (position.revision && !cutShort) positionUpdates.push({
      sourceKey: positionKey(key), cursor: held ? position.cursor : selected.at(-1)!,
      cycleStartedAt: position.cycleStartedAt ?? input.capturedAt, nowSec: input.capturedAt, completed: false,
      pagesFetched: held ? 0 : selected.length, diagnostics: [],
      expectedRevision: position.revision, generation: crypto.randomUUID(),
    });
    if (!result?.ok) {
      incrementReason(groupTelemetry.dropReasons, result === null ? "deadline-exhausted" : "source-failure",
        selected.reduce((sum, address) => sum + group.pools.get(address)!.length, 0));
      continue;
    }
    const builderInput = { pools: result.pools, chainAddressToId: input.chainAddressToId,
      symbolToChainScopedIds: new Map<string, Map<string, string[]>>(),
      stablecoinPriceById: input.stablecoinPriceById, capturedAt: input.capturedAt, adapterProfileId: group.adapterProfileId };
    const targets = group.adapterProfileId === "pancakeswap-v3-quoter-v2" ? buildPancakeMeasuredExecutionTargets(builderInput)
      : isTickSpacingQuoterV2Profile(group.adapterProfileId) ? buildSlipstreamMeasuredExecutionTargets(builderInput)
      : buildUniV3DirectMeasuredExecutionTargets(builderInput);
    for (const address of selected) {
      let attached = false;
      for (const reference of group.pools.get(address)!) {
        answered.add(reference.pool);
        const physicalId = canonicalExitRouteAssetKey(group.chain, address);
        const target = targets.get(buildMeasuredPoolDirectionKey(reference.stablecoinId, physicalId));
        if (!target) {
          incrementReason(groupTelemetry.dropReasons, "descriptor-builder-unresolved");
          continue;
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
        accumulator.set(buildMeasuredPoolDirectionKey(reference.stablecoinId, physicalId), retainedTarget);
        if (isDexMeasuredExecutionDeploymentScoreEligible(group.adapterProfileId, group.chain)) assets.add(reference.stablecoinId);
        attached = true;
        groupTelemetry.enriched++;
      }
      if (attached) exactPoolCount++;
    }
  }
  // A turn's quotes last about three more hourly runs. In a group too large to come round in that time, an older quote
  // would switch routes on and off instead of keeping them; one extra run stops a group at the edge from flipping.
  const activeGroupCount = [...groups.values()].filter((group) =>
    isDexMeasuredExecutionDeploymentScoreEligible(group.adapterProfileId, group.chain)).length;
  const maxDeferrablePools = (DEX_MEASURED_FRESHNESS_MAX_SEC / 3600 + 1) *
    Math.floor(QUOTER_V2_CAPTURE_MAX_POOLS / Math.max(1, activeGroupCount));
  for (const [key, group] of groups) {
    const entry = telemetry.find((row) => row.adapterProfileId === group.adapterProfileId && row.chain === group.chain)!;
    const admitted = new Set(selectedByGroup.get(key) ?? []);
    for (const [address, references] of group.pools) {
      for (const { pool } of references) {
        // Never read this run, unlike a pool the probe read and refused: an older quote may still stand.
        if (!answered.has(pool) && group.pools.size <= maxDeferrablePools) pool.extra = { ...(pool.extra ?? {}), measuredExecutionTargetDeferred: true };
      }
      const deferred = references.filter((reference) => !attempted.has(reference.pool)).length;
      if (deferred > 0) incrementReason(entry.dropReasons,
        !admitted.has(address) ? "enrichment-cap" : Date.now() >= deadline ? "deadline-exhausted" : "request-budget-exhausted", deferred);
    }
  }
  return { exactPoolCount, exactCapableAssets: [...assets].sort(), telemetry, positionUpdates };
}
