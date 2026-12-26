"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { DepegEvent } from "@shared/types/peg";
import { AlertTriangle, Radar } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { DataHealthBanner } from "@/components/data-health-banner";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { SEVERITY_GLYPH } from "@/components/tape/event-card";
import { ClassDigestRow } from "@/components/tape/class-digest-row";
import { timeAgo } from "@shared/lib/format";
import { formatRelativeTimeMs } from "@shared/lib/relative-time";
import type { DigestedDay } from "@/lib/tape-digest";
import type { TapeEventSeverity } from "@shared/types/tape-event";
import type { ActiveFilterChip } from "./timeline-controller";
import { getLogoSrc } from "@/lib/logos";
import type { ApiMeta } from "@/lib/api";
import { deriveDataHealth, formatDataHealthTimestamp, isPublicWarning, type DataHealthInfo } from "@/lib/data-health";
import { CRON_TAPE } from "@/lib/cron-intervals";
import {
  eventDomId,
  formatDayLabel,
  openIncidentPrefix,
  quietDayEventTokens,
  retainedIncidentPrefix,
} from "./timeline-feed-helpers";
import type { TimelineActiveStatus } from "./use-timeline-feed-data";

/** Below public staleness a timestamp tooltip names only the source date (ADR-42). */
function healthTooltip(health: DataHealthInfo): string {
  return isPublicWarning(health) ? health.message : formatDataHealthTimestamp(health.dataUpdatedAt, "en-US", "UTC");
}

export function EventSkeleton() {
  return (
    <div className="divide-y divide-border/60 border-y border-border/60" aria-hidden="true">
      {Array.from({ length: 6 }).map((_, i) => (
        <Skeleton key={i} className="h-12 w-full rounded-none" />
      ))}
    </div>
  );
}
export function EmptyState({
  onClearAll,
  activeChips,
  fallbackLabel,
}: {
  onClearAll: () => void;
  activeChips: readonly ActiveFilterChip[];
  fallbackLabel: string;
}) {
  return (
    <div className="border-y border-border/60 px-3 py-10 text-center font-mono text-xs text-muted-foreground">
      <Radar className="mx-auto mb-3 h-6 w-6 text-muted-foreground" aria-hidden="true" />
      <p className="uppercase tracking-wider text-foreground">No events match these filters.</p>
      {activeChips.length > 0 ? (
        <>
          <p className="mt-1">Remove a filter to widen the view:</p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
            {activeChips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                onClick={chip.onClear}
                aria-label={`Clear filter: ${chip.label}`}
                className="pharos-focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-none border border-border/60 px-3 py-2 font-mono text-xs uppercase tracking-wide text-foreground hover:bg-accent/40 sm:min-h-0 sm:px-2 sm:py-0.5"
              >
                <span>{chip.label}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
          <Button variant="ghost" size="sm" className="mt-4 font-mono text-xs uppercase tracking-wide text-muted-foreground" onClick={onClearAll}>
            Reset all filters
          </Button>
        </>
      ) : (
        <>
          <p className="mt-1">Try widening the time window or dropping the severity floor.</p>
          <Button variant="outline" size="sm" className="mt-4 font-mono uppercase tracking-wide" onClick={onClearAll}>
            {fallbackLabel}
          </Button>
        </>
      )}
    </div>
  );
}

interface SummaryBandProps {
  loadedCount: number;
  totalCount: number | null;
  openCount: number | null;
  windowLabel: string;
  severityLabel: string;
  dataUpdatedAt: number;
  meta: ApiMeta | null;
  error: Error | null;
  nowMs: number;
  lastEventTs: number | null;
  /** An admitted response page, even an empty one, is observed data; a missing one has no count. */
  hasData: boolean;
  phosphor: boolean;
  showPhosphorToggle: boolean;
  onTogglePhosphor: () => void;
}

export function SummaryBand({ loadedCount, totalCount, openCount, windowLabel, severityLabel, dataUpdatedAt, meta, error, nowMs, lastEventTs, hasData, phosphor, showPhosphorToggle, onTogglePhosphor }: SummaryBandProps) {
  const showsPartial = totalCount != null && totalCount > loadedCount;
  const countNode = !hasData ? (
    <span aria-hidden="true" className="inline-block h-3 w-40 max-w-full animate-pulse rounded-md bg-accent align-middle" />
  ) : showsPartial ? (
    <span className="font-semibold text-foreground">
      Showing {loadedCount.toLocaleString()} of {totalCount!.toLocaleString()} events
    </span>
  ) : totalCount != null ? (
    <span className="font-semibold text-foreground">
      {loadedCount.toLocaleString()} {loadedCount === 1 ? "event" : "events"}
    </span>
  ) : (
    <span className="font-semibold text-foreground">
      Showing {loadedCount.toLocaleString()} {loadedCount === 1 ? "event" : "events"}
    </span>
  );
  const parts: ReactNode[] = [];
  parts.push(countNode);
  parts.push(<span key="window">{windowLabel}</span>);
  parts.push(<span key="severity">{severityLabel}</span>);
  const health = deriveDataHealth({ label: "Timeline", staleTime: CRON_TAPE, dataUpdatedAt, meta, error, hasData: dataUpdatedAt > 0 }, nowMs);
  if (health.dataUpdatedAt > 0) {
    parts.push(
      <span key="updated" title={healthTooltip(health)} className="inline-flex items-center gap-1.5">
        {health.state === "fresh" ? (
          <span
            aria-hidden="true"
            className="font-mono leading-none text-emerald-600 motion-safe:animate-pulse motion-reduce:animate-none dark:text-emerald-400"
          >
            ▌
          </span>
        ) : null}
        <span>Updated {timeAgo(Math.floor(health.dataUpdatedAt / 1000), nowMs / 1000)}</span>
      </span>,
    );
  }
  // Late-arriving incidents trail the stable slots so they never push neighbors.
  if (openCount != null && openCount > 0) {
    parts.push(
      <span key="open" className="font-semibold text-amber-700 dark:text-amber-400">
        {openCount} open {openCount === 1 ? "incident" : "incidents"}
      </span>,
    );
  }
  return (
    <div className="space-y-1" data-timeline-slot="summary">
      <p className="flex min-h-11 lg:min-h-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] uppercase tabular-nums tracking-wider text-muted-foreground">
        {parts.map((part, i) => (
          <span key={i} className="contents">
            {i > 0 ? <span aria-hidden="true">·</span> : null}
            {part}
          </span>
        ))}
        {showPhosphorToggle ? (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={onTogglePhosphor}
              aria-pressed={phosphor}
              aria-label={phosphor ? "Turn off phosphor reading mode" : "Turn on phosphor reading mode"}
              className="phosphor-toggle inline-flex min-h-11 items-center rounded px-2 py-2"
            >
              {phosphor ? "[■] CRT" : "[ ] CRT"}
            </button>
          </>
        ) : null}
      </p>
      <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground" data-timeline-slot="last-event">
        {lastEventTs != null ? (
          <>
            Last event: {formatRelativeTimeMs(lastEventTs, { now: nowMs })}{" "}
            <span className="text-muted-foreground/70">· {new Date(lastEventTs).toISOString().replace("T", " ").slice(0, 16)} UTC</span>
          </>
        ) : "\u00a0"}
      </p>
    </div>
  );
}

/** Pre-clock stand-in sharing SummaryBand's reserved rows; no clock or count is fabricated. */
export function SummaryBandSkeleton() {
  return (
    <div className="space-y-1" data-timeline-slot="summary" aria-hidden="true">
      <div className="flex min-h-11 lg:min-h-0 items-center font-mono text-[11px]">
        <Skeleton className="h-3 w-64 max-w-full" />
      </div>
      <p className="font-mono text-[11px]" data-timeline-slot="last-event">{"\u00a0"}</p>
    </div>
  );
}

interface OpenIncidentsSectionProps {
  /** The census: open incidents on active-registry coins, newest first. */
  incidents: readonly DepegEvent[] | null;
  /** Open records on frozen or retired coins, named apart from the census. */
  inactive?: readonly DepegEvent[] | null;
  status: TimelineActiveStatus;
  health: DataHealthInfo;
  onRetry: () => void;
  logos: Record<string, string>;
  nowMs: number;
}

/** Census rows shown before "Show all"; the heading always counts the whole census. */
const OPEN_INCIDENT_PREVIEW = 3;

export function OpenIncidentsSection({ incidents, inactive, status, health, onRetry, logos, nowMs }: OpenIncidentsSectionProps) {
  const [showAll, setShowAll] = useState(false);
  const retained = status === "retained";
  const openCount = (incidents?.length ?? 0) + (inactive?.length ?? 0);
  // A retained empty census never asserts current zero; only a material age warns.
  if (retained && incidents && openCount === 0) return <DataHealthBanner entries={[health]} />;
  if (status === "available" && incidents && openCount === 0) return null;
  // An unfinished census is not a reader notice; only a failed read is.
  if (status === "incomplete" && !incidents?.length) return null;
  const incidentRow = (event: DepegEvent) => (
    <Link
      key={event.id}
      href={`${buildStablecoinUrl(event.stablecoinId)}#peg-history`}
      data-depeg-event-id={event.id}
      aria-label={retained
        ? `${event.symbol} depeg incident ${event.id}, open at last observation`
        : `${event.symbol} active depeg incident ${event.id}`}
      className="pharos-focus-ring grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 border-b border-border/60 px-3 py-1.5 font-mono text-xs tabular-nums hover:bg-muted/30 sm:grid-cols-[minmax(6.5rem,auto)_minmax(0,1fr)_auto_auto]"
    >
      <span className="inline-flex min-w-0 items-center gap-2">
        <StablecoinLogo src={getLogoSrc(logos, event.stablecoinId)} name={event.symbol} size={20} />
        <span className="truncate font-semibold">{event.symbol}</span>
      </span>
      <span className={`${retained ? "max-sm:col-span-full max-sm:text-pretty sm:truncate" : "truncate"} text-amber-700 dark:text-amber-400`}>
        {retained ? retainedIncidentPrefix(event, health.dataUpdatedAt) : openIncidentPrefix(event, nowMs)}
      </span>
      <time
        dateTime={new Date(event.startedAt * 1000).toISOString()}
        className={`whitespace-nowrap text-muted-foreground${retained ? " max-sm:col-span-full" : ""}`}
      >
        Started {new Date(event.startedAt * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC
      </time>
      <span className={`whitespace-nowrap text-right text-muted-foreground${retained ? " max-sm:col-start-2 max-sm:row-start-1" : ""}`}>
        {event.constituentEventCount != null
          ? `${event.constituentEventCount} threshold ${event.constituentEventCount === 1 ? "crossing" : "crossings"}`
          : "—"}
      </span>
    </Link>
  );
  const inactiveDisclosure = (summary: string) => inactive?.length ? (
    <DisclosurePanel
      variant="plain"
      chevronPosition="none"
      summaryClassName="flex w-full min-h-11 items-center gap-2 rounded-none px-3 font-mono text-[11px] font-normal text-muted-foreground hover:bg-muted/30 sm:min-h-0 sm:py-1.5"
      contentClassName="mt-0 border-t border-border/60"
      summary={
        <>
          <span aria-hidden="true" className="transition-transform group-open/disclosure:rotate-90">▸</span>
          {summary}
        </>
      }
    >
      {inactive.map(incidentRow)}
    </DisclosurePanel>
  ) : null;
  // An empty census with open records only on frozen or retired coins is a footnote,
  // not an amber "Currently open · 0 incidents" heading over an empty list.
  if (incidents?.length === 0 && inactive?.length) {
    const summary = `${inactive.length} open on frozen or retired coins`;
    return (
      <section role="region" aria-label={summary} className="space-y-1">
        {retained ? <DataHealthBanner entries={[health]} /> : null}
        {inactiveDisclosure(summary)}
      </section>
    );
  }
  return (
    <section
      role="region"
      aria-labelledby="tape-open-incidents-heading"
      className="space-y-1"
    >
      <h2
        id="tape-open-incidents-heading"
        className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-amber-700 dark:text-amber-400"
      >
        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
        {retained ? "Open at last observation"
          : incidents ? `Currently open · ${incidents.length} ${incidents.length === 1 ? "incident" : "incidents"}` : "Active incident status"}
      </h2>
      {retained ? <DataHealthBanner entries={[health]} /> : null}
      {!incidents ? (
        <div role="status" className="border-y border-amber-500/30 px-3 py-2 font-mono text-xs text-muted-foreground">
          {status === "loading" ? "Loading current activity…"
            : "Current activity unavailable; active incidents cannot be confirmed."}
          {health.dataUpdatedAt > 0 ? (
            <span title={healthTooltip(health)}> Last source update {timeAgo(Math.floor(health.dataUpdatedAt / 1000), nowMs / 1000)}.</span>
          ) : null}
          {status !== "loading" ? (
            <Button variant="ghost" size="sm" onClick={onRetry}>Retry active incidents</Button>
          ) : null}
        </div>
      ) : (
        <div className="border-y border-amber-500/30">
          <p className="border-b border-border/40 px-3 py-1 font-mono text-[11px] text-muted-foreground">
            {retained ? "Incidents open at last observation" : "Incidents on active coins"}, newest first · independent of feed filters
            {health.dataUpdatedAt > 0 ? ` · Updated ${timeAgo(Math.floor(health.dataUpdatedAt / 1000), nowMs / 1000)}` : ""}
          </p>
          <div
            aria-hidden="true"
            className="hidden border-b border-border/50 bg-muted/20 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground sm:grid sm:grid-cols-[minmax(6.5rem,auto)_minmax(0,1fr)_auto_auto] sm:gap-x-4"
          >
            <span>Coin</span>
            <span>Status</span>
            <span>Started</span>
            <span className="text-right">Crossings</span>
          </div>
          {(showAll ? incidents : incidents.slice(0, OPEN_INCIDENT_PREVIEW)).map(incidentRow)}
          {incidents.length > OPEN_INCIDENT_PREVIEW ? (
            <button
              type="button"
              onClick={() => setShowAll((open) => !open)}
              aria-expanded={showAll}
              className="pharos-focus-ring flex min-h-11 w-full items-center border-b border-border/60 px-3 font-mono text-[11px] uppercase tracking-wider text-muted-foreground hover:bg-muted/30 hover:text-foreground sm:min-h-0 sm:py-1.5"
            >
              {showAll ? `Show the ${OPEN_INCIDENT_PREVIEW} newest` : `Show all ${incidents.length}`}
            </button>
          ) : null}
          {inactiveDisclosure(`+${inactive?.length ?? 0} on frozen or retired coins`)}
        </div>
      )}
    </section>
  );
}

interface DayDigestSectionProps {
  day: DigestedDay;
  nowMs: number;
  logos: Record<string, string>;
  highlightedId: string | null;
  /** The page cut this day mid-way, so its count is a floor and it is never a quiet day. */
  partial?: boolean;
}

export function DayDigestSection({ day, nowMs, logos, highlightedId, partial = false }: DayDigestSectionProps) {
  const { primary, secondary } = formatDayLabel(day.dayKey, nowMs);
  const classCount = day.classes.length;
  const maxSev: TapeEventSeverity = day.classes[0]?.maxSeverity ?? "info";
  const glyph = SEVERITY_GLYPH[maxSev];
  const isQuiet = !partial && day.totalCount <= 3;
  const countLabel = `${day.totalCount}${partial ? "+" : ""} EVT`;
  const quietTokens = isQuiet ? quietDayEventTokens(day) : [];
  const classDigestRows = day.classes.map((digest) => (
    <ClassDigestRow
      key={`${day.dayKey}-${digest.classSlug}`}
      digest={digest}
      nowMs={nowMs}
      logos={logos}
      highlightedId={highlightedId}
      eventDomId={eventDomId}
    />
  ));

  return (
    <section aria-label={`${primary} ${secondary}`}>
      <div className="sticky top-[var(--sticky-header-bottom,3.75rem)] z-10 -mx-1 bg-background/90 px-1 py-1 backdrop-blur supports-[backdrop-filter]:bg-background/75">
        <div className="flex min-w-0 flex-col items-start gap-1 font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground sm:flex-row sm:items-center sm:gap-3">
          <span aria-hidden="true" className="hidden sm:inline">───</span>
          <h3 className="max-w-full break-words leading-snug text-foreground sm:shrink-0">
            {primary} <span className="text-muted-foreground">· {secondary}</span>
          </h3>
          <span className="max-w-full break-words leading-snug tabular-nums text-muted-foreground sm:shrink-0">
            <span aria-hidden="true" className="hidden sm:inline">· </span>
            {countLabel} · {classCount} CLS · MAX {glyph}
          </span>
          <span aria-hidden="true" className="w-full border-t border-border/60 sm:flex-1" />
        </div>
      </div>
      {isQuiet ? (
        <DisclosurePanel
          variant="plain"
          chevronPosition="none"
          className="border-b border-border/30"
          summaryClassName="flex w-full min-h-0 flex-wrap items-center gap-x-2.5 gap-y-1 rounded-none px-3 py-2 font-mono text-xs font-normal text-muted-foreground transition-colors hover:bg-muted/30 sm:min-h-0"
          contentClassName="mt-0 border-t border-border/20"
          summary={
            <>
              <span aria-hidden="true" className="shrink-0 transition-transform group-open/disclosure:rotate-90">▸</span>
              <span className="shrink-0 uppercase tracking-wide tabular-nums text-foreground">
                {primary} · {secondary}
              </span>
              <span className="shrink-0 uppercase tracking-wide tabular-nums">
                · {countLabel}
              </span>
              {quietTokens.length > 0 ? (
                <span className="min-w-0 flex-[1_1_12rem] break-words lowercase">
                  · {quietTokens.join(" · ")}
                </span>
              ) : null}
            </>
          }
        >
          {classDigestRows}
        </DisclosurePanel>
      ) : (
        <div>{classDigestRows}</div>
      )}
    </section>
  );
}
