import { z } from "zod";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { AdapterContext, AdapterResult } from "./types";
import {
  fetchJsonWithRetry,
  htmlLayoutChangedError,
  requireJsonInput,
  verifiedFreshnessMetadata,
} from "./helpers";

/** The issuer's transparency dashboard API (`NEXT_PUBLIC_TRANSPARENCY_API_URL` in the
 *  app.axis.to client bundle) publishes the exact `initialDashboard` payload the
 *  transparency page embeds server-side. The HTML page itself geo-restricts
 *  non-issuer regions to a "Not available in your region" shell (observed for
 *  Worker egress since 2026-10-30), so the JSON API is the machine-readable
 *  reviewed feed. `reserves_period=max` keeps the dated history the accounting
 *  reconciliation reads. */
export const AXIS_TRANSPARENCY_API_URL = "https://transparency-api.axis.to/dashboard?reserves_period=max&performance_period=max";
const KEY = "axis-issuer-classes";
// eslint-disable-next-line security/detect-unsafe-regex -- anchored fixed-width ISO-8601 shape; every group has a fixed or bounded width, so no ambiguous backtracking path.
const ISO_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** The issuer publishes asset-class values and the whole-book total. Category sums and the
 *  same-day timeline point are dollar roundings of one accounting point, not a second book;
 *  $1 or 0.01% (whichever is looser) absorbs that rounding without admitting a missing class. */
const TOTAL_ABSOLUTE_TOLERANCE_USD = 1;
const TOTAL_RELATIVE_TOLERANCE = 0.0001;
/** Published percentages carry two decimals; a legitimate rounding of ~0.005 points must pass. */
const PERCENT_TOLERANCE = 0.01;

/** The five issuer categories are reviewed identities, not labels read from the payload. Any
 *  addition, removal or rename is a source-shape change until the classification review
 *  admits it, so the parser fails closed instead of publishing an unreviewed class. */
const CLASS_IDS = ["cash_fiat", "stablecoins", "liquid_hedge", "staked_lst", "tbill_rwa"] as const;
type AxisClassId = (typeof CLASS_IDS)[number];

/** Classification metadata is owned by the reviewed sidecar
 *  (`shared/data/stablecoins/domains/reserves/usdx-axis.json`); these rows mirror it so the
 *  published live weights and the reviewed classes cannot drift apart silently. */
const CLASSIFICATION: Record<AxisClassId, Omit<ReserveSlice, "pct">> = {
  cash_fiat: {
    sourceKey: "axis:transparency:asset-class:cash_fiat",
    name: "Fiat cash and FX balances",
    risk: "medium",
    assetClass: "cash",
    issuerOrObligor: "Axis bank, venue and settlement-account counterparties for USD, EUR, JPY, TRY, GBP, HKD, SGD and other approved currencies",
    riskFactors: ["market", "credit", "counterparty", "custody", "legal"],
    liquidityHorizon: "unknown",
  },
  stablecoins: {
    sourceKey: "axis:transparency:asset-class:stablecoins",
    name: "Stablecoins and settlement tokens",
    risk: "medium",
    assetClass: "stablecoin",
    issuerOrObligor: "Approved fiat-backed stablecoin issuers and Axis settlement venues; constituent weights undisclosed",
    riskFactors: ["credit", "counterparty", "custody", "liquidity", "legal"],
    liquidityHorizon: "unknown",
  },
  liquid_hedge: {
    sourceKey: "axis:transparency:asset-class:liquid_hedge",
    name: "Liquid hedge inventory",
    risk: "high",
    assetClass: "other",
    issuerOrObligor: "Axis trading venues and instrument issuers for BTC, ETH, SOL, xNVDA and other approved liquid inventory",
    riskFactors: ["market", "basis", "counterparty", "custody", "liquidity", "concentration"],
    liquidityHorizon: "unknown",
  },
  staked_lst: {
    sourceKey: "axis:transparency:asset-class:staked_lst",
    name: "Yield-bearing and staked collateral",
    risk: "high",
    assetClass: "protocol-position",
    issuerOrObligor: "stETH, bnSOL and approved yield-bearing or staked instrument providers; constituent weights undisclosed",
    riskFactors: ["market", "basis", "smart-contract", "counterparty", "custody", "liquidity"],
    liquidityHorizon: "unknown",
  },
  tbill_rwa: {
    sourceKey: "axis:transparency:asset-class:tbill_rwa",
    name: "Tokenized Treasuries and reserve-backed cash equivalents",
    risk: "medium",
    assetClass: "other",
    issuerOrObligor: "USYC, USDG and approved short-duration Treasury or reserve-backed instrument issuers; constituent weights undisclosed",
    riskFactors: ["credit", "duration", "counterparty", "custody", "liquidity", "legal"],
    liquidityHorizon: "unknown",
  },
};

/** The issuer marks assets it cannot classify. They stay inside the liquid-hedge category, so
 *  publishing them as one keyed residual keeps the unclassified share visible as one question
 *  instead of hiding it in a category or exploding it across the five reviewed classes. */
const UNCLASSIFIED_RESIDUAL_SOURCE_KEY = "axis:transparency:unclassified-residual";
const UNCLASSIFIED_RESIDUAL_NAME = "Unclassified liquid hedge inventory";

const AxisClassUnclassifiedSchema = z.object({
  gross_usd: z.number().finite().nonnegative(),
  asset_count: z.number().int().nonnegative(),
  percent_of_class: z.number().finite().nonnegative(),
}).passthrough();

const AxisAssetClassSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  value: z.number().finite().positive(),
  percent: z.number().finite().nonnegative(),
  asset_count: z.number().int().nonnegative(),
  unclassified: AxisClassUnclassifiedSchema,
}).passthrough();

const AxisDashboardSchema = z.object({
  overview: z.object({
    last_updated: z.string().min(1),
    total_reserves: z.object({ value: z.number().finite().positive() }).passthrough(),
    usdx_total_supply: z.number().finite().positive(),
    collateralization_ratio: z.number().finite().positive(),
  }).passthrough(),
  dashboard_details: z.object({
    asset_classes: z.object({
      total: z.number().finite().positive(),
      breakdown: z.array(AxisAssetClassSchema).min(1),
      unclassified: z.object({
        percent: z.number().finite().nonnegative(),
        gross_usd: z.number().finite().nonnegative(),
        asset_count: z.number().int().nonnegative(),
      }).passthrough(),
    }).passthrough(),
  }).passthrough(),
  reserves_history: z.object({
    data: z.array(z.object({
      value: z.number().finite().nonnegative(),
      timestamp: z.string().min(1),
    }).passthrough()).min(1),
  }).passthrough(),
}).passthrough();

type AxisDashboard = z.output<typeof AxisDashboardSchema>;

function parseDashboard(raw: unknown): AxisDashboard {
  try {
    return AxisDashboardSchema.parse(raw);
  } catch (error) {
    throw htmlLayoutChangedError(KEY, `asset-composition payload is not the reviewed shape: ${toErrorMessage(error)}`);
  }
}

function requireClose(actual: number, expected: number, tolerance: number, detail: string): void {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
    throw htmlLayoutChangedError(KEY, detail);
  }
}

function reconcileLatestAccountingPoint(
  dashboard: AxisDashboard,
  overviewTimestamp: number,
  nowSec: number,
  maxAccountingLagSec: number,
  tolerance: number,
) {
  const points = dashboard.reserves_history.data.map((point) => {
    const time = parseIsoDateOrUtcInstantSec(point.timestamp);
    if (!Number.isFinite(time)) throw htmlLayoutChangedError(KEY, "reserves history has an invalid accounting timestamp");
    return { timestamp: point.timestamp, value: point.value, time };
  });
  const latest = points.reduce((left, right) => left.time > right.time ? left : right);
  const overviewDay = new Date(overviewTimestamp * 1000).toISOString().slice(0, 10);
  const accountingDay = new Date(latest.time * 1000).toISOString().slice(0, 10);
  if (latest.time > overviewTimestamp + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC || accountingDay > overviewDay) {
    throw htmlLayoutChangedError(KEY, "reserves history accounting point is ahead of overview.last_updated");
  }
  if (latest.time > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
    throw htmlLayoutChangedError(KEY, "reserves history accounting point is ahead of the run clock beyond the allowed skew");
  }
  const sameDay = accountingDay === overviewDay;
  if (!sameDay && Math.max(nowSec, overviewTimestamp) - latest.time > maxAccountingLagSec) {
    throw htmlLayoutChangedError(KEY, `reserves history accounting point exceeds the ${maxAccountingLagSec}-second lag budget`);
  }
  const classTotal = dashboard.dashboard_details.asset_classes.total;
  const overviewTotal = dashboard.overview.total_reserves.value;
  requireClose(overviewTotal, classTotal, tolerance,
    "overview total reserves differ from the asset-class total");
  // A newer overview can republish the earlier book. Require an exact match
  // for that join and age the result from the accounting point itself.
  for (const point of points) {
    if (point.time !== latest.time) continue;
    requireClose(point.value, sameDay ? classTotal : overviewTotal, sameDay ? tolerance : 0,
      `the ${accountingDay} timeline point does not match the asset-class total`);
  }
  return { sourceTimestamp: Math.floor(sameDay ? overviewTimestamp : latest.time), accountingPointTimestamp: latest.timestamp };
}

function readSourceTimestamp(lastUpdated: string, nowSec: number): number {
  if (!ISO_DATETIME_PATTERN.test(lastUpdated)) {
    throw htmlLayoutChangedError(KEY, "overview.last_updated is not an ISO datetime");
  }
  const milliseconds = Date.parse(lastUpdated);
  if (!Number.isFinite(milliseconds)) {
    throw htmlLayoutChangedError(KEY, "overview.last_updated is not a valid calendar instant");
  }
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
    throw htmlLayoutChangedError(KEY, "overview.last_updated is beyond the source-clock skew allowance");
  }
  return milliseconds / 1000;
}

export function adaptAxisIssuerClasses(payload: unknown, nowSec: number, maxAccountingLagSec = DASHBOARD_SOURCE_MAX_AGE_SEC): AdapterResult {
  const dashboard = parseDashboard(payload);
  const { overview, dashboard_details: details } = dashboard;
  const classes = details.asset_classes;
  const total = classes.total;
  if (!Number.isFinite(nowSec)) throw new Error(`${KEY}: adapter clock is not finite`);
  const overviewTimestamp = readSourceTimestamp(overview.last_updated, nowSec);
  const totalTolerance = Math.max(TOTAL_ABSOLUTE_TOLERANCE_USD, total * TOTAL_RELATIVE_TOLERANCE);

  const { sourceTimestamp, accountingPointTimestamp } = reconcileLatestAccountingPoint(
    dashboard, overviewTimestamp, nowSec, maxAccountingLagSec, totalTolerance,
  );

  const byId = new Map<string, z.output<typeof AxisAssetClassSchema>>();
  for (const row of classes.breakdown) {
    if (!(CLASS_IDS as readonly string[]).includes(row.id) || byId.has(row.id)) {
      throw htmlLayoutChangedError(KEY, `unreviewed or duplicate asset-class identity ${row.id}`);
    }
    byId.set(row.id, row);
  }
  if (byId.size !== CLASS_IDS.length) {
    throw htmlLayoutChangedError(KEY, `expected the five reviewed asset-class identities, found ${byId.size}`);
  }
  const rows = CLASS_IDS.map((id) => byId.get(id)!);
  const sum = rows.reduce((value, row) => value + row.value, 0);
  if (Math.abs(sum - total) > totalTolerance) {
    throw htmlLayoutChangedError(KEY, "asset-class values do not sum to the published total");
  }

  let unclassifiedGross = 0;
  for (const row of rows) {
    requireClose(row.percent, row.value / total * 100, PERCENT_TOLERANCE, `published percent for ${row.id} is inconsistent`);
    if (!(row.unclassified.gross_usd <= row.value)) {
      throw htmlLayoutChangedError(KEY, `unclassified amount exceeds the ${row.id} category value`);
    }
    if (row.id !== "liquid_hedge" && row.unclassified.gross_usd !== 0) {
      throw htmlLayoutChangedError(KEY, `${row.id} publishes an unreviewed unclassified portion`);
    }
    requireClose(
      row.unclassified.percent_of_class,
      row.value > 0 ? row.unclassified.gross_usd / row.value * 100 : 0,
      PERCENT_TOLERANCE,
      `unclassified percent for ${row.id} is inconsistent`,
    );
    unclassifiedGross += row.unclassified.gross_usd;
  }
  requireClose(classes.unclassified.gross_usd, unclassifiedGross, TOTAL_ABSOLUTE_TOLERANCE_USD,
    "whole-book unclassified amount differs from the category amounts");
  requireClose(classes.unclassified.percent, unclassifiedGross / total * 100, PERCENT_TOLERANCE,
    "whole-book unclassified percent is inconsistent");
  requireClose(overview.collateralization_ratio, total / overview.usdx_total_supply * 100, PERCENT_TOLERANCE,
    "reported collateralization ratio does not reconcile to reserves and supply");

  const slices: ReserveSlice[] = rows.map((row) => {
    const unclassified = row.id === "liquid_hedge" ? row.unclassified.gross_usd : 0;
    return {
      ...CLASSIFICATION[row.id as AxisClassId],
      pct: (row.value - unclassified) / total * 100,
    };
  });
  const residualPct = unclassifiedGross / total * 100;
  if (unclassifiedGross > 0) {
    slices.push({
      sourceKey: UNCLASSIFIED_RESIDUAL_SOURCE_KEY,
      name: UNCLASSIFIED_RESIDUAL_NAME,
      pct: residualPct,
      risk: "high",
      assetClass: "other",
      unclassifiedResidual: true,
      residualReason: "insufficient-evidence",
    });
  }

  return {
    slices,
    metadata: {
      ...verifiedFreshnessMetadata(sourceTimestamp),
      totalReserveUsd: total,
      supplyUsd: overview.usdx_total_supply,
      collateralizationRatio: total / overview.usdx_total_supply,
      unknownExposurePct: residualPct,
      details: {
        sourceUrl: AXIS_TRANSPARENCY_API_URL,
        lastUpdated: overview.last_updated,
        accountingPointTimestamp,
        classCount: rows.length,
        classSumUsd: sum,
        unclassifiedGrossUsd: unclassifiedGross,
        unclassifiedSharePct: residualPct,
        unclassifiedAssetCount: classes.unclassified.asset_count,
        unclassifiedAssetOfClassPct: rows.find((row) => row.id === "liquid_hedge")?.unclassified.percent_of_class ?? null,
        compositionBasis: "issuer asset-class categories; constituents, venues and obligors are not itemized",
        unclassifiedResidualSourceKey: unclassifiedGross > 0 ? UNCLASSIFIED_RESIDUAL_SOURCE_KEY : null,
      },
    },
  };
}

export async function fetchAxisIssuerClassesReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const input = requireJsonInput(config.inputs.primary, KEY);
  if (
    coin.id !== "usdx-axis" ||
    input.url !== AXIS_TRANSPARENCY_API_URL ||
    (config.params != null && Object.keys(config.params).length > 0)
  ) {
    throw new Error(`${KEY}: unexpected coin, input URL or params`);
  }
  const payload = await fetchJsonWithRetry<unknown>(input.url, signal, 15_000, ctx);
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAccountingLagSec = Math.min(config.scoring?.maxSourceAgeSec ?? Infinity, DASHBOARD_SOURCE_MAX_AGE_SEC);
  return adaptAxisIssuerClasses(payload, nowSec, maxAccountingLagSec);
}
