/**
 * Daily digest trigger, 08:29 UTC (29 8 * * *; slot key `daily0805Utc`):
 *   daily-digest (1)
 *
 * Weekly recap runs in the separate 08:33 UTC slot so both LLM jobs receive
 * their full scheduled-event runtime budget on Mondays.
 * Connection budget: 1/6 peak.
 */
import { generateDailyDigest } from "../../cron/daily-digest";
import {
  buildTelegramCreds,
  buildTwitterCreds,
  missingTelegramCredentialNames,
  missingTwitterCredentialNames,
} from "../../lib/runtime-credentials";
import type { ScheduledRuntimeContext } from "./context";
import { bindScheduledSlotPlan, runScheduledSlotGroups } from "./slot-groups";

const SLOT_LABEL = "daily 08:29 slot";

function buildDaily0805SlotGroups(runtime: ScheduledRuntimeContext) {
  return bindScheduledSlotPlan("daily0805Utc", {
    chainLabels: ["daily-digest"],
    implementations: {
      "daily-digest": (signal, reportProgress) =>
        generateDailyDigest(
          runtime.db,
          runtime.env.ANTHROPIC_API_KEY ?? null,
          buildTwitterCreds(runtime.env),
          false,
          buildTelegramCreds(runtime.env),
          signal,
          reportProgress,
          {
            twitterMissing: missingTwitterCredentialNames(runtime.env),
            telegramMissing: missingTelegramCredentialNames(runtime.env),
          },
          // `undefined` keeps the checked-in daily LLM defaults; only the weekly
          // leg takes runtime overrides today.
          undefined,
        ),
    },
  });
}

export async function runDaily0805Slot(runtime: ScheduledRuntimeContext) {
  return runScheduledSlotGroups(runtime, SLOT_LABEL, buildDaily0805SlotGroups(runtime));
}
