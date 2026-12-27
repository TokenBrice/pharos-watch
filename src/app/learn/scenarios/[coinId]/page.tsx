import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import {
  FAILURE_SCENARIO_WITHDRAWN_NOTICE,
  failureScenarioDossierDescription,
  failureScenarioDossierPath,
  failureScenarioDossierTitle,
} from "@shared/lib/failure-scenarios";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { FailureScenario } from "@shared/types/failure-scenarios";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { CiteThisPage } from "@/components/cite-this-page";
import { JsonLdScript } from "@/components/json-ld-script";
import {
  DEFENDER_VERDICT_LABEL,
  EVIDENCE_LABEL,
  FALSIFIER_EFFECT_GROUPS,
  FALSIFIER_STATUS_LABEL,
  buildScenarioRoute,
  buildTargetExplorerUrl,
  formatBlock,
  formatChainName,
  formatIsoDay,
  numberSources,
  resolveCitations,
  type NumberedSource,
  type RouteStep,
} from "@/components/stablecoin-detail/failure-scenario/scenario-model";
import { CASE_STUDY_LIST } from "@/lib/case-studies";
import {
  PUBLISHED_FAILURE_SCENARIOS,
  WITHDRAWN_FAILURE_SCENARIO_COINS,
  type PublishedFailureScenario,
} from "@/lib/failure-scenario-index";
import { buildArticleJsonLd, PHAROS_PERSON_TOKENBRICE_NODE, safeJsonLd } from "@/lib/json-ld";
import { buildPageMetadata, getPageSocialPreview } from "@/lib/page-metadata";
import { PHAROS_EDITORIAL_LICENSE_URL } from "@/lib/stablecoin-detail-json-ld";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { LearnPageShell } from "../../_shared/learn-page-shell";
import { LearnEditorByline } from "../../case-studies/case-study-meta";
import { SectionHeading, SectionKicker } from "../../_shared/section-primitives";

const HUB_PATH = "/learn/scenarios/";

type DossierPage =
  | { kind: "published"; id: string; entry: PublishedFailureScenario }
  | { kind: "withdrawn"; id: string; coin: StablecoinMeta };

/** Published dossiers, then retained withdrawal notices, each in catalog order. */
const FAILURE_SCENARIO_DOSSIER_PAGES: readonly DossierPage[] = [
  ...PUBLISHED_FAILURE_SCENARIOS.map((entry) => ({ kind: "published" as const, id: entry.id, entry })),
  ...WITHDRAWN_FAILURE_SCENARIO_COINS.map((coin) => ({ kind: "withdrawn" as const, id: coin.id, coin })),
];

const DOSSIER_PAGE_BY_ID = new Map(FAILURE_SCENARIO_DOSSIER_PAGES.map((page) => [page.id, page]));

/** ISO dates and timestamps compare as instants; a bare date is midnight UTC. */
function toIsoInstant(value: string): string {
  return value.includes("T") ? new Date(Date.parse(value)).toISOString() : `${value}T00:00:00.000Z`;
}

function buildDossierArticleJsonLd({ id, coin, scenario, reviewedAt }: PublishedFailureScenario): Record<string, unknown> {
  const path = failureScenarioDossierPath(id);
  const url = `${SITE_ORIGIN}${path}`;
  const pinnedAt = toIsoInstant(scenario.evidencePin.observedAt);
  const approvedAt = toIsoInstant(reviewedAt);
  return buildArticleJsonLd({
    id: `${url}#article`,
    headline: failureScenarioDossierTitle(coin.symbol),
    description: failureScenarioDossierDescription(coin.symbol),
    url,
    mainEntityOfPage: url,
    image: `${SITE_ORIGIN}${getPageSocialPreview(path).url}`,
    inLanguage: "en",
    keywords: [coin.symbol, coin.name, "failure scenario", "hypothetical stress analysis"],
    // Approval publishes the exact content (first on the profile's How it
    // breaks section); any edit needs re-approval, so the approval is the
    // content date, not the day this URL first shipped.
    datePublished: approvedAt,
    dateModified: approvedAt > pinnedAt ? approvedAt : pinnedAt,
    extra: {
      editor: { "@id": PHAROS_PERSON_TOKENBRICE_NODE["@id"] },
      isPartOf: `${SITE_ORIGIN}${HUB_PATH}`,
      articleSection: "Failure scenarios",
      abstract: scenario.thesis,
      about: { "@id": `${SITE_ORIGIN}${buildStablecoinUrl(id)}#stablecoin` },
      license: PHAROS_EDITORIAL_LICENSE_URL,
      citation: scenario.sources.map((source) => ({ "@type": "CreativeWork", name: source.label, url: source.url })),
    },
  });
}

const SECTION_CLASS = "space-y-4";
const PROSE_CLASS = "text-sm leading-relaxed text-foreground/90 text-pretty";
const META_CLASS = "text-xs leading-relaxed text-muted-foreground";
const LINK_CLASS = "pharos-focus-ring rounded-sm font-medium text-foreground underline underline-offset-4 hover:text-brand-accent-text";

function Section({ id, kicker, heading, children }: { id: string; kicker: string; heading: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className={SECTION_CLASS}>
      <div className="space-y-2">
        <SectionKicker>{kicker}</SectionKicker>
        <SectionHeading id={id}>{heading}</SectionHeading>
      </div>
      {children}
    </section>
  );
}

function Citations({ sourceIds, numbered }: { sourceIds: readonly string[]; numbered: ReadonlyMap<string, NumberedSource> }) {
  const sources = resolveCitations(sourceIds, numbered);
  if (sources.length === 0) return null;
  return (
    <span className="whitespace-nowrap">
      {sources.map((source) => (
        <a key={source.id} href={`#scenario-source-${source.number}`} className="pharos-focus-ring rounded-sm px-0.5 text-xs hover:text-foreground">
          [{source.number}]
        </a>
      ))}
    </span>
  );
}

function Evidence({ evidence }: { evidence: keyof typeof EVIDENCE_LABEL }) {
  return <span className="pharos-meta text-2xs uppercase tracking-wide">{EVIDENCE_LABEL[evidence]}</span>;
}

function Stage({ step, numbered }: { step: RouteStep; numbered: ReadonlyMap<string, NumberedSource> }) {
  const { stage } = step;
  return (
    <li className="pharos-card-shell space-y-2 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-base font-semibold text-foreground">
          <span className="pharos-numeric text-muted-foreground">{step.number}.</span> {stage.title}
        </h3>
        <Evidence evidence={stage.evidence} />
      </div>
      <p className={PROSE_CLASS}>{stage.explanation} <Citations sourceIds={stage.sourceIds} numbered={numbered} /></p>
      <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]">
        <dt className="text-muted-foreground">Actor</dt>
        <dd className="text-foreground/90">{stage.actor}</dd>
        <dt className="text-muted-foreground">Action</dt>
        <dd className="break-words text-foreground/90">{stage.actionIsCode ? <code>{stage.action}</code> : stage.action}</dd>
        <dt className="text-muted-foreground">Elapsed</dt>
        <dd className="text-foreground/90">{stage.elapsed}</dd>
        <dt className="text-muted-foreground">Cost</dt>
        <dd className="text-foreground/90">{stage.cost}</dd>
        {stage.missingDefense ? (
          <>
            <dt className="text-muted-foreground">Missing defense</dt>
            <dd className="text-foreground/90">{stage.missingDefense}</dd>
          </>
        ) : null}
        {stage.targets?.length ? (
          <>
            <dt className="text-muted-foreground">Targets</dt>
            <dd className="space-y-0.5 text-foreground/90">
              {stage.targets.map((target) => {
                const explorer = buildTargetExplorerUrl(target.address, target.chainId);
                return (
                  <p key={`${target.chainId}:${target.address}`} className="break-all">
                    {target.label} on {formatChainName(target.chainId)}:{" "}
                    {explorer ? <a href={explorer} rel="noopener noreferrer" target="_blank" className="font-mono hover:underline">{target.address}</a> : <code>{target.address}</code>}
                  </p>
                );
              })}
            </dd>
          </>
        ) : null}
      </dl>
    </li>
  );
}

function Falsifiers({ scenario }: { scenario: FailureScenario }) {
  return (
    <div className="space-y-4">
      {FALSIFIER_EFFECT_GROUPS.map(({ effect, heading, note }) => {
        const falsifiers = scenario.falsifiers.filter((falsifier) => falsifier.effect === effect);
        if (falsifiers.length === 0) return null;
        return (
          <div key={effect} className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">{heading}</h3>
            <p className={META_CLASS}>{note}</p>
            <ul className="divide-y divide-border/40">
              {falsifiers.map((falsifier) => (
                <li key={falsifier.id} className="space-y-0.5 py-2.5">
                  <p className={PROSE_CLASS}>{falsifier.condition}</p>
                  <p className={META_CLASS}>
                    Status: <span className="font-medium text-foreground/90">{FALSIFIER_STATUS_LABEL[falsifier.status]}</span>
                    {falsifier.checkedAtBlock != null ? (
                      <> · checked at block <span className="pharos-numeric">{formatBlock(falsifier.checkedAtBlock)}</span></>
                    ) : null}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function RelatedLinks({ links }: { links: readonly { href: string; label: string }[] }) {
  return (
    <ul className="space-y-2">
      {links.map((link) => (
        <li key={link.href}>
          <Link href={link.href} className={`${LINK_CLASS} inline-flex min-h-8 items-center gap-1 text-sm`}>
            {link.label}
            <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

function renderPublished({ entry }: Extract<DossierPage, { kind: "published" }>) {
  const { id, coin, scenario, reviewedAt } = entry;
  const path = failureScenarioDossierPath(id);
  const profilePath = buildStablecoinUrl(id);
  const numbered = numberSources(scenario.sources);
  const route = buildScenarioRoute(scenario);
  const approvedDay = formatIsoDay(reviewedAt);
  const pin = scenario.evidencePin;
  const pinDay = formatIsoDay(pin.observedAt);
  const review = scenario.review.status === "approved" ? scenario.review : null;
  // Case studies whose primary subject is this coin, in canonical study order.
  const studies = CASE_STUDY_LIST.filter((study) => study.primaryCoinId === id);
  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Failure Scenarios", url: HUB_PATH },
        { name: `How could ${coin.symbol} break?`, url: path },
      ]}
      backLink={{ href: HUB_PATH, label: "All failure scenarios" }}
      eyebrow="Failure scenario analysis"
      title={`How could ${coin.symbol} break?`}
      subtitle={scenario.thesis}
      headerMeta={
        <p className="pharos-meta text-sm">
          <LearnEditorByline />
          <br />
          Hypothetical · not a prediction · not a Safety Score input · Content approved{" "}
          <time dateTime={approvedDay} className="pharos-numeric text-foreground/85">{approvedDay}</time> · Evidence pinned{" "}
          <time dateTime={pinDay} className="pharos-numeric text-foreground/85">{pinDay}</time>
        </p>
      }
      titleClassName="max-w-[26ch]"
    >
      <JsonLdScript json={safeJsonLd(buildDossierArticleJsonLd(entry))} />
      <Section id="scenario-framing" kicker="Read this first" heading="What this analysis is">
        <p className={PROSE_CLASS}>
          This is a curated, hypothetical stress analysis of one way {coin.name} ({coin.symbol}) could fail. It is not a
          prediction that {coin.symbol} will fail, not a report of an observed compromise, and not an input to the
          Pharos Safety Score. A maintainer approved this exact text on{" "}
          {approvedDay}, bound by a content hash; any edit needs a fresh approval. Figures and statuses are as of the
          evidence pin below, not live readings, and each claim carries its own evidence label.
        </p>
        <p className={PROSE_CLASS}>
          <span className="font-medium text-foreground">Premise.</span> {scenario.premise}
        </p>
      </Section>
      {scenario.keyFigures.length > 0 ? (
        <Section id="scenario-figures" kicker="As of the evidence pin" heading="Key figures">
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {scenario.keyFigures.map((figure) => (
              <div key={`${figure.value}:${figure.label}`} className="pharos-card-shell space-y-1 p-4">
                <dt className="text-xs text-muted-foreground">{figure.label}</dt>
                <dd className="pharos-numeric text-lg font-semibold text-foreground">{figure.value}</dd>
                <dd className="flex flex-wrap items-baseline gap-x-2"><Evidence evidence={figure.evidence} /><Citations sourceIds={figure.sourceIds} numbered={numbered} /></dd>
              </div>
            ))}
          </dl>
        </Section>
      ) : null}
      <Section id="scenario-sequence" kicker={`${route.length} steps`} heading="The failure sequence">
        {scenario.window ? (
          <p className={PROSE_CLASS}>
            <span className="font-medium text-foreground">{scenario.window.label}: {scenario.window.duration}.</span> {scenario.window.note}
          </p>
        ) : null}
        <ol className="space-y-3">
          {route.pre.map((step) => <Stage key={step.stage.id} step={step} numbered={numbered} />)}
        </ol>
        {route.lanes.length > 0 ? (
          <div className="space-y-4">
            <p className={PROSE_CLASS}>
              The path then forks into {route.lanes.length} alternative routes. They are alternatives, not steps taken one
              after another, and each rejoins the shared path.
            </p>
            {route.lanes.map((lane) => (
              <div key={lane.branch.id} className="space-y-2 border-l-2 border-border/60 pl-4">
                <h3 className="text-sm font-semibold text-foreground">Alternative route: {lane.branch.label}</h3>
                <p className={META_CLASS}>Keys: {lane.branch.keys}</p>
                <p className={PROSE_CLASS}>{lane.branch.premise}</p>
                <ol className="space-y-3">
                  {lane.steps.map((step) => <Stage key={step.stage.id} step={step} numbered={numbered} />)}
                </ol>
              </div>
            ))}
          </div>
        ) : null}
        {route.post.length > 0 ? (
          <ol className="space-y-3">
            {route.post.map((step) => <Stage key={step.stage.id} step={step} numbered={numbered} />)}
          </ol>
        ) : null}
      </Section>
      {scenario.defenders.length > 0 ? (
        <Section id="scenario-defenders" kicker="Defenders" heading="Who could stop it?">
          <ul className="divide-y divide-border/40">
            {scenario.defenders.map((defender) => (
              <li key={defender.name} className="space-y-0.5 py-2.5">
                <p className="text-sm font-medium text-foreground">
                  {defender.name}: <span className="font-semibold">{DEFENDER_VERDICT_LABEL[defender.verdict]}</span>
                </p>
                <p className={PROSE_CLASS}>
                  {defender.why} <Evidence evidence={defender.evidence} /> <Citations sourceIds={defender.sourceIds} numbered={numbered} />
                </p>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {scenario.exposure.length > 0 ? (
        <Section id="scenario-exposure" kicker="Exposure" heading="Who holds the loss?">
          <dl className="divide-y divide-border/40">
            {scenario.exposure.map((item) => (
              <div key={item.label} className="space-y-0.5 py-2.5">
                <dt className="text-sm font-medium text-foreground">{item.label}</dt>
                <dd className={PROSE_CLASS}>{item.detail} <Evidence evidence={item.evidence} /></dd>
              </div>
            ))}
          </dl>
        </Section>
      ) : null}
      <Section id="scenario-falsifiers" kicker="Falsifiers" heading="What would invalidate this scenario?">
        <p className={META_CLASS}>
          Statuses are as recorded in this approved version, not live readings; policy calls for a monthly re-check. A
          condition not yet checked is an open evidence gap, not a negative finding.
        </p>
        <Falsifiers scenario={scenario} />
      </Section>
      <Section id="scenario-sources" kicker="Evidence" heading="Sources, pin and approval">
        <ol className="list-decimal space-y-1.5 pl-5 text-sm">
          {[...numbered.values()].map((source) => (
            <li key={source.id} id={`scenario-source-${source.number}`} className="break-words text-foreground/90">
              <a href={source.url} rel="noopener noreferrer" target="_blank" className="hover:underline">{source.label}</a>
              {source.observedAt ? <span className={META_CLASS}> · observed {formatIsoDay(source.observedAt)}</span> : null}
              {source.block != null ? <span className={META_CLASS}> · block {formatBlock(source.block)}</span> : null}
            </li>
          ))}
        </ol>
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[12rem_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Evidence pin</dt>
          <dd className="text-foreground/90">
            {formatChainName(pin.chainId)} (chain ID <span className="pharos-numeric">{pin.chainId}</span>), block{" "}
            <span className="pharos-numeric">{formatBlock(pin.block)}</span>, observed <time dateTime={pinDay}>{pinDay}</time>
          </dd>
          <dt className="text-muted-foreground">Content approved</dt>
          <dd className="text-foreground/90">
            <time dateTime={approvedDay}>{approvedDay}</time>{review ? ` by ${review.reviewedBy}` : null}
          </dd>
        </dl>
      </Section>
      <Section id="scenario-related" kicker="Keep reading" heading="Related pages">
        <RelatedLinks
          links={[
            { href: `${profilePath}#how-it-breaks`, label: `This scenario on the ${coin.symbol} profile (How it breaks)` },
            { href: profilePath, label: `${coin.name} (${coin.symbol}) profile` },
            ...studies.map((study) => ({ href: `/learn/case-studies/${study.slug}/`, label: `Case study: ${study.title}` })),
            { href: HUB_PATH, label: "All published failure scenarios" },
          ]}
        />
      </Section>
      <CiteThisPage
        title={failureScenarioDossierTitle(coin.symbol)}
        path={path}
        date={approvedDay > pinDay ? approvedDay : pinDay}
        dateLabel="Updated"
        urn={formatPharosUrn("page", `failure-scenario-${id}`)}
      />
    </LearnPageShell>
  );
}

function renderWithdrawn({ id, coin }: Extract<DossierPage, { kind: "withdrawn" }>) {
  const path = failureScenarioDossierPath(id);
  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Failure Scenarios", url: HUB_PATH },
        { name: `${coin.symbol} failure scenario`, url: path },
      ]}
      backLink={{ href: HUB_PATH, label: "All failure scenarios" }}
      eyebrow="Failure scenario analysis"
      title={`${coin.symbol} failure scenario: withdrawn or under review`}
      subtitle={`The ${coin.symbol} failure scenario is not currently published.`}
      titleClassName="max-w-[26ch]"
    >
      <section aria-label="Scenario status" className="space-y-3">
        <p className={PROSE_CLASS}>{FAILURE_SCENARIO_WITHDRAWN_NOTICE}</p>
        <RelatedLinks
          links={[
            { href: buildStablecoinUrl(id), label: `${coin.name} (${coin.symbol}) profile` },
            { href: HUB_PATH, label: "All published failure scenarios" },
          ]}
        />
      </section>
    </LearnPageShell>
  );
}

const route = createStaticSlugRoute({
  paramKey: "coinId",
  pages: FAILURE_SCENARIO_DOSSIER_PAGES,
  pageBySlug: DOSSIER_PAGE_BY_ID,
  getSlug: (page) => page.id,
  metadata: (page, coinId): Metadata => {
    const canonical = failureScenarioDossierPath(coinId);
    if (page.kind === "withdrawn") {
      return buildPageMetadata({
        title: `${page.coin.symbol} Failure Scenario Withdrawn or Under Review`,
        description: `The ${page.coin.symbol} failure scenario is withdrawn or awaiting maintainer re-approval. See the ${page.coin.name} profile and the published scenarios.`,
        canonical,
        robots: { index: false, follow: true },
        socialPreview: getPageSocialPreview(HUB_PATH),
      });
    }
    return buildPageMetadata({
      title: failureScenarioDossierTitle(page.entry.coin.symbol),
      description: failureScenarioDossierDescription(page.entry.coin.symbol),
      canonical,
      ogType: "article",
      publishedTime: page.entry.reviewedAt,
    });
  },
  missingMetadata: { title: "Not Found", robots: { index: false, follow: false } },
  render: (page) => (page.kind === "published" ? renderPublished(page) : renderWithdrawn(page)),
});

export const dynamicParams = false;
export const generateStaticParams = route.generateStaticParams;
export const generateMetadata = route.generateMetadata;
export default route.Page;
