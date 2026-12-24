import Link from "next/link";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import { isRetiredFromCatalog } from "@shared/lib/stablecoin-lifecycle";
import { TRACKED_IDS } from "@shared/lib/stablecoins/registry";
import { formatDeviationBps, formatIsoDate } from "@shared/lib/format";
import {
  DEPEG_EVENT_ENTRIES,
  type DepegEventEntry,
} from "@/lib/depeg-event-page-data";
import {
  MIN_DEPEG_PAGE_DEVIATION_BPS,
  getPeakDeviationMagnitudeBps,
  hasUnverifiedDepegPeak,
} from "@/lib/depeg-event-config";
import { DepegArchiveFilterList } from "@/app/depeg/archive/archive-filter-list";
import {
  ArchiveMonthList,
  groupItemsByMonth,
  type ArchiveEventItem,
} from "@/app/depeg/archive/archive-month-list";

const MIN_DEVIATION_PCT = (MIN_DEPEG_PAGE_DEVIATION_BPS / 100).toFixed(MIN_DEPEG_PAGE_DEVIATION_BPS % 100 === 0 ? 0 : 1);

function monthLabel(startedAt: number): string {
  return new Date(startedAt * 1000).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function toArchiveItem(event: DepegEventEntry): ArchiveEventItem {
  const peakBps = getPeakDeviationMagnitudeBps(event);
  return {
    slug: event.slug,
    stablecoinId: event.stablecoinId,
    symbol: event.symbol,
    direction: event.direction,
    monthLabel: monthLabel(event.startedAt),
    dateLabel: formatIsoDate(event.startedAt),
    peakBps,
    peakFormatted: formatDeviationBps(peakBps),
    peerMedianPeak: Boolean(event.peakBasis),
    unverifiedPeak: hasUnverifiedDepegPeak(event),
    isRetired: event.retired === true || isRetiredFromCatalog(event.stablecoinId, TRACKED_IDS),
    isDisputed: isDisputedAuditVerdict(event.provenance?.auditVerdict),
  };
}

/**
 * Complete server-rendered index of the grow-only permanent event archive.
 * Every generated event page remains crawl-discoverable from `/depeg/archive/`
 * while client hydration enables in-place coin, direction and severity filtering.
 */
export function DepegEventArchive() {
  const events: readonly DepegEventEntry[] = DEPEG_EVENT_ENTRIES;

  if (events.length === 0) return null;

  const items = events.map(toArchiveItem);
  const latestMonth = items[0]!.monthLabel;

  return (
    <section aria-labelledby="depeg-event-archive-heading" className="space-y-3">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="depeg-event-archive-heading" className="pharos-section-title">
          Permanent event index
        </h2>
        <p className="pharos-meta">
          {events.length} permanent pages · latest {latestMonth}
        </p>
      </header>
      <p className="pharos-meta">
        Confirmed events at {MIN_DEVIATION_PCT}% deviation or worse.
      </p>

      <DepegArchiveFilterList items={items} />
    </section>
  );
}

/**
 * Bounded server-rendered handoff from the live tracker to the permanent index.
 * A calendar month is a stable editorial boundary and currently keeps the
 * preview below ten entries without splitting a month across routes.
 */
export function DepegEventArchivePreview() {
  const latestGroup = groupItemsByMonth(DEPEG_EVENT_ENTRIES.map(toArchiveItem))[0];

  if (!latestGroup) return null;

  return (
    <section
      aria-labelledby="depeg-event-preview-heading"
      className="pharos-subtle-band space-y-3"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="depeg-event-preview-heading" className="pharos-section-title">
          Depeg history
        </h2>
        <p className="pharos-meta">
          {/* Public event count: reviewed disputes stay listed but do not count. */}
          {latestGroup.items.filter((item) => !item.isDisputed).length} events · {latestGroup.label}
        </p>
      </header>

      <ArchiveMonthList groups={[latestGroup]} />

      <p className="pharos-meta text-right">
        <Link
          href="/depeg/archive/"
          className="pharos-prose-link font-medium text-foreground"
        >
          Browse all {DEPEG_EVENT_ENTRIES.length} event pages →
        </Link>
      </p>
    </section>
  );
}
