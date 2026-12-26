import type { AdapterResult } from "./types";
import type { BranchBalanceEntry } from "./branch-balances";
import { decimalNumberFromBigInt, reserveInfoWarning } from "./helpers";
import { TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";

export function applyBabelFishAccounting({ coinId, debtSelector, debtRaw, debtDecimals, balances, censusComplete, result, totalDebtUsd }: {
  coinId: string;
  debtSelector: string | undefined;
  debtRaw: bigint | null;
  debtDecimals: number;
  balances: BranchBalanceEntry[];
  censusComplete: boolean;
  result: AdapterResult;
  totalDebtUsd: number | undefined;
}): void {
  if (coinId === "xusd-babelfish" && debtSelector === TOTAL_SUPPLY_SELECTOR && debtRaw != null) {
    const details = result.metadata!.details as Record<string, unknown>;
    details.valuationBasis = "mixed-nominal-market";
    details.liabilityBasis = "totalSupply-at-par";
    details.liabilityRaw = debtRaw.toString();
    // Withhold collateralizationRatio while the DLLR basket leg is fixed at $1
    // nominal and DLLR redemption remains halted (no live market quote path).
    const dllrSlice = result.slices.find((slice) => slice.coinId === "dllr-sovryn");
    const dllrShare = dllrSlice != null && dllrSlice.pct > 0 ? `${dllrSlice.pct.toFixed(1)}% ` : "";
    result.metadata!.ratioUnavailableReason = "not-comparable";
    result.metadata!.ratioWithheldReason = "halted-nominal-basket-leg";
    result.warnings = [
      ...(result.warnings ?? []),
      reserveInfoWarning(
        "babelfish-nominal-ratio-withheld",
        `xusd-babelfish: collateralizationRatio withheld because ${dllrShare}DLLR basket leg is valued at a fixed $1 nominal price while DLLR redemption is halted`,
      ),
    ];
    // This reviewed USD basket has ten native, 18-decimal balances. Do not
    // generalize at-par reconciliation to arbitrary collateral or receipts.
    if (censusComplete && result.metadata?.valuationComplete === true
      && debtDecimals === 18 && balances.length === 10
      && balances.every(({ branch, balanceRaw, observedDecimals, balanceDecimals }) =>
        balanceRaw != null && observedDecimals === 18n && branch.token.decimals === 18
        && balanceDecimals == null && branch.receipt == null)) {
      const nominalReserveRaw = balances.reduce((sum, entry) => sum + entry.balanceRaw!, 0n);
      details.nominalReconciliation = {
        basis: "reviewed-USD-basket-at-par",
        reserveRaw: nominalReserveRaw.toString(),
        liabilityRaw: debtRaw.toString(),
        shortfallRaw: (debtRaw - nominalReserveRaw).toString(),
        decimals: 18,
        reserveAtParUsd: decimalNumberFromBigInt(nominalReserveRaw, 18),
        shortfallAtParUsd: decimalNumberFromBigInt(debtRaw - nominalReserveRaw, 18),
        ...(debtRaw > 0n
          ? { ratio: decimalNumberFromBigInt(nominalReserveRaw, 18) / totalDebtUsd! }
          : {}),
      };
    }
  }
}
