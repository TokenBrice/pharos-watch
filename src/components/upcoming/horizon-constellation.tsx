import Link from "next/link";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { DriftDisplayStatus } from "@/lib/pre-launch";
import { cn } from "@/lib/utils";
import { phaseRingSize, HORIZON_CONSTELLATION_LAYOUT } from "@/lib/horizon-constellation-layout";
import {
  PHASE_CELLS, UNPHASED_CELL, TRACKER_LANE_FIT, TRACKER_LANE_CLIP,
  HorizonLogoDot, OverflowMarker, dotAriaLabel, type HorizonCell,
} from "./horizon-constellation-parts";

const NARROW_LANE_DOTS = HORIZON_CONSTELLATION_LAYOUT.narrowLaneDots;

const DOT_LINK_CLASS =
  "pharos-focus-ring group block rounded-full transition-transform duration-200 hover:z-5 hover:scale-125 focus-visible:z-10 active:scale-110 motion-reduce:transition-none motion-reduce:hover:scale-100";

interface HorizonConstellationProps {
  wideClassName?: string;
  widePhaseClassName: string;
  narrowPhaseClassName: string;
  /**
   * Tracker layout: roomier phone lanes that clip early into a "+N" marker,
   * every coin drawn from `sm` up, and "+N" linking to the phase filter. Layout
   * only, so the static HTML already ships the final geometry.
   */
  slippage?: boolean;
  /**
   * Visitor-clock drift per coin id (`selectPreLaunchClockView`), read after
   * mount: slipped coins carry a ring and folded coins are tallied on the "+N"
   * marker. Data only; it never changes the layout.
   */
  driftById?: ReadonlyMap<string, DriftDisplayStatus>;
  /** Append the "Unphased" cell so the cells sum to the full pre-launch count. */
  includeUnphased?: boolean;
}

export function HorizonConstellation({
  wideClassName,
  widePhaseClassName,
  narrowPhaseClassName,
  slippage = false,
  driftById,
  includeUnphased = false,
}: HorizonConstellationProps): React.JSX.Element {
  const withUnphased = includeUnphased && UNPHASED_CELL.coins.length > 0;
  const cells = withUnphased ? [...PHASE_CELLS, UNPHASED_CELL] : PHASE_CELLS;
  const overflowHref = (cell: HorizonCell) => (slippage ? `/upcoming/?phase=${cell.key}#data` : "/upcoming/");

  return (
    <>
      <div
        className={cn(
          "hidden divide-x divide-border/50",
          // Six rings need the xl width; below it the lanes carry the cells.
          withUnphased ? "grid-cols-6 xl:grid" : "grid-cols-5 lg:grid",
          wideClassName,
        )}
      >
        {cells.map((cell) => {
          const { coins, layout } = cell;
          const count = coins.length;
          const { pts, hidden } = layout;
          const ringSize = phaseRingSize(count, layout);
          return (
            <div key={cell.key} className={widePhaseClassName}>
              <div className="flex h-[184px] w-full items-center justify-center">
                <div className="relative" style={{ width: ringSize, height: ringSize }}>
                  <span className="sr-only">
                    {cell.srLabel}: {count} {count === 1 ? "coin" : "coins"}
                  </span>
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-0 rounded-full border-2 ring-1 ring-inset ring-border/45 dark:border dark:ring-0 ${cell.fieldClass}`}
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
                          aria-label={dotAriaLabel(coin, cell, drift, " — ")}
                          style={{
                            left: ringSize / 2 + pts[coinIndex].x,
                            top: ringSize / 2 + pts[coinIndex].y,
                          }}
                          className={`absolute -translate-x-1/2 -translate-y-1/2 ${DOT_LINK_CLASS}`}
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
                      href={overflowHref(cell)}
                      style={{ left: ringSize / 2, top: ringSize / 2 }}
                      className="absolute -translate-x-1/2 -translate-y-1/2"
                    />
                  )}
                </div>
              </div>
              <span className="flex w-full items-center gap-1.5">
                <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-xs ${cell.markerClass}`} />
                <span className="text-2xs font-semibold text-foreground">{cell.label}</span>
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
          // Tracker lanes draw every coin from `sm` up (the lanes wrap); a phone
          // lane past six coins clips to five and ends in a tallied "+N" instead
          // of silently dropping coins on narrow phones, so rings + tallies still
          // sum to Slipped.
          const laneDots = !slippage ? NARROW_LANE_DOTS : count > TRACKER_LANE_FIT ? TRACKER_LANE_CLIP : count;
          const visibleCoins = slippage ? cell.coins : cell.coins.slice(0, laneDots);
          const hiddenCoins = slippage ? cell.coins.slice(laneDots) : [];
          return (
            <div key={cell.key} className={narrowPhaseClassName}>
              <div
                className={cn(
                  "flex shrink-0 items-center gap-1.5",
                  slippage ? "w-[7.25rem] sm:w-40" : "w-[5.1rem] sm:w-36",
                )}
              >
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
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-nowrap items-center overflow-hidden border-l border-border/50 pl-2 sm:flex-wrap sm:gap-2 sm:overflow-visible sm:pl-3",
                  // Rings sit outside the dot box: leave room so the lane clip does not cut them.
                  slippage ? "gap-0.5 py-1 pr-1" : "gap-0",
                )}
              >
                <span className="sr-only">
                  {count} {count === 1 ? "coin" : "coins"}
                </span>
                {count === 0 ? (
                  <span
                    aria-hidden="true"
                    className="h-3 w-3 rounded-full border border-border bg-muted/50 opacity-50"
                  />
                ) : (
                  visibleCoins.map((coin, coinIndex) => {
                    const drift = driftById?.get(coin.id);
                    return (
                      <Link
                        key={coin.id}
                        href={buildStablecoinUrl(coin.id)}
                        prefetch={false}
                        title={coin.name}
                        aria-label={dotAriaLabel(coin, cell, drift, " — ")}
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
                    href={overflowHref(cell)}
                    className="shrink-0 sm:hidden"
                  />
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
