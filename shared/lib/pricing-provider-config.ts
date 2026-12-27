export interface BinanceMarketConfig {
  readonly pair: string;
  readonly symbol: string;
  readonly stablecoinId: string;
}

export const BINANCE_MARKETS: readonly BinanceMarketConfig[] = [
  { pair: "USDTUSD", symbol: "USDT", stablecoinId: "usdt-tether" },
  { pair: "USDCUSD", symbol: "USDC", stablecoinId: "usdc-circle" },
] as const;

export function binanceMarketMatchesAsset(
  market: BinanceMarketConfig,
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  const normalizedSymbol = symbol?.trim().toUpperCase();
  if (!normalizedSymbol || market.symbol !== normalizedSymbol) return false;
  return market.stablecoinId == null || market.stablecoinId === stablecoinId;
}

export function matchesCuratedBinanceAsset(
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  return BINANCE_MARKETS.some((market) => binanceMarketMatchesAsset(market, symbol, stablecoinId));
}

export interface KrakenMarketConfig {
  readonly symbol: string;
  readonly requestPair: string;
  readonly responseKeys: readonly string[];
  readonly clockedDepth?: true;
  /** Exact tracked stablecoin id when multiple tracked assets share `symbol`. */
  readonly stablecoinId?: string;
}

export const KRAKEN_MARKETS: readonly KrakenMarketConfig[] = [
  // 2026-10-30: Kraken's online AUDX/USD book is the Aussie Dollar Token; the
  // CoinGecko `aussie-dollar-token` ticker set is exactly this Kraken market.
  { symbol: "AUDX", requestPair: "AUDXUSD", responseKeys: ["AUDXUSD"], clockedDepth: true },
  // 2026-12-07: Kraken's AUSD/USD book is Agora's AUSD; CoinGecko's
  // `agora-dollar` ticker set names this exact market. Market-made book with a
  // ~2 bp spread but only ~$12K of 24h volume, so it reads clocked Depth: a
  // stale top-of-book side withholds the quote instead of voting as fresh.
  { symbol: "AUSD", requestPair: "AUSDUSD", responseKeys: ["AUSDUSD"], clockedDepth: true },
  // 2026-10-30: Kraken's BRL1/USD book is the BRL1 consortium real; CoinGecko's
  // `brl1` ticker set lists this exact market at Kraken's own 24h volume.
  { symbol: "BRL1", requestPair: "BRL1USD", responseKeys: ["BRL1USD"], clockedDepth: true },
  // 2026-10-30: Kraken's CASH/USD book is the Solana CASH mint Phantom documents
  // for Kraken deposits; CoinGecko's `cash-4` ticker set includes this exact market.
  { symbol: "CASH", requestPair: "CASHUSD", responseKeys: ["CASHUSD"] },
  { symbol: "DAI", requestPair: "DAIUSD", responseKeys: ["DAIUSD"] },
  { symbol: "EURC", requestPair: "EURCUSD", responseKeys: ["EURCUSD"], clockedDepth: true },
  // 2026-11-24: Kraken lists SG-FORGE EUR CoinVertible as direct-USD EURCV/USD
  // (mirroring EURC/EUROP); CoinGecko's `societe-generale-forge-eurcv` ticker
  // set pins this exact market, and SG-FORGE / Kraken jointly announced the listing.
  { symbol: "EURCV", requestPair: "EURCVUSD", responseKeys: ["EURCVUSD"], clockedDepth: true },
  // 2026-10-30: Kraken lists Schuman Financial's EUROP; CoinGecko's `schuman-europ`
  // ticker set includes this exact market, and Kraken publishes no contract address.
  { symbol: "EUROP", requestPair: "EUROPUSD", responseKeys: ["EUROPUSD"], clockedDepth: true },
  // 2026-12-26: Kraken lists Fidelity Digital Dollar as FIDD/USD (status online,
  // low 24h volume); clocked Depth prevents stale top-of-book sides from voting.
  { symbol: "FIDD", stablecoinId: "fidd-fidelity", requestPair: "FIDDUSD", responseKeys: ["FIDDUSD"], clockedDepth: true },
  // Kraken's FRNT/USD book is the same Wyoming token listed by CoinGecko;
  // its live bid/ask survives quiet trading that leaves CG's last trade stale.
  { symbol: "FRNT", requestPair: "FRNTUSD", responseKeys: ["FRNTUSD"] },
  // 2026-09-27: Kraken lists MXNB/USD (response key MXNBUSD) and CoinGecko's
  // `mxnb` ticker set includes this exact market, so the hard-market voice
  // corroborates mxnb-juno instead of leaving it a pool-challenge-downgraded
  // single-source CoinGecko row.
  { symbol: "MXNB", requestPair: "MXNBUSD", responseKeys: ["MXNBUSD"], clockedDepth: true },
  // 2026-11-24: Kraken's online OUSD/USD book is Bridge / Open Standard Open USD
  // (`ousd-open-standard`, listed 2026-09-30), NOT Origin Dollar (`ousd-origin-protocol`,
  // which has no Kraken market). CoinGecko's `open-usd` ticker set pins this market;
  // `stablecoinId` scopes the join so both OUSD-symbol coins stay isolated. Tight (~1 bp)
  // market-made book refreshed roughly every 70s, well within Kraken's 600s Depth window.
  { symbol: "OUSD", stablecoinId: "ousd-open-standard", requestPair: "OUSDUSD", responseKeys: ["OUSDUSD"], clockedDepth: true },
  { symbol: "PAXG", requestPair: "PAXGUSD", responseKeys: ["PAXGUSD"], clockedDepth: true },
  { symbol: "PYUSD", requestPair: "PYUSDUSD", responseKeys: ["PYUSDUSD"] },
  // 2026-10-30: Kraken's QCAD/USD book is Stablecorp QCAD; CoinGecko's
  // `stablecorp-qcad` ticker set contains only this exact Kraken market.
  { symbol: "QCAD", requestPair: "QCADUSD", responseKeys: ["QCADUSD"], clockedDepth: true },
  // 2026-12-07: Kraken lists Ripple USD as RLUSD/USD; CoinGecko's `ripple-usd`
  // ticker set names this exact market. Deep market-made book (~1 bp spread,
  // ~$220K 24h volume) read on the batched Ticker like the other USD majors.
  { symbol: "RLUSD", requestPair: "RLUSDUSD", responseKeys: ["RLUSDUSD"] },
  // 2026-10-05: Kraken's online SOFID/USD market matches SoFiUSD's
  // CoinGecko ticker identity and provides the existing hard-market voice.
  { symbol: "SOFID", requestPair: "SOFIDUSD", responseKeys: ["SOFIDUSD"] },
  { symbol: "TGBP", requestPair: "TGBPUSD", responseKeys: ["TGBPUSD"], clockedDepth: true },
  // 2026-12-26: Kraken lists Tether USA Dollar as USAT/USD (status online,
  // thin volume); clocked Depth gates freshness on both top-of-book sides.
  { symbol: "USAT", stablecoinId: "usat-tether", requestPair: "USATUSD", responseKeys: ["USATUSD"], clockedDepth: true },
  { symbol: "USD1", requestPair: "USD1USD", responseKeys: ["USD1USD"] },
  // Upgraded to clockedDepth so Kraken USDC/USD can act as an upstream-clocked
  // secondary failover anchor for Curve and Coinbase USDC-quoted pairs.
  { symbol: "USDC", requestPair: "USDCUSD", responseKeys: ["USDCUSD"], clockedDepth: true },
  // 2026-11-24: Kraken's online USDD/USD book is TRON DAO Reserve USDD v2
  // (`usdd-tron-dao-reserve`); CoinGecko's `usdd` ticker set lists this exact
  // market. Its top-of-book levels can sit for hours (a 35-hour-old ask was
  // observed at listing), so it reads clocked Depth: a stale side withholds the
  // quote instead of letting an old book vote as a fresh local-fetch midpoint.
  { symbol: "USDD", requestPair: "USDDUSD", responseKeys: ["USDDUSD"], clockedDepth: true },
  // 2026-12-07: Kraken lists Ethena USDe as USDE/USD; CoinGecko's `ethena-usde`
  // ticker set names this exact market. Top-of-book sides can sit stale past
  // 600s (a 1,757s-old best bid beside a 71s-old ask was observed at review),
  // so it reads clocked Depth rather than unclocked batched Ticker.
  { symbol: "USDE", requestPair: "USDEUSD", responseKeys: ["USDEUSD"], clockedDepth: true },
  // 2026-12-07: Kraken lists Paxos Global Dollar as USDG/USD; CoinGecko's
  // `global-dollar` ticker set names this exact market. ~1 bp spread and ~$960K
  // 24h volume, distinct from OSL's `USDGOUSD` book below.
  { symbol: "USDG", requestPair: "USDGUSD", responseKeys: ["USDGUSD"] },
  // 2026-10-30: Kraken lists OSL/Anchorage USDGO as USDGO/USD; CoinGecko's `usdgo`
  // ticker set includes this exact market, whose online bid/ask outlives CG's last trade.
  { symbol: "USDGO", requestPair: "USDGOUSD", responseKeys: ["USDGOUSD"] },
  // 2026-10-30: Kraken's USDPT/USD book is Western Union's USDPT; CoinGecko's
  // `usdpt-western-union` ticker set lists this exact market.
  { symbol: "USDPT", requestPair: "USDPTUSD", responseKeys: ["USDPTUSD"] },
  // 2026-11-27: Both Sky (`usds-sky`) and pre-launch ARQ (`usds-arq`) use symbol
  // USDS; Kraken's online USDS/USD book is Sky USDS.
  { symbol: "USDS", stablecoinId: "usds-sky", requestPair: "USDSUSD", responseKeys: ["USDSUSD"] },
  // 2026-10-30: Kraken lists Stable Mint (USDSM) as USDSMUSD; CoinGecko's
  // `stable-mint-usd` ticker set names this market. Very thin flow, standing book.
  { symbol: "USDSM", requestPair: "USDSMUSD", responseKeys: ["USDSMUSD"] },
  // 2026-10-30: Kraken's USDSUI/USD book is Sui Dollar (Bridge); CoinGecko's
  // `usdsui` ticker set pins this exact market. Quoted but barely traded.
  { symbol: "USDSUI", requestPair: "USDSUIUSD", responseKeys: ["USDSUIUSD"] },
  { symbol: "USDT", requestPair: "USDTUSD", responseKeys: ["USDTUSD", "USDTZUSD"] },
  // 2026-10-30: Kraken's online XAUT/USD book is the Tether Gold token in
  // CoinGecko's xaut-tether ticker set, mirroring PAXG's hard-market voice.
  { symbol: "XAUT", requestPair: "XAUTUSD", responseKeys: ["XAUTUSD"], clockedDepth: true },
  // 2026-10-30: Kraken lists Frankencoin (ZCHF) as ZCHFUSD; CoinGecko's
  // `frankencoin` ticker set contains this exact market. CHF peg, direct USD book.
  { symbol: "ZCHF", requestPair: "ZCHFUSD", responseKeys: ["ZCHFUSD"], clockedDepth: true },
] as const;

export function krakenMarketMatchesAsset(
  market: KrakenMarketConfig,
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  const normalizedSymbol = symbol?.trim().toUpperCase();
  if (!normalizedSymbol || market.symbol !== normalizedSymbol) return false;
  return market.stablecoinId == null || market.stablecoinId === stablecoinId;
}

export function matchesCuratedKrakenAsset(
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  return KRAKEN_MARKETS.some((market) => krakenMarketMatchesAsset(market, symbol, stablecoinId));
}

export interface BitstampMarketConfig {
  readonly pair: string;
  readonly symbol: string;
  readonly stablecoinId: string;
  readonly quoteAsset?: "USD" | "EUR";
}

export const BITSTAMP_MARKETS: readonly BitstampMarketConfig[] = [
  // 2026-10-30: PYUSD/USD dropped. The book is listed but untraded
  // (volume/open_24 zero) and publishes a placeholder 0.8010/1.5094 quote whose
  // 1.1552 midpoint would become a fresh upstream observation. Re-add only when
  // the Bitstamp ticker shows non-zero 24h volume and a book inside the reviewed
  // price band in the same payload.
  { pair: "USDC/USD", symbol: "USDC", stablecoinId: "usdc-circle" },
  { pair: "USDT/USD", symbol: "USDT", stablecoinId: "usdt-tether" },
  // 2026-12-26: Verified live on Bitstamp /api/v2/ticker/ (tight ~2.4 bp spread, positive 24h volume).
  { pair: "PAXG/USD", symbol: "PAXG", stablecoinId: "paxg-paxos" },
  // 2026-12-26: Verified live on Bitstamp /api/v2/ticker/ as EUR-quoted EURCV/EUR
  // (no EURCV/USD market listed); converted to USD via Bitstamp's own EUR/USD ticker
  // in the same payload only when both books pass two-sided & volume > 0 guards.
  { pair: "EURCV/EUR", symbol: "EURCV", stablecoinId: "eurcv-societe-generale-forge", quoteAsset: "EUR" },
] as const;

export function bitstampMarketMatchesAsset(
  market: BitstampMarketConfig,
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  const normalizedSymbol = symbol?.trim().toUpperCase();
  if (!normalizedSymbol || market.symbol !== normalizedSymbol) return false;
  return market.stablecoinId == null || market.stablecoinId === stablecoinId;
}

export function matchesCuratedBitstampAsset(
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  return BITSTAMP_MARKETS.some((market) => bitstampMarketMatchesAsset(market, symbol, stablecoinId));
}

export interface CoinbaseProductConfig {
  readonly symbol: string;
  readonly productId: string;
  readonly quoteAsset: "USD" | "USDC";
  /** Exact tracked stablecoin id when multiple tracked assets share `symbol`. */
  readonly stablecoinId?: string;
}

export const COINBASE_PRODUCTS: readonly CoinbaseProductConfig[] = [
  { symbol: "USDT", productId: "USDT-USD", quoteAsset: "USD" },
  { symbol: "PAXG", productId: "PAXG-USD", quoteAsset: "USD" },
  // 2026-11-27: Coinbase's USDS-USD book is Sky USDS (`usds-sky`), not ARQ USDs (`usds-arq`).
  { symbol: "USDS", stablecoinId: "usds-sky", productId: "USDS-USD", quoteAsset: "USD" },
  { symbol: "USD1", productId: "USD1-USD", quoteAsset: "USD" },
  // Coinbase HONEY-USD is Solana Hivemapper, not Berachain's Bera USD.
  // 2026-09-27: Coinbase lists AUDD on its USDC-quoted FX-stablecoin book
  // (`fx_stablecoin: true`). Coinbase's AUDD asset
  // pins to the Novatti AUDD Ethereum contract 0x4cce605e..., which matches
  // audd-novatti exactly; CoinGecko's AUDD ticker set lists this market.
  { symbol: "AUDD", productId: "AUDD-USDC", quoteAsset: "USDC" },
  // 2026-10-30: Coinbase's XSGD asset pins the tracked StraitsX Ethereum contract.
  { symbol: "XSGD", productId: "XSGD-USDC", quoteAsset: "USDC" },
  // 2026-11-23 (#2144 D7): Coinbase lists EURC on its USDC-quoted FX-stablecoin book
  // (`fx_stablecoin: true`); Coinbase's EURC asset pins the Circle Ethereum contract
  // 0x1abaea1f..., matching eurc-circle.
  { symbol: "EURC", productId: "EURC-USDC", quoteAsset: "USDC" },
  // 2026-11-23 (#2144 D7): Coinbase lists TGBP on its USDC-quoted FX-stablecoin book
  // (`fx_stablecoin: true`); Coinbase's TGBP asset pins the Tokenised GBP Base/Ethereum
  // contract 0x27f6c828..., matching tgbp-tokenised.
  { symbol: "TGBP", productId: "TGBP-USDC", quoteAsset: "USDC" },
] as const;

export function coinbaseProductMatchesAsset(
  product: CoinbaseProductConfig,
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  const normalizedSymbol = symbol?.trim().toUpperCase();
  if (!normalizedSymbol || product.symbol !== normalizedSymbol) return false;
  return product.stablecoinId == null || product.stablecoinId === stablecoinId;
}

export function matchesCuratedCoinbaseAsset(
  symbol: string | undefined,
  stablecoinId?: string,
): boolean {
  return COINBASE_PRODUCTS.some((product) => coinbaseProductMatchesAsset(product, symbol, stablecoinId));
}

export const GLOBAL_CEX_VENUES = ["okx", "bitget", "bitvavo", "gate", "kucoin"] as const;
export type GlobalCexVenueKey = (typeof GLOBAL_CEX_VENUES)[number];
export const GLOBAL_CEX_MIN_VOLUME_24H_USD = 1_000;
export const GLOBAL_CEX_ANCHOR_MIN_VOLUME_24H_USD = 10_000;

export const GLOBAL_CEX_ENDPOINTS: Readonly<Record<GlobalCexVenueKey, string>> = {
  okx: "https://www.okx.com/api/v5/market/tickers?instType=SPOT",
  bitget: "https://api.bitget.com/api/v2/spot/market/tickers",
  bitvavo: "https://api.bitvavo.com/v2/ticker/24h",
  gate: "https://api.gateio.ws/api/v4/spot/tickers",
  kucoin: "https://api.kucoin.com/api/v1/market/allTickers",
};

export interface GlobalCexMarketConfig {
  readonly stablecoinId: string;
  readonly pair: string;
  readonly quoteAsset: "USDT" | "USDC" | "EUR" | "BRL";
  readonly nativePegCurrency?: "EUR" | "BRL";
}

export const GLOBAL_CEX_ANCHORS = {
  okx: { anchorPair: "USDT-USD", anchorAsset: "USDT" },
  bitget: { anchorPair: "USDTUSD", anchorAsset: "USDT" },
} as const;

export const GLOBAL_CEX_FIAT_CROSSES = {
  okx: "USDT-BRL",
  bitvavo: "USDC-EUR",
} as const;

// Read self-anchored batches first. Preserve independent first choices for Gate and KuCoin.
export const GLOBAL_CEX_USDT_ANCHOR_ORDER = {
  okx: ["okx"],
  bitget: ["bitget", "coinbase", "okx", "kraken", "bitstamp"],
  gate: ["coinbase", "okx", "kraken", "bitstamp"],
  kucoin: ["kraken", "okx", "bitget", "coinbase", "bitstamp"],
} as const;

// Exact instrument-to-asset joins only. A missing book cannot fall back to a ticker symbol.
export const GLOBAL_CEX_MARKETS: Readonly<Record<GlobalCexVenueKey, readonly GlobalCexMarketConfig[]>> = {
  okx: [
    { pair: "USDS-USDT", stablecoinId: "usds-sky", quoteAsset: "USDT" },
    { pair: "USDG-USDT", stablecoinId: "usdg-paxos", quoteAsset: "USDT" },
    { pair: "PYUSD-USDT", stablecoinId: "pyusd-paypal", quoteAsset: "USDT" },
    { pair: "RLUSD-USDT", stablecoinId: "rlusd-ripple", quoteAsset: "USDT" },
    { pair: "USD1-USDT", stablecoinId: "usd1-world-liberty-financial", quoteAsset: "USDT" },
    // Absent from the 2026-12-27 SPOT roster. Admit only this exact pair if it returns.
    { pair: "USDE-USDT", stablecoinId: "usde-ethena", quoteAsset: "USDT" },
    { pair: "PAXG-USDT", stablecoinId: "paxg-paxos", quoteAsset: "USDT" },
    { pair: "XAUT-USDT", stablecoinId: "xaut-tether", quoteAsset: "USDT" },
    { pair: "EURC-USDC", stablecoinId: "eurc-circle", quoteAsset: "USDC" },
    { pair: "BRL1-BRL", stablecoinId: "brl1-brl1", quoteAsset: "BRL", nativePegCurrency: "BRL" },
  ],
  bitget: [
    { pair: "USDGOUSDT", stablecoinId: "usdgo-osl", quoteAsset: "USDT" },
    { pair: "TUSDUSDT", stablecoinId: "tusd-trueusd", quoteAsset: "USDT" },
    { pair: "USDEUSDT", stablecoinId: "usde-ethena", quoteAsset: "USDT" },
    { pair: "RLUSDUSDT", stablecoinId: "rlusd-ripple", quoteAsset: "USDT" },
    { pair: "USD1USDT", stablecoinId: "usd1-world-liberty-financial", quoteAsset: "USDT" },
    { pair: "UUSDT", stablecoinId: "u-united-stables", quoteAsset: "USDT" },
    { pair: "USATUSDT", stablecoinId: "usat-tether", quoteAsset: "USDT" },
    { pair: "PYUSDUSDT", stablecoinId: "pyusd-paypal", quoteAsset: "USDT" },
    { pair: "PAXGUSDT", stablecoinId: "paxg-paxos", quoteAsset: "USDT" },
    { pair: "XAUTUSDT", stablecoinId: "xaut-tether", quoteAsset: "USDT" },
  ],
  bitvavo: [
    { pair: "EURC-EUR", stablecoinId: "eurc-circle", quoteAsset: "EUR", nativePegCurrency: "EUR" },
    { pair: "EUROP-EUR", stablecoinId: "europ-schuman", quoteAsset: "EUR", nativePegCurrency: "EUR" },
    { pair: "EURCV-EUR", stablecoinId: "eurcv-societe-generale-forge", quoteAsset: "EUR", nativePegCurrency: "EUR" },
  ],
  gate: [
    { pair: "FDUSD_USDT", stablecoinId: "fdusd-first-digital", quoteAsset: "USDT" },
    { pair: "USD1_USDT", stablecoinId: "usd1-world-liberty-financial", quoteAsset: "USDT" },
    { pair: "RLUSD_USDT", stablecoinId: "rlusd-ripple", quoteAsset: "USDT" },
    { pair: "USDG_USDT", stablecoinId: "usdg-paxos", quoteAsset: "USDT" },
    { pair: "PYUSD_USDT", stablecoinId: "pyusd-paypal", quoteAsset: "USDT" },
    { pair: "PAXG_USDT", stablecoinId: "paxg-paxos", quoteAsset: "USDT" },
    { pair: "XAUT_USDT", stablecoinId: "xaut-tether", quoteAsset: "USDT" },
    { pair: "USDD_USDT", stablecoinId: "usdd-tron-dao-reserve", quoteAsset: "USDT" },
    { pair: "U_USDT", stablecoinId: "u-united-stables", quoteAsset: "USDT" },
    { pair: "USAT_USDT", stablecoinId: "usat-tether", quoteAsset: "USDT" },
    { pair: "USDPT_USDT", stablecoinId: "usdpt-western-union", quoteAsset: "USDT" },
    { pair: "TUSD_USDT", stablecoinId: "tusd-trueusd", quoteAsset: "USDT" },
  ],
  kucoin: [
    { pair: "XAUM-USDT", stablecoinId: "xaum-matrixdock", quoteAsset: "USDT" },
    { pair: "USDD-USDT", stablecoinId: "usdd-tron-dao-reserve", quoteAsset: "USDT" },
    { pair: "USDS-USDT", stablecoinId: "usds-sky", quoteAsset: "USDT" },
    { pair: "USDG-USDT", stablecoinId: "usdg-paxos", quoteAsset: "USDT" },
    { pair: "PYUSD-USDT", stablecoinId: "pyusd-paypal", quoteAsset: "USDT" },
    { pair: "PAXG-USDT", stablecoinId: "paxg-paxos", quoteAsset: "USDT" },
    { pair: "XAUT-USDT", stablecoinId: "xaut-tether", quoteAsset: "USDT" },
    { pair: "U-USDT", stablecoinId: "u-united-stables", quoteAsset: "USDT" },
    // Absent from KuCoin's 2026-12-27 symbol list. No alternate FDUSD instrument is eligible.
    { pair: "FDUSD-USDT", stablecoinId: "fdusd-first-digital", quoteAsset: "USDT" },
  ],
};

export const REVIEWED_COINGECKO_VENUE_MIRRORS: Readonly<Record<string, ReadonlySet<string>>> = {
  "audx-aussie-dollar-token": new Set(["kraken"]),
  "qcad-stablecorp": new Set(["kraken"]),
  "brl1-brl1": new Set(["okx"]),
  "usdgo-osl": new Set(["bitget"]),
  "xaum-matrixdock": new Set(["kucoin"]),
};

export function isReviewedCoingeckoMirror(stablecoinId: string, source: string): boolean {
  return Object.hasOwn(REVIEWED_COINGECKO_VENUE_MIRRORS, stablecoinId) &&
    REVIEWED_COINGECKO_VENUE_MIRRORS[stablecoinId].has(source);
}

export const REVIEWED_COINGECKO_KRAKEN_MIRRORS: ReadonlySet<string> = new Set(
  Object.keys(REVIEWED_COINGECKO_VENUE_MIRRORS).filter((id) => isReviewedCoingeckoMirror(id, "kraken")),
);

export const CEX_PROVIDER_AUDIT_CONFIG = {
  binance: { metadataUrl: "https://api.binance.com/api/v3/exchangeInfo" },
  kraken: { metadataUrl: "https://api.kraken.com/0/public/AssetPairs" },
  bitstamp: { metadataUrl: "https://www.bitstamp.net/api/v2/trading-pairs-info/" },
  coinbase: { metadataUrl: "https://api.exchange.coinbase.com/products" },
} as const;
