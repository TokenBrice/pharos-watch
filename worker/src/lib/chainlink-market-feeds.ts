import {
  CHAINLINK_L2_SEQUENCER_GRACE_PERIOD_SEC,
  CHAINLINK_L2_SEQUENCER_UPTIME_FEEDS,
  CHAINLINK_MARKET_BLOCK_MAX_AGE_SEC,
  CHAINLINK_MARKET_FEEDS,
  CHAINLINK_MARKET_FRESH_MAX_AGE_SEC,
  CHAINLINK_MARKET_HEARTBEAT_GRACE_SEC,
  CHAINLINK_MARKET_MAX_FUTURE_SKEW_SEC,
  type ChainlinkMarketFeedConfig,
} from "@shared/lib/chainlink-market-feeds";
import { mapWithConcurrency } from "@shared/lib/concurrency";
import { throwIfAborted } from "./abort";
import type { ChainRpcConfig } from "./chain-registry";
import { parseChainlinkLatestRoundData } from "./chainlink-round-data";
import { CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY } from "./dex-liquidity-price-lineage";
import { decodeAbiWordAt, decodeUint256Word } from "./evm-abi-codec";
import { fetchEvmMulticall3Aggregate3AtBlock, MULTICALL3_ADDRESS, type EvmMulticall3Call } from "./evm-rpc";
import { DECIMALS_SELECTOR, LATEST_ROUND_DATA_SELECTOR } from "./evm-selectors";

export interface ChainlinkMarketQuote extends Omit<ChainlinkMarketFeedConfig, "decimals"> {
  price: number;
  updatedAt: number;
  blockTimestamp: number;
  mode: "fresh" | "quiet";
  upstreamKey: string;
}

const ROUND_DATA = /^0x[0-9a-fA-F]{320}$/;

function sequencerReady(data: string | undefined, blockTimestamp: number): boolean {
  if (!data || !ROUND_DATA.test(data)) return false;
  // An uptime answer of zero means up. Price-answer validation does not apply here.
  const startedAt = Number(decodeAbiWordAt(data, 2));
  return parseChainlinkLatestRoundData(data).answer === 0n && startedAt > 0 &&
    blockTimestamp - startedAt > CHAINLINK_L2_SEQUENCER_GRACE_PERIOD_SEC;
}

function decodeQuote(
  { decimals, ...feed }: ChainlinkMarketFeedConfig,
  precision: string | undefined,
  data: string | undefined,
  blockTimestamp: number,
  readNowSec: number,
): ChainlinkMarketQuote | string {
  if (decodeUint256Word(precision) !== BigInt(decimals)) return "decimals-mismatch";
  if (!data || !ROUND_DATA.test(data)) return "malformed-round";
  // OCR2 deprecates answeredInRound. The current round and its observation clock are authoritative.
  const { invalidReason, answer, roundId, updatedAt } = parseChainlinkLatestRoundData(data);
  if (invalidReason || roundId === 0n) return invalidReason ?? "zero-round-id";
  const ageSec = Math.max(readNowSec, blockTimestamp) - updatedAt;
  if (ageSec < -CHAINLINK_MARKET_MAX_FUTURE_SKEW_SEC) return "future-round";
  // A missed short heartbeat can invalidate a round inside the primary voting window.
  if (ageSec > feed.heartbeatSec + CHAINLINK_MARKET_HEARTBEAT_GRACE_SEC) return "stale";
  const price = Number(answer) / 10 ** decimals;
  if (!Number.isFinite(price) || price <= 0) return "invalid-price";
  const mode = ageSec <= CHAINLINK_MARKET_FRESH_MAX_AGE_SEC ? "fresh" : "quiet";
  const upstreamKey = feed.chainId === "polygon" && feed.stablecoinId === "usdc-circle"
    ? CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY
    : `oracle:chainlink:${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
  return { ...feed, price, updatedAt, blockTimestamp, mode, upstreamKey };
}

export async function fetchChainlinkMarketPrices(
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  signal?: AbortSignal,
  nowSec?: number,
  feeds: readonly ChainlinkMarketFeedConfig[] = CHAINLINK_MARKET_FEEDS,
) {
  const byChain = new Map<string, ChainlinkMarketFeedConfig[]>();
  for (const feed of feeds) {
    const group = byChain.get(feed.chainId) ?? [];
    group.push(feed);
    byChain.set(feed.chainId, group);
  }

  const quotes = new Map<string, ChainlinkMarketQuote>();
  const rejectedCounts: Record<string, number> = {};
  const unavailableChains: string[] = [];
  const summary = {
    configuredFeeds: feeds.length,
    chainsQueried: 0,
    chainsSucceeded: 0,
    freshCount: 0,
    quietCount: 0,
    rejectedCounts,
    unavailableChains,
  };
  const reject = (reason: string, count = 1) => {
    rejectedCounts[reason] = (rejectedCounts[reason] ?? 0) + count;
  };

  await mapWithConcurrency([...byChain], 2, async ([chainId, group]) => {
    const unavailable = (reason: string) => {
      unavailableChains.push(chainId);
      reject(reason, group.length);
    };
    if (!chainRpcs?.has(chainId)) return unavailable("missing-rpc");
    const calls: EvmMulticall3Call[] = [
      { label: "block-timestamp", target: MULTICALL3_ADDRESS, callData: "0x0f28c97d" },
    ];
    const sequencer = CHAINLINK_L2_SEQUENCER_UPTIME_FEEDS[chainId];
    if (sequencer) calls.push({ label: "sequencer", target: sequencer, callData: LATEST_ROUND_DATA_SELECTOR });
    for (const { stablecoinId, proxyAddress: target } of group) {
      calls.push(
        { label: `${stablecoinId}:decimals`, target, callData: DECIMALS_SELECTOR },
        { label: `${stablecoinId}:round`, target, callData: LATEST_ROUND_DATA_SELECTOR },
      );
    }
    summary.chainsQueried++;
    const results = await fetchEvmMulticall3Aggregate3AtBlock(chainId, calls, "latest", {
      signal, chainRpcs, multicallBatchSize: calls.length,
    }).catch(() => null);
    throwIfAborted(signal);
    if (!results) return unavailable("rpc-failure");
    // Sample each chain at completion so queued reads cannot inherit the run's start time.
    const readNowSec = nowSec ?? Math.floor(Date.now() / 1000);
    let cursor = 0;
    const next = () => {
      const result = results[cursor++];
      return result?.success ? result.returnData : undefined;
    };
    const timestamp = decodeUint256Word(next());
    if (!timestamp) return unavailable("invalid-block");
    const blockTimestamp = Number(timestamp);
    if (blockTimestamp > readNowSec + CHAINLINK_MARKET_MAX_FUTURE_SKEW_SEC ||
        readNowSec - blockTimestamp > CHAINLINK_MARKET_BLOCK_MAX_AGE_SEC) return unavailable("block-skew");
    if (sequencer && !sequencerReady(next(), blockTimestamp)) return unavailable("sequencer-unavailable");

    summary.chainsSucceeded++;
    for (const feed of group) {
      const quote = decodeQuote(feed, next(), next(), blockTimestamp, readNowSec);
      if (typeof quote === "string") {
        reject(quote);
        continue;
      }
      quotes.set(feed.stablecoinId, quote);
      if (quote.mode === "fresh") summary.freshCount++;
      else summary.quietCount++;
    }
  }, { signal });
  return { quotes, summary };
}
