import { cn } from "@/lib/utils";

export function getSafetyPillarFillClass(score: number): string {
  if (score < 40) return "bg-[var(--severity-severe)]";
  if (score < 60) return "bg-[var(--severity-moderate)]";
  return "bg-meter-neutral";
}

export function normalizeSafetyPillarScore(score: number | null): {
  rounded: number | null;
  bounded: number | null;
} {
  if (score === null) return { rounded: null, bounded: null };
  return {
    rounded: Math.round(score),
    bounded: Math.max(0, Math.min(100, score)),
  };
}

export function SafetyPillarMeterTrack({
  bounded,
  className,
  ariaHidden,
}: {
  bounded: number | null;
  className?: string;
  ariaHidden?: boolean;
}) {
  return (
    <span
      aria-hidden={ariaHidden}
      className={cn(
        "block",
        className,
        bounded === null
          ? "rounded-xs border border-dashed border-muted-foreground/50"
          : "overflow-hidden rounded-xs border border-meter-track-border bg-meter-track",
      )}
    >
      {bounded !== null ? (
        <span
          className={cn("block h-full", getSafetyPillarFillClass(bounded))}
          style={{ width: `${bounded}%` }}
        />
      ) : null}
    </span>
  );
}
