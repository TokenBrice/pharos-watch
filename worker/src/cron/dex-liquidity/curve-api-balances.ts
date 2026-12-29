import type { NativePoolCandidate } from "./native-scoring-pools";
import { isCryptoSwap } from "./pool-helpers";
import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import type { CurvePool } from "./types";

/** A missing raw balance or USD price cannot contribute an observed zero. */
export function curveApiCoinBalance(coin: CurvePool["coins"][number]) {
  const raw = parseStrictFiniteDecimal(coin.poolBalance);
  const decimals = parseStrictFiniteDecimal(coin.decimals);
  const usdBalance =
    raw != null && raw >= 0 &&
    decimals != null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255 &&
    Number.isFinite(coin.usdPrice) && coin.usdPrice > 0
      ? (raw / 10 ** decimals) * coin.usdPrice
      : null;
  return { coin, raw, decimals, usdBalance };
}

export function curveApiTotalBalance(coins: readonly ReturnType<typeof curveApiCoinBalance>[]): number {
  return coins.reduce((sum, { usdBalance }) => sum + (usdBalance ?? Number.NaN), 0);
}

/** Full-mode aliases can supply marks even when their registry or reserve proof is incomplete. */
export function sameCurveApiValuation(left: CurvePool, right: CurvePool): boolean {
  return left.usdTotal === right.usdTotal && left.coins.length === right.coins.length && left.coins.every((coin, i) => {
    const other = right.coins[i]!;
    return coin.address?.toLowerCase() === other.address?.toLowerCase() && coin.symbol === other.symbol &&
      coin.usdPrice === other.usdPrice &&
      parseStrictFiniteDecimal(coin.decimals) === parseStrictFiniteDecimal(other.decimals) &&
      parseStrictFiniteDecimal(coin.poolBalance) === parseStrictFiniteDecimal(other.poolBalance);
  });
}

export type NativeCurveCandidate = Extract<NativePoolCandidate, { protocol: "curve" }>;

export function sameCurveReserves(left: NativeCurveCandidate, right: NativeCurveCandidate): boolean {
  const a = left.curve;
  const b = right.curve;
  return left.tvlUsd === right.tvlUsd && a.tvl === b.tvl && a.A === b.A &&
    a.isMetaPool === b.isMetaPool && a.creationTs === b.creationTs && left.creationTs === right.creationTs &&
    a.basePoolAddress?.toLowerCase() === b.basePoolAddress?.toLowerCase() &&
    a.curveBasePoolOverlap?.lpLegTvlUsd === b.curveBasePoolOverlap?.lpLegTvlUsd &&
    isCryptoSwap(a.registryId) === isCryptoSwap(b.registryId) &&
    a.registryId.endsWith("-ng") === b.registryId.endsWith("-ng") &&
    left.tokens.length === right.tokens.length && left.tokens.every((token, i) =>
      token.address === right.tokens[i]?.address && token.decimals === right.tokens[i]?.decimals &&
      token.usdPrice === right.tokens[i]?.usdPrice && token.isBasePoolLpToken === right.tokens[i]?.isBasePoolLpToken &&
      token.symbol === right.tokens[i]?.symbol && left.balances[i] === right.balances[i]);
}
