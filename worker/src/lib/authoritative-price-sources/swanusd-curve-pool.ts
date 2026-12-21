import { CIRCUIT_SOURCE } from "../constants";
import { defineGuardedCurvePoolProvider } from "./helpers";

/**
 * Exact-pool swanUSD/USDC quote for rows that would otherwise stay missing.
 *
 * This pool is swanUSD's only market and also CoinGecko's only swanUSD ticker,
 * and its entire LP supply sits in the issuer manager Safe
 * (0x9d5df30f475cea915b1ed4c0cca59255c897b61b). The quote is therefore a
 * direct re-read of the same single-party venue, not independent corroboration
 * of the CoinGecko mark: it publishes as `curve-thin-onchain` fallback evidence,
 * stays non-replay-safe and non-depeg-authoritative, keeps the generic
 * severe-downside and temporal-jump publication guards, and never displaces a
 * usable incumbent price. Its USD value is only as fresh as its older input, so
 * the observation time is the older of the pool block and the trusted USDC
 * parent, and this route's budget judges that clock rather than renewing the
 * parent's.
 */
const { fetchPrice, provider } = defineGuardedCurvePoolProvider({
  assetId: "swanusd-swan",
  liveCircuitSource: CIRCUIT_SOURCE.SWANUSD_CURVE_POOL,
  pool: "0xc1488f04027afea94fa68586b4ff245098a59432",
  tokens: [
    // Liquidity-existence floors reject a drained or one-sided pool.
    { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", index: 0, decimals: 6, minBalance: 1_000 },
    { address: "0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e", index: 1, decimals: 18, minBalance: 1_000 },
  ],
  quoteSelector: "0x5e0d443f",
  quoteInputIndex: 1,
  quoteOutputIndex: 0,
  quoteInputDecimals: 18,
  // 1 and 10 swanUSD were 0.999945 and 0.9999445 USDC at block 26299913 (0.05 bps).
  smallQuoteTokens: 1,
  impactQuoteTokens: 10,
});

export const fetchSwanusdCurvePoolPrice = fetchPrice;
export const swanusdCurvePoolProvider = provider;
