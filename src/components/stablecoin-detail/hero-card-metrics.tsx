"use client";

import { FigureLeadText } from "./figure-lead-text";
import {
  formatBps,
  formatCurrency,
  formatPercentChange,
  formatSupply,
} from "@shared/lib/format";
import { pegCurrencySymbol } from "@shared/lib/peg-format";
import { getPegDeviationLevel } from "@shared/lib/classification";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { DetailQuote } from "@/lib/stablecoin-detail-view-model-types";
import { formatObservedPrice, hasObservedDisplayPrice } from "@/lib/current-peg";
import type { HeroCardViewModel } from "@/lib/stablecoin-detail-view-model";
import { confidenceClass } from "@/lib/confidence";
import { deviationColorClass } from "@/lib/severity-colors";
import { cn } from "@/lib/utils";

/** Label class shared by every hero metric cell — one casing across breakpoints. */
const HERO_METRIC_LABEL_CLASS = "text-sm font-medium text-muted-foreground";

/** A four-figure price (gold) reads as money: thousands separator and cents ("$3,834.22"). */
function groupFourFigurePrice(formatted: string): string {
  let start = 0;
  while (start < formatted.length && (formatted[start]! < "0" || formatted[start]! > "9")) start += 1;
  const value = Number(formatted.slice(start));
  if (start >= formatted.length || !Number.isFinite(value) || Math.abs(value) < 1000) return formatted;
  return `${formatted.slice(0, start)}${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Hero price string. Several peg symbols have no glyph in the mono face — CHF's
 * `₣` renders as a broken box — so any non-dollar peg carries its ISO code as a
 * prefix instead of its symbol. Dollar-denominated pegs keep `$`.
 */
export function formatHeroNativePrice(
  usdPrice: number | null | undefined,
  pegCurrency: string,
  pegRef: number | null,
  decimals?: number,
): string {
  const formatted = groupFourFigurePrice(formatObservedPrice(usdPrice, pegCurrency, pegRef, decimals));
  const symbol = pegCurrencySymbol(pegCurrency);
  if (symbol === "$" || !formatted.startsWith(symbol)) return formatted;
  return `${pegCurrency} ${formatted.slice(symbol.length)}`;
}

export interface HeroTertiaryMetricConfig {
  key: string;
  label: React.ReactNode;
  mobileLabel?: React.ReactNode;
  value: React.ReactNode;
  subValue?: string;
  colorClass?: string;
  /** The `xl` summary rail shows the same figure beside the hero, so the desktop cell steps aside there. */
  railTwin?: boolean;
}

export interface HeroSignalRailItem {
  key: string;
  label: string;
  primary: string;
  secondary: string | null;
  /** The release date of a saved value ("as of 2026-10-22"). */
  note?: string;
  href: string;
  colorClass: string;
  /** The live read is still in its first fetch: a neutral placeholder. */
  pending?: true;
}
export type HeroSupplyFields = Pick<HeroCardViewModel["market"], "supply" | "supplyTrend">;

type HeroMetricVariant = "cell" | "card" | "responsive";

function formatTrendPercent(current: number | null, previous: number | null): string {
  return current == null || previous == null ? "—" : formatPercentChange(current, previous);
}

function formatSupplyRestoredAsOf(coinData?: Pick<DetailQuote, "supplyRestored" | "supplyObservedAt">): string | null {
  return coinData?.supplyRestored === true && coinData.supplyObservedAt != null
    ? new Date(coinData.supplyObservedAt * 1000).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      })
    : null;
}

function SupplyRestoredNotice({ coinData, className }: { coinData?: Pick<DetailQuote, "supplyRestored" | "supplyObservedAt" | "supplyExcludedChains">; className: string }) {
  if (coinData?.supplyRestored !== true) {
    const excluded = coinData?.supplyExcludedChains;
    return excluded?.length ? <p className={className}>Partial supply · excludes {excluded.join(", ")}</p> : null;
  }
  // Neutral provenance: the header status chip owns material supply staleness (ADR-42).
  const supplyRestoredAsOf = formatSupplyRestoredAsOf(coinData);
  return <p className={cn(className, "text-muted-foreground")}>{supplyRestoredAsOf ? `Supply as of ${supplyRestoredAsOf}` : "Supply date unavailable"}</p>;
}

/**
 * One desktop figure cell. The label line has a fixed height (a help glyph
 * never pushes its figure down) and caveat notes follow the sub-line, so every
 * cell's figure and delta sit on the same lines.
 */
function CompactMetricCell({
  label,
  children,
  subline,
  note,
  className,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
  subline?: React.ReactNode;
  note?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-h-[8.25rem] border-b border-border/40 px-5 py-5 last:border-b-0 sm:px-6 lg:border-b-0 lg:border-r lg:last:border-r-0", className)}>
      <p className={cn(HERO_METRIC_LABEL_CLASS, "flex h-5 items-center")}>{label}</p>
      <div className="mt-3">{children}</div>
      {subline ? <div className="pharos-label mt-2">{subline}</div> : null}
      {note}
    </div>
  );
}

function formatPriceReferenceLine({
  deviationBps,
  pegReferenceUnavailable,
  referenceNote,
  isNavToken,
}: {
  deviationBps: number | null;
  pegReferenceUnavailable: boolean;
  referenceNote: string | null;
  isNavToken: boolean;
}): string {
  if (isNavToken) return "NAV token · no fixed peg";
  if (referenceNote) return referenceNote;
  if (pegReferenceUnavailable) return "Peg reference unavailable";
  return deviationBps == null ? "N/A" : formatBps(deviationBps);
}

export function HeroPriceMetric({
  variant,
  coin,
  coinData,
  price: { pegRef, deviationBps, pegReferenceUnavailable, referenceNote, isNavToken, limitedDepegCoverageNote, caveat },
}: HeroPriceMetricProps & { variant: HeroMetricVariant }) {
  const observed = hasObservedDisplayPrice(coinData);
  const pegCurrency = coin.flags.pegCurrency ?? "USD";
  const price = formatHeroNativePrice(observed ? coinData.price : null, pegCurrency, pegRef);
  // The label names the unit the formatter actually used: a "$" peg symbol or an
  // unusable reference falls back to the observed USD price, never a native one.
  const priceUnit = pegCurrencySymbol(pegCurrency) === "$"
    || pegRef == null || !Number.isFinite(pegRef) || pegRef <= 0
    ? "USD"
    : pegCurrency;
  const priceLabel = pegCurrency === "USD" ? "Price" : `Price (${priceUnit})`;
  // A frozen archive's price is its last observation, not a live peg reading.
  const frozenAt = coin.status === "frozen" ? coin.frozenAt ?? null : null;
  const referenceLine = !observed
    ? coin.status === "frozen"
      ? "Observed price unavailable"
      : "Observed price unavailable now"
    : frozenAt
      ? `Last observed · ${frozenAt}`
      : caveat
        ? `${formatPriceReferenceLine({ deviationBps, pegReferenceUnavailable, referenceNote, isNavToken })} · ${caveat}`
        : formatPriceReferenceLine({ deviationBps, pegReferenceUnavailable, referenceNote, isNavToken });
  // Only a peg deviation is a risk reading; every other reference line is neutral. The
  // price caveat calms only an at-peg deviation: an off-peg one keeps its tone beside it.
  const referenceClass = !observed || pegReferenceUnavailable || referenceNote || frozenAt || isNavToken || deviationBps == null
    || (caveat && getPegDeviationLevel(Math.abs(deviationBps)) === "healthy")
    ? "text-muted-foreground"
    : deviationColorClass(Math.abs(deviationBps));

  if (variant === "cell") {
    return (
      <CompactMetricCell
        label={priceLabel}
        subline={<span className={referenceClass}><FigureLeadText text={referenceLine} /></span>}
        note={limitedDepegCoverageNote ? (
          <p className="mt-2 max-w-[24ch] text-2xs leading-snug text-state-warn">
            {limitedDepegCoverageNote}
          </p>
        ) : null}
      >
        <p
          className={`pharos-numeric text-[2rem] font-semibold leading-none tracking-tight ${confidenceClass(observed ? coinData.priceConfidence : null)}`}
        >
          {price}
        </p>
      </CompactMetricCell>
    );
  }

  if (variant === "responsive") {
    return (
      <div className="min-w-0 rounded-lg border border-border/60 bg-background/45 px-3 py-2.5 lg:min-h-[8.25rem] lg:rounded-none lg:border-0 lg:border-r lg:border-border/40 lg:bg-transparent lg:px-6 lg:py-5">
        <p className={cn(HERO_METRIC_LABEL_CLASS, "lg:flex lg:h-5 lg:items-center")}>
          {priceLabel}
        </p>
        <p className={cn("break-words font-extrabold pharos-numeric tracking-tight text-xl lg:mt-3 lg:text-[2rem] lg:font-semibold lg:leading-none", confidenceClass(observed ? coinData.priceConfidence : null))}>
          {price}
        </p>
        <p className={cn("mt-1 text-xs lg:mt-2 lg:font-semibold lg:leading-tight", referenceClass)}>
          <FigureLeadText text={referenceLine} />
        </p>
        {limitedDepegCoverageNote ? (
          <p className="mt-1 text-2xs text-state-warn lg:mt-2 lg:max-w-[24ch] lg:leading-snug">{limitedDepegCoverageNote}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="min-w-0 pharos-inset px-3 py-2.5">
      <p className={HERO_METRIC_LABEL_CLASS}>
        {priceLabel}
      </p>
      <p className={`break-words font-extrabold pharos-numeric tracking-tight ${confidenceClass(observed ? coinData.priceConfidence : null)} text-xl`}>
        {price}
      </p>
      <p className={`mt-1 text-xs ${referenceClass}`}>{referenceLine}</p>
      {limitedDepegCoverageNote ? (
        <p className="mt-1 text-2xs text-state-warn">{limitedDepegCoverageNote}</p>
      ) : null}
    </div>
  );
}

interface HeroMarketCapMetricProps {
  variant: HeroMetricVariant;
  coin: StablecoinMeta;
  coinData?: Pick<DetailQuote, "supplyRestored" | "supplyObservedAt" | "supplyExcludedChains">;
  mcap: number | null;
  safePrevDay: number | null;
  prevDayTrendClass: string;
  /** A frozen archive's figures are its last observation: the date replaces live-looking deltas. */
  lastObserved?: string | null;
}

/** A frozen archive's last-observation line, in the price cell's words; null for a live coin. */
function formatLastObserved(coin: Pick<StablecoinMeta, "status" | "frozenAt">): string | null {
  if (coin.status !== "frozen") return null;
  return coin.frozenAt ? `Last observed · ${coin.frozenAt}` : "Last observed";
}

function HeroMarketCapMetric({
  variant,
  coin,
  coinData,
  mcap,
  safePrevDay,
  prevDayTrendClass,
  lastObserved = null,
}: HeroMarketCapMetricProps) {
  // A non-dollar coin's cap is still counted in USD; the label says so, as the
  // price label names its unit.
  const label = coin.flags.pegCurrency === "USD" ? "Market cap" : "Market cap (USD)";
  if (variant === "cell") {
    return (
      <CompactMetricCell
        label={label}
        subline={lastObserved ? (
          <span className="text-muted-foreground"><FigureLeadText text={lastObserved} /></span>
        ) : (
          <span className={`pharos-numeric ${prevDayTrendClass}`}>
            {formatTrendPercent(mcap, safePrevDay)} <span className="text-muted-foreground">24H</span>
          </span>
        )}
        note={<SupplyRestoredNotice coinData={coinData} className="mt-2 text-2xs text-state-warn" />}
      >
        <p className="pharos-numeric text-[2rem] font-semibold leading-none tracking-tight">{mcap != null ? formatCurrency(mcap) : "—"}</p>
      </CompactMetricCell>
    );
  }

  if (variant === "responsive") {
    return (
      <div className="min-w-0 rounded-lg border border-border/60 bg-background/45 px-3 py-2.5 lg:min-h-[8.25rem] lg:rounded-none lg:border-0 lg:border-r lg:border-border/40 lg:bg-transparent lg:px-6 lg:py-5">
        <p className={cn(HERO_METRIC_LABEL_CLASS, "lg:flex lg:h-5 lg:items-center")}>{label}</p>
        <p className="font-bold pharos-numeric tracking-tight text-lg lg:mt-3 lg:text-[2rem] lg:font-semibold lg:leading-none">
          {mcap != null ? formatCurrency(mcap) : "—"}
        </p>
        {lastObserved ? (
          <p className="mt-1 text-xs text-muted-foreground lg:mt-2 lg:font-semibold lg:leading-tight">
            <FigureLeadText text={lastObserved} />
          </p>
        ) : (
          <p className={cn("mt-1 text-xs pharos-numeric lg:mt-2 lg:font-semibold lg:leading-tight", prevDayTrendClass)}>
            {formatTrendPercent(mcap, safePrevDay)} <span className="text-muted-foreground">24H</span>
          </p>
        )}
        <SupplyRestoredNotice coinData={coinData} className="mt-0.5 text-2xs text-state-warn lg:mt-2" />
      </div>
    );
  }

  return (
    <div className="min-w-0 pharos-inset px-3 py-2.5">
      <p className={HERO_METRIC_LABEL_CLASS}>{label}</p>
      <p className="font-bold pharos-numeric tracking-tight text-lg">{mcap != null ? formatCurrency(mcap) : "—"}</p>
      {lastObserved ? (
        <p className="mt-1 text-xs text-muted-foreground">{lastObserved}</p>
      ) : (
        <p className={`mt-1 text-xs pharos-numeric ${prevDayTrendClass}`}>
          {formatTrendPercent(mcap, safePrevDay)} <span className="text-muted-foreground">24h</span>
        </p>
      )}
      <SupplyRestoredNotice coinData={coinData} className="mt-0.5 text-2xs text-state-warn" />
    </div>
  );
}

export function HeroSupplyMetric({
  variant = "cell",
  supply,
  supplyTrend: { current, safePrevWeek, prevWeekTrendClass, hasPrevMonth, safePrevMonth, prevMonthTrendClass },
  coinSymbol,
  wide = false,
  lastObserved = null,
  lastAtLg = false,
  lastAtXl = false,
}: HeroSupplyFields & {
  coinSymbol: string;
  variant?: HeroMetricVariant;
  /** Card variant: span two of the row's four tracks from sm (see `HeroMarketMetricGrid`). */
  wide?: boolean;
  /** A frozen archive's last-observation line, shown instead of the 7D/30D deltas. */
  lastObserved?: string | null;
  /** Responsive variant: hide the right border at lg+ when Supply closes the row. */
  lastAtLg?: boolean;
  /** Responsive variant: hide the right border at xl+ when the 4th cell is a rail twin. */
  lastAtXl?: boolean;
}) {
  if (variant === "cell") {
    return (
      <CompactMetricCell
        label="Supply"
        subline={lastObserved ? (
          <span className="text-muted-foreground"><FigureLeadText text={lastObserved} /></span>
        ) : (
          <span className="pharos-numeric">
            <span className={prevWeekTrendClass}>{formatTrendPercent(current, safePrevWeek)}</span>
            <span className="text-muted-foreground"> 7D</span>
            {hasPrevMonth ? (
              <>
                <span className="text-muted-foreground"> · </span>
                <span className={prevMonthTrendClass}>{formatTrendPercent(current, safePrevMonth)}</span>
                <span className="text-muted-foreground"> 30D</span>
              </>
            ) : null}
          </span>
        )}
      >
        <p className="pharos-numeric text-[2rem] font-semibold leading-none tracking-tight">
          {supply != null ? formatSupply(supply) : "—"}{" "}
          <span className="text-sm text-muted-foreground">{coinSymbol}</span>
        </p>
      </CompactMetricCell>
    );
  }

  if (variant === "responsive") {
    return (
      <div
        className={cn(
          "col-span-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 rounded-lg border border-border/60 bg-background/45 px-3 py-2.5 sm:block",
          !wide && "sm:col-span-1",
          "lg:col-span-1 lg:block lg:min-h-[8.25rem] lg:rounded-none lg:border-0 lg:border-r lg:border-border/40 lg:bg-transparent lg:px-6 lg:py-5",
          lastAtLg && "lg:border-r-0",
          lastAtXl && "xl:border-r-0",
        )}
      >
        <p className={cn(HERO_METRIC_LABEL_CLASS, "lg:flex lg:h-5 lg:items-center")}>Supply</p>
        <p className="break-words text-lg font-bold pharos-numeric tracking-tight lg:mt-3 lg:text-[2rem] lg:font-semibold lg:leading-none">
          {supply != null ? formatSupply(supply) : "—"}{" "}
          <span className="text-xs font-semibold text-muted-foreground lg:text-sm">{coinSymbol}</span>
        </p>
        {lastObserved ? (
          <p className="mt-1 text-xs text-muted-foreground lg:mt-2 lg:font-semibold lg:leading-tight">
            <FigureLeadText text={lastObserved} />
          </p>
        ) : (
          <p className="mt-1 text-xs pharos-numeric lg:mt-2 lg:font-semibold lg:leading-tight">
            <span className={prevWeekTrendClass}>{formatTrendPercent(current, safePrevWeek)}</span>
            <span className="text-muted-foreground"> 7D</span>
            {hasPrevMonth ? (
              <>
                <span className="text-muted-foreground"> · </span>
                <span className={prevMonthTrendClass}>{formatTrendPercent(current, safePrevMonth)}</span>
                <span className="text-muted-foreground"> 30D</span>
              </>
            ) : null}
          </p>
        )}
      </div>
    );
  }

  // Same inset cell as Price and Market cap: one figure, its deltas under it.
  return (
    <div className={cn("col-span-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 pharos-inset px-3 py-2.5 sm:block", !wide && "sm:col-span-1")}>
      <p className={HERO_METRIC_LABEL_CLASS}>Supply</p>
      <p className="break-words text-lg font-bold pharos-numeric tracking-tight">
        {supply != null ? formatSupply(supply) : "—"}{" "}
        <span className="text-xs font-semibold text-muted-foreground">{coinSymbol}</span>
      </p>
      {lastObserved ? (
        <p className="mt-1 text-xs text-muted-foreground">{lastObserved}</p>
      ) : (
        <p className="mt-1 text-xs pharos-numeric">
          <span className={prevWeekTrendClass}>{formatTrendPercent(current, safePrevWeek)}</span>
          <span className="text-muted-foreground"> 7d</span>
          {hasPrevMonth ? (
            <>
              <span className="text-muted-foreground"> · </span>
              <span className={prevMonthTrendClass}>{formatTrendPercent(current, safePrevMonth)}</span>
              <span className="text-muted-foreground"> 30d</span>
            </>
          ) : null}
        </p>
      )}
    </div>
  );
}

function HeroCompactTertiaryCell({ metric }: { metric: HeroTertiaryMetricConfig }) {
  return (
    <CompactMetricCell
      label={metric.label}
      subline={metric.subValue ? <span><FigureLeadText text={metric.subValue} /></span> : null}
      className={metric.railTwin ? "xl:hidden" : undefined}
    >
      <p
        className={`pharos-numeric text-[2rem] font-semibold leading-none tracking-tight ${metric.colorClass ?? "text-foreground"}`}
      >
        {metric.value}
      </p>
    </CompactMetricCell>
  );
}
interface HeroMarketMetricGridProps extends HeroPriceMetricProps {
  variant: HeroMetricVariant;
  market: HeroCardViewModel["market"];
  tertiaryMetric?: HeroTertiaryMetricConfig;
  /** Card/responsive variant: how many signal tiles sit under this row, so both rows share column edges. */
  tertiaryCount?: number;
  /** Responsive variant: whether a fourth desktop cell sits beside Supply at lg. */
  hasFourthDesktop?: boolean;
  /** Responsive variant: whether the fourth desktop cell steps aside at xl (rail twin). */
  fourthIsRailTwin?: boolean;
  coinData: HeroPriceMetricProps["coinData"] & Pick<DetailQuote, "supplyRestored" | "supplyObservedAt" | "supplyExcludedChains">;
}

export function HeroMarketMetricGrid({
  variant,
  coin,
  coinData,
  price,
  market,
  tertiaryMetric,
  tertiaryCount = 0,
  hasFourthDesktop = false,
  fourthIsRailTwin = false,
}: HeroMarketMetricGridProps) {
  const supplyFields: HeroSupplyFields = { supply: market.supply, supplyTrend: market.supplyTrend };
  const lastObserved = formatLastObserved(coin);

  if (variant === "responsive") {
    const quarters = tertiaryCount === 2 || tertiaryCount === 4;
    return (
      <div className={cn("grid grid-cols-2 gap-2.5 sm:gap-3 lg:contents", quarters ? "sm:grid-cols-4" : "sm:grid-cols-3")}>
        <HeroPriceMetric variant="responsive" coin={coin} coinData={coinData} price={price} />
        <HeroMarketCapMetric
          variant="responsive"
          coin={coin}
          coinData={coinData}
          mcap={market.mcap}
          safePrevDay={market.safePrevDay}
          prevDayTrendClass={market.prevDayTrendClass}
          lastObserved={lastObserved}
        />
        <HeroSupplyMetric
          variant="responsive"
          coinSymbol={coin.symbol}
          wide={quarters}
          lastObserved={lastObserved}
          lastAtLg={!hasFourthDesktop}
          lastAtXl={!hasFourthDesktop || fourthIsRailTwin}
          {...supplyFields}
        />
        {tertiaryMetric ? (
          <div className="hidden lg:contents">
            <HeroCompactTertiaryCell metric={tertiaryMetric} />
          </div>
        ) : null}
      </div>
    );
  }

  if (variant === "card") {
    // Phone: Price · Market cap, then Supply across. From sm one row on the
    // signal row's column edges: thirds over three signals, quarters (Supply
    // spanning two) over two or four.
    const quarters = tertiaryCount === 2 || tertiaryCount === 4;
    return (
      <div className={quarters ? "grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-3" : "grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3"}>
        <HeroPriceMetric variant="card" coin={coin} coinData={coinData} price={price} />
        <HeroMarketCapMetric
          variant="card"
          coin={coin}
          coinData={coinData}
          mcap={market.mcap}
          safePrevDay={market.safePrevDay}
          prevDayTrendClass={market.prevDayTrendClass}
          lastObserved={lastObserved}
        />
        <HeroSupplyMetric variant="card" coinSymbol={coin.symbol} wide={quarters} lastObserved={lastObserved} {...supplyFields} />
      </div>
    );
  }

  return (
    // A rail-twin fourth cell steps aside at xl, where Supply closes the row.
    <div
      className={cn(
        "grid",
        !tertiaryMetric ? "lg:grid-cols-3" : tertiaryMetric.railTwin ? "lg:grid-cols-4 xl:grid-cols-3 xl:[&>*:nth-child(3)]:border-r-0" : "lg:grid-cols-4",
      )}
    >
      <HeroPriceMetric variant="cell" coin={coin} coinData={coinData} price={price} />
      <HeroMarketCapMetric
        variant="cell"
        coin={coin}
        coinData={coinData}
        mcap={market.mcap}
        safePrevDay={market.safePrevDay}
        prevDayTrendClass={market.prevDayTrendClass}
        lastObserved={lastObserved}
      />
      <HeroSupplyMetric variant="cell" coinSymbol={coin.symbol} lastObserved={lastObserved} {...supplyFields} />
      {tertiaryMetric ? <HeroCompactTertiaryCell metric={tertiaryMetric} /> : null}
    </div>
  );
}

/**
 * A signal tile. Label, figure and sub-line sit in the same place on every
 * tile (the label line has a fixed height, so a help glyph never pushes its
 * figure down); only a risk reading tints its figure. When `isDesktopFourth`
 * is set, the same single DOM node morphs into the desktop 4th cell at `lg+`
 * instead of duplicating the metric in SSR HTML.
 */
function MetricChip({
  label,
  mobileLabel,
  value,
  subValue,
  colorClass = "text-foreground",
  isDesktopFourth = false,
  railTwin = false,
  responsiveDesktop = false,
}: {
  label: React.ReactNode;
  mobileLabel?: React.ReactNode;
  value: React.ReactNode;
  subValue?: string;
  colorClass?: string;
  isDesktopFourth?: boolean;
  railTwin?: boolean;
  responsiveDesktop?: boolean;
}) {
  if (isDesktopFourth) {
    return (
      <div
        className={cn(
          "flex min-h-[5.25rem] min-w-0 flex-col rounded-lg border border-border/60 bg-background/45 px-2 py-2 sm:px-3",
          "lg:block lg:min-h-[8.25rem] lg:rounded-none lg:border-0 lg:bg-transparent lg:px-6 lg:py-5",
          railTwin && "xl:hidden",
        )}
      >
        <p className="pharos-label flex h-6 min-w-0 items-center whitespace-nowrap lg:h-5 lg:text-sm lg:font-medium">
          {mobileLabel != null ? (
            <>
              <span className="min-w-0 lg:hidden">{mobileLabel}</span>
              <span className="hidden lg:inline">{label}</span>
            </>
          ) : (
            label
          )}
        </p>
        <p
          className={cn(
            "text-lg font-bold leading-tight pharos-numeric lg:mt-3 lg:text-[2rem] lg:font-semibold lg:leading-none lg:tracking-tight",
            colorClass,
          )}
        >
          {value}
        </p>
        {subValue ? (
          <p
            className="mt-0.5 truncate text-2xs leading-snug text-muted-foreground lg:mt-2 lg:overflow-visible lg:text-clip lg:whitespace-normal lg:text-xs lg:font-semibold lg:leading-tight"
            title={subValue}
          >
            <FigureLeadText text={subValue} />
          </p>
        ) : null}
      </div>
    );
  }

  return (
    // Passive stat tile — deliberately NOT .pharos-control-pill, which is
    // reserved for interactive controls.
    <div
      className={cn(
        "flex min-h-[5.25rem] min-w-0 flex-col rounded-lg border border-border/60 bg-background/45 px-2 py-2 sm:px-3",
        responsiveDesktop && "lg:hidden",
      )}
    >
      <span className="pharos-label flex h-6 min-w-0 items-center whitespace-nowrap">{mobileLabel ?? label}</span>
      <span className={`text-lg font-bold leading-tight pharos-numeric ${colorClass}`}>{value}</span>
      {subValue ? (
        <span className="mt-0.5 truncate text-2xs leading-snug text-muted-foreground" title={subValue}>
          {subValue}
        </span>
      ) : null}
    </div>
  );
}

// Signal-row columns by tile count: never a lone tile across the row. From sm
// the edges match the market row above (thirds or quarters).
const TERTIARY_GRID_COLUMNS: Record<number, string> = {
  1: "grid-cols-1",
  2: "grid-cols-2",
  3: "grid-cols-3",
  4: "grid-cols-2 sm:grid-cols-4",
};

export function HeroTertiaryMetrics({
  metrics,
  fourthMetricKey = null,
  responsiveDesktop = false,
}: {
  metrics: HeroTertiaryMetricConfig[];
  fourthMetricKey?: string | null;
  responsiveDesktop?: boolean;
}) {
  return (
    <>
      {metrics.length > 0 ? (
        <div
          className={cn(
            "mt-2.5 grid gap-2.5 sm:mt-3 sm:gap-3",
            TERTIARY_GRID_COLUMNS[metrics.length],
            responsiveDesktop && "lg:contents",
          )}
        >
          {metrics.map((metric) => {
            const isDesktopFourth = responsiveDesktop && fourthMetricKey === metric.key;
            return (
              <MetricChip
                key={metric.key}
                label={metric.label}
                mobileLabel={metric.mobileLabel}
                value={metric.value}
                subValue={metric.subValue}
                colorClass={metric.colorClass}
                isDesktopFourth={isDesktopFourth}
                railTwin={metric.railTwin}
                responsiveDesktop={responsiveDesktop}
              />
            );
          })}
        </div>
      ) : null}
    </>
  );
}

interface HeroPriceMetricProps {
  coin: StablecoinMeta;
  coinData: Pick<DetailQuote, "price" | "priceSource" | "priceObservedAtMode" | "priceConfidence">;
  price: HeroCardViewModel["price"];
}

