import { z } from "zod";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { YieldRankingsSummaryResponseSchema } from "@shared/types/yield-summary";
import { YieldRankingsResponseSchema, type YieldRankingsResponse } from "@shared/types/yield";
import { makeAltYieldSource, makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { buildSelectorRows } from "@shared/lib/selector/data-adapter";

import { handleYieldRankings } from "../cache-handlers";

// Pages ac0fb10558. Pin every strict key set independently of the evolving summary schemas.
function strict(schema: z.ZodObject, keys: string) {
  return schema.pick(Object.fromEntries(keys.split(" ").map(key => [key, true])) as Record<string, never>).strict();
}
const row = YieldRankingsResponseSchema.shape.rankings.element;
const detail = row.shape;
const rank = detail.rankChangeAttribution.unwrap().unwrap().shape;
const legacy = strict(YieldRankingsResponseSchema,
  "riskFreeRate benchmarks scalingFactor medianApy updatedAt _meta provenance warnings publication methodology",
).extend({
  projection: z.literal("summary"),
  rankings: strict(row,
    "id symbol name listingClass currentApy apy30d yieldSource yieldSourceUrl yieldType dataSource sourceTvlUsd pharosYieldScore pysNullReason safetyScore safetyGrade benchmarkKey benchmarkLabel benchmarkRate benchmarkIsFallback benchmarkSelectionMode yieldStability apyMin30d apyMax30d warningSignals sourceRole",
  ).partial({ dataSource: true }).extend({
    alternateSourceCount: z.number().int().nonnegative(),
    altSources: strict(detail.altSources.unwrap().unwrap().element,
      "sourceKey dataSource confidenceTier currentApy sourceTvlUsd yieldType yieldSource apy30d",
    ).partial({ yieldType: true, yieldSource: true, apy30d: true }).array().max(8).optional(),
    decisionReasonCode: detail.decisionLedger.unwrap().unwrap().shape.selectedReasonCode.optional(),
    rankDelta: rank.rankDelta.optional(),
    rankChangeDriver: rank.primaryDriver.optional(),
    rankPysDelta: rank.pysDelta.optional(),
    provenance: strict(detail.provenance.unwrap().unwrap(),
      "sourceKey confidenceTier calculationMode evidenceClass evidenceCompleteness scoreQualification sourceFreshness sourceMaxAgeSeconds sourceSwitch usedDefaultSafety safetyProvenance safetyReason anomalies",
    ).partial({ anomalies: true }).nullish(),
    sourceRisk: strict(detail.sourceRisk.unwrap().unwrap(),
      "sourceRiskScore sourceRiskPenalty sourceDepthRatio rewardShare sourceAgeSeconds observationCount30d sourceSwitchCount30d venueRiskTier venueRiskWeighted venueRiskConfidence dependencyConcentration",
    ).nullish(),
  }).array(),
});

const UPDATED_AT = 1_783_632_600;

function makePayload(): YieldRankingsResponse {
  return {
    rankings: [
      makeYieldRanking({
        altSources: [makeAltYieldSource()],
        provenance: makeYieldProvenance({
          sourceObservedAt: UPDATED_AT - 900,
          sourceAgeSeconds: 900,
          calculationMode: "market-api",
          evidenceClass: "direct-first-party",
          evidenceCompleteness: 0.92,
          scoreQualification: "rated",
        }),
        sourceRole: "external-opportunity",
        sourceRisk: {
          sourceRiskScore: 22,
          sourceRiskPenalty: 1.11,
          sourceDepthRatio: 0.008,
          rewardShare: 0.2,
          sourceAgeSeconds: 900,
          observationCount30d: 720,
          sourceSwitchCount30d: 1,
          venueProtocol: "Detail-only protocol",
          venueChain: "Ethereum",
          venueRiskTier: "medium",
          venueRiskWeighted: 2.3,
          venueRiskConfidence: "verified",
          dependencyConcentration: {
            ecosystem: "Circle USYC",
            severity: "low",
            note: "detail-only dependency evidence",
            reviewedAt: "2026-07-01",
          },
          investabilityFlags: ["detail-only-flag"],
        },
        decisionLedger: {
          selectedReasonCode: "curated-over-discovered",
          sourceSwitch: false,
          rejectedCount: 1,
          alternatives: [
            {
              sourceKey: "alt-source",
              yieldSource: "Aave V3 USDC",
              apy30dDelta: -0.2,
              rejectionReasonCode: "lower-confidence",
            },
          ],
        },
      }),
    ],
    riskFreeRate: 4.25,
    benchmarks: {
      USD: {
        key: "USD",
        label: "USD 3M T-Bill",
        currency: "USD",
        rate: 4.25,
        recordDate: "2026-07-09",
        fetchedAt: UPDATED_AT,
        ageSeconds: 300,
        source: "fred-dgs3mo",
        isFallback: false,
        fallbackMode: null,
        isProxy: false,
      },
    },
    scalingFactor: 8,
    medianApy: 5,
    updatedAt: UPDATED_AT,
    publication: {
      generationId: `yield-${UPDATED_AT}`,
      updatedAt: UPDATED_AT,
      cutoffAt: UPDATED_AT,
      schemaVersion: 1,
      status: "published",
    },
  };
}

function makeCacheDb(payload: YieldRankingsResponse): D1Database {
  const cached = { key: "yield-rankings", value: JSON.stringify(payload), updated_at: UPDATED_AT };
  return mockD1([{ match: "cache", rows: [cached], first: cached }]);
}

const legacyUrl = new URL("https://x/api/yield-rankings?projection=summary");
const readSummary = async (db: D1Database) =>
  YieldRankingsSummaryResponseSchema.parse(await (await handleYieldRankings(db, legacyUrl)).json());

describe("handleYieldRankings summary projection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date((UPDATED_AT + 60) * 1_000));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([UPDATED_AT, null, undefined])("negotiates sourceFetchedAt=%s", async sourceFetchedAt => {
    const payload = makePayload();
    payload.rankings[0].provenance!.sourceFetchedAt = sourceFetchedAt;
    legacy.parse(projectYieldRankingsSummary(payload, false)); // Include keys JSON drops.
    const db = makeCacheDb(payload);
    legacy.parse(await readJsonResponse(await handleYieldRankings(db, legacyUrl), 200));
    const response = await handleYieldRankings(db, new URL(API_PATHS.yieldRankingsSummary(), "https://x"));
    const body = YieldRankingsSummaryResponseSchema.parse(await readJsonResponse(response, 200));

    expect(legacy.safeParse(body).success).toBe(sourceFetchedAt === undefined);
    expect(body.rankings[0].provenance?.sourceFetchedAt).toBe(sourceFetchedAt);
    expect(response.headers.get("Cache-Control")).toContain("s-maxage=300");
    expect(body).toMatchObject({
      projection: "summary",
      rankings: [
        {
          id: "usdc-circle",
          listingClass: "core-stablecoin",
          alternateSourceCount: 1,
          decisionReasonCode: "curated-over-discovered",
          provenance: {
            sourceKey: "selected-source",
            calculationMode: "market-api",
            evidenceClass: "direct-first-party",
            sourceFreshness: "fresh",
          },
        },
      ],
      _meta: {
        updatedAt: UPDATED_AT, ageSeconds: 60, status: "fresh",
        assessedAt: UPDATED_AT + 60, freshBudgetSec: 21600, degradedBudgetSec: 43200,
      },
    });
    expect(body.rankings[0]).toMatchObject({
      dataSource: "protocol-api",
      sourceRole: "external-opportunity",
      altSources: [
        { sourceKey: "alt-source", dataSource: "defillama-auto", sourceTvlUsd: 2_000_000 },
      ],
      sourceRisk: {
        dependencyConcentration: { ecosystem: "Circle USYC", severity: "low" },
      },
    });
    expect(body.rankings[0]).not.toHaveProperty("decisionLedger");
    expect(body.rankings[0].sourceRisk).not.toHaveProperty("venueProtocol");
    expect(body.rankings[0].sourceRisk).not.toHaveProperty("investabilityFlags");
    expect(body.rankings[0].altSources?.[0]).not.toHaveProperty("sourceRisk");
  });

  it.each([
    ["native", true],
    ["fallback-usd", false],
  ] as const)("publishes unavailable evidence and raw reward ratios with %s selection", async (mode, isFallback) => {
    const payload = makePayload();
    payload.medianApy = null;
    Object.assign(payload.rankings[0], {
      benchmarkSelectionMode: mode,
      benchmarkIsFallback: isFallback,
      provenance: makeYieldProvenance({
        sourceObservedAt: null, sourceAgeSeconds: null,
      }),
      sourceRisk: { rewardShare: 1.5, sourceAgeSeconds: null },
      altSources: [makeAltYieldSource({ sourceRisk: { rewardShare: 2 } })],
    });
    const db = makeCacheDb(payload);
    const full = YieldRankingsResponseSchema.parse(await (await handleYieldRankings(db)).json());
    const summary = await readSummary(db);

    for (const body of [full, summary]) {
      expect(body.medianApy).toBeNull();
      expect(body.rankings[0]).toMatchObject({
        benchmarkSelectionMode: mode,
        benchmarkIsFallback: isFallback,
        provenance: { sourceKey: "selected-source", sourceMaxAgeSeconds: expect.any(Number) },
        sourceRisk: { rewardShare: 1.5, sourceAgeSeconds: null },
      });
    }
    expect(summary.rankings[0].provenance?.sourceMaxAgeSeconds).toBe(full.rankings[0].provenance?.sourceMaxAgeSeconds);
    expect(full.rankings[0].provenance).toMatchObject({
      sourceObservedAt: null, sourceAgeSeconds: null,
    });
    expect(full.rankings[0].altSources[0].sourceRisk?.rewardShare).toBe(2);
  });

  it("ages full and summary source evidence without renewing alternate observations", async () => {
    const payload = makePayload();
    payload.rankings[0].altSources = [
      makeAltYieldSource({ sourceKey: "aged", sourceRisk: { ...payload.rankings[0].sourceRisk!, sourceAgeSeconds: 120 } }),
      makeAltYieldSource({ sourceKey: "unknown", sourceRisk: { ...payload.rankings[0].sourceRisk!, sourceAgeSeconds: null } }),
    ];
    const db = makeCacheDb(payload);
    vi.setSystemTime((UPDATED_AT + 14401) * 1000);
    const full = await (await handleYieldRankings(db)).json() as YieldRankingsResponse;
    const summary = await readSummary(db);
    expect(full.rankings[0].provenance?.sourceAgeSeconds).toBe(15301);
    for (const row of [full.rankings[0], summary.rankings[0]]) {
      expect(row.sourceRisk?.sourceAgeSeconds).toBe(15301);
    }
    expect(full.rankings[0].altSources[0].sourceRisk?.sourceAgeSeconds).toBe(14521);
    expect(full.rankings[0].altSources[1].sourceRisk?.sourceAgeSeconds).toBeNull();
    const selector = buildSelectorRows({
      stablecoinsData: null, pegCurrency: null, pegData: null, reportData: null,
      stressData: null, dexData: null, yieldData: full,
      yieldAgeAssessedAt: (UPDATED_AT + 14401) * 1000,
      now: (UPDATED_AT + 14401) * 1000,
    }).rows.get("usdc-circle")!;
    expect(selector.yieldSources?.find((source) => source.sourceKey === "aged")?.freshness)
      .toEqual({ capturedAt: UPDATED_AT - 120, ageSeconds: 14521 });
    expect(selector.yieldSources?.find((source) => source.sourceKey === "unknown")?.freshness).toBeNull();
  });

  it("preserves the detailed default response", async () => {
    const response = await handleYieldRankings(makeCacheDb(makePayload()));
    const body = (await readJsonResponse(response, 200)) as YieldRankingsResponse;

    expect(body).not.toHaveProperty("projection");
    expect(body.rankings[0].altSources).toHaveLength(1);
    expect(body.rankings[0].decisionLedger?.alternatives).toHaveLength(1);
    expect(body.rankings[0].sourceRisk?.venueProtocol).toBe("Detail-only protocol");
    const db = makeCacheDb({ ...makePayload(), rankings: [...makePayload().rankings, makeYieldRanking({ id: "buidl-blackrock" })] });
    for (const [s, u] of [[YieldRankingsResponseSchema], [YieldRankingsSummaryResponseSchema, legacyUrl]] as const) {
      expect(s.parse(await (await handleYieldRankings(db, u)).json()).rankings.map((r) => r.listingClass)).toEqual(["core-stablecoin", "tokenized-fund"]);
    }
  });

  it("rejects unknown, blank, and repeated query values without reading cache", async () => {
    for (const search of ["?projection=full", "?projection=", "?projection=summary&projection=summary", "?sourceClock=0", "?sourceClock=1&sourceClock=1"]) {
      const response = await handleYieldRankings(mockD1(), new URL(search, "https://x"));
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      await expect(response.text()).resolves.toContain(`Invalid ${/\w+/.exec(search)![0]} parameter: expected`);
    }
  });
});
