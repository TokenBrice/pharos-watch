import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionResult, parseAbi, parseAbiParameters } from "viem/utils";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { initSourcePoolGraph } from "../pool-helpers";
import { attachSubgraphUniswapV4ExecutionTargets, enrichUniswapV4ExecutionTargets, readUniswapV4ExecutionCandidate, resolveUniswapV4InitializePoolKey } from "../uniswap-v4-identity";
import { computeUniswapV4PoolId, getUniswapV4Deployment, UNISWAP_V4_HOOK_FREE_ADDRESS } from "../../measured-execution/uniswap-v4";
import { isDexMeasuredExecutionTargetScoreEligible } from "../../measured-execution/admission";
import type { PoolEntry, LlamaPool } from "../types";
import { createSlotDeadline } from "../../../lib/cron-timeouts";
import type { EvmRpcOptions } from "../../../lib/evm-rpc";
import { attachDefiLlamaV4PoolIdentities } from "../defillama-v4-identity";
import type { DexExecutionTargetFactoryInput } from "../execution-target-registry";
import { buildUniswapV4RegisteredExecutionTarget } from "../execution-targets/uniswap-v4";
import { buildUniswapV4ExecutionCandidateKey, buildUniswapV4MeasuredExecutionTarget, type UniswapV4ExecutionCandidate } from "../../measured-execution/inventory";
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

function fixture(chain = "ethereum") {
  const timestamp = Math.floor(Date.now() / 1_000) - 60, deployment = getUniswapV4Deployment(chain)!;
  const dependencies = {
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
      metrics: new Map([["usdc-circle", metric]]), chainRpcs: new Map(), dependencies,
      chainAddressToId: new Map([[`${chain}:${TOKEN0}`, "usdc-circle"], [`${chain}:${TOKEN1}`, "usdt-tether"]]),
      stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]),
    },
    dependencies, deployment, pool, timestamp,
  };
}

describe("on-chain V4 PoolKey resolution", () => {
  it("rejects hooked, ambiguous, removed, foreign-manager and hash-inconsistent events", () => {
    const log = initializeLog(), hooked: InitializePoolKey = { ...KEY, hookAddress: "0x0000000000000000000000000000000000000080" };
    for (const logs of [[], [log, log], [{ ...log, removed: true }], [{ ...log, address: TOKEN0 }], [initializeLog("ethereum", hooked)], [{ ...log, data: initializeLog("ethereum", { ...KEY, feePips: 100 }).data }]]) {
      expect(resolveUniswapV4InitializePoolKey({ logs, poolId: POOL_ID, poolManagerAddress: getUniswapV4Deployment("ethereum")!.poolManagerAddress, blockNumber: BLOCK })).toBeNull();
    }
  });

  it("finds the exact Initialize block from authoritative state when an RPC refuses an all-history log range", async () => {
    const f = fixture("tempo"), birthBlock = 25_000_001;
    f.dependencies.rpcBatch.mockResolvedValueOnce(null).mockResolvedValueOnce([[{ ...initializeLog("tempo"), blockNumber: `0x${birthBlock.toString(16)}` }]]);
    f.dependencies.storage.mockImplementation(async (_c, _m, _s, b) => `0x${(b < birthBlock ? 0n : 2n ** 96n).toString(16).padStart(64, "0")}`);
    expect(await readUniswapV4ExecutionCandidate({ deployment: f.deployment, poolId: POOL_ID, retainedTvlUsd: 2e6, blockNumber: BLOCK, rpcOptions: { stateBlockHash: BLOCK_HASH }, dependencies: f.dependencies })).toMatchObject({ poolId: POOL_ID, feePips: 5, tickSpacing: 1 });
    const range = f.dependencies.rpcBatch.mock.calls[1]![1][0].params[0];
    expect([range.fromBlock, range.toBlock]).toEqual([`0x${birthBlock.toString(16)}`, `0x${birthBlock.toString(16)}`]);
    expect(f.dependencies.storage.mock.calls.length).toBeLessThanOrEqual(34);
    expect(f.dependencies.storage.mock.calls.find((call) => call[3] !== BLOCK)?.[4].stateBlockHash).toBeUndefined();
  });

  it("does not interpret an unavailable archive read as pre-initialization zero", async () => {
    const f = fixture("tempo");
    f.dependencies.rpcBatch.mockResolvedValueOnce(null);
    expect(await readUniswapV4ExecutionCandidate({ deployment: f.deployment, poolId: POOL_ID, retainedTvlUsd: 2e6, blockNumber: BLOCK, rpcOptions: {}, dependencies: f.dependencies })).toBeNull();
    expect(f.dependencies.multicall).not.toHaveBeenCalled();
  });

  it("requires the current StateView fee and positive in-range liquidity", async () => {
    for (const badState of ["fee", "liquidity", "undecodable"] as const) {
      const f = fixture(), rows = await f.dependencies.multicall();
      if (badState === "fee") rows[0].returnData = enc(STATE_ABI, "getSlot0", [2n ** 96n, 0, 0, 100]);
      if (badState === "liquidity") rows[1].returnData = enc(STATE_ABI, "getLiquidity", 0n);
      if (badState === "undecodable") rows[2].returnData = "0x";
      expect(await readUniswapV4ExecutionCandidate({ deployment: f.deployment, poolId: POOL_ID, retainedTvlUsd: 2e6, blockNumber: BLOCK, rpcOptions: {}, dependencies: f.dependencies })).toBeNull();
    }
  });
});

describe("retained V4 target recovery", () => {
  it("clips identity recovery to the original executing event after waits", async () => {
    const deadline = createSlotDeadline(Date.now()), clock = vi.spyOn(Date, "now").mockReturnValue(deadline.platformDeadlineMs - 10_000);
    try {
      const f = fixture();
      await enrichUniswapV4ExecutionTargets({ ...f.input, deadline });
      expect(f.dependencies.blockNumber).toHaveBeenCalledWith("ethereum", expect.objectContaining({ deadlineMs: deadline.platformDeadlineMs }));
    } finally { clock.mockRestore(); }
  });

  it("does not start identity recovery after the executing event expires", async () => {
    const f = fixture();
    expect(await enrichUniswapV4ExecutionTargets({ ...f.input, deadline: createSlotDeadline(Date.now() - 3_600_000) }))
      .toMatchObject([{ candidates: 1, attempted: 0, enriched: 0, dropReasons: { "runtime-deadline-exceeded": 1 } }]);
    expect(f.dependencies.blockNumber).not.toHaveBeenCalled();
    expect(f.pool.extra?.measuredExecutionTarget).toBeUndefined();
  });

  it("turns cg_onchain and dl retained pools into exact targets without altering provider measurements", async () => {
    for (const source of ["cg_onchain", "dl"] as const) {
      const f = fixture();
      f.pool.source = source;
      if (source === "dl") f.pool.poolType = "generic";
      expect(await enrichUniswapV4ExecutionTargets(f.input)).toMatchObject([{ chain: "ethereum", candidates: 1, attempted: 1, enriched: 1, dropReasons: {} }]);
      expect(f.dependencies.verify).toHaveBeenCalledWith(expect.objectContaining({ deployment: f.deployment, blockNumber: BLOCK, blockHash: BLOCK_HASH }));
      expect(f.pool.extra?.measuredExecutionTarget).toMatchObject({ poolId: `ethereum:${POOL_ID}`, poolTokenAddresses: [TOKEN0, TOKEN1], feePips: 5, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS, capturedAt: f.timestamp });
      expect([f.pool.extra?.executionCapabilityGate, f.pool.extra?.measurement?.balanceMeasured, f.dependencies.rpcBatch.mock.calls[0]![1][0].params[0].topics[1]]).toEqual([undefined, false, POOL_ID]);
      expect(f.pool).toMatchObject({ source, tvlUsd: 2e6, volumeUsd1d: null });
    }
  });

  it.each(["base", "bsc", "polygon", "arbitrum", "tempo"])("does not grant %s score eligibility merely because identity/deployment recovery succeeded", async (chain) => {
    const f = fixture(chain);
    await enrichUniswapV4ExecutionTargets(f.input);
    expect(f.pool.extra?.measuredExecutionTarget).toBeDefined();
    expect(isDexMeasuredExecutionTargetScoreEligible(f.pool.extra!.measuredExecutionTarget!)).toBe(false);
  });

  it("accepts an exact bare PoolId without a chain prefix", async () => {
    const f = fixture();
    f.pool.poolId = POOL_ID;
    await enrichUniswapV4ExecutionTargets(f.input);
    expect(f.pool.extra?.measuredExecutionTarget).toBeDefined();
  });

  it("fails closed before PoolKey reads when the new chain's deployment verification fails", async () => {
    const f = fixture("base");
    f.dependencies.verify.mockResolvedValue({ ok: false, reason: "pool-manager-code-hash-mismatch" });
    expect(await enrichUniswapV4ExecutionTargets(f.input)).toMatchObject([{ chain: "base", candidates: 1, attempted: 1, enriched: 0, dropReasons: { "pool-manager-code-hash-mismatch": 1 } }]);
    expect([f.pool.extra?.measuredExecutionTarget, f.pool.extra?.executionCapabilityGate?.reason, f.pool.extra?.measuredExecutionDiagnostic?.detail]).toEqual([undefined, "target-unresolved", "pool-manager-code-hash-mismatch"]);
    expect(f.dependencies.rpcBatch).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous Initialize result target-unresolved", async () => {
    const f = fixture();
    f.dependencies.rpcBatch.mockResolvedValue([[initializeLog(), initializeLog()]]);
    await enrichUniswapV4ExecutionTargets(f.input);
    expect([f.pool.extra?.measuredExecutionTarget, f.pool.extra?.executionCapabilityGate?.reason]).toEqual([undefined, "target-unresolved"]);
    expect(f.dependencies.multicall).not.toHaveBeenCalled();
  });

  it.each(["requests", "deadline"] as const)("reserves final header admission when identity %s run out", async (limit) => {
    const f = fixture(), secondKey = { ...KEY, feePips: 100 };
    const second: PoolEntry = { ...f.pool, poolId: `ethereum:${computeUniswapV4PoolId(secondKey)}`, tvlUsd: 1e6, extra: { ...f.pool.extra } };
    f.input.metrics.get("usdc-circle")!.pools.push(second);
    const rows = await f.dependencies.multicall();
    f.dependencies.multicall.mockClear();
    let nowMs = Date.now(), physicalRequests = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const admit = (options: EvmRpcOptions) => { if (options.beforeRequest?.("https://rpc.example.invalid") === false) return false; physicalRequests++; return true; };
    f.dependencies.header.mockImplementation(async (_c, _b, options) => admit(options) ? { number: BLOCK, timestamp: f.timestamp, hash: BLOCK_HASH } : null);
    f.dependencies.verify.mockImplementation(async ({ rpcBudget }) => { if (limit === "requests") { expect(rpcBudget.tryConsume(379)).toBe(true); physicalRequests += 379; } return { ok: true }; });
    f.dependencies.rpcBatch.mockImplementation(async (_c, calls, options) => {
      const secondPool = calls[0].params[0].topics[1] !== POOL_ID;
      if (limit === "deadline" && secondPool) nowMs = options.deadlineMs;
      return admit(options) ? [[initializeLog("ethereum", secondPool ? secondKey : KEY)]] : null;
    });
    f.dependencies.multicall.mockImplementation(async (_c, _calls, _b, options) => admit(options) ? rows : null);
    try {
      const telemetry = await enrichUniswapV4ExecutionTargets(f.input), reason = limit === "requests" ? "request-budget-exhausted" : "runtime-deadline-exceeded";
      expect([!!f.pool.extra?.measuredExecutionTarget, second.extra?.measuredExecutionTarget, second.extra?.measuredExecutionDiagnostic?.detail]).toEqual([true, undefined, reason]);
      expect(telemetry).toMatchObject([{ enriched: 1, dropReasons: { [reason]: 1 } }]);
      expect(telemetry[0].dropReasons["identity-block-reorg-or-unavailable"]).toBeUndefined();
      expect(physicalRequests).toBeLessThanOrEqual(384);
      expect(f.dependencies.header).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); }
  });

  it("does not publish pending targets after a pinned-block reorg", async () => {
    const f = fixture();
    f.dependencies.header.mockResolvedValueOnce({ number: BLOCK, timestamp: f.timestamp, hash: BLOCK_HASH }).mockResolvedValueOnce({ number: BLOCK, timestamp: f.timestamp, hash: `0x${"cd".repeat(32)}` });
    await enrichUniswapV4ExecutionTargets(f.input);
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
      await enrichUniswapV4ExecutionTargets(f.input);
      expect(f.pool.extra?.measuredExecutionTarget).toBeUndefined();
    }
  });

  it("skips shadow chains when includeShadowDeployments is false", async () => {
    const f = fixture("base");
    expect([await enrichUniswapV4ExecutionTargets({ ...f.input, includeShadowDeployments: false }), f.dependencies.blockNumber.mock.calls.length, f.pool.extra?.measuredExecutionTarget]).toEqual([[], 0, undefined]);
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
    f.dependencies.blockNumber.mockImplementation(async (c) => (chains.push(c), BLOCK));
    f.dependencies.verify.mockImplementation(async ({ rpcBudget }) => (rpcBudget.tryConsume(382), { ok: true }));
    expect(await enrichUniswapV4ExecutionTargets({ ...f.input, includeShadowDeployments: true })).toMatchObject([
      { chain: "base", attempted: 0, enriched: 0, dropReasons: { "request-budget-exhausted": 1 } },
      { chain: "ethereum", enriched: 1, dropReasons: {} },
    ]);
    expect([chains, !!f.pool.extra?.measuredExecutionTarget, basePool.extra?.measuredExecutionDiagnostic?.detail]).toEqual([["ethereum"], true, "request-budget-exhausted"]);
  });

  it("attaches subgraph candidates to staged pools and fails closed on duplicates", () => {
    const f = fixture(), basePool = addBase(f);
    const c = (chain: string): UniswapV4ExecutionCandidate => ({ chain, poolId: POOL_ID, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS, feePips: 5, tickSpacing: 1, activeLiquidity: "1000000", tvlUsd: 1e6, token0Price: 1, token1Price: 1, tokens: [{ address: TOKEN0, symbol: "USDC", decimals: 6 }, { address: TOKEN1, symbol: "USDT", decimals: 6 }] });
    const run = (m: Map<string, UniswapV4ExecutionCandidate[]>) => attachSubgraphUniswapV4ExecutionTargets({ ...f.input, uniswapV4ExecutionCandidates: m, capturedAt: f.timestamp, includeShadowDeployments: false });
    expect([run(new Map([["k", [c("ethereum"), c("ethereum")]]])), run(new Map([["e", [c("ethereum")]], ["b", [c("base")]]]))]).toEqual([0, 1]);
    expect([f.pool.extra?.measuredExecutionTarget?.poolId, basePool.extra?.measuredExecutionTarget]).toEqual([`ethereum:${POOL_ID}`, undefined]);
  });
});

const UUID = "0899ff3d-adc8-4dae-a516-a94998db3332";
const POOL = "0xe63e32b2ae40601662f760d6bf5d771057324fbd97784fe1d3717069f7b75d45";
const TOKENS = ["0x6c3ea9036406852006290770bedfcaba0e23a0e8", "0xdc035d45d973e3ec169d2276ddab16f1e407384f"];
const row = { pool: UUID, project: "uniswap-v4", chain: "Ethereum", underlyingTokens: TOKENS, pool_old: `${POOL}-ethereum-uniswap-v4` };
function pool(): LlamaPool {
  return { ...row, poolMeta: "0.00%", tvlUsd: 100125999 } as unknown as LlamaPool;
}

describe("DefiLlama V4 exact UUID identity", () => {
  it("recovers the real 5-pip PYUSD/USDS identity without interpreting rounded fee metadata", () => {
    const pools = [pool()];
    expect(attachDefiLlamaV4PoolIdentities(pools, { data: [{ ...row, tvlUsd: 1 }] })).toBe(1);
    expect(pools[0]).toMatchObject({ pool: POOL, poolMeta: "0.00%", tvlUsd: 100125999 });
  });
  it.each(["Unichain", "Tempo"])("recovers %s identities without promoting chain eligibility", (chain) => {
    const pools = [{ ...pool(), chain }];
    expect(attachDefiLlamaV4PoolIdentities(pools, { data: [{ ...row, chain, pool_old: `${POOL}-${chain.toLowerCase()}-uniswap-v4` }] })).toBe(1);
    expect(pools[0]!.pool).toBe(POOL);
  });
  it.each([{ ...row, pool: "another-uuid" }, { ...row, chain: "Base" }, { ...row, project: "uniswap-v3" }, { ...row, pool_old: `${POOL}-base-uniswap-v4` }, { ...row, underlyingTokens: [TOKENS[0], TOKENS[0]] }, { ...row, underlyingTokens: [TOKENS[0], TOKEN0] }])("rejects mismatched source identity %#", (invalid) => {
    const pools = [pool()];
    expect(attachDefiLlamaV4PoolIdentities(pools, { data: [invalid] })).toBe(0);
    expect(pools[0]!.pool).toBe(UUID);
  });
  it("fails closed on duplicate UUIDs and malformed or over-budget payloads", () => {
    for (const payload of [{ data: [row, row] }, { data: Array(2001).fill(row) }, { data: null }, null]) {
      const pools = [pool()];
      expect(attachDefiLlamaV4PoolIdentities(pools, payload)).toBe(0);
      expect(pools[0]!.pool).toBe(UUID);
    }
  });
});

const CURRENCIES = [TOKEN0, TOKEN1] as const;

function exactInput(chain = "ethereum", hookAddress: `0x${string}` = UNISWAP_V4_HOOK_FREE_ADDRESS): DexExecutionTargetFactoryInput {
  const candidate: UniswapV4ExecutionCandidate = {
    chain, poolId: computeUniswapV4PoolId({ currency0: TOKEN0, currency1: TOKEN1, feePips: 750, tickSpacing: 15, hookAddress }),
    feePips: 750, tickSpacing: 15, hookAddress, activeLiquidity: "1000000", tvlUsd: 1e6, token0Price: 1, token1Price: 1,
    tokens: [{ address: TOKEN0, symbol: "USDC", decimals: 6 }, { address: TOKEN1, symbol: "USDT", decimals: 6 }],
  };
  return {
    stablecoinId: "usdc-circle",
    context: {
      uniswapV4ExecutionCandidates: new Map([[buildUniswapV4ExecutionCandidateKey(chain, CURRENCIES, 750)!, [candidate]]]),
      chainAddressToId: new Map([[`${chain}:${TOKEN0}`, "usdc-circle"], [`${chain}:${TOKEN1}`, "usdt-tether"]]),
      symbolToChainScopedIds: new Map(), stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]),
      measuredTargetCapturedAt: 1_791_146_773,
    } as unknown as DexExecutionTargetFactoryInput["context"],
    identity: {
      protocol: "uniswap-v4", chainNorm: chain, poolType: "uniswap-v4-cl",
      pool: { ...pool(), pool: `${chain}:${candidate.poolId}`, underlyingTokens: [...CURRENCIES], poolMeta: null },
    } as DexExecutionTargetFactoryInput["identity"],
    enrichment: { rawContribTvl: 1e6 } as DexExecutionTargetFactoryInput["enrichment"],
  };
}

describe("V4 recovered exact PoolKey admission", () => {
  it.each([null, "0.08%"])("uses source fee/tick facts rather than missing/rounded display metadata %s", (poolMeta) => {
    const input = exactInput();
    input.identity.pool.poolMeta = poolMeta;
    const target = buildUniswapV4RegisteredExecutionTarget(input)?.measuredExecutionTarget;
    expect(target).toMatchObject({ chain: "ethereum", feePips: 750, tickSpacing: 15, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS });
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(true);
  });

  it.each(["base", "bsc", "arbitrum", "polygon", "tempo"])("keeps recovered %s PoolKeys shadow-only", (chain) => {
    const target = buildUniswapV4RegisteredExecutionTarget(exactInput(chain))?.measuredExecutionTarget;
    expect(target).toBeDefined();
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(false);
  });

  it("retains Unichain provider identities without constructing a retired measured target", () => {
    expect(buildUniswapV4RegisteredExecutionTarget(exactInput("unichain"))?.measuredExecutionTarget).toBeUndefined();
  });

  it("rejects hooked keys, missing currency/fee facts, and duplicate source packets", () => {
    expect(buildUniswapV4RegisteredExecutionTarget(exactInput("ethereum", "0x0000000000000000000000000000000000000080"))?.executionCapabilityGate?.reason).toBe("target-unresolved");
    for (const mutation of ["currencies", "fee", "duplicate"] as const) {
      const input = exactInput(), candidates = [...input.context.uniswapV4ExecutionCandidates.values()][0]!;
      if (mutation === "currencies") input.identity.pool.underlyingTokens = null;
      if (mutation === "fee") candidates[0]!.feePips = Number.NaN;
      if (mutation === "duplicate") input.context.uniswapV4ExecutionCandidates = new Map([[buildUniswapV4ExecutionCandidateKey("ethereum", CURRENCIES, 750)!, [...candidates, { ...candidates[0]! }]]]);
      expect(buildUniswapV4RegisteredExecutionTarget(input)?.executionCapabilityGate?.reason).toBe("target-unresolved");
    }
  });

  it.each(["fp:ethereum:", "base:", "not-a-pool-"])("does not promote an exact-looking suffix with prefix %s", (prefix) => {
    const input = exactInput();
    input.identity.pool.pool = `${prefix}${input.identity.pool.pool.split(":")[1]}`;
    input.identity.pool.poolMeta = "0.075%";
    expect(buildUniswapV4RegisteredExecutionTarget(input)?.executionCapabilityGate?.reason).toBe("target-unresolved");
  });
});

describe("reconcileUniswapV4CandidateSnapshots", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(() => fixtures.closeAll());
  const NOW = 1_792_761_098;
  const candidate = (chain: string, feePips: number): UniswapV4ExecutionCandidate => ({
    chain, poolId: computeUniswapV4PoolId({ currency0: TOKEN0, currency1: TOKEN1, feePips, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS }),
    hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS, feePips, tickSpacing: 1, activeLiquidity: "1215742317323", tvlUsd: 4e6, token0Price: 1, token1Price: 1,
    tokens: [{ address: TOKEN0, symbol: "USDC", decimals: 6 }, { address: TOKEN1, symbol: "USDT", decimals: 6 }],
  });
  const candidateMap = (...rows: UniswapV4ExecutionCandidate[]) => {
    const map = new Map<string, UniswapV4ExecutionCandidate[]>();
    for (const r of rows) { const k = buildUniswapV4ExecutionCandidateKey(r.chain, r.tokens.map((t) => t.address), r.feePips)!; map.set(k, [...(map.get(k) ?? []), r]); }
    return map;
  };
  const ETH_100 = candidate("ethereum", 100), ETH_500 = candidate("ethereum", 500), BASE_100 = candidate("base", 100);
  const seed = (db: D1Database, nowSec: number, ...rows: UniswapV4ExecutionCandidate[]) => reconcileUniswapV4CandidateSnapshots({
    db, nowSec, chains: [...new Set(rows.map((r) => r.chain))], failedChains: new Set(), candidates: candidateMap(...rows), exactAnsweredPoolIdsByChain: new Map(),
  });

  it("persists fully answered chains and leaves a failed chain without a snapshot unresolved", async () => {
    const { db, sqlite } = fixtures.open(), candidates = candidateMap(ETH_100, BASE_100);
    expect(await reconcileUniswapV4CandidateSnapshots({ db, nowSec: NOW, chains: ["ethereum", "base"], failedChains: new Set(["base"]), candidates, exactAnsweredPoolIdsByChain: new Map() })).toEqual([
      { chain: "ethereum", outcome: "persisted", candidates: 1 }, { chain: "base", outcome: "unavailable", reason: "missing" },
    ]);
    const row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(uniswapV4CandidateSnapshotCacheKey("ethereum")) as { value: string };
    expect(JSON.parse(row.value)).toEqual({ version: 1, chain: "ethereum", fetchedAt: NOW, candidates: [ETH_100] });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(uniswapV4CandidateSnapshotCacheKey("base"))).toBeUndefined();
  });

  it("carries a failed chain's last-known-good identity, flagged, without duplicating live or answered pools", async () => {
    const { db } = fixtures.open();
    await seed(db, NOW - 3_600, ETH_100, ETH_500);
    const candidates = candidateMap(ETH_100);
    expect(await reconcileUniswapV4CandidateSnapshots({ db, nowSec: NOW, chains: ["ethereum"], failedChains: new Set(["ethereum"]), candidates, exactAnsweredPoolIdsByChain: new Map([["ethereum", new Set([ETH_500.poolId])]]) }))
      .toEqual([{ chain: "ethereum", outcome: "carried", fetchedAt: NOW - 3_600, ageSec: 3_600, candidates: 2, added: 0 }]);
    expect([...candidates.values()].flat()).toEqual([ETH_100]);
    const empty = candidateMap();
    await reconcileUniswapV4CandidateSnapshots({ db, nowSec: NOW, chains: ["ethereum"], failedChains: new Set(["ethereum"]), candidates: empty, exactAnsweredPoolIdsByChain: new Map() });
    expect([...empty.values()].flat()).toEqual([{ ...ETH_100, carriedFromSnapshot: true }, { ...ETH_500, carriedFromSnapshot: true }]);
  });

  it("rejects a snapshot older than the named max age", async () => {
    const { db } = fixtures.open();
    await seed(db, NOW - UNISWAP_V4_CANDIDATE_SNAPSHOT_MAX_AGE_SEC - 1, ETH_100);
    const candidates = candidateMap();
    expect(await reconcileUniswapV4CandidateSnapshots({ db, nowSec: NOW, chains: ["ethereum"], failedChains: new Set(["ethereum"]), candidates, exactAnsweredPoolIdsByChain: new Map() }))
      .toEqual([{ chain: "ethereum", outcome: "unavailable", reason: "stale" }]);
    expect(candidates.size).toBe(0);
  });

  it("lets a carried identity build only exact-pool-id targets, never a token-fee TVL match", () => {
    const input = { stablecoinId: "usdc-circle", stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]), chainAddressToId: new Map([[`ethereum:${TOKEN0}`, "usdc-circle"], [`ethereum:${TOKEN1}`, "usdt-tether"]]), retainedTvlUsd: 4e6, capturedAt: NOW };
    const carried = { ...ETH_100, carriedFromSnapshot: true as const };
    expect(buildUniswapV4MeasuredExecutionTarget({ ...input, candidate: ETH_100, identityMatch: "token-fee" })).not.toBeNull();
    expect(buildUniswapV4MeasuredExecutionTarget({ ...input, candidate: carried, identityMatch: "token-fee" })).toBeNull();
    expect(buildUniswapV4MeasuredExecutionTarget({ ...input, candidate: carried, identityMatch: "exact-pool-id" })).toMatchObject({ protocol: "uniswap-v4", carriedFromSnapshot: true });
  });
});
