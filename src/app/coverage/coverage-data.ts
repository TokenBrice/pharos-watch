import { COMPLIANCE_RECORDS } from "@shared/lib/stablecoins/compliance-registry";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import type { CoveragePageData } from "@/lib/coverage-matrix-model";

// Build-only. Keep long-form evidence and policy evaluation out of the client.
const documentation = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.documentation;

export const coveragePageData: CoveragePageData = {
  complianceById: Object.fromEntries(COMPLIANCE_RECORDS.map(({ id, mica, genius }) => [
    id,
    [mica?.status ?? null, mica?.tokenType ?? null, mica?.competentAuthority ?? null, genius?.authorizationStatus ?? null],
  ] as const)),
  documentationLabels: Object.fromEntries((documentation?.reasons ?? []).map(({ reason, publicLabel }) => [reason, publicLabel])),
};
