import type { LiveReserveWarning } from "../../types/live-reserves";
import type { RedemptionLiveFreshnessKind } from "../../types/redemption";

export type RedemptionBackstopPolicyKind =
  | "unverified-freshness"
  | "legacy-freshness-bridge"
  | "degraded-sync-warning-exception"
  | "unused-live-redemption-telemetry";

interface RedemptionBackstopPolicyBase {
  kind: RedemptionBackstopPolicyKind;
  stablecoinId: string;
  reason: string;
  owner: string;
  reviewedAt: string;
}

export interface RedemptionFreshnessPolicyEntry extends RedemptionBackstopPolicyBase {
  kind: "unverified-freshness" | "legacy-freshness-bridge";
}

export interface RedemptionDegradedSyncWarningPolicyEntry extends RedemptionBackstopPolicyBase {
  kind: "degraded-sync-warning-exception";
  warningCode: LiveReserveWarning["code"];
  capacityNote: string;
}

export interface RedemptionUnusedTelemetryPolicyEntry extends RedemptionBackstopPolicyBase {
  kind: "unused-live-redemption-telemetry";
}

export type RedemptionBackstopPolicyEntry =
  RedemptionFreshnessPolicyEntry | RedemptionDegradedSyncWarningPolicyEntry | RedemptionUnusedTelemetryPolicyEntry;

const POLICY_OWNER = "redemption-backstop-v4";

const SCOREABLE_REDEMPTION_FRESHNESS_KINDS = new Set<RedemptionLiveFreshnessKind>([
  "verified-source-timestamp",
  "same-run-onchain",
  "same-run-api",
  "reviewed-static",
]);

export const REDEMPTION_BACKSTOP_POLICY_ENTRIES: readonly RedemptionBackstopPolicyEntry[] = [
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "krusdc-keyrock",
    reason:
      "Arc VaultV2 reserve-derived withdrawal liquidity is not a hash-bound same-notional redeem receipt. The reviewed USDC route deliberately uses an unquantified baseline; only its separately admitted execution observations quantify capacity, and missing or failed execution reads must not fall back to reserve telemetry.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-05",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "steakusdg-steakhouse",
    reason:
      "Robinhood VaultV2 reserve-derived withdrawal liquidity is not a hash-bound same-notional redeem receipt. The reviewed USDG route deliberately uses an unquantified baseline; only its separately admitted execution observations quantify capacity, without substituting idle assets or supply for an actual withdrawal.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-05",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "steakeurcv-steakhouse",
    reason:
      "EURCV-denominated VaultV2 reserve telemetry does not establish same-notional executable USD capacity. The unquantified route requires both a real redeem receipt and fresh admissible EURCV valuation; neither nominal EURCV, USD parity nor reserve telemetry substitutes for those execution inputs.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-05",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "svzchf-frankencoin",
    reason:
      "ZCHF-denominated SavingsVaultZCHF_2 reserve telemetry does not establish same-notional executable USD capacity. Nominal ZCHF units are not USD redemption capacity, so the unquantified ZCHF-output route must not consume reserve telemetry as USD capacity.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-11-27",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "fliteusd-fluid",
    reason:
      "FluidLiteVault routes all idle USDC immediately into Fluid fUSDC, so raw USDC.balanceOf(vault) is always zero while instant exits draw from the fUSDC buffer (28.17% of vault assets at review). Executable capacity and the 5 bps withdrawal fee are measured by the certified erc4626-instant execution observer rather than raw idle USDC reserve telemetry.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-11-27",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "sfrxusd-frax",
    reason:
      "Owner decision D8 (#2480): the cross-chain RemoteHop route stays fail-closed while the Ethereum frxUSD/sfrxUSD OFT and both Fraxtal lockbox implementations drift from their pins, so the unquantified route must not consume the withheld reserve telemetry. Restore reserve-sync-metadata and retire this entry once all four contracts are reviewed and re-pinned.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-12-05",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "usdr-rise",
    reason:
      "The M-wrapper producer measures native-M backing and a sampled approved-swapper cohort, not executable wM output through the reviewed same-chain holder route. Native-M telemetry must not be attributed to the configured USDR-to-wM route; exact wM output capacity requires separate producer evidence.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-03",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "mantrausd-mantra",
    reason:
      "The M-wrapper producer measures native-M backing and a sampled approved-swapper cohort, not executable wM output through the reviewed same-chain holder route. Native-M telemetry must not be attributed to wM capacity; the documentary mantraUSD-to-wM path remains unconfigured pending pinned enabled-path and exact-output capacity evidence. The separately configured institutional USDC branch is unquantified and cannot consume native-M telemetry either.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-03",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "usdcx-movement",
    reason:
      "The Ethereum xReserve balanceOfNativeCollateral(USDC, Movement domain 10005) read is collateral evidence, not a funded same-notional redeem receipt. Exact releasable capacity, all-source accounting and an elapsed completion bound are unresolved, so the reviewed unquantified route must not publish that escrow balance as redemption capacity.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-30",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "frxusd-frax",
    reason: "The Frax balance sheet aggregates several stablecoins. Only an exact USDC custodian payout can support the Ethereum frxUSD redemption route.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-12-18",
  },
  {
    kind: "unverified-freshness",
    stablecoinId: "iusd-infinifi",
    reason: "InfiniFi exposes reviewed reserve-backed redemption telemetry without a source timestamp guarantee.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-05-12",
  },
  {
    kind: "unverified-freshness",
    stablecoinId: "usdf-falcon",
    reason: "Falcon redemption telemetry is reviewed as a direct reserve proxy while freshness remains unverified.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-05-12",
  },
  {
    kind: "legacy-freshness-bridge",
    stablecoinId: "zchf-frankencoin",
    reason: "Legacy live-reserve bridge metadata predates nested redemption freshness fields.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-05-12",
  },
  {
    kind: "degraded-sync-warning-exception",
    stablecoinId: "thusd-theo",
    warningCode: "theo-redemption-rail-closed",
    capacityNote: "Retaining measured zero capacity behind readable Theo pause, zero-cap or unsupported-output guards",
    reason: "The fixed-identity same-block observer establishes a closed rail, not a missing capacity read.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-09-30",
  },
  {
    kind: "degraded-sync-warning-exception",
    stablecoinId: "thusd-theo",
    warningCode: "theo-redemption-buffer-empty",
    capacityNote: "Retaining measured zero allowance-limited Theo spendable float",
    reason: "A complete readable supported-asset probe with zero spendable float is an adverse capacity fact.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-09-30",
  },
  {
    kind: "degraded-sync-warning-exception",
    stablecoinId: "gho-aave",
    warningCode: "aggregated-residual-issuance",
    capacityNote:
      "Using tracked live GSM backing as a lower-bound redemption capacity despite aggregated residual issuance outside configured GSM modules",
    reason:
      "GHO GSM telemetry remains a reviewed lower-bound redemption capacity when the only degraded warning is residual issuance outside the tracked GSM modules.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-05-12",
  },
  {
    kind: "degraded-sync-warning-exception",
    stablecoinId: "iusd-infinifi",
    warningCode: "source-total-gap",
    capacityNote:
      "Using InfiniFi's live liquid-farm total as redemption capacity despite unreconciled TVL, which sits entirely in illiquid positions outside the redeemable slice",
    reason:
      "InfiniFi's 7.84% source-total gap ($3.77M at the 2026-08-12 review) is composed wholly of illiquid farm positions the redemption route cannot draw from, while the two liquid farms reconcile to totalLiquidAssetNormalized exactly, so the liquid capacity read stays a reviewed live proxy.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-08-12",
  },
  ...(["unknown-position", "material-unknown-exposure"] as const).map((warningCode) => ({
    kind: "degraded-sync-warning-exception" as const,
    stablecoinId: "iusd-infinifi",
    warningCode,
    capacityNote:
      "Using InfiniFi's reviewed liquid-farm total as redemption capacity despite unmapped farm risk tiers; unmapped LIQUID farms are withheld from that total",
    reason:
      "An unmapped infiniFi farm is a composition-classification gap. The adapter subtracts unmapped LIQUID farms from the issuer's totalLiquidAssetNormalized, so capacity stays a lower bound over reviewed liquid positions, and same-run on-chain Gateway, RedeemController, YieldSharing and BeforeRedeemHook pause, unaccruedYield and queue reads decide whether the route is open. Backing still withholds the degraded composition through the unallowlistable reserve-scoring warnings; only the independently gated route facts stay usable (2026-12-10 review after five new farms reached 12.45%).",
    owner: POLICY_OWNER,
    reviewedAt: "2026-12-10",
  })),
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "frax-frax",
    reason:
      "FRAX has live balance-sheet telemetry but no configured public redemption backstop yet; coverage remains explicitly waived until the active asset is reviewed for route eligibility.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-05-23",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "grams-token-teknoloji",
    reason:
      "Single-asset live-reserve metadata is fee-only for redemption modeling, so no executable-capacity redemption route is configured yet.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-05-23",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "reusd-re-protocol",
    reason:
      "Re Metrics aggregates instant redemption vault balances. Executable reUSD capacity requires chain-specific remaining daily and wallet allowances, transaction limits, holder eligibility and spendable payout inventory.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-12-18",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "witry-brix",
    reason:
      "wiTRY's ERC-4626 wrapper feed is reserve evidence only: the TRY-denominated underlying has no same-path USD valuation, so nominal TRY is not emitted as USD capacity. Canonical cooldown terms are reviewed separately and do not price the iTRY output.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-03",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "apyusd-apyx",
    reason:
      "Generic reserve telemetry measures idle apxUSD backing and asynchronous queue diagnostics, not the exact funded UnlockReceipt path. The configured route consumes only its standalone executable observer's receipt identity, vested output and claim guards; reserve balances or generic async state cannot substitute for that capacity evidence.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-07",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "susdx-axis",
    reason:
      "The StakedUSDx reserve feed measures active-share USDx backing and asynchronous request diagnostics. Reserved burned-share liabilities and the eligibility cooldown do not establish funded capacity or bounded completion for new requests through privileged queue servicing; the configured USDx-output route remains unquantified.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-07",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "usdat-saturn",
    reason:
      "USDat's MultiMint wrapper measures PYUSDx backing, not executable holder throughput through the configured USDC redemption rail. Backing balances, downstream conversion descriptions and unmeasured liquidity cannot establish exact same-notional USDC output capacity; this telemetry remains rejected for that route.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-10-07",
  },
  {
    kind: "unused-live-redemption-telemetry",
    stablecoinId: "musd-metamask",
    reason:
      "mUSD's M-wrapper producer measures M backing and a sampled whitelisted SwapFacility redemption cohort; this capacity does not establish the liquidity of the configured Bridge fiat-redemption rail, so it remains reserve evidence rather than that route's redemption capacity.",
    owner: POLICY_OWNER,
    reviewedAt: "2026-09-30",
  },
];

const UNVERIFIED_FRESHNESS_APPROVALS = new Set<string>(
  REDEMPTION_BACKSTOP_POLICY_ENTRIES.filter((entry) => entry.kind === "unverified-freshness").map(
    (entry) => entry.stablecoinId,
  ),
);

const LEGACY_FRESHNESS_BRIDGE_APPROVALS = new Set<string>(
  REDEMPTION_BACKSTOP_POLICY_ENTRIES.filter((entry) => entry.kind === "legacy-freshness-bridge").map(
    (entry) => entry.stablecoinId,
  ),
);

const UNUSED_LIVE_REDEMPTION_TELEMETRY = new Set<string>();
const DEGRADED_SYNC_WARNING_APPROVALS = new Map<string, RedemptionDegradedSyncWarningPolicyEntry>();
for (const entry of REDEMPTION_BACKSTOP_POLICY_ENTRIES) {
  if (entry.kind === "degraded-sync-warning-exception") {
    DEGRADED_SYNC_WARNING_APPROVALS.set(`${entry.stablecoinId}:${entry.warningCode}`, entry);
  } else if (entry.kind === "unused-live-redemption-telemetry") {
    UNUSED_LIVE_REDEMPTION_TELEMETRY.add(entry.stablecoinId);
  }
}

export function hasUnusedLiveRedemptionTelemetry(stablecoinId: string): boolean {
  return UNUSED_LIVE_REDEMPTION_TELEMETRY.has(stablecoinId);
}

export function isRedemptionFreshnessAllowedByPolicy(args: {
  stablecoinId: string;
  freshnessKind: RedemptionLiveFreshnessKind | null;
  hasScoringEligibleFreshness: boolean;
}): boolean {
  if (args.freshnessKind) {
    if (SCOREABLE_REDEMPTION_FRESHNESS_KINDS.has(args.freshnessKind)) return true;
    return args.freshnessKind === "unverified" && UNVERIFIED_FRESHNESS_APPROVALS.has(args.stablecoinId);
  }
  return args.hasScoringEligibleFreshness || LEGACY_FRESHNESS_BRIDGE_APPROVALS.has(args.stablecoinId);
}

export function getAllowedRedemptionCapacityWarningReason(
  stablecoinId: string,
  warning: Pick<LiveReserveWarning, "code" | "effect">,
): string | null {
  if (warning.effect === "info") return null;
  return DEGRADED_SYNC_WARNING_APPROVALS.get(`${stablecoinId}:${warning.code}`)?.capacityNote ?? null;
}
