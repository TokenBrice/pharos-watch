import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionResult, parseAbi, parseAbiParameters } from "viem/utils";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { initSourcePoolGraph } from "../pool-helpers";
import { attachSubgraphUniswapV4ExecutionTargets, enrichUniswapV4ExecutionTargets, readUniswapV4ExecutionCandidate } from "../uniswap-v4-identity";
import { computeUniswapV4PoolId, getUniswapV4Deployment, UNISWAP_V4_HOOK_FREE_ADDRESS } from "../../measured-execution/uniswap-v4";
import { isDexMeasuredExecutionTargetScoreEligible } from "../../measured-execution/admission";
import type { PoolEntry, LlamaPool } from "../types";
import { createSlotDeadline } from "../../../lib/cron-timeouts";
import type { EvmRpcOptions } from "../../../lib/evm-rpc";
import { attachDefiLlamaPoolIdentities } from "../defillama-v4-identity";
import { DEFILLAMA_POOL_OLD_CAPTURES } from "./fixtures/pool-value-captures";
import { buildPrimaryPoolKey } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import type { DexExecutionTargetFactoryInput } from "../execution-target-registry";
import { buildUniswapV4RegisteredExecutionTarget } from "../execution-targets/uniswap-v4";
import { buildUniswapV4ExecutionCandidateKey, buildUniswapV4MeasuredExecutionTarget, createPricingOnlyCapture, type UniswapV4ExecutionCandidate } from "../../measured-execution/inventory";
import { UNISWAP_V4_CANDIDATE_SNAPSHOT_MAX_AGE_SEC } from "../constants";
import { reconcileUniswapV4CandidateSnapshots, uniswapV4CandidateSnapshotCacheKey } from "../uniswap-v4-candidate-snapshot";

const TOKEN0 = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN1 = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const BLOCK = 26_088_668;
const BLOCK_HASH = `0x${"ab".repeat(32)}` as `0x${string}`;
const KEY = { currency0: TOKEN0, currency1: TOKEN1, feePips: 5, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS } as const;
const POOL_ID = computeUniswapV4PoolId(KEY);
const EVENT_ABI = parseAbi(["event Initialize(bytes32 indexed id,address indexed currency0,address indexed currency1,uint24 fee,int24 tickSpacing,address hooks,uint160 sqrtPriceX96,int24 tick)"]);
const STATE_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);
const TOKEN_ABI = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
type InitializePoolKey = Parameters<typeof computeUniswapV4PoolId>[0];

function initializeLog(chain = "ethereum", key: InitializePoolKey = KEY) {
  return {
    address: getUniswapV4Deployment(chain)!.poolManagerAddress, blockNumber: "0x17d1327", blockHash: BLOCK_HASH, removed: false,
    topics: encodeEventTopics({ abi: EVENT_ABI, eventName: "Initialize", args: { id: computeUniswapV4PoolId(key), currency0: key.currency0, currency1: key.currency1 } }),
    data: encodeAbiParameters(parseAbiParameters("uint24,int24,address,uint160,int24"), [key.feePips, key.tickSpacing, key.hookAddress, 2n ** 96n, 0]),
  };
}

const enc = (abi: typeof STATE_ABI | typeof TOKEN_ABI, functionName: string, result: unknown) => encodeFunctionResult({ abi, functionName: functionName as never, result: result as never });
const HOOKED = "0x0000000000000000000000000000000000000080" as const;
const enrich = enrichUniswapV4ExecutionTargets;
const mkCand = (chain: string, feePips = 5, tickSpacing = 1, hookAddress: `0x${string}` = UNISWAP_V4_HOOK_FREE_ADDRESS, tvlUsd = 1e6): UniswapV4ExecutionCandidate => ({
  chain, poolId: computeUniswapV4PoolId({ currency0: TOKEN0, currency1: TOKEN1, feePips, tickSpacing, hookAddress }),
  hookAddress, feePips, tickSpacing, activeLiquidity: "1000000", tvlUsd, token0Price: 1, token1Price: 1,
  tokens: [{ address: TOKEN0, symbol: "USDC", decimals: 6 }, { address: TOKEN1, symbol: "USDT", decimals: 6 }],
});

function fixture(chain = "ethereum") {
  const timestamp = Math.floor(Date.now() / 1_000) - 60, deployment = getUniswapV4Deployment(chain)!;
  const d = {
    blockNumber: vi.fn().mockResolvedValue(BLOCK),
    header: vi.fn().mockResolvedValue({ number: BLOCK, timestamp, hash: BLOCK_HASH }),
    verify: vi.fn().mockResolvedValue({ ok: true }),
    rpcBatch: vi.fn().mockResolvedValue([[initializeLog(chain)]]),
    storage: vi.fn().mockResolvedValue(null),
    multicall: vi.fn().mockResolvedValue([
      { label: "slot0", success: true, returnData: enc(STATE_ABI, "getSlot0", [2n ** 96n, 0, 0, KEY.feePips]) },
      { label: "liquidity", success: true, returnData: enc(STATE_ABI, "getLiquidity", 10_000_000_000n) },
      { label: "decimals0", success: true, returnData: enc(TOKEN_ABI, "decimals", 6) },
      { label: "symbol0", success: true, returnData: enc(TOKEN_ABI, "symbol", "USDC") },
      { label: "decimals1", success: true, returnData: enc(TOKEN_ABI, "decimals", 6) },
      { label: "symbol1", success: true, returnData: enc(TOKEN_ABI, "symbol", "USDT") },
    ]),
  };
  const pool: PoolEntry = {
    poolId: `${chain}:${POOL_ID}`, chain, project: "uniswap-v4", source: "cg_onchain", poolType: "cg-concentrated", symbol: "USDC / USDT 0.00%", tvlUsd: 2e6,
    volumeUsd1d: null, extra: { measurement: { tvlMeasured: true, volumeMeasured: false, balanceMeasured: false, maturityMeasured: false, priceMeasured: true, synthetic: false } },
  };
  const metric = initSourcePoolGraph("usdc-circle", "USDC");
  metric.pools.push(pool);
  return {
    input: {
      metrics: new Map([["usdc-circle", metric]]), chainRpcs: new Map(), dependencies: d,
      chainAddressToId: new Map([[`${chain}:${TOKEN0}`, "usdc-circle"], [`${chain}:${TOKEN1}`, "usdt-tether"]]),
      stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]),
    },
    d, deployment, pool, timestamp,
  };
}
const readCand = (f: ReturnType<typeof fixture>, rpcOptions: EvmRpcOptions = {}) =>
  readUniswapV4ExecutionCandidate({ deployment: f.deployment, poolId: POOL_ID, retainedTvlUsd: 2e6, blockNumber: BLOCK, rpcOptions, dependencies: f.d });

describe("on-chain V4 PoolKey resolution", () => {
  it("rejects hooked, ambiguous, removed, foreign-manager and hash-inconsistent events", async () => {
    const log = initializeLog(), hooked: InitializePoolKey = { ...KEY, hookAddress: HOOKED };
    const cases: Array<{ logs: unknown[]; poolId?: `0x${string}` }> = [
      { logs: [] },
      { logs: [log, log] },
      { logs: [{ ...log, removed: true }] },
      { logs: [{ ...log, address: TOKEN0 }] },
      { logs: [initializeLog("ethereum", hooked)], poolId: computeUniswapV4PoolId(hooked) },
      { logs: [{ ...log, data: initializeLog("ethereum", { ...KEY, feePips: 100 }).data }] },
    ];
    for (const { logs, poolId = POOL_ID } of cases) {
      const f = fixture();
      f.d.rpcBatch.mockResolvedValueOnce([logs]);
      expect(await readUniswapV4ExecutionCandidate({
        deployment: f.deployment, poolId, retainedTvlUsd: 2e6, blockNumber: BLOCK, rpcOptions: {}, dependencies: f.d,
      })).toBeNull();
      expect(f.d.multicall).not.toHaveBeenCalled();
    }
  });

  it("finds the exact Initialize block from authoritative state when an RPC refuses an all-history log range", async () => {
    const f = fixture("tempo"), birthBlock = 25_000_001;
    f.d.rpcBatch.mockResolvedValueOnce(null).mockResolvedValueOnce([[{ ...initializeLog("tempo"), blockNumber: `0x${birthBlock.toString(16)}` }]]);
    f.d.storage.mockImplementation(async (_c, _m, _s, b) => `0x${(b < birthBlock ? 0n : 2n ** 96n).toString(16).padStart(64, "0")}`);
    expect(await readCand(f, { stateBlockHash: BLOCK_HASH })).toMatchObject({ poolId: POOL_ID, feePips: 5, tickSpacing: 1 });
    const range = f.d.rpcBatch.mock.calls[1]![1][0].params[0];
    expect([range.fromBlock, range.toBlock]).toEqual([`0x${birthBlock.toString(16)}`, `0x${birthBlock.toString(16)}`]);
    expect(f.d.storage.mock.calls.length).toBeLessThanOrEqual(34);
    expect(f.d.storage.mock.calls.find((call) => call[3] !== BLOCK)?.[4].stateBlockHash).toBeUndefined();
  });

  it("does not interpret an unavailable archive read as pre-initialization zero", async () => {
    const f = fixture("tempo");
    f.d.rpcBatch.mockResolvedValueOnce(null);
    expect(await readCand(f)).toBeNull();
    expect(f.d.multicall).not.toHaveBeenCalled();
  });

  it("requires the current StateView fee and positive in-range liquidity", async () => {
    for (const badState of ["fee", "liquidity", "undecodable"] as const) {
      const f = fixture(), rows = await f.d.multicall();
      if (badState === "fee") rows[0].returnData = enc(STATE_ABI, "getSlot0", [2n ** 96n, 0, 0, 100]);
      if (badState === "liquidity") rows[1].returnData = enc(STATE_ABI, "getLiquidity", 0n);
      if (badState === "undecodable") rows[2].returnData = "0x";
      expect(await readCand(f)).toBeNull();
    }
  });
});

describe("retained V4 target recovery", () => {
  const fixtures = setupSqliteFixtures(afterEach);
  it("clips identity recovery to the original executing event after waits", async () => {
    const deadline = createSlotDeadline(Date.now()), clock = vi.spyOn(Date, "now").mockReturnValue(deadline.platformDeadlineMs - 10_000);
    try {
      const f = fixture();
      await enrich({ ...f.input, deadline });
      expect(f.d.blockNumber).toHaveBeenCalledWith("ethereum", expect.objectContaining({ deadlineMs: deadline.platformDeadlineMs }));
    } finally { clock.mockRestore(); }
  });

  it("does not start identity recovery after the executing event expires", async () => {
    const f = fixture();
    expect(await enrich({ ...f.input, deadline: createSlotDeadline(Date.now() - 3_600_000) }))
      .toMatchObject([{ candidates: 1, attempted: 0, enriched: 0, dropReasons: { "runtime-deadline-exceeded": 1 } }]);
    expect([f.d.blockNumber.mock.calls.length, f.pool.extra?.measuredExecutionTarget]).toEqual([0, undefined]);
  });

  it("turns cg_onchain and dl retained pools into exact targets without altering provider measurements", async () => {
    for (const source of ["cg_onchain", "dl"] as const) {
      const f = fixture();
      f.pool.source = source;
      if (source === "dl") f.pool.poolType = "generic";
      expect(await enrich(f.input)).toMatchObject([{ chain: "ethereum", candidates: 1, attempted: 1, enriched: 1, dropReasons: {} }]);
      expect(f.d.verify).toHaveBeenCalledWith(expect.objectContaining({ deployment: f.deployment, blockNumber: BLOCK, blockHash: BLOCK_HASH }));
      expect(f.pool.extra?.measuredExecutionTarget).toMatchObject({ poolId: `ethereum:${POOL_ID}`, poolTokenAddresses: [TOKEN0, TOKEN1], feePips: 5, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS, capturedAt: f.timestamp });
      expect([f.pool.extra?.executionCapabilityGate, f.pool.extra?.measurement?.balanceMeasured, f.d.rpcBatch.mock.calls[0]![1][0].params[0].topics[1]]).toEqual([undefined, false, POOL_ID]);
      expect(f.pool).toMatchObject({ source, tvlUsd: 2e6, volumeUsd1d: null });
    }
  });

  it.each(["base", "bsc", "polygon", "arbitrum", "tempo"])("keeps recovered %s shadow-only", async (chain) => {
    const f = fixture(chain);
    await enrich(f.input);
    expect(f.pool.extra?.measuredExecutionTarget).toBeDefined();
    expect(isDexMeasuredExecutionTargetScoreEligible(f.pool.extra!.measuredExecutionTarget!)).toBe(false);
  });

  it("accepts an exact bare PoolId without a chain prefix", async () => {
    const f = fixture();
    f.pool.poolId = POOL_ID;
    await enrich(f.input);
    expect(f.pool.extra?.measuredExecutionTarget).toBeDefined();
  });

  it("fails closed before PoolKey reads when deployment verification fails", async () => {
    const f = fixture("base");
    f.d.verify.mockResolvedValue({ ok: false, reason: "pool-manager-code-hash-mismatch" });
    expect(await enrich(f.input)).toMatchObject([{ chain: "base", candidates: 1, attempted: 1, enriched: 0, dropReasons: { "pool-manager-code-hash-mismatch": 1 } }]);
    expect([f.pool.extra?.measuredExecutionTarget, f.pool.extra?.executionCapabilityGate?.reason, f.pool.extra?.measuredExecutionDiagnostic?.detail, f.d.rpcBatch.mock.calls.length]).toEqual([undefined, "target-unresolved", "pool-manager-code-hash-mismatch", 0]);
  });

  it("keeps an ambiguous Initialize result target-unresolved", async () => {
    const f = fixture();
    f.d.rpcBatch.mockResolvedValue([[initializeLog(), initializeLog()]]);
    await enrich(f.input);
    expect([f.pool.extra?.measuredExecutionTarget, f.pool.extra?.executionCapabilityGate?.reason, f.d.multicall.mock.calls.length]).toEqual([undefined, "target-unresolved", 0]);
  });

  it.each(["requests", "deadline"] as const)("reserves final header admission when identity %s run out", async (limit) => {
    const f = fixture(), secondKey = { ...KEY, feePips: 100 };
    const second: PoolEntry = { ...f.pool, poolId: `ethereum:${computeUniswapV4PoolId(secondKey)}`, tvlUsd: 1e6, extra: { ...f.pool.extra } };
    f.input.metrics.get("usdc-circle")!.pools.push(second);
    const rows = await f.d.multicall();
    f.d.multicall.mockClear();
    let nowMs = Date.now(), physicalRequests = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const admit = (o: EvmRpcOptions) => (o.beforeRequest?.("https://rpc.example.invalid") === false ? false : (++physicalRequests, true));
    f.d.header.mockImplementation(async (_c, _b, o) => admit(o) ? { number: BLOCK, timestamp: f.timestamp, hash: BLOCK_HASH } : null);
    f.d.verify.mockImplementation(async ({ rpcBudget }) => { if (limit === "requests") { expect(rpcBudget.tryConsume(379)).toBe(true); physicalRequests += 379; } return { ok: true }; });
    f.d.rpcBatch.mockImplementation(async (_c, calls, o) => {
      const s2 = calls[0].params[0].topics[1] !== POOL_ID;
      if (limit === "deadline" && s2) nowMs = o.deadlineMs;
      return admit(o) ? [[initializeLog("ethereum", s2 ? secondKey : KEY)]] : null;
    });
    f.d.multicall.mockImplementation(async (_c, _calls, _b, o) => admit(o) ? rows : null);
    try {
      const telemetry = await enrich(f.input), reason = limit === "requests" ? "request-budget-exhausted" : "runtime-deadline-exceeded";
      expect([!!f.pool.extra?.measuredExecutionTarget, second.extra?.measuredExecutionTarget, second.extra?.measuredExecutionDiagnostic?.detail]).toEqual([true, undefined, reason]);
      expect(telemetry).toMatchObject([{ enriched: 1, dropReasons: { [reason]: 1 } }]);
      expect(telemetry[0].dropReasons["identity-block-reorg-or-unavailable"]).toBeUndefined();
      expect(physicalRequests).toBeLessThanOrEqual(384);
      expect(f.d.header).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); }
  });

  it("does not publish pending targets after a pinned-block reorg", async () => {
    const f = fixture();
    f.d.header.mockResolvedValueOnce({ number: BLOCK, timestamp: f.timestamp, hash: BLOCK_HASH }).mockResolvedValueOnce({ number: BLOCK, timestamp: f.timestamp, hash: `0x${"cd".repeat(32)}` });
    await enrich(f.input);
    expect([f.pool.extra?.measuredExecutionTarget, f.pool.extra?.measuredExecutionDiagnostic?.detail]).toEqual([undefined, "identity-block-reorg-or-unavailable"]);
  });

  it("refuses fingerprints, foreign chain prefixes, untracked inputs, and decayed rows", async () => {
    for (const mode of ["fingerprint", "foreign-chain", "long-prefix", "extra-colon", "wrong-asset", "decayed"] as const) {
      const f = fixture();
      if (mode === "fingerprint") f.pool.poolId = `fp:ethereum:${POOL_ID}`;
      if (mode === "foreign-chain") f.pool.poolId = `base:${POOL_ID}`;
      if (mode === "long-prefix") f.pool.poolId = `ethereum${"a".repeat(1e4)}:${POOL_ID}`;
      if (mode === "extra-colon") f.pool.poolId = `ethereum::${POOL_ID}`;
      if (mode === "wrong-asset") f.input.chainAddressToId.delete(`ethereum:${TOKEN0}`);
      if (mode === "decayed") f.pool.extra!.measurement!.decayed = true;
      await enrich(f.input);
      expect(f.pool.extra?.measuredExecutionTarget).toBeUndefined();
    }
  });

  it("skips shadow chains when includeShadowDeployments is false", async () => {
    const f = fixture("base");
    expect([await enrich({ ...f.input, includeShadowDeployments: false }), f.d.blockNumber.mock.calls.length, f.pool.extra?.measuredExecutionTarget]).toEqual([[], 0, undefined]);
  });

  const addBase = (f: ReturnType<typeof fixture>, tvlUsd = 2e6, front = false) => {
    const p: PoolEntry = { ...f.pool, chain: "base", poolId: `base:${POOL_ID}`, tvlUsd, extra: { measurement: { ...f.pool.extra!.measurement! } } };
    const pools = f.input.metrics.get("usdc-circle")!.pools;
    if (front) pools.unshift(p); else pools.push(p);
    f.input.chainAddressToId.set(`base:${TOKEN0}`, "usdc-circle").set(`base:${TOKEN1}`, "usdt-tether");
    return p;
  };

  it("prioritizes ethereum over shadow pools and reports exhausted budget", async () => {
    const f = fixture(), basePool = addBase(f, 3e9, true), chains: string[] = [];
    f.d.blockNumber.mockImplementation(async (c) => (chains.push(c), BLOCK));
    f.d.verify.mockImplementation(async ({ rpcBudget }) => (rpcBudget.tryConsume(382), { ok: true }));
    expect(await enrich({ ...f.input, includeShadowDeployments: true })).toMatchObject([
      { chain: "base", attempted: 0, enriched: 0, dropReasons: { "request-budget-exhausted": 1 } },
      { chain: "ethereum", enriched: 1, dropReasons: {} },
    ]);
    expect([chains, !!f.pool.extra?.measuredExecutionTarget, basePool.extra?.measuredExecutionDiagnostic?.detail]).toEqual([["ethereum"], true, "request-budget-exhausted"]);
  });

  it("attaches subgraph candidates to staged pools and fails closed on duplicates", () => {
    const f = fixture(), basePool = addBase(f);
    const run = (m: Map<string, UniswapV4ExecutionCandidate[]>) => attachSubgraphUniswapV4ExecutionTargets({ ...f.input, uniswapV4ExecutionCandidates: m, capturedAt: f.timestamp, includeShadowDeployments: false });
    expect([run(new Map([["k", [mkCand("ethereum"), mkCand("ethereum")]]])), run(new Map([["e", [mkCand("ethereum")]], ["b", [mkCand("base")]]]))]).toEqual([0, 1]);
    expect([f.pool.extra?.measuredExecutionTarget?.poolId, basePool.extra?.measuredExecutionTarget]).toEqual([`ethereum:${POOL_ID}`, undefined]);
  });

  it("evicts confirmed drained V4 pricing-only pools after header check and retains unavailable/reorged reads", async () => {
    for (const [chain, mode, want] of [["ethereum", "drained", true], ["base", "drained", true], ["ethereum", "rpc-null", false], ["ethereum", "subcall-fail", false], ["ethereum", "reorg", false]] as const) {
      const f = fixture(chain), id = "usd0-usual", dir = `${id}|${chain}:${POOL_ID}`;
      f.input.metrics = new Map([[id, { ...initSourcePoolGraph(id, "USD0"), pools: [{ ...f.pool, tvlUsd: 150_000 }] }]]);
      f.input.chainAddressToId = new Map([[`${chain}:${TOKEN0}`, id], [`${chain}:${TOKEN1}`, "usdc-circle"]]);
      f.input.stablecoinPriceById = new Map([["usdc-circle", 1]]);
      const rows = await f.d.multicall();
      if (mode === "drained") rows[1].returnData = enc(STATE_ABI, "getLiquidity", 0n);
      if (mode === "subcall-fail") rows[1] = { label: "liquidity", success: false, returnData: "0x" };
      if (mode === "rpc-null") f.d.multicall.mockResolvedValue(null);
      if (mode === "reorg") {
        rows[1].returnData = enc(STATE_ABI, "getLiquidity", 0n);
        f.d.header.mockResolvedValueOnce({ number: BLOCK, timestamp: f.timestamp, hash: BLOCK_HASH }).mockResolvedValueOnce({ number: BLOCK, timestamp: f.timestamp, hash: `0x${"cd".repeat(32)}` });
      }
      const pricingOnly = createPricingOnlyCapture({ trustedPriceById: f.input.stablecoinPriceById, pricingOnlySizingPriceById: chain === "base" ? new Map([[id, 0.99]]) : new Map(), chainAddressToId: f.input.chainAddressToId });
      await enrich({ ...f.input, includeShadowDeployments: false, pricingOnly });
      expect(pricingOnly.evictedKeys.has(dir), `${chain}:${mode}`).toBe(want);
    }
    const sub = fixture("ethereum"), sid = "usd0-usual";
    sub.input.metrics = new Map([[sid, { ...initSourcePoolGraph(sid, "USD0"), pools: [{ ...sub.pool, tvlUsd: 25_000 }] }]]);
    sub.input.chainAddressToId = new Map([[`ethereum:${TOKEN0}`, sid], [`ethereum:${TOKEN1}`, "usdc-circle"]]);
    sub.input.stablecoinPriceById = new Map([["usdc-circle", 1]]);
    const subPo = createPricingOnlyCapture({ trustedPriceById: sub.input.stablecoinPriceById, pricingOnlySizingPriceById: new Map([[sid, 0.99]]), chainAddressToId: sub.input.chainAddressToId });
    attachSubgraphUniswapV4ExecutionTargets({ ...sub.input, uniswapV4ExecutionCandidates: new Map([["k", [mkCand("ethereum")]]]), capturedAt: sub.timestamp, pricingOnly: subPo });
    expect(subPo.evictedKeys.size).toBe(0);
  });

  it("caches verified PoolKeys, skips hooked pools at 0 RPC, ignores tampered rows, and prioritizes pairs", async () => {
    const { db, sqlite } = fixtures.open(), hookedKey: InitializePoolKey = { ...KEY, hookAddress: HOOKED }, hookedId = computeUniswapV4PoolId(hookedKey);
    const makePair = () => {
      const f = fixture(), m2 = initSourcePoolGraph("usdt-tether", "USDT"), order: string[] = [];
      m2.pools.push({ ...f.pool, extra: { measurement: { ...f.pool.extra!.measurement! } } });
      const hooked: PoolEntry = { ...f.pool, poolId: `ethereum:${hookedId}`, tvlUsd: 5e8, extra: { measurement: { ...f.pool.extra!.measurement! } } };
      f.input.metrics.get("usdc-circle")!.pools.unshift(hooked);
      f.input.metrics.set("usdt-tether", m2);
      f.d.rpcBatch.mockImplementation(async (_c, calls) => { const id = calls[0].params[0].topics[1]; order.push(id); return [[initializeLog("ethereum", id === hookedId ? hookedKey : KEY)]]; });
      return { f, hooked, order };
    };
    const r1 = makePair();
    await enrich({ ...r1.f.input, db });
    expect([r1.order, !!r1.f.pool.extra?.measuredExecutionTarget, r1.hooked.extra?.measuredExecutionTarget]).toEqual([[POOL_ID, hookedId], true, undefined]);
    const r2 = makePair();
    await enrich({ ...r2.f.input, db });
    expect([r2.f.d.rpcBatch.mock.calls.length, r2.f.d.multicall.mock.calls.length, !!r2.f.pool.extra?.measuredExecutionTarget, r2.hooked.extra?.measuredExecutionDiagnostic?.detail]).toEqual([0, 1, true, "initialize-or-state-unresolved"]);
    const k = "dex-liquidity:uniswap-v4-pool-keys:v1:ethereum", row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(k) as { value: string };
    const t = JSON.parse(row.value); t.keys[POOL_ID].feePips = 999;
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(JSON.stringify(t), k);
    const r3 = makePair();
    await enrich({ ...r3.f.input, db });
    expect([r3.order, !!r3.f.pool.extra?.measuredExecutionTarget]).toEqual([[POOL_ID], true]);

    const keys: InitializePoolKey[] = [5, 10, 50, 100].map((feePips) => ({ ...KEY, feePips })), ids = keys.map(computeUniswapV4PoolId);
    const makeMulti = (subset = ids) => {
      const f = fixture();
      const pools = subset.map((id, i) => ({ ...f.pool, poolId: `ethereum:${id}`, tvlUsd: 4e6 - i * 1e5, extra: { measurement: { ...f.pool.extra!.measurement! } } }));
      f.input.metrics.get("usdc-circle")!.pools = pools;
      f.d.rpcBatch.mockImplementation(async (_c, calls) => [[initializeLog("ethereum", keys[ids.indexOf(calls[0].params[0].topics[1])]!)]]);
      let single = 0;
      f.d.multicall.mockImplementation(async (_c, calls: { label: string }[]) => {
        const fbFee = calls[0]?.label === "slot0" ? keys[single++]!.feePips : null;
        return calls.map(({ label: l }) => {
          const m = /^(?:pre|p)(\d+)-/.exec(l), i = m ? +m[1]! : 0, live = !m || !l.startsWith("pre") || i < 2;
          if (l.endsWith("slot0")) return { label: l, success: true, returnData: enc(STATE_ABI, "getSlot0", [live ? 2n ** 96n : 0n, 0, 0, fbFee ?? keys[i]!.feePips]) };
          if (l.endsWith("liquidity")) return { label: l, success: true, returnData: enc(STATE_ABI, "getLiquidity", live ? 10_000_000_000n : 0n) };
          if (l.includes("dec")) return { label: l, success: true, returnData: enc(TOKEN_ABI, "decimals", 6) };
          return { label: l, success: true, returnData: enc(TOKEN_ABI, "symbol", l.includes(TOKEN0) || l.endsWith("0") ? "USDC" : "USDT") };
        });
      });
      return f;
    };
    // Pre-screen skips eth_getLogs for empty pools 2 & 3; cached pools 0 & 1 share 1 Multicall3, falling back per-pool on null.
    const db2 = fixtures.open().db, m1 = makeMulti();
    expect(await enrich({ ...m1.input, db: db2 })).toMatchObject([{ enriched: 2, dropReasons: { "initialize-or-state-unresolved": 2 } }]);
    expect(m1.d.rpcBatch).toHaveBeenCalledTimes(2);
    const m2 = makeMulti(ids.slice(0, 2));
    expect(await enrich({ ...m2.input, db: db2 })).toMatchObject([{ enriched: 2, dropReasons: {} }]);
    expect([m2.d.rpcBatch.mock.calls.length, m2.d.multicall.mock.calls.length]).toEqual([0, 1]);
    const m3 = makeMulti(ids.slice(0, 2));
    m3.d.multicall.mockResolvedValueOnce(null);
    expect(await enrich({ ...m3.input, db: db2 })).toMatchObject([{ enriched: 2, dropReasons: {} }]);
    expect([m3.d.rpcBatch.mock.calls.length, m3.d.multicall.mock.calls.length]).toEqual([0, 3]);
  });
});

const UUID = "0899ff3d-adc8-4dae-a516-a94998db3332";
const POOL = "0xe63e32b2ae40601662f760d6bf5d771057324fbd97784fe1d3717069f7b75d45";
const TOKENS = ["0x6c3ea9036406852006290770bedfcaba0e23a0e8", "0xdc035d45d973e3ec169d2276ddab16f1e407384f"];
const row = { pool: UUID, project: "uniswap-v4", chain: "Ethereum", underlyingTokens: TOKENS, pool_old: `${POOL}-ethereum-uniswap-v4` };
function pool(): LlamaPool {
  return { ...row, poolMeta: "0.00%", tvlUsd: 100125999 } as unknown as LlamaPool;
}

describe("DefiLlama exact UUID identity", () => {
  it.each(DEFILLAMA_POOL_OLD_CAPTURES)("names the registry's own pool for %s on %s", (project, chain, template, rawId, registryId = rawId) => {
    const source = { ...row, project, chain, pool_old: template.replace("$", rawId) };
    const attach = (otherOld: string) => {
      const target = { ...pool(), project, chain };
      attachDefiLlamaPoolIdentities([target], project, { data: [source, { ...source, pool: "other", pool_old: otherOld }] });
      return buildPrimaryPoolKey(chain, target.pool, project);
    };
    expect(attach("ekubo-USDC-STRK")).toBe(buildPrimaryPoolKey(chain, registryId, project));
    expect(attach(source.pool_old)).toContain("defillama");
  });

  it("keeps a BNB Chain PancakeSwap v2 farm row, $297,702 staked of a $12.3M pool, off that pool's id", () => {
    const farm = { ...row, project: "pancakeswap-amm", chain: "BSC", pool_old: "0x16b9a82891338f9ba80e2d6970fdda79d1eb0dae" };
    expect(attachDefiLlamaPoolIdentities([{ ...pool(), ...farm }], farm.project, { data: [farm] })).toBe(0);
  });

  it("recovers the real 5-pip PYUSD/USDS identity without interpreting rounded fee metadata", () => {
    const pools = [pool()];
    expect(attachDefiLlamaPoolIdentities(pools, "uniswap-v4", { data: [{ ...row, tvlUsd: 1 }] })).toBe(1);
    expect(pools[0]).toMatchObject({ pool: POOL, poolMeta: "0.00%", tvlUsd: 100125999 });
  });
  it.each([{ ...row, pool: "another-uuid" }, { ...row, chain: "Base" }, { ...row, project: "uniswap-v3" }, { ...row, pool_old: `${POOL}-base-uniswap-v4` }, { ...row, underlyingTokens: [TOKENS[0], TOKENS[0]] }, { ...row, underlyingTokens: [TOKENS[0], TOKEN0] }])("rejects mismatched source identity %#", (invalid) => {
    const pools = [pool()];
    expect(attachDefiLlamaPoolIdentities(pools, "uniswap-v4", { data: [invalid] })).toBe(0);
    expect(pools[0]!.pool).toBe(UUID);
  });
  it("fails closed on duplicate UUIDs and malformed or over-budget payloads", () => {
    for (const payload of [{ data: [row, row] }, { data: Array(8001).fill(row) }, { data: null }, null]) {
      const pools = [pool()];
      expect(attachDefiLlamaPoolIdentities(pools, "uniswap-v4", payload)).toBe(0);
      expect(pools[0]!.pool).toBe(UUID);
    }
  });
  it("validates fluid-dex chain prefix, token fingerprint and optional poolTokenAddress", () => {
    const a = "0x836951eb21f3df98273517b7249dceff270d34bf", b = { ...row, project: "fluid-dex", pool_old: `ethereum-${a}` };
    const mk = (o: Record<string, unknown> = {}) => ({ ...pool(), ...b, ...o }) as unknown as LlamaPool;
    const ok = mk({ underlyingTokens: [TOKENS[0], `0x${"0".repeat(40)}`] });
    expect([attachDefiLlamaPoolIdentities([ok], "fluid-dex", { data: [{ ...b, poolTokenAddress: a, underlyingTokens: [TOKENS[0], `0x${"e".repeat(40)}`] }] }), ok.pool]).toEqual([1, a]);
    for (const bad of [{ pool_old: `polygon-${a}` }, { pool_old: a }, ...[TOKENS[0], 123, false, {}, ["bad"], "", "bad"].map((poolTokenAddress) => ({ poolTokenAddress })), { underlyingTokens: [TOKENS[0], TOKENS[0]] }, { underlyingTokens: [TOKENS[0]] }]) {
      const t = mk();
      expect([attachDefiLlamaPoolIdentities([t], "fluid-dex", { data: [{ ...b, ...bad }] }), t.pool]).toEqual([0, UUID]);
    }
  });
});

const CURRENCIES = [TOKEN0, TOKEN1] as const;

function exactInput(chain = "ethereum", hookAddress: `0x${string}` = UNISWAP_V4_HOOK_FREE_ADDRESS): DexExecutionTargetFactoryInput {
  const candidate = mkCand(chain, 750, 15, hookAddress);
  return {
    stablecoinId: "usdc-circle",
    context: {
      uniswapV4ExecutionCandidates: new Map([[buildUniswapV4ExecutionCandidateKey(chain, CURRENCIES, 750)!, [candidate]]]),
      chainAddressToId: new Map([[`${chain}:${TOKEN0}`, "usdc-circle"], [`${chain}:${TOKEN1}`, "usdt-tether"]]),
      symbolToChainScopedIds: new Map(), stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]),
      measuredTargetCapturedAt: 1_791_146_773,
    } as unknown as DexExecutionTargetFactoryInput["context"],
    identity: { protocol: "uniswap-v4", chainNorm: chain, poolType: "uniswap-v4-cl", pool: { ...pool(), pool: `${chain}:${candidate.poolId}`, underlyingTokens: [...CURRENCIES], poolMeta: null } } as DexExecutionTargetFactoryInput["identity"],
    enrichment: { rawContribTvl: 1e6 } as DexExecutionTargetFactoryInput["enrichment"],
  };
}

describe("V4 recovered exact PoolKey admission", () => {
  const build = buildUniswapV4RegisteredExecutionTarget;
  it.each([null, "0.08%"])("uses source fee/tick facts rather than display metadata %s", (poolMeta) => {
    const input = exactInput();
    input.identity.pool.poolMeta = poolMeta;
    const target = build(input)?.measuredExecutionTarget;
    expect(target).toMatchObject({ chain: "ethereum", feePips: 750, tickSpacing: 15, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS });
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(true);
  });

  it.each(["base", "bsc", "arbitrum", "polygon", "tempo"])("keeps recovered %s PoolKeys shadow-only", (chain) => {
    const target = build(exactInput(chain))?.measuredExecutionTarget;
    expect(target).toBeDefined();
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(false);
  });

  it("retains Unichain provider identities without a retired target", () => {
    expect(build(exactInput("unichain"))?.measuredExecutionTarget).toBeUndefined();
  });

  it("rejects hooked keys, missing currency/fee facts, and duplicate source packets", () => {
    expect(build(exactInput("ethereum", HOOKED))?.executionCapabilityGate?.reason).toBe("target-unresolved");
    for (const mutation of ["currencies", "fee", "duplicate"] as const) {
      const input = exactInput(), candidates = [...input.context.uniswapV4ExecutionCandidates.values()][0]!;
      if (mutation === "currencies") input.identity.pool.underlyingTokens = null;
      if (mutation === "fee") candidates[0]!.feePips = Number.NaN;
      if (mutation === "duplicate") input.context.uniswapV4ExecutionCandidates = new Map([[buildUniswapV4ExecutionCandidateKey("ethereum", CURRENCIES, 750)!, [...candidates, { ...candidates[0]! }]]]);
      expect(build(input)?.executionCapabilityGate?.reason).toBe("target-unresolved");
    }
  });

  it.each(["fp:ethereum:", "base:", "not-a-pool-"])("does not promote suffix with prefix %s", (prefix) => {
    const input = exactInput();
    input.identity.pool.pool = `${prefix}${input.identity.pool.pool.split(":")[1]}`;
    input.identity.pool.poolMeta = "0.075%";
    expect(build(input)?.executionCapabilityGate?.reason).toBe("target-unresolved");
  });
});

describe("reconcileUniswapV4CandidateSnapshots", () => {
  const fixtures = setupSqliteFixtures(afterEach), NOW = 1_792_761_098;
  const rec = reconcileUniswapV4CandidateSnapshots, snapKey = uniswapV4CandidateSnapshotCacheKey;
  const candMap = (...rows: UniswapV4ExecutionCandidate[]) => {
    const m = new Map<string, UniswapV4ExecutionCandidate[]>();
    for (const r of rows) { const k = buildUniswapV4ExecutionCandidateKey(r.chain, r.tokens.map((t) => t.address), r.feePips)!; m.set(k, [...(m.get(k) ?? []), r]); }
    return m;
  };
  const c4 = (ch: string, f: number) => mkCand(ch, f, 1, KEY.hookAddress, 4e6);
  const ETH_100 = c4("ethereum", 100), ETH_500 = c4("ethereum", 500), BASE_100 = c4("base", 100);
  const seed = (db: D1Database, nowSec: number, ...rows: UniswapV4ExecutionCandidate[]) => rec({ db, nowSec, chains: [...new Set(rows.map((r) => r.chain))], failedChains: new Set(), candidates: candMap(...rows), exactAnsweredPoolIdsByChain: new Map() });

  it("persists answered chains and leaves failed chains without snapshots unresolved", async () => {
    const { db, sqlite } = fixtures.open(), candidates = candMap(ETH_100, BASE_100);
    expect(await rec({ db, nowSec: NOW, chains: ["ethereum", "base"], failedChains: new Set(["base"]), candidates, exactAnsweredPoolIdsByChain: new Map() })).toEqual([
      { chain: "ethereum", outcome: "persisted", candidates: 1 }, { chain: "base", outcome: "unavailable", reason: "missing" },
    ]);
    const row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(snapKey("ethereum")) as { value: string };
    expect(JSON.parse(row.value)).toEqual({ version: 1, chain: "ethereum", fetchedAt: NOW, candidates: [ETH_100] });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(snapKey("base"))).toBeUndefined();
  });

  it("carries a failed chain's last-known-good identity without duplicating live or answered pools", async () => {
    const { db } = fixtures.open();
    await seed(db, NOW - 3_600, ETH_100, ETH_500);
    const candidates = candMap(ETH_100);
    expect(await rec({ db, nowSec: NOW, chains: ["ethereum"], failedChains: new Set(["ethereum"]), candidates, exactAnsweredPoolIdsByChain: new Map([["ethereum", new Set([ETH_500.poolId])]]) }))
      .toEqual([{ chain: "ethereum", outcome: "carried", fetchedAt: NOW - 3_600, ageSec: 3_600, candidates: 2, added: 0 }]);
    expect([...candidates.values()].flat()).toEqual([ETH_100]);
    const empty = candMap();
    await rec({ db, nowSec: NOW, chains: ["ethereum"], failedChains: new Set(["ethereum"]), candidates: empty, exactAnsweredPoolIdsByChain: new Map() });
    expect([...empty.values()].flat()).toEqual([{ ...ETH_100, carriedFromSnapshot: true }, { ...ETH_500, carriedFromSnapshot: true }]);
  });

  it("rejects a snapshot older than the named max age", async () => {
    const { db } = fixtures.open();
    await seed(db, NOW - UNISWAP_V4_CANDIDATE_SNAPSHOT_MAX_AGE_SEC - 1, ETH_100);
    const candidates = candMap();
    expect(await rec({ db, nowSec: NOW, chains: ["ethereum"], failedChains: new Set(["ethereum"]), candidates, exactAnsweredPoolIdsByChain: new Map() }))
      .toEqual([{ chain: "ethereum", outcome: "unavailable", reason: "stale" }]);
    expect(candidates.size).toBe(0);
  });

  it("lets a carried identity build only exact-pool-id targets", () => {
    const input = { stablecoinId: "usdc-circle", stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]), chainAddressToId: new Map([[`ethereum:${TOKEN0}`, "usdc-circle"], [`ethereum:${TOKEN1}`, "usdt-tether"]]), retainedTvlUsd: 4e6, capturedAt: NOW };
    const carried = { ...ETH_100, carriedFromSnapshot: true as const }, buildTgt = buildUniswapV4MeasuredExecutionTarget;
    expect(buildTgt({ ...input, candidate: ETH_100, identityMatch: "token-fee" })).not.toBeNull();
    expect(buildTgt({ ...input, candidate: carried, identityMatch: "token-fee" })).toBeNull();
    expect(buildTgt({ ...input, candidate: carried, identityMatch: "exact-pool-id" })).toMatchObject({ protocol: "uniswap-v4", carriedFromSnapshot: true });
  });
});
