import { isNearParUnconfirmedOpenIncident } from "@shared/lib/active-depegs";
import type { OpenIncidentEvidence } from "@shared/lib/classification";
import { cn } from "@/lib/utils";

/** Live recovery evidence and the forecast at lock describe different things. */
export function OpenIncidentDetail({
  row,
  evidenceLabel,
  verdict,
}: {
  row: { evidence: OpenIncidentEvidence; bps: number | null; pegCurrency: string };
  evidenceLabel: string | null | undefined;
  verdict: { label: string; accent: string } | null;
}) {
  return (
    <>
      {evidenceLabel ? (
        <span>
          {isNearParUnconfirmedOpenIncident(row.evidence, row.bps, row.pegCurrency) ? "Near par · " : null}
          {evidenceLabel}
        </span>
      ) : null}
      {verdict ? (
        <span>
          Outlook · <span className={cn("font-semibold", verdict.accent)} title={verdict.label}>{verdict.label}</span>
        </span>
      ) : null}
    </>
  );
}
