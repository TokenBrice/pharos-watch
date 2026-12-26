import { readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import { validateAdapterOutput } from "../validate";
import {
  adapterFixture,
  encodeLatestRoundData,
  expectedSlice,
  expectAdapterWarning,
  expectWarnings,
  installAdapterNetwork,
  runAdapter,
  expectWarningEffect,
  type AdapterRpcValue,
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

describe("fetchReMetricsReserves", () => {
  const nowSec = 1_798_109_100;
  const SUSDE = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
  const FEED = "avalanche:0xc79a363a3f849d8b3f6a1932f748ea9d4fb2f607";
  const LP = "ethereum:0x5c2ab69eb2bf12a2f4572d178687bd4660512972";
  const GATEWAY = "ethereum:0x8aeb9453ef22cb38abc7a3af9c208f65c1bfe31e";
  const VAULT = "0x5c454f5526e41fbe917b63475cd8ca7e4631b147";
  const CUSTODY = "0x295f67fdb21255a3db82964445628a706fbe689e";
  const E18 = 10n ** 18n;
  const susdeOf = (holder: string) => `ethereum:${SUSDE}:${encodeBalanceOfCallData(holder)}`;
  // Whole-token balances: 40 sUSDe and 4 LP in custody, 10 sUSDe in the vault, 6 USDC on Base.
  const rpc = (overrides: Record<string, AdapterRpcValue> = {}): Record<string, AdapterRpcValue> => ({
    "balanceOf(address)": 0,
    [susdeOf(CUSTODY)]: 40n * E18,
    [susdeOf(VAULT)]: 10n * E18,
    [`base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913:${encodeBalanceOfCallData(CUSTODY)}`]: 6_000_000,
    [`${LP}:balanceOf(address)`]: 4n * E18,
    [`${LP}:get_virtual_price()`]: E18,
    [`${FEED}:decimals()`]: 8,
    [`${FEED}:latestRoundData()`]: encodeLatestRoundData({ answer: 90n * 10n ** 8n, updatedAt: nowSec - 40_000 }),
    [`${GATEWAY}:currentMode()`]: 1,
    [`${GATEWAY}:instantRedemption()`]: "0xa31deebb3680a3007120e74bcbdf4df36f042a40",
    "activePayoutToken()": SUSDE,
    "availableBalance(address)": 10n * E18,
    "getRemainingDailyLimit()": 25n * E18,
    "getRemainingUserLimit(address)": 12n * E18,
    "paused()": false,
    "feeBps()": 25,
    "maxRedemption()": 1_000_000n * E18,
    ...overrides,
  });
  const quote = (price: number) => ({ price, timestamp: nowSec, confidence: 0.99 });
  const prices = { coins: {
    [`ethereum:${SUSDE}`]: quote(2),
    "ethereum:0x4c9edd5852cd905f086c759e8383e09bff1e68b3": quote(1),
    "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": quote(1),
    // Older than the off-chain feed, so it dates the whole book.
    "ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7": { ...quote(1), timestamp: nowSec - 50_000 },
  } };
  const fixture = adapterFixture("re-metrics", "reusd-re-protocol", nowSec);
  const runReusd = (overrides?: Record<string, AdapterRpcValue>, options?: Parameters<typeof fixture>[1], susde: object = quote(2)) => fixture({
    rpc: rpc(overrides), block: { timestamp: nowSec - 60 },
    json: { [`https://coins.llama.fi/prices/current/${Object.keys(prices.coins).sort().join(",")}`]: { coins: { ...prices.coins, [`ethereum:${SUSDE}`]: susde } } },
  }, options);

  it("adds every documented wallet, redemption balances included, to the attested off-chain capital", async () => {
    const { result } = await runReusd();
    expect(result.slices).toEqual([
      expectedSlice("re-metrics:token:susde", "sUSDe (delta-neutral ETH basis)", 50, "high"),
      expectedSlice("re-metrics:offchain-capital", "Off-chain insurance / reinsurance capital", 45, "medium"),
      expectedSlice("re-metrics:token:usdc", "USDC reserves", 3, "low"),
      expectedSlice("re-metrics:token:reusd/susde", "reUSD / sUSDe LP position", 2, "high"),
    ]);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 200, offchainCapitalUsd: 90, sourceTimestamp: nowSec - 50_000, freshnessMode: "verified",
      redemption: { capacityUsd: 20, routeStatus: "open", feeBps: 25, holderEligibility: "verified-customer", outputAssetKeys: ["susde-ethena"] },
    });
    expectWarnings(result, ["re-metrics-token-attribution-withheld"]);
  });

  it.each([undefined, nowSec + 601])("claims no verified date for the book when the sUSDe quote is dated %s", async (timestamp) => {
    const { metadata } = (await runReusd({}, {}, { ...quote(2), timestamp })).result;
    expect(metadata).toMatchObject({ totalReserveUsd: 200, freshnessMode: "unverified", details: { observedBlocks: expect.any(Array) } });
    expect(metadata).not.toHaveProperty("sourceTimestamp");
  });

  it.each([
    ["the remaining daily allowance", { "getRemainingDailyLimit()": 3n * E18 }, 6, "open"],
    ["the daily allowance of one wallet", { "getRemainingUserLimit(address)": 2n * E18 }, 4, "open"],
    ["the limit of one transaction", { "maxRedemption()": 5n * E18 }, 5, "open"],
    ["a paused redemption module", { "ethereum:0xa31deebb3680a3007120e74bcbdf4df36f042a40:paused()": true }, 0, "paused"],
    ["an open redemption window", { [`${GATEWAY}:currentMode()`]: 2 }, 0, "paused"],
  ])("bounds instant capacity by %s", async (_label, overrides, capacityUsd, routeStatus) => {
    const { result } = await runReusd(overrides);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd, routeStatus });
  });

  it.each([
    ["an unreadable vault balance", { "availableBalance(address)": null }],
    ["an unreadable transaction limit", { "maxRedemption()": null }],
    ["an unreadable pause flag", { "paused()": null }],
    ["a replaced redemption module", { [`${GATEWAY}:instantRedemption()`]: VAULT }],
    ["a different payout token", { "activePayoutToken()": CUSTODY }],
  ])("withholds route capacity but keeps the book for %s", async (_label, overrides) => {
    const { result } = await runReusd(overrides);
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.totalReserveUsd).toBe(200);
    expectAdapterWarning(result, "re-metrics-redemption-incomplete", "info");
  });

  it.each([
    ["a failed wallet read", { [susdeOf(VAULT)]: null }],
    ["a failed off-chain feed", { [`${FEED}:latestRoundData()`]: null }],
    ["an off-chain feed older than three days", {
      [`${FEED}:latestRoundData()`]: encodeLatestRoundData({ answer: 90n * 10n ** 8n, updatedAt: nowSec - 260_000 }),
    }],
    ["a stale Base head", { "base:eth_getBlockByNumber:latest": { timestamp: nowSec - 601 } }],
    ["a Base head from the future", { "base:eth_getBlockByNumber:latest": { timestamp: nowSec + 601 } }],
  ])("publishes no book after %s", async (_label, overrides) => {
    await expect(runReusd(overrides, { validate: false })).rejects.toThrow();
  });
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
    const attribute = "data-usdc-months";
    const withDecoy = canvas.replace(attribute, `old-${attribute}="999" ${attribute}`);
    expect(adaptCircleTransparency(withDecoy, coinType).slices).toEqual(adaptCircleTransparency(canvas, coinType).slices);
    expect(() => adaptCircleTransparency(canvas.replace(attribute, `${attribute}="bad" ${attribute}`), coinType)).toThrow("layout-changed");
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
    expectAdapterWarning(result, "circle-disclosure-timestamp-ambiguous");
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
      expectAdapterWarning(ambiguous, "circle-disclosure-timestamp-ambiguous");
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
      expectedSlice(
        "circle:usdc:overnight-reverse-treasury-repo", "Overnight Reverse Treasury Repo",
        expect.closeTo(51.96481770463897, 8), "very-low",
      ),
      expectedSlice(
        "circle:usdc:treasuries-under-3m", "<3-Month U.S. Treasuries",
        expect.closeTo(32.99758831039864, 8), "very-low",
      ),
      expectedSlice(
        "circle:usdc:bank-deposits", "Cash at Regulated Financial Institutions",
        expect.closeTo(15.037593984962408, 8), "very-low",
      ),
    ]);
  });

  it("normalizes current absolute-value EURC disclosures into percentages", () => {
    const result = adaptCircleTransparency(CIRCLE_HTML, "eurc");
    expect(result.metadata?.diag).not.toHaveProperty("rawSumDeviation");
    expect(result.slices).toEqual([
      expectedSlice("circle:eurc:bank-deposits", "Cash at Regulated Financial Institutions", 100, "very-low"),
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
    expectAdapterWarning(result, "circle-disclosure-timestamp-ambiguous");
    expect(result.slices).toEqual([
      expectedSlice("circle:eurc:bank-deposits", "Cash at Regulated Financial Institutions", 100, "very-low"),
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
      expectedSlice("circle:usdc:overnight-reverse-treasury-repo", "Overnight Reverse Treasury Repo", 70, "very-low"),
      expectedSlice("circle:usdc:treasuries-under-3m", "<3-Month U.S. Treasuries", 20, "very-low"),
      expectedSlice("circle:usdc:bank-deposits", "Cash at Regulated Financial Institutions", 10, "very-low"),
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
      expectedSlice(
        "circle:usdc:overnight-reverse-treasury-repo", "Overnight Reverse Treasury Repo",
        expect.closeTo(37.68 / 75.5 * 100, 0), "very-low",
      ),
      expectedSlice(
        "circle:usdc:treasuries-under-3m", "<3-Month U.S. Treasuries",
        expect.closeTo(26.84 / 75.5 * 100, 0), "very-low",
      ),
      expectedSlice(
        "circle:usdc:bank-deposits", "Cash at Regulated Financial Institutions",
        expect.closeTo((9.48 + 1.5) / 75.5 * 100, 0), "very-low",
      ),
    ]);
    expect(usdc.metadata?.bankDepositBreakdown).toEqual({
      sourceKey: "circle:usdc:bank-deposits", unit: "USD-billion", sifi: 9.48, other: 1.5,
    });
    const eurc = adaptCircleTransparency(html, "eurc");
    expect(eurc.slices).toEqual([
      expectedSlice("circle:eurc:bank-deposits", "Cash at Regulated Financial Institutions", 100, "very-low"),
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
      expectedSlice("quantoz-transparency:government-bonds", "Government bonds (Netherlands and Germany)", 70, "very-low"),
      expectedSlice("quantoz-transparency:cash", "Cash deposits at Tier 1 European banks", 30, "very-low"),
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

    expect(result.slices.map((slice) => slice.name)).toContain("US Treasuries");
    expectWarnings(result, ["reserve-undercollateralized"]);
  });

  it("treats the live whole-number 33% / 66% allocation as rounding, not drift", () => {
    const result = adaptQuantozTransparency(LIVE_QUANTOZ_HTML, "EURQ");

    expect(result.slices).toEqual([
      expectedSlice("quantoz-transparency:government-bonds", "Government bonds (Netherlands and Germany)", 66, "very-low"),
      expectedSlice("quantoz-transparency:cash", "Cash deposits at Tier 1 European banks", 33, "very-low"),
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

  it("throws when circulation is negative or the update timestamp is missing", () => {
    expect(() => adaptQuantozTransparency(QUANTOZ_HTML.replace(/(Tokens in circulation<\/dt><dd>)[^<]*/, "$1-1"), "EURQ")).toThrow();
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
      network: { html: { [url]: readGzipTextFixture(new URL("./fixtures/quantoz-aug30-disclosure.html.gz", import.meta.url)) } },
      nowSec: Date.parse("2026-10-07T20:47:43Z") / 1000,
    });
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-08-30T00:00:00Z") / 1000);
    expectWarningEffect(result, "published-percentages-rounded", "info");
    expectWarningEffect(report, "stale-source-data", "degraded");
    // The unrepaired 99% disclosed sum sits inside the declared rounding envelope, so the shared gate stays quiet.
    expect(report.warnings.some((warning) => warning.code === "pct-sum-deviation")).toBe(false);
  });

  const runEurq = adapterFixture("quantoz-transparency", "eurq-quantoz");
  const quantozPage = (html: string) => ({ html: { [url]: html } });

  it("fetches the reviewed token through the shared network harness", async () => {
    const { result, network } = await runEurq(quantozPage(QUANTOZ_HTML), { nowSec });
    expect(result.metadata).toMatchObject({ token: "EURQ", totalSupply: 3_881_707 });
    expect(network.requests).toEqual([{ url, method: "GET" }]);
  });

  it("rejects a renamed snapshot heading instead of publishing stale data", async () => {
    await expect(runEurq(quantozPage(QUANTOZ_HTML.replace("Published snapshot", "Page generated")), { nowSec, validate: false })).rejects.toThrow("layout-changed");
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
    const { result, report } = await runEurq(quantozPage(LIVE_QUANTOZ_HTML.replace("<dd>33%</dd>", "<dd>32%</dd>")), { nowSec: LIVE_NOW_SEC });

    // 98% is two points off, twice the one-point envelope two rounded categories can explain.
    expect(result.metadata?.diag).toMatchObject({ rawSumDeviation: 2, roundingEnvelopePct: 1 });
    expectWarningEffect(report, "pct-sum-deviation", "degraded");
  });

  it("fails closed when the published allocation cannot be reconciled with 100%", async () => {
    await expect(runEurq(quantozPage(LIVE_QUANTOZ_HTML.replace("<dd>33%</dd>", "<dd>30%</dd>")), { nowSec: LIVE_NOW_SEC, validate: false })).rejects.toThrow(/sum to 96/);
  });
});

const SGFORGE_SAMPLE_HTML = readGzipTextFixture(new URL("./fixtures/sgforge-coinvertible-eur.html.gz", import.meta.url));
const MAY_7_2026_NOON_UTC = Date.UTC(2026, 4, 7, 12) / 1000;
const CURRENT_LAST_UPDATE_RE = /Last update \d{1,2}\/\d{2}\/\d{2,4}/g;

describe("adaptSgForgeCoinvertible", () => {
  it("maps the EUR CoinVertible block into a single cash reserve slice", () => {
    const result = adaptSgForgeCoinvertible(SGFORGE_SAMPLE_HTML, "eur");
    expect(result.slices).toEqual([
      expectedSlice("sgforge-coinvertible:cash-deposits", "Euro cash deposits at Societe Generale", 100, "very-low"),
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
      expectedSlice("sgforge-coinvertible:cash-deposits", "U.S. dollar cash deposits at BNY and Societe Generale", 100, "very-low"),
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

  it.each([
    ["keeps European slash dates when they are not future-dated", "7/05/26", MAY_7_2026_NOON_UTC, Date.UTC(2026, 4, 7) / 1000],
    ["accepts current SG Forge markup with a line break and four-digit slash date", "2/06/2026", Date.UTC(2026, 5, 2, 12) / 1000, Date.UTC(2026, 5, 2) / 1000],
    ["falls back to U.S. slash dates when the European interpretation would be future-dated", "5/07/26", MAY_7_2026_NOON_UTC, Date.UTC(2026, 4, 7) / 1000],
  ] as const)("%s", (_title, lastUpdate, nowSec, sourceTimestamp) => {
    const html = SGFORGE_SAMPLE_HTML.replace(CURRENT_LAST_UPDATE_RE, `Last update ${lastUpdate}`);
    const result = adaptSgForgeCoinvertible(html, "eur", { nowSec });

    expect(result.metadata).toMatchObject({ lastUpdate, sourceTimestamp });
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
