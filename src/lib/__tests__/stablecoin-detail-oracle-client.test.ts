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

function coinWith(oracleRisk: unknown, extra: Record<string, unknown> = {}): StablecoinMeta {
  return { id: "test-coin", symbol: "TEST", oracleRisk, ...extra } as unknown as StablecoinMeta;
}

const BOLD_LIKE_PROFILE: OracleRiskProfile = {
  tier: "redundant-with-failover",
  summary: "External feeds with response validation, last-good-price handling, and per-branch shutdown.",
  branchModel: "multi-branch",
  confidence: "verified",
  reviewedAt: "2026-07-13",
  sources: [{ label: "Liquity V2 contracts", url: "https://example.com/contracts" }],
  branches: [
    {
      id: "weth",
      label: "WETH branch",
      tier: "redundant-with-failover",
      summary: "WETH collateral uses external feeds with last-good-price fallback.",
      debtSharePct: 72,
      feeds: [
        { provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatSec: 3600, stalenessBoundSec: 86400 },
      ],
      collateralParameters: [
        { asset: "WETH", maximumLtvPct: 90.9, minimumCollateralRatioPct: 110, shutdownCollateralRatioPct: 150 },
      ],
      liquidationMechanism: "Immediate Stability Pool offset.",
      liquidationDelaySec: 0,
      backstop: "Dedicated Stability Pool per branch.",
      sources: [{ label: "Liquity V2 docs", url: "https://example.com/docs" }],
    },
    {
      id: "wsteth",
      label: "wstETH branch",
      tier: "redundant-with-failover",
      summary: "Composed stETH/ETH and ETH/USD feeds.",
      debtSharePct: 28,
      collateralParameters: [{ asset: "wstETH", minimumCollateralRatioPct: 120 }],
    },
  ],
};

describe("formatOracleDurationSec", () => {
  it("formats durations at natural units", () => {
    expect(formatOracleDurationSec(0)).toBe("None");
    expect(formatOracleDurationSec(45)).toBe("45s");
    expect(formatOracleDurationSec(300)).toBe("5m");
    expect(formatOracleDurationSec(3600)).toBe("1h");
    expect(formatOracleDurationSec(86400)).toBe("1d");
    expect(formatOracleDurationSec(null)).toBeNull();
    expect(formatOracleDurationSec(undefined)).toBeNull();
  });
});

describe("projectOracleRiskClientSummary", () => {
  it("uses explicit pricing paths rather than an aggregate no-oracle disposition to identify borrower risk", () => {
    const summary = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branchModel: "single-path",
      branches: undefined,
      branchApplicability: {
        disposition: "not-applicable", reviewedAt: "2026-10-01", reviewer: "test",
        rationale: "Aggregate disposition must not override explicit pricing paths.",
        sources: [{ label: "Docs", url: "https://example.com/docs" }],
      },
      paths: [{
        id: "market", chain: "ethereum", address: "0x1111111111111111111111111111111111111111",
        pricingAuthority: "external-price", branchId: "weth",
        applicability: {
          disposition: "branches-required", reviewedAt: "2026-10-01", reviewer: "test", confidence: "verified",
          rationale: "This exact market consumes borrower collateral prices.",
          sources: [{ label: "Market source", url: "https://example.com/market" }],
        },
      }],
    }));
    expect(summary!.role).toBe("collateral-pricing");
    expect(summary!.sources).toContainEqual({ label: "Market source", url: "https://example.com/market" });
  });

  it("returns null without an oracle risk profile", () => {
    expect(projectOracleRiskClientSummary(coinWith(undefined))).toBeNull();
  });

  it("titles the two price-authority roles apart and frames the verdict by who reads the price", () => {
    const collateral = projectOracleRiskClientSummary(
      coinWith({ ...BOLD_LIKE_PROFILE, role: "collateral-pricing" }),
    );
    expect(collateral!.role).toBe("collateral-pricing");
    expect(collateral!.title).toBe("Collateral pricing & liquidation");
    expect(collateral!.verdict).toContain("collateral");

    const feed = projectOracleRiskClientSummary(coinWith({ ...BOLD_LIKE_PROFILE, role: "coin-price-feed" }));
    expect(feed!.role).toBe("coin-price-feed");
    expect(feed!.title).toBe("Price feed");
    expect(feed!.verdict).toContain("TEST");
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
    const branched = projectOracleRiskClientSummary(
      coinWith({
        ...BOLD_LIKE_PROFILE,
        branchApplicability: {
          disposition: "branches-required",
          reviewedAt: "2026-07-13",
          reviewer: "test",
          rationale: "Borrower collateral branches reviewed.",
          sources: [{ label: "docs", url: "https://example.com/docs" }],
        },
      }),
    );
    expect(branched!.role).toBe("collateral-pricing");

    // Unresolved branch applicability on a crypto-backed CDP still prices collateral.
    const unresolvedCdp = projectOracleRiskClientSummary(
      coinWith({ tier: "standard-external", summary: "Vaults receive collateral prices from a median feed." }, {
        mechanismArchetype: "cdp",
        flags: { backing: "crypto-backed" },
      }),
    );
    expect(unresolvedCdp!.role).toBe("collateral-pricing");

    const notApplicable = projectOracleRiskClientSummary(
      coinWith(
        {
          tier: "oracleless",
          summary: "No borrower debt market prices collateral for liquidation.",
          branchApplicability: {
            disposition: "not-applicable",
            reviewedAt: "2026-07-13",
            reviewer: "test",
            rationale: "No borrower liquidation market exists.",
            sources: [{ label: "docs", url: "https://example.com/docs" }],
          },
        },
        { mechanismArchetype: "cdp", flags: { backing: "crypto-backed" } },
      ),
    );
    expect(notApplicable!.role).toBe("coin-price-feed");
  });

  it("projects branches, feeds, parameters, and aggregates", () => {
    const summary = projectOracleRiskClientSummary(coinWith(BOLD_LIKE_PROFILE));
    expect(summary).not.toBeNull();
    expect(summary!.tierLabel).toBe("Redundant + failover");
    expect(summary!.notApplicable).toBe(false);
    expect(summary!.branchCount).toBe(2);
    expect(summary!.feedCount).toBe(1);
    expect(summary!.providers).toEqual(["Chainlink"]);
    expect(summary!.feeds[0]).toMatchObject({ chainLabel: "Ethereum", branchLabels: ["WETH branch"] });
    expect(summary!.maxStalenessLabel).toBe("1d");
    expect(summary!.worstMaxLtvPct).toBe(90.9);
    expect(summary!.worstMinCrPct).toBe(110);
    expect(summary!.maxLiquidationDelayLabel).toBe("None");
    const weth = summary!.branches[0]!;
    expect(weth.debtSharePct).toBe(72);
    expect(weth.feeds[0]).toMatchObject({
      provider: "Chainlink",
      path: "ETH/USD",
      chain: "ethereum",
      heartbeatLabel: "1h",
      stalenessLabel: "1d",
    });
    expect(weth.collateralParameters[0]).toMatchObject({
      asset: "WETH",
      maxLtvLabel: "90.9%",
      minCrLabel: "110%",
      shutdownCrLabel: "150%",
      minCrPct: 110,
      shutdownCrPct: 150,
    });
    // A branch that reviews no shutdown ratio carries a null figure, never zero.
    expect(summary!.branches[1]!.collateralParameters[0]).toMatchObject({ minCrPct: 120, shutdownCrPct: null });
    expect(weth.liquidationDelayLabel).toBe("None");
    // top-level + branch sources merged, deduped by url
    expect(summary!.sources.map((source) => source.url)).toEqual([
      "https://example.com/contracts",
      "https://example.com/docs",
    ]);
  });

  it("aggregates the worst later branch instead of the first", () => {
    const summary = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...BOLD_LIKE_PROFILE.branches![0], liquidationDelaySec: 60,
          collateralParameters: [{ asset: "WETH", maximumLtvPct: 75, minimumCollateralRatioPct: 140 }] },
        { ...BOLD_LIKE_PROFILE.branches![1], liquidationDelaySec: 3600,
          collateralParameters: [{ asset: "wstETH", maximumLtvPct: 90, minimumCollateralRatioPct: 110 }] },
      ],
    }));
    expect(summary).toMatchObject({ worstMaxLtvPct: 90, worstMinCrPct: 110, maxLiquidationDelayLabel: "1h" });
  });

  it("omits zero feed timings but preserves instant liquidation", () => {
    const summary = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branches: [{ ...BOLD_LIKE_PROFILE.branches![0],
        feeds: [{ provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatSec: 0, stalenessBoundSec: 0 }],
        liquidationDelaySec: 0,
      }],
    }));
    expect(summary!.branches[0].feeds[0]).toMatchObject({ heartbeatLabel: null, stalenessLabel: null });
    expect(summary!.branches[0].liquidationDelayLabel).toBe("None");
    expect(summary!.maxLiquidationDelayLabel).toBe("None");
  });

  it("omits the aggregate delay when a reviewed branch has no bounded wait", () => {
    const summary = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...BOLD_LIKE_PROFILE.branches![0], debtSharePct: 25, liquidationState: "callable", liquidationDelaySec: 0 },
        { ...BOLD_LIKE_PROFILE.branches![1], debtSharePct: 75, liquidationState: "uncallable" },
      ],
    }));
    // The uncallable branch cannot carry a delay, so the observed zero is not
    // the profile's maximum wait (R1: unavailable is not zero).
    expect(summary!.branches[1].liquidationDelayLabel).toBe("uncallable (reviewed)");
    expect(summary!.maxLiquidationDelayLabel).toBeNull();

    const unknown = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...BOLD_LIKE_PROFILE.branches![0], liquidationState: "unknown" },
        { ...BOLD_LIKE_PROFILE.branches![1], liquidationDelaySec: 3600 },
      ],
    }));
    expect(unknown!.maxLiquidationDelayLabel).toBeNull();
  });

  it("separates the oracle's own price delay from the liquidation delay", () => {
    const osm = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      tier: "medianized-with-delay",
      branches: [{
        ...BOLD_LIKE_PROFILE.branches![0],
        tier: "medianized-with-delay",
        feeds: [{ provider: "Sky whitelisted oracle set", path: "Median -> OSM -> Spot -> Vat", chain: "ethereum" }],
        liquidationDelaySec: 0,
      }],
    }));
    expect(osm).toMatchObject({ priceDelayLabel: "OSM", maxLiquidationDelayLabel: "None" });
    expect(osm!.verdict).toContain("price delay");

    const median = projectOracleRiskClientSummary(coinWith({
      tier: "medianized-with-delay",
      summary: "Witness median over a history window.",
    }));
    expect(median!.priceDelayLabel).toBe("Yes");

    const partial = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...BOLD_LIKE_PROFILE.branches![0], tier: "medianized-with-delay" },
        BOLD_LIKE_PROFILE.branches![1],
      ],
    }));
    expect(partial!.priceDelayLabel).toBe("1 of 2 branches");

    expect(projectOracleRiskClientSummary(coinWith(BOLD_LIKE_PROFILE))!.priceDelayLabel).toBeNull();
  });

  it("carries each branch's own tier, reading an unrecognised one as opaque", () => {
    const summary = projectOracleRiskClientSummary(coinWith({
      ...BOLD_LIKE_PROFILE,
      branches: [
        { ...BOLD_LIKE_PROFILE.branches![0], tier: "single-source-or-laggy" },
        { ...BOLD_LIKE_PROFILE.branches![1], tier: "bespoke-tier" },
      ],
    }));
    expect(summary!.branches.map((entry) => entry.tier)).toEqual(["single-source-or-laggy", "opaque-or-unknown"]);
    expect(summary!.branches[0]!.collateralParameters[0]).toMatchObject({ maxLtvPct: 90.9 });
    expect(summary!.branches[1]!.collateralParameters[0]).toMatchObject({ maxLtvPct: null });
  });

  it("reads a missing or unrecognised tier as opaque / unknown instead of crashing", () => {
    const summary = projectOracleRiskClientSummary(coinWith({
      summary: "Tier not recorded in this fixture.",
      branches: [{ ...BOLD_LIKE_PROFILE.branches![0], tier: undefined }],
    }));
    expect(summary!.tier).toBe("opaque-or-unknown");
    expect(summary!.tierLabel).toBe("Opaque / unknown");
    expect(summary!.branches[0]!.tierLabel).toBe("Opaque / unknown");
    expect(findSummaryBudgetViolations(summary!.verdict!)).toEqual([]);

    const bespoke = projectOracleRiskClientSummary(coinWith({ ...BOLD_LIKE_PROFILE, tier: "bespoke-tier" }));
    expect(bespoke!.tierLabel).toBe("Opaque / unknown");
  });

  it("tolerates a single-path profile with no branches", () => {
    const summary = projectOracleRiskClientSummary(
      coinWith({ tier: "privileged-internal-pricing", summary: "Internal exchange-rate accounting only." }),
    );
    expect(summary!.branchCount).toBe(0);
    expect(summary!.providers).toEqual([]);
    expect(summary!.feeds).toEqual([]);
    expect(summary!.maxStalenessLabel).toBeNull();
    expect(summary!.worstMaxLtvPct).toBeNull();
    expect(summary!.maxLiquidationDelayLabel).toBeNull();
    expect(summary!.confidenceLabel).toBeNull();
    expect(summary!.reviewedAt).toBeNull();
    expect(findSummaryBudgetViolations(summary!.verdict!)).toEqual([]);
  });

  it("presents a not-applicable liquidation review as neutral and unscored, carrying the reviewer's reason", () => {
    const summary = projectOracleRiskClientSummary(
      coinWith({
        tier: "oracleless",
        summary: "No liquidation oracle is needed.",
        branchApplicability: {
          disposition: "not-applicable",
          reviewedAt: "2026-08-11",
          reviewer: "test",
          rationale: "This asset has no price-sensitive liquidation path.",
          sources: [{ label: "Docs", url: "https://example.com/docs" }],
        },
      }),
    );

    expect(summary).toMatchObject({
      notApplicable: true,
      notApplicableRationale: "This asset has no price-sensitive liquidation path.",
      verdict: null,
      tierToneClass: SEVERITY_TONE_CLASS.neutral.pill,
    });
  });

  it("rounds collateral-parameter percentage labels while keeping the numeric worst-case fields exact", () => {
    const summary = projectOracleRiskClientSummary(
      coinWith({
        ...BOLD_LIKE_PROFILE,
        branches: [
          {
            ...BOLD_LIKE_PROFILE.branches![0]!,
            collateralParameters: [
              { asset: "WETH", maximumLtvPct: 66.6667, minimumCollateralRatioPct: 110 },
            ],
          },
        ],
      }),
    );
    expect(summary!.branches[0]!.collateralParameters[0]).toMatchObject({
      maxLtvLabel: "66.67%",
      minCrLabel: "110%",
    });
    expect(summary!.worstMaxLtvPct).toBe(66.6667);
  });

});

describe("dedupeOracleFeeds", () => {
  const feed = (overrides: Partial<OracleBranchClientRow["feeds"][number]> = {}) => ({
    key: "k",
    provider: "Chainlink",
    path: "ETH / USD push oracle",
    chain: "ethereum",
    chainLabel: "Ethereum",
    heartbeatLabel: "1h",
    stalenessLabel: "1d",
    ...overrides,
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
    const rows = dedupeOracleFeeds([branch("A", [feed()]), branch("B", [feed({ heartbeatLabel: "1d" })])]);
    expect(rows).toHaveLength(2);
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
    id: `${chain}:0x${chain.padEnd(40, "0").slice(0, 40)}`,
    destinationChain: chain,
    contractAddress: "0x0",
    protocol: "Issuer native",
    issuanceModel: "native-issuance",
    routeClass: "native",
    riskTier: "single-chain-or-native",
    semantics: "native-mint",
    scope: "canonical",
    reviewDisposition: "reviewed",
    ...overrides,
  } as BridgeRouteDeployment;
}

function representation(chain: string, riskTier: BridgeRouteRiskTier, overrides: Partial<BridgeRouteDeployment> = {}) {
  return route(chain, {
    canonicalChain: "ethereum",
    protocol: "Bridge",
    issuanceModel: "bridge-representation",
    routeClass: "third-party",
    riskTier,
    semantics: "lock-mint",
    scope: "peripheral",
    ...overrides,
  });
}

function coin(tier: BridgeRouteRiskTier, routes: BridgeRouteDeployment[]): StablecoinMeta {
  const bridgeRouteRisk = {
    tier,
    summary: "Reviewed bridge routes for the fixture asset.",
    reviewedAt: "2026-08-16",
    reviewer: "fixture",
    confidence: "verified",
    sources: [{ label: "Docs", url: "https://example.com" }],
    routes,
  } as BridgeRouteRiskProfile;
  return { id: "fixture", bridgeRouteRisk } as StablecoinMeta;
}

const TIER_RANK = (tier: BridgeRouteRiskTier) => BRIDGE_ROUTE_RISK_TIER_VALUES.indexOf(tier);

// EURC shape: authored single-chain/native over 9 native chains plus 4 reviewed
// peripheral representations: 3 behind an external validator network (2 of them
// canonical by route class) and 1 external lock & mint.
const EURC_ROUTES = [
  ...["ethereum", "base", "avalanche", "worldchain", "stellar", "solana", "cronos", "arc", "plasma"].map((chain) => route(chain)),
  representation("polygon", "external-validated-network", { routeClass: "canonical" }),
  representation("sonic", "external-validated-network", { routeClass: "canonical" }),
  representation("tempo", "external-lock-mint"),
  representation("cardano", "external-validated-network"),
];

describe("projectBridgeRouteRiskClientSummary", () => {
  it("reports the weakest reviewed route apart from the authored tier", () => {
    const summary = projectBridgeRouteRiskClientSummary(coin("single-chain-or-native", EURC_ROUTES))!;
    expect(summary.routeCount).toBe(13);
    expect(summary.chainCount).toBe(13);
    expect(summary.authoredTier).toBe("single-chain-or-native");
    for (const row of summary.routes.filter((candidate) => !candidate.unresolved)) {
      expect(TIER_RANK(row.tierKey)).toBeLessThanOrEqual(TIER_RANK(summary.weakestRouteTier!));
    }
    expect(summary.weakestRouteTier).toBe("external-lock-mint");
    expect(summary.homeChainId).toBe("ethereum");
    expect(expandBridgeRoutes(summary)[0]!.chainId).toBe("ethereum");
  });

  it("counts third-party routes from the same tiers the legend draws, whatever the route class", () => {
    const summary = projectBridgeRouteRiskClientSummary(coin("single-chain-or-native", EURC_ROUTES))!;
    const thirdPartyByTier = Object.entries(summary.tierCounts)
      .filter(([tier]) => BRIDGE_THIRD_PARTY_TIERS[tier as BridgeRouteRiskTier])
      .reduce((sum, [, count]) => sum + (count ?? 0), 0);
    expect(summary.thirdPartyRouteCount).toBe(thirdPartyByTier);
    expect(summary.thirdPartyRouteCount).toBe(4);
  });

  it("keeps the authored tier when the reviewer judged worse than the route inventory", () => {
    const summary = projectBridgeRouteRiskClientSummary(coin("opaque-or-unknown", [route("solana")]))!;
    expect(summary.authoredTier).toBe("opaque-or-unknown");
    expect(summary.weakestRouteTier).toBe("single-chain-or-native");
  });

  it("does not let an unresolved route stand in for a reviewed tier or a tier count", () => {
    const unresolved = representation("linea", "opaque-or-unknown", {
      routeClass: "unknown", issuanceModel: "unknown", semantics: "unknown", scope: "unknown", reviewDisposition: "unresolved",
    });
    const summary = projectBridgeRouteRiskClientSummary(coin("issuer-native-burn-mint", [
      route("ethereum", { riskTier: "issuer-native-burn-mint" }),
      unresolved,
    ]))!;
    expect(summary.weakestRouteTier).toBe("issuer-native-burn-mint");
    expect(summary.unresolvedRouteCount).toBe(1);
    expect(summary.tierCounts["opaque-or-unknown"]).toBeUndefined();
    expect(expandBridgeRoutes(summary).find((row) => row.chainId === "linea")?.reviewed).toBe(false);
  });

  it("caps the route list, reports the remainder, and keeps every tier and the unresolved routes represented", () => {
    const chains = Array.from({ length: 60 }, (_, index) => `chain${index}`);
    const routes = [
      route("ethereum"),
      ...chains.slice(0, 55).map((chain) => representation(chain, "external-lock-mint")),
      ...chains.slice(55, 58).map((chain) => representation(chain, "opaque-or-unknown", { routeClass: "canonical" })),
      ...chains.slice(58).map((chain) => representation(chain, "opaque-or-unknown", { reviewDisposition: "unresolved" })),
    ];
    const summary = projectBridgeRouteRiskClientSummary(coin("external-lock-mint", routes))!;
    expect(summary.routes).toHaveLength(BRIDGE_ROUTE_PROJECTION_LIMIT);
    expect(summary.routesTruncated).toBe(routes.length - BRIDGE_ROUTE_PROJECTION_LIMIT);
    expect(new Set(summary.routes.map((row) => row.tierKey))).toEqual(
      new Set(["single-chain-or-native", "external-lock-mint", "opaque-or-unknown"]),
    );
    expect(summary.routes.some((row) => row.unresolved)).toBe(true);
    expect(summary.routes.some((row) => !row.unresolved && row.tierKey === "opaque-or-unknown")).toBe(true);
    expect(summary.tierCounts["external-lock-mint"]).toBe(55);
    expect(expandBridgeRoutes(summary)[0]!.chainId).toBe("ethereum");
  });

  it("serializes only what the client cannot derive, omitting defaults instead of writing null", () => {
    const arbitrum = representation("arbitrum", "external-lock-mint", { failureDomainKeys: ["protocol:layerzero-v2"] });
    const unresolved = representation("linea", "opaque-or-unknown", { reviewDisposition: "unresolved" });
    const summary = projectBridgeRouteRiskClientSummary(coin("external-lock-mint", [route("ethereum"), arbitrum, unresolved]))!;
    expect(summary.routes).toEqual([
      { key: route("ethereum").id, tierKey: "single-chain-or-native" },
      { key: arbitrum.id, tierKey: "external-lock-mint", protocolKey: "layerzero-v2", bridged: true },
      { key: unresolved.id, tierKey: "opaque-or-unknown", bridged: true, unresolved: true },
    ]);
  });

  it("returns null without a bridge review", () => {
    expect(projectBridgeRouteRiskClientSummary({ id: "none" } as StablecoinMeta)).toBeNull();
  });
});

describe("expandBridgeRoute", () => {
  it("derives the chain from the key prefix, the labels from the registries, and defaults for omitted fields", () => {
    expect(expandBridgeRoute({ key: "arbitrum:0xa", tierKey: "single-chain-or-native" }, 2)).toEqual({
      key: "arbitrum:0xa",
      chainId: "arbitrum",
      chainLabel: "Arbitrum",
      tierKey: "single-chain-or-native",
      tierLabel: "Native",
      bridged: false,
      protocolLabel: null,
      protocolKey: null,
      reviewed: true,
      controlComponentKey: null,
    });
    expect(expandBridgeRoute({ key: "new-chain:0xn", tierKey: "opaque-or-unknown", bridged: true, unresolved: true }, 2))
      .toMatchObject({ chainId: "new-chain", chainLabel: "New Chain", bridged: true, reviewed: false });
  });
});

describe("bindBridgeRouteControlComponents", () => {
  // Component keys copied from the live USDe card: `bridge:<deployment>:<control>`.
  const arbitrum = representation("arbitrum", "external-lock-mint", {
    id: "arbitrum:0x5D3A1Ff2b6BAb83b63cd9AD0787074081a52ef34",
    failureDomainKeys: ["protocol:layerzero-v2"],
  });
  const components = [
    { key: "oracle", kind: "oracle" },
    { key: "bridge:arbitrum:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34:bridge-meta:usde-ethena:9f1a66795ef323ffda68", kind: "bridge" },
    { key: "bridge:native", kind: "bridge" },
  ];

  it("joins a route to its bridge component through the normalized deployment key", () => {
    const summary = projectBridgeRouteRiskClientSummary(coin("external-lock-mint", [route("ethereum"), arbitrum]))!;
    const bound = bindBridgeRouteControlComponents(summary, components);
    expect(bound.find((row) => row.chainId === "arbitrum")).toMatchObject({
      controlComponentKey: components[1]!.key,
      protocolKey: "layerzero-v2",
    });
    expect(bound.find((row) => row.chainId === "ethereum")?.controlComponentKey).toBeNull();
  });

  it("leaves every route unbound before the card arrives", () => {
    const summary = projectBridgeRouteRiskClientSummary(coin("external-lock-mint", [arbitrum]))!;
    expect(bindBridgeRouteControlComponents(summary, null)).toEqual(expandBridgeRoutes(summary));
    expect(bindBridgeRouteControlComponents(summary, null).every((row) => row.controlComponentKey === null)).toBe(true);
  });
});

describe("Blacklistability evidence", () => {
  function coinWith(overrides: Record<string, unknown>): StablecoinMeta {
    return { id: "test-coin", ...overrides } as unknown as StablecoinMeta;
  }

  const FREEZABLE_REVIEW = {
    reviewedStatus: true,
    sources: [{ label: "Verified USDT source", url: "https://example.com/usdt" }],
    evidence: "The canonical implementation exposes owner-only addBlackList and destroyBlackFunds.",
    reviewer: "Codex C01 control/access review",
    reviewedAt: "2026-08-08",
  };

  describe("projectBlacklistabilityClientSummary", () => {
    it("returns null without a review", () => {
      expect(projectBlacklistabilityClientSummary(coinWith({}))).toBeNull();
    });

    it("returns null for a malformed review object", () => {
      expect(projectBlacklistabilityClientSummary(coinWith({ blacklistabilityReview: { sentinel: true } }))).toBeNull();
      expect(projectBlacklistabilityClientSummary(coinWith({ blacklistabilityReview: "freezable" }))).toBeNull();
    });

    it("returns null when the status is out of the reviewed vocabulary", () => {
      expect(
        projectBlacklistabilityClientSummary(
          coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "maybe" } }),
        ),
      ).toBeNull();
    });

    it("returns null without evidence prose", () => {
      expect(
        projectBlacklistabilityClientSummary(
          coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, evidence: "   " } }),
        ),
      ).toBeNull();
    });

    it("projects a freezable review with its sources and reviewed date", () => {
      const summary = projectBlacklistabilityClientSummary(coinWith({ blacklistabilityReview: FREEZABLE_REVIEW }));
      expect(summary).not.toBeNull();
      expect(summary!.status).toBe("freezable");
      expect(summary!.statusLabel).toBe("Freezable");
      expect(summary!.statusToneClass).toContain("state-warn");
      expect(summary!.statusNote).toContain("can freeze or seize");
      expect(summary!.evidence).toBe(FREEZABLE_REVIEW.evidence);
      expect(summary!.basisLabel).toBe("Sourced review");
      expect(summary!.sourceFreeRationale).toBeNull();
      expect(summary!.upstreamLabel).toBeNull();
      expect(summary!.sources).toEqual([{ label: "Verified USDT source", url: "https://example.com/usdt" }]);
      expect(summary!.reviewedAt).toBe("2026-08-08");
    });

    it("projects a not-freezable review with the emerald tone", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: false } }),
      );
      expect(summary!.status).toBe("not-freezable");
      expect(summary!.statusLabel).toBe("Not freezable");
      expect(summary!.statusToneClass).toContain("state-positive");
      expect(summary!.statusNote).toContain("no issuer freeze");
    });

    it("projects a possible review with the amber tone", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "possible" } }),
      );
      expect(summary!.status).toBe("possible");
      // One freeze vocabulary with the Freeze & seizure module.
      expect(summary!.statusLabel).toBe("Restrictable");
      expect(summary!.statusToneClass).toContain("state-warn");
    });

    it("names the upstream coin for an inherited review when the registry resolves it", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" }, variantOf: "usdc-circle" }),
        new Map([["usdc-circle", { id: "usdc-circle", name: "USD Coin" } as unknown as StablecoinMeta]]),
      );
      expect(summary!.status).toBe("inherited");
      expect(summary!.statusLabel).toBe("Upstream freeze risk");
      // Every exposed freeze state is amber; only "Not freezable" is green.
      expect(summary!.statusToneClass).toContain("state-warn");
      expect(summary!.upstreamLabel).toBe("USD Coin");
      expect(summary!.statusNote).toContain("USD Coin");
    });

    it("names no upstream when the parent is untracked, rather than printing its coin id", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" }, variantOf: "usdc-circle" }),
        new Map(),
      );
      expect(summary!.status).toBe("inherited");
      expect(summary!.upstreamLabel).toBeNull();
      expect(summary!.statusNote).not.toContain("usdc-circle");
    });

    it("reads the upstream from the mint-authority review when there is no variant edge", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({
          blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" },
          mintAuthority: { inheritedFrom: "usdt-tether" },
        }),
        new Map([["usdt-tether", { id: "usdt-tether", name: "Tether" } as unknown as StablecoinMeta]]),
      );
      expect(summary!.upstreamLabel).toBe("Tether");
    });

    it("keeps the upstream null for an inherited review with no named parent", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, reviewedStatus: "inherited" } }),
      );
      expect(summary!.upstreamLabel).toBeNull();
      expect(summary!.statusNote).toContain("upstream in the assets");
    });

    it("does not resolve an upstream for a non-inherited status", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: FREEZABLE_REVIEW, variantOf: "usdc-circle" }),
      );
      expect(summary!.upstreamLabel).toBeNull();
    });

    it("reports a source-free review as rationale-only", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({
          blacklistabilityReview: {
            reviewedStatus: true,
            sourceFreeRationale: "Resolved from Pharos stablecoin metadata; no manual override source is attached.",
            evidence: "Centralized bank-issued fiat-referenced payment token under CBUAE oversight.",
            reviewer: "Pharos pre-launch addition",
            reviewedAt: "2026-06-13",
          },
        }),
      );
      expect(summary!.basisLabel).toBe("Rationale only");
      expect(summary!.sourceFreeRationale).toContain("no manual override source");
      expect(summary!.sources).toEqual([]);
    });

    it("reports a review with neither sources nor a rationale as unsourced", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({ blacklistabilityReview: { ...FREEZABLE_REVIEW, sources: undefined } }),
      );
      expect(summary!.basisLabel).toBe("Unsourced");
    });

    it("drops malformed source entries and a non-string reviewed date", () => {
      const summary = projectBlacklistabilityClientSummary(
        coinWith({
          blacklistabilityReview: {
            ...FREEZABLE_REVIEW,
            sources: [{ label: "No url" }, "https://example.com/bare", { label: "Kept", url: "https://example.com/kept" }],
            reviewedAt: 20260808,
          },
        }),
      );
      expect(summary!.sources).toEqual([{ label: "Kept", url: "https://example.com/kept" }]);
      expect(summary!.reviewedAt).toBeNull();
    });
  });
});

type ContractDeployment = NonNullable<StablecoinMeta["contracts"]>[number];

function deployment(chain: string, address: string, decimals: number | null = 18): ContractDeployment {
  return { chain, address, decimals } as ContractDeployment;
}

describe("buildContractDeploymentParts", () => {
  it("keeps the existing summary source output unchanged", () => {
    const contracts = [
      deployment("ethereum", "0x1111111111111111111111111111111111111111"),
      deployment("arbitrum", "0x2222222222222222222222222222222222222222"),
      deployment("base", "0x3333333333333333333333333333333333333333"),
      deployment("optimism", "0x4444444444444444444444444444444444444444"),
      deployment("polygon", "0x5555555555555555555555555555555555555555"),
      deployment("base", "0x6666666666666666666666666666666666666666"),
    ];

    expect(buildContractDeploymentParts(contracts)).toMatchObject({
      count: 6,
      chainNames: ["Ethereum", "Arbitrum", "Base", "Optimism"],
      remaining: 2,
      deploymentLabel: "deployments",
    });
    expect(buildContractDeploymentParts(contracts).sample).toHaveLength(4);
  });

  it("labels a single deployment singularly and treats absent contracts as empty", () => {
    const parts = buildContractDeploymentParts([deployment("ethereum", "0x1111111111111111111111111111111111111111")]);
    expect(parts).toMatchObject({ count: 1, remaining: 0, deploymentLabel: "deployment" });
    expect(buildContractDeploymentParts(undefined)).toMatchObject({ count: 0, chainNames: [], remaining: 0 });
  });
});
