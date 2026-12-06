import { z } from "zod";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { sleepWithSignal } from "../../lib/abort";
import { cgHeaders, cgUrl } from "../../lib/coingecko";
import { USER_AGENT } from "../../lib/constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { CG_TICKERS_RATE_MS } from "../dex-liquidity/constants";
import {
  aggregateCgTickersByExchange,
  buildCgTickerExchangeSummaries,
  filterValidCgTickers,
} from "../dex-liquidity/coingecko-tickers-shared";
import type { CgTicker } from "../dex-liquidity/types";
import {
  DISCOVERY_STAGE_TIMEOUT_MS,
  type CrawlStageContext,
  toStagedPool,
} from "./staged-pool";

export interface CoinGeckoTickersStageDependencies {
  fetchJsonWithRetry: typeof fetchJsonWithRetry;
  sleepWithSignal: typeof sleepWithSignal;
}

const defaultCoinGeckoTickersStageDependencies: CoinGeckoTickersStageDependencies = {
  fetchJsonWithRetry,
  sleepWithSignal,
};

// filterValidCgTickers reads every ticker field fail-closed (volume, price,
// staleness, quote and exchange identity), so the page schema only asserts
// each element is a row-like object; a non-object row would otherwise throw
// inside the screener and fail the whole stage.
const CgTickerRowSchema = z.custom<CgTicker>((row) => row != null && typeof row === "object");
const CgTickersResponseSchema = z.object({
  tickers: z.array(CgTickerRowSchema).optional(),
});

/**
 * Hard per-response byte cap for the tickers payload. CoinGecko
 * serves at most 100 tickers per page and the heaviest tracked coin measures
 * ~76 KiB, so this keeps the run's largest variable-size provider body bounded
 * with several times' headroom. The shared reader rejects an over-cap declared
 * `Content-Length` before reading and streams with an abort otherwise, so a
 * mis-served body can neither be buffered into the isolate nor parsed.
 */
const CG_TICKERS_MAX_RESPONSE_BYTES = 512 * 1024;

interface CrawlCoinGeckoTickersStageOptions {
  cgApiKey: string | null;
  geckoId: string | undefined;
  symbol: string | undefined;
  shouldRun: boolean;
  context: CrawlStageContext;
  dependencies?: CoinGeckoTickersStageDependencies;
}

export async function crawlCoinGeckoTickersStage({
  cgApiKey,
  geckoId,
  symbol,
  shouldRun,
  context,
  dependencies = defaultCoinGeckoTickersStageDependencies,
}: CrawlCoinGeckoTickersStageOptions): Promise<void> {
  if (!shouldRun || context.timeExceeded() || !geckoId) {
    return;
  }

  try {
    const readObservedAt = Math.floor(Date.now() / 1000);
    const url = cgUrl(`/coins/${geckoId}/tickers?include_exchange_logo=false`, cgApiKey);
    const result = await dependencies.fetchJsonWithRetry<unknown>(url, {
      headers: cgHeaders({ "User-Agent": USER_AGENT }, cgApiKey),
      signal: context.buildStageSignal(DISCOVERY_STAGE_TIMEOUT_MS.cgTickers),
    }, 0, { timeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.cgTickers, maxResponseBytes: CG_TICKERS_MAX_RESPONSE_BYTES });
    const payload = result?.response.ok ? CgTickersResponseSchema.safeParse(result.body) : null;
    if (payload && !payload.success) {
      const issue = payload.error.issues[0];
      logWorkerEventArgs("handler", "warn", `[dex-discovery] cg_tickers malformed for ${context.stablecoinId}: ${issue?.path.join(".") || "root"}: ${issue?.message}`);
    }
    if (payload?.success) {
      const exchangeSummaries = buildCgTickerExchangeSummaries(
        aggregateCgTickersByExchange(filterValidCgTickers(payload.data.tickers ?? []), readObservedAt),
      );

      for (const summary of exchangeSummaries) {
        const poolId = `orderbook:${summary.exchangeId}:${context.stablecoinId}`.toLowerCase();
        if (context.hasKnownPool(poolId)) continue;

        const pool = toStagedPool(context, {
          poolId,
          source: "cg_tickers",
          chain: "orderbook",
          protocol: summary.exchangeId,
          dexId: summary.exchangeId,
          symbol: `${symbol ?? context.stablecoinId} / USD`,
          // Registry price record, consumed independently of pool admission.
          tvlUsd: null,
          volume24h: summary.volumeUsd,
          qualityMultiplier: null,
          poolType: null,
          feeTier: null,
          balanceRatio: null,
          isStable: null,
          baseToken: null,
          quoteToken: null,
          quoteSymbol: "USD",
          priceUsd: summary.priceUsd,
          lockedLiqPct: null,
          rawJson: null,
        });
        pool.refreshedAt = summary.observedAt ?? readObservedAt;
        context.addPool(pool);
      }
    }
  } catch (err) {
    if (context.signal?.aborted) throw err;
    logWorkerEventArgs("handler", "warn", `[dex-discovery] cg_tickers error for ${context.stablecoinId}`, err);
  } finally {
    await dependencies.sleepWithSignal(CG_TICKERS_RATE_MS, context.signal);
  }
}
