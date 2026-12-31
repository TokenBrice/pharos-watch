#!/usr/bin/env node
// Boundary waiver: curation-digest-expiry-lookahead. See docs/process/boundary-waivers.md.
/**
 * Human-readable weekly curation rollup. Prints a structured markdown
 * digest covering each editorial stream tracked by Pharos:
 *
 *   1. Active coin-notice health (expired deadlines, invalid dates,
 *      missing sources, and NOTICE_STALE_DAYS staleness)
 *   2. oneLiner coverage (binary: 100% expected)
 *   3. mechanismArchetype coverage in the top-segment cohort
 *   4. proofOfReserves.attestorTier coverage (independent-audit cohort)
 *   5. AI summary staleness (>180 days for active coins)
 *   6. Annotation queue health (generation freshness and collection status)
 *      and the tracked editorial/yield review ledgers
 *   7. Dated-review expiry lookahead (14 days, across all dated registries)
 *
 * Pure stdout by default. With --execute (legacy --write) the digest is also archived to
 * `agents/curation-digest-<date>.md`.
 *
 * Standalone command (`npm run digest:curation`). NOT part of CI. The
 * scheduled full test suite enforces the editorial floors; the digest is the
 * human rollup read on a calendar cadence.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolveChainMaturityAdmissionsAt } from "../../shared/data/safety-score-v9/chain-maturity-reviews-v1.ts";
import { isValidIsoDateOnly, parseIsoDateOrUtcInstantSec } from "../../shared/types/date-primitives.ts";
import { LIVE_RESERVE_ADAPTER_METADATA } from "../../shared/lib/live-reserve-adapter-metadata.ts";
import { REVIEW_LEDGER_STATUSES, parseReviewLedger } from "../../shared/types/review-ledgers.ts";
import { REDEMPTION_BACKSTOP_CONFIGS } from "../../shared/lib/redemption-backstop-configs/index.ts";
import { PHYSICAL_TO_USD_EXIT_POLICY } from "../../shared/lib/exit-route-scoring.ts";
import { SAME_NOTIONAL_EXIT_OBSERVATION_FRESHNESS_POLICY } from "../../shared/lib/redemption-backstop-scoring.ts";
import { NOTICE_STALE_DAYS } from "../../shared/lib/coin-state.ts";
import { DEX_COVERAGE_WAIVERS } from "../../shared/lib/dex-deployment-coverage.ts";
import {
  VENUE_RISK_SCORE_MAX_AGE_DAYS,
  YIELD_RISK_CONFIG,
  findStaleVenueRiskScores,
} from "../../shared/lib/yield-source-risk-registry.ts";
import {
  REVIEWED_CHAIN_TVL_DISPOSITIONS,
  REVIEWED_SOURCE_FAMILY_REBASELINES,
} from "../../worker/src/cron/dex-liquidity/orchestrator-drift.ts";
import { REVIEWED_CHAIN_SUPPLY_COLLAPSES } from "../../worker/src/cron/sync-stablecoins/chain-dropout-seed.ts";
import {
  DEPEG_BLIND_EVENT_REVIEWS,
  DEPEG_NO_PARITY_QUOTE_REVIEWS,
} from "../../worker/src/lib/canary-checks-depeg.ts";
import { PRICING_PROVIDER_KNOWN_OUTAGES } from "../../worker/src/lib/canary-checks-pricing.ts";
import { DL_CONTRACT_QUOTE_EXCLUSIONS } from "../../worker/src/lib/defillama-contract-quote-exclusions.ts";
import { RESERVE_FEED_REVIEWS } from "../../worker/src/lib/reserve-feed-reviews.ts";
import {
  PSI_HISTORICAL_PRICE_GAP_REVIEWS,
  STABLECOIN_MARKET_HOURS_CALENDARS,
  STABLECOIN_PRICE_GAP_REVIEWS,
  STABLECOIN_PUBLICATION_WAIVERS,
} from "../../worker/src/lib/stablecoin-publication-reviews.ts";
import {
  REVIEWED_SUPPLY_CARRIES,
  REVIEWED_SUPPLY_VALUE_REBASELINES,
} from "../../worker/src/lib/supply-integrity.ts";
import { YIELD_ADAPTER_LIFECYCLE } from "../../worker/src/lib/yield-config/yield-config-rate-sources.ts";
import { YIELD_OPPORTUNITY_EXCLUSIONS } from "../../worker/src/lib/yield-config/yield-opportunity-exclusions.ts";
import { REVIEWED_CHART_BUCKET_REBASELINES } from "../../worker/src/lib/stablecoin-charts-continuity.ts";
import { MANUAL_OPERATOR_SCRIPTS } from "../ci/check-script-entrypoints.ts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { V9_REVIEW_REGISTRY_DISPOSITIONS } from "../lib/curation-expiry-dispositions.ts";
import { ONE_SHOT_BACKFILL_RETENTION } from "../lib/one-shot-backfill-retention.mts";
import { REGISTRY_DRIFT_ACCEPTED } from "../lib/registry-drift-accepted.ts";
import { DEBT_MODULES } from "../lib/unused-code-allowlist.mts";

const usage = "Usage: npm run digest:curation -- [--json] [--execute | --write] (archive Markdown locally)";
export const TRACKER_QUERY = "is:issue is:open label:ops:tracker";

const ROOT = process.cwd();
const COINS_FILE = resolve(ROOT, "shared/data/stablecoins/coins.generated.json");
const SUMMARIES_FILE = resolve(ROOT, "data/ai-summaries.json");
const BASELINE_FILE = resolve(ROOT, "scripts/lib/curation-baseline-caps.json");
const CANDIDATES_FILE = resolve(ROOT, "agents/annotation-candidates.md");
const CANDIDATES_SNAPSHOT_FILE = resolve(ROOT, "agents/annotation-candidates.json");
export const REVIEW_LEDGERS = {
  annotations: { source: "shared/data/annotations/review-ledger.json", ownerSkill: "annotations-refresh" },
  yield: { source: "shared/data/yield/review-ledger.json", ownerSkill: "yield-coverage-audit-drain" },
};
const CURATED_ANNOTATIONS_DIR = resolve(ROOT, "shared/data/annotations/coins");

const DAY_MS = 24 * 60 * 60 * 1000;
const AI_SUMMARY_STALENESS_DAYS = 180;
const QUEUE_WARN_ROW_THRESHOLD = 30;
const QUEUE_WARN_AGE_DAYS = 60;
const ANNOTATION_STALE_YEARS = 2;
const QUARTERLY_HAND_CHECK_DAYS = 90;
// The producer runs weekly (Tuesday cron in curation-weekly.yml);
// one extra day absorbs a late run before the queue counts as stale.
const QUEUE_FRESHNESS_BUDGET_DAYS = 8;
export const EXPIRY_LOOKAHEAD_DAYS = 14;
// Per-bucket bullet cap so a staleness wave cannot push later digest sections
// past the workflow's 180-line excerpt.
const MAX_NOTICE_HEALTH_ROWS = 10;

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readTextOrEmpty(path) {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8");
}

function status(coin) {
  return coin.status ?? "active";
}

function isActiveOrPreLaunch(coin) {
  const s = status(coin);
  return s === "active" || s === "pre-launch";
}

function isVariant(coin) {
  return typeof coin.variantOf === "string" && coin.variantOf.length > 0;
}

export function analyzeOneLiner(coins) {
  const inScope = coins.filter(isActiveOrPreLaunch);
  const missing = inScope
    .filter((c) => !c.oneLiner || String(c.oneLiner).trim() === "")
    .map((c) => c.id)
    .sort();
  return { total: inScope.length, missing };
}

export function analyzeArchetype(coins, baseline) {
  const byId = new Map(coins.map((c) => [c.id, c]));
  const tracked = [];
  let variants = 0;
  let frozen = 0;
  const unknown = [];
  for (const id of baseline.topByRank) {
    const coin = byId.get(id);
    if (!coin) {
      unknown.push(id);
      continue;
    }
    if (status(coin) === "frozen") {
      frozen += 1;
      continue;
    }
    if (isVariant(coin)) {
      variants += 1;
      continue;
    }
    tracked.push(coin);
  }
  const missing = tracked
    .filter((c) => !c.mechanismArchetype)
    .map((c) => c.id)
    .sort();
  return {
    segment: baseline.segmentLabel,
    segmentTotal: baseline.topByRank.length,
    tracked: tracked.length,
    variants,
    frozen,
    unknown,
    missing,
  };
}

export function analyzeAttestorTier(coins) {
  const auditCoins = coins.filter((c) => c.proofOfReserves && c.proofOfReserves.type === "independent-audit");
  const missing = auditCoins
    .filter((c) => !c.proofOfReserves || !c.proofOfReserves.attestorTier)
    .map((c) => c.id)
    .sort();
  return { total: auditCoins.length, missing };
}

function daysBetween(aIso, bIso) {
  const a = Date.parse(`${aIso}T00:00:00Z`);
  const b = Date.parse(`${bIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / (1000 * 60 * 60 * 24));
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function analyzeSummaryStaleness(coins, summaries) {
  const today = todayIso();
  const stale = [];
  const missing = [];
  for (const coin of coins) {
    if (status(coin) !== "active") continue;
    const entry = summaries[coin.id];
    if (!entry || typeof entry.text !== "string" || entry.text.trim() === "") {
      missing.push(coin.id);
      continue;
    }
    const updated = typeof entry.updatedAt === "string" ? entry.updatedAt : "";
    const age = updated ? daysBetween(updated, today) : null;
    if (age == null || age > AI_SUMMARY_STALENESS_DAYS) {
      const hasNotice = Array.isArray(coin.notices) && coin.notices.length > 0;
      const hasFrozenObit = typeof coin.frozenAt === "string";
      stale.push({
        id: coin.id,
        ageDays: age,
        lastUpdate: updated || "(unknown)",
        flag: hasNotice
          ? "has notices — refresh likely warranted"
          : hasFrozenObit
            ? "frozen — past-tense refresh due"
            : "",
      });
    }
  }
  stale.sort((a, b) => (b.ageDays ?? Number.POSITIVE_INFINITY) - (a.ageDays ?? Number.POSITIVE_INFINITY));
  missing.sort();
  return { stale, missing };
}

function readCuratedAnnotationTimestamps() {
  const timestamps = [];
  if (!existsSync(CURATED_ANNOTATIONS_DIR)) return timestamps;
  const files = readdirSync(CURATED_ANNOTATIONS_DIR)
    .filter((fileName) => fileName.endsWith(".json"))
    .sort();
  for (const fileName of files) {
    const entries = readJson(resolve(CURATED_ANNOTATIONS_DIR, fileName));
    if (!Array.isArray(entries)) {
      throw new Error(`Curated annotation source is not an array: ${fileName}`);
    }
    for (const [index, entry] of entries.entries()) {
      const date = entry && typeof entry.date === "string" ? entry.date : "";
      const iso = date.length === 10 ? `${date}T00:00:00.000Z` : date;
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) {
        throw new Error(`Invalid curated annotation date: ${fileName}[${index}]`);
      }
      timestamps.push(ts);
    }
  }
  return timestamps;
}

/**
 * Generation stamp and collection status of the gitignored queue snapshot.
 * Freshness is never inferred from the markdown or a file mtime.
 */
export function readQueueGeneration(path = CANDIDATES_SNAPSHOT_FILE) {
  if (!existsSync(path)) return { generatedAt: null, reason: "`agents/annotation-candidates.json` missing" };
  let snapshot;
  try {
    snapshot = readJson(path);
  } catch {
    return { generatedAt: null, reason: "`agents/annotation-candidates.json` is not valid JSON" };
  }
  const generatedAtMs = typeof snapshot?.generatedAt === "string" ? Date.parse(snapshot.generatedAt) : Number.NaN;
  if (!Number.isFinite(generatedAtMs)) return { generatedAt: null, reason: "snapshot generatedAt missing or invalid" };
  // Older replays stamped the time of the merge. Bound freshness by the
  // latest actual window for each contributing source.
  if (snapshot.coverage != null && !Array.isArray(snapshot.coverage)) return { generatedAt: null, reason: "invalid coverage" };
  const latest = new Map();
  for (const window of snapshot.coverage ?? []) {
    const until = typeof window?.until === "string" ? Date.parse(window.until) : NaN;
    if (!Number.isFinite(until) || until > generatedAtMs || typeof window.source !== "string" || !window.source) {
      return { generatedAt: null, reason: "invalid collection window" };
    }
    latest.set(window.source, Math.max(latest.get(window.source) ?? -Infinity, until));
  }
  const collection = snapshot.collection;
  return {
    generatedAt: snapshot.generatedAt,
    generatedAtMs,
    collectedAtMs: Math.min(generatedAtMs, ...latest.values()),
    collection: collection?.status === "complete" || collection?.status === "degraded" ? collection.status : "unknown",
    unresolvedWindows: Array.isArray(collection?.unresolvedGaps) ? collection.unresolvedGaps.length : null,
    missingSources: Array.isArray(collection?.missingSources) ? collection.missingSources.length : null,
  };
}

export function analyzeAnnotationQueue(queueText, curatedTimestamps, generation, nowMs = Date.now()) {
  const lines = queueText.split(/\r?\n/);
  let rowCount = 0;
  let oldestDate = null;
  const dateHeaderRe = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/;
  let activeDate = null;
  for (const line of lines) {
    const header = dateHeaderRe.exec(line);
    if (header) {
      activeDate = header[1];
      if (oldestDate == null || activeDate < oldestDate) oldestDate = activeDate;
      continue;
    }
    if (line.startsWith("- ") && line.includes(" | ")) {
      rowCount += 1;
    }
  }

  const ts = curatedTimestamps;
  const cutoffMs = nowMs - ANNOTATION_STALE_YEARS * 365.25 * 24 * 60 * 60 * 1000;
  let staleCount = 0;
  for (const value of ts) if (value < cutoffMs) staleCount += 1;

  const warnings = [];
  if (rowCount > QUEUE_WARN_ROW_THRESHOLD) {
    warnings.push(`queue length ${rowCount} exceeds ${QUEUE_WARN_ROW_THRESHOLD}-row threshold`);
  }
  if (oldestDate) {
    const age = daysBetween(oldestDate, new Date(nowMs).toISOString().slice(0, 10));
    if (age != null && age > QUEUE_WARN_AGE_DAYS) {
      warnings.push(`oldest row is ${age} days old (>${QUEUE_WARN_AGE_DAYS}d)`);
    }
  }

  // A queue is OK only when its generation is fresh and every source window
  // was collected; otherwise its counts describe an unverified generation.
  const problems = [];
  const collectedAt = generation.collectedAtMs ?? generation.generatedAtMs;
  const stamp = collectedAt === generation.generatedAtMs ? generation.generatedAt : new Date(collectedAt).toISOString();
  const ageDays = generation.generatedAt ? Math.floor((nowMs - collectedAt) / DAY_MS) : null;
  if (!generation.generatedAt) {
    problems.push({ label: "UNKNOWN", detail: `generation unverifiable (${generation.reason})` });
  } else if (generation.generatedAtMs > nowMs) {
    problems.push({ label: "INVALID", detail: `generation ${generation.generatedAt} is in the future` });
  } else if (nowMs - collectedAt > QUEUE_FRESHNESS_BUDGET_DAYS * DAY_MS) {
    problems.push({ label: "STALE", detail: `generation ${stamp} is ${ageDays}d old (>${QUEUE_FRESHNESS_BUDGET_DAYS}d budget)` });
  }
  if (generation.generatedAt && generation.collection === "degraded") {
    problems.push({
      label: "DEGRADED",
      detail: `collection degraded (${generation.unresolvedWindows ?? "unknown"} unresolved window(s), ` +
        `${generation.missingSources ?? "unknown"} missing source(s)); missing pages are unreviewed coverage`,
    });
  } else if (generation.generatedAt && generation.collection === "unknown") {
    problems.push({ label: "UNKNOWN", detail: "collection status not recorded in the snapshot" });
  }

  return {
    queuePresent: queueText.length > 0,
    generatedAt: stamp,
    ageDays,
    collection: generation.collection ?? "unknown",
    problems,
    rowCount,
    oldestDate,
    annotationCount: ts.length,
    annotationsOlderThanYears: staleCount,
    warnings,
  };
}

function joinList(items, limit = 12) {
  if (items.length === 0) return "(none)";
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")}, +${items.length - limit} more`;
}

function renderHeader(quarterly) {
  const dueLine = quarterly.dueIn === null
    ? `Quarterly hand-check: last review ${quarterly.state} — ${quarterly.state === "unavailable"
      ? `\`${REVIEW_LEDGERS.annotations.source}\` is missing`
      : "record it with `npm run candidates:annotations -- --record-quarterly-review`"}.`
    : quarterly.dueIn <= 0
      ? `**Quarterly hand-check overdue by ${Math.abs(quarterly.dueIn)} days** (last review ${quarterly.lastReviewAt}).`
      : `Quarterly hand-check due in ~${quarterly.dueIn} days (last review ${quarterly.lastReviewAt}).`;
  return [
    `# Curation digest — ${todayIso()}`,
    "",
    "Generated by `npm run digest:curation`. Pharos editorial streams at a glance.",
    "",
    `Standing trackers: \`${TRACKER_QUERY}\` (legacy #945 and #1302).`,
    "",
    `_${dueLine}_`,
    "",
  ].join("\n");
}

function renderOneLiner(report) {
  const lines = [`## oneLiner coverage`, ""];
  if (report.missing.length === 0) {
    lines.push(`Status: **OK** — ${report.total}/${report.total} active/pre-launch coins have a oneLiner.`);
  } else {
    lines.push(
      `Status: **DRIFT** — ${report.total - report.missing.length}/${report.total} coverage; ${report.missing.length} missing.`,
    );
    lines.push(`Missing: ${joinList(report.missing)}`);
  }
  lines.push("");
  return lines.join("\n");
}

function renderArchetype(report) {
  const lines = [`## mechanismArchetype coverage (${report.segment})`, ""];
  const have = report.tracked - report.missing.length;
  const pct = report.tracked === 0 ? "0.0" : ((have / report.tracked) * 100).toFixed(1);
  lines.push(
    `Tracked non-variant coins in cohort: ${have}/${report.tracked} have an archetype (${pct}%); ${report.variants} variants and ${report.frozen} frozen excluded.`,
  );
  if (report.missing.length > 0) {
    lines.push(`Missing: ${joinList(report.missing)}`);
  }
  if (report.unknown.length > 0) {
    lines.push(
      `Baseline drift: ${report.unknown.length} baseline IDs missing from registry (${joinList(report.unknown)}). Refresh \`scripts/lib/curation-baseline-caps.json\`.`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function renderAttestor(report) {
  const lines = [`## proofOfReserves.attestorTier coverage`, ""];
  const have = report.total - report.missing.length;
  const pct = report.total === 0 ? "0.0" : ((have / report.total) * 100).toFixed(1);
  lines.push(`Independent-audit coins with attestorTier: ${have}/${report.total} (${pct}%).`);
  if (report.missing.length > 0) {
    lines.push(`Missing: ${joinList(report.missing)}`);
  }
  lines.push("");
  return lines.join("\n");
}

function renderSummary(report) {
  const lines = [`## AI summary staleness`, ""];
  lines.push(
    `Stale (>${AI_SUMMARY_STALENESS_DAYS}d since updatedAt) active summaries: ${report.stale.length}. Missing: ${report.missing.length}.`,
  );
  if (report.missing.length > 0) {
    lines.push(`Missing entries: ${joinList(report.missing)}`);
  }
  if (report.stale.length > 0) {
    lines.push("");
    lines.push("Top stale entries:");
    for (const row of report.stale.slice(0, 10)) {
      const tag = row.flag ? ` — ${row.flag}` : "";
      const age = row.ageDays == null ? "n/a" : `${row.ageDays}d`;
      lines.push(`- ${row.id} — last update ${row.lastUpdate} (${age})${tag}`);
    }
    if (report.stale.length > 10) {
      lines.push(`- …and ${report.stale.length - 10} more`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderQueueHealth(report) {
  const lines = [`## Annotation queue health`, ""];
  if (!report.queuePresent) {
    lines.push(
      "Status: **UNAVAILABLE** — queue file `agents/annotation-candidates.md` not present. Run `npm run candidates:annotations` to seed it.",
    );
    lines.push("");
    return lines.join("\n");
  }
  if (report.problems.length === 0) {
    lines.push(`Status: **OK** — generation ${report.generatedAt}, ${report.ageDays}d old (budget ${QUEUE_FRESHNESS_BUDGET_DAYS}d); collection complete.`);
  } else {
    const labels = [...new Set(report.problems.map((problem) => problem.label))].join(" + ");
    lines.push(`Status: **${labels}** — ${report.problems.map((problem) => problem.detail).join("; ")}. Counts below describe that generation.`);
  }
  lines.push(`Rows pending review: ${report.rowCount}`);
  lines.push(`Oldest dated row: ${report.oldestDate ?? "(none)"}`);
  lines.push(
    `Curated annotations on file: ${report.annotationCount} total; ${report.annotationsOlderThanYears} are older than ${ANNOTATION_STALE_YEARS} years (quarterly hand-check anchors).`,
  );
  if (report.warnings.length > 0) {
    for (const warn of report.warnings) {
      lines.push(`WARN: ${warn}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function parseExpiryMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value * 1000 : Number.NaN;
  return parseIsoDateOrUtcInstantSec(value) * 1000;
}

// Sidecars can contain several separately dated decisions on the same asset.
// Preserve the field path so a renewal can identify the exact decision.
function datedFields(value, id) {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    ["reviewBy", "expiresAt", "nextReviewAt"].includes(key)
      ? [{ id, expiresAt: child }]
      : datedFields(child, `${id}.${key}`));
}

/**
 * Entries of one review file. Execution reviews name their coin in `identity.assetId`, the others in `assetId`. A review
 * without either covers a whole model and always stays, and so does one whose coin the registry does not know.
 */
export function scoreReviewEntries(reviews, isInactive) {
  return reviews
    .filter((row) => !isInactive(row.assetId) && !isInactive(row.identity?.assetId))
    .flatMap((row) => datedFields(row, row.assetId ?? [row.identity?.assetId, row.modelId].filter(Boolean).join(":")));
}

function scoreRegistry(source, registry, ownerSkill, isInactive) {
  const { reviews } = readJson(new URL(`../../${source}`, import.meta.url));
  return { source, registry, ownerSkill, entries: scoreReviewEntries(reviews, isInactive) };
}

/** What a renewal must recalculate besides its date. */
const REDEMPTION_TERM_NOTES = {
  "busd0-usual": "recalculate settlementDelaySec as the time left from the new review to maturity (Usd0PP getEndTime() 1844335800, " +
    "2028-06-11T11:30Z); if maturity moved or passed, review the post-maturity route instead",
};

/**
 * The route's own review and its reviewed terms lapse separately. V9 admits both through the exact second at which they
 * reach the age limit (worker/src/lib/safety-score-v9/fact-set-exit.ts), so they expire one second later.
 */
export function buildRedemptionReviewRegistries(configs, isInactive) {
  const entriesOf = (reviewedAtOf, notes = {}) => Object.entries(configs).flatMap(([id, config]) => {
    const reviewedAt = reviewedAtOf(config);
    if (!reviewedAt || isInactive(id)) return [];
    const expiresAt = parseIsoDateOrUtcInstantSec(reviewedAt) + SAME_NOTIONAL_EXIT_OBSERVATION_FRESHNESS_POLICY.documentedTermsMaxAgeSec + 1;
    return [{ id, expiresAt, ...(notes[id] && { note: notes[id] }) }];
  });
  return [
    {
      registry: "Redemption route reviews (RedemptionBackstopConfig.reviewedAt)",
      ownerSkill: "safety-score-curation",
      entries: entriesOf((config) => config.reviewedAt),
    },
    {
      registry: "Redemption route terms (v9RouteReviewTerms.reviewedAt)",
      ownerSkill: "safety-score-curation",
      entries: entriesOf((config) => config.v9RouteReviewTerms?.reviewedAt, REDEMPTION_TERM_NOTES),
    },
  ];
}

export function buildDatedReviewRegistries(horizonMs, nowMs = Date.now(), coins = readJson(COINS_FILE)) {
  // Only an active coin is scored, so its evidence reviews are the only ones to renew. Listing reviews keep every status.
  const activeCoins = coins.filter((coin) => status(coin) === "active");
  const inactiveIds = new Set(coins.filter((coin) => status(coin) !== "active").map(({ id }) => id));
  const isInactive = (id) => inactiveIds.has(id);
  const venueReviews = [];
  const dependencyReviews = [];
  for (const { protocol, reviewedAt } of findStaleVenueRiskScores(horizonMs)) {
    const entries = Object.hasOwn(YIELD_RISK_CONFIG, protocol) ? venueReviews : dependencyReviews;
    const expiryMs = parseExpiryMs(reviewedAt) + (VENUE_RISK_SCORE_MAX_AGE_DAYS + 1) * DAY_MS;
    entries.push({ id: protocol, expiresAt: expiryMs / 1000 });
  }
  return [
    {
      sourceSymbol: "materializeReview",
      registry: "Chain-maturity reviews (CHAIN_MATURITY_REVIEWS_V1)",
      ownerSkill: "safety-score-curation",
      entries: resolveChainMaturityAdmissionsAt(Math.floor(nowMs / 1000)).reviews
        .filter((entry) => entry.state !== "failed" && entry.state !== "pending")
        .map((entry) => ({ id: entry.chainSlug, expiresAt: entry.nextReviewAt })),
    },
    {
      registry: "Stablecoin publication waivers (STABLECOIN_PUBLICATION_WAIVERS)",
      ownerSkill: "review-registry-renewal",
      entries: STABLECOIN_PUBLICATION_WAIVERS.map((entry) => ({ id: entry.stablecoinId, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Stablecoin price-gap reviews (STABLECOIN_PRICE_GAP_REVIEWS)",
      ownerSkill: "review-registry-renewal",
      entries: STABLECOIN_PRICE_GAP_REVIEWS.map((entry) => ({ id: entry.stablecoinId, expiresAt: entry.expiresAt })),
    },
    {
      registry: "DefiLlama contract-quote exclusions (DL_CONTRACT_QUOTE_EXCLUSIONS)",
      ownerSkill: "review-registry-renewal",
      entries: [...DL_CONTRACT_QUOTE_EXCLUSIONS].map(([id, { reviewBy }]) => ({ id, expiresAt: reviewBy })),
    },
    {
      registry: "PSI historical price-gap reviews (PSI_HISTORICAL_PRICE_GAP_REVIEWS)",
      ownerSkill: "review-registry-renewal",
      entries: PSI_HISTORICAL_PRICE_GAP_REVIEWS.map((entry) => ({ id: entry.stablecoinId, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Market-hours calendar reviews (STABLECOIN_MARKET_HOURS_CALENDARS)",
      ownerSkill: "review-registry-renewal",
      entries: STABLECOIN_MARKET_HOURS_CALENDARS.map((entry) => ({ id: entry.calendarId, expiresAt: entry.reviewDeadline })),
    },
    {
      registry: "Chart bucket re-baselines (REVIEWED_CHART_BUCKET_REBASELINES)",
      ownerSkill: "review-registry-renewal",
      entries: REVIEWED_CHART_BUCKET_REBASELINES.map((entry) => ({ id: entry.bucket, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Supply-integrity value re-baselines (REVIEWED_SUPPLY_VALUE_REBASELINES)",
      ownerSkill: "review-registry-renewal",
      entries: REVIEWED_SUPPLY_VALUE_REBASELINES.map((entry) => ({ id: entry.stablecoinId, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Supply-integrity carry reviews (REVIEWED_SUPPLY_CARRIES)",
      ownerSkill: "review-registry-renewal",
      entries: REVIEWED_SUPPLY_CARRIES.map((entry) => ({ id: entry.stablecoinId, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Chain-dropout omitted exclusions (REVIEWED_CHAIN_SUPPLY_COLLAPSES)",
      ownerSkill: "review-registry-renewal",
      entries: REVIEWED_CHAIN_SUPPLY_COLLAPSES
        .filter((entry) => entry.policy === "exclude-omitted")
        .map((entry) => ({ id: `${entry.assetId}:${entry.chainId}`, expiresAt: entry.excludeOmittedUntil })),
    },
    {
      registry: "Depeg canary no-parity-quote reviews (DEPEG_NO_PARITY_QUOTE_REVIEWS)",
      ownerSkill: "review-registry-renewal",
      entries: DEPEG_NO_PARITY_QUOTE_REVIEWS.map((entry) => ({ id: entry.stablecoinId, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Depeg canary blind-event reviews (DEPEG_BLIND_EVENT_REVIEWS)",
      ownerSkill: "review-registry-renewal",
      entries: DEPEG_BLIND_EVENT_REVIEWS.map((entry) => ({ id: `${entry.stablecoinId}#${entry.eventId}`, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Pricing provider known-outage reviews (PRICING_PROVIDER_KNOWN_OUTAGES)",
      ownerSkill: "review-registry-renewal",
      entries: PRICING_PROVIDER_KNOWN_OUTAGES.map((entry) => ({ id: `${entry.provider}:${entry.blockedStatuses.join("/")}`, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Commodity redemption reviews (physicalToUsd.reviewExpiresAt)",
      ownerSkill: "safety-score-curation",
      entries: Object.entries(REDEMPTION_BACKSTOP_CONFIGS).flatMap(([id, { physicalToUsd }]) => {
        if (!physicalToUsd || isInactive(id)) return [];
        // The V9 queue and scorer admit the controlling second inclusively.
        const lastAdmitted = Math.min(
          parseIsoDateOrUtcInstantSec(physicalToUsd.reviewExpiresAt),
          parseIsoDateOrUtcInstantSec(physicalToUsd.reviewedAt) + PHYSICAL_TO_USD_EXIT_POLICY.termsMaxAgeSec,
        );
        return [{ id, expiresAt: lastAdmitted + 1 }];
      }),
    },
    ...buildRedemptionReviewRegistries(REDEMPTION_BACKSTOP_CONFIGS, isInactive),
    {
      coinField: "liveReservesConfig.suspended",
      registry: "Suspended reserve feeds (liveReservesConfig.suspended.reviewBy)",
      ownerSkill: "review-registry-renewal",
      // Use the source catalog before runtime ingestion strips suspended configs.
      entries: coins.flatMap(({ id, liveReservesConfig }) => liveReservesConfig?.suspended?.reviewBy !== undefined
        ? [{ id, expiresAt: liveReservesConfig.suspended.reviewBy }] : []),
    },
    {
      registry: "Reserve-feed reviews (RESERVE_FEED_REVIEWS)",
      ownerSkill: "review-registry-renewal",
      entries: RESERVE_FEED_REVIEWS.map((entry) => ({ id: `${entry.stablecoinId}:${entry.adapterKey}`, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Yield venue-risk scores (YIELD_RISK_CONFIG)",
      ownerSkill: "yield-coverage-audit-drain",
      entries: venueReviews,
    },
    {
      registry: "Yield dependency-concentration reviews (YIELD_DEPENDENCY_CONCENTRATION)",
      ownerSkill: "yield-coverage-audit-drain",
      entries: dependencyReviews,
    },
    {
      registry: "DEX chain-TVL dispositions (REVIEWED_CHAIN_TVL_DISPOSITIONS)",
      ownerSkill: "review-registry-renewal",
      entries: REVIEWED_CHAIN_TVL_DISPOSITIONS.map((entry) => ({ id: entry.flag, expiresAt: entry.expiresAt })),
    },
    {
      registry: "DEX source-family rebaselines (REVIEWED_SOURCE_FAMILY_REBASELINES)",
      ownerSkill: "review-registry-renewal",
      entries: REVIEWED_SOURCE_FAMILY_REBASELINES.map((entry) => ({ id: entry.review.flag, expiresAt: entry.review.expiresAt })),
    },
    {
      registry: "DEX coverage waivers (DEX_COVERAGE_WAIVERS)",
      ownerSkill: "review-registry-renewal",
      entries: DEX_COVERAGE_WAIVERS.map((entry) => ({ id: `${entry.stablecoinId}:${entry.chain}`, expiresAt: entry.expiresAt })),
    },
    {
      registry: "Yield opportunity exclusions (YIELD_OPPORTUNITY_EXCLUSIONS)",
      ownerSkill: "yield-coverage-audit-drain",
      entries: YIELD_OPPORTUNITY_EXCLUSIONS.filter((entry) => entry.disposition === "temporary").map((entry) => ({
        id: entry.assetSources ? `${entry.projects[0]}:${entry.assetSources.stablecoinId}` : entry.projects.join(","),
        expiresAt: entry.nextReviewAt,
      })),
    },
    {
      registry: "Registry drift acceptances (REGISTRY_DRIFT_ACCEPTED)",
      ownerSkill: "review-registry-renewal",
      entries: REGISTRY_DRIFT_ACCEPTED.map((entry) => ({ id: `${entry.check}:${entry.key}`, expiresAt: entry.expiresAt })),
    },
    {
      sourceSymbol: "INTENTIONAL_GAP_REASONS_TYPED",
      registry: "Yield adapter lifecycle reviews (YIELD_ADAPTER_LIFECYCLE)",
      ownerSkill: "yield-coverage-audit-drain",
      entries: Object.entries(YIELD_ADAPTER_LIFECYCLE)
        .filter(([, entry]) => Boolean(entry.reason?.nextReviewAt))
        .map(([id, entry]) => ({ id, expiresAt: entry.reason.nextReviewAt })),
    },
    {
      registry: "Listing status reviews (Operator decision)",
      ownerSkill: "operator-review-brief",
      coinField: "listingStatusReview",
      entries: coins.flatMap((coin) => datedFields(coin.listingStatusReview, coin.id)),
    },
    {
      registry: "Mint authority reviews",
      ownerSkill: "mint-authority-research",
      coinField: "mintAuthority",
      entries: activeCoins.flatMap((coin) => datedFields(coin.mintAuthority, coin.id)),
    },
    {
      registry: "Bridge route risk reviews",
      ownerSkill: "safety-score-curation",
      coinField: "bridgeRouteRisk",
      entries: activeCoins.flatMap((coin) => datedFields(coin.bridgeRouteRisk, coin.id)),
    },
    {
      registry: "Staged live-reserve adapters (LIVE_RESERVE_ADAPTER_METADATA)",
      ownerSkill: "review-registry-renewal",
      entries: Object.entries(LIVE_RESERVE_ADAPTER_METADATA)
        .filter(([, descriptor]) => descriptor.provenance?.status === "staged")
        .map(([id, descriptor]) => ({
          id,
          expiresAt: descriptor.provenance?.nextReview ?? null,
          missingDateLabel: descriptor.provenance?.nextReview ? undefined : "missing nextReview date",
        })),
    },
    {
      registry: "One-shot backfill retention (ONE_SHOT_BACKFILL_RETENTION)",
      ownerSkill: "review-registry-renewal",
      entries: Object.entries(ONE_SHOT_BACKFILL_RETENTION)
        .flatMap(([id, entry]) => typeof entry.retention === "object"
          ? [{ id: `${id} (#${entry.retention.issue})`, expiresAt: entry.retention.retireBy }]
          : []),
    },
    {
      registry: "Manual operator scripts (MANUAL_OPERATOR_SCRIPTS)",
      ownerSkill: "review-registry-renewal",
      entries: Object.entries(MANUAL_OPERATOR_SCRIPTS)
        .flatMap(([id, meta]) => "reviewBy" in meta ? [{ id, expiresAt: meta.reviewBy }] : []),
    },
    {
      registry: "Unused-code debt modules (DEBT_MODULES)",
      ownerSkill: "review-registry-renewal",
      entries: Object.entries(DEBT_MODULES)
        .flatMap(([id, meta]) => "reviewBy" in meta ? [{ id, expiresAt: meta.reviewBy }] : []),
    },
    ...V9_REVIEW_REGISTRY_DISPOSITIONS.map(({ source, registryLabel, ownerSkill, disposition }) =>
      disposition === "active"
        ? scoreRegistry(source, registryLabel, ownerSkill, isInactive)
        : { source, registry: registryLabel, ownerSkill, disposition, entries: [] }),
  ];
}

/**
 * @param {readonly { registry: string; ownerSkill?: string; entries: readonly { id: string; expiresAt: string | number | null | undefined; missingDateLabel?: string; note?: string }[] }[]} registries
 * @param {number} [nowMs]
 * @param {number} [lookaheadDays]
 */
export function analyzeDatedReviewExpiries(registries, nowMs = Date.now(), lookaheadDays = EXPIRY_LOOKAHEAD_DAYS) {
  const horizonMs = nowMs + lookaheadDays * DAY_MS;
  const horizonDate = new Date(horizonMs).toISOString().slice(0, 10);
  const groups = [];
  let totalEntries = 0;
  let totalExpired = 0;
  let totalInvalid = 0;
  let totalMissingDate = 0;

  for (const { registry, ownerSkill, entries } of registries) {
    const items = [];
    for (const entry of entries) {
      if (entry.expiresAt == null && entry.missingDateLabel) {
        items.push({
          id: entry.id,
          expiryDate: "(missing)",
          expiryMs: Number.NEGATIVE_INFINITY,
          expired: false,
          invalid: false,
          missingDateLabel: entry.missingDateLabel,
          daysDelta: null,
        });
        totalMissingDate += 1;
        continue;
      }
      const expiryMs = parseExpiryMs(entry.expiresAt);
      if (!Number.isFinite(expiryMs)) {
        items.push({
          id: entry.id,
          expiryDate: "(invalid)",
          expiryMs: Number.NEGATIVE_INFINITY,
          expired: false,
          invalid: true,
          daysDelta: null,
        });
        totalInvalid += 1;
        continue;
      }
      if (expiryMs > horizonMs) continue;
      const deltaMs = expiryMs - nowMs;
      const expired = deltaMs <= 0;
      const daysDelta = expired
        ? Math.floor(-deltaMs / DAY_MS)
        : Math.ceil(deltaMs / DAY_MS);
      if (expired) totalExpired += 1;
      items.push({
        id: entry.id,
        expiryDate: new Date(expiryMs).toISOString().slice(0, 10),
        expiryMs,
        expired,
        invalid: false,
        daysDelta,
        ...(entry.note && { note: entry.note }),
      });
    }
    if (items.length === 0) continue;
    items.sort((a, b) => a.expiryMs - b.expiryMs || a.id.localeCompare(b.id));
    totalEntries += items.length;
    groups.push({ registry, ownerSkill, items });
  }

  return {
    lookaheadDays,
    horizonDate,
    totalRegistries: registries.length,
    totalEntries,
    totalExpired,
    totalInvalid,
    totalMissingDate,
    groups,
  };
}

/**
 * @param {number} [nowMs]
 * @param {number} [lookaheadDays]
 */
export function collectDatedReviewExpiries(nowMs = Date.now(), lookaheadDays = EXPIRY_LOOKAHEAD_DAYS, coins = readJson(COINS_FILE)) {
  const horizonMs = nowMs + lookaheadDays * DAY_MS;
  return analyzeDatedReviewExpiries(buildDatedReviewRegistries(horizonMs, nowMs, coins), nowMs, lookaheadDays);
}

/**
 * @param {ReturnType<typeof analyzeDatedReviewExpiries>} report
 */
export function renderDatedReviewExpiries(report) {
  const lines = [`## Dated-review expiry lookahead (${report.lookaheadDays}d)`, ""];
  if (report.groups.length === 0) {
    lines.push(
      `Status: **OK** — 0 dated review entries expiring on or before ${report.horizonDate} across ${report.totalRegistries} registries.`,
    );
    lines.push("");
    return lines.join("\n");
  }
  const summaryParts = [
    `${report.totalEntries} ${report.totalEntries === 1 ? "entry" : "entries"} across ${report.groups.length} of ${report.totalRegistries} registries`,
  ];
  if (report.totalExpired > 0) summaryParts.push(`${report.totalExpired} already expired`);
  if (report.totalMissingDate > 0) summaryParts.push(`${report.totalMissingDate} missing review date`);
  if (report.totalInvalid > 0) summaryParts.push(`${report.totalInvalid} invalid date`);
  lines.push(`Expiring on or before ${report.horizonDate}: ${summaryParts.join("; ")}.`);
  lines.push("");
  for (const group of report.groups) {
    if (group.ownerSkill) lines.push(`- ${group.registry} — ${group.items.length} (${group.ownerSkill})`);
  }
  lines.push("");
  for (const group of report.groups) {
    lines.push(`### ${group.registry}${group.ownerSkill ? ` — ${group.ownerSkill}` : ""}`);
    for (const item of group.items) {
      const statusTag = item.missingDateLabel
        ? item.missingDateLabel
        : item.invalid
          ? "invalid date"
          : item.expired
            ? (item.daysDelta === 0 ? "expired today" : `expired ${item.daysDelta}d ago`)
            : `in ${item.daysDelta}d`;
      lines.push(`- ${item.id} — ${item.expiryDate} (${statusTag})${item.note ? ` — ${item.note}` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** A paused notice reads its own budget before its type's (coin-state.ts). */
function noticeStaleBudget(notice) {
  if (notice.kind === "paused") return { budget: "paused", days: NOTICE_STALE_DAYS.paused };
  if (notice.type === "danger") return { budget: "danger", days: NOTICE_STALE_DAYS.danger };
  if (notice.type === "warning") return { budget: "warning", days: NOTICE_STALE_DAYS.warning };
  return { budget: "info", days: NOTICE_STALE_DAYS.info };
}

const byCoinTitle = (a, b) => a.coinId.localeCompare(b.coinId) || a.title.localeCompare(b.title);

/**
 * Active coin notices due for curation, by UTC calendar day: deadlines
 * already past (the deadline day itself stays actionable), missing or
 * unparseable dates, missing sources, and `asOf` older than the
 * NOTICE_STALE_DAYS budget (history notices are exempt from age only).
 */
export function analyzeNoticeHealth(coins, nowMs = Date.now()) {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const report = { today, totalNotices: 0, expiredDeadlines: [], invalidDates: [], missingSources: [], stale: [] };
  for (const coin of coins) {
    if (status(coin) !== "active" || !Array.isArray(coin.notices)) continue;
    for (const notice of coin.notices) {
      report.totalNotices += 1;
      const row = { coinId: coin.id, title: String(notice?.title ?? ""), kind: notice?.kind };
      const asOfValid = isValidIsoDateOnly(notice?.asOf);
      if (!asOfValid) report.invalidDates.push({ ...row, field: "asOf", value: notice?.asOf ?? null });
      const deadlineRequired = notice?.kind === "deadline";
      const hasDeadline = deadlineRequired || (notice?.kind === "paused" && notice.deadline !== undefined);
      if (hasDeadline && !isValidIsoDateOnly(notice.deadline)) {
        report.invalidDates.push({ ...row, field: "deadline", value: notice.deadline ?? null });
      } else if (hasDeadline && notice.deadline < today) {
        report.expiredDeadlines.push({ ...row, deadline: notice.deadline, daysAgo: daysBetween(notice.deadline, today) });
      }
      if (!Array.isArray(notice?.sources) || notice.sources.length === 0) report.missingSources.push(row);
      if (!asOfValid || notice.kind === "history") continue;
      const ageDays = daysBetween(notice.asOf, today);
      const { budget, days } = noticeStaleBudget(notice);
      if (ageDays > days) report.stale.push({ ...row, asOf: notice.asOf, ageDays, budget, budgetDays: days });
    }
  }
  report.expiredDeadlines.sort((a, b) => b.daysAgo - a.daysAgo || byCoinTitle(a, b));
  report.invalidDates.sort((a, b) => byCoinTitle(a, b) || a.field.localeCompare(b.field));
  report.missingSources.sort(byCoinTitle);
  report.stale.sort((a, b) => b.ageDays - a.ageDays || byCoinTitle(a, b));
  return report;
}

/**
 * @param {ReturnType<typeof analyzeNoticeHealth>} report
 */
export function renderNoticeHealth(report) {
  const lines = [`## Notice health`, ""];
  const counts = [
    [report.expiredDeadlines.length, "expired deadline"],
    [report.invalidDates.length, "invalid date"],
    [report.missingSources.length, "missing sources"],
    [report.stale.length, "stale"],
  ].filter(([count]) => count > 0);
  if (counts.length === 0) {
    lines.push(`Status: **OK** — ${report.totalNotices} active notices dated, sourced, and within their staleness budgets as of ${report.today}.`);
    lines.push("");
    return lines.join("\n");
  }
  lines.push(`Status: **DRIFT** — ${report.totalNotices} active notices as of ${report.today}: ${counts.map(([count, label]) => `${count} ${label}`).join("; ")}.`);
  lines.push("");
  const label = (row) => `- ${row.coinId} — "${row.title}"`;
  const pushRows = (rows, detail) => {
    for (const row of rows.slice(0, MAX_NOTICE_HEALTH_ROWS)) lines.push(`${label(row)} (${detail(row)})`);
    const omitted = rows.slice(MAX_NOTICE_HEALTH_ROWS);
    if (omitted.length === 0) return;
    const pausedIds = new Set(omitted.filter((row) => row.kind === "paused").map((row) => row.coinId));
    const suffix = pausedIds.size ? ` (paused: ${[...pausedIds].join(", ")})` : "";
    lines.push(`- ...and ${omitted.length} more${suffix}`);
  };
  pushRows(report.expiredDeadlines, (row) => `deadline ${row.deadline}, expired ${row.daysAgo}d ago`);
  pushRows(report.invalidDates, (row) => `${row.field} ${row.value == null ? "missing" : `invalid: ${JSON.stringify(row.value)}`}`);
  pushRows(report.missingSources, () => "no sources");
  pushRows(report.stale, (row) => `asOf ${row.asOf}, ${row.ageDays}d > ${row.budgetDays}d ${row.budget} budget`);
  lines.push("");
  return lines.join("\n");
}

/** Tracked ledgers by domain; a missing file is unavailable and an invalid one throws. */
function readReviewLedgers() {
  return Object.fromEntries(Object.entries(REVIEW_LEDGERS).map(([domain, { source: path }]) => {
    const absolute = resolve(ROOT, path);
    return [domain, existsSync(absolute) ? parseReviewLedger(readJson(absolute), domain) : null];
  }));
}

/**
 * The quarterly hand-check ("review top-50-by-mcap coins for annotations
 * older than 24 months every ~90 days") is anchored only to the reviewer-
 * recorded `lastQuarterlyReviewAt`. New annotation events are not reviews.
 */
export function quarterlyDueIn(ledger, nowMs = Date.now()) {
  if (!ledger) return { state: "unavailable", dueIn: null, lastReviewAt: null };
  if (ledger.lastQuarterlyReviewAt === null) return { state: "unknown", dueIn: null, lastReviewAt: null };
  const elapsed = Math.floor((nowMs - parseIsoDateOrUtcInstantSec(ledger.lastQuarterlyReviewAt) * 1000) / DAY_MS);
  return { state: "recorded", dueIn: QUARTERLY_HAND_CHECK_DAYS - elapsed, lastReviewAt: ledger.lastQuarterlyReviewAt };
}

export function renderReviewLedgers(ledgers) {
  const lines = ["## Review ledgers", ""];
  for (const [domain, { source: path, ownerSkill }] of Object.entries(REVIEW_LEDGERS)) {
    const ledger = ledgers[domain];
    if (!ledger) {
      lines.push(`- ${domain}: unavailable (\`${path}\` missing, ${ownerSkill})`);
      continue;
    }
    const entries = Object.values(ledger.entries);
    const counts = REVIEW_LEDGER_STATUSES.map((status) => `${status} ${entries.filter((entry) => entry.status === status).length}`);
    lines.push(`- ${domain}: ${entries.length} decisions (${counts.join(", ")}); last quarterly review ${ledger.lastQuarterlyReviewAt ?? "unknown"} (${ownerSkill}).`);
  }
  lines.push("");
  return lines.join("\n");
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/** Report-only size visibility for top tracked directories (up to 2 levels deep). */
export function measureTrackedDirectorySizes(root = ROOT, topN = 10) {
  let tracked = "";
  try {
    tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    const reason = stderr || (error instanceof Error ? error.message : String(error));
    return { available: false, reason, totalBytes: 0, totalFiles: 0, directories: [] };
  }
  const buckets = new Map();
  let totalBytes = 0;
  let totalFiles = 0;
  for (const relPath of tracked.split("\0")) {
    if (!relPath) continue;
    const stat = statSync(resolve(root, relPath), { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const parts = relPath.split("/");
    const dir = parts.length <= 1 ? "(root)" : parts.slice(0, Math.min(2, parts.length - 1)).join("/");
    const current = buckets.get(dir) ?? { dir, bytes: 0, files: 0 };
    current.bytes += stat.size;
    current.files += 1;
    buckets.set(dir, current);
    totalBytes += stat.size;
    totalFiles += 1;
  }
  const directories = [...buckets.values()]
    .sort((a, b) => b.bytes - a.bytes || a.dir.localeCompare(b.dir))
    .slice(0, topN);
  return { available: true, totalBytes, totalFiles, directories };
}

export function renderTrackedDirectorySizes(report) {
  const lines = [`## Tracked directory sizes (top ${report.directories.length || 10})`, ""];
  if (!report.available) {
    const detail = report.reason ? ` (${report.reason})` : "";
    lines.push(`Status: **UNAVAILABLE** — git tracked file index unavailable in this working directory${detail}.`);
    lines.push("");
    return lines.join("\n");
  }
  lines.push(`Total tracked: ${formatBytes(report.totalBytes)} across ${report.totalFiles} files (report-only).`);
  lines.push("");
  lines.push("| Directory | Size | Files | Share |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const row of report.directories) {
    const share = report.totalBytes > 0 ? `${((row.bytes / report.totalBytes) * 100).toFixed(1)}%` : "0.0%";
    lines.push(`| \`${row.dir}\` | ${formatBytes(row.bytes)} | ${row.files} | ${share} |`);
  }
  lines.push("");
  return lines.join("\n");
}

function main() {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { write: { type: "boolean" }, execute: { type: "boolean" }, json: { type: "boolean" } },
    conflicts: [["execute", "write"]],
  });
  if (writeCliHelpIfRequested(values, usage)) return;

  const coins = readJson(COINS_FILE);
  const summaries = readJson(SUMMARIES_FILE);
  const baseline = readJson(BASELINE_FILE);
  const queueText = readTextOrEmpty(CANDIDATES_FILE);
  const curatedTimestamps = readCuratedAnnotationTimestamps();
  const ledgers = readReviewLedgers();

  const oneLiner = analyzeOneLiner(coins);
  const archetype = analyzeArchetype(coins, baseline);
  const attestor = analyzeAttestorTier(coins);
  const summary = analyzeSummaryStaleness(coins, summaries);
  const queue = analyzeAnnotationQueue(queueText, curatedTimestamps, readQueueGeneration());
  const expiries = collectDatedReviewExpiries(Date.now(), EXPIRY_LOOKAHEAD_DAYS, coins);
  const quarterly = quarterlyDueIn(ledgers.annotations);
  const noticeHealth = analyzeNoticeHealth(coins);
  const directorySizes = measureTrackedDirectorySizes();

  const out = [
    renderHeader(quarterly),
    renderNoticeHealth(noticeHealth),
    renderOneLiner(oneLiner),
    renderArchetype(archetype),
    renderAttestor(attestor),
    renderSummary(summary),
    renderQueueHealth(queue),
    renderReviewLedgers(ledgers),
    renderDatedReviewExpiries(expiries),
    renderTrackedDirectorySizes(directorySizes),
  ].join("\n");

  process.stdout.write(values.json ? JSON.stringify({
    trackerQuery: TRACKER_QUERY, quarterly, noticeHealth, oneLiner, archetype, attestor, summary, queue, ledgers, expiries, directorySizes,
  }) + "\n" : out);

  if (values.execute || values.write) {
    const outPath = resolve(ROOT, `agents/curation-digest-${todayIso()}.md`);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, out, "utf8");
    process.stderr.write(`\nArchived digest to ${outPath}\n`);
  }
}

runDirectCli(import.meta.url, main, { usage });
