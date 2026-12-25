import type { SafetyGrade } from "@shared/types/report-card-grade";
import { cn } from "@/lib/utils";

/**
 * "Provisional" and "Grade held" beside a published letter. The static
 * previews and the hydrated tables share this component, so live data keeps
 * every qualifier the first flush showed. Server-safe: no client imports.
 */
export function SafetyGradeQualifierLabels({
  provisional,
  gradeHoldRawGrade,
  variant = "pill",
}: {
  provisional: boolean;
  gradeHoldRawGrade: SafetyGrade | null;
  /** `text` stacks bare words under a dense table's grade badge. */
  variant?: "pill" | "text";
}) {
  const className = variant === "pill"
    ? "rounded-full border border-border/60 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
    : "block text-3xs text-muted-foreground";
  return (
    <>
      {provisional ? <span className={cn(className, variant === "pill" && "bg-muted/40")}>Provisional</span> : null}
      {gradeHoldRawGrade ? (
        <span className={className} title={`Published letter retained; this score's raw band is ${gradeHoldRawGrade}.`}>
          Grade held
        </span>
      ) : null}
    </>
  );
}
