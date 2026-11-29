import { join } from "node:path";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { isRecord } from "@shared/lib/type-guards";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { StablecoinSourceEntry } from "./stablecoin-catalog-sources.ts";

// Kept out of `sitemap-source-paths.mts`: that module is loaded by the deploy
// classifier under bare `node`, where the `@shared/*` alias does not resolve.

export function latestIso(...dates: string[]): string {
  return dates.reduce((latest, candidate) => {
    return new Date(candidate).getTime() > new Date(latest).getTime() ? candidate : latest;
  });
}

/**
 * The last material change to the main content every profile renders (the
 * static profile body, quick answers, pre-launch dossier). Bump it only for
 * such a change, mirroring `DEPEG_COLLISION_CONTENT_REVISED_AT_SECONDS`;
 * ordinary edits to shared detail-page sources must not move all ~490
 * profile `lastmod`s at once, or crawlers learn to ignore them. Set for the
 * 2026-10-25 SEO batch (quick answers, related links, launch answers).
 */
export const STABLECOIN_DETAIL_CONTENT_REVISED_AT = "2026-10-25T00:00:00.000Z";

/** One committed revision of `data/failure-scenarios.json`. */
export interface FailureScenarioRevision {
  /** The commit's author date. */
  date: string;
  /** The file as committed, keyed by coin ID. */
  scenarios: Readonly<Record<string, unknown>>;
}

/** What a dossier can publish from a record: approved content, or nothing. */
function publishedScenario(scenarios: Readonly<Record<string, unknown>>, coinId: string): string | null {
  const record = scenarios[coinId];
  return isRecord(record) && isRecord(record.review) && record.review.status === "approved"
    ? stableJsonStringifyV1(record)
    : null;
}

/**
 * The newest commit that changed what each dossier publishes from the shared
 * scenario file: an approval, an approved-content edit, or a withdrawal (back
 * to draft or removed). Draft-only edits publish nothing and move no date, so
 * one coin's scenario work never moves another coin's `lastmod`. Revisions
 * are newest first, as `git log` lists them.
 */
export function collectFailureScenarioPublicationDates(
  revisions: readonly FailureScenarioRevision[],
): Record<string, string> {
  const dates: Record<string, string> = {};
  revisions.forEach((revision, index) => {
    const older = revisions[index + 1]?.scenarios ?? {};
    for (const coinId of new Set([...Object.keys(revision.scenarios), ...Object.keys(older)])) {
      if (!Object.hasOwn(dates, coinId) && publishedScenario(revision.scenarios, coinId) !== publishedScenario(older, coinId)) {
        dates[coinId] = revision.date;
      }
    }
  });
  return dates;
}

/**
 * Per-coin detail-page dates. A coin profile is as fresh as the newest commit
 * to its base coin file or any of its domain sidecars (a reserves, compliance
 * or risk-review edit moves that profile's `lastmod` only), or to what its
 * failure scenario publishes (`scenarioDates`), floored by the explicit
 * shared-content revision date. Pre-launch milestones live in the coin file,
 * so a new milestone already moves its profile; a milestone dated after its
 * commit never becomes a future `lastmod`.
 */
export function collectStablecoinDetailDates(
  entries: ReadonlyArray<Pick<StablecoinSourceEntry, "file" | "id" | "sidecarFiles">>,
  modifiedAt: (absolutePath: string) => string,
  contentRevisedAt: string,
  rootDir: string,
  scenarioDates: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const dates: Record<string, string> = {};
  for (const entry of entries) {
    const sources = [entry.file, ...(entry.sidecarFiles ?? [])];
    dates[buildStablecoinUrl(entry.id)] = latestIso(
      ...sources.map((file) => modifiedAt(join(rootDir, file))),
      contentRevisedAt,
      ...(Object.hasOwn(scenarioDates, entry.id) ? [scenarioDates[entry.id]!] : []),
    );
  }
  return dates;
}
