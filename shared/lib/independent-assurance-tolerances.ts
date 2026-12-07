import type { IndependentAssuranceProduct, IndependentAssuranceReconciliationOptions } from "./independent-assurance";

export const ASSURANCE_RECONCILIATION_TOLERANCES: Partial<Record<IndependentAssuranceProduct, IndependentAssuranceReconciliationOptions>> = {
  AUDD: {
    // Nine cent-rounded chain rows plus a cent-rounded total: 10 * 0.005 AUD.
    // Preserve independently printed values and expose reconciliation differences.
    reportedLiabilityTotalTolerance: { absolute: "0.05", relativePpm: 0.01 },
  },
  AUSD: {
    // October 2026 whole-dollar categories sum to $149,579,516; the printed total is $149,579,515.
    // This reviewed $1 discrepancy is bound to the exact examined artifact.
    reviewedReport: {
      reportDate: "2026-10-31",
      reportUrl: "https://files.buildwithfern.com/agora.docs.buildwithfern.com/d631edda5c3898c419ed023261d22491d81df87e6c9a600f5d15ecd765183b5a/docs/assets/2026%20Oct%20-%20Agora%20Dollar%20Reserve%20Report.pdf",
      reportSha256: "d631edda5c3898c419ed023261d22491d81df87e6c9a600f5d15ecd765183b5a",
    },
    reportedAssetTotalTolerance: { absolute: "1", relativePpm: 1 },
  },
  EUROP: {
    reportedAssetTotalTolerance: { absolute: "1", relativePpm: 1 },
    reportedLiabilityTotalTolerance: { absolute: "1", relativePpm: 1 },
  },
  MYRC: {
    // August 2026 cash/fund schedule exceeds the asserted account total by MYR 0.03.
    reportedAssetTotalTolerance: { absolute: "0.03", relativePpm: 0.02 },
  },
  SBC: {
    // September 2026 whole-dollar rows sum to $21,593,855; the printed total is $21,593,854.
    // This reviewed $1 discrepancy is not permission for a future report's rounding.
    reviewedReport: {
      reportDate: "2026-09-30",
      reportUrl: "https://brale.xyz/assets/reports/SBC-Stable-Coin-Reserve-Attestation-Report-09-2026.pdf",
      reportSha256: "cb0ec78a24aa1826f937c2bda874ef381d28063b233580769c754f80195973a0",
    },
    reportedAssetTotalTolerance: { absolute: "1", relativePpm: 0.05 },
  },
};
