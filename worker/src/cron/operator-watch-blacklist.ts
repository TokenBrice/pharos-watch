import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import type { OperatorWatchCondition } from "./operator-watch-types";
import { loadBlacklistConfigStates } from "../lib/blacklist/config-states";
import type { BlacklistConfigState } from "../lib/blacklist/state";
import { getCache, setCache } from "../lib/db-cache";
import { parseJsonObject } from "../lib/json-parse";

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

/** One scheduled invocation cannot outlive this, so an older `running` claim was abandoned, not in flight. */
export const BLACKLIST_RUN_WINDOW_SEC = 15 * 60;

const ONBOARDING_PROGRESS_KEY = "operator-watch:blacklist-onboarding:v1";

/** Where a never-succeeded config's cursor stood, and when this watch last saw it move. */
interface OnboardingProgress {
  cursor: number;
  advancedAt: number;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOnboardingProgress(value: string | undefined): Record<string, OnboardingProgress> | null {
  if (value === undefined) return {};
  const parsed = parseJsonObject(value);
  if (!parsed) return null;
  const progress: Record<string, OnboardingProgress> = {};
  for (const [configKey, raw] of Object.entries(parsed)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const { cursor, advancedAt } = raw as Record<string, unknown>;
    if (!isNonNegativeInteger(cursor) || !isNonNegativeInteger(advancedAt)) return null;
    progress[configKey] = { cursor, advancedAt };
  }
  return progress;
}

/**
 * Only a cursor above the recorded one renews the clock. A cursor that moved
 * back (an operator reset) lowers the mark without renewing it, so the rescan
 * counts as progress again from its next advance.
 */
function nextOnboardingProgress(
  state: BlacklistConfigState,
  prior: OnboardingProgress | undefined,
  nowSec: number,
): OnboardingProgress {
  const cursor = state.cursorValue;
  if (!prior) return { cursor, advancedAt: Math.max(0, Math.min(state.lastAttemptedAt ?? nowSec, nowSec)) };
  return { cursor, advancedAt: cursor > prior.cursor ? nowSec : prior.advancedAt };
}

function isWithin(nowSec: number, timestamp: number | null, budgetSec: number): boolean {
  const clock = assessFreshnessTimestamp(nowSec, timestamp);
  return clock.reason == null && clock.ageSeconds <= budgetSec;
}

/**
 * A new config has no success to age until its first scan reaches the safe
 * head. It is onboarding, not stalled, while its cursor keeps advancing, its
 * latest attempt is recent, nothing was skipped, and either zero failures were
 * recorded or the latest outcome is a planned multi-run backfill stop.
 * `incomplete` alone proves no progress: an unverifiable log or an explorer-only
 * range also ends that way with the cursor unmoved on every run.
 */
function isActivelyOnboarding(
  state: BlacklistConfigState,
  progress: OnboardingProgress,
  nowSec: number,
): boolean {
  if (state.cursorValue <= 0 || state.consecutiveSkips !== 0) return false;
  if (state.consecutiveFailures !== 0 && state.lastOutcome !== "incomplete") return false;
  return isWithin(nowSec, state.lastAttemptedAt, BLACKLIST_CONFIG_STALE_AGE_SEC)
    && progress.advancedAt <= nowSec
    && nowSec - progress.advancedAt <= BLACKLIST_CONFIG_STALE_AGE_SEC;
}

export async function loadBlacklistConfigWatchConditions(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<BlacklistConfigWatchResult> {
  try {
    const [{ configStates }, progressRow] = await Promise.all([
      loadBlacklistConfigStates(db, signal),
      getCache(db, ONBOARDING_PROGRESS_KEY, signal),
    ]);
    const priorProgress = parseOnboardingProgress(progressRow?.value);
    if (!priorProgress) return { conditions: [], readFailed: true };
    // Rebuilt from the current roster, so configs that succeeded or left it drop out.
    const progress = Object.fromEntries(configStates
      .filter((state) => state.lastSucceededAt == null)
      .map((state) => [state.configKey, nextOnboardingProgress(state, priorProgress[state.configKey], nowSec)]));
    const progressValue = JSON.stringify(progress);
    if (progressValue !== JSON.stringify(priorProgress)) {
      // A throw lands in the catch below: grace must not rest on a clock that was never saved.
      await setCache(db, ONBOARDING_PROGRESS_KEY, progressValue, signal);
    }
    return {
      readFailed: false,
      conditions: configStates.map((state): OperatorWatchCondition => {
        const running = state.lastOutcome === "running";
        if (running && isWithin(nowSec, state.lastAttemptedAt, BLACKLIST_RUN_WINDOW_SEC)) {
          // An attempt in flight has no outcome yet: neither a finding nor a recovery.
          return { section: "blacklist-config", id: state.configKey, active: false, unknown: true };
        }
        const lastSucceededAt = state.lastSucceededAt;
        const clock = assessFreshnessTimestamp(nowSec, lastSucceededAt);
        const ageSec = clock.ageSeconds;
        // A clock ahead of the watchdog proves no age, so it cannot claim fresh.
        const futureClock = clock.reason === "future-timestamp";
        const name = `${state.config.stablecoin} ${state.config.chain.chainName}`;
        const abandonedOnboarding = lastSucceededAt == null && running;
        const onboarding = lastSucceededAt == null && !running
          && isActivelyOnboarding(state, progress[state.configKey]!, nowSec);
        const history = lastSucceededAt == null
          ? onboarding ? "onboarding, no completed scan yet" : "never succeeded"
          : futureClock
            ? "last success clock is in the future"
            : `last succeeded ${Math.floor(ageSec! / 3600)}h ago`;
        return {
          section: "blacklist-config",
          id: state.configKey,
          label: `${name} ${history}${abandonedOnboarding ? ", latest run abandoned" : ""} (${state.configKey})`,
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
