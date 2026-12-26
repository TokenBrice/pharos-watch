import type { CanonicalOracleFeedEntry } from "@shared/types/entities";
import type { EntityBorrowMarketDisplayRow } from "@/components/entities/entity-borrow-markets-section";
import type {
  EntityDirectoryPayload,
  EntityExposedCoinRow,
  EntityUnifiedCoinRow,
} from "@/lib/entities/hub-model";

export function makeEntitySortPayload(bulkhead: EntityDirectoryPayload["bulkhead"]): EntityDirectoryPayload {
  const mk = (id: string, displayName: string, ids: string[]) => ({
    id,
    href: `/entities/${id}/`,
    displayName,
    legalName: `${displayName} LLC`,
    kind: "legal-entity" as const,
    jurisdiction: "US",
    jurisdictionName: "United States",
    regulatoryPerimeter: "us-federal-bank-or-trust" as const,
    roles: ["custodian" as const],
    corporateGroupId: null,
    corporateGroupName: null,
    activeDirectCoinIds: ids,
    activeDirectCoinCount: ids.length,
    totalDirectCoinCount: ids.length,
    activeDirectCustodianCoinCount: ids.length,
    activeVerifiedDirectCustodianCoinCount: ids.length,
    activeDirectCustodianExplicitShareCount: 0,
    activeBorrowMarketCoinCount: 0,
    indirectCoinCount: 0,
    sharedOracleFeedCount: 0,
    micaAuthorizedCoinCount: 0,
    geniusSignalCoinCount: 0,
    searchTerms: `${displayName.toLowerCase()} ${ids.join(" ")}`,
  });
  return {
    entries: [
      mk("alpha", "Alpha Custody", ["c-a", "c-b"]),
      mk("beta", "Beta Custody", ["c-c"]),
      mk("gamma", "Gamma Custody", ["c-m"]),
    ],
    coinMetaById: {
      "c-a": ["ALP", "Alpha"],
      "c-b": ["BET", "Beta"],
      "c-c": ["GAM", "Gamma"],
      "c-m": ["MIS", "Missing"],
    },
    corporateGroups: [],
    jurisdictions: [{ code: "US", name: "United States" }],
    latestReviewedAt: "2026-12-25",
    bulkhead,
  };
}

export const SAMPLE_ENTITY_EXPOSURE_ROWS: readonly EntityUnifiedCoinRow[] = [
  {
    coinId: "usdc-circle",
    symbol: "USDC",
    name: "USD Coin",
    href: "/stablecoin/usdc-circle/",
    status: "active",
    isTokenizedFund: false,
    surfaces: ["custody-provider", "bridge-protocol"],
    confidence: "verified",
    hasCustodySurface: true,
    custodySharePct: 80,
    custodyShareBasis: "explicit-provider-share",
    custodyWholeBookSingleProvider: false,
    micaStatus: "authorized",
    geniusStatus: "official-application-pending",
  },
  {
    coinId: "eurc-circle",
    symbol: "EURC",
    name: "Euro Coin",
    href: "/stablecoin/eurc-circle/",
    status: "pre-launch",
    isTokenizedFund: false,
    surfaces: ["oracle-provider"],
    confidence: "probable",
    hasCustodySurface: false,
    custodySharePct: null,
    custodyShareBasis: "unmeasured",
    custodyWholeBookSingleProvider: false,
    micaStatus: null,
    geniusStatus: null,
  },
];

export const SAMPLE_ENTITY_INDIRECT_ROWS: readonly EntityExposedCoinRow[] = [
  {
    coinId: "bbqusdc-steakhouse-v2",
    symbol: "bbqUSDC",
    name: "Steakhouse USDC",
    href: "/stablecoin/bbqusdc-steakhouse-v2/",
    status: "active",
    isTokenizedFund: false,
    surfaces: ["custody-provider"],
    roles: ["lending-protocol"],
    exposureLayer: "borrower-collateral",
    confidence: "verified",
    sharePct: null,
    shareBasis: "unmeasured",
    wholeBookSingleProvider: false,
    micaStatus: null,
    geniusStatus: null,
  },
];

export function makeEntityOracleFeed(i: number, activeCount = 2): CanonicalOracleFeedEntry {
  const hex = i.toString(16).padStart(40, "0");
  const coinIds = Array.from({ length: activeCount }, (_, c) => `c-${i}-${c}`);
  return {
    feedKey: `feed:ethereum:0x${hex}`,
    chain: "ethereum",
    address: `0x${hex}`,
    providerEntityId: "chainlink",
    coinIds,
    activeCoinIds: coinIds,
    rawProviders: ["Chainlink"],
    pairLabel: i === 1 ? "ETH / USD" : `P${i} / USD`,
  };
}

export function makeEntityBorrowMarketRow(
  i: number,
  chain: "ethereum" | "base",
): EntityBorrowMarketDisplayRow {
  const addr = `0x${(i + 1).toString(16).padStart(40, "a")}`;
  return {
    coinId: `c-${i}`,
    symbol: `USD${i}`,
    name: `Dollar ${i}`,
    href: `/stablecoin/c-${i}/`,
    status: i === 0 ? "pre-launch" : "active",
    chainName: chain === "ethereum" ? "Ethereum" : "Base",
    explorerUrl: `https://etherscan.io/address/${addr}`,
    contractRoleLabel: "Vault contract",
    record: {
      coinId: `c-${i}`,
      protocolEntityId: "morpho",
      exposureKind: "lender-vault-collateral-book",
      chain,
      vaultOrMarketAddress: addr,
      measurementBasis: "eligible-menu-only",
      asOf: "2026-12-22",
      scoringRole: "non-scoring-informational",
      collateralClasses: ["btc-wrapper"],
      collateralAssets: ["WBTC", "wstETH", "cbBTC", "sUSDe", "PT-sUSDe"].map((label) => ({
        label,
        collateralClass: "btc-wrapper" as const,
        sharePct: null,
      })),
    },
  };
}
