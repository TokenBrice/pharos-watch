"use client";

import { useMemo } from "react";
import { FlaskConical } from "lucide-react";
import { failureScenarioDossierPath } from "@shared/lib/failure-scenarios";
import { IntentLink } from "@/components/intent-link";
import { EvidenceFooter } from "@/components/stablecoin-detail/evidence-footer";
import { EvidenceModule } from "@/components/stablecoin-detail/evidence-module";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";
import { RouteMap } from "./route-map";
import {
  FAILURE_SCENARIO_MODULE_ID,
  buildScenarioRoute,
  countDrawnRouteLocks,
  formatBlock,
} from "./scenario-model";
import { ScenarioKeyFigures, ScenarioPathHeader } from "./scenario-overview";
import type { FailureScenarioPreview } from "./scenario-preview";

const NEUTRAL_CHIP_CLASS = cn("text-2xs font-medium", SEVERITY_TONE_CLASS.neutral.pill);

/** Matches the evidence footer's own links: 16 px line, >= 32 px hit area. */
const SCENARIO_HUB_LINK_CLASS =
  "pharos-focus-ring -my-2 inline-flex min-h-8 items-center rounded-sm hover:text-foreground hover:underline hover:underline-offset-4";

function PreviewStamp({ preview }: { preview: FailureScenarioPreview }) {
  return (
    <>
      <span className="whitespace-nowrap">Evidence pinned {preview.evidencePin.observedOn}</span> ·{" "}
      <span className="whitespace-nowrap">
        {preview.evidencePin.chainName} block{" "}
        <span className="pharos-numeric">{formatBlock(preview.evidencePin.block)}</span>
      </span>{" "}
      · <span className="whitespace-nowrap">Content approved {preview.reviewedOn}</span>
    </>
  );
}

/**
 * Published profile module for `#how-it-breaks`: renders the full visual
 * summary (thesis, budget-safe premise, key figures, interactive RouteMap with
 * missing-defense tooltips and step deep-links into the standalone dossier)
 * plus a prominent CTA to `/learn/scenarios/<coinId>/`, without carrying the
 * >100 KB of stage explanations, defenders, falsifiers and sources in the
 * profile payload.
 */
export function FailureScenarioPreviewCard({
  coinId,
  preview,
}: {
  coinId: string;
  preview: FailureScenarioPreview;
}) {
  const dossierPath = failureScenarioDossierPath(coinId);
  const route = useMemo(() => buildScenarioRoute(preview), [preview]);
  const lockCount = countDrawnRouteLocks(route);
  const dossierParts = [
    `${route.length} ${route.length === 1 ? "step" : "steps"}`,
    preview.counts.defenders > 0
      ? `${preview.counts.defenders} ${preview.counts.defenders === 1 ? "defender" : "defenders"}`
      : null,
    preview.counts.falsifiers > 0
      ? `${preview.counts.falsifiers} ${preview.counts.falsifiers === 1 ? "falsifier" : "falsifiers"}`
      : null,
    preview.counts.sources > 0
      ? `${preview.counts.sources} ${preview.counts.sources === 1 ? "source" : "sources"}`
      : null,
  ].filter((part): part is string => part !== null);

  return (
    <EvidenceModule
      id={FAILURE_SCENARIO_MODULE_ID}
      title={preview.title}
      variant="module"
      headingLevel="h3"
      headerRight={
        <Badge variant="outline" className={NEUTRAL_CHIP_CLASS}>
          <FlaskConical aria-hidden="true" />
          Hypothetical · unscored
        </Badge>
      }
      verdict={preview.thesis}
      footer={
        <EvidenceFooter trailing={<PreviewStamp preview={preview} />}>
          <IntentLink href="/learn/scenarios/" className={SCENARIO_HUB_LINK_CLASS}>
            All published failure scenarios &rarr;
          </IntentLink>
        </EvidenceFooter>
      }
    >
      {preview.premise ? (
        <p className="text-sm leading-relaxed text-muted-foreground text-pretty">{preview.premise}</p>
      ) : null}
      <ScenarioKeyFigures figures={preview.keyFigures} />
      <section aria-labelledby={`${FAILURE_SCENARIO_MODULE_ID}-route`} className="min-w-0 space-y-3">
        <ScenarioPathHeader
          route={route}
          lockCount={lockCount}
          headingId={`${FAILURE_SCENARIO_MODULE_ID}-route`}
        />
        <RouteMap
          route={route}
          linkTarget={{ kind: "dossier", dossierPath, anchorPrefix: FAILURE_SCENARIO_MODULE_ID }}
          sharedLabel="Shared path"
        />
      </section>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-3.5">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Full breakdown:{" "}
          <span className="text-foreground/85">{dossierParts.join(" · ")}</span>
        </p>
        <Button asChild variant="outline" size="sm" className="min-h-11 sm:min-h-9">
          <IntentLink href={dossierPath}>Read the full failure scenario &rarr;</IntentLink>
        </Button>
      </div>
    </EvidenceModule>
  );
}
