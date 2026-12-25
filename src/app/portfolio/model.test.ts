import { describe, expect, it } from "vitest";
import {
  PORTFOLIO_COIN_OPTION_IDS,
  computePortfolioConcentrations,
  groupDependencyExposure,
  parseUsdInput,
  rankExceptionalHoldings,
} from "./model";
import { PORTFOLIO_PRESETS } from "./presets";
import type { CoinState } from "@shared/lib/coin-state";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { getSnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { mergeCoinsParam } from "@/lib/portfolio-codec";

describe("portfolio page model", () => {
  it("parses supported USD input formats", () => {
    expect(parseUsdInput("$1,234.50")).toBe(1234.5);
    expect(parseUsdInput("2500")).toBe(2500);
    expect(parseUsdInput("12abc")).toBeNull();
    expect(parseUsdInput("")).toBe(0);
  });

  it("merges the shared coins param as zero-amount holdings without overriding amounts", () => {
    expect(mergeCoinsParam("usdt-tether:25000", "usdt-tether,usds-sky")).toBe("usdt-tether:25000,usds-sky:0");
    expect(mergeCoinsParam("", "usdc-circle")).toBe("usdc-circle:0");
    expect(mergeCoinsParam("usdc-circle:5", "")).toBe("usdc-circle:5");
    expect(mergeCoinsParam("", "")).toBe("");
  });

  it("ranks exceptional holdings by entered exposure and skips calm ones", () => {
    const states = new Map<string, readonly CoinState[]>([
      ["usdx-kava", [{ kind: "depeg", deviationBps: -900, ddrTier: null, ddrMethodologyVersion: null }]],
      ["iusd-initia", [{ kind: "critical", notice: { type: "danger", title: "Chain halted" } }]],
    ]);
    const ranked = rankExceptionalHoldings([
      { coinId: "usdc-circle", amount: 50_000 },
      { coinId: "usdx-kava", amount: 10_000 },
      { coinId: "iusd-initia", amount: 20_000 },
    ], states);
    expect(ranked.map((holding) => [holding.coinId, holding.amount])).toEqual([["iusd-initia", 20_000], ["usdx-kava", 10_000]]);
  });

  it("groups dependencyExposure by upstream coin without coercing unknown basket shares to zero", () => {
    const grouped = groupDependencyExposure(
      [
        {
          upstreamAssetId: "usdc-circle",
          dependentAssetId: "dai-makerdao",
          kind: "basket",
          materiality: "basket-weighted",
          exposureUsd: 1500,
        },
        {
          upstreamAssetId: "usdc-circle",
          dependentAssetId: "frax-frax",
          kind: "basket",
          materiality: "basket-bounded-unknown",
          exposureUsd: null,
        },
        {
          upstreamAssetId: "usdt-tether",
          dependentAssetId: "susde-ethena",
          kind: "basket",
          materiality: "basket-bounded-unknown",
          exposureUsd: null,
        },
      ],
      10_000,
    );

    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({
      upstreamAssetId: "usdc-circle",
      knownExposureUsd: 1500,
      pctOfPortfolio: 15,
      unknownRouteCount: 1,
      hasUnknownShareRoutes: true,
      routeCount: 2,
    });
    expect(grouped[0]!.contributors.map((c) => [c.dependentAssetId, c.exposureUsd])).toEqual([
      ["dai-makerdao", 1500],
      ["frax-frax", null],
    ]);
    expect(grouped[1]).toMatchObject({
      upstreamAssetId: "usdt-tether",
      knownExposureUsd: null,
      pctOfPortfolio: null,
      unknownRouteCount: 1,
      hasUnknownShareRoutes: true,
      routeCount: 1,
    });
  });

  it("computes Freeze, Governance, Custody, and Peg concentration strips while isolating unknown/unreviewed members", () => {
    expect(computePortfolioConcentrations([{ coinId: "usdc-circle", amount: 0 }])).toEqual([]);

    const strips = computePortfolioConcentrations([
      { coinId: "usdc-circle", amount: 600 },
      { coinId: "lusd-liquity", amount: 200 },
      { coinId: "unknown-synthetic-id", amount: 200 },
    ]);

    expect(strips.map((strip) => strip.id)).toEqual(["freeze", "governance", "custody", "peg"]);
    const freeze = strips.find((strip) => strip.id === "freeze")!;
    expect(freeze.knownUsd).toBe(800);
    expect(freeze.unavailableUsd).toBe(200);
    expect(freeze.unavailableIds).toEqual(["unknown-synthetic-id"]);
    expect(freeze.buckets.find((bucket) => bucket.key === "direct")?.sharePct).toBeCloseTo(60, 5);
    expect(freeze.buckets.find((bucket) => bucket.key === "none-known")?.sharePct).toBeCloseTo(20, 5);

    const peg = strips.find((strip) => strip.id === "peg")!;
    expect(peg.buckets[0]).toMatchObject({ key: "USD", label: "USD", amountUsd: 800, sharePct: 80 });
    expect(peg.unavailableIds).toEqual(["unknown-synthetic-id"]);
  });

  it("builds every starter preset exclusively from active, rated, non-fund core stablecoins", () => {
    const optionIds = new Set(PORTFOLIO_COIN_OPTION_IDS);
    for (const preset of PORTFOLIO_PRESETS) {
      const total = preset.holdings.reduce((sum, holding) => sum + holding.amount, 0);
      expect(total, preset.title).toBe(100);
      for (const holding of preset.holdings) {
        const meta = CLIENT_TRACKED_META_BY_ID.get(holding.coinId);
        expect(meta, `${preset.title}: ${holding.coinId}`).toBeDefined();
        expect(isActiveStablecoinMeta(meta!), `${preset.title}: ${holding.coinId} active`).toBe(true);
        expect(isClientTokenizedFundId(holding.coinId), `${preset.title}: ${holding.coinId} not a fund`).toBe(false);
        expect(optionIds.has(holding.coinId), `${preset.title}: ${holding.coinId} selectable`).toBe(true);
        const snapshot = getSnapshotSafetyAssessment(holding.coinId);
        expect(snapshot?.grade, `${preset.title}: ${holding.coinId} rated`).toBeTruthy();
      }
    }
    const treasury = PORTFOLIO_PRESETS.find((preset) => preset.title === "Treasury Heavy");
    expect(treasury).toBeDefined();
    expect(treasury!.holdings.map((h) => h.coinId)).toEqual([
      "usdtb-ethena",
      "frxusd-frax",
      "usd0-usual",
      "usdc-circle",
    ]);
  });
});

import type { DependencyScenarioArtifact } from "@shared/types/dependency-scenarios";
import { computePortfolioComplianceReadiness } from "@/lib/portfolio-workbench/compliance-readiness";
import { simulatePortfolioContagionScenario } from "@/lib/portfolio-workbench/contagion-simulator";
import { computePortfolioEntityConcentration } from "@/lib/portfolio-workbench/entity-exposure";
import { computePortfolioExitYieldOverlay } from "@/lib/portfolio-workbench/exit-yield-overlay";
import { buildPortfolioRiskPackCsv, buildPortfolioRiskPackJson, parsePortfolioImportText, resolvePortfolioImportLines } from "@/lib/portfolio-workbench/import-export";
import { computePortfolioLoanCollateralExposure } from "@/lib/portfolio-workbench/loan-collateral";
import { buildPortfolioWorkbenchStaticData } from "@/lib/portfolio-workbench/server-data";
import { MIN_INDEXABLE_ENTITY_ACTIVE_COINS, buildEntityHubData, formatEntityShareLabel, getEntityDirectoryEntries, getIndexableEntityIds } from "@/lib/entities/hub-model";

describe("portfolio v2 workbench and entity hubs", () => {
  it("computes compliance readiness, entity ring-fencing, borrow collateral, exit/yield, contagion, and CSV/resolve import", async () => {
    const staticData = buildPortfolioWorkbenchStaticData();
    const book = [{ coinId: "usdc-circle", amount: 600 }, { coinId: "usdt-tether", amount: 400 }];
    const comp = computePortfolioComplianceReadiness(book, staticData.complianceByCoinId)!;
    expect(comp.mica.assessedUsd + comp.mica.unassessedUsd).toBe(1000);
    expect(comp.genius.assessedUsd + comp.genius.unassessedUsd).toBe(1000);

    const ent = computePortfolioEntityConcentration(book, staticData)!;
    expect(ent.custodyResolvedUsd + ent.unavailableUsd).toBe(1000);
    for (const row of ent.legalEntities) for (const c of row.contributions) if (c.sharePct === null) expect(c.knownAttributedUsd).toBeNull();

    const borrow = computePortfolioLoanCollateralExposure([{ coinId: "steakusdg-steakhouse", amount: 1000 }], staticData)!;
    expect(borrow.disclaimer).toContain("excluded from Safety Score");
    expect(borrow.protocols.some((p) => p.protocolEntityId === "morpho")).toBe(true);

    const ey = computePortfolioExitYieldOverlay(book, null, null, { rankings: [{ id: "usdt-tether", apy30d: 8, currentApy: 8, pharosYieldScore: 70, yieldSource: "t" }] } as never)!;
    expect(ey.blendedApy30d).toBe(8);
    expect(ey.apyExcludedCoinIds).toEqual(["usdc-circle"]);

    const sc: DependencyScenarioArtifact["scenarios"][number] = {
      id: "usdc-depeg", rootId: "usdc-circle",
      shock: { assetId: "usdc-circle", kind: "depeg", activeDepegBps: 500, template: "one-day-history-and-exit-held" },
      assumptions: ["USDC depeg"], failures: [],
      results: [{ assetId: "usdc-circle", publishedScore: 90, publishedGrade: "A", publishedRatingStatus: "rated", publishedPartialEvidence: null, modeledScore: 50, modeledGrade: "C", modeledRatingStatus: "rated", modeledPartialEvidence: null, deltaScore: -40, minHop: 0, roles: ["root"] }],
    };
    const sim = simulatePortfolioContagionScenario(sc, [...book, { coinId: "unscored", amount: 200 }])!;
    expect(sim).toMatchObject({ beforeWeightedScore: 90, afterWeightedScore: 50, deltaWeightedScore: -40, impactedUsd: 600, downgradedCount: 1 });
    expect(sim.excludedCoinIds).toContain("unscored");

    const lines = parsePortfolioImportText("symbol,amount\nUSDC,500\nethereum:0xdac17f958d2ee523a2206206994597c13d831ec7,250");
    const mockFetch = async () => new Response(JSON.stringify({ mode: "batch", matchedCount: 1, unresolvedCount: 0, results: [{ input: lines[1]!.identifier, chain: "ethereum", address: "0xdac17f958d2ee523a2206206994597c13d831ec7", normalizedAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7", matched: true, reason: null, coin: { id: "usdt-tether", symbol: "USDT", name: "Tether", geckoId: "tether", status: "active", pegCurrency: "USD", governance: "centralized", navToken: false }, deployment: { chain: "ethereum", chainName: "Ethereum", evmChainId: 1, address: "0xdac17f958d2ee523a2206206994597c13d831ec7", normalizedAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6, role: "canonical" }, links: { compliance: "/a", riskCheck: "/b", detail: "/c", summary: "/d" } }] }), { status: 200 });
    expect((await resolvePortfolioImportLines(lines, mockFetch as typeof fetch)).map((r) => r.coinId)).toEqual(["usdc-circle", "usdt-tether"]);

    const pack = { holdings: book, totalUsd: 1000, safetyAggregateScore: 85, safetyCardsById: new Map(), compliance: comp, entityConcentration: ent, loanCollateral: borrow, exitYield: ey, sourceClocks: {} };
    expect(buildPortfolioRiskPackCsv(pack)).toContain("usdc-circle,USDC,600");
    expect(JSON.parse(buildPortfolioRiskPackJson(pack)).schema).toBe("pharos-portfolio-risk-pack-v2");
  });

  it("enforces entity hub >=2 active coin indexability, ring-fencing, and ADR-28 share labels", () => {
    const idx = new Set(getIndexableEntityIds());
    for (const e of getEntityDirectoryEntries()) expect(idx.has(e.id)).toBe(e.activeCoinCount >= MIN_INDEXABLE_ENTITY_ACTIVE_COINS);
    expect(buildEntityHubData("the-bank-of-new-york-mellon")?.siblingEntities.length).toBeGreaterThan(0);
    expect(buildEntityHubData("morpho")?.borrowMarketRows.every((r) => r.record.scoringRole === "non-scoring-informational")).toBe(true);
    expect(formatEntityShareLabel(null, "unmeasured", false)).toBe("Share undisclosed");
    expect(formatEntityShareLabel(42.5, "explicit-provider-share", false)).toBe("42.5%");
  });
});
