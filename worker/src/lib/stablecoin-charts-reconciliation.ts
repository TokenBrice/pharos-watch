import { logWorkerEventArgs } from "./structured-log";
import { normalizeLegacyPegType } from "@shared/lib/peg-price-bounds";
import { pegTypeFromCurrency as canonicalPegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { CORE_AGGREGATE_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/aggregate-registry";
import { CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC } from "@shared/lib/stablecoins/aggregate-universe";
import {
  CORE_AGGREGATE_V1_MEMBER_IDS,
  getCoreAggregatePostCutoverEntrySec,
  getCoreAggregatePostCutoverExitSec,
} from "@shared/lib/stablecoins/aggregate-universe-v1";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { findAsOfSnapshot, MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC } from "@shared/lib/rate-series";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinChartPoint } from "@shared/types/supply";

export interface StructuralSupplementalChartConfig {
  id: string;
  pegType: string;
  activeFrom?: number;
  inactiveFrom?: number;
}

export interface SupplyHistoryChartRow {
  stablecoin_id: string;
  snapshot_date: number;
  circulating_usd: number;
}

const DEFILLAMA_CHART_ABSENT_LEGACY_IDS = new Set(["brz-transfero"]);
// DefiLlama charts these assets under its own stablecoin ids even though the
// registry entry carries no `llamaId`; an overlay would add them to DefiLlama's
// already-populated bucket twice. Reviewed exclusions, not inferred identities.
const DEFILLAMA_CHART_PRESENT_WITHOUT_LLAMA_ID = new Set([
  // DefiLlama stablecoin id 430, peggedUSD chart rows.
  "sofid-sofi",
]);
// DefiLlama added these assets to `stablecoincharts/all` on the dated UTC day
// without backfilling prior history, and their registry entries carry no
// `llamaId`. Retain the overlay before that UTC day and fence it from that day
// onward so neither pre-listing history is lost nor new chart points double-count.
const DEFILLAMA_2026_12_17_SEC = Date.UTC(2026, 11, 17) / 1000;
const DEFILLAMA_CHART_PRESENT_SINCE_WITHOUT_LLAMA_ID: Readonly<Record<string, number>> = {
  "brlv-crown": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 503 (peggedREAL)
  "idrt-rupiah-token": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 505 (peggedIDR)
  "zarp-zarp": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 506 (peggedZAR)
  "usg-tangent": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 507 (peggedUSD)
  "zaru-blocktower": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 508 (peggedZAR)
  "cngn-compliant-naira": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 509 (peggedNGN)
  "audx-aussie-dollar-token": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 510 (peggedAUD)
  "myrc-blox": DEFILLAMA_2026_12_17_SEC, // DefiLlama id 512 (peggedMYR)
};


function pegTypeFromCurrency(pegCurrency: string): string | null {
  // VAR/OTHER have no canonical peg-type key; the shared helper returns
  // undefined for them, so fall back to `pegged${currency}` to preserve the
  // historical bucketing behavior here.
  if (pegCurrency === "VAR" || pegCurrency === "OTHER") {
    return `pegged${pegCurrency}`;
  }
  return canonicalPegTypeFromCurrency(pegCurrency) ?? null;
}

function isStructuralSupplementalCandidate(meta: WorkerStablecoinMetaView): boolean {
  return Boolean(
    meta.detailProvider
    && meta.detailProvider !== "defillama"
    && (!meta.llamaId || DEFILLAMA_CHART_ABSENT_LEGACY_IDS.has(meta.id))
    && !DEFILLAMA_CHART_PRESENT_WITHOUT_LLAMA_ID.has(meta.id),
  );
}

function toStructuralSupplementalConfig(meta: WorkerStablecoinMetaView): StructuralSupplementalChartConfig | null {
  if (!isStructuralSupplementalCandidate(meta)) return null;
  const pegType = pegTypeFromCurrency(meta.flags.pegCurrency);
  if (!pegType) {
    // Skip rather than throw so a new peg currency can roll out without a
    // simultaneous worker code change crashing the Worker on startup.
    logWorkerEventArgs("lib", "warn",
      `[stablecoin-charts] skipping ${meta.id}: unsupported peg currency ${meta.flags.pegCurrency}`,
    );
    return null;
  }
  return { id: meta.id, pegType };
}

/**
 * Date-fenced structural supplemental chart overlays across the listing-policy v2
 * cutover: pre-cutover chart dates retain frozen v1 overlays so past history is not
 * restated, while cutover-and-later dates use current v2 core aggregate membership.
 */
export function buildDateFencedSupplementalChartConfigs(
  v1ActiveIds: ReadonlySet<string> = CORE_AGGREGATE_V1_MEMBER_IDS,
  v2ActiveCoins: readonly WorkerStablecoinMetaView[] = CORE_AGGREGATE_ACTIVE_STABLECOINS,
  trackedMetaById: ReadonlyMap<string, WorkerStablecoinMetaView> = TRACKED_META_BY_ID,
  cutoverSec: number = CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
): StructuralSupplementalChartConfig[] {
  const v2Ids = new Set(v2ActiveCoins.map((meta) => meta.id));
  const configs: StructuralSupplementalChartConfig[] = [];
  const seen = new Set<string>();

  const pushFenced = (config: StructuralSupplementalChartConfig): void => {
    const dlSince = DEFILLAMA_CHART_PRESENT_SINCE_WITHOUT_LLAMA_ID[config.id];
    const inactiveFrom = dlSince == null
      ? config.inactiveFrom
      : config.inactiveFrom == null
        ? dlSince
        : Math.min(config.inactiveFrom, dlSince);
    if (config.activeFrom != null && inactiveFrom != null && config.activeFrom >= inactiveFrom) return;
    configs.push(inactiveFrom == null ? config : { ...config, inactiveFrom });
  };

  for (const meta of v2ActiveCoins) {
    const base = toStructuralSupplementalConfig(meta);
    if (!base) continue;
    seen.add(meta.id);
    if (v1ActiveIds.has(meta.id)) {
      pushFenced(base);
    } else {
      const postCutoverEntrySec = getCoreAggregatePostCutoverEntrySec(meta.id);
      const activeFrom = postCutoverEntrySec != null && postCutoverEntrySec > cutoverSec
        ? postCutoverEntrySec
        : cutoverSec;
      pushFenced({ ...base, activeFrom });
    }
  }

  for (const id of v1ActiveIds) {
    if (seen.has(id) || v2Ids.has(id)) continue;
    const meta = trackedMetaById.get(id);
    if (!meta) continue;
    const base = toStructuralSupplementalConfig(meta);
    if (!base) continue;
    seen.add(id);
    const postCutoverExitSec = getCoreAggregatePostCutoverExitSec(id);
    const inactiveFrom = postCutoverExitSec != null && postCutoverExitSec > cutoverSec
      ? postCutoverExitSec
      : cutoverSec;
    pushFenced({ ...base, inactiveFrom });
  }

  return configs;
}

export const STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS: StructuralSupplementalChartConfig[] =
  buildDateFencedSupplementalChartConfigs();

function addBucketValue(target: Record<string, number | null>, pegType: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  const normalized = normalizeLegacyPegType(pegType);
  if (target[normalized] === null) return;
  target[normalized] = (target[normalized] ?? 0) + value;
}

export function mergeStructuralSupplementalHistoryIntoCharts(
  basePoints: StablecoinChartPoint[],
  rows: SupplyHistoryChartRow[],
  configs: readonly StructuralSupplementalChartConfig[] = STRUCTURAL_SUPPLEMENTAL_CHART_OVERLAYS,
): StablecoinChartPoint[] {
  if (basePoints.length === 0 || configs.length === 0) {
    return basePoints;
  }

  const configById = new Map(configs.map((config) => [config.id, config]));
  const rowsById = new Map<string, Array<{ date: number; circulatingUsd: number }>>();

  for (const row of rows) {
    const config = configById.get(row.stablecoin_id);
    if (
      !config ||
      !Number.isFinite(row.snapshot_date) ||
      row.snapshot_date <= 0 ||
      !Number.isFinite(row.circulating_usd) ||
      row.circulating_usd < 0
    ) continue;
    const series = rowsById.get(row.stablecoin_id) ?? [];
    series.push({ date: row.snapshot_date, circulatingUsd: row.circulating_usd });
    rowsById.set(row.stablecoin_id, series);
  }

  const state = configs.map((config) => ({
    pegType: config.pegType,
    activeFrom: config.activeFrom,
    inactiveFrom: config.inactiveFrom,
    series: (rowsById.get(config.id) ?? []).sort((left, right) => left.date - right.date),
  }));

  const orderedBase = [...basePoints].sort((left, right) => left.date - right.date);
  return orderedBase.map((point) => {
    const totals = { ...point.totalCirculatingUSD };

    for (const overlay of state) {
      if (overlay.activeFrom != null && point.date < overlay.activeFrom) continue;
      if (overlay.inactiveFrom != null && point.date >= overlay.inactiveFrom) continue;
      const snapshot = findAsOfSnapshot(
        overlay.series,
        point.date,
        (row) => row.date,
        MAX_SUPPLY_SNAPSHOT_DISTANCE_SEC,
      );
      // Supplemental archives extend the observed provider universe; an absent
      // overlay is not evidence that the provider's own bucket is unavailable.
      if (snapshot) addBucketValue(totals, overlay.pegType, snapshot.circulatingUsd);
    }

    return {
      ...point,
      totalCirculatingUSD: totals,
    };
  });
}

