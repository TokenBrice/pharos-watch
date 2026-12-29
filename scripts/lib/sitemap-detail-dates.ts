import { join } from "node:path";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { isRecord } from "@shared/lib/type-guards";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { isSitemapDateExcludedPath } from "./sitemap-source-paths.mts";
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

/** Commit separator used when scanning per-file stablecoin diffs for non-internal content edits. */
export const STABLECOIN_DIFF_COMMIT_MARKER = "--PHAROS-DIFF-COMMIT--";

const INTERNAL_COMPLIANCE_ONLY_KEY = /^"reviewedAt"\s*:/;
const INTERNAL_COIN_ONLY_KEY =
  /^"(?:fallbackRpcUrl|rpcUrl|rpcUrls|rpcFallbackUrl|fallbackUrl|timeoutMs|maxRetries|retryDelayMs|batchSize|pollIntervalMs|cacheTtlSec)"\s*:/;

/**
 * Returns true when a single diff hunk's added/removed lines touch only
 * internal-only metadata (compliance `reviewedAt` stamps or Worker RPC
 * ingestion knobs like `fallbackRpcUrl`) or trailing-comma-only formatting on
 * the same positional line. Evaluated per hunk so moving/swapping non-internal
 * values across lines or hunks can never cancel out.
 */
export function isInternalOnlyStablecoinDiff(
  filePath: string,
  addedLines: readonly string[],
  removedLines: readonly string[],
): boolean {
  const internalPattern = filePath.startsWith("shared/data/stablecoins/domains/compliance/")
    ? INTERNAL_COMPLIANCE_ONLY_KEY
    : filePath.startsWith("shared/data/stablecoins/coins/")
      ? INTERNAL_COIN_ONLY_KEY
      : null;
  if (!internalPattern) return false;
  const normalize = (line: string) => line.trim().replace(/,\s*$/, "");
  const nonInternalAdded = addedLines.map(normalize).filter((line) => line.length > 0 && !internalPattern.test(line));
  const nonInternalRemoved = removedLines.map(normalize).filter((line) => line.length > 0 && !internalPattern.test(line));
  if (nonInternalAdded.length !== nonInternalRemoved.length) return false;
  return nonInternalAdded.every((line, index) => line === nonInternalRemoved[index]);
}

export interface StablecoinDiffDateIndex {
  /** Newest commit date per Git path that changed non-internal content. */
  contentDates: Map<string, string>;
  /** Git paths seen in the diff scan exclusively with internal-only diffs. */
  skippedOnlyPaths: Set<string>;
}

/**
 * Parse `git log -U0 --no-renames --format=--PHAROS-DIFF-COMMIT--%aI` output
 * (newest first) into the newest substantive content-change date per coin or
 * compliance file, ignoring internal-only commits.
 */
export function parseStablecoinContentDatesFromDiff(diffOutput: string): StablecoinDiffDateIndex {
  const contentDates = new Map<string, string>();
  const skippedOnlyPaths = new Set<string>();
  let currentDate: string | null = null;
  let currentFile: string | null = null;
  let fileHasSubstantiveHunk = false;
  let fileSawHunk = false;
  let added: string[] = [];
  let removed: string[] = [];

  const flushHunk = () => {
    if (!currentFile || (added.length === 0 && removed.length === 0)) return;
    fileSawHunk = true;
    if (!isInternalOnlyStablecoinDiff(currentFile, added, removed)) {
      fileHasSubstantiveHunk = true;
    }
    added = [];
    removed = [];
  };

  const flushFile = () => {
    flushHunk();
    if (!currentDate || !currentFile) return;
    if (!contentDates.has(currentFile)) {
      if (fileSawHunk && !fileHasSubstantiveHunk) {
        skippedOnlyPaths.add(currentFile);
      } else {
        contentDates.set(currentFile, currentDate);
        skippedOnlyPaths.delete(currentFile);
      }
    }
    currentFile = null;
    fileHasSubstantiveHunk = false;
    fileSawHunk = false;
    added = [];
    removed = [];
  };

  for (const line of diffOutput.split(/\r?\n/)) {
    if (line.startsWith(STABLECOIN_DIFF_COMMIT_MARKER)) {
      flushFile();
      currentDate = line.slice(STABLECOIN_DIFF_COMMIT_MARKER.length);
    } else if (line.startsWith("diff --git ")) {
      flushFile();
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      currentFile = match ? match[2]!.replaceAll("\\", "/") : null;
    } else if (currentFile && line.startsWith("@@ ")) {
      flushHunk();
    } else if (currentFile) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) added.push(line.slice(1));
      else if (line.startsWith("-") && !line.startsWith("--- ")) removed.push(line.slice(1));
    }
  }
  flushFile();

  return { contentDates, skippedOnlyPaths };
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
    const sources = [
      entry.file,
      ...(entry.sidecarFiles ?? []).filter((file) => !isSitemapDateExcludedPath(file)),
    ];
    dates[buildStablecoinUrl(entry.id)] = latestIso(
      ...sources.map((file) => modifiedAt(join(rootDir, file))),
      contentRevisedAt,
      ...(Object.hasOwn(scenarioDates, entry.id) ? [scenarioDates[entry.id]!] : []),
    );
  }
  return dates;
}
