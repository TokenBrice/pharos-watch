import { describe, expect, it } from "vitest";
import { makeV9Card } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PartialCard, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { NUMERIC_INPUT_STATES } from "@shared/test-utils/boundary-contract-vectors.test-support";
import { projectV9TableCard } from "@shared/lib/report-cards-v9-projections";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { resolveSafetyCardTopDriver } from "@/components/safety-scores/safety-card-helpers";
import {
  buildSafetyPegTypeMap,
  buildV9GradeCounts,
  buildV9HeadlineStats,
  buildV9PillarAverages,
  buildV9SupplyMix,
  excludeTokenizedFundCards,
  filterAndSortV9Cards,
  formatSafetyCardTopDriverExport,
  groupV9CardsByGrade,
  resolveSafetyCardMeta,
} from "./v9-view-model";

function buildSafetyMcapMap(
  peggedAssets?: Array<{
    id: string;
    circulating?: Record<string, number> | null;
  }>,
): Map<string, number | null> {
  if (!peggedAssets) return new Map();
  return new Map(
    peggedAssets.map((asset) => [asset.id, getCirculatingRawOrNull(asset)]),
  );
}

describe("Safety Scores view model", () => {
  const cards = [
    makeV9Card({ id: "asset-a", grade: "A", score: 90 }),
    makeV9Card({ id: "asset-b", grade: "B+", score: 80 }),
    makeV9Card({
      id: "asset-c",
      grade: "C",
      score: 60,
      pillars: {
        backing: { ...makeV9Card().pillars.backing, score: 70 },
        exit: { ...makeV9Card().pillars.exit, score: 40 },
        control: { ...makeV9Card().pillars.control, score: 60 },
      },
    }),
  ].map(projectV9TableCard);

  it("groups and counts grades using the existing grade sections", () => {
    expect(buildV9GradeCounts(cards)).toMatchObject({ A: 1, B: 1, C: 1 });
    expect(groupV9CardsByGrade(cards).map((group) => group.grade)).toEqual(["A", "B", "C"]);
  });

  it("builds the existing hero metrics from scores and supply", () => {
    const stats = buildV9HeadlineStats(cards, new Map([
      ["asset-a", 60],
      ["asset-b", 30],
      ["asset-c", 10],
    ]));

    expect(stats[0]).toMatchObject({ label: "Ecosystem avg.", value: "77" });
    expect(stats[1]).toMatchObject({ label: "Supply in A/B", value: "90%" });
    expect(stats).toHaveLength(2);
  });

  it("weights the rated grade mix by observed supply, matching the A/B headline", () => {
    expect(buildV9SupplyMix(cards, new Map([["asset-a", 60], ["asset-b", 30], ["asset-c", 10]]))).toEqual({
      supplyByGrade: { A: 60, B: 30, C: 10, D: 0, F: 0 },
      totalSupply: 100,
      observedCount: 3,
      ratedCount: 3,
    });
  });

  it("excludes unobserved and unrated supply from the supply mix instead of counting zero", () => {
    const input = [...cards, projectV9TableCard(makeV9Card({ id: "nr", score: null, grade: "NR" }))];
    expect(buildV9SupplyMix(input, new Map([["asset-a", 30], ["asset-c", 70], ["nr", 900]]))).toEqual({
      supplyByGrade: { A: 30, B: 0, C: 70, D: 0, F: 0 },
      totalSupply: 100,
      observedCount: 2,
      ratedCount: 3,
    });
    expect(buildV9SupplyMix(cards, buildSafetyMcapMap())).toMatchObject({ totalSupply: 0, observedCount: 0, ratedCount: 3 });
    expect(buildV9SupplyMix([projectV9TableCard(makeV9Card({ score: null, grade: "NR" }))], new Map())).toBeNull();
  });

  it("averages all three pillars over rated cards and flags the weakest", () => {
    expect(buildV9PillarAverages(cards)).toEqual([
      { pillar: "backing", label: "Backing", average: 77, scoredCount: 3, isLowest: false },
      { pillar: "exit", label: "Exit", average: 68, scoredCount: 3, isLowest: true },
      { pillar: "control", label: "Economic Control", average: 76, scoredCount: 3, isLowest: false },
    ]);
    expect(buildV9PillarAverages([projectV9TableCard(makeV9Card({ score: null, grade: "NR" }))])).toEqual([]);
  });

  it("omits headline statistics for an entirely unrated universe", () => {
    expect(buildV9HeadlineStats([projectV9TableCard(makeV9Card({ score: null, grade: "NR" }))], new Map())).toEqual([]);
  });

  it("excludes unrated supply from the headline denominator", () => {
    const input = [...cards, projectV9TableCard(makeV9Card({ id: "nr", score: null, grade: "NR" }))];
    const stats = buildV9HeadlineStats(input, new Map([["asset-a", 30], ["asset-c", 70], ["nr", 900]]));
    expect(stats[0]).toMatchObject({ value: "77" });
    expect(stats[1]).toMatchObject({ value: "30%" });
  });

  it("keeps score headlines available when the independent supply query is absent", () => {
    const stats = buildV9HeadlineStats(cards, buildSafetyMcapMap());
    expect(stats[0].value).toBe("77");
    expect(stats[1]).toMatchObject({ value: "Unavailable", detail: "Supply unavailable" });
    expect(buildV9PillarAverages(cards).find((entry) => entry.isLowest)?.pillar).toBe("exit");
  });

  it.each(NUMERIC_INPUT_STATES)("keeps $state supply distinct in safety headlines", ({ state, value }) => {
    const map = buildSafetyMcapMap([{
      id: "asset-a", circulating: value === undefined ? undefined : { peggedUSD: value as number },
    }]);
    const expected = { absent: null, null: null, nan: null, infinite: null, negative: null, zero: 0, positive: 100 };
    expect(map.get("asset-a")).toBe(expected[state]);
    const stats = buildV9HeadlineStats([cards[0]], map);
    expect(stats[1].value).toBe(state === "positive" ? "100%" : "Unavailable");
    if (state === "zero") expect(stats[1].detail).toBe("$0.00");
  });

  it("distinguishes invalid and empty buckets from observed zero and sorts unavailable last", () => {
    const map = buildSafetyMcapMap([
      { id: "asset-a", circulating: {} },
      { id: "asset-b", circulating: { peggedUSD: 0 } },
      { id: "asset-c", circulating: { peggedUSD: Number.NaN } },
    ]);
    expect([...map.values()]).toEqual([null, 0, null]);
    expect(filterAndSortV9Cards(cards, {
      gradeFilter: "all", pegFilter: "all", pegTypeMap: new Map(), sortKey: "mcap", mcapMap: map,
    }).map((card) => card.id)).toEqual(["asset-b", "asset-a", "asset-c"]);
    expect(filterAndSortV9Cards(cards, {
      gradeFilter: "all", pegFilter: "all", pegTypeMap: new Map(), sortKey: "mcap", sortDirection: "asc", mcapMap: map,
    }).map((card) => card.id)).toEqual(["asset-b", "asset-a", "asset-c"]);
    expect(buildV9HeadlineStats(cards, map)[1]).toMatchObject({
      label: "Known supply in A/B", value: "Unavailable",
    });
    expect(buildV9HeadlineStats(cards, map)[1].detail).toContain("1/3 rated assets observed");
  });

  it("discloses partial rated supply instead of claiming a complete A/B share", () => {
    const stats = buildV9HeadlineStats(cards, buildSafetyMcapMap([
      { id: "asset-a", circulating: { peggedUSD: 100 } },
      { id: "asset-c", circulating: {} },
    ]));
    expect(stats[1]).toMatchObject({ label: "Known supply in A/B", value: "100%" });
    expect(stats[1].detail).toContain("1/3 rated assets observed");
  });

  it("renders measured-zero dollars with an unavailable zero-denominator percentage", () => {
    const map = buildSafetyMcapMap(cards.map((card) => ({ id: card.id, circulating: { peggedUSD: 0 } })));
    expect(buildV9HeadlineStats(cards, map)[1]).toMatchObject({
      label: "Supply in A/B", value: "Unavailable", detail: "$0.00",
    });
  });

  it("derives peg buckets from the client registry instead of the optional stablecoins read", () => {
    const realCards = [
      makeV9Card({ id: "usdc-circle" }),
      makeV9Card({ id: "xaut-tether" }),
      makeV9Card({ id: "fpi-frax" }),
      makeV9Card({ id: "gelt-tether" }),
    ].map(projectV9TableCard);
    const pegTypeMap = buildSafetyPegTypeMap(realCards);

    expect(pegTypeMap.get("usdc-circle")).toBe("peggedUSD");
    expect(pegTypeMap.get("xaut-tether")).toBe("peggedGOLD");
    // Variable and OTHER pegs have no canonical type but still carry a filter bucket.
    expect(pegTypeMap.get("fpi-frax")).toBe("peggedVAR");
    expect(pegTypeMap.get("gelt-tether")).toBe("peggedOTHER");
    const options = { gradeFilter: "all" as const, sortKey: "overall" as const, mcapMap: new Map<string, number | null>() };
    expect(filterAndSortV9Cards(realCards, { ...options, pegFilter: "usd", pegTypeMap }).map((card) => card.id)).toEqual(["usdc-circle"]);
    expect(filterAndSortV9Cards(realCards, { ...options, pegFilter: "commodities", pegTypeMap }).map((card) => card.id)).toEqual(["xaut-tether"]);
    expect(filterAndSortV9Cards(realCards, { ...options, pegFilter: "fiat-non-usd", pegTypeMap }).map((card) => card.id).sort()).toEqual([
      "fpi-frax",
      "gelt-tether",
    ]);
  });

  it("filters by search query across coin name, symbol, and id, and supports ascending/coin sorting", () => {
    const realCards = [
      makeV9Card({ id: "usdc-circle", score: 85, grade: "A" }),
      makeV9Card({ id: "eurs-stasis", score: 70, grade: "B" }),
      makeV9Card({ id: "usdt-tether", score: 65, grade: "B-" }),
    ].map(projectV9TableCard);
    const base = {
      gradeFilter: "all" as const,
      pegFilter: "all" as const,
      pegTypeMap: buildSafetyPegTypeMap(realCards),
      sortKey: "overall" as const,
      mcapMap: new Map<string, number | null>(),
    };

    expect(filterAndSortV9Cards(realCards, { ...base, searchQuery: "tether" }).map((c) => c.id)).toEqual(["usdt-tether"]);
    expect(filterAndSortV9Cards(realCards, { ...base, searchQuery: "USDC" }).map((c) => c.id)).toEqual(["usdc-circle"]);
    expect(filterAndSortV9Cards(realCards, { ...base, sortDirection: "asc" }).map((c) => c.id)).toEqual([
      "usdt-tether",
      "eurs-stasis",
      "usdc-circle",
    ]);
    expect(filterAndSortV9Cards(realCards, { ...base, sortKey: "coin", sortDirection: "asc" }).map((c) => c.id)).toEqual([
      "eurs-stasis",
      "usdc-circle",
      "usdt-tether",
    ]);
    expect(resolveSafetyCardMeta(realCards[0])).toEqual({
      name: "USD Coin",
      symbol: "USDC",
      pegLabel: "USD",
    });
  });

  it("separates Pipeline gap from NR and keeps partial ratings ranked without filling missing pillars", () => {
    const gap = makeReportCardsV9PipelineGapCard("control", "A", { id: "gap" });
    const partial = makeReportCardsV9PartialCard("exit", "B", { id: "partial", score: 75 });
    const nr = makeV9Card({ id: "nr", score: null, grade: "NR", ratingStatus: "not-rated" });
    // The page consumes the table projection, including its published mint seam.
    const input = [gap, nr, partial].map(projectV9TableCard);
    expect(buildV9GradeCounts(input)).toMatchObject({ B: 1, NR: 1, F: 0, "pipeline-gap": 1 });
    expect(groupV9CardsByGrade(input).map((group) => group.grade)).toEqual(["B", "NR", "pipeline-gap"]);
    const options = { gradeFilter: "pipeline-gap" as const, pegFilter: "all" as const, pegTypeMap: new Map<string, string>(), sortKey: "overall" as const, mcapMap: new Map([["partial", 100], ["gap", 900]]) };
    expect(filterAndSortV9Cards(input, options).map((card) => card.id)).toEqual(["gap"]);
    expect(filterAndSortV9Cards(input, { ...options, gradeFilter: "all", sortKey: "control" }).map((card) => card.id)).toEqual(["partial", "gap", "nr"]);
    expect(buildV9HeadlineStats(input, options.mcapMap)[0]).toMatchObject({ value: "75" });
    expect(buildV9PillarAverages(input)).toEqual([
      { pillar: "backing", label: "Backing", average: 80, scoredCount: 1, isLowest: true },
      { pillar: "control", label: "Economic Control", average: 80, scoredCount: 1, isLowest: true },
    ]);
    expect(partial.pillars.exit.score).toBeNull();
    expect(gap.score).toBeNull();
    expect(resolveSafetyCardTopDriver(input[2]!)).toBeNull();
    expect(formatSafetyCardTopDriverExport(input[2]!)).toBe("Exit excluded · awaiting curation");
    expect(formatSafetyCardTopDriverExport(input[0]!)).not.toMatch(/\(A\)|\(B\)/);
  });

  it("excludes tokenized funds from Safety Scores rankings and views", () => {
    const mixed = [
      makeV9Card({ id: "usdc-circle", grade: "A", score: 85 }),
      makeV9Card({ id: "usdtb-ethena", grade: "C+", score: 62 }),
      makeV9Card({ id: "buidl-blackrock", grade: "NR", score: null, ratingStatus: "not-rated" }),
      makeV9Card({ id: "usyc-hashnote", grade: "NR", score: null, ratingStatus: "not-rated" }),
    ].map(projectV9TableCard);
    expect(excludeTokenizedFundCards(mixed).map((c) => c.id)).toEqual(["usdc-circle", "usdtb-ethena"]);
  });
});
