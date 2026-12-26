import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight, BookMarked, BookOpen, Lightbulb, Unlink } from "lucide-react";
import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import { countActiveByArchetype } from "@shared/lib/stablecoins/by-mechanism";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { BLOG_POSTS } from "@/data/blog";
import { CASE_STUDY_LIST, CASE_STUDY_OUTCOME_COUNTS } from "@/lib/case-studies";
import { PUBLISHED_FAILURE_SCENARIOS } from "@/lib/failure-scenario-index";
import { buildCollectionItemListJsonLd, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata } from "@/lib/page-metadata";
import { JsonLdScript } from "@/components/json-ld-script";
import { SeeAlsoFooter } from "@/components/see-also-footer";
import { LearnHero } from "./_shared/learn-hero";
import { LearnPageShell } from "./_shared/learn-page-shell";
import { SectionHeading, SectionKicker } from "./_shared/section-primitives";

const HUB_PATH = "/learn/";

const HUB_DESCRIPTION =
  "Explore stablecoin mechanisms, depeg case studies, hypothetical failure scenarios, and blog dispatches on the Pharos API and Safety Scores.";

export const metadata: Metadata = buildPageMetadata({
  title: "Stablecoin Research, Mechanisms & Case Studies",
  description: HUB_DESCRIPTION,
  canonical: HUB_PATH,
});

interface LearnTrack {
  readonly key: string;
  readonly href: string;
  readonly kicker: string;
  readonly title: string;
  readonly description: string;
  readonly count: number;
  readonly countLabel: string;
  readonly detail: string;
  readonly cta: string;
  readonly icon: typeof Lightbulb;
}

export default function LearnHubPage() {
  const activeByArchetype = countActiveByArchetype();
  const activeCoinsClassified = MECHANISM_ARCHETYPE_VALUES.reduce(
    (sum, archetype) => sum + activeByArchetype[archetype],
    0,
  );
  const mechanismCount = MECHANISM_ARCHETYPE_VALUES.length;
  const caseStudyCount = CASE_STUDY_LIST.length;
  const scenarioCount = PUBLISHED_FAILURE_SCENARIOS.length;
  const dispatchCount = BLOG_POSTS.length;
  const dispatchLabel = dispatchCount === 1 ? "dispatch" : "dispatches";
  const totalPublishedEntries = mechanismCount + caseStudyCount + scenarioCount + dispatchCount;

  const tracks: readonly LearnTrack[] = [
    {
      key: "mechanisms",
      href: "/learn/mechanisms/",
      kicker: "Track 01 · Architecture",
      title: "Mechanism Explainers",
      description:
        "How every tracked stablecoin design maintains its peg, where its reserve or protocol structure breaks under stress, and which Pharos signals move first.",
      count: mechanismCount,
      countLabel: "explainers",
      detail: `Covers ${activeCoinsClassified} classified active coins across ${mechanismCount} designs.`,
      cta: "Browse mechanism explainers",
      icon: Lightbulb,
    },
    {
      key: "case-studies",
      href: "/learn/case-studies/",
      kicker: "Track 02 · History",
      title: "Depeg & Failure Case Studies",
      description:
        "Chronological retrospectives of historical depegs, regulatory exits, bridge failures, and wind-downs, anchored to primary sources and Pharos archive data.",
      count: caseStudyCount,
      countLabel: "case studies",
      detail: `${CASE_STUDY_OUTCOME_COUNTS.survived} survived, ${CASE_STUDY_OUTCOME_COUNTS.wounded} wounded, ${CASE_STUDY_OUTCOME_COUNTS.died} died.`,
      cta: "Read case studies",
      icon: BookMarked,
    },
    {
      key: "scenarios",
      href: "/learn/scenarios/",
      kicker: "Track 03 · Stress paths",
      title: "Failure Scenarios",
      description:
        "Curated hypothetical stress analyses showing step-by-step paths by which selected stablecoins could break, with pinned block evidence and explicit falsifiers.",
      count: scenarioCount,
      countLabel: scenarioCount === 1 ? "dossier" : "dossiers",
      detail: "Hypothetical analyses only. Not predictions and not Safety Score inputs.",
      cta: "Inspect failure scenarios",
      icon: Unlink,
    },
    {
      key: "blog",
      href: "/blog/",
      kicker: "Track 04 · Product & methodology",
      title: "Pharos Blog",
      description:
        "How teams use the Pharos API, what changed in the Safety Score methodology, and how Pharos funds its infrastructure.",
      count: dispatchCount,
      countLabel: dispatchLabel,
      detail: "Examples include depeg alerts, vault exposure limits, and issuer scores.",
      cta: "Browse the blog",
      icon: BookOpen,
    },
  ];

  const recentDispatches = BLOG_POSTS.slice(0, 4);

  const collectionJsonLd = safeJsonLd(
    buildCollectionItemListJsonLd({
      url: `${SITE_ORIGIN}${HUB_PATH}`,
      name: "Pharos Learn",
      description: HUB_DESCRIPTION,
      itemListName: "Pharos Learn Knowledge Tracks",
      entries: tracks.map((track) => ({
        url: `${SITE_ORIGIN}${track.href}`,
        name: track.title,
        item: {
          "@type": "CollectionPage",
          "@id": `${SITE_ORIGIN}${track.href}`,
          name: track.title,
          description: track.description,
          url: `${SITE_ORIGIN}${track.href}`,
        },
      })),
    }),
  );

  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Learn", url: HUB_PATH },
      ]}
      eyebrow="Knowledge base"
      title="Pharos Learn"
      subtitle="Learn how stablecoins hold their pegs, study past depegs, explore hypothetical failures, and follow updates from the Pharos team."
      titleClassName="max-w-[24ch]"
    >
      <JsonLdScript json={collectionJsonLd} />
      <LearnHero
        beamLabel="Published reference entries"
        beamValue={totalPublishedEntries}
        subKicker="Across 4 knowledge tracks"
        sub={
          <p className="pharos-meta text-sm">
            <span className="pharos-numeric font-medium text-foreground">{mechanismCount}</span> mechanisms
            <span aria-hidden="true" className="px-1.5 text-muted-foreground/50">·</span>
            <span className="pharos-numeric font-medium text-foreground">{caseStudyCount}</span> case studies
            <span aria-hidden="true" className="px-1.5 text-muted-foreground/50">·</span>
            <span className="pharos-numeric font-medium text-foreground">{scenarioCount}</span> scenarios
            <span aria-hidden="true" className="px-1.5 text-muted-foreground/50">·</span>
            <span className="pharos-numeric font-medium text-foreground">{dispatchCount}</span> {dispatchLabel}
          </p>
        }
        ariaLabel="Pharos Learn coverage"
      />

      <section aria-labelledby="learn-tracks-heading" className="space-y-5">
        <div className="space-y-2">
          <SectionKicker>Knowledge tracks</SectionKicker>
          <SectionHeading id="learn-tracks-heading">
            Four ways to study stablecoin risk
          </SectionHeading>
          <p className="max-w-[68ch] text-sm leading-relaxed text-muted-foreground">
            Start with a mechanism explainer, compare a past depeg with a hypothetical scenario, or see how teams use Pharos data to manage risk.
          </p>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {tracks.map((track) => {
            const Icon = track.icon;
            return (
              <Link
                key={track.key}
                href={track.href}
                className="pharos-card-shell pharos-interactive-card pharos-focus-ring group flex h-full flex-col p-5 sm:p-6"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
                    <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-foreground/80" />
                    <span>{track.kicker}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    <span className="pharos-numeric font-semibold text-foreground">{track.count}</span>{" "}
                    {track.countLabel}
                  </span>
                </div>
                <h3 className="pharos-display mt-3 text-xl font-bold tracking-tight text-foreground transition-colors group-hover:text-brand-accent-text">
                  {track.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  {track.description}
                </p>
                <p className="mt-4 border-t border-border/40 pt-3 text-xs text-muted-foreground">
                  {track.detail}
                </p>
                <span className="mt-auto inline-flex items-center gap-1 pt-4 text-xs font-medium text-muted-foreground transition-colors group-hover:text-foreground">
                  {track.cta}
                  <ArrowUpRight
                    className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
              </Link>
            );
          })}
        </div>
      </section>

      {recentDispatches.length > 0 ? (
        <section aria-labelledby="learn-recent-dispatches-heading" className="space-y-5 border-t border-border/60 pt-8">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-2">
              <SectionKicker>From the Pharos team</SectionKicker>
              <SectionHeading id="learn-recent-dispatches-heading">
                Recent blog dispatches
              </SectionHeading>
            </div>
            <Link
              href="/blog/"
              className="pharos-focus-ring inline-flex items-center gap-1 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              All {dispatchCount} {dispatchLabel}
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
          <ol className="grid gap-4 md:grid-cols-2">
            {recentDispatches.map((post) => (
              <li key={post.slug}>
                <Link
                  href={`/blog/${post.slug}/`}
                  className="pharos-card-shell pharos-interactive-card pharos-focus-ring group flex h-full flex-col p-5"
                >
                  <p className="pharos-meta">
                    <time dateTime={post.datePublished} className="pharos-numeric">
                      {post.datePublished}
                    </time>
                  </p>
                  <h3 className="mt-2 text-base font-semibold leading-snug text-foreground transition-colors group-hover:text-brand-accent-text">
                    {post.title}
                  </h3>
                  <p className="mt-2 line-clamp-3 text-sm leading-relaxed text-muted-foreground">
                    {post.description}
                  </p>
                  <span className="mt-auto inline-flex items-center gap-1 pt-4 text-xs font-medium text-muted-foreground transition-colors group-hover:text-foreground">
                    Read dispatch
                    <ArrowUpRight
                      className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      <SeeAlsoFooter route={HUB_PATH} />
    </LearnPageShell>
  );
}
