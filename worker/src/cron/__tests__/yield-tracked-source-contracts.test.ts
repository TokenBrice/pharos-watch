import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { YieldPublicDecisionLedgerSchema, YieldRankingsResponseSchema } from "@shared/types/yield";
import { YieldRankingSummarySchema, YieldRankingsSummaryResponseSchema } from "@shared/types/yield-summary";
import { matchMarker, mockD1 } from "@shared/test-utils/mock-d1";
import type * as TrackedUtilsModule from "@shared/lib/tracked-stablecoin-utils";
import type * as StablecoinRegistryModule from "@shared/lib/stablecoins/registry";

vi.mock("@shared/lib/tracked-stablecoin-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof TrackedUtilsModule>();
  const registry = await vi.importActual<typeof StablecoinRegistryModule>("@shared/lib/stablecoins/registry");
  return {
    ...actual,
    // Exercise the wrapper configuration contract explicitly even when current
    // catalog parents are not in the production yield-bearing cohort.
    ACTIVE_YIELD_BEARING_STABLECOINS: ["ftusd-flying-tulip", "thusd-theo", "susde-ethena", "ybold-yearn", "gtusdc-gauntlet", "bbqusdc-steakhouse", "stusds-sky"]
      .map((id) => registry.TRACKED_META_BY_ID.get(id)!),
  };
});
vi.mock("../yield-sync/sources-optional", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/sources-optional")>();

  return {
    ...actual,
    TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID: new Map(),
    STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY: [],
  };
});
vi.mock("../yield-sync/state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-sync/state")>();

  return {
    ...actual,
    getPriceDerivedApy: vi.fn(async () => null),
  };
});

import { resolveTrackedYieldSources } from "../yield-sync/resolve-observations";
import { baseEvaluationInput, morphoVaultResponses, resolvedYield } from "./yield-evaluation.test-support";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { evaluateYieldSourcesCooperative } from "../yield-sync/evaluation";
import { buildPreviewYieldRankingsArtifacts, publishYieldCoordinatorResults } from "../yield-sync/publication";
import { FIXED_NOW, makeBenchmarkMeta, makeBenchmarkRegistry, makeSafetySnapshotMeta } from "./yield-publication.test-support";
import { TRACKED_OPTIONAL_SOURCE_REGISTRY, TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID } from "../yield-sync/sources-optional";
import { morphoRateLimitCacheKey, parseMorphoRateLimitBackoff, persistMorphoRateLimitBackoff } from "../../lib/morpho-rate-limit";
import * as fetchRetry from "../../lib/fetch-retry";
import { STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { buildYieldStorageRows } from "../yield-sync/publication-rows";
import { publishYieldRowsAtomically } from "../yield-sync/publication-storage";
import { loadYieldHistorySnapshots } from "../yield-sync/history-repository";
import { computeYieldCandidateStatistics } from "../yield-sync/candidate-statistics";
import { readYieldRankingsCoinCache } from "../../lib/yield-rankings-coin-cache";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import { buildSelectorRows } from "@shared/lib/selector/data-adapter";
import { resolveYieldSourceRail } from "@shared/lib/selector/yield-source";
import type { MergedRow, RecommendedSource, SelectorInput } from "@shared/lib/selector/types";
import { makeInput } from "@shared/lib/selector/__tests__/fixture";
import { appendLinkedVariantParentYieldSources } from "../yield-sync/resolve-linked-variants";
import { buildYieldHistoryEvaluationInputsCooperative } from "../yield-sync/history-evidence";
import { computeApyFromRate } from "../yield-helpers";
import { getPriceDerivedApy } from "../yield-sync/state";
import { getPublishableNonOnchainCoverageIds } from "../yield-sync/health-policy";

const selectYieldSource = (row: MergedRow, input: SelectorInput): RecommendedSource | null => {
  const { rail, exclusion } = resolveYieldSourceRail(row, input);
  return exclusion == null ? rail?.source ?? null : null;
};

const previousReasonCode = z.enum([
  "best-by-confidence-and-apy", "deterministic-preferred", "curated-over-discovered", "tier-preference",
  "tvl-floor", "freshness-tiebreaker", "fallback", "no-alternatives",
]);
const PreviousRankingsSchema = YieldRankingsResponseSchema.extend({
  rankings: z.array(YieldRankingsResponseSchema.shape.rankings.element.extend({
    decisionLedger: YieldPublicDecisionLedgerSchema.pick({
      selectedReasonCode: true, previousBestSourceKey: true, sourceSwitch: true,
      apy30dDeltaFromPrevious: true, rejectedCount: true, alternatives: true,
    }).extend({ selectedReasonCode: previousReasonCode }).nullable().optional(),
  })),
});
const PreviousSummarySchema = YieldRankingsSummaryResponseSchema.extend({
  rankings: z.array(YieldRankingSummarySchema.extend({ decisionReasonCode: previousReasonCode.optional() })),
});

describe("tracked holder source contracts", () => {
  it("shares a direct Morpho 429 across tracked vaults until Retry-After expires", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    const startSec = Math.floor(Date.now() / 1000);
    const clock = vi.spyOn(Date, "now").mockReturnValue(startSec * 1000);
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response("slow down", { status: 429, headers: { "Retry-After": "604800" } }));
    try {
      const onOutcome = vi.fn();
      for (const origin of ["reserve-adapter", "yield-supplemental"] as const) {
        await persistMorphoRateLimitBackoff(db, { backoffSec: 600, source: "default" }, startSec, origin);
      }
      const readers = Object.values(MORPHO_NET_YIELD_SOURCES).map(({ sourceKey }) =>
        TRACKED_OPTIONAL_SOURCE_REGISTRY.find((entry) => entry.sourceKey === sourceKey)!);
      for (const reader of readers) await expect(reader.run({ db, startSec, onOutcome })).resolves.toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
      expect(onOutcome).toHaveBeenCalledTimes(readers.length);
      const row = await db.prepare("SELECT value FROM cache WHERE key = ?").bind(morphoRateLimitCacheKey("yield-direct")).first<{ value: string }>();
      expect(parseMorphoRateLimitBackoff(row?.value, startSec)).toMatchObject({
        origin: "yield-direct", source: "retry-after", backoffUntilSec: startSec + 21_600,
      });
      clock.mockReturnValue((startSec + 21_600) * 1000);
      await readers[0]!.run({ db, startSec: startSec + 21_600 });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
      clock.mockRestore();
      sqlite.close();
    }
  });

  it.each(Object.values(MORPHO_NET_YIELD_SOURCES))("selects clocked Morpho net APY for $stablecoinId", async (config) => {
    const { stablecoinId: id, sourceKey, vaultAddress, supplementalSourceKey } = config;
    const reader = TRACKED_OPTIONAL_SOURCE_REGISTRY.find((entry) => entry.sourceKey === sourceKey)!;
    const { startSec } = baseEvaluationInput();
    const observedAt = startSec - 60;
    const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const fetchSource = vi.spyOn(fetchRetry, "fetchJsonWithRetry");
    const mockRest = (overrides = {}) => fetchSource.mockImplementation(
      morphoVaultResponses(vaultAddress, usdc, observedAt, overrides),
    );
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const onOutcome = vi.fn();
      for (const timestamp of [null, startSec + 1, startSec - STALE_THRESHOLD_MS / 1000 - 1]) {
        mockRest({ history: { params: { chain_id: "1", vault_address: vaultAddress }, data: [{ timestamp, apy: 0.03 }] } });
        await expect(reader.run({ db, startSec, onOutcome })).resolves.toBeNull();
      }
      for (const overrides of [
        { state: { data: null } },
        { vault: { data: { chain_id: 1, address: vaultAddress, fee_wad: "0", asset: { address: usdc, decimals: 6 } } } },
        { history: { params: { chain_id: "1", vault_address: vaultAddress }, data: [] } },
        { history: { params: { chain_id: "1", vault_address: vaultAddress }, data: [{ timestamp: observedAt, apy: null }] } },
        { price: { data: { chain_id: 1, address: usdc, price: 1, timestamp: String(startSec - STALE_THRESHOLD_MS / 1000 - 1) } } },
        { price: { data: { chain_id: 1, address: usdc, price: 1, timestamp: String(startSec + 301) } } },
      ]) {
        mockRest(overrides);
        await expect(reader.run({ db, startSec, onOutcome })).resolves.toBeNull();
      }
      expect(onOutcome).not.toHaveBeenCalled();
      for (const overrides of [
        { vault: { data: { chain_id: 1, address: "0xwrong", fee_wad: "50000000000000000", asset: { address: usdc, decimals: 6 } } } },
        { vault: { data: { chain_id: 1, address: vaultAddress, fee_wad: "50000000000000000", asset: { address: "0xwrong", decimals: 6 } } } },
        { state: { data: [] } },
        { state: { data: { chain_id: 1, address: vaultAddress } } },
        { history: { params: { chain_id: "1", vault_address: "0xwrong" }, data: [{ timestamp: observedAt, apy: 0.03 }] } },
        { price: { data: { chain_id: 1, address: "0xwrong", price: 1, timestamp: String(observedAt) } } },
      ]) {
        onOutcome.mockClear();
        mockRest(overrides);
        await expect(reader.run({ db, startSec, onOutcome })).resolves.toBeNull();
        expect.soft(onOutcome.mock.calls).toEqual([[{ label: config.timeoutLabel, outcome: "failed" }]]);
      }
      mockRest();
      const quote = (await reader.run({ db, startSec }))!;
      expect(quote).toMatchObject({ currentApy: 3, apyBase: 3, apyReward: null, sourceKey, sourceObservedAt: observedAt });
      expect(quote.sourceTvlUsd).toBeCloseTo(16_732_334.16, 2);
      const row = { id, symbol: "USDC" };
      const supplemental = { ...row, yield: { ...quote, sourceKey: supplementalSourceKey, dataSource: "protocol-api" as const, yieldType: "lending-opportunity" as const, currentApy: 4, sourceObservedAt: observedAt } };
      const onchain = { ...row, yield: { ...quote, sourceKey: `onchain:${id}`, dataSource: "onchain" as const, currentApy: 5 } };
      const morpho = { ...row, yield: quote };
      const earlier = { ...row, yield: { ...quote, currentApy: 1, sourceObservedAt: observedAt - 60 } };
      const riskFreeRateMeta = makeBenchmarkMeta();
      for (const [i, [resolved, expected]] of ([
        [[earlier], sourceKey], [[supplemental, onchain, morpho], onchain.yield.sourceKey],
        [[supplemental, onchain], onchain.yield.sourceKey], [[supplemental, morpho], sourceKey], [[supplemental], undefined],
      ] as const).entries()) {
        const publishedAt = startSec + i * 3600;
        const evaluation = await evaluateYieldSourcesCooperative(baseEvaluationInput({ startSec: publishedAt, resolved: [...resolved] }));
        expect(evaluation.bestSourceKeyByCoin.get(id)).toBe(expected);
        // A supplemental comparison alone cannot mask a deterministic outage.
        expect(getPublishableNonOnchainCoverageIds(evaluation.evaluatedSources).has(id))
          .toBe(resolved.some((entry) => entry.yield.sourceKey === sourceKey));
        const { previewRankingsPayload, publicationViews, acceptedSources } = buildPreviewYieldRankingsArtifacts({
          ...evaluation, startSec: publishedAt, riskFreeRateMeta, riskFreeRate: riskFreeRateMeta.rate,
          riskFreeRates: makeBenchmarkRegistry(riskFreeRateMeta),
          safetySnapshot: makeSafetySnapshotMeta(), medianApy: null,
        });
        const generation = { startSec: publishedAt, generationId: `test-${i}` };
        const rows = buildYieldStorageRows({ ...generation, evaluatedSources: acceptedSources, publicationViews });
        const { rankings } = previewRankingsPayload;
        await publishYieldRowsAtomically(db, { ...generation, ...rows, rankingsPayload: { ...previewRankingsPayload, publication: generation } });
        expect(JSON.parse((await readYieldRankingsCoinCache(db, id))!.value).rankings).toEqual(JSON.parse(JSON.stringify(rankings)));
        if (i === 1) {
          const summary = projectYieldRankingsSummary(previewRankingsPayload);
          expect(summary.rankings[0]).toMatchObject({ currentApy: 5, dataSource: "onchain" });
          expect.soft(PreviousRankingsSchema.safeParse(previewRankingsPayload).error?.issues).toBeUndefined();
          expect.soft(PreviousSummarySchema.safeParse(summary).error?.issues).toBeUndefined();
          expect(rankings[0]?.altSources.map(({ currentApy }) => currentApy).sort()).toEqual([3, 4]);
          expect.soft(rankings[0]?.decisionLedger?.alternatives.find((alt) => alt.sourceKey === sourceKey)?.selectionRank).toBe(2);
          expect.soft(rankings[0]?.altSources.find((alt) => alt.sourceKey === sourceKey)?.selectionRank).toBe(2);
        }
      }
      expect(sqlite.prepare("SELECT recorded_at, is_best, apy FROM yield_history WHERE source_key = ? ORDER BY recorded_at DESC LIMIT 1")
        .get(supplementalSourceKey)).toEqual({ recorded_at: startSec + 4 * 3600, is_best: 0, apy: 4 });
      expect(sqlite.prepare("SELECT is_best FROM yield_data WHERE source_key = ?").get(supplementalSourceKey)).toEqual({ is_best: 0 });
      const next = baseEvaluationInput({ startSec: startSec + 5 * 3600 });
      const history = await loadYieldHistorySnapshots(db, [id], next.startSec, next.sevenDaysAgoSec, {
        sourceKeysByStablecoin: new Map([[id, new Set([sourceKey])]]),
      });
      expect(history.prevBestRows[0]).toMatchObject({ source_key: sourceKey, recorded_at: startSec + 3 * 3600 });
      const stats = computeYieldCandidateStatistics({ ...quote, currentApy: 6, sourceObservedAt: next.startSec },
        history.historyRows.filter((sample) => sample.source_key === sourceKey), false, next.startSec, next.sevenDaysAgoSec, "fresh");
      expect(stats).toMatchObject({ apy7d: 10 / 3, apy30d: 10 / 3 });
    } finally {
      fetchSource.mockRestore();
      sqlite.close();
    }
  });

  it.each(Object.values(MORPHO_NET_YIELD_SOURCES))("uses $stablecoinId share-price history during a Morpho outage", async (config) => {
    const { stablecoinId: id, sourceKey } = config;
    const parentId = "usdc-circle";
    const onchainKey = `onchain:${id}`;
    const linkedKey = `linked-variant:${id}:${onchainKey}`;
    const { startSec } = baseEvaluationInput();
    const anchorDays = 15;
    const anchorAt = startSec - anchorDays * 86400;
    const recoveryAt = startSec + 7 * 86400;
    const riskFreeRateMeta = makeBenchmarkMeta();
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      for (const observedAt of [anchorAt, startSec - 3600, startSec, recoveryAt]) {
        const healthy = observedAt === anchorAt;
        const flat = !healthy && observedAt < startSec;
        const outage = observedAt === startSec;
        const vault = { sourcePool: null, sourceObservedAt: observedAt };
        const input = baseEvaluationInput({
          startSec: observedAt, stablecoinSupplyById: new Map([[parentId, 10_000_000]]),
          tier1PrevRates: new Map([[id, 1.25]]),
        });
        if (observedAt >= startSec) {
          const { resolved, tier1PrevRates } = await resolveTrackedYieldSources({
            ...input, db,
            onChainRates: new Map([[id, { sourceObservedAt: observedAt, rate: outage ? 1.2525 : 1.255, sourceTvlUsd: 1_000_000 }]]),
          });
          input.resolved = resolved;
          input.tier1PrevRates = tier1PrevRates;
        } else {
          input.resolved.push({ id, symbol: "VAULT", yield: resolvedYield({ ...vault, sourceKey: onchainKey,
            dataSource: "onchain", currentApy: flat ? 0 : 5, exchangeRate: 1.25, sourceTvlUsd: 1_000_000 }) });
        }
        if (healthy) input.resolved.push({ id, symbol: "VAULT", yield: resolvedYield({ ...vault, sourceKey, dataSource: "protocol-api", currentApy: 3 }) });
        appendLinkedVariantParentYieldSources(input.resolved);
        const history = await loadYieldHistorySnapshots(db, [id, parentId], observedAt, input.sevenDaysAgoSec, {
          sourceKeysByStablecoin: new Map([[id, new Set([onchainKey])], [parentId, new Set([linkedKey])]]),
        });
        if (!healthy) expect(history.historyRows.filter((row) => row.data_source === "onchain")
          .map((row) => row.exchange_rate).sort((a, b) => (a ?? 0) - (b ?? 0)))
          .toEqual(observedAt === recoveryAt ? [1.25, 1.25, 1.25, 1.25, 1.2525] : outage ? [1.25, 1.25, 1.25, 1.25] : [1.25, 1.25]);
        const evaluation = await evaluateYieldSourcesCooperative({ ...input, ...await buildYieldHistoryEvaluationInputsCooperative(history) });
        const { previewRankingsPayload, publicationViews, acceptedSources } = buildPreviewYieldRankingsArtifacts({
          ...evaluation, startSec: observedAt, riskFreeRateMeta, riskFreeRate: riskFreeRateMeta.rate,
          riskFreeRates: makeBenchmarkRegistry(riskFreeRateMeta), safetySnapshot: makeSafetySnapshotMeta(),
        });
        const generation = { startSec: observedAt, generationId: `test-${observedAt}` };
        const rows = buildYieldStorageRows({
          ...generation, evaluatedSources: acceptedSources, publicationViews,
          anchorOnlySources: input.resolved.filter((entry) => entry.yield?.observationKind === "anchor-only"),
        });
        await publishYieldRowsAtomically(db, { ...generation, ...rows, rankingsPayload: { ...previewRankingsPayload, publication: generation } });
        const [published] = JSON.parse((await readYieldRankingsCoinCache(db, parentId))!.value).rankings;
        if (flat) {
          // A measured 0% publishes, and both rows keep its share price in history.
          expect(published).toMatchObject({ currentApy: 0, provenance: { sourceKey: linkedKey } });
          continue;
        }
        if (outage) {
          // The expired anchor derives no return; the fresh share price must
          // persist as the next comparison anchor instead of being discarded.
          expect(previewRankingsPayload.rankings).toEqual([]);
          expect(published).toBeUndefined();
          expect(sqlite.prepare("SELECT exchange_rate, apy, apy_base FROM yield_history WHERE source_key = ? AND recorded_at = ?")
            .get(onchainKey, startSec)).toEqual({ exchange_rate: 1.2525, apy: 0, apy_base: null });
          continue;
        }
        // Recovery: the next seven-day comparison derives its return from the
        // outage run's persisted anchor; apy30d keeps the oldest window anchor.
        const expectedApy = computeApyFromRate(1.255, 1.2525, 7);
        const expectedApy30d = computeApyFromRate(1.255, 1.25, anchorDays + 7);
        expect(published).toMatchObject(healthy
          ? { currentApy: 5, provenance: { sourceKey: linkedKey } }
          : { currentApy: expectedApy, apy30d: expectedApy30d, sourceTvlUsd: 1_000_000,
            provenance: { sourceKey: linkedKey, apy30dAnchorObservedAt: anchorAt } });
        const priorRate = sqlite.prepare("SELECT exchange_rate_prev FROM yield_data WHERE stablecoin_id = ? AND source_key = ?");
        if (healthy) {
          expect.soft(priorRate.get(id, onchainKey)).toEqual({ exchange_rate_prev: 1.25 });
          expect.soft(priorRate.get(parentId, linkedKey)).toEqual({ exchange_rate_prev: 1.25 });
        } else {
          expect(priorRate.get(parentId, linkedKey)).toEqual({ exchange_rate_prev: 1.2525 });
          const { rows: selectorRows } = buildSelectorRows({
            yieldData: previewRankingsPayload, now: observedAt, stablecoinsData: null, pegData: null,
            reportData: null, stressData: null, dexData: null,
          });
          for (const [coinId, fallbackKey] of [[id, onchainKey], [parentId, linkedKey]]) {
            expect.soft(selectYieldSource(selectorRows.get(coinId)!, makeInput({ profile: "yield", minApy: 3 })))
              .toMatchObject({ sourceKey: fallbackKey, chain: "ethereum", apy30d: expectedApy30d });
          }
        }
      }
    } finally {
      sqlite.close();
    }
  });

  it.each(Object.values(MORPHO_NET_YIELD_SOURCES))("resolves $stablecoinId price fallback with unusable RPC", async ({ stablecoinId: id }) => {
    const input = baseEvaluationInput({
      stablecoinSupplyById: new Map([["usdc-circle", 10_000_000]]),
    });
    const price = { apy: 5.35, sourceObservedAt: input.startSec, comparisonAnchorObservedAt: input.sevenDaysAgoSec };
    for (const staleRpc of [false, true] as const) {
      await vi.mocked(getPriceDerivedApy).withImplementation(async (_db, coinId) => coinId === id ? price : null, async () => {
        const db = mockD1(staleRpc ? [matchMarker("yield-sync:tier1-previous-rate", [{
          stablecoin_id: id, exchange_rate: 1.25, recorded_at: input.startSec - 15 * 86400,
        }])] : []);
        const { resolved } = await resolveTrackedYieldSources({
          ...input, db, onChainRates: new Map(staleRpc ? [[id, { sourceObservedAt: input.startSec, rate: 1.2525 }]] : []),
        });
        appendLinkedVariantParentYieldSources(resolved);
        const evaluation = await evaluateYieldSourcesCooperative({ ...input, resolved });
        const { bestSourceKeyByCoin, evaluatedSources } = evaluation;
        expect.soft(getPublishableNonOnchainCoverageIds(evaluatedSources).has(id)).toBe(true);
        expect.soft(bestSourceKeyByCoin.get(id), `stale RPC ${staleRpc}`).toBe("price-derived");
        // Without a measured venue TVL source, price-derived fallback must not project onto parent USDC.
        expect.soft(bestSourceKeyByCoin.get("usdc-circle"), `stale RPC ${staleRpc}`).toBeUndefined();
        const riskFreeRateMeta = makeBenchmarkMeta();
        const { previewRankingsPayload } = buildPreviewYieldRankingsArtifacts({
          ...evaluation, startSec: input.startSec, riskFreeRateMeta, riskFreeRate: riskFreeRateMeta.rate,
          riskFreeRates: input.riskFreeRates, safetySnapshot: makeSafetySnapshotMeta(),
        });
        const { rows } = buildSelectorRows({
          yieldData: previewRankingsPayload, now: input.startSec, stablecoinsData: null, pegData: null,
          reportData: null, stressData: null, dexData: null,
        });
        expect.soft(selectYieldSource(rows.get(id)!, makeInput({ profile: "yield", minApy: 3 })))
          .toMatchObject({ sourceKey: "price-derived", chain: "ethereum", apy30d: price.apy });
      });
    }
  });

  it("preserves the prior venue evidence for the stUSDS on-chain return", async () => {
    const id = "stusds-sky";
    const input = baseEvaluationInput();
    const db = mockD1([matchMarker("yield-sync:tier1-previous-rate", [{
      stablecoin_id: id, exchange_rate: 1.25, recorded_at: input.sevenDaysAgoSec,
    }])], { assertMatchesUsed: true });
    const { resolved } = await resolveTrackedYieldSources({
      ...input, db, onChainRates: new Map([[id, { sourceObservedAt: input.startSec, rate: 1.2525, sourceTvlUsd: 1_000_000 }]]),
    });
    const onchain = resolved.find((entry) => entry.id === id && entry.yield?.dataSource === "onchain")?.yield;
    expect(onchain?.currentApy).toBeGreaterThan(3);
    expect(onchain?.chain).toBeUndefined();
  });

  it.each([["throw", false], ["null", false], ["null", true]] as const)("publishes a negative holder observation despite optional %s (stale: %s)", async (mode, stale) => {
    const { sqlite, db } = createLatestSchemaSqlite();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    try {
      const startSec = Math.floor(Date.now() / 1000);
      const sevenDaysAgoSec = startSec - 7 * 86400;
      const publishedAt = startSec + (stale ? STALE_THRESHOLD_MS / 1000 + 1 : 0);
      const entry = TRACKED_OPTIONAL_SOURCE_REGISTRY.find((source) => source.stablecoinId === "ybold-yearn")!;
      TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID.set(entry.stablecoinId, [entry]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchSource = vi.spyOn(fetchRetry, "fetchJsonWithRetry");
      if (mode === "throw") fetchSource.mockRejectedValueOnce(new Error("Yearn unavailable"));
      else fetchSource.mockResolvedValueOnce({ response: new Response("{}"), body: {} });
      const onOutcome = vi.fn();
      const resolveDb = mockD1([matchMarker("yield-sync:tier1-previous-rate", [{
        stablecoin_id: "susde-ethena", exchange_rate: 1.0, recorded_at: sevenDaysAgoSec,
      }])]);
      const negativeRate = Math.pow(0.95, 7 / 365.25);
      const { resolved } = await resolveTrackedYieldSources({
        db: resolveDb,
        startSec,
        sevenDaysAgoSec,
        riskFreeRates: baseEvaluationInput().riskFreeRates,
        onChainRates: new Map([["susde-ethena", { rate: negativeRate, sourceObservedAt: startSec, sourceTvlUsd: 500_000_000 }]]),
        safetyScores: new Map(),
        onOptionalSourceOutcome: onOutcome,
      });
      expect(onOutcome.mock.calls).toEqual([[{ label: "Yearn yBOLD source", outcome: "failed" }]]);
      const failures = warn.mock.calls.map(([line]) => JSON.parse(line))
        .filter((record) => record.event === "optional_yield_source_failed");
      expect(failures).toMatchObject([{
        source: "Yearn yBOLD source",
        errorMessage: mode === "throw" ? "Yearn unavailable" : expect.stringContaining("malformed"),
      }]);
      expect(resolved.filter((source) => source.id === "ybold-yearn" && source.yield != null)).toEqual([]);
      const holder = resolved.find((entry) => entry.id === "susde-ethena");
      expect(holder?.yield?.currentApy).toBeCloseTo(-5, 4);
      const riskFreeRateMeta = makeBenchmarkMeta();
      const riskFreeRates = makeBenchmarkRegistry(riskFreeRateMeta);
      const evaluation = await evaluateYieldSourcesCooperative(baseEvaluationInput({
        startSec, riskFreeRates,
        resolved: [{ id: "susde-ethena", symbol: "sUSDe", yield: { ...holder!.yield!, sourceObservedAt: startSec } }],
        safetyScores: new Map([["susde-ethena", { score: 80, grade: "B+" }]]),
        stablecoinSupplyById: new Map([["susde-ethena", 10_000_000]]),
      }), { yieldToEventLoop: () => Promise.resolve() });
      expect(evaluation.evaluatedSources[0]).toMatchObject({
        pharosYieldScore: null, pysNullReason: "apy-non-positive", rejected: false,
      });
      expect(evaluation.evaluatedSources[0]?.currentApy).toBeCloseTo(-5, 4);
      const artifacts = buildPreviewYieldRankingsArtifacts({
        evaluatedSources: evaluation.evaluatedSources, bestSourceKeyByCoin: evaluation.bestSourceKeyByCoin,
        riskFreeRate: riskFreeRateMeta.rate, riskFreeRateMeta, riskFreeRates,
        safetySnapshot: makeSafetySnapshotMeta(), medianApy: -5, startSec: publishedAt,
      });
      const result = await publishYieldCoordinatorResults({
        db, startSec: publishedAt, previewRankingsPayload: artifacts.previewRankingsPayload,
        publicationViews: artifacts.publicationViews, evaluatedSources: artifacts.acceptedSources,
        degradationReasons: [], resolvedCount: 1, rowsRejected: 0, divergenceFlags: 0, sourceSwitches: 0,
        safetySnapshotHeld: false,
        previousYieldPublicationSnapshot: { status: "missing", rankings: [], malformed: false },
      });
      expect(result.ok).toBe(true);
      const persistedData = sqlite.prepare("SELECT current_apy FROM yield_data").all() as Array<{ current_apy: number }>;
      expect(persistedData).toHaveLength(1);
      expect(persistedData[0]?.current_apy).toBeCloseTo(-5, 4);
      const persistedHistory = sqlite.prepare("SELECT apy FROM yield_history").all() as Array<{ apy: number }>;
      expect(persistedHistory).toHaveLength(1);
      expect(persistedHistory[0]?.apy).toBeCloseTo(-5, 4);
      const cache = sqlite.prepare("SELECT value FROM cache WHERE key = 'yield-rankings'").get() as { value: string };
      const ranking = JSON.parse(cache.value).rankings[0];
      expect(ranking.currentApy).toBeCloseTo(-5, 4);
      expect(ranking).toMatchObject({
        pharosYieldScore: null, pysNullReason: stale ? "source-stale" : "apy-non-positive",
        provenance: { scoreQualified: !stale },
      });
    } finally {
      TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID.clear();
      vi.restoreAllMocks();
      vi.useRealTimers();
      sqlite.close();
    }
  });
});
