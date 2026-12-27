"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { DEWSBadge } from "@/components/dews/dews-badge";
import { usePrefetchStablecoin } from "@/hooks/use-prefetch-stablecoin";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { getDewsAmplifiers, getTopDewsContributors } from "@/lib/dews-signal-utils";
import { CLIENT_PSI_ELIGIBLE_META_BY_ID as PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible-client";
import type { StressSignalEntry } from "@shared/types/stress";
import { THREAT_BAND_ORDER, type ThreatBand } from "@shared/lib/classification";
import { collectDewsCensus } from "./dews-summary-model";

interface DEWSAlertFeedProps {
  signals?: Record<string, StressSignalEntry>;
  logos?: Record<string, string>;
  allowedIds?: Set<string>;
  className?: string;
  /** Render without its own card shell, for composition inside another surface. */
  embedded?: boolean;
  reserveSpace?: boolean;
}

interface AlertCoin {
  id: string;
  symbol: string;
  name: string;
  score: number;
  band: ThreatBand;
  entry: StressSignalEntry;
}

const PAGE_SIZE = 3;

export function DEWSAlertFeed({ signals, logos, allowedIds, className, embedded, reserveSpace = false }: DEWSAlertFeedProps) {
  const prefetch = usePrefetchStablecoin();
  const [page, setPage] = useState(0);

  const census = useMemo(() => collectDewsCensus(signals ?? {}, allowedIds), [signals, allowedIds]);
  const alertCoins = useMemo(() => {
    const result = census.alerts.map(({ id, band, entry }): AlertCoin => {
      const meta = PSI_ELIGIBLE_META_BY_ID.get(id);
      return { id, band, entry, score: entry.score, symbol: meta?.symbol ?? id, name: meta?.name ?? id };
    });

    result.sort((a, b) => {
      const bandDelta = (THREAT_BAND_ORDER[b.band] ?? 0) - (THREAT_BAND_ORDER[a.band] ?? 0);
      if (bandDelta !== 0) return bandDelta;
      if (b.score !== a.score) return b.score - a.score;
      return a.symbol.localeCompare(b.symbol);
    });

    return result;
  }, [census]);

  const totalPages = Math.max(1, Math.ceil(alertCoins.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageCoins = alertCoins.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  if (!signals) {
    return (
      <div className={cn(embedded ? "flex flex-col" : "pharos-card-shell flex flex-col p-4", className)}>
        {embedded ? (
          <h3 className="pharos-section-title pb-3">DEWS alert queue</h3>
        ) : (
          <h2 className="pharos-section-title pb-3">DEWS alert queue</h2>
        )}
        <div className={cn(embedded ? "grid grid-cols-1 gap-2 lg:grid-cols-3 lg:gap-3" : reserveSpace ? "space-y-1.5" : "space-y-2")}>
          <Skeleton className={reserveSpace ? "h-[66px] rounded-lg" : "h-12 rounded-lg"} />
          <Skeleton className={reserveSpace ? "h-[66px] rounded-lg" : "h-12 rounded-lg"} />
          <Skeleton className={reserveSpace ? "h-[66px] rounded-lg" : "h-12 rounded-lg"} />
        </div>
        {reserveSpace ? <div aria-hidden="true" className={cn(embedded ? "mt-3 pt-2" : "-mb-4 mt-2", "min-h-17 sm:min-h-10")} /> : null}
      </div>
    );
  }

  // An empty census means the aggregate was unreadable, not that every asset
  // was observed below ALERT; omit the module instead of publishing an all-clear.
  if (!census.admitted.length && !census.unknownCount) return null;

  return (
    <div className={cn(embedded ? "flex flex-col" : "pharos-card-shell flex flex-col p-4", className)}>
      <div className="flex items-center justify-between gap-2 pb-3">
        {embedded ? <h3 className="pharos-section-title">DEWS alert queue</h3> : <h2 className="pharos-section-title">DEWS alert queue</h2>}
        {/* The hero rail owns the tracked ALERT+ count; repeating it here would
            put the same figure twice inside one shell. */}
        {embedded || census.alertCount === null ? null : <span className="pharos-meta">{census.alertCount} at alert or worse</span>}
      </div>
      <div
        className={cn(
          "grid flex-1 grid-cols-1",
          embedded ? "gap-2 lg:grid-cols-3 lg:gap-3" : "gap-y-1.5",
        )}
        aria-live="polite"
      >
        {census.unknownCount > 0 && (
          <p className={cn("pharos-empty-note", embedded && "lg:col-span-3")}>
            The alert count is unavailable. Assets with unrecognized DEWS bands ({census.unknownCount}) are excluded.
          </p>
        )}
        {census.alertCount === 0 ? (
          <p className={cn("pharos-empty-note", embedded && "lg:col-span-3")}>All peg-catalog assets with DEWS coverage are below ALERT.</p>
        ) : (
          pageCoins.map((coin) => {
            const top = getTopDewsContributors(coin.entry.signals, 2);
            const amplifiers = getDewsAmplifiers(coin.entry);
            return (
            <Link
              key={coin.id}
              href={buildStablecoinUrl(coin.id)}
              className={cn(
                "pharos-focus-ring flex items-center justify-between gap-3 min-h-11 rounded-lg hover:bg-accent/50 transition-colors group",
                embedded
                  ? "border border-border/60 bg-muted/20 px-3 py-2.5"
                  : "px-2 py-2",
              )}
              onMouseEnter={() => prefetch(coin.id)}
            >
              <div className="flex items-center gap-3 min-w-0">
                <StablecoinLogo src={logos?.[coin.id]} name={coin.symbol} size={20} />
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate group-hover:underline">{coin.symbol}</div>
                  <div className="text-xs text-muted-foreground truncate">{coin.name}</div>
                  <div className="text-3xs text-muted-foreground truncate">
                    {top.length > 0 ? top.map((item) => item.shortLabel).join(", ") : "no active drivers"}
                    {amplifiers.length > 0 ? ` · ${amplifiers.map((amp) => `${amp.label} ${amp.value.toFixed(2)}x`).join(", ")}` : ""}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 flex-shrink-0">
                <DEWSBadge score={coin.score} band={coin.band} />
                <span className="pharos-numeric w-6 text-right text-xs text-muted-foreground">
                  {coin.score}
                </span>
              </div>
            </Link>
            );
          })
        )}
      </div>
      {(totalPages > 1 || reserveSpace) && (
        <div
          className={cn(
            "flex items-center justify-between border-t border-border/60",
            embedded ? "mt-3 pt-2.5" : "-mx-4 -mb-4 mt-2 px-4 py-2",
            reserveSpace && "min-h-17 sm:min-h-10",
          )}
        >
          {totalPages > 1 ? (
            <>
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage(safePage - 1)}
                className="min-h-11 sm:min-h-0 px-2 text-xs text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed pharos-focus-ring"
                aria-label="Previous page"
              >
                ← Prev
              </button>
              <span className="pharos-numeric text-xs text-muted-foreground">
                {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages - 1}
                onClick={() => setPage(safePage + 1)}
                className="min-h-11 sm:min-h-0 px-2 text-xs text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed pharos-focus-ring"
                aria-label="Next page"
              >
                Next →
              </button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
