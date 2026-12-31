import { describe, expect, it, beforeEach, vi } from "vitest";
import type * as IndependentAssurance from "../independent-assurance";
import { fetchIndependentAssuranceReserves } from "../independent-assurance";
import { USDGO_INDEPENDENT_ASSURANCE_PROFILE } from "../usdgo-transparency";
import { adapterFixture, type AdapterNetworkSpec } from "./reserve-adapter.test-support";

const REPORT_TIMESTAMP = 1_796_083_199;
const ISSUER_URL = "https://www.usdgo.com/api/lark-bitable";

vi.mock("../independent-assurance", async () => {
  const actual = await vi.importActual<typeof IndependentAssurance>("../independent-assurance");
  return { ...actual, fetchIndependentAssuranceReserves: vi.fn() };
});

// Issuer dashboard snapshot dated December 23, 2026.
const ISSUER_ASSETS = [["jpm_reserves", "389.08"], ["buidl_reserves", "0.00"], ["gs_reserves", "367.17"],
  ["us_bank_treasuries_sma", "10.05"], ["usd_reserves", "164.68"]].map(([fieldKey, amountM]) => ({ fieldKey, amountM }));
const BRSRV = { fieldKey: "brsrv_reserves", amountM: "333.06" };

function issuerNetwork(overrides: Record<string, unknown> = {}): AdapterNetworkSpec {
  return {
    json: {
      [ISSUER_URL]: {
        ok: true,
        data: {
          collateralizationRatio: 100.278, assets: [...ISSUER_ASSETS, BRSRV], backingAssetsM: "1264.04",
          circulationSupplyMFormatted: "1260.54", lastUpdated: "Dec 23, 2026", circulationChains: [], ...overrides,
        },
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchIndependentAssuranceReserves).mockResolvedValue({
    slices: [
      { name: "FDIC-insured bank cash", pct: 6.214366, risk: "very-low", assetClass: "bank-deposit" },
      { name: "BlackRock BUIDL", pct: 12.174686, risk: "low", coinId: "buidl-blackrock", depType: "collateral", assetClass: "fund-share" },
      { name: "Goldman Sachs STBXX (CUSIP 38151N205)", pct: 9.560095, risk: "low", assetClass: "money-market-fund" },
      { name: "JPMorgan JLTXX (CUSIP 46655R119)", pct: 71.065966, risk: "low", coinId: "jltxx-jpmorgan", depType: "collateral", assetClass: "money-market-fund" },
      { name: "U.S. Treasury bills", pct: 0.984887, risk: "very-low", assetClass: "treasury-bill" },
    ],
    metadata: {
      sourceTimestamp: REPORT_TIMESTAMP, freshnessMode: "verified",
      collateralizationRatio: 954_067_049 / 949_516_613,
      details: { assurance: { reportUrl: "https://learn.anchorage.com/11.30.26_USDGO-Stablecoin-Attestation-Report.pdf" } },
    },
  });
});

describe("usdgo-transparency", () => {
  const runUsdgo = adapterFixture("usdgo-transparency", "usdgo-osl", REPORT_TIMESTAMP + 3_600);

  it("uses Deloitte composition, links JLTXX, and cross-checks later issuer data", async () => {
    expect(USDGO_INDEPENDENT_ASSURANCE_PROFILE.classifications.jltxx).toMatchObject({ coinId: "jltxx-jpmorgan", depType: "collateral" });
    const { result } = await runUsdgo(issuerNetwork());

    expect(result.slices).toHaveLength(5);
    expect(result.metadata).not.toHaveProperty("buidlOnchain");
    expect(result.metadata).toMatchObject({
      sourceTimestamp: REPORT_TIMESTAMP, freshnessMode: "verified",
      totalReserveUsd: 954_067_049, totalAssetsUsd: 954_067_049, totalLiabilitiesUsd: 949_516_613,
      supplyUsd: 949_516_613, shareholderEquityUsd: 4_550_436, unknownExposurePct: 0,
      details: { authoritativeBasis: "Deloitte examination report; issuer API is cross-check only", reportSurplusUsd: 4_550_436 },
    });
    expect(result.metadata?.issuerCrossCheck).toMatchObject({ values: { buidlUsd: 0, treasurySmaUsd: 10_050_000, totalReserveUsd: 1_264_040_000 } });
    expect(result.warnings).toEqual([expect.objectContaining({ code: "usdgo-issuer-cross-check-newer-period", severity: "info" })]);
  });

  it("fails closed when independent report verification fails", async () => {
    vi.mocked(fetchIndependentAssuranceReserves).mockRejectedValue(new Error("report hash drift"));
    await expect(runUsdgo(issuerNetwork(), { validate: false })).rejects.toThrow("report hash drift");
  });

  it("keeps the December 23 BRSRV amount in the issuer comparison alone", async () => {
    const { result } = await runUsdgo(issuerNetwork());
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 954_067_049, sourceTimestamp: REPORT_TIMESTAMP,
      issuerCrossCheck: { values: { brsrvUsd: 333_060_000, buidlUsd: 0, totalReserveUsd: 1_264_040_000 } },
    });
    expect(result.slices).toHaveLength(5);
  });

  it("accepts a matching same-period snapshot, Treasury SMA included, and rejects disagreement", async () => {
    await expect(runUsdgo(issuerNetwork({ lastUpdated: "Nov 30, 2026" }), { validate: false })).rejects.toThrow("issuer cross-check disagrees");
    const november = ["678.02", "116.15", "91.21", "9.40", "59.29"];
    const assets = ISSUER_ASSETS.map(({ fieldKey }, i) => ({ fieldKey, amountM: november[i] }));
    const samePeriod = { lastUpdated: "Nov 30, 2026", backingAssetsM: "954.07", circulationSupplyMFormatted: "949.52" };
    const { result } = await runUsdgo(issuerNetwork({ ...samePeriod, assets }));
    expect(result.warnings ?? []).toEqual([]);
    expect(result.metadata?.issuerCrossCheck).toMatchObject({ values: { treasurySmaUsd: 9_400_000 } });
    await expect(runUsdgo(issuerNetwork({ ...samePeriod, assets: [...assets, { ...BRSRV, amountM: "0.01" }] }), { validate: false })).rejects.toThrow("disagrees with Deloitte report for brsrvUsd");
  });

  it("fails the issuer cross-check closed on malformed assets[]", async () => {
    const fund = { ...BRSRV, amountM: "0" };
    for (const assets of [
      [...ISSUER_ASSETS.slice(1), { fieldKey: "jpm_reserves", amountM: "-1" }], [...ISSUER_ASSETS, { fieldKey: "x", amountM: "1" }],
      [...ISSUER_ASSETS, fund, fund], [...ISSUER_ASSETS, { ...fund, amountM: " " }], [...ISSUER_ASSETS, { ...fund, amountM: "0x0" }],
    ]) {
      const { result } = await runUsdgo(issuerNetwork({ assets }));
      expect(result.metadata).not.toHaveProperty("issuerCrossCheck");
      expect(result.warnings).toEqual([expect.objectContaining({ code: "usdgo-issuer-cross-check-unavailable", severity: "info" })]);
    }
  });
});
