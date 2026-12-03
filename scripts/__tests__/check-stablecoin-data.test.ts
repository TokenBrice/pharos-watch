import { describe, expect, it, afterEach, vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { TRACKED_META_BY_ID, TRACKED_STABLECOINS, FROZEN_IDS } from "@shared/lib/stablecoins/registry";
import listingDecisionsAsset from "@shared/data/stablecoins/listing-decisions.json";
import {
  computeLiveReserveConfigFingerprint,
  isReserveSupplyAdmissionBootstrapAuthorized,
} from "@shared/lib/live-reserve-adapters";
import {
  extractAdapterMappedCoinIds,
  getCollidingSymbolContractIssues,
  getCommodityProtocolSlugIssue,
  getContractDeploymentIssues,
  getCrossCoinDeploymentCollisionIssues,
  getCommodityAllocatedPegMatchIssues,
  getDependencyReserveOverlapIssues,
  getRemovedStablecoinRedirectIssues,
  getReservePublicLabelIssues,
  getReserveDependencyTypeLinkIssues,
  getLiveReserveDependencyTypeLinkIssues,
  getListingGovernanceIssues,
  getUnlinkedActiveTokenizedFundWarnings,
  REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS,
  getTerminalLiveReserveConfigIssue,
  getExpiredReserveSupplyAdmissionBootstrapIssue,
  getOverdueListingStatusReviewIssue,
  getPegRuntimeSupportIssue,
} from "../ci/check-stablecoin-data";
import { findBlacklistabilityReviewIssues } from "../lib/blacklistability-review";
import { analyzeOracleRiskCoverage } from "../lib/oracle-risk-coverage";
import { runOracleRiskCoverageCheck } from "../ci/check-oracle-risk-coverage";
import { ESLint } from "eslint";
import { buildMapSummary, projectSafetyMapCoin, radiusForMcap, summarizeMapCoins } from "../maintenance/build-safety-score-map";
import { DigestSafetyMapSummarySchema, parseDigestSafetyMapSummary } from "@shared/types/digest-safety-map-contract";
import { analyzeMechanismArchetypeCoverage } from "../lib/mechanism-archetype-coverage";
import * as comparePages from "../../src/lib/compare-pages";
import { getTrackedAlgorithmicBackingIssue } from "../lib/stablecoin-data-gate-issues";

describe("OTHER promotion gate", () => {
  it.each([
    ["pre-launch", false, null],
    ["active", false, expect.stringContaining("independent same-unit reference")],
    ["active", true, null],
  ] as const)("checks %s OTHER listings with navToken=%s", (status, navToken, expected) => {
    const { flags } = TRACKED_META_BY_ID.get("sekau-allunity")!;
    expect(getPegRuntimeSupportIssue({ status, flags: { ...flags, navToken } })).toEqual(expected);
  });
});

describe("per-coin deployment identity gate", () => {
  it("retains duplicate rejection across primary/traded arrays without folding native identity case", () => {
    const deployment = { chain: "ethereum", address: "0xabcdef0000000000000000000000000000000000", decimals: 6 };
    expect(getContractDeploymentIssues({
      contracts: [deployment],
      tradedContracts: [{ ...deployment, address: "0xABCDEF0000000000000000000000000000000000" }],
    } as StablecoinMeta)).toEqual([expect.stringContaining("tradedContracts[0] duplicates contracts[0]")]);
    expect(getContractDeploymentIssues({
      contracts: [{ chain: "solana", address: "A".repeat(32), decimals: 6 }],
      tradedContracts: [{ chain: "solana", address: "a".repeat(32), decimals: 6 }],
    } as StablecoinMeta)).toEqual([]);
  });

  it("rejects one chain deployment shared by two coins after resolver normalization", () => {
    const coin = (id: string, address: string) => ({ id, contracts: [{ chain: "xrpl", address, decimals: 6 }] }) as StablecoinMeta;
    expect(getCrossCoinDeploymentCollisionIssues([
      coin("a", "USDQ.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs"),
      coin("b", "5553445100000000000000000000000000000000-rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs"),
    ])).toEqual([expect.stringContaining("b and a share the deployment xrpl:")]);
  });
});

describe("overdue listing status review warning", () => {
  const launched = {
    status: "pre-launch" as const,
    launchPhase: "launched" as const,
    listingStatusReview: { changedAt: "2026-10-01", reason: "No admitted price lane yet.", reviewBy: "2026-11-30" },
  };
  const quarantined = { ...launched, status: "quarantined" as const, launchPhase: undefined };
  it("warns from UTC start of reviewBy for launched pre-launch rows", () => {
    expect(getOverdueListingStatusReviewIssue(launched, Date.parse("2026-11-29T23:59:59Z"))).toBeNull();
    expect(getOverdueListingStatusReviewIssue(launched, Date.parse("2026-11-30T00:00:00Z"))).toContain("promote it");
    expect(getOverdueListingStatusReviewIssue({ ...launched, launchPhase: "beta" }, Date.parse("2027-01-01T00:00:00Z"))).toBeNull();
  });
  it("names overdue quarantine reviews independent of adapter configuration", () => {
    expect(getOverdueListingStatusReviewIssue(quarantined, Date.parse("2026-11-29T23:59:59Z"))).toBeNull();
    const issue = getOverdueListingStatusReviewIssue(quarantined, Date.parse("2026-11-30T00:00:00Z"));
    expect(issue).toContain("listingStatusReview.reviewBy 2026-11-30");
    expect(issue).toContain("fresh evidence");
    expect(getOverdueListingStatusReviewIssue(quarantined, Date.parse("2026-12-15T00:00:00Z"))).toContain("2026-11-30");
  });
  it("ignores missing, invalid and future dates and other lifecycle states", () => {
    const now = Date.parse("2027-06-01T00:00:00Z");
    for (const review of [undefined, { ...quarantined.listingStatusReview, reviewBy: undefined }, { ...quarantined.listingStatusReview, reviewBy: "not-a-date" }, { ...quarantined.listingStatusReview, reviewBy: "2027-12-31" }]) {
      expect(getOverdueListingStatusReviewIssue({ ...quarantined, listingStatusReview: review } as never, now)).toBeNull();
    }
    for (const status of ["active", "frozen", "delisted"] as const) {
      expect(getOverdueListingStatusReviewIssue({ ...launched, status } as never, now)).toBeNull();
    }
    expect(getOverdueListingStatusReviewIssue({ ...launched, launchPhase: "pilot" } as never, now)).toBeNull();
  });
  it("does not mutate its input", () => {
    const input = structuredClone(quarantined);
    getOverdueListingStatusReviewIssue(input, Date.parse("2027-06-01T00:00:00Z"));
    expect(input).toEqual(quarantined);
  });
});

describe("colliding symbol contract identity", () => {
  const deployment = { chain: "ethereum", address: "0xabcdef0000000000000000000000000000000000", decimals: 6 };
  const coin = (id: string, symbol: string, overrides: Record<string, unknown> = {}) =>
    ({ id, symbol, ...overrides }) as unknown as StablecoinMeta;

  it("rejects a namesake with neither a contract footprint nor an external provider id", () => {
    expect(getCollidingSymbolContractIssues([
      coin("alpha-usd", "FIX", { contracts: [deployment] }),
      coin("beta-usd", "FIX"),
    ])).toEqual([expect.stringContaining("beta-usd")]);
  });

  it("admits contract, traded-contract and provider-id disambiguation", () => {
    expect(getCollidingSymbolContractIssues([
      coin("alpha-usd", "FIX", { contracts: [deployment] }),
      coin("beta-usd", "FIX", { tradedContracts: [deployment] }),
      coin("gamma-usd", "FIX", { geckoId: "fixture-coin" }),
      coin("delta-usd", "FIX", { cmcSlug: "fixture-coin" }),
    ])).toEqual([]);
    expect(getCollidingSymbolContractIssues([coin("alpha-usd", "FIX"), coin("solo-usd", "SOLO")])).toEqual([]);
  });
});

describe("terminal live-reserve binding gate", () => {
  const config: NonNullable<StablecoinMeta["liveReservesConfig"]> = {
    adapter: "jpmorgan-nav", version: 1, semantics: "single-asset",
    inputs: { primary: { kind: "http-html", url: "https://example.com/nav" } },
  };
  it("rejects an authored bootstrap from UTC start of its review deadline until removed or re-authorized", () => {
    const authorized = { liveReservesConfig: { ...config, bootstrapForSupplyAdmission: { reviewBy: "2026-10-10" } } };
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue(authorized, Date.parse("2026-10-09T23:59:59Z"))).toBeNull();
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue(authorized, Date.parse("2026-10-10T00:00:00Z"))).not.toBeNull();
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue(authorized, Date.parse("2026-10-11T00:00:00Z"))).not.toBeNull();
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue({ liveReservesConfig: config }, Date.parse("2026-10-11T00:00:00Z"))).toBeNull();
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue({
      liveReservesConfig: { ...config, bootstrapForSupplyAdmission: { reviewBy: "2026-11-10" } },
    }, Date.parse("2026-10-11T00:00:00Z"))).toBeNull();
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue({})).toBeNull();
  });
  it("retires an expired bootstrap without reauthorizing recovery or changing reserve identity", () => {
    const expiryMs = Date.parse("2026-10-10T00:00:00Z");
    expect(config.bootstrapForSupplyAdmission).toBeUndefined();
    expect(getExpiredReserveSupplyAdmissionBootstrapIssue({ liveReservesConfig: config }, expiryMs)).toBeNull();
    expect(isReserveSupplyAdmissionBootstrapAuthorized(config, expiryMs - 1)).toBe(false);
    expect(isReserveSupplyAdmissionBootstrapAuthorized(config, expiryMs)).toBe(false);
    expect(computeLiveReserveConfigFingerprint(config)).toBe(computeLiveReserveConfigFingerprint({
      ...config, bootstrapForSupplyAdmission: { reviewBy: "2026-10-10" },
    }));
  });
  it.each(["frozen", "delisted"] as const)("rejects unsuspended %s bindings but retains archived evidence", (status) => {
    expect(getTerminalLiveReserveConfigIssue({ status, liveReservesConfig: config })).not.toBeNull();
    expect(getTerminalLiveReserveConfigIssue({ status })).toBeNull();
    expect(getTerminalLiveReserveConfigIssue({ status, liveReservesConfig: {
      ...config, suspended: { since: "2026-10-07", reason: "operator hold" },
    } })).toBeNull();
  });
  it.each(["active", "quarantined", "pre-launch"] as const)("allows %s research/producer bindings", (status) => {
    expect(getTerminalLiveReserveConfigIssue({ status, liveReservesConfig: config })).toBeNull();
  });
});

describe("authored linked reserve type gate", () => {
  it("rejects a missing type without rejecting typed or unlinked holdings", () => {
    const reserves = [
      { name: "Untyped USDC", pct: 40, risk: "low" as const, coinId: "usdc-circle" },
      { name: "Typed USDT", pct: 40, risk: "low" as const, coinId: "usdt-tether", depType: "collateral" as const },
      { name: "Cash", pct: 20, risk: "low" as const },
    ];
    expect(getReserveDependencyTypeLinkIssues({ reserves })).toHaveLength(1);
    expect(getReserveDependencyTypeLinkIssues({ reserves: [{ ...reserves[0], depType: "collateral" }, ...reserves.slice(1)] })).toEqual([]);
  });

  it("requires reviewed type and identity pairs in nested live declarations", () => {
    expect(getLiveReserveDependencyTypeLinkIssues({ assets: [
      { coinId: "usdc-circle" },
      { coinId: "usdt-tether", depType: "guessed" },
      { depType: "collateral" },
      { coinId: "dai-maker", depType: "mechanism" },
      { name: "Cash" },
    ] })).toEqual([
      "liveReservesConfig.params.assets[0].coinId requires a valid depType declaration",
      "liveReservesConfig.params.assets[1].coinId requires a valid depType declaration",
      "liveReservesConfig.params.assets[2].depType requires a coinId declaration",
    ]);
    expect(getLiveReserveDependencyTypeLinkIssues({
      asset: { coinId: "usdc-circle", depType: "collateral" },
    })).toEqual([]);
  });
});

describe("commodity protocol identity guard", () => {
  const flags = {
    backing: "rwa-backed",
    pegCurrency: "GOLD",
    governance: "centralized",
    yieldBearing: false,
    rwa: true,
    navToken: false,
  } as never;

  it("flags a commodity protocol umbrella slug", () => {
    const issue = getCommodityProtocolSlugIssue({
      id: "vnxau-vnx",
      name: "VNX Gold",
      symbol: "VNXAU",
      flags,
      protocolSlug: "vnx",
    } as never);

    expect(issue).toContain("non-dedicated protocolSlug");
    expect(issue).toContain("vnx");
  });

  it("accepts the dedicated Tether Gold protocol slug", () => {
    expect(getCommodityProtocolSlugIssue({ flags, protocolSlug: "tether-gold" } as never)).toBeNull();
  });
});

describe("stablecoin dependency/reserve source ownership", () => {
  it("allows manual and reserve-derived relationships to coexist when their keys differ", () => {
    expect(
      getDependencyReserveOverlapIssues({
        dependencies: [{ id: "usdc-circle", weight: 0.2, type: "mechanism" }],
        reserves: [
          {
            name: "USDC collateral",
            pct: 100,
            risk: "very-low",
            coinId: "usdc-circle",
            depType: "collateral",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("rejects a relationship duplicated across dependencies and linked reserves", () => {
    expect(
      getDependencyReserveOverlapIssues({
        dependencies: [{ id: "usdc-circle", weight: 1, type: "collateral" }],
        reserves: [
          {
            name: "USDC collateral",
            pct: 100,
            risk: "very-low",
            coinId: "usdc-circle",
            depType: "collateral",
          },
        ],
      }),
    ).toEqual([
      "usdc-circle::collateral is authored in both dependencies and linked reserves; " +
        "keep reserve-backed relationships only in reserves",
    ]);
  });

  it.each(["control-operator", "exit-dependency", "oracle-nav"] as const)(
    "allows a sourced %s anchor alongside the reserve-owned basket",
    (economicRole) => {
      expect(getDependencyReserveOverlapIssues({
        dependencies: [{ id: "usdtb-ethena", weight: 0.001, type: "collateral" }],
        reserves: [{
          name: "USDtb backing", pct: 30, risk: "low", coinId: "usdtb-ethena", depType: "collateral",
        }],
        dependencyReview: {
          reviewedAt: "2026-09-30", reviewer: "Fixture reviewer", confidence: "verified",
          sources: [{ label: "Issuer rails", url: "https://example.com/rails" }],
          rationale: "The role is separate from the backing allocation.",
          relationships: [{
            id: "usdtb-ethena", weight: 0.001, type: "collateral", economicRole,
            reason: "Reviewed distinct role.",
          }],
        },
      })).toEqual([]);
    },
  );

  it("does not exempt an explicitly reviewed default-role collateral duplicate", () => {
    expect(getDependencyReserveOverlapIssues({
      dependencies: [{ id: "usdtb-ethena", weight: 0.001, type: "collateral" }],
      reserves: [{
        name: "USDtb backing", pct: 30, risk: "low", coinId: "usdtb-ethena", depType: "collateral",
      }],
      dependencyReview: {
        reviewedAt: "2026-09-30", reviewer: "Fixture reviewer", confidence: "verified",
        sources: [{ label: "Issuer backing", url: "https://example.com/backing" }],
        rationale: "Redundant backing claim.",
        relationships: [{
          id: "usdtb-ethena", weight: 0.001, type: "collateral", economicRole: "basket-exposure",
          reason: "The reserve already owns this exposure.",
        }],
      },
    })).toEqual([
      "usdtb-ethena::collateral is authored in both dependencies and linked reserves; keep reserve-backed relationships only in reserves",
    ]);
  });
});

describe("commodity-allocated peg-match guard", () => {
  const goldRow = {
    name: "Allocated gold bars",
    pct: 100,
    risk: "very-low",
    assetClass: "commodity-allocated",
  } as never;
  const flagsFor = (pegCurrency: string) =>
    ({ backing: "rwa", pegCurrency, governance: "centralized", yieldBearing: false, rwa: true, navToken: false }) as never;

  it("admits commodity-allocated rows only on metal pegs", () => {
    expect(
      getCommodityAllocatedPegMatchIssues({ flags: flagsFor("GOLD"), reserves: [goldRow] }),
    ).toEqual([]);
    expect(
      getCommodityAllocatedPegMatchIssues({ flags: flagsFor("SILVER"), reserves: [goldRow] }),
    ).toEqual([]);
  });

  it("rejects commodity-allocated rows on non-metal pegs (usdkg class)", () => {
    const issues = getCommodityAllocatedPegMatchIssues({ flags: flagsFor("USD"), reserves: [goldRow] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("commodity-allocated");
    expect(issues[0]).toContain("USD");
  });
});

describe("reserve public-label guard", () => {
  it("keeps reserve names within the Safety Score V9 backing component label limit", () => {
    expect(
      getReservePublicLabelIssues({
        reserves: [
          {
            name: "A".repeat(160),
            pct: 100,
            risk: "low",
          },
        ],
      } as never),
    ).toEqual([]);

    const issues = getReservePublicLabelIssues({
      reserves: [
        {
          name: ` ${"A".repeat(161)} `,
          pct: 100,
          risk: "low",
        },
      ],
    } as never);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("is 161 characters");
    expect(issues[0]).toContain("capped at 160 characters");
  });
});

describe("listing class precedence and unresolved mechanism review", () => {
  const coin: StablecoinMeta = {
    id: "fixture-usd",
    name: "Fixture USD",
    symbol: "FUSD",
    flags: {
      backing: "crypto-backed",
      governance: "centralized-dependent",
      pegCurrency: "USD",
      yieldBearing: false,
      rwa: false,
      navToken: false,
    },
  };
  const decisions = {
    schemaVersion: 1,
    policyVersion: "2.0",
    listingClassById: { "fixture-usd": "review-hold" },
  };
  const review: NonNullable<StablecoinMeta["mechanismArchetypeReview"]> = {
    disposition: "unresolved",
    reviewedAt: "2026-10-03",
    reviewer: "Fixture reviewer",
    rationale: "Exact-token identity and holder claim remain unverified.",
    sources: [{ label: "Issuer disclosure", url: "https://example.com/token" }],
  };

  const decide = (listingClass: string) => ({ ...decisions, listingClassById: { [coin.id]: listingClass } });
  const unresolved = (overrides: Partial<StablecoinMeta> = {}): StablecoinMeta =>
    ({ ...coin, mechanismArchetypeReview: review, ...overrides });
  const invalidHold = 'listing-decisions.json class for "fixture-usd" is review-hold (no valid unresolved mechanism review with null mechanismArchetype); expected core-stablecoin or tokenized-fund';

  it("holds review-hold while a sourced dated review is unresolved, even with navToken set", () => {
    expect(getListingGovernanceIssues([unresolved()], decisions)).toEqual([]);
    expect(getListingGovernanceIssues([
      { ...coin, flags: { ...coin.flags, navToken: true }, mechanismArchetypeReview: review },
    ], decisions)).toEqual([]);
  });

  it.each(["core-stablecoin", "tokenized-fund"])("rejects %s during unresolved review and preserves variant precedence", (listingClass) => {
    expect(getListingGovernanceIssues([unresolved()], decide(listingClass))).toContain(
      `listing-decisions.json class for "fixture-usd" is ${listingClass}; expected review-hold (unresolved mechanism review)`,
    );
    expect(getListingGovernanceIssues([unresolved({ variantOf: "usdc-circle" })], decide(listingClass))).toContain(
      `listing-decisions.json class for "fixture-usd" is ${listingClass}; expected stablecoin-variant (variantOf "usdc-circle")`,
    );
  });

  it("accepts authored core-stablecoin or tokenized-fund regardless of navToken or archetype", () => {
    for (const listingClass of ["core-stablecoin", "tokenized-fund"] as const) {
      expect(getListingGovernanceIssues([
        { ...coin, mechanismArchetype: "tbill", flags: { ...coin.flags, navToken: true } },
      ], decide(listingClass))).toEqual([]);
      expect(getListingGovernanceIssues([
        { ...coin, mechanismArchetype: "rwa-credit-fund", flags: { ...coin.flags, navToken: false } },
      ], decide(listingClass))).toEqual([]);
    }
    expect(getListingGovernanceIssues([coin], decide("stablecoin-variant"))).toEqual([
      'listing-decisions.json class for "fixture-usd" is stablecoin-variant (variantOf is absent); expected core-stablecoin or tokenized-fund',
    ]);
  });

  it("requires authored core-stablecoin or tokenized-fund once the review is resolved without an archetype", () => {
    const resolvedCoin = { ...coin, mechanismArchetypeReview: { ...review, disposition: "resolved" as const } };
    expect(getListingGovernanceIssues([resolvedCoin], decisions)).toEqual([
      invalidHold,
    ]);
    for (const listingClass of ["core-stablecoin", "tokenized-fund"] as const) {
      expect(getListingGovernanceIssues([resolvedCoin], decide(listingClass))).toEqual([]);
    }
  });

  it.each([
    { ...review, reviewedAt: "not-a-date" },
    { ...review, sources: [] },
    { ...review, sources: [{ label: "Invalid source", url: "not-a-url" }] },
  ])("does not hold review-hold on invalid review provenance", (invalidReview) => {
    expect(getListingGovernanceIssues([{ ...coin, mechanismArchetypeReview: invalidReview }], decisions)).toEqual([
      invalidHold,
    ]);
  });

  it("keeps delisting precedence and does not admit active excluded rows through the hold", () => {
    expect(getListingGovernanceIssues([unresolved({ status: "delisted" })], decide("excluded"))).toEqual([]);
    expect(getListingGovernanceIssues([unresolved({ status: "delisted" })], decisions)).toEqual([
      'listing-decisions.json class for "fixture-usd" is review-hold; delisted assets must be excluded',
    ]);
    expect(getListingGovernanceIssues([{
      ...coin, status: "delisted", variantOf: "usdc-circle",
    }], decide("excluded"))).toEqual([]);
    expect(getListingGovernanceIssues([{
      ...coin, status: "delisted", variantOf: "usdc-circle",
    }], decide("stablecoin-variant"))).toEqual([
      'listing-decisions.json class for "fixture-usd" is stablecoin-variant; delisted assets must be excluded',
    ]);
    expect(getListingGovernanceIssues([{
      ...coin, mechanismArchetypeReview: review,
    }], decide("excluded"))).toContain(
      'listing-decisions.json marks non-delisted "fixture-usd" as excluded',
    );
  });

  it("enforces policyVersion 2.0, retired classes, variant/archetype edges, priceBasis/exitMechanism, and ledger coverage", () => {
    expect(getListingGovernanceIssues([coin], {
      ...decisions, policyVersion: "1.0", listingClassById: { [coin.id]: "core-stablecoin" },
    })).toEqual([expect.stringContaining("listing-decisions.json[policyVersion]")]);
    for (const retired of ["cash-equivalent", "stable-value-investment"]) {
      expect(getListingGovernanceIssues([coin], decide(retired))).toEqual([expect.stringContaining("listing-decisions.json[listingClassById.fixture-usd]")]);
    }
    expect(getListingGovernanceIssues([unresolved({ variantOf: "usdc-circle" })], decide("stablecoin-variant"))).toEqual([]);
    expect(getListingGovernanceIssues([unresolved({ variantOf: "usdc-circle" })], decisions)).toEqual([
      'listing-decisions.json class for "fixture-usd" is review-hold; expected stablecoin-variant (variantOf "usdc-circle")',
    ]);
    expect(getListingGovernanceIssues([{ ...coin, mechanismArchetype: "tbill", mechanismArchetypeReview: review }], decisions)).toEqual([
      invalidHold,
    ]);
    expect(getListingGovernanceIssues([{
      ...coin, priceBasis: "contractual-par", exitMechanism: "discretionary",
    }], decide("core-stablecoin"))).toEqual([
      'priceBasis is reserved for sourced delisting records; remove it from "fixture-usd"',
      'exitMechanism is reserved for sourced delisting records; remove it from "fixture-usd"',
    ]);
    expect(getListingGovernanceIssues([{
      ...coin, status: "delisted", priceBasis: "contractual-par", exitMechanism: "discretionary",
    }], decide("excluded"))).toEqual([]);
    expect(getListingGovernanceIssues([coin], {
      ...decisions, listingClassById: { "unknown-id": "core-stablecoin", "xai-silo-finance": "core-stablecoin" },
    })).toEqual([
      'listing-decisions.json references unknown catalog ID "unknown-id"',
      'listing-decisions.json must classify cemetery ID "xai-silo-finance" as excluded',
      'listing-decisions.json is missing catalog ID "fixture-usd"',
    ]);
  });

  it("warns when an active tokenized-fund lacks an active non-fund static linker or reviewed adapter allowance", () => {
    const fund: StablecoinMeta = { ...coin, id: "fund-a", symbol: "FA" };
    const peerFund: StablecoinMeta = { ...coin, id: "fund-b", symbol: "FB", dependencies: [{ id: "fund-a", weight: 1, type: "collateral" }] };
    const delistedLinker: StablecoinMeta = { ...coin, id: "dead-a", symbol: "DA", status: "delisted", dependencies: [{ id: "fund-a", weight: 1, type: "collateral" }] };
    const nonLinkCore: StablecoinMeta = {
      ...coin,
      id: "core-a",
      symbol: "CA",
      reserveReview: {
        reviewedAt: "2026-11-24",
        reviewer: "Fixture",
        confidence: "verified",
        sources: [{ label: "Fixture", url: "https://example.com/reserves" }],
        rationale: "Fixture review",
        compositionBasis: "Fixture basis",
        scope: "full-composition",
        knownUnknownExposure: "None",
        knownUnknownExposurePct: 0,
        nonLinkDispositions: [{ reserveIndex: 0, reserveName: "Fund A", pct: 20, disposition: "basket-needs-split", candidateCoinIds: ["fund-a"], rationale: "unlinked" }],
      },
    };
    const baseDecisions = {
      schemaVersion: 1,
      policyVersion: "2.0",
      listingClassById: { "fund-a": "tokenized-fund", "fund-b": "tokenized-fund", "dead-a": "excluded", "core-a": "core-stablecoin" },
    };

    expect(getUnlinkedActiveTokenizedFundWarnings([fund, peerFund, delistedLinker, nonLinkCore], baseDecisions, {})).toEqual([
      expect.stringContaining('active tokenized-fund "fund-a"'),
      expect.stringContaining('active tokenized-fund "fund-b"'),
    ]);
    expect(getUnlinkedActiveTokenizedFundWarnings([
      fund,
      { ...nonLinkCore, dependencies: [{ id: "fund-a", weight: 0.2, type: "collateral" }] },
    ], baseDecisions, {})).toEqual([]);
    expect(getUnlinkedActiveTokenizedFundWarnings([
      fund,
      { ...nonLinkCore, reserves: [{ name: "Fund A", pct: 50, risk: "low", coinId: "fund-a", depType: "collateral" }] },
    ], baseDecisions, {})).toEqual([]);
    expect(getUnlinkedActiveTokenizedFundWarnings([
      fund,
      {
        ...nonLinkCore,
        dependencyReview: {
          reviewedAt: "2026-11-24", reviewer: "Fixture", confidence: "verified",
          sources: [{ label: "Docs", url: "https://example.com" }], rationale: "Linked.",
          relationships: [{ id: "fund-a", weight: 0.2, type: "collateral", reason: "Reserve." }],
        },
      },
    ], baseDecisions, {})).toEqual([]);
    expect(getUnlinkedActiveTokenizedFundWarnings([{ ...fund, status: "quarantined" }], baseDecisions, {})).toEqual([]);
    const falconLinker: StablecoinMeta = {
      ...coin,
      id: "usdf-falcon",
      symbol: "USDf",
      liveReservesConfig: {
        adapter: "falcon",
        version: 1,
        semantics: "collateral-mix",
        inputs: { primary: { kind: "http-json", url: "https://example.com/falcon" } },
      },
    };
    const falconFundCoins = [
      { ...coin, id: "jaaa-janus-henderson-anemoy", symbol: "JAAA" },
      { ...coin, id: "jtrsy-anemoy", symbol: "JTRSY" },
      falconLinker,
    ];
    const falconDecisions = {
      ...baseDecisions,
      listingClassById: {
        "jaaa-janus-henderson-anemoy": "tokenized-fund",
        "jtrsy-anemoy": "tokenized-fund",
        "usdf-falcon": "core-stablecoin",
      },
    };
    expect(getUnlinkedActiveTokenizedFundWarnings(
      falconFundCoins,
      falconDecisions,
      REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS,
    )).toEqual([]);
    expect(getUnlinkedActiveTokenizedFundWarnings(
      falconFundCoins,
      falconDecisions,
      REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS,
      () => new Set(["jtrsy-anemoy"]),
    )).toEqual([
      expect.stringContaining('active tokenized-fund "jaaa-janus-henderson-anemoy" has a stale reviewed live-adapter link'),
    ]);
    expect(getUnlinkedActiveTokenizedFundWarnings(
      falconFundCoins.slice(0, 2),
      falconDecisions,
      REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS,
    )).toEqual([
      expect.stringContaining('active tokenized-fund "jaaa-janus-henderson-anemoy" has a stale reviewed live-adapter link'),
      expect.stringContaining('active tokenized-fund "jtrsy-anemoy" has a stale reviewed live-adapter link'),
    ]);
  });

  it("binds the reviewed live-adapter-only allowlist to the Falcon adapter map and live catalog", () => {
    const falconRwaCoinIds = extractAdapterMappedCoinIds(
      "worker/src/cron/reserve-adapters/falcon.ts",
      "FALCON_TRACKED_RWA_ASSETS",
    );
    const allowlistedIds = Object.keys(REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS).sort();
    expect(allowlistedIds).toEqual(["jaaa-janus-henderson-anemoy", "jtrsy-anemoy"]);
    for (const [coinId, link] of Object.entries(REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS)) {
      const adapterCoinIds = extractAdapterMappedCoinIds(link.adapterFile, link.mapName);
      expect(adapterCoinIds.has(coinId), `${coinId} must remain mapped in ${link.adapterFile}#${link.mapName}`).toBe(true);
      const linker = TRACKED_META_BY_ID.get(link.linkerCoinId);
      expect(linker?.status ?? "active", `${link.linkerCoinId} must remain active`).toBe("active");
      expect(linker?.liveReservesConfig?.adapter).toBe(link.adapter);
      expect(linker?.liveReservesConfig?.suspended).toBeUndefined();
    }

    const unlinkedWithoutAllowlist = getUnlinkedActiveTokenizedFundWarnings(
      TRACKED_STABLECOINS,
      listingDecisionsAsset,
      {},
    );
    const unlinkedFalconMappedIds = [...falconRwaCoinIds]
      .filter((id) => unlinkedWithoutAllowlist.some((warning) => warning.includes(`"${id}"`)))
      .sort();
    expect(unlinkedFalconMappedIds).toEqual(allowlistedIds);
    expect(getUnlinkedActiveTokenizedFundWarnings(TRACKED_STABLECOINS, listingDecisionsAsset)).toEqual([]);
  });
});

describe("removed-stablecoin redirect guard", () => {
  const removed = [{
    id: "old-coin", name: "Old Coin", symbol: "OLD", pegCurrency: "USD" as const,
    removedAt: "2026-07-19", reason: "no-live-data" as const, cemeteryId: "old-coin",
  }];
  const redirects = (destination = "/cemetery/#old-coin", status = "301") =>
    [`/stablecoin/old-coin ${destination} ${status}`, `/stablecoin/old-coin/* ${destination} ${status}`].join("\n");
  const options = { removed, cemeteryIds: new Set(["old-coin"]) };

  it.each([
    {
      name: "passes a clean redirect pair",
      source: redirects(),
      options,
      expected: [],
    },
    {
      name: "permits Dinari re-admission after its retirement rules and ledger row are removed",
      source: redirects(),
      options: { ...options, trackedIds: new Set(["usd-dinari"]) },
      expected: [],
    },
    {
      name: "flags a missing forward redirect",
      source: `/stablecoin/old-coin/* /cemetery/#old-coin 301`,
      options,
      expected: ["/stablecoin/old-coin: expected a 301 to /cemetery/#old-coin"],
    },
    {
      name: "flags a temporary redirect status",
      source: redirects("/cemetery/#old-coin", "302"),
      options,
      expected: [
        "/stablecoin/old-coin: expected a 301 to /cemetery/#old-coin",
        "/stablecoin/old-coin/*: expected a 301 to /cemetery/#old-coin",
      ],
    },
    {
      name: "flags a wrong destination",
      source: redirects("/stablecoins/usd/"),
      options,
      expected: [
        "/stablecoin/old-coin: expected a 301 to /cemetery/#old-coin",
        "/stablecoin/old-coin/*: expected a 301 to /cemetery/#old-coin",
      ],
    },
    {
      name: "flags reverse drift to an unnamed retired profile",
      source: `${redirects()}\n/stablecoin/ghost-coin /coverage/ 301`,
      options,
      expected: ["/stablecoin/ghost-coin: redirect points at a retired profile the removal list does not name"],
    },
    {
      name: "flags a still-tracked removed stablecoin",
      source: redirects(),
      options: { ...options, trackedIds: new Set(["old-coin"]) },
      expected: ["old-coin: removed stablecoin is still in the tracked registry"],
    },
    {
      name: "fails closed on an empty removal list",
      source: "",
      options: { removed: [] },
      expected: ["removed-stablecoin list is empty, so no retired profile redirect can be verified"],
    },
  ])("$name", ({ source, options: guardOptions, expected }) => {
    expect(getRemovedStablecoinRedirectIssues(source, guardOptions)).toEqual(expected);
  });
});

const baseFlags = {
  backing: "crypto-backed",
  pegCurrency: "USD",
  governance: "decentralized",
  yieldBearing: false,
  rwa: false,
  navToken: false,
} as const;

function makeReview(reviewedStatus: NonNullable<StablecoinMeta["blacklistabilityReview"]>["reviewedStatus"]) {
  return {
    reviewedStatus,
    sourceFreeRationale: "Fixture local metadata rationale.",
    evidence: "Fixture evidence for blacklistability review coverage.",
    reviewer: "Fixture",
    reviewedAt: "2026-05-12",
  };
}

function makeMeta(id: string, overrides: Partial<StablecoinMeta> = {}): StablecoinMeta {
  return {
    id,
    name: id,
    symbol: id.toUpperCase(),
    flags: baseFlags,
    ...overrides,
  };
}

const parentRelationships: Partial<StablecoinMeta>[] = [
  { variantOf: "parent" },
  {
    mintAuthority: {
      mintPath: "wrapped-or-variant-inherited",
      authorityPosture: "none-resolved",
      inheritedFrom: "parent",
      confidence: "verified",
      summary: "Fixture inherits its parent.",
      review: {
        sources: [{ label: "Parent docs", url: "https://example.com/parent" }],
        evidence: "Fixture inherited mint authority.",
        reviewer: "Fixture",
        reviewedAt: "2026-05-12",
      },
    },
  },
];

const unblacklistableParent = () => makeMeta("parent", { blacklistabilityReview: makeReview(false) });

describe("blacklistability review data checks", () => {
  it("requires review coverage", () => {
    const direct = makeMeta("direct", {
      flags: {
        ...baseFlags,
        governance: "centralized",
      },
      blacklistabilityReview: makeReview(true),
    });
    const inherited = makeMeta("inherited", {
      reserves: [{ name: "Direct reserve", pct: 100, risk: "low", coinId: "direct" }],
      blacklistabilityReview: makeReview("inherited"),
    });
    const missing = makeMeta("missing");
    const issues = findBlacklistabilityReviewIssues([direct, inherited, missing]);

    expect(issues).toEqual([
      {
        id: "missing",
        message: "stablecoin requires blacklistabilityReview",
      },
    ]);
  });

  it.each([undefined, []])("requires evidence when sources are %j and rationale is absent", (sources) => {
    const coin = makeMeta("unsupported", {
      blacklistabilityReview: { ...makeReview(false), sources, sourceFreeRationale: undefined },
    });
    expect(findBlacklistabilityReviewIssues([coin])).toEqual([{
      id: "unsupported",
      message: "blacklistabilityReview requires sources or sourceFreeRationale",
    }]);
  });

  it("accepts sourced evidence without a source-free rationale", () => {
    const coin = makeMeta("sourced", {
      blacklistabilityReview: {
        ...makeReview(false),
        sources: [{ label: "Token docs", url: "https://example.com/token" }],
        sourceFreeRationale: undefined,
      },
    });
    expect(findBlacklistabilityReviewIssues([coin])).toEqual([]);
  });

  describe.each(parentRelationships)("declared parent relationship %j", (relationship) => {
    it.each([true, "possible", "inherited"] as const)(
      "rejects a No child when its parent resolves to %s",
      (parentStatus) => {
        const parent = makeMeta("parent", { blacklistabilityReview: makeReview(parentStatus) });
        const child = makeMeta("child", { ...relationship, blacklistabilityReview: makeReview(false) });
        expect(findBlacklistabilityReviewIssues([child, parent])).toEqual([{
          id: "child",
          message: `blacklistabilityReview.reviewedStatus cannot be false while declared parent "parent" resolves to ${String(parentStatus)}`,
        }]);
      },
    );

    it.each([undefined, []])("rejects stale parent-only inheritance with reserves %j", (reserves) => {
      const parent = unblacklistableParent();
      const child = makeMeta("child", {
        ...relationship,
        reserves,
        blacklistabilityReview: makeReview("inherited"),
      });
      expect(findBlacklistabilityReviewIssues([parent, child])).toEqual([{
        id: "child",
        message: "blacklistabilityReview.reviewedStatus inherited has only declared parent(s) resolving to false (parent) and no exposed or custodial reserve candidate",
      }]);
    });

    it("catches the sDOLA pattern even when the false parent is the entire reserve", () => {
      const parent = unblacklistableParent();
      const child = makeMeta("child", {
        ...relationship,
        reserves: [{ name: "Parent claim", pct: 100, risk: "low", coinId: "parent" }],
        blacklistabilityReview: makeReview("inherited"),
      });
      expect(findBlacklistabilityReviewIssues([parent, child])).toEqual([
        expect.objectContaining({ id: "child", message: expect.stringContaining("only declared parent(s)") }),
      ]);
    });

    it.each([false, true, "possible", "inherited"] as const)(
      "accepts a child with reviewed status %s when the parent is exposed unless the child is No",
      (childStatus) => {
        const parent = makeMeta("parent", { blacklistabilityReview: makeReview(true) });
        const child = makeMeta("child", { ...relationship, blacklistabilityReview: makeReview(childStatus) });
        expect(findBlacklistabilityReviewIssues([parent, child])).toHaveLength(childStatus === false ? 1 : 0);
      },
    );

    it.each(["pre-launch", "frozen", "quarantined", "delisted"] as const)(
      "does not apply active consistency checks to %s children",
      (status) => {
        for (const reviewedStatus of [false, "inherited"] as const) {
          const parent = makeMeta("parent", {
            blacklistabilityReview: makeReview(reviewedStatus === false),
          });
          const child = makeMeta("child", {
            ...relationship,
            status,
            blacklistabilityReview: makeReview(reviewedStatus),
          });
          expect(findBlacklistabilityReviewIssues([parent, child])).toEqual([]);
        }
      },
    );
  });

  it.each([true, "possible", "inherited"] as const)(
    "keeps an exposed %s reserve candidate without recomputing the 50%% test",
    (reserveStatus) => {
      const parent = unblacklistableParent();
      const reserve = makeMeta("reserve", { blacklistabilityReview: makeReview(reserveStatus) });
      const child = makeMeta("child", {
        variantOf: parent.id,
        blacklistabilityReview: makeReview("inherited"),
        reserves: [
          { name: "Parent", pct: 99, risk: "low", coinId: parent.id },
          { name: "Other reserve", pct: 1, risk: "low", coinId: reserve.id },
        ],
      });
      expect(findBlacklistabilityReviewIssues([parent, reserve, child])).toEqual([]);
    },
  );

  it.each([
    { blacklistable: true },
    { blacklistabilityExposure: "yes" },
    { blacklistabilityExposure: "upstream" },
    { blacklistabilityExposure: "possible" },
    { assetClass: "cash" },
    { assetClass: "bank-deposit" },
    { assetClass: "treasury-bill" },
    { assetClass: "government-security" },
    { assetClass: "repo" },
    { assetClass: "money-market-fund" },
    { assetClass: "private-credit" },
    { assetClass: "public-credit" },
    { assetClass: "tokenized-security" },
    { assetClass: "fund-share" },
    { assetClass: "commodity-allocated" },
  ] satisfies Partial<NonNullable<StablecoinMeta["reserves"]>[number]>[])(
    "preserves a structured reserve candidate %j",
    (reserveFields) => {
      const parent = unblacklistableParent();
      const child = makeMeta("child", {
        variantOf: parent.id,
        blacklistabilityReview: makeReview("inherited"),
        reserves: [{ name: "Custodial or exposed reserve", pct: 100, risk: "low", ...reserveFields }],
      });
      expect(findBlacklistabilityReviewIssues([parent, child])).toEqual([]);
    },
  );

  it.each([
    { blacklistabilityExposure: "no" },
    { blacklistabilityExposure: "unknown" },
    { assetClass: "cryptoasset" },
    { assetClass: "protocol-position" },
    { coinId: "child" },
    { pct: 0, blacklistabilityExposure: "yes", sourceKey: "fixture:empty" },
  ] satisfies Partial<NonNullable<StablecoinMeta["reserves"]>[number]>[])(
    "does not rescue stale inheritance with a non-exposed reserve %j",
    (reserveFields) => {
      const parent = unblacklistableParent();
      const child = makeMeta("child", {
        variantOf: parent.id,
        blacklistabilityReview: makeReview("inherited"),
        reserves: [{ name: "Non-exposed reserve", pct: 100, risk: "low", ...reserveFields }],
      });
      expect(findBlacklistabilityReviewIssues([parent, child])).toEqual([
        expect.objectContaining({ id: "child", message: expect.stringContaining("no exposed or custodial reserve candidate") }),
      ]);
    },
  );

  it("checks both parent declarations and deduplicates an identical parent", () => {
    const parent = unblacklistableParent();
    const other = makeMeta("other", { blacklistabilityReview: makeReview("possible") });
    const child = makeMeta("child", {
      ...parentRelationships[1],
      variantOf: other.id,
      blacklistabilityReview: makeReview(false),
    });
    expect(findBlacklistabilityReviewIssues([parent, other, child])).toEqual([
      expect.objectContaining({ id: "child", message: expect.stringContaining('"other"') }),
    ]);
    expect(findBlacklistabilityReviewIssues([
      parent,
      other,
      { ...child, blacklistabilityReview: makeReview("inherited") },
    ])).toEqual([]);
    expect(findBlacklistabilityReviewIssues([
      { ...parent, blacklistabilityReview: makeReview(true) },
      { ...child, variantOf: parent.id },
    ])).toHaveLength(1);
  });

  it("accepts a No child of a No parent and does not invent a false status for missing reviews", () => {
    const parent = unblacklistableParent();
    const child = makeMeta("child", { variantOf: parent.id, blacklistabilityReview: makeReview(false) });
    expect(findBlacklistabilityReviewIssues([parent, child])).toEqual([]);
    expect(findBlacklistabilityReviewIssues([
      makeMeta("parent"),
      { ...child, blacklistabilityReview: makeReview("inherited") },
    ])).toEqual([{ id: "parent", message: "stablecoin requires blacklistabilityReview" }]);
  });

  it("leaves reserve-based inheritance without a declared parent to evidence review", () => {
    const coin = makeMeta("reserve-based", { blacklistabilityReview: makeReview("inherited") });
    expect(findBlacklistabilityReviewIssues([coin])).toEqual([]);
  });
});

function makeCoin(overrides: Partial<StablecoinMeta> = {}): StablecoinMeta {
  return {
    id: "test-cdp",
    name: "Test CDP",
    symbol: "TCDP",
    flags: {
      backing: "crypto-backed",
      pegCurrency: "USD",
      governance: "decentralized",
      yieldBearing: false,
      rwa: false,
      navToken: false,
    },
    collateral: "ETH",
    pegMechanism: "CDP",
    mechanismArchetype: "cdp",
    detailProvider: "defillama",
    ...overrides,
  } as StablecoinMeta;
}

type OracleRisk = NonNullable<StablecoinMeta["oracleRisk"]>;
type OracleBranch = NonNullable<OracleRisk["branches"]>[number];

function completeBranch(overrides: Partial<OracleBranch> = {}): OracleBranch {
  return {
    id: "eth", label: "ETH", tier: "standard-external", summary: "ETH branch feed path.",
    feeds: [{ provider: "Chainlink", path: "ETH / USD", chain: "ethereum" }],
    fallbackBehavior: "The branch shuts down and preserves its last good price.",
    observedAt: "2026-07-13",
    collateralParameters: [{ asset: "ETH", minimumCollateralRatioPct: 110 }],
    liquidationMechanism: "Immediate permissionless liquidation against a Stability Pool.",
    liquidationDelaySec: 0,
    backstop: "The Stability Pool offsets debt before same-branch redistribution.",
    shutdownOrBadDebtBehavior: "Branch shutdown prevents new debt while residual bad debt remains with holders.",
    sources: [{ label: "Docs", url: "https://example.com/docs" }],
    ...overrides,
  };
}

function reviewedMultiBranch(overrides: Partial<OracleRisk> = {}): OracleRisk {
  return {
    tier: "standard-external",
    summary: "Multiple collateral markets are reviewed separately.",
    branchApplicability: {
      disposition: "branches-required", reviewedAt: "2026-07-13", reviewer: "test",
      rationale: "Each collateral market has independent oracle and liquidation behavior.",
      sources: [{ label: "Docs", url: "https://example.com/docs" }],
    },
    branchModel: "multi-branch", reviewedAt: "2026-07-13", reviewer: "test", confidence: "verified",
    branches: [completeBranch()],
    ...overrides,
  };
}

function runCoverageCli(coins: readonly StablecoinMeta[], argv: readonly string[] = []) {
  let stdout = "";
  let stderr = "";
  const status = runOracleRiskCoverageCheck(coins, argv, {
    stdout: { write: (value) => (stdout += value) },
    stderr: { write: (value) => (stderr += value) },
  });
  return { status, stdout, stderr };
}

it("enforces missing profiles without an advisory exit-success mode", () => {
  const enforced = runCoverageCli([makeCoin()]);
  expect(enforced.status).toBe(1);
  expect(enforced.stderr).toBe("");
  expect(enforced.stdout).toContain("oracleRisk coverage:");
  expect(enforced.stdout).toContain("test-cdp (TCDP): missing-profile");
});

it.each(["--advisory", "--advisory=true", "--advisory=false"])(
  "rejects retired option %s independently of the coverage census",
  (option) => {
    for (const coins of [[], [makeCoin()], [makeCoin({ oracleRisk: reviewedMultiBranch() })]]) {
      const rejected = runCoverageCli(coins, [option]);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toBe(`Unknown argument: ${option}\n`);
      expect(rejected.stdout).toBe("");
    }
  },
);

it.each([
  { tier: "standard-external", summary: "Missing review provenance." },
  reviewedMultiBranch({ branches: undefined }),
  reviewedMultiBranch({ branches: [completeBranch({ liquidationDelaySec: undefined })] }),
] satisfies OracleRisk[])("blocks structurally incomplete profiles %j", (oracleRisk) => {
  const result = runCoverageCli([makeCoin({ oracleRisk })]);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe("");
});

describe("analyzeOracleRiskCoverage", () => {
  it("does not demand borrower branches from a reviewed allocation-only explicit inventory", () => {
    const profile = reviewedMultiBranch({
      branchModel: "single-path",
      branches: undefined,
      branchApplicability: { ...reviewedMultiBranch().branchApplicability!, disposition: "top-level-only" },
      paths: [{
        id: "allocation", chain: "ethereum", address: "0x1111111111111111111111111111111111111111",
        pricingAuthority: "none",
        applicability: {
          disposition: "not-applicable", reviewedAt: "2026-07-13", reviewer: "test", confidence: "verified",
          rationale: "The exact direct-allocation contract has no price-sensitive authority.",
          sources: [{ label: "Deployed source", url: "https://example.com/allocation" }],
        },
      }],
    });
    const result = analyzeOracleRiskCoverage([makeCoin({ oracleRisk: profile })], { asOf: new Date("2026-08-01T00:00:00Z") });
    expect(result.findings).toEqual([]);
    expect(result.branchNotApplicable).toBe(1);
    expect(result.branchesRequired).toBe(0);
  });

  it("does not inherit an allocation exception for an unreviewed new facilitator", () => {
    const profile = reviewedMultiBranch({
      paths: [{
        id: "market", chain: "ethereum", address: "0x1111111111111111111111111111111111111111",
        pricingAuthority: "external-price", branchId: "eth",
        applicability: {
          disposition: "branches-required", reviewedAt: "2026-07-13", reviewer: "test", confidence: "verified",
          rationale: "The exact lending market consumes collateral prices.",
          sources: [{ label: "Market source", url: "https://example.com/market" }],
        },
      }, {
        id: "new-facilitator", chain: "ethereum", address: "0x2222222222222222222222222222222222222222",
        pricingAuthority: "unknown",
      }],
    });
    const result = analyzeOracleRiskCoverage([makeCoin({ oracleRisk: profile })], { asOf: new Date("2026-08-01T00:00:00Z") });
    expect(result.branchApplicabilityUnresolved).toBe(1);
    expect(result.reviewedBranchApplicability).toBe(0);
    expect(result.findings).toEqual([expect.objectContaining({ kind: "branch-applicability-unresolved" })]);
  });

  it("requires review provenance for complete profiles", () => {
    const result = analyzeOracleRiskCoverage([
      makeCoin({
        oracleRisk: {
          tier: "standard-external",
          summary: "Standard external feeds are documented.",
        },
      }),
    ]);

    expect(result.withOracleRisk).toBe(1);
    expect(result.completeProfiles).toBe(0);
    expect(result.findings).toContainEqual(expect.objectContaining({
      kind: "missing-review-metadata",
      detail: "oracleRisk missing reviewedAt, reviewer, confidence",
    }));
  });

  it("blocks missing branches and incomplete branch evidence for declared multi-branch systems", () => {
    const missingBranches = analyzeOracleRiskCoverage([
      makeCoin({ oracleRisk: reviewedMultiBranch({ branches: undefined }) }),
    ]);
    expect(missingBranches.findings).toEqual([expect.objectContaining({ kind: "missing-branches" })]);

    const incomplete = analyzeOracleRiskCoverage([
      makeCoin({
        oracleRisk: reviewedMultiBranch({
          branches: [{ id: "eth", label: "ETH", tier: "standard-external", summary: "ETH branch feed path." }],
        }),
      }),
    ]);
    expect(incomplete.completeBranches).toBe(0);
    expect(incomplete.findings).toEqual([
      expect.objectContaining({ kind: "missing-branch-evidence", detail: expect.stringContaining("eth branch") }),
    ]);
  });

  it("blocks a missing liquidation delay without schema-backed uncallability", () => {
    const coin = makeCoin({
      oracleRisk: reviewedMultiBranch({ branches: [completeBranch({ liquidationDelaySec: undefined })] }),
    });
    const result = analyzeOracleRiskCoverage([coin], { asOf: new Date("2026-08-01T00:00:00Z") });

    expect(result.completeProfiles).toBe(0);
    expect(result.completeBranches).toBe(0);
    expect(result.findings).toEqual([
      expect.objectContaining({
        kind: "missing-branch-evidence",
        detail: "eth branch missing liquidationDelaySec",
      }),
    ]);
    expect(runCoverageCli([coin]).status).toBe(1);
  });

  it("counts schema-backed uncallable branches as complete without inventing a liquidation delay", () => {
    const coin = makeCoin({
      oracleRisk: reviewedMultiBranch({
        branches: [completeBranch({ liquidationState: "uncallable", liquidationDelaySec: undefined })],
      }),
    });
    const result = analyzeOracleRiskCoverage([coin], { asOf: new Date("2026-08-01T00:00:00Z") });

    expect(result.completeProfiles).toBe(1);
    expect(result.completeBranches).toBe(1);
    expect(result.findings).toEqual([]);
    const cli = runCoverageCli([coin]);
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain("1/1 branches complete");
  });
});

const supplyCases: Array<Record<string, number> | undefined> = [undefined, {}, { peggedUSD: 0 }];

describe("supply publication contracts", () => {
  it.each(supplyCases)("retains an unknown mega-cap without claiming full-cohort supply (%j)", (circulating) => {
    const graded = Array.from({ length: 20 }, (_, index) => projectSafetyMapCoin(
      { id: `coin-${index}`, grade: "A", score: 90 },
      index === 19 && circulating === undefined ? undefined : { symbol: `C${index}`, circulating: index === 19 ? circulating : { peggedUSD: 100 } },
    ));
    const tiers = summarizeMapCoins(graded);
    const summary = buildMapSummary({ date: "2026-10-10", asOfSec: 1791590400, methodologyVersion: "9.0",
      gradedCount: 20, notRatedCount: 0, totalMcap: 1900, graded, tiers, floorMcapByTier: { a: 1, other: 1 } });
    const observed = circulating !== undefined && "peggedUSD" in circulating;
    expect(graded[19].mcap).toBe(observed ? 0 : null);
    expect(radiusForMcap("F", graded[19].mcap, 1, 5)).toBe(5);
    expect(summary.totalMcapUsd).toBe(1900);
    expect(summary.supplyCoverage).toMatchObject({ complete: observed, observedCount: observed ? 20 : 19,
      unavailableCount: observed ? 0 : 1, shareBasis: "known-mapped-supply" });
    expect(summary.supplyCoverage.unavailableById).toEqual(observed ? {} : { "coin-19": circulating === undefined ? "missing-list-row" : "absent" });
    expect(parseDigestSafetyMapSummary(summary, "canonical")?.supplyCoverage).toEqual(summary.supplyCoverage);
    expect(DigestSafetyMapSummarySchema.parse(summary).supplyCoverage).toEqual(summary.supplyCoverage);
  });

  it("bans deleted helpers in imports, aliases, calls and namespace reads across every source root", async () => {
    const eslint = new ESLint({ cache: false, cwd: process.cwd(), overrideConfigFile: "eslint.config.mjs" });
    const deletedHelperForms = [
      'import { getCirculatingRaw as read } from "@shared/lib/supply"; read({});',
      'import * as supply from "@shared/lib/supply"; supply.sumPegBuckets({});',
      'import * as supply from "@shared/lib/supply"; supply["getPrevDayRaw"]({});',
      'const getPrevWeekRaw = () => 0; getPrevWeekRaw();',
    ];
    for (const root of ["src/lib", "shared/lib", "worker/src/cron", "scripts/lib", "functions"]) {
      // The rule is enabled once globally; one violating probe per root proves
      // each config block reaches the rule, and src/lib carries every form.
      for (const source of root === "src/lib" ? deletedHelperForms : deletedHelperForms.slice(0, 1)) {
        const [result] = await eslint.lintText(source, { filePath: `${root}/__supply-probe.ts` });
        expect(result.messages.some((message) => message.ruleId === "pharos/no-zero-coercing-supply-helpers")).toBe(true);
      }
      const [allowed] = await eslint.lintText('import { getCirculatingRawOrNull } from "@shared/lib/supply"; getCirculatingRawOrNull({});', { filePath: `${root}/__supply-probe.ts` });
      expect(allowed.messages.some((message) => message.ruleId === "pharos/no-zero-coercing-supply-helpers")).toBe(false);
    }
  });
});

function coin(id: string, overrides: Partial<StablecoinMeta> = {}): StablecoinMeta {
  return {
    id,
    name: id,
    symbol: id,
    flags: {
      backing: "crypto-backed",
      pegCurrency: "USD",
      governance: "decentralized",
      yieldBearing: false,
      rwa: false,
      navToken: false,
    },
    ...overrides,
  };
}

describe("mechanism archetype coverage", () => {
  it("blocks silent gaps and unreviewed overrides", () => {
    const result = analyzeMechanismArchetypeCoverage([
      coin("gap"),
      coin("override", {
        mechanismArchetype: "tbill",
        archetypeOverride: true,
      }),
    ]);

    expect(result.findings.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: "gap", kind: "missing-unresolved-review" },
      { id: "override", kind: "invalid-override-review" },
    ]);
  });

  it("excludes inactive parents from both totals and inheritance", () => {
    const result = analyzeMechanismArchetypeCoverage([
      coin("parent", { status: "pre-launch", mechanismArchetype: "cdp" }),
      coin("child", { variantOf: "parent", variantKind: "strategy-vault" }),
    ]);
    expect(result).toMatchObject({ active: 1, direct: 0, inherited: 0, reviewedUnresolved: 0, resolved: 0 });
    expect(result.findings.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: "child", kind: "missing-unresolved-review" },
    ]);
  });

  it("does not count a variant's unresolved review when its parent cannot resolve", () => {
    const result = analyzeMechanismArchetypeCoverage([
      coin("parent"),
      coin("child", {
        variantOf: "parent",
        variantKind: "strategy-vault",
        mechanismArchetypeReview: {
          disposition: "unresolved", reviewedAt: "2026-07-13", reviewer: "test",
          rationale: "No classified parent.", sources: [{ label: "Docs", url: "https://example.com" }],
        },
      }),
    ]);
    expect(result).toMatchObject({ active: 2, reviewedUnresolved: 0, resolved: 0 });
    expect(result.findings.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: "child", kind: "missing-classification" },
      { id: "parent", kind: "missing-unresolved-review" },
    ]);
  });

  it("requires a classification with resolved review metadata and accepts a reviewed override", () => {
    const review = {
      disposition: "resolved" as const, reviewedAt: "2026-07-13", reviewer: "test",
      rationale: "Reviewed mechanism.", sources: [{ label: "Docs", url: "https://example.com" }],
    };
    const result = analyzeMechanismArchetypeCoverage([
      coin("gap", { mechanismArchetypeReview: review }),
      coin("override", { mechanismArchetype: "tbill", archetypeOverride: true, mechanismArchetypeReview: review }),
    ]);
    expect(result).toMatchObject({ active: 2, direct: 1, inherited: 0, reviewedUnresolved: 0, resolved: 1 });
    expect(result.findings.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: "gap", kind: "missing-classification" },
    ]);
  });
});

const pairs = comparePages.STATIC_COMPARE_PAIRS as unknown as [string, string][];
const originalPairs = [...pairs];

describe("frozen comparison invariants", () => {
  afterEach(() => {
    pairs.splice(0, pairs.length, ...originalPairs);
    vi.restoreAllMocks();
  });

  it("accepts the production static pairs", () => {
    expect(() => comparePages.assertStaticComparePairs()).not.toThrow();
  });

  it.each(["left", "right"])("rejects a frozen %s member through the production assertion", (side) => {
    const frozenId = [...FROZEN_IDS][0];
    expect(frozenId).toBeDefined();
    pairs.splice(0, pairs.length, side === "left"
      ? [frozenId!, "usdt-tether"]
      : ["usdt-tether", frozenId!]);
    expect(() => comparePages.assertStaticComparePairs()).toThrow("includes frozen stablecoin");
  });

  it.each([
    { pairs: [["usdt-tether", "usdt-tether"]], error: "cannot compare a coin with itself" },
    { pairs: [["usdt-tether", "usdc-circle"], ["usdt-tether", "usdc-circle"]], error: "Duplicate static comparison slug" },
    { pairs: [["usdt-tether", "usdc-circle"], ["usdc-circle", "usdt-tether"]], error: "Duplicate static comparison pair" },
  ])("retains the shared pair validation: $error", (fixture) => {
    pairs.splice(0, pairs.length, ...fixture.pairs as [string, string][]);
    expect(() => comparePages.assertStaticComparePairs()).toThrow(fixture.error);
  });

  it("calls the comparison assertion explicitly from the lifecycle checker", async () => {
    const assertion = vi.spyOn(comparePages, "assertStaticComparePairs");
    vi.spyOn(console, "log").mockImplementation(() => {});
    // Exercise module evaluation after installing the spy; a static import would run the checker too early.
    await import("../ci/check-frozen-invariants");
    expect(assertion).toHaveBeenCalledOnce();
  });
});

describe("stablecoin data gate issues", () => {
  it("blocks tracked stablecoin rows with legacy algorithmic backing", () => {
    expect(getTrackedAlgorithmicBackingIssue({
      flags: {
        backing: "algorithmic",
        governance: "decentralized",
        navToken: false,
        pegCurrency: "USD",
        rwa: false,
        yieldBearing: false,
      },
    })).toContain("flags.backing=algorithmic");
  });

  it("allows tracked rows classified by current backing families", () => {
    expect(getTrackedAlgorithmicBackingIssue({
      flags: {
        backing: "crypto-backed",
        governance: "decentralized",
        navToken: false,
        pegCurrency: "USD",
        rwa: false,
        yieldBearing: false,
      },
    })).toBeNull();
  });
});
