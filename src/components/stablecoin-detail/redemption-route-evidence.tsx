import type { ReactNode } from "react";
import { MethodologyHint } from "@/components/methodology-hint";
import { EvidenceFooter } from "@/components/module-shell/evidence-footer";
import { EvidenceModule, type EvidenceModuleVariant } from "@/components/module-shell/evidence-module";
import { ScorePill } from "@/components/module-shell/score-pill";
import { redemptionRouteId } from "@shared/lib/redemption-route-identity";
import {
  REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS,
  type RedemptionCoverageReasonCode,
} from "@shared/data/coverage-dispositions/redemption-coverage-dispositions";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";

type ExitAlternativeRoute = NonNullable<SafetyScoreV9CurrentCard["breakdowns"]>["exit"]["alternatives"][number];

/** Opaque publication keys may change across generations; only typed identity joins routes. */
export function isEntryRoute(
  route: Pick<ExitAlternativeRoute, "routeId" | "lane">,
  entry: RedemptionBackstopEntry,
): boolean {
  return route.lane === "redemption" && route.routeId === redemptionRouteId(entry.stablecoinId, entry.routeFamily);
}

const NO_HOLDER_ROUTE_REASONS: Partial<Record<RedemptionCoverageReasonCode, string>> = {
  "pegkeeper-only": "Only PegKeeper contracts redeem; holders exit through markets.",
  "no-holder-route": "No issuer or protocol route lets ordinary holders redeem; holders exit through markets.",
  "borrower-repay-only": "Only borrowers repaying debt reclaim collateral; holders exit through markets.",
  "secondary-market-only": "Holders exit through secondary markets only.",
};

/** The reviewed "no holder route" reason for a coin without a scored route, if one is published. */
function noHolderRouteReason(coinId: string) {
  const disposition = REVIEWED_REDEMPTION_COVERAGE_DISPOSITIONS.find((row) => row.id === coinId);
  const reason = disposition ? NO_HOLDER_ROUTE_REASONS[disposition.reasonCode] : undefined;
  return disposition && reason !== undefined ? { disposition, reason } : null;
}

/** Whether `RedemptionRouteSection` renders anything for this coin. */
export function hasRedemptionRouteModule(entry: RedemptionBackstopEntry | null | undefined, coinId: string): boolean {
  return entry != null || noHolderRouteReason(coinId) !== null;
}

/** Keep the reviewed disposition in HTML while the live Exit comparison waits. */
export function NoHolderRouteSection({
  coinId,
  variant = "module",
  children,
}: {
  coinId: string;
  variant?: EvidenceModuleVariant;
  children?: ReactNode;
}) {
  const noHolder = noHolderRouteReason(coinId);
  if (!noHolder) return null;
  const { disposition, reason } = noHolder;
  return (
    <EvidenceModule
      id="redemption"
      title="Redemption route"
      variant={variant}
      stripForm
      methodology={<MethodologyHint topic="redemptionBackstop" />}
      headerRight={
        <ScorePill label="No holder route" title="No holder redemption route exists, so none is scored" className="font-sans" />
      }
      verdict={reason}
      footer={
        <EvidenceFooter
          notes={<p>{disposition.blocker}</p>}
          notesCount={1}
          sources={disposition.evidenceUrls.map((url) => ({ label: new URL(url).hostname, url }))}
          reviewed={disposition.reviewedDate}
        />
      }
    >
      {children}
    </EvidenceModule>
  );
}
