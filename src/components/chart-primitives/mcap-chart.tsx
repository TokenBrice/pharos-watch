"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Area, ReferenceDot } from "recharts";
import { StablecoinModuleTitle } from "@/components/stablecoin-detail/module-title";
import { DetailSectionTitle } from "@/components/stablecoin-detail/section-title";
import { DETAIL_MODULE_TITLE_CLASS } from "@/components/stablecoin-detail/section-title-class";
import type { TimeRangeOption } from "@/hooks/use-time-range-filter";
import { usePreference } from "@/hooks/use-preferences";
import { formatChartDate, formatCurrency, formatSignedPercent, roundForDisplay } from "@shared/lib/format";
import { DIRECTION_TONE_CLASSES } from "@shared/lib/classification";
import { CHART_BLUE } from "@/lib/chart-colors";
import { formatCurrencyTick } from "@/lib/chart-ticks";
import { ChartRangeToggle, ChartScaleToggle } from "@/components/chart-primitives/scale-toggle";
import { ChartAreaGradient, DateTooltip, MonoYAxis, useNiceValueAxis, useSvgId } from "@/components/chart-primitives/axes";
import type { ChartDataTableColumn } from "@/components/chart-primitives/data-table";
import { MarketDataChartFigure } from "@/components/chart-primitives/market-data-chart-frame";
import { computeChartYDomain } from "@/lib/chart-utils";
import type { SupplyHistoryPoint } from "@/hooks/use-stablecoins";
import { useSupplyHistory } from "@/hooks/use-stablecoins";
import { useMarketDataChartFrame } from "@/components/chart-primitives/use-market-data-chart-window";
import { relativeChangeRatio, ratioToPercentage } from "@shared/lib/stats";
import { DAY_MS } from "@shared/lib/time-constants";
import { classifySupplyCoverage } from "@shared/lib/supply-provenance";
import { isAmbiguousSupplyPerimeterDay, isSameSupplyPerimeter } from "@shared/lib/supply-perimeter-changes";

const MCAP_TABLE_COLUMNS: ChartDataTableColumn<{ ts: number; mcap: number }>[] = [
  { id: "date", label: "Date", format: (row) => formatChartDate(row.ts, "short-year") },
  { id: "mcap", label: "Market cap (USD)", format: (row) => formatCurrency(row.mcap) },
];

interface McapChartProps {
  data: SupplyHistoryPoint[];
  stablecoinId: string;
  /**
   * When provided, the chart uses this range and hides its internal
   * time-range buttons. Used by `MarketDataSection` to drive both charts
   * from a single header-level selector.
   */
  controlledRange?: TimeRangeOption;
  /** Keep range controls visible while a parent owns data loading for the selected range. */
  onControlledRangeChange?: (range: TimeRangeOption) => void;
  /** Fetch the annual bound or all retained history only after a wide range is selected. */
  expandHistoryOnWideRange?: boolean;
  /** Optional className for the outer `<Card>` (e.g. remove the accent border in grouped layouts). */
  cardClassName?: string;
  /** When true, drop the outer Card chrome so the chart can be embedded in a grouped panel. */
  embedded?: boolean;
  /**
   * The hero's live market cap and its guarded prior-day value. When given, the
   * header reads these so it agrees with the hero; the line stays on daily snapshots.
   */
  current?: { mcap: number | null; prevDay: number | null };
  /** True when the history query or upstream history read failed (ADR-28: unavailable is never empty). */
  historyUnavailable?: boolean;
}

export function McapChart({
  expandHistoryOnWideRange = false,
  ...props
}: McapChartProps) {
  return expandHistoryOnWideRange ? <ExpandableHistoryMcapChart {...props} /> : <McapChartBody {...props} />;
}

function ExpandableHistoryMcapChart(props: McapChartProps) {
  const [localRange, setLocalRange] = useState<TimeRangeOption>("all");
  const requestedRange = props.controlledRange ?? localRange;
  const needsFullHistory = requestedRange === "1y" || requestedRange === "all";
  const fullHistoryQuery = useSupplyHistory(
    props.stablecoinId,
    requestedRange === "all" ? "all" : 365,
    { enabled: needsFullHistory },
  );
  const refetchFullHistory = fullHistoryQuery.refetch;
  const hasExpandedHistory = needsFullHistory && fullHistoryQuery.data.length > 0;
  // A wide selection is not a painted window until its own observations land
  // (R7): the plotted 90-day seed is the active window, while the requested
  // range stays in state so the pill moves once wider data arrives.
  const seedPlotted = needsFullHistory && !hasExpandedHistory;
  const range: TimeRangeOption = seedPlotted ? "90d" : requestedRange;
  const data = hasExpandedHistory ? fullHistoryQuery.data : props.data;
  const setRequestedRange = props.controlledRange ? props.onControlledRangeChange : setLocalRange;
  const wideReadUnavailable = useRef(false);
  const retryingWideRead = useRef(false);
  const retryTargetRange = useRef<TimeRangeOption | null>(null);

  useEffect(() => {
    if (fullHistoryQuery.isFetching || fullHistoryQuery.isLoading) {
      retryingWideRead.current = false;
      return;
    }
    if (!needsFullHistory || retryingWideRead.current) return;
    if (fullHistoryQuery.data.length === 0) {
      wideReadUnavailable.current = true;
      setRequestedRange?.("90d");
    } else {
      wideReadUnavailable.current = false;
    }
  }, [
    fullHistoryQuery.data.length,
    fullHistoryQuery.isFetching,
    fullHistoryQuery.isLoading,
    needsFullHistory,
    setRequestedRange,
  ]);

  // The reset above leaves the hook on the 90-day seed, so a retry must wait
  // until the clicked range's own key is active. Refetching before that would
  // hit the seed's key and leave the target window's empty cache unrenewed.
  useEffect(() => {
    if (retryTargetRange.current == null || retryTargetRange.current !== requestedRange) return;
    retryTargetRange.current = null;
    // The reset effect already skipped this render; let the retry's own settle
    // (data or empty) take the normal path instead of holding the flag.
    retryingWideRead.current = false;
    void refetchFullHistory();
  }, [refetchFullHistory, requestedRange]);

  const handleRangeChange = (next: TimeRangeOption) => {
    if (next === "1y" || next === "all") {
      retryTargetRange.current = null;
      if (wideReadUnavailable.current) {
        wideReadUnavailable.current = false;
        retryingWideRead.current = true;
        retryTargetRange.current = next;
      }
      setRequestedRange?.(next);
      return;
    }
    retryingWideRead.current = false;
    retryTargetRange.current = null;
    setRequestedRange?.(next);
  };

  return (
    <McapChartBody
      {...props}
      data={data}
      controlledRange={range}
      onControlledRangeChange={handleRangeChange}
    />
  );
}

function McapChartBody({
  data,
  stablecoinId,
  controlledRange,
  onControlledRangeChange,
  cardClassName,
  embedded = false,
  current,
  historyUnavailable = false,
}: McapChartProps) {
  const mcapGradientId = useSvgId("mcap");
  // Log toggle persisted across visits; gated to `range === "all"` + no active brush.
  const [logScale, setLogScale] = usePreference<boolean>("pharos-chart-log-scale", false);

  const chartData = useMemo(() => {
    if (!Array.isArray(data) || data.length === 0) return [];

    return data
      .filter((d) => Number.isFinite(d.circulatingUsd) && d.circulatingUsd >= 0)
      .map((d) => ({
        ts: d.date * 1000,
        mcap: d.circulatingUsd,
        // A recorded partial-chain remainder stays a numeric point but never anchors a 24h change.
        partial: classifySupplyCoverage(d.supplyProvenance) === "partial",
      }));
  }, [data]);

  const frame = useMarketDataChartFrame({ chartData, controlledRange });
  const {
    brushedRange,
    options,
    range,
    setRange,
    visibleData,
  } = frame;

  // Log scale is allowed only on the unbrushed `all` view (multi-year, multi-OOM).
  // Linear stays the default for short ranges where log compresses the signal.
  const hasObservedZero = visibleData.some((point) => point.mcap === 0);
  const logEnabled = range === "all" && !brushedRange && !hasObservedZero;
  const useLog = logEnabled && logScale;

  const yDomain = useMemo<[number, number | "auto"] | [number, number]>(() => {
    if (useLog) {
      let min = Infinity;
      let max = -Infinity;
      for (const d of visibleData) {
        if (d.mcap > 0) {
          if (d.mcap < min) min = d.mcap;
          if (d.mcap > max) max = d.mcap;
        }
      }
      if (!Number.isFinite(min) || !Number.isFinite(max)) return [1, 10];
      // Pad by ~10% in log space (one third of a decade roughly = factor 2.15).
      return [min / 1.6, max * 1.4];
    }
    return computeChartYDomain(
      visibleData.map((d) => d.mcap),
      range === "all",
    );
  }, [range, visibleData, useLog]);
  // An open ("auto") top resolves to the nice tick above the series.
  const mcapValues = useMemo(() => visibleData.map((d) => d.mcap), [visibleData]);
  const autoAxis = useNiceValueAxis(mcapValues, { kind: "currency" });
  const valueAxis = yDomain[1] === "auto" && autoAxis.domain ? autoAxis : { domain: yDomain };

  // A daily delta needs the preceding UTC-day observation in the selected window, both with full chain coverage.
  const readout = useMemo(() => {
    if (visibleData.length === 0) return null;
    const last = visibleData[visibleData.length - 1];
    const prev = visibleData.length >= 2 ? visibleData[visibleData.length - 2] : null;
    const delta = prev && last.ts - prev.ts === DAY_MS && !last.partial && !prev.partial
      && !isAmbiguousSupplyPerimeterDay(stablecoinId, prev.ts / 1000)
      && !isAmbiguousSupplyPerimeterDay(stablecoinId, last.ts / 1000)
      && isSameSupplyPerimeter(stablecoinId, prev.ts / 1000, last.ts / 1000)
      ? relativeChangeRatio(last.mcap, prev.mcap)
      : null;
    return {
      mcap: last.mcap,
      ts: last.ts,
      deltaPct: delta === null ? null : ratioToPercentage(delta),
    };
  }, [stablecoinId, visibleData]);

  const headerMcap = current ? current.mcap : readout?.mcap ?? null;
  const currentDeltaRatio = current?.mcap != null && current.prevDay != null && current.prevDay > 0
    ? relativeChangeRatio(current.mcap, current.prevDay)
    : null;
  const headerDeltaPct = current
    ? currentDeltaRatio == null ? null : ratioToPercentage(currentDeltaRatio)
    : readout?.deltaPct ?? null;
  const headerDelta = headerDeltaPct == null ? null : formatSignedPercent(headerDeltaPct, 2);
  // Direction tone from the printed value, as on the hero: a printed 0.00% stays muted.
  const printedDeltaPct = headerDeltaPct == null ? 0 : roundForDisplay(headerDeltaPct, 2);
  const headerDeltaClass = printedDeltaPct > 0
    ? DIRECTION_TONE_CLASSES.up
    : printedDeltaPct < 0 ? DIRECTION_TONE_CLASSES.down : "text-muted-foreground";
  const Title = embedded ? DetailSectionTitle : StablecoinModuleTitle;

  const header = (
    // Full width even inside a flex card header, so the controls sit at the
    // right edge (and stay right-aligned when they wrap under the title).
    <div className="flex w-full flex-row flex-wrap items-center justify-between gap-3">
      <div className={embedded ? "flex min-w-0 flex-col gap-1 lg:flex-1" : "flex min-w-0 flex-col gap-1"}>
        <Title as={embedded ? "h3" : "h2"} className={DETAIL_MODULE_TITLE_CLASS}>Market cap</Title>
        {readout || current ? (
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="pharos-numeric text-lg font-semibold text-foreground">
              {headerMcap != null ? formatCurrency(headerMcap) : "—"}
            </span>
            {headerDelta != null ? (
              <span className={`pharos-numeric text-xs ${headerDeltaClass}`}>{headerDelta} 24h</span>
            ) : null}
            <span className="text-2xs text-muted-foreground">Line: daily UTC snapshots</span>
          </div>
        ) : null}
      </div>
      <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
        <ChartScaleToggle
          value={useLog ? "log" : "lin"}
          onChange={(v) => setLogScale(v === "log")}
          disabled={!logEnabled}
          disabledTitle={
            brushedRange
              ? "Log scale is only available on the full range — clear the brush to enable."
              : hasObservedZero
                ? "Log scale cannot represent observed zero supply."
                : "Log scale is only meaningful on the full range — switch to All."
          }
        />
        {controlledRange && !onControlledRangeChange ? null : (
          <ChartRangeToggle
            options={options}
            value={range}
            onChange={onControlledRangeChange ?? setRange}
          />
        )}
      </div>
    </div>
  );

  return (
    <MarketDataChartFigure
      cardClassName={cardClassName}
      columns={MCAP_TABLE_COLUMNS}
      embedded={embedded}
      emptyMessage={historyUnavailable ? "History unavailable" : "No market cap data available"}
      frame={frame}
      header={header}
      label="Market cap"
      beforeAxes={
        <defs>
          <ChartAreaGradient id={mcapGradientId} color={CHART_BLUE} />
        </defs>
      }
      variant="area"
    >
          <MonoYAxis
            tickFormatter={formatCurrencyTick}
            {...valueAxis}
            scale={useLog ? "log" : "auto"}
            allowDataOverflow={useLog}
          />
          <DateTooltip formatter={(value) => [formatCurrency(Number(value)), "Market cap (daily)"]} />
          <Area
            type="monotone"
            dataKey="mcap"
            stroke={CHART_BLUE}
            fill={`url(#${mcapGradientId})`}
            strokeWidth={2}
            isAnimationActive={false}
          />
          {readout ? (
            <ReferenceDot
              x={readout.ts}
              y={readout.mcap}
              r={3.5}
              fill={CHART_BLUE}
              stroke="var(--color-background)"
              strokeWidth={1.5}
              ifOverflow="extendDomain"
            />
          ) : null}
    </MarketDataChartFigure>
  );
}
