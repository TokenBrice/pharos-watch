import { expectHeaders, queryRows } from "./p4-route-response.test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { ApiMetaEnvelopeSchema } from "@pharos/contracts/api-meta";
import { ChainsResponseSchema } from "@shared/types/chains";
import { StablecoinListResponseSchema } from "@shared/types/supply";
import { ReportCardsV9AcceptedResponseSchema, ReportCardsV9ReaderResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { ReportCardsV9CurrentResponseSchema } from "@shared/types/report-cards-v9-current";
import { handleStablecoins } from "../cache-handlers";
import { handleChains } from "../chains";
import { handleReportCardsV9 } from "../report-cards-v9";
import { validateAndWriteStablecoinsCache } from "../../cron/sync-stablecoins/cache-publication";
import { MIN_VALID_ASSET_COUNT } from "../../lib/stablecoin-intake-policy";
import { makePeggedAsset } from "../../cron/sync-stablecoins/__tests__/_fixtures";
import { makeAsset, makeBlacklistRow, makeDepegRow, makeMintBurnRow } from "../../test-helpers/__shared/fixtures";
import {
  makeWorkerReportCardsV9Response,
  makeWorkerSafetyScoreV9Publication,
  makeWorkerV9Card,
} from "../../test-helpers/report-cards-v9";
import { currentInput, persistAndMaterialize } from "../../lib/__tests__/safety-score-v9-publication-store.test-support";
import * as activeSafetyScoreSource from "../../lib/safety-score-index";
import { TapeEventsResponseSchema } from "@shared/types/tape-event";
import { handleBlacklist } from "../blacklist";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { includeActiveTrackedIds } from "../../lib/exclude-frozen";
import { handleDepegEvents } from "../depeg-events";
import { handleMintBurnEvents } from "../mint-burn-events";
import { handleEvents } from "../events";
import { handleSafetyScoreHistory } from "../safety-score-history";
import { handleSafetyScoreHistoryV2 } from "../safety-score-history-v2";
import { handleYieldRankings } from "../cache-handlers";
import { YieldRankingsResponseSchema } from "@shared/types/yield";
import { YieldRankingsSummaryResponseSchema } from "@shared/types/yield-summary";
import { makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";

/**
 * Producer-side cross-runtime contracts.
 *
 * The consumers that read these payloads from another isolate — the Pages
 * Functions selector snapshot (`functions/lib/selector-canonical-snapshot.ts`)
 * and the Pharosville reader (`shared/lib/pharosville-api-contract.ts`) — fail
 * closed on a schema violation, so a field or enum the producer adds looks like
 * a whole-route outage to them. Each case builds the body through the real
 * Worker producer and parses it with the consumer's exact exported schema.
 */
const SEC = 1_700_000_000;
const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Report the consumer's own issues so a drifted producer field names itself. */
function expectParses(
  schema: { safeParse: (value: unknown) => { success: boolean; error?: { issues: unknown[] } } },
  value: unknown,
  consumer: string,
): void {
  const parsed = schema.safeParse(value);
  expect(parsed.success, `${consumer}: ${parsed.success ? "" : JSON.stringify(parsed.error?.issues)}`).toBe(true);
}

describe("stablecoins publication → GET /api/stablecoins readers", () => {
  it("serves a published cohort whose body and _meta satisfy the shared reader contracts", async () => {
    const { db } = fixtures.open();
    const result = await validateAndWriteStablecoinsCache({
      assets: Array.from({ length: MIN_VALID_ASSET_COUNT }, (_, i) => makePeggedAsset({ id: `peer-${i}`,
        pegMechanism: "fiat-backed", price: 1, priceSource: "coingecko",
        circulating: { peggedUSD: 100 }, circulatingPrevDay: { peggedUSD: 90 },
        chainCirculating: { Ethereum: { chainId: "ethereum", current: 100 } }, chains: ["Ethereum"],
      })),
      db,
      syncStartSec: SEC,
      validationContext: "main",
    }, () => ({ metadata: "blocked" }));
    expect(result).toMatchObject({ written: true, quarantinedAssets: [] });

    const response = await handleStablecoins(db);
    expect(response.status).toBe(200);
    const { _meta, ...payload } = await response.json() as Record<string, unknown>;
    // Pages strips `_meta` and reads the evidence separately with ApiMetaEnvelopeSchema.
    expectParses(StablecoinListResponseSchema, payload, "frontend/Pharosville stablecoins");
    expectParses(ApiMetaEnvelopeSchema, _meta, "Pages _meta evidence");
  });
});

describe("GET /api/chains readers", () => {
  function publishedStablecoins(peggedAssets: unknown[]) {
    return {
      peggedAssets: peggedAssets.map((asset) => ({
        pegMechanism: "test-fixture",
        priceSource: "test-fixture",
        chainCirculating: {},
        chains: [],
        ...(asset as Record<string, unknown>),
      })),
    };
  }

  function asset(id: string, chainCirculating: Record<string, { current: number }>) {
    return makeAsset({
      id,
      name: id,
      symbol: id.toUpperCase(),
      circulating: { peggedUSD: Object.values(chainCirculating).reduce((sum, row) => sum + row.current, 0) },
      chainCirculating: Object.fromEntries(Object.entries(chainCirculating).map(([chain, row]) => [chain, {
        current: row.current,
        circulatingPrevDay: row.current,
        circulatingPrevWeek: row.current,
        circulatingPrevMonth: row.current,
      }])),
      chains: Object.keys(chainCirculating),
    });
  }

  it("serves the chains body the Pharosville and frontend readers parse", async () => {
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue({
      kind: "v9",
      snapshot: makeWorkerReportCardsV9Response({
        cards: [makeWorkerV9Card({ id: "usdt-tether", score: 90, grade: "A" })],
      }),
    });
    const db = mockD1([{
      match: "cache",
      matchBinds: ["stablecoins"],
      rows: [],
      first: {
        key: "stablecoins",
        value: JSON.stringify(publishedStablecoins([
          asset("usdt-tether", { Ethereum: { current: 500 } }),
          asset("usdc-circle", { Base: { current: 200 } }),
        ])),
        updated_at: Math.floor(Date.now() / 1000) - 60,
      },
    }]);

    const response = await handleChains(db);
    expect(response.status).toBe(200);
    const body = await response.json() as { chains: unknown[] };
    expect(body.chains.length).toBeGreaterThan(0);
    expectParses(ChainsResponseSchema, body, "Pharosville/frontend chains");
  });
});

describe("GET /api/report-cards/v9 readers", () => {
  it("serves a materialized publication the Pages and Pharosville readers accept", async () => {
    const { db } = fixtures.open();
    const publication = makeWorkerSafetyScoreV9Publication();
    publication.pillarFreshness = {
      dexMaxAgeSec: 5,
      dexObservedAtSec: publication.cards.map(() => publication.asOfSec - 6),
    };
    publication.sourceGenerations.dex = "captured-dex-generation";
    for (const card of publication.cards) {
      card.pillars.backing.freshness = "unknown";
      card.pillars.exit.freshness = "stale";
      card.pillars.control.freshness = "unknown";
      card.evidence.freshness = "stale";
    }
    await persistAndMaterialize(db, currentInput(publication));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(publication.publishedAtSec * 1000);

    const plain = await handleReportCardsV9(db);
    expect(plain.status).toBe(200);
    const legacyBody: unknown = JSON.parse(await plain.text());
    // Pages selector: ReportCardsV9ReaderResponseSchema. Pharosville: the
    // accepted union. The default route body strips the optional root
    // `pillarFreshness` metadata for older strict clients.
    expectParses(ReportCardsV9ReaderResponseSchema, legacyBody, "Pages report-cards reader");
    expectParses(ReportCardsV9AcceptedResponseSchema, legacyBody, "Pharosville report-cards reader");
    const oldStrictClientSchema = z.strictObject(ReportCardsV9CurrentResponseSchema.shape).omit({ pillarFreshness: true });
    expect(oldStrictClientSchema.safeParse(legacyBody).success).toBe(true);
    expect(legacyBody).not.toHaveProperty("pillarFreshness");

    const operands = await handleReportCardsV9(db, new URL("https://x/api/report-cards/v9?freshness=operands"));
    expect(operands.status).toBe(200);
    const operandsBody = JSON.parse(await operands.text()) as { pillarFreshness: unknown };
    expectParses(ReportCardsV9ReaderResponseSchema, operandsBody, "Pages report-cards reader (operands)");
    expectParses(ReportCardsV9AcceptedResponseSchema, operandsBody, "Pharosville report-cards reader (operands)");
    expect(operandsBody.pillarFreshness).toEqual(publication.pillarFreshness);
    expect(oldStrictClientSchema.safeParse(operandsBody).success).toBe(false);
  });
});

const NOW = 1_800_000_000;
const mintBurnScopeTables = [
  queryRows("FROM mint_burn_admission"),
  queryRows("FROM mint_burn_publication_policy"),
  queryRows("pharos:mint-burn-scan-coverage:read"),
  queryRows("pharos:mint-burn-legacy-evidence"),
];
const tapeRow = {
  id: 1, event_id: "freshness-event", type: "depeg.opened", severity: "warning", ts: NOW * 1000,
  ends_at: null, coin_id: "usdt-tether", issuer_id: "tether", peg_currency: "peggedUSD", chain: null,
  title: "Depeg opened", summary: "Threshold crossed", payload_json: JSON.stringify({ direction: "below", absDeviationBps: 500 }),
  source_table: "depeg_events", source_row_id: "1", transition: "opened", source_url: null,
  methodology_version: "5.0", created_at: NOW,
};
const feeds = [
  { name: "events", handler: handleEvents, table: "tape_events", row: tapeRow, query: "coin=usdt-tether", offset: null },
  { name: "depeg-events", handler: handleDepegEvents, table: "depeg_events", row: makeDepegRow({ started_at: NOW }), query: "stablecoin=usdt-tether&includeTotal=false", offset: 50_000 },
  { name: "blacklist", handler: handleBlacklist, table: "blacklist_events", row: makeBlacklistRow({ timestamp: NOW }), query: "stablecoin=USDT", offset: 25_000 },
  { name: "mint-burn-events", handler: handleMintBurnEvents, table: "mint_burn_events", row: makeMintBurnRow({ timestamp: NOW }), query: "stablecoin=usdt-tether&includeTotal=false", offset: 25_000 },
];
for (const feed of feeds) {
  describe(`${feed.name} producer authority`, () => {
    for (const populated of [false, true]) {
      it.each(["missing", "lookup_failed", "retained-old", "fresh"] as const)(`%s with ${populated ? "matching events" : "an empty filtered page"}`, async (state) => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW * 1000);
        const timestamp = state === "fresh" ? NOW - 30 : state === "retained-old" ? NOW - 8 * 86_400 : null;
        const blRows = includeActiveTrackedIds(CONTRACT_CONFIGS, (c) => c.stablecoinId).map((c) => ({ config_key: c.configKey, last_block: 1, last_succeeded_at: timestamp }));
        const db = mockD1([
          { match: "FROM cron_runs", rows: [], first: { started_at: timestamp }, ...(state === "lookup_failed" ? { throwError: new Error("history unavailable") } : {}) },
          ...(feed.name === "blacklist" ? [{ match: "FROM blacklist_sync_state", rows: state === "missing" ? [] : blRows, ...(state === "lookup_failed" ? { throwError: new Error("history unavailable") } : {}) }] : []),
          ...(feed.name === "depeg-events" ? [queryRows("pharos:depeg-event-projection:active-incidents")] : []),
          { match: `FROM ${feed.table}`, rows: populated ? [feed.row] : [] },
          ...(feed.name === "mint-burn-events" ? mintBurnScopeTables : []),
        ]);
        const response = await feed.handler(db, new URL(`https://x/api/${feed.name}?${feed.query}`));
        expect(response.status).toBe(200);
        const body = await response.json() as { events: unknown[] };
        expect(body.events).toHaveLength(populated ? 1 : 0);
        if (state === "fresh") {
          expect(response.headers.get("X-Data-Age")).toBe("30");
          expect(response.headers.get("Cache-Control")).not.toBe("no-store");
        } else {
          expectHeaders(response, {
            "Cache-Control": "no-store",
            "X-Data-Age": timestamp == null ? "unavailable" : String(8 * 86_400),
          });
          if (timestamp == null) expect(response.headers.get("X-Data-Freshness")).toBe(state === "missing" ? "stale" : "unknown");
        }
        if (feed.name === "events") {
          const meta = TapeEventsResponseSchema.parse(body)._meta;
          expect(meta.status).toBe(state === "fresh" ? "fresh" : state === "lookup_failed" ? "unknown" : "stale");
          expect(meta.updatedAt).toBe(timestamp);
        }
      });
    }
    if (feed.offset != null) {
      it("never counts an unobserved offset as population", async () => {
        const db = mockD1([
          ...(feed.name === "depeg-events" ? [queryRows("pharos:depeg-event-projection:active-incidents")] : []),
          { match: `FROM ${feed.table}`, rows: [] },
          ...(feed.name === "mint-burn-events" ? mintBurnScopeTables : []),
        ]);
        const response = await feed.handler(db, new URL(`https://x/api/${feed.name}?${feed.query}&offset=${feed.offset}`));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ events: [], total: 0, totalExact: false });
      });
    }
  });
}

it.each([handleSafetyScoreHistory, handleSafetyScoreHistoryV2])("does not refresh safety history from an empty result", async (handler) => {
  const { db } = fixtures.open();
  const response = await handler(db, new URL("https://x/api/safety-score-history?stablecoin=usdt-tether"));
  expect(response.status).toBe(200);
  expectHeaders(response, {
    "Cache-Control": "no-store",
    "X-Data-Age": "unavailable",
    "X-Data-Freshness": "stale",
  });
});

it("keeps a stalled producer stale after its successful run ages out of retained history", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  const { sqlite, db } = fixtures.open();
  const insert = sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES (?, ?, 1, 'ok')");
  for (const job of ["project-tape", "sync-stablecoins", "sync-blacklist", "sync-mint-burn"]) {
    insert.run(job, NOW - 8 * 86_400);
  }
  sqlite.prepare("DELETE FROM cron_runs WHERE started_at < ?").run(NOW - 7 * 86_400);
  for (const feed of feeds) {
    const response = await feed.handler(db, new URL(`https://x/api/${feed.name}?${feed.query}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ events: [] });
    expectHeaders(response, {
      "Cache-Control": "no-store",
      "X-Data-Freshness": "stale",
      "X-Data-Freshness-Reason": "producer-history-missing",
    });
  }
});

describe("GET /api/yield-rankings without dlPools readers", () => {
  it("serves full and summary projections without dlPools or hasDlPoolRows and satisfies shared consumer schemas", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const publishedAt = NOW - 60;
    const v9Snapshot = makeWorkerReportCardsV9Response({
      asOfSec: publishedAt,
      updatedAt: publishedAt,
      cards: [makeWorkerV9Card({ id: "susde-ethena", score: 82, grade: "A-" })],
    });
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue({
      kind: "v9",
      snapshot: v9Snapshot,
    });
    const usdBenchmark = {
      key: "USD" as const,
      label: "USD 3M T-Bill",
      currency: "USD",
      rate: 4.13,
      recordDate: "2026-12-28",
      fetchedAt: publishedAt,
      ageSeconds: 0,
      source: "fred-dgs3mo",
      isFallback: false,
      fallbackMode: null,
      isProxy: false,
    };
    const cachedPayload = {
      rankings: [
        makeYieldRanking({
          id: "susde-ethena",
          symbol: "sUSDe",
          name: "Ethena sUSDe",
          dataSource: "onchain",
          yieldSource: "Ethena sUSDe",
          yieldType: "nav-appreciation",
          currentApy: 5.5,
          apy7d: 5.4,
          apy30d: 5.3,
          apyBase: 5.3,
          apyReward: null,
          sourceTvlUsd: 500_000_000,
          safetyScore: 82,
          safetyGrade: "A-",
          pharosYieldScore: 52,
          yieldStability: 0.92,
          apyVariance30d: 0.08,
          benchmarkKey: "USD",
          benchmarkLabel: usdBenchmark.label,
          benchmarkCurrency: "USD",
          benchmarkRate: usdBenchmark.rate,
          benchmarkRecordDate: usdBenchmark.recordDate,
          benchmarkIsFallback: false,
          benchmarkFallbackMode: null,
          benchmarkSelectionMode: "native",
          provenance: makeYieldProvenance({
            sourceKey: "onchain:susde-ethena",
            sourceObservedAt: publishedAt,
            sourceAgeSeconds: 0,
            confidenceTier: "deterministic",
            calculationMode: "exchange-rate-math",
            evidenceClass: "direct-onchain",
            scoreQualification: "rated",
            safetyProvenance: "cached-publish",
            safetyScoreIdentity: v9Snapshot.safetyScoreIdentity,
            benchmarkKey: "USD",
            benchmarkRate: usdBenchmark.rate,
            benchmarkRecordDate: usdBenchmark.recordDate,
          }),
          publicationGenerationId: `yield-${publishedAt}`,
          publishedRank: 1,
        }),
      ],
      riskFreeRate: usdBenchmark.rate,
      benchmarks: { USD: usdBenchmark },
      scalingFactor: 8,
      medianApy: 5.3,
      updatedAt: publishedAt,
      publication: {
        generationId: `yield-${publishedAt}`,
        updatedAt: publishedAt,
        cutoffAt: publishedAt,
        schemaVersion: 1,
        status: "published",
      },
      provenance: {
        selectionMethod: "confidence-weighted",
        benchmark: usdBenchmark,
        benchmarks: { USD: usdBenchmark },
        safetySnapshot: {
          kind: "ok",
          coverageRatio: 1,
          coveredCount: 1,
          trackedCount: 1,
          reason: null,
          source: "safety-score-v9-publication",
          safetyScoreIdentity: v9Snapshot.safetyScoreIdentity,
          publicationGenerationId: v9Snapshot.safetyScoreIdentity.publicationGenerationId,
          methodologyVersion: v9Snapshot.safetyScoreIdentity.methodologyVersion,
          publishedAt,
        },
      },
    };
    const serialized = JSON.stringify(cachedPayload);
    const db = mockD1([{
      match: "cache",
      rows: [{ key: "yield-rankings", value: serialized, updated_at: publishedAt }],
      first: { key: "yield-rankings", value: serialized, updated_at: publishedAt },
    }]);

    const fullRes = await handleYieldRankings(db, new URL("https://x/api/yield-rankings"));
    expect(fullRes.status).toBe(200);
    const fullBody = await fullRes.json() as Record<string, unknown>;
    expectParses(YieldRankingsResponseSchema, fullBody, "YieldRankingsResponse without dlPools");
    expect((fullBody.provenance as Record<string, unknown>)).not.toHaveProperty("dlPools");
    expect((fullBody.provenance as Record<string, unknown>)).not.toHaveProperty("hasDlPoolRows");

    const summaryRes = await handleYieldRankings(db, new URL("https://x/api/yield-rankings?projection=summary&sourceClock=1"));
    expect(summaryRes.status).toBe(200);
    const summaryBody = await summaryRes.json() as Record<string, unknown>;
    expectParses(YieldRankingsSummaryResponseSchema, summaryBody, "YieldRankingsSummaryResponse without dlPools");
    expect((summaryBody.provenance as Record<string, unknown>)).not.toHaveProperty("dlPools");
    expect((summaryBody.provenance as Record<string, unknown>)).not.toHaveProperty("hasDlPoolRows");
  });
});
