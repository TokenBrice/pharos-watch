import type { Metadata } from "next";
import Link from "next/link";
import { ArrowDown, ArrowUp, ArrowUpRight } from "lucide-react";
import {
  MECHANISM_ARCHETYPE_SHORT_LABELS,
  resolveMechanismArchetype,
} from "@shared/lib/classification";
import {
  failureScenarioDossierPath,
  failureScenarioDossierTitle,
  groupFailureScenariosByEntry,
} from "@shared/lib/failure-scenarios";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import {
  MECHANISM_ARCHETYPE_VALUES,
  type MechanismArchetype,
} from "@shared/types/stablecoin-taxonomy";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { JsonLdScript } from "@/components/json-ld-script";
import { SeeAlsoFooter } from "@/components/see-also-footer";
import { StepNumber } from "@/components/stablecoin-detail/failure-scenario/scenario-glyphs";
import {
  buildScenarioRoute,
  formatIsoDay,
  isHypotheticalStage,
  type FullScenarioRoute,
} from "@/components/stablecoin-detail/failure-scenario/scenario-model";
import {
  PUBLISHED_FAILURE_SCENARIOS,
  type PublishedFailureScenario,
} from "@/lib/failure-scenario-index";
import { safeJsonLd } from "@/lib/json-ld";
import { getLogoSrc, logosById } from "@/lib/logos";
import { MECHANISM_ACCENT_VAR } from "@/lib/mechanism-matrix";
import { buildPageMetadata } from "@/lib/page-metadata";
import { cn } from "@/lib/utils";
import { LearnHero } from "../_shared/learn-hero";
import { LearnPageShell } from "../_shared/learn-page-shell";

const HUB_PATH = "/learn/scenarios/";

/** Static Tailwind grid track maps keyed by active mechanism count (1..8). */
const FAILURE_MAP_GRID_COLS: Readonly<Record<number, string>> = {
  1: "md:grid-cols-[12rem_minmax(0,1fr)] lg:grid-cols-[15.5rem_minmax(0,1fr)]",
  2: "md:grid-cols-[12rem_repeat(2,minmax(0,1fr))] lg:grid-cols-[15.5rem_repeat(2,minmax(0,1fr))]",
  3: "md:grid-cols-[12rem_repeat(3,minmax(0,1fr))] lg:grid-cols-[15.5rem_repeat(3,minmax(0,1fr))]",
  4: "md:grid-cols-[11.5rem_repeat(4,minmax(0,1fr))] lg:grid-cols-[15.5rem_repeat(4,minmax(0,1fr))]",
  5: "md:grid-cols-[11.5rem_repeat(5,minmax(0,1fr))] lg:grid-cols-[15rem_repeat(5,minmax(0,1fr))]",
  6: "md:grid-cols-[11rem_repeat(6,minmax(0,1fr))] lg:grid-cols-[14rem_repeat(6,minmax(0,1fr))]",
  7: "md:grid-cols-[10.5rem_repeat(7,minmax(0,1fr))] lg:grid-cols-[13.5rem_repeat(7,minmax(0,1fr))]",
  8: "md:grid-cols-[10.5rem_repeat(8,minmax(0,1fr))] lg:grid-cols-[13rem_repeat(8,minmax(0,1fr))]",
};

export const metadata: Metadata = buildPageMetadata({
  title: "Stablecoin Failure Scenarios: How They Could Break",
  description:
    "Curated hypothetical failure paths for selected stablecoins: each step, missing safeguards, who could stop it, and falsifiers. Not a Safety Score input.",
  canonical: HUB_PATH,
});

interface PreparedHubScenario extends PublishedFailureScenario {
  readonly archetype: MechanismArchetype | null;
  readonly route: FullScenarioRoute;
  readonly logoSrc: string | undefined;
  readonly pinDate: string;
  readonly reviewedDate: string;
  readonly hasCanStopDefender: boolean;
}

function buildFailureScenarioListJsonLd(
  scenarios: readonly PublishedFailureScenario[],
): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${SITE_ORIGIN}${HUB_PATH}`,
    name: "Stablecoin Failure Scenarios",
    description:
      "Curated hypothetical stress analyses showing how selected stablecoins could break. Not Safety Score inputs.",
    url: `${SITE_ORIGIN}${HUB_PATH}`,
    numberOfItems: scenarios.length,
    itemListElement: scenarios.map(({ id, coin, scenario }, index) => {
      const url = `${SITE_ORIGIN}${failureScenarioDossierPath(id)}`;
      // The dossier Article's own headline, so both nodes name one entity alike.
      const headline = failureScenarioDossierTitle(coin.symbol);
      return {
        "@type": "ListItem",
        position: index + 1,
        url,
        name: headline,
        item: {
          "@type": "Article",
          "@id": `${url}#article`,
          name: headline,
          headline,
          description: scenario.thesis,
          url,
        },
      };
    }),
  };
}

function CoinAvatar({
  logoSrc,
  symbol,
  size = "md",
}: {
  logoSrc: string | undefined;
  symbol: string;
  size?: "sm" | "md";
}) {
  const frameClass = size === "sm" ? "h-4 w-4" : "h-6 w-6";
  const imgPx = size === "sm" ? 14 : 18;
  const imgClass = size === "sm" ? "h-3.5 w-3.5" : "h-[18px] w-[18px]";
  if (logoSrc) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-full border border-border/60 bg-background/80 dark:border-transparent dark:bg-foreground/12 dark:ring-1 dark:ring-border/60",
          frameClass,
        )}
      >
        <img
          src={logoSrc}
          alt=""
          aria-hidden="true"
          width={imgPx}
          height={imgPx}
          className={cn("rounded-full object-contain", imgClass)}
          loading="lazy"
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full border border-border/60 bg-background/80 font-bold text-muted-foreground dark:border-transparent dark:bg-muted dark:ring-1 dark:ring-border/60",
        size === "sm" ? "h-4 w-4 text-2xs" : "h-6 w-6 text-xs",
      )}
    >
      {symbol.charAt(0).toUpperCase()}
    </span>
  );
}

function ScenarioRouteSummary({ route }: { route: FullScenarioRoute }) {
  if (route.lanes.length > 0) {
    return (
      <div className="rounded-lg border border-border/55 bg-muted/20 px-3.5 py-3">
        <div className="mb-2.5 flex items-baseline justify-between gap-2">
          <span className="pharos-label">
            <span className="pharos-numeric">{route.lanes.length}</span> alternative routes
          </span>
          <span className="pharos-numeric text-2xs text-muted-foreground">{route.length} steps</span>
        </div>
        <ul className="space-y-2.5 border-l border-border/80 pl-3.5">
          {route.lanes.map((lane) => (
            <li key={lane.branch.id} className="relative space-y-1">
              <span
                aria-hidden="true"
                className="absolute -left-3.5 top-2 h-px w-2.5 bg-border/80"
              />
              <p className="text-xs font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                {lane.branch.label}
              </p>
              <p className="inline-block max-w-full rounded-md border border-border/70 bg-card px-1.5 py-0.5 text-2xs font-medium leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                {lane.branch.keys}
              </p>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const firstStep = route.pre[0];
  const lastStep = route.post.at(-1) ?? route.pre.at(-1);
  if (!firstStep) return null;

  return (
    <div className="rounded-lg border border-border/55 bg-muted/20 px-3.5 py-3">
      <div className="mb-2.5 flex items-baseline justify-between gap-2">
        <span className="pharos-label">Single path</span>
        <span className="pharos-numeric text-2xs text-muted-foreground">{route.length} steps</span>
      </div>
      <div className="space-y-1">
        <div className="flex items-start gap-2">
          <StepNumber
            number={firstStep.number}
            hypothetical={isHypotheticalStage(firstStep.stage)}
            terminal={false}
          />
          <p className="pt-0.5 text-xs font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
            {firstStep.stage.title}
          </p>
        </div>
        {lastStep && lastStep.stage.id !== firstStep.stage.id ? (
          <>
            <div aria-hidden="true" className="ml-2.5 h-3 border-l border-dashed border-border/80" />
            <div className="flex items-start gap-2">
              <StepNumber number={lastStep.number} hypothetical={false} terminal />
              <p className="pt-0.5 text-xs font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                {lastStep.stage.title}
              </p>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export default function FailureScenariosHub() {
  const prepared: PreparedHubScenario[] = PUBLISHED_FAILURE_SCENARIOS.map((entry) => ({
    ...entry,
    archetype: resolveMechanismArchetype(entry.coin, TRACKED_META_BY_ID),
    route: buildScenarioRoute(entry.scenario),
    logoSrc: getLogoSrc(logosById, entry.id),
    pinDate: formatIsoDay(entry.scenario.evidencePin.observedAt),
    reviewedDate: formatIsoDay(entry.reviewedAt),
    hasCanStopDefender: entry.scenario.defenders.some((defender) => defender.verdict === "can-stop"),
  }));

  const grouped = groupFailureScenariosByEntry(prepared);
  const orderedForJsonLd = grouped.flatMap((bucket) => bucket.entries);

  const latestReviewedMs = prepared.reduce((latest, entry) => {
    const ms = Date.parse(entry.reviewedAt);
    return Number.isFinite(ms) && ms > latest ? ms : latest;
  }, 0);
  const latestReviewedDate = latestReviewedMs > 0 ? new Date(latestReviewedMs).toISOString().slice(0, 10) : null;

  const branchingCount = prepared.filter((entry) => entry.route.lanes.length > 0).length;
  const linearCount = prepared.length - branchingCount;
  const totalRoutes = prepared.reduce(
    (sum, entry) => sum + Math.max(1, entry.route.lanes.length),
    0,
  );
  const totalCanStop = prepared.filter((entry) => entry.hasCanStopDefender).length;

  const mechanismCounts = new Map<MechanismArchetype, number>();
  for (const entry of prepared) {
    if (!entry.archetype) continue;
    mechanismCounts.set(entry.archetype, (mechanismCounts.get(entry.archetype) ?? 0) + 1);
  }
  const activeMechanisms = MECHANISM_ARCHETYPE_VALUES.filter((archetype) => (mechanismCounts.get(archetype) ?? 0) > 0);
  const mapGridColsClass =
    FAILURE_MAP_GRID_COLS[activeMechanisms.length] ?? FAILURE_MAP_GRID_COLS[5];

  return (
    <LearnPageShell
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Learn", url: "/learn/" },
        { name: "Failure Scenarios", url: HUB_PATH },
      ]}
      backLink={{ href: "/learn/", label: "Learn Hub" }}
      eyebrow="Stress analyses"
      title="How stablecoins could break"
      subtitle="Curated hypothetical failure paths grouped by what gives way first — from a single compromised key to a reserve-bank freeze or price-feed shock. These scenarios are hypothetical and are not Safety Score inputs."
      titleClassName="max-w-[24ch]"
      maxWidthClassName="max-w-[72rem]"
      spacingClassName="space-y-8"
    >
      <JsonLdScript json={safeJsonLd(buildFailureScenarioListJsonLd(orderedForJsonLd))} />

      <div id="failure-map" className="scroll-mt-24">
        <LearnHero
          beamLabel="Published scenarios"
          beamValue={prepared.length}
          subKicker="Corpus shape"
          sub={
            <div className="space-y-1 text-xs text-muted-foreground sm:text-right">
              {prepared.length > 0 ? (
                <p>
                  <span className="pharos-numeric font-semibold text-foreground">{branchingCount}</span> branching (
                  <span className="pharos-numeric">{totalRoutes}</span> routes)
                  <span aria-hidden="true" className="px-1.5">·</span>
                  <span className="pharos-numeric font-semibold text-foreground">{linearCount}</span> single-path
                </p>
              ) : null}
              <p>
                Hypothetical stress analyses
                <span aria-hidden="true" className="px-1.5">·</span>
                Not Safety Score inputs
                {latestReviewedDate ? (
                  <>
                    <span aria-hidden="true" className="px-1.5">·</span>
                    Latest content approval{" "}
                    <time dateTime={latestReviewedDate} className="pharos-numeric font-medium text-foreground">
                      {latestReviewedDate}
                    </time>
                  </>
                ) : null}
              </p>
            </div>
          }
          ariaLabel="Failure scenarios archive and failure map"
        >
          {grouped.length > 0 && activeMechanisms.length > 0 ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                <h2 className="pharos-label text-foreground">
                  Failure map · what gives way first × mechanism
                </h2>
                <p className="text-xs text-muted-foreground">
                  One hypothetical path written up per coin; others may exist. Order is not severity.
                </p>
              </div>

              <div className="overflow-hidden rounded-lg border border-border/60 bg-background/40 dark:bg-background/20">
                <div
                  aria-hidden="true"
                  className={cn(
                    "hidden border-b border-border/60 bg-muted/30 md:grid",
                    mapGridColsClass,
                  )}
                >
                  <div className="px-3.5 py-2">
                    <span className="pharos-label">What gives way first</span>
                  </div>
                  {activeMechanisms.map((archetype) => (
                    <div
                      key={archetype}
                      className="border-l border-border/45 px-2.5 py-2"
                    >
                      <span className="inline-flex items-start gap-1.5 text-2xs font-semibold leading-tight text-foreground">
                        <span
                          aria-hidden="true"
                          className="mt-1 h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: MECHANISM_ACCENT_VAR[archetype] }}
                        />
                        <span>
                          {MECHANISM_ARCHETYPE_SHORT_LABELS[archetype]}{" "}
                          <span className="pharos-numeric font-normal text-muted-foreground">
                            ({mechanismCounts.get(archetype) ?? 0})
                          </span>
                        </span>
                      </span>
                    </div>
                  ))}
                </div>

                <ol className="divide-y divide-border/55">
                  {grouped.map(({ group, entries }) => (
                    <li
                      key={group.id}
                      className={cn("grid grid-cols-1", mapGridColsClass)}
                    >
                      <div className="flex items-center px-3.5 py-1.5 md:items-start md:py-2">
                        <a
                          href={`#group-${group.id}`}
                          className="pharos-focus-ring group inline-flex min-h-11 items-center gap-2 rounded-sm text-left text-xs font-semibold leading-snug text-foreground transition-colors hover:text-brand-accent-text md:min-h-7"
                        >
                          <span>{group.label}</span>
                          <span className="pharos-numeric rounded-full border border-border/70 bg-muted/40 px-1.5 py-px text-2xs font-medium text-muted-foreground">
                            {entries.length}
                          </span>
                          <ArrowDown
                            aria-hidden="true"
                            className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-hover:translate-y-0.5 group-hover:text-brand-accent-text"
                          />
                        </a>
                      </div>

                      <div className="flex flex-wrap gap-1.5 px-3.5 pb-3 md:contents">
                        {activeMechanisms.map((archetype) => {
                          const cellEntries = entries.filter((entry) => entry.archetype === archetype);
                          if (cellEntries.length === 0) {
                            return (
                              <div
                                key={archetype}
                                aria-hidden="true"
                                className="hidden md:flex md:items-start md:border-l md:border-border/40 md:px-2.5 md:pt-2.5"
                              >
                                <span className="text-xs text-muted-foreground">—</span>
                              </div>
                            );
                          }
                          return (
                            <div
                              key={archetype}
                              className="contents md:flex md:flex-wrap md:content-start md:gap-1.5 md:border-l md:border-border/40 md:px-2.5 md:py-2"
                            >
                              {cellEntries.map((entry) => (
                                <Link
                                  key={entry.id}
                                  href={failureScenarioDossierPath(entry.id)}
                                  className="pharos-focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border/75 bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-foreground/45 hover:bg-muted/50 hover:text-brand-accent-text md:min-h-7 md:px-2 md:py-0.5"
                                >
                                  <span
                                    aria-hidden="true"
                                    className="h-1.5 w-1.5 shrink-0 rounded-full md:hidden"
                                    style={{ backgroundColor: MECHANISM_ACCENT_VAR[archetype] }}
                                  />
                                  <CoinAvatar logoSrc={entry.logoSrc} symbol={entry.coin.symbol} size="sm" />
                                  <span className="pharos-numeric">{entry.coin.symbol}</span>
                                  <span className="sr-only">
                                    {" "}({MECHANISM_ARCHETYPE_SHORT_LABELS[archetype]})
                                  </span>
                                </Link>
                              ))}
                            </div>
                          );
                        })}
                      </div>
                    </li>
                  ))}
                </ol>
              </div>

              <ul
                aria-label="Mechanism legend"
                className="flex flex-wrap items-center gap-x-4 gap-y-1.5 md:hidden"
              >
                {activeMechanisms.map((archetype) => (
                  <li key={archetype} className="pharos-chart-legend-chip">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: MECHANISM_ACCENT_VAR[archetype] }}
                    />
                    <span className="text-muted-foreground">
                      {MECHANISM_ARCHETYPE_SHORT_LABELS[archetype]}
                    </span>
                    <span className="pharos-numeric font-semibold text-foreground">
                      {mechanismCounts.get(archetype) ?? 0}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </LearnHero>
      </div>

      {prepared.length === 0 ? (
        <p className="pharos-empty-note px-4 py-3 text-sm text-muted-foreground">
          None published. Approved failure scenarios appear here once maintainer review passes.
        </p>
      ) : (
        <div className="space-y-12">
          {grouped.map(({ group, entries }, groupIndex) => {
            const groupCanStop = entries.filter((entry) => entry.hasCanStopDefender).length;
            const canStopNote =
              totalCanStop > 0 && groupCanStop === totalCanStop
                ? ` All ${totalCanStop} published ${totalCanStop === 1 ? "scenario" : "scenarios"} with a "can stop" defender sit in this group.`
                : "";
            return (
              <section
                key={group.id}
                id={`group-${group.id}`}
                aria-labelledby={`group-${group.id}-heading`}
                className="scroll-mt-24 space-y-1"
              >
                <div className="space-y-1.5 border-b border-border/70 pb-3.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <div className="flex flex-wrap items-baseline gap-2.5">
                      <span className="pharos-numeric text-xs font-medium text-muted-foreground">
                        {String(groupIndex + 1).padStart(2, "0")}
                      </span>
                      <h2
                        id={`group-${group.id}-heading`}
                        className="pharos-display text-xl font-bold tracking-tight text-foreground sm:text-2xl"
                      >
                        {group.label}
                      </h2>
                      <span className="pharos-numeric rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground">
                        {entries.length}
                      </span>
                    </div>
                    <a
                      href="#failure-map"
                      className="pharos-focus-ring inline-flex min-h-11 items-center gap-1 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground sm:min-h-7"
                    >
                      <span>Back to map</span>
                      <ArrowUp aria-hidden="true" className="h-3 w-3" />
                    </a>
                  </div>
                  <p className="max-w-4xl text-sm leading-relaxed text-muted-foreground">
                    {group.description}
                    {canStopNote}
                  </p>
                </div>

                <ol className="divide-y divide-border/55">
                  {entries.map((entry) => {
                    const { id, coin, scenario, archetype, route, logoSrc, pinDate, reviewedDate } = entry;
                    const dossierHref = failureScenarioDossierPath(id);
                    const profileHref = `${buildStablecoinUrl(id)}#how-it-breaks`;
                    const showFullName = coin.name.toLowerCase() !== coin.symbol.toLowerCase();
                    return (
                      <li key={id} className="py-5 sm:py-6">
                        <article className="grid gap-4 md:grid-cols-[11.5rem_minmax(0,1fr)] lg:grid-cols-[12rem_minmax(0,1fr)_20.5rem] lg:items-start lg:gap-7">
                          <div className="flex flex-col gap-1.5">
                            <h3 className="leading-none">
                              <Link
                                href={dossierHref}
                                className="pharos-focus-ring group inline-flex min-h-11 items-center gap-2 rounded-sm text-foreground transition-colors hover:text-brand-accent-text sm:min-h-8"
                              >
                                <CoinAvatar logoSrc={logoSrc} symbol={coin.symbol} size="md" />
                                <span className="pharos-display text-lg font-bold tracking-tight">
                                  {coin.symbol}
                                </span>
                                <span className="sr-only">: {scenario.title}</span>
                                <ArrowUpRight
                                  aria-hidden="true"
                                  className="h-4 w-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-brand-accent-text"
                                />
                              </Link>
                            </h3>
                            {showFullName ? (
                              <p className="text-xs text-muted-foreground">{coin.name}</p>
                            ) : null}
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {archetype ? (
                                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                  <span
                                    aria-hidden="true"
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{ backgroundColor: MECHANISM_ACCENT_VAR[archetype] }}
                                  />
                                  <span>{MECHANISM_ARCHETYPE_SHORT_LABELS[archetype]}</span>
                                </span>
                              ) : null}
                              {coin.flags.navToken ? (
                                <span className="rounded-full border border-border/70 bg-muted/40 px-1.5 py-px text-2xs font-medium text-foreground">
                                  NAV share
                                </span>
                              ) : null}
                            </div>
                          </div>

                          <div className="min-w-0 space-y-2.5">
                            <p className="text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
                              {scenario.thesis}
                            </p>
                            <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
                              {scenario.window ? (
                                <p className="[overflow-wrap:anywhere]">
                                  <span className="font-medium text-foreground/85">
                                    {scenario.window.label}:
                                  </span>{" "}
                                  <span>{scenario.window.duration}</span>
                                </p>
                              ) : null}
                              <p className="flex flex-col gap-0.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-2">
                                <span className="whitespace-nowrap">
                                  Evidence pinned{" "}
                                  <time dateTime={pinDate} className="pharos-numeric text-foreground/85">
                                    {pinDate}
                                  </time>
                                </span>
                                <span aria-hidden="true" className="hidden sm:inline">·</span>
                                <span className="whitespace-nowrap">
                                  Content approved{" "}
                                  <time dateTime={reviewedDate} className="pharos-numeric text-foreground/85">
                                    {reviewedDate}
                                  </time>
                                </span>
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 text-xs">
                              <Link
                                href={dossierHref}
                                className="pharos-focus-ring group inline-flex min-h-11 items-center gap-1 rounded-sm font-medium text-foreground transition-colors hover:text-brand-accent-text sm:min-h-7"
                              >
                                <span>Read full dossier</span>
                                <ArrowUpRight
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                                />
                              </Link>
                              <Link
                                href={profileHref}
                                className="pharos-focus-ring inline-flex min-h-11 items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground hover:underline hover:underline-offset-4 sm:min-h-7"
                              >
                                On the {coin.symbol} profile
                              </Link>
                            </div>
                          </div>

                          <div className="min-w-0 md:col-start-2 lg:col-start-3">
                            <ScenarioRouteSummary route={route} />
                          </div>
                        </article>
                      </li>
                    );
                  })}
                </ol>
              </section>
            );
          })}
        </div>
      )}

      <DisclosurePanel
        variant="inset"
        summary={<span>How these scenarios are reviewed, pinned, and withdrawn</span>}
      >
        <div className="space-y-2 text-xs leading-relaxed text-muted-foreground">
          <p>
            A maintainer approves each scenario&apos;s exact text, bound by a SHA-256 content hash. Every row shows
            both the date its on-chain and document facts were pinned and the date its text was approved; figures
            across different pin dates reflect the state at each coin&apos;s pin, not live readings.
          </p>
          <p>
            Policy calls for a monthly re-check of recorded facts. A scenario is withdrawn from this index if a
            condition that breaks its path is met, or if its text changes while awaiting fresh approval. None is a
            prediction, an observed compromise, or a Safety Score input.
          </p>
        </div>
      </DisclosurePanel>

      <SeeAlsoFooter route={HUB_PATH} />
    </LearnPageShell>
  );
}
