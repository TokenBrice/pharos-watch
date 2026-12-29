"use client";

import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";

interface HistorySwitcherSlotValue {
  node: ReactNode;
  /** Registers a mounted header slot; returns its release. */
  claim: () => () => void;
}

export const HistorySwitcherContext = createContext<HistorySwitcherSlotValue | null>(null);

/**
 * The History view switcher, drawn inside the active panel's card header. A
 * panel card renders this in its header; while the active panel renders none,
 * the shell draws the switcher above the card instead, so it is never lost.
 */
export function HistorySwitcherSlot() {
  const slot = useContext(HistorySwitcherContext);
  const claim = slot?.claim;
  // A layout effect, so the shell drops its fallback copy before paint.
  useLayoutEffect(() => claim?.(), [claim]);
  return slot?.node ?? null;
}
