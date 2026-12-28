import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, parseAbi } from "viem/utils";
import { captureQuoterV2Pools } from "../quoter-v2-pool-capture";
import { enrichQuoterV2ExecutionTargets } from "../enrich-quoter-v2-targets";
import { acknowledgeDexSourcePagination, readDexSourcePaginationState } from "../source-pagination-state";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible } from "../../measured-execution/registry";
import { createPricingOnlyCapture } from "../../measured-execution/inventory";
import { encodeQuoterV2ExactInputSingle, encodeV3FactoryGetPool } from "../../measured-execution/quoter-v2";
import type { SourcePoolGraph, PoolEntry } from "../types";
import { createSlotDeadline, type SlotDeadline } from "../../../lib/cron-timeouts";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";

const rpc = vi.hoisted(() => ({ fetchEvmBlockNumber: vi.fn(), fetchEvmBlockHeader: vi.fn(), fetchEvmMulticall3Aggregate3AtBlock: vi.fn() }));
vi.mock("../../../lib/evm-rpc", () => rpc);
const multicall = rpc.fetchEvmMulticall3Aggregate3AtBlock;
const POOL = "0x3416cf6c708da44db2624d63ea0aaef7113527c6";
const TOKEN0 = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN1 = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const ABI = parseAbi([
  "function factory() view returns (address)", "function token0() view returns (address)", "function token1() view returns (address)",
  "function fee() view returns (uint24)", "function tickSpacing() view returns (int24)",
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)",
  "function getPool(address,address,uint24) view returns (address)",
]);
const SLIP_ABI = parseAbi(["function getPool(address,address,int24) view returns (address)"]);
function receipt(label: string, functionName: string, result: unknown) {
  return { label, success: true, returnData: encodeFunctionResult({ abi: ABI, functionName: functionName as never, result: result as never }) };
}
function answers(profile = "uniswap-v3-quoter-v2", chain = "ethereum", parameter = 100, membership = POOL) {
  const slip = profile === "aerodrome-slipstream-quoter-v2";
  const deployment = getDexMeasuredExecutionDeployment(profile, chain)!;
  const state = [receipt("cl-0-factory", "factory", deployment.factoryAddress), receipt("cl-0-token0", "token0", TOKEN0),
    receipt("cl-0-token1", "token1", TOKEN1), receipt(`cl-0-${slip ? "tickSpacing" : "fee"}`, slip ? "tickSpacing" : "fee", parameter),
    receipt("cl-0-slot0", "slot0", [1n << 96n, 0])];
  const binding = [receipt("cl-0-membership", "getPool", membership),
    receipt("cl-0-token-0-decimals", "decimals", 6), receipt("cl-0-token-1-decimals", "decimals", 6),
    receipt("cl-0-token-0-balance", "balanceOf", 1_000_000n * 10n ** 6n), receipt("cl-0-token-1-balance", "balanceOf", 1_000_000n * 10n ** 6n)];
  multicall.mockResolvedValueOnce(state).mockResolvedValueOnce(binding);
  return { state, binding };
}
function input(profile = "uniswap-v3-quoter-v2", chain = "ethereum"): Parameters<typeof captureQuoterV2Pools>[0] {
  return { adapterProfileId: profile, chain, candidates: [{ poolAddress: POOL }], chainAddressToId: new Map([[`${chain}:${TOKEN0}`, "usdc-circle"], [`${chain}:${TOKEN1}`, "usdt-tether"]]),
    trackedStablecoinPrices: new Map([["usdc-circle", 1], ["usdt-tether", 1]]) };
}
const header = (byte = "11") => ({ number: 25_000_000, hash: `0x${byte.repeat(32)}`, timestamp: 1_791_184_659 });
const BSC_ENRICHED = { adapterProfileId: "pancakeswap-v3-quoter-v2", chain: "bsc", candidates: 1, attempted: 1, enriched: 1, dropReasons: {} };
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
function row(project: string, chain: string, poolType = "cg-concentrated", poolId = `${chain}:${POOL}`): PoolEntry {
  return { poolId, project, chain, poolType, symbol: "USDC / USDT", tvlUsd: 500_000, source: "cg_onchain", volumeUsd1d: 500, extra: {} } as PoolEntry;
}
const listed = (count: number) => Array.from({ length: count }, (_, index) =>
  row("uniswap-v3", "ethereum", "cg-concentrated", `ethereum:${addr(index + 1)}`));
async function enrich(
  pools: PoolEntry[],
  opts?: SlotDeadline | Partial<Parameters<typeof enrichQuoterV2ExecutionTargets>[0]>,
) {
  const options = input("uniswap-v3-quoter-v2", pools[0]!.chain);
  const extra = opts && "platformDeadlineMs" in opts ? { deadline: opts } : (opts ?? {});
  return enrichQuoterV2ExecutionTargets({
    metrics: new Map([["usdc-circle", { pools } as SourcePoolGraph]]),
    chainAddressToId: options.chainAddressToId, stablecoinPriceById: options.trackedStablecoinPrices,
    capturedAt: 1_791_184_659, pancakeMeasuredTargets: new Map(), slipstreamMeasuredTargets: new Map(), ...extra,
  });
}

beforeEach(() => {
  rpc.fetchEvmBlockNumber.mockReset().mockResolvedValue(25_000_000);
  rpc.fetchEvmBlockHeader.mockReset().mockResolvedValue(header());
  multicall.mockReset();
});

describe("address-bound discovered QuoterV2 capture", () => {
  it.each([100, 10000])("preserves actual fee %i, ordered currencies and same-block membership", async (fee) => {
    answers("uniswap-v3-quoter-v2", "ethereum", fee);
    const result = await captureQuoterV2Pools(input());
    expect(result.pools[0]).toMatchObject({ poolAddress: POOL, feeRate: fee / 1_000_000, tokens: [{ address: TOKEN0, decimals: 6 }, { address: TOKEN1, decimals: 6 }] });
    expect(result.blockNumber).toBe(25_000_000);
    expect(multicall.mock.calls.every((call) =>
      call[2] === result.blockNumber && call[3].stateBlockHash === header().hash)).toBe(true);
  });
  it.each(["unavailable", "changed"])("withholds captured targets when the source header is %s", async (failure) => {
    answers();
    if (failure === "unavailable") rpc.fetchEvmBlockHeader.mockResolvedValueOnce(null);
    else rpc.fetchEvmBlockHeader.mockResolvedValueOnce(header()).mockResolvedValueOnce(header("22"));
    expect(await captureQuoterV2Pools(input())).toMatchObject({
      pools: [], ok: false, degraded: true,
      errors: [`cl-capture-header-${failure}`],
    });
    if (failure === "unavailable") expect(multicall).not.toHaveBeenCalled();
  });
  it("accepts one-sided CL balances without pretending balance is unavailable", async () => {
    const { state, binding } = answers();
    multicall.mockReset().mockResolvedValueOnce(state).mockResolvedValueOnce(binding.map((entry) => entry.label.endsWith("0-balance") ? receipt(entry.label, "balanceOf", 0n) : entry));
    expect((await captureQuoterV2Pools(input())).pools[0]?.balances).toEqual([0, 1_000_000]);
  });
  it("uses the signed tickSpacing factory selector, not a fee tier, for Slipstream", async () => {
    answers("aerodrome-slipstream-quoter-v2", "base", 200);
    const result = await captureQuoterV2Pools(input("aerodrome-slipstream-quoter-v2", "base"));
    expect(result.pools[0]).toMatchObject({ tickSpacing: 200, feeRate: null, source: "aerodrome-slipstream" });
    const membership = multicall.mock.calls[1]![1][0];
    expect(decodeFunctionData({ abi: SLIP_ABI, data: membership.callData }).args).toEqual([expect.any(String), expect.any(String), 200]);
  });
  it.each([["unverified-v3-quoter-v2", "hyperevm"], ["hybra-v3-quoter-v2", "hyperevm"], ["velodrome-slipstream-quoter-v2", "optimism"], ["xswap-v3-quoter-v2", "xdc"]])(
    "refuses unreviewed %s capture before transport", async (profile, chain) => {
      expect(await captureQuoterV2Pools(input(profile, chain))).toMatchObject({ ok: false, errors: ["quoter-v2-deployment-unreviewed"], pools: [] });
      expect(rpc.fetchEvmBlockNumber).not.toHaveBeenCalled();
      expect(isDexMeasuredExecutionDeploymentScoreEligible(profile, chain)).toBe(false);
    },
  );
});

describe("retained discovered rows enter actual target production", () => {
  it("does not let a large first deployment starve another chain or fabricate execution on failure", async () => {
    rpc.fetchEvmBlockNumber.mockResolvedValue(null);
    const ethereum = listed(129);
    const bsc = row("pancakeswap", "bsc");
    const result = await enrich([...ethereum, bsc]);
    expect(result).toMatchObject({ exactPoolCount: 0, exactCapableAssets: [] });
    expect(result.telemetry.find((entry) => entry.chain === "bsc")).toMatchObject({ attempted: 1, enriched: 0 });
    expect(result.telemetry.find((entry) => entry.chain === "ethereum")).toMatchObject({
      attempted: 127, enriched: 0, dropReasons: { "enrichment-cap": 2, "source-failure": 127 },
    });
    expect([...ethereum, bsc].every((pool) => pool.extra?.measuredExecutionTarget === undefined)).toBe(true);
    expect([...ethereum, bsc].every((pool) => pool.extra?.measuredExecutionTargetDeferred)).toBe(true);
  });
  it("does not defer pools of a group too large to come round while a quote lasts", async () => {
    rpc.fetchEvmBlockNumber.mockResolvedValue(null);
    const ethereum = listed(257);
    const bsc = row("pancakeswap", "bsc");
    await enrich([...ethereum, bsc]);
    expect(ethereum.some((pool) => pool.extra?.measuredExecutionTargetDeferred)).toBe(false);
    expect(bsc.extra?.measuredExecutionTargetDeferred).toBe(true);
  });
  it("does not call a pool deferred once the factory has refused it", async () => {
    answers("pancakeswap-v3-quoter-v2", "bsc", 100, addr(9));
    const pool = row("pancakeswap", "bsc", "cg-cl-1bp");
    expect((await enrich([pool])).telemetry[0]?.dropReasons).toEqual({ "descriptor-builder-unresolved": 1 });
    expect(pool.extra?.measuredExecutionTargetDeferred).toBeUndefined();
  });
  it("clips capture to the original event deadline after a readiness wait", async () => {
    const deadline = createSlotDeadline(Date.now());
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline.platformDeadlineMs - 10_000);
    try {
      answers();
      await enrich([row("uniswap-v3", "ethereum")], deadline);
      expect(multicall.mock.calls[0]![3].deadlineMs).toBe(deadline.platformDeadlineMs);
    } finally {
      clock.mockRestore();
    }
  });
  it("does not issue capture requests after the executing event expires", async () => {
    const deadline = createSlotDeadline(Date.now() - 3_600_000);
    expect(await enrich([row("uniswap-v3", "ethereum")], deadline))
      .toMatchObject({ exactPoolCount: 0, exactCapableAssets: [], telemetry: [{ candidates: 1, attempted: 0, enriched: 0, dropReasons: { "deadline-exhausted": 1 } }] });
    expect(rpc.fetchEvmBlockNumber).not.toHaveBeenCalled();
  });

  it.each(["cg-concentrated", "cg-cl-1bp", "cg-cl-5bp"])("resolves Pancake %s using factory identity, not display fee", async (poolType) => {
    answers("pancakeswap-v3-quoter-v2", "bsc", 2500);
    const pool = row("pancakeswap", "bsc", poolType);
    expect(await enrich([pool])).toMatchObject({ exactPoolCount: 1, exactCapableAssets: ["usdc-circle"], telemetry: [BSC_ENRICHED] });
    expect(pool.extra?.measuredExecutionTarget).toMatchObject({ adapterProfileId: "pancakeswap-v3-quoter-v2", feePips: 2500, retainedTvlUsd: 500_000 });
  });
  it.each([["uniswap-v3-quoter-v2", "uniswap-v3", "base"], ["uniswap-v3-quoter-v2", "uniswap-v3", "xlayer"], ["uniswap-v3-quoter-v2", "uniswap-v3", "monad"],
    ["hyperswap-v3-quoter-v2", "hyperswap-v3", "hyperevm"], ["kodiak-v3-quoter-v2", "kodiak-v3", "berachain"], ["pancakeswap-v3-quoter-v2", "pancakeswap", "monad"]])(
    "collects shadow %s (%s/%s) without scoring admission", async (profile, project, chain) => {
      answers(profile, chain, 100);
      const pool = row(project, chain);
      expect(await enrich([pool])).toMatchObject({ exactPoolCount: 1, exactCapableAssets: [] });
      const target = pool.extra?.measuredExecutionTarget;
      expect(target).toMatchObject({ adapterProfileId: profile, protocol: project, chain });
      expect(isDexMeasuredExecutionDeploymentScoreEligible(profile, chain)).toBe(false);
      if (profile === "hyperswap-v3-quoter-v2") {
        expect(target?.feePips).toBe(100);
        expect(target?.tickSpacing).toBeUndefined();
        expect(decodeFunctionData({ abi: ABI, data: encodeV3FactoryGetPool(target!) }).args?.[2]).toBe(100);
        const quoteAbi = parseAbi(["function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256,uint160,uint32,uint256)"]);
        expect(decodeFunctionData({ abi: quoteAbi, data: encodeQuoterV2ExactInputSingle(target!, 1_000_000n) }).args?.[0]).toMatchObject({ fee: 100 });
      }
    },
  );
  it("keeps a fingerprint with multiple possible physical pools unresolved", async () => {
    const pool = row("uniswap-v3", "ethereum", "cg-concentrated", `fp:ethereum:uniswap-v3:${TOKEN0}:${TOKEN1}`);
    expect(await enrich([pool])).toEqual({ exactPoolCount: 0, exactCapableAssets: [], telemetry: [], positionUpdates: [] });
    expect(pool.extra?.measuredExecutionTarget).toBeUndefined();
    expect(rpc.fetchEvmBlockNumber).not.toHaveBeenCalled();
  });
  it("excludes non-CL V2/stableswap rows and untracked-counterparty PancakeSwap rows before the capture cap", async () => {
    const u = addr(5);
    answers("pancakeswap-v3-quoter-v2", "bsc", 100);
    answers("uniswap-v3-quoter-v2", "ethereum", 100, u);
    const v3Tracked = row("pancakeswap", "bsc", "cg-cl-1bp"), v2Amm = row("pancakeswap", "bsc", "cg-amm", `bsc:${addr(2)}`), v3Untracked = row("pancakeswap", "bsc", "cg-cl-1bp", `bsc:${u}`);
    const chainAddressToId = new Map([...input("pancakeswap-v3-quoter-v2", "bsc").chainAddressToId, [`ethereum:${TOKEN0}`, "usdc-circle"], [`ethereum:${TOKEN1}`, "usdt-tether"]]);
    const result = await enrich(
      [v3Tracked, v2Amm, row("pancakeswap", "bsc", "cg-stable-amm", `bsc:${addr(3)}`), row("aerodrome", "base", "cg-amm", `base:${addr(4)}`), v3Untracked, row("uniswap-v3", "ethereum", "cg-concentrated", `ethereum:${u}`)],
      { chainAddressToId, capturedAt: 1_791_187_200, untrackedCounterpartyPoolKeys: new Set([`bsc:${u}`, `ethereum:${u}`]) },
    );
    expect(result.telemetry).toEqual([BSC_ENRICHED, { ...BSC_ENRICHED, adapterProfileId: "uniswap-v3-quoter-v2", chain: "ethereum" }]);
    expect([v3Tracked.extra?.measuredExecutionTarget?.feePips, v2Amm.extra?.measuredExecutionTarget, v3Untracked.extra?.measuredExecutionTarget]).toEqual([100, undefined, undefined]);
  });
  it("skips score-ineligible shadow deployments when includeShadowDeployments is false", async () => {
    answers("pancakeswap-v3-quoter-v2", "bsc", 100);
    const active = row("pancakeswap", "bsc", "cg-cl-1bp"), shadow = row("pancakeswap", "monad");
    expect((await enrich([active, shadow], { includeShadowDeployments: false })).telemetry).toEqual([BSC_ENRICHED]);
    expect([active.extra?.measuredExecutionTarget != null, shadow.extra?.measuredExecutionTarget]).toEqual([true, undefined]);
    const monadMap = new Map([[`monad:${TOKEN0}`, "usd0-usual"], [`monad:${TOKEN1}`, "usdc-circle"]]), trusted = new Map([["usdc-circle", 1]]);
    const mkPo = () => createPricingOnlyCapture({ trustedPriceById: trusted, pricingOnlySizingPriceById: new Map([["usd0-usual", 0.99]]), chainAddressToId: monadMap });
    const s = { ...row("pancakeswap", "monad"), tvlUsd: 150_000 }, dirKey = `usd0-usual|monad:${POOL}`;
    for (const [bal, expected] of [[1_000_000n, 1], [12_500n, 0]] as const) {
      const { binding } = answers("pancakeswap-v3-quoter-v2", "monad", 100);
      binding[3] = receipt("cl-0-token-0-balance", "balanceOf", bal * 10n ** 6n);
      binding[4] = receipt("cl-0-token-1-balance", "balanceOf", bal * 10n ** 6n);
      const pricingOnly = mkPo();
      const out = await enrich([s], { includeShadowDeployments: false, metrics: new Map([["usd0-usual", { pools: [s] } as SourcePoolGraph]]), chainAddressToId: monadMap, stablecoinPriceById: trusted, pricingOnly });
      expect([out.telemetry.length, s.extra?.measuredExecutionTarget, pricingOnly.targets.size, pricingOnly.evictedKeys.has(dirKey)]).toEqual([0, undefined, expected, expected === 0]);
      if (expected) {
        const seeded = [...pricingOnly.targets.values()][0]!;
        expect(seeded.retainedTvlUsd).toBe(150_000);
        // Fresh $25k read evicts an existing $150k seed and records eviction for catalog merge.
        const { binding: low } = answers("pancakeswap-v3-quoter-v2", "monad", 100);
        low[3] = receipt("cl-0-token-0-balance", "balanceOf", 12_500n * 10n ** 6n);
        low[4] = receipt("cl-0-token-1-balance", "balanceOf", 12_500n * 10n ** 6n);
        await enrich([s], { includeShadowDeployments: false, metrics: new Map([["usd0-usual", { pools: [s] } as SourcePoolGraph]]), chainAddressToId: monadMap, stablecoinPriceById: trusted, pricingOnly });
        expect([pricingOnly.targets.size, pricingOnly.evictedKeys.has(dirKey)]).toEqual([0, true]);
      }
    }
    // Off-slot pricing-only shadow pools never take slots from scored groups, skip <$50K, and order by TVL desc.
    rpc.fetchEvmBlockNumber.mockReset().mockResolvedValue(null);
    const po = mkPo(), shadowPools = Array.from({ length: 20 }, (_, i) => ({ ...row("pancakeswap", "monad", "cg-concentrated", `monad:${addr(500 + i)}`), tvlUsd: i < 10 ? 12_000 : 100_000 + i * 1_000 }));
    const crowded = await enrich(listed(130), { includeShadowDeployments: false, metrics: new Map([["usdc-circle", { pools: listed(130) } as SourcePoolGraph], ["usd0-usual", { pools: shadowPools } as SourcePoolGraph]]), chainAddressToId: new Map([...input().chainAddressToId, ...monadMap]), stablecoinPriceById: new Map([...input().trackedStablecoinPrices]), pricingOnly: po });
    expect(crowded.telemetry.find((e) => e.chain === "ethereum")?.attempted).toBe(128);
    expect(rpc.fetchEvmBlockNumber.mock.calls.every(([chain]) => chain === "ethereum")).toBe(true);
    rpc.fetchEvmBlockNumber.mockResolvedValue(25_000_000); multicall.mockReset().mockResolvedValue([]);
    const low = { ...row("pancakeswap", "monad", "cg-concentrated", `monad:${addr(601)}`), tvlUsd: 12_000 };
    const mid = { ...row("pancakeswap", "monad", "cg-concentrated", `monad:${addr(602)}`), tvlUsd: 80_000 };
    const top = { ...row("pancakeswap", "monad", "cg-concentrated", `monad:${addr(603)}`), tvlUsd: 300_000 };
    await enrich([low, mid, top], { includeShadowDeployments: false, metrics: new Map([["usd0-usual", { pools: [low, mid, top] } as SourcePoolGraph]]), chainAddressToId: monadMap, stablecoinPriceById: trusted, pricingOnly: po });
    const readAddrs = multicall.mock.calls.flatMap(([, calls]) => calls.filter((c: { label: string }) => c.label.endsWith("-factory")).map((c: { target: string }) => c.target));
    expect(readAddrs).toEqual([addr(603), addr(602)]);
    // Unsized coin + verified $25K or [0n,0n] drains evict; missing quote price, failed subcall, non-quote pair, or stale display TVL retains.
    const ethMap = new Map([[`ethereum:${TOKEN0}`, "dola-inverse-finance"], [`ethereum:${TOKEN1}`, "usdc-circle"]]);
    const ePool = { ...row("uniswap-v3", "ethereum"), tvlUsd: 150_000 }, eDir = `dola-inverse-finance|ethereum:${POOL}`;
    for (const [mode, wantEvict] of [["unsized-low", true], ["drained", true], ["no-quote-price", false], ["bad-subcall", false], ["non-quote-low", false], ["stale-display-low", false]] as const) {
      const { binding } = answers("uniswap-v3-quoter-v2", "ethereum", 100);
      if (mode === "unsized-low" || mode === "non-quote-low") { binding[3] = receipt("cl-0-token-0-balance", "balanceOf", 12_500n * 10n ** 6n); binding[4] = receipt("cl-0-token-1-balance", "balanceOf", 12_500n * 10n ** 6n); }
      if (mode === "drained") { binding[3] = receipt("cl-0-token-0-balance", "balanceOf", 0n); binding[4] = receipt("cl-0-token-1-balance", "balanceOf", 0n); }
      if (mode === "bad-subcall") binding[4] = { label: "cl-0-token-1-balance", success: false, returnData: "0x" };
      const tPrices = mode === "no-quote-price" ? new Map([["usdt-tether", 1]]) : mode === "non-quote-low" ? new Map([["dola-inverse-finance", 1]]) : trusted;
      const addrMap = mode === "non-quote-low" ? new Map([[`ethereum:${TOKEN0}`, "dola-inverse-finance"]]) : ethMap;
      const sizing = mode === "unsized-low" ? new Map<string, number>() : new Map([["dola-inverse-finance", 0.99]]);
      const pRow = mode === "stale-display-low" ? { ...ePool, tvlUsd: 25_000 } : ePool;
      const pCapture = createPricingOnlyCapture({ trustedPriceById: tPrices, pricingOnlySizingPriceById: sizing, chainAddressToId: addrMap });
      await enrich([pRow], { metrics: new Map([["dola-inverse-finance", { pools: [pRow] } as SourcePoolGraph]]), chainAddressToId: addrMap, stablecoinPriceById: tPrices, pricingOnly: pCapture });
      expect(pCapture.evictedKeys.has(eDir), mode).toBe(wantEvict);
    }
  });
});

describe("bounded quote identity rotation", () => {
  const fixtures = setupSqliteFixtures(afterEach);
  /** One hourly run with a durable stage; returns the pools it read. */
  async function probe(db: D1Database, hour: number, pools: PoolEntry[]) {
    multicall.mockReset().mockResolvedValue([]);
    const { positionUpdates } = await enrich(pools, { db, capturedAt: hour * 3600 });
    await acknowledgeDexSourcePagination(db, positionUpdates);
    return multicall.mock.calls.flatMap(([, calls]) =>
      calls.filter((call: { label: string }) => call.label.endsWith("-factory")).map((call: { target: string }) => call.target));
  }

  it("reaches every listed pool within the same number of runs while the pool count changes", async () => {
    const { db } = fixtures.open();
    // 340 pools at 128 a run come round in three runs. The first 260 are listed throughout.
    const lastRead = new Map(Array.from({ length: 260 }, (_, index) => [addr(index + 1), -1]));
    for (const [hour, count] of [300, 290, 330, 301, 299, 340, 310, 260, 335, 300].entries()) {
      const pools = listed(count);
      const read = await probe(db, hour, hour % 2 ? pools.reverse() : pools);
      expect(read).toHaveLength(128);
      for (const address of read) if (lastRead.has(address)) lastRead.set(address, hour);
      expect(Math.min(...lastRead.values())).toBeGreaterThanOrEqual(hour - 2);
    }
  });

  it("resumes after a pool that left the list, and retries a failed read once", async () => {
    const { db } = fixtures.open();
    const position = async () => (await readDexSourcePaginationState(db, "quoter-v2-enrichment:uniswap-v3-quoter-v2:ethereum")).cursor;
    await probe(db, 0, listed(300));
    expect(await position()).toBe(addr(128));
    const rest = listed(300).filter((pool) => !pool.poolId.endsWith(addr(128)));
    for (const [hour, at] of [[1, 128], [2, 256], [3, 256]] as const) {
      rpc.fetchEvmBlockNumber.mockResolvedValueOnce(null);
      await probe(db, hour, rest);
      expect(await position()).toBe(addr(at));
    }
    expect((await probe(db, 4, rest))[0]).toBe(addr(257));
  });

  it("leads with the scored group a stopped run missed or cut short, shadow last", async () => {
    const { db } = fixtures.open();
    const pools = [...["bsc", "monad"].map((chain) => row("pancakeswap", chain)), ...listed(2)];
    const answered: string[] = [];
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    for (const [hour, seconds] of [91, 50, 50, 50, 1].entries()) {
      const end = now + 90_000;
      rpc.fetchEvmBlockNumber.mockImplementation(async (chain) => {
        now += seconds * 1000;
        if (now >= end) return null;
        answered.push(`${hour} ${chain}`);
        return 25_000_000;
      });
      await probe(db, hour + 1, pools);
    }
    clock.mockRestore();
    expect(answered).toEqual(["1 ethereum", "2 bsc", "3 ethereum", "4 bsc", "4 ethereum", "4 monad"]);
  });
});
