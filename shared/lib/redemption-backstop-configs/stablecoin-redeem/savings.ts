import { defineConfigFamily } from "../factory";
import {
  documentedVariableFee,
  fixedFee,
  type RedemptionBackstopConfig,
  sourceRef,
  sourceRefFull,
  sourceRefRouteCapacity,
  sourceRefRouteCapacityAccess,
  sourceRefRouteCapacityFees,
} from "../shared";
import {
  REVIEWED_EXIT_CREDIT_AT,
  REVIEWED_STABLECOIN_AUDIT_AT,
  REVIEWED_WRAPPER_WAVE_AT,
  REVIEWED_SUSN_WITHDRAWAL_RAIL_AT,
  REVIEWED_YIELD_COVERAGE_WAVE_AT,
} from "../review-dates";
import {
  defineStablecoinRedeemConfig,
  erc4626InstantConfig,
  gauntletMorphoConfig,
  steakhousePrimeInstantConfig,
} from "./shared";

const RESERVOIR_REDEEM_CONFIGS = defineConfigFamily(
  [
    {
      id: "wsrusd-reservoir",
      reviewedAt: "2026-10-09",
      holderEligibility: "any-holder" as const,
      executionModel: "rules-based-nav" as const,
      costModel: documentedVariableFee(
        "The vault converts wsrUSD to rUSD, which holders can then swap for USDC. The payout depends on the current conversion rate and rounding. The separate srUSD withdrawal fee does not apply.",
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
    },
    {
      id: "srusd-reservoir",
      reviewedAt: "2026-10-10",
      holderEligibility: "any-holder" as const,
      executionModel: "rules-based-nav" as const,
      costModel: documentedVariableFee(
        "The cost of converting srUSD to rUSD depends on the current vault rate and the withdrawal fee set by governance, which must stay below 100%. Converting rUSD to USDC through the peg stability module is 1:1 with no fee.",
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

export const SAVINGS_WRAPPER_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "wsrusd-reservoir": RESERVOIR_REDEEM_CONFIGS["wsrusd-reservoir"]!,
  "susds-sky": erc4626InstantConfig({
    reviewedAt: "2026-05-17",
    feeDescription: "Sky docs describe sUSDS vault deposits and withdrawals with no fee",
    docs: [
      sourceRefRouteCapacityFees("Sky sUSDS docs", "https://developers.sky.money/core-protocol/susds/"),
      sourceRefRouteCapacity("Sky protocol token routes", "https://developers.sky.money/quick-start/protocol-token-routes/"),
    ],
  }),
  "sdai-sky": erc4626InstantConfig({
    reviewedAt: "2026-05-17",
    feeDescription: "Spark documents withdrawals from savings vaults without slippage or platform fees",
    docs: [
      sourceRef("Spark website", "https://spark.fi/", ["route", "fees"]),
      sourceRefRouteCapacity("Spark docs portal", "https://docs.spark.fi/"),
    ],
  }),
  "susde-ethena": erc4626InstantConfig({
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
  }),
  "sdola-inverse-finance": erc4626InstantConfig({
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
  }),
  "sfrxusd-frax": defineStablecoinRedeemConfig({
    outputAssets: ["frxusd-frax"],
    capacityModel: { kind: "reserve-sync-metadata", basis: "live-direct-telemetry" },
    settlementModel: "queued",
    executionModel: "rules-based-nav",
    costModel: documentedVariableFee(
      "Unstaking from Ethereum incurs variable LayerZero messaging fees in both directions, plus the Fraxtal MintRedeemer fee and Ethereum gas. The total depends on the current quote.",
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
  }),
  "scrvusd-curve": erc4626InstantConfig({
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
  }),
  "cusdo-openeden": erc4626InstantConfig({
    reviewedAt: REVIEWED_WRAPPER_WAVE_AT,
    feeDescription:
      "Converting cUSDO to USDO uses the vault's current rate. OpenEden's separate redemption fee applies only when USDO is redeemed.",
    docs: [
      sourceRefRouteCapacity("OpenEden cUSDO token docs", "https://docs.openeden.com/usdo/cusdo-token"),
      sourceRef("OpenEden integration guide", "https://docs.openeden.com/usdo/developers/integration-guide", ["route"]),
    ],
  }),
};

export const SAVINGS_VAULT_CONFIGS: Record<string, RedemptionBackstopConfig> = {
  "susdd-tron-dao-reserve": erc4626InstantConfig({
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    feeDescription: "The immutable SavingsUsdd withdrawal implementation deducts no local protocol fee; issuer terms describe no lock-up. Gas, rounding and downstream USDD exit costs remain separate.",
    docs: [
      sourceRefFull("USDD sUSDD mechanism", "https://docs.usdd.io/system-architecture/susdd-mechanism.md"),
      sourceRefFull("Verified immutable SavingsUsdd withdrawal source", "https://eth.blockscout.com/api/v2/smart-contracts/0xc5d6a7b61d18afa11435a889557b068bb9f29930"),
      sourceRef("USDD savings guide", "https://docs.usdd.io/user-guide/usdd-savings", ["route"]),
    ],
  }),
  "rusd-reservoir": RESERVOIR_REDEEM_CONFIGS["rusd-reservoir"]!,
  "srusd-reservoir": RESERVOIR_REDEEM_CONFIGS["srusd-reservoir"]!,
  "steakusdc-steakhouse": steakhousePrimeInstantConfig("USDC"),
  "steakusdt-steakhouse": steakhousePrimeInstantConfig("USDT"),
  "syzusd-yuzu": erc4626InstantConfig({
    reviewedAt: REVIEWED_YIELD_COVERAGE_WAVE_AT,
    totalScoreCap: 65,
    feeDescription: "Instant and standard redemptions both carried zero fees on Plasma on 2026-10-20. Administrators can change either fee and can exempt individual accounts.",
    docs: [
      sourceRef("Yuzu syzUSD wrapper and unstaking description", "https://yuzu-money.gitbook.io/yuzu-money/yuzu-alpha/staked-yzusd-syzusd.md", ["route"]),
      sourceRef("Yuzu terms: eligibility, mutable fees, pauses and discretionary settlement", "https://yuzu-money.gitbook.io/yuzu-money/terms-and-conditions.md", ["route", "access", "fees", "settlement"]),
      sourceRef("Verified StakedYuzuUSDV3 fee and redemption guards", "https://api.routescan.io/v2/network/mainnet/evm/9745/etherscan/api?module=contract&action=getsourcecode&address=0x4ad9f1db810146b660eb863cc6f56649e0824a6e", ["route", "fees", "capacity", "settlement"]),
    ],
  }),
  "syusd-aegis": erc4626InstantConfig({
    reviewedAt: "2026-12-24",
    accessModel: "permissionless-onchain",
    feeBps: 50,
    feeDescription: "The instant exit on Ethereum charges 0.50% (read on-chain on 2026-12-24). The 7-day cooldown exit charges no protocol fee.",
    docs: [
      sourceRef("Verified Ethereum sYUSD source", "https://sourcify.dev/server/v2/contract/1/0xb0c63bb1667b6e9215aee562af2957739b2676fe?fields=sources", ["route", "access", "capacity", "fees", "settlement"]),
      sourceRef("Aegis sYUSD docs", "https://docs.aegis.im/tokens/syusd-yield-bearing-token", ["route"]),
    ],
  }),
  "susn-noon": erc4626InstantConfig({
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
  }),
  ...defineConfigFamily(
    [
      {
        id: "susdt-spark",
        reviewedAt: "2026-05-17",
        feeDescription:
          "Spark docs describe Savings vault tokens as fee-free ERC-4626 products; spUSDT withdrawals redeem for USDT at the live vault exchange rate.",
        docs: [
          sourceRefFull("Spark docs", "https://docs.spark.fi/"),
          sourceRef("Spark app", "https://spark.fi/", ["route"]),
        ],
      },
      {
        id: "susdc-spark",
        reviewedAt: "2026-05-17",
        feeDescription:
          "Spark docs describe Savings vault tokens as fee-free ERC-4626 products; spUSDC withdrawals redeem for USDC at the live vault exchange rate.",
        docs: [
          sourceRefFull("Spark docs", "https://docs.spark.fi/"),
          sourceRef("Spark app", "https://spark.fi/", ["route"]),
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
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Yearn v3 vault withdrawals redeem yvUSDC-1 to USDC at the live vault exchange rate; Yearn reports performance fees on yield, not a separate withdrawal fee.",
    docs: [
      sourceRefFull("Yearn v3 USDC vault", "https://yearn.fi/v3/1/0xbe53a109b494e5c9f97b9cd39fe969be68bf6204"),
      sourceRefFull("Yearn docs", "https://docs.yearn.fi/"),
    ],
  }),
  "yvusd-yearn": erc4626InstantConfig({
    reviewedAt: "2026-12-21",
    feeDescription:
      "Yearn v3 vault withdrawals redeem yvUSD to USDC at the live vault accounting exchange rate with no separate withdrawal fee; realized strategy losses reduce share NAV.",
    docs: [
      sourceRefFull("Yearn yvUSD vault documentation", "https://docs.yearn.fi/getting-started/products/yvaults/yvusd/"),
      sourceRefFull("Sourcify verified VaultV3 v3.0.4 implementation", "https://sourcify.dev/server/v2/contract/1/0xd8063123bba3b480569244ae66bfe72b6c84b00d?fields=all"),
    ],
  }),
  "sgho-aave": erc4626InstantConfig({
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
  }),
  "stusds-sky": erc4626InstantConfig({
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription:
      "Sky stUSDS implements ERC-4626 withdraw/redeem to USDS at the chi exchange rate; the published implementation does not apply a separate exit fee.",
    docs: [
      sourceRefFull("Sky stUSDS docs", "https://developers.skyeco.com/protocol/tokens/stusds/"),
      sourceRefRouteCapacity("Sky protocol token routes", "https://developers.sky.money/quick-start/protocol-token-routes/"),
    ],
  }),
  "stcusd-cap": erc4626InstantConfig({
    reviewedAt: "2026-05-17",
    feeDescription:
      "stcUSD unstakes to cUSD fee-free at the live vault exchange rate (only accrued-yield/lockedProfit NAV growth, no separate stcUSD wrapper fee); cUSD mint, burn and redeem fees belong to the downstream cUSD leg, not the stcUSD step, and the cUSD redeem fee read on chain is zero.",
    docs: [
      sourceRefFull("Cap stcUSD mechanics", "https://docs.cap.app/protocol-overview/stcusd-mechanics"),
      sourceRefRouteCapacity("Cap cUSD mechanics", "https://docs.cap.app/protocol-overview/cusd-mechanics"),
      sourceRefRouteCapacityFees("Cap vault", "https://docs.cap.app/concepts/vault"),
    ],
  }),
  "sbold-k3-capital": erc4626InstantConfig({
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
  }),
  "ybold-yearn": erc4626InstantConfig({
    reviewedAt: REVIEWED_STABLECOIN_AUDIT_AT,
    feeDescription: "Yearn yBOLD docs state yBOLD is always redeemable for underlying BOLD without withdrawal fees or a waiting period.",
    docs: [
      sourceRefFull("Yearn yBOLD vault", "https://yearn.fi/v3/1/0x9f4330700a36b29952869fac9b33f45eedd8a3d8"),
      sourceRefRouteCapacityFees("Yearn yBOLD docs", "https://docs.yearn.fi/getting-started/products/yvaults/yBold"),
      sourceRefRouteCapacityFees("Yearn yBOLD API", "https://ydaemon.yearn.fi/1/vaults/0x9f4330700a36b29952869fac9b33f45eedd8a3d8"),
    ],
  }),
};
