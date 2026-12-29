import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { CHAIN_META, normalizeChainId } from "@shared/types/chain-identity";
import { YIELD_OPPORTUNITY_EXCLUSIONS } from "./yield-opportunity-exclusions";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { isMorphoNetYieldSourceKey } from "@shared/lib/yield-source-history";
import {
  MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS,
  PENDLE_SUPPLEMENTAL_FETCH_CADENCE_SEC,
  PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS,
  SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS,
} from "../yield-ranking-helpers";

// Verified Compound V3 Comets (baseToken, getUtilization, getSupplyRate, totalSupply
// verified live on-chain 2026-12-29 across Ethereum, Base, Arbitrum, and Optimism).
export const COMPOUND_V3_COMETS = [
  { stablecoinId: "usdc-circle", chain: "ethereum", comet: "0xc3d688B66703497DAA19211EEdff47f25384cdc3", symbol: "USDC" },
  { stablecoinId: "usdt-tether", chain: "ethereum", comet: "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840", symbol: "USDT" },
  { stablecoinId: "usds-sky", chain: "ethereum", comet: "0x5D409e56D886231aDAf00c8775665AD0f9897b56", symbol: "USDS" },
  { stablecoinId: "usdc-circle", chain: "base", comet: "0xb125E6687d4313864e53df431d5425969c15Eb2F", symbol: "USDC" },
  { stablecoinId: "usds-sky", chain: "base", comet: "0x2c776041ccFe903071AF44aa147368a9c8EEA518", symbol: "USDS" },
  { stablecoinId: "usdc-circle", chain: "arbitrum", comet: "0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA", symbol: "USDC" },
  { stablecoinId: "usdc-circle", chain: "arbitrum", comet: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf", symbol: "USDC" },
  { stablecoinId: "usdt-tether", chain: "arbitrum", comet: "0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07", symbol: "USDT" },
  { stablecoinId: "usdc-circle", chain: "optimism", comet: "0x2e44e174f7D53F0212823acC11C01A11d58c5bCB", symbol: "USDC" },
] as const;

// Aave V3 ABI pools beyond Aave V3 core (verified live 2026-12-29 via getReservesList & Multicall3).
export const SPARKLEND_POOL = {
  chain: "ethereum",
  venueProtocol: "sparklend",
  sourceKeyPrefix: "sparklend-onchain:",
  projectLabel: "SparkLend",
  poolAddress: "0xC13e21B648A5Ee794902342038FF3aDAB66BE987",
} as const;

export const HYPERLEND_POOL = {
  chain: "hyperevm",
  venueProtocol: "hyperlend-pooled",
  sourceKeyPrefix: "hyperlend-onchain:",
  projectLabel: "HyperLend",
  poolAddress: "0x00A89d7a5A02160f20150EbEA7a2b5E4879A1A8b",
  extraRpcUrls: [
    SUPPLY_RPC_DEFAULTS.hyperevm.rpcUrl,
    SUPPLY_RPC_DEFAULTS.hyperevm.fallbackRpcUrl,
  ],
} as const;

// Verified Aave V3 reserves (aave-address-book AaveV3Ethereum/Arbitrum/Base,
// 2026-09-27). Match these identities against the active tracked inventory.
export const AAVE_V3_PINNED_RESERVES = [
  { stablecoinId: "usdc-circle", chain: "ethereum", assetAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  { stablecoinId: "usdt-tether", chain: "arbitrum", assetAddress: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9" },
  { stablecoinId: "usdc-circle", chain: "base", assetAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
] as const;

// https://docs.somnia.network/settlement/somnialend/deployed-contracts
// Pool, receipt and underlying reconciled at finalized block 494655330.
export const SOMNIALEND_RESERVE = {
  stablecoinId: "usdso-somnia",
  chain: "somnia",
  symbol: "USDso",
  assetAddress: "0x00000022da000002656c64d9ea6011ea952d008a",
  assetDecimals: 18,
  venue: {
    venueProtocol: "somnialend",
    sourceKeyPrefix: "somnialend-onchain:",
    projectLabel: "SomniaLend",
    poolAddress: "0xec6758e6324c167db39b6908036240460a2b0168",
    aToken: "0x3a587605c9805d2306bf8093f71863de5aea3e86",
    rpcUrl: SUPPLY_RPC_DEFAULTS.somnia.rpcUrl,
  },
} as const;

interface SupplementalFamilyCapabilities {
  runner: "rate-limited" | "simple" | "rpc";
  requiresStablecoinPrices: boolean;
  requiresProviderClock: boolean;
}

/** Low-level membership, ordering, retention and source-key authority; no family runners. */
export const SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY = {
  morpho: {
    capabilities: { runner: "rate-limited", requiresStablecoinPrices: false, requiresProviderClock: true },
    required: true,
    fetchCadenceSec: null,
    staleThresholdSec: MORPHO_SUPPLEMENTAL_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "protocol-api:morpho-vault:", venueProtocol: "morpho-blue", chainSegmentIndex: 2 },
    ],
  },
  pendle: {
    capabilities: { runner: "rate-limited", requiresStablecoinPrices: false, requiresProviderClock: true },
    required: true,
    fetchCadenceSec: PENDLE_SUPPLEMENTAL_FETCH_CADENCE_SEC,
    staleThresholdSec: PENDLE_SUPPLEMENTAL_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "protocol-api:pendle:", venueProtocol: "pendle", chainSegmentIndex: 2 },
    ],
  },
  yearnKong: {
    capabilities: { runner: "simple", requiresStablecoinPrices: false, requiresProviderClock: true },
    required: true,
    fetchCadenceSec: null,
    staleThresholdSec: SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "protocol-api:yearn:", venueProtocol: "yearn", chainSegmentIndex: 2 },
      { prefix: "protocol-api:kong:", venueProtocol: "kong", chainSegmentIndex: 2 },
      { prefix: "protocol-api:k3:", venueProtocol: "k3", chainSegmentIndex: 2 },
    ],
  },
  beefy: {
    capabilities: { runner: "simple", requiresStablecoinPrices: false, requiresProviderClock: true },
    required: true,
    fetchCadenceSec: null,
    staleThresholdSec: SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "protocol-api:beefy:", venueProtocol: "beefy", chainSegmentIndex: 2 },
    ],
  },
  compoundV3: {
    capabilities: { runner: "rpc", requiresStablecoinPrices: false, requiresProviderClock: false },
    required: true,
    fetchCadenceSec: null,
    staleThresholdSec: SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "protocol-api:compound-v3-supply:", venueProtocol: "compound-v3", chainSegmentIndex: 2 },
    ],
  },
  aaveV3: {
    capabilities: { runner: "rpc", requiresStablecoinPrices: true, requiresProviderClock: false },
    required: true,
    fetchCadenceSec: null,
    staleThresholdSec: SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "aave-v3-onchain:", venueProtocol: "aave-v3", chainSegmentIndex: 1 },
      { prefix: SPARKLEND_POOL.sourceKeyPrefix, venueProtocol: SPARKLEND_POOL.venueProtocol, chainSegmentIndex: 1 },
      { prefix: HYPERLEND_POOL.sourceKeyPrefix, venueProtocol: HYPERLEND_POOL.venueProtocol, chainSegmentIndex: 1 },
      { prefix: SOMNIALEND_RESERVE.venue.sourceKeyPrefix, venueProtocol: SOMNIALEND_RESERVE.venue.venueProtocol, chainSegmentIndex: 1 },
    ],
  },
  roycoDawn: {
    capabilities: { runner: "simple", requiresStablecoinPrices: false, requiresProviderClock: false },
    required: true,
    fetchCadenceSec: null,
    staleThresholdSec: SUPPLEMENTAL_SOURCE_STALE_THRESHOLD_MS / 1000,
    routes: [
      { prefix: "royco-dawn:", venueProtocol: "royco-dawn", chainSegmentIndex: 1 },
    ],
  },
} as const satisfies Record<string, {
  capabilities: SupplementalFamilyCapabilities;
  required: boolean;
  fetchCadenceSec: number | null;
  staleThresholdSec: number;
  routes: readonly Omit<YieldSourceKeyRoute, "family">[];
}>;

export type SupplementalSourceFamilyKey = keyof typeof SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY;

export type SupplementalFamiliesWithRunner<Runner extends SupplementalFamilyCapabilities["runner"]> = {
  [K in SupplementalSourceFamilyKey]: typeof SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[K]["capabilities"]["runner"] extends Runner ? K : never
}[SupplementalSourceFamilyKey];

const registeredFamilies = Object.keys(
  SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY,
) as SupplementalSourceFamilyKey[];

// Keep all historical routes recognizable. A pool or asset hold never stops a family.
const heldProjects = new Set(YIELD_OPPORTUNITY_EXCLUSIONS
  .filter((hold) => !hold.assetSources && !hold.poolIds)
  .flatMap((hold) => hold.projects));

export const SUPPLEMENTAL_SOURCE_FAMILY_KEYS = registeredFamilies.filter((family) =>
  SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].routes.some((route) => !heldProjects.has(route.venueProtocol)),
);

export function activeSupplementalFamilies(requested?: readonly SupplementalSourceFamilyKey[]) {
  return requested?.filter((family) => SUPPLEMENTAL_SOURCE_FAMILY_KEYS.includes(family))
    ?? SUPPLEMENTAL_SOURCE_FAMILY_KEYS;
}

/** Price-dependent Aave runs only after the stablecoins producer; siblings keep their existing slots. */
export const INDEPENDENT_SUPPLEMENTAL_SOURCE_FAMILY_KEYS = SUPPLEMENTAL_SOURCE_FAMILY_KEYS.filter(
  (family) => !SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].capabilities.requiresStablecoinPrices,
);

/** Families whose retained snapshot gates the publication lane (partial-family-cache). */
export const REQUIRED_SUPPLEMENTAL_SOURCE_FAMILY_KEYS = SUPPLEMENTAL_SOURCE_FAMILY_KEYS.filter(
  (family) => SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].required,
);

export function getSupplementalFamilyStaleThresholdSec(family: SupplementalSourceFamilyKey): number {
  return SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].staleThresholdSec;
}

/**
 * Canonical source-key prefix routing table.
 *
 * Auto-discovered yield pools carry a `sourceKey` whose prefix identifies the
 * venue protocol, the supplemental fetch family, and where the chain segment
 * lives in the colon-delimited key. Three call sites used to re-implement this
 * prefix→{protocol, chain, family} mapping independently
 * (`inferVenueProtocol`, `inferVenueChain`, `getSupplementalCandidateFamily`);
 * they now all derive from this single table so a new family only needs one
 * edit here. See audit R-080. B29 (yield v8.43) added the standalone
 * first-party readers, which have no chain segment and no supplemental family.
 */
export interface YieldSourceKeyRoute {
  /** The literal `sourceKey` prefix this route matches. */
  prefix: string;
  /** Venue protocol attributed to the source (feeds venue-risk scoring). */
  venueProtocol: string;
  /**
   * Index of the chain segment when the key is split on ":". `null` for
   * standalone `protocol-api:<source>` / `onchain:<coinId>` keys, whose middle
   * segment is the source or coin id rather than a chain.
   */
  chainSegmentIndex: number | null;
  /**
   * Supplemental fetch family this prefix backfills (partial-family cache).
   * `null` for standalone readers: no supplemental family lane produces them, so
   * attributing one would inflate that family's freshness accounting (B29).
   */
  family: SupplementalSourceFamilyKey | null;
}

// Standalone and retired readers have no producing supplemental family. Match
// the specific yearn:ybold route before the family's broader yearn: prefix.
const YIELD_SOURCE_KEY_ROUTES: readonly YieldSourceKeyRoute[] = [
  ...[
    ...Object.values(OPTIONAL_YIELD_SOURCES).map((source) => ({
      routeOrder: source.routeOrder,
      prefix: source.sourceKey,
      venueProtocol: source.venueProtocol,
      chainSegmentIndex: isMorphoNetYieldSourceKey(source.sourceKey) ? 2 : null,
      family: null,
    })),
    { routeOrder: 1, prefix: "protocol-api:vaults-fyi:", venueProtocol: "vaults-fyi", chainSegmentIndex: 2, family: null },
    { routeOrder: 2, prefix: "protocol-api:bima-susbd", venueProtocol: "bima", chainSegmentIndex: null, family: null },
    { routeOrder: 3, prefix: "protocol-api:etherfuse-cetes-current-issuance", venueProtocol: "etherfuse", chainSegmentIndex: null, family: null },
    { routeOrder: 5, prefix: "protocol-api:ondo-usdy-oracle", venueProtocol: "ondo-yield-assets", chainSegmentIndex: null, family: null },
    { routeOrder: 5, prefix: "protocol-api:ondo-usdy-continuous-oracle", venueProtocol: "ondo-yield-assets", chainSegmentIndex: null, family: null },
    { routeOrder: 6, prefix: "protocol-api:midas-mmev-nav-oracle", venueProtocol: "midas-rwa", chainSegmentIndex: null, family: null },
    { routeOrder: 12, prefix: "onchain:bd-basedollar", venueProtocol: "base-dollar", chainSegmentIndex: null, family: null },
  ].sort((a, b) => a.routeOrder - b.routeOrder).map(({ routeOrder: _routeOrder, ...route }) => route),
  ...registeredFamilies.flatMap((family) =>
    SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].routes.map((route) => ({ ...route, family })),
  ),
];

export function resolveYieldSourceKeyRoute(
  sourceKey: string | null | undefined,
): YieldSourceKeyRoute | null {
  if (!sourceKey) return null;
  return YIELD_SOURCE_KEY_ROUTES.find((route) => sourceKey.startsWith(route.prefix)) ?? null;
}

export function isSupplementalVaultYieldSource(sourceKey: string): boolean {
  const family = resolveYieldSourceKeyRoute(sourceKey)?.family;
  return family != null && SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY[family].capabilities.requiresProviderClock;
}

export function requiresYieldProviderObservationClock(source: { dataSource: string; sourceKey: string }): boolean {
  const sourceKey = source.sourceKey.replace(/^linked-variant:[^:]+:/, "");
  return source.dataSource === "defillama" || source.dataSource === "defillama-auto"
    || sourceKey === OPTIONAL_YIELD_SOURCES.ybold.sourceKey
    || isMorphoNetYieldSourceKey(sourceKey) || isSupplementalVaultYieldSource(sourceKey);
}

/** Provider identifiers (including Move types and bank denoms) can be case sensitive. */
export function canonicalSupplementalAddress(chain: string, address: string): string {
  const trimmed = address.trim();
  return CHAIN_META[normalizeChainId(chain) ?? ""]?.type === "evm"
    ? canonicalEvmAddress(trimmed) ?? trimmed
    : trimmed;
}

// Reviewed V2 selectors bound the incremental requests in the existing
// Morpho budget. Directory membership, tracked deposit identity, fresh token
// prices and live APY history were verified on Morpho REST (2026-12-29).
export const MORPHO_V2_VAULTS: ReadonlyMap<string, string> = new Map([
  ["8453:0x08cc279532f159bdb450ebc0baf6562f585ded58", "mxnb-juno"],
  ["1:0x7873f890a3eec30909bdb2cf65c4fa70db905aac", "wbrl-ripio"],
  ["42161:0x7bfde3a7bd346da92521d384563f89bb45de1f60", "eure-monerium"],
  ["8453:0xbeef00a299ae1784fb7740d2d469f60a1e015fe9", "xsgd-straitsx"],
  ["1:0xbeeffabcd0db09589dd21854aa760c52ab4bf04f", "tgbp-tokenised"],
  // #2936 curated high-value Morpho V2 vaults:
  ["8453:0x94af495de1f56aa5576deb17986bdcee5dd9778d", "eurc-circle"],
  ["1:0x32401b9fb79065bc15949de0bd43927492f02f0c", "ausd-agora"],
  ["1:0x038d362028f89bcea7f598afb8d6ff44b0a16708", "frxusd-frax"],
  ["42161:0x390c1bb01f3f627144a40617e287d4ce3d5abcfa", "usdg-paxos"],
  ["1:0x98b102d24b5d03f8d840843b0c7dd98d439ac443", "xaut-tether"],
]);
