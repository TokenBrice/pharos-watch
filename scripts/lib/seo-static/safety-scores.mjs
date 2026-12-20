import fs from "node:fs";
import path from "node:path";
import { extractVisibleText } from "../seo-html-parse.mjs";
import { COIN_DATA_DIR, readActiveStablecoinIds, readJsonFile } from "./inputs.mjs";
import {
  collectElementTags,
  elementOuterHtml,
  extractMarkupText,
  formatIdList,
  openingElementTags,
  stripNonElementMarkup,
} from "./markup.mjs";
import {
  SAFETY_SCORES_PREVIEW_MAX_ROWS,
  SAFETY_SCORES_PREVIEW_PROJECTION_VERSIONS,
  admitSafetyScoresPreviewRows,
} from "./runtime.mjs";

// B1: the dated Safety Scores preview must be real exported markup. Facts are
// projected from the same committed dataset the page reads, so the check never
// keeps a second hand-authored inventory and never infers publication counts
// from the rendered 20-row slice.
export const SAFETY_SCORES_ROUTE = "/safety-scores/";
const SAFETY_RESULTS_REGION_LABEL = "Safety score cards";
const SAFETY_RESULTS_REGION_ID = "data";

const SAFETY_PROFILE_HREF_PATTERN = /^\/stablecoin\/[^/]+\/$/;
const PUBLIC_DATASETS_DIR = path.resolve("public/datasets");
const PUBLIC_DATASET_CURRENT_MODULE_PATH = path.resolve("src/lib/datasets/public-dataset-current.ts");

/** The generated current-dataset module names which dated export the page reads. */
function readCurrentPublicDatasetDate(currentModulePath) {
  let source;
  try {
    source = fs.readFileSync(currentModulePath, "utf8");
  } catch {
    return null;
  }
  return /PUBLIC_DATASET_CURRENT_DATE\s*=\s*"(\d{4}-\d{2}-\d{2})"/.exec(source)?.[1] ?? null;
}

/**
 * Projects the expected preview the same way the page does: rated rows that are
 * current active registry members with recorded, threshold-consistent grades,
 * sorted by score then code-unit id and cut at the row bound. Reuses the
 * page admission in `src/lib/safety-grade-snapshot.ts`; any
 * divergence surfaces as missing/unexpected profile links in the artifact.
 *
 * @returns {{ status: "ok", preview: { snapshotDate: string, publishedAtSec: number, publishedAtIso: string, publishedDate: string, eligibleRatedCount: number, rows: { id: string, href: string, grade: string, score: number }[] } } | { status: "unavailable", reason: string }}
 */
export function buildSafetyScoresPreviewExpectation({
  currentModulePath = PUBLIC_DATASET_CURRENT_MODULE_PATH,
  datasetsDir = PUBLIC_DATASETS_DIR,
  coinDataDir = COIN_DATA_DIR,
} = {}) {
  const unavailable = (reason) => ({ status: "unavailable", reason });
  const datasetDate = readCurrentPublicDatasetDate(currentModulePath);
  if (!datasetDate) return unavailable("current-dataset-date-unreadable");
  const dataset = readJsonFile(path.join(datasetsDir, "scores-latest", `${datasetDate}.json`));
  if (!dataset) return unavailable(`scores-latest-dataset-missing:${datasetDate}`);
  const display = dataset._meta?.displayProjection;
  // v1 predates the open-question counts; v2 adds them and keeps the Safety
  // block this expectation reads. An unknown version is named instead of folded
  // into "missing" so the warning states that the artifact and the check are
  // out of step while the page serves its neutral skeleton.
  if (!SAFETY_SCORES_PREVIEW_PROJECTION_VERSIONS.includes(display?.version)) {
    return unavailable(
      display?.version === undefined
        ? "display-projection-missing"
        : `display-projection-version-unsupported:${display.version}`,
    );
  }
  if (display.snapshotDate !== datasetDate) return unavailable("display-projection-date-mismatch");
  const safety = display.safety;
  if (!safety) return unavailable(display.safetyUnavailableReason ?? "safety-projection-missing");
  const publishedAtSec = safety.publishedAtSec;
  if (!Number.isInteger(publishedAtSec) || publishedAtSec <= 0) return unavailable("publication-clock-invalid");
  const activeIds = readActiveStablecoinIds(coinDataDir);
  if (!activeIds) return unavailable("active-registry-unavailable");

  const methodologyLabel = dataset._meta?.methodologyLabel;
  const methodologyVersion = String(safety.identity?.methodologyVersion ?? "").replace(/^v/, "");
  if (
    typeof methodologyLabel !== "string"
    || !methodologyVersion
    || !methodologyLabel.includes(`safety-score v${methodologyVersion}`)
  ) {
    return unavailable("methodology-identity-mismatch");
  }

  const admission = admitSafetyScoresPreviewRows(
    Array.isArray(dataset.rows) ? dataset.rows : [],
    [...activeIds].map((id) => ({ id, name: id, symbol: id })),
    safety.completeness,
  );
  if (admission.unavailableReason) return unavailable(admission.unavailableReason);
  const rows = admission.rows;

  return {
    status: "ok",
    preview: {
      snapshotDate: datasetDate,
      publishedAtSec,
      publishedAtIso: new Date(publishedAtSec * 1000).toISOString(),
      // The caption names the publication clock, which can be a later UTC day
      // than the dataset's calendar date.
      publishedDate: new Date(publishedAtSec * 1000).toISOString().slice(0, 10),
      eligibleRatedCount: rows.length,
      rows: rows.slice(0, SAFETY_SCORES_PREVIEW_MAX_ROWS).map(({ id, href, grade, score }) => ({ id, href, grade, score })),
    },
  };
}

/**
 * B1 semantic sentinels for `/safety-scores/`: exactly one results region in the
 * whole exported document (hidden streamed segments included), visible without
 * JavaScript, a `<time>`
 * grade date, the projected canonical profile links with their exact grades and
 * scores, and a caption denominator taken from the full admitted set rather
 * than from the rendered slice.
 */
export function validateSafetyScoresPreview(pageRecords, errors, warnings, expectation) {
  const record = pageRecords.find((entry) =>
    entry.route === SAFETY_SCORES_ROUTE && entry.filePath && fs.existsSync(entry.filePath));
  if (!record) return;
  const route = record.route;
  const document = fs.readFileSync(record.filePath, "utf8");
  const head = collectElementTags(document.slice(0, document.indexOf("</head>")));
  const scripts = head.filter((tag) => tag.name === "script" && tag.attrs.get("src")?.startsWith("/_next/static/"));
  const mapPreloads = head.filter((tag) =>
    tag.name === "link"
    && tag.attrs.get("rel") === "preload"
    && tag.attrs.get("as") === "image"
    && (tag.attrs.get("href") === "/safety-scores/map.webp" || tag.attrs.get("href") === "/safety-scores/map.webp?w=400"),
  );
  const mobilePreload = mapPreloads.find((tag) =>
    tag.attrs.get("href") === "/safety-scores/map.webp?w=400"
    && tag.attrs.get("media") === "(max-width: 639px)"
    && tag.attrs.get("fetchpriority") === "high",
  );
  const desktopPreload = mapPreloads.find((tag) =>
    tag.attrs.get("href") === "/safety-scores/map.webp"
    && tag.attrs.get("media") === "(min-width: 640px)"
    && tag.attrs.get("fetchpriority") === "high",
  );
  const unscopedPreload = mapPreloads.find((tag) => !tag.attrs.get("media"));
  if (
    !mobilePreload
    || !desktopPreload
    || unscopedPreload
    || (scripts[0] && (mobilePreload.start > scripts[0].start || desktopPreload.start > scripts[0].start))
  ) {
    errors.push(`${route}: media-scoped high-priority map preloads (mobile ?w=400 and desktop) must precede head script chunks without an un-scoped duplicate`);
  }
  if (scripts.some((tag) => tag.attrs.get("src").includes("/recharts-vendor-"))) {
    errors.push(`${route}: live card charts must not be eager head scripts`);
  }
  const html = stripNonElementMarkup(document);
  const tags = collectElementTags(html);

  // Count every region, hidden or not: a duplicated preview (a streamed copy
  // beside the first-flush one) is two result sets for the same facts.
  const regions = openingElementTags(tags, (tag) => tag.attrs.get("aria-label") === SAFETY_RESULTS_REGION_LABEL);
  if (expectation?.status !== "ok") {
    // Without an admissible dated projection the page keeps the neutral
    // skeleton (B0 fails closed). A held publication or a replayed pre-B0
    // dataset is not a release failure; a preview the build cannot prove is.
    const reason = expectation?.reason ?? "not-provided";
    if (regions.length > 0) {
      errors.push(`${route}: Safety Scores preview rendered without an admissible dated projection (${reason})`);
    } else {
      warnings.push(`${route}: Safety Scores dated preview unavailable (${reason}); the page serves the neutral skeleton`);
    }
    return;
  }
  if (regions.length !== 1) {
    errors.push(
      `${route}: expected exactly one Safety Scores results region (aria-label "${SAFETY_RESULTS_REGION_LABEL}"), found ${regions.length}`,
    );
    return;
  }
  if (regions[0].tag.attrs.get("id") !== SAFETY_RESULTS_REGION_ID) {
    errors.push(`${route}: Safety Scores results region lost its #${SAFETY_RESULTS_REGION_ID} anchor`);
  }
  const dataAnchors = openingElementTags(tags, (tag) => tag.attrs.get("id") === SAFETY_RESULTS_REGION_ID);
  if (dataAnchors.length !== 1) {
    errors.push(`${route}: expected exactly one #${SAFETY_RESULTS_REGION_ID} region, found ${dataAnchors.length}`);
  }
  const preview = expectation.preview;
  const regionHtml = elementOuterHtml(html, tags, regions[0].index);
  const regionTags = collectElementTags(regionHtml);
  const regionText = extractMarkupText(regionHtml);

  const timeTags = openingElementTags(regionTags, (tag) => tag.name === "time");
  if (timeTags.length !== 1) {
    errors.push(`${route}: preview results region must carry exactly one <time> grade date (found ${timeTags.length})`);
  } else {
    const datetime = timeTags[0].tag.attrs.get("datetime") ?? "";
    if (datetime !== preview.publishedAtIso) {
      errors.push(
        `${route}: preview <time> datetime ${JSON.stringify(datetime)} is not the publication clock ${preview.publishedAtIso}`,
      );
    }
    const timeText = extractMarkupText(elementOuterHtml(regionHtml, regionTags, timeTags[0].index));
    if (!timeText.includes(`Grades as of ${preview.publishedDate}`)) {
      errors.push(`${route}: preview <time> does not carry "Grades as of ${preview.publishedDate}"`);
    }
  }

  const captionMatches = regionText.match(/Top (\d+) of (\d+) rated active stablecoins by Safety Score/g) ?? [];
  if (captionMatches.length !== 1) {
    errors.push(`${route}: preview caption is missing or repeated (found ${captionMatches.length})`);
  } else {
    const [shown, eligible] = (captionMatches[0].match(/\d+/g) ?? []).map(Number);
    if (shown !== preview.rows.length || eligible !== preview.eligibleRatedCount) {
      errors.push(
        `${route}: preview caption reports Top ${shown} of ${eligible}, but the projected dataset admits Top ${preview.rows.length} of ${preview.eligibleRatedCount} rated active stablecoins (source counts are never inferred from the slice)`,
      );
    }
    // No-JS readers see only the first flush, never a hidden streamed segment.
    if (!extractVisibleText(document).includes(captionMatches[0])) {
      errors.push(`${route}: preview is not visible without JavaScript (hidden streamed segment)`);
    }
  }

  const anchors = openingElementTags(regionTags, (tag) =>
    tag.name === "a" && SAFETY_PROFILE_HREF_PATTERN.test(tag.attrs.get("href") ?? ""))
    .map(({ tag, index }) => ({ href: tag.attrs.get("href"), html: elementOuterHtml(regionHtml, regionTags, index) }));
  const hrefs = anchors.map((anchor) => anchor.href);
  const duplicated = [...new Set(hrefs.filter((href, index) => hrefs.indexOf(href) !== index))];
  if (duplicated.length > 0) {
    errors.push(`${route}: preview renders duplicate profile cards: ${formatIdList(duplicated)}`);
  }
  const expectedHrefs = preview.rows.map((row) => row.href);
  const missing = expectedHrefs.filter((href) => !hrefs.includes(href));
  if (missing.length > 0) {
    errors.push(`${route}: preview omits projected profile links: ${formatIdList(missing)}`);
  }
  const unexpected = hrefs.filter((href) => !expectedHrefs.includes(href));
  if (unexpected.length > 0) {
    errors.push(`${route}: preview renders profile links outside the projected top rows: ${formatIdList(unexpected)}`);
  }

  for (const row of preview.rows) {
    const anchor = anchors.find((candidate) => candidate.href === row.href);
    if (!anchor) continue;
    const gradeLabels = [...anchor.html.matchAll(/aria-label="Safety grade ([^"]*)"/g)].map((match) => match[1]);
    if (gradeLabels.length !== 1 || gradeLabels[0] !== row.grade) {
      errors.push(
        `${route}: preview card ${row.href} carries ${gradeLabels.length === 0 ? "no" : `"${gradeLabels.join('", "')}"`} grade label, expected the projected "${row.grade}"`,
      );
    }
    // React separates adjacent text nodes with `<!-- -->`, which text
    // extraction turns into a space, so the score may read "87 /100".
    if (!extractMarkupText(anchor.html).replace(/\s*\/\s*/g, "/").includes(`${row.score}/100`)) {
      errors.push(`${route}: preview card ${row.href} does not carry the projected ${row.score}/100 score`);
    }
  }
}
