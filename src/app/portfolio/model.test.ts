import { describe, expect, it } from "vitest";
import { PORTFOLIO_COIN_OPTION_IDS, computePortfolioConcentrations, groupDependencyExposure, parseUsdInput, rankExceptionalHoldings } from "./model";
import { PORTFOLIO_PRESETS } from "./presets";
import type { CoinState } from "@shared/lib/coin-state";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { getSnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { mergeCoinsParam } from "@/lib/portfolio-codec";

describe("portfolio page model", () => {
  it("parses supported USD input formats", () => {
    expect([parseUsdInput("$1,234.50"), parseUsdInput("2500"), parseUsdInput("12abc"), parseUsdInput("")]).toEqual([1234.5, 2500, null, 0]);
  });

  it("merges the shared coins param as zero-amount holdings without overriding amounts", () => {
    expect([mergeCoinsParam("usdt-tether:25000", "usdt-tether,usds-sky"), mergeCoinsParam("", "usdc-circle"), mergeCoinsParam("usdc-circle:5", ""), mergeCoinsParam("", "")]).toEqual(["usdt-tether:25000,usds-sky:0", "usdc-circle:0", "usdc-circle:5", ""]);
  });

  it("ranks exceptional holdings by entered exposure and skips calm ones", () => {
    const states = new Map<string, readonly CoinState[]>([
      ["usdx-kava", [{ kind: "depeg", deviationBps: -900, ddrTier: null, ddrMethodologyVersion: null }]],
      ["iusd-initia", [{ kind: "critical", notice: { type: "danger", title: "Chain halted" } }]],
    ]);
    expect(rankExceptionalHoldings([{ coinId: "usdc-circle", amount: 50_000 }, { coinId: "usdx-kava", amount: 10_000 }, { coinId: "iusd-initia", amount: 20_000 }], states).map((h) => [h.coinId, h.amount])).toEqual([["iusd-initia", 20_000], ["usdx-kava", 10_000]]);
  });

  it("groups dependencyExposure by upstream coin without coercing unknown basket shares to zero", () => {
    const grouped = groupDependencyExposure([
      { upstreamAssetId: "usdc-circle", dependentAssetId: "dai-makerdao", kind: "basket", materiality: "basket-weighted", exposureUsd: 1500 },
      { upstreamAssetId: "usdc-circle", dependentAssetId: "frax-frax", kind: "basket", materiality: "basket-bounded-unknown", exposureUsd: null },
      { upstreamAssetId: "usdt-tether", dependentAssetId: "susde-ethena", kind: "basket", materiality: "basket-bounded-unknown", exposureUsd: null },
    ], 10_000);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ upstreamAssetId: "usdc-circle", knownExposureUsd: 1500, pctOfPortfolio: 15, unknownRouteCount: 1, hasUnknownShareRoutes: true, routeCount: 2 });
    expect(grouped[0]!.contributors.map((c) => [c.dependentAssetId, c.exposureUsd])).toEqual([["dai-makerdao", 1500], ["frax-frax", null]]);
    expect(grouped[1]).toMatchObject({ upstreamAssetId: "usdt-tether", knownExposureUsd: null, pctOfPortfolio: null, unknownRouteCount: 1, hasUnknownShareRoutes: true, routeCount: 1 });
  });

  it("computes Freeze, Governance, Custody, and Peg concentration strips while isolating unknown/unreviewed members", () => {
    expect(computePortfolioConcentrations([{ coinId: "usdc-circle", amount: 0 }])).toEqual([]);
    const strips = computePortfolioConcentrations([
      { coinId: "usdc-circle", amount: 600 }, { coinId: "lusd-liquity", amount: 200 }, { coinId: "unknown-synthetic-id", amount: 200 },
    ]);
    expect(strips.map((s) => s.id)).toEqual(["freeze", "governance", "custody", "peg"]);
    const freeze = strips.find((s) => s.id === "freeze")!;
    expect([freeze.knownUsd, freeze.unavailableUsd, freeze.unavailableIds]).toEqual([800, 200, ["unknown-synthetic-id"]]);
    expect(freeze.buckets.find((b) => b.key === "direct")?.sharePct).toBeCloseTo(60, 5);
    expect(freeze.buckets.find((b) => b.key === "none-known")?.sharePct).toBeCloseTo(20, 5);
    const peg = strips.find((s) => s.id === "peg")!;
    expect(peg.buckets[0]).toMatchObject({ key: "USD", label: "USD", amountUsd: 800, sharePct: 80 });
    expect(peg.unavailableIds).toEqual(["unknown-synthetic-id"]);
  });

  it("builds every starter preset exclusively from active, rated, non-fund core stablecoins", () => {
    const optionIds = new Set(PORTFOLIO_COIN_OPTION_IDS);
    for (const p of PORTFOLIO_PRESETS) {
      expect(p.holdings.reduce((s, h) => s + h.amount, 0), p.title).toBe(100);
      for (const h of p.holdings) {
        const m = CLIENT_TRACKED_META_BY_ID.get(h.coinId);
        expect(m, `${p.title}: ${h.coinId}`).toBeDefined();
        expect([isActiveStablecoinMeta(m!), isClientTokenizedFundId(h.coinId), optionIds.has(h.coinId), Boolean(getSnapshotSafetyAssessment(h.coinId)?.grade)], `${p.title}: ${h.coinId}`).toEqual([true, false, true, true]);
      }
    }
    expect(PORTFOLIO_PRESETS.find((p) => p.title === "Treasury Heavy")?.holdings.map((h) => h.coinId)).toEqual(["usdtb-ethena", "frxusd-frax", "usd0-usual", "usdc-circle"]);
  });
});

import { vi } from "vitest";
import type { DependencyScenarioArtifact } from "@shared/types/dependency-scenarios";
import { computePortfolioComplianceReadiness as compFn } from "@/lib/portfolio-workbench/compliance-readiness";
import { simulatePortfolioContagionScenario as simFn } from "@/lib/portfolio-workbench/contagion-simulator";
import { computePortfolioEntityConcentration as entFn } from "@/lib/portfolio-workbench/entity-exposure";
import { computePortfolioExitYieldOverlay as eyFn } from "@/lib/portfolio-workbench/exit-yield-overlay";
import { downloadPortfolioRiskPack as dlPack, parsePortfolioImportText as parseImp, resolvePortfolioImportLines as resolveImp } from "@/lib/portfolio-workbench/import-export";
import { computePortfolioLoanCollateralExposure as loanFn } from "@/lib/portfolio-workbench/loan-collateral";
import { buildPortfolioWorkbenchStaticData as buildSd } from "@/lib/portfolio-workbench/server-data";
import { getIndexableEntityIds as idxIds, isEntityHubIndexable as isHubIdx } from "@/lib/entities/entity-indexing";
import { buildEntityHubData as hub, getEntityDirectoryPayload as dirPayload } from "@/lib/entities/hub-model";
import { formatEntityShareLabel as fmtShare, SURFACE_SHORT_LABELS } from "@/lib/entities/labels";

const dlMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/exports/download", () => ({ triggerFileDownload: (...a: unknown[]) => dlMock(...a) }));

describe("portfolio v2 workbench & entity hubs", () => {
  it("computes workbench projections, contagion parity, group dedup, and CSV import", async () => {
    const U = "usdc-circle", T = "usdt-tether", sd = buildSd(), book = [{ coinId: U, amount: 600 }, { coinId: T, amount: 400 }];
    const comp = compFn(book, sd.complianceByCoinId)!;
    expect([comp.mica.assessedUsd + comp.mica.unassessedUsd, comp.genius.assessedUsd + comp.genius.unassessedUsd]).toEqual([1000, 1000]);

    const ent = entFn(book, sd)!, xaum = entFn([{ coinId: "xaum-matrixdock", amount: 1000 }], sd)!;
    expect(ent.custodyResolvedUsd + ent.unavailableUsd).toBe(1000);
    for (const r of ent.legalEntities) for (const c of r.contributions) if (c.sharePct === null) expect(c.knownAttributedUsd).toBeNull();
    const brinks = xaum.corporateGroups.find((g) => g.groupId === "group:brinks")!;
    expect([brinks.unmeasuredShareUsd, brinks.members.map((m) => m.id).sort()]).toEqual([1000, ["brinks-hong-kong-ltd", "brinks-singapore"]]);
    for (const g of [...xaum.corporateGroups, ...ent.corporateGroups]) for (const m of g.members) expect(m.displayName).toBe(sd.entitiesById[m.id]![0]);

    const borrow = loanFn([{ coinId: "steakusdg-steakhouse", amount: 1000 }], sd)!;
    expect(borrow.disclaimer).toContain("excluded from Safety Score");
    expect(borrow.protocols.some((p) => p.protocolEntityId === "morpho")).toBe(true);

    const ey = eyFn(book, null, null, { rankings: [{ id: T, apy30d: -0.21, currentApy: 8, pharosYieldScore: 70, yieldSource: "t" }] } as never)!;
    expect(ey).toMatchObject({ blendedApy30d: -0.21, apyExcludedCoinIds: [U], flaggedExitCount: null });
    expect(eyFn(book, { coins: {
      [U]: { resolutionState: "resolved", immediateCapacityUsd: 0 }, [T]: { routeStatus: "cohort-limited" },
    } } as never)).toMatchObject({ flaggedExitCount: 2, rows: [{ exitFlag: "exceeds-capacity" }, { exitFlag: "impaired-route" }] });

    const b = { publishedRatingStatus: "rated" as const, publishedPartialEvidence: null, modeledPartialEvidence: null };
    const sc: DependencyScenarioArtifact["scenarios"][number] = {
      id: "s1", rootId: U, shock: { assetId: U, kind: "depeg", activeDepegBps: 500, template: "one-day-history-and-exit-held" }, assumptions: ["d"], failures: [],
      results: [
        { ...b, assetId: U, publishedScore: 50, publishedGrade: "C", modeledScore: null, modeledGrade: null, modeledRatingStatus: "pipeline-gap", deltaScore: null, minHop: 0, roles: ["root"] },
        { ...b, assetId: T, publishedScore: 90, publishedGrade: "A", modeledScore: 78, modeledGrade: "B+", modeledRatingStatus: "rated", deltaScore: -12, minHop: 1, roles: ["c"] },
      ],
    };
    expect(simFn(sc, [{ coinId: U, amount: 500 }, { coinId: T, amount: 500 }, { coinId: "x", amount: 200 }])).toMatchObject({
      beforeWeightedScore: 90, afterWeightedScore: 78, deltaWeightedScore: -12, coveredUsd: 500, impactedUsd: 1000, downgradedCount: 1, withoutStressedScoreCount: 2, excludedCoinIds: [U, "x"],
    });

    expect(simFn({ ...sc, failures: [{ assetId: T, code: "gap" }] }, book, new Map([[T, { score: 90, grade: "A" }]])))
      .toMatchObject({ coveredUsd: 0, afterWeightedScore: null, excludedCoinIds: [U, T] });

    const a = "0xdac17f958d2ee523a2206206994597c13d831ec7";
    const lines = parseImp(`symbol,amount\nUSDC,"1,000,000"\nUSDT,"$250,000"\nUSDT,$250,000\nUSDC,-50\nUSDC,bad\nethereum:${a},250`);
    const mf = async () => new Response(JSON.stringify({ mode: "batch", matchedCount: 1, unresolvedCount: 0, results: [{ input: `ethereum:${a}`, chain: "ethereum", address: a, normalizedAddress: a, matched: true, reason: null, coin: { id: T, symbol: "USDT", name: "T", geckoId: "t", status: "active", pegCurrency: "USD", governance: "centralized", navToken: false }, deployment: { chain: "ethereum", chainName: "E", evmChainId: 1, address: a, normalizedAddress: a, decimals: 6, role: "canonical" }, links: { compliance: "/a", riskCheck: "/b", detail: "/c", summary: "/d" } }] }));
    expect((await resolveImp(lines, mf as typeof fetch)).map((r) => [r.status, r.coinId, r.amountUsd])).toEqual([
      ["matched", U, 1e6], ["matched", T, 25e4], ["unresolved", null, null], ["unresolved", null, null], ["unresolved", null, null], ["matched", T, 250],
    ]);

    const pack = { holdings: book, totalUsd: 1000, safetyAggregateScore: 85, safetyCardsById: new Map(), compliance: comp, entityConcentration: ent, loanCollateral: borrow, exitYield: ey, sourceClocks: {} };
    dlMock.mockClear();
    dlPack("csv", pack);
    dlPack("json", pack);
    const csv = String(dlMock.mock.calls[0]?.[0]?.[0]);
    expect(csv).toContain(`${U},USDC,600`);
    expect(csv).toContain(",-0.21,");
    expect(JSON.parse(String(dlMock.mock.calls[1]?.[0]?.[0])).schema).toBe("pharos-portfolio-risk-pack-v2");
  });

  it("enforces hub indexability, ring-fencing, Screener links, and share labels", () => {
    const idx = new Set(idxIds());
    for (const e of dirPayload().entries) expect(idx.has(e.id)).toBe(isHubIdx(e.id));
    for (const id of ["circle-internet-financial-llc", "ethena-bvi-ltd", "paxos-trust-company-na", "tether-international-sa-de-cv"]) expect([idx.has(id), hub(id)?.indexable], id).toEqual([true, true]);
    for (const id of ["paxos-trust-company-llc", "circle-national-trust", "kk-yap-and-associates", "kms-labs-s-a", "moore-jhb-pty-ltd", "falcon-digital-limited", "reservoir-protocol", "zodia-custody"]) expect([idx.has(id), hub(id)?.indexable], id).toEqual([false, false]);
    expect(hub("the-bank-of-new-york-mellon")?.groupMembers.length).toBeGreaterThan(0);
    expect(hub("banking-circle-sa")?.groupMembers).toEqual([]);
    expect(hub("banking-circle-sa")?.notToBeConfusedWith.some((e) => e.id === "circle-internet-financial-llc")).toBe(true);
    expect(hub("morpho")?.borrowMarketRows.every((r) => r.record.scoringRole === "non-scoring-informational")).toBe(true);
    expect([hub("morpho")?.screenerHref, hub("euler")?.screenerHref, hub("united-states-treasury")?.screenerHref]).toEqual([
      "/screener/?infra=morpho",
      "/screener/?infra=euler",
      null,
    ]);
    expect(hub("blackrock-buidl-fund-ltd")?.screenerHref).toBe("/screener/?entities=blackrock-buidl-fund-ltd&includeFunds=true");
    expect([hub("anchorage-digital-bank-na")?.screenerHref, hub("anchorage-digital-bank-na")?.screenerCustodyHref]).toEqual([
      "/screener/?entities=anchorage-digital-bank-na",
      "/screener/?custodians=anchorage-digital-bank-na",
    ]);
    expect([fmtShare(null, "unmeasured", false), fmtShare(42.5, "explicit-provider-share", false), SURFACE_SHORT_LABELS["genius-issuer"]]).toEqual(["Share undisclosed", "42.5%", "Issuer"]);
    expect(["midas-software-gmbh", "stss-limited", "krona-two-sarl"].map((id) => hub(id)?.entity.regulatoryPerimeter)).toEqual(["unknown", "unknown", "unknown"]);
  });
});
