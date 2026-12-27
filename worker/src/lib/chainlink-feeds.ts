import { logWorkerEventArgs } from "./structured-log";
import { mapWithConcurrency } from "@shared/lib/concurrency";
import { CHAIN_META, DRPC_NETWORK_NAMES } from "@shared/types/chain-identity";
import type { ChainRpcConfig } from "./chain-registry";
import { throwIfAborted } from "./abort";
import { parseChainlinkLatestRoundData } from "./chainlink-round-data";
import {
  decodeMulticall3Aggregate3Result,
  encodeMulticall3Aggregate3CallData,
  fetchEtherscanProxyHex,
  fetchEvmBlockHeaderAtTag,
  fetchEvmCallHexAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchJsonRpcHexAtUrl,
  MULTICALL3_ADDRESS,
  type EvmBlockHeader,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "./evm-rpc";
import { DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR } from "./evm-selectors";
import { DRPC_NETWORK } from "@shared/lib/drpc";

const DRPC_PUBLIC_RPC_URL: Partial<Record<string, string>> = {
  arbitrum: "https://arbitrum.drpc.org",
  base: "https://base.drpc.org",
  celo: "https://celo.drpc.org",
  ethereum: "https://eth.drpc.org",
  polygon: "https://polygon.drpc.org",
};

/** Multicall3 `getBlockNumber()` and `getCurrentBlockTimestamp()` (each returns `uint256`). */
const MULTICALL3_GET_BLOCK_NUMBER_SELECTOR = "0x42cbb15c";
const MULTICALL3_BLOCK_NUMBER_LABEL = "multicall3:getBlockNumber";
const MULTICALL3_GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR = "0x0f28c97d";
const MULTICALL3_BLOCK_TIMESTAMP_LABEL = "multicall3:getCurrentBlockTimestamp";

type DrpcRpcTarget = {
  label: string;
  url: string;
};

export interface ChainlinkFeedLineage {
  /** Protocols whose native on-chain oracle shares this chain's Chainlink feed set. */
  sharedWithProtocols: readonly string[];
}

export interface ChainlinkReferenceFeed {
  pegKey: string;
  chainId: string;
  proxyAddress: string;
  staleAfterSec: number;
  lineage?: ChainlinkFeedLineage;
}

export interface ChainlinkReferenceQuote {
  pegKey: string;
  price: number;
  updatedAt: number;
  chainId: string;
  proxyAddress: string;
  lineage?: ChainlinkFeedLineage;
}

export interface ChainlinkReferenceQuoteSummary {
  configuredFeeds: number;
  usableQuotes: number;
  decimalsUnavailable: number;
  roundDataUnavailable: number;
  staleQuotes: number;
  invalidDecimals: number;
  invalidAnswers: number;
  invalidPrices: number;
  fetchErrors: number;
}

export type ChainlinkFeedOutcome = "success" | "out-of-budget" | "failure";

export interface ChainlinkReferenceQuoteSnapshot {
  quotes: Map<string, ChainlinkReferenceQuote>;
  summary: ChainlinkReferenceQuoteSummary;
  perFeedOutcomes: Record<string, ChainlinkFeedOutcome>;
  outOfBudgetRounds: Record<string, { updatedAt: number; staleAfterSec: number }>;
  failingRuns: Record<string, number>;
}

const FAILING_RUNS_WARN_THRESHOLD = 3;
const ABI_UINT256_WORD_HEX = /^[0-9a-fA-F]{64}$/;
const ABI_ROUND_DATA_WORDS_HEX = /^[0-9a-fA-F]{320}$/;
const CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY = 3;
const CHAINLINK_MULTICALL_MAX_CALLS = 100;
const CHAINLINK_MAX_FUTURE_SKEW_SEC = 30;
const CHAINLINK_MAX_RPC_BLOCK_LAG_SEC = 10 * 60;
const CHAINLINK_INTRADAY_STALE_AFTER_SEC = 6 * 3600;
const CELO_MENTO_LINEAGE: ChainlinkFeedLineage = Object.freeze({
  sharedWithProtocols: Object.freeze(["mento"]),
});

// Live-verified against Chainlink Reference Data Directory (non-hidden active proxies)
// and on-chain Multicall3 reads across Polygon (27s/60s), Celo (240s), and Base (3600s).
export const CHAINLINK_REFERENCE_FEEDS: readonly ChainlinkReferenceFeed[] = [
  // Polygon (1 Multicall3 batch: 6 fiat + 2 bullion feeds)
  {
    pegKey: "peggedEUR",
    chainId: "polygon",
    proxyAddress: "0x73366Fe0AA0Ded304479862808e02506FE556a98",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedGBP",
    chainId: "polygon",
    proxyAddress: "0x099a2540848573e94fb1Ca0Fa420b00acbBc845a",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedAUD",
    chainId: "polygon",
    proxyAddress: "0x062Df9C4efd2030e243ffCc398b652e8b8F95C6f",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedCAD",
    chainId: "polygon",
    proxyAddress: "0xACA44ABb8B04D07D883202F99FA5E3c53ed57Fb5",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedSGD",
    chainId: "polygon",
    proxyAddress: "0x8CE3cAc0E6635ce04783709ca3CC4F5fc5304299",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedTRY",
    chainId: "polygon",
    proxyAddress: "0xd78325DcA0F90F0FFe53cCeA1B02Bb12E1bf8FdB",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedGOLD",
    chainId: "polygon",
    proxyAddress: "0x0C466540B2ee1a31b441671eac0ca886e051E410",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedSILVER",
    chainId: "polygon",
    proxyAddress: "0x461c7B8D370a240DdB46B402748381C3210136b3",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  // Celo (1 Multicall3 batch: 12 fiat feeds, 240s heartbeat; tagged with Mento lineage)
  {
    pegKey: "peggedREAL",
    chainId: "celo",
    proxyAddress: "0xe8EcaF727080968Ed5F6DBB595B91e50eEb9F8B3",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedKRW",
    chainId: "celo",
    proxyAddress: "0x04cE1b865a45cAF8e5218114C9DD03540753C68a",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedCHF",
    chainId: "celo",
    proxyAddress: "0xfd49bFcb3dc4aAa713c25e7d23B14BB39C4B8857",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedCOP",
    chainId: "celo",
    proxyAddress: "0x97b770B0200CCe161907a9cbe0C6B177679f8F7C",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedGHS",
    chainId: "celo",
    proxyAddress: "0x2719B648DB57C5601Bd4cB2ea934Dec6F4262cD8",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedKES",
    chainId: "celo",
    proxyAddress: "0x0826492a24b1dBd1d8fcB4701b38C557CE685e9D",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedNGN",
    chainId: "celo",
    proxyAddress: "0xc17cBE2dB40e53F4984C46F608DA6DA1fF074c11",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedXOF",
    chainId: "celo",
    proxyAddress: "0x1626095f9548291cA67A6Aa743c30A1BB9380c9d",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedZAR",
    chainId: "celo",
    proxyAddress: "0x11b7221a0DD025778A95e9E0B87b477522C32E02",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedINR",
    chainId: "celo",
    proxyAddress: "0x85d4Ec34339478F73c153710B19f2D5C402dce6F",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedPHP",
    chainId: "celo",
    proxyAddress: "0x4ce8e628Bb82Ea5271908816a6C580A71233a66c",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  {
    pegKey: "peggedJPY",
    chainId: "celo",
    proxyAddress: "0xf323563241BF8B77a2979e9edC1181788A98EcB2",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
    lineage: CELO_MENTO_LINEAGE,
  },
  // Base (1 Multicall3 batch: 2 fiat feeds, 3600s heartbeat)
  {
    pegKey: "peggedMXN",
    chainId: "base",
    proxyAddress: "0x9e8Ee77c76d4fa41306056D1C3196AF5da1600bd",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
  {
    pegKey: "peggedIDR",
    chainId: "base",
    proxyAddress: "0x05A6cF213EcC5501A11a08EBefA4A8a60313ef97",
    staleAfterSec: CHAINLINK_INTRADAY_STALE_AFTER_SEC,
  },
] as const;

type PermitRunner = <T>(fn: () => Promise<T>) => Promise<T>;

/** Global permit semaphore shared across all chain multicalls and per-feed fallbacks. */
function createPermitLimiter(maxPermits: number, signal?: AbortSignal): PermitRunner {
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    throwIfAborted(signal);
    if (inFlight < maxPermits) {
      inFlight++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = waiters.indexOf(grant);
        if (index >= 0) waiters.splice(index, 1);
        reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted")));
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        inFlight++;
        resolve();
      };
      waiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const release = (): void => {
    inFlight = Math.max(0, inFlight - 1);
    const next = waiters.shift();
    if (next) next();
  };

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

function parseUint256Word(hex: string | null): number | null {
  if (!hex) return null;
  const stripped = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!ABI_UINT256_WORD_HEX.test(stripped)) return null;
  const value = BigInt(`0x${stripped}`);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function hasExactRoundDataAbiWords(hex: string | null): hex is `0x${string}` {
  if (!hex) return false;
  const stripped = hex.startsWith("0x") ? hex.slice(2) : hex;
  return ABI_ROUND_DATA_WORDS_HEX.test(stripped);
}

function getEvmChainId(chainId: string): number | null {
  const meta = CHAIN_META[chainId];
  if (!meta || meta.type !== "evm" || meta.evmChainId == null) {
    return null;
  }
  return meta.evmChainId;
}

function buildDrpcTargets(chainId: string, drpcApiKey?: string | null): DrpcRpcTarget[] {
  const network = DRPC_NETWORK[chainId] ?? DRPC_NETWORK_NAMES[chainId as keyof typeof DRPC_NETWORK_NAMES];
  if (!network) return [];
  return [
    drpcApiKey ? { label: "premium", url: `https://lb.drpc.live/${network}/${drpcApiKey}` } : null,
    DRPC_PUBLIC_RPC_URL[chainId] ? { label: "public", url: DRPC_PUBLIC_RPC_URL[chainId]! } : null,
  ].filter((value): value is DrpcRpcTarget => value != null);
}

function isValidBlockMetadata(
  chainId: string,
  blockNumber: number | null,
  blockTimestamp: number | null,
  nowSec: number,
  providerLabel: string,
): boolean {
  if (blockNumber == null || !Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} ${providerLabel} returned invalid block number`);
    return false;
  }
  if (blockTimestamp == null || !Number.isSafeInteger(blockTimestamp) || blockTimestamp <= 0) {
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} ${providerLabel} returned invalid block timestamp`);
    return false;
  }
  if (nowSec - blockTimestamp > CHAINLINK_MAX_RPC_BLOCK_LAG_SEC || blockTimestamp > nowSec + CHAINLINK_MAX_FUTURE_SKEW_SEC) {
    logWorkerEventArgs(
      "lib",
      "warn",
      `[chainlink-feeds] ${chainId} ${providerLabel} RPC block timestamp out of bounds (blockTs=${blockTimestamp}, nowSec=${nowSec})`,
    );
    return false;
  }
  return true;
}

function validateMulticallResult(
  chainId: string,
  calls: readonly EvmMulticall3Call[],
  results: EvmMulticall3Result[] | null,
  nowSec: number,
  providerLabel: string,
): { results: EvmMulticall3Result[]; blockNumber: number; blockTimestamp: number } | null {
  if (!results || results.length !== calls.length || results.length < 2) return null;
  for (let i = 0; i < calls.length; i++) {
    if (results[i]!.label !== calls[i]!.label) return null;
  }
  const numResult = results[results.length - 2];
  const tsResult = results[results.length - 1];
  if (numResult?.label !== MULTICALL3_BLOCK_NUMBER_LABEL || !numResult.success) {
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} ${providerLabel} missing block number metadata`);
    return null;
  }
  if (tsResult?.label !== MULTICALL3_BLOCK_TIMESTAMP_LABEL || !tsResult.success) {
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} ${providerLabel} missing block timestamp metadata`);
    return null;
  }
  const blockNumber = parseUint256Word(numResult.returnData);
  const blockTimestamp = parseUint256Word(tsResult.returnData);
  if (!isValidBlockMetadata(chainId, blockNumber, blockTimestamp, nowSec, providerLabel)) {
    return null;
  }
  return { results, blockNumber: blockNumber!, blockTimestamp: blockTimestamp! };
}

async function fetchChainDrpcMulticall(
  chainId: string,
  calls: readonly EvmMulticall3Call[],
  nowSec: number,
  withPermit: PermitRunner,
  signal?: AbortSignal,
  drpcApiKey?: string | null,
): Promise<{ results: EvmMulticall3Result[]; blockNumber: number; blockTimestamp: number } | null> {
  const targets = buildDrpcTargets(chainId, drpcApiKey);
  if (targets.length === 0) return null;
  const callData = encodeMulticall3Aggregate3CallData(calls);
  const labels = calls.map((call) => call.label);
  for (const target of targets) {
    throwIfAborted(signal);
    const result = await withPermit(() => fetchJsonRpcHexAtUrl(
      target.url,
      "eth_call",
      [{ to: MULTICALL3_ADDRESS, data: callData }, "latest"],
      { signal, timeoutMs: 10_000 },
    ));
    if (!result) continue;
    const decoded = decodeMulticall3Aggregate3Result(result, labels);
    const validated = validateMulticallResult(chainId, calls, decoded, nowSec, `dRPC (${target.label})`);
    if (!validated) continue;
    logWorkerEventArgs("lib", "info", `[chainlink-feeds] ${chainId} batch (${calls.length} calls) recovered via dRPC (${target.label})`);
    return validated;
  }
  return null;
}

async function fetchChainMulticall(
  chainId: string,
  calls: readonly EvmMulticall3Call[],
  nowSec: number,
  withPermit: PermitRunner,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
): Promise<{ results: EvmMulticall3Result[]; blockNumber: number; blockTimestamp: number } | null> {
  if (calls.length === 0 || calls.length > CHAINLINK_MULTICALL_MAX_CALLS) return null;
  // Route through chainRpcs (keyed Dwellir/Alchemy) first, falling back to dRPC.
  const primaryRaw = await withPermit(() => fetchEvmMulticall3Aggregate3AtBlock(chainId, calls, "latest", {
    signal,
    chainRpcs,
    // Prevent implicit chunk splitting across different latest blocks.
    multicallBatchSize: calls.length,
  }));
  const primaryValidated = validateMulticallResult(chainId, calls, primaryRaw, nowSec, "chainRpcs");
  if (primaryValidated) return primaryValidated;
  return fetchChainDrpcMulticall(chainId, calls, nowSec, withPermit, signal, drpcApiKey);
}

async function fetchVerifiedChainHeader(
  chainId: string,
  nowSec: number,
  withPermit: PermitRunner,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
): Promise<EvmBlockHeader | null> {
  const primary = await withPermit(() =>
    fetchEvmBlockHeaderAtTag(chainId, "latest", { signal, chainRpcs }),
  );
  if (primary && isValidBlockMetadata(chainId, primary.number, primary.timestamp, nowSec, "chainRpcs header")) {
    return primary;
  }
  const drpcUrls = buildDrpcTargets(chainId, drpcApiKey).map((target) => target.url);
  if (drpcUrls.length === 0) return null;
  const drpc = await withPermit(() =>
    fetchEvmBlockHeaderAtTag(chainId, "latest", { signal, extraRpcUrls: drpcUrls, timeoutMs: 10_000 }),
  );
  if (drpc && isValidBlockMetadata(chainId, drpc.number, drpc.timestamp, nowSec, "dRPC header")) {
    return drpc;
  }
  return null;
}

async function fetchChainlinkFallbackCallHex(
  feed: ChainlinkReferenceFeed,
  data: string,
  blockNumber: number,
  withPermit: PermitRunner,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  etherscanApiKey?: string | null,
): Promise<`0x${string}` | null> {
  const rpcHex = await withPermit(() => fetchEvmCallHexAtBlock(feed.chainId, feed.proxyAddress, data, blockNumber, {
    signal,
    chainRpcs,
  }));
  if (rpcHex) return rpcHex;

  const evmChainId = getEvmChainId(feed.chainId);
  if (!etherscanApiKey || evmChainId == null) return null;

  const proxyHex = await withPermit(() => fetchEtherscanProxyHex({
    evmChainId,
    action: "eth_call",
    to: feed.proxyAddress,
    data,
    blockNumberOrTag: blockNumber,
    apiKey: etherscanApiKey,
    signal,
    timeoutMs: 10_000,
  }));
  if (proxyHex) {
    const methodLabel = data === DECIMALS_SELECTOR ? "decimals()" : "latestRoundData()";
    logWorkerEventArgs("lib", "info", `[chainlink-feeds] ${feed.pegKey} recovered ${methodLabel} via Etherscan proxy`);
  }
  return proxyHex;
}

type SummaryCounterKey = Exclude<keyof ChainlinkReferenceQuoteSummary, "configuredFeeds" | "usableQuotes">;

interface SingleFeedResult {
  counter: SummaryCounterKey | null;
  quote: ChainlinkReferenceQuote | null;
  outOfBudgetAt?: number;
}

/**
 * OCR2-compatible completed-round validation: requires exact 5-word ABI width
 * plus `roundId > 0n && answer > 0n && updatedAt > 0` without relying on the
 * deprecated `answeredInRound` field.
 */
function parseCompletedChainlinkRound(hex: `0x${string}`, sourceLabel: string) {
  const round = parseChainlinkLatestRoundData(hex, sourceLabel);
  if (round.invalidReason || round.roundId <= 0n) return null;
  return round;
}

function decodeFeedQuote(
  feed: ChainlinkReferenceFeed,
  decimalsHex: string | null,
  roundHex: string | null,
  nowSec: number,
  blockTimestamp: number,
): SingleFeedResult {
  const decimals = parseUint256Word(decimalsHex);
  if (decimals == null) return { counter: "decimalsUnavailable", quote: null };
  if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) {
    return { counter: "invalidDecimals", quote: null };
  }
  if (!hasExactRoundDataAbiWords(roundHex)) return { counter: "roundDataUnavailable", quote: null };
  const round = parseCompletedChainlinkRound(roundHex, `chainlink-feeds:${feed.pegKey}`);
  if (!round) return { counter: "invalidAnswers", quote: null };
  const { answer, updatedAt } = round;
  if (updatedAt > nowSec + CHAINLINK_MAX_FUTURE_SKEW_SEC) return { counter: "invalidAnswers", quote: null };
  if (updatedAt > blockTimestamp + CHAINLINK_MAX_FUTURE_SKEW_SEC) {
    return { counter: "invalidAnswers", quote: null };
  }
  const price = Number(answer) / (10 ** decimals);
  if (!Number.isFinite(price) || price <= 0) return { counter: "invalidPrices", quote: null };
  if (nowSec - updatedAt > feed.staleAfterSec) {
    return { counter: "staleQuotes", quote: null, outOfBudgetAt: updatedAt };
  }
  return {
    counter: null,
    quote: {
      pegKey: feed.pegKey,
      price,
      updatedAt,
      chainId: feed.chainId,
      proxyAddress: feed.proxyAddress,
      ...(feed.lineage ? { lineage: feed.lineage } : {}),
    },
  };
}

async function fetchSingleFeedQuoteFallback(
  feed: ChainlinkReferenceFeed,
  header: EvmBlockHeader,
  nowSec: number,
  withPermit: PermitRunner,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  etherscanApiKey?: string | null,
): Promise<SingleFeedResult> {
  try {
    const decimalsHex = await fetchChainlinkFallbackCallHex(
      feed, DECIMALS_SELECTOR, header.number, withPermit, signal, chainRpcs, etherscanApiKey,
    );
    const decimals = parseUint256Word(decimalsHex);
    if (decimals == null) return { counter: "decimalsUnavailable", quote: null };
    if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) {
      return { counter: "invalidDecimals", quote: null };
    }
    const roundHex = await fetchChainlinkFallbackCallHex(
      feed, LATEST_ROUND_DATA_SELECTOR, header.number, withPermit, signal, chainRpcs, etherscanApiKey,
    );
    return decodeFeedQuote(feed, decimalsHex, roundHex, nowSec, header.timestamp);
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${feed.pegKey} fetch failed:`, err);
    return { counter: "fetchErrors", quote: null };
  }
}

async function fetchChainFeedQuotes(
  chainId: string,
  chainFeeds: readonly ChainlinkReferenceFeed[],
  nowSec: number,
  withPermit: PermitRunner,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
): Promise<Map<string, SingleFeedResult>> {
  const calls: EvmMulticall3Call[] = [
    ...chainFeeds.flatMap((feed) => [
      { label: `${feed.pegKey}:decimals`, target: feed.proxyAddress, callData: DECIMALS_SELECTOR, allowFailure: true },
      { label: `${feed.pegKey}:latestRoundData`, target: feed.proxyAddress, callData: LATEST_ROUND_DATA_SELECTOR, allowFailure: true },
    ]),
    {
      label: MULTICALL3_BLOCK_NUMBER_LABEL,
      target: MULTICALL3_ADDRESS,
      callData: MULTICALL3_GET_BLOCK_NUMBER_SELECTOR,
      allowFailure: true,
    },
    {
      label: MULTICALL3_BLOCK_TIMESTAMP_LABEL,
      target: MULTICALL3_ADDRESS,
      callData: MULTICALL3_GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR,
      allowFailure: true,
    },
  ];
  const out = new Map<string, SingleFeedResult>();
  let batch: { results: EvmMulticall3Result[]; blockNumber: number; blockTimestamp: number } | null = null;
  try {
    batch = await fetchChainMulticall(chainId, calls, nowSec, withPermit, signal, chainRpcs, drpcApiKey);
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} batch failed; falling back to per-feed reads:`, err);
    batch = null;
  }

  if (batch) {
    for (let i = 0; i < chainFeeds.length; i++) {
      const feed = chainFeeds[i]!;
      const dec = batch.results[i * 2]!;
      const rnd = batch.results[i * 2 + 1]!;
      try {
        out.set(feed.pegKey, decodeFeedQuote(
          feed,
          dec.success ? dec.returnData : null,
          rnd.success ? rnd.returnData : null,
          nowSec,
          batch.blockTimestamp,
        ));
      } catch (err) {
        logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${feed.pegKey} decode failed:`, err);
        out.set(feed.pegKey, { counter: "fetchErrors", quote: null });
      }
    }
    return out;
  }

  let header: EvmBlockHeader | null = null;
  try {
    header = await fetchVerifiedChainHeader(chainId, nowSec, withPermit, signal, chainRpcs, drpcApiKey);
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} verified header lookup failed:`, err);
  }
  if (!header) {
    for (const feed of chainFeeds) {
      out.set(feed.pegKey, { counter: "fetchErrors", quote: null });
    }
    return out;
  }

  const fallbackResults = await mapWithConcurrency(
    chainFeeds,
    CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY,
    (feed) => fetchSingleFeedQuoteFallback(feed, header, nowSec, withPermit, signal, chainRpcs, etherscanApiKey),
  );
  chainFeeds.forEach((feed, index) => out.set(feed.pegKey, fallbackResults[index]!));
  return out;
}

export async function fetchChainlinkReferenceQuoteSnapshot(
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  nowSec = Math.floor(Date.now() / 1000),
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
  previousFailingRuns?: Record<string, number>,
): Promise<ChainlinkReferenceQuoteSnapshot> {
  const quotes = new Map<string, ChainlinkReferenceQuote>();
  const summary: ChainlinkReferenceQuoteSummary = {
    configuredFeeds: CHAINLINK_REFERENCE_FEEDS.length,
    usableQuotes: 0,
    decimalsUnavailable: 0,
    roundDataUnavailable: 0,
    staleQuotes: 0,
    invalidDecimals: 0,
    invalidAnswers: 0,
    invalidPrices: 0,
    fetchErrors: 0,
  };
  const perFeedOutcomes: Record<string, ChainlinkFeedOutcome> = {};
  const outOfBudgetRounds: ChainlinkReferenceQuoteSnapshot["outOfBudgetRounds"] = {};

  throwIfAborted(signal);
  const withPermit = createPermitLimiter(CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY, signal);
  const feedsByChain = new Map<string, ChainlinkReferenceFeed[]>();
  for (const feed of CHAINLINK_REFERENCE_FEEDS) {
    const group = feedsByChain.get(feed.chainId) ?? [];
    group.push(feed);
    feedsByChain.set(feed.chainId, group);
  }
  const chainEntries = Array.from(feedsByChain.entries());
  const chainResults = await mapWithConcurrency(
    chainEntries,
    CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY,
    ([chainId, feeds]) => fetchChainFeedQuotes(
      chainId,
      feeds,
      nowSec,
      withPermit,
      signal,
      chainRpcs,
      drpcApiKey,
      etherscanApiKey,
    ),
  );
  const resultByPeg = new Map<string, SingleFeedResult>();
  for (const chainMap of chainResults) {
    for (const [pegKey, result] of chainMap) resultByPeg.set(pegKey, result);
  }

  for (const feed of CHAINLINK_REFERENCE_FEEDS) {
    const { counter, quote, outOfBudgetAt } = resultByPeg.get(feed.pegKey) ?? { counter: "fetchErrors" as const, quote: null };
    if (counter) {
      summary[counter]++;
    }
    if (quote) {
      quotes.set(feed.pegKey, quote);
    }
    if (outOfBudgetAt != null) {
      outOfBudgetRounds[feed.pegKey] = { updatedAt: outOfBudgetAt, staleAfterSec: feed.staleAfterSec };
    }
    perFeedOutcomes[feed.pegKey] = quote ? "success" : counter === "staleQuotes" ? "out-of-budget" : "failure";
  }

  summary.usableQuotes = quotes.size;

  const failingRuns: Record<string, number> = {};
  for (const feed of CHAINLINK_REFERENCE_FEEDS) {
    const outcome = perFeedOutcomes[feed.pegKey];
    const priorCount = previousFailingRuns?.[feed.pegKey] ?? 0;
    const nextCount = outcome === "failure" ? priorCount + 1 : 0;
    failingRuns[feed.pegKey] = nextCount;
    if (nextCount > FAILING_RUNS_WARN_THRESHOLD) {
      logWorkerEventArgs("lib", "warn",
        `[chainlink-feeds] ${feed.pegKey} has failed ${nextCount} consecutive runs`,
      );
    }
  }

  if (summary.usableQuotes === 0) {
    logWorkerEventArgs("lib", summary.staleQuotes === summary.configuredFeeds ? "info" : "warn",
      `[chainlink-feeds] No usable quotes: configured=${summary.configuredFeeds}, ` +
      `decimalsUnavailable=${summary.decimalsUnavailable}, roundDataUnavailable=${summary.roundDataUnavailable}, ` +
      `stale=${summary.staleQuotes}, invalidDecimals=${summary.invalidDecimals}, ` +
      `invalidAnswers=${summary.invalidAnswers}, invalidPrices=${summary.invalidPrices}, ` +
      `fetchErrors=${summary.fetchErrors}`,
    );
  }

  return { quotes, summary, perFeedOutcomes, outOfBudgetRounds, failingRuns };
}
