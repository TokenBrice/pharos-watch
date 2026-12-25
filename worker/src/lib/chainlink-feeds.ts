import { logWorkerEventArgs } from "./structured-log";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { ChainRpcConfig } from "./chain-registry";
import { throwIfAborted } from "./abort";
import { parseChainlinkLatestRoundData } from "./chainlink-round-data";
import {
  decodeMulticall3Aggregate3Result,
  encodeMulticall3Aggregate3CallData,
  fetchEtherscanProxyHex,
  fetchEvmCallHexAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchJsonRpcHexAtUrl,
  MULTICALL3_ADDRESS,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "./evm-rpc";
import { DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR } from "./evm-selectors";
import { DRPC_NETWORK } from "@shared/lib/drpc";
import { mapWithConcurrency } from "./concurrency";

const DRPC_PUBLIC_RPC_URL: Partial<Record<string, string>> = {
  arbitrum: "https://arbitrum.drpc.org",
  base: "https://base.drpc.org",
  ethereum: "https://eth.drpc.org",
  polygon: "https://polygon.drpc.org",
};
type DrpcRpcTarget = {
  label: string;
  url: string;
};

export interface ChainlinkReferenceFeed {
  pegKey: string;
  chainId: string;
  proxyAddress: string;
  staleAfterSec: number;
}

export interface ChainlinkReferenceQuote {
  pegKey: string;
  price: number;
  updatedAt: number;
  chainId: string;
  proxyAddress: string;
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

// Verified against official Chainlink feed pages (DEC-20261225-4 D15: Polygon EUR/GBP/XAU/XAG).
export const CHAINLINK_REFERENCE_FEEDS: readonly ChainlinkReferenceFeed[] = [
  {
    pegKey: "peggedEUR",
    chainId: "polygon",
    proxyAddress: "0x73366Fe0AA0Ded304479862808e02506FE556a98",
    staleAfterSec: 6 * 3600,
  },
  {
    pegKey: "peggedGBP",
    chainId: "polygon",
    proxyAddress: "0x099a2540848573e94fb1Ca0Fa420b00acbBc845a",
    staleAfterSec: 6 * 3600,
  },
  {
    pegKey: "peggedJPY",
    chainId: "ethereum",
    proxyAddress: "0xBcE206caE7f0ec07b545EddE332A47C2F75bbeb3",
    staleAfterSec: 6 * 3600,
  },
  {
    pegKey: "peggedGOLD",
    chainId: "polygon",
    proxyAddress: "0x0C466540B2ee1a31b441671eac0ca886e051E410",
    staleAfterSec: 12 * 3600,
  },
  {
    pegKey: "peggedSILVER",
    chainId: "polygon",
    proxyAddress: "0x461c7B8D370a240DdB46B402748381C3210136b3",
    staleAfterSec: 12 * 3600,
  },
] as const;

function parseDecimalsWord(hex: string | null): number | null {
  if (!hex) return null;
  const stripped = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!ABI_UINT256_WORD_HEX.test(stripped)) return null;
  return Number(BigInt(`0x${stripped}`));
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
  const network = DRPC_NETWORK[chainId];
  if (!network) return [];
  return [
    drpcApiKey ? { label: "premium", url: `https://lb.drpc.live/${network}/${drpcApiKey}` } : null,
    DRPC_PUBLIC_RPC_URL[chainId] ? { label: "public", url: DRPC_PUBLIC_RPC_URL[chainId]! } : null,
  ].filter((value): value is DrpcRpcTarget => value != null);
}

async function fetchChainDrpcMulticall(
  chainId: string,
  calls: readonly EvmMulticall3Call[],
  signal?: AbortSignal,
  drpcApiKey?: string | null,
): Promise<EvmMulticall3Result[] | null> {
  const targets = buildDrpcTargets(chainId, drpcApiKey);
  if (targets.length === 0) return null;
  const callData = encodeMulticall3Aggregate3CallData(calls);
  const labels = calls.map((call) => call.label);
  for (const target of targets) {
    throwIfAborted(signal);
    const result = await fetchJsonRpcHexAtUrl(
      target.url,
      "eth_call",
      [{ to: MULTICALL3_ADDRESS, data: callData }, "latest"],
      { signal, timeoutMs: 10_000 },
    );
    if (!result) continue;
    const decoded = decodeMulticall3Aggregate3Result(result, labels);
    if (!decoded) continue;
    logWorkerEventArgs("lib", "info", `[chainlink-feeds] ${chainId} batch (${calls.length} calls) recovered via dRPC (${target.label})`);
    return decoded;
  }
  return null;
}

async function fetchChainMulticall(
  chainId: string,
  calls: readonly EvmMulticall3Call[],
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
): Promise<EvmMulticall3Result[] | null> {
  if (calls.length === 0 || calls.length > CHAINLINK_MULTICALL_MAX_CALLS) return null;
  const drpcDecoded = await fetchChainDrpcMulticall(chainId, calls, signal, drpcApiKey);
  const results = drpcDecoded ?? await fetchEvmMulticall3Aggregate3AtBlock(chainId, calls, "latest", {
    signal,
    chainRpcs,
    // Prevent implicit chunk splitting across different latest blocks.
    multicallBatchSize: calls.length,
  });
  if (!results || results.length !== calls.length) return null;
  for (let i = 0; i < calls.length; i++) {
    if (results[i]!.label !== calls[i]!.label) return null;
  }
  return results;
}

async function fetchChainlinkFallbackCallHex(
  feed: ChainlinkReferenceFeed,
  data: string,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  etherscanApiKey?: string | null,
): Promise<`0x${string}` | null> {
  const rpcHex = await fetchEvmCallHexAtBlock(feed.chainId, feed.proxyAddress, data, "latest", {
    signal,
    chainRpcs,
  });
  if (rpcHex) return rpcHex;

  const evmChainId = getEvmChainId(feed.chainId);
  if (!etherscanApiKey || evmChainId == null) return null;

  const proxyHex = await fetchEtherscanProxyHex({
    evmChainId,
    action: "eth_call",
    to: feed.proxyAddress,
    data,
    blockNumberOrTag: "latest",
    apiKey: etherscanApiKey,
    signal,
    timeoutMs: 10_000,
  });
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

function decodeFeedQuote(
  feed: ChainlinkReferenceFeed,
  decimalsHex: string | null,
  roundHex: string | null,
  nowSec: number,
): SingleFeedResult {
  const decimals = parseDecimalsWord(decimalsHex);
  if (decimals == null) return { counter: "decimalsUnavailable", quote: null };
  if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) {
    return { counter: "invalidDecimals", quote: null };
  }
  if (!hasExactRoundDataAbiWords(roundHex)) return { counter: "roundDataUnavailable", quote: null };
  const round = parseChainlinkLatestRoundData(roundHex, `chainlink-feeds:${feed.pegKey}`);
  if (round.invalidReason) return { counter: "invalidAnswers", quote: null };
  const { answer, updatedAt } = round;
  if (updatedAt > nowSec) return { counter: "invalidAnswers", quote: null };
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
    },
  };
}

async function fetchSingleFeedQuoteFallback(
  feed: ChainlinkReferenceFeed,
  nowSec: number,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  etherscanApiKey?: string | null,
): Promise<SingleFeedResult> {
  try {
    const decimalsHex = await fetchChainlinkFallbackCallHex(feed, DECIMALS_SELECTOR, signal, chainRpcs, etherscanApiKey);
    const decimals = parseDecimalsWord(decimalsHex);
    if (decimals == null) return { counter: "decimalsUnavailable", quote: null };
    if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) {
      return { counter: "invalidDecimals", quote: null };
    }
    const roundHex = await fetchChainlinkFallbackCallHex(feed, LATEST_ROUND_DATA_SELECTOR, signal, chainRpcs, etherscanApiKey);
    return decodeFeedQuote(feed, decimalsHex, roundHex, nowSec);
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
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
): Promise<Map<string, SingleFeedResult>> {
  const calls: EvmMulticall3Call[] = chainFeeds.flatMap((feed) => [
    { label: `${feed.pegKey}:decimals`, target: feed.proxyAddress, callData: DECIMALS_SELECTOR, allowFailure: true },
    { label: `${feed.pegKey}:latestRoundData`, target: feed.proxyAddress, callData: LATEST_ROUND_DATA_SELECTOR, allowFailure: true },
  ]);
  const out = new Map<string, SingleFeedResult>();
  let batchResults: EvmMulticall3Result[] | null = null;
  try {
    batchResults = await fetchChainMulticall(chainId, calls, signal, chainRpcs, drpcApiKey);
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} batch failed; falling back to per-feed reads:`, err);
    batchResults = null;
  }

  if (batchResults) {
    for (let i = 0; i < chainFeeds.length; i++) {
      const feed = chainFeeds[i]!;
      const dec = batchResults[i * 2]!;
      const rnd = batchResults[i * 2 + 1]!;
      try {
        out.set(feed.pegKey, decodeFeedQuote(
          feed,
          dec.success ? dec.returnData : null,
          rnd.success ? rnd.returnData : null,
          nowSec,
        ));
      } catch (err) {
        logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${feed.pegKey} decode failed:`, err);
        out.set(feed.pegKey, { counter: "fetchErrors", quote: null });
      }
    }
    return out;
  }

  const fallbackResults = await mapWithConcurrency(
    chainFeeds,
    CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY,
    (feed) => fetchSingleFeedQuoteFallback(feed, nowSec, signal, chainRpcs, etherscanApiKey),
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
    ([chainId, feeds]) => fetchChainFeedQuotes(chainId, feeds, nowSec, signal, chainRpcs, drpcApiKey, etherscanApiKey),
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
