import { BRZ_UNVERIFIED_PEAK_EVENT_IDS } from "@shared/data/depegs/brz-unverified-peak-event-ids";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import { getDepegEditorial } from "../app/depeg/[event]/editorials";

/**
 * Page-generation policy for `/depeg/[event]/`.
 *
 * Lives in a standalone module (no JSON imports) so it can be imported by
 * `sitemap.ts` and other build-time consumers without dragging the full
 * depeg-events fixture into their dependency graph.
 */

/**
 * Severity threshold (basis points) below which a confirmed event does NOT
 * qualify for its own static page. Events whose absolute peak deviation is
 * under 5.0% remain tracked in D1, surface in feeds and dashboards, and stay
 * citable through `/api/depeg-events`, but they don't earn a dedicated route.
 * Keeps the static archive focused on materially noteworthy events.
 */
export const MIN_DEPEG_PAGE_DEVIATION_BPS = 500;

/**
 * Grow-only archive epoch (2026-01-01T00:00:00Z). Every confirmed event that
 * starts at or after this instant and clears MIN_DEPEG_PAGE_DEVIATION_BPS
 * keeps a permanent static page, permanently listed in the archive and the
 * sitemap. This replaces the former 12-newest recency window
 * (INDEXABLE_DEPEG_EVENT_LIMIT), which deleted already-ranked pages as newer
 * events arrived — Search Console showed churned-out event URLs returning
 * 404 after earning impressions and clicks.
 *
 * File-count budget: the static export writes ~9 files per event route.
 * 2026 H1 produced ~260 qualifying events (~1.5/day), so the archive adds
 * roughly 5k files/year against the Cloudflare Pages 20k direct-upload cap
 * (~13k used today) — revisit the epoch or split deploys before that cap
 * gets close, but do not reintroduce deletion of published event URLs.
 */
export const DEPEG_ARCHIVE_EPOCH_SECONDS = 1_767_225_600;

/** Reader-facing ISO date of the archive epoch (2026-01-01). */
export const DEPEG_ARCHIVE_EPOCH_DATE = new Date(DEPEG_ARCHIVE_EPOCH_SECONDS * 1000).toISOString().slice(0, 10);

/**
 * Durable indexability ledger for events that predate the archive epoch.
 * Pinned events are unioned into both the static page set and the indexable
 * set. Post-epoch events no longer need pinning — permanence is structural.
 */
const PINNED_DEPEG_EVENT_SLUGS = ["usdc-2023-03-11"] as const;

interface DepegEventIndexCandidate {
  slug: string;
  startedAt: number;
}

interface DepegEventPageCandidate {
  id?: number;
  stablecoinId?: string;
  peakDeviationBps: number;
}

interface DepegEventStaticPageCandidate extends DepegEventIndexCandidate, DepegEventPageCandidate {}

export function hasUnverifiedDepegPeak(event: { id?: number; stablecoinId?: string; peakReview?: "unverified" }): boolean {
  return event.peakReview === "unverified" || (event.stablecoinId === "brz-transfero" && BRZ_UNVERIFIED_PEAK_EVENT_IDS.some(id => id === event.id));
}

export function getPeakDeviationMagnitudeBps(event: DepegEventPageCandidate): number {
  return Math.abs(event.peakDeviationBps);
}

export function hasDedicatedDepegEventPage(event: DepegEventPageCandidate): boolean {
  return hasUnverifiedDepegPeak(event) || getPeakDeviationMagnitudeBps(event) >= MIN_DEPEG_PAGE_DEVIATION_BPS;
}

function sortNewestDeterministic<T extends DepegEventIndexCandidate>(events: readonly T[]): T[] {
  return [...events].sort((a, b) => {
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return a.slug.localeCompare(b.slug);
  });
}

export function selectIndexableDepegEvents<T extends DepegEventIndexCandidate>(
  events: readonly T[],
): readonly T[] {
  const bySlug = new Map(events.map((event) => [event.slug, event] as const));
  const selected = new Map<string, T>();

  for (const event of events) {
    if (event.startedAt >= DEPEG_ARCHIVE_EPOCH_SECONDS) selected.set(event.slug, event);
  }
  for (const slug of PINNED_DEPEG_EVENT_SLUGS) {
    const event = bySlug.get(slug);
    if (event) selected.set(slug, event);
  }

  return sortNewestDeterministic([...selected.values()]);
}

/**
 * Every static event page is permanent and linked from `/depeg/archive/`.
 * Search indexing is a narrower set: see `buildNoindexDepegEventSlugs`.
 */
export function selectStaticDepegEventPages<T extends DepegEventStaticPageCandidate>(
  events: readonly T[],
): readonly T[] {
  const selected = new Set(selectIndexableDepegEvents(events.filter(hasDedicatedDepegEventPage)));
  for (const event of events) {
    if (hasUnverifiedDepegPeak(event)) selected.add(event);
  }
  return sortNewestDeterministic([...selected]);
}

/**
 * Event pages with material Google Search demand: at least one click or at
 * least 10 impressions in the 16 months to 2026-10-25 (Search Console Pages
 * report filtered to /depeg/, 2026-10-25 SEO plan). They stay `index,follow`
 * whatever the thin-page rules below say.
 */
const SEARCH_IMPRESSION_DEPEG_EVENT_SLUGS: ReadonlySet<string> = new Set([
  "aid-2026-03-02",
  "alusd-2026-05-01-down-89786",
  "apxusd-2026-06-02",
  "dusd-2026-03-17-down-87692",
  "eurm-2026-07-05",
  "eurr-2026-05-24",
  "eurs-2026-06-01",
  "eurs-2026-06-02",
  "eurs-2026-06-19",
  "eurs-2026-07-12",
  "feusd-2026-08-10",
  "gyen-2026-06-21",
  "honey-2026-01-25",
  "idrt-2026-07-04",
  "jpyc-2026-05-12",
  "kag-2026-06-14",
  "kag-2026-06-29",
  "mai-2026-05-13",
  "mai-2026-06-13",
  "mai-2026-06-24",
  "mai-2026-07-27",
  "mim-2026-01-20",
  "mim-2026-06-08",
  "msusd-2026-06-21",
  "msusd-2026-07-23",
  "musd-2026-04-13-up-89598",
  "nect-2026-02-21-down-49474",
  "pgold-2026-01-29",
  "pmusd-2026-05-02",
  "reur-2026-06-22",
  "reusd-2026-06-24",
  "rusd-2026-06-22",
  "rusd-2026-06-26",
  "satusd-2026-02-12",
  "satusd-2026-02-25-down-31917",
  "satusd-2026-03-04",
  "usda-2026-01-17",
  "usda-2026-01-26",
  "usda-2026-01-27",
  "usda-2026-07-06",
  "usdc-2023-03-11",
  "usdm-2026-01-25-down-58610",
  "usdp-2026-05-06",
  "usdr-2026-06-21",
  "usdx-2026-07-16",
  "usdxl-2026-05-20-up-90019",
  "usdxl-2026-05-29",
  "usnd-2026-02-17",
  "usnd-2026-03-10-up",
  "usx-2026-06-21",
  "vchf-2026-09-18",
  "xaum-2026-05-19",
  "xaum-2026-06-15",
  "xaum-2026-07-13",
  "xaum-2026-08-05",
  "xaum-2026-08-14",
  "yusd-2026-02-01",
]);

/**
 * Signed-magnitude floor for the indexable set (owner decision A8, 2026-12-02
 * SEO plan). Dedicated pages already need MIN_DEPEG_PAGE_DEVIATION_BPS unless
 * their peak is unverified (and those are noindexed), so this floor removes no
 * current page; it keeps small events out of search if the page floor drops.
 */
const MIN_INDEXABLE_DEPEG_DEVIATION_BPS = 200;

/**
 * The search-eligible event set: an absolute peak of at least 200 bps in
 * either direction, a linked case study, or recorded search demand. The
 * thin-page rules in `buildNoindexDepegEventSlugs` narrow it further.
 */
export function isSearchEligibleDepegEvent(
  event: DepegEventPageCandidate & { slug: string },
  caseStudyEventSlugs: ReadonlySet<string> = new Set(),
): boolean {
  return getPeakDeviationMagnitudeBps(event) >= MIN_INDEXABLE_DEPEG_DEVIATION_BPS
    || caseStudyEventSlugs.has(event.slug)
    || SEARCH_IMPRESSION_DEPEG_EVENT_SLUGS.has(event.slug);
}

interface DepegEventNoindexCandidate extends DepegEventPageCandidate {
  slug: string;
  stablecoinId: string;
  startedAt: number;
  endedAt: number | null;
  pendingReason?: string | null;
  provenance?: { auditVerdict?: string | null } | null;
}

export function isLowConfidenceDepegEvent(event: Pick<DepegEventNoindexCandidate, "pendingReason">): boolean {
  return (event.pendingReason ?? "").split("+").includes("low-confidence");
}

/**
 * Consecutive or overlapping same-coin depeg events whose start falls within
 * 7 days of the running episode horizon collapse to a single indexable lead
 * event (Operator A3). Secondary serial pages stay live (`noindex, follow`).
 */
const DEPEG_EPISODE_WINDOW_SECONDS = 7 * 86_400;

function hasEditorialOrCaseStudy(
  slug: string,
  caseStudyEventSlugs: ReadonlySet<string>,
): boolean {
  return Boolean(getDepegEditorial(slug)) || caseStudyEventSlugs.has(slug);
}

/**
 * Permanent event pages served `noindex, follow` and left out of the sitemap
 * and public route inventory. They stay live and listed in the archive, so
 * the published-URL continuity gate is satisfied without redirects.
 *
 * Pages are not merged: the producer owns the event vocabulary. Two thin-page
 * rules apply:
 * - the event's opening was held for verification on a low-confidence price
 *   input and the event is still open; a closed low-confidence event is indexed;
 * - it is a secondary serial event inside a same-coin 7-day episode window.
 *   Each episode leads with its deepest search-eligible verified peak
 *   (preferring undisputed editorial- or case-study-backed events, then undisputed
 *   trusted verified events, then undisputed closed low-confidence events,
 *   falling back to disputed events only when no undisputed eligible event
 *   exists).
 * Pages with recent search impressions or authored editorials/case studies are
 * not noindexed by those thin-page rules. An unverified peak, or an event
 * outside `isSearchEligibleDepegEvent`, is always noindexed.
 */
export function buildNoindexDepegEventSlugs(
  events: readonly DepegEventNoindexCandidate[],
  caseStudyEventSlugs: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const byCoin = new Map<string, DepegEventNoindexCandidate[]>();
  for (const event of events) {
    const list = byCoin.get(event.stablecoinId);
    if (list) list.push(event);
    else byCoin.set(event.stablecoinId, [event]);
  }

  const noindex = new Set<string>();
  for (const coinEvents of byCoin.values()) {
    const chronological = [...coinEvents].sort(
      (a, b) => a.startedAt - b.startedAt || a.slug.localeCompare(b.slug),
    );
    const episodes: DepegEventNoindexCandidate[][] = [];
    let episodeHorizonSec = Number.NEGATIVE_INFINITY;
    for (const event of chronological) {
      const end = event.endedAt ?? Number.POSITIVE_INFINITY;
      if (episodes.length === 0 || event.startedAt > episodeHorizonSec + DEPEG_EPISODE_WINDOW_SECONDS) {
        episodes.push([event]);
        episodeHorizonSec = end;
      } else {
        episodes[episodes.length - 1]!.push(event);
        episodeHorizonSec = Math.max(episodeHorizonSec, end);
      }
    }

    for (const episode of episodes) {
      const isBacked = (event: DepegEventNoindexCandidate) =>
        hasEditorialOrCaseStudy(event.slug, caseStudyEventSlugs);
      const isDisputed = (event: DepegEventNoindexCandidate) =>
        isDisputedAuditVerdict(event.provenance?.auditVerdict);
      const eligible = episode.filter(
        (event) => !hasUnverifiedDepegPeak(event) && isSearchEligibleDepegEvent(event, caseStudyEventSlugs),
      );
      const ranked = [...eligible].sort((a, b) =>
        Number(isBacked(b)) - Number(isBacked(a))
        || Number(!isDisputed(b)) - Number(!isDisputed(a))
        || getPeakDeviationMagnitudeBps(b) - getPeakDeviationMagnitudeBps(a)
        || a.startedAt - b.startedAt
        || a.slug.localeCompare(b.slug));
      const lead = ranked.find((event) => isBacked(event) && !isDisputed(event))
        ?? ranked.find((event) => !isDisputed(event) && !isLowConfidenceDepegEvent(event))
        ?? ranked.find((event) => !isDisputed(event) && event.endedAt != null)
        ?? ranked.find(isBacked)
        ?? ranked.find((event) => !isLowConfidenceDepegEvent(event))
        ?? ranked.find((event) => event.endedAt != null)
        ?? ranked[0];
      for (const event of episode) {
        if (hasUnverifiedDepegPeak(event) || !isSearchEligibleDepegEvent(event, caseStudyEventSlugs)) {
          noindex.add(event.slug);
          continue;
        }
        if (SEARCH_IMPRESSION_DEPEG_EVENT_SLUGS.has(event.slug) || isBacked(event)) continue;
        const thinLowConfidence = isLowConfidenceDepegEvent(event) && event.endedAt == null;
        if (thinLowConfidence || event !== lead) noindex.add(event.slug);
      }
    }
  }
  return noindex;
}
