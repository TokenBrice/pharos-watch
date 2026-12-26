import {
  BRIDGE_THIRD_PARTY_TIERS,
  BRIDGE_TIER_POLICY_ORDER,
  getBridgeTierLabel,
  type ControlComponentRole,
} from "@shared/lib/classification";
import type { BridgeRouteRiskTier } from "@shared/types/bridge-risk";
import type { ReserveSlice } from "@shared/types/reserves";
import type {
  BridgeRouteDeployment,
  BridgeRouteRiskProfile,
  OracleRiskProfile,
} from "@shared/types/stablecoin-meta-control-schemas";
import type { CustodyProfile, ReserveReview } from "@shared/types/stablecoin-meta-primitives";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { FailureDomainMember, FailureDomainRow } from "@/lib/failure-domains";
import type { ControlComponentRoles, ControlStripComponent } from "@/lib/pillar-evidence-strips";
import type { BridgeRouteRiskClientSummary, BridgeRouteWireRow } from "@/lib/stablecoin-detail-bridge-client";
import {
  dedupeOracleFeeds,
  type OracleBranchClientRow,
  type OracleRiskClientSummary,
} from "@/lib/stablecoin-detail-oracle-client";
import type { StablecoinSafetyScoreV9AccessRow } from "@/lib/stablecoin-safety-score-v9-presentation";
import type { TransferReviewView } from "@/lib/transfer-review";

export const AUTHORED_BRIDGE_SUMMARY = "Reviewer narrative about the route inventory.";

export function makeBridgeRoute(key: string, overrides: Partial<BridgeRouteWireRow> = {}): BridgeRouteWireRow {
  return { key, tierKey: "issuer-native-burn-mint", bridged: true, ...overrides };
}

export function makeNativeBridgeRoute(key: string): BridgeRouteWireRow {
  return { key, tierKey: "single-chain-or-native" };
}

export function makeBridgeSummary(
  rows: BridgeRouteWireRow[],
  overrides: Partial<BridgeRouteRiskClientSummary> = {},
): BridgeRouteRiskClientSummary {
  const chainCount = overrides.chainCount ?? new Set(rows.map((row) => row.key.split(":")[0])).size;
  const reviewed = rows.filter((row) => !row.unresolved);
  const tierCounts: Partial<Record<BridgeRouteRiskTier, number>> = {};
  for (const row of reviewed) tierCounts[row.tierKey] = (tierCounts[row.tierKey] ?? 0) + 1;
  const weakest = BRIDGE_TIER_POLICY_ORDER.filter((tier) => (tierCounts[tier] ?? 0) > 0).at(-1) ?? null;
  const authoredTier = overrides.authoredTier ?? weakest ?? "single-chain-or-native";
  return {
    authoredTier,
    authoredTierLabel: getBridgeTierLabel(authoredTier, chainCount),
    weakestRouteTier: weakest,
    summary: AUTHORED_BRIDGE_SUMMARY,
    reviewedAt: "2026-09-04",
    confidence: "verified",
    confidenceLabel: "Verified",
    routeCount: rows.length,
    unresolvedRouteCount: rows.length - reviewed.length,
    chainCount,
    thirdPartyRouteCount: reviewed.filter((row) => BRIDGE_THIRD_PARTY_TIERS[row.tierKey]).length,
    tierCounts,
    homeChainId: "ethereum",
    routes: rows,
    routesTruncated: 0,
    sources: [{ label: "Issuer bridge docs", url: "https://example.com/bridge" }],
    ...overrides,
  };
}

export function makeBridgeComponentKey(row: BridgeRouteWireRow): string {
  return `bridge:${row.key}:bridge-meta:fixture`;
}

export function makeControlComponent(
  key: string,
  kind: ControlStripComponent["kind"],
  score: number | null,
  role: ControlStripComponent["role"],
  overrides: Partial<ControlStripComponent> = {},
): ControlStripComponent {
  return { key, label: key, kind, score, posture: "reviewed", postureLabel: "Reviewed", role, tone: "neutral", ...overrides };
}

export function makeControlRoles(components: ControlStripComponent[], minimum: number | null): ControlComponentRoles {
  return { minimum, evaluatedScore: minimum, adjusted: false, components };
}

export function makeDomainMember(
  overrides: Partial<FailureDomainMember> & Pick<FailureDomainMember, "key" | "label">,
): FailureDomainMember {
  return {
    exposureShare: null,
    modeledExposureShare: null,
    adjustmentPoints: null,
    resolved: false,
    reason: "Shared messaging layer.",
    ...overrides,
  };
}

export function makeQuantifiedDomainMember(key: string, label: string, share: number, reason: string): FailureDomainMember {
  return makeDomainMember({ key, label, exposureShare: share, modeledExposureShare: share, adjustmentPoints: 0, resolved: true, reason });
}

export function makeDomainRow(
  overrides: Partial<FailureDomainRow> & Pick<FailureDomainRow, "key" | "label">,
): FailureDomainRow {
  return {
    kind: "bridge",
    members: [makeDomainMember({ key: `${overrides.key}:member`, label: "Domain-wide" })],
    share: { status: "unquantified", unquantifiedMemberCount: 1 },
    adjustmentPoints: 0,
    span: { chainIds: [], routeKeys: [], protocolKeys: [] },
    ...overrides,
  };
}

export const NATIVE_BRIDGE_ROUTE = makeNativeBridgeRoute("ethereum:0xe");

export function makeUsdeBridgeShape() {
  const oft = Array.from({ length: 31 }, (_, index) =>
    makeBridgeRoute(`chain${index}:0x${index}`, { tierKey: "external-lock-mint" }),
  );
  const summary = makeBridgeSummary([NATIVE_BRIDGE_ROUTE, ...oft]);
  const roles = makeControlRoles([
    makeControlComponent("oracle", "oracle", 45, "limiting"),
    makeControlComponent("mint", "mint", 68, "eligible"),
    ...oft.map((row) => makeControlComponent(makeBridgeComponentKey(row), "bridge", 45, "diagnostic", { posture: "external-lock-mint" })),
  ], 45);
  return { summary, roles };
}

export function makeUstbBridgeShape() {
  const summary = makeBridgeSummary([
    NATIVE_BRIDGE_ROUTE,
    makeNativeBridgeRoute("solana:0xs"),
    makeBridgeRoute("plume:0xp"),
  ]);
  const roles = makeControlRoles([
    makeControlComponent("bridge:unverified", "bridge", 45, "limiting", {
      label: "Unverified bridge controls",
      posture: "opaque-or-unknown",
      tone: "warn",
    }),
    makeControlComponent("mint", "mint", 80, "eligible"),
  ], 45);
  return { summary, roles };
}

export const ETH_USD_ORACLE_FEED = {
  key: "cl:eth",
  provider: "Chainlink",
  path: "ETH / USD push oracle",
  chain: "ethereum",
  chainLabel: "Ethereum",
  heartbeatLabel: "1h",
  stalenessLabel: "1d",
};

export function makeOracleBranch(
  overrides: Partial<OracleBranchClientRow> & Pick<OracleBranchClientRow, "id" | "label">,
): OracleBranchClientRow {
  return {
    tier: "redundant-with-failover",
    tierLabel: "Redundant + failover",
    summary: `${overrides.label} review prose.`,
    debtSharePct: null,
    feeds: [],
    collateralParameters: [],
    liquidationMechanism: null,
    liquidationDelayLabel: null,
    backstop: null,
    fallbackBehavior: null,
    shutdownOrBadDebtBehavior: null,
    ...overrides,
  };
}

export const ORACLE_BRANCHES: OracleBranchClientRow[] = [
  makeOracleBranch({
    id: "weth",
    label: "WETH branch",
    summary: "WETH collateral uses external feeds with last-good-price fallback.",
    debtSharePct: 72,
    feeds: [ETH_USD_ORACLE_FEED],
    collateralParameters: [
      { key: "weth:0", asset: "WETH", maxLtvLabel: "90.9%", maxLtvPct: 90.9, minCrLabel: "110%", minCrPct: 110, shutdownCrLabel: "150%", shutdownCrPct: 150, note: null },
    ],
    liquidationMechanism: "Immediate Stability Pool offset.",
    liquidationDelayLabel: "None",
    backstop: "Dedicated Stability Pool per branch.",
  }),
  makeOracleBranch({ id: "wsteth", label: "wstETH branch", summary: "Composed stETH/ETH and ETH/USD feeds.", debtSharePct: 28, feeds: [ETH_USD_ORACLE_FEED] }),
  makeOracleBranch({ id: "reth", label: "rETH branch", feeds: [ETH_USD_ORACLE_FEED] }),
];

export const ORACLE_FEEDS = dedupeOracleFeeds(ORACLE_BRANCHES);

export const ORACLE_SUMMARY_FIXTURE: OracleRiskClientSummary = {
  role: "collateral-pricing",
  title: "Collateral pricing & liquidation",
  verdict: "3 branches price collateral from redundant feeds with automatic failover; staleness bound 1d.",
  tier: "redundant-with-failover",
  tierLabel: "Redundant + failover",
  tierToneClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  notApplicable: false,
  notApplicableRationale: null,
  summary: "External feeds with response validation and per-branch shutdown.",
  confidenceLabel: "Verified",
  reviewedAt: "2026-07-13",
  branchCount: ORACLE_BRANCHES.length,
  feedCount: ORACLE_FEEDS.length,
  providers: ["Chainlink"],
  feeds: ORACLE_FEEDS,
  maxStalenessLabel: "1d",
  worstMaxLtvPct: 90.9,
  worstMinCrPct: 110,
  maxLiquidationDelayLabel: "None",
  priceDelayLabel: null,
  branches: ORACLE_BRANCHES,
  sources: [{ label: "Liquity V2 contracts", url: "https://example.com/contracts" }],
};

export const ORACLE_PRICE_FEED_FIXTURE: OracleRiskClientSummary = {
  ...ORACLE_SUMMARY_FIXTURE,
  role: "coin-price-feed",
  title: "Price feed",
  verdict: "USDe mint and redeem quotes rely on a privileged internal price.",
  tier: "privileged-internal-pricing",
  tierLabel: "Privileged internal pricing",
  branchCount: 0,
  feedCount: 0,
  providers: [],
  feeds: [],
  maxStalenessLabel: null,
  worstMaxLtvPct: null,
  worstMinCrPct: null,
  maxLiquidationDelayLabel: null,
  branches: [],
};

export const ORACLE_NOT_APPLICABLE_FIXTURE: OracleRiskClientSummary = {
  ...ORACLE_PRICE_FEED_FIXTURE,
  verdict: null,
  tier: "oracleless",
  tierLabel: "No liquidation oracle · not scored",
  notApplicable: true,
  notApplicableRationale: "Challenge auctions set the collateral price, so no liquidation path reads an external oracle.",
  summary: "Positions use challenge auctions to determine collateral market price.",
};

export function makeRolesWithOracle(role: ControlComponentRole, score: number | null = 45): ControlComponentRoles {
  return {
    minimum: 45,
    evaluatedScore: 45,
    adjusted: false,
    components: [
      {
        key: "oracle",
        label: "Oracle",
        kind: "oracle",
        score,
        posture: "privileged-internal-pricing",
        postureLabel: "Privileged Internal Pricing",
        role,
        tone: "warn",
      },
      {
        key: "mint",
        label: "Mint authority",
        kind: "mint",
        score: 68,
        posture: "bounded-admin",
        postureLabel: "Managed",
        role: "eligible",
        tone: "neutral",
      },
    ],
  };
}

export const BOLD_LIKE_ORACLE_PROFILE: OracleRiskProfile = {
  tier: "redundant-with-failover",
  summary: "External feeds with response validation, last-good-price handling, and per-branch shutdown.",
  branchModel: "multi-branch",
  confidence: "verified",
  reviewedAt: "2026-07-13",
  sources: [{ label: "Liquity V2 contracts", url: "https://example.com/contracts" }],
  branches: [
    {
      id: "weth",
      label: "WETH branch",
      tier: "redundant-with-failover",
      summary: "WETH collateral uses external feeds with last-good-price fallback.",
      debtSharePct: 72,
      feeds: [{ provider: "Chainlink", path: "ETH/USD", chain: "ethereum", heartbeatSec: 3600, stalenessBoundSec: 86400 }],
      collateralParameters: [{ asset: "WETH", maximumLtvPct: 90.9, minimumCollateralRatioPct: 110, shutdownCollateralRatioPct: 150 }],
      liquidationMechanism: "Immediate Stability Pool offset.",
      liquidationDelaySec: 0,
      backstop: "Dedicated Stability Pool per branch.",
      sources: [{ label: "Liquity V2 docs", url: "https://example.com/docs" }],
    },
    {
      id: "wsteth",
      label: "wstETH branch",
      tier: "redundant-with-failover",
      summary: "Composed stETH/ETH and ETH/USD feeds.",
      debtSharePct: 28,
      collateralParameters: [{ asset: "wstETH", minimumCollateralRatioPct: 120 }],
    },
  ],
};

export const USDC_LIKE_SLICES_FIXTURE: ReserveSlice[] = [
  {
    name: "U.S. Treasury bills",
    pct: 80,
    risk: "very-low",
    assetClass: "treasury-bill",
    liquidityHorizon: "one-day",
    issuerOrObligor: "U.S. Treasury",
    riskFactors: ["duration", "liquidity"],
  },
  { name: "Bank deposits", pct: 20, risk: "low", assetClass: "bank-deposit", liquidityHorizon: "immediate" },
];

export const USDC_LIKE_REVIEW_FIXTURE: ReserveReview = {
  reviewedAt: "2026-07-18",
  reviewer: "Kimi RESERVE shard-3",
  confidence: "verified",
  sources: [{ label: "Circle reserve report", url: "https://example.com/reserves" }],
  rationale: "Server-only rationale.",
  compositionBasis: "Monthly attestation composition table.",
  compositionAsOf: "2026-06-30",
  scope: "full-composition",
  knownUnknownExposure: "No undisclosed obligors in the attested basket.",
  knownUnknownExposurePct: 0,
};

export const USDC_LIKE_CUSTODY_PROFILE: CustodyProfile = {
  providers: [
    { name: "The Bank of New York Mellon", role: "custodian", sharePct: 88, jurisdiction: "United States" },
    { name: "Systemically important and other regulated banks (not individually disclosed)", role: "bank" },
  ],
  segregation: "segregated",
  bankruptcyRemoteness: "contractual-only",
  rehypothecation: "prohibited",
  reviewedAt: "2026-07-17",
  reviewer: "Kimi FIAT-CTRL shard-11",
  confidence: "verified",
  sources: [{ label: "Circle 10-K", url: "https://example.com/10k" }],
  uncertainty: "Bank-level split beyond BNY is not individually disclosed.",
};

export const BASE_CUSTODY_PROFILE: CustodyProfile = {
  ...USDC_LIKE_CUSTODY_PROFILE,
  providers: [
    { name: "The Bank of New York Mellon", role: "custodian", jurisdiction: "United States" },
    { name: "Systemically important and other regulated banks (not individually disclosed)", role: "bank" },
  ],
  reviewer: "Reviewer",
};

export const ACCESS_POSTURE_ROWS: StablecoinSafetyScoreV9AccessRow[] = [
  { key: "transferRestriction", label: "Transfer restriction", value: "Restrictable" },
  { key: "freezeAuthority", label: "Freeze authority", value: "Issuer" },
];

export const SCORED_ACCESS_POSTURE_ROWS: StablecoinSafetyScoreV9AccessRow[] = [
  { key: "transfer", label: "Transfer", value: "Restrictable" },
  { key: "freezeExposure", label: "Freeze exposure", value: "Direct" },
  { key: "primaryExit", label: "Primary exit", value: "Issuer redemption" },
  { key: "governance", label: "Governance", value: "Multisig" },
];

export const DIAGNOSTIC_ACCESS_POSTURE_ROW: StablecoinSafetyScoreV9AccessRow = {
  key: "reserve-access-unknown",
  label: "Unknown reserve-access remainder",
  value: "12.5%",
};

export const TRANSFER_REVIEW_FIXTURE: TransferReviewView = {
  reviewedAt: "2026-07-15",
  mixedPosture: false,
  deployments: [
    {
      key: "ethereum:0xabc",
      chainId: "ethereum",
      chainName: "Ethereum",
      scope: "canonical",
      scopeLabel: "Canonical",
      posture: "restrictable",
      postureLabel: "Restrictable",
      evidence: "The token contract exposes a blocklist guarded by the issuer multisig.",
      sources: [{ label: "Contract source", url: "https://example.com/etherscan" }],
    },
    {
      key: "base:0xdef",
      chainId: "base",
      chainName: "Base",
      scope: "material-bridge",
      scopeLabel: "Bridged",
      posture: "restrictable",
      postureLabel: "Restrictable",
      evidence: "Bridged copy mirrors the canonical blocklist.",
      sources: [{ label: "Contract source", url: "https://example.com/etherscan" }],
    },
  ],
};

export const makeLookThroughCoin = (id: string, overrides: Record<string, unknown> = {}): StablecoinMeta =>
  ({ id, symbol: id.toUpperCase(), ...overrides }) as unknown as StablecoinMeta;

export const LOOK_THROUGH_PARENT = makeLookThroughCoin("par", {
  symbol: "PAR",
  reserves: [
    { name: "Cash", pct: 60, risk: "very-low", assetClass: "cash", liquidityHorizon: "immediate", issuerOrObligor: "Banks" },
    { name: "BTC", pct: 40, risk: "high", assetClass: "cryptoasset", liquidityHorizon: "one-day" },
  ],
  reserveReview: { reviewedAt: "2026-09-30", compositionAsOf: "2026-09-15", sources: [{ label: "Parent reserve report", url: "https://example.com/parent-reserves" }] },
});

export const LOOK_THROUGH_UNCLASSIFIED_PARENT = makeLookThroughCoin("raw", {
  symbol: "RAW",
  reserves: [{ name: "Strategy basket", pct: 100, risk: "medium", issuerOrObligor: "Strategy desk" }],
});

export const LOOK_THROUGH_PROVENANCE_PARENT = makeLookThroughCoin("provenance", {
  symbol: "PROV",
  reserves: [{ name: "Liquid Cash strategy basket", pct: 100, risk: "medium", assetClass: "other", issuerOrObligor: "Strategy desk" }],
  reserveReview: { scope: "full-composition", reviewedAt: "2026-10-27" },
});

export const LOOK_THROUGH_PARENTS: ReadonlyMap<string, StablecoinMeta> = new Map([
  [LOOK_THROUGH_PARENT.id, LOOK_THROUGH_PARENT],
  [LOOK_THROUGH_UNCLASSIFIED_PARENT.id, LOOK_THROUGH_UNCLASSIFIED_PARENT],
  [LOOK_THROUGH_PROVENANCE_PARENT.id, LOOK_THROUGH_PROVENANCE_PARENT],
  ["empty", makeLookThroughCoin("empty", { reserves: [] })],
]);

export const makeLookThroughWrapper = (parentId: string, sliceOverrides: Record<string, unknown> = {}) =>
  makeLookThroughCoin("wrapper", {
    reserves: [{ name: "Vault shares", pct: 100, risk: "medium", coinId: parentId, depType: "wrapper", ...sliceOverrides }],
  });

export const NAMED_WITHOUT_SHARES_CUSTODY_PROFILE: CustodyProfile = {
  ...USDC_LIKE_CUSTODY_PROFILE,
  providers: [
    { name: "Maerki Baumann & Co. AG", role: "custodian", jurisdiction: "Switzerland" },
    { name: "Ankura Trust Company LLC", role: "other", jurisdiction: "United States" },
  ],
  bankruptcyRemoteness: "structured",
  rehypothecation: "unknown",
  knownUnknownExposurePct: 100,
};

export const USDT_LIKE_CUSTODY_PROFILE: CustodyProfile = {
  ...USDC_LIKE_CUSTODY_PROFILE,
  providers: [{ name: "Reserve custodians and counterparties (not publicly identified)", role: "other" }],
  segregation: "unknown",
  bankruptcyRemoteness: "unknown",
  rehypothecation: "unknown",
  confidence: "manual-review",
  knownUnknownExposurePct: 100,
};

export const USDE_LIKE_CUSTODY_PROFILE: CustodyProfile = {
  ...USDC_LIKE_CUSTODY_PROFILE,
  providers: ["Copper", "Ceffu", "Fireblocks", "Anchorage Digital Bank", "Kraken Custody"].map((name) => ({
    name,
    role: "custodian" as const,
  })),
  segregation: "omnibus",
  rehypothecation: "unknown",
};

export const UNNAMED_CUSTODY_PROVIDER_LABELS = [
  "Reserve custodians and counterparties (not publicly identified)",
  "Custodian(s) not publicly named in the June 2026 report",
  "Undisclosed Australian bank",
  "One or more undisclosed FDIC-insured reserve banks",
  "BlackOpal LiquidStone II FIDC custodian and administrator (unnamed)",
  "ISC Reserve A and Reserve B (ETF shares and USD cash; specific custodians undisclosed)",
  "Tether International, S.A. de C.V. (reserve owner; MXNT custodian roster undisclosed)",
  "Caverna Auctus Inc. (issuer and contractual asset owner; operational custodians undisclosed)",
  "GHP Consulting Pte. Ltd. (ORI030 account confirmation; underlying custodian undisclosed)",
  "MoonPay Digital Assets Limited (issuer-designated PYUSD receiving addresses; custodian undisclosed)",
  "apcxUSDT reserve wallet (controller undisclosed)",
];

export const NAMED_CUSTODY_PROVIDER_LABELS = [
  "BitGo Trust Company, Inc. (IAUon Final Terms custodian; crypto/fiat custody, allocation undisclosed)",
  "Alpaca Securities LLC (IAUon Final Terms broker and custodian; allocation undisclosed)",
  "WBTC Bitcoin custodians (downstream borrower-collateral layer; exact custodian allocation undisclosed)",
  "TRON DAO Reserve / USDD protocol contracts (self-custodied; no third-party custodian)",
  "Reservoir Protocol on-chain Asset Adapter / PSM contracts (self-custodied balance sheet; no third-party custodian)",
  "JuiceDollar StablecoinBridge and position contracts (ownerless, non-upgradeable) on Citrea - self-custodied, no third-party custodian",
  "Westpac Banking Corporation",
];

export const MINT_AUTHORITY_SUMMARY_KEYS = [
  "mintPath", "authorityPosture", "confidence", "summary", "headline", "inheritedFrom",
  "mintIncidents", "controls", "totalControlCount", "controlCensusUrl", "sources",
  "reviewedAt", "sourceFreeRationale", "unresolvedQuestions",
];

export const MINT_AUTHORITY_CONTROL_KEYS = [
  "label", "role", "authorityType", "directMintAbility", "chain", "address", "threshold",
  "signerCount", "timelockDelaySec", "capDescription", "canRaiseCap",
  "modulesOrGuardsStatus", "keyCustodyAttestation",
];

export function makeBridgeDeployment(chain: string, overrides: Partial<BridgeRouteDeployment> = {}): BridgeRouteDeployment {
  return {
    id: `${chain}:0x${chain.padEnd(40, "0").slice(0, 40)}`,
    destinationChain: chain,
    contractAddress: "0x0",
    protocol: "Issuer native",
    issuanceModel: "native-issuance",
    routeClass: "native",
    riskTier: "single-chain-or-native",
    semantics: "native-mint",
    scope: "canonical",
    reviewDisposition: "reviewed",
    ...overrides,
  } as BridgeRouteDeployment;
}

export const makeBridgeRepresentation = (
  chain: string,
  riskTier: BridgeRouteRiskTier,
  overrides: Partial<BridgeRouteDeployment> = {},
) =>
  makeBridgeDeployment(chain, {
    canonicalChain: "ethereum",
    protocol: "Bridge",
    issuanceModel: "bridge-representation",
    routeClass: "third-party",
    riskTier,
    semantics: "lock-mint",
    scope: "peripheral",
    ...overrides,
  });

export function makeBridgeCoin(tier: BridgeRouteRiskTier, routes: BridgeRouteDeployment[]): StablecoinMeta {
  const bridgeRouteRisk = {
    tier,
    summary: "Reviewed bridge routes for the fixture asset.",
    reviewedAt: "2026-08-16",
    reviewer: "fixture",
    confidence: "verified",
    sources: [{ label: "Docs", url: "https://example.com" }],
    routes,
  } as BridgeRouteRiskProfile;
  return { id: "fixture", bridgeRouteRisk } as StablecoinMeta;
}

export const EURC_BRIDGE_ROUTES = [
  ...["ethereum", "base", "avalanche", "worldchain", "stellar", "solana", "cronos", "arc", "plasma"].map((c) =>
    makeBridgeDeployment(c),
  ),
  makeBridgeRepresentation("polygon", "external-validated-network", { routeClass: "canonical" }),
  makeBridgeRepresentation("sonic", "external-validated-network", { routeClass: "canonical" }),
  makeBridgeRepresentation("tempo", "external-lock-mint"),
  makeBridgeRepresentation("cardano", "external-validated-network"),
];
