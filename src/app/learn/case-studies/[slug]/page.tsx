import Link from "next/link";
import { CiteThisPage } from "@/components/cite-this-page";
import { PUBLISHED_FAILURE_SCENARIOS } from "@/lib/failure-scenario-index";
import { buildPageMetadata } from "@/lib/page-metadata";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { CASE_STUDY_LIST } from "@/lib/case-studies";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import { failureScenarioDossierPath } from "@shared/lib/failure-scenarios";
import type { CaseStudy } from "@shared/types/editorial-content";
import { CaseStudyArticleJsonLd } from "../case-study-json-ld";
import { CaseStudyBody } from "../case-study-body";
import { CaseStudyArticleMeta } from "../case-study-meta";
import { LearnPageShell } from "../../_shared/learn-page-shell";

const CASE_STUDY_BY_SLUG = new Map<string, CaseStudy>(CASE_STUDY_LIST.map((study) => [study.slug, study]));
const PUBLISHED_SCENARIO_BY_COIN = new Map(PUBLISHED_FAILURE_SCENARIOS.map((entry) => [entry.id, entry]));

function renderCaseStudy(study: CaseStudy, slug: string) {
  const path = `/learn/case-studies/${slug}/`;
  // A hypothetical forward-looking path for the study's subject, when one publishes.
  const scenario = study.primaryCoinId ? PUBLISHED_SCENARIO_BY_COIN.get(study.primaryCoinId) : undefined;
  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Case Studies", url: "/learn/case-studies/" },
        { name: study.title, url: path },
      ]}
      backLink={{ href: "/learn/case-studies/", label: "All case studies" }}
      eyebrow={study.eyebrow}
      title={study.title}
      subtitle={study.subtitle}
      headerMeta={<CaseStudyArticleMeta study={study} />}
      titleClassName="max-w-[26ch]"
    >
      <CaseStudyArticleJsonLd study={study} />
      <CaseStudyBody study={study} />
      {scenario ? (
        <p className="text-sm text-muted-foreground">
          Hypothetical stress analysis, not a prediction:{" "}
          <Link
            href={failureScenarioDossierPath(scenario.id)}
            className="pharos-focus-ring rounded-sm font-medium text-foreground underline underline-offset-4 hover:text-brand-accent-text"
          >
            How could {scenario.coin.symbol} break? &rarr;
          </Link>
        </p>
      ) : null}
      <CiteThisPage
        title={study.title}
        path={path}
        date={study.datePublished}
        dateLabel="Published"
        urn={formatPharosUrn("page", `case-study-${slug}`)}
      />
    </LearnPageShell>
  );
}

const route = createStaticSlugRoute({
  paramKey: "slug",
  pages: CASE_STUDY_LIST,
  pageBySlug: CASE_STUDY_BY_SLUG,
  metadata: (study, slug) => buildPageMetadata({
    // Layout applies the "%s | Pharos" title template; keep the bare study title
    // here to avoid double-branding and stay within SERP length. A search-phrased
    // metaTitle overrides the editorial headline in the <title> only.
    title: study.metaTitle ?? study.title,
    description: study.metaDescription,
    canonical: `/learn/case-studies/${slug}/`,
  }),
  missingMetadata: { title: "Not Found", robots: { index: false, follow: false } },
  render: renderCaseStudy,
});

export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
