import { escapeHtml } from "@shared/lib/markup-escape";
import { sendToChat, type TelegramCreds } from "../telegram/delivery/telegram";

/** Operator-alert surface for sentinel sources, which may not import Telegram delivery directly. */
export { escapeHtml as escapeOperatorAlertHtml };
export type OperatorTelegramCreds = TelegramCreds;

export type CronSentinelRuleSource =
  | "freshness"
  | "digest-publication"
  | "duration"
  | "turnover"
  | "reserve-post-sync"
  | "growth"
  | "supply-reconciliation"
  | "repair-debt";

/**
 * Rule ids per watchdog source, published in `cron_runs.metadata` so an
 * operator can map a degraded sentinel run to the watchdog that raised it.
 *
 * The conditions are documentation, not configuration — each watchdog owns its
 * own thresholds, cooldowns and sustain windows in code:
 * - `freshness`: `producer-stale` (producer age exceeds its consumer policy),
 *   `detail-write-failure` (a fresh detail cache write-failure marker exists),
 *   `dependency-recovery-lag` (DEX liquidity recovered but DEWS is still stale),
 *   `safety-publication-held` (the Safety Score publication is held),
 *   `fx-source-stale` (the FX cache's worst per-peg source is stale),
 *   `fx-cached-fallback` (FX rates are republished from cache),
 *   `openexchange-rates-quota-limited` (OXR returned HTTP 429/403 and no
 *   later success has recovered it), `fx-regime-shift-confirmed` and
 *   `fx-reference-regression` (published FX generation events),
 *   `reference-admission-outage` (a real-time FX or metal currency with active
 *   non-NAV coins has had no admitted reference for two open-session hours),
 *   `tier1-pricing-circuit-open` (ops-only: any tier-1 pricing circuit stays
 *   open for two consecutive producer cycles, independent of the public 3-group
 *   quorum), `pricing-review-expiry` (full-registry scan of price-gap reviews
 *   and market-hours calendars for 48h reminders or expired entries),
 *   `daily-lane-completion` (a daily cache lane missed its slot) and the
 *   supply-integrity family: `supply-value-drift`,
 *   `supply-availability`, `supply-carry`, `supply-snapshot-overdue`,
 *   `supply-snapshot-partial`, `supply-charts-history` (two-run confirmed
 *   findings on cached supply values, carry, the daily snapshot, and
 *   chart-history continuity), `blacklist-config-stale` (a blacklist config has
 *   not reached its safe head for two six-hourly producer intervals),
 *   `mint-burn-config-stuck` (an extended-lane config attempted twice without
 *   advancing its frontier), `yield-data-coverage` (two consecutive yield
 *   publications below the rolling 7-day median coverage baseline, re-anchored
 *   on methodology changes), `yield-supplemental-family-degraded` (a required
 *   supplemental family is retained, including count-drop holds),
 *   `measured-execution-chain-coverage` (a chain with score-eligible targets
 *   published no measured quote for two generations), `canary-finding` (a
 *   completed canary check reports an `error` P1 finding or a 2-run confirmed
 *   `degraded` P2 finding), `psi-daily-coverage`
 *   (the daily PSI aggregate is below its sample-coverage floor),
 *   `probe-path-persistent-failure` (a probe path reached its persistent-failure
 *   streak) and `api-key-expiry` (an active partner API key expires within 14 days).
 * - `digest-publication`: `daily-row`, `daily-telegram`, `daily-twitter`,
 *   `daily-inputs` (a regime-critical collector was degraded in the edition),
 *   `weekly-row`, `weekly-telegram`, `weekly-twitter`, `weekly-inputs` and
 *   `map-producer-lag` (Safety Score map manifest missing).
 * - `duration`: `duration-average` (7-day average reaches 80% of timeout),
 *   `duration-cap-hits`, `duration-budget-truncations` and `slot-abandonment`
 *   (three recent occurrences).
 * - `turnover`: `dex-route-turnover` (published route-set Jaccard distance
 *   reaches the watchdog threshold).
 * - `reserve-post-sync`: `reserve-collateral-drift`, `reserve-curated-fallback`,
 *   `reserve-persistent-stale-warning`, `reserve-sync-degraded` (a configured coin's
 *   latest reserve sync is `degraded` or `error`),
 *   `reserve-adapter-failure-sustained` (three consecutive failed cycles),
 *   `reserve-score-ineligible-sustained` (three consecutive `degraded`
 *   successes whose snapshots never reach scoring) and
 *   `reserve-source-clock-stalled` (successful verified attempts whose source
 *   clock is not advancing inside its source-age budget),
 *   `reserve-redemption-unobserved` (previously resolved reserve-backed capacity lost),
 *   plus `reserve-composition-census-drift` (a fresh composition's slice census
 *   or share vector changed beyond its budget). The adapter rules are
 *   transition-only; none of these findings sends Telegram: they stay on
 *   `/status`, `metadata.quality` and this run metadata.
 * - `growth`: `mint-burn-row-growth` (event rows reach 2,300,000) and
 *   `mint-burn-activity-collapse` (an enabled leg with a 30-day baseline records
 *   no counted event for a full week).
 * - `repair-debt`: `repair-debt-due`, `repair-debt-stale-claim`.
 * - `supply-reconciliation`: `mint-burn-unexplained-residual` and
 *   `mint-burn-review-suppression` (daily exact supply/ledger receipts).
 */
export const CRON_SENTINEL_FRESHNESS_RULE_IDS = [
  "producer-stale",
  "detail-write-failure",
  "dependency-recovery-lag",
  "safety-publication-held",
  "fx-source-stale",
  "fx-cached-fallback",
  "openexchange-rates-quota-limited",
  "fx-regime-shift-confirmed",
  "fx-reference-regression",
  "reference-admission-outage",
  "tier1-pricing-circuit-open",
  "pricing-review-expiry",
  "daily-lane-completion",
  "supply-value-drift",
  "supply-availability",
  "supply-carry",
  "supply-snapshot-overdue",
  "supply-snapshot-partial",
  "supply-charts-history",
  "blacklist-config-stale",
  "mint-burn-config-stuck",
  "yield-data-coverage",
  "yield-supplemental-family-degraded",
  "measured-execution-chain-coverage",
  "canary-finding",
  "psi-daily-coverage",
  "probe-path-persistent-failure",
  "api-key-expiry",
] as const;

/**
 * A freshness-source fired rule. The freshness watchdog types `firedRuleIds`
 * with it, so an emitted id missing from the registry fails typecheck instead
 * of being silently dropped by the sentinel's registry filter.
 */
export type CronSentinelFreshnessRuleId = (typeof CRON_SENTINEL_FRESHNESS_RULE_IDS)[number];

export const DIGEST_PUBLICATION_CONDITIONS = [
  "daily-row",
  "daily-telegram",
  "daily-twitter",
  "daily-inputs",
  "weekly-row",
  "weekly-telegram",
  "weekly-twitter",
  "weekly-inputs",
  "map-producer-lag",
] as const;

export const CRON_SENTINEL_RULE_IDS: Record<CronSentinelRuleSource, readonly string[]> = {
  freshness: CRON_SENTINEL_FRESHNESS_RULE_IDS,
  "digest-publication": DIGEST_PUBLICATION_CONDITIONS,
  duration: [
    "duration-average",
    "duration-cap-hits",
    "duration-budget-truncations",
    "slot-abandonment",
  ],
  turnover: ["dex-route-turnover"],
  "reserve-post-sync": [
    "reserve-collateral-drift",
    "reserve-curated-fallback",
    "reserve-persistent-stale-warning",
    "reserve-sync-degraded",
    "reserve-adapter-failure-sustained",
    "reserve-score-ineligible-sustained",
    "reserve-source-clock-stalled",
    "reserve-redemption-unobserved",
    "reserve-composition-census-drift",
  ],
  growth: ["mint-burn-row-growth", "mint-burn-activity-collapse"],
  "supply-reconciliation": ["mint-burn-unexplained-residual", "mint-burn-review-suppression"],
  "repair-debt": ["repair-debt-due", "repair-debt-stale-claim"],
};

export interface DeliverOperatorAlertOptions {
  disableNotification?: boolean;
}

export async function deliverOperatorAlert(
  creds: TelegramCreds,
  text: string,
  signal?: AbortSignal,
  options?: DeliverOperatorAlertOptions,
) {
  return sendToChat(creds.chatId, text, creds.botToken, {
    disableWebPagePreview: true,
    ...(options?.disableNotification ? { disableNotification: true } : {}),
    signal,
  });
}
