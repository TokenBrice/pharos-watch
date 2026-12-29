"use client";

import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";
import type { ChainsResponse } from "@shared/types/chains";
import type { DependencyGraphResponse } from "@shared/types/dependency-graph";
import type { PublicStatusHistoryResponse, PublicStatusHistoryWindow } from "@shared/types/status/public-health";
import {
  type DexLiquidityHistoryPoint,
} from "@shared/types/dex-liquidity-history";
import {
  type DigestArchiveResponse,
  type DigestSnapshotResponse,
} from "@shared/types/digest";
import {
  type ReportCardsV9CurrentResponse,
} from "@shared/types/report-cards-v9-current";
import {
  type SafetyScoreHistoryV2Response,
} from "@shared/types/safety-score-history";
import {
  type StabilityContributor,
} from "@shared/types/stability";
import {
  type StressSignalDetailResponse,
} from "@shared/types/stress";
import {
  type YieldAdapterManifestResponse,
  type YieldHistoryResponse,
} from "@shared/types/yield";
import type { YieldRankingsSummaryResponse } from "@shared/types/yield-summary";
import type { DexLiquidityMap } from "@shared/types/dex-liquidity";
import type { PegSummaryResponse } from "@shared/types/peg";
import type { RedemptionBackstopCoinResponse } from "@shared/types/redemption";
import type { YieldRankingsCoinResponse } from "@shared/types/yield";
import type { ReportCardsV9TableResponse, ReportCardsV9DetailResponse } from "@shared/types/report-cards-v9-projections";
import {
  createApiQueryFn,
  createApiPollingQueryOptions,
  createApiPollingQueryOptionsWithMeta,
  createStaticQueryOptions,
  createPollingQueryOptions,
  type ApiQueryOptions,
  type ApiQueryWithMetaResult,
  type PollingQueryControlOptions,
  unwrapApiQueryWithMetaResult,
} from "./use-api-query";
import { CHAINS_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/chains";
import { DIGEST_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/digest";
import { HEALTH_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/health";
import { LIQUIDITY_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/liquidity";
import { REDEMPTION_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/redemption";
import { SAFETY_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/safety";
import {
  STABILITY_INDEX_DETAIL_QUERY_DESCRIPTOR,
  STABILITY_INDEX_FULL_HISTORY_QUERY_DESCRIPTOR,
} from "@/lib/api-query-domains/stability-detail";
import { SUPPLY_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/supply";
import { YIELD_API_QUERY_DESCRIPTORS } from "@/lib/api-query-domains/yield";
import type { FrontendApiQueryDescriptor, FrontendStaticApiQueryDescriptor } from "@/lib/api-query-contract";
import { apiFetchWithMeta, type ApiMeta } from "@/lib/api";

export type { StabilityContributor };

export type QueryControlOverrides = PollingQueryControlOptions & Pick<ApiQueryOptions<unknown>, "fetchInit">;
export type V9QueryControlOverrides = Omit<QueryControlOverrides, "keepPreviousData">;

type QueryWithMetaEnvelope<T> = { data: T; meta: ApiMeta | null };

export type PlainApiQueryOptions<T> = UseQueryOptions<T, Error, T, readonly unknown[]>;
export type MetaApiQueryOptions<T> = UseQueryOptions<
  QueryWithMetaEnvelope<T>,
  Error,
  QueryWithMetaEnvelope<T>,
  readonly unknown[]
>;
type RegisteredApiQueryOptions<T> = PlainApiQueryOptions<T> | MetaApiQueryOptions<T>;
type RegisteredApiQueryResult<T, TMode extends FrontendApiQueryDescriptor<T>["responseMode"]> =
  TMode extends "meta" ? ApiQueryWithMetaResult<T> : UseQueryResult<T, Error>;

/**
 * @deprecated `createRegisteredApiPollingQueryOptions` is now overloaded by response mode.
 * Kept solely as a compatibility shim for sibling-owned `src/app/stablecoin/[id]/client.tsx`.
 */
export function asMetaQueryOptions<T>(options: RegisteredApiQueryOptions<T>): MetaApiQueryOptions<T> {
  return options as MetaApiQueryOptions<T>;
}

export function useRegisteredApiQuery<T>(
  descriptor: FrontendApiQueryDescriptor<T, "plain">,
  overrides?: QueryControlOverrides,
): UseQueryResult<T, Error>;
export function useRegisteredApiQuery<T>(
  descriptor: FrontendApiQueryDescriptor<T, "meta">,
  overrides?: QueryControlOverrides,
): ApiQueryWithMetaResult<T>;
export function useRegisteredApiQuery<T>(
  descriptor: FrontendApiQueryDescriptor<T>,
  overrides?: QueryControlOverrides,
): UseQueryResult<T, Error> | ApiQueryWithMetaResult<T> {
  const options = createRegisteredApiPollingQueryOptions(descriptor, overrides);
  const query = useQuery<unknown, Error>(options as UseQueryOptions<unknown, Error, unknown, readonly unknown[]>);
  return descriptor.responseMode === "meta"
    ? unwrapApiQueryWithMetaResult(query as UseQueryResult<QueryWithMetaEnvelope<T>, Error>)
    : (query as UseQueryResult<T, Error>);
}

function bindRegisteredApiQuery<T, TMode extends FrontendApiQueryDescriptor<T>["responseMode"]>(
  descriptor: FrontendApiQueryDescriptor<T, TMode>,
): () => RegisteredApiQueryResult<T, TMode>;
function bindRegisteredApiQuery<T, TMode extends FrontendApiQueryDescriptor<T>["responseMode"]>(
  descriptor: FrontendApiQueryDescriptor<T, TMode>,
  defaults: QueryControlOverrides | undefined,
): (overrides?: QueryControlOverrides) => RegisteredApiQueryResult<T, TMode>;
function bindRegisteredApiQuery<T, TMode extends FrontendApiQueryDescriptor<T>["responseMode"]>(
  descriptor: FrontendApiQueryDescriptor<T, TMode>,
  defaults?: QueryControlOverrides,
) {
  const useQueryDescriptor = useRegisteredApiQuery as (
    descriptor: FrontendApiQueryDescriptor<T, TMode>,
    overrides?: QueryControlOverrides,
  ) => RegisteredApiQueryResult<T, TMode>;
  return function useBoundRegisteredApiQuery(overrides?: QueryControlOverrides) {
    return useQueryDescriptor(descriptor, { ...defaults, ...overrides });
  };
}

/**
 * Response-mode-overloaded query options builder for registered polling descriptors.
 */
export function createRegisteredApiPollingQueryOptions<T>(
  descriptor: FrontendApiQueryDescriptor<T, "meta">,
  overrides?: QueryControlOverrides,
): MetaApiQueryOptions<T>;
export function createRegisteredApiPollingQueryOptions<T>(
  descriptor: FrontendApiQueryDescriptor<T, "plain">,
  overrides?: QueryControlOverrides,
): PlainApiQueryOptions<T>;
export function createRegisteredApiPollingQueryOptions<T>(
  descriptor: FrontendApiQueryDescriptor<T>,
  overrides?: QueryControlOverrides,
): RegisteredApiQueryOptions<T>;
export function createRegisteredApiPollingQueryOptions<T>(
  descriptor: FrontendApiQueryDescriptor<T>,
  overrides?: QueryControlOverrides,
): RegisteredApiQueryOptions<T> {
  if (descriptor.responseMode === "meta") {
    const options = createApiPollingQueryOptionsWithMeta<T>(descriptor.queryKey, descriptor.path, descriptor.producerIntervalMs, {
      ...overrides,
      schema: descriptor.schema,
    });
    if (descriptor.reconcileMeta) {
      const reconcile = descriptor.reconcileMeta;
      options.structuralSharing = (previous, incoming) => reconcile(
        previous as QueryWithMetaEnvelope<T> | undefined,
        incoming as QueryWithMetaEnvelope<T>,
      );
    }
    return options;
  }
  return createApiPollingQueryOptions<T>(descriptor.queryKey, descriptor.path, descriptor.producerIntervalMs, {
    ...overrides,
    schema: descriptor.schema,
  });
}

function createRegisteredStaticQueryOptions<T>(
  descriptor: FrontendStaticApiQueryDescriptor<T>,
  opts?: {
    enabled?: boolean;
    retry?: number | boolean;
    retryDelay?: (attempt: number) => number;
    staleTime?: number;
  },
) {
  return createStaticQueryOptions(descriptor.queryKey, createApiQueryFn<T>(descriptor.path, descriptor.schema), opts);
}

export { useHomepageSnapshot, useStabilityIndex } from "./use-shell-queries";
export const useHomepageHistory = bindRegisteredApiQuery(SUPPLY_API_QUERY_DESCRIPTORS.homepageHistory);
export const useChains = bindRegisteredApiQuery(CHAINS_API_QUERY_DESCRIPTORS.chains);
export function useChainDetail(chainId: string) {
  return useRegisteredApiQuery<ChainsResponse>(CHAINS_API_QUERY_DESCRIPTORS.chainsDetail(chainId));
}
export const useDexLiquidity = bindRegisteredApiQuery(LIQUIDITY_API_QUERY_DESCRIPTORS.dexLiquidity, undefined);
export const useDexLiquidityTable = bindRegisteredApiQuery(LIQUIDITY_API_QUERY_DESCRIPTORS.dexLiquidityTable, undefined);

/** Keep map-shaped detail selectors while validating the scoped wire envelope first. */
export function useDexLiquidityCoin(stablecoinId: string, overrides?: QueryControlOverrides): ApiQueryWithMetaResult<DexLiquidityMap> {
  return useRegisteredApiQuery<DexLiquidityMap>(
    LIQUIDITY_API_QUERY_DESCRIPTORS.dexLiquidityCoin(stablecoinId), overrides,
  );
}

export function useRedemptionBackstopCoin(stablecoinId: string, overrides?: QueryControlOverrides) {
  return useRegisteredApiQuery<RedemptionBackstopCoinResponse>(
    REDEMPTION_API_QUERY_DESCRIPTORS.redemptionBackstopCoin(stablecoinId), overrides,
  );
}

export function useYieldRankingsCoin(stablecoinId: string, overrides?: QueryControlOverrides) {
  return useRegisteredApiQuery<YieldRankingsCoinResponse>(
    YIELD_API_QUERY_DESCRIPTORS.yieldRankingsCoin(stablecoinId), overrides,
  );
}

export function useDexLiquidityHistory(stablecoinId: string, days?: number) {
  return useRegisteredApiQuery<DexLiquidityHistoryPoint[]>(
    LIQUIDITY_API_QUERY_DESCRIPTORS.dexLiquidityHistory(stablecoinId, days),
  );
}

/**
 * Read every page of the complete archive so whole-archive aggregates are not
 * silently capped at the default page. The server's cursor refuses to continue
 * if the archive changes mid-traversal, so the merged set is one generation.
 */
export async function fetchCompleteDigestArchive(
  signal?: AbortSignal,
): Promise<{ data: DigestArchiveResponse; meta: ApiMeta | null }> {
  const descriptor = DIGEST_API_QUERY_DESCRIPTORS.digestArchive;
  const digests: DigestArchiveResponse["digests"] = [];
  let meta: ApiMeta | null = null;
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (;;) {
    const path: string = `${descriptor.path}${cursor == null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
    const page: { data: DigestArchiveResponse; meta: ApiMeta | null } = await apiFetchWithMeta<DigestArchiveResponse>(
      path,
      descriptor.schema,
      { signal },
      undefined,
      { bootstrapQueryKey: descriptor.queryKey },
    );
    meta ??= page.meta;
    digests.push(...page.data.digests);
    const nextCursor: string | null = page.data.pagination?.nextCursor ?? null;
    if (nextCursor == null) return { data: { digests }, meta };
    if (seenCursors.has(nextCursor)) throw new Error("Digest archive pagination cursor repeated");
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

export function useDigestArchive(overrides?: QueryControlOverrides): ApiQueryWithMetaResult<DigestArchiveResponse> {
  const descriptor = DIGEST_API_QUERY_DESCRIPTORS.digestArchive;
  const query = useQuery(createPollingQueryOptions(
    descriptor.queryKey,
    ({ signal }) => fetchCompleteDigestArchive(signal),
    descriptor.producerIntervalMs,
    overrides,
  ));
  return unwrapApiQueryWithMetaResult(query);
}

export const useDigestPromo = bindRegisteredApiQuery(DIGEST_API_QUERY_DESCRIPTORS.digestPromo);

// Digest snapshots are immutable by date — static cache, no polling needed
export function useDigestSnapshot(date: string): UseQueryResult<DigestSnapshotResponse, Error> {
  return useQuery<DigestSnapshotResponse, Error>(
    createRegisteredStaticQueryOptions(DIGEST_API_QUERY_DESCRIPTORS.digestSnapshot(date), {
      enabled: !!date,
      retry: 1,
    }),
  );
}
// Public health is a 15-minute cron snapshot; the registered descriptor derives
// the 15-minute staleTime and 30-minute refetchInterval for this hook.
export const useHealth = bindRegisteredApiQuery(HEALTH_API_QUERY_DESCRIPTORS.health, { retry: 1 });
export function usePublicStatusHistory(
  window: PublicStatusHistoryWindow,
): UseQueryResult<PublicStatusHistoryResponse, Error> {
  return useRegisteredApiQuery<PublicStatusHistoryResponse>(
    HEALTH_API_QUERY_DESCRIPTORS.publicStatusHistory(window),
    { retry: 1 },
  );
}
export const usePegSummary = bindRegisteredApiQuery(SAFETY_API_QUERY_DESCRIPTORS.pegSummary, undefined);

export function usePegSummaryCoin(stablecoinId: string, overrides?: QueryControlOverrides) {
  return useRegisteredApiQuery<PegSummaryResponse>(
    SAFETY_API_QUERY_DESCRIPTORS.pegSummaryCoin(stablecoinId),
    { enabled: !!stablecoinId, ...overrides },
  );
}

export function useReportCardsV9Table(overrides?: V9QueryControlOverrides) {
  return useRegisteredApiQuery<ReportCardsV9TableResponse>(SAFETY_API_QUERY_DESCRIPTORS.reportCardsV9Table, {
    ...overrides, keepPreviousData: false,
  });
}

export function useReportCardsV9Detail(stablecoinId: string, overrides?: V9QueryControlOverrides) {
  return useRegisteredApiQuery<ReportCardsV9DetailResponse>(SAFETY_API_QUERY_DESCRIPTORS.reportCardsV9Detail(stablecoinId), {
    ...overrides, keepPreviousData: false,
  });
}

/** Canonical V9 query. Its model-specific key and disabled previous-data
 * retention prevent an earlier-policy payload from surviving a refetch. */
export function useReportCardsV9(overrides?: V9QueryControlOverrides) {
  return useRegisteredApiQuery<ReportCardsV9CurrentResponse>(SAFETY_API_QUERY_DESCRIPTORS.reportCardsV9, {
    ...overrides,
    keepPreviousData: false,
  });
}

/** Poll the accepted graph on the V9 publication cadence, without full evaluator internals. */
export function useDependencyGraph(overrides?: V9QueryControlOverrides) {
  return useRegisteredApiQuery<DependencyGraphResponse>(SAFETY_API_QUERY_DESCRIPTORS.dependencyGraph, {
    ...overrides,
    keepPreviousData: false,
  });
}

/** Free-lane grades, off until the caller enables them (the `/api/` wallet check). */
export const useSafetyGrades = bindRegisteredApiQuery(SAFETY_API_QUERY_DESCRIPTORS.safetyGrades, {
  enabled: false,
});

export const useDepegResolver = bindRegisteredApiQuery(SAFETY_API_QUERY_DESCRIPTORS.depegResolver, {
  keepPreviousData: true,
});
export const useDepegResolverReview = bindRegisteredApiQuery(SAFETY_API_QUERY_DESCRIPTORS.depegResolverReview, {
  keepPreviousData: true,
});
export const useRedemptionBackstops = bindRegisteredApiQuery(REDEMPTION_API_QUERY_DESCRIPTORS.redemptionBackstops, undefined);

export function useSafetyScoreHistoryV2(stablecoinId: string, days = 3650) {
  return useRegisteredApiQuery<SafetyScoreHistoryV2Response>(
    SAFETY_API_QUERY_DESCRIPTORS.safetyScoreHistoryV2(stablecoinId, days),
    { enabled: !!stablecoinId },
  );
}

export const useStablecoinCharts = bindRegisteredApiQuery(SUPPLY_API_QUERY_DESCRIPTORS.stablecoinCharts);
export const useNonUsdShare = bindRegisteredApiQuery(SUPPLY_API_QUERY_DESCRIPTORS.nonUsdShare);
export const useStabilityIndexDetail = bindRegisteredApiQuery(STABILITY_INDEX_DETAIL_QUERY_DESCRIPTOR);
export const useStabilityIndexFullHistory = bindRegisteredApiQuery(
  STABILITY_INDEX_FULL_HISTORY_QUERY_DESCRIPTOR,
  undefined,
);

// Public /pharoswatchbot telemetry contract. Keep rendered fields and
// docs/telegram-alerts.md in sync with worker/src/telegram/webhook/telegram-pulse.ts.
export const useTelegramPulse = bindRegisteredApiQuery(HEALTH_API_QUERY_DESCRIPTORS.telegramPulse);
export const useUsdsStatus = bindRegisteredApiQuery(HEALTH_API_QUERY_DESCRIPTORS.usdsStatus);

export function useYieldHistory(
  stablecoinId: string,
  options?: {
    days?: number;
    mode?: "best" | "source";
    sourceKey?: string | null;
    enabled?: boolean;
  },
) {
  const days = options?.days ?? 90;
  const mode = options?.sourceKey ? "source" : (options?.mode ?? "best");
  const sourceKey = options?.sourceKey ?? null;
  return useRegisteredApiQuery<YieldHistoryResponse>(
    YIELD_API_QUERY_DESCRIPTORS.yieldHistory(stablecoinId, days, mode, sourceKey),
    { enabled: options?.enabled ?? !!stablecoinId },
  );
}

export const useYieldRankings = bindRegisteredApiQuery(YIELD_API_QUERY_DESCRIPTORS.yieldRankings, undefined);

export const useYieldRankingsSummary: (
  overrides?: QueryControlOverrides,
) => ApiQueryWithMetaResult<YieldRankingsSummaryResponse> =
  bindRegisteredApiQuery(YIELD_API_QUERY_DESCRIPTORS.yieldRankingsSummary, {
    keepPreviousData: true,
  });

export function useYieldAdapterManifest() {
  return useQuery<YieldAdapterManifestResponse, Error>(
    createRegisteredStaticQueryOptions(YIELD_API_QUERY_DESCRIPTORS.yieldAdapterManifest, { retry: 1 }),
  );
}

export const useStressSignals = bindRegisteredApiQuery(SAFETY_API_QUERY_DESCRIPTORS.stressSignals, undefined);

export function useStressSignalDetail(stablecoinId: string, days?: number, overrides?: QueryControlOverrides) {
  return useRegisteredApiQuery<StressSignalDetailResponse>(
    SAFETY_API_QUERY_DESCRIPTORS.stressSignalDetail(stablecoinId, days),
    { enabled: !!stablecoinId, ...overrides },
  );
}
