import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import type { ChangelogEntry } from "@shared/types/editorial-content";
import { safeJsonLd } from "@/lib/json-ld";

/**
 * `ItemList` of weekly `Article`s for a changelog document. Every `url` and
 * `mainEntityOfPage` must resolve to an indexable archive month: structured
 * data that targets a `noindex` shard is a dead end for crawlers.
 */
export function changelogItemListJsonLd({
  name,
  description,
  entries,
  entryPath,
}: {
  name: string;
  description: string;
  entries: readonly ChangelogEntry[];
  entryPath: (entry: ChangelogEntry) => string;
}) {
  return safeJsonLd({
    "@context": "https://schema.org",
    "@type": "ItemList",
    name,
    description,
    numberOfItems: entries.length,
    itemListElement: entries.map((entry, i) => ({
      "@type": "ListItem",
      position: i + 1,
      item: {
        "@type": "Article",
        headline: entry.headline ?? `Changelog - Week of ${entry.dateRange.to}`,
        datePublished: `${entry.dateRange.to}T00:00:00Z`,
        description: entry.summary
          .map((s) => s.label)
          .slice(0, 3)
          .join("; "),
        author: { "@id": `${SITE_URL}#person-tokenbrice` },
        publisher: { "@id": `${SITE_URL}#organization` },
        url: `${SITE_URL}${entryPath(entry)}`,
        mainEntityOfPage: `${SITE_URL}${entryPath(entry)}`,
      },
    })),
  });
}
