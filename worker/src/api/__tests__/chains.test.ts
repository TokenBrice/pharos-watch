import { expectHeaders, expectNoStore } from "./p4-route-response.test-support";
import { registerCachedEndpointContract } from "../../test-helpers/__shared/endpoint-contracts";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { describe, expect, it, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { mockWorkerRuntimeRegistry } from "../../test-helpers/cron";
import { makeAsset } from "../../test-helpers/__shared/fixtures";
import * as activeSafetyScoreSource from "../../lib/safety-score-index";
import { SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC } from "../../lib/safety-score-v9/consumer-freshness";
import {
  makeWorkerReportCardsV9Response,
  makeWorkerV9Card,
} from "../../test-helpers/report-cards-v9";

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () => mockWorkerRuntimeRegistry({
  stablecoins: [
    { id: "buidl-blackrock", flags: { navToken: true } },
    { id: "alusdb-alchemix", flags: { pegCurrency: "USD" } },
    { id: "usdt-tether", flags: { backing: "rwa-backed" }, commodityOunces: undefined },
    { id: "usdc-circle", flags: { backing: "rwa-backed" }, commodityOunces: undefined },
    { id: "eurc-circle", flags: { pegCurrency: "EUR", backing: "rwa-backed" }, commodityOunces: undefined },
    { id: "dai-makerdao", flags: { backing: "crypto-backed" }, commodityOunces: undefined },
  ],
}));


import { handleChains } from "../chains";
import { ChainsResponseSchema } from "@shared/types/chains";
import { SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC } from "@shared/lib/chains/public-observation-cutoff";
import { createEdgeCacheContext, readEdgeCache } from "../../handlers/http/edge-cache";
import { conditionalGetResponse, finalizeProducerClockResponse, scopeResponseEtag } from "../../lib/api-response";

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

function stablecoinsCache(peggedAssets: unknown[], ageSeconds = 60) {
  return {
    match: "cache",
    matchBinds: ["stablecoins"],
    rows: [],
    first: {
      key: "stablecoins",
      value: JSON.stringify(publishedStablecoins(peggedAssets)),
      updated_at: Math.floor(Date.now() / 1000) - ageSeconds,
    },
  };
}

function asset(
  id: string,
  chainCirculating: Record<string, { current: number }>,
  overrides: Record<string, unknown> = {},
) {
  const completeChainCirculating = Object.fromEntries(
    Object.entries(chainCirculating).map(([chain, row]) => [
      chain,
      {
        current: row.current,
        circulatingPrevDay: row.current,
        circulatingPrevWeek: row.current,
        circulatingPrevMonth: row.current,
      },
    ]),
  );
  return makeAsset({
    id,
    name: id,
    symbol: id.toUpperCase(),
    pegType: "peggedUSD",
    price: 1,
    circulating: { peggedUSD: Object.values(chainCirculating).reduce((sum, row) => sum + row.current, 0) },
    chainCirculating: completeChainCirculating,
    chains: Object.keys(chainCirculating),
    ...overrides,
  });
}

function activeV9(options: {
  updatedAt?: number;
  held?: boolean;
} = {}) {
  const updatedAt = options.updatedAt ?? Math.floor(Date.now() / 1000) - 60;
  const snapshot = makeWorkerReportCardsV9Response({
    asOfSec: updatedAt - 60,
    updatedAt,
    cards: [
      makeWorkerV9Card({ id: "usdt-tether", score: 90, grade: "A" }),
      makeWorkerV9Card({ id: "usdc-circle", score: 80, grade: "A-" }),
      makeWorkerV9Card({ id: "dai-makerdao", score: 70, grade: "B" }),
    ],
  });
  if (options.held) {
    snapshot.publicationHealth = {
      ...snapshot.publicationHealth,
      status: "held",
      heldSinceSec: updatedAt,
      attemptedAtSec: updatedAt + 60,
      reasons: [{ code: "assessment-failed", detail: "test hold" }],
    };
    return {
      kind: "held" as const,
      reason: "v9-publication-held" as const,
      detail: "Canonical Safety Score V9 ratings are held at the last verified snapshot",
      snapshot,
    };
  }
  return {
    kind: "v9" as const,
    snapshot,
  };
}

const mockActiveV9 = () => vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(activeV9());

const usdcDb = (age?: number) => mockD1([stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })], age)]);
const parseChains = async (response: Response) => ChainsResponseSchema.parse(await response.json());

describe("handleChains", () => {
  it("keeps chain quality unavailable when every asset has a technical pipeline gap", async () => {
    const source = activeV9();
    source.snapshot.cards = [makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc-circle" })];
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(source);
    const response = await handleChains(usdcDb());
    const body = await parseChains(response);
    expect(body.chains[0]?.totalUsd).toBe(100);
    expect(body.chains[0]?.healthFactors.quality).toBeNull();
  });
  const eurcAsset = (supply: number, overrides: Record<string, unknown> = {}) =>
    asset("eurc-circle", { Ethereum: { current: supply } }, { pegType: "peggedEUR", circulating: { peggedEUR: supply }, ...overrides });

  const readChains = async (cache: ReturnType<typeof stablecoinsCache>) => parseChains(await handleChains(mockD1([cache])));

  function eurFallbackCache(assets: unknown[]) {
    const cache = stablecoinsCache(assets);
    cache.first.value = JSON.stringify({ ...JSON.parse(cache.first.value), fxFallbackRates: { peggedEUR: 1.1 } });
    return cache;
  }

  it("reads a non-USD cohort reference from a cache predating currentPeg", async () => {
    mockActiveV9();
    const cache = eurFallbackCache([eurcAsset(100, { price: 1.1 })]);
    expect(await readChains(cache)).toMatchObject({ chains: [{ pegStabilityCoverage: { observedScore: 100 } }] });
  });
  it.each([
    ["2026-11-18T16:00:00Z", 21_600, 18_000, "no-store"],
    ["2026-11-18T16:00:00Z", 18_000, 21_600, "no-store"],
    ["2026-11-20T21:59:59Z", 18_000, 18_000, "public, s-maxage=1, max-age=1, stale-while-revalidate=0"],
  ] as const)("expires a clocked comparison at its first deadline (%s, %s, %s)", async (date, quoteAge, refAge, policy) => {
    const now = Date.parse(date) / 1000;
    const quoteAt = now - quoteAge;
    const refAt = now - refAge;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      mockActiveV9();
      const eurc = eurcAsset(100_000_000, {
        price: 1.078, priceObservedAt: quoteAt,
        currentPeg: {
          currentDeviationBps: -200, admittedDeviationBps: -200,
          pegReference: { valueUsd: 1.1, source: "fx", contributorCount: 0, asOf: refAt },
          pegReferenceUnavailable: false, currentPriceUnavailable: false, primaryTrust: "authoritative", dexPriceCheck: null,
          referenceAdmission: {
            status: "admitted", reason: "live-reference", kind: "fx", source: "openExchangeRates", cadence: "intraday",
            quoteObservedAtSec: quoteAt, referenceObservedAtSec: refAt, decisionAtSec: now, budgetSec: 21_600,
            sessionOpenedAtSec: Date.parse("2026-11-15T22:00:00Z") / 1000, generation: "stablecoins:test", policyVersion: 1,
          },
        },
      });
      const cache = stablecoinsCache([eurc], 0);
      const admitted = await handleChains(mockD1([cache]));
      expect(admitted.headers.get("Cache-Control")).toBe(policy);
      expect(await admitted.json()).toMatchObject({
        chains: [{ healthFactors: { pegStability: 60 }, pegStabilityCoverage: { coverage: 1 } }],
      });
      clock.mockReturnValue((now + 1) * 1000);
      expect(await readChains(cache)).toMatchObject({
        chains: [{ healthFactors: { pegStability: null }, pegStabilityCoverage: { coverage: 0 } }],
      });
    } finally {
      clock.mockRestore();
    }
  });
  it.each([false, true])("excludes ineligible assets from the legacy chain reference cohort (published block: %s)", async (published) => {
    mockActiveV9();
    const eur = { pegType: "peggedEUR", circulating: { peggedEUR: 100_000_000 } };
    const eurc = eurcAsset(100_000_000, {
      price: 1.1,
      currentPeg: published ? {
        currentDeviationBps: -435, pegReference: { valueUsd: 1.15, source: "median", contributorCount: 5, asOf: 1 },
        pegReferenceUnavailable: false, currentPriceUnavailable: false, primaryTrust: "authoritative", dexPriceCheck: null,
      } : undefined,
    });
    const ineligible = ["49", "53", "55", "56"].map((id) => asset(id, {}, { ...eur, price: 1.15 }));
    const cache = eurFallbackCache([eurc, ...ineligible]);
    expect(await readChains(cache)).toMatchObject({
      chains: [{ healthFactors: { pegStability: 100 }, pegStabilityCoverage: { coverage: 1 } }],
    });
  });
  registerCachedEndpointContract({
    name: "chains",
    invoke: handleChains,
    miss: { body: { error: "Data not yet available", reason: "missing-cache" } },
    failedRead: { body: { error: "Stablecoins cache read failed", reason: "cache-read-failed" } },
  });
  it.each([
    ["{", "json-parse-failed", "Cached stablecoins payload is malformed"],
    ['{"peggedAssets":[{"id":"usdc-circle"}]}', "published-contract-invalid", "Cached stablecoins payload is malformed"],
  ] as const)("reports the cache failure without guessing first sync (%#)", async (value, reason, error) => {
    const response = await handleChains(mockD1([{ match: "cache", rows: [], first: { value, updated_at: 100 } }]));
    expect(response.status).toBe(503);
    expectNoStore(response);
    expect(await response.json()).toEqual({ error, reason });
  });

  it("counts absent core IDs without assigning supply to a chain or counting zero or non-core assets", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-26T00:00:00Z"));
    try {
      mockActiveV9();
      const cache = stablecoinsCache([
        asset("usdt-tether", { Ethereum: { current: 100 } }),
        asset("dai-makerdao", { Ethereum: { current: 0 } }),
        eurcAsset(0), asset("buidl-blackrock", { Base: { current: 500 } }), asset("eusd-own", { Ethereum: { current: 7 } }),
      ]);
      const entry = Date.parse("2026-12-02T00:00:00Z") / 1000, eusdExit = Date.parse("2026-12-25T00:00:00Z") / 1000;
      for (const updatedAt of [entry - 1, entry, eusdExit]) {
        cache.first.updated_at = updatedAt;
        const body = await readChains(cache), totalUsd = updatedAt < eusdExit ? 107 : 100;
        const missingAssetIds = updatedAt < entry ? ["usdc-circle"] : ["alusdb-alchemix", "usdc-circle"];
        expect(body).toMatchObject({
          updatedAt, globalTotalUsd: totalUsd,
          chains: [{ id: "ethereum", totalUsd, unavailableSupplyObservationCount: 0 }],
          supplyCoverage: { aggregateUnavailableAssetCount: missingAssetIds.length, missingAssetIds,
            chainUnavailableObservationCount: 0, chainIdsWithUnavailableObservations: [] },
        });
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("withholds Scroll only at the announced cutoff, without changing the aggregate or pairing stale supply into deltas", async () => {
    expect(SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC).toBe(Date.parse("2027-01-06T07:00:00Z") / 1000);
    const clock = vi.spyOn(Date, "now").mockReturnValue((SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC - 1) * 1000);
    try {
      mockActiveV9();
      const cache = stablecoinsCache([
        asset("usdc-circle", { Ethereum: { current: 100 }, Scroll: { current: 20 } }, {
          chainCirculating: {
            Ethereum: { current: 100, circulatingPrevDay: 95 },
            Scroll: { current: 12, circulatingPrevDay: 10 },
            "scroll-mainnet": { chainId: "scroll", current: 8, circulatingPrevDay: 7 },
          },
        }),
      ]);
      const url = new URL("https://site-api.pharos.watch/api/chains?chain=scroll");
      const before = await handleChains(mockD1([cache]), url);
      expect(before.headers.get("Cache-Control")).toBe("public, s-maxage=1, max-age=1, stale-while-revalidate=0");
      expect(await parseChains(before)).toMatchObject({
        globalTotalUsd: 120,
        chainAttributedTotalUsd: 120,
        chainDetail: { chainId: "scroll", totalUsd: 20 },
      });
      clock.mockReturnValue(SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC * 1000);
      // A fresh cache generation can still carry an unchanged public provider row.
      cache.first.updated_at = SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC;
      const after = await parseChains(await handleChains(mockD1([cache]), url));
      expect(after.chains.map((chain) => [chain.id, chain.totalUsd])).toEqual([["ethereum", 100]]);
      expect(after.globalTotalUsd).toBe(120);
      expect(after.chainAttributedTotalUsd).toBe(100);
      expect(after.unattributedTotalUsd).toBe(20);
      expect(after.chains[0]?.change24hPct).toBeCloseTo(5 / 95);
      expect(after.chainDetail).toBeUndefined();
      expect(after.supplyCoverage).toMatchObject({
        chainUnavailableObservationCount: 1,
        chainIdsWithUnavailableObservations: ["scroll"],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("reports post-cutoff Scroll as unavailable when the provider omits the entire partition", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC * 1000);
    try {
      mockActiveV9();
      const response = await handleChains(usdcDb(), new URL("https://site-api.pharos.watch/api/chains?chain=scroll"));
      const body = await parseChains(response);
      expect(body.chains.map((chain) => [chain.id, chain.totalUsd])).toEqual([["ethereum", 100]]);
      expect(body.chainDetail).toBeUndefined();
      expect(body.supplyCoverage).toMatchObject({
        chainUnavailableObservationCount: 0,
        chainIdsWithUnavailableObservations: ["scroll"],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("expires chain quality and its validators with the accepted Safety clock", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(
        activeV9({ updatedAt: now - SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC + 1 }),
      );
      const cache = stablecoinsCache([asset("usdt-tether", { Ethereum: { current: 100 } })]);
      const url = new URL("https://site-api.pharos.watch/api/chains");
      const cold = async () => scopeResponseEtag(finalizeProducerClockResponse(await handleChains(mockD1([cache]))), url.href, true);
      const fill = await cold();
      const policy = "public, s-maxage=1, max-age=1, stale-while-revalidate=0";
      expect(fill.headers.get("Cache-Control")).toBe(policy);
      const request = new Request(url, { headers: { "If-None-Match": fill.headers.get("ETag")! } });
      const context = createEdgeCacheContext(request, url);
      vi.stubGlobal("caches", { default: { match: () => fill.clone() } });
      fill.headers.set("Age", "0");
      const hit = await readEdgeCache(context);
      expect(await hit!.clone().json()).toMatchObject({ chains: [{ healthFactors: { quality: 90 } }] });
      const validated = conditionalGetResponse(request, hit!);
      expect(validated.status).toBe(304);
      expectHeaders(validated, {
        "Cache-Control": policy,
        "Age": "0",
      });
      fill.headers.set("Age", "1");
      expect(await readEdgeCache(context)).toBeNull();
      fill.headers.delete("Age");
      clock.mockReturnValue((now + 1) * 1000);
      expect((await cold()).headers.get("Cache-Control")).toBe("no-store");
      clock.mockReturnValue((now + 2) * 1000);
      expect(await readEdgeCache(context)).toBeNull();
      expect(conditionalGetResponse(request, fill).status).toBe(200);
      const expired = conditionalGetResponse(request, await cold());
      expect(expired.headers.has("ETag")).toBe(false);
      expectHeaders(expired, {
        "X-Data-Freshness": "degraded",
        "X-Data-Freshness-Reason": "stale-cache",
        "Cache-Control": "no-store",
      });
      expect(await expired.json()).toMatchObject({ chains: [{ healthFactors: { quality: null } }],
        _meta: { dependencies: { reportCards: { status: "stale", ageSeconds: 7201 } } } });
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("sorts chains and derives health only from the canonical V9 publication", async () => {
    mockActiveV9();
    const db = mockD1([
      stablecoinsCache([
        asset("usdt-tether", { Ethereum: { current: 500 }, Tron: { current: 100 } }),
        asset("usdc-circle", { Ethereum: { current: 100 }, Base: { current: 200 } }),
      ]),
    ]);

    const response = await handleChains(db);
    const body = await parseChains(response);

    expect(response.status).toBe(200);
    expect(body.chains.map((chain) => chain.id)).toEqual(["ethereum", "base", "tron"]);
    expect(body.chains[0]).toMatchObject({ totalUsd: 600, healthScore: expect.any(Number) });
    expect(body.safetyScoreIdentity).toMatchObject({ model: "v9" });
    expect(body._meta).toMatchObject({
      status: "fresh",
      dependencies: {
        reportCards: {
          status: "fresh",
          freshBudgetSec: 7_200,
          generationId: "report-cards:v9:1",
        },
      },
    });
  });

  it("publishes chain-detail coin rows from the same chain-local aggregate", async () => {
    mockActiveV9();
    const db = mockD1([
      stablecoinsCache([
        asset("usdc-circle", { Ethereum: { current: 100 } }, {
          chainCirculating: {
            Ethereum: {
              current: 100,
              circulatingPrevDay: 80,
              circulatingPrevWeek: 70,
              circulatingPrevMonth: 50,
            },
          },
        }),
        asset("usdt-tether", { Ethereum: { current: 300 } }, {
          chainCirculating: {
            Ethereum: {
              current: 300,
              circulatingPrevDay: 250,
              circulatingPrevWeek: 200,
              circulatingPrevMonth: 150,
            },
          },
        }),
      ]),
    ]);

    const detailResponse = await handleChains(db, new URL("https://pharos.watch/api/chains?chain=ethereum"));
    const detailBody = await parseChains(detailResponse);

    expect(detailResponse.status).toBe(200);
    expect(detailBody.chainDetail?.chainId).toBe("ethereum");
    expect(detailBody.chainDetail?.totalUsd).toBe(detailBody.chains.find((chain) => chain.id === "ethereum")?.totalUsd);
    expect(detailBody.chainDetail?.coins).toEqual([
      expect.objectContaining({
        id: "usdt-tether",
        name: "usdt-tether",
        supplyUsd: 300,
        chainShare: 0.75,
        change24h: 50,
        change24hPct: 0.2,
        change7d: 100,
        change7dPct: 0.5,
        change30d: 150,
        change30dPct: 1,
      }),
      expect.objectContaining({
        id: "usdc-circle",
        supplyUsd: 100,
        chainShare: 0.25,
        change24h: 20,
        change24hPct: 0.25,
      }),
    ]);

    const leaderboardResponse = await handleChains(db);
    const leaderboardBody = await parseChains(leaderboardResponse);
    expect(leaderboardBody).not.toHaveProperty("chainDetail");
  });

  it("rejects an unknown chain detail scope", async () => {
    mockActiveV9();
    const db = usdcDb();

    const response = await handleChains(db, new URL("https://pharos.watch/api/chains?chain=not-a-chain"));

    expect(response.status).toBe(400);
  });

  it("fails closed when the canonical V9 publication is unavailable", async () => {
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue({
      kind: "error",
      reason: "v9-snapshot-unavailable",
      snapshot: null,
      detail: "missing",
    });
    const db = usdcDb();

    const response = await handleChains(db);
    const body = await parseChains(response);

    expect(body.chains[0]?.healthScore).toBeNull();
    expect(body.safetyScoreIdentity).toBeNull();
    expect(body._meta).toMatchObject({
      status: "degraded",
      dependencies: {
        reportCards: {
          status: "unavailable",
          reason: "v9-snapshot-unavailable",
          freshBudgetSec: 7_200,
          generationId: null,
        },
      },
    });
    expectNoStore(response);
  });

  it.each([
    ["held", activeV9({ held: true }), "degraded", "publication-held"],
    [
      "stale",
      activeV9({
        updatedAt:
          Math.floor(Date.now() / 1000) -
          SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC -
          1,
      }),
      "stale",
      "stale-cache",
    ],
  ])("withholds health from a %s V9 publication", async (_label, source, status, reason) => {
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(source);
    const db = usdcDb();

    const response = await handleChains(db);
    const body = await parseChains(response);

    expect(body.chains[0]?.healthScore).toBeNull();
    expect(body._meta?.dependencies?.reportCards).toMatchObject({
      status,
      reason,
      freshBudgetSec: 7_200,
      generationId: "report-cards:v9:1",
    });
    expectNoStore(response);
  });

  it("withholds health from a future-dated V9 publication at any skew", async () => {
    const nowSec = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1_000);
    try {
      vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex")
        .mockResolvedValue(activeV9({ updatedAt: nowSec + 900 }));
      const db = usdcDb(60);
      const response = await handleChains(db);
      const body = await parseChains(response);
      // The safety consumer has no future-skew allowance, so its scores never
      // reach Chain Health and the dependency clock is not clamped to age 0.
      expect(body.chains[0]?.healthFactors.quality).toBeNull();
      expect(body.chains[0]?.healthScore).toBeNull();
      expect(body.chains[0]?.healthBand).toBeNull();
      expect(body._meta?.dependencies?.reportCards).toMatchObject({
        status: "stale",
        ageSeconds: null,
        reason: "future-timestamp",
        freshBudgetSec: 7_200,
        generationId: "report-cards:v9:1",
      });
      expect(body._meta?.status).not.toBe("fresh");
      expectNoStore(response);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    [1_790, "fresh"], [1_800, "fresh"], [1_801, "degraded"],
    [3_600, "degraded"], [3_601, "stale"],
  ] as const)("discloses strict snapshot bands at age %s independently of current V9 safety", async (age, status) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      mockActiveV9();
      const db = usdcDb(age);
      const response = await handleChains(db);
      const body = await parseChains(response);
      expect(body._meta?.status).toBe(status);
      expect(body._meta).toMatchObject({ assessedAt: 1_800_000_000, updatedAt: 1_800_000_000 - age });
      expect(body._meta?.freshBudgetSec).toBe(1_800);
      expect(body._meta?.degradedBudgetSec).toBe(3_600);
      if (age >= 1_800) {
        expectNoStore(response);
      } else {
        expect(response.headers.get("Cache-Control")).toContain("s-maxage=10");
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the route's degraded 110 and dependency advisory past the fresh budget", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(activeV9({ held: true }));
      const response = await handleChains(usdcDb(2_500));
      const body = await parseChains(response);
      const warning = response.headers.get("Warning") ?? "";
      expect(body._meta?.status).toBe("degraded");
      expect(warning).toContain('110 - "Response is degraded (2500s old, max 1800s)"');
      expect(warning).toContain("safety-score dependency publication held");
      expectNoStore(response);
    } finally {
      clock.mockRestore();
    }
  });

  it("emits 199 future-timestamp warning without nulls-old interpolation when stablecoins cache is skewed ahead", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(activeV9({ held: true }));
      const response = await handleChains(usdcDb(-120));
      const body = await parseChains(response);
      expect(body._meta?.status).toBe("degraded");
      expect(body._meta?.ageSeconds).toBeNull();
      expect(body._meta?.warning).toContain('199 - "Response timestamp is 120s in the future"');
      expect(body._meta?.warning).toContain("safety-score dependency publication held");
      expect(body._meta?.warning).not.toContain("null");
      expect(body._meta?.warning).not.toContain("110 -");
      expectHeaders(response, {
        "Warning": '199 - "Response timestamp is 120s in the future"',
        "X-Data-Age": "unavailable",
        "X-Data-Freshness": "degraded",
        "X-Data-Freshness-Reason": "future-timestamp",
        "Cache-Control": "no-store",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("publishes null totals for an admitted payload with no observed supply, never $0 (K-029)", async () => {
    mockActiveV9();
    const cache = stablecoinsCache([asset("usdc-circle", {}, { circulating: {} })]);
    cache.first.updated_at = Date.parse("2026-12-01T00:00:00Z") / 1000;
    const response = await handleChains(mockD1([cache]));
    const body = await parseChains(response);
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      chains: [],
      globalTotalUsd: null,
      chainAttributedTotalUsd: null,
      unattributedTotalUsd: null,
      attributionDiscrepancyUsd: null,
      dominanceGeometryTotalUsd: null,
      supplyCoverage: { aggregateUnavailableAssetCount: 5, missingAssetIds: ["dai-makerdao", "eurc-circle", "eusd-own", "usdt-tether"] },
    });
    expect(body.updatedAt).toBe(cache.first.updated_at);
  });

  it("keeps aggregate-only supply numeric while chain accounting stays unavailable", async () => {
    mockActiveV9();
    const response = await handleChains(mockD1([
      stablecoinsCache([asset("usdc-circle", {}, { circulating: { peggedUSD: 100 } })]),
    ]));
    const body = await parseChains(response);
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      globalTotalUsd: 100,
      chainAttributedTotalUsd: null,
      unattributedTotalUsd: null,
      attributionDiscrepancyUsd: null,
      dominanceGeometryTotalUsd: null,
    });
  });

  it("excludes frozen and non-active assets from live aggregation", async () => {
    mockActiveV9();
    const db = mockD1([
      stablecoinsCache([
        asset("usdc-circle", { Ethereum: { current: 100 } }),
        asset("usdt-tether", { Tron: { current: 200 } }, { frozen: true }),
        asset("untracked", { Base: { current: 300 } }),
      ]),
    ]);

    const response = await handleChains(db);
    const body = await parseChains(response);
    expect(body.chains.map((chain) => chain.id)).toEqual(["ethereum"]);
    expect(body).toMatchObject({ supplyCoverage: { missingAssetIds: expect.not.arrayContaining(["usdt-tether"]) } });
  });
});
