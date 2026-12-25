import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ESLint } from "eslint";
import { V1005ExecutionCertificatesSchema } from "@shared/types/safety-score-v9-control-scope";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { FROZEN_IDS, TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import listingDecisionsAsset from "@shared/data/stablecoins/listing-decisions.json";
import {
  extractAdapterMappedCoinIds, getAboutSourceIssues, getBridgeIssuerSignatureIssues,
  getCollidingSymbolContractIssues, getCommodityAllocatedPegMatchIssues, getCommodityProtocolSlugIssue,
  getContractDeploymentIssues, getCrossCoinDeploymentCollisionIssues, getDependencyReserveOverlapIssues,
  getEditorialCoverageIssues, getListingGovernanceIssues, getLiveReserveDependencyTypeLinkIssues,
  getOverdueListingStatusReviewIssue, getPegRuntimeSupportIssue, getRemovedStablecoinRedirectIssues,
  getReserveDependencyTypeLinkIssues, getReservePublicLabelIssues, getTerminalLiveReserveConfigIssue,
  getUnlinkedActiveTokenizedFundWarnings, getUnsharedBridgeNameIssues, REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS,
} from "../ci/check-stablecoin-data";
import { findBlacklistabilityReviewIssues } from "../lib/blacklistability-review";
import { analyzeOracleRiskCoverage } from "../lib/oracle-risk-coverage";
import { runOracleRiskCoverageCheck } from "../ci/check-oracle-risk-coverage";
import { buildMapSummary, projectSafetyMapCoin, radiusForMcap, summarizeMapCoins } from "../maintenance/build-safety-score-map";
import { DigestSafetyMapSummarySchema, parseDigestSafetyMapSummary } from "@shared/types/digest-safety-map-contract";
import { analyzeMechanismArchetypeCoverage } from "../lib/mechanism-archetype-coverage";
import * as comparePages from "../../src/lib/compare-pages";
import { getTrackedAlgorithmicBackingIssue } from "../lib/stablecoin-data-gate-issues";
import aaveEulerShard from "@shared/data/loan-collateral-exposure/aave-euler-markets.json";
import morphoShard from "@shared/data/loan-collateral-exposure/morpho-vaults.json";
import pendleShard from "@shared/data/loan-collateral-exposure/pendle-tranches.json";
import lenderClassesFile from "@shared/data/safety-score-v9/lender-collateral-classes-v1.json";
import aliasesFile from "@shared/data/entities/aliases.json";
import corporateGroupsFile from "@shared/data/entities/corporate-groups.json";
import entitiesFile from "@shared/data/entities/entities.json";
import nonEntityDispositionsFile from "@shared/data/entities/non-entity-dispositions.json";
import { classifyCustodyShare, createEntityResolver } from "@shared/lib/entities/resolve";
import { LENDER_COLLATERAL_CLASS_VALUES, LoanCollateralExposureShardSchema } from "@shared/types/loan-collateral-exposure";
import { buildClientEntityRegistry } from "../build-data/build-entity-registry";
import { cdpDriftMessages, mintAssuranceViolationMessages, readLiveRatiosFile } from "../ci/check-safety-score-v9-data";
import { evaluateMintAssuranceBaseline, findMintAssuranceContradictions } from "../lib/safety-score-v9-mint-assurance-guard";
import { validateEntityRegistry } from "../ci/check-entity-registry";
import { buildLoanCollateralExposureIndex } from "../build-data/build-loan-collateral-exposure";

const BASE_FLAGS = { backing: "crypto-backed", pegCurrency: "USD", governance: "decentralized", yieldBearing: false, rwa: false, navToken: false } as const;
const flagsWith = (o: Record<string, unknown> = {}) => ({ ...BASE_FLAGS, ...o }) as never;
const makeMeta = (id: string, o: Partial<StablecoinMeta> = {}): StablecoinMeta => ({ id, name: id, symbol: id.toUpperCase(), flags: BASE_FLAGS, ...o });
const ETH_DEPLOY = { chain: "ethereum", address: "0xabcdef0000000000000000000000000000000000", decimals: 6 };

describe("stablecoin data gates", () => {
  it("enforces OTHER promotion, execution certificates, deployments, overdue reviews, symbols, and terminal bindings", () => {
    const { flags } = TRACKED_META_BY_ID.get("sekau-allunity")!;
    for (const [status, navToken, exp] of [["pre-launch", false, null], ["active", false, expect.stringContaining("independent same-unit reference")], ["active", true, null]] as const)
      expect(getPegRuntimeSupportIssue({ status, flags: { ...flags, navToken } })).toEqual(exp);

    const book = TRACKED_META_BY_ID.get("dai-makerdao")!.mintAuthority!.executionCertificates!, ev = book.evidence[0]!;
    for (const sourceLocation of ["agents/read.json", "/agents/read.json"])
      expect(V1005ExecutionCertificatesSchema.safeParse({ ...book, evidence: [{ ...ev, sourceLocation }] }).error?.issues.map((i) => i.path)).toContainEqual(["evidence", 0, "sourceLocation"]);

    expect(getContractDeploymentIssues({ contracts: [ETH_DEPLOY], tradedContracts: [{ ...ETH_DEPLOY, address: "0xABCDEF0000000000000000000000000000000000" }] } as StablecoinMeta)).toEqual([expect.stringContaining("tradedContracts[0] duplicates contracts[0]")]);
    expect(getContractDeploymentIssues({ contracts: [{ chain: "solana", address: "A".repeat(32), decimals: 6 }], tradedContracts: [{ chain: "solana", address: "a".repeat(32), decimals: 6 }] } as StablecoinMeta)).toEqual([]);
    const xrpl = (id: string, address: string) => ({ id, contracts: [{ chain: "xrpl", address, decimals: 6 }] }) as StablecoinMeta;
    expect(getCrossCoinDeploymentCollisionIssues([xrpl("a", "USDQ.rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs"), xrpl("b", "5553445100000000000000000000000000000000-rDk1xiArDMjDqnrR2yWypwQAKg4mKnQYvs")])).toEqual([expect.stringContaining("b and a share the deployment xrpl:")]);

    const launched = { status: "pre-launch" as const, launchPhase: "launched" as const, listingStatusReview: { changedAt: "2026-10-01", reason: "No admitted price lane yet.", reviewBy: "2026-11-30" } };
    const quarantined = { ...launched, status: "quarantined" as const, launchPhase: undefined };
    const t = Date.parse;
    expect([
      getOverdueListingStatusReviewIssue(launched, t("2026-11-29T23:59:59Z")),
      getOverdueListingStatusReviewIssue({ ...launched, launchPhase: "beta" }, t("2027-01-01T00:00:00Z")),
      getOverdueListingStatusReviewIssue(quarantined, t("2026-11-29T23:59:59Z")),
      getOverdueListingStatusReviewIssue({ ...launched, launchPhase: "pilot" } as never, t("2027-06-01T00:00:00Z")),
    ]).toEqual([null, null, null, null]);
    expect(getOverdueListingStatusReviewIssue(launched, t("2026-11-30T00:00:00Z"))).toContain("promote it");
    const qIssue = getOverdueListingStatusReviewIssue(quarantined, t("2026-11-30T00:00:00Z"));
    expect(qIssue).toContain("listingStatusReview.reviewBy 2026-11-30"); expect(qIssue).toContain("fresh evidence");
    expect(getOverdueListingStatusReviewIssue(quarantined, t("2026-12-15T00:00:00Z"))).toContain("2026-11-30");
    for (const review of [undefined, { ...quarantined.listingStatusReview, reviewBy: undefined }, { ...quarantined.listingStatusReview, reviewBy: "not-a-date" }, { ...quarantined.listingStatusReview, reviewBy: "2027-12-31" }])
      expect(getOverdueListingStatusReviewIssue({ ...quarantined, listingStatusReview: review } as never, t("2027-06-01T00:00:00Z"))).toBeNull();
    for (const status of ["active", "frozen", "delisted"] as const) expect(getOverdueListingStatusReviewIssue({ ...launched, status } as never, t("2027-06-01T00:00:00Z"))).toBeNull();
    const snap = structuredClone(quarantined);
    getOverdueListingStatusReviewIssue(snap, t("2026-11-30T00:00:00Z"));
    expect(snap).toEqual(quarantined);

    const sym = (id: string, symbol: string, o: Partial<StablecoinMeta> = {}) => makeMeta(id, { symbol, ...o });
    expect(getCollidingSymbolContractIssues([sym("alpha-usd", "FIX", { contracts: [ETH_DEPLOY] }), sym("beta-usd", "FIX")])).toEqual([expect.stringContaining("beta-usd")]);
    expect(getCollidingSymbolContractIssues([sym("alpha-usd", "FIX", { contracts: [ETH_DEPLOY] }), sym("beta-usd", "FIX", { tradedContracts: [ETH_DEPLOY] }), sym("gamma-usd", "FIX", { geckoId: "fixture-coin" }), sym("delta-usd", "FIX", { cmcSlug: "fixture-coin" })])).toEqual([]);
    expect(getCollidingSymbolContractIssues([sym("alpha-usd", "FIX"), sym("solo-usd", "SOLO")])).toEqual([]);

    const cfg: NonNullable<StablecoinMeta["liveReservesConfig"]> = { adapter: "jpmorgan-nav", version: 1, semantics: "single-asset", inputs: { primary: { kind: "http-html", url: "https://example.com/nav" } } };
    for (const status of ["frozen", "delisted"] as const) {
      expect(getTerminalLiveReserveConfigIssue({ status, liveReservesConfig: cfg })).not.toBeNull();
      expect([getTerminalLiveReserveConfigIssue({ status }), getTerminalLiveReserveConfigIssue({ status, liveReservesConfig: { ...cfg, suspended: { since: "2026-10-07", reason: "hold" } } })]).toEqual([null, null]);
    }
    for (const status of ["active", "quarantined", "pre-launch"] as const) expect(getTerminalLiveReserveConfigIssue({ status, liveReservesConfig: cfg })).toBeNull();
  });

  it("enforces linked reserve types, commodity guards, dependency ownership, bridge names, reserve labels, algorithmic ban, and editorial coverage", () => {
    const res = [{ name: "Untyped USDC", pct: 40, risk: "low" as const, coinId: "usdc-circle" }, { name: "Typed USDT", pct: 40, risk: "low" as const, coinId: "usdt-tether", depType: "collateral" as const }, { name: "Cash", pct: 20, risk: "low" as const }];
    expect(getReserveDependencyTypeLinkIssues({ reserves: res })).toHaveLength(1);
    expect(getReserveDependencyTypeLinkIssues({ reserves: [{ ...res[0], depType: "collateral" }, ...res.slice(1)] })).toEqual([]);
    expect(getLiveReserveDependencyTypeLinkIssues({ assets: [{ coinId: "usdc-circle" }, { coinId: "usdt-tether", depType: "guessed" }, { depType: "collateral" }, { coinId: "dai-maker", depType: "mechanism" }, { name: "Cash" }] })).toEqual([
      "liveReservesConfig.params.assets[0].coinId requires a valid depType declaration",
      "liveReservesConfig.params.assets[1].coinId requires a valid depType declaration",
      "liveReservesConfig.params.assets[2].depType requires a coinId declaration",
    ]);
    expect(getLiveReserveDependencyTypeLinkIssues({ asset: { coinId: "usdc-circle", depType: "collateral" } })).toEqual([]);

    const rwa = (pegCurrency: string) => flagsWith({ backing: "rwa-backed", pegCurrency, governance: "centralized", rwa: true });
    const slugIssue = getCommodityProtocolSlugIssue({ id: "vnxau-vnx", name: "VNX Gold", symbol: "VNXAU", flags: rwa("GOLD"), protocolSlug: "vnx" } as never);
    expect(slugIssue).toContain("non-dedicated protocolSlug"); expect(slugIssue).toContain("vnx");
    expect(getCommodityProtocolSlugIssue({ flags: rwa("GOLD"), protocolSlug: "tether-gold" } as never)).toBeNull();

    const usdcR = [{ name: "USDC collateral", pct: 100, risk: "very-low" as const, coinId: "usdc-circle", depType: "collateral" as const }];
    const usdtb = (economicRole: "control-operator" | "exit-dependency" | "oracle-nav" | "basket-exposure") => ({
      dependencies: [{ id: "usdtb-ethena", weight: 0.001, type: "collateral" as const }],
      reserves: [{ name: "USDtb backing", pct: 30, risk: "low" as const, coinId: "usdtb-ethena", depType: "collateral" as const }],
      dependencyReview: { reviewedAt: "2026-09-30", reviewer: "Fixture", confidence: "verified" as const, sources: [{ label: "Rails", url: "https://example.com/rails" }], rationale: "Reviewed.", relationships: [{ id: "usdtb-ethena", weight: 0.001, type: "collateral" as const, economicRole, reason: "Reviewed." }] },
    });
    expect(getDependencyReserveOverlapIssues({ dependencies: [{ id: "usdc-circle", weight: 0.2, type: "mechanism" }], reserves: usdcR })).toEqual([]);
    expect(getDependencyReserveOverlapIssues({ dependencies: [{ id: "usdc-circle", weight: 1, type: "collateral" }], reserves: usdcR })).toEqual(["usdc-circle::collateral is authored in both dependencies and linked reserves; keep reserve-backed relationships only in reserves"]);
    for (const r of ["control-operator", "exit-dependency", "oracle-nav"] as const) expect(getDependencyReserveOverlapIssues(usdtb(r))).toEqual([]);
    expect(getDependencyReserveOverlapIssues(usdtb("basket-exposure"))).toEqual(["usdtb-ethena::collateral is authored in both dependencies and linked reserves; keep reserve-backed relationships only in reserves"]);

    const goldRow = { name: "Allocated gold bars", pct: 100, risk: "very-low", assetClass: "commodity-allocated" } as never;
    const rwaPeg = (pegCurrency: string) => flagsWith({ backing: "rwa", pegCurrency, governance: "centralized", rwa: true });
    expect([getCommodityAllocatedPegMatchIssues({ flags: rwaPeg("GOLD"), reserves: [goldRow] }), getCommodityAllocatedPegMatchIssues({ flags: rwaPeg("SILVER"), reserves: [goldRow] })]).toEqual([[], []]);
    const usdGold = getCommodityAllocatedPegMatchIssues({ flags: rwaPeg("USD"), reserves: [goldRow] });
    expect([usdGold.length, usdGold[0].includes("commodity-allocated"), usdGold[0].includes("USD")]).toEqual([1, true, true]);

    const usdg = TRACKED_META_BY_ID.get("usdg-paxos")!;
    expect(getBridgeIssuerSignatureIssues([usdg])).toEqual([]);
    expect(getBridgeIssuerSignatureIssues([{ ...usdg, id: "ausd-agora" }])[0]).toContain("names paxos as issuer signer");
    const naming = (...failureDomainKeys: string[]) => getUnsharedBridgeNameIssues([{ id: "x", bridgeRouteRisk: { routes: [{ id: "r", failureDomainKeys }] } } as never]);
    expect(naming("protocol:new-layerzero-rail")[0]).toContain("only as protocol:new-layerzero-rail");
    expect([naming("protocol:new-layerzero-rail", "protocol:layerzero"), naming("protocol:frax-ferry", "ccip-router:base:0x1")]).toEqual([[], []]);

    expect(getReservePublicLabelIssues({ reserves: [{ name: "A".repeat(160), pct: 100, risk: "low" }] } as never)).toEqual([]);
    const lbl = getReservePublicLabelIssues({ reserves: [{ name: ` ${"A".repeat(161)} `, pct: 100, risk: "low" }] } as never);
    expect([lbl.length, lbl[0].includes("is 161 characters"), lbl[0].includes("capped at 160 characters")]).toEqual([1, true, true]);

    expect(getTrackedAlgorithmicBackingIssue({ flags: flagsWith({ backing: "algorithmic" }) })).toContain("flags.backing=algorithmic");
    expect(getTrackedAlgorithmicBackingIssue({ flags: BASE_FLAGS })).toBeNull();

    const edCoin = { id: "new-coin", mintAuthority: {}, proofOfReserves: { type: "independent-audit" } } as StablecoinMeta;
    expect(getEditorialCoverageIssues(edCoin, new Map(), {})).toHaveLength(5);
    expect(getEditorialCoverageIssues({ ...edCoin, status: "frozen" }, new Map(), {})).toEqual([]);
    const parent = TRACKED_META_BY_ID.get("usdc-circle")!;
    expect(getEditorialCoverageIssues({ ...edCoin, oneLiner: "Variant", variantOf: parent.id, mintAuthority: undefined, proofOfReserves: undefined }, TRACKED_META_BY_ID, { [edCoin.id]: { title: "T", text: "Text" } })).toEqual([]);
    expect(getAboutSourceIssues([{ aboutSourceId: "coingecko" }, { nested: { aboutSourceId: "missing-source" } }])).toEqual([expect.stringContaining("missing-source")]);
  });
});

describe("listing class precedence and unresolved mechanism review", () => {
  const coin = makeMeta("fixture-usd", { name: "Fixture USD", symbol: "FUSD", flags: { ...BASE_FLAGS, governance: "centralized-dependent" } });
  const decisions: { schemaVersion: number; policyVersion: string; listingClassById: Record<string, string> } = { schemaVersion: 1, policyVersion: "2.0", listingClassById: { "fixture-usd": "review-hold" } };
  const review: NonNullable<StablecoinMeta["mechanismArchetypeReview"]> = { disposition: "unresolved", reviewedAt: "2026-10-03", reviewer: "Fixture reviewer", rationale: "Exact-token identity and holder claim remain unverified.", sources: [{ label: "Issuer disclosure", url: "https://example.com/token" }] };
  const decide = (c: string) => ({ ...decisions, listingClassById: { [coin.id]: c } });
  const unresolved = (o: Partial<StablecoinMeta> = {}): StablecoinMeta => ({ ...coin, mechanismArchetypeReview: review, ...o });
  const classIs = (rest: string) => `listing-decisions.json class for "fixture-usd" is ${rest}`;
  const invalidHold = classIs("review-hold (no valid unresolved mechanism review with null mechanismArchetype); expected core-stablecoin or tokenized-fund");
  const gov = (c: StablecoinMeta, d = decisions) => getListingGovernanceIssues([c], d);

  it("enforces review-hold, variant, delisting, policyVersion 2.0, retired classes, and provenance rules", () => {
    expect([gov(unresolved()), gov(unresolved({ flags: { ...coin.flags, navToken: true } }))]).toEqual([[], []]);
    for (const lc of ["core-stablecoin", "tokenized-fund"] as const) {
      expect(gov(unresolved(), decide(lc))).toContain(classIs(`${lc}; expected review-hold (unresolved mechanism review)`));
      expect(gov(unresolved({ variantOf: "usdc-circle" }), decide(lc))).toContain(classIs(`${lc}; expected stablecoin-variant (variantOf "usdc-circle")`));
      expect([
        gov({ ...coin, mechanismArchetype: "tbill", flags: { ...coin.flags, navToken: true } }, decide(lc)),
        gov({ ...coin, mechanismArchetype: "rwa-credit-fund", flags: { ...coin.flags, navToken: false } }, decide(lc)),
        gov({ ...coin, mechanismArchetypeReview: { ...review, disposition: "resolved" } }, decide(lc)),
      ]).toEqual([[], [], []]);
    }
    expect(gov(coin, decide("stablecoin-variant"))).toEqual([classIs("stablecoin-variant (variantOf is absent); expected core-stablecoin or tokenized-fund")]);
    expect(gov({ ...coin, mechanismArchetypeReview: { ...review, disposition: "resolved" } })).toEqual([invalidHold]);
    for (const bad of [{ ...review, reviewedAt: "not-a-date" }, { ...review, sources: [] }, { ...review, sources: [{ label: "Bad", url: "not-a-url" }] }])
      expect(gov({ ...coin, mechanismArchetypeReview: bad })).toEqual([invalidHold]);
    expect([gov(unresolved({ status: "delisted" }), decide("excluded")), gov({ ...coin, status: "delisted", variantOf: "usdc-circle" }, decide("excluded"))]).toEqual([[], []]);
    expect(gov(unresolved({ status: "delisted" }))).toEqual([classIs("review-hold; delisted assets must be excluded")]);
    expect(gov({ ...coin, status: "delisted", variantOf: "usdc-circle" }, decide("stablecoin-variant"))).toEqual([classIs("stablecoin-variant; delisted assets must be excluded")]);
    expect(gov(unresolved(), decide("excluded"))).toContain('listing-decisions.json marks non-delisted "fixture-usd" as excluded');
    expect(gov(coin, { ...decisions, policyVersion: "1.0", listingClassById: { [coin.id]: "core-stablecoin" } })).toEqual([expect.stringContaining("listing-decisions.json[policyVersion]")]);
    for (const r of ["cash-equivalent", "stable-value-investment"]) expect(gov(coin, decide(r))).toEqual([expect.stringContaining("listing-decisions.json[listingClassById.fixture-usd]")]);
    expect(gov(unresolved({ variantOf: "usdc-circle" }), decide("stablecoin-variant"))).toEqual([]);
    expect(gov(unresolved({ variantOf: "usdc-circle" }))).toEqual([classIs('review-hold; expected stablecoin-variant (variantOf "usdc-circle")')]);
    expect(gov({ ...coin, mechanismArchetype: "tbill", mechanismArchetypeReview: review })).toEqual([invalidHold]);
    expect(gov({ ...coin, priceBasis: "contractual-par", exitMechanism: "discretionary" }, decide("core-stablecoin"))).toEqual([
      'priceBasis is reserved for sourced delisting records; remove it from "fixture-usd"',
      'exitMechanism is reserved for sourced delisting records; remove it from "fixture-usd"',
    ]);
    expect(gov({ ...coin, status: "delisted", priceBasis: "contractual-par", exitMechanism: "discretionary" }, decide("excluded"))).toEqual([]);
    expect(gov(coin, { ...decisions, listingClassById: { "unknown-id": "core-stablecoin", "xai-silo-finance": "core-stablecoin" } })).toEqual([
      'listing-decisions.json references unknown catalog ID "unknown-id"',
      'listing-decisions.json must classify cemetery ID "xai-silo-finance" as excluded',
      'listing-decisions.json is missing catalog ID "fixture-usd"',
    ]);
  });

  it("warns on unlinked active tokenized funds and binds Falcon adapter allowlist to live catalog", () => {
    const fund: StablecoinMeta = { ...coin, id: "fund-a", symbol: "FA" };
    const peerFund: StablecoinMeta = { ...coin, id: "fund-b", symbol: "FB", dependencies: [{ id: "fund-a", weight: 1, type: "collateral" }] };
    const delisted: StablecoinMeta = { ...coin, id: "dead-a", symbol: "DA", status: "delisted", dependencies: [{ id: "fund-a", weight: 1, type: "collateral" }] };
    const nonLink: StablecoinMeta = { ...coin, id: "core-a", symbol: "CA", reserveReview: { reviewedAt: "2026-11-24", reviewer: "F", confidence: "verified", sources: [{ label: "F", url: "https://example.com/r" }], rationale: "F", compositionBasis: "F", scope: "full-composition", knownUnknownExposure: "None", knownUnknownExposurePct: 0, nonLinkDispositions: [{ reserveIndex: 0, reserveName: "Fund A", pct: 20, disposition: "basket-needs-split", candidateCoinIds: ["fund-a"], rationale: "unlinked" }] } };
    const baseD = { ...decisions, listingClassById: { "fund-a": "tokenized-fund", "fund-b": "tokenized-fund", "dead-a": "excluded", "core-a": "core-stablecoin" } };
    expect(getUnlinkedActiveTokenizedFundWarnings([fund, peerFund, delisted, nonLink], baseD, {})).toEqual([expect.stringContaining('active tokenized-fund "fund-a"'), expect.stringContaining('active tokenized-fund "fund-b"')]);
    for (const linked of [
      { ...nonLink, dependencies: [{ id: "fund-a", weight: 0.2, type: "collateral" as const }] },
      { ...nonLink, reserves: [{ name: "Fund A", pct: 50, risk: "low" as const, coinId: "fund-a", depType: "collateral" as const }] },
      { ...nonLink, dependencyReview: { reviewedAt: "2026-11-24", reviewer: "F", confidence: "verified" as const, sources: [{ label: "D", url: "https://example.com" }], rationale: "L", relationships: [{ id: "fund-a", weight: 0.2, type: "collateral" as const, reason: "R" }] } },
    ]) expect(getUnlinkedActiveTokenizedFundWarnings([fund, linked], baseD, {})).toEqual([]);
    expect(getUnlinkedActiveTokenizedFundWarnings([{ ...fund, status: "quarantined" }], baseD, {})).toEqual([]);

    const falconCoins: StablecoinMeta[] = [
      { ...coin, id: "jaaa-janus-henderson-anemoy", symbol: "JAAA" }, { ...coin, id: "jtrsy-anemoy", symbol: "JTRSY" },
      { ...coin, id: "usdf-falcon", symbol: "USDf", liveReservesConfig: { adapter: "falcon", version: 1, semantics: "collateral-mix", inputs: { primary: { kind: "http-json", url: "https://example.com/falcon" } } } },
    ];
    const falconD = { ...baseD, listingClassById: { "jaaa-janus-henderson-anemoy": "tokenized-fund", "jtrsy-anemoy": "tokenized-fund", "usdf-falcon": "core-stablecoin" } };
    const staleMsg = (id: string) => expect.stringContaining(`active tokenized-fund "${id}" has a stale reviewed live-adapter link`);
    expect(getUnlinkedActiveTokenizedFundWarnings(falconCoins, falconD, REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS)).toEqual([]);
    expect(getUnlinkedActiveTokenizedFundWarnings(falconCoins, falconD, REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS, () => new Set(["jtrsy-anemoy"]))).toEqual([staleMsg("jaaa-janus-henderson-anemoy")]);
    expect(getUnlinkedActiveTokenizedFundWarnings(falconCoins.slice(0, 2), falconD, REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS)).toEqual([staleMsg("jaaa-janus-henderson-anemoy"), staleMsg("jtrsy-anemoy")]);

    const falconRwa = extractAdapterMappedCoinIds("worker/src/cron/reserve-adapters/falcon.ts", "FALCON_TRACKED_RWA_ASSETS");
    const allowIds = Object.keys(REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS).sort();
    expect(allowIds).toEqual(["jaaa-janus-henderson-anemoy", "jtrsy-anemoy"]);
    for (const [id, link] of Object.entries(REVIEWED_LIVE_ADAPTER_ONLY_TOKENIZED_FUND_LINKS)) {
      expect(extractAdapterMappedCoinIds(link.adapterFile, link.mapName).has(id), id).toBe(true);
      const linker = TRACKED_META_BY_ID.get(link.linkerCoinId);
      expect([linker?.status ?? "active", linker?.liveReservesConfig?.adapter, linker?.liveReservesConfig?.suspended]).toEqual(["active", link.adapter, undefined]);
    }
    const unlinkedNoAllow = getUnlinkedActiveTokenizedFundWarnings(TRACKED_STABLECOINS, listingDecisionsAsset, {});
    expect([...falconRwa].filter((id) => unlinkedNoAllow.some((w) => w.includes(`"${id}"`))).sort()).toEqual(allowIds);
    expect(getUnlinkedActiveTokenizedFundWarnings(TRACKED_STABLECOINS, listingDecisionsAsset)).toEqual([]);
  });
});

describe("removed-stablecoin redirect guard", () => {
  const removed = [{ id: "old-coin", name: "Old Coin", symbol: "OLD", pegCurrency: "USD" as const, removedAt: "2026-07-19", reason: "no-live-data" as const, cemeteryId: "old-coin" }];
  const redir = (dest = "/cemetery/#old-coin", status = "301") => `/stablecoin/old-coin ${dest} ${status}\n/stablecoin/old-coin/* ${dest} ${status}`;
  const opts = { removed, cemeteryIds: new Set(["old-coin"]) };
  const bad = ["/stablecoin/old-coin: expected a 301 to /cemetery/#old-coin", "/stablecoin/old-coin/*: expected a 301 to /cemetery/#old-coin"];
  it.each([
    ["passes a clean redirect pair", redir(), opts, []],
    ["uses source-derived hubs", redir("/stablecoins/usd/"), { removed: [{ ...removed[0]!, cemeteryId: undefined }], pegHubs: new Set(["USD"]) }, []],
    ["falls back without a hub", redir("/coverage/"), { removed: [{ ...removed[0]!, cemeteryId: undefined }] }, []],
    ["permits Dinari re-admission", redir(), { ...opts, trackedIds: new Set(["usd-dinari"]) }, []],
    ["flags missing forward redirect", "/stablecoin/old-coin/* /cemetery/#old-coin 301", opts, [bad[0]]],
    ["flags temporary redirect status", redir("/cemetery/#old-coin", "302"), opts, bad],
    ["flags wrong destination", redir("/stablecoins/usd/"), opts, bad],
    ["flags reverse drift", `${redir()}\n/stablecoin/ghost-coin /coverage/ 301`, opts, ["/stablecoin/ghost-coin: redirect points at a retired profile the removal list does not name"]],
    ["flags still-tracked removed coin", redir(), { ...opts, trackedIds: new Set(["old-coin"]) }, ["old-coin: removed stablecoin is still in the tracked registry"]],
    ["fails closed on empty removal list", "", { removed: [] }, ["removed-stablecoin list is empty, so no retired profile redirect can be verified"]],
  ])("%s", (_n, src, o, exp) => { expect(getRemovedStablecoinRedirectIssues(src, o)).toEqual(exp); });
});

const makeReview = (reviewedStatus: NonNullable<StablecoinMeta["blacklistabilityReview"]>["reviewedStatus"]) =>
  ({ reviewedStatus, sourceFreeRationale: "Fixture rationale.", evidence: "Fixture evidence.", reviewer: "Fixture", reviewedAt: "2026-05-12" });
const parentRels: Partial<StablecoinMeta>[] = [
  { variantOf: "parent" },
  { mintAuthority: { mintPath: "wrapped-or-variant-inherited", authorityPosture: "none-resolved", inheritedFrom: "parent", confidence: "verified", summary: "Inherits parent.", review: { sources: [{ label: "Docs", url: "https://example.com/parent" }], evidence: "Inherited.", reviewer: "F", reviewedAt: "2026-05-12" } } },
];
const reviewed = (s: Parameters<typeof makeReview>[0]) => ({ blacklistabilityReview: makeReview(s) });
const unblParent = () => makeMeta("parent", reviewed(false));

describe("blacklistability review data checks", () => {
  it("enforces review coverage, evidence, parent consistency, and reserve candidates", () => {
    const direct = makeMeta("direct", { flags: { ...BASE_FLAGS, governance: "centralized" }, ...reviewed(true) });
    const inh = makeMeta("inherited", { reserves: [{ name: "Direct", pct: 100, risk: "low", coinId: "direct" }], ...reviewed("inherited") });
    expect(findBlacklistabilityReviewIssues([direct, inh, makeMeta("missing")])).toEqual([{ id: "missing", message: "stablecoin requires blacklistabilityReview" }]);
    for (const sources of [undefined, []])
      expect(findBlacklistabilityReviewIssues([makeMeta("unsupported", { blacklistabilityReview: { ...makeReview(false), sources, sourceFreeRationale: undefined } })])).toEqual([{ id: "unsupported", message: "blacklistabilityReview requires sources or sourceFreeRationale" }]);
    expect(findBlacklistabilityReviewIssues([makeMeta("sourced", { blacklistabilityReview: { ...makeReview(false), sources: [{ label: "Docs", url: "https://example.com/token" }], sourceFreeRationale: undefined } })])).toEqual([]);

    for (const rel of parentRels) {
      for (const ps of [true, "possible", "inherited"] as const)
        expect(findBlacklistabilityReviewIssues([makeMeta("child", { ...rel, ...reviewed(false) }), makeMeta("parent", reviewed(ps))])).toEqual([{ id: "child", message: `blacklistabilityReview.reviewedStatus cannot be false while declared parent "parent" resolves to ${String(ps)}` }]);
      for (const reserves of [undefined, []])
        expect(findBlacklistabilityReviewIssues([unblParent(), makeMeta("child", { ...rel, reserves, ...reviewed("inherited") })])).toEqual([{ id: "child", message: "blacklistabilityReview.reviewedStatus inherited has only declared parent(s) resolving to false (parent) and no exposed or custodial reserve candidate" }]);
      expect(findBlacklistabilityReviewIssues([unblParent(), makeMeta("child", { ...rel, reserves: [{ name: "Parent", pct: 100, risk: "low", coinId: "parent" }], ...reviewed("inherited") })])).toEqual([expect.objectContaining({ id: "child", message: expect.stringContaining("only declared parent(s)") })]);
      for (const cs of [false, true, "possible", "inherited"] as const)
        expect(findBlacklistabilityReviewIssues([makeMeta("parent", reviewed(true)), makeMeta("child", { ...rel, ...reviewed(cs) })])).toHaveLength(cs === false ? 1 : 0);
      for (const status of ["pre-launch", "frozen", "quarantined", "delisted"] as const)
        for (const rs of [false, "inherited"] as const)
          expect(findBlacklistabilityReviewIssues([makeMeta("parent", reviewed(rs === false)), makeMeta("child", { ...rel, status, ...reviewed(rs) })])).toEqual([]);
    }

    for (const rs of [true, "possible", "inherited"] as const) {
      const p = unblParent(), r = makeMeta("reserve", reviewed(rs));
      expect(findBlacklistabilityReviewIssues([p, r, makeMeta("child", { variantOf: p.id, ...reviewed("inherited"), reserves: [{ name: "P", pct: 99, risk: "low", coinId: p.id }, { name: "R", pct: 1, risk: "low", coinId: r.id }] })])).toEqual([]);
    }
    type RF = Partial<NonNullable<StablecoinMeta["reserves"]>[number]>;
    const checkRes = (fields: RF) => findBlacklistabilityReviewIssues([unblParent(), makeMeta("child", { variantOf: "parent", ...reviewed("inherited"), reserves: [{ name: "R", pct: 100, risk: "low", ...fields }] })]);
    for (const f of [{ blacklistable: true }, { blacklistabilityExposure: "yes" }, { blacklistabilityExposure: "upstream" }, { blacklistabilityExposure: "possible" }, ...(["cash", "bank-deposit", "treasury-bill", "government-security", "repo", "money-market-fund", "private-credit", "public-credit", "tokenized-security", "fund-share", "commodity-allocated"] as const).map((assetClass) => ({ assetClass }))] satisfies RF[])
      expect(checkRes(f)).toEqual([]);
    for (const f of [{ blacklistabilityExposure: "no" }, { blacklistabilityExposure: "unknown" }, { assetClass: "cryptoasset" }, { assetClass: "protocol-position" }, { coinId: "child" }, { pct: 0, blacklistabilityExposure: "yes", sourceKey: "fixture:empty" }] satisfies RF[])
      expect(checkRes(f)).toEqual([expect.objectContaining({ id: "child", message: expect.stringContaining("no exposed or custodial reserve candidate") })]);

    const p = unblParent(), other = makeMeta("other", reviewed("possible")), child = makeMeta("child", { ...parentRels[1], variantOf: other.id, ...reviewed(false) });
    expect(findBlacklistabilityReviewIssues([p, other, child])).toEqual([expect.objectContaining({ id: "child", message: expect.stringContaining('"other"') })]);
    expect(findBlacklistabilityReviewIssues([p, other, { ...child, ...reviewed("inherited") }])).toEqual([]);
    expect(findBlacklistabilityReviewIssues([{ ...p, ...reviewed(true) }, { ...child, variantOf: p.id }])).toHaveLength(1);
    expect(findBlacklistabilityReviewIssues([p, makeMeta("child", { variantOf: p.id, ...reviewed(false) })])).toEqual([]);
    expect(findBlacklistabilityReviewIssues([makeMeta("parent"), makeMeta("child", { variantOf: "parent", ...reviewed("inherited") })])).toEqual([{ id: "parent", message: "stablecoin requires blacklistabilityReview" }]);
    expect(findBlacklistabilityReviewIssues([makeMeta("reserve-based", reviewed("inherited"))])).toEqual([]);
  });
});

const makeCoin = (o: Partial<StablecoinMeta> = {}): StablecoinMeta => makeMeta("test-cdp", { name: "Test CDP", symbol: "TCDP", collateral: "ETH", pegMechanism: "CDP", mechanismArchetype: "cdp", detailProvider: "defillama", ...o });
type OracleRisk = NonNullable<StablecoinMeta["oracleRisk"]>;
type OracleBranch = NonNullable<OracleRisk["branches"]>[number];
const completeBranch = (o: Partial<OracleBranch> = {}): OracleBranch => ({
  id: "eth", label: "ETH", tier: "standard-external", summary: "ETH branch.", feeds: [{ provider: "Chainlink", path: "ETH / USD", chain: "ethereum" }],
  fallbackBehavior: "Shuts down.", observedAt: "2026-07-13", collateralParameters: [{ asset: "ETH", minimumCollateralRatioPct: 110 }],
  liquidationMechanism: "Immediate.", liquidationDelaySec: 0, backstop: "Stability Pool.", shutdownOrBadDebtBehavior: "Bad debt to holders.",
  sources: [{ label: "Docs", url: "https://example.com/docs" }], ...o,
});
const reviewedMultiBranch = (o: Partial<OracleRisk> = {}): OracleRisk => ({
  tier: "standard-external", summary: "Multi.",
  branchApplicability: { disposition: "branches-required", reviewedAt: "2026-07-13", reviewer: "test", rationale: "Independent.", sources: [{ label: "Docs", url: "https://example.com/docs" }] },
  branchModel: "multi-branch", reviewedAt: "2026-07-13", reviewer: "test", confidence: "verified", branches: [completeBranch()], ...o,
});
const runCoverageCli = (coins: readonly StablecoinMeta[], argv: readonly string[] = []) => {
  let stdout = "", stderr = "";
  const status = runOracleRiskCoverageCheck(coins, argv, { stdout: { write: (v) => (stdout += v) }, stderr: { write: (v) => (stderr += v) } });
  return { status, stdout, stderr };
};

describe("oracleRisk coverage", () => {
  const AS_OF = { asOf: new Date("2026-08-01T00:00:00Z") };
  const analyze = (oracleRisk: OracleRisk, opts?: { asOf: Date }) => analyzeOracleRiskCoverage([makeCoin({ oracleRisk })], opts);
  const pathApp = (disposition: "not-applicable" | "branches-required", rationale: string, url: string) =>
    ({ disposition, reviewedAt: "2026-07-13", reviewer: "test", confidence: "verified" as const, rationale, sources: [{ label: "Src", url }] });

  it("enforces missing/incomplete profiles, retired options, allocation paths, and liquidation delay rules", () => {
    const enf = runCoverageCli([makeCoin()]);
    expect([enf.status, enf.stderr, enf.stdout.includes("oracleRisk coverage:"), enf.stdout.includes("test-cdp (TCDP): missing-profile")]).toEqual([1, "", true, true]);
    for (const opt of ["--advisory", "--advisory=true", "--advisory=false"]) {
      for (const cs of [[], [makeCoin()], [makeCoin({ oracleRisk: reviewedMultiBranch() })]])
        expect(runCoverageCli(cs, [opt])).toEqual({ status: 1, stderr: `Unknown argument: ${opt}\n`, stdout: "" });
    }
    for (const oracleRisk of [{ tier: "standard-external", summary: "Missing." }, reviewedMultiBranch({ branches: undefined }), reviewedMultiBranch({ branches: [completeBranch({ liquidationDelaySec: undefined })] })] satisfies OracleRisk[]) {
      const r = runCoverageCli([makeCoin({ oracleRisk })]);
      expect([r.status, r.stderr]).toEqual([1, ""]);
    }

    const alloc = analyze(reviewedMultiBranch({ branchModel: "single-path", branches: undefined, branchApplicability: { ...reviewedMultiBranch().branchApplicability!, disposition: "top-level-only" }, paths: [{ id: "allocation", chain: "ethereum", address: "0x1111111111111111111111111111111111111111", pricingAuthority: "none", applicability: pathApp("not-applicable", "Direct.", "https://example.com/a") }] }), AS_OF);
    expect([alloc.findings, alloc.branchNotApplicable, alloc.branchesRequired]).toEqual([[], 1, 0]);
    const unrev = analyze(reviewedMultiBranch({ paths: [{ id: "market", chain: "ethereum", address: "0x1111111111111111111111111111111111111111", pricingAuthority: "external-price", branchId: "eth", applicability: pathApp("branches-required", "Market.", "https://example.com/m") }, { id: "new-facilitator", chain: "ethereum", address: "0x2222222222222222222222222222222222222222", pricingAuthority: "unknown" }] }), AS_OF);
    expect([unrev.branchApplicabilityUnresolved, unrev.reviewedBranchApplicability]).toEqual([1, 0]);
    expect(unrev.findings).toEqual([expect.objectContaining({ kind: "branch-applicability-unresolved" })]);

    const prov = analyze({ tier: "standard-external", summary: "Std." });
    expect([prov.withOracleRisk, prov.completeProfiles]).toEqual([1, 0]);
    expect(prov.findings).toContainEqual(expect.objectContaining({ kind: "missing-review-metadata", detail: "oracleRisk missing reviewedAt, reviewer, confidence" }));
    expect(analyze(reviewedMultiBranch({ branches: undefined })).findings).toEqual([expect.objectContaining({ kind: "missing-branches" })]);
    const inc = analyze(reviewedMultiBranch({ branches: [{ id: "eth", label: "ETH", tier: "standard-external", summary: "ETH." }] }));
    expect(inc.completeBranches).toBe(0);
    expect(inc.findings).toEqual([expect.objectContaining({ kind: "missing-branch-evidence", detail: expect.stringContaining("eth branch") })]);

    const noDelay = makeCoin({ oracleRisk: reviewedMultiBranch({ branches: [completeBranch({ liquidationDelaySec: undefined })] }) });
    const ndRes = analyzeOracleRiskCoverage([noDelay], AS_OF);
    expect([ndRes.completeProfiles, ndRes.completeBranches, runCoverageCli([noDelay]).status]).toEqual([0, 0, 1]);
    expect(ndRes.findings).toEqual([expect.objectContaining({ kind: "missing-branch-evidence", detail: "eth branch missing liquidationDelaySec" })]);

    const uncallable = makeCoin({ oracleRisk: reviewedMultiBranch({ branches: [completeBranch({ liquidationState: "uncallable", liquidationDelaySec: undefined })] }) });
    const ucRes = analyzeOracleRiskCoverage([uncallable], AS_OF), cli = runCoverageCli([uncallable]);
    expect([ucRes.completeProfiles, ucRes.completeBranches, ucRes.findings, cli.status, cli.stdout.includes("1/1 branches complete")]).toEqual([1, 1, [], 0, true]);
  });
});

describe("supply publication contracts", () => {
  it.each([undefined, {}, { peggedUSD: 0 }] as Array<Record<string, number> | undefined>)("retains an unknown mega-cap without claiming full-cohort supply (%j)", (circ) => {
    const graded = Array.from({ length: 20 }, (_, i) => projectSafetyMapCoin({ id: `coin-${i}`, grade: "A", score: 90 }, i === 19 && circ === undefined ? undefined : { symbol: `C${i}`, circulating: i === 19 ? circ : { peggedUSD: 100 } }));
    const summary = buildMapSummary({ date: "2026-10-10", asOfSec: 1791590400, methodologyVersion: "9.0", gradedCount: 20, notRatedCount: 0, totalMcap: 1900, graded, tiers: summarizeMapCoins(graded), floorMcapByTier: { a: 1, other: 1 } });
    const obs = circ !== undefined && "peggedUSD" in circ;
    expect([graded[19].mcap, radiusForMcap("F", graded[19].mcap, 1, 5), summary.totalMcapUsd]).toEqual([obs ? 0 : null, 5, 1900]);
    expect(summary.supplyCoverage).toMatchObject({ complete: obs, observedCount: obs ? 20 : 19, unavailableCount: obs ? 0 : 1, shareBasis: "known-mapped-supply" });
    expect(summary.supplyCoverage.unavailableById).toEqual(obs ? {} : { "coin-19": circ === undefined ? "missing-list-row" : "absent" });
    expect([parseDigestSafetyMapSummary(summary, "canonical")?.supplyCoverage, DigestSafetyMapSummarySchema.parse(summary).supplyCoverage]).toEqual([summary.supplyCoverage, summary.supplyCoverage]);
  });

  it("bans deleted helpers in imports, aliases, calls and namespace reads across every source root", async () => {
    const eslint = new ESLint({ cache: false, cwd: process.cwd(), overrideConfigFile: "eslint.config.mjs" });
    const forms = [
      'import { getCirculatingRaw as read } from "@shared/lib/supply"; read({});',
      'import * as supply from "@shared/lib/supply"; supply.sumPegBuckets({});',
      'import * as supply from "@shared/lib/supply"; supply["getPrevDayRaw"]({});',
      'const getPrevWeekRaw = () => 0; getPrevWeekRaw();',
    ];
    for (const root of ["src/lib", "shared/lib", "worker/src/cron", "scripts/lib", "functions"]) {
      for (const src of root === "src/lib" ? forms : forms.slice(0, 1))
        expect((await eslint.lintText(src, { filePath: `${root}/__supply-probe.ts` }))[0].messages.some((m) => m.ruleId === "pharos/no-zero-coercing-supply-helpers")).toBe(true);
      expect((await eslint.lintText('import { getCirculatingRawOrNull } from "@shared/lib/supply"; getCirculatingRawOrNull({});', { filePath: `${root}/__supply-probe.ts` }))[0].messages.some((m) => m.ruleId === "pharos/no-zero-coercing-supply-helpers")).toBe(false);
    }
  });
});

describe("mechanism archetype coverage & frozen comparison invariants", () => {
  const archReview = (disposition: "resolved" | "unresolved", rationale: string) => ({ disposition, reviewedAt: "2026-07-13", reviewer: "test", rationale, sources: [{ label: "D", url: "https://example.com" }] });
  const kinds = (r: ReturnType<typeof analyzeMechanismArchetypeCoverage>) => r.findings.map(({ id, kind }) => ({ id, kind }));
  const pairs = comparePages.STATIC_COMPARE_PAIRS as unknown as [string, string][], origPairs = [...pairs];
  afterEach(() => { pairs.splice(0, pairs.length, ...origPairs); });

  it("enforces mechanism archetype coverage and frozen static comparison invariants", async () => {
    expect(kinds(analyzeMechanismArchetypeCoverage([makeMeta("gap"), makeMeta("override", { mechanismArchetype: "tbill", archetypeOverride: true })]))).toEqual([{ id: "gap", kind: "missing-unresolved-review" }, { id: "override", kind: "invalid-override-review" }]);
    const rInact = analyzeMechanismArchetypeCoverage([makeMeta("parent", { status: "pre-launch", mechanismArchetype: "cdp" }), makeMeta("child", { variantOf: "parent", variantKind: "strategy-vault" })]);
    expect(rInact).toMatchObject({ active: 1, direct: 0, inherited: 0, reviewedUnresolved: 0, resolved: 0 });
    expect(kinds(rInact)).toEqual([{ id: "child", kind: "missing-unresolved-review" }]);
    const rUnres = analyzeMechanismArchetypeCoverage([makeMeta("parent"), makeMeta("child", { variantOf: "parent", variantKind: "strategy-vault", mechanismArchetypeReview: archReview("unresolved", "No parent.") })]);
    expect(rUnres).toMatchObject({ active: 2, reviewedUnresolved: 0, resolved: 0 });
    expect(kinds(rUnres)).toEqual([{ id: "child", kind: "missing-classification" }, { id: "parent", kind: "missing-unresolved-review" }]);
    const rev = archReview("resolved", "Reviewed."), rRes = analyzeMechanismArchetypeCoverage([makeMeta("gap", { mechanismArchetypeReview: rev }), makeMeta("override", { mechanismArchetype: "tbill", archetypeOverride: true, mechanismArchetypeReview: rev })]);
    expect(rRes).toMatchObject({ active: 2, direct: 1, inherited: 0, reviewedUnresolved: 0, resolved: 1 });
    expect(kinds(rRes)).toEqual([{ id: "gap", kind: "missing-classification" }]);

    expect(() => comparePages.assertStaticComparePairs()).not.toThrow();
    const frozenId = [...FROZEN_IDS][0]!;
    for (const pair of [[frozenId, "usdt-tether"], ["usdt-tether", frozenId]] as [string, string][]) {
      pairs.splice(0, pairs.length, pair);
      expect(() => comparePages.assertStaticComparePairs()).toThrow("includes frozen stablecoin");
    }
    for (const [ps, err] of [
      [[["usdt-tether", "usdt-tether"]], "cannot compare a coin with itself"],
      [[["usdt-tether", "usdc-circle"], ["usdt-tether", "usdc-circle"]], "Duplicate static comparison slug"],
      [[["usdt-tether", "usdc-circle"], ["usdc-circle", "usdt-tether"]], "Duplicate static comparison pair"],
    ] as const) {
      pairs.splice(0, pairs.length, ...(ps as unknown as [string, string][]));
      expect(() => comparePages.assertStaticComparePairs()).toThrow(err);
    }
    pairs.splice(0, pairs.length, ...origPairs);
    const assertion = vi.spyOn(comparePages, "assertStaticComparePairs");
    vi.spyOn(console, "log").mockImplementation(() => {});
    await import("../ci/check-frozen-invariants");
    expect(assertion).toHaveBeenCalledOnce();
  });
});

describe("entity registry & non-scoring loan-collateral exposure", () => {
  it.each([
    [100, 1, 0, 100, "explicit-provider-share", true], [99.5, 2, null, 99.5, "explicit-provider-share", true],
    [40, 2, 0, 40, "explicit-provider-share", false], [null, 1, 0, null, "single-named-provider-no-explicit-pct", true],
    [null, 1, null, null, "unmeasured", false], [null, 1, undefined, null, "unmeasured", false],
    [null, 1, 0.25, null, "unmeasured", false], [null, 2, 0, null, "unmeasured", false],
  ] as const)("classifyCustodyShare(%s,%s,%s)", (providerSharePct, totalProvidersCount, knownUnknownExposurePct, sharePct, shareBasis, wholeBookSingleProvider) => {
    expect(classifyCustodyShare({ providerSharePct, totalProvidersCount, knownUnknownExposurePct })).toEqual({ sharePct, shareBasis, wholeBookSingleProvider });
  });

  it("enforces ring-fencing, BBVA split, exposure layers, shared oracle feeds, and non-scoring loan-collateral shards", () => {
    const resolver = createEntityResolver({ groups: corporateGroupsFile.groups as never, entities: entitiesFile.entities as never, aliases: aliasesFile.aliases as never, dispositions: nonEntityDispositionsFile.dispositions as never });
    const byId = resolver.entitiesById;
    expect([
      byId.get("the-bank-of-new-york-mellon")?.regulatoryPerimeter, byId.has("bny-mellon-na"),
      byId.get("banking-circle-sa")?.corporateGroupId, byId.get("circle-internet-financial-llc")?.corporateGroupId,
      byId.get("bbva-mexico")?.jurisdiction, byId.get("bbva-mexico")?.corporateGroupId, byId.get("bbva-sa")?.jurisdiction, byId.get("sofi-bank-n-a")?.regulatoryPerimeter,
    ]).toEqual(["us-state-trust-or-mtl", false, "group:banking-circle", "group:circle", "MX", "group:bbva", "ES", "us-federal-bank-or-trust"]);
    expect([byId.get("banking-circle-sa")?.distinctFromIds.includes("circle-internet-financial-llc"), byId.get("bbva-mexico")?.distinctFromIds.includes("bbva-sa")]).toEqual([true, true]);
    expect([resolver.resolveCustodyProvider("Banco Bilbao Vizcaya Argentaria, S.A.", "cetes-etherfuse").status, resolver.resolveCustodyProvider("Banco Bilbao Vizcaya Argentaria, S.A.", "usdc-circle").status]).toEqual(["entity", "unresolved"]);
    for (const g of corporateGroupsFile.groups) expect(g.brandTokens.length).toBeGreaterThan(0);
    for (const e of byId.values()) for (const s of e.distinctFromIds) expect(byId.get(s)?.distinctFromIds).toContain(e.id);

    const reg = buildClientEntityRegistry(), sparkRaw = "Coinbase, custodian of BTC backing borrower cbBTC collateral; not direct custodian of the vault's USDC receivable";
    const sparkRes = resolver.resolveCustodyProvider(sparkRaw, "sparkusdc-spark");
    const verified = resolver.resolveForScoring("custody-provider", "The Bank of New York Mellon", "fidd-fidelity");
    const multi = resolver.resolveCustodyProvider("Paxos Trust Company, N.A. and qualified custodians or sub-custodians", "pyusd-paypal");
    expect([
      sparkRes.status === "entity" && sparkRes.exposureLayer, resolver.resolveDirectCustodyProvider(sparkRaw, "sparkusdc-spark").status,
      (reg.directCustodianCoinIdsByEntityId["coinbase-custody-trust-company-llc"] ?? []).includes("sparkusdc-spark"),
      (reg.entityLinksByCoinId["sparkusdc-spark"] ?? []).filter((l) => l.exposureLayer === "direct" && l.surfaces.includes("custody-provider")).length,
      resolver.resolveForScoring("custody-provider", "BNY", "tbill-openeden").status, resolver.resolve("custody-provider", "BNY", { coinId: "tbill-openeden" }).status,
      verified.status === "entity" && verified.entity.id, multi.status === "non-entity" && multi.disposition.disposition,
      reg.sharedOracleFeeds.length >= 69, reg.sharedOracleFeeds[0]?.feedKey,
    ]).toEqual(["borrower-collateral", "ineligible-for-scoring", false, 0, "ineligible-for-scoring", "entity", "the-bank-of-new-york-mellon", "multi-party-unsplit", true, "feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c"]);

    for (const [shardId, rawShard, min] of [["morpho-vaults", morphoShard, 57], ["aave-euler-markets", aaveEulerShard, 35], ["pendle-tranches", pendleShard, 16]] as const) {
      const parsed = LoanCollateralExposureShardSchema.parse(rawShard);
      expect([parsed.shardId, parsed.scoringRole, parsed.records.length >= min]).toEqual([shardId, "non-scoring-informational", true]);
      for (const r of parsed.records) { expect(byId.has(r.protocolEntityId)).toBe(true); if (r.measurementBasis === "eligible-menu-only") expect(r.collateralAssets.every((a) => a.sharePct === null)).toBe(true); }
    }
    const allowed = new Set<string>(LENDER_COLLATERAL_CLASS_VALUES);
    for (const r of lenderClassesFile.reviews) expect(allowed.has(r.class)).toBe(true);
    const loanIdx = buildLoanCollateralExposureIndex();
    expect([Object.keys(loanIdx.byCoinId).length, ...(["morpho", "aave", "pendle", "euler"] as const).map((p) => (loanIdx.coinIdsByProtocolEntityId[p] ?? []).length)]).toEqual([80, 57, 32, 16, 3]);
    for (const [coinId, protocol, min] of [["steakusdg-steakhouse", "morpho", 17], ["sirloinusdc-steakhouse", "morpho", 12], ["senpyusdmain-sentora", "morpho", 9]] as const) {
      const recs = loanIdx.byCoinId[coinId] ?? [];
      expect([recs.some((r) => r.protocolEntityId === protocol && r.collateralAssets.length >= min), recs.every((r) => r.scoringRole === "non-scoring-informational")]).toEqual([true, true]);
    }
    expect(loanIdx.disclaimer).toContain("excluded from Safety Score");
  });

  it("sums explicit custody shares, reads custodyProfile.knownUnknownExposurePct, and rejects MiCA NCA or OCC URL violations", () => {
    const mkRoot = (coins: unknown[], entitiesOverride?: unknown[], aliasesOverride?: unknown[]) => {
      const r = mkdtempSync(join(tmpdir(), "pharos-ent-"));
      mkdirSync(join(r, "shared/data/entities"), { recursive: true }); mkdirSync(join(r, "shared/data/stablecoins"), { recursive: true });
      writeFileSync(join(r, "shared/data/entities/corporate-groups.json"), JSON.stringify({ schemaVersion: 1, groups: [{ groupId: "group:acme", name: "Acme", brandTokens: ["acme"], ringFencingNote: "T" }] }));
      writeFileSync(join(r, "shared/data/entities/entities.json"), JSON.stringify({ schemaVersion: 1, entities: entitiesOverride ?? [{ id: "acme-bank", kind: "legal-entity", legalName: "Acme Bank N.A.", displayName: "Acme", corporateGroupId: "group:acme", jurisdiction: "US", regulatoryPerimeter: "us-federal-bank-or-trust", roles: ["custodian"], sources: [{ label: "A", url: "https://example.com" }], reviewedAt: "2026-12-25", reviewer: "t", distinctFromIds: [] }] }));
      writeFileSync(join(r, "shared/data/entities/aliases.json"), JSON.stringify({ schemaVersion: 1, aliases: aliasesOverride ?? [{ raw: "Acme Bank N.A.", surfaces: ["custody-provider"], entityId: "acme-bank", exposureLayer: "direct", confidence: "verified" }, { raw: "Acme Cash Desk", surfaces: ["custody-provider"], entityId: "acme-bank", exposureLayer: "direct", scopeCoinIds: ["usd-acme"], confidence: "verified" }] }));
      writeFileSync(join(r, "shared/data/entities/non-entity-dispositions.json"), JSON.stringify({ schemaVersion: 1, dispositions: [{ raw: "Undisclosed", surfaces: ["custody-provider"], disposition: "undisclosed", rationale: "t" }] }));
      writeFileSync(join(r, "shared/data/stablecoins/coins.generated.json"), JSON.stringify(coins));
      return r;
    };
    const ok = mkRoot([
      { id: "usd-acme", status: "active", custodyProfile: { providers: [{ name: "Acme Bank N.A.", sharePct: 40 }, { name: "Acme Cash Desk", sharePct: 35 }] } },
      { id: "eur-unk100", status: "active", reserveReview: { knownUnknownExposurePct: 0 }, custodyProfile: { knownUnknownExposurePct: 100, providers: [{ name: "Acme Bank N.A." }] } },
      { id: "eur-absent", status: "active", reserveReview: { knownUnknownExposurePct: 0 }, custodyProfile: { providers: [{ name: "Acme Bank N.A." }] } },
      { id: "eur-zero", status: "active", custodyProfile: { knownUnknownExposurePct: 0, providers: [{ name: "Acme Bank N.A." }] } },
    ]);
    const over = mkRoot([{ id: "usd-acme", status: "active", custodyProfile: { providers: [{ name: "Acme Bank N.A.", sharePct: 60 }, { name: "Acme Cash Desk", sharePct: 50 }] } }]);
    const micaBad = mkRoot(
      [
        { id: "eur-de", status: "active", jurisdiction: { country: "Germany" }, mica: { authorizedEntity: "Acme GmbH", competentAuthority: "BaFin" } },
        { id: "usdc-fx", status: "active", jurisdiction: { country: "Germany" }, mica: { authorizedEntity: "Acme GmbH", competentAuthority: "ACPR" } },
        { id: "eur-unk", status: "active", jurisdiction: { country: "Germany" }, mica: { authorizedEntity: "Acme GmbH", competentAuthority: "MysteryNCA" } },
      ],
      [{ id: "acme-eu", kind: "legal-entity", legalName: "Acme GmbH", displayName: "Acme EU", jurisdiction: "DE", regulatoryPerimeter: "eu-mica-emi-or-credit", roles: ["issuer"], sources: [{ label: "OCC", url: "https://www.occ.gov/topics/charters-and-licensing/genius-act/index-genius-act.html" }], reviewedAt: "2026-12-25", reviewer: "t", distinctFromIds: [] }],
      [{ raw: "Acme GmbH", surfaces: ["mica-issuer"], entityId: "acme-eu", exposureLayer: "direct", confidence: "verified" }],
    );
    symlinkSync(join(process.cwd(), "shared/data/safety-score-v9"), join(micaBad, "shared/data/safety-score-v9"));
    mkdirSync(join(micaBad, "shared/data/loan-collateral-exposure"), { recursive: true });
    const lcRec = { schemaVersion: 1, scoringRole: "non-scoring-informational", coinId: "usdc-fx", protocolEntityId: "acme-eu", exposureKind: "pooled-lending-supply", chain: "ethereum", collateralAssets: [{ label: "ETH", collateralClass: "native-eth", sharePct: null }], measurementBasis: "eligible-menu-only", asOf: "2026-12-25", reviewedAt: "2026-12-25", reviewer: "t", sources: [{ label: "S", url: "https://example.com" }] };
    for (const s of ["morpho-vaults", "aave-euler-markets", "pendle-tranches"]) writeFileSync(join(micaBad, `shared/data/loan-collateral-exposure/${s}.json`), JSON.stringify({ schemaVersion: 1, shardId: s, scoringRole: "non-scoring-informational", records: [lcRec] }));
    try {
      const reg = buildClientEntityRegistry(ok).entityLinksByCoinId;
      expect(reg["usd-acme"]?.[0]).toMatchObject({ entityId: "acme-bank", sharePct: 75, shareBasis: "explicit-provider-share", wholeBookSingleProvider: false });
      expect(reg["eur-unk100"]?.[0]).toMatchObject({ entityId: "acme-bank", sharePct: null, shareBasis: "unmeasured", wholeBookSingleProvider: false });
      expect(reg["eur-absent"]?.[0]).toMatchObject({ entityId: "acme-bank", sharePct: null, shareBasis: "unmeasured", wholeBookSingleProvider: false });
      expect(reg["eur-zero"]?.[0]).toMatchObject({ entityId: "acme-bank", sharePct: null, shareBasis: "single-named-provider-no-explicit-pct", wholeBookSingleProvider: true });
      expect(() => buildClientEntityRegistry(over)).toThrow(/exceeds 100%/);
      const { violations } = validateEntityRegistry(micaBad);
      expect(violations).toContainEqual(expect.objectContaining({ rule: "entity-jurisdiction-coin-mismatch", message: expect.stringContaining("FR") }));
      expect(violations).toContainEqual(expect.objectContaining({ rule: "mica-competent-authority-unmapped", message: expect.stringContaining("MysteryNCA") }));
      expect(violations).toContainEqual(expect.objectContaining({ rule: "entity-source-url-hygiene", message: expect.stringContaining("acme-eu") }));
    } finally {
      for (const d of [ok, over, micaBad]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("enforces CDP drift parsing and mint-assurance ratchet", () => {
    const ov = (assetId: string, assurance?: unknown, ratio: number | null = null) =>
      ({ assetId, archetype: ratio !== null ? "cdp" : "fiat-cash", reviewedAt: "2026-12-01", metrics: ratio !== null ? { collateralizationRatio: ratio } : {}, components: assurance ? { assuranceAndReconciliation: assurance } : {} }) as never;
    const findings = findMintAssuranceContradictions([
      { id: "bad", mintAuthority: { reconciliation: "periodic", supervision: "attestation-only" }, proofOfReserves: { type: "self-reported" } },
      { id: "inf", mintAuthority: { reconciliation: "unknown", controls: [{ authorityType: "issuer-backend", directMintAbility: "direct" }] }, proofOfReserves: { type: "self-reported", cadence: "monthly" } },
      { id: "ok", mintAuthority: { reconciliation: "periodic", supervision: "attestation-only" }, proofOfReserves: { type: "independent-audit", latestReport: { assuranceMethod: "examination", liabilityReconciliation: "full" } } },
      { id: "frz", status: "frozen", mintAuthority: { reconciliation: "periodic" } },
    ], new Map([["bad", ov("bad", { quality: "weak" })]]));
    expect(findings.map((f) => [f.assetId, f.codes])).toEqual([
      ["bad", ["attestation-only:self-reported-por", "attestation-only:overlay-assurance-weak", "periodic-reconciliation:self-reported-por", "periodic-reconciliation:overlay-assurance-weak"]],
      ["inf", ["inferred-periodic-reconciliation:self-reported-por"]],
    ]);
    expect(evaluateMintAssuranceBaseline(findings, { inf: ["inferred-periodic-reconciliation:self-reported-por"], fixed: ["attestation-only:missing-por"] })).toEqual([
      expect.stringContaining("bad: new mint-vs-assurance contradiction"), expect.stringContaining("fixed: mint-vs-assurance contradiction resolved"),
    ]);
    expect(mintAssuranceViolationMessages()).toEqual([]);
    expect(cdpDriftMessages([ov("a", undefined, 2)], new Map([["a", 2.5]]))).toEqual([expect.stringContaining("25.0% divergence")]);
    const dir = mkdtempSync(join(tmpdir(), "v9-ratios-"));
    try {
      const p = (n: string, v: unknown) => { const f = join(dir, n); writeFileSync(f, JSON.stringify(v)); return f; };
      expect(readLiveRatiosFile(p("m.json", { "bold-liquity": 2.4 })).get("bold-liquity")).toBe(2.4);
      expect(readLiveRatiosFile(p("d.json", [{ success: true, results: [{ stablecoin_id: "bold-liquity", metadata: "{\"collateralizationRatio\":2.5}" }] }])).get("bold-liquity")).toBe(2.5);
      expect(() => readLiveRatiosFile(p("b.json", { "bold-liquity": "x" }))).toThrow(/live-ratios-invalid/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
