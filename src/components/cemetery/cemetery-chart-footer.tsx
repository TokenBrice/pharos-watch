import type { ReactNode } from "react";
import { ChartDataTable, type ChartDataTableColumn } from "@/components/chart-primitives/data-table";
import { cn } from "@/lib/utils";
import styles from "./cemetery-below-fold.module.css";

export function pct(value: number): string {
  return `${Math.round(value * 1000) / 1000}%`;
}

export function tooltipAlignClass(center: number): string {
  if (center < 18) return "translate-x-[-12%]";
  if (center > 82) return "-translate-x-[88%]";
  return "-translate-x-1/2";
}

export function CemeteryChartFooter<T>({ footnote, caption, data, columns }: {
  footnote: ReactNode;
  caption: string;
  data: readonly T[];
  columns: readonly ChartDataTableColumn<T>[];
}) {
  return (
    <div className="mt-5 space-y-3">
      <div>{footnote}</div>
      <details className="group">
        <summary
          className={cn(
            styles.disclosureSummary,
            "pharos-focus-ring -my-2.5 inline-flex min-h-11 w-fit cursor-pointer items-center rounded-sm py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground sm:-my-1.5 sm:min-h-0 sm:py-1.5",
          )}
        >
          Data table
        </summary>
        <ChartDataTable
          srOnly={false}
          className={cn(styles.dataTable, "mt-2 overflow-x-auto")}
          caption={caption}
          data={data}
          columns={columns}
        />
      </details>
    </div>
  );
}
