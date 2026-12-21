/**
 * Editorial typography system for the Digest feature.
 *
 * Uses Newsreader editorial serif (via `--font-newsreader`, falling back to
 * Georgia) for both headlines and upright body copy, paired with JetBrains Mono
 * / Courier for datelines and figures.
 */

import { formatLongDate, formatPercentFromRatio, formatShortDate } from "@shared/lib/format";
import type { DigestArchiveEntry, DigestForwardLookOutcome, DigestNextTrigger } from "@shared/types/digest";

/** Inline style for upright editorial serif body copy (Newsreader carve-out with Georgia fallback). */
export const EDITORIAL_BODY_STYLE: React.CSSProperties = {
  fontFamily: "var(--font-newsreader, var(--font-digest-display, Georgia, 'Times New Roman', serif))",
  fontStyle: "normal",
};

export const EDITORIAL_META_STYLE: React.CSSProperties = {
  fontFamily: "'Courier New', Courier, monospace",
};

/** UTC month key ("YYYY-MM") for a digest timestamp; the archive filter and month counts share it. */
export function digestMonthKey(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 7);
}

/** Long "Month YYYY" label for a UTC digest month key. */
export function formatDigestMonthLabel(key: string): string {
  const [year, month] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1)).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Format a digest date string ("YYYY-MM-DD" or "YYYY-MM-DD-weekly") into a
 * localized label, with the month rendered in the requested style.
 */
export function formatDigestDateLabel(dateStr: string, monthStyle: "long" | "short"): string {
  const parts = dateStr
    .replace(/-weekly$/, "")
    .split("-")
    .map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return dateStr;
  const [year, month, day] = parts;
  const date = new Date(year, month - 1, day);
  if (isNaN(date.getTime())) return dateStr;
  return monthStyle === "long" ? formatLongDate(date) : formatShortDate(date);
}

export function splitDigestParagraphs(text: string | null | undefined): string[] {
  if (!text) return [];

  return text
    .split(/\r?\n\s*\r?\n/g)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

export function parseDigestParagraph(paragraph: string): { headerText: string | null; bodyText: string } {
  const headerMatch = paragraph.match(/^\*\*(.+?)\*\*\s*/);
  return {
    headerText: headerMatch?.[1]?.replace(/\.+$/, "") ?? null,
    bodyText: headerMatch ? paragraph.slice(headerMatch[0].length) : paragraph,
  };
}

/**
 * Get body paragraphs from digest data, falling back from extended to basic digest.
 */
export function getDigestBodyParagraphs({
  digest,
  digestExtended,
}: {
  digest: string | null | undefined;
  digestExtended: string | null | undefined;
}): string[] {
  const extendedParagraphs = splitDigestParagraphs(digestExtended);
  if (extendedParagraphs.length > 0) return extendedParagraphs;
  return splitDigestParagraphs(digest);
}

export type DigestTriggerRecordStatus = DigestForwardLookOutcome["status"];
export type DigestTriggerRecordClassKey = DigestNextTrigger["metric"] | "unknown";

export interface DigestTriggerRecordBucket {
  key: DigestTriggerRecordClassKey;
  label: string;
  hit: number;
  missed: number;
  expired: number;
  pending: number;
  unavailable: number;
  total: number;
  resolved: number;
  hitRate: number | null;
}

export interface DigestTriggerRecord {
  total: number;
  hit: number;
  missed: number;
  expired: number;
  pending: number;
  unavailable: number;
  resolved: number;
  hitRate: number | null;
  buckets: readonly DigestTriggerRecordBucket[];
  unclassifiedCount: number;
}

const DIGEST_TRIGGER_METRIC_ORDER: readonly DigestNextTrigger["metric"][] = [
  "depeg-bps",
  "supply-1d-usd",
  "supply-7d-usd",
  "bank-run-gauge",
  "dews-band",
  "psi-score",
  "yield-apy",
  "liquidity-score",
];

const DIGEST_TRIGGER_METRIC_LABELS: Record<DigestNextTrigger["metric"], string> = {
  "depeg-bps": "Depeg width",
  "supply-1d-usd": "Supply velocity (1d)",
  "supply-7d-usd": "Supply velocity (7d)",
  "bank-run-gauge": "Bank Run Gauge",
  "dews-band": "DEWS band",
  "psi-score": "PSI score",
  "yield-apy": "Yield APY",
  "liquidity-score": "Liquidity score",
};

function triggerMetricLookup(
  entries: readonly Pick<DigestArchiveEntry, "nextTriggers">[],
): ReadonlyMap<string, DigestNextTrigger["metric"]> {
  const metrics = new Map<string, DigestNextTrigger["metric"]>();
  const conflicts = new Set<string>();
  for (const entry of entries) {
    for (const trigger of entry.nextTriggers ?? []) {
      if (conflicts.has(trigger.id)) continue;
      const previous = metrics.get(trigger.id);
      if (previous && previous !== trigger.metric) {
        metrics.delete(trigger.id);
        conflicts.add(trigger.id);
        continue;
      }
      metrics.set(trigger.id, trigger.metric);
    }
  }
  return metrics;
}

function resolveDigestTriggerMetric(
  outcome: DigestForwardLookOutcome,
  metrics: ReadonlyMap<string, DigestNextTrigger["metric"]>,
): DigestNextTrigger["metric"] | null {
  return outcome.metric ?? metrics.get(outcome.triggerId) ?? null;
}

function emptyTriggerRecordCounts(): Record<DigestTriggerRecordStatus, number> {
  return { hit: 0, missed: 0, expired: 0, pending: 0, unavailable: 0 };
}

type TriggerRecordEntry = Pick<DigestArchiveEntry, "nextTriggers" | "forwardLookOutcomes"> &
  Partial<Pick<DigestArchiveEntry, "digestType" | "generatedAt">>;

/**
 * Aggregate the forward-look outcomes carried by the public digest archive.
 * Deduplicates multi-day trigger chains by `triggerId` (one terminal outcome
 * per chain; `"pending"` counts only from the latest daily edition). The
 * headline includes expired outcomes in its denominator while keeping pending
 * and unavailable separate. Trigger classes read the persisted `outcome.metric`
 * (falling back to the archived trigger metric), leaving absent metrics in an
 * explicit "Unclassified" bucket rather than guessing from prose.
 */
export function buildDigestTriggerRecord(
  entries: readonly TriggerRecordEntry[],
): DigestTriggerRecord {
  const metrics = triggerMetricLookup(entries);
  const dailyEntries = entries.filter((entry) => entry.digestType !== "weekly");
  const ordered = dailyEntries.every((entry) => typeof entry.generatedAt === "number")
    ? [...dailyEntries].sort((a, b) => (b.generatedAt ?? 0) - (a.generatedAt ?? 0))
    : dailyEntries;

  const totals = emptyTriggerRecordCounts();
  const bucketCounts = new Map<DigestTriggerRecordClassKey, Record<DigestTriggerRecordStatus, number>>();
  const seenSameSource = new Set<string>();
  // Trigger IDs currently inside a chain whose terminal/latest outcome was
  // already accounted for on a newer edition.
  let activeChainIds = new Set<string>();

  for (let index = 0; index < ordered.length; index += 1) {
    const entry = ordered[index]!;
    const seenInEdition = new Set<string>();
    const nextArmedIds = new Set((entry.nextTriggers ?? []).map((trigger) => trigger.id));
    const nextActiveChainIds = new Set<string>();

    for (const outcome of entry.forwardLookOutcomes ?? []) {
      if (seenInEdition.has(outcome.triggerId)) continue;
      seenInEdition.add(outcome.triggerId);

      const sourceKey = outcome.sourceDate ? `${outcome.triggerId}::${outcome.sourceDate}` : null;
      if (sourceKey && seenSameSource.has(sourceKey)) continue;

      if (outcome.status === "pending") {
        // Pending outcomes count only from the latest daily edition so
        // multi-day pending chains are never counted on every intermediate day.
        if (index !== 0) {
          if (activeChainIds.has(outcome.triggerId)) nextActiveChainIds.add(outcome.triggerId);
          continue;
        }
        nextActiveChainIds.add(outcome.triggerId);
      } else {
        // An intermediate unavailable reading inside an already-accounted chain
        // does not create a second outcome for the same trigger chain.
        if (outcome.status === "unavailable" && activeChainIds.has(outcome.triggerId)) {
          nextActiveChainIds.add(outcome.triggerId);
          continue;
        }
        if (sourceKey) seenSameSource.add(sourceKey);
        nextActiveChainIds.add(outcome.triggerId);
      }

      totals[outcome.status] += 1;
      const key = resolveDigestTriggerMetric(outcome, metrics) ?? "unknown";
      const counts = bucketCounts.get(key) ?? emptyTriggerRecordCounts();
      counts[outcome.status] += 1;
      bucketCounts.set(key, counts);
    }

    // Carry chain membership backward only for triggers that were armed on the
    // prior edition (or had outcomes in this edition), so an independent older
    // trigger reusing the same triggerId weeks earlier is counted separately.
    for (const triggerId of activeChainIds) {
      if (nextArmedIds.has(triggerId) && !seenInEdition.has(triggerId)) {
        nextActiveChainIds.add(triggerId);
      }
    }
    activeChainIds = nextActiveChainIds;
  }

  const toBucket = (key: DigestTriggerRecordClassKey): DigestTriggerRecordBucket | null => {
    const counts = bucketCounts.get(key);
    if (!counts) return null;
    const total = counts.hit + counts.missed + counts.expired + counts.pending + counts.unavailable;
    const resolved = counts.hit + counts.missed + counts.expired;
    return {
      key,
      label: key === "unknown" ? "Unclassified" : DIGEST_TRIGGER_METRIC_LABELS[key],
      ...counts,
      total,
      resolved,
      hitRate: resolved > 0 ? counts.hit / resolved : null,
    };
  };

  const buckets = [
    ...DIGEST_TRIGGER_METRIC_ORDER.map(toBucket).filter(
      (bucket): bucket is DigestTriggerRecordBucket => bucket !== null,
    ),
    toBucket("unknown"),
  ].filter((bucket): bucket is DigestTriggerRecordBucket => bucket !== null);
  const resolved = totals.hit + totals.missed + totals.expired;
  const unclassified = bucketCounts.get("unknown") ?? emptyTriggerRecordCounts();

  return {
    total: totals.hit + totals.missed + totals.expired + totals.pending + totals.unavailable,
    ...totals,
    resolved,
    hitRate: resolved > 0 ? totals.hit / resolved : null,
    buckets,
    unclassifiedCount: unclassified.hit + unclassified.missed + unclassified.expired + unclassified.pending + unclassified.unavailable,
  };
}

export function formatDigestTriggerRate(rate: number | null): string {
  return rate == null || !Number.isFinite(rate) ? "—" : formatPercentFromRatio(rate, 1);
}
