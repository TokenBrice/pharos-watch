"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// D4 — Linked-axis brushing + synchronized crosshair context
// ---------------------------------------------------------------------------

/**
 * Brushed time window as `[fromMs, toMs]`. `null` means "no brush — show the
 * full controlled range". When set, both paired charts re-domain to the
 * window.
 */
export type BrushedRange = readonly [number, number] | null;

export interface MarketDataChartSync {
  /** Currently hovered timestamp on either chart, or null. */
  hoveredTs: number | null;
  setHoveredTs: (ts: number | null) => void;
  brushedRange: BrushedRange;
  setBrushedRange: (next: BrushedRange) => void;
}

const MarketDataChartSyncContext = createContext<MarketDataChartSync | null>(null);

/**
 * Provides shared hover + brush state to the McapChart / PegDeviationChart
 * pair in `MarketDataSection`. Both charts subscribe via
 * `useMarketDataChartSync` and broadcast their hovered timestamp + brushed
 * window. The context is intentionally narrow — it's a UI sync channel, not a
 * data store.
 */
export function MarketDataChartSyncProvider({ children }: { children: ReactNode }) {
  const [hoveredTs, setHoveredTsState] = useState<number | null>(null);
  const [brushedRange, setBrushedRangeState] = useState<BrushedRange>(null);
  const setHoveredTs = useCallback((ts: number | null) => setHoveredTsState(ts), []);
  const setBrushedRange = useCallback((next: BrushedRange) => setBrushedRangeState(next), []);
  const value = useMemo(
    () => ({ hoveredTs, setHoveredTs, brushedRange, setBrushedRange }),
    [hoveredTs, brushedRange, setHoveredTs, setBrushedRange],
  );
  return <MarketDataChartSyncContext.Provider value={value}>{children}</MarketDataChartSyncContext.Provider>;
}

/**
 * Optional consumer of `MarketDataChartSyncContext`. Returns `null` when used
 * outside the provider so the same chart components can render standalone
 * (e.g. on the home page) without forcing the provider.
 */
export function useMarketDataChartSync(): MarketDataChartSync | null {
  return useContext(MarketDataChartSyncContext);
}

export function useChartSyncHandlers(sync: MarketDataChartSync | null) {
  const handleMouseMove = useCallback(
    (e: { activeLabel?: string | number } | null) => {
      if (!sync) return;
      const next = e?.activeLabel != null ? Number(e.activeLabel) : null;
      if (next == null || !Number.isFinite(next)) return;
      sync.setHoveredTs(next);
    },
    [sync],
  );
  const handleMouseLeave = useCallback(() => {
    sync?.setHoveredTs(null);
  }, [sync]);

  return useMemo(() => ({ handleMouseMove, handleMouseLeave }), [handleMouseMove, handleMouseLeave]);
}

// ---------------------------------------------------------------------------
// D4 — Synchronized SVG crosshair (absolutely-positioned overlay)
// ---------------------------------------------------------------------------

/**
 * Signals to child Recharts `<DateTooltip>` instances that a `ChartCrosshairOverlay`
 * is mounted over the plot, so Recharts suppresses its own duplicate cursor line.
 */
export const ChartCrosshairMountedContext = createContext(false);

export function useChartCrosshairMounted(): boolean {
  return useContext(ChartCrosshairMountedContext);
}

interface ChartCrosshairOverlayProps {
  /** Hovered ms timestamp (or null to hide). */
  hoveredTs: number | null;
  /** First / last ts of the visible data window — the chart's x-domain. */
  domain: readonly [number, number] | null;
  /**
   * Plot-area inset (px) from the wrapper's left edge. Should match the
   * Recharts `<YAxis width>` (default 68 via `MonoYAxis`).
   */
  plotInsetLeft: number;
  /** Plot-area inset from the wrapper's right edge. Matches chart `margin.right`. */
  plotInsetRight: number;
  /** Top inset matching the chart's `margin.top`. */
  plotInsetTop: number;
  /** Bottom inset matching the chart's `margin.bottom` (the x-axis area). */
  plotInsetBottom: number;
  className?: string;
}

/**
 * Vertical hairline drawn over the chart's plot area at the x-position of
 * `hoveredTs`. Rendered as an absolutely-positioned overlay so the same
 * primitive works against any Recharts chart layout — we don't depend on
 * Recharts injecting internal axis maps.
 *
 * Use case: paired charts subscribing to the same shared `hoveredTs` via
 * `MarketDataChartSyncContext`. Hover on chart A → both A and B render a
 * matched hairline at the same timestamp.
 */
export function ChartCrosshairOverlay({
  hoveredTs,
  domain,
  plotInsetLeft,
  plotInsetRight,
  plotInsetTop,
  plotInsetBottom,
  className,
}: ChartCrosshairOverlayProps) {
  if (hoveredTs == null || !domain) return null;
  const [from, to] = domain;
  if (hoveredTs < from || hoveredTs > to || to <= from) return null;
  const t = (hoveredTs - from) / (to - from);
  return (
    <div
      aria-hidden
      className={cn("pointer-events-none absolute", className)}
      style={{
        left: plotInsetLeft,
        right: plotInsetRight,
        top: plotInsetTop,
        bottom: plotInsetBottom,
      }}
    >
      <div
        className="absolute top-0 bottom-0 border-l border-dashed border-foreground/55"
        style={{ left: `${t * 100}%` }}
      />
    </div>
  );
}
