import { unixNowSec } from "@shared/lib/time-constants";
import { expectHeaders, expectNoStore, queryRows, queryFirst } from "./p4-route-response.test-support";
const { logMalformedJsonPathMock } = vi.hoisted(() => ({
  logMalformedJsonPathMock: vi.fn(),
}));

vi.mock("../../lib/json-decode-observability", () => ({
  logMalformedJsonPath: logMalformedJsonPathMock,
}));

// Keep the handler's evidence/failure matrix independent of the D1 projection
// SQL, exercised end-to-end in yield-history-projection.test.ts.
vi.mock(import("../../lib/yield-rankings-coin-cache"), async (original) => ({
  ...await original(),
  readYieldRankingsCoinCache: (db: D1Database) => getCache(db, "yield-rankings"),
}));

import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockD1Preset, findD1HistoryEntry } from "@shared/test-utils/mock-d1";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleYieldHistory } from "../yield-history";
import { YIELD_HISTORY_OWNERSHIP_HANDOFFS } from "../../lib/yield-history-ownership-handoffs";
import { DIRECT_PROTOCOL_API_STRATEGIES, ON_CHAIN_RATE_CONFIGS } from "../../lib/yield-config/yield-config-rate-sources";
import { YieldHistoryResponseSchema, type YieldHistoryResponse } from "@shared/types/yield";
import {
  SOURCE_RISK_GOLDEN_PUBLICATION_GENERATION_ID as GENERATION_ID,
  SOURCE_RISK_GOLDEN_UPDATED_AT,
  buildSourceRiskGoldenFixture,
  getSourceRiskGoldenRow,
} from "@shared/test-utils/yield-source-risk-golden-fixtures";
import { YIELD_HISTORY_MAX_DAYS } from "@shared/lib/yield-history-policy";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { publishedYieldCache } from "./yield-history.test-support";
import { getCache } from "../../lib/db-cache";

type YieldHistoryRow = {
  stablecoin_id: string;
  source_key: string;
  recorded_at: number;
  is_best: number;
  apy: number;
  apy_base: number | null;
  apy_reward: number | null;
  exchange_rate: number | null;
  source_tvl_usd: number | null;
  data_source: string;
  warning_signals?: string | null;
  yield_source?: string | null;
  yield_type?: string | null;
  pys_at_publish?: number | null;
  safety_at_publish?: number | null;
  variance_at_publish?: number | null;
  pys_inputs_at_publish?: string | null;
};

function makeYieldHistoryRow(overrides: Partial<YieldHistoryRow> = {}): YieldHistoryRow {
  return {
    stablecoin_id: "usdt-tether",
    source_key: "aave-v3:usdt",
    recorded_at: Math.floor(Date.now() / 1000) - 3600,
    is_best: 1,
    apy: 5.2,
    apy_base: 4,
    apy_reward: 1.2,
    exchange_rate: 1.05,
    source_tvl_usd: 50_000_000,
    data_source: "defillama",
    warning_signals: "[]",
    yield_source: "Aave v3",
    yield_type: "lending-opportunity",
    ...overrides,
  };
}

const rankingsCacheRows = (rows: Record<string, unknown>[]) => ({ match: "FROM cache WHERE key = ?", matchBinds: ["yield-rankings"], rows });
const usdtYieldHistory = (db: D1Database) => handleYieldHistory(db, new URL("https://x/api/yield-history?stablecoin=usdt-tether"));
const getYieldHistory = async (db: D1Database, query = "stablecoin=usdt-tether") =>
  readJsonResponse<YieldHistoryResponse>(await handleYieldHistory(db, new URL(`https://x/api/yield-history?${query}`)), 200);

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  logMalformedJsonPathMock.mockClear();
});

const mockD1 = createMockD1Preset([
  queryFirst("SELECT value, updated_at FROM cache WHERE key = ?", null),
  queryFirst("as started_at FROM cron_runs WHERE job = ?", null),
]);

function generationMatchedDb(rankingEntry: Record<string, unknown>, sourceKey = "aave-v3:usdt") {
  const publishedAt = SOURCE_RISK_GOLDEN_UPDATED_AT;
  const generatedRow = {
    ...makeYieldHistoryRow({ recorded_at: publishedAt, source_key: sourceKey }),
    publication_generation_id: GENERATION_ID,
  };
  return mockD1([
    rankingsCacheRows([publishedYieldCache(publishedAt, [{
      id: "usdt-tether",
      publicationGenerationId: GENERATION_ID,
      provenance: { sourceKey },
      ...rankingEntry,
    }], GENERATION_ID)]),
    queryRows("yield_history", [generatedRow]),
  ]);
}

function pysSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2, methodologyVersion: "8.43", apy30d: 38.13, safetyScore: 82, varianceScore: 0.1,
    benchmarkRate: 36.86, sourceRiskPenalty: 1, scalingFactor: 8, scoreQualification: "rated",
    benchmarkKey: "TRY", evidenceClass: "curated-observation", usdBenchmarkRate: 3.95, hurdleRebase: -32.91,
    ...overrides,
  };
}

const v748Point = {
  date: 1_778_679_602, apy: 4.72, apyBase: 4.72, apyReward: null, exchangeRate: null, sourceTvlUsd: 268_000_000,
  warningSignals: [], sourceKey: "protocol-api:aave-v3:usdc", yieldSource: "Aave V3 USDC",
  yieldSourceUrl: "https://aave.com/", yieldType: "lending-opportunity" as const, dataSource: "protocol-api",
  isBest: true, sourceSwitch: false,
};

const v748HistoryPayload = {
  current: v748Point,
  history: [v748Point],
  methodology: {
    version: "7.48", versionLabel: "v7.48", currentVersion: "7.48", currentVersionLabel: "v7.48",
    changelogPath: "/methodology/yield-changelog/", asOf: 1_778_679_602, isCurrent: true,
  },
} satisfies YieldHistoryResponse;

function historyDb(rows: Record<string, unknown>[] = []) {
  return mockD1([{ match: "yield_history", rows }]);
}

describe("handleYieldHistory", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const row = makeYieldHistoryRow();

  it("keeps a held sBOLD point in history without presenting it as current", async () => {
    const db = mockD1([queryRows("pharos:yield-history:best-window-tiered", [{ ...row, source_key: "price-derived" }])]);
    const body = await getYieldHistory(db, "stablecoin=sbold-k3-capital");
    expect(body.current).toBeNull();
    expect(body.history).toMatchObject([{ sourceKey: "price-derived", apy: row.apy }]);
    expect(Number(body.methodology.currentVersion)).toBeGreaterThan(8.57);
  });

  it("keeps a held linked sBOLD point in BOLD source history without presenting it as current", async () => {
    const sourceKey = "linked-variant:sbold-k3-capital:protocol-api:k3:ethereum:0x23346b04a7f55b8760e5860aa5a77383d63491cd";
    const db = mockD1([queryRows("pharos:yield-history:source-window-tiered", [{ ...row, source_key: sourceKey, apy: 8.3 }])]);
    const body = await getYieldHistory(db, `stablecoin=bold-liquity&sourceKey=${encodeURIComponent(sourceKey)}`);
    expect(body.current).toBeNull();
    expect(body.history).toMatchObject([{ sourceKey, apy: 8.3 }]);
  });

  it.each([
    ["protocol-api:k3:ethereum:0x23346b04a7f55b8760e5860aa5a77383d63491cd", true],
    ["dac71f4f-7b97-463a-b19f-9796c56c21f1", true],
    ["price-derived", false],
  ])("retains legacy BOLD source history for %s and applies the exact hold", async (sourceKey, held) => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 10, 20) / 1000;
    vi.setSystemTime(now * 1000);
    const { db, sqlite } = fixtures.open();
    const date = now - 31 * 86400;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('yield-rankings', ?, ?)").run(publishedYieldCache(now).value, now);
    sqlite.prepare(`INSERT INTO yield_history_daily
      (stablecoin_id, source_key, recorded_at, snapshot_date, is_best, apy, data_source)
      VALUES ('bold-liquity', ?, ?, ?, 0, 8.3, 'defillama')`).run(sourceKey, date, date);
    const body = await getYieldHistory(db, `stablecoin=bold-liquity&days=365&sourceKey=${encodeURIComponent(sourceKey)}`);
    expect(body.history).toMatchObject([{ date, sourceKey, apy: 8.3 }]);
    expect(body.current).toEqual(held ? null : body.history[0]);
  });

  it.each(["best", "source"])("executes %s selection across raw/daily overlap and publication boundaries", async (mode) => {
    vi.useFakeTimers();
    const publishedAt = Date.UTC(2026, 5, 1) / 1000;
    vi.setSystemTime(publishedAt * 1000);
    const day = 86400;
    const { db, sqlite } = fixtures.open();
    const cache = publishedYieldCache(publishedAt);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(cache.key, cache.value, cache.updated_at);
    const insertRaw = sqlite.prepare(`INSERT INTO yield_history
      (stablecoin_id, source_key, recorded_at, is_best, apy, data_source, publication_generation_id, publication_state)
      VALUES (?, ?, ?, ?, ?, 'defillama', 'generation', ?)`);
    const insertDaily = sqlite.prepare(`INSERT INTO yield_history_daily
      (stablecoin_id, source_key, recorded_at, snapshot_date, is_best, apy, data_source, publication_generation_id, publication_state)
      VALUES ('usdt-tether', 'selected', ?, ?, 1, ?, 'defillama', 'generation', 'published')`);
    const old = publishedAt - 32 * day;
    insertRaw.run("usdt-tether", "selected", old + 100, 1, 99, "published");
    insertDaily.run(old + 200, old, 1);
    insertRaw.run("usdt-tether", "selected", old + day + 100, 1, 2, "published");
    insertRaw.run("usdt-tether", "selected", publishedAt - 30 * day, 1, 3, "published");
    insertDaily.run(publishedAt - 30 * day, publishedAt - 30 * day, 99);
    insertRaw.run("usdt-tether", "selected", publishedAt, 1, 4, "published");
    insertRaw.run("usdt-tether", "selected", publishedAt - 100, 0, 5, "published");
    insertRaw.run("usdt-tether", "alternate", publishedAt - 200, 0, 90, "published");
    insertRaw.run("usdc-circle", "selected", publishedAt, 1, 91, "published");
    insertRaw.run("usdt-tether", "selected", publishedAt - 300, 1, 92, "staged");
    insertRaw.run("usdt-tether", "selected", publishedAt - 400, 1, 93, "failed");
    insertRaw.run("usdt-tether", "selected", publishedAt + 1, 1, 94, "published");
    const body = await getYieldHistory(db, `stablecoin=usdt-tether&days=60&mode=${mode}${mode === "source" ? "&sourceKey=selected" : ""}`);
    expect(body.history.map((point) => [point.date, point.apy])).toEqual([
      [old + 200, 1], [old + day + 100, 2], [publishedAt - 30 * day, 3],
      ...(mode === "source" ? [[publishedAt - 100, 5]] : []), [publishedAt, 4],
    ]);
  });

  it("isolates selected and alternate risk by coin, source and row generation ahead of the root generation", async () => {
    const publishedAt = SOURCE_RISK_GOLDEN_UPDATED_AT;
    const cache = publishedYieldCache(publishedAt, [{
      id: "usdt-tether", publicationGenerationId: "row-generation",
      provenance: { sourceKey: "selected" }, sourceRisk: { sourceRiskScore: 71 },
      altSources: [{ sourceKey: "alternate", sourceRisk: { sourceRiskScore: 42 } }],
    }, {
      id: "usdc-circle", publicationGenerationId: "row-generation",
      provenance: { sourceKey: "other-coin-only" }, sourceRisk: { sourceRiskScore: 99 },
    }], "root-generation");
    const rows = [
      ["selected", "row-generation"], ["alternate", "row-generation"], ["selected", "root-generation"],
      ["other-coin-only", "row-generation"], ["missing-source", "row-generation"],
    ].map(([source_key, publication_generation_id], index) => ({
      ...makeYieldHistoryRow({ recorded_at: publishedAt - 5 + index, source_key }), publication_generation_id,
    }));
    const body = await getYieldHistory(mockD1([rankingsCacheRows([cache]), { match: "yield_history", rows }]));
    expect(body.history.map((point) => point.sourceRisk)).toEqual([
      { sourceRiskScore: 71 }, { sourceRiskScore: 42 }, undefined, undefined, undefined,
    ]);
  });

  it.each(["mode=invalid", "mode=invalid&sourceKey=selected", "mode=source"])("rejects %s before accessing storage", async (query) => {
    const db = mockD1();
    const response = await handleYieldHistory(db, new URL(`https://x/api/yield-history?stablecoin=usdt-tether&${query}`));
    expect(response.status).toBe(400);
    expect(db.getHistory()).toEqual([]);
  });

  it("returns 200 with history envelope", async () => {
    const body = await getYieldHistory(historyDb([row]));
    expect(body.history).toHaveLength(1);
    expect(body.current).toEqual(body.history[0]);
    for (const k of ["date", "apy", "apyBase", "apyReward", "exchangeRate", "sourceTvlUsd", "sourceKey", "yieldSourceUrl", "dataSource", "isBest", "sourceSwitch"]) {
      expect(body.history[0]).toHaveProperty(k);
    }
    expect(body.methodology).toHaveProperty("version");
  });

  it("surfaces a missing mandatory yield-history snapshot column", async () => {
    const db = mockD1([{ match: "best-window-tiered */", rows: [], throwError: new Error("D1_ERROR: no such column: pys_at_publish") }]);
    await expect(usdtYieldHistory(db)).rejects.toThrow("D1_ERROR: no such column: pys_at_publish");
  });

  it("parses a production-shaped v7.48 old history payload through the schema and handler", async () => {
    expect(YieldHistoryResponseSchema.parse(v748HistoryPayload).publication).toBeUndefined();
    expect(YieldHistoryResponseSchema.parse(v748HistoryPayload).history[0]?.sourceRisk).toBeUndefined();
    const body = await getYieldHistory(historyDb([row]));
    expect(() => YieldHistoryResponseSchema.parse(body)).not.toThrow();
    expect(body.publication).toBeUndefined();
  });

  it("accepts nullable optional publication and source-risk scaffolding on history payloads", () => {
    const parsed = YieldHistoryResponseSchema.parse({
      ...v748HistoryPayload,
      publication: { generationId: null, updatedAt: null, cutoffAt: null, schemaVersion: null, status: null },
      current: {
        ...v748HistoryPayload.current, publicationGenerationId: null,
        sourceRisk: {
          sourceRiskScore: null, sourceRiskPenalty: null, sourceDepthRatio: null, rewardShare: null,
          sourceAgeSeconds: null, observationCount30d: null, sourceSwitchCount30d: null,
          deploymentPlace: null, venueProtocol: null, venueChain: null, venueRiskTier: null,
        },
      },
      history: v748HistoryPayload.history.map((point) => ({
        ...point, publicationGenerationId: null,
        sourceRisk: {
          sourceRiskScore: null, sourceRiskPenalty: null, observationCount30d: null, sourceSwitchCount30d: null,
          venueRiskTier: "unknown", investabilityFlags: [],
        },
      })),
    });
    expect(parsed.publication?.status).toBeNull();
    expect(parsed.current?.publicationGenerationId).toBeNull();
    expect(parsed.history[0]?.sourceRisk?.venueRiskTier).toBe("unknown");
  });

  it("returns 200 with empty history when no data", async () => {
    const body = await getYieldHistory(historyDb());
    expect(body.current).toBeNull();
    expect(body.history).toEqual([]);
  });

  it("rejects out-of-range day windows instead of clamping them", async () => {
    const res = await handleYieldHistory(mockD1([]), new URL("https://x/api/yield-history?stablecoin=usdt-tether&days=9999"));
    expect(await readJsonResponse(res, 400)).toEqual({
      error: `Invalid days: must be between 1 and ${YIELD_HISTORY_MAX_DAYS}`,
    });
  });

  it("maps snake_case to camelCase", async () => {
    const body = await getYieldHistory(historyDb([row]));
    for (const k of ["recorded_at", "apy_base", "apy_reward", "exchange_rate", "source_tvl_usd"]) {
      expect(body.history[0]).not.toHaveProperty(k);
    }
  });

  it.each(["best", "source"])("filters on-chain bootstrap seed rows from %s-mode history", async (mode) => {
    const base = { apy_base: null, data_source: "onchain", source_key: "onchain:usdt-tether", yield_type: "nav-appreciation" };
    const db = historyDb([
      makeYieldHistoryRow({ ...base, apy: 0, exchange_rate: 1.001, recorded_at: 1_771_000_000, yield_source: "On-chain seed" }),
      makeYieldHistoryRow({ ...base, apy: 4.2, exchange_rate: 1.005, recorded_at: 1_771_086_400, yield_source: "On-chain live" }),
    ]);
    const body = await getYieldHistory(db, `stablecoin=usdt-tether${mode === "source" ? "&sourceKey=onchain%3Ausdt-tether" : ""}`);
    expect(body.history).toHaveLength(1);
    expect(body.history[0]?.apy).toBe(4.2);
    expect(body.current?.apy).toBe(4.2);
  });

  it("marks the transition from legacy-best to a source-aware row as a source switch", async () => {
    const db = historyDb([
      makeYieldHistoryRow({ source_key: "legacy-best", recorded_at: 1_771_000_000, data_source: "price-derived", yield_source: null, yield_type: null }),
      makeYieldHistoryRow({ source_key: "rate-derived", recorded_at: 1_771_086_400, data_source: "rate-derived", yield_source: "T-bill proxy", yield_type: "nav-appreciation" }),
    ]);
    const body = await getYieldHistory(db);
    expect(body.history[0]).toMatchObject({ sourceKey: "legacy-best", sourceSwitch: false });
    expect(body.history[1]).toMatchObject({ sourceKey: "rate-derived", sourceSwitch: true });
  });

  it("marks both is_best boundaries in source mode as switches", async () => {
    // Source mode returns one key per series, so the canonical best-source switch is observable only as is_best changes.
    const sourceKey = "aave-v3:usdt";
    const db = historyDb([0, 1, 1, 0, 0].map((is_best, i) => makeYieldHistoryRow({ source_key: sourceKey, recorded_at: 1_771_000_000 + i * 86_400, is_best })));
    const body = await getYieldHistory(db, `stablecoin=usdt-tether&sourceKey=${encodeURIComponent(sourceKey)}`);
    expect(body.history.map((point) => point.isBest)).toEqual([false, true, true, false, false]);
    expect(body.history.map((point) => point.sourceSwitch)).toEqual([false, true, false, true, false]);
  });

  it("normalizes legacy LUSD deterministic keys in best-mode history without a synthetic switch", async () => {
    const base = { data_source: "onchain", yield_source: "B.Protocol Stability Pool (LQTY only)", yield_type: "lending-vault" };
    const db = historyDb([
      makeYieldHistoryRow({ ...base, source_key: "bprotocol-lqty-only", recorded_at: 1_773_960_283 }),
      makeYieldHistoryRow({ ...base, source_key: "onchain:lusd-liquity", recorded_at: 1_773_962_101 }),
    ]);
    const body = await getYieldHistory(db, "stablecoin=lusd-liquity");
    expect(body.history[0]).toMatchObject({ sourceKey: "onchain:lusd-liquity", sourceSwitch: false });
    expect(body.history[1]).toMatchObject({ sourceKey: "onchain:lusd-liquity", sourceSwitch: false });
  });

  it("filters misattributed parent wrapper history after tracked-child ownership handoff", async () => {
    const ethenaWrapperPool = "66985a81-9c51-46ca-9977-42b4fe7bc6df";
    const db = historyDb([
      makeYieldHistoryRow({ source_key: ethenaWrapperPool, data_source: "defillama", yield_source: "Ethena staking (sUSDe)", yield_type: "nav-appreciation" }),
    ]);
    const body = await getYieldHistory(db, "stablecoin=usde-ethena");
    expect(body.current).toBeNull();
    expect(body.history).toEqual([]);
  });

  it("suppresses all tracked parent handoff source keys in source mode", async () => {
    expect(YIELD_HISTORY_OWNERSHIP_HANDOFFS["avusd-avant"]).toEqual(expect.arrayContaining([
      "onchain:avusd-avant", "2fe112ff-95a5-4ba0-8ee3-a741e6a8f7c9", "c74227a1-e738-4021-bbe1-13363815aecb",
    ]));
    expect(YIELD_HISTORY_OWNERSHIP_HANDOFFS["reusd-re-protocol"]).toEqual(["protocol-api:re-protocol-reusde"]);
    for (const [stablecoinId, sourceKeys] of Object.entries(YIELD_HISTORY_OWNERSHIP_HANDOFFS)) {
      for (const sourceKey of sourceKeys) {
        const db = historyDb([makeYieldHistoryRow({ source_key: sourceKey, yield_source: `${stablecoinId}:${sourceKey}` })]);
        const res = await handleYieldHistory(db, new URL(`https://x/api/yield-history?stablecoin=${stablecoinId}&sourceKey=${encodeURIComponent(sourceKey)}`));
        expect(res.status, `${stablecoinId}:${sourceKey}`).toBe(200);
        const body = await res.json() as YieldHistoryResponse;
        expect(body.current, `${stablecoinId}:${sourceKey}`).toBeNull();
        expect(body.history, `${stablecoinId}:${sourceKey}`).toEqual([]);
      }
    }
  });

  it("keeps the child key and link on parent history across the steakUSDG migration", async () => {
    const prefix = "linked-variant:steakusdg-steakhouse:";
    const keys = [prefix + "32f586b4-5358-5aa2-88ee-c842139e7023", prefix + "onchain:steakusdg-steakhouse"];
    const db = historyDb(keys.map((source_key, i) => makeYieldHistoryRow({
      stablecoin_id: "usdg-paxos", source_key, data_source: i ? "onchain" : "defillama",
      yield_source: "steakUSDG", recorded_at: 1_798_500_000 + i * 7200,
    })));
    const body = await getYieldHistory(db, "stablecoin=usdg-paxos");
    expect(body.history.map((point) => point.sourceKey)).toEqual(keys);
    for (const point of body.history) {
      expect(point.sourceSwitch).toBe(false);
      expect(point.yieldSourceUrl).toContain("app.morpho.org/robinhood-chain/vault/");
    }
  });

  it("keeps historical defillama rows readable and avoids false source switches across retired UUID-to-onchain transitions", async () => {
    const ustbLegacyPool = "1910847a-f8b5-40ce-a1ab-1dafdded5fbb";
    const db = historyDb([
      makeYieldHistoryRow({
        stablecoin_id: "ustb-superstate",
        source_key: ustbLegacyPool,
        data_source: "defillama",
        yield_source: "Superstate USTB",
        yield_type: "nav-appreciation",
        recorded_at: 1_798_500_000,
      }),
      makeYieldHistoryRow({
        stablecoin_id: "ustb-superstate",
        source_key: "onchain:ustb-superstate",
        data_source: "onchain",
        yield_source: "Superstate USTB",
        yield_type: "nav-appreciation",
        recorded_at: 1_798_507_200,
      }),
    ]);
    const body = await getYieldHistory(db, "stablecoin=ustb-superstate");
    expect(body.history).toHaveLength(2);
    expect(body.history[0]).toMatchObject({
      sourceKey: ustbLegacyPool,
      dataSource: "defillama",
      sourceSwitch: false,
    });
    expect(body.history[1]).toMatchObject({
      sourceKey: "onchain:ustb-superstate",
      dataSource: "onchain",
      sourceSwitch: false,
    });
  });

  it("never anchors an ownership handoff to the same stablecoin's active source key", () => {
    for (const [stablecoinId, sourceKeys] of Object.entries(YIELD_HISTORY_OWNERSHIP_HANDOFFS)) {
      const activeKeys = new Set([
        ON_CHAIN_RATE_CONFIGS.some((config) => config.stablecoinId === stablecoinId) ? `onchain:${stablecoinId}` : undefined,
        DIRECT_PROTOCOL_API_STRATEGIES[stablecoinId]?.sourceKey,
      ].filter((sourceKey): sourceKey is string => typeof sourceKey === "string"));
      for (const sourceKey of sourceKeys) expect(activeKeys.has(sourceKey), `${stablecoinId}:${sourceKey}`).toBe(false);
    }
  });

  it.each([
    [1700, "fresh"], [21599, "fresh"], [21600, "fresh"], [21601, "degraded"], [43200, "degraded"], [43201, "stale"],
  ] as const)("aligns history body and HTTP freshness at age %s", async (age, status) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-28T12:00:00Z"));
    const updatedAt = unixNowSec() - age;
    const db = mockD1([
      queryFirst("as started_at FROM cron_runs", { started_at: updatedAt }),
      queryRows("yield_history", [makeYieldHistoryRow({ recorded_at: updatedAt })]),
    ]);
    const response = await usdtYieldHistory(db);
    const body = await readJsonResponse<YieldHistoryResponse>(response, 200);
    expect(body._meta).toMatchObject({
      updatedAt, ageSeconds: age, status, freshBudgetSec: 21_600, degradedBudgetSec: 43_200,
      reason: status === "fresh" ? null : "yield-publication-age",
    });
    expectHeaders(response, {
      "X-Data-Age": String(age),
      "X-Data-Freshness": status,
      "X-Data-Freshness-Reason": body._meta?.reason,
    });
    if (status === "fresh") expect(response.headers.get("Warning")).toBeNull();
    else expect(response.headers.get("Warning")).toMatch(/^110 /);
    // The verdict is inclusive, but at its boundary no cache runway remains.
    if (age >= 21600) expectNoStore(response);
    else if (age === 21599) expect(response.headers.get("Cache-Control")).toContain("s-maxage=1");
  });

  it("uses published generation metadata to cap history and expose row generation IDs", async () => {
    const publishedAt = SOURCE_RISK_GOLDEN_UPDATED_AT;
    const db = mockD1([
      rankingsCacheRows([publishedYieldCache(publishedAt, [], GENERATION_ID)]),
      queryRows("yield_history", [{ ...makeYieldHistoryRow({ recorded_at: publishedAt }), publication_generation_id: GENERATION_ID }]),
    ]);
    const body = await getYieldHistory(db);
    expect(body.publication).toMatchObject({ generationId: GENERATION_ID, status: "published" });
    expect(body.history[0]?.publicationGenerationId).toBe(GENERATION_ID);
    const historyQuery = findD1HistoryEntry(db, "FROM yield_history h");
    expect(historyQuery?.sql).toContain("publication_state = 'published'");
    expect(historyQuery?.binds).toContain(publishedAt);
  });

  it("attaches nested sourceRisk to generation-matched history points from the rankings cache", async () => {
    const sourceRiskOverrides = {
      sourceRiskScore: 72, sourceDepthRatio: 0.18, rewardShare: 1.5, sourceAgeSeconds: 420,
      observationCount30d: 18, sourceSwitchCount30d: 1, deploymentPlace: "lending-market",
      venueProtocol: "aave-v3", venueChain: "ethereum", venueRiskTier: "low",
      venueRiskScores: { audits: 2, centralization: 2.5, fundsManagement: 2, liquidity: 1.5, operational: 1 },
      venueRiskWeighted: 2.05, venueRiskConfidence: "partial",
      dependencyConcentration: {
        ecosystem: "Sky", severity: "medium", note: "Funded debt is concentrated behind one governance ecosystem.", reviewedAt: "2026-05-15",
      },
      trancheSide: "senior", trancheSafetyScore: 76, trancheSafetyPenalty: 4, underlyingSafetyScore: 80,
      marketCoverageRatio: 1.12, marketMinCoverageRatio: 1, marketUtilizationRatio: 0.82, marketUtilizationLimitRatio: 0.9,
      marketDrawdownRatio: 0.01, marketTotalDrawdowns: 1, marketStatus: "protected", marketTvlUsd: 25_000_000,
      trancheTvlUsd: 8_000_000, trancheShareTokenAddress: "0xshare", trancheDepositTokenAddress: "0xdeposit",
      withdrawalDelaySeconds: 86_400, kycRequired: false, accessRestricted: true,
    } as const;
    const rewardHeavyRisk = buildSourceRiskGoldenFixture("reward-heavy", sourceRiskOverrides);
    const body = await getYieldHistory(generationMatchedDb({ sourceRisk: rewardHeavyRisk }));
    expect(body.current?.sourceRisk).toMatchObject({
      ...sourceRiskOverrides,
      sourceRiskPenalty: rewardHeavyRisk.sourceRiskPenalty,
      investabilityFlags: ["reward-heavy"],
    });
    expect(body.history[0]?.sourceRisk).toEqual(body.current?.sourceRisk);
    expect((body.history[0] as unknown as Record<string, unknown> | undefined)?.sourceRiskPenalty).toBeUndefined();
    expect(() => YieldHistoryResponseSchema.parse(body)).not.toThrow();
  });

  it("drops malformed nested source-risk fields without dropping valid siblings", async () => {
    const body = await getYieldHistory(generationMatchedDb({
      sourceRisk: {
        sourceRiskPenalty: 1.2,
        venueRiskScores: { audits: 2, centralization: "bad" },
        venueRiskWeighted: 2.4,
        dependencyConcentration: {
          ecosystem: "Sky", severity: "unsupported",
          note: "Malformed legacy shorthand should not poison the whole object.", reviewedAt: "2026-05-15",
        },
      },
    }));
    expect(body.current?.sourceRisk).toEqual({ sourceRiskPenalty: 1.2, venueRiskWeighted: 2.4 });
    expect(() => YieldHistoryResponseSchema.parse(body)).not.toThrow();
  });

  it("ignores flattened source-risk shorthand when enriching history from rankings cache", async () => {
    const rewardHeavyRow = getSourceRiskGoldenRow("reward-heavy");
    const body = await getYieldHistory(generationMatchedDb({ sourceRiskPenalty: rewardHeavyRow.expectedDerivedPenalty }));
    expect(body.current?.sourceRisk).toBeUndefined();
    expect((body.history[0] as unknown as Record<string, unknown> | undefined)?.sourceRiskPenalty).toBeUndefined();
  });

  it.each([{ status: "staged" }, { schemaVersion: 2 }, { generationId: "" }, { updatedAt: null }, {}])(
    "withholds unadmitted publication evidence %j", async (override) => {
      const now = unixNowSec();
      const cache = publishedYieldCache(Object.keys(override).length ? now : now - 172800);
      const payload = JSON.parse(cache.value);
      Object.assign(payload.publication, override);
      const res = await usdtYieldHistory(mockD1([
        rankingsCacheRows([{ ...cache, updated_at: now, value: JSON.stringify(payload) }]),
        queryRows("yield_history", [row]),
      ]));
      const body = await readJsonResponse<YieldHistoryResponse>(res, 200);
      expect(body.publication).toBeUndefined();
      expect(body._meta).toMatchObject({ status: "stale", reason: "publication-cutoff-unavailable" });
      expectHeaders(res, {
        "X-Data-Freshness": "stale",
        "Cache-Control": "no-store",
      });
    },
  );

  it("keeps legacy history behavior when the rankings cache has no generation metadata", async () => {
    const publishedAt = 1_774_526_400;
    const db = mockD1([
      rankingsCacheRows([{ key: "yield-rankings", value: JSON.stringify({ updatedAt: publishedAt, rankings: [] }), updated_at: publishedAt }]),
      queryRows("yield_history", [makeYieldHistoryRow({ recorded_at: publishedAt })]),
    ]);
    const body = await getYieldHistory(db);
    expect(body.publication).toBeUndefined();
    expect(body.history).toHaveLength(1);
    const historyQuery = findD1HistoryEntry(db, "FROM yield_history h");
    expect(historyQuery?.sql).toContain("publication_generation_id IS NULL OR publication_state = 'published'");
    expect(historyQuery?.binds).toContain(publishedAt);
  });

  it("exposes pysAtPublish / safetyAtPublish / varianceAtPublish snapshot fields on history points", async () => {
    const pysInputsAtPublish = {
      schemaVersion: 1, methodologyVersion: "8.31", apy30d: 7.2, safetyScore: 81, varianceScore: 0.18,
      benchmarkRate: 4.2, sourceRiskPenalty: 1.15, scalingFactor: 16, scoreQualification: "rated",
      benchmarkKey: "USD", evidenceClass: "direct-onchain",
    };
    const db = historyDb([makeYieldHistoryRow({
      pys_at_publish: 91, safety_at_publish: 81, variance_at_publish: 0.18, pys_inputs_at_publish: JSON.stringify(pysInputsAtPublish),
    })]);
    const body = await getYieldHistory(db);
    expect(body.history[0]).toMatchObject({ pysAtPublish: 91, safetyAtPublish: 81, varianceAtPublish: 0.18, pysReproducibility: "exact" });
    expect(body.history[0]?.pysInputsAtPublish).toEqual(pysInputsAtPublish);
  });

  it.each([
    [
      "pre-v8.43 non-USD snapshot as legacy-partial",
      44,
      { schemaVersion: 1, methodologyVersion: "8.42", usdBenchmarkRate: undefined, hurdleRebase: undefined },
      "legacy-partial",
    ],
    ["unreproducible current snapshot as invalid", 12, {}, "invalid"],
    ["snapshot without a published score as not-scored", null, { scoreQualification: "NR" }, "not-scored"],
  ] as const)("labels %s", async (_label, pysAtPublish, snapshotOverrides, expected) => {
    const snapshot = pysSnapshot(snapshotOverrides);
    const db = historyDb([makeYieldHistoryRow({
      pys_at_publish: pysAtPublish, safety_at_publish: 82, pys_inputs_at_publish: JSON.stringify(snapshot),
    })]);
    expect((await getYieldHistory(db)).history[0]?.pysReproducibility).toBe(expected);
  });

  it("returns nullable snapshot fields when not yet populated", async () => {
    const db = historyDb([makeYieldHistoryRow({ pys_at_publish: null, safety_at_publish: null, variance_at_publish: null })]);
    expect((await getYieldHistory(db)).history[0]).toMatchObject({
      pysAtPublish: null, safetyAtPublish: null, varianceAtPublish: null, pysInputsAtPublish: null, pysReproducibility: "legacy-partial",
    });
  });

  it("serves history without the published cutoff cap when no cutoff resolves", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-28T12:00:00Z"));
    const nowSec = unixNowSec();
    const db = mockD1([
      { match: "FROM cache WHERE key = ?", matchBinds: ["yield-rankings"], rows: [], first: null },
      queryFirst("as started_at FROM cron_runs", null),
      queryRows("yield_history", [makeYieldHistoryRow({ recorded_at: nowSec - 120 })]),
    ]);
    const res = await usdtYieldHistory(db);
    const body = await readJsonResponse<YieldHistoryResponse>(res, 200);
    expect(body.warning).toContain("cutoff unavailable");
    expect(body.history).toHaveLength(1);
    expectNoStore(res);
    expect(body._meta).toMatchObject({
      status: "stale", reason: "publication-cutoff-unavailable", assessedAt: nowSec,
      freshBudgetSec: 21600, degradedBudgetSec: 43200, updatedAt: null, ageSeconds: null,
    });
    expectHeaders(res, {
      "X-Data-Age": "unavailable",
      "X-Data-Updated-At": "unknown",
      "X-Data-Freshness": "stale",
      "X-Data-Freshness-Reason": "publication-cutoff-unavailable",
    });
    expect(res.headers.get("Warning") ?? "").not.toMatch(/\d+s old/);
    expect(() => YieldHistoryResponseSchema.parse(body)).not.toThrow();
    expect(findD1HistoryEntry(db, "FROM yield_history h")?.binds).toContain(Number.MAX_SAFE_INTEGER);
  });

  it("leaves the methodology as-of unestablished with no history and no cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-28T12:00:00Z"));
    const db = mockD1([
      { match: "FROM cache WHERE key = ?", matchBinds: ["yield-rankings"], rows: [], first: null },
      queryFirst("as started_at FROM cron_runs", null),
      queryRows("yield_history"),
    ]);
    const body = YieldHistoryResponseSchema.parse(await getYieldHistory(db));
    expect(body.history).toEqual([]);
    expect(body.methodology.asOf).toBeNull();
  });

  it.each(["confirmed", "missing", "failed"])("bounds history after a malformed cache read when cron output is %s", async (lookup) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-28T12:00:00Z"));
    const nowSec = unixNowSec();
    const cron = lookup === "confirmed" ? { started_at: nowSec - 1800 } : null;
    const cutoff = cron?.started_at ?? nowSec - 60;
    const db = mockD1([
      { match: "FROM cache WHERE key = ?", matchBinds: ["yield-rankings"], rows: [], first: { value: "{bad-json", updated_at: nowSec - 60 } },
      { match: "as started_at FROM cron_runs", rows: [], first: cron, ...(lookup === "failed" ? { throwError: new Error("cron lookup failed") } : {}) },
      queryRows("yield_history", [row]),
    ]);
    const res = await usdtYieldHistory(db);
    const body = await readJsonResponse<YieldHistoryResponse>(res, 200);
    expect(logMalformedJsonPathMock).toHaveBeenCalledOnce();
    expect(db.getHistory().find(entry => entry.sql.includes("FROM yield_history h"))?.binds).toContain(cutoff);
    if (lookup === "failed") expect(body.warning).toContain("freshness lookup failed");
    expectHeaders(res, {
      "X-Data-Freshness": body._meta?.status,
      "X-Data-Freshness-Reason": body._meta?.reason,
    });
    if (cron) {
      expect(body._meta).toMatchObject({ updatedAt: cutoff, status: "fresh", reason: null });
      expect(res.headers.get("Warning")).toBeNull();
      expect(res.headers.get("Cache-Control")).not.toBe("no-store");
    } else {
      expect(body._meta).toMatchObject({ updatedAt: cutoff, status: "stale", reason: "publication-cutoff-unavailable" });
      expectHeaders(res, {
        "Warning": '110 - "Yield publication stale (publication-cutoff-unavailable)"',
        "Cache-Control": "no-store",
      });
    }
  });

  it.each(["{broken", "{}", "null", ""])("marks present invalid PYS evidence invalid: %s", async (snapshot) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const body = await getYieldHistory(historyDb([makeYieldHistoryRow({ pys_inputs_at_publish: snapshot, pys_at_publish: 12 })]));
    expect(body.history[0]?.pysReproducibility).toBe("invalid");
    expect(body.history[0]?.pysInputsAtPublish).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("stablecoin=usdt-tether"));
    warnSpy.mockRestore();
  });

  it.each(["{bad", "{}", "null", "[1]"])("keeps history with unreadable warning evidence: %s", async (warnings) => {
    const body = await getYieldHistory(historyDb([makeYieldHistoryRow({ warning_signals: warnings, apy: 4.25 })]));
    expect(body.history[0]).toMatchObject({ apy: 4.25, warningSignals: [], warningSignalsStatus: "unreadable" });
  });

  it("preserves valid warning arrays in history without an unreadable marker", async () => {
    const body = await getYieldHistory(historyDb([makeYieldHistoryRow({ warning_signals: '["yield-spike","tvl-outflow"]' })]));
    expect(body.history[0]?.warningSignals).toEqual(["yield-spike", "tvl-outflow"]);
    expect(body.history[0]).not.toHaveProperty("warningSignalsStatus");
  });

  it.each([null, "", " \t\n", "[]"])("serves empty warnings without an unreadable marker and names fresh authority: %s", async (warnings) => {
    const nowSec = unixNowSec();
    const db = mockD1([
      queryFirst("as started_at FROM cron_runs", { started_at: nowSec }),
      queryRows("yield_history", [makeYieldHistoryRow({ warning_signals: warnings })]),
    ]);
    const res = await usdtYieldHistory(db);
    const body = await readJsonResponse<YieldHistoryResponse>(res, 200);
    expect(body.history[0]?.warningSignals).toEqual([]);
    expect(body.history[0]).not.toHaveProperty("warningSignalsStatus");
    expect(body._meta).toMatchObject({ status: "fresh", reason: null, updatedAt: nowSec });
    expect(res.headers.get("Cache-Control")).not.toBe("no-store");
  });

  it("reports future-timestamp reason and 199 warning when published cutoff is skewed ahead", async () => {
    const nowSec = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1_000);
    try {
      const futureCutoff = nowSec + 120;
      const db = mockD1([
        rankingsCacheRows([publishedYieldCache(futureCutoff, [{
          id: "usdt-tether",
          publicationGenerationId: GENERATION_ID,
          provenance: { sourceKey: "aave-v3:usdt" },
        }], GENERATION_ID)]),
        queryRows("yield_history", [makeYieldHistoryRow({ recorded_at: nowSec - 60 })]),
      ]);
      const res = await usdtYieldHistory(db);
      const body = await readJsonResponse<YieldHistoryResponse>(res, 200);
      expect(body._meta).toMatchObject({
        status: "degraded",
        reason: "future-timestamp",
        ageSeconds: null,
        updatedAt: futureCutoff,
      });
      expectHeaders(res, {
        "X-Data-Age": "unavailable",
        "X-Data-Freshness": "degraded",
        "X-Data-Freshness-Reason": "future-timestamp",
        "Warning": '199 - "Response timestamp is 120s in the future"',
        "Cache-Control": "no-store",
      });
      expect(() => YieldHistoryResponseSchema.parse(body)).not.toThrow();
    } finally {
      clock.mockRestore();
    }
  });
});

registerStablecoinParameterContract({
  name: "yield history",
  path: "/api/yield-history",
  invoke: handleYieldHistory,
});
