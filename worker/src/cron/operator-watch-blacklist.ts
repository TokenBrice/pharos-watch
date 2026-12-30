import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import type { OperatorWatchCondition } from "./operator-watch-types";
import { loadBlacklistConfigStates } from "../lib/blacklist/config-states";
import type { BlacklistConfigState } from "../lib/blacklist/state";

/**
 * One missed six-hourly run leaves a config behind; two consecutive misses mean
 * its cursor is no longer tracking the chain head. The producer-level clock is
 * the minimum success time, so a single stuck config extends it but does not
 * stale the public endpoint until every config fails.
 */
export const BLACKLIST_CONFIG_STALE_AGE_SEC = CRON_INTERVALS["sync-blacklist"] * 2;

export interface BlacklistConfigWatchResult {
  conditions: OperatorWatchCondition[];
  readFailed: boolean;
}

const ONBOARDING_PROGRESS_OUTCOMES = new Set(["incomplete", "running"]);

/**
 * A new config has no success to age until its first scan reaches the safe
 * head. It is onboarding, not stalled, while its cursor has started, its
 * latest attempt is recent, nothing was skipped, and either zero failures were
 * recorded or the latest outcome is a planned multi-run backfill stop
 * (`incomplete` / `running`, which `finalizeBlacklistConfigAttempt` counts
 * toward `consecutive_failures` while `provider_error`/`partial` stay real
 * failures).
 */
function isActivelyOnboarding(state: BlacklistConfigState, nowSec: number): boolean {
  if (state.lastSucceededAt != null) return false;
  if (state.cursorValue <= 0 || state.consecutiveSkips !== 0) return false;
  const cleanOrPlannedBackfill = state.consecutiveFailures === 0
    || (state.lastOutcome != null && ONBOARDING_PROGRESS_OUTCOMES.has(state.lastOutcome));
  if (!cleanOrPlannedBackfill) return false;
  const attempt = assessFreshnessTimestamp(nowSec, state.lastAttemptedAt);
  return attempt.reason == null && attempt.ageSeconds <= BLACKLIST_CONFIG_STALE_AGE_SEC;
}

export async function loadBlacklistConfigWatchConditions(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<BlacklistConfigWatchResult> {
  try {
    const { configStates } = await loadBlacklistConfigStates(db, signal);
    return {
      readFailed: false,
      conditions: configStates.map((state): OperatorWatchCondition => {
        const lastSucceededAt = state.lastSucceededAt;
        const clock = assessFreshnessTimestamp(nowSec, lastSucceededAt);
        const ageSec = clock.ageSeconds;
        // A clock ahead of the watchdog proves no age, so it cannot claim fresh.
        const futureClock = clock.reason === "future-timestamp";
        const name = `${state.config.stablecoin} ${state.config.chain.chainName}`;
        const onboarding = isActivelyOnboarding(state, nowSec);
        return {
          section: "blacklist-config",
          id: state.configKey,
          label: lastSucceededAt == null
            ? `${name} ${onboarding ? "onboarding, no completed scan yet" : "never succeeded"} (${state.configKey})`
            : futureClock
              ? `${name} last success clock is in the future (${state.configKey})`
              : `${name} last succeeded ${Math.floor(ageSec! / 3600)}h ago (${state.configKey})`,
          active: lastSucceededAt == null
            ? !onboarding
            : futureClock || ageSec! > BLACKLIST_CONFIG_STALE_AGE_SEC,
        };
      }),
    };
  } catch {
    return { conditions: [], readFailed: true };
  }
}
