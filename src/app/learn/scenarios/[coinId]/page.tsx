import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  ExternalLink,
  FlaskConical,
  type LucideIcon,
} from "lucide-react";
import { formatPharosUrn } from "@shared/lib/citation/urn";
import {
  FAILURE_SCENARIO_WITHDRAWN_NOTICE,
  failureScenarioDossierDescription,
  failureScenarioDossierPath,
  failureScenarioDossierTitle,
} from "@shared/lib/failure-scenarios";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type {
  FailureScenario,
  FailureScenarioDefenderVerdict,
  FailureScenarioFalsifier,
  FailureScenarioFalsifierStatus,
} from "@shared/types/failure-scenarios";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { CiteThisPage } from "@/components/cite-this-page";
import { DisclosureChevron, DisclosurePanel } from "@/components/disclosure-panel";
import { JsonLdScript } from "@/components/json-ld-script";
import { LongformScrollspyNav } from "@/components/longform-scrollspy-nav";
import { DisclosureGroupControls } from "@/components/stablecoin-detail/failure-scenario/disclosure-group-controls";
import { ScenarioExplorer } from "@/components/stablecoin-detail/failure-scenario/scenario-explorer";
import {
  CitationLinks,
  EvidenceGlyph,
  EvidenceMarker,
  ScenarioFigureValue,
} from "@/components/stablecoin-detail/failure-scenario/scenario-glyphs";
import {
  DEFENDER_VERDICT_LABEL,
  EVIDENCE_LABEL,
  FALSIFIER_EFFECT_GROUPS,
  FALSIFIER_STATUS_LABEL,
  formatBlock,
  formatChainName,
  formatIsoDay,
  numberSources,
  resolveCitations,
  type NumberedSource,
} from "@/components/stablecoin-detail/failure-scenario/scenario-model";
import { summaryPremise } from "@/components/stablecoin-detail/failure-scenario/scenario-preview";
import { Badge } from "@/components/ui/badge";
import { CASE_STUDY_LIST } from "@/lib/case-studies";
import {
  PUBLISHED_FAILURE_SCENARIOS,
  WITHDRAWN_FAILURE_SCENARIO_COINS,
  type PublishedFailureScenario,
} from "@/lib/failure-scenario-index";
import { buildArticleJsonLd, PHAROS_PERSON_TOKENBRICE_NODE, safeJsonLd } from "@/lib/json-ld";
import { getLogoSrc, logosById } from "@/lib/logos";
import { buildPageMetadata, getPageSocialPreview } from "@/lib/page-metadata";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { PHAROS_EDITORIAL_LICENSE_URL } from "@/lib/stablecoin-detail-json-ld";
import { createStaticSlugRoute } from "@/lib/static-slug-page";
import { cn } from "@/lib/utils";
import { LearnPageShell } from "../../_shared/learn-page-shell";
import { LearnEditorByline } from "../../case-studies/case-study-meta";
import { CrossLinksFooter, SectionHeading, SectionKicker } from "../../_shared/section-primitives";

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

const PROSE_CLASS = "min-w-0 max-w-[68ch] text-sm leading-relaxed text-foreground/90 text-pretty [overflow-wrap:anywhere]";
const META_CLASS = "text-xs leading-relaxed text-muted-foreground";
const NEUTRAL_CHIP_CLASS = cn("text-2xs font-medium", SEVERITY_TONE_CLASS.neutral.pill);

const VERDICT_PRESENTATION: Record<
  FailureScenarioDefenderVerdict,
  { icon: LucideIcon; textTone: string; pillTone: string }
> = {
  "cannot-stop": {
    icon: CircleX,
    textTone: SEVERITY_TONE_CLASS.danger.text,
    pillTone: SEVERITY_TONE_CLASS.danger.pill,
  },
  partial: {
    icon: CircleMinus,
    textTone: "text-foreground/80",
    pillTone: SEVERITY_TONE_CLASS.neutral.pill,
  },
  "can-stop": {
    icon: CircleCheck,
    textTone: SEVERITY_TONE_CLASS.ok.text,
    pillTone: SEVERITY_TONE_CLASS.ok.pill,
  },
  unverified: {
    icon: CircleDashed,
    textTone: "text-muted-foreground",
    pillTone: SEVERITY_TONE_CLASS.neutral.pill,
  },
};

const VERDICT_TALLY_ORDER: readonly FailureScenarioDefenderVerdict[] = [
  "cannot-stop",
  "partial",
  "can-stop",
  "unverified",
];

const FALSIFIER_PRESENTATION: Record<FailureScenarioFalsifierStatus, { icon: LucideIcon; tone: string }> = {
  "not-met": { icon: Circle, tone: "text-muted-foreground" },
  met: { icon: CircleCheck, tone: SEVERITY_TONE_CLASS.danger.text },
  unverified: { icon: CircleDashed, tone: "text-muted-foreground" },
};

function figureColumnsClass(count: number): string {
  if (count === 5) return "sm:grid-cols-2 lg:grid-cols-5";
  if (count === 6) return "sm:grid-cols-2 lg:grid-cols-3";
  return "sm:grid-cols-2 lg:grid-cols-4";
}

function Section({
  id,
  kicker,
  heading,
  headingRight,
  children,
}: {
  id: string;
  kicker: string;
  heading: string;
  headingRight?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="scroll-mt-32 space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="space-y-1.5">
          <SectionKicker>{kicker}</SectionKicker>
          <SectionHeading id={`${id}-heading`}>{heading}</SectionHeading>
        </div>
        {headingRight}
      </div>
      {children}
    </section>
  );
}

function KeyFiguresBand({
  figures,
  pinDay,
  numbered,
}: {
  figures: FailureScenario["keyFigures"];
  pinDay: string;
  numbered: ReadonlyMap<string, NumberedSource>;
}) {
  if (figures.length === 0) return null;
  return (
    <section aria-labelledby="scenario-figures-heading" className="pharos-card-shell space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="scenario-figures-heading" className="text-sm font-semibold tracking-tight text-foreground">
          Key figures{" "}
          <span className="font-normal text-muted-foreground">
            · as of <time dateTime={pinDay} className="pharos-numeric">{pinDay}</time>
          </span>
        </h2>
      </div>
      <dl className={cn("grid grid-cols-1 gap-x-6 gap-y-4", figureColumnsClass(figures.length))}>
        {figures.map((figure) => (
          <div key={`${figure.value}:${figure.label}`} className="flex min-w-0 flex-col gap-1">
            <dt className="pharos-label leading-tight">{figure.label}</dt>
            <dd className="mt-auto pt-0.5 text-lg font-semibold leading-snug text-foreground">
              <ScenarioFigureValue value={figure.value} />
            </dd>
            <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
              <EvidenceMarker evidence={figure.evidence} className="text-2xs" />
              <CitationLinks sources={resolveCitations(figure.sourceIds, numbered)} bare />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function DefendersSection({
  defenders,
  numbered,
}: {
  defenders: FailureScenario["defenders"];
  numbered: ReadonlyMap<string, NumberedSource>;
}) {
  if (defenders.length === 0) return null;
  const counts = new Map<FailureScenarioDefenderVerdict, number>();
  for (const defender of defenders) {
    counts.set(defender.verdict, (counts.get(defender.verdict) ?? 0) + 1);
  }

  return (
    <Section
      id="scenario-defenders"
      kicker="Defenders"
      heading="Who could stop it?"
      headingRight={<DisclosureGroupControls containerId="scenario-defenders-list" />}
    >
      <div className="flex flex-wrap items-center gap-2">
        {VERDICT_TALLY_ORDER.map((verdict) => {
          const count = counts.get(verdict) ?? 0;
          if (count === 0) return null;
          const { icon: Icon, textTone, pillTone } = VERDICT_PRESENTATION[verdict];
          return (
            <Badge key={verdict} variant="outline" className={cn("gap-1.5 text-2xs font-medium", pillTone)}>
              <Icon aria-hidden="true" className={cn("h-3 w-3", textTone)} />
              <span>
                <span className="pharos-numeric font-semibold">{count}</span> {DEFENDER_VERDICT_LABEL[verdict]}
              </span>
            </Badge>
          );
        })}
      </div>
      <ul id="scenario-defenders-list" className="divide-y divide-border/50 border-y border-border/50">
        {defenders.map((defender) => {
          const { icon: Icon, textTone, pillTone } = VERDICT_PRESENTATION[defender.verdict];
          const citations = resolveCitations(defender.sourceIds, numbered);
          return (
            <li key={defender.name}>
              <DisclosurePanel
                data-dossier-row=""
                variant="plain"
                chevronPosition="none"
                wrapContent={false}
                className="group/defender open:bg-muted/25"
                summaryClassName="grid w-full min-h-11 grid-cols-[1.25rem_minmax(0,1fr)_auto_1rem] items-start gap-x-2.5 gap-y-1 rounded-md px-2 py-3 text-left transition-colors hover:bg-muted/35"
                summary={
                  <>
                    <Icon aria-hidden="true" className={cn("mt-0.5 h-4 w-4 shrink-0", textTone)} />
                    <span className="min-w-0 space-y-0.5">
                      <span className="block text-sm font-medium leading-snug text-foreground text-pretty">
                        {defender.name}
                      </span>
                      <span className="line-clamp-1 text-xs leading-snug text-muted-foreground group-open/defender:hidden">
                        {defender.why}
                      </span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-2 pt-0.5">
                      <Badge variant="outline" className={cn("whitespace-nowrap text-2xs font-semibold", pillTone)}>
                        {DEFENDER_VERDICT_LABEL[defender.verdict]}
                      </Badge>
                      <span className="hidden items-center sm:inline-flex">
                        <EvidenceGlyph evidence={defender.evidence} />
                        <span className="sr-only">Evidence: {EVIDENCE_LABEL[defender.evidence]}</span>
                      </span>
                    </span>
                    <DisclosureChevron className="mt-1 h-3.5 w-3.5" />
                  </>
                }
              >
                <div className="space-y-2.5 pb-4 pl-9 pr-4 pt-0.5">
                  <p className={PROSE_CLASS}>{defender.why}</p>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <EvidenceMarker evidence={defender.evidence} />
                    <CitationLinks sources={citations} />
                  </div>
                </div>
              </DisclosurePanel>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function FalsifierRows({
  falsifiers,
  variant = "cards",
}: {
  falsifiers: readonly FailureScenarioFalsifier[];
  variant?: "cards" | "inline";
}) {
  const isCards = variant === "cards";
  return (
    <ul
      className={cn(
        "grid",
        isCards ? "gap-3" : "gap-x-6 gap-y-4",
        falsifiers.length > 1 && "md:grid-cols-2",
      )}
    >
      {falsifiers.map((falsifier) => {
        const { icon: Icon, tone } = FALSIFIER_PRESENTATION[falsifier.status];
        return (
          <li
            key={falsifier.id}
            className={cn(
              "grid min-w-0 grid-cols-[1.125rem_minmax(0,1fr)] content-start gap-x-2.5 gap-y-1.5",
              isCards && "pharos-inset p-4",
            )}
          >
            <Icon aria-hidden="true" className={cn("mt-0.5 h-4 w-4 shrink-0", tone)} />
            <p className="min-w-0 text-xs leading-relaxed text-foreground/90 text-pretty [overflow-wrap:anywhere]">
              {falsifier.condition}
            </p>
            <p className="col-start-2 flex flex-wrap items-baseline gap-x-1.5 text-2xs text-muted-foreground">
              <span className={cn("font-medium", tone)}>{FALSIFIER_STATUS_LABEL[falsifier.status]}</span>
              {falsifier.checkedAtBlock != null ? (
                <span>
                  · checked at block <span className="pharos-numeric">{formatBlock(falsifier.checkedAtBlock)}</span>
                </span>
              ) : null}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function FalsifiersSection({ scenario }: { scenario: FailureScenario }) {
  const invalidatesGroup = FALSIFIER_EFFECT_GROUPS.find((group) => group.effect === "invalidates")!;
  const repinGroup = FALSIFIER_EFFECT_GROUPS.find((group) => group.effect === "re-pin")!;
  const invalidates = scenario.falsifiers.filter((f) => f.effect === "invalidates");
  const repin = scenario.falsifiers.filter((f) => f.effect === "re-pin");

  return (
    <Section id="scenario-falsifiers" kicker="Falsifiers" heading="What would invalidate this scenario?">
      <p className={META_CLASS}>
        Statuses are as recorded in this approved version, not live readings; policy calls for a monthly re-check. A
        condition not yet checked is an open evidence gap, not a negative finding.
      </p>
      {invalidates.length > 0 ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">{invalidatesGroup.heading}</h3>
            <span className={META_CLASS}>— {invalidatesGroup.note}</span>
          </div>
          <FalsifierRows falsifiers={invalidates} variant="cards" />
        </div>
      ) : null}
      {repin.length > 0 ? (
        <DisclosurePanel
          variant="band"
          summary={
            <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span>
                {repinGroup.heading}{" "}
                <span className="pharos-numeric text-xs font-normal text-muted-foreground">({repin.length})</span>
              </span>
              <span className="text-xs font-normal text-muted-foreground">— {repinGroup.note}</span>
            </span>
          }
        >
          <FalsifierRows falsifiers={repin} variant="inline" />
        </DisclosurePanel>
      ) : null}
    </Section>
  );
}

function renderPublished({ entry }: Extract<DossierPage, { kind: "published" }>) {
  const { id, coin, scenario, reviewedAt } = entry;
  const path = failureScenarioDossierPath(id);
  const profilePath = buildStablecoinUrl(id);
  const logoSrc = getLogoSrc(logosById, id);
  const numbered = numberSources(scenario.sources);
  const approvedDay = formatIsoDay(reviewedAt);
  const pin = scenario.evidencePin;
  const pinDay = formatIsoDay(pin.observedAt);
  const chainName = formatChainName(pin.chainId);
  const review = scenario.review.status === "approved" ? scenario.review : null;
  const shortPremise = summaryPremise(scenario.premise);
  const remainingPremise = shortPremise ? scenario.premise.slice(shortPremise.length).trim() : scenario.premise;
  // Case studies whose primary subject is this coin, in canonical study order.
  const studies = CASE_STUDY_LIST.filter((study) => study.primaryCoinId === id);

  const navSections = [
    { id: "scenario-path", label: "Path" },
    { id: "scenario-steps", label: "Steps" },
    ...(scenario.defenders.length > 0 ? [{ id: "scenario-defenders", label: "Defenders" }] : []),
    ...(scenario.exposure.length > 0 ? [{ id: "scenario-exposure", label: "Exposure" }] : []),
    { id: "scenario-falsifiers", label: "Invalidation" },
    { id: "scenario-sources", label: "Sources" },
  ];

  const eyebrowNode = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {logoSrc ? (
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background/80 dark:border-transparent dark:bg-foreground/12 dark:ring-1 dark:ring-border/60">
            <img
              src={logoSrc}
              alt=""
              aria-hidden="true"
              width={18}
              height={18}
              className="h-[18px] w-[18px] rounded-full object-contain"
            />
          </span>
        ) : null}
        <span className="pharos-numeric text-xs font-semibold text-foreground">{coin.symbol}</span>
        <span aria-hidden="true" className="text-xs text-muted-foreground">·</span>
        <p className="pharos-eyebrow">Failure scenario analysis</p>
      </div>
      <Badge variant="outline" className={NEUTRAL_CHIP_CLASS}>
        <FlaskConical aria-hidden="true" />
        Hypothetical · unscored
      </Badge>
    </div>
  );

  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Failure Scenarios", url: HUB_PATH },
        { name: `How could ${coin.symbol} break?`, url: path },
      ]}
      backLink={{ href: HUB_PATH, label: "All failure scenarios" }}
      eyebrowNode={eyebrowNode}
      title={`How could ${coin.symbol} break?`}
      subtitle={scenario.thesis}
      maxWidthClassName="max-w-[72rem]"
      spacingClassName="space-y-10"
      titleClassName="max-w-[26ch]"
      subtitleClassName="max-w-4xl"
      headerMeta={
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border/50 py-3">
            <p className="pharos-meta text-xs">
              <LearnEditorByline />
              {" · Content approved "}
              <time dateTime={approvedDay} className="pharos-numeric text-foreground/85">{approvedDay}</time>
              {" · Evidence pinned "}
              <time dateTime={pinDay} className="pharos-numeric text-foreground/85">{pinDay}</time>
              {" ("}
              {chainName} block <span className="pharos-numeric text-foreground/85">{formatBlock(pin.block)}</span>
              {")"}
            </p>
            <Link
              href={`${profilePath}#how-it-breaks`}
              className="pharos-focus-ring inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/50"
            >
              <span>{coin.symbol} profile</span>
              <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
            </Link>
          </div>
          <div className="space-y-2">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Hypothetical stress analysis — not a prediction, an observed compromise, or an input to the Pharos Safety Score.
            </p>
            {shortPremise ? (
              <p className="max-w-[68ch] text-sm leading-relaxed text-foreground/85 text-pretty">
                <span className="font-medium text-foreground">Premise:</span> {shortPremise}
              </p>
            ) : null}
            <div className="flex flex-wrap items-start gap-x-5 gap-y-1">
              {remainingPremise ? (
                <DisclosurePanel
                  variant="plain"
                  className="open:w-full"
                  summary={shortPremise ? "Full premise & verification scope" : "Premise & on-chain verification scope"}
                >
                  <p className={cn(PROSE_CLASS, "pt-1 text-foreground/85")}>{remainingPremise}</p>
                </DisclosurePanel>
              ) : null}
              <DisclosurePanel
                variant="plain"
                className="open:w-full"
                summary="How this analysis is reviewed"
              >
                <p className={cn(PROSE_CLASS, "pt-1 text-muted-foreground")}>
                  This is a curated, hypothetical stress analysis of one way {coin.name} ({coin.symbol}) could fail. A
                  maintainer approved this exact text on{" "}
                  <time dateTime={approvedDay} className="pharos-numeric text-foreground/85">{approvedDay}</time>, bound
                  by a content hash; any edit needs a fresh approval. Figures and statuses are as of the evidence pin
                  below, not live readings, and each claim carries its own evidence label.
                </p>
              </DisclosurePanel>
            </div>
          </div>
        </div>
      }
    >
      <JsonLdScript json={safeJsonLd(buildDossierArticleJsonLd(entry))} />
      <div className="space-y-6">
        <LongformScrollspyNav
          sections={navSections}
          navAriaLabel="Failure scenario sections"
          emphasis="pill-tabs"
        />
        <KeyFiguresBand figures={scenario.keyFigures} pinDay={pinDay} numbered={numbered} />
        <ScenarioExplorer
          scenario={{
            stages: scenario.stages,
            branchPoint: scenario.branchPoint,
            window: scenario.window,
            sources: scenario.sources,
          }}
        />
      </div>
      <DefendersSection defenders={scenario.defenders} numbered={numbered} />
      {scenario.exposure.length > 0 ? (
        <Section id="scenario-exposure" kicker="Exposure" heading="Who holds the loss?">
          <dl className="grid gap-3 md:grid-cols-2">
            {scenario.exposure.map((item) => (
              <div
                key={item.label}
                className="pharos-inset grid min-w-0 grid-cols-[minmax(0,1fr)_auto] content-start items-baseline gap-x-3 gap-y-2 p-4"
              >
                <dt className="min-w-0 text-sm font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
                  {item.label}
                </dt>
                <dd className="shrink-0">
                  <EvidenceMarker evidence={item.evidence} className="text-2xs" />
                </dd>
                <dd className="col-span-2 min-w-0 text-xs leading-relaxed text-foreground/85 text-pretty [overflow-wrap:anywhere]">
                  {item.detail}
                </dd>
              </div>
            ))}
          </dl>
        </Section>
      ) : null}
      <FalsifiersSection scenario={scenario} />
      <Section id="scenario-sources" kicker="Provenance" heading="Sources, pin & approval">
        <dl className="pharos-inset grid gap-4 p-4 sm:grid-cols-3">
          <div className="space-y-1">
            <dt className="pharos-label">Evidence pin</dt>
            <dd className="text-xs leading-relaxed text-foreground/90">
              {chainName} (chain ID <span className="pharos-numeric">{pin.chainId}</span>) · block{" "}
              <span className="pharos-numeric">{formatBlock(pin.block)}</span>
            </dd>
            <dd className={META_CLASS}>
              Observed <time dateTime={pinDay} className="pharos-numeric">{pinDay}</time>
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="pharos-label">Content approval</dt>
            <dd className="text-xs leading-relaxed text-foreground/90">
              <time dateTime={approvedDay} className="pharos-numeric font-medium">{approvedDay}</time>
              {review ? ` · ${review.reviewedBy}` : null}
            </dd>
            <dd className={META_CLASS}>Bound by content hash; edits require fresh approval</dd>
          </div>
          <div className="space-y-1">
            <dt className="pharos-label">Cited evidence</dt>
            <dd className="text-xs leading-relaxed text-foreground/90">
              <span className="pharos-numeric font-semibold">{numbered.size}</span> primary &amp; on-chain{" "}
              {numbered.size === 1 ? "source" : "sources"}
            </dd>
            <dd className={META_CLASS}>Every claim carries its own evidence level</dd>
          </div>
        </dl>
        <DisclosurePanel
          id="scenario-sources-list"
          variant="inset"
          summary={
            <span>
              Primary &amp; on-chain sources{" "}
              <span className="pharos-numeric text-xs font-normal text-muted-foreground">({numbered.size})</span>
            </span>
          }
        >
          <ol className="space-y-2 text-xs">
            {[...numbered.values()].map((source) => (
              <li
                key={source.id}
                id={`scenario-source-${source.number}`}
                className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-baseline gap-x-2 text-foreground/90"
              >
                <span className="pharos-numeric text-2xs font-medium text-muted-foreground">[{source.number}]</span>
                <span className="min-w-0 break-words">
                  <a
                    href={source.url}
                    rel="noopener noreferrer"
                    target="_blank"
                    className="pharos-focus-ring inline-flex min-h-6 items-center gap-1 rounded-sm hover:text-brand-accent-text hover:underline hover:underline-offset-2"
                  >
                    <span>{source.label}</span>
                    <ExternalLink aria-hidden="true" className="h-3 w-3 shrink-0 text-muted-foreground" />
                  </a>
                  {source.observedAt ? (
                    <span className={META_CLASS}> · observed {formatIsoDay(source.observedAt)}</span>
                  ) : null}
                  {source.block != null ? (
                    <span className={META_CLASS}> · block <span className="pharos-numeric">{formatBlock(source.block)}</span></span>
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
        </DisclosurePanel>
      </Section>
      <CrossLinksFooter
        kicker="Keep reading"
        links={[
          { href: `${profilePath}#how-it-breaks`, label: `This scenario on the ${coin.symbol} profile (How it breaks)` },
          { href: profilePath, label: `${coin.name} (${coin.symbol}) profile` },
          ...studies.map((study) => ({ href: `/learn/case-studies/${study.slug}/`, label: `Case study: ${study.title}` })),
          { href: HUB_PATH, label: "All published failure scenarios" },
        ]}
      />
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
      <section aria-label="Scenario status" className="space-y-4">
        <p className={PROSE_CLASS}>{FAILURE_SCENARIO_WITHDRAWN_NOTICE}</p>
        <CrossLinksFooter
          kicker="Keep reading"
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
