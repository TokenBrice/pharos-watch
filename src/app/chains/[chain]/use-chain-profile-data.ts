"use client";

import { useMemo } from "react";
import { useChainDetail } from "@/hooks/api-hooks";

export function useChainProfileData(chainId: string) {
  const chainsQuery = useChainDetail(chainId);

  const chain = useMemo(() => {
    if (!chainsQuery.data?.chains) return null;
    return chainsQuery.data.chains.find((candidate) => candidate.id === chainId) ?? null;
  }, [chainId, chainsQuery.data]);

  const detail = chainsQuery.data?.chainDetail;
  const supplyCoverage = chainsQuery.data?.supplyCoverage;
  const supplyUnavailable = !chain && Boolean(supplyCoverage?.chainIdsWithUnavailableObservations.includes(chainId));
  const canConfirmMissingChain = Boolean(chainsQuery.data?.chains) && chainsQuery.error == null && !supplyUnavailable;

  return {
    chain,
    // The Worker detail payload is authoritative; do not re-aggregate the
    // stablecoins endpoint or reconcile two independently refreshed snapshots.
    coins: detail?.coins ?? [],
    totalUsd: detail != null && Number.isFinite(detail.totalUsd) && detail.totalUsd >= 0 ? detail.totalUsd : null,
    canConfirmMissingChain,
    supplyCoverage,
    supplyUnavailable,
    hasAnyData: Boolean(chain) || chainsQuery.dataUpdatedAt > 0,
    isInitialLoading: chainsQuery.isLoading && !chainsQuery.data,
    routeError: chainsQuery.error ?? null,
    chainsQuery,
    refetchAll: chainsQuery.refetch,
  };
}
