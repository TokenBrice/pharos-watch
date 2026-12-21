import type { TotalMcapChartRow } from "@shared/lib/total-mcap-chart";
import type { MarketPerimeterMarker } from "@shared/lib/supply-perimeter-changes";
import { CHART_SLATE } from "@/lib/chart-colors";
import { formatCurrencyTick } from "@/lib/chart-ticks";
import {
  CHART_AXIS_TICK,
  CHART_GRID_DASH,
  CHART_GRID_STROKE,
  CHART_REFERENCE_DASH,
  CHART_STROKE_WIDTH,
  CHART_TICK_FONT_SIZE,
} from "@/lib/chart-theme";

export interface ChartBounds {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

interface ChartScales {
  x: (ts: number) => number;
  y: (value: number) => number;
}

export function formatPoint(x: number, y: number): string {
  return `${x.toFixed(1)} ${y.toFixed(1)}`;
}

export function buildTotalAreaPath({
  rows,
  scales,
  baselineY = scales.y(0),
}: {
  rows: TotalMcapChartRow[];
  scales: ChartScales;
  baselineY?: number;
}): string {
  const commands: string[] = [];
  const baseY = baselineY.toFixed(1);
  let firstX: string | null = null;
  let lastX = "";
  let segmentPoints = 0;
  const closeSegment = () => {
    if (firstX !== null) {
      if (segmentPoints > 1) commands.push(`L ${lastX} ${baseY} L ${firstX} ${baseY} Z`);
      else commands.pop();
      firstX = null;
      segmentPoints = 0;
    }
  };
  for (const row of rows) {
    const value = row.total;
    if (value === null || !Number.isFinite(value)) {
      closeSegment();
      continue;
    }
    const x = scales.x(row.ts);
    commands.push(`${firstX === null ? "M" : "L"} ${formatPoint(x, scales.y(value))}`);
    firstX ??= x.toFixed(1);
    lastX = x.toFixed(1);
    segmentPoints++;
  }
  closeSegment();
  return commands.join(" ");
}

export function buildLinePath({
  rows,
  key,
  scales,
}: {
  rows: TotalMcapChartRow[];
  key: "total" | "nonUsd";
  scales: ChartScales;
}): string {
  let hasPreviousPoint = false;
  const commands: string[] = [];

  for (const row of rows) {
    const value = row[key];
    if (value === null || !Number.isFinite(value)) {
      hasPreviousPoint = false;
      continue;
    }
    commands.push(`${hasPreviousPoint ? "L" : "M"} ${formatPoint(scales.x(row.ts), scales.y(value))}`);
    hasPreviousPoint = true;
  }

  return commands.join(" ");
}

export function HeroChartAxes({ bounds: { x0, x1, y1 }, scales, yTicks, xTicks, dateFormat, labelOffset }: {
  bounds: ChartBounds;
  scales: ChartScales;
  yTicks: number[];
  xTicks: number[];
  dateFormat: Intl.DateTimeFormat;
  labelOffset: number;
}) {
  return (
    <>
      {yTicks.map((value) => {
        const y = scales.y(value);
        return (
          <g key={value}>
            <line
              x1={x0}
              x2={x1}
              y1={y}
              y2={y}
              stroke={CHART_GRID_STROKE}
              strokeDasharray={CHART_GRID_DASH}
              strokeWidth={CHART_STROKE_WIDTH.guide}
            />
            <text x={x0 - 8} y={y + CHART_TICK_FONT_SIZE / 2 - 2} textAnchor="end" {...CHART_AXIS_TICK}>
              {formatCurrencyTick(value)}
            </text>
          </g>
        );
      })}
      {xTicks.map((ts) => (
        <text key={ts} x={scales.x(ts)} y={y1 + labelOffset + CHART_TICK_FONT_SIZE} textAnchor="middle" {...CHART_AXIS_TICK}>
          {dateFormat.format(new Date(ts))}
        </text>
      ))}
    </>
  );
}

export function HeroPerimeterMarkers({ markers, bounds: { x0, x1, y0, y1 }, xScale, showTitle = false }: {
  markers: readonly MarketPerimeterMarker[];
  bounds: ChartBounds;
  xScale: ChartScales["x"];
  showTitle?: boolean;
}) {
  return markers.map((marker) => {
    const markerX = xScale(marker.tsMs);
    const anchorEnd = markerX > x0 + (x1 - x0) * 0.72;
    return (
      <g key={marker.id} data-perimeter-marker={marker.id}>
        <line
          x1={markerX}
          x2={markerX}
          y1={y0}
          y2={y1}
          stroke={CHART_SLATE}
          strokeDasharray={CHART_REFERENCE_DASH}
          strokeWidth={CHART_STROKE_WIDTH.guide}
        >
          {showTitle && <title>{marker.note}</title>}
        </line>
        <text
          x={anchorEnd ? markerX - 6 : markerX + 6}
          y={y0 + CHART_TICK_FONT_SIZE + 2}
          textAnchor={anchorEnd ? "end" : "start"}
          {...CHART_AXIS_TICK}
        >
          {marker.shortLabel}
        </text>
      </g>
    );
  });
}
