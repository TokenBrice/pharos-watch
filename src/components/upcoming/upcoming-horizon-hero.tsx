"use client";

import { X } from "lucide-react";
import Link from "next/link";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { DriftDisplayStatus } from "@/lib/pre-launch";
import { cn } from "@/lib/utils";
import { phaseRingSize } from "@/lib/horizon-constellation-layout";
import {
  PHASE_CELLS, UNPHASED_CELL, TRACKER_LANE_FIT, TRACKER_LANE_CLIP,
  HorizonLogoDot, OverflowMarker, dotAriaLabel, type HorizonPhaseKey,
} from "./horizon-constellation-parts";

const DOT_LINK_CLASS =
  "pharos-focus-ring group block rounded-full transition-transform duration-200 hover:z-10 hover:scale-125 focus-visible:z-10 active:scale-110 motion-reduce:transition-none motion-reduce:hover:scale-100";

/**
 * Hero-scale interactive phase constellation for `/upcoming/`.
 * Clicking any phase orb or mobile lane toggles the table's launch-phase filter
 * while individual coin dots remain direct links to their pre-launch dossiers.
 */
export function UpcomingHorizonHero({
  driftById,
  selectedPhases,
  onTogglePhase,
  onClearPhases,
}: {
  driftById?: ReadonlyMap<string, DriftDisplayStatus>;
  selectedPhases?: ReadonlySet<HorizonPhaseKey>;
  onTogglePhase?: (phase: HorizonPhaseKey) => void;
  onClearPhases?: () => void;
}): React.JSX.Element {
  const withUnphased = UNPHASED_CELL.coins.length > 0;
  const cells = withUnphased ? [...PHASE_CELLS, UNPHASED_CELL] : PHASE_CELLS;
  const hasSelection = (selectedPhases?.size ?? 0) > 0;
  const selectedLabels = hasSelection
    ? cells.filter((cell) => selectedPhases?.has(cell.key)).map((cell) => cell.label)
    : [];

  return (
    <div className="flex h-full flex-col">
      <div
        className={cn(
          "hidden flex-1 divide-x divide-border/50",
          withUnphased ? "grid-cols-6 xl:grid" : "grid-cols-5 lg:grid",
        )}
      >
        {cells.map((cell) => {
          const { coins, layout } = cell;
          const count = coins.length;
          const { pts, hidden } = layout;
          const ringSize = phaseRingSize(count, layout);
          const isSelected = selectedPhases?.has(cell.key) ?? false;

          return (
            <div
              key={cell.key}
              className={cn(
                "relative flex flex-col items-center justify-center gap-4 px-3 py-6 transition-colors",
                isSelected ? "bg-brand-accent/8" : "",
                hasSelection && !isSelected ? "opacity-60 hover:opacity-90" : "",
              )}
            >
              {onTogglePhase ? (
                <button
                  type="button"
                  data-phase-orb={cell.key}
                  aria-pressed={isSelected}
                  aria-label={`Filter table by ${cell.label} phase (${count} ${count === 1 ? "coin" : "coins"})`}
                  onClick={() => onTogglePhase(cell.key)}
                  className="pharos-focus-ring absolute inset-0 z-0 cursor-pointer transition-colors hover:bg-muted/25"
                />
              ) : null}

              <div className="pointer-events-none relative z-10 flex h-[184px] w-full items-center justify-center">
                <div className="relative" style={{ width: ringSize, height: ringSize }}>
                  <span className="sr-only">
                    {cell.srLabel}: {count} {count === 1 ? "coin" : "coins"}
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none absolute inset-0 rounded-full border-2 ring-1 ring-inset ring-border/45 transition-all dark:border dark:ring-0",
                      cell.fieldClass,
                      isSelected
                        ? "ring-2 ring-brand-accent ring-offset-2 ring-offset-card dark:ring-2 dark:ring-brand-accent"
                        : "",
                    )}
                  />
                  {count === 0 ? (
                    <span
                      aria-hidden="true"
                      className="absolute left-1/2 top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border border-border bg-muted/50 opacity-50"
                    />
                  ) : (
                    coins.slice(0, pts.length).map((coin, coinIndex) => {
                      const drift = driftById?.get(coin.id);
                      return (
                        <Link
                          key={coin.id}
                          href={buildStablecoinUrl(coin.id)}
                          prefetch={false}
                          title={coin.name}
                          aria-label={dotAriaLabel(coin, cell, drift, ": ")}
                          style={{
                            left: ringSize / 2 + pts[coinIndex].x,
                            top: ringSize / 2 + pts[coinIndex].y,
                          }}
                          className={`pointer-events-auto absolute z-10 -translate-x-1/2 -translate-y-1/2 ${DOT_LINK_CLASS}`}
                        >
                          <HorizonLogoDot coin={coin} drift={drift} />
                        </Link>
                      );
                    })
                  )}
                  {hidden > 0 && (
                    <OverflowMarker
                      cell={cell}
                      hiddenCoins={coins.slice(pts.length)}
                      driftById={driftById}
                      onTogglePhase={onTogglePhase}
                      style={{ left: ringSize / 2, top: ringSize / 2 }}
                      className="pointer-events-auto absolute z-10 -translate-x-1/2 -translate-y-1/2"
                    />
                  )}
                </div>
              </div>

              <span className="pointer-events-none relative z-10 flex w-full items-center gap-1.5">
                <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-xs ${cell.markerClass}`} />
                <span className={cn("text-2xs font-semibold", isSelected ? "text-brand-accent-text" : "text-foreground")}>
                  {cell.label}
                </span>
                <span aria-hidden="true" className="text-3xs leading-none text-muted-foreground/50 sm:text-2xs">
                  ·
                </span>
                <span className="pharos-numeric text-2xs text-muted-foreground">{count}</span>
              </span>
            </div>
          );
        })}
      </div>

      <div className={cn("divide-y divide-border/50", withUnphased ? "xl:hidden" : "lg:hidden")}>
        {cells.map((cell) => {
          const count = cell.coins.length;
          const laneDots = count > TRACKER_LANE_FIT ? TRACKER_LANE_CLIP : count;
          const hiddenCoins = cell.coins.slice(laneDots);
          const isSelected = selectedPhases?.has(cell.key) ?? false;

          return (
            <div
              key={cell.key}
              className={cn(
                "flex items-center gap-2 px-3 py-2.5 transition-colors sm:gap-3 sm:px-4 sm:py-3.5",
                isSelected ? "bg-brand-accent/8" : "",
                hasSelection && !isSelected ? "opacity-65" : "",
              )}
            >
              {onTogglePhase ? (
                <button
                  type="button"
                  data-phase-lane={cell.key}
                  aria-pressed={isSelected}
                  aria-label={`Toggle ${cell.label} phase filter (${count} ${count === 1 ? "coin" : "coins"})`}
                  onClick={() => onTogglePhase(cell.key)}
                  className={cn(
                    "pharos-focus-ring flex min-h-11 w-[7.25rem] shrink-0 items-center gap-1.5 rounded-md px-1.5 text-left transition-colors sm:min-h-8 sm:w-40",
                    isSelected
                      ? "bg-brand-accent/12 ring-1 ring-brand-accent"
                      : "hover:bg-muted/40",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 shrink-0 rounded-xs ${cell.markerClass} ${count === 0 ? "opacity-40" : ""}`}
                  />
                  <span className={cn("text-2xs font-semibold", isSelected ? "text-brand-accent-text" : "text-foreground")}>
                    {cell.label}
                  </span>
                  <span aria-hidden="true" className="text-3xs leading-none text-muted-foreground/50 sm:text-2xs">
                    ·
                  </span>
                  <span className="pharos-numeric text-3xs text-muted-foreground sm:text-2xs">{count}</span>
                </button>
              ) : (
                <div className="flex w-[7.25rem] shrink-0 items-center gap-1.5 sm:w-40">
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 shrink-0 rounded-xs ${cell.markerClass} ${count === 0 ? "opacity-40" : ""}`}
                  />
                  <span className="text-2xs font-semibold text-foreground">{cell.label}</span>
                  <span aria-hidden="true" className="text-3xs leading-none text-muted-foreground/50 sm:text-2xs">
                    ·
                  </span>
                  <span className="pharos-numeric text-3xs text-muted-foreground sm:text-2xs">{count}</span>
                </div>
              )}

              <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-hidden border-l border-border/50 py-1 pl-2 pr-1 sm:flex-wrap sm:gap-2 sm:overflow-visible sm:pl-3">
                <span className="sr-only">
                  {count} {count === 1 ? "coin" : "coins"}
                </span>
                {count === 0 ? (
                  <span
                    aria-hidden="true"
                    className="h-3 w-3 rounded-full border border-border bg-muted/50 opacity-50"
                  />
                ) : (
                  cell.coins.map((coin, coinIndex) => {
                    const drift = driftById?.get(coin.id);
                    return (
                      <Link
                        key={coin.id}
                        href={buildStablecoinUrl(coin.id)}
                        prefetch={false}
                        title={coin.name}
                        aria-label={dotAriaLabel(coin, cell, drift, ": ")}
                        className={cn(DOT_LINK_CLASS, coinIndex >= laneDots ? "hidden sm:block" : undefined)}
                      >
                        <HorizonLogoDot coin={coin} drift={drift} />
                      </Link>
                    );
                  })
                )}
                {hiddenCoins.length > 0 ? (
                  <OverflowMarker
                    cell={cell}
                    hiddenCoins={hiddenCoins}
                    driftById={driftById}
                    onTogglePhase={onTogglePhase}
                    className="shrink-0 sm:hidden"
                  />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      {hasSelection && onClearPhases ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 bg-muted/20 px-4 py-2 text-xs">
          <span className="text-muted-foreground">
            Filtering table by{" "}
            <span className="font-medium text-foreground">{selectedLabels.join(", ")}</span>
          </span>
          <button
            type="button"
            data-testid="clear-phase-orb-filter"
            onClick={onClearPhases}
            className="pharos-focus-ring inline-flex min-h-7 items-center gap-1 rounded-full border border-border/70 bg-background px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <span>Clear phase filter</span>
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}
