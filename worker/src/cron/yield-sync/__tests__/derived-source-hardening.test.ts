import { afterEach, describe, expect, it, vi } from "vitest";
import { hydrateYieldPayload } from "../../../api/yield-rankings-cache-hydration";
import { makeReportCardsV9Response } from "../../../test-helpers/report-cards-v9";
import { makeDlYieldPool } from "../../__tests__/yield-resolve.test-support";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { DAY_SECONDS as D } from "@shared/lib/time-constants";
import { DigestSnapshotResponseSchema } from "@shared/types/digest";
import { YieldRankingsResponseSchema } from "@shared/types/yield";
import { YIELD_ADAPTER_MANIFEST } from "../../../lib/yield-config/yield-config";
import { fetchOnChainRates } from "../sources-onchain-rates";
import { makeChainRpcs } from "../../../test-helpers/chain-rpc-fixtures.test-support";
import { ON_CHAIN_RATE_CONFIGS, INTENTIONAL_GAP_REASONS } from "../../../lib/yield-config/yield-config-rate-sources";
import { YIELD_POOL_MAP } from "../../../lib/yield-config/yield-config-pools";
import { isPriceDerivedYieldEligible } from "../../../lib/yield-config/yield-config-registry";
import { appendLinkedVariantParentYieldSources } from "../resolve-linked-variants";
import { resolveTrackedYieldSources } from "../resolve-observations";
import { getPriceDerivedApy } from "../state";
import { buildHardcodedUsdBenchmark, type ParsedYieldBenchmarkMeta } from "../../../lib/yield-config/benchmarks";
import { baseEvaluationInput, freshUsdBenchmark, resolvedYield } from "../../__tests__/yield-evaluation.test-support";
import { evaluateYieldSourcesCooperative } from "../evaluation";
import { parseRiskFreeRateCache } from "../cache";
import { buildHistoryKey } from "../history-evidence";
import { buildYieldPublicationViews } from "../publication-decisions";
import { buildYieldRankingsPayloadFromEvaluatedSources } from "../publication-rankings";
import { buildYieldStorageRows } from "../publication-rows";
import { publishYieldRowsAtomically } from "../publication-storage";
import { getComparisonAnchorStaleThresholdMs } from "../../../lib/yield-ranking-helpers";
import { makeSafetySnapshotMeta, makeYieldSourceMeta } from "../../__tests__/yield-publication.test-support";
import { collectYieldAnomalies } from "../../daily-digest/collectors-risk";
import { makeCollectorCtx } from "../../__tests__/daily-digest.test-support";
import type { ChainlinkNavRead } from "../sources-chainlink-nav";

const chainlinkNavMock = vi.hoisted(() => ({
  reads: null as Map<string, ChainlinkNavRead> | null,
}));

vi.mock("../sources-chainlink-nav", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sources-chainlink-nav")>();
  return {
    ...actual,
    fetchChainlinkNavReads: async (options: Parameters<typeof actual.fetchChainlinkNavReads>[0]) =>
      chainlinkNavMock.reads ?? actual.fetchChainlinkNavReads(options),
  };
});

vi.mock("../sources-optional", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sources-optional")>()),
  TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID: new Map(), STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY: [],
}));

const now = 1790467200;
const noYield = { yieldToEventLoop: () => Promise.resolve() };
const rateHist = (id: string, apy: number) => new Map([[`${id}::rate-derived`, [1, 2].map((d) => ({
  stablecoin_id: id, source_key: "rate-derived", recorded_at: now - d * D, is_best: 1, apy,
  source_tvl_usd: null, data_source: "rate-derived", yield_source: null, yield_type: null,
}))]]);

function benchmarks() {
  const reg = baseEvaluationInput().riskFreeRates;
  const usd: ParsedYieldBenchmarkMeta = { ...freshUsdBenchmark(now), recordDate: "2026-09-26", lastMarketRecordDate: "2026-09-26" };
  return { ...reg, USD: usd, USD_EFFR: { ...usd, key: "USD_EFFR" as const, rate: 3.6 } };
}

async function resolve(product: ParsedYieldBenchmarkMeta = benchmarks().USD_EFFR, price = 1.001, previousRate = 1, dlPools: ReturnType<typeof makeDlYieldPool>[] = [], id = "sdai-sky") {
  const db = mockD1([
    { match: "pharos:yield-sync:tier1-previous-rate", rows: [{ stablecoin_id: id, exchange_rate: previousRate, recorded_at: now - 7 * D }] },
    { match: "yield-sync:price-anchor", rows: [{ price: 1, price_observed_at: now - 30 * D }] },
    { match: "yield-sync:price-latest", rows: [{ price, price_observed_at: now }] },
  ]);
  const riskFreeRates = { ...benchmarks(), USD_EFFR: { ...product, key: "USD_EFFR" as const } };
  const result = await resolveTrackedYieldSources({ db, startSec: now, sevenDaysAgoSec: now - 7 * D,
    dlPools, onChainRates: new Map([[id, { rate: 1, sourceObservedAt: now }]]), safetyScores: new Map(), riskFreeRates });
  return { ...result, riskFreeRates };
}

function publish(
  { evaluatedSources, bestSourceKeyByCoin, medianApy }: Pick<Awaited<ReturnType<typeof evaluateYieldSourcesCooperative>>, "evaluatedSources" | "bestSourceKeyByCoin" | "medianApy">,
  usd = benchmarks().USD, generationId?: string,
) {
  const dlPoolsMeta = makeYieldSourceMeta();
  const { viewsByCoinId, provenanceByKey } = buildYieldPublicationViews({ evaluatedSources, bestSourceKeyByCoin, startSec: now, dlPoolsMeta });
  const rankingsPayload = buildYieldRankingsPayloadFromEvaluatedSources({
    evaluatedSources, publicationViews: viewsByCoinId, rankingProvenanceByKey: provenanceByKey,
    riskFreeRate: usd.rate, riskFreeRateMeta: usd, dlPoolsMeta, medianApy, startSec: now,
    safetySnapshot: { ...makeSafetySnapshotMeta(), safetyScoreIdentity: makeReportCardsV9Response().safetyScoreIdentity },
    publication: generationId ? { generationId, updatedAt: now, cutoffAt: now, schemaVersion: 1, status: "published" } : undefined,
  });
  return { rankingsPayload, viewsByCoinId };
}

afterEach(() => vi.useRealTimers());

describe("derived source admission", () => {
  it("dispatches standalone staking only from reviewed layers on eligible bases", async () => {
    const wrappers = ON_CHAIN_RATE_CONFIGS.filter((c) => c.wrapper);
    const ids = wrappers.map((c) => c.stablecoinId), usdH = "usdh-hermetica";
    const candidates = [...ids, usdH, "eurr-stablr", "eurr-revolut"];
    const input = {
      ...baseEvaluationInput(), db: mockD1([{ match: "yield-sync:price-", rows: [] }, { match: "tier1-previous-rate", rows: ids.map((stablecoin_id) => ({
        stablecoin_id, source_key: `onchain:${stablecoin_id}`, exchange_rate: 1, recorded_at: now - 7 * D,
      })) }]), startSec: now, sevenDaysAgoSec: now - 7 * D,
      dlPools: ["USDh", "sUSDh"].map((symbol) => makeDlYieldPool({ symbol, pool: symbol, chain: "Stacks", project: "hermetica-usdh" })),
      onChainRates: new Map(candidates.map((id) => [id, { rate: 1.001, sourceObservedAt: now, sourceTvlUsd: 300_000 }])),
    };
    for (const score of [49, 50]) {
      const safetyScores = new Map(candidates.map((id) => [id, { score, grade: "C-" }]));
      const rows = (await resolveTrackedYieldSources({ ...input, safetyScores })).resolved.filter(({ id }) => candidates.includes(id));
      expect(rows.map(({ id }) => id).sort()).toEqual(score < 50 ? [] : [...ids, usdH].sort());
      for (const { id, yield: y } of rows) {
        expect(y?.currentApy).toBeGreaterThan(0);
        expect(y).toMatchObject({ sourceKey: id === usdH ? "sUSDh" : `onchain:${id}`, yieldType: "lending-opportunity", sourceRisk: { deploymentPlace: "native-wrapper" } });
      }
      if (!rows.length) continue;
      const { rankingsPayload } = publish(await evaluateYieldSourcesCooperative(baseEvaluationInput({
        startSec: now, safetyScores, riskFreeRates: benchmarks(), resolved: rows.filter(r => r.id !== usdH),
      })));
      const snapshot = { ...makeReportCardsV9Response({ updatedAt: now }),
        cards: ids.map(id => ({ id, score, grade: "C-" as const, ratingStatus: "rated" as const, partialEvidence: null })) };
      const live = hydrateYieldPayload(rankingsPayload, snapshot, { kind: "v9", snapshot }, now);
      expect(live.payload.provenance?.liveSafetyHydration?.kind).toBe("ok");
      for (const { stablecoinId, wrapper } of wrappers) {
        const row = rankingsPayload.rankings.find(r => r.id === stablecoinId)!;
        expect(row.sourceRisk?.venueProtocol).toBe(wrapper!.venueProtocol);
        expect(live.payload.rankings.find(r => r.id === stablecoinId)).toMatchObject({
          safetyScore: row.safetyScore, safetyGrade: row.safetyGrade, sourceRisk: { venueProtocol: wrapper!.venueProtocol },
        });
      }
    }
    expect((await resolveTrackedYieldSources({ ...input, safetySnapshotAvailable: false, safetyScores: new Map(candidates.map((id) => [id, { score: 80, grade: "B+" }])) })).resolved.filter(({ id }) => candidates.includes(id))).toEqual([]);
    const sthPool = makeDlYieldPool({ symbol: "sthUSD", pool: "dl-sthusd", chain: "Ethereum", project: "theo", underlyingTokens: ["0xa808bc9775cb41c52c7842f8b50427fe7a770326"] });
    const score60 = new Map([["thusd-theo", { score: 60, grade: "C+" }]]);
    expect((await resolveTrackedYieldSources({ ...input, db: mockD1([{ match: "yield-sync:price-", rows: [] }, { match: "tier1-previous-rate", rows: [] }]), dlPools: [sthPool], safetyScores: score60 })).resolved.filter((r) => r.id === "thusd-theo").map((r) => r.yield?.sourceKey)).toContain("dl-sthusd");
    expect((await resolveTrackedYieldSources({ ...input, dlPools: [sthPool], safetyScores: score60 })).resolved.filter((r) => r.id === "thusd-theo").map((r) => r.yield?.sourceKey)).toEqual(["onchain:thusd-theo"]);
  });

  it("values net asUSDF backing once and prices standalone BRL assets in USD", async () => {
    const child = "asusdf-astherus", parent = "usdf-astherus", brl = "tbrl-tenbin", unit = 10n ** 18n;
    const configs = ON_CHAIN_RATE_CONFIGS.filter((c) => [child, brl].includes(c.stablecoinId));
    const word = (v: bigint, i = 0) => ({ id: i + 1, jsonrpc: "2.0", result: "0x" + v.toString(16).padStart(64, "0") });
    const quote = { price: 0.9, priceSource: "coingecko", priceObservedAt: Math.floor(Date.now() / 1000), priceObservedAtMode: "upstream" as const, priceUpdatedAt: null };
    const net = [0x5a110fc00474038f6c02e89c707d638602ea44b5n, 0x917af46b3c3c6e1bb7286b9f59637fb7c65851fbn, 0n, 1_200_000n * unit, 200_000n * unit];
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method === "eth_getBlockByNumber") return Response.json({ id: body.id, jsonrpc: "2.0", result: { number: "0x2a", hash: "0x" + "ab".repeat(32), timestamp: "0x" + quote.priceObservedAt.toString(16) } });
        return Response.json(Array.isArray(body) ? net.map(word) : word(body.params[0].data === "0x01e1d114" ? 10n * unit : unit));
      });
      for (const paused of [0n, 1n]) {
        net[2] = paused;
        vi.spyOn(ON_CHAIN_RATE_CONFIGS, Symbol.iterator).mockReturnValueOnce(configs.values());
        const { rates } = await fetchOnChainRates(undefined, makeChainRpcs(["bsc", "ethereum"]), null, { prices: new Map([[parent, quote], [brl, { ...quote, price: 0.2 }]]) });
        const sourceTvlUsd = rates.get(child)?.sourceTvlUsd;
        expect(sourceTvlUsd).toBe(paused ? null : 900_000);
        if (!paused) {
          const rows = [{ id: child, symbol: "asUSDF", yield: resolvedYield({ dataSource: "onchain", sourceKey: `onchain:${child}`, sourceTvlUsd }) }];
          expect([appendLinkedVariantParentYieldSources(rows), appendLinkedVariantParentYieldSources(rows)]).toEqual([1, 0]);
          expect(rows[1]).toMatchObject({ id: parent, yield: { sourceTvlUsd, yieldType: "lending-opportunity" } });
        }
        expect(rates.get(brl)?.sourceTvlUsd).toBe(2);
      }
    } finally { vi.restoreAllMocks(); }
  });

  it.each([1, 1.001])("does not annualize distributed rewards, rebases, or EUR NAV at price %s", async (price) => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const { resolved } = await resolve(undefined, price);
    for (const id of ["vbill-vaneck", "stkgho-umbrella-aave", "eutbl-spiko", "aa-falconx-mev-capital", "mglo-midas-fasanara", "mglobal-midas-fasanara"]) {
      expect(resolved.some((e) => e.id === id && e.yield?.dataSource === "price-derived")).toBe(false);
      expect(YIELD_ADAPTER_MANIFEST.find((e) => e.stablecoinId === id)?.strategies.some((s) => s.kind === "price-derived")).toBe(false);
    }
    for (const id of ["usdb-blast", "usda-avalon"]) {
      expect(resolved.some((e) => e.id === id && e.yield?.dataSource === "price-derived")).toBe(false);
      expect(YIELD_ADAPTER_MANIFEST.find((e) => e.stablecoinId === id)).toBeUndefined();
    }
    expect(resolved.find((e) => e.id === "earnusd-lido" && e.yield?.dataSource === "price-derived")?.yield?.currentApy).toBeCloseTo((Math.pow(price, 365.25 / 30) - 1) * 100);
    expect(resolved.find((e) => e.id === "onyc-onre" && e.yield?.dataSource === "price-derived")?.yield?.currentApy).toBeCloseTo((Math.pow(price, 365.25 / 30) - 1) * 100);
    expect(resolved.some((e) => e.id === "vbill-vaneck" && e.yield?.dataSource === "rate-derived")).toBe(true);
    expect(resolved.some((e) => e.id === "stusd-stoneyield")).toBe(false);
    expect(YIELD_ADAPTER_MANIFEST.find((e) => e.stablecoinId === "stusd-stoneyield")).toBeUndefined();
    expect(isPriceDerivedYieldEligible("usda-avalon")).toBe(false);
    expect(isPriceDerivedYieldEligible("earnusd-lido", INTENTIONAL_GAP_REASONS["stkgho-umbrella-aave"])).toBe(false);
  });

  it.each([true, false])("does not mistake gold USD movement for xGLD return (RPC available: %s)", async (rpcAvailable) => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const riskFreeRates = benchmarks();
    const { resolved } = await resolveTrackedYieldSources({
      db: mockD1([
        { match: "pharos:yield-sync:tier1-previous-rate", rows: [{ stablecoin_id: "xgld-unitas", exchange_rate: 1, recorded_at: now - 7 * D }] },
        { match: "yield-sync:price-anchor", rows: [{ price: 1, price_observed_at: now - 30 * D }] },
        { match: "yield-sync:price-latest", rows: [{ price: 1.01, price_observed_at: now }] },
      ]),
      startSec: now, sevenDaysAgoSec: now - 7 * D, dlPools: [],
      onChainRates: rpcAvailable ? new Map([["xgld-unitas", { sourceObservedAt: now, rate: 1.05 ** (7 / 365.25) }]]) : new Map(),
      safetyScores: new Map(), riskFreeRates,
    });
    const goldSources = resolved.filter((e) => e.id === "xgld-unitas" && e.yield != null);
    if (!rpcAvailable) { expect(goldSources).toEqual([]); return; }
    expect(goldSources).toHaveLength(1);
    expect(goldSources[0].yield).toMatchObject({ dataSource: "onchain", returnDenomination: "XAUt" });
    expect(goldSources[0].yield?.currentApy).toBeCloseTo(5);
    const { evaluatedSources, bestSourceKeyByCoin, medianApy } = await evaluateYieldSourcesCooperative(baseEvaluationInput({
      startSec: now, resolved: goldSources, riskFreeRates, safetyScores: new Map([["xgld-unitas", { score: 80, grade: "B+" }]]),
      sourceHistory: new Map([[buildHistoryKey("xgld-unitas", "onchain:xgld-unitas"), [{
        stablecoin_id: "xgld-unitas", source_key: "onchain:xgld-unitas", is_best: 1, apy: 5, recorded_at: now - D,
        source_tvl_usd: null, data_source: "onchain", yield_source: "Unitas", yield_type: "nav-appreciation",
      }]]]),
    }));
    const { rankingsPayload: { rankings: [row] } } = publish({ evaluatedSources, bestSourceKeyByCoin, medianApy }, riskFreeRates.USD);
    expect(row).toMatchObject({
      excessYield: null, pharosYieldScore: null, pysNullReason: "missing-inputs", yieldSource: expect.stringContaining("XAUt"),
      warningSignals: expect.arrayContaining(["benchmark-unit-mismatch"]), provenance: { evidenceCompleteness: 0.7143, scoreQualification: "NR" },
    });
    expect(row.currentApy).toBeCloseTo(5);
    expect(row.provenance).not.toHaveProperty("benchmarkFreshness");
  });

  it("asks the price only about a DeFiLlama 0%, never a measured on-chain 0%", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const idle = "susde-ethena", zero = makeDlYieldPool({ pool: YIELD_POOL_MAP[idle], symbol: "SUSDE", apy: 0, apyBase: 0 });
    for (const [prev, dl, asks] of [[1, [], false], [1, [zero], false], [0, [zero], true]] as const) {
      const rows = (await resolve(undefined, 1.001, prev, [...dl], idle)).resolved.filter(({ id }) => id === idle);
      expect(rows.some((r) => r.yield?.sourceKey === `onchain:${idle}` && r.yield.currentApy === 0)).toBe(true);
      expect(rows.some((r) => r.yield?.dataSource === "price-derived")).toBe(asks);
    }
  });

  it("enables sUSDat 30d fallback by default, withholds apy7d across storage-to-digest, and keeps linked USDat 45d anchor budget", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const id = "susdat-saturn", parent = "usdat-saturn", gen = "gen-susdat-30d";
    const mk = (fallbackRow: Record<string, unknown> | null) => resolveTrackedYieldSources({
      db: mockD1([
        { match: "pharos:yield-sync:tier1-previous-rate", rows: [{ stablecoin_id: id, source_key: `onchain:${id}`, exchange_rate: 1.0, recorded_at: now - 7 * D }] },
        { match: "pharos:yield-sync:tier1-30d-fallback-rate", rows: fallbackRow ? [fallbackRow] : [], first: fallbackRow },
        { match: "supply_history", rows: [{ snapshot_date: now - 10 * D, price: 1.0 }, { snapshot_date: now, price: 1.01 }] },
      ]),
      startSec: now, sevenDaysAgoSec: now - 7 * D, dlPools: [],
      onChainRates: new Map([[id, { rate: 1.06, sourceObservedAt: now }]]),
      safetyScores: new Map(), riskFreeRates: baseEvaluationInput().riskFreeRates,
    });
    const fallbackRow = { exchange_rate: 1.05, recorded_at: now - 30 * D };
    // Production default: 30d fallback activates and withholds apy7d across rankings, linked USDat, and storage-to-digest.
    const { resolved, tier1PrevRates } = await mk(fallbackRow);
    expect(tier1PrevRates.get(id)).toBe(fallbackRow.exchange_rate);
    const recovered = resolved.filter((e) => e.id === id);
    expect(recovered.some((e) => e.yield?.dataSource === "onchain" && e.yield.comparisonAnchorObservedAt === now - 30 * D && e.yield.returnWindowDays === 30)).toBe(true);
    appendLinkedVariantParentYieldSources(recovered);
    expect(getComparisonAnchorStaleThresholdMs("onchain", `linked-variant:${id}:onchain:${id}`)).toBe(getComparisonAnchorStaleThresholdMs("onchain", `onchain:${id}`));
    const hist = [30, 20, 10].map((d) => ({ stablecoin_id: id, source_key: `onchain:${id}`, is_best: 1, apy: 3, exchange_rate: 1.05, recorded_at: now - d * D, source_tvl_usd: null, data_source: "onchain", yield_source: "Saturn", yield_type: "nav-appreciation" }));
    const { evaluatedSources, bestSourceKeyByCoin, medianApy } = await evaluateYieldSourcesCooperative(baseEvaluationInput({
      startSec: now, resolved: recovered, riskFreeRates: benchmarks(),
      safetyScores: new Map([[id, { score: 80, grade: "B+" }], [parent, { score: 80, grade: "B+" }]]),
      sourceHistory: new Map([[buildHistoryKey(id, `onchain:${id}`), hist]]),
    }));
    const { rankingsPayload, viewsByCoinId } = publish({ evaluatedSources, bestSourceKeyByCoin, medianApy }, benchmarks().USD, gen);
    for (const coinId of [id, parent]) {
      const row = rankingsPayload.rankings.find((r) => r.id === coinId);
      expect(row).toMatchObject({ apy7d: null, provenance: { sourceFreshness: "fresh" } });
      expect(row?.apy30d).toBeCloseTo(12.23, 2);
    }
    expect(YieldRankingsResponseSchema.safeParse(rankingsPayload).success).toBe(true);
    expect(YieldRankingsResponseSchema.safeParse({ ...rankingsPayload, rankings: rankingsPayload.rankings.map((r) => ({ ...r, apy7d: 5.5 })) }).success).toBe(true);
    const storageRows = buildYieldStorageRows({ evaluatedSources, publicationViews: viewsByCoinId, startSec: now, generationId: gen });
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      await publishYieldRowsAtomically(db, { rankingsPayload, startSec: now, generationId: gen, ...storageRows });
      expect((sqlite.prepare("SELECT apy_7d FROM yield_data WHERE stablecoin_id = ?").get(id) as { apy_7d: number }).apy_7d).toBeCloseTo(12.23, 2);
      const ctx = makeCollectorCtx(db);
      ctx.nowSec = now; ctx.mcapById.set(id, 50_000_000);
      const digest = await collectYieldAnomalies(ctx);
      expect(digest.degradedReasons).toEqual([]);
      expect(digest.value).toHaveLength(1);
      expect(digest.value?.[0]).toMatchObject({ stablecoinId: id, apy7d: null, apy30d: 12.23, warnings: expect.arrayContaining(["yield-spike"]) });
      expect(digest.value?.[0].apy7dAverage).toBeUndefined();
      const wrapDigest = (apy7d: number | null) => DigestSnapshotResponseSchema.safeParse({
        date: "2026-09-26", inputData: { yieldAnomalies: [{ ...digest.value![0], apy7d }] }, prevInputData: null, depegEvents: [], blacklistEvents: [],
      }).success;
      expect([wrapDigest(null), wrapDigest(5.5)]).toEqual([true, true]);
    } finally { sqlite.close(); }
    expect((await mk(null)).resolved.filter((e) => e.id === id).some((e) => e.yield?.dataSource === "price-derived")).toBe(false);
  });

  it("does not project a bootstrap anchor into a parent yield opportunity", () => {
    const sources = [{ id: "xgld-unitas", symbol: "xGLD", yield: resolvedYield({ observationKind: "anchor-only", dataSource: "onchain", sourceKey: "onchain:xgld-unitas", currentApy: 0, apyBase: null, exchangeRate: 1 }) }];
    expect(appendLinkedVariantParentYieldSources(sources)).toBe(0);
    expect(sources).toHaveLength(1);
  });

  it("rejects hardcoded product yield despite a healthy comparison hurdle", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    expect((await resolve(buildHardcodedUsdBenchmark("missing-cache"))).resolved.filter((e) => e.yield?.dataSource === "rate-derived").map((e) => e.id)).toEqual([]);
  });

  it("projects the native wiTRY pool to iTRY without a TRY proxy", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const pool = "da8c4ac9-733d-4a98-85a5-83b76b7e84d1";
    const { resolved } = await resolve(undefined, 1, 1, [makeDlYieldPool({ pool, symbol: "WITRY", project: "brix" })]);
    appendLinkedVariantParentYieldSources(resolved);
    expect(resolved.find((r) => r.id === "itry-brix")?.yield).toMatchObject({ sourceKey: `linked-variant:witry-brix:${pool}`, yieldType: "lending-opportunity" });
    const ids = resolved.filter((e) => e.yield?.dataSource === "rate-derived").map((e) => e.id);
    expect(ids).toContain("ustbl-spiko"); expect(ids).not.toContain("witry-brix");
  });

  it.each([null, undefined, "invalid", Number.NaN])("never substitutes cache time for structured product timestamps %s", async (ts) => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const product = parseRiskFreeRateCache(JSON.stringify({ ...benchmarks().USD, fetchedAt: ts, lastMarketFetchedAt: ts }), now, now)!;
    expect(product).toMatchObject({ fetchedAt: null, lastMarketFetchedAt: null, ageSeconds: null });
    const result = await resolve(product);
    const entry = result.resolved.find((r) => r.id === "ustbl-spiko" && r.yield?.dataSource === "rate-derived");
    expect(entry?.yield).toMatchObject({ sourceObservedAt: now - D, sourceFetchedAt: null });
    expect((await evaluateYieldSourcesCooperative(baseEvaluationInput({ startSec: now, resolved: entry ? [entry] : [], riskFreeRates: result.riskFreeRates }), noYield)).evaluatedSources[0]).toMatchObject({ sourceFreshness: "stale", pharosYieldScore: null });
  });

  it("retains valid structured observation clocks and isolates legacy scalar cache-time policy", () => {
    expect(parseRiskFreeRateCache(JSON.stringify(benchmarks().USD), now + 60, now + 60)).toMatchObject({ fetchedAt: now, lastMarketFetchedAt: now, ageSeconds: 60 });
    expect(parseRiskFreeRateCache("3.7", now, now + 60)).toMatchObject({ source: "legacy-scalar", fetchedAt: now, lastMarketFetchedAt: now, ageSeconds: 60 });
  });

  it.each(["healthy", "degraded", "stale"] as const)("preserves %s EFFR product evidence", async (freshness) => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const product = benchmarks().USD_EFFR;
    product.recordDate = freshness === "stale" ? "2026-08-01" : "2026-09-25";
    if (freshness === "degraded") { product.isFallback = true; product.fallbackMode = "retained"; }
    const result = await resolve(product);
    const entry = result.resolved.find((r) => r.id === "ustbl-spiko" && r.yield?.dataSource === "rate-derived");
    expect(entry?.yield?.sourceObservedAt).toBe(Date.parse(product.recordDate) / 1_000);
    expect(entry?.yield?.currentApy).toBeCloseTo(3.35);
    const row = (await evaluateYieldSourcesCooperative(baseEvaluationInput({
      startSec: now, resolved: entry ? [entry] : [], riskFreeRates: result.riskFreeRates,
      safetyScores: new Map([["ustbl-spiko", { score: 80, grade: "B+" }]]), sourceHistory: rateHist("ustbl-spiko", 3.35),
    }), noYield)).evaluatedSources[0];
    expect(row?.sourceFreshness).toBe(freshness === "stale" ? "stale" : "fresh");
    if (freshness === "stale") expect(row?.pharosYieldScore).toBeNull();
    if (freshness === "degraded") expect(row?.warnings).toContain("reference-benchmark-degraded");
    if (freshness === "healthy") expect(row?.pharosYieldScore).toBeTypeOf("number");
  });

  it.each(["nyfed-effr", "fred-dff"])("models APY from the %s fixing, keeping its date across refetches", async (source) => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const product = { ...benchmarks().USD_EFFR, source, rate: 4, recordDate: "2026-09-25" };
    for (const fetchedAt of [now - D, now]) {
      const candidate = (await resolve({ ...product, fetchedAt, lastMarketFetchedAt: fetchedAt })).resolved.find((e) => e.id === "buidl-blackrock" && e.yield?.dataSource === "rate-derived")?.yield;
      expect(candidate?.currentApy).toBeCloseTo(3.5);
      expect(candidate).toMatchObject({ sourceObservedAt: now - 2 * D, sourceFetchedAt: fetchedAt, benchmarkOverrideKey: "USD_EFFR" });
    }
  });

  it("assesses product, hurdle and non-USD normalization independently through resolve and evaluate", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    for (const expired of [null, "USD", "USD_EFFR", "EUR"] as const) {
      const riskFreeRates = { ...benchmarks(), EUR: { ...benchmarks().USD, key: "EUR" as const, currency: "EUR" } };
      if (expired) riskFreeRates[expired].recordDate = "2026-08-01";
      const { resolved } = await resolveTrackedYieldSources({
        db: mockD1([{ match: "pharos:yield-sync:tier1-previous-rate", rows: [] }, { match: "yield-sync:price-latest", rows: [] }]),
        startSec: now, sevenDaysAgoSec: now - 7 * D, dlPools: [], onChainRates: new Map(), safetyScores: new Map(), riskFreeRates,
      });
      for (const id of ["ustbl-spiko", "eutbl-spiko"]) {
        const entry = resolved.find((r) => r.id === id && r.yield?.dataSource === "rate-derived")!;
        const row = (await evaluateYieldSourcesCooperative(baseEvaluationInput({
          startSec: now, resolved: [entry], riskFreeRates,
          safetyScores: new Map([[id, { score: 80, grade: "B+" }]]), sourceHistory: rateHist(id, entry.yield!.currentApy),
        }), noYield)).evaluatedSources[0];
        const productKey = id === "ustbl-spiko" ? "USD_EFFR" : "EUR";
        const reason = expired === productKey ? "source-stale" : id === "eutbl-spiko" && expired === "USD" ? "benchmark-stale" : null;
        expect(row.pysNullReason, `${id}/${expired}`).toBe(reason);
        expect(row.sourceFreshness).toBe(reason === "source-stale" ? "stale" : "fresh");
        if (reason) expect(row.pharosYieldScore).toBeNull(); else expect(row.pharosYieldScore).toBeTypeOf("number");
      }
    }
  });

  it("rejects overflow before admitting an on-chain source or its exchange-rate anchor", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const result = await resolve(undefined, 1, 1e-20);
    expect(result.resolved.some((e) => e.id === "sdai-sky" && e.yield?.dataSource === "onchain")).toBe(false);
    expect(result.envelopeRejections).toContainEqual(expect.objectContaining({ stablecoinId: "sdai-sky", computedApy: null, rejectionReason: "non-finite-annualization" }));
  });

  it.each(["latest", "anchor"])("retries mandatory %s prices without changing APY/clocks; aborts and exhausts", async (read) => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const error = new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
    for (const mode of ["recover", "abort", "exhaust"]) {
      const latest = { match: "yield-sync:price-latest", rows: [{ price: 1.01, price_observed_at: now - 1 }] };
      const anchor = { match: "yield-sync:price-anchor", rows: [{ price: 1, price_observed_at: now - 30 * D + 1 }] };
      const failed = { ...(read === "latest" ? latest : anchor), throwError: error as unknown };
      const db = mockD1(read === "latest" ? [failed, anchor] : [latest, failed]);
      const controller = new AbortController(), pending = getPriceDerivedApy(db, "sdai-sky", controller.signal);
      const checked = mode === "recover" ? pending : expect(pending).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(9_999);
      const initialReadCount = read === "latest" ? 1 : 2;
      expect(db.getHistory()).toHaveLength(initialReadCount);
      if (mode === "abort") controller.abort(error);
      if (mode === "recover") failed.throwError = undefined;
      await vi.runAllTimersAsync();
      if (mode === "recover") expect(await checked).toEqual({ apy: (Math.pow(1.01, 365.25 / (30 - 2 / D)) - 1) * 100, sourceObservedAt: now - 1, comparisonAnchorObservedAt: now - 30 * D + 1 });
      else await checked;
      expect(db.getHistory()).toHaveLength(mode === "abort" ? initialReadCount : mode === "recover" ? 3 : initialReadCount + 3);
    }
  });

  it("selects the latest admissible quote and anchors by quote time", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const insert = sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at) VALUES (?, ?, 1e6, ?, ?)");
      const id = "earnusd-lido", quoteAt = now - D + 60, anchorAt = quoteAt - 8 * D;
      insert.run(id, now - 8 * D, 1, anchorAt);
      insert.run(id, now - D, Math.pow(1.05, 8 / 365.25), quoteAt);
      insert.run(id, now, 1, quoteAt - 3_600);
      insert.run(id, now + D, 10, now + 60);
      const result = await getPriceDerivedApy(db, id);
      expect(result).toMatchObject({ sourceObservedAt: quoteAt, comparisonAnchorObservedAt: anchorAt });
      expect(result?.apy).toBeCloseTo(5);
    } finally { sqlite.close(); }
  });

  it("rejects overflowing price annualization rather than returning a zero observation", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    expect(await getPriceDerivedApy(mockD1([
      { match: "yield-sync:price-anchor", rows: [{ price: 1e-20, price_observed_at: now - 7 * D }] },
      { match: "yield-sync:price-latest", rows: [{ price: 1, price_observed_at: now }] },
    ]), "sdai-sky")).toBeNull();
  });

  it("withholds apy7d on monthly-epoch sources and keeps apy30d at ~10.41% (never 41.43%) despite an 8d-old seed and linked variants", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const prevRate = 1.121;
    const currRate = 1.129544;
    // 28-day epoch yield: (1.129544 / 1.121)^(365.25/28) - 1 ≈ 10.41%
    const epochApy = (Math.pow(currRate / prevRate, 365.25 / 28) - 1) * 100;
    expect(epochApy).toBeCloseTo(10.41, 1);

    const riskFreeRates = benchmarks();
    const cases = [
      { id: "aa-falconx-mev-capital", symbol: "AA_falconxUSDC", sourceKey: "onchain:aa-falconx-mev-capital" },
      { id: "mglo-midas-fasanara", symbol: "mGLO", sourceKey: "onchain:mglo-midas-fasanara" },
      { id: "usdc-circle", symbol: "USDC", sourceKey: "linked-variant:aa-falconx-mev-capital:onchain:aa-falconx-mev-capital" },
    ] as const;

    for (const { id, symbol, sourceKey } of cases) {
      const entry = {
        id,
        symbol,
        yield: resolvedYield({
          dataSource: "onchain",
          sourceKey,
          currentApy: epochApy,
          apyBase: epochApy,
          apyReward: null,
          exchangeRate: currRate,
          sourceObservedAt: now,
          comparisonAnchorObservedAt: now - 28 * D,
          sourceTvlUsd: 50_000_000,
          yieldType: sourceKey.startsWith("linked-variant:") ? "lending-opportunity" : "lending-vault",
        }),
      };
      // Seed ingested 8 days ago with old rate (1.121) — previously caused resolveSharePriceApy30d
      // to compute (1.129544 / 1.121)^(365.25 / 8) - 1 = 41.43%!
      const seedHistory = [{
        stablecoin_id: id,
        source_key: sourceKey,
        recorded_at: now - 8 * D,
        source_observed_at: now - 28 * D,
        is_best: 1,
        apy: 0,
        apy_base: null,
        exchange_rate: prevRate,
        source_tvl_usd: 50_000_000,
        data_source: "onchain",
        yield_source: "Pareto Credit",
        yield_type: "lending-vault",
      }];

      const { evaluatedSources } = await evaluateYieldSourcesCooperative(baseEvaluationInput({
        startSec: now,
        resolved: [entry],
        riskFreeRates,
        safetyScores: new Map([[id, { score: 80, grade: "B+" }], ["aa-falconx-mev-capital", { score: 80, grade: "B+" }]]),
        sourceHistory: new Map([[buildHistoryKey(id, sourceKey), seedHistory]]),
      }), noYield);

      expect(evaluatedSources[0]?.apy7d, sourceKey).toBeNull();
      expect(evaluatedSources[0]?.apy30d, sourceKey).toBeCloseTo(epochApy, 2);
      expect(evaluatedSources[0]?.apy30d, sourceKey).toBeLessThan(15);
    }
  });

  it("keeps monthly-epoch feeds fresh at day 27 (55d anchor age) and rejects invalid spacing in evaluation and API hydration", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const id = "aa-falconx-mev-capital";
    const sourceKey = `onchain:${id}`;
    const riskFreeRates = benchmarks();
    const safetyScores = new Map([[id, { score: 80, grade: "B+" }]]);

    const evaluateCase = async (settledOffsetDays: number, anchorOffsetDays: number) => {
      const sourceObservedAt = now - settledOffsetDays * D;
      const comparisonAnchorObservedAt = now - anchorOffsetDays * D;
      const resolved = [{
        id,
        symbol: "AA_falconxUSDC",
        yield: resolvedYield({
          dataSource: "onchain",
          sourceKey,
          currentApy: 10.41,
          apyBase: 10.41,
          apyReward: null,
          exchangeRate: 1.129544,
          sourceObservedAt,
          comparisonAnchorObservedAt,
          returnWindowDays: anchorOffsetDays - settledOffsetDays,
          sourceTvlUsd: 100_000_000,
          yieldType: "lending-vault",
        }),
      }];
      const { evaluatedSources, bestSourceKeyByCoin, medianApy } = await evaluateYieldSourcesCooperative(baseEvaluationInput({
        startSec: now,
        resolved,
        riskFreeRates,
        safetyScores,
      }), noYield);
      const { rankingsPayload } = publish({ evaluatedSources, bestSourceKeyByCoin, medianApy }, riskFreeRates.USD, "gen-monthly");
      const cards = makeReportCardsV9Response();
      const active = { kind: "v9" as const, snapshot: { ...cards, updatedAt: now, cards: [{ ...cards.cards[0]!, id, score: 80, grade: "B+" }] } };
      const hydrated = hydrateYieldPayload(rankingsPayload, { updatedAt: now }, active as never, now);
      return {
        evaluated: evaluatedSources[0]!,
        hydratedRow: hydrated.payload.rankings[0],
      };
    };

    // Day 27 post-settlement with 28d epoch spacing (55d total anchor age): fresh across evaluation & hydration!
    const healthy = await evaluateCase(27, 55);
    expect(healthy.evaluated.sourceFreshness).toBe("fresh");
    expect(healthy.evaluated.rejected).toBe(false);
    expect(healthy.hydratedRow?.provenance?.sourceFreshness).toBe("fresh");

    // 13d epoch spacing (<15d) and 50d spacing (>45d) fail closed even though total age <= 90d.
    for (const [settledDays, anchorDays] of [[27, 40], [10, 60], [45, 91]] as const) {
      const invalid = await evaluateCase(settledDays, anchorDays);
      expect(invalid.evaluated.sourceFreshness, `${settledDays}/${anchorDays}`).toBe("stale");
      expect(invalid.evaluated.anomalies, `${settledDays}/${anchorDays}`).toContain("anchor-stale");
      expect(invalid.evaluated.rejected, `${settledDays}/${anchorDays}`).toBe(true);
    }

    // Missing comparison clock on a full monthly-epoch row fails closed in both evaluation and API hydration.
    const missingAnchorResolved = [{
      id,
      symbol: "AA_falconxUSDC",
      yield: resolvedYield({
        dataSource: "onchain",
        sourceKey,
        currentApy: 10.41,
        apyBase: 10.41,
        apyReward: null,
        exchangeRate: 1.129544,
        sourceObservedAt: now - 5 * D,
        comparisonAnchorObservedAt: null,
        sourceTvlUsd: 100_000_000,
        yieldType: "lending-vault",
      }),
    }];
    const missingAnchorEval = await evaluateYieldSourcesCooperative(baseEvaluationInput({
      startSec: now,
      resolved: missingAnchorResolved,
      riskFreeRates,
      safetyScores,
    }), noYield);
    expect(missingAnchorEval.evaluatedSources[0]?.sourceFreshness).toBe("stale");
    expect(missingAnchorEval.evaluatedSources[0]?.anomalies).toContain("anchor-stale");
    expect(missingAnchorEval.evaluatedSources[0]?.rejected).toBe(true);
  });

  it("never falls back to price-derived 8-day swings for monthly-epoch mglo/mglobal when Chainlink rounds are absent or rejected", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const monthlyIds = ["mglo-midas-fasanara", "mglobal-midas-fasanara"] as const;
    const riskFreeRates = benchmarks();
    const safetyScores = new Map(monthlyIds.map((id) => [id, { score: 80, grade: "B+" }]));
    // 8-day price jump of 0.762% -> ~41.43% annualized APY if price-derived were permitted!
    const priceDb = mockD1([
      { match: "pharos:yield-sync:tier1-previous-rate", rows: [] },
      { match: "yield-sync:price-anchor", rows: [{ price: 1.121, price_observed_at: now - 8 * D }] },
      { match: "yield-sync:price-latest", rows: [{ price: 1.129544, price_observed_at: now }] },
    ]);

    try {
      // Scenario A: Chainlink reads absent and DL pools empty.
      chainlinkNavMock.reads = new Map();
      const absentRes = await resolveTrackedYieldSources({
        db: priceDb,
        startSec: now,
        sevenDaysAgoSec: now - 7 * D,
        dlPools: [],
        onChainRates: new Map(),
        safetyScores,
        riskFreeRates,
      });
      for (const id of monthlyIds) {
        const rows = absentRes.resolved.filter((entry) => entry.id === id && entry.yield != null);
        expect(rows, `absent:${id}`).toEqual([]);
      }
      const absentEval = await evaluateYieldSourcesCooperative(baseEvaluationInput({
        startSec: now,
        resolved: absentRes.resolved.filter((entry) => monthlyIds.includes(entry.id as typeof monthlyIds[number]) && entry.yield != null),
        riskFreeRates,
        safetyScores,
      }), noYield);
      expect(absentEval.evaluatedSources).toEqual([]);

      // Scenario B: Chainlink round triggers apy-sanity-envelope rejection (e.g. >300% spike across epoch).
      chainlinkNavMock.reads = new Map(
        monthlyIds.map((id) => [
          id,
          {
            rate: 1.5,
            sourceObservedAt: now - D,
            venueProtocol: "midas-rwa",
            previousEpoch: { exchangeRate: 1.0, recordedAt: now - 29 * D },
          },
        ]),
      );
      const rejectedRes = await resolveTrackedYieldSources({
        db: priceDb,
        startSec: now,
        sevenDaysAgoSec: now - 7 * D,
        dlPools: [],
        onChainRates: new Map(),
        safetyScores,
        riskFreeRates,
      });
      expect(rejectedRes.envelopeRejections.map((r) => r.stablecoinId).sort()).toEqual([...monthlyIds].sort());
      for (const id of monthlyIds) {
        const rows = rejectedRes.resolved.filter((entry) => entry.id === id && entry.yield != null);
        expect(rows, `rejected:${id}`).toEqual([]);
      }
      const rejectedEval = await evaluateYieldSourcesCooperative(baseEvaluationInput({
        startSec: now,
        resolved: rejectedRes.resolved.filter((entry) => monthlyIds.includes(entry.id as typeof monthlyIds[number]) && entry.yield != null),
        riskFreeRates,
        safetyScores,
      }), noYield);
      expect(rejectedEval.evaluatedSources).toEqual([]);
    } finally {
      chainlinkNavMock.reads = null;
    }
  });

  it("selects business-day Chainlink NAV anchors by observation time and reseeds after a 15-day outage", async () => {
    vi.useFakeTimers().setSystemTime(now * 1000);
    const id = "ustb-superstate";
    const sourceKey = `onchain:${id}`;
    const reportAt = now - 2 * D; // e.g. Friday NAV read on Sunday
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      chainlinkNavMock.reads = new Map([
        [id, { rate: 11.35, sourceObservedAt: reportAt, venueProtocol: "invesco-ustb" }],
        ["mglo-midas-fasanara", {
          rate: 1.02277588,
          sourceObservedAt: now - D,
          venueProtocol: "midas-rwa",
          previousEpoch: { exchangeRate: 1.01720039, recordedAt: now - 30 * D },
        }],
      ]);

      const insert = sqlite.prepare(
        `INSERT INTO yield_history (
          stablecoin_id, source_key, recorded_at, source_observed_at, is_best,
          apy, apy_base, exchange_rate, data_source, publication_state
        ) VALUES (?, ?, ?, ?, 1, 4.2, 4.2, ?, 'onchain', 'published')`,
      );
      // 15-day-old expired anchor (outside 14d comparison budget) + a row ingested 8d ago whose
      // observation clock is only 5d before reportAt (must NOT satisfy the 7d observation cutoff).
      insert.run(id, sourceKey, now - 15 * D, now - 15 * D, 11.30);
      insert.run(id, sourceKey, now - 8 * D, reportAt - 5 * D, 11.34);

      const outageRes = await resolveTrackedYieldSources({
        db,
        startSec: now,
        sevenDaysAgoSec: now - 7 * D,
        dlPools: [],
        onChainRates: new Map(),
        safetyScores: new Map(),
        riskFreeRates: benchmarks(),
      });
      const ustbOutage = outageRes.resolved.find((entry) => entry.id === id && entry.yield?.sourceKey === sourceKey)?.yield;
      // Expired 15d anchor cleared -> reseeded as anchor-only instead of sticking forever!
      expect(ustbOutage).toMatchObject({
        observationKind: "anchor-only",
        exchangeRate: 11.35,
        sourceObservedAt: reportAt,
        comparisonAnchorObservedAt: null,
      });

      // Monthly Chainlink NAV emits returnWindowDays so apy7d is withheld.
      const mglo = outageRes.resolved.find((entry) => entry.id === "mglo-midas-fasanara" && entry.yield?.sourceKey === "onchain:mglo-midas-fasanara")?.yield;
      expect(mglo?.returnWindowDays).toBe(29);

      // Once a valid anchor exists (>=7d before reportAt AND <=14d before now), full APY resolves cleanly.
      const validAnchorAt = reportAt - 8 * D; // 10d before now (<=14d) and 8d before reportAt (>=7d)
      insert.run(id, sourceKey, validAnchorAt + 60, validAnchorAt, 11.32);
      const recoveredRes = await resolveTrackedYieldSources({
        db,
        startSec: now,
        sevenDaysAgoSec: now - 7 * D,
        dlPools: [],
        onChainRates: new Map(),
        safetyScores: new Map(),
        riskFreeRates: benchmarks(),
      });
      const ustbRecovered = recoveredRes.resolved.find((entry) => entry.id === id && entry.yield?.sourceKey === sourceKey)?.yield;
      expect(ustbRecovered?.observationKind).toBeUndefined();
      expect(ustbRecovered?.comparisonAnchorObservedAt).toBe(validAnchorAt);
      expect(ustbRecovered?.currentApy).toBeGreaterThan(0);
    } finally {
      chainlinkNavMock.reads = null;
      sqlite.close();
    }
  });
});
