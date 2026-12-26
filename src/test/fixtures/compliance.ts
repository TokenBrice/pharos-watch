import type { GeniusComplianceRow, MicaComplianceRow } from "@/lib/compliance-model";

export const COMPLIANCE_REFERENCE_FIXTURE = {
  label: "Regulator register",
  url: "https://example.com/register",
};

export const GENIUS_DETAIL_FIXTURE = {
  genius: {
    references: [COMPLIANCE_REFERENCE_FIXTURE],
    applicabilityBasis: {
      summary: "Reviewed payment-stablecoin applicability.",
      references: [
        COMPLIANCE_REFERENCE_FIXTURE,
        { label: "Applicability source", url: "https://example.com/basis" },
      ],
    },
    foreignExceptionEvidence: {
      summary: "Reviewed foreign exception posture.",
      references: [{ label: "Foreign exception source", url: "https://example.com/foreign" }],
    },
    negativeEvidenceReview: {
      summary: "No token-specific authorization found.",
      sourcesChecked: ["OCC public releases", "Federal Register"],
      references: [COMPLIANCE_REFERENCE_FIXTURE],
    },
    notes: "Issuer-specific review note.",
    reviewer: "pharos",
    reviewedAt: "2026-10-08",
  },
};

export function makeGeniusComplianceRow(id: string, overrides: Partial<GeniusComplianceRow> = {}): GeniusComplianceRow {
  return {
    regime: "genius",
    id,
    name: "Fixture Dollar",
    symbol: "FIX",
    peg: "USD",
    status: "unknown",
    applicability: "unclear",
    issuerPathway: "unknown",
    issuerEntity: "Fixture Issuer",
    primaryFederalRegulator: "OCC",
    hasAnyDisclosure: true,
    reserveDisclosurePresent: true,
    redemptionPolicyPresent: false,
    monthlyAttestationPresent: false,
    reserveReportNote: "Latest report period end 2026-09-30",
    reviewedAt: "2026-09-30",
    ...overrides,
  };
}

export function makeMicaComplianceRow(overrides: Partial<MicaComplianceRow> = {}): MicaComplianceRow {
  return {
    regime: "mica",
    id: "fixture-emt",
    name: "Fixture EMT",
    symbol: "FEMT",
    peg: "EUR",
    status: "authorized",
    tokenType: "EMT",
    authorizationType: "emi",
    competentAuthority: "ACPR",
    significant: false,
    references: [COMPLIANCE_REFERENCE_FIXTURE],
    ...overrides,
  };
}
