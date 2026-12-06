import { createHash } from "node:crypto";
import { compareCodeUnits } from "@shared/lib/compare";
import type { ACTIVE_STABLECOINS, FROZEN_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { DEAD_STABLECOINS } from "@shared/lib/dead-stablecoins";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";

export interface ReportCardRegistryRows {
  activeStablecoins: typeof ACTIVE_STABLECOINS;
  frozenStablecoins: typeof FROZEN_STABLECOINS;
  deadStablecoins: typeof DEAD_STABLECOINS;
}

// Node-only callers: native SHA-256 of the same UTF-8 text is byte-identical to
// the runtime-neutral `sha256Hex`, whose JS rounds over this ~25 MB catalog run
// ~7x slower under V8 coverage and re-run on every replay snapshot verification.
export function fingerprintReportCardRegistryRows(rows: ReportCardRegistryRows): string {
  return createHash("sha256").update(stableJsonStringifyV1({
    domain: "report-cards.fixed-input.registry.v1",
    activeStablecoins: [...rows.activeStablecoins].sort((a, b) => compareCodeUnits(a.id, b.id)),
    frozenStablecoins: [...rows.frozenStablecoins].sort((a, b) => compareCodeUnits(a.id, b.id)),
    deadStablecoins: [...rows.deadStablecoins].sort((a, b) => compareCodeUnits(a.id, b.id)),
  }), "utf8").digest("hex");
}
