import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/db-cache", () => ({
  getCache: vi.fn(),
}));

vi.mock("../../lib/circuit-breaker", () => ({
  recordOutcome: vi.fn(),
  recordFencedOutcomeDecision: vi.fn(),
  shouldAttemptFetch: vi.fn(),
}));

vi.mock("../../lib/fetch-retry", () => ({
  fetchJsonWithRetry: vi.fn(),
}));

import { getCache } from "../../lib/db-cache";
import { recordFencedOutcomeDecision, recordOutcome, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { loadDlStablecoinPools } from "../yield-sync/sources-dl";
import { buildDlStablecoinPoolsCache, createDlStablecoinPoolsCacheRowPredicate, parseDlStablecoinPoolsCache } from "../../lib/dl-yield-pools-cache";
import { STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { completeDlYieldFeed, makeDlYieldPool } from "./yield-resolve.test-support";
import { YIELD_POOL_MAP } from "../../lib/yield-config/yield-config-pools";
import { identifyDeadCuratedPins } from "../yield-coverage-audit/detectors";

describe("loadDlStablecoinPools", () => {
  const nowSec = 1_710_500_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(nowSec * 1000));
    vi.clearAllMocks();
    vi.mocked(getCache).mockResolvedValue(null);
    vi.mocked(shouldAttemptFetch).mockResolvedValue(true);
    vi.mocked(fetchJsonWithRetry).mockReset().mockRejectedValue(new Error("Unexpected network call"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a truncated compact cache even if one relevant row survived", async () => {
    const value = JSON.stringify({ updatedAt: nowSec, data: [makeDlYieldPool()], poolCount: 2 });
    vi.mocked(getCache).mockResolvedValue({ value, updatedAt: nowSec });
    vi.mocked(shouldAttemptFetch).mockResolvedValueOnce(false);
    expect(await loadDlStablecoinPools({} as D1Database)).toMatchObject({
      pools: [], meta: { mode: "unavailable", fallbackMode: "circuit-open" },
    });
  });

  it.each(["truncated", "nulls", "duplicates", "conflicts"])("rejects a short distinct census (%s) before closing the breaker", async (kind) => {
    const valid = makeDlYieldPool({ pool: "valid" });
    const data = kind === "truncated" ? completeDlYieldFeed([valid]).slice(0, 999)
      : kind === "conflicts" ? [...completeDlYieldFeed([valid]).slice(0, 999), { ...valid, apy: 4 }]
      : [valid, ...Array.from({ length: 999 }, () => kind === "nulls" ? null : { ...valid })];
    vi.mocked(fetchJsonWithRetry).mockResolvedValue({ response: new Response(), body: { data } });
    expect(await loadDlStablecoinPools({} as D1Database)).toMatchObject({
      pools: [], meta: { mode: "unavailable", fallbackMode: "direct-fetch-short" },
    });
    expect(recordOutcome).toHaveBeenCalledExactlyOnceWith(expect.anything(), "defillama-yields", false, { fence: { kind: "closed-era" } });
  });

  it("passes cancellation through admission and neutrally releases an acquired probe", async () => {
    const controller = new AbortController();
    const probe = { stateToken: "mine", openedAt: nowSec };
    vi.mocked(shouldAttemptFetch).mockImplementationOnce(async (_db, _source, options) => {
      expect(options?.signal).toBe(controller.signal);
      options?.onProbeClaim?.(probe);
      controller.abort(new Error("cancel admission"));
      return true;
    });
    await expect(loadDlStablecoinPools({} as D1Database, controller.signal)).rejects.toThrow("cancel admission");
    expect(fetchJsonWithRetry).not.toHaveBeenCalled();
    expect(recordOutcome).not.toHaveBeenCalled();
    expect(recordFencedOutcomeDecision).toHaveBeenCalledWith(expect.anything(), "defillama-yields", "neutral",
      { kind: "half-open-probe", probe });
  });

  it.each([402, 410])("opens the breaker immediately when /pools returns HTTP %i and the body is drained", async (status) => {
    vi.mocked(fetchJsonWithRetry).mockImplementationOnce(async (_input, _init, _count, options) => {
      options?.onResponse?.(new Response(null, { status }));
      return null;
    });
    expect(await loadDlStablecoinPools({} as D1Database)).toMatchObject({
      pools: [], meta: { mode: "unavailable", fallbackMode: `http-${status}` },
    });
    expect(recordOutcome).toHaveBeenCalledExactlyOnceWith(expect.anything(), "defillama-yields", false,
      { openImmediately: true, cooldownSec: 86_400, fence: { kind: "closed-era" } });
  });

  it("honors the switch even with a fresh cache and never charges a circuit failure", async () => {
    vi.mocked(getCache).mockResolvedValue({ value: buildDlStablecoinPoolsCache([makeDlYieldPool({ pool: "p" })], nowSec), updatedAt: nowSec });
    expect(await loadDlStablecoinPools({} as D1Database, undefined, true)).toMatchObject({
      pools: [], meta: { mode: "unavailable", fallbackMode: "disabled", updatedAt: null },
    });
    expect(getCache).not.toHaveBeenCalled();
    expect(fetchJsonWithRetry).not.toHaveBeenCalled();
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("filters non-yield-relevant cached DL rows before returning cache hits", async () => {
    vi.mocked(getCache).mockResolvedValue({
      updatedAt: nowSec - 60,
      value: buildDlStablecoinPoolsCache([
        makeDlYieldPool({ pool: "relevant", project: "maker", symbol: "sDAI", tvlUsd: 100_000_000, apy: 5, apyBase: 5, apyMean30d: 5 }),
        makeDlYieldPool({ pool: "irrelevant", project: "curve", symbol: "ETH", tvlUsd: 100_000_000, apy: 2, apyBase: 2, apyMean30d: 2, stablecoin: false, exposure: "multi" }),
      ], nowSec - 60),
    });
    const result = await loadDlStablecoinPools({} as D1Database);
    expect(result.pools.map((pool) => pool.pool)).toEqual(["relevant"]);
    expect(result.meta.poolCount).toBe(1);
    expect(shouldAttemptFetch).not.toHaveBeenCalled();
    expect(fetchJsonWithRetry).not.toHaveBeenCalled();
  });

  it("accepts the freshness-contract boundary and fetches one second beyond it", async () => {
    // B10/D12 — the DL cache bound is derived from the same three-sync-interval
    // contract that evaluation.ts uses to null a DL row's PYS as `source-stale`.
    const maxAgeSec = STALE_THRESHOLD_MS / 1000;
    expect(maxAgeSec).toBe(360 * 60);

    for (const age of [maxAgeSec, maxAgeSec + 1]) {
      vi.mocked(getCache).mockResolvedValue({
        updatedAt: nowSec - age,
        value: buildDlStablecoinPoolsCache([makeDlYieldPool({ pool: "cached" })], nowSec - age),
      });
      vi.mocked(fetchJsonWithRetry).mockResolvedValue({
        response: new Response(), body: { data: completeDlYieldFeed([makeDlYieldPool({ pool: "direct" })]) },
      });
      const result = await loadDlStablecoinPools({} as D1Database);
      expect(result.pools.map((pool) => pool.pool)).toEqual([age === maxAgeSec ? "cached" : "direct"]);
      expect(fetchJsonWithRetry).toHaveBeenCalledTimes(age === maxAgeSec ? 0 : 1);
    }
    expect(recordOutcome).toHaveBeenCalledWith(expect.anything(), expect.anything(), true, { fence: { kind: "closed-era" } });
  });

  it("rejects and counts pools above the APY envelope", async () => {
    const value = buildDlStablecoinPoolsCache([
      makeDlYieldPool({ pool: "plausible", apy: 8, apyBase: 8 }),
      makeDlYieldPool({ pool: "absurd", apy: 1000, apyBase: 1000 }),
    ], nowSec - 60);
    vi.mocked(getCache).mockResolvedValue({ updatedAt: nowSec - 60, value });
    expect((await loadDlStablecoinPools({} as D1Database)).pools.map((p) => p.pool)).toEqual(["plausible"]);
    const parsed = parseDlStablecoinPoolsCache(value, nowSec);
    expect([parsed?.pools.map((p) => p.pool), parsed?.envelopeRejectedCount]).toEqual([["plausible"], 1]);
  });

  it.each(["dex-cache", "direct-fetch"].flatMap(mode => [false, true].map(reverse => ({ mode, reverse }))))(
    "quarantines mixed-case UUIDs and malformed pins via $mode (reverse=$reverse)",
    async ({ mode, reverse }) => {
      const pinnedPool = YIELD_POOL_MAP["susde-ethena"]!;
      // The DEX producer keeps a relevant row whose symbol is missing (and TVL
      // null) and an identifiable row without `exposure`; either ingestion path
      // then rejects both with their ids named.
      const { symbol: _symbol, ...malformed } = makeDlYieldPool({ pool: pinnedPool.toUpperCase(), stablecoin: false });
      const { exposure: _exposure, ...noExposure } = makeDlYieldPool({ pool: "no-exposure" });
      const valid = makeDlYieldPool({ pool: "valid" });
      const conflict = "cafebabe-abcd-4000-8000-123456789abc";
      const aave = makeDlYieldPool({ pool: conflict, symbol: "USDC", project: "aave-v3" });
      const pair = [aave, { ...aave, pool: conflict.toUpperCase(), symbol: "ETH", project: "unknown", stablecoin: false }];
      const rows = [valid, { ...valid }, { ...malformed, tvlUsd: null }, noExposure, { symbol: "anonymous" },
        ...(reverse ? pair.reverse() : pair)];
      if (mode === "dex-cache") {
        const data = rows.filter(createDlStablecoinPoolsCacheRowPredicate());
        vi.mocked(getCache).mockResolvedValue({ value: JSON.stringify({ updatedAt: nowSec, data }), updatedAt: nowSec });
      } else {
        vi.mocked(fetchJsonWithRetry).mockResolvedValue({ response: new Response(), body: { data: completeDlYieldFeed(rows) } });
      }

      const result = await loadDlStablecoinPools({} as D1Database);
      expect(result.meta.mode).toBe(mode);
      expect(result.pools.map((pool) => pool.pool)).toEqual(["valid"]);
      expect(result).toMatchObject({ rejectedPoolIds: [pinnedPool, "no-exposure", conflict], envelopeRejectedCount: 0, envelopeRejectedPoolIds: [] });
      const pins = identifyDeadCuratedPins(result.pools, { unavailablePoolIds: new Set(result.rejectedPoolIds) });
      expect(pins.some((pin) => pin.missingPoolIds.includes(pinnedPool))).toBe(false);
    },
  );

  it("recovers malformed and irrelevant-only caches through direct fetch", async () => {
    for (const [value, fallbackMode] of [
      ["{", "cache-parse-failed"],
      [buildDlStablecoinPoolsCache([makeDlYieldPool({ symbol: "ETH", stablecoin: false, exposure: "multi" })], nowSec), "cache-no-relevant-pools"],
    ]) {
      vi.mocked(getCache).mockResolvedValue({ value, updatedAt: nowSec });
      vi.mocked(fetchJsonWithRetry).mockResolvedValue({
        response: new Response(), body: { data: completeDlYieldFeed([makeDlYieldPool({ pool: "recovered" })]) },
      });
      const result = await loadDlStablecoinPools({} as D1Database);
      expect(result.pools.map((pool) => pool.pool)).toEqual(["recovered"]);
      expect(result.meta).toMatchObject({ mode: "direct-fetch", fallbackMode, ageSeconds: 0, poolCount: 1 });
    }
  });

  it("does not fetch or record an outcome while the circuit is open", async () => {
    vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
    expect(await loadDlStablecoinPools({} as D1Database)).toMatchObject({
      pools: [], meta: { mode: "unavailable", fallbackMode: "circuit-open" },
    });
    expect(fetchJsonWithRetry).not.toHaveBeenCalled();
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("distinguishes invalid and empty successful payloads", async () => {
    for (const [body, fallbackMode] of [
      [{ data: {} }, "direct-fetch-invalid-payload"],
      [{ data: [] }, "direct-fetch-empty"],
    ] as const) {
      vi.mocked(fetchJsonWithRetry).mockResolvedValue({ response: new Response(), body });
      expect(await loadDlStablecoinPools({} as D1Database)).toMatchObject({
        pools: [], meta: { mode: "unavailable", fallbackMode, poolCount: 0 },
      });
    }
    expect(vi.mocked(recordOutcome).mock.calls.map((call) => call[2])).toEqual([false, false]);
  });

  it("distinguishes HTTP failure from transport rejection", async () => {
    vi.mocked(getCache).mockResolvedValue({ value: JSON.stringify({ data: [makeDlYieldPool()] }), updatedAt: nowSec });
    vi.mocked(fetchJsonWithRetry).mockResolvedValueOnce({ response: new Response(null, { status: 503 }), body: {} });
    expect((await loadDlStablecoinPools({} as D1Database)).meta).toMatchObject({
      fallbackMode: "direct-fetch-failed", updatedAt: null, ageSeconds: null,
    });
    vi.mocked(fetchJsonWithRetry).mockRejectedValueOnce(new Error("offline"));
    expect((await loadDlStablecoinPools({} as D1Database)).meta.fallbackMode).toBe("direct-fetch-exception");
    expect(vi.mocked(recordOutcome).mock.calls.map((call) => call[2])).toEqual([false, false]);
  });
});
