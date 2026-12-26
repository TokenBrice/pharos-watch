import { defineConfigFamily, defineRecordEntries, finalizeBackstopRegistry } from "../factory";
import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  type ReviewedRedemptionTerms,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
  undisclosedReviewedFee,
} from "../shared";
import {
  REVIEWED_DIRECT_REDEMPTION_AT,
  REVIEWED_EXIT_CREDIT_AT,
  REVIEWED_MAY_BATCH_AT,
  REVIEWED_REMEDIATION_AT,
  REVIEWED_STABLECOIN_AUDIT_AT,
  REVIEWED_WRAPPER_WAVE_AT,
  REVIEWED_SUSN_WITHDRAWAL_RAIL_AT,
  REVIEWED_YIELD_COVERAGE_WAVE_AT,
} from "../review-dates";
import {
  defineStablecoinRedeemConfig,
  defineReviewedStablecoinRedeemConfig,
  erc4626InstantConfig,
  gauntletMorphoConfig,
  steakhousePrimeInstantConfig,
} from "./shared";
import { DISCOVERY_STABLECOIN_REDEEM_CONFIGS } from "./discovery-wave";

const NEXUS_POOL_DOCS = [
  sourceRefFull("Synapse SwapFlashLoan, SwapUtils and LPToken implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x5a5fff6f753d7c11a56a52fe47a177a87e431655"),
  sourceRef("Ethereum NexusPool clone", "https://etherscan.io/address/0x1116898dda4015ed8ddefb84b6e8bc24528af2d8#code", ["route"]),
  sourceRef("Pinned Ethereum LP burn simulation", "https://api-ethereum-mainnet.n.dwellir.com", ["route", "capacity", "fees", "settlement"]),
];

const SOURCE_FILE_PATH = "shared/lib/redemption-backstop-configs/stablecoin-redeem/configs.ts";
const REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT = "2026-07-19";
const REVIEWED_ZCHF_BRIDGE_AT = "2026-05-25";
const REVIEWED_NOON_USN_TERMS_AT = "2026-09-22";

const RESERVOIR_REDEEM_CONFIGS = defineConfigFamily(
  [
    {
      id: "wsrusd-reservoir",
      reviewedAt: "2026-10-09",
      holderEligibility: "any-holder" as const,
      executionModel: "rules-based-nav" as const,
      costModel: documentedVariableFee(
        "The deployed Savingcoin wsrUSD wrapper redeems directly into its immutable rUSD asset, then the PSM burns rUSD for USDC. Fresh identity and rounded-conversion reads quantify this branch; no static fee fallback is declared and the separate srUSD SavingModule fee is not charged on this route",
        "formula",
      ),
      docs: [
        sourceRefRouteCapacityFees("Reservoir Savings (srUSD & wsrUSD)", "https://docs.reservoir.xyz/products/savings-srusd-and-wsrusd"),
        sourceRefRouteCapacity(
          "Reservoir Peg Stability Module",
          "https://docs.reservoir.xyz/protocol-architecture/peg-stability-module",
        ),
        sourceRef("Reservoir verified PSM implementation (reviewed 2026-10-07)", "https://eth.blockscout.com/api/v2/smart-contracts/0x4809010926aec940b550d34a46a52739f996d75d", ["route", "access", "capacity", "fees", "settlement"]),
        sourceRef("Reservoir deployed Savingcoin wrapper (reviewed 2026-10-07)", "https://eth.blockscout.com/api/v2/smart-contracts/0xd3fd63209fa2d55b07a0f6db36c2f43900be3094", ["route", "access", "fees", "settlement"]),
      ],
      notes: [
        "The modeled route composes the ERC-4626 unwrap into rUSD with the downstream Reservoir PSM exit, so its final output is USDC",
        "Fresh capacity telemetry must bind canonical USDC, Ethereum block/header clock, PSM identity and the Savingcoin rUSD asset and rounded conversion. The balance-sheet API remains unverified composition evidence, not executable cash.",
        "rUSD, srUSD and wsrUSD all share PSM 0x4809010926aec940b550d34a46a52739f996d75d; the USDC inventory is one shared resource, never three additive buffers.",
        "When the PSM read is unavailable the adapter withholds telemetry entirely, and no static capacity is assumed",
        "Branch identity reviewed 2026-10-07: verified Savingcoin constructor and deployed code identify rUSD 0x09d4214c03d01f49544c0448dbe3a27f768f2b34 as the underlying; withdraw burns wsrUSD and mints rUSD. This is not an obligatory srUSD SavingModule redemption. Only fresh admitted branch reads may establish the current zero protocol fee; unavailable fee evidence remains unquantified.",
        "Holder eligibility reviewed 2026-10-09T10:31:38Z by Sol curation campaign 2026-10-09 (Lane02Reservoir): Savingcoin withdraw/redeem has no holder allowlist or administrative role gate; the immutable rUSD output then enters PSM redeem, which is external whenNotPaused with no holder role gate. Any holder can invoke the native on-chain route with the necessary balance/allowance, subject to the current PSM pause and available USDC. The issuer product's non-U.S./non-sanctioned user restriction is retained as interface/legal context, not invented on-chain whitelisting.",
        "Current savings documentation states wsrUSD carries no fees and has no lock-up; it conditions immediate redemptions on available PSM liquidity. Verified Savingcoin _withdraw burns shares and mints rUSD without the separate srUSD SavingModule fee. Preserve the existing formula/rounded-conversion fee model and current-state producer requirements: zero stated protocol fee is not zero rounding loss, gas, all-in same-notional cost, or an unconditional whole-position settlement guarantee.",
      ],
    },
    {
      id: "rusd-reservoir",
      reviewedAt: "2026-10-10",
      holderEligibility: "any-holder" as const,
      costModel: fixedFee(
        0,
        "The rUSD-to-USDC Peg Stability Module redeem burns rUSD 1:1 and transfers USDC; the verified PSM source contains no fee logic",
      ),
      docs: [
        sourceRefFull(
          "Reservoir Peg Stability Module",
          "https://docs.reservoir.xyz/protocol-architecture/peg-stability-module",
        ),
        sourceRef(
          "Reservoir smart-contract addresses",
          "https://docs.reservoir.xyz/security-and-compliance/smart-contract-addresses",
          ["route"],
        ),
        sourceRef("Reservoir verified PSM implementation (reviewed 2026-10-07)", "https://eth.blockscout.com/api/v2/smart-contracts/0x4809010926aec940b550d34a46a52739f996d75d", ["route", "access", "capacity", "fees", "settlement"]),
        sourceRef("Reservoir verified native rUSD Stablecoin and ERC20Burnable source (observed 2026-10-10T23:37:47Z)", "https://eth.blockscout.com/api/v2/smart-contracts/0x09d4214c03d01f49544c0448dbe3a27f768f2b34", ["route", "access"]),
      ],
      notes: [
        "Added 2026-08-12: base rUSD redeems directly through Reservoir's USDC PSM (0x4809010926aec940b550D34a46A52739f996D75D). Its redeem(uint256) and redeem(address,uint256) are `external whenNotPaused` with no role gate in the verified source, so the route is permissionless while the PSM is unpaused.",
        "Fresh capacity telemetry must bind canonical USDC, the PSM identity and Ethereum block/header clock; failed reads withhold the amount, while a readable pause or empty pool is an adverse measured fact. When the PSM read is unavailable no static capacity is assumed: Reservoir documents a 25 to 50 bps minimum, but the on-chain refill target was 30,000 USDC on 2026-12-23 and the module was near empty.",
        "rUSD, srUSD and wsrUSD all share PSM 0x4809010926aec940b550d34a46a52739f996d75d; the USDC inventory is one shared resource, never three additive buffers. Balance-sheet API assets do not establish PSM cash.",
        "Sol curation campaign 2026-10-11 (L50RUSD), observed 2026-10-10T23:37:47Z: the native Ethereum USDC PSM's two redeem overloads have no holder role or allowlist gate. The immutable rUSD token uses ERC20Burnable.burnFrom with holder balance and allowance checks and no holder whitelist. Any native rUSD holder with sufficient balance and PSM allowance can invoke the route, subject to PSM pause state and available USDC; this does not establish a currently successful execution or extend atomic settlement to the whole position.",
        "Static terms were re-read at the same observation time: official Core addresses bind this exact PSM and native rUSD; verified _redeem burns rUSD and transfers immutable USDC in one transaction with no protocol fee; PSM documentation retains its 25 to 50 bps minimum balance target and hourly refill claim. The issuer product's non-U.S./non-sanctioned availability restriction is interface/legal context, not an on-chain holder whitelist. No gas bound, present inventory, current pause state or unconditional whole-supply deadline is inferred.",
      ],
    },
    {
      id: "srusd-reservoir",
      reviewedAt: "2026-10-10",
      holderEligibility: "any-holder" as const,
      executionModel: "rules-based-nav" as const,
      costModel: documentedVariableFee(
        "srUSD exits to rUSD through SavingModule.redeem at `previewRedeem(amount) * (1e6 + redeemFee) / 1e6`; redeemFee is a live on-chain parameter read each run, governance-settable below 1e6, and the downstream rUSD-to-USDC PSM redeem is 1:1 with no fee",
        "formula",
      ),
      docs: [
        sourceRefFull("Reservoir Savings (srUSD)", "https://docs.reservoir.xyz/products/savings-srusd-and-wsrusd"),
        sourceRefRouteCapacity(
          "Reservoir Peg Stability Module",
          "https://docs.reservoir.xyz/protocol-architecture/peg-stability-module",
        ),
        sourceRef("Reservoir verified PSM implementation (reviewed 2026-10-10)", "https://eth.blockscout.com/api/v2/smart-contracts/0x4809010926aec940b550d34a46a52739f996d75d", ["route", "access", "capacity", "fees", "settlement"]),
        sourceRef("Reservoir verified SavingModule implementation (reviewed 2026-10-10)", "https://eth.blockscout.com/api/v2/smart-contracts/0x5475611dffb8ef4d697ae39df9395513b6e947d7", ["route", "access", "fees", "settlement"]),
        sourceRef("Reservoir interface eligibility and conditional redemption terms", "https://docs.reservoir.xyz/security-and-compliance/terms-of-service.md", ["access", "fees", "settlement"]),
      ],
      notes: [
        "The modeled route composes the srUSD exit into rUSD with the downstream Reservoir PSM exit, so its final output is USDC",
        "Fresh capacity telemetry must bind canonical USDC, the Ethereum block/header clock and the SavingModule identity, rounded conversion and fee burden before using downstream PSM cash; failed savings-leg reads cannot inherit base-rUSD capacity.",
        "rUSD, srUSD and wsrUSD all share PSM 0x4809010926aec940b550d34a46a52739f996d75d; the USDC inventory is one shared resource, never three additive buffers. When live evidence is unavailable no static capacity is assumed.",
        "Holder eligibility reviewed 2026-10-10T23:34:44Z by Sol curation campaign 2026-10-11 (L66SrUSD): both verified SavingModule redeem overloads are external without a holder role or allowlist gate. They burn the caller's srUSD using allowance and mint rUSD to the requested recipient. Both verified PSM redeem overloads are external whenNotPaused without a holder role gate and burn rUSD for immutable canonical Ethereum USDC. Any holder with the necessary balance and allowance can invoke the native contract legs, subject to token authority, PSM pause and USDC liquidity. The issuer's non-U.S./non-sanctioned eligibility restrictions and interface termination rights remain legal/interface context, not invented contract whitelisting.",
        "Fee construction reviewed 2026-10-10T23:34:44Z by Sol curation campaign 2026-10-11 (L66SrUSD): SavingModule.setRedeemFee requires fee < 1e6, so the integer parameter maximum is 999999, a 99.9999% surcharge on the rounded preview burn amount. This is a real construction bound, not an unbounded parameter or the current fee. It is not an all-in same-notional cost ceiling: previewRedeem rounds up, the final burn rounds down, exchange-rate state and gas remain separate. Retain formula-confidence and the per-run redeemFee/rounded-conversion reads; do not reuse the historical 1.34 bps observation as a current fee or publish an unverified low static ceiling.",
        "No lock-up is documented, but immediate USDC redemption is explicitly conditional on PSM liquidity. The legal terms admit reserve-sale funding delays without a maximum, so this review creates no unconditional whole-position cash-realization SLA or supply-sized executable capacity.",
      ],
    },
  ],
  ({ id: _id, ...row }) =>
    defineStablecoinRedeemConfig({
      outputAssets: ["usdc-circle"],
      capacityModel: {
        kind: "reserve-sync-metadata",
        requiredOutputAssetKeys: ["usdc-circle"],
        basis: "hot-buffer",
      },
      ...row,
    }),
);

// Compact semantic projection of the reviewed USDe fee description.
export const USDE_REVIEWED_REDEMPTION_TERMS: ReviewedRedemptionTerms = {
  compactFeeBasis: {
    feeBasis: "Per-asset Ethena redemption fee that changes over time",
    termsClock: "config",
  },
  config: defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle"],
    accessModel: "whitelisted-onchain",
    settlementModel: "immediate",
    capacityModel: {
      kind: "reserve-sync-metadata",
      fallbackRatio: 0.005,
      basis: "hot-buffer",
    },
    costModel: documentedVariableFee(
      "Ethena's public fees API sets redemption fees per output asset and account, and the rates change over time (0 bps for USDC and 20 bps for USDT for the accounts queried on 2026-12-23); the USDe terms pass through gas and execution costs and name no fixed rate",
      "documented-variable",
    ),
    reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
    docs: [
      sourceRefRouteCapacityAccess("Ethena peg arbitrage mechanism", "https://docs.ethena.fi/solution-overview/peg-arbitrage-mechanism"),
      sourceRef("USDe terms and conditions", "https://docs.ethena.fi/resources/usde-terms-and-conditions", [
        "route",
        "fees",
        "access",
      ]),
      sourceRef("Ethena API documentation overview", "https://docs.ethena.fi/api-documentation/overview", ["fees"]),
    ],
    notes: [
      "Ethena's collateral API does not isolate immediately liquid assets within Liquid Cash, so live reserve metadata does not override the reviewed 0.5% hot-buffer fallback",
      "Ethena also accepts redemptions into USDtb, PYUSD, USDG, RLUSD and USAT (asset availability API, read 2026-12-23). The live reader counts only USDT and USDC, which held almost all of the redeemable balance on that date.",
    ],
  }),
};

const RAW_STABLECOIN_REDEEM_BACKSTOP_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  ...DISCOVERY_STABLECOIN_REDEEM_CONFIGS,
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
      "The exact Forest Road par-controller redemption burns USDfr and releases USDC 1:1 without a deducted protocol fee; Ethereum gas and other all-in execution costs are not declared zero",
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
    notes: [
      "Only KYC-verified, nonblocked Ethereum holders use controller 0x50ac018eb6400f247ffe0fa7f1d4e0e900cdb47c and reserve 0x8317736611b542ddb4a820fe344b621a904bdd48. This is not an any-holder route; sUSDfr's separate 21-day queue and minimum do not apply.",
      "The standalone observer binds controller/token/reserve/compliance identities, current guards, canonical USDC and same-notional par previews at one block. Recorded idle cash, physical USDC and effective supply jointly constrain the measured output; receivables and idle balance alone are not capacity.",
      "Identity/read failures, unsupported sub-par or junior-capital paths and missing fresh observer evidence remain unavailable without a static fallback. Readable pause/zero facts stay adverse observations, not missing-data substitutes.",
      "Ethereum block 26577179 (2026-12-07T08:35:35Z) confirmed the guarded par path after the ReserveManager settlement-liquidity and USDfr points-hook gas upgrades. Native cash capacity and zero protocol fee still require separate same-notional gas evidence for Safety scoring.",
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
    notes: [
      "Whitelisted addresses redeem KRWQ on Ethereum with custodian 0x5573b8db24043bee020c36ee0df32694dffef04c for USDC or custodian 0x7e88ac6a9c2dad21fea4de6b54c764ca4d99c05d for frxUSD. KRWQ is burned and the payout sent in the same transaction, at Chainlink's KRW/USD rate less the fee.",
      "Capacity is the lesser of what the two custodians hold and the KRWQ on Ethereum outside the bridge. At Ethereum block 26700220 (2026-12-24) they held 90,086.15 USDC and 482,631.87 frxUSD, but only 270.32M KRWQ, worth $201,935.89 after the fee, could be redeemed at once. The other 510.34M KRWQ is locked for tokens on Base and other chains and has to be bridged back first.",
      "USDC held by the issuer's treasury Safe on Base is not paid out by this route and is not counted. Redemption reverts when the KRW/USD price is more than 24 hours old. Holders who are not whitelisted go through the issuer's KYC-gated partners, whose fees and payout times are not published.",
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
    notes: [
      "Holders redeem through compliance proxy 0xb65b65cff0ca1f3cc12fe58a13110e43dfa999f1, which needs an off-chain attestation for each transaction. Instant redemption burns pUSD and pays native USDC from the vault on the same chain in one transaction.",
      "Each chain counts the lesser of its native USDC and its pUSD supply. At Ethereum block 26700196 and Plume block 114437857 (2026-12-24) the vaults held 217,163.47 and 101,622.88 USDC, but only 15,195.57 pUSD was on Ethereum, so 116,818.46 could be redeemed at once. Bridged USDC.e on Plume is not paid out and is not counted.",
      "Moving pUSD to the other chain first, or using a redemption request, is not instant. Plume documents up to 12 hours.",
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
    notes: [
      "Any holder can swap USDnr 1:1 for wM in one transaction through the M0 SwapFacility 0xb6807116b3b1b321a390594e31ecd6e0076f6278, on Ethereum and on Fluent. There is no queue. Unwrapping to M itself is limited to approved swappers. Pauses, freezes and extension approval apply.",
      "Capacity is the M each chain's USDnr contract holds, up to the USDnr supply there, and counts only chains where the swap is open to any holder.",
      "wM is another M0 token, not USDC. Reaching USDC takes a further sale, whose liquidity and fees are not part of this route.",
    ],
  }),
  "usdr-rise": defineStablecoinRedeemConfig({
    reviewedAt: "2026-11-23",
    outputAssets: ["wm-m0"],
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["wm-m0"] },
    costModel: fixedFee(
      0,
      "Verified RISE SwapFacility _swapExtensions (0xf7f9638cb444d65e5a40bf5ff98ebe4ff319f04e) and JMIExtension/MExtension _unwrap (0xF9733d0BF530b02929AB81cf78E7d0beFD3a2d7b) apply no protocol fee deduction (0 bps); M0 Swap Facility docs confirm direct extension-to-extension conversions carry no slippage or trading fees. Gas and M earning-index wei rounding still require same-notional observation.",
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
    notes: ["The holder path swaps USDR to wM via RISE SwapFacility 0xb6807116b3b1b321a390594e31ecd6e0076f6278 with 0 bps protocol fee (matching wm-m0). Extension approval, pauses and permissioning apply. Native-M approved-swapper telemetry is not wM output capacity and must not be inherited. Downstream wM-to-USDC liquidity is separate."],
  }),
  ...defineConfigFamily(
    [
      {
        id: "steakusdg-steakhouse",
        outputAsset: "usdg-paxos",
        sourceUrl: "https://sourcify.dev/server/v2/contract/4663/0xbeeff033f34c046626b8d0a041844c5d1a5409dd?fields=all",
        note: "Robinhood VaultV2 redeem burns steakUSDG and synchronously pays USDG. Withdrawal gates and executable liquidity are checked by the block-bound execution observer.",
      },
      {
        id: "krusdc-keyrock",
        outputAsset: "usdc-circle",
        sourceUrl: "https://sourcify.dev/server/v2/contract/8453/0x91c056b6d4311a743614fbc03ac32d4e6a2d3a3c?fields=sources,compilation,runtimeBytecode",
        note: "The Arc Keyrock vault's functional runtime matches the verified VaultV2 reference outside compiler-declared immutable/CBOR regions; all immutable asset, decimals and virtual-share values were separately matched. Its sole registered underlying endpoint is USDC.",
      },
      {
        id: "steakeurcv-steakhouse",
        outputAsset: "eurcv-societe-generale-forge",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f",
        note: "The reviewed Ethereum VaultV2 redeem path pays EURCV, not dollars. A fresh observed EURCV valuation reference is required; no USD parity or favorable capacity is inferred.",
      },
      {
        id: "susdc-spark-v1",
        outputAsset: "usdc-circle",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xf943Cb8D5f06f2bBF352878ebEF3Ec5C537A20bA",
        note: "This config covers only UsdcVault redeem into USDC through sUSDS redemption and the PSM. The alternate exit() payout in sUSDS is not registered or conflated with this endpoint; current PSM fees, enablement and USDC liquidity must be measured. On Optimism and Unichain direct USDC redemption ended with Spark's November 23, 2026 deprecation, and only exit() into local sUSDS remains there.",
      },
      {
        id: "svzchf-frankencoin",
        outputAsset: "zchf-frankencoin",
        reviewedAt: "2026-11-27",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xe5f130253ff137f9917c0107659a4c5262abf6b0",
        note: "The reviewed Ethereum SavingsVaultZCHF_2 redeem path synchronously burns svZCHF and withdraws ZCHF from Frankencoin Savings with no withdrawal lock or fee. Output is CHF-pegged ZCHF, not USD; no USD parity or favorable capacity is inferred.",
      },
      {
        id: "fliteusd-fluid",
        outputAsset: "usdc-circle",
        reviewedAt: "2026-11-27",
        sourceUrl: "https://eth.blockscout.com/api/v2/smart-contracts/0xe16ccc91a8134d428e7b6240177f9e2b227b9743",
        note: "Verified Ethereum FluidLiteVault redeem() executes synchronously against the Fluid fUSDC buffer subject to _withdrawalFeeBPS (5 bps at block 26506658, configurable up to 50 bps) and isWithdrawalsPaused(). Raw USDC.balanceOf(vault) is always zero, so executable capacity and net haircut are measured by the certified erc4626-instant execution observer rather than raw idle USDC reserve telemetry.",
      },
    ],
    ({ id: _id, outputAsset, sourceUrl, note, reviewedAt = "2026-10-05" }) => {
      const docs = [sourceRef("Reviewed synchronous underlying redemption implementation", sourceUrl, ["route", "access", "settlement", "fees", "capacity"])];
      return defineStablecoinRedeemConfig({
        capacityModel: { kind: "unquantified" },
        outputAssets: [outputAsset],
        executionModel: "rules-based-nav",
        routeExitCorrelation: "wrapper-to-parent-dependency",
        costModel: documentedVariableFee(
          "Pinned convertToAssets/previewRedeem and the actual synchronous underlying receipt quantify the withdrawal haircut; no static fee or cost ceiling is assumed. Network gas is excluded as for exact DEX routes.",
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
        notes: [note, "Without a certified execution observation, immediate, scoring and eventual capacity remain null; neither token supply, an idle balance nor an absent observation is substituted for full or zero capacity."],
      });
    },
  ),
  "onyc-onre": defineStablecoinRedeemConfig({
    outputAssets: ["usdg-paxos"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "onre-onyc-offer",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdg-paxos"],
    },
    accessModel: "permissionless-onchain",
    holderEligibility: "any-holder",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssetType: "stable-single",
    costModel: {
      ...documentedVariableFee(
        "OnRe charges a 20 bps fee on instant redemptions, with a flat minimum of 5 ONyc on Solana and 1.5 ONyc on Ethereum, plus a liquidity haircut that climbs steeply with the size of the sale. On December 24, 2026 an Ethereum sale of 100,000 ONyc cost 21 bps in total, 1,000,000 ONyc cost 147 bps and 2,000,000 ONyc cost 889 bps.",
        "formula",
      ),
      feeBpsMin: 20,
    },
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("OnRe current redemption and liquidity mechanics", "https://docs.onre.finance/technical-resources/redemptions-and-onchain-liquidity", ["route", "access", "settlement", "fees"]),
        sourceRef("OnRe Ethereum offer contract (verified source)", "https://etherscan.io/address/0xb92ea0ac8a01226cece07f7b4386a2022bb88763#code", ["route", "access", "capacity", "settlement", "fees"]),
      ],
    },
    reviewedAt: "2026-12-24",
    docs: [
      sourceRef("OnRe current redemption and liquidity mechanics", "https://docs.onre.finance/technical-resources/redemptions-and-onchain-liquidity", ["route", "access", "settlement", "fees"]),
      sourceRef("OnRe Ethereum offer contract (verified source)", "https://etherscan.io/address/0xb92ea0ac8a01226cece07f7b4386a2022bb88763#code", ["route", "access", "capacity", "settlement", "fees"]),
    ],
    notes: [
      "Holders sell ONyc for USDG in one transaction. Capacity is the largest single sale on Ethereum that the contract quotes at a total cost of 2% or less, not the vault balance: on December 24, 2026 the Ethereum vault held 7,077,478 USDG, but a sale of about $1.18 million already cost 1.47% and larger sales soon cost far more.",
      "Solana has the same route and its own vault. That vault is not counted, because its quote needs a simulated program call that Pharos does not run yet, so the measured amount is a lower bound. On December 24, 2026 the Solana vault held 8,209,830 USDG. The program quoted a sale of 750,000 ONyc at a total cost of 1.20% (about $874,000 paid out) and a sale of 1,000,000 ONyc at 2.35%.",
      "The prior monthly 2.5%-of-NAV capacity and 30-day queue terms are not the current primary channel. The approximately 15% capital liquidity reserve is a changeable management target, not an executable capacity bound.",
      "Observed 2026-12-22: the OnRe application requires a verified wallet (AML/ATF) to redeem through its interface, but the instant-sell functions on the Solana program and the Ethereum Diamond apply no wallet approval, so any holder can call them directly or through a router. OnRe administrators can disable the offers, change the terms or activate the kill switch.",
    ],
  }),
  "usd3-3jane": erc4626InstantConfig({
    symbol: "USDC",
    fallback: { basis: "live-direct-telemetry" },
    feeDescription:
      "3Jane documents fee-free USD3 withdrawals; the vault implementation returns USDC at current NAV subject to available strategy liquidity.",
    routeExitCorrelation: "same-protocol-liquidity",
    reviewedAt: "2026-07-13",
    docs: [
      sourceRefFull("3Jane supplier withdrawals", "https://docs.3jane.xyz/architecture/core-money-market/suppliers"),
      sourceRefFull(
        "3Jane USD3 implementation",
        "https://github.com/3jane-protocol/moneymarket-contracts/blob/main/src/usd3/USD3.sol",
      ),
    ],
    notes: [
      "Fresh 3Jane onchain reserve telemetry reads availableWithdrawLimit(address(0)) as the current direct USDC exit bound, which is net of ring-fenced liquidity and redemption floors; private-credit NAV outside that bound is not treated as immediately redeemable.",
    ],
  }),
  "ousd-origin-protocol": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-full", confidence: "documented-bound" },
    settlementModel: "queued",
    v9RouteReviewTerms: {
      settlementModel: "queued",
      settlementDelaySec: 86400,
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef(
          "Origin Dollar (OUSD): redemptions",
          "https://docs.originprotocol.com/yield-bearing-tokens/origin-dollar-ousd",
          ["route", "settlement"],
        ),
      ],
    },
    costModel: fixedFee(0, "OUSD Vault withdrawals pay USDC 1:1; the verified Vault charges no redemption fee"),
    docs: [
      sourceRefRouteCapacity("Origin Dollar (OUSD)", "https://docs.originprotocol.com/yield-bearing-tokens/origin-dollar-ousd"),
      sourceRef(
        "Verified OUSD Vault implementation",
        "https://etherscan.io/address/0x279dea9abf796d59a8421b578112b6e77ec4e6f1#code",
        ["route", "fees", "settlement"],
      ),
      sourceRefRouteCapacity(
        "Origin pricing and peg management",
        "https://docs.originprotocol.com/security-and-risk/price-oracles",
      ),
    ],
    notes: [
      "Vault redemption is a two-step queue: requestWithdrawal burns OUSD, and claimWithdrawal pays USDC after at least 10 minutes and only once the queue is funded. Origin documents up to 24 hours when liquidity must be pulled from strategies; the contract does not enforce that upper bound.",
      "Capacity is eventual, not immediate. Requests are funded by withdrawing USDC from the Vault's strategies, and at Ethereum block 26688696 (2026-12-22) the Vault held only 14.11 idle USDC, all owed to earlier requests, with a vaultBuffer() of zero. The Vault's idle balance is reserve evidence, not capacity for a new request.",
    ],
  }),
  "ustb-superstate": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata" },
    costModel: fixedFee(
      0,
      "Superstate's smart-contract docs state that for the USTB RedemptionIdle contract fees are set to 0 and only USDC is supported",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRefRouteCapacity("Superstate USTB", "https://superstate.com/assets/ustb"),
      sourceRef("Superstate liquidity API", "https://api.superstate.com/v1/funds/liquidity", ["capacity"]),
      sourceRef("Superstate smart contracts", "https://docs.superstate.com/investors/smart-contracts", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef(
        "Invesco USTB fund page",
        "https://docs.superstate.com/investors/tokenized-funds/available-funds/invesco-ustb",
        ["route", "settlement"],
      ),
      sourceRef("Superstate redemptions", "https://docs.superstate.com/investors/tokenized-funds/redeem", [
        "route",
        "settlement",
      ]),
    ],
    notes: [
      "Route remodeled 2026-08-12 from the same-day fiat issuer rail to the on-chain rail the live adapter already measures: Superstate's smart-contract docs describe the USTB RedemptionIdle `redeem` function burning USTB and returning USDC in one transaction, and the fund page states USDC proceeds are delivered immediately including on non-business days, subject to available liquidity.",
      "Access stays whitelisted rather than permissionless because every holder must be allowed on Superstate's AllowlistV4 contract, which admits investors that cleared KYC and the investment agreement, plus audited DeFi protocols at Superstate's discretion.",
      "Fresh live reserve telemetry uses the on-chain USDC balance of Superstate's RedemptionIdle contract as the bounded current direct capacity, with the liquidity API's Circle USD availability kept as context",
      "NAV/AUM remains reserve evidence only and is not used as immediate redemption capacity",
    ],
  }),
  "thusd-theo": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "immediate",
    executionModel: "deterministic-onchain",
    capacityModel: { kind: "reserve-sync-metadata", basis: "hot-buffer" },
    costModel: fixedFee(10, "Reviewed ThUSDMinter MAX_FEE_BPS ceiling; same-run redeemFeeBps supersedes it"),
    reviewedAt: "2026-09-30",
    v9RouteReviewTerms: { minRedeemUsd: 1 },
    docs: [
      sourceRef("Verified ThUSDMinter source and state (Ethereum block 26088429, reviewed 2026-09-30)", "https://eth.blockscout.com/api/v2/smart-contracts/0x2d99ac801dc0edadd53f5688fef2317932e8696e", ["route", "capacity", "settlement", "fees", "access"]),
      sourceRef("Theo mint/redeem contract reference (reviewed 2026-09-30)", "https://docs.theo.xyz/developers/contract-reference/mint-and-redeem.md", ["route", "settlement", "access"]),
      sourceRef("Theo terms (reviewed 2026-09-30)", "https://docs.theo.xyz/legal/terms.md", ["capacity", "settlement", "access"]),
      sourceRef("Theo depositor-signed mint/redeem orders (reviewed 2026-09-30)", "https://docs.theo.xyz/products/thusd/mint-and-redeem.md", ["route", "access"]),
    ],
    notes: [
      "Executed eligible-cohort on-chain rail, consistent with USDe: operator submission of depositor-signed orders is required; immediate settlement describes the executed transaction, not end-to-end API processing. No API SLA is published.",
      "Ethereum block 26088429 (2026-09-30): Cash Wallet 0xec417ccb6dd26868cca993a92f37217b1d4b3c2f held 360760.446791 USDC and 20000 USDT; allowances to ThUSDMinter were 200400 USDC and 400300 USDT. Summing each supported asset's min(balance, allowance) gives 220400 USD of spendable float, with no replenishment assumed and no fallback floor.",
      "The positive 200000-thUSD gross per-block redemption cap is a guard and throughput context, not a numerical cap on the multi-block float; current redeemFeeBps was 5 and MAX_FEE_BPS was 10 at that block.",
      "Recipients and signers must be whitelisted and not blacklisted. Theo quotes collateral amounts; the contract enforces an upper bound rather than an at-par quote guarantee. Platform terms permit account-specific limits and suspension.",
    ],
  }),
  "usde-ethena": USDE_REVIEWED_REDEMPTION_TERMS.config,
  "zchf-frankencoin": defineStablecoinRedeemConfig({
    outputAssets: ["chfau-allunity"],
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.0085 },
    costModel: fixedFee(
      0,
      "Reviewed StablecoinBridge source burns ZCHF and transfers the equivalent CHFAU amount with no fee logic",
    ),
    reviewedAt: REVIEWED_ZCHF_BRIDGE_AT,
    docs: [
      sourceRefRouteCapacityFees(
        "Frankencoin StablecoinBridge (CHFAU)",
        "https://etherscan.io/address/0x3e445ff4dddf0ff8ae7458c9746ed80bd664f6c1",
      ),
      sourceRef("Frankencoin overview", "https://docs.frankencoin.com/", ["route"]),
      sourceRef("AllUnity CHFAU", "https://allunity.com/chfau/", ["capacity"]),
    ],
    notes: [
      "Fresh live reserve metadata uses the bridge's current CHFAU balance as the immediate redeemable lower bound for permissionless ZCHF -> CHFAU exits",
      "Frankencoin's price API lists CHFAU at a fixed 1 CHF with a placeholder timestamp that the freshness check rejects, so reserve telemetry values CHFAU at the VCHF price proxy",
      "Fallback retains a conservative 0.85% bridge-buffer ratio derived from the reviewed CHFAU bridge inventory relative to ZCHF supply on May 25, 2026",
    ],
  }),
  "yousd-yield-optimizer": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    settlementModel: "immediate",
    executionModel: "rules-based-nav",
    capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.06, basis: "strategy-buffer" },
    costModel: fixedFee(
      0.1,
      "YoVault feeOnWithdraw is 0.001% (0.1 bps) on Base, Ethereum and Arbitrum and stays in the vault because no fee recipient is set; deposit fee is 0. Instant redemptions depend on the available liquidity buffer.",
    ),
    reviewedAt: "2026-04-16",
    notes: [
      "Shares redeem only on the chain where they are held, so idle USDC on Base, Ethereum and Arbitrum is never one combined exit. At 2026-12-22 the vaults held 95,532 USDC on Base (block 73921025), 880,595 on Ethereum (26688599) and 2,788 on Arbitrum (535783413).",
      "Live reserve telemetry reads only the Base vault's idle USDC as current direct redemption capacity, while circulating supply counts all three vaults, so the live figure is the Base limit and not an all-chain total.",
      "The 6% fallback applies only when live metadata is unavailable. It approximates the largest single-chain idle balance, about 6.2% of the three-vault NAV at 2026-12-22, and is not a published instant-liquidity floor.",
    ],
  }),
  "wsrusd-reservoir": RESERVOIR_REDEEM_CONFIGS["wsrusd-reservoir"]!,
  "susds-sky": erc4626InstantConfig({
    symbol: "USDS",
    reviewedAt: "2026-05-17",
    feeDescription: "Sky docs describe sUSDS vault deposits and withdrawals with no fee",
    docs: [
      sourceRefRouteCapacityFees("Sky sUSDS docs", "https://developers.sky.money/core-protocol/susds/"),
      sourceRefRouteCapacity("Sky protocol token routes", "https://developers.sky.money/quick-start/protocol-token-routes/"),
    ],
    notes: [
      "sUSDS is an ERC-4626 savings wrapper over USDS: holders can deposit USDS to mint sUSDS and redeem back into USDS at the live vault exchange rate",
      "Fresh ERC-4626 reserve telemetry reads the vault's idle USDS balance as current direct wrapper capacity; final par-exit quality still depends on USDS's own PSM-backed exit surface.",
    ],
  }),
  "sdai-sky": erc4626InstantConfig({
    symbol: "DAI",
    reviewedAt: "2026-05-17",
    feeDescription: "Spark documents withdrawals from savings vaults without slippage or platform fees",
    docs: [
      sourceRef("Spark website", "https://spark.fi/", ["route", "fees"]),
      sourceRefRouteCapacity("Spark docs portal", "https://docs.spark.fi/"),
    ],
    notes: [
      "sDAI is the Dai Savings Rate wrapper: holders exit at the live ERC-4626 exchange rate into DAI rather than through a queued or discretionary process",
      "Fresh ERC-4626 reserve telemetry counts the vault's full totalAssets() as current direct wrapper capacity, because the DAI sits in the Dai Savings Rate Pot and redemption pulls it out atomically (the vault holds almost no idle DAI); downstream par-exit quality is inherited from DAI's own PSM-backed redemption surface.",
    ],
  }),
  "susde-ethena": erc4626InstantConfig({
    symbol: "USDe",
    reviewedAt: REVIEWED_WRAPPER_WAVE_AT,
    // One transaction while cooldownDuration() is zero (block 26699724,
    // 2026-12-24). A positive live value moves settlement to its delay and
    // restores the queue score cap.
    cooldownQueue: true,
    feeDescription:
      "Ethena staking docs and StakedUSDeV2 contract describe unstaking as burning sUSDe for proportionate USDe, after any cooldown in force (zero since 26 November 2026), with no protocol redemption fee",
    docs: [
      sourceRef("Ethena staking docs", "https://docs.ethena.fi/solution-design/staking-usde", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "Ethena staking key functions",
        "https://docs.ethena.fi/solution-design/staking-usde/staking-key-functions",
        ["route", "access", "settlement"],
      ),
      sourceRef(
        "Ethena StakedUSDeV2 contract",
        "https://github.com/ethena-labs/code4arena-contest/blob/main/protocols/USDe/contracts/StakedUSDeV2.sol",
        ["route", "fees"],
      ),
      sourceRef("Ethena key addresses", "https://docs.ethena.fi/solution-design/key-addresses", ["route"]),
    ],
    notes: [
      "With a nonzero cooldown, sUSDe burns immediately into a claim on underlying USDe that the user can withdraw only after the cooldown window has elapsed; when cooldownDuration() is zero, StakedUSDeV2 disables the cooldown path and eligible holders redeem sUSDe directly for USDe through ERC-4626 withdraw or redeem",
      "The staking contract has no holder allowlist, so any address can redeem unless Ethena has fully restricted it. A soft restriction blocks new deposits only.",
      "Fresh reserve telemetry reads the staking contract's USDe holdings as the redeemable bound and cooldownDuration() as the settlement delay; if the live snapshot is unavailable, the route is left unrated.",
    ],
  }),
  "sdola-inverse-finance": erc4626InstantConfig({
    symbol: "DOLA",
    reviewedAt: "2026-05-24",
    executionModel: "deterministic-onchain",
    totalScoreCap: 70,
    feeDescription: "sDOLA docs describe permissionless instant unwrapping back to DOLA with no lock-up period or early-withdrawal penalty.",
    docs: [
      sourceRefFull(
        "sDOLA docs",
        "https://docs.inverse.finance/inverse-finance/inverse-finance/products/tokens/dola/sdola",
      ),
      sourceRefRouteCapacityFees(
        "Inverse Peg Stability Module",
        "https://docs.inverse.finance/inverse-finance/inverse-finance/products/peg-stability-module",
      ),
    ],
    notes: [
      "Modeled route is the permissionless sDOLA wrapper exit into DOLA, not the downstream DOLA-to-USDS PSM path.",
      "Config-level cap reflects that unwrapping to DOLA does not by itself guarantee a full stablecoin exit; DOLA's own PSM capacity remains separately bounded.",
      "Fresh ERC-4626 reserve telemetry reads the vault's totalAssets() as current direct wrapper capacity, since withdrawals unstake DOLA from the DOLA Savings Account atomically; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model.",
    ],
  }),
  "sfrxusd-frax": defineStablecoinRedeemConfig({
    outputAssets: ["frxusd-frax"],
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    settlementModel: "queued",
    executionModel: "rules-based-nav",
    costModel: documentedVariableFee(
      "Frax's Ethereum unstaking guide exposes RemoteHop.quote() nativeFee for the outbound and return LayerZero messages; the existing route also applies the Fraxtal MintRedeemer fee. These are public variable protocol/message fees, not an undisclosed issuer schedule. Exact-request quotes and Ethereum transaction gas must be measured at the producer's observation clock; all-in cost remains unbounded until then.",
      "formula",
    ),
    reviewedAt: "2026-07-24",
    docs: [
      sourceRefFull(
        "Frax sfrxUSD stake and unstake guide (fees reviewed 2026-10-05)",
        "https://docs.frax.com/frxusd/stake-and-unstake-quickstart-ethereum",
      ),
      sourceRef(
        "Frax Ethereum RemoteHop",
        "https://www.codeslaw.app/contracts/ethereum/0x99b5587ab54a49e3f827d10175caf69c0187bfa8",
        ["route", "fees", "access", "settlement"],
      ),
      sourceRefFull(
        "Frax Fraxtal Hop",
        "https://www.codeslaw.app/contracts/fraxtal/0x3e6a2cbafd864e09e6dab9cf035a0abea32bc0bc",
      ),
      sourceRef(
        "Frax Fraxtal MintRedeemer implementation",
        "https://www.codeslaw.app/contracts/fraxtal/0xc13d8e8668f5b54d492f5c3e37cf772206f7d0a6",
        ["capacity", "fees"],
      ),
    ],
    notes: [
      "Ethereum sfrxUSD has local ERC-4626 withdrawals disabled. The modeled holder route sends sfrxUSD through Frax's permissionless Ethereum RemoteHop, redeems it against the Fraxtal MintRedeemer, and returns frxUSD to Ethereum.",
      "Fresh reserve telemetry fails closed unless finalized state on both chains matches every pinned proxy implementation, runtime bytecode, LayerZero peer, OFT and lockbox identity, token decimal, oracle bound, return-message funding check, fee bound, and Fraxtal frxUSD inventory view.",
      "The December 18 reopening of D8 (#2480) restores reserve telemetry after review of all four v1.2.0 bridges. The diagnostic bound uses the lesser of Ethereum shares and Fraxtal max redeem, removes dust on each hop, and checks live limits and tracked supply before reporting the post-fee frxUSD output.",
      "The queued label provides no settlement deadline. Without a completion-time upper bound and measured Ethereum transaction gas, the route receives no V9 exit execution credit.",
    ],
  }),
  "scrvusd-curve": erc4626InstantConfig({
    symbol: "crvUSD",
    outputAssets: ["crvusd-curve"],
    reviewedAt: "2026-10-01",
    feeDescription:
      "Curve docs describe scrvUSD as a Yearn V3 vault with idle crvUSD always available for redemption; yield accrues through share price rather than a separate exit fee.",
    docs: [
      sourceRefRouteCapacity("Curve scrvUSD month-in-review", "https://news.curve.finance/savings-crvusd-a-month-in-review/"),
      sourceRefFull(
        "Curve direct scrvUSD withdrawal guide",
        "https://docs.curve.finance/docs/user/yield/guides/withdraw-scrvusd.md",
      ),
    ],
    notes: [
      "Output reviewed 2026-10-01: Curve's direct withdrawal guide states that the vault pays underlying crvUSD, with no delays or lock-ups on Ethereum. This is a single crvUSD output at the vault exchange rate, not fiat or a collateral basket; cross-chain market swaps are separate routes.",
      "Fresh ERC-4626 reserve telemetry reads the vault's idle crvUSD balance as current direct wrapper capacity; actual par-exit quality then depends on the underlying crvUSD redemption and peg-defense surface.",
    ],
  }),
  "cusdo-openeden": erc4626InstantConfig({
    symbol: "USDO",
    reviewedAt: REVIEWED_WRAPPER_WAVE_AT,
    feeDescription:
      "OpenEden integration docs route cUSDO redeem through the wrapper into USDO at convertToAssets; the separate USDO primary redemption fee is downstream of this wrapper leg.",
    docs: [
      sourceRefRouteCapacity("OpenEden cUSDO token docs", "https://docs.openeden.com/usdo/cusdo-token"),
      sourceRef("OpenEden integration guide", "https://docs.openeden.com/usdo/developers/integration-guide", ["route"]),
    ],
    notes: [
      "cUSDO is the non-rebasing wrapper over USDO and can be wrapped or unwrapped on demand at the current conversion rate",
      "The wrapper leg is immediate; downstream primary-market USDO redemption remains governed by OpenEden's own issuer flow",
      "Fresh ERC-4626 reserve telemetry reads the wrapper's idle USDO balance as current direct unwrap capacity; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model.",
    ],
  }),
  "usdf-astherus": defineStablecoinRedeemConfig({
    outputAssets: ["usdt-tether"],
    capacityModel: { kind: "unquantified" },
    settlementModel: "days",
    executionModel: "rules-based-nav",
    costModel: fixedFee(
      10,
      "Aster FAQ states Aster USDF redemption charges 0.1%; PancakeSwap swap fees apply separately",
    ),
    reviewedAt: "2026-05-14",
    docs: [
      sourceRefFull("Aster USDF FAQ", "https://docs.asterdex.com/usdf-stablecoin/overview/faqs"),
      sourceRef("Aster USDF page", "https://www.asterdex.com/en/usdf", ["route"]),
    ],
    notes: [
      "Tracked metadata describes 1:1 USDT mint and redeem semantics for USDF",
      "Capacity correction researched 2026-10-20: the cited issuer sources publish no 50% USDT custody allocation or same-notional redemption bound. The delta-neutral book cannot establish withdrawable capacity.",
    ],
  }),
  "yusd-aegis": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle", "dai-makerdao"],
    accessModel: "whitelisted-onchain",
    settlementModel: "queued",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The native AegisMinting route records a pending redemption request, followed by a separate funds-manager approval and collateral payout. Atomic approval/payout does not establish a request-to-receipt settlement maximum.",
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef(
          "Ethereum AegisMinting verified source: requestRedeem and approveRedeemRequest",
          "https://sourcify.dev/server/v2/contract/1/0xc4df68e592245ca5202fe8b7c438d2b799820fc2?fields=sources",
          ["route", "settlement"],
        ),
      ],
    },
    capacityModel: { kind: "supply-ratio", ratio: 0.15, confidence: "heuristic" },
    costModel: fixedFee(
      10,
      "Aegis publishes a 10 bps redemption fee, matching AegisMinting redeemFeeBP on Ethereum and BNB Chain and paid in YUSD to the insurance fund address; the admin can change it. The payout is the lower of the signed amount and the Chainlink value, and on Ethereum also of the Aegis oracle value",
    ),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Aegis YUSD strategy and fees", "https://aegis.im/strategies/yusd", ["fees", "access", "settlement"]),
      sourceRefRouteCapacityAccess("Aegis liquidity", "https://docs.aegis.im/overview/liquidity"),
      sourceRef("Aegis FAQ", "https://docs.aegis.im/aegis-faq/how-can-i-get-my-earned-yusd", ["route"]),
      sourceRef("Aegis Accountable dashboard", "https://aegis.accountable.capital/", ["capacity"]),
      sourceRef(
        "Ethereum AegisMinting verified source: pending request, funds-manager approval and configurable redemption fee",
        "https://sourcify.dev/server/v2/contract/1/0xc4df68e592245ca5202fe8b7c438d2b799820fc2?fields=sources",
        ["route", "access", "fees", "settlement"],
      ),
    ],
    notes: [
      "Direct mint and redemption are reserved for approved primary-market users, while most secondary users access YUSD via DEX liquidity or supported venues",
      "Because YUSD relies on a delta-neutral BTC hedge rather than a pure cash-equivalent reserve bucket, the reviewed route keeps a conservative 15% immediate-capacity bound instead of scoring against full supply",
      "Ethereum AegisMinting locks YUSD in a pending request before separate funds-manager approval transfers the supported collateral output. The approval transaction is atomic, but elapsed request-to-payout settlement is unbounded by the reviewed source; configurable redeemFeeBP is not a fresh same-notional all-in cost observation",
    ],
  }),
  "usn-noon": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether"],
    accessModel: "whitelisted-onchain",
    settlementModel: "days",
    executionModel: "rules-based-nav",
    capacityModel: { kind: "supply-ratio", ratio: 0.15, dailyLimitUsd: 5_000_000, confidence: "heuristic" },
    costModel: undisclosedReviewedFee(
      "Noon's current Mint & Redeem and Fees pages publish zero protocol fees, excluding gas. Binding USN Terms of Service Sections 2 and 6 still allow applicable swap fees, and Section 7 permits fee increases with fourteen days' publication notice; a complete all-in redemption cost ceiling is not established.",
    ),
    reviewedAt: REVIEWED_NOON_USN_TERMS_AT,
    v9RouteReviewTerms: {
      settlementModel: "days",
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement"],
      rationale: "The five-business-day processing commitment is not a seven-calendar-day maximum to completed USN redemption payout; completion, exceptions and calendar remain unproven.",
      reviewedAt: REVIEWED_NOON_USN_TERMS_AT,
      docs: [
        sourceRef(
          "Noon USN Terms of Service",
          "https://docs.noon.capital/7.-terms-and-policies/asset-terms-usn-terms-of-service.md",
          ["route", "settlement"],
        ),
      ],
    },
    docs: [
      sourceRefRouteCapacity(
        "Noon USN documentation",
        "https://docs.noon.capital/3.-the-yield-engine/return-generation.md",
      ),
      sourceRef("Noon smart contract audits", "https://docs.noon.capital/5.-the-security-framework/smart-contract-security-and-audits.md", [
        "route",
        "access",
      ]),
      sourceRef("Noon Accountable dashboard", "https://noon.accountable.capital/", ["capacity"]),
      sourceRef(
        "Noon USN Terms of Service",
        "https://docs.noon.capital/7.-terms-and-policies/asset-terms-usn-terms-of-service.md",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef(
        "Noon fees and other charges",
        "https://docs.noon.capital/2.-usdusn-and-usdsusn/fees.md",
        ["fees"],
      ),
      sourceRef("Noon liquidity", "https://docs.noon.capital/2.-usdusn-and-usdsusn/liquidity.md", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef("Noon mint and redeem", "https://docs.noon.capital/2.-usdusn-and-usdsusn/mint-and-redeem.md", [
        "route",
        "access",
        "capacity",
        "fees",
        "settlement",
      ]),
    ],
    notes: [
      "Redemption runs on-chain through RedeemHandlerV2 (Ethereum 0xAb0c423975B446e785E21B9b10F3B421c8ED9197) for whitelisted, KYC-verified users only: a holder queues a request with directRedeem and an issuer-held approver key executes it, burning USN and paying USDC or USDT from an issuer treasury wallet, and a request not approved within 48 hours expires. ToS Section 6 commits to 1:1 redemption less applicable fees within five Business Days while reserving the right to delay redemptions, Section 29 reserves absolute and unfettered discretion to gate redemptions, and a submitted redemption request is unsecured debt owed by the Company",
      "The reviewed reserve mix is majority Fasanara FTAC private credit with a three-month redemption window (64.4% of the 2026-10-27 Accountable attestation), with delta-neutral funding-rate arbitrage a listed ToS Section 5 reserve category and the second-largest slice at 22.8% ($8.85M Hyperliquid book). The 15% capacity ratio remains a historical heuristic estimate, not an observed immediate buffer or an issuer-guaranteed floor.",
      "Noon's published liquidity waterfall (20% of TVL same-day, 60% at T+3, 100% at T+5) is non-binding: it is stated in calendar days against the ToS Business-Day SLA and rests on an undisclosed multi-party PLMS facility, so it is not credited as settlement or capacity evidence",
      "The published collateral wallets are not read as live capacity: their balances are transient ($3.05M of USDC/USDT at the cited 2026-09-14 block fell to about $0.33M at Ethereum block 26,299,805 (2026-10-29)), one listed wallet is a plain EOA ops account, and they do not reconcile with Accountable's Undeployed bucket",
      "Noon documentation states a same-day redemption quota of 20% of protocol TVL, while the on-chain RedeemHandlerV2 caps approved direct redemptions at 5,000,000 USN per UTC day (read 2026-12-22; adjustable by its admin). The 15% capacity estimate is limited to that daily cap. Operational same-day settlement does not supersede the binding five-Business-Day terms and extraordinary gating.",
    ],
  }),
  "aid-gaib": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    accessModel: "permissionless-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.0035, confidence: "documented-bound" },
    costModel: fixedFee(
      10,
      "GAIB docs currently show a 10 bps sell fee in the dApp, confirmed by the deployed redeemer's redemptionFeeBps() reading 10 on-chain; the minter and redeemer contracts carry no holder allowlist, although GAIB's AID page describes direct minting and redemption as reserved for whitelisted users and partners",
    ),
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    docs: [
      sourceRef(
        "GAIB AID acquisition and redemption guide",
        "https://docs.gaib.ai/products/gaib-products/how-to-get-aid-said",
        ["route", "capacity", "access", "fees"],
      ),
      sourceRefRouteCapacity("GAIB economy", "https://docs.gaib.ai/gaib-overview/gaib-economy"),
    ],
    notes: [
      "The modeled primary redemption rail is the direct burn-and-withdraw contract path, callable by any AID holder not on the deny list; DEX liquidity is the other exit",
      "The deployed redeemer pays USDC 1:1 less the fee, only up to the USDC it holds at that moment, which GAIB refills at its own discretion. At Ethereum block 26691843 (2026-12-23) it held 56,366.07 USDC against 15,969,124 AID, about 0.35% of supply, so modeled capacity is limited to that share. The ratio is a dated reading of the balance, not live telemetry, and it can rise or fall between reviews.",
    ],
  }),
  "usx-solstice": defineReviewedStablecoinRedeemConfig("2026-10-07", {
    outputAssets: ["usdc-circle"],
    accessModel: "whitelisted-onchain",
    costModel: undisclosedReviewedFee(
      "KYC'd institutional partners mint USX with USDC, USDG or USDT; on-chain redemptions are paid in USDC, although Solstice docs name USDG as the primary output. The current no-spread statement does not disclose a numeric redemption fee schedule",
    ),
    docs: [
      sourceRef("Solstice current USX institutional redemption terms (reviewed 2026-10-07)", "https://docs.solstice.finance/solstice-for-users/usx", ["route", "access", "fees", "settlement"]),
    ],
    notes: [
      "Retail users access USX primarily through DEX liquidity or the Solstice platform, while the primary mint/redeem rail is institution-only",
      "Reviewed 2026-12-22: on-chain redemptions through the USX program are paid in USDC. Solstice docs name USDG as the primary redemption asset, but the program's USDG depository has held only test amounts since its 2026-04-06 setup.",
    ],
  }),
  "usd0-usual": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    capacityModel: { kind: "supply-ratio", ratio: 0.054, confidence: "documented-bound" },
    outputAssets: ["asset:usyc", "asset:m", "asset:ustbl"],
    outputAssetType: "mixed-collateral",
    costModel: fixedFee(
      5,
      "USD0's live DaoCollateral (0xde6e1F680C4816446C8D515989E2358636A38b04) returned redeemFee()=5 bps at Ethereum block 26114898 (2026-10-03), superseding the February factsheet zero and older 10 bps metadata; the fee is governance-mutable and network gas applies",
    ),
    docs: [
      sourceRef(
        "Usual USD0 mint and redeem",
        "https://docs.usual.money/usual-products/usd0-stablecoin/usd0/flow-and-architecture",
        ["route", "capacity", "access", "settlement"],
      ),
      sourceRef(
        "Usual USD0 DaoCollateral",
        "https://tech.usual.money/smart-contracts/protocol-contracts/usd0/usd0-daocollateral",
        ["route", "fees"],
      ),
      sourceRef(
        "Usual contract deployments (reviewed 2026-10-03)",
        "https://tech.usual.money/smart-contracts/contract-deployments",
        ["route", "fees"],
      ),
      sourceRef(
        "USD0 DaoCollateral contract (reviewed 2026-10-03)",
        "https://eth.blockscout.com/address/0xde6e1F680C4816446C8D515989E2358636A38b04?tab=contract",
        ["fees"],
      ),
    ],
    notes: [
      "DaoCollateral can only pay out collateral that the 8-of-15 treasury Safe holds and has approved for it. At Ethereum block 26688560 (2026-12-22) that was about $28.9M of UsualM open to any holder, 5.4% of the $535.0M supply, plus about $13.0M of USYC and USTBL payable only to allowlisted addresses and about $7.1M of eUSD0-4 shares that are a claim on USD0 itself. The U0R position had zero allowance.",
      "USYC and USTBL can only be received by addresses their issuers have allowlisted. The M leg pays the UsualM wrapper, which only role holders can unwrap into M. eUSD0-4 vault shares, a claim on USD0, are also a registered output.",
    ],
  }),
  "usdai-usd-ai": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    capacityModel: { kind: "reserve-sync-metadata" },
    reviewedAt: "2026-10-20",
    outputAssets: ["pyusd-paypal"],
    accessModel: "permissionless-onchain",
    holderEligibility: "any-holder",
    costModel: fixedFee(
      0,
      "The pinned canonical USDai v1.7 withdraw burns USDai and transfers the decimal-scaled PYUSD amount without an issuer fee or market-maker deduction. This is protocol-only; integer rounding, transaction gas, bridge costs and downstream PYUSD redemption remain separate.",
    ),
    docs: [
      sourceRefRouteCapacity("USD.AI buy / stake", "https://docs.usd.ai/app-guide/depositor/buy-stake.md"),
      sourceRef("USD.AI app buy flow", "https://app.usd.ai/buy", ["route"]),
      sourceRef("USD.AI October 1 permissionless mint/redeem correction (retrieved 2026-10-20)", "https://usd.ai/blog/usdai-mint-redeem-upgrade", [
        "route",
        "fees",
        "access",
      ]),
      sourceRef(
        "Canonical USDai v1.7 withdraw/access/fee source; implementation pinned at Arbitrum block 516733430 on 2026-10-20",
        "https://arbitrum.blockscout.com/api/v2/smart-contracts/0xe6ee2cd3e4f2b3844689aa1be176e4dff744a6f9",
        ["route", "fees", "access", "settlement"],
      ),
    ],
    notes: [
      "Current route models the base USDai burn-and-withdraw path into PYUSD; the asynchronous queue applies to sUSDai unstaking, not direct USDai redemption",
      "Output declared 2026-07-19 from the existing reviewed note above: the modeled direct redemption pays PYUSD (tracked pyusd-paypal).",
      "Access and protocol fee corrected 2026-10-20: the issuer's October 1 update explicitly withdrew the April whitelist/KYC restriction. At Arbitrum block 516733430 (hash 0xff1fe090f9551d1e174be90e7705db7e58b5e1edd5d0bef700528351657076f8, 2026-10-20T22:32:22Z), the hub implementation slot resolves to v1.7 at 0xe6ee2cd3e4f2b3844689aa1be176e4dff744a6f9, baseToken is PYUSD and paused is false. Its ordinary withdraw entrypoints have no whitelist/role requirement and _withdraw transfers the decimal-scaled principal without a 10 bps deduction. Local and inherited blacklists, pause, available PYUSD and ordinary-holder balances still constrain execution; no exemption from legal terms is asserted.",
      "Fresh reserve telemetry reads the live PYUSD float held by the USDai contract as the executable bound, gated on baseToken() still resolving to that same PYUSD deployment. No full-supply fallback is restored: backing and an open native entrypoint alone do not establish exact-request executable capacity when the current read is unavailable.",
      "Verified 2026-08-12 on Arbitrum: baseToken() resolved to PYUSD 0x46850aD61C2B7d64d08c9C754F45254596696984, the contract's paused() read false, and its PYUSD balance was 174,318,300.42 against a USDai supply near 172.6M — the float currently exceeds supply, so the ratio is not a fixed fraction that a static model could stand in for.",
    ],
  }),
  "nusd-nexus": defineStablecoinRedeemConfig({
    reviewedAt: "2026-12-25",
    holderEligibility: "any-holder",
    outputAssets: ["usdc-circle"],
    routeExitCorrelation: "same-stablecoin-pool-backing",
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] },
    costModel: documentedVariableFee(
      "NexusPool calculateRemoveLiquidityOneToken prices the USDC withdrawal at the requested LP amount using current pool balances, amplification and swap fee. Live reserve telemetry probes calculateRemoveLiquidityOneToken on Ethereum at a pinned block for the largest executable USDC quote below 200 bps. Approval and withdrawal gas are separate.",
      "formula",
    ),
    docs: NEXUS_POOL_DOCS,
    v9RouteReviewTerms: {
      reviewedAt: "2026-12-18",
      settlementModel: "atomic",
      settlementDelaySec: 0,
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "cost"],
      rationale: "An Ethereum LP holder can approve NexusPool and burn nUSD via removeLiquidityOneToken with USDC index 1, a minimum payout and deadline. Live reserve telemetry observes the largest executable single-token USDC quote within cost bounds; gas and bridged-supply return hops remain separate.",
      docs: NEXUS_POOL_DOCS,
    },
    notes: [
      "Ethereum only. Live reserve telemetry (evm-branch-balances nexus-pool-one-token) probes NexusPool calculateRemoveLiquidityOneToken(amount, 1) at one pinned Ethereum block for the largest executable single-token USDC payout below 200 bps — never crediting the $1.88M multi-token pool total (at 2026-12-25 live state, 400,000 nUSD returned ~399,380 USDC while 450,000 reverted). Missing or failed RPC reads fail closed; clean revert at the minimum probe publishes measured zero.",
      "SynapseBridge lock caveat: 98.09% of Ethereum nUSD (1,845,696.08 of 1,881,658.21 at block 26709378 on 2026-12-25) is locked in SynapseBridge (0x2796317b0fF8538F253012862c06787Adfb8cEb6). Bridged L2/alt-chain holders require a separate return hop to Ethereum before calling NexusPool, with no bridge settlement credit here.",
    ],
  }),
  "frxusd-frax": defineReviewedStablecoinRedeemConfig("2026-12-18", {
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["usdc-circle"] },
    costModel: documentedVariableFee(
      "The verified Ethereum USDC custodian implementation exposes redeemFee as an 18-decimal fraction. The holder-facing proxy 0x4f95c5ba0c7c69fb2f9340e190ccee890b3bd87c returned redeemFee zero at block 26691844 (2026-12-23T08:16:59Z), and its owner can change it. setMintRedeemFee requires redeemFee < 1e18, giving a conservative 100% issuer-fee ceiling, not a fixed/current fee. previewRedeem floors decimal conversion and the fee deduction; transaction gas is separate.",
      "formula",
    ),
    docs: [
      sourceRef("Pinned frxUSD USDC custodian simulation", "https://api-ethereum-mainnet.n.dwellir.com", ["route", "capacity", "fees"]),
      sourceRefRouteCapacity("frxUSD mint and redeem overview", "https://docs.frax.com/frxusd/mint-and-redeem-overview"),
      sourceRef("frxUSD USDC quickstart", "https://docs.frax.com/frxusd/mint-and-redeem-quickstarts/usdc", ["route"]),
      sourceRefRouteCapacity("FraxNetDeposit contract", "https://docs.frax.com/fraxnet/contracts/fraxnetDeposit"),
      sourceRef(
        "frxUSD USDC custodian fee bound (verified 2026-03-01; pinned review 2026-10-07)",
        "https://eth.blockscout.com/api/v2/smart-contracts/0x0a2d27a86a2ea07bcc34e457c65aeca7631c0f10",
        ["route", "fees"],
      ),
    ],
    notes: [
      "Cross-chain and fiat off-ramp flows exist too, but the modeled backstop focuses on the direct onchain USDC redemption rail",
      "Only the Ethereum USDC custodian qualifies. The Frax multi-asset balance sheet cannot supply this payout. At Ethereum block 26658459 (2026-12-18T16:34:23Z), both proxy implementations matched the execution review and a simulated approval and redemption of 1,000 frxUSD paid 1,000 USDC. Current execution still requires the exact custodian, receipt and gas evidence.",
      "The holder-facing USDC custodian is proxy 0x4f95c5ba0c7c69fb2f9340e190ccee890b3bd87c, whose EIP-1967 slot resolves to implementation 0x0a2d27a86a2ea07bcc34e457c65aeca7631c0f10 at Ethereum block 26356959 (2026-11-06T16:18:59Z), pinned via https://api-ethereum-mainnet-erigon.n.dwellir.com. Inventory and execution must target the proxy; the 10,000 bps bound covers issuer fees only, not rounding, gas, or downstream USDC redemption.",
    ],
  }),
  "reusd-re-protocol": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "verified-customer",
    settlementModel: "atomic",
    executionModel: "rules-based-nav",
    outputAssets: ["susde-ethena"],
    capacityModel: { kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["susde-ethena"] },
    reviewedAt: "2026-12-24",
    costModel: documentedVariableFee(
      "The Ethereum contract deducts its current fee from the sUSDe payout: 25 bps, raised from 6 bps on December 21, 2026. Issuer documentation still states 6 bps. A role holder can change the fee up to 10%. Gas is separate.",
      "formula",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("Re instant redemption contract on Ethereum (verified source)", "https://etherscan.io/address/0xa31deebb3680a3007120e74bcbdf4df36f042a40#code", ["route", "access", "capacity", "fees", "settlement"]),
        sourceRef("Re Protocol redemptions guide", "https://docs.re.xyz/minting-and-redemptions/redemptions", ["route", "access", "capacity"]),
      ],
    },
    docs: [
      sourceRef("Re instant redemption contract on Ethereum (verified source)", "https://etherscan.io/address/0xa31deebb3680a3007120e74bcbdf4df36f042a40#code", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Re Protocol contract addresses", "https://docs.re.xyz/protocol/smart-contract-addresses", ["route"]),
      sourceRef("Re Protocol redemptions guide", "https://docs.re.xyz/minting-and-redemptions/redemptions", ["route", "access", "capacity"]),
      sourceRefFull("Re Protocol about reUSD", "https://docs.re.xyz/products/about-reusd"),
    ],
    notes: [
      "KYC-approved holders can redeem reUSD for sUSDe in one Ethereum transaction. Capacity is the sUSDe free in the redemption vault, or the remaining daily or per-wallet allowance if that is lower. One transaction can redeem at most $1,000,000 of reUSD.",
      "Avalanche, Arbitrum and Base have the same route, but together they held less than $1,200 on December 24, 2026, so they are not counted.",
      "The issuer describes a pro rata queue with no guaranteed payout date once the buffer falls below 1% of reUSD supply, but the contracts do not switch to it automatically: a protocol administrator must open the queue window, and none had been opened on Ethereum as of 24 December 2026. Instant redemption stops while a window is open.",
    ],
  }),
  "mf-one-midas": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "midas-mfone-instant",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    reviewedAt: "2026-12-24",
    costModel: documentedVariableFee(
      "On December 24, 2026 the Ethereum vault charged a 1% fee on instant redemption and priced mF-ONE at its published NAV. Midas can change the fee.",
      "formula",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("Midas mF-ONE redemption vault (verified source)", "https://etherscan.io/address/0x2118d1d95f82b0778c9335eafb3a65838c4d8067#code", ["route", "access", "capacity", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRefFull("Midas mF-ONE", "https://midas.app/mfone"),
      sourceRef("Midas mF-ONE redemption vault (verified source)", "https://etherscan.io/address/0x2118d1d95f82b0778c9335eafb3a65838c4d8067#code", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Midas contracts deployment registry", "https://github.com/midas-apps/contracts/blob/main/config/constants/addresses.ts", ["route"]),
      sourceRef("Midas Open Liquidity Architecture", "https://docs.midas.app/liquidity-and-composability/open-liquidity-architecture", ["route", "fees"]),
    ],
    notes: [
      "Approved holders redeem mF-ONE for USDC in one Ethereum transaction, at NAV less a 1% fee. The vault lets out 200,000 mF-ONE a day for all holders together, about 226,900 USDC on December 24, 2026, and capacity is what is left of that limit on the day.",
      "Midas also takes standard requests at NAV with no fee. It publishes no deadline for them, so they are not counted. Of 22 requests approved from July 9 to December 22, 2026, 18 took 34 to 46 days and the others 2 to 13 days. On December 24, 2026, 5.24 million mF-ONE was waiting.",
    ],
  }),
  "usdh-hermetica": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "executable-observer",
      observerId: "hermetica-usdh-reserve",
      capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    },
    reviewedAt: "2026-12-24",
    costModel: documentedVariableFee(
      "On December 24, 2026 the Stacks contract charged no redemption fee and applied no price adjustment to the approved wallets. Hermetica can set an adjustment of up to 10% per wallet, and a fee that is a share of that adjustment, not of the amount redeemed. The Stacks network fee is separate.",
      "formula",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-12-24",
      docs: [
        sourceRef("Hermetica redemption contract on Stacks", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-auto-v1-2", ["route", "access", "capacity", "fees", "settlement"]),
      ],
    },
    docs: [
      sourceRef("Hermetica redemption contract on Stacks", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-auto-v1-2", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Hermetica redemption fee and wallet approvals on Stacks", "https://api.hiro.so/v2/contracts/source/SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG/minting-auto-state-v1", ["access", "fees"]),
      sourceRef("Hermetica approved-participant stablecoin redemptions", "https://docs.hermetica.fi/usdh/how-it-works/mint", ["route", "access"]),
      sourceRef("Hermetica fee discretion, Terms of Service section 8.2", "https://docs.hermetica.fi/resources/legal/terms-of-service.md", ["fees"]),
    ],
    notes: [
      "Approved wallets redeem USDh for USDCx in one Stacks transaction. Payouts come from a reserve contract, so its USDCx balance is the limit until Hermetica refills it: 8,547.88 USDCx on December 24, 2026, against about 2.05 million USDh in supply.",
      "Hermetica also redeems for USDC or USDT by arrangement with approved participants. It publishes no size or time limit for that, so it is not counted.",
    ],
  }),
  "jupusd-jupiter": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      fallbackRatio: 0.04,
      confidence: "documented-bound",
      basis: "hot-buffer",
    },
    costModel: fixedFee(
      4,
      "Jupiter's JupUSD fee FAQ states the JupUSD program applies a 0.04% fee to mint and redeem transactions.",
    ),
    reviewedAt: REVIEWED_DIRECT_REDEMPTION_AT,
    docs: [
      sourceRefRouteCapacity("JupUSD homepage", "https://jupusd.money/"),
      sourceRef("Offside Labs JupUSD audit", "https://jupusd.money/homepage/audits/offsidelabs.pdf", [
        "route",
        "capacity",
        "access",
        "fees",
      ]),
      sourceRef(
        "JupUSD fees FAQ",
        "https://jupiverse.zendesk.com/hc/en-us/articles/24441752163740-What-fees-apply-to-JupUSD",
        ["fees"],
      ),
    ],
    notes: [
      "Immediate capacity is the USDC held in the JupUSD program vault, read live from Jupiter's dated reserve book; the vault is refilled from custodial reserves, and the rest of the reserve is not reachable in the redemption transaction. While that book is undated, capacity is the lower of its vault balance and 4% of supply; while it is unavailable, 4% of supply stands in (the vault held about 4.8% of supply on 2026-12-24).",
    ],
  }),
  "bbqusdc-steakhouse": erc4626InstantConfig({
    symbol: "USDC",
    fallback: { fallbackRatio: 0.05, basis: "strategy-buffer" },
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    feeDescription:
      "Smokehouse USDC uses a MetaMorpho vault; withdrawals redeem to USDC when vault liquidity is available and Morpho vault fees accrue from generated yield rather than a separate withdrawal fee.",
    docs: [
      sourceRefFull(
        "Smokehouse USDC vault",
        "https://app.morpho.org/ethereum/vault/0xbeefff209270748ddd194831b3fa287a5386f5bc/smokehouse-usdc",
      ),
      sourceRefRouteCapacityAccess(
        "Smokehouse launch forum",
        "https://forum.morpho.org/t/introducing-the-smokehouse-product-line-bbqusdc-and-bbqdai/1182",
      ),
      sourceRef(
        "Morpho vault integration",
        "https://legacy.docs.morpho.org/morpho-vaults/tutorials/integrate-vaults/",
        ["route"],
      ),
    ],
    notes: [
      "Fresh ERC-4626 reserve telemetry reads the USDC currently withdrawable from the vault, as reported by Morpho's API, as current direct redemption capacity; the prior reviewed 5% strategy-buffer ratio is retained only as fallback when live metadata is unavailable.",
    ],
  }),
  "wm-m0": defineStablecoinRedeemConfig({
    outputAssets: ["m-m0"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["m-m0"],
    },
    reviewedAt: "2026-12-22",
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    totalScoreCap: 70,
    costModel: fixedFee(
      0,
      "The reviewed Ethereum WrappedMToken unwrap transfers the nominal M principal to SwapFacility without a protocol deduction; SwapFacility conversions are documented without trading fees. Gas and earning-index rounding still need exact same-notional observation",
    ),
    docs: [
      sourceRef(
        "Ethereum WrappedMToken verified implementation: onlySwapFacility and _unwrap",
        "https://eth.blockscout.com/api/v2/smart-contracts/0x6d9db63afccf515f393d5e65be69d38bb3b29d13",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef(
        "M0 SwapFacility liquidity guide: conditional atomic conversions",
        "https://docs.m0.org/build/accessing-liquidity",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef(
        "Verified SwapFacility implementation: M_SWAPPER_ROLE on M conversions",
        "https://sourcify.dev/server/v2/contract/1/0x45bf08d042a8958f01f8e8319b791e4584550da8",
        ["route", "access"],
      ),
      sourceRef("M0 deployment identities", "https://docs.m0.org/resources/addresses/m0-platform", ["route"]),
      sourceRef("M0 Dashboard", "https://dashboard.m0.org/", ["capacity"]),
    ],
    notes: [
      "Ethereum wM wrap and unwrap are callable only by SwapFacility 0xB6807116b3B1B321a390594e31ECD6e0076f6278, and its M to wM and wM to M conversions require M_SWAPPER_ROLE. _unwrap checks pause and the original caller's freeze state, burns the facility's wM and sends nominal M to the facility. Other holders can use the facility only to swap wM 1:1 into another open M0 extension.",
      "The reviewed implementation was previously identity-bound to Ethereum wM at block 26095800 in the October 1 risk review; this source review does not claim a fresh proxy/storage checkpoint or identical controls on every chain.",
      "M0 documents extension-to-extension swaps as atomic, permissionless and without trading fees. Conversions to or from M need an approved M swapper, and all paths depend on the extension staying enabled, the caller being unfrozen and the wrapper being unpaused.",
      "Live M-balance metadata is a reserve-derived bound, not an exact holder execution certificate or same-notional unwind curve. It cannot prove current allowance, access, gas, rounding, settlement confidence or downstream USD realization.",
      "Unwrapping returns M, not USDC or fiat. Current M0 Orchestration coverage is per liquidity source and requires an authenticated supported-assets/quote read; generic 1:1 or any-size statements do not establish an executable current exit quote.",
    ],
  }),
  "ftusd-flying-tulip": defineStablecoinRedeemConfig({
    outputAssetType: "stable-basket",
    outputAssets: ["usdc-circle", "usdt-tether", "crvusd-curve", "usde-ethena", "usdg-paxos", "ussd-sonic-labs"],
    capacityModel: { kind: "supply-ratio", ratio: 0.1, confidence: "heuristic", basis: "strategy-buffer" },
    costModel: documentedVariableFee(
      "The verified Ethereum MintAndRedeem implementation deducts ceil(ftUSDAmount * collateralInfo(collateralToken).redeemFeeBps / 10000), then converts the post-fee amount at the current redeem factor with floor rounding. The collateral fee is mutable and must be read at the producer's common block; a pinned 7-bps observation is not a perpetual or all-chain fee schedule. Current oracle/output valuation, gas and optional relayer charges remain separate, and the formula guarantees neither executable availability nor funded capacity.",
      "formula",
    ),
    reviewedAt: "2026-10-09",
    docs: [
      sourceRef("Flying Tulip ftUSD", "https://docs.flyingtulip.com/product-suite/ft-usd/", [
        "route",
        "capacity",
        "fees",
        "settlement",
      ]),
      sourceRef("Flying Tulip official production address book", "https://flyingtulip.com/address-book/flying-tulip-address-book-prod.json", ["route"]),
      sourceRef("Verified Ethereum MintAndRedeem implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x8852B132B72613a16f1E3960978a3d45c0A7c3C6", ["fees"]),
    ],
    notes: [
      "The MintAndRedeem contracts pay any enabled collateral the holder selects: USDC, USDT, USDe, crvUSD and USDG on Ethereum, USDC and USSD on Sonic, and USDC and USDT on BNB Smart Chain, limited by that collateral's balance and circuit breaker. The issuer's buy and sell flow copy names USDC and USDT.",
      "The 10% ratio matches the on-chain CircuitBreakerV2 limit: each collateral wrapper pays up to 10% of its balance immediately (replenishing over time), and a larger redemption is queued and claimable after a 6 hour settlement delay. Immediate delivery also depends on liquidity in the lending venues behind the wrapper.",
      "Ethereum proxy 0xAa48EcBC843cF7E9A29155D112b8Cb27902bD23C resolves to implementation 0x8852B132B72613a16f1E3960978a3d45c0A7c3C6 at block 26154449 (2026-10-09T11:07:35Z); its constructor binds catalog ftUSD 0xF7D85EC4E7710f71992752eac2111312e73E9C9C. USDC and USDT collateralInfo return enabled=true, decimals=6 and redeemFeeBps=7 at this pin. Sonic was not measured. See agents/curation-campaign/W4C07Tether-ftusd-fees.json for block hash, calldata and results; a current exact-notional producer quote is still required.",
    ],
  }),
  "usdsc-startale": defineStablecoinRedeemConfig({
    outputAssets: ["m-m0"],
    capacityModel: { kind: "reserve-sync-metadata" },
    reviewedAt: "2026-04-16",
    accessModel: "whitelisted-onchain",
    holderEligibility: "whitelisted-primary",
    totalScoreCap: 70,
    costModel: fixedFee(0, "Startale docs describe USDSC as a fee-free 1:1 wrapper around M0's M token on Soneium"),
    docs: [
      sourceRefRouteCapacityFees("Startale USDSC", "https://startale.com/usdsc"),
      sourceRef("M0 Dashboard", "https://dashboard.m0.org/", ["capacity"]),
    ],
    notes: [
      "1:1 wrapper around M: mint by wrapping, redeem through M0's shared SwapFacility; underlying M is backed by T-bill collateral attested by M0 Validators",
      "Fresh live reserve metadata reads the current M balance held by the USDSC extension and verifies the configured SwapFacility path is enabled for the approved swapper.",
      "Config-level cap reflects that the USDSC->M unwrap does not by itself return the holder to a liquid stablecoin; the downstream M redemption rail still gates actual par exit",
    ],
  }),
  "apxusd-apyx": defineReviewedStablecoinRedeemConfig(REVIEWED_DIRECT_REDEMPTION_AT, {
    accessModel: "whitelisted-onchain",
    settlementModel: "queued",
    outputAssetType: "stable-single",
    outputAssets: ["usdc-circle"],
    executionModel: "rules-based-nav",
    reviewedAt: "2026-10-07",
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["settlement", "cost"],
      rationale:
        "Preferred-share liquidation settles redemption obligations in USDC, but the docs publish no finite completion SLA or same-notional ceiling on price-reflected spreads and offchain execution expenses.",
      reviewedAt: "2026-10-07",
      docs: [
        sourceRef(
          "Apyx apxUSD redemption output",
          "https://docs.apyx.fi/product-overview/apxusd-overview",
          ["route", "settlement"],
        ),
        sourceRef("Apyx price-reflected redemption expenses (reviewed 2026-10-07)", "https://docs.apyx.fi/apyx-overview/how-apyx-works", ["route", "fees"]),
      ],
    },
    costModel: documentedVariableFee(
      "Apyx docs describe mint and redeem against approved assets for whitelisted participants, with offchain execution spreads and expenses reflected in the price rather than a fixed protocol fee", "documented-variable",
    ),
    docs: [
      sourceRef(
        "Apyx apxUSD redemption output",
        "https://docs.apyx.fi/product-overview/apxusd-overview",
        ["route", "settlement"],
      ),
      sourceRef("How to Buy apxUSD", "https://docs.apyx.fi/app-guide/how-to-buy-apxusd", ["route", "access"]),
      sourceRefRouteCapacityFees("How Apyx Works", "https://docs.apyx.fi/apyx-overview/how-apyx-works"),
      sourceRefRouteCapacity("Peg Stability Model", "https://docs.apyx.fi/solution-overview/peg-stability-model"),
    ],
    notes: [
      "Retail users primarily access apxUSD via the Curve pool, while direct minting and redemption are reserved for whitelisted participants who rebalance the market",
      "Output reviewed 2026-10-01: the product docs state 'the protocol liquidates preferred shares to USDC to settle redemption obligations; holders do not receive preferred shares directly.' The direct payout is USDC, not the reserve share basket or an assumed USDC/USDT choice. No basket weights are required.",
      "Terms reviewed 2026-10-07: Redemption Value reflects preferred-share liquidation and may include spreads/offchain execution expenses without a public numeric maximum. Neither rapid processing nor the USDC output establishes a finite completion SLA or bounded cost.",
      "Apyx's June 2026 post-mortem describes minting and redemption as manual and KYC-gated: preferred shares are sold through a brokerage, proceeds are wired and converted to USDC. No completion time is published. A role-gated contract on Ethereum (0xebef87e7e8b3f006193007ea5d7d48e3e7ef934e) also takes apxUSD redemption requests and pays USDC after a 30-minute delay, but by 2026-12-22 it had executed one 50 apxUSD redemption and held about 1,800 USDC.",
    ],
  }),
  "pusd-polymarket": defineStablecoinRedeemConfig({
    unresolvedOutputAssetKeys: ["asset:polygon:usdc-e", "usdc-circle"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "unquantified" },
    routeStatus: "unknown",
    reviewedAt: "2026-12-25",
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-10-09",
      docs: [
        sourceRef("Polymarket pUSD holder unwrap requirements (reviewed 2026-10-09)", "https://docs.polymarket.com/concepts/pusd", ["route", "access", "settlement"]),
        sourceRef("Verified immutable CollateralOfframp.unwrap source (reviewed 2026-10-09)", "https://polygon.blockscout.com/api/v2/smart-contracts/0x2957922eb93258b93368531d39facca3b4dc5854", ["route", "access", "settlement"]),
      ],
    },
    outputAssetType: "stable-basket",
    costModel: fixedFee(0, "1:1 wrap/unwrap via CollateralOnramp/Offramp; Polymarket documents no unwrap fee"),
    docs: [
      sourceRefRouteCapacityFees("Polymarket pUSD docs", "https://docs.polymarket.com/concepts/pusd"),
      sourceRef("Polymarket withdrawal help", "https://help.polymarket.com/en/articles/13369898-how-to-withdraw", [
        "route",
        "settlement",
      ]),
    ],
    notes: [
      "Corrected 2026-12-25 (Polygon block 99680474): CollateralOfframp.paused(nativeUSDC) is true (vault holds only $313.42 native USDC), while CollateralOfframp.paused(USDC.e) is false with $459.24M held in bridged Polygon PoS USDC.e (0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174). Because USDC.e is not a tracked native usdc-circle deployment, escrow-balance vault telemetry must not credit bridged USDC.e capacity to native usdc-circle; route remains unquantified and status unknown until output identity and Polygon bridge risk are ruled on.",
      "The backing vault is a smart account (arbitrary execution) owned by a 12h-timelock-gated 3/7 Safe, and the pUSD token itself is UUPS-upgradeable behind the same timelock, so admin/upgrade risk is not captured by the live vault-balance ratio alone",
    ],
  }),
  "susd-solayer": defineReviewedStablecoinRedeemConfig(REVIEWED_MAY_BATCH_AT, {
    capacityModel: { kind: "unquantified" },
    settlementModel: "queued",
    holderEligibility: "unknown",
    outputAssets: ["usdc-circle"],
    executionModel: "rules-based-nav",
    reviewedAt: "2026-12-22",
    costModel: fixedFee(
      0,
      "Post-sunset withdrawals pay the full pro-rata ratio with no protocol fee deducted (verified on chain 2026-12-22); Solana network fee applies",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity", "settlement"],
      rationale: "Since the 2026-10-23 sunset the holder submits sUSD to the Solayer program and an operator batch pays USDC from the program vault at a fixed 1.147624 USDC per raw token, typically at the next business-day run. The payout is queued, not atomic. Geographic eligibility restrictions apply. No live capacity read or completed-payout maximum is configured.",
      reviewedAt: "2026-12-22",
      docs: [
        sourceRef("Solayer sUSD withdrawal RFQ process (reviewed 2026-10-14; undated primary page)", "https://docs.solayer.org/susd/decentralized-rfq-protocol/process", ["route", "capacity", "settlement"]),
        sourceRef("Solayer sUSD eligibility and risks (reviewed 2026-10-14; undated primary page)", "https://docs.solayer.org/susd/protocol-info/eligibility%26risks", ["access"]),
      ],
    },
    docs: [
      sourceRef("Solayer sUSD RFQ process", "https://docs.solayer.org/susd/decentralized-rfq-protocol/process", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef("Solayer sUSD eligibility", "https://docs.solayer.org/susd/protocol-info/eligibility%26risks", [
        "access",
      ]),
    ],
    notes: [
      "Output is USDC from the program vault; no QLP fulfillment or reserve-token step remains. Issuer says self-serve withdrawals end December 31, 2026.",
      "The issuer eligibility page excludes persons located, organized or resident in the United States, Cuba, Iran, North Korea, South Korea or Syria; citizens of the listed countries other than the United States are excluded regardless of residence.",
    ],
  }),
  "xdai-gnosis": defineReviewedStablecoinRedeemConfig(REVIEWED_MAY_BATCH_AT, {
    outputAssetType: "stable-basket",
    outputAssets: ["dai-makerdao", "usds-sky"],
    settlementModel: "immediate",
    costModel: fixedFee(
      0,
      "The canonical xDAI native Home Bridge has feeManagerContract() at the zero address at Gnosis block 48574355 (2026-10-03), and the Foreign Bridge transfers the full signed amount in USDS or swaps to the same DAI amount; the general OmniBridge 0.1% fee does not apply to this rail, while network gas and validator delay remain",
    ),
    docs: [
      sourceRef("Gnosis xDAI bridge", "https://docs.gnosischain.com/bridges/About%20Token%20Bridges/xdai-bridge", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "xDAI Home Bridge implementation verified source (reviewed 2026-10-03)",
        "https://gnosis.blockscout.com/address/0xe6998b0c03d3cb9ee8c04f266e573c7fa8782846?tab=contract",
        ["fees"],
      ),
      sourceRef(
        "xDAI Foreign Bridge implementation verified source (reviewed 2026-10-03)",
        "https://eth.blockscout.com/address/0x257bdd093cab1bd39ebf837dcb60f33d031d7d49?tab=contract",
        ["fees"],
      ),
    ],
    notes: [
      "Modeled as a bridge-backed stablecoin redemption route into DAI rather than an independent fiat issuer rail",
    ],
  }),
  "susdd-tron-dao-reserve": erc4626InstantConfig({
    symbol: "USDD",
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    feeDescription: "The immutable SavingsUsdd withdrawal implementation deducts no local protocol fee; issuer terms describe no lock-up. Gas, rounding and downstream USDD exit costs remain separate.",
    docs: [
      sourceRefFull("USDD sUSDD mechanism", "https://docs.usdd.io/system-architecture/susdd-mechanism.md"),
      sourceRefFull("Verified immutable SavingsUsdd withdrawal source", "https://eth.blockscout.com/api/v2/smart-contracts/0xc5d6a7b61d18afa11435a889557b068bb9f29930"),
      sourceRef("USDD savings guide", "https://docs.usdd.io/user-guide/usdd-savings", ["route"]),
    ],
    notes: [
      "sUSDD exits to USDD at the savings-vault exchange rate; downstream USDD par exit remains governed by the parent USDD route",
      "The configured atomic-full-backing observer follows the exact SavingsUsdd share-to-USDD accounting claim through Pot and UsddJoin. Zero idle ERC-20 USDD does not establish external strategy deployment or zero native savings withdrawal capacity. Only fresh admitted producer telemetry supplies capacity; unavailable observations remain unrated, without a static full-supply fallback. Source-scope correction reviewed 2026-10-20; the original config review start is unchanged.",
    ],
  }),
  "rusd-reservoir": RESERVOIR_REDEEM_CONFIGS["rusd-reservoir"]!,
  "srusd-reservoir": RESERVOIR_REDEEM_CONFIGS["srusd-reservoir"]!,
  "steakusdc-steakhouse": steakhousePrimeInstantConfig("USDC"),
  "steakusdt-steakhouse": steakhousePrimeInstantConfig("USDT"),
  "syzusd-yuzu": erc4626InstantConfig({
    symbol: "yzUSD",
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    totalScoreCap: 65,
    feeDescription: "StakedYuzuUSDV3 exposes instantRedeemFeePpm and redeemFeePpm, with role-managed setters and account fee exemptions. Both fees were zero at Plasma block 35592500 (2026-10-20T22:04:49Z), but that observation is not an immutable zero-fee schedule or a current request-sized execution certificate.",
    docs: [
      sourceRef("Yuzu syzUSD wrapper and unstaking description", "https://yuzu-money.gitbook.io/yuzu-money/yuzu-alpha/staked-yzusd-syzusd.md", ["route"]),
      sourceRef("Yuzu terms: eligibility, mutable fees, pauses and discretionary settlement", "https://yuzu-money.gitbook.io/yuzu-money/terms-and-conditions.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Verified StakedYuzuUSDV3 fee and redemption guards", "https://api.routescan.io/v2/network/mainnet/evm/9745/etherscan/api?module=contract&action=getsourcecode&address=0x4ad9f1db810146b660eb863cc6f56649e0824a6e", ["route", "fees", "capacity", "settlement"]),
    ],
    notes: [
      "At Plasma block 35592500, hash 0xb5e75a73effe72ae00dea4ceb6e6d84bb60dfdcdb73861e2b69de0141ae3cb56, the canonical proxy still used StakedYuzuUSDV3, asset() returned yzUSD, paused() was false and instant redemption was enabled. These truthful current state reads replace the incorrect no-fee-selectors assertion without granting measured unwind or treating idle backing as executable capacity; downstream yzUSD primary redemption remains eligibility-gated.",
    ],
  }),
  "syusd-aegis": erc4626InstantConfig({
    symbol: "YUSD",
    reviewedAt: "2026-12-24",
    accessModel: "permissionless-onchain",
    feeBps: 50,
    feeDescription: "The instant exit on Ethereum charges 0.50% (read on-chain on 2026-12-24). The 7-day cooldown exit charges no protocol fee.",
    docs: [
      sourceRef("Verified Ethereum sYUSD source", "https://sourcify.dev/server/v2/contract/1/0xb0c63bb1667b6e9215aee562af2957739b2676fe?fields=sources", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Aegis sYUSD docs", "https://docs.aegis.im/tokens/syusd-yield-bearing-token", ["route"]),
    ],
    notes: [
      "On Ethereum, any holder can redeem sYUSD for YUSD in one transaction for a 0.50% fee. The vault keeps all of its YUSD on hand, 11,364,193 YUSD at block 26700308 on 2026-12-24.",
      "Holders can avoid the fee by starting a 7-day cooldown and collecting their YUSD afterwards. Pharos scores the instant exit, not the cooldown.",
      "Both exits return YUSD, not cash. Redeeming YUSD itself needs Aegis approval. An Aegis admin can change the fee and the cooldown length.",
      "The YUSD balance and the fee are read from the vault on each reserve update. Without a fresh read, the route is left unrated.",
    ],
  }),
  "susn-noon": erc4626InstantConfig({
    symbol: "USN",
    reviewedAt: REVIEWED_SUSN_WITHDRAWAL_RAIL_AT,
    accessModel: "permissionless-onchain",
    settlementModel: "days",
    totalScoreCap: 65,
    feeDescription:
      "Noon docs state no direct fee for buying, staking, or other $USN or $sUSN interactions; sUSN unstaking exits to USN through the withdrawal-handler request/claim rail with no protocol fee (gas only).",
    docs: [
      sourceRef(
        "Noon minting and redemption",
        "https://docs.noon.capital/2.-usdusn-and-usdsusn/mint-and-redeem.md",
        ["route", "access", "settlement"],
      ),
      sourceRef(
        "Noon fees and other charges",
        "https://docs.noon.capital/2.-usdusn-and-usdsusn/fees.md",
        ["fees"],
      ),
      sourceRef(
        "sUSN staking vault (Ethereum)",
        "https://etherscan.io/address/0xE24a3DC889621612422A64E6388927901608B91D#readContract",
        ["route", "capacity"],
      ),
      sourceRef(
        "Noon WithdrawalHandler (Ethereum)",
        "https://etherscan.io/address/0x0DaBc0D9B270c9B0C4C77AaCeAa712b56D0F9178#readContract",
        ["route", "settlement"],
      ),
      sourceRef(
        "WithdrawalHandler admin timelock (Ethereum)",
        "https://etherscan.io/address/0x36857EF0B10A61A68d58C29eE256990fa9699722#readContract",
        ["settlement"],
      ),
      sourceRef(
        "Noon current liquidity: sUSN seven-day cooldown to USN",
        "https://docs.noon.capital/2.-usdusn-and-usdsusn/liquidity.md",
        ["route", "settlement"],
      ),
      sourceRef(
        "Noon sUSN Staking Terms, Section 11 suspension powers",
        "https://docs.noon.capital/7.-terms-and-policies/asset-terms-susn-staking-terms.md",
        ["access", "settlement"],
      ),
    ],
    notes: [
      "Exits run a holder-initiated request/claim rail with no operator step: a withdraw moves USN to the WithdrawalHandler with a timestamp in the same transaction, and claimWithdrawal pays after the handler's on-chain withdrawPeriod (604,800 seconds today, live-read each run by the redemption observer). Any holder that is not blacklisted can use this rail; Section 4 of the staking terms has users represent that they completed KYC and AML checks, but no contract enforces it.",
      "withdrawPeriod is changeable only through the 48-hour GenericTimelock that admins the handler, but the value is unbounded and a change applies retroactively to requests already in flight; ten whitelisted addresses keep a one-transaction instant path.",
      "Capacity is the vault's measured idle USN read on-chain each run (100% of totalAssets as of the 2026-09-22 review), combined with the 7-day settlement bound; if the live snapshot is unavailable, the route is left unrated instead of using a prior model.",
      "Noon's current liquidity documentation states a seven-day sUSN-to-USN cooldown. The July 31, 2026 staking terms, Section 11, separately permit a temporary freeze on all staking withdrawals and interest payments during a treasury Suspension Event. These documented terms do not establish current same-notional measuredUnwind capacity, a full USD-realization bound or an exact-complete route certificate.",
    ],
  }),
  ...defineConfigFamily(
    [
      {
        id: "susdt-spark",
        symbol: "USDT",
        reviewedAt: "2026-05-17",
        feeDescription:
          "Spark docs describe Savings vault tokens as fee-free ERC-4626 products; spUSDT withdrawals redeem for USDT at the live vault exchange rate.",
        docs: [
          sourceRefFull("Spark docs", "https://docs.spark.fi/"),
          sourceRef("Spark app", "https://spark.fi/", ["route"]),
        ],
        notes: [
          "Fresh ERC-4626 reserve telemetry reads the vault's idle USDT balance as current direct redemption capacity; if the live snapshot is unavailable, the wrapper route is left unrated instead of assuming full-supply immediacy.",
        ],
      },
      {
        id: "susdc-spark",
        symbol: "USDC",
        reviewedAt: "2026-05-17",
        feeDescription:
          "Spark docs describe Savings vault tokens as fee-free ERC-4626 products; spUSDC withdrawals redeem for USDC at the live vault exchange rate.",
        docs: [
          sourceRefFull("Spark docs", "https://docs.spark.fi/"),
          sourceRef("Spark app", "https://spark.fi/", ["route"]),
        ],
        notes: [
          "Fresh ERC-4626 reserve telemetry reads the vault's idle USDC balance as current direct redemption capacity; if the live snapshot is unavailable, the wrapper route is left unrated instead of assuming full-supply immediacy.",
        ],
      },
    ],
    ({ id: _id, ...row }) => erc4626InstantConfig(row),
  ),
  "gtusdc-gauntlet": gauntletMorphoConfig(
    "Gauntlet USDC Prime V1 vault",
    "https://app.morpho.org/ethereum/vault/0xdd0f28e19c1780eb6396170735d45153d261490d/gauntlet-usdc-prime",
  ),
  "gtusdcp-gauntlet": gauntletMorphoConfig(
    "Gauntlet USDC Prime vault",
    "https://app.morpho.org/ethereum/vault/0x8c106eedad96553e64287a5a6839c3cc78afa3d0/gauntlet-usdc-prime",
  ),
  "yvusdc-yearn": erc4626InstantConfig({
    symbol: "USDC",
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Yearn v3 vault withdrawals redeem yvUSDC-1 to USDC at the live vault exchange rate; Yearn reports performance fees on yield, not a separate withdrawal fee.",
    docs: [
      sourceRefFull("Yearn v3 USDC vault", "https://yearn.fi/v3/1/0xbe53a109b494e5c9f97b9cd39fe969be68bf6204"),
      sourceRefFull("Yearn docs", "https://docs.yearn.fi/"),
    ],
    notes: [
      "Fresh ERC-4626 reserve telemetry measures Yearn V3 default-queue withdrawable capacity from total idle USDC plus each funded strategy's maxRedeem(vault) value; if the live snapshot is unavailable, the route is left unrated instead of falling back to full NAV.",
    ],
  }),
  "yvusd-yearn": erc4626InstantConfig({
    symbol: "USDC",
    reviewedAt: "2026-12-21",
    feeDescription:
      "Yearn v3 vault withdrawals redeem yvUSD to USDC at the live vault accounting exchange rate with no separate withdrawal fee; realized strategy losses reduce share NAV.",
    docs: [
      sourceRefFull("Yearn yvUSD vault documentation", "https://docs.yearn.fi/getting-started/products/yvaults/yvusd/"),
      sourceRefFull("Sourcify verified VaultV3 v3.0.4 implementation", "https://sourcify.dev/server/v2/contract/1/0xd8063123bba3b480569244ae66bfe72b6c84b00d?fields=all"),
    ],
    notes: [
      "Fresh ERC-4626 reserve telemetry measures Yearn V3 default-queue withdrawable capacity from accounted idle USDC plus debt-capped funded default-queue strategy liquidity; if the live snapshot is unavailable, the route is left unrated instead of falling back to full NAV.",
      "Off-queue cross-chain, leveraged, and fixed-term positions can constrain larger immediate exits; Locked yvUSD is a separate lock wrapper with its own cooldown.",
    ],
  }),
  "sgho-aave": erc4626InstantConfig({
    symbol: "GHO",
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Aave sGHO previewRedeem returns the GHO amount received for redeeming sGHO shares; no separate sGHO redemption fee is documented.",
    docs: [
      sourceRefFull("Aave sGHO guide", "https://aave.com/docs/aave-v3/guides/sgho"),
      sourceRefRouteCapacityAccess(
        "Aave sGHO governance configuration",
        "https://governance.aave.com/t/arfc-sgho-launch-configuration/24346",
      ),
      sourceRef("Aave canonical Savings GHO vault identity (reviewed 2026-10-09)", "https://aave.com/docs/ecosystem/gho/sgho", ["route"]),
    ],
    notes: [
      "This route models the canonical ERC-4626 Savings GHO vault 0xe1753f2e00940cc31213dd92013cf019dfe4ca1d on Ethereum. Aave identifies it separately from legacy Merit-based sGHO and the Umbrella stkGHO safety-module cooldown route; the canonical savings vault has instant GHO withdrawals with no cooldown.",
      "Fresh sGHO telemetry scores the contract's live previewRedeem(totalSupply) output as current direct redemption capacity into GHO; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model.",
    ],
  }),
  "stusds-sky": erc4626InstantConfig({
    symbol: "USDS",
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Sky stUSDS implements ERC-4626 withdraw/redeem to USDS at the chi exchange rate; the published implementation does not apply a separate exit fee.",
    docs: [
      sourceRefFull("Sky stUSDS docs", "https://developers.skyeco.com/protocol/tokens/stusds/"),
      sourceRefRouteCapacity("Sky protocol token routes", "https://developers.sky.money/quick-start/protocol-token-routes/"),
    ],
    notes: [
      "stUSDS is an ERC-4626 risk-capital wrapper over USDS: holders can deposit USDS to receive stUSDS or withdraw USDS with their stUSDS balance.",
      "The wrapper leg exits into USDS; downstream USDS par-exit quality remains governed by Sky's PSM route, while stUSDS holder value can reflect module liquidity and slashing risk.",
      "stUSDS keeps its USDS in the vault while Lockstake borrowers mint fresh USDS, so the vault balance is encumbered first-loss capital: fresh reserve telemetry scores only the contract's unused-funds bound (totalAssets minus LSEV2-SKY-A debt and USDS in auction, the amount StUsds.maxWithdraw permits) as current direct wrapper capacity, and never the idle balance; if that read is unavailable, the route is left unrated.",
    ],
  }),
  "stcusd-cap": erc4626InstantConfig({
    symbol: "cUSD",
    reviewedAt: "2026-05-17",
    feeDescription:
      "stcUSD unstakes to cUSD fee-free at the live vault exchange rate (only accrued-yield/lockedProfit NAV growth, no separate stcUSD wrapper fee); cUSD mint, burn and redeem fees belong to the downstream cUSD leg, not the stcUSD step, and the cUSD redeem fee read on chain is zero.",
    docs: [
      sourceRefFull("Cap stcUSD mechanics", "https://docs.cap.app/protocol-overview/stcusd-mechanics"),
      sourceRefRouteCapacity("Cap cUSD mechanics", "https://docs.cap.app/protocol-overview/cusd-mechanics"),
      sourceRefRouteCapacityFees("Cap vault", "https://docs.cap.app/concepts/vault"),
    ],
    notes: [
      "Fresh ERC-4626 reserve telemetry reads the vault's idle cUSD balance as current direct wrapper capacity; final cUSD par exit inherits Cap's proportional reserve-basket redemption route.",
    ],
  }),
  "sbold-k3-capital": erc4626InstantConfig({
    symbol: "BOLD",
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    // The static documented-bound downgrade is retired: the adapter now reads
    // K3's collateral-health gate (maxCollInBold) each run and self-downgrades
    // to documented-bound whenever the gate is restricted or unreadable, so an
    // observed-open run may resolve live-direct.
    fallback: { basis: "strategy-buffer" },
    feeDescription:
      "K3 docs describe sBOLD entry fees only on deposit and mint; withdraw/redeem burns shares and returns BOLD at the vault exchange rate.",
    docs: [
      sourceRefRouteCapacity("K3 sBOLD introduction", "https://k3-capital.gitbook.io/sbold/introducing-sbold"),
      sourceRefRouteCapacityFees("K3 sBOLD technical details", "https://k3-capital.gitbook.io/sbold/technical-details"),
      sourceRef("K3 sBOLD interactions", "https://k3-capital.gitbook.io/sbold/technical-details/interactions", [
        "route",
        "capacity",
        "access",
        "settlement",
      ]),
    ],
    notes: [
      "sBOLD exits into BOLD through ERC-4626 withdrawal/redeem mechanics; downstream BOLD par exit remains Liquity's collateral-redemption route.",
      "K3 docs note deposit and withdrawal operations can be temporarily restricted when accumulated collateral exposure exceeds configured operational limits.",
      "Fresh ERC-4626 reserve telemetry measures same-run Stability-Pool-withdrawable BOLD from the vault's own calcFragments() liquid-BOLD word (compounded SP deposits) rather than the idle BOLD balance, which sits at ~1 BOLD because sBOLD deploys its BOLD into Liquity V2 Stability Pools; if the live snapshot is unavailable, the route is left unrated instead of using the prior full-supply model. Verified on Ethereum at block 25585860 (2026-07-22): calcFragments() returned boldAmount == totalAssets == about 7.7M BOLD with collInBold 0, while the asset balanceOf(vault) was ~1 BOLD (the dead share); the liquid-BOLD word is the exact value sBOLD._maxWithdraw caps redemptions at.",
      "Live SP-withdrawable capacity resolves at live-direct confidence only when the same run reads collateral value in BOLD within maxCollInBold(); otherwise it drops to documented-bound. The measured liquid BOLD excludes not-yet-swapped collateral gains, and K3 can temporarily restrict withdrawals on collateral-exposure thresholds.",
    ],
  }),
  "ybold-yearn": erc4626InstantConfig({
    symbol: "BOLD",
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription: "Yearn yBOLD docs state yBOLD is always redeemable for underlying BOLD without withdrawal fees or a waiting period.",
    docs: [
      sourceRefFull("Yearn yBOLD vault", "https://yearn.fi/v3/1/0x9f4330700a36b29952869fac9b33f45eedd8a3d8"),
      sourceRefRouteCapacityFees("Yearn yBOLD docs", "https://docs.yearn.fi/getting-started/products/yvaults/yBold"),
      sourceRefRouteCapacityFees("Yearn yBOLD API", "https://ydaemon.yearn.fi/1/vaults/0x9f4330700a36b29952869fac9b33f45eedd8a3d8"),
    ],
    notes: [
      "yBOLD exits into BOLD through ERC-4626 withdrawal/redeem mechanics; downstream BOLD par exit remains Liquity's collateral-redemption route.",
      "The Yearn API currently identifies yBOLD as a tokenized BOLD Stability Pool product and reports zero management and performance fees.",
      "Fresh ERC-4626 reserve telemetry measures Yearn V3 default-queue withdrawable capacity from total idle BOLD plus each funded strategy's maxRedeem(vault) value; if the live snapshot is unavailable, the route is left unrated instead of falling back to full NAV.",
    ],
  }),
  "nusd-neutrl": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "unquantified" },
    accessModel: "permissionless-onchain",
    holderEligibility: "issuer-discretionary",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    reviewedAt: "2026-10-02",
    costModel: fixedFee(
      4900,
      "The September 17 Neutrl redemption programme pays 0.51 USDC per NUSD: redemptionRate() = 510000000000000000 and quoteRedeem(1e18) = 510000 USDC units at Ethereum block 26105308 on 2026-10-02, a measured 4,900 bps discount to the $1 target rather than a separate transaction fee",
    ),
    v9RouteReviewTerms: {
      scoringDisposition: "bounded-terms-gap",
      missingScoringFields: ["capacity"],
      rationale:
        "The programme's USDC payout and fixed rate are verified, but no raw programme capacity bound is established. Its measured 4,900 bps cost yields zero executable capacity within the policy request budget; this is not a zero-reserve claim. The frontend agreement makes funding and issuer-imposed caps discretionary, so raw capacity remains unknown and cannot grant route credit.",
      reviewedAt: "2026-10-02",
      docs: [
        sourceRef(
          "Neutrl redemption programme agreement, Sections III(D) and VI",
          "https://redeem.neutrl.finance/",
          ["route", "access"],
        ),
      ],
    },
    docs: [
      sourceRef(
        "Neutrl September 17 fixed-rate USDC redemption programme announcement",
        "https://x.com/Neutrl/status/2100614848241414280",
        ["route", "fees", "access"],
      ),
      sourceRef(
        "Neutrl NusdRedemption verified contract; pinned Ethereum block 26105308",
        "https://eth.blockscout.com/address/0xb3f07d3392102fc23264a78e2a1a8b6421123828?tab=contract",
        ["route", "fees", "settlement", "access"],
      ),
      sourceRef(
        "Neutrl redemption frontend and holder release agreement",
        "https://redeem.neutrl.finance/",
        ["route", "fees", "settlement", "access"],
      ),
    ],
    notes: [
      "The issuer route is the separate redemption programme at 0xb3f07d3392102fc23264a78e2a1a8b6421123828, not the historical KYC-gated instant/queued par route. NUSD() and USDC() at block 26105308 bind the tracked NUSD token and Ethereum USDC; paused() and isRedeemWhitelistEnforced() both returned false.",
      "The frontend requires the holder's wallet to sign the current onchain acknowledgement and release of claims before redeeming. The agreement requires legal/beneficial ownership, legal capacity and age of majority, excludes sanctioned/restricted persons, and permits issuer refusal, delay, blocking or freezing; permissionless contract access does not imply universal holder eligibility.",
      "Section III(D) makes programme availability contingent on USDC and issuer discretion, including aggregate/per-holder caps. Raw programme capacity remains a bounded-terms gap. The fixed-usd zero represents only executable capacity within the policy cost budget, because the measured payout cost is 4,900 bps; no zero reserves, full-supply obligation or live reserve balance is inferred.",
    ],
  }),
  "yusd-yieldfi": {
    ...erc4626InstantConfig({
      symbol: "USDC",
      fallback: { fallbackRatio: 0.1, confidence: "documented-bound", basis: "strategy-buffer" },
      reviewedAt: "2026-10-02",
      settlementModel: "queued",
      feeDescription:
        "YieldFi yUSD token terms list no redemption fee other than network gas; requests still settle after the documented cooldown/keeper process.",
      docs: [
        sourceRef("YieldFi v2 yUSD pause banner observed 2026-10-02", "https://v2.yield.fi/yusd", ["route"]),
        sourceRef("YieldFi current yUSD page source: product-specific redemption pause", "https://v2.yield.fi/_next/static/chunks/app/(v2)/yusd/page-b0ef0075975349ae.js", ["route", "access"]),
        sourceRefRouteCapacityFees("YieldFi yUSD token terms", "https://docs.yield.fi/legal-documents/token-terms/yusd"),
        sourceRef(
          "YieldFi smart contract interaction",
          "https://docs.yield.fi/technical-docs/smart-contract-interaction",
          ["route", "capacity", "access", "settlement"],
        ),
        sourceRef("YieldFi fees", "https://docs.yield.fi/fees", ["fees"]),
      ],
      notes: [
        "The current issuer-served yUSD page source, retrieved on 2026-10-11, explicitly renders a pause notice for the yusd/vyusd products pending SAGA remediation. The reviewed suspension applies only to this ordinary YieldFi yUSD redemption facility. The Ethereum vault has been paused on chain since 2026-02-02 (block 24366647), and isPaused still returned true at block 26692369 on 2026-12-23. The notice establishes neither a loss amount, bridge-controller incident states nor cessation of independent DEX or independently proven contract-only exits.",
        "The historical yUSD route is an ERC-4626 vault over USDC; redemption burns shares immediately but underlying USDC is delivered through a queued request after the cooldown period. These historical terms and the reserve telemetry below do not reopen the suspended facility.",
        "Because yUSD allocates into delta-neutral and private-credit strategy positions, the reviewed route uses the documented queued route with a conservative 10% strategy-buffer capacity instead of scoring against full supply.",
        "Fresh ERC-4626 reserve telemetry reads the vault's idle USDC balance as the current redeemable bound while the queued request flow still governs settlement; the reviewed 10% strategy-buffer ratio is retained only as fallback when live metadata is unavailable.",
      ],
    }),
    routeStatus: "suspended",
    routeSuspension: {
      routeId: "redemption:yusd-yieldfi:stablecoin-redeem",
      channel: "YieldFi ordinary yUSD native mint and queued redemption facility",
      suspendedAt: "2026-02-02",
      reviewedAt: "2026-10-11",
      reviewer: "Sol curation campaign 2026-10-11 (G43SYUSD)",
      reason:
        "The current issuer-served yUSD page source unconditionally renders the quoted pause notice for the yusd/vyusd product selection. The issuer's legacy V2 directory binds Ethereum yUSD to the tracked 0x19ebd191f7a24ece672ba13a302212b5ef7f35cb deployment. The Ethereum vault was paused on 2026-02-02 at block 24366647 (transaction 0x31db024a3222b213c524a8f90015b37106d14b1d4f827a0ba4920992efbd23d6). This review withdraws only the configured ordinary yUSD redemption facility; it does not establish zero total exit capacity, loss severity, bridge-controller incidents or the state of independent DEX/contract-only alternatives. Generic T+2 token terms do not demonstrate restoration of this product-specific suspended channel.",
      sources: [
        {
          url: "https://v2.yield.fi/_next/static/chunks/app/(v2)/yusd/page-b0ef0075975349ae.js",
          quote: "Mint and Redeem operations for yUSD and vyUSD are paused until we seek remediation from SAGA as per the contractual agreement with them.",
        },
        {
          url: "https://docs.yield.fi/resources/legacy-smart-contract-addresses.md",
          quote: "0x19Ebd191f7A24ECE672ba13A302212b5eF7F35cb",
        },
      ],
    },
  },
  "said-gaib": erc4626InstantConfig({
    symbol: "AID",
    outputAssets: ["aid-gaib"],
    reviewedAt: REVIEWED_REDEMPTION_OUTPUTS_WAVE2_AT,
    settlementModel: "queued",
    outputAssetType: "stable-single",
    feeDescription:
      "sAID queues loss-adjusted AID claims through a liquidity-dependent FIFO path; the verified implementation exposes no separate unstaking-fee deduction",
    docs: [
      sourceRefFull("GAIB sAID docs", "https://docs.gaib.ai/products/gaib-products/staked-ai-dollar-said"),
      sourceRef("GAIB AID docs", "https://docs.gaib.ai/products/gaib-products/ai-dollar-aid", ["route", "access"]),
      sourceRef("Exact sAID queue implementation, retrieved 2026-10-20", "https://eth.blockscout.com/api/v2/smart-contracts/0xe2986b3e5b3e77896ae0509f6740d1106273374d", ["route", "capacity", "settlement"]),
    ],
    notes: [
      "sAID is not a $1-pegged wrapper; this route models the holder-exercisable withdrawal into AID at unstaking NAV, including possible unrealized-loss haircuts.",
      "Final AID redemption into USDC is open to any AID holder not on the deny list, but pays only up to the USDC the AID redeemer holds at that moment, which GAIB refills at its own discretion; DEX liquidity is the other exit. At Ethereum block 26691843 (2026-12-23) that was 56,366.07 USDC, about 0.35% of AID supply.",
      "The verified implementation uses a request-relative cooldown and a separately funded FIFO queue with partial fills; issuer docs describe monthly cohorts. Neither representation establishes an unconditional completion maximum. Idle AID is diagnostic backing, not immediate same-notional executable withdrawal capacity. The async-request reserve declaration withholds that false credit on fresh producer cycles.",
      "Output type corrected 2026-07-19: the withdrawal pays AID (tracked aid-gaib, a $1-target stablecoin) — the previously declared output asset — so the nav placeholder type was replaced with stable-single; the unstaking-NAV conversion-rate and haircut caveats above are unchanged and remain captured by the queued rules-based-nav execution model.",
    ],
  }),
  "zys-zephyr-protocol": defineReviewedStablecoinRedeemConfig(REVIEWED_STABLECOIN_AUDIT_AT, {
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    outputAssets: ["zsd-zephyr-protocol"],
    reviewedAt: REVIEWED_EXIT_CREDIT_AT,
    costModel: fixedFee(
      10,
      "Zephyr's consensus RingCT verification deducts a fixed 0.1% conversion fee from the yield price on every REDEEM_YIELD conversion",
    ),
    docs: [
      sourceRefRouteCapacityAccess("Zephyr integration documentation", "https://zephyrprotocol.com/documentation"),
      sourceRef(
        "Zephyr RingCT conversion-fee source (pinned)",
        "https://github.com/ZephyrProtocol/zephyr/blob/67c5f53b878fef41fb5e74c4382d5b7a2f37fd8a/src/ringct/rctSigs.cpp",
        ["fees"],
      ),
      sourceRef("Zephyr conversions dashboard", "https://zephyrprotocol.com/network/conversions", [
        "route",
        "fees",
        "settlement",
      ]),
      sourceRef("Zephyr emission and yield reserve", "https://zephyrprotocol.com/network/emission", ["capacity"]),
    ],
    notes: [
      "ZYS is a Zephyr yield-share asset rather than a flat $1 token; its protocol conversion pays ZSD at the current ZYS/ZSD share value, so the exact tracked output is zsd-zephyr-protocol.",
      "Final dollar exit inherits the underlying ZSD protocol collateral redemption route.",
      "2026-07-27 primary-source confirmation (Kimi data review): REDEEM_YIELD burns ZYS and pays ZSD at the consensus share price with a 0.1% conversion fee enforced in RingCT verification (pinned v2.3.0 source). Output valuation stays blocked downstream until the zsd-zephyr-protocol peg producer emits peg data.",
      "Fee bound declared 2026-08-12: the pinned source above computes `conversion_fee = yield_coin_price / 1000` in the REDEEM_YIELD branch, a fixed 10 bps deduction enforced by consensus rather than a governance-settable parameter, so the prior undisclosed-fee marker is replaced by a fixed bound.",
    ],
  }),
  "aa-falconx-mev-capital": defineReviewedStablecoinRedeemConfig("2026-12-22", {
    outputAssets: ["usdc-circle"],
    accessModel: "whitelisted-onchain",
    settlementModel: "days",
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    costModel: fixedFee(
      0,
      "Pareto's FalconX vault charges no separate redemption fee on a normal withdrawal; the request deducts the vault's running fees for the waiting cycle (0.2% annual management fee and 0% performance fee at the December 2026 read), which the vault owner can change",
    ),
    docs: [
      sourceRefFull("Pareto live credit vaults", "https://docs.pareto.credit/product/credit-vaults/live-vaults"),
      sourceRefRouteCapacityAccess(
        "Pareto credit vault addresses",
        "https://docs.pareto.credit/developers/addresses/product/credit-vaults",
      ),
      sourceRef("Pareto credit vault fees", "https://docs.pareto.credit/product/credit-vaults/fees", ["fees"]),
    ],
    notes: [
      "Pareto epoch credit vault: allowlisted holders request USDC at vault NAV, directly between lending cycles or through Pareto's queue contract during a cycle; payment follows the next cycle and depends on borrower repayment, not on cash held in the vault.",
    ],
  }),
  "autousd-auto-finance": erc4626InstantConfig({
    symbol: "USDC",
    fallback: { fallbackRatio: 0.05, basis: "strategy-buffer" },
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Auto Finance autopools redeem/withdraw burns autoUSD shares for USDC without a separate exit-fee deduction; streaming and periodic fees are NAV/accounting fees",
    docs: [
      sourceRefFull("Auto Finance autopools overview", "https://docs.auto.finance/auto-pools-protocol/autopools-tl-dr.md"),
      sourceRef(
        "Auto Finance protocol mechanics",
        "https://docs.auto.finance/auto-pools-protocol/protocol-mechanics.md",
        ["route", "capacity", "access", "settlement"],
      ),
      sourceRefRouteCapacityAccess(
        "Auto Finance contract addresses",
        "https://docs.auto.finance/developer-docs/contracts-overview/contract-addresses",
      ),
    ],
    notes: [
      "Fresh ERC-4626 reserve telemetry reads the autopool's idle USDC balance as current direct redemption capacity; the reviewed 5% strategy-buffer ratio is retained only as fallback when live metadata is unavailable.",
    ],
  }),
  "eearn-ember": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    executionModel: "rules-based-nav",
    v9RouteReviewTerms: { settlementModel: "queued" },
    costModel: documentedVariableFee(
      "The request-based eEARN exit charges the admin-set withdrawal-validator fee; previewRedeem conversion equality does not establish that fee. Only fresh admitted validator telemetry quantifies the current charge, with no static zero or permanent 5 bps fallback",
      "formula",
    ),
    reviewedAt: "2026-10-07",
    docs: [
      sourceRef("Ember Earn", "https://trade.bluefin.io/ember/eEARN", ["route", "access"]),
      sourceRef(
        "Ethereum eEARN request-based vault",
        "https://etherscan.io/address/0x9be9294722f8aad37b11a9792be2c782182cafa2#code",
        ["route", "access", "settlement"],
      ),
      sourceRef("Ember withdrawal validator (fee reviewed at Ethereum block 26142848 on 2026-10-07)", "https://etherscan.io/address/0x4c735b0989f1a7464991bcca9f0e8c661ba54465#readProxyContract", ["route", "fees"]),
    ],
    notes: [
      "The holder path submits a request to an operator-processed queue. The reviewed route therefore publishes queued settlement; no positive capacity is eligible for the shared 300-second horizon without a bounded completion path.",
      "Fresh specialized telemetry pins the vault, validator, protocol-config proxies and implementations, reads pause/queue state and the current admin-configurable fee, and keeps idle USDC diagnostic-only. Identity or state-read drift fails closed with no static capacity fallback.",
      "Fee reviewed 2026-10-07: withdrawalFee(vault) measured 5 bps at Ethereum block 26142848. That historical reading is not a permanent schedule; stale, failed or inadmissible live fee evidence leaves the fee unquantified. Standard ERC-4626 redeem/withdraw are disabled and preview conversion is not the validator's charged fee.",
      "Holders can also swap eEARN for USDC in one transaction through Ember AtomicLiquidity on Ethereum (0xb6DF89360A0BFcebde4392429E0c88D793ab676d, swapEmberShares). It is open to any non-blacklisted holder while its withdrawal allow-lists are empty. The base fee is 20 bps and rises with utilization. A further 10% is held back, and the operator later decides how much of it to release. Swaps start at 100 USDC and are limited by the module's own liquidity, about 192,000 USDC before fee and holdback on 2026-12-22. This is not capacity for the whole supply and is not counted in the queued route.",
    ],
  }),
  "scusd-rings": defineStablecoinRedeemConfig({
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.93, confidence: "documented-bound", basis: "hot-buffer" },
    costModel: fixedFee(0, "Direct Teller redemption pays the Accountant exchange rate with no redemption fee or cooldown"),
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("LayerZeroTeller on Ethereum (bulkWithdraw)", "https://etherscan.io/address/0x358cfacf00d0b4634849821bb3d1965b472c776a#code", ["route", "access", "fees", "settlement"]),
      sourceRef("scUSD BoringVault on Ethereum", "https://etherscan.io/address/0xd3dce716f3ef535c5ff8d041c1a41c3bd89b97ae", ["capacity"]),
      sourceRef("scUSD BoringVault on Sonic", "https://sonicscan.org/address/0xd3dce716f3ef535c5ff8d041c1a41c3bd89b97ae", ["capacity"]),
    ],
    notes: [
      "Any holder redeems scUSD 1:1 at the Accountant rate in one transaction through Teller bulkWithdraw (public on both chains since 2026-04-14), limited by the USDC held in that chain's BoringVault. The on-chain withdraw queue accepts no new requests.",
      "At the end of December 22, 2026 the vaults held 328,387.73 USDC against 328,354.92 scUSD across Sonic and Ethereum. Sonic alone held 305,618.10 USDC against 327,017.02 scUSD, so the last holders there may need to bridge to Ethereum. Capacity is therefore set to the Sonic vault balance, 93% of total supply. The vault manager can redeploy this USDC, so it is a current balance and not a guaranteed buffer.",
    ],
  }),
  "usdu-unitas": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    settlementModel: "same-day",
    executionModel: "rules-based-nav",
    outputAssets: ["usdt-tether"],
    capacityModel: { kind: "unquantified" },
    costModel: {
      ...documentedVariableFee(
        "Unitas docs list 0 to 0.5% for collateral redemption depending on chain and campaign; the payout amount is set in each signed order, and a sampled December 2026 redemption paid 1:1",
        "documented-variable",
      ),
      feeBpsMin: 0,
      feeBpsMax: 50,
    },
    reviewedAt: "2026-12-22",
    docs: [
      sourceRefRouteCapacityAccess("Unitas minting USDu", "https://docs.unitas.so/solution-design/minting-usdu"),
      sourceRef("Unitas overview", "https://docs.unitas.so/", ["route", "fees"]),
      sourceRef("Unitas off-exchange settlement", "https://docs.unitas.so/off-exchange-settlement", ["settlement"]),
      sourceRef("Unitas terms of service", "https://docs.unitas.so/resources/terms-of-service", ["route"]),
      sourceRefRouteCapacity("Unitas delta-neutral stability", "https://docs.unitas.so/solution-overview/delta-neutral-stability"),
    ],
    notes: [
      "An issuer-operated role submits each redemption. The contract burns USDu and transfers one stablecoin in the same transaction, with no request or claim queue: USDT on BNB Smart Chain, where about 90% of supply sits, and USDC on Solana.",
      "Current terms describe pro-rata underlying collateral subject to protocol rules and throttles without a complete payout-identity commitment.",
    ],
  }),
  "trusd-tori": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    holderEligibility: "issuer-discretionary",
    outputAssetType: "stable-single",
    unresolvedOutputAssetKeys: ["usdc-circle", "usdt-tether", "ausd-agora"],
    unresolvedOutputDisposition: "reviewed-external",
    capacityModel: { kind: "unquantified" },
    executionModel: "rules-based-nav",
    costModel: fixedFee(10, "Tori documents a 0.1% fee on direct trUSD minting and redemption"),
    routeExitCorrelation: "same-protocol-liquidity",
    reviewedAt: "2026-12-22",
    docs: [
      sourceRef("Institutional access and direct mint/redeem", "https://docs.tori.finance/resources/institutional", [
        "route",
        "access",
        "fees",
      ]),
      sourceRef("trUSD product", "https://docs.tori.finance/products/trusd", ["route", "access", "fees"]),
      sourceRef("trUSD FAQ", "https://docs.tori.finance/faq/trusd", ["route", "access", "fees", "settlement"]),
      sourceRef("Official contracts", "https://docs.tori.finance/resources/contracts", ["route", "access"]),
      sourceRef("Risk disclosures", "https://docs.tori.finance/resources/risks", ["capacity", "route"]),
    ],
    notes: [
      "The modeled primary rail is direct trUSD redemption by KYC/AML and risk-verified participants using whitelisted wallets, paying USDC, USDT or AUSD at NAV/market rate.",
      "The historical 2026-08-13 10% strategy-buffer heuristic is withdrawn after source re-review 2026-10-20: the cited sources publish no funded exact-request capacity. USDC, USDT or AUSD is selected per signed order, not a measured basket; output-bound observations must preserve that branch identity and the shared protocol resource. The original review start and prior pins remain.",
      "Unverified users' market swaps are secondary liquidity and are excluded from the redemption backstop.",
    ],
  }),
  "jpyt-dephaser": defineReviewedStablecoinRedeemConfig("2026-10-10", {
    outputAssetType: "stable-basket",
    outputAssets: ["usdt-tether", "usdc-circle"],
    settlementModel: "days",
    executionModel: "rules-based-nav",
    costModel: fixedFee(
      0,
      "The pinned Optimism UsdtDepositManager and Base UsdcDepositManager withdrawal paths deduct no local protocol redemption fee: protocolFeeBps applies only to deposits. Gas, integer rounding and the average Lock-In Exchange Rate versus current JPY/USD remain separate costs or output-valuation constraints; both managers are upgradeable.",
    ),
    routeStatus: "open",
    routeExitCorrelation: "same-protocol-liquidity",
    docs: [
      sourceRef("DePhaser overview", "https://docs.dephaser.com/", ["route", "access"]),
      sourceRef("DePhaser money flow", "https://docs.dephaser.com/how-it-works/money-flow/", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef("DePhaser reliable yen stablecoin", "https://docs.dephaser.com/how-it-works/reliable-yen-stablecoin", [
        "route",
      ]),
      sourceRef("DePhaser Terms of Service", "https://docs.dephaser.com/policy/terms-of-service", [
        "route",
        "fees",
        "access",
        "settlement",
      ]),
      sourceRef("DePhaser DEX and redemption timing", "https://docs.dephaser.com/how-it-works/dex", ["settlement"]),
      sourceRef("DePhaser contracts repository", "https://github.com/0xDephaser/contracts", [
        "route",
        "access",
        "fees",
        "settlement",
      ]),
      sourceRef("Optimism public RPC", "https://optimism-rpc.publicnode.com", ["capacity", "route"]),
      sourceRef("Base public RPC", "https://base-rpc.publicnode.com", ["capacity", "route"]),
      sourceRef("Verified Optimism UsdtDepositManager withdrawal implementation", "https://optimism.blockscout.com/api/v2/smart-contracts/0xb46aaeeb63aa3c41728f348e06d8c4db7c5ee9f5", ["route", "fees"]),
      sourceRef("Verified Base UsdcDepositManager withdrawal implementation", "https://base.blockscout.com/api/v2/smart-contracts/0xf3b4eaaa9660143712fa3b3ebf5f460e3e8ea2cb", ["route", "fees"]),
      sourceRef("Pinned Optimism manager implementation binding", "https://api-optimism-mainnet-archive.n.dwellir.com", ["route", "fees"]),
      sourceRef("Pinned Base manager implementation binding", "https://api-base-mainnet-archive.n.dwellir.com", ["route", "fees"]),
      sourceRef("DePhaser two-step redemption instructions", "https://docs.dephaser.com/operation/redeem-usdt-usdc.md", ["route", "settlement"]),
    ],
    notes: [
      "Redemption burns JPYT and unlocks USDT on Optimism or USDC on Base after the security cooldown; the reviewed route has no published reserve-capacity ceiling beyond deposit-manager/Aave liquidity.",
      "Execution is rules-based NAV: redemption pays the average Lock-In Exchange Rate, not spot JPY/USD par, so redemption value can deviate from current peg value because of the locked FX basis.",
      "Fee evidence observed 2026-10-10T23:35:59Z by Sol curation campaign 2026-10-11 (L64ISC): Optimism block 157978304 (2026-10-09T14:16:25Z), proxy 0x77c1e40f5e7bb19c34d81f986fb13fe655f23cd9, EIP-1967 implementation 0xb46aaeeb63aa3c41728f348e06d8c4db7c5ee9f5; Base block 52383016 (2026-10-09T14:16:19Z), proxy 0x0eab9d66adb8527cd7c0e7e7c1782580431ec276, implementation 0xf3b4eaaa9660143712fa3b3ebf5f460e3e8ea2cb. Both pinned implementation runtimes exactly match their verified deployed source; each proxy's jpyToken storage binds the reviewed JPYT deployment.",
      "Both _requestWithdrawal functions compute the stored tokenAmount from the average rate and withdraw that amount from Aave; executeWithdrawal transfers the same tokenAmount without invoking _applyProtocolFee. The operator-set protocolFeeBps is used by _deposit/getDepositRate, not either holder withdrawal step. This establishes zero additional local redemption fee under the reviewed implementations, not a perpetual fee covenant or zero all-in USD exit cost.",
      "The issuer's current redemption instructions describe a typical few-minute request/convert flow without a guaranteed maximum. The days bucket is unchanged; the existing settlement C classification remains open because a block cooldown and available Aave liquidity do not establish a hard elapsed-time completion SLA.",
    ],
  }),
  "suiusde-sui": defineStablecoinRedeemConfig({
    accessModel: "whitelisted-onchain",
    outputAssets: ["usdc-circle"],
    capacityModel: { kind: "supply-ratio", ratio: 0.0146, confidence: "heuristic", basis: "strategy-buffer" },
    costModel: {
      ...documentedVariableFee(
        "On-chain CollateralConfig.default_fee for USDC is currently 10 bps (0.10%) and all 12 benefactors have no overrides at Sui checkpoint 348506669; deployed Move package constants::max_fee_bps() enforces a hard 100 bps (1.00%) ceiling across both default and per-benefactor fees.",
        "documented-variable",
      ),
      feeBpsMin: 0,
      feeBpsMax: 100,
    },
    v9RouteCostTerms: {
      feeBpsMin: 0,
      feeBpsMax: 100,
      publishedFeeSchedule: {
        reviewedAt: "2026-11-23",
        reviewer: "Pharos 2026-11-23 night run (EXIT lane, exit-0)",
        docs: [
          sourceRef(
            "suiUSDe Sui mainnet package 0xb81bd7d3d18ed48c31286ac66c2dc7f301a8b57227130de0dbddd5f7aa3a0ccc (constants::max_fee_bps and collateral_fee::validate) and Treasury/CollateralConfig at checkpoint 348506669",
            "https://graphql.mainnet.sui.io/graphql",
            ["route", "fees", "capacity"],
          ),
          sourceRef(
            "suiUSDe SDK CollateralFee and BenefactorManager types",
            "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/generated/suiusde/collateral_fee.ts",
            ["fees"],
          ),
        ],
        rationale:
          "Deployed Sui Move package 0xb81bd7d3d18ed48c31286ac66c2dc7f301a8b57227130de0dbddd5f7aa3a0ccc hard-caps both mint and redeem fees via constants::max_fee_bps() = 100 bps (1.00%), enforced by collateral_fee::validate on both set_collateral_default_fees and set_benefactor_redeem_fee. At pinned Sui checkpoint 348506669 (2026-11-23T23:20:02Z), sole collateral USDC has default_fee.redeem = 10 bps and all 12 benefactors have empty per-benefactor collateral_fees overrides. The conservative 100 bps protocol ceiling bounds all-benefactor redemption fees under the deployed package; package UpgradeCap governance and Sui gas remain separate.",
      },
    },
    holderEligibility: "whitelisted-primary",
    routeExitCorrelation: "wrapper-to-parent-dependency",
    reviewedAt: "2026-11-23",
    docs: [
      sourceRef("Sui/Ethena suiUSDe announcement", "https://www.sui.io/blog/suig-ethena-suiusde-stablecoin", [
        "route",
        "access",
      ]),
      sourceRef("SuiUSDe SDK README", "https://github.com/ethena-labs/suiusde-sdk", ["route", "access", "settlement"]),
      sourceRef("SDK redemption transaction builder", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/redeem.ts", [
        "route",
        "settlement",
      ]),
      sourceRef("SDK role-gated action surface", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/suiusde.ts", [
        "route",
        "access",
        "settlement",
      ]),
      sourceRef("SDK config and pause state", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/generated/suiusde/config.ts", [
        "capacity",
        "access",
      ]),
      sourceRef("SDK redemption limiter", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/generated/suiusde/limiter.ts", [
        "capacity",
        "access",
      ]),
      sourceRef("SDK collateral query", "https://raw.githubusercontent.com/ethena-labs/suiusde-sdk/main/src/suiusde.ts", [
        "capacity",
        "fees",
      ]),
    ],
    notes: [
      "The modeled route is suiUSDe's own role-gated Sui redemption into USDC, not a generic bridge to parent USDe; the SDK builds the redemption and USDC transfer in one transaction.",
      "The 1.46% ratio follows the Treasury redeem balance and does not treat suiUSDe's delta-neutral reserve stack as immediately redeemable; enablement, pause state, global/collateral/benefactor limits, and current redeem balance remain operational controls outside this static bound. Atomic redemption pays only from the Treasury redeem balance, which held 156,809 USDC (about 1.5% of supply) at Sui checkpoint 358880086; larger redemptions need that balance to be replenished first.",
    ],
  }),
  ...defineConfigFamily(
    [
      {
        id: "tmxn-tenbin",
        controllerAddress: "0xb5ebdec6da02119dd7beb4782c181261f8bfecc2",
        vaultAddress: "0x43e3f5e27422c3a938269368eb7c3a3b545bb6ca",
        symbol: "tMXN",
        blockRedeemLimit: "300,000,000 tMXN",
        vaultUsdcObserved: "451,180.52 USDC",
      },
      {
        id: "tbrl-tenbin",
        controllerAddress: "0x0ef47cc8e244dbc8628fdeffd4ee4dd747d14081",
        vaultAddress: "0xe275a69b93a5745e1560ee82d033205d323bfad9",
        symbol: "tBRL",
        blockRedeemLimit: "50,000,000 tBRL",
        vaultUsdcObserved: "355,144.70 USDC",
      },
    ],
    ({ id: _id, controllerAddress, vaultAddress, symbol, blockRedeemLimit, vaultUsdcObserved }) => {
      const docs = [
        sourceRef("Tenbin: Minting and Redemption", "https://docs.tenbinlabs.xyz/solution-overview/minting-and-redemption.md", [
          "route",
          "access",
          "settlement",
        ]),
        sourceRef("Tenbin: Protocol Pricing", "https://docs.tenbinlabs.xyz/solution-overview/minting-and-redemption/protocol-pricing.md", [
          "fees",
        ]),
        sourceRef("Tenbin: Conditional Market Adjustment Fee", "https://docs.tenbinlabs.xyz/hedging-and-risk/peg-mechanism/conditional-market-adjustment-fee.md", [
          "fees",
        ]),
        sourceRef("Tenbin: Collateral Management", "https://docs.tenbinlabs.xyz/hedging-and-risk/collateral-management.md", [
          "capacity",
          "settlement",
        ]),
        sourceRef("Tenbin: Cosigned vs Standard Orders", "https://docs.tenbinlabs.xyz/solution-overview/minting-and-redemption/cosigned-vs-standard-orders.md", [
          "route",
          "fees",
          "settlement",
        ]),
        sourceRef("Tenbin Foundation Terms of Use (updated July 13, 2026)", "https://tenbinlabs.xyz/terms-of-use", [
          "route",
          "access",
          "fees",
          "settlement",
        ]),
        sourceRef(`Tenbin ${symbol} Controller verified source (block 26505955)`, `https://eth.blockscout.com/api/v2/smart-contracts/${controllerAddress}`, [
          "route",
          "access",
          "capacity",
          "settlement",
        ]),
      ];
      return defineStablecoinRedeemConfig({
        reviewedAt: "2026-11-27",
        accessModel: "whitelisted-onchain",
        holderEligibility: "whitelisted-primary",
        executionModel: "rules-based-nav",
        settlementModel: "queued",
        outputAssets: ["usdc-circle"],
        capacityModel: { kind: "unquantified" },
        costModel: documentedVariableFee(
          "Tenbin charges no fixed default redemption fee under normal market conditions, but passes through gas, FCM/NFA commissions, and hedge-unwind execution costs, plus a volatility spread on cosigned user-executed orders and a Conditional Market Adjustment Fee when hedge carry diverges.",
          "formula",
        ),
        v9RouteReviewTerms: {
          scoringDisposition: "bounded-terms-gap",
          missingScoringFields: ["capacity", "cost", "settlement"],
          rationale: `KYC-approved signers submit EIP-712 orders that settle on-chain through Controller ${controllerAddress} only after discretionary cosigning by Tenbin's backend HSM key, burning ${symbol} for USDC. Executable capacity depends on live CollateralManager/Morpho V2 vault liquidity (${vaultAddress}, ${vaultUsdcObserved} at block 26505955) and off-chain hedge unwind capacity, backend approval timing is not bounded on-chain, and pass-through execution costs and conditional adjustment fees are not bounded statically.`,
          reviewedAt: "2026-11-27",
          docs,
        },
        docs,
        notes: [
          `Verified Ethereum block 26505955 (2026-11-27T10:30:47Z): Controller ${controllerAddress} had pauseStatus=0, blockRedeemLimit=${blockRedeemLimit}, and CollateralManager idle USDC=0 with ${vaultUsdcObserved} in Morpho V2 Vault ${vaultAddress} (curated withdrawals can bundle atomically via MultiCall).`,
          "Redemptions are restricted to KYC/KYB-approved non-U.S. Eligible Investors with approved signers and recipients, require discretionary backend HSM order approval before the atomic on-chain settlement leg (classified as queued because approval timing is unbounded on-chain), and settle in USDC rather than local fiat currency.",
          "Executable capacity remains unquantified because no live redemption-capacity adapter measures withdrawable Morpho vault liquidity or off-chain Ripple Prime/FCM margin availability.",
        ],
      });
    },
  ),
  "usdhl-felix": defineStablecoinRedeemConfig({
    outputAssets: ["m-m0"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["m-m0"],
    },
    reviewedAt: "2026-11-27",
    totalScoreCap: 70,
    costModel: fixedFee(
      0,
      "Zero protocol fee to unwrap USDhl 1:1 into M0 M directly on HyperEVM (gas only).",
    ),
    docs: [
      sourceRef("USDhl architecture documentation", "https://usefelix.gitbook.io/usdhl/usdhl-architecture", [
        "route",
        "capacity",
        "settlement",
      ]),
      sourceRef(
        "Verified USDHL MExtension source on HyperEVMScan",
        "https://hyperevmscan.io/address/0xdb170bfe627a39145147e6ff9b258bdb59e6b4e8#code",
        ["route", "access", "fees", "settlement"],
      ),
      sourceRef("Felix USDhl sunsetting documentation", "https://usefelix.gitbook.io/usdhl/sunsetting-usdhl", [
        "access",
      ]),
    ],
    notes: [
      "Verified USDHL/MExtension unwrap() burns USDhl and transfers canonical M0 M 1:1 with zero fee on HyperEVM for any non-blacklisted holder.",
      "Live m0-wrapper-underlying telemetry verifies M.balanceOf(USDhl) >= USDhl.totalSupply() (100.08% at review). Final fiat liquidity inherits parent m-m0 constraints, and Felix has placed USDhl in sunset maintenance mode.",
    ],
  }),
  "iusd-initia": (() => {
    const docs = [
      sourceRef("Zellic iUSD Vault audit (March 2026)", "https://github.com/initia-labs/audits/blob/main/zellic_initia_iusd_vault_mar_04_2026.pdf", ["route", "access", "fees", "settlement"]),
      sourceRef("Deployed Initia vault Move ABI", "https://rest.initia.xyz/initia/move/v1/accounts/0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6/modules/vault", ["route", "fees"]),
      sourceRef("Initia Skip Move adaptor", "https://github.com/initia-labs/skipapi-move-integration", ["route"]),
      sourceRef("Initia block 24024871 (vault backing pin)", "https://rpc.initia.xyz/block?height=24024871", ["route"]),
      sourceRef("Initia vault transaction index (burn E3AD48309EBA2C5AAD0982DD937B7D621757E73E5254A82E7E780F9455F400D4)", "https://indexer.initia.xyz/indexer/tx/v1/txs/by_account/0x2981d7952151389d3820c4d4e2602e6ce4e8df7c2675ef88626efa110fa20aa6", ["route", "access", "settlement"]),
    ];
    return defineStablecoinRedeemConfig({
      reviewedAt: "2026-12-02",
      accessModel: "permissionless-onchain",
      settlementModel: "atomic",
      executionModel: "deterministic-onchain",
      outputAssetType: "stable-single",
      outputAssets: ["usdc-circle"],
      routeExitCorrelation: "wrapper-to-parent-dependency",
      capacityModel: { kind: "unquantified" },
      routeStatus: "suspended",
      routeSuspension: {
        routeId: "redemption:iusd-initia:stablecoin-redeem",
        channel: "iUSD vault burn into USDC.inj",
        suspendedAt: "2026-12-16",
        reviewedAt: "2026-12-23",
        reviewer: "Pharos Initia halt review",
        reason: "Initia halted on December 16, 2026 at block 24692814, so no redemption can execute. At that block the vault held 590 USDC.inj against 1,449,615 iUSD, about 0.04% of supply.",
        sources: [{
          url: "https://rpc.initia.xyz/status",
          quote: "\"latest_block_height\":\"24692814\"",
        }],
      },
      costModel: fixedFee(0, "iUSD vault::burn takes no protocol fee parameter (gas only); IBC egress of USDC.inj to Injective/Circle is a separate hop."),
      v9RouteReviewTerms: {
        settlementModel: "atomic",
        settlementDelaySec: 0,
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["capacity"],
        rationale:
          "Zellic's March 2026 audit confirms any iUSD holder can call burn to receive the requested registered base token. Successful burns from non-multisig sender init1969h868lqudyplqfstjgh9rg5unejcwdlz46ag at heights 23928868, 23927131, 23925840, and 23749251 establish permissionless atomic 1:1 settlement into registered USDC.inj. At Initia block 24024871 on November 28, 2026, the USDC.inj vault balance matched iUSD bank supply. The COMPATIBLE-upgradeable deployed Move module adds migration entrypoints absent from the audited source, and the source repository returns 404. USDC.inj is an IBC voucher with a 2.060464 USDC escrow discrepancy at the November 28 pin. The October 23 unbacked-mint incident remains open. Executable capacity remains unquantified pending an executable observer.",
        reviewedAt: "2026-12-02",
        docs,
      },
      docs,
      notes: [
        "Zellic's medium finding covers 1:1 burns across multiple registered base tokens. At the 2026-11-28 pin, legacy AUSD0 had max_balance = 0 and a zero vault balance.",
        "The active root-claim incident initia-iusd-2026-10-23-script-cache-unbacked-mint remains open. This route review does not change that incident.",
      ],
    });
  })(),
  "siusd-infinifi": defineStablecoinRedeemConfig({
    reviewedAt: "2026-11-27",
    accessModel: "permissionless-onchain",
    settlementModel: "atomic",
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    outputAssets: ["iusd-infinifi"],
    routeExitCorrelation: "wrapper-to-parent-dependency",
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["iusd-infinifi"],
    },
    costModel: fixedFee(
      0,
      "InfiniFiGatewayV4.unstake() redeems siUSD into canonical iUSD at the vault exchange rate with zero wrapper exit fee; direct StakedToken.redeem() reverts StakedTokenNotAvailable outside the gateway, and exits halt while paused or when YieldSharing.unaccruedYield() is negative.",
    ),
    v9RouteReviewTerms: {
      settlementModel: "atomic",
      settlementDelaySec: 0,
      reviewedAt: "2026-11-27",
      docs: [
        sourceRef("infiniFi StakedToken documentation", "https://docs.infinifi.xyz/dev-docs/tokens/staked-token", ["route", "access", "settlement"]),
        sourceRef("Verified StakedToken (siUSD) source", "https://eth.blockscout.com/api/v2/smart-contracts/0xdbdc1ef57537e34680b898e1febd3d68c7389bcb", ["route", "capacity", "fees", "settlement"]),
        sourceRef("Verified InfiniFiGatewayV4 unstake source", "https://eth.blockscout.com/api/v2/smart-contracts/0x750136ac021a7149f0ee38141d0ba920cca1fc5d", ["route", "access", "fees", "settlement"]),
        sourceRef("Verified YieldSharingV3 loss and gate implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x0d5dbf208a9a7540018d204a9a0ad08a091407e5", ["capacity", "settlement"]),
      ],
    },
    docs: [
      sourceRef("infiniFi StakedToken documentation", "https://docs.infinifi.xyz/dev-docs/tokens/staked-token", ["route", "access", "settlement"]),
      sourceRef("Verified StakedToken (siUSD) source", "https://eth.blockscout.com/api/v2/smart-contracts/0xdbdc1ef57537e34680b898e1febd3d68c7389bcb", ["route", "capacity", "fees", "settlement"]),
      sourceRef("Verified InfiniFiGatewayV4 unstake source", "https://eth.blockscout.com/api/v2/smart-contracts/0x750136ac021a7149f0ee38141d0ba920cca1fc5d", ["route", "access", "fees", "settlement"]),
      sourceRef("Verified YieldSharingV3 loss and gate implementation", "https://eth.blockscout.com/api/v2/smart-contracts/0x0d5dbf208a9a7540018d204a9a0ad08a091407e5", ["capacity", "settlement"]),
      sourceRef("infiniFi risk disclosures", "https://docs.infinifi.xyz/risk-disclosures", ["capacity", "settlement"]),
    ],
    notes: [
      "Ordinary holders exit atomically via InfiniFiGatewayV4.unstake() (0x3f04b65ddbd87f9ce0a2e7eb24d80e7fb87625b5). Same-block reserve evidence binds capacity to idle canonical iUSD as a share of convertible backing and checks both pause flags and the current YieldSharing loss gate.",
      "Onward conversion from iUSD to USDC depends on the parent iusd-infinifi buffer and queue-redeem route. siUSD principal is slashable via applyLosses() after liUSD.",
    ],
  }),
  "bread-bread-coop": defineStablecoinRedeemConfig({
    reviewedAt: "2026-11-27",
    accessModel: "permissionless-onchain",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssetType: "stable-single",
    outputAssets: ["xdai-gnosis"],
    capacityModel: {
      kind: "reserve-sync-metadata",
      requiredOutputAssetKeys: ["xdai-gnosis"],
    },
    costModel: fixedFee(
      0,
      "Verified Bread.sol burn(amount, receiver) withdraws WXDAI from the Gnosis Savings xDAI ERC-4626 vault and unwraps to native xDAI 1:1 atomically with zero protocol fee.",
    ),
    docs: [
      sourceRefFull("Sourcify exact-match verified Bread implementation (Gnosis)", "https://repo.sourcify.dev/100/0x3146b62466b76642127b9f4fe34fa7cd9968bf96"),
      sourceRef("Gnosis Chain BREAD proxy contract", "https://gnosisscan.io/address/0xa555d5344f6fb6c65da19e403cb4c1ec4a1a5ee3", ["route", "access", "capacity"]),
      sourceRef("Gnosis Chain Savings xDAI vault contract", "https://gnosisscan.io/address/0xaf204776c7245bf4147c2612bf6e5972ee483701", ["capacity", "settlement"]),
      sourceRef("Bread Cooperative Solidarity Fund", "https://fund.bread.coop/", ["route", "fees", "access"]),
    ],
    notes: [
      "Permissionless 1:1 atomic burn() on Gnosis Chain backed by live Savings xDAI maxWithdraw(BREAD) escrow telemetry (100.19% collateralized at block 49496158); surplus yield above totalSupply goes to Bread Cooperative YieldDistributor.",
      "Output is native Gnosis xDAI; downstream xDAI-to-Ethereum bridge settlement remains governed by parent xdai-gnosis.",
    ],
  }),
};

const FINALIZED_STABLECOIN_REDEEM_BACKSTOP_REGISTRY = finalizeBackstopRegistry(
  defineRecordEntries(RAW_STABLECOIN_REDEEM_BACKSTOP_CONFIGS, { sourceFilePath: SOURCE_FILE_PATH }),
  [
    { stablecoinIds: ["usd0-usual"] },
    { stablecoinIds: ["yousd-yield-optimizer"], reviewedAt: REVIEWED_REMEDIATION_AT },
    {
      stablecoinIds: ["pusd-polymarket", "susd-solayer", "xdai-gnosis"],
      reviewedAt: REVIEWED_MAY_BATCH_AT,
    },
  ],
);

export const STABLECOIN_REDEEM_BACKSTOP_ENTRIES = FINALIZED_STABLECOIN_REDEEM_BACKSTOP_REGISTRY.entries;
