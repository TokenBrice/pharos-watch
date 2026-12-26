import { describe, expect, it } from "vitest";
import type {
  OracleRiskProfile,
  BridgeRouteDeployment,
  BridgeRouteRiskProfile,
} from "@shared/types/stablecoin-meta-control-schemas";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { ORACLE_RISK_TIER_VALUES } from "@shared/types/oracle-risk";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { findSummaryBudgetViolations } from "@shared/lib/summary-budget";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import {
  buildOracleVerdict,
  dedupeOracleFeeds,
  formatOracleDurationSec,
  ORACLE_TIER_POLICY_BANDS,
  projectOracleRiskClientSummary,
  resolveOracleTierLadder,
  type OracleBranchClientRow,
} from "../stablecoin-detail-oracle-client";
import type { BridgeRouteRiskTier } from "@shared/types/bridge-risk";
import { BRIDGE_THIRD_PARTY_TIERS } from "@shared/lib/classification";
import { BRIDGE_ROUTE_RISK_TIER_VALUES } from "@shared/types/bridge-risk";
import {
  BRIDGE_ROUTE_PROJECTION_LIMIT,
  bindBridgeRouteControlComponents,
  expandBridgeRoute,
  expandBridgeRoutes,
  projectBridgeRouteRiskClientSummary,
} from "../stablecoin-detail-bridge-client";
import { projectBlacklistabilityClientSummary } from "../stablecoin-detail-blacklistability-client";
import { buildContractDeploymentParts } from "@/lib/contract-deployment-summary";

const coinWith = (oracleRisk: unknown, extra: Record<string, unknown> = {}): StablecoinMeta =>
  ({ id: "test-coin", symbol: "TEST", oracleRisk, ...extra }) as unknown as StablecoinMeta;
const projOracle = (oracleRisk: unknown, extra: Record<string, unknown> = {}) =>
  projectOracleRiskClientSummary(coinWith(oracleRisk, extra));
const branchApp = (disposition: "not-applicable" | "branches-required", rationale: string, extra: Record<string, unknown> = {}) => ({
  disposition, reviewedAt: "2026-07-13", reviewer: "test", rationale,
  sources: [{ label: "Docs", url: "https://example.com/docs" }], ...extra,
});
const addr = (d: string) => `0x${d.repeat(40)}`;

const BOLD_LIKE_PROFILE: OracleRiskProfile = {
  tier: "redundant-with-failover",
  summary: "External feeds with response validation, last-good-price handling, and per-branch shutdown.",
  branchModel: "multi-branch", confidence: "verified", reviewedAt: "2026-07-13",
  sources: [{ label: "Liquity V2 contracts", url: "https://example.com/contracts" }],
  branches: [
    {
      id: "weth", label: "WETH branch", tier: "redundant-with-failover",
      summary: "WETH collateral uses external feeds with last-good-price fallback.", debtSharePct: 72,
      feeds: [{ provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatSec: 3600, stalenessBoundSec: 86400 }],
      collateralParameters: [{ asset: "WETH", maximumLtvPct: 90.9, minimumCollateralRatioPct: 110, shutdownCollateralRatioPct: 150 }],
      liquidationMechanism: "Immediate Stability Pool offset.", liquidationDelaySec: 0,
      backstop: "Dedicated Stability Pool per branch.",
      sources: [{ label: "Liquity V2 docs", url: "https://example.com/docs" }],
    },
    {
      id: "wsteth", label: "wstETH branch", tier: "redundant-with-failover",
      summary: "Composed stETH/ETH and ETH/USD feeds.", debtSharePct: 28,
      collateralParameters: [{ asset: "wstETH", minimumCollateralRatioPct: 120 }],
    },
  ],
};
const [WETH_BRANCH, WSTETH_BRANCH] = BOLD_LIKE_PROFILE.branches!;

describe("formatOracleDurationSec", () => {
  it("formats durations at natural units", () => {
    for (const [sec, expected] of [[0, "None"], [45, "45s"], [300, "5m"], [3600, "1h"], [86400, "1d"], [null, null], [undefined, null]] as const) {
      expect(formatOracleDurationSec(sec)).toBe(expected);
    }
  });
});

describe("projectOracleRiskClientSummary", () => {
  it("uses explicit pricing paths rather than an aggregate no-oracle disposition to identify borrower risk", () => {
    const summary = projOracle({
      ...BOLD_LIKE_PROFILE, branchModel: "single-path", branches: undefined,
      branchApplicability: branchApp("not-applicable", "Aggregate disposition must not override explicit pricing paths.", { reviewedAt: "2026-10-01" }),
      paths: [{
        id: "market", chain: "ethereum", address: addr("1"), pricingAuthority: "external-price", branchId: "weth",
        applicability: branchApp("branches-required", "This exact market consumes borrower collateral prices.", {
          reviewedAt: "2026-10-01", confidence: "verified", sources: [{ label: "Market source", url: "https://example.com/market" }],
        }),
      }],
    })!;
    expect(summary.role).toBe("collateral-pricing");
    expect(summary.sources).toContainEqual({ label: "Market source", url: "https://example.com/market" });
  });

  it("returns null without an oracle risk profile", () => {
    expect(projOracle(undefined)).toBeNull();
  });

  it("projects direct oracle provider entity IDs on feeds and providerEntities while omitting unresolved strings", () => {
    const profile: OracleRiskProfile = {
      ...BOLD_LIKE_PROFILE,
      branches: [
        {
          ...WETH_BRANCH!,
          feeds: [
            { provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatSec: 3600, stalenessBoundSec: 86400 },
            { provider: "Unresolved Custom Oracle", path: "BTC/USD", chain: "ethereum" },
          ],
        },
      ],
    };
    const summary = projectOracleRiskClientSummary(coinWith(profile), {
      resolveEntity: (raw) => (raw === "Chainlink" ? { id: "chainlink", displayName: "Chainlink" } : undefined),
    })!;
    expect(summary.providerEntities).toEqual([{ label: "Chainlink", entityId: "chainlink" }]);
    expect(summary.feeds[0]?.providerEntityId).toBe("chainlink");
    expect(summary.feeds[1]?.providerEntityId).toBeUndefined();
  });

  it("titles the two price-authority roles apart and frames the verdict by who reads the price", () => {
    const collateral = projOracle({ ...BOLD_LIKE_PROFILE, role: "collateral-pricing" })!;
    expect([collateral.role, collateral.title]).toEqual(["collateral-pricing", "Collateral pricing & liquidation"]);
    expect(collateral.verdict).toContain("collateral");

    const feed = projOracle({ ...BOLD_LIKE_PROFILE, role: "coin-price-feed" })!;
    expect([feed.role, feed.title]).toEqual(["coin-price-feed", "Price feed"]);
    expect(feed.verdict).toContain("TEST");
  });

  it("adds the staleness clause only when a bound is reviewed", () => {
    const base = { role: "coin-price-feed", tier: "standard-external", symbol: "TEST", branchCount: 0 } as const;
    const without = buildOracleVerdict({ ...base, maxStalenessLabel: null, stalenessBoundCount: 0 });
    const withBound = buildOracleVerdict({ ...base, maxStalenessLabel: "1d", stalenessBoundCount: 1 });
    expect(without).not.toContain("1d");
    expect(withBound).toContain("1d");
    expect(withBound.startsWith(without.slice(0, -1))).toBe(true);
  });

  it("falls back to the curated backfill rule when a profile omits role", () => {
    expect(projOracle({ ...BOLD_LIKE_PROFILE, branchApplicability: branchApp("branches-required", "Borrower collateral branches reviewed.") })!.role).toBe("collateral-pricing");
    const cdp = { mechanismArchetype: "cdp", flags: { backing: "crypto-backed" } };
    expect(projOracle({ tier: "standard-external", summary: "Vaults receive collateral prices from a median feed." }, cdp)!.role).toBe("collateral-pricing");
    expect(projOracle({ tier: "oracleless", summary: "No borrower debt market prices collateral for liquidation.", branchApplicability: branchApp("not-applicable", "No borrower liquidation market exists.") }, cdp)!.role).toBe("coin-price-feed");
  });

  it("projects branches, feeds, parameters, and aggregates", () => {
    const s = projOracle(BOLD_LIKE_PROFILE)!;
    expect({
      tierLabel: s.tierLabel, notApplicable: s.notApplicable, branchCount: s.branchCount, feedCount: s.feedCount,
      providers: s.providers, maxStalenessLabel: s.maxStalenessLabel, worstMaxLtvPct: s.worstMaxLtvPct,
      worstMinCrPct: s.worstMinCrPct, maxLiquidationDelayLabel: s.maxLiquidationDelayLabel,
    }).toEqual({
      tierLabel: "Redundant + failover", notApplicable: false, branchCount: 2, feedCount: 1,
      providers: ["Chainlink"], maxStalenessLabel: "1d", worstMaxLtvPct: 90.9, worstMinCrPct: 110, maxLiquidationDelayLabel: "None",
    });
    expect(s.feeds[0]).toMatchObject({ chainLabel: "Ethereum", branchLabels: ["WETH branch"] });
    const weth = s.branches[0]!;
    expect(weth.debtSharePct).toBe(72);
    expect(weth.feeds[0]).toMatchObject({ provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatLabel: "1h", stalenessLabel: "1d" });
    expect(weth.collateralParameters[0]).toMatchObject({ asset: "WETH", maxLtvLabel: "90.9%", minCrLabel: "110%", shutdownCrLabel: "150%", minCrPct: 110, shutdownCrPct: 150 });
    expect(s.branches[1]!.collateralParameters[0]).toMatchObject({ minCrPct: 120, shutdownCrPct: null });
    expect(weth.liquidationDelayLabel).toBe("None");
    expect(s.sources.map((src) => src.url)).toEqual(["https://example.com/contracts", "https://example.com/docs"]);
  });

  it("aggregates the worst later branch instead of the first", () => {
    const summary = projOracle({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...WETH_BRANCH, liquidationDelaySec: 60, collateralParameters: [{ asset: "WETH", maximumLtvPct: 75, minimumCollateralRatioPct: 140 }] },
        { ...WSTETH_BRANCH, liquidationDelaySec: 3600, collateralParameters: [{ asset: "wstETH", maximumLtvPct: 90, minimumCollateralRatioPct: 110 }] },
      ],
    });
    expect(summary).toMatchObject({ worstMaxLtvPct: 90, worstMinCrPct: 110, maxLiquidationDelayLabel: "1h" });
  });

  it("omits zero feed timings but preserves instant liquidation", () => {
    const summary = projOracle({
      ...BOLD_LIKE_PROFILE,
      branches: [{ ...WETH_BRANCH, feeds: [{ provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatSec: 0, stalenessBoundSec: 0 }], liquidationDelaySec: 0 }],
    })!;
    expect(summary.branches[0].feeds[0]).toMatchObject({ heartbeatLabel: null, stalenessLabel: null });
    expect(summary.branches[0].liquidationDelayLabel).toBe("None");
    expect(summary.maxLiquidationDelayLabel).toBe("None");
  });

  it("omits the aggregate delay when a reviewed branch has no bounded wait", () => {
    const summary = projOracle({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...WETH_BRANCH, debtSharePct: 25, liquidationState: "callable", liquidationDelaySec: 0 },
        { ...WSTETH_BRANCH, debtSharePct: 75, liquidationState: "uncallable" },
      ],
    })!;
    expect(summary.branches[1].liquidationDelayLabel).toBe("uncallable (reviewed)");
    expect(summary.maxLiquidationDelayLabel).toBeNull();

    expect(projOracle({
      ...BOLD_LIKE_PROFILE,
      branches: [{ ...WETH_BRANCH, liquidationState: "unknown" }, { ...WSTETH_BRANCH, liquidationDelaySec: 3600 }],
    })!.maxLiquidationDelayLabel).toBeNull();
  });

  it("separates the oracle's own price delay from the liquidation delay", () => {
    const osm = projOracle({
      ...BOLD_LIKE_PROFILE, tier: "medianized-with-delay",
      branches: [{ ...WETH_BRANCH, tier: "medianized-with-delay", feeds: [{ provider: "Sky whitelisted oracle set", path: "Median -> OSM -> Spot -> Vat", chain: "ethereum" }], liquidationDelaySec: 0 }],
    })!;
    expect(osm).toMatchObject({ priceDelayLabel: "OSM", maxLiquidationDelayLabel: "None" });
    expect(osm.verdict).toContain("price delay");
    expect(projOracle({ tier: "medianized-with-delay", summary: "Witness median over a history window." })!.priceDelayLabel).toBe("Yes");
    expect(projOracle({ ...BOLD_LIKE_PROFILE, branches: [{ ...WETH_BRANCH, tier: "medianized-with-delay" }, WSTETH_BRANCH] })!.priceDelayLabel).toBe("1 of 2 branches");
    expect(projOracle(BOLD_LIKE_PROFILE)!.priceDelayLabel).toBeNull();
  });

  it("carries each branch's own tier, reading an unrecognised one as opaque", () => {
    const summary = projOracle({
      ...BOLD_LIKE_PROFILE,
      branches: [{ ...WETH_BRANCH, tier: "single-source-or-laggy" }, { ...WSTETH_BRANCH, tier: "bespoke-tier" }],
    })!;
    expect(summary.branches.map((e) => e.tier)).toEqual(["single-source-or-laggy", "opaque-or-unknown"]);
    expect(summary.branches[0]!.collateralParameters[0]).toMatchObject({ maxLtvPct: 90.9 });
    expect(summary.branches[1]!.collateralParameters[0]).toMatchObject({ maxLtvPct: null });
  });

  it("reads a missing or unrecognised tier as opaque / unknown instead of crashing", () => {
    const summary = projOracle({ summary: "Tier not recorded in this fixture.", branches: [{ ...WETH_BRANCH, tier: undefined }] })!;
    expect([summary.tier, summary.tierLabel, summary.branches[0]!.tierLabel]).toEqual(["opaque-or-unknown", "Opaque / unknown", "Opaque / unknown"]);
    expect(findSummaryBudgetViolations(summary.verdict!)).toEqual([]);
    expect(projOracle({ ...BOLD_LIKE_PROFILE, tier: "bespoke-tier" })!.tierLabel).toBe("Opaque / unknown");
  });

  it("tolerates a single-path profile with no branches", () => {
    const s = projOracle({ tier: "privileged-internal-pricing", summary: "Internal exchange-rate accounting only." })!;
    expect({
      branchCount: s.branchCount, providers: s.providers, feeds: s.feeds, maxStalenessLabel: s.maxStalenessLabel,
      worstMaxLtvPct: s.worstMaxLtvPct, maxLiquidationDelayLabel: s.maxLiquidationDelayLabel,
      confidenceLabel: s.confidenceLabel, reviewedAt: s.reviewedAt,
    }).toEqual({
      branchCount: 0, providers: [], feeds: [], maxStalenessLabel: null,
      worstMaxLtvPct: null, maxLiquidationDelayLabel: null, confidenceLabel: null, reviewedAt: null,
    });
    expect(findSummaryBudgetViolations(s.verdict!)).toEqual([]);
  });

  it("presents a not-applicable liquidation review as neutral and unscored, carrying the reviewer's reason", () => {
    const summary = projOracle({
      tier: "oracleless", summary: "No liquidation oracle is needed.",
      branchApplicability: branchApp("not-applicable", "This asset has no price-sensitive liquidation path.", { reviewedAt: "2026-08-11" }),
    });
    expect(summary).toMatchObject({
      notApplicable: true, notApplicableRationale: "This asset has no price-sensitive liquidation path.",
      verdict: null, tierToneClass: SEVERITY_TONE_CLASS.neutral.pill,
    });
  });

  it("rounds collateral-parameter percentage labels while keeping the numeric worst-case fields exact", () => {
    const summary = projOracle({
      ...BOLD_LIKE_PROFILE,
      branches: [{ ...WETH_BRANCH, collateralParameters: [{ asset: "WETH", maximumLtvPct: 66.6667, minimumCollateralRatioPct: 110 }] }],
    })!;
    expect(summary.branches[0]!.collateralParameters[0]).toMatchObject({ maxLtvLabel: "66.67%", minCrLabel: "110%" });
    expect(summary.worstMaxLtvPct).toBe(66.6667);
  });
});

describe("dedupeOracleFeeds", () => {
  const feed = (overrides: Partial<OracleBranchClientRow["feeds"][number]> = {}) => ({
    key: "k", provider: "Chainlink", path: "ETH / USD push oracle", chain: "ethereum",
    chainLabel: "Ethereum", heartbeatLabel: "1h", stalenessLabel: "1d", ...overrides,
  });
  const branch = (label: string, feeds: OracleBranchClientRow["feeds"]) =>
    ({ id: label, label, feeds }) as unknown as OracleBranchClientRow;

  it("prints a feed shared by several branches once, naming every branch that reads it", () => {
    const rows = dedupeOracleFeeds([
      branch("WETH branch", [feed()]),
      branch("wstETH branch", [feed({ path: "stETH / USD push oracle" }), feed()]),
      branch("rETH branch", [feed()]),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.branchLabels).toEqual(["WETH branch", "wstETH branch", "rETH branch"]);
    expect(rows[1]!.branchLabels).toEqual(["wstETH branch"]);
  });

  it("keeps feeds apart when their timings differ", () => {
    expect(dedupeOracleFeeds([branch("A", [feed()]), branch("B", [feed({ heartbeatLabel: "1d" })])])).toHaveLength(2);
  });
});

describe("oracle tier ladder", () => {
  const quality = V9_CANDIDATE_POLICY_V1.policy.semantic.control.oracleTierQuality;

  it("bands every published tier once, in ascending policy quality, tied tiers together", () => {
    const banded = ORACLE_TIER_POLICY_BANDS.flatMap((band) => band.tiers);
    expect([...banded].sort()).toEqual([...ORACLE_RISK_TIER_VALUES].sort());
    for (const band of ORACLE_TIER_POLICY_BANDS) {
      for (const tier of band.tiers) {
        expect(band.quality).toBe(tier === "opaque-or-unknown"
          ? V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.control.U
          : quality[tier]);
      }
    }
    const qualities = ORACLE_TIER_POLICY_BANDS.map((band) => band.quality);
    expect(qualities).toEqual([...new Set(qualities)].sort((a, b) => a - b));
  });

  it("lights the band holding the tier and names its tied siblings", () => {
    const ladder = resolveOracleTierLadder("single-source-or-laggy")!;
    expect(ladder.position).toBe(1);
    expect(ladder.bands).toHaveLength(ORACLE_TIER_POLICY_BANDS.length);
    expect(ladder.tiedTierLabels).toEqual(["Privileged internal pricing"]);
    expect(resolveOracleTierLadder("oracleless")!.position).toBe(ORACLE_TIER_POLICY_BANDS.length);
    expect(resolveOracleTierLadder("redundant-with-failover")!.tiedTierLabels).toEqual([]);
  });

  it("gives unknown topology its own neutral U band without implying a C classification", () => {
    const ladder = resolveOracleTierLadder("opaque-or-unknown")!;
    expect(ladder.position).toBe(2);
    const lit = ladder.bands.find((band) => band.key === ladder.activeKey)!;
    expect(lit.fillClass).toBe(SEVERITY_TONE_CLASS.neutral.bar);
    expect(lit.fillClass).not.toBe(SEVERITY_TONE_CLASS.ok.bar);
    expect(lit.label).toContain("U 60; cause unavailable");
    expect(lit.shortLabel).toBe("Unknown (U 60)");
    expect(ladder.tiedTierLabels).toEqual([]);
  });

  it("draws no ladder for a value outside the published tiers", () => {
    expect(resolveOracleTierLadder("bespoke-tier")).toBeNull();
  });
});

function route(chain: string, overrides: Partial<BridgeRouteDeployment> = {}): BridgeRouteDeployment {
  return {
    id: `${chain}:0x${chain.padEnd(40, "0").slice(0, 40)}`, destinationChain: chain, contractAddress: "0x0",
    protocol: "Issuer native", issuanceModel: "native-issuance", routeClass: "native",
    riskTier: "single-chain-or-native", semantics: "native-mint", scope: "canonical", reviewDisposition: "reviewed",
    ...overrides,
  } as BridgeRouteDeployment;
}

const representation = (chain: string, riskTier: BridgeRouteRiskTier, overrides: Partial<BridgeRouteDeployment> = {}) =>
  route(chain, { canonicalChain: "ethereum", protocol: "Bridge", issuanceModel: "bridge-representation", routeClass: "third-party", riskTier, semantics: "lock-mint", scope: "peripheral", ...overrides });

function bridgeCoin(tier: BridgeRouteRiskTier, routes: BridgeRouteDeployment[]): StablecoinMeta {
  const bridgeRouteRisk = {
    tier, summary: "Reviewed bridge routes for the fixture asset.", reviewedAt: "2026-08-16",
    reviewer: "fixture", confidence: "verified", sources: [{ label: "Docs", url: "https://example.com" }], routes,
  } as BridgeRouteRiskProfile;
  return { id: "fixture", bridgeRouteRisk } as StablecoinMeta;
}

const TIER_RANK = (tier: BridgeRouteRiskTier) => BRIDGE_ROUTE_RISK_TIER_VALUES.indexOf(tier);
const EURC_ROUTES = [
  ...["ethereum", "base", "avalanche", "worldchain", "stellar", "solana", "cronos", "arc", "plasma"].map((c) => route(c)),
  representation("polygon", "external-validated-network", { routeClass: "canonical" }),
  representation("sonic", "external-validated-network", { routeClass: "canonical" }),
  representation("tempo", "external-lock-mint"),
  representation("cardano", "external-validated-network"),
];

describe("projectBridgeRouteRiskClientSummary", () => {
  it("reports the weakest reviewed route apart from the authored tier", () => {
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("single-chain-or-native", EURC_ROUTES))!;
    expect([summary.routeCount, summary.chainCount, summary.authoredTier]).toEqual([13, 13, "single-chain-or-native"]);
    for (const row of summary.routes.filter((c) => !c.unresolved)) {
      expect(TIER_RANK(row.tierKey)).toBeLessThanOrEqual(TIER_RANK(summary.weakestRouteTier!));
    }
    expect(summary.weakestRouteTier).toBe("external-lock-mint");
    expect(summary.homeChainId).toBe("ethereum");
    expect(expandBridgeRoutes(summary)[0]!.chainId).toBe("ethereum");
  });

  it("counts third-party routes from the same tiers the legend draws, whatever the route class", () => {
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("single-chain-or-native", EURC_ROUTES))!;
    const thirdPartyByTier = Object.entries(summary.tierCounts)
      .filter(([tier]) => BRIDGE_THIRD_PARTY_TIERS[tier as BridgeRouteRiskTier])
      .reduce((sum, [, count]) => sum + (count ?? 0), 0);
    expect(summary.thirdPartyRouteCount).toBe(thirdPartyByTier);
    expect(summary.thirdPartyRouteCount).toBe(4);
  });

  it("keeps the authored tier when the reviewer judged worse than the route inventory", () => {
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("opaque-or-unknown", [route("solana")]))!;
    expect([summary.authoredTier, summary.weakestRouteTier]).toEqual(["opaque-or-unknown", "single-chain-or-native"]);
  });

  it("does not let an unresolved route stand in for a reviewed tier or a tier count", () => {
    const unresolved = representation("linea", "opaque-or-unknown", {
      routeClass: "unknown", issuanceModel: "unknown", semantics: "unknown", scope: "unknown", reviewDisposition: "unresolved",
    });
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("issuer-native-burn-mint", [
      route("ethereum", { riskTier: "issuer-native-burn-mint" }), unresolved,
    ]))!;
    expect(summary.weakestRouteTier).toBe("issuer-native-burn-mint");
    expect(summary.unresolvedRouteCount).toBe(1);
    expect(summary.tierCounts["opaque-or-unknown"]).toBeUndefined();
    expect(expandBridgeRoutes(summary).find((row) => row.chainId === "linea")?.reviewed).toBe(false);
  });

  it("caps the route list, reports the remainder, and keeps every tier and the unresolved routes represented", () => {
    const chains = Array.from({ length: 60 }, (_, i) => `chain${i}`);
    const routes = [
      route("ethereum"),
      ...chains.slice(0, 55).map((c) => representation(c, "external-lock-mint")),
      ...chains.slice(55, 58).map((c) => representation(c, "opaque-or-unknown", { routeClass: "canonical" })),
      ...chains.slice(58).map((c) => representation(c, "opaque-or-unknown", { reviewDisposition: "unresolved" })),
    ];
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("external-lock-mint", routes))!;
    expect(summary.routes).toHaveLength(BRIDGE_ROUTE_PROJECTION_LIMIT);
    expect(summary.routesTruncated).toBe(routes.length - BRIDGE_ROUTE_PROJECTION_LIMIT);
    expect(new Set(summary.routes.map((row) => row.tierKey))).toEqual(new Set(["single-chain-or-native", "external-lock-mint", "opaque-or-unknown"]));
    expect(summary.routes.some((row) => row.unresolved)).toBe(true);
    expect(summary.routes.some((row) => !row.unresolved && row.tierKey === "opaque-or-unknown")).toBe(true);
    expect(summary.tierCounts["external-lock-mint"]).toBe(55);
    expect(expandBridgeRoutes(summary)[0]!.chainId).toBe("ethereum");
  });

  it("serializes only what the client cannot derive, omitting defaults instead of writing null", () => {
    const arbitrum = representation("arbitrum", "external-lock-mint", { failureDomainKeys: ["protocol:layerzero-v2"] });
    const unresolved = representation("linea", "opaque-or-unknown", { reviewDisposition: "unresolved" });
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("external-lock-mint", [route("ethereum"), arbitrum, unresolved]))!;
    expect(summary.routes).toEqual([
      { key: route("ethereum").id, tierKey: "single-chain-or-native" },
      { key: arbitrum.id, tierKey: "external-lock-mint", protocolKey: "layerzero-v2", bridged: true },
      { key: unresolved.id, tierKey: "opaque-or-unknown", bridged: true, unresolved: true },
    ]);
  });

  it("returns null without a bridge review", () => {
    expect(projectBridgeRouteRiskClientSummary({ id: "none" } as StablecoinMeta)).toBeNull();
  });

  it("projects direct bridge protocol entity links and protocolEntityByKey while omitting unresolved strings", () => {
    const arbitrum = representation("arbitrum", "external-lock-mint", {
      protocol: "LayerZero OFT",
      failureDomainKeys: ["protocol:layerzero-v2"],
    });
    const base = representation("base", "external-lock-mint", {
      protocol: "Unresolved Custom Bridge",
      failureDomainKeys: ["protocol:custom-bridge"],
    });
    const summary = projectBridgeRouteRiskClientSummary(
      bridgeCoin("external-lock-mint", [route("ethereum"), arbitrum, base]),
      {
        resolveEntity: (raw) =>
          raw === "LayerZero OFT" || raw === "layerzero-v2"
            ? { id: "layerzero", displayName: "LayerZero" }
            : undefined,
      },
    )!;
    expect(summary.protocolEntities).toEqual([{ label: "LayerZero", entityId: "layerzero" }]);
    expect(summary.protocolEntityByKey).toEqual({ "layerzero-v2": "layerzero" });
  });
});

describe("expandBridgeRoute", () => {
  it("derives the chain from the key prefix, the labels from the registries, and defaults for omitted fields", () => {
    expect(expandBridgeRoute({ key: "arbitrum:0xa", tierKey: "single-chain-or-native" }, 2)).toEqual({
      key: "arbitrum:0xa", chainId: "arbitrum", chainLabel: "Arbitrum", tierKey: "single-chain-or-native",
      tierLabel: "Native", bridged: false, protocolLabel: null, protocolKey: null, reviewed: true, controlComponentKey: null,
    });
    expect(expandBridgeRoute({ key: "new-chain:0xn", tierKey: "opaque-or-unknown", bridged: true, unresolved: true }, 2))
      .toMatchObject({ chainId: "new-chain", chainLabel: "New Chain", bridged: true, reviewed: false });
  });
});

describe("bindBridgeRouteControlComponents", () => {
  const arbitrum = representation("arbitrum", "external-lock-mint", {
    id: "arbitrum:0x5D3A1Ff2b6BAb83b63cd9AD0787074081a52ef34", failureDomainKeys: ["protocol:layerzero-v2"],
  });
  const components = [
    { key: "oracle", kind: "oracle" },
    { key: "bridge:arbitrum:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34:bridge-meta:usde-ethena:9f1a66795ef323ffda68", kind: "bridge" },
    { key: "bridge:native", kind: "bridge" },
  ];

  it("joins a route to its bridge component through the normalized deployment key", () => {
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("external-lock-mint", [route("ethereum"), arbitrum]))!;
    const bound = bindBridgeRouteControlComponents(summary, components);
    expect(bound.find((row) => row.chainId === "arbitrum")).toMatchObject({ controlComponentKey: components[1]!.key, protocolKey: "layerzero-v2" });
    expect(bound.find((row) => row.chainId === "ethereum")?.controlComponentKey).toBeNull();
  });

  it("leaves every route unbound before the card arrives", () => {
    const summary = projectBridgeRouteRiskClientSummary(bridgeCoin("external-lock-mint", [arbitrum]))!;
    expect(bindBridgeRouteControlComponents(summary, null)).toEqual(expandBridgeRoutes(summary));
    expect(bindBridgeRouteControlComponents(summary, null).every((row) => row.controlComponentKey === null)).toBe(true);
  });
});

describe("Blacklistability evidence", () => {
  const FREEZABLE_REVIEW = {
    reviewedStatus: true,
    sources: [{ label: "Verified USDT source", url: "https://example.com/usdt" }],
    evidence: "The canonical implementation exposes owner-only addBlackList and destroyBlackFunds.",
    reviewer: "Codex C01 control/access review", reviewedAt: "2026-08-08",
  };
  const projBlacklist = (overrides: Record<string, unknown>, registry?: ReadonlyMap<string, StablecoinMeta>) =>
    projectBlacklistabilityClientSummary({ id: "test-coin", ...overrides } as unknown as StablecoinMeta, registry);
  const regOf = (id: string, name: string) => new Map([[id, { id, name } as unknown as StablecoinMeta]]);

  describe("projectBlacklistabilityClientSummary", () => {
    it.each([
      ["without a review", {}],
      ["for a malformed review object", { blacklistabilityReview: { sentinel: true } }],
      ["for a string review value", { blacklistabilityReview: "freezable" }],
      ["when status is out of vocabulary", { blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "maybe" } }],
      ["without evidence prose", { blacklistabilityReview: { ...FREEZABLE_REVIEW, evidence: "   " } }],
    ])("returns null %s", (_label, overrides) => {
      expect(projBlacklist(overrides)).toBeNull();
    });

    it.each([
      [true, "freezable", "Freezable", "state-warn", "can freeze or seize"],
      [false, "not-freezable", "Not freezable", "state-positive", "no issuer freeze"],
      ["possible", "possible", "Restrictable", "state-warn", null],
    ] as const)("projects reviewedStatus=%s", (reviewedStatus, status, statusLabel, tone, notePart) => {
      const s = projBlacklist({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus } })!;
      expect([s.status, s.statusLabel]).toEqual([status, statusLabel]);
      expect(s.statusToneClass).toContain(tone);
      if (notePart) expect(s.statusNote).toContain(notePart);
      if (reviewedStatus === true) {
        expect({
          evidence: s.evidence, basisLabel: s.basisLabel, sourceFreeRationale: s.sourceFreeRationale,
          upstreamLabel: s.upstreamLabel, sources: s.sources, reviewedAt: s.reviewedAt,
        }).toEqual({
          evidence: FREEZABLE_REVIEW.evidence, basisLabel: "Sourced review", sourceFreeRationale: null,
          upstreamLabel: null, sources: FREEZABLE_REVIEW.sources, reviewedAt: "2026-08-08",
        });
      }
    });

    it.each([
      ["resolved variant upstream", { blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" }, variantOf: "usdc-circle" }, regOf("usdc-circle", "USD Coin"), "USD Coin", "USD Coin", null, true],
      ["untracked parent omits coin id", { blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" }, variantOf: "usdc-circle" }, new Map(), null, null, "usdc-circle", false],
      ["mint-authority inheritedFrom upstream", { blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" }, mintAuthority: { inheritedFrom: "usdt-tether" } }, regOf("usdt-tether", "Tether"), "Tether", null, null, false],
      ["inherited with no named parent", { blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" } }, undefined, null, "upstream in the assets", null, false],
      ["non-inherited ignores variantOf", { blacklistabilityReview: FREEZABLE_REVIEW, variantOf: "usdc-circle" }, undefined, null, null, null, false],
    ])("resolves upstream label: %s", (_label, overrides, registry, upstreamLabel, noteContains, noteExcludes, checkFull) => {
      const s = projBlacklist(overrides, registry)!;
      expect(s.upstreamLabel).toBe(upstreamLabel);
      if (noteContains) expect(s.statusNote).toContain(noteContains);
      if (noteExcludes) expect(s.statusNote).not.toContain(noteExcludes);
      if (checkFull) {
        expect([s.status, s.statusLabel]).toEqual(["inherited", "Upstream freeze risk"]);
        expect(s.statusToneClass).toContain("state-warn");
      }
    });

    it.each([
      ["rationale-only when source-free", {
        reviewedStatus: true,
        sourceFreeRationale: "Resolved from Pharos stablecoin metadata; no manual override source is attached.",
        evidence: "Centralized bank-issued fiat-referenced payment token under CBUAE oversight.",
        reviewer: "Pharos pre-launch addition", reviewedAt: "2026-06-13",
      }, "Rationale only", "no manual override source"],
      ["unsourced without sources or rationale", { ...FREEZABLE_REVIEW, sources: undefined }, "Unsourced", null],
    ])("reports basisLabel as %s", (_label, review, basisLabel, rationalePart) => {
      const s = projBlacklist({ blacklistabilityReview: review })!;
      expect(s.basisLabel).toBe(basisLabel);
      if (rationalePart) {
        expect(s.sourceFreeRationale).toContain(rationalePart);
        expect(s.sources).toEqual([]);
      }
    });

    it("drops malformed source entries and a non-string reviewed date", () => {
      const s = projBlacklist({
        blacklistabilityReview: {
          ...FREEZABLE_REVIEW,
          sources: [{ label: "No url" }, "https://example.com/bare", { label: "Kept", url: "https://example.com/kept" }],
          reviewedAt: 20260808,
        },
      })!;
      expect(s.sources).toEqual([{ label: "Kept", url: "https://example.com/kept" }]);
      expect(s.reviewedAt).toBeNull();
    });
  });
});

type ContractDeployment = NonNullable<StablecoinMeta["contracts"]>[number];
const deployment = (chain: string, address: string, decimals: number | null = 18): ContractDeployment =>
  ({ chain, address, decimals }) as ContractDeployment;

describe("buildContractDeploymentParts", () => {
  it("keeps the existing summary source output unchanged", () => {
    const contracts = (["ethereum", "arbitrum", "base", "optimism", "polygon", "base"] as const)
      .map((chain, i) => deployment(chain, addr(String(i + 1))));
    expect(buildContractDeploymentParts(contracts)).toMatchObject({
      count: 6, chainNames: ["Ethereum", "Arbitrum", "Base", "Optimism"], remaining: 2, deploymentLabel: "deployments",
    });
    expect(buildContractDeploymentParts(contracts).sample).toHaveLength(4);
  });

  it("labels a single deployment singularly and treats absent contracts as empty", () => {
    expect(buildContractDeploymentParts([deployment("ethereum", addr("1"))])).toMatchObject({ count: 1, remaining: 0, deploymentLabel: "deployment" });
    expect(buildContractDeploymentParts(undefined)).toMatchObject({ count: 0, chainNames: [], remaining: 0 });
  });
});
