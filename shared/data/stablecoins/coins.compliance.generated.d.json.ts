import type { GeniusComplianceSummary } from "../../types/stablecoin-client-meta";
import type { MicaProfile } from "../../types/stablecoin-meta-compliance-schemas";
import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";

interface ComplianceProjectionEntry {
  id: string;
  mica?: MicaProfile;
  micaAuthorizedEntityId?: string;
  genius?: GeniusComplianceSummary;
  geniusIssuerEntityId?: string;
  proofOfReserves?: Pick<NonNullable<StablecoinMeta["proofOfReserves"]>, "latestReport">;
}

declare const complianceAsset: ComplianceProjectionEntry[];
export default complianceAsset;
