import { decodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, type ParseAbi } from "viem/utils";
import {
  addressObservation,
  boolObservation,
  customObservation,
  executeEvmObservationPlan,
  pinnedBlockPlan,
  readObservationBlockHeader,
  uint256Observation,
} from "../../lib/reserve-observation/evm-observation-plan";
import { MENTO_FPMM_MAX_FEE_BPS } from "@shared/lib/redemption-backstop-configs/shared";
import type { LiveReserveInput } from "@shared/types/live-reserves";
import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import {
  decodeMentoPoolExchange,
  mentoSpreadToFeeBps,
  MENTO_BIPOOL_MANAGER_ADDRESS,
  MENTO_GET_EXCHANGE_IDS_SELECTOR,
  MENTO_GET_POOL_EXCHANGE_SELECTOR,
  MENTO_POOL_SPREAD_FIXIDITY_SCALE,
  type MentoPoolExchange,
} from "@shared/lib/mento-contracts";
import type { AdapterContext, AdapterResult } from "./types";
import { decodeBytes32ArrayWord, decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchErc20TotalSupply,
  fetchOnchainMulticall3,
  fetchOnchainRateBps,
  fetchOnchainRawCall,
  fetchOnchainUint256,
} from "./helpers";
import { throwIfAborted } from "../../lib/abort";
import type { EvmRpcOptions } from "../../lib/evm-rpc";
import { resolveMentoFxMarketReopen } from "../../lib/stablecoin-publication-coverage";
import { isReviewedMentoFpmmClosure } from "../../lib/redemption-backstop-capacity/mento-phase";
import { getCachedRequest } from "./request";
import { BALANCE_OF_SELECTOR, DECIMALS_SELECTOR, GET_RESERVES_SELECTOR, TOKEN0_SELECTOR, TOKEN1_SELECTOR } from "../../lib/evm-selectors";

// --- Redemption telemetry ---------------------------------------------------
//
// Independent per-coin on-chain reads on Celo (chain id 42220), run after the
// analytics-API reserve composition. Three shapes, matching how each Mento
// family member actually redeems:
//   - broker-pool: coin trades against a stable/USDm counter asset in a Mento
//     V2 Broker/BiPoolManager pool (cUSD/USDm, cEUR/EURm, and the 8 local-FX
//     stables).
//   - liquity-v2-cr: a mento-protocol/bold (Liquity v2 fork) CDP branch
//     (GBPm).
//   - fpmm-pools: one or more Mento V3 FPMM pools with configured token identities.
// Any read failure fails closed: no redemption telemetry is emitted for that
// coin (a degraded warning is added instead) and the reserve composition
// computed upstream is returned unaffected.

type EvmOnchainInput = Extract<LiveReserveInput, { kind: "onchain-evm" }>;

const CELO_CHAIN = "celo";
const CELO_ONCHAIN_INPUT: EvmOnchainInput = { kind: "onchain-evm", chain: CELO_CHAIN, rpcMode: "public-rpc" };
// A Broker route can take eight serial reads inside its eight-second deadline.
const MENTO_REDEMPTION_RPC = { timeoutMs: 750, maxRetries: 0 };
const MENTO_BROKER_PIN_WINDOW_MS = 15_000;

const MENTO_BROKER_POOL_MAX_EXCHANGE_IDS = 64;
const MENTO_BROKER = "0x777a8255ca72412f0d706dc03c9d1987306b4cad";
const BROKER_LIMIT_CONFIG = parseAbiParameters("uint32,uint32,int48,int48,int48,uint8");
const BROKER_LIMIT_STATE = parseAbiParameters("uint32,uint32,int48,int48,int48");
type BrokerLimitConfig = readonly [number, number, number, number, number, number];
type BrokerLimitState = readonly [number, number, number, number, number];

function brokerCall(signature: string, args: readonly unknown[] = []): `0x${string}` {
  return encodeFunctionData({
    abi: parseAbi([signature]) as ParseAbi<readonly string[]>,
    functionName: signature.match(/function (\w+)/)![1],
    args,
  });
}

function brokerLimitHeadroom(
  config: BrokerLimitConfig,
  state: BrokerLimitState,
  now: number,
  direction: 1n | -1n,
  decimals: number,
): bigint | null {
  const flags = config[5];
  if (flags > 7 || ((flags & 2) !== 0 && (flags & 1) === 0)) {
    throw new MentoRedemptionBlockedError("mento broker-pool: invalid trading-limit flags");
  }
  let headroom: bigint | null = null;
  for (const [flag, limit, flow, updated, timestep] of [
    [1, config[2], state[2], state[0], config[0]],
    [2, config[3], state[3], state[1], config[1]],
    [4, config[4], state[4], 0, 0],
  ] as const) {
    if ((flags & flag) === 0) continue;
    if (limit <= 0 || (flag !== 4 && timestep <= 0)) throw new MentoRedemptionBlockedError("mento broker-pool: invalid trading limit");
    const effectiveFlow = flag !== 4 && now > updated + timestep ? 0n : BigInt(flow);
    const remaining = BigInt(limit) - direction * effectiveFlow;
    const arithmeticRemaining = ((1n << 47n) - 1n) - direction * effectiveFlow;
    const flowBounded = remaining < arithmeticRemaining ? remaining : arithmeticRemaining;
    const bounded = flowBounded < (1n << 47n) - 1n ? flowBounded : (1n << 47n) - 1n;
    const raw = (bounded > 0n ? bounded : 0n) * 10n ** BigInt(decimals);
    headroom = headroom == null || raw < headroom ? raw : headroom;
  }
  return headroom;
}

function decodeBrokerLimitConfig(raw: `0x${string}`) {
  if (!/^0x[0-9a-fA-F]{384}$/.test(raw)) throw new Error("malformed Broker limit config");
  return decodeAbiParameters(BROKER_LIMIT_CONFIG, raw);
}

/** Positive evidence against the reviewed route, distinct from an unavailable RPC. */
export class MentoRedemptionBlockedError extends Error {}

function decodeBrokerLimitState(raw: `0x${string}`) {
  if (!/^0x[0-9a-fA-F]{320}$/.test(raw)) throw new Error("malformed Broker limit state");
  return decodeAbiParameters(BROKER_LIMIT_STATE, raw);
}

async function observeBrokerCapacity(
  exchangeId: `0x${string}`,
  pool: MentoPoolExchange,
  self: string,
  output: string,
  options: MentoPoolCallOptions,
): Promise<{ capacityUsd: number; closedReason?: string; settlementDelaySec?: number }> {
  if (BigInt(pool.pricingModule) === 0n || BigInt(pool.config.referenceRateFeedID) === 0n
    || pool.config.referenceRateResetFrequency <= 0n || pool.config.minimumReports <= 0n) {
    throw new MentoRedemptionBlockedError("mento broker-pool: invalid pricing/oracle configuration");
  }
  const read = async (calls: Parameters<typeof fetchOnchainMulticall3>[0]["calls"]) => {
    const rows = await fetchOnchainMulticall3({ ...options, calls });
    // A failed sibling call must not erase a decoded contract or gate veto.
    if (rows?.some((row) => !row.success || row.returnData === "0x")) {
      for (const { label, success, returnData } of rows) {
        if (!success) continue;
        const address = decodeStrictAddressWord(returnData);
        const value = decodeUint256Word(returnData);
        if ((["managerBroker", "inputBroker"].includes(label) && address != null && address !== MENTO_BROKER) ||
            (["provider", "allowed", "inputStable"].includes(label) && decodeStrictBoolWord(returnData) === false) ||
            (["inventory", "oracle", "reserve", "breaker"].includes(label) && value === 0n) ||
            (label === "mode" && value != null && value !== 0n)) {
          throw new MentoRedemptionBlockedError(`mento broker-pool: execution blocked by ${label}`);
        }
      }
    }
    return rows;
  };
  const pointers = await executeEvmObservationPlan({
    adapterKey: "mento broker-pool",
    fields: [
      addressObservation({ label: "managerBroker", contract: MENTO_BIPOOL_MANAGER_ADDRESS, data: brokerCall("function broker() view returns(address)") }),
      // Celo's deployed Broker uses one reserve; exchangeReserve(address) belongs to a newer implementation.
      addressObservation({ label: "reserve", contract: MENTO_BROKER, data: brokerCall("function reserve() view returns(address)") }),
      addressObservation({ label: "oracle", contract: MENTO_BIPOOL_MANAGER_ADDRESS, data: brokerCall("function sortedOracles() view returns(address)") }),
      addressObservation({ label: "breaker", contract: MENTO_BIPOOL_MANAGER_ADDRESS, data: brokerCall("function breakerBox() view returns(address)") }),
      boolObservation({ label: "provider", contract: MENTO_BROKER, data: brokerCall("function isExchangeProvider(address) view returns(bool)", [MENTO_BIPOOL_MANAGER_ADDRESS]) }),
      uint256Observation({ label: "inputDecimals", contract: self, data: DECIMALS_SELECTOR }),
      uint256Observation({ label: "outputDecimals", contract: output, data: DECIMALS_SELECTOR }),
      addressObservation({ label: "inputBroker", contract: self, data: brokerCall("function broker() view returns(address)") }),
    ],
    read,
  });
  const { reserve, oracle, breaker, provider, managerBroker, inputBroker } = pointers.values;
  const inputDecimals = Number(pointers.values.inputDecimals);
  const outputDecimals = Number(pointers.values.outputDecimals);
  if (managerBroker !== MENTO_BROKER || inputBroker !== MENTO_BROKER
    || BigInt(reserve) === 0n || BigInt(oracle) === 0n || BigInt(breaker) === 0n
    || inputDecimals > 36 || outputDecimals > 36) {
    throw new MentoRedemptionBlockedError("mento broker-pool: execution identity mismatch");
  }
  if (!provider) return { capacityUsd: 0, closedReason: "Broker provider, transfer permission or breaker closes execution" };
  const limitId = (token: string) => `0x${(BigInt(exchangeId) ^ BigInt(token)).toString(16).padStart(64, "0")}`;
  const feed = pool.config.referenceRateFeedID;
  const guards = await executeEvmObservationPlan({
    adapterKey: "mento broker-pool",
    fields: [
      uint256Observation({ label: "mode", contract: breaker, data: brokerCall("function getRateFeedTradingMode(address) view returns(uint8)", [feed]) }),
      uint256Observation({ label: "oracleTime", contract: oracle, data: brokerCall("function medianTimestamp(address) view returns(uint256)", [feed]) }),
      uint256Observation({ label: "oracleCount", contract: oracle, data: brokerCall("function numRates(address) view returns(uint256)", [feed]) }),
      customObservation({ label: "expired", contract: oracle, data: brokerCall("function isOldestReportExpired(address) view returns(bool,address)", [feed]),
        decode: (raw) => decodeAbiParameters(parseAbiParameters("bool,address"), raw)[0] }),
      boolObservation({ label: "inputStable", contract: reserve, data: brokerCall("function isStableAsset(address) view returns(bool)", [self]) }),
      boolObservation({ label: "outputStable", contract: reserve, data: brokerCall("function isStableAsset(address) view returns(bool)", [output]) }),
      boolObservation({ label: "outputCollateral", contract: reserve, data: brokerCall("function isCollateralAsset(address) view returns(bool)", [output]) }),
      customObservation({ label: "inputConfig", contract: MENTO_BROKER, data: brokerCall("function tradingLimitsConfig(bytes32) view returns(uint32,uint32,int48,int48,int48,uint8)", [limitId(self)]), decode: decodeBrokerLimitConfig }),
      customObservation({ label: "outputConfig", contract: MENTO_BROKER, data: brokerCall("function tradingLimitsConfig(bytes32) view returns(uint32,uint32,int48,int48,int48,uint8)", [limitId(output)]), decode: decodeBrokerLimitConfig }),
      customObservation({ label: "inputState", contract: MENTO_BROKER, data: brokerCall("function tradingLimitsState(bytes32) view returns(uint32,uint32,int48,int48,int48)", [limitId(self)]), decode: decodeBrokerLimitState }),
      customObservation({ label: "outputState", contract: MENTO_BROKER, data: brokerCall("function tradingLimitsState(bytes32) view returns(uint32,uint32,int48,int48,int48)", [limitId(output)]), decode: decodeBrokerLimitState }),
    ],
    read,
  });
  const g = guards.values;
  if (!g.inputStable || (!g.outputStable && !g.outputCollateral)) throw new MentoRedemptionBlockedError("mento broker-pool: unsupported transfer class");
  if (g.mode !== 0n) return { capacityUsd: 0, closedReason: "Broker provider, transfer permission or breaker closes execution" };
  const permissions = await executeEvmObservationPlan({
    adapterKey: "mento broker-pool",
    fields: [
      boolObservation({ label: "allowed", contract: g.outputStable ? output : reserve,
        data: brokerCall(g.outputStable ? "function isMinter(address) view returns(bool)" : "function isExchangeSpender(address) view returns(bool)", [MENTO_BROKER]) }),
      ...(g.outputCollateral ? [uint256Observation({ label: "inventory", contract: output, data: brokerCall("function balanceOf(address) view returns(uint256)", [reserve]) })] : []),
    ],
    read,
  });
  if (!permissions.values.allowed) {
    return { capacityUsd: 0, closedReason: "Broker provider, transfer permission or breaker closes execution" };
  }
  const referenceRateNotExecutable = g.expired || g.oracleCount < pool.config.minimumReports
    || g.oracleTime > BigInt(options.observedBlock.timestamp)
    || g.oracleTime <= BigInt(options.observedBlock.timestamp) - pool.config.referenceRateResetFrequency;
  // The reviewed FX calendar is the only exception: a scheduled weekend/holiday
  // closure is a delayed route, not zero capacity. Off-calendar stale/expired
  // reference rates remain route impairment.
  const scheduledReopenSec = referenceRateNotExecutable
    ? resolveMentoFxMarketReopen(options.observedBlock.timestamp)
    : null;
  if (referenceRateNotExecutable && scheduledReopenSec == null) {
    return { capacityUsd: 0, closedReason: "Broker reference rate is not executable" };
  }
  let inputBound = brokerLimitHeadroom(g.inputConfig, g.inputState, options.observedBlock.timestamp, 1n, inputDecimals);
  let outputBound = brokerLimitHeadroom(g.outputConfig, g.outputState, options.observedBlock.timestamp, -1n, outputDecimals);
  if (g.outputCollateral) {
    const inventory = permissions.values.inventory;
    if (inventory == null) throw new Error("mento broker-pool: missing spendable output");
    outputBound = outputBound == null || inventory < outputBound ? inventory : outputBound;
  }
  // A virtual bucket is not a spendable cap, especially for mintable USDm.
  if (inputBound == null && outputBound == null) throw new MentoRedemptionBlockedError("mento broker-pool: no finite executable bound");
  if (inputBound === 0n || outputBound === 0n) {
    return { capacityUsd: 0, closedReason: "Broker trading headroom or spendable output is exhausted" };
  }
  if (scheduledReopenSec != null) {
    // The oracle cannot quote a payout while closed, but the counter-asset
    // spendable headroom is live state at the pinned block. Keep that measured
    // bound and defer settlement; without it, fail closed as before.
    if (outputBound == null) {
      return { capacityUsd: 0, closedReason: "Broker reference rate is not executable" };
    }
    return {
      capacityUsd: decimalNumberFromBigInt(outputBound, outputDecimals),
      settlementDelaySec: scheduledReopenSec - options.observedBlock.timestamp,
    };
  }
  const quote = async (method: "getAmountIn" | "getAmountOut", amount: bigint) => {
    const result = await fetchOnchainUint256({
      ...options, contract: MENTO_BROKER,
      data: brokerCall(`function ${method}(address,bytes32,address,address,uint256) view returns(uint256)`,
        [MENTO_BIPOOL_MANAGER_ADDRESS, exchangeId, self, output, amount]),
    });
    if (result == null) throw new Error("mento broker-pool: execution quote unavailable");
    return result;
  };
  if (outputBound != null) {
    const quotedInput = await quote("getAmountIn", outputBound);
    inputBound = inputBound == null || quotedInput < inputBound ? quotedInput : inputBound;
  }
  if (inputBound == null || inputBound <= 0n) throw new MentoRedemptionBlockedError("mento broker-pool: nonpositive bounded quote input");
  const amountOut = await quote("getAmountOut", inputBound);
  if (outputBound != null && amountOut > outputBound) throw new MentoRedemptionBlockedError("mento broker-pool: quote exceeds execution headroom");
  return { capacityUsd: decimalNumberFromBigInt(amountOut, outputDecimals) };
}

// mento-protocol/bold (GBPm) is a Liquity v2 fork sharing the ActivePool debt
// and redemption-rate selectors already verified in liquity-v2-branches.ts.
const LIQUITY_V2_DEBT_SELECTOR = "0x45507998"; // getBoldDebt()
// The Mento fork's TroveManager has no hasBeenShutDown(); it exposes
// shutdownTime() (0 = live, nonzero = branch shut down) - verified on-chain
// against 0xb38aEf2b... on 2026-07-09 (hasBeenShutDown reverts there).
const LIQUITY_V2_SHUTDOWN_SELECTOR = "0x58569081"; // shutdownTime()
const LIQUITY_V2_REDEMPTION_RATE_SELECTOR = "0xc52861f2"; // getRedemptionRateWithDecay()
// CollateralRegistry prices every redemption through this TroveManager call. It
// reverts with FXMarketClosed() outside FX hours (Celo block 85867242, Sunday
// 2026-12-20 12:00 UTC) and returned an open branch at block 86208250.
const LIQUITY_V2_REDEEMABILITY_SELECTOR = "0x4ea15f37"; // getUnbackedPortionPriceAndRedeemability()
const FX_MARKET_CLOSED_SELECTOR = "0xa407143a";
// TroveManager keeps its immutable price feed internal; read from storage slot 2
// on 2026-12-24. The feed names the oracle adapter whose breaker can veto a closure.
const LIQUITY_V2_FX_PRICE_FEEDS: Readonly<Record<string, string>> = {
  "0xb38aef2bf4e34b997330d626ebcd7629de3885c9": "0xbbb144a67f4403112b4c895cc85d5ee4f90013de",
};

// The Mento V3 FPMM pool charges `lpFee + protocolFee`, both stored directly in
// basis points on the pool's own BASIS_POINTS_DENOMINATOR = 10_000 scale and
// applied symmetrically in getAmountOut() for either swap direction. Verified
// against the FPMM implementation behind the JPYm/CHFm proxies on 2026-08-12.
const FPMM_LP_FEE_SELECTOR = "0x704ce43e"; // lpFee()
const FPMM_PROTOCOL_FEE_SELECTOR = "0xb0e21e8a"; // protocolFee()
// OracleAdapter.getFXRateIfValid reverts TradingSuspended() whenever the
// reference rate feed's trading mode is not bidirectional (breaker-restricted).
// Verified on Celo against FPMM 0x0feb... pool quotes on 2026-11-03.
const FPMM_TRADING_SUSPENDED_SELECTOR = "0x4ac30c22";
const FPMM_RESERVES_ABI = [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }] as const;
const FPMM_TRADING_LIMITS_ABI = [
  { type: "int120" }, { type: "int120" }, { type: "uint8" },
  { type: "uint32" }, { type: "uint32" }, { type: "int96" }, { type: "int96" },
] as const;
const FPMM_DIAGNOSTIC_RATE_ABI = parseAbiParameters("uint256,uint256,uint8,bool,bool");

function decodeFpmmReserves(raw: `0x${string}`) {
  if (!/^0x[0-9a-fA-F]{192}$/.test(raw)) throw new Error("malformed reserves");
  return decodeAbiParameters(FPMM_RESERVES_ABI, raw);
}

function decodeFpmmTradingLimits(raw: `0x${string}`) {
  if (!/^0x[0-9a-fA-F]{448}$/.test(raw)) throw new Error("malformed trading limits");
  return decodeAbiParameters(FPMM_TRADING_LIMITS_ABI, raw);
}

function decodeFpmmDiagnosticRate(raw: `0x${string}`) {
  if (!/^0x[0-9a-fA-F]{320}$/.test(raw)) throw new Error("malformed diagnostic rate");
  return decodeAbiParameters(FPMM_DIAGNOSTIC_RATE_ABI, raw);
}

interface MentoPoolCallOptions {
  signal: AbortSignal;
  ctx: AdapterContext | undefined;
  rpcUrl: string | undefined;
  fallbackRpcUrl: string | undefined;
  rpcMode: EvmOnchainInput["rpcMode"];
  chain: string;
  observedBlock: NonNullable<AdapterContext["observedBlock"]>;
  timeoutMs: number;
  maxRetries: number;
  rpcAffinity: NonNullable<EvmRpcOptions["rpcAffinity"]>;
  stateBlockHash: EvmRpcOptions["stateBlockHash"];
}

type MentoParams = LiveReserveAdapterParamsByKey["mento"];
type MentoRedemptionParams = NonNullable<MentoParams["redemption"]>;
type MentoBrokerPoolParams = Extract<MentoRedemptionParams, { kind: "broker-pool" }>;
type MentoLiquityV2CrParams = Extract<MentoRedemptionParams, { kind: "liquity-v2-cr" }>;

function mentoPoolCacheKey(
  params: MentoBrokerPoolParams,
  callOptions: MentoPoolCallOptions,
  resource: string,
): string {
  return [
    "mento-bipool:v2",
    params.rpcUrl ?? "",
    params.fallbackRpcUrl ?? "",
    callOptions.observedBlock.chain,
    callOptions.observedBlock.number,
    callOptions.observedBlock.blockHash,
    resource,
  ].join(":");
}

function loadCachedMentoPoolRead<T>(
  cacheKey: string,
  callOptions: MentoPoolCallOptions,
  load: () => Promise<T>,
  cacheBytes: number,
): Promise<T> {
  return getCachedRequest(cacheKey, async () => ({
    value: await load(),
    cacheBytes: cacheBytes + 128 + 2 * cacheKey.length,
    basis: "declared-estimate",
  }), callOptions.ctx);
}

function loadMentoExchangeIds(
  params: MentoBrokerPoolParams,
  callOptions: MentoPoolCallOptions,
): Promise<`0x${string}`[]> {
  return loadCachedMentoPoolRead(
    mentoPoolCacheKey(params, callOptions, "exchange-ids"),
    callOptions,
    async () => {
      const exchangeIdsRaw = await fetchOnchainRawCall({
        ...callOptions,
        contract: MENTO_BIPOOL_MANAGER_ADDRESS,
        data: MENTO_GET_EXCHANGE_IDS_SELECTOR,
      });
      const exchangeIds = decodeBytes32ArrayWord(exchangeIdsRaw, {
        maxItems: MENTO_BROKER_POOL_MAX_EXCHANGE_IDS,
      });
      if (!exchangeIds || exchangeIds.length === 0) {
        throw new Error("mento broker-pool: could not enumerate BiPoolManager exchange ids");
      }
      return exchangeIds;
    },
    // Bounded 64-ID array: UTF-16 strings, element slots, and array bookkeeping.
    512 + MENTO_BROKER_POOL_MAX_EXCHANGE_IDS * (128 + 2 * 66),
  );
}

function loadMentoPoolExchanges(
  params: MentoBrokerPoolParams,
  exchangeIds: readonly `0x${string}`[],
  callOptions: MentoPoolCallOptions,
): Promise<Array<{ exchangeId: `0x${string}`; pool: MentoPoolExchange }>> {
  return loadCachedMentoPoolRead(
    mentoPoolCacheKey(params, callOptions, "exchanges"),
    callOptions,
    async () => {
      const results = await fetchOnchainMulticall3({
        ...callOptions,
        multicallBatchSize: 16,
        calls: exchangeIds.map((exchangeId) => ({
          label: exchangeId,
          contract: MENTO_BIPOOL_MANAGER_ADDRESS,
          data: `${MENTO_GET_POOL_EXCHANGE_SELECTOR}${exchangeId.slice(2)}`,
          allowFailure: true,
        })),
      });
      if (!results) throw new Error("mento broker-pool: BiPoolManager exchange discovery multicall failed");
      return exchangeIds.flatMap((exchangeId, index) => {
        const result = results[index];
        const pool = result?.label === exchangeId && result.success ? decodePoolExchange(result.returnData) : null;
        return pool ? [{ exchangeId, pool }] : [];
      });
    },
    // Fixed nested ABI record: three addresses, one bytes32 and seven uint256s.
    exchangeIds.length * 2_048,
  );
}

function decodePoolExchange(raw: string | null): MentoPoolExchange | null {
  if (typeof raw !== "string" || !raw.startsWith("0x")) return null;
  try {
    return decodeMentoPoolExchange(raw as `0x${string}`);
  } catch {
    return null;
  }
}

async function fetchMentoBrokerPoolRedemption(
  params: MentoBrokerPoolParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  blockHold: () => void,
): Promise<NonNullable<AdapterResult["metadata"]>> {
  const readPhase = async <T>(phase: string, read: () => Promise<T>): Promise<T> => {
    try {
      const result = await read();
      throwIfAborted(signal);
      return result;
    } catch (error) {
      if (signal.aborted && signal.reason instanceof Error && signal.reason.message === "mento-redemption-timeout") {
        throw new Error(`mento-redemption-timeout during broker-pool ${phase}`);
      }
      throw error;
    }
  };
  const rpcOptions = {
    chain: CELO_CHAIN, signal, ctx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl,
    ...MENTO_REDEMPTION_RPC, rpcAffinity: {},
  };
  const pin = async () => {
    const { observedBlock } = await pinnedBlockPlan({ ...rpcOptions, requireHash: true });
    if (!observedBlock.blockHash) throw new Error("mento broker-pool: missing observation block hash");
    throwIfAborted(signal);
    return observedBlock;
  };
  // UTC-aligned windows keep the census reusable within the slice and end at market phase boundaries.
  const pinKey = ctx?.observedBlock ? null : JSON.stringify(["mento-bipool-pin", params.rpcUrl, params.fallbackRpcUrl,
    Math.floor(Date.now() / MENTO_BROKER_PIN_WINDOW_MS)]);
  const pinRequest = pinKey == null ? pin() : getCachedRequest(pinKey, async () => ({
    value: await pin(), cacheBytes: 512 + 2 * pinKey.length, basis: "declared-estimate",
  }), ctx);
  const observedBlock = await readPhase("block pin", () => pinRequest);
  const callOptions = {
    ...rpcOptions,
    ctx: { ...ctx, observedBlock },
    observedBlock,
    stateBlockHash: observedBlock.blockHash,
    rpcMode: CELO_ONCHAIN_INPUT.rpcMode,
  };

  const exchangeIds = await readPhase("exchange enumeration", () => loadMentoExchangeIds(params, callOptions));
  const poolExchanges = await readPhase("exchange discovery", () => loadMentoPoolExchanges(params, exchangeIds, callOptions));

  let capacityUsd = 0;
  let maxFeeBps: number | null = null;
  let closedReason: string | undefined;
  let settlementDelaySec = 0;
  for (const poolConfig of params.pools) {
    const selfAddress = poolConfig.selfTokenAddress.toLowerCase();
    const counterAddress = poolConfig.counterAsset.address.toLowerCase();
    const match = poolExchanges.find(({ pool }) => {
      const asset0 = pool.asset0.toLowerCase();
      const asset1 = pool.asset1.toLowerCase();
      return (
        (asset0 === selfAddress && asset1 === counterAddress) ||
        (asset0 === counterAddress && asset1 === selfAddress)
      );
    });
    if (!match) {
      const Failure = poolExchanges.length === exchangeIds.length ? MentoRedemptionBlockedError : Error;
      throw new Failure(
        `mento broker-pool: no matching BiPoolManager exchange for ${poolConfig.selfTokenAddress}/${poolConfig.counterAsset.address}`
          + ` (decoded ${poolExchanges.length}/${exchangeIds.length} rows)`,
      );
    }
    if (match.pool.config.spread >= MENTO_POOL_SPREAD_FIXIDITY_SCALE) {
      throw new MentoRedemptionBlockedError("mento broker-pool: invalid spread");
    }
    const observation = await readPhase(`capacity observation for ${match.exchangeId}`, () =>
      observeBrokerCapacity(match.exchangeId, match.pool, selfAddress, counterAddress, callOptions));
    if (observation.capacityUsd === 0) blockHold();
    capacityUsd += observation.capacityUsd;
    closedReason ??= observation.closedReason;
    settlementDelaySec = Math.max(settlementDelaySec, observation.settlementDelaySec ?? 0);
    const feeBps = mentoSpreadToFeeBps(match.pool.config.spread);
    maxFeeBps = maxFeeBps == null ? feeBps : Math.max(maxFeeBps, feeBps);
  }

  if (!Number.isFinite(capacityUsd) || capacityUsd < 0) {
    throw new MentoRedemptionBlockedError("mento broker-pool: invalid counter-asset capacity");
  }

  const closing = await readPhase("canonical block check", () => readObservationBlockHeader(rpcOptions, observedBlock.number));
  if (closing == null) throw new Error("mento broker-pool: closing block header unavailable");
  if (closing.hash !== observedBlock.blockHash) {
    const cache = ctx?.requestCache;
    if (pinKey != null && cache?.get(pinKey) === pinRequest) cache.delete(pinKey);
    cache?.delete(mentoPoolCacheKey(params, callOptions, "exchange-ids"));
    cache?.delete(mentoPoolCacheKey(params, callOptions, "exchanges"));
    throw new Error("mento broker-pool: observation block hash changed");
  }

  return buildRedemptionSnapshotMetadata({
    capacityUsd,
    capacityKind: "live-direct-bounded",
    freshnessKind: "same-run-onchain",
    blockNumber: observedBlock.number,
    sourceTimestamp: observedBlock.timestamp,
    routeStatus: closedReason ? "degraded" : "open",
    ...(closedReason ? { routeStatusReason: closedReason } : {}),
    routeStatusSource: "onchain",
    routeObserved: true,
    holderEligibility: "any-holder",
    settlementDelaySec,
    feeBps: maxFeeBps,
    ...(params.sourceUrls ? { sourceUrls: params.sourceUrls } : {}),
  });
}

/** Reads the redemption gate: how long until it opens, or a measured closure. */
async function readLiquityV2RedemptionGate(
  stablecoinId: string,
  troveManager: string,
  at: number,
  read: (calls: Parameters<typeof fetchOnchainMulticall3>[0]["calls"]) => ReturnType<typeof fetchOnchainMulticall3>,
): Promise<{ redeemable: boolean; settlementDelaySec: number; closedReason?: string }> {
  const gate = (await read([{ label: "redeemability", contract: troveManager, data: LIQUITY_V2_REDEEMABILITY_SELECTOR }]))?.[0];
  if (gate?.success && /^0x[0-9a-fA-F]{192}$/.test(gate.returnData)) {
    const [, , redeemable] = decodeAbiParameters(parseAbiParameters("uint256,uint256,bool"), gate.returnData as `0x${string}`);
    return { redeemable, settlementDelaySec: 0 };
  }
  if (gate?.success !== false || gate.returnData.toLowerCase() !== FX_MARKET_CLOSED_SELECTOR) {
    throw new Error("mento liquity-v2-cr: could not read redemption gate");
  }
  const reopenSec = isReviewedMentoFpmmClosure(stablecoinId, at) ? resolveMentoFxMarketReopen(at) : null;
  const priceFeed = LIQUITY_V2_FX_PRICE_FEEDS[troveManager.toLowerCase()];
  if (reopenSec == null || priceFeed == null) throw new MentoFxMarketClosedError("liquity-v2-cr");
  const { values: { oracle, feed } } = await executeEvmObservationPlan({
    adapterKey: "mento liquity-v2-cr closure",
    fields: [
      addressObservation({ label: "oracle", contract: priceFeed, data: brokerCall("function oracleAdapter() view returns(address)") }),
      addressObservation({ label: "feed", contract: priceFeed, data: brokerCall("function rateFeedID() view returns(address)") }),
    ],
    read,
  });
  const { values: { rate: [, , tradingMode] } } = await executeEvmObservationPlan({
    adapterKey: "mento liquity-v2-cr closure",
    fields: [customObservation({
      label: "rate", contract: oracle, data: brokerCall("function getRate(address)", [feed]), decode: decodeFpmmDiagnosticRate,
    })],
    read,
  });
  return tradingMode === 0
    ? { redeemable: true, settlementDelaySec: reopenSec - at }
    : { redeemable: false, settlementDelaySec: 0, closedReason: "The rate-feed breaker has suspended trading" };
}

async function fetchMentoLiquityV2CrRedemption(
  stablecoinId: string,
  params: MentoLiquityV2CrParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  blockHold: () => void,
): Promise<NonNullable<AdapterResult["metadata"]>> {
  const pinOptions = {
    chain: CELO_CHAIN, signal, ctx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl,
    ...MENTO_REDEMPTION_RPC, rpcAffinity: {},
  };
  const plan = await pinnedBlockPlan({ ...pinOptions, requireHash: true });
  const callOptions = { ...pinOptions, ctx: plan.ctx, rpcMode: CELO_ONCHAIN_INPUT.rpcMode, stateBlockHash: plan.observedBlock.blockHash };

  const [debtRaw, shutDownRaw, feeBps, totalSupplyRaw] = await Promise.all([
    fetchOnchainUint256({ ...callOptions, contract: params.activePoolAddress, data: LIQUITY_V2_DEBT_SELECTOR }),
    fetchOnchainRawCall({ ...callOptions, contract: params.troveManagerAddress, data: LIQUITY_V2_SHUTDOWN_SELECTOR }),
    fetchOnchainRateBps(
      CELO_ONCHAIN_INPUT,
      { contract: params.collateralRegistryAddress, selector: LIQUITY_V2_REDEMPTION_RATE_SELECTOR, decimals: 18 },
      signal,
      plan.ctx,
      params.rpcUrl,
      params.fallbackRpcUrl,
      callOptions,
    ),
    fetchErc20TotalSupply(CELO_ONCHAIN_INPUT, params.tokenAddress, signal, plan.ctx, params.rpcUrl, params.fallbackRpcUrl, callOptions),
  ]);

  const shutdownTime = decodeUint256Word(shutDownRaw);
  if (debtRaw === 0n) blockHold();
  if (debtRaw == null || totalSupplyRaw == null || totalSupplyRaw <= 0n || shutdownTime == null) {
    if (debtRaw === 0n || totalSupplyRaw === 0n || (shutdownTime != null && shutdownTime > 0n)) {
      throw new MentoRedemptionBlockedError("mento liquity-v2-cr: closed or empty branch");
    }
    if (shutdownTime == null) throw new Error("mento liquity-v2-cr: could not read shutdown guard");
    throw new Error("mento liquity-v2-cr: could not read ActivePool debt or token total supply");
  }

  // A shut-down branch is a measured zero whatever the FX market does.
  const { redeemable, settlementDelaySec, closedReason } = shutdownTime > 0n
    ? { redeemable: false, settlementDelaySec: 0, closedReason: undefined }
    : await readLiquityV2RedemptionGate(stablecoinId, params.troveManagerAddress, plan.observedBlock.timestamp,
      (calls) => fetchOnchainMulticall3({ ...callOptions, calls }));
  const capacityRatioOfSupply = !redeemable ? 0 : Math.min(
    1,
    decimalNumberFromBigInt(debtRaw, 18) / decimalNumberFromBigInt(totalSupplyRaw, 18),
  );

  return buildRedemptionSnapshotMetadata({
    capacityRatioOfSupply,
    capacityKind: settlementDelaySec > 0 ? "documented-bound" : "live-direct-bounded",
    freshnessKind: "same-run-onchain",
    blockNumber: plan.observedBlock.number,
    sourceTimestamp: plan.observedBlock.timestamp,
    routeStatus: redeemable ? "open" : "degraded",
    ...(closedReason ? { routeStatusReason: closedReason } : {}),
    routeStatusSource: "onchain",
    routeObserved: true,
    holderEligibility: "any-holder",
    settlementDelaySec,
    feeBps,
    ...(params.sourceUrls ? { sourceUrls: params.sourceUrls } : {}),
  });
}


// Pool token identities and native units are checked live against config.
// Conservatively keep the full inventory unrated if a trading limit binds;
// we do not infer executable capacity from an oracle quote alone.
/** The oracle's named `FXMarketClosed()` rejection: routine weekend/holiday closure. */
export class MentoFxMarketClosedError extends Error {
  constructor(route: "fpmm-pools" | "liquity-v2-cr" = "fpmm-pools") {
    super(`mento ${route}: fx-market-closed`);
  }
}

async function fetchMentoFpmmPoolsRedemption(
  stablecoinId: string,
  params: Extract<MentoRedemptionParams, { kind: "fpmm-pools" }>,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  blockHold: () => void,
): Promise<NonNullable<AdapterResult["metadata"]>> {
  const self = params.selfTokenAddress.toLowerCase();
  if (new Set(params.pools.map((pool) => pool.poolAddress.toLowerCase())).size !== params.pools.length) {
    throw new MentoRedemptionBlockedError("mento fpmm-pools: duplicate pool");
  }
  const rpcOptions = { chain: CELO_CHAIN, signal, ctx, ...MENTO_REDEMPTION_RPC, rpcAffinity: {} };
  const plan = await pinnedBlockPlan({ ...rpcOptions, requireHash: true });
  const callOptions = { ...rpcOptions, ctx: plan.ctx, stateBlockHash: plan.observedBlock.blockHash };
  const word = (address: string) => address.toLowerCase().slice(2).padStart(64, "0");
  const quoteData = (amount: bigint) => `0xf140a35a${amount.toString(16).padStart(64, "0")}${word(self)}`;
  let maxFeeBps = 0;
  let settlementDelaySec = 0;
  let suspendedPools = 0;
  const poolCapacities: Array<{ poolAddress: string; capacityUsd: number; feeBps: number }> = [];
  // Sequential pools share one pinned block and the adapter's connection budget.
  for (const pool of params.pools) {
    let scheduledReopenSec: number | null = null;
    let tradingSuspended = false;
    const output = pool.counterAsset.address.toLowerCase();
    const outputDecimals = pool.counterAsset.decimals;
    const usdRate = pool.counterAsset.usdRate;
    if (output === self) throw new MentoRedemptionBlockedError("mento fpmm-pools: token identity mismatch");
    const read = (calls: Parameters<typeof fetchOnchainMulticall3>[0]["calls"]) =>
      fetchOnchainMulticall3({ ...callOptions, calls });
    const observation = await executeEvmObservationPlan({
      adapterKey: "mento fpmm-pools",
      fields: [
        addressObservation({ label: "token0", contract: pool.poolAddress, data: TOKEN0_SELECTOR }),
        addressObservation({ label: "token1", contract: pool.poolAddress, data: TOKEN1_SELECTOR }),
        customObservation({ label: "reserves", contract: pool.poolAddress, data: GET_RESERVES_SELECTOR, decode: decodeFpmmReserves }),
        uint256Observation({ label: "balance", contract: output, data: `${BALANCE_OF_SELECTOR}${word(pool.poolAddress)}` }),
        uint256Observation({ label: "inputBalance", contract: self, data: `${BALANCE_OF_SELECTOR}${word(pool.poolAddress)}` }),
        uint256Observation({ label: "decimals", contract: output, data: DECIMALS_SELECTOR }),
        uint256Observation({ label: "inputDecimals", contract: self, data: DECIMALS_SELECTOR }),
        uint256Observation({ label: "lp", contract: pool.poolAddress, data: FPMM_LP_FEE_SELECTOR }),
        uint256Observation({ label: "protocol", contract: pool.poolAddress, data: FPMM_PROTOCOL_FEE_SELECTOR }),
        customObservation({ label: "inputLimits", contract: pool.poolAddress, data: `0x6391f7db${word(self)}`, decode: decodeFpmmTradingLimits }),
        customObservation({ label: "outputLimits", contract: pool.poolAddress, data: `0x6391f7db${word(output)}`, decode: decodeFpmmTradingLimits }),
        uint256Observation({ label: "unitQuote", contract: pool.poolAddress, data: quoteData(10n ** BigInt(params.selfDecimals + 6)), optional: true }),
        ...(usdRate ? [
          addressObservation({ label: "usdOracle", contract: pool.poolAddress, data: brokerCall("function oracleAdapter() view returns(address)") }),
          customObservation({
            label: "usdRate", contract: usdRate.oracleAddress, data: brokerCall("function getRate(address)", [usdRate.feedAddress.toLowerCase()]),
            decode: decodeFpmmDiagnosticRate,
          }),
        ] : []),
      ],
      read: async (calls) => {
        const rows = await read(calls);
        // getAmountOut's oracle check rejects routine weekend/holiday closure.
        // For an enrolled FX pool on the reviewed calendar that is a delayed
        // route, not a zero; outside it, preserve the named market-closed rejection.
        const quoteFailure = rows?.find((row) => row.label === "unitQuote" && !row.success);
        if (quoteFailure?.returnData.toLowerCase() === FX_MARKET_CLOSED_SELECTOR) {
          const at = plan.observedBlock.timestamp;
          scheduledReopenSec = isReviewedMentoFpmmClosure(stablecoinId, at) ? resolveMentoFxMarketReopen(at) : null;
          if (scheduledReopenSec == null) throw new MentoFxMarketClosedError();
        }
        if (quoteFailure?.returnData.toLowerCase() === FPMM_TRADING_SUSPENDED_SELECTOR) {
          tradingSuspended = true;
          blockHold();
        }
        if (rows?.some((row) => row.label !== "unitQuote" && (!row.success || row.returnData === "0x"))) {
          for (const { label, success, returnData } of rows) {
            if (!success) continue;
            const address = decodeStrictAddressWord(returnData);
            if (tradingSuspended || (["token0", "token1"].includes(label) && address && address !== self && address !== output) ||
                (["balance", "inputBalance", "unitQuote"].includes(label) && decodeUint256Word(returnData) === 0n)) {
              throw new MentoRedemptionBlockedError("mento fpmm-pools: suspended, empty or mismatched pool");
            }
          }
        }
        return rows;
      },
    });
    const { token0, token1, reserves, balance, inputBalance, decimals, inputDecimals, unitQuote, lp, protocol } = observation.values;
    if (!((token0 === self && token1 === output) || (token0 === output && token1 === self))
      || decimals !== BigInt(outputDecimals) || inputDecimals !== BigInt(params.selfDecimals)) {
      throw new MentoRedemptionBlockedError("mento fpmm-pools: token identity mismatch");
    }
    const reserve = reserves[token0 === output ? 0 : 1];
    const inputReserve = reserves[token0 === self ? 0 : 1];
    // swap rejects either empty reserve, including its zero-output input side.
    if (inputReserve <= 0n) throw new MentoRedemptionBlockedError("mento fpmm-pools: empty input reserve");
    if (balance !== reserve || inputBalance !== inputReserve) {
      throw new MentoRedemptionBlockedError("mento fpmm-pools: unsynchronized balances and reserves");
    }
    const inventoryBound = reserve > 0n ? reserve - 1n : 0n;
    if (inventoryBound === 0n) blockHold();
    const fee = lp + protocol;
    if (fee > BigInt(MENTO_FPMM_MAX_FEE_BPS)) throw new MentoRedemptionBlockedError("mento fpmm-pools: invalid quote or fee");
    if (tradingSuspended) {
      // The pool's own oracle adapter refused the quote because the reference
      // rate feed's trading mode is breaker-restricted. A readable pause is an
      // observed adverse zero for this pool, not a failed telemetry read; the
      // identity and reserve/balance checks above still bind the pool, and any
      // remaining configured pools stay measurable.
      suspendedPools += 1;
      continue;
    }
    let amountIn: bigint;
    let amountOut: bigint;
    if (unitQuote == null) {
      if (scheduledReopenSec == null) {
        if (inventoryBound === 0n) throw new MentoRedemptionBlockedError("mento fpmm-pools: empty inventory");
        throw new Error("mento fpmm-pools: bounded quote failed");
      }
      const { values: { oracle, feed, inverted } } = await executeEvmObservationPlan({
        adapterKey: "mento fpmm-pools closure",
        fields: [
          addressObservation({ label: "oracle", contract: pool.poolAddress, data: brokerCall("function oracleAdapter() view returns(address)") }),
          addressObservation({ label: "feed", contract: pool.poolAddress, data: brokerCall("function referenceRateFeedID() view returns(address)") }),
          boolObservation({ label: "inverted", contract: pool.poolAddress, data: brokerCall("function invertRateFeed() view returns(bool)") }),
        ],
        read,
      });
      // The diagnostic rate can be dated during the closure. It only sizes
      // the inventory check, while the independent breaker can still veto it.
      const { values: { rate } } = await executeEvmObservationPlan({
        adapterKey: "mento fpmm-pools closure",
        fields: [customObservation({
          label: "rate", contract: oracle, data: brokerCall("function getRate(address)", [feed]),
          decode: decodeFpmmDiagnosticRate,
        })],
        read,
      });
      const [numerator, denominator, tradingMode, , fxMarketOpen] = rate;
      if (tradingMode !== 0) {
        blockHold();
        suspendedPools += 1;
        continue;
      }
      if (fxMarketOpen || numerator <= 0n || denominator <= 0n) throw new MentoFxMarketClosedError();
      const [outputRate, inputRate] = (self === token0) !== inverted
        ? [numerator, denominator] : [denominator, numerator];
      const dividend = inventoryBound * inputRate * 10n ** inputDecimals * 10_000n;
      const divisor = outputRate * 10n ** decimals * (10_000n - fee);
      amountIn = (dividend + divisor - 1n) / divisor;
      amountOut = inventoryBound;
      settlementDelaySec = Math.max(settlementDelaySec, scheduledReopenSec - plan.observedBlock.timestamp);
    } else {
      if (unitQuote <= 0n) throw new MentoRedemptionBlockedError("mento fpmm-pools: invalid quote or fee");
      // Empty verified output inventory is measured zero, not a failed quote.
      // A positive inventory still requires a positive probe input and readable
      // executable quote; rounding the input to zero is not an observation.
      amountIn = (inventoryBound * 10n ** BigInt(params.selfDecimals + 6)) / unitQuote;
      if (inventoryBound > 0n && amountIn <= 0n) throw new Error("mento fpmm-pools: bounded quote failed");
      const quotedOutput = inventoryBound === 0n ? 0n : await fetchOnchainUint256({
        ...callOptions, contract: pool.poolAddress, data: quoteData(amountIn),
      });
      if (quotedOutput == null) throw new Error("mento fpmm-pools: bounded quote failed");
      if (quotedOutput < 0n || quotedOutput > inventoryBound) {
        throw new MentoRedemptionBlockedError("mento fpmm-pools: bounded quote failed");
      }
      amountOut = quotedOutput;
    }
    for (const [label, amount, decimals] of [
      ["inputLimits", amountIn, params.selfDecimals],
      ["outputLimits", amountOut, outputDecimals],
    ] as const) {
      const limits = observation.values[label];
      if (limits[2] !== decimals) throw new MentoRedemptionBlockedError("mento fpmm-pools: trading-limit decimals mismatch");
      const scaled = (amount * 10n ** 15n + 10n ** BigInt(decimals) - 1n) / 10n ** BigInt(decimals);
      for (const index of [0, 1] as const) {
        const limit = limits[index];
        const flow = limits[index + 5] as bigint;
        // Ignore potential resets and fee deductions: both only add headroom.
        if (limit < 0n || (limit > 0n && scaled > limit - (flow < 0n ? -flow : flow))) {
          throw new MentoRedemptionBlockedError("mento fpmm-pools: inventory exceeds conservative trading-limit headroom");
        }
      }
    }
    if (amountOut === 0n) blockHold();
    let outputUsd = 1;
    if (usdRate) {
      const { usdOracle, usdRate: rate } = observation.values;
      if (usdOracle !== usdRate.oracleAddress.toLowerCase() || !rate || rate[2] !== 0 || rate[0] <= 0n || rate[1] <= 0n) {
        throw new MentoRedemptionBlockedError("mento fpmm-pools: output USD rate unavailable");
      }
      outputUsd = Number(rate[0]) / Number(rate[1]);
    }
    poolCapacities.push({
      poolAddress: pool.poolAddress,
      capacityUsd: decimalNumberFromBigInt(amountOut, outputDecimals) * outputUsd,
      feeBps: Number(fee),
    });
    maxFeeBps = Math.max(maxFeeBps, Number(fee));
  }
  const capacityUsd = poolCapacities.reduce((sum, pool) => sum + pool.capacityUsd, 0);
  // A suspended pool keeps its output identity at zero weight.
  const basketWeights = capacityUsd > 0 && params.pools.every((pool) => pool.counterAsset.assetId)
    ? params.pools.map((pool) => ({
        assetId: pool.counterAsset.assetId!,
        weight: (poolCapacities.find(({ poolAddress }) => poolAddress === pool.poolAddress)?.capacityUsd ?? 0) / capacityUsd,
      }))
    : undefined;
  const allPoolsSuspended = suspendedPools > 0 && suspendedPools === params.pools.length;
  return buildRedemptionSnapshotMetadata({
    capacityUsd: allPoolsSuspended ? 0 : capacityUsd,
    capacityKind: settlementDelaySec > 0 ? "documented-bound" : "live-direct-bounded",
    freshnessKind: "same-run-onchain",
    blockNumber: plan.observedBlock.number, sourceTimestamp: plan.observedBlock.timestamp,
    routeStatus: allPoolsSuspended ? "paused" : "open", routeStatusSource: "onchain",
    ...(suspendedPools > 0
      ? {
          routeStatusReason: `TradingSuspended: ${suspendedPools} of ${params.pools.length} configured FPMM pool(s) are breaker-restricted; capacity covers open pools only`,
        }
      : {}),
    holderEligibility: "any-holder",
    routeObserved: true,
    settlementDelaySec, feeBps: maxFeeBps,
    ...(basketWeights ? { basketWeights, poolCapacities } : {}),
    ...(params.sourceUrls ? { sourceUrls: params.sourceUrls } : {}),
  });
}

export async function fetchMentoRedemptionMetadata(
  stablecoinId: string,
  redemption: MentoRedemptionParams,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<NonNullable<AdapterResult["metadata"]>> {
  // One observed closure must survive a later pool or closing-header outage.
  let blocked = false;
  const blockHold = () => { blocked = true; };
  try {
    switch (redemption.kind) {
      case "broker-pool":
        return await fetchMentoBrokerPoolRedemption(redemption, signal, ctx, blockHold);
      case "liquity-v2-cr":
        return await fetchMentoLiquityV2CrRedemption(stablecoinId, redemption, signal, ctx, blockHold);
      case "fpmm-pools":
        return await fetchMentoFpmmPoolsRedemption(stablecoinId, redemption, signal, ctx, blockHold);
    }
  } catch (error) {
    if (blocked && error instanceof Error) throw new MentoRedemptionBlockedError(error.message, { cause: error });
    throw error;
  }
}
