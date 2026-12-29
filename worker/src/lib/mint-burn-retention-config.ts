import { DAY_SECONDS } from "@shared/lib/time-constants";

export const MINT_BURN_EVENT_RETENTION_SEC = 8 * DAY_SECONDS;
export const MINT_BURN_HOURLY_RETENTION_SEC = 95 * DAY_SECONDS;

export function mintBurnRetainedHourlyFloor(now: number): number {
  return Math.ceil((now - MINT_BURN_EVENT_RETENTION_SEC) / 3600) * 3600;
}
