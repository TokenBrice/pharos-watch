

/** Days of stress_signal_history examined before each backtest anchor's onset. */
export const BACKTEST_LOOKBACK_DAYS = 14;
export interface BacktestAnchor {
  /** Stablecoin ID (matches depeg_events.stablecoin_id). */
  stablecoinId: string;
  /** Unix seconds: canonical "onset" timestamp. */
  onsetAt: number;
  /** Unix seconds: canonical "resolved" timestamp (null = never fully resolved). */
  resolvedAt: number | null;
  /** Peak absolute bps reached. */
  peakAbsBps: number;
  /** One-line description used in reports. */
  description: string;
  /** Short operator note describing how the timestamp/peak was verified. */
  verificationNote: string;
  /** Public source URLs or API URLs used for verification. */
  sourceUrls: readonly string[];
}

export interface BacktestNegativeControl {
  stablecoinId: string;
  windowStart: number;
  windowEnd: number;
  description: string;
  verificationNote: string;
  sourceUrls: readonly string[];
}

/**
 * Curated set of reference depeg events used for backtest precision / recall.
 * Each anchor must be independently verifiable against the depeg_events table
 * at https://api.pharos.watch/api/depeg-events?stablecoin=<id>.
 *
 * Scope: only DEWS-era events whose full pre-onset lookback window sits inside
 * stress_signal_history are included, so every anchor can actually be scored.
 * The table starts at the DEWS v4.0 launch (2026-03-01), so an onset needs its
 * whole lookback after that date. Pre-DEWS events (USDC SVB 2023, historical
 * USDT stress) remain relevant history but cannot score precision/recall
 * without DEWS coverage.
 *
 * Since DEWS v6.60 a stored row counts only with a recorded generation clock
 * (`observed_at`, migration 0325) at or before the onset. Rows sealed before
 * 0325 keep an unknown clock, so these pre-0325 anchors are reported partial or
 * unavailable rather than scored.
 *
 * Keep the list small (< 15). Only include events with a clear onset,
 * resolution, and >= 200 bps peak magnitude — noisy micro-depegs belong in
 * the live pipeline, not the backtest fixture.
 */
export const DEWS_HISTORY_START_SEC = 1_772_323_200; // 2026-03-01T00:00:00Z
/**
 * UTC day on which the clock-writing Worker went live (0325 activated at
 * 2026-12-04T20:26:57Z). A NULL clock on an earlier day never existed; from this
 * day on it may be a rollback reset, so its origin is unknown.
 */
export const DEWS_CLOCKED_HISTORY_START_SEC = 1_796_342_400; // 2026-12-04T00:00:00Z
/** First UTC day of DEWS v6.63: from this day on a row without its 0331 summary is a gap. */
export const DEWS_DAILY_SUMMARY_START_SEC = 1_798_416_000; // 2026-12-28T00:00:00Z

/** Which clock evidence can exist for a window: none, a date only, or recorded clocks. */
export type BacktestEra = "pre-dews" | "pre-0325" | "post-0325";

export function backtestEra(windowStart: number, windowEnd: number): BacktestEra {
  if (windowEnd < DEWS_HISTORY_START_SEC) return "pre-dews";
  return windowStart < DEWS_CLOCKED_HISTORY_START_SEC ? "pre-0325" : "post-0325";
}

export const BACKTEST_ANCHORS: readonly BacktestAnchor[] = Object.freeze([
  {
    stablecoinId: "uty-xsy",
    onsetAt: 1775963092, // 2026-04-12 03:04:52 UTC
    resolvedAt: 1775981076, // 2026-04-12 08:04:36 UTC
    peakAbsBps: 287,
    description: "UTY mid-April upward deviation (+287 bps)",
    verificationNote: "Verified against live Pharos /api/depeg-events row on 2026-04-18.",
    sourceUrls: ["https://api.pharos.watch/api/depeg-events?stablecoin=uty-xsy&limit=100"],
  },
  {
    stablecoinId: "meusd-mezo",
    onsetAt: 1776124175, // 2026-04-13 23:49:35 UTC
    resolvedAt: 1776281649, // 2026-04-15 19:34:09 UTC
    peakAbsBps: 591,
    description: "MEUSD April sustained depeg (+591 bps)",
    verificationNote: "Verified against live Pharos /api/depeg-events row on 2026-04-18.",
    sourceUrls: ["https://api.pharos.watch/api/depeg-events?stablecoin=meusd-mezo&limit=100"],
  },
]);

/**
 * Frozen calm cohort. Members are large, liquid coins chosen by the absence of any
 * `depeg_events` row overlapping the window or the 14 days before it, never by
 * their DEWS score. A changed member or window needs a new version.
 */
export const BACKTEST_NEGATIVE_CONTROL_COHORT = "post-0325-calm-v1";

export const BACKTEST_NEGATIVE_CONTROLS: readonly BacktestNegativeControl[] = Object.freeze(
  ["usdt-tether", "usdc-circle", "dai-makerdao", "pyusd-paypal", "usds-sky", "eurc-circle"].map((stablecoinId) => ({
    stablecoinId,
    windowStart: 1_796_515_200, // 2026-12-06T00:00:00Z
    windowEnd: 1_797_724_800, // 2026-12-20T00:00:00Z
    description: "Calm window after the generation clock went live",
    verificationNote:
      "Verified on 2026-12-25 against a production D1 extract: no overlapping depeg event since 2026-11-22 and 14 of 14 daily rows with an in-day clock.",
    sourceUrls: [`https://api.pharos.watch/api/depeg-events?stablecoin=${stablecoinId}&limit=100`],
  })),
);
