import { describe, expect, it } from "vitest";
import {
  DEX_EXECUTION_CAPABILITY_REGISTRY,
  getDexExecutionCapabilityRegistration,
  isDexExecutionProfileAdmittedForScoring,
  isDexExitRouteScoreEligible,
} from "../p4-exit-route-capability-policy";
import {
  DEX_DISCOVERY_PROVIDER_REGISTRY,
  decodeDexCensusAttemptResult,
  encodeDexCensusAttemptResult,
  isDexCensusAttemptComplete,
  type DexCensusAttemptResult,
} from "../dex-deployment-coverage";
import { CURVE_R3_METAPOOL_POLICIES, CURVE_DOLA_SUSDE_RATE_BEARING_POLICY, CURVE_USD1_METAPOOL_POLICY, CURVE_NXUSD_METAPOOL_POLICY, type CurveCompositePoolPolicy } from "../curve-composite-policies";
import { CURVE_POOL_CONFIGS, type CurvePoolConfig } from "../curve-pool-configs";
import { readGzipJsonFixture } from "./gzip-fixture.test-support";

const curveExpandedPostA19 = readGzipJsonFixture<{
  routes: Omit<CurvePoolConfig, "terminalQuoteAsset">[];
  policies: CurveCompositePoolPolicy[];
}>(new URL("./fixtures/curve-expanded-post-a19.json.gz", import.meta.url));

describe("Curve authored configuration equivalence", () => {
  it("preserves every expanded post-A19 route and policy, including own optional keys and order", () => {
    const policies = [CURVE_DOLA_SUSDE_RATE_BEARING_POLICY, CURVE_USD1_METAPOOL_POLICY,
      CURVE_NXUSD_METAPOOL_POLICY, ...CURVE_R3_METAPOOL_POLICIES];
    const guard = { minSellDepthQuoteTokens: 25_000, minSellInputBalanceTokens: 100_000, smallQuoteTokens: 1_000, impactQuoteTokens: 10_000 };
    const routes = curveExpandedPostA19.routes.flatMap((route) => {
      const normalized = { ...route, terminalQuoteAsset: "USDC", ...(route.stablecoinId === "pmusd-precious-metals" ? { sellGuard: guard } : {}) };
      return route.stablecoinId !== "pmusd-precious-metals" ? [normalized] : [normalized, {
        ...normalized, poolAddress: "0xBf5047039F2980C21eB5692c790BAd8A9533b900",
        hop: { viaStablecoinId: "frxusd-frax" }, routeType: "chained-hop", maxHopDepth: 2,
      }];
    });
    expect(CURVE_POOL_CONFIGS).toHaveLength(41);
    expect(policies).toHaveLength(13);
    // Strict equality distinguishes omitted optional keys from own undefined keys,
    // including nested hop, token role, rate-provider and base-pool descriptors.
    expect({ routes: CURVE_POOL_CONFIGS, policies }).toStrictEqual({ routes, policies: curveExpandedPostA19.policies });
  });
});

// The registry's admission rule is >$1M TVL (curve-pool-configs.ts header).
// These are independent 2026-10-31 Curve UI measurements for the two drained
// Spark reserve pools the registry used to route USDS and sUSDS through.
const MEASURED_THIN_POOL_TVL_USD: ReadonlyMap<string, number> = new Map([
  ["0xa632d59b9b804a956bfaa9b48af3a1b74808fc1f", 459.06], // PYUSD/USDS
  ["0x00836fe54625be242bcfa286207795405ca4fd10", 1_225.99], // sUSDS/USDT
]);

describe("Curve pool registry depth", () => {
  it("does not route through the measured sub-$1M Spark reserve pools", () => {
    const belowFloor = CURVE_POOL_CONFIGS
      .filter((config) => {
        const tvlUsd = MEASURED_THIN_POOL_TVL_USD.get(config.poolAddress.toLowerCase());
        return tvlUsd != null && tvlUsd < 1_000_000;
      })
      .map((config) => config.stablecoinId);
    expect(belowFloor).toEqual([]);
  });
});

describe("DEX capability gates", () => {
  it("keeps every exact composite policy shadow even under a profile-wide active registration", () => {
    for (const policy of [CURVE_DOLA_SUSDE_RATE_BEARING_POLICY, CURVE_USD1_METAPOOL_POLICY,
      CURVE_NXUSD_METAPOOL_POLICY, ...CURVE_R3_METAPOOL_POLICIES]) {
      const registration = getDexExecutionCapabilityRegistration(policy.adapterProfileId)!;
      expect(registration.lifecycle).toBe("shadow");
      expect(policy.mode).toBe("shadow");
      expect(policy.scoreEligible).toBe(false);
      const profile = {
        adapterProfileId: policy.adapterProfileId, chain: policy.chain,
        poolId: `${policy.chain}:${policy.poolAddress}`,
        tokenIn: { ...policy.executionTokens[policy.inputIndex]!, referencePriceUsd: 1 },
        tokenOut: { ...policy.executionTokens[policy.outputIndex]!, referencePriceUsd: 1 },
      };
      expect(isDexExecutionProfileAdmittedForScoring(profile, registration)).toBe(false);
      expect(isDexExecutionProfileAdmittedForScoring(profile, { ...registration, lifecycle: "active" })).toBe(false);
      expect(isDexExecutionProfileAdmittedForScoring({ ...profile, poolId: `${policy.chain}:0x${"11".repeat(20)}` },
        { ...registration, lifecycle: "active" })).toBe(false);
    }
  });

  it("predeclares current and future profile slots without admitting shadow profiles", () => {
    const profileIds = DEX_EXECUTION_CAPABILITY_REGISTRY.map((entry) => entry.profileId);
    expect(new Set(profileIds).size).toBe(profileIds.length);
    expect(profileIds).toEqual(expect.arrayContaining([
      "uniswap-v3-quoter-v2",
      "uniswap-v4-hook-free-quoter-v1",
      "evm-v2-constant-product-v1",
      "orca-whirlpool-exact-v1",
      "raydium-clmm-exact-v1",
    ]));
    const active = getDexExecutionCapabilityRegistration("uniswap-v3-quoter-v2")!;
    const shadow = getDexExecutionCapabilityRegistration("orca-whirlpool-exact-v1")!;
    expect(isDexExecutionProfileAdmittedForScoring({ adapterProfileId: active.profileId, chain: "ethereum" }, active)).toBe(true);
    expect(isDexExecutionProfileAdmittedForScoring({ adapterProfileId: shadow.profileId, chain: "solana" }, shadow)).toBe(false);
  });

  it("normalizes the profile chain while independently enforcing identity, chain, lifecycle and deployment", () => {
    const active = getDexExecutionCapabilityRegistration("uniswap-v3-quoter-v2")!;
    const profile = { adapterProfileId: active.profileId, chain: " Ethereum " };
    expect(isDexExecutionProfileAdmittedForScoring(profile, active)).toBe(true);
    expect(isDexExecutionProfileAdmittedForScoring({ ...profile, adapterProfileId: "other" }, active)).toBe(false);
    expect(isDexExecutionProfileAdmittedForScoring({ ...profile, chain: "solana" }, active)).toBe(false);
    expect(isDexExecutionProfileAdmittedForScoring(profile, { ...active, lifecycle: "disabled" })).toBe(false);
    expect(isDexExecutionProfileAdmittedForScoring(profile, { ...active, eligibleDeploymentKeys: [] })).toBe(false);
    expect(isDexExecutionProfileAdmittedForScoring(profile, {
      ...active, eligibleDeploymentKeys: [`${active.profileId}:ethereum`],
    })).toBe(true);
  });

  it("keeps producer admission distinct from the final route-semantics gate", () => {
    const route = {
      producerScoreEligible: true,
      routeState: "known" as const,
      outputState: "known" as const,
      coverageClass: "portfolio",
      holderAccess: "permissionless",
      executionModel: "atomic",
      executionCertainty: "exact",
      observationConfidence: "high",
      settlementModel: "atomic",
      settlementSlaSec: null,
      physicalResourceKeys: ["pool:ethereum:0x1"],
    };
    expect(isDexExitRouteScoreEligible(route)).toBe(true);
    expect(isDexExitRouteScoreEligible({ ...route, coverageClass: "diagnostic" })).toBe(false);
    expect(isDexExitRouteScoreEligible({ ...route, producerScoreEligible: false })).toBe(false);
    expect(isDexExitRouteScoreEligible({ ...route, routeState: "missing" })).toBe(false);
    expect(isDexExitRouteScoreEligible({ ...route, outputState: "missing" })).toBe(false);
    for (const field of ["holderAccess", "executionModel", "executionCertainty", "observationConfidence", "settlementModel"]) {
      expect(isDexExitRouteScoreEligible({ ...route, [field]: "unknown" }), field).toBe(false);
    }
    expect(isDexExitRouteScoreEligible({ ...route, physicalResourceKeys: [] })).toBe(false);
    expect(isDexExitRouteScoreEligible({ ...route, settlementModel: "queued" })).toBe(false);
    expect(isDexExitRouteScoreEligible({ ...route, settlementModel: "queued", settlementSlaSec: 3600 })).toBe(true);
  });
});

describe("DEX census contracts", () => {
  it("round-trips every typed attempt through the legacy D1 columns", () => {
    const reasons: Record<DexCensusAttemptResult, string> = {
      observed_pools: "observed",
      verified_no_pools: "empty",
      bounded_pending: "No provider completed a query for this deployment in the bounded crawl",
      provider_outage: "outage detail",
      provider_non_exhaustive: "Provider census is not exhaustive for this chain",
      unsupported_scope: "No registered token-pool provider supports this chain",
    };
    for (const [attemptResult, legacyReason] of Object.entries(reasons) as [DexCensusAttemptResult, string][]) {
      const encoded = encodeDexCensusAttemptResult({ attemptResult, legacyReason });
      expect(decodeDexCensusAttemptResult(encoded.outcome, encoded.reason)).toEqual({ attemptResult, legacyReason });
    }
    expect(isDexCensusAttemptComplete("current", "verified_no_pools")).toBe(true);
    expect(isDexCensusAttemptComplete("stale", "verified_no_pools")).toBe(false);
    expect(isDexCensusAttemptComplete("current", "bounded_pending")).toBe(false);
  });

  it("owns unique provider identities, scope, request cost, execution order, and crawler leaves", () => {
    const ids = DEX_DISCOVERY_PROVIDER_REGISTRY.map((entry) => entry.providerId);
    expect(new Set(ids).size).toBe(ids.length);
    const orders = DEX_DISCOVERY_PROVIDER_REGISTRY.map((entry) => entry.executionOrder);
    expect(new Set(orders).size).toBe(orders.length);
    for (const entry of DEX_DISCOVERY_PROVIDER_REGISTRY) {
      expect(entry.requestCostMs).toBeGreaterThanOrEqual(0);
      expect(["exhaustive", "paginated-exhaustive", "supplemental"]).toContain(entry.scope);
      expect(entry.crawlerLeaf).toBeTruthy();
    }
    expect(ids).toContain("aquarius");
  });
});
