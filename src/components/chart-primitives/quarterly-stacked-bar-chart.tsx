"use client";

import { useMemo, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Bar, ComposedChart, Tooltip } from "recharts";
import { Skeleton } from "@/components/ui/skeleton";
import { useChartContainerReady } from "@/hooks/use-chart-container-ready";
import { CategoricalXAxis, TimeGrid, MonoYAxis, useNiceValueAxis } from "@/components/chart-primitives/axes";
import { ScreenReaderDataTable } from "@/components/chart-primitives/data-table";

export interface QuarterlyStackedBarSeries {
  dataKey: string;
  color: string;
  fillOpacity: number;
  radius?: ComponentProps<typeof Bar>["radius"];
}

interface QuarterlyStackedBarChartProps<T extends object> {
  data: T[];
  series: ReadonlyArray<QuarterlyStackedBarSeries>;
  yAxis: ComponentProps<typeof MonoYAxis>;
  tooltipContent: ReactElement;
  ariaLabel: string;
  height: string;
  children?: ReactNode;
}

export function QuarterlyStackedBarChart<T extends object>({
  data,
  series,
  yAxis,
  tooltipContent,
  ariaLabel,
  height,
  children,
}: QuarterlyStackedBarChartProps<T>) {
  const { ref, ready, width, height: measuredHeight } = useChartContainerReady<HTMLDivElement>();
  const stackTotals = useMemo(
    () =>
      data.map((row) =>
        series.reduce((sum, { dataKey }) => {
          const value = (row as Record<string, unknown>)[dataKey];
          return typeof value === "number" && Number.isFinite(value) ? sum + value : sum;
        }, 0),
      ),
    [data, series],
  );
  const valueAxis = useNiceValueAxis(stackTotals, { kind: yAxis.tickKind });

  return (
    <div ref={ref} className={height} role="figure" aria-label={ariaLabel}>
      {data.length > 0 ? (
        <ScreenReaderDataTable
          data={data}
          columns={[
            { id: "quarter", label: "Quarter", format: (row) => String((row as Record<string, unknown>).quarter ?? "") },
            ...series.map(({ dataKey }) => ({
              id: dataKey,
              label: dataKey,
              format: (row: T) => {
                const value = (row as Record<string, unknown>)[dataKey];
                if (typeof value !== "number" || !Number.isFinite(value)) return "—";
                return yAxis.tickFormatter ? String(yAxis.tickFormatter(value, 0)) : String(value);
              },
            })),
          ]}
          caption={(rows, truncated, total) =>
            truncated
              ? `${ariaLabel}: most recent ${rows.length} of ${total} quarters`
              : `${ariaLabel}: ${total} quarters`
          }
        />
      ) : null}
      {ready ? (
        <ComposedChart
          width={width}
          height={measuredHeight}
          data={data}
          margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
        >
          <TimeGrid />
          <CategoricalXAxis
            dataKey="quarter"
            angle={-35}
            textAnchor="end"
            height={52}
            interval={Math.max(0, Math.floor(data.length / 8) - 1)}
          />
          <MonoYAxis {...valueAxis} {...yAxis} />
          <Tooltip content={tooltipContent} cursor={{ fill: "currentColor", opacity: 0.05 }} />
          {series.map(({ dataKey, color, fillOpacity, radius }) => (
            <Bar
              key={dataKey}
              dataKey={dataKey}
              stackId="a"
              maxBarSize={48}
              fill={color}
              fillOpacity={fillOpacity}
              isAnimationActive={false}
              {...(radius === undefined ? {} : { radius })}
            />
          ))}
          {children}
        </ComposedChart>
      ) : (
        <Skeleton className="h-full w-full" />
      )}
    </div>
  );
}
