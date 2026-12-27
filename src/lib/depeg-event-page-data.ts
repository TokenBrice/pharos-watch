import type { DepegEventEntry } from "@shared/types/peg";
import { CASE_STUDY_BY_DEPEG_SLUG } from "@/lib/case-studies";
import { buildNoindexDepegEventSlugs } from "@/lib/depeg-event-noindex";
import { DEPEG_EVENT_DATA_DIR, readDepegEventPageEntries } from "@/lib/depeg-event-snapshot";
import {
  buildSameDayDirectionCollisionSlugs,
  DEPEG_COLLISION_CONTENT_REVISED_AT_SECONDS,
} from "@/lib/depeg-event-display";

export type { DepegEventEntry } from "@shared/types/peg";

function readDepegEventEntries(): readonly DepegEventEntry[] {
  try {
    return readDepegEventPageEntries();
  } catch (cause) {
    throw new Error(
      `Failed to read depeg events from ${DEPEG_EVENT_DATA_DIR}; run scripts/maintenance/sync-depeg-events.ts before building.`,
      { cause },
    );
  }
}

/**
 * Three distinct sets:
 * (i) the recorded ledger, `DEPEG_EVENT_ENTRIES`: incident numbering, the
 *     archive and `feed/depeg.xml` read it;
 * (ii) the static dossiers, `STATIC_DEPEG_EVENT_ENTRIES`: every ledger entry
 *     keeps its exported page, open or closed, indexable or not, so no
 *     published or archive-linked event URL ever disappears;
 * (iii) the indexable set, `INDEXABLE_DEPEG_EVENT_ENTRIES`: the sitemap and
 *     route inventory. The rest is served `noindex, follow`.
 */
export const DEPEG_EVENT_ENTRIES: readonly DepegEventEntry[] = readDepegEventEntries();

export const STATIC_DEPEG_EVENT_ENTRIES: readonly DepegEventEntry[] = DEPEG_EVENT_ENTRIES;

export const NOINDEX_DEPEG_EVENT_SLUGS: ReadonlySet<string> = buildNoindexDepegEventSlugs(
  STATIC_DEPEG_EVENT_ENTRIES,
  new Set(Object.keys(CASE_STUDY_BY_DEPEG_SLUG)),
);

/** Event pages listed in the sitemap and public route inventory. */
export const INDEXABLE_DEPEG_EVENT_ENTRIES: readonly DepegEventEntry[] = STATIC_DEPEG_EVENT_ENTRIES.filter(
  (event) => !NOINDEX_DEPEG_EVENT_SLUGS.has(event.slug),
);

const eventsByStablecoinIdCache = new WeakMap<
  readonly DepegEventEntry[],
  ReadonlyMap<string, readonly DepegEventEntry[]>
>();

function getEventsByStablecoinId(
  entries: readonly DepegEventEntry[],
): ReadonlyMap<string, readonly DepegEventEntry[]> {
  const cached = eventsByStablecoinIdCache.get(entries);
  if (cached) return cached;

  const byCoin = new Map<string, DepegEventEntry[]>();
  for (const event of entries) {
    let list = byCoin.get(event.stablecoinId);
    if (!list) {
      list = [];
      byCoin.set(event.stablecoinId, list);
    }
    list.push(event);
  }
  eventsByStablecoinIdCache.set(entries, byCoin);
  return byCoin;
}

const EXPLORE_DEPEG_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * The coin's newest permanent depeg event pages ("USDC depeg Mar 2023").
 */
export function buildExploreDepegEventLinks(
  coinId: string,
  symbol: string,
  limit = 5,
): Array<{ href: string; label: string }> {
  return (getEventsByStablecoinId(DEPEG_EVENT_ENTRIES).get(coinId) ?? [])
    .slice(0, limit)
    .map((event) => ({
      href: `/depeg/${event.slug}/`,
      label: `${symbol} depeg ${EXPLORE_DEPEG_DATE_FORMATTER.format(new Date(event.startedAt * 1000))}`,
    }));
}

export const COLLIDING_DEPEG_EVENT_SLUGS: ReadonlySet<string> =
  buildSameDayDirectionCollisionSlugs(DEPEG_EVENT_ENTRIES);

export { DEPEG_COLLISION_CONTENT_REVISED_AT_SECONDS };

export const eventBySlug: ReadonlyMap<string, DepegEventEntry> = new Map(
  DEPEG_EVENT_ENTRIES.map((event) => [event.slug, event] as const),
);

/**
 * Link destination for a curated depeg slug: its permanent event page when one
 * was generated, otherwise the tracker. Only a permanent page takes the link.
 */
export function resolveDepegEventHref(slug: string): { href: string; permanent: boolean } {
  return eventBySlug.has(slug) ? { href: `/depeg/${slug}/`, permanent: true } : { href: "/depeg/", permanent: false };
}

/**
 * Incident numbers for confirmed event pages.
 *
 * Assigned in chronological order — the oldest confirmed event is Incident #1,
 * counting forward. Numbers are stable across rebuilds as long as a slug stays
 * confirmed; if an event is rejected later, numbers downstream shift by one,
 * which is acceptable because rejected events lose their permanent URL too.
 *
 * The chronological direction (ascending, not the sync-script's descending
 * order) is the canonical convention for serial publication numbering.
 */
const INCIDENT_NUMBER_BY_SLUG: ReadonlyMap<string, number> = (() => {
  const ascending = [...DEPEG_EVENT_ENTRIES].sort((a, b) => {
    if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
    return a.slug.localeCompare(b.slug);
  });
  return new Map(ascending.map((event, index) => [event.slug, index + 1] as const));
})();

export function formatIncidentNumber(slug: string): string | null {
  const number = INCIDENT_NUMBER_BY_SLUG.get(slug);
  if (number == null) return null;
  return String(number).padStart(3, "0");
}
