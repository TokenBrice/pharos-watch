import { isBlacklistStatus } from "./classification/freeze";
import {
  getBlacklistStatusLabel,
  type BlacklistStatus,
} from "./report-card-blacklist-matchers";
import { CLIENT_TRACKED_META_BY_ID } from "./stablecoins/client-registry";

function getTrackedBlacklistStatus(stablecoinId: string): BlacklistStatus | null {
  const metadata = CLIENT_TRACKED_META_BY_ID.get(stablecoinId);
  const reviewedStatus = metadata?.blacklistStatus;
  if (isBlacklistStatus(reviewedStatus)) return reviewedStatus;
  return null;
}

export function getResolvedBlacklistStatus(stablecoinId: string): BlacklistStatus | null {
  return getTrackedBlacklistStatus(stablecoinId);
}

export function getResolvedBlacklistStatusLabel(stablecoinId: string): ReturnType<typeof getBlacklistStatusLabel> | null {
  const status = getResolvedBlacklistStatus(stablecoinId);
  return status === null ? null : getBlacklistStatusLabel(status);
}
