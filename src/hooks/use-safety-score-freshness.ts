"use client";

import { useMemo, useSyncExternalStore } from "react";
import { matchQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import type { ReportCardGrade } from "@shared/types/report-card-grade";
import type { ReportCardsV9DetailResponse, ReportCardsV9TableResponse } from "@shared/types/report-cards-v9-projections";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { assessSafetyScoreAcceptedEvidence } from "@shared/lib/safety-score-publication";
import type { ReportCardsV9CurrentResponse, SafetyGradesResponse } from "@shared/types/report-cards-v9";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";

type Publication = Pick<ReportCardsV9CurrentResponse, "updatedAt" | "publicationHealth">
  | Pick<SafetyGradesResponse, "updatedAt" | "publicationStatus">;

const subscribeToNothing = () => () => {};
const maxAgeSec = API_FRESHNESS_MAX_AGE_SEC.reportCards;

/** Sample on cache activation, then render when the inclusive seconds budget expires. */
export function useSafetyScoreClock(updatedAt: number | undefined): number {
  const sample = useMemo(() => {
    let sampledAt: number | undefined;
    return () => updatedAt == null ? undefined : (sampledAt ??= Date.now());
  }, [updatedAt]);
  const activated = useSyncExternalStore(subscribeToNothing, sample, () => undefined);
  const boundary = useFreshnessBoundary([], updatedAt != null, updatedAt == null ? [] : [
    updatedAt * 1000, (updatedAt + maxAgeSec + 1) * 1000,
  ]);
  return Math.floor(Math.max(activated ?? 0, boundary ?? 0) / 1000);
}

export function useSafetyScoreFreshness(publication: Publication | undefined) {
  const nowSec = useSafetyScoreClock(publication?.updatedAt);
  if (!publication || !nowSec) return null;
  const health = "publicationStatus" in publication ? { status: publication.publicationStatus } : publication.publicationHealth;
  return assessSafetyScoreAcceptedEvidence({
    acceptedGenerationId: "publicationHealth" in publication ? publication.publicationHealth.acceptedPublicationGenerationId : null,
    acceptedAtSec: publication.updatedAt,
    health,
    nowSec,
    maxAgeSec,
  });
}

type CachedReport = ReportCardsV9CurrentResponse | ReportCardsV9TableResponse | ReportCardsV9DetailResponse;
type Projection = CachedReport | SafetyGradesResponse;

function selectPublication(candidates: Projection[], latest: number) {
  const newest = candidates.filter((value) => value.updatedAt === latest);
  const publication = newest[0];
  if (!publication) return undefined;

  // A hold can share the accepted clock of an earlier current response.
  const held = newest.some((value) =>
    ("publicationStatus" in value ? value.publicationStatus : value.publicationHealth.status) === "held",
  );
  const generations = new Set(newest.flatMap((value) =>
    "safetyScoreIdentity" in value ? [value.safetyScoreIdentity.publicationGenerationId] : [],
  ));
  if (generations.size > 1) return undefined;

  // Multiple detail projections can cover different coins in the same generation.
  // The free feed omits the generation ID, so also reject contradictory rows.
  const grades = new Map<string, ReportCardGrade | null>();
  for (const value of newest) {
    for (const { id, grade } of "grades" in value ? value.grades : value.cards) {
      if (grades.has(id) && grades.get(id) !== grade) return undefined;
      grades.set(id, grade);
    }
  }
  return { publication, held, grades, feed: newest.find((value) => "grades" in value) };
}

function createPublicationStore(client: QueryClient) {
  const { reportCardsV9, safetyGrades } = FRONTEND_API_QUERY_DESCRIPTORS;
  const reports = { queryKey: reportCardsV9.queryKey };
  const feed = { queryKey: safetyGrades.queryKey, exact: true };
  let previous: Projection[] = [];
  let latest = -Infinity;
  let blockedThrough = -Infinity;
  let snapshot: ReturnType<typeof selectPublication>;
  return {
    subscribe: (notify: () => void) => client.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "updated" && type !== "added" && type !== "removed") return;
      if (!matchQuery(reports, query) && !matchQuery(feed, query)) return;
      // Cache eviction cannot clear a hold or resolve conflicting identities.
      if (type === "removed" && (!snapshot || snapshot.held)) blockedThrough = latest;
      notify();
    }),
    read: () => {
      const candidates: Projection[] = client.getQueriesData<{ data: CachedReport }>(reports)
        .flatMap(([, entry]) => entry?.data ? [entry.data] : []);
      const free = client.getQueryData<SafetyGradesResponse>(feed.queryKey);
      if (free) candidates.push(free);
      // React needs a stable snapshot across reads of unchanged query data.
      if (candidates.length !== previous.length || candidates.some((value, i) => value !== previous[i])) {
        previous = candidates;
        // An active reader must never fall back when a newer sibling expires.
        latest = Math.max(latest, ...candidates.map((value) => value.updatedAt));
        snapshot = latest > blockedThrough ? selectPublication(candidates, latest) : undefined;
      }
      return snapshot;
    },
  };
}

/** Read the full V9 query family (including each detail key) and the plain
 * free feed without starting queries. Re-read on activation and cache changes. */
export function useCachedSafetyPublication(enabled: boolean) {
  const client = useQueryClient();
  const store = useMemo(() => enabled ? createPublicationStore(client) : null, [client, enabled]);
  return useSyncExternalStore(store?.subscribe ?? subscribeToNothing, store?.read ?? (() => undefined), () => undefined);
}
