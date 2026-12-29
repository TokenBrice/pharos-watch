import { getDepegThresholdBps } from "./depeg-config";
import { DAY_SECONDS } from "./time-constants";

// A live event only recovers after moving materially back inside its trigger
// threshold. This deadband prevents boundary noise from splitting one incident.
export const DEPEG_RECOVERY_THRESHOLD_RATIO = 0.5;

export const DEX_FRESHNESS_SEC = 75 * 60;
export const DEX_PROTOCOL_SOURCE_FRESHNESS_SEC = 35 * 60;
export const DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD = 1_000_000;
// Event creation only: never withhold an observed current price deviation by supply.
export const DEPEG_EVENT_MIN_SUPPLY_USD = 1_000_000;
export const DEPEG_DEX_PROTOCOL_CORROBORATION_MIN = 2;
export const DEPEG_CONFIRMATION_SUPPLY_THRESHOLD = 1_000_000_000;

/**
 * Duration a fresh upstream-dated confirm-required single-source primary must
 * stay inside the recovery band before retiring an uncorroborated open event.
 */
export const DEPEG_SUSTAINED_PRIMARY_RECOVERY_SEC = 24 * 3_600;

/**
 * Mirror 24-hour sustained single-source onset rule for $1M-$500M coins whose
 * primary price stays continuously off peg at >=2% USD / >=3% non-USD with no
 * qualifying $50K+ on-chain DEX pool trading at par.
 */
export const DEPEG_SUSTAINED_SINGLE_SOURCE_ONSET_SEC = 24 * 3_600;
export const DEPEG_SUSTAINED_SINGLE_SOURCE_THRESHOLD_BPS = 200;
export const DEPEG_SUSTAINED_SINGLE_SOURCE_THRESHOLD_BPS_NON_USD = 300;
export const DEPEG_SUSTAINED_SINGLE_SOURCE_MAX_SUPPLY_USD = 500_000_000;
export const DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD = 50_000;

/** Returns the 24h sustained single-source onset threshold (bps): 200 USD / 300 non-USD. */
export function getDepegSustainedSingleSourceThresholdBps(pegType: string | undefined): number {
  return pegType === "peggedUSD"
    ? DEPEG_SUSTAINED_SINGLE_SOURCE_THRESHOLD_BPS
    : DEPEG_SUSTAINED_SINGLE_SOURCE_THRESHOLD_BPS_NON_USD;
}

export const DEPEG_PENDING_MIN_AGE_SEC = 900;
/** Allow two minutes of start jitter for consecutive quarter-hour observations. */
export const DEPEG_PENDING_SLOT_MIN_SEC = DEPEG_PENDING_MIN_AGE_SEC - 120;
export const DEPEG_PENDING_EXPIRY_SEC = 2700;
// Same-direction primary evidence or an unavailable/circuit-open confirmer may
// keep a candidate pending to the extended limit; extreme moves get the final one.
export const DEPEG_PENDING_EXTENDED_EXPIRY_SEC = DEPEG_PENDING_EXPIRY_SEC * 3;
export const DEPEG_PENDING_SEVERE_EXPIRY_SEC = DEPEG_PENDING_EXPIRY_SEC * 4;
export const DEPEG_SECONDARY_THRESHOLD_RATIO = 1;

/** Returns the recovery-band ceiling (bps) for a pegType string (50 USD / 75 non-USD). */
export function getDepegRecoveryThresholdBps(pegType: string | undefined): number {
  return Math.round(getDepegThresholdBps(pegType) * DEPEG_RECOVERY_THRESHOLD_RATIO);
}

/** Returns the recovery-band ceiling (bps) for a pegCurrency code (50 USD / 75 non-USD). */
export function getDepegRecoveryThresholdBpsForPegCurrency(pegCurrency: string | undefined): number {
  return getDepegRecoveryThresholdBps(pegCurrency === "USD" ? "peggedUSD" : undefined);
}

/** Open incidents older than 30 days classify as long-running unless re-escalated. */
export const DEPEG_LONG_RUNNING_AGE_DAYS = 30;
export const DEPEG_LONG_RUNNING_AGE_SEC = DEPEG_LONG_RUNNING_AGE_DAYS * DAY_SECONDS;

/**
 * Upward-ratcheting re-escalation step for long-running (>30d) incidents:
 * clamp(250 bps, 1500 bps, round(anchor * 25%)).
 * Capping at 1500 bps keeps downside anchors under 8500 bps reachable below 10000 bps.
 */
export const DEPEG_REESCALATION_MIN_STEP_BPS = 250;
export const DEPEG_REESCALATION_MAX_STEP_BPS = 1500;
export const DEPEG_REESCALATION_STEP_RATIO = 0.25;

/** Duration a confirmed re-escalated >30d incident remains promoted in the Recent bucket. */
export const DEPEG_REESCALATION_WINDOW_DAYS = 7;
export const DEPEG_REESCALATION_WINDOW_SEC = DEPEG_REESCALATION_WINDOW_DAYS * DAY_SECONDS;

/**
 * Minimum separation between two consecutive trusted qualifying observations
 * required to confirm a re-escalation (prevents single-tick wick spam).
 */
export const DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC = DEPEG_PENDING_MIN_AGE_SEC;

/**
 * Shared DDR canonical-incident reopen merge window and sealed-tail regime-split
 * thresholds (re-exported by `worker/src/lib/depeg-resolver-incident-store.ts`).
 */
export const DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC = 6 * 3600;
export const DDR_SEALED_TAIL_REGIME_ESCALATION_MIN_PEAK_BPS_V1 = 1_000;
export const DDR_SEALED_TAIL_REGIME_ESCALATION_MULTIPLIER_V1 = 4;

/** Compute the bounded upward-ratcheting re-escalation step (bps) for an anchor magnitude. */
export function computeReescalationStepBps(anchorBps: number): number {
  const absAnchor = Number.isFinite(anchorBps) ? Math.abs(anchorBps) : 0;
  return Math.min(
    DEPEG_REESCALATION_MAX_STEP_BPS,
    Math.max(DEPEG_REESCALATION_MIN_STEP_BPS, Math.round(absAnchor * DEPEG_REESCALATION_STEP_RATIO)),
  );
}
