import Link from "next/link";
import { BreadcrumbJsonLd } from "@/components/breadcrumb-json-ld";
import { JsonLdScript } from "@/components/json-ld-script";
import { DigestAtAGlanceStrip, DigestSnapshot } from "@/components/digest/digest-snapshot";
import { DigestColophon } from "@/components/digest/digest-colophon";
import { EditorialColophon } from "@/components/digest/editorial-colophon";
import { PreferredSourcePrompt } from "@/components/preferred-source-prompt";
import { EditorialMasthead } from "@/components/digest/editorial-masthead";
import { TermText } from "@/components/term-text";
import { CoinMentionText } from "@/components/coin-mention-text";
import { parseCoinMentionText } from "@/lib/coin-mentions";
import { splitDigestParagraphs, EDITORIAL_BODY_STYLE, formatDigestDateLabel, parseDigestParagraph } from "@/lib/digest";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";
import { toMethodologyVersionLabel } from "@shared/lib/methodology-versions/base";
import { digestDisplay } from "@/lib/fonts/digest";
import { buildArticleJsonLd, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata, composeDescription, getPageSocialPreview, summarizeText, trimTextAtWordBoundary } from "@/lib/page-metadata";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { formatIsoTimestamp } from "@shared/lib/format";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import type { DigestContentEntry } from "@shared/types/digest";
import { DIGEST_BY_DATE, DIGEST_CORRECTIONS, DIGEST_ENTRIES, INDEXABLE_DIGEST_ENTRIES, isDigestIndexable, isStaticDigestEdition, resolveDigestHref } from "@/lib/digest-registry";
import { getDigestModelLabel } from "@/lib/digest-model-label";

type DigestWithLlmMetadata = DigestContentEntry & {
  llm?: {
    servedModel?: string | null;
  };
};

const DIGEST_RESEARCH_LINKS = [
  {
    href: "/stability-index/",
    label: "Pharos Stability Index",
    description: "Market-regime context behind the digest's PSI references.",
  },
  {
    href: "/depeg/",
    label: "Depeg tracker",
    description: "Active and resolved peg events that feed daily and weekly recaps.",
  },
  {
    href: "/flows/",
    label: "Mint/burn flows",
    description: "Supply pressure and Bank Run Gauge inputs behind the archive.",
  },
  {
    href: "/safety-scores/",
    label: "Safety scores",
    description: "Current Safety Scores and risk explanations for mentioned stablecoins.",
  },
] as const;

function formatDate(dateStr: string): string {
  return formatDigestDateLabel(dateStr, "long");
}

function buildDigestMetadataDescription(digest: DigestContentEntry, formattedDate: string): string {
  const correction = DIGEST_CORRECTIONS.get(digest.date);
  if (correction) return correction.excerpt;

  const summary = summarizeText(digest.text, 180);
  // summarizeText only ends in "…" when the first sentence is longer than the budget.
  const firstSentence = summary.endsWith("…") ? null : summary;
  if (firstSentence && firstSentence.length >= 110) return firstSentence;

  const edition = digest.digestType === "weekly" ? "weekly recap" : "daily brief";
  return composeDescription([
    firstSentence,
    [
      `Read the Pharos ${edition} for ${formattedDate}: PSI, depegs, flows, liquidity, and stablecoin risk signals.`,
      `Read the Pharos ${edition} for ${formattedDate}.`,
    ],
  ], 180);
}

function renderDigestDetail(digest: DigestContentEntry) {
  const persistedMetadata = digest as DigestWithLlmMetadata;
  const formatted = formatDate(digest.date);
  const correction = DIGEST_CORRECTIONS.get(digest.date);
  const extendedParagraphs = splitDigestParagraphs(digest.extended);
  const isWeekly = digest.digestType === "weekly";
  const editionLabel = isWeekly ? "Weekly Recap" : "Daily Digest";
  const editionKicker = digest.editionNumber ? `${editionLabel} #${digest.editionNumber}` : editionLabel;
  const headline = digest.title.trim() || editionLabel;

  // Weekly recaps navigate between weeklies, the only indexable editions, so a
  // recap never spends its links on the adjacent noindex daily editions.
  const siblings = isWeekly ? INDEXABLE_DIGEST_ENTRIES : DIGEST_ENTRIES;
  const idx = siblings.findIndex((d) => d.date === digest.date);
  const newer = idx > 0 ? siblings[idx - 1] : null;
  const older = idx < siblings.length - 1 ? siblings[idx + 1] : null;

  // Link each unambiguous active coin's first mention in reading order across
  // all daily and weekly editions.
  const seenCoins = new Set<string>();
  const proseText = (text: string) => <CoinMentionText parts={parseCoinMentionText(text, seenCoins)} />;
  const bodyParagraphs = extendedParagraphs.length > 0
    ? extendedParagraphs
    : splitDigestParagraphs(digest.text);
  const renderedParagraphs = bodyParagraphs.map((para) => {
    const { headerText, bodyText } = parseDigestParagraph(para);
    return { headerText, body: proseText(bodyText) };
  });

  return (
    <div className={`${digestDisplay.variable} mx-auto max-w-4xl space-y-6`}>
      <BreadcrumbJsonLd
        items={[
          { name: "Home", url: "/" },
          { name: "Digest", url: "/digest/" },
          { name: `${editionLabel}: ${formatted}`, url: `/digest/${digest.date}/` },
        ]}
      />
      <JsonLdScript
        json={safeJsonLd(
            buildArticleJsonLd({
              headline: `${headline} (${formatted})`,
              description: buildDigestMetadataDescription(digest, formatted),
              image: [`${SITE_URL}${getPageSocialPreview(`/digest/${digest.date}/`).url}`],
              datePublished: formatIsoTimestamp(digest.generatedAt),
              dateModified: correction ? `${correction.date}T00:00:00Z` : formatIsoTimestamp(digest.generatedAt),
              mainEntityOfPage: `${SITE_URL}/digest/${digest.date}/`,
            }),
          )}
      />
      <EditorialMasthead date={formatted} editor={getDigestModelLabel(persistedMetadata.llm?.servedModel)} />
      <div className="space-y-2">
        <p className="pharos-label">{editionKicker}</p>
        <h1
          className={`${digestDisplay.className} text-[clamp(2.2rem,5vw,3.5rem)] font-semibold leading-[0.92] tracking-[-0.04em] text-foreground/98 [text-wrap:balance]`}
        >
          {headline}
        </h1>
      </div>

      <DigestAtAGlanceStrip date={digest.date} />

      <article className="space-y-6">
        {correction && (
          <aside className="pharos-card-shell rounded-[1.5rem] px-5 py-5" aria-label="Editorial correction">
            <p className="pharos-label">Correction · <time dateTime={correction.date}>{formatDate(correction.date)}</time></p>
            <p className="mt-3 leading-relaxed"><TermText text={correction.text} /></p>
          </aside>
        )}

        <div className="mx-auto max-w-[68ch] space-y-4">
          {renderedParagraphs.map(({ headerText, body }, i) => (
            <p key={i} className="text-[1.08rem] leading-8 text-foreground/92" style={EDITORIAL_BODY_STYLE}>
              {headerText && <span className="font-semibold tracking-wide">{headerText}. </span>}
              {body}
            </p>
          ))}
        </div>
      </article>

      <DigestSnapshot date={digest.date} hideAtAGlance />

      <section aria-labelledby="digest-research-links" className="space-y-3 border-t border-border/50 pt-5">
        <div className="space-y-1">
          <p className="pharos-label">Research Context</p>
          <h2 id="digest-research-links" className="text-base font-semibold text-foreground">
            Follow the signals behind this {isWeekly ? "weekly recap" : "daily digest"}
          </h2>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {DIGEST_RESEARCH_LINKS.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="pharos-focus-ring group block rounded-lg border border-border/60 bg-background/55 px-3 py-3 transition-colors hover:bg-accent"
            >
              <p className="text-sm font-semibold text-foreground transition-colors group-hover:text-brand-accent-text">
                {link.label}
              </p>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{link.description}</p>
            </Link>
          ))}
        </div>
      </section>

      <nav
        aria-label="Digest navigation"
        className="flex items-center justify-between pt-4 border-t border-border/50 text-sm"
      >
        {older ? (
          <Link
            href={resolveDigestHref(older.date)}
            aria-label={`Older digest: ${formatDate(older.date)}`}
            className="pharos-focus-ring text-muted-foreground hover:text-foreground transition-colors"
          >
            &larr; {formatDate(older.date)}
          </Link>
        ) : (
          <span />
        )}
        {newer ? (
          <Link
            href={resolveDigestHref(newer.date)}
            aria-label={`Newer digest: ${formatDate(newer.date)}`}
            className="pharos-focus-ring text-muted-foreground hover:text-foreground transition-colors"
          >
            {formatDate(newer.date)} &rarr;
          </Link>
        ) : (
          <span />
        )}
      </nav>

      <PreferredSourcePrompt />

      <EditorialColophon
        productionNote={
          isWeekly
            ? "Weekly recap composed from the week's tracked events and DEWS history; scores reflect data available at publication."
            : "Daily digest composed from the day's tracked events and DEWS history; scores reflect data available at publication."
        }
        methodologyVersion={toMethodologyVersionLabel(getMethodologyVersionAt("safety-score", digest.generatedAt))}
        citation={{
          title: `${headline} (${formatted})`,
          canonicalUrl: `${SITE_URL}/digest/${digest.date}/`,
        }}
      />

      <DigestColophon />
    </div>
  );
}

const route = createStaticSlugRoute({
  paramKey: "date",
  pages: DIGEST_ENTRIES.filter(({ date }) => isStaticDigestEdition(date)),
  pageBySlug: DIGEST_BY_DATE,
  getSlug: (digest) => digest.date,
  metadata: (digest) => {
    const formatted = formatDate(digest.date);
    const dateSuffix = ` (${formatted})`;
    const rawTitle = digest.title.trim() || (digest.digestType === "weekly" ? "Weekly Recap" : "Daily Digest");
    // Reserve the root layout's brand suffix without truncating the edition date.
    const title = trimTextAtWordBoundary(rawTitle, 70 - dateSuffix.length - " | Pharos".length);
    return buildPageMetadata({
      title: `${title}${dateSuffix}`,
      description: buildDigestMetadataDescription(digest, formatted),
      canonical: `/digest/${digest.date}/`,
      ogType: "article",
      publishedTime: formatIsoTimestamp(digest.generatedAt),
      robots: isDigestIndexable(digest) ? undefined : { index: false, follow: true },
    });
  },
  missingMetadata: { title: "Digest Not Found", robots: { index: false } },
  render: renderDigestDetail,
});

export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
