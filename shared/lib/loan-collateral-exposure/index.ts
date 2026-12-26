import type {
  LoanCollateralExposureIndex,
  LoanCollateralSummaryRecord,
} from "../../types/loan-collateral-exposure";
import indexAsset from "../../data/loan-collateral-exposure/index.generated.json";

const LOAN_COLLATERAL_INDEX = indexAsset as unknown as LoanCollateralExposureIndex;

/**
 * Informational disclaimer required on every UI surface rendering borrow-market
 * collateral exposure. Excluded from Safety Score backing weights and Dependency Map edges.
 */
export const LOAN_COLLATERAL_DISCLAIMER: string = LOAN_COLLATERAL_INDEX.disclaimer;

export function getLoanCollateralExposuresForCoin(
  coinId: string,
): readonly LoanCollateralSummaryRecord[] {
  return LOAN_COLLATERAL_INDEX.byCoinId[coinId] ?? [];
}

export function getLoanCollateralCoinIdsForProtocol(
  protocolEntityId: string,
): readonly string[] {
  return LOAN_COLLATERAL_INDEX.coinIdsByProtocolEntityId[protocolEntityId] ?? [];
}

export function getAllLoanCollateralExposedCoinIds(): readonly string[] {
  return Object.keys(LOAN_COLLATERAL_INDEX.byCoinId).sort();
}
