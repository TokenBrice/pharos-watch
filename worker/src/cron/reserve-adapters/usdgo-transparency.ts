import { decodeUrlish } from "./html";
import { z } from "zod";
import { toErrorMessage } from "@shared/lib/error-utils";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { getIndependentAssuranceManifest } from "@shared/lib/independent-assurance";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import type { AdapterFn, AdapterContext } from "./types";
import type { IndependentAssuranceProfile } from "./independent-assurance-types";
import { fetchJsonWithRetry, parseJsonSchema, reserveInfoWarning } from "./helpers";
import { fetchIndependentAssuranceReserves } from "./independent-assurance";
import { parseDecimalNumber } from "./strict-amount";
import { anchorageReportDate } from "./anchorage-independent-assurance-profile";

const ADAPTER_KEY = "usdgo-transparency";
const SAME_PERIOD_CROSS_CHECK_MAX_AGE_SEC = 3 * 24 * 60 * 60;
const CROSS_CHECK_TOLERANCE_PCT = 1;

export const USDGO_INDEPENDENT_ASSURANCE_PROFILE: IndependentAssuranceProfile = {
  adapterName: ADAPTER_KEY,
  product: "USDGO",
  profile: "usdgo-v1",
  requiredAssetCodes: ["cash", "buidl", "stbxx", "jltxx", "treasury-bills"],
  classifications: {
    cash: {
      name: "FDIC-insured bank cash",
      risk: "very-low",
      assetClass: "bank-deposit",
      issuerOrObligor: "Major commercial banks holding Anchorage fiduciary cash",
      riskFactors: ["counterparty", "custody", "liquidity", "concentration"],
      liquidityHorizon: "immediate",
    },
    buidl: {
      name: "BlackRock BUIDL",
      risk: "low",
      coinId: "buidl-blackrock",
      depType: "collateral",
      assetClass: "fund-share",
      issuerOrObligor: "BlackRock USD Institutional Digital Liquidity Fund",
      riskFactors: ["credit", "liquidity", "custody", "counterparty", "legal"],
      liquidityHorizon: "one-day",
    },
    stbxx: {
      name: "Goldman Sachs STBXX (CUSIP 38151N205)",
      risk: "low",
      assetClass: "money-market-fund",
      issuerOrObligor: "Goldman Sachs Stablecoin Reserves Fund",
      riskFactors: ["credit", "liquidity", "custody", "counterparty", "duration"],
      liquidityHorizon: "one-day",
    },
    jltxx: {
      name: "JPMorgan JLTXX (CUSIP 46655R119)",
      risk: "low",
      coinId: "jltxx-jpmorgan",
      depType: "collateral",
      assetClass: "money-market-fund",
      issuerOrObligor: "JPMorgan OnChain Liquidity-Token Money Market Fund",
      riskFactors: ["credit", "liquidity", "custody", "counterparty", "duration"],
      liquidityHorizon: "one-day",
    },
    "treasury-bills": {
      name: "U.S. Treasury bills",
      risk: "very-low",
      assetClass: "treasury-bill",
      issuerOrObligor: "United States Treasury",
      riskFactors: ["duration", "liquidity", "custody"],
      liquidityHorizon: "seven-days",
    },
  },
  isReportCandidate: (href) =>
    /USDGO[-_ ]Stablecoin[-_ ]Attestation[-_ ]Report/i.test(decodeUrlish(href)),
  reportDateFromCandidate: anchorageReportDate("USDGO"),
};

interface UsdgoIssuerCrossCheckPayload {
  ok?: boolean;
  data?: Record<string, unknown>;
}

// `data` stays an open record: requireIssuerData fails closed on any unknown
// numeric key, so nothing may be stripped before that check runs.
const UsdgoIssuerCrossCheckPayloadSchema: z.ZodType<UsdgoIssuerCrossCheckPayload> = z.object({
  ok: z.boolean().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});


function parseMillionUsd(value: unknown, label: string): number {
  const parsed = parseDecimalNumber(value);
  if (parsed == null || parsed < 0 || !Number.isFinite(parsed * 1_000_000)) throw new Error(`${ADAPTER_KEY}: invalid issuer ${label}`);
  return parsed * 1_000_000;
}

// Issuer `assets[]` fieldKey -> cross-check value. Unknown or duplicate keys
// fail closed so a new reserve category is never silently dropped.
const ISSUER_ASSET_FIELDS: ReadonlyMap<string, string> = new Map([
  ["buidl_reserves", "buidlUsd"],
  ["brsrv_reserves", "brsrvUsd"],
  ["gs_reserves", "stbxxUsd"],
  ["jpm_reserves", "jltxxUsd"],
  ["usd_reserves", "cashUsd"],
  ["us_bank_treasuries_sma", "treasurySmaUsd"],
]);
const REQUIRED_ISSUER_ASSET_FIELDS = ["buidl_reserves", "gs_reserves", "jpm_reserves", "usd_reserves"];

function requireIssuerData(payload: UsdgoIssuerCrossCheckPayload): Record<string, unknown> {
  if (payload.ok !== true || !payload.data || typeof payload.data !== "object") {
    throw new Error(`${ADAPTER_KEY}: issuer cross-check returned an invalid response`);
  }
  const data = payload.data;
  const knownNumericKeys = new Set(["collateralizationRatio", "backingAssetsM", "circulationSupplyMFormatted"]);
  for (const [key, value] of Object.entries(data)) {
    if (knownNumericKeys.has(key)) continue;
    if (typeof value === "number" || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))) {
      throw new Error(`${ADAPTER_KEY}: issuer cross-check exposed unknown numeric field ${key}`);
    }
  }
  return data;
}

function parseIssuerAssets(assets: unknown): Record<string, number> {
  if (!Array.isArray(assets) || assets.length === 0) throw new Error(`${ADAPTER_KEY}: issuer cross-check assets[] is missing`);
  const values: Record<string, number> = { treasurySmaUsd: 0 };
  const seen = new Set<string>();
  for (const asset of assets) {
    const { fieldKey, amountM } = (asset && typeof asset === "object" ? asset : {}) as { fieldKey?: unknown; amountM?: unknown };
    const valueKey = typeof fieldKey === "string" ? ISSUER_ASSET_FIELDS.get(fieldKey) : undefined;
    if (typeof fieldKey !== "string" || !valueKey || seen.has(fieldKey)) {
      throw new Error(`${ADAPTER_KEY}: issuer cross-check has unknown or duplicate asset ${String(fieldKey)}`);
    }
    seen.add(fieldKey);
    values[valueKey] = parseMillionUsd(amountM, `${fieldKey} amountM`);
  }
  const missing = REQUIRED_ISSUER_ASSET_FIELDS.filter((key) => !seen.has(key));
  if (missing.length > 0) throw new Error(`${ADAPTER_KEY}: issuer cross-check missing assets ${missing.join(",")}`);
  return values;
}

async function readIssuerCrossCheck(
  url: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<{ sourceTimestamp: number; values: Record<string, number>; source: string }> {
  const parsed = parseJsonSchema(
    UsdgoIssuerCrossCheckPayloadSchema,
    await fetchJsonWithRetry<unknown>(url, signal, 8_000, ctx),
    `${ADAPTER_KEY}: issuer cross-check response`,
  );
  const data = requireIssuerData(parsed);
  const assetValues = parseIssuerAssets(data.assets);
  const values = {
    ...assetValues,
    totalReserveUsd: parseMillionUsd(data.backingAssetsM, "backingAssetsM"),
    supplyUsd: parseMillionUsd(data.circulationSupplyMFormatted, "circulationSupplyMFormatted"),
  };
  const componentTotalUsd = Object.values(assetValues).reduce((sum, value) => sum + value, 0);
  if (values.totalReserveUsd <= 0 || values.supplyUsd <= 0 || Math.abs(componentTotalUsd - values.totalReserveUsd) / values.totalReserveUsd > 0.01) {
    throw new Error(`${ADAPTER_KEY}: issuer cross-check components do not reconcile`);
  }
  const sourceTimestamp = Date.parse(String(data.lastUpdated ?? ""));
  if (!Number.isFinite(sourceTimestamp)) throw new Error(`${ADAPTER_KEY}: issuer cross-check timestamp is invalid`);
  return {
    sourceTimestamp: Math.floor(sourceTimestamp / 1_000),
    values,
    source: url,
  };
}

function compareCrossCheck(
  report: { sourceTimestamp: number; values: Record<string, number> },
  crossCheck: { sourceTimestamp: number; values: Record<string, number>; source: string },
): { warning?: LiveReserveWarning; details: Record<string, unknown> } {
  const deltaSec = crossCheck.sourceTimestamp - report.sourceTimestamp;
  const details = {
    source: crossCheck.source,
    sourceTimestamp: crossCheck.sourceTimestamp,
    values: crossCheck.values,
    reportTimestampDeltaSec: deltaSec,
  };
  if (Math.abs(deltaSec) > SAME_PERIOD_CROSS_CHECK_MAX_AGE_SEC) {
    return {
      warning: reserveInfoWarning(
        "usdgo-issuer-cross-check-newer-period",
        "USDGO issuer transparency values were retained as a later-period cross-check; Deloitte's verified report remains authoritative.",
      ),
      details,
    };
  }
  for (const [key, crossValue] of Object.entries(crossCheck.values)) {
    const reportValue = report.values[key];
    if (reportValue == null) throw new Error(`${ADAPTER_KEY}: no report comparator for ${key}`);
    const denominator = Math.max(Math.abs(reportValue), 1);
    if (Math.abs(reportValue - crossValue) / denominator * 100 > CROSS_CHECK_TOLERANCE_PCT) {
      throw new Error(`${ADAPTER_KEY}: issuer cross-check disagrees with Deloitte report for ${key}`);
    }
  }
  return { details };
}

export const fetchUsdgoTransparencyReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params) as
    LiveReserveAdapterParamsByKey["usdgo-transparency"];
  const manifest = getIndependentAssuranceManifest("USDGO");
  const reportValues = {
    buidlUsd: Number(manifest.assets.find((asset) => asset.code === "buidl")?.amount ?? 0),
    stbxxUsd: Number(manifest.assets.find((asset) => asset.code === "stbxx")?.amount ?? 0),
    jltxxUsd: Number(manifest.assets.find((asset) => asset.code === "jltxx")?.amount ?? 0),
    cashUsd: Number(manifest.assets.find((asset) => asset.code === "cash")?.amount ?? 0),
    // The issuer reports its direct Treasury bills as the U.S. Bank Treasuries SMA.
    // The complete November schedule includes no BRSRV; later disclosures never
    // change the composition of that report.
    treasurySmaUsd: Number(manifest.assets.find((asset) => asset.code === "treasury-bills")?.amount ?? 0),
    brsrvUsd: 0,
    totalReserveUsd: Number(manifest.reportedAssetTotal),
    supplyUsd: Number(manifest.reportedLiabilityTotal),
  };
  const reportTimestamp = Date.parse(manifest.reportAsOf);
  if (!Number.isFinite(reportTimestamp)) throw new Error(`${ADAPTER_KEY}: reviewed report timestamp is invalid`);

  const assurancePromise = fetchIndependentAssuranceReserves(
    coin,
    config,
    signal,
    USDGO_INDEPENDENT_ASSURANCE_PROFILE,
    params,
    ctx,
  );
  const crossCheckPromise = readIssuerCrossCheck(params.issuerCrossCheckUrl, signal, ctx).catch((error: unknown) => ({
    error: toErrorMessage(error),
  }));
  const [assurance, crossCheck] = await Promise.all([assurancePromise, crossCheckPromise]);

  const warnings = [...(assurance.warnings ?? [])];
  let issuerCrossCheckDetails: Record<string, unknown> | undefined;
  if ("error" in crossCheck) {
    warnings.push(reserveInfoWarning(
      "usdgo-issuer-cross-check-unavailable",
      `USDGO issuer API cross-check was unavailable; Deloitte's verified report remains authoritative (${crossCheck.error}).`,
    ));
  } else {
    const compared = compareCrossCheck(
      { sourceTimestamp: Math.floor(reportTimestamp / 1_000), values: reportValues },
      crossCheck,
    );
    issuerCrossCheckDetails = compared.details;
    if (compared.warning) warnings.push(compared.warning);
  }

  const reportSurplusUsd = reportValues.totalReserveUsd - reportValues.supplyUsd;
  const metadata = assurance.metadata ?? {};
  const assuranceDetails = metadata.details && typeof metadata.details === "object" ? metadata.details : {};
  const manifestTimestamp = Math.floor(reportTimestamp / 1_000);
  return {
    slices: assurance.slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...metadata,
      sourceTimestamp: manifestTimestamp,
      freshnessMode: "verified" as const,
      unknownExposurePct: 0,
      totalReserveUsd: reportValues.totalReserveUsd,
      totalAssetsUsd: reportValues.totalReserveUsd,
      totalLiabilitiesUsd: reportValues.supplyUsd,
      supplyUsd: reportValues.supplyUsd,
      shareholderEquityUsd: reportSurplusUsd,
      collateralizationRatio: reportValues.totalReserveUsd / reportValues.supplyUsd,
      ...(issuerCrossCheckDetails ? { issuerCrossCheck: issuerCrossCheckDetails } : {}),
      details: {
        ...assuranceDetails,
        authoritativeBasis: "Deloitte examination report; issuer API is cross-check only",
        reportSurplusUsd,
      },
      sourceProvenance: "Deloitte independent examination with exact artifact hash; issuer transparency API is non-authoritative cross-check only.",
    },
  };
};
