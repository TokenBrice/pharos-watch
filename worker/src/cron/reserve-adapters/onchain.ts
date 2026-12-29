import { ReserveAdapterError } from "./errors";
import { decodeUint256Word, decodeNonZeroAddressWord } from "../../lib/evm-abi-codec";
import { z } from "zod";
import { createAdapterJsonRequestExecutor } from "./request";
import { decodeFunctionResult, encodeFunctionData, parseAbi, toFunctionSelector } from "viem/utils";
import { DECIMALS_SELECTOR, encodeBalanceOfCallData, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import {
  fetchEtherscanUint256AtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmUint256AtBlock,
  fetchEvmCallHexAtBlock,
  fetchEtherscanProxyHex,
  fetchEvmRpcBatchDetailed,
  isSplittableLogRangeError,
  usableCcipRpcEndpoints,
  toBlockTag,
  type EvmRpcOptions,
  type EvmMulticall3Result,
} from "../../lib/evm-rpc";
import { tronBase58ToHex } from "../../lib/tron-address";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { LiveReserveInput } from "@shared/types/live-reserves";
import type { AdapterContext } from "./types";
import { runAdapterIo } from "../../lib/reserve-observation/concurrency";
import {
  executeEvmObservationPlan,
  type AnyEvmObservationField,
  type EvmObservationSnapshot,
} from "../../lib/reserve-observation/evm-observation-plan";
import { fetchJsonPostWithRetry } from "./request";

type EvmInput = Extract<LiveReserveInput, { kind: "onchain-evm" }>;
type EvmCallInput = Pick<EvmInput, "chain"> & { rpcMode?: EvmInput["rpcMode"] };
type EvmBlockNumberOrTag = number | "latest";

type OnchainRpcOptions = Pick<EvmRpcOptions, "timeoutMs" | "maxRetries" | "rpcAffinity" | "stateBlockHash">;

interface EvmCallOptions extends OnchainRpcOptions {
  contract: string;
  data: string;
  signal: AbortSignal;
  ctx?: AdapterContext;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  rpcMode?: EvmInput["rpcMode"];
  chain?: string;
  blockNumberOrTag?: EvmBlockNumberOrTag;
}

interface BoundOnchainCallOptions {
  signal: AbortSignal;
  ctx?: AdapterContext;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  timeoutMs?: number;
  blockNumberOrTag?: EvmBlockNumberOrTag;
}

export type OnchainUint256Caller = (contract: string, data: string) => Promise<bigint | null>;
export type OnchainRawCaller = (contract: string, data: string) => Promise<string | null>;

export interface OnchainCallers {
  uint256: OnchainUint256Caller;
  raw: OnchainRawCaller;
}

export interface OnchainRateProbe {
  contract: string;
  selector: string;
  decimals?: number;
}

export interface OnchainMulticall3Call {
  label: string;
  contract: string;
  data: string;
  allowFailure?: boolean;
}

interface EvmMulticall3Options extends OnchainRpcOptions {
  calls: readonly OnchainMulticall3Call[];
  signal: AbortSignal;
  ctx?: AdapterContext;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  chain?: string;
  multicallBatchSize?: number;
  blockNumberOrTag?: EvmBlockNumberOrTag;
}

function resolveOnchainBlock(options: {
  chain?: string;
  ctx?: AdapterContext;
  blockNumberOrTag?: EvmBlockNumberOrTag;
}): EvmBlockNumberOrTag {
  const observedBlock = options.ctx?.observedBlock;
  if (observedBlock && observedBlock.chain !== options.chain) {
    throw new ReserveAdapterError("corroboration-mismatch", `Pinned block chain ${observedBlock.chain} does not match ${options.chain}`);
  }
  return options.blockNumberOrTag ?? observedBlock?.number ?? "latest";
}

async function runWithRpcFallback<T>(
  options: EvmCallOptions,
  opLabel: string,
  runRpc: (extraRpcUrls: string[]) => Promise<T | null>,
  runEtherscan: () => Promise<T | null>,
): Promise<T | null> {
  return runAdapterIo(options.ctx, `${opLabel}:${options.chain ?? "unknown"}:${options.contract}`, async () => {
    const extraRpcUrls = [options.rpcUrl, options.fallbackRpcUrl].filter(
      (url): url is string => typeof url === "string" && url.length > 0,
    );

    const rpcValue = await runRpc(extraRpcUrls);
    if (rpcValue != null) {
      return rpcValue;
    }

    if (options.rpcMode === "etherscan-proxy" && options.stateBlockHash == null) {
      if (options.chain !== "ethereum") return null;
      return runEtherscan();
    }

    return null;
  });
}

export function bindAdapterCalls(
  input: EvmCallInput,
  { rpcUrl, fallbackRpcUrl }: Pick<BoundOnchainCallOptions, "rpcUrl" | "fallbackRpcUrl">,
  signal: AbortSignal,
  ctx?: AdapterContext,
  timeoutMs?: number,
): OnchainCallers {
  return makeOnchainCallers(input, { signal, ctx, rpcUrl, fallbackRpcUrl, timeoutMs });
}

export function makeOnchainCallers(input: EvmCallInput, options: BoundOnchainCallOptions): OnchainCallers {
  const callBase = {
    signal: options.signal,
    ctx: options.ctx,
    rpcUrl: options.rpcUrl,
    fallbackRpcUrl: options.fallbackRpcUrl,
    rpcMode: input.rpcMode,
    chain: input.chain,
    timeoutMs: options.timeoutMs,
    blockNumberOrTag: options.blockNumberOrTag,
  };

  return {
    uint256: (contract: string, data: string) =>
      fetchOnchainUint256({
        ...callBase,
        contract,
        data,
      }),
    raw: (contract: string, data: string) =>
      fetchOnchainRawCall({
        ...callBase,
        contract,
        data,
      }),
  };
}

export async function fetchOnchainUint256(options: EvmCallOptions): Promise<bigint | null> {
  const blockNumberOrTag = resolveOnchainBlock(options);
  return runWithRpcFallback<bigint>(
    options,
    "evm-uint256",
    (extraRpcUrls) =>
      fetchEvmUint256AtBlock(options.chain, options.contract, options.data, blockNumberOrTag, {
        extraRpcUrls,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 10_000,
        maxRetries: options.maxRetries,
        rpcAffinity: options.rpcAffinity,
        stateBlockHash: options.stateBlockHash,
        chainRpcs: options.ctx?.chainRpcs,
      }),
    () =>
      fetchEtherscanUint256AtBlock(1, options.contract, options.data, blockNumberOrTag, {
        apiKey: options.ctx?.etherscanApiKey,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 10_000,
      }),
  );
}

export async function fetchOnchainMulticall3(options: EvmMulticall3Options): Promise<EvmMulticall3Result[] | null> {
  return runAdapterIo(options.ctx, `evm-multicall3:${options.chain ?? "unknown"}:${options.calls.length}`, async () => {
    const extraRpcUrls = [options.rpcUrl, options.fallbackRpcUrl].filter(
      (url): url is string => typeof url === "string" && url.length > 0,
    );

    return fetchEvmMulticall3Aggregate3AtBlock(
      options.chain,
      options.calls.map((call) => ({
        label: call.label,
        target: call.contract,
        callData: call.data,
        allowFailure: call.allowFailure,
      })),
      resolveOnchainBlock(options),
      {
        extraRpcUrls,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 10_000,
        chainRpcs: options.ctx?.chainRpcs,
        multicallBatchSize: options.multicallBatchSize,
        maxRetries: options.maxRetries,
        rpcAffinity: options.rpcAffinity,
        stateBlockHash: options.stateBlockHash,
      },
    );
  });
}

export function executeMulticallObservationPlan<
  const Fields extends readonly AnyEvmObservationField[],
>(options: {
  adapterKey: string;
  fields: Fields;
  chain: string;
  signal: AbortSignal;
  ctx?: AdapterContext;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  timeoutMs?: number;
  onFailure?: (label: string) => never;
  onDecodeError?: (error: unknown, label: string) => never;
  multicallErrorMessage?: string;
  read?: (calls: readonly OnchainMulticall3Call[]) => Promise<EvmMulticall3Result[] | null>;
}): Promise<EvmObservationSnapshot<Fields>> {
  const {
    adapterKey,
    fields,
    onFailure,
    onDecodeError,
    multicallErrorMessage,
    read,
    ...multicallOptions
  } = options;
  return executeEvmObservationPlan({
    adapterKey,
    fields,
    ...(onFailure ? { onFailure } : {}),
    ...(onDecodeError ? { onDecodeError } : {}),
    read: async (calls) => {
      const results = await (read ? read(calls) : fetchOnchainMulticall3({ ...multicallOptions, calls }));
      if (!results && multicallErrorMessage) throw new ReserveAdapterError("network", multicallErrorMessage);
      return results;
    },
  });
}

export interface OnchainLogEntry {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
}

export interface OnchainLogsResult {
  logs: readonly OnchainLogEntry[];
  /** False means the requested range was not fully scanned; callers must fail closed. */
  complete: boolean;
  calls: number;
  failureReason?: string;
}

export interface OnchainLogsOptions {
  chain: string;
  contract: string;
  /** Positional topic filter; `null` matches any topic at that position. */
  topics: readonly (string | null)[];
  fromBlock: number;
  toBlock: number;
  signal: AbortSignal;
  ctx?: AdapterContext;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  timeoutMs?: number;
  /** Provider calls the bounded range split may spend before failing closed. */
  maxCalls?: number;
  /** A split stops at this range size instead of recursing further. */
  minRangeBlocks?: number;
}

const DEFAULT_ONCHAIN_LOG_SCAN_MAX_CALLS = 4;
const DEFAULT_ONCHAIN_LOG_MIN_RANGE_BLOCKS = 1_000;
const ADDRESS_HEX_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const TOPIC_HEX_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const DATA_HEX_PATTERN = /^0x[0-9a-fA-F]*$/;
const QUANTITY_HEX_PATTERN = /^0x[0-9a-fA-F]+$/;
/**
 * Strict log decoder. Every entry must carry the address, topics, data, and
 * block number the range filter requested; a removed or malformed entry makes
 * the whole scan incomplete so the caller never treats a partial set as whole.
 */
function parseOnchainLogEntry(
  value: unknown,
  expected: { contract: string; topic0: string | null },
): OnchainLogEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.address !== "string" || !ADDRESS_HEX_PATTERN.test(entry.address)) return null;
  if (entry.address.toLowerCase() !== expected.contract.toLowerCase()) return null;
  if (!Array.isArray(entry.topics) || entry.topics.length === 0) return null;
  if (entry.topics.some((topic) => typeof topic !== "string" || !TOPIC_HEX_PATTERN.test(topic))) return null;
  const topics = entry.topics as string[];
  if (expected.topic0 != null && topics[0]?.toLowerCase() !== expected.topic0.toLowerCase()) return null;
  if (entry.removed === true) return null;
  if (typeof entry.data !== "string" || !DATA_HEX_PATTERN.test(entry.data) || entry.data.length % 2 !== 0) return null;
  if (typeof entry.blockNumber !== "string" || !QUANTITY_HEX_PATTERN.test(entry.blockNumber)) return null;
  return { address: entry.address, topics, data: entry.data, blockNumber: entry.blockNumber };
}

/**
 * Generic `eth_getLogs` read over one bounded block window through the vetted
 * EVM RPC transport (registry endpoints only, same as every other reserve
 * adapter read; never Alchemy-specific helpers). The range is scanned
 * depth-first with a hard provider-call budget: a provider that rejects the
 * range splits it, and anything the budget cannot cover returns
 * `complete: false` instead of a silently partial log set.
 */
export async function fetchOnchainLogs(options: OnchainLogsOptions): Promise<OnchainLogsResult | null> {
  return runAdapterIo(
    options.ctx,
    `evm-getlogs:${options.chain}:${options.contract}`,
    async (): Promise<OnchainLogsResult | null> => {
      const extraRpcUrls = [options.rpcUrl, options.fallbackRpcUrl].filter(
        (url): url is string => typeof url === "string" && url.length > 0,
      );
      const maxCalls = Math.max(1, options.maxCalls ?? DEFAULT_ONCHAIN_LOG_SCAN_MAX_CALLS);
      const minRangeBlocks = Math.max(1, options.minRangeBlocks ?? DEFAULT_ONCHAIN_LOG_MIN_RANGE_BLOCKS);
      const expected = { contract: options.contract, topic0: options.topics[0] ?? null };
      const topicFilter = options.topics;

      let calls = 0;
      const logs: OnchainLogEntry[] = [];
      const pendingRanges: Array<{ from: number; to: number }> = [{ from: options.fromBlock, to: options.toBlock }];
      while (pendingRanges.length > 0) {
        const range = pendingRanges.pop()!;
        // Size for the first capable provider at this actual range start.
        // A later provider's smaller span must not preempt the preferred route.
        const maxSpan = options.ctx?.chainRpcs
          ? usableCcipRpcEndpoints(options.chain, options.ctx.chainRpcs, {
            kind: "logs", fromBlock: range.from, toBlock: range.from,
          })[0]?.maxLogBlockSpan ?? Infinity : Infinity;
        if (range.to - range.from + 1 > maxSpan) {
          pendingRanges.push({ from: range.from + maxSpan, to: range.to });
          range.to = range.from + maxSpan - 1;
        }
        if (calls >= maxCalls) return { logs: [], complete: false, calls, failureReason: "split-call-budget-exhausted" };
        calls += 1;

        const batch = await fetchEvmRpcBatchDetailed(
          options.chain,
          [{
            method: "eth_getLogs",
            params: [{
              address: options.contract,
              fromBlock: toBlockTag(range.from),
              toBlock: toBlockTag(range.to),
              topics: topicFilter,
            }],
          }],
          {
            extraRpcUrls,
            signal: options.signal,
            timeoutMs: options.timeoutMs ?? 10_000,
            chainRpcs: options.ctx?.chainRpcs,
          },
        );
        if (!batch) return { logs: [], complete: false, calls, failureReason: "provider-unavailable" };

        const error = batch.errors[0];
        if (error) {
          const splittable = isSplittableLogRangeError(error);
          const rangeSize = range.to - range.from + 1;
          if (splittable && rangeSize > minRangeBlocks && calls < maxCalls) {
            const mid = Math.floor((range.from + range.to) / 2);
            pendingRanges.push({ from: mid + 1, to: range.to }, { from: range.from, to: mid });
            continue;
          }
          return {
            logs: [],
            complete: false,
            calls,
            failureReason: splittable ? "split-call-budget-exhausted" : "provider-error",
          };
        }

        const raw = batch.results[0];
        if (!Array.isArray(raw)) return { logs: [], complete: false, calls, failureReason: "malformed-result" };
        for (const value of raw) {
          const entry = parseOnchainLogEntry(value, expected);
          if (!entry) return { logs: [], complete: false, calls, failureReason: "malformed-log-entry" };
          logs.push(entry);
        }
      }

      return { logs, complete: true, calls };
    },
  );
}

export async function fetchOnchainRateBps(
  input: EvmInput,
  probe: OnchainRateProbe,
  signal: AbortSignal,
  ctx?: AdapterContext,
  rpcUrl?: string,
  fallbackRpcUrl?: string,
  rpcOptions?: OnchainRpcOptions,
): Promise<number | null> {
  const decimals = probe.decimals;
  if (decimals == null) {
    logWorkerEventArgs("handler", "warn",
      `[onchain-rate] probe skipped for ${probe.contract}: decimals are missing`,
    );
    return null;
  }
  const scale = 10n ** BigInt(decimals);
  const raw = await fetchOnchainUint256({
    ...rpcOptions,
    contract: probe.contract,
    data: probe.selector,
    signal,
    ctx,
    rpcUrl,
    fallbackRpcUrl,
    rpcMode: input.rpcMode,
    chain: input.chain,
  });
  if (raw == null) return null;

  const roundedBps = (raw * 10_000n + scale / 2n) / scale;
  return Number(roundedBps);
}

export async function fetchOnchainRawCall(options: EvmCallOptions): Promise<string | null> {
  const blockNumberOrTag = resolveOnchainBlock(options);
  return runWithRpcFallback<string>(
    options,
    "evm-call",
    (extraRpcUrls) =>
      fetchEvmCallHexAtBlock(options.chain, options.contract, options.data, blockNumberOrTag, {
        extraRpcUrls,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 10_000,
        maxRetries: options.maxRetries,
        rpcAffinity: options.rpcAffinity,
        stateBlockHash: options.stateBlockHash,
        chainRpcs: options.ctx?.chainRpcs,
      }),
    () =>
      fetchEtherscanProxyHex({
        evmChainId: 1,
        action: "eth_call",
        to: options.contract,
        data: options.data,
        blockNumberOrTag,
        apiKey: options.ctx?.etherscanApiKey,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 10_000,
      }),
  );
}

export async function fetchErc20Balance(
  input: EvmInput,
  contract: string,
  holder: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
  rpcUrl?: string,
  fallbackRpcUrl?: string,
): Promise<bigint | null> {
  return fetchOnchainUint256({
    contract,
    data: encodeBalanceOfCallData(holder),
    signal,
    ctx,
    rpcUrl,
    fallbackRpcUrl,
    rpcMode: input.rpcMode,
    chain: input.chain,
  });
}

export async function fetchErc20TotalSupply(
  input: EvmInput,
  contract: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
  rpcUrl?: string,
  fallbackRpcUrl?: string,
  rpcOptions?: OnchainRpcOptions,
): Promise<bigint | null> {
  return fetchOnchainUint256({
    ...rpcOptions,
    contract,
    data: TOTAL_SUPPLY_SELECTOR,
    signal,
    ctx,
    rpcUrl,
    fallbackRpcUrl,
    rpcMode: input.rpcMode,
    chain: input.chain,
  });
}

const TRON_TOTAL_SUPPLY_FUNCTION_SELECTOR = "totalSupply()";
// Tron's constant-contract call requires a well-formed owner_address even for
// reads that never inspect msg.sender; the zero address is the standard filler.
const TRON_ZERO_OWNER_ADDRESS_HEX41 = "410000000000000000000000000000000000000000";

const TronTriggerConstantContractResponseSchema = z.object({
  result: z.object({ result: z.boolean().optional() }).optional(),
  constant_result: z.array(z.string()).optional(),
  transaction: z.object({ ret: z.array(z.object({ ret: z.string().optional() })).optional() }).optional(),
});

// TRON mainnet uses a chain-specific Multicall3 deployment.
// https://tronscan.org/#/contract/TEazPvZwDjDtFeJupyo7QunvnrnUjPH8ED/code
const TRON_MULTICALL3 = "0x32a4f47a74a6810bd0bf861cabab99656a75de9e";
const TRON_MULTICALL3_ABI = parseAbi([
  "function aggregate((address target, bytes callData)[] calls) view returns (uint256 blockNumber, bytes[] returnData)",
]);

const TRONGRID_URL = "https://api.trongrid.io";

/** Read supply, decimals and the executing block clock in the same solidified TVM simulation. */
export async function fetchTronStateBoundErc20TotalSupply(
  contractAddress: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
  endpoints?: readonly string[],
): Promise<{ raw: bigint; decimals: number; observedAt: number } | null> {
  if (ctx?.observedBlock?.chain === "tron") return null;
  const token = await tronBase58ToHex(contractAddress);
  if (!token) return null;
  const calldata = encodeFunctionData({
    abi: TRON_MULTICALL3_ABI,
    functionName: "aggregate",
    args: [[
      { target: token as `0x${string}`, callData: TOTAL_SUPPLY_SELECTOR },
      { target: token as `0x${string}`, callData: DECIMALS_SELECTOR },
      { target: TRON_MULTICALL3, callData: toFunctionSelector("getCurrentBlockTimestamp()") },
    ]],
  });
  return readTronConstantContract(
    "/walletsolidity/triggerconstantcontract",
    {
      owner_address: TRON_ZERO_OWNER_ADDRESS_HEX41,
      contract_address: `41${TRON_MULTICALL3.slice(2)}`,
      function_selector: "aggregate((address,bytes)[])",
      parameter: calldata.slice(10),
      visible: false,
    },
    signal,
    ctx,
    (result) => {
      const [blockNumber, values] = decodeFunctionResult({
        abi: TRON_MULTICALL3_ABI,
        functionName: "aggregate",
        data: `0x${result}`,
      });
      if (blockNumber <= 0n || values.length !== 3 || values.some((value) => !/^0x[0-9a-f]{64}$/i.test(value))) return null;
      const raw = BigInt(values[0]!);
      const decimals = Number(BigInt(values[1]!));
      const observedAt = Number(BigInt(values[2]!));
      return decimals <= 255 && Number.isSafeInteger(observedAt) && observedAt > 0
        ? { raw, decimals, observedAt } : null;
    },
    endpoints,
  );
}

/**
 * Latest-state TRC-20 totalSupply() via an admitted Dwellir constant read,
 * falling back to TronGrid wallet/triggerconstantcontract.
 * It cannot honor a TRON observedBlock; such requests fail closed. A pin on a
 * different chain is not a pin for this read. Other read failures resolve to
 * null so callers can retain their success/failure aggregation.
 */
export async function fetchTronErc20TotalSupply(
  contractAddress: string,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<bigint | null> {
  if (ctx?.observedBlock?.chain === "tron") return null;
  const contractHex = await tronBase58ToHex(contractAddress);
  if (!contractHex) return null;
  const contractHex41 = `41${contractHex.slice(2)}`;

  return readTronConstantContract("/wallet/triggerconstantcontract", {
    owner_address: TRON_ZERO_OWNER_ADDRESS_HEX41,
    contract_address: contractHex41,
    function_selector: TRON_TOTAL_SUPPLY_FUNCTION_SELECTOR,
    parameter: "",
    visible: false,
  }, signal, ctx, (raw) => BigInt(`0x${raw}`));
}

async function readTronConstantContract<T>(
  path: "/wallet/triggerconstantcontract" | "/walletsolidity/triggerconstantcontract",
  request: Record<string, unknown>,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  decode: (result: string) => T | null,
  endpoints: readonly string[] = [TRONGRID_URL],
): Promise<T | null> {
  const useDwellir = ctx?.dwellirNative && path === "/wallet/triggerconstantcontract";
  for (const provider of useDwellir ? ["dwellir", ...endpoints] : endpoints) {
    throwIfAborted(signal);
    const headers: Record<string, string> = {};
    if (ctx?.trongridApiKey && provider === TRONGRID_URL) headers["TRON-PRO-API-KEY"] = ctx.trongridApiKey;
    try {
      const rawJson = provider === "dwellir"
        ? await ctx!.dwellirNative!.readJson<unknown>(
          "tron", path, signal, createAdapterJsonRequestExecutor(ctx), request,
        )
        : await fetchJsonPostWithRetry<unknown>(
          `${provider}${path}`,
          request,
          signal,
          10_000,
          ctx,
          { headers, redirect: "manual" },
        );
      const json = TronTriggerConstantContractResponseSchema.parse(rawJson);

      if (json.result?.result !== true || json.transaction?.ret?.[0]?.ret === "FAILED") continue;
      const raw = json.constant_result?.[0];
      if (typeof raw !== "string" || !/^[0-9a-f]+$/i.test(raw)) continue;
      const decoded = decode(raw);
      if (decoded != null) return decoded;
    } catch (error) {
      rethrowIfAborted(error, signal);
    }
  }
  // Null feeds the caller's omittedReadFailureChains degraded warning.
  return null;
}

export function uint256FromMulticallResult(result: EvmMulticall3Result | undefined): bigint | null {
  return result?.success ? decodeUint256Word(result.returnData) : null;
}

export function requireNonZeroAddressWord(raw: string | null, context: string) {
  const address = decodeNonZeroAddressWord(raw);
  if (!address) throw new ReserveAdapterError("schema-shape", `${context} returned an invalid address`);
  return address;
}
