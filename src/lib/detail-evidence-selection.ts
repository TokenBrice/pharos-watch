import type { ApiMeta } from "@/lib/api";
import type { StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { RETAINED_EVIDENCE_MAX_AGE_MS } from "@/lib/retained-evidence-policy";

export interface DetailEvidence {
  data: StablecoinLiveSummary;
  meta: Extract<ApiMeta, { updatedAt: number }>;
}

function producerClocks(evidence: DetailEvidence): number[] {
  return [evidence.meta.updatedAt, evidence.data.priceUpdatedAt, evidence.data.priceObservedAt,
    evidence.data.priceSyncedAt, evidence.data.supplyObservedAt].filter((ts): ts is number => ts != null);
}

export function detailEvidenceExpiryMs(evidence: DetailEvidence): number {
  return Math.min(...producerClocks(evidence)) * 1000 + RETAINED_EVIDENCE_MAX_AGE_MS + 1;
}

export function isRetainableDetailEvidence(evidence: DetailEvidence, nowMs: number): boolean {
  return evidence.meta.updatedAt != null && producerClocks(evidence).every((ts) => ts > 0 && ts * 1000 <= nowMs)
    && nowMs < detailEvidenceExpiryMs(evidence);
}

/** An equal aggregate clock is not an immutable payload identity: current overlays win. */
export function selectDetailEvidence(
  current: { data: StablecoinLiveSummary | undefined; meta: ApiMeta | null | undefined },
  retained: DetailEvidence | null,
  nowMs: number,
  currentIsUnqualified = false,
): { data: StablecoinLiveSummary | undefined; meta: ApiMeta | null; isRetained: boolean } {
  const savedAt = retained?.meta.updatedAt;
  const currentAt = current.meta?.updatedAt;
  // Build seeds and failed refreshes cannot qualify equal-clock older overlays.
  // Explicit current quarantine remains unavailable; never resurrect old supply.
  const newerUnqualifiedOverlay = currentIsUnqualified && retained && current.data && savedAt === currentAt
    && !(current.data.supplyRestored === true && current.data.supplyObservedAt == null)
    && ((retained.data.priceUpdatedAt ?? 0) > (current.data.priceUpdatedAt ?? 0)
      || (retained.data.supplyObservedAt ?? 0) > (current.data.supplyObservedAt ?? 0));
  if (retained && isRetainableDetailEvidence(retained, nowMs)
    && (!current.data || currentAt == null || savedAt! > currentAt || newerUnqualifiedOverlay)) {
    const meta = { ...retained.meta, status: "stale" as const, reason: "retained-browser-evidence" };
    return { data: retained.data, meta, isRetained: true };
  }
  return { data: current.data, meta: current.meta ?? null, isRetained: false };
}
