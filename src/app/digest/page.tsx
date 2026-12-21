import type { Metadata } from "next";
import Link from "next/link";
import { Send } from "lucide-react";
import { BreadcrumbJsonLd } from "@/components/breadcrumb-json-ld";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { JsonLdScript } from "@/components/json-ld-script";
import { DigestArchiveClient } from "@/components/digest/digest-archive-client";
import { DigestNameplateLive } from "@/components/digest/digest-nameplate-live";
import { DigestColophon } from "@/components/digest/digest-colophon";
import { PreferredSourcePrompt } from "@/components/preferred-source-prompt";
import { buildCollectionItemListJsonLd, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { digestMonthKey, formatDigestMonthLabel } from "@/lib/digest";
import { digestDisplay } from "@/lib/fonts/digest";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { DIGEST_CORRECTIONS, DIGEST_ENTRIES, INDEXABLE_DIGEST_ENTRIES, LATEST_DAILY_DIGEST, STATIC_DIGEST_DATES, isDigestIndexable, resolveDigestHref } from "@/lib/digest-registry";

export const metadata: Metadata = buildPageMetadata({
  title: "Daily Digest Archive: Stablecoin Recaps",
  description:
    "Browse the full Pharos archive of daily stablecoin recaps, from major depegs and supply shifts to slower structural risk changes across the market.",
  canonical: "/digest/",
});

export default function DigestArchivePage() {
  const months = new Map<string, (typeof DIGEST_ENTRIES)[number][]>();
  for (const entry of DIGEST_ENTRIES) {
    if (isDigestIndexable(entry)) continue;
    const month = digestMonthKey(entry.generatedAt);
    const entries = months.get(month) ?? [];
    entries.push(entry);
    months.set(month, entries);
  }

  return (
    <div className={`${digestDisplay.variable} mx-auto flex max-w-4xl flex-col gap-6`}>
      <BreadcrumbJsonLd
        items={[
          { name: "Home", url: "/" },
          { name: "Daily Digest Archive", url: "/digest/" },
        ]}
      />
      <JsonLdScript
        json={safeJsonLd(
            buildCollectionItemListJsonLd({
              url: `${SITE_URL}/digest/`,
              name: "Daily Digest Archive",
              description: "Every Pharos stablecoin recap, newest first.",
              itemListName: "Pharos Digest Archive",
              // Each edition page carries its own body; repeating every body
              // here only bloated the archive. A correction keeps its excerpt so
              // the list never restates a retracted claim without the retraction.
              entries: DIGEST_ENTRIES.map((entry) => {
                const correction = DIGEST_CORRECTIONS.get(entry.date)?.excerpt;
                const title = entry.title.trim() || (entry.digestType === "weekly" ? "Weekly Recap" : "Daily Digest");
                return {
                  item: {
                    "@type": "WebPage",
                    "@id": `${SITE_URL}${resolveDigestHref(entry.date)}`,
                    name: title,
                    url: `${SITE_URL}${resolveDigestHref(entry.date)}`,
                    ...(correction ? { description: correction } : {}),
                  },
                };
              }),
            }),
          )}
      />

      <DigestNameplateLive initialLead={LATEST_DAILY_DIGEST} />

      <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-sm text-muted-foreground">
        <Send className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
        <span>Wake up to the daily digest in your feed.</span>
        <Link
          href="/pharoswatchbot/#channel"
          className="pharos-focus-ring rounded-sm font-medium text-foreground underline underline-offset-4 transition-colors hover:text-foreground/80"
        >
          Join the Telegram channel&nbsp;&rarr;
        </Link>
      </p>

      <DigestArchiveClient
        initialLead={LATEST_DAILY_DIGEST}
        initialLatestWeekly={INDEXABLE_DIGEST_ENTRIES[0]}
        staticDates={[...STATIC_DIGEST_DATES]}
        corrections={Object.fromEntries(DIGEST_CORRECTIONS)}
      />

      <nav aria-labelledby="digest-static-index" className="space-y-3 border-t border-border pt-6">
        <h2 id="digest-static-index" className="text-lg font-semibold">Complete edition index</h2>
        <div className="space-y-2">
          <DisclosurePanel
            variant="inset"
            data-section="weekly-index"
            summary={
              <span>
                Weekly recaps{" "}
                <span className="text-muted-foreground">({INDEXABLE_DIGEST_ENTRIES.length} editions)</span>
              </span>
            }
          >
            <ul className="space-y-2.5 text-sm">
              {INDEXABLE_DIGEST_ENTRIES.map((entry) => (
                <li key={entry.date}>
                  <Link href={resolveDigestHref(entry.date)} prefetch={false} className="pharos-focus-ring rounded-sm underline underline-offset-4 hover:text-foreground/80">
                    {entry.title.trim() || "Weekly Recap"}
                  </Link>
                  <span className="ml-2 text-xs text-muted-foreground">{entry.date.slice(0, 10)}</span>
                </li>
              ))}
            </ul>
          </DisclosurePanel>

          <div data-section="daily-month-index" className="space-y-2">
            {Array.from(months, ([month, entries]) => (
              <DisclosurePanel
                key={month}
                variant="inset"
                summary={
                  <span>
                    {formatDigestMonthLabel(month)}{" "}
                    <span className="text-muted-foreground">
                      ({entries.length} {entries.length === 1 ? "edition" : "editions"})
                    </span>
                  </span>
                }
              >
                <ul className="space-y-2.5 text-sm">
                  {entries.map((entry) => (
                    <li key={entry.date}>
                      <Link href={resolveDigestHref(entry.date)} prefetch={false} className="pharos-focus-ring rounded-sm underline underline-offset-4 hover:text-foreground/80">
                        {entry.title.trim() || "Daily Digest"}
                      </Link>
                      <span className="ml-2 text-xs text-muted-foreground">{entry.date}</span>
                    </li>
                  ))}
                </ul>
              </DisclosurePanel>
            ))}
          </div>
        </div>
      </nav>

      <PreferredSourcePrompt />

      <DigestColophon />
    </div>
  );
}
