import { describe, expect, it } from "vitest";
import {
  buildCompareRadarCohortBaseline,
  deriveComparisonCoins,
  deriveSupplySeries,
  getComparisonSupplyAmount,
  normalizeSupplyComparisonData,
  deriveFlowSeries,
  deriveFlowCardData,
  type CompareRadarCardEntry,
} from "@/lib/compare-derive";
import { COMPARE_COLORS } from "@/lib/compare-config";
import { makeChainGapGuard, makeStablecoin, makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { makeReportCardsV9Response, makeV9Card, makeV9Pillars } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { buildV9RadarDataset } from "@/components/compare/radar-chart-v9";
import type { MintBurnCoinFlow, MintBurnPerCoinResponse } from "@shared/types/mint-burn";
import type { SupplyHistoryPoint } from "@shared/types/supply";
import { makeInactiveMintBurnFlowCoin, makeMintBurnCoinValuation } from "@/test-utils/mint-burn-fixtures";
import { makePegSummaryCoin } from "@/test-utils/peg-summary-fixtures";
import { makeDexLiquidityData } from "@/test/fixtures/dex-liquidity";
import { buildCompareSelectionInsights } from "@/lib/compare-selection-insights";
import type { CoinState } from "@shared/lib/coin-state";
import {
  buildComparePrefillUrl,
  buildStaticCompareHref,
  getPrimaryStaticComparisonLinkForCoin,
  parseComparePrefillHash,
} from "../compare-links";
import { buildCompareShareFooter } from "@/lib/compare-share-image";

function identity(id: string) {
  const symbol = id.toUpperCase();
  return { id, name: `${symbol} Name`, symbol };
}

function makeCard(id: string, grade: ReturnType<typeof makeV9Card>["grade"]) {
  return makeV9Card({ id, grade, score: 75 });
}

function comparisonInput(
  selectedIds: string[],
  { assets = selectedIds, metadata = selectedIds } = {},
): Parameters<typeof deriveComparisonCoins>[0] {
  return {
    selectedIds: [...selectedIds],
    assetMap: new Map(assets.map((id) => [id, makeStablecoin(identity(id))])),
    metaMap: new Map(metadata.map((id) => [id, makeStablecoinMeta(identity(id))])),
    pegCoinMap: new Map(),
    dexData: undefined,
    cardMap: new Map(),
    flowCoinMap: new Map(),
  };
}

function makeFlowDetail(overrides: Partial<MintBurnPerCoinResponse> = {}): MintBurnPerCoinResponse {
  return {
    stablecoinId: "usdc",
    symbol: "USDC",
    mintVolumeUsd: 0,
    burnVolumeUsd: 0,
    netFlowUsd: 0,
    mintCount: 0,
    burnCount: 0,
    chains: [],
    hourly: [],
    updatedAt: 0,
    ...overrides,
  };
}

function makeSelectedRadarCards(
  response: ReturnType<typeof makeReportCardsV9Response>,
  selectedIds: string[],
): CompareRadarCardEntry[] {
  return selectedIds.map((id, index) => ({
    card: response.cards.find((card) => card.id === id)!,
    identity: response.safetyScoreIdentity,
    color: COMPARE_COLORS[index],
    symbol: id,
  }));
}

describe("buildCompareRadarCohortBaseline", () => {
  it("falls back past NR and incomplete cohort members to all usable rated medians", () => {
    const response = makeReportCardsV9Response({
      cards: [
        makeV9Card({ id: "usdc-circle", pillars: makeV9Pillars({ backing: 90, exit: 90, control: 90 }) }),
        makeV9Card({ id: "usdt-tether", pillars: makeV9Pillars({ backing: 80, exit: 80, control: 80 }) }),
        { ...makeReportCardsV9PipelineGapCard("control", "A"), id: "pyusd-paypal" },
        makeV9Card({ id: "usds-sky", pillars: makeV9Pillars({ backing: 100, exit: 100, control: null }) }),
        makeV9Card({ id: "eurc-circle", pillars: makeV9Pillars({ backing: 30, exit: 30, control: 30 }) }),
      ],
    });
    const selected = makeSelectedRadarCards(response, ["usdc-circle", "usdt-tether"]);
    const baseline = buildCompareRadarCohortBaseline(response.cards, selected, "peg");
    expect(baseline.effectiveCohort).toBe("all");
    expect(baseline.memberCount).toBe(3);
    expect(baseline.series.map((entry) => entry.card.id)).toEqual(["usdc-circle", "usdt-tether", "eurc-circle"]);
    expect(buildV9RadarDataset(selected, baseline.series)).toMatchObject({
      status: "available", value: { cohortMedians: { backing: 80, exit: 80, control: 80 } },
    });
  });

  it("returns no baseline members for an all-NR population", () => {
    const response = makeReportCardsV9Response({
      cards: [{ ...makeReportCardsV9PipelineGapCard("control", "A"), id: "usdc-circle" }],
    });
    expect(buildCompareRadarCohortBaseline(response.cards, makeSelectedRadarCards(response, ["usdc-circle"]), "peg"))
      .toEqual({ effectiveCohort: "all", series: [], memberCount: 0 });
  });

  it("builds a peg cohort from the lead selected card and preserves baseline presentation fields", () => {
    const response = makeReportCardsV9Response({
      cards: [
        makeCard("usdc-circle", "A"),
        makeCard("usdt-tether", "A-"),
        makeCard("pyusd-paypal", "B+"),
        makeCard("eurc-circle", "B"),
      ],
    });
    const selected = makeSelectedRadarCards(response, ["usdc-circle", "usdt-tether"]);

    const result = buildCompareRadarCohortBaseline(response.cards, selected, "peg");

    expect(result.effectiveCohort).toBe("peg");
    expect(result.memberCount).toBe(3);
    expect(result.series.map((entry) => entry.card.id)).toEqual([
      "usdc-circle",
      "usdt-tether",
      "pyusd-paypal",
    ]);
    expect(result.series.every((entry) => entry.color === "#64748b")).toBe(true);
    expect(result.series.every((entry) => entry.identity === response.safetyScoreIdentity)).toBe(true);
  });

  it("falls back to all rated cards when the requested cohort has fewer than three members", () => {
    const response = makeReportCardsV9Response({
      cards: [
        makeCard("usde-ethena", "A"),
        makeCard("susde-ethena", "A-"),
        makeCard("usdc-circle", "B+"),
        makeCard("eurc-circle", "B"),
      ],
    });
    const selected = makeSelectedRadarCards(response, ["usde-ethena", "susde-ethena"]);

    const result = buildCompareRadarCohortBaseline(response.cards, selected, "mechanism");

    expect(result.effectiveCohort).toBe("all");
    expect(result.memberCount).toBe(4);
    expect(result.series.map((entry) => entry.card.id)).toEqual(response.cards.map((card) => card.id));
  });
});

describe("deriveComparisonCoins", () => {
  const one = ["usdc"];
  const both = ["usdc", "usdt"];
  const selected = ["dai", "usdt", "usdc"];
  const available = [...both, "dai"];

  it.each([
    ["empty asset map", comparisonInput(one, { assets: [] }), []],
    ["empty selection", comparisonInput([], { assets: one, metadata: one }), []],
    ["missing asset", comparisonInput(both, { assets: one }), one],
    ["missing metadata", comparisonInput(both, { metadata: one }), one],
    ["selection order", comparisonInput(selected, { assets: available, metadata: available }), selected],
  ] as const)("filters and orders coins by selection (%s)", (_, input, expectedIds) => {
    expect(deriveComparisonCoins(input).map((coin) => coin.id)).toEqual(expectedIds);
  });

  it("maps peg, liquidity and safety sources onto the comparison row", () => {
    const [coin] = deriveComparisonCoins({
      ...comparisonInput(one),
      pegCoinMap: new Map([["usdc", makePegSummaryCoin({ id: "usdc", pegScore: 92 })]]),
      dexData: { usdc: makeDexLiquidityData({ liquidityScore: 85 }) },
      cardMap: new Map([["usdc", makeCard("usdc", "A")]]),
    });
    expect(coin).toMatchObject({
      pegDetails: { pegScore: 92 },
      liquidity: { liquidityScore: 85 },
      safetyCard: { grade: "A" },
    });
  });
});

const partialProvenance: NonNullable<SupplyHistoryPoint["supplyProvenance"]> = {
  supplySource: null,
  supplyObservedAt: null,
  supplyChainGuard: makeChainGapGuard(true),
};

describe("deriveSupplySeries", () => {
  it("returns empty array when no histories provided", () => {
    const result = deriveSupplySeries({
      selectedIds: ["usdc", "usdt"],
      histories: [undefined, undefined],
      metaMap: new Map(),
    });
    expect(result).toEqual([]);
  });

  it("builds series from history points with correct timestamp conversion", () => {
    const history = [
      { date: 1700000000, circulatingUsd: 1_000_000, price: 1.0 },
      { date: 1700086400, circulatingUsd: 1_050_000, price: 1.0 },
    ];
    const result = deriveSupplySeries({
      selectedIds: ["usdc"],
      histories: [history],
      metaMap: new Map([["usdc", { name: "USD Coin" }]]),
    });
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("usdc");
    expect(result[0].label).toBe("USD Coin");
    expect(result[0].data[0].ts).toBe(1700000000 * 1000);
    expect(result[0].data[0].value).toBe(1_000_000);
    expect(result[0].data[1].ts).toBe(1700086400 * 1000);
  });

  it("omits a partial-chain remainder instead of plotting it as whole-asset market cap", () => {
    const history: SupplyHistoryPoint[] = [
      { date: 1700000000, circulatingUsd: 1_000_000, price: 1.0, supplyProvenance: null },
      {
        date: 1700086400,
        circulatingUsd: 960_000,
        price: 1.0,
        supplyProvenance: partialProvenance,
      },
      { date: 1700172800, circulatingUsd: 1_010_000, price: 1.0, supplyProvenance: null },
    ];
    const result = deriveSupplySeries({
      selectedIds: ["frxusd-frax"],
      histories: [history],
      metaMap: new Map([["frxusd-frax", { name: "Frax USD" }]]),
    });
    expect(result).toHaveLength(1);
    expect(result[0].data.map((point) => point.value)).toEqual([1_000_000, 1_010_000]);
  });

  it("drops a series whose every recorded point is a partial-chain remainder", () => {
    const result = deriveSupplySeries({
      selectedIds: ["frxusd-frax"],
      histories: [[{ date: 1700000000, circulatingUsd: 960_000, price: 1.0, supplyProvenance: partialProvenance }]],
      metaMap: new Map(),
    });
    expect(result).toEqual([]);
  });

  it("plots a complete amount across an immaterial gap but never compares a change across it", () => {
    const immaterial = { ...partialProvenance, supplyChainGuard: makeChainGapGuard() };
    const [series] = deriveSupplySeries({
      selectedIds: ["frxusd-frax"],
      histories: [[
        { date: 1700000000, circulatingUsd: 900_000, price: 1.0, supplyProvenance: immaterial },
        { date: 1700086400, circulatingUsd: 1_000_000, price: 1.0, supplyProvenance: null },
        { date: 1700172800, circulatingUsd: 1_100_000, price: 1.0, supplyProvenance: immaterial },
        { date: 1700259200, circulatingUsd: 1_200_000, price: 1.0, supplyProvenance: null },
      ]],
      metaMap: new Map(),
    });
    expect(series.data.map((point) => point.value)).toEqual([900_000, 1_000_000, 1_100_000, 1_200_000]);
    const rows = series.data.map((point) => ({ ts: point.ts, "frxusd-frax": point.value }));
    const normalized = normalizeSupplyComparisonData(rows, [series]).rows.map((row) => row["frxusd-frax"]);
    expect(normalized.map((value) => value == null ? null : Math.round(value))).toEqual([null, 0, null, 20]);
  });

  it("reads Compare and share market caps only from complete current amounts", () => {
    const asset = makeStablecoin(identity("usdt-tether"));
    expect(getComparisonSupplyAmount(asset)).toBe(1_000_000);
    expect(getComparisonSupplyAmount({ ...asset, supplyChainGuard: makeChainGapGuard() })).toBe(1_000_000);
    expect(getComparisonSupplyAmount({ ...asset, supplyChainGuard: makeChainGapGuard(true) })).toBeNull();
    expect(getComparisonSupplyAmount({ ...asset, supplyChainGuard: { malformed: true } as never })).toBeNull();
  });
});

function flowSelection() {
  return { selectedIds: ["usdc"], metaMap: new Map([["usdc", { symbol: "USDC" }]]) };
}

describe("deriveFlowSeries", () => {
  function flowSeries(detail?: MintBurnPerCoinResponse) {
    return deriveFlowSeries({ ...flowSelection(), flowDetails: [detail] });
  }

  it.each([
    ["undefined detail", undefined],
    ["empty hourly array", makeFlowDetail()],
  ] as const)("returns no series for %s", (_, detail) => {
    expect(flowSeries(detail)).toEqual([]);
  });

  it("builds flow series from hourly buckets with correct timestamp conversion", () => {
    const detail = makeFlowDetail({
      mintVolumeUsd: 100,
      burnVolumeUsd: 50,
      netFlowUsd: 50,
      hourlyScope: { chainIds: ["tron"], label: "Tron-only" },
      mintCount: 1,
      burnCount: 1,
      hourly: [
        { hourTs: 1700000000, netFlowUsd: 50_000, mintVolumeUsd: 100_000, burnVolumeUsd: 50_000 },
        { hourTs: 1700003600, netFlowUsd: -20_000, mintVolumeUsd: 0, burnVolumeUsd: 20_000 },
      ],
      updatedAt: 1700010000,
    });
    const result = flowSeries(detail);
    expect(result).toHaveLength(1);
    expect(result[0].label).toBe("USDC");
    expect(result[0].hourlyScopeLabel).toBe("Tron-only");
    expect(result[0].data[0].ts).toBe(1700000000 * 1000);
    expect(result[0].data[0].netFlowUsd).toBe(50_000);
    expect(result[0].data[1].netFlowUsd).toBe(-20_000);
  });

  it("omits null and partial-valuation hours instead of plotting them as zero", () => {
    const detail = makeFlowDetail({
      hourly: [
        { hourTs: 1700000000, netFlowUsd: 10, mintVolumeUsd: 10, burnVolumeUsd: 0, valuation: "complete" },
        { hourTs: 1700003600, netFlowUsd: 5, mintVolumeUsd: 5, burnVolumeUsd: 0, valuation: "partial" },
        { hourTs: 1700007200, netFlowUsd: null, mintVolumeUsd: 0, burnVolumeUsd: 0, valuation: "partial" },
        { hourTs: 1700010800, netFlowUsd: -3, mintVolumeUsd: 0, burnVolumeUsd: 3 },
      ],
    });
    const [series] = flowSeries(detail);
    expect(series.data).toEqual([
      { ts: 1700000000 * 1000, netFlowUsd: 10 },
      { ts: 1700010800 * 1000, netFlowUsd: -3 },
    ]);
    expect(series.unavailableHours).toBe(2);
    // The legacy hour without `valuation` stays plotted but is counted as coverage unknown.
    expect(series.unknownCoverageHours).toBe(1);
  });

  it("counts a scan-uncovered hour as unavailable without attributing it to valuation", () => {
    const detail = makeFlowDetail({
      hourly: [
        { hourTs: 1700000000, netFlowUsd: 10, mintVolumeUsd: 10, burnVolumeUsd: 0, valuation: "complete",
          scanCoverage: { complete: true, unavailableReason: null } },
        { hourTs: 1700003600, netFlowUsd: null, mintVolumeUsd: 5, burnVolumeUsd: 0, valuation: "complete",
          scanCoverage: { complete: false, unavailableReason: "scan-coverage-incomplete" } },
      ],
    });
    const [series] = flowSeries(detail);
    expect(series.data).toEqual([{ ts: 1700000000 * 1000, netFlowUsd: 10 }]);
    expect(series.unavailableHours).toBe(1);
    expect(series.unknownCoverageHours).toBe(0);
  });
});

describe("deriveFlowCardData", () => {
  function flowCard(overrides: Partial<MintBurnCoinFlow>) {
    const coin = makeInactiveMintBurnFlowCoin({
      stablecoinId: "usdc",
      pressureShiftState: "stable",
      netFlowDirection24h: "minting",
      netFlow7dUsd: 7000,
      netFlow30dUsd: 30000,
      netFlow90dUsd: 90000,
      ...overrides,
    });
    return deriveFlowCardData({ ...flowSelection(), flowCoinMap: new Map([["usdc", coin]]) })[0];
  }

  it("maps flow coin fields correctly", () => {
    const card = flowCard({
      netFlow24hUsd: 500_000,
      pressureShiftScore: 0.75,
      netFlowDirection24h: "minting",
      pressureShiftState: "worsening",
    });
    expect(card.netFlow24h).toEqual({
      valueUsd: 500_000,
      completeness: "unknown",
      note: expect.stringMatching(/coverage unknown/i),
    });
    expect(card.pressureShiftScore).toBe(0.75);
    expect(card.netFlowDirection24h).toBe("minting");
    expect(card.pressureShiftState).toBe("worsening");
  });

  it("keeps a null wire direction unavailable instead of defaulting it to inactive", () => {
    const card = flowCard({ netFlowDirection24h: null, netFlow24hUsd: null, has24hActivity: true });
    expect(card.netFlowDirection24h).toBeNull();
    expect(card.netFlow24h.valueUsd).toBeNull();
  });

  it("keeps unknown scan activity unavailable in comparison cards", () => {
    const card = flowCard({
      has24hActivity: null,
      netFlowDirection24h: null,
      netFlow24hUsd: null,
      netFlow7dUsd: null,
      netFlow30dUsd: null,
      netFlow90dUsd: null,
      pressureShiftScore: null,
      pressureShiftState: "nr",
    });
    expect(card.netFlowDirection24h).toBeNull();
    expect(card.pressureShiftScore).toBeNull();
    expect(card.pressureShiftState).toBe("nr");
    expect(card.netFlow24h.valueUsd).toBeNull();
  });

  it("withholds net, pressure, and unproven direction for a partial 24h window", () => {
    const card = flowCard({
      has24hActivity: true,
      netFlow24hUsd: -2_000,
      netFlowDirection24h: "burning",
      pressureShiftScore: -40,
      pressureShiftState: "worsening",
      valuation: makeMintBurnCoinValuation({
        completeness: "partial",
        mintCompleteness: "partial",
        unpricedMintEventCount: 3,
      }),
    });
    // Unpriced mints could lift the net above zero, so "burning" is not proven.
    expect(card.netFlowDirection24h).toBeNull();
    expect(card.netFlow24h.valueUsd).toBeNull();
    expect(card.netFlow24h.note).toContain("3 mint / 0 burn events unpriced");
    expect(card.pressureShiftScore).toBeNull();
    expect(card.pressureShiftState).toBe("nr");
    expect(card.pressureUnavailableNote).toMatch(/partial valuation/i);
  });
});

it("normalizes GHO only after its reviewed perimeter change, leaving USDT unchanged", () => {
  const data = [697_750_000, 268_200_000, 268_200_000, 536_400_000].map((value, i) => ({
    ts: Date.UTC(2026, 10, 12 + i), "gho-aave": value, "usdt-tether": 100,
  }));
  const series = [{ id: "gho-aave" }, { id: "usdt-tether" }];
  expect(normalizeSupplyComparisonData(data, series).anchors["gho-aave"]).toMatchObject({ ts: data[2].ts, value: 268_200_000 });
  const values = (rows: typeof data) => normalizeSupplyComparisonData(rows, series).rows
    .map((row) => [row["gho-aave"], row["usdt-tether"]]);
  expect(values(data)).toEqual([[null, 0], [null, 0], [0, 0], [100, 0]]);
  expect(values(data.slice(0, 1))).toEqual([[0, 0]]);
  expect(values(data.slice(2))).toEqual([[0, 0], [100, 0]]);
});

function build(ids: string[]) {
  return buildCompareSelectionInsights({ selectedIds: ids });
}

describe("buildCompareSelectionInsights", () => {
  it("reads an all-fixed-peg USD set as a same-peg substitution decision", () => {
    const insights = build(["usdc-circle", "usdt-tether"])!;
    expect(insights.lens).toContain("Same-peg peer set");
    expect(insights.structure).toContain("Common peg target: US Dollar");
  });

  it("names exceptional members, most critical first", () => {
    const insights = buildCompareSelectionInsights({
      selectedIds: ["usdc-circle", "usdt-tether", "usds-sky"],
      coinStatesById: new Map<string, readonly CoinState[]>([
        ["usdc-circle", [{ kind: "dews", band: "ALERT" }]],
        ["usds-sky", [{ kind: "critical", notice: { type: "danger", title: "Chain halted" } }]],
      ]),
    })!;
    expect(insights.exceptional.map((member) => [member.symbol, member.state.kind])).toEqual([["USDS", "critical"], ["USDC", "dews"]]);
    expect(insights.lens).toContain("Same-peg peer set with 2 members in an exceptional state");
    expect(build(["usdc-circle", "usdt-tether"])!.exceptional).toEqual([]);
  });

  it("builds set claims and detail links from registry meta for every selected coin", () => {
    const insights = build(["usdc-circle", "usdt-tether"])!;
    expect(insights.cohort).toContain("Shared governance model across the set");
    expect(insights.structure).toContain("Shared backing profile");
    expect(insights.links).toEqual([
      { id: "usdc-circle", symbol: "USDC" },
      { id: "usdt-tether", symbol: "USDT" },
    ]);
    expect(`${insights.cohort} ${insights.structure}`).not.toContain("still loading");
  });

  it("does not claim a shared model from an admitted subset that differs from the selection", () => {
    const insights = build(["usdc-circle", "ousd-origin-protocol"])!;
    expect(insights.cohort).toBe("Mixed governance models across the selected assets.");
    expect(insights.structure).toContain("Mixed backing structures across the set.");
    expect(insights.links.map((link) => link.id)).toEqual(["usdc-circle", "ousd-origin-protocol"]);
  });

  it.each([
    ["usde-ethena", "susde-ethena"],
    ["usyc-hashnote", "ustb-superstate"],
  ])("omits the peg-cleaner read and peg target for a NAV-bearing set (%s)", (...ids) => {
    const insights = build(ids)!;
    expect(insights.lens).toBeNull();
    expect(insights.structure).not.toContain("Common peg target");
    expect(insights.structure).toContain("Shared backing profile");
  });
});

describe("static compare links", () => {
  it("links a coin's curated pair, or prefills the picker through a fragment, never a ?coins= facet", () => {
    expect(buildStaticCompareHref(["usdg-paxos"])).toBe("/compare/usdc-circle-vs-usdg-paxos/");
    expect(buildStaticCompareHref(["unknown-coin"])).toBe("/compare/#coins=unknown-coin");
    expect(buildStaticCompareHref(["unknown-coin"])).not.toContain("?");
  });

  it("links two coins' curated pair in either order, and prefills anything else", () => {
    expect(buildStaticCompareHref(["usdc-circle", "usdt-tether"])).toBe("/compare/usdt-tether-vs-usdc-circle/");
    expect(buildStaticCompareHref(["usdt-tether", "usdc-circle", "usde-ethena"])).toBe(
      "/compare/#coins=usdt-tether,usdc-circle,usde-ethena",
    );
  });

  it("round-trips the prefill fragment and ignores other hashes", () => {
    const url = buildComparePrefillUrl(["usdt-tether", "usdc-circle"]);
    expect(parseComparePrefillHash(url.slice(url.indexOf("#")))).toEqual(["usdt-tether", "usdc-circle"]);
    expect(parseComparePrefillHash("#faq")).toBeNull();
    expect(parseComparePrefillHash("#coins=")).toBeNull();
    expect(parseComparePrefillHash("#coins=%E0%A4%A,usdc-circle")).toEqual(["usdc-circle"]);
  });
});

describe("primary profile comparison", () => {
  it.each([
    ["usde-ethena", "usde-ethena-vs-susde-ethena", "sUSDe"],
    ["susde-ethena", "usde-ethena-vs-susde-ethena", "USDe"],
    ["usdg-paxos", "usdc-circle-vs-usdg-paxos", "USDC"],
    ["paxg-paxos", "paxg-paxos-vs-xaut-tether", "XAUT"],
    ["usdc-circle", "usdt-tether-vs-usdc-circle", "USDT"],
  ])("links %s to the relevant existing brief", (coinId, slug, benchmarkSymbol) => {
    expect(getPrimaryStaticComparisonLinkForCoin(coinId)).toEqual({
      href: `/compare/${slug}/`,
      benchmarkSymbol,
    });
  });

  it("leaves coins without a brief to the caller's live-tool fallback", () => {
    expect(getPrimaryStaticComparisonLinkForCoin("unknown-coin")).toBeNull();
  });
});

describe("buildCompareShareFooter", () => {
  it("appends the producer generation to the existing footer line", () => {
    expect(buildCompareShareFooter(1_700_000_000)).toBe(
      "pharos.watch/compare · As of 14 Nov 2023, 22:13 UTC",
    );
  });

  it("omits the stamp when no producer clock is available", () => {
    expect(buildCompareShareFooter(null)).toBe("pharos.watch/compare");
  });
});
