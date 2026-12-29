import type { YieldAdapterLifecycleReason } from "@shared/types/yield";
import {
  type OnChainRateConfig,
  type RateDerivedConfig,
  type YieldAdapterLifecycleEntry,
} from "./yield-config-registry";
import { OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { encodeUint256 } from "../evm-selectors";

const ONE_SHARE_INPUT = {
  6: `0x${encodeUint256(1_000_000n)}`,
  18: `0x${encodeUint256(1_000_000_000_000_000_000n)}`,
};

function erc4626Rate(
  stablecoinId: string,
  chain: string,
  contract: string,
  shareDecimals: 6 | 18,
  assetDecimals: number,
  tvlDecimals: number,
  tvlAsset?: { assetCoinId: string; expectedAssetAddress: string },
): OnChainRateConfig {
  return {
    stablecoinId,
    chain,
    contract,
    selector: "0x07a2d13a",
    decimals: assetDecimals,
    inputAmount: ONE_SHARE_INPUT[shareDecimals],
    tvlRead: { kind: "erc4626-total-assets", decimals: tvlDecimals, ...tvlAsset },
  };
}

function stakingVault(
  id: string, chain: string, contract: string, expectedAssetAddress: string,
  decimals: 6 | 18, venueProtocol: string, yieldSource: string, returnDenomination?: string,
): OnChainRateConfig {
  return {
    ...erc4626Rate(id, chain, contract, decimals, decimals, decimals, { assetCoinId: id, expectedAssetAddress }),
    wrapper: { venueProtocol, yieldSource },
    ...(returnDenomination ? { returnDenomination } : {}),
  };
}

/**
 * Tier 1: On-chain exchange rate sources.
 * These produce the highest-fidelity APY by reading vault exchange rates directly.
 */
export const ON_CHAIN_RATE_CONFIGS: OnChainRateConfig[] = [
  erc4626Rate("susde-ethena", "ethereum", "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497", 18, 18, 18),
  erc4626Rate("siusd-infinifi", "ethereum", "0xdbdc1ef57537e34680b898e1febd3d68c7389bcb", 18, 18, 18),
  erc4626Rate("susds-sky", "ethereum", "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD", 18, 18, 18),
  // ERC-4626 over USDS; no pinned DL pool — measure totalAssets as venue TVL.
  erc4626Rate("stusds-sky", "ethereum", "0x99cd4ec3f88a45940936f469e4bb72a2a701eeb9", 18, 18, 18),
  erc4626Rate("sdai-sky", "ethereum", "0x83F20F44975D03b1b09e64809B757c47f942BEeA", 18, 18, 18),
  erc4626Rate("sfrxusd-frax", "ethereum", "0xcf62f905562626cfcdd2261162a51fd02fc9c5b6", 18, 18, 18),
  erc4626Rate("susdf-falcon", "ethereum", "0xc8cf6d7991f15525488b2a83df53468d682ba4b0", 18, 18, 18),
  // ERC-4626 over USN (USD-pegged); no dedicated native DL pool pin.
  erc4626Rate("susn-noon", "ethereum", "0xE24a3DC889621612422A64E6388927901608B91D", 18, 18, 18),
  // No tvlRead: totalAssets() reverts, and the row publishes the coin's own supply.
  {
    stablecoinId: "thbill-theo",
    chain: "ethereum",
    contract: "0x5FA487BCa6158c64046B2813623e20755091DA0b",
    selector: "0x07a2d13a",
    decimals: 6,
    inputAmount: ONE_SHARE_INPUT[6],
  },
  // Non-holder receipts. asset(), one share, totalAssets() and deposit access
  // reviewed 2026-12-18 at Ethereum 26658845-6 and BSC 140108271.
  stakingVault("thusd-theo", "ethereum", "0xa808bc9775cb41c52c7842f8b50427fe7a770326",
    "0xa3fe5c7596024e6811e14f029937d5bd8ae485b3", 6, "theo-network-thusd", "Theo staking (sthUSD)"),
  stakingVault("satusd-river", "bsc", "0x03d9c4e4bc5d3678a9076cac50db0251d8676872",
    "0xb4818bb69478730ef4e33cc068dd94278e2766cb", 18, "river-omni-cdp", "River staking (satUSD+)"),
  stakingVault("tbrl-tenbin", "ethereum", "0xdab276f6e19ccc54ca5aaa2645a94087ca776a3f",
    "0x4c1b46adb8877e389171ec6ef67b385094c0afad", 18, "tenbin", "Tenbin staking (stBRL)", "BRL"),
  // Yearn 3.0.4 disallows a zero receiver. Nonzero maxDeposit is unlimited.
  stakingVault("usg-tangent", "ethereum", "0xf17d6f98a5c6eaa99d149079984119e0a4ef6900",
    "0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1", 18, "tangent-finance", "Tangent savings (sUSG)"),
  // Savings V3 only. V2 has a different exchange-rate history.
  stakingVault("deuro-deuro", "ethereum", "0x75beb37a3c86ee4c38931e2a9319e078da612979",
    "0xba3f535bbcccca2a154b573ca6c5a49baae0a3ea", 18, "deuro", "dEURO Savings V3 (svDEURO)", "EUR"),
  // Reviewed 2026-12-18 at BSC 140108218; 7-day cooldownDuration, paused() reverts.
  stakingVault("usdu-unitas", "bsc", "0x385c279445581a186a4182a5503094ebb652ec71",
    "0xea953ea6634d55dac6697c436b1e81a679db5882", 18, "unitas", "Unitas savings (sUSDu)"),
  erc4626Rate("susdc-spark", "ethereum", "0x28b3a8fb53b741a8fd78c0fb9a6b2393d896a43d", 6, 6, 6),
  erc4626Rate("susdt-spark", "ethereum", "0xe2e7a17dff93280dec073c995595155283e3c372", 6, 6, 6),
  // The `maple-syrup-pool` reserve adapter names no single asset; asset() is USDC.
  erc4626Rate("syrupusdc-maple", "ethereum", "0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b", 6, 6, 6, {
    assetCoinId: "usdc-circle", expectedAssetAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  }),
  erc4626Rate("syrupusdt-maple", "ethereum", "0x356b8d89c1e1239cbbb9de4815c39a1474d5ba7d", 6, 6, 6),
  erc4626Rate("yvusdc-yearn", "ethereum", "0xbe53a109b494e5c9f97b9cd39fe969be68bf6204", 6, 6, 6),
  erc4626Rate("gtusdc-gauntlet", "ethereum", "0xdd0f28e19c1780eb6396170735d45153d261490d", 18, 6, 6),
  erc4626Rate("bbqusdc-steakhouse", "ethereum", "0xbeefff209270748ddd194831b3fa287a5386f5bc", 18, 6, 6),
  erc4626Rate("sgho-aave", "ethereum", "0xe1753f2e00940cc31213dd92013cf019dfe4ca1d", 18, 18, 18),
  // The `reservoir` reserve adapter names no single asset; asset() is rUSD (2026-12-23).
  erc4626Rate("wsrusd-reservoir", "ethereum", "0xd3fd63209fa2d55b07a0f6db36c2f43900be3094", 18, 18, 18, {
    assetCoinId: "rusd-reservoir", expectedAssetAddress: "0x09d4214c03d01f49544c0448dbe3a27f768f2b34",
  }),
  erc4626Rate("stcusd-cap", "ethereum", "0x88887be419578051ff9f4eb6c858a951921d8888", 18, 18, 18),
  erc4626Rate("savusd-avant", "avalanche", "0x06d47f3fb376649c3a9dafe069b3d6e35572219e", 18, 18, 18),
  erc4626Rate("yousd-yield-optimizer", "base", "0x0000000f2eb9f69274678c76222b35eec7588a65", 6, 6, 6),
  // Reviewed 2026-10-03 against exact tracked deployments and live rate reads.
  // ERC-4626 calldata uses share decimals; decoded rates and TVL use asset decimals.
  erc4626Rate("senpyusdmwin-sentora", "ethereum", "0x7cbcfc4f64be199ede6db1d916ddcdb69f666b57", 18, 6, 6),
  erc4626Rate("strusd-tori", "ethereum", "0x280839980a7ed0d7717f64125fe241012e5f5815", 18, 18, 18),
  erc4626Rate("syrupusdg-maple", "ethereum", "0x87b65c4aaffa76881f9e96f3e7ed945ddfc3cd7a", 6, 6, 6),
  erc4626Rate("sfrax-frax", "ethereum", "0xa663b02cf0a4b149d2ad41910cb81e23e1c41c32", 18, 18, 18),
  erc4626Rate("sirloinusdc-steakhouse", "base", "0xbeeff2490feffa212fac2f6553682c219e6a8845", 18, 6, 6),
  erc4626Rate("sreusd-resupply", "ethereum", "0x557ab1e003951a73c12d16f0fea8490e39c33c35", 18, 18, 18),
  erc4626Rate("gusdtq-galaxy", "ethereum", "0x71ffb6a81786ec285d429d531cf655107b9d878d", 18, 6, 6),
  erc4626Rate("senpathusd-sentora", "tempo", "0x9a044ae05e5e6290dcf56afd69548565e957a626", 18, 6, 6),
  erc4626Rate("senrlusdv2-sentora", "ethereum", "0x6dc58a0fdfc8d694e571dc59b9a52eeea780e6bf", 18, 18, 18),
  erc4626Rate("krusdc-keyrock", "arc", "0x5befab92a5a3d60f578cb51eeb4e4fd50a1e3123", 18, 6, 6),
  erc4626Rate("kpkusdcprime-kpk", "ethereum", "0x4ef53d2caa51c447fdfeeedee8f07fd1962c9ee6", 18, 6, 6),
  erc4626Rate("skymoneyusdtsavings-sky", "ethereum", "0x23f5e9c35820f4bab695ac1f19c203cc3f8e1e11", 18, 6, 6),
  erc4626Rate("steakcusdc-steakhouse", "ethereum", "0xbeef00a59b577423653a1526c7009bde103f542b", 18, 6, 6),
  erc4626Rate("senpyusdpst-sentora", "ethereum", "0x8381a156958711e230f325428b5eb4b6555c75d9", 18, 6, 6),
  erc4626Rate("cscbusdc-clearstar", "base", "0x91c056b6d4311a743614fbc03ac32d4e6a2d3a3c", 18, 6, 6),
  erc4626Rate("sparkusdtbc-spark", "ethereum", "0xb0c424116172b55cbb6dd3136f5989f7959e5b91", 18, 6, 6),
  erc4626Rate("pendleusdc-pendle", "ethereum", "0x55c1b6e461a6334b567baf0feb5d728715446f05", 18, 6, 6),
  erc4626Rate("senpyusdprimev2-sentora", "ethereum", "0xc21b08c16458202593d4d9b26b9984ee67b38bbd", 18, 6, 6),
  erc4626Rate("sdai-gnosis", "gnosis", "0xaf204776c7245bf4147c2612bf6e5972ee483701", 18, 18, 18),
  erc4626Rate("senpyusdmain-sentora", "ethereum", "0xb576765fb15505433af24fee2c0325895c559fb2", 18, 6, 6),
  // asset(), decimals, one share and totalAssets() reviewed 2026-12-25 on each
  // chain. Exit fees (apyUSD 10 bp, srUSDe 2.5 bp) cancel out of the return.
  erc4626Rate("steakusdc-steakhouse", "ethereum", "0xbeef088055857739c12cd3765f20b7679def0f51", 18, 6, 6),
  erc4626Rate("steakusdt-steakhouse", "ethereum", "0xbeef003c68896c7d2c3c60d363e8d71a49ab2bf9", 18, 6, 6),
  erc4626Rate("apyusd-apyx", "ethereum", "0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a", 18, 18, 18),
  erc4626Rate("syzusd-yuzu", "plasma", "0xc8a8df9b210243c55d31c73090f06787ad0a1bf6", 18, 18, 18),
  erc4626Rate("sdola-inverse-finance", "ethereum", "0xb45ad160634c528cc3d2926d9807104fa3157305", 18, 18, 18),
  erc4626Rate("said-gaib", "ethereum", "0xb3b3c527ba57cd61648e2ec2f5e006a0b390a9f8", 18, 18, 18),
  erc4626Rate("srusde-strata", "ethereum", "0x3d7d6fdf07ee548b939a80edbc9b2256d0cdc003", 18, 18, 18),
  {
    ...erc4626Rate("witry-brix", "ethereum", "0xe346c29b5b60ef870b9724c57ccfbbc631e47dee", 18, 18, 18),
    returnDenomination: "TRY",
  },
  // Ethereum block 26658438: fixed share quantities track holder rebases.
  {
    stablecoinId: "stbt-matrixdock",
    chain: "ethereum",
    contract: "0x530824da86689c9c17cdc2871ff29b058345b44a",
    selector: "0x60588f9d", // getAmountByShares(1e18)
    decimals: 18,
    inputAmount: ONE_SHARE_INPUT[18],
  },
  {
    stablecoinId: "usdn-smardex",
    chain: "ethereum",
    contract: "0xde17a000ba631c5d7c2bd9fb692efea52d90dee2",
    selector: "0x85906256", // convertToTokens(1e36)
    decimals: 18,
    inputAmount: `0x${encodeUint256(10n ** 36n)}`,
  },
  {
    stablecoinId: "susdx-axis",
    chain: "ethereum",
    contract: "0xeb892628d1e58bc475a6dcb7f5dbc4f591632aa4",
    selector: "0x3ba0b9a9",
    tvlRead: { kind: "erc4626-total-assets", decimals: 18 },
    decimals: 18,
    // exchangeRate() takes no arguments. The generic reader's trailing zero word
    // is ignored by this deployment; exact and padded calls matched at block 26108099.
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  // XAUt per XGLD, not USD price: exact/padded exchangeRate() both return
  // 1010111 at BSC 127773112 (2026-10-15); RATE_PRECISION is 1000000.
  // This is issuer-administered NAV: RATE_UPDATER_ROLE permits increases of
  // at most 5 bps per update with no minimum interval, not reconciled strategy profit.
  {
    stablecoinId: "xgld-unitas",
    returnDenomination: "XAUt",
    chain: "bsc",
    contract: "0x7bbe7fdcd6bdffd7f767a9531b6210b87b3e46e7",
    selector: "0x3ba0b9a9",
    decimals: 6,
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  erc4626Rate("hyperusdca-hyperithm", "monad", "0x78999cc96d2ba0341588c60ccb0e91c6c33cf371", 18, 6, 6),
  erc4626Rate("gusdcq-galaxy", "ethereum", "0x91600e31fbedc72433d4a57f16639cfe661be7d8", 18, 6, 6),
  erc4626Rate("susdc-spark-v1", "ethereum", "0xbc65ad17c5c0a2a4d159fa5a503f4992c7b545fe", 18, 6, 6, {
    assetCoinId: "usdc-circle", expectedAssetAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  }),
  // totalAssets counts EURCV; the TVL read values it at the observed EURCV/USD price.
  erc4626Rate("steakeurcv-steakhouse", "ethereum", "0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f", 18, 18, 18),
  erc4626Rate("bbqusdc-steakhouse-v2", "ethereum", "0xbeeff2c5bf38f90e3482a8b19f12e5a6d2fca757", 18, 6, 6),
  erc4626Rate("skymoneyusdsflagship-sky", "ethereum", "0xe15fcc81118895b67b6647bbd393182df44e11e0", 18, 18, 18),
  erc4626Rate("arcusdc-galaxy", "arc", "0x8e357432cc12ff425c36432f312968aeb16112af", 18, 6, 6),
  erc4626Rate("gtusdtp-gauntlet", "ethereum", "0xf3557ad5e984211ac8a0874a670344f2c3376471", 18, 6, 6),
  erc4626Rate("sxsrlusd-sentora", "ethereum", "0xfc8c624b6080a0a780583799f2a862de936f6e22", 18, 18, 18),
  erc4626Rate("ethenausdc-steakhouse", "base", "0xbeeff0be997cca5b1c13a7433c2004637975739e", 18, 6, 6),
  erc4626Rate("armusdcs-wintermute", "ethereum", "0xa2eaad0d586cf9fd73bb2c09cf6a7e3e187d68cd", 18, 6, 6),
  erc4626Rate("sparkusdc-spark", "base", "0x7bfa7c4f149e7415b73bdedfe609237e29cbf34a", 18, 6, 6),
  erc4626Rate("kpkusdcyield-kpk", "ethereum", "0xd5cce260e7a755ddf0fb9cdf06443d593aaeaa13", 18, 6, 6),
  // USDat-denominated credit-vault NAV includes preferred-note gains and losses.
  erc4626Rate("susdat-saturn", "ethereum", "0xd166337499e176bbc38a1fbd113ab144e5bd2df7", 18, 6, 6, {
    assetCoinId: "usdat-saturn", expectedAssetAddress: "0x23238f20b894f29041f48d88ee91131c395aaa71",
  }),
  erc4626Rate("fliteusd-fluid", "ethereum", "0x273da948aca9261043fbdb2a857bc255ecc29012", 18, 6, 6),
  // totalAssets counts ZCHF; the TVL read values it at the observed ZCHF/USD price.
  erc4626Rate("svzchf-frankencoin", "ethereum", "0xe5f130253ff137f9917c0107659a4c5262abf6b0", 18, 18, 18),
  erc4626Rate("steakusdc-steakhouse-base", "base", "0xbeef0e0834849acc03f0089f01f4f1eeb06873c9", 18, 6, 6),
  erc4626Rate("gpyusdse-galaxy", "stable", "0x8c3250f028a2c8d29319eb3ee3214b90462394ba", 18, 6, 6),
  // roxUSDCy at Ethereum block 26699888: decimals 18, convertToAssets(1e18) = 1046374 (1.046374).
  erc4626Rate("roxusdcy-rockawayx", "ethereum", "0xe0181090c22579b6a217f1522cbf8c9f1f0c1965", 18, 6, 6),
  // Reviewed 2026-12-06 at Ethereum block 26574400 against the tracked Ethereum
  // deployment: decimals(), asset(), convertToAssets(one whole share) and
  // totalAssets(). None has a pinned DL pool, so totalAssets measures USD venue TVL.
  // gtUSDCp over USDC: convertToAssets(1e18) = 1045167 (1.045167); totalAssets 73,598,126 USDC.
  erc4626Rate("gtusdcp-gauntlet", "ethereum", "0x8c106eedad96553e64287a5a6839c3cc78afa3d0", 18, 6, 6),
  // sUSDD over USDD: convertToAssets(1e18) = 1075204185921912125 (1.075204); totalAssets 120.27M USDD.
  erc4626Rate("susdd-tron-dao-reserve", "ethereum", "0xc5d6a7b61d18afa11435a889557b068bb9f29930", 18, 18, 18),
  // cUSDO over USDO: convertToAssets(1e18) = 1069012331424012539 (1.069012); totalAssets 10.23M USDO.
  erc4626Rate("cusdo-openeden", "ethereum", "0xad55aebc9b8c03fc43cd9f62260391c13c23e7c0", 18, 18, 18),
  // sYUSD over YUSD: convertToAssets(1e18) = 1065333054565555840 (1.065333); totalAssets 11.57M YUSD.
  erc4626Rate("syusd-aegis", "ethereum", "0xfe0ccc9942e98c963fe6b4e5194eb6e3baa4cb64", 18, 18, 18),
  // autoUSD over USDC: convertToAssets(1e18) = 1117133 (1.117133); totalAssets 2,533,927 USDC.
  erc4626Rate("autousd-auto-finance", "ethereum", "0xa7569a44f348d3d70d8ad5889e50f78e33d80d35", 18, 6, 6),
  // eEARN over USDC: convertToAssets(1e6) = 1064984 (1.064984); totalAssets 1,629,298 USDC.
  erc4626Rate("eearn-ember", "ethereum", "0x9be9294722f8aad37b11a9792be2c782182cafa2", 6, 6, 6),
  // yUSD over USDC: convertToAssets(1e18) = 998453 (0.998453), unchanged since the
  // last distribution on 2026-02-01, so a measured 0% is genuine; totalAssets 10,696,287 USDC.
  erc4626Rate("yusd-yieldfi", "ethereum", "0x19ebd191f7a24ece672ba13a302212b5ef7f35cb", 18, 6, 6),
  // Reviewed 2026-12-21 at finalized Ethereum block 26679224: yvUSD over USDC,
  // convertToAssets(1e6) = 1047143 (1.047143); totalAssets 12,203,298.26 USDC.
  erc4626Rate("yvusd-yearn", "ethereum", "0x696d02db93291651ed510704c9b286841d506987", 6, 6, 6),
  // Reviewed 2026-12-07 at Ethereum block 26574616. fxSAVE's asset fxSP
  // (FxUSDBasePool) is itself an appreciating NAV share, so convertToAssets
  // (1.12185 fxSP per fxSAVE) would under-report holder USD return by the fxSP
  // NAV growth. nav() is the no-argument USD value of one whole fxSAVE share in
  // 18 decimals: exact and padded (trailing zero word) calls both returned
  // 1135097514685157128 (1.1350975). totalAssets() is fxSP-denominated, so it
  // is not USD TVL; the pinned concentrator pool supplies measured venue TVL.
  {
    stablecoinId: "fxsave-f-x-protocol",
    chain: "ethereum",
    contract: "0x7743e50f534a7f9f1791dde7dcd89f7783eefc39",
    selector: "0xc1590cd7",
    decimals: 18,
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  // Reviewed 2026-12-07 at BSC block 137855299. The asUSDF share token exposes
  // no rate selector; the Aster Earn wrapper (the reserve adapter's earnAddress,
  // whose asUSDF() returns the tracked share) reports exchangePrice() as USDF
  // per asUSDF in 18 decimals: exact and padded calls both returned
  // 1073245009786282940 (1.073245). TVL excludes the unvested USDF balance.
  {
    stablecoinId: "asusdf-astherus",
    chain: "bsc",
    contract: "0xdb57a53c428a9fafcbfeffb6dd80d0f427543695",
    selector: "0x9e65741e",
    tvlRead: { kind: "astherus-net-usdf", decimals: 18, assetCoinId: "usdf-astherus" },
    decimals: 18,
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  // Reviewed 2026-12-07 at BSC block 137855299. Lorenzo's sUSD1+ vault is not
  // ERC-4626; getCurrentUnitNav() is the no-argument USD1 value of one share
  // over Precision() 1e18 (underlying() is the tracked USD1 deployment).
  // Exact and padded calls both returned 1035593290000000000 (1.03559329).
  // This is an issuer-administered NAV: only the cedefiManager can call
  // setUnitNav(), once per settlement period (period 106 at review), and can
  // reset a past period; the existing seven-day anchor and sanity bounds apply.
  {
    stablecoinId: "susd1plus-lorenzo",
    chain: "bsc",
    contract: "0x4f2760b32720f013e900dc92f65480137391199b",
    selector: "0x4924afaf",
    decimals: 18,
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  // Reviewed 2026-12-25 (DEC-20261225-5 D21): ysyBOLD stakes yBOLD (flat 1.0 PPS);
  // Ethereum block 26706530 verified convertToAssets(1e18) = 1.13703234 (0 bps exit fee).
  erc4626Rate("ybold-yearn", "ethereum", "0x23346b04a7f55b8760e5860aa5a77383d63491cd", 18, 18, 18, {
    assetCoinId: "ybold-yearn", expectedAssetAddress: "0x9f4330700a36b29952869fac9b33f45eedd8a3d8",
  }),
  // Reviewed 2026-12-25 (DEC-20261225-5 D23): sUSDai executable redemptionSharePrice()
  // (0xecab31a0) on Arbitrum returns conservative redemption NAV (exact and padded calls
  // matched on Arbitrum mainnet); separate from optimistic convertToAssets deposit price
  // and starts a fresh `onchain:susdai-usd-ai` series without splicing DL history.
  {
    stablecoinId: "susdai-usd-ai",
    chain: "arbitrum",
    contract: "0x0b2b2b2076d95dda7817e785989fe353fe955ef9",
    selector: "0xecab31a0",
    decimals: 18,
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  // #2936 Yield Intelligence independence — verified live on-chain 2026-12-29:
  // Steakhouse USDG Morpho V2 vault on Robinhood Chain: decimals=18, asset=USDG (6 dec),
  // convertToAssets(1e18)=1017754, totalAssets=631.53M USDG.
  erc4626Rate("steakusdg-steakhouse", "robinhood", "0xbeeff033f34c046626b8d0a041844c5d1a5409dd", 18, 6, 6),
  // 3Jane USD3 on Ethereum: decimals=6, asset=USDC (6 dec), convertToAssets(1e6)=1199359
  // (matches totalAssets/totalSupply=1.199360); reserve adapter is `3jane-usd3` so bind USDC explicitly.
  erc4626Rate("usd3-3jane", "ethereum", "0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc", 6, 6, 6, {
    assetCoinId: "usdc-circle", expectedAssetAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  }),
  // Dialectic DUSD via Makina Machine on Ethereum: convertToAssets(1e18)=1063232 (6-dec USDC);
  // totalAssets() reverts on the Machine contract, so omit tvlRead and publish coin supply.
  {
    stablecoinId: "dusd-dialectic",
    chain: "ethereum",
    contract: "0x6b006870c83b1cd49e766ac9209f8d68763df721",
    selector: "0x07a2d13a",
    decimals: 6,
    inputAmount: ONE_SHARE_INPUT[18],
  },
  // Reservoir srUSD via SavingModule on Ethereum: currentPrice() (0x9d1b464a) scaled 1e8;
  // exact and padded calls both returned 117964927 (1.17964927 rUSD/srUSD).
  {
    stablecoinId: "srusd-reservoir",
    chain: "ethereum",
    contract: "0x5475611dffb8ef4d697ae39df9395513b6e947d7",
    selector: "0x9d1b464a",
    decimals: 8,
    inputAmount:
      "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  // Origin OUSD rebase index via wOUSD ERC-4626 wrapper on Ethereum (asset()===OUSD):
  // convertToAssets(1e18)===previewRedeem(1e18)===1329519408332373471 (0 bps fee; monotonic,
  // unlike OUSD.rebasingCreditsPerTokenHighres() which decreases as OUSD rebases).
  // Omit tvlRead because wOUSD holds only the wrapped subset of OUSD supply.
  {
    stablecoinId: "ousd-origin-protocol",
    chain: "ethereum",
    contract: "0xd2af830e8cbdfed6cc11bab697bb25496ed6fa62",
    selector: "0x07a2d13a",
    decimals: 18,
    inputAmount: ONE_SHARE_INPUT[18],
  },
  // OpenEden USDO rebase index via cUSDO ERC-4626 wrapper on Ethereum (asset()===USDO):
  // convertToAssets(1e18)=1071440832792703747; omit tvlRead (wrapped subset only).
  {
    stablecoinId: "usdo-openeden",
    chain: "ethereum",
    contract: "0xad55aebc9b8c03fc43cd9f62260391c13c23e7c0",
    selector: "0x07a2d13a",
    decimals: 18,
    inputAmount: ONE_SHARE_INPUT[18],
  },
  // Non-holder staking vaults verified live on Ethereum 2026-12-29 (#2936):
  // Parallel sUSDp: asset()===USDp (18 dec), convertToAssets===previewRedeem===1.034921 (0 bps fee).
  stakingVault("usdp-parallel", "ethereum", "0xd3a452b305c8285c0dd7b8537665c734d3d279ef",
    "0x9b3a8f7cec208e247d97dee13313690977e24459", 18, "parallel-protocol-v3", "Parallel Savings (sUSDp)"),
  // Monolith sinvUSD: asset()===invUSD (18 dec), convertToAssets===previewRedeem===1.055969 (0 bps fee).
  stakingVault("invusd-inverse-finance", "ethereum", "0x3ff361197036ae1d24b939146d8a449a80f8427d",
    "0x5377680b5986296aa4f9e684e5315a4f24832e56", 18, "monolith-market", "Monolith Market (sinvUSD)"),
  // Yo Protocol yoGOLD: asset()===XAUT (6 dec), convertToAssets(1e6)=1.006878, totalAssets=29.81 XAUT.
  stakingVault("xaut-tether", "ethereum", "0x586675a3a46b008d8408933cf42d8ff6c9cc61a1",
    "0x68749665ff8d2d112fa859aa293f07a622782f38", 6, "yo-protocol", "Yo Protocol"),
];
ON_CHAIN_RATE_CONFIGS.sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));

export {
  CHAINLINK_NAV_YIELD_CONFIGS,
  CHAINLINK_NAV_YIELD_ENABLED_IDS,
  type ChainlinkNavYieldConfig,
} from "./chainlink-nav";

export const PRICE_DERIVED_FALLBACK_IDS = new Set([
  // Reviewed accumulating USD NAV shares. Keep explicit source ownership even
  // though navToken metadata also enables this lane. APY remains unavailable
  // until supply_history has the required 7-45 day priced comparison anchor.
  "earnusd-lido",
  // Operator disposition (#2936, 2026-12-29): ONyc uses price-derived NAV appreciation
  // independently of DefiLlama.
  "onyc-onre",
]);

export const RATE_DERIVED_CONFIGS: RateDerivedConfig[] = [
  { stablecoinId: "buidl-blackrock", spreadBps: 50, label: "Overnight USD proxy (net of 0.50% Ethereum fee)", benchmarkOverrideKey: "USD_EFFR" },
  { stablecoinId: "ylds-figure", spreadBps: 35, label: "Overnight USD proxy (net of 0.35% spread)", benchmarkOverrideKey: "USD_EFFR" },
  { stablecoinId: "wtgxx-wisdomtree", spreadBps: 25, label: "Overnight USD proxy (net of 0.25% fee)", benchmarkOverrideKey: "USD_EFFR" },
  { stablecoinId: "vbill-vaneck", spreadBps: 25, label: "Overnight USD proxy (net of 0.25% fee)", benchmarkOverrideKey: "USD_EFFR" },
  { stablecoinId: "ustbl-spiko", spreadBps: 25, label: "Overnight USD proxy (net of 0.25% fee)", benchmarkOverrideKey: "USD_EFFR" },
  { stablecoinId: "eutbl-spiko", spreadBps: 25, label: "EUR T-bill proxy (net of 0.25% fee)", benchmarkCurrency: "EUR", benchmarkOverrideKey: "EUR" },
  { stablecoinId: "fusd-finchain", spreadBps: 25, label: "Overnight USD reserve-yield proxy (net of 0.25% MMF fee est.)", benchmarkOverrideKey: "USD_EFFR" },
  { stablecoinId: "a7a5-old-vector", spreadBps: 100, label: "CBR key-rate reserve-yield proxy (net of 1.00pp)", benchmarkCurrency: "RUB", benchmarkOverrideKey: "RUB" },
  { stablecoinId: "cetes-etherfuse", spreadBps: 0, label: "Banxico CETES 28-day proxy (MXN)", benchmarkCurrency: "MXN", benchmarkOverrideKey: "MXN" },
];
RATE_DERIVED_CONFIGS.sort((a, b) => a.stablecoinId.localeCompare(b.stablecoinId));


export const DIRECT_PROTOCOL_API_STRATEGIES: Record<string, { label: string; sourceKey: string }> = Object.fromEntries(
  Object.values(OPTIONAL_YIELD_SOURCES).map((source) => [
    source.stablecoinId, { label: source.manifestLabel, sourceKey: source.sourceKey },
  ]),
);

const INTENTIONAL_GAP_REASONS_TYPED: Record<string, YieldAdapterLifecycleReason> = {
  // https://streamflow.finance/blog/everything-you-need-to-know-about-usd-in-2026
  "usdplus-streamflow": {
    code: "issuer-distributed-yield",
    since: "2026-11-15",
    nextReviewAt: "2027-01-23",
    note: "Reviewed 2026-12-24. USD+ distributes variable Treasury income as additional tokens daily (about 3.6% APY at announcement, variable); DefiLlama lists no Streamflow pool and only a USD+/USDC trading pool on Meteora, and no exact native yield pool or reviewed holder-distribution reader is established. Stable-price growth and the parent M earner rate do not measure USD+ net holder return",
  },
  "usd-dinari": {
    code: "pre-launch",
    since: "2026-11-16",
    nextReviewAt: "2027-01-15",
    note: "Launched, awaiting data: price and supply lanes pass, but the Safety new-asset evidence gate blocks active admission; the reviewed rebase-index reader is archived until promotion",
  },
  "usdb-blast": {
    code: "no-public-yield-source",
    since: "2026-09-27",
    note: "Rebasing holder yield is not price appreciation; no reviewed rebasing-return adapter is wired",
  },
  "brd-volpon": {
    code: "pre-launch",
    since: "2026-04-14",
    note: "pre-launch yield-bearing BRL asset with no reliable runtime yield source yet",
  },
  "busd0-usual": {
    code: "issuer-distributed-yield",
    since: "2026-12-29",
    nextReviewAt: "2027-03-29",
    note: "Operator disposition (#2936, 2026-12-29): Usual distributes bUSD0 holder yield daily in USUAL tokens rather than on-chain share appreciation; do not synthesize from price until a verified distribution reader is wired.",
  },
  "cgusd-cygnus-finance": {
    code: "accrual-ended",
    since: "2026-12-25",
    nextReviewAt: "2027-01-25",
    note: "Quarantined under DEC-20261225-5: Base on-chain rebases have been frozen since 2026-10-05 and cgUSD trades below peg, so modeled Treasury yield is withheld until verified rebases resume.",
  },
  "gldy-streamex": {
    code: "issuer-distributed-yield",
    since: "2026-04-14",
    nextReviewAt: "2027-01-15",
    note: "Reviewed 2026-12-16. Streamex still pays GLDY gold-lease yield monthly as additional GLDY (3.5% target APY; seven consecutive monthly distributions through October 2026 per its November 18 press release), and the live DefiLlama yields feed carries no streamex or native GLDY pool. No public machine-readable holder return feed or exact native yield pool was verified. Recheck after the next monthly distribution.",
  },
  "gynusd-gyndore": {
    code: "pre-launch",
    since: "2026-05-19",
    note: "pre-launch stability-pool yield with no reliable runtime APY source yet",
  },
  "hbusdt-hyperbeat": {
    code: "accrual-ended",
    since: "2026-11-18",
    nextReviewAt: "2027-01-25",
    evidenceUrl: "https://docs.hyperbeat.org/resources/retired-products",
    note: "Hyperbeat wound down hbUSDT: deposits closed on 2026-11-18 and the share rate has been flat since 2026-11-11, so price-derived yield is excluded under DEC-20261225-5.",
  },
  "pusd-polaris": {
    code: "no-public-yield-source",
    since: "2026-04-14",
    note: "asset with no reliable runtime yield source yet",
  },
  "stkgho-umbrella-aave": {
    code: "external-emissions-only",
    since: "2026-04-14",
    nextReviewAt: "2027-02-26",
    note: "Reviewed 2026-11-28. Aave AIP-507 ended stkGHO.v1 emissions on 2026-07-26. The position remains slashable and subject to a withdrawal cooldown. Reopen on verified emissions reactivation.",
  },
  "susd-solayer": {
    code: "accrual-ended",
    since: "2026-12-18",
    nextReviewAt: "2027-01-02",
    evidenceUrl: "https://x.com/solayer_labs/status/2080010441087222114",
    note: "Solayer ended sUSD yield accrual on 2026-09-30 and set 2026-12-31 as the last day for self-serve withdrawals.",
  },
  "thgold-theo": {
    code: "pre-launch",
    since: "2026-09-29",
    note: "pre-launch yield-bearing gold asset with no published token contract or runtime yield source yet",
  },
  "wylds-hastra": {
    code: "pre-launch",
    since: "2026-11-27",
    nextReviewAt: "2027-01-26",
    note: "Launched, awaiting data: pre-launch stub pending active price lane, multi-chain perimeter, and Prime (formerly Democratized Prime) vs YLDS reserve deduplication",
  },
  "yusd-aegis": {
    code: "issuer-distributed-yield",
    since: "2026-12-29",
    nextReviewAt: "2027-03-29",
    note: "Operator disposition (#2936, 2026-12-29): Aegis YUSD holder yield is distributed via weekly issuer claims rather than on-chain share-price appreciation (staked sYUSD is tracked directly via ERC-4626).",
  },
};

export const INTENTIONAL_GAP_REASONS: Record<string, string> = Object.fromEntries(
  Object.entries(INTENTIONAL_GAP_REASONS_TYPED).map(([id, reason]) => [id, reason.note ?? reason.code]),
);

/**
 * Typed lifecycle entries for real intentional coverage gaps. Active dedicated
 * sources default to active; incompatible generic readers are final exclusions.
 *
 * Built eagerly as a plain const, independently of the manifest builder.
 */
export const YIELD_ADAPTER_LIFECYCLE: Record<string, YieldAdapterLifecycleEntry> = {
  ...Object.fromEntries(
    Object.entries(INTENTIONAL_GAP_REASONS_TYPED).map(
      ([id, reason]) => [id, { lifecycle: "intentional-gap", reason }] as const,
    ),
  ),
};
