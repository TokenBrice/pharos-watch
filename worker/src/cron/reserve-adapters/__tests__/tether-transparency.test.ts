import { readGzipJsonFixture, readGzipTextFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { URL } from "node:url";
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  parseLiveReserveAdapterParams,
  LiveReservesConfigSchema,
  computeLiveReserveConfigFingerprint,
  getLiveReserveAdapterDefinition,
} from "@shared/lib/live-reserve-adapters";
import usdt from "@shared/data/stablecoins/coins/usdt-tether.json";
import mxnt from "@shared/data/stablecoins/coins/mxnt-tether.json";
import {
  adaptTetherTransparency,
  type TetherTransparencyParams,
  type TetherTransparencyResponse,
} from "../tether-transparency";
import { expectValidAdapterOutput, runAdapter, expectWarnings, installAdapterNetwork } from "./reserve-adapter.test-support";
import { ReserveSliceSchema } from "@shared/types/reserves";
import { buildReviewedReserveClassifications } from "../../../lib/safety-score-v9/extension-reserves";
import {
  adaptBridgeTransparency,
  type BridgeTransparencyPayload,
} from "../bridge-transparency";
import usx from "@shared/data/stablecoins/coins/usx-solstice.json";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";
import { adaptSolsticeAttestation } from "../solstice-attestation";
import { getReserveAdapter } from "../index";
import { validateAdapterOutput } from "../validate";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import { adaptFrntLedgerlens, fetchFrntLedgerlensReserves, FRNT_LEDGERLENS_URL } from "../frnt-ledgerlens";
import reserveSidecar from "@shared/data/stablecoins/domains/reserves/frnt-wyoming.json";

// Captured 2026-07-09 from GET https://app.tether.to/transparency.json
const TETHER_TRANSPARENCY_FIXTURE = readGzipJsonFixture<TetherTransparencyResponse>(new URL("./fixtures/tether-transparency.json.gz", import.meta.url));
const TETHER_ENDPOINT = "https://app.tether.to/transparency.json";
// One hour after the fixture's own publication instant, so freshness policy is
// exercised against the capture rather than against wall-clock drift.
const FIXTURE_NOW_SEC = 1_783_555_140 + 3_600;

const USDT_PARAMS = parseLiveReserveAdapterParams(
  "tether-transparency", usdt.liveReservesConfig.params,
) as Extract<TetherTransparencyParams, { currencyIso: "usdt" }>;
// BDO report page 4, 2026-09-30, in report row order.
const REPORT_DOLLARS = [
  122839738995, 9518706336, 7177537907, 21981521, 20427407,
  63881392, 19084651736, 8367170264, 4177803686, 6004074506, 14175117624,
];
const REPORT_TOTAL_ASSETS = 191451091374;

const XAUT_PARAMS: TetherTransparencyParams = {
  currencyIso: "xaut",
  slices: [{ name: "Physical gold bars (LBMA Good Delivery, Swiss vaults)", pct: 100, risk: "very-low" }],
};

function withChains(blockChains: unknown): TetherTransparencyResponse {
  return {
    data_formatted: TETHER_TRANSPARENCY_FIXTURE.data_formatted!.map((entry) => ({ ...entry, blockChains })),
  };
}

describe("adaptTetherTransparency", () => {
  it("omits MXNT token-count totals as reserve coverage for the detail-only binding", () => {
    const params = parseLiveReserveAdapterParams("tether-transparency-mxnt", mxnt.liveReservesConfig.params);
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, params);
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata).not.toHaveProperty("totalAssetsUsd");
    expect(result.metadata).not.toHaveProperty("totalLiabilitiesUsd");
    expect(result.metadata).not.toHaveProperty("shareholderEquityUsd");
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: FIXTURE_NOW_SEC - 3_600,
      details: { compositionSource: "reviewed-config", compositionAsOf: "2026-09-30" },
    });
  });

  it("conserves all eleven signed-report integer rows without percentage rounding", () => {
    const packet = USDT_PARAMS.reviewedComposition;
    expect(packet.rows.map((row) => row.dollars)).toEqual(REPORT_DOLLARS);
    expect(packet.rows.reduce((sum, row) => sum + row.dollars, 0)).toBe(REPORT_TOTAL_ASSETS);
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, USDT_PARAMS);
    expect(result.slices).toHaveLength(11);
    for (const slice of result.slices) {
      const row = packet.rows.find((row) => row.sourceKey === slice.sourceKey)!;
      expect(slice.pct).toBe(row.dollars * 100 / REPORT_TOTAL_ASSETS);
      expect(slice).not.toHaveProperty("dollars");
    }
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBe(100);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct / 100, 0)).toBe(1);
    expect(result.metadata?.diag?.rawSumDeviation).toBe(0);
    const reordered = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, {
      ...USDT_PARAMS, reviewedComposition: { ...packet, rows: [...packet.rows].reverse() },
    });
    expect(reordered.slices).toEqual(result.slices);
  });

  it.each([0, 0.5, 1.5])("reports source drift %s while preserving unrounded gold percentages", (drift) => {
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, {
      ...XAUT_PARAMS, slices: [{ ...XAUT_PARAMS.slices[0], pct: 100 - drift }],
    });
    expect(result.metadata?.diag?.rawSumDeviation).toBe(drift);
    expect(result.slices[0].pct).toBe(100 - drift);
  });

  it("keeps the signed composition denominator and clock separate from live totals", () => {
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, USDT_PARAMS);
    expect(result.metadata?.details).toMatchObject({
      compositionSource: "reviewed-report-dollars",
      compositionAsOf: "2026-09-30",
      compositionSourceUrl: USDT_PARAMS.reviewedComposition.sourceUrl,
      compositionTotalAssetsUsd: REPORT_TOTAL_ASSETS,
      compositionRows: USDT_PARAMS.reviewedComposition.rows.map(({ sourceKey, dollars }) => ({ sourceKey, dollars })),
    });
    expect(result.metadata?.sourceTimestamp).toBe(1783555140);
    expect(result.metadata).not.toHaveProperty("totalAssetsUsd");
    expect(result.metadata).not.toHaveProperty("totalLiabilitiesUsd");
    expect(result.metadata).not.toHaveProperty("shareholderEquityUsd");
    const changedTotals = {
      data_formatted: TETHER_TRANSPARENCY_FIXTURE.data_formatted!.map((entry) => ({
        ...entry, total_assets: 200_000_000_000, id: 1783558740,
      })),
    };
    const changed = adaptTetherTransparency(changedTotals, USDT_PARAMS);
    expect(changed.slices).toEqual(result.slices);
    expect(changed.metadata?.sourceTimestamp).toBe(1783558740);
    expect(changed.metadata?.details?.compositionAsOf).toBe("2026-09-30");
    const xaut = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, XAUT_PARAMS);
    expect(xaut.metadata?.details?.compositionAsOf).toBeUndefined();
    expect(xaut.metadata?.sourceTimestamp).toBeDefined();
  });

  it.each([
    ["missing category", (rows: typeof USDT_PARAMS.reviewedComposition.rows) => rows.slice(1)],
    ["duplicate identity", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map((row, index) => index === 1 ? { ...row, sourceKey: rows[0].sourceKey } : row)],
    ["missing dollars", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map(({ dollars, ...row }, index) => index === 0 ? row : { ...row, dollars })],
    ["genuine partial book", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map((row, index) => index === 0 ? { ...row, dollars: row.dollars - 1_000_000 } : row)],
    ["one-dollar mismatch", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map((row, index) => index === 0 ? { ...row, dollars: row.dollars - 1 } : row)],
    ["balanced redistribution", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map((row, index) => ({ ...row, dollars: row.dollars + (index === 0 ? 1 : index === 1 ? -1 : 0) }))],
    ["all Treasury", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map((row) => ({ ...row, dollars: row.sourceKey === "tether:usdt:treasury-bills" ? REPORT_TOTAL_ASSETS : 0 }))],
    ["fractional dollars", (rows: typeof USDT_PARAMS.reviewedComposition.rows) =>
      rows.map((row, index) => index === 0 ? { ...row, dollars: row.dollars - 0.5 } : row)],
  ])("rejects %s instead of normalizing a partial book", (_label, changeRows) => {
    const params = {
      ...USDT_PARAMS,
      reviewedComposition: { ...USDT_PARAMS.reviewedComposition, rows: changeRows(USDT_PARAMS.reviewedComposition.rows) },
    };
    expect(() => parseLiveReserveAdapterParams("tether-transparency", params)).toThrow();
    expect(() => adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, params)).toThrow();
  });

  it.each([
    { totalAssetsUsd: 187751426410 },
    { totalAssetsUsd: 189761994736.8062 },
    { totalAssetsUsd: 191451091375 },
    { asOf: "2026-07-01" },
    { asOf: "2026-02-30" },
    { sourceUrl: "https://tether.to/en/transparency" },
  ])("rejects signed-report denominator, source or date mismatch %j", (change) => {
    const params = { ...USDT_PARAMS, reviewedComposition: { ...USDT_PARAMS.reviewedComposition, ...change } };
    expect(() => adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, params)).toThrow();
  });

  it("does not admit the old rounded USDT packet or reinterpret it as full dollars", () => {
    expect(() => adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, {
      currencyIso: "usdt", compositionAsOf: "2026-06-30",
      slices: [{ name: "Partial Treasury book", pct: 99, risk: "very-low" }],
    })).toThrow();
  });

  it.each([149, 151])("degrades USDT's reviewed mix %i days past its as-of date while keeping chain telemetry (A2)", (days) => {
    const now = Math.floor(Date.parse("2026-09-30T00:00:00Z") / 1000) + days * 86_400;
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, USDT_PARAMS, now);
    const expired = (result.warnings ?? []).filter((warning) => warning.code === "stale-source-data");
    expect(expired).toEqual(days > 150 ? [expect.objectContaining({ effect: "degraded", message: expect.stringContaining("2026-09-30") })] : []);
    // Slices and chain details stay stored: empty slices fail validation and decoding.
    expect(result.slices).toHaveLength(11);
    expect(result.metadata?.details).toHaveProperty("chains");
    expect(validateAdapterOutput(result, { adapter: getReserveAdapter("tether-transparency")!, now }).valid).toBe(true);
    // XAUT's undated reviewed-config mix is not gated.
    expect(adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, XAUT_PARAMS, now).warnings ?? [])
      .not.toContainEqual(expect.objectContaining({ code: "stale-source-data" }));
  });

  it.each(["2026-02-30", "2026-6-30"])("rejects unsupported legacy composition date %s", (compositionAsOf) => {
    expect(() => parseLiveReserveAdapterParams("tether-transparency", {
      ...XAUT_PARAMS, compositionAsOf,
    })).toThrow();
  });

  it("withholds the non-report-dated live balance sheet instead of publishing it as USDT coverage", () => {
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, USDT_PARAMS);

    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1783555140,
      ratioUnavailableReason: "not-comparable",
    });
    expect(result.metadata).not.toHaveProperty("totalAssetsUsd");
    expect(result.metadata).not.toHaveProperty("totalLiabilitiesUsd");
    expect(result.metadata).not.toHaveProperty("shareholderEquityUsd");
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata?.details).toMatchObject({
      compositionSource: "reviewed-report-dollars",
      compositionAsOf: "2026-09-30",
      compositionTotalAssetsUsd: REPORT_TOTAL_ASSETS,
    });
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "tether-live-balance-not-reported-balance-sheet",
        severity: "info",
        effect: "info",
      }),
    ]));
  });

  it("emits an info warning for the nonzero quarantined balance on Solana", () => {
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, USDT_PARAMS);

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "quarantined-balance",
        severity: "info",
        effect: "info",
        message: expect.stringContaining("Solana"),
      }),
    ]));
    const details = result.metadata?.details as { chains: Array<{ name: string; quarantined: number }> };
    const solana = details.chains.find((chain) => chain.name === "Solana");
    expect(solana?.quarantined).toBeCloseTo(3698541.306464, 3);
  });

  it("withholds the xaut ratio when total_assets equals total_liabilities", () => {
    const result = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, XAUT_PARAMS);

    expect(result.slices).toEqual([
      { name: "Physical gold bars (LBMA Good Delivery, Swiss vaults)", pct: 100, risk: "very-low" },
    ]);
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata?.ratioUnavailableReason).toBe("not-comparable");
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "tether-self-referential-ratio", effect: "info" }),
    ]);
    expect(result.metadata).not.toHaveProperty("totalAssetsUsd");
    expect(result.metadata).not.toHaveProperty("totalLiabilitiesUsd");
    expect(result.metadata).not.toHaveProperty("shareholderEquityUsd");
  });

  describe.each([USDT_PARAMS, XAUT_PARAMS])("$currencyIso chain availability", (params) => {
    it.each([
      [undefined, "missing"],
      ["broken", "malformed"],
      [-1, "negative"],
    ])("preserves unavailable components for %s", (value, reason) => {
      for (const field of ["totalAuthorized", "notIssued", "quarantined"] as const) {
        const row = { name: "Ethereum", totalAuthorized: 100, notIssued: 10, quarantined: 0, [field]: value };
        const result = adaptTetherTransparency(withChains([row]), params);
        expect(result.metadata?.details).toMatchObject({
          chains: [{
            [field]: null,
            [`${field}Reason`]: reason,
            issued: field === "quarantined" ? 90 : null,
            issuedReason: field === "totalAuthorized"
              ? "authorization-unavailable"
              : field === "notIssued" ? "not-issued-unavailable" : null,
          }],
        });
        const clean = adaptTetherTransparency(TETHER_TRANSPARENCY_FIXTURE, params);
        expect(result.slices).toEqual(clean.slices);
        expect(result.metadata?.collateralizationRatio).toBe(clean.metadata?.collateralizationRatio);
        expect(result.metadata?.sourceTimestamp).toBe(clean.metadata?.sourceTimestamp);
        expect(result.metadata?.totalAssetsUsd).toBe(clean.metadata?.totalAssetsUsd);
        expect(result.metadata?.totalLiabilitiesUsd).toBe(clean.metadata?.totalLiabilitiesUsd);
      }
    });

    it("retains explicit zero and rejects impossible net issuance without clamping", () => {
      const result = adaptTetherTransparency(withChains([
        { name: "Zero", totalAuthorized: 0, notIssued: 0, quarantined: 0 },
        { name: "Impossible", totalAuthorized: 100, notIssued: 150, quarantined: 0 },
      ]), params);
      expect(result.metadata?.details).toMatchObject({
        chains: [
          { totalAuthorized: 0, notIssued: 0, issued: 0, issuedReason: null, quarantined: 0, quarantinedReason: null },
          { totalAuthorized: 100, notIssued: 150, issued: null, issuedReason: "not-issued-exceeds-authorized" },
        ],
        chainsReason: null,
      });
    });

    it.each([
      [undefined, "missing"],
      [{}, "malformed"],
    ])("does not publish a known empty census for %s", (value, reason) => {
      const result = adaptTetherTransparency(withChains(value), params);
      expect(result.metadata?.details).toMatchObject({ chains: null, chainsReason: reason });
    });

    it("distinguishes an observed empty census and retains unreadable rows", () => {
      expect(adaptTetherTransparency(withChains([]), params).metadata?.details).toMatchObject({
        chains: [], chainsReason: null,
      });
      expect(adaptTetherTransparency(withChains([null]), params).metadata?.details).toMatchObject({
        chains: [{ name: null, nameReason: "missing", issued: null, quarantined: null }],
      });
    });

    it("reports observed quarantine even when another chain's quarantine is unavailable", () => {
      const result = adaptTetherTransparency(withChains([
        { name: "Unknown", totalAuthorized: 100, notIssued: 10 },
        { name: "Observed", totalAuthorized: 100, notIssued: 10, quarantined: 5 },
      ]), params);
      expect(result.metadata?.details).toMatchObject({
        chains: [{ quarantined: null, quarantinedReason: "missing" }, { quarantined: 5, quarantinedReason: null }],
      });
      expect(result.warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "quarantined-balance", effect: "info" }),
      ]));
    });
  });

  it("throws when the requested currencyIso has no matching data_formatted entry", () => {
    const usdtOnly: TetherTransparencyResponse = {
      data_formatted: TETHER_TRANSPARENCY_FIXTURE.data_formatted!.filter((entry) => entry.iso === "usdt"),
    };

    expect(() => adaptTetherTransparency(usdtOnly, XAUT_PARAMS)).toThrow(
      /no data_formatted entry for currencyIso "xaut"/,
    );
  });

  it("throws when data_formatted is missing", () => {
    expect(() => adaptTetherTransparency({}, USDT_PARAMS)).toThrow("missing data_formatted entries");
  });

  it("throws when total_assets/total_liabilities are malformed", () => {
    const malformed: TetherTransparencyResponse = {
      data_formatted: TETHER_TRANSPARENCY_FIXTURE.data_formatted!.map((entry) =>
        entry.iso === "usdt" ? { ...entry, total_assets: "not-a-number" } : entry,
      ),
    };

    expect(() => adaptTetherTransparency(malformed, USDT_PARAMS)).toThrow(
      /invalid total_assets\/total_liabilities/,
    );
  });

  it("throws when the id timestamp is unreadable", () => {
    const noId: TetherTransparencyResponse = {
      data_formatted: TETHER_TRANSPARENCY_FIXTURE.data_formatted!.map((entry) =>
        entry.iso === "usdt" ? { ...entry, id: undefined } : entry,
      ),
    };

    expect(() => adaptTetherTransparency(noId, USDT_PARAMS)).toThrow("unreadable id timestamp");
  });

  it("is degraded-but-valid under validateAdapterOutput when the id timestamp is stale", () => {
    const staleSeconds = Math.floor((Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000);
    const stale: TetherTransparencyResponse = {
      data_formatted: TETHER_TRANSPARENCY_FIXTURE.data_formatted!.map((entry) =>
        entry.iso === "usdt" ? { ...entry, id: staleSeconds } : entry,
      ),
    };

    const result = adaptTetherTransparency(stale, USDT_PARAMS);
    const report = expectValidAdapterOutput("tether-transparency", result);
    expect(report.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "stale-source-data", effect: "degraded" })]),
    );
  });
});

describe("fetchTetherTransparencyReserves", () => {
  it("selects the configured currency per coin on the shared endpoint", async () => {
    const { result } = await runAdapter("tether-transparency", "xaut-tether", {
      network: { json: { [TETHER_ENDPOINT]: TETHER_TRANSPARENCY_FIXTURE } },
      nowSec: FIXTURE_NOW_SEC,
    });

    expect(result.slices.every((slice) => /gold/i.test(slice.name))).toBe(true);
    expect(result.metadata).not.toHaveProperty("totalAssetsUsd");
  });

  it("fails the attempt when the endpoint errors instead of publishing a partial mix", async () => {
    await expect(
      runAdapter("tether-transparency", "usdt-tether", {
        network: { json: { [TETHER_ENDPOINT]: { status: 500, body: "upstream down" } } },
        nowSec: FIXTURE_NOW_SEC,
      }),
    ).rejects.toThrow(/500/);
  });
});

const USDSUI_ENDPOINT = "https://transparency.bridge.xyz/v0/stablecoins/usd_sui";
const PATHUSD_ENDPOINT = "https://transparency.bridge.xyz/v0/stablecoins/path_usd";
const OUSD_ENDPOINT = "https://transparency.bridge.xyz/v0/stablecoins/ousd";
const CASH_ENDPOINT = "https://transparency.bridge.xyz/v0/stablecoins/cash";
const CASH_NOW_SEC = Math.floor(Date.parse("2026-10-07T22:00:15Z") / 1000);
const NOW_SEC = Math.floor(Date.parse("2026-09-09T16:50:36Z") / 1000);

/** Live capture of https://transparency.bridge.xyz/v0/stablecoins/usd_sui on
 *  2026-09-09 (components reconcile to the cent against both totals). */
const USDSUI_PAYLOAD: BridgeTransparencyPayload = {
  last_updated: "2026-09-09T15:50:36Z",
  total_onchain_amount: "74111161.57",
  total_reserve_amount: "74111161.57",
  reserves: [
    { type: "cash", amount: "7580669.7" },
    { type: "treasury", amount: "66530491.87" },
  ],
  collateralization_ratio: "1.0",
};

/** Captured production pathUSD totals; synthetic component allocation retains
 *  its exact disclosed aggregate ($0.32 asset drift, $161.954963 liability drift). */
const PATHUSD_PAYLOAD: BridgeTransparencyPayload = {
  last_updated: "2026-10-07T20:10:31Z",
  total_onchain_amount: "70562222.545037",
  total_reserve_amount: "70562384.18",
  reserves: [
    { type: "cash", amount: "7056238.45" },
    { type: "treasury", amount: "63506146.05" },
  ],
  collateralization_ratio: "1.0",
};

/** Bridge OUSD capture on 2026-10-07: the disclosed components omit
 *  $2,000,114.99 of the published assets even though they match liabilities. */
const OUSD_PAYLOAD: BridgeTransparencyPayload = {
  last_updated: "2026-10-07T20:40:34Z",
  total_onchain_amount: "729642146.82",
  total_reserve_amount: "731642261.81",
  reserves: [
    { type: "cash", amount: "88087150.59" },
    { type: "treasury", amount: "641554996.23" },
  ],
  collateralization_ratio: "1.0027",
};

/** Bridge CASH API capture on 2026-10-07T21:06:44Z. */
const CASH_PAYLOAD: BridgeTransparencyPayload = {
  last_updated: "2026-10-07T21:00:15Z",
  total_onchain_amount: "127929774.363047",
  total_reserve_amount: "127930977.54",
  reserves: [
    { type: "cash", amount: "8974120.28" },
    { type: "treasury", amount: "118956857.26" },
  ],
  collateralization_ratio: "1.0",
};


describe("adaptBridgeTransparency", () => {
  it("maps cash and treasury components into slices and publishes the issuer liability ratio", () => {
    const result = adaptBridgeTransparency(USDSUI_PAYLOAD, "usd_sui");

    expect(result.slices).toEqual([
      { sourceKey: "bridge-transparency:treasury", name: "Treasury", pct: expect.closeTo(89.77121726416358, 8), risk: "very-low", assetClass: "treasury-bill", issuerOrObligor: "United States Treasury" },
      { sourceKey: "bridge-transparency:cash", name: "Cash", pct: expect.closeTo(10.228782735836427, 8), risk: "very-low", assetClass: "cash", issuerOrObligor: "Bridge-approved bank counterparties" },
    ]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Math.floor(Date.parse("2026-09-09T15:50:36Z") / 1000),
      freshnessMode: "verified",
      totalReserveUsd: 74_111_161.57,
      supplyUsd: 74_111_161.57,
      collateralizationRatio: 1,
      details: {
        lastUpdated: "2026-09-09T15:50:36Z",
        slug: "usd_sui",
        reportedCollateralizationRatio: 1,
      },
    });
    expect(result.metadata?.details?.componentSumUsd).toBeCloseTo(74_111_161.57, 6);
    expect(result.metadata?.details?.driftVsReservesUsd).toBeCloseTo(0, 6);
    expect(result.metadata?.details?.driftVsLiabilitiesUsd).toBeCloseTo(0, 6);
  });

  it("accepts pathUSD's $0.32 component rounding drift without degrading", () => {
    const result = adaptBridgeTransparency(PATHUSD_PAYLOAD, "path_usd");

    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(70_562_384.18, 4);
    expect(result.metadata?.supplyUsd).toBeCloseTo(70_562_222.545037, 4);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(70_562_384.18 / 70_562_222.545037, 9);
    expect(result.metadata?.details).toMatchObject({
      driftVsReservesUsd: expect.closeTo(0.32, 3),
      driftVsLiabilitiesUsd: expect.closeTo(161.954963, 3),
    });
  });

  it("accepts materially overcollateralized assets when every asset is disclosed", () => {
    const result = adaptBridgeTransparency({
      ...USDSUI_PAYLOAD,
      total_onchain_amount: "37055580.785",
    }, "usd_sui");

    expectWarnings(result, []);
    expect(result.metadata?.collateralizationRatio).toBe(2);
  });

  it.each([
    { drift: 1, codes: [] },
    { drift: -1, codes: [] },
    { drift: 1.01, codes: ["bridge-component-excess"] },
    { drift: -1.01, codes: ["bridge-unitemized-reserve-surplus"] },
  ])("preserves the exact $1 asset tolerance for drift $drift", ({ drift, codes }) => {
    const result = adaptBridgeTransparency({
      ...USDSUI_PAYLOAD,
      total_reserve_amount: 100,
      total_onchain_amount: 50,
      reserves: [{ type: "cash", amount: 100 + drift }],
    }, "usd_sui");

    // Components below published assets are an info surplus; components above
    // $100 assets exceed the 0.01% rounding bound and degrade.
    expectWarnings(result, codes);
    if (codes.length > 0) {
      expect(result.warnings?.[0]).toMatchObject({ effect: codes[0] === "bridge-component-excess" ? "degraded" : "info" });
    }
  });

  it("degrades an impossible itemized composition above published gross assets", () => {
    // Review repro: $200 itemized against $100 assets/$100 liabilities.
    const result = adaptBridgeTransparency({
      ...USDSUI_PAYLOAD,
      total_reserve_amount: 100,
      total_onchain_amount: 100,
      reserves: [{ type: "cash", amount: 10 }, { type: "treasury", amount: 190 }],
    }, "usd_sui");

    expectWarnings(result, ["bridge-component-excess"]);
    expect(result.warnings?.[0]).toMatchObject({ severity: "warning", effect: "degraded" });
    expect(result.metadata?.details?.driftVsReservesUsd).toBe(100);
  });

  it("reports pathUSD-scale component excess within the 0.01% rounding bound as info", () => {
    const result = adaptBridgeTransparency({
      ...USDSUI_PAYLOAD,
      total_reserve_amount: "42160000",
      total_onchain_amount: "42150000",
      reserves: [{ type: "cash", amount: "4216002.93" }, { type: "treasury", amount: "37944026.39" }],
    }, "usd_sui");

    expectWarnings(result, ["bridge-unitemized-reserve-surplus"]);
    expect(result.warnings?.[0]).toMatchObject({ effect: "info" });
    expect(result.metadata?.details?.driftVsReservesUsd).toBeCloseTo(29.32, 6);
  });

  it.each([
    { shortfall: 1, degraded: false },
    { shortfall: 1.01, degraded: true },
  ])("degrades only when itemized components fall short of liabilities by more than $1 ($shortfall)", ({ shortfall, degraded }) => {
    // Published reserves cover the liability, but the itemized book does not.
    const result = adaptBridgeTransparency({
      ...USDSUI_PAYLOAD,
      total_reserve_amount: 200,
      total_onchain_amount: 100,
      reserves: [{ type: "cash", amount: 100 - shortfall }],
    }, "usd_sui");

    expectWarnings(result, degraded ? ["bridge-itemized-backing-shortfall"] : ["bridge-unitemized-reserve-surplus"]);
    expect(result.warnings?.[0]).toMatchObject(degraded
      ? { severity: "warning", effect: "degraded" }
      : { severity: "info", effect: "info" });
    expect(result.metadata?.details?.driftVsLiabilitiesUsd).toBeCloseTo(-shortfall, 6);
  });

  it("degrades components above published assets and the reserve shortfall separately", () => {
    const drifted: BridgeTransparencyPayload = {
      ...USDSUI_PAYLOAD,
      total_reserve_amount: "73111161.57",
    };

    const result = adaptBridgeTransparency(drifted, "usd_sui");

    // Itemized components match the liability but exceed the published reserve
    // total by $1M, which also leaves the liability undercollateralized.
    expectWarnings(result, ["bridge-component-excess", "reserve-undercollateralized"]);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "bridge-component-excess", effect: "degraded" }),
      expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" }),
    ]));
    expect(result.slices).toHaveLength(2);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(73_111_161.57, 4);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(73_111_161.57 / 74_111_161.57, 9);
  });

  it("degrades-warns when reserves fall below the on-chain liability beyond rounding", () => {
    const undercollateralized: BridgeTransparencyPayload = {
      last_updated: "2026-09-09T15:50:36Z",
      total_onchain_amount: "74111161.57",
      total_reserve_amount: "72111161.57",
      reserves: [
        { type: "cash", amount: "7000000" },
        { type: "treasury", amount: "65111161.57" },
      ],
    };

    const result = adaptBridgeTransparency(undercollateralized, "usd_sui");

    // The itemized book shares the same shortfall against measured liabilities.
    expectWarnings(result, ["bridge-itemized-backing-shortfall", "reserve-undercollateralized"]);
    for (const warning of result.warnings ?? []) expect(warning).toMatchObject({ severity: "warning", effect: "degraded" });
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(72_111_161.57 / 74_111_161.57, 9);
  });

  it("degrades-warns and buckets an unmapped reserve component instead of failing closed", () => {
    const withUnknown: BridgeTransparencyPayload = {
      ...USDSUI_PAYLOAD,
      reserves: [...USDSUI_PAYLOAD.reserves!, { type: "repo", amount: "1000000" }],
    };

    const result = adaptBridgeTransparency(withUnknown, "usd_sui");

    // A material unmapped component is published as a high-risk slice; its
    // excess over the published total also degrades.
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unknown-component", severity: "warning", effect: "degraded" }),
      expect.objectContaining({ code: "bridge-component-excess", effect: "degraded" }),
    ]));
    expect(result.slices).toContainEqual(
      expect.objectContaining({ name: "repo (unmapped)", risk: "high" }),
    );
  });

  it("throws when last_updated is missing or unreadable", () => {
    expect(() => adaptBridgeTransparency({ ...USDSUI_PAYLOAD, last_updated: undefined }, "usd_sui"))
      .toThrow("unreadable last_updated");
    expect(() => adaptBridgeTransparency({ ...USDSUI_PAYLOAD, last_updated: "" }, "usd_sui"))
      .toThrow("unreadable last_updated");
  });

  it("throws when reserves is missing or empty", () => {
    expect(() => adaptBridgeTransparency({ ...USDSUI_PAYLOAD, reserves: undefined }, "usd_sui"))
      .toThrow("missing reserves");
    expect(() => adaptBridgeTransparency({ ...USDSUI_PAYLOAD, reserves: [] }, "usd_sui"))
      .toThrow("missing reserves");
  });

  it("throws on malformed or negative amounts instead of silently reading them as zero", () => {
    const garbage = { ...USDSUI_PAYLOAD, reserves: [{ type: "cash", amount: "not-a-number" }] };
    expect(() => adaptBridgeTransparency(garbage, "usd_sui"))
      .toThrow("reserves entry 0 amount is not a finite number");
    const negative = { ...USDSUI_PAYLOAD, reserves: [{ type: "cash", amount: -5 }] };
    expect(() => adaptBridgeTransparency(negative, "usd_sui"))
      .toThrow("reserves entry 0 has a negative amount");
    expect(() => adaptBridgeTransparency({ ...USDSUI_PAYLOAD, total_reserve_amount: "NaN" }, "usd_sui"))
      .toThrow("total_reserve_amount is not a finite number");
    expect(() => adaptBridgeTransparency({ ...USDSUI_PAYLOAD, total_onchain_amount: 0 }, "usd_sui"))
      .toThrow("invalid total_onchain_amount");
  });

  it.each(["0x10", "0b10", "0o10", "", " ", "1,00", "1e309"])(
    "rejects malformed decimal amount %j in every issuer amount field",
    (amount) => {
      expect(() => adaptBridgeTransparency({ ...CASH_PAYLOAD, total_reserve_amount: amount }, "cash")).toThrow();
      expect(() => adaptBridgeTransparency({ ...CASH_PAYLOAD, total_onchain_amount: amount }, "cash")).toThrow();
      expect(() => adaptBridgeTransparency({
        ...CASH_PAYLOAD,
        reserves: [{ type: "cash", amount }],
      }, "cash")).toThrow();
      expect(() => adaptBridgeTransparency({ ...CASH_PAYLOAD, collateralization_ratio: amount }, "cash")).toThrow();
    },
  );

  it("preserves genuine zero components and accepted scientific decimal amounts", () => {
    const result = adaptBridgeTransparency({
      ...CASH_PAYLOAD,
      total_reserve_amount: "1e3",
      total_onchain_amount: "+1000.",
      reserves: [{ type: "cash", amount: "-0" }, { type: "treasury", amount: "1e3" }],
    }, "cash");

    expectWarnings(result, []);
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]).toMatchObject({ sourceKey: "bridge-transparency:treasury", pct: 100, assetClass: "other" });
  });

});

describe("fetchBridgeTransparencyReserves", () => {
  it("fetches the configured stablecoin endpoint and adapts the payload", async () => {
    const { result, network } = await runAdapter("bridge-transparency", "usdsui-sui", {
      network: { json: { [USDSUI_ENDPOINT]: USDSUI_PAYLOAD } },
      nowSec: NOW_SEC,
    });

    expect(network.requests.map((request) => request.url)).toEqual([USDSUI_ENDPOINT]);
    expect(result.slices.find((slice) => slice.name === "Cash")).toMatchObject({ risk: "very-low" });
    expect(result.metadata?.details).toMatchObject({ slug: "usd_sui" });
    expectWarnings(result, []);
  });

  it("accepts pathUSD's rounded component totals through the registered binding", async () => {
    const { result } = await runAdapter("bridge-transparency", "pathusd-bridge", {
      network: { json: { [PATHUSD_ENDPOINT]: PATHUSD_PAYLOAD } },
      nowSec: CASH_NOW_SEC,
    });

    expect(result.metadata?.totalReserveUsd).toBeCloseTo(70_562_384.18, 4);
    expect(result.metadata?.details).toMatchObject({
      driftVsReservesUsd: expect.closeTo(0.32, 3),
      driftVsLiabilitiesUsd: expect.closeTo(161.954963, 3),
    });
    expectWarnings(result, []);
  });

  it("reconciles Open USD decimals without creating or erasing a sub-cent remainder", async () => {
    // Bridge OUSD capture. Binary addition leaves a spurious $2.384185791015625e-7 gap.
    const payload = {
      last_updated: "2026-12-12T03:50:33Z",
      total_onchain_amount: "1494067835.536219",
      total_reserve_amount: "1496067953.2",
      reserves: [{ type: "cash", amount: "177153989.87" }, { type: "treasury", amount: "1318913963.33" }],
      collateralization_ratio: "1.0013",
    };
    const { result } = await runAdapter("bridge-transparency", "ousd-open-standard", {
      network: { json: { [OUSD_ENDPOINT]: payload } },
      nowSec: Date.parse(payload.last_updated) / 1000,
    });
    expectWarnings(result, []);
    expect(result.slices.map((slice) => slice.sourceKey)).toEqual(["bridge-transparency:treasury", "bridge-transparency:cash"]);
    expect(result.metadata).toMatchObject({
      unknownExposurePct: 0,
      details: {
        componentSumUsd: 1_496_067_953.2, driftVsReservesUsd: 0, driftVsLiabilitiesUsd: 2_000_117.663781,
        unattributedBackingUsd: 0, unattributedBackingShare: 0,
      },
    });

    const options = { maxUnattributedResidualShare: 0.01 };
    const tiny = adaptBridgeTransparency({ ...payload, total_reserve_amount: "1496067953.20000001" }, "ousd", options);
    expect(tiny.metadata?.details?.unattributedBackingUsd).toBe(1e-8);
    expect(tiny.metadata?.unknownExposurePct).toBeGreaterThan(0);
    expect(tiny.slices[2]).toMatchObject({ unclassifiedResidual: true, residualReason: "insufficient-evidence" });
    const underflow = { ...payload, total_reserve_amount: `1496067953.2${"0".repeat(324)}1` };
    expect(() => adaptBridgeTransparency(underflow, "ousd", options)).toThrow("not representable");

    const atBand = (amount: string) => adaptBridgeTransparency({
      ...payload, total_reserve_amount: "1e9", total_onchain_amount: 990_000_000,
      reserves: [{ type: "cash", amount: "989999999.99" }, { type: "Cash", amount }],
    }, "ousd", options);
    expect(atBand(".01").metadata?.details?.unattributedBackingUsd).toBe(10_000_000);
    expect(() => atBand(".00999999")).toThrow("above the declared 1.0000% band");
  });

  it("publishes Open USD's non-itemized remainder as one unclassified residual slice", async () => {
    const { result, network } = await runAdapter("bridge-transparency", "ousd-open-standard", {
      network: { json: { [OUSD_ENDPOINT]: OUSD_PAYLOAD } },
      nowSec: CASH_NOW_SEC,
    });

    expect(network.requests.map((request) => request.url)).toEqual([OUSD_ENDPOINT]);
    expect(result.slices).toHaveLength(3);
    expect(result.slices).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "bridge-transparency:cash", name: "Cash", pct: expect.closeTo(12.039647678645897, 8), risk: "very-low", assetClass: "cash" }),
      expect.objectContaining({ sourceKey: "bridge-transparency:treasury", name: "Treasury", pct: expect.closeTo(87.6869789674076, 8), risk: "very-low", assetClass: "treasury-bill" }),
      expect.objectContaining({ sourceKey: "bridge-transparency:unclassified-residual", pct: expect.closeTo(0.273373353946496, 8), risk: "high", assetClass: "other", unclassifiedResidual: true, residualReason: "insufficient-evidence" }),
    ]));
    expect(result.slices.reduce((sum, s) => sum + s.pct, 0)).toBeCloseTo(100, 9);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 731_642_261.81,
      supplyUsd: 729_642_146.82,
      collateralizationRatio: expect.closeTo(731_642_261.81 / 729_642_146.82, 9),
      sourceTimestamp: Math.floor(Date.parse("2026-10-07T20:40:34Z") / 1000),
      unknownExposurePct: expect.closeTo(0.273373353946496, 8),
      details: {
        slug: "ousd",
        componentSumUsd: expect.closeTo(729_642_146.82, 4),
        driftVsReservesUsd: expect.closeTo(-2_000_114.99, 4),
        driftVsLiabilitiesUsd: expect.closeTo(0, 4),
        unattributedBackingUsd: expect.closeTo(2_000_114.99, 4),
      },
    });
    expectWarnings(result, ["bridge-unitemized-reserve-surplus"]);
    expect(result.warnings?.[0]).toMatchObject({ effect: "info" });
    expect(result.warnings?.[0]?.message).toContain("signed $2000114.99 residual");
    // Above the declared band the same remainder fails the attempt instead of clamping.
    expect(() => adaptBridgeTransparency({ ...OUSD_PAYLOAD, total_reserve_amount: "1459284293.64" }, "ousd", { maxUnattributedResidualShare: 0.01 }))
      .toThrow("above the declared 1.0000% band");
  });

  it("measures CASH's single combined Treasury/MMF bucket without inventing instrument weights", async () => {
    const { result, report, config } = await runAdapter("bridge-transparency", "cash-phantom", {
      network: { json: { [CASH_ENDPOINT]: CASH_PAYLOAD } },
      nowSec: CASH_NOW_SEC,
    });

    expectWarnings(result, []);
    expectWarnings(report, []);
    expect(LiveReservesConfigSchema.safeParse(config).success).toBe(true);
    for (const slice of result.slices) expect(ReserveSliceSchema.safeParse(slice).success).toBe(true);
    expect(result.slices).toHaveLength(2);
    expect(result.slices.find((slice) => slice.sourceKey === "bridge-transparency:treasury")).toMatchObject({
      pct: expect.closeTo(92.98518587713123, 8),
      assetClass: "other",
    });
    expect(result.slices.find((slice) => slice.sourceKey === "bridge-transparency:cash")).toMatchObject({
      pct: expect.closeTo(7.01481412286877, 8),
      assetClass: "bank-deposit",
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Math.floor(Date.parse(CASH_PAYLOAD.last_updated!) / 1000),
      freshnessMode: "verified",
      totalReserveUsd: 127_930_977.54,
      supplyUsd: 127_929_774.363047,
      collateralizationRatio: expect.closeTo(127_930_977.54 / 127_929_774.363047, 12),
      details: {
        componentSumUsd: expect.closeTo(127_930_977.54, 4),
        driftVsReservesUsd: expect.closeTo(0, 4),
        driftVsLiabilitiesUsd: expect.closeTo(1_203.176953, 4),
        reportedCollateralizationRatio: 1,
      },
    });
    // A display rename must not sever reviewed uncertainty from measured keys.
    const classifications = buildReviewedReserveClassifications(
      result.slices.map((slice) => ({ ...slice, name: `Measured ${slice.sourceKey}` })),
      {
        id: "fixture-combined-reserves",
        reserves: [
          {
            name: "Combined short-duration instruments", sourceKey: "bridge-transparency:treasury",
            pct: 93, risk: "very-low", assetClass: "other",
            riskFactors: ["custody", "counterparty", "liquidity", "concentration"], liquidityHorizon: "one-day",
          },
          {
            name: "Cash", sourceKey: "bridge-transparency:cash", pct: 7, risk: "very-low",
            assetClass: "bank-deposit", riskFactors: ["custody", "counterparty"], liquidityHorizon: "immediate",
          },
        ],
        reserveReview: {
          reviewedAt: "2026-10-06", reviewer: "Fixture reviewer", confidence: "verified",
          sources: [{ label: "Fixture categories", url: "https://example.com/reserves" }],
          rationale: "Synthetic keyed category review; no instrument weights disclosed.",
          compositionBasis: "Fixture source categories", compositionAsOf: "2026-10-06",
          scope: "classification-only", knownUnknownExposure: "Combined instrument allocation is undisclosed.",
          knownUnknownExposurePct: 93,
        },
      },
      CASH_NOW_SEC,
    );
    const treasury = classifications.find((classification) => classification.assetClass === "other");
    expect(treasury).toMatchObject({
      classificationKey: expect.stringMatching(/^registry-reviewed:/),
      riskFactors: expect.arrayContaining(["custody", "counterparty", "liquidity", "concentration"]),
      liquidityHorizon: "one-day",
      maturityDaysMax: null,
    });
    expect(classifications.find((classification) => classification.assetClass === "bank-deposit")).toMatchObject({
      riskFactors: expect.arrayContaining(["custody", "counterparty"]),
      liquidityHorizon: "immediate",
    });
  });

  it.each([
    { label: "liability shortfall", overrides: { total_onchain_amount: "127932977.54" }, warnings: ["bridge-itemized-backing-shortfall", "reserve-undercollateralized"] },
    { label: "unmapped future type", overrides: { reserves: [
      { type: "cash", amount: "8974120.28" },
      { type: "future-treasury", amount: "118956857.26" },
    ] }, warnings: ["unknown-component"] },
    { label: "prototype-named type", overrides: { reserves: [
      { type: "cash", amount: "8974120.28" },
      { type: "constructor", amount: "118956857.26" },
    ] }, warnings: ["unknown-component"] },
  ])("keeps CASH $label degraded", async ({ overrides, warnings }) => {
    const { result, report } = await runAdapter("bridge-transparency", "cash-phantom", {
      network: { json: { [CASH_ENDPOINT]: { ...CASH_PAYLOAD, ...overrides } } },
      nowSec: CASH_NOW_SEC,
    });

    expectWarnings(result, warnings);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ effect: "degraded" }),
    ]));
    expect(report.valid).toBe(true);
  });

  it("reports CASH's unitemized published-reserve surplus as info", async () => {
    const { result, report } = await runAdapter("bridge-transparency", "cash-phantom", {
      network: { json: { [CASH_ENDPOINT]: { ...CASH_PAYLOAD, total_reserve_amount: "128551084.54" } } },
      nowSec: CASH_NOW_SEC,
    });

    expectWarnings(result, ["bridge-unitemized-reserve-surplus"]);
    expect(result.warnings?.[0]).toMatchObject({ effect: "info" });
    expect(result.metadata?.details?.driftVsReservesUsd).toBeCloseTo(-620_107, 4);
    expect(report.valid).toBe(true);
  });

  it("rejects a CASH binding whose URL identifies a different product", async () => {
    await expect(runAdapter("bridge-transparency", "cash-phantom", {
      network: { json: { [CASH_ENDPOINT]: CASH_PAYLOAD } },
      params: { slug: "ousd" },
      nowSec: CASH_NOW_SEC,
    })).rejects.toThrow();
  });

  it("keeps stale CASH source clocks degraded and future source clocks fatal", async () => {
    const stale = await runAdapter("bridge-transparency", "cash-phantom", {
      network: { json: { [CASH_ENDPOINT]: { ...CASH_PAYLOAD, last_updated: "2026-10-01T21:00:15Z" } } },
      nowSec: CASH_NOW_SEC,
    });
    expect(stale.report.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "stale-source-data", effect: "degraded" }),
    ]));

    const future = await runAdapter("bridge-transparency", "cash-phantom", {
      network: { json: { [CASH_ENDPOINT]: { ...CASH_PAYLOAD, last_updated: "2026-10-08T21:00:15Z" } } },
      nowSec: CASH_NOW_SEC,
      validate: false,
    });
    expect(future.report.valid).toBe(false);
    expect(future.report.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "future-source-timestamp", effect: "fatal" }),
    ]));
  });

  it.each([undefined, "", "not-a-date", "2026-02-30T21:00:15Z"])(
    "withholds CASH composition when last_updated is %j",
    async (last_updated) => {
      await expect(runAdapter("bridge-transparency", "cash-phantom", {
        network: { json: { [CASH_ENDPOINT]: { ...CASH_PAYLOAD, last_updated } } },
        nowSec: CASH_NOW_SEC,
      })).rejects.toThrow();
    },
  );

  it("fails the attempt when the endpoint errors instead of publishing a partial mix", async () => {
    await expect(runAdapter("bridge-transparency", "usdsui-sui", {
      network: { json: { [USDSUI_ENDPOINT]: { status: 500, json: {} } } },
      nowSec: NOW_SEC,
    })).rejects.toThrow(/500/);
  });
});

describe("adaptSolsticeAttestation", () => {
  it("selects the newest unsorted point and computes rather than trusts the published ratio", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        collateralization: 9,
        reserves: { timeline: [
          { ts: 1_776_000_000, reserves: 90, supply: 100 },
          { ts: 1_778_000_000, reserves: 120, supply: 100 },
          { ts: 1_777_000_000, reserves: 110, supply: 100 },
        ] },
      },
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp: 1_778_000_000, totalReserveUsd: 120, supplyUsd: 100,
      collateralizationRatio: 1.2, publishedCollateralizationRatio: 9,
    });
  });

  it("does not reuse older reserves when the newest point is malformed", () => {
    expect(() => adaptSolsticeAttestation({
      res: "ok",
      data: { reserves: { timeline: [
        { ts: 1_776_000_000, reserves: 100, supply: 90 },
        { ts: 1_778_000_000, supply: 100 },
      ] } },
    })).toThrow(/missing reserve\/supply/);
  });

  it("publishes zero backing with ratio zero and reconciles an observed zero headline", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: { reserves: {
        total_reserves: { value: 0 }, total_supply: { value: 100 },
        timeline: [{ ts: 1_778_000_000, reserves: 0, supply: 100 }],
      } },
    });
    expect(result.metadata).toMatchObject({ totalReserveUsd: 0, supplyUsd: 100, collateralizationRatio: 0 });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" }));
    expect(result.warnings).not.toContainEqual(expect.objectContaining({ code: "solstice-timeline-total-mismatch" }));
  });

  it.each([undefined, null, -1, NaN, Infinity])("rejects unavailable or invalid reserves (%s)", (reserves) => {
    expect(() => adaptSolsticeAttestation({
      res: "ok", data: { reserves: { timeline: [{ reserves: reserves as number, supply: 100 }] } },
    })).toThrow(/missing reserve\/supply/);
  });

  it("preserves zero liabilities without a ratio and still detects a mismatched headline", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: { reserves: {
        total_reserves: { value: 1 }, total_supply: { value: 0 },
        timeline: [{ ts: 1_778_000_000, reserves: 0, supply: 0 }],
      } },
    });
    expect(result.metadata).toMatchObject({ totalReserveUsd: 0, supplyUsd: 0 });
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "solstice-zero-supply", effect: "degraded" }));
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "solstice-timeline-total-mismatch", effect: "degraded" }));
  });

  it("uses the selected point date when neither envelope nor point has a timestamp", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: { reserves: { timeline: [{ date: "2026-04-15", reserves: 120, supply: 100 }] } },
    });
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-04-15") / 1000);
  });

  it.each(["ascending", "descending", "mixed"] as const)("selects the latest supported date/ts clock in a %s timeline", (order) => {
    const older = { date: "2026-10-07", reserves: 200, supply: 100 };
    const newer = order === "mixed"
      ? { ts: Date.parse("2026-10-08"), reserves: 50, supply: 100 }
      : { date: "2026-10-08", reserves: 50, supply: 100 };
    const timeline = order === "descending" ? [newer, older] : [older, newer];
    const result = adaptSolsticeAttestation({ res: "ok", data: { reserves: { timeline } } });
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 50,
      supplyUsd: 100,
      collateralizationRatio: 0.5,
      sourceTimestamp: Date.parse("2026-10-08") / 1000,
    });
  });

  it("binds aggregate freshness to the older selected point timestamp", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        collateralization: 1.005,
        ts: "1776264425730",
        reserves: {
          verifiability: "100",
          interval: "periodic",
          timeline: [
            {
              ts: "1776200000000",
              reserves: 301_500_000,
              supply: 300_000_000,
              delta_neutral: true,
              overcollateralized: true,
            },
          ],
        },
      },
    });

    expect(result.slices).toEqual([
      { name: "Aggregate Solstice attested reserves", pct: 100, risk: "high" },
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1776200000,
      totalReserveUsd: 301_500_000,
      supplyUsd: 300_000_000,
      collateralizationRatio: 1.005,
      deltaNeutral: true,
      overcollateralized: true,
    });
  });

  it("throws when res is not ok (parse-failure path)", () => {
    expect(() =>
      adaptSolsticeAttestation({
        res: "error",
        data: { reserves: { timeline: [] } },
      }),
    ).toThrow(/invalid response/);
  });

  it("does not date an undated selected point with a fresh envelope", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: { ts: 1_778_000_000, reserves: { timeline: [{ reserves: 120, supply: 100 }] } },
    });
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.metadata?.details).toMatchObject({ envelopeTimestamp: 1_778_000_000 });
  });

  it("rejects retained envelope-dated v1 packets after the point-clock cutover", () => {
    const config = usx.liveReservesConfig as LiveReservesConfig;
    expect(config.version).toBe(2);
    expect(getLiveReserveAdapterDefinition("solstice-attestation")?.configValidation.allowedVersions).toEqual([2]);
    const snapshot = {
      stablecoinId: usx.id, source: config.adapter, fetchedAt: 1_778_000_000,
      slices: [{ name: "Aggregate Solstice attested reserves", pct: 100, risk: "high" as const }],
      metadata: { freshnessMode: "verified" as const, sourceTimestamp: 1_778_000_000 },
      warnings: [], warningCount: 0,
      adapterSourceModel: "single-bucket" as const, adapterEvidenceClass: "weak-live-probe" as const,
      configFingerprint: computeLiveReserveConfigFingerprint({ ...config, version: 1 }),
    };
    const sync = { lastSuccessAt: snapshot.fetchedAt, lastSuccessAttemptId: null };
    expect(evaluateLiveReserveAdmission(snapshot, sync, { liveReservesConfig: config }, snapshot.fetchedAt).reasons)
      .toContain("config-mismatch");
    expect(evaluateLiveReserveAdmission({
      ...snapshot, configFingerprint: computeLiveReserveConfigFingerprint(config),
    }, sync, { liveReservesConfig: config }, snapshot.fetchedAt).reasons).not.toContain("config-mismatch");
  });

  it("is rejected by validateAdapterOutput when the source timestamp is in the future", () => {
    const futureMs = (Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60) * 1000;
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        ts: String(futureMs),
        reserves: {
          timeline: [
            { ts: String(futureMs), reserves: 1000, supply: 900 },
          ],
        },
      },
    });
    const adapter = getReserveAdapter("solstice-attestation") ?? undefined;
    const report = validateAdapterOutput(result, { adapter });
    expect(report.valid).toBe(false);
  });

  it("accepts within the 14-day cap but degrades a proof past it", () => {
    const sourceTimestamp = 1_788_341_462;
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        ts: String(sourceTimestamp * 1000),
        reserves: { timeline: [{ ts: sourceTimestamp, reserves: 1000, supply: 900 }] },
      },
    });
    const adapter = getReserveAdapter("solstice-attestation")!;
    expect(adapter.evidenceClass).toBe("weak-live-probe");
    const fresh = validateAdapterOutput(result, { adapter, now: sourceTimestamp + 1_209_600 });
    const stale = validateAdapterOutput(result, { adapter, now: sourceTimestamp + 1_209_601 });
    expect(fresh.valid).toBe(true);
    expect(fresh.warnings).not.toContainEqual(expect.objectContaining({ code: "stale-source-data" }));
    expect(stale.warnings).toContainEqual(expect.objectContaining({ code: "stale-source-data", effect: "degraded" }));
  });

  it("emits the attestations evidence basis from the same payload without warnings", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        collateralization: 1.004,
        ts: "1788944462773",
        attestations: {
          sev: { addr: "0x9F6745D25E4cc6ad6A0a96F37721Fb495108F794" },
          merkle_root: { rootHash: "GoShEX4gMDc9Y63zmyo6V51wx6uXWq7dXxfoALWSgWz2", ts: 1788968394288 },
          snapshot: { ts: 1788967832500 },
          zkp: {
            liabilities: { params: JSON.stringify({ dataHash: "7CwrfdDDyytZfKucpRmXBGLb41LQwhTEjumFDyBVkhy3" }) },
            collateral: { params: JSON.stringify({ dataHash: "DjrDyfVkAkW7KevtLuE5CbxNr2hAiFfEyAytDTUjuKe5" }) },
          },
        },
        reserves: {
          total_reserves: { value: 1000 },
          total_supply: { value: 900 },
          timeline: [{ ts: "1788944462773", reserves: 1000, supply: 900 }],
        },
      },
    });
    expect(result.metadata?.details).toEqual({
      envelopeTimestamp: 1_788_944_462,
      evidenceBasis: {
        merkleRoot: "GoShEX4gMDc9Y63zmyo6V51wx6uXWq7dXxfoALWSgWz2",
        zkpLiabilitiesHash: "7CwrfdDDyytZfKucpRmXBGLb41LQwhTEjumFDyBVkhy3",
        zkpCollateralHash: "DjrDyfVkAkW7KevtLuE5CbxNr2hAiFfEyAytDTUjuKe5",
        snapshotTsMs: 1_788_967_832_500,
        sevAttestation: "0x9F6745D25E4cc6ad6A0a96F37721Fb495108F794",
      },
    });
    expect(result.metadata).toMatchObject({ attestedTotalReservesUsd: 1000, attestedTotalSupplyUsd: 900 });
    expect(result.warnings ?? []).toEqual([]);
  });

  it("degrades when headline totals diverge from the timeline beyond 0.5% and stays quiet within it", () => {
    const mismatched = adaptSolsticeAttestation({
      res: "ok",
      data: {
        reserves: {
          total_reserves: { value: 990 },
          total_supply: { value: 900 },
          timeline: [{ reserves: 1000, supply: 900 }],
        },
      },
    });
    expect(mismatched.warnings).toContainEqual(expect.objectContaining({
      code: "solstice-timeline-total-mismatch",
      severity: "warning",
      effect: "degraded",
    }));
    const quiet = adaptSolsticeAttestation({
      res: "ok",
      data: {
        reserves: {
          total_reserves: { value: 996 },
          total_supply: { value: 900 },
          timeline: [{ reserves: 1000, supply: 900 }],
        },
      },
    });
    expect(quiet.warnings).not.toContainEqual(
      expect.objectContaining({ code: "solstice-timeline-total-mismatch" }),
    );
  });

  it("warns info instead of failing when the attestations block is missing", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        reserves: {
          total_reserves: { value: 1000 },
          total_supply: { value: 900 },
          timeline: [{ reserves: 1000, supply: 900 }],
        },
      },
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "solstice-attestations-unavailable",
      severity: "info",
      effect: "info",
    }));
    expect(result.metadata?.details).not.toHaveProperty("evidenceBasis");
    const adapter = getReserveAdapter("solstice-attestation")!;
    expect(validateAdapterOutput(result, { adapter }).valid).toBe(true);
  });

  it("reports a partial evidence basis when proof fields are missing", () => {
    const result = adaptSolsticeAttestation({
      res: "ok",
      data: {
        ts: "1776264425730",
        attestations: {
          merkle_root: { rootHash: "GoShEX4gMDc9Y63zmyo6V51wx6uXWq7dXxfoALWSgWz2" },
        },
        reserves: { timeline: [{ ts: "1776264425730", reserves: 1000, supply: 900 }] },
      },
    });
    expect(result.metadata?.details).toEqual({
      envelopeTimestamp: 1_776_264_425,
      evidenceBasis: {
        merkleRoot: "GoShEX4gMDc9Y63zmyo6V51wx6uXWq7dXxfoALWSgWz2",
        zkpLiabilitiesHash: null,
        zkpCollateralHash: null,
        snapshotTsMs: null,
        sevAttestation: null,
      },
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "solstice-evidence-basis-partial",
      severity: "info",
    }));
  });

});

describe("fetchSolsticeAttestationReserves", () => {
  const url = "https://attestation-api.solstice.finance/dashboard";
  const fixture = {
    res: "ok",
    data: {
      collateralization: 1.2,
      reserves: { timeline: [{ ts: 1_778_000_000, reserves: 120, supply: 100 }] },
    },
  };
  const nowSec = 1_778_000_100;

  it("fetches the attestation payload through the shared network harness", async () => {
    const { result, network } = await runAdapter("solstice-attestation", "usx-solstice", {
      network: installAdapterNetwork({ json: { [url]: fixture } }),
      nowSec,
    });
    expect(result.metadata).toMatchObject({ totalReserveUsd: 120, supplyUsd: 100 });
    expect(network.requests).toEqual([{ url, method: "GET" }]);
  });

  it("rejects a renamed latest timeline field instead of reusing an older point", async () => {
    const drifted = {
      ...fixture,
      data: { ...fixture.data, reserves: { timeline: [{ ts: 1_778_000_000, supply: 100 }] } },
    };
    await expect(runAdapter("solstice-attestation", "usx-solstice", {
      network: installAdapterNetwork({ json: { [url]: drifted } }),
      nowSec,
      validate: false,
    })).rejects.toThrow("missing reserve/supply");
  });

  it("publishes with partial-evidence warnings when attestation proof blocks omit optional fields", async () => {
    const partial = {
      ...fixture,
      data: {
        ...fixture.data,
        attestations: {
          sev: {},
          merkle_root: { ts: 1_778_000_000 },
          snapshot: { ts: 1_778_000_000 },
          zkp: { liabilities: null, collateral: {} },
        },
        reserves: { ...fixture.data.reserves, total_reserves: {}, total_supply: {} },
      },
    };
    const { result } = await runAdapter("solstice-attestation", "usx-solstice", {
      network: installAdapterNetwork({ json: { [url]: partial } }),
      nowSec,
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "solstice-evidence-basis-partial" }));
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "solstice-attested-total-unavailable" }));
  });
});

type WireNode = { t: number; s?: unknown; a?: WireNode[]; p?: { k: string[]; v: WireNode[] } };
const capture = JSON.parse(readGzipTextFixture(new URL("./fixtures/frnt-ledgerlens.txt.gz", import.meta.url)).replace(/<!--[^]*?-->\s*/g, "")) as WireNode;
function field(node: WireNode, key: string): WireNode {
  const index = node.p?.k.indexOf(key) ?? -1;
  if (index < 0 || !node.p) throw new Error(`missing fixture field ${key}`);
  return node.p.v[index];
}
function snapshot(payload: WireNode): WireNode {
  return field(field(payload, "result"), "lastActiveSnapshot");
}
function reserve(payload: WireNode): WireNode {
  return field(snapshot(payload), "balances").a![1];
}
function buckets(payload: WireNode): WireNode {
  return field(field(reserve(payload), "breakdown"), "byType");
}

describe("frnt-ledgerlens", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the same-origin fetch metadata the upstream server-function guard requires", async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(capture));
    vi.stubGlobal("fetch", fetcher);
    const config = { inputs: { primary: { kind: "http-json", url: FRNT_LEDGERLENS_URL } } } as unknown as LiveReservesConfig;
    await fetchFrntLedgerlensReserves({ id: "frnt-wyoming" } as ReserveAdapterCoin, config, new AbortController().signal);
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("sec-fetch-site")).toBe("same-origin");
  });

  it("keeps gross composition distinct from net holder coverage and source time", () => {
    const result = adaptFrntLedgerlens(capture);
    const weights = Object.fromEntries(result.slices.map(({ sourceKey, pct }) => [sourceKey, pct]));
    expect(weights["ledgerlens:frnt:treasury-bills"]).toBeCloseTo(355109.96 / 1006340.74 * 100, 8);
    expect(weights["ledgerlens:frnt:repurchase-agreements"]).toBeCloseTo(600000 / 1006340.74 * 100, 8);
    expect(weights["ledgerlens:frnt:cash"]).toBeCloseTo(51230.78 / 1006340.74 * 100, 8);
    // Exact keys are the consumer join; display names must not rescue a mismatch.
    expect(result.slices.map(row => row.sourceKey).sort()).toEqual(
      reserveSidecar.reserves.map(row => row.sourceKey).sort(),
    );
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Date.parse("2026-10-02T12:00:44.629Z") / 1000,
      freshnessMode: "verified", totalReserveUsd: 968051.85, supplyUsd: 968051.849913,
      details: { grossFboAssetsUsd: 1006340.74, administrativePayableUsd: 38288.89, liquidityFundUsd: 0, runtimeAssuranceVerification: false, netBackingCompositionAttribution: "withheld", liabilityChainCount: 8 },
    });
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1, 8);
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(getLiveReserveAdapterDefinition("frnt-ledgerlens")?.validation).toMatchObject({ maxSourceAgeSec: 5 * 86_400 });
  });

  it("separates governing maturity limits from unverified liquidation horizons and cash obligors", () => {
    const { slices } = adaptFrntLedgerlens(capture);
    expect(slices).toMatchObject([
      {
        sourceKey: "ledgerlens:frnt:treasury-bills",
        liquidityHorizon: "unknown",
        maturityDaysMax: 365,
        issuerOrObligor: "United States Treasury",
      },
      {
        sourceKey: "ledgerlens:frnt:repurchase-agreements",
        liquidityHorizon: "unknown",
        maturityDaysMax: 30,
      },
      {
        sourceKey: "ledgerlens:frnt:cash",
        liquidityHorizon: "unknown",
      },
    ]);
    expect(slices.find((slice) => slice.sourceKey === "ledgerlens:frnt:cash")?.maturityDaysMax).toBeUndefined();
  });

  it("publishes a measured net-reserve shortfall without allocating the administrative haircut to cash", () => {
    const payload = structuredClone(capture);
    const summary = field(snapshot(payload), "summary");
    field(summary, "fboTrustDueAdminAccount").s = 50000;
    field(summary, "trustAccountNetFmv").s = 956340.74;
    field(summary, "totalHedge").s = 956340.74;
    const result = adaptFrntLedgerlens(payload);
    expect(result.slices.find((slice) => slice.sourceKey === "ledgerlens:frnt:cash")?.pct).toBeCloseTo(51230.78 / 1006340.74 * 100, 8);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(956340.74 / 968051.849913, 10);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" }));
  });

  it.each([
    ["missing bucket", (p: WireNode) => { const b = buckets(p); b.p!.k.pop(); b.p!.v.pop(); }],
    ["new bucket", (p: WireNode) => { const b = buckets(p); b.p!.k.push("OTHER"); b.p!.v.push(structuredClone(b.p!.v[0])); }],
    ["unreadable balance", (p: WireNode) => { field(field(buckets(p), "CASH"), "rawValue").s = ""; }],
    ["negative balance", (p: WireNode) => { field(field(buckets(p), "CASH"), "rawValue").s = "-1"; }],
    ["inconsistent bucket", (p: WireNode) => { field(field(buckets(p), "CASH"), "rawValue").s = "51231.78"; }],
    ["missing item", (p: WireNode) => { field(field(reserve(p), "breakdown"), "items").a!.pop(); }],
    ["new reserve account", (p: WireNode) => { field(field(field(reserve(p), "breakdown"), "items").a![0], "account").s = "LIQUIDITY_FUND"; }],
    ["unreconciled payable", (p: WireNode) => { field(field(snapshot(p), "summary"), "fboTrustDueAdminAccount").s = 0; }],
    ["new liquidity scope", (p: WireNode) => { field(field(snapshot(p), "summary"), "liquidityAccountNetFmv").s = 1; }],
    ["missing chain liability", (p: WireNode) => { field(field(snapshot(p), "balances").a![0], "breakdown").a!.pop(); }],
    ["wrong token identity", (p: WireNode) => { field(field(field(snapshot(p), "balances").a![0], "breakdown").a![0], "address").s = "0x0000000000000000000000000000000000000001"; }],
    ["duplicate chain", (p: WireNode) => { const b = field(field(snapshot(p), "balances").a![0], "breakdown"); b.a![1] = structuredClone(b.a![0]); }],
    ["invalid source date", (p: WireNode) => { field(snapshot(p), "createdAt").s = "today"; }],
    ["unsupported wire reference", (p: WireNode) => { field(snapshot(p), "summary").t = 11; }],
    ["ambiguous wire property", (p: WireNode) => { const s = snapshot(p); s.p!.k.push("summary"); s.p!.v.push(field(s, "summary")); }],
  ] as const)("fails closed on %s", (_label, mutate) => {
    const payload = structuredClone(capture);
    mutate(payload);
    expect(() => adaptFrntLedgerlens(payload)).toThrow();
  });
});
