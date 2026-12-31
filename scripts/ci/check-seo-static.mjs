import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { checkedInInventory } from "../lib/seo-static/inputs.mjs";
import { walkOutFiles } from "../lib/seo-sitemap.mjs";
import { COMPLIANCE_ROUTES, buildCompliancePanelExpectation, validateComplianceRegimePanels } from "../lib/seo-static/compliance.mjs";
import { validateContractDeploymentSurfaces } from "../lib/seo-static/contracts.mjs";
import {
  findMarkdownTwinParityErrors,
  summarizeMetadata,
  validateDocRelatedRouteHeadings,
  validateMetadata,
  validateSocialPreviews,
} from "../lib/seo-static/metadata.mjs";
import { buildSeoPageRecord, validateRichness } from "../lib/seo-static/page-records.mjs";
import { validateFailureScenarioDossiers, validateStablecoinProfileRender } from "../lib/seo-static/profiles.mjs";
import { STATIC_PREVIEW_ROUTES } from "../lib/seo-static/routes.mjs";
import { IS_PAGE_RECORD_WORKER } from "../lib/seo-static/runtime.mjs";
import {
  SAFETY_SCORES_ROUTE,
  buildSafetyScoresPreviewExpectation,
  validateSafetyScoresPreview,
} from "../lib/seo-static/safety-scores.mjs";
import {
  findPublishedArchiveContinuityErrors,
  summarizeSitemapLastmodChurn,
  validateCrawlGraph,
} from "../lib/seo-static/sitemap.mjs";
import {
  checkLegacyOgRules,
  collectRedirectEntries,
  validateLegacyRedirectMap,
  validateRedirectDestinations,
  validateStaticHeaders,
  validateStaticRedirects,
} from "../lib/seo-static/static-host.mjs";
import { STRUCTURED_DATA_ROUTE_MATRIX, validateStructuredData } from "../lib/seo-static/structured-data.mjs";

export {
  buildCompliancePanelExpectation,
  buildSafetyScoresPreviewExpectation,
  buildSeoPageRecord,
  findMarkdownTwinParityErrors,
  findPublishedArchiveContinuityErrors,
  summarizeSitemapLastmodChurn,
  validateFailureScenarioDossiers,
};

const DEFAULT_OUT_DIR = path.resolve("out");

const DEFAULT_SOCIAL_PREVIEW_MAP_PATH = path.resolve("src/generated/social-preview-images.json");
const DEFAULT_LEGACY_REDIRECT_MAP_PATH = path.resolve("shared/data/stablecoins/legacy-llama-redirects.generated.json");
const DEFAULT_LEGACY_OG_REDIRECT_MAP_PATH = path.resolve("scripts/ci/legacy-og-redirects.json");
let safetyScoresPreviewExpectationCache;
let compliancePanelExpectationCache;

export function collectSeoStaticCheckResult({
  outDir = DEFAULT_OUT_DIR,
  enforceGooglePreviewDirectives = true,
  enforceSnippetQuality = true,
  enforceStructuredDataMatrix = true,
  enforceStaticPreviews = true,
  enforceMarkdownTwinParity = true,
  structuredDataRouteMatrix = STRUCTURED_DATA_ROUTE_MATRIX,
  safetyScoresPreviewExpectation,
  compliancePanelExpectation,
  socialPreviewMapPath = DEFAULT_SOCIAL_PREVIEW_MAP_PATH,
  legacyRedirectMapPath = /** @type {string | null} */ (null),
  legacyOgRedirectMapPath = /** @type {string | null} */ (null),
  pageRecords: suppliedPageRecords,
} = {}) {
  const errors = [];
  const warnings = [];

  if (!fs.existsSync(outDir)) {
    return {
      errors: [`Missing build output directory: ${outDir}`],
      warnings,
      pageRecords: [],
      redirectRules: [],
    };
  }

  const pageRecords = suppliedPageRecords ?? [...walkOutFiles(outDir, (name) => name === "index.html")]
    .map((filePath) => buildSeoPageRecord(filePath, outDir, structuredDataRouteMatrix));

  if (enforceStaticPreviews) {
    const records = new Map(pageRecords.map((record) => [record.route, record]));
    for (const route of STATIC_PREVIEW_ROUTES) {
      errors.push(...(records.get(route)?.staticPreviewErrors ?? [`${route}: expected static preview page is missing`]));
    }
  }

  const redirectEntries = collectRedirectEntries(outDir);
  const redirectRules = redirectEntries.filter((entry) => entry.destination);
  validateStaticHeaders(outDir, errors);
  validateStaticRedirects(redirectRules, errors);
  validateRedirectDestinations(redirectRules, outDir, errors, checkLegacyOgRules(legacyOgRedirectMapPath, redirectRules, errors));
  validateLegacyRedirectMap(legacyRedirectMapPath, outDir, errors, warnings);

  const digestDir = path.join(outDir, "digest");
  if (fs.existsSync(digestDir)) {
    for (const name of fs.readdirSync(digestDir)) {
      const edition = path.join(digestDir, name);
      if (fs.existsSync(path.join(edition, "index.md")) && !fs.existsSync(path.join(edition, "index.html"))) {
        errors.push(`/digest/${name}/: Markdown has no standalone HTML edition`);
      }
    }
  }
  if (enforceMarkdownTwinParity) errors.push(...findMarkdownTwinParityErrors(outDir, pageRecords));

  const metadata = validateMetadata(pageRecords, { enforceSnippetQuality, enforceGooglePreviewDirectives }, errors, warnings);
  validateSocialPreviews(pageRecords, outDir, socialPreviewMapPath, errors);
  if (enforceStructuredDataMatrix) validateStructuredData(pageRecords, outDir, structuredDataRouteMatrix, errors);
  validateCrawlGraph(pageRecords, redirectEntries, redirectRules, outDir, errors);
  validateRichness(pageRecords, errors);
  summarizeMetadata(metadata, warnings);

  validateFailureScenarioDossiers(pageRecords, errors);
  validateStablecoinProfileRender(pageRecords, errors);
  validateDocRelatedRouteHeadings(pageRecords, errors);
  validateContractDeploymentSurfaces(pageRecords, errors, warnings);
  if (pageRecords.some((record) => record.route === SAFETY_SCORES_ROUTE)) {
    const expectation = safetyScoresPreviewExpectation
      ?? (safetyScoresPreviewExpectationCache ??= buildSafetyScoresPreviewExpectation());
    validateSafetyScoresPreview(pageRecords, errors, warnings, expectation);
  }
  if (pageRecords.some((record) => COMPLIANCE_ROUTES.has(record.route))) {
    const expectation = compliancePanelExpectation
      ?? (compliancePanelExpectationCache ??= buildCompliancePanelExpectation());
    validateComplianceRegimePanels(pageRecords, errors, warnings, expectation);
  }

  // Informational warning only: avoids failing CI for transient route count changes.
  warnings.push(`Checked ${pageRecords.length} HTML pages in out/`);

  return { errors, warnings, pageRecords, redirectRules };
}

function parsePageRecordChunk(files, outDir, structuredDataRouteMatrix) {
  return files.map((filePath) => buildSeoPageRecord(filePath, outDir, structuredDataRouteMatrix));
}

export function partitionFilesByByteSize(files, workerCount) {
  const weighted = files
    .map((filePath, index) => ({ filePath, index, size: fs.statSync(filePath).size }))
    .sort((left, right) => right.size - left.size || left.index - right.index);
  const buckets = Array.from({ length: workerCount }, () => ({ bytes: 0, files: [] }));
  for (const entry of weighted) {
    let lightest = buckets[0];
    for (let index = 1; index < buckets.length; index += 1) {
      if (buckets[index].bytes < lightest.bytes) lightest = buckets[index];
    }
    lightest.files.push(entry.filePath);
    lightest.bytes += entry.size;
  }
  return buckets.map((bucket) => bucket.files).filter((chunk) => chunk.length > 0);
}

function runPageRecordWorker(files, outDir, structuredDataRouteMatrix) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      // Workers skip the parent's tsx registration, yet still import .ts modules.
      execArgv: ["--import", "tsx"],
      workerData: {
        kind: "pharos-seo-page-records",
        coinInventory: checkedInInventory(),
        files,
        outDir,
        structuredDataRouteMatrix,
      },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`SEO page-record worker exited ${code}.`));
    });
  });
}

export async function collectSeoStaticCheckResultParallel(options = {}) {
  const outDir = options.outDir ?? DEFAULT_OUT_DIR;
  if (!fs.existsSync(outDir)) return collectSeoStaticCheckResult(options);
  const indexFiles = [...walkOutFiles(outDir, (name) => name === "index.html")];
  const configuredWorkers = Number.parseInt(process.env.SEO_CHECK_WORKERS ?? "", 10);
  const defaultWorkers = Math.max(1, Math.min(3, availableParallelism() - 1));
  const workerCount = Math.max(
    1,
    Math.min(
      indexFiles.length,
      Number.isFinite(configuredWorkers) && configuredWorkers > 0 ? configuredWorkers : defaultWorkers,
    ),
  );
  if (workerCount === 1 || indexFiles.length < 20) {
    return collectSeoStaticCheckResult(options);
  }

  const chunks = partitionFilesByByteSize(indexFiles, workerCount);
  const orderByFile = new Map(indexFiles.map((filePath, index) => [filePath, index]));
  const pageRecords = (
    await Promise.all(
      chunks.map((files) =>
        runPageRecordWorker(
          files,
          outDir,
          options.structuredDataRouteMatrix ?? STRUCTURED_DATA_ROUTE_MATRIX,
        ),
      ),
    )
  ).flat().sort((left, right) => (orderByFile.get(left.filePath) ?? 0) - (orderByFile.get(right.filePath) ?? 0));
  return collectSeoStaticCheckResult({ ...options, outDir, pageRecords });
}

function fail(errors, warning = []) {
  for (const w of warning) {
    console.warn(`WARN: ${w}`);
  }
  for (const e of errors) {
    console.error(`ERROR: ${e}`);
  }
  process.exit(1);
}

async function fetchPreviousSitemapXml(previousSitemapUrl) {
  try {
    const url = new URL(previousSitemapUrl);
    url.searchParams.set("archiveContinuity", String(Date.now()));
    const response = await fetch(url, {
      signal: AbortSignal.timeout(20_000),
      headers: { "Cache-Control": "no-cache", "User-Agent": "PharosSeoArchiveContinuity/1.0" },
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`returned ${response.status}`); }
    return { ok: true, xml: await response.text() };
  } catch (error) {
    return { ok: false, error };
  }
}

async function main() {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: node --import tsx scripts/ci/check-seo-static.mjs [--json]")) return;
  const previousSitemapUrl = process.env.SEO_PREVIOUS_SITEMAP_URL?.trim();
  const previousSitemapPromise = previousSitemapUrl ? fetchPreviousSitemapXml(previousSitemapUrl) : null;
  const { errors, warnings, pageRecords, redirectRules } = await collectSeoStaticCheckResultParallel({
    legacyRedirectMapPath: DEFAULT_LEGACY_REDIRECT_MAP_PATH,
    legacyOgRedirectMapPath: DEFAULT_LEGACY_OG_REDIRECT_MAP_PATH,
  });

  if (previousSitemapPromise) {
    try {
      const previousSitemap = await previousSitemapPromise;
      if (!previousSitemap.ok) throw previousSitemap.error;
      const currentSitemapXml = fs.readFileSync(path.join(DEFAULT_OUT_DIR, "sitemap.xml"), "utf8");
      errors.push(
        ...findPublishedArchiveContinuityErrors(
          previousSitemap.xml,
          currentSitemapXml,
          redirectRules,
          new Set(pageRecords.map((record) => record.route)),
        ),
      );
      const churn = summarizeSitemapLastmodChurn(previousSitemap.xml, currentSitemapXml);
      warnings.push(`sitemap lastmod churn by family vs ${previousSitemapUrl}: ${churn.join(", ") || "none"}`);
    } catch (error) {
      errors.push(
        `failed to verify published archive continuity from ${previousSitemapUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (values.json) {
    console.log(JSON.stringify({ errors, warnings, pages: pageRecords.length }));
    if (errors.length) process.exitCode = 1;
    return;
  }
  if (errors.length > 0) {
    fail(errors, warnings);
  }

  for (const w of warnings) {
    console.log(`OK: ${w}`);
  }
  console.log("OK: SEO static checks passed");
}

if (IS_PAGE_RECORD_WORKER) {
  parentPort?.postMessage(
    parsePageRecordChunk(
      workerData.files,
      workerData.outDir,
      workerData.structuredDataRouteMatrix,
    ),
  );
} else {
  runDirectCli(import.meta.url, main);
}
