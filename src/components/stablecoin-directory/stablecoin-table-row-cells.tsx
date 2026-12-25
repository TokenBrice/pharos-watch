"use client";

import Link from "next/link";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { Star } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { CoinStateChip, describeCoinState } from "@/components/coin-state-chip";
import { TableCell } from "@/components/table";
import { DeviationIcon } from "@/components/severity-icon";
import { MintAuthorityScoreBadge } from "@/components/safety-scores/mint-authority-score-badge";
import { SafetyGradeQualifierLabels } from "@/components/safety-scores/safety-grade-qualifier-labels";
import { RowSparkline } from "@/components/row-sparkline";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { StablecoinIdentityTransition } from "@/components/view-transitions";
import type { StablecoinTableRowModel } from "@/components/stablecoin-directory/stablecoin-table-row-model";
import type { StablecoinTableRowCellProps } from "@/components/stablecoin-directory/stablecoin-table-row-types";
import { confidenceClass } from "@/lib/confidence";
import { getScoreColor, pegScoreColor } from "@/lib/severity-colors";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { BACKING_BADGE_STYLES, BACKING_LABELS_SHORT, DIRECTION_TONE_CLASSES, FREEZE_STATUS_TAXONOMY, GOVERNANCE_BADGE_STYLES, GOVERNANCE_LABELS_SHORT, QUALITY_TIER_3_CLASSES, normalizeFreezeStatusFromReview, type FreezeStatusKey } from "@shared/lib/classification";
import { formatBps, formatCurrency, formatPercentChange, roundForDisplay } from "@shared/lib/format";
import { getNetColor } from "@shared/lib/classification/flows";
import { getSafetyGradeBadgeClassName } from "@/lib/report-card-ui";
import { describePartialEvidence, formatPartialEvidenceGap } from "@/lib/safety-score-reason-labels";

interface RowCellsProps {
  row: StablecoinTableRowCellProps;
  model: StablecoinTableRowModel;
}

function MiniSparkline({ values }: { values: (number | null)[] }) {
  if (values.every((value) => value == null || value === 0)) return null;
  const first = values.find((value) => value != null);
  const last = values[values.length - 1];
  const trending = first != null && last != null && last >= first;

  return <RowSparkline
    data={values}
    width={40}
    height={16}
    inset={{ top: 0, right: 0, bottom: 0, left: 0 }}
    strokeWidth={1.5}
    yRangeMode="flat-unit"
    pointPrecision={null}
    nonScalingStroke={false}
    minPoints={2}
    fill={false}
    decorative
    positiveColor={trending ? "var(--state-positive-solid)" : "var(--state-danger-solid)"}
    ariaLabel="7-day USD market-cap trend"
    className="mr-1"
    emptyContent={null}
  />;
}

function PinnedCell({ row, model }: RowCellsProps) {
  if (!row.showPinnedControl) return null;
  return (
    <TableCell className={row.mobileSummary ? "row-span-3 overflow-visible text-center" : "overflow-visible px-1 text-center"}>
      {row.onTogglePinned ? (
        <button
          type="button"
          aria-label={`${row.isPinned ? "Unstar" : "Star"} ${row.coin.symbol}`}
          aria-pressed={row.isPinned}
          title={`${row.isPinned ? "Unstar" : "Star"} ${row.coin.symbol}`}
          className={`pharos-focus-ring inline-flex items-center justify-center rounded-md transition-colors ${
            row.isPinned
              ? "bg-state-warn-subtle text-state-warn-bright hover:bg-state-warn-solid/15"
              : "text-muted-foreground opacity-80 hover:text-foreground lg:pointer-fine:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100"
          } ${model.isOverview ? "size-11 opacity-100 group-hover:opacity-100 focus-visible:opacity-100 md:size-6" : "size-11 lg:size-6"}`}
          onClick={(event) => {
            event.stopPropagation();
            row.onTogglePinned?.(row.coin.id);
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Star
            className={`h-3.5 w-3.5 ${row.isPinned ? "fill-current" : ""}`}
            aria-hidden
          />
        </button>
      ) : null}
    </TableCell>
  );
}

function MobileRiskSummary({ model }: { model: StablecoinTableRowModel }) {
  const isUngradedFund = model.isTokenizedFund && model.reportCard?.ratingStatus !== "pipeline-gap";
  const partial = !isUngradedFund && model.reportCard ? describePartialEvidence(model.reportCard) : null;
  return (
    <span
      className={`mt-1 min-w-0 flex-wrap items-center gap-1 ${model.isOverview ? "flex md:hidden" : "flex lg:hidden"}`}
      role="group"
      aria-label="Mobile risk summary"
    >
      {isUngradedFund ? (
        <span
          className="inline-flex h-5 items-center justify-center rounded-sm border border-border/60 bg-muted/40 px-1.5 text-3xs font-medium leading-none text-muted-foreground"
          title="Tokenized fund — not graded on Safety Score"
        >
          Not graded
        </span>
      ) : model.reportCard ? (
        <span
          className={`inline-flex h-5 min-w-5 items-center justify-center rounded-sm border px-1 pharos-numeric text-3xs font-semibold leading-none ${getSafetyGradeBadgeClassName(model.reportCard.grade)}`}
          title={`${model.reportCard.grade === null ? "Pipeline gap" : `Safety grade ${model.reportCard.grade}`}${partial ? ` · ${partial.summary}` : ""}`}
        >
          {model.reportCard.grade ?? "Pipeline gap"}
        </span>
      ) : (
        <span className="inline-flex h-5 items-center rounded-sm border border-border/60 px-1 text-3xs text-muted-foreground">
          —
        </span>
      )}
      {!isUngradedFund && model.reportCard ? (
        <SafetyGradeQualifierLabels
          provisional={model.reportCard.provisional}
          gradeHoldRawGrade={model.reportCard.gradeHold?.rawGrade ?? null}
          variant="text"
        />
      ) : null}
      {partial ? (
        <span className="whitespace-normal text-3xs text-muted-foreground" title={partial.summary}>
          {partial.gaps.map(formatPartialEvidenceGap).join(" · ")}
        </span>
      ) : null}
      <span className="inline-flex h-5 items-center rounded-sm border border-border/60 bg-background/60 px-1.5 text-3xs text-muted-foreground">
        Peg{" "}
        <span className={`ml-1 pharos-numeric ${model.pegScore !== null ? pegScoreColor(model.pegScore) : "text-muted-foreground"}`}>
          {model.pegScore !== null ? model.pegScore : "—"}
        </span>
      </span>
      <span className="inline-flex h-5 items-center rounded-sm border border-border/60 bg-background/60 px-1.5 text-3xs text-muted-foreground">
        Liq{" "}
        <span className={`ml-1 pharos-numeric ${model.liquidityScore !== null ? getScoreColor(model.liquidityScore) : "text-muted-foreground"}`}>
          {model.liquidityScore !== null ? model.liquidityScore : "—"}
        </span>
      </span>
      <span
        className="inline-flex h-5 items-center rounded-sm border border-border/60 bg-background/60 px-1.5 text-3xs text-muted-foreground"
        title={model.mintAuthorityScore.detail}
      >
        Mint{" "}
        <span className={`ml-1 pharos-numeric ${model.mintAuthorityScore.textClassName}`}>
          {model.mintAuthorityScore.score != null ? model.mintAuthorityScore.score : "NR"}
        </span>
      </span>
    </span>
  );
}

function IdentityCells({ row, model }: RowCellsProps) {
  const state = row.coinState ? describeCoinState(row.coinState) : null;
  return (
    <>
      {row.isVisible("rank") ? (
        <TableCell className="text-right text-muted-foreground text-xs pharos-numeric">{row.rank}</TableCell>
      ) : null}
      {row.isVisible("name") ? (
        <TableCell className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
          <div className="flex items-center">
            <StablecoinIdentityTransition id={row.coin.id}>
              <Link
                href={buildStablecoinUrl(row.coin.id)}
                className={`pharos-focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-md font-medium ${model.isOverview ? "px-0 py-0" : "px-1 py-1 hover:bg-muted/35"}`}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
                onMouseEnter={() => row.onPrefetch(row.coin.id)}
                aria-label={`View ${row.coin.name} (${row.coin.symbol}) details${model.variantContext ? `, ${model.variantContext}` : ""}${state ? `, ${state.label}${state.detail ? `: ${state.detail}` : ""}` : ""}`}
                data-stablecoin-detail-link="true"
              >
                <StablecoinLogo
                  src={row.logos?.[row.coin.id]}
                  name={row.coin.name}
                  size={row.densityConfig.iconSize}
                  loading={row.eagerLogo ? "eager" : "lazy"}
                />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>{row.coin.symbol}</span>
                    {model.variantDisplay ? (
                      <span
                        className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-3xs font-semibold ${model.variantDisplay.badgeClass}${model.isCompactDensity ? "" : " leading-none"}`}
                        aria-label={model.variantContext ?? undefined}
                      >
                        {model.variantDisplay.shortLabel}
                      </span>
                    ) : null}
                    {row.coinState ? <CoinStateChip state={row.coinState} className="whitespace-normal" /> : null}
                  </span>
                  <span className={`max-w-[140px] truncate text-xs text-muted-foreground ${model.isOverview ? "hidden md:block" : "hidden lg:block"}`}>
                    {row.coin.name}
                  </span>
                </span>
              </Link>
            </StablecoinIdentityTransition>
          </div>
          {row.mobileSummary ? null : <MobileRiskSummary model={model} />}
        </TableCell>
      ) : null}
    </>
  );
}

/** Direction from the printed two-decimal percentage: a rounded zero gets no arrow. */
function changeArrow(changePct: number): string {
  const rounded = roundForDisplay(changePct, 2);
  return rounded > 0 ? "↑ " : rounded < 0 ? "↓ " : "";
}

/** Compact label for narrow fixed-layout Peg cells; full prose stays in title + sr-only. */
function formatCompactReferenceNote(note: string): string {
  if (/closed/i.test(note)) return "Mkt closed";
  if (/not yet updated|stale/i.test(note)) return "Ref stale";
  return note;
}

function MarketCells({ row, model }: RowCellsProps) {
  return (
    <>
      {row.isVisible("price") ? (
        <TableCell className="px-2 text-right pharos-numeric whitespace-normal [overflow-wrap:anywhere]">
          <span className={confidenceClass(isObservedPrice(row.coin) ? row.coin.priceConfidence : null)}>{model.priceCell}</span>
        </TableCell>
      ) : null}
      {row.isVisible("peg") ? (
        <TableCell className="px-2 text-right pharos-numeric whitespace-normal">
          {model.meta?.flags.navToken ? (
            <span
              className="text-muted-foreground"
              title="Variable net asset value per token"
            >
              NAV
            </span>
          ) : (
            <span className={`inline-flex max-w-full items-center gap-0.5 ${model.pegDeviationColorClass}`}>
              {model.absPegDeviationBps !== null ? <DeviationIcon absBps={model.absPegDeviationBps} /> : null}
              {model.referenceNote ? (
                <span title={model.referenceNote}>
                  <span aria-hidden="true">{formatCompactReferenceNote(model.referenceNote)}</span>
                  <span className="sr-only">{model.referenceNote}</span>
                </span>
              ) : model.pegDeviationBps == null ? "N/A" : formatBps(model.pegDeviationBps)}
            </span>
          )}
        </TableCell>
      ) : null}
      {row.isVisible("mcap") ? (
        <TableCell className="px-2 text-right pharos-numeric whitespace-normal">
          {row.mobileSummary ? <span aria-hidden="true" className="mr-1 font-sans text-xs text-muted-foreground">Cap</span> : null}
          {model.circulating == null ? <span className="text-muted-foreground" title="Supply unavailable">—</span> : formatCurrency(model.circulating)}
        </TableCell>
      ) : null}
      {row.isVisible("change24h") ? (
        <TableCell className="px-2 text-right pharos-numeric text-sm whitespace-normal [overflow-wrap:anywhere]">
          {row.mobileSummary ? <span aria-hidden="true" className="mr-1 font-sans text-xs text-muted-foreground">24h</span> : null}
          <span className={model.change24h == null ? "text-muted-foreground" : getNetColor(roundForDisplay(model.change24h, 2), {
            positiveClass: DIRECTION_TONE_CLASSES.up,
            negativeClass: DIRECTION_TONE_CLASSES.down,
          })}>
            {model.change24h != null && model.circulating != null && model.prevDay != null ? (
              <>{changeArrow(model.change24h)}{formatPercentChange(model.circulating, model.prevDay)}</>
            ) : "—"}
          </span>
        </TableCell>
      ) : null}
      {row.isVisible("change7d") ? (
        <TableCell className="px-2 text-right pharos-numeric text-sm whitespace-normal [overflow-wrap:anywhere]">
          <span className={model.change7d == null ? "text-muted-foreground" : getNetColor(roundForDisplay(model.change7d, 2), {
            positiveClass: DIRECTION_TONE_CLASSES.up,
            negativeClass: DIRECTION_TONE_CLASSES.down,
          })}>
            {model.change7d != null && model.circulating != null && model.prevWeek != null ? (
              <>
                <span className="hidden lg:inline"><MiniSparkline values={model.supplySparklineValues} /></span>
                {changeArrow(model.change7d)}{formatPercentChange(model.circulating, model.prevWeek)}
              </>
            ) : "—"}
          </span>
        </TableCell>
      ) : null}
    </>
  );
}

const FREEZE_CELL_CLASSES: Record<FreezeStatusKey, string> = {
  direct: QUALITY_TIER_3_CLASSES.bad.text,
  upstream: QUALITY_TIER_3_CLASSES.watch.text,
  possible: QUALITY_TIER_3_CLASSES.watch.text,
  "none-known": QUALITY_TIER_3_CLASSES.good.text,
};

function RiskCells({ row, model }: RowCellsProps) {
  const freezeStatus = normalizeFreezeStatusFromReview(model.blacklistStatus);
  const isUngradedFund = model.isTokenizedFund && model.reportCard?.ratingStatus !== "pipeline-gap";
  const partial = !isUngradedFund && model.reportCard ? describePartialEvidence(model.reportCard) : null;
  const stabilityCell = model.meta?.flags.navToken || model.pegScore === null
    ? <span className="text-muted-foreground">—</span>
    : <span className={pegScoreColor(model.pegScore)}>{model.pegScore}</span>;
  const liquidityCell = model.liquidityScore === null
    ? <span className="text-muted-foreground">—</span>
    : <span className={getScoreColor(model.liquidityScore)}>{model.liquidityScore}</span>;

  return (
    <>
      {row.isVisible("grade") ? (
        <TableCell className="px-3 py-2 text-center">
          {isUngradedFund ? (
            <Badge
              variant="outline"
              className="rounded-full border-border/60 bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground"
              title="Tokenized fund — not graded on Safety Score"
            >
              Not graded
            </Badge>
          ) : model.reportCard ? (
            <>
            <Badge
              variant="outline"
              className={`rounded-full px-2 py-0.5 pharos-numeric text-xs font-semibold transition-all duration-200 ${getSafetyGradeBadgeClassName(model.reportCard.grade)} ${model.reportCard.grade !== null && ["D", "F"].includes(model.reportCard.grade) ? "animate-risk-pulse border-state-danger-solid/60 bg-state-danger-solid/5" : ""}`}
              title={`${model.reportCard.grade === null ? "Pipeline gap" : `Pharos grade: ${model.reportCard.grade}`}${model.reportCard.score !== null ? ` (${model.reportCard.score}/100)` : ""}`}
            >
              {model.reportCard.grade ?? "Pipeline gap"}
            </Badge>
            <SafetyGradeQualifierLabels
              provisional={model.reportCard.provisional}
              gradeHoldRawGrade={model.reportCard.gradeHold?.rawGrade ?? null}
              variant="text"
            />
            {partial ? (
              <span className="block text-3xs text-muted-foreground" title={partial.summary}>
                {partial.gaps.map(formatPartialEvidenceGap).join(" · ")}
              </span>
            ) : null}
            </>
          ) : null}
        </TableCell>
      ) : null}
      {row.isVisible("stability") ? <TableCell className="text-right pharos-numeric text-sm">{stabilityCell}</TableCell> : null}
      {row.isVisible("liquidity") ? <TableCell className="text-right pharos-numeric text-sm">{liquidityCell}</TableCell> : null}
      {row.isVisible("blacklistable") ? (
        <TableCell className="text-center pharos-numeric text-sm">
          {freezeStatus === null ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <span className={FREEZE_CELL_CLASSES[freezeStatus]}>{FREEZE_STATUS_TAXONOMY[freezeStatus].shortLabel}</span>
          )}
        </TableCell>
      ) : null}
      {row.isVisible("mintAuthority") ? (
        <TableCell className="text-center">
          <MintAuthorityScoreBadge
            scoreLabel={model.mintAuthorityScore.scoreLabel}
            detail={model.mintAuthorityScore.detail}
            reviewBucketLabel={model.mintAuthorityStatus.spokenLabel}
            badgeClassName={model.mintAuthorityScore.badgeClassName}
          />
        </TableCell>
      ) : null}
      {row.isVisible("backing") ? (
        <TableCell className="text-center">
          {model.meta ? (
            <Badge variant="outline" className={`text-xs ${BACKING_BADGE_STYLES[model.meta.flags.backing]?.cls ?? ""}`}>
              {BACKING_LABELS_SHORT[model.meta.flags.backing]}
            </Badge>
          ) : null}
        </TableCell>
      ) : null}
      {row.isVisible("type") ? (
        <TableCell className="text-center">
          {model.meta ? (
            <Badge
              variant="outline"
              className={`rounded-full px-2 py-0.5 text-2xs font-semibold ${GOVERNANCE_BADGE_STYLES[model.meta.flags.governance]?.cls ?? ""}`}
            >
              {GOVERNANCE_LABELS_SHORT[model.meta.flags.governance]}
            </Badge>
          ) : null}
        </TableCell>
      ) : null}
      {row.isVisible("flags") ? (
        <TableCell>
          <div className="flex flex-wrap gap-1 justify-center">
            {model.meta?.flags.pegCurrency !== "USD" ? (
              <Badge variant="secondary" className="text-xs">{model.meta?.flags.pegCurrency}</Badge>
            ) : null}
          </div>
        </TableCell>
      ) : null}
    </>
  );
}

export function StablecoinTableRowCells({ row, model }: RowCellsProps) {
  return (
    <>
      <PinnedCell row={row} model={model} />
      <IdentityCells row={row} model={model} />
      <MarketCells row={row} model={model} />
      <RiskCells row={row} model={model} />
      {/* Span rank and identity below the ticker, leaving the stacked market cells at right. */}
      {row.mobileSummary ? (
        <TableCell className="-col-start-4 -col-end-2 row-start-2 row-end-4 min-w-0">
          <MobileRiskSummary model={model} />
        </TableCell>
      ) : null}
    </>
  );
}
