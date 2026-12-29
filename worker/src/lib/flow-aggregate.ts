import { logWorkerEventArgs, logWorkerEvent } from "./structured-log";
import { getCache } from "./db-cache";
import { compactMintBurnPublication } from "./mint-burn-publication";
import { errorResponse, jsonResponse } from "./api-response";
import { computeGaugeScore, getGaugeBand } from "./mint-burn-scoring";
import { hasSupersededMintBurnAggregateScope } from "./mint-burn-published-gauge";
import { loadStablecoinsCache } from "./stablecoins-cache";
import type { StablecoinData } from "@shared/types/supply";
import { MINT_BURN_FTQ_DEPENDENCY_KEY, MintBurnFlowsResponseSchema } from "@shared/types/mint-burn";
import { resolveMintBurnValuation } from "@shared/lib/mint-burn-valuation";
import { sumMcapForTrackedChains, sumWindowStartSupplyForTrackedChains } from "./mint-burn-mcap-weighting";
import { buildFlightToQualityClassificationFromV9Snapshot } from "./flight-to-quality-classification";
import { isRecord } from "@shared/lib/type-guards";
import { formatElapsedSeconds } from "@shared/lib/format";
import type { ApiDependencyMeta } from "@pharos/contracts/api-meta";
import { tryParseJson } from "./json-parse";
import { loadActiveSafetyScoreIndex } from "./safety-score-index";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "./safety-score-v9/consumer-freshness";
import {
  aggregateFlowCacheKey,
  aggregateHourlyRowsByChain,
  buildHourlyFlowSeries,
  cachedFlowFallbackResponse,
  filterMintBurnReceiptClassifiedHours,
  finalizeMintBurnFlowResponse,
  mintBurnWindowCoverage,
  resolveFlowUpdatedAt,
} from "./mint-burn-flows-service";

import { DAY_SECONDS } from "@shared/lib/time-constants";
import { WORKER_ACTIVE_IDS as ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getPressureShiftState } from "@shared/lib/mint-burn-signals";
import {
  addMintBurnValuationTally,
  emptyMintBurnValuationTally,
  mintBurnSignedNetBound,
  provenNetFlowDirection24h,
  summarizeMintBurnValuation,
  type MintBurnValuationTally,
} from "@shared/lib/mint-burn-valuation";
import { addMintBurnClassificationTally, emptyMintBurnClassificationTally, summarizeMintBurnClassification,
  type MintBurnClassificationTally } from "@shared/lib/mint-burn-classification";
import { hasMintBurnClassificationReview } from "./mint-burn-classification";
import type { MintBurnClassification, MintBurnCoinFlow, MintBurnValuation, MintBurnWatermark, MintBurnWindowStartSupply } from "@shared/types/mint-burn";
import { decodeMintBurnScanCoverage, prepareMintBurnScanCoverage, mintBurnWindowAdmits, type MintBurnLegacySpan, type MintBurnScanSegment } from "./mint-burn-pipeline/scan-coverage";
import { getLatestSuccessfulCronTimestampResult, type CronTimestampLookupResult } from "./api-freshness";
import type { FlightToQualityClassification } from "./flight-to-quality-classification";
import {
  buildMintBurnSyncHealth,
} from "./mint-burn-health-config";
import {
  buildMintBurnScope,
  getMintBurnTrackedPairs,
  MINT_BURN_CONFIGS,
  type MintBurnContractConfig,
} from "./mint-burn-contracts";
import { readMintBurnSyncStateBatch } from "./mint-burn-pipeline/sync-state";
import {
  buildFlightToQualityCohorts,
  computeFlowIntensity,
  FLOW_INTENSITY_MIN_DATA_DAYS,
  detectFlightToQualityFromValuedNets,
  getMintBurnPressureUnavailableReason,
  getFlightToQualityUnavailableReason,
  type FlightToQualityResult,
  type ValuedNetFlow24h,
} from "./mint-burn-scoring";
import type { MintBurnFtqUnavailableReason } from "@shared/types/mint-burn";
import {
  MINT_BURN_HOURLY_CLASSIFICATION_TALLY_SQL,
  readMintBurnClassificationTallyRow,
  type MintBurnClassificationTallyRow,
  MINT_BURN_HOURLY_BUCKET_COLUMNS_SQL,
  MINT_BURN_HOURLY_VALUATION_TALLY_SQL,
  type MintBurnValuationTallyRow,
  readMintBurnValuationTallyRow,
} from "./mint-burn-hourly-valuation";
import {
  aggregateHourlyRowsByStablecoin,
  BASELINE_WINDOW_DAYS,
  buildBaselineMap,
  buildCoinCoverageMap,
  bucketDay,
  type DailyBaselineRow,
  type EventRow,
  type FirstSeenRow,
  FLOW_DEFAULT_WINDOW_HOURS,
  type HourlyRow,
  MINT_BURN_CRON_JOB,
  mintBurnPairKey,
  mintBurnHourlyWindow,
  mintBurnScanWindow,
  readMintBurnCronSnapshot,
  readMintBurnCronSnapshotResult,
  selectLargestEvents,
  readMintBurnWindowContext,
  withExtendedLaneHeads,
} from "./mint-burn-flows-service";

/** Candidate roster only; readMintBurnWindowContext owns the admitted, enabled publication scope. */
export const ACTIVE_MINT_BURN_CONFIGS = MINT_BURN_CONFIGS.filter((config) => ACTIVE_IDS.has(config.stablecoinId));

export type CoinFlowSummary = MintBurnCoinFlow & Required<Pick<MintBurnCoinFlow, "coverage" | "valuation">> & {
  pressureUnavailableReason?: NonNullable<ReturnType<typeof getMintBurnPressureUnavailableReason>>;
};

/** Known-valuation window net with its valuation tally. */
interface WindowNetFlow {
  netUsd: number;
  valuation: MintBurnValuationTally;
  classification: MintBurnClassificationTally;
}

export interface AggregateQueryParams {
  nowSec: number;
  windowStart: number;
  window24h: number;
  windowEnd: number;
  window7d: number;
  window30d: number;
  window90d: number;
  nowDayTs: number;
  baselineWindowStart: number;
}

export interface AggregateData {
  configs: MintBurnContractConfig[];
  hourlyConfigs: MintBurnContractConfig[];
  publication: Awaited<ReturnType<typeof readMintBurnWindowContext>>["publication"];
  publicationPolicy: string;
  partialCoinIds: Set<string>;
  partialChainIds: Set<string>;
  hourlyRows: HourlyRow[];
  hourly24hRows: HourlyRow[];
  net7dMap: Map<string, WindowNetFlow>;
  net30dMap: Map<string, WindowNetFlow>;
  net90dMap: Map<string, WindowNetFlow>;
  baselineMap: ReturnType<typeof buildBaselineMap>;
  largestEventMap: ReturnType<typeof selectLargestEvents>;
  coverageMap: ReturnType<typeof buildCoinCoverageMap>;
  sync: ReturnType<typeof buildMintBurnSyncHealth>;
  latestSuccessfulSyncAt: number | null;
  freshnessLookup: CronTimestampLookupResult;
  freshnessLookupWarning: string | null;
  scanSegments: Map<string, MintBurnScanSegment[]>;
  windowEnd: number;
  legacy: Map<string, MintBurnLegacySpan>;
  watermark: MintBurnWatermark;
}

interface GroupedNetFlowRow extends MintBurnValuationTallyRow, MintBurnClassificationTallyRow {
  stablecoin_id: string;
  chain_id: string;
  net_flow_usd: number;
}

export function appendSyncWarning(baseWarning: string | null, extraWarning: string | null): string | null {
  if (!baseWarning) return extraWarning;
  if (!extraWarning) return baseWarning;
  return `${baseWarning} ${extraWarning}`;
}

function filterRowsToTrackedPairs<T extends { stablecoin_id: string; chain_id: string }>(
  rows: T[],
  trackedPairs: Set<string>,
): T[] {
  return rows.filter((row) => trackedPairs.has(mintBurnPairKey(row.stablecoin_id, row.chain_id)));
}

function buildGroupedNetFlowMap(
  rows: GroupedNetFlowRow[],
  trackedPairs: Set<string>,
): Map<string, WindowNetFlow> {
  const netMap = new Map<string, WindowNetFlow>();
  for (const row of rows) {
    if (!trackedPairs.has(mintBurnPairKey(row.stablecoin_id, row.chain_id))) continue;
    let entry = netMap.get(row.stablecoin_id);
    if (!entry) {
      entry = { netUsd: 0, valuation: emptyMintBurnValuationTally(), classification: emptyMintBurnClassificationTally() };
      netMap.set(row.stablecoin_id, entry);
    }
    entry.netUsd += row.net_flow_usd;
    addMintBurnValuationTally(entry.valuation, readMintBurnValuationTallyRow(row));
    addMintBurnClassificationTally(entry.classification, readMintBurnClassificationTallyRow(row, hasMintBurnClassificationReview(row.stablecoin_id)));
  }
  return netMap;
}

function filterRowsByWindow(rows: HourlyRow[], windowStart: number, windowEnd: number): HourlyRow[] {
  return rows.filter((row) => row.hour_ts >= windowStart && row.hour_ts < windowEnd);
}

export function buildAggregateQueryParams(nowSec: number, hours: number): AggregateQueryParams {
  const nowDayTs = bucketDay(nowSec);
  const window = mintBurnHourlyWindow(nowSec, hours);
  return {
    nowSec,
    windowStart: window.start,
    windowEnd: window.end,
    window24h: mintBurnHourlyWindow(nowSec, FLOW_DEFAULT_WINDOW_HOURS).start,
    window7d: mintBurnHourlyWindow(nowSec, 7 * 24).start,
    window30d: mintBurnHourlyWindow(nowSec, 30 * 24).start,
    window90d: mintBurnHourlyWindow(nowSec, 90 * 24).start,
    nowDayTs,
    baselineWindowStart: nowDayTs - BASELINE_WINDOW_DAYS * DAY_SECONDS,
  };
}

export async function fetchAggregateData(
  db: D1Database,
  requestedParams: AggregateQueryParams,
): Promise<AggregateData> {
  const { watermark, legacy, configs, hourlyConfigs, publication, policy, partialCoinIds, partialChainIds } = await readMintBurnWindowContext(db, requestedParams.nowSec, ACTIVE_MINT_BURN_CONFIGS);
  const params = buildAggregateQueryParams(
    watermark.timestamp ?? requestedParams.windowEnd,
    (requestedParams.windowEnd - requestedParams.windowStart) / 3600,
  );
  const trackedPairs = getMintBurnTrackedPairs(configs);
  const hourlyPairs = getMintBurnTrackedPairs(hourlyConfigs);
  const trackedPairsJson = JSON.stringify([...trackedPairs].map((pair) => pair.split("|")));
  const hourlyScanStart = Math.min(params.windowStart, params.window24h);
  const eventResultIndex = 5;

  // Tracked-pair membership is expressed as a row-value IN over json_each so
  // SQLite drives each (chain, coin) prefix of idx_mbh_chain_coin_hour /
  // idx_mbe_coin_chain_ts directly. A correlated EXISTS (SELECT ... FROM
  // json_each(...)) re-scans the whole pair array for every index row and made
  // these the hottest reads in D1 insights (~1.6M rows read per net-90d call).
  const hourlyPairFilter = `(chain_id, stablecoin_id) IN (
             SELECT json_extract(value, '$[1]'), json_extract(value, '$[0]')
               FROM json_each(?)
           )`;
  const eventPairFilter = `(stablecoin_id, chain_id) IN (
               SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                 FROM json_each(?)
             )`;
  const prepareNetWindow = (tag: "net-7d" | "net-30d" | "net-90d", windowStart: number) =>
    db
      .prepare(
        `SELECT stablecoin_id, chain_id,
                  /* pharos:mint-burn-flows:${tag} */
                  SUM(net_flow_usd) as net_flow_usd,
                  ${MINT_BURN_HOURLY_VALUATION_TALLY_SQL},
                  ${MINT_BURN_HOURLY_CLASSIFICATION_TALLY_SQL}
           FROM mint_burn_hourly INDEXED BY idx_mbh_chain_coin_hour
           WHERE ${hourlyPairFilter}
             AND hour_ts >= ? AND hour_ts < ?
           GROUP BY stablecoin_id, chain_id`,
      )
      .bind(trackedPairsJson, windowStart, params.windowEnd);

  const [batchResults, [lastBlocks, latestCronSnapshotResult, extendedCronSnapshot]] = await Promise.all([
    db.batch([
      db
        .prepare(
           `SELECT stablecoin_id, chain_id, hour_ts,
                   /* pharos:mint-burn-flows:window-rows */
                   ${MINT_BURN_HOURLY_BUCKET_COLUMNS_SQL}
            FROM mint_burn_hourly INDEXED BY idx_mbh_chain_coin_hour
           WHERE ${hourlyPairFilter}
             AND hour_ts >= ? AND hour_ts < ?
            ORDER BY hour_ts ASC`,
        )
        .bind(JSON.stringify([...hourlyPairs].map((pair) => pair.split("|"))), hourlyScanStart, params.windowEnd),
      prepareNetWindow("net-7d", params.window7d),
      prepareNetWindow("net-30d", params.window30d),
      prepareNetWindow("net-90d", params.window90d),
      db
        .prepare(
          `SELECT stablecoin_id, chain_id,
                  /* pharos:mint-burn-flows:baseline-days */
                  (hour_ts / 86400) * 86400 as day_ts,
                  SUM(net_flow_usd) as daily_net,
                  SUM(mint_volume_usd + burn_volume_usd) as daily_abs,
                  ${MINT_BURN_HOURLY_VALUATION_TALLY_SQL},
                  ${MINT_BURN_HOURLY_CLASSIFICATION_TALLY_SQL}
           FROM mint_burn_hourly INDEXED BY idx_mbh_chain_coin_hour
           WHERE ${hourlyPairFilter}
             AND hour_ts >= ? AND hour_ts < ?
           GROUP BY stablecoin_id, chain_id, day_ts`,
        )
        .bind(trackedPairsJson, params.baselineWindowStart, params.nowDayTs),
      db
        .prepare(
          `WITH ranked_events AS (
             SELECT id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd,
                    counterparty, tx_hash, block_number, timestamp, explorer_tx_url,
                    ROW_NUMBER() OVER (
                      PARTITION BY stablecoin_id
                      ORDER BY amount_usd DESC, timestamp DESC, block_number DESC, id DESC
                    ) AS row_num
             FROM mint_burn_events AS e INDEXED BY idx_mbe_coin_chain_ts
             WHERE ${eventPairFilter}
               AND e.timestamp >= ? AND e.timestamp < ?
               AND ((e.direction = 'mint' AND e.burn_type IS NOT 'review_required') OR e.burn_type = 'effective_burn')
               AND e.flow_type = 'standard'
               AND e.below_display_threshold = 0
               AND e.amount_usd IS NOT NULL
           )
           SELECT id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd,
                  counterparty, tx_hash, block_number, timestamp, explorer_tx_url
           FROM ranked_events
           WHERE row_num = 1`,
        )
        .bind(trackedPairsJson, params.window24h, params.windowEnd),
      prepareMintBurnScanCoverage(db, hourlyConfigs, params.window90d, params.windowEnd),
    ]),
    Promise.all([
      readMintBurnSyncStateBatch(db, configs),
      readMintBurnCronSnapshotResult(db),
      readMintBurnCronSnapshot(db, "sync-mint-burn-extended"),
    ]),
  ]);
  const scanSegments = decodeMintBurnScanCoverage(batchResults[6] as D1Result<MintBurnScanSegment>);

  const scannedHourlyRows = filterMintBurnReceiptClassifiedHours(
    filterRowsToTrackedPairs((batchResults[0].results ?? []) as HourlyRow[], hourlyPairs), hourlyConfigs, scanSegments,
  );
  const hourlyRows = filterRowsByWindow(scannedHourlyRows, params.windowStart, params.windowEnd);
  const hourly24hRows = filterRowsByWindow(filterRowsToTrackedPairs(scannedHourlyRows, trackedPairs), params.window24h, params.windowEnd);
  const baselineRows = filterRowsToTrackedPairs((batchResults[4].results ?? []) as DailyBaselineRow[], trackedPairs);
  const largestEventRows = filterRowsToTrackedPairs(
    (batchResults[eventResultIndex]?.results ?? []) as EventRow[],
    trackedPairs,
  );
  const latestCronSnapshot = latestCronSnapshotResult.value;
  const latestSuccessfulSyncLookup = await getLatestSuccessfulCronTimestampResult(db, MINT_BURN_CRON_JOB);
  const latestSuccessfulSyncAt = latestSuccessfulSyncLookup.timestamp;
  const freshnessLookupWarning = latestSuccessfulSyncLookup.status === "lookup_failed"
    ? "Mint/burn freshness lookup failed; producer observation is unavailable."
    : null;
  const coverageMap = buildCoinCoverageMap(
    params.nowSec, scanSegments, lastBlocks,
    withExtendedLaneHeads(requestedParams.nowSec, latestCronSnapshot.chainHeads, extendedCronSnapshot),
    latestCronSnapshotResult.error ? "cron-snapshot-unavailable" : null, configs, legacy, watermark,
  );
  // Only a continuous admitted suffix of complete UTC days enters the baseline.
  const baselineStarts: FirstSeenRow[] = [];
  for (const [stablecoinId, coverage] of coverageMap) {
    if (coverage.historyStartAt == null || watermark.unavailableReason) continue;
    const coinConfigs = configs.filter((config) => config.stablecoinId === stablecoinId);
    let start = params.nowDayTs;
    for (let day = params.nowDayTs - DAY_SECONDS; day >= params.baselineWindowStart; day -= DAY_SECONDS) {
      if (!mintBurnWindowAdmits(coinConfigs, scanSegments, legacy, day, day + DAY_SECONDS)) break;
      start = day;
    }
    if (start < params.nowDayTs) baselineStarts.push({ stablecoin_id: stablecoinId, chain_id: "", first_hour_ts: start });
  }

  return {
    configs, hourlyConfigs, publication, publicationPolicy: policy, partialCoinIds, partialChainIds,
    hourlyRows,
    hourly24hRows,
    net7dMap: buildGroupedNetFlowMap((batchResults[1].results ?? []) as GroupedNetFlowRow[], trackedPairs),
    net30dMap: buildGroupedNetFlowMap((batchResults[2].results ?? []) as GroupedNetFlowRow[], trackedPairs),
    net90dMap: buildGroupedNetFlowMap((batchResults[3].results ?? []) as GroupedNetFlowRow[], trackedPairs),
    baselineMap: buildBaselineMap(params.nowSec, baselineRows, baselineStarts),
    largestEventMap: selectLargestEvents(largestEventRows),
    coverageMap,
    scanSegments,
    legacy,
    watermark,
    windowEnd: params.windowEnd,
    sync: buildMintBurnSyncHealth(requestedParams.nowSec, latestSuccessfulSyncAt, latestCronSnapshot.status),
    latestSuccessfulSyncAt,
    freshnessLookup: latestSuccessfulSyncLookup,
    freshnessLookupWarning,
  };
}

/**
 * `mcapById` carries only observed tracked-chain weights. A tracked coin absent
 * from it has an unavailable weight: it is excluded from the gauge inputs and
 * from `trackedMcapUsd` (never counted as a measured `0`) and is counted in
 * `mcapUnavailableCoins`. Its flow row is still published.
 *
 * Valuation gating (D11-2): a signed net whose window valuation is `partial` is
 * published as `null` (a partial net is not a bound); `unknown` legacy windows
 * keep their known-valuation net, labelled through `valuation`. Direction and
 * flight-to-quality are published only when missing valuation cannot alter
 * them. Pressure needs complete 24h valuation/classification and a complete baseline. A weighted coin whose pressure is withheld for that reason (and
 * could otherwise score: observed or unproven activity and the minimum baseline
 * history) leaves the gauge, which then re-weights over the scored coins. An
 * established leg outside publication also withholds pressure and makes the
 * published coin coverage partial, retaining the admitted-leg USD subtotals. It is
 * disclosed in `partialValuationInputs` with its weight in
 * `partialValuationMcapUsd`, beside the weight actually scored
 * (`scoredMcapUsd`), so consumers can bound what the withheld weight could do
 * to the score.
 */
const UNAVAILABLE_WINDOW_START_SUPPLY: MintBurnWindowStartSupply = {
  window24h: null,
  window7d: null,
  window30d: null,
  window90d: null,
};

export function buildCoinSummaries(
  data: AggregateData,
  mcapById: Map<string, number>,
  gradeClassification: FlightToQualityClassification | null,
  windowStartSupplyById: ReadonlyMap<string, MintBurnWindowStartSupply> = new Map(),
): {
  coins: CoinFlowSummary[];
  gaugeInputs: Array<{ intensity: number | null; mcap: number }>;
  /** `null` when classification is unavailable or the published flow scope cannot decide it. */
  flightToQuality: FlightToQualityResult | null;
  /** Machine-readable cause of a withheld verdict; `null` when it is published. */
  flightToQualityReason: MintBurnFtqUnavailableReason | null;
  /** Classified coins excluded from the cohorts because their flow is pending admission. */
  flightToQualityExcludedIds: string[];
  trackedMcapUsd: number;
  mcapUnavailableCoins: number;
  /** Weighted coins that could score but whose pressure was withheld for incomplete valuation or established-leg coverage. */
  partialValuationInputs: number;
  /** Sum of those coins' observed weights. */
  partialValuationMcapUsd: number;
  /** Sum of the weights of coins whose pressure entered the gauge score. */
  scoredMcapUsd: number;
} {
  const coinAgg = aggregateHourlyRowsByStablecoin(data.hourly24hRows);
  const coins: CoinFlowSummary[] = [];
  const gaugeInputs: Array<{ intensity: number | null; mcap: number }> = [];
  const classifiedFlowsById = new Map<string, ValuedNetFlow24h>();
  let trackedMcapUsd = 0;
  let mcapUnavailableCoins = 0;
  let partialValuationInputs = 0;
  let partialValuationMcapUsd = 0;
  let scoredMcapUsd = 0;

  const seenCoinIds = new Set<string>();
  for (const config of data.configs) {
    const id = config.stablecoinId;
    if (seenCoinIds.has(id)) continue;
    seenCoinIds.add(id);
    const agg = coinAgg.get(id);
    const baseline = data.baselineMap.get(id);
    const mcap = mcapById.get(id) ?? null;
    if (mcap === null) {
      mcapUnavailableCoins += 1;
    } else {
      trackedMcapUsd += mcap;
    }

    const coverage = data.coverageMap.get(id);
    const has24hWindow = coverage?.has24hWindow === true;
    const partialScope = data.partialCoinIds.has(id);
    const classification24h = summarizeMintBurnClassification(agg?.classification ?? emptyMintBurnClassificationTally());
    const baselineClassification = baseline?.classification ?? summarizeMintBurnClassification(emptyMintBurnClassificationTally());
    const classificationComplete = classification24h.completeness === "complete";
    const complete24hWindow = has24hWindow && !partialScope;
    const knownNetFlow24h = agg?.netFlow ?? 0;
    const observedActivity = classification24h.unresolvedMintEventCount > 0 || classification24h.unresolvedBurnEventCount > 0
      || (agg?.mintCount ?? 0) > 0
      || (agg?.burnCount ?? 0) > 0
      || (agg?.mintVolume ?? 0) > 0
      || (agg?.burnVolume ?? 0) > 0;
    const has24hActivity = observedActivity ? true : has24hWindow ? false : null;
    const valuation24h = summarizeMintBurnValuation(agg?.valuation ?? emptyMintBurnValuationTally());
    // No baseline means no pressure input from it: vacuously complete.
    const baselineValuation = baseline?.valuation ?? "complete";
    const inputsAdmitPressure = !partialScope && classificationComplete && baselineClassification.completeness === "complete"
      && valuation24h.completeness === "complete" && baselineValuation === "complete";
    const pressureUnavailableReason = getMintBurnPressureUnavailableReason(id);
    const pressureShiftScore = !pressureUnavailableReason && has24hWindow && has24hActivity && baseline && inputsAdmitPressure
      ? computeFlowIntensity({
          currentDailyNet: knownNetFlow24h,
          baselineDailyNet: baseline.avgNet,
          baselineDailyAbs: baseline.avgAbs,
          dataAgeDays: baseline.dataDays,
          currentDailyAbs: (agg?.mintVolume ?? 0) + (agg?.burnVolume ?? 0),
        })
      : null;

    if (mcap !== null) {
      gaugeInputs.push({ intensity: pressureShiftScore, mcap });
      if (pressureShiftScore !== null) scoredMcapUsd += mcap;
      // A baseline shorter than the minimum history is NR whatever the valuation.
      if (!pressureUnavailableReason && has24hWindow && (has24hActivity || partialScope || !classificationComplete)
        && baseline && baseline.dataDays >= FLOW_INTENSITY_MIN_DATA_DAYS && !inputsAdmitPressure) {
        partialValuationInputs += 1;
        partialValuationMcapUsd += mcap;
      }
    }

    if (gradeClassification) {
      const flow = {
        knownNetUsd: complete24hWindow ? knownNetFlow24h : null,
        valuation: valuation24h,
        window24hComplete: complete24hWindow,
        classification: classification24h,
      };
      if (gradeClassification.safeIds.has(id) || gradeClassification.riskyIds.has(id)) {
        classifiedFlowsById.set(id, flow);
      }
    }

    const largest = data.largestEventMap.get(id);
    if (!coverage) throw new Error(`Missing mint/burn coverage for ${id}`);
    const net7d = data.net7dMap.get(id);
    const net30d = data.net30dMap.get(id);
    const net90d = data.net90dMap.get(id);
    // Empty observed buckets are valuation-complete; scan completeness is independent.
    const net7dSummary = summarizeMintBurnValuation(net7d?.valuation ?? emptyMintBurnValuationTally());
    const net30dSummary = summarizeMintBurnValuation(net30d?.valuation ?? emptyMintBurnValuationTally());
    const net90dSummary = summarizeMintBurnValuation(net90d?.valuation ?? emptyMintBurnValuationTally());
    const net7dClassification = summarizeMintBurnClassification(net7d?.classification ?? emptyMintBurnClassificationTally());
    const net30dClassification = summarizeMintBurnClassification(net30d?.classification ?? emptyMintBurnClassificationTally());
    const net90dClassification = summarizeMintBurnClassification(net90d?.classification ?? emptyMintBurnClassificationTally());
    const net7dValuation = net7dSummary.completeness;
    const net30dValuation = net30dSummary.completeness;
    const net90dValuation = net90dSummary.completeness;
    // A withheld (partial) net publishes only its proven one-sided bound, never the known net itself.
    const windowBound = (window: WindowNetFlow | undefined, summary: MintBurnValuation, classification: MintBurnClassification, admitted: boolean) =>
      !partialScope && classification.completeness === "complete" && admitted && window && summary.completeness === "partial" ? mintBurnSignedNetBound(window.netUsd, summary) : null;
    coins.push({
      stablecoinId: id,
      symbol: config.symbol,
      pressureShiftScore,
      pressureShiftState: getPressureShiftState(pressureShiftScore),
      ...(pressureUnavailableReason ? { pressureUnavailableReason } : {}),
      netFlowDirection24h: complete24hWindow && classificationComplete ? provenNetFlowDirection24h({
        knownNetUsd: knownNetFlow24h,
        has24hActivity: has24hActivity === true,
        valuation: valuation24h,
      }) : null,
      // PR-B readers use this null gate before reconstructing bounds from gross subtotals.
      has24hActivity: complete24hWindow && classificationComplete ? has24hActivity : null,
      observed24hActivity: observedActivity,
      baselineDailyNetUsd: partialScope || baselineValuation !== "complete" || baselineClassification.completeness !== "complete" ? null : baseline?.avgNet ?? null,
      baselineDailyAbsUsd: partialScope || baselineValuation !== "complete" || baselineClassification.completeness !== "complete" ? null : baseline?.avgAbs ?? null,
      baselineDataDays: baseline?.dataDays ?? null,
      gaugeWeightUsd: mcap,
      windowStartSupplyUsd: windowStartSupplyById.get(id) ?? UNAVAILABLE_WINDOW_START_SUPPLY,
      netFlow24hUsd: !classificationComplete || !has24hWindow || valuation24h.completeness === "partial" ? null : knownNetFlow24h,
      mintVolume24hUsd: agg?.mintVolume ?? 0,
      burnVolume24hUsd: agg?.burnVolume ?? 0,
      mintCount24h: agg?.mintCount ?? 0,
      burnCount24h: agg?.burnCount ?? 0,
      totalsSemantics: "observed-subtotals",
      netFlow7dUsd: net7dClassification.completeness !== "complete" || !coverage.has7dWindow || net7dValuation === "partial" ? null : net7d?.netUsd ?? 0,
      netFlow30dUsd: net30dClassification.completeness !== "complete" || !coverage.has30dWindow || net30dValuation === "partial" ? null : net30d?.netUsd ?? 0,
      netFlow90dUsd: net90dClassification.completeness !== "complete" || !coverage.has90dWindow || net90dValuation === "partial" ? null : net90d?.netUsd ?? 0,
      largestEvent24h: complete24hWindow && classificationComplete && largest && largest.amount_usd != null && (largest.direction === "mint" || largest.direction === "burn")
        ? { direction: largest.direction, amountUsd: largest.amount_usd, txHash: largest.tx_hash, timestamp: largest.timestamp, scope: "valued-counted-admitted-scope" }
        : null,
      coverage: partialScope ? {
        ...coverage,
        has24hWindow: false, has7dWindow: false, has30dWindow: false, has90dWindow: false,
        isPartial: true,
        status: "partial-history",
        unavailableReason: coverage.unavailableReason ?? "scan-coverage-incomplete",
        windows: {
          window24h: mintBurnScanWindow(false), window7d: mintBurnScanWindow(false),
          window30d: mintBurnScanWindow(false), window90d: mintBurnScanWindow(false),
        },
      } : coverage,
      classification: {
        window24h: classification24h, baseline: baselineClassification,
        netFlow7d: net7dClassification, netFlow30d: net30dClassification, netFlow90d: net90dClassification,
      },
      valuation: {
        window24h: valuation24h,
        baseline: baselineValuation,
        netFlow7d: net7dValuation,
        netFlow30d: net30dValuation,
        netFlow90d: net90dValuation,
        netFlow7dBound: windowBound(net7d, net7dSummary, net7dClassification, coverage.has7dWindow === true),
        netFlow30dBound: windowBound(net30d, net30dSummary, net30dClassification, coverage.has30dWindow),
        netFlow90dBound: windowBound(net90d, net90dSummary, net90dClassification, coverage.has90dWindow),
      },
    });
  }

  // Pending-admission classified coins are outside the published flow scope: they are
  // excluded from the cohorts and disclosed instead of withholding the verdict.
  const cohorts = gradeClassification
    ? buildFlightToQualityCohorts(gradeClassification, classifiedFlowsById, data.publication)
    : null;
  const flightToQuality = cohorts ? detectFlightToQualityFromValuedNets(cohorts) : null;

  return {
    coins,
    gaugeInputs,
    flightToQuality,
    flightToQualityReason: cohorts && !flightToQuality ? getFlightToQualityUnavailableReason(cohorts) : null,
    flightToQualityExcludedIds: cohorts?.excludedIds ?? [],
    trackedMcapUsd,
    mcapUnavailableCoins,
    partialValuationInputs,
    partialValuationMcapUsd,
    scoredMcapUsd,
  };
}

function buildAggregateScope(configs: MintBurnContractConfig[]) {
  return buildMintBurnScope(configs);
}

export async function refreshAggregateMintBurnFlowCache(db: D1Database, hours: number): Promise<Response> {
  const cacheKey = aggregateFlowCacheKey(hours);
  const nowSec = Math.floor(Date.now() / 1000);
  const syncStartSec = nowSec;
  const params = buildAggregateQueryParams(nowSec, hours);

  const ftqSource = await loadAggregateFtqSource(db, nowSec);
  const gradeClassification = ftqSource.classification;

  // Load stablecoins cache for mcap lookup. Only observed weights enter the map;
  // an absent id is an unavailable weight, counted by buildCoinSummaries.
  const mcapById = new Map<string, number>();
  const windowStartSupplyById = new Map<string, MintBurnWindowStartSupply>();
  const stablecoinsCacheResult = await loadStablecoinsCache(db, { mode: "lenient" });
  if (stablecoinsCacheResult.kind !== "ok") {
    const cached = await getCache(db, cacheKey);
    if (cached) {
      logWorkerEventArgs("api", "error",
        `[mint-burn-flows] stablecoins cache ${stablecoinsCacheResult.kind} (${stablecoinsCacheResult.reason}), serving fallback cache (${cacheKey})`,
      );
      return reconcileCachedAggregateSafetyResponse(db, cached);
    }
    return errorResponse(503, "Stablecoins data not yet available");
  }
  const data = await fetchAggregateData(db, params);
  const trackedIds = new Set(data.configs.map((config) => config.stablecoinId));
  for (const asset of stablecoinsCacheResult.payload.peggedAssets as StablecoinData[]) {
    if (trackedIds.has(asset.id)) {
      const mcap = sumMcapForTrackedChains(asset.id, asset.chainCirculating, asset.circulating, data.configs);
      if (mcap !== null) mcapById.set(asset.id, mcap);
      windowStartSupplyById.set(
        asset.id,
        sumWindowStartSupplyForTrackedChains(asset.id, asset.chainCirculating, data.configs),
      );
    }
  }

  const {
    coins,
    gaugeInputs,
    flightToQuality,
    flightToQualityReason,
    flightToQualityExcludedIds,
    trackedMcapUsd,
    mcapUnavailableCoins,
    partialValuationInputs,
    partialValuationMcapUsd,
    scoredMcapUsd,
  } = buildCoinSummaries(
    data,
    mcapById,
    gradeClassification,
    windowStartSupplyById,
  );

  const gaugeScanCoverage = {
    ...mintBurnScanWindow(coins.length > 0 && coins.every((coin) => coin.coverage.has24hWindow)),
    ...(coins.some((coin) => coin.coverage.windows?.window24h.provenance === "legacy-pre-cutover")
      ? { provenance: "legacy-pre-cutover" as const } : {}),
    admittedCoins: coins.filter((coin) => coin.coverage.has24hWindow).length,
    excludedCoins: coins.filter((coin) => !coin.coverage.has24hWindow).length,
    excludedMcapUsd: coins.some((coin) => !coin.coverage.has24hWindow && coin.gaugeWeightUsd == null)
      ? null : coins.reduce((sum, coin) => sum + (!coin.coverage.has24hWindow ? coin.gaugeWeightUsd ?? 0 : 0), 0),
  };
  // Pre-T1 semantics: only admitted, scored, observed-weight members contribute.
  // There was no roster-weight quorum; incomplete membership remains explicit above.
  const gaugeScore = computeGaugeScore(gaugeInputs);
  const gaugeBand = gaugeScore !== null ? getGaugeBand(gaugeScore) : null;
  const hourly = buildHourlyFlowSeries(data.hourlyRows, (ts) =>
    mintBurnWindowCoverage(data.hourlyConfigs, data.scanSegments, data.legacy, ts, ts + 3600, data.watermark),
    { start: data.windowEnd - hours * 3600, end: data.windowEnd },
    new Set(data.hourlyConfigs.filter((config) => hasMintBurnClassificationReview(config.stablecoinId))
      .map((config) => mintBurnPairKey(config.stablecoinId, config.chain.chainId))));
  const updatedAt = resolveFlowUpdatedAt(data.hourlyRows, nowSec);
  // Per-chain 24h net flow over the same tracked-pair universe as `coins`, so
  // consumers of the published payload (daily digest) never re-derive a chain
  // breakdown from a different universe. A partial chain net is unavailable and
  // sorts after every published net.
  const chains = [...aggregateHourlyRowsByChain(data.hourly24hRows).entries()]
    .map(([chainId, aggregate]) => {
      const valuation = summarizeMintBurnValuation(aggregate.valuation).completeness;
      const classification = summarizeMintBurnClassification(aggregate.classification);
      const scanCoverage = data.partialChainIds.has(chainId) ? mintBurnScanWindow(false) : mintBurnWindowCoverage(
        data.configs.filter((config) => config.chain.chainId === chainId),
        data.scanSegments, data.legacy, data.windowEnd - 24 * 3600, data.windowEnd, data.watermark,
      );
      return { chainId, netFlow24hUsd: !scanCoverage.complete || valuation === "partial" || classification.completeness !== "complete" ? null : aggregate.netFlow, valuation, classification, scanCoverage };
    })
    .sort((a, b) => {
      if (a.netFlow24hUsd === null || b.netFlow24hUsd === null) {
        return Number(a.netFlow24hUsd === null) - Number(b.netFlow24hUsd === null);
      }
      return Math.abs(b.netFlow24hUsd) - Math.abs(a.netFlow24hUsd);
    });

  const body = {
    gauge: {
      score: gaugeScore,
      band: gaugeBand,
      intensitySemantics: "signed-v2",
      scoreScope: "admitted-coins",
      flightToQuality: flightToQuality?.active ?? null,
      flightIntensity: flightToQuality?.intensity ?? null,
      flightToQualityReason,
      flightToQualityExcludedIds,
      scanCoverage: gaugeScanCoverage,
      classificationSource: gradeClassification ? "safety-score-v9-publication" : "unavailable",
      safetyScoreIdentity: gradeClassification?.safetyScoreIdentity ?? null,
      trackedCoins: coins.length,
      trackedMcapUsd,
      mcapUnavailableCoins,
      partialValuationInputs,
      partialValuationMcapUsd,
      scoredMcapUsd,
    },
    coins,
    chains,
    hourly,
    updatedAt,
    windowHours: hours,
    window: { ...mintBurnHourlyWindow(data.windowEnd, hours), watermark: data.watermark },
    scope: buildAggregateScope(data.configs),
    hourlyScope: buildAggregateScope(data.hourlyConfigs),
    publication: compactMintBurnPublication(data.publication),
    sync: {
      ...data.sync,
      warning: appendSyncWarning(data.sync.warning, data.freshnessLookupWarning),
      classificationWarning: null,
    },
  };

  return finalizeMintBurnFlowResponse(
    db, cacheKey, syncStartSec, applyAggregateFtqState(body, ftqSource), data.freshnessLookup, data.publicationPolicy,
    true, { receiptClassificationFiltered: true, assessedAt: nowSec },
  );
}

interface AggregateFtqSource {
  classification: FlightToQualityClassification | null;
  dependency: ApiDependencyMeta;
}

/** The compact accepted index is re-admitted on every read, including unavailable caches. */
async function loadAggregateFtqSource(db: D1Database, assessedAt: number): Promise<AggregateFtqSource> {
  let classification: FlightToQualityClassification | null = null;
  let reason: string | null = null;
  let updatedAt: number | null = null;
  let generationId: string | null = null;
  try {
    const active = await loadActiveSafetyScoreIndex(db);
    if (active.kind === "error") {
      reason = active.reason;
    } else {
      updatedAt = Number.isFinite(active.snapshot.updatedAt) && active.snapshot.updatedAt > 0
        ? active.snapshot.updatedAt : null;
      generationId = active.snapshot.safetyScoreIdentity.publicationGenerationId;
      const current = buildFlightToQualityClassificationFromV9Snapshot(active.snapshot, assessedAt);
      if (active.kind === "held") reason = "publication-held";
      else if (current.kind === "ok") classification = current.classification;
      else reason = current.reason;
    }
  } catch (error) {
    logWorkerEvent({
      scope: "api",
      level: "warn",
      event: "ftq_classification_load_failed",
      route: "mint-burn-flows",
      message: "Failed to load Safety Score FTQ classification",
      error,
    });
    reason = "cache-read-failed";
  }
  return {
    classification,
    dependency: {
      updatedAt,
      ageSeconds: updatedAt == null ? null : assessedAt - updatedAt,
      generationId,
      freshBudgetSec: SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
      status: classification ? "fresh" : reason === "source-stale" ? "stale" : "unavailable",
      reason,
    },
  };
}

function ftqClassificationWarning(reason: string | null): string | null {
  if (reason == null) return null;
  const budget = formatElapsedSeconds(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC);
  const cause = reason === "source-stale"
    ? `the Safety Score source is outside its ${budget} freshness budget`
    : reason === "publication-held"
      ? `the Safety Score publication is held; its freshness budget is ${budget}`
      : reason === "cached-flow-contract-invalid"
        ? "the cached coin flow inputs are invalid"
        : `the Safety Score source could not be admitted; its freshness budget is ${budget}`;
  return `Flight-to-quality classification is unavailable because ${cause} (${reason}).`;
}

/** One availability/warning projection for materialized, cached and fallback responses. */
function applyAggregateFtqState(
  payload: Record<string, unknown>,
  source: AggregateFtqSource,
  reason: string | null = source.dependency.reason ?? null,
): Record<string, unknown> {
  const gauge = isRecord(payload.gauge) ? payload.gauge : {};
  const unavailable = reason != null;
  const warning = ftqClassificationWarning(reason);
  const meta = isRecord(payload._meta) ? payload._meta : {};
  return {
    ...payload,
    gauge: {
      ...gauge,
      ...(unavailable ? {
        flightToQuality: null, flightIntensity: null,
        flightToQualityReason: null, flightToQualityExcludedIds: [],
      } : {}),
      classificationSource: unavailable ? "unavailable" : "safety-score-v9-publication",
      classificationReason: reason,
      safetyScoreIdentity: unavailable ? null : source.classification?.safetyScoreIdentity ?? null,
    },
    ...(isRecord(payload.sync) ? { sync: { ...payload.sync, classificationWarning: warning } } : {}),
    _meta: {
      ...meta,
      warning,
      dependencies: {
        ...(isRecord(meta.dependencies) ? meta.dependencies : {}),
        [MINT_BURN_FTQ_DEPENDENCY_KEY]: source.dependency,
      },
    },
  };
}

/**
 * Reclassifying stored coin nets never renews the flow generation. In particular,
 * an unavailable cached classification must recover without waiting for a flow write.
 */
export async function reconcileCachedAggregateSafetyResponse(
  db: D1Database,
  cached: { value: string; updatedAt: number },
): Promise<Response> {
  const payload = tryParseJson(cached.value, { onFailure: () => undefined });
  if (!isRecord(payload) || !isRecord(payload.gauge)) return cachedFlowFallbackResponse(cached);
  if (hasSupersededMintBurnAggregateScope(payload)) {
    return jsonResponse({ error: "Mint/burn aggregate awaits refresh", reason: "publication-scope-changed" }, { status: 503, noStore: true });
  }
  const assessedAt = Math.floor(Date.now() / 1000);
  const source = await loadAggregateFtqSource(db, assessedAt);
  let reason = source.dependency.reason ?? null;
  if (source.classification) {
    const coins = MintBurnFlowsResponseSchema.shape.coins.safeParse(payload.coins);
    if (!coins.success) {
      reason = "cached-flow-contract-invalid";
    } else {
      const flowsById = new Map<string, ValuedNetFlow24h>();
      for (const coin of coins.data) {
        flowsById.set(coin.stablecoinId, {
          knownNetUsd: coin.netFlow24hUsd,
          valuation: resolveMintBurnValuation(coin.valuation?.window24h),
          window24hComplete: coin.coverage?.windows?.window24h.complete ?? null,
          classification: coin.classification?.window24h,
        });
      }
      // A malformed cached publication proves no admission scope: no coin is
      // excluded and any unpublished classified coin keeps withholding the verdict.
      const publication = MintBurnFlowsResponseSchema.shape.publication.safeParse(payload.publication);
      const cohorts = buildFlightToQualityCohorts(
        source.classification, flowsById, publication.success ? publication.data : null,
      );
      const ftq = detectFlightToQualityFromValuedNets(cohorts);
      payload.gauge = {
        ...payload.gauge,
        flightToQuality: ftq?.active ?? null,
        flightIntensity: ftq?.intensity ?? null,
        flightToQualityReason: ftq ? null : getFlightToQualityUnavailableReason(cohorts),
        flightToQualityExcludedIds: cohorts.excludedIds,
      };
    }
  }
  return cachedFlowFallbackResponse({
    ...cached,
    value: JSON.stringify(applyAggregateFtqState(payload, source, reason)),
  }, assessedAt);
}
