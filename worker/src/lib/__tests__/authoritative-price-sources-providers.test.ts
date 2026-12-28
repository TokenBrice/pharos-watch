import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AID_REDEEMER_REJECTION_CASES,
  asset,
  createAidRedeemerFixture,
  expectPinnedLaneTransportRejections,
  expectPostRpcAgeAndAbort,
  fetchEvmBlockNumberMock,
  fetchEvmCallHexAtBlockMock as evmCall,
  fetchEvmRpcBatchMock as evmBatch,
  freshParent,
  fetchLiveOverrides,
  makeHistoricalPriceSeries as historicalPrices,
  makeHistoricalMeta as historicalMeta,
  resetAuthoritativePriceSourceMocks as resetMocks,
  resolveClosestBlockAtOrBeforeTimestampMock as closestBlock,
  unpricedChild,
  mockWave2Batch,
  WAVE2_M0_BAD,
  WAVE2_M0_GOOD,
  WAVE2_NOW,
  WAVE2_NUSD_BAD,
  WAVE2_NUSD_GOOD,
  WAVE2_USDU_BAD,
  WAVE2_USDU_POOL,
  wave2Head,
  A7A5_UNISWAP_V2_FIXTURE as A7A5_FX,
  encodeA7a5Abi as abi,
  fetchEvmBlockHeaderMock as evmBlockHeader,
  getA7a5RuntimeCodes,
  makeA7a5ParentContext as a7a5Ctx,
  mockA7a5UniswapV2Rpc as setA7a5Rpc,
} from "./authoritative-price-sources.test-support";
import type { PeggedAsset } from "../pegged-asset";
import { a7a5UniswapV2Provider, fetchA7a5UniswapV2Price, quoteUniswapV2ExactIn } from "../authoritative-price-sources/a7a5-uniswap-v2";
import { aidUsdcRedeemerProvider, fetchAidUsdcRedeemerPrice } from "../authoritative-price-sources/aid-usdc-redeemer";
import { fetchHollarHydrationPrice as hollar, hollarHydrationStableswapProvider as hollarProvider } from "../authoritative-price-sources/hollar-hydration-stableswap";
import HX from "./fixtures/hollar-hydration-stableswap.json";
import { classifyPrimaryDepegTrust } from "@shared/lib/depeg-primary-trust";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { hasDepegAuthoritativeSource, isReplaySafePriceSource } from "@shared/lib/pricing-source-policy";
import { isPublicImpactCircuitKey } from "@shared/lib/public-health";
import { capCusdProvider } from "../authoritative-price-sources/cap-cusd";
import type { LivePriceContext } from "../authoritative-price-sources/helpers";
import { CACHED_VAULT_RATE_MAX_AGE_SEC } from "../authoritative-price-sources/helpers";
import { idleCdoTrancheProvider } from "../authoritative-price-sources/idle-cdo-tranche";
import { inheritedTrackedPriceProvider } from "../authoritative-price-sources/inherited-tracked";
import { iusdInfinifiProvider } from "../authoritative-price-sources/infinifi-iusd";
import { createProtocolRedeemProvider } from "../authoritative-price-sources/protocol-redeem-provider";
import { encodeUint256 } from "../evm-selectors";
import { createAuthoritativeLivePriceOverrideStats as overrideStats, resolveVaultNavSupplyPrice } from "../authoritative-price-sources";
import { buildPriceValidationContext } from "../price-validation";
import { validatePublishedAssetPrice } from "../price-publish-policy";
import * as extraction from "../historical-depeg-extraction";
import { lorenzoUnitNavProvider } from "../authoritative-price-sources/lorenzo-nav";
import { m0ExtensionProvider } from "../authoritative-price-sources/m0-extension";
import { nusdSynapsePoolProvider } from "../authoritative-price-sources/nusd-synapse-pool";
import { usduFinanceCurvePoolProvider } from "../authoritative-price-sources/usdu-finance-curve-pool";
import { moveusdOrcaProvider } from "../authoritative-price-sources/moveusd-orca";
import { fetchSolanaAccountBatch, fetchSolanaAccounts, SOLANA_TOKEN_PROGRAM } from "../chain-observation";
import { publicKeyBytes } from "../solana-whirlpool/program-address";
import { ORCA_WHIRLPOOL_PROGRAM_ID } from "../solana-whirlpool/whirlpool-quote";

vi.mock("viem/utils", async (original) => {
  const actual = await original<typeof import("viem/utils")>();
  return { ...actual, keccak256: (v: `0x${string}`) => /^0x[0-9a-f]{64}$/i.test(v) ? v : actual.keccak256(v) };
});

vi.mock("../chain-observation", async (original) => ({
  ...await original<typeof import("../chain-observation")>(), fetchSolanaAccountBatch: vi.fn(), fetchSolanaAccounts: vi.fn(),
}));

describe("MOVEUSD reviewed Orca mark", () => {
  const read = vi.mocked(fetchSolanaAccounts);
  const quote = vi.mocked(fetchSolanaAccountBatch);
  const id = "moveusd-cfx";
  let bank: Awaited<ReturnType<typeof fetchSolanaAccounts>>;
  const ticks = (p: string, s: number) => {
    const d = Buffer.alloc(9988);
    d.set([69, 97, 189, 190, 110, 7, 66, 187]);
    d.writeInt32LE(s, 8);
    d.set(publicKeyBytes(p), 9956);
    return { owner: ORCA_WHIRLPOOL_PROGRAM_ID, data: d };
  };
  beforeEach(() => {
    quote.mockReset().mockImplementation(async (addresses) => ({
      slot: 2, accounts: new Map(addresses.map((k, i) => [k, i ? ticks(addresses[0], 880 * (1 - i)) : bank.accounts.get(k)!])),
    }));
    read.mockReset().mockImplementation(async (addresses) => {
      const [pool, a, b, va, vb] = addresses;
      const data = [653, 82, 82, 165, 165].map((size) => new Uint8Array(size));
      data[0].set([63, 149, 209, 12, 225, 128, 99, 9]);
      data[0][41] = data[0][43] = 10; data[0][53] = 200; data[0][73] = 1;
      for (const [offset, address] of [[101, a], [133, va], [181, b], [213, vb]] as const) data[0].set(publicKeyBytes(address), offset);
      for (const i of [1, 2]) { data[i][44] = 6; data[i][45] = 1; }
      for (const i of [3, 4]) {
        data[i].set(publicKeyBytes(i === 3 ? a : b)); data[i].set(publicKeyBytes(pool), 32); data[i][108] = 1;
        new DataView(data[i].buffer).setBigUint64(64, 25_000_000_000n, true);
      }
      return bank ??= { accounts: new Map(addresses.map((address, i) => [address,
        { owner: i ? SOLANA_TOKEN_PROGRAM : ORCA_WHIRLPOOL_PROGRAM_ID, data: data[i] }])),
        observedBlock: { chain: "solana", number: 1, timestamp: Math.floor(Date.now() / 1000) - 5 } };
    });
    bank = undefined!;
  });
  const context = () => { const p = freshParent("usdc-circle", 1, "coingecko"); return { assetsById: new Map([[p.id, p]]) }; };
  const price = (ctx = context()) => moveusdOrcaProvider.fetchLivePrice!(unpricedChild(id), ctx);
  it("keeps the inventory floor, parent rate and original clock", async () => {
    const ctx = context();
    expect((await fetchLiveOverrides([unpricedChild(id), ...ctx.assetsById.values()])).get(id)).toMatchObject({ price: 1, source: "orca-exact", confidence: "fallback", observedAt: ctx.assetsById.get("usdc-circle")!.priceObservedAt });
    ctx.assetsById.get("usdc-circle")!.price = 1.02;
    ctx.assetsById.get("usdc-circle")!.priceObservedAtMode = "local_fetch";
    expect(await price(ctx)).toMatchObject({ price: 1.02, observedAtMode: "local_fetch" });
    expect(await moveusdOrcaProvider.fetchLivePrice!(freshParent(id, 1, "coingecko"), ctx)).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
    expect(quote).toHaveBeenCalledTimes(2);
    expect(quote).toHaveBeenLastCalledWith(expect.any(Array), expect.any(AbortSignal), ctx, bank.observedBlock.number);
  });
  it.each([[0, 0, 0], [0, 101, 0], [0, 133, 0], [0, 53, 27], [1, 44, 9], [2, 45, 0], [3, 108, 2], [4, 32, 0], [4, 66, 0]])(
    "rejects invalid identity, inventory or quote (%s/%s)", async (index, offset, value) => {
      await price();
      [...bank.accounts.values()][index]!.data[offset] = value;
      expect(await price()).toBeNull();
    });
  it.each([-900, 1, NaN])("rejects stale, future or malformed bank time (%s)", async (age) => {
    // Freeze the clock: a +1s "future" block must not age into the present on a slow runner.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await price(); bank.observedBlock.timestamp = Math.floor(Date.now() / 1000) + age;
      expect(await price()).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it("rejects a vault identity change between the two Orca reads", async () => {
    await price();
    quote.mockImplementationOnce(async ([pool]) => {
      const account = bank.accounts.get(pool)!;
      const data = account.data.slice();
      data[213] ^= 1;
      return { slot: 2, accounts: new Map([[pool, { ...account, data }]]) };
    });
    const ctx = context();
    expect(await price(ctx)).toBeNull();
    expect(ctx).toHaveProperty("lastRejectionReason", "orca-exact:pool-identity");
  });

  it("withholds on an unreadable quote, RPC failure and missing parent", async () => {
    await price();
    quote.mockRejectedValueOnce(new Error("unavailable"));
    const ctx = context();
    expect(await price(ctx)).toBeNull();
    expect(ctx).toHaveProperty("lastRejectionReason", "orca-exact:quote-unavailable");
    read.mockRejectedValueOnce(new Error("unavailable"));
    expect(await price()).toBeNull();
    expect(await price({ assetsById: new Map() })).toBeNull();
  });
  it("rechecks the parent's native freshness after RPC", async () => {
    await price();
    const ctx = context(), now = Date.now();
    Object.assign(ctx.assetsById.get("usdc-circle")!, { priceSource: "bitstamp", priceObservedAt: Math.floor(now / 1000) - 599 });
    const clock = vi.spyOn(Date, "now");
    read.mockImplementationOnce(async () => { clock.mockReturnValue(now + 2000); return bank; });
    try { expect(await price(ctx)).toBeNull(); } finally { clock.mockRestore(); }
  });
});

const historicalParent = vi.hoisted(() => vi.fn());
vi.mock("../historical-market-prices", () => ({
  fetchMarketBackfillPriceSeries: historicalParent,
}));

describe("aidUsdcRedeemerProvider", () => {
  const NOW = 1_795_531_300;
  let fx: ReturnType<typeof createAidRedeemerFixture>;
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000); resetMocks();
    fx = createAidRedeemerFixture(NOW); fx.mockHealthy();
  });
  afterEach(() => vi.useRealTimers());

  it("publishes fallback non-depeg-authoritative AID quote and blocks sAID parent upgrade", async () => {
    const res = await fetchAidUsdcRedeemerPrice(fx.context());
    expect(res).toMatchObject({
      source: "protocol-redeem", confidence: "fallback", observedAt: NOW - 45, observedAtMode: "local_fetch",
      metadata: { inheritedFrom: "usdc-circle", parentSource: "bitstamp+coingecko+kraken", parentReplaySafe: true },
    });
    expect(res!.price).toBeCloseTo(0.99985 * 0.999, 10);
    expect(evmBatch.mock.calls[1][1]).toHaveLength(23);
    expect(classifyPrimaryDepegTrust({ price: res!.price, priceSource: res!.source, priceConfidence: res!.confidence, priceObservedAt: res!.observedAt, priceObservedAtMode: res!.observedAtMode }, NOW)).toBe("confirm_required");
    expect(validatePublishedAssetPrice({ asset: { price: res!.price, priceSource: res!.source, priceConfidence: res!.confidence }, validationContext: buildPriceValidationContext({ stablecoinId: "aid-gaib" }) }).accepted).toBe(true);
    fx.mockHealthy(NOW - 90);
    expect(await fetchAidUsdcRedeemerPrice(fx.context())).toMatchObject({ observedAt: NOW - 90, observedAtMode: "upstream" });
    fx.mockHealthy();
    const stats = overrideStats();
    const overrides = await fetchLiveOverrides([unpricedChild("aid-gaib"), unpricedChild("said-gaib"), fx.context().assetsById.get("usdc-circle")!], { stats });
    expect([...overrides.keys()]).toEqual(["aid-gaib"]);
    expect(stats.assetAttempts).toContainEqual(expect.objectContaining({ assetId: "said-gaib", rejectionClass: "untrusted-parent:aid-gaib:confidence-fallback" }));
    expect(aidUsdcRedeemerProvider.liveMissingOnly).toBe(true);
    expect(aidUsdcRedeemerProvider.matches("said-gaib")).toBe(false);
    evmBatch.mockReset();
    expect(await aidUsdcRedeemerProvider.fetchLivePrice!(freshParent("aid-gaib", 1, "coingecko", { nowSec: NOW }), fx.context())).toBeNull();
    expect(evmBatch).not.toHaveBeenCalled();
  });

  it.each(AID_REDEEMER_REJECTION_CASES)("rejects AID redeemer [%s] (%s)", async (index, value, reason) => {
    fx.state[index] = value; fx.mockHealthy();
    const c = fx.context(); expect(await fetchAidUsdcRedeemerPrice(c)).toBeNull();
    expect(c.lastRejectionReason).toBe(`aid-usdc-redeemer:${reason}`);
  });

  it("rejects missing/stale parent, head/state/reorg/age failures and propagates abort", async () => {
    evmBatch.mockReset(); expect(await fetchAidUsdcRedeemerPrice(fx.context(null))).toBeNull();
    expect(await fetchAidUsdcRedeemerPrice(fx.context(freshParent("usdc-circle", 1, "coingecko+defillama", { nowSec: NOW, observedAt: NOW - 86400 })))).toBeNull();
    expect(evmBatch).not.toHaveBeenCalled();
    await expectPinnedLaneTransportRejections({ fetchPrice: fetchAidUsdcRedeemerPrice, makeContext: () => fx.context(), lanePrefix: "aid-usdc-redeemer", nowSec: NOW, hash: fx.hash, state: fx.state });
    await expectPostRpcAgeAndAbort({ fetchPrice: fetchAidUsdcRedeemerPrice, agingContext: fx.context(freshParent("usdc-circle", 1, "coingecko+defillama", { nowSec: NOW, observedAt: NOW - 890 })), healthyContext: () => fx.context(), lanePrefix: "aid-usdc-redeemer", nowSec: NOW, hash: fx.hash, state: fx.state });
  });
});

function setupUsdcParent() {
  const context = { assetsById: new Map<string, PeggedAsset>() };
  beforeEach(() => {
    resetMocks(); historicalParent.mockReset(); context.assetsById.clear();
    context.assetsById.set("usdc-circle", freshParent("usdc-circle", 1, "coingecko+pyth"));
  });
  return context;
}

describe("capCusdProvider", () => {
  const T = 1_710_000_000;
  const quote = (raw: bigint) => `0x${encodeUint256(raw)}` as const;
  const context = setupUsdcParent();
  const live = (a = asset("cusd-cap")) => capCusdProvider.fetchLivePrice!(a, context);
  const history = (prices: { timestamp: number; price: number }[], extra = {}) => {
    historicalParent.mockResolvedValue(historicalPrices(prices)); closestBlock.mockResolvedValue(22_874_100);
    return capCusdProvider.fetchHistoricalPrices!(historicalMeta("cusd-cap", "Cap", "CUSD"), { candidateTimestamps: [T], ...extra });
  };

  it.each([
    { supply: 90_000, output: 980_000_000n }, { supply: 100_000, output: 980_000_000n },
    { supply: 100_100, output: 980_980_000n }, { supply: 2_500_000, output: 24_500_000_000n },
    { supply: 99_999_900, output: 979_999_020_000n }, { supply: 100_000_000, output: 980_000_000_000n },
    { supply: 200_000_000, output: 980_000_000_000n }, { supply: undefined, output: 980_000_000_000n },
  ])("decodes a supply-sized redemption quote at supply $supply", async ({ supply, output }) => {
    evmCall.mockResolvedValue(quote(output));
    await expect(live(asset("cusd-cap", supply === undefined ? {} : { circulating: { peggedUSD: supply } })))
      .resolves.toMatchObject({ price: 0.98, source: "protocol-redeem", confidence: "high" });
  });

  it("sizes historical redemption from the nearest historical supply, not the current maximum", async () => {
    const nearestSupply = vi.spyOn(extraction, "findNearestSupply");
    const supplySnapshots = [{ ts: T - 1_000, supply: 5_000_000 }, { ts: T + 100, supply: 200_000 }];
    evmCall.mockResolvedValue(quote(1_960_000_000n));
    await expect(history([{ timestamp: T, price: 1 }], { supplySnapshots })).resolves.toEqual([{ timestamp: T, price: 0.98 }]);
    expect(nearestSupply).toHaveBeenCalledWith(supplySnapshots, T);
    nearestSupply.mockRestore();
  });

  it.each([null, "0x", `0x${"0".repeat(64)}`, `0x${"z".repeat(64)}`])("does not publish an unavailable, zero or malformed redemption quote (%s)", async (result) => {
    evmCall.mockResolvedValue(result);
    await expect(live()).resolves.toBeNull();
  });

  it("propagates an RPC failure rather than substituting a par price", async () => {
    const error = new Error("redemption RPC unavailable");
    evmCall.mockRejectedValue(error);
    await expect(live()).rejects.toBe(error);
  });

  it.each([0.90, 1.02])("converts the USDC settlement ratio at the actual parent USD rate %s", async (parentPrice) => {
    context.assetsById.set("usdc-circle", freshParent("usdc-circle", parentPrice, "coingecko+pyth"));
    evmCall.mockResolvedValue(quote(1_000_000_000_000n));
    await expect(live()).resolves.toMatchObject({ price: parentPrice, source: "protocol-redeem", metadata: { inheritedFrom: "usdc-circle" } });
  });

  it.each(["missing", "stale", "untrusted"])("fails closed for a %s USDC parent", async (kind) => {
    const nowSec = Math.floor(Date.now() / 1000);
    context.assetsById.clear();
    if (kind !== "missing") context.assetsById.set("usdc-circle", freshParent("usdc-circle", 0.9,
      kind === "untrusted" ? "cached" : "coingecko+pyth", { nowSec, observedAt: nowSec - (kind === "stale" ? 86400 : 60) }));
    await expect(live()).resolves.toBeNull();
    expect(evmCall).not.toHaveBeenCalled();
  });

  it("waits for a same-run USDC parent producer before reading the child quote", async () => {
    const events: string[] = [];
    const matches = vi.spyOn(inheritedTrackedPriceProvider, "matches").mockImplementation((id) => id === "usdc-circle");
    const fetch = vi.spyOn(inheritedTrackedPriceProvider, "fetchLivePrice").mockImplementation(async () => {
      await Promise.resolve();
      events.push("parent");
      return { price: 0.9, source: "protocol-redeem", confidence: "high", observedAt: Math.floor(Date.now() / 1000), observedAtMode: "upstream" };
    });
    evmCall.mockImplementation(async () => { events.push("child"); return quote(1_000_000_000_000n); });
    try {
      expect((await fetchLiveOverrides([asset("cusd-cap"), asset("usdc-circle")])).get("cusd-cap")?.price).toBe(0.9);
      expect(events).toEqual(["parent", "child"]);
    } finally { matches.mockRestore(); fetch.mockRestore(); }
  });

  it.each([0.90, 1.02])("uses timestamp-aligned historical USDC/USD %s rather than par", async (parentPrice) => {
    evmCall.mockResolvedValue(quote(1_000_000_000_000n));
    await expect(history([{ timestamp: T, price: parentPrice }])).resolves.toEqual([{ timestamp: T, price: parentPrice }]);
  });

  it.each([[[]], [[{ timestamp: T - 3601, price: 0.9 }]], [[{ timestamp: T + 1, price: 0.9 }]]])("fails closed without aligned historical parent observations: %j", async (prices) => {
    await expect(history(prices)).resolves.toBeNull();
    expect(evmCall).not.toHaveBeenCalled();
  });
});

describe("iusdInfinifiProvider", () => {
  const context = setupUsdcParent();
  const live = (a = asset("iusd-infinifi")) => iusdInfinifiProvider.fetchLivePrice!(a, context);

  it("converts six-decimal USDC settlement for an eighteen-decimal receipt into the live USD quote", async () => {
    evmCall.mockResolvedValue(`0x${encodeUint256(973_456n)}`);
    await expect(live(asset("iusd-infinifi", { circulating: { peggedUSD: 180_000_000 } })))
      .resolves.toMatchObject({ price: 0.973456, source: "protocol-redeem", confidence: "high" });
  });

  it("publishes different historical receipt conversion rates at their requested blocks", async () => {
    const [first, second] = [1_710_000_000, 1_710_003_600];
    closestBlock.mockImplementation(async (_chain, timestamp) => timestamp === first ? 22_874_100 : 22_874_400);
    evmCall.mockImplementation(async (_chain, _target, _calldata, block) => `0x${encodeUint256(block === 22_874_100 ? 973_456n : 987_654n)}`);
    historicalParent.mockResolvedValue(historicalPrices([{ timestamp: first, price: 0.9 }, { timestamp: second, price: 1.02 }]));
    await expect(iusdInfinifiProvider.fetchHistoricalPrices!(historicalMeta("iusd-infinifi", "infiniFi USD", "iUSD"), { candidateTimestamps: [second, first] }))
      .resolves.toEqual([{ timestamp: first, price: 0.973456 * 0.9 }, { timestamp: second, price: 0.987654 * 1.02 }]);
  });

  it("withholds the quote instead of mis-scaling it when USDC is not six-decimal", async () => {
    const usdc = WORKER_TRACKED_META_BY_ID.get("usdc-circle")!, iusd = WORKER_TRACKED_META_BY_ID.get("iusd-infinifi");
    const lookup = vi.spyOn(WORKER_TRACKED_META_BY_ID, "get").mockImplementation((id) => id === "usdc-circle"
      ? { ...usdc, contracts: usdc.contracts!.map((entry) => ({ ...entry, decimals: 18 })) } as typeof usdc : iusd);
    await expect(live()).resolves.toBeNull();
    lookup.mockRestore();
    expect(evmCall).not.toHaveBeenCalled();
  });

  it.each([null, "0x1234", `0x${encodeUint256(0n)}`, `0x${"g".repeat(64)}`])("returns no price for an unavailable, malformed or zero conversion (%s)", async (result) => {
    evmCall.mockResolvedValue(result);
    await expect(live()).resolves.toBeNull();
  });

  it("does not fabricate a quote when the redeem controller cannot be read", async () => {
    const error = new Error("redeem controller unavailable");
    evmCall.mockRejectedValue(error);
    await expect(live()).rejects.toBe(error);
  });
});

describe("createProtocolRedeemProvider", () => {
  const meta = historicalMeta("test-redeem", "Test redemption", "TEST");
  const timestamps = [1_710_000_000, 1_710_003_600, 1_710_007_200, 1_710_010_800, 1_710_014_400];
  type Config = Parameters<typeof createProtocolRedeemProvider>[0];
  const providerWithQuote = (fetchHistoricalQuote: Config["fetchHistoricalQuote"], fetchLiveQuote: Config["fetchLiveQuote"] = async () => null) =>
    createProtocolRedeemProvider({ stablecoinId: meta.id, parentId: "usdc-circle", fetchLiveQuote, fetchHistoricalQuote });
  const history = (provider: ReturnType<typeof providerWithQuote>, candidateTimestamps = timestamps, signal?: AbortSignal) =>
    provider.fetchHistoricalPrices!(meta, { candidateTimestamps, signal });
  beforeEach(() => {
    resetMocks();
    closestBlock.mockImplementation(async (_chain, timestamp) => timestamp);
    historicalParent.mockReset().mockResolvedValue(historicalPrices(timestamps.map((timestamp) => ({ timestamp, price: 1 }))));
  });

  it("leaves an absent live quote unavailable and propagates a failed quote read", async () => {
    await expect(providerWithQuote(async () => null).fetchLivePrice!(asset(meta.id), { assetsById: new Map() })).resolves.toBeNull();
    const error = new Error("protocol quote unavailable");
    const failed = providerWithQuote(async () => { throw error; }, async () => { throw error; });
    const parent = freshParent("usdc-circle", 1, "coingecko+pyth");
    await expect(failed.fetchLivePrice!(asset(meta.id), { assetsById: new Map([[parent.id, parent]]) })).rejects.toBe(error);
    await expect(history(failed, [timestamps[0]])).rejects.toBe(error);
  });

  it.each([{ available: 3, accepted: false }, { available: 4, accepted: true }, { available: 5, accepted: true }])(
    "publishes a partial history only at the 80% coverage boundary ($available/5)", async ({ available, accepted }) => {
      const provider = providerWithQuote(async (_context, _block, timestamp) => timestamp <= timestamps[available - 1] ? 0.97 : null);
      expect(await history(provider)).toEqual(accepted ? timestamps.slice(0, available).map((timestamp) => ({ timestamp, price: 0.97 })) : null);
    });

  it("counts unresolved blocks against historical coverage instead of publishing a selective sample", async () => {
    closestBlock.mockImplementation(async (_chain, timestamp) => timestamp >= timestamps[3] ? null : timestamp);
    await expect(history(providerWithQuote(async () => 0.97))).resolves.toBeNull();
  });

  it("normalizes timestamps and reuses one block quote so duplicate points cannot change the rate", async () => {
    closestBlock.mockResolvedValue(22_874_100);
    let reads = 0;
    await expect(history(providerWithQuote(async () => ++reads === 1 ? 0.97 : 1.03), [timestamps[1], 0, Number.NaN, timestamps[0], timestamps[1], -1]))
      .resolves.toEqual([{ timestamp: timestamps[0], price: 0.97 }, { timestamp: timestamps[1], price: 0.97 }]);
  });

  it("returns unavailable history for an empty request and honors cancellation without synthesizing prices", async () => {
    const provider = providerWithQuote(async () => 1);
    await expect(history(provider, [])).resolves.toBeNull();
    const controller = new AbortController();
    const error = new Error("historical replay cancelled");
    controller.abort(error);
    await expect(history(provider, timestamps, controller.signal)).rejects.toBe(error);
  });

  it("reuses a block's token-denominated quote but applies each timestamp's actual parent USD rate", async () => {
    closestBlock.mockResolvedValue(22_874_100);
    const points = [{ timestamp: timestamps[0], price: 0.9 }, { timestamp: timestamps[1], price: 1.02 }];
    historicalParent.mockResolvedValue(historicalPrices(points));
    const quote = vi.fn(async () => 1);
    await expect(history(providerWithQuote(quote), [timestamps[0], timestamps[1]])).resolves.toEqual(points);
    expect(quote).toHaveBeenCalledTimes(1);
  });
});

describe("idleCdoTrancheProvider", () => {
  const ID = "aa-falconx-mev-capital";
  const NOW = 1_800_000_000;
  const ctxWith = (parent = freshParent("usdc-circle", 0.98, "coingecko+pyth"), cacheAge?: number, cachedRate = 1.2): LivePriceContext => ({
    assetsById: new Map([[parent.id, parent]]), vaultRateWrites: new Map(),
    ...(cacheAge === undefined ? {} : { vaultRateCache: new Map([[ID, { rate: cachedRate, observedAt: NOW - cacheAge }]]) }),
  });
  const live = (context: LivePriceContext, a = unpricedChild(ID)) => idleCdoTrancheProvider.fetchLivePrice!(a, context);
  const rate = (raw: bigint) => evmCall.mockResolvedValue(`0x${encodeUint256(raw)}`);
  const rpcDown = () => { const error = new Error("RPC unavailable"); evmCall.mockRejectedValue(error); return error; };
  beforeEach(() => { resetMocks(); vi.useFakeTimers(); vi.setSystemTime(NOW * 1_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("decodes the six-decimal tranche virtual price, values it with the trusted parent and records the fresh rate", async () => {
    rate(1_234_567n);
    const context = ctxWith();
    expect(await live(context)).toMatchObject({
      price: 1.234567 * 0.98, source: "protocol-redeem", confidence: "high", observedAt: NOW - 60, observedAtMode: "upstream",
      metadata: { inheritedFrom: "usdc-circle", parentReplaySafe: true },
    });
    expect(context.vaultRateWrites?.get(ID)).toEqual({ rate: 1.234567, observedAt: NOW });
  });

  it("cannot promote a valid tranche rate when the USDC parent is untrusted", async () => {
    rate(1_234_567n);
    const context = ctxWith(freshParent("usdc-circle", 0.98, "cached"));
    await expect(live(context)).resolves.toBeNull();
    expect(context.lastUntrustedParent).toMatchObject({ parentId: "usdc-circle" });
    expect(context.vaultRateWrites?.get(ID)).toBeUndefined();
  });

  it.each(["0x12", "reject"])("rescues a missing price after a failed (%s) read with degraded cached-rate provenance", async (read) => {
    if (read === "reject") rpcDown(); else evmCall.mockResolvedValue(read);
    const context = ctxWith(undefined, CACHED_VAULT_RATE_MAX_AGE_SEC);
    await expect(live(context)).resolves.toMatchObject({
      price: 1.2 * 0.98, source: "protocol-redeem-cached-rate", confidence: "low", observedAt: NOW - CACHED_VAULT_RATE_MAX_AGE_SEC, observedAtMode: "local_fetch",
      metadata: { inheritedFrom: "usdc-circle", cachedVaultRate: { rate: 1.2, rateObservedAt: NOW - CACHED_VAULT_RATE_MAX_AGE_SEC } },
    });
    expect(context.vaultRateWrites?.get(ID)).toBeUndefined();
  });

  it.each([[CACHED_VAULT_RATE_MAX_AGE_SEC + 1, 1.2], [300, 0.499999], [300, 10.000001]])("rejects a cached rate aged %s seconds at %s and preserves the RPC error", async (age, cachedRate) => {
    const error = rpcDown();
    await expect(live(ctxWith(undefined, age, cachedRate))).rejects.toBe(error);
  });

  it("fences a cache-only pass behind a fresh zero-rate tombstone", async () => {
    const context: LivePriceContext = { ...ctxWith(undefined, 300, 0), vaultRateCacheOnly: true };
    await expect(live(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe("vault-rate-rejected");
    expect(evmCall).not.toHaveBeenCalled();
  });

  it("does not replace an existing usable market price with a cached tranche rate", async () => {
    const error = rpcDown();
    await expect(live(ctxWith(undefined, 300), freshParent(ID, 1.05, "coingecko"))).rejects.toBe(error);
  });

  it.each([0n, 499_999n, 10_000_001n])("rejects a zero or untrusted virtual price (%s) without publishing a fresh rate", async (raw) => {
    rate(raw);
    const context = ctxWith(undefined, 300);
    await expect(live(context)).resolves.toBeNull();
    expect(context.vaultRateWrites?.get(ID)).toEqual({ rate: 0, observedAt: NOW });
  });

  it("returns unavailable for an unknown tranche or missing parent", async () => {
    const context = { assetsById: new Map() };
    await expect(live(context, asset("unknown-tranche"))).resolves.toBeNull();
    await expect(live(context)).resolves.toBeNull();
  });
});

describe("lorenzoUnitNavProvider", () => {
  const ID = "susd1plus-lorenzo", USD1 = "usd1-world-liberty-financial", NOW = 1_800_000_000;
  const NAV_RAW = 1_035_593_290_000_000_000n;
  const usd1 = (source = "coingecko+binance") => freshParent(USD1, 0.9994, source);
  const ctxWith = (parent = usd1(), cached?: { rate: number; observedAt: number }): LivePriceContext => ({
    assetsById: new Map([[parent.id, parent]]), vaultRateWrites: new Map(),
    ...(cached ? { vaultRateCache: new Map([[ID, cached]]) } : {}),
  });
  const live = (context: LivePriceContext) => lorenzoUnitNavProvider.fetchLivePrice!(unpricedChild(ID), context);
  beforeEach(() => { resetMocks(); vi.useFakeTimers(); vi.setSystemTime(NOW * 1_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("prices one share at the BNB Chain unit NAV times USD1, in a value the publication gate accepts", async () => {
    evmCall.mockResolvedValue(`0x${encodeUint256(NAV_RAW)}`);
    const context = ctxWith();
    const override = await live(context);
    expect(override).toMatchObject({
      price: 1.03559329 * 0.9994, source: "protocol-redeem", confidence: "high", observedAt: NOW - 60, observedAtMode: "upstream",
      metadata: { inheritedFrom: USD1, parentReplaySafe: true },
    });
    expect(evmCall.mock.calls[0]!.slice(0, 4)).toEqual(["bsc", "0x4f2760b32720f013e900dc92f65480137391199b", "0x4924afaf", "latest"]);
    expect(context.vaultRateWrites?.get(ID)).toEqual({ rate: 1.03559329, observedAt: NOW });
    expect(await resolveVaultNavSupplyPrice(ID, context.assetsById)).toEqual(override);
    // The last market mark, from a pool without volume.
    expect(validatePublishedAssetPrice({
      asset: { price: 1.03559329 * 0.9994, priceSource: "protocol-redeem", priceConfidence: "high" },
      validationContext: buildPriceValidationContext({ stablecoinId: ID }),
      previousTrustedPrice: { price: 1.0656, source: "dexscreener-exact", confidence: "single-source", agreeSources: ["dexscreener-exact"], observedAt: NOW - 900 },
    }).accepted).toBe(true);
  });

  it.each(["coingecko", "cached"])("reads no NAV when USD1 is priced from %s alone", async (source) => {
    const context = ctxWith({ ...usd1(source), priceConfidence: "single-source" });
    expect(await live(context)).toBeNull();
    expect(context.lastUntrustedParent).toMatchObject({ parentId: USD1 });
    expect(evmCall).not.toHaveBeenCalled();
  });

  it.each([0n, 499_999_000_000_000_000n, 10_000_001_000_000_000_000n])("rejects a NAV of %s and fences the cached rate", async (raw) => {
    evmCall.mockResolvedValue(`0x${encodeUint256(raw)}`);
    const context = ctxWith(undefined, { rate: 1.0355, observedAt: NOW - 300 });
    expect(await live(context)).toMatchObject({ kind: "validated-no-quote" });
    expect(context.lastRejectionReason).toBe("vault-rate-rejected");
    expect(context.vaultRateWrites?.get(ID)).toEqual({ rate: 0, observedAt: NOW });
  });

  it("carries the last rate at low confidence for a day when BNB Chain is unreadable", async () => {
    evmCall.mockRejectedValue(new Error("RPC unavailable"));
    await expect(live(ctxWith(undefined, { rate: 1.0355, observedAt: NOW - 300 }))).resolves.toMatchObject({
      price: 1.0355 * 0.9994, source: "protocol-redeem-cached-rate", confidence: "low", observedAt: NOW - 300,
    });
    await expect(live(ctxWith(undefined, { rate: 1.0355, observedAt: NOW - CACHED_VAULT_RATE_MAX_AGE_SEC - 1 }))).rejects.toThrow("RPC unavailable");
  });

  it("lets a market quote never block the cached-rate rescue", async () => {
    evmCall.mockRejectedValue(new Error("RPC unavailable"));
    const rescue = (priceSource: string) => lorenzoUnitNavProvider.fetchLivePrice!(
      freshParent(ID, 1.009, priceSource), ctxWith(undefined, { rate: 1.0355, observedAt: NOW - 300 }));
    await expect(rescue("coingecko")).resolves.toMatchObject({ price: 1.0355 * 0.9994, source: "protocol-redeem-cached-rate" });
    await expect(rescue("protocol-redeem")).rejects.toThrow("RPC unavailable");
  });
});

describe("Wave 2 authoritative adapters", () => {
  const ctxOf = (p: PeggedAsset | null): LivePriceContext => ({ assetsById: p ? new Map([[p.id, p]]) : new Map() });
  const badHash = [{ hash: `0x${"ef".repeat(32)}` }];
  const checkGuards = async (
    prov: { fetchLivePrice?: (a: PeggedAsset, c: LivePriceContext) => Promise<unknown> },
    id: string, prefix: string, parent: PeggedAsset | null,
    good: readonly unknown[], bad: readonly (readonly [number, string, string])[],
  ) => {
    for (const [i, v, r] of bad) {
      const s = [...good]; s[i] = v; mockWave2Batch(s);
      const c = ctxOf(parent); expect(await prov.fetchLivePrice!(unpricedChild(id), c)).toBeNull();
      expect(c.lastRejectionReason).toBe(`${prefix}:${r}`);
    }
    mockWave2Batch([...good], wave2Head(), badHash);
    const c = ctxOf(parent); expect(await prov.fetchLivePrice!(unpricedChild(id), c)).toBeNull();
    expect(c.lastRejectionReason).toBe(`${prefix}:canonical-check`);
  };
  beforeEach(() => { resetMocks(); evmBatch.mockReset(); vi.useFakeTimers(); vi.setSystemTime(WAVE2_NOW * 1_000); });
  afterEach(() => vi.useRealTimers());

  it("m0ExtensionProvider verifies M0/mUSD state and fails closed on guards", async () => {
    const musd = freshParent("musd-metamask", 0.9991, "coingecko", { nowSec: WAVE2_NOW, priceConfidence: "single-source" });
    const run = (a: PeggedAsset, c: LivePriceContext) => m0ExtensionProvider.fetchLivePrice!(a, c);
    // The same read prices M and values its supply.
    for (const read of [() => run(unpricedChild("m-m0"), ctxOf(musd)), () => resolveVaultNavSupplyPrice("m-m0", ctxOf(musd).assetsById)]) {
      mockWave2Batch(WAVE2_M0_GOOD);
      expect(await read()).toMatchObject({
        price: 0.9991, source: "coingecko", confidence: "single-source", observedAt: WAVE2_NOW - 60, metadata: { inheritedFrom: "musd-metamask", parentReplaySafe: true },
      });
    }
    for (const [t, p] of [[freshParent("m-m0", 1, "coingecko"), musd], [unpricedChild("m-m0"), null], [unpricedChild("m-m0"), freshParent("musd-metamask", 1, "coingecko", { nowSec: WAVE2_NOW })]] as const) {
      expect(await run(t, ctxOf(p))).toBeNull();
    }
    await checkGuards(m0ExtensionProvider, "m-m0", "m0-extension", musd, WAVE2_M0_GOOD, WAVE2_M0_BAD);
    evmBatch.mockReset().mockResolvedValueOnce(wave2Head(WAVE2_NOW - 301));
    const c = ctxOf(musd); expect(await run(unpricedChild("m-m0"), c)).toBeNull();
    expect(c.lastRejectionReason).toBe("m0-extension:head-stale-or-invalid");
    for (const hash of ["0x12", `0x${"0".repeat(64)}`]) {
      evmBatch.mockReset().mockResolvedValueOnce(wave2Head(undefined, hash));
      expect(await run(unpricedChild("m-m0"), c)).toBeNull();
      expect(c.lastRejectionReason).toBe("m0-extension:head-invalid");
    }
  });

  it("nusdSynapsePoolProvider quotes pinned NexusPool USDC exit and fails closed", async () => {
    const usdc = freshParent("usdc-circle", 0.9995, "coingecko+pyth", { nowSec: WAVE2_NOW });
    const run = (a: PeggedAsset, p: PeggedAsset | null = usdc) => nusdSynapsePoolProvider.fetchLivePrice!(a, ctxOf(p));
    mockWave2Batch(WAVE2_NUSD_GOOD);
    expect(await run(unpricedChild("nusd-nexus"))).toMatchObject({
      price: 1.0005 * 0.9995, source: "protocol-redeem", confidence: "fallback", observedAt: WAVE2_NOW - 60, observedAtMode: "upstream",
    });
    expect(await run(freshParent("nusd-nexus", 1, "coingecko"))).toBeNull();
    expect(await run(unpricedChild("nusd-nexus"), null)).toBeNull();
    await checkGuards(nusdSynapsePoolProvider, "nusd-nexus", "nusd-synapse-pool", usdc, WAVE2_NUSD_GOOD, WAVE2_NUSD_BAD);
  });

  it("usduFinanceCurvePoolProvider quotes USDU/USDC Curve pool and isolates from usdu-universal", async () => {
    const usdc = freshParent("usdc-circle", 0.9998, "coingecko+pyth", { nowSec: WAVE2_NOW });
    const run = (a: PeggedAsset, p: PeggedAsset | null = usdc) => usduFinanceCurvePoolProvider.fetchLivePrice!(a, ctxOf(p));
    evmBatch.mockResolvedValue(WAVE2_USDU_POOL);
    expect([usduFinanceCurvePoolProvider.matches("usdu-usdu-finance"), usduFinanceCurvePoolProvider.matches("usdu-universal")]).toEqual([true, false]);
    expect(await run(unpricedChild("usdu-usdu-finance"))).toMatchObject({
      price: 0.975353 * 0.9998, source: "curve-thin-onchain", confidence: "fallback", observedAt: WAVE2_NOW - 60, observedAtMode: "upstream",
    });
    expect(await run(freshParent("usdu-usdu-finance", 0.98, "coingecko"))).toBeNull();
    for (const [i, v] of WAVE2_USDU_BAD) {
      const s = [...WAVE2_USDU_POOL]; s[i] = v; evmBatch.mockResolvedValueOnce(s);
      expect(await run(unpricedChild("usdu-usdu-finance"))).toBeNull();
    }
    expect(await run(unpricedChild("usdu-usdu-finance"), null)).toBeNull();
  });
});

describe("A7A5 exact Uniswap v2 recovery", () => {
  const { id: ID, now: NOW, block: BLOCK, a7a5: A7A5, usdt: USDT, pair: PAIR, reserve0: R0, reserve1: R1 } = A7A5_FX;
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000); resetMocks();
    fetchEvmBlockNumberMock.mockResolvedValue(BLOCK);
    evmBlockHeader.mockResolvedValue({ number: BLOCK, hash: "0xabc", timestamp: NOW - 5 });
    setA7a5Rpc();
  });
  afterEach(() => vi.useRealTimers());
  const rejects = async (reason: string, ctx: LivePriceContext = a7a5Ctx()) => {
    expect(await fetchA7a5UniswapV2Price(ctx)).toBeNull(); expect(ctx.lastRejectionReason).toBe(`uniswap-v2-exact:${reason}`);
  };

  it("publishes guarded fallback quote with oldest clock, RUB policy and non-authoritative depeg trust", async () => {
    expect(a7a5UniswapV2Provider.matches(ID)).toBe(true);
    expect(a7a5UniswapV2Provider.matches("usdt-tether")).toBe(false);
    expect(isPublicImpactCircuitKey(a7a5UniswapV2Provider.liveCircuitSource!)).toBe(false);
    expect(quoteUniswapV2ExactIn(0n, R0, R1)).toBe(0n);
    const res = await fetchA7a5UniswapV2Price(a7a5Ctx());
    expect(res).toMatchObject({ source: "uniswap-v2-exact", confidence: "fallback", observedAt: NOW - 20, observedAtMode: "upstream" });
    expect(res?.price).toBeCloseTo(0.01168893297894, 12);
    expect(isReplaySafePriceSource(res!.source)).toBe(false);
    expect(hasDepegAuthoritativeSource([res!.source])).toBe(false);
    expect(classifyPrimaryDepegTrust({ price: res!.price, priceSource: res!.source, priceConfidence: res!.confidence, priceObservedAt: res!.observedAt, priceObservedAtMode: res!.observedAtMode, agreeSources: [res!.source] }, NOW)).toBe("confirm_required");
    const vc = buildPriceValidationContext({ stablecoinId: ID }), vr = { rates: { peggedRUB: 0.0122 }, type: "fresh" as const, updatedAt: NOW };
    expect(validatePublishedAssetPrice({ asset: { price: res!.price, priceSource: res!.source, priceConfidence: res!.confidence, agreeSources: [res!.source] }, validationContext: vc, validationReferences: vr }).accepted).toBe(true);
    expect(validatePublishedAssetPrice({ asset: { price: 0.004, priceSource: res!.source, priceConfidence: res!.confidence, agreeSources: [res!.source] }, validationContext: vc, validationReferences: vr })).toMatchObject({ accepted: false, reason: "severe_downside_requires_corroboration" });
    setA7a5Rpc({ 14: abi("uint256", [R0 + (R0 * 40n) / 10_000n]) });
    for (const observedAt of [NOW - 20, NOW - 5]) {
      expect(await fetchA7a5UniswapV2Price(a7a5Ctx({ observedAt, priceSource: "binance", priceObservedAtMode: "local_fetch" })))
        .toMatchObject({ observedAt, observedAtMode: "local_fetch" });
    }
    expect(await fetchA7a5UniswapV2Price(a7a5Ctx({ observedAt: NOW - 2 }))).toMatchObject({ observedAt: NOW - 5, observedAtMode: "upstream" });
  });

  it.each([
    ["identity", { 0: abi("address", [USDT]) }], ["identity", { 1: abi("address", [A7A5]) }],
    ["identity", { 2: abi("address", [PAIR]) }], ["identity", { 3: abi("address", [A7A5]) }],
    ["identity", { 5: abi("uint256", [18n]) }], ["identity", { 6: abi("uint256", [18n]) }],
    ...[7, 8, 9, 10, 11].map((i) => ["execution-disabled", { [i]: abi("bool", [true]) }] as const),
    ...[12, 13].map((i) => ["execution-disabled", { [i]: abi("uint256", [1n]) }] as const),
    ["pool-state", { 4: abi("uint112,uint112,uint32", [0n, R1, NOW - 60]) }],
    ["pool-stale", { 4: abi("uint112,uint112,uint32", [R0, R1, 0]) }],
    ["pool-stale", { 4: abi("uint112,uint112,uint32", [R0, R1, NOW - 4]) }],
    ["pool-stale", { 4: abi("uint112,uint112,uint32", [R0, R1, NOW - 5 - 86_401]) }],
    ["inventory-drift", { 14: abi("uint256", [R0 - 1n]) }], ["inventory-drift", { 15: abi("uint256", [R1 - 1n]) }],
    ["inventory-drift", { 14: abi("uint256", [R0 + (R0 * 51n) / 10_000n]) }], ["inventory-drift", { 15: abi("uint256", [R1 + (R1 * 51n) / 10_000n]) }],
    ["quote-depth", { 4: abi("uint112,uint112,uint32", [1_400_000_000_000n, R1, NOW - 60]), 14: abi("uint256", [1_400_000_000_000n]) }],
    ["inventory", { 4: abi("uint112,uint112,uint32", [R0, 19_000_000_000n, NOW - 60]), 15: abi("uint256", [19_000_000_000n]) }],
    ["tvl-floor", { 4: abi("uint112,uint112,uint32", [R0, 24_000_000_000n, NOW - 60]), 15: abi("uint256", [24_000_000_000n]) }],
    ["state-malformed", { 4: abi("uint256", [1n]) }],
  ] as const)("fails closed: %s", async (reason, overrides) => {
    setA7a5Rpc(overrides); await rejects(reason);
  });

  it("rejects changed runtime, missing state, reorgs, stale clocks, aborts and skips incumbents", async () => {
    const codes = getA7a5RuntimeCodes(), ctx: LivePriceContext = a7a5Ctx();
    evmBatch.mockResolvedValueOnce(["0x1234", ...codes.slice(1)]);
    await rejects("runtime-code", ctx);
    evmBatch.mockResolvedValueOnce(codes).mockResolvedValueOnce(null);
    await rejects("state-unavailable", ctx);
    setA7a5Rpc();
    evmBlockHeader.mockResolvedValueOnce({ number: BLOCK, hash: "0xa", timestamp: NOW - 5 }).mockResolvedValueOnce({ number: BLOCK, hash: "0xb", timestamp: NOW - 5 });
    await rejects("canonical-check", ctx);
    evmBlockHeader.mockResolvedValueOnce({ number: BLOCK, hash: "0xa", timestamp: NOW - 300 });
    await rejects("block-age", ctx);
    evmBlockHeader.mockResolvedValueOnce({ number: BLOCK, hash: "0xa", timestamp: NOW - 5 }).mockImplementationOnce(async () => {
      vi.setSystemTime((NOW + 280) * 1000); return { number: BLOCK, hash: "0xa", timestamp: NOW - 5 };
    });
    await rejects("dependency-age", ctx);
    vi.setSystemTime(NOW * 1000);
    for (const bad of [{ assetsById: new Map() }, a7a5Ctx({ priceSource: "cached" })] as LivePriceContext[]) await rejects("parent-unavailable", bad);
    await rejects("parent-age", a7a5Ctx({ priceObservedAt: NOW - 300 }));
    const ac = new AbortController(); ac.abort();
    await expect(fetchA7a5UniswapV2Price(a7a5Ctx(), ac.signal)).rejects.toThrow();
    evmBatch.mockClear();
    expect(await a7a5UniswapV2Provider.fetchLivePrice!(freshParent(ID, 0.012, "coingecko", { nowSec: NOW, priceConfidence: "single-source" }), a7a5Ctx())).toBeNull();
    expect(evmBatch).not.toHaveBeenCalled();
  });
});

describe("HOLLAR Hydration Stableswap", () => {
  const rpc = vi.fn(), ids = ["usdc-circle", "usdt-tether"];
  const ctx = (p = ids, usdc = 1): LivePriceContext => ({ assetsById: new Map(p.map((id) => [id, freshParent(id, id === ids[0] ? usdc : 1, "coingecko+pyth")])) });
  const mock = (rows: unknown[] = [...HX.head, ...HX.state]) => rpc.mockImplementation(async (_u, init: RequestInit) => {
    const n = JSON.parse(String(init.body)).length; return new Response(JSON.stringify(rows.slice(n < 3 ? 0 : 2, n < 3 ? 2 : 99).map((result, id) => ({ id, result }))));
  });
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(HX.now * 1000); vi.stubGlobal("fetch", rpc); mock(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); rpc.mockReset(); });
  it("prices canonical pools at chain dry-run quotes and fails closed", async () => {
    expect((await fetchLiveOverrides([unpricedChild("hollar-hydrated"), ...ctx().assetsById.values()])).get("hollar-hydrated")).toMatchObject({
      price: expect.closeTo(0.99816819, 8), source: "hydration-stableswap", confidence: "fallback", observedAt: HX.now - 60, observedAtMode: "upstream" });
    for (const [p, pool] of [[ids.slice(1), 111], [ids.slice(0, 1), 110]] as const) expect((await hollar(ctx([...p])))?.price).toBe(+HX.dryRun1k[pool] / 1e9);
    rpc.mockResolvedValueOnce(new Response("", { status: 503 }));
    expect(await hollar(ctx())).not.toBeNull();
    expect(rpc.mock.calls.slice(-3).map(([url]) => url)).toEqual(["https://rpc.hydradx.cloud", ...Array(2).fill("https://hydration-rpc.n.dwellir.com")]);
    for (const [i, from, to, reason] of HX.cases as [number, string | null, string, string][]) {
      const rows = [...HX.head, ...HX.state]; rows[i] = from ? rows[i]!.replace(from, to) : to; mock(rows);
      const c = ctx(ids.slice(1)); expect(await hollar(c)).toBeNull(); expect(c.lastRejectionReason).toBe(`hydration-stableswap:${reason}`);
    }
    mock(); rpc.mockClear();
    for (const [c, reason] of [[ctx(ids, 1.06), "pool-divergence"], [ctx([]), "parent-unavailable"]] as const) {
      expect(await hollar(c)).toBeNull(); expect(c.lastRejectionReason).toBe(`hydration-stableswap:${reason}`);
    }
    expect(await hollarProvider.fetchLivePrice!(freshParent("hollar-hydrated", 1, "coingecko"), ctx())).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect([isPublicImpactCircuitKey("hollar-hydration"), isReplaySafePriceSource("hydration-stableswap"), hasDepegAuthoritativeSource(["hydration-stableswap"])]).toEqual([false, false, false]);
  });
});
