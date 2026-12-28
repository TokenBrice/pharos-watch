export type CurveRouteType = "direct" | "one-hop" | "trusted-wrapper" | "chained-hop";

export type CurveTerminalQuoteAsset = "USDC" | "USDT" | "EURC" | "PAXG";

export type CurveSellGuardRejectionReason =
  | "insufficient-sell-depth"
  | "input-balance"
  /** ERC-4626 vault identity, state or share-rate check failed at the pinned block. */
  | "wrapper-nav"
  | "wrapper-mark-unavailable"
  | "wrapper-nav-divergence"
  | "impact"
  | "rpc";

export interface CurveSellGuardConfig {
  /** Minimum pool inventory of the quote/reference token (`inputIndex`) that a seller receives on exit. */
  minSellDepthQuoteTokens: number;
  /** Minimum pool inventory of the target stablecoin (`outputIndex`) on the sell-input side. */
  minSellInputBalanceTokens: number;
  /** Small sell quote size in target-stablecoin units (`outputIndex`) checked against the buy quote. */
  smallQuoteTokens: number;
  /** Impact sell quote size in target-stablecoin units (`outputIndex`) checked against `smallQuoteTokens`. */
  impactQuoteTokens: number;
}

export interface CurveErc4626WrapperConfig {
  kind: "erc4626";
  /** ERC-4626 share token address on `config.chain` (the pool's `inputIndex` coin). */
  vaultAddress: `0x${string}`;
  /** Expected underlying ERC-20 address returned by `vault.asset()`. */
  expectedUnderlyingAddress: `0x${string}`;
  /** Decimals of the vault share token (verified on-chain against `vault.decimals()`). */
  shareDecimals: number;
  /** Decimals of the underlying asset returned by `convertToAssets(10**shareDecimals)`. */
  underlyingDecimals: number;
  /** Sanity bounds on underlying assets per 1 share (fail closed outside range). */
  minAssetsPerShare: number;
  maxAssetsPerShare: number;
  /** Optional tracked wrapper coin whose fresh market quote must stay within
   *  `maxMarketNavDeviationBps` of on-chain ERC-4626 NAV (fail closed on cooldown/stress divergence). */
  wrapperStablecoinId?: string;
  /** Maximum allowed |marketPrice / navUsd - 1| in basis points when `wrapperStablecoinId` is set. */
  maxMarketNavDeviationBps?: number;
}

export interface CurvePoolConfig {
  stablecoinId: string;
  poolAddress: string;
  inputIndex: number;    // coin index of the reference asset (e.g., USDC=1 in 3pool)
  outputIndex: number;   // coin index of the target stablecoin
  inputDecimals: number;
  outputDecimals: number;
  chain: string;
  terminalQuoteAsset: CurveTerminalQuoteAsset;
  sellGuard?: CurveSellGuardConfig;
  /** Use get_dy_underlying selector for metapools (e.g., LUSD/3Crv) */
  useUnderlying?: boolean;
  /** Base pool address for `useUnderlying: true` metapools so pool lineage publishes `[metapoolKey, basePoolKey]`. */
  basePoolAddress?: string;
  /** Coin-index type of the pool's get_dy: StableSwap "int128" (default), Twocrypto and Tricrypto "uint256". Not for `useUnderlying`. */
  indexAbi?: "int128" | "uint256";
  /** Hop ratio in the intermediate token, multiplied by that token's resolved USD price (and optional ERC-4626 wrapper rate). */
  hop?: {
    viaStablecoinId: string;
    wrapper?: CurveErc4626WrapperConfig;
  };
  /** Explicit route metadata for diagnostics and wrapper/chained-hop opt-in */
  routeType?: CurveRouteType;
  /** Maximum allowed dependency depth. Chained hops must opt in with maxHopDepth > 1. */
  maxHopDepth?: number;
}

function priceRoute(
  stablecoinId: string,
  poolAddress: string,
  overrides: Partial<Omit<CurvePoolConfig, "stablecoinId" | "poolAddress">> = {},
): CurvePoolConfig {
  const inputIndex = overrides.inputIndex ?? 1;
  return {
    stablecoinId,
    poolAddress,
    inputIndex,
    outputIndex: 1 - inputIndex,
    inputDecimals: 6,
    outputDecimals: 18,
    chain: "ethereum",
    terminalQuoteAsset: "USDC",
    ...overrides,
  };
}

/**
 * Curve pool configurations for on-chain price queries.
 *
 * Each config defines:
 * - Which pool to query
 * - Token indices (i=reference quote asset, j=target stablecoin)
 * - Decimal precision for input/output normalization
 *
 * Pools must pass the mandatory runtime sellGuard ($25K exit depth / input
 * balance floor and <=500 bps 1K-vs-10K sell impact on non-metapool routes).
 * 3pool indices: 0=DAI(18), 1=USDC(6), 2=USDT(6)
 *
 * The on-chain get_dy fetch machinery that consumes these configs lives in
 * worker/src/lib/curve-onchain.ts (it needs RPC access, so it stays worker-side).
 */
export const CURVE_POOL_CONFIGS: CurvePoolConfig[] = [
  // ── USDC anchors and USDT-reference pools ──

  // 3pool: query USDT relative to USDC
  priceRoute("usdt-tether", "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7", {
    outputIndex: 2, outputDecimals: 6,
  }),
  // 3pool: query DAI relative to USDC
  priceRoute("dai-makerdao", "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7"),
  // crvUSD/USDC (factory-crvusd, ~$22M TVL)
  priceRoute("crvusd-curve", "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E", { inputIndex: 0 }),
  // PYUSD/USDC PayPool (factory-stable-ng, ~$47M TVL)
  priceRoute("pyusd-paypal", "0x383E6b4437b59fff47B619CBA855CA29342A8559", { outputDecimals: 6 }),
  // FRAX/USDC (main registry, ~$7M TVL)
  priceRoute("frax-frax", "0xDcEF968d416a41Cdac0ED8702fAC8128A64241A2"),
  // USDe/USDC (factory-stable-ng, ~$1.2M TVL)
  priceRoute("usde-ethena", "0x02950460E2b9529D0E00284A5fA2d7bDF3fA4d72"),
  // RLUSD/USDC (factory-stable-ng, ~$85M TVL)
  priceRoute("rlusd-ripple", "0xD001aE433f254283FeCE51d4ACcE8c53263aa186", { inputIndex: 0 }),
  // USDtb/USDC (factory-stable-ng, ~$20M TVL)
  priceRoute("usdtb-ethena", "0xC2921134073151490193AC7369313c8e0b08e1E7", { inputIndex: 0 }),
  // BOLD/USDC (factory-stable-ng, ~$7.4M TVL)
  priceRoute("bold-liquity", "0xEFc6516323FbD28e80B85A497B65A86243a54B3E"),
  // USDC/fxUSD (factory-stable-ng, ~$7.3M TVL)
  priceRoute("fxusd-f-x-protocol", "0x5018BE882DccE5E3F2f3B0913AE2096B9b3fB61f", { inputIndex: 0 }),
  // OUSD/USDC (factory-stable-ng, ~$3.3M TVL)
  priceRoute("ousd-origin-protocol", "0x6d18E1a7faeB1F0467A77C0d293872ab685426dc"),
  // USG/USDC (factory-stable-ng, ~$2.8M TVL)
  priceRoute("usg-tangent", "0x97BA10115da528c113462EDE9C20D7adc806D93f", { inputIndex: 0 }),
  // USDC/USDat (factory-stable-ng, ~$22.5M TVL)
  priceRoute("usdat-saturn", "0xF4d0CF32908b2C7f1021339c43Df0F77f06896d7", {
    inputIndex: 0, outputDecimals: 6, routeType: "direct",
  }),
  // apxUSD/USDC (factory-stable-ng-1011, ~$4.09M TVL; coins(0)=apxUSD 18dp, coins(1)=USDC 6dp)
  priceRoute("apxusd-apyx", "0x6F63deEDc9870D6c16FC644C6654748352cdc87c", { routeType: "direct" }),
  // USAT/USDT (factory-stable-ng, ~$10.0M TVL)
  priceRoute("usat-tether", "0x0Bdb2c3AF83EE1d3196FA64d3162e54624B5f6b0", {
    outputDecimals: 6, hop: { viaStablecoinId: "usdt-tether" }, routeType: "one-hop",
  }),
  // USDG/USDC (factory-stable-ng, ~$8.5M TVL)
  priceRoute("usdg-paxos", "0xc061caa073f3d95F80f8e5428d32D2d76F5e1622", {
    outputDecimals: 6, routeType: "direct",
  }),
  // USDC/USDf (factory-stable-ng, ~$3.6M TVL)
  priceRoute("usdf-falcon", "0x72310DAAed61321b02B08A547150c07522c6a976", {
    inputIndex: 0, routeType: "direct",
  }),
  // eUSD/USDC (factory-stable-ng, ~$3.2M TVL)
  priceRoute("eusd-electronic-usd", "0x08BfA22bB3e024CDfEB3eca53c0cb93bF59c4147", { routeType: "direct" }),
  // FIDD/USDC (factory-stable-ng, ~$2.7M TVL)
  priceRoute("fidd-fidelity", "0xE47E8Ced9D94AA43C922627782E29b41a93202AF", { routeType: "direct" }),
  // USD0/USDC (factory-stable-ng-188, ~$575K TVL; coins(0)=USD0 18dp, coins(1)=USDC 6dp)
  priceRoute("usd0-usual", "0x14100f81e33C33Ecc7CDac70181Fb45B6E78569F", { routeType: "direct" }),
  // USDC/USDSM (factory-stable-ng-800, ~$360K TVL; coins(0)=USDC 6dp, coins(1)=USDSM 18dp)
  priceRoute("usdsm-stable-mint", "0xAC216046AB7Df980F1B8C5e254c922ef7e0a2d11", {
    inputIndex: 0, routeType: "direct",
  }),
  // USDx/USDT (factory-stable-ng, ~$3.0M TVL; coins(0)=USDx 18dp, coins(1)=USDT 6dp)
  priceRoute("usdx-axis", "0xE521BA88837B2726E5343ccA91adA6f19F356C45", {
    hop: { viaStablecoinId: "usdt-tether" }, routeType: "one-hop",
  }),
  // EUROP/EURC (factory-stable-ng-744, ~$107K TVL; coins(0)=EUROP 6dp, coins(1)=EURC 6dp)
  priceRoute("europ-schuman", "0x7015d460019A67D1F0272A784BC18C47951d2eD1", {
    outputDecimals: 6, terminalQuoteAsset: "EURC", routeType: "direct",
  }),
  // XAUt/PAXG (factory-stable-ng-397, ~$246K TVL; coins(0)=XAUt 6dp, coins(1)=PAXG 18dp)
  priceRoute("xaut-tether", "0xC48A38499A90E3b883c509ca08eC1b540CDF15EE", {
    inputDecimals: 18, outputDecimals: 6, terminalQuoteAsset: "PAXG", routeType: "direct",
  }),
  // Celo USDm/USDC/USDT (factory-stable-ng-2, ~$152K TVL; coins(0)=USDm 18dp, coins(1)=USDC 6dp)
  priceRoute("cusd-celo", "0x28F209844029755FC563c1bD4FD21f42DC7CE0e4", {
    chain: "celo", routeType: "direct",
  }),
  // Gnosis WXDAI/USDC/USDT (main 3pool, ~$397K TVL; coins(0)=WXDAI 18dp, coins(1)=USDC 6dp)
  priceRoute("xdai-gnosis", "0x7f90122BF0700F9E7e1F688fe926940E8839F353", {
    chain: "gnosis", routeType: "direct",
  }),

  // ── Hop pools (paired against crvUSD, apxUSD, fxUSD, frxUSD, or reUSD) ──

  // crvUSD/frxUSD (factory-stable-ng, ~$13.1M TVL)
  priceRoute("frxusd-frax", "0x13e12BB0E6A2f1A3d6901a59a9d585e89A6243e1", {
    inputDecimals: 18, hop: { viaStablecoinId: "crvusd-curve" }, routeType: "one-hop",
  }),
  // GHO/crvUSD (factory-stable-ng, ~$1.1M TVL)
  priceRoute("gho-aave", "0x635EF0056A597D13863B73825CcA297236578595", {
    inputDecimals: 18, hop: { viaStablecoinId: "crvusd-curve" }, routeType: "one-hop",
  }),
  // crvUSD/ZCHF (factory-twocrypto-276, ~$495K TVL; coins(0)=crvUSD 18dp, coins(1)=ZCHF 18dp)
  priceRoute("zchf-frankencoin", "0x027B40F5917FCd0eac57d7015e120096A5F92ca9", {
    inputIndex: 0, inputDecimals: 18, indexAbi: "uint256",
    hop: { viaStablecoinId: "crvusd-curve" }, routeType: "one-hop",
  }),
  // crvUSD/CJPY (factory-twocrypto-4, ~$146K TVL; coins(0)=crvUSD 18dp, coins(1)=CJPY 18dp)
  priceRoute("cjpy-yamato", "0xca546aE6c3B2BB9Fba2b6e5EeB0881097CecE5B0", {
    inputIndex: 0, inputDecimals: 18, indexAbi: "uint256",
    hop: { viaStablecoinId: "crvusd-curve" }, routeType: "one-hop",
  }),
  // apyUSD/apxUSD (factory-stable-ng, ~$14.9M TVL)
  priceRoute("apyusd-apyx", "0xe41be7B340f7c2EDA4DA1e99b42Ee1b228b526b7", {
    inputDecimals: 18, hop: { viaStablecoinId: "apxusd-apyx" }, routeType: "one-hop",
  }),
  // reUSD/fxUSD (factory-stable-ng, ~$2.0M TVL; coins(0)=reUSD 18dp, coins(1)=fxUSD 18dp)
  priceRoute("reusd-resupply", "0xb0ef04ACE97d350E24Efa5139d2590D26a61A8Dc", {
    inputDecimals: 18, hop: { viaStablecoinId: "fxusd-f-x-protocol" }, routeType: "one-hop",
  }),

  // frxUSD/msUSD (factory-stable-ng, ~$14.3M TVL)
  priceRoute("msusd-metronome", "0x9A9e2e70919c75D80aAaA1D483c46CdBb8ac4d1b", {
    inputIndex: 0, inputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // sfrxUSD/frxUSD (factory-stable-ng, ~$11.8M TVL)
  priceRoute("sfrxusd-frax", "0xF292eB6c5dcb693Eaaf392D0562a01C3710E5978", {
    inputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" }, routeType: "chained-hop", maxHopDepth: 2,
  }),
  // alUSD/frxUSD (factory-stable-ng, ~$4.3M TVL)
  priceRoute("alusd-alchemix", "0x17F9682c9cd1a448b31C0428F1D0783eD13a9Fa3", {
    inputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" }, routeType: "chained-hop", maxHopDepth: 2,
  }),
  // avUSD/frxUSD (factory-stable-ng, ~$1.0M TVL)
  priceRoute("avusd-avant", "0xf76329c6dc10FdfbEe6CA520d0BF4d474E95E46E", {
    inputIndex: 0, inputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // frxUSD/USD3 (factory-stable-ng, ~$1.7M TVL)
  priceRoute("usd3-3jane", "0x7BA89Bc658c07569cfa6d7947adAA80181a24568", {
    inputIndex: 0, inputDecimals: 18, outputDecimals: 6, hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // frxUSD/DUSD (factory-stable-ng, ~$4.2M TVL; coins(0)=frxUSD 18dp, coins(1)=DUSD 18dp)
  priceRoute("dusd-alto", "0x104d6a1b97A6CEf88D905d7b865A378d90BE932A", {
    inputIndex: 0, inputDecimals: 18, hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // CADD/frxUSD (factory-twocrypto-387, ~$221K TVL; coins(0)=CADD 18dp, coins(1)=frxUSD 18dp)
  priceRoute("cadd-cad-digital", "0x384CA8992F955009Bdd94849488E580559590157", {
    inputDecimals: 18, indexAbi: "uint256", hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // AUDF/frxUSD (factory-twocrypto-378, ~$105K TVL; coins(0)=AUDF 6dp, coins(1)=frxUSD 18dp)
  priceRoute("audf-forte", "0xE79fB88C7937B39B3E1cAbd44FAefA5258578b2d", {
    inputDecimals: 18, outputDecimals: 6, indexAbi: "uint256", hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // Polygon BRZ/frxUSD (factory-twocrypto-300, ~$218K TVL; coins(0)=BRZ 18dp, coins(1)=frxUSD 18dp)
  priceRoute("brz-transfero", "0x9D731EA1F21ec4C27Dc5eE626Ee09B31f7df6C7b", {
    chain: "polygon", inputDecimals: 18, indexAbi: "uint256", hop: { viaStablecoinId: "frxusd-frax" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),
  // reUSD/scrvUSD (factory-stable-ng, ~$9.9M TVL; coins(0)=reUSD 18dp, coins(1)=scrvUSD 18dp)
  priceRoute("scrvusd-curve", "0xc522A6606BBA746d7960404F22a3DB936B6F4F50", {
    inputIndex: 0, inputDecimals: 18, hop: { viaStablecoinId: "reusd-resupply" },
    routeType: "chained-hop", maxHopDepth: 2,
  }),

  // ── Metapools (get_dy_underlying) ──
  // Underlying indices for 3Crv metapools: 0=metapool token, 1=DAI(18), 2=USDC(6), 3=USDT(6)

  // LUSD/3Crv metapool (~$12M TVL)
  priceRoute("lusd-liquity", "0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA", {
    inputIndex: 2, outputIndex: 0, useUnderlying: true,
    basePoolAddress: "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7",
  }),
  // GUSD/3Crv metapool (~$1.9M TVL)
  priceRoute("gusd-gemini", "0x4f062658EaAF2C1ccf8C8e36D6824CDf41167956", {
    inputIndex: 2, outputIndex: 0, outputDecimals: 2, useUnderlying: true,
    basePoolAddress: "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7",
  }),
  // MUSD/crv2pool metapool (~$1.2M TVL, underlying 0=MUSD 18dp, 1=USDC 6dp, 2=USDT 6dp)
  priceRoute("meusd-mezo", "0xB5571E76693ba60110B5811DD650FFefce1C955f", {
    inputIndex: 1, outputIndex: 0, useUnderlying: true,
    basePoolAddress: "0x4f493b7de8aac7d55f71853688b1f7c8f0243c85",
  }),
  // USD1/crv2pool metapool (factory-stable-ng metausdstableng2, ~$10.1M TVL;
  // underlying 0=USD1 18dp, 1=USDC 6dp, 2=USDT 6dp). Pinned 2026-12-07 at Ethereum
  // block 26574613: get_dy_underlying(1, 0, 1e6) returned 1.0010031e18 USD1 per USDC.
  priceRoute("usd1-world-liberty-financial", "0xC09e82f81Cb811DB0922dD48206fc2e212322caf", {
    inputIndex: 1, outputIndex: 0, useUnderlying: true,
    basePoolAddress: "0x4f493b7de8aac7d55f71853688b1f7c8f0243c85",
  }),

  // ── Guarded D11/D14 challenger routes (verified on-chain 2026-12-25) ──

  // DOLA/sUSDe (factory-stable-ng, ~$15.3M TVL; coins(0)=DOLA 18dp, coins(1)=sUSDe 18dp).
  // Unwraps sUSDe via pinned ERC-4626 convertToAssets(1e18) -> usde-ethena Curve USDe/USDC.
  // Pinned 2026-12-25 at Ethereum block 26709351: 1.48M sUSDe + 13.61M DOLA, 50k sell slip -3.0 bps.
  priceRoute("dola-inverse-finance", "0x744793B5110f6ca9cC7CDfe1CE16677c3Eb192ef", {
    inputIndex: 1,
    inputDecimals: 18,
    hop: {
      viaStablecoinId: "usde-ethena",
      wrapper: {
        kind: "erc4626",
        vaultAddress: "0x9d39a5de30e57443bff2a8307a4256c8797a3497",
        expectedUnderlyingAddress: "0x4c9edd5852cd905f086c759e8383e09bff1e68b3",
        shareDecimals: 18,
        underlyingDecimals: 18,
        minAssetsPerShare: 0.5,
        maxAssetsPerShare: 5,
        wrapperStablecoinId: "susde-ethena",
        maxMarketNavDeviationBps: 100,
      },
    },
    routeType: "trusted-wrapper",
    sellGuard: {
      minSellDepthQuoteTokens: 200_000,
      minSellInputBalanceTokens: 200_000,
      smallQuoteTokens: 100,
      impactQuoteTokens: 50_000,
    },
  }),
  // reUSD/sDOLA (factory-stable-ng, ~$3.0M TVL; coins(0)=reUSD 18dp, coins(1)=sDOLA 18dp).
  // Pinned 2026-12-25 at Ethereum block 26709351: 1.13M reUSD + 1.31M sDOLA, 50k sell slip -3.6 bps.
  priceRoute("sdola-inverse-finance", "0x48d670D189B4b48757992D36897bCa6E3f889040", {
    inputIndex: 0,
    inputDecimals: 18,
    hop: { viaStablecoinId: "reusd-resupply" },
    routeType: "chained-hop",
    maxHopDepth: 2,
    sellGuard: {
      minSellDepthQuoteTokens: 200_000,
      minSellInputBalanceTokens: 200_000,
      smallQuoteTokens: 100,
      impactQuoteTokens: 50_000,
    },
  }),
  // sUSDai/USDC (Arbitrum factory-stable-ng, ~$1.08M TVL; coins(0)=sUSDai 18dp, coins(1)=USDC 6dp).
  // Pinned 2026-12-25 at Arbitrum block 536665748: 432.7K USDC + 569.8K sUSDai, 50k sell slip -2.9 bps.
  priceRoute("susdai-usd-ai", "0xa7CF5543a27BaDC3a74d51EA0A02E84799140E4E", {
    chain: "arbitrum",
    routeType: "direct",
    sellGuard: {
      minSellDepthQuoteTokens: 100_000,
      minSellInputBalanceTokens: 100_000,
      smallQuoteTokens: 100,
      impactQuoteTokens: 50_000,
    },
  }),
  // USDC/sUSDat (Ethereum Twocrypto-NG, ~$2.01M TVL; coins(0)=USDC 6dp, coins(1)=sUSDat 18dp).
  // Pinned 2026-12-25 at Ethereum block 26709351: 1.04M USDC + 926.6K sUSDat, uint256 get_dy, 50k sell slip -24.8 bps.
  priceRoute("susdat-saturn", "0x04710a7B238386Da58EfAd8b65E150e5E17AA522", {
    inputIndex: 0,
    indexAbi: "uint256",
    routeType: "direct",
    sellGuard: {
      minSellDepthQuoteTokens: 200_000,
      minSellInputBalanceTokens: 200_000,
      smallQuoteTokens: 100,
      impactQuoteTokens: 50_000,
    },
  }),
];
