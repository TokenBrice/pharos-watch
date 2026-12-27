import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import { getDepegEditorial } from "./depeg-event-editorials";
import {
  getPeakDeviationMagnitudeBps,
  hasUnverifiedDepegPeak,
  isLowConfidenceDepegEvent,
  isSearchEligibleDepegEvent,
  SEARCH_IMPRESSION_DEPEG_EVENT_SLUGS,
  type DepegEventPageCandidate,
} from "./depeg-event-config";

interface DepegEventNoindexCandidate extends DepegEventPageCandidate {
  slug: string;
  stablecoinId: string;
  startedAt: number;
  endedAt: number | null;
  pendingReason?: string | null;
  provenance?: { auditVerdict?: string | null } | null;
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
