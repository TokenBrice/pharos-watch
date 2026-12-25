"use client";

import { useMemo } from "react";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { formatCurrency } from "@shared/lib/format";

const NON_ADDITIVE_NOTE = "Non-additive across entities; not a custody share";

export interface EntityHubKpisProps {
  coinIds: readonly string[];
  variant?: "card" | "inline";
}

export function EntityHubKpis({ coinIds, variant = "card" }: EntityHubKpisProps) {
  const { data, isLoading, isError } = useStablecoins({ enabled: coinIds.length > 0 });

  const summary = useMemo(() => {
    const totalCount = coinIds.length;
    if (totalCount === 0 || !data?.peggedAssets) {
      return { totalUsd: null as number | null, knownCount: 0, totalCount };
    }
    const supplyById = new Map<string, number | null>();
    for (const asset of data.peggedAssets) {
      supplyById.set(asset.id, getCirculatingRawOrNull(asset));
    }
    let sum = 0;
    let knownCount = 0;
    for (const coinId of coinIds) {
      const value = supplyById.get(coinId) ?? null;
      if (value !== null && Number.isFinite(value)) {
        sum += value;
        knownCount += 1;
      }
    }
    return {
      totalUsd: knownCount > 0 ? sum : null,
      knownCount,
      totalCount,
    };
  }, [coinIds, data]);

  const isPending = coinIds.length > 0 && isLoading && !data;
  const hasError = coinIds.length > 0 && isError && !data;
  const isPartial =
    summary.knownCount > 0 && summary.knownCount < summary.totalCount;

  const valueNode = isPending ? (
    <span
      data-nosnippet
      className="inline-block h-6 w-20 animate-pulse rounded-sm bg-muted align-middle"
      aria-label="Loading combined supply of linked coins"
    />
  ) : summary.totalUsd !== null ? (
    formatCurrency(summary.totalUsd)
  ) : (
    "—"
  );

  if (variant === "inline") {
    return (
      <div
        className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
        title={NON_ADDITIVE_NOTE}
      >
        <dt className="pharos-label">Combined supply of linked coins</dt>
        <dd className="pharos-numeric text-sm font-semibold text-foreground">
          {valueNode}
          {isPartial ? (
            <span className="pharos-meta ml-1.5 font-normal">
              ({summary.knownCount}/{summary.totalCount} known)
            </span>
          ) : null}
          {hasError ? (
            <span className="pharos-meta ml-1.5 font-normal">Live supply unavailable</span>
          ) : null}
        </dd>
        <span className="pharos-meta">{NON_ADDITIVE_NOTE}</span>
      </div>
    );
  }

  return (
    <div className="pharos-inset px-3 py-2.5" title={NON_ADDITIVE_NOTE}>
      <dt className="pharos-label">Combined supply of linked coins</dt>
      <dd className="pharos-numeric mt-1 text-xl font-semibold text-foreground">
        {valueNode}
      </dd>
      <p className="pharos-meta mt-0.5">
        {hasError ? (
          "Live supply unavailable"
        ) : isPartial ? (
          <>
            <span className="pharos-numeric">{summary.knownCount}/{summary.totalCount} known</span>
            {" · "}
            {NON_ADDITIVE_NOTE}
          </>
        ) : (
          NON_ADDITIVE_NOTE
        )}
      </p>
    </div>
  );
}
