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
    { id: "usdt-tether", flags: { backing: "rwa-backed" }, commodityOunces: undefined },
    { id: "usdc-circle", flags: { backing: "rwa-backed" }, commodityOunces: undefined },
    { id: "eurc-circle", flags: { pegCurrency: "EUR", backing: "rwa-backed" }, commodityOunces: undefined },
    { id: "dai-makerdao", flags: { backing: "crypto-backed" }, commodityOunces: undefined },
  ],
}));


import { handleChains } from "../chains";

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

describe("handleChains", () => {
  it("keeps chain quality unavailable when every asset has a technical pipeline gap", async () => {
    const source = activeV9();
    source.snapshot.cards = [makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc-circle" })];
    vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(source);
    const response = await handleChains(mockD1([stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })])]));
    const body = await response.json() as { chains: Array<{ totalUsd: number; healthFactors: { quality: number | null } }> };
    expect(body.chains[0]?.totalUsd).toBe(100);
    expect(body.chains[0]?.healthFactors.quality).toBeNull();
  });
  const eurcAsset = (supply: number, overrides: Record<string, unknown> = {}) =>
    asset("eurc-circle", { Ethereum: { current: supply } }, { pegType: "peggedEUR", circulating: { peggedEUR: supply }, ...overrides });

  const readChains = async (cache: ReturnType<typeof stablecoinsCache>) => (await handleChains(mockD1([cache]))).json();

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
  it("expires a clocked comparison from an otherwise usable list generation", async () => {
    const now = Date.parse("2026-11-18T16:00:00Z") / 1000;
    const quoteAt = now - 21_600;
    const refAt = now - 18_000;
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
      expect(await readChains(cache)).toMatchObject({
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
  it("returns 503 when the stablecoins cache is missing", async () => {
    const response = await handleChains(mockD1([
      { match: "FROM cache WHERE key = ?", matchBinds: ["stablecoins"], rows: [] },
    ]));
    expect(response.status).toBe(503);
  });

  it("returns 503 when the stablecoins cache does not satisfy the published contract", async () => {
    const db = mockD1([{
      match: "cache",
      matchBinds: ["stablecoins"],
      rows: [],
      first: {
        key: "stablecoins",
        value: JSON.stringify({ peggedAssets: [{ id: "usdc-circle" }] }),
        updated_at: Math.floor(Date.now() / 1000) - 60,
      },
    }]);
    const response = await handleChains(db);
    expect(response.status).toBe(503);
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
    const body = await response.json() as {
      chains: Array<{ id: string; healthScore: number | null; totalUsd: number }>;
      safetyScoreIdentity: { model: string } | null;
      _meta: { status: string; dependencies: { reportCards: { status: string } } };
    };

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
    const detailBody = await detailResponse.json() as {
      chains: Array<{ id: string; totalUsd: number }>;
      chainDetail?: {
        chainId: string;
        totalUsd: number;
        coins: Array<Record<string, unknown>>;
      };
    };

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
    const leaderboardBody = await leaderboardResponse.json() as Record<string, unknown>;
    expect(leaderboardBody).not.toHaveProperty("chainDetail");
  });

  it("rejects an unknown chain detail scope", async () => {
    mockActiveV9();
    const db = mockD1([stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })])]);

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
    const db = mockD1([stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })])]);

    const response = await handleChains(db);
    const body = await response.json() as {
      chains: Array<{ healthScore: number | null }>;
      safetyScoreIdentity: unknown;
      _meta: { status: string; dependencies: { reportCards: { status: string; reason: string } } };
    };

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
    expect(response.headers.get("Cache-Control")).toBe("no-store");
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
    const db = mockD1([stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })])]);

    const response = await handleChains(db);
    const body = await response.json() as {
      chains: Array<{ healthScore: number | null }>;
      _meta: { dependencies: { reportCards: { status: string; reason: string } } };
    };

    expect(body.chains[0]?.healthScore).toBeNull();
    expect(body._meta.dependencies.reportCards).toMatchObject({
      status,
      reason,
      freshBudgetSec: 7_200,
      generationId: "report-cards:v9:1",
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("withholds health from a future-dated V9 publication at any skew", async () => {
    const nowSec = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1_000);
    try {
      vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex")
        .mockResolvedValue(activeV9({ updatedAt: nowSec + 900 }));
      const db = mockD1([
        stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })], 60),
      ]);
      const response = await handleChains(db);
      const body = await response.json() as {
        chains: Array<{ healthScore: number | null; healthBand: string | null; healthFactors: { quality: number | null } }>;
        _meta: { status: string; dependencies: { reportCards: { status: string; ageSeconds: number | null; reason?: string } } };
      };
      // The safety consumer has no future-skew allowance, so its scores never
      // reach Chain Health and the dependency clock is not clamped to age 0.
      expect(body.chains[0]?.healthFactors.quality).toBeNull();
      expect(body.chains[0]?.healthScore).toBeNull();
      expect(body.chains[0]?.healthBand).toBeNull();
      expect(body._meta.dependencies.reportCards).toMatchObject({
        status: "stale",
        ageSeconds: null,
        reason: "future-timestamp",
        freshBudgetSec: 7_200,
        generationId: "report-cards:v9:1",
      });
      expect(body._meta.status).not.toBe("fresh");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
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
      const db = mockD1([
        stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })], age),
      ]);
      const response = await handleChains(db);
      const body = await response.json() as {
        _meta: { status: string; assessedAt: number; updatedAt: number; freshBudgetSec: number; degradedBudgetSec: number };
      };
      expect(body._meta.status).toBe(status);
      expect(body._meta.assessedAt - body._meta.updatedAt).toBe(age);
      expect(body._meta.freshBudgetSec).toBe(1_800);
      expect(body._meta.degradedBudgetSec).toBe(3_600);
      if (age >= 1_800) {
        expect(response.headers.get("Cache-Control")).toBe("no-store");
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
      const response = await handleChains(mockD1([
        stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })], 2_500),
      ]));
      const body = await response.json() as { _meta: { status: string } };
      const warning = response.headers.get("Warning") ?? "";
      expect(body._meta.status).toBe("degraded");
      expect(warning).toContain('110 - "Response is degraded (2500s old, max 1800s)"');
      expect(warning).toContain("safety-score dependency publication held");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    } finally {
      clock.mockRestore();
    }
  });

  it("emits 199 future-timestamp warning without nulls-old interpolation when stablecoins cache is skewed ahead", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreIndex").mockResolvedValue(activeV9({ held: true }));
      const response = await handleChains(mockD1([
        stablecoinsCache([asset("usdc-circle", { Ethereum: { current: 100 } })], -120),
      ]));
      const body = await response.json() as { _meta: { status: string; ageSeconds: number | null; warning?: string } };
      expect(body._meta.status).toBe("degraded");
      expect(body._meta.ageSeconds).toBeNull();
      expect(body._meta.warning).toContain('199 - "Response timestamp is 120s in the future"');
      expect(body._meta.warning).toContain("safety-score dependency publication held");
      expect(body._meta.warning).not.toContain("null");
      expect(body._meta.warning).not.toContain("110 -");
      expect(response.headers.get("Warning")).toBe('199 - "Response timestamp is 120s in the future"');
      expect(response.headers.get("X-Data-Age")).toBe("unavailable");
      expect(response.headers.get("X-Data-Freshness")).toBe("degraded");
      expect(response.headers.get("X-Data-Freshness-Reason")).toBe("future-timestamp");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    } finally {
      clock.mockRestore();
    }
  });

  it("publishes null totals for an admitted payload with no observed supply, never $0 (K-029)", async () => {
    mockActiveV9();
    const cache = stablecoinsCache([asset("usdc-circle", {}, { circulating: {} })]);
    const response = await handleChains(mockD1([cache]));
    const body = await response.json() as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      chains: [],
      globalTotalUsd: null,
      chainAttributedTotalUsd: null,
      unattributedTotalUsd: null,
      attributionDiscrepancyUsd: null,
      dominanceGeometryTotalUsd: null,
      supplyCoverage: { aggregateUnavailableAssetCount: 1 },
    });
    expect(body.updatedAt).toBe(cache.first.updated_at);
  });

  it("keeps aggregate-only supply numeric while chain accounting stays unavailable", async () => {
    mockActiveV9();
    const response = await handleChains(mockD1([
      stablecoinsCache([asset("usdc-circle", {}, { circulating: { peggedUSD: 100 } })]),
    ]));
    const body = await response.json() as Record<string, unknown>;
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
    const body = await response.json() as { chains: Array<{ id: string }> };
    expect(body.chains.map((chain) => chain.id)).toEqual(["ethereum"]);
  });
});
