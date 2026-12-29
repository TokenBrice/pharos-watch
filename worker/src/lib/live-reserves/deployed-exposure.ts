import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";

/** Standing-structure review horizon for ERC-4626 `deployedExposure` attributions (90 days). */
export const DEPLOYED_EXPOSURE_MAX_AGE_SEC =
  V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.standingStructureMaxAgeSec;
