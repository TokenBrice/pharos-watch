"use client";

import { useState } from "react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { ChartTooltipSurface, TooltipLabel, TooltipRow } from "@/components/pharos-chart-tooltip";
import { TableBody, TableCell, TableFrame, TableHead, TableHeader, TableRow } from "@/components/table";
import { formatCurrencyTick, niceTicks } from "@/lib/chart-ticks";
import { cn } from "@/lib/utils";
import { formatDecimal } from "@shared/lib/format";
import { formatCoveragePct, type MonthlyFunding } from "@shared/lib/funding/helpers";

function formatUsdWhole(value: number): string {
  return `$${formatDecimal(value, 0, 0)}`;
}

function monthTotal(month: Pick<MonthlyFunding, "communityUsd" | "revenueUsd">): number {
  return month.communityUsd + month.revenueUsd;
}

function shortMonth(month: MonthlyFunding, index: number): React.ReactNode {
  const [name, year] = month.label.split(" ");
  // The first column and every January carry the year so a long window stays unambiguous;
  // narrow columns drop it rather than truncate the month.
  if (index !== 0 && !month.monthKey.endsWith("-01")) return name;
  return (
    <>
      {name}
      <span className="hidden sm:inline"> &apos;{year.slice(2)}</span>
    </>
  );
}

function describeMonth(month: MonthlyFunding): string {
  const total = monthTotal(month);
  const cost = month.costUsd == null
    ? "monthly cost not recorded"
    : `${formatCoveragePct(total, month.costUsd)} of the ${formatUsdWhole(month.costUsd)} monthly cost`;
  const receipts = month.revenueUsd > 0
    ? `${formatUsdWhole(month.communityUsd)} donated + ${formatUsdWhole(month.revenueUsd)} API revenue (${formatUsdWhole(total)} total)`
    : `${formatUsdWhole(month.communityUsd)} donated`;
  return `${month.label}${month.isCurrent ? " so far" : ""}: ${receipts}, ${cost}`;
}

const CAMPAIGN_MONTH_NOTES: Readonly<Record<string, string>> = {
  "2026-04": "Includes Giveth campaign (Apr 23-May 15)",
  "2026-05": "Includes Giveth campaign (Apr 23-May 15)",
  "2026-06": "Includes Giveth campaign matching payout",
};

function tooltipAnchorClass(index: number, count: number): string {
  if (index <= 1) return "left-0";
  if (index >= count - 2) return "right-0";
  return "left-1/2 -translate-x-1/2";
}

/**
 * Community donations per month (slate) with paid API revenue (green) stacked
 * on top, each against a dashed red step line at the monthly cost published for
 * that month (never today's cost backfilled). Hovering or focusing any month
 * opens a breakdown popover; exact figures also stay in the table below.
 */
export function MonthlyFundingChart({ months }: { months: readonly MonthlyFunding[] }) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  if (months.length === 0) {
    return <p className="pharos-empty-note m-5 sm:m-6 lg:m-7">The monthly history starts with the first community donation.</p>;
  }

  const hasRevenue = months.some((month) => month.revenueUsd > 0);
  const peak = Math.max(1, ...months.map((month) => Math.max(monthTotal(month), month.costUsd ?? 0)));
  const axis = niceTicks(0, peak * 1.12, { count: 4, kind: "currency", includeZero: true });
  const domain = Math.max(1, axis.domain[1]);
  const pct = (value: number) => `${(value / domain) * 100}%`;

  // Label the latest recorded cost and any earlier plateau that sits at a visibly
  // different height (>= 12% of the y-axis) so step-downs read directly on the plot.
  const costLabelIndices = new Set<number>();
  let lastLabeledCost: number | null = null;
  for (let i = months.length - 1; i >= 0; i -= 1) {
    const cost = months[i].costUsd;
    if (cost == null) continue;
    if (lastLabeledCost == null || Math.abs(cost - lastLabeledCost) / domain >= 0.12) {
      costLabelIndices.add(i);
      lastLabeledCost = cost;
    }
  }

  const activeMonth = activeIndex != null ? months[activeIndex] ?? null : null;
  const activeNote = activeMonth ? CAMPAIGN_MONTH_NOTES[activeMonth.monthKey] : undefined;

  const givethCampaignIndices = ["2026-04", "2026-05"]
    .map((key) => months.findIndex((month) => month.monthKey === key))
    .filter((index) => index >= 0);
  const givethMatchingIndex = months.findIndex((month) => month.monthKey === "2026-06");
  const hasCampaignContext = givethCampaignIndices.length > 0 || givethMatchingIndex >= 0;

  return (
    <figure className="flex h-full flex-col gap-4 p-5 sm:p-6 lg:p-7">
      <figcaption className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="pharos-label">{hasRevenue ? "Donations and API revenue by month" : "Community donations by month"}</span>
        <span aria-hidden="true" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-xs pharos-funding-donations-fill" />
            Donations
          </span>
          {hasRevenue ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-xs pharos-funding-revenue-fill" />
              API revenue
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-xs pharos-funding-donations-fill-current pharos-funding-current-outline" />
            Month in progress
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3.5 border-t-[1.5px] border-dashed pharos-funding-cost-line" />
            Monthly cost
          </span>
        </span>
      </figcaption>
      <div
        className="flex min-h-52 flex-1 flex-col gap-1.5"
        onMouseLeave={() => setActiveIndex(null)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setActiveIndex(null);
        }}
      >
        {hasCampaignContext ? (
          <div
            aria-hidden="true"
            className="hidden gap-1.5 pl-9 sm:grid sm:gap-2.5 sm:pl-11"
            style={{ gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))` }}
          >
            {givethCampaignIndices.length > 0 ? (
              <div
                className="flex flex-col items-center gap-1 px-1"
                style={{
                  gridColumn: `${givethCampaignIndices[0] + 1} / span ${givethCampaignIndices.length}`,
                }}
              >
                <span className="text-center text-3xs font-medium text-muted-foreground">
                  Giveth campaign (Apr 23-May 15)
                </span>
                <div className="h-1.5 w-full rounded-t-xs border-x border-t border-border/80" />
              </div>
            ) : null}
            {givethMatchingIndex >= 0 ? (
              <div
                className="flex flex-col items-center gap-1"
                style={{ gridColumn: `${givethMatchingIndex + 1} / span 1` }}
              >
                <span className="whitespace-nowrap text-center text-3xs font-medium text-muted-foreground">
                  Campaign matching
                </span>
                <div className="h-1.5 w-px bg-border/80" />
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="relative flex flex-1 pl-9 sm:pl-11">
          <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-8 sm:w-10">
            {axis.ticks.map((tick) => (
              <span
                key={tick}
                className="pharos-numeric absolute right-1.5 translate-y-1/2 text-2xs text-muted-foreground"
                style={{ bottom: pct(tick) }}
              >
                {formatCurrencyTick(tick)}
              </span>
            ))}
          </div>
          <div
            role="group"
            aria-label={hasRevenue ? "Monthly donations and API revenue chart" : "Monthly community donations chart"}
            className="relative grid flex-1 gap-1.5 border-b border-border/70 sm:gap-2.5"
            style={{ gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))` }}
          >
            {axis.ticks
              .filter((tick) => tick > 0)
              .map((tick) => (
                <div
                  key={tick}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 border-t border-border/45"
                  style={{ bottom: pct(tick) }}
                />
              ))}
            {months.map((month, index) => {
              const total = monthTotal(month);
              const prevCost = index > 0 ? months[index - 1].costUsd : null;
              const hasStepFromPrev = prevCost != null && month.costUsd != null && prevCost !== month.costUsd;
              const showCostLabel = costLabelIndices.has(index) && month.costUsd != null;
              const costNearTotal = month.costUsd != null && Math.abs(month.costUsd - total) / domain < 0.12;
              const isActive = activeIndex === index;
              return (
                <div
                  key={month.monthKey}
                  className={cn("relative min-w-0 rounded-t-sm transition-colors", isActive && "bg-muted/35")}
                >
                  {hasStepFromPrev ? (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute -left-[3px] z-10 border-l-[1.5px] border-dashed pharos-funding-cost-line sm:-left-[5px]"
                      style={{
                        bottom: pct(Math.min(prevCost!, month.costUsd!)),
                        height: pct(Math.abs(month.costUsd! - prevCost!)),
                      }}
                    />
                  ) : null}
                  {month.costUsd == null ? null : (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute -inset-x-[3px] z-10 border-t-[1.5px] border-dashed pharos-funding-cost-line sm:-inset-x-[5px]"
                      style={{ bottom: pct(month.costUsd) }}
                    />
                  )}
                  {showCostLabel ? (
                    <span
                      aria-hidden="true"
                      className="pharos-numeric pharos-funding-cost-label pointer-events-none absolute right-0.5 z-10 hidden rounded-xs bg-card/90 px-1 text-2xs font-semibold sm:block"
                      style={{
                        bottom: costNearTotal
                          ? `calc(${pct(Math.max(month.costUsd!, total))} + 18px)`
                          : `calc(${pct(month.costUsd!)} + 3px)`,
                      }}
                    >
                      {formatUsdWhole(month.costUsd!)}
                    </span>
                  ) : null}
                  {total > 0 ? (
                    <div
                      aria-hidden="true"
                      className={cn(
                        "pointer-events-none absolute inset-x-[14%] bottom-0 z-0 flex flex-col-reverse overflow-hidden rounded-t-xs",
                        month.isCurrent && "pharos-funding-current-outline",
                      )}
                      style={{ height: pct(total), minHeight: 4 }}
                    >
                      {month.communityUsd > 0 ? (
                        <div
                          className={cn(
                            "w-full",
                            month.isCurrent ? "pharos-funding-donations-fill-current" : "pharos-funding-donations-fill",
                          )}
                          style={{ flexGrow: month.communityUsd, minHeight: 3 }}
                        />
                      ) : null}
                      {month.revenueUsd > 0 ? (
                        <div
                          className={cn(
                            "w-full",
                            month.isCurrent ? "pharos-funding-revenue-fill-current" : "pharos-funding-revenue-fill",
                            month.communityUsd > 0 && "border-b border-card",
                          )}
                          style={{ flexGrow: month.revenueUsd, minHeight: 3 }}
                        />
                      ) : null}
                    </div>
                  ) : null}
                  <span
                    aria-hidden="true"
                    className="pharos-numeric pointer-events-none absolute inset-x-0 z-10 hidden text-center text-2xs text-foreground sm:block"
                    style={{ bottom: `calc(${pct(total)} + 4px)` }}
                  >
                    {formatUsdWhole(total)}
                  </span>
                  <button
                    type="button"
                    aria-label={describeMonth(month)}
                    onMouseEnter={() => setActiveIndex(index)}
                    onFocus={() => setActiveIndex(index)}
                    onBlur={() => setActiveIndex((current) => (current === index ? null : current))}
                    onClick={() => setActiveIndex((current) => (current === index ? null : index))}
                    className="pharos-focus-ring absolute inset-0 z-10 cursor-pointer rounded-t-sm"
                  />
                  {isActive && activeMonth ? (
                    <ChartTooltipSurface
                      role="status"
                      className={cn(
                        "pointer-events-none absolute top-1 z-10 w-48 space-y-1 p-2.5",
                        tooltipAnchorClass(index, months.length),
                      )}
                    >
                      <TooltipLabel>
                        {activeMonth.isCurrent ? `${activeMonth.label} (so far)` : activeMonth.label}
                      </TooltipLabel>
                      <TooltipRow
                        color="var(--chart-series-slate)"
                        label="Donations"
                        value={formatUsdWhole(activeMonth.communityUsd)}
                      />
                      {hasRevenue || activeMonth.revenueUsd > 0 ? (
                        <TooltipRow
                          color="var(--chart-series-green)"
                          label="API revenue"
                          value={formatUsdWhole(activeMonth.revenueUsd)}
                        />
                      ) : null}
                      {activeMonth.revenueUsd > 0 ? (
                        <TooltipRow label="Combined" value={formatUsdWhole(total)} bold />
                      ) : null}
                      <TooltipRow
                        color="var(--chart-negative)"
                        label="Monthly cost"
                        value={activeMonth.costUsd == null ? "—" : formatUsdWhole(activeMonth.costUsd)}
                      />
                      <TooltipRow
                        label="Coverage"
                        value={activeMonth.costUsd == null ? "—" : formatCoveragePct(total, activeMonth.costUsd)}
                        bold
                      />
                      {activeNote ? (
                        <p className="border-t border-border/50 pt-1 text-3xs leading-snug text-muted-foreground">
                          {activeNote}
                        </p>
                      ) : null}
                    </ChartTooltipSurface>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
        <div
          aria-hidden="true"
          className="grid gap-1.5 pl-9 sm:gap-2.5 sm:pl-11"
          style={{ gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))` }}
        >
          {months.map((month, index) => (
            <span
              key={month.monthKey}
              className={cn(
                "truncate text-center text-2xs",
                month.isCurrent ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {shortMonth(month, index)}
            </span>
          ))}
        </div>
      </div>
      {hasCampaignContext ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Apr 23-May 15: Giveth campaign (the Jun 2026 spike reflects the matching payout received after it). Apr-Nov 2026 monthly costs include $1,500/month for Ike (growth &amp; comms).
        </p>
      ) : null}
      <DisclosurePanel
        variant="plain"
        className="text-xs"
        summary="Monthly figures"
        summaryClassName="font-normal text-muted-foreground hover:text-foreground"
        contentClassName="mt-0"
      >
        <TableFrame
          tableId="funding-monthly-figures"
          chrome="bare"
          className="mt-2 overflow-hidden rounded-lg border border-border/60"
          tableClassName="text-xs"
          tableProps={{
            "aria-label": hasRevenue
              ? "Community donations and API revenue against the monthly cost published for each month"
              : "Community donations against the monthly cost published for each month",
          }}
        >
          <TableHeader className="bg-muted/35">
            <TableRow rowIntent="static" className="hover:bg-transparent">
              <TableHead scope="col" className="h-8 px-3">Month</TableHead>
              <TableHead scope="col" className="h-8 px-3 text-right">Donations</TableHead>
              {hasRevenue ? <TableHead scope="col" className="h-8 px-3 text-right">API revenue</TableHead> : null}
              <TableHead scope="col" className="h-8 px-3 text-right">Monthly cost</TableHead>
              <TableHead scope="col" className="h-8 px-3 text-right">Coverage</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...months].reverse().map((month) => (
              <TableRow key={month.monthKey} rowIntent="static">
                <TableHead scope="row" className="h-auto px-3 py-2 font-medium text-foreground">
                  {month.isCurrent ? `${month.label} (so far)` : month.label}
                </TableHead>
                <TableCell className="pharos-numeric px-3 py-2 text-right">{formatUsdWhole(month.communityUsd)}</TableCell>
                {hasRevenue ? (
                  <TableCell className="pharos-numeric px-3 py-2 text-right">{formatUsdWhole(month.revenueUsd)}</TableCell>
                ) : null}
                <TableCell className="pharos-numeric px-3 py-2 text-right">
                  {month.costUsd == null ? "—" : formatUsdWhole(month.costUsd)}
                </TableCell>
                <TableCell className="pharos-numeric px-3 py-2 text-right">
                  {month.costUsd == null ? "—" : formatCoveragePct(monthTotal(month), month.costUsd)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </TableFrame>
      </DisclosurePanel>
    </figure>
  );
}
