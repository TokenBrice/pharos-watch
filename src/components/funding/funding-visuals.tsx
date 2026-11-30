import Image from "next/image";
import { Globe, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDecimal } from "@shared/lib/format";
import { formatCoveragePct } from "@shared/lib/funding/helpers";
import type { CostLineItem } from "@shared/lib/funding/schema";

export { MonthlyFundingChart } from "./monthly-funding-chart";

/** Whole-dollar grouped USD; every value here is a non-negative sum or line cost. */
export function formatUsdWhole(value: number): string {
  return `$${formatDecimal(value, 0, 0)}`;
}

/** Share label that keeps a small positive slice visible as "<1%". */
function formatShare(part: number, whole: number): string {
  return formatCoveragePct(part, whole);
}

/**
 * A cost line's mark: the vendor's square artwork from `public/media/` in a
 * circle, or a neutral person/globe glyph when the line has none.
 */
export function CostMark({ item }: { item: Pick<CostLineItem, "mark" | "category"> }) {
  if (item.mark) {
    return (
      <Image
        src={item.mark}
        alt=""
        width={20}
        height={20}
        unoptimized
        className="size-5 shrink-0 rounded-full ring-1 ring-border/60"
      />
    );
  }
  const Icon = item.category === "team" ? UserRound : Globe;
  return (
    <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground ring-1 ring-border/60">
      <Icon className="size-3" />
    </span>
  );
}

// Neutral ink ramp, largest slice darkest: identity comes from the marks, not hue.
const SEGMENT_TONES = ["bg-foreground/80", "bg-foreground/60", "bg-foreground/45", "bg-foreground/30", "bg-foreground/20"] as const;

function segmentTone(index: number): string {
  return SEGMENT_TONES[Math.min(index, SEGMENT_TONES.length - 1)];
}

/** Paid lines of one category as a share bar plus a legend carrying exact values. */
export function CostAllocation({ items, ariaLabel }: { items: readonly CostLineItem[]; ariaLabel: string }) {
  const paid = items.filter((item) => item.usd_per_month > 0).sort((a, b) => b.usd_per_month - a.usd_per_month);
  const total = paid.reduce((sum, item) => sum + item.usd_per_month, 0);
  if (paid.length === 0 || total <= 0) return null;
  return (
    <div className="space-y-4">
      <div
        role="img"
        aria-label={`${ariaLabel}: ${paid.map((item) => `${item.label} ${formatShare(item.usd_per_month, total)}`).join(", ")}`}
        className="flex h-3 w-full gap-0.5"
      >
        {paid.map((item, index) => (
          <div
            key={item.label}
            title={`${item.label}: ${formatUsdWhole(item.usd_per_month)}/month (${formatShare(item.usd_per_month, total)})`}
            className={cn("h-full min-w-1 first:rounded-l-full last:rounded-r-full", segmentTone(index))}
            style={{ width: `${(item.usd_per_month / total) * 100}%` }}
          />
        ))}
      </div>
      <ul className="space-y-3">
        {paid.map((item, index) => (
          <li key={item.label} className="flex items-start gap-3">
            <CostMark item={item} />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm font-medium text-foreground">{item.label}</span>
                <span className="pharos-numeric text-sm text-foreground">{formatUsdWhole(item.usd_per_month)}</span>
              </div>
              <div className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground">
                <span className="min-w-0">{item.note}</span>
                <span className="pharos-numeric inline-flex shrink-0 items-center gap-1.5">
                  <span aria-hidden="true" className={cn("size-2 rounded-xs", segmentTone(index))} />
                  {formatShare(item.usd_per_month, total)}
                </span>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
