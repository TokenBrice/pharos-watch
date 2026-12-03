import "server-only";

import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { numberValue } from "@shared/lib/type-guards";
import { buildHomepageHeroSnapshot, type HomepageHeroSnapshot } from "@shared/lib/homepage-hero-snapshot";
import { classifySupplyAmountCoverage, parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { z } from "zod";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { toSiteDataPath } from "@shared/lib/site-data-lane";
import { mintSiteSessionToken, SITE_SESSION_COOKIE_NAME } from "@shared/lib/site-session-token";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { getCacheRatioThresholds } from "@shared/lib/status-thresholds";
import { buildTotalMcapChartRows, TOTAL_MCAP_COHORT_IDS, TOTAL_MCAP_MAJOR_COHORT_HISTORY_DAYS } from "@shared/lib/total-mcap-chart";
import { StablecoinChartResponseSchema, SupplyHistoryResponseSchema } from "@shared/types/supply";
import { HomepageHistorySchema, type HomepageLaneMeta } from "@shared/types/homepage";
import type { SafetyGrade } from "@shared/types/report-card-grade";
import { CORE_AGGREGATE_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/aggregate-registry";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { admitSafetyScoresPreviewRows, buildSafetyScoresPreview } from "@/lib/safety-grade-snapshot";

interface TopStablecoinsDatasetRow {
  id?: unknown;
  pegType?: unknown;
  circulatingUsd?: unknown;
  supplyProvenance?: unknown;
  supplyUnavailableReason?: unknown;
}

interface TopStablecoinsDataset {
  _meta?: {
    asOfISO?: unknown;
  };
  rows?: TopStablecoinsDatasetRow[];
}

const TOP_STABLECOINS_DATASET = PUBLIC_DATASET_CURRENT_EXPORTS["top-stablecoins"] as TopStablecoinsDataset;

function asOfISO(): string | null {
  const value = TOP_STABLECOINS_DATASET._meta?.asOfISO;
  return typeof value === "string" && value ? value : null;
}

/** One row of the build-time Overview preview: dated supply rank plus the dated Safety grade, never a live price. */
export interface HomepageOverviewPreviewRow {
  id: string;
  name: string;
  symbol: string;
  supplyUsd: number;
  /** Null when the coin has no admitted rated grade in the Safety publication (or none was admitted). */
  grade: SafetyGrade | null;
  provisional: boolean;
}

/** Two clocks, never merged: supply from `top-stablecoins._meta.asOfISO`, grades from the Safety `publishedAtSec`. */
export interface HomepageOverviewPreview {
  rows: readonly HomepageOverviewPreviewRow[];
  /** Core members with an observed, non-partial supply amount: the rank denominator. */
  rankedCount: number;
  supplyAsOfISO: string;
  safetyPublishedAtSec: number | null;
}

/** Matches the live Overview page size and the homepage ItemList, so the handover keeps its row count. */
const HOMEPAGE_OVERVIEW_PREVIEW_ROWS = 20;

type PreviewIdentity = { id: string; name: string; symbol: string };

/**
 * Ranks the core cohort by the dated `top-stablecoins` supply. Unavailable or
 * partial-coverage amounts are not ranked (observed zero is); without a dated
 * export or a full page of ranked rows the preview is withheld (null).
 */
export function buildHomepageOverviewPreview(
  dataset: unknown,
  core: readonly PreviewIdentity[],
  safety: { grades: ReadonlyMap<string, { grade: SafetyGrade; provisional: boolean }>; publishedAtSec: number } | null,
): HomepageOverviewPreview | null {
  const { _meta, rows } = (dataset ?? {}) as TopStablecoinsDataset;
  const supplyAsOfISO = _meta?.asOfISO;
  if (typeof supplyAsOfISO !== "string" || !Number.isFinite(Date.parse(supplyAsOfISO)) || !Array.isArray(rows)) return null;
  const coreById = new Map(core.filter((coin) => !isTokenizedFundId(coin.id)).map((coin) => [coin.id, coin]));
  const seen = new Set<string>();
  const ranked: Array<{ coin: PreviewIdentity; supplyUsd: number }> = [];
  for (const row of rows) {
    if (typeof row.id !== "string") continue;
    // One row per asset is a publication invariant; never rank a partially reconciled export.
    if (seen.has(row.id)) return null;
    seen.add(row.id);
    const coin = coreById.get(row.id);
    const supplyUsd = numberValue(row.circulatingUsd);
    if (!coin || supplyUsd === null || supplyUsd < 0 || row.supplyUnavailableReason != null) continue;
    if (classifySupplyAmountCoverage(parseSupplyObservationProvenance(row.supplyProvenance).provenance) === "partial") continue;
    ranked.push({ coin, supplyUsd });
  }
  if (ranked.length < HOMEPAGE_OVERVIEW_PREVIEW_ROWS) return null;
  ranked.sort((a, b) => b.supplyUsd - a.supplyUsd || (a.coin.id < b.coin.id ? -1 : 1));
  return {
    rows: ranked.slice(0, HOMEPAGE_OVERVIEW_PREVIEW_ROWS).map(({ coin, supplyUsd }) => {
      const assessment = safety?.grades.get(coin.id);
      return {
        id: coin.id, name: coin.name, symbol: coin.symbol, supplyUsd,
        grade: assessment?.grade ?? null, provisional: assessment?.provisional ?? false,
      };
    }),
    rankedCount: ranked.length,
    supplyAsOfISO,
    safetyPublishedAtSec: safety?.publishedAtSec ?? null,
  };
}

/** Grades only from an admitted Safety publication; its bounded top-20 view is not the join set. */
function admittedSafetyGrades(): Parameters<typeof buildHomepageOverviewPreview>[2] {
  const dataset = PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"] as { rows?: unknown };
  const preview = buildSafetyScoresPreview(dataset, ACTIVE_STABLECOINS, Math.floor(Date.now() / 1000));
  if (!preview || !Array.isArray(dataset.rows)) return null;
  const admitted = admitSafetyScoresPreviewRows(dataset.rows, ACTIVE_STABLECOINS, preview.publicationCompleteness);
  if (admitted.unavailableReason) return null;
  return {
    grades: new Map(admitted.rows.map((row) => [row.id, { grade: row.grade, provisional: row.provisional }])),
    publishedAtSec: preview.publishedAtSec,
  };
}

export function getHomepageOverviewPreview(): HomepageOverviewPreview | null {
  return buildHomepageOverviewPreview(TOP_STABLECOINS_DATASET, CORE_AGGREGATE_ACTIVE_STABLECOINS, admittedSafetyGrades());
}

export async function getHomepageHeroSnapshot(): Promise<HomepageHeroSnapshot> {
  const rows = Array.isArray(TOP_STABLECOINS_DATASET.rows) ? TOP_STABLECOINS_DATASET.rows : [];
  const snapshot = buildHomepageHeroSnapshot(
    rows.flatMap((row) => {
      if (typeof row.id !== "string" || typeof row.pegType !== "string") return [];
      return [{
        id: row.id,
        pegType: row.pegType,
        circulatingUsd: numberValue(row.circulatingUsd),
        // Rows exported before provenance existed (or with malformed metadata) stay unknown: legacy, never partial.
        supplyCoverage: classifySupplyAmountCoverage(parseSupplyObservationProvenance(row.supplyProvenance).provenance),
      }];
    }),
    asOfISO(),
  );
  // Build-only acquisition: five existing transports, no new cron/upstream
  // fanout. Never seed their global query keys with this bounded view.
  const total = fetchDatedHistory(API_PATHS.stablecoinCharts(), "stablecoin-charts", API_FRESHNESS_MAX_AGE_SEC.stablecoinCharts, StablecoinChartResponseSchema);
  const cohorts = Object.values(TOTAL_MCAP_COHORT_IDS).map((id) =>
    fetchDatedHistory(API_PATHS.supplyHistory(id, TOTAL_MCAP_MAJOR_COHORT_HISTORY_DAYS), "supply-history", API_FRESHNESS_MAX_AGE_SEC.supplyHistory, SupplyHistoryResponseSchema));
  const [aggregate, usdt, usdc, usds, dai] = await Promise.all([total, ...cohorts] as const);
  if (aggregate.data && usdt && usdc && usds && dai) {
    snapshot.history = HomepageHistorySchema.parse({
      // A bounded recent preview retains every point and every gap in its window.
      rows: buildTotalMcapChartRows(aggregate.data, {
        usdtHistory: usdt.data, usdcHistory: usdc.data, usdsHistory: usds.data, daiHistory: dai.data,
      }).slice(-90),
      sources: { total: aggregate.meta, usdt: usdt.meta, usdc: usdc.meta, usds: usds.meta, dai: dai.meta },
    });
  }
  return snapshot;
}

async function fetchDatedHistory<T>(path: string, source: string, maxAgeSec: number, schema: z.ZodType<T>): Promise<{ data: T | null; meta: HomepageLaneMeta }> {
  const assessedAt = Math.floor(Date.now() / 1000);
  const ratios = getCacheRatioThresholds(source);
  const meta: HomepageLaneMeta = {
    source, updatedAt: null, ageSeconds: null, assessedAt,
    freshBudgetSec: maxAgeSec * ratios.degraded, degradedBudgetSec: maxAgeSec * ratios.stale,
    status: "unknown", reason: "dated-build-fallback", warning: null,
  };
  try {
    const key = process.env.SITE_SESSION_SIGNING_KEY;
    const token = key ? await mintSiteSessionToken({ key, kind: "automation", nowSec: assessedAt }) : null;
    const response = await fetch(new URL(toSiteDataPath(path)!, SITE_ORIGIN), {
      headers: { Origin: SITE_ORIGIN, ...(token ? { Cookie: `${SITE_SESSION_COOKIE_NAME}=${token}` } : {}) }, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) { await response.body?.cancel(); return { data: null, meta: { ...meta, reason: `source-http-${response.status}` } }; }
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) return { data: null, meta: { ...meta, reason: "invalid-source-payload" } };
    const timestamp = response.headers.get("X-Data-Updated-At");
    const updatedAt = timestamp !== null ? Number(timestamp) : NaN;
    if (Number.isFinite(updatedAt) && updatedAt > 0 && updatedAt <= assessedAt) {
      return { data: parsed.data, meta: { ...meta, updatedAt, ageSeconds: assessedAt - updatedAt, status: "stale" } };
    }
    return { data: parsed.data, meta: { ...meta, reason: "missing-generation" } };
  } catch {
    return { data: null, meta: { ...meta, reason: "source-read-failed" } };
  }
}
