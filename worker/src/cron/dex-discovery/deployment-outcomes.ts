import {
  DEX_DISCOVERY_EMPTY_CENSUS_GATES,
  DEX_DISCOVERY_PAGINATED_PROVIDERS,
  DEX_DISCOVERY_PROVIDER_EXHAUSTIVENESS,
  DEX_DISCOVERY_SCROLL_PUBLIC_CUTOFF_REASON,
  getActiveDexCoverageWaiver,
  getDexDiscoveryProviders,
  getGeckoTerminalDiscoveryTarget,
  encodeDexCensusAttemptResult,
  type DexCensusAttemptResult,
  type DexDeploymentOutcome,
} from "@shared/lib/dex-deployment-coverage";
import {
  canonicalExitRouteAssetKey,
  canonicalExitRouteChain,
  canonicalExitRouteScopedId,
} from "@shared/types/exit-route-identity";
import { isScrollPublicObservationUnavailable } from "@shared/lib/chains/public-observation-cutoff";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { isCgPoolRetirement } from "./coingecko-pool-value";
import { batchExecute } from "../../lib/db";
import { STAGED_POOL_FRESH_HOURS, type DexDeploymentProviderCheck, type StagedPool } from "./types";
import {
  resolveDexCensusAttempt,
  type DexCensusAttemptSignals,
} from "../../lib/dex-census-state-machine";

export interface DexDeploymentOutcomeWrite {
  stablecoinId: string;
  chain: string;
  address: string;
  outcome: DexDeploymentOutcome;
  providers: string[];
  certifyingProviders?: string[];
  /**
   * Certifying providers that returned rows for this deployment which Pharos's
   * own admission gates rejected: the census is empty of eligible pools, but
   * the provider did not return an empty census.
   */
  admissionRejectedProviders?: string[];
  reason: string;
  observedPoolCount: number;
  observedAt: number;
}

/** A deployment that was certified non-empty and is now certified empty. */
export interface DexDeploymentCensusFlip {
  stablecoinId: string;
  chain: string;
  address: string;
  /** Certifying providers that returned no rows: the only provider-empty attribution. */
  providers: string[];
  /** Certifying providers whose returned rows were all rejected by Pharos admission. */
  admissionRejectedProviders?: string[];
}

export interface DexDeploymentOutcomeWriteDiagnostics {
  censusFlips: DexDeploymentCensusFlip[];
  /** The prior-outcome read failed: flips are unknown, not absent (R2). */
  censusFlipReadFailed: boolean;
}

interface PriorDeploymentOutcomeRow {
  stablecoin_id: string;
  chain: string;
  contract_address: string;
  outcome: DexDeploymentOutcome;
}

const UPSERT_OUTCOME_SQL = `INSERT INTO dex_deployment_outcomes
  (stablecoin_id, chain, contract_address, outcome, provider_set_json, reason,
   observed_pool_count, observed_at, waiver_owner, waiver_reason, waiver_expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(stablecoin_id, chain, contract_address) DO UPDATE SET
  outcome = excluded.outcome,
  provider_set_json = excluded.provider_set_json,
  reason = excluded.reason,
  observed_pool_count = excluded.observed_pool_count,
  observed_at = excluded.observed_at,
  waiver_owner = excluded.waiver_owner,
  waiver_reason = excluded.waiver_reason,
  waiver_expires_at = excluded.waiver_expires_at`;

const DELETE_SUPERSEDED_OUTCOME_SQL = `DELETE FROM dex_deployment_outcomes
WHERE stablecoin_id = ? AND chain = ? AND contract_address = ?`;

function deploymentKey(chain: string, address: string): string {
  return canonicalExitRouteAssetKey(chain, address);
}

function legacyCensusColumns(
  attemptResult: DexCensusAttemptResult,
  legacyReason: string,
): Pick<DexDeploymentOutcomeWrite, "outcome" | "reason"> {
  return encodeDexCensusAttemptResult({ attemptResult, legacyReason });
}

function legacyCensusColumnsForSignals(
  signals: DexCensusAttemptSignals,
): Pick<DexDeploymentOutcomeWrite, "outcome" | "reason"> {
  const attempt = resolveDexCensusAttempt(signals);
  return legacyCensusColumns(attempt.attemptResult, attempt.legacyReason);
}

/**
 * Rows written before non-EVM identities were preserved case-sensitively are
 * keyed under a lowercased address, so the canonical upsert cannot reach them.
 * They freeze at their last pre-canonical outcome and stay in the census as a
 * second deployment for the same mint. Delete the superseded twin alongside the
 * canonical write instead of leaving every reader to filter it out.
 */
function supersededLowercaseAddress(canonicalAddress: string): string | null {
  const lowercased = canonicalAddress.toLowerCase();
  return lowercased === canonicalAddress ? null : lowercased;
}

type StagedDeploymentPool = Pick<StagedPool, "chain" | "source" | "baseToken" | "quoteToken" | "tvlUsd">;

function matchesDeployment(pool: StagedDeploymentPool, deployment: Pick<ContractDeployment, "chain" | "address">): boolean {
  if (isCgPoolRetirement(pool)) return false;
  if (canonicalExitRouteChain(pool.chain) !== canonicalExitRouteChain(deployment.chain)) return false;
  const canonicalAddress = (address: string): string =>
    pool.source === "gecko_terminal"
      ? (getGeckoTerminalDiscoveryTarget(deployment.chain, address)?.address ??
        canonicalExitRouteScopedId(deployment.chain, address))
      : canonicalExitRouteScopedId(deployment.chain, address);
  const address = canonicalAddress(deployment.address);
  return (
    canonicalAddress(pool.baseToken ?? "") === address ||
    canonicalAddress(pool.quoteToken ?? "") === address
  );
}

/**
 * A paginated provider certifies a scope only on its own run-scoped
 * completeness claim; for every other exhaustive provider the completed
 * response is the claim.
 */
function hasExhaustiveCensusAuthority(check: DexDeploymentProviderCheck): boolean {
  return DEX_DISCOVERY_PAGINATED_PROVIDERS[check.provider]
    ? check.paginationComplete === true
    : DEX_DISCOVERY_PROVIDER_EXHAUSTIVENESS[check.provider];
}

function scrollCutoffOutcome(stablecoinId: string, deployment: ContractDeployment, nowSec: number): DexDeploymentOutcomeWrite | null {
  if (!isScrollPublicObservationUnavailable(nowSec) || canonicalExitRouteChain(deployment.chain) !== "scroll") return null;
  return {
    stablecoinId,
    chain: deployment.chain,
    address: deployment.address,
    ...legacyCensusColumns("provider_non_exhaustive", DEX_DISCOVERY_SCROLL_PUBLIC_CUTOFF_REASON),
    providers: getDexDiscoveryProviders(deployment.chain, deployment.address),
    observedPoolCount: 0, // unavailable census, not a certified empty deployment
    observedAt: nowSec,
  };
}

export function classifyDexDeploymentOutcomes(params: {
  stablecoinId: string;
  deployments: ContractDeployment[];
  pools: StagedPool[];
  providerChecks: DexDeploymentProviderCheck[];
  nowSec: number;
}): DexDeploymentOutcomeWrite[] {
  const exhaustiveSuccessfulChecks = params.providerChecks
    .filter((check) => check.status === "success" && hasExhaustiveCensusAuthority(check) && (check.observedPoolCount ?? 0) === 0);
  const nonExhaustiveSuccessfulEmptyChecks = new Set(
    params.providerChecks
      .filter(
        (check) =>
          check.status === "success" &&
          !hasExhaustiveCensusAuthority(check) &&
          (check.observedPoolCount ?? 0) === 0,
      )
      .map((check) => deploymentKey(check.chain, check.address)),
  );
  const failedChecks = new Set(
    params.providerChecks
      .filter((check) => check.status === "failure" && check.retryable !== true)
      .map((check) => deploymentKey(check.chain, check.address)),
  );
  const degradedChecks = new Set(
    params.providerChecks
      .filter((check) => check.status === "degraded")
      .map((check) => deploymentKey(check.chain, check.address)),
  );
  const withheldChecks = new Set(
    params.providerChecks
      .filter((check) => check.withheldPools)
      .map((check) => deploymentKey(check.chain, check.address)),
  );
  // A missing gate check is an open breaker or an unreached stage, not an empty venue.
  const cleanGateChecks = new Set(
    params.providerChecks
      .filter((check) => check.status === "success" && DEX_DISCOVERY_EMPTY_CENSUS_GATES.has(check.provider))
      .map((check) => `${check.provider}|${deploymentKey(check.chain, check.address)}`),
  );

  return params.deployments.map((deployment) => {
    const retired = scrollCutoffOutcome(params.stablecoinId, deployment, params.nowSec);
    if (retired) return retired;
    const providers = getDexDiscoveryProviders(deployment.chain, deployment.address);
    const key = deploymentKey(deployment.chain, deployment.address);
    const certifyingProviders = [...new Set(exhaustiveSuccessfulChecks
      .filter((check) => providers.includes(check.provider) && deploymentKey(check.chain, check.address) === key)
      .map((check) => check.provider))];
    const exhaustiveSucceeded = certifyingProviders.length > 0;
    const admissionRejectedProviders = certifyingProviders.filter((provider) => exhaustiveSuccessfulChecks.some((check) =>
      check.provider === provider && deploymentKey(check.chain, check.address) === key &&
      (check.providerReturnedRows ?? 0) > 0));
    const gateOpen = !withheldChecks.has(key) && providers.every((provider) =>
      !DEX_DISCOVERY_EMPTY_CENSUS_GATES.has(provider) || cleanGateChecks.has(`${provider}|${key}`));
    const stagedPoolCount = params.pools.filter((pool) => matchesDeployment(pool, deployment)).length;
    const providerObservedPoolCount = params.providerChecks
      .filter((check) => check.status !== "failure" && deploymentKey(check.chain, check.address) === key)
      .reduce((max, check) => Math.max(max, check.observedPoolCount ?? 0), 0);
    const observedPoolCount = Math.max(stagedPoolCount, providerObservedPoolCount);
    const attempt = resolveDexCensusAttempt({
      observedPoolCount,
      providerCount: providers.length,
      exhaustiveSucceeded: exhaustiveSucceeded && gateOpen,
      // A completed census short of a gating venue, or beside a withheld pool, is non-exhaustive, not empty.
      nonExhaustiveSucceededEmpty: nonExhaustiveSuccessfulEmptyChecks.has(key) || exhaustiveSucceeded,
      providerDegraded: degradedChecks.has(key),
      providerFailed: failedChecks.has(key),
    });
    return {
      stablecoinId: params.stablecoinId,
      chain: deployment.chain,
      address: deployment.address,
      ...legacyCensusColumns(attempt.attemptResult, attempt.legacyReason),
      providers,
      ...(attempt.attemptResult === "verified_no_pools" ? { certifyingProviders } : {}),
      ...(attempt.attemptResult === "verified_no_pools" && admissionRejectedProviders.length > 0
        ? { admissionRejectedProviders }
        : {}),
      observedPoolCount,
      observedAt: params.nowSec,
    };
  });
}

export function buildStaticInaccessibleDeploymentOutcomes(nowSec: number): DexDeploymentOutcomeWrite[] {
  return WORKER_ACTIVE_STABLECOINS.flatMap((meta) =>
    [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])]
      .filter((deployment) => scrollCutoffOutcome(meta.id, deployment, nowSec) != null || getDexDiscoveryProviders(deployment.chain, deployment.address).length === 0)
      .map((deployment) => scrollCutoffOutcome(meta.id, deployment, nowSec) ?? ({
        stablecoinId: meta.id,
        chain: deployment.chain,
        address: deployment.address,
        ...legacyCensusColumnsForSignals({
          observedPoolCount: 0,
          providerCount: 0,
          exhaustiveSucceeded: false,
          nonExhaustiveSucceededEmpty: false,
          providerDegraded: false,
          providerFailed: false,
        }),
        providers: [],
        observedPoolCount: 0,
        observedAt: nowSec,
      })),
  );
}

export function buildFailedCrawlDeploymentOutcomes(params: {
  stablecoinId: string;
  deployments: readonly ContractDeployment[];
  nowSec: number;
}): DexDeploymentOutcomeWrite[] {
  return params.deployments.map((deployment) => {
    const retired = scrollCutoffOutcome(params.stablecoinId, deployment, params.nowSec);
    if (retired) return retired;
    const providers = getDexDiscoveryProviders(deployment.chain, deployment.address);
    const attempt = resolveDexCensusAttempt({
      observedPoolCount: 0,
      providerCount: providers.length,
      exhaustiveSucceeded: false,
      nonExhaustiveSucceededEmpty: false,
      providerDegraded: false,
      providerFailed: false,
      boundedReason: "crawl-failed",
    });
    return {
      stablecoinId: params.stablecoinId,
      chain: deployment.chain,
      address: deployment.address,
      ...legacyCensusColumns(attempt.attemptResult, attempt.legacyReason),
      providers,
      observedPoolCount: 0,
      observedAt: params.nowSec,
    };
  });
}

/** Keep the original observation clock on a fresh staged pool that contradicts an empty crawl. */
export async function withholdContradictedEmptyCensuses(
  db: D1Database,
  outcomes: readonly DexDeploymentOutcomeWrite[],
  nowSec: number,
): Promise<readonly DexDeploymentOutcomeWrite[]> {
  const empty = outcomes.filter((outcome) => outcome.outcome === "verified_no_pools");
  if (empty.length === 0) return outcomes;
  const ids = [...new Set(empty.map((outcome) => outcome.stablecoinId))];
  const staged = await db.prepare(
    `SELECT stablecoin_id AS stablecoinId, chain, source, tvl_usd AS tvlUsd, base_token AS baseToken, quote_token AS quoteToken
       FROM dex_pool_registry WHERE stablecoin_id IN (SELECT value FROM json_each(?))
        AND refreshed_at BETWEEN ? AND ? AND (tvl_usd IS NULL OR tvl_usd > 0) AND source <> 'cg_tickers'`,
  ).bind(JSON.stringify(ids), nowSec - STAGED_POOL_FRESH_HOURS * 3600, nowSec)
    .all<StagedDeploymentPool & { stablecoinId: string }>();
  return outcomes.filter((outcome) => outcome.outcome !== "verified_no_pools" ||
    !staged.results.some((pool) => pool.stablecoinId === outcome.stablecoinId && matchesDeployment(pool, outcome)));
}

/** A failed prior-outcome read leaves flip counts unknown without blocking certified outcomes. */
async function collectDeploymentCensusFlips(
  db: D1Database,
  outcomes: readonly DexDeploymentOutcomeWrite[],
  diagnostics: DexDeploymentOutcomeWriteDiagnostics,
): Promise<void> {
  if (!outcomes.some((outcome) => outcome.outcome === "verified_no_pools")) return;
  const stablecoinIds = [...new Set(outcomes.map((outcome) => outcome.stablecoinId))];
  try {
    const rows = await db
      .prepare(
        `SELECT stablecoin_id, chain, contract_address, outcome
           FROM dex_deployment_outcomes
          WHERE stablecoin_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(stablecoinIds))
      .all<PriorDeploymentOutcomeRow>();
    const priorOutcomeByKey = new Map(
      (rows.results ?? []).map((row) => [
        `${row.stablecoin_id}|${row.chain}|${row.contract_address}`,
        row.outcome,
      ]),
    );
    for (const outcome of outcomes) {
      if (outcome.outcome !== "verified_no_pools") continue;
      const address = canonicalExitRouteScopedId(outcome.chain, outcome.address);
      if (priorOutcomeByKey.get(`${outcome.stablecoinId}|${outcome.chain}|${address}`) !== "observed_pools") continue;
      // Attribute the flip only to providers that returned nothing; Pharos
      // rejecting every returned pool is not a provider census collapse.
      const admissionRejected = outcome.admissionRejectedProviders ?? [];
      diagnostics.censusFlips.push({
        stablecoinId: outcome.stablecoinId,
        chain: outcome.chain,
        address,
        providers: (outcome.certifyingProviders ?? []).filter((provider) => !admissionRejected.includes(provider)),
        ...(admissionRejected.length > 0 ? { admissionRejectedProviders: admissionRejected } : {}),
      });
    }
  } catch {
    diagnostics.censusFlipReadFailed = true;
  }
}

export async function upsertDexDeploymentOutcomes(
  db: D1Database,
  outcomes: readonly DexDeploymentOutcomeWrite[],
  signal?: AbortSignal,
  diagnostics?: DexDeploymentOutcomeWriteDiagnostics,
): Promise<number> {
  if (outcomes.length === 0) return 0;
  if (diagnostics) await collectDeploymentCensusFlips(db, outcomes, diagnostics);
  const statements = outcomes.flatMap((outcome) => {
    const waiver = getActiveDexCoverageWaiver(outcome.stablecoinId, outcome.chain, outcome.observedAt);
    const address = canonicalExitRouteScopedId(outcome.chain, outcome.address);
    const superseded = supersededLowercaseAddress(address);
    const cleanupStmt = superseded
      ? db.prepare(DELETE_SUPERSEDED_OUTCOME_SQL).bind(outcome.stablecoinId, outcome.chain, superseded)
      : null;
    const upsertStmt = db
      .prepare(UPSERT_OUTCOME_SQL)
      .bind(
        outcome.stablecoinId,
        outcome.chain,
        address,
        outcome.outcome,
        JSON.stringify(outcome.providers),
        outcome.reason,
        outcome.observedPoolCount,
        outcome.observedAt,
        waiver?.owner ?? null,
        waiver?.reason ?? null,
        waiver?.expiresAt ?? null,
      );
    return cleanupStmt ? [cleanupStmt, upsertStmt] : [upsertStmt];
  });
  return batchExecute(db, statements, { chunkSize: 50, signal });
}
