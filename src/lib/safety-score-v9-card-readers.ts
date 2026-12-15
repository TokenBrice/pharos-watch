import { findV9NativeMintComponent } from "@shared/lib/safety-score-v9/control-component-keys";
import type { ReportCardsV9TableCard } from "@shared/types/report-cards-v9-projections";
import type { SafetyScoreV9Card } from "@shared/types/safety-score-v9-public";
import type { SafetyScoreV9IssuanceSummary } from "@shared/types/safety-score-v9-public-breakdowns";
import type { V9QualityPillar } from "@shared/types/safety-score-v9-quality-pillars";
import type { PublishedMintComponent } from "@/lib/mint-authority-display";

// Read already-admitted cards without importing the whole-publication parsers.
export const V9_PILLAR_KEYS: readonly V9QualityPillar[] = ["backing", "exit", "control"];

/** The score's assumption for a pillar it could not measure: cause and priced score. */
export interface V9PricedUnknown {
  cause: "C" | "U";
  score: number;
}

/** Table cards project the assumption onto the pillar; full cards keep it in the score trace. */
export interface V9PricedUnknownSource {
  pillars: Record<V9QualityPillar, { score: number | null; pricedUnknown?: V9PricedUnknown }>;
  scoreTrace?: {
    aggregation: { pricedUnknownPillars?: readonly { pillar: V9QualityPillar; cause: "C" | "U"; score: number }[] } | null;
  };
}

export function readV9PricedUnknown(card: V9PricedUnknownSource, pillar: V9QualityPillar): V9PricedUnknown | null {
  if (card.scoreTrace !== undefined) {
    const priced = card.scoreTrace.aggregation?.pricedUnknownPillars?.find((item) => item.pillar === pillar);
    return priced === undefined ? null : { cause: priced.cause, score: priced.score };
  }
  return card.pillars[pillar].pricedUnknown ?? null;
}

/** Read the mint component off a card's control breakdown, null-safe. */
export function readV9CardMintComponent(card: SafetyScoreV9Card | ReportCardsV9TableCard): PublishedMintComponent | null {
  if ("mint" in card) return card.mint;
  const breakdowns = "breakdowns" in card ? card.breakdowns : null;
  const component = findV9NativeMintComponent(breakdowns?.control?.components);
  return component && component.score !== null ? { score: component.score, posture: component.posture } : null;
}

/** Diagnostics remain readable when the mint score is NR; absence grants no process evidence. */
export function readV9CardIssuanceSummary(card: SafetyScoreV9Card): SafetyScoreV9IssuanceSummary | null {
  return card.breakdowns?.control.issuanceSummary ?? null;
}
