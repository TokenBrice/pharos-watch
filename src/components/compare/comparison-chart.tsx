"use client";

import { useUrlFilters } from "@/hooks/use-url-filters";
import { useCallback, useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { TimeRangeButtons } from "@/components/time-range-buttons";
import { ControlPillToggle } from "@/components/control-pill-toggle";
import { useTimeRangeFilter } from "@/hooks/use-time-range-filter";
import type { TimeRangeOption } from "@/hooks/use-time-range-filter";
import { ChartLegendChip } from "@/components/chart-primitives/legend";
import { MultiSeriesLineChart, mergeMultiSeriesData } from "@/components/chart-primitives/multi-series-line-chart";
import { abbreviateNumberParts, formatChartDate, formatChartPercent } from "@shared/lib/format";
import { exactTickFormatter } from "@/lib/chart-ticks";
import { normalizeSupplyComparisonData, type SupplySeriesEntry } from "@/lib/compare-derive";
// Raw boolean options keep the normalization toggle free of a per-render
// descriptor array; labels come from the hoisted formatter below.
const NORMALIZATION_OPTIONS = [false, true] as const;

const formatNormalizationLabel = (normalized: boolean): string =>
  normalized ? "Normalized %" : "Absolute";

// A small initial supply can turn an all-time change into billions of percent.
// Compact only the axis, keeping the signed percentage in the table and tooltip.
const formatNormalizedTick = exactTickFormatter((value, decimals) => {
  const parts = abbreviateNumberParts(value);
  if (!parts || value === 0) return formatChartPercent(value, decimals);
  if (Math.abs(value) < 1e-3 || Math.abs(value) >= 1e15) {
    return `${value > 0 ? "+" : ""}${value.toExponential().replace("e+", "e")}%`;
  }
  return formatChartPercent(parts.short, decimals).replaceAll("%", `${parts.suffix}%`);
});

interface ComparisonChartProps {
  title: string;
  series: SupplySeriesEntry[];
  formatValue?: (v: number) => string;
  /** Absolute-mode axis labels; defaults to `formatValue`. Pass a `chart-ticks` formatter for compact exact ticks. */
  formatTick?: (v: number) => string;
  range?: TimeRangeOption;
  onRangeChange?: (range: TimeRangeOption) => void;
  normalizable?: boolean;
}

export function ComparisonChart({
  title,
  series,
  formatValue,
  formatTick,
  range,
  onRangeChange,
  normalizable,
}: ComparisonChartProps) {
  const { getParam, setParam } = useUrlFilters();
  const normalized = getParam("normalized") === "1";
  const setNormalized = (value: boolean) => setParam("normalized", value ? "1" : "");
  const mergedData = useMemo(
    () => mergeMultiSeriesData(series, (d) => d.value),
    [series],
  );

  const { range: activeRange, setRange: setLocalRange, filteredData, options } = useTimeRangeFilter(
    mergedData,
    "ts",
    undefined,
    { externalRange: range },
  );

  const handleRangeChange = useCallback((r: TimeRangeOption) => {
    setLocalRange(r);
    onRangeChange?.(r);
  }, [setLocalRange, onRangeChange]);

  const normalization = useMemo(() => normalized
    ? normalizeSupplyComparisonData(filteredData, series)
    : null, [normalized, filteredData, series]);
  const displayData = normalization?.rows ?? filteredData;

  // A series is plotted only when the displayed rows actually carry a value for
  // it; a range cut or a failed normalized anchor can leave it with none.
  const plottedIds = useMemo(
    () => new Set(series
      .filter((s) => displayData.some((row) => Number.isFinite(row[s.id])))
      .map((s) => s.id)),
    [displayData, series],
  );

  const formatTimestamp = useCallback((ts: number) => {
    if (activeRange === "7d" || activeRange === "30d") {
      return formatChartDate(ts, "short");
    }
    return formatChartDate(ts, "compact");
  }, [activeRange]);

  // A multi-year window repeats month/day labels, so readouts carry the year.
  const formatLabelDate = useCallback((ts: number) => (
    activeRange === "7d" || activeRange === "30d"
      ? formatChartDate(ts, "short")
      : formatChartDate(ts, "short-year")
  ), [activeRange]);

  const defaultFormat = (v: number) => v.toLocaleString();
  const valueFormatter = formatValue ?? defaultFormat;
  const activeFormatter = normalized
    ? (v: number) => formatChartPercent(v)
    : valueFormatter;
  const activeTickFormatter = normalized ? formatNormalizedTick : (formatTick ?? valueFormatter);

  return (
    <Card className="pharos-card-shell animate-in fade-in duration-300">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <p className="pharos-label">Comparison chart</p>
          <CardTitle as="h2" className="pharos-section-title">
            {title}
          </CardTitle>
          <p className="pharos-meta">
            {normalized
              ? "Each coin’s first comparable positive market cap in this range sets its 0% baseline. Start dates can differ."
              : "Read absolute scale first, then switch to normalized mode to compare trajectory instead of raw size."}
          </p>
        </div>
        <div className="flex flex-col items-stretch gap-2 sm:items-end">
          {normalizable && (
            <ControlPillToggle
              className="flex gap-1"
              buttonClassName="px-2.5 py-1"
              options={NORMALIZATION_OPTIONS}
              value={normalized}
              onChange={setNormalized}
              formatLabel={formatNormalizationLabel}
            />
          )}
          <TimeRangeButtons options={options} value={activeRange} onChange={handleRangeChange} />
        </div>
      </CardHeader>
      <CardContent>
        {series.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-x-4 gap-y-2">
            {series.map((s) => {
              const plotted = plottedIds.has(s.id);
              const anchor = normalization?.anchors[s.id];
              return (
                <ChartLegendChip
                  key={s.id}
                  className="min-w-0 wrap-anywhere"
                  markerClassName={plotted
                    ? "inline-block h-0.5 w-4 shrink-0 rounded-full"
                    : "inline-block h-0 w-4 shrink-0 border-t border-dashed"}
                  markerStyle={plotted
                    ? { backgroundColor: s.color }
                    : { borderTopColor: s.color }}
                >
                  <span className="text-foreground">
                    {s.label}
                    {normalization && (
                      <span className="block text-muted-foreground">
                        {anchor
                          ? `From ${anchor.value < 0.01 ? "<$0.01" : valueFormatter(anchor.value)} on ${formatChartDate(anchor.ts, "short-year")}`
                          : "No comparable start"}
                      </span>
                    )}
                  </span>
                </ChartLegendChip>
              );
            })}
          </div>
        )}
        {plottedIds.size > 0 ? (
          <div className="pharos-chart-stage">
            <MultiSeriesLineChart
              series={series}
              getValue={(datum) => datum.value}
              data={displayData}
              ariaLabel={`${title} comparison chart with ${plottedIds.size} series`}
              className="h-[300px] sm:h-[400px]"
              height="100%"
              margin={{ top: 8, right: 8, bottom: 16, left: 0 }}
              xTickFormatter={formatTimestamp}
              yTickFormatter={activeTickFormatter}
              valueFormatter={activeFormatter}
              tooltipLabelFormatter={formatLabelDate}
              tableDateFormatter={formatLabelDate}
              tableCaption={(rows, truncated, total) => truncated
                ? `${title} comparison — most recent ${rows.length} of ${total} data points`
                : `${title} comparison — ${total} data points`}
              minTickGap={72}
              showGrid
            />
          </div>
        ) : (
          <div className="pharos-empty-note flex h-[300px] sm:h-[400px] items-center justify-center text-center">
            No comparison data is available for the current set and time window.
          </div>
        )}
      </CardContent>
    </Card>
  );
}
