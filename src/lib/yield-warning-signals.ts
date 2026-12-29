import { selectInvestmentWarningSignals } from "@shared/lib/yield-warning-signals";

/**
 * Investment warnings applicable to a yield row. Tokenized funds are
 * intentionally ungraded on Safety Score, so `safety-unrated` reflects policy
 * rather than an investment warning that hides them under `warnings=hide`.
 */
export function selectRowInvestmentWarningSignals(
  signals: readonly string[] | null | undefined,
  isTokenizedFund: boolean,
): string[] {
  const investment = selectInvestmentWarningSignals(signals);
  return isTokenizedFund
    ? investment.filter((signal) => signal !== "safety-unrated")
    : investment;
}
