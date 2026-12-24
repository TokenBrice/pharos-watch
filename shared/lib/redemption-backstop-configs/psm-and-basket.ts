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
      "Ondo documents gross 1:1 USDon/USDC swaps for separately whitelisted callers, subject to opposite-token inventory. The verified USDonManager delegates redemption to BaseRWAManager, including the configured redemption-fee module and user-specific registry/router checks. USDonManager currently charges no redemption fee: its OndoFees module (0xE1cb24077d77d2fE763fCAC63e5653D97dc8D20C) sets the USDon default to 0 flat and 0 bps with no user-specific fee configured. Ondo can change it, and gas is separate.",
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
    notes: [
      "Corrected 2026-10-20: the configured channel is an inventory-dependent, separately whitelisted on-chain USDon-to-USDC swap, not fiat USD redemption. The earlier full-supply documented-bound model was unsupported by the cited platform backing and stock-redemption disclosures and is withdrawn; neither full-supply eventual capacity nor a replenishment completion guarantee is inferred.",
      "Capacity is the USDC that Ondo's token router reports as available for USDon redemptions: 23,334,465.58 USDC at Ethereum block 26700196 (2026-12-24), against 32,828,952.94 USDon on Ethereum. It is the lesser of balance and allowance at a wallet Ondo controls, so Ondo can withdraw it at any time.",
    ],
  },
  "usdxl-last": {
    ...psmSwapBase,
    reviewedAt: "2026-12-18",
    capacityModel: { kind: "unquantified" },
    holderEligibility: "any-holder",
    outputAssets: ["usdt-tether"],
    costModel: documentedVariableFee(
      "GSM buyAsset charges getBuyFee through the mutable fee strategy; no binding all-in numeric maximum is established. Gas is separate.",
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
    notes: [
      "At HyperEVM block 54244629 (2026-12-18T16:49:09Z, 0x68a1c5675e695fb7327bc8ec255e5016260d8932dd2a39f062a8d1e740a4c1b2), the proxy implementation, USDXL and USDt0 matched. canSwap was true, frozen and seized were false. getAvailableUnderlying returned 56,927.571252 USDt0 and getGhoAmountForBuyAsset quoted 1,010 USDXL for 1,000 USDt0. This snapshot proves neither a standing limit nor execution after fees and gas.",
      "Sol curation campaign 2026-10-11 (G58EUROT), reviewed 2026-10-11T08:41:59Z. HyperEVM USDXL 0xca79db4b49f608ef54a5cb813fbed3a6387bc645 is redeemed through GSM proxy 0xcb17105f6a7a75d1f1c91317a4621d9aaafe96fd into USDt0 0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb (tracked as usdt-tether). No HyperCore-to-HyperEVM conversion or whole-deployment availability is certified.",
      "Exact implementation 0xdc6ed7834f8693fc2691e1b70ea0ccec557c8f26 exposes inherited permissionless buyAsset(minAmount, receiver): approve USDXL, transferFrom the holder, burn gross USDXL and transfer underlying in the same transaction. notFrozen/notSeized and available liquidity/current exposure constrain execution; a revert is not evidence of whole-asset exhaustion. The separate buyHyAsset output is a lending receipt and is not included in this route.",
      "Observed 2026-10-11T08:41:02.546Z at block 48242188, hash 0xc62a075168a1e32283bf5179255452cc1d2936d058c3f6cb896859e00c77c96f, timestamp 2026-10-11T08:40:05Z: EIP-1967 implementation, USDXL_TOKEN and UNDERLYING_ASSET match the exact identities; getIsFrozen and getIsSeized return false. These snapshots are not a permanent open-state guarantee or exact-request execution certificate.",
      "The live app advertises Burn USDXL to redeem USDT0, subject to available liquidity. The agent-reference bundle still says direct redemptions are not currently enabled; verified exact implementation, pinned identities and displayed Buy Asset transactions corroborate the current route without inventing its launch date. No supply-full bound, static sampled capacity, zero fee, fee maximum or end-to-end cross-chain settlement bound is authored.",
      "Admin powers read 2026-12-23 at HyperEVM block 54653564: the 2-of-3 Safe 0xc2b3075fb1ac9f5ecc1e2c07da8bccc43e7083fb holds the GSM default admin role, which can transfer any token the module holds, including the hyUSDT0 receipts that back redemptions, with no timelock. EOA 0x096f03ae4c33e9c9c0ec0dcba29645382c38896b holds CONFIGURATOR_ROLE and can replace the fee strategy and set the exposure cap.",
    ],
  },
  "cusd-cap": {
    ...basketRedeemBase,
    ...reviewedBasketRedemptionSupplyFull,
    outputAssets: ["usdc-circle"],
    reviewedAt: "2026-11-23",
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: documentedVariableFee(
      "The cUSD vault's inherited Minter sets a flat on-chain redeem fee, queryable via getRedeemFee() (currently 0 ray / 0 bps; whitelisted users pay 0%); dynamic mint/burn fees do not apply to proportional redemption beyond this flat fee",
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
    notes: [
      "Cap docs describe cUSD as always redeemable against the underlying reserve basket, with dynamic interest rates preventing full utilization so withdrawals remain atomic",
      "At Ethereum block 26481069 (2026-11-23T23:17:35Z; hash 0x3b55da302cb4986b9fc9d5915a9033434709f06086a050f4c5ebddb66abd2386), the cUSD vault assets() list contained only USDC (0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48); WTGXX (0x434558cb1ebe9950e8a66f1ef8a15a473dce7d8c) is no longer in assets() and reads totalSupplies=0, availableBalance=0. USDC reads totalSupplies=54,106,132.708337, totalBorrows=46,862,291.661367, availableBalance=7,243,841.046970, paused()=false, getRedeemFee()=0.",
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
    notes: [
      "Modeled against Basket Mode because the stress-state redemption path turns exits into proportional basket withdrawals when collateral becomes unstable",
      "Capacity became live-direct 2026-08-12: the gated probe enumerates the HoneyFactory's registered assets and their collateral vaults, verifying the factory's own `honey()` resolves to the tracked token before reading vault holdings, so the documented full-supply model is replaced by what the vaults actually hold.",
      "The documented asset-specific fee schedule above is now bounded by live telemetry as well: the probe reads each asset's `redeemRates()` and takes the least favourable as the route's max fee.",
      "Verified at Berachain block 24750999: `honey()` resolved to the tracked token, `isBasketModeEnabled()` was false for both mint and redeem, all four registered assets read `isPegged()` true, and the vaults held 7,831,557.70 against a HONEY supply of 7,831,365.98. Live `redeemRates()` were 0 bps on USDC.e, BYUSD and USD₮0 and exactly 5 bps on USDe.",
    ],
  },
  "dai-makerdao": {
    ...psmSwapBase,
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.33, basis: "psm-balance-share" },
    costModel: fixedFee(0, "LitePSM docs show fees are not activated for DAI <-> USDC"),
    notes: [
      "Fresh Sky reserve telemetry uses current PSM USDC balance as immediate capacity; fallback retains the reviewed 33% heuristic when live metadata is unavailable",
    ],
  },
  "usds-sky": {
    ...psmSwapBase,
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.33, basis: "psm-balance-share" },
    costModel: fixedFee(
      0,
      "USDS uses the LitePSMWrapper-USDS-USDC route, and Sky docs show LitePSM fees are not activated for the underlying DAI <-> USDC leg",
    ),
    notes: [
      "Fresh Sky reserve telemetry uses current PSM USDC balance as immediate capacity; fallback retains the reviewed 33% heuristic when live metadata is unavailable",
      "USDS <-> USDC routes through LitePSMWrapper-USDS-USDC and the fee-free DAI <-> USDS converter, so it shares the same LitePSM liquidity path as DAI",
    ],
  },
  "xofm-mento": {
    ...psmSwapBase,
    outputAssets: ["cusd-celo"],
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    costModel: documentedVariableFee(
      "The Mento Broker/BiPoolManager records the XOFm/USDm pool spread on-chain; live telemetry supplies the current per-pool spread.",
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
    notes: [
      "XOFm's legacy Mento Broker route is a permissionless atomic XOFm -> USDm swap, rather than the CDP collateral-redemption route used by Mento's CDP-backed FX assets.",
      "Fresh Mento telemetry enumerates the XOFm/USDm BiPoolManager exchange on Celo each run and bounds live direct capacity by the Broker trading limits, breaker and oracle state and an executable quote; the adapter fails closed if any of these reads fail.",
      "USDm is tracked as cusd-celo, so the direct Broker output is a scoreable stablecoin output without asserting a fiat or reserve-basket redemption.",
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
    costModel: documentedVariableFee("Historical Mynt terms permit optional redemption fees; after recovery, evaluate the selected bAsset fee and gas at the actual notional", "formula"),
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
    notes: [
      "Mynt was designed to convert DLLR 1:1 into holder-selected DOC or ZUSD, not a proportional basket. Both conversions are stopped by the ZUSD halt; DOC is not a currently working alternative. Output identities are retained for diagnosis, without payout weights or executable capacity.",
      "Re-reviewed November 12 at Rootstock block 9406049: both redeem(1 DLLR) calls revert with Zero: emergency shutdown. Fresh successful funded requests, restored implementation and reconciled reserve/output valuation are required before reopening this channel; raw DOC backing alone cannot prove it works.",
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
    notes: [
      "BabelFish basket conversion is suspended independently of the Sovryn AMM delisting. Historical output and fee terms remain documented, but the ownership stop withholds this channel's immediate, eventual and scoring capacity. Reserve reads do not establish a working exit or whole-asset exhaustion.",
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
    notes: [
      "Modeled as the Usual dApp basket redemption route into eligible euro-denominated RWA collateral, primarily Spiko EUTBL, rather than a direct fiat EUR issuer rail.",
      "Output declared 2026-07-19: the Usual EUR0 product docs state redemption burns EUR0 to receive euTBL (Spiko EU T-Bills MMF) at par on the permissioned route, and the tech docs list EUTBL by Spiko as the sole EUR0 collateral entry; the permissionless Swapper Engine leg settles in EURC subject to liquidity and is not the modeled route.",
      "Fee bound declared 2026-08-24 from the Usual EUR0 page updated 2026-02-16: the modeled permissioned direct route burns EUR0 for euTBL at par minus 3 bps. The separate permissionless EURC route can queue for T+1 to T+5 when buffers are empty and is not used for this cost bound.",
      "Source-scoped correction, verified 2026-10-20: the modeled direct euTBL path is restricted to Spiko Permission Manager allowlisted addresses and requires KYC/KYB. It must not inherit permissionless basket access from the separate EURC Swapper Engine path. Original output, fee and capacity review starts remain unchanged; no new capacity or settlement bound is asserted.",
    ],
  },
  "gho-aave": {
    ...psmSwapBase,
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      15,
      "Fresh live mainnet GSM telemetry uses the current worst tracked buy fee; the reviewed fallback bound is 15 bps when telemetry is unavailable",
    ),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Aave Stability Module", "https://aave.com/help/gho-stablecoin/stability-module", ["route", "fees"]),
    ],
    notes: [
      "Immediate capacity is sourced from live tracked mainnet GSM backing and excludes frozen or seized modules at runtime",
      "When reserve sync is degraded only because residual GHO issuance remains outside configured GSM modules, redemption still uses the tracked swappable GSM backing as a conservative live lower bound instead of dropping the route entirely",
      "The mainnet modules pay out Aave wrapper shares (waEthUSDC and waEthUSDT). Turning them into USDC or USDT takes a second withdrawal that depends on available Aave liquidity. At Ethereum block 26692367 (2026-12-23) that liquidity covered the full wrapper balance of both modules.",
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
    notes: [
      "Fresh live telemetry reads the Tron PSM GemJoin's current USDT balance as the direct redeemable bound, after confirming the module's identity wiring and that buying is enabled",
      "The reviewed 5% bound is retained only as the fallback when that live read is unavailable; it matches the Tron USDT PSM balance as a share of supply at the 2026-12-22 read and does not claim the full collateralized USDD system is instantly redeemable through the PSM",
      "Capacity counts only the Tron PSM; separate zero-fee USDT PSMs on Ethereum and BNB Chain are not included.",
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
    notes: [
      "The modeled route is the Hollar Stability Mechanism's `sell` extrinsic, which is a holder-facing PSM swap rather than CDP repayment: the pallet takes any signed origin, burns the received HOLLAR, and pays the seller the configured collateral asset atomically.",
      "Capacity is conditional by design. The pallet limits each block's buybacks to a small share of the pool imbalance, rejects prices above a maximum coefficient, and can pay only from the collateral the HSM holds. At Hydration block 18,447,755 (2026-12-22) it held about 13,600 USD of aUSDT and aUSDC; sampled balances ranged from about 7,000 to 677,000 between September 30 and that date. Capacity is therefore left unquantified until a live read exists.",
      "Output is one configured collateral asset per sale, not a basket. HSM collateral is aUSDT and aUSDC in both their Polkadot and Wormhole versions (four assets; the Wormhole pair was added by referendum 465 in November 2026). None has a tracked Pharos stablecoin id.",
      "No fee bound is declared because the cost to a seller is the pool discount to par, at least 0.2% under the current 0.998 price limit and with no documented maximum. Governance can change these settings, and Pharos has no Hydration adapter to read them each run.",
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
    notes: [
      "Configured 2026-08-12 as the documented PSM rail rather than CDP repayment: Hubble states USDH now maintains its peg primarily via the Peg Stability Module, which allows zero-slippage swaps between USDH and USDC, so the exit is available to holders who never opened a vault.",
      "Route status is open. The PSM reserve account 7AvwRQhSKtUUbEcP4eqYZbbKWgYyygehAqEp68nnc747 records the USDC deposit and a 50 bps burn fee, GlobalConfig 8HuhMF7ppoYdPD9fAdn9d9ZU1rL4ipty6CJEcZ5F17o1 has blockPsmBurn false, and holder redemptions were executing on December 22, 2026. CDP vault redemption is separately switched off (blockRedeem true).",
      "The ratio reflects the PSM withdrawal cap of 1,000,000 USDC per 8 hours, which was below the 1,053,490 USDC held in the module on December 22, 2026. It does not claim the overcollateralized vaults are redeemable through the module.",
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
    notes: [
      "Modeled against the USDS PSM rail rather than full-system FiRM debt unwinds; the route never claimed that full DOLA supply is instantly redeemable",
      "Capacity correction 2026-08-12, re-pinned 2026-10-29: the prior reviewed 8% PSM-share bound was stale and is removed. Two deployments exist. The original PSM 0x4dfd662622d766304cb539e66f893c4defa19398 (deployed 2025-08-10) was drained on 2025-12-10 — at block 25736814 it read `supply() = 0` and `getTotalReserves() = 0` with zero balances of both tokens — and is historical. The canonical PSM 0x1d02f2841afa3cc20435a8c804c24deac5f30dfa has been live since proposal 343 executed 2025-12-20 (block 24051640; the PSM Fed 0x67fc21332d24fc5250a3b7fc988191ad7f38f9cc `psm()` points to it); at Ethereum block 26296822 it read `supply() = 0`, `getTotalReserves() = 0` and `sellFeeBps() = 20` while holding 200,000 DOLA of buy inventory. `sell()` reverts at any size while `supply() = 0`, so sell capacity arises only from prior USDS -> DOLA buys.",
      "Capacity is therefore live-only. Fresh telemetry reads the PSM's current reserves as the direct redeemable bound, and when that read is unavailable the route is left unrated rather than falling back to the phantom static share the empty contract cannot honor.",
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
    notes: [
      "Reviewed 2026-12-22: at Sui checkpoint 358874000 the V1 Reservoirs that pay USDC and USDT for BUCK held 0.000581 USDC and 0.036843 USDT, so this route had no usable payout balance. The remaining stablecoin path is the fee-free 1:1 migration to USDB followed by the USDB PSM, which then held 2,421.44 USDC and 33,989.20 USDSUI. Those are USDB balances, not dedicated BUCK payout capacity.",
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
    notes: [
      "Docs also publish a 500,000 lisUSD daily redemption limit for PSM exits",
      "Reviewed 2026-12-23: the USDT PSM vault held 1,671,326 USDT at BSC block 140926358, about 3% of supply; the balance has ranged from about 0.6M to 2.1M USDT on sampled dates in 2026.",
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
    notes: [
      "Anyone can buy frxUSD with DUSD through this module, while minting through it is permissioned. Capacity is the frxUSD it held at Ethereum block 26689456 (2026-12-22). The public USDC PSM was closed on 2026-05-18.",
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
    notes: [
      "Redemption requires receiving the underlying basket composition rather than selecting a single stablecoin output",
      "eUSD is a Reserve Yield DTF (RToken). Its redeem function takes no fee and pays the pro-rata share of the current basket, so the reviewed ceiling is 0 bps.",
      "Capacity became live-only 2026-08-12, matching the USD3 treatment: the route migrated to the Reserve DTF adapter, which reads the RToken's own `redemptionAvailable()` throttle each run as the direct redeemable bound, so the prior documented-bound full-supply model is removed with no fallback. The throttle refills over time and shrinks as it is drawn down, so no static supply figure represents it and an unavailable read leaves the route unrated rather than restoring full supply.",
      "Verified at Ethereum block 25737172: `redemptionAvailable()` returned exactly 5,000,000.00 against a supply of 22,834,920.56, and the basket handler reached through the RToken's own `main()` reported status SOUND (0). The throttle is therefore binding at roughly 22% of supply, which is what the full-supply model had been overstating.",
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
    notes: [
      "XPR Network mint and redeem are open on chain: accounts without any KYC record redeem through xmd.treasury. Ethereum redeem is open to any non-frozen address while unpaused.",
      "Pharos reads XMD's supply and treasury balances on XPR Network, but not how much the treasury can redeem at once. This route therefore counts the full supply as redeemable over time and leaves the immediate amount unknown.",
      "Source-scoped correction. The direct XMD redemption is an XPR Network treasury exchange into one selected basket token, including local xtokens XUSDC, XPYUSD or XPAX representations. These are not canonical Circle USDC, Paxos PYUSD or USDP. The reviewed guide does not establish a composed bridge withdrawal into those canonical assets, and current reserve research does not verify the wrapper escrow. Preserve the original documented route provenance; keep the complete selected-output candidate set diagnostic without basket weights, combined capacity or canonical-parent valuation.",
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
    notes: [
      "On 2026-12-18 the Indigo assets API listed two iUSD stablePools, both redemption-enabled at 1:1 before fees. USDCx is 1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378 and RealFi USDrf (on-chain name USDr) is 7d9e4a0ee1a3f5d5ff8159ea91a83310cf2795ee7a87170c7aea05ae.55534472. USDM was absent.",
      "The holder selects one pool. Keep the candidates diagnostic until a same-run observer binds the selected output, liquidity, enablement, fee and valuation. Neither combined capacity nor pro-rata payout is implied.",
      "The capacity ratio is the USDCx and USDrf held in the two PSM pools (539,590) divided by iUSD supply (1,272,488) at Cardano block 14364099 on 2026-12-22. It is a dated inventory observation, not a durable floor. A reusable same-run pool observer is required before capacity-confidence promotion.",
      "PSM swaps are order based: the holder locks iUSD at the order script and a filler executes it in a second transaction, typically within minutes. It is not a single atomic transaction and no completion deadline is guaranteed.",
      "Both observed pools report minRedemptionOrderAmount 10000 in raw API units. This is not evidence of a 10,000-token minimum. The docs describe direction-specific DAO enablement and optional fee management; observed enabled flags and balances are not permanent availability or a canonical-request receipt. Wallet connection remains ordinary onchain access rather than an allowlist.",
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
      "Monolith charges no PSM sell fee: getSellAmountOut() only converts decimals, the PSM page states the sell fee is none, and the Lender exposes no sell-side fee setter. Network gas and ERC-4626 share rounding in the sUSDS withdrawal are separate from that bps schedule.",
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
    notes: [
      "Modeled 2026-10-29 as the Monolith PSM sell rail (Lender.sell) because it is the larger and par-paying of swanUSD's two holder exits: it burns swanUSD and pays the reference asset 1:1, permissionlessly, in one transaction, and it keeps working after the immutability deadline (2030-10-21T15:59:35Z) although the buy path is disabled then. sell() carries no pause, allowlist or sell-fee branch, and the Lender exposes no global pause, so the rail has no configurable off switch. Verified at Ethereum block 26299913 (0x511909c46dc120a98158ce2e4448efcc536f871038d22645ba2ee24e16d0eb13, 2026-10-29T17:31:59Z): psmAsset() is USDS 0xdc035d45d973e3ec169d2276ddab16f1e407384f, tracked as usds-sky, and psmVault() is sUSDS 0xa3931d71877c0e7a3148cb7eb4463524fec27fbd.",
      "Capacity is measured, not pinned or derived from supply. The exact bound is freePsmAssets(), which read 64,205.193253000784236399 USDS at that block (15.28% of the 420,092.200246430984088367 supply), and the monolith-lender reserve adapter now re-reads it with the Lender's debt and supply every run at one pinned block, cross-bounded by the sUSDS maxWithdraw() payout ceiling that sell() actually redeems. The value falls by the requested amount on every sell and refills only through PSM buys, which stop at the deadline, or sUSDS profit recognition, so a pinned snapshot or a supply share would misstate current exit capacity; the live read is the only honest source. A zero read is published as measured zero with a degraded route status instead of an unavailable capacity.",
      "The payout runs through the Lender's sUSDS holding: sell() converts the USDS amount into sUSDS shares and redeems them from the vault, so this exit depends on sUSDS paying USDS in the same transaction and ERC-4626 share rounding can land the received USDS below the nominal 1:1 amount.",
      "The second holder rail is collateral redemption, described here because only one route config per id is allowed. redeem(borrower, amountIn, minAmountOut) burns swanUSD and transfers wstETH at the oracle price minus redeemFeeBps, which read 175 bps at the same block and can be set up to 500 bps before the deadline, against isRedeemable borrowers only. That rail held 4,561.00 swanUSD of free debt across 4 borrowers (1.09% of supply). It reverts when the composite wstETH feed reverts or returns a non-positive price; a feed older than the 30-hour stalenessThreshold does not pause it, it unwinds the price linearly toward zero over the following 24 hours. It is not modeled because it pays volatile collateral and is capped by borrowers' opt-in free debt.",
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
      "Monolith charges no PSM sell fee: getSellAmountOut() only converts decimals, the PSM page states the sell fee is none, and the Lender exposes no sell-side fee setter. Network gas and ERC-4626 share rounding in the sUSDS withdrawal are separate from that bps schedule.",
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
    notes: [
      "Modeled 2026-11-27 as the Monolith PSM sell rail (Lender.sell) because it is the larger and par-paying of invUSD's two holder exits: it burns invUSD and pays USDS 1:1, permissionlessly, in one transaction, and continues working after the 2030-04-23T10:22:47Z immutability deadline although buys stop then. sell() carries no pause, allowlist or sell-fee branch. Verified at Ethereum block 26506036 (2026-11-27T10:46:59Z): psmAsset() is USDS 0xdc035d45d973e3ec169d2276ddab16f1e407384f (usds-sky) and psmVault() is sUSDS 0xa3931d71877c0e7a3148cb7eb4463524fec27fbd.",
      "Capacity is measured live every run by the monolith-lender adapter as the lower of freePsmAssets() (259,316.53 USDS at block 26506036, 48.48% of the 534,884.56 supply) and sUSDS.maxWithdraw(lender) (259,454.11 USDS). A zero balance publishes measured zero with a degraded route status.",
      "The second holder rail is borrower-specific sINV collateral redemption via redeem(borrower, amountIn, minAmountOut) at oracle price minus redeemFeeBps (250 bps at block 26506036, cap 500 bps before deadline), limited to opted-in free debt (2,556.23 invUSD, 0.48% of supply). It is not modeled because it pays volatile sINV and is tiny relative to the PSM leg.",
    ],
  },
  "eusd-own": {
    ...psmSwapBase,
    outputAssets: ["usdg-paxos"],
    capacityModel: { kind: "unquantified" },
    costModel: fixedFee(
      0,
      "EUSDPsm assetConfig(USDG) sets 0 bps mint and redeem fees on Robinhood Chain; separate collateral redemptions charge 100 to 200 bps on EUSDManagers A through D, 0 bps on the legacy eSPY manager and 50 bps on eligible SPY/eUSD LP positions (LP redemption is off on the USDG/frxUSD liquidity manager).",
    ),
    reviewedAt: "2026-11-27",
    docs: [
      sourceRefFull("Own eUSD peg and PSM documentation", "https://docs.own.money/eusd/peg"),
      sourceRef("Own eUSD redemptions documentation", "https://docs.own.money/eusd/redemptions", ["route", "access", "settlement"]),
      sourceRef("Own eUSD risk parameters documentation", "https://docs.own.money/eusd/parameters", ["capacity", "fees"]),
      sourceRefFull("Own EUSDPsm Solidity source", "https://github.com/own-protocol/own-v2/blob/main/src/eusd/EUSDPsm.sol"),
      sourceRef("Own Robinhood Chain deployment record", "https://github.com/own-protocol/own-v2/blob/main/docs/contracts-robinhood.md", ["route", "capacity"]),
    ],
    notes: [
      "At pinned Robinhood Chain block 124275851 (2026-11-27T13:16:48Z), EUSDPsm (0xa24a434b7dae50e24e92b19e0907f8878458ccad) held 65,879.28 USDG against 141,513.73 total eUSD supply (46.55% cover; 1,000,000 eUSD debt ceiling, 0 bps fee, unpauseable redemptions). Because curated-validated lacks live PSM capacity telemetry, capacity remains unquantified.",
      "Beyond PSM capacity, holders can permissionlessly redeem against EUSDManager CDP positions (100 to 200 bps on Managers A through D, no fee on the legacy eSPY manager) and against SPY/eUSD LP positions holding at least 75% SPY (50 bps); redeemMinAssetShareBps is 0 on the USDG/frxUSD liquidity manager, so redemption there reverts.",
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
