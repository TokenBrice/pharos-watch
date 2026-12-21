import type { ComponentProps } from "react";
import { Badge } from "@/components/ui/badge";
import { ScoreBadgeWrapper, type ScoreBadgeWrapperVariant } from "@/components/score-badge-wrapper";
import { getSafetyGradeBadgeClassName } from "@/lib/report-card-ui";
import { cn } from "@/lib/utils";
import type { MethodologyContextKey } from "@/lib/methodology-context";
import type { ReportCardGrade } from "@shared/types/report-card-grade";

type SafetyGradeBadgeSize = "xs" | "sm" | "md" | "lg";

const SIZE_CLASSES: Record<SafetyGradeBadgeSize, string> = {
  xs: "px-2 py-0.5 text-xs font-medium",
  sm: "px-2 py-0.5 text-xs font-semibold",
  md: "px-2 py-0.5 font-mono tabular-nums text-base font-bold",
  lg: "px-3 py-1 font-mono tabular-nums text-xl font-bold",
};

interface SafetyGradeBadgeProps extends Omit<ComponentProps<typeof Badge>, "children" | "variant"> {
  grade: ReportCardGrade | null;
  score?: number | null;
  showScore?: boolean;
  size?: SafetyGradeBadgeSize;
  animate?: boolean;
  animationDelayMs?: number;
  /**
   * When set, wraps the badge in `<ScoreBadgeWrapper>` so it carries the
   * methodology-aware tooltip and (per `versionVariant`) the inline `vX.Y`
   * version suffix.
   */
  versionTopic?: MethodologyContextKey;
  /** `"suffix"` (default) shows the version chip; `"tooltip-only"` hides it. */
  versionVariant?: ScoreBadgeWrapperVariant;
  /** Disable the methodology trigger when rendering inside an existing link/control. */
  versionInteractive?: boolean;
}

export function SafetyGradeBadge({
  grade,
  score = null,
  showScore = score !== null,
  size = "sm",
  animate = false,
  animationDelayMs,
  className,
  style,
  tabIndex,
  "aria-label": ariaLabel,
  versionTopic,
  versionVariant,
  versionInteractive,
  ...props
}: SafetyGradeBadgeProps) {
  const scoreLabel = showScore && score !== null ? `, score ${score}` : "";
  const mergedStyle = animationDelayMs == null
    ? style
    : { ...style, animationDelay: `${animationDelayMs}ms` };

  const badge = (
    <Badge
      variant="outline"
      className={cn(
        SIZE_CLASSES[size],
        animate && "pharos-grade-pop",
        versionTopic && "pharos-focus-ring",
        getSafetyGradeBadgeClassName(grade),
        className,
      )}
      style={mergedStyle}
      tabIndex={tabIndex}
      aria-label={ariaLabel ?? (grade === null ? "Safety Score pipeline gap" : `Safety grade ${grade}${scoreLabel}`)}
      {...props}
    >
      {grade === null ? "Pipeline gap" : grade}
      {grade !== null && showScore && score !== null ? (
        <span className="ml-1 opacity-70" aria-hidden="true">
          ({score})
        </span>
      ) : null}
    </Badge>
  );

  return versionTopic ? (
    <ScoreBadgeWrapper topic={versionTopic} variant={versionVariant} interactive={versionInteractive}>
      {badge}
    </ScoreBadgeWrapper>
  ) : (
    badge
  );
}
