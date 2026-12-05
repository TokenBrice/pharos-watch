import { describe, expect, it, beforeEach, vi } from "vitest";
import type * as IndependentAssurance from "../independent-assurance";
import { fetchIndependentAssuranceReserves } from "../independent-assurance";
import { USDGO_INDEPENDENT_ASSURANCE_PROFILE } from "../usdgo-transparency";
import { runAdapter, type AdapterNetworkSpec } from "./reserve-adapter.test-support";

const REPORT_TIMESTAMP = 1_793_491_199;
const ISSUER_URL = "https://www.usdgo.com/api/lark-bitable";

vi.mock("../independent-assurance", async () => {
  const actual = await vi.importActual<typeof IndependentAssurance>("../independent-assurance");
  return { ...actual, fetchIndependentAssuranceReserves: vi.fn() };
});

const ISSUER_ASSETS = [["jpm_reserves", "678.24"], ["buidl_reserves", "116.19"], ["gs_reserves", "125.61"],
  ["us_bank_treasuries_sma", "10.03"], ["usd_reserves", "52.40"]].map(([fieldKey, amountM]) => ({ fieldKey, amountM }));

function issuerNetwork(overrides: Record<string, unknown> = {}): AdapterNetworkSpec {
  return {
    json: {
      [ISSUER_URL]: {
        ok: true,
        data: {
          collateralizationRatio: 100.507, assets: ISSUER_ASSETS, backingAssetsM: "982.47",
          circulationSupplyMFormatted: "977.52", lastUpdated: "Dec 3, 2026", circulationChains: [], ...overrides,
        },
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchIndependentAssuranceReserves).mockResolvedValue({
    slices: [
      { name: "FDIC-insured bank cash", pct: 3.955066, risk: "very-low", assetClass: "bank-deposit" },
      { name: "BlackRock BUIDL", pct: 29.697435, risk: "low", coinId: "buidl-blackrock", depType: "collateral", assetClass: "fund-share" },
      { name: "Goldman Sachs STBXX (CUSIP 38151N205)", pct: 7.912087, risk: "low", assetClass: "money-market-fund" },
      { name: "JPMorgan JLTXX (CUSIP 46655R119)", pct: 58.435412, risk: "low", coinId: "jltxx-jpmorgan", depType: "collateral", assetClass: "money-market-fund" },
    ],
    metadata: {
      sourceTimestamp: REPORT_TIMESTAMP, freshnessMode: "verified",
      collateralizationRatio: 1_267_727_572 / 1_262_567_933,
      details: { assurance: { reportUrl: "https://learn.anchorage.com/10.31.26_USDGO-Stablecoin-Attestation-Report.pdf" } },
    },
  });
});

describe("usdgo-transparency", () => {
  it("uses Deloitte composition, links JLTXX, and cross-checks later issuer data", async () => {
    expect(USDGO_INDEPENDENT_ASSURANCE_PROFILE.classifications.jltxx).toMatchObject({ coinId: "jltxx-jpmorgan", depType: "collateral" });
    const { result } = await runAdapter("usdgo-transparency", "usdgo-osl", { network: issuerNetwork(), nowSec: REPORT_TIMESTAMP + 3_600 });

    expect(result.slices).toHaveLength(4);
    expect(result.metadata).not.toHaveProperty("buidlOnchain");
    expect(result.metadata).toMatchObject({
      sourceTimestamp: REPORT_TIMESTAMP, freshnessMode: "verified",
      totalReserveUsd: 1_267_727_572, totalAssetsUsd: 1_267_727_572, totalLiabilitiesUsd: 1_262_567_933,
      supplyUsd: 1_262_567_933, shareholderEquityUsd: 5_159_639, unknownExposurePct: 0,
      details: { authoritativeBasis: "Deloitte examination report; issuer API is cross-check only", reportSurplusUsd: 5_159_639 },
    });
    expect(result.metadata?.issuerCrossCheck).toMatchObject({ values: { buidlUsd: 116_190_000, treasurySmaUsd: 10_030_000, totalReserveUsd: 982_470_000 } });
    expect(result.warnings).toEqual([expect.objectContaining({ code: "usdgo-issuer-cross-check-newer-period", severity: "info" })]);
  });

  it("fails closed when independent report verification fails", async () => {
    vi.mocked(fetchIndependentAssuranceReserves).mockRejectedValue(new Error("report hash drift"));
    await expect(runAdapter("usdgo-transparency", "usdgo-osl", {
      network: issuerNetwork(), nowSec: REPORT_TIMESTAMP + 3_600, validate: false,
    })).rejects.toThrow("report hash drift");
  });

  it("rejects same-period issuer disagreement", async () => {
    await expect(runAdapter("usdgo-transparency", "usdgo-osl", {
      network: issuerNetwork({ lastUpdated: "Oct 31, 2026" }),
      nowSec: REPORT_TIMESTAMP + 3_600, validate: false,
    })).rejects.toThrow("issuer cross-check disagrees");
  });

  it("fails the issuer cross-check closed on malformed assets[]", async () => {
    for (const assets of [[...ISSUER_ASSETS.slice(1), { fieldKey: "jpm_reserves", amountM: "-1" }], [...ISSUER_ASSETS, { fieldKey: "x", amountM: "1" }]]) {
      const { result } = await runAdapter("usdgo-transparency", "usdgo-osl", { network: issuerNetwork({ assets }), nowSec: REPORT_TIMESTAMP + 3_600 });
      expect(result.metadata).not.toHaveProperty("issuerCrossCheck");
      expect(result.warnings).toEqual([expect.objectContaining({ code: "usdgo-issuer-cross-check-unavailable", severity: "info" })]);
    }
  });
});
