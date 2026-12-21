"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { ChevronRight, Search, X } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { useDigestArchive, useDigestSnapshot } from "@/hooks/api-hooks";
import { digestDateSlug, useDigestLead } from "@/hooks/use-digest-lead";
import { URL_FILTER_HISTORY_CHANGE_EVENT, useUrlFilters } from "@/hooks/use-url-filters";
import { DailyDigest } from "@/components/digest/daily-digest";
import { DigestAtAGlanceStrip, DigestSnapshot } from "@/components/digest/digest-snapshot";
import { StaleDataBanner } from "@/components/stale-data-banner";
import { QueryErrorNotice } from "@/components/query-error-notice";
import { TermText } from "@/components/term-text";
import { Term } from "@/components/term";
import { parseTermMarkup } from "@/lib/term-markup";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { PSI_BAND_CLASSES, type ConditionBand } from "@shared/lib/classification";
import { formatBps, formatCurrency, formatLongDate } from "@shared/lib/format";
import type { DigestArchiveEntry, DigestContentEntry, DigestRiskSignal, DigestSnapshotResponse } from "@shared/types/digest";
import {
  buildDigestTriggerRecord,
  digestMonthKey,
  EDITORIAL_BODY_STYLE,
  EDITORIAL_META_STYLE,
  formatDigestMonthLabel,
  formatDigestTriggerRate,
  parseDigestParagraph,
  splitDigestParagraphs,
  type DigestTriggerRecord,
  type DigestTriggerRecordStatus,
} from "@/lib/digest";
import { cn } from "@/lib/utils";

const SKELETON_ROWS = Array.from({ length: 5 }, (_, i) => i);

function toDigestSlug(ts: number, digestType: "daily" | "weekly"): string {
  const date = digestDateSlug(ts);
  return digestType === "weekly" ? `${date}-weekly` : date;
}

function formatWireDate(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString("en-US", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).toUpperCase();
}

function formatWeeklyMasthead({ generatedAt, weekStart, weekEnd }: WeeklyTeaserEntry): string {
  const formatDate = (date: Date) => formatLongDate(date, { utc: true });
  if (weekStart && weekEnd && weekStart <= weekEnd && weekEnd <= digestDateSlug(generatedAt)) {
    const start = formatDate(new Date(weekStart));
    return weekStart === weekEnd ? start : `${start} – ${formatDate(new Date(weekEnd))}`;
  }
  return `Published ${formatDate(new Date(generatedAt * 1000))}`;
}

function formatArchiveRiskSignal(signal: DigestRiskSignal): string {
  return `${signal.symbol} ${formatBps(signal.bps)}`;
}

export type DigestArchiveView = "all" | "daily" | "weekly";

function normalizeDigestArchiveView(value: string | null): DigestArchiveView {
  return value === "daily" || value === "weekly" ? value : "all";
}

function filterDigestArchiveEntries(
  entries: readonly DigestArchiveEntry[],
  options: {
    view: DigestArchiveView;
    month: string | null;
    query: string;
    latestDailySlug?: string | null;
  },
): DigestArchiveEntry[] {
  const query = options.query.trim().toLocaleLowerCase();
  return entries.filter((entry) => {
    const isWeekly = entry.digestType === "weekly";
    // Include the lead edition in explicit search results; only hide it from the
    // default browse list where it already sits directly above.
    if (!query && options.latestDailySlug && toDigestSlug(entry.generatedAt, entry.digestType ?? "daily") === options.latestDailySlug) {
      return false;
    }
    if (options.view !== "all" && (isWeekly ? "weekly" : "daily") !== options.view) return false;
    if (options.month && digestMonthKey(entry.generatedAt) !== options.month) return false;
    if (query) {
      const haystack = [entry.digestTitle, entry.digestText, entry.digestExtended]
        .filter((value): value is string => Boolean(value))
        .join(" ")
        .toLocaleLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

type WeeklyTeaserEntry = Pick<DigestArchiveEntry, "digestTitle" | "digestExtended" | "generatedAt" | "editionNumber"> & {
  weekStart?: string;
  weekEnd?: string;
};

function WeeklyTeaser({ entry, href }: { entry: WeeklyTeaserEntry; href: string }) {
  const paragraphs = splitDigestParagraphs(entry.digestExtended);
  if (paragraphs.length === 0) return null;

  const raw = parseDigestParagraph(paragraphs[0]).bodyText;
  const teaser = raw.split(/(?<=\.)\s/)[0] || raw;
  const weeklyLabel = entry.editionNumber ? `Pharos Weekly Recap #${entry.editionNumber}` : "Pharos Weekly Recap";

  return (
    <div className="rounded-xl border border-border/60 bg-muted/15 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="pharos-label">
          {weeklyLabel}
        </p>
        <p className="text-xs text-muted-foreground">{formatWeeklyMasthead(entry)}</p>
      </div>
      <h3 className="mt-2 text-lg font-bold tracking-tight" style={EDITORIAL_BODY_STYLE}>
        {entry.digestTitle || "The Week in Review"}
      </h3>
      <p className="mt-1.5 text-sm leading-relaxed text-foreground/80 line-clamp-4" style={EDITORIAL_BODY_STYLE}>
        <TermText text={teaser} />
      </p>
      <Link
        href={href}
        className="pharos-label pharos-focus-ring mt-3 inline-block rounded-sm transition-colors hover:text-foreground"
      >
        Read the full recap &rarr;
      </Link>
    </div>
  );
}

function WireSectionRule({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span className="pharos-label">
        {label}
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}

const TRIGGER_STATUS_LABELS: Record<DigestTriggerRecordStatus, string> = {
  hit: "Hit",
  missed: "Missed",
  expired: "Expired",
  pending: "Pending",
  unavailable: "Unavailable",
};

const TRIGGER_STATUS_CLASSES: Record<DigestTriggerRecordStatus, string> = {
  hit: "text-emerald-700 dark:text-emerald-300",
  missed: "text-red-700 dark:text-red-300",
  expired: "text-muted-foreground",
  pending: "text-amber-700 dark:text-amber-300",
  unavailable: "text-muted-foreground",
};

function TriggerRecordStat({
  label,
  value,
  status,
}: {
  label: string;
  value: number;
  status: DigestTriggerRecordStatus;
}) {
  return (
    <div className="rounded-md border border-border/50 bg-background/45 px-2.5 py-2">
      <p className="pharos-label">
        {label}
      </p>
      <p className={cn("mt-1 font-mono text-lg font-semibold", TRIGGER_STATUS_CLASSES[status])}>{value}</p>
    </div>
  );
}

function TriggerRecordSection({ record }: { record: DigestTriggerRecord }) {
  const summaryStats = record.total === 0
    ? "No recorded outcomes"
    : `${formatDigestTriggerRate(record.hitRate)} hit share · ${record.resolved} resolved · ${record.pending} pending`;

  return (
    <section aria-labelledby="digest-trigger-record" className="space-y-3">
      <DisclosurePanel
        variant="inset"
        summary={
          <span className="flex flex-wrap items-baseline justify-between gap-2">
            <span id="digest-trigger-record" className="font-semibold text-foreground">
              Trigger record
            </span>
            <span className="font-mono text-xs font-normal text-muted-foreground">
              {summaryStats}
            </span>
          </span>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <p className="pharos-label">The digest&rsquo;s own scoreboard</p>
              <p className="text-sm font-semibold tracking-tight text-foreground">
                Issued triggers, deduplicated per trigger chain
              </p>
            </div>
            <p className="pharos-meta">{record.total} recorded outcome{record.total === 1 ? "" : "s"}</p>
          </div>

          {record.total === 0 ? (
            <p className="pharos-empty-note">
              The archive does not currently carry forward-look outcomes, so there is no trigger record to summarize.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                <TriggerRecordStat label={TRIGGER_STATUS_LABELS.hit} value={record.hit} status="hit" />
                <TriggerRecordStat label={TRIGGER_STATUS_LABELS.missed} value={record.missed} status="missed" />
                <TriggerRecordStat label={TRIGGER_STATUS_LABELS.expired} value={record.expired} status="expired" />
                <TriggerRecordStat label={TRIGGER_STATUS_LABELS.pending} value={record.pending} status="pending" />
                <TriggerRecordStat label={TRIGGER_STATUS_LABELS.unavailable} value={record.unavailable} status="unavailable" />
              </div>

              <div className="space-y-2 border-t border-border/50 pt-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="pharos-label">
                    Resolved trigger record
                  </p>
                  <p className="font-mono text-sm font-semibold text-foreground">
                    {formatDigestTriggerRate(record.hitRate)} hit share
                  </p>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Headline denominator: hit ÷ (hit + missed + expired). Pending counts only active checks on the latest edition; pending and unavailable stay outside the denominator.
                </p>
              </div>

              <div className="space-y-2 border-t border-border/50 pt-3">
                <p className="pharos-label">
                  By trigger class
                </p>
                <div className="space-y-2">
                  {record.buckets.map((bucket) => (
                    <div key={bucket.key} className="grid gap-1.5 rounded-md border border-border/40 px-2.5 py-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">{bucket.label}</p>
                        <p className="text-xs text-muted-foreground">
                          {bucket.total} outcome{bucket.total === 1 ? "" : "s"} · {bucket.resolved} resolved · {formatDigestTriggerRate(bucket.hitRate)} hit share
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-2xs">
                        <span className={TRIGGER_STATUS_CLASSES.hit}>H {bucket.hit}</span>
                        <span className={TRIGGER_STATUS_CLASSES.missed}>M {bucket.missed}</span>
                        <span className={TRIGGER_STATUS_CLASSES.expired}>E {bucket.expired}</span>
                        <span className={TRIGGER_STATUS_CLASSES.pending}>P {bucket.pending}</span>
                        <span className={TRIGGER_STATUS_CLASSES.unavailable}>Unavailable {bucket.unavailable}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {record.unclassifiedCount > 0 ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Trigger classes are separate lenses, not directly comparable. Unclassified outcomes stay separate because their archived trigger metric is unavailable. No naive-persistence baseline is shown because the archive does not publish one.
                </p>
              ) : (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Classes use the metric carried by each archived trigger; their rates are separate lenses, not directly comparable. The archive does not publish a naive-persistence baseline.
                </p>
              )}
            </>
          )}
        </div>
      </DisclosurePanel>
    </section>
  );
}

const DIGEST_HASH_EVENTS = ["hashchange", "popstate", URL_FILTER_HISTORY_CHANGE_EVENT];
const getSelectedDigest = () => new URLSearchParams(window.location.hash.slice(1)).get("date");
const getServerSelectedDigest = () => null;

function subscribeToDigestHash(listener: () => void) {
  for (const event of DIGEST_HASH_EVENTS) window.addEventListener(event, listener);
  return () => {
    for (const event of DIGEST_HASH_EVENTS) window.removeEventListener(event, listener);
  };
}

interface DigestArchiveClientProps {
  initialLead?: DigestContentEntry;
  initialLatestWeekly?: DigestContentEntry;
  staticDates?: readonly string[];
  corrections?: Readonly<Record<string, { date: string; text: string }>>;
}

/**
 * Build an unambiguous symbol -> stablecoinId map from the selected edition's
 * own snapshot payload (avoids bundling the Cemetery + full client registry
 * into `/digest/`'s client JS).
 */
function buildSnapshotCoinMap(snapshot: DigestSnapshotResponse | undefined): ReadonlyMap<string, string> {
  if (!snapshot) return new Map();
  const candidates = new Map<string, Set<string>>();
  const add = (symbol: unknown, id: unknown) => {
    if (typeof symbol !== "string" || typeof id !== "string") return;
    const trimmed = symbol.trim();
    if (trimmed.length < 3 || !/[A-Z]/.test(trimmed) || !/^[A-Za-z0-9+.]+$/.test(trimmed)) return;
    const set = candidates.get(trimmed) ?? new Set<string>();
    set.add(id);
    candidates.set(trimmed, set);
  };
  for (const ev of snapshot.depegEvents ?? []) add(ev.symbol, ev.stablecoinId);
  const input = snapshot.inputData as Record<string, unknown> | null | undefined;
  const scanList = (list: unknown, symKey = "symbol") => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      add(rec[symKey], rec.stablecoinId ?? rec.id);
    }
  };
  if (input && typeof input === "object") {
    scanList(input.topDepegs);
    scanList(input.resolvedDepegs);
    scanList(input.standingConditions);
    scanList(input.yieldAnomalies);
    scanList(input.liquidityShifts);
    scanList(input.redemptionBackstops);
    scanList(input.supplyChanges7d, "coin");
    scanList(input.supplyVelocity, "coin");
    const biggest = input.biggestSupplyChange as Record<string, unknown> | null | undefined;
    if (biggest) add(biggest.symbol, biggest.id);
    const dews = input.dewsStress as Record<string, unknown> | undefined;
    scanList(dews?.bandChanges);
    scanList(dews?.elevatedCoins);
    const flows = input.mintBurnFlows as Record<string, unknown> | undefined;
    scanList(flows?.topPressure);
    scanList(flows?.topContributors);
    const safety = input.safetyScores as Record<string, unknown> | undefined;
    scanList(safety?.mentionedCoins);
  }
  const map = new Map<string, string>();
  for (const [symbol, ids] of candidates) {
    if (ids.size === 1) map.set(symbol, [...ids][0]!);
  }
  return map;
}

const SNAPSHOT_TOKEN_RE = /[A-Za-z0-9+.]{3,}/g;
const DISALLOWED_ADJACENT_RE = /[A-Za-z0-9$+_\u20AE]/;

function renderSnapshotLinkedText(
  text: string,
  coinMap: ReadonlyMap<string, string>,
  seen: Set<string>,
): React.ReactNode {
  if (coinMap.size === 0) return <TermText text={text} />;
  return parseTermMarkup(text).flatMap((segment, segIdx) => {
    if (segment.type === "term") {
      return <Term key={`term-${segIdx}`} slug={segment.slug}>{segment.label}</Term>;
    }
    const nodes: React.ReactNode[] = [];
    let lastIndex = 0;
    for (const match of segment.text.matchAll(SNAPSHOT_TOKEN_RE)) {
      const raw = match[0];
      const symbol = coinMap.has(raw) ? raw : raw.replace(/\.+$/, "");
      if (symbol.length < 3) continue;
      const start = match.index;
      const end = start + symbol.length;
      const prev = start > 0 ? segment.text[start - 1] : "";
      const prev2 = start > 1 ? segment.text[start - 2] : "";
      const next = end < segment.text.length ? segment.text[end] : "";
      const next2 = end + 1 < segment.text.length ? segment.text[end + 1] : "";
      if (
        (prev && DISALLOWED_ADJACENT_RE.test(prev))
        || (next && DISALLOWED_ADJACENT_RE.test(next))
        || ((prev === "." || prev === "-") && prev2 && /[A-Za-z0-9]/.test(prev2))
        || ((next === "." || next === "-") && next2 && /[A-Za-z0-9]/.test(next2))
      ) continue;
      const id = coinMap.get(symbol);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (start > lastIndex) nodes.push(segment.text.slice(lastIndex, start));
      nodes.push(
        <Link key={`coin-${segIdx}-${id}`} href={buildStablecoinUrl(id)} prefetch={false} className="pharos-prose-link">
          {symbol}
        </Link>,
      );
      lastIndex = end;
    }
    if (lastIndex < segment.text.length) nodes.push(segment.text.slice(lastIndex));
    return nodes;
  });
}

function SelectedEditionArticle({
  selectedDate,
  selectedEdition,
  correction,
  editionRef,
}: {
  selectedDate: string;
  selectedEdition: DigestArchiveEntry;
  correction: { date: string; text: string } | null;
  editionRef: React.RefObject<HTMLElement | null>;
}) {
  const { data: snapshotData } = useDigestSnapshot(selectedDate);
  const coinMap = useMemo(() => buildSnapshotCoinMap(snapshotData), [snapshotData]);
  const extendedParagraphs = splitDigestParagraphs(selectedEdition.digestExtended);
  const bodyParagraphs = extendedParagraphs.length > 0
    ? extendedParagraphs
    : splitDigestParagraphs(selectedEdition.digestText);
  const seenCoins = new Set<string>();
  const title = selectedEdition.digestTitle?.trim()
    || (selectedEdition.digestType === "weekly" ? "Weekly Recap" : "Daily Digest");

  return (
    <article
      ref={editionRef}
      id={`date=${selectedDate}`}
      aria-labelledby="selected-digest-title"
      tabIndex={-1}
      className="space-y-5"
    >
      <WireSectionRule label={formatLongDate(new Date(selectedEdition.generatedAt * 1000), { utc: true })} />
      <h2 id="selected-digest-title" className="text-3xl font-semibold tracking-tight">{title}</h2>
      <DigestAtAGlanceStrip date={selectedDate} />
      {correction && (
        <aside aria-label="Editorial correction" className="pharos-card-shell p-5">
          <p className="pharos-label">Correction · <time dateTime={correction.date}>{formatLongDate(new Date(correction.date), { utc: true })}</time></p>
          <p className="mt-3 leading-relaxed"><TermText text={correction.text} /></p>
        </aside>
      )}
      <div className="mx-auto max-w-[68ch] space-y-4">
        {bodyParagraphs.map((paragraph, index) => {
          const { headerText, bodyText } = parseDigestParagraph(paragraph);
          return (
            <p key={index} className="text-[1.06rem] leading-8 text-foreground/92" style={EDITORIAL_BODY_STYLE}>
              {headerText && <span className="font-semibold">{headerText}. </span>}
              {renderSnapshotLinkedText(bodyText, coinMap, seenCoins)}
            </p>
          );
        })}
      </div>
      <DigestSnapshot key={selectedDate} date={selectedDate} hideAtAGlance />
      <Link href="/digest/" className="pharos-focus-ring inline-block text-sm underline underline-offset-4">
        Back to the digest archive
      </Link>
    </article>
  );
}

export function DigestArchiveClient({
  initialLead,
  initialLatestWeekly,
  staticDates = [],
  corrections = {},
}: DigestArchiveClientProps = {}) {
  const { lead, leadSlug, leadDate, archiveQuery } = useDigestLead(initialLead);
  const selectedDate = useSyncExternalStore(subscribeToDigestHash, getSelectedDigest, getServerSelectedDigest);
  const selectedEdition = selectedDate
    ? archiveQuery.data?.digests.find((entry) => toDigestSlug(entry.generatedAt, entry.digestType ?? "daily") === selectedDate)
    : undefined;
  const editionRef = useRef<HTMLElement>(null);
  const displayedDate = selectedEdition ? selectedDate : null;

  useEffect(() => {
    if (displayedDate) {
      editionRef.current?.focus({ preventScroll: true });
      editionRef.current?.scrollIntoView?.();
    }
  }, [displayedDate]);

  const digestHref = (date: string) => staticDates.includes(date) ? `/digest/${date}/` : `/digest/#date=${date}`;
  const correction = displayedDate && Object.hasOwn(corrections, displayedDate) ? corrections[displayedDate] : null;

  const liveWeekly = useMemo(
    () => archiveQuery.data?.digests.find((entry) => entry.digestType === "weekly") ?? null,
    [archiveQuery.data],
  );
  const latestWeekly: WeeklyTeaserEntry | null = liveWeekly
    ?? (initialLatestWeekly
      ? {
          digestTitle: initialLatestWeekly.title,
          digestExtended: initialLatestWeekly.extended,
          generatedAt: initialLatestWeekly.generatedAt,
          editionNumber: initialLatestWeekly.editionNumber,
        }
      : null);
  const hasWeeklyTeaser = Boolean(latestWeekly && latestWeekly.digestExtended);
  const hasLead = Boolean(lead && leadDate && leadSlug);

  return (
    <div className="space-y-8">
      {selectedDate ? (
        selectedEdition ? (
          <SelectedEditionArticle
            selectedDate={selectedDate}
            selectedEdition={selectedEdition}
            correction={correction}
            editionRef={editionRef}
          />
        ) : archiveQuery.isLoading || archiveQuery.error ? null : (
          <p className="pharos-empty-note">This edition is unavailable in the digest archive.</p>
        )
      ) : hasLead && hasWeeklyTeaser && lead && leadDate && leadSlug && latestWeekly ? (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] lg:items-start">
          <section aria-label={leadDate} className="space-y-4">
            <WireSectionRule label={leadDate} />
            <DailyDigest data={lead} detailHref={digestHref(leadSlug)} />
          </section>
          <section aria-label="Weekly recap" className="space-y-4">
            <WireSectionRule label="The Week in Review" />
            <WeeklyTeaser entry={latestWeekly} href={digestHref(toDigestSlug(latestWeekly.generatedAt, "weekly"))} />
          </section>
        </div>
      ) : hasLead && lead && leadDate && leadSlug ? (
        <section aria-label={leadDate} className="space-y-4">
          <WireSectionRule label={leadDate} />
          <DailyDigest data={lead} detailHref={digestHref(leadSlug)} />
        </section>
      ) : hasWeeklyTeaser && latestWeekly ? (
        <section aria-label="Weekly recap" className="space-y-4">
          <WireSectionRule label="The Week in Review" />
          <WeeklyTeaser entry={latestWeekly} href={digestHref(toDigestSlug(latestWeekly.generatedAt, "weekly"))} />
        </section>
      ) : null}

      <DigestArchive latestDailySlug={leadSlug} query={archiveQuery} digestHref={digestHref} />
    </div>
  );
}

function DigestArchive({ latestDailySlug, query, digestHref }: {
  latestDailySlug: string | null;
  query: ReturnType<typeof useDigestArchive>;
  digestHref: (date: string) => string;
}) {
  const { data, isLoading, dataUpdatedAt, error, refetch, meta } = query;
  const { searchParams, setParam, replaceParams } = useUrlFilters();

  const setSearchQuery = (value: string): void => {
    replaceParams((params) => {
      if (value.trim()) {
        params.set("q", value);
      } else {
        params.delete("q");
      }
    });
  };

  const monthOptions = useMemo(() => {
    if (!data?.digests.length) return [];
    const seen = new Set<string>();
    const options: { key: string; label: string }[] = [];
    for (const d of data.digests) {
      const key = digestMonthKey(d.generatedAt);
      if (!seen.has(key)) {
        seen.add(key);
        options.push({ key, label: formatDigestMonthLabel(key) });
      }
    }
    return options;
  }, [data]);

  const activeView = normalizeDigestArchiveView(searchParams.get("view"));
  const searchQuery = searchParams.get("q") ?? "";
  const hasSearch = searchQuery.trim().length > 0;
  const requestedMonth = searchParams.get("month");

  // Everything except the month filter, so a selected month always has a row
  // unless the reader explicitly chose an empty one.
  const matchingEntries = useMemo(
    () => filterDigestArchiveEntries(data?.digests ?? [], {
      view: activeView,
      month: null,
      query: searchQuery,
      latestDailySlug,
    }),
    [data, activeView, latestDailySlug, searchQuery],
  );
  const defaultMonth = useMemo(
    () => matchingEntries[0] ? digestMonthKey(matchingEntries[0].generatedAt) : monthOptions[0]?.key ?? null,
    [matchingEntries, monthOptions],
  );
  // Auto-select "All months" (null) when searching or filtering weekly recaps,
  // or when the user explicitly chose "all".
  const activeMonth = requestedMonth === "all"
    ? null
    : requestedMonth && monthOptions.some((month) => month.key === requestedMonth)
      ? requestedMonth
      : hasSearch || activeView === "weekly"
        ? null
        : defaultMonth;

  const wireDigests = useMemo(
    () => activeMonth
      ? matchingEntries.filter((entry) => digestMonthKey(entry.generatedAt) === activeMonth)
      : matchingEntries,
    [matchingEntries, activeMonth],
  );

  const hasQualifiedCoverageRow = useMemo(
    () => wireDigests.some((entry) => entry.totalMcapUsd != null && entry.supplyCoverage?.observedCount !== 0 && !entry.supplyCoverage?.complete),
    [wireDigests],
  );

  const triggerRecord = useMemo(() => buildDigestTriggerRecord(data?.digests ?? []), [data]);

  if (isLoading) {
    return (
      <div className="flex min-h-screen flex-col gap-6">
        <div className="flex flex-col gap-3 border-t border-b border-border py-6">
          <Skeleton className="h-3 w-48 mx-auto" />
          <Skeleton className="h-3 w-36 mx-auto" />
          <Skeleton className="h-6 w-72 mt-4" />
          <Skeleton className="h-4 w-full mt-2" />
          <Skeleton className="h-4 w-4/5" />
        </div>
        {SKELETON_ROWS.map((i) => (
          <div key={i} className="flex items-center gap-4 py-2">
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-48" />
            <Skeleton className="h-3 w-20 ml-auto" />
          </div>
        ))}
      </div>
    );
  }

  // A failed refetch keeps the admitted archive envelope; only a read with nothing retained is an error.
  if (!data) {
    if (error) {
      return (
        <QueryErrorNotice
          error={error}
          onRetry={() => {
            void refetch();
          }}
        />
      );
    }
    return <p className="text-sm text-muted-foreground py-8">No digests yet. Check back tomorrow.</p>;
  }

  // Envelope availability, not row count: an aged empty generation still crosses its own budget.
  const healthBanner = (
    <StaleDataBanner queries={[{ preset: "digestArchive", dataUpdatedAt, error, hasData: true, meta }]} />
  );

  if (data.digests.length === 0) {
    return (
      <div className="space-y-8">
        {healthBanner}
        <p className="text-sm text-muted-foreground py-8">No digests yet. Check back tomorrow.</p>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {healthBanner}

      <section aria-label="Digest archive" className="space-y-4">
        <WireSectionRule label="Archive" />

        <div className="space-y-3 rounded-lg border border-border/50 bg-muted/10 p-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <fieldset className="space-y-1.5">
              <legend className="pharos-label">
                Edition type
              </legend>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by edition type">
                {(["all", "daily", "weekly"] as const).map((view) => (
                  <button
                    key={view}
                    type="button"
                    aria-pressed={activeView === view}
                    onClick={() => setParam("view", view)}
                    className={cn(
                      "pharos-control-pill min-h-10 px-3 text-xs font-semibold capitalize sm:min-h-8",
                      activeView === view && "pharos-control-pill-active",
                    )}
                  >
                    {view === "all" ? "All" : view}
                  </button>
                ))}
              </div>
            </fieldset>

            {monthOptions.length > 0 && (
              <label className="space-y-1.5 text-left">
                <span className="pharos-label block">
                  Month
                </span>
                <select
                  aria-label="Filter by month"
                  value={activeMonth ?? "all"}
                  onChange={(event) => setParam("month", event.target.value)}
                  className="min-h-10 rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background md:min-h-8 md:py-1"
                >
                  <option value="all" className="bg-background text-foreground">
                    All months
                  </option>
                  {monthOptions.map((month) => (
                    <option key={month.key} value={month.key} className="bg-background text-foreground">
                      {month.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <label className="block space-y-1.5">
            <span className="pharos-label block">
              Search title and body
            </span>
            <span className="relative block">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search the archive"
                aria-label="Search digest title and body"
                className="min-h-10 w-full rounded-md border border-border bg-background py-2 pl-9 pr-9 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear archive search"
                  onClick={() => setSearchQuery("")}
                  className="pharos-focus-ring absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </span>
          </label>

          <p className="pharos-meta" aria-live="polite">
            Showing {wireDigests.length} archive entr{wireDigests.length === 1 ? "y" : "ies"}
            {searchQuery.trim() ? ` matching “${searchQuery.trim()}”` : ""}.
          </p>
        </div>

        <div role="region" aria-live="polite" aria-label="Digest archive list">
          {wireDigests.length === 0 && (
            <p className="text-sm text-muted-foreground py-4">No digests match these filters.</p>
          )}
          {wireDigests.map((d, index) => {
            const isWeekly = d.digestType === "weekly";
            const slug = toDigestSlug(d.generatedAt, d.digestType ?? "daily");
            const coverage = d.supplyCoverage;
            const totalUniverse = coverage
              ? coverage.observedCount + coverage.unavailableCount + (coverage.carriedCount ?? 0)
              : null;
            const mcapLabel = coverage?.observedCount === 0
              ? "Mcap unavailable"
              : d.totalMcapUsd == null
                ? null
                : `${formatCurrency(d.totalMcapUsd, 0)}${coverage?.complete ? "" : "*"}`;
            const mcapTitle = coverage?.observedCount === 0
              ? "0 coins observed"
              : d.totalMcapUsd == null
                ? undefined
                : coverage
                  ? `${coverage.complete ? "Total mcap" : "Known mcap subtotal"} (${coverage.observedCount}/${totalUniverse} coins observed)`
                  : "Known mcap subtotal (coverage unproven)";
            // The risk signal often repeats verbatim across consecutive editions;
            // show it where it first appears or changes, not on every row.
            const previousSignal = index > 0 ? wireDigests[index - 1]?.riskSignal : null;
            const riskSignal =
              d.riskSignal &&
              (previousSignal?.symbol !== d.riskSignal.symbol || previousSignal?.bps !== d.riskSignal.bps)
                ? d.riskSignal
                : null;
            return (
              <Link
                key={`${slug}-${d.generatedAt}`}
                href={digestHref(slug)}
                className={cn(
                  "pharos-focus-ring flex items-start sm:items-center gap-3 sm:gap-4 border-b transition-colors -mx-2 px-2 rounded",
                  isWeekly
                    ? "py-3.5 border-border/60 bg-muted/25 hover:bg-muted/40"
                    : "py-3 md:py-2.5 border-border/30 hover:bg-muted/20",
                )}
              >
                <span className="font-mono text-xs text-muted-foreground w-14 shrink-0 mt-0.5 sm:mt-0">
                  {formatWireDate(d.generatedAt)}
                </span>
                <div className="flex-1 min-w-0">
                  <span
                    className={cn(
                      "flex flex-wrap items-center gap-x-1.5 gap-y-0.5 sm:flex-nowrap sm:truncate",
                      isWeekly ? "text-sm font-semibold" : "text-sm font-medium",
                    )}
                    style={EDITORIAL_META_STYLE}
                  >
                    {d.digestTitle?.trim() || (isWeekly ? "The Week in Review" : "Daily Digest")}
                    {isWeekly && (
                      <span className="rounded-sm border border-border/60 px-1.5 py-0.5 font-mono text-3xs font-semibold text-muted-foreground">
                        Weekly{d.editionNumber ? ` #${d.editionNumber}` : ""}
                      </span>
                    )}
                    {riskSignal && (
                      <span
                        className={cn(
                          "hidden rounded-sm border px-1.5 py-0.5 font-mono text-3xs font-semibold sm:inline",
                          riskSignal.severity === "critical"
                            ? "border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300"
                            : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                        )}
                      >
                        {formatArchiveRiskSignal(riskSignal)}
                      </span>
                    )}
                    {!isWeekly && d.editionNumber != null && (
                      <span className="font-mono text-[0.65rem] text-muted-foreground/70">#{d.editionNumber}</span>
                    )}
                  </span>
                  {(d.psiBand || mcapLabel || riskSignal) && (
                    <div className="flex flex-wrap items-center gap-2 mt-0.5 sm:hidden">
                      {riskSignal && (
                        <span
                          className={cn(
                            "text-xs font-mono font-medium",
                            riskSignal.severity === "critical"
                              ? "text-red-700 dark:text-red-300"
                              : "text-amber-700 dark:text-amber-300",
                          )}
                        >
                          {formatArchiveRiskSignal(riskSignal)}
                        </span>
                      )}
                      {d.psiBand && d.psiScore != null && (
                        <span
                          className={`text-xs font-mono font-medium ${d.psiBand in PSI_BAND_CLASSES ? PSI_BAND_CLASSES[d.psiBand as ConditionBand] : ""}`}
                        >
                          {d.psiBand} {d.psiScore.toFixed(1)}
                        </span>
                      )}
                      {mcapLabel && (
                        <span title={mcapTitle} className="text-xs font-mono text-muted-foreground">
                          {mcapLabel}
                        </span>
                      )}
                    </div>
                  )}
                </div>
                {d.psiBand && d.psiScore != null && (
                  <span
                    className={`text-xs font-mono font-medium px-1.5 py-0.5 rounded bg-muted/50 shrink-0 hidden sm:inline ${d.psiBand in PSI_BAND_CLASSES ? PSI_BAND_CLASSES[d.psiBand as ConditionBand] : ""}`}
                  >
                    {d.psiBand} {d.psiScore.toFixed(1)}
                  </span>
                )}
                {mcapLabel && (
                  <span title={mcapTitle} className="shrink-0 text-right text-xs font-mono text-muted-foreground hidden sm:inline">
                    {mcapLabel}
                  </span>
                )}
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5 sm:mt-0" />
              </Link>
            );
          })}
          {hasQualifiedCoverageRow && (
            <p className="mt-2.5 text-xs text-muted-foreground">
              * Known mcap subtotal where full-universe supply coverage was partial or unproven at publication.
            </p>
          )}
        </div>
      </section>

      <TriggerRecordSection record={triggerRecord} />
    </div>
  );
}
