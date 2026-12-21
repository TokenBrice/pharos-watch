import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import {
  API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC,
  measureFreshnessAge,
} from "./api-freshness-age";

const FRESHNESS_RANK: Readonly<Record<string, number>> = { fresh: 0, degraded: 1, stale: 2 };

export function addFreshnessHeaders(
  cachePolicyOrHeaders: string | Record<string, string>,
  updatedAt: number,
  maxAgeSec: number,
  options: { assessedAt?: number; freshBudgetSec?: number; degradedBudgetSec?: number; cacheValidUntil?: number } = {},
): Record<string, string> {
  const headers = typeof cachePolicyOrHeaders === "string" ? { "Cache-Control": cachePolicyOrHeaders } : cachePolicyOrHeaders;
  const assessedAt = options.assessedAt ?? Date.now() / 1000;
  const freshBudgetSec = options.freshBudgetSec ?? FRESHNESS_RATIOS.FRESH * maxAgeSec;
  const degradedBudgetSec = Math.max(freshBudgetSec, options.degradedBudgetSec ?? FRESHNESS_RATIOS.DEGRADED * maxAgeSec);
  const { ageSeconds: age, futureSkewSeconds } = measureFreshnessAge(
    assessedAt,
    updatedAt,
    API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC,
  );
  // The verdict names the budget it was judged against (R3); a caller's own
  // non-fresh verdict is never upgraded by the generic age bands.
  const result: Record<string, string> = {
    ...headers, "X-Data-Age": String(age), "X-Data-Freshness-Budget": String(freshBudgetSec),
  };
  const setVerdict = (verdict: "fresh" | "degraded" | "stale") => {
    const current = headers["X-Data-Freshness"];
    if (current == null || FRESHNESS_RANK[verdict] > (FRESHNESS_RANK[current] ?? Infinity)) {
      result["X-Data-Freshness"] = verdict;
    }
  };
  if (Number.isFinite(updatedAt) && updatedAt >= 0) result["X-Data-Updated-At"] = String(updatedAt);
  if (futureSkewSeconds > API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC) {
    result["X-Data-Age"] = "unavailable";
    result.Warning = `199 - "Response timestamp is ${futureSkewSeconds}s in the future"`;
    result["Cache-Control"] = "no-store";
    result["X-Data-Freshness"] = "degraded";
    result["X-Data-Freshness-Reason"] = "future-timestamp";
    return result;
  }
  if (age > freshBudgetSec) {
    // A route's own 110 verdict (and its advisory elements) owns the label; the
    // generic text may only stand in when the caller supplied none.
    if (!result.Warning || !/(?:^|,\s*)110\b/.test(result.Warning)) {
      result.Warning = `110 - "Response is stale (${age}s old, fresh budget ${freshBudgetSec}s)"`;
    }
    result["Cache-Control"] = "no-store";
    const verdict = age > degradedBudgetSec ? "stale" : "degraded";
    setVerdict(verdict);
    // Same machine reason the composite homepage lanes use for an aged generation (R4).
    if (result["X-Data-Freshness"] === verdict) result["X-Data-Freshness-Reason"] ??= `${verdict}-generation`;
    return result;
  }
  setVerdict("fresh");
  // Round down the unrounded source-clock runway: a fractional assessment
  // must not grant another full second across the verdict boundary.
  const runway = Math.floor(Math.min(updatedAt + freshBudgetSec, options.cacheValidUntil ?? Infinity) - assessedAt);
  if (!Number.isFinite(runway) || runway <= 0) {
    result["Cache-Control"] = "no-store";
    return result;
  }
  const cacheControl = result["Cache-Control"];
  if (cacheControl && !/\b(?:no-store|no-cache|private)\b/i.test(cacheControl)) {
    let longestTtl = 0;
    const bounded = cacheControl.replace(/\b(s-maxage|max-age)\s*=\s*(\d+)/gi, (_, name: string, value: string) => {
      const ttl = Math.min(Number(value), runway);
      longestTtl = Math.max(longestTtl, ttl);
      return `${name}=${ttl}`;
    });
    // SWR extends the base lifetime; clamping each directive independently
    // would still let the combined window cross the freshness boundary.
    result["Cache-Control"] = bounded.replace(/\bstale-while-revalidate\s*=\s*(\d+)/gi, (_, value: string) =>
      `stale-while-revalidate=${Math.min(Number(value), runway - longestTtl)}`);
    if (longestTtl > 0 && result.Date == null) {
      result.Date = new Date(assessedAt * 1000).toUTCString();
    }
  }
  return result;
}
