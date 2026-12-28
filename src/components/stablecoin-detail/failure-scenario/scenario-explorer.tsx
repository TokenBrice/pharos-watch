"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent } from "react";
import { Clock } from "lucide-react";
import type { FailureScenario } from "@shared/types/failure-scenarios";
import { alignAnchorAfterHydration, readLocationHashId } from "@/lib/anchor-reveal";
import { RouteMap } from "./route-map";
import { ScenarioClock } from "./scenario-clock";
import {
  FAILURE_SCENARIO_MODULE_ID,
  buildScenarioClock,
  buildScenarioRoute,
  countDrawnRouteLocks,
  numberSources,
  stepAnchorId,
} from "./scenario-model";
import { ScenarioPathHeader } from "./scenario-overview";
import { ScenarioSteps } from "./scenario-steps";

export type ScenarioExplorerData = Pick<FailureScenario, "stages" | "branchPoint" | "window" | "sources">;

const STEP_PREFIX = `${FAILURE_SCENARIO_MODULE_ID}-`;
const HASH_SYNC_EVENT = "pharos:scenario-hash-sync";

function subscribeToHash(onStoreChange: () => void) {
  window.addEventListener("hashchange", onStoreChange);
  window.addEventListener("popstate", onStoreChange);
  window.addEventListener(HASH_SYNC_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("hashchange", onStoreChange);
    window.removeEventListener("popstate", onStoreChange);
    window.removeEventListener(HASH_SYNC_EVENT, onStoreChange);
  };
}

function getHashSnapshot() {
  return readLocationHashId();
}

function getServerHashSnapshot() {
  return "";
}

/**
 * Interactive failure-path explorer for `/learn/scenarios/[coinId]/`: renders
 * the framed `RouteMap` diagram, optional to-scale `ScenarioClock` (or timing
 * window bar), and the connected step-by-step ledger. Clicking a diagram node
 * opens and focuses that step; cold URL hashes from profile deep links open
 * the targeted step automatically on hydration.
 */
export function ScenarioExplorer({ scenario }: { scenario: ScenarioExplorerData }) {
  const sharedLabel = "Shared path";
  const route = useMemo(() => buildScenarioRoute(scenario), [scenario]);
  const clock = useMemo(
    () => buildScenarioClock(scenario as FailureScenario, route),
    [scenario, route],
  );
  const numberedSources = useMemo(() => numberSources(scenario.sources), [scenario.sources]);
  const lockCount = countDrawnRouteLocks(route);
  const validStageIds = useMemo(() => new Set(route.steps.map((step) => step.stage.id)), [route.steps]);
  const firstStageId = route.steps[0]?.stage.id ?? null;

  const hashId = useSyncExternalStore(subscribeToHash, getHashSnapshot, getServerHashSnapshot);
  const hashStageId = useMemo(() => {
    if (!hashId.startsWith(STEP_PREFIX)) return null;
    const candidate = hashId.slice(STEP_PREFIX.length);
    return validStageIds.has(candidate) ? candidate : null;
  }, [hashId, validStageIds]);

  // Step 1 starts open in static HTML so readers immediately see the two-column
  // detail layout without drowning in all steps expanded at once. User overrides
  // track explicit toggles while letting a newly arrived step hash open itself.
  const [openOverrides, setOpenOverrides] = useState<Readonly<Record<string, boolean>>>({});
  // Selection is scoped to the URL hash that was active when the user opened a
  // step directly; navigating via Back/Forward changes `hashId` and lets the
  // restored hash drive `activeStageId` without stale highlights.
  const [selection, setSelection] = useState<{ hash: string; stageId: string } | null>(null);

  const openIds = useMemo(() => {
    const next = new Set<string>();
    for (const step of route.steps) {
      const id = step.stage.id;
      const override = openOverrides[id];
      const defaultOpen = id === firstStageId || id === hashStageId;
      if (override ?? defaultOpen) next.add(id);
    }
    return next;
  }, [route.steps, openOverrides, firstStageId, hashStageId]);

  const activeStageId = (selection?.hash === hashId ? selection.stageId : null) ?? hashStageId ?? firstStageId;

  useEffect(() => {
    if (!hashStageId) return;
    const frameId = window.requestAnimationFrame(() => {
      setOpenOverrides((prev) => (prev[hashStageId] === undefined ? { ...prev, [hashStageId]: true } : prev));
    });
    const cancelAlign = alignAnchorAfterHydration(stepAnchorId(FAILURE_SCENARIO_MODULE_ID, hashStageId), true);
    return () => {
      window.cancelAnimationFrame(frameId);
      cancelAlign();
    };
  }, [hashStageId]);

  const handleOpenStep = useCallback((event: MouseEvent<HTMLAnchorElement>, stageId: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const id = stepAnchorId(FAILURE_SCENARIO_MODULE_ID, stageId);
    window.history.pushState(null, "", `#${id}`);
    window.dispatchEvent(new Event(HASH_SYNC_EVENT));
    setOpenOverrides((prev) => (prev[stageId] === true ? prev : { ...prev, [stageId]: true }));
    setSelection({ hash: id, stageId });
    window.requestAnimationFrame(() => {
      const target = document.getElementById(id);
      target?.scrollIntoView({ block: "start" });
      target?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
    });
  }, []);

  const handleToggleStep = useCallback((stageId: string, open: boolean) => {
    // Programmatic changes (Expand all, Collapse all, RouteMap node clicks)
    // already match `openIds`; ignore their trailing browser `toggle` events so
    // bulk expansion never steals `aria-current="step"`.
    if (open === openIds.has(stageId)) return;
    setOpenOverrides((prev) => (prev[stageId] === open ? prev : { ...prev, [stageId]: open }));
    if (open) setSelection({ hash: hashId, stageId });
  }, [openIds, hashId]);

  const handleSetAllOpen = useCallback((open: boolean) => {
    setOpenOverrides(Object.fromEntries(route.steps.map((step) => [step.stage.id, open])));
  }, [route.steps]);

  return (
    <div className="space-y-12">
      <section id="scenario-path" aria-labelledby="scenario-path-heading" className="scroll-mt-32 space-y-4">
        <div className="pharos-card-shell space-y-4 p-4 sm:p-5">
          <ScenarioPathHeader
            route={route}
            lockCount={lockCount}
            headingId="scenario-path-heading"
            headingLevel="h2"
            hint="Select any step to inspect below"
          />
          {/* Unpadded container inside the card so `frame="flush"` measures the
              exact map box width rather than including outer card padding. */}
          <div className="@container/evidence min-w-0">
            <RouteMap
              route={route}
              frame="flush"
              activeStageId={activeStageId}
              linkTarget={{ kind: "anchor", anchorPrefix: FAILURE_SCENARIO_MODULE_ID, onOpenStep: handleOpenStep }}
              sharedLabel={sharedLabel}
            />
          </div>
          {clock ? (
            <div className="space-y-2.5 border-t border-border/50 pt-4">
              <h3 className="text-xs font-semibold tracking-tight text-foreground">
                Scenario clock <span className="font-normal text-muted-foreground">· to scale</span>
              </h3>
              <ScenarioClock scenario={scenario as FailureScenario} clock={clock} sharedLabel={sharedLabel} />
            </div>
          ) : scenario.window ? (
            <div className="space-y-1.5 border-t border-border/50 pt-4">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                <Clock aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="text-xs font-semibold text-foreground">{scenario.window.label}</span>
                <span className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-foreground">
                  {scenario.window.duration}
                </span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground text-pretty [overflow-wrap:anywhere]">
                {scenario.window.note}
              </p>
            </div>
          ) : null}
        </div>
      </section>

      <section id="scenario-steps" aria-labelledby="scenario-steps-heading" className="@container/evidence scroll-mt-32 space-y-4">
        <div className="space-y-1.5">
          <p className="pharos-label">
            <span className="pharos-numeric">{route.length}</span> steps
            {route.lanes.length > 0 ? (
              <> · <span className="pharos-numeric">{route.lanes.length}</span> alternative routes</>
            ) : null}
          </p>
          <h2 id="scenario-steps-heading" className="pharos-display text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
            Step-by-step breakdown
          </h2>
        </div>
        <ScenarioSteps
          route={route}
          numberedSources={numberedSources}
          anchorPrefix={FAILURE_SCENARIO_MODULE_ID}
          sharedLabel={sharedLabel}
          headingId="scenario-steps-heading"
          hideHeading
          openIds={openIds}
          activeStageId={activeStageId}
          backToPathHref="#scenario-path"
          targetFormat="full"
          onToggleStep={handleToggleStep}
          onSetAllOpen={handleSetAllOpen}
        />
      </section>
    </div>
  );
}
