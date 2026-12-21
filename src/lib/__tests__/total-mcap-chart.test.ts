import { describe, expect, it } from "vitest";
import { buildTotalMcapChartRows } from "@shared/lib/total-mcap-chart";
import { MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC } from "@shared/lib/rate-series";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { StablecoinChartResponseSchema } from "@shared/types/supply";
import { makeChainGapGuard } from "@shared/test-utils/stablecoin";

const productionFixture = readGzipJsonFixture<{
  chartPoints: Parameters<typeof buildTotalMcapChartRows>[0];
  histories: Parameters<typeof buildTotalMcapChartRows>[1];
  expected: ReturnType<typeof buildTotalMcapChartRows>;
}>(new URL("./fixtures/hero-cohort-history.json.gz", import.meta.url));
const octoberFixture = readGzipJsonFixture<{ chartPoints: unknown; histories: Parameters<typeof buildTotalMcapChartRows>[1] }>(
  new URL("../../../shared/test-utils/fixtures/hero-chart-oct10.json.gz", import.meta.url),
);

const historyPoint = (date: number, circulatingUsd: number, price: number | null = 1) => ({ date, circulatingUsd, price });

describe("buildTotalMcapChartRows", () => {
  it("renders real October provider history and prelaunch cohorts without false gaps", () => {
    const rows = buildTotalMcapChartRows(StablecoinChartResponseSchema.parse(octoberFixture.chartPoints), octoberFixture.histories);
    expect(rows.every((row) => Object.values(row).every((value) => value !== null))).toBe(true);
    expect(rows[0]).toMatchObject({ usdt: 109970, usdc: 0, sky: 0, total: 110105, others: 135, nonUsd: 0 });
    expect(rows[2]!.sky).toBe(octoberFixture.histories.daiHistory![2]!.circulatingUsd);
  });
  it("preserves observed production values without inventing coverage before the archive begins", () => {
    // Reduced from the homepage's five production endpoints on 2026-09-28.
    const rows = buildTotalMcapChartRows(productionFixture.chartPoints, productionFixture.histories);
    expect(rows).toEqual(productionFixture.expected);
  });

  it.each([null, []])("does not fold failed or empty USDC history into Others (%j)", (usdcHistory) => {
    const rows = buildTotalMcapChartRows(productionFixture.chartPoints, {
      ...productionFixture.histories,
      usdcHistory,
    });
    expect(rows).toEqual(productionFixture.expected.map((row) => ({
      ...row, usdc: null, others: null,
    })));
  });

  it("aligns per-coin history to the latest snapshot at or before each downsampled chart point", () => {
    const rows = buildTotalMcapChartRows(
      [
        { date: 100, totalCirculatingUSD: { peggedUSD: 100 } },
        { date: 200, totalCirculatingUSD: { peggedUSD: 200 } },
        { date: 300, totalCirculatingUSD: { peggedUSD: 300 } },
      ],
      {
        usdtHistory: [
          historyPoint(90, 10),
          historyPoint(150, 20),
          historyPoint(260, 30),
        ],
        usdcHistory: [
          historyPoint(80, 5),
          historyPoint(210, 15),
        ],
        usdsHistory: [
          historyPoint(70, 2),
          historyPoint(220, 4),
        ],
        daiHistory: [
          historyPoint(95, 3),
          historyPoint(230, 6),
        ],
      },
    );

    expect(rows).toEqual([
      { ts: 100000, usdt: 10, usdc: 5, sky: 5, others: 80, nonUsd: 0, total: 100 },
      { ts: 200000, usdt: 20, usdc: 5, sky: 5, others: 170, nonUsd: 0, total: 200 },
      { ts: 300000, usdt: 30, usdc: 15, sky: 10, others: 245, nonUsd: 0, total: 300 },
    ]);
  });

  it("does not leak future snapshots into earlier chart points", () => {
    const rows = buildTotalMcapChartRows(
      [
        { date: 1_780_000_100, totalCirculatingUSD: { peggedUSD: 50 } },
        { date: 1_780_000_200, totalCirculatingUSD: { peggedUSD: 75 } },
      ],
      {
        usdtHistory: [historyPoint(1_780_000_150, 20)],
        usdcHistory: [],
        usdsHistory: [],
        daiHistory: [],
      },
    );

    expect(rows).toEqual([
      { ts: 1_780_000_100_000, usdt: null, usdc: null, sky: null, others: null, nonUsd: 0, total: 50 },
      { ts: 1_780_000_200_000, usdt: 20, usdc: null, sky: null, others: null, nonUsd: 0, total: 75 },
    ]);
  });

  it("preserves observed DAI before the authored USDS launch date", () => {
    const rows = buildTotalMcapChartRows(
      [
        { date: 1_580_000_000, totalCirculatingUSD: { peggedUSD: 10_000 } },
        { date: 1_620_000_000, totalCirculatingUSD: { peggedUSD: 20_000 } },
      ],
      {
        usdtHistory: [
          historyPoint(1_580_000_000, 4_000),
          historyPoint(1_620_000_000, 8_000),
        ],
        usdcHistory: [
          historyPoint(1_580_000_000, 2_000),
          historyPoint(1_620_000_000, 4_000),
        ],
        usdsHistory: [
          historyPoint(1_620_000_000, 500),
        ],
        daiHistory: [
          historyPoint(1_580_000_000, 1_000),
          historyPoint(1_620_000_000, 2_000),
        ],
      },
    );

    expect(rows).toEqual([
      { ts: 1_580_000_000_000, usdt: 4_000, usdc: 2_000, sky: 1_000, others: 3_000, nonUsd: 0, total: 10_000 },
      { ts: 1_620_000_000_000, usdt: 8_000, usdc: 4_000, sky: 2_500, others: 5_500, nonUsd: 0, total: 20_000 },
    ]);
  });

  it("derives the non-USD line from aggregate non-USD chart buckets", () => {
    const rows = buildTotalMcapChartRows(
      [
        { date: 100, totalCirculatingUSD: { peggedUSD: 100, peggedEUR: 8, peggedGOLD: 2, peggedCHF: 0 } },
        { date: 200, totalCirculatingUSD: { peggedUSD: 140, peggedEUR: 10, peggedCHF: 3, peggedGOLD: 0 } },
      ],
      {
        usdtHistory: [],
        usdcHistory: [],
        usdsHistory: [],
        daiHistory: [],
      },
    );

    expect(rows.map((row) => row.nonUsd)).toEqual([10, 13]);
    expect(rows.map((row) => row.total)).toEqual([110, 153]);
  });

  it("sorts history and includes a snapshot exactly at the chart timestamp", () => {
    expect(buildTotalMcapChartRows(
      [{ date: 100, totalCirculatingUSD: { peggedUSD: 100 } }],
      {
        usdtHistory: [
          historyPoint(200, 80),
          historyPoint(100, 30),
          historyPoint(90, 10),
        ],
        usdcHistory: [], usdsHistory: [], daiHistory: [],
      },
    )).toEqual([{ ts: 100000, usdt: 30, usdc: null, sky: null, others: null, nonUsd: 0, total: 100 }]);
  });

  it("withholds an unexplained negative residual without changing the observed cohorts or total", () => {
    expect(buildTotalMcapChartRows(
      [{ date: 100, totalCirculatingUSD: { peggedUSD: 20 } }],
      {
        usdtHistory: [historyPoint(100, 30)],
        usdcHistory: [historyPoint(100, 0)],
        usdsHistory: [historyPoint(100, 0)],
        daiHistory: [historyPoint(100, 0)],
      },
    )).toEqual([{ ts: 100000, usdt: 30, usdc: 0, sky: 0, others: null, nonUsd: 0, total: 20 }]);
  });

  const observedZero = [historyPoint(100, 0)];
  it.each([
    ["preserves explicit observed zero and computes a known residual",
      { history: observedZero, total: 20, cohort: 0, others: 20 }],
    ["retains the aggregate when all histories are unavailable",
      { history: null, total: 100, cohort: null, others: null }],
  ] as const)("%s", (_name, { history, total, cohort, others }) => {
    expect(buildTotalMcapChartRows(
      [{ date: 100, totalCirculatingUSD: { peggedUSD: total } }],
      { usdtHistory: history, usdcHistory: history, usdsHistory: history, daiHistory: history },
    )).toEqual([{ ts: 100000, usdt: cohort, usdc: cohort, sky: cohort, others, nonUsd: 0, total }]);
  });

  it.each(["usdtHistory", "usdcHistory", "usdsHistory", "daiHistory"] as const)(
    "withholds only dependent cohorts until %s recovers",
    (missing) => {
      const observed = [historyPoint(100, 10)];
      const histories = {
        usdtHistory: observed, usdcHistory: observed, usdsHistory: observed, daiHistory: observed,
      };
      const points = [{ date: 100, totalCirculatingUSD: { peggedUSD: 100 } }];
      const [unavailable] = buildTotalMcapChartRows(points, { ...histories, [missing]: null });
      expect(unavailable).toEqual({
        ts: 100000,
        total: 100,
        nonUsd: 0,
        usdt: missing === "usdtHistory" ? null : 10,
        usdc: missing === "usdcHistory" ? null : 10,
        sky: missing === "usdsHistory" || missing === "daiHistory" ? null : 20,
        others: null,
      });
      expect(buildTotalMcapChartRows(points, histories)).toEqual([
        { ts: 100000, total: 100, nonUsd: 0, usdt: 10, usdc: 10, sky: 20, others: 60 },
      ]);
    },
  );

  it("carries history only through the shared distance budget and recovers on a new observation", () => {
    const date = 1_700_000_000;
    const next = date + MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC + 1;
    const history = [
      historyPoint(next + 1, 20),
      { date, circulatingUsd: 10, price: 1 },
    ];
    const rows = buildTotalMcapChartRows(
      [next + 1, date + MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC, date - 1, next].map((date) => ({
        date, totalCirculatingUSD: { peggedUSD: 100 },
      })),
      { usdtHistory: history, usdcHistory: history, usdsHistory: history, daiHistory: history },
    );
    expect(rows.map(({ usdt, usdc, sky, others }) => ({ usdt, usdc, sky, others }))).toEqual([
      { usdt: 20, usdc: 20, sky: 40, others: 20 },
      { usdt: 10, usdc: 10, sky: 20, others: 60 },
      { usdt: null, usdc: null, sky: null, others: null },
      { usdt: null, usdc: null, sky: null, others: null },
    ]);
  });

  it("does not infer zero from a postlaunch archive start without a dated zero row", () => {
    const history = [
      historyPoint(1_780_000_100, 0, null),
      historyPoint(1_780_000_200, 10),
    ];
    expect(buildTotalMcapChartRows(
      [1_780_000_090, 1_780_000_100, 1_780_000_150, 1_780_000_200].map((date) => ({ date, totalCirculatingUSD: { peggedUSD: 100 } })),
      { usdtHistory: history, usdcHistory: history, usdsHistory: history, daiHistory: history },
    ).map((row) => [row.usdt, row.sky, row.others])).toEqual([
      [null, null, null], [0, 0, 100], [0, 0, 100], [10, 20, 60],
    ]);
  });

  it("withholds aggregate-dependent values when a published bucket is unavailable", () => {
    const zero = [historyPoint(100, 0)];
    expect(buildTotalMcapChartRows(
      [{ date: 100, totalCirculatingUSD: { peggedUSD: 100, peggedEUR: null } }],
      { usdtHistory: zero, usdcHistory: zero, usdsHistory: zero, daiHistory: zero },
    )).toEqual([{ ts: 100000, usdt: 0, usdc: 0, sky: 0, others: null, nonUsd: null, total: null }]);
  });

  it("uses each historical point's provider census without inventing absent bucket values", () => {
    const rows = buildTotalMcapChartRows([
      { date: 100, totalCirculatingUSD: { peggedUSD: 100, peggedEUR: 10 } },
      { date: 200, totalCirculatingUSD: { peggedUSD: 100 } },
      { date: 300, totalCirculatingUSD: { peggedUSD: 100, peggedEUR: 0 } },
    ], { usdtHistory: null, usdcHistory: null, usdsHistory: null, daiHistory: null });
    expect(rows.map((row) => [row.total, row.nonUsd])).toEqual([[110, 10], [100, 0], [100, 0]]);
  });

  it("returns no rows for an empty chart", () => {
    expect(buildTotalMcapChartRows([], {
      usdtHistory: [historyPoint(100, 30)],
      usdcHistory: [], usdsHistory: [], daiHistory: [],
    })).toEqual([]);
  });

  it("leaves a gap for a selected partial-chain cohort row and its Others residual, keeping the provider total (K-031)", () => {
    const provenance = (partialCoverage?: true) =>
      ({ supplySource: null, supplyObservedAt: null, supplyChainGuard: makeChainGapGuard(partialCoverage) });
    const rows = buildTotalMcapChartRows(
      [
        { date: 100, totalCirculatingUSD: { peggedUSD: 100 } },
        { date: 200, totalCirculatingUSD: { peggedUSD: 200 } },
        { date: 300, totalCirculatingUSD: { peggedUSD: 300 } },
      ],
      {
        usdtHistory: [
          { date: 100, circulatingUsd: 10, price: 1, supplyProvenance: null },
          { date: 200, circulatingUsd: 17, price: 1, supplyProvenance: provenance(true) },
          { date: 300, circulatingUsd: 20, price: 1, supplyProvenance: provenance() },
        ],
        usdcHistory: [historyPoint(100, 5), historyPoint(200, 0)],
        usdsHistory: [historyPoint(100, 2), historyPoint(200, 4)],
        daiHistory: [historyPoint(100, 3), historyPoint(200, 6)],
      },
    );
    // The legacy (unrecorded) row stays numeric; the partial row does not fall back to the older point.
    expect(rows[0]).toMatchObject({ usdt: 10, usdc: 5, sky: 5, others: 80, total: 100 });
    expect(rows[1]).toMatchObject({ usdt: null, usdc: 0, sky: 10, others: null, total: 200 });
    // A gap below the guard's materiality bound leaves the published amount whole: the row stays numeric.
    expect(rows[2]).toMatchObject({ usdt: 20, others: 270 });
  });
});
