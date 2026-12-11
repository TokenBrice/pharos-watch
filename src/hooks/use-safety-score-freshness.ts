"use client";

import { useMemo, useSyncExternalStore } from "react";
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
