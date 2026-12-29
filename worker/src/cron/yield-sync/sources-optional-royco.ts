import { z } from "zod";
import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { numberValue as finiteNumber } from "@shared/lib/type-guards";
import { normalizeChainId } from "@shared/types/chain-identity";
import { throwIfAborted } from "../../lib/abort";
import { USER_AGENT } from "../../lib/constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { logWorkerEvent } from "../../lib/structured-log";
import type { YieldVariant } from "../../lib/yield-config/yield-config-registry";

/**
 * Untracked wrapper receipt tokens that Royco Dawn tranches can deposit directly.
 */
const ROYCO_DEPOSIT_WRAPPER_VARIANTS: Readonly<Record<string, YieldVariant>> = {
  "nusd-neutrl": {
    variantSymbol: "sNUSD",
    variantAddress: "0x08EFCC2F3e61185D0EA7F8830B3FEc9Bfa2EE313",
    variantChain: "ethereum",
    yieldSource: "Neutrl staking (sNUSD)",
    yieldType: "nav-appreciation",
  },
  "ftusd-flying-tulip": {
    variantSymbol: "sftUSD",
    variantAddress: "0xeb48218a4c35c814c7678cbcae88c6ee037f7625",
    variantChain: "ethereum",
    yieldSource: "Flying Tulip staking (sftUSD)",
    yieldType: "fee-sharing",
  },
  // USDh -> sUSDh (Hermetica staking wrapper — BTC funding rate yield)
  "usdh-hermetica": {
    variantSymbol: "sUSDh",
    variantChain: "stacks",
    variantProject: "hermetica-usdh",
    yieldSource: "Hermetica staking (sUSDh)",
    yieldType: "lending-opportunity",
  },
  // thUSD -> sthUSD (Theo staking ERC-4626 vault — delta-neutral gold carry yield)
  "thusd-theo": {
    variantSymbol: "sthUSD",
    variantAddress: "0xa808bc9775cb41c52c7842f8b50427fe7a770326",
    variantChain: "ethereum",
    yieldSource: "Theo staking (sthUSD)",
    yieldType: "lending-opportunity",
  },
};
import { buildTrackedYieldAssetIndex } from "./identity";
import { resolveVaultDepositToken } from "./optional-source-identity";
import { mapWithConcurrency } from "../../lib/concurrency";
import {
  createOptionalSourceBudget,
  OPTIONAL_PROTOCOL_API_BUDGET_MS,
  OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
} from "./optional-source-runtime";
import type { ResolvedYieldCandidate } from "./types";

import { buildTrancheCandidate } from "./optional-royco-model";

const RoycoTokenSchema = z.object({
  symbol: z.string().nullable().optional(),
  chainId: z.number().nullable().optional(),
  contractAddress: z.string().nullable().optional(),
});
const RoycoVaultSchema = z.object({
  address: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  apy: z.number().nullable().optional(),
  apy7d: z.number().nullable().optional(),
  apyInfo: z.object({
    duration: z.object({
      end: z.object({ blockTimestamp: z.number().nullable().optional() }).nullable().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
  tvl: z.object({ tokenAmountUsd: z.number().nullable().optional() }).nullable().optional(),
  depositToken: RoycoTokenSchema.nullable().optional(),
  shareToken: RoycoTokenSchema.nullable().optional(),
});
const RoycoRatioPairSchema = z.object({
  currentRatio: z.number().nullable().optional(),
  requiredRatio: z.number().nullable().optional(),
});
const RoycoMarketSchema = z.object({
  majorType: z.string().nullable().optional(),
  chainId: z.number().nullable().optional(),
  marketId: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  listingType: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  tvlUsd: z.number().nullable().optional(),
  coverage: RoycoRatioPairSchema.nullable().optional(),
  utilization: RoycoRatioPairSchema.nullable().optional(),
  drawdown: z.object({ ratio: z.number().nullable().optional() }).nullable().optional(),
  totalDrawdowns: z.number().nullable().optional(),
  juniorRedemptionDelay: z.number().nullable().optional(),
  seniorVault: RoycoVaultSchema.nullable().optional(),
  juniorVault: RoycoVaultSchema.nullable().optional(),
});
const RoycoExploreMarketSchema = z.object({
  majorType: z.string().nullable().optional(),
  chainId: z.number().nullable().optional(),
  marketId: z.string().nullable().optional(),
  listingType: z.string().nullable().optional(),
});
type RoycoExploreMarket = z.infer<typeof RoycoExploreMarketSchema>;
const RoycoExploreResponseSchema = z.object({
  data: z.array(z.unknown()).nullable().optional(),
  count: z.number().int().nonnegative().nullable().optional(),
});

const ROYCO_DAWN_EXPLORE_URL = "https://dawn.royco.org/api/v1/ecosystem/explore";
const ROYCO_DAWN_PAGE_SIZE = 100;
const ROYCO_DAWN_MIN_MARKET_TVL_USD = 100_000;
const ROYCO_DAWN_DETAIL_CONCURRENCY = getCronJobMeta("sync-yield-supplemental")!.maxConnections!;

function buildExploreBody(pageIndex: number): string {
  return JSON.stringify({
    page: {
      index: pageIndex,
      size: ROYCO_DAWN_PAGE_SIZE,
    },
    filters: [
      {
        id: "listingType",
        value: "verified",
        condition: "eq",
      },
    ],
    sorting: [
      {
        id: "totalTvl",
        desc: true,
      },
    ],
  });
}

export interface RoycoDawnSourceResult {
  candidates: ResolvedYieldCandidate[];
  /**
   * SRC-SUPP-2: true when the paginated walk ended early — a non-ok page
   * response or a thrown fetch. The caller must retain the previous snapshot
   * instead of replacing it with this partial list.
   */
  degraded: boolean;
}

export async function fetchRoycoDawnSources(signal?: AbortSignal): Promise<RoycoDawnSourceResult> {
  const budget = createOptionalSourceBudget("Royco Dawn sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  const trackedByAddress = buildTrackedYieldAssetIndex(
    WORKER_ACTIVE_STABLECOINS,
    ROYCO_DEPOSIT_WRAPPER_VARIANTS,
  );
  const observedAt = Math.floor(Date.now() / 1000);
  const results: ResolvedYieldCandidate[] = [];

  try {
    let pageIndex = 1;
    let expectedCount: number | null = null;
    while (!budget.budgetController.signal.aborted) {
      throwIfAborted(budget.budgetController.signal);
      const result = await fetchJsonWithRetry<unknown>(
        ROYCO_DAWN_EXPLORE_URL,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
          },
          body: buildExploreBody(pageIndex),
          signal: budget.signal,
        },
        0,
        { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
      );
      if (!result?.response.ok) return { candidates: results, degraded: true };

      const payload = RoycoExploreResponseSchema.safeParse(result.body);
      if (!payload.success) return { candidates: results, degraded: true };
      const body = payload.data;
      if (!Array.isArray(body.data)) return { candidates: results, degraded: true };
      const markets = body.data;
      if (body.count != null && expectedCount != null && body.count !== expectedCount) return { candidates: results, degraded: true };
      expectedCount ??= body.count ?? null;
      const seen = (pageIndex - 1) * ROYCO_DAWN_PAGE_SIZE + markets.length;
      const inconsistentCount = markets.length > ROYCO_DAWN_PAGE_SIZE || (expectedCount != null && (seen > expectedCount ||
        (markets.length < ROYCO_DAWN_PAGE_SIZE && seen < expectedCount)));
      if (markets.length === 0) return { candidates: results, degraded: inconsistentCount };

      const detailTargets: Array<{ discovery: RoycoExploreMarket; chain: string; marketId: string }> = [];
      for (const rawDiscovery of markets) {
        const parsedDiscovery = RoycoExploreMarketSchema.safeParse(rawDiscovery);
        if (!parsedDiscovery.success) continue;
        const discovery = parsedDiscovery.data;
        const chain = normalizeChainId(discovery.chainId);
        if (!chain || discovery.majorType !== "marketv2" || discovery.listingType !== "verified") continue;
        const marketId = discovery.marketId;
        if (!marketId?.trim()) return { candidates: results, degraded: true };
        detailTargets.push({ discovery, chain, marketId });
      }

      for (let offset = 0; offset < detailTargets.length; offset += ROYCO_DAWN_DETAIL_CONCURRENCY) {
        throwIfAborted(budget.budgetController.signal);
        const details = await mapWithConcurrency(
          detailTargets.slice(offset, offset + ROYCO_DAWN_DETAIL_CONCURRENCY),
          ROYCO_DAWN_DETAIL_CONCURRENCY,
          async ({ discovery, chain, marketId }) => {
            // The ecosystem snapshot mixes Day and Dawn and reports TVL in native NAV units.
            // Use it only for discovery; the detail endpoint preserves Dawn's USD/risk schema.
            const detail = await fetchJsonWithRetry<unknown>(
              `https://dawn.royco.org/api/v1/market/info/${discovery.chainId}/${encodeURIComponent(marketId)}`,
              { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: budget.signal },
              0,
              { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
            );
            return { discovery, chain, marketId, detail };
          },
          { signal: budget.signal },
        );

        for (const { discovery, chain, marketId, detail } of details) {
          if (!detail?.response.ok) return { candidates: results, degraded: true };
          const parsedDetail = RoycoMarketSchema.safeParse(detail.body);
          if (!parsedDetail.success) return { candidates: results, degraded: true };
          const market = parsedDetail.data;
          if (
            market.chainId !== discovery.chainId ||
            market.marketId?.toLowerCase() !== marketId.toLowerCase() ||
            market.majorType !== "marketv2"
          ) {
            return { candidates: results, degraded: true };
          }
          const marketTvlUsd = finiteNumber(market.tvlUsd);
          if (marketTvlUsd == null || marketTvlUsd < ROYCO_DAWN_MIN_MARKET_TVL_USD) continue;
          if (market.listingType !== "verified") continue;

          for (const side of ["senior", "junior"] as const) {
            const vault = (side === "senior" ? market.seniorVault : market.juniorVault) ?? null;
            if (!vault) continue;
            const trackedAsset = resolveVaultDepositToken(vault, chain, trackedByAddress);
            if (!trackedAsset) continue;
            const candidate = buildTrancheCandidate({
              side,
              market,
              vault,
              chain,
              trackedAsset,
              observedAt,
            });
            if (candidate) results.push(candidate);
          }
        }
      }

      if (inconsistentCount) return { candidates: results, degraded: true };
      pageIndex += 1;
      if (
        markets.length < ROYCO_DAWN_PAGE_SIZE ||
        (expectedCount != null && seen >= expectedCount)
      ) {
        break;
      }
    }

    throwIfAborted(budget.budgetController.signal);
    return { candidates: results, degraded: false };
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (budget.budgetController.signal.aborted) {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "royco-dawn-sources-budget-exhausted",
        job: "sync-yield-supplemental",
        provider: "royco-dawn",
        source: "yield-supplemental",
        message: "Royco Dawn sources budget exhausted; keeping partial results",
        metadata: { resultCount: results.length },
      });
    } else {
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "royco_dawn_sources_failed",
        job: "sync-yield-supplemental",
        provider: "royco-dawn",
        source: "yield-supplemental",
        message: "Royco Dawn supplemental yield sources failed",
        error,
      });
    }
    return { candidates: results, degraded: true };
  } finally {
    budget.cleanup();
  }
}
