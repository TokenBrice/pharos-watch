import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import { encodeFunctionData, keccak256, parseAbi } from "viem/utils";
import type { DexApiFetchResult, DexApiPool, DexApiPricingOnlyInvalidation } from "../../lib/dex-api-types";
import { makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { throwIfAborted } from "../../lib/abort";
import {
  fetchEvmBlockHeader,
  fetchEvmBlockHeaderAtTag,
  fetchEvmCallHexAtBlock,
  fetchEvmCodeAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  type EvmMulticall3Call,
  type EvmRpcOptions,
} from "../../lib/evm-rpc";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { buildChainAddressKey } from "../../lib/dex-liquidity-token-resolution";
import { sqrtRatioToSpotPrice } from "../../lib/solana-whirlpool/amm-math";
import { classifyClPoolType, normalizeFeeRateFromBps } from "../../lib/dex-market-primitives/direct-source-helpers";
import { DIRECT_API_PROVIDER_TIMEOUT_MS } from "./direct-api-policy";
import {
  decodeStagedMulticallResult,
  exactAmountToDecimal,
  isErc20Decimals,
  mapStagedMulticallResults,
  rawAmountToDecimal,
} from "./staged-pool-recovery";
import { toErrorMessage } from "@shared/lib/error-utils";
import { canonicalEvmAddress } from "@shared/lib/evm-address";

import { AERO_DEPLOYMENTS } from "@shared/lib/dex-aero-deployments";

export { AERO_CHAINS } from "@shared/lib/dex-aero-deployments";

/** Per-chain read bound; a larger census fails the chain with a named `pool-count-cap` reason (#1630). */
const MAX_POOLS_PER_CHAIN = 5_000;
/** Census size that warns before the cap fails the chain. */
const POOL_COUNT_WARNING = MAX_POOLS_PER_CHAIN * 0.8;
/** An opening head outside these bounds fails over, then fails the chain before any state is read. */
const HEAD_MAX_AGE_SEC = 10 * 60;
const HEAD_MAX_FUTURE_SKEW_SEC = 5;
const MAX_ABS_TICK = 887_272;
const SUGAR_PAGE_SIZE = 150;
const MULTICALL_BATCH_SIZE = 150;
const VOLUME_WINDOW_SEC = 86_400;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
/**
 * Serial chain reads stop with headroom before the outer provider timeout, so
 * a slow late chain degrades by name instead of discarding earlier chains.
 */
const AERO_RUN_BUDGET_MS = DIRECT_API_PROVIDER_TIMEOUT_MS - 15_000;
const AERO_CHAIN_BUDGET_MS = 20_000;
/** One unretried attempt per endpoint, so a stalled RPC fails over well inside the chain budget. */
const AERO_RPC_TIMEOUT_MS = 5_000;

/** Interface fragments only; field order is the deployed tuple layout. */
const SUGAR_ABI = parseAbi([
  "struct Lp { address lp; string symbol; uint8 decimals; uint256 liquidity; int24 poolType; int24 tick; uint160 sqrtRatio; address token0; uint256 reserve0; uint256 staked0; address token1; uint256 reserve1; uint256 staked1; address gauge; uint256 gaugeLiquidity; bool gaugeAlive; address rewardsManager; address factory; uint256 emissions; address emissionsToken; uint128 emissionsCap; uint256 poolFee; uint256 unstakedFee; uint256 token0Fees; uint256 token1Fees; uint48 createdAt; address nfpm; uint48 windowStart; uint48 windowEnd; int24 windowOpenTick; int24 windowCloseTick; uint256 windowSwapCount; uint256 windowVolume0; uint256 windowVolume1; uint256 windowFee0; uint256 windowFee1; uint256 windowMevVolume0; uint256 windowMevVolume1; uint256 windowMevFee0; uint256 windowMevFee1; }",
  "function count() view returns (uint256)",
  "function all(uint256 _limit, uint256 _offset, uint48 _window, uint8 _filter) view returns (Lp[])",
]);
const FACTORY_ABI = parseAbi([
  "function allPoolsLength() view returns (uint256)",
  "function tickSpacingToFee(int24 tickSpacing) view returns (uint24)",
  "function poolTape() view returns (address)",
  "function clPoolTape() view returns (address)",
  "function allowedCaller(address pool) view returns (address)",
]);
// Slipstream's trailing slot0 fields vary; only the first two words are read.
const CL_POOL_ABI = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick)"]);
const ERC20_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function balanceOf(address account) view returns (uint256)",
]);

type AeroSource = "aero-slipstream" | "aero-basic";
type PoolKind = "cl" | "stable" | "volatile";

/** The fields of a Sugar row that Pharos reads. */
interface SugarPool {
  lp: `0x${string}`;
  poolType: number;
  tick: number;
  sqrtRatio: bigint;
  token0: `0x${string}`;
  reserve0: bigint;
  token1: `0x${string}`;
  reserve1: bigint;
  factory: `0x${string}`;
  windowStart: number;
  windowEnd: number;
  windowCloseTick: number;
  windowSwapCount: bigint;
  windowVolume0: bigint;
  windowVolume1: bigint;
}

interface AeroSweepInput {
  chainAddressToId: Map<string, string>;
  trackedStablecoinPrices: Map<string, number>;
  chainRpcs?: Map<string, ChainRpcConfig>;
}

interface AeroChainSweep {
  chain: string;
  /** The read in flight, named when the chain budget expires. */
  stage: string;
  pools: DexApiPool[];
  /** CL pools whose pinned reads prove them drained or unpriced; missing evidence never lands here. */
  confirmedInvalidations: DexApiPricingOnlyInvalidation[];
  /** Lost evidence that degrades the chain; without a source it applies to both. */
  failures: { reason: string; source?: AeroSource }[];
  /** Lost volume evidence: the pools stay complete and publish no volume. */
  tapeUnreadable: Record<AeroSource, number>;
}

export type AeroSugarSweep = (signal?: AbortSignal) => Promise<readonly AeroChainSweep[]>;

function sourceOf(kind: PoolKind): AeroSource {
  return kind === "cl" ? "aero-slipstream" : "aero-basic";
}

function matchesPoolKind(poolType: number, kind: PoolKind): boolean {
  if (kind === "cl") return poolType > 0 && poolType <= 32_767;
  return poolType === (kind === "stable" ? 0 : -1);
}

function trackedPrice(input: AeroSweepInput, chain: string, address: string): number | null {
  const id = input.chainAddressToId.get(buildChainAddressKey(chain, address));
  const price = id ? input.trackedStablecoinPrices.get(id) : undefined;
  return price != null && Number.isFinite(price) && price > 0 ? price : null;
}

/** Tick spacing's base fee in basis points; the swap hook's live per-swap fee is not a tier. */
export function aeroBaseFeeBps(feePips: number | null): number | null {
  if (feePips == null || !Number.isInteger(feePips) || feePips <= 0 || feePips > 1_000_000) return null;
  return feePips / 100;
}

/**
 * Marginal spot price (token1 per token0) for Aero basic pools on decimal-adjusted reserves.
 * Volatile pools follow x*y = k (y/x); stable pools follow Solidly's x^3*y + x*y^3 = k,
 * giving |dy/dx| = (3*x^2*y + y^3) / (x^3 + 3*x*y^2) after max-scaling to avoid cubing overflow.
 */
function aeroBasicSpotPrice(reserve0: number, reserve1: number, stable: boolean): number | null {
  if (!(reserve0 > 0) || !(reserve1 > 0)) return null;
  let spot: number;
  if (stable) {
    const scale = Math.max(reserve0, reserve1);
    const x = reserve0 / scale;
    const y = reserve1 / scale;
    spot = (3 * x * x * y + y * y * y) / (x * x * x + 3 * x * y * y);
  } else {
    spot = reserve1 / reserve0;
  }
  return Number.isFinite(spot) && spot > 0 ? spot : null;
}

/**
 * Trailing 24h USD volume from the pool's tape window, or null when the tape
 * does not prove it: an unenrolled pool reports an empty window whatever it
 * trades. Each window side already counts both swap legs and MEV flow, so the
 * priced sides are averaged, never added.
 */
function aeroVolume24hUsd(
  row: SugarPool,
  /** The CL pool's proven current tick; null when unproven and for basic pools. */
  tick: number | null,
  headerTimestamp: number,
  tapeCaller: string | null,
  decimals: readonly [number, number],
  trackedPrices: readonly [number | null, number | null],
): number | null {
  const isCl = row.poolType > 0;
  const enrolled = tapeCaller != null && (isCl ? tapeCaller !== ZERO_ADDRESS : tapeCaller === row.factory);
  const fullWindow = row.windowEnd === headerTimestamp && row.windowEnd - row.windowStart === VOLUME_WINDOW_SEC;
  const tapeCurrent = !isCl || (tick != null && row.windowCloseTick === tick);
  if (!enrolled || !fullWindow || !tapeCurrent) return null;
  // Only a window without swaps or flow is a measured zero; any other zero contradicts itself.
  if (row.windowSwapCount === 0n) return row.windowVolume0 === 0n && row.windowVolume1 === 0n ? 0 : null;
  if (row.windowVolume0 === 0n || row.windowVolume1 === 0n) return null;
  const sides = [row.windowVolume0, row.windowVolume1].flatMap((volume, index) => {
    const price = trackedPrices[index];
    return price == null ? [] : [exactAmountToDecimal(volume, decimals[index]!) * price];
  });
  const volume = sides.reduce((sum, side) => sum + side, 0) / sides.length;
  return Number.isFinite(volume) && volume > 0 ? volume : null;
}

/**
 * One chain's complete pool census and state at a single pinned block hash.
 * Any gap in that authority throws: there is no factory-enumeration fallback.
 */
async function sweepAeroChain(
  input: AeroSweepInput,
  deployment: (typeof AERO_DEPLOYMENTS)[number],
  signal: AbortSignal,
  sweep: AeroChainSweep,
): Promise<void> {
  const { chain, sugarAddress } = deployment;
  const options: EvmRpcOptions = {
    signal,
    timeoutMs: AERO_RPC_TIMEOUT_MS,
    maxRetries: 0,
    chainRpcs: input.chainRpcs,
    multicallBatchSize: MULTICALL_BATCH_SIZE,
    // Keep the pinned reads on the endpoint that served the head.
    rpcAffinity: {},
  };
  const header = await fetchEvmBlockHeaderAtTag(chain, "latest", {
    ...options,
    minTimestampSec: Math.floor(Date.now() / 1000) - HEAD_MAX_AGE_SEC,
    maxFutureSkewSec: HEAD_MAX_FUTURE_SKEW_SEC,
  });
  if (!header) throw new Error("block-unavailable");
  const block = header.number;
  const pinned: EvmRpcOptions = { ...options, stateBlockHash: header.hash };
  sweep.stage = "sugar-code";
  const code = await fetchEvmCodeAtBlock(chain, sugarAddress, block, pinned);
  if (!code) throw new Error("sugar-code-unavailable");
  if (keccak256(code) !== deployment.sugarCodeHash) throw new Error("sugar-code-hash-mismatch");
  const readPinned = async (calls: readonly EvmMulticall3Call[], stage: string) => {
    sweep.stage = stage;
    const results = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls, block, pinned);
    if (!results) throw new Error(`${stage}-unavailable`);
    return mapStagedMulticallResults(results);
  };

  const factories = new Map<string, PoolKind>([
    ...deployment.clFactories.map((factory) => [factory, "cl"] as const),
    ...deployment.stableFactories.map((factory) => [factory, "stable"] as const),
    ...deployment.volatileFactories.map((factory) => [factory, "volatile"] as const),
  ]);
  const tapeFunction = (kind: PoolKind) => (kind === "cl" ? "clPoolTape" : "poolTape");
  const authority = await readPinned([
    { label: "count", target: sugarAddress, callData: encodeFunctionData({ abi: SUGAR_ABI, functionName: "count" }) },
    ...[...factories].flatMap(([factory, kind]) => [
      { label: `${factory}-pools`, target: factory, callData: encodeFunctionData({ abi: FACTORY_ABI, functionName: "allPoolsLength" }) },
      { label: `${factory}-tape`, target: factory, callData: encodeFunctionData({ abi: FACTORY_ABI, functionName: tapeFunction(kind) }) },
    ]),
  ], "sugar-authority");
  const count = decodeStagedMulticallResult<bigint>(authority.get("count"), SUGAR_ABI, "count");
  if (count == null) throw new Error("sugar-count-unavailable");
  if (count > BigInt(MAX_POOLS_PER_CHAIN)) throw new Error(`pool-count-cap:${sugarAddress}:${count}`);
  if (count >= BigInt(POOL_COUNT_WARNING)) {
    logWorkerEvent({
      scope: "handler", level: "warn", event: "dex_liquidity.aero_pool_count_near_cap", source: "aero-sugar",
      message: "Aero pool census is near the per-chain cap", metadata: { chain, pools: Number(count), cap: MAX_POOLS_PER_CHAIN },
    });
  }
  const tapes = new Map<string, string | null>();
  const expectedRows = new Map<string, bigint>();
  for (const [factory, kind] of factories) {
    const pools = decodeStagedMulticallResult<bigint>(authority.get(`${factory}-pools`), FACTORY_ABI, "allPoolsLength");
    if (pools == null) throw new Error(`pool-count-unavailable:${factory}`);
    if (pools > BigInt(MAX_POOLS_PER_CHAIN)) throw new Error(`pool-count-cap:${factory}:${pools}`);
    expectedRows.set(factory, pools);
    tapes.set(factory, canonicalEvmAddress(
      decodeStagedMulticallResult<string>(authority.get(`${factory}-tape`), FACTORY_ABI, tapeFunction(kind)), { allowZero: false },
    ));
  }

  const isTracked = (address: string) => input.chainAddressToId.has(buildChainAddressKey(chain, address));
  const seen = new Set<string>();
  const rowsByFactory = new Map<string, number>();
  const mistyped = { "aero-slipstream": 0, "aero-basic": 0 };
  const unreadable = { "aero-slipstream": 0, "aero-basic": 0 };
  const candidates: (SugarPool & { kind: PoolKind })[] = [];
  let rowCount = 0;
  for (let offset = 0; offset < Number(count); offset += SUGAR_PAGE_SIZE) {
    throwIfAborted(signal);
    sweep.stage = `sugar-page-${offset}`;
    const data = await fetchEvmCallHexAtBlock(chain, sugarAddress, encodeFunctionData({
      abi: SUGAR_ABI,
      functionName: "all",
      // `_filter` selects listed tokens, not a pool family: always read every pool.
      args: [BigInt(SUGAR_PAGE_SIZE), BigInt(offset), VOLUME_WINDOW_SEC, 0],
    }), block, pinned);
    const page = data && decodeStagedMulticallResult<readonly SugarPool[]>(
      { label: "page", success: true, returnData: data }, SUGAR_ABI, "all",
    );
    if (!page) throw new Error(`sugar-page-unavailable:${offset}`);
    rowCount += page.length;
    for (const row of page) {
      const lp = canonicalEvmAddress(row.lp, { allowZero: false });
      const factory = canonicalEvmAddress(row.factory)!;
      // A zero LP is no pool identity, so the count check below fails the chain.
      if (!lp) continue;
      seen.add(lp);
      rowsByFactory.set(factory, (rowsByFactory.get(factory) ?? 0) + 1);
      const kind = factories.get(factory);
      const token0 = canonicalEvmAddress(row.token0, { allowZero: false });
      const token1 = canonicalEvmAddress(row.token1, { allowZero: false });
      if (!kind) continue;
      // Zero or identical legs are malformed evidence, unlike a valid pair Pharos does not track.
      if (!token0 || !token1 || token0 === token1) {
        unreadable[sourceOf(kind)]++;
        continue;
      }
      if (!isTracked(token0) && !isTracked(token1)) continue;
      if (matchesPoolKind(row.poolType, kind)) candidates.push({ ...row, kind, lp, factory, token0, token1 });
      else mistyped[sourceOf(kind)]++;
    }
  }
  if (rowCount !== Number(count) || seen.size !== rowCount) {
    throw new Error(`sugar-count-mismatch:${seen.size}/${rowCount}/${count}`);
  }
  for (const [factory, pools] of expectedRows) {
    const rows = rowsByFactory.get(factory) ?? 0;
    if (BigInt(rows) !== pools) throw new Error(`sugar-count-mismatch:${factory}:${rows}/${pools}`);
  }
  for (const [factory, rows] of rowsByFactory) {
    if (!factories.has(factory)) sweep.failures.push({ reason: `sugar-unreviewed-factory:${factory}:${rows}` });
  }
  for (const source of ["aero-slipstream", "aero-basic"] as const) {
    if (mistyped[source] > 0) sweep.failures.push({ reason: `sugar-pool-type-mismatch:${mistyped[source]}`, source });
  }

  const tokens = [...new Set(candidates.flatMap((row) => [row.token0, row.token1]))];
  const tiers = new Map(candidates.filter((row) => row.kind === "cl").map((row) => [`${row.factory}-fee-${row.poolType}`, row]));
  const state = await readPinned([
    ...tokens.flatMap((token) => (["decimals", "symbol"] as const).map((functionName) => ({
      label: `${token}-${functionName}`, target: token, callData: encodeFunctionData({ abi: ERC20_ABI, functionName }),
    }))),
    // Sugar's own pool fee is the live dynamic fee; the tier is the factory's base fee.
    ...[...tiers].map(([label, row]) => ({
      label, target: row.factory,
      callData: encodeFunctionData({ abi: FACTORY_ABI, functionName: "tickSpacingToFee", args: [row.poolType] }),
    })),
    ...candidates.flatMap((row) => {
      const tape = tapes.get(row.factory);
      return [
        ...(tape ? [{ label: `${row.lp}-caller`, target: tape,
          callData: encodeFunctionData({ abi: FACTORY_ABI, functionName: "allowedCaller", args: [row.lp] }) }] : []),
        // Sugar reports a reverted CL balance read as zero, so a zero needs its own read.
        ...(row.kind === "cl" ? [[row.token0, row.reserve0], [row.token1, row.reserve1]] as const : [])
          .filter(([, reserve]) => reserve === 0n)
          .map(([token]) => ({ label: `${row.lp}-${token}-balance`, target: token,
            callData: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [row.lp] }) })),
        // A zero price evicts the pool from the pricing catalog, so it needs its own read too.
        ...(row.kind === "cl" && row.sqrtRatio === 0n ? [{ label: `${row.lp}-slot0`, target: row.lp,
          callData: encodeFunctionData({ abi: CL_POOL_ABI, functionName: "slot0" }) }] : []),
      ];
    }),
  ], "pool-state");
  sweep.stage = "closing-head";
  const closing = await fetchEvmBlockHeader(chain, block, options);
  if (closing?.number !== header.number || closing.hash !== header.hash) throw new Error("sugar-block-changed");

  for (const row of candidates) {
    const source = sourceOf(row.kind);
    const isCl = row.kind === "cl";
    const legs = ([[row.token0, row.reserve0], [row.token1, row.reserve1]] as const).map(([address, reserve]) => ({
      address,
      decimals: decodeStagedMulticallResult<number>(state.get(`${address}-decimals`), ERC20_ABI, "decimals"),
      reserve: isCl && reserve === 0n
        ? decodeStagedMulticallResult<bigint>(state.get(`${row.lp}-${address}-balance`), ERC20_ABI, "balanceOf")
        : reserve,
      reference: trackedPrice(input, chain, address),
    }));
    const [leg0, leg1] = [legs[0]!, legs[1]!];
    const feePips = isCl
      ? decodeStagedMulticallResult<number>(state.get(`${row.factory}-fee-${row.poolType}`), FACTORY_ABI, "tickSpacingToFee")
      : null;
    // Sugar loses price and tick together, so both come from the direct read.
    const [sqrtRatio, tick] = isCl && row.sqrtRatio === 0n
      ? decodeStagedMulticallResult<readonly [bigint, number]>(state.get(`${row.lp}-slot0`), CL_POOL_ABI, "slot0") ?? [null, null]
      : [row.sqrtRatio, row.tick];
    const provenTick = isCl && tick != null && Number.isInteger(tick) && Math.abs(tick) <= MAX_ABS_TICK ? tick : null;
    // An unreadable pool is missing evidence, not a proven non-stablecoin or empty pool.
    if (!isErc20Decimals(leg0.decimals) || !isErc20Decimals(leg1.decimals) || leg0.reserve == null || leg1.reserve == null || sqrtRatio == null) {
      unreadable[source]++;
      continue;
    }
    if (isCl && (sqrtRatio === 0n || (leg0.reserve === 0n && leg1.reserve === 0n))) {
      sweep.confirmedInvalidations.push({ source: "aero-slipstream", chain, poolAddress: row.lp, tokenAddresses: [row.token0, row.token1] });
      continue;
    }
    if (isCl && feePips == null) unreadable[source]++;
    const balances = [rawAmountToDecimal(leg0.reserve, leg0.decimals), rawAmountToDecimal(leg1.reserve, leg1.decimals)] as const;
    const spot = isCl
      ? sqrtRatioToSpotPrice(sqrtRatio, leg0.decimals, leg1.decimals)
      : aeroBasicSpotPrice(balances[0], balances[1], row.kind === "stable");
    if (isCl && !(spot != null && Number.isFinite(spot) && spot > 0)) continue;
    // Explicit zero reserves are observations; only the basic ratio needs both sides.
    const price0 = leg0.reference ?? (leg1.reference != null && spot != null ? spot * leg1.reference : null);
    const price1 = leg1.reference ?? (leg0.reference != null && spot != null ? leg0.reference / spot : null);
    if (price0 == null || price1 == null || !Number.isFinite(price0) || !Number.isFinite(price1) || price0 <= 0 || price1 <= 0) continue;
    // Dust below the balance truncation still has a value, so the pool stays observed below the floor.
    const tvlUsd = exactAmountToDecimal(leg0.reserve, leg0.decimals) * price0 + exactAmountToDecimal(leg1.reserve, leg1.decimals) * price1;
    if (!Number.isFinite(tvlUsd) || tvlUsd <= 0) continue;
    const tapeCaller = canonicalEvmAddress(
      decodeStagedMulticallResult<string>(state.get(`${row.lp}-caller`), FACTORY_ABI, "allowedCaller"),
    );
    if (tapeCaller == null) sweep.tapeUnreadable[source]++;
    const volume24hUsd = aeroVolume24hUsd(
      row, provenTick, header.timestamp, tapeCaller, [leg0.decimals, leg1.decimals], [leg0.reference, leg1.reference],
    );
    const feeBps = aeroBaseFeeBps(feePips);
    const token = (address: string, decimals: number, priceUsd: number) => ({
      address,
      // bytes32-symbol tokens fail the string decode; the address stays the label.
      symbol: decodeStagedMulticallResult<string>(state.get(`${address}-symbol`), ERC20_ABI, "symbol")?.trim() || address,
      decimals,
      // A tracked side's USD value is a reference, not an observation of this
      // pool; leave it unset so price evidence comes from the pool.
      priceUsd: isTracked(address) ? undefined : priceUsd,
    });
    sweep.pools.push({
      source,
      chain,
      poolAddress: row.lp,
      ...(isCl ? { factoryAddress: row.factory, ratioObservedAtSec: header.timestamp, tickSpacing: row.poolType } : {}),
      poolType: isCl ? classifyClPoolType("aero-slipstream", feeBps) : `aero-${row.kind}`,
      tokens: [token(leg0.address, leg0.decimals, price0), token(leg1.address, leg1.decimals, price1)],
      price: spot,
      tvlUsd,
      volume24hUsd,
      ...(volume24hUsd != null ? { volumeObservedAtSec: header.timestamp } : {}),
      // Basic fees are set per pool by fee modules; no tier claim is made.
      feeRate: normalizeFeeRateFromBps(feeBps),
      balances: [...balances],
    });
  }
  for (const source of ["aero-slipstream", "aero-basic"] as const) {
    if (unreadable[source] > 0) sweep.failures.push({ reason: `pool-state-unreadable:${unreadable[source]}`, source });
  }
}

/**
 * One Sugar census per run, shared by the Slipstream and basic adapters. Chains
 * are read serially so it never holds more than one RPC connection open. Only a
 * caller's own abort rejects it, and that is not kept for the next caller.
 */
export function createAeroSugarSweep(input: AeroSweepInput): AeroSugarSweep {
  const sweepAll = async (parentSignal?: AbortSignal) => {
    const sweeps: AeroChainSweep[] = [];
    const deadline = Date.now() + AERO_RUN_BUDGET_MS;
    for (const deployment of AERO_DEPLOYMENTS) {
      throwIfAborted(parentSignal);
      const sweep: AeroChainSweep = {
        chain: deployment.chain, stage: "opening-head", pools: [], confirmedInvalidations: [], failures: [], tapeUnreadable: { "aero-slipstream": 0, "aero-basic": 0 },
      };
      sweeps.push(sweep);
      const startedAtMs = Date.now();
      const remainingMs = deadline - startedAtMs;
      if (remainingMs <= 0) {
        sweep.failures.push({ reason: "run-budget-exhausted" });
        continue;
      }
      const budget = AbortSignal.timeout(Math.min(remainingMs, AERO_CHAIN_BUDGET_MS));
      try {
        await sweepAeroChain(input, deployment, parentSignal ? AbortSignal.any([parentSignal, budget]) : budget, sweep);
      } catch (error) {
        if (parentSignal?.aborted) throw error;
        sweep.failures.push({ reason: !budget.aborted ? toErrorMessage(error)
          : remainingMs > AERO_CHAIN_BUDGET_MS ? `chain-budget-exhausted:${sweep.stage}:${Date.now() - startedAtMs}ms` : "run-budget-exhausted" });
      }
    }
    return sweeps;
  };
  let shared: ReturnType<AeroSugarSweep> | undefined;
  return (signal) => shared ??= sweepAll(signal).catch((error) => {
    shared = undefined;
    throw error;
  });
}

async function fetchAeroPools(source: AeroSource, sweep: AeroSugarSweep, signal?: AbortSignal): Promise<DexApiFetchResult> {
  const pools: DexApiPool[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const degradedChains: string[] = [];
  const confirmedInvalidations: DexApiPricingOnlyInvalidation[] = [];
  const sweeps = await sweep(signal);
  for (const { chain, ...result } of sweeps) {
    pools.push(...result.pools.filter((pool) => pool.source === source));
    confirmedInvalidations.push(...result.confirmedInvalidations.filter((invalidation) => invalidation.source === source));
    const failures = result.failures.filter((failure) => failure.source == null || failure.source === source);
    if (failures.length > 0) degradedChains.push(chain);
    errors.push(...failures.map(({ reason }) => `${chain}:${reason}`));
    if (result.tapeUnreadable[source] > 0) warnings.push(`${chain}:pool-tape-unreadable:${result.tapeUnreadable[source]}`);
  }
  for (const message of [...errors, ...warnings]) logWorkerEventArgs("handler", "warn", `[fetch-aero] ${source}`, message);
  if (pools.length > 0) logWorkerEventArgs("handler", "info", `[fetch-aero] ${source} fetched ${pools.length} pools`);
  return makeDexApiFetchResult(pools, {
    ok: pools.length > 0 || degradedChains.length < sweeps.length,
    degraded: errors.length > 0,
    errors,
    warnings,
    ...(degradedChains.length > 0 ? { degradedChains } : {}),
    ...(confirmedInvalidations.length > 0 ? { confirmedPricingOnlyInvalidations: confirmedInvalidations } : {}),
  });
}

export function fetchAeroSlipstreamPools(sweep: AeroSugarSweep, signal?: AbortSignal): Promise<DexApiFetchResult> {
  return fetchAeroPools("aero-slipstream", sweep, signal);
}

export function fetchAeroBasicPools(sweep: AeroSugarSweep, signal?: AbortSignal): Promise<DexApiFetchResult> {
  return fetchAeroPools("aero-basic", sweep, signal);
}
