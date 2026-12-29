#!/usr/bin/env node

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { isDirectRun } from "../lib/smoke-runtime.mjs";
import { parseAttributes } from "../lib/seo-html-parse.mjs";
import {
  countDocumentsReferencingChunks,
  projectStaticRouteCapacity,
  summarizeStaticRouteFamilies,
} from "../lib/static-export-capacity.mts";

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${unit}`;
}

const MINIMUM_FILE_HEADROOM_RATIO = 0.25;
const MAX_CLASSIC_ZOD_HTML_REFERENCE_RATIO = 0.75;
const CLASSIC_ZOD_CHUNK_MARKER = "_zod.traits";

// The direct-upload file count and named payload byte ceilings are blocking
// under `--check`. File headroom and classic-Zod reach remain advisory because
// they are capacity/architecture diagnostics rather than payload byte limits.
const DEFAULT_BUDGETS = {
  // Keep a conservative 20,000-file repo budget. Cloudflare's current paid
  // Pages limit can be higher, but Free and legacy Wrangler paths use 20,000.
  // App Router emits multiple RSC helper files per route, so check before deploy.
  totalOutFiles: 20_000,
  // The client registry includes reserve and portfolio exposure fields;
  // static pages also consume the full registry at build time.
  // API 9 open-evidence presentation (/coverage/ and the safety-score modules)
  // added 91,296 B over the previous ceiling (local measurement 14,591,296 B on
  // 2026-10-29); the PR build on current main, including that day's registry
  // data, measured 14,600,043 B. Previous ceiling 14,500,000; rounded up to the
  // next 50,000 B.
  // Re-baselined 2026-11-22 from 14,650,000 B for the Phases 0–5 web redesign
  // (#2247): the PR build measured 14.4 MiB (~15,097 KiB raw across all chunks,
  // +3.1%) while cutting largest JS chunk (-65%), total CSS (-24%), and home
  // eager JS (-55%). Rounded up with ~2% headroom.
  // Re-baselined 2026-11-27 from 15,400,000 B for the Listing Policy v2 rollout
  // (#2406): PR-2 adds 10 active listings (+10 lazy coins.client.detail chunks,
  // 15,474,598 B across 847 chunks on 31dab80b0, +74.6 KB over 15.4M) with
  // no per-route eager JS gzip ceiling changes. Sized with headroom for PR-3/4.
  // Re-baselined 2026-12-03 from 15,800,000 B after Checkpoints 3–6 added new
  // static route families (/compliance/{mica,genius-act}/, /learn/scenarios/[coinId]/,
  // /freezewatch/[coin]/, /stablecoins/freeze-free/) and CiteThisPage: the
  // export measured 15,817,700 B across 874 chunks (+17.3 KiB) with zero
  // per-route eager JS regressions. Rounded up with ~1.1% headroom.
  // Re-baselined 2026-12-25 from 16,000,000 B (+1.56%): Swarm #2 (#2842) added
  // /entities/ (217 hubs) and /portfolio/ v2; Swarm #5 (#2850) adds the /learn/
  // hub, 4 Jan-2027 guides, 2 case studies, DisclosurePanel, and the Cemetery
  // 2027 pannable headland (CI run 51856625933 measured 16,003,584 B / +3.50 KiB
  // across 905 chunks); Swarm #4 (#2854) adds 90d TvlTrendChart markers and
  // Safety Grade boundary attribution (~4.3 KiB). Zero changes to largestJsBytes
  // (1_560_000), totalCssBytes, or any per-route eager JS gzip ceiling; initial
  // HTML dropped -21% to -54% across routes. Rounded up with ~1.5% headroom.
  totalJsBytes: 16_250_000,
  // Keep generated client-registry growth reviewable.
  largestJsBytes: 1_560_000,
  totalCssBytes: 650_000,
  // Global CSS is render-blocking; bound compressed transfer with narrow
  // headroom for production data, feature flags, and gzip variance.
  largestCssGzipBytes: 69_632,
  totalStaticMediaBytes: 2_000_000,
  // The API reference is the largest HTML payload; keep about 15 KB of headroom
  // while requiring deliberate review of docs-heavy App Router growth.
  largestHtmlBytes: 2_770_000,
  // Docs/API reference RSC helpers are the largest legitimate TXT payloads;
  // keep about 10 KB of headroom for public schema growth.
  largestTxtBytes: 1_401_000,
  // Live mirrors, server-rendered dossiers, and failure scenarios dominate
  // representative detail payloads. Keep about 3% headroom over release data:
  // re-baselined 2026-11-02 from 830,000 B after the USDe profile measured
  // 829,576 B (owner decision on #1825), so ordinary copy growth no longer fails.
  // Re-baselined 2026-11-16 from 855,000 B for the dossier redesign (#2092):
  // the USDe profile measured ~838 KiB (~858,100 B) in the PR build; ~2% headroom.
  // Re-baselined 2026-11-22 from 875,000 B for the Phases 0–5 web redesign
  // (#2247): USDe measured 855 KiB (~875,408 B, +408 B) in the PR build; ~2% headroom.
  representativeDetailHtmlBytes: 895_000,
  representativeDetailPageTxtBytes: 145_000,
  // The heaviest live profiles (failure scenarios, long contract rosters and
  // mechanism dossiers) sit above the representative sample, so they carry
  // their own ceilings. Set 2026-12-03 from the gate-scoped PR export at about
  // +2% (rounded up to 1,000 B): HTML max crvUSD 905,213 B, page TXT max BUCK
  // 236,832 B. Ratchet down as the A7 payload work lands.
  // Page TXT re-measured 2026-12-03 after the CP-5 SEO export: BUCK
  // __PAGE__.txt 241,058 B left 0.4% under 242,000 B, so it moves to 248,000 B
  // (~2.8% headroom) so routine FAQ and data refreshes do not false-fail CI.
  // Re-baselined 2026-12-25 from 924,000 B after DEC-20261225-6 D6 published
  // dai-makerdao's failure scenario (moving DAI from 725 KiB to 916 KiB /
  // ~938 KB HTML and into HEAVY_DETAIL_ROUTES alongside crvUSD/MAI/BUCK/GHO/
  // PYUSD). Rounded to 960,000 B (~2.3% headroom; DAI's page TXT ceiling moves
  // from 145,000 B to 248,000 B and the other five heavy routes gain 36,000 B
  // HTML slack under the shared tier; ratchet down when payload work lands).
  heavyDetailHtmlBytes: 960_000,
  heavyDetailPageTxtBytes: 248_000,
  // Counting SSR preloads adds 15,205 B to the 2026-12-03 detail measurement
  // (916,764 B total). Preserve the previous narrow headroom, rounded to 1 KB.
  // Re-baselined 2026-12-04 from 921,000 B: main (8bb4f8596) already measured
  // 920,723 B (-277 B / 0.03% headroom), and Phase 1's shared detail helpers
  // (`nominalBlockIntervalSec` in `CHAIN_META`, `formatRedemptionRouteStatusReason`,
  // and `isExpiredCuratedReviewedComposition`) added +683 B (921,406 B on
  // 02263f747). Move to 930,000 B (~0.9% headroom).
  representativeDetailEagerJsGzipBytes: 930_000,
  // Delisted first load measured 901,559 B gzip on the same export (~2% headroom).
  jpyscSbiStartaleEagerJsGzipBytes: 920_000,
  // Initial homepage ceilings are deliberately conservative; ratchet after the
  // first production-profile measurement rather than assuming lab transfer bytes.
  homeHtmlBytes: 400_000,
  homeEagerJsGzipBytes: 1_000_000,
  // Per-route first-load ceilings retain ~5% headroom over the measured export.
  // Screener (635 KiB / ~650.4 KiB) and Portfolio (614 KiB / ~628.6 KiB) were
  // re-baselined 2026-11-22 in #2247 for compare-tray, concentration, upstream
  // exposure, and Telegram-follow handoff additions (~5% headroom).
  // Re-baselined 2026-11-27 from 787,000 B for the Listing Policy v2 rollout
  // (#2406): PR-3 adds 8 active listings, pushing the /depeg shared client
  // registry chunk +462 B over 787,000 B (787,462 B gzip on 6cc510a81).
  // Sized with ~2.2% headroom for PR-3/4 without changing other route ceilings.
  depegEagerJsGzipBytes: 805_000,
  safetyScoresEagerJsGzipBytes: 781_000,
  stablecoinsEagerJsGzipBytes: 368_000,
  statusEagerJsGzipBytes: 661_000,
  // Re-baselined 2026-12-25 from 683,000 B: main (08fd2032b, #2842) already
  // measured 682,991 B (-9 B headroom) after adding cross-domain entity,
  // blacklist, and MiCA filters, so #2843's +19 B shared FreezeWatch/methodology
  // metadata crossed 683,000 B (683,010 B). Move to 700,000 B (~2.5% headroom).
  screenerEagerJsGzipBytes: 700_000,
  portfolioEagerJsGzipBytes: 660_000,
  // Cemetery server-renders the plot-map hero and Autopsy Register, with shared
  // register rows in its RSC flight, plus inlined critical CSS in the HTML.
  // Keep about 5% headroom for these payloads.
  // The flight is `index.txt`, byte-identical to the decoded inline `__next_f`.
  cemeteryHtmlBytes: 1_742_000,
  cemeteryHtmlGzipBytes: 319_000,
  cemeteryFlightBytes: 409_000,
  // Large non-detail pages outside every other gate, sized the same way from
  // the 2026-12-03 export: /docs/yield-intelligence/ 974,659 B (inlined
  // critical CSS included). /upcoming/ fell from 905,639 B to 734,866 B once
  // its client rows stopped carrying milestone bodies and full summaries, and
  // is held ~6% above that.
  upcomingHtmlBytes: 780_000,
  yieldIntelligenceDocsHtmlBytes: 995_000,
  // /compliance/ is a lean hub whose workbench mounts client-side: 296,634 B
  // on the 2026-12-03 export (894,379 B before), held under 300 KB.
  complianceHtmlBytes: 300_000,
  // Static regime hubs, held under 350 KB: /compliance/mica/ 341,631 B and
  // /compliance/genius-act/ 274,542 B on the 2026-12-03 export. Large neutral
  // groups stay counts, not lists, to fit.
  complianceMicaHtmlBytes: 350_000,
  complianceGeniusActHtmlBytes: 350_000,
};

const BUDGET_ENV = {
  totalOutFiles: "PHAROS_SIZE_BUDGET_TOTAL_OUT_FILES",
  totalJsBytes: "PHAROS_SIZE_BUDGET_TOTAL_JS_BYTES",
  largestJsBytes: "PHAROS_SIZE_BUDGET_LARGEST_JS_BYTES",
  totalCssBytes: "PHAROS_SIZE_BUDGET_TOTAL_CSS_BYTES",
  largestCssGzipBytes: "PHAROS_SIZE_BUDGET_LARGEST_CSS_GZIP_BYTES",
  totalStaticMediaBytes: "PHAROS_SIZE_BUDGET_TOTAL_STATIC_MEDIA_BYTES",
  largestHtmlBytes: "PHAROS_SIZE_BUDGET_LARGEST_HTML_BYTES",
  largestTxtBytes: "PHAROS_SIZE_BUDGET_LARGEST_TXT_BYTES",
  representativeDetailHtmlBytes: "PHAROS_SIZE_BUDGET_DETAIL_HTML_BYTES",
  representativeDetailPageTxtBytes: "PHAROS_SIZE_BUDGET_DETAIL_PAGE_TXT_BYTES",
  heavyDetailHtmlBytes: "PHAROS_SIZE_BUDGET_HEAVY_DETAIL_HTML_BYTES",
  heavyDetailPageTxtBytes: "PHAROS_SIZE_BUDGET_HEAVY_DETAIL_PAGE_TXT_BYTES",
  representativeDetailEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_DETAIL_EAGER_JS_GZIP_BYTES",
  jpyscSbiStartaleEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_JPYSC_SBI_STARTALE_EAGER_JS_GZIP_BYTES",
  homeHtmlBytes: "PHAROS_SIZE_BUDGET_HOME_HTML_BYTES",
  homeEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_HOME_EAGER_JS_GZIP_BYTES",
  depegEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_DEPEG_EAGER_JS_GZIP_BYTES",
  safetyScoresEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_SAFETY_SCORES_EAGER_JS_GZIP_BYTES",
  stablecoinsEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_STABLECOINS_EAGER_JS_GZIP_BYTES",
  statusEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_STATUS_EAGER_JS_GZIP_BYTES",
  screenerEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_SCREENER_EAGER_JS_GZIP_BYTES",
  portfolioEagerJsGzipBytes: "PHAROS_SIZE_BUDGET_PORTFOLIO_EAGER_JS_GZIP_BYTES",
  cemeteryHtmlBytes: "PHAROS_SIZE_BUDGET_CEMETERY_HTML_BYTES",
  cemeteryHtmlGzipBytes: "PHAROS_SIZE_BUDGET_CEMETERY_HTML_GZIP_BYTES",
  cemeteryFlightBytes: "PHAROS_SIZE_BUDGET_CEMETERY_FLIGHT_BYTES",
  upcomingHtmlBytes: "PHAROS_SIZE_BUDGET_UPCOMING_HTML_BYTES",
  yieldIntelligenceDocsHtmlBytes: "PHAROS_SIZE_BUDGET_YIELD_INTELLIGENCE_DOCS_HTML_BYTES",
  complianceHtmlBytes: "PHAROS_SIZE_BUDGET_COMPLIANCE_HTML_BYTES",
  complianceMicaHtmlBytes: "PHAROS_SIZE_BUDGET_COMPLIANCE_MICA_HTML_BYTES",
  complianceGeniusActHtmlBytes: "PHAROS_SIZE_BUDGET_COMPLIANCE_GENIUS_ACT_HTML_BYTES",
};

const REPRESENTATIVE_DETAIL_ROUTES = [
  "stablecoin/usdc-circle",
  "stablecoin/usdt-tether",
  "stablecoin/usde-ethena",
  "stablecoin/eurc-circle",
];
// Named because the representative sample no longer contains the heaviest
// profiles; PR builds inline critical CSS only on gated routes, so an ungated
// heavy page would be measured un-inlined (or not at all).
const HEAVY_DETAIL_ROUTES = [
  "stablecoin/dai-makerdao",
  "stablecoin/crvusd-curve",
  "stablecoin/mai-qidao",
  "stablecoin/buck-bucket-protocol",
  "stablecoin/gho-aave",
  "stablecoin/pyusd-paypal",
];
const GATED_DETAIL_ROUTES = [...REPRESENTATIVE_DETAIL_ROUTES, ...HEAVY_DETAIL_ROUTES];
const HEAVY_ROUTE_HTML_BUDGETS = {
  upcoming: "upcomingHtmlBytes",
  "docs/yield-intelligence": "yieldIntelligenceDocsHtmlBytes",
  compliance: "complianceHtmlBytes",
  "compliance/mica": "complianceMicaHtmlBytes",
  "compliance/genius-act": "complianceGeniusActHtmlBytes",
};

const CEMETERY_ROUTE = "cemetery";
const ROUTE_EAGER_JS_BUDGETS = {
  depeg: "depegEagerJsGzipBytes",
  "safety-scores": "safetyScoresEagerJsGzipBytes",
  stablecoins: "stablecoinsEagerJsGzipBytes",
  status: "statusEagerJsGzipBytes",
  screener: "screenerEagerJsGzipBytes",
  portfolio: "portfolioEagerJsGzipBytes",
  "stablecoin/jpysc-sbi-startale": "jpyscSbiStartaleEagerJsGzipBytes",
};
const API_REFERENCE_ROUTE = "api/reference";

/**
 * HTML files whose bytes the blocking artifact gates measure: home, the
 * representative and heavy detail pages, every per-route eager-JS and heavy
 * HTML budget entry, the cemetery payloads and the API reference. The PR
 * critical-CSS lane narrows to this same set plus the three largest exported
 * pages, so a scoped run still feeds every byte ceiling it can affect and
 * `largestHtmlBytes` always measures an inlined page.
 */
export function gatedHtmlRoutes() {
  return [
    "index.html",
    ...GATED_DETAIL_ROUTES.map((route) => `${route}/index.html`),
    ...[...Object.keys(ROUTE_EAGER_JS_BUDGETS), ...Object.keys(HEAVY_ROUTE_HTML_BUDGETS)].map(
      (route) => `${route}/index.html`,
    ),
    `${CEMETERY_ROUTE}/index.html`,
    `${API_REFERENCE_ROUTE}/index.html`,
  ].sort();
}

const STATIC_PROSE_ROUTE_PATHS = [
  "/status/",
  "/methodology/",
  "/about/",
  "/api/",
  "/api/reference/",
  "/stablecoins/",
  "/privacy/",
  "/docs/",
];

const PUBLIC_DOC_MANIFEST_URL = new URL("../../shared/lib/public-doc-manifest.json", import.meta.url);

// Derive the prose route inventory directly from the checked-in doc manifest
// without spawning a `tsx` subprocess to load `src/lib/public-route-inventory.ts`.
export function loadProseRoutePaths() {
  const docSources = JSON.parse(readFileSync(PUBLIC_DOC_MANIFEST_URL, "utf8"));
  return [
    ...STATIC_PROSE_ROUTE_PATHS,
    ...docSources.map((source) => `/docs/${source.replace(/\.md$/, "")}/`),
  ];
}

function proseRoutesFrom(publicRoutePaths) {
  return publicRoutePaths
    .filter((href) => /^\/(?:privacy|about|methodology|stablecoins|status)\/$|^\/api\/(?:reference\/)?$|^\/docs\//.test(href))
    .map((href) => href.slice(1, -1));
}

function resolveBudget(key, env) {
  const raw = env[BUDGET_ENV[key]];
  if (!raw) return DEFAULT_BUDGETS[key];
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_BUDGETS[key];
}

function collectFiles(root, dir, predicate = () => true) {
  const out = [];
  if (!existsSync(dir)) return out;

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile() || !predicate(fullPath)) continue;
      const size = statSync(fullPath).size;
      out.push({ path: fullPath, rel: path.relative(root, fullPath), size });
    }
  }
  return out.sort((a, b) => b.size - a.size || a.rel.localeCompare(b.rel));
}

function sum(files) {
  return files.reduce((total, file) => total + file.size, 0);
}

function printTop(title, files, limit = 20) {
  console.log(`\n${title}`);
  if (files.length === 0) {
    console.log("  (none)");
    return;
  }
  for (const file of files.slice(0, limit)) {
    console.log(`  ${formatBytes(file.size).padStart(9)}  ${file.rel}`);
  }
}

function withGzipSize(files) {
  return files
    .map((file) => ({
      ...file,
      gzipSize: gzipSync(readFileSync(file.path)).byteLength,
    }))
    .sort((a, b) => b.gzipSize - a.gzipSize || a.rel.localeCompare(b.rel));
}

function printTopCompressed(title, files, limit = 20) {
  console.log(`\n${title}`);
  if (files.length === 0) {
    console.log("  (none)");
    return;
  }
  for (const file of files.slice(0, limit)) {
    console.log(
      `  ${formatBytes(file.gzipSize).padStart(9)} gzip  ${formatBytes(file.size).padStart(9)} raw  ${file.rel}`,
    );
  }
}

function readFontManifestSummary(root) {
  const manifestPath = path.join(root, ".next/server/next-font-manifest.json");
  if (!existsSync(manifestPath)) {
    return null;
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const app = manifest.app ?? {};
  return Object.entries(app)
    .map(([route, fonts]) => ({
      route,
      fonts: Array.isArray(fonts) ? fonts.map((font) => font?.path ?? String(font)).filter(Boolean) : [],
    }))
    .sort((a, b) => a.route.localeCompare(b.route));
}

function checkCountBudget(label, actual, budget, failures) {
  const ok = actual <= budget;
  console.log(`${ok ? "ok" : "FAIL"} ${label}: ${actual} / ${budget}`);
  if (!ok) {
    failures.push(`${label} is ${actual}, budget is ${budget}`);
  }
}

function formatPercent(value) {
  return `${value.toFixed(1)}%`;
}

/**
 * Delta against a reference value. `direction: "floor"` marks metrics where
 * higher is better (headroom); everything else is a ceiling.
 */
function referenceDelta(
  label,
  actual,
  reference,
  { format = formatBytes, direction = "ceiling", enforcement = "blocking", responsible = label } = {},
) {
  const delta = actual - reference;
  const within = direction === "floor" ? actual >= reference : actual <= reference;
  const ratio = reference !== 0 ? (delta / reference) * 100 : 0;
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  return {
    label,
    actual: format(actual),
    reference: format(reference),
    delta: `${sign}${format(Math.abs(delta))} (${sign}${Math.abs(ratio).toFixed(1)}%)`,
    status: within ? "within" : "OVER",
    enforcement,
    responsible,
  };
}

function writeStepSummary(rows, env) {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [
    "## Build size budgets",
    "",
    "Named payload byte ceilings and the total-file limit are blocking under `--check`. "
      + "File headroom and classic-Zod reach are advisory diagnostics.",
    "",
    "| Metric | Actual | Reference | Delta | Enforcement | Status |",
    "|---|---:|---:|---:|---|---|",
    ...rows.map(
      (row) =>
        `| ${row.label} | ${row.actual} | ${row.reference} | ${row.delta} | ${row.enforcement} | `
        + `${row.status === "OVER" ? "⚠️" : ""} |`,
    ),
    "",
  ];
  appendFileSync(summaryPath, `${lines.join("\n")}\n`);
}

/**
 * In-process entry point shared by the CLI and its tests. Reads the build under
 * `cwd`, writes the same report as a direct run, and returns the CLI exit code
 * (1 only for a blocking `--check` failure). `publicRoutePaths` lets callers
 * that already loaded the checked-in inventory pass it directly.
 *
 * @param {{
 *   cwd?: string,
 *   argv?: readonly string[],
 *   env?: NodeJS.ProcessEnv,
 *   publicRoutePaths?: readonly string[],
 * }} [options]
 */
export function runReportBuildSize({
  cwd = process.cwd(),
  argv = process.argv.slice(2),
  env = process.env,
  publicRoutePaths = loadProseRoutePaths(),
} = {}) {
  // The report reads the build under the current working directory, matching the
  // sibling artifact gates (`check:phishing-signatures`, `check:seo-static`) that
  // run beside it over the same published `out/` tree.
  const root = path.resolve(cwd);
  const args = new Set(argv);
  const check = args.has("--check");
  const budgets = Object.fromEntries(Object.keys(DEFAULT_BUDGETS).map((key) => [key, resolveBudget(key, env)]));
  const PROSE_ROUTES = proseRoutesFrom(publicRoutePaths);

  const outDir = path.join(root, "out");
  const nextStaticDir = path.join(outDir, "_next/static");
  const chunksDir = path.join(nextStaticDir, "chunks");
  const inlineJsDir = path.join(nextStaticDir, "inline");
  const cssDir = path.join(nextStaticDir, "css");
  const mediaDir = path.join(nextStaticDir, "media");

  if (!existsSync(outDir)) {
    console.error("[build-size] Missing out/. Run npm run build first.");
    return check ? 1 : 0;
  }

  const allOutFiles = collectFiles(root, outDir);
  const jsFiles = collectFiles(root, chunksDir, (file) => file.endsWith(".js"));
  const inlineJsFiles = collectFiles(root, inlineJsDir, (file) => file.endsWith(".js"));
  const cssFiles = collectFiles(root, cssDir, (file) => file.endsWith(".css"));
  const cssFilesWithGzip = withGzipSize(cssFiles);
  const mediaFiles = collectFiles(root, mediaDir);
  const htmlFiles = collectFiles(root, outDir, (file) => file.endsWith(".html"));
  const txtFiles = collectFiles(root, outDir, (file) => file.endsWith(".txt"));
  const routeFamilySummaries = summarizeStaticRouteFamilies(allOutFiles);
  const classicZodChunkNames = jsFiles
    .filter((file) => readFileSync(file.path, "utf8").includes(CLASSIC_ZOD_CHUNK_MARKER))
    .map((file) => path.basename(file.path));
  // Eager first-load JS includes script preloads emitted by Next's dynamic
  // imports during SSR and first-party static loaders (e.g. /data-bootstrap.js).
  // Externalized /_next/static/inline/*.js assets are verified on disk, reported
  // explicitly in gzip bytes on gated routes, and folded into their owning
  // route's document-byte ceilings so externalizing RSC flight payloads never
  // hides document growth.
  const gzipSizeCache = new Map();
  const rawSizeCache = new Map(allOutFiles.map((file) => [file.path, file.size]));
  function gzipSizeOf(filePath) {
    if (!gzipSizeCache.has(filePath)) {
      gzipSizeCache.set(filePath, gzipSync(readFileSync(filePath)).byteLength);
    }
    return gzipSizeCache.get(filePath);
  }
  function rawSizeOf(filePath) {
    if (!rawSizeCache.has(filePath)) {
      rawSizeCache.set(filePath, statSync(filePath).size);
    }
    return rawSizeCache.get(filePath);
  }

  const missingEagerChunks = new Set();
  const htmlScriptAccountingCache = new Map();
  function inspectRouteScripts(route, htmlPath, { verifyMissing = true, includeGzip = true, html } = {}) {
    const cacheKey = `${verifyMissing ? "v" : "n"}:${includeGzip ? "g" : "r"}:${htmlPath}`;
    if (html === undefined && htmlScriptAccountingCache.has(cacheKey)) {
      return htmlScriptAccountingCache.get(cacheKey);
    }
    const sourceHtml = html ?? readFileSync(htmlPath, "utf8");
    const inlineOnly = !verifyMissing && !includeGzip;
    let eagerGzipBytes = 0;
    let scriptCount = 0;
    let inlineRawBytes = 0;
    let inlineGzipBytes = 0;
    let inlineCount = 0;

    if (!inlineOnly || sourceHtml.includes("/_next/static/inline/")) {
      const scriptSrcs = new Set();
      for (const [tag, name] of sourceHtml.matchAll(/<(script|link)\b[^>]*>/gi)) {
        const attrs = parseAttributes(tag);
        const rel = attrs.get("rel")?.toLowerCase();
        const src = name.toLowerCase() === "script" ? attrs.get("src")
          : rel === "modulepreload" || (rel === "preload" && attrs.get("as")?.toLowerCase() === "script")
            ? attrs.get("href") : undefined;
        const pathname = src?.split(/[?#]/, 1)[0];
        if (!pathname?.startsWith("/") || pathname.startsWith("//") || !pathname.endsWith(".js")) continue;
        if (inlineOnly && !pathname.startsWith("/_next/static/inline/")) continue;
        scriptSrcs.add(pathname);
      }
      for (const src of scriptSrcs) {
        const isInline = src.startsWith("/_next/static/inline/");
        const chunkPath = path.join(outDir, decodeURIComponent(src).replace(/^\//, ""));
        const chunkExists = rawSizeCache.has(chunkPath) || existsSync(chunkPath);
        if (!chunkExists) {
          if (verifyMissing || isInline) {
            missingEagerChunks.add(`${route ? `/${route}/` : "/"} references missing eager JS chunk: ${src}`);
          }
          continue;
        }
        if (isInline) {
          inlineRawBytes += rawSizeOf(chunkPath);
          if (includeGzip) inlineGzipBytes += gzipSizeOf(chunkPath);
          inlineCount += 1;
        } else if (includeGzip) {
          eagerGzipBytes += gzipSizeOf(chunkPath);
          scriptCount += 1;
        }
      }
    }
    const result = { eagerGzipBytes, scriptCount, inlineRawBytes, inlineGzipBytes, inlineCount };
    if (html === undefined) htmlScriptAccountingCache.set(cacheKey, result);
    return result;
  }

  function combinedHtmlRawSize(route, htmlPath, options = {}) {
    return rawSizeOf(htmlPath) + inspectRouteScripts(route, htmlPath, { ...options, includeGzip: false }).inlineRawBytes;
  }

  // Single pass over all exported HTML files: count classic-Zod references and
  // compute combined (HTML + externalized inline JS) sizes for largestHtmlBytes
  // without a second 370 MiB walk or unused gzipSync calls on inline JS files.
  const hasClassicZodChunks = classicZodChunkNames.length > 0;
  let classicZodHtmlReferenceCount = 0;
  let largestHtmlCombined = null;
  for (const file of htmlFiles) {
    const html = readFileSync(file.path, "utf8");
    if (hasClassicZodChunks) {
      classicZodHtmlReferenceCount += countDocumentsReferencingChunks([html], classicZodChunkNames);
    }
    const relFromOut = path.relative(outDir, file.path).replaceAll(path.sep, "/");
    const route = relFromOut.replace(/(?:^|\/)index\.html$/, "");
    const { inlineRawBytes } = inspectRouteScripts(route, file.path, { verifyMissing: false, includeGzip: false, html });
    const combinedSize = file.size + inlineRawBytes;
    if (
      !largestHtmlCombined
      || combinedSize > largestHtmlCombined.size
      || (combinedSize === largestHtmlCombined.size && file.rel.localeCompare(largestHtmlCombined.rel) < 0)
    ) {
      largestHtmlCombined = { rel: file.rel, size: combinedSize };
    }
  }
  const classicZodHtmlReferenceRatio = htmlFiles.length > 0 ? classicZodHtmlReferenceCount / htmlFiles.length : 0;

  console.log("# Pharos Build Size Report");
  console.log(`out total files: ${allOutFiles.length}`);
  console.log(`out total raw size: ${formatBytes(sum(allOutFiles))}`);
  console.log(`JS chunks: ${formatBytes(sum(jsFiles))} across ${jsFiles.length} files`);
  if (inlineJsFiles.length > 0) {
    console.log(`Externalized inline JS: ${formatBytes(sum(inlineJsFiles))} across ${inlineJsFiles.length} files`);
  }
  console.log(`CSS chunks: ${formatBytes(sum(cssFiles))} across ${cssFiles.length} files`);
  console.log(`static media: ${formatBytes(sum(mediaFiles))} across ${mediaFiles.length} files`);
  console.log(`HTML: ${formatBytes(sum(htmlFiles))} across ${htmlFiles.length} files`);
  console.log(`TXT/RSC helpers: ${formatBytes(sum(txtFiles))} across ${txtFiles.length} files`);
  const overallCapacity = projectStaticRouteCapacity({
    totalFiles: allOutFiles.length,
    fileLimit: budgets.totalOutFiles,
    minimumHeadroomRatio: MINIMUM_FILE_HEADROOM_RATIO,
    averageFilesPerRoute: 1,
  });
  console.log(
    `direct-upload file headroom: ${overallCapacity.fileHeadroom} (${(overallCapacity.headroomRatio * 100).toFixed(1)}%)`,
  );
  console.log(
    `classic Zod HTML references: ${classicZodHtmlReferenceCount}/${htmlFiles.length} ` +
      `(${(classicZodHtmlReferenceRatio * 100).toFixed(1)}%) across ${classicZodChunkNames.length} chunk(s)`,
  );

  console.log("\nStatic route family capacity");
  for (const family of routeFamilySummaries) {
    const projection = projectStaticRouteCapacity({
      totalFiles: allOutFiles.length,
      fileLimit: budgets.totalOutFiles,
      minimumHeadroomRatio: MINIMUM_FILE_HEADROOM_RATIO,
      averageFilesPerRoute: family.averageFilesPerRoute,
    });
    console.log(
      `  ${family.family}: ${family.routeCount} routes, ${family.fileCount} files, ${formatBytes(family.totalBytes)}; ` +
        `${family.averageFilesPerRoute.toFixed(1)} files/route, ${formatBytes(Math.round(family.averageBytesPerRoute))}/route; ` +
        `${projection.routesUntilHeadroomFloor} routes to 25% floor, ${projection.routesUntilHardLimit} to hard limit`,
    );
  }

  printTop("Top out files", allOutFiles, 50);
  printTop("Top JS chunks", jsFiles, 30);
  printTopCompressed("Top CSS chunks", cssFilesWithGzip, 30);
  printTop("Top HTML files", htmlFiles, 30);
  printTop("Top TXT/RSC helper files", txtFiles, 30);

  const fontSummary = readFontManifestSummary(root);
  if (fontSummary) {
    console.log("\nFont manifest sample");
    for (const entry of fontSummary.slice(0, 30)) {
      console.log(`  ${entry.route}: ${entry.fonts.join(", ") || "(none)"}`);
    }
  }

  const heavyDetailRoutes = new Set(HEAVY_DETAIL_ROUTES);
  const missingDetailPageTxt = [];
  const representativeDetails = GATED_DETAIL_ROUTES.flatMap((route) => {
    const routeDir = path.join(outDir, route);
    const htmlPath = path.join(routeDir, "index.html");
    const pageTxtFiles = collectFiles(
      root,
      routeDir,
      (file) => path.dirname(file) === routeDir && /(?:^|\.)__PAGE__\.txt$/.test(path.basename(file)),
    );
    if (pageTxtFiles.length === 0) missingDetailPageTxt.push(route);
    return [
      ...(existsSync(htmlPath)
        ? [{ kind: "html", route, rel: path.relative(root, htmlPath), size: combinedHtmlRawSize(route, htmlPath) }]
        : []),
      ...pageTxtFiles.map((file) => ({ kind: "pageTxt", route, rel: file.rel, size: file.size })),
    ];
  });

  printTop("Representative stablecoin detail payloads", representativeDetails, 20);

  function eagerJsForRoutes(routes) {
    return routes.flatMap((route) => {
      const htmlPath = path.join(outDir, route, "index.html");
      if (!existsSync(htmlPath)) return [];
      const { eagerGzipBytes, scriptCount, inlineGzipBytes, inlineCount } = inspectRouteScripts(route, htmlPath);
      const rel = inlineCount > 0
        ? `${route || "/"} (${scriptCount} scripts + ${inlineCount} inline, ${formatBytes(eagerGzipBytes)} + ${formatBytes(inlineGzipBytes)} inline gzip)`
        : `${route || "/"} (${scriptCount} scripts, gzip)`;
      return [{ route, scriptCount, inlineCount, inlineGzipBytes, size: eagerGzipBytes, rel }];
    });
  }
  const representativeDetailEagerJs = eagerJsForRoutes(GATED_DETAIL_ROUTES);
  const homeEagerJs = eagerJsForRoutes([""]);
  const routeEagerJs = eagerJsForRoutes(Object.keys(ROUTE_EAGER_JS_BUDGETS));
  const homeHtmlPath = path.join(outDir, "index.html");
  const homePayloads = [
    ...(existsSync(homeHtmlPath)
      ? [{ label: "html", size: combinedHtmlRawSize("", homeHtmlPath), budgetKey: "homeHtmlBytes", rel: "out/index.html" }]
      : []),
    ...homeEagerJs.map((row) => ({ ...row, label: "eager JS gzip", budgetKey: "homeEagerJsGzipBytes" })),
  ];
  const proseScriptLeaks = PROSE_ROUTES.flatMap((route) => {
    const htmlPath = path.join(outDir, route, "index.html");
    if (!existsSync(htmlPath)) return [`/${route}/ expected prose HTML is missing: out/${route}/index.html`];
    const html = readFileSync(htmlPath, "utf8");
    return [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
      .map((match) => match[1])
      .filter((src) => /\/recharts-vendor-[^/]+\.js(?:\?|$)/.test(src)
        || (route !== "status" && /\/app\/page-[^/]+\.js(?:\?|$)/.test(src)))
      .map((src) => `/${route}/ must not reference homepage/chart script: ${src}`);
  });
  printTop("Homepage payloads", homePayloads, 10);
  printTop("Route eager JS (gzip sum of scripts and script preloads)", routeEagerJs, 10);
  for (const leak of proseScriptLeaks) console.log(`FAIL route invariant: ${leak}`);

  printTop("Representative detail eager JS (gzip sum of scripts and script preloads)", representativeDetailEagerJs, 10);

  const cemeteryHtmlPath = path.join(outDir, CEMETERY_ROUTE, "index.html");
  const cemeteryFlightPath = path.join(outDir, CEMETERY_ROUTE, "index.txt");
  const cemeteryInline = existsSync(cemeteryHtmlPath) ? inspectRouteScripts(CEMETERY_ROUTE, cemeteryHtmlPath) : null;
  const cemeteryPayloads = [
    ...(existsSync(cemeteryHtmlPath)
      ? [
          { label: "html", budgetKey: "cemeteryHtmlBytes", path: cemeteryHtmlPath, size: rawSizeOf(cemeteryHtmlPath) + (cemeteryInline?.inlineRawBytes ?? 0) },
          { label: "html gzip", budgetKey: "cemeteryHtmlGzipBytes", path: cemeteryHtmlPath, size: gzipSizeOf(cemeteryHtmlPath) + (cemeteryInline?.inlineGzipBytes ?? 0) },
        ]
      : []),
    ...(existsSync(cemeteryFlightPath)
      ? [{ label: "RSC flight", budgetKey: "cemeteryFlightBytes", path: cemeteryFlightPath, size: statSync(cemeteryFlightPath).size }]
      : []),
  ].map((payload) => ({ ...payload, rel: `${path.relative(root, payload.path)} (${payload.label})` }));

  printTop("Cemetery route payloads", cemeteryPayloads, 10);

  const heavyRoutePayloads = Object.entries(HEAVY_ROUTE_HTML_BUDGETS).flatMap(([route, budgetKey]) => {
    const htmlPath = path.join(outDir, route, "index.html");
    return existsSync(htmlPath)
      ? [{ route, budgetKey, rel: path.relative(root, htmlPath), size: combinedHtmlRawSize(route, htmlPath) }]
      : [];
  });
  printTop("Heavy route HTML", heavyRoutePayloads, 10);

  if (check) {
    const failures = [];
    failures.push(...proseScriptLeaks, ...missingEagerChunks);
    if (!existsSync(homeHtmlPath)) failures.push("homepage HTML is missing: out/index.html");
    const budgetedRoutes = [
      ...new Set([
        ...Object.keys(ROUTE_EAGER_JS_BUDGETS),
        ...Object.keys(HEAVY_ROUTE_HTML_BUDGETS),
        ...GATED_DETAIL_ROUTES,
        CEMETERY_ROUTE,
      ]),
    ];
    for (const route of budgetedRoutes) {
      if (!existsSync(path.join(outDir, route, "index.html"))) {
        failures.push(`/${route}/ expected budgeted HTML is missing: out/${route}/index.html`);
      }
    }
    if (!existsSync(cemeteryFlightPath)) {
      failures.push(`/${CEMETERY_ROUTE}/ expected RSC flight payload is missing: out/${CEMETERY_ROUTE}/index.txt`);
    }
    for (const route of missingDetailPageTxt) {
      failures.push(`/${route}/ expected __PAGE__.txt payload is missing: out/${route}/`);
    }
    console.log("\nDeploy gate (blocking)");
    checkCountBudget("total out files", allOutFiles.length, budgets.totalOutFiles, failures);
    const cssBundle = cssFiles.map((file) => readFileSync(file.path, "utf8")).join("\n");
    if (!cssBundle.includes(".xl\\:w-\\[10rem\\]")) {
      failures.push("compiled CSS is missing the desktop search width utility");
    }

    const referenceRows = [
      referenceDelta(
        "direct-upload file headroom",
        overallCapacity.headroomRatio * 100,
        MINIMUM_FILE_HEADROOM_RATIO * 100,
        { format: formatPercent, direction: "floor", enforcement: "advisory" },
      ),
      referenceDelta(
        "classic Zod HTML references",
        classicZodHtmlReferenceRatio * 100,
        MAX_CLASSIC_ZOD_HTML_REFERENCE_RATIO * 100,
        { format: formatPercent, enforcement: "advisory" },
      ),
      referenceDelta("total JS chunks", sum(jsFiles), budgets.totalJsBytes),
      referenceDelta(
        "largest JS chunk",
        jsFiles[0]?.size ?? 0,
        budgets.largestJsBytes,
        { responsible: jsFiles[0]?.rel ?? "largest JS chunk" },
      ),
      referenceDelta("total CSS chunks", sum(cssFiles), budgets.totalCssBytes),
      referenceDelta(
        "largest CSS chunk gzip",
        cssFilesWithGzip[0]?.gzipSize ?? 0,
        budgets.largestCssGzipBytes,
        { responsible: cssFilesWithGzip[0]?.rel ?? "largest CSS chunk gzip" },
      ),
      referenceDelta("total static media", sum(mediaFiles), budgets.totalStaticMediaBytes),
      referenceDelta(
        "largest HTML file",
        largestHtmlCombined?.size ?? 0,
        budgets.largestHtmlBytes,
        { responsible: largestHtmlCombined?.rel ?? "largest HTML file" },
      ),
      referenceDelta(
        "largest TXT/RSC helper",
        txtFiles[0]?.size ?? 0,
        budgets.largestTxtBytes,
        { responsible: txtFiles[0]?.rel ?? "largest TXT/RSC helper" },
      ),
      ...representativeDetails.map((detail) =>
        referenceDelta(
          `${detail.route} ${detail.kind}`,
          detail.size,
          heavyDetailRoutes.has(detail.route)
            ? detail.kind === "html" ? budgets.heavyDetailHtmlBytes : budgets.heavyDetailPageTxtBytes
            : detail.kind === "html" ? budgets.representativeDetailHtmlBytes : budgets.representativeDetailPageTxtBytes,
          { responsible: detail.rel },
        ),
      ),
      ...representativeDetailEagerJs.map((detail) =>
        referenceDelta(
          `${detail.route} eager JS gzip`,
          detail.size,
          budgets.representativeDetailEagerJsGzipBytes,
          { responsible: detail.rel },
        ),
      ),
      ...homePayloads.map((payload) =>
        referenceDelta(`home ${payload.label}`, payload.size, budgets[payload.budgetKey], { responsible: payload.rel }),
      ),
      ...routeEagerJs.map((payload) =>
        referenceDelta(`${payload.route} eager JS gzip`, payload.size, budgets[ROUTE_EAGER_JS_BUDGETS[payload.route]], {
          responsible: payload.rel,
        }),
      ),
      ...cemeteryPayloads.map((payload) =>
        referenceDelta(`${CEMETERY_ROUTE} ${payload.label}`, payload.size, budgets[payload.budgetKey], {
          responsible: payload.rel,
        }),
      ),
      ...heavyRoutePayloads.map((payload) =>
        referenceDelta(`${payload.route} html`, payload.size, budgets[payload.budgetKey], { responsible: payload.rel }),
      ),
    ];

    console.log("\nSize budget deltas");
    for (const row of referenceRows) {
      console.log(
        `${row.status === "OVER" ? "OVER" : "  ok"} ${row.label}: ${row.actual} / ${row.reference} `
          + `(${row.delta}; ${row.enforcement})`,
      );
      if (row.enforcement === "blocking" && row.status === "OVER") {
        failures.push(
          `${row.label} exceeds its byte ceiling (${row.actual} / ${row.reference}); responsible: ${row.responsible}`,
        );
      }
    }
    writeStepSummary(referenceRows, env);

    if (failures.length > 0) {
      console.error("\n[build-size] Deploy gate failures:");
      for (const failure of failures) {
        console.error(`- ${failure}`);
      }
      return 1;
    }
  }
  return 0;
}

function main() {
  const exitCode = runReportBuildSize();
  // Keep the success path a natural exit so piped stdout is never truncated.
  if (exitCode !== 0) process.exit(exitCode);
}

if (isDirectRun(import.meta.url, process.argv[1])) main();
