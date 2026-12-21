import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DetailResponseHelpers } from "../stablecoin-detail/shared";

const {
  fetchWithRetryMock,
  recordOutcomeSafeMock,
  shouldAttemptFetchMock,
} = vi.hoisted(() => ({
  fetchWithRetryMock: vi.fn(),
  recordOutcomeSafeMock: vi.fn(),
  shouldAttemptFetchMock: vi.fn(),
}));

vi.mock("../../lib/fetch-retry", () => ({
  fetchWithRetry: fetchWithRetryMock,
  fetchJsonWithRetry: async (...args: unknown[]) => {
    const response = await fetchWithRetryMock(...args) as Response | null;
    return response
      ? { response, body: response.ok ? await response.json() : {} }
      : null;
  },
}));

vi.mock("../../lib/circuit-breaker", () => ({
  recordOutcomeSafe: recordOutcomeSafeMock,
  shouldAttemptFetch: shouldAttemptFetchMock,
}));

import { CIRCUIT_SOURCE } from "../../lib/constants";
import { handleCoinGeckoOnlyDetail } from "../stablecoin-detail/coingecko-only";

function makeDetailHelpers(
  resolveTokens: (tokens: Record<string, unknown>[]) => Promise<Record<string, unknown>[]>,
): DetailResponseHelpers {
  return {
    cached: null,
    createFreshResponseFromBody: (body) => new Response(body),
    createFreshResponseFromTokens: (tokens) => Response.json({ tokens }),
    createFallbackResponseFromTokens: (tokens) => Response.json({ tokens }),
    createResponseFromResolvedTokens: (history) => Response.json({ tokens: history.tokens }),
    resolveTokensWithSupplyHistoryFallback: async (tokens) => ({ tokens: await resolveTokens(tokens), observedAt: null, fallback: false }),
    staleCacheOrError: (status, message) => new Response(message, { status }),
    trySupplyHistoryFallback: vi.fn(async () => null),
    serveWrapperHistory: async () => Response.json({ tokens: [] }),
  };
}

describe("handleCoinGeckoOnlyDetail", () => {
  const db = {} as D1Database;

  beforeEach(() => {
    fetchWithRetryMock.mockReset();
    recordOutcomeSafeMock.mockReset();
    shouldAttemptFetchMock.mockReset();
    shouldAttemptFetchMock.mockResolvedValue(true);
  });

  it.each([undefined, 0, -1])("preserves USD history without usable CoinGecko price %s", async (price) => {
    const timestamp = Date.UTC(2026, 0, 1);
    fetchWithRetryMock.mockResolvedValue(Response.json({
      market_caps: [[timestamp, 100]],
      prices: price === undefined ? [] : [[timestamp, price]],
    }));
    const response = await handleCoinGeckoOnlyDetail(
      { db, stablecoinId: "susds-sky", geckoId: "susds", pegType: "peggedUSD" },
      makeDetailHelpers(async (tokens) => tokens),
    );
    expect(await response.json()).toEqual({ tokens: [{
      date: timestamp / 1000,
      totalCirculatingUSD: { peggedUSD: 100 },
      totalCirculating: {},
    }] });
  });

  it("keeps valid caps and sibling prices when CoinGecko chart contains a null price point", async () => {
    const day1 = Date.UTC(2026, 0, 1);
    const day2 = Date.UTC(2026, 0, 2);
    fetchWithRetryMock.mockResolvedValue(Response.json({
      market_caps: [[day1, 100], [day2, 200]],
      prices: [[day1, null], [day2, 2]],
    }));
    const response = await handleCoinGeckoOnlyDetail(
      { db, stablecoinId: "susds-sky", geckoId: "susds", pegType: "peggedUSD" },
      makeDetailHelpers(async (tokens) => tokens),
    );
    expect(await response.json()).toEqual({ tokens: [
      { date: day1 / 1000, totalCirculatingUSD: { peggedUSD: 100 }, totalCirculating: {} },
      { date: day2 / 1000, totalCirculatingUSD: { peggedUSD: 200 }, totalCirculating: { peggedUSD: 100 } },
    ] });
    expect(recordOutcomeSafeMock).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.CG_DETAIL_PLATFORMS, true);
  });

  it.each([
    {
      name: "keeps the source breaker healthy when CoinGecko responds with stale per-asset history",
      upstream: () => {
        const oldTimestampMs = Date.UTC(2024, 0, 1);
        return Response.json({
          market_caps: [[oldTimestampMs, 100]],
          prices: [[oldTimestampMs, 1]],
        });
      },
      resolveTokens: async (tokens: Record<string, unknown>[]) => tokens,
      healthy: true,
    },
    {
      name: "records a breaker failure for non-OK CoinGecko transport responses",
      upstream: () => new Response("upstream failed", { status: 503 }),
      resolveTokens: async () => [{
        date: 1_778_600_000,
        totalCirculatingUSD: { peggedUSD: 100 },
        totalCirculating: { peggedUSD: 100 },
      }],
      healthy: false,
    },
  ])("$name", async ({ upstream, resolveTokens, healthy }) => {
    fetchWithRetryMock.mockResolvedValue(upstream());
    const response = await handleCoinGeckoOnlyDetail(
      { db, stablecoinId: "susds-sky", geckoId: "susds", pegType: "peggedUSD", coingeckoApiKey: "cg-key" },
      makeDetailHelpers(resolveTokens),
    );

    expect(response.status).toBe(200);
    expect(recordOutcomeSafeMock).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.CG_DETAIL_PLATFORMS, healthy);
  });

  it("does not count a local D1 fallback failure as a CoinGecko circuit failure", async () => {
    fetchWithRetryMock.mockResolvedValue(Response.json({ market_caps: [], prices: [] }));
    const detail = makeDetailHelpers(async () => { throw new Error("D1 unavailable"); });
    const response = await handleCoinGeckoOnlyDetail(
      { db, stablecoinId: "susds-sky", geckoId: "susds", pegType: "peggedUSD" },
      detail,
    );
    expect(response.status).toBe(503);
    expect(recordOutcomeSafeMock).toHaveBeenCalledTimes(1);
    expect(recordOutcomeSafeMock).toHaveBeenCalledWith(db, CIRCUIT_SOURCE.CG_DETAIL_PLATFORMS, true);
    expect(detail.trySupplyHistoryFallback).not.toHaveBeenCalled();
  });
});

it("uses only local detail history for the recycled Solomon CoinGecko identity", async () => {
  fetchWithRetryMock.mockClear();
  shouldAttemptFetchMock.mockClear();
  const detail = makeDetailHelpers(async (tokens) => tokens);
  const local = Response.json({ tokens: [{ date: 1_800_000_000, totalCirculatingUSD: { peggedUSD: 21_000 } }] });
  vi.mocked(detail.trySupplyHistoryFallback).mockResolvedValue(local);
  const response = await handleCoinGeckoOnlyDetail({
    db: {} as D1Database, stablecoinId: "usdv-solomon-v2", geckoId: "solomon-usdv", pegType: "peggedUSD",
  }, detail);
  expect(response).toBe(local);
  expect(fetchWithRetryMock).not.toHaveBeenCalled();
  expect(shouldAttemptFetchMock).not.toHaveBeenCalled();
});
