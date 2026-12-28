import { z } from "zod";
import { decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseAbiParameters, toBytes } from "viem/utils";
import { isRecord } from "@shared/lib/type-guards";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { readCacheWithPolicy, writeCacheWithPolicy, type CachePolicy } from "../../lib/db-cache";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { fetchEvmBlockHeader, fetchEvmBlockNumber, fetchEvmMulticall3Aggregate3AtBlock, fetchEvmRpcBatch, fetchEvmStorageAtBlock, type EvmRpcOptions } from "../../lib/evm-rpc";
import { rethrowIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import type { SlotDeadline } from "../../lib/cron-timeouts";
import { buildUniswapV4MeasuredExecutionTarget, type PricingOnlyCapture } from "../measured-execution/inventory";
import { computeUniswapV4PoolId, getUniswapV4Deployment, UNISWAP_V4_ADAPTER_PROFILE_ID, UNISWAP_V4_HOOK_FREE_ADDRESS, verifyUniswapV4Deployment, type UniswapV4Deployment } from "../measured-execution/uniswap-v4";
import { createDexMeasuredExecutionRpcBudget } from "../measured-execution/profiles";
import type { UniswapV4ExecutionCandidate } from "../measured-execution/candidate-types";
import { normalizeProtocol } from "./pool-helpers";
import { sqrtRatioToSpotPrice } from "../../lib/solana-whirlpool/amm-math";
import type { SourcePoolGraph, PoolEntry, SymbolLookups } from "./types";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { incrementReason, type TargetEnrichmentTelemetry } from "./route-telemetry";

const INITIALIZE_ABI = parseAbi([
  "event Initialize(bytes32 indexed id,address indexed currency0,address indexed currency1,uint24 fee,int24 tickSpacing,address hooks,uint160 sqrtPriceX96,int24 tick)",
]);
const INITIALIZE_TOPIC = keccak256(toBytes("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));
const STATE_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);
const TOKEN_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);
const MAX_POOLS = 128;
const MAX_REQUESTS = 384;
const MIN_CHAIN_SETUP_REQUESTS = 4;
const MAX_WALL_MS = 45_000;
const REQUEST_TIMEOUT_MS = 8_000;
const V4_CACHED_STATE_BATCH_SIZE = 10;
const V4_PRESCREEN_BATCH_SIZE = 20;
const V4_PRESCREEN_MIN_POOLS = 4;
const MAX_BLOCK_AGE_SEC = 30 * 60;
const POOL_KEY_CACHE_VERSION = 1;
const MAX_CACHED_POOL_KEYS = 2_000;

const AddressHexSchema = z.string().regex(/^0x[0-9a-f]{40}$/).transform((value) => value as `0x${string}`);
const PoolKeySchema = z.object({
  currency0: AddressHexSchema,
  currency1: AddressHexSchema,
  feePips: z.number().int().min(0).max(1_000_000),
  tickSpacing: z.number().int().min(1).max(32_767),
  hookAddress: AddressHexSchema,
});
const PoolKeyCachePayloadSchema = z.object({
  version: z.literal(POOL_KEY_CACHE_VERSION),
  chain: z.string().min(1),
  poolManagerAddress: AddressHexSchema,
  keys: z.record(z.string(), PoolKeySchema),
});

interface PoolKeyCachePayload {
  version: typeof POOL_KEY_CACHE_VERSION;
  chain: string;
  poolManagerAddress: `0x${string}`;
  keys: Record<string, PoolKey>;
}

function poolKeyCachePolicy(deployment: UniswapV4Deployment): CachePolicy<PoolKeyCachePayload> {
  return {
    key: `dex-liquidity:uniswap-v4-pool-keys:v${POOL_KEY_CACHE_VERSION}:${deployment.chain}`,
    storage: "d1-kv",
    schemaId: `dex-liquidity:uniswap-v4-pool-keys:v${POOL_KEY_CACHE_VERSION}`,
    ttlSec: null,
    stale: "accept",
    invalid: "retain",
    decode: (value) => {
      const parsed = PoolKeyCachePayloadSchema.safeParse(JSON.parse(value));
      if (!parsed.success || parsed.data.chain !== deployment.chain || parsed.data.poolManagerAddress !== deployment.poolManagerAddress) return null;
      const verified: Record<string, PoolKey> = {};
      for (const [poolId, key] of Object.entries(parsed.data.keys)) {
        if (!/^0x[0-9a-f]{64}$/.test(poolId) || key.currency0 >= key.currency1) continue;
        if (computeUniswapV4PoolId(key) !== poolId) continue;
        verified[poolId] = key;
      }
      return { ...parsed.data, keys: verified };
    },
    encode: (value) => JSON.stringify(value),
  };
}

function isEligibleHookFreeErc20Key(key: PoolKey): boolean {
  return key.hookAddress === UNISWAP_V4_HOOK_FREE_ADDRESS && key.currency0 !== UNISWAP_V4_HOOK_FREE_ADDRESS;
}

function extractExactUniswapV4PoolId(poolId: string, chain: string): `0x${string}` | null {
  const identity = poolId.toLowerCase();
  const separator = identity.indexOf(":");
  if (separator >= 0 && (separator !== chain.length || !identity.startsWith(chain))) return null;
  const raw = separator < 0 ? identity : identity.slice(separator + 1);
  return /^0x[0-9a-f]{64}$/.test(raw) ? raw as `0x${string}` : null;
}

interface PoolKey {
  currency0: `0x${string}`;
  currency1: `0x${string}`;
  feePips: number;
  tickSpacing: number;
  hookAddress: `0x${string}`;
}

interface PoolProbe {
  deployment: UniswapV4Deployment;
  poolId: `0x${string}`;
  references: { stablecoinId: string; pool: PoolEntry; pricingOnlyOnly?: boolean }[];
  tvlUsd: number;
  cachedKey?: PoolKey;
}

function decodeVerifiedInitializePoolKey(input: {
  logs: unknown;
  poolId: `0x${string}`;
  poolManagerAddress: `0x${string}`;
  blockNumber: number;
}): PoolKey | null {
  if (!Array.isArray(input.logs) || input.logs.length !== 1) return null;
  const log: unknown = input.logs[0];
  if (!isRecord(log) || log.removed === true ||
    typeof log.address !== "string" || log.address.toLowerCase() !== input.poolManagerAddress ||
    typeof log.blockNumber !== "string" || !/^0x[0-9a-f]+$/i.test(log.blockNumber) ||
    BigInt(log.blockNumber) > BigInt(input.blockNumber) ||
    typeof log.blockHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(log.blockHash) ||
    typeof log.data !== "string" || !/^0x[0-9a-f]{320}$/i.test(log.data) ||
    !Array.isArray(log.topics) || log.topics.length !== 4 ||
    (log.topics as unknown[]).some((topic) => typeof topic !== "string" || !/^0x[0-9a-f]{64}$/i.test(topic))) return null;
  // Both shapes were validated above: a 320-hex-char data word and four 32-byte topics.
  const data = log.data as `0x${string}`;
  const topics = log.topics as [`0x${string}`, ...`0x${string}`[]];
  try {
    const { args } = decodeEventLog({ abi: INITIALIZE_ABI, eventName: "Initialize", data, topics, strict: true });
    const key: PoolKey = {
      currency0: args.currency0.toLowerCase() as `0x${string}`,
      currency1: args.currency1.toLowerCase() as `0x${string}`,
      feePips: args.fee,
      tickSpacing: args.tickSpacing,
      hookAddress: args.hooks.toLowerCase() as `0x${string}`,
    };
    if (args.id.toLowerCase() !== input.poolId || key.currency0 >= key.currency1 ||
      key.feePips > 1_000_000 || key.tickSpacing <= 0 || key.tickSpacing > 32_767 ||
      args.sqrtPriceX96 <= 0n || computeUniswapV4PoolId(key) !== input.poolId) return null;
    return key;
  } catch {
    return null;
  }
}

/** The indexed id bounds the log query; no fee/tick/hook permutations are tried. */
export function resolveUniswapV4InitializePoolKey(input: {
  logs: unknown;
  poolId: `0x${string}`;
  poolManagerAddress: `0x${string}`;
  blockNumber: number;
}): PoolKey | null {
  const key = decodeVerifiedInitializePoolKey(input);
  return key && key.hookAddress === UNISWAP_V4_HOOK_FREE_ADDRESS ? key : null;
}

interface Dependencies {
  blockNumber: typeof fetchEvmBlockNumber;
  header: typeof fetchEvmBlockHeader;
  rpcBatch: typeof fetchEvmRpcBatch;
  storage: typeof fetchEvmStorageAtBlock;
  multicall: typeof fetchEvmMulticall3Aggregate3AtBlock;
  verify: typeof verifyUniswapV4Deployment;
}
const DEFAULT_DEPENDENCIES: Dependencies = {
  blockNumber: fetchEvmBlockNumber, header: fetchEvmBlockHeader,
  rpcBatch: fetchEvmRpcBatch, multicall: fetchEvmMulticall3Aggregate3AtBlock,
  storage: fetchEvmStorageAtBlock,
  verify: verifyUniswapV4Deployment,
};

export interface PreScreenedUniswapV4State {
  sqrtPriceX96: bigint;
  lpFee: number;
  liquidity: bigint;
}

export async function readUniswapV4ExecutionCandidate(input: {
  deployment: UniswapV4Deployment;
  poolId: `0x${string}`;
  retainedTvlUsd: number;
  blockNumber: number;
  rpcOptions: EvmRpcOptions;
  cachedKey?: PoolKey;
  preScreenedState?: PreScreenedUniswapV4State;
  onResolvedKey?: (key: PoolKey) => void;
  /** Called only on positive on-chain proof at the pinned block (empty liquidity/slot0, fee mismatch, hooked/native, uninitialized). */
  onConfirmedEmpty?: () => void;
  dependencies?: Pick<Dependencies, "rpcBatch" | "multicall" | "storage">;
}): Promise<UniswapV4ExecutionCandidate | null> {
  const deps = input.dependencies ?? DEFAULT_DEPENDENCIES;
  let key: PoolKey | null =
    input.cachedKey && computeUniswapV4PoolId(input.cachedKey) === input.poolId
      ? input.cachedKey
      : null;
  if (!key) {
    let response = await deps.rpcBatch(input.deployment.chain, [{
      method: "eth_getLogs", params: [{
        address: input.deployment.poolManagerAddress,
        topics: [INITIALIZE_TOPIC, input.poolId],
        fromBlock: "0x0", toBlock: `0x${input.blockNumber.toString(16)}`,
      }],
    }], { ...input.rpcOptions, excludeSupplementalRpc: true });
    if (response == null) {
      // Some official RPCs (Tempo: 100,000 blocks) refuse an all-history range
      // even with the indexed PoolId filter. Find its initialization block from
      // the verified manager's monotone initialized state, not provider dates.
      // StateLibrary.POOLS_SLOT = 6; slot0's low 160 bits are sqrtPriceX96.
      // https://github.com/Uniswap/v4-core/blob/main/src/libraries/StateLibrary.sol
      const slot = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [input.poolId, 6n]));
      const mask = (1n << 160n) - 1n;
      const historicalOptions = { ...input.rpcOptions, stateBlockHash: undefined };
      const initialState = await deps.storage(input.deployment.chain, input.deployment.poolManagerAddress, slot, 0, historicalOptions);
      const currentState = await deps.storage(input.deployment.chain, input.deployment.poolManagerAddress, slot, input.blockNumber, input.rpcOptions);
      if (!initialState || !currentState || BigInt(initialState) !== 0n) return null;
      if ((BigInt(currentState) & mask) === 0n) {
        input.onConfirmedEmpty?.();
        return null;
      }
      let low = 0;
      let high = input.blockNumber;
      for (let step = 0; high - low > 1 && step < 32; step++) {
        const mid = low + Math.floor((high - low) / 2);
        const state = await deps.storage(input.deployment.chain, input.deployment.poolManagerAddress, slot, mid, historicalOptions);
        if (!state) return null;
        if ((BigInt(state) & mask) === 0n) low = mid;
        else high = mid;
      }
      if (high - low !== 1) return null;
      const blockTag = `0x${high.toString(16)}`;
      response = await deps.rpcBatch(input.deployment.chain, [{
        method: "eth_getLogs", params: [{
          address: input.deployment.poolManagerAddress, topics: [INITIALIZE_TOPIC, input.poolId],
          fromBlock: blockTag, toBlock: blockTag,
        }],
      }], { ...input.rpcOptions, excludeSupplementalRpc: true });
    }
    key = decodeVerifiedInitializePoolKey({
      logs: response?.[0], poolId: input.poolId,
      poolManagerAddress: input.deployment.poolManagerAddress, blockNumber: input.blockNumber,
    });
    if (key) input.onResolvedKey?.(key);
  }
  // Hooked and native-currency keys remain excluded; native keys require an
  // independently reviewed metadata source instead of assuming wrapped ERC20.
  if (!key) return null;
  if (!isEligibleHookFreeErc20Key(key)) {
    input.onConfirmedEmpty?.();
    return null;
  }
  if (input.preScreenedState && (
    input.preScreenedState.sqrtPriceX96 <= 0n ||
    input.preScreenedState.liquidity <= 0n ||
    input.preScreenedState.lpFee !== key.feePips
  )) {
    input.onConfirmedEmpty?.();
    return null;
  }
  const calls = [
    ...(input.preScreenedState ? [] : [
      { label: "slot0", target: input.deployment.stateViewAddress, callData: encodeFunctionData({ abi: STATE_ABI, functionName: "getSlot0", args: [input.poolId] }), allowFailure: true },
      { label: "liquidity", target: input.deployment.stateViewAddress, callData: encodeFunctionData({ abi: STATE_ABI, functionName: "getLiquidity", args: [input.poolId] }), allowFailure: true },
    ]),
    ...[key.currency0, key.currency1].flatMap((currency, index) => [
      { label: `decimals${index}`, target: currency, callData: encodeFunctionData({ abi: TOKEN_ABI, functionName: "decimals" }), allowFailure: true },
      { label: `symbol${index}`, target: currency, callData: encodeFunctionData({ abi: TOKEN_ABI, functionName: "symbol" }), allowFailure: true },
    ]),
  ];
  const results = await deps.multicall(input.deployment.chain, calls, input.blockNumber, input.rpcOptions);
  if (!results || results.length !== calls.length) return null;
  const rowByLabel = new Map(results.map((row) => [row.label, row]));
  let sqrtPriceX96: bigint;
  let lpFee: number;
  let liquidity: bigint;
  if (input.preScreenedState) {
    ({ sqrtPriceX96, lpFee, liquidity } = input.preScreenedState);
  } else {
    const slotRow = rowByLabel.get("slot0");
    const liqRow = rowByLabel.get("liquidity");
    if (!slotRow?.success || !liqRow?.success) return null;
    try {
      const [s, , , f] = decodeFunctionResult({ abi: STATE_ABI, functionName: "getSlot0", data: slotRow.returnData });
      sqrtPriceX96 = s;
      lpFee = f;
      liquidity = decodeFunctionResult({ abi: STATE_ABI, functionName: "getLiquidity", data: liqRow.returnData });
    } catch {
      return null;
    }
    if (sqrtPriceX96 <= 0n || liquidity <= 0n || lpFee !== key.feePips) {
      input.onConfirmedEmpty?.();
      return null;
    }
  }
  if (results.some((row) => !row.success)) return null;
  const byLabel = new Map(results.map((row) => [row.label, row.returnData]));
  try {
    const tokens = [key.currency0, key.currency1].map((address, index) => ({
      address,
      decimals: decodeFunctionResult({ abi: TOKEN_ABI, functionName: "decimals", data: byLabel.get(`decimals${index}`)! }),
      symbol: decodeFunctionResult({ abi: TOKEN_ABI, functionName: "symbol", data: byLabel.get(`symbol${index}`)! }).trim(),
    }));
    if (tokens.some((token) => !token.symbol || token.symbol.length > 128)) return null;
    // Uniswap's token0Price is token0 per token1 (not its reciprocal).
    const token1Price = sqrtRatioToSpotPrice(sqrtPriceX96, tokens[0]!.decimals, tokens[1]!.decimals);
    if (!Number.isFinite(token1Price) || token1Price <= 0 || !Number.isFinite(1 / token1Price)) return null;
    return {
      chain: input.deployment.chain, poolId: input.poolId,
      feePips: key.feePips, tickSpacing: key.tickSpacing, hookAddress: key.hookAddress,
      activeLiquidity: liquidity.toString(), tvlUsd: input.retainedTvlUsd,
      token0Price: 1 / token1Price, token1Price,
      tokens: [tokens[0]!, tokens[1]!],
    };
  } catch {
    return null;
  }
}

/** Attach already-fetched subgraph V4 candidates to staged pools by exact PoolId
 * before RPC recovery, avoiding redundant on-chain Initialize/StateView reads.
 */
export function attachSubgraphUniswapV4ExecutionTargets(input: {
  metrics: Map<string, SourcePoolGraph>;
  uniswapV4ExecutionCandidates: ReadonlyMap<string, readonly UniswapV4ExecutionCandidate[]>;
  chainAddressToId: SymbolLookups["chainAddressToId"];
  symbolToChainScopedIds?: SymbolLookups["symbolToChainScopedIds"];
  validationReferences?: PriceValidationReferences;
  stablecoinPriceById: Map<string, number>;
  capturedAt: number;
  includeShadowDeployments?: boolean;
  pricingOnly?: PricingOnlyCapture;
}): number {
  if (!input.uniswapV4ExecutionCandidates.size) return 0;
  const byPoolKey = new Map<string, UniswapV4ExecutionCandidate | null>();
  for (const candidates of input.uniswapV4ExecutionCandidates.values()) {
    for (const candidate of candidates) {
      const chain = canonicalExitRouteChain(candidate.chain);
      const poolId = candidate.poolId.trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(poolId)) continue;
      const key = canonicalExitRouteAssetKey(chain, poolId);
      byPoolKey.set(key, byPoolKey.has(key) ? null : candidate);
    }
  }
  if (!byPoolKey.size) return 0;
  let attached = 0;
  for (const [stablecoinId, metric] of input.metrics) {
    for (const pool of metric.pools) {
      if (normalizeProtocol(pool.project) !== "uniswap-v4" || pool.extra?.measuredExecutionTarget ||
        pool.extra?.measurement?.synthetic || pool.extra?.measurement?.decayed || !Number.isFinite(pool.tvlUsd) || pool.tvlUsd <= 0) continue;
      const chain = canonicalExitRouteChain(pool.chain);
      const deployment = getUniswapV4Deployment(chain);
      if (!deployment) continue;
      const shadowSkippedForScoring = input.includeShadowDeployments === false && !deployment.scoreEligible;
      if (shadowSkippedForScoring && (pool.tvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD || !input.pricingOnly?.hasSizedCoin(stablecoinId))) continue;
      const poolId = extractExactUniswapV4PoolId(pool.poolId, chain);
      if (!poolId) continue;
      const candidate = byPoolKey.get(canonicalExitRouteAssetKey(chain, poolId));
      if (!candidate) continue;
      const targetInput = {
        candidate, stablecoinId, chainAddressToId: input.chainAddressToId,
        symbolToChainScopedIds: input.symbolToChainScopedIds,
        validationReferences: input.validationReferences,
        stablecoinPriceById: input.stablecoinPriceById,
        retainedTvlUsd: pool.tvlUsd, identityMatch: "exact-pool-id" as const, capturedAt: input.capturedAt,
      };
      if (shadowSkippedForScoring) {
        const pricingTarget = input.pricingOnly?.buildV4(targetInput);
        if (pricingTarget) input.pricingOnly?.add(pricingTarget, pricingTarget.retainedTvlUsd);
        continue;
      }
      const target = buildUniswapV4MeasuredExecutionTarget(targetInput);
      if (!target) {
        const pricingTarget = input.pricingOnly?.buildV4(targetInput);
        if (pricingTarget) input.pricingOnly?.add(pricingTarget, pricingTarget.retainedTvlUsd);
        continue;
      }
      pool.extra ??= {};
      pool.extra.measuredExecutionTarget = target;
      delete pool.extra.executionCapabilityGate;
      delete pool.extra.measuredExecutionDiagnostic;
      attached++;
    }
  }
  return attached;
}

/** Recover only retained physical identities, after primary + discovery merging.
 * Measurement values/source clocks stay with their original provider. Targets
 * still pass the ordinary quote-time deployment/state proof and maturity gates.
 */
export async function enrichUniswapV4ExecutionTargets(input: {
  metrics: Map<string, SourcePoolGraph>;
  chainAddressToId: SymbolLookups["chainAddressToId"];
  symbolToChainScopedIds?: SymbolLookups["symbolToChainScopedIds"];
  validationReferences?: PriceValidationReferences;
  stablecoinPriceById: Map<string, number>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  db?: D1Database;
  signal?: AbortSignal;
  deadline?: SlotDeadline;
  /** When false, skip score-ineligible shadow deployments whose targets are discarded outside the daily shadow slot. */
  includeShadowDeployments?: boolean;
  pricingOnly?: PricingOnlyCapture;
  dependencies?: Dependencies;
}): Promise<TargetEnrichmentTelemetry> {
  const probes = new Map<string, PoolProbe>();
  const deploymentsByChain = new Map<string, UniswapV4Deployment>();
  for (const [stablecoinId, metric] of input.metrics) {
    for (const pool of metric.pools) {
      if (normalizeProtocol(pool.project) !== "uniswap-v4" || pool.extra?.measuredExecutionTarget ||
        pool.extra?.measurement?.synthetic || pool.extra?.measurement?.decayed || !Number.isFinite(pool.tvlUsd) || pool.tvlUsd <= 0) continue;
      const chain = canonicalExitRouteChain(pool.chain);
      const deployment = getUniswapV4Deployment(chain);
      if (!deployment) continue;
      const shadowSkippedForScoring = input.includeShadowDeployments === false && !deployment.scoreEligible;
      if (shadowSkippedForScoring && (pool.tvlUsd < DEX_PROTOCOL_SOURCE_MIN_TVL_USD || !input.pricingOnly?.hasSizedCoin(stablecoinId))) continue;
      const poolId = extractExactUniswapV4PoolId(pool.poolId, chain);
      if (!poolId) continue;
      if (!shadowSkippedForScoring) {
        pool.extra ??= {};
        pool.extra.executionCapabilityGate = { family: "measured-execution", reason: "target-unresolved" };
      }
      deploymentsByChain.set(chain, deployment);
      const key = canonicalExitRouteAssetKey(chain, poolId);
      const probe = probes.get(key) ?? { deployment, poolId, references: [], tvlUsd: pool.tvlUsd };
      probe.references.push({ stablecoinId, pool, ...(shadowSkippedForScoring ? { pricingOnlyOnly: true } : {}) });
      probe.tvlUsd = Math.max(probe.tvlUsd, pool.tvlUsd);
      probes.set(key, probe);
    }
  }
  const telemetry: TargetEnrichmentTelemetry = [];
  const entryForChain = (chain: string) => {
    let entry = telemetry.find((row) => row.chain === chain);
    if (!entry) {
      entry = { adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, chain, candidates: 0, attempted: 0, enriched: 0, dropReasons: {} };
      telemetry.push(entry);
    }
    return entry;
  };
  for (const probe of probes.values()) {
    const scoredCount = probe.references.filter((ref) => !ref.pricingOnlyOnly).length;
    if (scoredCount > 0) entryForChain(probe.deployment.chain).candidates += scoredCount;
  }
  if (!probes.size || !input.chainRpcs) {
    for (const entry of telemetry) incrementReason(entry.dropReasons, "rpc-unconfigured", entry.candidates);
    return telemetry;
  }
  // Load immutable PoolId -> PoolKey caches in parallel (local D1 binding) so
  // repeat runs spend batched multicalls on hook-free pools and 0 RPC calls on
  // permanently ineligible hooked/native pools.
  const cachedKeysByChain = new Map<string, Map<string, PoolKey>>();
  if (input.db) {
    const readNowSec = Math.floor(Date.now() / 1_000);
    const db = input.db;
    const reads = await mapWithConcurrency([...deploymentsByChain], 4, async ([chain, deployment]) => {
      try {
        const read = await readCacheWithPolicy(db, poolKeyCachePolicy(deployment), readNowSec, input.signal);
        return [chain, read.usable ? new Map(Object.entries(read.value.keys)) : null] as const;
      } catch (error) {
        rethrowIfAborted(error, input.signal);
        return [chain, null] as const;
      }
    });
    for (const [chain, keys] of reads) {
      if (keys) cachedKeysByChain.set(chain, keys);
    }
  }
  const activeProbes: PoolProbe[] = [];
  const cachedIneligibleProbes = new Set<PoolProbe>();
  for (const probe of probes.values()) {
    const cachedKey = cachedKeysByChain.get(probe.deployment.chain)?.get(probe.poolId);
    if (cachedKey) {
      if (!isEligibleHookFreeErc20Key(cachedKey)) {
        cachedIneligibleProbes.add(probe);
        for (const { pool, pricingOnlyOnly } of probe.references) {
          if (pricingOnlyOnly) continue;
          pool.extra!.measuredExecutionDiagnostic = { adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, detail: "initialize-or-state-unresolved" };
          incrementReason(entryForChain(probe.deployment.chain).dropReasons, "initialize-or-state-unresolved");
        }
        continue;
      }
      probe.cachedKey = cachedKey;
    }
    activeProbes.push(probe);
  }
  const deps = input.dependencies ?? DEFAULT_DEPENDENCIES;
  const nowMs = Date.now();
  const deadlineMs = nowMs + (input.deadline?.childCeilingMs(MAX_WALL_MS, nowMs) ?? MAX_WALL_MS);
  const budget = createDexMeasuredExecutionRpcBudget({ maxRequests: MAX_REQUESTS, deadlineMs });
  const rpcOptions: EvmRpcOptions = {
    chainRpcs: input.chainRpcs, signal: input.signal, timeoutMs: REQUEST_TIMEOUT_MS, deadlineMs, maxRetries: 0,
    beforeRequest: () => budget.tryConsume(),
  };
  const byChain = new Map<string, PoolProbe[]>();
  const selectedProbes = new Set<PoolProbe>();
  const attemptedProbes = new Set<PoolProbe>();
  // Prioritize: (1) active score-eligible chains, (2) cached PoolKeys (1 multicall each),
  // (3) multi-tracked stablecoin pairs ahead of single-sided/untracked pools, (4) TVL.
  const orderedProbes = activeProbes.sort((a, b) =>
    Number(b.deployment.scoreEligible) - Number(a.deployment.scoreEligible) ||
    Number(b.cachedKey != null) - Number(a.cachedKey != null) ||
    Number(b.references.length > 1) - Number(a.references.length > 1) ||
    b.tvlUsd - a.tvlUsd,
  );
  for (const probe of orderedProbes.slice(0, MAX_POOLS)) {
    selectedProbes.add(probe);
    const chainProbes = byChain.get(probe.deployment.chain) ?? [];
    chainProbes.push(probe);
    byChain.set(probe.deployment.chain, chainProbes);
  }
  for (const [chain, chainProbes] of byChain) {
    if (budget.stopReason || budget.remainingRequests < MIN_CHAIN_SETUP_REQUESTS || Date.now() >= deadlineMs - REQUEST_TIMEOUT_MS) break;
    const mark = (detail: string) => {
      for (const probe of chainProbes) for (const reference of probe.references) {
        if (reference.pricingOnlyOnly) continue;
        reference.pool.extra!.measuredExecutionDiagnostic = { adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, detail };
        incrementReason(entryForChain(probe.deployment.chain).dropReasons, detail);
      }
    };
    for (const probe of chainProbes) {
      attemptedProbes.add(probe);
      const scoredCount = probe.references.filter((ref) => !ref.pricingOnlyOnly).length;
      if (scoredCount > 0) entryForChain(chain).attempted += scoredCount;
    }
    try {
      const blockNumber = await deps.blockNumber(chain, rpcOptions);
      const header = blockNumber == null ? null : await deps.header(chain, blockNumber, rpcOptions);
      const nowSec = Math.floor(Date.now() / 1_000);
      if (!header || header.timestamp > nowSec + 60 || nowSec - header.timestamp > MAX_BLOCK_AGE_SEC) { mark(budget.stopReason ?? "identity-block-unavailable"); continue; }
      const verified = await deps.verify({ deployment: chainProbes[0]!.deployment, blockNumber: header.number, blockHash: header.hash, chainRpcs: input.chainRpcs, signal: input.signal, rpcBudget: budget });
      if (!verified.ok) { mark(verified.reason); continue; }
      // Pool discovery must not spend the request/time needed to confirm the
      // pinned header. Otherwise a bounded search discards earlier valid reads
      // from this chain as an apparent reorg when final admission cannot run.
      let identityStopReason: "request-budget-exhausted" | "runtime-deadline-exceeded" | null = null;
      const identityDeadlineMs = deadlineMs - REQUEST_TIMEOUT_MS;
      const identityRpcOptions: EvmRpcOptions = {
        ...rpcOptions,
        stateBlockHash: header.hash,
        deadlineMs: identityDeadlineMs,
        beforeRequest: () => {
          if (Date.now() >= identityDeadlineMs) {
            identityStopReason = "runtime-deadline-exceeded";
            return false;
          }
          if (budget.remainingRequests <= 1) {
            identityStopReason = "request-budget-exhausted";
            return false;
          }
          return budget.tryConsume();
        },
      };
      const pending: { pool: PoolEntry; target: DexMeasuredExecutionTarget }[] = [];
      const pendingPricingOnly: DexMeasuredExecutionTarget[] = [];
      const pendingPricingOnlyEvictions: Array<{ stablecoinId: string; poolId: string; tokenAddresses?: readonly [string, string] }> = [];
      const newlyResolvedKeys = new Map<string, PoolKey>();
      const recordProbeCandidate = (probe: PoolProbe, candidate: UniswapV4ExecutionCandidate | null, confirmedEmpty = false) => {
        const physicalId = canonicalExitRouteAssetKey(chain, probe.poolId);
        const cachedTokenAddresses: readonly [string, string] | undefined = probe.cachedKey
          ? [probe.cachedKey.currency0, probe.cachedKey.currency1]
          : undefined;
        for (const { stablecoinId, pool, pricingOnlyOnly } of probe.references) {
          const targetInput = candidate && {
            candidate, stablecoinId, chainAddressToId: input.chainAddressToId,
            validationReferences: input.validationReferences,
            symbolToChainScopedIds: input.symbolToChainScopedIds,
            stablecoinPriceById: input.stablecoinPriceById,
            retainedTvlUsd: pool.tvlUsd, identityMatch: "exact-pool-id" as const, capturedAt: header.timestamp,
          };
          if (pricingOnlyOnly) {
            const pricingOnlyTarget = targetInput && input.pricingOnly?.buildV4(targetInput);
            if (pricingOnlyTarget) pendingPricingOnly.push(pricingOnlyTarget);
            else if (confirmedEmpty) pendingPricingOnlyEvictions.push({ stablecoinId, poolId: physicalId, tokenAddresses: cachedTokenAddresses });
            continue;
          }
          const target = targetInput && buildUniswapV4MeasuredExecutionTarget(targetInput);
          if (target) pending.push({ pool, target });
          else {
            const pricingOnlyTarget = targetInput && input.pricingOnly?.buildV4(targetInput);
            if (pricingOnlyTarget) pendingPricingOnly.push(pricingOnlyTarget);
            else if (confirmedEmpty) pendingPricingOnlyEvictions.push({ stablecoinId, poolId: physicalId, tokenAddresses: cachedTokenAddresses });
            pool.extra!.measuredExecutionDiagnostic = { adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, detail: "initialize-or-state-unresolved" };
            incrementReason(entryForChain(chain).dropReasons, "initialize-or-state-unresolved");
          }
        }
      };

      const cachedProbes = chainProbes.filter((probe) => probe.cachedKey != null);
      const uncachedProbes = chainProbes.filter((probe) => probe.cachedKey == null);
      const tokenMetaCache = new Map<string, { decimals: number; symbol: string }>();
      const readCachedProbesIndividually = async (probesToRead: readonly PoolProbe[]) => {
        for (const probe of probesToRead) {
          if (budget.stopReason || identityStopReason) break;
          if (Date.now() >= identityDeadlineMs) { identityStopReason = "runtime-deadline-exceeded"; break; }
          let confirmedEmpty = false;
          const candidate = await readUniswapV4ExecutionCandidate({
            deployment: probe.deployment, poolId: probe.poolId, retainedTvlUsd: probe.tvlUsd,
            blockNumber: header.number, rpcOptions: identityRpcOptions, cachedKey: probe.cachedKey,
            onConfirmedEmpty: () => { confirmedEmpty = true; },
            dependencies: deps,
          });
          if (Date.now() >= identityDeadlineMs) identityStopReason = "runtime-deadline-exceeded";
          if (budget.stopReason || identityStopReason) break;
          if (candidate) {
            for (const token of candidate.tokens) tokenMetaCache.set(token.address, { decimals: token.decimals, symbol: token.symbol });
          }
          recordProbeCandidate(probe, candidate, confirmedEmpty);
        }
      };

      // Batch cached hook-free pools (up to 10 per Multicall3, deduplicating token
      // decimals/symbol) so 40-80 repeat pools take ~5-8 RPCs instead of 40-80.
      for (let start = 0; start < cachedProbes.length; start += V4_CACHED_STATE_BATCH_SIZE) {
        if (budget.stopReason || identityStopReason) break;
        if (Date.now() >= identityDeadlineMs) { identityStopReason = "runtime-deadline-exceeded"; break; }
        const batch = cachedProbes.slice(start, start + V4_CACHED_STATE_BATCH_SIZE);
        if (batch.length === 1) {
          await readCachedProbesIndividually(batch);
          continue;
        }
        const deployment = batch[0]!.deployment;
        const missingTokens = new Set<`0x${string}`>();
        const calls: Array<{ label: string; target: `0x${string}`; callData: `0x${string}`; allowFailure: true }> = [];
        for (let idx = 0; idx < batch.length; idx++) {
          const probe = batch[idx]!;
          const key = probe.cachedKey!;
          calls.push(
            { label: `p${idx}-slot0`, target: deployment.stateViewAddress, callData: encodeFunctionData({ abi: STATE_ABI, functionName: "getSlot0", args: [probe.poolId] }), allowFailure: true },
            { label: `p${idx}-liquidity`, target: deployment.stateViewAddress, callData: encodeFunctionData({ abi: STATE_ABI, functionName: "getLiquidity", args: [probe.poolId] }), allowFailure: true },
          );
          if (!tokenMetaCache.has(key.currency0)) missingTokens.add(key.currency0);
          if (!tokenMetaCache.has(key.currency1)) missingTokens.add(key.currency1);
        }
        for (const currency of missingTokens) {
          calls.push(
            { label: `t-dec-${currency}`, target: currency, callData: encodeFunctionData({ abi: TOKEN_ABI, functionName: "decimals" }), allowFailure: true },
            { label: `t-sym-${currency}`, target: currency, callData: encodeFunctionData({ abi: TOKEN_ABI, functionName: "symbol" }), allowFailure: true },
          );
        }
        let results: Awaited<ReturnType<Dependencies["multicall"]>> = null;
        try {
          results = await deps.multicall(chain, calls, header.number, identityRpcOptions);
        } catch (error) {
          rethrowIfAborted(error, input.signal);
        }
        if (Date.now() >= identityDeadlineMs) identityStopReason = "runtime-deadline-exceeded";
        if (budget.stopReason || identityStopReason) break;
        if (!results || results.length !== calls.length) {
          await readCachedProbesIndividually(batch);
          continue;
        }
        const byLabel = new Map(results.map((row) => [row.label, row]));
        for (const currency of missingTokens) {
          const decRow = byLabel.get(`t-dec-${currency}`);
          const symRow = byLabel.get(`t-sym-${currency}`);
          if (!decRow?.success || !symRow?.success) continue;
          try {
            const decimals = decodeFunctionResult({ abi: TOKEN_ABI, functionName: "decimals", data: decRow.returnData });
            const symbol = decodeFunctionResult({ abi: TOKEN_ABI, functionName: "symbol", data: symRow.returnData }).trim();
            if (symbol && symbol.length <= 128) tokenMetaCache.set(currency, { decimals, symbol });
          } catch { /* unreadable token metadata fails closed per pool below */ }
        }
        for (let idx = 0; idx < batch.length; idx++) {
          const probe = batch[idx]!;
          const key = probe.cachedKey!;
          const slotRow = byLabel.get(`p${idx}-slot0`);
          const liqRow = byLabel.get(`p${idx}-liquidity`);
          const meta0 = tokenMetaCache.get(key.currency0);
          const meta1 = tokenMetaCache.get(key.currency1);
          let candidate: UniswapV4ExecutionCandidate | null = null;
          let confirmedEmpty = false;
          if (slotRow?.success && liqRow?.success) {
            try {
              const [sqrtPriceX96, , , lpFee] = decodeFunctionResult({ abi: STATE_ABI, functionName: "getSlot0", data: slotRow.returnData });
              const liquidity = decodeFunctionResult({ abi: STATE_ABI, functionName: "getLiquidity", data: liqRow.returnData });
              if (sqrtPriceX96 <= 0n || liquidity <= 0n || lpFee !== key.feePips) {
                confirmedEmpty = true;
              } else if (meta0 && meta1) {
                const token1Price = sqrtRatioToSpotPrice(sqrtPriceX96, meta0.decimals, meta1.decimals);
                if (Number.isFinite(token1Price) && token1Price > 0 && Number.isFinite(1 / token1Price)) {
                  candidate = {
                    chain: deployment.chain, poolId: probe.poolId,
                    feePips: key.feePips, tickSpacing: key.tickSpacing, hookAddress: key.hookAddress,
                    activeLiquidity: liquidity.toString(), tvlUsd: probe.tvlUsd,
                    token0Price: 1 / token1Price, token1Price,
                    tokens: [
                      { address: key.currency0, decimals: meta0.decimals, symbol: meta0.symbol },
                      { address: key.currency1, decimals: meta1.decimals, symbol: meta1.symbol },
                    ],
                  };
                }
              }
            } catch { candidate = null; }
          }
          recordProbeCandidate(probe, candidate, confirmedEmpty);
        }
      }

      // Pre-screen uncached pools via batched StateView.getSlot0 + getLiquidity so
      // empty/uninitialized pools never spend eth_getLogs or 25-step storage binary searches.
      type PreScreenOutcome = { kind: "active"; state: PreScreenedUniswapV4State } | { kind: "empty" } | { kind: "unavailable" };
      const preScreenedByPool = new Map<PoolProbe, PreScreenOutcome>();
      if (uncachedProbes.length >= V4_PRESCREEN_MIN_POOLS) {
        const deployment = uncachedProbes[0]!.deployment;
        for (let start = 0; start < uncachedProbes.length; start += V4_PRESCREEN_BATCH_SIZE) {
          if (budget.stopReason || identityStopReason) break;
          if (Date.now() >= identityDeadlineMs) { identityStopReason = "runtime-deadline-exceeded"; break; }
          const batch = uncachedProbes.slice(start, start + V4_PRESCREEN_BATCH_SIZE);
          const calls = batch.flatMap((probe, idx) => [
            { label: `pre${idx}-slot0`, target: deployment.stateViewAddress, callData: encodeFunctionData({ abi: STATE_ABI, functionName: "getSlot0", args: [probe.poolId] }), allowFailure: true },
            { label: `pre${idx}-liquidity`, target: deployment.stateViewAddress, callData: encodeFunctionData({ abi: STATE_ABI, functionName: "getLiquidity", args: [probe.poolId] }), allowFailure: true },
          ]);
          const results = await deps.multicall(chain, calls, header.number, identityRpcOptions);
          if (Date.now() >= identityDeadlineMs) identityStopReason = "runtime-deadline-exceeded";
          if (identityStopReason) break;
          if (!results || results.length !== calls.length) break;
          const byLabel = new Map(results.map((row) => [row.label, row]));
          for (let idx = 0; idx < batch.length; idx++) {
            const probe = batch[idx]!;
            const slotRow = byLabel.get(`pre${idx}-slot0`);
            const liqRow = byLabel.get(`pre${idx}-liquidity`);
            if (!slotRow?.success || !liqRow?.success) {
              preScreenedByPool.set(probe, { kind: "unavailable" });
              continue;
            }
            try {
              const [sqrtPriceX96, , , lpFee] = decodeFunctionResult({ abi: STATE_ABI, functionName: "getSlot0", data: slotRow.returnData });
              const liquidity = decodeFunctionResult({ abi: STATE_ABI, functionName: "getLiquidity", data: liqRow.returnData });
              preScreenedByPool.set(probe, sqrtPriceX96 > 0n && liquidity > 0n
                ? { kind: "active", state: { sqrtPriceX96, lpFee, liquidity } }
                : { kind: "empty" });
            } catch {
              preScreenedByPool.set(probe, { kind: "unavailable" });
            }
          }
        }
      }

      for (const probe of uncachedProbes) {
        if (budget.stopReason || identityStopReason) break;
        if (Date.now() >= identityDeadlineMs) {
          identityStopReason = "runtime-deadline-exceeded";
          break;
        }
        const preScreened = preScreenedByPool.get(probe);
        if (preScreened?.kind === "empty" || preScreened?.kind === "unavailable") {
          recordProbeCandidate(probe, null, preScreened.kind === "empty");
          continue;
        }
        let confirmedEmpty = false;
        const candidate = await readUniswapV4ExecutionCandidate({
          deployment: probe.deployment, poolId: probe.poolId, retainedTvlUsd: probe.tvlUsd,
          blockNumber: header.number, rpcOptions: identityRpcOptions, cachedKey: probe.cachedKey,
          preScreenedState: preScreened?.state,
          onResolvedKey: (key) => { newlyResolvedKeys.set(probe.poolId, key); },
          onConfirmedEmpty: () => { confirmedEmpty = true; },
          dependencies: deps,
        });
        if (Date.now() >= identityDeadlineMs) identityStopReason = "runtime-deadline-exceeded";
        if (identityStopReason) break;
        recordProbeCandidate(probe, candidate, confirmedEmpty);
      }
      const finalHeader = await deps.header(chain, header.number, rpcOptions);
      if (!finalHeader || finalHeader.hash !== header.hash) { mark(budget.stopReason ?? "identity-block-reorg-or-unavailable"); continue; }
      for (const eviction of pendingPricingOnlyEvictions) {
        if (eviction.tokenAddresses) {
          input.pricingOnly?.evictSubFloorPool(
            chain,
            eviction.poolId,
            eviction.tokenAddresses.map((address) => ({ address })),
            eviction.stablecoinId,
          );
        } else {
          input.pricingOnly?.evict(eviction.stablecoinId, eviction.poolId);
        }
      }
      for (const target of pendingPricingOnly) {
        input.pricingOnly?.add(target, target.retainedTvlUsd, {
          authoritative: target.retainedTvlUsd >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD,
        });
      }
      for (const { pool, target } of pending) {
        pool.extra!.measuredExecutionTarget = target;
        delete pool.extra!.executionCapabilityGate;
        delete pool.extra!.measuredExecutionDiagnostic;
        entryForChain(chain).enriched++;
      }
      if (input.db && newlyResolvedKeys.size > 0) {
        const merged = new Map(cachedKeysByChain.get(chain));
        for (const [poolId, key] of newlyResolvedKeys) merged.set(poolId, key);
        if (merged.size > MAX_CACHED_POOL_KEYS) {
          const retainedPoolIds = new Set(chainProbes.map((probe) => probe.poolId));
          const trimmed = new Map<string, PoolKey>();
          for (const [poolId, key] of merged) if (retainedPoolIds.has(poolId as `0x${string}`)) trimmed.set(poolId, key);
          for (const [poolId, key] of [...merged.entries()].reverse()) {
            if (trimmed.size >= MAX_CACHED_POOL_KEYS) break;
            if (!trimmed.has(poolId)) trimmed.set(poolId, key);
          }
          merged.clear();
          for (const [poolId, key] of trimmed) merged.set(poolId, key);
        }
        try {
          await writeCacheWithPolicy(
            input.db,
            poolKeyCachePolicy(chainProbes[0]!.deployment),
            {
              version: POOL_KEY_CACHE_VERSION,
              chain,
              poolManagerAddress: chainProbes[0]!.deployment.poolManagerAddress,
              keys: Object.fromEntries(merged),
            },
            header.timestamp,
            input.signal,
          );
        } catch (error) {
          rethrowIfAborted(error, input.signal);
        }
      }
      if (identityStopReason) {
        for (const probe of chainProbes) for (const { pool, pricingOnlyOnly } of probe.references) {
          if (pricingOnlyOnly || pool.extra!.measuredExecutionTarget || pool.extra!.measuredExecutionDiagnostic) continue;
          pool.extra!.measuredExecutionDiagnostic = { adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, detail: identityStopReason };
          incrementReason(entryForChain(chain).dropReasons, identityStopReason);
        }
      }
    } catch (error) {
      rethrowIfAborted(error, input.signal);
      mark("identity-transport-unavailable");
    }
  }
  const unattemptedReason = budget.stopReason ?? (
    Date.now() >= deadlineMs - REQUEST_TIMEOUT_MS ? "runtime-deadline-exceeded" : "request-budget-exhausted"
  );
  for (const probe of probes.values()) {
    if (cachedIneligibleProbes.has(probe)) continue;
    const scoredRefs = probe.references.filter((ref) => !ref.pricingOnlyOnly);
    if (scoredRefs.length === 0) continue;
    if (!selectedProbes.has(probe)) incrementReason(entryForChain(probe.deployment.chain).dropReasons, "enrichment-cap", scoredRefs.length);
    else if (!attemptedProbes.has(probe)) {
      for (const { pool } of scoredRefs) {
        pool.extra!.measuredExecutionDiagnostic = { adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, detail: unattemptedReason };
      }
      incrementReason(entryForChain(probe.deployment.chain).dropReasons, unattemptedReason, scoredRefs.length);
    }
    else if (budget.stopReason) {
      const deferred = scoredRefs.filter(({ pool }) => !pool.extra?.measuredExecutionTarget && !pool.extra?.measuredExecutionDiagnostic).length;
      if (deferred > 0) incrementReason(entryForChain(probe.deployment.chain).dropReasons, budget.stopReason, deferred);
    }
  }
  return telemetry;
}
