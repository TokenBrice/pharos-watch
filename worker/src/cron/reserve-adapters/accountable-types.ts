import { z } from "zod";
import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";

const AccountableTimelinePointSchema = z.object({
  ts: z.unknown().optional(),
  reserves: z.unknown().optional(),
});

const AccountableReservesSchema = z.object({
  currency: z.string().optional(),
  tokens_split: z.unknown().optional(),
  interval: z.string().optional(),
  verifiability: z.union([z.string(), z.number()]).optional(),
  total_reserves: z.unknown().optional(),
  total_supply: z.unknown().optional(),
  inventory: z.unknown().optional(),
  pol: z.unknown().optional(),
  type: z.record(z.string(), z.unknown()).nullish(),
  reserves_split: z.unknown().optional(),
  deployment: z.record(z.string(), z.unknown()).nullish(),
  type_split: z.record(z.string(), z.unknown()).nullish(),
  stablecoin_split: z.record(z.string(), z.unknown()).nullish(),
  exposure_split: z.record(z.string(), z.unknown()).nullish(),
  exposure_split_ts: z.unknown().optional(),
  protocol_split: z.record(z.string(), z.unknown()).nullish(),
  nested_split: z.record(z.string(), z.unknown()).nullish(),
  timeline: z.array(AccountableTimelinePointSchema).optional(),
});

/** Envelope of the Accountable dashboard. Bucket values stay `unknown` because
 *  `requireAccountableBucketValue` parses each reviewed bucket shape itself. */
export const AccountableDashboardResponseSchema = z.object({
  res: z.string(),
  currency: z.string().optional(),
  data: z.object({
    currency: z.string().optional(),
    nav_time: z.unknown().optional(),
    dlf_nav_check: z.unknown().optional(),
    collateralization: z.union([z.number(), z.string()]).nullish(),
    ts: z.union([z.string(), z.number()]).optional(),
    reserves: AccountableReservesSchema.optional(),
    /** Root-level category breakdown used by the `asset-breakdown` layout. Each key is a
     *  strategy/custody category whose value is an object whose nested entries sum to the
     *  category's USD value (e.g. Tori's four categories). */
    assetBreakdown: z.record(z.string(), z.unknown()).nullish(),
  }).optional(),
});
export type AccountableDashboardResponse = z.output<typeof AccountableDashboardResponseSchema>;

export type AccountableParams = LiveReserveAdapterParamsByKey["accountable"];
export type AccountableData = NonNullable<AccountableDashboardResponse["data"]>;
export type AccountableReserves = z.output<typeof AccountableReservesSchema>;
