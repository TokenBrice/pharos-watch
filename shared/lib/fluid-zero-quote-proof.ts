/**
 * Evidence rules for a Fluid DEX quote of zero.
 *
 * `DexResolver.estimateSwapIn` returns `0` for every inner failure, so a zero
 * alone never proves zero capacity. A same-block direct
 * `pool.swapIn(..., ADDRESS_DEAD)` call supplies the revert that does. The
 * collector, the stored-profile check and the public-profile check all use this
 * module, so the accepted reverts cannot drift apart. Kept free of ABI
 * libraries because the public-profile check runs in every runtime.
 */
import type { DexMeasuredExecutionDirectZeroProof } from "../types/measured-execution";

export const FLUID_ADDRESS_DEAD = "0x000000000000000000000000000000000000dead" as const;

const SWAP_IN_SELECTOR = "2668dfaa"; // swapIn(bool,uint256,uint256,address)
const FLUID_DEX_ERROR_SELECTOR = "2fee3e0e"; // FluidDexError(uint256)
const FLUID_DEX_SWAP_RESULT_SELECTOR = "b3bfda99"; // FluidDexSwapResult(uint256)
const PANIC_SELECTOR = "4e487b71"; // Panic(uint256)

/**
 * Known FluidDexError codes indicating genuine zero swap capacity (paused pool,
 * uninitialized pool, pool/Liquidity-Layer limits, or insufficient reserves).
 * Unknown error codes, empty revert data, and out-of-gas fail closed as
 * unavailable (ADR-28).
 */
const FLUID_ZERO_CAPACITY_ERROR_IDS: ReadonlySet<bigint> = new Set([
  51_005n, // DexT1__PoolNotInitialized
  51_006n, // DexT1__TokenReservesTooLow
  51_009n, // DexT1__NoSwapRoute
  51_011n, // DexT1__LiquidityLayerTokenUtilizationCapReached
  51_017n, // DexT1__WithdrawLimitReached
  51_019n, // DexT1__DebtLimitReached
  51_043n, // DexT1__SwapAndArbitragePaused
  51_045n, // DexT1__SwapInLimitingAmounts
  51_049n, // DexT1__LimitingAmountsSwapAndNonPerfectActions
]);

/**
 * Solidity 0.8 Panic(0x11) arithmetic underflow raised in `FluidDexT1._swapIn`
 * when `amountOut > tokenOutRealReserves` at `tokenOutRealReserves - temp_`.
 * Out-of-gas always reverts with empty data (`0x`), never Panic(0x11).
 */
const FLUID_RESERVE_UNDERFLOW_PANIC_CODE = 0x11n;

export type FluidZeroVerdict = { ok: boolean; reason: string };

/** Whether direct `swapIn(..., ADDRESS_DEAD)` revert data proves zero capacity. */
export function classifyFluidZeroRevert(returnData: string): FluidZeroVerdict {
  if (returnData === "0x") return { ok: false, reason: "fluid-zero-empty-revert" };
  const match = /^0x([0-9a-f]{8})([0-9a-f]{64})$/.exec(returnData.toLowerCase());
  if (!match) return { ok: false, reason: "fluid-zero-unknown-revert" };
  const argument = BigInt(`0x${match[2]}`);
  switch (match[1]) {
    case FLUID_DEX_ERROR_SELECTOR:
      return FLUID_ZERO_CAPACITY_ERROR_IDS.has(argument)
        ? { ok: true, reason: `fluid-dex-error:${argument}` }
        : { ok: false, reason: `fluid-zero-unexpected-error:${argument}` };
    case PANIC_SELECTOR:
      return argument === FLUID_RESERVE_UNDERFLOW_PANIC_CODE
        ? { ok: true, reason: "fluid-reserve-underflow-panic-0x11" }
        : { ok: false, reason: `fluid-zero-unexpected-panic:0x${argument.toString(16)}` };
    case FLUID_DEX_SWAP_RESULT_SELECTOR:
      return argument === 0n
        ? { ok: true, reason: "fluid-swap-result-zero" }
        : { ok: false, reason: "fluid-zero-disambiguation-mismatch" };
    default:
      return { ok: false, reason: "fluid-zero-unknown-revert" };
  }
}

const word = (value: bigint): string => value.toString(16).padStart(64, "0");

/** Checks one retained direct-call proof against the exact quote it explains. */
export function isValidFluidDirectZeroProof(
  proof: DexMeasuredExecutionDirectZeroProof | undefined,
  quote: { blockNumber: number; blockHash: string; poolAddress: string; swap0to1: boolean; amountInRaw: string },
): boolean {
  return (
    proof != null &&
    proof.blockNumber === quote.blockNumber &&
    proof.blockHash === quote.blockHash &&
    proof.target === quote.poolAddress &&
    proof.callData === `0x${SWAP_IN_SELECTOR}${word(quote.swap0to1 ? 1n : 0n)}${word(BigInt(quote.amountInRaw))}${word(0n)}${word(BigInt(FLUID_ADDRESS_DEAD))}` &&
    classifyFluidZeroRevert(proof.returnData).ok
  );
}
