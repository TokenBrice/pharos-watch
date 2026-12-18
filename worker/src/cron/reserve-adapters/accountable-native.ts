import { z } from "zod";
import type { NativeReserveQuantityBasis } from "@shared/types/live-reserve-core";
import { accountableInstant } from "../../lib/live-reserves/accountable-evidence";
import type { AccountableData, AccountableParams } from "./accountable-types";
import { buildCoverageShortfallWarnings, slicesFromValues, summarizeSourceTimestampsRequiringCoverage } from "./helpers";
import type { AdapterResult } from "./types";

export const BRIX_PROFILE = {
  coinId: "itry-brix",
  basis: {
    reserveUnit: { kind: "currency", unit: "TRY" },
    supplyToken: "iTRY",
    nominalValuePerToken: 1,
    reviewedAt: "2026-12-18",
    evidenceRef: "https://docs.brix.money/itry/price-stability.md",
  } satisfies NativeReserveQuantityBasis,
} as const;

// Only the native value fields are measured here. Neither dashboard fx field has a valuation clock.
const nativeTotal = z.object({ value: z.number().positive() });
const BrixBook = z.object({
  collateralization: z.number().positive(),
  nav_time: z.iso.datetime(),
  dlf_nav_check: z.object({ complete: z.literal(true), date: z.iso.date() }),
  reserves: z.object({
    currency: z.literal(BRIX_PROFILE.basis.reserveUnit.unit),
    verifiability: z.union([z.literal("100"), z.literal(100)]),
    interval: z.literal("live"),
    total_reserves: nativeTotal,
    total_supply: nativeTotal,
    tokens_split: z.object({ iTry: z.number().positive() }),
    reserves_split: z.array(z.object({ name: z.string().min(1), value: z.number().positive() })).min(1),
    inventory: z.undefined().optional(),
    pol: z.undefined().optional(),
  }),
});

export function adaptBrixDashboard(data: AccountableData, params: AccountableParams): AdapterResult {
  if (params.bucket !== "reserves_split" || params.layout === "asset-breakdown" || params.accountingMode
    || params.totalReservesExcludeBuckets?.length || params.coinIdMap || params.depTypeMap) {
    throw new Error("Accountable iTRY requires an unmodified custody-location split");
  }
  const book = BrixBook.safeParse(data);
  if (!book.success) {
    throw new Error(`Accountable iTRY invalid native book at ${book.error.issues[0]?.path.join(".")}`);
  }
  const { reserves, nav_time: navTime, dlf_nav_check: navCheck, collateralization } = book.data;
  const clocks = summarizeSourceTimestampsRequiringCoverage([accountableInstant(data.ts), navTime]);
  if (clocks.untimestampedCount || clocks.sourceTimestamp == null || clocks.latestSourceTimestamp == null
    || navCheck.date !== navTime.slice(0, 10)) {
    throw new Error("Accountable iTRY invalid dashboard or DLF NAV clock");
  }

  const totalReserveQuantity = reserves.total_reserves.value;
  const supplyTokens = reserves.total_supply.value;
  const grossRatio = totalReserveQuantity / (supplyTokens * BRIX_PROFILE.basis.nominalValuePerToken);
  const locations = reserves.reserves_split;
  // The two independently rounded locations may differ from the headline by one kurus.
  const cents = (value: number) => Math.round(value * 100);
  const sum = locations.reduce((total, row) => total + cents(row.value), 0);
  if (!Number.isSafeInteger(sum) || Math.abs(sum - cents(totalReserveQuantity)) > 1
    || new Set(locations.map((row) => row.name)).size !== locations.length
    || Math.abs(reserves.tokens_split.iTry - supplyTokens) > 0.01
    || !Number.isFinite(grossRatio) || Math.abs(grossRatio - collateralization) > 1e-6) {
    throw new Error("Accountable iTRY custody locations, supply or gross coverage do not reconcile");
  }

  const { riskMap = {}, renameMap = {}, sourceKeyMap = {} } = params;
  const slices = slicesFromValues(locations.map(({ name, value }) => {
    const risk = riskMap[name];
    const label = renameMap[name];
    const sourceKey = sourceKeyMap[name];
    if (!risk || !label || !sourceKey || !Object.hasOwn(riskMap, name)) {
      throw new Error("Accountable iTRY unreviewed custody location");
    }
    return { name: label, risk, sourceKey, value };
  }));
  const warnings = buildCoverageShortfallWarnings({
    code: "reserve-undercollateralized",
    coverageRatio: grossRatio,
    thresholdRatio: 1,
    message: (pct) => `Accountable iTRY reports ${pct}% nominal TRY coverage`,
  });
  return {
    slices,
    ...(warnings.length ? { warnings } : {}),
    metadata: {
      bucket: params.bucket,
      layout: "reserves-types",
      breakdownCount: locations.length,
      mappedBucketCount: locations.length,
      interval: reserves.interval,
      verifiability: reserves.verifiability,
      nativeQuantityBasis: BRIX_PROFILE.basis,
      totalReserveQuantity,
      supplyTokens,
      // The store requires this unit-neutral scalar for every Accountable headline book.
      totalReserves: totalReserveQuantity,
      accountableBookBasis: "headline-scalar",
      collateralization,
      collateralizationBasis: "gross",
      collateralizationRatio: grossRatio,
      collateralizationReconciliation: { basis: "gross", reportedRatio: collateralization, supplyTokens, totalReserveQuantity, grossRatio },
      dashboardTimestamp: data.ts,
      navTime,
      freshnessMode: "verified",
      sourceTimestamp: clocks.sourceTimestamp,
      newestSourceTimestamp: clocks.latestSourceTimestamp,
    },
  };
}
