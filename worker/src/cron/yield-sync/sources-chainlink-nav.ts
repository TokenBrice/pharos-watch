import { DAY_SECONDS } from "@shared/lib/time-constants";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { throwIfAborted } from "../../lib/abort";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { chainlinkNavMaxOracleAgeSec } from "../../lib/chainlink-nav-freshness";
import { requireChainlinkLatestRoundData } from "../../lib/chainlink-round-data";
import { encodeUint256, GET_ROUND_DATA_SELECTOR } from "../../lib/evm-selectors";
import { logWorkerEvent } from "../../lib/structured-log";
import { chainlinkFeedCalls, parseChainlinkFeed } from "../reserve-adapters/chainlink-feed";
import { multicallResultOrNull } from "../reserve-adapters/erc4626";
import { fetchOnchainMulticall3, requireOnchainInput } from "../reserve-adapters/helpers";

interface ChainlinkNavYieldConfig {
  stablecoinId: string;
  /**
   * `business-day` feeds compare with the stored rate at least 7 days old.
   * `monthly-epoch` feeds move about once a month, so a 7-day window would read
   * 0% for three weeks and then a month's income in one; they compare the
   * latest settled round with the one before it.
   */
  cadence: "business-day" | "monthly-epoch";
  returnDenomination?: string;
  venueProtocol: string;
}

/** Chain, oracle address and age bound stay owned by each coin's `chainlink-nav` or `superstate-liquidity` reserve config. */
export const CHAINLINK_NAV_YIELD_CONFIGS: readonly ChainlinkNavYieldConfig[] = [
  { stablecoinId: "eutbl-spiko", cadence: "business-day", returnDenomination: "EUR", venueProtocol: "spiko" },
  { stablecoinId: "jaaa-janus-henderson-anemoy", cadence: "business-day", venueProtocol: "centrifuge" },
  { stablecoinId: "jtrsy-anemoy", cadence: "business-day", venueProtocol: "centrifuge" },
  { stablecoinId: "mf-one-midas", cadence: "business-day", venueProtocol: "midas-rwa" },
  { stablecoinId: "mglobal-midas-fasanara", cadence: "monthly-epoch", venueProtocol: "midas-rwa" },
  { stablecoinId: "mglo-midas-fasanara", cadence: "monthly-epoch", venueProtocol: "midas-rwa" },
  { stablecoinId: "tbill-openeden", cadence: "business-day", venueProtocol: "openeden-tbill" },
  { stablecoinId: "ustb-superstate", cadence: "business-day", venueProtocol: "invesco-ustb" },
  { stablecoinId: "ustbl-spiko", cadence: "business-day", venueProtocol: "spiko" },
];

/**
 * Operator-approved Chainlink NAV headline feeds (#2936, 2026-12-29).
 * Every enabled coin carries its matching business-day or monthly-epoch
 * `onchain:<id>` freshness entry in `shared/lib/yield-source-cadence.ts`.
 */
export const CHAINLINK_NAV_YIELD_ENABLED_IDS: ReadonlySet<string> = new Set([
  "eutbl-spiko",
  "jaaa-janus-henderson-anemoy",
  "jtrsy-anemoy",
  "mf-one-midas",
  "mglobal-midas-fasanara",
  "mglo-midas-fasanara",
  "tbill-openeden",
  "ustb-superstate",
  "ustbl-spiko",
]);

export interface ChainlinkNavRead {
  rate: number;
  sourceObservedAt: number;
  returnDenomination?: string;
  venueProtocol: string;
  /** Set for monthly feeds only: the settled round before the latest one. */
  previousEpoch?: { exchangeRate: number; recordedAt: number };
}

/**
 * The previous round's id is unknown until the latest one is read, so the batch
 * asks for all of them and keeps one request per chain.
 * shortcut: monthly feeds sat at rounds 9 and 10 in December 2026. Past round
 * 36 (early 2029) the read fails closed; raise this then.
 */
const MONTHLY_ROUND_WINDOW = 36;
const MONTHLY_EPOCH_MIN_SEC = 15 * DAY_SECONDS;
const MONTHLY_EPOCH_MAX_SEC = 45 * DAY_SECONDS;

function resolveFeed(config: ChainlinkNavYieldConfig) {
  const reserves = WORKER_TRACKED_META_BY_ID.get(config.stablecoinId)?.liveReservesConfig;
  if (reserves?.adapter !== "chainlink-nav" && reserves?.adapter !== "superstate-liquidity") {
    throw new Error("chainlink-nav: coin has no chainlink-nav or superstate-liquidity reserve config");
  }
  const params = reserves.adapter === "superstate-liquidity"
    ? parseLiveReserveAdapterParams("superstate-liquidity", reserves.params)
    : parseLiveReserveAdapterParams("chainlink-nav", reserves.params);
  return {
    config,
    chain: requireOnchainInput(reserves.inputs.primary, "chainlink-nav").chain,
    params,
  };
}

type Feed = ReturnType<typeof resolveFeed>;
type FeedCall = ReturnType<typeof chainlinkFeedCalls>[number];

function feedCalls({ config, params }: Feed): FeedCall[] {
  const rounds = config.cadence === "monthly-epoch" ? Array.from({ length: MONTHLY_ROUND_WINDOW }, (_, index) => ({
    label: `round-${index + 1}`,
    contract: params.oracleAddress,
    data: GET_ROUND_DATA_SELECTOR + encodeUint256(index + 1),
  })) : [];
  return [...chainlinkFeedCalls(params.oracleAddress), ...rounds];
}

function readFeed(
  { config, params }: Feed, results: Parameters<typeof parseChainlinkFeed>[0], nowSec: number,
): ChainlinkNavRead {
  const latest = parseChainlinkFeed(results, "chainlink-nav", nowSec, chainlinkNavMaxOracleAgeSec(params));
  const toRate = (answer: bigint) => Number(answer) / 10 ** latest.decimals;
  const read: ChainlinkNavRead = {
    rate: toRate(latest.answer),
    sourceObservedAt: latest.updatedAt,
    ...(config.returnDenomination ? { returnDenomination: config.returnDenomination } : {}),
    venueProtocol: config.venueProtocol,
  };
  if (config.cadence === "business-day") return read;

  const raw = multicallResultOrNull(results, `round-${latest.roundId - 1n}`);
  if (raw == null) throw new Error(`chainlink-nav: round before ${latest.roundId} is unavailable`);
  const previous = requireChainlinkLatestRoundData(raw, "chainlink-nav");
  const epochSec = latest.updatedAt - previous.updatedAt;
  if (previous.roundId !== latest.roundId - 1n || epochSec < MONTHLY_EPOCH_MIN_SEC || epochSec > MONTHLY_EPOCH_MAX_SEC) {
    throw new Error(`chainlink-nav: rounds are not one monthly epoch apart (${epochSec}s)`);
  }
  return { ...read, previousEpoch: { exchangeRate: toRate(previous.answer), recordedAt: previous.updatedAt } };
}

/** Reads every enabled NAV feed in one Multicall3 request per chain. An unusable feed is absent, never 0%. */
export async function fetchChainlinkNavReads(options: {
  nowSec: number;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  enabledIds?: ReadonlySet<string>;
  multicall?: typeof fetchOnchainMulticall3;
}): Promise<Map<string, ChainlinkNavRead>> {
  const { nowSec, enabledIds = CHAINLINK_NAV_YIELD_ENABLED_IDS, multicall = fetchOnchainMulticall3 } = options;
  const signal = options.signal ?? new AbortController().signal;
  const reads = new Map<string, ChainlinkNavRead>();
  // Match `fetchOnChainRates`: callers that omit both `chainRpcs` and a custom
  // `multicall` harness (offline tests or unconfigured environments) do not
  // attempt live public-RPC calls.
  if (!options.chainRpcs && !options.multicall) return reads;
  const warn = (scope: string, error: unknown) => logWorkerEvent({
    scope: "lib", job: "sync-yield-data", level: "warn", event: "chainlink-nav-yield-read-failed",
    message: `Chainlink NAV yield read failed for ${scope}`,
    metadata: { reason: error instanceof Error ? error.message : String(error) },
  });

  const byChain = new Map<string, Feed[]>();
  for (const config of CHAINLINK_NAV_YIELD_CONFIGS) {
    if (!enabledIds.has(config.stablecoinId)) continue;
    try {
      const feed = resolveFeed(config);
      byChain.set(feed.chain, [...byChain.get(feed.chain) ?? [], feed]);
    } catch (error) {
      warn(config.stablecoinId, error);
    }
  }

  for (const [chain, feeds] of byChain) {
    const prefix = ({ config }: Feed) => `${config.stablecoinId}:`;
    const pinned = feeds.find(({ params }) => params.rpcUrl)?.params;
    const results = await multicall({
      chain,
      signal,
      ctx: { chainRpcs: options.chainRpcs, nowSec },
      rpcUrl: pinned?.rpcUrl,
      fallbackRpcUrl: pinned?.fallbackRpcUrl,
      calls: feeds.flatMap((feed) => feedCalls(feed).map((call) => (
        { ...call, label: prefix(feed) + call.label, allowFailure: true }))),
    }).catch((error: unknown) => {
      throwIfAborted(options.signal);
      warn(chain, error);
      return null;
    });
    for (const feed of feeds) {
      const own = results?.filter(({ label }) => label.startsWith(prefix(feed)))
        .map((result) => ({ ...result, label: result.label.slice(prefix(feed).length) })) ?? null;
      try {
        reads.set(feed.config.stablecoinId, readFeed(feed, own, nowSec));
      } catch (error) {
        warn(feed.config.stablecoinId, error);
      }
    }
  }
  return reads;
}
