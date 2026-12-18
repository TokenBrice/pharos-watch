import { decodeAbiWordAt, strictAddressDecoder, strictUint256Decoder } from "../../lib/evm-abi-codec";

const word = strictUint256Decoder("curve-lp");
const address = strictAddressDecoder("curve-lp");
const WAD = 10n ** 18n;

type CurveRates =
  | { kind: "stable-ng"; storedRates: string }
  | { kind: "legacy"; decimals: readonly number[] }
  | { kind: "crypto"; decimals: readonly [number, number]; priceScale: string }
  | { kind: "tricrypto"; precisions: string; priceScales: readonly [string, string] };

interface CurvePoolObservation {
  totalSupply: string;
  coins: readonly string[];
  balances: readonly string[];
  rates: CurveRates;
}

function precision(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("curve-lp: invalid decimals");
  return 10n ** BigInt(18 - decimals);
}

function normalizedRates(rates: CurveRates, count: number): bigint[] {
  switch (rates.kind) {
    case "stable-ng": {
      // stored_rates() returns a dynamic uint256 array, unlike precisions().
      const raw = rates.storedRates;
      if (raw.length !== 2 + (count + 2) * 64 || word(decodeAbiWordAt(raw, 0), "offset") !== 32n ||
          word(decodeAbiWordAt(raw, 1), "length") !== BigInt(count)) {
        throw new Error("curve-lp: invalid stored_rates layout");
      }
      return Array.from({ length: count }, (_, i) => word(decodeAbiWordAt(raw, i + 2), "stored_rates"));
    }
    case "legacy":
      return rates.decimals.map((d) => precision(d) * WAD);
    case "crypto":
      return [precision(rates.decimals[0]) * WAD, precision(rates.decimals[1]) * word(rates.priceScale, "price_scale")];
    case "tricrypto": {
      if (rates.precisions.length !== 2 + 3 * 64) throw new Error("curve-lp: invalid precisions layout");
      return [WAD, ...rates.priceScales.map((raw) => word(raw, "price_scale"))]
        .map((scale, i) => scale * word(decodeAbiWordAt(rates.precisions, i), "precisions"));
    }
  }
}

/**
 * Caller owns the pinned read, LP-to-pool binding, complete ordered coin roster
 * and external valuation. Weights split that mark, never price a pool in USD.
 * Keep the common WAD factor in the integer weights to avoid rounding dust away.
 */
export function decomposeCurveLp(
  pool: CurvePoolObservation,
  expectedCoins: readonly string[],
  lpBalance: bigint,
) {
  const supply = word(pool.totalSupply, "LP totalSupply");
  if (supply === 0n || lpBalance < 0n || lpBalance > supply) throw new Error("curve-lp: invalid LP supply or holding");
  const count = expectedCoins.length;
  if (count < 2 || count > 8 || pool.coins.length !== count || pool.balances.length !== count ||
      new Set(expectedCoins.map((coin) => coin.toLowerCase())).size !== count) {
    throw new Error("curve-lp: invalid pool roster");
  }
  const rates = normalizedRates(pool.rates, count);
  if (rates.length !== count || rates.some((rate) => rate <= 0n)) throw new Error("curve-lp: invalid rates");
  const constituents = expectedCoins.map((expected, i) => {
    const coin = address(pool.coins[i], "coins");
    if (BigInt(coin) === 0n || coin !== expected.toLowerCase()) throw new Error("curve-lp: coin identity changed");
    const balance = word(pool.balances[i], "balances");
    return { coin, amountRaw: balance * lpBalance / supply, weight: balance * rates[i] };
  });
  const totalWeight = constituents.reduce((sum, entry) => sum + entry.weight, 0n);
  if (totalWeight === 0n) throw new Error("curve-lp: empty pool");
  return { supply, constituents, totalWeight };
}
