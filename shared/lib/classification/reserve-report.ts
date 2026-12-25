import type { AttestorTier } from "../../types/reserve-assurance";

/**
 * Attestor tiers recording that no independently verified public reserve
 * report exists (`none`) or could be retrieved (`undisclosed`). Copy must not
 * turn such a record into positive reserve evidence (ADR-29). Kept apart from
 * the badge styles because the Safety Score evaluator reads it.
 */
export function lacksVerifiedReserveReport(proof: { attestorTier?: AttestorTier } | null | undefined): boolean {
  return proof?.attestorTier === "none" || proof?.attestorTier === "undisclosed";
}
