"use client";

import { X } from "lucide-react";
import Link from "next/link";
import type { CSSProperties } from "react";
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

const ORB_DOT_CLASS =
  "xl:pointer-events-auto xl:absolute xl:z-10 xl:block xl:-translate-x-1/2 xl:-translate-y-1/2";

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
      {/* One DOM tree: stacked lanes below xl, then a column of orbs per phase.
          Orb geometry travels as inline offsets that only apply once absolute. */}
      <div
        className={cn(
          "flex-1 divide-y divide-border/50 xl:grid xl:divide-x xl:divide-y-0",
          withUnphased ? "xl:grid-cols-6" : "xl:grid-cols-5",
        )}
      >
        {cells.map((cell) => {
          const { coins, layout } = cell;
          const count = coins.length;
          const { pts, hidden } = layout;
          const ringSize = phaseRingSize(count, layout);
          const laneDots = count > TRACKER_LANE_FIT ? TRACKER_LANE_CLIP : count;
          const laneHiddenCoins = coins.slice(laneDots);
          const isSelected = selectedPhases?.has(cell.key) ?? false;
          const label = (
            <>
              <span
                aria-hidden="true"
                className={cn("h-2 w-2 shrink-0 rounded-xs", cell.markerClass, count === 0 ? "opacity-40 xl:opacity-100" : "")}
              />
              <span className={cn("text-2xs font-semibold", isSelected ? "text-brand-accent-text" : "text-foreground")}>
                {cell.label}
              </span>
              <span aria-hidden="true" className="text-3xs leading-none text-muted-foreground/50 sm:text-2xs">
                ·
              </span>
              <span className="pharos-numeric text-3xs text-muted-foreground sm:text-2xs">{count}</span>
            </>
          );

          return (
            <div
              key={cell.key}
              className={cn(
                "relative flex items-center gap-2 px-3 py-2.5 transition-colors sm:gap-3 sm:px-4 sm:py-3.5 xl:flex-col xl:justify-center xl:gap-4 xl:px-3 xl:py-6",
                isSelected ? "bg-brand-accent/8" : "",
                hasSelection && !isSelected ? "opacity-65 xl:opacity-60 xl:hover:opacity-90" : "",
              )}
            >
              {onTogglePhase ? (
                // From xl the label button's overlay makes the whole cell clickable.
                <button
                  type="button"
                  data-phase-orb={cell.key}
                  aria-pressed={isSelected}
                  aria-label={`Filter table by ${cell.label} phase (${count} ${count === 1 ? "coin" : "coins"})`}
                  onClick={() => onTogglePhase(cell.key)}
                  className={cn(
                    "pharos-focus-ring flex min-h-11 w-[7.25rem] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left transition-colors sm:min-h-8 sm:w-40",
                    "xl:order-last xl:min-h-0 xl:w-full xl:bg-transparent xl:px-0 xl:ring-0 xl:after:absolute xl:after:inset-0 xl:after:transition-colors xl:hover:bg-transparent xl:hover:after:bg-muted/25 xl:focus-visible:ring-2",
                    isSelected ? "bg-brand-accent/12 ring-1 ring-brand-accent" : "hover:bg-muted/40",
                  )}
                >
                  {label}
                </button>
              ) : (
                <div className="flex w-[7.25rem] shrink-0 items-center gap-1.5 sm:w-40 xl:order-last xl:w-full">{label}</div>
              )}

              <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-hidden border-l border-border/50 py-1 pl-2 pr-1 sm:flex-wrap sm:gap-2 sm:overflow-visible sm:pl-3 xl:pointer-events-none xl:relative xl:z-10 xl:h-[184px] xl:w-full xl:flex-none xl:justify-center xl:border-l-0 xl:p-0">
                <div
                  className="contents xl:relative xl:block xl:h-[var(--phase-ring)] xl:w-[var(--phase-ring)]"
                  style={{ "--phase-ring": `${ringSize}px` } as CSSProperties}
                >
                  <span className="sr-only">
                    {cell.srLabel}: {count} {count === 1 ? "coin" : "coins"}
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none absolute inset-0 hidden rounded-full border-2 ring-1 ring-inset ring-border/45 transition-all dark:border dark:ring-0 xl:block",
                      cell.fieldClass,
                      isSelected
                        ? "ring-2 ring-brand-accent ring-offset-2 ring-offset-card dark:ring-2 dark:ring-brand-accent"
                        : "",
                    )}
                  />
                  {count === 0 ? (
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 rounded-full border border-border bg-muted/50 opacity-50 xl:absolute xl:left-1/2 xl:top-1/2 xl:-translate-x-1/2 xl:-translate-y-1/2"
                    />
                  ) : (
                    coins.map((coin, coinIndex) => {
                      const drift = driftById?.get(coin.id);
                      const point = pts[coinIndex];
                      return (
                        <Link
                          key={coin.id}
                          href={buildStablecoinUrl(coin.id)}
                          prefetch={false}
                          title={coin.name}
                          aria-label={dotAriaLabel(coin, cell, drift, ": ")}
                          style={point ? { left: ringSize / 2 + point.x, top: ringSize / 2 + point.y } : undefined}
                          className={cn(
                            DOT_LINK_CLASS,
                            coinIndex >= laneDots ? "hidden sm:block" : undefined,
                            point ? ORB_DOT_CLASS : "xl:hidden",
                          )}
                        >
                          <HorizonLogoDot coin={coin} drift={drift} />
                        </Link>
                      );
                    })
                  )}
                  {/* The phone lane and the orb clip at different counts, so each names its own remainder. */}
                  {laneHiddenCoins.length > 0 ? (
                    <OverflowMarker
                      cell={cell}
                      hiddenCoins={laneHiddenCoins}
                      driftById={driftById}
                      onTogglePhase={onTogglePhase}
                      className="shrink-0 sm:hidden"
                    />
                  ) : null}
                  {hidden > 0 ? (
                    <OverflowMarker
                      cell={cell}
                      hiddenCoins={coins.slice(pts.length)}
                      driftById={driftById}
                      onTogglePhase={onTogglePhase}
                      style={{ left: ringSize / 2, top: ringSize / 2 }}
                      className="pointer-events-auto absolute z-10 hidden -translate-x-1/2 -translate-y-1/2 xl:inline-flex"
                    />
                  ) : null}
                </div>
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
