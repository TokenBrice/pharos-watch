import { describe, expect, it } from "vitest";
import { coveragePageData } from "@/app/coverage/coverage-data";
import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import type { StablecoinClientMeta } from "@shared/types/stablecoin-client-meta";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { computeUnifiedSourceDepth, readPriceSources } from "@shared/lib/price-source-depth";
import { buildCoverageMatrixModel, type CoverageMatrixModelInput, type CoverageMatrixQueryKey } from "@/lib/coverage-matrix-model";
import { makeReportCardsV9Response, makeV9Card } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { makeChainGapGuard } from "@shared/test-utils/stablecoin";

type DeepPartial<T> = T extends readonly (infer U)[] ? DeepPartial<U>[] : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;
type QueryPayload<K extends CoverageMatrixQueryKey> = NonNullable<CoverageMatrixModelInput[K]["data"]>;
type MatrixInputOverrides = { [K in CoverageMatrixQueryKey]?: DeepPartial<QueryPayload<K>> } & {
  activeStablecoins?: readonly StablecoinClientMeta[];
  errors?: Partial<Record<CoverageMatrixQueryKey, unknown>>;
};

const USDC = "usdc-circle", USDT = "usdt-tether", DAI = "dai-makerdao", LUSD = "lusd-liquity";
const DEFAULT_PAYLOADS: { [K in CoverageMatrixQueryKey]: DeepPartial<QueryPayload<K>> } = {
  stablecoins: { peggedAssets: [] }, pegSummary: { summary: {}, coins: [] }, dexLiquidity: {},
  redemptionBackstops: { coins: {} }, yieldRankings: { rankings: [] },
  mintBurnFlows: { gauge: {}, hourly: [], coins: [] }, reportCards: makeReportCardsV9Response({ cards: [] }),
};

function makeMatrixInput({ activeStablecoins, errors, ...payloads }: MatrixInputOverrides = {}): CoverageMatrixModelInput {
  const resources = Object.fromEntries((Object.keys(DEFAULT_PAYLOADS) as CoverageMatrixQueryKey[]).map((key) => {
    const error = errors?.[key] ?? null;
    return [key, { data: error ? undefined : (payloads[key] ?? DEFAULT_PAYLOADS[key]), dataUpdatedAt: 7, error, meta: { updatedAt: 7, ageSeconds: 0, status: "fresh" as const } }];
  })) as unknown as CoverageMatrixModelInput;
  return { ...resources, activeStablecoins, complianceById: coveragePageData.complianceById };
}

const trackedMeta = (id: string): StablecoinClientMeta => {
  const meta = CLIENT_TRACKED_META_BY_ID.get(id);
  if (!meta) throw new Error(`untracked stablecoin fixture: ${id}`);
  return meta;
};
const tracked = (...ids: string[]) => ids.map(trackedMeta);
const matrix = (ov?: MatrixInputOverrides) => buildCoverageMatrixModel(makeMatrixInput(ov));
const cards = (...list: ReturnType<typeof makeReportCardsV9Response>["cards"]) => makeReportCardsV9Response({ cards: list });
const assets = (...peggedAssets: NonNullable<DeepPartial<QueryPayload<"stablecoins">>["peggedAssets"]>) => ({ peggedAssets });
const usdAsset = (id: string, peggedUSD: number) => ({ id, circulating: { peggedUSD } });
const usdcAsset = (peggedUSD: number) => usdAsset(USDC, peggedUSD);
type Quote = DeepPartial<QueryPayload<"pegSummary">["coins"][number]>;
const market = (...rows: [id: string, cap: number | null, quote?: Quote][]) => ({
  activeStablecoins: rows.map(([id]) => trackedMeta(id)),
  stablecoins: assets(...rows.flatMap(([id, cap]) => cap === null ? [] : [usdAsset(id, cap)])),
  pegSummary: { summary: {}, coins: rows.flatMap(([id, , quote]) => quote ? [{ ...quote, id }] : []) },
});
const threeSources = { consensusSources: ["CoinGecko", "DefiLlama", "Pyth"] };
const high: Quote = { ...threeSources, priceConfidence: "high" };
const single = market([USDC, 1_000]);
const usdcCoverage = () => ({
  dexLiquidity: { [USDC]: { coverageClass: "primary" as const } },
  yieldRankings: { rankings: [{ id: USDC }] },
  mintBurnFlows: { gauge: {}, hourly: [], coins: [{ stablecoinId: USDC, coverage: { status: "full" as const } }] },
  reportCards: cards(makeV9Card({ id: USDC, score: 90 })),
});
const feat = (model: ReturnType<typeof matrix>, key: string) => model.featureSummaries.find((s) => s.feature.key === key);

function expectSingleDepth(model: ReturnType<typeof matrix>, depth: number | undefined) {
  const totalCount = Number(depth != null), atTargetCount = Number(depth != null && depth >= 3);
  const pct = totalCount ? atTargetCount * 100 : null;
  expect(model.sourceDepthProgress).toMatchObject({
    totalCount, atTargetCount, belowTargetCount: totalCount - atTargetCount,
    exactTwoCount: Number(depth === 2), atTargetPct: pct, atTargetMcapPct: pct,
  });
}

describe("buildCoverageMatrixModel", () => {
  it("preserves published safety membership and excludes technical gaps from known reach", () => {
    const ids = [USDC, USDT, DAI, LUSD];
    const input = makeMatrixInput({
      activeStablecoins: ids.map(trackedMeta), stablecoins: assets(...ids.map((id) => usdAsset(id, 100))),
      reportCards: cards(makeV9Card({ id: ids[0], score: 0, ratingStatus: "rated" }), makeV9Card({ id: ids[1], score: null, ratingStatus: "not-rated" }), makeReportCardsV9PipelineGapCard("control", "A", { id: ids[2] })),
    });
    const model = buildCoverageMatrixModel(input);
    expect(model.rows.map((r) => r.statuses.safety.kind)).toEqual(["rated", "nr", "data-unavailable", "data-unavailable"]);
    expect(model.rows[2].statuses.safety.detail).toContain("single-pillar-pipeline-gap");
    expect(feat(model, "safety")).toMatchObject({
      availableCount: 1, totalCount: 2, coveragePct: 50, mcapSharePct: 50,
      breakdown: [{ key: "rated", label: "rated", count: 1 }, { key: "nr", label: "NR", count: 1 }, { key: "data-unavailable", label: "data n/a", count: 2 }],
    });
    input.reportCards = { data: undefined, dataUpdatedAt: 0, error: new Error("unavailable"), meta: null };
    const unavailable = buildCoverageMatrixModel(input);
    expect(unavailable.rows.every((r) => r.statuses.safety.kind === "data-unavailable")).toBe(true);
    expect(feat(unavailable, "safety")).toMatchObject({ availableCount: 0, totalCount: 0, coveragePct: null, mcapSharePct: null });
    expect(feat(unavailable, "reserves")).toMatchObject({
      availableCount: 0, totalCount: 0, coveragePct: null, marketCapComplete: false,
      breakdown: expect.arrayContaining([{ key: "data-unavailable", label: "data n/a", count: ids.length }]),
    });

    const fundModel = matrix({
      activeStablecoins: tracked(USDC, "buidl-blackrock"), stablecoins: assets(usdAsset(USDC, 100), usdAsset("buidl-blackrock", 900)),
      reportCards: cards(makeV9Card({ id: USDC, score: 85, ratingStatus: "rated" }), makeV9Card({ id: "buidl-blackrock", score: null, ratingStatus: "not-rated", reasonCodes: ["tokenized-fund-not-graded"] })),
    });
    expect(fundModel.rows.map((r) => r.statuses.safety.kind)).toEqual(["rated", "not-graded"]);
    expect(feat(fundModel, "safety")).toMatchObject({
      availableCount: 1, totalCount: 1, coveragePct: 100, mcapSharePct: 100, marketCapComplete: false,
      coverageLabel: "100% of gradable coins", breakdown: expect.arrayContaining([{ key: "not-graded", label: "not graded", count: 1 }]),
    });
  });

  it("joins compliance profiles onto compact registry rows and aggregates assessed coverage", () => {
    const model = matrix({ stablecoins: assets(usdAsset(USDC, 1_000)) });
    const profiles = new Map(complianceAsset.map((e) => [e.id, e]));
    for (const { id, mica, genius } of complianceAsset) {
      expect(coveragePageData.complianceById[id]).toEqual([
        mica?.status ?? null, mica?.tokenType ?? null, mica?.competentAuthority ?? null, genius?.authorizationStatus ?? null,
      ]);
    }
    for (const key of ["mica", "genius"] as const) {
      const assessed = model.rows.filter((r) => profiles.get(r.id)?.[key]);
      expect(assessed.length).toBeGreaterThan(0);
      for (const row of model.rows) {
        const expected = key === "mica" ? profiles.get(row.id)?.mica?.status : profiles.get(row.id)?.genius?.authorizationStatus;
        expect([row.statuses[key].kind, row.statuses[key].available], `${row.id}: ${key}`).toEqual([expected ?? "unassessed", expected !== undefined]);
      }
      expect(feat(model, key)).toMatchObject({ availableCount: assessed.length, totalCount: model.rows.length, coveragePct: (assessed.length / model.rows.length) * 100, mcapSharePct: 100 });
    }
  });

  it("builds the pure coverage matrix model from query snapshots", () => {
    const model = matrix({ ...market([USDC, 1_000, high]), ...usdcCoverage() });
    expect(model.rows).toHaveLength(1);
    expect(model.rows[0]).toMatchObject({ id: USDC, marketCapUsd: 1_000, statuses: { dependency: { kind: "resolved-none", available: true }, mintAuthority: { kind: "issuer-or-backend-mint", available: true } } });
    expectSingleDepth(model, 3);
    expect(model.pricingSources).toEqual([{ name: "CoinGecko", count: 1 }, { name: "DefiLlama", count: 1 }, { name: "Pyth", count: 1 }]);
    expect([model.unavailableFeatures, model.isInitialDataLoading, model.isStablecoinDataUnavailable, model.dataAsOfMs, model.staleQueries.every((q) => q.hasData)]).toEqual([[], false, false, 7_000, true]);
  });

  it("uses reviewed FreezeWatch status before stale V9 freeze exposure", () => {
    const model = matrix({
      stablecoins: assets(usdAsset(LUSD, 1_000)),
      reportCards: cards(makeV9Card({ id: LUSD, accessPosture: { ...makeV9Card().accessPosture, freezeExposure: "possible" } })),
      activeStablecoins: tracked(LUSD),
    });
    expect(model.rows[0]?.statuses.blacklist.kind).toBe("no");
  });

  it("uses published V9 live-reserve provenance for the reserve headline", () => {
    const model = matrix({ reportCards: cards(makeV9Card({ id: USDT, backingFromLiveReserves: true })), activeStablecoins: tracked(USDT) });
    expect(model.rows[0]?.statuses.reserves.kind).toBe("live");
    expect(feat(model, "reserves")).toMatchObject({ availableCount: 1, totalCount: 1, coveragePct: 100 });
  });

  it("classifies dependency-map roles from live report-card graph edges", () => {
    const model = matrix({
      reportCards: cards(
        makeV9Card({ id: USDC, score: 90 }),
        makeV9Card({ id: DAI, score: 80, dependencies: { serial: [{ upstreamAssetId: USDC, score: 90, ratingStatus: "rated", partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: [], blocked: false }], basket: [], cycleBlocked: false, reasonCodes: [] } }),
        makeV9Card({ id: USDT, score: 85, dependencies: { serial: [], basket: [{ upstreamAssetId: "untracked", weight: 0.2, score: null, ratingStatus: "not-rated", partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: ["U"], boundedUnknown: true }], cycleBlocked: false, reasonCodes: [] } }),
      ),
      activeStablecoins: [trackedMeta(USDC), { ...trackedMeta(DAI), hasAuthoredDependencyEvidence: true }, { ...trackedMeta(USDT), hasAuthoredDependencyEvidence: true }],
    });
    expect(Object.fromEntries(model.rows.map((r) => [r.id, r.statuses.dependency.kind]))).toEqual({ [USDC]: "upstream", [DAI]: "dependent", [USDT]: "unmapped-gap" });
  });

  it("distinguishes authored evidence gaps from resolved coins with no dependencies", () => {
    const model = matrix({
      reportCards: cards(makeV9Card({ id: USDC, score: 90 }), makeV9Card({ id: USDT, score: 85 })),
      activeStablecoins: [{ ...trackedMeta(USDC), hasAuthoredDependencyEvidence: true }, { ...trackedMeta(USDT), hasAuthoredDependencyEvidence: false }],
    });
    expect(model.rows.find((r) => r.id === USDC)?.statuses.dependency).toMatchObject({ kind: "unmapped-gap", label: "Gap", available: false });
    expect(model.rows.find((r) => r.id === USDT)?.statuses.dependency).toMatchObject({ kind: "resolved-none", label: "No deps", available: true });
    expect(feat(model, "dependency")?.breakdown).toContainEqual({ key: "gaps", label: "gaps", count: 1 });
  });

  it("joins published coverage reasons even when authored evidence is absent", () => {
    const model = matrix({
      reportCards: cards(makeV9Card({ id: USDC, score: 90, dependencyCoverage: [{ upstreamLabel: "Unverified reserve token", upstreamAssetId: null, share: null, reason: "unreviewed-dependency-relationships", sourceAsOf: null, identityVerified: false }] })),
      activeStablecoins: [{ ...trackedMeta(USDC), hasAuthoredDependencyEvidence: false }],
    });
    expect([model.rows[0].statuses.dependency.kind, model.rows[0].statuses.dependency.detail]).toEqual(["unmapped-gap", expect.stringContaining("unreviewed-dependency-relationships")]);
  });

  it("does not claim dependency evidence for an asset absent from the publication", () => {
    const model = matrix({ reportCards: cards(makeV9Card({ id: USDC, score: 90 })), activeStablecoins: [trackedMeta(USDC), { ...trackedMeta(USDT), hasAuthoredDependencyEvidence: false }] });
    const status = model.rows.find((r) => r.id === USDT)!.statuses.dependency;
    expect([status.kind, status.detail]).toEqual(["unmapped-gap", "No live dependency-map edge was resolved."]);
    expect(status.detail).not.toContain("Dependency evidence exists");
  });

  it("selects widest/narrowest/mostConcentrated features consistently with featureSummaries", () => {
    const model = matrix({
      ...market([USDC, 5_000, high], [DAI, 2_000, { consensusSources: ["CoinGecko"], priceConfidence: "low" }], [USDT, 1_000]),
      ...usdcCoverage(),
    });
    const summaries = model.featureSummaries, known = summaries.filter((s) => s.coveragePct != null);
    const skew = (s: (typeof summaries)[number]) => (s.mcapSharePct ?? 0) - (s.coveragePct ?? 0);
    expect([model.widestFeature?.coveragePct, model.narrowestFeature?.coveragePct, skew(model.mostConcentratedFeature!)])
      .toEqual([Math.max(...known.map((s) => s.coveragePct ?? 0)), Math.min(...known.map((s) => s.coveragePct ?? 0)), Math.max(...summaries.map(skew))]);
  });

  it("marks coins absent from the stablecoins payload as market-cap unavailable, not $0", () => {
    const model = matrix(market([USDC, 1_000], [DAI, null]));
    expect(model.rows.find((r) => r.id === USDC)).toMatchObject({ marketCapUsd: 1_000, marketCapAvailable: true });
    expect(model.rows.find((r) => r.id === DAI)).toMatchObject({ marketCapUsd: 0, marketCapAvailable: false });
  });

  it("admits only complete supply amounts into cap numerators, denominators and source depth", () => {
    const model = matrix({
      activeStablecoins: tracked(USDC, DAI, USDT),
      stablecoins: assets(usdAsset(USDC, 500), { ...usdAsset(DAI, 300), supplyChainGuard: makeChainGapGuard() }, { ...usdAsset(USDT, 1_000), supplyChainGuard: makeChainGapGuard(true) }),
      pegSummary: { coins: [USDC, DAI, USDT].map((id) => ({ id, consensusSources: ["a", "b", "c"] })) },
    });
    expect(model.rows.map((r) => [r.id, r.marketCapUsd, r.marketCapAvailable])).toEqual([
      [USDC, 500, true], [DAI, 300, true], [USDT, 0, false],
    ]);
    expect(feat(model, "price")).toMatchObject({ availableCount: 3, totalCount: 3, coveredMcapUsd: 800, marketCapObservedCount: 2, marketCapComplete: false, mcapSharePct: 100 });
    expect(feat(model, "price")?.shareLabel).toContain("(known market cap)");
    expect(model.sourceDepthProgress).toMatchObject({ totalCount: 3, atTargetCount: 3, marketCapComplete: false, atTargetMcapPct: 100 });
  });

  it("marks redemption coverage as Data n/a when the redemption feed is unavailable", () => {
    const error = new Error("redemption feed unavailable");
    const model = matrix({ stablecoins: assets(usdcAsset(1_000)), reportCards: cards(), errors: { redemptionBackstops: error }, activeStablecoins: tracked(USDC) });
    expect(model.rows[0].statuses.redemption).toMatchObject({ kind: "data-unavailable", label: "Data n/a", available: false });
    expect([model.unavailableFeatures, feat(model, "redemption")?.coveragePct, model.isInitialDataLoading]).toEqual([["redemption"], null, false]);
    expect(model.narrowestFeature?.feature.key).not.toBe("redemption");
    expect(model.staleQueries.find((q) => q.preset === "redemptionBackstops")).toMatchObject({ error, hasData: false });
  });

  it("keeps impaired redemption rows out of strong coverage", () => {
    const detail = "Issuer paused primary redemption while reserves are reconciled.";
    const model = matrix({
      stablecoins: assets(usdcAsset(1_000)),
      redemptionBackstops: { coins: { [USDC]: { stablecoinId: USDC, resolutionState: "resolved", routeStatus: "paused", routeStatusReason: detail, routeFamily: "offchain-issuer", modelConfidence: "medium", capacitySemantics: "immediate-bounded", score: 65 } } },
      reportCards: cards(), activeStablecoins: tracked(USDC),
    });
    expect(model.rows[0].statuses.redemption).toMatchObject({ kind: "impaired", label: "Impaired", available: false, detail });
    const rs = feat(model, "redemption");
    expect(rs).toMatchObject({ availableCount: 0, coveragePct: 0 });
    expect(rs?.breakdown.find((i) => i.key === "impaired")).toMatchObject({ label: "impaired", count: 1 });
  });

  const cg = "coingecko", pair = [cg, "jupiter"];
  const checked = (agrees = true): Quote => ({
    price: 1, priceSource: cg, consensusSources: [cg], agreeSources: [cg],
    priceConfidence: "single-source", priceObservedAt: 9, priceObservedAtMode: "upstream",
    priceChecks: [{ kind: "jupiter", source: "jupiter", mint: "m", blockId: 1, liquidityUsd: 1e6,
      priceUsd: 1, observedAt: 9, checkedAt: 10, freshnessBudgetSec: 60, agrees }],
  });
  const pricing = (quote: Quote) => matrix(market([USDC, 1_000, quote]));

  it.each([
    [{}, undefined], [{ consensusSources: [] }, 0], [{ consensusSources: pair }, 2], [threeSources, 3],
    [checked(), 2], [{ ...checked(), price: null }, 1], [{ ...checked(), consensusSources: [...pair, cg] }, 2],
    [{ ...checked(), consensusSources: undefined }, undefined], [{ ...checked(), priceSyncedAt: 11 }, 1],
    [{ ...checked(), priceSource: "cached" }, 1], [{ ...checked(), priceSource: "protocol-par" }, 1],
  ])("measures distinct sources for %o", (quote, depth) => {
    const model = pricing(quote);
    expect(model.rows[0].statuses.price.sourceCount).toBe(depth);
    expectSingleDepth(model, depth);
  });

  it.each([true, false])("keeps check agreement (%s) out of family votes", (agrees) => {
    const model = pricing(checked(agrees));
    const status = model.rows[0].statuses.price;
    expect(status.marketCheckAgreement?.get("jupiter")).toBe(agrees);
    expect(model.pricingSources).toEqual(pair.map((name) => ({ name, count: 1 })));
    expect(status).toMatchObject({ priceConfidence: "single-source", sourceNames: pair, marketCheckNames: ["jupiter"] });
    expect(model.sourceDepthProgress).toMatchObject({ atLeastTwoCount: 1, agreementCount: 0, agreementObservedCount: 1 });
    expect(pricing({ ...checked(), agreeSources: pair }).sourceDepthProgress.agreementObservedCount).toBe(0);
  });

  it("cannot name a cap-skew winner without any observed cap shares", () => {
    const model = matrix(market([USDC, null, threeSources]));
    expect([model.featureSummaries.every((s) => s.mcapSharePct == null), model.mostConcentratedFeature]).toEqual([true, null]);
    expect(model.sourceDepthProgress.atLeastTwoMcapPct).toBeNull();
    expect(model.widestFeature).not.toBeNull();
    expect(model.narrowestFeature).not.toBeNull();
  });

  it("selects cap skew only from measured candidates in a mixed availability universe", () => {
    const model = matrix({ ...market([USDC, 100, threeSources], [DAI, null]), errors: { dexLiquidity: new Error("DEX unavailable") } });
    expect(model.featureSummaries.some((s) => s.mcapSharePct == null)).toBe(true);
    expect(model.mostConcentratedFeature?.mcapSharePct).not.toBeNull();
    const measured = model.featureSummaries.filter((s) => s.coveragePct != null && s.mcapSharePct != null);
    expect(model.mostConcentratedFeature!.mcapSharePct! - model.mostConcentratedFeature!.coveragePct!).toBe(Math.max(...measured.map((s) => s.mcapSharePct! - s.coveragePct!)));
  });

  it("excludes unavailable and NAV-only prices from source-depth denominators", () => {
    const coin = trackedMeta(USDC);
    for (const input of [
      { ...single, errors: { pegSummary: new Error("price outage") } },
      { ...single, activeStablecoins: [{ ...coin, flags: { ...coin.flags, navToken: true } }] },
    ]) expectSingleDepth(matrix(input), undefined);
  });

  it("publishes the same Price denominator in the snapshot row and source-depth tile", () => {
    const pair = ["coingecko", "pyth"], same = ["defillama", "defillama-list"];
    const model = matrix(market(
      [USDC, 500, { consensusSources: [...pair, "kraken"], agreeSources: pair }],
      [DAI, 300, { consensusSources: same, agreeSources: same }],
      [USDT, 1_000, { agreeSources: pair }], [LUSD, 100], ["susdt-spark", 5_000],
    ));
    const ps = feat(model, "price");
    expect(ps).toMatchObject({ availableCount: 1, totalCount: 3, mcapSharePct: (500 / 900) * 100, marketCapComplete: false });
    expect(ps?.coveragePct).toBeCloseTo(100 / 3, 10);
    expect(model.sourceDepthProgress).toMatchObject({ totalCount: 3, atTargetCount: 1, belowTargetCount: 2, marketCapComplete: false,
      atTargetMcapPct: (500 / 900) * 100, atLeastTwoCount: 2, atLeastTwoMcapPct: (800 / 900) * 100,
      agreementCount: 1, agreementObservedCount: 2 });
    const unknown = ["pyth", "unknown"];
    expect(matrix(market(
      [USDC, null, { consensusSources: pair }], [DAI, null, { consensusSources: unknown, agreeSources: unknown }], [LUSD, 100],
    )).sourceDepthProgress).toMatchObject({ agreementObservedCount: 0, atLeastTwoMcapPct: null });
  });

  it("treats a flagged current-price failure as uncovered at zero source depth", () => {
    const model = pricing({ ...checked(), ...threeSources, currentPriceUnavailable: true });
    expect(model.pricingSources).toEqual([]);
    expect(model.rows[0].statuses.price).toMatchObject({ kind: "missing", available: false, detail: "No observed market price is available for this asset." });
    expect(model.rows[0].statuses.price.sourceCount).toBeUndefined();
    expectSingleDepth(model, 0);
    expect(feat(model, "price")).toMatchObject({ availableCount: 0, totalCount: 1, coveragePct: 0 });
  });

  it("handles cached agreement, +60s check skew, and unified NAV/non-NAV depth", () => {
    expect(pricing({ price: 1, priceSource: "cached", consensusSources: [cg, "kraken"], agreeSources: [cg, "kraken"] }).sourceDepthProgress).toMatchObject({ agreementCount: 0, agreementObservedCount: 0 });
    const chk = (obs: number, sync = 10) => readPriceSources({ ...checked(), priceObservedAt: obs, priceSyncedAt: sync, consensusSources: [cg, cg] }).observedWithChecks;
    expect([chk(70), chk(71), chk(9, 11)]).toEqual([pair, [cg], [cg]]);
    expect(computeUnifiedSourceDepth([{ id: USDC, price: 1, priceSource: "coingecko+kraken", consensusSources: [cg, "kraken", "kraken"], agreeSources: [cg, "kraken"] }, { id: "susdt-spark", price: 1, priceSource: cg, consensusSources: [cg] }], { activeIds: new Set([USDC, DAI, "susdt-spark"]), navIds: new Set(["susdt-spark"]) }))
      .toMatchObject({ nonNav: { absentCount: 1, ge2: 1, missing: 1, agreeingFamiliesGe2: 1 }, nav: { exact1: 1 } });
  });
});
