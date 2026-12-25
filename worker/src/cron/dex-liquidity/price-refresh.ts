import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { WORKER_ACTIVE_IDS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import { CHAIN_META } from "@shared/types/chain-identity";
import { canonicalExitRouteChain, canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { CG_CHAIN_MAP } from "../../lib/chain-registry";
import { recordOutcome, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { CG_ONCHAIN_MIN_RESERVE_USD, fetchCgPoolsByAddressesWithStatus, fetchCgPoolTradesWithStatus, fitsCgPoolBatch, isAddressableCgPoolId, onchainRateLimit, type CgPoolTrade, type CgPoolTradesResult, type CgPoolsByAddressResult } from "../../lib/coingecko-onchain";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import type { SlotDeadline } from "../../lib/cron-timeouts";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { parseCgPool } from "./coingecko-onchain-shared";
import { evaluatePoolPriceCoherence } from "./pool-price-coherence";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import { applyPoolVolumeEligibility, buildDexPriceObservationsFromRetainedPools, filterRetainedPools, hasDexPricePrimaryReference, oldestPriceObservation, quarantineProtocolTvlOutliers } from "./scoring-helpers";
import { suiCoinType } from "../../lib/dex-liquidity-pool-identity/sui-identity";
import { TEMPO_PRICE_BUDGET_MS } from "./tempo-price";
import type { DexPriceObs, PoolEntry, SourcePoolGraph } from "./types";

const PRICE_REFRESH_POLICY = {
  // Full demand (~80 pool batches + up to 120 trade probes) fits inside 150 s once
  // pre-refresh stages stop stalling and D1 breaker writes coalesce across successes.
  budgetMs: 150_000,
  // Measured across 36 consecutive production runs (2026-12-24 to 25) after chunk
  // batching: stagePersistence p50 = 18.3 s, p95 = 29.1 s, max = 30.1 s (fast colos
  // 3.5-4.8 s). 45 s gives 1.5x observed max and +15 s over p95 while recovering 35 s
  // of deadline headroom. Tempo's 20 s cap is reserved only when a Tempo book exists.
  persistenceReserveMs: 45_000,
  requestTimeoutMs: 8_000,
  maxRequests: 220,
  maxConsecutiveFailures: 3,
  // A pool read has no market clock (R3/R6), so a screened quote is clocked only by the newest
  // exact-pair CoinGecko trade at or above the dust floor. Trade probes are one request per pool:
  // best pools and second-protocol pools share the cap one-for-one so multi-protocol consensus
  // coins are never starved by rank-0 demand; coins already covered by >=2 fresh live-lane
  // protocols defer behind coins still needing 1st or 2nd protocol coverage.
  maxTradeRequests: 120,
  minTradeUsd: 1_000,
  // Trade prices are execution prints (fees/slippage); a qualifying print must sit within this band of the screened pool quote.
  maxTradeSpotDivergenceBps: 50,
} as const;

export function priceRefreshDeadlines(
  readinessDeadlineMs = Infinity,
  deadline?: SlotDeadline,
  options?: { reserveTempoBudget?: boolean },
) {
  const tempo = Math.min(deadline?.platformDeadlineMs ?? Infinity, readinessDeadlineMs)
    - PRICE_REFRESH_POLICY.persistenceReserveMs;
  const tempoReserve = options?.reserveTempoBudget === false ? 0 : TEMPO_PRICE_BUDGET_MS;
  return { refresh: tempo - tempoReserve, tempo };
}

interface Contributor {
  stablecoinId: string;
  pool: PoolEntry;
  evidence: DexPriceObs;
}
interface Candidate {
  chain: string;
  network: string;
  address: string;
  contributors: Contributor[];
  oldestObservedAt: number | null;
}
interface RefreshGraph {
  metrics: ReadonlyMap<string, SourcePoolGraph>;
  protocolTvlCaps: Map<string, number>;
  primaryPrices: ReadonlyMap<string, number>;
  registryEvaluatedAtSec: number;
  priceObservations?: Map<string, DexPriceObs[]>;
  /** Quote identities captured before the registry merge, never inferred from retained age. */
  observedThisRun?: ReadonlySet<string>;
}

interface Batch {
  network: string;
  candidates: Candidate[];
  split?: true;
}

interface ProbeEntry {
  contributor: Contributor;
  side: "base" | "quote";
  spot: number;
  support: number;
}
interface Probe {
  candidate: Candidate;
  network: string;
  tokenIds: string[];
  poolReadAt: number;
  /** 0: a coin's best-supported pool (when 0 fresh protocols). 1: its best pool on a 2nd protocol. 2+: everything else. */
  rank: number;
  priority: boolean;
  stale: boolean;
  support: number;
  entries: ProbeEntry[];
}

type PriceRefreshStopReason = "completed" | "request-cap" | "budget" | "deadline" | "consecutive-failures" | "aborted";

function oldestFirst(a: Candidate, b: Candidate): number {
  return (a.oldestObservedAt ?? -Infinity) - (b.oldestObservedAt ?? -Infinity) || a.address.localeCompare(b.address);
}

function oldestBatchFirst(a: Batch, b: Batch): number {
  return oldestFirst(a.candidates[0]!, b.candidates[0]!) || a.network.localeCompare(b.network);
}

// Provider pool IDs include bytes32, suffixed EVM and case-sensitive native identifiers.
function canonicalPoolId(chain: string, id: string): string {
  if (chain === "sui") return canonicalExitRouteScopedId(chain, id);
  return CHAIN_META[chain]?.type === "evm" && /^0x(?:[\da-f]{40}|[\da-f]{64})(?:[._:-]|$)/i.test(id)
    ? id.toLowerCase() : id;
}

function cgPoolId(chain: string, network: string, id: string): string | null {
  return id.startsWith(`${network}_`) ? canonicalPoolId(chain, id.slice(network.length + 1)) : null;
}

function cgScopedId(chain: string, network: string, id: string): string | null {
  return id.startsWith(`${network}_`) ? canonicalExitRouteScopedId(chain, id.slice(network.length + 1)) : null;
}

function observationKey(stablecoinId: string, row: DexPriceObs): string {
  return JSON.stringify([stablecoinId, row.poolKey, row.price, row.observedAt]);
}

function graphPriceEvidence(input: Pick<RefreshGraph, "metrics" | "priceObservations">) {
  return buildDexPriceObservationsFromRetainedPools(
    new Map([...input.metrics].map(([id, graph]) => [id, graph.pools])), input.priceObservations, false,
  );
}

/** Capture only successfully observed live-lane quotes before retained registry rows enter the graph. */
export function captureObservedPoolPrices(input: Pick<RefreshGraph, "metrics" | "priceObservations">, sourceStartedAtSec: number): Set<string> {
  const keys = new Set<string>();
  const now = Math.floor(Date.now() / 1000);
  for (const [id, observations] of graphPriceEvidence(input)) for (const row of observations) {
    if (row.poolKey && typeof row.observedAt === "number" && row.observedAt >= sourceStartedAtSec && row.observedAt <= now) {
      keys.add(observationKey(id, row));
    }
  }
  return keys;
}

function planPriceRefresh(input: RefreshGraph) {
  // Eligibility mutates volume views; evaluate snapshots without changing the source graph.
  const originals = new WeakMap<PoolEntry, PoolEntry>();
  const retained = new Map<string, PoolEntry[]>();
  for (const [id, graph] of input.metrics) {
    if (!WORKER_ACTIVE_IDS.has(id)) continue;
    const snapshots = graph.pools.map((pool) => {
      const copy = { ...pool, extra: pool.extra && { ...pool.extra, measurement: pool.extra.measurement && { ...pool.extra.measurement } } };
      originals.set(copy, pool);
      return copy;
    });
    applyPoolVolumeEligibility(snapshots, { asOfSec: input.registryEvaluatedAtSec, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC });
    retained.set(id, filterRetainedPools(snapshots));
  }
  quarantineProtocolTvlOutliers(retained, input.protocolTvlCaps);
  const metrics = new Map([...retained].filter(([id]) => hasDexPricePrimaryReference(input.primaryPrices.get(id)))
    .map(([id, pools]) => [id, { ...input.metrics.get(id)!, pools: pools.map((pool) => originals.get(pool)!) }]));
  const evidence = graphPriceEvidence({ ...input, metrics });
  const candidates = new Map<string, Candidate>();
  const unsupported: Array<Contributor & { reason: string }> = [];
  const observedProtocolsByCoin = new Map<string, Set<string>>();
  let observedThisRun = 0;
  for (const [stablecoinId, graph] of metrics) {
    const byPool = new Map<string, DexPriceObs[]>();
    for (const observation of evidence.get(stablecoinId) ?? []) {
      if (!observation.poolKey || observation.sourceFamily === "cg_tickers") continue;
      const group = byPool.get(observation.poolKey) ?? [];
      group.push(observation);
      byPool.set(observation.poolKey, group);
    }
    for (const pool of graph.pools) {
      const observations = byPool.get(pool.poolId);
      if (!observations?.length) continue;
      if (observations.every((row) => input.observedThisRun?.has(observationKey(stablecoinId, row)))) {
        observedThisRun++;
        const protocols = observedProtocolsByCoin.get(stablecoinId) ?? new Set<string>();
        for (const row of observations) protocols.add(row.protocol);
        observedProtocolsByCoin.set(stablecoinId, protocols);
        continue;
      }
      // Multiple exact fallbacks collapse to one newly read quote; keep their smallest support bound.
      const observation = observations.reduce((a, b) => a.tvl <= b.tvl ? a : b);
      const contributor = { stablecoinId, pool, evidence: observation };
      const chain = canonicalExitRouteChain(pool.chain);
      const network = CG_CHAIN_MAP[chain] ?? CHAIN_META[chain]?.providers?.coingecko;
      const separator = pool.poolId.indexOf(":");
      const id = separator >= 0 && canonicalExitRouteChain(pool.poolId.slice(0, separator)) === chain
        ? pool.poolId.slice(separator + 1) : pool.poolId;
      const address = canonicalPoolId(chain, id);
      const key = `${chain}:${address}`;
      const reason = !network ? "unmapped-network"
        : (address.length > 200 || /^orderbook(?:[:.-]|$)/i.test(address) || !isAddressableCgPoolId(network, address))
          ? "unaddressable-pool" : null;
      if (reason || !network) {
        unsupported.push({ ...contributor, reason: reason! });
        continue;
      }
      const clock = oldestPriceObservation(observations);
      const candidate = candidates.get(key) ?? { chain, network, address, contributors: [], oldestObservedAt: clock };
      candidate.oldestObservedAt = clock == null || candidate.oldestObservedAt == null ? null : Math.min(clock, candidate.oldestObservedAt);
      candidate.contributors.push(contributor);
      candidates.set(key, candidate);
    }
  }
  const networks = new Map<string, Candidate[]>();
  for (const candidate of candidates.values()) {
    const pools = networks.get(candidate.network) ?? [];
    pools.push(candidate);
    networks.set(candidate.network, pools);
  }
  const batches: Batch[] = [];
  for (const [network, pools] of networks) {
    pools.sort(oldestFirst);
    let batch: Batch | undefined;
    for (const candidate of pools) {
      if (!batch || !fitsCgPoolBatch(network, [...batch.candidates.map((row) => row.address), candidate.address])) {
        batch = { network, candidates: [] };
        batches.push(batch);
      }
      batch.candidates.push(candidate);
    }
  }
  batches.sort(oldestBatchFirst);
  return { candidates: [...candidates.values()], batches, unsupported, observedThisRun, observedProtocolsByCoin };
}

/** Full contributor graph demand, including exact direct-evidence fallbacks; never the display top ten. */
export function measurePriceRefreshDemand(input: RefreshGraph, plan = planPriceRefresh(input)) {
  const counts = new Map<string, number>();
  for (const candidate of plan.candidates) counts.set(candidate.network, (counts.get(candidate.network) ?? 0) + 1);
  const networks = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([network, pools]) => ({
    network, pools, requests: plan.batches.filter((batch) => batch.network === network).length,
  }));
  return {
    networks,
    pools: plan.candidates.length,
    requests: networks.reduce((sum, row) => sum + row.requests, 0),
    unsupportedAttributions: plan.unsupported.length,
    observedThisRun: plan.observedThisRun,
  };
}

/** A post-resolution quote overlay: it writes no registry rows and cannot renew value/volume evidence. */
export async function refreshPoolPrices(input: RefreshGraph & {
  db: D1Database;
  sourceStartedAtSec: number;
  apiKey?: string | null;
  references?: PriceValidationReferences;
  signal?: AbortSignal;
  deadline?: SlotDeadline;
  readinessDeadlineMs?: number;
  reserveTempoBudget?: boolean;
  priorityCoinIds?: ReadonlySet<string>;
  maxTradeRequests?: number;
}) {
  const startedAtMs = Date.now();
  const plan = planPriceRefresh(input);
  const summary = {
    elapsedMs: 0,
    stopReason: "completed" as PriceRefreshStopReason,
    sourceStartedAtSec: input.sourceStartedAtSec,
    freshnessBudgetSec: DEX_FRESHNESS_SEC,
    demand: measurePriceRefreshDemand(input, plan),
    requests: 0,
    tradeRequests: 0,
    secondProtocolTradeRequests: 0,
    breakerWrites: 0,
    refreshed: 0,
    unchangedByReason: {} as Record<string, number>,
    byCoin: {} as Record<string, Record<string, number>>,
    byCoinOmitted: 0,
    batchFailures: {} as Record<string, number>,
    batchSplits: 0,
    failures: [] as Array<{ stablecoinId: string; poolId: string; observedAt: number | null; reason: string; poolReadAt?: number }>,
    failuresOmitted: 0,
  };
  const omittedCoins = new Set<string>();
  function unchanged(contributor: Contributor, reason: string, poolReadAt?: number) {
    summary.unchangedByReason[reason] = (summary.unchangedByReason[reason] ?? 0) + 1;
    if (summary.byCoin[contributor.stablecoinId] || Object.keys(summary.byCoin).length < 25) {
      const coin = summary.byCoin[contributor.stablecoinId] ??= {};
      coin[reason] = (coin[reason] ?? 0) + 1;
    } else omittedCoins.add(contributor.stablecoinId);
    // Samples only: counts live in unchangedByReason/byCoin, and 64 samples (~10 KB)
    // crowded the run's diagnostics out of the 16 KiB sync-dex-liquidity metadata budget.
    if (summary.failures.length < 8) summary.failures.push({
      stablecoinId: contributor.stablecoinId, poolId: contributor.pool.poolId,
      observedAt: contributor.evidence.observedAt ?? null, reason,
      ...(poolReadAt == null ? {} : { poolReadAt }),
    });
    else summary.failuresOmitted++;
  }
  for (const contributor of plan.unsupported) unchanged(contributor, contributor.reason);
  const wallDeadlineMs = startedAtMs + PRICE_REFRESH_POLICY.budgetMs;
  const readinessDeadlineMs = priceRefreshDeadlines(input.readinessDeadlineMs, input.deadline, {
    reserveTempoBudget: input.reserveTempoBudget,
  }).refresh;
  const deadlineMs = Math.min(wallDeadlineMs, readinessDeadlineMs);
  const maxTradeRequests = input.maxTradeRequests ?? PRICE_REFRESH_POLICY.maxTradeRequests;
  let blockedReason = !input.apiKey?.trim() ? "missing-api-key" : null;
  if (!blockedReason && plan.candidates.length && !input.signal?.aborted) {
    try {
      if (!await shouldAttemptFetch(input.db, CIRCUIT_SOURCE.CG_ONCHAIN)) blockedReason = "circuit-open";
    } catch {
      blockedReason = "breaker-read-failed";
    }
  }
  let consecutiveFailures = 0;
  let hasRecordedSuccess = false;
  let hadFailureSinceLastWrite = false;
  let coalescedSuccesses = 0;
  function admissionFailure(): string | null {
    if (input.signal?.aborted) {
      summary.stopReason = "aborted";
      return "aborted";
    }
    if (consecutiveFailures >= PRICE_REFRESH_POLICY.maxConsecutiveFailures) {
      summary.stopReason = "consecutive-failures";
      return "consecutive-failures";
    }
    if (blockedReason) {
      summary.stopReason = "aborted";
      return blockedReason;
    }
    if (summary.requests >= PRICE_REFRESH_POLICY.maxRequests) {
      summary.stopReason = "request-cap";
      return "request-cap";
    }
    if (Date.now() + PRICE_REFRESH_POLICY.requestTimeoutMs >= deadlineMs) {
      summary.stopReason = readinessDeadlineMs <= wallDeadlineMs ? "deadline" : "budget";
      return "budget-exhausted";
    }
    return null;
  }
  async function acquireRead(): Promise<string | null> {
    if (admissionFailure()) return admissionFailure();
    try {
      await onchainRateLimit(summary.requests, input.signal);
    } catch {
      blockedReason = "pacing-failed";
    }
    return admissionFailure();
  }
  /** Returns false when the run aborted; otherwise persists failures immediately and coalesces consecutive successes. */
  async function settleRead(success: boolean): Promise<boolean> {
    if (input.signal?.aborted) {
      blockedReason = "aborted";
      summary.stopReason = "aborted";
      return false;
    }
    if (!success) {
      consecutiveFailures++;
      hadFailureSinceLastWrite = true;
      coalescedSuccesses = 0;
      try {
        const outcome = await recordOutcome(input.db, CIRCUIT_SOURCE.CG_ONCHAIN, false);
        summary.breakerWrites++;
        if (outcome.after.state === "open") blockedReason = "circuit-open";
      } catch {
        blockedReason = "breaker-write-failed";
      }
      return true;
    }
    consecutiveFailures = 0;
    if (!hasRecordedSuccess || hadFailureSinceLastWrite) {
      try {
        const outcome = await recordOutcome(input.db, CIRCUIT_SOURCE.CG_ONCHAIN, true);
        summary.breakerWrites++;
        hasRecordedSuccess = true;
        hadFailureSinceLastWrite = false;
        if (outcome.after.state === "open") blockedReason = "circuit-open";
      } catch {
        blockedReason = "breaker-write-failed";
      }
    } else {
      coalescedSuccesses++;
    }
    return true;
  }
  const probes = new Map<Candidate, Probe>();
  for (let index = 0; index < plan.batches.length; index++) {
    const batch = plan.batches[index]!;
    const deferredReason = await acquireRead();
    if (deferredReason) {
      for (const candidate of batch.candidates) for (const contributor of candidate.contributors) unchanged(contributor, deferredReason);
      continue;
    }
    const poolReadAt = Math.floor(Date.now() / 1000);
    const timeout = createTimeoutSignal({
      timeoutMs: PRICE_REFRESH_POLICY.requestTimeoutMs,
      timeoutReason: new DOMException("DEX price refresh timed out", "TimeoutError"),
      parentSignal: input.signal,
    });
    summary.requests++;
    let result: CgPoolsByAddressResult;
    let transportReason = "coingecko-transport-failure";
    try {
      result = await fetchCgPoolsByAddressesWithStatus(batch.network, batch.candidates.map((row) => row.address), timeout.signal,
        input.apiKey, { timeoutMs: PRICE_REFRESH_POLICY.requestTimeoutMs, maxRetries: 0 });
    } catch (error) {
      transportReason = error instanceof SyntaxError ? "malformed-payload"
        : timeout.isTimedOut() ? "request-timeout" : transportReason;
      result = { transportOk: false, schemaDegraded: false, pools: [] };
    } finally {
      timeout.dispose();
    }
    if (result.rejectedAddresses?.length === batch.candidates.length) {
      summary.requests--;
      for (const candidate of batch.candidates) for (const contributor of candidate.contributors) unchanged(contributor, "unaddressable-pool");
      continue;
    }
    if (!await settleRead(result.transportOk && !result.schemaDegraded)) {
      transportReason = "aborted";
      result = { transportOk: false, schemaDegraded: false, pools: [] };
    }
    if (result.batchRejected) {
      const reason = batch.split ? "split-batch-rejected" : "coingecko-batch-rejected";
      summary.batchFailures[reason] = (summary.batchFailures[reason] ?? 0) + 1;
      if (!batch.split && batch.candidates.length > 1) {
        const middle = Math.ceil(batch.candidates.length / 2);
        const remaining: Batch[] = [
          { network: batch.network, candidates: batch.candidates.slice(0, middle), split: true },
          { network: batch.network, candidates: batch.candidates.slice(middle), split: true },
          ...plan.batches.slice(index + 1),
        ];
        remaining.sort(oldestBatchFirst);
        plan.batches.splice(index + 1, plan.batches.length - index - 1, ...remaining);
        summary.batchSplits++;
        continue;
      }
      transportReason = "batch-rejected";
    }
    for (const candidate of batch.candidates) {
      const exactRows = result.pools.filter((row) => cgPoolId(candidate.chain, batch.network, row.id) === candidate.address);
      // Attribute-only matches diagnose wrong IDs; only the indexed network/pool ID admits a quote.
      const rows = exactRows.length ? exactRows : result.pools.filter((row) =>
        canonicalPoolId(candidate.chain, row.attributes.address) === candidate.address);
      const row = rows.length === 1 ? rows[0] : undefined;
      const parsed = row && parseCgPool(row, candidate.chain);
      const tokenIds = row ? [row.relationships.base_token, row.relationships.quote_token].map((leg) =>
        leg.data.type === "token" ? cgScopedId(candidate.chain, batch.network, leg.data.id) : null) : [];
      const identityOk = row && row.type === "pool" &&
        cgPoolId(candidate.chain, batch.network, row.id) === candidate.address &&
        tokenIds.every((id) => id && (CHAIN_META[candidate.chain]?.type === "evm" ? canonicalEvmAddress(id)
          : candidate.chain === "sui" ? suiCoinType(id) : true));
      const h1 = row?.attributes.volume_usd?.h1;
      const volumeH1Usd = typeof h1 === "string" ? Number(h1) : NaN;
      for (const contributor of candidate.contributors) {
        let reason = result.rejectedAddresses?.includes(candidate.address) ? "unaddressable-pool"
          : !result.transportOk ? transportReason
          : rows.length > 1 ? "ambiguous-pool-identity"
            : !row ? result.schemaDegraded ? "malformed-payload" : "not-returned"
            : !parsed ? "malformed-pool" : !identityOk ? "identity-mismatch" : null;
        if (!reason && parsed) {
          const meta = WORKER_TRACKED_META_BY_ID.get(contributor.stablecoinId);
          const deployments = [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])]
            .filter((deployment) => canonicalExitRouteChain(deployment.chain) === candidate.chain)
            .map((deployment) => canonicalExitRouteScopedId(candidate.chain, deployment.address));
          // Provider network prefixes delimit the identity; Move type names can contain underscores.
          const base = deployments.includes(tokenIds[0]!);
          const quote = deployments.includes(tokenIds[1]!);
          const side = base !== quote ? base ? "base" : "quote" : null;
          const price = side === "base" ? parsed.baseTokenPriceUsd : parsed.quoteTokenPriceUsd;
          reason = !side ? "tracked-leg-mismatch"
            : !Number.isFinite(price) || price <= 0 ? "invalid-price"
              : !Number.isFinite(parsed.tvlUsd) || parsed.tvlUsd < CG_ONCHAIN_MIN_RESERVE_USD ? "invalid-support-tvl"
                : evaluatePoolPriceCoherence(side, parsed).verdict === "reject" ? "incoherent-price"
                  : !isPlausibleDexObservationPrice(contributor.stablecoinId, price, input.references) ? "implausible-price"
                    // No recent above-floor volume: no trade can clock this read, so spend no probe on it.
                    : !(volumeH1Usd >= PRICE_REFRESH_POLICY.minTradeUsd) ? "market-observation-unverified" : null;
          if (!reason) {
            const probe = probes.get(candidate) ?? {
              candidate, network: batch.network, tokenIds: tokenIds as string[], poolReadAt,
              rank: Infinity, priority: false,
              stale: candidate.oldestObservedAt == null || input.sourceStartedAtSec - candidate.oldestObservedAt > DEX_FRESHNESS_SEC,
              support: 0, entries: [],
            };
            const support = Math.min(contributor.pool.tvlUsd, contributor.evidence.tvl, parsed.tvlUsd);
            probe.entries.push({ contributor, side: side!, spot: price, support });
            probe.support = Math.max(probe.support, support);
            if (input.priorityCoinIds?.has(contributor.stablecoinId)) probe.priority = true;
            probes.set(candidate, probe);
          }
        }
        if (reason) unchanged(contributor, reason, poolReadAt);
      }
    }
  }
  // Prevent both rank-0 starvation and mega-cap crowding:
  // - Coins with 0 fresh live-lane protocols place their best pool in rank 0 and best distinct
  //   2nd protocol in rank 1.
  // - Coins with 1 fresh live-lane protocol promote their best new protocol directly to rank 1
  //   (unlocking 2-protocol consensus in 1 probe).
  // - Coins that already have >=2 fresh live-lane protocols this run defer to rank 3+ so they do
  //   not consume trade-probe budget ahead of coins needing 1st/2nd protocol coverage.
  // Within rank 0 and rank 1, priority coins and stale-clock pools precede already-fresh pools,
  // then alternate rank 0 and rank 1 one-for-one (reserving up to half of maxTradeRequests for
  // second-protocol consensus probes).
  const byCoin = new Map<string, Array<{ probe: Probe; support: number; protocol: string }>>();
  for (const probe of probes.values()) for (const entry of probe.entries) {
    const rows = byCoin.get(entry.contributor.stablecoinId) ?? [];
    rows.push({ probe, support: entry.support, protocol: entry.contributor.evidence.protocol });
    byCoin.set(entry.contributor.stablecoinId, rows);
  }
  for (const [stablecoinId, rows] of byCoin) {
    rows.sort((a, b) => b.support - a.support);
    const freshProtocols = plan.observedProtocolsByCoin.get(stablecoinId);
    const freshCount = freshProtocols?.size ?? 0;
    if (freshCount >= 2) {
      for (const [index, { probe }] of rows.entries()) {
        probe.rank = Math.min(probe.rank, index + 3);
      }
      continue;
    }
    if (freshCount === 1) {
      const distinctNewProtocol = rows.findIndex((row) => !freshProtocols!.has(row.protocol));
      for (const [index, { probe }] of rows.entries()) {
        probe.rank = Math.min(probe.rank, index === distinctNewProtocol ? 1 : index + 2);
      }
      continue;
    }
    const secondProtocol = rows.findIndex((row) => row.protocol !== rows[0]!.protocol);
    for (const [index, { probe }] of rows.entries()) {
      probe.rank = Math.min(probe.rank, index === 0 ? 0 : index === secondProtocol ? 1 : index + 2);
    }
  }
  const ordered = [...probes.values()].sort((a, b) =>
    a.rank - b.rank ||
    Number(b.priority) - Number(a.priority) ||
    Number(b.stale) - Number(a.stale) ||
    b.support - a.support ||
    oldestFirst(a.candidate, b.candidate),
  );
  const [bestPools, secondProtocolPools] = [0, 1].map((rank) => ordered.filter((probe) => probe.rank === rank));
  const ranked = [
    ...Array.from({ length: Math.max(bestPools!.length, secondProtocolPools!.length) },
      (_, index) => [bestPools![index], secondProtocolPools![index]]).flat().filter((probe) => probe !== undefined),
    ...ordered.filter((probe) => probe.rank > 1),
  ];
  function admitTrade(probe: Probe, entry: ProbeEntry, trades: readonly CgPoolTrade[], nowSec: number): string | null {
    const scoped = (id: string) => canonicalExitRouteScopedId(probe.candidate.chain, id);
    const [tracked, counter] = entry.side === "base" ? probe.tokenIds : [...probe.tokenIds].reverse();
    // Exact pair legs only; NaN volume fails the dust floor. Newest block clock wins, larger print breaks ties.
    const latest = trades.filter((trade) => trade.volumeUsd >= PRICE_REFRESH_POLICY.minTradeUsd &&
      [scoped(trade.fromToken), scoped(trade.toToken)].sort().join(" ") === [tracked, counter].sort().join(" "))
      .sort((a, b) => b.blockTimestampSec - a.blockTimestampSec || b.volumeUsd - a.volumeUsd)[0];
    const { pool, evidence } = entry.contributor;
    const prior = Math.max(evidence.observedAt ?? -Infinity, pool.priceObservedAt ?? -Infinity);
    if (!latest) return "no-qualifying-trade";
    if (latest.anomalous) return "anomalous-trade";
    if (!Number.isSafeInteger(latest.blockTimestampSec) || latest.blockTimestampSec > nowSec) return "invalid-trade-clock";
    if (latest.blockTimestampSec <= prior || nowSec - latest.blockTimestampSec > DEX_FRESHNESS_SEC) return "no-qualifying-trade";
    const price = scoped(latest.fromToken) === tracked ? latest.priceFromUsd : latest.priceToUsd;
    if (!Number.isFinite(price) || price <= 0) return "invalid-price";
    if (Math.abs(price / entry.spot - 1) * 10_000 > PRICE_REFRESH_POLICY.maxTradeSpotDivergenceBps) return "incoherent-trade-price";
    if (!isPlausibleDexObservationPrice(entry.contributor.stablecoinId, price, input.references)) return "implausible-price";
    // The trade replaces the retained quote, so the old quote's lineage cannot travel with it (R6).
    delete pool.priceCounterparty;
    delete pool.curveNavSpotQuote;
    Object.assign(pool, { price, priceObservedAt: latest.blockTimestampSec, priceSource: "cg_onchain", priceEvidenceTvlUsd: entry.support });
    summary.refreshed++;
    return null;
  }
  for (const [index, probe] of ranked.entries()) {
    const deferredReason = index >= maxTradeRequests ? "trade-probe-deferred" : await acquireRead();
    if (deferredReason) {
      for (const entry of probe.entries) unchanged(entry.contributor, deferredReason, probe.poolReadAt);
      continue;
    }
    const timeout = createTimeoutSignal({
      timeoutMs: PRICE_REFRESH_POLICY.requestTimeoutMs,
      timeoutReason: new DOMException("DEX trade probe timed out", "TimeoutError"),
      parentSignal: input.signal,
    });
    summary.requests++;
    summary.tradeRequests++;
    if (probe.rank === 1) summary.secondProtocolTradeRequests++;
    let result: CgPoolTradesResult;
    let transportReason = "coingecko-transport-failure";
    try {
      result = await fetchCgPoolTradesWithStatus(probe.network, probe.candidate.address, PRICE_REFRESH_POLICY.minTradeUsd, timeout.signal,
        input.apiKey, { timeoutMs: PRICE_REFRESH_POLICY.requestTimeoutMs, maxRetries: 0 });
    } catch (error) {
      transportReason = error instanceof SyntaxError ? "malformed-payload"
        : timeout.isTimedOut() ? "request-timeout" : transportReason;
      result = { transportOk: false, schemaDegraded: false, trades: [] };
    } finally {
      timeout.dispose();
    }
    if (!await settleRead(result.transportOk && !result.schemaDegraded)) {
      transportReason = "aborted";
      result = { transportOk: false, schemaDegraded: false, trades: [] };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    for (const entry of probe.entries) {
      const reason = !result.transportOk ? transportReason : result.schemaDegraded ? "malformed-payload"
        : admitTrade(probe, entry, result.trades, nowSec);
      if (reason) unchanged(entry.contributor, reason, probe.poolReadAt);
    }
  }
  if (coalescedSuccesses > 0 && !input.signal?.aborted && !blockedReason) {
    try {
      await recordOutcome(input.db, CIRCUIT_SOURCE.CG_ONCHAIN, true);
      summary.breakerWrites++;
    } catch {
      // Non-fatal tail flush; earlier success already closed the circuit.
    }
  }
  summary.elapsedMs = Date.now() - startedAtMs;
  summary.byCoinOmitted = omittedCoins.size;
  return summary;
}

export type PriceRefreshSummary = Awaited<ReturnType<typeof refreshPoolPrices>>;
