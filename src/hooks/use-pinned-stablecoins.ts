"use client";

import { useCallback, useMemo } from "react";
import { useWatchlist } from "@/hooks/use-watchlist";
import { CLIENT_ACTIVE_IDS as ACTIVE_IDS } from "@shared/lib/stablecoins/client-registry";
import { mutateWatchlist } from "@/lib/watchlist-storage";

export const MAX_PINNED_STABLECOINS = 12;

function normalizePinnedStablecoinIds(
  raw: unknown,
  validIds: ReadonlySet<string> = ACTIVE_IDS,
): string[] {
  if (!Array.isArray(raw)) return [];

  const seen = new Set<string>();
  const ids: string[] = [];

  for (const value of raw) {
    if (typeof value !== "string") continue;
    if (!validIds.has(value)) continue;
    if (seen.has(value)) continue;

    seen.add(value);
    ids.push(value);
    if (ids.length >= MAX_PINNED_STABLECOINS) break;
  }

  return ids;
}

export function usePinnedStablecoins() {
  const watchlist = useWatchlist();
  const pinnedIds = useMemo(() => normalizePinnedStablecoinIds(watchlist.ids), [watchlist.ids]);
  const pinnedIdSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const isPinned = useCallback((stablecoinId: string) => pinnedIdSet.has(stablecoinId), [pinnedIdSet]);
  const togglePinned = useCallback((stablecoinId: string) => {
    mutateWatchlist((ids) => {
      if (normalizePinnedStablecoinIds(ids).includes(stablecoinId)) {
        return ids.filter((id) => id !== stablecoinId);
      }
      if (!normalizePinnedStablecoinIds([stablecoinId]).length) return ids;
      return [stablecoinId, ...ids.filter((id) => id !== stablecoinId)];
    });
  }, []);

  return {
    pinnedIds,
    pinnedIdSet,
    isPinned,
    togglePinned,
    unpinStablecoin: watchlist.remove,
    resetPinnedIds: watchlist.clear,
  };
}
