import type { StablecoinMeta } from "../types/stablecoin-meta-schemas";
import { FREEZE_STATUS_TAXONOMY, normalizeFreezeStatusFromReview, type BlacklistStatus } from "./classification/freeze";

export type { BlacklistStatus };

export function getBlacklistStatusLabel(
  status: BlacklistStatus,
): "Yes" | "Possible" | "Upstream" | "No" {
  return FREEZE_STATUS_TAXONOMY[normalizeFreezeStatusFromReview(status)].shortLabel;
}

export function resolveBlacklistStatus(meta: StablecoinMeta): BlacklistStatus {
  const status = meta.blacklistabilityReview?.reviewedStatus;
  if (status === undefined) {
    throw new Error(`Stablecoin ${meta.id} has no reviewed blacklistability status`);
  }
  return status;
}

export function resolveBlacklistStatuses(
  metas: readonly StablecoinMeta[],
): Map<string, BlacklistStatus> {
  return new Map(metas.map((meta) => [meta.id, resolveBlacklistStatus(meta)]));
}
