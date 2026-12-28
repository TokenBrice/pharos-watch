import { FactGrid } from "@/components/stablecoin-detail/fact-grid";
import { cn } from "@/lib/utils";
import { MissingDefenseMark, ScenarioFigureValue, StepNumber } from "./scenario-glyphs";
import {
  EVIDENCE_LABEL,
  type ScenarioMapBranch,
  type ScenarioMapStage,
  type ScenarioRoute,
} from "./scenario-model";
import type { ScenarioPreviewFigure } from "./scenario-preview";

const SUBHEADING_CLASS = "text-sm font-semibold tracking-tight text-foreground";

/**
 * Balanced column tracks for 4–7 scenario key figures: 4 across for 4, 5 across
 * on wide containers for 5 (avoiding a 4+1 orphan), 3+3 for 6, and 4+3 for 7.
 */
function figureGridTrackClass(count: number): string | undefined {
  if (count === 5) return "@[52rem]/facts:grid-cols-5";
  if (count === 6) return "@[35rem]/facts:grid-cols-3";
  return undefined;
}

export function ScenarioKeyFigures({ figures }: { figures: readonly ScenarioPreviewFigure[] }) {
  return (
    <FactGrid
      aria-label="Key figures"
      className={figureGridTrackClass(figures.length)}
      items={figures.map((figure) => ({
        key: `${figure.value}:${figure.label}`,
        label: figure.label,
        value: <ScenarioFigureValue value={figure.value} />,
        valueStyle: "text",
        // Values sit on the row's floor, so a two-line label never drops its
        // value below its neighbours'.
        valueClassName: "mt-auto pt-0.5 text-foreground text-base font-semibold",
        title: EVIDENCE_LABEL[figure.evidence],
      }))}
    />
  );
}

export function ScenarioPathHeader<TStage extends ScenarioMapStage, TBranch extends ScenarioMapBranch<TStage>>({
  route,
  lockCount,
  headingId,
  headingLevel = "h4",
  hint,
  className,
}: {
  route: ScenarioRoute<TStage, TBranch>;
  lockCount: number;
  headingId: string;
  headingLevel?: "h2" | "h3" | "h4";
  hint?: string;
  className?: string;
}) {
  const Heading = headingLevel;
  return (
    <div className={cn("flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1.5", className)}>
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <Heading id={headingId} className={SUBHEADING_CLASS}>
          Scenario path{" "}
          <span className="font-normal text-muted-foreground">
            · <span className="pharos-numeric">{route.length}</span> steps
            {route.lanes.length > 0 ? (
              <>
                , <span className="pharos-numeric">{route.lanes.length}</span> alternative routes
              </>
            ) : null}
          </span>
        </Heading>
        {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
      </div>
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <MissingDefenseMark size="sm" />
          <span>
            <span className="pharos-numeric">{lockCount}</span> missing{" "}
            {lockCount === 1 ? "defense" : "defenses"} between steps
          </span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <StepNumber label="" hypothetical terminal={false} className="h-3.5 min-w-3.5" />
          Hypothetical
        </span>
        <span className="inline-flex items-center gap-1.5">
          <StepNumber label="" hypothetical={false} terminal className="h-3.5 min-w-3.5" />
          Outcome
        </span>
      </p>
    </div>
  );
}
