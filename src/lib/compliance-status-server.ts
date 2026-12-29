import { COMPLIANCE_RECORDS } from "@shared/lib/stablecoins/compliance-registry";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";

export interface ServerComplianceStatus {
  micaStatus: MicaStatus | null;
  geniusStatus: GeniusAuthorizationStatus | null;
}

/**
 * Shared server-side projection of per-coin MiCA and GENIUS statuses.
 * Keeps raw compliance JSON parsing out of multiple server builders and client chunks.
 */
export const SERVER_COMPLIANCE_STATUS_BY_COIN_ID: ReadonlyMap<string, ServerComplianceStatus> = new Map(
  COMPLIANCE_RECORDS.map((entry) => [
    entry.id,
    {
      micaStatus: entry.mica?.status ?? null,
      geniusStatus: entry.genius?.authorizationStatus ?? null,
    },
  ]),
);
