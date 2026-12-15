"use client";

import { useId } from "react";

/**
 * Returns a stable, SVG-safe id built from React's `useId()` with the given
 * prefix. Strips any characters that are illegal in SVG `id`/`url(#...)`
 * references so the value can be used for gradients, clip paths, etc.
 */
export function useSvgId(prefix: string): string {
  const rawId = useId();
  return `${prefix}-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}
