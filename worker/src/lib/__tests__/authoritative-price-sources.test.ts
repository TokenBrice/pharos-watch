import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  asset,
  fetchEvmBlockNumberMock,
  fetchEvmCallHexAtBlockMock as callAtBlockMock,
  fetchLiveOverrides,
  freshParent,
  makeCircuitCacheRow,
  makeOpenProtocolRedeemCircuitDb,
  resetAuthoritativePriceSourceMocks,
  unpricedChild,
} from "./authoritative-price-sources.test-support";

const kavaFetchLivePriceMock = vi.fn();

vi.mock("../authoritative-price-sources/kava-pricefeed", async (importOriginal) => {
  const actual = await importOriginal<typeof KavaPricefeedModule>();
  return {
    ...actual,
    kavaUsdxPricefeedProvider: {
      ...actual.kavaUsdxPricefeedProvider,
      fetchLivePrice: (...args: unknown[]) => kavaFetchLivePriceMock(...args),
    },
  };
});

import {
  AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS,
  type AuthoritativeLivePriceCandidate,
  createAuthoritativeLivePriceOverrideStats as createStats,
  hasAuthoritativePriceRoute,
  prioritizeAuthoritativeLivePriceCandidates,
  usesVaultRateLedger,
} from "../authoritative-price-sources";
import {
  AUTHORITATIVE_MAX_BLOCK_AGE_SEC,
  CACHED_VAULT_RATE_MAX_AGE_SEC,
  CACHED_VAULT_RATE_SOURCE,
  ERC4626_NAV_MAX_RATIO,
  ERC4626_NAV_MIN_RATIO,
  ETHEREUM_CHAIN,
  MAX_AUTHORITATIVE_ASSET_ATTEMPTS,
  PROTOCOL_REDEEM_SOURCE,
  USDC_CIRCLE_ID,
  VAULT_RATE_LEDGER_UNREADABLE,
} from "../authoritative-price-sources/constants";
import {
  hasAuthoritativePriceRoute as leafHasAuthoritativePriceRoute,
  usesVaultRateLedger as leafUsesVaultRateLedger,
} from "../authoritative-price-sources/route-capabilities";
import { WORKER_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { m0ExtensionProvider } from "../authoritative-price-sources/m0-extension";
import { lorenzoUnitNavProvider } from "../authoritative-price-sources/lorenzo-nav";
import { applyProtocolPriceOverrides, createValidationContextResolver } from "../../cron/sync-stablecoins/pricing";
import type { PeggedAsset } from "../pegged-asset";
import { CIRCUIT_SOURCE } from "../constants";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  encodeUint256,
  VALIDATED_LIVE_PRICE_NO_QUOTE,
  type PriceSourceProvider,
} from "../authoritative-price-sources/helpers";
import type * as KavaPricefeedModule from "../authoritative-price-sources/kava-pricefeed";

const QUOTE_HEX =
  "0x000000000000000000000000000000000000000000000000000000e8d435370b0000000000000000000000000000000000000000000000000000000000000000";
const IUSD_QUOTE_HEX = "0x00000000000000000000000000000000000000000000000000000000000f4240";

type LivePriceProvider = PriceSourceProvider & {
  fetchLivePrice: NonNullable<PriceSourceProvider["fetchLivePrice"]>;
};

const nowSec = () => Math.floor(Date.now() / 1_000);

const cusdCap = () => asset("cusd-cap", { circulating: { peggedUSD: 114_000_000 } });
const pythUsdc = () => freshParent("usdc-circle", 1, "coingecko+pyth");
const overrideOnlyCohort = () => [
  unpricedChild("cusd-cap"), unpricedChild("iusd-infinifi"), unpricedChild("susdc-spark"),
  unpricedChild("steakusdc-steakhouse"), unpricedChild("bbqusdc-steakhouse"),
  freshParent("usdc-circle", 1, "protocol-redeem", { nowSec: nowSec() }),
];
const silenceWarnings = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

function makePriorityProvider(livePriority?: number, liveCircuitSource?: string): LivePriceProvider {
  const baseProvider: LivePriceProvider = {
    source: "protocol-redeem", matches: () => true, fetchLivePrice: async () => null,
    ...(liveCircuitSource ? { liveCircuitSource } : {}),
  };
  return livePriority == null ? baseProvider : { ...baseProvider, livePriority };
}

function makePriorityCandidate(
  id: string,
  price: number | null,
  livePriority: number | undefined,
  originalIndex: number,
  overrides: Partial<AuthoritativeLivePriceCandidate> = {},
): AuthoritativeLivePriceCandidate {
  const hasPositivePrice = typeof price === "number" && Number.isFinite(price) && price > 0;
  return {
    asset: asset(id, { price, ...(hasPositivePrice ? { priceSource: "coingecko", priceObservedAt: 1_800_000_000 } : {}) }),
    provider: makePriorityProvider(livePriority),
    originalIndex,
    previousMissingGenerations: 0,
    alertEligibleMissing: false,
    ...overrides,
  };
}

const emptyCircuitDb = (source: string) =>
  mockD1([makeCircuitCacheRow(source, { record: null })], { assertMatchesUsed: true });

const circuitWrites = (db: ReturnType<typeof mockD1>, source: string) =>
  db.getHistory().filter((entry) => entry.sql.includes("INSERT INTO cache") && entry.binds[0] === `circuit:${source}`);

const lastCircuitRecord = (db: ReturnType<typeof mockD1>, source: string) => {
  const write = circuitWrites(db, source)[0];
  return JSON.parse(String(write?.binds[1]));
};

const abortableHang = (_chain: string, _to: string, _data: string, _block: number | "latest", options?: { signal?: AbortSignal }) =>
  new Promise<never>((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
  });

function hangEvmCallsUntilAbort(): void {
  callAtBlockMock.mockImplementation(abortableHang);
}

function spyAbortTimeout() {
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds);
    return controller.signal;
  });
}

describe("authoritative-price-sources", () => {
  beforeEach(() => {
    resetAuthoritativePriceSourceMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not enqueue a missing-only STBT fallback over a usable incumbent price", async () => {
    const stats = createStats();
    const overrides = await fetchLiveOverrides([freshParent("stbt-matrixdock", 0.99, "coingecko", { nowSec: nowSec() })], { stats });
    expect(overrides.size).toBe(0);
    expect(stats).toMatchObject({ candidateCount: 0, attemptedCount: 0, assetAttempts: [] });
    expect(callAtBlockMock).not.toHaveBeenCalled();
  });

  it("enqueues a missing-only STBT fallback when a numeric incumbent lacks publishable provenance", async () => {
    const stats = createStats();
    const db = emptyCircuitDb(CIRCUIT_SOURCE.STBT_CURVE_POOL);
    const addressWord = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
    const uintWord = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
    callAtBlockMock
      .mockResolvedValueOnce(addressWord("0x530824da86689c9c17cdc2871ff29b058345b44a"))
      .mockResolvedValueOnce(addressWord("0x6c3f90f043a72fa612cbac8115ee7e52bde6e490"))
      .mockResolvedValueOnce(uintWord(22_000n * 10n ** 18n))
      .mockResolvedValueOnce(uintWord(999n * 10n ** 18n))
      .mockResolvedValueOnce(uintWord(994_390n))
      .mockResolvedValueOnce(uintWord(9_941_196n));
    const overrides = await fetchLiveOverrides([
      asset("stbt-matrixdock", { price: 0.99 }),
      freshParent("usdc-circle", 1, "coingecko", { nowSec: nowSec() }),
    ], { db, stats });

    expect(overrides.size).toBe(0);
    expect(stats).toMatchObject({ candidateCount: 1, attemptedCount: 1, emptyCount: 1 });
    expect(stats.assetAttempts).toEqual([expect.objectContaining({ assetId: "stbt-matrixdock", state: "attempted", result: "empty" })]);
    expect(fetchEvmBlockNumberMock).toHaveBeenCalledTimes(1);
    expect(circuitWrites(db, CIRCUIT_SOURCE.STBT_CURVE_POOL)).toHaveLength(0);
  });

  it("still records thrown STBT pool requests as circuit failures", async () => {
    fetchEvmBlockNumberMock.mockRejectedValue(new Error("rpc down"));
    const db = emptyCircuitDb(CIRCUIT_SOURCE.STBT_CURVE_POOL);
    const stats = createStats();
    const overrides = await fetchLiveOverrides([
      unpricedChild("stbt-matrixdock"),
      freshParent("usdc-circle", 1, "coingecko", { nowSec: nowSec() }),
    ], { db, stats });

    expect(overrides.size).toBe(0);
    expect(stats).toMatchObject({ attemptedCount: 1, failedCount: 1 });
    expect(lastCircuitRecord(db, CIRCUIT_SOURCE.STBT_CURVE_POOL)).toMatchObject({ consecutiveFailures: 1 });
  });

  it("excludes frozen assets before authoritative candidate accounting and still processes active assets", async () => {
    callAtBlockMock.mockResolvedValue(QUOTE_HEX);
    const stats = createStats();
    const overrides = await fetchLiveOverrides([
      asset("usx-dforce", { circulating: { peggedUSD: 1_000_000 } }),
      cusdCap(),
      pythUsdc(),
    ], { stats });

    expect(overrides.has("usx-dforce")).toBe(false);
    expect(overrides.get("cusd-cap")).toMatchObject({ price: 0.99999266, source: "protocol-redeem" });
    expect(stats).toMatchObject({
      candidateCount: 1, attemptedCount: 1, successCount: 1, failedCount: 0, emptyCount: 0,
      skippedCircuitOpen: 0, skippedBudget: 0, timedOut: false,
    });
    expect(stats.assetAttempts).toEqual([expect.objectContaining({ assetId: "cusd-cap", state: "attempted", result: "resolved" })]);
    expect(callAtBlockMock).toHaveBeenCalledTimes(1);
    expect(callAtBlockMock).toHaveBeenCalledWith(
      "ethereum", "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc", expect.stringMatching(/^0xb7c4a6bf/), "latest", expect.any(Object),
    );
  });

  it("returns a live cUSD override from the authoritative redemption quote", async () => {
    callAtBlockMock.mockResolvedValue(QUOTE_HEX);
    const stats = createStats();
    const overrides = await fetchLiveOverrides([
      cusdCap(),
      asset("usdt-tether", { circulating: { peggedUSD: 100_000_000_000 } }),
      pythUsdc(),
    ], { stats });

    expect(callAtBlockMock).toHaveBeenCalledTimes(1);
    expect(callAtBlockMock).toHaveBeenCalledWith(
      "ethereum", "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc", expect.stringMatching(/^0xb7c4a6bf/), "latest",
      expect.objectContaining({ extraRpcUrls: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"] }),
    );
    expect(overrides.get("cusd-cap")).toMatchObject({ price: 0.99999266, source: "protocol-redeem", confidence: "high" });
    expect(overrides.has("usdt-tether")).toBe(false);
    expect(stats.assetAttempts).toEqual([expect.objectContaining({
      assetId: "cusd-cap", adapter: "protocol-redeem", source: "protocol-redeem", chain: "ethereum",
      target: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc", state: "attempted", result: "resolved", replaySafe: true,
    })]);
  });

  it("skips live RPC protocol-redeem overrides while the grouped circuit is open", async () => {
    const db = makeOpenProtocolRedeemCircuitDb(nowSec());
    const stats = createStats();
    const overrides = await fetchLiveOverrides([cusdCap()], { db, stats });

    expect(overrides.size).toBe(0);
    expect(callAtBlockMock).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ candidateCount: 1, attemptedCount: 0, skippedCircuitOpen: 1 });
    expect(stats.assetAttempts).toEqual([expect.objectContaining({
      assetId: "cusd-cap", state: "skipped", skipReason: "circuit-open", rejectionClass: "blocked",
    })]);
  });

  it("reuses an open grouped circuit decision within one live override run", async () => {
    const db = makeOpenProtocolRedeemCircuitDb(nowSec());
    const stats = createStats();
    const overrides = await fetchLiveOverrides([
      cusdCap(),
      asset("iusd-infinifi", { circulating: { peggedUSD: 180_000_000 } }),
    ], { db, stats });

    expect(overrides.size).toBe(0);
    expect(callAtBlockMock).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ candidateCount: 2, attemptedCount: 0, skippedCircuitOpen: 2 });
    const circuitReads = db.getHistory().filter(
      (entry) => entry.sql.includes("SELECT value, updated_at FROM cache WHERE key = ?")
        && entry.binds[0] === `circuit:${CIRCUIT_SOURCE.PROTOCOL_REDEEM}`,
    );
    expect(circuitReads).toHaveLength(1);
  });

  it.each([[true, true], [true, false], [false, true]])("records one grouped outcome without starving later vaults (success=%s, ledger=%s)", async (lastSucceeds, readable) => {
    const now = nowSec();
    callAtBlockMock.mockImplementation(async (_chain, target) => {
      if (lastSucceeds && target.toLowerCase() === "0xe1753f2e00940cc31213dd92013cf019dfe4ca1d") return `0x${encodeUint256(10n ** 18n)}`;
      throw new Error("target unavailable");
    });
    const db = mockD1([makeCircuitCacheRow(CIRCUIT_SOURCE.PROTOCOL_REDEEM),
      ...(readable ? [{ match: "FROM authoritative_vault_rates", rows: [] }] : [])], { assertMatchesUsed: true });
    const stats = createStats();
    const overrides = await fetchLiveOverrides([
      ...["usde-ethena", "usds-sky", "aid-gaib", "gho-aave"].map((id) => freshParent(id, 1, "protocol-redeem", { nowSec: now })),
      ...["susde-ethena", "susds-sky", "said-gaib", "sgho-aave"].map((id) => unpricedChild(id)),
    ], { db, stats });
    expect(stats.attemptedCount).toBe(4);
    expect(stats.skippedCircuitOpen).toBe(0);
    expect(overrides.has("sgho-aave")).toBe(lastSucceeds && readable);
    const writes = circuitWrites(db, CIRCUIT_SOURCE.PROTOCOL_REDEEM);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0].binds[1]))).toMatchObject({ state: "closed", consecutiveFailures: lastSucceeds ? 0 : 1 });
  });

  it.each([
    [
      "records null live RPC protocol-redeem overrides as grouped circuit failures",
      () => callAtBlockMock.mockResolvedValue(null),
      () => [cusdCap(), pythUsdc()],
      { candidateCount: 1, attemptedCount: 1, emptyCount: 1 },
    ],
    [
      "records thrown live RPC protocol-redeem overrides as grouped circuit failures",
      () => callAtBlockMock.mockRejectedValue(new Error("rpc down")),
      () => [cusdCap(), pythUsdc()],
      { candidateCount: 1, attemptedCount: 1, failedCount: 1 },
    ],
    [
      "records parent-derived live RPC nulls as grouped protocol-redeem failures",
      () => callAtBlockMock.mockResolvedValue(null),
      () => [
        asset("susdc-spark", { circulating: { peggedUSD: 100_000_000 } }),
        freshParent("usdc-circle", 1, "protocol-redeem", { nowSec: nowSec(), priceConfidence: "single-source", priceObservedAtMode: "local_fetch" }),
      ],
      { candidateCount: 1, attemptedCount: 1, failedCount: 1 },
    ],
  ])("%s", async (_label, setupMock, makeAssets, expectedStats) => {
    setupMock();
    silenceWarnings();
    const db = emptyCircuitDb(CIRCUIT_SOURCE.PROTOCOL_REDEEM);
    const stats = createStats();
    const overrides = await fetchLiveOverrides(makeAssets(), { db, stats });

    expect(overrides.size).toBe(0);
    expect(stats).toMatchObject(expectedStats);
    expect(lastCircuitRecord(db, CIRCUIT_SOURCE.PROTOCOL_REDEEM)).toMatchObject({ consecutiveFailures: 1 });
  });

  it.each([
    ["heals the asset-scoped circuit after a validated no-quote result without publishing a price", "no-quote"],
    ["records a dedicated circuit success when the asset-scoped provider publishes an override", "quote"],
  ] as const)("%s", async (_label, mode) => {
    kavaFetchLivePriceMock.mockReset().mockResolvedValue(
      mode === "no-quote"
        ? VALIDATED_LIVE_PRICE_NO_QUOTE
        : { price: 0.66, source: "kava-pricefeed", confidence: "high", observedAt: nowSec() },
    );
    const db = emptyCircuitDb(CIRCUIT_SOURCE.KAVA_PRICEFEED);
    const stats = createStats();
    const overrides = await fetchLiveOverrides([unpricedChild("usdx-kava")], { db, stats });

    if (mode === "no-quote") {
      expect(overrides.size).toBe(0);
      expect(stats).toMatchObject({ candidateCount: 1, attemptedCount: 1, emptyCount: 1 });
    } else {
      expect(overrides.get("usdx-kava")).toMatchObject({ price: 0.66, source: "kava-pricefeed", confidence: "high" });
    }
    expect(lastCircuitRecord(db, CIRCUIT_SOURCE.KAVA_PRICEFEED)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("allows the serial Kava quote to finish beyond the old three-second deadline", async () => {
    vi.useFakeTimers();
    kavaFetchLivePriceMock.mockImplementation(async (_asset, _context, signal: AbortSignal) => {
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      signal.throwIfAborted();
      return { price: 0.66, source: "kava-pricefeed", confidence: "high", observedAt: nowSec() };
    });
    const pending = fetchLiveOverrides([unpricedChild("usdx-kava")]);
    await vi.advanceTimersByTimeAsync(4_001);
    expect((await pending).get("usdx-kava")?.price).toBe(0.66);
  });

  it("prioritizes every missing price before already-priced override candidates", () => {
    const prioritized = prioritizeAuthoritativeLivePriceCandidates([
      makePriorityCandidate("rpc-priced", 1, undefined, 0),
      makePriorityCandidate("rpc-missing-a", null, undefined, 1),
      makePriorityCandidate("local-priced", 1, 0, 2),
      makePriorityCandidate("local-missing", null, 0, 3),
      makePriorityCandidate("rpc-missing-b", null, undefined, 4),
    ]);
    expect(prioritized.map((entry) => entry.asset.id)).toEqual([
      "local-missing", "rpc-missing-a", "rpc-missing-b", "local-priced", "rpc-priced",
    ]);
  });

  it("treats positive prices without source provenance as missing for authoritative scheduling", () => {
    const prioritized = prioritizeAuthoritativeLivePriceCandidates([
      makePriorityCandidate("priced-refresh", 1, 1, 0),
      makePriorityCandidate("numeric-without-source", 1, 1, 1, { asset: asset("numeric-without-source", { price: 1 }) }),
    ]);
    expect(prioritized.map((entry) => entry.asset.id)).toEqual(["numeric-without-source", "priced-refresh"]);
  });

  it("gives Lorenzo contract-NAV tier-1 priority and treats incumbent market quotes as unpriced", () => {
    expect(lorenzoUnitNavProvider.livePriority).toBe(1);
    const lorenzoWithMarket = makePriorityCandidate("susd1plus-lorenzo", 1.009, 1, 1, {
      asset: freshParent("susd1plus-lorenzo", 1.009, "coingecko", { observedAt: 1_800_000_000 }),
      provider: lorenzoUnitNavProvider as LivePriceProvider,
    });
    const pricedTier1 = makePriorityCandidate("priced-tier1", 1, 1, 0, {
      asset: freshParent("priced-tier1", 1, "coingecko", { observedAt: 1_800_000_000 }),
      provider: makePriorityProvider(1, CIRCUIT_SOURCE.PROTOCOL_REDEEM),
    });
    const missingTier10 = makePriorityCandidate("missing-tier10", null, 10, 2, {
      asset: unpricedChild("missing-tier10"),
      provider: makePriorityProvider(10, CIRCUIT_SOURCE.PROTOCOL_REDEEM),
    });
    expect(prioritizeAuthoritativeLivePriceCandidates([pricedTier1, lorenzoWithMarket, missingTier10]).map((e) => e.asset.id))
      .toEqual(["susd1plus-lorenzo", "missing-tier10", "priced-tier1"]);

    const lorenzoWithNav = makePriorityCandidate("susd1plus-lorenzo", 1.035, 1, 1, {
      asset: freshParent("susd1plus-lorenzo", 1.035, "protocol-redeem", { observedAt: 1_800_000_000 }),
      provider: lorenzoUnitNavProvider as LivePriceProvider,
    });
    expect(prioritizeAuthoritativeLivePriceCandidates([pricedTier1, lorenzoWithNav, missingTier10]).map((e) => e.asset.id))
      .toEqual(["missing-tier10", "priced-tier1", "susd1plus-lorenzo"]);
  });

  it.each([
    ["exhausts cheaper provider tiers before starting slower providers", 10, ["first-0", "first-1", "first-2", "second-0"]],
    ["round-robins provider families within the same priority tier", 1, ["first-0", "second-0", "first-1", "first-2"]],
  ] as const)("%s", (_title, secondPriority, expectedOrder) => {
    const firstProvider = makePriorityProvider(1);
    const secondProvider = makePriorityProvider(secondPriority);
    const candidates: AuthoritativeLivePriceCandidate[] = [
      ...[0, 1, 2].map((i) => makePriorityCandidate(`first-${i}`, null, 1, i, { asset: unpricedChild(`first-${i}`), provider: firstProvider })),
      makePriorityCandidate("second-0", null, secondPriority, 3, { asset: unpricedChild("second-0"), provider: secondProvider }),
    ];
    expect(prioritizeAuthoritativeLivePriceCandidates(candidates).map((entry) => entry.asset.id)).toEqual(expectedOrder);
  });

  it.each([
    ["prioritizes circuit-backed probes ahead of ordinary candidates", "ordinary-missing", 0, false, ["circuit-missing", "ordinary-missing", "circuit-priced"]],
    ["runs alert-eligible missing candidates before non-alert circuit-backed probes", "ordinary-alert-missing", 1, true, ["ordinary-alert-missing", "circuit-missing", "circuit-priced"]],
  ] as const)("%s", (_title, ordinaryId, previousMissingGenerations, alertEligibleMissing, expectedOrder) => {
    const ordinaryProvider = makePriorityProvider(0);
    const circuitProvider = makePriorityProvider(10, "fixture-circuit");
    const candidates: AuthoritativeLivePriceCandidate[] = [
      makePriorityCandidate(ordinaryId, null, 0, 0, { asset: unpricedChild(ordinaryId), provider: ordinaryProvider, previousMissingGenerations, alertEligibleMissing }),
      makePriorityCandidate("circuit-missing", null, 10, 1, { asset: unpricedChild("circuit-missing"), provider: circuitProvider }),
      makePriorityCandidate("circuit-priced", 1, 10, 2, { asset: freshParent("circuit-priced", 1, "coingecko", { observedAt: 1_800_000_000 }), provider: circuitProvider }),
    ];
    expect(prioritizeAuthoritativeLivePriceCandidates(candidates).map((entry) => entry.asset.id)).toEqual(expectedOrder);
  });

  it("stops live RPC protocol-redeem overrides when the wall-clock budget expires", async () => {
    hangEvmCallsUntilAbort();
    const stats = createStats(1);
    const overrides = await fetchLiveOverrides(
      [cusdCap(), pythUsdc()],
      { wallClockBudgetMs: 1, stats },
    );

    expect(overrides.size).toBe(0);
    expect(stats).toMatchObject({ candidateCount: 1, attemptedCount: 1, failedCount: 1, timedOut: true });
    expect(stats.assetAttempts).toEqual([expect.objectContaining({
      assetId: "cusd-cap", state: "attempted", result: "failed", rejectionClass: "timeout",
    })]);
  });

  it("aborts pending overrides at ten seconds by default and leaves later candidates unattempted", async () => {
    vi.useFakeTimers();
    spyAbortTimeout();
    silenceWarnings();
    hangEvmCallsUntilAbort();
    const stats = createStats();
    let settled = false;
    const run = fetchLiveOverrides(overrideOnlyCohort(), { stats, maxConcurrency: 1 }).then((result) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    expect(stats.timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((await run).size).toBe(0);
    expect(stats).toMatchObject({ timedOut: true, attemptedCount: 4, skippedBudget: 1 });
    expect(stats.assetAttempts.filter((attempt) => attempt.state === "skipped")).toEqual([
      expect.objectContaining({ skipReason: "budget", rejectionClass: "timeout" }),
    ]);
    const adapterSkips = Object.values(stats.perAdapter ?? {}).reduce((total, entry) => total + entry.skippedBudget, 0);
    expect(adapterSkips).toBe(stats.skippedBudget);
  });

  async function runTimeoutThenIusd(parentSource: string) {
    vi.useFakeTimers();
    silenceWarnings();
    callAtBlockMock.mockImplementationOnce(abortableHang).mockResolvedValueOnce(IUSD_QUOTE_HEX);
    const stats = createStats();
    const runPromise = fetchLiveOverrides([
      unpricedChild("cusd-cap", { circulating: { peggedUSD: 114_000_000 } }),
      unpricedChild("iusd-infinifi", { circulating: { peggedUSD: 180_000_000 } }),
      freshParent("usdc-circle", 1, parentSource, { nowSec: nowSec() }),
    ], { stats, wallClockBudgetMs: 10_000 });
    await vi.advanceTimersByTimeAsync(AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS);
    return { overrides: await runPromise, stats };
  }

  it("continues to the next live candidate after a single candidate timeout", async () => {
    const { overrides, stats } = await runTimeoutThenIusd("coingecko+pyth");
    expect(overrides.get("iusd-infinifi")).toMatchObject({ price: 1, source: "protocol-redeem" });
    expect(stats).toMatchObject({
      candidateCount: 2, attemptedCount: 2, successCount: 1, failedCount: 1, skippedBudget: 0, timedOut: false,
    });
    expect(stats.assetAttempts).toEqual([
      expect.objectContaining({ assetId: "cusd-cap", state: "attempted", result: "failed", rejectionClass: "timeout" }),
      expect.objectContaining({ assetId: "iusd-infinifi", state: "attempted", result: "resolved" }),
    ]);
  });

  it("reopens an actually started half-open circuit probe when the shared budget aborts it", async () => {
    hangEvmCallsUntilAbort();
    const now = nowSec();
    const db = mockD1([
      makeCircuitCacheRow(CIRCUIT_SOURCE.PROTOCOL_REDEEM, {
        record: { state: "half-open", consecutiveFailures: 3, lastFailureAt: now - 1_800, openedAt: now - 1_800 },
        updatedAt: now,
      }),
    ], { assertMatchesUsed: true });
    const stats = createStats(5);
    const overrides = await fetchLiveOverrides([
      unpricedChild("cusd-cap"), unpricedChild("iusd-infinifi"),
      freshParent("usdc-circle", 1, "protocol-redeem", { nowSec: now }),
    ], { db, wallClockBudgetMs: 5, stats, maxConcurrency: 1 });

    expect(overrides.size).toBe(0);
    expect(stats).toMatchObject({ candidateCount: 2, attemptedCount: 1, skippedBudget: 1, timedOut: true });
    expect(stats.assetAttempts).toEqual([
      expect.objectContaining({ assetId: "cusd-cap", state: "attempted", result: "failed" }),
      expect.objectContaining({ assetId: "iusd-infinifi", state: "skipped", skipReason: "budget" }),
    ]);
    const writes = circuitWrites(db, CIRCUIT_SOURCE.PROTOCOL_REDEEM);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0]?.binds[1]))).toMatchObject({ state: "open", consecutiveFailures: 4 });
  });

  it("attempts every override-only candidate inside the shared budget with bounded lanes", async () => {
    vi.useFakeTimers();
    silenceWarnings();
    hangEvmCallsUntilAbort();
    const stats = createStats();
    const run = fetchLiveOverrides(overrideOnlyCohort(), { stats });

    await vi.advanceTimersByTimeAsync(AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS - 1);
    expect(stats.attemptedCount).toBe(4);
    expect(stats.skippedBudget).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(stats.attemptedCount).toBe(5);
    await vi.advanceTimersByTimeAsync(AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS);

    expect((await run).size).toBe(0);
    expect(stats).toMatchObject({
      candidateCount: 5, attemptedCount: 5, successCount: 0, emptyCount: 0, failedCount: 5, skippedBudget: 0, timedOut: false,
    });
    expect(stats.assetAttempts).toHaveLength(5);
    expect(stats.perAdapter?.["protocol-redeem"]).toMatchObject({ attempted: 5, failed: 5, skippedBudget: 0, skippedCircuitOpen: 0 });
    expect(stats.perAdapter?.["protocol-redeem"]?.durationMs).toBeGreaterThanOrEqual(AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS);
  });

  it("keeps one slow chain route from budget-skipping the remaining override-only candidates", async () => {
    vi.useFakeTimers();
    silenceWarnings();
    spyAbortTimeout();
    const kavaOverride = { price: 0.66, source: "kava-pricefeed", confidence: "high" as const, observedAt: nowSec() };
    const gateKavaOn = (gate: Promise<typeof kavaOverride>) => {
      kavaFetchLivePriceMock.mockImplementation(async (_asset, _context, signal: AbortSignal) => {
        const aborted = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return await Promise.race([gate, aborted]);
      });
    };
    const gatedRoute = () => {
      let release!: (value: typeof kavaOverride) => void;
      const call = new Promise<typeof kavaOverride>((resolve) => { release = resolve; });
      return { call, release: () => release(kavaOverride) };
    };
    hangEvmCallsUntilAbort();
    const assets = [
      unpricedChild("usdx-kava"), unpricedChild("cusd-cap"), unpricedChild("iusd-infinifi"),
      unpricedChild("susdc-spark"), unpricedChild("steakusdc-steakhouse"),
      freshParent("usdc-circle", 1, "protocol-redeem", { nowSec: nowSec() }),
    ];

    const lanesGate = gatedRoute();
    gateKavaOn(lanesGate.call);
    const lanesStats = createStats();
    const lanesRun = fetchLiveOverrides(assets, { stats: lanesStats });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(lanesStats.attemptedCount).toBe(5);
    lanesGate.release();
    const laneOverrides = await lanesRun;

    const serialGate = gatedRoute();
    gateKavaOn(serialGate.call);
    const serialStats = createStats();
    const serialRun = fetchLiveOverrides(assets, { stats: serialStats, maxConcurrency: 1 });
    await vi.advanceTimersByTimeAsync(4_000);
    serialGate.release();
    await vi.advanceTimersByTimeAsync(6_001);
    await serialRun;

    expect(laneOverrides.get("usdx-kava")?.price).toBe(0.66);
    expect(lanesStats).toMatchObject({ candidateCount: 5, attemptedCount: 5, successCount: 1, skippedBudget: 0, timedOut: false });
    expect(serialStats).toMatchObject({ candidateCount: 5, attemptedCount: 4, successCount: 1, skippedBudget: 1, timedOut: true });
  });

  it("waits for a same-pass parent even when the child is scheduled first, without idling a lane", async () => {
    vi.useFakeTimers();
    silenceWarnings();
    const now = nowSec();
    vi.spyOn(m0ExtensionProvider, "fetchLivePrice").mockResolvedValue({
      price: 0.999812, source: "coingecko", confidence: "single-source",
      observedAt: now - 60, observedAtMode: "upstream",
      metadata: { inheritedFrom: "musd-metamask", parentReplaySafe: true },
    });
    hangEvmCallsUntilAbort();
    const stats = createStats();
    const run = fetchLiveOverrides([
      unpricedChild("wm-m0"),
      unpricedChild("cusd-cap", { circulating: { peggedUSD: 114_000_000 } }),
      unpricedChild("m-m0"),
      freshParent("musd-metamask", 0.999812, "coingecko", { nowSec: now, priceConfidence: "single-source" }),
      freshParent("usdc-circle", 1, "protocol-redeem", { nowSec: now }),
    ], { stats });

    await vi.advanceTimersByTimeAsync(0);
    expect(stats.attemptedCount).toBe(3);
    await vi.advanceTimersByTimeAsync(AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS);
    const overrides = await run;

    expect(overrides.get("m-m0")).toMatchObject({ price: 0.999812, metadata: { inheritedFrom: "musd-metamask" } });
    expect(overrides.get("wm-m0")).toMatchObject({ price: 0.999812, metadata: { inheritedFrom: "m-m0" } });
    expect(stats).toMatchObject({ candidateCount: 3, attemptedCount: 3, successCount: 2, failedCount: 1, skippedBudget: 0, timedOut: false });
  });

  it("keeps every attempted candidate accounted for exactly once", async () => {
    const { overrides, stats } = await runTimeoutThenIusd("protocol-redeem");
    expect(overrides.size).toBe(1);
    expect(stats.attemptedCount).toBe(stats.successCount + stats.emptyCount + stats.failedCount);
    expect(stats.attemptedCount + stats.skippedBudget + stats.skippedCircuitOpen).toBe(stats.candidateCount);
  });

  it.each([
    { assetFields: { id: "usdaf-asymmetry", symbol: "USDaf" }, source: "uniswap-v4-exact", ordinaryPrice: 0.988425988054, nowMs: 1_790_117_350 * 1000, observationAge: 20 },
    { assetFields: { id: "usdu-universal", symbol: "USDU" }, source: "uniswap-v3-exact", ordinaryPrice: 1.000298588359182, nowMs: 1_790_981_071 * 1000, observationAge: 20 },
  ])("keeps $source severe-downside publication guarded while admitting the fresh ordinary quote", ({
    assetFields, source, ordinaryPrice, nowMs, observationAge,
  }) => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const now = nowSec();
    const run = (price: number) => {
      const row = { ...assetFields, price: null, pegType: "peggedUSD" } as unknown as PeggedAsset;
      return applyProtocolPriceOverrides({
        assets: [row],
        overrides: new Map([[row.id, { price, source, confidence: "fallback" as const, observedAt: now - observationAge, observedAtMode: "upstream" as const }]]),
        validationContexts: createValidationContextResolver(),
        syncStartSec: now,
      });
    };
    expect(run(ordinaryPrice)).toBe(1);
    expect(run(0.2)).toBe(0);
  });

  it("keeps zero-adapter route-capabilities.ts in exact parity with AUTHORITATIVE_PRICE_PROVIDERS", () => {
    const ids = [...WORKER_TRACKED_STABLECOINS.map((coin) => coin.id), "untracked-synthetic-coin"];
    for (const id of ids) {
      expect(leafHasAuthoritativePriceRoute(id), `hasAuthoritativePriceRoute(${id})`).toBe(hasAuthoritativePriceRoute(id));
      expect(leafUsesVaultRateLedger(id), `usesVaultRateLedger(${id})`).toBe(usesVaultRateLedger(id));
    }
  });

  it("pins shared authoritative price source constants and bounds", () => {
    expect(ETHEREUM_CHAIN).toBe("ethereum");
    expect(PROTOCOL_REDEEM_SOURCE).toBe("protocol-redeem");
    expect(CACHED_VAULT_RATE_SOURCE).toBe("protocol-redeem-cached-rate");
    expect(CACHED_VAULT_RATE_MAX_AGE_SEC).toBe(86_400);
    expect(USDC_CIRCLE_ID).toBe("usdc-circle");
    expect(ERC4626_NAV_MIN_RATIO).toBeLessThan(ERC4626_NAV_MAX_RATIO);
    expect(VAULT_RATE_LEDGER_UNREADABLE).toBe("vault-rate-ledger-unreadable");
    expect(AUTHORITATIVE_MAX_BLOCK_AGE_SEC).toBe(300);
    expect(MAX_AUTHORITATIVE_ASSET_ATTEMPTS).toBeGreaterThan(0);
  });
});
