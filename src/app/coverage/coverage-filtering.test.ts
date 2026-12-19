import { describe, expect, it } from "vitest";
import { COVERAGE_FEATURES, type CoverageFeatureKey, type CoverageRow, type CoverageStatus } from "@/lib/coverage";
import { getFilterGroups, type CoverageFilterKey } from "@/lib/coverage-page-config";
import { filterCoverageRows, matchesCoverageFilter, sortCoverageRows } from "@/lib/coverage-filtering";
import {
  getCoverageMatrixFilterGroups,
  matchesCoverageMatrixFilter,
  sortCoverageMatrixRows,
  type CoverageMatrixFilterKey,
} from "@/components/coverage/coverage-matrix-controls";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { REMOVED_STABLECOINS } from "@/lib/removed-stablecoins";
import { RemovedStablecoinsSection } from "./removed-stablecoins-section";

// The full-coverage filters are defined against the shipped feature registry.
const FEATURE_COUNT = COVERAGE_FEATURES.length;

function status(kind: string, available: boolean, sortRank = available ? 1 : 0): CoverageStatus {
  return {
    kind,
    label: kind,
    spokenLabel: kind,
    tone: "slate",
    available,
    sortRank,
    detail: kind,
  };
}

function defaultStatuses(): Record<CoverageFeatureKey, CoverageStatus> {
  return {
    price: status("tracked", true),
    safety: status("tracked", true),
    dex: status("tracked", true),
    reserves: status("none", false),
    redemption: status("none", false),
    yield: status("none", false),
    flows: status("none", false),
    blacklist: status("none", false),
    dependency: status("tracked", true),
    mintAuthority: status("unknown", false),
    mica: status("unassessed", false),
    genius: status("unassessed", false),
  };
}

type RowOverrides = Partial<Omit<CoverageRow, "statuses">> &
  Pick<CoverageRow, "id" | "name" | "symbol"> & { statuses?: Partial<Record<CoverageFeatureKey, CoverageStatus>> };

function makeRow(overrides: RowOverrides): CoverageRow {
  const { blacklistStatus = null, statuses, ...rowOverrides } = overrides;
  return {
    marketCapUsd: 0,
    marketCapAvailable: true,
    pegLabel: "Tracked",
    backingLabel: "Curated",
    governanceLabel: "Neutral",
    coverageCount: 0,
    headlineCoverageCount: 0,
    advancedCoverageCount: 0,
    blacklistStatus,
    statuses: { ...defaultStatuses(), ...statuses },
    ...rowOverrides,
  };
}

const rows: CoverageRow[] = [
  makeRow({
    id: "alpha",
    name: "Alpha Stable",
    symbol: "ALP",
    marketCapUsd: 100,
    coverageCount: 2,
    headlineCoverageCount: 1,
    advancedCoverageCount: 1,
    statuses: {
      price: { ...status("tracked", true, 2), sourceCount: 2 },
      dex: status("none", false),
    },
  }),
  makeRow({
    id: "beta",
    name: "Beta Dollar",
    symbol: "BET",
    marketCapUsd: 300,
    coverageCount: 4,
    headlineCoverageCount: 4,
    advancedCoverageCount: 2,
    statuses: {
      price: { ...status("tracked", true, 4), sourceCount: 4 },
      dex: status("tracked", true, 2),
      reserves: status("live", true),
      redemption: status("configured", true),
      yield: status("available", true),
      blacklist: status("live", true),
      mintAuthority: status("issuer-or-backend-mint", true),
    },
  }),
  makeRow({
    id: "gamma",
    name: "Gamma Coin",
    symbol: "GAM",
    marketCapUsd: 300,
    coverageCount: 4,
    headlineCoverageCount: 3,
    advancedCoverageCount: 1,
    statuses: {
      price: { ...status("tracked", true, 3), sourceCount: 3 },
      dex: status("tracked", true, 1),
      flows: status("available", true),
    },
  }),
  makeRow({
    id: "delta",
    name: "Delta Token",
    symbol: "DEL",
    marketCapUsd: 50,
    coverageCount: 5,
    headlineCoverageCount: 5,
    advancedCoverageCount: 5,
    statuses: { price: { ...status("tracked", true, 5), sourceCount: 5 } },
  }),
];

// Sort fixtures stay minimal; filter fixtures add the safety/dependency gaps.
const filterRows: CoverageRow[] = [
  ...rows,
  makeRow({ id: "unsafe", name: "Unsafe Yield", symbol: "UNF", statuses: { safety: status("unassessed", false) } }),
  makeRow({ id: "nodep", name: "No Dependency", symbol: "NDP", statuses: { dependency: status("unassessed", false) } }),
];

describe("coverage filtering", () => {

  it("labels the live event-tracker chip FreezeWatch while keeping its URL filter key", () => {
    const chip = getFilterGroups()
      .flat()
      .find((option) => option.key === "blacklist");

    expect(chip).toMatchObject({ key: "blacklist", group: "feature", label: "FreezeWatch" });
  });

  it("orders most/least-headline by headline count even when coverage and market cap disagree", () => {
    const conflict = [
      makeRow({ id: "wide", name: "Wide Coin", symbol: "WID", marketCapUsd: 100, coverageCount: 6, headlineCoverageCount: 2 }),
      makeRow({ id: "deep", name: "Deep Coin", symbol: "DEP", marketCapUsd: 100, coverageCount: 2, headlineCoverageCount: 6 }),
    ];

    expect(sortCoverageRows(conflict, "most-headline").map((row) => row.id)).toEqual(["deep", "wide"]);
    expect(sortCoverageRows(conflict, "least-headline").map((row) => row.id)).toEqual(["wide", "deep"]);
    expect(sortCoverageRows(conflict, "most-covered").map((row) => row.id)).toEqual(["wide", "deep"]);
    expect(sortCoverageRows(conflict, "least-covered").map((row) => row.id)).toEqual(["deep", "wide"]);
  });

  it.each<[CoverageFilterKey, string[]]>([
    ["redemption", ["beta"]],
    ["live-reserves", ["beta"]],
    ["yield", ["beta"]],
    ["flows", ["gamma"]],
    ["weak-price", ["alpha"]],
    ["blacklist", ["beta"]],
    ["price-2-sources", ["alpha"]],
    ["missing-safety", ["unsafe"]],
    ["missing-dex", ["alpha"]],
    ["missing-live-reserves", ["alpha", "gamma", "delta", "unsafe", "nodep"]],
    ["missing-dependency", ["nodep"]],
    ["missing-flows", ["alpha", "beta", "delta", "unsafe", "nodep"]],
    ["full-available", []],
    ["full-headline", []],
  ])("matches %s coverage against the expected rows", (filter, expectedIds) => {
    const matches = filterRows.filter((row) => matchesCoverageFilter(row, filter));

    expect(matches.map((row) => row.id)).toEqual(expectedIds);
  });

  it("matches full-coverage filters only at the exact feature-count boundary", () => {
    const full = makeRow({ id: "full", name: "Full House", symbol: "FUL", coverageCount: FEATURE_COUNT, headlineCoverageCount: FEATURE_COUNT });
    const coverageOnly = makeRow({ id: "cov-only", name: "Coverage Only", symbol: "COV", coverageCount: FEATURE_COUNT, headlineCoverageCount: FEATURE_COUNT - 1 });
    const short = makeRow({ id: "short", name: "Short One", symbol: "SRT", coverageCount: FEATURE_COUNT - 1, headlineCoverageCount: FEATURE_COUNT - 1 });
    const candidates = [full, coverageOnly, short];

    expect(candidates.filter((row) => matchesCoverageFilter(row, "full-available")).map((row) => row.id)).toEqual(["full", "cov-only"]);
    expect(candidates.filter((row) => matchesCoverageFilter(row, "full-headline")).map((row) => row.id)).toEqual(["full"]);
  });

  it("excludes price-only rows from weak-price and requires a known source count", () => {
    const priceOnly = makeRow({
      id: "p-only",
      name: "Price Only",
      symbol: "PON",
      statuses: { price: { ...status("price-only", false), sourceCount: 1 } },
    });
    const uncounted = makeRow({ id: "no-count", name: "No Count", symbol: "NOC" });
    const unavailable = makeRow({
      id: "dark",
      name: "Data Dark",
      symbol: "DARK",
      statuses: { price: status("data-unavailable", false) },
    });

    expect(matchesCoverageFilter(priceOnly, "weak-price")).toBe(false);
    expect(matchesCoverageFilter(priceOnly, "price-2-sources")).toBe(false);
    expect(matchesCoverageFilter(uncounted, "weak-price")).toBe(false);
    expect(matchesCoverageFilter(unavailable, "weak-price")).toBe(false);
    expect(matchesCoverageFilter(uncounted, "price-2-sources")).toBe(false);
  });

  it.each<[CoverageFilterKey, CoverageFeatureKey]>([
    ["missing-safety", "safety"], ["missing-dex", "dex"],
    ["missing-live-reserves", "reserves"], ["missing-flows", "flows"],
  ])("keeps source outages out of the %s gap filter", (filter, feature) => {
    const row = makeRow({ id: "test", name: "Test", symbol: "TST" });
    row.statuses[feature] = status("data-unavailable", false);
    expect(matchesCoverageFilter(row, filter)).toBe(false);
    row.statuses[feature] = status("none", false);
    expect(matchesCoverageFilter(row, filter)).toBe(true);
    row.statuses[feature] = status(feature === "reserves" ? "live" : "covered", true);
    expect(matchesCoverageFilter(row, filter)).toBe(false);
    if (feature === "reserves") {
      row.statuses[feature] = status("checking", false);
      expect(matchesCoverageMatrixFilter(row, filter)).toBe(false);
      row.statuses[feature] = status("curated", true);
      expect(matchesCoverageFilter(row, filter)).toBe(true);
    }
    row.statuses.dependency = status("data-unavailable", false);
    expect(matchesCoverageFilter(row, "missing-dependency")).toBe(true);
  });

  it.each<[string, boolean]>([
    ["none", false],
    ["data-unavailable", false],
    ["modeled-heuristic", true],
    ["resolved-unscored", true],
    ["impaired", true],
    ["offchain-issuer", true],
  ])("redemption quick filter admits the %s state only outside none/data-unavailable", (kind, expected) => {
    const row = makeRow({
      id: kind,
      name: kind,
      symbol: kind.toUpperCase(),
      statuses: { redemption: status(kind, kind === "offchain-issuer") },
    });

    expect(matchesCoverageFilter(row, "redemption")).toBe(expected);
  });

  it("intersects search with an active feature filter instead of widening it", () => {
    expect(filterCoverageRows(rows, "yield", "market-cap", "bet").map((row) => row.id)).toEqual(["beta"]);
    // Alpha matches the search but has no yield data, so it must stay excluded.
    expect(filterCoverageRows(rows, "yield", "market-cap", "alp").map((row) => row.id)).toEqual([]);
  });

  it("supports MiCA, GENIUS, and Mint Auth filter and weakest-first sort parity", () => {
    const chips = getCoverageMatrixFilterGroups().flat();
    expect(chips.map((c) => c.key)).toEqual(
      expect.arrayContaining([
        "mica",
        "genius",
        "mint-authority",
        "missing-mica",
        "missing-genius",
        "missing-mint-authority",
      ]),
    );

    const assessed = makeRow({
      id: "assessed",
      name: "Assessed USD",
      symbol: "ASD",
      marketCapUsd: 200,
      statuses: {
        mica: status("authorized", true, 5),
        genius: status("issuer-announced-intent", true, 4),
        mintAuthority: status("issuer-or-backend-mint", true, 3),
      },
    });
    const unassessed = makeRow({
      id: "unassessed",
      name: "Unassessed USD",
      symbol: "UNA",
      marketCapUsd: 500,
      statuses: {
        mica: status("unassessed", false, 0),
        genius: status("unassessed", false, 0),
        mintAuthority: status("unknown", false, 0),
      },
    });
    const pair = [assessed, unassessed];

    const filterCases: Array<[CoverageMatrixFilterKey, string[]]> = [
      ["mica", ["assessed"]],
      ["missing-mica", ["unassessed"]],
      ["genius", ["assessed"]],
      ["missing-genius", ["unassessed"]],
      ["mint-authority", ["assessed"]],
      ["missing-mint-authority", ["unassessed"]],
    ];
    for (const [key, expected] of filterCases) {
      expect(pair.filter((row) => matchesCoverageMatrixFilter(row, key)).map((row) => row.id)).toEqual(expected);
    }

    expect(sortCoverageMatrixRows(pair, "weakest-mica").map((row) => row.id)).toEqual(["unassessed", "assessed"]);
    expect(sortCoverageMatrixRows(pair, "weakest-genius").map((row) => row.id)).toEqual(["unassessed", "assessed"]);
    expect(sortCoverageMatrixRows(pair, "weakest-mint-authority").map((row) => row.id)).toEqual([
      "unassessed",
      "assessed",
    ]);
  });

});

describe("RemovedStablecoinsSection", () => {
  it("renders an anchored row per removed coin with its peg hub, cemetery record, removal date and reason", () => {
    const html = renderToStaticMarkup(createElement(RemovedStablecoinsSection));

    expect(html).toContain("Removed from coverage");
    expect(html).toContain(`>${REMOVED_STABLECOINS.length}<`);
    for (const coin of REMOVED_STABLECOINS) expect(html).toContain(`id="${coin.id}"`);
    expect(html).toContain("Moneta Digital");
    expect(html).toContain("(MMXN)");
    expect(html).toContain('href="/stablecoins/mxn');
    expect(html).toMatch(/href="\/cemetery\/?#xai-silo-finance"/);
    expect(html).toMatch(/href="\/cemetery\/?#eura-angle-eura-2026-03"/);
    expect(html).toContain("Cemetery record");
    expect(html).toContain('dateTime="2026-07-19"');
    expect(html).toContain("July 19, 2026");
    expect(html).toContain("No live issued token");
    expect(html).not.toContain("usd-dinari");
  });
});
