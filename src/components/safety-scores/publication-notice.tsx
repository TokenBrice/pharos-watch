import { CalloutBanner } from "@/components/callout-banner";
import { formatDataHealthTimestamp } from "@/lib/data-health";
import type { SafetyScoreAcceptedEvidenceAssessment } from "@shared/lib/safety-score-publication";

/** Neutral provenance. QueryFreshnessNotices owns the separate public stale band. */
export function SafetyPublicationNotice({ evidence }: { evidence: SafetyScoreAcceptedEvidenceAssessment | null }) {
  if (!evidence || (!evidence.held && evidence.withinBudget)) return null;
  return (
    <CalloutBanner>
      {evidence.held && "Ratings are held at the last verified snapshot. "}
      {evidence.reason === "accepted-evidence-stale" && evidence.acceptedAtSec != null
        ? `Safety Scores as of ${formatDataHealthTimestamp(evidence.acceptedAtSec * 1000, "en-US", "UTC")}.`
        : !evidence.withinBudget && "The Safety Score publication time could not be verified."}
    </CalloutBanner>
  );
}
