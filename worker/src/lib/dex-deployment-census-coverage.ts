import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import {
  DEX_DISCOVERY_PROVIDER_REGISTRY,
  getDexDiscoveryProviders,
} from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { rotateFromCursor } from "./cursor-rotation";
import { tryParseJson } from "./json-parse";

export const DISCOVERY_TIERS = {
  // Sentinel: coins with zero discovered pools get the highest crawl cadence (t1).
  T1_ZERO_POOL_SENTINEL: 0,
  T2_MAX_POOLS: 4,
  // The discovery cron runs every six hours, so 28 runs is one week.
  T2_MODULO: 28,
  T3_MODULO: 28,
  BACKOFF_T2_MISSES: 3,
  BACKOFF_T3_MISSES: 6,
  BACKOFF_DORMANT_MISSES: 10,
  DORMANT_INTERVAL_SEC: DAY_SECONDS,
} as const;

/**
 * Per-coin wall-clock crawl budget, shared by every provider stage of one coin
 * crawl. Window selection exists to keep a footprint's priced targets inside it,
 * so the budget lives beside the pricing table it is compared against.
 */
export const DEX_DISCOVERY_PER_COIN_BUDGET_MS = 25_000;

/**
 * Wall-clock cost of one bounded provider query for a deployment: the provider's
 * pacing floor plus a measured request allowance. A deployment may be visited by
 * several serial stages, so window pricing must include every registered
 * provider rather than only the first one. The old first-provider estimate
 * admitted windows that fit CoinGecko but expired before GT/DexScreener/Curve,
 * repeatedly publishing bounded-crawl gaps for the tail.
 */
export interface DiscoveryTargetWindow {
  targets: ContractDeployment[];
  windowed: boolean;
  estimatedCostMs: number;
  totalEstimatedCostMs: number;
}

interface SelectDiscoveryTargetWindowOptions {
  targets: readonly ContractDeployment[];
  /** Keep these deployments in the rotation order but never crawl or charge them. */
  currentKeys?: ReadonlySet<string>;
  cursor: string | null | undefined;
  budgetMs: number;
}

export function discoveryTargetCursorKey(deployment: ContractDeployment): string {
  return canonicalExitRouteAssetKey(deployment.chain, deployment.address);
}

/**
 * Estimated per-coin budget consumed by one deployment. Chains with no
 * registered discovery provider cost nothing: no stage ever queries them and
 * their census rows are re-asserted from the static registry every run.
 */
export function estimateDeploymentCrawlCostMs(chain: string, address?: string): number {
  return DEX_DISCOVERY_PROVIDER_REGISTRY.reduce(
    (sum, provider) => sum + (
      provider.lifecycle === "active" && provider.supports(chain, address)
        ? provider.requestCostMs
        : 0
    ),
    0,
  );
}

/**
 * Pick the slice of a coin's deployment footprint that one crawl can actually
 * finish inside the per-coin budget, resuming after the last deployment a
 * provider reached on the previous run.
 *
 * The stages iterate the whole target list before handing control to the next
 * stage, so an oversized footprint let the first stage (CoinGecko on-chain)
 * consume the entire per-coin budget and permanently starved every chain only a
 * later stage can serve. Bounding the list instead of the stage keeps rotation
 * fair across all providers, and deployments outside the window keep their
 * previous census row rather than being downgraded to a bounded-crawl deferral.
 */
export function selectDiscoveryTargetWindow({
  targets,
  currentKeys,
  cursor,
  budgetMs,
}: SelectDiscoveryTargetWindowOptions): DiscoveryTargetWindow {
  const due = currentKeys?.size ? targets.filter(t => !currentKeys.has(discoveryTargetCursorKey(t))) : targets;
  const totalEstimatedCostMs = due.reduce(
    (sum, target) => sum + estimateDeploymentCrawlCostMs(target.chain, target.address),
    0,
  );
  if (due.length === 0 || totalEstimatedCostMs <= budgetMs) {
    return {
      targets: [...due],
      windowed: false,
      estimatedCostMs: totalEstimatedCostMs,
      totalEstimatedCostMs,
    };
  }

  // The last checked deployment is usually current. Dropping it before
  // rotation loses the resume marker and repeatedly selects the same prefix.
  const grouped = new Map<string, ContractDeployment[]>();
  for (const target of targets) {
    const signature = getDexDiscoveryProviders(target.chain, target.address).join("+") || "unsupported";
    const rows = grouped.get(signature) ?? [];
    rows.push(target);
    grouped.set(signature, rows);
  }
  const providerGroups = [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, rows]) => rows);
  const providerFairTargets: ContractDeployment[] = [];
  for (let depth = 0; providerGroups.some((rows) => depth < rows.length); depth++) {
    for (const rows of providerGroups) {
      const target = rows[depth];
      if (target) providerFairTargets.push(target);
    }
  }
  const rotated = rotateFromCursor(providerFairTargets, cursor, discoveryTargetCursorKey, {
    startAfterCursor: true,
  }).items;
  const window: ContractDeployment[] = [];
  let estimatedCostMs = 0;
  for (const target of rotated) {
    if (currentKeys?.has(discoveryTargetCursorKey(target))) continue;
    const costMs = estimateDeploymentCrawlCostMs(target.chain, target.address);
    if (window.length > 0 && estimatedCostMs + costMs > budgetMs) break;
    window.push(target);
    estimatedCostMs += costMs;
  }

  return { targets: window, windowed: true, estimatedCostMs, totalEstimatedCostMs };
}

/**
 * Resume marker for the next run: the last window deployment a provider actually
 * reached. Deployments a stage never got to stay ahead of the cursor so the next
 * run retries them instead of waiting a full rotation.
 */
export function advanceDiscoveryTargetCursor(
  window: readonly ContractDeployment[],
  checkedDeploymentKeys: ReadonlySet<string>,
): string | null {
  for (let index = window.length - 1; index >= 0; index--) {
    const target = window[index]!;
    const key = discoveryTargetCursorKey(target);
    if (checkedDeploymentKeys.has(key) || estimateDeploymentCrawlCostMs(target.chain, target.address) === 0) {
      return key;
    }
  }
  return null;
}

/**
 * Wall-clock gap between two crawl opportunities for one windowed coin.
 * Cadence eligibility is cohort-based, so a coin is handed a window once every
 * `T3_MODULO` discovery runs. A footprint large enough to need windowing is by
 * construction a many-chain coin, whose steady-state cohort is t3; the t1 and t2
 * cohorts sweep strictly faster than this, so it is the conservative cadence for
 * a statically derived sweep estimate.
 */
export const DISCOVERY_WINDOWED_CRAWL_INTERVAL_SEC =
  CRON_INTERVALS["sync-dex-discovery"] * DISCOVERY_TIERS.T3_MODULO;

/**
 * Number of resumable windows one full sweep of a footprint needs. Simulated
 * with the real selector and resume rule instead of a second cost model, so the
 * estimate cannot drift from the provider pricing table. A footprint that fits
 * the per-coin budget sweeps in a single window; an empty footprint needs none.
 */
export function estimateDiscoverySweepWindowCount(
  targets: readonly ContractDeployment[],
  budgetMs = DEX_DISCOVERY_PER_COIN_BUDGET_MS,
): number {
  // The crawl is handed the coin's deduped tracked contracts, so price the same
  // footprint rather than the raw registry concatenation.
  const footprint: ContractDeployment[] = [];
  const footprintKeys = new Set<string>();
  for (const target of targets) {
    const key = discoveryTargetCursorKey(target);
    if (footprintKeys.has(key)) continue;
    footprintKeys.add(key);
    footprint.push(target);
  }
  if (footprint.length === 0) return 0;

  const covered = new Set<string>();
  let cursor: string | null = null;
  let windows = 0;
  // Each window holds at least one target and the cursor advances past its last
  // target, so one rotation cannot need more windows than the footprint has
  // deployments; the bound is a guard, not the expected exit.
  while (covered.size < footprint.length && windows < footprint.length) {
    const selected = selectDiscoveryTargetWindow({ targets: footprint, cursor, budgetMs });
    windows += 1;
    for (const target of selected.targets) {
      covered.add(discoveryTargetCursorKey(target));
    }
    cursor = discoveryTargetCursorKey(selected.targets[selected.targets.length - 1]!);
  }
  return windows;
}

/**
 * Wall-clock time one full census sweep of a footprint takes at the coin's crawl
 * cadence. This is a floor: a run that reaches only part of its window resumes
 * mid-window, which lengthens the real sweep.
 */
function estimateDiscoverySweepPeriodSec(
  targets: readonly ContractDeployment[],
  budgetMs = DEX_DISCOVERY_PER_COIN_BUDGET_MS,
): number {
  return (
    estimateDiscoverySweepWindowCount(targets, budgetMs) * DISCOVERY_WINDOWED_CRAWL_INTERVAL_SEC
  );
}

const PERSISTED_PROVIDER_IDS = new Set<string>([
  ...DEX_DISCOVERY_PROVIDER_REGISTRY.map((provider) => provider.providerId),
  // Retired providers still identify valid historical observations.
  "icon-balanced",
  "kava-swap",
]);

/**
 * Freshness floor for every coin. A footprint completed in one crawl keeps the
 * global two-day bound. Footprints that require rotating windows raise this
 * through `resolveDexDeploymentCensusMaxAgeSec()` based on their own sweep.
 */
export const DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC =
  DISCOVERY_TIERS.DORMANT_INTERVAL_SEC * 2;

/**
 * Slack on top of one estimated sweep. The static window count is a floor: a run
 * that reaches only part of its window resumes mid-window, so a windowed tail can
 * legitimately land a fraction of a sweep late.
 */
const DEX_DEPLOYMENT_CENSUS_SWEEP_HEADROOM = 1.5;

/**
 * Allowed census-row age for one coin's footprint.
 *
 * A footprint the discovery crawl finishes in a single run keeps the global
 * two-dormant-window bound exactly. A footprint whose priced provider queries
 * exceed the per-coin budget is crawled in rotating windows, so a full census
 * sweep takes several runs and its window tail is older than two days by design.
 * Those coins are allowed their estimated sweep period plus headroom instead of
 * cycling through stale/missing outcomes forever. The bound is derived statically
 * from the registry footprint, the discovery pricing table, and the tier cadence,
 * so it needs no additional persistence.
 */
export function resolveDexDeploymentCensusMaxAgeSec(
  deployments: readonly ContractDeployment[],
): number {
  const sweepWindowCount = estimateDiscoverySweepWindowCount(deployments);
  if (sweepWindowCount <= 1) return DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC;
  const sweepPeriodSec = estimateDiscoverySweepPeriodSec(deployments);
  return Math.max(
    DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC,
    Math.ceil(sweepPeriodSec * DEX_DEPLOYMENT_CENSUS_SWEEP_HEADROOM),
  );
}

export interface DexDeploymentCensusRow {
  stablecoin_id: string;
  chain: string;
  contract_address: string;
  outcome: "observed_pools" | "verified_no_pools" | "provider_inaccessible";
  provider_set_json: string;
  reason: string;
  observed_pool_count: number;
  observed_at: number;
  /** Coin-level legacy fence; replay fixtures use it as the direct row fence. */
  discovery_last_crawl_at: number | null;
  /** Present on production reads after migration 0236. */
  deployment_last_attempt_at?: number | null;
  /** Equals the coin fence only when the new writer attributed that fence. */
  deployment_fence_attribution_at?: number | null;
}

export function parseProviderSet(raw: string): string[] | null {
  const parsed = tryParseJson(raw, "dex deployment census provider set");
  return Array.isArray(parsed) &&
    new Set(parsed).size === parsed.length &&
    parsed.every(
      (provider) =>
        typeof provider === "string" &&
        PERSISTED_PROVIDER_IDS.has(provider),
    )
    ? parsed
    : null;
}

/**
 * Resolve the attempt fence without opening a rollout gap. Production rows use
 * their deployment timestamp only while the attribution marker matches the
 * latest coin-level crawl. A missing/mismatched marker means a legacy Worker
 * may have advanced the coin fence, so every row conservatively inherits it.
 * Replay and unit fixtures that predate the additive fields already carry a
 * direct per-row fence in `discovery_last_crawl_at`.
 */
export function resolveDexDeploymentAttemptFence(
  row: Pick<
    DexDeploymentCensusRow,
    | "observed_at"
    | "discovery_last_crawl_at"
    | "deployment_last_attempt_at"
    | "deployment_fence_attribution_at"
  >,
): number | null {
  const hasProductionAttributionFields =
    row.deployment_last_attempt_at !== undefined ||
    row.deployment_fence_attribution_at !== undefined;
  if (!hasProductionAttributionFields) return row.discovery_last_crawl_at;
  if (
    row.deployment_fence_attribution_at == null ||
    row.deployment_fence_attribution_at !== row.discovery_last_crawl_at
  ) {
    return row.discovery_last_crawl_at;
  }
  return row.deployment_last_attempt_at ?? row.observed_at;
}
