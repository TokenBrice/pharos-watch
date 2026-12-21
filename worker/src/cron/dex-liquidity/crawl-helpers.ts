import { logWorkerEvent, logWorkerEventArgs } from "../../lib/structured-log";
import { isBlockedDexId } from "../../lib/dex-cron-constants";
import { canonicalExitRouteScopedId, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { CURVE_CHAINS } from "./constants";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { throwIfAborted } from "../../lib/abort";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type { PagedTokenPoolsResult } from "../../lib/paged-token-pools";
import type { DexPriceObs, GtNewPool } from "./types";
import { buildPoolFingerprint } from "./pool-normalization";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import { createPoolPriceCoherenceAdmissionGate } from "./pool-price-coherence";
import { buildChainAddressKey } from "../../lib/dex-liquidity-token-resolution";

export type CrawlToken = {
  sourceChain: string;
  ourChain: string;
  address: string;
  stablecoinId: string;
};

/**
 * One GT-shaped provider pool. `TVolume` is the provider's 24h volume reading:
 * GeckoTerminal leaves an absent or unparseable reading `null` (DEC-19, never a
 * fresh 0); CoinGecko onchain resolves its own reading during admission.
 */
export type ParsedPool<TVolume extends number | null = number> = {
  dexId: string;
  poolAddress: string;
  tvlUsd: number;
  volume24hUsd: TVolume;
  baseTokenAddress: string;
  quoteTokenAddress: string;
  baseTokenPriceUsd: number;
  quoteTokenPriceUsd: number;
  /** Pair-ratio inputs for the pool-price coherence policy; `undefined` = field absent from the payload, `null` = present but unusable. */
  baseTokenPriceQuoteToken?: number | null;
  quoteTokenPriceBaseToken?: number | null;
  baseTokenPriceNativeCurrency?: number | null;
  quoteTokenPriceNativeCurrency?: number | null;
  createdAt: string | null;
  poolName: string;
};

export type BuildNewPoolArgs<TRawPool> = {
  rawPool: TRawPool;
  parsed: ParsedPool<number | null>;
  stablecoinId: string;
  chain: string;
  price: number;
  maturityDays: number;
};

export type CrawlTokenPoolsConfig<TRawPool, TNewPool extends GtNewPool> = {
  sourceLabel: string;
  tokens: CrawlToken[];
  chainAddressToId: Map<string, string>;
  knownPoolAddrs: Set<string>;
  protocolTvlCaps: Map<string, number>;
  newPools: Map<string, TNewPool[]>;
  priceObs: Map<string, DexPriceObs[]>;
  signal?: AbortSignal;
  references?: PriceValidationReferences;
  /** Minimum TVL (USD) required to consider a pool. Defaults to 10k. */
  minTvlUsd?: number;
  beforeRequest?: (ctx: {
    requestCount: number;
    totalTokens: number;
    startMs: number;
    signal?: AbortSignal;
  }) => Promise<boolean>;
  fetchPools: (
    tokenAddress: string,
    sourceChain: string,
    signal?: AbortSignal,
  ) => Promise<PagedTokenPoolsResult<TRawPool>>;
  /**
   * A crawl that could not read its provider's pages to a short page is not a
   * success: the status is derived from the run's own completeness claim.
   */
  onRequestResult?: (
    token: CrawlToken,
    status: "success" | "degraded" | "failure",
    pagination?: Pick<PagedTokenPoolsResult<TRawPool>, "complete" | "cappedAtMaxPages" | "failedAfterRows"> & { providerReturnedRows?: number },
  ) => void;
  parsePool: (rawPool: TRawPool, chain: string) => ParsedPool<number | null> | null;
  buildNewPool: (args: BuildNewPoolArgs<TRawPool>) => TNewPool;
};

export type CrawlTokenPoolsResult = { stoppedEarly: boolean };

const NATIVE_CURVE_API_CHAINS = new Set<string>(CURVE_CHAINS);

export function shouldSkipFallbackCurvePool(chain: string, dexId: string): boolean {
  return dexId.startsWith("curve") && NATIVE_CURVE_API_CHAINS.has(chain);
}


function resolveStablecoinSide(
  chain: string,
  stablecoinAddress: string,
  stablecoinId: string,
  baseTokenAddress: string,
  quoteTokenAddress: string,
  chainAddressToId: Map<string, string>,
): "base" | "quote" | null {
  const address = canonicalExitRouteScopedId(chain, stablecoinAddress);
  if (canonicalExitRouteScopedId(chain, baseTokenAddress) === address) return "base";
  if (canonicalExitRouteScopedId(chain, quoteTokenAddress) === address) return "quote";

  const baseId = chainAddressToId.get(buildChainAddressKey(chain, baseTokenAddress));
  if (baseId === stablecoinId) return "base";
  const quoteId = chainAddressToId.get(buildChainAddressKey(chain, quoteTokenAddress));
  if (quoteId === stablecoinId) return "quote";
  return null;
}

function toMaturityDays(createdAt: string | null, nowSec: number): number {
  if (!createdAt) return 0;
  const createdSec = new Date(createdAt).getTime() / 1000;
  return createdSec > 0 ? Math.floor((nowSec - createdSec) / DAY_SECONDS) : 0;
}

export async function crawlTokenPools<TRawPool, TNewPool extends GtNewPool>(
  config: CrawlTokenPoolsConfig<TRawPool, TNewPool>,
): Promise<CrawlTokenPoolsResult> {
  const nowSec = Date.now() / 1000;
  const startMs = Date.now();
  const minTvlUsd = config.minTvlUsd ?? 10_000;
  let requestCount = 0;
  const coherenceRejections = createPoolPriceCoherenceAdmissionGate("dex-liquidity", config.sourceLabel);
  let quarantinedPoolCount = 0;
  let quarantinedTvlUsd = 0;
  let stoppedEarly = false;
  for (const token of config.tokens) {
    throwIfAborted(config.signal);

    if (config.beforeRequest) {
      const shouldContinue = await config.beforeRequest({
        requestCount,
        totalTokens: config.tokens.length,
        startMs,
        signal: config.signal,
      });
      if (!shouldContinue) {
        stoppedEarly = true;
        break;
      }
    }
    requestCount++;

    try {
      // No upstream quote clock is exposed by these paged pool adapters.
      const observedAt = Math.floor(Date.now() / 1000);
      const page = await config.fetchPools(token.address, token.sourceChain, config.signal);
      // A row the parser rejects is an identity/value the run could not read,
      // not a policy-filtered pool: the page is not a completed census and may
      // neither certify emptiness nor suppress the next fallback provider
      // (R2/R6).
      let unparsedRowCount = 0;
      let providerReturnedRows = 0;
      for (const rawPool of page.rows) {
        let parsed: ParsedPool<number | null> | null = null;
        try {
          parsed = config.parsePool(rawPool, token.ourChain);
        } catch {
          unparsedRowCount++;
          continue;
        }
        if (!parsed || typeof parsed.dexId !== "string" || !parsed.dexId.trim() ||
          !Number.isFinite(parsed.tvlUsd) || parsed.tvlUsd < 0) {
          unparsedRowCount++;
          continue;
        }

        const side = resolveStablecoinSide(
          token.ourChain,
          token.address,
          token.stablecoinId,
          parsed.baseTokenAddress,
          parsed.quoteTokenAddress,
          config.chainAddressToId,
        );
        if (!side) continue;

        providerReturnedRows++;
        if (!parsed.tvlUsd || parsed.tvlUsd < minTvlUsd || parsed.tvlUsd > 1e12) continue;
        if (isBlockedDexId(parsed.dexId)) continue;

        if (shouldSkipFallbackCurvePool(token.ourChain, parsed.dexId)) {
          continue;
        }

        if (!coherenceRejections.admits(side, parsed)) continue;

        const price = side === "base" ? parsed.baseTokenPriceUsd : parsed.quoteTokenPriceUsd;
        const hasUsablePrice = Number.isFinite(price) && price > 0;
        if (hasUsablePrice && !isPlausibleDexObservationPrice(token.stablecoinId, price, config.references)) {
          continue;
        }

        const protoCap = config.protocolTvlCaps.get(normalizeProtocol(parsed.dexId));
        if (protoCap != null && Number.isFinite(protoCap) && protoCap > 0 && parsed.tvlUsd > protoCap) {
          quarantinedPoolCount++;
          quarantinedTvlUsd += parsed.tvlUsd;
          continue;
        }

        if (hasUsablePrice && parsed.tvlUsd >= DEX_PRICE_OBSERVATION_MIN_TVL_USD) {
          const obs = config.priceObs.get(token.stablecoinId) ?? [];
          obs.push({ price, observedAt, tvl: parsed.tvlUsd, chain: token.ourChain, protocol: parsed.dexId });
          config.priceObs.set(token.stablecoinId, obs);
        }

        const poolKey = canonicalExitRouteScopedKey(token.ourChain, parsed.poolAddress);
        const fpKey = buildPoolFingerprint(token.ourChain, parsed.dexId, [
          parsed.baseTokenAddress,
          parsed.quoteTokenAddress,
        ]);
        if (config.knownPoolAddrs.has(poolKey) || (fpKey != null && config.knownPoolAddrs.has(fpKey))) {
          continue;
        }

        if (parsed.volume24hUsd != null && parsed.tvlUsd > 0 && parsed.volume24hUsd / parsed.tvlUsd > 50) {
          continue;
        }

        const maturityDays = toMaturityDays(parsed.createdAt, nowSec);

        const poolList = config.newPools.get(token.stablecoinId) ?? [];
        const newPool = config.buildNewPool({
          rawPool,
          parsed,
          stablecoinId: token.stablecoinId,
          chain: token.ourChain,
          price,
          maturityDays,
        });
        newPool.priceObservedAt = observedAt;
        poolList.push(newPool);
        config.newPools.set(token.stablecoinId, poolList);
      }
      config.onRequestResult?.(
        token,
        page.complete && unparsedRowCount === 0 ? "success" : "degraded",
        { ...page, providerReturnedRows },
      );
    } catch (err) {
      if (config.signal?.aborted) throw err;
      config.onRequestResult?.(token, "failure");
      logWorkerEventArgs("handler", "warn",
        `[dex-liquidity] ${config.sourceLabel} pool crawl error for ${token.ourChain}:${token.address}:`,
        err,
      );
    }
  }

  coherenceRejections.flush();
  if (quarantinedPoolCount > 0) {
    logWorkerEvent({
      scope: "handler", level: "warn", event: "dex-liquidity-source-quarantine",
      message: "Oversized fallback pool TVL quarantined without scaling",
      job: "sync-dex-liquidity", source: config.sourceLabel,
      metadata: {
        reason: "fallback-pool-tvl-exceeds-protocol",
        poolCount: quarantinedPoolCount,
        tvlUsd: quarantinedTvlUsd,
      },
    });
  }

  return { stoppedEarly };
}
