import { CIRCUIT_SOURCE } from "../constants";
import { defineGuardedCurvePoolProvider } from "./helpers";

/**
 * Missing-only exact-pool USDU/USDC Curve quote for `usdu-usdu-finance`
 * (distinct from Universal USD `usdu-universal`). Publishes `curve-thin-onchain`
 * fallback evidence (non-replay-safe, non-depeg-authoritative, generic
 * severe-downside/temporal-jump guards preserved) and dates the USD value at
 * the older of the Ethereum block and trusted USDC parent clocks.
 *
 * Reviewed CurveStableSwapNG USDC/USDU pool on Ethereum
 * (runtime code hash 0xda9fdb047b330372d1fcbe9e4bad15f9806c8d6bf78df18bf7d6e52786b5af2f).
 * Observed 2026-11-24: 3,598.93 USDC and 46,573.25 USDU; 1 and 100 USDU sold
 * for 0.975353 and 0.974709 USDC/USDU (6.6 bps impact).
 */
export const { provider: usduFinanceCurvePoolProvider } = defineGuardedCurvePoolProvider({
  assetId: "usdu-usdu-finance",
  liveCircuitSource: CIRCUIT_SOURCE.USDU_FINANCE_CURVE_POOL,
  pool: "0x6c5ff8dce52be77b4ece6b51996018f0c1713ba9",
  tokens: [
    { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", index: 0, decimals: 6, minBalance: 1_000 },
    { address: "0xdde3ec717f220fc6a29d6a4be73f91da5b718e55", index: 1, decimals: 18, minBalance: 1_000 },
  ],
  quoteSelector: "0x5e0d443f",
  quoteInputIndex: 1,
  quoteOutputIndex: 0,
  quoteInputDecimals: 18,
  smallQuoteTokens: 1,
  impactQuoteTokens: 100,
});
