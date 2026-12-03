import { describe, expect, it } from "vitest";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { MAX_DEX_EXIT_ROUTE_OBSERVATIONS } from "@shared/types/exit-route";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { DEX_UNSUPPORTED_CHAIN_WAIVER_REASON } from "@shared/lib/dex-deployment-coverage";
import { CURVE_NAV_SPOT_QUOTE_POLICY } from "../../cron/dex-liquidity/types";
import {
  admitDexPriceRow,
  boundCacheControlMaxAge,
  buildDexDeploymentCoverage,
  normalizeDexScoreDetails,
  normalizeTopPools,
  selectTrendBaseline,
} from "../../lib/dex-liquidity-response";
import { makeClockedCurveNavPayload, makeCoinbaseRouteObservation, NAV_CURVE_POOL_ID } from "./p4-route-response.test-support";

describe("stored trend evidence admission", () => {
  it.each([
    { coverage_class: "primary", coverage_confidence: 1.1 },
    { coverage_class: "invalid", coverage_confidence: 0.9 },
    { coverage_class: null, coverage_confidence: 0.9 },
    { coverage_class: "primary", coverage_confidence: null },
    { coverage_class: "primary", coverage_confidence: Number.NaN },
  ])("skips invalid coverage before selecting a baseline ($coverage_class/$coverage_confidence)", (coverage) => {
    const valid = { stablecoin_id: "usdc-circle", total_tvl_usd: 100, snapshot_date: 999,
      coverage_class: "primary", coverage_confidence: 0.5, methodology_version: null };
    expect(selectTrendBaseline([{ ...valid, ...coverage, snapshot_date: 1_000 }, valid], 1_000, 10, null)).toBe(valid);
  });
});

describe("normalizeTopPools", () => {
  it("strips dead per-pool fields and preserves allowed keys", () => {
    const json = JSON.stringify([
      {
        project: "uniswap-v3",
        chain: "Ethereum",
        symbol: "USDC / USDT",
        poolType: "generic",
        tvlUsd: 100_000,
        volumeUsd1d: 50_000,
        volumeUsd7d: 300_000,
        poolId: "0xabc",
        price: 1.0001,
        source: "dl",
        extra: {
          balanceRatio: 0.5,
          feeTier: 100,
          qualityAdjustedTvl: 80_000,
          hasMeasuredOrganicFraction: true,
          organicFraction: 0.9,
        },
      },
    ]);
    expect(normalizeTopPools(json)).toEqual([{
      project: "uniswap-v3", chain: "Ethereum", symbol: "USDC / USDT", poolType: "generic", tvlUsd: 100_000, volumeUsd1d: 50_000,
      volumeUsd7d: 300_000, price: 1.0001, source: "dl", extra: { balanceRatio: 0.5, feeTier: 100, organicFraction: 0.9 },
    }]);
  });

  it("preserves the optional exact AMM execution model", () => {
    const ammExecutionModel = {
      source: "raydium",
      invariant: "constant-product",
      trackedTokenIndex: 0,
      feeRate: 0.0025,
      tokens: [
        {
          address: "UsdcMint",
          symbol: "USDC",
          decimals: 6,
          balance: 2_000_000,
          referencePriceUsd: 1,
          referencePriceSource: "tracked-market",
          trackedAssetId: "usdc-circle",
        },
        {
          address: "UsdtMint",
          symbol: "USDT",
          decimals: 6,
          balance: 2_000_000,
          referencePriceUsd: 1,
          referencePriceSource: "tracked-market",
          trackedAssetId: "usdt-tether",
        },
      ],
    };

    const result = normalizeTopPools(JSON.stringify([{
      project: "raydium",
      chain: "Solana",
      symbol: "USDC / USDT",
      poolType: "raydium-amm",
      tvlUsd: 4_000_000,
      volumeUsd1d: 100_000,
      source: "direct_api",
      extra: { ammExecutionModel },
    }]));

    expect((result[0]?.extra as Record<string, unknown>).ammExecutionModel).toEqual(ammExecutionModel);
  });

  it("preserves reviewed execution capability gates", () => {
    const executionCapabilityGate = {
      family: "curve-stableswap",
      reason: "rate-bearing-inputs",
    };
    const result = normalizeTopPools(JSON.stringify([{
      project: "curve",
      chain: "Ethereum",
      symbol: "DOLA / sUSDe",
      poolType: "curve-stableswap",
      tvlUsd: 4_000_000,
      volumeUsd1d: 100_000,
      source: "dl",
      extra: { executionCapabilityGate },
    }]));

    expect((result[0]?.extra as Record<string, unknown>).executionCapabilityGate).toEqual(executionCapabilityGate);
  });

  it("returns an empty array for non-array JSON payloads", () => {
    expect(normalizeTopPools("{}")).toEqual([]);
    expect(normalizeTopPools("null")).toEqual([]);
  });

  it("skips primitive, null, and array entries without throwing", () => {
    const result = normalizeTopPools(JSON.stringify([
      null,
      1,
      "bad",
      ["not-a-pool"],
      { project: "curve", chain: "Ethereum", tvlUsd: 200_000, source: "dl" },
    ]));

    expect(result).toEqual([{
      project: "curve",
      chain: "Ethereum",
      tvlUsd: 200_000,
      source: "dl",
    }]);
  });

  it("keeps a valid reviewed LP lock and drops a malformed one", () => {
    const permanentLiquidity = { lpShare: 0.5, chain: "ethereum", lpToken: "0x1", holder: "0x2", proof: "burn-address", verifiedAtBlock: 1 };
    const pools = [permanentLiquidity, { ...permanentLiquidity, lpShare: 2 }].map((lock) => ({ extra: { permanentLiquidity: lock } }));
    expect(normalizeTopPools(JSON.stringify(pools)).map((pool) => pool.extra)).toEqual([{ permanentLiquidity }, {}]);
  });

  it("omits malformed extra values", () => {
    const json = JSON.stringify([
      { project: "curve", chain: "Ethereum", tvlUsd: 200_000, source: "dl", extra: ["bad"] },
    ]);
    const result = normalizeTopPools(json);
    expect(result[0]).not.toHaveProperty("extra");
  });
});

describe("selectTrendBaseline", () => {
  it("uses the nearest eligible row and ignores low-confidence history", () => {
    const targetSec = 1_700_000_000;
    const history = [
      {
        stablecoin_id: "usdt-tether",
        total_tvl_usd: 200,
        snapshot_date: targetSec - 60,
        coverage_class: "primary",
        coverage_confidence: 0.4,
        methodology_version: null,
      },
      {
        stablecoin_id: "usdt-tether",
        total_tvl_usd: 100,
        snapshot_date: targetSec - 120,
        coverage_class: "primary",
        coverage_confidence: 0.9,
        methodology_version: null,
      },
      {
        stablecoin_id: "usdt-tether",
        total_tvl_usd: 300,
        snapshot_date: targetSec + 30,
        coverage_class: "primary",
        coverage_confidence: 0.9,
        methodology_version: null,
      },
    ];

    expect(selectTrendBaseline(history, targetSec, 12 * 3600, null)).toEqual(history[2]);
  });

  it("includes exact confidence and tolerance boundaries but excludes nonpositive TVL", () => {
    const target = 1_700_000_000;
    const candidate = {
      stablecoin_id: "usdt-tether", total_tvl_usd: 100, snapshot_date: target + 60,
      coverage_class: "primary", coverage_confidence: 0.5, methodology_version: null,
    };
    expect(selectTrendBaseline([
      { ...candidate, snapshot_date: target, total_tvl_usd: 0 },
      { ...candidate, snapshot_date: target, total_tvl_usd: -1 },
      { ...candidate, snapshot_date: target, coverage_confidence: 0.499 },
      candidate,
    ], target, 60, null)).toEqual(candidate);
    expect(selectTrendBaseline([{ ...candidate, snapshot_date: target + 61 }], target, 60, null)).toBeNull();
  });

  it.each([
    ["6.95", "6.92", false],
    ["6.95", "6.94", true],
    ["6.92", "6.91", false],
    [null, null, true],
    [null, "3.2", true],
    ["6.95", null, false],
  ] as const)("compares TVL epochs for current=%s history=%s", (current, historical, compatible) => {
    const row = { stablecoin_id: "usdt-tether", total_tvl_usd: 100, snapshot_date: 1000,
      coverage_class: "primary", coverage_confidence: 0.9, methodology_version: historical };
    expect(selectTrendBaseline([row], 1000, 60, current)).toBe(compatible ? row : null);
  });

  it("skips a nearer cross-epoch row without changing the nearest-date policy", () => {
    const row = { stablecoin_id: "usdt-tether", total_tvl_usd: 100, snapshot_date: 1000,
      coverage_class: "primary", coverage_confidence: 0.9, methodology_version: "6.92" };
    const compatible = { ...row, snapshot_date: 990, methodology_version: "6.94" };
    expect(selectTrendBaseline([row, compatible], 1000, 60, "6.95")).toBe(compatible);
  });

  it("never interprets omitted current or historical version projections as explicit legacy NULL", () => {
    const unprojected = { stablecoin_id: "usdt-tether", total_tvl_usd: 100, snapshot_date: 1000,
      coverage_class: "primary", coverage_confidence: 0.9 };
    // @ts-expect-error A stored legacy row must explicitly project methodology_version: null.
    expect(selectTrendBaseline([unprojected], 1000, 60, null)).toBeNull();
    // @ts-expect-error A comparator identity is mandatory, even for legacy rows.
    expect(selectTrendBaseline([{ ...unprojected, methodology_version: null }], 1000, 60)).toBeNull();
  });
});

describe("buildDexDeploymentCoverage", () => {
  it.each(["krusdc-keyrock", "arcusdc-galaxy"])("suppresses persisted unsupported waiver for supported Arc deployment %s", (stablecoinId) => {
    const deployment = ACTIVE_STABLECOINS.find((coin) => coin.id === stablecoinId)!.contracts!.find((contract) => contract.chain === "arc")!;
    for (const providers of [[], ["geckoterminal"]]) {
      const coverage = buildDexDeploymentCoverage([{
        stablecoin_id: stablecoinId, chain: "arc", contract_address: deployment.address,
        outcome: "provider_inaccessible", provider_set_json: JSON.stringify(providers), reason: "legacy unsupported",
        observed_pool_count: 0, observed_at: 100, waiver_owner: "data-platform",
        waiver_reason: DEX_UNSUPPORTED_CHAIN_WAIVER_REASON, waiver_expires_at: 200,
      }], 150).get(stablecoinId);
      expect(coverage?.deployments[0]?.waiver).toBeNull();
    }
  });
  it.each([
    ["truncated JSON", '["coingecko"'],
    ["valid JSON of the wrong shape", '{"coingecko":1}'],
    ["an unregistered provider identity", JSON.stringify(["bogus"])],
  ])("drops a deployment whose persisted provider set is %s", (_label, providerSetJson) => {
    const coverage = buildDexDeploymentCoverage([{
      stablecoin_id: "usdt-tether",
      chain: "ethereum",
      contract_address: "0xdac17f958d2ee523a2206206994597c13d831ec7",
      outcome: "verified_no_pools" as const,
      provider_set_json: providerSetJson,
      reason: "verified empty",
      observed_pool_count: 0,
      observed_at: 100,
      waiver_owner: null,
      waiver_reason: null,
      waiver_expires_at: null,
    }], 150).get("usdt-tether");

    // R1: unreadable provider evidence is not an affirmative empty provider
    // list (what an unsupported chain publishes) nor a raw non-array value that
    // rejects the whole /api/dex-liquidity map. The census classes the row
    // invalid and excludes it; the API must not count it either.
    expect(coverage?.deployments ?? []).toEqual([]);
    expect(coverage?.verifiedNoPools ?? 0).toBe(0);
  });

  it("keeps verified empty separate from inaccessible and expires waivers", () => {
    const rows = [
      // Registry-true deployments: rows keyed outside the current registry are
      // filtered out as superseded identities before coverage is built.
      {
        stablecoin_id: "usdt-tether",
        chain: "ethereum",
        contract_address: "0xdac17f958d2ee523a2206206994597c13d831ec7",
        outcome: "verified_no_pools" as const,
        provider_set_json: JSON.stringify(["coingecko"]),
        reason: "verified empty",
        observed_pool_count: 0,
        observed_at: 100,
        waiver_owner: null,
        waiver_reason: null,
        waiver_expires_at: null,
      },
      {
        stablecoin_id: "usdt-tether",
        chain: "tron",
        contract_address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
        outcome: "provider_inaccessible" as const,
        provider_set_json: "[]",
        reason: "unsupported",
        observed_pool_count: 0,
        observed_at: 100,
        waiver_owner: "data-platform",
        waiver_reason: "adapter pending",
        waiver_expires_at: 200,
      },
    ];
    rows.push({ ...rows[0], contract_address: "0x0000000000000000000000000000000000000001" });

    const active = buildDexDeploymentCoverage(rows, 150).get("usdt-tether");
    expect(active).toMatchObject({ verifiedNoPools: 1, providerInaccessible: 1 });
    expect(active?.deployments.map((deployment) => deployment.contractAddress)).toEqual([
      "0xdac17f958d2ee523a2206206994597c13d831ec7", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    ]);
    expect(active?.deployments[1]?.waiver).toMatchObject({ owner: "data-platform", expiresAt: 200 });

    const expired = buildDexDeploymentCoverage(rows, 200).get("usdt-tether");
    expect(expired?.deployments[1]?.waiver).toBeNull();
  });
});

describe("clocked Curve StableSwap-NG NAV API price admission and caching", () => {
  const baseSec = 1_790_000_000;
  const cap = CURVE_NAV_SPOT_QUOTE_POLICY.captureMaxAgeSec;
  const admit = (payload: unknown, updatedAt: number, nowSec: number) =>
    admitDexPriceRow({ updated_at: updatedAt, price_sources_json: JSON.stringify(payload) }, updatedAt, nowSec, "test");

  it("enforces <4500s read-time, 600s/601s capture-to-publication, zero future skew, and payload invariants", () => {
    const ok = makeClockedCurveNavPayload({
      poolRatioObservedAt: baseSec - 120,
      quoteMarkObservedAt: baseSec - 300,
      captureEvaluatedAtSec: baseSec - 60,
      quotePublishedAtSec: baseSec,
    });
    expect(admit(ok, baseSec, baseSec - 300 + DEX_FRESHNESS_SEC - 1)).toMatchObject({
      unavailableReason: null,
      clockedCurveNav: true,
      priceRemainingSec: 1,
    });
    expect(admit(ok, baseSec, baseSec - 300 + DEX_FRESHNESS_SEC)).toMatchObject({
      unavailableReason: "stale-price",
      priceRemainingSec: null,
    });
    expect(admit(ok, baseSec + 1, baseSec)).toMatchObject({ unavailableReason: "future-timestamp" });
    expect(admit(
      makeClockedCurveNavPayload({
        poolRatioObservedAt: baseSec - cap,
        quoteMarkObservedAt: baseSec - 60,
        captureEvaluatedAtSec: baseSec - cap,
      }),
      baseSec,
      baseSec + 120,
    ).unavailableReason).toBeNull();
    expect(admit(
      makeClockedCurveNavPayload({
        poolRatioObservedAt: baseSec - cap - 1,
        quoteMarkObservedAt: baseSec - 60,
        captureEvaluatedAtSec: baseSec - cap - 1,
      }),
      baseSec,
      baseSec + 120,
    ).unavailableReason).toBe("stale-price");
    expect(admit(
      makeClockedCurveNavPayload({
        poolRatioObservedAt: baseSec + 120,
        quoteMarkObservedAt: baseSec - 60,
        captureEvaluatedAtSec: baseSec + 180,
        quotePublishedAtSec: baseSec + 360,
      }),
      baseSec,
      baseSec + 400,
    ).unavailableReason).toBeNull();
    expect(admit(
      makeClockedCurveNavPayload({ poolRatioObservedAt: baseSec - 60, quoteMaxAgeSec: 7200 }),
      baseSec,
      baseSec + 60,
    ).unavailableReason).toBe("invalid-timestamp");
    expect(admit(
      makeClockedCurveNavPayload({ poolRatioObservedAt: baseSec - 60, quoteCaptures: [] }),
      baseSec,
      baseSec + 60,
    ).unavailableReason).toBe("invalid-timestamp");
    expect(admit({ aggregateObservedAt: baseSec - 5000, sources: [] }, baseSec, baseSec + 100)).toMatchObject({
      unavailableReason: null,
      clockedCurveNav: false,
    });
  });

  it("bounds Cache-Control TTL, rejects NAV topPools on non-NAV parent rows, and reports standalone remaining TTL", () => {
    expect(boundCacheControlMaxAge("public, s-maxage=300, max-age=60", 45)).toBe("public, s-maxage=45, max-age=45");
    expect(boundCacheControlMaxAge("public, s-maxage=300, max-age=60", 0)).toBe("no-store");

    const quote = makeClockedCurveNavPayload({
      poolRatioObservedAt: baseSec - 120,
      quoteMarkObservedAt: baseSec - 300,
      captureEvaluatedAtSec: baseSec - 60,
    }).quoteCaptures[0];

    const poolsJson = JSON.stringify([
      {
        poolId: NAV_CURVE_POOL_ID,
        project: "curve",
        chain: "Ethereum",
        tvlUsd: 2_500_000,
        volumeUsd1d: 800_000,
        price: 1.07,
        source: "dl",
        curveNavSpotQuote: quote,
      },
      {
        poolId: "ethereum:0xother",
        project: "uniswap-v3",
        chain: "Ethereum",
        tvlUsd: 400_000,
        volumeUsd1d: 50_000,
        price: 1.06,
        source: "dl",
      },
    ]);

    const expiredPools = normalizeTopPools(poolsJson, "test", {
      nowSec: baseSec + 5_000,
      parentHasPriceRow: true,
      parentClockedNav: true,
      parentClockedNavUnavailable: true,
      parentClockedNavPoolIds: new Set([NAV_CURVE_POOL_ID]),
    });
    expect(expiredPools[0]).toMatchObject({ price: null, tvlUsd: 2_500_000, volumeUsd1d: 800_000 });
    expect(expiredPools[1]).toMatchObject({ price: 1.06, tvlUsd: 400_000 });

    // Same-generation parent dex_prices row lacking clocked NAV metadata explicitly nulls NAV-tagged topPools[].price.
    const mismatchedParent = normalizeTopPools(poolsJson, "test", {
      nowSec: baseSec,
      publicationUpdatedAt: baseSec,
      parentHasPriceRow: true,
      parentClockedNav: false,
    });
    expect(mismatchedParent[0]?.price).toBeNull();
    expect(mismatchedParent[1]?.price).toBe(1.06);

    // Standalone topPools without a parent dex_prices row requires a standalone quotePublishedAtSec receipt.
    const rejectedRemaining: number[] = [];
    const missingReceipt = normalizeTopPools(poolsJson, "test", {
      nowSec: baseSec - 300 + DEX_FRESHNESS_SEC - 1,
      publicationUpdatedAt: baseSec,
      parentHasPriceRow: false,
      onClockedNavRemainingSec: (sec) => rejectedRemaining.push(sec),
    });
    expect(missingReceipt[0]?.price).toBeNull();
    expect(rejectedRemaining).toEqual([]);

    const standalonePoolsJson = JSON.stringify([
      { ...JSON.parse(poolsJson)[0], quotePublishedAtSec: baseSec },
      JSON.parse(poolsJson)[1],
    ]);
    const reportedRemaining: number[] = [];
    const standalone = normalizeTopPools(standalonePoolsJson, "test", {
      nowSec: baseSec - 300 + DEX_FRESHNESS_SEC - 1,
      publicationUpdatedAt: baseSec,
      parentHasPriceRow: false,
      onClockedNavRemainingSec: (sec) => reportedRemaining.push(sec),
    });
    expect(standalone[0]?.price).toBe(1.07);
    expect(reportedRemaining).toEqual([1]);
  });
});

describe("P4 route observation API compatibility", () => {
  it("marks old score-component envelopes as explicitly unknown", () => {
    const result = normalizeDexScoreDetails(
      JSON.stringify({
        tvlDepth: 10,
        volumeActivity: 20,
        poolQuality: 30,
        durability: 40,
        pairDiversity: 50,
      }),
    );

    expect(result.exitRouteObservations).toBeNull();
    expect(result.exitRouteObservationCoverage).toMatchObject({
      status: "unknown",
      capabilityMatrixVersion: "unknown",
      unsupportedReasons: { producerEnvelopeAbsent: 1 },
    });
  });

  it("parses a valid additive route observation envelope", () => {
    const result = normalizeDexScoreDetails(
      JSON.stringify({
        tvlDepth: 10,
        exitRouteObservations: [makeCoinbaseRouteObservation()],
        exitRouteObservationCoverage: {
          status: "populated",
          capabilityMatrixVersion: "p4a.1",
          retainedPoolCount: 1,
          observationCount: 1,
          scoreEligibleObservationCount: 0,
          unsupportedPoolCount: 0,
          evidenceCounts: { "direct-orderbook-depth": 1 },
          unsupportedReasons: {},
        },
      }),
    );

    expect(result.exitRouteObservations).toEqual([
      expect.objectContaining({
        routeId: "dex:usdc:cg-tickers:coinbase",
        evidenceKind: "direct-orderbook-depth",
      }),
    ]);
    expect(result.exitRouteObservationCoverage).toMatchObject({ status: "populated", observationCount: 1 });
  });

  it("quarantines malformed observations without dropping score components", () => {
    const result = normalizeDexScoreDetails(
      JSON.stringify({
        tvlDepth: 10,
        volumeActivity: 20,
        poolQuality: 30,
        durability: 40,
        pairDiversity: 50,
        exitRouteObservations: [{ routeId: "incomplete" }],
      }),
    );

    expect(result.scoreComponents).toEqual({
      tvlDepth: 10, volumeActivity: 20, poolQuality: 30, durability: 40, pairDiversity: 50,
    });
    expect(result.exitRouteObservations).toBeNull();
    expect(result.exitRouteObservationCoverage.status).toBe("unknown");
  });

  it("yields null score components for a partial legacy envelope", () => {
    const result = normalizeDexScoreDetails(JSON.stringify({ tvlDepth: 10 }));

    expect(result.scoreComponents).toBeNull();
  });
  it("quarantines oversized observation envelopes", () => {
    const observation = makeCoinbaseRouteObservation();

    const result = normalizeDexScoreDetails(
      JSON.stringify({
        tvlDepth: 10,
        exitRouteObservations: Array.from({ length: MAX_DEX_EXIT_ROUTE_OBSERVATIONS + 1 }, (_, index) => ({
          ...observation,
          routeId: `${observation.routeId}:${index}`,
        })),
      }),
    );

    expect(result.exitRouteObservations).toBeNull();
    expect(result.exitRouteObservationCoverage.status).toBe("unknown");
  });
});
