import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  getMechanismArchetypeLabel,
  getMechanismExplainerPath,
} from "@shared/lib/classification";
import { buildArticleJsonLd, PHAROS_PERSON_TOKENBRICE_NODE, safeJsonLd } from "@/lib/json-ld";
import { getPageSocialPreview } from "@/lib/page-metadata";
import { JsonLdScript } from "@/components/json-ld-script";
import contentDates from "@/generated/case-study-content-dates.json";
import { CASE_STUDY_HUB } from "@/lib/case-studies";
import type { CaseStudy } from "@shared/types/editorial-content";
import {
  caseStudyWordCount,
  estimateCaseStudyReadingMinutes,
} from "./case-study-reading-time";

const HUB_PATH = "/learn/case-studies/";
const CONTENT_DATES: Record<string, string> = contentDates;

function caseStudyUrl(slug: string): string {
  return `${SITE_ORIGIN}${HUB_PATH}${slug}/`;
}

/** Use the per-study Git date for both the byline and the article. */
export function caseStudyDateModified(study: CaseStudy): string {
  const edited = CONTENT_DATES[study.slug];
  return Date.parse(edited) > Date.parse(study.datePublished) ? edited : study.datePublished;
}

/** `Article` document for a single case study detail page. */
function buildCaseStudyArticleJsonLd(study: CaseStudy): Record<string, unknown> {
  const url = caseStudyUrl(study.slug);
  const wordCount = caseStudyWordCount(study);
  const timeRequired = `PT${estimateCaseStudyReadingMinutes(study)}M`;
  const archetypeLabel = getMechanismArchetypeLabel(study.archetype);
  return buildArticleJsonLd({
    id: url,
    headline: study.title,
    description: study.metaDescription,
    url,
    mainEntityOfPage: url,
    image: `${SITE_ORIGIN}${getPageSocialPreview(url).url}`,
    inLanguage: "en",
    keywords: [
      study.eyebrow,
      archetypeLabel,
      study.outcome,
      ...(study.relatedCoins ?? []).map((coin) => coin.coinId),
      study.primaryCoinId,
    ].filter((keyword): keyword is string => Boolean(keyword)),
    datePublished: study.datePublished.includes("T")
      ? study.datePublished
      : `${study.datePublished}T00:00:00Z`,
    dateModified: caseStudyDateModified(study),
    extra: {
      editor: { "@id": PHAROS_PERSON_TOKENBRICE_NODE["@id"] },
      isPartOf: `${SITE_ORIGIN}${HUB_PATH}`,
      articleSection: study.eyebrow,
      about: {
        "@type": "DefinedTerm",
        name: archetypeLabel,
        termCode: study.archetype,
        url: `${SITE_ORIGIN}${getMechanismExplainerPath(study.archetype)}`,
      },
      citation: study.sources.map((source) => ({
        "@type": "CreativeWork",
        name: source.label,
        url: source.href,
      })),
      wordCount,
      timeRequired,
    },
  });
}

/** `ItemList` document for the case-studies hub. */
function buildCaseStudyListJsonLd(
  studies: readonly CaseStudy[],
): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${SITE_ORIGIN}${HUB_PATH}`,
    name: CASE_STUDY_HUB.heading,
    description: CASE_STUDY_HUB.description,
    url: `${SITE_ORIGIN}${HUB_PATH}`,
    numberOfItems: studies.length,
    itemListElement: studies.map((study, index) => {
      const url = caseStudyUrl(study.slug);
      return {
        "@type": "ListItem",
        position: index + 1,
        url,
        name: study.title,
        item: {
          "@type": "Article",
          "@id": url,
          name: study.title,
          description: study.subtitle,
          image: `${SITE_ORIGIN}${getPageSocialPreview(url).url}`,
        },
      };
    }),
  };
}

export function CaseStudyArticleJsonLd({ study }: { study: CaseStudy }) {
  return <JsonLdScript json={safeJsonLd(buildCaseStudyArticleJsonLd(study))} />;
}

export function CaseStudyListJsonLd({
  studies,
}: {
  studies: readonly CaseStudy[];
}) {
  return <JsonLdScript json={safeJsonLd(buildCaseStudyListJsonLd(studies))} />;
}
