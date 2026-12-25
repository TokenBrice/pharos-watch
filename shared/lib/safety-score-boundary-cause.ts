import type { SafetyScoreBoundaryCause } from "../types/safety-score-history";
import {
  safetyScorePublicationIdentitiesShareScoringContract,
  type SafetyScorePublicationIdentityContract,
} from "./safety-score-publication";

/** Names the first contract field that differs. Never makes two identities comparable. */
export function classifySafetyScoreBoundaryCause(
  previous: SafetyScorePublicationIdentityContract | null,
  current: SafetyScorePublicationIdentityContract,
): SafetyScoreBoundaryCause {
  if (!previous) return "unknown";
  if (previous.model !== current.model) return "model";
  if (previous.schemaVersion !== current.schemaVersion) return "schema";
  if (previous.methodologyVersion !== current.methodologyVersion) return "methodology-version";
  if (!safetyScorePublicationIdentitiesShareScoringContract(previous, current)) return "policy";
  return previous.evaluationBuildDigest !== current.evaluationBuildDigest ? "evaluator-build" : "unknown";
}
