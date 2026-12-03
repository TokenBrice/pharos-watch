import { describe, expect, it, vi } from "vitest";
import { makeAltPegCoin, makeStablecoin } from "@shared/test-utils/stablecoin";
import { CORE_NON_USD_IDS, coreNonUsdRows } from "@shared/test-utils/alt-peg-fixtures";
import { getCoreNonUsdPeg } from "@shared/lib/alt-peg-snapshot";
import { CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC } from "@shared/lib/stablecoins/aggregate-universe";
import { NonUsdShareResponseSchema } from "@shared/types/supply";
import { buildAltPegSnapshot, buildAltPegTrendStats, parseAltPegParam } from "@/lib/alt-peg-market";
import {
  coinEmblemSize,
  FIAT_MAP_SIZE_CEIL,
  SIZE_CEIL,
  SIZE_FLOOR,
  sizeCapMarketCap,
  SHELF_SIZE_CEIL,
} from "@/lib/alt-peg-sizing";
import type { StablecoinData } from "@shared/types/supply";
import { buildPegDiversityHero, PEG_HOME_RADIUS_PX } from "@/lib/alt-peg-hero";
import { CLIENT_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { CLIENT_CORE_AGGREGATE_ACTIVE_IDS } from "@shared/lib/stablecoins/aggregate-client-registry";
import * as logos from "@/lib/logos";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { buildPegAtAGlanceRows, buildUpcomingPegCoinEntries } from "../peg-hub-content";

describe("alt-peg-market", () => {
  const coin = (id: string, cap: number | null) => cap === null ? { ...makeAltPegCoin(id, 0), circulating: {} } : makeAltPegCoin(id, cap);
  const complete = (caps: Record<string, number | null | "omit">, extra: ReturnType<typeof makeAltPegCoin>[] = []) =>
    [...extra, ...coreNonUsdRows(coin, caps)];

  it("joins live rows to tracked metadata and filters out USD assets", () => {
    const snapshot = buildAltPegSnapshot(complete(
      { "eurc-circle": 55_000_000, "brz-transfero": 12_000_000, "paxg-paxos": 18_000_000 },
      [makeAltPegCoin("usdc-circle", 120_000_000)],
    ));

    expect(snapshot.altCoinCount).toBe(CORE_NON_USD_IDS.length);
    expect(snapshot.altSupplyUnavailableCount).toBe(0);
    expect(snapshot.totalMarketCap).toBe(205_000_000);
    expect(snapshot.altMarketCap).toBe(85_000_000);
    expect(snapshot.altSharePct).toBeNull(); // core USD members are absent from this fixture
    expect(snapshot.nonCommodityMarketCap).toBe(67_000_000);
    expect(snapshot.commoditySharePct).toBeCloseTo(21.18, 1);
  });

  it("ranks peg distribution rows by market cap and exposes leader links", () => {
    const snapshot = buildAltPegSnapshot(complete({ "eurc-circle": 60_000_000, "brz-transfero": 15_000_000, "paxg-paxos": 25_000_000 }));

    expect(snapshot.distributionRows.slice(0, 3).map((row) => row.peg)).toEqual(["EUR", "GOLD", "BRL"]);
    expect(snapshot.distributionRows[0]?.leaderHref).toBe("/stablecoin/eurc-circle/");
    expect(snapshot.distributionRows[0]?.href).toBe("/stablecoins/eur/");
    expect(snapshot.distributionRows[1]?.group).toBe("Commodity");
  });

  it("keeps an unavailable EUR coin visible without publishing a zero cap or share", () => {
    const eurIds = CORE_NON_USD_IDS.filter((id) => getCoreNonUsdPeg(id) === "EUR");
    const snapshot = buildAltPegSnapshot(complete(Object.fromEntries(eurIds.map((id) => [id, null]))));
    expect(snapshot.altSupplyUnavailableCount).toBe(eurIds.length);
    expect(snapshot.commoditySharePct).toBeNull();
    expect(snapshot.distributionRows.find((row) => row.peg === "EUR")).toMatchObject({
      marketCap: null, sharePct: null, supplyObservedCount: 0, supplyUnavailableCount: eurIds.length,
    });
  });

  it("publishes mixed coverage as a known subtotal and withholds complete shares", () => {
    const snapshot = buildAltPegSnapshot(complete({ "eurc-circle": 100, "eurs-stasis": null }));
    expect(snapshot.altMarketCap).toBe(100);
    expect(snapshot.distributionRows[0]).toMatchObject({
      peg: "EUR", marketCap: 100, sharePct: null, supplyObservedCount: expect.any(Number), supplyUnavailableCount: 1,
      leaderHref: "/stablecoin/eurc-circle/",
    });
  });

  it("counts a core coin missing from the list as unavailable, never as complete", () => {
    const snapshot = buildAltPegSnapshot(complete({ "eurc-circle": 100, "eurs-stasis": "omit" }));
    expect(snapshot.altCoinCount).toBe(CORE_NON_USD_IDS.length);
    expect(snapshot.altSupplyUnavailableCount).toBe(1);
    expect(snapshot.commoditySharePct).toBeNull();
    expect(snapshot.distributionRows.find((row) => row.peg === "EUR")?.supplyUnavailableCount).toBe(1);
  });

  it("distinguishes explicit zero from empty and invalid supply buckets", () => {
    const zero = buildAltPegSnapshot(complete({}));
    expect(zero.altMarketCap).toBe(0);
    expect(zero.altSupplyUnavailableCount).toBe(0);
    const unavailableBuckets: Record<string, number>[] = [{}, { usd: Number.NaN }, { usd: -1 }];
    for (const circulating of unavailableBuckets) {
      const missing = buildAltPegSnapshot([{ ...makeAltPegCoin("eurs-stasis", 0), circulating }]);
      expect(missing.totalMarketCap).toBeNull();
      expect(missing.altMarketCap).toBeNull();
    }
    expect(buildAltPegSnapshot([]).totalMarketCap).toBeNull();
  });

  it("builds one-year trend deltas from historical share points", () => {
    const stats = buildAltPegTrendStats([
      {
        date: 1_700_000_000,
        commodityShare: 1,
        fiatNonUsdShare: 1,
        commodity: 10,
        fiatNonUsd: 10,
        total: 1_000,
      },
      {
        date: 1_700_000_000 + 366 * 86400,
        commodityShare: 1.5,
        fiatNonUsdShare: 1.1,
        commodity: 20,
        fiatNonUsd: 18,
        total: 1_200,
      },
    ]);

    expect(stats?.latestSharePct).toBeCloseTo(2.6, 5);
    expect(stats?.latestAltMarketCap).toBe(38);
    expect(stats?.yearlyShareDeltaPctPoints).toBeCloseTo(0.6, 5);
    expect(stats?.yearlyMarketCapChangePct).toBeCloseTo(90, 5);
  });

  it("selects the newest reference at or before the exact yearly cutoff", () => {
    const cutoff = 1_700_000_000;
    const point = (date: number, value: number) => ({
      date, commodityShare: value, fiatNonUsdShare: 0, commodity: value * 10, fiatNonUsd: 0, total: 1_000,
    });
    expect(buildAltPegTrendStats([
      point(cutoff - 100, 1), point(cutoff, 2), point(cutoff + 1, 3),
      point(cutoff + 365 * 86400, 5),
    ])).toEqual({
      latestDate: cutoff + 365 * 86400, latestSharePct: 5, latestCoverageIncomplete: true, latestAltMarketCap: 50,
      yearlyShareDeltaPctPoints: 3, yearlyMarketCapChangePct: 150,
      valueCoverageIncomplete: true,
    });
  });

  it("leaves yearly deltas unknown with less than a year of history", () => {
    expect(buildAltPegTrendStats([
      { date: 1, commodityShare: 1, fiatNonUsdShare: 0, commodity: 10, fiatNonUsd: 0, total: 100 },
      { date: 365 * 86400, commodityShare: 2, fiatNonUsdShare: 0, commodity: 20, fiatNonUsd: 0, total: 100 },
    ])).toMatchObject({ yearlyShareDeltaPctPoints: null, yearlyMarketCapChangePct: null });
  });

  it("preserves measured zero without dividing by zero reference capital", () => {
    expect(buildAltPegTrendStats([
      { date: 1, commodityShare: 0, fiatNonUsdShare: 0, commodity: 0, fiatNonUsd: 0, total: 100 },
      { date: 1 + 365 * 86400, commodityShare: 2, fiatNonUsdShare: 0, commodity: 0, fiatNonUsd: 20, total: 100 },
    ])).toEqual({
      latestDate: 1 + 365 * 86400, latestSharePct: 2, latestCoverageIncomplete: true, latestAltMarketCap: 20,
      yearlyShareDeltaPctPoints: 2, yearlyMarketCapChangePct: null,
      valueCoverageIncomplete: true,
    });
  });

  it.each([undefined, null, { basis: "interior-gap-prior-value" as const, total: 0.99, commodity: 1, fiatNonUsd: 1 },
    { basis: "interior-gap-prior-value" as const, total: 1, commodity: 0.8, fiatNonUsd: 1 }])(
    "qualifies annual comparisons when either snapshot has partial or unknown coverage (%j)", (coverage) => {
      const complete = { basis: "interior-gap-prior-value" as const, total: 1, commodity: 1, fiatNonUsd: 1 };
      const old = { date: 1, commodityShare: 1, fiatNonUsdShare: 0, commodity: 10, fiatNonUsd: 0, total: 100 };
      const latest = { ...old, date: 1 + 365 * 86400, commodity: 20, coverage: complete };
      expect(buildAltPegTrendStats([{ ...old, coverage }, latest])?.valueCoverageIncomplete).toBe(true);
      expect(buildAltPegTrendStats([{ ...old, coverage: complete }, { ...latest, coverage }])?.valueCoverageIncomplete).toBe(true);
      expect(buildAltPegTrendStats([{ ...old, coverage: complete }, latest])?.valueCoverageIncomplete).toBe(false);
    },
  );

  it("withholds 1-year deltas when the window spans a market-wide perimeter change and resumes after", () => {
    const complete = { basis: "interior-gap-prior-value" as const, total: 1, commodity: 1, fiatNonUsd: 1 };
    const partial = { basis: "interior-gap-prior-value" as const, total: 0.99, commodity: 1, fiatNonUsd: 1 };
    const cutover = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC;
    const across = buildAltPegTrendStats([
      { date: cutover - 360 * 86400, commodityShare: 2, fiatNonUsdShare: 1.5, commodity: 20, fiatNonUsd: 15, total: 1_000, coverage: partial },
      { date: cutover + 5 * 86400, commodityShare: 2, fiatNonUsdShare: 0.4, commodity: 20, fiatNonUsd: 4, total: 980, coverage: complete },
    ]);
    expect(across).toEqual({
      latestDate: cutover + 5 * 86400,
      latestSharePct: 2.4,
      latestCoverageIncomplete: false,
      latestAltMarketCap: 24,
      yearlyShareDeltaPctPoints: null,
      yearlyMarketCapChangePct: null,
      yearlyDeltaWithheldReason: "perimeter-change",
      valueCoverageIncomplete: false,
    });

    const postOnly = buildAltPegTrendStats([
      { date: cutover, commodityShare: 2, fiatNonUsdShare: 0.5, commodity: 20, fiatNonUsd: 5, total: 1_000, coverage: complete },
      { date: cutover + 365 * 86400, commodityShare: 2.5, fiatNonUsdShare: 1, commodity: 25, fiatNonUsd: 10, total: 1_000, coverage: complete },
    ]);
    expect(postOnly?.yearlyDeltaWithheldReason).toBeUndefined();
    expect(postOnly?.yearlyShareDeltaPctPoints).toBeCloseTo(1, 5);
    expect(postOnly?.yearlyMarketCapChangePct).toBeCloseTo(40, 5);
  });

  it("returns no trend for absent or empty history", () => {
    expect(buildAltPegTrendStats()).toBeNull();
    expect(buildAltPegTrendStats([])).toBeNull();
  });

  it.each(["commodityShare", "fiatNonUsdShare", "commodity", "fiatNonUsd"])(
    "rejects unavailable %s rather than accepting it as a zero cohort",
    (field) => {
      const point = { date: 1, commodityShare: 0, fiatNonUsdShare: 0, commodity: 0, fiatNonUsd: 0, total: 100 };
      expect(NonUsdShareResponseSchema.parse([point])).toEqual([point]);
      for (const missing of [null, undefined, Number.NaN, Infinity]) {
        expect(NonUsdShareResponseSchema.safeParse([{ ...point, [field]: missing }]).success).toBe(false);
      }
    },
  );


  it("parses ?peg= case-insensitively and rejects USD and unknown values", () => {
    expect(parseAltPegParam("eur")).toBe("EUR");
    expect(parseAltPegParam("GOLD")).toBe("GOLD");
    expect(parseAltPegParam("usd")).toBeNull();
    expect(parseAltPegParam("nope")).toBeNull();
    expect(parseAltPegParam(null)).toBeNull();
  });
});

describe("coinEmblemSize", () => {
  it("returns SIZE_FLOOR for 0, negative, or NaN market cap and clamps very large mcaps to SIZE_CEIL", () => {
    expect(coinEmblemSize(0)).toBe(SIZE_FLOOR);
    expect(coinEmblemSize(-1)).toBe(SIZE_FLOOR);
    expect(coinEmblemSize(Number.NaN)).toBe(SIZE_FLOOR);
    expect(coinEmblemSize(100_000_000_000)).toBe(SIZE_CEIL);
  });

  it("keeps the leading euro coins apart on the map: the map ceiling sits above $1B", () => {
    expect(sizeCapMarketCap(FIAT_MAP_SIZE_CEIL)).toBeGreaterThan(1_000_000_000);
    const [eurc, eutbl] = [497_000_000, 638_000_000].map((cap) => coinEmblemSize(cap, { ceil: FIAT_MAP_SIZE_CEIL }));
    expect(eutbl).toBeGreaterThan(eurc!);
    expect(coinEmblemSize(1_700_000_000, { ceil: FIAT_MAP_SIZE_CEIL })).toBeGreaterThan(eutbl!);
  });

  it("keeps unknown supply neutral and scales monotonically between $1M and $500M", () => {
    expect(coinEmblemSize(null, { ceil: FIAT_MAP_SIZE_CEIL })).toBeGreaterThan(SIZE_FLOOR);
    const sizes = [1_000_000, 10_000_000, 100_000_000, 500_000_000].map((marketCapUsd) => coinEmblemSize(marketCapUsd));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]).toBeGreaterThan(sizes[i - 1]);
    }
  });
});

function coin(overrides: {
  id: string;
  pegType?: string;
  circulating?: number;
  symbol?: string;
  name?: string;
}): StablecoinData {
  const { id, circulating = 1_000_000, pegType = "peggedEUR", symbol, name } = overrides;
  return makeStablecoin({
    id,
    name: name ?? id.toUpperCase(),
    symbol: symbol ?? id.slice(0, 4).toUpperCase(),
    pegType,
    priceSource: "defillama",
    circulating: { [pegType]: circulating },
  });
}

function completeUniverse(overrides: StablecoinData[] = []): StablecoinData[] {
  const byId = new Map(overrides.map((row) => [row.id, row]));
  return [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS]
    .filter((id) => (CLIENT_ACTIVE_META_BY_ID.get(id)?.flags.pegCurrency ?? "USD") !== "USD")
    .map((id) => byId.get(id) ?? coin({ id, circulating: 0 }));
}

describe("buildPegDiversityHero", () => {
  it("groups EUR coins around their home anchor with the largest first", () => {
    const hero = buildPegDiversityHero(completeUniverse([
      coin({ id: "eurc-circle", circulating: 430_000_000, pegType: "peggedEUR" }),
      coin({ id: "eurs-stasis", circulating: 8_000_000, pegType: "peggedEUR" }),
    ]));
    const eur = hero.pegClusters.find((c) => c.peg === "EUR");
    expect(eur).toBeDefined();
    expect(eur!.rank).toBe(1);
    expect(eur!.coins).toHaveLength(completeUniverse().filter((row) => CLIENT_ACTIVE_META_BY_ID.get(row.id)?.flags.pegCurrency === "EUR").length);
    expect(eur!.coins[0].id).toBe("eurc-circle");
    expect(Math.hypot((eur!.coins[0].x - eur!.anchor.x) * 9, (eur!.coins[0].y - eur!.anchor.y) * 4.6))
      .toBeLessThanOrEqual(PEG_HOME_RADIUS_PX + 1e-6);
  });

  it("puts commodity coins on a shelf ranked by market cap, not on orbits", () => {
    const hero = buildPegDiversityHero(completeUniverse([
      coin({ id: "kag-kinesis", pegType: "peggedSILVER", circulating: 284_000_000 }),
      coin({ id: "xaut-tether", pegType: "peggedGOLD", circulating: 2_600_000_000 }),
      coin({ id: "paxg-paxos", pegType: "peggedGOLD", circulating: 300_000_000 }),
    ]));
    expect(hero.shelfGroups.slice(0, 2).map((group) => [group.peg, group.label, group.rank])).toEqual([
      ["GOLD", "Gold", 1],
      ["SILVER", "Silver", 2],
    ]);
    expect(hero.shelfGroups[0]!.coins.slice(0, 2).map((c) => c.id)).toEqual(["xaut-tether", "paxg-paxos"]);
    expect(hero.shelfGroups[0]!.coins[0]!.sizePx).toBeGreaterThan(hero.shelfGroups[0]!.coins[1]!.sizePx);
    expect(hero.pegClusters.every((cluster) => cluster.cohort.marketCap === 0)).toBe(true);
  });

  it("places every core non-USD coin exactly once, on the map or the shelf", () => {
    const assets = [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS]
      .filter((id) => (CLIENT_ACTIVE_META_BY_ID.get(id)?.flags.pegCurrency ?? "USD") !== "USD")
      .map((id) => coin({ id, circulating: 5_000_000 }));
    const hero = buildPegDiversityHero(assets);
    const placed = [...hero.pegClusters.flatMap((c) => c.coins), ...hero.shelfGroups.flatMap((g) => g.coins)].map((c) => c.id);
    expect(placed.sort()).toEqual(assets.map((a) => a.id).sort());
  });

  it("keeps every map emblem within its peg's home radius, even for the crowded euro cluster", () => {
    const assets = [...CLIENT_CORE_AGGREGATE_ACTIVE_IDS]
      .filter((id) => (CLIENT_ACTIVE_META_BY_ID.get(id)?.flags.pegCurrency ?? "USD") !== "USD")
      .map((id) => coin({ id, circulating: 500_000_000 }));
    for (const cluster of buildPegDiversityHero(assets).pegClusters) {
      for (const placed of cluster.coins) {
        const distPx = Math.hypot((placed.x - cluster.anchor.x) * 9, (placed.y - cluster.anchor.y) * 4.6);
        expect(distPx).toBeLessThanOrEqual(PEG_HOME_RADIUS_PX + 1e-6);
      }
    }
  });

  it("skips USD-pegged coins entirely", () => {
    const hero = buildPegDiversityHero([
      coin({ id: "usdc-circle", pegType: "peggedUSD", circulating: 60_000_000_000 }),
    ]);
    const placed = [...hero.pegClusters, ...hero.shelfGroups].flatMap((group) => group.coins);
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.some((row) => row.id === "usdc-circle" || row.pegCurrency === "USD")).toBe(false);
  });

  it("keeps unknown supply visible at neutral size and withholds unsupported ranks", () => {
    const hero = buildPegDiversityHero([
      { ...coin({ id: "eurc-circle" }), circulating: {} },
      coin({ id: "eurs-stasis", circulating: 0 }),
    ]);
    const eur = hero.pegClusters.find((cluster) => cluster.peg === "EUR")!;
    expect(eur.rank).toBeUndefined();
    const missing = eur.coins.find((row) => row.id === "eurc-circle")!;
    const zero = eur.coins.find((row) => row.id === "eurs-stasis")!;
    expect(missing.marketCap).toBeNull();
    expect(zero.marketCap).toBe(0);
    expect(missing.sizePx).toBe(coinEmblemSize(null, { ceil: 40 }));
    expect(missing.sizePx).toBeGreaterThan(zero.sizePx);
  });

  it.each(["eurc-circle", "xaut-tether"])("keeps omitted %s equivalent to an unavailable supply bucket", (id) => {
    const complete = completeUniverse().map((row) => ({ ...row, circulating: { usd: 10 } }));
    const omitted = complete.filter((row) => row.id !== id);
    const explicit = complete.map((row) => row.id === id ? { ...row, circulating: {} } : row);
    const hero = buildPegDiversityHero(omitted);
    expect(hero).toEqual(buildPegDiversityHero(explicit));
    const snapshot = buildAltPegSnapshot(omitted);
    const groups = [...hero.pegClusters, ...hero.shelfGroups];
    const marker = groups.flatMap((group) => group.coins).find((row) => row.id === id)!;
    const meta = CLIENT_ACTIVE_META_BY_ID.get(id)!;
    expect(marker).toMatchObject({ name: meta.name, symbol: meta.symbol, marketCap: null });
    expect(marker.sizePx).toBe(coinEmblemSize(null, { ceil: marker.pegCurrency === "EUR" ? FIAT_MAP_SIZE_CEIL : SHELF_SIZE_CEIL }));
    expect(groups.reduce((count, group) => count + group.cohort.coinCount, 0)).toBe(snapshot.altCoinCount);
    for (const group of groups) {
      const expected = snapshot.distributionRows.find((row) => row.peg === group.peg)!;
      expect(group.cohort).toMatchObject({
        coinCount: expected.coinCount,
        marketCap: expected.marketCap,
        supplyUnavailableCount: expected.supplyUnavailableCount,
        sharePct: null,
      });
      expect(group.rank).toBeUndefined();
    }
    const affected = groups.find((group) => group.peg === marker.pegCurrency)!;
    expect(affected.cohort.supplyUnavailableCount).toBe(1);
    expect(affected.cohort.marketCap).toBe((affected.cohort.coinCount - 1) * 10);
  });

  it("keeps no-logo members in cohort totals and rank admission", () => {
    const getLogo = logos.getLogoSrc;
    const spy = vi.spyOn(logos, "getLogoSrc").mockImplementation((mapping, id) =>
      id === "eurs-stasis" ? undefined : getLogo(mapping, id));
    try {
      const assets = completeUniverse([coin({ id: "eurc-circle", circulating: 100 }), coin({ id: "eurs-stasis", circulating: 200 })]);
      const complete = buildPegDiversityHero(assets).pegClusters.find((group) => group.peg === "EUR")!;
      expect(complete.coins.some((row) => row.id === "eurs-stasis")).toBe(false);
      expect(complete.cohort.marketCap).toBe(300);
      expect(complete.rank).toBe(1);
      const partial = buildPegDiversityHero(assets.filter((row) => row.id !== "eurs-stasis"));
      const eur = partial.pegClusters.find((group) => group.peg === "EUR")!;
      expect(eur.cohort).toMatchObject({ marketCap: 100, supplyUnavailableCount: 1, coinCount: complete.cohort.coinCount });
      expect([...partial.pegClusters, ...partial.shelfGroups].every((group) => group.rank === undefined)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("withholds every cohort rank when a core member is a partial-chain remainder", () => {
    const assets = completeUniverse([
      coin({ id: "eurc-circle", circulating: 100 }),
      makeStablecoin({
        id: "xaut-tether",
        name: "XAUT",
        symbol: "XAUT",
        pegType: "peggedGOLD",
        priceSource: "defillama",
        circulating: { peggedGOLD: 200 },
        supplyChainGuard: {
          reason: "supply-chain-dropout",
          status: "chains-unavailable",
          partialCoverage: true,
          quarantinedSince: 1_792_800_000,
          chains: [{
            chainId: "tempo", chainLabel: "Tempo", listCurrentUsd: 0, baselineUsd: 1_653_927,
            baselineObservedAt: 1_792_700_000, baselineSource: "seed", resolution: "unavailable",
          }],
        },
      }),
    ]);
    const hero = buildPegDiversityHero(assets);
    expect([...hero.pegClusters, ...hero.shelfGroups].every((group) => group.rank === undefined)).toBe(true);
  });

  it.each([undefined, []])("keeps absent or empty list responses empty: %j", (assets) => {
    expect(buildPegDiversityHero(assets)).toEqual({ pegClusters: [], shelfGroups: [] });
  });
});

describe("buildUpcomingPegCoinEntries", () => {
  it("marks launched-awaiting-data coins apart from upcoming entries", () => {
    const entries = buildUpcomingPegCoinEntries([
      {
        id: "alpha-pre",
        name: "Alpha",
        symbol: "ALP",
        launchPhase: "testnet",
        expectedLaunchDate: "2026-12-01",
        launchDate: undefined,
      },
      {
        id: "beta-live",
        name: "Beta",
        symbol: "BET",
        launchPhase: "launched",
        expectedLaunchDate: undefined,
        launchDate: "2026-10-01",
      },
    ]);

    expect(entries.map((entry) => [entry.id, entry.launched])).toEqual([
      ["alpha-pre", false],
      ["beta-live", true],
    ]);
  });
});

it("ranks an observed zero with valid evidence", () => {
  const coin = { ...TRACKED_META_BY_ID.get("dai-makerdao")!, chainIds: [] };
  const source = PUBLIC_DATASET_CURRENT_EXPORTS["top-stablecoins"].rows.find(({ id }) => id === coin.id)!;
  const saved = { ...source };
  try {
    Object.assign(source, { circulatingUsd: 0 });
    expect(buildPegAtAGlanceRows("USD", [coin]).rows[0]).toMatchObject({ supplyRank: 1, reserveEvidence: "Live reserve feed" });
    for (const fields of [{ supplyProvenance: {} }, { supplyUnavailableReason: "missing" }]) {
      Object.assign(source, saved, { circulatingUsd: 0 }, fields);
      expect(buildPegAtAGlanceRows("USD", [coin]).rows[0].supplyRank).toBeNull();
    }
  } finally {
    Object.assign(source, saved);
  }
});
