import { z } from "zod";

/**
 * Canonical membership list for {@link TelegramAlertType}, ordered to match the
 * positional `alert_*`/`global_alert_*` columns in `telegram_subscribers`.
 * Use for iteration and membership checks; order-significant routing arrays
 * (e.g. ALERT_TYPE_PRIORITY) intentionally keep their own ordering.
 */
export const TELEGRAM_ALERT_TYPES = ["dews", "depeg", "safety", "launch", "reserve", "freeze"] as const;
export const TelegramAlertTypeSchema = z.enum(TELEGRAM_ALERT_TYPES);
/** The alert categories tracked by the Telegram dispatcher. */
export type TelegramAlertType = z.output<typeof TelegramAlertTypeSchema>;

/**
 * Families retired as per-user alerts. Their D1 columns stay (dropped in a
 * later coordinated rollout) and keep their place in TELEGRAM_ALERT_TYPES so
 * column order and encoded callback masks are stable, but live paths neither
 * detect, read nor write them. Launches go to the weekly channel digest.
 */
export const TELEGRAM_RETIRED_ALERT_TYPES = ["launch"] as const;
export type TelegramRetiredAlertType = (typeof TELEGRAM_RETIRED_ALERT_TYPES)[number];
export type TelegramLiveAlertType = Exclude<TelegramAlertType, TelegramRetiredAlertType>;

/** Preference values only; DEWS band classification remains owned by classification/risk. */
export const TELEGRAM_DEWS_BANDS = ["ALERT", "WARNING", "DANGER"] as const;
export const TELEGRAM_SAFETY_MODES = ["all", "downgrade-only", "upgrade-only"] as const;
export const TELEGRAM_DEPEG_STEPS = [100, 250, 500] as const;
export const TelegramDewsBandSchema = z.enum(TELEGRAM_DEWS_BANDS);
export const TelegramSafetyModeSchema = z.enum(TELEGRAM_SAFETY_MODES);
export const TelegramDepegStepBpsSchema = z.union(TELEGRAM_DEPEG_STEPS.map((step) => z.literal(step)));
export type TelegramDewsBand = z.output<typeof TelegramDewsBandSchema>;
export type TelegramSafetyMode = z.output<typeof TelegramSafetyModeSchema>;
export type TelegramDepegStepBps = z.output<typeof TelegramDepegStepBpsSchema>;
