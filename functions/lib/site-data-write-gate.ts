import { clientAddressLimiterSubject, hashClientIp } from "@shared/lib/client-ip-hash";
import { SELECTOR_SNAPSHOT_DAILY_QUOTA, SOCIAL_SCORECARD_DAILY_QUOTA } from "@shared/lib/pages-storage";
import type { D1Database } from "@shared/types/cloudflare-runtime";
import { jsonError } from "./proxy-utils";
import { rejectIfNotSiteDataUiOrigin } from "./site-data-origin";
import { rejectWithoutSiteSession, type SiteSessionAdmissionEnv } from "./site-session-admission";
import { isSlidingWindowRateLimited } from "./sliding-window-rate-limit";

export async function rejectSiteDataWrite(
  request: Request,
  env: SiteSessionAdmissionEnv & { SITE_ORIGIN?: string; OPS_UI_ORIGIN?: string },
): Promise<Response | null> {
  const denied = rejectIfNotSiteDataUiOrigin(request, env, () => jsonError(404, "Not found"));
  if (denied) return denied;
  if (request.method !== "POST") return jsonError(405, "Method not allowed", { Allow: "POST" });
  return rejectWithoutSiteSession(request, env);
}

// Daily quotas alone cannot bound bursts of expensive upstream reads.
// Keep distinct per-isolate windows and the existing durable /64 HMAC identities.
export async function limitSiteDataWrite(
  request: Request,
  ip: string | null,
  secret: string,
  timestamps: Map<string, number[]>,
  kind: "snapshot" | "scorecard",
): Promise<string | null | Response> {
  let networkHash = null;
  if (ip) {
    const subject = clientAddressLimiterSubject(ip) ?? ip.trim();
    networkHash = await hashClientIp(kind === "scorecard" ? `social-scorecard:${subject}` : subject, secret);
    if (isSlidingWindowRateLimited(timestamps, networkHash, Date.now(), 60_000, 10, 5_000)) {
      const message = kind === "snapshot" ? "Too many snapshot writes; retry later" : "Too many scorecard requests; retry later";
      return jsonError(429, message, { "Retry-After": "60" });
    }
  }
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return jsonError(415, "Expected application/json");
  }
  return networkHash;
}

const DAY_MS = 86_400_000;
const SNAPSHOT_QUOTA = {
  ...SELECTOR_SNAPSHOT_DAILY_QUOTA,
  globalKey: "global",
  maxGlobal: 2_000,
  maxPerIp: 100,
  consumeIpSql: SELECTOR_SNAPSHOT_DAILY_QUOTA.consumeSql,
};

type DailyWrite =
  | { kind: "snapshot"; db?: D1Database; networkHash: string | null }
  | { kind: "scorecard"; db: D1Database; networkHash: string };

/** Reserve both counters in one D1 transaction, before recomputation or conditional creation. */
export async function reserveDailyWriteQuota(
  { kind, db, networkHash }: DailyWrite,
): Promise<Response | { refund: () => Promise<void> }> {
  if (!db) {
    // Only unidentified snapshots historically allow a missing quota store.
    if (kind === "snapshot" && !networkHash) return { refund: async () => {} };
    return jsonError(503, kind === "snapshot" ? "Snapshot quota store is not configured" : "Scorecard quota store is not configured");
  }
  const quota = kind === "snapshot" ? SNAPSHOT_QUOTA : SOCIAL_SCORECARD_DAILY_QUOTA;
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const day = new Date(now).toISOString().slice(0, 10);
  const buckets: { key: string; sql: string; limit: number }[] = [
    { key: quota.globalKey, sql: quota.consumeSql, limit: quota.maxGlobal },
  ];
  if (networkHash) buckets.push({ key: networkHash, sql: quota.consumeIpSql, limit: quota.maxPerIp });

  try {
    // The scorecard IP statement depends on changes() from the immediately preceding global upsert.
    const statements = buckets.map(({ key, sql, limit }) => db.prepare(sql).bind(day, key, nowSec, nowSec, limit));
    if ("pruneSql" in quota) {
      statements.unshift(db.prepare(quota.pruneSql).bind(new Date(now - 2 * DAY_MS).toISOString().slice(0, 10)));
    }
    const results = await db.batch(statements);
    const counters = results.slice(-buckets.length);
    if (results.length !== statements.length || results.some((result) => !result.success)
      || counters.some((result) => ![0, 1].includes(result.meta.changes))) {
      throw new Error("Unknown daily quota reservation");
    }
    const reserved = buckets.filter((_, index) => counters[index].meta.changes === 1);
    // Capture the charged UTC day even if the recomputation or batch crosses midnight.
    const refund = async () => {
      if (!reserved.length) return;
      const refunds = await db.batch(reserved.map(({ key }) => db.prepare(quota.refundSql).bind(day, key)));
      if (refunds.length !== reserved.length || refunds.some((result) => !result.success || result.meta.changes !== 1)) {
        throw new Error("Daily quota release failed");
      }
    };
    if (reserved.length === buckets.length) return { refund };

    // A refused request only releases the counters it actually incremented.
    if (kind === "snapshot") {
      try {
        await refund();
      } catch (refundError) {
        console.warn("[snapshot] quota refund failure after refusal", refundError);
      }
      return jsonError(429, "Daily snapshot write quota exceeded", { "Retry-After": "86400" });
    }
    await refund();
    const retryAfter = Math.ceil((DAY_MS - now % DAY_MS) / 1000);
    return jsonError(429, "Daily scorecard creation quota exceeded", { "Retry-After": String(retryAfter) });
  } catch (error) {
    console.warn(`[${kind}] quota write failure`, error);
    return jsonError(503, kind === "snapshot" ? "Snapshot quota store temporarily unavailable" : "Scorecard quota store temporarily unavailable");
  }
}
