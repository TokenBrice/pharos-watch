import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { adaptReMetrics } from "../re-metrics";
import { validateAdapterOutput } from "../validate";
import { extractEscapedJsonValueAfterKey } from "../html";
import {
  expectValidAdapterOutput,
  expectWarnings,
  installAdapterNetwork,
  runAdapter,
  expectWarningEffect,
} from "./reserve-adapter.test-support";
import { adaptCircleTransparency } from "../circle-transparency";
import { getReserveAdapter } from "../index";
import {
  buildReviewedReserveClassifications,
  buildSafetyScoreV9ReviewedCuratedFallbackReserveRows,
} from "../../../lib/safety-score-v9/extension-reserves";
import type { V9ExtensionRegistryMeta } from "../../../lib/safety-score-v9/extension-shared";
import { resolveRedemptionCapacity } from "../../../lib/redemption-backstop/capacity";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { adaptQuantozTransparency } from "../quantoz-transparency";
import { adaptSgForgeCoinvertible } from "../sgforge-coinvertible";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const SAMPLE_HTML = readGzipTextFixture(new URL("./fixtures/re-metrics-series.html.gz", import.meta.url));
const CURRENT_HTML = readGzipTextFixture(new URL("./fixtures/re-metrics-2026-09-30.html.gz", import.meta.url));

function mutateFixtureField<T>(key: string, mutate: (value: T) => void): string {
  const anchor = `\\"${key}\\":`;
  const original = extractEscapedJsonValueAfterKey(SAMPLE_HTML, anchor, "re-metrics");
  const value = JSON.parse(original) as T;
  mutate(value);
  // Next's embedded JSON leaves Unicode escapes single-escaped.
  const fragment = anchor + original.replaceAll('"', '\\"');
  if (!SAMPLE_HTML.includes(fragment)) throw new Error(`Missing encoded fixture field: ${key}`);
  return SAMPLE_HTML.replace(fragment, anchor + JSON.stringify(JSON.stringify(value)).slice(1, -1));
}

function metricsHtml(tokenSymbol = "usdc", valueWei = "100000000000000000000", redemptionRows?: unknown[], asOf = "2026-04-14") {
  const payload = {
    initialChainBreakdowns: { ethereum: { asOf, rows: [{ tokenSymbol, valueWei, valueKnown: true }] } },
    initialCards: [{ seriesKey: "offchain_capital", stats: { current: 100 }, points: [{ date: asOf.slice(0, 10), value: 100 }] }],
    ...(redemptionRows === undefined ? {} : { redemptionRows }),
  };
  return `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(payload))}]);</script>`;
}

type FixtureReserveRow = { tokenSymbol?: unknown; valueWei?: unknown; valueKnown?: unknown };
type FixtureBreakdowns = Record<string, { rows: FixtureReserveRow[] }>;

describe("adaptReMetrics", () => {
  it("withholds token-specific dependencies when the issuer only supplies byAsset numerators", () => {
    const result = adaptReMetrics(CURRENT_HTML);
    expect(result.slices.every((slice) => slice.coinId == null && slice.depType == null)).toBe(true);
    expect(result.slices.find((slice) => slice.sourceKey === "re-metrics:token:susde")?.pct).toBeGreaterThan(0);
    expect(result.slices.find((slice) => slice.sourceKey === "re-metrics:token:susds")?.pct).toBeGreaterThan(0);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 10);
    expect(result.metadata).toMatchObject({
      compositionScope: "protocol-pooled",
      tokenAttribution: "withheld-offchain-denominator-and-tranche-waterfall",
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "re-metrics-token-attribution-withheld",
      effect: "info",
    }));
  });
  it("maps the Re metrics payload into live reserve slices", () => {
    const result = adaptReMetrics(SAMPLE_HTML);

    expect(result.slices.every((slice) => slice.coinId == null && slice.depType == null)).toBe(true);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 10);
    const breakdowns = JSON.parse(extractEscapedJsonValueAfterKey(
      SAMPLE_HTML, '\\"initialChainBreakdowns\\":', "re-metrics",
    )) as Record<string, { rows: Array<{ tokenSymbol: string; valueWei: string }> }>;
    const rows = Object.values(breakdowns).flatMap(({ rows }) => rows);
    const total = rows.reduce((sum, row) => sum + Number(BigInt(row.valueWei)) / 1e18, 250402573.22802934);
    const susde = rows.filter((row) => row.tokenSymbol.toLowerCase() === "susde")
      .reduce((sum, row) => sum + Number(BigInt(row.valueWei)) / 1e18, 0);
    expect(result.slices.find((slice) => slice.sourceKey === "re-metrics:token:susde")?.pct)
      .toBeCloseTo(susde / total * 100, 10);
    expect(result.metadata).toMatchObject({
      chainBreakdownCount: 4,
      trackedTokenCount: 6,
      offchainCapitalUsd: 250402573.22802934,
      offchainAsOf: Date.parse("2026-11-10T00:00:00.000Z") / 1000,
      sourceTimestamp: Math.floor(Date.parse("2026-11-10T00:00:00.000Z") / 1000),
      freshnessMode: "verified",
      stableAssetUsd: expect.any(Number),
      redemptionRowsCount: 2,
      redemption: {
        capacityUsd: 166998504.4604357,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-api",
        routeStatus: "unknown",
        routeStatusSource: "protocol-api",
        holderEligibility: "any-holder",
      },
    });
    expectWarnings(result, ["re-metrics-offchain-capital-branch", "re-metrics-token-attribution-withheld"]);
  });

  it.each(["initialCards", "initialTvlData", "both"] as const)("parses %s with initialCards taking precedence and warns which branch fired", (format) => {
    const payload = {
      initialChainBreakdowns: {
        ethereum: { asOf: "2026-04-14", rows: [{ tokenSymbol: "usdc", valueWei: "100000000000000000000", valueKnown: true }] },
      },
      ...(format !== "initialTvlData" ? {
        initialCards: [{ seriesKey: "offchain_capital", stats: { current: 300 }, points: [{ date: "2026-04-14", value: 300 }] }],
      } : {}),
      ...(format !== "initialCards" ? { initialTvlData: [{ date: "2026-04-14", offchain_capital: 100 }] } : {}),
    };
    const html = `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(payload))}]);</script>`;
    const result = adaptReMetrics(html);
    expect(result.metadata?.offchainCapitalUsd).toBe(format === "initialTvlData" ? 100 : 300);
    expect(result.slices.find(({ sourceKey }) => sourceKey === "re-metrics:token:usdc")?.pct).toBe(format === "initialTvlData" ? 50 : 25);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "re-metrics-offchain-capital-branch",
      effect: "info",
      message: expect.stringContaining(format === "initialTvlData" ? "initialTvlData fallback" : "initialCards series"),
    }));
  });

  it("maps liUSD 4w explicitly instead of degrading as an unmapped token", () => {
    const html = metricsHtml("liusd-4w");
    const result = adaptReMetrics(html);

    expect(result.slices).toEqual([
      { sourceKey: "re-metrics:token:liusd-4w", name: "liUSD 4w vault", pct: 50, risk: "medium" },
      { sourceKey: "re-metrics:offchain-capital", name: "Off-chain insurance / reinsurance capital", pct: 50, risk: "medium" },
    ]);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "re-metrics-offchain-capital-branch",
      effect: "info",
      message: expect.stringContaining("initialCards series"),
    }));
  });

  it("extracts instant redemption vault capacity from redemptionRows", () => {
    const html = metricsHtml("usdc", "100000000000000000000", [
      { chainName: "Ethereum", vaultAddress: "0x5C454f5526e41fBE917b63475CD8CA7E4631B147",
        custodialWalletAddress: "0x9eA38e09F41A9DE53972a68268BA0Dcc6d2fAdf8", totalReserveValueWei: "25000000000000000000000000" },
      { chainName: "Base", vaultAddress: "0x9AB62AebAbE738AB233C447eEdCE88D1D0a61FE3",
        custodialWalletAddress: "0x81d3C071d9c6d3d1f2f307004e9E5bB6db089f64", totalReserveValueWei: "500000000000000000000000" },
    ], "2026-06-15T10:00:00.000Z");
    const result = adaptReMetrics(html);

    expect(result.metadata).toMatchObject({
      redemptionRowsCount: 2,
      redemption: {
        capacityUsd: 25_500_000,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-api",
        routeStatus: "unknown",
        routeStatusSource: "protocol-api",
        holderEligibility: "any-holder",
      },
      details: {
        redemptionRows: [
          expect.objectContaining({ chainName: "Ethereum", capacityUsd: 25_000_000 }),
          expect.objectContaining({ chainName: "Base", capacityUsd: 500_000 }),
        ],
      },
    });
    expectValidAdapterOutput("re-metrics", result);
  });

  it("normalizes large wei-denominated token values", () => {
    const html = metricsHtml("usdc", "100000000000000000000000123456");
    const result = adaptReMetrics(html);

    expect(result.metadata?.stableAssetUsd).toBe(100_000_000_000);
    expect(result.slices[0]).toMatchObject({
      sourceKey: "re-metrics:token:usdc",
      risk: "low",
    });
    expect(result.slices[0].coinId).toBeUndefined();
    expect(result.slices[0].depType).toBeUndefined();
  });

  it("throws when the page no longer exposes the expected metrics payload", () => {
    expect(() => adaptReMetrics("<html></html>")).toThrow("layout-changed");
  });

  it("keeps parser failures distinguishable from layout drift", () => {
    const malformedHtml = `
<html>
  <body>
    <script>
      self.__next_f.push([1,"...\\\"initialCards\\\":[bad-json],\\\"initialChainBreakdowns\\\":{}..."]);
    </script>
  </body>
</html>
`;
    expect(() => adaptReMetrics(malformedHtml)).toThrow("parse-failed");
  });

  it.each([
    ["initialChainBreakdowns", []],
    ["initialCards", {}],
    ["initialTvlData", {}],
    ["redemptionRows", {}],
  ])("rejects a wrong container for %s", (field, value) => {
    const payload = {
      initialChainBreakdowns: {
        ethereum: { asOf: "2026-04-14", rows: [{ tokenSymbol: "usdc", valueWei: "100000000000000000000", valueKnown: true }] },
      },
      ...(field !== "initialTvlData" ? {
        initialCards: [{ seriesKey: "offchain_capital", stats: { current: 100 }, points: [{ date: "2026-04-14", value: 100 }] }],
      } : {}),
      [field as string]: value,
    };
    const html = `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(payload))}]);</script>`;
    expect(() => adaptReMetrics(html)).toThrow("parse-failed");
  });

  it("keeps absent optional redemption data absent", () => {
    expect(adaptReMetrics(metricsHtml()).metadata?.redemption).toBeUndefined();
  });
});

describe("fetchReMetricsReserves", () => {
  const url = "https://app.re.xyz/metrics";
  const nowSec = Math.floor(Date.parse("2026-11-10T12:00:00Z") / 1000);

  it("fetches the embedded metrics page through the shared network harness", async () => {
    const { result, network } = await runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: SAMPLE_HTML } }),
      nowSec,
    });
    expect(result.metadata).toMatchObject({ chainBreakdownCount: 4, trackedTokenCount: 6 });
    expect(network.requests).toEqual([{ url, method: "GET" }]);
  });

  it.each([
    ["missing amount", { valueWei: undefined }, "amount-unavailable"],
    ["malformed amount", { valueWei: "broken" }, "amount-unavailable"],
    ["negative amount", { valueWei: "-1" }, "amount-unavailable"],
    ["numeric amount", { valueWei: 100 }, "amount-unavailable"],
    ["unknown valuation", { valueKnown: false }, "valuation-unavailable"],
    ["missing valuation", { valueKnown: undefined }, "valuation-unavailable"],
    ["missing symbol", { tokenSymbol: undefined }, "identity-unavailable"],
    ["blank symbol", { tokenSymbol: " " }, "identity-unavailable"],
  ] as const)("withholds composition for a risky row with %s", async (_label, patch, reason) => {
    const html = mutateFixtureField<FixtureBreakdowns>("initialChainBreakdowns", (breakdowns) => {
      const row = Object.values(breakdowns).flatMap(({ rows }) => rows)
        .find(({ tokenSymbol }) => typeof tokenSymbol === "string" && tokenSymbol.toLowerCase() === "susde");
      if (!row) throw new Error("Missing sUSDe fixture position");
      Object.assign(row, patch);
    });
    const { result } = await runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: html } }),
      nowSec,
      validate: false,
    });
    expect(result.slices).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: `re-metrics-reserve-${reason}`, effect: "fatal",
    }));
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.stableAssetUsd).toBeUndefined();
    expect(result.metadata?.redemption?.capacityUsd).toBe(166998504.4604357);
    expect(validateAdapterOutput(result, { now: nowSec }).valid).toBe(false);
  });

  it("withholds composition when off-chain capital has no usable valuation", async () => {
    const html = mutateFixtureField<Array<{ seriesKey: string; stats?: { current?: unknown }; points?: unknown[] }>>("initialCards", (cards) => {
      const card = cards.find(({ seriesKey }) => seriesKey === "offchain_capital");
      if (!card) throw new Error("Missing off-chain fixture capital");
      card.stats = {};
      card.points = [];
    });
    const { result } = await runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: html } }), nowSec, validate: false,
    });
    expect(result.slices).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "re-metrics-offchain-value-unavailable", effect: "fatal",
    }));
    expect(validateAdapterOutput(result, { now: nowSec }).valid).toBe(false);
  });

  it("admits a positively identified explicit zero position without requiring its clock", async () => {
    const html = mutateFixtureField<FixtureBreakdowns>("initialChainBreakdowns", (breakdowns) => {
      breakdowns.zero = { rows: [{ tokenSymbol: "susde", valueWei: "0", valueKnown: true }] };
    });
    const { result } = await runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: html } }), nowSec,
    });
    expect(result.slices).toEqual(adaptReMetrics(SAMPLE_HTML).slices);
    expect(result.metadata?.freshnessMode).toBe("verified");
  });

  it.each([undefined, null, "broken", "-1", 100])("withholds partial redemption capacity for %s", async (amount) => {
    const html = mutateFixtureField<Array<{ totalReserveValueWei?: unknown }>>("redemptionRows", (rows) => {
      rows[0].totalReserveValueWei = amount;
    });
    const { result } = await runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: html } }), nowSec,
    });
    expect(result.slices).toEqual(adaptReMetrics(SAMPLE_HTML).slices);
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.redemptionRowsCount).toBeUndefined();
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "re-metrics-redemption-incomplete", effect: "degraded",
    }));
  });

  it("publishes observed zero redemption capacity rather than unavailable capacity", async () => {
    const html = mutateFixtureField<Array<{ totalReserveValueWei: string }>>("redemptionRows", (rows) => {
      for (const row of rows) row.totalReserveValueWei = "0";
    });
    const { result } = await runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: html } }), nowSec,
    });
    expect(result.metadata?.redemption?.capacityUsd).toBe(0);
    expect(result.metadata?.redemptionRowsCount).toBe(2);
    expect(result.slices).toEqual(adaptReMetrics(SAMPLE_HTML).slices);
  });

  it("rejects a renamed chain-breakdown field instead of publishing stale composition", async () => {
    const drifted = SAMPLE_HTML.replace("\\\"initialChainBreakdowns\\\":", "\\\"chainBreakdowns\\\":");
    await expect(runAdapter("re-metrics", "reusd-re-protocol", {
      network: installAdapterNetwork({ html: { [url]: drifted } }),
      nowSec,
      validate: false,
    })).rejects.toThrow("layout-changed");
  });

  it.each([
    ["an empty breakdowns object", {}],
    ["chains whose rows all report no value", {
      ethereum: { asOf: "2026-09-30", rows: [] },
      base: { asOf: "2026-09-30", rows: [{ tokenSymbol: "usdc", valueWei: "0", valueKnown: true }] },
    }],
  ])("withholds composition for %s instead of publishing 100%% off-chain capital", (_label, initialChainBreakdowns) => {
    const payload = {
      initialChainBreakdowns,
      initialCards: [{
        seriesKey: "offchain_capital",
        stats: { current: 250_178_472.84 },
        points: [{ date: "2026-09-30", value: 250_178_472.84 }],
      }],
    };
    const html = `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(payload))}]);</script>`;
    const result = adaptReMetrics(html);

    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("stableAssetUsd");
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "re-metrics-reserve-rows-unavailable",
      effect: "fatal",
    }));
    expect(validateAdapterOutput(result, { now: Math.floor(Date.parse("2026-09-30") / 1000) }).valid).toBe(false);
  });
});


it.each(["2025-01-01", "2099-01-01", undefined])("does not lend chain freshness to offchain capital dated %s", (date) => {
  const payload = {
    initialChainBreakdowns: {
      ethereum: { asOf: "2026-09-12", rows: [{ tokenSymbol: "usdc", valueWei: "100000000000000000000", valueKnown: true }] },
    },
    initialCards: [{ seriesKey: "offchain_capital", stats: { current: 300 }, points: [{ date, value: 300 }] }],
  };
  const html = `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(payload))}]);</script>`;
  const result = adaptReMetrics(html);
  const validated = validateAdapterOutput(result, { now: Date.parse("2026-09-12") / 1000, maxSourceAgeSec: 3 * 86400 });
  expect([...(result.warnings ?? []), ...validated.warnings]).toContainEqual(expect.objectContaining({ effect: date === "2099-01-01" ? "fatal" : "degraded" }));
  if (date === "2099-01-01") expect(validated.valid).toBe(false);
  else expect(result.metadata?.sourceTimestamp).not.toBe(Date.parse("2026-09-12") / 1000);
});

const CIRCLE_HTML = readGzipTextFixture(new URL("./fixtures/circle-usdc.html.gz", import.meta.url));

const AMBIGUOUS_NEAR_PERCENT_HTML = `
<span data-coin="usdc" data-point="100.8" id="usdc-in-circulation"></span>
<canvas id="usdc_chartjs_canvas"
  data-usdc-us-treasuries="47.08"
  data-usdc-months="19.87"
  data-usdc-cash="11.35"
  data-usdc-in-circulation="21.70">
</canvas>
`;

// Parser/layout boundaries are shared by both coins (they differ only in ids and
// slice tables); this USDC matrix covers every boundary branch, and the EURC
// happy paths below keep the coin-specific wiring.
const { coinType, displayId, canvasId, attributes } = {
  coinType: "usdc",
  displayId: "usdc-in-circulation",
  canvasId: "usdc_chartjs_canvas",
  attributes: 'data-usdc-us-treasuries="70" data-usdc-months="20" data-usdc-cash="10" data-usdc-in-circulation="0"',
};

describe("Circle USDC disclosure boundaries", () => {
  const canvas = `<canvas id="${canvasId}" ${attributes}></canvas>`;
  const anchor = `<span id="${displayId}" data-point="100"></span>`;
  const date = "<p>As of Sep 24, 2026</p>";
  const otherDate = "<p>As of Jan 01, 2020</p>";
  const padding = " ".repeat(3_000);

  it("ignores preceding decoy reserve attributes", () => {
    const baseline = adaptCircleTransparency(CIRCLE_HTML, coinType);
    const result = adaptCircleTransparency(`<div ${attributes}></div>${CIRCLE_HTML}`, coinType);
    expect(result.slices).toEqual(baseline.slices);
    expect(result.metadata?.diag).toEqual(baseline.metadata?.diag);
  });

  it("rejects duplicate authoritative nodes", () => {
    expect(() => adaptCircleTransparency(`${canvas}${CIRCLE_HTML}`, coinType)).toThrow("layout-changed");
  });

  it("rejects a missing authoritative node even with valid attributes elsewhere", () => {
    expect(() => adaptCircleTransparency(`<div ${attributes}></div>${anchor}${date}`, coinType))
      .toThrow("layout-changed");
    expect(() => adaptCircleTransparency(`<div id="${canvasId}" ${attributes}></div>`, coinType))
      .toThrow("layout-changed");
  });

  it("does not borrow an attribute missing from the authoritative canvas", () => {
    const incomplete = canvas.replace(/data-[\w-]+="[\d.]+"/, "");
    expect(() => adaptCircleTransparency(`<div ${attributes}></div>${incomplete}`, coinType))
      .toThrow("layout-changed");
  });

  it("prefers one real local date over unrelated global dates", () => {
    const result = adaptCircleTransparency(`${otherDate}${padding}${date}${anchor}${canvas}`, coinType);
    expect(result.metadata?.sourceTimestamp).toBe(Date.UTC(2026, 8, 24) / 1000);
    expect(result.metadata?.freshnessMode).toBe("verified");
  });

  it("rejects distinct dates inside the local window", () => {
    const result = adaptCircleTransparency(`${date}${anchor}${otherDate}${canvas}`, coinType);
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "circle-disclosure-timestamp-ambiguous" }));
  });

  it("accepts repeated occurrences of one local date", () => {
    const result = adaptCircleTransparency(`${date}${anchor}${date}${canvas}`, coinType);
    expect(result.metadata?.sourceTimestamp).toBe(Date.UTC(2026, 8, 24) / 1000);
  });

  it("uses only a unique global date when the circulation anchor is missing", () => {
    const result = adaptCircleTransparency(`${date}${padding}${canvas}${date}`, coinType);
    expect(result.metadata?.sourceTimestamp).toBe(Date.UTC(2026, 8, 24) / 1000);
    for (const dates of [`${date}${otherDate}`, `${otherDate}${date}`]) {
      const ambiguous = adaptCircleTransparency(`${dates}${padding}${canvas}`, coinType);
      expect(ambiguous.metadata?.freshnessMode).toBe("unverified");
      expect(ambiguous.metadata?.sourceTimestamp).toBeUndefined();
      expect(ambiguous.metadata?.redemption?.sourceTimestamp).toBeUndefined();
      expect(ambiguous.warnings).toContainEqual(expect.objectContaining({ code: "circle-disclosure-timestamp-ambiguous" }));
    }
  });

  it("keeps an undated disclosure unverified", () => {
    const result = adaptCircleTransparency(`${anchor}${canvas}`, coinType);
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
  });
});

describe("adaptCircleTransparency", () => {
  it.each(["usdc-circle", "eurc-circle"])("models %s bank redemptions as multi-day and eventual-only", async (stablecoinId) => {
    const config = getRedemptionBackstopConfig(stablecoinId)!;
    const now = Date.parse("2026-11-26T12:00:00Z") / 1000;
    const capacity = await resolveRedemptionCapacity(
      {} as D1Database, stablecoinId, config.capacityModel, 68_000_000_000, now,
      { reserveSnapshotMetadata: null },
    );
    expect(config.settlementModel).toBe("days");
    expect(capacity).toMatchObject({
      immediateCapacityUsd: null, immediateCapacityRatio: null, eventualCapacityUsd: 68_000_000_000,
    });
  });

  it("uses Circle's reserve disclosure date without attributing it to contextual redemption terms", () => {
    const result = adaptCircleTransparency(`${CIRCLE_HTML}<div>As of Aug 06, 2026</div>`, "usdc");

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: Date.UTC(2026, 10, 5) / 1000,
      redemption: {
        capacityKind: "documented-bound",
        freshnessKind: "unverified",
        routeStatus: "unknown",
        holderEligibility: "verified-customer",
      },
    });
    expect(result.metadata?.redemption?.sourceTimestamp).toBeUndefined();
  });

  it.each(["usdc", "eurc"])("retains the %s chart across its recorded weekly refresh day", (coinType) => {
    const html = readFileSync(join(FIXTURES_DIR, "circle-transparency-2026-10-01.html"), "utf8");
    const result = adaptCircleTransparency(html, coinType);
    const nowSec = Date.parse("2026-10-01T13:16:17Z") / 1000;
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-09-24") / 1000);
    expect(result.metadata?.redemption?.sourceTimestamp).toBeUndefined();
    expect(validateAdapterOutput(result, { now: nowSec, adapter: getReserveAdapter("circle-transparency")! }).valid).toBe(true);
  });

  it.each(["usdc", "eurc"])("admits the archived %s chart through its expected publication window", (coinType) => {
    const html = readFileSync(join(FIXTURES_DIR, "circle-transparency-2026-10-01.html"), "utf8");
    const result = adaptCircleTransparency(html, coinType);
    const adapter = getReserveAdapter("circle-transparency")!;
    const staleAt = Date.parse("2026-09-24") / 1_000 + 8 * 86400 + 1;
    const hasStaleWarning = (now: number) => validateAdapterOutput(result, { adapter, now }).warnings
      .some(({ code }) => code === "stale-source-data");
    expect(hasStaleWarning(staleAt)).toBe(true);
    expect(hasStaleWarning(Date.parse("2026-10-01T13:16:17Z") / 1_000)).toBe(false);
  });

  it("normalizes current absolute-value USDC disclosures into percentages", () => {
    const result = adaptCircleTransparency(CIRCLE_HTML, "usdc");
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: Date.UTC(2026, 10, 5) / 1000,
    });
    expect(result.metadata?.diag).not.toHaveProperty("rawSumDeviation");
    expect(result.slices).toEqual([
      { sourceKey: "circle:usdc:overnight-reverse-treasury-repo", name: "Overnight Reverse Treasury Repo", pct: expect.closeTo(51.96481770463897, 8), risk: "very-low" },
      { sourceKey: "circle:usdc:treasuries-under-3m", name: "<3-Month U.S. Treasuries", pct: expect.closeTo(32.99758831039864, 8), risk: "very-low" },
      { sourceKey: "circle:usdc:bank-deposits", name: "Cash at Regulated Financial Institutions", pct: expect.closeTo(15.037593984962408, 8), risk: "very-low" },
    ]);
  });

  it("normalizes current absolute-value EURC disclosures into percentages", () => {
    const result = adaptCircleTransparency(CIRCLE_HTML, "eurc");
    expect(result.metadata?.diag).not.toHaveProperty("rawSumDeviation");
    expect(result.slices).toEqual([
      { sourceKey: "circle:eurc:bank-deposits", name: "Cash at Regulated Financial Institutions", pct: 100, risk: "very-low" },
    ]);
  });

  it("reports upstream percentage drift without repairing it", () => {
    const result = adaptCircleTransparency(AMBIGUOUS_NEAR_PERCENT_HTML.replace('data-usdc-cash="11.35"', 'data-usdc-cash="10.55"'), "usdc");
    expect(result.metadata?.diag).toMatchObject({ rawSumDeviation: expect.closeTo(0.8, 6) });
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(99.2, 6);
  });

  it("uses a unique global reserve disclosure date when the coin tab has no local date", () => {
    const htmlWithoutLocalDate = CIRCLE_HTML.replace(/\bAs of\s+[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}\b/gi, "");
    const farPadding = "<div>" + "x".repeat(3_000) + "</div>";
    const result = adaptCircleTransparency(`<p>As of May 07, 2026</p>${farPadding}${htmlWithoutLocalDate}`, "eurc");

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: Date.UTC(2026, 4, 7) / 1000,
    });
  });

  it("does not use an ambiguous global reserve disclosure date", () => {
    const htmlWithoutLocalDate = CIRCLE_HTML.replace(/\bAs of\s+[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}\b/gi, "");
    const farPadding = "<div>" + "x".repeat(3_000) + "</div>";
    const result = adaptCircleTransparency(
      `<p>As of May 07, 2026</p>${farPadding}${htmlWithoutLocalDate}${farPadding}<p>As of Apr 01, 2026</p>`,
      "eurc",
    );

    expect(result.metadata).toMatchObject({
      freshnessMode: "unverified",
      details: {
        freshnessSource: "html-disclosure",
      },
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "circle-disclosure-timestamp-ambiguous" }));
    expect(result.slices).toEqual([
      { sourceKey: "circle:eurc:bank-deposits", name: "Cash at Regulated Financial Institutions", pct: 100, risk: "very-low" },
    ]);
  });

  it("throws layout-changed when a data-usdc-* attribute carries a multi-dot value like '4.7.18'", () => {
    const html = `
<canvas id="usdc_chartjs_canvas"
  data-usdc-us-treasuries="4.7.18"
  data-usdc-months="19.87"
  data-usdc-cash="11.35"
  data-usdc-in-circulation="21.70">
</canvas>
`;

    expect(() => adaptCircleTransparency(html, "usdc")).toThrow(/layout-changed/);
    expect(() => adaptCircleTransparency(html, "usdc")).toThrow(/data-usdc-us-treasuries/);
  });

  it("accepts a valid allocation with a zero disclosure row and omits the zero slice", () => {
    const html = `
<span data-coin="usdc" data-point="100" id="usdc-in-circulation"></span>
<canvas id="usdc_chartjs_canvas"
  data-usdc-us-treasuries="70"
  data-usdc-months="20"
  data-usdc-cash="10"
  data-usdc-in-circulation="0">
</canvas>
`;
    const result = adaptCircleTransparency(html, "usdc");

    expect(result.slices).toEqual([
      { sourceKey: "circle:usdc:overnight-reverse-treasury-repo", name: "Overnight Reverse Treasury Repo", pct: 70, risk: "very-low" },
      { sourceKey: "circle:usdc:treasuries-under-3m", name: "<3-Month U.S. Treasuries", pct: 20, risk: "very-low" },
      { sourceKey: "circle:usdc:bank-deposits", name: "Cash at Regulated Financial Institutions", pct: 10, risk: "very-low" },
    ]);
  });

  it("throws layout-changed when every disclosure row reads zero", () => {
    const html = `
<span data-coin="usdc" data-point="0" id="usdc-in-circulation"></span>
<canvas id="usdc_chartjs_canvas"
  data-usdc-us-treasuries="0"
  data-usdc-months="0"
  data-usdc-cash="0"
  data-usdc-in-circulation="0">
</canvas>
`;
    expect(() => adaptCircleTransparency(html, "usdc")).toThrow(/layout-changed/);
  });

  it("matches the issuer chart's category wiring and retains bank shares outside score-bearing rows", () => {
    const html = readFileSync(join(FIXTURES_DIR, "circle-transparency-2026-10-01.html"), "utf8");
    const usdc = adaptCircleTransparency(html, "usdc");
    expect(usdc.slices).toEqual([
      { sourceKey: "circle:usdc:overnight-reverse-treasury-repo", name: "Overnight Reverse Treasury Repo", pct: expect.closeTo(37.68 / 75.5 * 100, 0), risk: "very-low" },
      { sourceKey: "circle:usdc:treasuries-under-3m", name: "<3-Month U.S. Treasuries", pct: expect.closeTo(26.84 / 75.5 * 100, 0), risk: "very-low" },
      { sourceKey: "circle:usdc:bank-deposits", name: "Cash at Regulated Financial Institutions", pct: expect.closeTo((9.48 + 1.5) / 75.5 * 100, 0), risk: "very-low" },
    ]);
    expect(usdc.metadata?.bankDepositBreakdown).toEqual({
      sourceKey: "circle:usdc:bank-deposits", unit: "USD-billion", sifi: 9.48, other: 1.5,
    });
    const eurc = adaptCircleTransparency(html, "eurc");
    expect(eurc.slices).toEqual([
      { sourceKey: "circle:eurc:bank-deposits", name: "Cash at Regulated Financial Institutions", pct: 100, risk: "very-low" },
    ]);
    expect(eurc.metadata?.bankDepositBreakdown).toEqual({
      sourceKey: "circle:eurc:bank-deposits", unit: "EUR-million", sifi: 402.12, other: 4.96,
    });
  });

  it.each(["usdc", "eurc"])("joins %s aggregate bank cash to a period-matched fallback without inventing a bank split", (coinType) => {
    const html = readFileSync(join(FIXTURES_DIR, "circle-transparency-2026-10-01.html"), "utf8");
    const live = adaptCircleTransparency(html, coinType).slices;
    const sourceKey = `circle:${coinType}:bank-deposits`;
    const meta: V9ExtensionRegistryMeta = {
      id: `${coinType}-circle`,
      reserves: [{
        sourceKey, name: "Examined aggregate net bank cash", pct: 100, risk: "very-low",
        assetClass: "bank-deposit", issuerOrObligor: "Undisclosed regulated bank counterparties",
        riskFactors: ["counterparty", "custody", "concentration"], liquidityHorizon: "immediate",
      }],
      reserveReview: {
        reviewedAt: "2026-10-01", reviewer: "fixture", confidence: "verified",
        sources: [{ label: "Dated examination", url: "https://example.com/august.pdf" }],
        rationale: "Complete examined bank cash net of disclosed settlement adjustments",
        compositionBasis: "Dated examination", compositionAsOf: "2026-08-31",
        scope: "full-composition", knownUnknownExposure: "Bank counterparties undisclosed", knownUnknownExposurePct: 0,
      },
      proofOfReserves: {
        type: "independent-audit", url: "https://example.com/transparency",
        latestReport: {
          periodEnd: "2026-08-31", assuranceMethod: "examination", scope: "assets-and-liabilities",
          liabilityReconciliation: "full", reviewer: "fixture", confidence: "verified",
          sources: [{ label: "Dated examination", url: "https://example.com/august.pdf" }],
        },
      },
      liveReservesConfig: {
        adapter: "circle-transparency", version: 2, semantics: "attestation-mix",
        inputs: { primary: { kind: "http-html", url: "https://www.circle.com/transparency" } },
        params: { coinType },
      },
    };
    const clockSec = Date.UTC(2026, 9, 1, 12) / 1000;
    const classifications = buildReviewedReserveClassifications(live, meta, clockSec);
    const bank = classifications.find((row) => row.assetClass === "bank-deposit");
    expect(bank).toMatchObject({
      issuerOrObligorKey: "Undisclosed regulated bank counterparties",
      riskFactors: ["concentration", "counterparty", "custody"],
      failureDomains: [{ kind: "reserve-issuer", key: "Undisclosed regulated bank counterparties" }],
    });
    expect(buildSafetyScoreV9ReviewedCuratedFallbackReserveRows(meta, clockSec)).toMatchObject({
      evidenceClass: "static-validated", provenance: "curated-fallback", rows: meta.reserves,
    });
    expect(buildSafetyScoreV9ReviewedCuratedFallbackReserveRows({
      ...meta, reserveReview: { ...meta.reserveReview!, compositionAsOf: "2026-09-24" },
    }, clockSec)).toBeNull();
    expect(buildSafetyScoreV9ReviewedCuratedFallbackReserveRows({
      ...meta, reserveReview: { ...meta.reserveReview!, compositionAsOf: undefined },
    }, clockSec)).toBeNull();
  });
});

const QUANTOZ_HTML = `
<div class="qtr-snapshot-heading"><p><span>Published snapshot <time datetime="2026-04-20">20 April 2026</time></span></p></div>
<article class="qtr-token qtr-euro" aria-labelledby="qtr-eurq-title">
  <div class="qtr-token-head"><div><h3 id="qtr-eurq-title">EURQ</h3><p>Euro e-money token</p></div></div>
  <dl class="qtr-reserve-values">
    <div><dt>Tokens in circulation</dt><dd>€3,881,707</dd></div>
    <div class="qtr-ratio"><dt><svg aria-hidden="true"><path d="M1 1"/></svg> Reserve ratio</dt><dd>100.20%</dd></div>
  </dl>
  <div class="qtr-assets"><p class="qtr-label">Reported reserve composition</p>
    <dl>
      <div><dt><svg aria-hidden="true"><path d="M1 1"/></svg> Cash</dt><dd>30%</dd></div>
      <div><dt><svg aria-hidden="true"><path d="M1 1"/></svg> Government bonds</dt><dd>70%</dd></div>
    </dl>
  </div>
</article>
<article class="qtr-token qtr-dollar" aria-labelledby="qtr-usdq-title">
  <div class="qtr-token-head"><div><h3 id="qtr-usdq-title">USDQ</h3><p>US dollar e-money token</p></div></div>
  <dl class="qtr-reserve-values">
    <div><dt>Tokens in circulation</dt><dd>$6,099,501</dd></div>
    <div class="qtr-ratio"><dt><svg aria-hidden="true"><path d="M1 1"/></svg> Reserve ratio</dt><dd>100.67%</dd></div>
  </dl>
  <div class="qtr-assets"><p class="qtr-label">Reported reserve composition</p>
    <dl>
      <div><dt><svg aria-hidden="true"><path d="M1 1"/></svg> Cash</dt><dd>30%</dd></div>
      <div><dt><svg aria-hidden="true"><path d="M1 1"/></svg> Government bonds</dt><dd>70%</dd></div>
    </dl>
  </div>
</article>
`;

/**
 * Trimmed live markup fetched from https://www.quantoz.com/transparency on 2026-09-24 after
 * the site redesign replaced the old "Reserve Status Overview" table (`UPDATED: <date>` tagline,
 * EUR-style `€4.302.714` numbers) with per-token cards dated by a
 * `Published snapshot <time datetime="…">` heading and US-formatted numbers.
 */
const LIVE_QUANTOZ_HTML = `
<div class="qtr-snapshot-heading"><p><svg class="qv-icon" aria-hidden="true" focusable="false"></svg><span>Published snapshot <time datetime="2026-08-30">30 August 2026</time></span></p></div>
<article class="qtr-token qtr-euro" aria-labelledby="qtr-eurq-title">
  <div class="qtr-token-head"><img src="/assets/token-eurq.svg" width="78" height="78" alt=""><div><h3 id="qtr-eurq-title">EURQ</h3><p>Euro e-money token</p></div></div>
  <dl class="qtr-reserve-values">
    <div><dt>Tokens in circulation</dt><dd>€4,302,714</dd></div>
    <div class="qtr-ratio"><dt><svg class="qv-icon" aria-hidden="true" focusable="false"></svg> Reserve ratio</dt><dd>100.76%</dd></div>
  </dl>
  <div class="qtr-assets"><p class="qtr-label">Reported reserve composition</p>
    <dl>
      <div><dt><svg class="qv-icon" aria-hidden="true" focusable="false"></svg> Cash</dt><dd>33%</dd></div>
      <div><dt><svg class="qv-icon" aria-hidden="true" focusable="false"></svg> Government bonds</dt><dd>66%</dd></div>
    </dl>
  </div>
</article>
<article class="qtr-token qtr-dollar" aria-labelledby="qtr-usdq-title">
  <div class="qtr-token-head"><img src="/assets/token-usdq.svg" width="78" height="78" alt=""><div><h3 id="qtr-usdq-title">USDQ</h3><p>US dollar e-money token</p></div></div>
  <dl class="qtr-reserve-values">
    <div><dt>Tokens in circulation</dt><dd>$5,684,016</dd></div>
    <div class="qtr-ratio"><dt><svg class="qv-icon" aria-hidden="true" focusable="false"></svg> Reserve ratio</dt><dd>101.91%</dd></div>
  </dl>
  <div class="qtr-assets"><p class="qtr-label">Reported reserve composition</p>
    <dl>
      <div><dt><svg class="qv-icon" aria-hidden="true" focusable="false"></svg> Cash</dt><dd>33%</dd></div>
      <div><dt><svg class="qv-icon" aria-hidden="true" focusable="false"></svg> Government bonds</dt><dd>66%</dd></div>
    </dl>
  </div>
</article>
<section><h3>100% Highly Liquid Reserves</h3></section>
`;

const LIVE_NOW_SEC = Date.UTC(2026, 8, 11) / 1000;

describe("adaptQuantozTransparency", () => {
  it("parses EURQ reserve composition and source timestamp", () => {
    const result = adaptQuantozTransparency(QUANTOZ_HTML, "EURQ");

    expect(result.slices).toEqual([
      { sourceKey: "quantoz-transparency:government-bonds", name: "Government bonds (Netherlands, Germany, and US)", pct: 70, risk: "very-low" },
      { sourceKey: "quantoz-transparency:cash", name: "Cash deposits at Tier 1 European banks", pct: 30, risk: "very-low" },
    ]);
    expect(result.metadata).toMatchObject({
      token: "EURQ",
      totalSupply: 3_881_707,
      reserveRatioPct: 100.2,
      cashPct: 30,
      governmentBondPct: 70,
      freshnessMode: "verified",
      sourceTimestamp: Date.UTC(2026, 3, 20) / 1000,
    });
    expect(result.warnings).toBeUndefined();
  });

  it("emits a degraded warning when the reserve ratio is below threshold", () => {
    const result = adaptQuantozTransparency(QUANTOZ_HTML.replace("100.67%", "99.00%"), "USDQ");

    expectWarnings(result, ["reserve-undercollateralized"]);
  });

  it("treats the live whole-number 33% / 66% allocation as rounding, not drift", () => {
    const result = adaptQuantozTransparency(LIVE_QUANTOZ_HTML, "EURQ");

    expect(result.slices).toEqual([
      { sourceKey: "quantoz-transparency:government-bonds", name: "Government bonds (Netherlands, Germany, and US)", pct: 66, risk: "very-low" },
      { sourceKey: "quantoz-transparency:cash", name: "Cash deposits at Tier 1 European banks", pct: 33, risk: "very-low" },
    ]);
    expect(result.metadata).toMatchObject({
      token: "EURQ",
      totalSupply: 4_302_714,
      reserveRatioPct: 100.76,
      cashPct: 33,
      governmentBondPct: 66,
      sourceTimestamp: Date.UTC(2026, 7, 30) / 1000,
    });
    // The disclosed whole-number percentages are published as read (no 99 -> 100 remainder
    // repair), and the 99% sum stays out of the raw-deviation input because the source's own
    // rounding envelope explains it.
    expect(result.metadata?.diag).toEqual({ roundingEnvelopePct: 1, publishedAllocationSumPct: 99 });
    expectWarningEffect(result, "published-percentages-rounded", "info");
  });

  it("throws when the update timestamp is missing", () => {
    expect(() => adaptQuantozTransparency(
      QUANTOZ_HTML.replace('<span>Published snapshot <time datetime="2026-04-20">20 April 2026</time></span>', ""),
      "EURQ",
    )).toThrow(/layout-changed/);
  });

  it.each(["."])("rejects oversized raw numeric fields containing %s", (delimiter) => {
    const html = QUANTOZ_HTML.replace(/(<dt>Tokens in circulation<\/dt><dd>)[\s\S]*?(<\/dd>)/,
      (_match, start, end) => start + delimiter.repeat(10_000) + end);
    expect(() => adaptQuantozTransparency(html, "EURQ")).toThrow(/oversized numeric field/);
  });

  it("fails closed when the circulation label is renamed", () => {
    expect(() => adaptQuantozTransparency(
      QUANTOZ_HTML.replace("<dt>Tokens in circulation</dt>", "<dt>Circulating supply</dt>"),
      "EURQ",
    )).toThrow(/missing or malformed EURQ total-supply column/);
  });

  it("rejects a surplus percentage inside the composition list", () => {
    const ambiguousHtml = LIVE_QUANTOZ_HTML.replace(
      "<dd>66%</dd>",
      "<dd>66%</dd><div><dt>Other bonds</dt><dd>1%</dd></div>",
    );

    expect(() => adaptQuantozTransparency(ambiguousHtml, "EURQ"))
      .toThrow("missing, reordered, or extra reserve-composition percentages");
  });
});
describe("fetchQuantozTransparencyReserves", () => {
  const url = "https://www.quantoz.com/transparency";
  const nowSec = Date.UTC(2026, 3, 20, 1) / 1000;

  it.each(["eurq-quantoz", "usdq-quantoz"])("rejects the freshly fetched October capture of %s on its August accounting date", async (coinId) => {
    const { result, report } = await runAdapter("quantoz-transparency", coinId, {
      network: { html: { [url]: readFileSync(new URL("./fixtures/quantoz-aug30-disclosure.html", import.meta.url), "utf8") } },
      nowSec: Date.parse("2026-10-07T20:47:43Z") / 1000,
    });
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-08-30T00:00:00Z") / 1000);
    expectWarningEffect(result, "published-percentages-rounded", "info");
    expectWarningEffect(report, "stale-source-data", "degraded");
    // The unrepaired 99% disclosed sum sits inside the declared rounding envelope, so the shared gate stays quiet.
    expect(report.warnings.some((warning) => warning.code === "pct-sum-deviation")).toBe(false);
  });

  it("fetches the reviewed token through the shared network harness", async () => {
    const { result, network } = await runAdapter("quantoz-transparency", "eurq-quantoz", {
      network: installAdapterNetwork({ html: { [url]: QUANTOZ_HTML } }),
      nowSec,
    });
    expect(result.metadata).toMatchObject({ token: "EURQ", totalSupply: 3_881_707 });
    expect(network.requests).toEqual([{ url, method: "GET" }]);
  });

  it("rejects a renamed snapshot heading instead of publishing stale data", async () => {
    await expect(runAdapter("quantoz-transparency", "eurq-quantoz", {
      network: installAdapterNetwork({ html: { [url]: QUANTOZ_HTML.replace("Published snapshot", "Page generated") } }),
      nowSec,
      validate: false,
    })).rejects.toThrow("layout-changed");
  });

  it.each(["eurq-quantoz", "usdq-quantoz"])(
    "publishes the live rounded allocation of %s unrepaired at ok status",
    async (coinId) => {
      const { result, report } = await runAdapter("quantoz-transparency", coinId, {
        network: installAdapterNetwork({ html: { [url]: LIVE_QUANTOZ_HTML } }),
        nowSec: LIVE_NOW_SEC,
      });

      expect(result.metadata).toMatchObject({
        token: coinId.startsWith("eurq") ? "EURQ" : "USDQ",
        cashPct: 33,
        governmentBondPct: 66,
      });
      expectWarningEffect(result, "published-percentages-rounded", "info");
      // Disclosed percentages are not repaired to 100; the one-point sum is within the disclosed rounding envelope.
      expect(report.warnings.filter((warning) => warning.effect !== "info")).toEqual([]);
    },
  );

  it("degrades when the published allocation drifts past the whole-number rounding envelope", async () => {
    const { result, report } = await runAdapter("quantoz-transparency", "eurq-quantoz", {
      network: installAdapterNetwork({ html: { [url]: LIVE_QUANTOZ_HTML.replace("<dd>33%</dd>", "<dd>32%</dd>") } }),
      nowSec: LIVE_NOW_SEC,
    });

    // 98% is two points off, twice the one-point envelope two rounded categories can explain.
    expect(result.metadata?.diag).toMatchObject({ rawSumDeviation: 2, roundingEnvelopePct: 1 });
    expectWarningEffect(report, "pct-sum-deviation", "degraded");
  });

  it("fails closed when the published allocation cannot be reconciled with 100%", async () => {
    await expect(runAdapter("quantoz-transparency", "eurq-quantoz", {
      network: installAdapterNetwork({ html: { [url]: LIVE_QUANTOZ_HTML.replace("<dd>33%</dd>", "<dd>30%</dd>") } }),
      nowSec: LIVE_NOW_SEC,
      validate: false,
    })).rejects.toThrow(/sum to 96/);
  });
});

const SGFORGE_SAMPLE_HTML = readGzipTextFixture(new URL("./fixtures/sgforge-coinvertible-eur.html.gz", import.meta.url));
const MAY_7_2026_NOON_UTC = Date.UTC(2026, 4, 7, 12) / 1000;
const CURRENT_LAST_UPDATE_RE = /Last update \d{1,2}\/\d{2}\/\d{2,4}/g;

describe("adaptSgForgeCoinvertible", () => {
  it("maps the EUR CoinVertible block into a single cash reserve slice", () => {
    const result = adaptSgForgeCoinvertible(SGFORGE_SAMPLE_HTML, "eur");
    expect(result.slices).toEqual([
      { sourceKey: "sgforge-coinvertible:cash-deposits", name: "Euro cash deposits at Societe Generale", pct: 100, risk: "very-low" },
    ]);
    expect(result.metadata).toMatchObject({
      coinType: "eur",
      circulationAmount: 173644800.93,
      cashAmount: 173644800.93,
      collateralizationRatio: 1,
      cashCoveragePct: 100,
      details: {
        bankBreakdown: [
          { bankName: "Societe Generale", bankPct: 100, cashAmount: 173644800.93 },
        ],
      },
      lastUpdate: "10/11/2026",
      sourceTimestamp: Date.UTC(2026, 10, 10) / 1000,
      freshnessMode: "verified",
      redemption: {
        capacityKind: "documented-bound",
        freshnessKind: "verified-source-timestamp",
        sourceTimestamp: Date.UTC(2026, 10, 10) / 1000,
        routeStatus: "unknown",
        holderEligibility: "verified-customer",
      },
    });
  });

  it("maps the two-bank USD CoinVertible block into one normalized cash slice without dropping either bucket", () => {
    const result = adaptSgForgeCoinvertible(SGFORGE_SAMPLE_HTML, "usd");

    expect(result.slices).toEqual([
      { sourceKey: "sgforge-coinvertible:cash-deposits", name: "U.S. dollar cash deposits at BNY and Societe Generale", pct: 100, risk: "very-low" },
    ]);
    expect(result.slices).toHaveLength(1);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      coinType: "usd",
      circulationAmount: 11926206,
      cashAmount: 11926206,
      collateralizationRatio: 1,
      cashCoveragePct: 100,
      details: {
        bankBreakdown: [
          { bankName: "BNY", bankPct: 8.38, cashAmount: 1000000 },
          { bankName: "Societe Generale", bankPct: 91.62, cashAmount: 10926206 },
        ],
      },
    });
  });

  it("throws when the expected disclosure block is missing", () => {
    expect(() => adaptSgForgeCoinvertible("<html></html>", "eur")).toThrow("layout-changed");
  });

  it("keeps European slash dates when they are not future-dated", () => {
    const html = SGFORGE_SAMPLE_HTML.replace(CURRENT_LAST_UPDATE_RE, "Last update 7/05/26");
    const result = adaptSgForgeCoinvertible(html, "eur", { nowSec: MAY_7_2026_NOON_UTC });

    expect(result.metadata).toMatchObject({
      lastUpdate: "7/05/26",
      sourceTimestamp: Date.UTC(2026, 4, 7) / 1000,
    });
  });

  it("accepts current SG Forge markup with a line break and four-digit slash date", () => {
    // The live fixture already carries the `<br/>` between the amount and the
    // "Last update" span, so only the date needs to be pinned here.
    const html = SGFORGE_SAMPLE_HTML.replace(CURRENT_LAST_UPDATE_RE, "Last update 2/06/2026");
    const result = adaptSgForgeCoinvertible(html, "eur", { nowSec: Date.UTC(2026, 5, 2, 12) / 1000 });

    expect(result.metadata).toMatchObject({
      lastUpdate: "2/06/2026",
      sourceTimestamp: Date.UTC(2026, 5, 2) / 1000,
    });
  });

  it("falls back to U.S. slash dates when the European interpretation would be future-dated", () => {
    const html = SGFORGE_SAMPLE_HTML.replace(CURRENT_LAST_UPDATE_RE, "Last update 5/07/26");
    const result = adaptSgForgeCoinvertible(html, "eur", { nowSec: MAY_7_2026_NOON_UTC });

    expect(result.metadata).toMatchObject({
      lastUpdate: "5/07/26",
      sourceTimestamp: Date.UTC(2026, 4, 7) / 1000,
    });
  });

  it("throws parse-failed when localized amounts become unreadable", () => {
    const malformedAmountHtml = `
<div class="coinvertible_eur_usd">
  <h5><span>EUR CoinVertible in circulation</span></h5>
  <div class="coinvertible_number">
    not-a-number <span class="ft-small c-secondary">Last update 20/03/26</span>
  </div>
  <div class="coinvertible_clt" style="--sg-percent: 100%;">
    <div class="bank">Societe Generale : 100%</div>
  </div>
  <div class="coinvertible_cash">
    <div class="number">92 476 840,64 €</div>
  </div>
</div>
`;
    expect(() => adaptSgForgeCoinvertible(malformedAmountHtml, "eur")).toThrow("parse-failed");
  });

  it("requires complete localized SG Forge amounts", () => {
    const parse = (amount: string) => adaptSgForgeCoinvertible(
      SGFORGE_SAMPLE_HTML.replace(/173 644 800,93\s+\u20ac/, amount), "eur",
    ).metadata?.cashAmount;
    for (const amount of ["1 234,56 EUR", "1,234.56"]) expect(parse(amount)).toBe(1234.56);
    for (const amount of ["100bad\u20ac", "100\u20acbad", "1,2,3"]) expect(() => parse(amount)).toThrow("parse-failed");
  });

  it("degrades when cash coverage falls below circulation", () => {
    const undercoveredHtml = SGFORGE_SAMPLE_HTML.replace(/173 644 800,93\s+€/, "138 000 000,00 €");
    const result = adaptSgForgeCoinvertible(undercoveredHtml, "eur");

    expect(result.metadata?.collateralizationRatio).toBeLessThan(0.995);
    expect(result.warnings?.[0]).toMatchObject({
      code: "reserve-undercollateralized",
      effect: "degraded",
    });
  });

  it("throws when the reserve bank percentage is outside expected range", () => {
    const invalidPctHtml = SGFORGE_SAMPLE_HTML.replace(/Societe Generale\s*:\s*100%/, "Societe Generale : 101%");

    expect(() => adaptSgForgeCoinvertible(invalidPctHtml, "eur")).toThrow("layout-changed");
  });

  it("throws when bank and cash bucket counts differ", () => {
    const mismatchedBucketsHtml = SGFORGE_SAMPLE_HTML.replace(
      /<div class="number">\s*10 926 206,00/,
      '<div class="not-a-number">10 926 206,00',
    );

    expect(() => adaptSgForgeCoinvertible(mismatchedBucketsHtml, "usd")).toThrow("layout-changed");
  });
});

describe("fetchSgForgeCoinvertibleReserves", () => {
  const url = "https://www.sgforge.com/product/coinvertible/";
  const nowSec = Date.parse("2026-11-10T12:00:00Z") / 1000;

  it("fetches the EUR disclosure through the shared network harness", async () => {
    const { result, network } = await runAdapter("sgforge-coinvertible", "eurcv-societe-generale-forge", {
      network: installAdapterNetwork({ html: { [url]: SGFORGE_SAMPLE_HTML } }),
      nowSec,
    });
    expect(result.metadata).toMatchObject({ coinType: "eur", circulationAmount: 173644800.93 });
    expect(network.requests).toEqual([{ url, method: "GET" }]);
  });

  it("rejects a renamed disclosure block instead of publishing stale cash", async () => {
    await expect(runAdapter("sgforge-coinvertible", "eurcv-societe-generale-forge", {
      network: installAdapterNetwork({ html: { [url]: SGFORGE_SAMPLE_HTML.replace("EUR CoinVertible in circulation", "EUR reserve in circulation") } }),
      nowSec,
      validate: false,
    })).rejects.toThrow("layout-changed");
  });
});
