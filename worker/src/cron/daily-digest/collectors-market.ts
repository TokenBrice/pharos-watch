import { logWorkerEventArgs } from "../../lib/structured-log";
import type { StablecoinData } from "@shared/types/supply";
import type { DigestInputData } from "@shared/types/digest";
import { ReferenceAdmissionSchema } from "@shared/types/reference-admission";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import { reviewedDepegDisputeSql } from "@shared/data/depegs/reviewed-depeg-disposition-sql";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { isNativePegEvent } from "@shared/lib/depeg-quote-domain";
import { projectCurrentPegDeviation } from "@shared/lib/current-peg-projection";
import { deriveDepegSignal, hasPublishedDeviation } from "@shared/lib/depeg-signals";
import { isReferenceDeviationHeld } from "@shared/lib/reference-market-hours";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { normalizePricingSourceKeys } from "@shared/lib/pricing-sources";
import { normalizePegType } from "@shared/lib/peg-rates";
import { readAdmittedNativeEventObservation } from "../../lib/psi-reference";
import { NATIVE_EVENT_QUOTE_CACHE_PREFIX } from "../../lib/native-peg-quote-cache";
import { WORKER_FROZEN_IDS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { hasUsableCurrentPrice } from "../../lib/current-peg-observations";
import { classifyDepegLifecycle } from "../../lib/depeg-lifecycle";
import { admittedDepegRecoveryAt } from "../../lib/tape-projectors/depeg";
import {
  effectiveStartedAtSql, EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL, PROJECTED_DEPEG_PEAK_SQL,
  readProjectedDepegPeak, readPublicDepegPeakBasis, type DepegPeakBasisRow,
} from "../../lib/depeg-event-projection";
import { getCirculatingRawOrNull, getUsdMarketCapBaselineOrNull, isOutageFallbackCarry } from "@shared/lib/supply";
import { hasComparableSupplyPerimeter, hasNativeSupplyEvidence, isMissingNativeSupplyColumn, readNativeSupplyCheckpoint, SUPPLY_SNAPSHOT_MAX_AGE_SEC, type NativeSupplyHistoryRow } from "../../lib/supply-history/native-quantity";
import { compareFiniteDesc } from "@shared/lib/sort";
import {
  getMintBurnPressureRejection,
  isMaterialDigestGaugeShare,
  type DigestFlowSupplySnapshot,
} from "@shared/lib/digest-mint-burn-admission";
import { classifySupplyCoverage, parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { ACTIVE_DEPEG_PROMPT_LIMIT, getDepegMarketImpactScore, isCriticalDepegRisk } from "@shared/lib/digest-risk";
import {
  admitLiquidityShift,
  type LiquidityShiftRejection,
  type LiquidityShiftSnapshot,
} from "@shared/lib/digest-liquidity-admission";
import { runChunkedInFilter } from "../../lib/db";
import { BLACKLIST_PUBLIC_EVENT_SQL } from "../../lib/blacklist/shared";
import { normalizeDexLiquidityEvidence } from "../../lib/dex-liquidity";
import { getGaugeBand, getGaugeScoreInterval, isGaugeBandRobustToWithheldWeight } from "../../lib/mint-burn-scoring";
import {
  readPublishedMintBurnGauge,
  type PublishedGaugeChain,
  type PublishedGaugeCoin,
} from "../../lib/mint-burn-published-gauge";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { classifyGaugeRegime } from "./prompt/regime";
import { getGaugeRiskTapeTone } from "./digest-risk-tape";
import { computeDigestMintBurnFtqFlows } from "./mint-burn-ftq";
import {
  collectorDegraded,
  collectorResult,
  collectorOk,
  depegSignalKey,
  type CollectorContext,
  type CollectorResult,
  type DigestCurrentPegObservation,
} from "./collectors-shared";
import type { ActiveSafetyScoreCohort } from "../../lib/safety-score-active-source";
import { sortDigestLifecycleFlags, type DigestLifecycleFlag, type DigestLifecycleIncident } from "./lifecycle-review";

function digestQuoteObservedAt(asset: StablecoinData | undefined, legacy: boolean, fixedUsd: boolean): number | null {
  if (!asset || asset.priceSource === "cached") return null;
  if (asset.priceObservedAtMode === "upstream") return asset.priceObservedAt ?? null;
  if (fixedUsd && asset.priceObservedAtMode === "local_fetch" && asset.priceConfidence === "high" &&
    normalizePricingSourceKeys(asset.priceSource).length > 1) return asset.priceObservedAt ?? null;
  if (!legacy || asset.priceObservedAtMode !== undefined) return null;
  // Old producers used priceUpdatedAt for both fetch and upstream clocks. Only a
  // selected feed with a source clock can recover a dated observation.
  const at = asset.priceObservedAt === undefined ? asset.priceUpdatedAt : asset.priceObservedAt;
  if (at == null) return null;
  const distinctSourceClock = asset.priceObservedAt !== undefined || (asset.priceSyncedAt != null && at < asset.priceSyncedAt);
  const sources = normalizePricingSourceKeys(asset.priceSource);
  const verified = sources.length > 0 && sources.every((key) => {
    const feed = getPricingSourceRegistryEntry(key);
    return feed?.supportsUpstreamObservedAt && (feed.requiresObservedAt || distinctSourceClock);
  });
  return verified ? at : null;
}

function getActiveDepegSuppressReason(params: { mcapUsd: number; ageHours: number; bps: number }): string | undefined {
  if (isCriticalDepegRisk(params)) {
    return undefined;
  }
  if (params.mcapUsd < 20_000_000) {
    return "sub-$20M active depeg, too small for a lead unless nothing larger moved";
  }
  // Coin-significance floor (owner-ratified 2026-07-18): sub-$50M coins lead
  // only on break day; after 48h they are one-line coverage at most.
  if (params.ageHours >= 48 && params.mcapUsd < 50_000_000) {
    return "sub-$50M depeg past its break day, lead only on break or resolution day";
  }
  if (params.ageHours >= 168 && params.mcapUsd < 250_000_000) {
    return "week-old mid/small-cap depeg, treat as chronic unless it worsened today";
  }
  if (Math.abs(params.bps) < 50 && params.mcapUsd < 250_000_000) {
    return "low-deviation smaller-cap depeg, weak lead material";
  }
  return undefined;
}

export async function collectActiveDepegs(
  ctx: CollectorContext,
): Promise<
  CollectorResult<{
    activeDepegCount: number | null;
    activeDepegSignalKeys: string[] | null;
    topDepegs: DigestInputData["topDepegs"];
    lifecycleFlags: DigestLifecycleFlag[];
    lifecycleUnavailable: DigestLifecycleIncident[];
  }>
> {
  try {
    const activeDepegs = await ctx.db
      .prepare(
        `SELECT e.id AS event_id, e.stablecoin_id, e.symbol, e.peg_type, e.source, e.direction, e.peak_deviation_bps,
                e.started_at, ${effectiveStartedAtSql("e")} AS effective_started_at, e.ended_at, e.start_price, e.peak_price, e.peg_reference, p.quote_mode,
                e.peak_peg_reference, e.peak_quote_domain, e.peer_basis_json,
                CASE WHEN typeof(e.pending_reason) = 'text' THEN e.pending_reason END AS pending_reason,
                p.audit_verdict, nq.value AS current_native_quote,
                ${reviewedDepegDisputeSql("e")} AS reviewed_dispute,
                CASE WHEN NOT ${reviewedDepegDisputeSql("e")} THEN ${PROJECTED_DEPEG_PEAK_SQL} END AS incident_peak_json
         FROM depeg_events e LEFT JOIN depeg_event_provenance p ON p.event_id = e.id
         LEFT JOIN cache nq ON nq.key = '${NATIVE_EVENT_QUOTE_CACHE_PREFIX}' || e.id
         WHERE e.ended_at IS NULL AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL}`,
      )
      .all<DepegPeakBasisRow & {
        event_id: number;
        stablecoin_id: string;
        effective_started_at: number | null;
        symbol: string;
        peg_type: string | null;
        source: string;
        quote_mode: string | null;
        audit_verdict: string | null;
        reviewed_dispute?: 0 | 1 | null;
        start_price: number | null;
        current_native_quote: string | null;
        direction: "above" | "below";
        peg_reference: number | null;
        incident_peak_json: string | null;
      }>();
    if (!activeDepegs.success || !Array.isArray(activeDepegs.results)) throw new Error("active depeg census unavailable");
    const rows = activeDepegs.results;
    let activeDepegCount = 0;
    const activeDepegSignalKeys: string[] = [];
    let supplyUnavailable = false;
    const admissionIssues = new Set<string>();
    const lifecycleUnavailable: DigestLifecycleIncident[] = [];

    const withImpact = rows.flatMap((row) => {
      if (!ctx.trackedStablecoinIds.has(row.stablecoin_id) || WORKER_FROZEN_IDS.has(row.stablecoin_id)) {
        return [];
      }
      // Superseded incident members never load. Reviewed disputes (own verdict or
      // a reviewed incident member, the og-depeg census rule) stay evidence rows
      // but leave the public count and signal keys, as recovered disputes do.
      if (!isDisputedAuditVerdict(row.audit_verdict) && row.reviewed_dispute !== 1) {
        activeDepegCount++;
        // Signal keys stay on the physical event so active and resolved observations join.
        activeDepegSignalKeys.push(depegSignalKey({ stablecoinId: row.stablecoin_id, startedAt: row.started_at }, "active"));
      }
      const incident = { eventId: row.event_id, stablecoinId: row.stablecoin_id, startedAt: row.started_at };
      const mcapUsd = ctx.mcapById.get(row.stablecoin_id);
      if (mcapUsd == null) {
        supplyUnavailable = true;
        lifecycleUnavailable.push(incident);
        return [];
      }
      const effectiveStartedAt = Number.isSafeInteger(row.effective_started_at) && row.effective_started_at! > 0
        ? row.effective_started_at! : row.started_at;
      const ageHours = Math.max(0, Math.round((ctx.nowSec - effectiveStartedAt) / HOUR_SECONDS));
      const asset = ctx.stablecoinAssetById.get(row.stablecoin_id);
      const quoteEvent = { ...row, peg_reference: row.peg_reference ?? NaN, peg_type: row.peg_type ?? undefined };
      const nativeEvent = isNativePegEvent(quoteEvent);
      const nativeObservation = nativeEvent ? readAdmittedNativeEventObservation(quoteEvent, ctx.nowSec) : null;
      const published: Pick<DigestCurrentPegObservation,
        "currentDeviationBps" | "referenceAdmission" | "admittedDeviationBps" | "pegReference" | "pegReferenceUnavailable" | "currentPriceUnavailable"
      > | undefined = asset?.currentPeg;
      const current = ctx.currentPegObservationById.get(row.stablecoin_id);
      const publishedUnavailable = published?.currentPriceUnavailable || published?.pegReferenceUnavailable ||
        published?.currentDeviationBps === null;
      const observation = !hasPublishedDeviation(current) && (hasPublishedDeviation(published) || publishedUnavailable)
        ? published : current ?? published;
      const admission = ReferenceAdmissionSchema.safeParse(observation?.referenceAdmission).data;
      const legacy = !hasPublishedDeviation(observation);
      const pegCurrency = WORKER_TRACKED_META_BY_ID.get(row.stablecoin_id)?.flags.pegCurrency;
      const observationReference = observation?.pegReference?.valueUsd;
      const currentReference =
        observation?.pegReferenceUnavailable === false &&
        observationReference != null && Number.isFinite(observationReference) && observationReference > 0
          ? observationReference
          : null;
      const fixedUsd = observation?.referenceAdmission == null && currentReference === 1 &&
        (pegCurrency === "USD" || (pegCurrency == null && normalizePegType(row.peg_type ?? undefined) === "peggedUSD"));
      const usdObservedAt = digestQuoteObservedAt(asset, legacy || pegCurrency === "USD", fixedUsd);
      const livePrice = nativeEvent ? nativeObservation?.value ?? null :
        ctx.stablecoinsCacheIsFresh &&
        usdObservedAt != null && Number.isSafeInteger(usdObservedAt) && usdObservedAt > 0 && usdObservedAt <= ctx.nowSec &&
        ctx.nowSec - usdObservedAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
        asset != null && hasUsableCurrentPrice(asset)
          ? asset.price
          : null;
      const priceObservedAt = nativeEvent ? nativeObservation?.observedAt : usdObservedAt;
      const direction = row.direction;
      const incidentPeak = readProjectedDepegPeak(row.incident_peak_json);
      const peakBps = incidentPeak?.peakDeviationBps ?? row.peak_deviation_bps;
      const peakPrice = incidentPeak ? incidentPeak.peakPrice : row.peak_price;
      const peakBasis = incidentPeak ? incidentPeak.peakBasis : readPublicDepegPeakBasis(row).peakBasis;
      const nativePeak = incidentPeak ? incidentPeak.peakQuoteDomain === "native-peg" : !peakBasis && nativeEvent;
      const bps = direction === "below" ? -Math.abs(peakBps) : Math.abs(peakBps);
      const latchedReference =
        typeof row.peg_reference === "number" && Number.isFinite(row.peg_reference) && row.peg_reference > 0
          ? row.peg_reference
          : null;
      const liveReference = nativeEvent ? latchedReference : currentReference;
      const hasUsableQuote = livePrice != null && liveReference != null && (nativeEvent || !observation?.currentPriceUnavailable);
      const projection = projectCurrentPegDeviation(observation, fixedUsd, usdObservedAt);
      const signal = hasUsableQuote && (nativeEvent || legacy) ? deriveDepegSignal(livePrice, liveReference) : null;
      const legacyHeld = !nativeEvent && legacy && projection != null && signal != null &&
        isReferenceDeviationHeld(pegCurrency, priceObservedAt ?? ctx.nowSec, signal.rawBps);
      const matchingAdmission = admission?.status === "admitted" && admission.quoteObservedAtSec === usdObservedAt &&
        admission.decisionAtSec <= ctx.nowSec;
      const currentBps = !hasUsableQuote || legacyHeld ? null
        : nativeEvent ? signal?.bps ?? null
        : legacy || fixedUsd || matchingAdmission ? projection : null;
      const publishesCurrentObservation = currentBps != null;
      const pegReference = publishesCurrentObservation ? liveReference : null;
      if (!publishesCurrentObservation) {
        lifecycleUnavailable.push(incident);
        if (nativeEvent) {
          admissionIssues.add("active-depeg-reference-unavailable");
          admissionIssues.add("active-depeg-native-quote-unavailable");
        } else if (legacyHeld || admission?.status === "held-closed-session") {
          admissionIssues.add("active-depeg-reference-market-closed");
        } else {
          admissionIssues.add("active-depeg-reference-unavailable");
          if (admission && admission.status !== "admitted") {
            admissionIssues.add(`active-depeg-${admission.reason}`);
          }
        }
      }
      const severityBps = currentBps ?? bps;
      const severityBasis: "current" | "peak-fallback" = currentBps != null ? "current" : "peak-fallback";
      const impactScore = getDepegMarketImpactScore(severityBps, mcapUsd);
      return {
        ...incident,
        lifecycleStartedAt: row.started_at,
        // Keep physical fragment start for joins with resolved depegs and triggers;
        // `incidentStartedAt` + `ageHours` carry continuous multi-fragment onset.
        startedAt: row.started_at,
        ...(effectiveStartedAt !== row.started_at ? { incidentStartedAt: effectiveStartedAt } : {}),
        symbol: row.symbol,
        bps,
        direction,
        mcapUsd,
        ageHours,
        impactScore,
        peakBps,
        peakBasis,
        severityBps,
        severityBasis,
        quoteMode: nativeEvent ? "native-peg" as const : "usd" as const,
        ...(nativePeak && peakPrice != null ? { peakPriceNative: peakPrice } : {}),
        ...(nativeEvent && publishesCurrentObservation && livePrice != null ? { currentPriceNative: livePrice } : {}),
        ...(pegReference != null ? { pegReference } : {}),
        // Marks a reference re-read each run, so editions stay comparable while it drifts.
        ...(!nativeEvent && pegReference != null ? { pegReferenceBasis: "current" as const } : {}),
        ...(publishesCurrentObservation && priceObservedAt != null ? { priceObservedAt } : {}),
        ...(currentBps != null ? { currentBps } : {}),
        ...(!nativePeak && peakPrice != null ? { peakPriceUsd: peakPrice } : {}),
        ...(!nativeEvent && publishesCurrentObservation && livePrice != null ? { currentPriceUsd: livePrice } : {}),
        suppressReason: getActiveDepegSuppressReason({ mcapUsd, ageHours, bps: severityBps }),
      };
    });
    withImpact.sort((a, b) => {
      const criticalDelta =
        Number(isCriticalDepegRisk({ bps: b.severityBps, mcapUsd: b.mcapUsd })) -
        Number(isCriticalDepegRisk({ bps: a.severityBps, mcapUsd: a.mcapUsd }));
      return criticalDelta || b.impactScore - a.impactScore || Math.abs(b.severityBps) - Math.abs(a.severityBps);
    });
    const allDepegs = withImpact.map(
        ({
          stablecoinId,
          symbol,
          bps,
          direction,
          mcapUsd,
          startedAt,
          incidentStartedAt,
          ageHours,
          impactScore,
          peakBps,
          peakBasis,
          severityBasis,
          currentBps,
          quoteMode,
          peakPriceNative,
          currentPriceNative,
          pegReference,
          pegReferenceBasis,
          priceObservedAt,
          peakPriceUsd,
          currentPriceUsd,
          suppressReason,
        }) => ({
          stablecoinId,
          symbol,
          bps,
          direction,
          mcapUsd,
          startedAt,
          ...(incidentStartedAt != null ? { incidentStartedAt } : {}),
          ageHours,
          impactScore,
          peakBps,
          ...(peakBasis ? { peakBasis } : {}),
          severityBasis,
          quoteMode,
          ...(peakPriceNative != null ? { peakPriceNative } : {}),
          ...(currentPriceNative != null ? { currentPriceNative } : {}),
          ...(currentBps != null ? { currentBps } : {}),
          ...(pegReference != null ? { pegReference } : {}),
          ...(pegReferenceBasis != null ? { pegReferenceBasis } : {}),
          ...(priceObservedAt != null ? { priceObservedAt } : {}),
          ...(peakPriceUsd != null ? { peakPriceUsd } : {}),
          ...(currentPriceUsd != null ? { currentPriceUsd } : {}),
          ...(suppressReason ? { suppressReason } : {}),
        }),
      );
    const topDepegs = allDepegs.slice(0, ACTIVE_DEPEG_PROMPT_LIMIT);
    if (ctx.evidence) ctx.evidence.activeDepegs = allDepegs;

    // Lifecycle review runs over the FULL open-event set, not the top-8 slice:
    // a stalled collapse must not escape review by ranking ninth.
    const lifecycleFlags = sortDigestLifecycleFlags(withImpact.flatMap((row) =>
      classifyDepegLifecycle([row]).map((flag) => ({
        ...flag,
        eventId: row.eventId,
        startedAt: row.lifecycleStartedAt,
        evaluatedAt: ctx.nowSec,
        priceObservedAt: row.priceObservedAt,
      }))));

    const qualityReasons = [
      ...(supplyUnavailable ? ["active-depeg-supply-unavailable"] : []),
      ...admissionIssues,
    ];
    return collectorResult(
      { activeDepegCount, activeDepegSignalKeys, topDepegs, lifecycleFlags, lifecycleUnavailable },
      [],
      qualityReasons,
    );
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to query active depegs:", error);
    return collectorDegraded({
      activeDepegCount: null, activeDepegSignalKeys: null, topDepegs: [], lifecycleFlags: [], lifecycleUnavailable: [],
    }, "active-depegs-query");
  }
}

type DigestBlacklistActivity = NonNullable<DigestInputData["blacklistActivity"]> & {
  unpricedEventCount: number;
};

const BLACKLIST_ACTIVITY_SQL = `${BLACKLIST_PUBLIC_EVENT_SQL} AND event_type IN ('blacklist', 'destroy')`;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** 30 rolling 24h windows before the current one; empty windows are observed zeros. */
async function readBlacklistBaseline(ctx: CollectorContext): Promise<{ median30dAmountUsd: number | null; median30dEventCount: number | null }> {
  try {
    const windowEnd = ctx.nowSec - DAY_SECONDS;
    const rows = await ctx.db.prepare(
      `SELECT CAST((? - 1 - timestamp) / ${DAY_SECONDS} AS INTEGER) AS bucket,
              COUNT(*) AS event_count,
              COUNT(amount_usd_at_event) AS priced_count,
              TOTAL(amount_usd_at_event) AS amount_usd
       FROM blacklist_events WHERE timestamp >= ? AND timestamp < ? AND ${BLACKLIST_ACTIVITY_SQL}
       GROUP BY bucket`,
    ).bind(windowEnd, windowEnd - 30 * DAY_SECONDS, windowEnd)
      .all<{ bucket: number; event_count: number; priced_count: number; amount_usd: number }>();
    if (!rows.success || !Array.isArray(rows.results)) throw new Error(rows.error ?? "blacklist baseline read failed");
    const counts = Array<number>(30).fill(0);
    const amounts = Array<number>(30).fill(0);
    let hasUnpricedWindow = false;
    for (const row of rows.results) {
      if (!Number.isSafeInteger(row.bucket) || row.bucket < 0 || row.bucket >= 30) continue;
      counts[row.bucket] = row.event_count;
      amounts[row.bucket] = row.amount_usd;
      if (row.priced_count < row.event_count) hasUnpricedWindow = true;
    }
    return {
      median30dAmountUsd: hasUnpricedWindow ? null : median(amounts),
      median30dEventCount: median(counts),
    };
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[daily-digest] Failed to read blacklist 30d baseline:", error);
    return { median30dAmountUsd: null, median30dEventCount: null };
  }
}

export async function collectBlacklistActivity(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestBlacklistActivity | undefined>> {
  try {
    const blRows = await ctx.db
      .prepare(
        `SELECT stablecoin AS symbol, chain_name, event_type, amount_usd_at_event FROM blacklist_events WHERE timestamp >= ? AND timestamp < ? AND ${BLACKLIST_ACTIVITY_SQL} ORDER BY amount_usd_at_event DESC`,
      )
      .bind(ctx.nowSec - DAY_SECONDS, ctx.nowSec)
      .all<{ symbol: string; chain_name: string; event_type: string; amount_usd_at_event: number | null }>();
    const activityEvents = (blRows.results ?? []).filter(
      (event): event is typeof event & { event_type: "blacklist" | "destroy" } =>
        event.event_type === "blacklist" || event.event_type === "destroy",
    );
    if (activityEvents.length === 0) {
      return collectorOk({ eventCount: 0, totalAmountUsd: 0, unpricedEventCount: 0, editorialEligible: false, topEvents: [] });
    }
    const baseline = await readBlacklistBaseline(ctx);
    const split = {
      freezeCount: 0,
      destroyCount: 0,
      freezeAmountUsd: 0,
      destroyAmountUsd: 0,
      freezeUnpricedCount: 0,
      destroyUnpricedCount: 0,
    };
    const byIssuerChain = new Map<string, NonNullable<DigestBlacklistActivity["byIssuerChain"]>[number]>();
    for (const event of activityEvents) {
      const priced = event.amount_usd_at_event != null;
      const amount = event.amount_usd_at_event ?? 0;
      const freeze = event.event_type === "blacklist";
      split[freeze ? "freezeCount" : "destroyCount"] += 1;
      split[freeze ? "freezeAmountUsd" : "destroyAmountUsd"] += amount;
      if (!priced) split[freeze ? "freezeUnpricedCount" : "destroyUnpricedCount"] += 1;
      const key = `${event.symbol}|${event.chain_name}`;
      const group = byIssuerChain.get(key) ??
        { symbol: event.symbol, chain: event.chain_name, eventCount: 0, amountUsd: 0, unpricedEventCount: 0, freezeCount: 0, destroyCount: 0 };
      group.eventCount += 1;
      group.amountUsd += amount;
      if (!priced) group.unpricedEventCount = (group.unpricedEventCount ?? 0) + 1;
      group[freeze ? "freezeCount" : "destroyCount"] += 1;
      byIssuerChain.set(key, group);
    }
    const eventCount = activityEvents.length;
    const unpricedEventCount = activityEvents.filter((event) => event.amount_usd_at_event == null).length;
    // An unknown amount may be larger than the promotion threshold. Treat it
    // as a potential large event so an unrecovered freeze is not silently
    // suppressed as a quiet day; unpricedEventCount carries the uncertainty
    // through the persisted digest quality data.
    const hasLargeEvent = activityEvents.some(
      (event) => event.amount_usd_at_event == null || event.amount_usd_at_event > 10_000_000,
    );
    return collectorOk({
      editorialEligible: eventCount >= 2 || hasLargeEvent,
      eventCount,
      totalAmountUsd: split.freezeAmountUsd + split.destroyAmountUsd,
      unpricedEventCount,
      ...split,
      byIssuerChain: [...byIssuerChain.values()]
        .sort((a, b) => b.amountUsd - a.amountUsd || b.eventCount - a.eventCount)
        .slice(0, 5),
      ...baseline,
      topEvents: activityEvents.slice(0, 5).map((event) => ({
        symbol: event.symbol,
        chain: event.chain_name,
        type: event.event_type,
        amountUsd: event.amount_usd_at_event,
      })),
    });
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to query blacklist events:", error);
    return collectorDegraded(undefined, "blacklist-activity-query");
  }
}

function supplyMoverCheckpoint(row: NativeSupplyHistoryRow | undefined, through: number) {
  const { provenance } = parseSupplyObservationProvenance(row?.supply_provenance);
  const native = provenance?.nativeQuantityUnavailable ? null
    : row && hasNativeSupplyEvidence(row) ? readNativeSupplyCheckpoint(row, through) : undefined;
  return { native, observedAt: provenance?.supplyObservedAt };
}

function legacyUsdDelta(current: number | null | undefined, previous: number | null | undefined) {
  return current != null && previous != null && Number.isFinite(current) && current >= 0 &&
    Number.isFinite(previous) && previous >= 0 ? current - previous : null;
}

export async function collectNativeSupplyMovers(ctx: CollectorContext): Promise<CollectorResult<Pick<DigestInputData,
  "biggestSupplyChange" | "supplyVelocity" | "supplyChanges7d">>> {
  const empty = { biggestSupplyChange: null, supplyChanges7d: [] };
  const cohort = ctx.coreAggregateStablecoinAssets.flatMap((coin) => {
    const mcap = getCirculatingRawOrNull(coin);
    return mcap == null || isOutageFallbackCarry(coin) ? [] : [{
      id: coin.id, symbol: coin.symbol, name: coin.name, mcap, prevWeek: getUsdMarketCapBaselineOrNull(coin, "week"),
    }];
  });
  if (cohort.length === 0) return ctx.coreAggregateStablecoinAssets.length === 0
    ? collectorOk(empty) : collectorDegraded(empty, "supply-movers-unavailable");
  const yesterday = ctx.todayTs - DAY_SECONDS;
  const weekAgo = ctx.todayTs - 7 * DAY_SECONDS;
  type SupplyRow = NativeSupplyHistoryRow & {
    circulating_usd: number;
    valuation_price_usd?: number | null;
    valuation_observed_at_sec?: number | null;
  };
  const readRows = (withNative: boolean) => ctx.db.prepare(`SELECT stablecoin_id, snapshot_date, circulating_usd
          ${withNative ? ", circulating_native, supply_provenance, valuation_price_usd, valuation_observed_at_sec" : ""}
         FROM supply_history WHERE stablecoin_id IN (SELECT value FROM json_each(?))
           AND snapshot_date IN (?, ?, ?)`)
    .bind(JSON.stringify(cohort.map((coin) => coin.id)), ctx.todayTs, yesterday, weekAgo).all<SupplyRow>();
  try {
    const rows = await readRows(true).catch((error: unknown) => {
      if (isMissingNativeSupplyColumn(error)) return readRows(false);
      throw error;
    });
    if (!rows.success) throw new Error(rows.error ?? "Supply history read failed");
    const byCoin = new Map<string, Map<number, SupplyRow>>();
    for (const row of rows.results) {
      const history = byCoin.get(row.stablecoin_id) ?? new Map<number, SupplyRow>();
      history.set(row.snapshot_date, row);
      byCoin.set(row.stablecoin_id, history);
    }
    const top10 = new Set(cohort.slice().sort(compareFiniteDesc((coin: typeof cohort[number]) => coin.mcap))
      .slice(0, 10).map((coin) => coin.id));
    let biggestSupplyChange: DigestInputData["biggestSupplyChange"] = null;
    let biggestAbsChange = 0;
    const supplyChanges7d: NonNullable<DigestInputData["supplyChanges7d"]> = [];
    const supplyVelocity: NonNullable<DigestInputData["supplyVelocity"]> = [];
    let admitted = false;
    for (const coin of cohort) {
      const history = byCoin.get(coin.id);
      const today = history?.get(ctx.todayTs);
      const week = history?.get(weekAgo);
      if (!hasComparableSupplyPerimeter(coin.id, ctx.todayTs, weekAgo)) continue;
      const { native: current, observedAt: currentObservedAt } = supplyMoverCheckpoint(today, ctx.nowSec);
      const { native: weekCheckpoint, observedAt: weekObservedAt } = supplyMoverCheckpoint(week, ctx.nowSec);
      const price = today?.valuation_price_usd;
      const priceAt = today?.valuation_observed_at_sec;
      if (current === null || weekCheckpoint === null ||
          (currentObservedAt != null && weekObservedAt != null && weekObservedAt >= currentObservedAt) ||
          (price != null && (!Number.isFinite(price) || price <= 0)) ||
          (priceAt != null && (!Number.isSafeInteger(priceAt) || priceAt < ctx.todayTs - SUPPLY_SNAPSHOT_MAX_AGE_SEC ||
            priceAt > ctx.nowSec))) continue;
      const quantityEvidence = current && weekCheckpoint && price != null && priceAt != null ? {
        basis: "native-quantity" as const, current, weekAgo: weekCheckpoint,
        valuationPriceUsd: price, valuationObservedAt: priceAt,
      } : undefined;
      const weeklyChange = quantityEvidence
        ? (quantityEvidence.current.quantity - quantityEvidence.weekAgo.quantity) * quantityEvidence.valuationPriceUsd
        : legacyUsdDelta(coin.mcap, coin.prevWeek);
      if (weeklyChange != null && Number.isFinite(weeklyChange)) {
        admitted = true;
        if (coin.mcap > 1_000_000) {
          supplyChanges7d.push({ stablecoinId: coin.id, coin: coin.symbol, change7d: weeklyChange, quantityEvidence });
          if (Math.abs(weeklyChange) > biggestAbsChange) {
            biggestAbsChange = Math.abs(weeklyChange);
            biggestSupplyChange = { id: coin.id, symbol: coin.symbol, name: coin.name, changeUsd: weeklyChange,
              currentMcap: coin.mcap, quantityEvidence };
          }
        }
      }

      const yesterdayRow = history?.get(yesterday);
      if (!top10.has(coin.id) || !hasComparableSupplyPerimeter(coin.id, ctx.todayTs, yesterday)) continue;
      const { native: dayAgo, observedAt: dayObservedAt } = supplyMoverCheckpoint(yesterdayRow, ctx.nowSec);
      if (dayAgo === null || (currentObservedAt != null && dayObservedAt != null && dayObservedAt >= currentObservedAt)) continue;
      const velocityEvidence = quantityEvidence && dayAgo ? { ...quantityEvidence, dayAgo } : undefined;
      const change7d = velocityEvidence ? weeklyChange : legacyUsdDelta(today?.circulating_usd, week?.circulating_usd);
      const change1d = velocityEvidence
        ? (velocityEvidence.current.quantity - velocityEvidence.dayAgo.quantity) * velocityEvidence.valuationPriceUsd
        : legacyUsdDelta(today?.circulating_usd, yesterdayRow?.circulating_usd);
      if (change1d == null || change7d == null || !Number.isFinite(change1d) || !Number.isFinite(change7d)) continue;
      admitted = true;
      const directionReversed = Math.sign(change1d) === -Math.sign(change7d) && change1d !== 0 && change7d !== 0;
      const sameDirection = Math.sign(change1d) === Math.sign(change7d) && change7d !== 0;
      const velocityRatio = change7d !== 0 ? Math.abs(change1d / (change7d / 7)) : 0;
      const materialDay = Math.abs(change1d) >= 1_000_000 && Math.abs(change1d) >= coin.mcap * 0.001;
      const materialWeek = Math.abs(change7d) >= 10_000_000 && Math.abs(change7d) >= coin.mcap * 0.002;
      const signal = directionReversed && materialDay ? "reversed"
        : sameDirection && velocityRatio > 2.5 && materialDay ? "accelerating"
        : sameDirection && velocityRatio < 0.4 && materialWeek ? "decelerating" : null;
      if (signal != null) supplyVelocity.push({ stablecoinId: coin.id, coin: coin.symbol, change1d, change7d,
        signal, quantityEvidence: velocityEvidence });
    }
    return admitted ? collectorOk({ biggestSupplyChange, supplyChanges7d, supplyVelocity: supplyVelocity.length ? supplyVelocity : undefined })
      : collectorDegraded(empty, "supply-movers-unavailable");
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to read native supply checkpoints:", error);
    return collectorDegraded(empty, "supply-velocity-query");
  }
}

export async function collectResolvedDepegs(
  ctx: CollectorContext,
): Promise<CollectorResult<{
  resolvedDepegCount: number | null;
  resolvedDepegSignalKeys: string[] | null;
  resolvedDepegs: DigestInputData["resolvedDepegs"];
}>> {
  try {
    // Recovery evidence is uncapped. Only the prompt presentation below applies
    // market-cap, peak-size and top-N filters.
    const cutoff24h = ctx.nowSec - DAY_SECONDS;
    const eligibleIds = [...ctx.trackedStablecoinIds];
    const resolvedRows = await ctx.db
      .prepare(
        `SELECT e.id, e.symbol, e.direction, e.peak_deviation_bps, e.started_at, e.ended_at,
                e.stablecoin_id, e.peg_type, e.close_reason, e.recovery_price, e.recovery_peg_reference,
                e.recovery_first_seen_at, e.recovery_confirmed_first_in_band_at,
                e.price_coverage_json, e.last_trusted_price_at, e.price_coverage_gap_started_at,
                e.admitted_coverage_json, e.disposition
         FROM depeg_events e
         WHERE e.ended_at IS NOT NULL AND e.ended_at >= ?
           AND e.stablecoin_id IN (SELECT value FROM json_each(?))
           AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL} AND NOT ${reviewedDepegDisputeSql("e")}
         ORDER BY ABS(e.peak_deviation_bps) DESC`,
      )
      .bind(cutoff24h, JSON.stringify(eligibleIds))
      .all<Parameters<typeof admittedDepegRecoveryAt>[0] & {
        symbol: string;
        direction: "above" | "below";
        peak_deviation_bps: number;
      }>();
    if (resolvedRows.success !== true || !Array.isArray(resolvedRows.results)) {
      throw new Error(resolvedRows.error ?? "Resolved depeg read failed");
    }
    let supplyUnavailable = false;

    const recoveredRows = resolvedRows.results.flatMap((row) => {
      if (!ctx.trackedStablecoinIds.has(row.stablecoin_id) || WORKER_FROZEN_IDS.has(row.stablecoin_id)) return [];
      const recoveryAt = admittedDepegRecoveryAt(row, { inferLegacyClose: true });
      return recoveryAt != null && row.ended_at != null && row.ended_at >= cutoff24h && row.ended_at <= ctx.nowSec
        ? [{ ...row, recoveryAt }] : [];
    });
    const recovered = recoveredRows.flatMap((row) => {
        const mcapUsd = ctx.mcapById.get(row.stablecoin_id);
        if (mcapUsd == null) {
          supplyUnavailable = true;
          return [];
        }
        return [{
          stablecoinId: row.stablecoin_id,
          symbol: row.symbol,
          peakBps: Math.abs(row.peak_deviation_bps),
          direction: row.direction,
          durationHours: Math.round((row.recoveryAt - row.started_at) / HOUR_SECONDS),
          mcapUsd,
          startedAt: row.started_at,
          endedAt: row.recoveryAt,
          impactScore: getDepegMarketImpactScore(row.peak_deviation_bps, mcapUsd),
        }];
      });
    if (ctx.evidence) ctx.evidence.recoveredDepegs = recovered;
    const candidates = recovered
      .filter((row) => row.mcapUsd > 20_000_000 && row.peakBps > 100)
      .sort((a, b) => b.impactScore - a.impactScore)
      .slice(0, 5);

    return collectorResult(
      {
        resolvedDepegCount: recoveredRows.length,
        resolvedDepegSignalKeys: recoveredRows.map((row) => depegSignalKey({ stablecoinId: row.stablecoin_id, startedAt: row.started_at }, "resolved")),
        resolvedDepegs: candidates.length > 0 ? candidates : undefined,
      },
      [],
      supplyUnavailable ? ["resolved-depeg-supply-unavailable"] : [],
    );
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to query resolved depegs:", error);
    return collectorDegraded({ resolvedDepegCount: null, resolvedDepegSignalKeys: null, resolvedDepegs: undefined }, "resolved-depegs-query");
  }
}

export async function collectMintBurnFlows(
  ctx: CollectorContext,
  safetyCohort?: ActiveSafetyScoreCohort,
): Promise<CollectorResult<DigestInputData["mintBurnFlows"]>> {
  const degradedReasons: string[] = [];
  try {
    // The Bank Run Gauge has one producer: the mint/burn flows API publishes it
    // over the tracked-pair universe with tracked-chain mcap weighting. The
    // digest re-bins that publication instead of recomputing a second composite
    // from `mint_burn_hourly` over a different universe and mcap basis.
    const published = await readPublishedMintBurnGauge(ctx.db, ctx.nowSec);
    if (published.kind !== "ok") {
      // Every non-ok gauge outcome carries a machine-readable reason. An
      // absent publication is attributable too: the critical lane publishes
      // every 30 minutes, so a missing row means the producer stopped or the
      // cache was dropped, not that the section is silently optional. The
      // digest still publishes without the section, so absence is a named
      // quality finding; a broken publication is a collector failure.
      const reason = `mint-burn-gauge-${published.reason}`;
      return published.reason === "missing"
        ? collectorResult(undefined, degradedReasons, [reason])
        : collectorResult(undefined, [...degradedReasons, reason]);
    }
    const { gauge } = published;
    if (gauge.stale) {
      degradedReasons.push("mint-burn-gauge-stale");
    }
    const gaugeScore = gauge.score;
    if (gaugeScore === null) return collectorResult(undefined, degradedReasons, ["mint-burn-gauge-unavailable"]);
    // Valuation completeness (D11-2): the digest never restates a flow claim
    // that missing USD valuation could alter. Weight withheld from the score is
    // tolerated only when every possible score preserves bands, regime and tape tone; a
    // withheld count without published weights (older producer) is unbounded.
    // A publication predating completeness is used but named.
    const qualityReasons: string[] = [];
    const dataNotes: string[] = [];
    if (gauge.partialValuationInputs !== null && gauge.partialValuationInputs > 0) {
      const bandRobust = gauge.partialValuationMcapUsd !== null && gauge.scoredMcapUsd !== null
        && isGaugeBandRobustToWithheldWeight({
          score: gaugeScore,
          scoredMcapUsd: gauge.scoredMcapUsd,
          withheldMcapUsd: gauge.partialValuationMcapUsd,
        });
      const interval = gauge.partialValuationMcapUsd !== null && gauge.scoredMcapUsd !== null
        ? getGaugeScoreInterval({ score: gaugeScore, scoredMcapUsd: gauge.scoredMcapUsd, withheldMcapUsd: gauge.partialValuationMcapUsd })
        : null;
      const decisionsRobust = interval !== null && interval.every((bound) =>
        classifyGaugeRegime(bound) === classifyGaugeRegime(gaugeScore)
        && getGaugeRiskTapeTone(bound) === getGaugeRiskTapeTone(gaugeScore));
      if (!bandRobust || !decisionsRobust) {
        return collectorResult(undefined, degradedReasons, ["mint-burn-gauge-valuation-partial"]);
      }
      // Proven invariant: no possible withheld value changes band, regime or
      // tape tone, so it is a caveat for the record, not a degraded source.
      dataNotes.push(`mint-burn-gauge-valuation-partial-band-stable: ${gauge.partialValuationInputs} weighted coin(s) withheld; band, regime and tape tone hold at every bound`);
    }
    if (gauge.partialValuationInputs === null) qualityReasons.push("mint-burn-valuation-unknown");

    const ftqFlows = await computeDigestMintBurnFtqFlows(
      ctx.db,
      gauge.coins.map((coin) => ({
        id: coin.id,
        knownNetUsd: coin.net24hUsd,
        valuation: coin.valuation24h,
        classification: coin.classification24h,
        window24hComplete: coin.scanCoverage?.window24h.complete ?? null,
      })),
      // The producer publication that decided which coins have a published flow.
      gauge.publication,
      safetyCohort,
    );
    if (ftqFlows.kind === "unavailable") {
      if (ftqFlows.reason === "valuation-incomplete") qualityReasons.push("mint-burn-ftq-valuation-incomplete");
      else degradedReasons.push(`mint-burn-ftq:${ftqFlows.reason}`);
    }

    // Pressure needs complete baseline evidence as well as the current window.
    const pressureCoins = gauge.coins
      .filter(
        (coin): coin is PublishedGaugeCoin & { intensity: number; net24hUsd: number } =>
          coin.intensity !== null
          && Math.abs(coin.intensity) > 20
          && coin.net24hUsd !== null
          && coin.valuation24h.completeness === "complete"
          && coin.baselineValuation === "complete"
          && (!coin.classification24h || coin.classification24h.completeness === "complete")
          && (!coin.baselineClassification || coin.baselineClassification.completeness === "complete"),
      );
    const supplyById = new Map<string, Map<number, DigestFlowSupplySnapshot>>();
    const supplyWindow = gauge.window && gauge.window.end <= ctx.nowSec ? gauge.window : null;
    const supplyEnd = supplyWindow ? Math.floor(supplyWindow.end / DAY_SECONDS) * DAY_SECONDS : null;
    const confirmationCoins = pressureCoins.filter((coin) => getMintBurnPressureRejection({
      stablecoinId: coin.id, net24hUsd: coin.net24hUsd, gaugeWeightUsd: coin.gaugeWeightUsd, window: null,
    }) === "supply-unavailable");
    if (confirmationCoins.length > 0 && supplyEnd != null) {
      try {
        type SupplyRow = { stablecoin_id: string; snapshot_date: number; circulating_usd: number | null; supply_provenance: string | null };
        const rows: SupplyRow[] = [];
        // The safe IN chunk (90) leaves room for the two date binds. A failed
        // chunk rejects the whole read, so no partial confirmation is used.
        await runChunkedInFilter(
          confirmationCoins.map((coin) => coin.id),
          (inClauseSql) => `SELECT stablecoin_id, snapshot_date, circulating_usd, supply_provenance FROM supply_history WHERE stablecoin_id IN (${inClauseSql}) AND snapshot_date IN (?, ?)`,
          async (sql, binds) => {
            const page = await ctx.db.prepare(sql).bind(...binds, supplyEnd - DAY_SECONDS, supplyEnd).all<SupplyRow>();
            rows.push(...(page.results ?? []));
          },
        );
        for (const row of rows) {
          const byDate = supplyById.get(row.stablecoin_id) ?? new Map<number, DigestFlowSupplySnapshot>();
          byDate.set(row.snapshot_date, {
            snapshotDate: row.snapshot_date,
            circulatingUsd: row.circulating_usd,
            coverage: classifySupplyCoverage(parseSupplyObservationProvenance(row.supply_provenance).provenance),
          });
          supplyById.set(row.stablecoin_id, byDate);
        }
      } catch (error) {
        logWorkerEventArgs("handler", "error", "[daily-digest] Failed to confirm mint-burn pressure supply:", error);
        degradedReasons.push("mint-burn-pressure-supply-query");
      }
    }
    const gaugeShare = (coin: PublishedGaugeCoin): number | null =>
      coin.gaugeWeightUsd != null && gauge.scoredMcapUsd != null && gauge.scoredMcapUsd > 0
        && coin.gaugeWeightUsd >= 0 && coin.gaugeWeightUsd <= gauge.scoredMcapUsd
        ? coin.gaugeWeightUsd / gauge.scoredMcapUsd : null;
    const hasCompleteCoinValuation = (coin: PublishedGaugeCoin): boolean =>
      coin.valuation24h.completeness === "complete"
      && coin.baselineValuation === "complete"
      && (!coin.classification24h || coin.classification24h.completeness === "complete")
      && (!coin.baselineClassification || coin.baselineClassification.completeness === "complete");
    const rejectedPressureIds = new Set<string>();
    const topPressure = pressureCoins
      .filter((coin) => {
        const snapshots = supplyById.get(coin.id);
        const rejection = getMintBurnPressureRejection({
          stablecoinId: coin.id,
          net24hUsd: coin.net24hUsd,
          gaugeWeightUsd: coin.gaugeWeightUsd,
          window: supplyWindow,
          previous: supplyEnd == null ? undefined : snapshots?.get(supplyEnd - DAY_SECONDS),
          current: supplyEnd == null ? undefined : snapshots?.get(supplyEnd),
        });
        if (rejection) {
          rejectedPressureIds.add(coin.id);
          qualityReasons.push(`mint-burn-pressure-${rejection}`);
          return false;
        }
        // Intensity is relative to the coin's own baseline: a tiny coin can max
        // it on dust. Restate only flows material in dollars or gauge weight.
        return Math.abs(coin.net24hUsd) >= Math.max(10_000_000, (ctx.mcapById.get(coin.id) ?? 0) * 0.0025)
          || isMaterialDigestGaugeShare(gaugeShare(coin));
      })
      .sort((a, b) => Math.abs(b.intensity) - Math.abs(a.intensity) || Math.abs(b.net24hUsd) - Math.abs(a.net24hUsd))
      .slice(0, 3)
      .map((coin) => {
        const gaugeWeightShare = gaugeShare(coin);
        // Gross-to-gross ratio: baselineDailyAbsUsd is historical 30d daily gross (mint + burn).
        const baselineMultiple = coin.gross24hUsd != null && coin.baselineDailyAbsUsd != null && coin.baselineDailyAbsUsd > 0
          ? coin.gross24hUsd / coin.baselineDailyAbsUsd
          : null;
        return {
          stablecoinId: coin.id, symbol: coin.symbol, intensity: coin.intensity, net24hUsd: coin.net24hUsd,
          ...(baselineMultiple != null ? { baselineMultiple } : {}),
          ...(baselineMultiple != null && coin.baselineDataDays != null ? { baselineDataDays: coin.baselineDataDays } : {}),
          gaugeWeightShare,
          gaugeContributionPts: gaugeWeightShare == null ? null : coin.intensity * gaugeWeightShare,
        };
      });
    // Exact linear attribution of the published score over its scored rows.
    const scoredCoins = gauge.coins.flatMap((coin) => {
      const share = gaugeShare(coin);
      return coin.intensity !== null && share !== null ? [{ coin, share, contributionPts: coin.intensity * share }] : [];
    });
    const topContributors = scoredCoins
      .filter(({ coin, share, contributionPts }) =>
        coin.net24hUsd !== null
        && !rejectedPressureIds.has(coin.id)
        && hasCompleteCoinValuation(coin)
        && isMaterialDigestGaugeShare(share)
        && Math.abs(contributionPts) >= 0.5)
      .sort((a, b) => Math.abs(b.contributionPts) - Math.abs(a.contributionPts))
      .slice(0, 3)
      .map(({ coin, contributionPts }) => ({
        stablecoinId: coin.id, symbol: coin.symbol, contributionPts, net24hUsd: coin.net24hUsd!, intensity: coin.intensity!,
      }));
    let coreMcapUsd = 0;
    const coreCoverageComplete = ctx.coreSupplyCoverageComplete === true;
    if (coreCoverageComplete) {
      for (const coin of ctx.coreAggregateStablecoinAssets) {
        if (isOutageFallbackCarry(coin)) continue;
        coreMcapUsd += ctx.mcapById.get(coin.id) ?? 0;
      }
    }
    const scoredShare = coreCoverageComplete && gauge.scoredMcapUsd != null && coreMcapUsd > 0
      ? (gauge.scoredMcapUsd / coreMcapUsd) * 100
      : null;

    // Published chains arrive sorted by absolute 24h net flow; only complete nets are restated.
    const topChains = gauge.chains
      .filter((chain): chain is PublishedGaugeChain & { net24hUsd: number } =>
        chain.net24hUsd !== null && chain.valuation === "complete")
      .slice(0, 3)
      .map((chain) => ({ chainId: chain.chainId, netUsd: chain.net24hUsd }));

    return collectorResult({
      gaugeScore,
      gaugeBand: getGaugeBand(gaugeScore),
      provenance: { window: gauge.window, publishedAt: gauge.publishedAt, updatedAt: gauge.updatedAt },
      classificationSource:
        ftqFlows.kind === "ok"
          ? "safety-score-v9-publication"
          : "unavailable",
      classificationReason: ftqFlows.kind === "ok" ? null : ftqFlows.reason,
      safetyScoreIdentity: ftqFlows.safetyScoreIdentity,
      flightToQuality: { active: ftqFlows.active, safeNetUsd: ftqFlows.safeNet24h, riskyNetUsd: ftqFlows.riskyNet24h },
      // A share above 100% means the two universes disagree: unavailable, not capped.
      scoredShareOfMarketPct: scoredShare != null && scoredShare <= 100 ? scoredShare : null,
      usdtOutsideGauge: !scoredCoins.some(({ coin }) => coin.id === "usdt-tether"),
      topContributors,
      topPressure,
      topChains,
    }, degradedReasons, qualityReasons, dataNotes);
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect mint-burn flows:", error);
    degradedReasons.push("mint-burn-gauge-read");
    return collectorResult(undefined, degradedReasons);
  }
}

export async function collectLiquidityShifts(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestInputData["liquidityShifts"]>> {
  const degradedReasons: string[] = [];
  try {
    const lookbackStart = ctx.yesterdayTs - 2 * DAY_SECONDS;
    const rows = await ctx.db
      .prepare(
        `SELECT h.stablecoin_id, h.liquidity_score, h.total_tvl_usd, h.snapshot_date,
                h.coverage_class, h.coverage_confidence, h.methodology_version
         FROM dex_liquidity_history h
         WHERE h.snapshot_date <= ? AND h.snapshot_date > ?
           AND h.liquidity_score IS NOT NULL
         ORDER BY h.stablecoin_id, h.snapshot_date DESC`,
      )
      .bind(ctx.yesterdayTs, lookbackStart)
      .all<{
        stablecoin_id: string;
        liquidity_score: number;
        total_tvl_usd: number;
        snapshot_date: number;
        coverage_class: string | null;
        coverage_confidence: number | null;
        methodology_version: string | null;
      }>();

    type LiqRow = (typeof rows.results)[number];
    const byId = new Map<string, { latest?: LiqRow; previous?: LiqRow }>();
    for (const row of rows.results ?? []) {
      let evidence;
      try {
        evidence = normalizeDexLiquidityEvidence(row);
      } catch {
        degradedReasons.push("liquidity-invalid-coverage-evidence");
        continue;
      }
      row.coverage_class = evidence.coverageClass;
      row.coverage_confidence = evidence.coverageConfidence;
      const entry = byId.get(row.stablecoin_id) ?? {};
      if (!entry.latest) entry.latest = row;
      else if (!entry.previous) entry.previous = row;
      byId.set(row.stablecoin_id, entry);
    }

    const toSnapshot = (row: LiqRow): LiquidityShiftSnapshot => ({
      snapshotDate: row.snapshot_date,
      liquidityScore: row.liquidity_score,
      totalTvlUsd: row.total_tvl_usd,
      coverageClass: row.coverage_class,
      coverageConfidence: row.coverage_confidence,
      methodologyVersion: row.methodology_version,
    });
    const shifts: NonNullable<DigestInputData["liquidityShifts"]> = [];
    const evidenceRows: NonNullable<NonNullable<CollectorContext["evidence"]>["liquidity"]> = [];
    const rejections = new Set<LiquidityShiftRejection>();
    let supplyUnavailable = false;
    for (const [id, { latest, previous }] of byId) {
      if (!latest || !previous) continue;
      const delta = latest.liquidity_score - previous.liquidity_score;
      if (Math.abs(delta) < 8) continue;

      const mcapUsd = ctx.mcapById.get(id);
      if (mcapUsd == null) {
        supplyUnavailable = true;
        continue;
      }
      if (mcapUsd < 10_000_000) continue;

      const coin = ctx.stablecoinAssetById.get(id);
      if (!coin) continue;

      // Fail closed: an inadmissible pair yields no signal at all. The prompt
      // renders raw TVL evidence, so a hedged shift is still quotable.
      const admission = admitLiquidityShift(toSnapshot(latest), toSnapshot(previous));
      if (!admission.admissible) {
        rejections.add(admission.rejection!);
        logWorkerEventArgs(
          "handler",
          "info",
          `[daily-digest] Rejected ${coin.symbol} liquidity shift: ${admission.rejection} ` +
            `(score ${previous.liquidity_score}->${latest.liquidity_score}, ` +
            `tvl ${previous.total_tvl_usd}->${latest.total_tvl_usd}, ` +
            `coverage ${previous.coverage_class}/${latest.coverage_class}, ` +
            `methodology ${previous.methodology_version}->${latest.methodology_version})`,
        );
        continue;
      }

      evidenceRows.push({ stablecoinId: id, symbol: coin.symbol, currentScore: latest.liquidity_score });
      shifts.push({
        stablecoinId: id,
        symbol: coin.symbol,
        currentScore: latest.liquidity_score,
        previousScore: previous.liquidity_score,
        scoreDelta: delta,
        currentTvl: latest.total_tvl_usd,
        previousTvl: previous.total_tvl_usd,
        mcapUsd,
        tvlChangePct: admission.tvlChangePct,
        expectedScoreDeltaFromTvl: admission.expectedScoreDeltaFromTvl,
        coverageClass: latest.coverage_class ?? "unknown",
        coverageConfidence: latest.coverage_confidence ?? 0,
      });
    }

    // Surface the drop so the prompt's data-quality block and the status page
    // record that a liquidity story was withheld rather than never existed.
    // A deliberately withheld story is soft quality, never a degraded run.
    const withheldStoryReasons: string[] = [...rejections].map((rejection) => `liquidity-shift-${rejection}`);
    if (supplyUnavailable) withheldStoryReasons.push("liquidity-shift-supply-unavailable");

    shifts.sort((a, b) => Math.abs(b.scoreDelta) * b.mcapUsd - Math.abs(a.scoreDelta) * a.mcapUsd);
    if (ctx.evidence) ctx.evidence.liquidity = evidenceRows;
    return collectorResult(
      shifts.length > 0 ? shifts.slice(0, 5) : undefined,
      degradedReasons,
      withheldStoryReasons,
    );
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect liquidity shifts:", error);
    degradedReasons.push("liquidity-shifts-query");
    return collectorResult(undefined, degradedReasons);
  }
}

/**
 * Seven-day chain rotation from the already-loaded stablecoins cache (no D1
 * reads). A coin enters a chain's change only with both chain observations;
 * an unavailable chain value is never a zero.
 */
export function computeChainSupplyRotation(ctx: CollectorContext): DigestInputData["chainSupplyRotation"] {
  const chains = new Map<string, {
    currentMcapUsd: number; change7dUsd: number; baseUsd: number;
    movers: { stablecoinId: string; symbol: string; change7dUsd: number }[];
  }>();
  for (const coin of ctx.coreAggregateStablecoinAssets) {
    if (isOutageFallbackCarry(coin)) continue;
    for (const [key, row] of Object.entries(coin.chainCirculating ?? {})) {
      const prev = row.circulatingPrevWeek;
      if (row.current == null || !Number.isFinite(row.current) || prev == null || !Number.isFinite(prev)) continue;
      const chainId = row.chainId ?? key;
      const chain = chains.get(chainId) ?? { currentMcapUsd: 0, change7dUsd: 0, baseUsd: 0, movers: [] };
      const change = row.current - prev;
      chain.currentMcapUsd += row.current;
      chain.change7dUsd += change;
      chain.baseUsd += prev;
      if (change !== 0) chain.movers.push({ stablecoinId: coin.id, symbol: coin.symbol, change7dUsd: change });
      chains.set(chainId, chain);
    }
  }
  const rows = [...chains]
    .filter(([, chain]) => chain.change7dUsd !== 0)
    .sort(([, a], [, b]) => Math.abs(b.change7dUsd) - Math.abs(a.change7dUsd))
    .slice(0, 5)
    .map(([chainId, chain]) => ({
      chainId,
      currentMcapUsd: chain.currentMcapUsd,
      change7dUsd: chain.change7dUsd,
      change7dPct: chain.baseUsd > 0 ? (chain.change7dUsd / chain.baseUsd) * 100 : null,
      topMovers: chain.movers.sort((a, b) => Math.abs(b.change7dUsd) - Math.abs(a.change7dUsd)).slice(0, 2),
    }));
  return rows.length > 0 ? rows : undefined;
}
