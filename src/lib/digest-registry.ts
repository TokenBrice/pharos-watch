import digests from "../../data/digests.json";
import {
  DigestStoredSnapshotSchema,
  type DigestContentEntry,
} from "@shared/types/digest";

function compareDigestEntries(left: DigestContentEntry, right: DigestContentEntry): number {
  return right.generatedAt - left.generatedAt || right.date.localeCompare(left.date);
}

/** Checked-in digest artifacts, normalized once into deterministic newest-first order. */
export const DIGEST_ENTRIES: readonly DigestContentEntry[] = Object.freeze(
  DigestStoredSnapshotSchema.parse(digests).sort(compareDigestEntries),
);

export const DIGEST_BY_DATE: ReadonlyMap<string, DigestContentEntry> = new Map(
  DIGEST_ENTRIES.map((entry) => [entry.date, entry]),
);

export const DIGEST_CORRECTIONS: ReadonlyMap<string, { date: string; text: string; excerpt: string }> = new Map([
  ["2026-03-01", {
    date: "2026-11-18",
    text: "The two KAU readings (events 76764 and 76716) and one KAG reading (event 76729) came from comparisons against closed gold and silver reference markets. Pharos removed all three events in the November 16, 2026 archive refresh and retracts this edition’s description of them as market volatility.",
    excerpt: "Pharos retracted two KAU depeg claims and one KAG claim that used closed metal markets.",
  }],
]);

export const DIGEST_DATES: ReadonlySet<string> = new Set(DIGEST_BY_DATE.keys());

/**
 * Weekly recaps are the indexable digest unit. Daily detail pages serve
 * `noindex, follow` from publication and never enter the sitemap. The latest
 * 30 dailies have standalone files. The rolling window controls only file
 * existence, and older dailies remain readable at their archive fragments.
 */
export function isDigestIndexable(entry: DigestContentEntry): boolean {
  return entry.digestType === "weekly";
}

export const INDEXABLE_DIGEST_ENTRIES: readonly DigestContentEntry[] = Object.freeze(
  DIGEST_ENTRIES.filter(isDigestIndexable),
);

const DAILY_DIGEST_ENTRIES = DIGEST_ENTRIES.filter((entry) => !isDigestIndexable(entry));
export const LATEST_DAILY_DIGEST = DAILY_DIGEST_ENTRIES[0] ?? DIGEST_ENTRIES[0];

export const STATIC_DIGEST_DATES: ReadonlySet<string> = new Set([
  ...INDEXABLE_DIGEST_ENTRIES.map((entry) => entry.date),
  ...DAILY_DIGEST_ENTRIES.slice(0, 30).map((entry) => entry.date),
]);

export function isStaticDigestEdition(date: string): boolean {
  return STATIC_DIGEST_DATES.has(date);
}

export function resolveDigestHref(date: string): string {
  return isStaticDigestEdition(date) ? `/digest/${date}/` : `/digest/#date=${date}`;
}
