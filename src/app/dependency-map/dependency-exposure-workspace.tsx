"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { DependencyGraphResponse } from "@shared/types/dependency-graph";
import { useDependencyExposureMode, type DependencyExposureResult, type DependencyExposureRow } from "@/hooks/use-dependency-exposure-mode";
import { copyText } from "@/lib/clipboard";
import { readDependencyExposureUrl, writeDependencyExposureUrl, type DependencyExposureUrlState } from "@/lib/dependency-exposure-url";
import { URL_FILTER_HISTORY_CHANGE_EVENT } from "@/hooks/use-url-filters";
import { replaceSearch } from "@/lib/url-state";
import { trackEvent } from "@/lib/analytics";
import { DependencyExposureControls, type ExposureRootOption, type QuickTraceHub } from "./dependency-exposure-controls";
import { DependencyExposureResults } from "./dependency-exposure-results";

export type ExposureShareStatus = "idle" | "copied" | "failed";

export function useDependencyExposureWorkspace(publication: DependencyGraphResponse | undefined) {
  const [state, setState] = useState<DependencyExposureUrlState>({ mode: "explore", roots: [] });
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"setup" | "results" | "graph">("setup");
  const [shareStatus, setShareStatus] = useState<ExposureShareStatus>("idle");
  const shareTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resultsTab = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const publishedNodeIds = useMemo(
    () => (publication ? new Set(publication.nodes.map((node) => node.id)) : null),
    [publication],
  );
  const validRoots = useMemo(
    () => (publishedNodeIds ? state.roots.filter((root) => publishedNodeIds.has(root)) : state.roots),
    [publishedNodeIds, state.roots],
  );
  const unknownRoots = useMemo(
    () => (publishedNodeIds ? state.roots.filter((root) => !publishedNodeIds.has(root)) : []),
    [publishedNodeIds, state.roots],
  );
  const exposure = useDependencyExposureMode(publication, validRoots);

  useEffect(() => () => {
    if (shareTimer.current) clearTimeout(shareTimer.current);
  }, []);

  const stateRef = useRef<DependencyExposureUrlState>(state);

  useEffect(() => {
    const applyUrl = (next: DependencyExposureUrlState) => {
      stateRef.current = next;
      setState(next);
      setTab(next.roots.length ? "results" : "setup");
      setInspectedId(null);
    };
    const readUrl = () => applyUrl(readDependencyExposureUrl(window.location.search));
    const onFilterHistoryChange = () => {
      const next = readDependencyExposureUrl(window.location.search);
      const current = stateRef.current;
      if (
        next.mode === current.mode &&
        next.roots.length === current.roots.length &&
        next.roots.every((root, index) => root === current.roots[index])
      ) {
        return;
      }
      applyUrl(next);
    };
    readUrl();
    window.addEventListener("popstate", readUrl);
    window.addEventListener(URL_FILTER_HISTORY_CHANGE_EVENT, onFilterHistoryChange);
    return () => {
      window.removeEventListener("popstate", readUrl);
      window.removeEventListener(URL_FILTER_HISTORY_CHANGE_EVENT, onFilterHistoryChange);
    };
  }, []);

  const update = (next: DependencyExposureUrlState) => {
    stateRef.current = next;
    setState(next);
    setInspectedId(null);
    replaceSearch(writeDependencyExposureUrl(window.location.search, next));
  };
  const addRoot = (id: string) => {
    if (document.activeElement instanceof HTMLElement && (state.mode === "explore" || (!opener.current && !document.activeElement.closest("#exposure-panel-setup")))) opener.current = document.activeElement;
    update({ mode: "exposure", roots: [...new Set([...state.roots, id])] });
    setTab("results");
    requestAnimationFrame(() => { if (resultsTab.current?.offsetParent !== null) resultsTab.current?.focus(); });
    trackEvent("dependency_map_action", { action: "root_change", value: id });
    if (state.mode !== "exposure") trackEvent("dependency_map_action", { action: "mode_switch", value: "exposure" });
  };
  const overlay = useMemo(() => state.mode === "exposure" && validRoots.length > 0 && exposure.result ? {
    roots: validRoots, rows: new Map(exposure.result.rows.map(row => [row.id, row])),
    highlightedPaths: exposure.result.rows.find(row => row.id === inspectedId)?.paths ?? [],
  } : null, [state.mode, validRoots, exposure.result, inspectedId]);
  const switchMode = (mode: "explore" | "exposure") => {
    if (mode === "exposure") opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    update({ ...state, mode });
    if (mode === "explore") requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus();
      else document.querySelector<HTMLButtonElement>('[data-exposure-mode="explore"]')?.focus();
    });
    trackEvent("dependency_map_action", { action: "mode_switch", value: mode });
  };
  const share = () => {
    void copyText(window.location.href).then((res) => {
      if (shareTimer.current) clearTimeout(shareTimer.current);
      setShareStatus(res.ok ? "copied" : "failed");
      shareTimer.current = setTimeout(() => {
        setShareStatus("idle");
        shareTimer.current = null;
      }, 2500);
    });
    trackEvent("dependency_map_action", { action: "share", value: "exposure" });
  };
  const modeControls = <div className="pharos-segmented m-3" role="group" aria-label="Dependency map mode">{(["explore", "exposure"] as const).map(mode => <button key={mode} data-exposure-mode={mode} type="button" aria-pressed={state.mode === mode} className="pharos-focus-ring pharos-segmented-item text-sm" onClick={() => switchMode(mode)}>{mode === "explore" ? "Explore" : "Exposure"}</button>)}</div>;
  return { state, validRoots, unknownRoots, exposure, overlay, modeControls, addRoot, inspectedId, tab, setTab, resultsTab, shareStatus,
    removeRoot: (id: string) => { update({ ...state, roots: state.roots.filter(root => root !== id) }); trackEvent("dependency_map_action", { action: "root_change", value: id }); },
    reset: () => {
      update({ mode: "explore", roots: [] });
      if (state.mode !== "explore") trackEvent("dependency_map_action", { action: "mode_switch", value: "explore" });
      if (state.roots.length) trackEvent("dependency_map_action", { action: "root_change", value: "reset" });
      requestAnimationFrame(() => {
        if (opener.current?.isConnected) opener.current.focus();
        else document.querySelector<HTMLButtonElement>('[data-exposure-mode="explore"]')?.focus();
      });
    },
    share,
    inspect: (id: string) => { setInspectedId(id); trackEvent("dependency_map_action", { action: "inspect_path", value: id }); },
    close: () => switchMode("explore"),
  };
}

export interface DependencyExposureWorkspaceState {
  state: DependencyExposureUrlState;
  validRoots: readonly string[];
  unknownRoots: readonly string[];
  exposure: { result: DependencyExposureResult | null; publication: DependencyGraphResponse | undefined; networkUpdated: boolean; held: boolean };
  overlay: { roots: readonly string[]; rows: ReadonlyMap<string, DependencyExposureRow>; highlightedPaths: readonly (readonly string[])[] } | null;
  modeControls: ReactNode;
  addRoot: (id: string) => void;
  removeRoot: (id: string) => void;
  reset: () => void;
  share: () => void;
  shareStatus: ExposureShareStatus;
  inspect: (id: string) => void;
  close: () => void;
  inspectedId: string | null;
  tab: "setup" | "results" | "graph";
  setTab: (tab: "setup" | "results" | "graph") => void;
  resultsTab: RefObject<HTMLButtonElement | null>;
}

export function DependencyExposureWorkspace({ workspace, options, quickTraceHubs, logos, children }: {
  workspace: DependencyExposureWorkspaceState;
  options: readonly ExposureRootOption[];
  quickTraceHubs?: readonly QuickTraceHub[];
  logos?: Record<string, string>;
  children: ReactNode;
}) {
  const { state, validRoots, unknownRoots, exposure, tab, setTab } = workspace;
  return <div className="space-y-4">
    {state.mode === "exposure" && <div className="flex flex-wrap gap-2 md:hidden">
      <div role="tablist" aria-label="Exposure workspace" className="pharos-segmented">
        {(["setup", "results", "graph"] as const).map((value, index, tabs) => <button type="button" key={value} ref={value === "results" ? workspace.resultsTab : undefined} role="tab" tabIndex={tab === value ? 0 : -1} id={`exposure-tab-${value}`} aria-controls={`exposure-panel-${value}`} aria-selected={tab === value} className="pharos-focus-ring pharos-segmented-item min-h-11 text-sm md:min-h-8" onClick={() => setTab(value)} onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
          const next = tabs[nextIndex]!;
          setTab(next);
          document.getElementById(`exposure-tab-${next}`)?.focus();
        }}>{value === "setup" ? "Setup" : value === "results" ? "Results" : "Graph"}</button>)}
      </div>
      <button type="button" className="pharos-focus-ring min-h-11 rounded-md px-3 text-sm" onClick={workspace.close}>Close exposure</button>
    </div>}
    <div className={state.mode === "exposure" ? "grid gap-4 md:grid-cols-[minmax(0,1fr)_19rem]" : "grid gap-4"}>
      <div id="exposure-panel-graph" role={state.mode === "exposure" ? "tabpanel" : undefined} aria-labelledby={state.mode === "exposure" ? "exposure-tab-graph" : undefined} className={state.mode === "exposure" && tab !== "graph" ? "hidden min-w-0 md:block" : "min-w-0 md:col-span-1"}>{children}</div>
      {state.mode === "exposure" && <div id="exposure-panel-setup" role="tabpanel" aria-labelledby="exposure-tab-setup" className={tab !== "setup" ? "hidden md:block" : "block"}><DependencyExposureControls roots={state.roots} options={options} quickTraceHubs={quickTraceHubs} logos={logos} shareStatus={workspace.shareStatus} onAdd={workspace.addRoot} onRemove={workspace.removeRoot} onReset={workspace.reset} onShare={workspace.share} /></div>}
    </div>
    {state.mode === "exposure" && exposure.result && exposure.publication && <div id="exposure-panel-results" role="tabpanel" aria-labelledby="exposure-tab-results" className={tab !== "results" ? "hidden md:block" : "block"}>{unknownRoots.length > 0 && <p role="status" className="mb-3 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">{unknownRoots.length === 1 ? "Unrecognized root excluded from this publication: " : "Unrecognized roots excluded from this publication: "}<span className="font-mono text-foreground">{unknownRoots.join(", ")}</span>.{validRoots.length === 0 ? " Exposure totals are unavailable until you choose a published upstream coin." : " Combined totals reflect only published roots."}</p>}<DependencyExposureResults result={exposure.result} publication={exposure.publication} roots={validRoots} options={options} logos={logos} inspectedId={workspace.inspectedId} onInspect={workspace.inspect} networkUpdated={exposure.networkUpdated} held={exposure.held} /></div>}
  </div>;
}
