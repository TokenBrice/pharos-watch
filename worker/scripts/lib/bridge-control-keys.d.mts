import type { V9ReviewedIncident } from "@shared/types/safety-score-v9-incidents";

/** Control keys the production bridge compiler emits for one asset's authored risk review. */
export function compileBridgeControlKeys(
  meta: { readonly id: string },
  incidents: readonly V9ReviewedIncident[],
  clockSec: number,
): Set<string>;
