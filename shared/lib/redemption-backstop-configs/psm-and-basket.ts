import type { RedemptionBackstopConfig } from "./shared";
import { defineRecordEntries, finalizeBackstopRegistry } from "./factory";
import {
  basketRedeemBase,
  documentedBoundSupplyFull,
  documentedVariableFee,
  undisclosedReviewedFee,
  fixedFee,
  psmSwapBase,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "./shared";
import {
  REVIEWED_EXIT_CREDIT_AT,
  REVIEWED_FIRST_WAVE_AT,
  REVIEWED_FOLLOWUP_REMEDIATION_AT,
  REVIEWED_REMEDIATION_AT,
  REVIEWED_YIELD_COVERAGE_WAVE_AT,
} from "./review-dates";

const REVIEWED_BASKET_REDEMPTION_AT = REVIEWED_FIRST_WAVE_AT;
const REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT = "2026-07-19";
const REVIEWED_MENTO_XOFM_PSM_AT = "2026-07-27";
const reviewedBasketRedemptionSupplyFull = documentedBoundSupplyFull(REVIEWED_BASKET_REDEMPTION_AT);

const RAW_PSM_AND_BASKET_BACKSTOP_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "usdon-ondo": {
    ...psmSwapBase,
    executionModel: "rules-based-nav",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] },
    reviewedAt: "2026-12-24",
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "atomic",
    outputAssets: ["usdc-circle"],
    routeStatus: "open",
    costModel: undisclosedReviewedFee(
      "Ondo currently charges no fee to swap USDon for USDC at 1:1. Only separately approved accounts can use the swap, and it depends on available USDC. Ondo can change the fee. Gas is separate.",
    ),
    docs: [
      sourceRef("Ondo available assets", "https://docs.ondo.finance/ondo-stocks/available-assets.md", ["route"]),
      sourceRef(
        "Ondo investing and redeeming",
        "https://docs.ondo.finance/ondo-global-markets/investing-and-redeeming",
        ["route", "access", "settlement"],
      ),
      sourceRef("Ondo Stocks fee and gas disclosure", "https://docs.ondo.finance/ondo-stocks/fees-and-taxes.md", ["fees"]),
      sourceRef("USDonManager verified redemption source", "https://eth.blockscout.com/api/v2/smart-contracts/0x05CCbB4b74854f8A067b83475E8c34f5a413D7e1", ["route", "access", "fees", "settlement"]),
      sourceRef("Ondo token router verified source (reviewed 2026-12-24)", "https://sourcify.dev/server/v2/contract/1/0x99B8d1D1c17a10CD1A878d1A44c11fd7E4daD7bC?fields=all", ["capacity"]),
    ],
  },
  "usdxl-last": {
    ...psmSwapBase,
    reviewedAt: "2026-12-25",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdt-tether"] },
    holderEligibility: "any-holder",
    outputAssets: ["usdt-tether"],
    costModel: documentedVariableFee(
      "The swap module quoted a 100 bps fee at HyperEVM block 54869188. The administrator can change the fee rules and exposure limit without a waiting period. Gas is extra.",
      "formula",
    ),
    docs: [
      sourceRef("HypurrFi USDXL live Burn interface", "https://app.hypurrfi.com/usdxl", ["route"]),
      sourceRef("Exact HyperEVM USDXL GSM proxy", "https://hyperevmscan.io/address/0xcb17105f6a7a75d1f1c91317a4621d9aaafe96fd#code", ["route"]),
      sourceRef("Exact verified GsmWithHyFiPool implementation and inherited Gsm", "https://sourcify.dev/server/v2/contract/999/0xdc6ed7834f8693fc2691e1b70ea0ccec557c8f26?fields=sources,abi,compilation", ["route", "access", "capacity", "settlement", "fees"]),
      sourceRef("Pinned HyperEVM GSM state and buy quote", "https://hyperliquid.drpc.org", ["route", "capacity", "fees"]),
      sourceRef("HyperEVM identity observation at capture-time head block 48242188; the RPC serves latest state and ignores block selectors", "https://rpc.hyperliquid.xyz/evm", ["route"]),
      sourceRef("HypurrFi agent reference retains contradictory not-enabled text", "https://docs.hypurrfi.com/agents/usdxl", ["route"]),
    ],
  },
  "cusd-cap": {
    ...basketRedeemBase,
    ...reviewedBasketRedemptionSupplyFull,
    outputAssets: ["usdc-circle"],
    reviewedAt: "2026-11-23",
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: documentedVariableFee(
      "Cap sets a flat fee for proportional redemptions. It is currently 0 bps. The variable mint and burn fees do not apply to these redemptions.",
      "formula",
    ),
    docs: [
      sourceRefRouteCapacity("Cap introduction", "https://docs.cap.app/"),
      sourceRefRouteCapacity("Cap cUSD mechanics", "https://docs.cap.app/protocol-overview/cusd-mechanics"),
      sourceRefRouteCapacityFees("Cap vault", "https://docs.cap.app/concepts/vault"),
      sourceRef("Cap risks", "https://docs.cap.app/risks", ["capacity", "settlement"]),
      sourceRef("Cap vault Minter", "https://docs.cap.app/concepts/vault/minter", ["fees"]),
      sourceRef("Cap Minter contract reference", "https://docs.cap.app/developers/contracts/minter.md", ["fees"]),
    ],
  },
  "honey-berachain": {
    ...basketRedeemBase,
    ...reviewedBasketRedemptionSupplyFull,
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    outputAssets: ["usdc-circle", "usdt-tether", "pyusd-paypal", "usde-ethena"],
    costModel: {
      ...documentedVariableFee(
        "Normal redemptions are asset-specific: 0 bps for USDC.e, USD₮0 and BYUSD and 5 bps for USDe; stress Basket Mode returns a proportional collateral basket instead. On-chain redeemRates() (read 2026-12-22) put the highest redemption fee at 5 bps, although Berachain's published fee table also lists 5 bps for USDC; gas and live redeem-rate constraints remain", "documented-variable",
      ),
      feeBpsMin: 0,
      feeBpsMax: 5,
    },
    docs: [
      sourceRefRouteCapacityFees("Berachain Honey docs", "https://docs.berachain.com/general/tokens/honey"),
      sourceRefRouteCapacityFees(
        "Berachain HoneyFactory source",
        "https://github.com/berachain/contracts/blob/main/src/honey/HoneyFactory.sol",
      ),
      sourceRef("Berachain BUSD collateral fee table (reviewed 2026-10-03)", "https://docs.berachain.com/general/tokens/busd", ["fees"]),
    ],
  },
  "dai-makerdao": {
    ...psmSwapBase,
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.33, basis: "psm-balance-share" },
    costModel: fixedFee(0, "LitePSM docs show fees are not activated for DAI <-> USDC"),
  },
  "usds-sky": {
    ...psmSwapBase,
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.33, basis: "psm-balance-share" },
    costModel: fixedFee(
      0,
      "USDS uses the LitePSMWrapper-USDS-USDC route, and Sky docs show LitePSM fees are not activated for the underlying DAI <-> USDC leg",
    ),
  },
  "xofm-mento": {
    ...psmSwapBase,
    outputAssets: ["cusd-celo"],
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    costModel: documentedVariableFee(
      "The cost of swapping XOFm for USDm depends on the current spread set on-chain for that Mento pool.",
      "formula",
    ),
    reviewedAt: REVIEWED_MENTO_XOFM_PSM_AT,
    docs: [
      sourceRef(
        "Mento Broker contract (pinned)",
        "https://github.com/mento-protocol/mento-core/blob/07ecf3df5650a33ea6957f1ad2966e02c5082253/contracts/swap/Broker.sol",
        ["route", "access", "settlement"],
      ),
      sourceRefRouteCapacityFees(
        "Mento BiPoolManager contract (pinned)",
        "https://github.com/mento-protocol/mento-core/blob/07ecf3df5650a33ea6957f1ad2966e02c5082253/contracts/swap/BiPoolManager.sol",
      ),
      sourceRef("Mento stable assets on Celo", "https://docs.mento.org/mento-v3/other/getting-mento-stables/on-celo", [
        "route",
        "access",
      ]),
    ],
  },
  "dllr-sovryn": {
    ...basketRedeemBase,
    routeStatus: "suspended",
    routeSuspension: {
      routeId: "redemption:dllr-sovryn:basket-redeem",
      channel: "Mynt DLLR-to-DOC and DLLR-to-ZUSD conversion",
      suspendedAt: "2026-11-07",
      reviewedAt: "2026-11-12",
      reviewer: "Codex lifecycle proposal 2026-11-12",
      reason: "The Zero emergency halt makes Mynt's shared basket checks revert for both selected bAssets. Pinned Rootstock calls on November 12 still reject both conversions; ordinary DLLR transfers are separate. Restoration requires reviewed code, reconciled balances and authorized recovery, not merely an unpaused Mynt flag.",
      sources: [{
        url: "https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611",
        quote: "Minting and redemption against DOC and ZUSD were effectively stopped",
      }],
    },
    reviewedAt: "2026-10-05",
    outputAssetType: "stable-single",
    capacityModel: { kind: "reserve-sync-metadata" },
    unresolvedOutputAssetKeys: ["asset:zusd", "doc-money-on-chain"],
    unresolvedOutputDisposition: "reviewed-external",
    costModel: documentedVariableFee("Historical Mynt terms allow optional redemption fees. If redemptions resume, the cost will depend on the asset chosen, the amount and gas.", "formula"),
    docs: [
      sourceRef("Sovryn mitigation and recovery manifest (November 9; published November 10)", "https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611", ["route"]),
      sourceRef("Mynt selected bAsset redemption", "https://build.sovryn.com/builder-portal/smart-contracts/mynt", ["route", "fees", "settlement"]),
      sourceRefRouteCapacityAccess("Sovryn Dollar", "https://sovryn.com/sovryn-dollar"),
      sourceRef("Launching the Sovryn Dollar", "https://sovryn.com/all-things-sovryn/launching-the-sovryn-dollar", [
        "route",
        "settlement",
      ]),
      sourceRef("Mynt reserve contract", "https://rootstock.blockscout.com/address/0x5f777270259e32f79589fe82269db6209f7b7582", ["route", "capacity", "fees", "settlement"]),
    ],
  },
  "xusd-babelfish": {
    ...basketRedeemBase,
    routeStatus: "suspended",
    routeSuspension: {
      routeId: "redemption:xusd-babelfish:basket-redeem",
      channel: "BabelFish XUSD basket mint/redemption conversion",
      suspendedAt: "2026-11-04",
      reviewedAt: "2026-11-12",
      reviewer: "Codex lifecycle proposal 2026-11-12",
      reason: "BabelFish's November 4 ownership stop removed the converter's XUSD mint/burn authority. At Rootstock block 9405952 on November 12, the owner is still the containment multisig and a funded holder's 0.0001 XUSD-to-DOC call reverts with caller is not the owner. Basket holdings and ordinary transfers do not establish executable redemption; the recovery manifest retains the stop and sets no reopening date.",
      sources: [{
        url: "https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611",
        quote: "Babelfish minting and redemptions were stopped.",
      }],
    },
    ...documentedBoundSupplyFull(REVIEWED_YIELD_COVERAGE_WAVE_AT),
    outputAssetType: "stable-basket",
    outputAssets: ["dllr-sovryn", "doc-money-on-chain", "usdt-tether", "usdc-circle", "dai-makerdao"],
    costModel: documentedVariableFee(
      "BabelFish uses basket-balancing withdrawal fees rather than one fixed public redemption fee", "documented-variable",
    ),
    v9RouteCostTerms: {
      feeBpsMax: 1_000,
      publishedFeeSchedule: {
        reviewedAt: "2026-10-10",
        reviewer: "Sol curation campaign 2026-10-11 (K4ExitTermsModel)",
        docs: [sourceRefFull("BabelFish published balancing-curve maximum penalty", "https://babelfish.gitbook.io/the-babelfish-gitbook/getting-started/balancing-curves.md")],
        rationale: "Published Balancing Curves Parameters cap the withdrawal penalty at 10%. Use the maximum, not a sampled basket imbalance or a zero-reward branch. This is a conservative protocol deduction bound above the 200-bps request budget, not an exact execution quote or a gas-cost guarantee.",
      },
    },
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    docs: [
      sourceRefFull("BabelFish", "https://babelfish.money/"),
      sourceRef("Sovryn mitigation and recovery manifest (November 9; published November 10)", "https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611", ["route"]),
    ],
  },
  "eur0-usual": {
    ...basketRedeemBase,
    ...documentedBoundSupplyFull(REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT),
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    outputAssetType: "mixed-collateral",
    outputAssets: ["asset:eutbl"],
    costModel: fixedFee(
      3,
      "Usual documents a 3 bps fee for the permissioned direct EUR0 redemption into euTBL",
    ),
    docs: [
      sourceRefRouteCapacityAccess("Usual EUR0 docs", "https://tech.usual.money/overview/features/eur0"),
      sourceRef("Usual EUR0 contract docs", "https://tech.usual.money/smart-contracts/token-contracts/eur0", [
        "route",
        "access",
      ]),
      sourceRef("Usual EUR0 product docs", "https://docs.usual.money/usual-products/usd0-stablecoin/eur0-stablecoin", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
    ],
  },
  "gho-aave": {
    ...psmSwapBase,
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      15,
      "Pharos shows the highest current buy fee among the Ethereum GHO Stability Modules it tracks. When current fees are unavailable, Pharos uses a 15 bps estimate.",
    ),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Aave Stability Module", "https://aave.com/help/gho-stablecoin/stability-module", ["route", "fees"]),
    ],
  },
  "usdd-tron-dao-reserve": {
    ...psmSwapBase,
    outputAssets: ["usdt-tether"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.05, confidence: "documented-bound" },
    costModel: fixedFee(
      0,
      "USDD docs describe 1:1 PSM conversions between USDD and USDT/USDC, and the deployed Tron USDT PSM's `tout()` reads 0 bps on-chain",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRefRouteCapacityFees("USDD documentation", "https://docs.usdd.io"),
      sourceRef("USDD website", "https://usdd.io/", ["capacity"]),
    ],
  },
  "hollar-hydrated": {
    ...psmSwapBase,
    unresolvedOutputAssetKeys: ["asset:ausdt", "asset:ausdc", "asset:ausdt-wormhole", "asset:ausdc-wormhole"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "unquantified" },
    costModel: documentedVariableFee(
      "Hydration's HSM deducts no fee from a sale: it pays the stableswap-pool cost of the HOLLAR raised by the per-collateral buy_back_fee (0.01% on all four collaterals at block 18,447,755) and rejects prices above 0.998 of peg, so a seller receives about the pool price and at most 0.998 per HOLLAR", "undisclosed-reviewed",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRefRouteCapacityAccess("Hydration HOLLAR", "https://docs.hydration.net/products/hollar/"),
      sourceRefRouteCapacity("Hydration HOLLAR quick start", "https://docs.hydration.net/quick_start/hollar/"),
      sourceRef(
        "Hydration HSM pallet types",
        "https://raw.githubusercontent.com/galacticcouncil/hydration-node/master/pallets/hsm/src/types.rs",
        ["fees", "capacity"],
      ),
      sourceRef(
        "Hydration HSM pallet",
        "https://raw.githubusercontent.com/galacticcouncil/hydration-node/master/pallets/hsm/src/lib.rs",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRefRouteCapacity(
        "Hydration referendum 367: consolidate HSM collateral",
        "https://hydration.subsquare.io/referenda/367",
      ),
      sourceRefRouteCapacity(
        "Hydration referendum 465: Wormhole aUSDT and aUSDC as HSM collateral",
        "https://hydration.subsquare.io/referenda/465",
      ),
    ],
  },
  "usdh-hubble": {
    ...psmSwapBase,
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.89, confidence: "heuristic", basis: "psm-balance-share" },
    costModel: fixedFee(
      50,
      "Hubble's Peg Stability Module documentation lists 50 bps (0.5%) for depositing USDH to redeem another stablecoin, against 0 bps to mint",
    ),
    routeStatus: "open",
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef(
        "Hubble Peg Stability Module",
        "https://web.archive.org/web/20260611231308/https://docs.hubbleprotocol.io/faq/usdh-peg-stability/peg-stability-module",
        ["route", "fees", "settlement"],
      ),
      sourceRefRouteCapacity("Why use Hubble", "https://web.archive.org/web/20260718165033/https://docs.hubbleprotocol.io/why-use-hubble"),
      sourceRef("Hubble technical resources", "https://web.archive.org/web/20260810142514/https://docs.hubbleprotocol.io/resources/technical-resources", [
        "route",
      ]),
    ],
  },
  "dola-inverse-finance": {
    ...psmSwapBase,
    outputAssets: ["usds-sky"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      20,
      "Inverse FiRM docs list a 20 bps DOLA -> USDS exit fee, and the deployed PSM's `sellFeeBps()` reads 20 on-chain",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRefRouteCapacityFees(
        "Inverse Peg Stability Module",
        "https://docs.inverse.finance/inverse-finance/inverse-finance/products/peg-stability-module",
      ),
      sourceRef("Inverse Finance transparency", "https://www.inverse.finance/transparency", ["capacity"]),
    ],
  },
  "buck-bucket-protocol": {
    ...psmSwapBase,
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    capacityModel: { kind: "unquantified" },
    costModel: documentedVariableFee(
      "The V1 Reservoirs charge 30 bps for BUCK to USDC and 100 bps for BUCK to USDT on chain (Sui checkpoint 358874000), but held almost none of either asset at that read. The alternative path migrates BUCK to USDB with no protocol fee, then pays the USDB PSM out fee, 50 bps on chain while the docs state 30 bps.",
      "documented-variable",
    ),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Bucket legacy BUCK migration and fee-free 1:1 USDB conversion", "https://docs.bucketprotocol.io/user-guides/bucket-upgrade-and-migration.md", ["route", "fees"]),
      sourceRef("Bucket USDB PSM tariff and output scope", "https://docs.bucketprotocol.io/mechanism/usdb-peg.md", ["route", "fees"]),
    ],
  },
  "lisusd-lista": {
    ...psmSwapBase,
    outputAssetType: "stable-single",
    outputAssets: ["usdt-tether"],
    capacityModel: { kind: "supply-ratio", ratio: 0.03, dailyLimitUsd: 500_000, confidence: "documented-bound" },
    costModel: fixedFee(
      200,
      "Lista PSM charges a 2% fee on lisUSD to USDT conversions, with a 500,000 lisUSD daily redemption limit",
    ),
    reviewedAt: "2026-12-23",
    docs: [
      sourceRefRouteCapacityFees("Lista docs", "https://docs.bsc.lista.org"),
      sourceRef("Lista website", "https://lista.org/", ["route"]),
    ],
  },
  "dusd-alto": {
    ...psmSwapBase,
    outputAssets: ["frxusd-frax"],
    capacityModel: { kind: "fixed-usd", amountUsd: 4_197, confidence: "documented-bound" },
    reviewedAt: "2026-12-22",
    costModel: fixedFee(
      5,
      "Buying frxUSD with DUSD through Alto's Advanced Permissions frxUSD USM costs 0.05% by default, read on chain at Ethereum block 26689456",
    ),
    docs: [
      sourceRefRouteCapacityFees(
        "Alto Advanced Permissions frxUSD USM",
        "https://etherscan.io/address/0xeb7518311543fb6152f31f3c5075cfcb835c95c7#readContract",
      ),
      sourceRef(
        "Alto mainnet deployment record",
        "https://github.com/altomoney/security-review-engagements/blob/main/deployments/mainnet.md",
        ["route"],
      ),
    ],
  },
  "eusd-electronic-usd": {
    ...basketRedeemBase,
    ...reviewedBasketRedemptionSupplyFull,
    capacityModel: { kind: "reserve-sync-metadata" },
    outputAssets: ["usdc-circle", "usdt-tether", "gtusdcp-gauntlet", "senpyusdmain-sentora"],
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    costModel: fixedFee(
      0,
      "eUSD is a Reserve Yield DTF (RToken). Its redeem function takes no fee and pays the pro-rata share of the current basket, so redemption costs 0 bps",
    ),
    docs: [
      sourceRef(
        "Reserve Yield DTF minting & redeeming",
        "https://docs.reserve.org/core-components/yield-dtfs/minting-and-redeeming",
        ["route", "access"],
      ),
      sourceRef(
        "Verified RTokenP1 source",
        "https://sourcify.dev/server/v2/contract/1/0x258ce833cf9ad19208372763a00aa1565dd40b3c?fields=sources",
        ["route", "capacity", "fees"],
      ),
      sourceRef(
        "Reserve Electronic USD overview",
        "https://app.reserve.org/ethereum/token/0xa0d69e286b938e21cbf7e51d71f6a4c8918f482f/overview",
        ["capacity"],
      ),
    ],
  },
  "xmd-metal-dollar": {
    ...basketRedeemBase,
    ...documentedBoundSupplyFull(REVIEWED_FOLLOWUP_REMEDIATION_AT),
    unresolvedOutputAssetKeys: [
      "asset:xpr-network:xtokens:XUSDC",
      "asset:xpr-network:xtokens:XPYUSD",
      "asset:xpr-network:xtokens:XPAX",
      "asset:xpr-network:mpd.token:MPD",
    ],
    unresolvedOutputDisposition: "reviewed-external",
    reviewedAt: "2026-12-22",
    accessModel: "permissionless-onchain",
    outputAssetType: "stable-basket",
    costModel: fixedFee(
      0,
      "XPR Network treasury: zero mint and redemption fee, 1:1. The smaller Ethereum treasury charges a flat 1 XMD mint fee and a flat 1 token redemption fee and prices each asset at its Chainlink feed.",
    ),
    holderEligibility: "any-holder",
    routeExitCorrelation: "same-stablecoin-pool-backing",
    docs: [
      sourceRefRouteCapacityAccess("Metal Dollar product page", "https://www.metallicus.com/metal-dollar"),
      sourceRef(
        "XPR Network XMD redeem guide",
        "https://help.xprnetwork.org/hc/en-us/articles/11560190160151-How-do-I-redeem-Metal-Dollar-XMD",
        ["route", "fees", "access", "settlement"],
      ),
      sourceRefRouteCapacity("Metal Dollar site", "https://metaldollar.com/"),
    ],
  },
  "iusd-indigo-protocol": {
    ...psmSwapBase,
    settlementModel: "immediate",
    outputAssetType: "stable-basket",
    unresolvedOutputAssetKeys: ["usdc-circle", "usdrf-realfi"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "supply-ratio", ratio: 0.4240, confidence: "heuristic", basis: "psm-balance-share" },
    costModel: fixedFee(50, "Both enabled iUSD pools reported a 0.5% redemption fee on 2026-12-18. The fee manager can change it."),
    routeExitCorrelation: "same-protocol-liquidity",
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Indigo redemptions", "https://docs.indigoprotocol.io/readme/redemptions", [
        "route",
        "access",
        "settlement",
        "fees",
      ]),
      sourceRef("Indigo v3 overview", "https://docs.indigoprotocol.io/readme/indigo-protocol-v3.md", ["route", "access"]),
      sourceRef(
        "Indigo governance proposal on RMR/redemption",
        "https://forum.indigoprotocol.io/t/proposal-for-adjusting-rmr-and-enable-redemption-for-iusd/13967",
        ["route", "fees"],
      ),
      sourceRef("Current Indigo protocol parameters API", "https://analytics.indigoprotocol.io/api/v3/protocol-params", ["access"]),
      sourceRefRouteCapacityFees("Current Indigo assets API", "https://analytics.indigoprotocol.io/api/v3/assets"),
      sourceRef("Current Indigo asset analytics API", "https://analytics.indigoprotocol.io/api/v3/analytics/assets", ["capacity"]),
      sourceRef("Current Indigo swap application", "https://app.indigoprotocol.io/", ["route", "access", "fees"]),
      sourceRef(
        "Circle xReserve supported chains",
        "https://developers.circle.com/xreserve/references/supported-blockchains-and-domains",
        ["route", "settlement"],
      ),
    ],
  },
  "swanusd-swan": {
    ...psmSwapBase,
    outputAssets: ["usds-sky"],
    // Capacity comes from the same-run monolith-lender reserve read, not from
    // supply: the PSM sell is paid out of the Lender's freePsmAssets accounting.
    capacityModel: {
      kind: "reserve-sync-metadata",
      basis: "live-direct-telemetry",
      requiredOutputAssetKeys: ["usds-sky"],
    },
    costModel: fixedFee(
      0,
      "Monolith charges no fee to sell through its peg stability module. Network gas and share rounding in the sUSDS withdrawal are separate.",
    ),
    reviewedAt: "2026-10-29",
    docs: [
      sourceRefFull("Monolith Peg Stability Module", "https://docs.monolith.market/protocol/peg-stability-module"),
      sourceRefFull(
        "Verified Monolith Lender sell() source (Sourcify exact match)",
        "https://sourcify.dev/server/v2/contract/1/0x4ed5c72816abc1b67ac31ddabe31cff4a8c56a15?fields=sources",
      ),
      sourceRef("Monolith redemptions (second holder rail)", "https://docs.monolith.market/protocol/redemptions", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
    ],
  },
  "invusd-inverse-finance": {
    ...psmSwapBase,
    outputAssets: ["usds-sky"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      basis: "live-direct-telemetry",
      requiredOutputAssetKeys: ["usds-sky"],
    },
    costModel: fixedFee(
      0,
      "Monolith charges no fee to sell through its peg stability module. Network gas and share rounding in the sUSDS withdrawal are separate.",
    ),
    reviewedAt: "2026-11-27",
    docs: [
      sourceRefFull("Monolith Peg Stability Module", "https://docs.monolith.market/protocol/peg-stability-module"),
      sourceRefFull(
        "Verified invUSD Monolith V1 Lender sell() source (Sourcify exact match)",
        "https://sourcify.dev/server/v2/contract/1/0xf8b349da9244253288f6853835e6582955fd49c9?fields=sources",
      ),
      sourceRef("Monolith redemptions (second holder rail)", "https://docs.monolith.market/protocol/redemptions", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
    ],
  },
};

const FINALIZED_PSM_AND_BASKET_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  defineRecordEntries(RAW_PSM_AND_BASKET_BACKSTOP_CONFIGS),
  [
    { stablecoinIds: ["dai-makerdao", "usds-sky"], reviewedAt: REVIEWED_REMEDIATION_AT },
  ],
);

export const PSM_AND_BASKET_BACKSTOP_ENTRIES = FINALIZED_PSM_AND_BASKET_BACKSTOP_REGISTRY.entries;
