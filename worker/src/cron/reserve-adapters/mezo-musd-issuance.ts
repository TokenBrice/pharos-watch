import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem/utils";
import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import { executeEvmObservationPlan, rawObservation } from "../../lib/reserve-observation/evm-observation-plan";
import { decimalNumberFromBigInt } from "../../lib/bigint";
import { fetchOnchainMulticall3 } from "./helpers";
import type { AdapterContext } from "./types";

type Params = LiveReserveAdapterParamsByKey["liquity-native-active-pool"];
type Call = readonly [label: string, contract: string, functionName: MezoFunction, args?: readonly unknown[]];

const MEZO_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function debtToPay() view returns (uint256)",
  "function getCompoundedMUSDDeposit(address) view returns (uint256)",
  "function totalPrincipal() view returns (uint256)",
  "function getTotalOutstandingDebt() view returns (uint256)",
  "function getPositionCollateral(bytes32) view returns (uint256)",
  "function getPositionDebt(bytes32) view returns (uint256 principal, uint256 interest, uint256 originatorFee, uint256 total)",
  "function getTroveOwnersCount() view returns (uint256)",
  "function MUSD_GAS_COMPENSATION() view returns (uint256)",
  "function minNetDebt() view returns (uint256)",
  "function getLast() view returns (address)",
  "function getCurrentICR(address, uint256) view returns (uint256)",
]);
type MezoFunction = (typeof MEZO_ABI)[number]["name"];

/** Accrued interest is minted late, so the issuance legs may exceed supply slightly. */
const MAX_UNEXPLAINED_SUPPLY_RATIO = 0.005;

async function readMezo(
  calls: readonly Call[],
  params: Params,
  chain: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<(label: string) => bigint> {
  const snapshot = await executeEvmObservationPlan({
    adapterKey: "liquity-native-active-pool MUSD",
    fields: calls.map(([label, contract, functionName, args = []]) => rawObservation({
      label, contract, data: encodeFunctionData({ abi: MEZO_ABI, functionName, args } as never),
    })),
    read: (planCalls) => fetchOnchainMulticall3({
      calls: planCalls, chain, signal, ctx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl, timeoutMs: 12_000,
    }),
  });
  const raw = new Map(snapshot.rawByLabel);
  return (label) => {
    const call = calls.find((entry) => entry[0] === label)!;
    const data = raw.get(label);
    if (!data) throw new Error(`MUSD read is unavailable: ${label}`);
    const value = decodeFunctionResult({ abi: MEZO_ABI, functionName: call[2], data }) as unknown;
    return BigInt((Array.isArray(value) ? value[0] : value) as bigint | string);
  };
}

/**
 * MUSD is minted by Troves, by Enclave loans against locked BTC, and by the
 * protocol's own bootstrap loan, which has no collateral. The bootstrap coins
 * the protocol still holds count neither as supply nor as needing backing.
 * Weights follow the coins others hold, so surplus BTC behind one loan never
 * covers another.
 */
export async function readMezoMusdBacking(
  params: Params,
  issuance: NonNullable<Params["issuance"]>,
  chain: string,
  trove: { debt: bigint; collateralUsd: number },
  priceUsd: number,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
) {
  const read = await readMezo([
    ["supply", issuance.tokenAddress, "totalSupply"],
    ["protocolWallet", issuance.tokenAddress, "balanceOf", [issuance.protocolLoanAddress]],
    ["protocolLoan", issuance.protocolLoanAddress, "debtToPay"],
    ["protocolDeposit", issuance.stabilityPoolAddress, "getCompoundedMUSDDeposit", [issuance.protocolLoanAddress]],
    ["enclavePrincipal", issuance.enclaveDebtManagerAddress, "totalPrincipal"],
    ["enclaveDebt", issuance.enclaveDebtManagerAddress, "getTotalOutstandingDebt"],
    ...issuance.enclavePositionIds.flatMap((id, index): Call[] => [
      [`position${index}:principal`, issuance.enclaveDebtManagerAddress, "getPositionDebt", [id]],
      [`position${index}:collateral`, issuance.enclaveDebtManagerAddress, "getPositionCollateral", [id]],
    ]),
  ], params, chain, signal, ctx);

  const sumPositions = (field: string) =>
    issuance.enclavePositionIds.reduce((sum, _id, index) => sum + read(`position${index}:${field}`), 0n);
  if (sumPositions("principal") !== read("enclavePrincipal")) {
    throw new Error("MUSD Enclave loans include a position outside the reviewed list");
  }
  const units = (raw: bigint) => decimalNumberFromBigInt(raw, 18);
  const supply = units(read("supply"));
  const protocolHeld = units(read("protocolDeposit") + read("protocolWallet"));
  const enclaveDebt = units(read("enclaveDebt"));
  const troveDebt = units(trove.debt);
  const protocolLoan = units(read("protocolLoan"));
  if (Math.abs(supply - protocolLoan - enclaveDebt - troveDebt) > supply * MAX_UNEXPLAINED_SUPPLY_RATIO) {
    throw new Error("MUSD supply does not reconcile with its loans");
  }
  const heldByOthers = supply - protocolHeld;
  if (heldByOthers <= 0) throw new Error("MUSD supply held outside the protocol is invalid");

  const enclaveCollateralUsd = units(sumPositions("collateral")) * priceUsd;
  const troveCovered = Math.min(troveDebt, trove.collateralUsd);
  const enclaveCovered = Math.min(enclaveDebt, enclaveCollateralUsd);
  const uncovered = Math.max(0, heldByOthers - troveCovered - enclaveCovered);
  // Debt above its own collateral is a shortfall of that loan. Only the rest comes from the bootstrap loan.
  const loanShortfall = Math.min(uncovered, troveDebt - troveCovered + enclaveDebt - enclaveCovered);
  const covered = troveCovered + enclaveCovered + uncovered;
  const slice = (key: string, name: string, value: number, risk: ReserveSlice["risk"]): ReserveSlice => ({
    sourceKey: `liquity-native-active-pool:${key}`, name, pct: (value / covered) * 100, risk,
  });
  return {
    slices: [
      slice(params.activePoolAddress.toLowerCase(), params.collateralLabel, troveCovered, params.collateralRisk),
      slice("enclave-locked-btc", "BTC locked as veBTC behind Enclave loans", enclaveCovered, "high"),
      slice("bootstrap-loan", "Bootstrap-loan MUSD with no collateral", uncovered - loanShortfall, "very-high"),
      slice("loan-shortfall", "Trove and Enclave debt above its collateral", loanShortfall, "very-high"),
    ].filter(({ pct }) => pct > 0),
    totalReserveUsd: trove.collateralUsd + enclaveCollateralUsd,
    // Capped per loan like the slices; the gross BTC value above includes each loan's surplus.
    collateralizationRatio: (troveCovered + enclaveCovered) / covered,
    // MUSD claims are counted at their $1 redemption value.
    liabilitiesUsd: heldByOthers,
    details: {
      supplyTokens: supply, protocolHeldTokens: protocolHeld, protocolLoanTokens: protocolLoan,
      enclaveDebtTokens: enclaveDebt, enclaveCollateralUsd, uncollateralizedTokens: uncovered,
    },
  };
}

/**
 * Debt redeemable now. Each Trove keeps a gas reserve, and the last one must
 * keep the minimum net debt. Undefined when any Trove sits below MCR, because
 * redemptions skip it and the totals no longer describe eligible debt.
 */
export async function readMezoRedeemableDebt(
  params: Params,
  addresses: { sortedTroves: string; borrowerOperations: string },
  chain: string,
  trove: { debt: bigint; priceRaw: bigint; mcrRaw: bigint },
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<number | undefined> {
  const read = await readMezo([
    ["troveCount", params.troveManagerAddress, "getTroveOwnersCount"],
    ["gasReserve", params.troveManagerAddress, "MUSD_GAS_COMPENSATION"],
    ["minNetDebt", addresses.borrowerOperations, "minNetDebt"],
    ["riskiest", addresses.sortedTroves, "getLast"],
  ], params, chain, signal, ctx);
  const riskiest = `0x${read("riskiest").toString(16).padStart(40, "0")}`;
  const readRatio = await readMezo([
    ["ratio", params.troveManagerAddress, "getCurrentICR", [riskiest, trove.priceRaw]],
  ], params, chain, signal, ctx);
  if (readRatio("ratio") < trove.mcrRaw) return undefined;
  const redeemable = trove.debt - read("troveCount") * read("gasReserve") - read("minNetDebt");
  return redeemable > 0n ? decimalNumberFromBigInt(redeemable, 18) : 0;
}
