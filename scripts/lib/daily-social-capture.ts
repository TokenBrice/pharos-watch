import { z } from "zod";
import { DailySocialSnapshotSchema, formatDailySocialValue, type DailySocialSnapshot, type DailySocialTopic } from "@shared/lib/daily-social";
import { getCirculatingRawOrNull, getPrevWeekRawOrNull } from "@shared/lib/supply";
import { isFreshnessWarningHeader } from "@shared/lib/warning-headers";
import {
  StablecoinListResponseSchema,
  type StablecoinData
} from "@shared/types/supply";
import {
  DexLiquidityMapSchema,
  type DexLiquidityMap,
} from "@shared/types/dex-liquidity";
import {
  DexLiquidityHistoryResponseSchema,
  type DexLiquidityHistoryPoint,
} from "@shared/types/dex-liquidity-history";
import {
  DepegEventsResponseSchema,
  type DepegEvent
} from "@shared/types/peg";
import { YieldRankingsResponseSchema, type YieldRankingsResponse } from "@shared/types/yield";
import type { ReportCardsV9Response } from "@shared/types/report-cards-v9";
import { ReportCardsV9ReaderResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { ReportCardGradeSchema } from "@shared/types/report-card-grade";
import { buildMaintenanceApiRequest } from "./maintenance-api";
import { classifyDepegClosure } from "@shared/lib/depeg-closure";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";

const DAY = 86400;
const WEEK = 7 * DAY;
export type DailySocialEdition = { editionDate: string; scheduledAt: number };
type Base = DailySocialEdition & { capturedAt: number; asOf: number } & Partial<Pick<DailySocialSnapshot, "safetyAsOf" | "safetyPublicationId">>;
type Content = Pick<DailySocialSnapshot, "topic" | "title" | "subtitle" | "unit" | "rows" | "methodology"> & Partial<Pick<DailySocialSnapshot, "highlights" | "source">>;
const usd = (value: number) => formatDailySocialValue(value, "usd");
function finish(base: Base, content: Content): DailySocialSnapshot {
  return DailySocialSnapshotSchema.parse({ schemaVersion: 1, highlights: [], source: "Pharos API", ...base, ...content });
}
function fresh(timestamp: number, now: number, maxAge = 7200): boolean {
  return Number.isInteger(timestamp) && timestamp > 0 && timestamp <= now + 60 && now - timestamp <= maxAge;
}
export function eligibleSocialAssets(assets: readonly StablecoinData[], now: number): StablecoinData[] {
  return assets.filter((asset) => {
    const supply = getCirculatingRawOrNull(asset);
    return !asset.frozen && !asset.supplyRestored && supply !== null && supply > 0
      && (asset.supplyObservedAt == null || fresh(asset.supplyObservedAt, now, 3600));
  });
}

export function buildMarketSocial(topic: "market-growth" | "market-share" | "market-overview", assets: readonly StablecoinData[], base: Base): DailySocialSnapshot {
  const eligible = eligibleSocialAssets(assets, base.capturedAt).flatMap((asset) => {
    const current = getCirculatingRawOrNull(asset);
    return current === null ? [] : [{ ...asset, current }];
  });
  const cohort = eligible.flatMap((asset) => {
    const previous = getPrevWeekRawOrNull(asset);
    return previous === null || previous <= 0 ? [] : [{ ...asset, previous }];
  });
  const total = cohort.reduce((sum, asset) => sum + asset.current, 0);
  const previousTotal = cohort.reduce((sum, asset) => sum + asset.previous, 0);
  if (!eligible.length || (topic !== "market-overview" && (!total || !previousTotal))) throw new Error("No comparable market data");
  if (topic === "market-overview") {
    return finish(base, { topic, title: "The stablecoin market, today", subtitle: "Largest tracked assets by circulating market cap", unit: "usd",
      rows: [...eligible].sort((a, b) => b.current - a.current || a.id.localeCompare(b.id)).slice(0, 5).map((asset) => ({ id: asset.id, name: asset.name, symbol: asset.symbol, value: asset.current, context: "Circulating market cap" })),
      highlights: [{ label: "Eligible tracked assets", value: String(eligible.length) }],
      methodology: "Current circulating market caps as published by Pharos. Frozen, restored and stale observed supplies excluded. Asset caps are not a deduplicated ecosystem total.", source: "Pharos · circulating supply" });
  }
  const changes = cohort.filter((asset) => asset.current >= 10_000_000).map((asset) => {
    const { current, previous } = asset;
    return { id: asset.id, name: asset.name, symbol: asset.symbol,
      value: topic === "market-growth" ? current - previous : 100 * (current / total - previous / previousTotal),
      ...(topic === "market-share" ? { shareBeforePct: 100 * previous / previousTotal, shareAfterPct: 100 * current / total } : {}),
      context: topic === "market-growth" ? `${((current / previous - 1) * 100).toFixed(2)}% in 7d · ${usd(current)} cap` : `${(current / total * 100).toFixed(2)}% of comparable cohort today` };
  }).sort((a, b) => b.value - a.value || a.id.localeCompare(b.id));
  const rows = topic === "market-growth" ? changes.filter((row) => row.value > 0).slice(0, 5)
    : [...changes.filter((row) => row.value > 0).slice(0, 3), ...changes.filter((row) => row.value < 0).sort((a, b) => a.value - b.value || a.id.localeCompare(b.id)).slice(0, 2)];
  return finish(base, { topic, title: topic === "market-growth" ? "This week's market-cap growers" : "This week's market-share movers",
    subtitle: topic === "market-share" ? "Share a week ago → share today · same tracked-asset cohort" : "7-day change · $10M+ current market cap · comparable tracked assets", unit: topic === "market-growth" ? "usd" : "percentage-points",
    rows: rows.length ? rows : [{ id: "no-movers", name: topic === "market-growth" ? "Qualifying gainers" : "Qualifying movers", value: 0, context: "No qualifying changes among eligible tracked assets" }],
    ...(rows.length ? {} : { unit: "count" as const }),
    highlights: [{ label: "Comparable cohort", value: `${cohort.length} assets` }],
    methodology: topic === "market-growth" ? "Ranked by dollars added over seven days, not price returns. Valid positive baselines only; frozen, restored and stale observed supplies excluded."
      : "Three largest percentage-point gains and two largest losses in share of the same eligible asset cohort at both dates. Not whole-market share; wrappers may overlap underlying supply. Frozen, restored and stale observed supplies excluded.", source: "Pharos · circulating supply" });
}

export function buildLiquiditySocial(map: DexLiquidityMap, histories: Record<string, DexLiquidityHistoryPoint[]>, assets: readonly StablecoinData[], base: Base): DailySocialSnapshot {
  const names = new Map(eligibleSocialAssets(assets, base.capturedAt).map((asset) => [asset.id, asset]));
  const candidates = Object.entries(map).flatMap(([id, current]) => {
    const asset = names.get(id);
    const tvl = current.totalTvlUsd;
    // Unavailable (null) TVL is not a comparable observation on either side.
    if (!asset || !fresh(current.updatedAt, base.capturedAt) || !current.trendworthy || !current.hasMeasuredLiquidityEvidence || current.warning || tvl == null || tvl <= 0) return [];
    const target = current.updatedAt - WEEK;
    const previous = (histories[id] ?? []).flatMap((point) => point.trendworthy && point.hasMeasuredLiquidityEvidence && point.methodologyVersion === current.methodologyVersion && point.coverageClass === current.coverageClass && point.tvl != null && point.tvl > 0 && Math.abs(point.date - target) <= 36 * 3600 ? [{ date: point.date, tvl: point.tvl }] : [])
      .sort((a, b) => Math.abs(a.date - target) - Math.abs(b.date - target))[0];
    if (!previous || tvl <= previous.tvl) return [];
    return [{ id, name: asset.name, symbol: asset.symbol, value: tvl - previous.tvl,
      context: `${((tvl / previous.tvl - 1) * 100).toFixed(2)}% · ${usd(tvl)} liquidity`, observedAt: current.updatedAt }];
  }).sort((a, b) => b.value - a.value || a.id.localeCompare(b.id)).slice(0, 5);
  if (!candidates.length) throw new Error("No comparable positive liquidity growth");
  return finish({ ...base, asOf: Math.min(base.asOf, ...candidates.map((row) => row.observedAt)) }, { topic: "liquidity-growth", title: "Where DEX liquidity is growing", subtitle: "Approx. 7-day dollars added · comparable measured liquidity", unit: "usd",
    rows: candidates.map(({ observedAt: _observedAt, ...row }) => row),
    methodology: "Ranked by tracked pool TVL added. Nearest daily baseline within 36 hours of seven days earlier; same methodology and coverage class, measured trendworthy evidence only. Coverage changes can affect TVL; this is not net deposits.", source: "Pharos · DEX liquidity history" });
}

export function buildYieldSocial(data: YieldRankingsResponse, assets: readonly StablecoinData[], base: Base): DailySocialSnapshot {
  const safety = data.provenance?.liveSafetyHydration ?? data.provenance?.safetySnapshot;
  if (!safety || safety.kind !== "ok" || !safety.publishedAt || !fresh(safety.publishedAt, base.capturedAt)
    || !safety.safetyScoreIdentity) throw new Error("Yield safety evidence unavailable or stale");
  const eligible = new Set(eligibleSocialAssets(assets, base.capturedAt).map((asset) => asset.id));
  const rows = data.rankings.filter((row) => eligible.has(row.id) && row.currentApy > 0 && row.currentApy <= 100
    && (row.safetyScore ?? 0) >= 70 && row.safetyGrade !== "NR" && (row.sourceTvlUsd ?? 0) >= 1_000_000
    && row.warningSignals.length === 0 && row.provenance?.sourceFreshness === "fresh" && row.provenance.scoreQualified === true
    && !row.provenance.usedDefaultSafety && row.provenance.anomalies.length === 0 && row.provenance.safetyScoreIdentity?.model === "v9"
    && row.provenance.safetyScoreIdentity.publicationGenerationId === safety.safetyScoreIdentity!.publicationGenerationId
    && row.provenance.sourceObservedAt != null && fresh(row.provenance.sourceObservedAt, base.capturedAt, 7200)
    && (row.sourceRisk?.investabilityFlags?.length ?? 0) === 0)
    .sort((a, b) => b.currentApy - a.currentApy || a.id.localeCompare(b.id)).slice(0, 5);
  if (!rows.length) throw new Error("No qualifying fresh yield opportunities");
  // Rows without an observation timestamp were filtered out above, so every
  // remaining row carries a real source observation time.
  return finish({ ...base, asOf: Math.min(base.asOf, data.updatedAt, safety.publishedAt, ...rows.map((row) => row.provenance!.sourceObservedAt as number)),
    safetyAsOf: safety.publishedAt, safetyPublicationId: safety.safetyScoreIdentity.publicationGenerationId }, {
    topic: "yield-watch", title: "This week's yield watch", subtitle: "Current APY · Safety Score 70+ · $1M+ source TVL", unit: "percent",
    rows: rows.map((row) => ({ id: row.id, name: row.name, symbol: row.symbol, value: row.currentApy,
      safetyGrade: ReportCardGradeSchema.parse(row.safetyGrade),
      context: `Safety Score ${row.safetyScore}/100 · ${usd(row.sourceTvlUsd!)} TVL · ${row.yieldSource}` })),
    methodology: "Current variable APY, not guaranteed returns. Ranked by APY among sources with Safety Score at least 70, $1M source TVL, fresh qualified evidence and no warning/anomaly/investability flags. Safety and source TVL do not guarantee access or withdrawals.", source: "Pharos · Yield Intelligence" });
}

export function buildStabilitySocial(events: readonly DepegEvent[], base: Base): DailySocialSnapshot {
  const start = base.asOf - WEEK;
  const countedEvents = events.filter((event) => !isDisputedAuditVerdict(event.provenance?.auditVerdict));
  const started = countedEvents.filter((event) => event.startedAt >= start && event.startedAt <= base.asOf);
  const recovered = countedEvents.filter((event) => {
    if (event.endedAt == null || event.endedAt < start || event.endedAt > base.asOf) return false;
    const closure = classifyDepegClosure(event);
    return closure === "recovered" || closure === "legacy_recovered";
  });
  const ongoing = countedEvents.filter((event) => event.startedAt <= base.asOf && event.endedAt == null);
  return finish(base, { topic: "stability", title: "The weekly stability report", subtitle: "Confirmed incidents · trailing 7 days · all tracked assets", unit: "count",
    rows: [{ id: "started", name: "New incidents", value: started.length, context: "Confirmed incidents that began in the last seven days" },
      { id: "recovered", name: "Recoveries", value: recovered.length, context: "Incidents recorded as recovered in the last seven days" },
      { id: "ongoing", name: "Still open", value: ongoing.length, context: "All currently open incidents, including older episodes" }],
    highlights: started.length ? [{ label: "New incidents: highest lifetime peak", value: `${Math.max(...started.map((event) => Math.abs(event.peakDeviationBps)))} bps` }] : [{ label: "New confirmed incidents", value: "None recorded" }],
    methodology: "Complete confirmed-incident archive; pending observations excluded. Counts are incidents, not distinct coins. New-incident lifetime peaks may extend beyond the reporting window. Closure types other than recovery are excluded from recoveries.", source: "Pharos · depeg incidents" });
}

export function buildSafetySocial(data: ReportCardsV9Response, assets: readonly StablecoinData[], base: Base): DailySocialSnapshot {
  if (data.publicationHealth.status !== "current" || !fresh(data.asOfSec, base.capturedAt)) throw new Error("Safety publication is held or stale");
  const eligible = new Map(eligibleSocialAssets(assets, base.capturedAt).filter((asset) => {
    const supply = getCirculatingRawOrNull(asset);
    return supply !== null && supply >= 10_000_000;
  }).map((asset) => [asset.id, asset]));
  const cards = data.cards.filter((card): card is typeof card & { score: number; grade: NonNullable<typeof card.grade> } =>
    eligible.has(card.id) && card.ratingStatus === "rated" && card.score !== null && card.grade !== null && card.grade !== "NR")
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 5);
  return finish({ ...base, asOf: Math.min(base.asOf, data.asOfSec), safetyAsOf: data.asOfSec,
    safetyPublicationId: data.safetyScoreIdentity.publicationGenerationId }, { topic: "safety", title: "The current Safety Score board", subtitle: `Published letter grades · $10M+ market cap · methodology ${data.methodology.version}`, unit: "score",
    rows: cards.map((card) => ({ id: card.id, name: eligible.get(card.id)!.name, symbol: eligible.get(card.id)!.symbol, value: card.score,
      safetyGrade: card.grade, context: `${card.partialEvidence ? "Partial evidence · " : ""}${card.weakestPillar ? `Weakest pillar: ${card.weakestPillar.pillar}` : "Current published Safety Score"}` })),
    methodology: "Current published scores, not weekly movers or guarantees. Sparse grade-change history cannot prove exact seven-day score deltas. Rated tracked assets with $10M+ market cap only, including visibly flagged partial cards; pipeline gaps are unavailable and excluded from ranking. Ties broken by asset ID.", source: "Pharos · Safety Score V9" });
}

/** Grades are joined by stablecoin ID from one current publication, never inferred from score or symbol. */
export function attachDailySocialGrades(snapshot: DailySocialSnapshot, data: ReportCardsV9Response): DailySocialSnapshot {
  if (data.publicationHealth.status !== "current" || !fresh(data.asOfSec, snapshot.capturedAt)) {
    throw new Error("Safety publication is held or stale");
  }
  const cards = new Map(data.cards.map((card) => [card.id, card]));
  const rows = snapshot.rows.map((row) => {
    const card = row.symbol ? cards.get(row.id) : undefined;
    if (!card) return row;
    if (card.ratingStatus === "pipeline-gap") {
      const { safetyGrade: _previousGrade, ...withoutGrade } = row;
      return { ...withoutGrade, context: `${row.context} · Safety Score: Pipeline gap` };
    }
    return { ...row, safetyGrade: card.grade!, context: `${row.context}${card.partialEvidence ? " · Partial evidence" : ""}` };
  });
  if (rows.every((row, index) => row === snapshot.rows[index])) return snapshot;
  return DailySocialSnapshotSchema.parse({ ...snapshot, rows, asOf: Math.min(snapshot.asOf, data.asOfSec),
    safetyAsOf: data.asOfSec, safetyPublicationId: data.safetyScoreIdentity.publicationGenerationId,
    source: `${snapshot.source} + Safety Score V9` });
}

export async function captureDailySocial(topic: DailySocialTopic, edition: DailySocialEdition, nowSec: number, fetcher: typeof fetch = fetch): Promise<DailySocialSnapshot> {
  const get = async (path: string, maxAge = 7200, historical = false): Promise<{ data: unknown; asOf: number }> => {
    const request = buildMaintenanceApiRequest(path, process.env.PHAROS_API_KEY);
    const response = await fetcher(request.url, { headers: request.headers, signal: AbortSignal.timeout(30_000) });
    const data: unknown = await response.json();
    if (!response.ok) throw new Error(`Pharos ${path.split("?")[0]} HTTP ${response.status}`);
    const meta = z.object({ _meta: z.object({ updatedAt: z.number(), status: z.string() }).optional(), updatedAt: z.number().optional(), asOfSec: z.number().optional() }).passthrough().safeParse(data);
    const ageHeader = response.headers.get("x-data-age");
    const age = ageHeader !== null && /^\d+$/.test(ageHeader) ? Number(ageHeader) : null;
    const edgeAgeHeader = response.headers.get("age");
    const edgeAge = edgeAgeHeader !== null && /^\d+$/.test(edgeAgeHeader) ? Number(edgeAgeHeader) : 0;
    const candidates = [...(meta.success ? [meta.data.asOfSec, meta.data._meta?.updatedAt, meta.data.updatedAt] : []), ...(age !== null ? [nowSec - age - edgeAge] : [])].filter((value): value is number => value !== undefined);
    const asOf = candidates.length ? Math.min(...candidates) : 0;
    const warning = response.headers.get("warning") ?? "";
    if (!historical && (!fresh(asOf, nowSec, maxAge) || candidates.some((timestamp) => timestamp > nowSec + 60) || isFreshnessWarningHeader(warning) || /timestamp.*future/i.test(warning)
      || (meta.success && meta.data._meta && meta.data._meta.status !== "fresh"))) throw new Error(`Stale or undated Pharos data: ${path.split("?")[0]}`);
    return { data, asOf };
  };
  const market = await get("/api/stablecoins");
  const assets = StablecoinListResponseSchema.parse(market.data).peggedAssets;
  const observations = eligibleSocialAssets(assets, nowSec).flatMap((asset) => asset.supplyObservedAt != null ? [asset.supplyObservedAt] : []);
  const base = { ...edition, capturedAt: nowSec, asOf: Math.min(market.asOf, ...observations) };
  const withOptionalGrades = async (snapshot: DailySocialSnapshot): Promise<DailySocialSnapshot> => {
    if (!snapshot.rows.some((row) => row.symbol != null)) return snapshot;
    try {
      const result = await get("/api/report-cards/v9");
      return attachDailySocialGrades({ ...snapshot, asOf: Math.min(snapshot.asOf, result.asOf) }, ReportCardsV9ReaderResponseSchema.parse(result.data));
    } catch {
      return DailySocialSnapshotSchema.parse({ ...snapshot,
        highlights: [...snapshot.highlights, { label: "Safety grades", value: "Unavailable for this capture" }].slice(0, 4) });
    }
  };
  if (topic === "market-growth" || topic === "market-share" || topic === "market-overview") return withOptionalGrades(buildMarketSocial(topic, assets, base));
  if (topic === "yield-watch") {
    const result = await get("/api/yield-rankings");
    return buildYieldSocial(YieldRankingsResponseSchema.parse(result.data), assets, { ...base, asOf: Math.min(base.asOf, result.asOf) });
  }
  if (topic === "safety") {
    const result = await get("/api/report-cards/v9");
    return buildSafetySocial(ReportCardsV9ReaderResponseSchema.parse(result.data), assets, { ...base, asOf: Math.min(base.asOf, result.asOf) });
  }
  if (topic === "liquidity-growth") {
    const result = await get("/api/dex-liquidity");
    const raw = z.record(z.string(), z.unknown()).parse(result.data);
    const map = DexLiquidityMapSchema.parse(Object.fromEntries(Object.entries(raw).filter(([id]) => !id.startsWith("_"))));
    const eligible = new Set(eligibleSocialAssets(assets, nowSec).map((asset) => asset.id));
    const histories: Record<string, DexLiquidityHistoryPoint[]> = {};
    // Consume every response before opening the next; a bounded source cohort, not a top-N approximation.
    for (const [id, row] of Object.entries(map)) {
      if (!eligible.has(id) || !row.trendworthy || !row.hasMeasuredLiquidityEvidence || row.warning || !fresh(row.updatedAt, nowSec)) continue;
      // Historical arrays have no freshness header. Exact point dates and comparability are validated by the builder.
      const history = await get(`/api/dex-liquidity-history?stablecoin=${encodeURIComponent(id)}&days=10`, 3 * DAY, true);
      histories[id] = DexLiquidityHistoryResponseSchema.parse(history.data);
    }
    return withOptionalGrades(buildLiquiditySocial(map, histories, assets, { ...base, asOf: Math.min(base.asOf, result.asOf) }));
  }
  const events: DepegEvent[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const result = await get(`/api/depeg-events?limit=1000&includeTotal=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    base.asOf = Math.min(base.asOf, result.asOf);
    const parsed = DepegEventsResponseSchema.parse(result.data);
    events.push(...parsed.events);
    if (!parsed.nextCursor) {
      const countedEvents = events.filter((event) => !isDisputedAuditVerdict(event.provenance?.auditVerdict));
      if (parsed.totalExact === false || countedEvents.length !== parsed.total || new Set(events.map((event) => event.id)).size !== events.length) throw new Error("Incomplete or changing depeg archive");
      return buildStabilitySocial(events, base);
    }
    if (cursors.has(parsed.nextCursor)) throw new Error("Repeated depeg cursor");
    cursors.add(parsed.nextCursor);
    cursor = parsed.nextCursor;
  }
  throw new Error("Depeg archive exceeds capture bound");
}
