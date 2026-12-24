import { DAY_SECONDS } from "@shared/lib/time-constants";
import type { OperatorWatchCondition } from "./operator-watch-types";

export const API_KEY_EXPIRY_NOTICE_SEC = 14 * DAY_SECONDS;

/** Partner keys to renew or let lapse. Reads and shows no holder name or email. */
export async function loadApiKeyExpiryWatchConditions(
  db: D1Database,
  nowSec: number,
): Promise<{ conditions: OperatorWatchCondition[]; readFailed: boolean }> {
  try {
    const { results } = await db.prepare(
      `SELECT id, plan, expires_at FROM api_keys k
       WHERE is_active = 1 AND tier != 'donor' AND expires_at > ? AND expires_at <= ?
         AND NOT EXISTS (SELECT 1 FROM api_key_donor_claims c WHERE c.key_prefix = k.key_prefix)
       ORDER BY expires_at, id`,
    ).bind(nowSec, nowSec + API_KEY_EXPIRY_NOTICE_SEC).all<{ id: number; plan: string | null; expires_at: number }>();
    return {
      conditions: results.map((row) => ({
        section: "api-key-expiry",
        id: String(row.id),
        label: `key ${row.id} (${row.plan ?? "no plan"}, expires ${new Date(row.expires_at * 1000).toISOString().slice(0, 10)})`,
        active: true,
      })),
      readFailed: false,
    };
  } catch {
    return { conditions: [], readFailed: true };
  }
}
