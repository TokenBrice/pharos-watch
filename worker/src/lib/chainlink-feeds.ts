import { logWorkerEventArgs } from "./structured-log";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { ChainRpcConfig } from "./chain-registry";
import { throwIfAborted } from "./abort";
import { parseChainlinkLatestRoundData } from "./chainlink-round-data";
import { fetchEtherscanProxyHex, fetchEvmCallHexAtBlock, fetchEvmMulticall3Aggregate3AtBlock, fetchJsonRpcHexAtUrl } from "./evm-rpc";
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
const CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY = 3;
const CHAINLINK_CHAIN_BATCH_TIMEOUT_MS = 4_000;
/** One ABI word for decimals(); at least the four words the latestRoundData() parser reads. */
const PREFETCHABLE_CALL_HEX: ReadonlyMap<string, RegExp> = new Map([
  [DECIMALS_SELECTOR, /^0x[\da-f]{64}$/i],
  [LATEST_ROUND_DATA_SELECTOR, /^0x[\da-f]{256,}$/i],
]);
type PrefetchedFeedCalls = ReadonlyMap<string, `0x${string}`>;

// Verified against official Chainlink feed pages on 2026-03-19.
export const CHAINLINK_REFERENCE_FEEDS: readonly ChainlinkReferenceFeed[] = [
  {
    pegKey: "peggedEUR",
    chainId: "base",
    proxyAddress: "0xc91D87E81faB8f93699ECf7Ee9B44D11e1D53F0F",
    staleAfterSec: 6 * 3600,
  },
  {
    pegKey: "peggedGBP",
    chainId: "base",
    proxyAddress: "0xCceA6576904C118037695eB71195a5425E69Fa15",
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
    chainId: "arbitrum",
    proxyAddress: "0x1F954Dc24a49708C26E0C1777f16750B5C6d5a2c",
    staleAfterSec: 12 * 3600,
  },
  {
    pegKey: "peggedSILVER",
    chainId: "ethereum",
    proxyAddress: "0x379589227b15F1a12195D3f2d90bBc9F31f95235",
    staleAfterSec: 12 * 3600,
  },
] as const;

async function fetchFeedDecimals(
  feed: ChainlinkReferenceFeed,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
  prefetched?: PrefetchedFeedCalls,
): Promise<number | null> {
  const hex = await fetchChainlinkFeedCallHex(feed, DECIMALS_SELECTOR, signal, chainRpcs, drpcApiKey, etherscanApiKey, prefetched);
  if (!hex) return null;
  const stripped = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!ABI_UINT256_WORD_HEX.test(stripped)) {
    return null;
  }
  return Number(BigInt(`0x${stripped}`));
}

function getEvmChainId(chainId: string): number | null {
  const meta = CHAIN_META[chainId];
  if (!meta || meta.type !== "evm" || meta.evmChainId == null) {
    return null;
  }
  return meta.evmChainId;
}

function getDrpcTargets(chainId: string, drpcApiKey?: string | null): DrpcRpcTarget[] {
  const network = DRPC_NETWORK[chainId];
  if (!network) return [];
  return [
    drpcApiKey ? { label: "premium", url: `https://lb.drpc.live/${network}/${drpcApiKey}` } : null,
    DRPC_PUBLIC_RPC_URL[chainId] ? { label: "public", url: DRPC_PUBLIC_RPC_URL[chainId]! } : null,
  ].filter((value): value is DrpcRpcTarget => value != null);
}

function feedCallLabel(feed: ChainlinkReferenceFeed, selector: string): string {
  return `${feed.chainId}:${feed.proxyAddress}:${selector}`;
}

/**
 * Read each chain's decimals and rounds in one aggregate over the same dRPC endpoints the
 * per-feed path tries first. Anything absent, failed or malformed keeps the per-feed path.
 */
async function prefetchChainlinkFeedCalls(signal?: AbortSignal, drpcApiKey?: string | null): Promise<PrefetchedFeedCalls> {
  const prefetched = new Map<string, `0x${string}`>();
  const chainIds = [...new Set(CHAINLINK_REFERENCE_FEEDS.map((feed) => feed.chainId))];
  await mapWithConcurrency(chainIds, CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY, async (chainId) => {
    const extraRpcUrls = getDrpcTargets(chainId, drpcApiKey).map((target) => target.url);
    if (extraRpcUrls.length === 0) return;
    const reads = CHAINLINK_REFERENCE_FEEDS.filter((feed) => feed.chainId === chainId)
      .flatMap((feed) => [...PREFETCHABLE_CALL_HEX].map(([selector, shape]) => ({ feed, selector, shape, label: feedCallLabel(feed, selector) })));
    try {
      const results = await fetchEvmMulticall3Aggregate3AtBlock(
        chainId,
        reads.map(({ feed, selector, label }) => ({ label, target: feed.proxyAddress, callData: selector })),
        "latest",
        { signal, extraRpcUrls, excludeSupplementalRpc: true, timeoutMs: CHAINLINK_CHAIN_BATCH_TIMEOUT_MS, maxRetries: 0 },
      );
      if (results?.length !== reads.length) return;
      for (const [index, { label, shape }] of reads.entries()) {
        const result = results[index]!;
        if (result.label === label && result.success && shape.test(result.returnData)) prefetched.set(label, result.returnData);
      }
    } catch (error) {
      throwIfAborted(signal);
      logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${chainId} aggregate read failed; using per-feed reads:`, error);
    }
  });
  return prefetched;
}

async function fetchChainlinkDrpcHex(
  feed: ChainlinkReferenceFeed,
  data: string,
  signal?: AbortSignal,
  drpcApiKey?: string | null,
): Promise<`0x${string}` | null> {
  for (const target of getDrpcTargets(feed.chainId, drpcApiKey)) {
    throwIfAborted(signal);
    const result = await fetchJsonRpcHexAtUrl(
      target.url,
      "eth_call",
      [{ to: feed.proxyAddress, data }, "latest"],
      { signal, timeoutMs: 10_000 },
    );
    if (!result) continue;
    const methodLabel = data === DECIMALS_SELECTOR ? "decimals()" : "latestRoundData()";
    logWorkerEventArgs("lib", "info", `[chainlink-feeds] ${feed.pegKey} recovered ${methodLabel} via dRPC (${target.label})`);
    return result;
  }

  return null;
}

async function fetchChainlinkFeedCallHex(
  feed: ChainlinkReferenceFeed,
  data: string,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
  prefetched?: PrefetchedFeedCalls,
): Promise<`0x${string}` | null> {
  const batchedHex = prefetched?.get(feedCallLabel(feed, data));
  if (batchedHex) return batchedHex;

  const drpcHex = await fetchChainlinkDrpcHex(feed, data, signal, drpcApiKey);
  if (drpcHex) {
    return drpcHex;
  }

  const rpcHex = await fetchEvmCallHexAtBlock(feed.chainId, feed.proxyAddress, data, "latest", {
    signal,
    chainRpcs,
  });
  if (rpcHex) {
    return rpcHex;
  }

  const evmChainId = getEvmChainId(feed.chainId);
  if (!etherscanApiKey || evmChainId == null) {
    return null;
  }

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

async function fetchSingleFeedQuote(
  feed: ChainlinkReferenceFeed,
  nowSec: number,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
  prefetched?: PrefetchedFeedCalls,
): Promise<SingleFeedResult> {
  try {
    const decimals = await fetchFeedDecimals(feed, signal, chainRpcs, drpcApiKey, etherscanApiKey, prefetched);
    if (decimals == null) {
      return { counter: "decimalsUnavailable", quote: null };
    }
    if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) {
      return { counter: "invalidDecimals", quote: null };
    }
    const roundHex = await fetchChainlinkFeedCallHex(
      feed,
      LATEST_ROUND_DATA_SELECTOR,
      signal,
      chainRpcs,
      drpcApiKey,
      etherscanApiKey,
      prefetched,
    );
    if (!roundHex) {
      return { counter: "roundDataUnavailable", quote: null };
    }
    const round = parseChainlinkLatestRoundData(roundHex, `chainlink-feeds:${feed.pegKey}`);
    if (round.invalidReason) {
      return { counter: "invalidAnswers", quote: null };
    }
    const { answer, updatedAt } = round;
    if (updatedAt > nowSec) return { counter: "invalidAnswers", quote: null };
    const price = Number(answer) / (10 ** decimals);
    if (!Number.isFinite(price) || price <= 0) {
      return { counter: "invalidPrices", quote: null };
    }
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
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    logWorkerEventArgs("lib", "warn", `[chainlink-feeds] ${feed.pegKey} fetch failed:`, err);
    return { counter: "fetchErrors", quote: null };
  }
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
  const prefetched = await prefetchChainlinkFeedCalls(signal, drpcApiKey);
  const results = await mapWithConcurrency(
    CHAINLINK_REFERENCE_FEEDS,
    CHAINLINK_REFERENCE_FEED_MAX_CONCURRENCY,
    (feed) => fetchSingleFeedQuote(feed, nowSec, signal, chainRpcs, drpcApiKey, etherscanApiKey, prefetched),
  );

  CHAINLINK_REFERENCE_FEEDS.forEach((feed, index) => {
    const { counter, quote, outOfBudgetAt } = results[index];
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
  });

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
