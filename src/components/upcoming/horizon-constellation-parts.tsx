import Link from "next/link";

import { PHASE_DOT, type DriftDisplayStatus } from "@/lib/pre-launch";
import {
  LAUNCH_PHASE_LABELS,
  PRE_LAUNCH_DRIFT_RING_CLASSES,
  PRE_LAUNCH_DRIFT_SHORT_LABELS,
  PRE_LAUNCH_UNPHASED_LABEL,
} from "@shared/lib/classification/pre-launch";
import {
  HORIZON_COINS_BY_PHASE,
  HORIZON_CONSTELLATION_LAYOUT,
  HORIZON_PHASE_FIELD_CLASSES,
  HORIZON_PHASE_LAYOUTS,
  HORIZON_PHASE_ORDER,
  HORIZON_UNPHASED_LAYOUT,
  HORIZON_UNPHASED_STABLECOINS,
  type HorizonPhaseLayout,
} from "@/lib/horizon-constellation-layout";
import { resolveCompactLogoSrc } from "@/lib/logo-variants";
import { getLogoSrc, logosById } from "@/lib/logos";
import type { StablecoinClientMeta } from "@shared/types/stablecoin-client-meta";
import type { UpcomingLaunchPhase } from "@shared/types/stablecoin-lifecycle";
import { cn } from "@/lib/utils";

export type HorizonPhaseKey = UpcomingLaunchPhase | "unphased";

const DOT = HORIZON_CONSTELLATION_LAYOUT.dot;
const LOGO_INNER = HORIZON_CONSTELLATION_LAYOUT.logoInner;
/** Tracker phone lane: up to six dots fit a 320px screen; past that, five plus "+N". */
export const TRACKER_LANE_FIT = 6;
export const TRACKER_LANE_CLIP = 5;

const DOT_CLASS =
  "flex items-center justify-center overflow-hidden rounded-full border border-border/60 bg-background/90 text-3xs font-bold text-muted-foreground transition-colors group-hover:border-border group-hover:bg-background dark:border-transparent dark:bg-foreground/12 dark:text-foreground/80 dark:ring-1 dark:ring-border/60 dark:group-hover:bg-foreground/20";

const UNPHASED_FIELD_CLASS = "border-dashed border-muted-foreground/45 bg-muted/30 dark:border-border dark:bg-muted/20";
const UNPHASED_DOT_CLASS = "border border-dashed border-muted-foreground/60 bg-transparent";

type HorizonCellCoin = Pick<StablecoinClientMeta, "id" | "name" | "symbol">;

export interface HorizonCell {
  key: HorizonPhaseKey;
  label: string;
  srLabel: string;
  markerClass: string;
  fieldClass: string;
  coins: readonly HorizonCellCoin[];
  layout: HorizonPhaseLayout;
}

export const PHASE_CELLS: readonly HorizonCell[] = HORIZON_PHASE_ORDER.map((phase, index) => ({
  key: phase,
  label: LAUNCH_PHASE_LABELS[phase],
  srLabel: LAUNCH_PHASE_LABELS[phase],
  markerClass: PHASE_DOT[phase],
  fieldClass: HORIZON_PHASE_FIELD_CLASSES[phase],
  coins: HORIZON_COINS_BY_PHASE[index],
  layout: HORIZON_PHASE_LAYOUTS[index],
}));

export const UNPHASED_CELL: HorizonCell = {
  key: "unphased",
  label: PRE_LAUNCH_UNPHASED_LABEL,
  srLabel: "Phase not assigned",
  markerClass: UNPHASED_DOT_CLASS,
  fieldClass: UNPHASED_FIELD_CLASS,
  coins: HORIZON_UNPHASED_STABLECOINS,
  layout: HORIZON_UNPHASED_LAYOUT,
};

export function HorizonLogoDot({ coin, drift }: { coin: HorizonCellCoin; drift?: DriftDisplayStatus }): React.JSX.Element {
  const logoSrc = resolveCompactLogoSrc(getLogoSrc(logosById, coin.id), LOGO_INNER);
  const fallback = (coin.symbol || coin.name).trim().charAt(0).toUpperCase();

  return (
    <span
      aria-hidden="true"
      className={cn(DOT_CLASS, drift ? PRE_LAUNCH_DRIFT_RING_CLASSES[drift] : undefined)}
      style={{ width: DOT, height: DOT }}
    >
      {logoSrc ? (
        <img
          src={logoSrc}
          alt=""
          loading="eager"
          // Decorative 18px marks: low priority keeps React from hoisting a
          // <link rel="preload"> per logo into the document head.
          fetchPriority="low"
          decoding="async"
          draggable={false}
          className="rounded-full object-contain"
          style={{ width: LOGO_INNER, height: LOGO_INNER }}
        />
      ) : (
        fallback
      )}
    </span>
  );
}

export function dotAriaLabel(coin: HorizonCellCoin, cell: HorizonCell, drift: DriftDisplayStatus | undefined, separator: ": " | " — "): string {
  const slippage = drift ? PRE_LAUNCH_DRIFT_SHORT_LABELS[drift] : undefined;
  return `${coin.name} (${coin.symbol})${separator}${cell.srLabel}${slippage ? `, ${slippage}` : ""}`;
}

function tallyHidden(
  coins: readonly HorizonCellCoin[],
  driftById: ReadonlyMap<string, DriftDisplayStatus> | undefined,
): { pushed: number; overdue: number } {
  let pushed = 0;
  let overdue = 0;
  if (!driftById) return { pushed, overdue };
  for (const coin of coins) {
    const drift = driftById.get(coin.id);
    if (drift === "overdue") overdue += 1;
    else if (drift === "pushed-once" || drift === "pushed-multiple") pushed += 1;
  }
  return { pushed, overdue };
}

export function OverflowMarker({
  cell,
  hiddenCoins,
  driftById,
  href = `/upcoming/?phase=${cell.key}#data`,
  onTogglePhase,
  className,
  style,
}: {
  cell: HorizonCell;
  hiddenCoins: readonly HorizonCellCoin[];
  driftById?: ReadonlyMap<string, DriftDisplayStatus>;
  href?: string;
  onTogglePhase?: (phase: HorizonPhaseKey) => void;
  className?: string;
  style?: React.CSSProperties;
}): React.JSX.Element {
  const { pushed, overdue } = tallyHidden(hiddenCoins, driftById);
  const tallyLabel = [pushed > 0 ? `${pushed} pushed` : null, overdue > 0 ? `${overdue} overdue` : null]
    .filter(Boolean)
    .join(", ");
  const ariaLabel = `${hiddenCoins.length} more ${cell.label.toLowerCase()} stablecoins${tallyLabel ? ` (${tallyLabel})` : ""}`;
  const sharedClass = cn(
    "pharos-focus-ring pharos-numeric inline-flex items-center gap-1 rounded-md border border-border/60 bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground",
    className,
  );
  const content = (
    <>
      +{hiddenCoins.length}
      {pushed > 0 ? (
        <span aria-hidden="true" className="inline-flex items-center gap-0.5 text-3xs">
          <span className="h-1.5 w-1.5 rounded-full bg-state-warn-solid" />
          {pushed}
        </span>
      ) : null}
      {overdue > 0 ? (
        <span aria-hidden="true" className="inline-flex items-center gap-0.5 text-3xs">
          <span className="h-1.5 w-1.5 rounded-full bg-state-danger-solid" />
          {overdue}
        </span>
      ) : null}
    </>
  );

  if (onTogglePhase) {
    return (
      <button
        type="button"
        aria-label={ariaLabel}
        style={style}
        onClick={() => onTogglePhase(cell.key)}
        className={sharedClass}
      >
        {content}
      </button>
    );
  }

  return (
    <Link
      href={href}
      aria-label={ariaLabel}
      style={style}
      className={sharedClass}
    >
      {content}
    </Link>
  );
}
