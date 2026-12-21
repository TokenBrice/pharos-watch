"use client";

import { useState } from "react";
import { useDigestArchive } from "@/hooks/api-hooks";
import { formatLongDate } from "@shared/lib/format";
import type { DigestContentEntry } from "@shared/types/digest";

export function digestDateSlug(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/**
 * Pick the displayed lead once, for both the archive lead and the masthead, so
 * the nameplate's issue number, date, and model credit always describe that
 * same edition. `initialLead` holds the first render until a newer live edition
 * or same-day rerun arrives from the archive query.
 */
export function useDigestLead(initialLead?: DigestContentEntry) {
  const [seed] = useState(initialLead);
  const archiveQuery = useDigestArchive();
  const archiveLead = seed
    ? archiveQuery.data?.digests.find((entry) => entry.digestType !== "weekly") ?? null
    : null;
  const liveLead = archiveLead?.digestText && archiveLead.generatedAt
    ? { ...archiveLead, digest: archiveLead.digestText }
    : null;
  const liveSlug = liveLead ? digestDateSlug(liveLead.generatedAt) : null;
  const seedData = seed ? {
    digest: seed.text,
    digestTitle: seed.title,
    digestExtended: seed.extended,
    generatedAt: seed.generatedAt,
  } : null;

  // Replace atomically on a newer UTC date or a same-day rerun (higher generatedAt).
  const replacesSeed = liveLead !== null && liveSlug !== null && (
    !seed
    || liveSlug > seed.date
    || (liveSlug === seed.date && liveLead.generatedAt > seed.generatedAt)
  );
  const enrichesSameEdition = !replacesSeed && seedData !== null && liveLead !== null
    && liveSlug === seed?.date && liveLead.generatedAt === seed?.generatedAt;

  const lead = replacesSeed
    ? liveLead
    : enrichesSameEdition
      ? {
          ...seedData,
          riskSignal: liveLead.riskSignal,
          riskTape: liveLead.riskTape,
          nextTriggers: liveLead.nextTriggers,
          forwardLookOutcomes: liveLead.forwardLookOutcomes,
        }
      : seedData;

  const leadSlug = lead?.generatedAt ? digestDateSlug(lead.generatedAt) : null;
  const leadDate = lead?.generatedAt ? formatLongDate(new Date(lead.generatedAt * 1000), { utc: true }) : null;
  // The nameplate reads the source edition actually displayed, never a separate read.
  const editionNumber = replacesSeed ? (liveLead.editionNumber ?? null) : (seed?.editionNumber ?? null);
  const editionDate = replacesSeed ? liveSlug : (seed?.date ?? null);
  const servedModel = replacesSeed
    ? (liveLead.llm?.servedModel ?? null)
    : enrichesSameEdition
      ? (liveLead.llm?.servedModel ?? seed?.llm?.servedModel ?? null)
      : (seed?.llm?.servedModel ?? null);

  return { lead, leadSlug, leadDate, editionNumber, editionDate, servedModel, archiveQuery };
}
