import { SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC } from "@shared/lib/chains/public-observation-cutoff";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEX_DISCOVERY_BOUNDED_CRAWL_REASON,
  DEX_DISCOVERY_NON_EXHAUSTIVE_CENSUS_REASON,
  DEX_DISCOVERY_PROVIDER_OUTAGE_REASON,
  DEX_DISCOVERY_SCROLL_PUBLIC_CUTOFF_REASON,
  DEX_DISCOVERY_UNSUPPORTED_SCOPE_REASON,
} from "@shared/lib/dex-deployment-coverage";
import {
  buildFailedCrawlDeploymentOutcomes,
  buildStaticInaccessibleDeploymentOutcomes,
  classifyDexDeploymentOutcomes,
  upsertDexDeploymentOutcomes,
  withholdContradictedEmptyCensuses,
} from "../deployment-outcomes";
import { upsertStagedPools } from "../persistence";
import {
  classifyStoredDexCensusState,
  isCurrentDexCensusStateComplete,
  resolveDexCensusAttempt,
  type DexCensusAttemptSignals,
  type DexStoredCensusRowInput,
} from "../../../lib/dex-census-state-machine";
import { classifyDexPlaceholderCoverage } from "../../dex-liquidity/deployment-census-coverage";
import type { StagedPool } from "../types";
import { stagedPool } from "./discovery.test-support";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { makeMeasuredProfile } from "@shared/test-utils/measured-execution.test-support";
const fixtures = setupSqliteFixtures(afterEach);


const DEPLOYMENT = {
  chain: "ethereum",
  address: "0x0000000000000000000000000000000000000001",
  decimals: 6,
};
const STELLAR_SOROBAN_DEPLOYMENT = {
  chain: "stellar",
  address: "CDE57N6XTUPBKYYDGQMXX7E7SLNOLFY3JEQB4MULSMR2AKTSAENGX2HC",
  decimals: 5,
};

function poolFor(address: string): StagedPool {
  return stagedPool({ baseToken: address });
}


function outcomeWrite(overrides: { chain: string; address: string }) {
  return {
    stablecoinId: "test",
    outcome: "observed_pools" as const,
    providers: ["coingecko"],
    reason: "test",
    observedPoolCount: 1,
    observedAt: 100,
    ...overrides,
  };
}

function classifyDeployments(overrides: Partial<Parameters<typeof classifyDexDeploymentOutcomes>[0]> = {}) {
  return classifyDexDeploymentOutcomes({
    stablecoinId: "test", deployments: [DEPLOYMENT], pools: [], providerChecks: [], nowSec: 100, ...overrides,
  });
}

describe("DEX deployment outcomes", () => {
  it("marks Scroll's census inaccessible at cutoff even if an HTTP-success check remains", () => {
    const deployment = { ...DEPLOYMENT, chain: "scroll" };
    const config = { deployments: [deployment], providerChecks: [{ ...deployment, provider: "coingecko" as const, status: "success" as const, paginationComplete: true }] };
    const [before] = classifyDeployments({ ...config, nowSec: SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC - 1 });
    const [after] = classifyDeployments({ ...config, nowSec: SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC });
    expect(before?.outcome).toBe("verified_no_pools");
    expect(after).toMatchObject({ outcome: "provider_inaccessible", reason: DEX_DISCOVERY_SCROLL_PUBLIC_CUTOFF_REASON, providers: before?.providers });
    const policyState = classifyStoredDexCensusState({
      outcome: after!.outcome, reason: after!.reason, observedPoolCount: after!.observedPoolCount,
      observedAt: after!.observedAt, discoveryLastCrawlAt: null, providerCount: after!.providers.length,
      nowSec: SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC, maxAgeSec: 172_800, providerSetSuperseded: false,
    });
    expect(policyState).toMatchObject({ attemptResult: "provider_non_exhaustive", evidenceState: "current", disposition: "provider-outage" });
    expect(isCurrentDexCensusStateComplete(policyState)).toBe(false);
    const published = classifyDexPlaceholderCoverage({
      deployments: [deployment],
      outcomeRows: [{ stablecoin_id: after!.stablecoinId, chain: after!.chain, contract_address: after!.address,
        outcome: after!.outcome, provider_set_json: JSON.stringify(after!.providers), reason: after!.reason,
        observed_pool_count: after!.observedPoolCount, observed_at: after!.observedAt, discovery_last_crawl_at: null }],
      nowSec: SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC,
    });
    expect(published.state).toBe("discovery-deferral");
    expect(published.coverage.unsupportedReasons.deploymentCensusProviderOutage).toBeUndefined();
    expect(buildStaticInaccessibleDeploymentOutcomes(SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC)).toContainEqual(expect.objectContaining({ chain: "scroll", outcome: "provider_inaccessible", reason: DEX_DISCOVERY_SCROLL_PUBLIC_CUTOFF_REASON }));
  });

  it.each([0, 1])("retains positive degraded native counts without certifying empty: %s", (count) => {
    const deployment = { chain: "noble", address: "uusdn", decimals: 6 };
    const [outcome] = classifyDeployments({
      stablecoinId: "usdn-noble", deployments: [deployment],
      providerChecks: [{ ...deployment, provider: "noble-swap", status: "degraded", observedPoolCount: count }],
    });
    expect(outcome?.observedPoolCount).toBe(count);
    expect(outcome?.outcome).toBe(count > 0 ? "observed_pools" : "provider_inaccessible");
  });


  it("keeps a degraded scope-limited census out of the provider-outage bucket", () => {
    const deployment = { chain: "tezos", address: "KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW", decimals: 12 };
    const [outcome] = classifyDeployments({
      stablecoinId: "uusd-youves", deployments: [deployment],
      providerChecks: [{ ...deployment, provider: "tezos", status: "degraded", observedPoolCount: 0 }],
    });

    // The provider answered both pages; a scope limit is not a schema-degraded
    // provider outage (R6 provenance).
    expect(outcome).toMatchObject({
      outcome: "provider_inaccessible",
      reason: DEX_DISCOVERY_NON_EXHAUSTIVE_CENSUS_REASON,
      observedPoolCount: 0,
    });
    expect(outcome!.reason).not.toMatch(/schema-degraded/);

    const stored = classifyStoredDexCensusState({
      outcome: outcome!.outcome,
      reason: outcome!.reason,
      observedPoolCount: outcome!.observedPoolCount,
      observedAt: outcome!.observedAt,
      discoveryLastCrawlAt: outcome!.observedAt,
      providerCount: outcome!.providers.length,
      nowSec: 100,
      maxAgeSec: 172_800,
      providerSetSuperseded: false,
    });
    expect(stored.attemptResult).toBe("provider_non_exhaustive");

    const published = classifyDexPlaceholderCoverage({
      deployments: [deployment],
      outcomeRows: [{
        stablecoin_id: outcome!.stablecoinId,
        chain: outcome!.chain,
        contract_address: outcome!.address,
        outcome: outcome!.outcome,
        provider_set_json: JSON.stringify(outcome!.providers),
        reason: outcome!.reason,
        observed_pool_count: outcome!.observedPoolCount,
        observed_at: outcome!.observedAt,
        discovery_last_crawl_at: outcome!.observedAt,
      }],
      nowSec: 100,
    });
    expect(published.state).toBe("discovery-deferral");
    expect(published.coverage.unsupportedReasons.deploymentCensusProviderOutage).toBeUndefined();
    expect(published.coverage.unsupportedReasons.deploymentCensusNonExhaustiveProvider).toBe(1);
  });

  it("cannot certify deployment-wide absence from Curve-only empty evidence", () => {
    const providerChecks = [
      { ...DEPLOYMENT, provider: "coingecko" as const, status: "failure" as const },
      { ...DEPLOYMENT, provider: "geckoterminal" as const, status: "failure" as const },
      { ...DEPLOYMENT, provider: "dexscreener" as const, status: "failure" as const },
      { ...DEPLOYMENT, provider: "curve" as const, status: "success" as const, observedPoolCount: 0 },
    ];
    for (const [count, outcome] of [[0, "provider_inaccessible"], [2, "observed_pools"]] as const) {
      const result = classifyDeployments({ providerChecks: providerChecks.map((check) => check.provider === "curve"
          ? { ...check, observedPoolCount: count } : check) })[0];
      expect(result).toMatchObject({ outcome, observedPoolCount: count });
    }
  });

  it("separates observed, verified empty, and inaccessible outcomes", () => {
    const observed = classifyDeployments({ pools: [poolFor(DEPLOYMENT.address)] });
    expect(observed[0]).toMatchObject({ outcome: "observed_pools", observedPoolCount: 1 });

    const empty = classifyDeployments({ providerChecks: [
        { ...DEPLOYMENT, provider: "coingecko", status: "success", paginationComplete: true },
      ] });
    expect(empty[0]).toMatchObject({
      outcome: "verified_no_pools",
      providers: ["coingecko", "geckoterminal", "dexscreener", "curve"],
      reason: "A provider completed the direct-token query with no eligible pool",
      observedPoolCount: 0,
    });

    const cappedEmpty = classifyDeployments({ providerChecks: [
        { ...DEPLOYMENT, provider: "coingecko", status: "success", paginationComplete: false },
      ] });
    expect(cappedEmpty[0]).toMatchObject({
      outcome: "provider_inaccessible",
      reason: "Provider census is not exhaustive for this chain",
      observedPoolCount: 0,
    });

    const neverRan = classifyDeployments();
    expect(neverRan[0]).toMatchObject({
      outcome: "provider_inaccessible",
      providers: ["coingecko", "geckoterminal", "dexscreener", "curve"],
      reason: "No provider completed a query for this deployment in the bounded crawl",
      observedPoolCount: 0,
    });
  });

  it("classifies Soroban identities as unsupported method rather than Horizon outage", () => {
    expect(
      classifyDeployments({ deployments: [STELLAR_SOROBAN_DEPLOYMENT] }),
    ).toEqual([
      expect.objectContaining({
        outcome: "provider_inaccessible",
        providers: [],
        reason: "No registered token-pool provider supports this chain",
      }),
    ]);
  });

  it.each([undefined, "degraded", "success"] as const)("certifies a Cardano asset empty only beside a clean SundaeSwap answer: %s", (status) => {
    const deployment = { chain: "cardano", address: "ab".repeat(30), decimals: 6 };
    const [outcome] = classifyDeployments({ deployments: [deployment], providerChecks: [{ ...deployment, provider: "coingecko", status: "success", paginationComplete: true },
        ...(status ? [{ ...deployment, provider: "sundaeswap" as const, status }] : [])] });
    expect(outcome?.reason).toBe(status === "success"
      ? "A provider completed the direct-token query with no eligible pool" : DEX_DISCOVERY_NON_EXHAUSTIVE_CENSUS_REASON);
  });

  it.each([0, 1])("keeps CHFSAFO Aquarius evidence supplemental after provider registration: %s pool", (count) => {
    const deployment = {
      chain: "stellar", address: "CAJD2IBSP7VO2VYJQUYJSOGPJINTUYV7MQITINXVPTIH3CCLCUENNMW4", decimals: 5,
    };
    const [outcome] = classifyDeployments({ stablecoinId: "chfsafo-spiko", deployments: [deployment], providerChecks: [{
        ...deployment, provider: "aquarius", status: "success", observedPoolCount: count,
        paginationComplete: true,
      }] });
    expect(outcome).toMatchObject({
      providers: ["aquarius"], observedPoolCount: count,
      outcome: count > 0 ? "observed_pools" : "provider_inaccessible",
      reason: count > 0 ? "At least one eligible direct-token pool was observed"
        : "Provider census is not exhaustive for this chain",
    });
  });

  it("still certifies a completed-empty exhaustive Tezos census", () => {
    const deployment = {
      chain: "tezos",
      address: "KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW",
      decimals: 12,
    };
    expect(
      classifyDeployments({ deployments: [deployment], providerChecks: [{ ...deployment, provider: "tezos", status: "success", observedPoolCount: 0 }] }),
    ).toEqual([
      expect.objectContaining({
        outcome: "verified_no_pools",
        providers: ["tezos"],
        reason: "A provider completed the direct-token query with no eligible pool",
      }),
    ]);
  });

  it("does not persist retryable provider misses as a hard outage", () => {
    const retryable = classifyDeployments({ providerChecks: [
        { ...DEPLOYMENT, provider: "geckoterminal", status: "failure", retryable: true },
        { ...DEPLOYMENT, provider: "dexscreener", status: "failure", retryable: true },
      ] });
    expect(retryable[0]).toMatchObject({
      outcome: "provider_inaccessible",
      reason: "No provider completed a query for this deployment in the bounded crawl",
    });

    const hardFailure = classifyDeployments({ providerChecks: [{ ...DEPLOYMENT, provider: "geckoterminal", status: "failure" }] });
    expect(hardFailure[0]).toMatchObject({
      outcome: "provider_inaccessible",
      reason: "All attempted token-pool provider queries failed",
    });
  });

  it("materializes every audited unsupported deployment", () => {
    const outcomes = buildStaticInaccessibleDeploymentOutcomes(100);
    expect(outcomes).toContainEqual(
      expect.objectContaining({
        stablecoinId: "usdc-circle",
        chain: "polkadot",
        address: "1337",
        providers: [],
      }),
    );
    expect(outcomes).toContainEqual(
      expect.objectContaining({
        stablecoinId: "cngn-compliant-naira",
        chain: "assetchain",
        address: "0x7923c0f6fa3d1ba6eafcaedaad93e737fd22fc4f",
        providers: [],
      }),
    );
    expect(outcomes).toContainEqual(
      expect.objectContaining({
        stablecoinId: "brz-transfero",
        chain: "chiliz",
        address: "0xE9185Ee218cae427aF7B9764A011bb89FeA761B4",
        providers: [],
      }),
    );
    // Noble and Osmosis now resolve a registered provider, so the static
    // unsupported sweep must no longer claim them.
    expect(outcomes.some((row) => row.chain === "noble" || row.chain === "osmosis")).toBe(false);
  });

  it("materializes an inaccessible outcome when a bounded crawl fails", () => {
    expect(
      buildFailedCrawlDeploymentOutcomes({
        stablecoinId: "test",
        deployments: [DEPLOYMENT],
        nowSec: 100,
      }),
    ).toEqual([
      {
        stablecoinId: "test",
        chain: DEPLOYMENT.chain,
        address: DEPLOYMENT.address,
        outcome: "provider_inaccessible",
        providers: ["coingecko", "geckoterminal", "dexscreener", "curve"],
        reason: "Bounded discovery crawl failed before a complete deployment census",
        observedPoolCount: 0,
        observedAt: 100,
      },
    ]);
  });

  it("matches non-EVM deployments case-sensitively while retaining EVM normalization", () => {
    const solanaDeployment = { chain: "solana", address: "MintCase", decimals: 6 };
    const caseDistinct = classifyDeployments({ deployments: [solanaDeployment], pools: [{ ...poolFor("mintCase"), chain: "solana", poolId: "solana:PoolCase" }], providerChecks: [
        { ...solanaDeployment, provider: "coingecko", status: "success", paginationComplete: true },
      ] });
    expect(caseDistinct[0]).toMatchObject({ outcome: "verified_no_pools", observedPoolCount: 0 });

    const exact = classifyDeployments({ deployments: [solanaDeployment], pools: [{ ...poolFor("MintCase"), chain: "solana", poolId: "solana:PoolCase" }] });
    expect(exact[0]).toMatchObject({ outcome: "observed_pools", observedPoolCount: 1 });

    const evm = classifyDeployments({ deployments: [{ ...DEPLOYMENT, address: "0xAbC" }], pools: [poolFor("0xabc")] });
    expect(evm[0]).toMatchObject({ outcome: "observed_pools", observedPoolCount: 1 });
  });

  it("leaves previously admitted exact routes unchanged when completed census rows are persisted", async () => {
    const { sqlite, db } = fixtures.open();
    const observedAt = 1_752_560_000;
    const profile = makeMeasuredProfile(observedAt - 60);
    const admitted = buildP4DexExitRouteObservations({
      stablecoinId: "usdc-circle", observedAt,
      retainedPools: [{
        poolId: profile.poolId, project: profile.protocol, chain: profile.chain,
        tvlUsd: profile.retainedTvlUsdAtQuote, symbol: "USDC-USDT", poolType: "uniswap-v3", source: "dl",
        extra: { measuredExecution: profile, measuredExecutionPhysicalPoolId: profile.poolId },
      }],
    });
    expect(admitted.observations).toHaveLength(1);
    expect(admitted.observations[0]?.scoreEligible).toBe(true);
    const scoreDetails = JSON.stringify({
      exitRouteObservations: admitted.observations, exitRouteObservationCoverage: admitted.coverage,
    });
    sqlite.prepare(`INSERT INTO dex_liquidity
      (stablecoin_id, symbol, updated_at, score_components_json)
      VALUES (?, ?, ?, ?)`).run("usdc-circle", "USDC", observedAt, scoreDetails);

    await upsertDexDeploymentOutcomes(db, [{
      ...outcomeWrite(DEPLOYMENT), stablecoinId: "usdc-circle",
      outcome: "provider_inaccessible", observedPoolCount: 0,
      reason: "Provider census is not exhaustive for this chain", observedAt,
    }]);
    await upsertDexDeploymentOutcomes(db, [{
      ...outcomeWrite(DEPLOYMENT), stablecoinId: "usdc-circle", observedAt: observedAt + 1,
    }]);

    expect(sqlite.prepare(`SELECT updated_at, score_components_json FROM dex_liquidity
      WHERE stablecoin_id = 'usdc-circle'`).get()).toEqual({
      updated_at: observedAt, score_components_json: scoreDetails,
    });
  });

  it("persists canonical identities while removing only the same-coin lowercase legacy twin", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec(`INSERT INTO dex_deployment_outcomes
      (stablecoin_id, chain, contract_address, outcome, reason, observed_at)
      VALUES ('test', 'solana', 'mintcase', 'verified_no_pools', 'legacy', 50),
        ('other', 'solana', 'mintcase', 'verified_no_pools', 'foreign', 50),
        ('test', 'solana', 'MintCase', 'verified_no_pools', 'canonical', 60)`);
    await upsertDexDeploymentOutcomes(db, [
      outcomeWrite({ chain: "solana", address: "MintCase" }),
      outcomeWrite({ chain: "ethereum", address: "0xAbC" }),
      outcomeWrite({ chain: "solana", address: "alreadylowercase" }),
    ]);
    expect(sqlite.prepare("SELECT stablecoin_id, chain, contract_address, observed_at FROM dex_deployment_outcomes ORDER BY stablecoin_id, chain, contract_address").all()).toEqual([
      { stablecoin_id: "other", chain: "solana", contract_address: "mintcase", observed_at: 50 },
      { stablecoin_id: "test", chain: "ethereum", contract_address: "0xabc", observed_at: 100 },
      { stablecoin_id: "test", chain: "solana", contract_address: "MintCase", observed_at: 100 },
      { stablecoin_id: "test", chain: "solana", contract_address: "alreadylowercase", observed_at: 100 },
    ]);
  });

  it.each([[false, null], [true, null], [true, 10_000], [true, 0], [true, 123]])(
    "attributes clean flips and preserves fresh staged contradictions (fresh=%s, TVL=%s)", async (fresh, tvlUsd) => {
    const { sqlite, db } = fixtures.open();
    const flippedAddress = "0x0000000000000000000000000000000000000002";
    const alreadyEmptyAddress = "0x0000000000000000000000000000000000000003";
    sqlite.exec(`INSERT INTO dex_deployment_outcomes
      (stablecoin_id, chain, contract_address, outcome, reason, observed_at)
      VALUES ('test', 'ethereum', '${flippedAddress}', 'observed_pools', 'prior', 50),
             ('test', 'ethereum', '${alreadyEmptyAddress}', 'verified_no_pools', 'prior-empty', 50)`);
    const diagnostics = { censusFlips: [], censusFlipReadFailed: false };

    const nowSec = 100_000;
    const deployments = [flippedAddress, alreadyEmptyAddress].map((address) => ({ ...DEPLOYMENT, address }));
    const candidates = classifyDeployments({ deployments, nowSec, providerChecks: deployments.flatMap((deployment) => [
        { ...deployment, provider: "coingecko", status: "success", paginationComplete: true, observedPoolCount: 0 },
        { ...deployment, provider: "curve", status: "success", observedPoolCount: 0 },
        { ...deployment, provider: "dexscreener", status: "failure", retryable: true },
      ]) });
    await upsertStagedPools(db, [stagedPool({
      baseToken: flippedAddress, source: tvlUsd === 123 ? "cg_onchain" : "gecko_terminal", tvlUsd, refreshedAt: fresh ? nowSec - 60 : 1,
    })]);
    const outcomes = await withholdContradictedEmptyCensuses(db, candidates, nowSec);
    await upsertDexDeploymentOutcomes(db, outcomes, undefined, diagnostics);

    const contradicted = fresh && tvlUsd !== 0 && tvlUsd !== 123;
    expect(sqlite.prepare("SELECT outcome, observed_at FROM dex_deployment_outcomes WHERE contract_address = ?").get(flippedAddress))
      .toEqual(contradicted ? { outcome: "observed_pools", observed_at: 50 }
        : { outcome: "verified_no_pools", observed_at: nowSec });
    expect(diagnostics.censusFlipReadFailed).toBe(false);
    expect(diagnostics.censusFlips).toEqual(contradicted ? [] : [{
      stablecoinId: "test",
      chain: "ethereum",
      address: flippedAddress,
      providers: ["coingecko"],
    }]);
  });

  it("keeps publishing when the prior-outcome read fails, reporting unknown flips", async () => {
    const db = mockD1([
      { match: "FROM dex_deployment_outcomes", rows: [], throwError: new Error("d1 down") },
      { match: "INSERT INTO dex_deployment_outcomes", rows: [], runMeta: { changes: 1 } },
    ]);
    const diagnostics = { censusFlips: [], censusFlipReadFailed: false };
    await expect(upsertDexDeploymentOutcomes(db, [
      {
        ...outcomeWrite({ chain: "ethereum", address: DEPLOYMENT.address }),
        outcome: "verified_no_pools",
        observedPoolCount: 0,
      },
    ], undefined, diagnostics)).resolves.toBe(1);
    expect(diagnostics.censusFlips).toEqual([]);
    expect(diagnostics.censusFlipReadFailed).toBe(true);
  });
});

const NOW_SEC = 1_800_000_000;

function signals(overrides: Partial<DexCensusAttemptSignals> = {}): DexCensusAttemptSignals {
  return {
    observedPoolCount: 0,
    providerCount: 1,
    exhaustiveSucceeded: false,
    nonExhaustiveSucceededEmpty: false,
    providerDegraded: false,
    providerFailed: false,
    ...overrides,
  };
}

function storedRow(overrides: Partial<DexStoredCensusRowInput> = {}): DexStoredCensusRowInput {
  return {
    outcome: "verified_no_pools",
    reason: "A provider completed the direct-token query with no eligible pool",
    observedPoolCount: 0,
    observedAt: NOW_SEC - 60,
    discoveryLastCrawlAt: NOW_SEC - 120,
    providerCount: 1,
    nowSec: NOW_SEC,
    maxAgeSec: 86_400,
    providerSetSuperseded: false,
    ...overrides,
  };
}

describe("DEX census attempt state machine", () => {
  it("never certifies an empty attempt without a provider", () => {
    expect(resolveDexCensusAttempt(signals({ providerCount: 0, exhaustiveSucceeded: true }))).toEqual({
      attemptResult: "unsupported_scope",
      legacyReason: DEX_DISCOVERY_UNSUPPORTED_SCOPE_REASON,
    });
  });

  it("keeps an uncompleted or retryable crawl bounded", () => {
    expect(resolveDexCensusAttempt(signals())).toEqual({
      attemptResult: "bounded_pending",
      legacyReason: DEX_DISCOVERY_BOUNDED_CRAWL_REASON,
    });
    expect(resolveDexCensusAttempt(signals({
      providerFailed: true,
      retryableProviderFailure: true,
    }))).toMatchObject({ attemptResult: "bounded_pending" });
  });

  it("distinguishes hard outage and non-exhaustive empty responses", () => {
    expect(resolveDexCensusAttempt(signals({ providerFailed: true }))).toEqual({
      attemptResult: "provider_outage",
      legacyReason: DEX_DISCOVERY_PROVIDER_OUTAGE_REASON,
    });
    expect(resolveDexCensusAttempt(signals({ nonExhaustiveSucceededEmpty: true }))).toEqual({
      attemptResult: "provider_non_exhaustive",
      legacyReason: DEX_DISCOVERY_NON_EXHAUSTIVE_CENSUS_REASON,
    });
    expect(resolveDexCensusAttempt(signals({ providerDegraded: true }))).toEqual({
      attemptResult: "provider_non_exhaustive",
      legacyReason: DEX_DISCOVERY_NON_EXHAUSTIVE_CENSUS_REASON,
    });
  });

  it("lets an observed pool win over every empty or failure signal", () => {
    expect(resolveDexCensusAttempt(signals({
      observedPoolCount: 1,
      exhaustiveSucceeded: true,
      providerFailed: true,
    }))).toMatchObject({ attemptResult: "observed_pools" });
  });

  it("fails closed to bounded work for malformed attempt counts", () => {
    expect(resolveDexCensusAttempt(signals({ observedPoolCount: Number.NaN }))).toEqual({
      attemptResult: "bounded_pending",
      legacyReason: DEX_DISCOVERY_BOUNDED_CRAWL_REASON,
    });
  });

  it("prefers completed exhaustive and non-exhaustive responses over competing failures", () => {
    expect(resolveDexCensusAttempt(signals({
      exhaustiveSucceeded: true, nonExhaustiveSucceededEmpty: true,
      providerDegraded: true, providerFailed: true,
    })).attemptResult).toBe("verified_no_pools");
    expect(resolveDexCensusAttempt(signals({
      nonExhaustiveSucceededEmpty: true, providerDegraded: true, providerFailed: true,
    })).attemptResult).toBe("provider_non_exhaustive");
  });
});

describe("DEX census evidence state machine", () => {
  it("keeps stale empty evidence non-complete", () => {
    const state = classifyStoredDexCensusState(storedRow({
      observedAt: NOW_SEC - 86_401,
      discoveryLastCrawlAt: NOW_SEC - 86_401,
    }));

    expect(state).toMatchObject({
      attemptResult: "verified_no_pools",
      evidenceState: "stale",
      disposition: "verified-no-pools",
    });
    expect(isCurrentDexCensusStateComplete(state)).toBe(false);
  });

  it("rejects future evidence and missing attempt provenance", () => {
    expect(classifyStoredDexCensusState(storedRow({ observedAt: NOW_SEC + 1 }))).toMatchObject({
      evidenceState: "invalid",
      disposition: "invalid",
    });
    expect(classifyStoredDexCensusState(storedRow({ discoveryLastCrawlAt: null }))).toMatchObject({
      evidenceState: "invalid",
      disposition: "invalid",
    });
  });

  it("supersedes both empty and observed rows after a newer target attempt", () => {
    expect(classifyStoredDexCensusState(storedRow({
      discoveryLastCrawlAt: NOW_SEC - 30,
    }))).toMatchObject({ evidenceState: "superseded", disposition: "superseded" });
    expect(classifyStoredDexCensusState(storedRow({
      outcome: "observed_pools",
      reason: "At least one eligible direct-token pool was observed",
      observedPoolCount: 1,
      discoveryLastCrawlAt: NOW_SEC - 30,
    }))).toMatchObject({ evidenceState: "superseded", disposition: "superseded" });
  });

  it("keeps provider scope and provider failure orthogonal", () => {
    expect(classifyStoredDexCensusState(storedRow({
      outcome: "provider_inaccessible",
      reason: DEX_DISCOVERY_UNSUPPORTED_SCOPE_REASON,
      providerCount: 0,
      discoveryLastCrawlAt: null,
    }))).toMatchObject({
      attemptResult: "unsupported_scope",
      evidenceState: "current",
      disposition: "unsupported-scope",
    });
    expect(classifyStoredDexCensusState(storedRow({
      outcome: "provider_inaccessible",
      reason: DEX_DISCOVERY_PROVIDER_OUTAGE_REASON,
    })).disposition).toBe("provider-outage");
  });

  it("keeps evidence current at the exact age and attempt-fence boundaries", () => {
    const state = classifyStoredDexCensusState(storedRow({
      observedAt: NOW_SEC - 86_400,
      discoveryLastCrawlAt: NOW_SEC - 86_400,
    }));
    expect(state).toEqual({
      attemptResult: "verified_no_pools", evidenceState: "current", disposition: "verified-no-pools",
    });
    expect(isCurrentDexCensusStateComplete(state)).toBe(true);
  });

  it("supersedes a verified-empty row whose provider set the registry no longer resolves", () => {
    expect(classifyStoredDexCensusState(storedRow({
      providerSetSuperseded: true,
    }))).toEqual({
      attemptResult: "verified_no_pools", evidenceState: "superseded", disposition: "superseded",
    });
  });

  it("supersedes inaccessible evidence when the provider set changes", () => {
    expect(classifyStoredDexCensusState(storedRow({
      outcome: "provider_inaccessible", reason: DEX_DISCOVERY_PROVIDER_OUTAGE_REASON,
      providerSetSuperseded: true,
    }))).toEqual({
      attemptResult: "provider_outage", evidenceState: "superseded", disposition: "superseded",
    });
  });
});
