import complianceAsset from "../../data/stablecoins/coins.compliance.generated.json";
import type { GeniusComplianceSummary } from "../../types/stablecoin-client-meta";
import type { PagesStablecoinMeta } from "./field-audience";

/** Projection emitted by buildComplianceRegistryOutput, independent of the full coin catalog. */
export interface ComplianceRecord extends Pick<PagesStablecoinMeta, "id" | "mica"> {
  micaAuthorizedEntityId?: string;
  genius?: GeniusComplianceSummary;
  geniusIssuerEntityId?: string;
  proofOfReserves?: Pick<NonNullable<PagesStablecoinMeta["proofOfReserves"]>, "latestReport">;
}

export const COMPLIANCE_RECORDS = complianceAsset as readonly ComplianceRecord[];
export const COMPLIANCE_BY_ID: ReadonlyMap<string, ComplianceRecord> = new Map(
  COMPLIANCE_RECORDS.map((record) => [record.id, record]),
);
