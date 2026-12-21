import { decodeUrlish } from "./html";
import { usdaAssuranceParamsSchema } from "@shared/types/live-reserve-adapter-declarations";
import { fetchIndependentAssuranceReserves } from "./independent-assurance";
import type { HtmlAssuranceProfile } from "./independent-assurance-types";
import { formatValidIsoDate, lastDayOfMonth } from "./report-date";
import type { AdapterFn } from "./types";

export const USDA_INDEPENDENT_ASSURANCE_PROFILE: HtmlAssuranceProfile = {
  adapterName: "usda-independent-assurance",
  product: "USDA",
  profile: "usda-v1",
  discovery: "html-anchor",
  // The download button, summary and monthly archive all link to the same PDF.
  deduplicateByUrl: () => true,
  isReportCandidate: (href, text) => /USDA|proof-of-reserves/i.test(`${href} ${text}`),
  reportDateFromCandidate: (href) => {
    const date = decodeUrlish(new URL(href).pathname).match(/\/proof-of-reserves\/(20\d{2})\/[^/]+_Anzens_USDA Proof of Reserves_\1-(0[1-9]|1[0-2])\.pdf$/);
    if (!date) return null;
    const year = Number(date[1]), month = Number(date[2]);
    return formatValidIsoDate(year, month, lastDayOfMonth(year, month)!);
  },
  requiredAssetCodes: ["ustb", "cash"],
  classifications: {
    ustb: {
      name: "Invesco Short Duration U.S. Government Securities Fund book-entry shares (CUSIP 86851T204)",
      risk: "low",
      coinId: "ustb-superstate",
      depType: "collateral",
      assetClass: "fund-share",
      issuerOrObligor: "Invesco Short Duration U.S. Government Securities Fund, a series of Superstate Asset Trust",
      riskFactors: ["credit", "duration", "liquidity", "custody", "counterparty", "legal", "concentration"],
      liquidityHorizon: "unknown",
    },
    cash: {
      name: "U.S. dollars custodied by BitGo Trust for Anzens",
      risk: "low",
      assetClass: "cash",
      issuerOrObligor: "BitGo Trust Company and undisclosed reserve-bank counterparties",
      riskFactors: ["credit", "liquidity", "custody", "counterparty", "legal", "concentration"],
      liquidityHorizon: "unknown",
    },
  },
};

export const fetchUsdaIndependentAssuranceReserves: AdapterFn = async (coin, config, signal, ctx) => {
  if (coin.id !== "usda-anzens" || config.adapter !== USDA_INDEPENDENT_ASSURANCE_PROFILE.adapterName) {
    throw new Error("usda-independent-assurance: unexpected adapter or coin identity");
  }
  const params = usdaAssuranceParamsSchema.parse(config.params);
  return fetchIndependentAssuranceReserves(coin, config, signal, USDA_INDEPENDENT_ASSURANCE_PROFILE, params, ctx);
};
