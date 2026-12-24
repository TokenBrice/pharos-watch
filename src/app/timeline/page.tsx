import type { Metadata } from "next";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { buildPageMetadata } from "@/lib/page-metadata";
import { TimelineClient } from "./client";

const TIMELINE_DESCRIPTION =
  "Browse confirmed stablecoin events in one timeline: depegs, freezes, score changes, methodology updates, severity filters, classes, and linked Pharos context.";

export const metadata: Metadata = buildPageMetadata({
  title: "Stablecoin Events Timeline: Depegs, Freezes, Grades",
  description: TIMELINE_DESCRIPTION,
  canonical: "/timeline/",
  // Kept as a nav tool but out of the index (2026-10-11): the static shell is
  // ~40 words and the homepage tape, coin pages and /depeg/ carry the events.
  // No structured data either (2026-12-21): a noindex route has nothing to
  // earn from a typed ItemList, so the page ships without it.
  robots: { index: false, follow: true },
});

export default function TimelinePage() {
  return (
    <FeaturePageShell
      breadcrumbName="Timeline"
      path="/timeline/"
      title="Timeline"
      leadParagraphs={[
        "Every confirmed event across tracked stablecoins, newest first. Defaults to notice+ severity; drop the floor or widen the window to see more.",
      ]}
    >
      <TimelineClient />
    </FeaturePageShell>
  );
}
