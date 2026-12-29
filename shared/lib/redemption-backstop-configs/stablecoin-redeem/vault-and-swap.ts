import { defineConfigFamily } from "../factory";
import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
} from "../shared";
import { defineStablecoinRedeemConfig, erc4626InstantConfig } from "./shared";

const REVIEWED_AT = "2026-10-03";
const MORPHO_V2_SOURCE = "https://raw.githubusercontent.com/morpho-org/vault-v2/c034336f82b0415f786fa15fc61fa81bf5256e31/src/VaultV2.sol";
const MORPHO_V2_DOCS = "https://docs.morpho.org/learn/concepts/vault-v2/";

// Only the ordinary underlying-token withdrawal is modeled. Emergency
// force-deallocation and in-kind lending positions are not additive cash exits.
const morphoVaultRoutes = defineConfigFamily(
  [
    { id: "senpyusdmwin-sentora", assetId: "pyusd-paypal", symbol: "PYUSD", chain: "ethereum", address: "0x7cbcfc4f64be199ede6db1d916ddcdb69f666b57" },
    { id: "steakusdg-steakhouse", assetId: "usdg-paxos", symbol: "USDG", chain: "robinhood-chain", address: "0xbeeff033f34c046626b8d0a041844c5d1a5409dd" },
    { id: "sirloinusdc-steakhouse", assetId: "usdc-circle", symbol: "USDC", chain: "base", address: "0xbeeff2490feffa212fac2f6553682c219e6a8845" },
    { id: "gusdtq-galaxy", assetId: "usdt-tether", symbol: "USDT", chain: "ethereum", address: "0x71ffb6a81786ec285d429d531cf655107b9d878d" },
    { id: "senpathusd-sentora", assetId: "pathusd-bridge", symbol: "pathUSD", chain: "tempo", address: "0x9a044ae05e5e6290dcf56afd69548565e957a626" },
    { id: "senrlusdv2-sentora", assetId: "rlusd-ripple", symbol: "RLUSD", chain: "ethereum", address: "0x6dc58a0fdfc8d694e571dc59b9a52eeea780e6bf" },
    { id: "krusdc-keyrock", assetId: "usdc-circle", symbol: "USDC", chain: "arc", address: "0x5befab92a5a3d60f578cb51eeb4e4fd50a1e3123" },
    { id: "kpkusdcprime-kpk", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0x4ef53d2caa51c447fdfeeedee8f07fd1962c9ee6" },
    { id: "skymoneyusdtsavings-sky", assetId: "usdt-tether", symbol: "USDT", chain: "ethereum", address: "0x23f5e9c35820f4bab695ac1f19c203cc3f8e1e11" },
    { id: "steakcusdc-steakhouse", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0xbeef00a59b577423653a1526c7009bde103f542b" },
    { id: "senpyusdpst-sentora", assetId: "pyusd-paypal", symbol: "PYUSD", chain: "ethereum", address: "0x8381a156958711e230f325428b5eb4b6555c75d9" },
    { id: "cscbusdc-clearstar", assetId: "usdc-circle", symbol: "USDC", chain: "base", address: "0x91c056b6d4311a743614fbc03ac32d4e6a2d3a3c" },
    { id: "pendleusdc-pendle", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0x55c1b6e461a6334b567baf0feb5d728715446f05" },
    { id: "senpyusdprimev2-sentora", assetId: "pyusd-paypal", symbol: "PYUSD", chain: "ethereum", address: "0xc21b08c16458202593d4d9b26b9984ee67b38bbd" },
    { id: "senpyusdmain-sentora", assetId: "pyusd-paypal", symbol: "PYUSD", chain: "ethereum", address: "0xb576765fb15505433af24fee2c0325895c559fb2" },
    { id: "hyperusdca-hyperithm", assetId: "usdc-circle", symbol: "USDC", chain: "monad", address: "0x78999cc96d2ba0341588c60ccb0e91c6c33cf371" },
    { id: "gusdcq-galaxy", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0x91600e31fbedc72433d4a57f16639cfe661be7d8" },
    { id: "steakeurcv-steakhouse", assetId: "eurcv-societe-generale-forge", symbol: "EURCV", chain: "ethereum", address: "0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f" },
    { id: "bbqusdc-steakhouse-v2", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0xbeeff2c5bf38f90e3482a8b19f12e5a6d2fca757" },
    { id: "skymoneyusdsflagship-sky", assetId: "usds-sky", symbol: "USDS", chain: "ethereum", address: "0xe15fcc81118895b67b6647bbd393182df44e11e0" },
    { id: "arcusdc-galaxy", assetId: "usdc-circle", symbol: "USDC", chain: "arc", address: "0x8e357432cc12ff425c36432f312968aeb16112af" },
    { id: "gtusdtp-gauntlet", assetId: "usdt-tether", symbol: "USDT", chain: "ethereum", address: "0xf3557ad5e984211ac8a0874a670344f2c3376471" },
    { id: "sxsrlusd-sentora", assetId: "rlusd-ripple", symbol: "RLUSD", chain: "ethereum", address: "0xfc8c624b6080a0a780583799f2a862de936f6e22" },
    { id: "ethenausdc-steakhouse", assetId: "usdc-circle", symbol: "USDC", chain: "base", address: "0xbeeff0be997cca5b1c13a7433c2004637975739e" },
    { id: "armusdcs-wintermute", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0xa2eaad0d586cf9fd73bb2c09cf6a7e3e187d68cd" },
    { id: "kpkusdcyield-kpk", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0xd5cce260e7a755ddf0fb9cdf06443d593aaeaa13" },
    { id: "sparkusdtbc-spark", assetId: "usdt-tether", symbol: "USDT", chain: "ethereum", address: "0xb0c424116172b55cbb6dd3136f5989f7959e5b91" },
    { id: "steakusdc-steakhouse-base", assetId: "usdc-circle", symbol: "USDC", chain: "base", address: "0xbeef0e0834849acc03f0089f01f4f1eeb06873c9", reviewedAt: "2026-11-27" },
    { id: "gpyusdse-galaxy", assetId: "pyusd-paypal", symbol: "PYUSD", chain: "stable", address: "0x8c3250f028a2c8d29319eb3ee3214b90462394ba", reviewedAt: "2026-11-27" },
    { id: "roxusdcy-rockawayx", assetId: "usdc-circle", symbol: "USDC", chain: "ethereum", address: "0xe0181090c22579b6a217f1522cbf8c9f1f0c1965", reviewedAt: "2026-12-24" },
  ] as readonly { id: string; assetId: string; symbol: string; chain: string; address: string; reviewedAt?: string }[],
  (row) => {
    const { assetId, symbol, chain, address, reviewedAt = REVIEWED_AT } = row;
    return erc4626InstantConfig({
      reviewedAt,
      outputAssets: [assetId],
      feeDescription: `The reviewed Morpho Vault V2 ordinary exit burns shares and transfers ${symbol} without a separate withdrawal fee; yield fees affect NAV, while gas, rounding and emergency force-deallocation penalties are separate.`,
      routeExitCorrelation: "same-protocol-liquidity",
      docs: [
        sourceRef("Exact Morpho vault", `https://app.morpho.org/${chain}/vault/${address}`, ["route", "capacity", "access"]),
        sourceRefFull("Morpho Vault V2 source", MORPHO_V2_SOURCE),
        sourceRef("Morpho Vault V2 withdrawal mechanics", MORPHO_V2_DOCS, ["route", "access", "settlement", "fees"]),
      ],
    });
  },
);

export const VAULT_AND_SWAP_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  ...morphoVaultRoutes,
  "sparkusdc-spark": erc4626InstantConfig({
    outputAssets: ["usdc-circle"],
    reviewedAt: REVIEWED_AT,
    routeExitCorrelation: "same-protocol-liquidity",
    feeDescription: "The Base MetaMorpho ordinary ERC-4626 withdrawal returns USDC without a separate withdrawal fee; performance fees affect NAV, while gas and rounding remain additional.",
    docs: [
      sourceRefFull("Exact Base MetaMorpho vault", "https://base.blockscout.com/api/v2/smart-contracts/0x7bfa7c4f149e7415b73bdedfe609237e29cbf34a"),
      sourceRefFull("Morpho V1 vault mechanics", "https://docs.morpho.org/curate/tutorials-v1/vault-creation/"),
    ],
  }),
  "sfrax-frax": erc4626InstantConfig({
    outputAssets: ["frax-frax"],
    reviewedAt: REVIEWED_AT,
    feeDescription: "The native sFRAX ERC-4626 redemption implementation has no separate redemption fee; gas and base-unit rounding apply.",
    docs: [
      sourceRefFull("Frax sFRAX staking and redemption", "https://docs.frax.finance/frax-v3-100-cr-and-more/sfrax"),
      sourceRefFull("Verified StakedFrax source", "https://eth.blockscout.com/api/v2/smart-contracts/0xa663b02cf0a4b149d2ad41910cb81e23e1c41c32"),
    ],
  }),
  "sreusd-resupply": erc4626InstantConfig({
    outputAssets: ["reusd-resupply"],
    reviewedAt: REVIEWED_AT,
    feeDescription: "Resupply savings terms and the reviewed ERC-4626 implementation impose no local withdrawal penalty or fee; gas, rounding and any downstream reUSD exit charges are separate.",
    docs: [
      sourceRefFull("Resupply savings reUSD", "https://docs.resupply.finance/resupply-protocol/savings-reusd.md"),
      sourceRefFull("Verified sreUSD implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x557ab1e003951a73c12d16f0fea8490e39c33c35"),
    ],
  }),
  "sdai-gnosis": erc4626InstantConfig({
    outputAssets: ["xdai-gnosis"],
    reviewedAt: REVIEWED_AT,
    feeDescription: "The reviewed SavingsXDai standard ERC-4626 withdrawal has no local fee hook; gas and integer rounding apply.",
    docs: [
      sourceRefFull("Verified Gnosis SavingsXDai source", "https://gnosis.blockscout.com/api/v2/smart-contracts/0xaf204776c7245bf4147c2612bf6e5972ee483701"),
      sourceRef("Gnosis xDAI bridge infrastructure", "https://docs.gnosischain.com/bridges/About%20Token%20Bridges/xdai-bridge", ["route"]),
    ],
  }),
  "susdf-falcon": erc4626InstantConfig({
    outputAssets: ["usdf-falcon"],
    accessModel: "permissionless-onchain",
    // One transaction while cooldownDuration() is zero; a positive live value
    // moves settlement to its delay and restores the queue score cap.
    cooldownQueue: true,
    reviewedAt: REVIEWED_AT,
    feeDescription: "The reviewed native ERC-4626 redeem deducts no local protocol fee; gas and rounding remain additional. Falcon account/platform charges and the parent USDf redemption are distinct.",
    docs: [
      sourceRefFull("Falcon sUSDf savings", "https://docs.falcon.finance/earn/susdf-yield-bearing-token/"),
      sourceRefFull("Verified current sUSDf implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x0d132bee412e6619a4863aeedad97541bfda3f34"),
      sourceRef("Falcon account and eligibility terms", "https://docs.falcon.finance/resources/terms-of-use/", ["access"]),
    ],
  }),
  "usdfr-forest-road": defineStablecoinRedeemConfig({
    reviewedAt: "2026-12-07",
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    executionModel: "deterministic-onchain",
    settlementModel: "atomic",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "usdfr-par-controller",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    costModel: fixedFee(
      0,
      "Forest Road redeems USDfr for USDC 1:1 with no protocol fee. Ethereum gas and other transaction costs are extra.",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["cost"],
      rationale: "The restricted par-state controller path settles atomically to canonical USDC without a protocol deduction, but a native cash bound is not an exact holder execution certificate and does not price Ethereum gas. Same-notional all-in cost remains unavailable until independently admitted.",
      reviewedAt: "2026-12-07",
      docs: [
        sourceRef("Forest Road exact par-controller implementation (reviewed 2026-12-07)", "https://etherscan.io/address/0x101AdfC1a6fA8C5DFccd76DB9F67541CF3f92E4D#code", ["route", "fees", "settlement"]),
        sourceRef("Forest Road holder redemption and KYC terms", "https://forestroadvault.com/docs/how-to", ["route", "access", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Forest Road holder redemption and KYC terms", "https://forestroadvault.com/docs/how-to", ["route", "access", "settlement"]),
      sourceRef("Forest Road deployed controller and reserve addresses", "https://forestroadvault.com/docs/addresses", ["route", "access"]),
      sourceRef("Forest Road compliance and governance gates", "https://forestroadvault.com/docs/roles-and-governance", ["route", "access"]),
      sourceRef("Forest Road exact par-controller implementation (reviewed 2026-12-07)", "https://etherscan.io/address/0x101AdfC1a6fA8C5DFccd76DB9F67541CF3f92E4D#code", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Forest Road exact USDC reserve implementation (reviewed 2026-12-16)", "https://sourcify.dev/server/v2/contract/1/0x7bcc2b5fcedc174e1e91cc4157f7e1b453841477", ["route", "capacity", "settlement"]),
    ],
  }),
  "krwq-iq": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "frxusd-frax"],
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    executionModel: "rules-based-nav",
    settlementModel: "atomic",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle", "frxusd-frax"] },
    costModel: fixedFee(
      25,
      "redeemFee() is 25 bps on both the USDC and the frxUSD custodian (read 2026-12-24). The 3-of-5 Safe that owns them can change it. Gas is separate",
    ),
    reviewedAt: "2026-12-24",
    docs: [
      sourceRef("KRWQ custodian verified source (reviewed 2026-12-24)", "https://sourcify.dev/server/v2/contract/1/0x281aa2e0684439ed9fee12eff0d8ff346b755a39?fields=all", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("KRWQ mint/redeem", "https://www.krwq.cash/mint", ["route", "access"]),
      sourceRef("KRWQ terms of service", "https://www.krwq.cash/terms", ["access"]),
      sourceRef("KRWQ whitepaper", "https://www.krwq.cash/whitepaper.pdf", ["access"]),
    ],
  }),
  "pusd-plume": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "atomic",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] },
    costModel: fixedFee(
      0,
      "Plume documents zero-fee redemption 1:1 for USDC, and previewInstantRedeem() deducted nothing on Ethereum and Plume (read 2026-12-24). The contract allows a fee of up to 20%. Gas is separate",
    ),
    reviewedAt: "2026-12-24",
    docs: [
      sourceRef("Plume pUSD docs", "https://docs.plume.org/plume/tokens/plume-usd", ["route", "fees", "settlement"]),
      sourceRef("Plume pUSD page", "https://plume.org/pusd", ["route"]),
      sourceRef("pUSD compliance proxy and vault verified source (reviewed 2026-12-24)", "https://sourcify.dev/server/v2/contract/1/0x4b8f7740acb3979b3f178fcb677d8ff5df082875?fields=all", ["route", "access", "capacity", "fees", "settlement"]),
    ],
  }),
  "usdnr-nerona": defineStablecoinRedeemConfig({
    outputAssets: ["wm-m0"],
    settlementModel: "atomic",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["wm-m0"] },
    costModel: fixedFee(
      0,
      "M0 documents extension swaps without trading fees, and Nerona's fee page lists no USDnr mint or redeem fee. The 1% instant fee and the four-day unwind apply to sUSDnr, not USDnr",
    ),
    reviewedAt: "2026-12-24",
    docs: [
      sourceRef("M0 liquidity routes", "https://docs.m0.org/build/accessing-liquidity", ["route", "access", "fees", "settlement"]),
      sourceRef("M0 SwapFacility verified source (reviewed 2026-12-24)", "https://sourcify.dev/server/v2/contract/1/0x45bf08d042a8958f01f8e8319b791e4584550da8?fields=all", ["route", "access", "fees", "settlement"]),
      sourceRef("Nerona redemptions", "https://docs.nerona.xyz/redemptions", ["route"]),
      sourceRef("Nerona fees and revenue", "https://docs.nerona.xyz/fees-revenue", ["fees"]),
    ],
  }),
  "usdr-rise": defineStablecoinRedeemConfig({
    reviewedAt: "2026-11-23",
    outputAssets: ["wm-m0"],
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["wm-m0"] },
    costModel: fixedFee(
      0,
      "RISE charges no protocol fee (0 bps) for direct conversions between M0 extensions. M0 lists no slippage or trading fees. Gas and rounding of accrued earnings can affect the net amount.",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity"],
      rationale:
        "Verified RISE SwapFacility _swapExtensions transfers USDR, calls MExtension._unwrap (burning amount and transferring nominal M with 0 bps protocol fee), and wraps the observed M balance difference into wM atomically in one transaction. Extension approval, permissioning, pause and lock checks can prevent execution. No current executable wM capacity or gas/rounding execution certificate is supplied by native-M reserve telemetry.",
      reviewedAt: "2026-11-23",
      docs: [
        sourceRef("RISE SwapFacility implementation, _swap and _swapExtensions", "https://explorer.risechain.com/api/v2/smart-contracts/0xf7f9638cb444d65e5a40bf5ff98ebe4ff319f04e", ["route", "access", "fees", "settlement"]),
        sourceRef("RISE USDR JMIExtension/MExtension implementation, _unwrap", "https://explorer.risechain.com/api/v2/smart-contracts/0xF9733d0BF530b02929AB81cf78E7d0beFD3a2d7b", ["route", "fees"]),
        sourceRef("M0 Swap Facility documented conditions", "https://docs.m0.org/build/accessing-liquidity", ["route", "access", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("RISE SwapFacility implementation", "https://explorer.risechain.com/api/v2/smart-contracts/0xf7f9638cb444d65e5a40bf5ff98ebe4ff319f04e", ["route", "access", "fees", "settlement"]),
      sourceRef("RISE USDR JMIExtension/MExtension implementation, _unwrap", "https://explorer.risechain.com/api/v2/smart-contracts/0xF9733d0BF530b02929AB81cf78E7d0beFD3a2d7b", ["route", "fees"]),
      sourceRef("M0 liquidity routes", "https://docs.m0.org/build/accessing-liquidity", ["route", "access", "fees", "settlement"]),
    ],
  }),
  // The synchronous routes override the generic Morpho defaults for steakUSDG, krUSDC and steakEURCV.
  ...defineConfigFamily(
    [
      {
        id: "steakusdg-steakhouse",
        outputAsset: "usdg-paxos",
        sourceUrl: "https://sourcify.dev/server/v2/contract/4663/0xbeeff033f34c046626b8d0a041844c5d1a5409dd?fields=all",
      },
      {
        id: "krusdc-keyrock",
        outputAsset: "usdc-circle",
        sourceUrl: "https://sourcify.dev/server/v2/contract/8453/0x91c056b6d4311a743614fbc03ac32d4e6a2d3a3c?fields=sources,compilation,runtimeBytecode",
      },
      {
        id: "steakeurcv-steakhouse",
        outputAsset: "eurcv-societe-generale-forge",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f",
      },
      {
        id: "susdc-spark-v1",
        outputAsset: "usdc-circle",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xf943Cb8D5f06f2bBF352878ebEF3Ec5C537A20bA",
      },
      {
        id: "svzchf-frankencoin",
        outputAsset: "zchf-frankencoin",
        reviewedAt: "2026-11-27",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xe5f130253ff137f9917c0107659a4c5262abf6b0",
      },
      {
        id: "fliteusd-fluid",
        outputAsset: "usdc-circle",
        reviewedAt: "2026-11-27",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xe16ccc91a8134d428e7b6240177f9e2b227b9743",
      },
    ],
    ({ id: _id, outputAsset, sourceUrl, reviewedAt = "2026-10-05" }) => {
      const docs = [sourceRef("Reviewed synchronous underlying redemption implementation", sourceUrl, ["route", "access", "settlement", "fees", "capacity"])];
      return defineStablecoinRedeemConfig({
        capacityModel: { kind: "unquantified" },
        outputAssets: [outputAsset],
        executionModel: "rules-based-nav",
        routeExitCorrelation: "wrapper-to-parent-dependency",
        costModel: documentedVariableFee(
          "The withdrawal cost is the difference between the value of the vault shares and the assets received on withdrawal. It can vary with the amount. Network gas is extra.",
          "formula",
        ),
        reviewedAt,
        v9RouteReviewTerms: {
          settlementModel: "atomic",
          settlementDelaySec: 0,
          scoringDisposition: "bounded-terms-gap",
          missingScoringFields: ["capacity", "cost"],
          rationale: "Source-confirmed synchronous underlying redemption is a real route, but only a fresh admitted execution certificate quantifies same-notional capacity and cost.",
          reviewedAt,
          docs,
        },
        docs,
      });
    },
  ),
};
