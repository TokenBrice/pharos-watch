import { CIRCUIT_SOURCE } from "../constants";
import { defineGuardedCurvePoolProvider } from "./helpers";

/**
 * Exact-pool STBT/3Crv metapool quote for rows that would otherwise stay missing.
 *
 * The reviewed factory metapool (coins(0) STBT, coins(1) 3Crv) has no tracked
 * CoinGecko or DefiLlama id, and DefiLlama's exact-1.0 contract mark is not an
 * observed market. `get_dy_underlying(0, 2)` sells STBT into USDC through the
 * 3pool base LP, so the quote is executable USDC proceeds rather than the
 * metapool's STBT/3Crv ratio. It publishes as `curve-thin-onchain` fallback
 * evidence, stays non-replay-safe and non-depeg-authoritative, keeps the
 * generic severe-downside and temporal-jump publication guards, and never
 * displaces a usable incumbent price. Its USD value is only as fresh as its
 * older input, so the observation time is the older of the pool block and the
 * trusted USDC parent, and this route's budget judges that clock rather than
 * renewing the parent's.
 */
const { fetchPrice, provider } = defineGuardedCurvePoolProvider({
  assetId: "stbt-matrixdock",
  liveCircuitSource: CIRCUIT_SOURCE.STBT_CURVE_POOL,
  pool: "0x892d701d94a43bdbcb5ea28891daca2fa22a690b",
  tokens: [
    // Liquidity-existence floors reject a drained or one-sided pool.
    { address: "0x530824da86689c9c17cdc2871ff29b058345b44a", index: 0, decimals: 18, minBalance: 1_000 },
    { address: "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490", index: 1, decimals: 18, minBalance: 1_000 },
  ],
  // get_dy_underlying(int128,int128,uint256): 0=STBT, 1=DAI, 2=USDC, 3=USDT.
  quoteSelector: "0x07211ef7",
  quoteInputIndex: 0,
  quoteOutputIndex: 2,
  quoteInputDecimals: 18,
  // 1 and 10 STBT quoted at ~0.99439 and ~0.99412 USDC on 2026-10-31 (3 bps).
  smallQuoteTokens: 1,
  impactQuoteTokens: 10,
});

export const fetchStbtCurvePoolPrice = fetchPrice;
export const stbtCurvePoolProvider = provider;
