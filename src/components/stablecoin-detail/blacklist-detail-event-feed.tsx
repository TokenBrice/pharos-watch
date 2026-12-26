"use client";

import { IntentLink } from "@/components/intent-link";
import { TableCell, TableRow } from "@/components/table";
import { Badge } from "@/components/ui/badge";
import { DataTableShell, type DataTableColumn } from "@/components/data-table-shell";
import { useBlacklistEventsPage } from "@/hooks/use-blacklist-events";
import { EventFeedEmpty, EventFeedSkeleton, EventTransactionCell } from "@/components/event-feed-state";
import { StaleDataBanner } from "@/components/stale-data-banner";
import { EVENT_BADGE_STYLES, EVENT_LABELS } from "@shared/lib/classification";
import { formatAddress, timeAgo, formatEventDate } from "@shared/lib/format";
import type { BlacklistEvent, BlacklistStablecoin } from "@shared/types/blacklist";
import {
  formatBlacklistAmountOrStatus,
  getBlacklistAmountSourceLabel,
} from "@/lib/blacklist-event-presentation";
import { buildFreezeWatchSymbolHref } from "@/lib/coin-tracker-links";

const COLUMNS: readonly DataTableColumn[] = [
  { id: "time", label: "Time" },
  { id: "event", label: "Event" },
  { id: "address", label: "Address" },
  { id: "amount", label: "Amount", className: "text-right" },
  { id: "chain", label: "Chain", className: "hidden sm:table-cell" },
  { id: "tx", label: "Tx", className: "text-center" },
] as const;

interface Props {
  symbol: BlacklistStablecoin;
  limit?: number;
}

function eventBadge(eventType: BlacklistEvent["eventType"]) {
  return {
    label: EVENT_LABELS[eventType],
    className: `${EVENT_BADGE_STYLES[eventType]} text-xs`,
  };
}

export function BlacklistDetailEventFeed({ symbol, limit = 10 }: Props) {
  const { data, isLoading, isPending, error, meta, dataUpdatedAt } = useBlacklistEventsPage({
    stablecoin: symbol,
    limit,
    offset: 0,
  });

  // Rows are replaced only when this exact page was never read; a failed refetch keeps them
  // (and a retained `events: []` stays known-empty). Offline/paused queries stay in skeleton
  // rather than claiming zero events (R2).
  if (!data && error) {
    return (
      <div className="rounded-md border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
        Unable to load blacklist events. Please try again in a few moments.
      </div>
    );
  }
  if (!data && (isLoading || isPending)) return <EventFeedSkeleton variant="blacklist" />;
  const health = (
    <StaleDataBanner queries={[{ preset: "blacklist", dataUpdatedAt, error, hasData: true, meta, isLoading: false }]} />
  );
  if (!data || data.events.length === 0) return <>{health}<EventFeedEmpty variant="blacklist" /></>;

  // One amount-source tag for the whole feed when every row shares it
  // (usually "historical" ×10); per-row tags only when sources are mixed.
  const sourceLabels = new Set(data.events.map(getBlacklistAmountSourceLabel));
  const sharedSourceLabel = sourceLabels.size === 1 ? [...sourceLabels][0] : null;

  // The log is the module's content, so it is open: a fold left the card a
  // sentence and a collapsed toggle.
  return (
    <>
      {health}
      {sharedSourceLabel ? (
        <p className="pharos-label">Amount source: {sharedSourceLabel}</p>
      ) : null}
      <div className="mt-2">
      <DataTableShell
        tableId="stablecoin-blacklist-events"
        testId="stablecoin-blacklist-events-table"
        columns={COLUMNS}
        containerClassName="rounded-xl border overflow-hidden"
        tableClassName="min-w-[360px] sm:min-w-[520px]"
      >
        {data.events.map((evt) => {
          const badge = eventBadge(evt.eventType);
          const amount = formatBlacklistAmountOrStatus(evt);
          return (
            <TableRow key={evt.id}>
              <TableCell className="whitespace-nowrap text-xs" title={formatEventDate(evt.timestamp)}>
                <span className="font-mono">{timeAgo(evt.timestamp)}</span>
              </TableCell>
              <TableCell>
                <Badge variant="outline" className={badge.className}>
                  {badge.label}
                </Badge>
              </TableCell>
              <TableCell className="font-mono text-xs">
                <a
                  href={evt.explorerAddressUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground transition-colors hover:text-foreground"
                >
                  {formatAddress(evt.address)}
                </a>
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums text-sm">
                <span
                  className={evt.amountUsdAtEvent == null && evt.amountNative == null ? "text-muted-foreground" : ""}
                >
                  {amount}
                </span>
                {sharedSourceLabel ? null : (
                  <span className="pharos-label block">
                    {getBlacklistAmountSourceLabel(evt)}
                  </span>
                )}
              </TableCell>
              <TableCell className="hidden sm:table-cell text-sm">{evt.chainName}</TableCell>
              <EventTransactionCell txHash={evt.txHash} href={evt.explorerTxUrl} />
            </TableRow>
          );
        })}
      </DataTableShell>
      </div>
      <div className="mt-3 flex justify-end">
        <IntentLink
          href={buildFreezeWatchSymbolHref(symbol)}
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          See all events →
        </IntentLink>
      </div>
    </>
  );
}
