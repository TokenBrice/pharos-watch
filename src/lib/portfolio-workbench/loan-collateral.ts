import type {
  LoanCollateralClass,
  LoanCollateralExposureKind,
  LoanCollateralMeasurementBasis,
} from "@shared/types/loan-collateral-exposure";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import type { PortfolioWorkbenchStaticData } from "./static-data";

export interface PortfolioLoanCollateralRecordView {
  protocolEntityId: string;
  exposureKind: LoanCollateralExposureKind;
  chain: string;
  measurementBasis: LoanCollateralMeasurementBasis;
  asOf: string;
  collateralClasses: readonly LoanCollateralClass[];
}

export interface PortfolioLoanCollateralHoldingRow {
  coinId: string;
  amountUsd: number;
  weightPct: number;
  records: readonly PortfolioLoanCollateralRecordView[];
  protocolIds: string[];
  collateralClasses: LoanCollateralClass[];
}

export interface PortfolioLoanCollateralProtocolSummary {
  protocolEntityId: string;
  protocolName: string;
  heldUsd: number;
  coinIds: string[];
  recordCount: number;
}

export interface PortfolioLoanCollateralSummary {
  disclaimer: string;
  totalPortfolioUsd: number;
  exposedUsd: number;
  exposedSharePct: number;
  rows: PortfolioLoanCollateralHoldingRow[];
  protocols: PortfolioLoanCollateralProtocolSummary[];
}

export function computePortfolioLoanCollateralExposure(
  holdings: readonly PortfolioHolding[],
  staticData: Pick<
    PortfolioWorkbenchStaticData,
    "loanCollateralByCoinId" | "loanCollateralDisclaimer" | "entitiesById"
  >,
): PortfolioLoanCollateralSummary | null {
  const positive = holdings.filter((h) => h.amount > 0);
  const totalPortfolioUsd = positive.reduce((sum, h) => sum + h.amount, 0);
  if (totalPortfolioUsd <= 0) return null;

  const rows: PortfolioLoanCollateralHoldingRow[] = [];
  const protocolAcc = new Map<string, { heldUsd: number; coinIds: Set<string>; recordCount: number }>();
  let exposedUsd = 0;

  for (const holding of positive) {
    const tuples = staticData.loanCollateralByCoinId[holding.coinId] ?? [];
    if (tuples.length === 0) continue;

    const records: PortfolioLoanCollateralRecordView[] = tuples.map(
      ([protocolEntityId, exposureKind, chain, measurementBasis, asOf, collateralClasses]) => ({
        protocolEntityId,
        exposureKind,
        chain,
        measurementBasis,
        asOf,
        collateralClasses,
      }),
    );

    exposedUsd += holding.amount;
    const protocolIds = [...new Set(records.map((record) => record.protocolEntityId))].sort();
    const collateralClasses = [
      ...new Set(records.flatMap((record) => record.collateralClasses)),
    ].sort() as LoanCollateralClass[];

    rows.push({
      coinId: holding.coinId,
      amountUsd: holding.amount,
      weightPct: (holding.amount / totalPortfolioUsd) * 100,
      records,
      protocolIds,
      collateralClasses,
    });

    for (const protocolId of protocolIds) {
      const countForCoin = records.filter((record) => record.protocolEntityId === protocolId).length;
      const existing = protocolAcc.get(protocolId);
      if (existing) {
        existing.heldUsd += holding.amount;
        existing.coinIds.add(holding.coinId);
        existing.recordCount += countForCoin;
      } else {
        protocolAcc.set(protocolId, {
          heldUsd: holding.amount,
          coinIds: new Set([holding.coinId]),
          recordCount: countForCoin,
        });
      }
    }
  }

  rows.sort((left, right) => right.amountUsd - left.amountUsd);

  const protocols: PortfolioLoanCollateralProtocolSummary[] = [...protocolAcc.entries()]
    .map(([protocolEntityId, entry]) => ({
      protocolEntityId,
      protocolName: staticData.entitiesById[protocolEntityId]?.[0] ?? protocolEntityId,
      heldUsd: entry.heldUsd,
      coinIds: [...entry.coinIds].sort(),
      recordCount: entry.recordCount,
    }))
    .sort((left, right) => right.heldUsd - left.heldUsd || left.protocolName.localeCompare(right.protocolName));

  return {
    disclaimer: staticData.loanCollateralDisclaimer,
    totalPortfolioUsd,
    exposedUsd,
    exposedSharePct: (exposedUsd / totalPortfolioUsd) * 100,
    rows,
    protocols,
  };
}
