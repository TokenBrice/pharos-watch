"use client";

import Link from "next/link";
import { ScoreBadgeWrapper } from "@/components/score-badge-wrapper";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { SafetyGradeQualifierLabels } from "@/components/safety-scores/safety-grade-qualifier-labels";
import { Badge } from "@/components/ui/badge";
import { formatDecimal } from "@shared/lib/format";
import { getInfrastructureLabel } from "@shared/lib/infrastructure";
import { getSafetyGradeMetadata } from "@/lib/report-card-ui";
import type { Infrastructure } from "@shared/types/stablecoin-taxonomy";
import type { V9ConsumerCard } from "@/lib/safety-score-v9-consumers";
import type { SavedSafetyAssessment } from "@/lib/api";
import { formatSavedAssessmentAsOf } from "@/lib/stablecoin-detail-hero-metrics";
import type { StablecoinClientMeta } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { logosById } from "@/lib/logos";
import { cn } from "@/lib/utils";

export function InfrastructureBadge({ value }: { value: Infrastructure }) {
  const label = getInfrastructureLabel(value);

  // Neutral chip: infrastructure is categorical identity, which structure and
  // the mono value carry — not a saturated hue (Semantic-Color Rule).
  return (
    <div className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0 rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs">
      <span className="pharos-label shrink-0">
        Infrastructure
      </span>
      <span className="min-w-0 break-words text-2xs font-semibold text-foreground/80">{label}</span>
    </div>
  );
}

/** Only the publication can qualify a grade. A retained letter and unknown weight can coexist. */
export function SafetyGradeQualifiers({
  card,
  expanded = false,
  className,
}: {
  card: V9ConsumerCard;
  expanded?: boolean;
  className?: string;
}) {
  const { provisional, unknownPricedWeightShare, gradeHold } = card;
  if (card.ratingStatus !== "rated" || (!provisional && !gradeHold)) return null;
  const badgeClass = "border-border/60 bg-muted/40 text-2xs font-medium text-foreground";
  const rowClass = cn("flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-muted-foreground", className);
  return (
    <>
      {provisional ? (
        <span className={rowClass}>
          <Badge variant="outline" className={badgeClass}>Provisional</Badge>
          {unknownPricedWeightShare != null ? (
            <span>
              {formatDecimal(unknownPricedWeightShare * 100, 0, 2)}% {expanded
                ? "of scoring weight is priced as unknown. This label does not change the score."
                : "unknown weight"}
            </span>
          ) : null}
        </span>
      ) : null}
      {gradeHold ? (
        <span className={rowClass}>
          <Badge variant="outline" className={badgeClass}>Grade held</Badge>
          <span>{expanded ? `Published letter retained. The raw band is ${gradeHold.rawGrade}.` : `Raw band ${gradeHold.rawGrade}`}</span>
        </span>
      ) : null}
    </>
  );
}

/**
 * Hero grade, in the same form as the desktop summary rail (RailSafetySummary):
 * a bare band-colored letter followed by `· 87/100`. Deliberately not a boxed,
 * captioned, tinted pill — the page carries one grade presentation.
 */
export function SafetyGradeHero({
  reportCard,
  savedGrade = null,
  liveAsOf = null,
  read = "settled",
  mobile = false,
  tokenizedFund = false,
}: {
  reportCard: V9ConsumerCard | null;
  /** The release's dated grade, shown while the live read is pending. */
  savedGrade?: SavedSafetyAssessment | null;
  /** The live report card's own formatted update clock, including "as of". */
  liveAsOf?: string | null;
  /**
   * The report-card read behind the grade (see `RailSafetySummary`): a first
   * fetch in flight is a neutral placeholder and a failed read says so, so
   * neither looks like the settled "—" of an unscored coin.
   */
  read?: "settled" | "pending" | "failed";
  mobile?: boolean;
  /** Tokenized funds are tracked without a stablecoin Safety Score grade. */
  tokenizedFund?: boolean;
}) {
  const letterClass = mobile ? "text-3xl" : "text-5xl";
  // Beside the name (below xl) the grade needs its own caption: a bare letter
  // reads as any rating.
  const caption = mobile ? (
    <span className="w-full text-right text-2xs font-medium text-muted-foreground">
      {tokenizedFund ? "Tokenized fund" : "Safety Score"}
    </span>
  ) : null;
  const scoreClass = mobile ? "text-xs" : "text-base";
  // The score rides inside the grade's trigger: the trigger's 44px minimum tap
  // width never opens a gap between the letter and its "· 87/100".
  const gradeGroupClass = "inline-flex items-baseline gap-x-1.5";
  // Keep the saved grade's date row after the live read settles.
  const trackClass = mobile
    ? "flex min-h-[5.5rem] w-32 shrink-0 flex-wrap content-start items-baseline justify-end gap-x-1.5 gap-y-1"
    : "flex min-h-14 w-48 shrink-0 flex-wrap items-baseline justify-end gap-x-1.5 gap-y-1";

  if (tokenizedFund) {
    return (
      <div className={trackClass} data-safety-grade-track data-safety-state="tokenized-fund">
        {caption}
        <span className="text-right text-xs font-semibold leading-tight text-muted-foreground">Not graded</span>
      </div>
    );
  }

  const saved = !reportCard && read === "pending" && savedGrade?.grade ? savedGrade : null;
  const assessment = reportCard ?? saved;
  if (!assessment && read === "pending") {
    return (
      <div className={trackClass} role="status" aria-label="Loading Safety Score" data-safety-grade-track>
        <span aria-hidden="true" className={`block animate-pulse rounded-md bg-muted motion-reduce:animate-none ${mobile ? "h-8 w-16" : "h-12 w-24"}`} />
      </div>
    );
  }

  if (!assessment && read === "failed") {
    return (
      <div className={trackClass} data-safety-state="unavailable" data-safety-grade-track>
        <span className="text-right text-xs font-semibold leading-tight text-muted-foreground">Grade unavailable</span>
      </div>
    );
  }

  if (!assessment) {
    return (
      <div className={trackClass} data-safety-grade-track>
        <span className={`pharos-numeric font-extrabold leading-none text-muted-foreground ${letterClass}`}>—</span>
      </div>
    );
  }

  const { grade, score } = assessment;
  const asOf = saved ? formatSavedAssessmentAsOf(saved.asOfMs) : reportCard?.ratingStatus === "rated" ? liveAsOf : null;
  const gradeLabel = grade ?? "Pipeline gap";
  return (
    <div className={trackClass} data-safety-grade-track data-safety-state={saved ? "saved" : undefined}>
      {caption}
      <ScoreBadgeWrapper
        topic="safetyScore"
        variant="tooltip-only"
        triggerAriaLabel={`Explain Safety Score ${gradeLabel}${score === null ? "" : ` · ${score}/100`}`}
      >
        <span className={gradeGroupClass}>
          <span
            className={grade === null
              ? "text-right text-xs font-semibold leading-tight text-muted-foreground"
              : `pharos-numeric font-extrabold leading-none tracking-tight ${letterClass} ${getSafetyGradeMetadata(grade).pulse.accentClassName}`}
          >
            {gradeLabel}
          </span>
          {score !== null && (
            <span className={`whitespace-nowrap font-mono text-muted-foreground ${scoreClass}`}>
              · {score}/100
            </span>
          )}
        </span>
      </ScoreBadgeWrapper>
      {reportCard ? <SafetyGradeQualifiers card={reportCard} className="w-full justify-end text-right" /> : null}
      {saved ? (
        <SafetyGradeQualifierLabels
          provisional={saved.provisional === true}
          gradeHoldRawGrade={saved.gradeHoldRawGrade ?? null}
        />
      ) : null}
      {asOf ? (
        <span className={mobile ? "min-h-8 w-full text-right text-2xs leading-4 text-muted-foreground" : "w-full text-right text-2xs text-muted-foreground"}>Grade {asOf}</span>
      ) : null}
    </div>
  );
}


export function HeroVariantChip({
  variantParent,
  variantChipClass,
  mobile = false,
}: {
  variantParent?: StablecoinClientMeta | null;
  variantChipClass?: string | null;
  mobile?: boolean;
}) {
  const logos = logosById;
  if (!variantParent || !variantChipClass) return null;
  return (
    <Link
      href={buildStablecoinUrl(variantParent.id)}
      aria-label={`Wraps ${variantParent.name} (${variantParent.symbol}), variant of ${variantParent.name}`}
      className={`pharos-focus-ring inline-flex min-w-0 items-center gap-1.5 rounded-full border font-semibold ${variantChipClass} ${
        mobile ? "mt-1 px-2 py-1 text-2xs" : "px-3 py-1 text-xs"
      }`}
    >
      <StablecoinLogo src={logos?.[variantParent.id]} name={variantParent.name} size={mobile ? 14 : 16} />
      <span className="min-w-0 text-left">Wraps {variantParent.name} ({variantParent.symbol})</span>
      <span aria-hidden>→</span>
    </Link>
  );
}
