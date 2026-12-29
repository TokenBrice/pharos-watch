import { compareCodeUnits } from "@shared/lib/compare";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { logWorkerEventArgs } from "./structured-log";
import {
  dexLiquidityPublishedRowFilter,
  loadDexLiquiditySnapshot,
  type DexLiquidityLoadResult,
} from "./dex-liquidity";
import { loadFreshIndependentLiveReserveMap } from "./live-reserves/store";
import {
  loadRedemptionBackstopSnapshot,
  RedemptionBackstopSnapshotUnavailableError,
} from "./redemption-backstops-store";
import type { RedemptionBackstopRunMetadata } from "./redemption-backstops-store";
import {
  loadStablecoinsCache,
  type StablecoinsCacheLoadOk,
  type StablecoinsCacheLoadResult,
} from "./stablecoins-cache";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/cron-cadences";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { getLiveReserveAdapterMetadata } from "@shared/lib/live-reserve-adapter-metadata";
import { ACTIVE_META_BY_ID, ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { DexDeploymentSupplyCoverage } from "./report-cards-fixed-input";
import type { ReserveSlice } from "@shared/types/reserves";
import type { StablecoinData } from "@shared/types/supply";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type { LenderBookCandidate, LiveReserveSnapshotProvenance } from "./live-reserves/store";
import { parseJsonObject } from "./json-parse";
import type { V9PublicationInputHealth } from "./safety-score-v9/publication-assessment";
import {
  parseProviderSet,
  resolveDexDeploymentAttemptFence,
  resolveDexDeploymentCensusMaxAgeSec,
} from "./dex-deployment-census-coverage";
import { classifyStoredDexCensusState } from "./dex-census-state-machine";
import { isCensusProviderSetSupersededByRegistry } from "@shared/lib/dex-deployment-coverage";

export class ReportCardsSnapshotUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportCardsSnapshotUnavailableError";
  }
}

export interface ReportCardsSnapshotInputs {
  stablecoinsCached: StablecoinsCacheLoadOk;
  dexLiquiditySnapshot: DexLiquidityLoadResult;
  redemptionBackstopMap: Record<string, RedemptionBackstopEntry>;
  redemptionSnapshotProvenance: {
    runId: string | null;
    methodologyVersion: string | null;
    latestUpdatedAt: number | null;
    runMetadata?: RedemptionBackstopRunMetadata;
  };
  liveReserveMap: Map<string, ReserveSlice[]>;
  liveReserveProvenanceMap: ReadonlyMap<string, LiveReserveSnapshotProvenance>;
  lenderBookCandidatesById?: ReadonlyMap<string, LenderBookCandidate>;
  liquidityStale: boolean;
  redemptionStale: boolean;
  inputFreshness: ReportCardsInputFreshness;
  v9PublicationInputHealth: V9PublicationInputHealth;
}

export interface LoadReportCardsSnapshotInputsOptions {
  preloadedStablecoinsCache?: StablecoinsCacheLoadResult;
}

const EMPTY_DEX_LIQUIDITY_SNAPSHOT: DexLiquidityLoadResult = {
  map: {},
  latestUpdatedAt: null,
};

const REPORT_CARD_DEX_LIQUIDITY_FRESHNESS_SEC = DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC;
const REPORT_CARD_REDEMPTION_FRESHNESS_SEC = CRON_INTERVALS["sync-redemption-backstops"] * 2;
const CONFIGURED_INDEPENDENT_LIVE_RESERVE_COIN_COUNT = ACTIVE_STABLECOINS.filter(
  (coin) =>
    coin.liveReservesConfig !== undefined &&
    getLiveReserveAdapterMetadata(coin.liveReservesConfig.adapter)?.evidenceClass === "independent",
).length;

type DeploymentOutcome = "observed_pools" | "verified_no_pools" | "provider_inaccessible";

interface DexDeploymentJoinDbRow {
  stablecoin_id: string;
  chain: string | null;
  contract_address: string | null;
  outcome: string | null;
  outcome_observed_at: number | null;
  chain_tvl_json: string | null;
  reason: string | null;
  observed_pool_count: number | null;
  provider_set_json: string | null;
  discovery_last_crawl_at: number | null;
  deployment_last_attempt_at: number | null;
  deployment_fence_attribution_at: number | null;
}

export interface DexDeploymentSupplyJoinRow {
  chain: string;
  contractAddress: string;
  outcome: DeploymentOutcome;
  observedAt?: number;
  /** Persisted census attribution, present on rows loaded from the DEX census join. */
  census?: {
    reason: string;
    observedPoolCount: number;
    providerSetJson: string;
    discoveryLastCrawlAt: number | null;
    deploymentLastAttemptAt: number | null;
    deploymentFenceAttributionAt: number | null;
  };
}

export interface ReportCardsInputFreshnessEntry {
  updatedAt: number | null;
  ageSeconds: number | null;
  stale: boolean;
}

export interface ReportCardsInputFreshness {
  dexLiquidity: ReportCardsInputFreshnessEntry;
  redemptionBackstops: ReportCardsInputFreshnessEntry;
}

function buildFreshnessEntry(
  updatedAt: number | null,
  nowSec: number,
  maxAgeSec: number,
  forceStale = false,
): ReportCardsInputFreshnessEntry {
  const futureDated = updatedAt != null && updatedAt > nowSec;
  const ageSeconds = updatedAt == null || futureDated ? null : nowSec - updatedAt;
  return {
    updatedAt,
    ageSeconds,
    stale: forceStale || futureDated || ageSeconds == null || ageSeconds > maxAgeSec,
  };
}

function canonicalChain(value: string): string {
  return resolveChainId(value) ?? value.trim().toLowerCase();
}

function canonicalContractAddress(value: string): string {
  const trimmed = value.trim();
  return /^0x[0-9a-f]+$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function supersedeLegacyLowercaseDeploymentRows(
  rows: readonly DexDeploymentSupplyJoinRow[],
): DexDeploymentSupplyJoinRow[] {
  const correctedObservedAtByKey = new Map<string, number>();
  const keyFor = (row: DexDeploymentSupplyJoinRow) => {
    const chain = canonicalChain(row.chain);
    if (CHAIN_META[chain]?.type === "evm") return null;
    return `${chain}\u0000${row.contractAddress.trim().toLowerCase()}`;
  };
  for (const row of rows) {
    const key = keyFor(row);
    if (!key || row.contractAddress === row.contractAddress.toLowerCase() || row.observedAt == null) continue;
    correctedObservedAtByKey.set(key, Math.max(correctedObservedAtByKey.get(key) ?? 0, row.observedAt));
  }

  return rows.filter((row) => {
    const key = keyFor(row);
    if (!key || row.contractAddress !== row.contractAddress.toLowerCase() || row.observedAt == null) return true;
    return (correctedObservedAtByKey.get(key) ?? 0) <= row.observedAt;
  });
}

// A missing chain in a valid sparse map is zero. A null document or entry is unreadable.
type ChainTvl = ReadonlyMap<string, number | null> | null;

function parseChainTvl(value: string | null): ChainTvl {
  const parsed = parseJsonObject(value);
  if (parsed == null) return null;
  const result = new Map<string, number | null>();
  for (const [chain, rawTvl] of Object.entries(parsed)) {
    const canonical = canonicalChain(chain);
    const previous = result.get(canonical);
    if (previous === null) continue;
    const total = typeof rawTvl === "number" && rawTvl >= 0 ? (previous ?? 0) + rawTvl : NaN;
    result.set(canonical, Number.isFinite(total) ? total : null);
  }
  return result;
}

function isDeploymentOutcome(value: string | null): value is DeploymentOutcome {
  return value === "observed_pools" || value === "verified_no_pools" || value === "provider_inaccessible";
}

async function loadDexDeploymentSupplyJoin(db: D1Database): Promise<{
  rowsById: Map<string, DexDeploymentSupplyJoinRow[]>;
  chainTvlById: Map<string, ChainTvl>;
}> {
  const rows = await db
    .prepare(
      `SELECT dl.stablecoin_id, ddo.chain, ddo.contract_address, ddo.outcome,
              ddo.observed_at AS outcome_observed_at, dl.chain_tvl_json,
              ddo.reason, ddo.observed_pool_count, ddo.provider_set_json,
              ddo.last_attempt_at AS deployment_last_attempt_at,
              dm.last_crawl_at AS discovery_last_crawl_at,
              dm.deployment_fence_attribution_at
       FROM dex_liquidity dl
       LEFT JOIN dex_deployment_outcomes ddo ON ddo.stablecoin_id = dl.stablecoin_id
       LEFT JOIN dex_discovery_meta dm ON dm.stablecoin_id = dl.stablecoin_id
       WHERE ${dexLiquidityPublishedRowFilter("dl")}`,
    )
    .all<DexDeploymentJoinDbRow>();

  const rowsById = new Map<string, DexDeploymentSupplyJoinRow[]>();
  const chainTvlById = new Map<string, ChainTvl>();
  for (const row of rows.results ?? []) {
    if (!chainTvlById.has(row.stablecoin_id)) {
      chainTvlById.set(row.stablecoin_id, parseChainTvl(row.chain_tvl_json));
    }
    if (!row.chain || !row.contract_address || !isDeploymentOutcome(row.outcome)) continue;
    rowsById.set(row.stablecoin_id, [
      ...(rowsById.get(row.stablecoin_id) ?? []),
      {
        chain: row.chain,
        contractAddress: row.contract_address,
        outcome: row.outcome,
        ...(row.outcome_observed_at != null ? { observedAt: row.outcome_observed_at } : {}),
        ...(row.reason != null && row.observed_pool_count != null && row.provider_set_json != null
          ? {
              census: {
                reason: row.reason,
                observedPoolCount: row.observed_pool_count,
                providerSetJson: row.provider_set_json,
                discoveryLastCrawlAt: row.discovery_last_crawl_at,
                deploymentLastAttemptAt: row.deployment_last_attempt_at,
                deploymentFenceAttributionAt: row.deployment_fence_attribution_at,
              },
            }
          : {}),
      },
    ]);
  }
  return { rowsById, chainTvlById };
}

/**
 * Trust an outcome only when the owning census classifier admits it as current
 * evidence for that outcome. Superseded, invalid and incomplete-attempt rows
 * cannot manufacture verified-empty supply.
 */
function admitsStoredDeploymentOutcome(
  row: DexDeploymentSupplyJoinRow,
  options: { asOfSec: number; maxOutcomeAgeSec: number } | undefined,
): boolean {
  if (!row.census) return true;
  if (!options || row.observedAt == null) return false;
  const providerSet = parseProviderSet(row.census.providerSetJson);
  if (providerSet === null) return false;
  const state = classifyStoredDexCensusState({
    outcome: row.outcome,
    reason: row.census.reason,
    observedPoolCount: row.census.observedPoolCount,
    observedAt: row.observedAt,
    discoveryLastCrawlAt: resolveDexDeploymentAttemptFence({
      observed_at: row.observedAt,
      discovery_last_crawl_at: row.census.discoveryLastCrawlAt,
      deployment_last_attempt_at: row.census.deploymentLastAttemptAt,
      deployment_fence_attribution_at: row.census.deploymentFenceAttributionAt,
    }),
    providerCount: providerSet.length,
    nowSec: options.asOfSec,
    maxAgeSec: options.maxOutcomeAgeSec,
    providerSetSuperseded:
      isCensusProviderSetSupersededByRegistry(row.chain, row.contractAddress, providerSet),
  });
  return state.evidenceState === "current" &&
    (state.disposition === "verified-no-pools" && row.outcome === "verified_no_pools" ||
      state.disposition === "observed-pools" && row.outcome === "observed_pools" ||
      state.disposition === "provider-outage" && row.outcome === "provider_inaccessible");
}

export function computeDexDeploymentSupplyCoverage(
  asset: Pick<StablecoinData, "chainCirculating" | "contracts"> & Partial<Pick<StablecoinData, "circulating">>,
  deploymentRows: readonly DexDeploymentSupplyJoinRow[],
  chainTvl: ChainTvl,
  options?: { asOfSec: number; maxOutcomeAgeSec: number },
): DexDeploymentSupplyCoverage | null {
  const supplyByChain = new Map<string, number>();
  for (const [chain, point] of Object.entries(asset.chainCirculating ?? {})) {
    // An unknown chain balance cannot be dropped from a full-supply coverage denominator.
    if (typeof point?.current !== "number" || !Number.isFinite(point.current) || point.current < 0) return null;
    const canonical = canonicalChain(chain);
    supplyByChain.set(canonical, (supplyByChain.get(canonical) ?? 0) + point.current);
  }
  const capturedSupplyUsd = [...supplyByChain.values()].reduce((sum, value) => sum + value, 0);
  const totalSupplyUsd = getCirculatingRawOrNull(asset);
  if (totalSupplyUsd === null || totalSupplyUsd <= 0 || !Number.isFinite(capturedSupplyUsd)) return null;
  const toleranceUsd = Math.max(0.000001, totalSupplyUsd * 1e-12);
  // Raw multichain balances are not necessarily a disjoint liability partition.
  // A reviewed economic partition must be admitted separately by the compiler.
  if (capturedSupplyUsd - totalSupplyUsd > toleranceUsd) return null;

  const contractsByChain = new Map<string, string[]>();
  for (const contract of asset.contracts ?? []) {
    const chain = canonicalChain(contract.chain);
    contractsByChain.set(chain, [...(contractsByChain.get(chain) ?? []), canonicalContractAddress(contract.address)]);
  }
  const outcomesByChain = new Map<string, DexDeploymentSupplyJoinRow[]>();
  for (const row of supersedeLegacyLowercaseDeploymentRows(deploymentRows)) {
    const chain = canonicalChain(row.chain);
    outcomesByChain.set(chain, [...(outcomesByChain.get(chain) ?? []), row]);
  }

  let observedSupplyUsd = 0;
  let verifiedNoPoolsSupplyUsd = 0;
  let providerInaccessibleSupplyUsd = 0;
  let unknownSupplyUsd = totalSupplyUsd - capturedSupplyUsd > toleranceUsd ? totalSupplyUsd - capturedSupplyUsd : 0;
  const unknownChains: string[] = [...contractsByChain.keys()].filter((chain) => !supplyByChain.has(chain));

  for (const [chain, supplyUsd] of [...supplyByChain.entries()].sort(([left], [right]) => compareCodeUnits(left, right))) {
    if (supplyUsd <= 0) continue;
    const contracts = contractsByChain.get(chain) ?? [];
    const outcomes = outcomesByChain.get(chain) ?? [];
    const matching =
      contracts.length === 1
        ? outcomes.filter((row) => canonicalContractAddress(row.contractAddress) === contracts[0])
        : [];
    const freshMatching = matching.filter(
      (row) =>
        (!options ||
          (row.observedAt != null &&
            Number.isFinite(row.observedAt) &&
            row.observedAt <= options.asOfSec &&
            options.asOfSec - row.observedAt <= options.maxOutcomeAgeSec)) &&
        admitsStoredDeploymentOutcome(row, options),
    );
    const storedTvl = chainTvl === null ? null : chainTvl.get(chain);
    const chainTvlUsd = storedTvl === undefined ? 0 : storedTvl;
    if (contracts.length !== 1 || freshMatching.length !== 1 || outcomes.length !== 1 ||
        chainTvlUsd === null || !Number.isFinite(chainTvlUsd) || chainTvlUsd < 0) {
      unknownSupplyUsd += supplyUsd;
      unknownChains.push(chain);
      continue;
    }

    switch (freshMatching[0]!.outcome) {
      case "observed_pools":
        if (chainTvlUsd > 0) observedSupplyUsd += supplyUsd;
        else {
          unknownSupplyUsd += supplyUsd;
          unknownChains.push(chain);
        }
        break;
      case "verified_no_pools":
        if (chainTvlUsd === 0) verifiedNoPoolsSupplyUsd += supplyUsd;
        else {
          unknownSupplyUsd += supplyUsd;
          unknownChains.push(chain);
        }
        break;
      case "provider_inaccessible":
        if (chainTvlUsd === 0) providerInaccessibleSupplyUsd += supplyUsd;
        else {
          unknownSupplyUsd += supplyUsd;
          unknownChains.push(chain);
        }
        break;
    }
  }

  const ratio = (value: number) => Math.max(0, Math.min(1, value / totalSupplyUsd));
  return {
    totalSupplyUsd,
    observedSupplyUsd,
    verifiedNoPoolsSupplyUsd,
    providerInaccessibleSupplyUsd,
    unknownSupplyUsd,
    observedSupplyRatio: ratio(observedSupplyUsd),
    verifiedNoPoolsSupplyRatio: ratio(verifiedNoPoolsSupplyUsd),
    providerInaccessibleSupplyRatio: ratio(providerInaccessibleSupplyUsd),
    unknownSupplyRatio: ratio(unknownSupplyUsd),
    unknownChains: unknownChains.sort(compareCodeUnits),
  };
}

function attachDexDeploymentSupplyCoverage(
  snapshot: DexLiquidityLoadResult,
  assets: readonly StablecoinData[],
  join: Awaited<ReturnType<typeof loadDexDeploymentSupplyJoin>>,
  asOfSec: number,
): DexLiquidityLoadResult {
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const map = { ...snapshot.map };
  for (const [stablecoinId, dexRow] of Object.entries(map)) {
    const asset = assetsById.get(stablecoinId);
    if (!asset) continue;
    const meta = ACTIVE_META_BY_ID.get(stablecoinId);
    // Match the classifier's registry footprint, including traded deployments.
    const deployments = [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])];
    const coverage = computeDexDeploymentSupplyCoverage(
      { circulating: asset.circulating, chainCirculating: asset.chainCirculating,
        contracts: deployments.length > 0 ? deployments : asset.contracts },
      join.rowsById.get(stablecoinId) ?? [],
      join.chainTvlById.get(stablecoinId) ?? null,
      { asOfSec, maxOutcomeAgeSec: resolveDexDeploymentCensusMaxAgeSec(deployments) },
    );
    if (coverage) {
      const enriched = { ...dexRow, deploymentSupplyCoverage: coverage } as typeof dexRow & {
        deploymentSupplyCoverage: DexDeploymentSupplyCoverage;
      };
      map[stablecoinId] = enriched;
    }
  }
  return { ...snapshot, map };
}

export async function loadReportCardsSnapshotInputs(
  db: D1Database,
  options: LoadReportCardsSnapshotInputsOptions = {},
): Promise<ReportCardsSnapshotInputs> {
  const [
    stablecoinsCachedResult,
    dexLiquiditySnapshotResult,
    dexDeploymentSupplyJoinResult,
    redemptionBackstopMapResult,
    liveReserveMapResult,
  ] = await Promise.allSettled([
    options.preloadedStablecoinsCache
      ? Promise.resolve(options.preloadedStablecoinsCache)
      : loadStablecoinsCache(db, { mode: "strict", contract: "published" }),
    loadDexLiquiditySnapshot(db),
    loadDexDeploymentSupplyJoin(db),
    loadRedemptionBackstopSnapshot(db),
    loadFreshIndependentLiveReserveMap(db),
  ]);

  if (stablecoinsCachedResult.status === "rejected") {
    throw stablecoinsCachedResult.reason;
  }
  const stablecoinsCached = stablecoinsCachedResult.value;
  if (stablecoinsCached.kind !== "ok") {
    throw new ReportCardsSnapshotUnavailableError("Cached stablecoins data is corrupt");
  }

  let redemptionBackstopSnapshot: Awaited<ReturnType<typeof loadRedemptionBackstopSnapshot>>;
  let redemptionSnapshotUnavailable = false;
  if (redemptionBackstopMapResult.status === "fulfilled") {
    redemptionBackstopSnapshot = redemptionBackstopMapResult.value;
  } else {
    if (!(redemptionBackstopMapResult.reason instanceof RedemptionBackstopSnapshotUnavailableError)) {
      throw redemptionBackstopMapResult.reason;
    }
    logWorkerEventArgs("lib", "warn",
      "[report-cards] Redemption backstop snapshot unavailable; suppressing redemption inputs:",
      redemptionBackstopMapResult.reason,
    );
    redemptionSnapshotUnavailable = true;
    redemptionBackstopSnapshot = { map: {}, latestUpdatedAt: null };
  }

  let dexLiquiditySnapshot = EMPTY_DEX_LIQUIDITY_SNAPSHOT;
  const nowSec = Math.floor(Date.now() / 1000);
  if (dexLiquiditySnapshotResult.status === "fulfilled") {
    dexLiquiditySnapshot =
      dexDeploymentSupplyJoinResult.status === "fulfilled"
        ? attachDexDeploymentSupplyCoverage(
            dexLiquiditySnapshotResult.value,
            stablecoinsCached.payload.peggedAssets,
            dexDeploymentSupplyJoinResult.value,
            nowSec,
          )
        : dexLiquiditySnapshotResult.value;
    if (dexDeploymentSupplyJoinResult.status === "rejected") {
      logWorkerEventArgs("lib", "warn",
        "[report-cards] DEX deployment supply join unavailable; leaving materiality unknown:",
        dexDeploymentSupplyJoinResult.reason,
      );
    }
    if (dexLiquiditySnapshot.latestUpdatedAt != null) {
      const ageSec = nowSec - dexLiquiditySnapshot.latestUpdatedAt;
      if (ageSec < 0) {
        logWorkerEventArgs("lib", "warn", `[report-cards] Liquidity data is future-dated (ahead: ${-ageSec}s)`);
      } else if (ageSec > REPORT_CARD_DEX_LIQUIDITY_FRESHNESS_SEC) {
        logWorkerEventArgs("lib", "warn", `[report-cards] Liquidity data is stale (age: ${ageSec}s)`);
      }
    }
  } else {
    logWorkerEventArgs("lib", "warn",
      "[report-cards] DEX liquidity snapshot unavailable; suppressing liquidity inputs:",
      dexLiquiditySnapshotResult.reason,
    );
  }

  const liveReserveMap =
    liveReserveMapResult.status === "fulfilled"
      ? liveReserveMapResult.value
      : (() => {
          logWorkerEventArgs("lib", "warn",
            "[report-cards] Live reserve snapshot unavailable; falling back to curated reserves:",
            liveReserveMapResult.reason,
          );
          return new Map<string, ReserveSlice[]>();
        })();
  const liveReserveProvenanceMap =
    liveReserveMapResult.status === "fulfilled" && "provenanceById" in liveReserveMapResult.value
      ? liveReserveMapResult.value.provenanceById
      : new Map<string, LiveReserveSnapshotProvenance>();
  const liveReserveCoverageRatio =
    liveReserveMapResult.status !== "fulfilled" ||
    CONFIGURED_INDEPENDENT_LIVE_RESERVE_COIN_COUNT === 0
      ? null
      : liveReserveMap.size / CONFIGURED_INDEPENDENT_LIVE_RESERVE_COIN_COUNT;

  const redemptionFreshness = buildFreshnessEntry(
    // Input expiration never rewrites the actual redemption run timestamp.
    redemptionBackstopSnapshot.latestUpdatedAt,
    nowSec,
    REPORT_CARD_REDEMPTION_FRESHNESS_SEC,
    redemptionSnapshotUnavailable,
  );
  // Run-level binding integrity only; capture quarantines individual assets at
  // the scoring clock so one coin cannot withhold every redemption row (R8).
  if (redemptionBackstopSnapshot.reserveInputAssessment?.state !== "fresh") {
    redemptionSnapshotUnavailable = true;
    redemptionFreshness.stale = true;
  }
  const redemptionStale = redemptionFreshness.stale;
  const redemptionBackstopMap = redemptionStale ? {} : redemptionBackstopSnapshot.map;
  if (redemptionStale) {
    logWorkerEventArgs("lib", "warn",
      `[report-cards] Redemption backstop data is stale or missing` +
        (redemptionFreshness.ageSeconds != null ? ` (age: ${redemptionFreshness.ageSeconds}s)` : ""),
    );
  }

  const dexFreshness = buildFreshnessEntry(
    dexLiquiditySnapshot.latestUpdatedAt,
    nowSec,
    REPORT_CARD_DEX_LIQUIDITY_FRESHNESS_SEC,
    dexLiquiditySnapshotResult.status === "rejected",
  );
  // Derived from the lane freshness so a fulfilled snapshot without a clock
  // cannot carry a healthy capture flag the freshness entry classifies as stale.
  const liquidityStale = dexFreshness.stale;
  const dexState: V9PublicationInputHealth["dex"]["state"] =
    dexLiquiditySnapshotResult.status === "rejected"
      ? "unavailable"
      : dexFreshness.stale
        ? "stale"
        : "current";
  const hasApplicableRedemption =
    redemptionSnapshotUnavailable ||
    Object.keys(redemptionBackstopSnapshot.map).length > 0;
  const redemptionState: V9PublicationInputHealth["redemption"]["state"] =
    !hasApplicableRedemption
      ? "not-applicable"
      : redemptionSnapshotUnavailable
        ? "unavailable"
        : redemptionFreshness.stale
          ? "stale"
          : "current";

  return {
    stablecoinsCached,
    dexLiquiditySnapshot,
    redemptionBackstopMap,
    redemptionSnapshotProvenance: {
      runId: redemptionBackstopSnapshot.runId ?? null,
      methodologyVersion: redemptionBackstopSnapshot.methodologyVersion ?? null,
      latestUpdatedAt: redemptionBackstopSnapshot.latestUpdatedAt,
      runMetadata: redemptionBackstopSnapshot.runMetadata,
    },
    liveReserveMap,
    liveReserveProvenanceMap,
    lenderBookCandidatesById: liveReserveMapResult.status === "fulfilled" ? liveReserveMapResult.value.lenderBookCandidatesById : undefined,
    liquidityStale,
    redemptionStale,
    inputFreshness: {
      dexLiquidity: dexFreshness,
      redemptionBackstops: redemptionFreshness,
    },
    v9PublicationInputHealth: {
      dex: {
        state: dexState,
        generationId:
          dexLiquiditySnapshot.latestUpdatedAt === null
            ? null
            : `dex-liquidity-${dexLiquiditySnapshot.latestUpdatedAt}`,
        updatedAtSec: dexLiquiditySnapshot.latestUpdatedAt,
      },
      redemption: {
        state: redemptionState,
        generationId: redemptionBackstopSnapshot.runId ?? null,
        updatedAtSec: redemptionBackstopSnapshot.latestUpdatedAt,
      },
      liveReserves: {
        state:
          CONFIGURED_INDEPENDENT_LIVE_RESERVE_COIN_COUNT > 0 &&
          liveReserveMapResult.status === "rejected"
            ? "unavailable"
            : "available",
        coverageRatio: liveReserveCoverageRatio,
      },
    },
  };
}
