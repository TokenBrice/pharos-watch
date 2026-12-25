export type DependencyTargetLifecycle = "active" | "pre-launch" | "quarantined" | "delisted" | "frozen";

export interface DependencyTargetDisposition {
  targetId: string;
  expectedLifecycle: DependencyTargetLifecycle;
  action: "retain-reviewed-link";
  reviewer: string;
  reviewedAt: string;
  sources: Array<{ label: string; url: string }>;
  rationale: string;
}

export interface DependencyAdapterMappingReview {
  adapter: string;
  reviewer: string;
  reviewedAt: string;
  sourceFiles: string[];
  rationale: string;
  /** Retains provenance only while every authored binding is suspended. */
  retainedBinding?: { status: "suspended" | "staged"; reason: string };
}

function adapterReview(
  adapter: string,
  sourceFile: string,
  rationale: string,
  reviewedAt = "2026-07-12",
  reviewer = "Codex dependency mapping review",
): DependencyAdapterMappingReview {
  return {
    adapter,
    reviewer,
    reviewedAt,
    sourceFiles: [sourceFile],
    rationale,
  };
}

/**
 * Reviewed upstreams that are canonical tracked assets but currently cannot
 * contribute their own report-card score. Keep this registry limited to
 * targets observed as unavailable by the dependency coverage audit.
 */
export const DEPENDENCY_TARGET_DISPOSITIONS: readonly DependencyTargetDisposition[] = [
  {
    targetId: "dllr-sovryn",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Sovryn Dollar product page", url: "https://sovryn.com/sovryn-dollar" },
      { label: "Sovryn DLLR Rootstock contract", url: "https://rootstock.blockscout.com/token/0xc1411567d2670e24d9c4daaa7cda95686e1250aa" },
    ],
    rationale:
      "BabelFish XUSD holds a live-measured 41.94% collateral allocation in canonical Sovryn DLLR. DLLR is active and rated (D/41), but its Backing pillar carries cause U bounded uncertainty, making the basket edge basket-bounded-unknown in the 2026-12-07 V9 publication. Retain the verified collateral link with bounded-unknown inheritance.",
  },
  {
    targetId: "dusd-alto",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Alto Foundation homepage", url: "https://altofoundation.org/" },
      { label: "Alto documentation", url: "https://docs.alto.money/" },
    ],
    rationale:
      "Tangent USG holds a curated collateral exposure to canonical Alto DUSD. DUSD is active and rated (B-/66), but its Backing pillar carries cause C disclosure uncertainty, making the basket edge basket-bounded-unknown in the 2026-12-07 V9 publication. Retain the verified collateral link with bounded-unknown inheritance.",
  },
  {
    targetId: "europ-schuman",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Schuman Financial EUROP page", url: "https://schuman.io/europ/" },
      { label: "Schuman EUROP White Paper", url: "https://schuman.io/wp-content/uploads/EUROP-White-Paper.pdf" },
    ],
    rationale:
      "All ten Mento fiat-basket stablecoins (AUDm, BRLm, CADm, EURm, COPm, USDm, GHSm, KESm, XOFm, ZARm) hold a live-measured ~7.12% collateral share in canonical Schuman EUROP. EUROP is active and rated (C+/63), but its Backing pillar carries cause U bounded uncertainty, rendering all ten basket edges basket-bounded-unknown in the 2026-12-07 V9 publication. Retain the verified collateral links with bounded-unknown inheritance.",
  },
  {
    targetId: "mf-one-midas",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Midas mF-ONE product page", url: "https://midas.app/mfone" },
      { label: "Midas protocol documentation", url: "https://docs.midas.app/" },
    ],
    rationale:
      "infiniFi iUSD holds a live-measured 8.19% collateral allocation in canonical Midas mF-ONE. mF-ONE is an active tracked tokenized fund marked NR under Pharos policy (`tokenized-fund-not-graded`); separately, its Backing pillar carries cause C disclosure uncertainty in the 2026-12-07 V9 publication. Retain the verified collateral link with bounded-unknown inheritance.",
  },
  {
    targetId: "mglo-midas-fasanara",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Pharos Yuzu dependency review, 2026-12-19",
    reviewedAt: "2026-12-19",
    sources: [
      { label: "Yuzu deployment balances", url: "https://cache.accountable.capital/dashboard/yuzu" },
      { label: "Midas mGLO", url: "https://midas.app/mglo" },
      { label: "Midas token registry", url: "https://raw.githubusercontent.com/midas-apps/midas-por-v2/main/tokens.json" },
    ],
    rationale:
      "The December 19 14:18 UTC publication links Yuzu’s existing mGLO loop to this active tokenized fund. Accountable measured $1,801,555.56 of $24,197,979.51 in positive strategy buckets on December 17 at 10:13:56 UTC, matching the 7.4451% basket weight. The position is a leveraged strategy. Preserve the bounded unknown exposure and the fund’s NR status. Its separate mGLOBAL product has a different identity.",
  },
  {
    targetId: "mglobal-midas-fasanara",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Midas mGLOBAL product page", url: "https://midas.app/mglobal" },
      { label: "Midas protocol documentation", url: "https://docs.midas.app/" },
    ],
    rationale:
      "infiniFi iUSD holds a live-measured 22.70% collateral allocation in canonical Midas mGLOBAL (Fasanara). mGLOBAL is an active tracked tokenized fund marked NR under Pharos policy (`tokenized-fund-not-graded`); separately, its Backing pillar carries cause C disclosure uncertainty in the 2026-12-07 V9 publication. Retain the verified collateral link with bounded-unknown inheritance.",
  },
  {
    targetId: "thbill-theo",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Theo Network homepage", url: "https://theo.xyz" },
      { label: "Theo Network documentation", url: "https://docs.theo.xyz" },
    ],
    rationale:
      "Theo thUSD holds a reviewed 41.55% collateral allocation in canonical Theo thBILL. thBILL is an active tracked tokenized fund marked NR under Pharos policy (`tokenized-fund-not-graded`); separately, its Backing pillar carries cause C disclosure uncertainty in the 2026-12-07 V9 publication. Retain the verified collateral link with bounded-unknown inheritance.",
  },
  {
    targetId: "usdv-solomon-v2",
    expectedLifecycle: "active",
    action: "retain-reviewed-link",
    reviewer: "Dependency coverage drain 2026-12-07",
    reviewedAt: "2026-12-07",
    sources: [
      { label: "Solomon Labs homepage", url: "https://solomonlabs.org/" },
      { label: "Solomon USDV documentation", url: "https://docs.solomonlabs.org/usdv/" },
    ],
    rationale:
      "OnRe ONyc holds a reviewed 0.36% collateral allocation in canonical Solomon USDV (v2). USDV is active and rated (D/42), but its Backing pillar carries cause C disclosure uncertainty, making the basket edge basket-bounded-unknown in the 2026-12-07 V9 publication. Retain the verified collateral link with bounded-unknown inheritance.",
  },
  {
    targetId: "usdy-ondo-finance",
    expectedLifecycle: "delisted",
    action: "retain-reviewed-link",
    reviewer: "Pharos reserve review 2026-12-24 (#2816)",
    reviewedAt: "2026-12-24",
    sources: [
      { label: "Cap OndoHolder USDC strategy holding rUSDY", url: "https://etherscan.io/address/0x9939009295ead3c67259af3b93c284079ffe931e" },
      { label: "Cap fractional reserve strategies", url: "https://docs.cap.app/concepts/vault/fractional-reserves.md" },
    ],
    rationale:
      "Cap cUSD held 21.19% of its backing in rebasing Ondo USDY at Ethereum block 26699631. Pharos no longer lists or grades USDY, so this link has no upstream score. Retain the verified collateral link.",
  },
];

/** Reviewed active mappings and explicitly suspended-reader provenance. */
export const DEPENDENCY_ADAPTER_MAPPING_REVIEWS: readonly DependencyAdapterMappingReview[] = [
  adapterReview("btcfi", "worker/src/cron/reserve-adapters/btcfi.ts", "Reviewed symbol-keyed producer and authored source-key join: only btcfi:jpyc carries the existing collateral link to jpyc-jpyc. Handler 5's reviewed Unified JPYC identity and exact underlying Ethereum/Polygon address are documented in btcusd-btcfi's reserveReview; this mapping review does not renew its historical September 4 composition or measure a new weight. BTC variants stay exogenous, and unknown positive handlers/symbols remain in the unlinked denominator and unknown bucket rather than becoming guessed dependencies.", "2026-10-21", "CI-FIX adapter mapping source review"),
  adapterReview("m0-solana-wrapper", "worker/src/cron/reserve-adapters/m0-solana-wrapper.ts", "Maps only m0-solana-wrapper:m-vault to m-m0 with wrapper depType after checking the exact sole local six-decimal wrapper deployment, native M mint, derived global/vault/mint-authority identities, SPL or Token-2022 wrapper ownership with mandatory Token-2022 underlying/vault ownership and indexed same-bank M custody. The immutable October 21 slot 459434010 capture covers USDK and XO. Exact November 15 slot 469901684 reads and an observed Wrap bind ordinary SPL Streamflow USD+ to its own NoYield global and M vault; this extends wrapper-owner admission without changing the mapped M identity or unit checks. The emitted 100% denotes the selected local M-vault mix, not complete global liabilities, program-source equivalence, executable redemption or independent assurance. The October XO capture is historical. Its suspended reader provides no current M mapping. This source review does not refresh historical reserve composition dates.", "2026-11-15", "Pharos Streamflow USD+ addition review"),
  adapterReview("money-llamma", "worker/src/cron/reserve-adapters/money-llamma.ts", "Maps the paired coin of each indebted PegKeeper's Curve pool by token address, with collateral depType: FRAX to frax-frax, DAI to dai-makerdao, crvUSD to crvusd-curve, USDT to usdt-tether, and USDC or Base USDbC to usdc-circle. The weight is the PegKeeper's own LP share of that coin. Two RPC operators agreed on the symbol of all 14 pool coins, the pools and the LP shares on 2026-12-24 (Arbitrum block 536292491, OP Mainnet 161259591, Base 74638016). A pool coin outside the list stops the reading. LLAMMA borrower collateral stays exogenous and unlinked.", "2026-12-24", "Claude reserve review 2026-12-24 (#2816)"),
  adapterReview("sky-makercore", "worker/src/cron/reserve-adapters/sky-makercore.ts", "Verifies LitePSM gem() and pocket() against canonical Ethereum USDC and measures the pocket balance in the same adapter run. Maps only the reconciled USDC constituent to usdc-circle with collateral depType; residual and reconciliation-failed PSM groups remain unlinked. The 0.25 percentage-point timing/rounding band is recorded as excess metadata, and the shared DAI/USDS book carries one measured holding.", "2026-09-30"),
  {
    adapter: "leverup-lvusd",
    reviewer: "Sol final review 2026-10-02 (AdapterMappingReviews)",
    reviewedAt: "2026-10-02",
    sourceFiles: [
      "worker/src/cron/reserve-adapters/leverup-lvusd.ts",
      "worker/src/cron/reserve-adapters/evm-branch-balances.ts",
      "worker/src/cron/reserve-adapters/branch-balances.ts",
    ],
    rationale: "Maps only the measured Monad USDC balance at designated vault 0xc69d584b3118e94b3443cc6c67076281242fa704 to usdc-circle with collateral depType and sourceKey evm-branch-balances:monad:0x754704bc059f8c67012fed69bc8a327a5aafb603. At one pinned block, verifies the tracked LVUSD contract, owner-to-issuer-to-transparency chain, exact getAllVaults() holder census, vault reserveToken() and reserve/liability decimals before shared branch accounting market-values the balance. Registry or identity drift and unreadable liabilities fail closed; unavailable reserve balances, decimals or prices produce only an unlinked residual. LVMON, MON staking, incidental vault tokens and the reserve-versus-supply shortfall create no reserve links. A complete one-asset composition is 100% USDC regardless of coverage; the actual undercollateralization warning is retained and no redemption capacity is inferred.",
  },
  {
    adapter: "solomon-chancery",
    reviewer: "Sol final review 2026-10-02 (AdapterMappingReviews)",
    reviewedAt: "2026-10-02",
    sourceFiles: ["worker/src/cron/reserve-adapters/solomon-chancery.ts"],
    rationale: "Maps positive balances only from the four exact Solana mint/symbol/reserve-account tuples for replacement USDv mint USDvUSpnhCr9yBgj3UyVrD239HRUv4RsHwH2FxsWuMk and Chancery reserve authority 8anxfyoftY9hPwxdvReet2beFS2HXjcXraPEamo4nGyB: USDC to usdc-circle, USDG to usdg-paxos, PYUSD to pyusd-paypal and USDT to usdt-tether, all with collateral depType and chancery:reserve:<lowercase-symbol> source keys. Zero balances, including PYUSD and USDT in the captured response, emit no slices or links. Inventory, duplicate, mint, vault, symbol, timestamp, positive-balance decimals, raw-unit or nominal-par valuation mismatches and an unreconciled total fail closed; no unknown constituent is resolved by symbol alone. Weights use the reconciled selected-account total at nominal USD 1, never USDv supply. Off-account assets, liabilities, encumbrances and legacy USDv remain outside the mapping; the selected-reserve-scope warning and financialAssurance=false are retained without whole-book coverage or redemption claims.",
  },
  adapterReview("theo-thusd-redemption", "worker/src/cron/reserve-adapters/theo-thusd-redemption.ts", "Republishes thusd-theo's full reviewed curated reserves array unchanged: thBILL maps to thbill-theo, USDC redemption liquidity to usdc-circle and USDT redemption liquidity to usdt-tether, all with collateral depType and no authored sourceKey. The aggregate delta-neutral gold carry row remains unlinked exogenous strategy exposure under its reviewed non-link disposition. The adapter resolves no label, address or symbol into reserve links and introduces no source keys; its pinned same-block Cash Wallet balance/allowance probe emits nested redemption telemetry only, never replacement reserve weights or new dependency claims. Missing or invalid full curated composition fails closed.", "2026-09-30"),
  adapterReview("hylo-solana", "worker/src/cron/reserve-adapters/hylo-solana.ts", "Maps the pinned SPL USDC vault/mint to usdc-circle and the exact reviewed hylo-solana:onyc-pool source key to onyc-onre, both with collateral depType. ONYC pair, vault, mint and oracle/feed identities match the pinned SDK and prior PDA verification; finalized slot 468852221, observed 2026-11-13T08:02:03.380453Z, measures positive ONYC holdings. Source-key sidecar curation supplies the ONYC link without reciprocal backing or redemption claims. The registry-enumerated LST pool and pinned cbBTC/HYPE/ZEC pools remain untracked cryptoasset exposures. Unknown LSTs or activation of an unreviewed exogenous pair fail closed.", "2026-11-13"),
  adapterReview("3jane-usd3", "worker/src/cron/reserve-adapters/3jane-usd3.ts", "Maps the liquid waUSDC/USDC reserve bucket to the canonical Circle USDC dependency while leaving the private-credit receivables unlinked.", "2026-07-13"),
  adapterReview("accountable", "worker/src/cron/reserve-adapters/accountable.ts", "Maps only explicitly configured canonical asset rows. The 2026-10-03 Axis USDx and Unitas XGLD primary arrays at https://axis.accountable.capital:8443/dashboard and https://api-accountable.unitas.so/v1/dashboard?type=xgld reuse existing reserves_split handling. Empty risk/coin maps intentionally retain the whole location-only basket as unknown100 with degradation and no tracked link: custody venues are not collateral assets, net financing/hedges or redemption capacity. Both dashboard configs tighten the existing ceiling to three days; gross source ratios are contextual and do not promote unknown composition.", "2026-10-03"),
  adapterReview("cap-vault", "worker/src/cron/reserve-adapters/cap-vault.ts", "Maps Cap vault asset addresses through the config-owned canonical asset roster."),
  adapterReview("collateral-positions-api", "worker/src/cron/reserve-adapters/collateral-positions-api.ts", "Infers canonical upstream IDs from exact collateral symbols using the protocol-specific resolver and fixed symbol mapping, while aggregated minor and unknown collateral remains unlinked. The October 13 official positions API and https://swissgrams.com/token-backing/ identify SGG at 0x2Bd214946806DbEE88Dd3b44b26A21759723d8A2 as Swissgrams Gold; it stays high-risk and unlinked, without a same-commodity token dependency.", "2026-10-13"),
  adapterReview("curated-validated", "worker/src/cron/reserve-adapters/curated-validated.ts", "Republishes the coin's reviewed static reserves array unchanged once probeTrackedTokenSupply reads a positive on-chain totalSupply, so the only upstream IDs it can emit are the authored slice coinId values: alUSD's DAI/USDC/USDT/FRAX yield-token collateral to dai-makerdao, usdc-circle, usdt-tether and frax-frax; spUSD's and HedgeCore sUSD's Venus-routed USDC and Solayer sUSD's program-vault USDC to usdc-circle. Legacy Spark V1 and Forest Road now use separate measured inventory/accounting readers and are not attested by this supply-only mapping. It resolves no label, address or symbol itself, so any authored slice without a coinId stays unlinked. An empty reserves array or a missing, unreadable or zero totalSupply fails the adapter closed. No composition, NAV or liquidity is measured by this static-validated reader.", "2026-10-08"),
  adapterReview("spark-usdc-v1-inventory", "worker/src/cron/reserve-adapters/spark-usdc-v1-inventory.ts", "Reviewed five-chain native Legacy V1 inventory. Keys spark-usdc-v1:ethereum:susds/usdc/usds/dai map exact held receipts and idle tokens to susds-sky, usdc-circle, usds-sky and dai-makerdao; keys spark-usdc-v1:arbitrum/base/optimism/unichain:susds/usdc map each exact local bridged sUSDS receipt and idle USDC to susds-sky and usdc-circle. Every edge uses collateral depType. Each chain has independent identity, supply, held-receipt and NAV checks; any unreadable required leg withholds the aggregate. The local sUSDS receipt is a protocol position, not direct USDC custody or a second count of upstream USDS. Source-key links establish actual local holdings only; upstream bridge/custody risk remains inherited. Shared PSM pockets, redemption capacity and ultimate Sky reserves are excluded. Pinned 2026-10-15 blocks: Ethereum 26197387, Arbitrum 515036950, Base 52636002, Optimism 158231275, Unichain 61312998; https://github.com/sparkdotfi/spark-address-registry/tree/master/src.", "2026-10-15"),
  adapterReview("forest-road-reserve-manager", "worker/src/cron/reserve-adapters/forest-road-reserve-manager.ts", "Exact Ethereum USDfr deployment and ReserveManager implementation bind same-block normalized idle USDC and accrued principal net of impairment. Only forest-road:idle-usdc maps to usdc-circle with collateral depType; forest-road:credit-book is an unlinked private-credit accounting claim with unknown borrower identity, valuation and holder priority. Custody deficit, active delivery or arithmetic divergence withholds the snapshot; donations are diagnostic-only. At Ethereum block 26526451 (2026-11-30T06:59:35Z), the reserve accounting and USDC mapping reconciled after the release-history monitor upgrade. Verified implementation: https://sourcify.dev/server/v2/contract/1/0x4dca54b32c7995f48dbc3391892d10df1fff9449. The review covers the measured collateral link.", "2026-11-30"),
  adapterReview("dola-inverse", "worker/src/cron/reserve-adapters/dola-inverse.ts", "Links only directly identified tracked-stablecoin collateral via exact symbols. Curve and Yearn LP-secured debt remains undecomposed and unlinked: an sDOLA-paired LP is not a measured holding of its external leg. Same-run official repayments separate verified Frontier bad debt from non-FiRM issuance; the uniquely keyed insufficient-evidence residual stays unlinked and bounded-unknown, including failed or unreconciled repayment reads. The October 12 review identifies sinvUSD as the untracked sINV-backed invUSD staking vault from https://forum.inverse.finance/t/add-sinvusd-as-collateral-on-firm/689 and the matching live fixed-markets collateral/market addresses. Its separate high-risk bucket creates no tracked dependency or claim on direct INV holdings. The October 13 ysyBOLD review (https://forum.inverse.finance/t/add-ysybold-market-to-firm/690) binds the official FiRM collateral 0x23346B04a7f55b8760E5860AA5A77383D63491cD to asset() 0x9f4330700a36b29952869fac9b33f45eedd8a3d8 at Ethereum block 26185893: link the measured vault claim to ybold-yearn, not direct BOLD. The November 4 sSwanUSD review (https://forum.inverse.finance/t/add-sswanusd-as-collateral-on-firm/695 and https://www.inverse.finance/api/f2/fixed-markets) binds market 0x529203f9f07c66d2d96812e3d942387312fab0ee collateral() to vault 0xfa80c7349cc2357c42a64c2954b24b1a61c29435 and its asset() to canonical swanUSD 0x9bf2b2f57a2968a0e81546ed50cbbbb7c9d6e05e at Ethereum block 26344305 (0x7085ab90970a6f2c4ca371859e21a65415895fd6773a9be9b59a402132d97645, 2026-11-04T22:01:11Z; publicnode observed 2026-11-04T22:02:38Z). Positive totalDebt() and borrowPaused() false verify the live listing. Map only measured direct sSwanUSD-secured debt to swanusd-swan at high risk; the vault is a claim on swanUSD, not a separate tracked asset or direct wstETH holding, and proposed sSwanUSD/DOLA LP exposure remains undecomposed.", "2026-11-04"),
  adapterReview(
    "erc4626-single-asset",
    "worker/src/cron/reserve-adapters/erc4626-single-asset.ts",
    "Requires asset() to match the configured expectedAssetAddress before carrying the explicit canonical coinId and depType; sourceKey is erc4626-single-asset:<chain>:<asset-address>. Normally maps only measured idle underlying holdings; unreviewed deployed strategy and unreadable holdings stay unlinked and feed unknownExposurePct. fxSAVE holds untracked fxSP shares, not fxUSD directly. A dated deployedExposure review permits a full parent-denominated Morpho lender-claim slice only when idle holdings are readable: 100% describes the reviewed lending claim, not idle cash, borrower collateral, redemption capacity or risk-free backing. Borrower collateral and credit/liquidity risk remain local. pooledClaim suppresses links entirely, including syrupusdg-maple despite its USDG accounting asset. " +
      "susdx-axis: RS7-04 review on 2026-10-08 binds Ethereum 0xeb892628d1e58bc475a6dcb7f5dbc4f591632aa4 asset() to USDx 0xa1fa7777974312f7d801a8880714a218f76233f8 -> usdx-axis (wrapper). Key erc4626-single-asset:ethereum:0xa1fa7777974312f7d801a8880714a218f76233f8 represents measured active-share principal plus vested rewards, not queued or unvested liabilities. Ethereum block 26143058, 2026-10-07T20:59:59Z, keyless Dwellir capture 21:00:37.560Z/21:01:21.675Z; https://docs.axis.to/reference/staking-contracts.md. Async request and cooldown are not a guaranteed settlement maximum, and full vault cash is not immediate active-share capacity. " +
      "The initial wrapper identities were re-observed through pinned-block eth_call(asset()) on 2026-10-03; every returned address matched its configured expectedAssetAddress. Ethereum block 0x18e60be via https://ethereum-rpc.publicnode.com; Base blocks 0x31af49c/0x31af49d via https://base-rpc.publicnode.com; Gnosis 0x2e4f0ec via https://rpc.gnosischain.com; Tempo 0x285f014 via https://rpc.tempo.xyz; Monad 0x68ef484 via https://rpc.monad.xyz; Arc 0x16d9fdc/0x16d9fde via https://rpc.mainnet.arc.io; Robinhood 0x4b0063f via https://rpc.mainnet.chain.robinhood.com. Additional Spark USDC/USDTbc exact-asset reads were exercised through their newly configured registered fetchers on 2026-10-03. Primary claim sources and the reviewed 2026-10-02 deployedExposure scopes are identified below. " +
      "sreusd-resupply: Ethereum 0x557ab1e003951a73c12d16f0fea8490e39c33c35 holds reUSD 0x57ab1e0003f623289cd798b1824be09a793e4bec -> reusd-resupply (wrapper, measured idle only); https://docs.resupply.finance/resupply-protocol/savings-reusd.md. " +
      "susdf-falcon: Ethereum 0xc8cf6d7991f15525488b2a83df53468d682ba4b0 holds USDf 0xfa2b947eec368f42195f24f36d2af29f7c24cec2 -> usdf-falcon (wrapper, measured idle only); https://docs.falcon.finance/earn/susdf-yield-bearing-token/. " +
      "strusd-tori: Ethereum 0x280839980a7ed0d7717f64125fe241012e5f5815 holds trUSD 0xd0580192e98ea6ceb9c7b6191ed2e27560911697 -> trusd-tori (wrapper, measured idle only); https://docs.tori.finance/products/strusd.md. " +
      "sfrax-frax: Ethereum 0xa663b02cf0a4b149d2ad41910cb81e23e1c41c32 holds FRAX 0x853d955acef822db058eb8505911ed77f175b99e -> frax-frax (wrapper, measured idle only); https://docs.frax.finance/frax-v3-100-cr-and-more/sfrax. " +
      "sdai-gnosis: Gnosis 0xaf204776c7245bf4147c2612bf6e5972ee483701 holds WXDAI 0xe91d153e0b41518a2ce8dd3d7944fa863463a97d -> xdai-gnosis (wrapper, measured idle only; no inferred Ethereum DAI claim); verified SavingsXDai source https://gnosis.blockscout.com/api/v2/smart-contracts/0xaf204776c7245bf4147c2612bf6e5972ee483701. " +
      "senpyusdmain-sentora: Ethereum 0xb576765fb15505433af24fee2c0325895c559fb2 holds PYUSD 0x6c3ea9036406852006290770bedfcaba0e23a0e8 -> pyusd-paypal (wrapper); reviewed idle plus complete eight-market PYUSD lender claim reconciles at block 26197870 (2026-10-15T12:19:35Z), without borrower-collateral ownership or guaranteed redemption liquidity; https://app.morpho.org/ethereum/vault/0xb576765fb15505433af24fee2c0325895c559fb2. " +
      "senpyusdprimev2-sentora: Ethereum 0xc21b08c16458202593d4d9b26b9984ee67b38bbd holds the same Ethereum PYUSD -> pyusd-paypal (wrapper); reviewed idle plus sole PRIME-secured lender position reconciles at block 26197870 (2026-10-15T12:19:35Z); https://app.morpho.org/ethereum/vault/0xc21b08c16458202593d4d9b26b9984ee67b38bbd. " +
      "senrlusdv2-sentora: Ethereum 0x6dc58a0fdfc8d694e571dc59b9a52eeea780e6bf holds RLUSD 0x8292bb45bf1ee4d140127049757c2e0ff06317ed -> rlusd-ripple (wrapper); reviewed idle plus complete ten-market RLUSD lender claim reconciles at block 26197870 (2026-10-15T12:19:35Z), without borrower-collateral ownership or guaranteed redemption liquidity; https://app.morpho.org/ethereum/vault/0x6dc58a0fdfc8d694e571dc59b9a52eeea780e6bf. " +
      "senpathusd-sentora: Tempo 0x9a044ae05e5e6290dcf56afd69548565e957a626 holds pathUSD 0x20c0000000000000000000000000000000000000 -> pathusd-bridge (wrapper); reviewed complete idle plus single cbBTC-secured lender position reconciles at block 42323768; https://app.morpho.org/tempo/vault/0x9a044ae05e5e6290dcf56afd69548565e957a626. " +
      "senpyusdpst-sentora: Ethereum 0x8381a156958711e230f325428b5eb4b6555c75d9 holds Ethereum PYUSD -> pyusd-paypal (wrapper); reviewed idle plus single Huma PST-secured lender position reconciles at block 26107706; https://app.morpho.org/ethereum/vault/0x8381a156958711e230f325428b5eb4b6555c75d9. " +
      "senpyusdmwin-sentora: Ethereum 0x7cbcfc4f64be199ede6db1d916ddcdb69f666b57 holds Ethereum PYUSD -> pyusd-paypal (wrapper); reviewed idle plus single mWIN-secured lender position reconciles at block 26107706; https://app.morpho.org/ethereum/vault/0x7cbcfc4f64be199ede6db1d916ddcdb69f666b57. " +
      "sxsrlusd-sentora: Ethereum 0xfc8c624b6080a0a780583799f2a862de936f6e22 holds Ethereum RLUSD -> rlusd-ripple (wrapper); reviewed idle plus single WBTC-secured lender position reconciles at block 26107706; https://app.morpho.org/ethereum/vault/0xfc8c624b6080a0a780583799f2a862de936f6e22. " +
      "krusdc-keyrock: Arc 0x5befab92a5a3d60f578cb51eeb4e4fd50a1e3123 holds USDC 0x3600000000000000000000000000000000000000 -> usdc-circle (wrapper); complete reviewed adapter census is one cirBTC-secured USDC lending market; https://app.morpho.org/arc/vault/0x5befab92a5a3d60f578cb51eeb4e4fd50a1e3123 and https://api.morpho.org/graphql. " +
      "arcusdc-galaxy: Arc 0x8e357432cc12ff425c36432f312968aeb16112af holds the same Arc USDC -> usdc-circle (wrapper); complete reviewed adapter census is one cirBTC-secured USDC lending market; https://app.morpho.org/arc/vault/0x8e357432cc12ff425c36432f312968aeb16112af and https://api.morpho.org/graphql. " +
      "armusdcs-wintermute: Ethereum 0xa2eaad0d586cf9fd73bb2c09cf6a7e3e187d68cd holds USDC 0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 -> usdc-circle (wrapper); complete reviewed census is six lender markets, not ownership of cbBTC/WBTC/wstETH/principal-token collateral; https://app.morpho.org/ethereum/vault/0xa2eaad0d586cf9fd73bb2c09cf6a7e3e187d68cd and https://api.morpho.org/graphql. " +
      "pendleusdc-pendle: Ethereum 0x55c1b6e461a6334b567baf0feb5d728715446f05 holds Ethereum USDC -> usdc-circle (wrapper); reviewed three lending markets secured by PT-reUSD-10DEC2026, PT-sUSDS-26NOV2026 and PT-sUSDE-26NOV2026, not holdings of those collateral tokens; https://app.morpho.org/ethereum/vault/0x55c1b6e461a6334b567baf0feb5d728715446f05 and https://api.morpho.org/graphql. " +
      "skymoneyusdsflagship-sky: Ethereum 0xe15fcc81118895b67b6647bbd393182df44e11e0 holds USDS 0xdc035d45d973e3ec169d2276ddab16f1e407384f -> usds-sky (wrapper); reviewed complete idle plus three lender-market census at block 26107702; https://sky.money/vaults. " +
      "skymoneyusdtsavings-sky: Ethereum 0x23f5e9c35820f4bab695ac1f19c203cc3f8e1e11 holds USDT 0xdac17f958d2ee523a2206206994597c13d831ec7 -> usdt-tether (wrapper); reviewed complete idle plus two sUSDS-secured lender-market census at block 26107702; https://sky.money/vaults. " +
      "sirloinusdc-steakhouse: Base 0xbeeff2490feffa212fac2f6553682c219e6a8845 holds USDC 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 -> usdc-circle (wrapper); reviewed sole same-asset MorphoMarketV1 adapter lending claim; https://app.morpho.org/base/vault/0xbeeff2490feffa212fac2f6553682c219e6a8845. " +
      "steakusdg-steakhouse: Robinhood 0xbeeff033f34c046626b8d0a041844c5d1a5409dd holds USDG 0x5fc5360d0400a0fd4f2af552add042d716f1d168 -> usdg-paxos (wrapper); reviewed sole same-asset MorphoMarketV1 adapter lending claim; https://app.morpho.org/robinhood-chain/vault/0xBeEff033F34C046626B8D0A041844C5d1A5409dd/steakhouse-usdg. " +
      "steakeurcv-steakhouse: Ethereum 0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f holds EURCV 0x5f7827fdeb7c20b443265fc2f40845b715385ff2 -> eurcv-societe-generale-forge (wrapper); reviewed sole same-asset MorphoMarketV1 adapter lending claim; https://app.morpho.org/ethereum/vault/0xbeef0C075Da5D01112AE5cF34d257074fB5DDB2f. " +
      "kpkusdcyield-kpk: Ethereum 0xd5cce260e7a755ddf0fb9cdf06443d593aaeaa13 holds Ethereum USDC -> usdc-circle (wrapper); complete reviewed USDC lender-adapter census at block 26191269 (2026-10-14); https://app.morpho.org/ethereum/vault/0xd5cce260e7a755ddf0fb9cdf06443d593aaeaa13. " +
      "kpkusdcprime-kpk: Ethereum 0x4ef53d2caa51c447fdfeeedee8f07fd1962c9ee6 holds Ethereum USDC -> usdc-circle (wrapper); complete reviewed USDC lender-adapter census at block 26191269 (2026-10-14); https://app.morpho.org/ethereum/vault/0x4ef53d2caa51c447fdfeeedee8f07fd1962c9ee6. " +
      "gusdcq-galaxy: Ethereum 0x91600e31fbedc72433d4a57f16639cfe661be7d8 holds Ethereum USDC -> usdc-circle (wrapper); complete reviewed USDC lender-adapter census at block 26107704; https://app.morpho.org/ethereum/vault/0x91600e31fbedc72433d4a57f16639cfe661be7d8. " +
      "gusdtq-galaxy: Ethereum 0x71ffb6a81786ec285d429d531cf655107b9d878d holds Ethereum USDT -> usdt-tether (wrapper); complete reviewed USDT lender-adapter census at block 26107704; https://app.morpho.org/ethereum/vault/0x71ffb6a81786ec285d429d531cf655107b9d878d. " +
      "gtusdtp-gauntlet: Ethereum 0xf3557ad5e984211ac8a0874a670344f2c3376471 holds Ethereum USDT -> usdt-tether (wrapper); complete reviewed USDT lender-adapter census at block 26107704; https://app.morpho.org/ethereum/vault/0xf3557ad5e984211ac8a0874a670344f2c3376471. " +
      "steakcusdc-steakhouse: Ethereum 0xbeef00a59b577423653a1526c7009bde103f542b holds Ethereum USDC -> usdc-circle (wrapper); reviewed sole MorphoMarketV1AdapterV2 and complete lender-market inventory; https://app.morpho.org/ethereum/vault/0xbeef00a59b577423653a1526c7009bde103f542b. " +
      "bbqusdc-steakhouse-v2: Ethereum 0xbeeff2c5bf38f90e3482a8b19f12e5a6d2fca757 holds Ethereum USDC -> usdc-circle (wrapper); reviewed sole MorphoMarketV1AdapterV2 and complete lender-market inventory; https://app.morpho.org/ethereum/vault/0xbeeff2c5bf38f90e3482a8b19f12e5a6d2fca757. " +
      "cscbusdc-clearstar: Base 0x91c056b6d4311a743614fbc03ac32d4e6a2d3a3c holds Base USDC -> usdc-circle (wrapper); reviewed sole MorphoMarketV1AdapterV2 and complete lender-market inventory; https://app.morpho.org/base/vault/0x91c056b6d4311a743614fbc03ac32d4e6a2d3a3c. " +
      "ethenausdc-steakhouse: Base 0xbeeff0be997cca5b1c13a7433c2004637975739e holds Base USDC -> usdc-circle (wrapper); reviewed sole MorphoMarketV1AdapterV2 and complete lender-market inventory; https://app.morpho.org/base/vault/0xbeeff0be997cca5b1c13a7433c2004637975739e. " +
      "hyperusdca-hyperithm: Monad 0x78999cc96d2ba0341588c60ccb0e91c6c33cf371 holds USDC 0x754704bc059f8c67012fed69bc8a327a5aafb603 -> usdc-circle (wrapper); reviewed sole MorphoMarketV1AdapterV2 and complete lender-market inventory; https://app.morpho.org/monad/vault/0x78999cc96d2ba0341588c60ccb0e91c6c33cf371. " +
      "sparkusdc-spark: Base 0x7bfa7c4f149e7415b73bdedfe609237e29cbf34a holds native Base USDC -> usdc-circle (wrapper); reviewed idle plus funded cbBTC-secured USDC lender claim, with existing morpho-vault-v1 ordinary-liquidity telemetry on chainId 8453; https://app.morpho.org/base/vault/0x7bfa7c4f149e7415b73bdedfe609237e29cbf34a. " +
      "sparkusdtbc-spark: Ethereum 0xb0c424116172b55cbb6dd3136f5989f7959e5b91 holds native USDT -> usdt-tether (wrapper); reviewed sole MorphoMarketV1Adapter full parent-denominated lender claim, with existing morpho-vault-v2 ordinary-liquidity telemetry on chainId 1; https://app.morpho.org/ethereum/vault/0xb0c424116172b55cbb6dd3136f5989f7959e5b91. Borrower collateral is not mapped as directly held reserves and API liquidity is not automatically guaranteed executable capacity.",
    "2026-10-03",
    "Sol addition batch 2026-10-03 (orchestrated)",
  ),
  adapterReview("escrow-balance", "worker/src/cron/reserve-adapters/escrow-balance.ts", "Emits the configured canonical escrowed asset. USDso's reviewed BrandedCustodian 0xebc80dc35a23a76a6d43fdd99578d3bbd60766d9 binds asset() to Somnia frxUSD 0x00000000d61733e7a393a10a5b48c311abe8f1e5, and live totalAssets()/child supply on 2026-10-03 both measured 3,268,685.247507; only frxusd-frax is linked with wrapper depType. Primary product https://somnia.network/usdso-stablecoin and verified custodian source https://explorer.somnia.network/api/v2/smart-contracts/0xD2478F5db285e7d4f1a260C9f142168124d02370 establish child burns for frxUSD output. Parent reserves are not copied from the Frax whole-book API, and absent same-run pause proof leaves route status unknown.", "2026-10-03"),
  adapterReview("ethena-whitelabel", "worker/src/cron/reserve-adapters/ethena-whitelabel.ts", "Maps on-chain USDe/USDC custodian rows to canonical upstream IDs and leaves the Coinbase Prime off-chain custody balance unlinked.", "2026-09-09"),
  adapterReview("evm-branch-balances", "worker/src/cron/reserve-adapters/evm-branch-balances.ts", "Maps branch balances only from config entries carrying canonical coin IDs."),
  adapterReview("falcon", "worker/src/cron/reserve-adapters/falcon.ts", "Maps exact transparency asset labels through fixed reviewed tracked-stablecoin and tracked-RWA tables while leaving residual bucket exposure unlinked.", "2026-09-01"),
  adapterReview("flying-tulip-ftusd", "worker/src/cron/reserve-adapters/flying-tulip-ftusd.ts", "Maps only the reviewed Ethereum and Sonic USDC, USDT, and USSD collateral addresses to canonical upstream IDs.", "2026-08-09"),
  adapterReview("frax-balance-sheet", "worker/src/cron/reserve-adapters/frax.ts", "Uses the subject-aware reviewed Frax reserve mapping and suppresses self-links."),
  adapterReview("gho", "worker/src/cron/reserve-adapters/gho.ts", "Maps only reviewed measured GSM reserve assets, retaining twelve-decimal percentages so positive USDC receipt claims are not rounded away. Issuance-only facilitator labels and the unresolved parent-facilitator collateral envelope remain unlinked; measured GSM holdings do not establish look-through weights for that residual.", "2026-09-30"),
  {
    ...adapterReview("sodax-sonic", "worker/src/cron/reserve-adapters/sodax-sonic.ts",
      "Retains the reviewed new bnUSD v2 Sonic wrapper-address mapping to USDC, USDT and ftUSD only for that distinct borrower census. This is not an allocation or dependency attestation for tracked legacy ICON bnUSD(old) v1: its live binding is suspended, and its curated sidecar contains no SODAX source keys or upstream links. The staged reader must not be rebound without independently reviewed new-token identity, complete Stability Fund/issuance/bridge scope and current financial evidence.", "2026-10-08"),
    retainedBinding: {
      status: "staged",
      reason: "The sole authored binding is suspended for the legacy bnUSD(old) v1 / new Sonic bnUSD v2 liability-identity mismatch.",
    },
  },
  adapterReview("idle-cdo-epoch-variant", "worker/src/cron/reserve-adapters/idle-cdo-epoch-variant.ts", "Maps only the CDO's unlent underlying balance to its canonical deposit-token dependency; the borrower receivable is deliberately unlinked because a single-obligor credit claim is not a claim on that token.", "2026-09-01"),
  adapterReview("infinifi", "worker/src/cron/reserve-adapters/infinifi.ts", "Maps exact infiniFi reserve assets and leaves mixed unnamed baskets unresolved. October 12 issuer API https://eth-api.infinifi.xyz/api/protocol/data re-observes the already-curated monad-aavev3 and morpho-v2-august-usdc identities, both linking to usdc-circle at medium risk, and pendle-v3-PT-reUSD-10DEC2026 linking to reusd-re-protocol at high risk. The exact August USDC V2 vault https://app.morpho.org/monad/vault/0x80017bF0f793EBbE9679Cd61ff0e395B62CAbB59 corroborates its USDC claim. Live values supply weights; zero-percent sidecar rows supply classification only. The PT claim is Re Protocol reUSD, not Resupply's same-symbol token, and does not imply immediate underlying redemption. December 10 review of the same issuer API adds agora-ausd (Ethereum AUSD swap leg) linking to ausd-agora at low risk, and leaves base-tau-tokenized (IPOR Fusion tokenized-stock basis trade https://app.ipor.io/fusion/base/0xb05aab0b437a2776f84fae6ead990420be6fe98d), credi-vault (Credi off-chain receivables escrow https://www.credilabs.io), pharos-alpha (Pharos Network pAlpha RWA escrow) and yearn-flex-usdc (Yearn V3 allocator https://yearn.fi/v3/1/0x495A949d8b37AcCC28607CaFd02Cb600d9D90bfe lending USDC against infiniFi's own siUSD) unlinked at high risk: none is a par claim depending only on a tracked stablecoin, and linking the Flex lender to USDC would hide its reflexive siUSD collateral. December 24 review of the same issuer API adds pendle-v3-PT-stcUSD-18MAR2027 (PT 0x5B3F63ED08649Da363a1a86bf9aC11cd2a80Ad0A, whose yield token is stcUSD on Ethereum) linking to stcusd-cap at high risk, and leaves mezzanine-onre-optimizer-senior unlinked at high risk: it is the senior tranche of a vault that borrows stablecoins against ONyc on Morpho and Kamino, not a direct ONyc holding.", "2026-12-24"),
  adapterReview("jupusd", "worker/src/cron/reserve-adapters/jupusd.ts", "Maps Jupiter reserve assets through its reviewed canonical token roster."),
  adapterReview("kava-cdp", "worker/src/cron/reserve-adapters/kava-cdp.ts", "Keys each priced CDP collateral denom as kava-cdp:<denom> through the /kava/cdp/v1beta1/params type-to-denom map, so the reviewed kava-cdp:erc20/tether/usdt row is the only tracked link (usdt-tether); hbtc, btcb, xrpb, ukava, bnb and busd remain unlinked exogenous collateral. Unpriced positive collateral or positive principal without a matching collateral total withholds the whole book with collateral-coverage-incomplete; measured collateral and unpricedPrincipalPct remain attempt-only diagnostics, never reserve weights or unknownExposurePct. A missing usdx:usd price, mismatched collateral/principal/bank-supply denomination, duplicate collateral/principal type or collateral_params row, zero total priced collateral, or failed block-identity check fails the adapter closed.", "2026-09-22"),
  adapterReview("liquity-v2-branches", "worker/src/cron/reserve-adapters/liquity-v2-branches.ts", "Maps each Liquity branch's reviewed stablecoin collateral identity."),
  adapterReview("usdxl-facilitators", "worker/src/cron/reserve-adapters/usdxl-facilitators.ts", "Maps only the USDT0 stability-module row to usdt-tether after checking the module's on-chain underlying; the borrower-loan row stays unlinked because the borrowers' collateral is not itemized.", "2026-12-24", "Pharos on-chain review"),
  adapterReview("m0", "worker/src/cron/reserve-adapters/m0.ts", "Publishes exactly one aggregate slice keyed m0:eligible-collateral from minterGateway_totalCollateralSnapshots[0].value at six decimals and emits no coinId at all: the shared M0 collateral pool is a T-bill and cash claim of the Minter Gateway, so any m-m0 wrapper link requires separate evidence for the token. minterGateway_minters rows are reconciliation-only and never become slices. A missing snapshot, a non-numeric or negative snapshot value, a GraphQL errors payload, or an unset M0_API_KEY fails the adapter closed; a minter-sum divergence above 0.5% or snapshot lag beyond 12h degrades instead.", "2026-09-22"),
  adapterReview("m0-wrapper-underlying", "worker/src/cron/reserve-adapters/m0-wrapper-underlying.ts", "Emits only the configured canonical underlying after checking mToken(). On 2026-10-03, RISE USDR and mantraUSD live reads matched official M 0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b and SwapFacility 0xb6807116b3b1b321a390594e31ecd6e0076f6278, measuring M custody against child supply with wrapper links to m-m0. Primary identities: https://docs.m0.org/resources/addresses/m0-platform, https://docs.risechain.com/docs/rise-evm/usdr and https://mantrausd.com/. The unprivileged sample cannot swap directly into native M, so telemetry remains cohort-limited/whitelisted-primary; it does not certify the distinct public wM output route or offchain Treasury allocation.", "2026-10-03"),
  adapterReview("mento", "worker/src/cron/reserve-adapters/mento.ts", "Maps Mento reserve assets using reviewed address and symbol identities shared by the active fiat cohort."),
  adapterReview(
    "megausd-custody-onchain",
    "worker/src/cron/reserve-adapters/megausd-custody-onchain.ts",
    "Maps only the two reviewed support assets: USDC custodian balances map to usdc-circle and USDtb balances map to usdtb-ethena, both with collateral depType and the retained source keys megausd-custody:usdc and megausd-custody:usdtb. Amounts are balanceOf reads across the 10 reviewed token/custodian rows at one pinned Ethereum block from config-owned params; an unreadable member, invalid token decimals, unsupported asset key or all-zero book fails closed, and zero balances emit no slice or link. USDm self-token backing is excluded. The issuer transparency JSON at backing-and-supply/current is a discovery-only drift comparator and can never supply a published amount, custodian balance or reserve weight. Reviewed 2026-10-29 against the roster packet, which matched every issuer amount to the same-block balanceOf at Ethereum block 26300177; roster age is bounded at 30 days.",
    "2026-10-30",
    "PRES-FIX adapter mapping source review",
  ),
  adapterReview("krwq-custodian", "worker/src/cron/reserve-adapters/krwq-custodian.ts", "Maps the issuer custodian-assets legs to canonical tracked IDs (USDC custodian and Base treasury USDC to usdc-circle, frxUSD custodian to frxusd-frax) and keeps each reported value even when the on-chain balanceOf verification fails or diverges.", "2026-09-09"),
  adapterReview("moc-v3-buckets", "worker/src/cron/reserve-adapters/usdrif-rif.ts", "Maps only the on-chain DOC bucket's market-valued collateral slice to the fixed canonical DOC dependency while leaving the RIF bucket unlinked.", "2026-09-01"),
  adapterReview(
    "monolith-lender",
    "worker/src/cron/reserve-adapters/monolith-lender.ts",
    "Publishes exactly two keys from one block-pinned Multicall. monolith-lender:<chain>:<collateral> is the Lender's wstETH balance and stays unlinked because wstETH is an LST, not a tracked stablecoin; monolith-lender:<chain>:<psmVault> is the sUSDS PSM reserve valued at the Lender's own freePsmAssets() accounting and links to susds-sky with collateral depType. The immutable wiring is proven in-run first (coin(), collateral(), psmAsset(), psmVault(), psmVault.asset() and both decimals), so a drifted or substituted contract fails closed instead of publishing a dependency. The PSM leg is a Sky savings-vault claim, not USDC custody or a second count of upstream USDS, and the sell route's separate USDS output identity is redemption telemetry, never a reserve slice.",
    "2026-10-29",
    "Lane F monolith-lender adapter mapping review",
  ),
  adapterReview("maple-syrup-pool", "worker/src/cron/reserve-adapters/maple-syrup-pool.ts", "Ethereum block 26702762. The pool's cash, loan manager and strategies equal totalAssets(). RLUSD and USTB held by the wallets behind two strategies link to rlusd-ripple and ustb-superstate, at most at the amount the pool booked. The Aave V3 supply and idle USDC link to usdc-circle. Loans, exchange liquidity and money without a readable holding stay unlinked. The USTB wallet is not on Maple's list; dated transfers in the adapter link it to the pool.", "2026-12-24", "Pharos evidence renewal 2026-12-24 (#2818)"),
  adapterReview("monetrix-hypercore", "worker/src/cron/reserve-adapters/monetrix-hypercore.ts", "HyperEVM block 54749738. USDC lent on Hyperliquid and USDC in the vault, escrow and vault spot account link to usdc-circle as collateral. The multisig position holds HYPE and BTC with short perpetuals and is net of borrowed USDC, so it stays unlinked. The parts must equal the accountant's totalBackingSigned() exactly.", "2026-12-24"),
  adapterReview("origin-vault-balances", "worker/src/cron/reserve-adapters/origin-vault-balances.ts", "Maps Origin vault balances through the reviewed asset-address roster."),
  adapterReview("parallelizer-balances", "worker/src/cron/reserve-adapters/parallelizer-balances.ts", "Maps dynamically enumerated Parallelizer balances through the reviewed token roster and leaves unconfigured residual collateral unlinked.", "2026-08-20"),
  adapterReview("alchemix-myt", "worker/src/cron/reserve-adapters/alchemix-myt.ts", "Maps each Alchemix V3 MYT strategy adapter through reviewed metadata keyed by chain and adapter address, after verifying the adapter's target getter against the reviewed target. For alUSD, yvusd-yearn, fliteusd-fluid, siusd-infinifi and autousd-auto-finance link to the tracked receipt the strategy holds; Aave, Euler and Fluid fUSDC single-asset USDC lending positions and idle vault cash link to usdc-circle. For Base alUSDb, KPK USDC Yield links to its exact tracked vault receipt (kpkusdcyield-kpk), Fluid fUSDC and idle vault cash link to usdc-circle, and the Steakhouse High Yield, Gauntlet Frontier and Yearn OG Morpho VaultV2 claims stay unlinked in the live probe because the adapter does not re-read each target vault's inner adapter roster (dated reviewed usdc-circle links remain in the static reserve sidecar). A strategy with no reviewed entry is published unlinked and high risk.", "2026-12-21"),
  adapterReview("re-metrics", "worker/src/cron/reserve-adapters/re-metrics.ts", "Reads the documented Re Protocol wallets by reviewed token address and the attested off-chain feed. The book backs reUSD and reUSDe together, so every row stays unlinked."),
  adapterReview("reserve-protocol-dtf", "worker/src/cron/reserve-adapters/reserve-protocol-dtf.ts", "Maps DTF component addresses only when they resolve through the reviewed config roster. The October 13 eUSD review at Ethereum block 26185893 verifies name/symbol/asset for saEthUSDT 0x7133ebcb1a23e3d8be7ff09362b02b2a2e4c3da4 (existing Aave-wrapper USDT semantics), Gauntlet USDC Prime 0x8c106eedad96553e64287a5a6839c3cc78afa3d0 (gtusdcp-gauntlet), and Sentora PYUSD Main 0xb576765fb15505433af24fee2c0325895c559fb2 (senpyusdmain-sentora). On 2026-12-07 at Ethereum block 26575242 (hash 0x661beb04ddd44ed98b28aab0f230970392a5c75db011c712c9be0a7962b44e4e, 2026-12-07T02:07:11Z via https://ethereum-rpc.publicnode.com), Gauntlet USDC Frontier 0x9a1d6bd5b8642c41f25e0958129b85f8e1176f3e was verified to hold canonical Ethereum USDC 0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 via a sole adapter adapters(0) = 0x3dd6e19d306700560a8c500d5abbda6c7e2a01b2 (Blockscout-verified MorphoMarketV1AdapterV2 enforcing marketParams.loanToken == asset, https://eth.blockscout.com/api/v2/smart-contracts/0x3dd6e19d306700560a8c500d5abbda6c7e2a01b2), with realAssets() (21,338,168.766316 USDC) plus idle USDC (1,118.162997 USDC) matching totalAssets() (21,339,286.929313 USDC); gtusdcf maps to usdc-circle with collateral depType at high risk while borrower collateral and Morpho utilization risk remain local. Exact tracked vault claims (gtusdcp-gauntlet, senpyusdmain-sentora) continue carrying direct vault collateral links rather than USDC/PYUSD look-through, and fullyCollateralized=false warnings remain visible.", "2026-12-07", "Dependency coverage drain 2026-12-07"),
  adapterReview("resupply-pairs", "worker/src/cron/reserve-adapters/resupply-pairs.ts", "Maps Resupply pair collateral using the reviewed market-to-upstream identities."),
  adapterReview("saturn-pyusdx", "worker/src/cron/reserve-adapters/saturn-pyusdx.ts", "At Ethereum blocks 26663136 and 26663505, recorded USDC matched custody and the entire alternative book. Weight Circle USDC and PayPal USD through MoonPay PYUSDx by admitted backing at each pin. Only observed positive balances create collateral edges.", "2026-12-19"),
  adapterReview("saturn-susdat", "worker/src/cron/reserve-adapters/saturn-susdat.ts", "Ethereum block 26613851. Only vested USDat in the V2 vault maps to usdat-saturn as collateral. The STRCon note is an untracked preferred-equity exposure. The measured split reconciles to totalAssets and the gross conversion of all issued shares, including escrow. Queue cash and the USDat issuer book are outside the vault.", "2026-12-12"),
  adapterReview("usdai-hub", "worker/src/cron/reserve-adapters/usdai-hub.ts", "Emits the fixed canonical PYUSD dependency at full weight after verifying the configured hub base token and measuring its on-chain balance.", "2026-09-01"),
  adapterReview("usdd-data-platform", "worker/src/cron/reserve-adapters/usdd-data-platform.ts", "Maps exact USDD reserve assets from the reviewed data-platform response: PSM-USDT-A and USDT-A map to usdt-tether, and the 2026-11-23 review adds PSM-USDC-A (usdd-data-platform:psm-usdc) -> usdc-circle with collateral depType after pinning Ethereum block 26480780 (hash 0xeb2864c5a2ff50ed9640856fcc8f0ef98c2180b97b44178419636b4912f7f32e, 2026-11-23T22:19:47Z via keyless https://eth-mainnet.public.blastapi.io; https://docs.usdd.io/developers/deployment-addresses.md): JOIN_PSM_USDC_A 0x9a7e1b324060db7342aea08c0dc56f55ced6f519 has gem() = canonical USDC 0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48, ilk 'PSM-USDC-A', live = 1, and MCD_PSM_USDC_A 0x12d0351f68035a41d13fc8324562e2d51b7a3b93 has gemJoin() = JOIN_PSM_USDC_A. TRX and sTRX remain exogenous, unknown positive vault types stay in the explicit high-risk unknown bucket, and the Smart Allocator global portfolio remains unlinked because it is not attributable to the Tron SA001-A debt envelope without chain-scope and checkpoint reconciliation. This mapping review does not renew USDD's dated 2026-09-04 static composition.", "2026-11-23", "Pharos 2026-11-23 unknowns assessment (usdd-tron-dao-reserve)"),
  adapterReview("usdtb-transparency", "worker/src/cron/reserve-adapters/custody-inventory.ts", "Maps USDtb transparency rows through its reviewed canonical asset-key roster."),
  adapterReview("xdai-bridge", "worker/src/cron/reserve-adapters/xdai-bridge.ts", "Maps the complete measured bridge collateral to fixed canonical sUSDS and USDS dependencies according to their on-chain balances while leaving legacy DAI and sDAI unmapped.", "2026-09-01"),
  adapterReview("xpr-account-balances", "worker/src/cron/reserve-adapters/xpr-account-balances.ts", "Measures the configured xtokens symbols (XUSDC and XPYUSD) and the mpd.token MPD balance held by xmd.treasury against the xmd.token XMD currency-stats supply and deliberately emits no coinId: MPD is a Metallicus-issued token that Pharos does not track, and XPR X-tokens are issuer-custodial Metal X bridge wrappers whose 1:1 upstream backing is not independently published, which the adapter records as a bridge-wrapper-unverified info warning. MPD has no independent price, so its quantity is named but stays outside the ratio and inside the unknown share. Supply beyond the measured balances becomes the explicit unknown remainder. A configured slice symbol missing from get_currency_balance, a supply-symbol mismatch, a non-array balance response, a non-positive supply, or an unreadable head-block identity fails the adapter closed.", "2026-09-22"),
  adapterReview("youves-tezos", "worker/src/cron/reserve-adapters/youves-tezos.ts", "Censuses the nine pinned uUSD engine contracts and folds their vault collateral into four fixed keys (youves-tezos:usdt, :xtz, :tzbtc, :sirs), so the reviewed youves-tezos:usdt row for the pinned Tezos USDt token KT1XnTn74bUtxHfDtBmm2bGZAQfhPbvKWR8o is the only tracked link (usdt-tether); XTZ, tzBTC and the XTZ/tzBTC SIRS LP tokens remain unlinked exogenous collateral. A uUSD token_contract other than KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW, a token_id other than 0, SIRS pool token addresses that do not match the pinned tzBTC and SIRS identities, a missing material collateral price, or a uUSD supply below the engines' summed total_supply fails the census closed.", "2026-09-22"),
  {
    adapter: "astherus-earn-wrapper",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/astherus-earn-wrapper.ts"],
    rationale: "Maps the identity-verified USDF backing of the custom earn wrapper to the configured canonical parent, excluding unvested backing.",
  },
  {
    adapter: "initia-wrapper-vault",
    reviewer: "Pharos #2392 wrapper identity review",
    reviewedAt: "2026-11-28",
    sourceFiles: ["worker/src/cron/reserve-adapters/initia-wrapper-vault.ts"],
    rationale: "Maps the funded USDC.inj vault collateral to usdc-circle after verifying the Move vault, exact registered roster, voucher metadata and zero secondary balance.",
  },
  {
    adapter: "usdgo-transparency",
    reviewer: "Pharos PR-1B dependency mapping review",
    reviewedAt: "2026-11-27",
    sourceFiles: ["worker/src/cron/reserve-adapters/usdgo-transparency.ts"],
    rationale: "Maps the explicitly disclosed BlackRock BUIDL (buidl-blackrock) and JPMorgan JLTXX (CUSIP 46655R119, jltxx-jpmorgan) fund-share reserves with collateral depType; cash and Goldman Sachs STBXX remain unlinked.",
  },
  {
    adapter: "anchorage-independent-assurance",
    reviewer: "Pharos PR-1B dependency mapping review",
    reviewedAt: "2026-11-27",
    sourceFiles: [
      "worker/src/cron/reserve-adapters/independent-assurance.ts",
      "worker/src/cron/reserve-adapters/anchorage-independent-assurance-profile.ts",
    ],
    rationale: "Publishes exact manifest asset rows verified against Deloitte PDF hashes without inferring unextracted token dependencies. USAT maps cash and reverse-repo rows unlinked. USDPT splits Schedule II money-market funds by CUSIP, mapping mmf-46655r119 (CUSIP 46655R119) to jltxx-jpmorgan (collateral) on both live and static paths while leaving mmf-09250c572 (CUSIP 09250C572) and demand deposits unlinked.",
  },
  {
    adapter: "makina-strategy",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/makina-strategy.ts"],
    rationale: "Maps unallocated USDC base-token balances to usdc-circle; protocol strategy buckets and unknown positions are not treated as token dependencies.",
  },
  {
    adapter: "reservoir",
    reviewer: "Pharos issue #1707 exact USDG-vault review",
    reviewedAt: "2026-11-04",
    sourceFiles: ["worker/src/cron/reserve-adapters/reservoir.ts"],
    rationale: "Maps reviewed stablecoin categories and exact vault identities to their tracked underlying claims, retaining protocol-position risk. Arbitrum block 521297920 (2026-11-04T21:57:16Z), read through https://api-arbitrum-mainnet-archive.n.dwellir.com, binds Gauntlet USDG Premium 0x390c1bb01f3f627144a40617e287d4ce3d5abcfa and Steakhouse USDG Pro 0xbeeff72b77e7584a450e887125f25e8d8819016a asset() to tracked USDG 0x004b506865409877c9fa29bfb1eba929984b9bbc. Exact chain/address matching rejects label-only USDG claims; neither vault counts as stable-bucket cash or immediate PSM capacity. Unreviewed positions remain unlinked. Prior 2026-09-09 disposition retained: Maps the reviewed exact USDAT asset category to usdat-saturn; other collateral and strategy buckets remain unlinked.",
  },
  {
    adapter: "usdai-proof-of-reserves",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/usdai-proof-of-reserves.ts"],
    rationale: "Maps exact liquid reserve token codes PYUSD, USDC, USDT and M0 aliases to canonical tracked assets, leaving hardware-loan DEAL exposure unlinked.",
  },
  adapterReview(
    "usda-independent-assurance",
    "worker/src/cron/reserve-adapters/usda-independent-assurance.ts",
    "Only the examined Invesco book-entry shares under CUSIP 86851T204 map to ustb-superstate as collateral. The USD cash at BitGo is unlinked. Both weights come from the November 30 USDA fair-value schedule.",
    "2026-12-18",
  ),
  {
    adapter: "attestation-pdf-index",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-10-03",
    sourceFiles: ["worker/src/cron/reserve-adapters/attestation-pdf-index.ts"],
    rationale: "Preserves only explicit canonical coin IDs from reviewed per-coin attestation slices; report discovery never infers dependencies. Universal USDU binds https://www.universal.ae/transparency to the exact Crowe August examination, and ZARSC binds https://www.supercoin.co.za/assurance-reports to the exact August Moore ISRS 4400 AUP. Both reviewedReport clocks date balances at August 31, 2026; signing/fetch clocks never replace them. Both issuers publish monthly reserve reports: the next monthly balances are expected within that publication cadence, but no exact next release date is verified. The configured USD bank-deposit and Absa ZAR cash buckets remain unlinked, with no current financial remeasurement, independent runtime report verification or cash redemption capacity. August balances exceed the unchanged 33-day source cap at this review and remain inadmissible until a fresh report is reviewed.",
  },
  {
    adapter: "liquity-v1",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/liquity-v1.ts"],
    rationale: "Preserves only the configured canonical collateral ID from the reviewed single-collateral slice; current LUSD ETH collateral remains unlinked.",
  },
  {
    adapter: "united-por",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-30",
    sourceFiles: ["worker/src/cron/reserve-adapters/united-por.ts"],
    rationale: "Preserves only an explicit configured dependency for the aggregate reviewed bucket. United's current proof-of-reserves source is genuinely single-bucket and does not publish constituent weights, so no token link is inferred.",
  },
  {
    adapter: "yamato",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/yamato.ts"],
    rationale: "Preserves only an explicitly reviewed configured collateral ID; current CJPY ETH collateral remains unlinked.",
  },
  {
    adapter: "zephyr-scanner",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/zephyr-scanner.ts"],
    rationale: "Maps the ZYS yield-reserve wrapper to the fixed canonical ZSD parent; endogenous ZEPH reserve exposure remains unlinked.",
  },
  {
    adapter: "single-asset",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/single-asset.ts"],
    rationale: "Preserves only explicitly reviewed configured canonical IDs on static reserve slices, including the Plume USDC receivable; it does not infer dependencies from labels.",
  },
  {
    adapter: "onre-holdings-csv",
    reviewer: "pharos-live-reserve-upgrade",
    reviewedAt: "2026-09-09",
    sourceFiles: ["worker/src/cron/reserve-adapters/onre-holdings-csv.ts"],
    rationale: "Maps the reviewed Schedule of Assets rows through a fixed table mirroring the sidecar: USDG/sUSDS/syrupUSDC/sUSDe/USYC/USDC to canonical tracked IDs with Kamino lending rows as protocol positions of their upstream assets; T-bills, USCC and cash stay unlinked.",
  },
  adapterReview("tether-transparency-mxnt", "worker/src/cron/reserve-adapters/tether-transparency.ts", "MXNT reads only the exact mxnt data_formatted entry from primary https://app.tether.to/transparency.json, re-opened 2026-10-15. Its total_assets and total_liabilities match the reported issued-token count rather than independently valued MXNT reserves, so collateralizationRatio is omitted. The June 30 shared fiat-token reserve claim remains a 100% unknown, unlinked bucket. Tether legal terms https://tether.to/en/legal/ and aggregate BDO examination do not disclose a dedicated MXNT allocation; no USDT weights or stablecoin links are imported. Live circulation diagnostics are static-validated, not independent composition evidence.", "2026-10-15"),
  adapterReview("chainlink-nav", "worker/src/cron/reserve-adapters/chainlink-nav-core.ts", "USCC binds official Superstate Ethereum token 0x14d60e7fdc0d71d8611742720e4c50e7a974020c to Chainlink oracle 0xaffd8f5578e8590665de561bde9e7badb99300d9 from https://docs.superstate.com/investors/smart-contracts; 2026-10-03 live NAV was 11.772765. It does not reuse USTB-only RedemptionIdle liquidity. FIUSD binds zkSync token 0x2ab105a3ead22731082b790ca9a00d9a3a7627f9 to getPriceFeedOracle() 0xc406104c42211abd1a2cd411ddd071511515bddd; live NAV was 12048.93. Primary Sygnum claim https://forum.arbitrum.foundation/t/sygnum-bank-ag-fidelity-international-fiusd-step-2-application/28779 describes a fiduciary fund-unit receipt, so portfolio scope remains composition-unverified. Neither exact-token NAV creates constituent dependency edges or redemption capacity. mGLOBAL alone declares wallets: on 2026-12-24 its four Midas-registered Ethereum wallets held 4893174.82 aEthUSDC and 1568396.63 USDC, which become usdc-circle collateral rows net of the fund-share NAV.", "2026-10-03"),
  adapterReview("liquity-native-active-pool", "worker/src/cron/reserve-adapters/liquity-native-active-pool.ts", "USDFC pins the official Filecoin ActivePool, TroveManager and PriceFeed from https://docs.secured.finance/usdfc-stablecoin/deployed-contracts.md. Verified getFIL()/getDebt() read native FIL and active-trove debt; fetchPrice() and getTCR(price)/MCR() gate the documented holder FIL redemption in https://docs.secured.finance/usdfc-stablecoin/core-mechanics/redemption.md. Live 2026-10-03 active debt was 190455.538809 USD and collateral ratio 2.661268 versus MCR 1.1; DefaultPool debt is outside this active-pool capacity. FIL remains unlinked, and no Ethereum ETH price or collateral identity from liquity-v1 is reused.", "2026-10-03"),
  adapterReview("coinbase-oned-por", "worker/src/cron/reserve-adapters/coinbase-oned-por.ts", "Ordinary public Coinbase GraphQL GET at https://www.coinbase.com/graphql/query with ProofOfReservesPageQuery, exact ONED/USDC/USD variables and required x-apollo-operation-name header returned200 on 2026-10-03. Reviewed persisted-query SHA256 f26fac8fa11e1fcab64476e3dc605758082acc19b13353841bd78fb57a0ba34a binds complete Base ONED stock to its exact native contract and reconciles the published USDC wallet census; only usdc-circle with wrapper depType is emitted. UTC lastUpdatedAt dates issuer telemetry, not independent financial assurance. Query hash retirement, schema drift, GraphQL partial/errors, non-success HTTP, stale/future dates and incomplete wallet/deployment scope fail closed with coinbase-oned-por:<reason> machine tokens; there is no HTML, stale or partial fallback. The HTML landing page returns403 but is display-only. Exclusive allocation/encumbrance and actionable redemption capacity remain unverified; no capacity is emitted.", "2026-10-03"),
];
