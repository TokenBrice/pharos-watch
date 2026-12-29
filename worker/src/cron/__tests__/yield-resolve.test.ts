import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import {
  findPublishedYieldRow,
  getYieldRankingsCachePayload,
  makeDb,
  resetSyncYieldDataTest,
  cleanupSyncYieldDataTest,
} from "./sync-yield-data.test-support";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { syncYieldData } from "../sync-yield-data";
import { getCache } from "../../lib/db-cache";
import { shouldAttemptFetch } from "../../lib/circuit-breaker";
import * as yieldRateSources from "../../lib/yield-config/yield-config-rate-sources";
import {
  healthyRiskFreeRateCacheRow,
  installYieldCacheReader,
  morphoCandidate,
  supplementalFamilyCacheRow,
} from "./yield-cache.test-support";
import { appendOptionalYieldCandidate, appendPoolFamilyYieldSources, type YieldCandidateAppendStatus } from "../yield-sync/resolve-pools";
import { loadTier1PrevRateRows } from "../yield-sync/resolve-observations";
import type { ResolvedYieldCandidate, ResolvedYieldEntry } from "../yield-sync/types";

const MORPHO_KEY = "protocol-api:morpho-vault:ethereum:0xvault";

async function syncSupplementalYield(apy: number, minItems: number) {
  const nowSec = Math.floor(Date.now() / 1000);
  const db = makeDb();
  const base = morphoCandidate(nowSec);
  installYieldCacheReader(vi.mocked(getCache), {
    "yield-rankings": null,
    // Scoring evidence: the source row is only publishable while the USD
    // benchmark entry it scores against is fresh.
    risk_free_rate: healthyRiskFreeRateCacheRow(5, nowSec),
    "yield:supplemental-sources:v1:morpho": supplementalFamilyCacheRow([
      { ...base, yield: { ...base.yield, currentApy: apy, apyBase: apy } },
    ], nowSec),
  });
  vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
  mockFetch([]);

  const result = await syncYieldData(db);

  expect(result.itemCount).toBeGreaterThanOrEqual(minItems);
  return db;
}

describe("syncYieldData publication sentinels", () => {
  beforeEach(resetSyncYieldDataTest);
  afterEach(cleanupSyncYieldDataTest);

  it("publishes a resolved supplemental source and marks it best in D1 and rankings cache", async () => {
    const db = await syncSupplementalYield(6.5, 1);
    const published = findPublishedYieldRow(db, "100", (row) => row.source_key === MORPHO_KEY);
    expect(published).toMatchObject({
      data_source: "protocol-api",
      is_best: 1,
    });

    const rankings = getYieldRankingsCachePayload(db) as {
      rankings: Array<{
        id: string;
        sourceKey?: string;
        sourceRisk?: { venueProtocol?: string | null; venueChain?: string | null } | null;
      }>;
    };
    expect(rankings.rankings.find((row) => row.id === "100")).toMatchObject({
      sourceRisk: { venueProtocol: "morpho-blue", venueChain: "ethereum" },
    });
  });

  it("selects fresh observed evidence over a deterministic modeled proxy", async () => {
    const configs = yieldRateSources.RATE_DERIVED_CONFIGS as typeof yieldRateSources.RATE_DERIVED_CONFIGS;
    configs.push({
      stablecoinId: "100",
      spreadBps: 25,
      label: "T-bill proxy (net of 0.25% fee)",
    });

    try {
      const db = await syncSupplementalYield(4.5, 2);
      const observed = findPublishedYieldRow(db, "100", (row) => row.source_key === MORPHO_KEY);
      const modeled = findPublishedYieldRow(db, "100", (row) => row.source_key === "rate-derived");
      expect(observed).toMatchObject({ is_best: 1, data_source: "protocol-api" });
      expect(modeled).toMatchObject({ is_best: 0, data_source: "rate-derived" });
    } finally {
      configs.length = 0;
    }
  });

  it("keeps the cron healthy when an optional source stalls past its budget", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const db = makeDb();
    const base = morphoCandidate(nowSec);
    installYieldCacheReader(vi.mocked(getCache), {
      "yield-rankings": null,
      "yield:supplemental-sources:v1:morpho": supplementalFamilyCacheRow([
        { ...base, yield: { ...base.yield, currentApy: 6.5, apyBase: 6.5 } },
      ], nowSec),
    });
    vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
    mockFetch([
      {
        match: () => true,
        respond: (request) => request.url.includes("api-v2.pendle.finance")
          ? { stall: true }
          : { body: { error: "Not found" }, status: 404, headers: { "Content-Type": "application/json" } },
      },
    ], { requireMatch: true });

    const resultPromise = syncYieldData(db);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await resultPromise;

    expect(result.status).not.toBe("error");
    expect(result.itemCount).toBeGreaterThanOrEqual(1);
    expect(findPublishedYieldRow(db, "100", (row) => row.source_key === MORPHO_KEY)).toBeDefined();
  });
});


describe("tracked optional source anchors", () => {
  it("loads deterministic on-chain anchors with one batched query", async () => {
    const sevenDaysAgoSec = 1_747_000_000;
    const db = mockD1([
      {
        match: "pharos:yield-sync:tier1-previous-rate",
        matchBinds: [JSON.stringify(["usde-ethena", "100"]), sevenDaysAgoSec],
        rows: [
          {
            stablecoin_id: "usde-ethena",
            exchange_rate: 1.07,
            recorded_at: sevenDaysAgoSec - 3,
          },
          {
            stablecoin_id: "100",
            exchange_rate: 1.01,
            recorded_at: sevenDaysAgoSec - 9,
          },
        ],
      },
    ]);

    const rows = await loadTier1PrevRateRows(db, ["usde-ethena", "100"], sevenDaysAgoSec);

    expect(rows.get("usde-ethena")).toEqual({ exchangeRate: 1.07, recordedAt: sevenDaysAgoSec - 3 });
    expect(rows.get("100")).toEqual({ exchangeRate: 1.01, recordedAt: sevenDaysAgoSec - 9 });
    const queries = db.getHistory().filter((entry) => entry.sql.includes("pharos:yield-sync:tier1-previous-rate"));
    expect(queries).toHaveLength(1);
    expect(queries[0]?.binds).toEqual([JSON.stringify(["usde-ethena", "100"]), sevenDaysAgoSec]);
    db.assertAllMatchesUsed();
  });

  it.each([false, true])("keeps published anchor selection after transient overload: %s", async (overload) => {
    vi.useFakeTimers();
    const sqlite = createLatestSchemaSqlite().sqlite;
    try {
      const insertHistory = sqlite.prepare(
        `INSERT INTO yield_history (
          stablecoin_id, source_key, apy, data_source,
          exchange_rate, recorded_at, publication_generation_id, publication_state
        ) VALUES (?, 'tier1-anchor', 0, 'defillama', ?, ?, ?, ?)`,
      );
      const sevenDaysAgoSec = 1_747_000_000;
      insertHistory.run("100", 1.09, sevenDaysAgoSec - 1, "gen-failed", "failed");
      insertHistory.run("100", 1.08, sevenDaysAgoSec - 2, "gen-staged", "staged");
      insertHistory.run("100", 1.07, sevenDaysAgoSec - 3, "gen-published", "published");
      insertHistory.run("100", 1.06, sevenDaysAgoSec - 4, null, null);

      let reads = 0;
      const db = createSqliteD1(sqlite, { onAll: () => {
        if (++reads === 1 && overload) throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
      } });
      const pending = loadTier1PrevRateRows(db, ["100"], sevenDaysAgoSec);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(reads).toBe(1);
      await vi.runAllTimersAsync();
      const rows = await pending;
      expect(reads).toBe(overload ? 2 : 1);

      expect(rows.get("100")?.exchangeRate).toBe(1.07);
    } finally {
      sqlite.close();
      vi.useRealTimers();
    }
  });
});


describe("supplemental lending safety availability", () => {
  const morphoV2Candidate: ResolvedYieldCandidate = {
    stablecoinId: "usdc-circle",
    symbol: "USDC",
    chain: "ethereum",
    yield: {
      currentApy: 3.5,
      apyBase: 3.5,
      apyReward: null,
      sourcePool: "0x1111111111111111111111111111111111111111",
      sourceTvlUsd: 10_000_000,
      dataSource: "protocol-api",
      exchangeRate: null,
      sourceKey: "protocol-api:morpho-vault:ethereum:0x1111111111111111111111111111111111111111:v2",
      yieldSource: "Morpho V2 USDC",
      yieldType: "lending-opportunity",
      project: "morpho-blue",
      chain: "ethereum",
    },
  };

  it("drops safety-gated Morpho v2 candidates when the V9 safety snapshot is unavailable", () => {
    const resolved: ResolvedYieldEntry[] = [];

    appendPoolFamilyYieldSources({
      resolved,
      supplementalCandidates: [morphoV2Candidate],
      safetyScores: new Map([["usdc-circle", { score: 85, grade: "A-" }]]),
      safetySnapshotAvailable: false,
      stablecoinSupplyById: new Map(),
      stablecoinSupplyMapState: "ok",
    });

    expect(resolved).toHaveLength(0);
  });

  it("enforces the safety threshold for safety-gated Morpho v2 candidates when V9 scores are available", () => {
    const belowFloor: ResolvedYieldEntry[] = [];
    appendPoolFamilyYieldSources({
      resolved: belowFloor,
      supplementalCandidates: [morphoV2Candidate],
      safetyScores: new Map([["usdc-circle", { score: 49, grade: "D" }]]),
      safetySnapshotAvailable: true,
      stablecoinSupplyById: new Map(),
      stablecoinSupplyMapState: "ok",
    });
    expect(belowFloor).toHaveLength(0);

    const aboveFloor: ResolvedYieldEntry[] = [];
    appendPoolFamilyYieldSources({
      resolved: aboveFloor,
      supplementalCandidates: [morphoV2Candidate],
      safetyScores: new Map([["usdc-circle", { score: 50, grade: "C-" }]]),
      safetySnapshotAvailable: true,
      stablecoinSupplyById: new Map(),
      stablecoinSupplyMapState: "ok",
    });
    expect(aboveFloor).toHaveLength(1);
  });
});

describe("appendOptionalYieldCandidate", () => {
  function makeEntry(overrides: Partial<ResolvedYieldCandidate> = {}): ResolvedYieldCandidate {
    return {
      symbol: "USDe",
      yield: {
        currentApy: 3.2,
        apyBase: 3.2,
        apyReward: null,
        sourcePool: "pool-optional",
        sourceTvlUsd: 10_000_000_000,
        dataSource: "protocol-api",
        exchangeRate: null,
        sourceKey: "pool-optional",
        yieldType: "lending-opportunity",
        project: "proto",
        yieldSource: "aave-v3",
      },
      ...overrides,
    };
  }

  function makeCandidateInput(input: {
    resolved?: ResolvedYieldEntry[];
    stablecoinId?: string;
    chain?: string;
    yield?: Partial<ResolvedYieldCandidate["yield"]>;
    meta?: { id: string; symbol: string; contracts: Array<{ chain: string }> } | null;
    supply?: number | null;
  } = {}): Parameters<typeof appendOptionalYieldCandidate>[0] {
    const stablecoinId = input.stablecoinId ?? "usde-ethena";
    return {
      resolved: input.resolved ?? [],
      entry: makeEntry({
        stablecoinId,
        ...(input.chain ? { chain: input.chain } : {}),
        yield: {
          ...makeEntry({ stablecoinId }).yield,
          ...input.yield,
        },
      }),
      meta: input.meta === undefined
        ? { id: stablecoinId, symbol: "USDe", contracts: [{ chain: "ethereum" }] }
        : input.meta,
      stablecoinSupplyById: input.supply === undefined
        ? new Map([[stablecoinId, 2_000_000]])
        : input.supply === null
          ? new Map()
          : new Map([[stablecoinId, input.supply]]),
      stablecoinSupplyMapState: "ok",
    };
  }

  const cases: Array<{
    label: string;
    input?: Parameters<typeof makeCandidateInput>[0];
    expected: YieldCandidateAppendStatus;
    expectedLength: number;
    expectedClocks?: Partial<ResolvedYieldCandidate["yield"]>;
  }> = [
    {
      label: "returns appended when a candidate is accepted",
      input: { chain: "base" },
      expected: "appended",
      expectedLength: 1,
    },
    {
      label: "moves a legacy supplemental vault fetch clock out of observation provenance",
      input: { chain: "base", yield: { sourceKey: "protocol-api:yearn:base:0xpool", sourceObservedAt: 200 } },
      expected: "appended",
      expectedLength: 1,
      expectedClocks: { sourceObservedAt: null, sourceFetchedAt: 200 },
    },
    {
      label: "preserves an indexed APY clock independent of its fetch clock",
      input: { chain: "base", yield: { sourceKey: "protocol-api:yearn:base:0xpool", sourceObservedAt: 100, sourceFetchedAt: 200 } },
      expected: "appended",
      expectedLength: 1,
      expectedClocks: { sourceObservedAt: 100, sourceFetchedAt: 200 },
    },
    {
      label: "returns duplicate when an identical source key already exists",
      input: {
        resolved: [{
          id: "usde-ethena",
          symbol: "USDe",
          yield: {
            currentApy: 3.2,
            apyBase: 3.2,
            apyReward: null,
            sourcePool: "pool-optional",
            sourceTvlUsd: 1_000,
            dataSource: "protocol-api",
            exchangeRate: null,
            sourceKey: "pool-optional",
          },
        }],
        yield: { sourceKey: "pool-optional", sourceTvlUsd: 10_000_000_000 },
      },
      expected: "duplicate",
      expectedLength: 1,
    },
    {
      label: "returns size-gated when lending opportunity TVL fails threshold",
      input: { yield: { sourceTvlUsd: 1 } },
      expected: "size-gated",
      expectedLength: 0,
    },
    {
      label: "returns size-gated when fixed-yield TVL fails the external opportunity threshold",
      input: {
        yield: {
          sourceKey: "protocol-api:pendle:ethereum:0xpool",
          yieldSource: "Pendle fixed yield: USDe",
          yieldType: "fixed-yield",
          sourceTvlUsd: 1,
        },
      },
      expected: "size-gated",
      expectedLength: 0,
    },
    {
      label: "returns missing-meta when no stablecoin metadata is available",
      input: { yield: { sourceTvlUsd: 10_000_000_000 }, meta: null, supply: null },
      expected: "missing-meta",
      expectedLength: 0,
    },
  ];

  it.each(cases)("$label", ({ input, expected, expectedLength, expectedClocks }) => {
    const resolved = input?.resolved ?? [];
    const status = appendOptionalYieldCandidate(makeCandidateInput({ ...input, resolved }));

    expect(status).toBe(expected);
    expect(resolved).toHaveLength(expectedLength);
    if (expected === "appended") {
      expect(resolved[0]?.yield?.chain).toBe("base");
    }
    if (expectedClocks) {
      expect(resolved[0]?.yield).toMatchObject(expectedClocks);
    }
  });
});
