import Link from "next/link";
import { deviationColorClass } from "@/lib/severity-colors";
import { DEPEG_ARCHIVE_RETIRED_BADGE, DEPEG_AUDIT_DISPUTED_BADGE } from "@shared/lib/classification";

/** One permanent depeg event page as the archive lists it; registry facts are projected server-side. */
export interface ArchiveEventItem {
  slug: string;
  stablecoinId: string;
  symbol: string;
  direction: "above" | "below";
  monthLabel: string;
  dateLabel: string;
  peakBps: number;
  peakFormatted: string;
  peerMedianPeak: boolean;
  unverifiedPeak: boolean;
  isRetired: boolean;
  isDisputed: boolean;
}

const AUDIT_BADGE_CLASS =
  "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-3xs font-medium leading-none";

/** Group newest-first items into contiguous month buckets, preserving order. */
export function groupItemsByMonth(items: readonly ArchiveEventItem[]): Array<{ label: string; items: ArchiveEventItem[] }> {
  const groups: Array<{ label: string; items: ArchiveEventItem[] }> = [];
  for (const item of items) {
    const current = groups[groups.length - 1];
    if (current && current.label === item.monthLabel) current.items.push(item);
    else groups.push({ label: item.monthLabel, items: [item] });
  }
  return groups;
}

/** Month-grouped event rows, shared by the server-rendered preview and the client filter list. */
export function ArchiveMonthList({ groups }: { groups: readonly { label: string; items: readonly ArchiveEventItem[] }[] }) {
  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <div key={group.label} className="space-y-1.5">
          <h3 className="pharos-label">{group.label}</h3>
          <ul className="pharos-card-shell divide-y divide-border/60">
            {group.items.map((event) => {
              const arrow = event.direction === "above" ? "↑" : "↓";
              return (
                <li key={event.slug}>
                  <Link
                    href={`/depeg/${event.slug}/`}
                    className="pharos-focus-ring flex flex-wrap items-baseline gap-x-2 gap-y-1 px-4 py-2.5 text-sm hover:bg-muted/40 sm:gap-x-3"
                  >
                    <span className="pharos-numeric text-xs text-muted-foreground">
                      {event.dateLabel}
                    </span>
                    <span className="font-semibold text-foreground">
                      {event.symbol}
                    </span>
                    {event.isRetired ? (
                      <span className={`${AUDIT_BADGE_CLASS} ${DEPEG_ARCHIVE_RETIRED_BADGE.className}`}>
                        {DEPEG_ARCHIVE_RETIRED_BADGE.label}
                      </span>
                    ) : null}
                    {event.isDisputed ? (
                      <span className={`${AUDIT_BADGE_CLASS} ${DEPEG_AUDIT_DISPUTED_BADGE.className}`}>
                        {DEPEG_AUDIT_DISPUTED_BADGE.label}
                      </span>
                    ) : null}
                    <span className={`pharos-numeric text-xs ${deviationColorClass(event.peakBps)}`}>
                      {arrow} {event.peakFormatted}
                      {event.peerMedianPeak ? " from peer median · Lower confidence" : ""}
                      {event.unverifiedPeak ? " · Peak unverified" : ""}
                    </span>
                    <span className="ml-auto text-xs text-muted-foreground hover:text-foreground">
                      <span className="hidden sm:inline">View page </span>→
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
