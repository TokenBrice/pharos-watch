import { z } from "zod";
import { getLiveReserveAdapterValidationPolicy } from "@shared/lib/live-reserve-adapter-metadata";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import type { LiveReserveAdapterKey } from "@shared/types/live-reserves";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../live-reserve-policy";

/** Undefined means no component clock is required. Null means the evidence is invalid. */
export function readNewestReserveTimestamp(
  metadata: Record<string, unknown> | undefined,
  adapter: LiveReserveAdapterKey | undefined,
): number | null | undefined {
  const legacyKey = adapter === "ethena" ? "latestRowUpdatedAt" : adapter === "sky-makercore" ? "latestGroupTimestamp" : null;
  const legacy = legacyKey ? metadata?.[legacyKey] : undefined;
  const canonical = metadata?.newestSourceTimestamp;
  // Older retained rows have only the adapter-specific key. Neither field
  // may mask a malformed or contradictory clock in a dual-written row.
  if (canonical !== undefined && legacy !== undefined && canonical !== legacy) return null;
  const newest = canonical === undefined ? legacy : canonical;
  if (newest === undefined) return legacyKey && metadata?.freshnessMode === "verified" ? null : undefined;
  if (typeof newest !== "number" || !Number.isFinite(newest) || newest <= 0) return null;
  if (typeof metadata?.sourceTimestamp === "number" && newest < metadata.sourceTimestamp) return null;
  return newest;
}

const ethenaStatusClock = z.iso.datetime({ offset: true });

export function isEthenaStatusClockAdmissible(
  value: unknown,
  fetchedAt: number,
  now: number,
  scoringMaxSourceAgeSec?: number,
): boolean {
  const parsed = ethenaStatusClock.safeParse(value);
  if (!parsed.success) return false;
  const timestamp = Math.floor(Date.parse(parsed.data) / 1000);
  const { sourceAgeBudgetSec } = resolveLiveReserveSourceAgeBudget(
    scoringMaxSourceAgeSec, getLiveReserveAdapterValidationPolicy("ethena")?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC,
  );
  return timestamp > 0 && timestamp <= fetchedAt + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC && now - timestamp <= sourceAgeBudgetSec;
}
