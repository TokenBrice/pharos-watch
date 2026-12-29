// Display copy only. Keep this module outside the offline evaluator import graph.
const QUANTOZ_NOTES = [
  "Quantoz section 27 sets processing windows of 1, 3, 5 or 20 business days by amount, with advance notice for larger requests and separate bank processing."
];

const ALLUNITY_NOTES = [
  "AllUnity gives verified institutions no bank-credit deadline and targets five business days for other holders' compliance checks after document verification."
];

const DOMA_NOTES = [
  "Primary redemption is contractual against Lumina Secure S.A. (Panama) and excludes US, UK, EU/EEA, UAE, and Panama residents under reverse-solicitation terms.",
  "Vault location and custodian are undisclosed in operative legal terms; physical redemption is vault collection only, and the 10-business-day SLA is suspended for custodial, transport, regulatory, or liquidity delays."
];

const MENTO_FPMM_NOTES = [
  "These FX stables are reserve-backed, not CDP debt: redemption is a Mento V2 Broker/BiPoolManager swap into USDm at the oracle rate minus the pool spread, subject to trading limits and circuit breakers.",
  "FX market-hours gating blocks Broker swaps from Friday 21:00 UTC through Sunday 23:00 UTC, on 25 December and 1 January, and from 22:00 UTC on 24 and 31 December.",
  "Live reserve sync now enumerates the coin's Mento Broker/BiPoolManager pool (getExchangeIds/getPoolExchange) each run and reports the current counter-asset bucket depth and pool spread as direct redemption capacity and fee, replacing the prior documented-bound/eventual-only model.",
  "Output declared 2026-07-19: the coin's Broker/BiPoolManager pool pairs the FX stable against USDm (verified on-chain: every FX exchange settles in the USDm token, the rebranded cUSD), so the redemption pays USDm (tracked cusd-celo); declaration was previously blocked on cusd-celo being untracked."
];

const MORPHO_V2_NOTES = [
  "The native holder or allowance-authorized spender can withdraw when sendShares and receiveAssets gates and underlying-token controls permit. The sendAssets gate governs deposits, not withdrawals; interface jurisdiction restrictions are separate from the direct holder route.",
  "Capacity requires current ordinary executable underlying liquidity: idle assets plus the selected liquidity adapter only, without adding overlapping force-deallocatable or in-kind positions. Vault V2 maxWithdraw/maxRedeem intentionally return zero and are not capacity probes.",
  "The configured erc4626-single-asset adapter checks liquidityAdapter() on the exact vault in this run before using morpho-vault-v2 API liquidity. A zero or unreadable adapter bounds capacity to independently observed idle underlying; unreadable idle, stale or rejected telemetry leaves capacity unrated. No static buffer, recorded API observation or full-supply fallback is used."
];

const MORPHO_USDC_NOTES = [
  "Fresh ERC-4626 reserve telemetry reads the USDC currently withdrawable from the vault, as reported by Morpho's API, as current direct redemption capacity; the prior reviewed 5% strategy-buffer ratio is retained only as fallback when live metadata is unavailable."
];

export const REDEMPTION_BACKSTOP_NOTES: Readonly<Record<string, readonly string[]>> = {
  "a7a5-old-vector": [
    "Sections 3.6 and 5.2 allow bank operating hours to limit execution and require operator confirmation before the payment agent transfers proceeds."
  ],
  "aa-falconx-mev-capital": [
    "Pareto epoch credit vault: allowlisted holders request USDC at vault NAV, directly between lending cycles or through Pareto's queue contract during a cycle; payment follows the next cycle and depends on borrower repayment, not on cash held in the vault."
  ],
  "aid-gaib": [
    "The modeled primary redemption rail is the direct burn-and-withdraw contract path, callable by any AID holder not on the deny list; DEX liquidity is the other exit",
    "The deployed redeemer pays USDC 1:1 less the fee, only up to the USDC it holds at that moment, which GAIB refills at its own discretion. At Ethereum block 26691843 (2026-12-23) it held 56,366.07 USDC against 15,969,124 AID, about 0.35% of supply, so modeled capacity is limited to that share. The ratio is a dated reading of the balance, not live telemetry, and it can rise or fall between reviews."
  ],
  "alusd-alchemix": [
    "On-chain state pinned 2026-12-02 via Dwellir RPC (Ethereum block 26544304 0x89f1a44e00f7faf48c313c5cd4ee9adf27e81c97b037379e53111d942b4355d0 / 18:43:35Z, Optimism block 160319128 0x1d896516260e70b773b8d7c6801ba599d3f561354554113c2be4a9484a4738bb / 18:43:53Z, Arbitrum block 529534542 0xa79ee9fc1cbac7385455213705c22bfc5707cc21d9432836a86645425dcda73a / 18:44:01Z) and independently reproduced by Pharos on 2026-12-03 from an issuer-affiliated Alchemix contributor submission (t0rbik, Discussion #2219, PR #2501)",
    "V3 Transmuter rail (Ethereum 0x2584e8b0616b3e750492c9629a3b27679c410cb9; Optimism and Arbitrum 0x693b7594ae0633d9c5574d0da46a040f92f5b281; identical direct-deployment runtime bytecode, 3-of-7 Safe 1.3.0 admin on each chain, no pause switch on createRedemption/claimRedemption). Any holder escrows alUSD in the Transmuter and, as the position vests, claims MYT vault shares worth the vested alUSD at the vault's share price; the vested alUSD is burned at claim. The route is permissionless and needs no debt position",
    "The payout is chain-specific mixUSDC MYT shares from distinct Morpho VaultV2 contracts (Ethereum 0x9b44efca3e2a707b63dc00ce79d646e5e5d24ba5, Optimism 0xaf510a560744880410f0f65e3341a020fbc2ca41, Arbitrum 0xeba62b842081cef5a8184318dc5c4e4aaca9f651), not USDC. Converting MYT to USDC is a second step through the MYT vault and depends on its strategy liquidity, so the outputs are recorded as chain-qualified untracked receipts and not aliased to usdc-circle. Any bad-debt haircut is burned first; if a non-reverting Alchemist redemption supplies fewer MYT shares than the post-haircut claim, the post-haircut shortfall is returned as alUSD (a reverting downstream call reverts the entire claim)",
    "Nominal vesting terms for new positions at the 2026-12-02 blocks: about 120.8 days on Ethereum (870,000 blocks), 90 days on Optimism (3,888,000 blocks), and 152.2 days on Arbitrum (1,095,750 L1-clock blocks); two pre-existing positions opened under earlier longer settings still had up to ~157.5 days remaining at those blocks. A position can be claimed early for the vested share; the unvested alUSD is returned less the live exitFee",
    "New stakes must satisfy totalActiveLocked + amount <= depositCap and totalLocked + amount <= totalSyntheticsIssued. Room left at the 2026-12-02 blocks: Ethereum 49,816.13 alUSD (cap 2,700,000, active 2,650,183.87), Optimism 0 (cap 300,000, active 300,000.00), Arbitrum 10,064.80 (issuance 26,070.78, totalLocked 16,005.98; the cap of 36,043 is not the binding limit). These figures are context only; they move when the admin changes a cap, when stakes are created, claimed or poked, and when V3 issuance changes",
    "Legacy V2 Transmuters across Ethereum, Optimism, and Arbitrum report isPaused() false and hold zero underlying directly, while their shared V2 TransmuterBuffers (Ethereum 0x1eed2dbeb9fc23ab483f447f38f289ca15f79bac, Optimism 0xe99a9a717c60f9639b235ede422c27d60fbeb3b9, Arbitrum 0x00e33722ba54545667e76a18ce9d544130eeabcc) still hold small residual buffer balances (~21.8k across DAI/USDC/USDT/FRAX on Ethereum, ~19.9k on Optimism, ~0.8k on Arbitrum, alongside smaller totalBuffered amounts awaiting distribution). However, the deployed V2 Alchemist implementations unconditionally revert on harvest, repay, and liquidate following the April 2026 V3 migration, so V2 is deprecated with residual buffer balances only and no new collateral flow, and is retired from the modeled route",
    "As of 2026-12-02 Arbitrum V3 is being wound down under AIP-124; its Transmuter is included because it still holds 22 outstanding positions (totalLocked 16,005.98 alUSD, totalActiveLocked 15,995.98 alUSD)"
  ],
  "alusdb-alchemix": [
    "On-chain state pinned 2026-12-02 at Base block 65076908 (0x36199e45530418b718ec679b3b57c47f8a81c8cda39da5a645afd83701d19206 / 10:02:37Z), independently reproducing an issuer-affiliated Alchemix contributor submission (t0rbik, issue #2495, PR #2496).",
    "Verified Base Transmuter 0x5b1c7180c630d3b2b6782df70f43ae5ea80425ba (exact Sourcify match, solc 0.8.28, runtime Keccak 0xbe4a…42b08 — distinct compiler build from Eth/OP/Arb 0xa18f…889f with identical verified Transmuter.sol source; 3-of-7 Safe admin 0x24E9cbB9DdDa1247ae4b4eEEE3C569A2190ac401, no pause switch on createRedemption/claimRedemption). Nominal new-position term is 28 days (12,096,000 Base blocks at 200 ms).",
    "Payout is in Base mixUSDC MYT shares from Morpho VaultV2 0xb8befe5a6941ca4022a52042075ff269c3c67467 (recorded as chain-qualified untracked receipt asset:base:mixusdc), not USDC. The MYT-to-USDC vault exit is a separate hop that this route does not model.",
    "transmutationFee (0 bps at review) and exitFee (100 bps on unvested alUSDb) are both admin-mutable up to 10,000 bps and read live at claim. Bad debt in the Alchemist scales the transmuted amount down pro rata at claim; if a non-reverting Alchemist redemption supplies fewer MYT shares than the post-haircut claim, the unpaid remainder is returned as alUSDb (a reverting downstream call reverts the entire claim)."
  ],
  "apxusd-apyx": [
    "Retail users primarily access apxUSD via the Curve pool, while direct minting and redemption are reserved for whitelisted participants who rebalance the market",
    "Output reviewed 2026-10-01: the product docs state 'the protocol liquidates preferred shares to USDC to settle redemption obligations; holders do not receive preferred shares directly.' The direct payout is USDC, not the reserve share basket or an assumed USDC/USDT choice. No basket weights are required.",
    "Terms reviewed 2026-10-07: Redemption Value reflects preferred-share liquidation and may include spreads/offchain execution expenses without a public numeric maximum. Neither rapid processing nor the USDC output establishes a finite completion SLA or bounded cost.",
    "Apyx's June 2026 post-mortem describes minting and redemption as manual and KYC-gated: preferred shares are sold through a brokerage, proceeds are wired and converted to USDC. No completion time is published. A role-gated contract on Ethereum (0xebef87e7e8b3f006193007ea5d7d48e3e7ef934e) also takes apxUSD redemption requests and pays USDC after a 30-minute delay, but by 2026-12-22 it had executed one 50 apxUSD redemption and held about 1,800 USDC."
  ],
  "apyusd-apyx": [
    "The specialized observer bounds newly funded UnlockReceipts from currently idle apxUSD, excluding existing receipt escrow and vested yield. Owner claims begin after the current three-day minimum; the current zero receipt-fee target is 20 days. Governance curve changes also apply to existing receipts, with a hard 90-day maximum. This is queued, not atomic, and all-in gas and downstream apxUSD valuation remain unproven.",
    "Failed receipt guards or unavailable same-run apxUSD valuation leave direct capacity unavailable; generic asynchronous reserve idle cash is not a fallback.",
    "Any holder can redeem apyUSD for apxUSD through the queue; only deny-listed addresses are refused. Redeeming apxUSD itself with the issuer still needs approval.",
    "UnlockReceipt, which holds the apxUSD of pending redemptions, is upgradeable. On 2026-12-23 the 4-of-6 Apyx admin Safe could reassign its upgrade permission with no enforced delay, while the same change on the vault carries a three-day delay."
  ],
  "arcusdc-galaxy": MORPHO_V2_NOTES,
  "armusdcs-wintermute": MORPHO_V2_NOTES,
  "asusdf-astherus": [
    "asUSDF is the yield-bearing asToken wrapper over USDF; withdrawals return USDF after the documented T+1 hour / two-hour waiting period.",
    "Downstream par-exit quality then depends on USDF's own USDT redemption route.",
    "Capacity correction researched 2026-10-20: no 50% strategy-buffer bound is published in the cited issuer sources; backing balances and documented waiting periods do not prove executable withdrawal capacity."
  ],
  "audd-novatti": [],
  "audf-forte": [
    "Forte documents 1:1 minting and redemption into Australian dollars for approved account holders, with payouts directed to verified bank accounts rather than through an instant onchain rail",
    "Reserve reports are published as static monthly PDFs, so Pharos treats AUDF as documented-bound eventual issuer redeemability rather than a live measured buffer"
  ],
  "audm-macropod": [
    "Macropod legal materials describe AUD bank-account redemption for approved clients; manual processing can use best efforts for next-business-day ADI instruction when instant rails are unavailable",
    "Macropod's redemption guide sets a minimum of AUD 50 per redemption. Requests received by 4:30 PM AEST/AEDT on a business day are processed that day, and later requests on the next business day"
  ],
  "audm-mento": MENTO_FPMM_NOTES,
  "audx-aussie-dollar-token": [
    "Section 6 of the Terms of Token Sale allows several business days to complete AUDX redemption.",
    "Direct redemption needs a verified account and at least 100,000 AUDX (AUD 100,000), per section 6 of the Terms of Token Sale and White Paper v1.8 (read 2026-12-23)."
  ],
  "ausd-agora": [
    "Agora targets redemption within 48 business hours normally or 96 under stress and may delay redemption. Neither target guarantees bank receipt."
  ],
  "autousd-auto-finance": [
    "Fresh ERC-4626 reserve telemetry reads the autopool's idle USDC balance as current direct redemption capacity; the reviewed 5% strategy-buffer ratio is retained only as fallback when live metadata is unavailable."
  ],
  "avusd-avant": [
    "Avant documents avUSD redemption into USDC through a signed request that Avant processes and settles automatically, often within hours and taking up to seven days depending on liquidity and other conditions; the avUSD must stay in the holder's wallet until then",
    "The conditional waiting period is not an independently proven maximum to completed same-notional output. V9 retains an explicit settlement gap"
  ],
  "axcnh-anchorx": [
    "AnchorX Group's public Terms of Service limit platform subscription and redemption services to Professional Investors as defined in Part 1 of Schedule 1 of the Hong Kong SFO; this is not an ordinary-holder access guarantee.",
    "The 1:1 CNH redemption description is not a USD payout promise, scored-notional capacity certificate, settlement SLA, or zero-fee commitment. The public portal requires account login."
  ],
  "bbqusdc-steakhouse": MORPHO_USDC_NOTES,
  "bbqusdc-steakhouse-v2": MORPHO_V2_NOTES,
  "bnbusd-sigma-money": [
    "Sigma Money PoolManager.redeem(pool, debts, minColls) on BSC burns caller bnbUSD (minimum 100 bnbUSD) and pays pool collateral at the oracle redeem price minus a 50 bps fee, capped at 20% of each tick per call (maxRedeemRatioPerTick = 200,000,000 / 1e9). A pool whose debt is at least its collateral value rejects redemption: the under-collateralized WBNB long pool (0x31c464cfe506d44ceaa86c05cdbb94b5c94f70fb) reverts ErrorPoolUnderCollateral. Only SY-clisBNB (0x8b98563d66b74e5a644bff78fc72c86bba847a29, unwrappable to slisBNB) from the SY-clisBNB long pool (0xe8a16f808412c4341f692b49c81d64c374187b7d, 4,356.29 bnbUSD of debt at BSC block 140904630, 2026-12-22) can be paid out, and only while the below-peg gate described in the next note is open.",
    "Redemption is conditionally gated by PoolConfiguration.isRedeemAllowed() (below-peg threshold 0.998, which read false at BSC block 136026125 when Curve price was 1.0002). At BSC block 139719167 (2026-12-16T17:12:23Z) both pools' priceOracle() pointed to replacement oracle 0x98d381b4eebc6394274a1f8edbc70a710d9072b7, whose getPrice(), getLiquidatePrice() and getRedeemPrice() returned the Chainlink BNB/USD value 419.25794386; the original BNBPriceOracle contracts still revert expired because Binance Oracle BNB/USD has not updated since 2026-10-14T07:46:07Z, but the pools no longer read them. The replacement oracle reads the same Chainlink BNB/USD feed for both of its price inputs, and executable same-notional telemetry has not been observed, so route status remains unknown and capacity unquantified."
  ],
  "bold-liquity": [
    "Fresh live reserve metadata reads Liquity v2 ActivePool branch debt as the current direct redemption-capacity bound; if that on-chain snapshot is unavailable, the route is left unrated instead of using a full-supply fallback"
  ],
  "bread-bread-coop": [
    "Permissionless 1:1 atomic burn() on Gnosis Chain backed by live Savings xDAI maxWithdraw(BREAD) escrow telemetry (100.19% collateralized at block 49496158); surplus yield above totalSupply goes to Bread Cooperative YieldDistributor.",
    "Output is native Gnosis xDAI; downstream xDAI-to-Ethereum bridge settlement remains governed by parent xdai-gnosis."
  ],
  "brl1-brl1": [
    "BRL1 describes PIX interoperability but sets no deadline for credit to the partner's bank account after a burn."
  ],
  "brla-brla-digital": [
    "Native multichain fiat-backed BRL stablecoin; KYC-gated primary mint and redeem rail via Avenia",
    "Platform terms section 5.6 describes normal transaction settlement within two business days, with explicit longer-delay exceptions for liquidity, blockchains, banks and intermediaries. This is not an unconditional end-to-end bank-credit SLA. Sale proceeds are paid by PIX to matching account-holder details (sections 5.3-5.4). Reviewed 2026-10-09 by Sol curation campaign 2026-10-09 (Lane33Hyperithm).",
    "Public quote examples are illustrative; FIAT_IN is a BRL deposit-account limit, not funded BRLA redemption capacity. Preserve the existing bounded terms gaps for capacity, settlement and cost; no same-day guarantee, numerical fee or capacity curve is established by these documents."
  ],
  "brlm-mento": MENTO_FPMM_NOTES,
  "brlv-crown": [
    "Crown's binding terms updated September 18, 2026 describe standard BRL redemption for approved users with cutoff-dependent T+1, T+2, or T+3 business-day targets and final settlement up to three business days, subject to banking and reserve-liquidation constraints. Pharos retains the conservative 14-day modeled route horizon; these terms do not establish atomic liquidity or measured same-notional execution capacity."
  ],
  "brz-transfero": [
    "The BRZ Holder Terms v1.0, effective December 15, 2026, set no issuer redemption fee and require onboarding with an Authorized Distributor or, where permitted, the issuer. They give no payout deadline or funded capacity, so Pharos publishes neither."
  ],
  "buck-bucket-protocol": [
    "Reviewed 2026-12-22: at Sui checkpoint 358874000 the V1 Reservoirs that pay USDC and USDT for BUCK held 0.000581 USDC and 0.036843 USDT, so this route had no usable payout balance. The remaining stablecoin path is the fee-free 1:1 migration to USDB followed by the USDB PSM, which then held 2,421.44 USDC and 33,989.20 USDSUI. Those are USDB balances, not dedicated BUCK payout capacity."
  ],
  "buidl-blackrock": [
    "Restricted to qualified purchasers under SEC Reg D; redemptions processed through Securitize platform",
    "Modeled as days because the cited sources do not establish a completed same-day payout SLA across the full supply; separate conditional liquidity facilities do not guarantee full-supply T+0 settlement."
  ],
  "busd0-usual": [
    "Before June 11, 2028 (Usd0PP.getEndTime() = 1844335800, 2028-06-11T11:30:00Z), 1:1 redemption requires recombining bUSD0 with rt-bUSD0 or paying the USUAL fee; bUSD0-only redemption is modeled as documented-bound eventual capacity settling at maturity (48,943,800s from 2026-11-23T00:00Z)",
    "Secondary-market exits, the governance floor redemption (0.92 floor) and the USUAL-fee early exit are excluded from the modeled route"
  ],
  "cadc-cad-coin": [
    "Loon executes accepted orders as soon as commercially reasonable and allows for payment-system and compliance delays.",
    "Only Authorized Participants approved by Loon can redeem directly from CADC Reserve Trust; other holders redeem through an Authorized Participant."
  ],
  "cadd-cad-digital": [
    "Section 3.3 targets wire initiation within four business hours subject to cutoff and trustee authorization. Final bank credit can take longer.",
    "Modeled as CAD Digital issuer redemption to approved participant or registered end-user bank accounts, not as permissionless on-chain CAD liquidity."
  ],
  "cadm-mento": MENTO_FPMM_NOTES,
  "cash-phantom": [
    "Bridge allows two business days to process redemption after confirming compliance, subject to delays beyond its reasonable control."
  ],
  "cdp-enosys": [
    "Modeled as a Liquity V2-style collateral redemption route on Flare; lowest-rate troves are redeemed first when CDP trades below peg.",
    "Output-only correction reviewed 2026-10-20 at Flare block 72587009 (2026-10-20T22:23:33Z; hash 0x5dbc01dcb1ef538f77ddf676f7d368e6d25c1b3725d5ef649a6dafc55f301af5; observed 2026-10-20T22:23:35.904Z): CollateralRegistry 0x9474206bc035d03d142264fd9913d1d51246d3ac retains verified implementation 0x9cbb9b5376f2ecf281ff66bba8fe2d70f48138f4. totalCollaterals() is 4 and getToken(0..3) returns the exact FXRP, WFLR, stXRP and sFLR collateral tokens. The original route review start is retained. Gross branch debt and collateral are diagnostics, not proof of eligible-Trove same-notional execution: the redemption loop filters redeemable branches, truncates requests to unbacked debt when nonzero, and is iteration-limited.",
    "Pause control read 2026-12-23 at Flare block 77479491: a branch can be paused by its TroveManager owner (the 2-of-6 Safe 0xdedda08961216adb9ca09b88986d110127b24270 for FXRP and WFLR, EOA 0xfc75f3c7dba8decd0f5c923fe577bf2ff111bce4 for stXRP and sFLR) or, on FXRP and WFLR, by pauser EOA 0xd96cd8a2e83cb1617266627f3c2f9ed14690bab0. A registry redemption reverts as a whole when any part of it is allocated to a paused branch. No branch was paused at that block."
  ],
  "cetes-etherfuse": [
    "Etherfuse offers instant CETES redemption within its liquidity float and T+1 beyond it during market hours; modeled as days because the supply-full route can exceed the instant float."
  ],
  "ceur-celo": [
    "Mento V3 documents EURm as Reserve-backed. Two Celo FPMM pools are measured at one block: EURm into USDm (tracked as cusd-celo) and EURm into axlEUROC (Axelar-bridged EURC), each at the oracle rate minus fees during FX market hours.",
    "At Celo block 86211186 (2026-12-24T11:32:24Z) the axlEUROC pool 0x3aA7c431C06B10F7422e69d3E69b66807A6aF696 held 55,113.61 axlEUROC and charged 50 bps (30 LP plus 20 protocol), against 25 bps on the USDm pool. axlEUROC is valued in dollars through the EUR/USD feed of that pool's own Mento oracle adapter. The higher of the two fees is reported for the route, and the fee and capacity of each pool are kept with the reading.",
    "Each FPMM requires a current quote for immediate capacity. Scheduled closures can retain a delayed inventory bound subject to trading limits and the independent breaker check."
  ],
  "cgo-comtech": [],
  "cgusd-cygnus-finance": [
    "Cygnus docs describe a request-and-claim withdrawal queue represented by NFTs, with normal completion in 5-7 days and no published min/max withdrawal size. On chain, requests are finalized only when an oracle report is posted; the last report was on 2026-10-05 and requests made since then were still pending on 2026-12-22."
  ],
  "chfau-allunity": ALLUNITY_NOTES,
  "chfm-mento": [
    "Mento CDP-backed FX stables are modeled as on-chain collateral redemptions into USDm collateral rather than issuer fiat redemption.",
    "Live reserve sync checks FPMM payout inventory, trading limits and a same-block quote. A scheduled FX closure can publish a delayed inventory bound after an independent breaker check. Immediate capacity requires a successful quote after reopening.",
    "Output declared 2026-07-19: Mento V3 CDP docs name USDm as the collateral asset of the FX-stable CDP/FPMM path, so the redemption pays USDm (tracked cusd-celo), mirroring the jpym-mento precedent; declaration was previously blocked on cusd-celo being untracked.",
    "CHFm can also be redeemed for USDm directly through the Mento CDP CollateralRegistry, at a 0.5% base fee that rises with the share of supply redeemed (read 2026-12-23), and a USDm/CHFm pool trades on Monad. Neither is counted: the scored route is the cheaper Celo FPMM."
  ],
  "cjpy-yamato": [
    "On-chain redemption pays 1 JPY worth of ETH per CJPY, but only from pledges below the 130% minimum collateral ratio, lowest first; when no pledge is below it, nothing is redeemable"
  ],
  "cngn-compliant-naira": [
    "Section 2 requires WrappedCBDC to initiate a naira transfer after the burn but sets no deadline for bank credit."
  ],
  "copm-mento": MENTO_FPMM_NOTES,
  "copm-minteo": [
    "Businesses request manual onboarding and must pass Minteo's AML/KYC approval. The API supports redemption only from the customer's own wallet to the customer's own bank account; third-party payouts are a separate service.",
    "The published minimum for both tokenization and redemption is COP 10,000. No static minRedeemUsd conversion is authored, and gross 1:1 COP redemption does not imply a dollar payout or a zero-cost route.",
    "The reserve report corroborates historical backing, not immediately executable redemption inventory. Minteo's standing 1:1 COPM redemption policy supports only eventual value. Current openness, executable capacity, bank-credit timing and all-in fees remain unknown."
  ],
  "cscbusdc-clearstar": MORPHO_V2_NOTES,
  "ctusd-citrea": [
    "Fiat-backed via MoonPay; an authorized issuer account mints and burns ctUSD through M0's IssuerGateway, and the token contract holds no reserve asset",
    "MoonPay commits to commercially reasonable efforts and schedules processing after compliance checks without a completed payout deadline.",
    "Holders have no on-chain redemption call: the IssuerGateway burns only the balance of an account with the issuer role. Eligible customers redeem through their MoonPay account under MoonPay's terms."
  ],
  "cusd-cap": [
    "Cap docs describe cUSD as always redeemable against the underlying reserve basket, with dynamic interest rates preventing full utilization so withdrawals remain atomic",
    "At Ethereum block 26481069 (2026-11-23T23:17:35Z; hash 0x3b55da302cb4986b9fc9d5915a9033434709f06086a050f4c5ebddb66abd2386), the cUSD vault assets() list contained only USDC (0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48); WTGXX (0x434558cb1ebe9950e8a66f1ef8a15a473dce7d8c) is no longer in assets() and reads totalSupplies=0, availableBalance=0. USDC reads totalSupplies=54,106,132.708337, totalBorrows=46,862,291.661367, availableBalance=7,243,841.046970, paused()=false, getRedeemFee()=0."
  ],
  "cusd-celo": [
    "Mento V3 documents USDm (the tracked cusd-celo asset) as Reserve-backed, while its direct FPMM swap route returns the configured counter asset at the oracle rate minus fees.",
    "Live reserve sync checks the two reviewed V3 USDm/USDC and USDm/USDT pools at one block. Capacity is below output inventory and stored reserves, and is admitted only when both token trading limits and the oracle quote support that amount; the highest pool fee is reported."
  ],
  "cusdo-openeden": [
    "cUSDO is the non-rebasing wrapper over USDO and can be wrapped or unwrapped on demand at the current conversion rate",
    "The wrapper leg is immediate; downstream primary-market USDO redemption remains governed by OpenEden's own issuer flow",
    "Fresh ERC-4626 reserve telemetry reads the wrapper's idle USDO balance as current direct unwrap capacity; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "dai-makerdao": [
    "Fresh Sky reserve telemetry uses current PSM USDC balance as immediate capacity; fallback retains the reviewed 33% heuristic when live metadata is unavailable"
  ],
  "deuro-deuro": [
    "The modeled holder exit is the permissionless StablecoinBridge burn rail, not position collateral: each bridge burns dEURO and atomically transfers its configured Euro stablecoin after decimal conversion.",
    "Live reserve sync identity-gates the nine bridges in the live basket (the documented registry, with the replacement EURC bridge 0xdcc4835b34b4c05eb28b8defac4d03d00842c2df in place of the emptied 0xB4fF7412f08C22d7381885e8BdA9EE9825092fd1) against their exact underlying token, underlying decimals, the tracked dEURO contract, and dEURO isMinter(bridge), then sums idle underlying inventory. Any failed read or identity mismatch withholds the entire redemption telemetry block; there is no supply-ratio or fixed-USD fallback.",
    "Verified at Ethereum block 25737329: EURT 0; EURS 0.51; VEUR 0; EURC 456,236.347273; EURR 0; EUROP 0; EURI 0.121078948117731513; EURE 56.444074572681000575; EURA 0.013878229134009314. All eur() and dEURO() identities, token decimals, and isMinter checks passed; total idle inventory was 456,293.436304749932741402 EUR. This reading omits the replacement EURC bridge 0xdcc4835b34b4c05eb28b8defac4d03d00842c2df, which held a further 27,694.045373 EURC at the same block.",
    "Capacity is stored in USD as required by reserve-sync metadata. The adapter derives EUR/USD from the same dEURO price payload as price.usd / price.eur, avoiding a false 1 EUR = 1 USD assumption; the live review reference was 1.150811321981997 USD/EUR ($525,107.65 capacity).",
    "The basket remains unresolved under the July 2026 completeness rule. EURS, EURC, EURR, EUROP, and EURI map to exact tracked deployments; EURT, VEUR, EURA, and the legacy Ethereum EURE token at 0x3231...273f do not, so publishing only the five tracked members would falsely resolve the nine-member route.",
    "Blockscout verified six bridge deployments as StablecoinBridge with the fee-free burn path; Sourcify exact runtime/creation matches verified the three deployments absent from Blockscout source (EURR, EUROP, EURA)."
  ],
  "dgld-gold-token-sa": [],
  "dllr-sovryn": [
    "Mynt was designed to convert DLLR 1:1 into holder-selected DOC or ZUSD, not a proportional basket. Both conversions are stopped by the ZUSD halt; DOC is not a currently working alternative. Output identities are retained for diagnosis, without payout weights or executable capacity.",
    "Re-reviewed November 12 at Rootstock block 9406049: both redeem(1 DLLR) calls revert with Zero: emergency shutdown. Fresh successful funded requests, restored implementation and reconciled reserve/output valuation are required before reopening this channel; raw DOC backing alone cannot prove it works."
  ],
  "doc-money-on-chain": [
    "Money On Chain documents a permissionless DOC -> RBTC redemption path for the BTC-backed system, so Pharos models the direct collateral exit rather than relying only on secondary-market liquidity",
    "Fresh reserve telemetry reads MoCState.freeDoc() — the DOC amount currently redeemable through redeemFreeDoc — identity-bound to the tracked DOC token through the MoC connector; the 95% documented ratio applies only when the live read is unavailable.",
    "Verified 2026-08-12: MoCState 0xb9C42EFc8ec54490a37cA91c423F7285Fa01e257 returned freeDoc() = 2,874,833.75, its connector() and the connector's docToken() resolved to the tracked Rootstock DOC deployment, and the probe's pause target read false. The documented fallback stays because DOC is also deployed on Arbitrum and Ethereum while only the Rootstock-local balance is redeemable, and Rootstock exposes a single public RPC."
  ],
  "dola-inverse-finance": [
    "Modeled against the USDS PSM rail rather than full-system FiRM debt unwinds; the route never claimed that full DOLA supply is instantly redeemable",
    "Capacity correction 2026-08-12, re-pinned 2026-10-29: the prior reviewed 8% PSM-share bound was stale and is removed. Two deployments exist. The original PSM 0x4dfd662622d766304cb539e66f893c4defa19398 (deployed 2025-08-10) was drained on 2025-12-10 — at block 25736814 it read `supply() = 0` and `getTotalReserves() = 0` with zero balances of both tokens — and is historical. The canonical PSM 0x1d02f2841afa3cc20435a8c804c24deac5f30dfa has been live since proposal 343 executed 2025-12-20 (block 24051640; the PSM Fed 0x67fc21332d24fc5250a3b7fc988191ad7f38f9cc `psm()` points to it); at Ethereum block 26296822 it read `supply() = 0`, `getTotalReserves() = 0` and `sellFeeBps() = 20` while holding 200,000 DOLA of buy inventory. `sell()` reverts at any size while `supply() = 0`, so sell capacity arises only from prior USDS -> DOLA buys.",
    "Capacity is therefore live-only. Fresh telemetry reads the PSM's current reserves as the direct redeemable bound, and when that read is unavailable the route is left unrated rather than falling back to the phantom static share the empty contract cannot honor."
  ],
  "dusd-alto": [
    "Anyone can buy frxUSD with DUSD through this module, while minting through it is permissioned. Capacity is the frxUSD it held at Ethereum block 26689456 (2026-12-22). The public USDC PSM was closed on 2026-05-18."
  ],
  "dusd-dialectic": [
    "At Ethereum block 25899375 the DirectDepositor and AsyncRedeemer whitelists were disabled and both sanctions checks were enabled. The current on-chain route is permissionless for addresses that pass those checks, while the Risk Manager retains authority to re-enable either whitelist.",
    "The reviewed AsyncRedeemer sanctions-check implementation advances sequential request IDs and charges no redemption fee, but the Machine Terms provide no contractual queue priority and no perpetual zero-fee covenant.",
    "A DUSD buyback request is not a contractual redemption right, may remain unfilled indefinitely, and has only a 48-hour minimum finalization delay rather than a maximum settlement SLA.",
    "The access model records the currently executable contract path. Holder eligibility remains issuer-discretionary because the published Machine Terms retain Verified-User admission, suspension, and revocation, with no promised appeal SLA. U.S. persons and other Prohibited Persons or Jurisdictions are ineligible, and EU/EEA-originating transactions may be refused.",
    "Settlement is available only in Ethereum USDC after the operator frees accounting-token liquidity; there is no committed alternate settlement asset, and the operator may cease the Machine without notice.",
    "Fresh Makina route telemetry computes currently available queue liquidity as max(0, the Machine's idle Ethereum USDC minus the USDC liability of DUSD shares locked in the AsyncRedeemer). Because finalization is operator-batched and has no proven maximum completion bound, an open route is published as unproven settlement capacity rather than a measured zero-capacity exit. If the same-block onchain proof fails validation, the route remains missing-capacity rather than falling back to AUM, full supply, deployed positions, or a static ratio."
  ],
  "dusd-standx": [
    "Payout identity reviewed 2026-09-30: StandX's product FAQ says holders get back USDT/USDC after redemption; the multi-output route retains conservative stable-basket semantics.",
    "USDT is redeemable 1:1 before fees; USDC is priced at redemption, and issuer terms pass adverse reserve losses through pro rata. A choice of payout is not a weighted basket.",
    "Source correction 2026-10-20: withdraw the unsupported documented-bound 5% stability-reserve capacity and inherited same-day settlement. No reserve percentage, full-supply executable capacity or unconditional rolling settlement maximum is established by the current cited sources.",
    "Fee reviewed 2026-10-03: the governing User Terms fix the redemption reimbursement charge at 10 bps and the product FAQ agrees; separate product redemption prose describing a market-variable fee is inconsistent with both and is not given precedence over the legal terms.",
    "All yield ended October 15, 2026 and new minting closes October 20. The issuer continues to accept holder redemptions until January 31, 2027 and schedules all final seven-day requests to complete by February 7. Its own PancakeSwap/Raydium liquidity will be removed January 31; this notice does not declare the current redemption route suspended."
  ],
  "earnusd-lido": [
    "The direct producer observes the actual Mellow modular-vault queues, distinct from Ember eEARN; no ERC-4626 or nonexistent live-reserves adapter is required.",
    "USDC async queue 0x9e36a74fe278906a76e7615263e46a83fc40c47f locks holder shares and claim(receiver,timestamps) pays only funded processed batches belonging to the caller. Burn pause, global lockup and account blacklisting remain applicable.",
    "USDC sync queue 0xe0eee7e956a94bd00546d9ca07e5012f11a5059d requires a usable oracle report, liquidity and rolling-limit headroom. That rolling limit was set to zero at Ethereum block 26549340 (2026-12-03) and still read zero at block 26688780 (2026-12-22), so sync redemptions revert unless the limit is raised. Its maxAge=86400 is price staleness, not settlement; the API average 216000 seconds (60 hours) is not a maximum. No full-supply, zero-capacity, fixed fee or measured-unwind credit is inferred."
  ],
  "eearn-ember": [
    "The holder path submits a request to an operator-processed queue. The reviewed route therefore publishes queued settlement; no positive capacity is eligible for the shared 300-second horizon without a bounded completion path.",
    "Fresh specialized telemetry pins the vault, validator, protocol-config proxies and implementations, reads pause/queue state and the current admin-configurable fee, and keeps idle USDC diagnostic-only. Identity or state-read drift fails closed with no static capacity fallback.",
    "Fee reviewed 2026-10-07: withdrawalFee(vault) measured 5 bps at Ethereum block 26142848. That historical reading is not a permanent schedule; stale, failed or inadmissible live fee evidence leaves the fee unquantified. Standard ERC-4626 redeem/withdraw are disabled and preview conversion is not the validator's charged fee.",
    "Holders can also swap eEARN for USDC in one transaction through Ember AtomicLiquidity on Ethereum (0xb6DF89360A0BFcebde4392429E0c88D793ab676d, swapEmberShares). It is open to any non-blacklisted holder while its withdrawal allow-lists are empty. The base fee is 20 bps and rises with utilization. A further 10% is held back, and the operator later decides how much of it to release. Swaps start at 100 USDC and are limited by the module's own liquidity, about 192,000 USDC before fee and holdback on 2026-12-22. This is not capacity for the whole supply and is not counted in the queued route."
  ],
  "emxn-telcoin": [
    "Telcoin's verified-customer issuer rail redeems eMXN 1:1 for the applicable reference currency through the official wallet; MXN remains an unresolved fiat output rather than a tracked stablecoin.",
    "Standard processing is 1–3 business days, with requests above $2,000 potentially taking 3–5 business days or longer; the $1 minimum and $2,000 transaction maximum remain compliance controls.",
    "supply-full is eventual issuer-term capacity only: no current eMXN reserve or executable-capacity telemetry was published."
  ],
  "ethenausdc-steakhouse": MORPHO_V2_NOTES,
  "eur0-usual": [
    "Modeled as the Usual dApp basket redemption route into eligible euro-denominated RWA collateral, primarily Spiko EUTBL, rather than a direct fiat EUR issuer rail.",
    "Output declared 2026-07-19: the Usual EUR0 product docs state redemption burns EUR0 to receive euTBL (Spiko EU T-Bills MMF) at par on the permissioned route, and the tech docs list EUTBL by Spiko as the sole EUR0 collateral entry; the permissionless Swapper Engine leg settles in EURC subject to liquidity and is not the modeled route.",
    "Fee bound declared 2026-08-24 from the Usual EUR0 page updated 2026-02-16: the modeled permissioned direct route burns EUR0 for euTBL at par minus 3 bps. The separate permissionless EURC route can queue for T+1 to T+5 when buffers are empty and is not used for this cost bound.",
    "Source-scoped correction, verified 2026-10-20: the modeled direct euTBL path is restricted to Spiko Permission Manager allowlisted addresses and requires KYC/KYB. It must not inherit permissionless basket access from the separate EURC Swapper Engine path. Original output, fee and capacity review starts remain unchanged; no new capacity or settlement bound is asserted."
  ],
  "eurau-allunity": ALLUNITY_NOTES,
  "eurc-circle": [
    "Catalog correction 2026-12-04: Circle's USDC/EURC redemption structure effective on or after October 19, 2026 charges no Circle fee on Standard (formerly Basic) redemptions and 5 bps on gross Express (formerly Institutional) redemptions, retires the prior Standard tier and removes the Net Redemption Overage from all tiers. The V9-only 5 bps issuer-fee ceiling covers the Express maximum without assuming Net Mint Redemption Credits or that the zero-burn-fee EEA cohort pays it. The March 15, 2026 schedule's 5 bps base plus 5 bps overage no longer applies.",
    "Circle and its banking partners charge no outgoing redemption-wire fee; any receiving-bank fee is a third-party cost outside the issuer-fee ceiling, not asserted zero. No capacity, holder cohort or settlement promise changes. Fresh producer evidence is required to replace captured undisclosed fee evidence.",
    "Circle quotes Standard processing as two business days before bank settlement; Express processes near-instantly, also before bank settlement, and its fee is on gross redemption. Net Mint Redemption Credits are conditional on net minting and are not a universal exemption. Near-instant processing does not establish final bank-receipt timing."
  ],
  "eurcv-societe-generale-forge": [
    "White paper describes issuer-side redemption subject to KYC/AML and permitted-transferee checks.",
    "The five-business-day deadline is acknowledgement, not payout. Transfer is due no later than the last Business Day of the month following successful compliance controls; those controls are not time-bounded. No guessed elapsed-second or fixed-business-day completion scalar is asserted."
  ],
  "eure-monerium": [],
  "euri-banking-circle": [
    "Five Luxembourg Business Days after receipt applies only to a completed-KYC holder whose EURI reached the burn wallet. Condition 13.1 specifies receipt-day notice, not an undisclosed intraday cutoff. Calendar admission takes the maximum end-of-day completion over the full reviewed 365-day horizon, including weekends, holidays and DST; no bound is claimed for initial requests with unresolved prerequisites."
  ],
  "europ-schuman": [
    "Schuman allows execution through the next business day after a valid request, subject to checks. Its retail redemption procedure can take five business days or longer for discrepancies."
  ],
  "eurq-quantoz": QUANTOZ_NOTES,
  "eurs-stasis": [
    "STASIS initiates the euro bank transfer after receiving EURS in its treasury wallet and gives no deadline for bank credit."
  ],
  "eurw-newrails": [
    "Eligibility: Any natural or legal holder after identity, wallet-control and own-name SEPA-bank-account verification; customers use the platform, other holders may onboard or contact eurw@newrails.xyz.",
    "Minimum: Undisclosed",
    "Documented full-holder entitlement is eventual-only, not permissionless execution or immediate full-supply liquidity. No numeric settlement SLA or minimum is published; the recovery plan's 60-day endeavor is not a normal payout guarantee."
  ],
  "eusd-electronic-usd": [
    "Redemption requires receiving the underlying basket composition rather than selecting a single stablecoin output",
    "eUSD is a Reserve Yield DTF (RToken). Its redeem function takes no fee and pays the pro-rata share of the current basket, so the reviewed ceiling is 0 bps.",
    "Capacity became live-only 2026-08-12, matching the USD3 treatment: the route migrated to the Reserve DTF adapter, which reads the RToken's own `redemptionAvailable()` throttle each run as the direct redeemable bound, so the prior documented-bound full-supply model is removed with no fallback. The throttle refills over time and shrinks as it is drawn down, so no static supply figure represents it and an unavailable read leaves the route unrated rather than restoring full supply.",
    "Verified at Ethereum block 25737172: `redemptionAvailable()` returned exactly 5,000,000.00 against a supply of 22,834,920.56, and the basket handler reached through the RToken's own `main()` reported status SOUND (0). The throttle is therefore binding at roughly 22% of supply, which is what the full-supply model had been overstating."
  ],
  "eusd-telcoin": [
    "Sections 19.2 and 19.3 defer processing after 4 PM Central to the next business day and require USD transfer for completion."
  ],
  "eutbl-spiko": [
    "Modeled as account-gated fund-share redemption at NAV; instant withdrawals are eligibility-limited and standard withdrawals remain bank-rail dependent.",
    "Capacity is documented eventual-only redeemability. NAV, class totals and dated gross bank-cash positions are backing diagnostics, not funded withdrawal commitments. Authenticated instant availableAmount is investor/bank/day scoped, was not observed here and cannot be multiplied across holders or treated as coin-wide capacity; bankSupportsInstant without an actual bank ID is not bank confirmation, and EUR amounts require contemporaneous admitted FX."
  ],
  "fdusd-first-digital": [
    "Fee-source recovery used publisher-branded Webflow bodies because canonical First Digital Labs pages returned HTTP 403. Current canonical-body equivalence has not been established; no zero-fee qualification is assumed for the modeled holder/request, and aggregate fee cost remains unresolved."
  ],
  "feusd-felix": [
    "Fee-only correction reviewed 2026-10-20: Felix documents min(0.5% + baseRate, 100%), not a generally fee-free route. Fresh reserve metadata may supply the current on-chain fee; the documented formula alone is not an evaluated same-notional cost or executable capacity. Original route review start is retained."
  ],
  "fidd-fidelity": [
    "Fidelity generally credits cash almost instantly but allows two business days for redemption and warns that some requests take longer."
  ],
  "fliteusd-fluid": [
    "Verified Ethereum FluidLiteVault redeem() executes synchronously against the Fluid fUSDC buffer subject to _withdrawalFeeBPS (5 bps at block 26506658, configurable up to 50 bps) and isWithdrawalsPaused(). Raw USDC.balanceOf(vault) is always zero, so executable capacity and net haircut are measured by the certified erc4626-instant execution observer rather than raw idle USDC reserve telemetry.",
    "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."
  ],
  "frnt-wyoming": [
    "Eligibility: Direct issuance/redemption restricted to approved KYB Licensed Service Providers. Ordinary retail exit is through an LSP; Commission direct-holder fallback applies only under the rules’ specified conditions.",
    "Minimum: Not publicly disclosed in retrieved issuance/redemption materials.",
    "The statutory dollar claim per token is eventual only. Negative Treasury bill rates or a trust shortfall can substitute liquidation value, capped by trust assets per outstanding token. No state guarantee applies.",
    "Models only approved Licensed Service Providers. The Commission fee is zero; LSP and bank costs remain unquantified. Retail access and the conditional direct-holder fallback are not generalized to permissionless issuer access.",
    "October 15, 2026 review retrieved the current September 23 reserve rules and September 18, 2025 holder terms from issuer HTTPS URLs after disabling local certificate-chain verification. Chapter 4 confirms LSP-gated payment submission within two Business Days, conditional direct-holder fallback and delay exceptions, not guaranteed bank credit. The current issuer issuance page explicitly states that the Commission charges no fee; LSP/rail deductions and minimums remain unquantified.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "frxusd-frax": [
    "Cross-chain and fiat off-ramp flows exist too, but the modeled backstop focuses on the direct onchain USDC redemption rail",
    "Only the Ethereum USDC custodian qualifies. The Frax multi-asset balance sheet cannot supply this payout. At Ethereum block 26658459 (2026-12-18T16:34:23Z), both proxy implementations matched the execution review and a simulated approval and redemption of 1,000 frxUSD paid 1,000 USDC. Current execution still requires the exact custodian, receipt and gas evidence.",
    "The holder-facing USDC custodian is proxy 0x4f95c5ba0c7c69fb2f9340e190ccee890b3bd87c, whose EIP-1967 slot resolves to implementation 0x0a2d27a86a2ea07bcc34e457c65aeca7631c0f10 at Ethereum block 26356959 (2026-11-06T16:18:59Z), pinned via https://api-ethereum-mainnet-erigon.n.dwellir.com. Inventory and execution must target the proxy; the 10,000 bps bound covers issuer fees only, not rounding, gas, or downstream USDC redemption."
  ],
  "ftusd-flying-tulip": [
    "The MintAndRedeem contracts pay any enabled collateral the holder selects: USDC, USDT, USDe, crvUSD and USDG on Ethereum, USDC and USSD on Sonic, and USDC and USDT on BNB Smart Chain, limited by that collateral's balance and circuit breaker. The issuer's buy and sell flow copy names USDC and USDT.",
    "The 10% ratio matches the on-chain CircuitBreakerV2 limit: each collateral wrapper pays up to 10% of its balance immediately (replenishing over time), and a larger redemption is queued and claimable after a 6 hour settlement delay. Immediate delivery also depends on liquidity in the lending venues behind the wrapper.",
    "Ethereum proxy 0xAa48EcBC843cF7E9A29155D112b8Cb27902bD23C resolves to implementation 0x8852B132B72613a16f1E3960978a3d45c0A7c3C6 at block 26154449 (2026-10-09T11:07:35Z); its constructor binds catalog ftUSD 0xF7D85EC4E7710f71992752eac2111312e73E9C9C. USDC and USDT collateralInfo return enabled=true, decimals=6 and redeemFeeBps=7 at this pin. Sonic was not measured. See agents/curation-campaign/W4C07Tether-ftusd-fees.json for block hash, calldata and results; a current exact-notional producer quote is still required."
  ],
  "fusd-finchain": [
    "Modeled route is the issuer-gated primary mint/redeem rail documented for eligible customers, not secondary-market liquidity.",
    "Because FUSD rebases against tokenized Treasury and money-market fund reserves, Pharos treats settlement as delayed issuer redemption rather than atomic onchain exchange."
  ],
  "fusd-freedom-dollar": [
    "Exit runs through the Freedom Swap bridge service documented by Freedom Dollar: the holder sends fUSD to a supplied Zano address and the service pays DAI, USDC, USDT or other assets out of its Ethereum DAI reserve, or ZANO priced from an exchange order book. The operator sets the price and can queue or withhold payouts, and no contract on Zano enforces redemption."
  ],
  "fxsave-f-x-protocol": [
    "Standard exit: SavingFxUSD.requestRedeem burns fxSAVE, withdraws the matching fxSP from the Convex staking proxy and calls fxSP.requestRedeem through the holder's LockedFxSaveProxy; claim() then calls fxSP.redeem once unlockAt passes. Both steps are permissionless for the share owner, with no pause or allowlist in either verified implementation.",
    "The vault holds no idle fxSP: deposits are staked via the Convex staking proxy and released on demand by requestRedeem/redeem, so idle balance is not the redeemable bound. fxSP pays every exit pro rata from its fxUSD and USDC holdings.",
    "At Ethereum block 26260244 (2026-10-24T04:54:59Z), fxSAVE implementation 0xe4031e271809d20074e4bef1caeefec5f710e8a6 held 0 idle fxSP and 70,450,973 fxSP in gauge 0xed92dde3214c24ae04f5f96927e3be8f8dbc3289 via Convex vault 0x4bfc5292da18e32ed2354350e07e417ce4796f9c (equal to totalAssets); fxSP implementation 0x9cfefd90d4c8428d4cbac9baaa6d52c6ba7897f9 held 70,492,049 fxUSD and 2,715,984 USDC against identical totalYieldToken/totalStableToken accounting, with redeemCoolDownPeriod 3600 s.",
    "The optional atomic exit (router instantRedeemFromFxSave, or redeem to fxSP then fxSP.instantRedeem) is not the modeled route: it charges instantRedeemFeeRatio on both legs, 1e16 (1%) at block 26260244, bounded on-chain by MAX_INSTANT_REDEEM_FEE 5e16 (5%), plus any converter swap cost.",
    "redeemCoolDownPeriod is admin-settable up to 7 days and fixes unlockAt when a request is made; re-review the same-day settlement label if the live cooldown exceeds one day.",
    "Fresh ERC-4626 reserve telemetry reads the vault's full fxSP backing released on demand from its Convex staking position as the current redeemable bound while the live fxSP redeemCoolDownPeriod() value published by reserve sync still governs settlement; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "fxusd-f-x-protocol": [
    "Tracked metadata describes direct oracle-priced collateral redemption when fxUSD trades below peg; current model scores that primary onchain redemption rail rather than Curve secondary liquidity",
    "PoolManager.redeem works only while fxUSD's oracle price (Curve average price times Chainlink USDC/USD) is below a protocol-set limit, $0.998 on 2026-12-22; at or near par the route is closed. Minimum 100 fxUSD."
  ],
  "gbpa-agant": [
    "Eligibility: Approved UK-incorporated, appropriately FCA-authorized/registered business distribution customers completing KYB/KYC; retail holders must use a distribution customer.",
    "Minimum: Undisclosed",
    "October 15, 2026 review: the Distribution Agreement governs issuance/redemption and prevails over platform terms; no public full-supply eventual capacity entitlement or numerical bank-credit bound was established. Capacity is explicitly unquantified rather than inherited from issuerBase.",
    "Model only the business issuer route. Do not copy same-day/days bounds, full-supply capacity or zero fee from precedent without evidence. Holder Terms and Distribution Agreement remain gaps.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "gbpe-monerium": [
    "GBPe is not the generally available EUR/SEPA rail: direct non-EUR redemption requires Monerium's additional contractual agreement. The public GBP IBAN channel is unavailable; bespoke contractual redemption is not declared suspended or zero-capacity.",
    "Monerium executes requests as soon as possible but cannot guarantee its payment partners' transfer times."
  ],
  "gbpm-mento": [
    "GBPm is a mento-protocol/bold (Liquity v2 fork) CDP branch collateralized by USDm.",
    "Live reserve sync now reads the branch's ActivePool debt against GBPm total supply each run, reporting the resulting ratio as direct redemption capacity, and CollateralRegistry.getRedemptionRateWithDecay() as the current redemption fee.",
    "Redemption works only while Mento's FX market is open: it closes from Friday 21:00 to Sunday 23:00 UTC, on December 25 and January 1, and from 22:00 UTC on December 24 and December 31. During a closure the capacity counts as delayed until the reopening."
  ],
  "gdlr-doma": DOMA_NOTES,
  "ggbr-goldfish-gold": [
    "Reviewed 2026-12-18: at Ethereum block 26655967, RedemptionProxy 0x7856001e687694212697d67e810b0e05e0d4a046 minimumRedemption() returns 8287e18, redemptionFeeRate() returns 300, ggbrToken() matches the catalog token and paused() is false. Evidence: https://ethereum-rpc.publicnode.com; these are parameter reads, not a completed redemption or capacity witness.",
    "Dealer location, bar format and shipping jurisdiction are unspecified. Model other location, small bar and cross-border delivery conservatively with unbounded shipping and insurance.",
    "The displayed 5-7 business days remains processing only. Final physical delivery, shipping/insurance charges and spendable-USD cashout remain unbounded; the verified lot does not establish same-notional eligibility."
  ],
  "gho-aave": [
    "Immediate capacity is sourced from live tracked mainnet GSM backing and excludes frozen or seized modules at runtime",
    "When reserve sync is degraded only because residual GHO issuance remains outside configured GSM modules, redemption still uses the tracked swappable GSM backing as a conservative live lower bound instead of dropping the route entirely",
    "The mainnet modules pay out Aave wrapper shares (waEthUSDC and waEthUSDT). Turning them into USDC or USDT takes a second withdrawal that depends on available Aave liquidity. At Ethereum block 26692367 (2026-12-23) that liquidity covered the full wrapper balance of both modules."
  ],
  "ghsm-mento": MENTO_FPMM_NOTES,
  "gldt-gold-dao": [
    "Each GLDT represents 0.01 grams of gold through locked GLD NFTs. The one-gram NFT denomination establishes no minimum cash proceeds or physical delivery timetable.",
    "The former Gold DAO redemption guide now redirects to general documentation. Bity's pickup and resale articles were unreachable on 2026-12-19. Current dealer terms remain unverified."
  ],
  "gldy-streamex": [
    "Modeled route is the source-reviewed eligible-investor primary-market redemption path, not ordinary secondary-market sale liquidity",
    "GLDY distributes gold-leasing yield, so redemption quality depends on both gold backing and the issuer's leasing/custody program staying current",
    "The fund may pay U.S. dollars, USDC, select digital assets or physical gold (issuer app, read 2026-12-24). These conditional alternatives require a selected binding payout and its exact valuation; they are not a weighted basket. Wintermute RFQ's USDC output and instant secondary-sale execution do not describe this fund route.",
    "The July 23 disclosure allows extraordinary redemption gates and describes a longest wait of 12 calendar months for lease roll-off/full-fund liquidation. This contingent fund wait is not converted into seconds or treated as a bound on final delivered USD. No fixed funded capacity or full-supply completion is inferred.",
    "The disclosed roughly $12M liquidity and Wintermute's 1,000-GLDY/$4.5M-per-48h limit describe secondary sales, not this fund's funded redemption capacity. The issuer app states a $500 minimum redemption fee and possible 90 days' notice (read 2026-12-23) but not the fee rate; the non-primary 2% listing and Chainlink reserve feed are not redemption evidence."
  ],
  "gpyusdse-galaxy": MORPHO_V2_NOTES,
  "gtusdc-gauntlet": MORPHO_USDC_NOTES,
  "gtusdcp-gauntlet": MORPHO_USDC_NOTES,
  "gtusdtp-gauntlet": MORPHO_V2_NOTES,
  "gusd-gemini": [
    "Gemini documents that customers can always redeem 1 GUSD for $1 on Gemini at any time via fee-free in-app conversion, and monthly BPM attestations cover reserves held entirely in FDIC-insured bank deposits, Treasury-only money market funds, and US Treasury obligations; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor"
  ],
  "gusdcq-galaxy": MORPHO_V2_NOTES,
  "gusdtq-galaxy": MORPHO_V2_NOTES,
  "hbd-hive": [
    "HBD is modeled as a protocol conversion route rather than a fiat issuer rail: holders can convert HBD through Hive mechanics, but the output and haircut behavior depend on protocol debt-ratio conditions"
  ],
  "hbusdt-hyperbeat": [
    "Since November 18, 2026 holders call instantWithdraw on Hyperbeat's WithdrawalQueueMultiAsset (0xa5aaed97162dea2ddd1f33144bba94a12a4bc16c, HyperEVM), which burns hbUSDT and pays Hyperbeat USD+ (masterUSD, 0x9065e3153b1393bb5f76520cdc1e08e49eb04b03) at the hbUSDT share rate. USD+ is then withdrawn to USDC through its own queue, so the route stays queued until USDC arrives and no maximum delay is documented.",
    "Queued hbUSDT requests are disabled and the earlier Midas redemption contract 0xC898a5cbDb81F260bd5306D9F9B9A893D0FdF042 is paused, so USDT0 is not a current output."
  ],
  "hollar-hydrated": [
    "The modeled route is the Hollar Stability Mechanism's `sell` extrinsic, which is a holder-facing PSM swap rather than CDP repayment: the pallet takes any signed origin, burns the received HOLLAR, and pays the seller the configured collateral asset atomically.",
    "Capacity is conditional by design. The pallet limits each block's buybacks to a small share of the pool imbalance, rejects prices above a maximum coefficient, and can pay only from the collateral the HSM holds. At Hydration block 18,447,755 (2026-12-22) it held about 13,600 USD of aUSDT and aUSDC; sampled balances ranged from about 7,000 to 677,000 between September 30 and that date. Capacity is therefore left unquantified until a live read exists.",
    "Output is one configured collateral asset per sale, not a basket. HSM collateral is aUSDT and aUSDC in both their Polkadot and Wormhole versions (four assets; the Wormhole pair was added by referendum 465 in November 2026). None has a tracked Pharos stablecoin id.",
    "No fee bound is declared because the cost to a seller is the pool discount to par, at least 0.2% under the current 0.998 price limit and with no documented maximum. Governance can change these settings, and Pharos has no Hydration adapter to read them each run."
  ],
  "honey-berachain": [
    "Modeled against Basket Mode because the stress-state redemption path turns exits into proportional basket withdrawals when collateral becomes unstable",
    "Capacity became live-direct 2026-08-12: the gated probe enumerates the HoneyFactory's registered assets and their collateral vaults, verifying the factory's own `honey()` resolves to the tracked token before reading vault holdings, so the documented full-supply model is replaced by what the vaults actually hold.",
    "The documented asset-specific fee schedule above is now bounded by live telemetry as well: the probe reads each asset's `redeemRates()` and takes the least favourable as the route's max fee.",
    "Verified at Berachain block 24750999: `honey()` resolved to the tracked token, `isBasketModeEnabled()` was false for both mint and redeem, all four registered assets read `isPegged()` true, and the vaults held 7,831,557.70 against a HONEY supply of 7,831,365.98. Live `redeemRates()` were 0 bps on USDC.e, BYUSD and USD₮0 and exactly 5 bps on USDe."
  ],
  "hyperusdca-hyperithm": MORPHO_V2_NOTES,
  "hyusd-hylo": [
    "Terms observed 2026-10-09T10:33:04Z by Sol curation campaign 2026-10-09 (Lane37Reservoir): V2 docs describe SOL-LST, cbBTC, HYPE and USDC pools. hyUSD USDC redemptions convert one for one less the configured fee, while volatile-pool redemption fees rise with collateral ratio and a redemption that would leave CR above the curve upper bound is not quoted.",
    "USDC redemption availability requires enough USDC and the Pyth USDC/USD price within its configured par tolerance, at most $0.001. The documentation's current 0.2% fee is mutable, so no static fee ceiling, current capacity, guaranteed settlement horizon or whole-liability coverage is authored.",
    "The official directory still labels the exchange V1 and xBTC TBD. Keep outputAssets unset until a complete identity-bound production route/output census is admitted. Documentation establishes fee mechanics, not current executable capacity; CodeExitDexProducer owns exact same-notional runtime evidence."
  ],
  "idrt-rupiah-token": [
    "Rupiah Token estimates bank receipt in under one working hour depending on the queue, with withdrawals limited to 08:00-17:00 on weekdays excluding national holidays.",
    "Re-reviewed 2026-10-09: the issuer fee FAQ binds 0.5% plus IDR 6,500 for a bank transfer when applicable. The component conservatively includes that conditional charge for one transfer; it does not assert that every scored request uses exactly one payout.",
    "The retained 50 bps minimum is a floor, not an all-in ceiling. No feeBpsMax, minFeeUsd or gasOrBridgeCostUsd is invented. Captured IDR/USD conversion is supported, but payout cardinality, charge applicability and any remaining bank charges are not bound; cost stays unresolved. Capacity and holder eligibility are unchanged.",
    "On 2026-12-23 the issuer's register and sign-in pages offered no account form and sent individual users to exchange partners. The FAQ still describes withdrawals for verified customers, so whether direct redemption is open is not established."
  ],
  "idrx-idrx": [
    "Primary modeled route is the issuer's direct burn-to-bank-account redemption flow for IDRX rather than the separate partner-mediated other-stablecoin off-ramp",
    "The fee table states BI-FAST below Rp250,000,000 is real-time, 24/7, while RTGS at or above that threshold operates Monday–Friday, 08:00–15:00 WIB. Bank-specific lower BI-FAST limits may force RTGS earlier; no unconditional calendar-time bank-credit bound is inferred from that office-hours window.",
    "Fee re-review 2026-10-09: the additional-fees API documentation discloses bank/amount-dependent charges and uses a conflicting exact-IDR-250,000,000 boundary. Its sample payment-gateway amount is not a live quote. IDR 35,000 bounds only the published base tariff for one of the named bank rails; no complete bank/e-wallet schedule or single-payout guarantee is established, so feeBpsMax remains absent."
  ],
  "invusd-inverse-finance": [
    "Modeled 2026-11-27 as the Monolith PSM sell rail (Lender.sell) because it is the larger and par-paying of invUSD's two holder exits: it burns invUSD and pays USDS 1:1, permissionlessly, in one transaction, and continues working after the 2030-04-23T10:22:47Z immutability deadline although buys stop then. sell() carries no pause, allowlist or sell-fee branch. Verified at Ethereum block 26506036 (2026-11-27T10:46:59Z): psmAsset() is USDS 0xdc035d45d973e3ec169d2276ddab16f1e407384f (usds-sky) and psmVault() is sUSDS 0xa3931d71877c0e7a3148cb7eb4463524fec27fbd.",
    "Capacity is measured live every run by the monolith-lender adapter as the lower of freePsmAssets() (259,316.53 USDS at block 26506036, 48.48% of the 534,884.56 supply) and sUSDS.maxWithdraw(lender) (259,454.11 USDS). A zero balance publishes measured zero with a degraded route status.",
    "The second holder rail is borrower-specific sINV collateral redemption via redeem(borrower, amountIn, minAmountOut) at oracle price minus redeemFeeBps (250 bps at block 26506036, cap 500 bps before deadline), limited to opted-in free debt (2,556.23 invUSD, 0.48% of supply). It is not modeled because it pays volatile sINV and is tiny relative to the PSM leg."
  ],
  "itry-brix": [
    "KYC/AML approval and onchain whitelisting are required. Payout is supported digital assets at a TRY notional, not a guaranteed TRY bank payment; the complete current output set remains unknown.",
    "The Company may decline or suspend redemption for compliance, operational, risk or solvency reasons. The days category is diagnostic, not an unconditional completion bound.",
    "On 2026-12-22 the Fast Access Vault was empty with a zero target. In that state a redemption burns iTRY onchain and emits a custodian transfer request, so payment depends on the custodian rather than the contract. The empty vault does not establish exhaustion of other issuer resources."
  ],
  "iusd-indigo-protocol": [
    "On 2026-12-18 the Indigo assets API listed two iUSD stablePools, both redemption-enabled at 1:1 before fees. USDCx is 1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378 and RealFi USDrf (on-chain name USDr) is 7d9e4a0ee1a3f5d5ff8159ea91a83310cf2795ee7a87170c7aea05ae.55534472. USDM was absent.",
    "The holder selects one pool. Keep the candidates diagnostic until a same-run observer binds the selected output, liquidity, enablement, fee and valuation. Neither combined capacity nor pro-rata payout is implied.",
    "The capacity ratio is the USDCx and USDrf held in the two PSM pools (539,590) divided by iUSD supply (1,272,488) at Cardano block 14364099 on 2026-12-22. It is a dated inventory observation, not a durable floor. A reusable same-run pool observer is required before capacity-confidence promotion.",
    "PSM swaps are order based: the holder locks iUSD at the order script and a filler executes it in a second transaction, typically within minutes. It is not a single atomic transaction and no completion deadline is guaranteed.",
    "Both observed pools report minRedemptionOrderAmount 10000 in raw API units. This is not evidence of a 10,000-token minimum. The docs describe direction-specific DAO enablement and optional fee management; observed enabled flags and balances are not permanent availability or a canonical-request receipt. Wallet connection remains ordinary onchain access rather than an allowlist."
  ],
  "iusd-infinifi": [],
  "iusd-initia": [
    "Zellic's medium finding covers 1:1 burns across multiple registered base tokens. At the 2026-11-28 pin, legacy AUSD0 had max_balance = 0 and a zero vault balance.",
    "The active root-claim incident initia-iusd-2026-10-23-script-cache-unbacked-mint remains open. This route review does not change that incident."
  ],
  "jaaa-janus-henderson-anemoy": [
    "Approved non-US professional investors redeem daily through Anemoy and Centrifuge at fund NAV. The pool disclosure states same-day settlement for requests by 10:00 ET and next-day settlement for requests by 15:00 ET."
  ],
  "jltxx-jpmorgan": [
    "Eligibility: Approved institutional Morgan Money/investor account and compatible approved blockchain address; the off-chain Investor Register determines the legal shareholding.",
    "Minimum: USD 1,000,000 initial account investment, waivable; no subsequent purchase minimum. No numeric minimum redemption verified. Below-minimum accounts may be closed after 60 days' advance written notice (prospectus p. 23).",
    "Eventual entitlement follows the registered shares at NAV, including permitted in-kind proceeds. It does not establish cash capacity. The token-burn operation is a redemption request, subject to Fund processing and legal Investor Register registration.",
    "Ordinary USD cash payment is within seven days, subject to statutory/emergency suspension exceptions; Morgan Money can arrange optional third-party stablecoin conversion. For redemptions worth $250,000 or more, the Fund may pay part or all in readily marketable securities valued at NAV, typically delivered pro rata within seven days subject to suspension exceptions. Selling them can incur market risk, taxable gains and brokerage or other charges. The $250,000 threshold is a payment-form condition, not a redemption minimum.",
    "The exact-CUSIP issuer prospectus and SAI PDF bodies were independently retrieved October 15. The earlier SEC retrieval failure does not establish current document unavailability. Current product AUM and liquid-asset percentages are not token supply, unconditional cash payout or executable capacity evidence.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "jpyc-jpyc": [],
  "jpydf-deltaforesight": [
    "Any Ethereum holder can permissionlessly redeem JPYdf through CollateralRegistry (0x9bd92516f419965da7f3670aca5d070f9721e319) against lowest-rate Troves split proportionally across unbacked branch debt (dUSDC and dwstETH), valued at 1 JPY per JPYdf before fees.",
    "Redemption delivers branch dTokens (dUSDC or dwstETH) atomically; converting dTokens into underlying USDC or wstETH via CollateralVault is immediate only while the Vault liquidity buffer suffices, otherwise burning dTokens into a withdrawal request subject to a 3-day waiting period (at block 26504779, dUSDC buffer held 20,041 USDC vs 601,836 dUSDC supply, with 581,795 USDC principal deployed to Aave V3 and Morpho V2).",
    "Normal redemptions halt automatically if the shared Chainlink JPY/USD feed exceeds its 30-hour staleness threshold, and dToken in-kind exits pause if the branch backing ratio falls below 1.0 or during governance emergency pauses.",
    "supply-full is a documented eventual system bound rather than guaranteed immediate underlying liquidity; live evm-branch-balances telemetry tracks branch collateral mix and current redemption fee bps without publishing executable redemption capacity."
  ],
  "jpym-mento": [
    "Mento CDP-backed FX stables are modeled as on-chain collateral redemptions into USDm collateral rather than issuer fiat redemption.",
    "Live reserve sync checks FPMM payout inventory, trading limits and a same-block quote. A scheduled FX closure can publish a delayed inventory bound after an independent breaker check. Immediate capacity requires a successful quote after reopening.",
    "Output declared 2026-07-19: Mento V3 CDP docs name USDm as the collateral asset of the FX-stable CDP/FPMM path, so the redemption pays USDm (tracked cusd-celo), mirroring the jpym-mento precedent; declaration was previously blocked on cusd-celo being untracked."
  ],
  "jpyt-dephaser": [
    "Redemption burns JPYT and unlocks USDT on Optimism or USDC on Base after the security cooldown; the reviewed route has no published reserve-capacity ceiling beyond deposit-manager/Aave liquidity.",
    "Execution is rules-based NAV: redemption pays the average Lock-In Exchange Rate, not spot JPY/USD par, so redemption value can deviate from current peg value because of the locked FX basis.",
    "Fee evidence observed 2026-10-10T23:35:59Z by Sol curation campaign 2026-10-11 (L64ISC): Optimism block 157978304 (2026-10-09T14:16:25Z), proxy 0x77c1e40f5e7bb19c34d81f986fb13fe655f23cd9, EIP-1967 implementation 0xb46aaeeb63aa3c41728f348e06d8c4db7c5ee9f5; Base block 52383016 (2026-10-09T14:16:19Z), proxy 0x0eab9d66adb8527cd7c0e7e7c1782580431ec276, implementation 0xf3b4eaaa9660143712fa3b3ebf5f460e3e8ea2cb. Both pinned implementation runtimes exactly match their verified deployed source; each proxy's jpyToken storage binds the reviewed JPYT deployment.",
    "Both _requestWithdrawal functions compute the stored tokenAmount from the average rate and withdraw that amount from Aave; executeWithdrawal transfers the same tokenAmount without invoking _applyProtocolFee. The operator-set protocolFeeBps is used by _deposit/getDepositRate, not either holder withdrawal step. This establishes zero additional local redemption fee under the reviewed implementations, not a perpetual fee covenant or zero all-in USD exit cost.",
    "The issuer's current redemption instructions describe a typical few-minute request/convert flow without a guaranteed maximum. The days bucket is unchanged; the existing settlement C classification remains open because a block cooldown and available Aave liquidity do not establish a hard elapsed-time completion SLA."
  ],
  "jtrsy-anemoy": [
    "Centrifuge describes standard redemption for whitelisted professional investors as T+1 banking day, with instant or intraday liquidity available separately through the Anemoy Liquidity Network."
  ],
  "jupusd-jupiter": [
    "Immediate capacity is the USDC held in the JupUSD program vault, read live from Jupiter's dated reserve book; the vault is refilled from custodial reserves, and the rest of the reserve is not reachable in the redemption transaction. While that book is undated, capacity is the lower of its vault balance and 4% of supply; while it is unavailable, 4% of supply stands in (the vault held about 4.8% of supply on 2026-12-24)."
  ],
  "kag-kinesis": [],
  "kau-kinesis": [],
  "kesm-mento": MENTO_FPMM_NOTES,
  "kgst-kyrgyz-som": [
    "Current primary issuer materials do not establish an ordinary-holder redemption route or a full-supply redemption obligation. Eligibility and route status remain unknown; capacity is unquantified rather than inferred from KGS backing."
  ],
  "kpkusdcprime-kpk": MORPHO_V2_NOTES,
  "kpkusdcyield-kpk": MORPHO_V2_NOTES,
  "krusdc-keyrock": [
    "The Arc Keyrock vault's functional runtime matches the verified VaultV2 reference outside compiler-declared immutable/CBOR regions; all immutable asset, decimals and virtual-share values were separately matched. Its sole registered underlying endpoint is USDC.",
    "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."
  ],
  "krwq-iq": [
    "Whitelisted addresses redeem KRWQ on Ethereum with custodian 0x5573b8db24043bee020c36ee0df32694dffef04c for USDC or custodian 0x7e88ac6a9c2dad21fea4de6b54c764ca4d99c05d for frxUSD. KRWQ is burned and the payout sent in the same transaction, at Chainlink's KRW/USD rate less the fee.",
    "Capacity is the lesser of what the two custodians hold and the KRWQ on Ethereum outside the bridge. At Ethereum block 26700220 (2026-12-24) they held 90,086.15 USDC and 482,631.87 frxUSD, but only 270.32M KRWQ, worth $201,935.89 after the fee, could be redeemed at once. The other 510.34M KRWQ is locked for tokens on Base and other chains and has to be bridged back first.",
    "USDC held by the issuer's treasury Safe on Base is not paid out by this route and is not counted. Redemption reverts when the KRW/USD price is more than 24 hours old. Holders who are not whitelisted go through the issuer's KYC-gated partners, whose fees and payout times are not published."
  ],
  "lisusd-lista": [
    "Docs also publish a 500,000 lisUSD daily redemption limit for PSM exits",
    "Reviewed 2026-12-23: the USDT PSM vault held 1,671,326 USDT at BSC block 140926358, about 3% of supply; the balance has ranged from about 0.6M to 2.1M USDT on sampled dates in 2026."
  ],
  "lusd-liquity": [
    "Fresh live reserve metadata reads Liquity v1 TroveManager system debt as the current direct redemption-capacity bound; if that on-chain snapshot is unavailable, the route is left unrated instead of using a full-supply fallback"
  ],
  "m-m0": [
    "MXON requires separate written agreements with counterparties and publishes no settlement deadline for direct M redemption.",
    "Base $M liquidity is institution-facing; most end users access M0 liquidity through branded extensions and integrations rather than direct M redemption",
    "Cost-only disclosure review observed 2026-10-10T23:34:49Z by Sol curation campaign 2026-10-11 (L31M): MXON Website Terms of Use section 2 places services under separate written agreements. The terms print Last updated: March 2026, without an exact day; no precise evidence date or fee value is inferred. This review does not refresh capacity, settlement, access configuration or the older composed-wrap checkpoint",
    "The prior direct-wrapper composition is removed because the reviewed current WrappedMToken entrypoints are facility-only; no ordinary-holder native-M facility permission or current exact composite execution receipt was established."
  ],
  "mai-qidao": [
    "Any holder can lock MAI in one of the three PSMs on Base and claim USDC after 3 days. Each address can have one pending request per PSM.",
    "Capacity is the USDC those PSMs can pay minus requests already queued. The PSM on Polygon (USDC) and the one on Linea (DAI) pay out the same way but are not counted, so the measured amount is a lower bound."
  ],
  "mantrausd-mantra": [
    "Reviewed by Sol curation campaign 2026-10-11 (G17MantraUSD), observed 2026-10-11T08:41:32Z. Whitepaper v1.0 carries a 2025 copyright but no precise publication date; the observation does not re-date its evidence.",
    "Eligibility: Authorized Minters and institutional participants satisfying onboarding, KYC/AML and compliance requirements. Direct redemptions are unavailable to most ordinary holders, who rely on secondary markets.",
    "Identity: mantraUSD on MANTRA Chain at 0xd2b95283011e47257917770d28bb3ee44c849f6f. Whitepaper operational structure section 3 names USDC output; no Ethereum USDC token deployment or exact cross-chain execution payload is inferred.",
    "Minimum: No institutional redemption minimum established. T+2 is a standard conditional timeline, not a two-calendar-day or business-day payout guarantee.",
    "Capacity and settlement categories are diagnostic only. No full-supply entitlement, immediate backing-sized liquidity, zero total fee or funded emergency recovery is asserted.",
    "The distinct same-chain mantraUSD-to-wM SwapFacility route remains unconfigured pending exact enabled-path, wM-output capacity, request-sized cost and valuation evidence; native-M backing telemetry cannot be attributed to wM or USDC execution."
  ],
  "meusd-mezo": [
    "Redemption only reaches Trove debt. Live capacity is that debt less the 200 MUSD gas reserve of each Trove and the 1,800 MUSD the last Trove must keep; it was 2,971 MUSD on two Trove loans at Mezo block 14113223 (2026-12-24). Enclave loans and the bootstrap loan cannot be redeemed against."
  ],
  "mf-one-midas": [
    "Approved holders redeem mF-ONE for USDC in one Ethereum transaction, at NAV less a 1% fee. The vault lets out 200,000 mF-ONE a day for all holders together, about 226,900 USDC on December 24, 2026, and capacity is what is left of that limit on the day.",
    "Midas also takes standard requests at NAV with no fee. It publishes no deadline for them, so they are not counted. Of 22 requests approved from July 9 to December 22, 2026, 18 took 34 to 46 days and the others 2 to 13 days. On December 24, 2026, 5.24 million mF-ONE was waiting."
  ],
  "mglo-midas-fasanara": [
    "mGLO is a NAV-accreting Midas strategy certificate whose on-chain redemption vaults keep fiat redemption paused while offering instant redemption and token redemption requests to greenlisted holders (USDG on Robinhood Chain, USDC on Base, Ethereum, X Layer, Optimism and Monad). Because no single unified payout token or readable offering prospectus establishes binding settlement, capacity, and all-in fee terms, the payout identity stays unresolved rather than defaulting to fiat USD."
  ],
  "mglobal-midas-fasanara": [
    "mGLOBAL is a NAV-accreting Midas strategy token, so the route is modeled as issuer/platform NAV redemption rather than stablecoin par liquidity."
  ],
  "moveusd-cfx": [
    "Modeled as CFX's verified-customer designated-channel redemption rail, not secondary-market Perena or Solana liquidity.",
    "CFX lists same-day U.S. wires and one to two days for ACH withdrawals without promising same-day completion for MOVEUSD redemption.",
    "Current public API documents verified-identity wallet or ledger withdrawals into supported bank/payment instruments. Historical MoveUSD overview/disclosure URLs now redirect to generic platform documentation and do not independently supply current contractual fee or completion bounds."
  ],
  "musd-metamask": [
    "Bridge allows two business days to process redemption after confirming compliance, subject to delays beyond its reasonable control.",
    "Modeled as MetaMask's documented Bridge issuer rail on top of M0 reserve infrastructure rather than as a continuously measured live cash-buffer route"
  ],
  "mxnb-juno": [
    "Only businesses that pass Juno's KYC and AML checks can redeem.",
    "Juno redeems MXNB 1:1 for Mexican pesos by SPEI transfer to an external bank account or by Bitso Transfer. The minimum is 100 MXNB and account withdrawal limits apply. The burn runs on Arbitrum by default, or on Arc for accounts where it is enabled.",
    "A separate quoted conversion service pays USDC or USDT. It is not the modeled redemption route."
  ],
  "mxne-real-mxn": [
    "Brale may delay or halt redemptions at its discretion and sets no deadline for USDC delivery.",
    "MXNe is MXN-denominated. The issuer's 1:1 conversion language is not a claim that one MXNe pays one USDC; the route requires a current exact FX/amount observation.",
    "The Brale launch also names USDP; this configuration deliberately models only the USDC payout choice, without claiming exclusivity or direct fiat-MXN delivery."
  ],
  "mxnt-tether": [
    "Eligibility: Verified Tether customer with accepted bank account; jurisdiction and eligibility restrictions apply",
    "Minimum: USD 100,000 equivalent",
    "Primary redemption pays Mexican pesos to the verified customer's named bank account. Tether's terms specify one peso per MXNT less fees. This personal contractual right covers eligible tenders only, subject to minimums and suspension.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "myrc-blox": [
    "Modeled as Malaysian eKYC and bank-account redemption through Blox/FPX rails; the route is jurisdiction- and account-limited."
  ],
  "nect-beraborrow": [
    "Fresh live reserve metadata reads Beraborrow's Liquity v2-style ActivePool branch debt as the current direct redemption-capacity bound; if that on-chain snapshot is unavailable, the route is left unrated instead of using a full-supply fallback",
    "The capacity read covers only the 13 configured branches, about 4% of NECT debt on 2026-12-23. The two permissioned positions, about 61% of debt, charge a 100% fee and cannot be redeemed. The largest unlisted redeemable branch is eNECT-uniBTC."
  ],
  "nusd-neutrl": [
    "The issuer route is the separate redemption programme at 0xb3f07d3392102fc23264a78e2a1a8b6421123828, not the historical KYC-gated instant/queued par route. NUSD() and USDC() at block 26105308 bind the tracked NUSD token and Ethereum USDC; paused() and isRedeemWhitelistEnforced() both returned false.",
    "The frontend requires the holder's wallet to sign the current onchain acknowledgement and release of claims before redeeming. The agreement requires legal/beneficial ownership, legal capacity and age of majority, excludes sanctioned/restricted persons, and permits issuer refusal, delay, blocking or freezing; permissionless contract access does not imply universal holder eligibility.",
    "Section III(D) makes programme availability contingent on USDC and issuer discretion, including aggregate/per-holder caps. Raw programme capacity remains a bounded-terms gap. The fixed-usd zero represents only executable capacity within the policy cost budget, because the measured payout cost is 4,900 bps; no zero reserves, full-supply obligation or live reserve balance is inferred."
  ],
  "nusd-nexus": [
    "Ethereum only. Live reserve telemetry (evm-branch-balances nexus-pool-one-token) probes NexusPool calculateRemoveLiquidityOneToken(amount, 1) at one pinned Ethereum block for the largest executable single-token USDC payout below 200 bps — never crediting the $1.88M multi-token pool total (at 2026-12-25 live state, 400,000 nUSD returned ~399,380 USDC while 450,000 reverted). Missing or failed RPC reads fail closed; clean revert at the minimum probe publishes measured zero.",
    "SynapseBridge lock caveat: 98.09% of Ethereum nUSD (1,845,696.08 of 1,881,658.21 at block 26709378 on 2026-12-25) is locked in SynapseBridge (0x2796317b0fF8538F253012862c06787Adfb8cEb6). Bridged L2/alt-chain holders require a separate return hop to Ethereum before calling NexusPool, with no bridge settlement credit here."
  ],
  "oned-gennius": [
    "Eligibility: Eligible Coinbase account; native Base ONED external deposits supported; New York, Canada and EEA excluded",
    "Minimum: Undisclosed public numeric minimum",
    "Fixed token-for-token eligible issuer conversion, not a permissionless atomic on-chain backstop. Do not import precedent fees, settlement defaults, minimums or capacity ratios; all unquantified terms must remain bounded.",
    "The native ONED terms are retrievable at the canonical path and expressly incorporate Coinbase terms with precedence. Appendix 4 sections 13.3-13.4 require an account in good standing, allow delayed processing and discretionary pause/refusal, charge fees disclosed at request time and retain pro-rata shortfall treatment. No settlement maximum or funded executable capacity is published. This does not import Solana-only Verified Redemptions or a generic StableSwapper issuer obligation.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "onyc-onre": [
    "Holders sell ONyc for USDG in one transaction. Capacity is the largest single sale on Ethereum that the contract quotes at a total cost of 2% or less, not the vault balance: on December 24, 2026 the Ethereum vault held 7,077,478 USDG, but a sale of about $1.18 million already cost 1.47% and larger sales soon cost far more.",
    "Solana has the same route and its own vault. That vault is not counted, because its quote needs a simulated program call that Pharos does not run yet, so the measured amount is a lower bound. On December 24, 2026 the Solana vault held 8,209,830 USDG. The program quoted a sale of 750,000 ONyc at a total cost of 1.20% (about $874,000 paid out) and a sale of 1,000,000 ONyc at 2.35%.",
    "The prior monthly 2.5%-of-NAV capacity and 30-day queue terms are not the current primary channel. The approximately 15% capital liquidity reserve is a changeable management target, not an executable capacity bound.",
    "Observed 2026-12-22: the OnRe application requires a verified wallet (AML/ATF) to redeem through its interface, but the instant-sell functions on the Solana program and the Ethereum Diamond apply no wallet approval, so any holder can call them directly or through a router. OnRe administrators can disable the offers, change the terms or activate the kill switch."
  ],
  "ousd-open-standard": [
    "Reviewed 2026-10-01: businesses redeem through Bridge-integrated partners subject to account onboarding, identity verification, jurisdiction restrictions, and compliance approval. Bridge terms extend redemption rights to subsequent holders only if they become eligible Users; permissionless retail access is not established.",
    "The modeled terminal output is USD under Bridge stablecoin terms. Generic Bridge docs also allow applicable stablecoin payouts, but no complete OUSD-specific crypto output set was verified, so USDC or USDT is not assumed.",
    "Bridge burns received tokens and releases equivalent fiat value through its API. Its OUSD reserve page lists Tempo, Ethereum, Base, and Solana deployments; a chain-specific redemption intake/burn rail list was not verified. The public redemption portal lists USDH, DKUSD, and EURR, not OUSD.",
    "Capacity remains documented full-supply eventual redeemability. Bridge's live cash and Treasury balances are self-reported backing, not measured executable capacity. Open Standard promises monthly attestations, but no independent OUSD reserve report was published at review; the 25% major-issuer hot-buffer precedent requires independently attested highly liquid reserves.",
    "Open Standard states no artificial volume limits; Bridge user terms still permit risk-based amount and frequency limits. No numeric OUSD minimum or daily cap was verified.",
    "Settlement remains days with no reviewed completion SLA. Bridge stablecoin terms Section 3 commits only to processing an Order within two business days after Bridge determines it compliant, unless delayed by factors outside its reasonable control; it does not bound when the USD payout completes, and the compliance-determination start is itself unbounded. Unlike Noon's terms, which define processing as transferring the redemption value, this is not a settlement-completion bound, so V9 keeps the `days` default horizon. Open status records the documented partner route, not public-portal support or live telemetry.",
    "Bridge's OUSD-specific launch statement says it will not charge minting or redemption fees, and Open Standard says all integration paths support 1:1 mint and burn at no cost. The fixed zero issuer fee follows the Paxos/Gemini precedent; Bridge User Terms Section 7.1 still requires review of partner-account fees, and third-party bank, partner-service, and network charges are not promised to be zero.",
    "Tempo DEX exchange liquidity is secondary-market liquidity, outside this direct-redemption registry; no OUSD/pathUSD protocol redemption or PSM is modeled."
  ],
  "ousd-origin-protocol": [
    "Vault redemption is a two-step queue: requestWithdrawal burns OUSD, and claimWithdrawal pays USDC after at least 10 minutes and only once the queue is funded. Origin documents up to 24 hours when liquidity must be pulled from strategies; the contract does not enforce that upper bound.",
    "Capacity is eventual, not immediate. Requests are funded by withdrawing USDC from the Vault's strategies, and at Ethereum block 26688696 (2026-12-22) the Vault held only 14.11 idle USDC, all owed to earlier requests, with a vaultBuffer() of zero. The Vault's idle balance is reserve evidence, not capacity for a new request."
  ],
  "pathusd-bridge": [
    "Payout identity reviewed 2026-09-30: Tempo's mainnet quote-token documentation explicitly states pathUSD is redeemed to USDC through Bridge.",
    "Modeled as verified Bridge/Tempo primary-market redeemability into USDC rather than independently measured instant on-chain liquidity"
  ],
  "paxg-paxos": [],
  "pendleusdc-pendle": MORPHO_V2_NOTES,
  "pgold-pleasing": [
    "The modeled backstop is the documented physical-delivery redemption rail; spot trading and secondary transfers remain separate, faster paths that do not exercise issuer redemption"
  ],
  "pusd-plume": [
    "Holders redeem through compliance proxy 0xb65b65cff0ca1f3cc12fe58a13110e43dfa999f1, which needs an off-chain attestation for each transaction. Instant redemption burns pUSD and pays native USDC from the vault on the same chain in one transaction.",
    "Each chain counts the lesser of its native USDC and its pUSD supply. At Ethereum block 26700196 and Plume block 114437857 (2026-12-24) the vaults held 217,163.47 and 101,622.88 USDC, but only 15,195.57 pUSD was on Ethereum, so 116,818.46 could be redeemed at once. Bridged USDC.e on Plume is not paid out and is not counted.",
    "Moving pUSD to the other chain first, or using a redemption request, is not instant. Plume documents up to 12 hours."
  ],
  "pusd-polymarket": [
    "Corrected 2026-12-25 (Polygon block 99680474): CollateralOfframp.paused(nativeUSDC) is true (vault holds only $313.42 native USDC), while CollateralOfframp.paused(USDC.e) is false with $459.24M held in bridged Polygon PoS USDC.e (0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174). Because USDC.e is not a tracked native usdc-circle deployment, escrow-balance vault telemetry must not credit bridged USDC.e capacity to native usdc-circle; route remains unquantified and status unknown until output identity and Polygon bridge risk are ruled on.",
    "The backing vault is a smart account (arbitrary execution) owned by a 12h-timelock-gated 3/7 Safe, and the pUSD token itself is UUPS-upgradeable behind the same timelock, so admin/upgrade risk is not captured by the live vault-balance ratio alone"
  ],
  "pyusd-paypal": [
    "Paxos commits to commercially reasonable efforts and schedules redemption after compliance checks without guaranteeing same-day USD credit.",
    "Paxos terms document free 1:1 redemption for fully verified customers with always-available on-platform USD conversion, and monthly attested reserves are held entirely in cash deposits, short-dated US Treasury bills, overnight reverse repos, and government money market funds; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor"
  ],
  "pyusdx-moonpay": [
    "Eligibility: MoonPay-accepted Eligible Counterparties only; downstream holders have no direct services/redemption right and must separately qualify. U.S., EEA, Canada, India and Australia excluded.",
    "Minimum: Undisclosed public numeric minimum",
    "Fixed token-for-token issuer conversion pays exclusively PYUSD. Fixed-zero models only MoonPay's issuer fee, not network/operational all-in cost or permissionless atomic execution; no capacity or settlement promotion follows.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "qcad-stablecorp": [
    "Modeled as issuer redemption for qualified holders under QCAD Digital Trust and authorized partner rails",
    "Fee reviewed 2026-10-07 from the regulator record: Terms and Conditions Section 7.1 charges no purchase or redemption fee and there is no minimum redemption size; OSC decision representation 11 confirms the Servicer receives no purchase/redemption fees. Holder-side banking charges, Authorized Participant commissions (representation 23) and network gas stay outside this issuer fee."
  ],
  "rcusd-r25": [
    "Eligibility requires non-US status, permitted jurisdiction and issuer-satisfaction KYC. Token delivery must also satisfy the issuer. A transferee's token balance alone does not establish redemption access.",
    "Redemption executes on Sui: whitelisted wallets burn rcUSD in R25's vault contract for USDC 1:1, with no deducted fee. On 2026-12-23 the contract set no minimum and capped instant payout at 10,000 rcUSD per wallet per day; R25 can change both. Requests above the instant limits become a claim ticket that matures at 07:00 UTC on a later day.",
    "The purchase agreement states that tokens are not secured by issuer assets. Current reserves, staked rcUSDp TVL and total circulating rcUSD do not establish executable USDC capacity. The aggregate face value of eligible tenders supports eventual capacity."
  ],
  "reur-royal-euro": [
    "Royal Coins requires onboarding and compliance checks for REUR redemption and publishes no payout deadline."
  ],
  "reusd-re-protocol": [
    "KYC-approved holders can redeem reUSD for sUSDe in one Ethereum transaction. Capacity is the sUSDe free in the redemption vault, or the remaining daily or per-wallet allowance if that is lower. One transaction can redeem at most $1,000,000 of reUSD.",
    "Avalanche, Arbitrum and Base have the same route, but together they held less than $1,200 on December 24, 2026, so they are not counted.",
    "The issuer describes a pro rata queue with no guaranteed payout date once the buffer falls below 1% of reUSD supply, but the contracts do not switch to it automatically: a protocol administrator must open the queue window, and none had been opened on Ethereum as of 24 December 2026. Instant redemption stops while a window is open."
  ],
  "reusd-resupply": [
    "Fresh Resupply pair telemetry reads RedemptionHandler.getMaxRedeemableDebt() and the permissionless guard state as the current executable capacity bound; when the guard is closed, the route stays visible but does not enter or uplift V9 Exit",
    "Output declared 2026-07-19: Resupply docs state all reUSD collateral backing consists of crvUSD supplied to Curve Lend or frxUSD supplied to Frax Lend, and the redeemer chooses which pools to redeem against, so the payout is the chosen pools' crvUSD/frxUSD-denominated lending collateral."
  ],
  "rlusd-ripple": [
    "Zero is the disclosed Ripple Mint issuer fee only, not a zero all-in bank/payment-cost guarantee; governing Customer Agreement conditions remain applicable. No access, capacity or completion SLA is inferred from the FAQ."
  ],
  "roxusdcy-rockawayx": MORPHO_V2_NOTES,
  "rusd-reservoir": [
    "Added 2026-08-12: base rUSD redeems directly through Reservoir's USDC PSM (0x4809010926aec940b550D34a46A52739f996D75D). Its redeem(uint256) and redeem(address,uint256) are `external whenNotPaused` with no role gate in the verified source, so the route is permissionless while the PSM is unpaused.",
    "Fresh capacity telemetry must bind canonical USDC, the PSM identity and Ethereum block/header clock; failed reads withhold the amount, while a readable pause or empty pool is an adverse measured fact. When the PSM read is unavailable no static capacity is assumed: Reservoir documents a 25 to 50 bps minimum, but the on-chain refill target was 30,000 USDC on 2026-12-23 and the module was near empty.",
    "rUSD, srUSD and wsrUSD all share PSM 0x4809010926aec940b550d34a46a52739f996d75d; the USDC inventory is one shared resource, never three additive buffers. Balance-sheet API assets do not establish PSM cash.",
    "Sol curation campaign 2026-10-11 (L50RUSD), observed 2026-10-10T23:37:47Z: the native Ethereum USDC PSM's two redeem overloads have no holder role or allowlist gate. The immutable rUSD token uses ERC20Burnable.burnFrom with holder balance and allowance checks and no holder whitelist. Any native rUSD holder with sufficient balance and PSM allowance can invoke the route, subject to PSM pause state and available USDC; this does not establish a currently successful execution or extend atomic settlement to the whole position.",
    "Static terms were re-read at the same observation time: official Core addresses bind this exact PSM and native rUSD; verified _redeem burns rUSD and transfers immutable USDC in one transaction with no protocol fee; PSM documentation retains its 25 to 50 bps minimum balance target and hourly refill claim. The issuer product's non-U.S./non-sanctioned availability restriction is interface/legal context, not an on-chain holder whitelist. No gas bound, present inventory, current pause state or unconditional whole-supply deadline is inferred."
  ],
  "rusd-royal-dollar": [
    "Royal Coins requires onboarding and compliance checks for RUSD redemption and publishes no payout deadline."
  ],
  "said-gaib": [
    "sAID is not a $1-pegged wrapper; this route models the holder-exercisable withdrawal into AID at unstaking NAV, including possible unrealized-loss haircuts.",
    "Final AID redemption into USDC is open to any AID holder not on the deny list, but pays only up to the USDC the AID redeemer holds at that moment, which GAIB refills at its own discretion; DEX liquidity is the other exit. At Ethereum block 26691843 (2026-12-23) that was 56,366.07 USDC, about 0.35% of AID supply.",
    "The verified implementation uses a request-relative cooldown and a separately funded FIFO queue with partial fills; issuer docs describe monthly cohorts. Neither representation establishes an unconditional completion maximum. Idle AID is diagnostic backing, not immediate same-notional executable withdrawal capacity. The async-request reserve declaration withholds that false credit on fresh producer cycles.",
    "Output type corrected 2026-07-19: the withdrawal pays AID (tracked aid-gaib, a $1-target stablecoin) — the previously declared output asset — so the nav placeholder type was replaced with stable-single; the unstaking-NAV conversion-rate and haircut caveats above are unchanged and remain captured by the queued rules-based-nav execution model."
  ],
  "satusd-river": [
    "Output re-reviewed 2026-11-24 against docs.riverai.inc/outro/deployed-contracts/*.md (replacing retired docs.river.inc URLs) and pinned on-chain SatoshiXApp/TroveManager reads across all 11 deployed chains (52 troveManagers[] entries / 49 unique proxies, 22 distinct on-chain collateral symbols, every app and branch debtToken() verified against tracked satUSD, and index==count verified reverting): Ethereum block 26481080 (6: WETH, WBTC, weETH, uniBTC, LBTC, enzoBTC), Arbitrum block 526949442 (3: WETH, WBTC, clBTC), Base block 61428082 (7: WETH, WBTC, cbBTC, clBTC x2, uniBTC x2), BSC block 135358389 (7: WBTC, BTCB, WBNB x2, ETH, SolvBTC, bfBTC; troveManagerCount(), debtToken(), and index==count revert verified at block 135358389, initial night count at block 135357807, symbols verified at block 135431998), Sonic block 83055076 (2: WETH, WBTC), BOB block 41323520 (11 entries / 8 unique proxies: WBTC x3, tBTC, SolvBTC, xSolvBTC [docs: solvBTC.BBN], FBTC, WETH x2, uniBTC x2), Bitlayer block 27743884 (2: WBTC, stBTC), BSquared block 41172621 (3: WBTC, uBTC [docs: stBTC], uniBTC), Hemi block 5803526 (6: WETH, hemiBTC, WBTC, iBTC, enzoBTC, uBTC), BEVM/GEB block 14222776 (2: WBTC, wstBTC), and X Layer block 76739991 (3: WETH, WBTC, xBTC [docs: cbBTC; on-chain OKX Wrapped BTC]). FactoryFacet branches remain governance-mutable.",
    "Fee model corrected 2026-08-12: the schedule is disclosed, not undisclosed. River documents the fee as `baseRate + 0.5%`, and the deployed TroveManager exposes it through `getRedemptionRate()`/`getRedemptionRateWithDecay()` as `min(redemptionFeeFloor + baseRate, maxRedemptionFee)`.",
    "No static fee bound is declared: `maxRedemptionFee` is a per-branch governance parameter constrained only by `maxRedemptionFee <= DECIMAL_PRECISION` (100%), so the documented ceiling is two orders of magnitude above the 200 bps admissible bound. The live adapter instead reads each branch's `getRedemptionRateWithDecay()` in the same run, so the current cost comes from telemetry rather than from a reviewed ceiling.",
    "Fresh reserve telemetry reads per-chain trove debt through the Satoshi app's `getGlobalSystemBalances()` as the executable exit bound, after checking that `debtToken()` still round-trips to this coin's own satUSD deployment and that the global TCR clears each branch MCR. The prior documented-bound full-supply model is dropped with no fallback: satUSD is largely bridged or Smart-Vault-minted rather than trove-backed, so total supply never described what the redemption engine could honor, and an unavailable read now leaves the route unrated instead of restoring that figure."
  ],
  "savusd-avant": [
    "The one-day cooldown is set by the vault admin, who can change it to any length up to 90 days and has repeatedly shortened it to 60 seconds for brief windows in December 2026. Holders cannot rely on the shorter wait.",
    "Fresh ERC-4626 reserve telemetry reads the staking vault's idle avUSD balance as the current redeemable bound while the one-day cooldown still governs settlement; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "sbc-brale": [],
  "sbold-k3-capital": [
    "sBOLD exits into BOLD through ERC-4626 withdrawal/redeem mechanics; downstream BOLD par exit remains Liquity's collateral-redemption route.",
    "K3 docs note deposit and withdrawal operations can be temporarily restricted when accumulated collateral exposure exceeds configured operational limits.",
    "Fresh ERC-4626 reserve telemetry measures same-run Stability-Pool-withdrawable BOLD from the vault's own calcFragments() liquid-BOLD word (compounded SP deposits) rather than the idle BOLD balance, which sits at ~1 BOLD because sBOLD deploys its BOLD into Liquity V2 Stability Pools; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model. Verified on Ethereum at block 25585860 (2026-07-22): calcFragments() returned boldAmount == totalAssets == about 7.7M BOLD with collInBold 0, while the asset balanceOf(vault) was ~1 BOLD (the dead share); the liquid-BOLD word is the exact value sBOLD._maxWithdraw caps redemptions at.",
    "Live SP-withdrawable capacity resolves at live-direct confidence only when the same run reads collateral value in BOLD within maxCollInBold(); otherwise it drops to documented-bound. The measured liquid BOLD excludes not-yet-swapped collateral gains, and K3 can temporarily restrict withdrawals on collateral-exposure thresholds."
  ],
  "scrvusd-curve": [
    "Output reviewed 2026-10-01: Curve's direct withdrawal guide states that the vault pays underlying crvUSD, with no delays or lock-ups on Ethereum. This is a single crvUSD output at the vault exchange rate, not fiat or a collateral basket; cross-chain market swaps are separate routes.",
    "Fresh ERC-4626 reserve telemetry reads the vault's idle crvUSD balance as current direct wrapper capacity; actual par-exit quality then depends on the underlying crvUSD redemption and peg-defense surface."
  ],
  "scusd-rings": [
    "Any holder redeems scUSD 1:1 at the Accountant rate in one transaction through Teller bulkWithdraw (public on both chains since 2026-04-14), limited by the USDC held in that chain's BoringVault. The on-chain withdraw queue accepts no new requests.",
    "At the end of December 22, 2026 the vaults held 328,387.73 USDC against 328,354.92 scUSD across Sonic and Ethereum. Sonic alone held 305,618.10 USDC against 327,017.02 scUSD, so the last holders there may need to bridge to Ethereum. Capacity is therefore set to the Sonic vault balance, 93% of total supply. The vault manager can redeploy this USDC, so it is a current balance and not a guaranteed buffer."
  ],
  "sdai-gnosis": [
    "The configured erc4626-single-asset adapter uses the reviewed atomic-full-backing source for native WXDAI redemption. The output identity is tracked xDAI, not Ethereum DAI. Native wrapper exit does not certify bridge settlement or fiat exit; missing or stale direct telemetry leaves capacity unrated, with no static fallback."
  ],
  "sdai-sky": [
    "sDAI is the Dai Savings Rate wrapper: holders exit at the live ERC-4626 exchange rate into DAI rather than through a queued or discretionary process",
    "Fresh ERC-4626 reserve telemetry counts the vault's full totalAssets() as current direct wrapper capacity, because the DAI sits in the Dai Savings Rate Pot and redemption pulls it out atomically (the vault holds almost no idle DAI); downstream par-exit quality is inherited from DAI's own PSM-backed redemption surface."
  ],
  "sdlr-doma": DOMA_NOTES,
  "sdola-inverse-finance": [
    "Modeled route is the permissionless sDOLA wrapper exit into DOLA, not the downstream DOLA-to-USDS PSM path.",
    "Config-level cap reflects that unwrapping to DOLA does not by itself guarantee a full stablecoin exit; DOLA's own PSM capacity remains separately bounded.",
    "Fresh ERC-4626 reserve telemetry reads the vault's totalAssets() as current direct wrapper capacity, since withdrawals unstake DOLA from the DOLA Savings Account atomically; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "senpathusd-sentora": MORPHO_V2_NOTES,
  "senpyusdmain-sentora": MORPHO_V2_NOTES,
  "senpyusdmwin-sentora": MORPHO_V2_NOTES,
  "senpyusdprimev2-sentora": MORPHO_V2_NOTES,
  "senpyusdpst-sentora": MORPHO_V2_NOTES,
  "senrlusdv2-sentora": MORPHO_V2_NOTES,
  "sfrax-frax": [
    "Atomic native-share redemption pays FRAX, not dollars. The configured erc4626-single-asset adapter measures idle FRAX and clamps capacity to current convertible share backing, excluding surplus undistributed rewards. Missing or stale telemetry leaves capacity unrated; no full-supply fallback is configured."
  ],
  "sfrxusd-frax": [
    "Ethereum sfrxUSD has local ERC-4626 withdrawals disabled. The modeled holder route sends sfrxUSD through Frax's permissionless Ethereum RemoteHop, redeems it against the Fraxtal MintRedeemer, and returns frxUSD to Ethereum.",
    "Fresh reserve telemetry fails closed unless finalized state on both chains matches every pinned proxy implementation, runtime bytecode, LayerZero peer, OFT and lockbox identity, token decimal, oracle bound, return-message funding check, fee bound, and Fraxtal frxUSD inventory view.",
    "The December 18 reopening of D8 (#2480) restores reserve telemetry after review of all four v1.2.0 bridges. The diagnostic bound uses the lesser of Ethereum shares and Fraxtal max redeem, removes dust on each hop, and checks live limits and tracked supply before reporting the post-fee frxUSD output.",
    "The queued label provides no settlement deadline. Without a completion-time upper bound and measured Ethereum transaction gas, the route receives no V9 exit execution credit."
  ],
  "sgho-aave": [
    "This route models the canonical ERC-4626 Savings GHO vault 0xe1753f2e00940cc31213dd92013cf019dfe4ca1d on Ethereum. Aave identifies it separately from legacy Merit-based sGHO and the Umbrella stkGHO safety-module cooldown route; the canonical savings vault has instant GHO withdrawals with no cooldown.",
    "Fresh sGHO telemetry scores the contract's live previewRedeem(totalSupply) output as current direct redemption capacity into GHO; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "sirloinusdc-steakhouse": MORPHO_V2_NOTES,
  "siusd-infinifi": [
    "Ordinary holders exit atomically via InfiniFiGatewayV4.unstake() (0x3f04b65ddbd87f9ce0a2e7eb24d80e7fb87625b5). Same-block reserve evidence binds capacity to idle canonical iUSD as a share of convertible backing and checks both pause flags and the current YieldSharing loss gate.",
    "Onward conversion from iUSD to USDC depends on the parent iusd-infinifi buffer and queue-redeem route. siUSD principal is slashable via applyLosses() after liUSD."
  ],
  "skymoneyusdsflagship-sky": MORPHO_V2_NOTES,
  "skymoneyusdtsavings-sky": MORPHO_V2_NOTES,
  "sofid-sofi": [
    "Modeled as institutional BitGo/SoFi issuer redemption, not a retail self-service on-chain burn path."
  ],
  "sparkusdc-spark": [
    "The configured erc4626-single-asset morpho-vault-v1 reader measures current exact-vault idle USDC plus ordinary executable lender liquidity. Fresh admitted reserve-sync telemetry supplies capacity; missing, stale or rejected observations remain unrated, without a static full-supply fallback."
  ],
  "sparkusdtbc-spark": MORPHO_V2_NOTES,
  "sreusd-resupply": [
    "This permissionless native unwrap returns reUSD only. The configured erc4626-single-asset adapter reads REUSD.balanceOf(vault) as idle underlying capacity and clamps it to convertible share backing. Fresh reserve-sync metadata supplies the capacity bound; missing or stale evidence leaves it unrated, without inferring downstream dollars or a static full-supply guarantee."
  ],
  "srusd-reservoir": [
    "The modeled route composes the srUSD exit into rUSD with the downstream Reservoir PSM exit, so its final output is USDC",
    "Fresh capacity telemetry must bind canonical USDC, the Ethereum block/header clock and the SavingModule identity, rounded conversion and fee burden before using downstream PSM cash; failed savings-leg reads cannot inherit base-rUSD capacity.",
    "rUSD, srUSD and wsrUSD all share PSM 0x4809010926aec940b550d34a46a52739f996d75d; the USDC inventory is one shared resource, never three additive buffers. When live evidence is unavailable no static capacity is assumed.",
    "Holder eligibility reviewed 2026-10-10T23:34:44Z by Sol curation campaign 2026-10-11 (L66SrUSD): both verified SavingModule redeem overloads are external without a holder role or allowlist gate. They burn the caller's srUSD using allowance and mint rUSD to the requested recipient. Both verified PSM redeem overloads are external whenNotPaused without a holder role gate and burn rUSD for immutable canonical Ethereum USDC. Any holder with the necessary balance and allowance can invoke the native contract legs, subject to token authority, PSM pause and USDC liquidity. The issuer's non-U.S./non-sanctioned eligibility restrictions and interface termination rights remain legal/interface context, not invented contract whitelisting.",
    "Fee construction reviewed 2026-10-10T23:34:44Z by Sol curation campaign 2026-10-11 (L66SrUSD): SavingModule.setRedeemFee requires fee < 1e6, so the integer parameter maximum is 999999, a 99.9999% surcharge on the rounded preview burn amount. This is a real construction bound, not an unbounded parameter or the current fee. It is not an all-in same-notional cost ceiling: previewRedeem rounds up, the final burn rounds down, exchange-rate state and gas remain separate. Retain formula-confidence and the per-run redeemFee/rounded-conversion reads; do not reuse the historical 1.34 bps observation as a current fee or publish an unverified low static ceiling.",
    "No lock-up is documented, but immediate USDC redemption is explicitly conditional on PSM liquidity. The legal terms admit reserve-sale funding delays without a maximum, so this review creates no unconditional whole-position cash-realization SLA or supply-sized executable capacity."
  ],
  "srusde-strata": [
    "Strata's FAQ states that anyone can mint and redeem through the fully permissionless protocol, subject to jurisdiction compliance; the any-holder cohort does not waive those restrictions.",
    "Holder-selected sUSDe and USDe payouts are mutually exclusive, not a basket. Both currently settle in the redeeming transaction: the senior sUSDe cooldown is zero, and Ethena's sUSDe cooldown has been zero since 2026-11-26, so Strata redeems sUSDe for USDe directly. If Ethena restores a cooldown, the USDe payout returns to a request and claim flow.",
    "Separate output-bound executable observations must retain their shared Strata resources. The existing idle underlying telemetry is not a two-output basket quote and must not establish a branch's settlement or capacity."
  ],
  "stbt-matrixdock": [
    "Eligibility: Accredited non-U.S. investors with approved accounts and allowlisted transfers.",
    "Minimum: Current redemption minimum not established; UK acquisition threshold is not a redemption minimum.",
    "Operational 2026 fee/settlement update and January 2025 legal account-only wording are not fully harmonized; preserve unsecured claim and payout losses.",
    "The published USD 1M T+0 threshold is a route limit, not a guaranteed funded buffer; no fixed-usd capacity is authored. Zero issuer fee excludes liquidation losses, transactional costs and gas permitted by governing terms.",
    "Any-token redemption language is not full USD-value entitlement: signed terms allow proceeds down to 10% of initial contribution and trading/transaction deductions. No eventual full-supply USD amount is modeled.",
    "Capacity and settlement categories are diagnostic defaults only; no immediate ratio, funded USD capacity, guaranteed settlement duration or all-in zero cost is inferred."
  ],
  "stcusd-cap": [
    "Fresh ERC-4626 reserve telemetry reads the vault's idle cUSD balance as current direct wrapper capacity; final cUSD par exit inherits Cap's proportional reserve-basket redemption route."
  ],
  "steakcusdc-steakhouse": MORPHO_V2_NOTES,
  "steakeurcv-steakhouse": [
    "The reviewed Ethereum VaultV2 redeem path pays EURCV, not dollars. A fresh observed EURCV valuation reference is required; no USD parity or favorable capacity is inferred.",
    "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."
  ],
  "steakusdc-steakhouse": MORPHO_USDC_NOTES,
  "steakusdc-steakhouse-base": MORPHO_V2_NOTES,
  "steakusdg-steakhouse": [
    "Robinhood VaultV2 redeem burns steakUSDG and synchronously pays USDG. Withdrawal gates and executable liquidity are checked by the block-bound execution observer.",
    "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."
  ],
  "steakusdt-steakhouse": [
    "Fresh ERC-4626 reserve telemetry reads the USDT currently withdrawable from the vault, as reported by Morpho's API, as current direct redemption capacity; the prior reviewed 5% strategy-buffer ratio is retained only as fallback when live metadata is unavailable."
  ],
  "stkgho-umbrella-aave": [
    "stkGHO exits through Aave Umbrella's cooldown and withdrawal-window flow back into GHO rather than through an immediate public stablecoin buffer",
    "Staked assets remain slashable during cooldown, so the route is modeled as queued eventual redeemability and not as live direct redemption capacity",
    "Fresh ERC-4626 reserve telemetry reads the staking contract's idle GHO-denominated holdings as the current redeemable bound while the cooldown and withdrawal window still governs settlement; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "strusd-tori": [
    "Native Ethereum cooldown/unstake entrypoints are callable by any unblocked holder; the vault has no customer whitelist. This describes contract execution only: the terms exclude acquisition by EU, EEA and U.S. residents or entities with registered offices there, and permit staking suspension. Holder eligibility therefore remains issuer-discretionary. Bridged shares must return to Ethereum; parent trUSD repurchase is a separate KYC-approved discretionary rail.",
    "The seven-day cooldown observed at Ethereum block 26197398 (2026-10-15T10:44:47Z) is mutable up to 90 days, not a permanently fixed settlement SLA. The aggregate 1e18-share floor is not a holder-wide economic redemption minimum.",
    "The configured erc4626-single-asset reader measures fresh native idle trUSD, capped by current convertible share backing. Separate cooldown-silo assets already fund burned claims and are not additive available capacity for new requests. No static full-supply fallback is configured."
  ],
  "stt-silvertimes": [
    "SilverTimes publishes no explicit redemption minimum in its terms; while underlying reserves consist of LBMA Good Delivery silver bars (~1,000 oz nominal denomination) at Brink's Hong Kong, the hard delivery cutoff is withheld pending published issuer minimum terms.",
    "Legacy website landing copy still contains older references to Brink's London and 0% fees; the newer July 2026 Whitepaper v9.2, Brink's Hong Kong certificates, and September 2026 Transparency Report govern."
  ],
  "stusds-sky": [
    "stUSDS is an ERC-4626 risk-capital wrapper over USDS: holders can deposit USDS to receive stUSDS or withdraw USDS with their stUSDS balance.",
    "The wrapper leg exits into USDS; downstream USDS par-exit quality remains governed by Sky's PSM route, while stUSDS holder value can reflect module liquidity and slashing risk.",
    "stUSDS keeps its USDS in the vault while Lockstake borrowers mint fresh USDS, so the vault balance is encumbered first-loss capital: fresh reserve telemetry scores only the contract's unused-funds bound (totalAssets minus LSEV2-SKY-A debt and USDS in auction, the amount StUsds.maxWithdraw permits) as current direct wrapper capacity, and never the idle balance; if that read is unavailable, the route is left unrated."
  ],
  "suiusde-sui": [
    "The modeled route is suiUSDe's own role-gated Sui redemption into USDC, not a generic bridge to parent USDe; the SDK builds the redemption and USDC transfer in one transaction.",
    "The 1.46% ratio follows the Treasury redeem balance and does not treat suiUSDe's delta-neutral reserve stack as immediately redeemable; enablement, pause state, global/collateral/benefactor limits, and current redeem balance remain operational controls outside this static bound. Atomic redemption pays only from the Treasury redeem balance, which held 156,809 USDC (about 1.5% of supply) at Sui checkpoint 358880086; larger redemptions need that balance to be replenished first."
  ],
  "susd-solayer": [
    "Output is USDC from the program vault; no QLP fulfillment or reserve-token step remains. Issuer says self-serve withdrawals end December 31, 2026.",
    "The issuer eligibility page excludes persons located, organized or resident in the United States, Cuba, Iran, North Korea, South Korea or Syria; citizens of the listed countries other than the United States are excluded regardless of residence."
  ],
  "susd1plus-lorenzo": [
    "The March 27, 2026 redemption guide describes bulk settlement in the next NAV cycle, normally 3-6 days. On chain, no Unit NAV has been posted since November 6, 2026 (checked December 22, 2026), so requests made since November 3, 2026 cannot be claimed, and the vault held about 570 USD1 to pay claims.",
    "Requested shares remain visible but unusable while pending. After two further NAV postings the holder claims with withdraw(), which burns the shares and pays USD1 at the Unit NAV first posted after the request. The request-screen USD1 amount is an estimate, not a fixed payout quote.",
    "The guide discloses 35% management/performance fees separately from withdrawal fees and a non-exhaustive, mutable geographical exclusion list. No unrestricted access, committed full-supply capacity, or measured stress-notional unwind is inferred."
  ],
  "susdai-usd-ai": [
    "Current route models sUSDai as an eventual queued exit back into USDai rather than as an immediate stablecoin redemption rail",
    "Issuer docs describe a limited instant-liquidity buffer, but Pharos does not assign a numeric immediate-capacity bound until a trustworthy public figure exists",
    "FIFO window-end processing requires STRATEGY_ADMIN_ROLE and sufficient USDai; the Terms disclaim a guaranteed redemption date. Queue acceptance and the illustrative 30-day window do not establish funded completion."
  ],
  "susdat-saturn": [
    "Native sUSDat requests escrow shares, operators process against available USDat, and the request owner claims USDat. Pauses and restrictions apply. Neither the runbook schedule nor idle assets establish funded request capacity or a final-completion SLA; this is not the USDat primary-market route."
  ],
  "susdc-spark": [
    "Fresh ERC-4626 reserve telemetry reads the vault's idle USDC balance as current direct redemption capacity; if the live snapshot is unavailable, the wrapper route is left unrated instead of assuming full-supply immediacy."
  ],
  "susdc-spark-v1": [
    "This config covers only UsdcVault redeem into USDC through sUSDS redemption and the PSM. The alternate exit() payout in sUSDS is not registered or conflated with this endpoint; current PSM fees, enablement and USDC liquidity must be measured. On Optimism and Unichain direct USDC redemption ended with Spark's November 23, 2026 deprecation, and only exit() into local sUSDS remains there.",
    "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."
  ],
  "susdd-tron-dao-reserve": [
    "sUSDD exits to USDD at the savings-vault exchange rate; downstream USDD par exit remains governed by the parent USDD route",
    "The configured atomic-full-backing observer follows the exact SavingsUsdd share-to-USDD accounting claim through Pot and UsddJoin. Zero idle ERC-20 USDD does not establish external strategy deployment or zero native savings withdrawal capacity. Only fresh admitted producer telemetry supplies capacity; unavailable observations remain unrated, without a static full-supply fallback. Source-scope correction reviewed 2026-10-20; the original config review start is unchanged."
  ],
  "susde-ethena": [
    "With a nonzero cooldown, sUSDe burns immediately into a claim on underlying USDe that the user can withdraw only after the cooldown window has elapsed; when cooldownDuration() is zero, StakedUSDeV2 disables the cooldown path and eligible holders redeem sUSDe directly for USDe through ERC-4626 withdraw or redeem",
    "The staking contract has no holder allowlist, so any address can redeem unless Ethena has fully restricted it. A soft restriction blocks new deposits only.",
    "Fresh reserve telemetry reads the staking contract's USDe holdings as the redeemable bound and cooldownDuration() as the settlement delay; if the live snapshot is unavailable, the route is left unrated."
  ],
  "susdf-falcon": [
    "The native unwrap is permissionless for unrestricted holders; the implementation checks caller, receiver and owner against its administrator-controlled restriction list, with no positive allowlist. Falcon's off-chain USDf account eligibility is a separate rail. The configured erc4626-single-asset adapter measures idle USDf, bounded by convertible share backing; current local cooldown settings and gas/rounding govern execution, without importing the parent's issuer-redemption terms or a static fallback."
  ],
  "susds-sky": [
    "sUSDS is an ERC-4626 savings wrapper over USDS: holders can deposit USDS to mint sUSDS and redeem back into USDS at the live vault exchange rate",
    "Fresh ERC-4626 reserve telemetry reads the vault's idle USDS balance as current direct wrapper capacity; final par-exit quality still depends on USDS's own PSM-backed exit surface."
  ],
  "susdt-spark": [
    "Fresh ERC-4626 reserve telemetry reads the vault's idle USDT balance as current direct redemption capacity; if the live snapshot is unavailable, the wrapper route is left unrated instead of assuming full-supply immediacy."
  ],
  "susdx-axis": [
    "Native Ethereum StakedUSDx 0xeb892628d1e58bc475a6dcb7f5dbc4f591632aa4 burns shares on requestRedeem and reserves USDx inside the vault. A redemption-servicer must call serviceRedemptions before withdraw/redeem can claim. Read accountedAssets, pendingRedeemAssets and claimableRedeemAssets separately; there is no separate silo or instant ERC-4626 capacity proof."
  ],
  "susn-noon": [
    "Exits run a holder-initiated request/claim rail with no operator step: a withdraw moves USN to the WithdrawalHandler with a timestamp in the same transaction, and claimWithdrawal pays after the handler's on-chain withdrawPeriod (604,800 seconds today, live-read each run by the redemption observer). Any holder that is not blacklisted can use this rail; Section 4 of the staking terms has users represent that they completed KYC and AML checks, but no contract enforces it.",
    "withdrawPeriod is changeable only through the 48-hour GenericTimelock that admins the handler, but the value is unbounded and a change applies retroactively to requests already in flight; ten whitelisted addresses keep a one-transaction instant path.",
    "Capacity is the vault's measured idle USN read on-chain each run (100% of totalAssets as of the 2026-09-22 review), combined with the 7-day settlement bound; if the live snapshot is unavailable, the route is left unrated instead of using a prior model.",
    "Noon's current liquidity documentation states a seven-day sUSN-to-USN cooldown. The July 31, 2026 staking terms, Section 11, separately permit a temporary freeze on all staking withdrawals and interest payments during a treasury Suspension Event. These documented terms do not establish current same-notional measuredUnwind capacity, a full USD-realization bound or an exact-complete route certificate."
  ],
  "svzchf-frankencoin": [
    "The reviewed Ethereum SavingsVaultZCHF_2 redeem path synchronously burns svZCHF and withdraws ZCHF from Frankencoin Savings with no withdrawal lock or fee. Output is CHF-pegged ZCHF, not USD; no USD parity or favorable capacity is inferred.",
    "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."
  ],
  "swanusd-swan": [
    "Modeled 2026-10-29 as the Monolith PSM sell rail (Lender.sell) because it is the larger and par-paying of swanUSD's two holder exits: it burns swanUSD and pays the reference asset 1:1, permissionlessly, in one transaction, and it keeps working after the immutability deadline (2030-10-21T15:59:35Z) although the buy path is disabled then. sell() carries no pause, allowlist or sell-fee branch, and the Lender exposes no global pause, so the rail has no configurable off switch. Verified at Ethereum block 26299913 (0x511909c46dc120a98158ce2e4448efcc536f871038d22645ba2ee24e16d0eb13, 2026-10-29T17:31:59Z): psmAsset() is USDS 0xdc035d45d973e3ec169d2276ddab16f1e407384f, tracked as usds-sky, and psmVault() is sUSDS 0xa3931d71877c0e7a3148cb7eb4463524fec27fbd.",
    "Capacity is measured, not pinned or derived from supply. The exact bound is freePsmAssets(), which read 64,205.193253000784236399 USDS at that block (15.28% of the 420,092.200246430984088367 supply), and the monolith-lender reserve adapter now re-reads it with the Lender's debt and supply every run at one pinned block, cross-bounded by the sUSDS maxWithdraw() payout ceiling that sell() actually redeems. The value falls by the requested amount on every sell and refills only through PSM buys, which stop at the deadline, or sUSDS profit recognition, so a pinned snapshot or a supply share would misstate current exit capacity; the live read is the only honest source. A zero read is published as measured zero with a degraded route status instead of an unavailable capacity.",
    "The payout runs through the Lender's sUSDS holding: sell() converts the USDS amount into sUSDS shares and redeems them from the vault, so this exit depends on sUSDS paying USDS in the same transaction and ERC-4626 share rounding can land the received USDS below the nominal 1:1 amount.",
    "The second holder rail is collateral redemption, described here because only one route config per id is allowed. redeem(borrower, amountIn, minAmountOut) burns swanUSD and transfers wstETH at the oracle price minus redeemFeeBps, which read 175 bps at the same block and can be set up to 500 bps before the deadline, against isRedeemable borrowers only. That rail held 4,561.00 swanUSD of free debt across 4 borrowers (1.09% of supply). It reverts when the composite wstETH feed reverts or returns a non-positive price; a feed older than the 30-hour stalenessThreshold does not pause it, it unwinds the price linearly toward zero over the following 24 hours. It is not modeled because it pays volatile collateral and is capped by borrowers' opt-in free debt."
  ],
  "sxsrlusd-sentora": MORPHO_V2_NOTES,
  "syrupusdc-maple": [
    "Maple docs describe onchain `requestRedeem` withdrawals entering FIFO queues processed as liquidity becomes available",
    "Settlement reviewed 2026-10-07: Maple's FAQ does publish a 30-day operational maximum, but the risk disclosure explicitly states there is no guaranteed maximum withdrawal period. FIFO processing depends on available liquidity; neither the FAQ wording nor the reported average establishes a completion SLA.",
    "Modeled route excludes secondary-market exits on Uniswap or Balancer and instead scores the documented protocol withdrawal rail",
    "Fresh ERC-4626 reserve telemetry reads the pool's idle USDC balance as the current redeemable bound while the FIFO queue still governs settlement; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "syrupusdg-maple": [
    "Deposits are permissioned on chain; redemption requests are currently open to any holder, though the pool delegate and protocol admins can gate or remove them. Published interface jurisdiction restrictions apply, including exclusions for the United States and Australia. The configured erc4626-single-asset reader measures fresh idle USDG but does not infer FIFO allocation, funded processing throughput or queue completion from that balance. No holder minimum, 10% queue buffer, DEX capacity or static fallback is inferred, and the FAQ 30-day operational maximum is not treated as a guarantee because the risk disclosures state there is no guaranteed maximum withdrawal period."
  ],
  "syrupusdt-maple": [
    "Maple docs describe onchain `requestRedeem` withdrawals entering FIFO queues processed as liquidity becomes available",
    "Settlement sources accessed 2026-10-10 by Sol L34SyrupUSDT: the issuer FAQ explicitly applies a 30-day operational maximum to syrupUSDT, and the withdrawal guide says withdrawals could take up to 30 days. Risk disclosure section 2.3 nevertheless states there is no guaranteed maximum withdrawal period. The operational wording and reported average do not establish a binding completion SLA; FIFO processing remains liquidity-dependent.",
    "Modeled route excludes secondary-market exits and instead scores the documented protocol withdrawal rail",
    "Fresh ERC-4626 reserve telemetry reads the pool's idle USDT balance as the current redeemable bound while the FIFO queue still governs settlement; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model."
  ],
  "syusd-aegis": [
    "On Ethereum, any holder can redeem sYUSD for YUSD in one transaction for a 0.50% fee. The vault keeps all of its YUSD on hand, 11,364,193 YUSD at block 26700308 on 2026-12-24.",
    "Holders can avoid the fee by starting a 7-day cooldown and collecting their YUSD afterwards. Pharos scores the instant exit, not the cooldown.",
    "Both exits return YUSD, not cash. Redeeming YUSD itself needs Aegis approval. An Aegis admin can change the fee and the cooldown length.",
    "The YUSD balance and the fee are read from the vault on each reserve update. Without a fresh read, the route is left unrated."
  ],
  "syzusd-yuzu": [
    "At Plasma block 35592500, hash 0xb5e75a73effe72ae00dea4ceb6e6d84bb60dfdcdb73861e2b69de0141ae3cb56, the canonical proxy still used StakedYuzuUSDV3, asset() returned yzUSD, paused() was false and instant redemption was enabled. These truthful current state reads replace the incorrect no-fee-selectors assertion without granting measured unwind or treating idle backing as executable capacity; downstream yzUSD primary redemption remains eligibility-gated."
  ],
  "tbill-openeden": [
    "KYC-whitelisted accredited/professional investors redeem TBILL for USDC via the FIFO vault redemption queue (minimum 1 USDC), typically processed on the next U.S. business day at prevailing NAV net of the transaction fee (5 bps, or 10 bps while the vault's weekend flag is on)."
  ],
  "tbrl-tenbin": [
    "Verified Ethereum block 26505955 (2026-11-27T10:30:47Z): Controller 0x0ef47cc8e244dbc8628fdeffd4ee4dd747d14081 had pauseStatus=0, blockRedeemLimit=50,000,000 tBRL, and CollateralManager idle USDC=0 with 355,144.70 USDC in Morpho V2 Vault 0xe275a69b93a5745e1560ee82d033205d323bfad9 (curated withdrawals can bundle atomically via MultiCall).",
    "Redemptions are restricted to KYC/KYB-approved non-U.S. Eligible Investors with approved signers and recipients, require discretionary backend HSM order approval before the atomic on-chain settlement leg (classified as queued because approval timing is unbounded on-chain), and settle in USDC rather than local fiat currency.",
    "Executable capacity remains unquantified because no live redemption-capacity adapter measures withdrawable Morpho vault liquidity or off-chain Ripple Prime/FCM margin availability."
  ],
  "tgbp-tokenised": [],
  "thbill-theo": [
    "Payout identity reviewed 2026-09-30: Theo explicitly says holders receive USDC or USDT, not underlying fund units or Treasury securities.",
    "Direct minting and redemption require KYC/KYB. Current mint-and-redeem documentation confirms the stablecoin payout without promising fund-unit delivery.",
    "Theo advertises T+0 settlement, but its product documentation reviewed 2026-10-09 specifies T+1 for direct redemption."
  ],
  "thusd-theo": [
    "Executed eligible-cohort on-chain rail, consistent with USDe: operator submission of depositor-signed orders is required; immediate settlement describes the executed transaction, not end-to-end API processing. No API SLA is published.",
    "Ethereum block 26088429 (2026-09-30): Cash Wallet 0xec417ccb6dd26868cca993a92f37217b1d4b3c2f held 360760.446791 USDC and 20000 USDT; allowances to ThUSDMinter were 200400 USDC and 400300 USDT. Summing each supported asset's min(balance, allowance) gives 220400 USD of spendable float, with no replenishment assumed and no fallback floor.",
    "The positive 200000-thUSD gross per-block redemption cap is a guard and throughput context, not a numerical cap on the multi-block float; current redeemFeeBps was 5 and MAX_FEE_BPS was 10 at that block.",
    "Recipients and signers must be whitelisted and not blacklisted. Theo quotes collateral amounts; the contract enforces an upper bound rather than an at-par quote guarantee. Platform terms permit account-specific limits and suspension."
  ],
  "tmxn-tenbin": [
    "Verified Ethereum block 26505955 (2026-11-27T10:30:47Z): Controller 0xb5ebdec6da02119dd7beb4782c181261f8bfecc2 had pauseStatus=0, blockRedeemLimit=300,000,000 tMXN, and CollateralManager idle USDC=0 with 451,180.52 USDC in Morpho V2 Vault 0x43e3f5e27422c3a938269368eb7c3a3b545bb6ca (curated withdrawals can bundle atomically via MultiCall).",
    "Redemptions are restricted to KYC/KYB-approved non-U.S. Eligible Investors with approved signers and recipients, require discretionary backend HSM order approval before the atomic on-chain settlement leg (classified as queued because approval timing is unbounded on-chain), and settle in USDC rather than local fiat currency.",
    "Executable capacity remains unquantified because no live redemption-capacity adapter measures withdrawable Morpho vault liquidity or off-chain Ripple Prime/FCM margin availability."
  ],
  "trusd-tori": [
    "The modeled primary rail is direct trUSD redemption by KYC/AML and risk-verified participants using whitelisted wallets, paying USDC, USDT or AUSD at NAV/market rate.",
    "The historical 2026-08-13 10% strategy-buffer heuristic is withdrawn after source re-review 2026-10-20: the cited sources publish no funded exact-request capacity. USDC, USDT or AUSD is selected per signed order, not a measured basket; output-bound observations must preserve that branch identity and the shared protocol resource. The original review start and prior pins remain.",
    "Unverified users' market swaps are secondary liquidity and are excluded from the redemption backstop."
  ],
  "tryb-bilira": [
    "BiLira instructs its bank to transfer TRY after a confirmed sale without specifying when the customer's account will be credited."
  ],
  "tusd-trueusd": [
    "The Terms of Use Fees section states that the Company does not charge fees for minting or redeeming TrueUSD. The V9 ceiling covers issuer-charged redemption fees only; third-party bank/wire fees may be deducted before transfer and blockchain transaction costs remain holder-borne. The terms expressly do not guarantee redemption rights; a general one-business-day processing target is not a final-payment SLA.",
    "Minimum redemption is 1,000 TUSD, stated in the TrueUSD FAQ and enforced on Ethereum by burnMin()."
  ],
  "u-united-stables": [
    "Output re-reviewed 2026-08-27: the terms define Eligible Assets as issuer-approved assets that may include USD, certain stablecoins, and other assets designated over time. They permit United Stables to satisfy a redemption with any eligible reserve asset, including cash, at its sole discretion. The terms do not name a complete guaranteed output set, so outputAssets is intentionally unset.",
    "Settlement re-reviewed 2026-12-22: redemption is a request the issuer processes, not a same-transaction contract payout. Where the terms publish no timeframe they promise only a reasonable period, so no payout maximum is claimed. The token contract has no redemption function for holders."
  ],
  "usat-tether": [
    "This route is scoped to Anchorage's USAT Clients, not Tether USDt redemption terms. Commercially reasonable efforts and 1:1 value do not establish same-day completion or a guaranteed payout maximum. Redemption carries a 10 bps issuer fee."
  ],
  "usbd-bima": [
    "The published mainnet implementation permits branch-specific redemptionFeeFloor, maxRedemptionFee and minuteDecayFactor parameters. redeemCollateral updates baseRate using this redemption's drawn collateral and starting debt supply before calculating the fee, so getRedemptionRateWithDecay alone is not a same-notional execution quote.",
    "BimaPSM contracts on Ethereum swap USBD against USDC, USDT, USDe and PYUSD, but their redeem-side balances totalled only a few hundred dollars on 2026-12-22. This route models only direct redemption into BTC-wrapper vault collateral.",
    "Re-verified on 2026-12-25 (Ethereum block 26709454, hash 0x45985b2015a467a921a34971eb96b4d915c392d550d8780428c6c2fc86d72261; Hemi blocks 6030014/6030032, hash 0xd6ca27380bdf1c13373179a39bfe33f5724b5a6613e0f8c7025a481f12f44063): no collateral redemption can execute. All three Ethereum TroveManagers hold 0 collateral, and Hemi BorrowerOperations.getTCR() (0x87FED36c...) reverts with PriceFeed__FeedFrozenError(0x8154aaf0...). The Hemi esBTC branch (TM5, 100.004210 esBTC vs 5,527,850.35 USBD debt) still sets redemptionFeeFloor = maxRedemptionFee = 100%, which TroveManager rejects. Capacity is unquantified, not a measured zero."
  ],
  "usd-dinari": [
    "Observed 2026-11-15T23:24:55Z for the re-admission review. Secondary holders must open and obtain approval for a Dinari account before direct redemption; the terms exclude U.S. persons, EU countries and other restricted jurisdictions.",
    "The guide's zero-to-three-day indication and the terms' commercially reasonable T+2 business-day service are conditional processing descriptions. No unconditional payout deadline, fixed redemption minimum or same-notional funded capacity is inferred.",
    "Terms describe management fees netted from quoted yield and pass through transaction and banking charges. Neither a zero redemption fee nor a complete cost ceiling is established.",
    "The January 2026 USD+ technical redemption pause is marked Complete by the issuer's status page, with maintenance completed January 30. It is historical context, not evidence of a current suspension: https://statuspage.incident.io/dinari/incidents/ncpwtbwq."
  ],
  "usd0-usual": [
    "DaoCollateral can only pay out collateral that the 8-of-15 treasury Safe holds and has approved for it. At Ethereum block 26688560 (2026-12-22) that was about $28.9M of UsualM open to any holder, 5.4% of the $535.0M supply, plus about $13.0M of USYC and USTBL payable only to allowlisted addresses and about $7.1M of eUSD0-4 shares that are a claim on USD0 itself. The U0R position had zero allowance.",
    "USYC and USTBL can only be received by addresses their issuers have allowlisted. The M leg pays the UsualM wrapper, which only role holders can unwrap into M. eUSD0-4 vault shares, a claim on USD0, are also a registered output."
  ],
  "usd1-world-liberty-financial": [],
  "usd3-3jane": [
    "Fresh 3Jane onchain reserve telemetry reads availableWithdrawLimit(address(0)) as the current direct USDC exit bound, which is net of ring-fenced liquidity and redemption floors; private-credit NAV outside that bound is not treated as immediately redeemable."
  ],
  "usda-anzens": [
    "Redemption credits the Anzens account before a separate bank withdrawal. Foreign-account withdrawals have a $100,000 minimum and use Encryptus; that condition is not applied to the domestic rail.",
    "Wire prices are rail-specific components. No generic minimum, zero gas, uniform basis-point fee, complete cost ceiling or guaranteed settlement delay is authored for the aggregate issuer route."
  ],
  "usdaf-asymmetry": [],
  "usdai-usd-ai": [
    "Current route models the base USDai burn-and-withdraw path into PYUSD; the asynchronous queue applies to sUSDai unstaking, not direct USDai redemption",
    "Output declared 2026-07-19 from the existing reviewed note above: the modeled direct redemption pays PYUSD (tracked pyusd-paypal).",
    "Access and protocol fee corrected 2026-10-20: the issuer's October 1 update explicitly withdrew the April whitelist/KYC restriction. At Arbitrum block 516733430 (hash 0xff1fe090f9551d1e174be90e7705db7e58b5e1edd5d0bef700528351657076f8, 2026-10-20T22:32:22Z), the hub implementation slot resolves to v1.7 at 0xe6ee2cd3e4f2b3844689aa1be176e4dff744a6f9, baseToken is PYUSD and paused is false. Its ordinary withdraw entrypoints have no whitelist/role requirement and _withdraw transfers the decimal-scaled principal without a 10 bps deduction. Local and inherited blacklists, pause, available PYUSD and ordinary-holder balances still constrain execution; no exemption from legal terms is asserted.",
    "Fresh reserve telemetry reads the live PYUSD float held by the USDai contract as the executable bound, gated on baseToken() still resolving to that same PYUSD deployment. No full-supply fallback is restored: backing and an open native entrypoint alone do not establish exact-request executable capacity when the current read is unavailable.",
    "Verified 2026-08-12 on Arbitrum: baseToken() resolved to PYUSD 0x46850aD61C2B7d64d08c9C754F45254596696984, the contract's paused() read false, and its PYUSD balance was 174,318,300.42 against a USDai supply near 172.6M — the float currently exceeds supply, so the ratio is not a fixed fraction that a static model could stand in for."
  ],
  "usdat-saturn": [
    "Primary minting and direct PYUSDx wrapping remain whitelisted flows. The separate Ethereum USDat-to-USDC holder route explicitly permits requests without Saturn address whitelisting; supported-wallet and jurisdiction eligibility are not an any-holder guarantee.",
    "M0 OrderBook escrows submitted USDat, approved solvers pay USDC and partial fills are possible. Secondary-market Curve swaps remain a separate exit. The quoted route-cost guard excludes wallet gas and does not restore executable capacity or final settlement bounds."
  ],
  "usdc-circle": [
    "Reserve cash is backing evidence, not a funded and available payout rail. Ordinary bank withdrawals follow Federal Reserve business days and wire credit can take another one to three business days.",
    "Catalog correction 2026-11-29: Circle's redemption structure effective on or after October 19, 2026 charges no Circle fee on Standard (formerly Basic) redemptions and 5 bps on gross Express (formerly Institutional) redemptions, retires the prior Standard tier and removes the Net Redemption Overage from all tiers. The V9-only 5 bps issuer-fee ceiling covers the Express maximum without assuming Net Mint Redemption Credits. The March 15, 2026 schedule's 5 bps base plus 5 bps overage no longer applies.",
    "Circle and its banking partners do not charge an outgoing redemption-wire fee. Receiving-bank charges are third-party costs outside this issuer-fee ceiling, not asserted zero. No captured capacity or settlement term is increased by this cost review.",
    "Circle quotes Standard processing as two business days before bank settlement; Express processes near-instantly, also before bank settlement, and its fee is on gross redemption. Net Mint Redemption Credits are conditional on net minting and are not a universal exemption. Near-instant processing does not establish final bank-receipt timing."
  ],
  "usdcv-societe-generale-forge": [
    "White paper describes issuer-side redemption subject to KYC/AML and permitted-transferee checks"
  ],
  "usdcx-movement": [
    "USDCx exits into tracked Circle USDC through the xReserve contract; final fiat redemption remains Circle's issuer route.",
    "The Ethereum balanceOfNativeCollateral(USDC, Movement domain 10005) read remains collateral evidence only. Exact releasable capacity, all-source accounting and an elapsed completion bound are unresolved; no funded instant or atomic USDC exit is certified."
  ],
  "usdd-tron-dao-reserve": [
    "Fresh live telemetry reads the Tron PSM GemJoin's current USDT balance as the direct redeemable bound, after confirming the module's identity wiring and that buying is enabled",
    "The reviewed 5% bound is retained only as the fallback when that live read is unavailable; it matches the Tron USDT PSM balance as a share of supply at the 2026-12-22 read and does not claim the full collateralized USDD system is instantly redeemable through the PSM",
    "Capacity counts only the Tron PSM; separate zero-fee USDT PSMs on Ethereum and BNB Chain are not included."
  ],
  "usde-ethena": [
    "Ethena's collateral API does not isolate immediately liquid assets within Liquid Cash, so live reserve metadata does not override the reviewed 0.5% hot-buffer fallback",
    "Ethena also accepts redemptions into USDtb, PYUSD, USDG, RLUSD and USAT (asset availability API, read 2026-12-23). The live reader counts only USDT and USDC, which held almost all of the redeemable balance on that date."
  ],
  "usdf-astherus": [
    "Tracked metadata describes 1:1 USDT mint and redeem semantics for USDF",
    "Capacity correction researched 2026-10-20: the cited issuer sources publish no 50% USDT custody allocation or same-notional redemption bound. The delta-neutral book cannot establish withdrawable capacity."
  ],
  "usdf-falcon": [
    "Fresh live reserve metadata scores against Falcon's current stablecoin reserve bucket; redeemed assets are still credited only after the documented 7-day cooldown",
    "If the Falcon transparency API snapshot is unavailable or stale, the route is intentionally left unrated rather than falling back to a static heuristic buffer"
  ],
  "usdfc-secured-finance": [
    "Any Filecoin holder may redeem into FIL when system TCR is at least 110% and the oracle is valid. Redemptions select eligible Troves by collateral ratio; a partial redemption stops before violating the 200 USDFC residual Trove debt floor. That floor is not a holder-wide minimum.",
    "Executable capacity needs current eligible Trove debt, collateral and oracle state for the exact request. Gross ActivePool debt and collateral totals are backing diagnostics, not redeemable capacity; the native-pool reader supplies fee and route status only.",
    "FIL redemption capacity remains unquantified rather than an observed zero; no historical capacity or full-supply fallback is configured."
  ],
  "usdfr-forest-road": [
    "Only KYC-verified, nonblocked Ethereum holders use controller 0x50ac018eb6400f247ffe0fa7f1d4e0e900cdb47c and reserve 0x8317736611b542ddb4a820fe344b621a904bdd48. This is not an any-holder route; sUSDfr's separate 21-day queue and minimum do not apply.",
    "The standalone observer binds controller/token/reserve/compliance identities, current guards, canonical USDC and same-notional par previews at one block. Recorded idle cash, physical USDC and effective supply jointly constrain the measured output; receivables and idle balance alone are not capacity.",
    "Identity/read failures, unsupported sub-par or junior-capital paths and missing fresh observer evidence remain unavailable without a static fallback. Readable pause/zero facts stay adverse observations, not missing-data substitutes.",
    "Ethereum block 26577179 (2026-12-07T08:35:35Z) confirmed the guarded par path after the ReserveManager settlement-liquidity and USDfr points-hook gas upgrades. Native cash capacity and zero protocol fee still require separate same-notional gas evidence for Safety scoring."
  ],
  "usdg-paxos": [
    "Paxos commits to commercially reasonable efforts and schedules redemption after compliance checks without guaranteeing same-day USD credit.",
    "Paxos terms document free 1:1 redemption for fully verified customers with always-available on-platform USD conversion, and Paxos states USDG reserves are held 100% in US dollar deposits, US treasuries, and cash equivalents with monthly attestations; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor"
  ],
  "usdglo-glo": [
    "Brale may delay or halt redemptions and gives no deadline for wire or ACH credit.",
    "USDGLO uses Brale issuer rails; Pharos treats this as documented full-supply eventual redeemability rather than measured immediate redemption capacity"
  ],
  "usdgo-osl": [
    "Issuer fee zero is established by Anchorage's covered-stablecoin schedule, not OSL's exchange pricing. Client/bank/network charges and completed-payout timing are not bounded by that schedule."
  ],
  "usdh-hermetica": [
    "Approved wallets redeem USDh for USDCx in one Stacks transaction. Payouts come from a reserve contract, so its USDCx balance is the limit until Hermetica refills it: 8,547.88 USDCx on December 24, 2026, against about 2.05 million USDh in supply.",
    "Hermetica also redeems for USDC or USDT by arrangement with approved participants. It publishes no size or time limit for that, so it is not counted."
  ],
  "usdh-hubble": [
    "Configured 2026-08-12 as the documented PSM rail rather than CDP repayment: Hubble states USDH now maintains its peg primarily via the Peg Stability Module, which allows zero-slippage swaps between USDH and USDC, so the exit is available to holders who never opened a vault.",
    "Route status is open. The PSM reserve account 7AvwRQhSKtUUbEcP4eqYZbbKWgYyygehAqEp68nnc747 records the USDC deposit and a 50 bps burn fee, GlobalConfig 8HuhMF7ppoYdPD9fAdn9d9ZU1rL4ipty6CJEcZ5F17o1 has blockPsmBurn false, and holder redemptions were executing on December 22, 2026. CDP vault redemption is separately switched off (blockRedeem true).",
    "The ratio reflects the PSM withdrawal cap of 1,000,000 USDC per 8 hours, which was below the 1,053,490 USDC held in the module on December 22, 2026. It does not claim the overcollateralized vaults are redeemable through the module."
  ],
  "usdhl-felix": [
    "Verified USDHL/MExtension unwrap() burns USDhl and transfers canonical M0 M 1:1 with zero fee on HyperEVM for any non-blacklisted holder.",
    "Live m0-wrapper-underlying telemetry verifies M.balanceOf(USDhl) >= USDhl.totalSupply() (100.08% at review). Final fiat liquidity inherits parent m-m0 constraints, and Felix has placed USDhl in sunset maintenance mode."
  ],
  "usdk-kast": [
    "Solana SPL Token-2022 wrapper around M (M0). Direct wrap and unwrap are limited to allowlisted authorities. Any holder can swap USDK 1:1 into other M0 extensions through the M0 Swap Facility (MSwapi3WhNKMUGm9YrxGhypgUEt7wYQH3ZgG32XoWzH) with no program fee, but cannot unwrap to M there. Cash redemption is mediated by the KAST app and licensed partners.",
    "The reviewed KAST terms and M0 product description give no deadline for a holder to receive M after requesting USDK redemption."
  ],
  "usdm-mega": [
    "The direct counterparty is MegaUSD (BVI) Ltd. Only onboarded Mint Users with whitelisted wallets may redeem; U.S. persons and other restricted jurisdictions are excluded.",
    "The terms expressly name USDC as a redemption asset and permit other supported assets. No USD cash payout or direct holder claim against USDtb's issuer is inferred.",
    "MegaUSD's Mint User Agreement allows service suspensions and sets no deadline for USDC delivery.",
    "Reserve balances and upstream USDtb redemption arrangements do not establish MegaUSD's executable capacity or a 200-bps cost bound."
  ],
  "usdm-moneta": [
    "FAQ review 2026-12-22: Moneta mints and redeems directly by bank wire for KYC-verified individuals in eligible US states and for KYB-approved businesses.",
    "The default daily mint/burn account limit does not prove a global rail cap or guaranteed throughput. Contact-based higher limits are not funded capacity.",
    "The historical 1-3 business day processing description does not establish a binding completed-payout SLA.",
    "Re-reviewed 2026-10-09: the capped/minimum USD component represents only the issuer burning fee, not independent bank charges. The omitted feeBpsMax keeps all-in cost unresolved. Do not substitute fixedFee(10), add 10 bps again, omit the cap or treat bank charges as zero.",
    "Moneta and NBX issue the same Cardano token against separate reserve books; source terms for one issuer do not prove a complete whole-token route or interchangeable issuer access.",
    "Access reviewed 2026-12-22: the Moneta rail does not establish eligibility for NBX issuance, funded same-notional capacity, a completed-payout SLA or a complete cost bound."
  ],
  "usdm-monetrix": [
    "USDM requestRedeem transfers USDM to the vault, records a 1:1 escrow obligation and stores request-specific cooldownEnd. claimRedeem burns the transferred USDM and calls escrow payOut after that request's cooldown; a later config change does not rewrite its stored cooldownEnd.",
    "HyperEVM block 47935956 (2026-10-07T20:58:46Z), observed 2026-10-07T21:00:18.938Z via https://api-hyperliquid-mainnet-evm.n.dwellir.com, records redeemCooldown() of 172800 seconds (two days), not the guide's three-day text. This mutable minimum is not a completion maximum.",
    "At that pinned block, escrow owed 46,899.380174 USDC but held 45,946.339767 USDC, a 953.040407 USDC shortfall. Fresh observer balances and obligations are diagnostics only: operator funding, existing requests and separate user/operator pause flags prevent a new-holder capacity or completion guarantee. No 10%-ratio fallback or blanket closed-route claim is inferred.",
    "A separate InstantRedeem contract (0xaa556b9755C249F9B6b98F89dd20C5D4997B8F32, implementation 0xf90624991d13ed3b66470d5a0babc7f78a7c4ae4) lets any holder exchange USDM for USDC atomically for a 30 bps fee (governor-adjustable up to 1,000 bps), minimum 100 USDM, only up to the USDC held in its buffer (3,002 USDC at HyperEVM block 54617993). It is a small buffer-limited shortcut, not capacity for the full supply."
  ],
  "usdn-smardex": [
    "Replaced static supply-full model ($500.7k) on 2026-12-25 with live on-chain UsdnProtocol imbalance-headroom telemetry (evm-branch-balances usdn-imbalance-headroom). Exact _checkImbalanceLimitWithdrawal math caps live exit at max(0, balanceVault + pendingBalanceVault - ceil((totalExpo - balanceLong) * 10000 / (10000 + withdrawalExpoImbalanceLimitBps))) (~19.33 wstETH / $38,141 at 600 bps limit and 4 bps fee on block 26709480).",
    "When imbalance reaches the withdrawal limit, live telemetry publishes 0 headroom honestly as measured zero rather than missing/unavailable; protocol imbalance and two-step oracle validation windows can still delay or block initiation."
  ],
  "usdnr-nerona": [
    "Any holder can swap USDnr 1:1 for wM in one transaction through the M0 SwapFacility 0xb6807116b3b1b321a390594e31ecd6e0076f6278, on Ethereum and on Fluent. There is no queue. Unwrapping to M itself is limited to approved swappers. Pauses, freezes and extension approval apply.",
    "Capacity is the M each chain's USDnr contract holds, up to the USDnr supply there, and counts only chains where the swap is open to any holder.",
    "wM is another M0 token, not USDC. Reaching USDC takes a further sale, whose liquidity and fees are not part of this route."
  ],
  "usdo-openeden": [
    "OpenEden limits instant redemption to available liquidity and settles manual USDC redemptions in a daily FIFO queue that can take up to two business days.",
    "Payout identity reviewed 2026-09-30: OpenEden's redemption guide specifies USDC for both instant and manual redemptions; Treasury backing is not the holder payout.",
    "Live reserve-sync capacity telemetry remains suspended: a 2026-08-13 re-enable probe confirmed prod-gw.openeden.com serves ordinary clients but returns HTTP 500 to all Cloudflare Worker fetch strategies (first production cron, 2026-08-14). Falls back to documented 1:1 USDC redemption until the issuer unblocks Worker egress"
  ],
  "usdon-ondo": [
    "Corrected 2026-10-20: the configured channel is an inventory-dependent, separately whitelisted on-chain USDon-to-USDC swap, not fiat USD redemption. The earlier full-supply documented-bound model was unsupported by the cited platform backing and stock-redemption disclosures and is withdrawn; neither full-supply eventual capacity nor a replenishment completion guarantee is inferred.",
    "Capacity is the USDC that Ondo's token router reports as available for USDon redemptions: 23,334,465.58 USDC at Ethereum block 26700196 (2026-12-24), against 32,828,952.94 USDon on Ethereum. It is the lesser of balance and allowance at a wallet Ondo controls, so Ondo can withdraw it at any time."
  ],
  "usdp-parallel": [
    "Output declared 2026-07-19: Parallel V3 docs state stablecoins can be burnt at oracle value for any asset in the backing (or redeemed pro-rata across it), and the implementation page lists the current per-chain backing set — frxUSD, sfrxUSD, USDe, sUSDe (Ethereum); USDS, sUSDS, USDC (Base); USDe, sUSDe (HyperEVM); USDC and the ygamiUSDC Silo Vault (Avalanche). The declared set is the full documented backing including the untracked ygamiUSDC vault token; the set is DAO-mutable.",
    "Redemption is per chain: each Parallelizer can redeem only up to the USDp it issued, and only Ethereum, Base, HyperEVM and Avalanche have one. On December 23, 2026 about 94% of redeemable issuance was on HyperEVM and only about 1,421 USDp on Ethereum, where about 54,000 USDp circulate, so most holders elsewhere must bridge first."
  ],
  "usdp-paxos": [
    "Paxos commits to commercially reasonable efforts and schedules redemption after compliance checks without guaranteeing same-day USD credit.",
    "Paxos terms document free 1:1 redemption for fully verified customers with always-available on-platform USD conversion, and monthly attested NYDFS-eligible reserves are held entirely in cash deposits, short-dated US Treasury bills, overnight reverse repos, and government money market funds; Pharos applies the uniform 75% major-issuer haircut to that ~100% attested highly liquid share for a 25% documented immediate hot-buffer floor"
  ],
  "usdpt-western-union": [
    "Configured 2026-08-12: Anchorage Digital Bank N.A. is the federally regulated issuer that mints and redeems USDPT, and its Covered Stablecoin Terms state that presented tokens are redeemed at Par Value, so the issuer rail is the modeled holder exit rather than Solana secondary liquidity.",
    "Access is client-gated, not open: the terms state ADB 'redeems Covered Stablecoins exclusively from Clients' and 'does not redeem Covered Stablecoins from Non-Clients', so an ordinary Solana holder must first onboard to Anchorage.",
    "Settlement is modeled as days rather than the same-day issuer default because the terms commit only to 'commercially reasonable efforts to process redemption requests promptly' and publish no timeframe; the terms also let ADB 'refuse, suspend, or limit any redemption request in its discretion', including for liquidity management.",
    "Capacity stays documented-bound on full supply: the monthly Deloitte reserve attestations evidence backing but not immediately executable settlement liquidity, and no public API or on-chain view exposes a per-token redemption buffer."
  ],
  "usdq-quantoz": QUANTOZ_NOTES,
  "usdq-quill": [],
  "usdr-rise": [
    "The holder path swaps USDR to wM via RISE SwapFacility 0xb6807116b3b1b321a390594e31ecd6e0076f6278 with 0 bps protocol fee (matching wm-m0). Extension approval, pauses and permissioning apply. Native-M approved-swapper telemetry is not wM output capacity and must not be inherited. Downstream wM-to-USDC liquidity is separate."
  ],
  "usdrf-realfi": [
    "Only approved accounts can redeem: onboarded Mint Users with a whitelisted Cardano address, or addresses on the Ethereum allowlist. The USDrf Terms give holders without an issuer account no direct redemption claim, and approval may be denied, suspended or revoked. Retail holders exit through Cardano or Ethereum DEX liquidity, which this issuer route does not model.",
    "On Ethereum, allowlisted accounts request redemption from contract 0x1a4c017A948728B156Ef4D3377E7959FB7d9E783, which pays USDC at 1:1 with no contract fee after a RealFi operator executes the order; RealFi can pause or upgrade the contract, and the USDC reserve is held off the contract.",
    "Mint Users choose the Eligible Asset for each Redeem Order: U.S. dollars to a connected bank account, USDC, or other assets the issuer accepts from time to time. The fiat USD output follows the base redemption obligation; no stablecoin payout identity is asserted.",
    "The daily and monthly throttle limits are unpublished, and RealFi says automated circuit breakers will slow redemptions as liquidity coverage approaches minimum thresholds. Throttles, discretionary limits and suspension rights leave capacity unquantified.",
    "RealFi's stated buffer of 10-20% of TVL in Treasuries and money market funds, its 10% floor and its target of liquid reserves covering 120% of expected 7-day net redemptions are unverified reserve policy. No attestation was published by 2026-11-15, so these targets establish no executable capacity.",
    "The peg-stability page also describes a PSM that market makers use for near-instant swaps under limits. No contract, access terms, fees or capacity are published for it, so it is not modeled as a holder route."
  ],
  "usdrif-rif": [
    "Settlement review 2026-10-07: at Rootstock block 9304993 (2026-10-07T15:41:38Z), legacy MoCSettlement getters revert because the protocol migrated to V2; its old 90-day target is not a current USDRIF payout maximum.",
    "The RIF bucket queue 0x47f5014115d3bb29b20b5168ee75050d6f8c3bf1 at the same block uses implementation 0x8d7a31357ba29fecd3e6ce5b6110a2a28f619c97 and min/max operation waits of 1/6 blocks. These are execution-eligibility thresholds, not deadlines: guarded batch execution and failed operations leave final payout unbounded. Keyless pinned RPC: https://public-node.rsk.co.",
    "The RIF bucket flux capacitor limits redemption size: on 2026-12-22 (Rootstock block 9519451) mint and redeem volume shared a 2,000,000 RIF allowance that decays over 24 hours (about 72,000 USDRIF at that RIF price), and a larger single redemption reverts. Governance can change the limit. Redemption also reverts if bucket coverage is at or below the 2x protected threshold."
  ],
  "usds-sky": [
    "Fresh Sky reserve telemetry uses current PSM USDC balance as immediate capacity; fallback retains the reviewed 33% heuristic when live metadata is unavailable",
    "USDS <-> USDC routes through LitePSMWrapper-USDS-USDC and the fee-free DAI <-> USDS converter, so it shares the same LitePSM liquidity path as DAI"
  ],
  "usdsc-startale": [
    "1:1 wrapper around M: mint by wrapping, redeem through M0's shared SwapFacility; underlying M is backed by T-bill collateral attested by M0 Validators",
    "Fresh live reserve metadata reads the current M balance held by the USDSC extension and verifies the configured SwapFacility path is enabled for the approved swapper.",
    "Config-level cap reflects that the USDSC->M unwrap does not by itself return the holder to a liquid stablecoin; the downstream M redemption rail still gates actual par exit"
  ],
  "usdsm-stable-mint": [
    "Eligibility: Legal and natural holders after issuer acceptance and full AML/KYC onboarding, including Redemption-Only Clients; no self-serve registration.",
    "Minimum: No minimum applies to redemption under section 9.1.",
    "Documented any-amount par entitlement is eventual-only, including the specified surviving claim after termination. The days category is diagnostic, not a numeric SLA; no immediate capacity or all-in zero-cost assumption is inferred."
  ],
  "usdso-somnia": [
    "This configured reserve-sync feed and its capacity evidence cover Somnia-local custody only. The other twenty reviewed native deployments and cross-chain transfers have no integrated exact-route execution/cost feed here; this route is not a whole-product or cross-chain exit certificate.",
    "The BrandedCustodian burns caller-owned USDso with allowance and returns Somnia frxUSD. Token freezes, available custody and isolated-backing configuration govern execution; isolatedBackingEnabled was false at Somnia block 439069606 (2026-10-15T10:43:10Z).",
    "Matching local frxUSD custody and child supply at Somnia block 439069606 (2026-10-15T10:43:10Z) is backing evidence, not a perpetual full-supply capacity bound or downstream fiat promise. Capacity requires fresh exact-custodian frxUSD redemption telemetry; no static fallback is configured.",
    "Without fresh exact-route telemetry, capacity remains missing rather than an observed zero."
  ],
  "usdsui-sui": [
    "Bridge reserve docs describe API-gated issuer redemption and reserve management; Pharos models current support as documented eventual primary-market redeemability, not an independently measured instant buffer"
  ],
  "usdt-tether": [
    "Tether may delay or suspend redemptions and sets no deadline for credit to the verified customer's bank account."
  ],
  "usdtb-ethena": [
    "Anchorage redeems at par for clients only, subject to the fee schedule (no issuer fee; gas/network fees remain holder-borne). It may limit, delay or suspend requests and publishes no routine T+0/T+1 settlement window or immediate redemption floor.",
    "The 2026-10-31 examination reported 99.035% BUIDL and 0.965% demand deposits, with no USDC allocation. At 2026-12-18 14:28:47 UTC the issuer feed showed $331.48M BUIDL, $20.73M in assets in motion and 0.000458 USDC. These balances do not support the former 10% USDC buffer.",
    "BUIDL offers daily NAV redemption. Circle's off-ramp and the Securitize/Ethena facility serve eligible fund investors. The facility launched with $25M USDC and has a conditional $100M maximum. Neither commits liquidity to USDtb holders."
  ],
  "usdu-unitas": [
    "An issuer-operated role submits each redemption. The contract burns USDu and transfers one stablecoin in the same transaction, with no request or claim queue: USDT on BNB Smart Chain, where about 90% of supply sits, and USDC on Solana.",
    "Current terms describe pro-rata underlying collateral subject to protocol rules and throttles without a complete payout-identity commitment."
  ],
  "usdu-universal": [
    "Eligibility: Aquanow-onboarded professional clients after KYC/AML; issuer FSRA permission excludes retail clients.",
    "Minimum: $100,000 appears in the whitepaper's benchmark table dated September 12, 2025, not a fixed January 2026 contractual minimum. The minimum may change; no current numeric minimum is modeled.",
    "Do not inherit Paxos 25% hot-buffer capacity or fee values.",
    "Documented full-position entitlement is eventual-only and eligibility-gated; insolvency proceeds may be pro rata. Reserve examination/backing is not redemption capacity; no immediate USD amount, unconditional bank-credit duration or all-in fee bound is inferred."
  ],
  "usdv-delpho": [
    "outputAssets (usdc-circle, usdt-tether) is scoped to the Stablecoin market (HyperEVM USDC and USDT0); the separate HYPE/kHYPE market pays HYPE/kHYPE collateral and is not covered by this stable-basket output mapping.",
    "Any USDV holder may queue direct market redemptions on a 24-hour epoch cycle (epochDuration = 86,400s, withdrawalRequestCutoff = 43,200s, withdrawalWaitEpochs = 1); requests in the final 12 hours of an epoch settle in the next epoch (maximum 48 hours = 172,800s).",
    "Per-24h caps apply (Stablecoin market: 5 to 50,000 USDV/tx, 150,000/wallet, 250,000 global; HYPE market: 100 to 10,000 USDV/tx, 50,000/wallet and global). A separate USDC PSM (25 bps, 10,000 USDV/day cap) is outside this queued route.",
    "Redemption fills only against positions in the chosen market; the HYPE/kHYPE market had one borrower, owing 3,000 USDV against kHYPE, at the 2026-12-24 check."
  ],
  "usdx-hex-trust": [
    "HT Digital Assets requires onboarding and a separate redemption agreement without publishing a payout deadline."
  ],
  "usdxl-last": [
    "Live reserve telemetry (usdxl-facilitators) reads GSM getAvailableLiquidity(), getGhoAmountForBuyAsset(1,000 USDt0), canSwap(), getIsFrozen(), and getIsSeized() in one HyperEVM Multicall3 batch and binds output identity to usdt-tether. At HyperEVM block 54869188 (2026-12-25T19:29:36Z), getAvailableLiquidity() returned 56,927.571252 USDt0 (56.48% of 100,792.96 USDXL supply), getGhoAmountForBuyAsset quoted 100 bps across 1k–56.9k USDt0, canSwap was true, and frozen/seized were false. Missing or stale live telemetry leaves capacity unrated with no static fallback.",
    "Governance caveats (no timelock): (1) single EOA 0x096f03ae4c33e9c9c0ec0dcba29645382c38896b holds CONFIGURATOR_ROLE and can change the fee strategy (with no on-chain ceiling) and exposure cap at any time with no timelock; (2) 2-of-3 Safe 0xc2b3075fb1ac9f5ecc1e2c07da8bccc43e7083fb holds the GSM default admin role and can move or rescue any token held by the stability module, including the hyUSDT0 receipts backing redemptions, with no timelock (verified at HyperEVM block 54653564).",
    "Sol curation campaign 2026-10-11 (G58EUROT), reviewed 2026-10-11T08:41:59Z. HyperEVM USDXL 0xca79db4b49f608ef54a5cb813fbed3a6387bc645 is redeemed through GSM proxy 0xcb17105f6a7a75d1f1c91317a4621d9aaafe96fd into USDt0 0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb (tracked as usdt-tether). No HyperCore-to-HyperEVM conversion or whole-deployment availability is certified.",
    "Exact implementation 0xdc6ed7834f8693fc2691e1b70ea0ccec557c8f26 exposes inherited permissionless buyAsset(minAmount, receiver): approve USDXL, transferFrom the holder, burn gross USDXL and transfer underlying in the same transaction. notFrozen/notSeized and available liquidity/current exposure constrain execution; a revert is not evidence of whole-asset exhaustion. The separate buyHyAsset output is a lending receipt and is not included in this route.",
    "The live app advertises Burn USDXL to redeem USDT0, subject to available liquidity. The agent-reference bundle still says direct redemptions are not currently enabled; verified exact implementation, pinned identities and displayed Buy Asset transactions corroborate the current route without inventing its launch date. No supply-full bound, static sampled capacity, zero fee, fee maximum or end-to-end cross-chain settlement bound is authored."
  ],
  "usn-noon": [
    "Redemption runs on-chain through RedeemHandlerV2 (Ethereum 0xAb0c423975B446e785E21B9b10F3B421c8ED9197) for whitelisted, KYC-verified users only: a holder queues a request with directRedeem and an issuer-held approver key executes it, burning USN and paying USDC or USDT from an issuer treasury wallet, and a request not approved within 48 hours expires. ToS Section 6 commits to 1:1 redemption less applicable fees within five Business Days while reserving the right to delay redemptions, Section 29 reserves absolute and unfettered discretion to gate redemptions, and a submitted redemption request is unsecured debt owed by the Company",
    "The reviewed reserve mix is majority Fasanara FTAC private credit with a three-month redemption window (64.4% of the 2026-10-27 Accountable attestation), with delta-neutral funding-rate arbitrage a listed ToS Section 5 reserve category and the second-largest slice at 22.8% ($8.85M Hyperliquid book). The 15% capacity ratio remains a historical heuristic estimate, not an observed immediate buffer or an issuer-guaranteed floor.",
    "Noon's published liquidity waterfall (20% of TVL same-day, 60% at T+3, 100% at T+5) is non-binding: it is stated in calendar days against the ToS Business-Day SLA and rests on an undisclosed multi-party PLMS facility, so it is not credited as settlement or capacity evidence",
    "The published collateral wallets are not read as live capacity: their balances are transient ($3.05M of USDC/USDT at the cited 2026-09-14 block fell to about $0.33M at Ethereum block 26,299,805 (2026-10-29)), one listed wallet is a plain EOA ops account, and they do not reconcile with Accountable's Undeployed bucket",
    "Noon documentation states a same-day redemption quota of 20% of protocol TVL, while the on-chain RedeemHandlerV2 caps approved direct redemptions at 5,000,000 USN per UTC day (read 2026-12-22; adjustable by its admin). The 15% capacity estimate is limited to that daily cap. Operational same-day settlement does not supersede the binding five-Business-Day terms and extraordinary gating."
  ],
  "ussd-sonic-labs": [
    "Sonic's public page describes a broader upstream supported-USD-asset set, but the deployed direct holder route is the USSD BrandedCustodian. At Sonic block 77432523 its custodianTkn() returned Sonic frxUSD (0x80Eede496655FB9047dd39d9f418d5483ED600df).",
    "Fresh reserve telemetry reads the BrandedCustodian's totalAssets() (its frxUSD balance) as the live executable exit bound; when the read is unavailable the route is left unrated instead of assuming full-supply immediacy.",
    "Re-read 2026-08-12 at Sonic block 77432523: totalAssets() and frxUSD.balanceOf(custodian) both returned 2,081,316.47, confirming the escrow read measures the asset the redemption pays out; redeemFee() was still 0. The custodian has no pause function, but the USSD token admin Safe can pause transfers or freeze an account, which blocks the burn that redemption requires."
  ],
  "ustb-superstate": [
    "Route remodeled 2026-08-12 from the same-day fiat issuer rail to the on-chain rail the live adapter already measures: Superstate's smart-contract docs describe the USTB RedemptionIdle `redeem` function burning USTB and returning USDC in one transaction, and the fund page states USDC proceeds are delivered immediately including on non-business days, subject to available liquidity.",
    "Access stays whitelisted rather than permissionless because every holder must be allowed on Superstate's AllowlistV4 contract, which admits investors that cleared KYC and the investment agreement, plus audited DeFi protocols at Superstate's discretion.",
    "Fresh live reserve telemetry uses the on-chain USDC balance of Superstate's RedemptionIdle contract as the bounded current direct capacity, with the liquidity API's Circle USD availability kept as context",
    "NAV/AUM remains reserve evidence only and is not used as immediate redemption capacity"
  ],
  "ustbl-spiko": [
    "Modeled as account-gated fund-share redemption at NAV; cutoff times and bank rails make the backstop slower than on-chain stablecoin liquidity. On Ethereum, Spiko's MultiATM 0xBD6AD96f51E8d732811587468d0E2F9EFa55f605 also lets any allowlisted wallet (PermissionManager group 6) swap USTBL for USDC atomically, with no fee on 2026-12-22, priced at the lower of the last two NAV oracle rounds and capped by the USDC the contract holds. That balance varies: on December 24, 2026 at 13:48 UTC (Ethereum block 26700630) 795,000 USDC left the contract, and the 50,798 USDC that stayed were about 0.03% of a supply worth about $176.8M. The exit test sells 5% of supply, so the swap is described here and not counted.",
    "Capacity is documented eventual-only redeemability. NAV, class totals and dated gross bank-cash positions are backing diagnostics, not funded withdrawal commitments. Authenticated instant availableAmount is investor/bank/day scoped, was not observed here and cannot be multiplied across holders or treated as coin-wide capacity; bankSupportsInstant without an actual bank ID is not bank confirmation, and EUR amounts require contemporaneous admitted FX."
  ],
  "usx-solstice": [
    "Retail users access USX primarily through DEX liquidity or the Solstice platform, while the primary mint/redeem rail is institution-only",
    "Reviewed 2026-12-22: on-chain redemptions through the USX program are paid in USDC. Solstice docs name USDG as the primary redemption asset, but the program's USDG depository has held only test amounts since its 2026-04-06 setup."
  ],
  "usyc-hashnote": [
    "Circle offers near-instant USDC redemption up to the instant-redemption cap, with T+0 or T+1 settlement above it.",
    "Payout identity reviewed 2026-09-30: https://usyc.docs.hashnote.com/overview/subscription-and-redemption specifies that the modeled USYC Teller burns USYC and returns USDC; Private Liquidity Teller terms are separate.",
    "The documented supply-full bound is eventual issuer redemption only. Public Teller totalAssets(address(0)) and default-account redemption limits are diagnostics, not capacity for any actual holder: authority, receiver eligibility, account quota and the treasury's payout-plus-fee budget must all be proved by an exact holder-scoped Teller observer before a measured branch is admitted."
  ],
  "uty-xsy": [
    "Output re-reviewed 2026-10-02: current YieldPoint documentation and the Base UTY vault's asset() identify Base USDC (0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) as the payout asset. UTY-to-USDC redemption is Base-only; spoke holders must bridge UTY to Base before requesting redemption.",
    "The current getBondingPeriod() is 604800 seconds (7 days), establishing the async request's minimum unlock delay, not a guaranteed completion SLA. redeemById pays from the on-chain USDC buffer; current executable capacity remains unverified; the verified vault code charges no redemption fee. The small-amount instant extension does not establish a same-notional stress exit.",
    "Capacity is unquantified: at Base block 74127468 (2026-12-23) the vault held about 1,242 USDC above pending requests, the instant path was off, and redemptions wait seven days for the operator to fund them. Current asset and hedge composition is not itemized."
  ],
  "uusd-youves": [
    "Youves is modeled through the holder conversion right, not borrower repayment: uUSD holders can announce conversion and sell locked uUSD against eligible collateral after the 24-hour window unless a minter volunteers sooner",
    "Vaults above the holder conversion barrier cannot be selected, so the route is a documented stress-floor mechanism with execution constraints rather than an instant redeem-all buffer"
  ],
  "vbill-vaneck": [
    "Qualified purchasers redeem fund shares at NAV through Securitize's primary market.",
    "Current public terms impose a 72-hour postissuance transfer/redemption hold. This is an eligibility condition, not a 72-hour settlement guarantee. On Ethereum, registered investor wallets can also swap VBILL for RLUSD atomically at NAV through Securitize's off-ramp contract 0x1ed617529d80ae87e6611f11d8de8532eced42bc; it charged no fee when read on 2026-12-22 and is limited to the RLUSD a single liquidity wallet has approved (about 11.8 million), so it is not full-supply capacity."
  ],
  "vchf-vnx": [
    "Pharos VNX correction review (issue #1462), 2026-10-17: VNX Global Ltd. is the current Bermuda-licensed issuer. The institutional route is for verified institutional customers only; VCHF and VGBP have minimum transaction thresholds of CHF 100,000 and GBP 100,000 respectively. The config schema supports only a USD numeric minimum, so no native-currency threshold is relabelled as minRedeemUsd.",
    "Redemption is customer-initiated at face value, through direct cancellation against reserves or buyback into VNX's liquidity pool. Fiat to the customer's bank averages approximately one business day. Optional external-provider crypto conversion is a separate approximately three-hour leg, not the modeled fiat endpoint or an unconditional completion guarantee.",
    "Conditional eligibility, AML/ATF and liquidity controls remain operative. Daily redemptions above 10% of supply trigger liquidity-position review and emergency reserve-tranche access; that threshold is not a redemption capacity ceiling or funded executable liquidity. Supply-full remains an eventual issuer-term model only, with capacity, settlement and all-in cost withheld from scoring until separately bound.",
    "Pharos VNX correction review (issue #1462), 2026-10-17: the current institutional documentation complements the governing VNX Global terms, previously reviewed 2026-10-09. Those terms permit reserve-related delay and in-kind redemption. No unconditional settlement SLA, complete cash output or currently executable capacity is inferred.",
    "Fee review retained 2026-10-09: the CHF 30 component binds one CHF SWIFT account withdrawal, not every possible VCHF payout rail. The separate 3% unused-funds charge remains account-history-dependent. No feeBpsMax, minFeeUsd, gasOrBridgeCostUsd or all-in ceiling is authored; the account history, rail, payout count and remaining charges are unbound."
  ],
  "vgbp-vnx": [
    "Pharos VNX correction review (issue #1462), 2026-10-17: VNX Global Ltd. is the current Bermuda-licensed issuer. The institutional route is for verified institutional customers only; VCHF and VGBP have minimum transaction thresholds of CHF 100,000 and GBP 100,000 respectively. The config schema supports only a USD numeric minimum, so no native-currency threshold is relabelled as minRedeemUsd.",
    "Redemption is customer-initiated at face value, through direct cancellation against reserves or buyback into VNX's liquidity pool. Fiat to the customer's bank averages approximately one business day. Optional external-provider crypto conversion is a separate approximately three-hour leg, not the modeled fiat endpoint or an unconditional completion guarantee.",
    "Conditional eligibility, AML/ATF and liquidity controls remain operative. Daily redemptions above 10% of supply trigger liquidity-position review and emergency reserve-tranche access; that threshold is not a redemption capacity ceiling or funded executable liquidity. Supply-full remains an eventual issuer-term model only, with capacity, settlement and all-in cost withheld from scoring until separately bound.",
    "Fee-component review, 2026-10-20: GBP 30 binds one GBP SWIFT platform-account withdrawal only. The separate 3% unused-funds charge is account-history-dependent; payout count and other applicable charges are unbound. Preserve all capacity, settlement and cost scoring gaps and the October 17 terms-gap review; no all-in fee ceiling or completed bank-credit SLA is established."
  ],
  "vnxau-vnx": [
    "The historical VNX platform route offered fiat or supported cryptocurrency sale proceeds and physical bars starting at 1 kg; this is not a fixed complete payout basket or an atomic stablecoin redemption.",
    "Re-reviewed 2026-10-02: the June 19 primary notice suspends the legacy vnx.li issuer-platform exchange from June 30, 2026 at 18:00 CET and ends the remaining-balance withdrawal window July 31 at 18:00 CET. The exact legacy rail is reviewed suspended and receives no capacity or credit. The current VNXAU page states that purchase, sale, exchange, custody and trading services are not provided by VNX Commodities AG while holder rights remain governed by contractual arrangements. This does not establish whole-token exit failure or wind-down.",
    "Historical physical collection/delivery starts at 1 kg in kilogram multiples. The historical one-business-day statement applies to purchase/sale transactions, not bullion release or delivery, so it cannot supply a physicalToUsd settlement leg. Unpriced cross-border logistics remain unavailable. No physicalToUsd block is admitted from these suspended-platform disclosures.",
    "The current transparency page still links only the December 31, 2025 AREVA AUP. Its historical 13,100 gross grams and non-assured holder-rights notes do not establish current bar inventory, release throughput, purity-adjusted weight or currently available holder service.",
    "VNX Global's current terms separately permit proprietary exchange of Commodity Tokens, including VNXAU, for fiat or other digital assets. Section 6 makes that service resource-dependent, discretionary and not guaranteed. This successor venue is not a physical redemption obligation and does not establish a complete payout set, current same-notional execution capacity or settlement maximum. The old issuer-platform suspension is not evidence that all VNXAU market exits have ceased.",
    "Source recovery 2026-10-21: the legacy VNX Commodity Token Terms PDF still returns AmazonS3 AccessDenied, including a normal browser GET. The current linked VNX Global Terms refer commodity-token holder rights to separate VNX Commodities terms rather than reproducing them: Annex II lists only VCHF and VGBP, while Annex III's conversion and withdrawal fees do not establish a complete VNXAU-specific proprietary-exchange or physical-redemption charge. Do not assign the 2% conversion figure to VNXAU, infer that existing property rights vanished, or restore this legacy rail from the unrecovered document. No route review date or scoring datum is renewed.",
    "Independent verification found that Metals.io still directs physical-redemption requests in 1 kg multiples to support@vnx.li, without publishing a release timeline or evidence that the issuer service resumed. Its current Etherlink VNXAU market interface separately returned an indicative 1,000-token sale quote in USDC, subject to sign-in and execution. This is a secondary-market diagnostic, not physical redemption, measured same-notional capacity or proof that every holder can execute."
  ],
  "wars-argentine-peso": [],
  "witry-brix": [
    "Canonical Ethereum cooldownShares/unstake releases iTRY subject to the request-specific cooldownEnd and sender/receiver restrictions. At reviewed block 26122489 cooldownDuration was 300 seconds and MAX_COOLDOWN_DURATION is 90 days; neither is an unconditional final USD completion SLA. A new cooldown resets the accumulated request deadline.",
    "Fast redeem through the instant redeem forwarder 0x1311052a008bf737ca3d0ce749a5cf8703a7ab8f pays iTRY in the same transaction, without the cooldown, while the Brix admin keeps it enabled. On Ethereum the receiver must be whitelisted for iTRY. cooldownShares/unstake remains the fallback path.",
    "iTRY redemption is whitelist-gated. On 2026-12-22 the Fast Access Vault was empty with a zero target. In that state a redemption burns iTRY onchain and emits a custodian transfer request, so payment depends on the custodian rather than the contract. The empty vault does not establish exhaustion of other issuer resources.",
    "The tracked iTRY payout is TRY-denominated. USD capacity requires a same-path valuation and executable liquidity.",
    "The whitelist applies to iTRY on Ethereum. On MegaETH, iTRY was open to any address that is not blacklisted on 2026-12-23.",
    "MegaETH redemption additionally requires the Ethereum composer and return bridge; canonical cooldown release does not bound cross-chain completion."
  ],
  "wm-m0": [
    "Ethereum wM wrap and unwrap are callable only by SwapFacility 0xB6807116b3B1B321a390594e31ECD6e0076f6278, and its M to wM and wM to M conversions require M_SWAPPER_ROLE. _unwrap checks pause and the original caller's freeze state, burns the facility's wM and sends nominal M to the facility. Other holders can use the facility only to swap wM 1:1 into another open M0 extension.",
    "The reviewed implementation was previously identity-bound to Ethereum wM at block 26095800 in the October 1 risk review; this source review does not claim a fresh proxy/storage checkpoint or identical controls on every chain.",
    "M0 documents extension-to-extension swaps as atomic, permissionless and without trading fees. Conversions to or from M need an approved M swapper, and all paths depend on the extension staying enabled, the caller being unfrozen and the wrapper being unpaused.",
    "Live M-balance metadata is a reserve-derived bound, not an exact holder execution certificate or same-notional unwind curve. It cannot prove current allowance, access, gas, rounding, settlement confidence or downstream USD realization.",
    "Unwrapping returns M, not USDC or fiat. Current M0 Orchestration coverage is per liquidity source and requires an authenticated supported-assets/quote read; generic 1:1 or any-size statements do not establish an executable current exit quote."
  ],
  "wsrusd-reservoir": [
    "The modeled route composes the ERC-4626 unwrap into rUSD with the downstream Reservoir PSM exit, so its final output is USDC",
    "Fresh capacity telemetry must bind canonical USDC, Ethereum block/header clock, PSM identity and the Savingcoin rUSD asset and rounded conversion. The balance-sheet API remains unverified composition evidence, not executable cash.",
    "rUSD, srUSD and wsrUSD all share PSM 0x4809010926aec940b550d34a46a52739f996d75d; the USDC inventory is one shared resource, never three additive buffers.",
    "When the PSM read is unavailable the adapter withholds telemetry entirely, and no static capacity is assumed",
    "Branch identity reviewed 2026-10-07: verified Savingcoin constructor and deployed code identify rUSD 0x09d4214c03d01f49544c0448dbe3a27f768f2b34 as the underlying; withdraw burns wsrUSD and mints rUSD. This is not an obligatory srUSD SavingModule redemption. Only fresh admitted branch reads may establish the current zero protocol fee; unavailable fee evidence remains unquantified.",
    "Holder eligibility reviewed 2026-10-09T10:31:38Z by Sol curation campaign 2026-10-09 (Lane02Reservoir): Savingcoin withdraw/redeem has no holder allowlist or administrative role gate; the immutable rUSD output then enters PSM redeem, which is external whenNotPaused with no holder role gate. Any holder can invoke the native on-chain route with the necessary balance/allowance, subject to the current PSM pause and available USDC. The issuer product's non-U.S./non-sanctioned user restriction is retained as interface/legal context, not invented on-chain whitelisting.",
    "Current savings documentation states wsrUSD carries no fees and has no lock-up; it conditions immediate redemptions on available PSM liquidity. Verified Savingcoin _withdraw burns shares and mints rUSD without the separate srUSD SavingModule fee. Preserve the existing formula/rounded-conversion fee model and current-state producer requirements: zero stated protocol fee is not zero rounding loss, gas, all-in same-notional cost, or an unconditional whole-position settlement guarantee."
  ],
  "wtgxx-wisdomtree": [
    "Same-day settlement depends on U.S. trading-day cutoffs; 24/7 dealer settlement is modeled as platform primary-market access, not independent on-chain liquidity."
  ],
  "wusd-worldwide": [
    "WSPN requires administrator approval for bank withdrawals after conversion to USD and sets no deadline for bank credit."
  ],
  "xagm-matrixdock": [
    "XAGm redemption value follows Matrixdock's published silver-per-token mechanics; the issuer redemption fee is the published 0.50% per order, while physical delivery and cash-out costs are not part of that fixed fee"
  ],
  "xauh-herculis": [
    "Minimum physical redemption is 500 XAUH (500g fine gold) for KYC-verified customers; 3% fee at 500g and 1% at 1kg or more, excluding delivery, insurance, assay, and taxes.",
    "Schedule 2 describes burn-before-release workflow with transaction-specific estimated timeline; no binding settlement business-day maximum is published."
  ],
  "xaum-matrixdock": [
    "Primary minting and redemption into USDC or USD fiat require KYC, settle within T+3 days, and physical gold redemption currently starts at one 1 kg LBMA bar (32.148 XAUm)"
  ],
  "xaut-tether": [
    "430 XAUt is the documented conservative deposit threshold, not a fixed delivered bar weight: full bars vary and excess tokens are returned. Switzerland delivery is additional and unpriced."
  ],
  "xdai-gnosis": [
    "Modeled as a bridge-backed stablecoin redemption route into DAI rather than an independent fiat issuer rail"
  ],
  "xgld-unitas": [
    "Any native BNB holder can redeem to XAUt 0x21cAef8A43163Eea865baeE23b9C2E327696A3bf through XGLDRedeemer 0x2Ac5abD45FeA3D72AFC1c68500Ba4a677153003C, not physical gold or USD. The seven-day delay is admin-settable up to 30 days and is not an end-to-end completion SLA; claims need enough XAUt in the redeemer. Base holders must bridge to BNB. No measured funded capacity, static buffer or full-supply bound is inferred.",
    "Whitelisting of direct minting does not imply restrictions on local XGLD holder transfers. The issuer's purchase guide separately identifies LI.FI/EIP-7702 and PancakeSwap secondary access; those interfaces establish neither an exact-capable DEX model nor same-notional exit capacity. The issuer guides still name only BNB and Base; independently reviewed Ethereum and Mantle representations are not asserted to have direct native redemption."
  ],
  "xgz-goldzip": [
    "Ordinary eligibility: platform onboarding and ongoing AML/KYC compliance. Current BVI terms retrieved 2026-10-20 name GoldZip Company Limited (2056034) as issuer and default operator unless an operator is appointed; the former Singapore administrator and Hong Kong-resident exclusion are no longer present in those terms. No permissionless access or universal jurisdiction eligibility is inferred.",
    "Ordinary minimum: one Good Delivery Bar for 1,000 XGZ. Each token represents one gross gram of 99.99%-fine gold; deliverableOuncesPerToken expresses fine-gold content. Rules 3.1.3 require the customer's token deposit and collection selection within 72 hours after the customer is provided the information specified in Rule 3.1.2; this is a customer-response deadline, not a payout or delivery guarantee.",
    "Current Rules collection site: Horsemart Service Limited, Unit A1, Ground Floor, Block A, Tsing Yi Industrial Centre, Phase 1, 1-33 Cheung Tat Road, Tsing Yi, New Territories, Hong Kong; 9 am to 5 pm Monday to Friday excluding public holidays and weekends, by appointment only. This replaces the formerly cited Brinks Singapore location. Appointment availability and unconditional completion remain unbounded.",
    "Current Rules fee schedule: US$100 per application; deposit and redemption each 0.25% of gold value at the operator-determined prevailing price, with one-bar/1 kg minimum; late collection 5 XGZ per attempt; storage waived until further notice; transfer 0.01% paid by sender. The page heading retains an unfilled 2026 date placeholder, so retrieval is not a source publication date. The old per-kilogram fee ladder and ordinary-fee conflict are superseded; no all-in USD cost bound is inferred.",
    "Terms clauses 4.2-4.3 deny proprietary bar interests or their cash value; title passes only on collection. The administrator may change the token-to-bar exchange rate or suspend ordinary redemption.",
    "Issuer-change notice dated 15 October 2026 announces BVI GoldZip Company Limited (2056034) replacing Singapore GoldZip Pte Limited (202119587H), subject to lawful implementation. The Ethereum contract is unchanged; no token swap is required and the outgoing issuer is not released without the required consent or legal basis.",
    "Additional special exit: the window to notify rejection of or objection to the issuer change and elect the special exit closed on 5 November 2026 at 23:59 UTC for the entire Ethereum XGZ balance in a verified self-custody wallet. No minimum applies and fractional balances qualify; partial exits and exchange-hosted wallets do not. Exchange holders may notify their objection and election on time while withdrawal is pending but must complete verification and token delivery. Ordinary redemption remains available.",
    "Special-exit settlement: USDT on Ethereum to the same verified wallet, within 14 Business Days after that deadline, subject to lawful identity checks, wallet verification and token delivery. If lawful settlement or these prerequisites remain outstanding, settlement follows promptly once resolved; the timely election and claims for issuer-caused delay survive, and open-ended discretionary refusal is not permitted. Business Days require banks open in Hong Kong, Singapore and the BVI. The deadline-date Hong Kong weighted-average XGZ traded price applies, with issuer discretion over sources and a fair-price fallback; methodology remains confidential. This is not a fixed gold-NAV payout or 14 days after verification.",
    "Special-exit administration and redemption fees are waived; the ordinary 0.25% fee referenced in the notice is waived. Instructed special-exit/test XGZ transfer fees are refunded or credited and instructed verification-test transaction fees are reimbursed. Other applicable gas remains with the holder; no all-in zero-cost assertion is made.",
    "No physical-to-USD composition is authored. Zero physical feeModel deductions mean no modeled all-in deduction, not free delivery: operator-priced gold-value fees and unbounded transport/assay/sale costs do not establish one complete fixed deduction. Capacity and settlement remain diagnostic; no immediate funded USD amount or guaranteed completion is inferred."
  ],
  "xmd-metal-dollar": [
    "XPR Network mint and redeem are open on chain: accounts without any KYC record redeem through xmd.treasury. Ethereum redeem is open to any non-frozen address while unpaused.",
    "Pharos reads XMD's supply and treasury balances on XPR Network, but not how much the treasury can redeem at once. This route therefore counts the full supply as redeemable over time and leaves the immediate amount unknown.",
    "Source-scoped correction. The direct XMD redemption is an XPR Network treasury exchange into one selected basket token, including local xtokens XUSDC, XPYUSD or XPAX representations. These are not canonical Circle USDC, Paxos PYUSD or USDP. The reviewed guide does not establish a composed bridge withdrawal into those canonical assets, and current reserve research does not verify the wrapper escrow. Preserve the original documented route provenance; keep the complete selected-output candidate set diagnostic without basket weights, combined capacity or canonical-parent valuation."
  ],
  "xo-exodus": [
    "The Solana mint authority changed in December 2026. Holder redemption after the migration remains unverified."
  ],
  "xofm-mento": [
    "XOFm's legacy Mento Broker route is a permissionless atomic XOFm -> USDm swap, rather than the CDP collateral-redemption route used by Mento's CDP-backed FX assets.",
    "Fresh Mento telemetry enumerates the XOFm/USDm BiPoolManager exchange on Celo each run and bounds live direct capacity by the Broker trading limits, breaker and oracle state and an executable quote; the adapter fails closed if any of these reads fail.",
    "USDm is tracked as cusd-celo, so the direct Broker output is a scoreable stablecoin output without asserting a fiat or reserve-basket redemption."
  ],
  "xsgd-straitsx": [],
  "xusd-babelfish": [
    "BabelFish basket conversion is suspended independently of the Sovryn AMM delisting. Historical output and fee terms remain documented, but the ownership stop withholds this channel's immediate, eventual and scoring capacity. Reserve reads do not establish a working exit or whole-asset exhaustion."
  ],
  "xusd-straitsx": [
    "StraitsX allows five business days for the USD bank transfer after processing the redemption request."
  ],
  "ybold-yearn": [
    "yBOLD exits into BOLD through ERC-4626 withdrawal/redeem mechanics; downstream BOLD par exit remains Liquity's collateral-redemption route.",
    "The Yearn API currently identifies yBOLD as a tokenized BOLD Stability Pool product and reports zero management and performance fees.",
    "Fresh ERC-4626 reserve telemetry measures Yearn V3 default-queue withdrawable capacity from total idle BOLD plus each funded strategy's maxRedeem(vault) value; if the live snapshot is unavailable, the route is left unrated instead of falling back to full NAV."
  ],
  "ylds-figure": [
    "Zero describes the FCC surrender-charge component, not ACH net proceeds. FCC pays approved-wallet blockchain transaction charges; invalid transfers involving non-approved wallets are a separate cost scope.",
    "End-to-end payout remains coarse days. The 24-hour processing wording has technological exceptions; wire/ACH may take five days and stablecoin conversion/transfer may take ten days. These staged conditional statements are not unconditional completion scalars."
  ],
  "yousd-yield-optimizer": [
    "Shares redeem only on the chain where they are held, so idle USDC on Base, Ethereum and Arbitrum is never one combined exit. At 2026-12-22 the vaults held 95,532 USDC on Base (block 73921025), 880,595 on Ethereum (26688599) and 2,788 on Arbitrum (535783413).",
    "Live reserve telemetry reads only the Base vault's idle USDC as current direct redemption capacity, while circulating supply counts all three vaults, so the live figure is the Base limit and not an all-chain total.",
    "The 6% fallback applies only when live metadata is unavailable. It approximates the largest single-chain idle balance, about 6.2% of the three-vault NAV at 2026-12-22, and is not a published instant-liquidity floor."
  ],
  "yusd-aegis": [
    "Direct mint and redemption are reserved for approved primary-market users, while most secondary users access YUSD via DEX liquidity or supported venues",
    "Because YUSD relies on a delta-neutral BTC hedge rather than a pure cash-equivalent reserve bucket, the reviewed route keeps a conservative 15% immediate-capacity bound instead of scoring against full supply",
    "Ethereum AegisMinting locks YUSD in a pending request before separate funds-manager approval transfers the supported collateral output. The approval transaction is atomic, but elapsed request-to-payout settlement is unbounded by the reviewed source; configurable redeemFeeBP is not a fresh same-notional all-in cost observation"
  ],
  "yusd-yieldfi": [
    "The current issuer-served yUSD page source, retrieved on 2026-10-11, explicitly renders a pause notice for the yusd/vyusd products pending SAGA remediation. The reviewed suspension applies only to this ordinary YieldFi yUSD redemption facility. The Ethereum vault has been paused on chain since 2026-02-02 (block 24366647), and isPaused still returned true at block 26692369 on 2026-12-23. The notice establishes neither a loss amount, bridge-controller incident states nor cessation of independent DEX or independently proven contract-only exits.",
    "The historical yUSD route is an ERC-4626 vault over USDC; redemption burns shares immediately but underlying USDC is delivered through a queued request after the cooldown period. These historical terms and the reserve telemetry below do not reopen the suspended facility.",
    "Because yUSD allocates into delta-neutral and private-credit strategy positions, the reviewed route uses the documented queued route with a conservative 10% strategy-buffer capacity instead of scoring against full supply.",
    "Fresh ERC-4626 reserve telemetry reads the vault's idle USDC balance as the current redeemable bound while the queued request flow still governs settlement; the reviewed 10% strategy-buffer ratio is retained only as fallback when live metadata is unavailable."
  ],
  "yvusd-yearn": [
    "Fresh ERC-4626 reserve telemetry measures Yearn V3 default-queue withdrawable capacity from accounted idle USDC plus debt-capped funded default-queue strategy liquidity; if the live snapshot is unavailable, the route is left unrated instead of falling back to full NAV.",
    "Off-queue cross-chain, leveraged, and fixed-term positions can constrain larger immediate exits; Locked yvUSD is a separate lock wrapper with its own cooldown."
  ],
  "yvusdc-yearn": [
    "Fresh ERC-4626 reserve telemetry measures Yearn V3 default-queue withdrawable capacity from total idle USDC plus each funded strategy's maxRedeem(vault) value; if the live snapshot is unavailable, the route is left unrated instead of falling back to full NAV."
  ],
  "yzusd-yuzu": [
    "Yuzu documents primary minting and redemption for eligible KYC / AML-cleared investors; current model treats that rail as a reviewed queued exit rather than assuming continuously available public stablecoin liquidity"
  ],
  "zarm-mento": MENTO_FPMM_NOTES,
  "zarp-zarp": [
    "Section 6 allows compliance delays and sets no deadline for rand credit to the partner's bank account."
  ],
  "zaru-blocktower": [
    "First reviewed 2026-10-11, when both the holder terms and the Platform User Agreement were dated September 16, 2026. Re-read 2026-12-23: the holder terms are unchanged, and the Platform User Agreement was updated October 27, 2026; its Schedule 1 states the minimum and fee.",
    "Eligibility: Verified approved institutional BlockTower account in good standing, supported jurisdiction, ongoing KYC/AML and lawful funds; payment goes only to the holder's recorded bank account. Retail normally uses network partners; the whitepaper contingency right does not guarantee retail account acceptance.",
    "Minimum: R10,000 per redemption instruction, under Schedule 1 of the Platform User Agreement updated October 27, 2026. Smaller instructions are not processed.",
    "Output is fiat South African rand at the stated conditional 1 ZAR per token rate, not USD, USDC or another tracked stablecoin. No outputAssets token identifier or nominal USD parity is invented; current ZAR FX and route-output admission remain required.",
    "The October issuance page explicitly says portal mint/redeem is live on Solana, while Circle Arc portal support is forthcoming. General supported-chain holder rights do not prove current Ethereum, Base or Arc portal execution. Demonstration balances, wallet fragments and example transactions are not measured capacity or payout observations.",
    "Supply-full is an eventual eligible-holder legal ceiling only. Funded immediate capacity, guaranteed completed bank credit and complete all-in costs remain unavailable; the historical Moore reserve coverage ratio supplies none of these factors."
  ],
  "zchf-frankencoin": [
    "Fresh live reserve metadata uses the bridge's current CHFAU balance as the immediate redeemable lower bound for permissionless ZCHF -> CHFAU exits",
    "Frankencoin's price API lists CHFAU at a fixed 1 CHF with a placeholder timestamp that the freshness check rejects, so reserve telemetry values CHFAU at the VCHF price proxy",
    "Fallback retains a conservative 0.85% bridge-buffer ratio derived from the reviewed CHFAU bridge inventory relative to ZCHF supply on May 25, 2026"
  ],
  "zsd-zephyr-protocol": [
    "Zephyr implements a Djed-inspired native reserve where users can mint or redeem ZSD against ZEPH base-coin collateral, with oracle and reserve-ratio rules governing execution",
    "Modeled as protocol collateral redemption into ZEPH rather than issuer fiat redemption; reserve and supply readings come from Zephyr's own self-reported scanner, so capacity remains source-reviewed documented-bound",
    "Fee bound declared 2026-08-12: the pinned source computes `conversion_fee = exchange_128 / 1000` in the REDEEM_STABLE branch, a fixed 10 bps deduction enforced by consensus rather than a governance-settable parameter. The branch is gated on `hf_version >= HF_VERSION_V5` (5) and Zephyr mainnet has run hard fork 11 since block 536000 (June 2025), so 10 bps is the fee in force today; the pre-HF5 200 bps path is unreachable. This mirrors the ZYS bound shipped in v4.33 from the same consensus source.",
    "The conversion rate is the less favorable of the spot rate and the 720-block (about 24-hour) moving average, so redemption can return less than $1 of ZEPH while ZEPH is falling.",
    "The fee bound is separate from the reserve-ratio haircut: below full collateralization the protocol keeps redemption enabled but pays out at reserve divided by circulating ZSD, which the capacity model rather than the cost model represents."
  ],
  "zys-zephyr-protocol": [
    "ZYS is a Zephyr yield-share asset rather than a flat $1 token; its protocol conversion pays ZSD at the current ZYS/ZSD share value, so the exact tracked output is zsd-zephyr-protocol.",
    "Final dollar exit inherits the underlying ZSD protocol collateral redemption route.",
    "2026-07-27 primary-source confirmation (Kimi data review): REDEEM_YIELD burns ZYS and pays ZSD at the consensus share price with a 0.1% conversion fee enforced in RingCT verification (pinned v2.3.0 source). Output valuation stays blocked downstream until the zsd-zephyr-protocol peg producer emits peg data.",
    "Fee bound declared 2026-08-12: the pinned source above computes `conversion_fee = yield_coin_price / 1000` in the REDEEM_YIELD branch, a fixed 10 bps deduction enforced by consensus rather than a governance-settable parameter, so the prior undisclosed-fee marker is replaced by a fixed bound."
  ],
};
