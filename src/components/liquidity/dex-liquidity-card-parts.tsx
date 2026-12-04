"use client";

import { useMemo, useState } from "react";
import { AreaChart, Area, XAxis, YAxis, Tooltip } from "recharts";
import { ChartSkeleton } from "@/components/chart-skeleton";
import { buildBreakdownEntries, BreakdownBar, BreakdownLegend } from "@/components/liquidity/liquidity-breakdown";
import { useDexLiquidityHistory } from "@/hooks/api-hooks";
import { useChartContainerReady } from "@/hooks/use-chart-container-ready";
import { ChartAreaGradient, useNiceValueAxis } from "@/components/chart-primitives/axes";
import { formatAddress, formatCurrency, formatChartDate, formatChartPercent, formatPercentFromRatio, formatUsdPriceAdaptive } from "@shared/lib/format";
import { isDexExitPayoutConversion } from "@shared/lib/exit-route-output";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { CHART_BLUE } from "@/lib/chart-colors";
import { CHART_AXIS_TICK, RECHARTS_TOOLTIP_STYLES } from "@/lib/chart-theme";
import {
  PROTOCOL_COLORS,
  EXTRA_COLORS,
  chainColorClass,
  chainLogo,
  protocolLogo,
  prettifyProtocol,
  normalizeChain,
} from "@/lib/dex-display-constants";
import { getDurabilityColor, getDurabilityBgColor } from "@/lib/severity-colors";
import { BalanceBar } from "@/components/liquidity/balance-bar";
import {
  formatFeeTierLabel,
  getPoolVariantLabel,
  formatBalanceDetails,
  type PermanentLiquidityPool,
} from "@/components/liquidity/dex-liquidity-card-model";
import { TableBody, TableCell, TableFrame, TableHead, TableHeader, TableRow } from "@/components/table";
import type { DexLiquidityPool, DexLiquidityData } from "@shared/types/dex-liquidity";
import { LIQUIDITY_SCORE_WEIGHTS } from "@shared/lib/liquidity-score-weights";
import { getDexDurabilityStyle, getPoolOrganicFractionTier, QUALITY_TIER_3_CLASSES } from "@shared/lib/classification";

export function PoolSourceLabel({
  count,
  tvl,
  priceSources,
}: {
  count: number;
  tvl: number | null;
  priceSources: Array<{ protocol: string }> | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const protocols =
    priceSources && priceSources.length > 0
      ? [...new Set(priceSources.map((s) => prettifyProtocol(s.protocol)))]
      : null;
  const summary = `from ${count} price ${count === 1 ? "source" : "sources"}`;
  const tvlSuffix = tvl != null ? ` (${formatCurrency(tvl)} TVL)` : "";

  if (!protocols || protocols.length <= 5) {
    const protocolLabel = protocols ? protocols.join(" / ") : "DEX";
    return (
      <span className="text-xs text-muted-foreground">
        from {count} {protocolLabel} price {count === 1 ? "source" : "sources"}
        {tvlSuffix}
      </span>
    );
  }

  return (
    <span className="text-xs text-muted-foreground">
      {summary}
      {tvlSuffix}{" "}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="pharos-focus-ring rounded-sm text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
      >
        {expanded ? "hide sources" : "show all"}
      </button>
      {expanded && <span className="mt-1 block leading-relaxed">{protocols.join(" / ")}</span>}
    </span>
  );
}

type BreakdownSectionEntries = ReturnType<typeof buildBreakdownEntries>["entries"];
type BreakdownLegendValueFormatter = Parameters<typeof BreakdownLegend>[0]["valueFormatter"];

function BreakdownSection({
  title,
  entries,
  total,
  legendLogoClassName,
  legendValueFormatter,
}: {
  title: string;
  entries: BreakdownSectionEntries;
  total: number;
  legendLogoClassName?: string;
  legendValueFormatter: BreakdownLegendValueFormatter;
}) {
  return (
    <div className="space-y-2">
      <p className="pharos-label">{title}</p>
      <BreakdownBar
        entries={entries}
        total={total}
        minPercent={1}
        className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
        titleFormatter={(entry, percent) => `${entry.label}: ${formatCurrency(entry.value)} (${percent.toFixed(0)}%)`}
      />
      <BreakdownLegend
        entries={entries}
        total={total}
        minPercent={1}
        variant="inline"
        className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
        itemClassName="flex items-center gap-1.5"
        markerClassName="h-2.5 w-2.5"
        logoClassName={legendLogoClassName}
        logoSize={14}
        valueFormatter={legendValueFormatter}
        nameClassName="text-xs text-muted-foreground"
        valueClassName="text-xs text-muted-foreground"
      />
    </div>
  );
}

export function ProtocolBar({ protocolTvl }: { protocolTvl: Record<string, number> }) {
  const { entries, total } = buildBreakdownEntries(protocolTvl, {
    labelForKey: prettifyProtocol,
    colorForKey: (protocol, index) => PROTOCOL_COLORS[protocol] ?? EXTRA_COLORS[index % EXTRA_COLORS.length],
    logoForKey: protocolLogo,
  });
  if (total === 0) return null;

  return (
    <BreakdownSection
      title="Protocol breakdown"
      entries={entries}
      total={total}
      legendValueFormatter={(_, percent) => `${percent.toFixed(0)}%`}
    />
  );
}

export function ChainBar({ chainTvl }: { chainTvl: Record<string, number> }) {
  const { entries, total } = buildBreakdownEntries(chainTvl, {
    labelForKey: normalizeChain,
    colorForKey: chainColorClass,
    logoForKey: chainLogo,
  });
  if (total === 0 || entries.length <= 1) return null;

  return (
    <BreakdownSection
      title="Chain breakdown"
      entries={entries}
      total={total}
      legendLogoClassName="h-3.5 w-3.5 rounded-full object-contain shrink-0"
      legendValueFormatter={(entry) => formatCurrency(entry.value)}
    />
  );
}

export function ExitCapacityTrend({ stablecoinId, liq }: { stablecoinId: string; liq: DexLiquidityData }) {
  const rows = (liq.exitRouteObservations ?? []).flatMap((route) => {
    const outputs = route.output.trackedAssetIds;
    if (!route.scoreEligible || route.scope.kind !== "chain-contract" || route.output.kind !== "tracked-stablecoin" ||
        outputs?.length !== 1 || route.output.assetKeys?.length !== 1 ||
        isDexExitPayoutConversion(stablecoinId, outputs, CLIENT_TRACKED_META_BY_ID)) return [];
    const payout = CLIENT_TRACKED_META_BY_ID.get(outputs[0]);
    if (!payout) return [];
    const prior = liq.weeklyExitRouteBaselines?.find((candidate) => candidate.routeId === route.routeId);
    const change = prior && prior.executableUsd > 0 ? route.executableUsd / prior.executableUsd - 1 : null;
    return [{ route, payout, scope: route.scope, prior, change }];
  });
  if (rows.length === 0) {
    return liq.exitRouteObservationCoverage ? (
      <p className="text-xs text-muted-foreground">Weekly sell-capacity comparison into other stablecoins unavailable.</p>
    ) : null;
  }
  return (
    <div className="space-y-2">
      <p className="pharos-label">Sell capacity into other stablecoins</p>
      <ul className="space-y-2 text-sm">
        {rows.map(({ route, payout, scope, prior, change }) => (
          <li key={route.routeId}>
            <span className="font-medium">{payout.symbol}</span> on {prettifyProtocol(scope.protocol)} · {normalizeChain(scope.chain)} <span title={scope.contractOrPoolId} className="font-mono text-xs text-muted-foreground">{formatAddress(scope.contractOrPoolId.replace(scope.chain + ":", ""))}</span>
            {" · "}<span className="font-mono tabular-nums">{formatCurrency(route.executableUsd)}</span>
            <span className="text-muted-foreground"> of {formatCurrency(route.requestedNotionalUsd)} at up to {route.maxCostBps} bps ({route.evidenceKind === "reserve-based-amm-simulation" ? "modeled" : "quoted"})</span>
            <div className="text-xs text-muted-foreground">
              {prior ? (
                <>{formatCurrency(prior.executableUsd)} on {formatChartDate(prior.observedAt * 1000, "short")}
                  {" → "}{formatCurrency(route.executableUsd)} on {formatChartDate(route.observedAt * 1000, "short")}
                  {change != null ? ` (${formatChartPercent(change * 100, 1)} over 7d)` : " (7d percentage unavailable)"}</>
              ) : `As of ${formatChartDate(route.observedAt * 1000, "short")} · 7d comparison unavailable`}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TopPoolsTable({ pools, totalPoolCount }: { pools: DexLiquidityPool[]; totalPoolCount?: number }) {
  if (pools.length === 0) return null;
  const displayed = Math.min(pools.length, 5);

  return (
    <div className="space-y-2">
      <p className="pharos-label">
        {totalPoolCount != null && totalPoolCount > displayed
          ? `Top ${displayed} of ${totalPoolCount} pools`
          : "Top pools"}
      </p>
      <TableFrame
        tableId="dex-liquidity-top-pools"
        testId="dex-liquidity-top-pools-table"
        chrome="embedded"
        density="compact"
        tableClassName="text-sm"
        tableProps={{ "aria-label": "Top DEX liquidity pools" }}
        viewportProps={{ mobileScrollHint: false, compactBottomPadding: false }}
      >
        <TableHeader className="bg-muted/50">
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className="h-auto px-3 py-1.5 text-left text-xs font-medium text-muted-foreground">
              Pool
            </TableHead>
            <TableHead
              scope="col"
              className="hidden h-auto px-3 py-1.5 text-left text-xs font-medium text-muted-foreground sm:table-cell"
            >
              Chain
            </TableHead>
            <TableHead scope="col" className="h-auto px-3 py-1.5 text-right text-xs font-medium text-muted-foreground">
              TVL
            </TableHead>
            <TableHead
              scope="col"
              className="hidden h-auto px-3 py-1.5 text-right text-xs font-medium text-muted-foreground md:table-cell"
            >
              Price
            </TableHead>
            <TableHead
              scope="col"
              className="hidden h-auto px-3 py-1.5 text-right text-xs font-medium text-muted-foreground md:table-cell"
            >
              Balance
            </TableHead>
            <TableHead
              scope="col"
              className="hidden h-auto px-3 py-1.5 text-right text-xs font-medium text-muted-foreground sm:table-cell"
            >
              24h Vol
            </TableHead>
            <TableHead
              scope="col"
              className="hidden h-auto px-3 py-1.5 text-right text-xs text-muted-foreground lg:table-cell"
            >
              Detail
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pools.slice(0, 5).map((pool, index) => (
            <TableRow key={`${pool.chain}-${pool.symbol}-${pool.project}-${index}`} className="border-t">
              <TableCell className="px-3 py-1.5">
                <div className="flex items-center gap-1.5">
                  <StressDot stress={pool.extra?.stressIndex} />
                  <span className="font-medium">{pool.symbol}</span>
                  <span className="text-xs text-muted-foreground">({pool.project})</span>
                </div>
                {pool.extra?.fluidSwapStatus?.status === "paused" && (
                  <span className="block text-xs text-muted-foreground">Swaps paused</span>
                )}
                {pool.extra?.fluidSwapStatus?.status === "unknown" && (
                  <span className="block text-xs text-muted-foreground">Swap availability unverified</span>
                )}
                {pool.extra?.organicFraction != null && (
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-xs text-muted-foreground sm:hidden">{pool.chain}</span>
                    <OrganicBadge fraction={pool.extra.organicFraction} maturityDays={pool.extra.maturityDays} />
                    {pool.extra.permanentLiquidity && (
                      <span
                        className={`text-xs px-1.5 py-0.5 rounded-full font-medium ${QUALITY_TIER_3_CLASSES.good.badgeSoft}`}
                        title="Share of this pool's LP tokens that can never be withdrawn"
                      >
                        {formatPercentFromRatio(pool.extra.permanentLiquidity.lpShare, 0)} permanent
                      </span>
                    )}
                  </div>
                )}
                {pool.extra?.organicFraction == null && (
                  <span className="mt-0.5 block text-xs text-muted-foreground sm:hidden">{pool.chain}</span>
                )}
              </TableCell>
              <TableCell className="hidden px-3 py-1.5 text-muted-foreground sm:table-cell">{pool.chain}</TableCell>
              <TableCell className="px-3 py-1.5 text-right font-mono tabular-nums">
                {formatCurrency(pool.tvlUsd)}
              </TableCell>
              <TableCell className="hidden px-3 py-1.5 text-right font-mono tabular-nums md:table-cell">
                {pool.price != null ? (
                  `$${formatUsdPriceAdaptive(pool.price)}`
                ) : (
                  <span className="text-muted-foreground text-xs">&mdash;</span>
                )}
              </TableCell>
              <TableCell
                className="hidden px-3 py-1.5 text-right md:table-cell"
                title={formatBalanceDetails(pool.extra?.balanceDetails) ?? undefined}
              >
                {pool.extra?.balanceRatio != null ? (
                  <BalanceBar ratio={pool.extra.balanceRatio} />
                ) : (
                  <span className="text-muted-foreground text-xs">&mdash;</span>
                )}
              </TableCell>
              <TableCell className="hidden px-3 py-1.5 text-right font-mono tabular-nums sm:table-cell">
                {pool.volumeUsd1d != null ? (
                  formatCurrency(pool.volumeUsd1d)
                ) : (
                  <span className="text-muted-foreground text-xs" title="No in-budget 24h observation for this pool">
                    &mdash;
                  </span>
                )}
              </TableCell>
              <TableCell className="hidden px-3 py-1.5 text-right text-xs text-muted-foreground lg:table-cell">
                {(() => {
                  const variantLabel = getPoolVariantLabel(pool.poolType);
                  return (
                    <div className="flex justify-end gap-1.5">
                      {pool.extra?.amplificationCoefficient != null && (
                        <span title="Curve amplification coefficient">A={pool.extra.amplificationCoefficient}</span>
                      )}
                      {pool.extra?.amplificationCoefficient == null && variantLabel && (
                        <span title="Pool variant">{variantLabel}</span>
                      )}
                      {pool.extra?.feeTier != null && (
                        <span title="Fee tier">{formatFeeTierLabel(pool.extra.feeTier)}</span>
                      )}
                      {pool.extra?.isMetaPool && <span className="opacity-60">meta</span>}
                      {pool.extra?.amplificationCoefficient == null &&
                        pool.extra?.feeTier == null &&
                        !pool.extra?.isMetaPool &&
                        !variantLabel && <span>&mdash;</span>}
                    </div>
                  );
                })()}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </TableFrame>
    </div>
  );
}

const PERMANENT_LIQUIDITY_PROOF_COPY: Record<string, string> = {
  "no-call-bytecode": "a contract whose code has no instruction that can move a token",
  "burn-address": "a burn address that no key exists for",
};

/** Fold detail behind the card's permanent-liquidity line: who holds the LP tokens and why they cannot move. */
export function PermanentLiquidityProof({ entries }: { entries: PermanentLiquidityPool[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="pharos-label">Permanent liquidity</p>
      {entries.map(({ pool, lock }) => {
        const holderUrl = buildExplorerUrl({ chainKey: lock.chain, entityType: "address", value: lock.holder });
        return (
          <p key={`${lock.chain}-${lock.lpToken}-${lock.holder}`} className="text-xs text-muted-foreground">
            {pool.symbol}: {formatPercentFromRatio(lock.lpShare, 1)} of the pool&apos;s LP tokens sit with{" "}
            {holderUrl ? (
              <a
                href={holderUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="pharos-focus-ring rounded-sm font-mono text-brand-accent-text hover:underline"
              >
                {formatAddress(lock.holder)}
              </a>
            ) : (
              <span className="font-mono">{formatAddress(lock.holder)}</span>
            )}
            , {PERMANENT_LIQUIDITY_PROOF_COPY[lock.proof] ?? "an address that cannot move them"}. Nobody can redeem
            them, so that share stays in the pool whatever other providers do. It keeps depth in the pool, not a
            price: trades can still change the pool&apos;s mix. Holder checked at block{" "}
            <span className="font-mono tabular-nums">{lock.verifiedAtBlock.toLocaleString("en-US")}</span>; the share
            follows the pool&apos;s current LP supply.
          </p>
        );
      })}
    </div>
  );
}

export function TvlTrendChart({ stablecoinId }: { stablecoinId: string }) {
  const gradientId = `tvlGrad-${stablecoinId}`;
  const { data: history, isLoading } = useDexLiquidityHistory(stablecoinId, 90);
  const { ref: chartContainerRef, ready: isChartReady, width, height } = useChartContainerReady<HTMLDivElement>();
  const hasOnlyUnobservedHistory = Boolean(
    history &&
    history.length > 0 &&
    history.every(
      (point) =>
        point.coverageClass === "unobserved" && point.liquidityEvidenceClass === "unobserved" && !point.trendworthy,
    ),
  );

  const chartData = useMemo(() => {
    if (!history || history.length < 2) return [];
    return history.map((p) => ({
      date: formatChartDate(p.date * 1000, "short"),
      // History has no positively known-empty TVL marker: zero placeholders
      // and unknown evidence are gaps, while weak observed liquidity stays visible.
      tvl: p.tvl != null && p.tvl > 0 && p.coverageClass != null && p.coverageClass !== "unobserved" &&
        p.liquidityEvidenceClass != null && p.liquidityEvidenceClass !== "unobserved" ? p.tvl : null,
      coverageClass: p.coverageClass,
      liquidityEvidenceClass: p.liquidityEvidenceClass,
    }));
  }, [history]);
  const tvlValues = useMemo(() => chartData.map((point) => point.tvl), [chartData]);
  const valueAxis = useNiceValueAxis(tvlValues, { kind: "currency", count: 4 });

  if (isLoading) {
    return (
      <div className="space-y-2">
        <p className="pharos-label">TVL history (90d)</p>
        <ChartSkeleton className="h-32" />
      </div>
    );
  }

  if (hasOnlyUnobservedHistory) {
    return (
      <div className="space-y-2">
        <p className="pharos-label">TVL history (90d)</p>
        <div className="rounded-lg border border-border/60 bg-muted/20 px-4 py-3 text-sm text-muted-foreground">
          <p>Pharos tracked the last 90 days but found no direct-token DEX liquidity evidence for this asset.</p>
          <p className="mt-1">
            Related-asset liquidity is intentionally not merged into the canonical Liquidity Score.
          </p>
        </div>
      </div>
    );
  }

  if (chartData.length < 2) {
    return null;
  }

  return (
    <div className="space-y-2">
      <p className="pharos-label">TVL history (90d)</p>
      <div ref={chartContainerRef} className="h-32" role="figure" aria-label="TVL trend chart">
        {isChartReady ? (
          <AreaChart width={width} height={height} data={chartData} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
            <defs>
              <ChartAreaGradient id={gradientId} color={CHART_BLUE} />
            </defs>
            <XAxis
              dataKey="date"
              tick={CHART_AXIS_TICK}
              tickLine={false}
              axisLine={false}
              minTickGap={24}
            />
            <YAxis
              tick={CHART_AXIS_TICK}
              tickLine={false}
              axisLine={false}
              tickFormatter={(v: number) => formatCurrency(v)}
              width={56}
              {...valueAxis}
              interval={0}
            />
            <Tooltip
              {...RECHARTS_TOOLTIP_STYLES}
              formatter={(value) => [
                typeof value === "number" ? formatCurrency(value) : "Unavailable",
                "TVL",
              ]}
            />
            <Area type="monotone" dataKey="tvl" connectNulls={false} stroke={CHART_BLUE} fill={`url(#${gradientId})`} strokeWidth={1.5} />
          </AreaChart>
        ) : (
          <ChartSkeleton className="h-full w-full" />
        )}
      </div>
    </div>
  );
}

export function ScoreBreakdown({ components }: { components: DexLiquidityData["scoreComponents"] }) {
  if (!components) return null;
  const bars = LIQUIDITY_SCORE_WEIGHTS.map((w) => ({
    label: w.label,
    value: components[w.key],
    weight: w.displayWeight,
    tooltip: w.tooltip,
  }));
  return (
    <div className="space-y-2">
      <p className="pharos-label">Score breakdown</p>
      {bars.map(({ label, value, weight, tooltip }) => (
        <div key={label} className="flex items-center gap-2 text-xs">
          <span className="w-28 sm:w-36 text-muted-foreground shrink-0 cursor-help" title={tooltip}>
            {label} <span className="opacity-60">({weight})</span>
          </span>
          <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
            {value != null && (
              <div className={`h-full rounded-full ${getDurabilityBgColor(value)}`} style={{ width: `${value}%` }} />
            )}
          </div>
          {/* DEC-19: unavailable activity stays NR; its weight is not redistributed. */}
          <span className="w-8 text-right font-mono tabular-nums" title={value == null ? "Not rated" : undefined}>
            {value ?? <span aria-label="Not rated">–</span>}
          </span>
        </div>
      ))}
    </div>
  );
}

export function DurabilityBadge({ score }: { score: number | null }) {
  if (score == null) return null;
  const { label } = getDexDurabilityStyle(score);
  return (
    <span className={`text-xs font-medium ${getDurabilityColor(score)}`}>
      {label} ({score})
    </span>
  );
}

function OrganicBadge({ fraction, maturityDays }: { fraction: number | undefined; maturityDays?: number }) {
  if (fraction == null) return null;
  const tier = getPoolOrganicFractionTier(fraction, maturityDays);
  return (
    <span className={`text-xs px-1.5 py-0.5 rounded-full font-medium ${tier.badgeClass}`}>
      {tier.label}
    </span>
  );
}

function StressDot({ stress }: { stress: number | undefined }) {
  if (stress == null) return null;
  const color = stress <= 30 ? QUALITY_TIER_3_CLASSES.good.bar : stress <= 60 ? QUALITY_TIER_3_CLASSES.watch.bar : QUALITY_TIER_3_CLASSES.bad.bar;
  return <span className={`inline-block w-2 h-2 rounded-full ${color}`} title={`Stress: ${stress}/100`} />;
}
