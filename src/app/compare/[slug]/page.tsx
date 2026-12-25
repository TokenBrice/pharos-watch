import Link from "next/link";
import { ArrowRight, Bell, Code2, Rss } from "lucide-react";
import { BACKING_LABELS_SHORT, GOVERNANCE_LABELS_SHORT, getProofOfReservesLabel } from "@shared/lib/classification";
import { describeTrackedChains } from "@shared/lib/stablecoins/deployment-counts";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import { BackToSource } from "@/components/back-to-source";
import { CiteThisPage } from "@/components/cite-this-page";
import { FaqSection } from "@/components/faq-section";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { JsonLdScript } from "@/components/json-ld-script";
import { Button } from "@/components/ui/button";
import {
  TableBody,
  TableCaption,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import {
  buildComparisonAtAGlanceRows,
  buildComparisonFaqItems,
  buildComparisonResearchLinks,
  buildComparisonSnippetAnswer,
  buildStaticComparisonJsonLd,
  getStaticComparisonPagesForCoin,
  hasComparisonEvidenceRows,
  STATIC_COMPARISON_PAGE_BY_SLUG,
  STATIC_COMPARISON_PAGES,
  type ComparisonRowSource,
} from "@/lib/compare-pages";
import { buildComparePrefillUrl } from "@/lib/compare-links";
import sitemapDates from "@/generated/sitemap-dates.json";
import { PUBLIC_DATASET_CURRENT_DATE, PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { safeJsonLd } from "@/lib/json-ld";
import { PEG_SLUGS } from "@/lib/peg-landing";
import { getSnapshotSafetyAssessment } from "@/lib/safety-grade-snapshot";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { buildBackingTaxonomyUrl, buildGovernanceTaxonomyUrl } from "@/lib/stablecoin-taxonomy-urls";
import { buildStablecoinUrl } from "@shared/lib/urls";

function ComparisonCell({
  text,
  sources,
  accessiblePrefix,
}: {
  text: string;
  sources?: readonly ComparisonRowSource[];
  accessiblePrefix: string;
}) {
  return (
    <>
      <span>{text}</span>
      {sources && sources.length > 0 ? (
        <span className="mt-1 flex flex-wrap gap-1 text-xs">
          {sources.map((source, index) => (
            <a
              key={`${source.href}-${index}`}
              href={source.href}
              title={source.label}
              aria-label={`${accessiblePrefix}: ${source.label}`}
              className="pharos-focus-ring rounded-sm underline underline-offset-4 hover:text-foreground"
            >
              [{index + 1}]
            </a>
          ))}
        </span>
      ) : null}
    </>
  );
}

function StaticComparisonContent(page: (typeof STATIC_COMPARISON_PAGES)[number]) {
  const title = `${page.left.name} (${page.left.symbol}) vs ${page.right.name} (${page.right.symbol})`;
  // One build-time clock feeds both the evidence projection and its JSON-LD.
  const comparisonRows = buildComparisonAtAGlanceRows(page);
  const hasDatedGrades = getSnapshotSafetyAssessment(page.left.id) && getSnapshotSafetyAssessment(page.right.id);
  // The evidence-scoped note describes rows only the pilot pairs carry; a
  // structural-only pair keeps its StablecoinMeta provenance note.
  const evidenceNote = hasComparisonEvidenceRows(comparisonRows);
  const faqItems = buildComparisonFaqItems(page);
  const researchLinks = buildComparisonResearchLinks(page);
  const snippetAnswer = buildComparisonSnippetAnswer(page);
  const liveCompareHref = buildComparePrefillUrl([page.left.id, page.right.id]);
  const detailHrefByCoinId = new Map(
    [page.left, page.right].map((coin) => [coin.id, buildStablecoinUrl(coin.id)]),
  );
  const pegSlug = PEG_SLUGS[page.left.flags.pegCurrency];
  // Compare pages had no links to each other; every other curated pair for
  // either coin, editorial briefs first.
  const relatedComparisons = [page.left, page.right]
    .map((coin) => ({
      coin,
      pages: getStaticComparisonPagesForCoin(coin.id).filter((candidate) => candidate.slug !== page.slug),
    }))
    .filter((group) => group.pages.length > 0);
  const taxonomyLinks = [
    {
      href: buildGovernanceTaxonomyUrl(page.left.flags.governance),
      label: `${GOVERNANCE_LABELS_SHORT[page.left.flags.governance]} stablecoins`,
    },
    {
      href: buildGovernanceTaxonomyUrl(page.right.flags.governance),
      label: `${GOVERNANCE_LABELS_SHORT[page.right.flags.governance]} stablecoins`,
    },
    {
      href: buildBackingTaxonomyUrl(page.left.flags.backing),
      label: `${BACKING_LABELS_SHORT[page.left.flags.backing]} stablecoins`,
    },
    {
      href: buildBackingTaxonomyUrl(page.right.flags.backing),
      label: `${BACKING_LABELS_SHORT[page.right.flags.backing]} stablecoins`,
    },
  ].filter((link, index, links) => links.findIndex((candidate) => candidate.href === link.href) === index);

  return (
    <FeaturePageShell
      breadcrumbName={page.shortTitle}
      path={page.href}
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Compare", url: "/compare/" },
        { name: page.shortTitle, url: page.href },
      ]}
      title={title}
      leadParagraphs={[page.intro]}
      headerSupplement={<BackToSource />}
      preface={
        <JsonLdScript json={safeJsonLd(buildStaticComparisonJsonLd(page, comparisonRows))} />
      }
    >
      <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.58fr)]">
        <div className="pharos-card-shell px-4 py-4">
          <p className="pharos-label">Comparison brief</p>
          <p className="mt-3 max-w-4xl text-sm leading-relaxed text-muted-foreground">{page.summary}</p>
          <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
            <Button asChild size="sm" className="gap-2">
              <Link href={liveCompareHref}>
                Open live compare
                <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
              </Link>
            </Button>
            <Link
              href={`/pharoswatchbot/?coin=${encodeURIComponent(page.left.id)}#builder`}
              className="pharos-focus-ring pharos-control-pill inline-flex min-h-9 items-center gap-2 px-3 py-1.5 text-xs font-medium text-foreground"
            >
              <Bell aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
              Telegram alerts
            </Link>
            <a
              href="/feed/digest.xml"
              className="pharos-focus-ring pharos-control-pill inline-flex min-h-9 items-center gap-2 px-3 py-1.5 text-xs font-medium text-foreground"
            >
              <Rss aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
              Digest RSS
            </a>
            <Link
              href="/api/"
              className="pharos-focus-ring pharos-control-pill inline-flex min-h-9 items-center gap-2 px-3 py-1.5 text-xs font-medium text-foreground"
            >
              <Code2 aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
              API access
            </Link>
          </div>
        </div>

        <aside
          className="pharos-card-shell px-4 py-4"
          aria-labelledby="comparison-short-answer-title"
        >
          <p className="pharos-label">Short answer</p>
          <h2 id="comparison-short-answer-title" className="mt-1 text-lg font-semibold tracking-tight text-foreground">
            {snippetAnswer.question}
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{snippetAnswer.answer}</p>
          <p className="mt-3 border-t border-border/50 pt-3 text-xs leading-relaxed text-muted-foreground">
            {snippetAnswer.caveat}
          </p>
        </aside>
      </section>

      {page.editorial && (
        <section className="space-y-4" aria-labelledby="comparison-differences-title">
          <h2 id="comparison-differences-title" className="text-lg font-semibold">What differs in practice</h2>
          {page.editorial.sections.map((section) => (
            <article key={section.question} className="pharos-card-shell px-4 py-4">
              <h3 className="text-base font-semibold text-foreground">{section.question}</h3>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{section.answer}</p>
              <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-xs">
                {section.sources.map((source) => (
                  <li key={source.href}>
                    <a href={source.href} className="pharos-focus-ring rounded-sm text-muted-foreground underline underline-offset-4 hover:text-foreground">
                      {source.label}
                    </a>
                  </li>
                ))}
              </ul>
            </article>
          ))}
          <p className="text-xs text-muted-foreground">
            Issuer sources checked <time dateTime={page.editorial.sourcesCheckedAt}>{page.editorial.sourcesCheckedAt}</time>.
            {" "}These describe product mechanics and terms, not an independent audit or a live reserve snapshot.
          </p>
        </section>
      )}

      <section className="grid gap-4 lg:grid-cols-2">
        {[page.left, page.right].map((coin) => (
          <article key={coin.id} className="pharos-card-shell px-4 py-4">
            <p className="pharos-label">{coin.symbol}</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-foreground">{coin.name}</h2>
            <ul className="mt-3 space-y-2 text-sm text-muted-foreground">
              <li>{coin.flags.yieldBearing ? "Yield-bearing design" : "Non-yield-bearing design"}</li>
              <li>Tracked chains: {describeTrackedChains(coin)}</li>
              <li>
                {getProofOfReservesLabel(coin.proofOfReserves) ?? "No linked proof-of-reserves provider"}
              </li>
            </ul>
            <Link
              href={detailHrefByCoinId.get(coin.id) ?? buildStablecoinUrl(coin.id)}
              className="pharos-focus-ring mt-4 inline-flex text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {/* Single span: inline-flex containers drop the whitespace between
                  SSR text nodes, collapsing "Open Tether (USDT) profile". */}
              <span>Open {coin.name} ({coin.symbol}) profile &rarr;</span>
            </Link>
          </article>
        ))}
      </section>

      <section className="space-y-3">
        <div className="space-y-1.5">
          <h2 className="pharos-label">At a glance</h2>
          <p className="text-sm text-muted-foreground">
            Static structural differences between the two stablecoins before you switch to the live comparison tool.
          </p>
        </div>
        <TableFrame
          tableId="static-compare-at-a-glance"
          testId="static-compare-at-a-glance-table"
          chrome="bare"
          className="overflow-hidden rounded-xl border border-border/60"
          tableClassName="md:table-fixed"
          viewportProps={{ mobileScrollHint: false, scrollShadow: false, compactBottomPadding: false }}
        >
          <TableCaption className="sr-only">{page.shortTitle} comparison summary</TableCaption>
          <TableHeader className="bg-muted/35 text-left [&_tr]:border-0">
            <TableRow className="border-0 hover:bg-transparent">
              <TableHead className="px-4 py-3 font-medium text-muted-foreground md:w-[28%]">Metric</TableHead>
              <TableHead className="px-4 py-3 font-medium text-foreground md:w-[36%]">{page.left.symbol}</TableHead>
              <TableHead className="px-4 py-3 font-medium text-foreground md:w-[36%]">{page.right.symbol}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {comparisonRows.map((row) => (
              <TableRow key={row.label} className="border-t border-border/50 align-top">
                <TableHead scope="row" className="whitespace-normal px-4 py-3 font-medium text-foreground">
                  {row.label}
                </TableHead>
                <TableCell
                  className={
                    row.label === "Tracked chains"
                      ? "pharos-numeric whitespace-normal px-4 py-3 text-muted-foreground"
                      : "whitespace-normal px-4 py-3 text-muted-foreground"
                  }
                >
                  <ComparisonCell
                    text={row.left}
                    sources={row.leftSources}
                    accessiblePrefix={`${page.left.symbol} ${row.label}`}
                  />
                </TableCell>
                <TableCell
                  className={
                    row.label === "Tracked chains"
                      ? "pharos-numeric whitespace-normal px-4 py-3 text-muted-foreground"
                      : "whitespace-normal px-4 py-3 text-muted-foreground"
                  }
                >
                  <ComparisonCell
                    text={row.right}
                    sources={row.rightSources}
                    accessiblePrefix={`${page.right.symbol} ${row.label}`}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </TableFrame>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {evidenceNote ? (
            <>
              Report periods and redemption review dates refer to the linked evidence. Fees describe issuer or protocol
              charges; bank, network and delivery costs may apply.
            </>
          ) : (
            <>
              Source: checked-in StablecoinMeta profile fields in the current Pharos build. Static deployment counts and
              reserve-provider labels are structural context; open the live detail and compare tools for current market,
              peg, liquidity, and reserve freshness.
            </>
          )}
        </p>
      </section>

      <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="pharos-card-shell space-y-3 px-4 py-4">
          <h2 className="pharos-label">Research links</h2>
          <div className="flex flex-col gap-2">
            {researchLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="pharos-focus-ring rounded-xl border border-border/60 bg-background/70 px-3 py-2 text-sm transition-colors hover:bg-accent"
              >
                {link.label}
              </Link>
            ))}
          </div>
        </div>

        <div className="pharos-card-shell space-y-3 px-4 py-4">
          <h2 className="pharos-label">Related taxonomies</h2>
          <div className="flex flex-col gap-2">
            {taxonomyLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="pharos-focus-ring rounded-xl border border-border/60 bg-background/70 px-3 py-2 text-sm transition-colors hover:bg-accent"
              >
                {link.label}
              </Link>
            ))}
            {pegSlug && (
              <Link
                href={`/stablecoins/${pegSlug}/`}
                className="pharos-focus-ring rounded-xl border border-border/60 bg-background/70 px-3 py-2 text-sm transition-colors hover:bg-accent"
              >
                Explore all {page.left.flags.pegCurrency} stablecoins
              </Link>
            )}
          </div>
        </div>
      </section>

      {relatedComparisons.length > 0 && (
        <section className="space-y-3" aria-labelledby="related-comparisons-title">
          <h2 id="related-comparisons-title" className="pharos-label">Related comparisons</h2>
          <div className="grid gap-4 lg:grid-cols-2">
            {relatedComparisons.map((group) => (
              <div key={group.coin.id} className="pharos-card-shell space-y-3 px-4 py-4">
                <h3 className="text-sm font-semibold text-foreground">More {group.coin.symbol} comparisons</h3>
                <ul className="flex flex-wrap gap-2">
                  {group.pages.map((related) => (
                    <li key={related.slug}>
                      <Link
                        href={related.href}
                        className="pharos-focus-ring inline-flex items-center rounded-full border border-border/60 bg-background px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent"
                      >
                        {related.shortTitle}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      )}

      <FaqSection items={faqItems} title={`${page.shortTitle} FAQ`} includeJsonLd />
      <CiteThisPage
        title={title}
        path={page.href}
        date={hasDatedGrades
          ? PUBLIC_DATASET_CURRENT_DATE
          : page.editorial?.updatedAt ?? (sitemapDates as Record<string, string>)[page.href]}
        dateLabel={hasDatedGrades ? "Safety Score edition" : "Updated"}
        methodologyVersion={hasDatedGrades
          ? PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"]._meta.methodologyLabel?.match(/safety-score (v[\d.]+)/)?.[1]
          : undefined}
        urn={formatPharosUrn("page", `compare-${page.slug}`)}
      />
    </FeaturePageShell>
  );
}

const route = createStaticSlugRoute({
  paramKey: "slug",
  pages: STATIC_COMPARISON_PAGES, pageBySlug: STATIC_COMPARISON_PAGE_BY_SLUG,
  missingTitle: "Comparison Not Found", missingMetadata: { title: "Comparison Not Found", robots: { index: false } },
  render: StaticComparisonContent,
});

export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
