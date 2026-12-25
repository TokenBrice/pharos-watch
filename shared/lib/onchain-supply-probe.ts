import { isEvmAddress } from "./evm-address";
import { startOfUtcDaySec } from "./time-buckets";
import { CHAIN_META } from "../types/chain-identity";
import { SFRAX_HALTED_CHAIN_LIABILITIES } from "../types/sfrax-supply";
import type { StablecoinMeta } from "../types/stablecoin-meta-schemas";
import type { SupplyObservedAtKind, SupplyUnavailableReason } from "../types/supply";
import { PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "./chain-rpc-registry";
import { chainSupplyReconciles } from "./chains/circulating";
import { HYPEREVM_HISTORY_RPC_URL } from "./evm-rpc-capabilities";
import { isFixedDecimalDeployment } from "./deployment-amounts";
import { CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS } from "./onchain-supply-excluded-representations";
import { isKinesisWrapperSupplyId, SUPPLY_PERIMETER_CHANGES } from "./supply-perimeter-changes";
import { XrplIssuedCurrencyAmountSchema } from "../types/deployment-amounts";

export type OnchainSupplyContract = NonNullable<StablecoinMeta["contracts"]>[number];
export const NAV_SUPPLY_LEDGER_FRESHNESS = { maxAgeSec: 600, maxFutureSkewSec: 60 } as const;

export interface CuratedOnchainSupplyContractConfig {
  chain: string;
  /** Exact deployment when a chain hosts multiple independently issued registers. */
  address?: string;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  /** Issuer-documented operational holders excluded by XRPL gateway_balances. */
  hotwallet?: readonly string[];
  /** Explicit classic Stellar asset code when catalog metadata stores only the bare issuer G-account. */
  stellarAssetCode?: string;
  /** Issuer-documented Solana pre-mint/treasury SPL token accounts subtracted atomically at the same finalized slot. */
  excludedTokenAccounts?: readonly string[];
  /** A Token-2022 mint whose scaled-UI multiplier, read in the same account snapshot, turns raw units into tokens. */
  scaledUi?: true;
  /** Tokens issued here, or minted after a burn on the plan's `canonicalSupplyChain`: they come on top of its supply instead of out of it. */
  addsToCanonical?: true;
  /** Issuer or protocol wallets identified by public evidence, subtracted from this EVM leg at its own pinned block, or from an XPR leg right after its supply. */
  excludedHolders?: readonly string[];
  /** Their deposits in an EVM contract that keeps its own books, read as `selector(holder)` in token units at the same block. */
  excludedDeposits?: readonly { contract: string; selector: string; holder: string }[];
  /**
   * More issuer or protocol wallets, reviewed like `excludedHolders`, through which that stock is minted or burned.
   * Their mints and burns leave Mint/Burn flows, as those of `excludedHolders` do; their balance stays counted.
   */
  flowOnlyHolders?: readonly string[];
  /**
   * Some reviewed native deployments are live with zero supply. Keep this
   * opt-in so ordinary aggregate paths still fail closed on empty reads.
   */
  allowZeroSupply?: boolean;
}

function supplyProbeChain(
  chain: keyof typeof SUPPLY_RPC_DEFAULTS,
  overrides: Omit<ReviewedOnchainSupplyDeployment, "chain"> = {},
): ReviewedOnchainSupplyDeployment {
  return { chain, ...SUPPLY_RPC_DEFAULTS[chain], ...overrides };
}

function plainDeployments(...chains: string[]): ReviewedOnchainSupplyDeployment[] {
  return chains.map((chain) => ({ chain }));
}

function defaultDeployments(...chains: (keyof typeof SUPPLY_RPC_DEFAULTS)[]): ReviewedOnchainSupplyDeployment[] {
  return chains.map((chain) => supplyProbeChain(chain));
}

export interface CuratedAggregateOnchainSupplyContract {
  config: CuratedOnchainSupplyContractConfig;
  contract: OnchainSupplyContract;
}

export const ZEPHYR_ZSD_ASSET_ID = "zsd-zephyr-protocol";
export const ZEPHYR_ZYS_ASSET_ID = "zys-zephyr-protocol";

// Shared by Starknet contract addresses (felts: hex, up to 252 bits, usually
// written zero-padded to 64 nibbles) and Aptos-framework fungible-asset metadata
// addresses (32-byte account ids, leading zeros customarily trimmed). All use
// a 0x prefix followed by at most 64 nibbles.
const HEX32_ADDRESS_RE = /^0x[0-9a-fA-F]{1,64}$/;
// ICP canister ids are 10-byte principals in base32-with-CRC text form, i.e.
// four groups of five characters plus a three-character tail. Longer
// self-authenticating (user) principals are deliberately rejected.
// eslint-disable-next-line security/detect-unsafe-regex -- anchored fixed-width principal pattern; finite quantifiers, no backtracking risk.
const ICP_CANISTER_ID_RE = /^[a-z2-7]{5}(-[a-z2-7]{5}){3}-[a-z2-7]{3}$/;

/**
 * Supply-read families the probe lanes can dispatch. EVM and Solana are the
 * original two; Starknet and ICP were added so non-EVM legs can join
 * fail-closed curated aggregates instead of poisoning them.
 */
export const EEARN_SUI_COIN_TYPE = "0x34469c8accdd673df02600265cbbad3688577f0e716866e257f88d448d463492::eearn::EEARN";
export const XAUM_SUI_COIN_TYPE = "0x9d297676e7a4b771ab023291377b2adfaa4938fb9080b8d12430e4b108b836a9::xaum::XAUM";

export type OnchainSupplyProbeFamily = "evm" | "solana" | "movement" | "aptos" | "starknet" | "icp" | "sui" | "stellar" | "xrpl" | "xpr" | "tron" | "cardano";

const NON_EVM_PROBE_FAMILY_BY_CHAIN: Readonly<Record<string, OnchainSupplyProbeFamily>> = {
  solana: "solana",
  movement: "movement",
  aptos: "aptos",
  starknet: "starknet",
  icp: "icp",
  stellar: "stellar",
  xrpl: "xrpl",
  xpr: "xpr",
  tron: "tron",
  cardano: "cardano",
};

/** Owner-reviewed current-token-stock perimeter; pending/retired claims are separate diagnostics. */
export const SFRAX_STOCK_PERIMETER = {
  assetId: "sfrax-frax",
  haltedChains: SFRAX_HALTED_CHAIN_LIABILITIES,
  contracts: [
    { chain: "ethereum", address: "0xa663b02cf0a4b149d2ad41910cb81e23e1c41c32", decimals: 18 },
    { chain: "arbitrum", address: "0xe3b3fe7bca19ca77ad877a5bebab186becfad906", decimals: 18 },
    { chain: "avalanche", address: "0x3405e88af759992937b84e58f2fe691ef0eea320", decimals: 18 },
    { chain: "base", address: "0xe4796ccb6bb5de2290c417ac337f2b66ca2e770e", decimals: 18 },
    { chain: "blast", address: "0xe4796ccb6bb5de2290c417ac337f2b66ca2e770e", decimals: 18 },
    { chain: "bsc", address: "0xa63f56985f9c7f3bc9ffc5685535649e0c1a55f3", decimals: 18 },
    { chain: "fraxtal", address: "0x5bff88ca1442c2496f7e475e9e7786383bc070c0", decimals: 18, ...SUPPLY_RPC_DEFAULTS.fraxtal },
    { chain: "metis", address: "0xe4796ccb6bb5de2290c417ac337f2b66ca2e770e", decimals: 18, ...SUPPLY_RPC_DEFAULTS.metis },
    { chain: "optimism", address: "0x2dd1b4d4548accea497050619965f91f78b3b532", decimals: 18 },
    { chain: "solana", address: "DnVyztLHnDyTqL3xfPYF9Uqpgrhcxphn6e31sVAwtg6K", decimals: 9 },
  ],
  oftAdapter: "0xe4796ccb6bb5de2290c417ac337f2b66ca2e770e",
  migratedStandardBridge: "0x34c0bd5877a5ee7099d0f5688d65f4bb9158bde2",
  migratedRemoteToken: "0xfc00000000000000000000000000000000000008",
  migratedL1Token: "0xcf62f905562626cfcdd2261162a51fd02fc9c5b6",
  // Included in native stock. No sFRAX-specific protocol-owned exclusion is reviewed.
  compoundHolder: "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840",
  ferries: [
    { chain: "arbitrum", key: "arbitrumFerry", native: "0x2453b1fbd17cea069a31c9d16a27f4f93a85cc0d", remote: "0x1b0b9991df27a4f2847478127d51fb29883882f5" },
    { chain: "avalanche", key: "avalancheFerry", native: "0x59ae66fb395893e3fd965adb06a52d06c49df8a9", remote: "0x0304a365c0fbb4b1ad423887861b9b69a5f0c00e" },
    { chain: "bsc", key: "bscFerry", native: "0xe3e7f354ac948ceba925181c81618d7c9b3da8c9", remote: "0x5e8422345238f34275888049021821e8e08caa1f" },
    { chain: "optimism", key: "optimismFerry", native: "0x9694dcf5b6ccf6216b05fe64945f62603e2d2367", remote: "0xd1738eb733a636d1b8665f48bc8a24da889c2562" },
  ],
  historicalNativeFerries: [
    { chain: "fraxtal", key: "historicalFraxtalFerry", native: "0x2b4864c2f2a2c275c6c66b90a2ae6be9fa9cbe47", targetToken: "0xfc00000000000000000000000000000000000008" },
    // Halted destination is outside active float. Measure L1 custody; do not invent its L2 zero or pending outcome.
    { chain: "polygon-zkevm", key: "retiredZkevmFerry", native: "0x602ccfee6b4ba8eb5e35cf26e05fdede379e578e", targetToken: "0x2c37fb628b35dfdfd515d41b0caae11b542773c3" },
  ],
  solanaMintAuthority: "3BcysJF4fQx86fVTDTBGNpZyRpeMyTF8XsuvPHJQuP3V",
  solanaProgram: "DBQQ2NrApPx8uarKmBtZGTg6jsPk4ya2Mi2hRKZvV2tY",
} as const;

export function isSfraxStockContractRoster(meta: Pick<StablecoinMeta, "id" | "contracts">): boolean {
  return meta.id === SFRAX_STOCK_PERIMETER.assetId
    && meta.contracts?.length === SFRAX_STOCK_PERIMETER.contracts.length
    && SFRAX_STOCK_PERIMETER.contracts.every((expected) => meta.contracts?.some((actual) =>
      isFixedDecimalDeployment(actual) && actual.chain === expected.chain
      && (expected.chain === "solana" ? actual.address === expected.address : actual.address.toLowerCase() === expected.address)
      && actual.decimals === expected.decimals));
}

// Default refusal remains until the same run produces an admitted, complete
// current-token-stock observation. It is not a blanket acceptance of restored rows.
const REVIEWED_ONCHAIN_SUPPLY_HOLDS: Readonly<Record<string, SupplyUnavailableReason>> = {
  [SFRAX_STOCK_PERIMETER.assetId]: "economic-float-unreconciled",
  // sBOLD was exploited on 2026-11-18 (Ethereum block 26441936): about 4.4e19
  // shares now claim about 4.5 BOLD, so its token stock is no economic float.
  // K3 Capital paused the vault; remove once K3 restores it.
  "sbold-k3-capital": "economic-float-unreconciled",
};

export function getOnchainSupplyHoldReason(assetId: string): SupplyUnavailableReason | null {
  return Object.prototype.hasOwnProperty.call(REVIEWED_ONCHAIN_SUPPLY_HOLDS, assetId)
    ? REVIEWED_ONCHAIN_SUPPLY_HOLDS[assetId] : null;
}

export { isOnchainSupplyPartitionExcluded } from "./supply";

export function prefersOnChainSupplyMcap(meta: Pick<StablecoinMeta, "id">): boolean {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.preferMcap === true;
}

/** Reviewed plans whose legs must publish their own pinned state clock (R6), never the run clock. */
export function requiresOnchainSupplyStateClock(id: string): boolean {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[id]?.requireStateClock === true;
}

/** The chain whose vault the asset price quotes, for plans whose legs each have their own ERC-4626 rate. */
export function shareRateQuoteChain(id: string): string | undefined {
  const plan = REVIEWED_ONCHAIN_SUPPLY_PLANS[id];
  return plan?.shareRates === "erc4626" ? plan.aggregateContracts?.[0]?.chain : undefined;
}

export function isPinnedNativeSharesWorkflow(meta: Pick<StablecoinMeta, "id">): boolean {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.nativeWorkflow === "pinned-native-shares";
}

interface StrictCanonicalNativeSpec {
  supplySource: SupplementalOnChainSupplySource;
  pegBucket: string;
}

const STRICT_CANONICAL_NATIVE_SPEC_BY_ID: Readonly<Record<string, StrictCanonicalNativeSpec>> = {
  "wtgxx-wisdomtree": { supplySource: "onchain-total-supply", pegBucket: "peggedUSD" },
  "tbill-openeden": { supplySource: "onchain-circulating-supply", pegBucket: "peggedUSD" },
  "cetes-etherfuse": { supplySource: "onchain-total-supply", pegBucket: "peggedMXN" },
  "jltxx-jpmorgan": { supplySource: "onchain-total-supply", pegBucket: "peggedUSD" },
};

/** Reviewed native plans whose current supply must come from canonical native publication, never provider history. */
export function requiresCanonicalNativeSupply(meta: Pick<StablecoinMeta, "id">): boolean {
  if (isPinnedNativeSharesWorkflow(meta)) return true;
  return prefersOnChainSupplyMcap(meta) && !isKinesisWrapperSupplyId(meta.id);
}

/** Preferred canonical plans whose reads are state-clocked admit only a clocked native packet downstream too. */
function isStateClockedPreferredNativePlan(meta: Pick<StablecoinMeta, "id">): boolean {
  return requiresOnchainSupplyStateClock(meta.id) && prefersOnChainSupplyMcap(meta) && !isKinesisWrapperSupplyId(meta.id);
}

/**
 * State-clocked preferred plans whose reader already pinned every leg before packets carried
 * `supplyObservedAtKind` (Pricing v7.2), so their unmarked publication still names a pinned clock.
 * ZCHF and EURI stamped the run clock before v7.2 and the Wave 2 checkpoints published DefiLlama
 * rows, so any later enrollment admits only a packet the pinned reader marked.
 */
const UNMARKED_PINNED_STATE_CLOCK_PLAN_IDS: ReadonlySet<string> = new Set([
  "buidl-blackrock", "eurc-circle", "eurcv-societe-generale-forge", "brla-brla-digital", "wm-m0",
]);

/** Clocked and pinned native plans must carry an original observation clock, never cache write timestamps. */
export function requiresOriginalSupplyObservedAt(meta: Pick<StablecoinMeta, "id">): boolean {
  return isPinnedNativeSharesWorkflow(meta)
    || Object.prototype.hasOwnProperty.call(STRICT_CANONICAL_NATIVE_SPEC_BY_ID, meta.id)
    || isStateClockedPreferredNativePlan(meta);
}

export function getStrictCanonicalNativePegBucket(meta: Pick<StablecoinMeta, "id">): string | null {
  return STRICT_CANONICAL_NATIVE_SPEC_BY_ID[meta.id]?.pegBucket ?? null;
}

export function hasValidOriginalSupplyObservedAt(
  observedAt: number | null | undefined,
  nowSec: number,
): observedAt is number {
  return typeof observedAt === "number"
    && Number.isSafeInteger(observedAt)
    && observedAt > 0
    && Number.isFinite(nowSec)
    && observedAt <= nowSec;
}

/** A plan that leaves out reviewed issuer or protocol stock never publishes or restores a gross total. */
export function leavesOutReviewedStock(stablecoinId: string): boolean {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[stablecoinId]?.aggregateContracts
    ?.some((leg) => leg.excludedHolders != null || leg.excludedDeposits != null || leg.excludedTokenAccounts != null) ?? false;
}

export function isAdmittedCanonicalNativeSupplySource(
  meta: Pick<StablecoinMeta, "id">,
  supplySource: string | null | undefined,
): boolean {
  const strict = STRICT_CANONICAL_NATIVE_SPEC_BY_ID[meta.id];
  if (strict) return supplySource === strict.supplySource;
  if (isPinnedNativeSharesWorkflow(meta)) return supplySource === "onchain-total-supply";
  // A provider row (an undated DefiLlama cap before cutover) is never a clocked native packet.
  if (isStateClockedPreferredNativePlan(meta)) {
    return supplySource === "onchain-circulating-supply" || (supplySource === "onchain-total-supply" && !leavesOutReviewedStock(meta.id));
  }
  if (prefersOnChainSupplyMcap(meta) && !isKinesisWrapperSupplyId(meta.id)) {
    return supplySource !== "coingecko-fallback" && supplySource !== "onchain-supply-withheld";
  }
  return true;
}

interface StrictNativeSupplyPacketLike {
  id: string;
  price?: number | null;
  supplySource?: string;
  supplyObservedAt?: number | null;
  supplyObservedAtKind?: SupplyObservedAtKind;
  supplyUnavailableReason?: string;
  circulating?: Record<string, number>;
  circulatingNative?: number | null;
  valuationPriceUsd?: number | null;
  chainCirculating?: Record<string, {
    chainId?: string;
    current?: number | null;
    circulatingPrevDay?: number | null;
    circulatingPrevWeek?: number | null;
    circulatingPrevMonth?: number | null;
  }>;
}

/** Single packet-integrity authority for pinned-native-shares restoration and detail overlay. */
function hasReconciledPinnedNativeSharesPacket(
  asset: StrictNativeSupplyPacketLike,
  meta: Pick<StablecoinMeta, "id" | "contracts"> | undefined,
  nowSec: number,
): boolean {
  if (!meta || !isPinnedNativeSharesWorkflow(meta) || !meta.contracts?.length) return false;
  if (asset.supplySource !== "onchain-total-supply" || asset.supplyUnavailableReason) return false;
  if (!hasValidOriginalSupplyObservedAt(asset.supplyObservedAt, nowSec)) return false;
  const expectedPegBucket = STRICT_CANONICAL_NATIVE_SPEC_BY_ID[meta.id]?.pegBucket;
  const buckets = Object.entries(asset.circulating ?? {});
  if (buckets.length !== 1 || (expectedPegBucket && buckets[0][0] !== expectedPegBucket)) return false;
  const [, aggregateSupply] = buckets[0];
  if (typeof aggregateSupply !== "number" || !Number.isFinite(aggregateSupply) || aggregateSupply <= 0) return false;

  const expectedByLabel = new Map<string, string>();
  for (const contract of meta.contracts) {
    const label = CHAIN_META[contract.chain]?.name ?? contract.chain;
    if (expectedByLabel.has(label)) return false;
    expectedByLabel.set(label, contract.chain);
  }
  const rows = asset.chainCirculating;
  if (!rows) return false;
  const rowEntries = Object.entries(rows);
  if (rowEntries.length !== expectedByLabel.size) return false;
  let chainSum = 0;
  for (const [label, row] of rowEntries) {
    const expectedChainId = expectedByLabel.get(label);
    if (!expectedChainId || !row || row.chainId !== expectedChainId) return false;
    if (typeof row.current !== "number" || !Number.isFinite(row.current) || row.current <= 0) return false;
    for (const hist of [row.circulatingPrevDay, row.circulatingPrevWeek, row.circulatingPrevMonth]) {
      if (hist != null && (typeof hist !== "number" || !Number.isFinite(hist) || hist < 0)) return false;
    }
    chainSum += row.current;
  }
  if (!Number.isFinite(chainSum) || !chainSupplyReconciles(chainSum, aggregateSupply)) return false;

  if (typeof asset.circulatingNative !== "number" || !Number.isFinite(asset.circulatingNative) || asset.circulatingNative <= 0) {
    return false;
  }
  if (typeof asset.valuationPriceUsd !== "number" || !Number.isFinite(asset.valuationPriceUsd) || asset.valuationPriceUsd <= 0) {
    return false;
  }
  const implied = asset.circulatingNative * asset.valuationPriceUsd;
  if (!Number.isFinite(implied) || !chainSupplyReconciles(implied, aggregateSupply)) return false;
  return true;
}

/**
 * Shared roster, chain-ID, allowed-zero, peg-bucket and clock check for strict native supply plans.
 * State-clocked preferred plans get the original pinned-clock check only: their source is gated by
 * isAdmittedCanonicalNativeSupplySource and their roster by the curated-aggregate restore check.
 * A valid timestamp alone is not a state clock: the packet must carry the pinned reader's marker.
 */
export function hasReconciledStrictNativeSupplyPacket(
  asset: StrictNativeSupplyPacketLike,
  meta: Pick<StablecoinMeta, "id" | "contracts"> | undefined,
  nowSec: number,
): boolean {
  if (!meta) return false;
  if (isPinnedNativeSharesWorkflow(meta)) return hasReconciledPinnedNativeSharesPacket(asset, meta, nowSec);
  const spec = STRICT_CANONICAL_NATIVE_SPEC_BY_ID[meta.id];
  if (!spec) {
    return !isStateClockedPreferredNativePlan(meta) || (hasValidOriginalSupplyObservedAt(asset.supplyObservedAt, nowSec)
      && (asset.supplyObservedAtKind === "pinned-state" || UNMARKED_PINNED_STATE_CLOCK_PLAN_IDS.has(meta.id)));
  }
  if (asset.supplySource !== spec.supplySource || asset.supplyUnavailableReason) return false;
  if (!hasValidOriginalSupplyObservedAt(asset.supplyObservedAt, nowSec)) return false;
  const buckets = Object.entries(asset.circulating ?? {});
  if (buckets.length !== 1 || buckets[0][0] !== spec.pegBucket) return false;
  const [, aggregateSupply] = buckets[0];
  if (typeof aggregateSupply !== "number" || !Number.isFinite(aggregateSupply) || aggregateSupply <= 0) return false;
  const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
  if (!selected?.length) return false;
  const expectedByLabel = new Map<string, { chainId: string; allowZeroSupply: boolean }>();
  for (const { config, contract } of selected) {
    const label = CHAIN_META[contract.chain]?.name ?? contract.chain;
    const prev = expectedByLabel.get(label);
    if (prev && prev.chainId !== contract.chain) return false;
    expectedByLabel.set(label, {
      chainId: contract.chain,
      allowZeroSupply: prev ? (prev.allowZeroSupply && config.allowZeroSupply === true) : config.allowZeroSupply === true,
    });
  }
  const rows = asset.chainCirculating;
  if (!rows) return false;
  const rowEntries = Object.entries(rows);
  if (rowEntries.length !== expectedByLabel.size) return false;
  let chainSum = 0;
  for (const [label, row] of rowEntries) {
    const expected = expectedByLabel.get(label);
    if (!expected || !row || row.chainId !== expected.chainId) return false;
    if (typeof row.current !== "number" || !Number.isFinite(row.current)) return false;
    if (expected.allowZeroSupply ? row.current < 0 : row.current <= 0) return false;
    for (const hist of [row.circulatingPrevDay, row.circulatingPrevWeek, row.circulatingPrevMonth]) {
      if (hist != null && (typeof hist !== "number" || !Number.isFinite(hist) || hist < 0)) return false;
    }
    chainSum += row.current;
  }
  return Number.isFinite(chainSum) && chainSum > 0 && chainSupplyReconciles(chainSum, aggregateSupply);
}

/** Non-commodity preferred-native plans run through the shared fiat-cg native-supply lane. */
export function prefersReviewedNativeFiatSupply(
  meta: Pick<StablecoinMeta, "id" | "flags">,
): boolean {
  return meta.flags.pegCurrency !== "GOLD"
    && meta.flags.pegCurrency !== "SILVER"
    && prefersOnChainSupplyMcap(meta);
}

export { isKinesisWrapperSupplyId };

/** Provider supply backfills must not overwrite or fill on/after a preferred native-stock or missing-chain cutover day. */
export function isProviderBackfillFencedByNativeCutover(stablecoinId: string, snapshotDateSec: number): boolean {
  const plan = REVIEWED_ONCHAIN_SUPPLY_PLANS[stablecoinId];
  if (!plan || (plan.preferMcap !== true && plan.nativeWorkflow == null && plan.missingLegs == null)) return false;
  return SUPPLY_PERIMETER_CHANGES.some((change) =>
    change.stablecoinId === stablecoinId && snapshotDateSec >= Math.floor(change.changedAt / 86_400) * 86_400);
}

export type SupplementalOnChainSupplySource = "onchain-total-supply" | "onchain-circulating-supply";

export interface OnChainSupplyExclusionConfig {
  chain: string;
  holderAddresses: string[];
  supplySource: SupplementalOnChainSupplySource;
  historicalBackfillStartDay?: number;
}

interface ReviewedOnchainSupplyDeployment extends CuratedOnchainSupplyContractConfig {
  /** Explicit permission for additive dropout repair, independent of aggregate readability. */
  dropoutRepair?: "registry";
  reader?: "buidl-aptos" | "xdai-native";
}

/**
 * A natively issued chain that the list provider leaves out (ADR-8(e)). It is read at a pinned block and added to the
 * provider's total only while the provider has no row for it.
 */
interface ReviewedMissingLeg
  extends Pick<CuratedOnchainSupplyContractConfig, "chain" | "rpcUrl" | "fallbackRpcUrl" | "excludedHolders"> {
  /** Our chain id for the row the provider would file this deployment under, when it differs from `chain`. */
  providerChain?: string;
}

interface ReviewedOnchainSupplyPlan {
  /** Added to a provider total, unlike every other field here, which replaces or repairs one. */
  missingLegs?: readonly ReviewedMissingLeg[];
  aggregateContracts?: readonly ReviewedOnchainSupplyDeployment[];
  repairContracts?: readonly ReviewedOnchainSupplyDeployment[];
  preferMcap?: boolean;
  canonicalSupplyChain?: string;
  /** Registered deployments left out of the count: unreadable, or not shown to be circulating. Never an observed zero. */
  unreadableDeployments?: readonly { chain: string; address: string }[];
  escrowResidual?: CuratedAggregateEscrowResidualConfig;
  excludedBalances?: OnChainSupplyExclusionConfig;
  nativeWorkflow?: "hive-debt" | "zephyr-scanner" | "pinned-native-shares";
  /**
   * Every leg must date its supply at its own pinned state (EIP-1898 block hash with a
   * closing header recheck, finalized Solana slot or Stellar ledger close), never the run clock.
   * Enable only after each leg's routed endpoints have been proven pin-capable.
   */
  requireStateClock?: boolean;
  /**
   * Every leg is a separate ERC-4626 vault with its own share price, and the asset price quotes the
   * first leg's vault. Each leg is valued by its own convertToAssets rate, read at its pinned block.
   * The legs' underlying tokens must have the same decimals: rates are compared without rescaling.
   */
  shareRates?: "erc4626";
}

/** Ripio's minting and distribution wallets, which DefiLlama reports as unreleased. */
const RIPIO_UNRELEASED_WALLETS = ["0xb6c9e6451a4b4f65249f60de4fd12da1088a2807", "0x7e3022272b9d6386eb36569c8e5b7a2457d48d5c"];

/** Agora's key account for AUSD it holds back, the same address on six chains. */
const AGORA_RESERVE_WALLET = "0x080f646713bce0da8c08770d407818de47639cf5";

/** Reviewed deployment stock, accounting and supply preference, owned together per asset. */
export const REVIEWED_ONCHAIN_SUPPLY_PLANS: Readonly<Record<string, ReviewedOnchainSupplyPlan>> = {
  // Reviewed 2026-11-12: issuer-identified native share registers. Verified EVM
  // bridges burn source shares and issue destination shares, not lock/mint.
  // Non-EVM bridge accounting and a complete issuer-escrow census are unverified;
  // issuer share-class identity supports addition, not a universal no-escrow claim.
  // https://public-feed.securitize.io/asset-info?symbol=BUIDL
  // Both Ethereum classes are independent six-decimal registers; sum them once.
  // Six-decimal shares: ETH 170,226,737.157549 + I-class 144,103,743.045100
  // (26399392); BSC 277,532,492.635 (133176007); OP 26,575,157.77 (159446793);
  // ARB 12,630,305.63 (523586559); AVAX 356,359,217.49 (100119134);
  // Polygon 10,478,611.20 (97192152); SOL 483,827,334.40 (slot 468558788);
  // Aptos 157,418,928.49 (version 8018167035); Tempo 17,174,363.99 (48676770).
  // Sum 1,656,326,891.807649: last DL stock plus its omitted Tempo leg.
  // Tempo's +12,422.08 since reviewed block 47370052 reconciles to five mints
  // before Nov 11; the list-specific exclusion remains valid for list repair.
  // Reviewed 2026-12-24: the same issuer feed lists a six-decimal ADI Chain class,
  // 299,763.23 at block 2325918 on two operators, with no bridge address.
  // Every zero or unreadable leg rejects the aggregate under current readers.
  // A genuinely redeemed-to-zero class requires a reviewed plan change.
  "buidl-blackrock": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", address: "0x7712c34205737192402172409a8f7ccef8aa2aec" },
      { chain: "ethereum", address: "0x6a9da2d710bb9b700acde7cb81f10f1ff8c89041" },
      { chain: "bsc" }, { chain: "optimism" }, { chain: "arbitrum" },
      { chain: "avalanche" }, { chain: "polygon" }, { chain: "solana" },
      supplyProbeChain("aptos", { reader: "buidl-aptos" }), ...defaultDeployments("tempo", "adi"),
    ],
  },
  "hbd-hive": { nativeWorkflow: "hive-debt" },
  // The registry identities cover the Ethereum wrappers, not the native programs.
  "kau-kinesis": { preferMcap: true, requireStateClock: true, aggregateContracts: [{ chain: "ethereum", allowZeroSupply: true }] },
  "kag-kinesis": { preferMcap: true, requireStateClock: true, aggregateContracts: [{ chain: "ethereum", allowZeroSupply: true }] },
  [ZEPHYR_ZSD_ASSET_ID]: { nativeWorkflow: "zephyr-scanner" },
  [ZEPHYR_ZYS_ASSET_ID]: { nativeWorkflow: "zephyr-scanner" },
  // Reviewed 2026-11-27: WisdomTree WTGXX independent issuer-native deployments
  // across six EVM chains, Stellar classic WTGX (anchored to WTGXX per
  // stellar.wisdomtree.com/.well-known/stellar.toml; composite address avoids
  // stellarAssetCode), and Solana Token-2022. No lock/mint bridge exists.
  // Pinned 2026-11-27 total: 675,440,887.67 WTGXX (ETH 657.93M, ARB 14.06M,
  // Stellar 1.82M, AVAX 0.91M, SOL 0.57M, BASE 0.15M, PLUME 1.08, OP 1.00).
  // Reviewed 2026-12-23: WisdomTree's FAQ also names Tempo, a native TIP-20 (6 dec) with
  // 1,500,007 WTGXX at block 55173732.
  "wtgxx-wisdomtree": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("arbitrum", "avalanche", "base", "ethereum"),
      { chain: "optimism", allowZeroSupply: true },
      supplyProbeChain("plume", { allowZeroSupply: true }),
      ...plainDeployments("stellar", "solana"),
      supplyProbeChain("tempo"),
    ],
  },
  // Reviewed 2026-11-27: OpenEden TBILL independent issuer-native deployments
  // across Ethereum (6 dec), Arbitrum (6 dec, observed 0), Solana Token-2022
  // (6 dec, observed 0), XRPL TBL (excluding operational hotwallet
  // rB56JZWRKvpWNeyqM3QYfZwW4fS9YEyPWM holding 9.89B pre-mint inventory), and
  // BNB Chain v3 (18 dec, 89.07% of supply). No lock/mint bridge exists.
  // Pinned 2026-11-27 total: 244,691,376.54 TBILL ($285.07M at $1.16500612 NAV).
  "tbill-openeden": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "solana", allowZeroSupply: true },
      supplyProbeChain("xrpl", { hotwallet: ["rB56JZWRKvpWNeyqM3QYfZwW4fS9YEyPWM"] }),
      { chain: "bsc" },
    ],
  },
  // Reviewed 2026-11-27: Etherfuse CETES six-chain additive census (Solana
  // Token-2022 + Base/Polygon/Monad/Avalanche burn-and-mint LayerZero OFTs +
  // Stellar Horizon including Soroban SAC contracts_amount). Pinned 2026-11-27
  // sum (66,717,804.69 CETES) reconciles within 0.0046% of Etherfuse
  // /lookup/stablebonds netAmountDecimal (66,720,810.36) and 0.187% of BHR Mexico
  // 2026-11-25 attestation (66,593,867.42); no Solana treasury exclusion applies.
  // CoinGecko circulating_supply (~13.0M) omits Stellar.
  "cetes-etherfuse": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("solana", "base", "polygon"),
      supplyProbeChain("monad"),
      { chain: "stellar" },
      { chain: "avalanche", allowZeroSupply: true },
    ],
  },
  "jltxx-jpmorgan": { nativeWorkflow: "pinned-native-shares" },
  // Reviewed 2026-11-27: Midas Fasanara Global Open (mGLO, ISIN LU3357216087)
  // six-chain additive native deployments via native DepositVaults and zero-balance
  // LayerZero MidasLzMintBurnOFTAdapters. Pinned 2026-11-27 sum: 220,640,277.54 mGLO
  // ($224.44M at $1.01720039 NAV; Base 102.42M, Robinhood 76.81M, Ethereum 38.51M,
  // X Layer 2.89M, Optimism 0.20, Monad 0.03), within 0.27% of CoinGecko (220.05M).
  "mglo-midas-fasanara": {
    preferMcap: true,
    aggregateContracts: [
      { chain: "base" },
      supplyProbeChain("robinhood"),
      { chain: "ethereum" },
      supplyProbeChain("xlayer"),
      { chain: "optimism", allowZeroSupply: true },
      supplyProbeChain("monad", { allowZeroSupply: true }),
    ],
  },
  "cdp-enosys": {
    aggregateContracts: [supplyProbeChain("flare")],
  },
  // Reviewed issuer-native deployments, not bridge representations. Contracts/decimals are catalog-owned.
  "usdg-paxos": {
    repairContracts: [
      { chain: "xlayer", dropoutRepair: "registry" },
      { chain: "ink", dropoutRepair: "registry" },
    ],
  },
  // Issuer confirms native Solana XUSD and the catalog mint: https://www.straitsx.com/blog-post/xsgd-and-xusd-live-on-solana
  "xusd-straitsx": {
    repairContracts: [{ chain: "solana", dropoutRepair: "registry" }],
  },
  // Catalog mint-authority reviews identify independent issuer-native stocks; no bridge subtraction.
  "moveusd-cfx": {
    repairContracts: [{ chain: "solana", dropoutRepair: "registry" }],
  },
  // Brale's native stock was reviewed on 2026-11-28 at Solana slot 475048086
  // (9 decimals) and Polygon block 98122464 (18 decimals).
  // https://brale.network/valuetype/sbc
  "sbc-brale": {
    repairContracts: [
      { chain: "solana", dropoutRepair: "registry" },
      { chain: "polygon", dropoutRepair: "registry" },
    ],
  },
  // Curve satellites lock Ethereum shares; reallocate, never add their stock.
  // Reviewed 2026-11-04: canonical stock / CG cap = 0.953799 at $1.11/share.
  "scrvusd-curve": {
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "optimism", allowZeroSupply: true }, { chain: "base", allowZeroSupply: true },
      supplyProbeChain("fraxtal", { allowZeroSupply: true }),
      { chain: "fantom", rpcUrl: PUBLIC_RPC_URLS.fantom, allowZeroSupply: true },
      { chain: "bsc", allowZeroSupply: true }, { chain: "avalanche", allowZeroSupply: true },
      { chain: "xdc", allowZeroSupply: true }, supplyProbeChain("sonic", { allowZeroSupply: true }),
      supplyProbeChain("etherlink", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // XGLDToken OFTs burn/mint their own stock; Ethereum is live at observed zero.
  // Reviewed 2026-11-04: sum / CG implied units = 1.000011.
  "xgld-unitas": {
    aggregateContracts: [
      { chain: "bsc" }, { chain: "base", allowZeroSupply: true },
      { chain: "ethereum", allowZeroSupply: true }, supplyProbeChain("mantle", { allowZeroSupply: true }),
    ],
  },
  // Reviewed 2026-10-25: all nine EVM issuer registers sum; Solana/Stellar
  // are Ethereum-escrowed representations listed explicitly below, not new stock.
  "jaaa-janus-henderson-anemoy": {
    aggregateContracts: [
      { chain: "ethereum" }, { chain: "base" }, { chain: "bsc" }, { chain: "avalanche" },
      supplyProbeChain("monad"), { chain: "arbitrum" },
      supplyProbeChain("pharos", { allowZeroSupply: true }),
      supplyProbeChain("xlayer", { allowZeroSupply: true }),
      { chain: "arc", allowZeroSupply: true },
    ],
  },
  // Reviewed 2026-10-25: native ICL deposits and CCIP burn/mint stocks sum.
  // Both Tempo tokens have separate collateral-funded mints; neither replaces
  // the other. Address-bound legs prevent counting the first token twice.
  "reusd-re-protocol": {
    aggregateContracts: [
      { chain: "ethereum" }, { chain: "avalanche" }, { chain: "arbitrum" }, { chain: "base" },
      { chain: "bsc" }, supplyProbeChain("ink"), supplyProbeChain("plasma"), supplyProbeChain("katana"),
      supplyProbeChain("tempo", { address: "0x20c000000000000000000000e09a4cfec804f102" }),
      { chain: "solana" }, supplyProbeChain("berachain", { allowZeroSupply: true }),
      supplyProbeChain("monad"), supplyProbeChain("sei"), supplyProbeChain("megaeth", { allowZeroSupply: true }),
      supplyProbeChain("tempo", { address: "0x20c000000000000000000000383a23bacb546ab9" }),
    ],
  },
  // Reviewed 2026-10-25: Spiko's independent native share registers sum, with
  // Soroban total_supply on Stellar.
  "eutbl-spiko": {
    aggregateContracts: [
      { chain: "arbitrum", allowZeroSupply: true }, { chain: "ethereum", allowZeroSupply: true },
      { chain: "polygon", allowZeroSupply: true }, { chain: "base", allowZeroSupply: true },
      supplyProbeChain("etherlink", { allowZeroSupply: true }), { chain: "starknet", allowZeroSupply: true },
      { chain: "stellar", allowZeroSupply: true }, { chain: "solana", allowZeroSupply: true },
    ],
  },
  "ustbl-spiko": {
    aggregateContracts: [
      { chain: "arbitrum", allowZeroSupply: true }, { chain: "ethereum", allowZeroSupply: true },
      { chain: "polygon", allowZeroSupply: true }, { chain: "base", allowZeroSupply: true },
      supplyProbeChain("etherlink", { allowZeroSupply: true }), { chain: "starknet", allowZeroSupply: true },
      { chain: "stellar", allowZeroSupply: true }, { chain: "solana", allowZeroSupply: true },
    ],
  },
  // Movement USDCx is a Circle xReserve representation. Its fungible-asset
  // supply is admitted only after the Worker reconciles it to the matching
  // Ethereum xReserve domain balance (0 bps under-collateralized fail-closed,
  // up to 500 bps excess backing for asynchronous deposit/burn settlement).
  // Reviewed 2026-11-22 (owner-approved): prefer xReserve-reconciled Movement
  // stock over stalled CoinGecko market caps.
  "usdcx-movement": {
    aggregateContracts: [{ chain: "movement" }],
    preferMcap: true,
  },
  // Reviewed issuer-native USDon deployments: each separately minted stock is
  // additive, not an Ethereum lockbox plus representation. The complete roster
  // repairs DefiLlama's omitted Solana leg without mixing a retained baseline.
  // Ondo's own settlement stock left the count on 2026-12-24 (DEC-20261224-1, #2813). Both EVM
  // wallets are Ondo Safes with the same six owners. Ondo's address list names the GMTokenManagers
  // (Ethereum 0x2c158bc456e027b2affccadf1bdbd9f5fc4c5c8c, BNB Chain
  // 0x91f8aff3738825e8eb16fc6f6b1a7a4647bdb299), and usdonManager() on each returns its verified
  // USDonConverter (0x54f5eb3e9a3b1bb71f1a7a89c445fba55b1fc813 and
  // 0xc58584ff45b06822f49ec8871ba8af9b8943a689). wallet() there, "the wallet that holds both
  // stablecoin and USDon reserves", returns the Safe. The Solana account is the usdon_vault of
  // Ondo's program XzTT4XB8m7sLD2xi6snefSasaswsKCxx5Tifjondogm, on the same list.
  // https://docs.ondo.finance/addresses
  "usdon-ondo": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", excludedHolders: ["0x3312cc371fe0dd5171878630a1e5cf69778e8fa5"] },
      { chain: "bsc", excludedHolders: ["0xb33a6bdf4192ebd826ee14967c48f08d3b889fad"] },
      { chain: "solana", excludedTokenAccounts: ["CKeSkoxSU8uvyYU5Hoz3TxdPwQpYJDnApW8jNv57jvzs"] },
    ],
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2813): MONEY waiting in PegKeeper contracts belongs to
  // the protocol, not to a holder. The three lists match peg_keepers(i) on each chain's regulator
  // (Arbitrum 0xf2b12abebf522d4a0f195ac21a6c9af196ed1595, OP Mainnet
  // 0xe7e7185c801d28197cbc8d724f67f402d948c0c1, Base 0xf6fb548337c2dbfd6b62590788ea5745e7a9be3f);
  // the controller that names those regulators is a MONEY minter. MONEY deposited in Curve pools
  // stays counted.
  // https://docs.defi.money/welcome/protocol-components/peg-keepers.md
  "money-defi-money": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      {
        chain: "arbitrum",
        excludedHolders: [
          "0x294e6a40b208c483ef35cdde4f133d042a68390f",
          "0x26607ffbae7c5a875809204018b395e0679ccfe3",
          "0x6ccb112795a8f93c7a484f3e8f9574f3ddff0757",
          "0x5699e8dddfbde9faec5bdf45cbda561d54d30136",
          "0x99415cea95ce59550ec6a4ea34ce056e5be8b651",
        ],
      },
      {
        chain: "optimism",
        excludedHolders: [
          "0x431ffcb43607528fa69856586bb3bdb26ab9161b",
          "0x628eb94955bb58114ba1abf3762afe80470cbbf4",
          "0x3fb1b9e302628dbf40d97a3dda1aa7bf137ef80e",
          "0x102eb681f85e90f3fb8d8289df5cb90b2e761bb9",
          "0x0a73f970db0015e2211d7d30011af72dbd721644",
        ],
      },
      {
        chain: "base",
        excludedHolders: [
          "0xfdddd327c82e2d3fc76171e9389678fd5fff7daa",
          "0xbda03b4eb87a055028f22cf8703baf30502afb9e",
          "0x828556448d2930e4476e5b170221369af95e79c2",
          "0x8b73287d940cb643ae8473a5dc91bc02c50fba41",
        ],
      },
    ],
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2813): two stocks belong to the protocol, not to a holder.
  // 1. lisUSD waiting in Lista's own PSM (USDT) 0xaa57f36dd5ef2ac471863ec46277f976f272ec0c.
  //    https://docs.bsc.lista.org/for-developer/smart-contract.md
  // 2. lisUSD not lent out in Lista Lending 0x8f73b65b4caaf64fba2af91cc5d4a2a1318e5d8c. At BSC block
  //    141236903 it held 2,071,405.94, exactly supply minus borrowings of the lisUSD markets. Lista's
  //    vault 0xe03d86e5baa3509ac4a059a41737baa8169b6529 supplies 99.998% of those markets, accepts
  //    deposits from three Lista addresses only, and 99.999% of its shares belong to Lista's
  //    MoolahVaultAccount 0xa0b8b78208cfe45ddc7ac7b51b108b2742b32652.
  //    https://docs.bsc.lista.org/for-developer/lista-lending/smart-contract/smart-contract-bsc-core.md
  // Borrowed lisUSD stays counted. Review again if others start to supply these markets.
  "lisusd-lista": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "bsc", excludedHolders: ["0xaa57f36dd5ef2ac471863ec46277f976f272ec0c", "0x8f73b65b4caaf64fba2af91cc5d4a2a1318e5d8c"] },
    ],
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2813): 23,757,675.31 of 44,966,870.39 msUSD belong to Metronome. ProxyOFT
  // burns on the source chain and mints on the target, and no contract locks msUSD, so all five supplies add up.
  // On Ethereum: the vault that Metronome's AMO 0x82ed3fc9d93112124b04b6c7b35394a5aba8af39 minted into and owns 99.994% of
  // (18,167,383.68 idle); the unlent part of the Morpho vault that a strategy of that vault owns 99.9999% of
  // (5,162,101.00); a second strategy; and the DAO Safe, which governs the AMO and collects the fees. Elsewhere: the
  // Safes that govern Metronome there, and on Base its recovery wallet. Borrowed msUSD stays counted, and so does
  // msUSD in exchange pools, because Metronome does not list its positions. Two RPC operators agreed at Ethereum block
  // 26702655, OP Mainnet 161272946, Base 74771549, Hemi 6023161 and Plasma 41168169.
  // https://sourcify.dev/server/v2/contract/1/0xd33dfae3418fc666958dde0c8f7dee2562ab3ce0?fields=sources
  // https://paragraph.com/@metronomedao/metronome-recovery-update
  "msusd-metronome": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", excludedHolders: [
        "0x4c73f025a1947ec770327b9956fc61f535f72c22",
        "0x5c9d6e4573fdc5262d1f398911ca59d7e7d9886e",
        "0x603921f83443dff470410eca896c43626debc090",
        "0xd1de3f9cd4ae2f23da941a67ca4c739f8dd9af33",
      ], flowOnlyHolders: ["0x82ed3fc9d93112124b04b6c7b35394a5aba8af39"] },
      { chain: "optimism", excludedHolders: ["0xe01df4ac1e1e57266900e62c37f12c986495a618"] },
      { chain: "base", excludedHolders: ["0xe01df4ac1e1e57266900e62c37f12c986495a618", "0x3132d5bae89d248deda77aba04a43255ef188264"] },
      supplyProbeChain("plasma", { excludedHolders: ["0xe01df4ac1e1e57266900e62c37f12c986495a618"] }),
      { chain: "hemi", rpcUrl: "https://rpc.hemi.network/rpc", fallbackRpcUrl: "https://hemi.drpc.org",
        excludedHolders: ["0x468f87db090bc61c690cd86430b5407675b99242"] },
    ],
  },
  // Reviewed 2026-12-24 (#2813): M exists once, on Ethereum. The HubPortal locks what other chains mint, so Ethereum's
  // supply is the total and each chain moves out of it. At Ethereum block 26702904 the portal held 156,403,153.01 M and
  // every readable chain together showed 156,383,994.48, Solana with its new mint only (slot 485547022). The old mint
  // mzerokyEX9TNDoK4o2YZQBDmMzjokAeN6M2g2S3pLJo still shows 15,470,452.38 M. The portal does not cover it, so it stays out;
  // its holders could not be read. The new mint counts raw units times its scaled-UI multiplier.
  // Seven more chains hold about 50,500 M, nearly all on Mantra, and stay unattributed. Noble's 1,267,524.31 M
  // sits in its own portal and stays under Ethereum, because the catalog has no Noble contract.
  // https://github.com/m0-platform/solana-m/blob/45d2409c23b54ccdec833fc3483b6f1b9196ab3e/programs/earn/src/instructions/admin/initialize.rs#L200-L220
  "m-m0": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "solana", address: "mzerojk9tg56ebsrEAhfkyc9VgKjTW2zDqp6C5mhjzH", scaledUi: true },
      ...plainDeployments("monad", "arbitrum", "bsc", "base"),
      { chain: "linea", fallbackRpcUrl: SUPPLY_RPC_DEFAULTS.linea.rpcUrl },
      { chain: "hyperevm", fallbackRpcUrl: HYPEREVM_HISTORY_RPC_URL },
      ...defaultDeployments("soneium", "rise", "fluent"),
    ],
    canonicalSupplyChain: "ethereum",
    escrowResidual: { escrowAddress: "0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd", unattributedChainLabel: "M unattributed bridge escrow" },
  },
  // Reviewed 2026-12-25 (DEC-20261224-1, #2813): Agora issues AUSD on each chain itself and holds part of it back. Its own
  // feed gives total and circulating AUSD per chain and names no wallet. Where AUSD is read, these wallets explain it to the
  // last digit on Ethereum, Monad, Polygon, Arbitrum, Katana and Solana, and within 0.003 on Avalanche: key account 0x080f...9cf5,
  // one Solana account, and four AUSD/USDC pairs from Agora's own factory
  // 0x8468587af422ad440f58a57e955eca6a970b5375. The pairs give depositors no shares, and only Agora's roles can empty
  // them. 0x4a4593c5d963473a95f0762bd6df4571542af651 has 5,933,927.55 AUSD on five chains and no known owner; Agora
  // counts it as circulating, and so does this plan. The flow-only wallet burns for Agora: apart from test
  // amounts it got 134.4M from the Ethereum pair and 5.0M from one account (DEC-20261225-2). Three chains are not read,
  // 162,633 (0.2%) of the 92,312,759 Agora reports, which DEC-20261225-1 accepts: Sui (105,995.65) needs a holder
  // exclusion its reader does not have, Injective (55,762.62) has no reader and CORE (875) is not in CHAIN_META, so no
  // catalog row can be listed below for it. AUSD0 on Plasma (1.5) is a third-party copy, locked in
  // 0x38b8b7ca28e672018a299b20565aca8cf200c844 on Ethereum, so its row comes out of the Ethereum row and the total
  // stays. Keep it measured: one copy without a share leaves AUSD's whole LayerZero exposure unpriced.
  // https://api.agora.finance/v0/metrics
  // https://github.com/agora-finance/stable-swap-examples
  "ausd-agora": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", excludedHolders: [AGORA_RESERVE_WALLET, "0xa19d9d64ece53a3a85e2c30725d31d09bec157a9"],
        flowOnlyHolders: ["0xf3c1cc8eef9f4a38cd7a8de03c51ea2cf09ed0b0"] },
      ...[
        supplyProbeChain("monad", { excludedHolders: [AGORA_RESERVE_WALLET, "0xf33286e3222d1c829daceac48c0ec651f6452470"] }),
        { chain: "immutable-zkevm", rpcUrl: "https://rpc.immutable.com", fallbackRpcUrl: "https://immutable.gateway.tenderly.co" },
        supplyProbeChain("mantle"),
        { chain: "polygon", excludedHolders: [AGORA_RESERVE_WALLET, "0x1e0d1a788de8446aa17aa2f59927bf0b4d11c243"] },
        { chain: "avalanche", excludedHolders: [AGORA_RESERVE_WALLET, "0x12a0d0f4ea75a01c69ed6bfd20aa7d1ef1550458"] },
        { chain: "solana", excludedTokenAccounts: ["8TPqC5mkCQBz21aM2jEyW5nHAwEYsfos4hmGrisPzzrt"] },
        supplyProbeChain("katana", { excludedHolders: [AGORA_RESERVE_WALLET] }),
        { chain: "base" },
        { chain: "arbitrum", excludedHolders: [AGORA_RESERVE_WALLET] },
        { chain: "bsc" },
        supplyProbeChain("plume", { allowZeroSupply: true }),
        supplyProbeChain("fraxtal", { allowZeroSupply: true }),
      ].map((leg) => ({ ...leg, addsToCanonical: true as const })),
      supplyProbeChain("plasma", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
    unreadableDeployments: [
      { chain: "sui", address: "0x2053d08c1e2bd02791056171aab0fd12bd7cd7efad2ab8f6b9c8902f14df2ff2::ausd::AUSD" },
      { chain: "injective", address: "factory/inj1n636d9gzrqggdk66n2f97th0x8yuhfrtx520e7/ausd" },
    ],
  },
  // Reviewed 2026-12-25 (DEC-20261225-2, #2813): QiDao mints MAI on each chain ahead of demand, so 395.8M of 403.6M at the
  // pins do not circulate: 190.4M sit at burn addresses or in the MAI contracts themselves, the rest in vaults, peg modules,
  // managers and bridge wallets. Left out is every address with 100 MAI or more that QiDao names in its supply list of
  // 2026-08-10 or on its address page, and two peg modules that neither names:
  // 0x4a00e5dea744b71f866c40a00e7190651c89bb0a (Polygon) and 0xa57fc9fdb45756086ef20b2d9a037841617b4241 (Ethereum).
  // Smaller named wallets (492 MAI) and wallets without a known owner stay counted, 7,783,050 MAI in all. QiDao's list also
  // names its wrapper for Axelar on Ethereum (2,763,273), so axlWMAI is not counted: of 2,620,210 read on nine chains,
  // QiDao's own addresses hold all but 111,516, of which 100,000 are on Linea. Not read: Fantom, whose bridge is dead
  // (851,261, DEC-20261224-8), Moonbeam, stopped on 2026-08-10 (44,047), and Polygon zkEVM, stopped on 2026-07-03
  // (70,000, of which QiDao's own addresses hold all but 35). Cronos, Moonriver and Dogechain (10,860 in QiDao's list) are
  // not in the catalog and not counted.
  // https://docs.mai.finance/docs/functions/smart-contract-addresses
  "mai-qidao": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      {
        chain: "polygon",
        excludedHolders: [
          "0x1d8a6b7941ef1349c1b5e378783cd56b001ecfbc", "0x000000000000000000000000000000000000dead", "0xa3fa99a148fa48d14ed51d610c367c61876997f1",
          "0x0000000000000000000000000000000000000001", "0x11a33631a5b5349af3f165d2b7901a4d67e561ad", "0x6872298e80713f77b603eec3c8b9e25075bedb49",
          "0x169d47043cc0c94c39fa327941c56cb0344dc508", "0x4a00e5dea744b71f866c40a00e7190651c89bb0a", "0xb5b31e6a13ae856bc30b3c76b16edad9f432b54f",
          "0x3fd939b017b31eaadf9ae50c7ff7fa5c0661d47c", "0x3bcbac61456c9c9582132d1493a00e318ea9c122", "0x7dda5e1a389e0c1892caf55940f5fce6588a9ae0",
          "0x37131aedd3da288467b6ebe9a77c523a700e6ca1", "0xf1104493ec315af2cb52f0c19605443334928d38", "0xb1f28350539b06d5a35d016908eef0424bd13c4b",
          "0x88d84a85a87ed12b8f098e8953b322ff789fcd1a", "0x4b7509ce029656341d0b59d387d9b5312e41615a", "0x61167073e31b1dad85a3e531211c7b8f1e5cae72",
          "0x578375c3af7d61586c2c3a7ba87d2eed640efa40", "0xc1a2d967dfaa6a10f3461bc21864c23c1dd51eea", "0x305f113ff78255d4f8524c8f50c7300b91b10f6a",
          "0xa3b0a659f2147d77a443f70d96b3cc95e7a26390", "0x9e6e3e8161fffb31a6030e56a3e024842567154f", "0x95dd59343a893637be1c3228060ee6afbf6f0730",
          "0x9a05b116b56304f5f4b3f1d5da4641bffffae6ab", "0xf086dedf6a89e7b16145b03a6cb0c0a9979f1433", "0x11826d20b6a16a22450978642404da95b4640123",
          "0xff2c44fb819757225a176e825255a01b3b8bb051", "0x87ee36f780ae843a78d5735867bc1c13792b7b11", "0x947d711c25220d8301c087b25ba111fe8cbf6672",
          "0x98b5f32dd9670191568b661a3e847ed764943875", "0x7d75f83f0abe2ece0b9daf41cceddf38cb66146b", "0xd2fe44055b5c874fee029119f70336447c8e8827",
          "0xc63c477465a792537d291adb32ed15c0095e106b", "0xf0f5f7c21d181b7a1f9aa36ed46db3e620eda385", "0x1dcc1f864a4bd0b8f4ad33594b758b68e9fa872c",
          "0x57cbf36788113237d64e46f25a88855c3dff1691", "0x701a1824e5574b0b6b1c8da808b184a7ab7a2867",
        ],
      },
      {
        chain: "ethereum",
        excludedHolders: [
          "0x3182e6856c3b59c39114416075770ec9dc9ff436", "0x05770332d4410b6d7f07fd497e4c00f8f7bfb74a", "0x60d133c666919b54a3254e0d3f14332cb783b733",
          "0x8c45969ad19d297c9b85763e90d0344c6e2ac9d1", "0x9d3c8a651e48e4d89ca5d1553035a4be3c17cfe6", "0x82e90eb7034c1df646bd06afb9e67281aab5ed28",
          "0xcc61ee649a95f2e2f0830838681f839bdb7cb823", "0xa57fc9fdb45756086ef20b2d9a037841617b4241", "0x98eb27e5f24fb83b7d129d789665b08c258b4ccf",
          "0x954ac12c339c60eafbb32213b15af3f7c7a0dec2", "0x594f17028522bf85e830b689973682967e0dbcbc", "0xca3eb45fb186ed4e75b9b22a514ff1d4abadd123",
          "0x4b641f607570b9053035780615f5b56a91f38f90",
        ],
      },
      {
        chain: "optimism",
        excludedHolders: [
          "0xb1a8d1d6dc07ca0e1e78a0004aa0bb034fa73d60", "0x0000000000000000000000000000000000000001", "0xdfa46478f9e5ea86d57387849598dbfb2e964b02",
          "0x6ffcd0a428bde1ece553e326b9569a15b18be76c", "0x6c2297c3fe015b9c20a0184c859afad3929c72b4", "0x062016cd29fabb26c52bab646878987fc9b0bc55",
          "0x000000000000000000000000000000000000dead", "0x65e66a61d0a8f1e686c2d6083ad611a10d84d97a", "0xbf1aea8670d2528e08334083616dd9c5f3b087ae",
          "0xa478e708a27853848c6bc979668fe6225fee46fa", "0x7198ff382b5798dab7dc72a23c1fec9dc091893b",
        ],
      },
      {
        chain: "arbitrum",
        excludedHolders: [
          "0xf32e759d5f1c63ed62042497d3a50f044ee0982b", "0x0000000000000000000000000000000000000001", "0xd371281896f2f5f7a2c65f49d23a2b6ecfd594f3",
          "0xa864956ff961ce62c266a8563b46577d3573372e", "0xb237f4264938f0903f5ec120bb1aa4bee3562fff", "0xc76a3cbefe490ae4450b2fcc2c38666aa99f7aa0",
          "0x950eceee9e7d7366a24fc9d2ed4c0c37d17a0fa9", "0x99415856b37be9e75c0153615c7954f9ddb97a6e", "0x97142b22417a1c2302abda20b4d00754c6699044",
        ],
      },
      {
        chain: "base",
        excludedHolders: [
          "0x88960e693ce3bd88e8b46450097ab9ec25b6cd4c", "0x19286b2786b0abd65334cc054f5763b95fd39022", "0xe816f03e31a75cabe64861064a6219ebe62c613d",
          "0x83d41737d086033a9c3ace2f1ad9350d7d91cf02", "0x7333fd58d8d73a8e5fc1a16c8037ada4f580fa2b", "0x654a31ba7d714cfcab19b17d0066171c1a292349",
          "0x8d6cebd76f18e1558d4db88138e2defb3909fad6", "0x20658fdabd4c79f1b3666e5bccaef78b5059b109", "0x806c0287f0e7124567c35d9a2a20b79c94179313",
          "0x491e3a7cda79af2bba5de48c58445644821d14de", "0x8fc068436e798997c29b767ef559a8ba51e253fb",
        ],
      },
      {
        chain: "bsc",
        excludedHolders: [
          "0xff34fdcf12174293a518e585807c9b60decf5843", "0x0000000000000000000000000000000000000001", "0xdc6b30aee17c967788d1e04bc466b969f5726d7a",
          "0xa56f9a54880afbc30cf29bb66d2d9adcdcaeadd6", "0xc412ecccaa35621cfcbada4ce203e3ef78c4114a", "0x014a177e9642d1b4e970418f894985dc1b85657f",
        ],
      },
      {
        chain: "avalanche",
        excludedHolders: [
          "0x3cf6a36876bdecadeab420aff93171439abf9ca2", "0xbe56bff41ad57971dedfba69f88b1d085e349d47", "0x0000000000000000000000000000000000000001",
          "0xfa19c1d104f4aefb8d5564f02b3adca1b515da58", "0x000000000000000000000000000000000000dead", "0x1f8f7a1d38e41eaf0ed916def29bdd13f2a3f11a",
          "0x8736f92646b2542b3e5f3c63590ca7fe313e283b", "0x73a755378788a4542a780002a75a7bae7f558730", "0xad95a5fe898679b927c266eb2edfabc7fe268c27",
          "0xa9122dacf3fccf1aae6b8ddd1f75b6267e5cbbb8", "0x13a7fe3ab741ea6301db8b164290be711f546a73", "0x3b79a28264fc52c7b4cea90558aa0b162f7faf57",
        ],
      },
      supplyProbeChain("metis", {
        excludedHolders: [
          "0xc9d3750d3ccb25835799087a34bf9ed9cad854d8", "0xc96ea79a32ec5b74a25b15bb331a03bcff424d6d", "0x10dcbee8afa39a847707e16aea5eb34c6b01aba9",
          "0x6c2297c3fe015b9c20a0184c859afad3929c72b4", "0x7a802aab2185480dfe16d936462fd3becceecb00", "0xc09c73f7b32573d178138e76c0e286ba21085c20",
          "0x19cb63ccbfac2f28b1fd79923f6adfc096e6ebb4", "0x5a03716bd1f338d7849f5c9581ad5015ce0020b0", "0x2c78f1b70ccf63cdee49f9233e9faa99d43aa07e",
        ],
      }),
      supplyProbeChain("kava", {
        excludedHolders: [
          "0xe43d58b8e376650440ff8b249226b1d8c95c3a83", "0xb84df10966a5d7e1ab46d9276f55d57bd336afc7", "0xb7f5f034a973e30bbfeecbbbe8960aa0d1f63894",
          "0xf390830df829cf22c53c8840554b98eafc5dcbc2",
        ],
      }),
      supplyProbeChain("linea", {
        excludedHolders: [
          "0x2f5cedaff534cc816ed6f551eb2b73d6f1daa440", "0x8ab01c5ee3422099156ab151eecb83c095626599", "0x7f9dd991e8fd0cbb52cb8eb35dd35c474a9a7a70",
          "0xcdc0482831bac3d4c6ce5be18edec75ff052c42c", "0xa8f1af37779a8a3a3b1410a547fa92b57574fbf5",
        ],
      }),
      {
        chain: "gnosis",
        excludedHolders: [
          "0x981447aa21ed8bba120d12fdcd03f6b1207accfa", "0x0000000000000000000000000000000000000001", "0x000000000000000000000000000000000000dead",
          "0x4f5af8bc14812fe5e4c7253ebf5335481e3a9e80", "0x5c49b268c9841aff1cc3b0a418ff5c3442ee3f3b", "0x79afad49e968e7bea7a23933e294a94e33e60158",
          "0x014a177e9642d1b4e970418f894985dc1b85657f",
        ],
      },
      { chain: "celo", excludedHolders: ["0x0000000000000000000000000000000000000001"] },
      supplyProbeChain("fraxtal", { allowZeroSupply: true }),
    ],
    unreadableDeployments: [
      { chain: "fantom", address: "0xfb98b335551a418cd0737375a2ea0ded62ea213b" },
      { chain: "moonbeam", address: "0xdfa46478f9e5ea86d57387849598dbfb2e964b02" },
      { chain: "polygon-zkevm", address: "0x615b25500403eb688be49221b303084d9cf0e5b4" },
    ],
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2813): 14,211,413.21 of 18,967,740.33 MUSD belong to Mezo itself.
  // Its bootstrap-loan contract 0x391ecc7ffefc48cff41d0f2bb36e38b82180b993, which TroveManager and
  // BorrowerOperations both name as pcv(), deposited 14,172,031.98 in the Stability Pool. The pool holds the
  // tokens, so its own book gives the share. The verified MUSDProtocolFees contract holds 39,381.00 of collected
  // fees: Mezo's deployer created it and the bootstrap-loan contract sent all of them (2025-12-15). Mezo locks
  // what Ethereum and Base mint (2,499,513 against 2,491,699), so its supply is the total. Two RPC operators
  // agreed at Mezo block 14119554.
  // Still counted: 3-of-4 Safe 0xf36593cd2e5eb2cc8ccbe5ad3b5bb2353cf98bc4 has 59,204.81 MUSD and 1,689,188.76
  // sMUSD on Mezo, 1,223,606.47 on Ethereum (block 26702373) and 9,210.56 on Base (block 74754495). It shares
  // one signer with Mezo's owner Safe, which does not say whose it is.
  // https://github.com/mezo-org/musd/blob/main/solidity/contracts/StabilityPool.sol
  "meusd-mezo": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      supplyProbeChain("mezo", {
        excludedHolders: [
          "0x391ecc7ffefc48cff41d0f2bb36e38b82180b993",
          "0x03d9eb3be969ec3c2d5b1a3beee918619fba2499", // MUSDProtocolFees
        ],
        excludedDeposits: [{
          contract: "0x73245eff485ab3aac1158b3c4d8f4b23797b0e32",
          selector: "0x8c4726eb", // getCompoundedMUSDDeposit(address)
          holder: "0x391ecc7ffefc48cff41d0f2bb36e38b82180b993",
        }],
      }),
      ...plainDeployments("ethereum", "base"),
    ],
    canonicalSupplyChain: "mezo",
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2813): Ethereum locks every remote token in CCIP pool
  // 0x0e9ca42bc60be25f9a67f52173067cc0bb405bb5. The excluded wallet is Apyx's 4-of-7 Safe. It has
  // role 2 on Apyx's AccessManager 0xe167330e2eac88666de253e9607c6d9ae0ca2824: it requests and
  // executes mints through MinterV0, but cannot mint the token itself (role 4). It owns that CCIP
  // pool and, at the same address, the pools on Base, BNB Chain and Monad. On Solana it is the
  // account of the Squads vault that can mint apxUSD there. Apyx also leaves its pool positions out
  // of its own figure; no public list names them, so they stay counted.
  // Control record: shared/data/stablecoins/domains/mint-authority/apxusd-apyx.json
  "apxusd-apyx": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", excludedHolders: ["0xf9862efc1704ac05e687f66e5cd8c130e5663ce2"] },
      { chain: "base", excludedHolders: ["0xf9862efc1704ac05e687f66e5cd8c130e5663ce2"] },
      { chain: "bsc", excludedHolders: ["0xf9862efc1704ac05e687f66e5cd8c130e5663ce2"] },
      supplyProbeChain("monad", { excludedHolders: ["0xf9862efc1704ac05e687f66e5cd8c130e5663ce2"] }),
      { chain: "solana", excludedTokenAccounts: ["HNSf85q5FVjJMfoZbXzaR5LFUuCdwhFe5zPwE7swSHLN"] },
    ],
    canonicalSupplyChain: "ethereum",
  },
  // Reviewed 2026-10-15: five independently deposit-backed Legacy sUSDC vaults.
  // Local held sUSDS equals each local sUSDC supply. These native liabilities
  // sum; they are not remote tokens minted against Ethereum sUSDC escrow.
  "susdc-spark-v1": {
    aggregateContracts: [
      { chain: "ethereum", allowZeroSupply: true },
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "base", allowZeroSupply: true },
      { chain: "optimism", allowZeroSupply: true },
      supplyProbeChain("unichain", { allowZeroSupply: true }),
    ],
  },
  // DefiLlama currently lists these active assets but intermittently reports a
  // zero supply row. Use only verified live deployments and fail closed if any
  // configured chain cannot be read, so this cannot silently undercount.
  // Reviewed 2026-11-27 (#2169 Wave 2, owner ruling D8: enroll fenced): Tetra's
  // Supported Blockchains page (updated 2026-11-03) binds five independent
  // issuer-native CADD deployments (no bridge lockbox): Ethereum 1,825,864.12
  // (block 26509823) + Base 12,476,975.84 (block 63157847) + Solana Token-2022
  // 82,998.023043 (slot 474733752) + Tempo TIP-20 350,099.00 (block 51143741) +
  // Arc 1.00 (block 33493653) = 14,735,937.983043 CADD. DefiLlama 387 counts
  // Ethereum + Base only; Arc dust allows zero.
  "cadd-cad-digital": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "solana"),
      supplyProbeChain("tempo"),
      supplyProbeChain("arc", { allowZeroSupply: true }),
    ],
  },
  // Bridge's OUSD reserve page binds these four issuer deployments. Reviewed
  // 2026-09-30: their combined totalSupply/getTokenSupply reconciles to the
  // Bridge ousd transparency total (~$477.31M), so sum rather than reallocate.
  // This repairs a zero DefiLlama row only; it never replaces positive list supply.
  "ousd-open-standard": {
    aggregateContracts: [
      supplyProbeChain("tempo"),
      ...plainDeployments("ethereum", "base", "solana"),
    ],
  },
  // Reviewed 2026-10-25: AllUnity lists six issuer-native CHFAU deployments;
  // include Solana and Arc, all at 6 decimals, with observed live zero legs.
  "chfau-allunity": {
    aggregateContracts: [
      { chain: "ethereum", allowZeroSupply: true },
      { chain: "polygon", allowZeroSupply: true },
      { chain: "base", allowZeroSupply: true },
      { chain: "tempo", allowZeroSupply: true },
      { chain: "solana", allowZeroSupply: true },
      { chain: "arc", allowZeroSupply: true },
    ],
  },
  // PYUSDx native Portal burn/mint supplies sum. Extension-held balances are
  // already in these totalSupply reads, so never add CUSD/ConcUSD separately.
  // Include the positive 0G native deployment in the complete five-chain roster.
  "pyusdx-moonpay": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "arbitrum"),
      supplyProbeChain("monad"),
      { chain: "base", allowZeroSupply: true },
      supplyProbeChain("0g", { allowZeroSupply: true }),
    ],
  },
  // Reviewed 2026-10-25: USYC Teller issuance and BSC burn/mint stock sum;
  // Ethereum does not escrow the BSC supply. Arc is a verified live zero leg.
  // https://usyc.docs.hashnote.com/overview/smart-contracts
  "usyc-hashnote": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "bsc", "solana"),
      { chain: "arc", allowZeroSupply: true },
    ],
    // Reviewed 2026-11-01: the complete four-chain native roster read
    // 1,960,810,518.68 USYC against a CoinGecko market cap that still reflected
    // pre-2026-10-31 BSC burns. Prefer the on-chain stock; never republish the
    // contradicted cap when a leg is unreadable.
    // https://bscscan.com/token/0x8d0fa28f221eb5735bc71d3a0da67ee5bc821311
    preferMcap: true,
  },
  // Reviewed 2026-11-08: Centrifuge Spoke burn/reissue stocks sum; X Layer/Arc
  // are required observed-zero legs. Stellar is already in Ethereum's issuer escrow.
  // https://docs.centrifuge.io/developer/protocol/guides/bridge-share-tokens/
  "jtrsy-anemoy": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "base"),
      { chain: "arbitrum", allowZeroSupply: true }, // Observed zero at Arbitrum block 528337782.
      { chain: "avalanche" },
      supplyProbeChain("plume"),
      { chain: "bsc" },
      supplyProbeChain("monad"),
      { chain: "solana", allowZeroSupply: true },
      supplyProbeChain("pharos"),
      supplyProbeChain("xlayer", { allowZeroSupply: true }),
      supplyProbeChain("arc", { allowZeroSupply: true }),
    ],
    // Reviewed 2026-11-07: Centrifuge's complete issuance is 55,613,550.471566
    // JTRSY; CoinGecko counts only Ethereum's 42,075,827.831111 shares.
    // https://docs.centrifuge.io/developer/centrifuge-api/#tokens
    preferMcap: true,
  },
  // Reviewed 2026-10-25: Ethereum syrupUSDG includes CCIP LockRelease custody;
  // remote BurnMint stocks reallocate it. Ink and Solana currently read zero, and
  // X Layer holds 100 base units (block 79216030, 2026-12-23).
  // https://docs.maple.finance/integrate/crosschain/syrupusd-crosschain.md
  "syrupusdg-maple": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("robinhood"),
      { chain: "arbitrum" },
      supplyProbeChain("ink", { allowZeroSupply: true }),
      { chain: "solana", allowZeroSupply: true },
      supplyProbeChain("xlayer", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // siUSD on Base and Monad mirrors Ethereum stock. Reviewed 2026-12-24 (#2813): at Ethereum block 26702206 the two
  // OutlandVaults held 617,393.72 and 2,305,271.44 of 43,959,628.21 siUSD, exactly the supply of each copy.
  "siusd-infinifi": {
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "base", allowZeroSupply: true },
      supplyProbeChain("monad", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // USD3 is issued only on Ethereum. Reviewed 2026-12-24: CCIP lockbox 0xa035…0855 held 43,449.805008
  // of 95,170,308.137285 (block 26699716), equal to Base's supply (block 74593421).
  // Preferred since its CoinGecko id was added (2026-12-25), so the exact chain count stays published
  // instead of CoinGecko's cap. Both count about 95.32M USD3.
  // https://docs.3jane.xyz/developers/addresses.md
  "usd3-3jane": {
    preferMcap: true,
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "base", allowZeroSupply: true },
    ],
    canonicalSupplyChain: "ethereum",
  },
  // Reviewed 2026-10-25: strUSD and sUSDat remote CCIP shares are locked in
  // Ethereum, not independent vault liabilities. Reallocate canonical stock.
  // https://docs.tori.finance/resources/contracts.md
  // Re-pinned 2026-12-16 (#2625, owner ruling D9): Ethereum block 26644270
  // stock 48,005,482.745779488 and lockbox 25,249,436.778785903; Monad block
  // 131353359 17,591,741.689879412; Pharos block 25777655 7,632,518.700929452
  // (25,176.388 unattributed). CoinGecko sums Ethereum and Monad (+36.65%), so
  // prefer the conserved Ethereum stock; every leg answered hash-pinned reads.
  // Reviewed 2026-12-23: Tori also lists Arbitrum (10.387977 at block 535821317) and Solana (6 at
  // slot 484794820), backed by the same lockbox. Dust legs may read zero.
  "strusd-tori": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      ...defaultDeployments("monad", "pharos"),
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "solana", allowZeroSupply: true },
    ],
    canonicalSupplyChain: "ethereum",
    // D11, re-pinned 2026-11-04: pool.getLockBox()/getToken() bind this custody.
    // Unprobed CCIP representations remain in the conserved residual.
    escrowResidual: {
      escrowAddress: "0xc1a9e4bbb58573b8971c9b3c24e17f9851268f86",
      unattributedChainLabel: "strUSD unattributed CCIP escrow",
    },
  },
  // Reviewed 2026-12-16 (#2625, owner ruling D9a): Aster's contract list names one
  // asUSDF token, the catalog's BSC register; no code sits at that address on ten
  // other EVM chains. BSC block 139718359 (0x8134c403…ef2c) read 11,540,244.082831371
  // against CoinGecko's 5,414,725.24769266 frozen since 2026-09-30.
  // https://docs.asterdexcorp.com/overview/smart-contracts
  "asusdf-astherus": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "bsc" }],
  },
  // Reviewed 2026-12-24 (#2340, owner ruling DEC-20261224-2): Solana is the only register. Finalized
  // slot 485437365 read 544,022.296328 raw sUSD; the wallet multiplier shows 642,707.722307. The sunset
  // pays 1.147624 USDC per raw token, so fiat-cg values this stock at that payout, never at a quote.
  "susd-solayer": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "solana" }],
  },
  // Reviewed 2026-11-04 (D12): Base vault stock backs the two OFT spokes.
  // https://docs.yieldpoint.io/protocol/architecture/contracts.md
  "uty-xsy": {
    aggregateContracts: [
      { chain: "base" },
      { chain: "avalanche", allowZeroSupply: true },
      supplyProbeChain("katana", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "base",
    escrowResidual: {
      escrowAddress: "0xc6fe7c5010621ab3ca5f4c018fad632f78b4d3f1",
      unattributedChainLabel: "UTY unattributed OFT escrow",
    },
  },
  // Brale burns on the source register and mints on the destination; no escrow.
  // https://docs.brale.xyz/guides/stablecoin-to-stablecoin-swap
  // Celo block 86084398 read 367,784.381681 MXNe and Polygon block 99519754 read 3,507.246202.
  "mxne-real-mxn": {
    aggregateContracts: [
      { chain: "base", allowZeroSupply: true },
      { chain: "celo", allowZeroSupply: true },
      { chain: "polygon", allowZeroSupply: true },
      { chain: "solana", allowZeroSupply: true },
      { chain: "stellar", allowZeroSupply: true },
    ],
    // Reviewed 2026-12-23: Brale also lists native Celo (367,784.381681 at block 86084398) and
    // Polygon (3,507.246202 at block 99519754). https://docs.brale.xyz/coverage/token-contracts
    // Reviewed 2026-11-04 (owner-approved restatement): the complete native
    // Base + Solana + Stellar registers read 8,786,145.85 MXNe while the
    // CoinGecko cap implied ~1.43M; the 2026-10-19 risk review already calls
    // that cap inconsistent with measured supply. Prefer the native stock.
    preferMcap: true,
  },
  // Reviewed 2026-10-25 (updated 2026-11-23 cur-chains): Ethereum LockRelease /
  // BSC+Monad+X Layer BurnMint pools (X Layer 0.0004 sUSDat seed allows zero).
  // https://docs.chain.link/ccip/directory/mainnet/token/sUSDat
  "susdat-saturn": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "bsc"),
      supplyProbeChain("monad"),
      supplyProbeChain("xlayer", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // 2026-12-12: Flying Tulip's address book and DefiLlama 421 identify three
  // additive native registers. Each token's minter is its local FtUSDCore
  // (Ethereum 26611528, Sonic 83988100, BSC 138845969). DefiLlama stays primary.
  // https://flyingtulip.com/address-book/flying-tulip-address-book-prod.json
  "ftusd-flying-tulip": {
    aggregateContracts: [{ chain: "ethereum" }, { chain: "sonic" }, { chain: "bsc" }],
  },
  // Reviewed 2026-11-22: Ethereum CCIP LockRelease escrows apyUSD for Base,
  // BNB, Monad (reciprocally peer-verified at blocks 26471570/124473582) and
  // Solana BurnMint representations; conserve canonical shares and keep
  // escrowResidual for the remaining ~1.138 apyUSD unmatched pool custody.
  // Preferred since 2026-12-24 (DEC-20261224-1, #2813): CoinGecko's cap is about 4.7M apyUSD
  // above the Ethereum total, which already holds the remote tokens in escrow.
  "apyusd-apyx": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "bsc"),
      supplyProbeChain("monad"),
      { chain: "solana" },
    ],
    canonicalSupplyChain: "ethereum",
    escrowResidual: {
      escrowAddress: "0x0f1bac2ea0311130da778c1ca287204338739f73",
      unattributedChainLabel: "apyUSD unattributed CCIP escrow",
    },
  },
  // DUSD is a Makina Machine share issued canonically on Ethereum and mirrored
  // to Ink through Wormhole NTT locking. Ethereum totalSupply already includes
  // the tokens escrowed for Ink, so the aggregate path must reallocate rather
  // than sum the two deployments.
  "dusd-dialectic": {
    aggregateContracts: [
      { chain: "ethereum" },
      // PublicNode read 3,083.23868026 shares at Ink block 62387803.
      supplyProbeChain("ink", { fallbackRpcUrl: "https://ink-rpc.publicnode.com" }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // GLDT is native on the Internet Computer and reaches Ethereum, Base and
  // Arbitrum through Omnity's ICP-custody lock/mint bridge, so the ICP ledger
  // total already contains the EVM float and is reallocated rather than summed.
  // Verified 2026-07-29: icrc1_total_supply 594,500.00000000 (the ic0.app
  // replica query and the DFINITY ICRC REST indexer agree to the unit, and
  // CoinGecko publishes exactly that figure) against Base 5,345.40392636 +
  // Ethereum 7.64444464 + Arbitrum 0, so every bridge leg is far below the 10%
  // deployment floor. The official token 0x084b…f383b works the other way: the
  // GLDT swap canister burns GLDT on ICP before it mints there. Read 2026-12-24:
  // 494,000 on ICP and 300 on Ethereum, together the 494,300 of the issuer's own
  // feed and exactly the 4,943 grams of locked gold.
  // https://api.gldt.org/v1/tokens/gldt/bridge/supply
  // CoinGecko's cap has only the ICP tokens, so it never replaces this count.
  "gldt-gold-dao": {
    preferMcap: true,
    aggregateContracts: [
      { chain: "icp" },
      { chain: "ethereum", address: "0x86856814e74456893cfc8946bedcbb472b5fa856" },
      { chain: "base", address: "0x86856814e74456893cfc8946bedcbb472b5fa856" },
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "ethereum", address: "0x084b8b9819573a5ebc92b834e06608e0f41f383b", addsToCanonical: true, allowZeroSupply: true },
      { chain: "base", address: "0x084b8b9819573a5ebc92b834e06608e0f41f383b", addsToCanonical: true, allowZeroSupply: true },
    ],
    canonicalSupplyChain: "icp",
  },
  // Reviewed 2026-10-25 (updated 2026-11-23 cur-chains): sUSN locks shares in its
  // Ethereum token contract; conserve canonical totalSupply and isolate self-escrow
  // beyond read satellites. Retain deprecated TAC stock until burned; BSC
  // reads zero at pin (allowZeroSupply), and Sui LayerZero OFT stays in
  // unreadableDeployments / escrowResidual until a reviewed Sui supply reader lands.
  // Reviewed 2026-12-04 (#2394): Sophon mainnet shut down on 2026-11-30 and
  // rpc.sophon.xyz no longer resolves, so the Sophon leg moves to
  // unreadableDeployments like Sui. The canonical Ethereum totalSupply and
  // self-escrow read are unchanged; former Sophon stock now stays inside the
  // unattributed escrow residual until Noon's recovery log settles it.
  "susn-noon": {
    unreadableDeployments: [
      { chain: "sophon", address: "0xb87dbe27db932bacaaa96478443b6519d52c5004" },
      { chain: "sui", address: "0x0a672389b7b73df60d40666ac9545433d59d3128086b9e3a425a66bbffdf4dc5::susn::SUSN" },
    ],
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("zksync"),
      { chain: "starknet" },
      supplyProbeChain("hyperevm"),
      { chain: "base" },
      { chain: "citrea", rpcUrl: "https://rpc.mainnet.citrea.xyz" },
      ...defaultDeployments("berachain", "tac"),
      { chain: "solana" },
      { chain: "bsc", allowZeroSupply: true },
    ],
    canonicalSupplyChain: "ethereum",
    escrowResidual: {
      escrowAddress: "0xe24a3dc889621612422a64e6388927901608b91d",
      unattributedChainLabel: "sUSN unattributed bridge escrow",
    },
  },
  // Reviewed 2026-11-25: JPYm is natively issued on Celo and bridged to Monad
  // via Wormhole NTT (0x7431419fe761e7da37587245c55a35e5a356c91b): Celo NTT
  // Manager mode()=0 (LOCKING, getPeer(48)=self) escrows 4,255,984.92206028
  // JPYm at block 83703975, matching Monad totalSupply() (mode()=1 BURNING,
  // getPeer(14)=self, block 125272619) to the wei. Conserve Celo's 11,555,435.78
  // canonical totalSupply and reallocate Monad out of it rather than summing.
  // Re-pinned 2026-12-16 (#2363, owner ruling D3): Celo block 85537055
  // (0x8dea44f0…8534) supply 11,568,684.268688482261453909 with NTT escrow
  // 4,255,984.92206028 equal to Monad block 131343543 (0x6c9aa26b…d99e) supply,
  // 0 wei residual. DefiLlama 363 still sums both legs (+36.79%), so prefer the
  // conserved Celo stock; both legs answered EIP-1898 hash-pinned reads.
  "jpym-mento": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "celo" },
      supplyProbeChain("monad"),
    ],
    canonicalSupplyChain: "celo",
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2813): the same Wormhole NTT lock as JPYm. The Celo
  // manager 0xbBFbE2791722E93F27C5ce80e3725c8dD8D09697 holds exactly Monad's supply, and
  // DefiLlama 370 adds both. Mento's own pool stock stays counted (#2363).
  "chfm-mento": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "celo" },
      supplyProbeChain("monad"),
    ],
    canonicalSupplyChain: "celo",
  },
  // Reviewed 2026-11-27 (#2169 Wave 2): single issuer-native Celo registers.
  // ZARm 11,300.654418 and XOFm 5,366,598.001186 at Celo block 83921191 match
  // DefiLlama 368 and 371 to the unit.
  "zarm-mento": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "celo" }],
  },
  "xofm-mento": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "celo" }],
  },
  // sUSDS and sDAI are Sky savings NAV wrappers with no DefiLlama market row
  // (llamaId null), so upstream supplies no per-chain breakdown and the
  // CoinGecko intake lanes leave chainCirculating empty. Read Ethereum and all
  // cataloged canonical-bridge deployments: Base/Optimism/Arbitrum/Unichain for
  // sUSDS and Base/Optimism/World Chain for sDAI. Ethereum totalSupply already
  // includes their L1 escrow; the canonical policy below reallocates remote
  // supply instead of adding it. This roster is not an economic supply plan.
  "susds-sky": {
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "optimism", "arbitrum"),
      supplyProbeChain("unichain"),
    ],
    canonicalSupplyChain: "ethereum",
    escrowResidual: {
      escrowByChain: {
        base: "0x7f311a4d48377030bd810395f4ccfc03bdbe9ef3",
        optimism: "0x467194771dae2967aef3ecbedd3bf9a310c76c65",
        arbitrum: "0xa10c7ce4b876998858b1a9e12b10092229539400",
        unichain: "0x1196f688c585d3e5c895ef8954ffb0dcdafc566a",
      },
      unattributedChainLabel: "sUSDS unattributed SkyLink escrow",
    },
  },
  "sdai-sky": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "optimism"),
      supplyProbeChain("worldchain"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // sUSDe has the same shape (llamaId null, CoinGecko detail provider), but its
  // reviewed representations are LayerZero OFTs minted against the Ethereum OFT
  // adapter 0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2, which escrows canonical
  // sUSDe. Ethereum totalSupply() is therefore the conserved global total and
  // every reviewed representation is reallocated out of it. Legs outside
  // buildChainRpcs() carry a verified public endpoint. The TON jetton and the
  // Aptos fungible asset stay unconfigured: neither stock is proven to draw on
  // the adapter escrow (an aptos probe family exists; proof precedes
  // configuration), so the escrow residual is unallocated escrow — it does not
  // contain their balances, and subtracting either stock requires the
  // escrow-proof prerequisites in the evidence-log note beside escrowResidual
  // below.
  "susde-ethena": {
    aggregateContracts: [
      { chain: "ethereum" },
      ...defaultDeployments("plasma", "linea", "fraxtal", "hyperevm", "berachain", "zircuit", "metis"),
      // The X Layer OFT is deployed and reviewed but currently holds no supply.
      supplyProbeChain("xlayer", { allowZeroSupply: true }),
      ...plainDeployments("base", "bsc"),
      ...defaultDeployments("morph-l2", "scroll", "kava", "swellchain", "mode", "mantle"),
      { chain: "arbitrum" },
      supplyProbeChain("manta"),
      // Reviewed 2026-12-21. Blast halted 2026-11-04. Its stranded OFT stock
      // remains fully conserved in "sUSDe unattributed OFT escrow" at the
      // Ethereum adapter 0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2.
      { chain: "optimism" },
      supplyProbeChain("zksync"),
      ...plainDeployments("avalanche", "solana"),
      // Reviewed 2026-11-01: Monad's LayerZero OFT held 16,640,244.562356 sUSDe
      // (MonadScan), previously absorbed by the unattributed escrow residual.
      supplyProbeChain("monad"),
      // Reviewed 2026-12-23: Ink's LayerZero OFT held 636,587.008477 sUSDe and
      // is peered both ways with the Ethereum adapter.
      supplyProbeChain("ink"),
    ],
    canonicalSupplyChain: "ethereum",
    // The unprobed TON jetton and Aptos fungible asset are not proven to draw
    // on the Ethereum OFT Adapter escrow: the 2026-07-29 reconciliation
    // (canonical Ethereum totalSupply 1,240,195,620.187629; TON 2,397,958.18
    // (0.1934%), Aptos 1,074,420.00 (0.0866%) and 13,587,459.52 of escrow
    // matching no reviewed route (1.0956%) were all being published as Ethereum
    // float while the TON and Aptos controls reported a hard 0 share) is
    // arithmetic, not escrow proof. Neither stock may be subtracted from the
    // residual without the escrow-proof requirements in
    // docs/process/report-cards-evidence-log.md ("Escrow and Unmatched-Supply
    // Rows — 2026-11-20").
    escrowResidual: {
      escrowAddress: "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2",
      unattributedChainLabel: "sUSDe unattributed OFT escrow",
    },
  },
  // wsrUSD is an ERC-4626 NAV wrapper with no DefiLlama pegged-asset row
  // (llamaId null), so the CoinGecko fiat-cg lane leaves chainCirculating empty
  // and the V9 supply review caps on runtime-bridge-materiality-unavailable.
  // Reservoir issues every remote deployment through a LayerZero OFT whose
  // Ethereum peer is the OFT Adapter lockbox
  // 0xbb431abd156b960e5b77cc45c75f107e3991258a, so Ethereum totalSupply already
  // escrows them and the canonical reallocation below applies. Chains absent
  // from the worker RPC registry carry an explicit public endpoint; any
  // unreadable leg fails the whole probe closed.
  "wsrusd-reservoir": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "base"),
      supplyProbeChain("berachain"),
      // override: retain this asset's reviewed primary-only supply profile.
      supplyProbeChain("sonic", { fallbackRpcUrl: undefined }),
      ...plainDeployments("arbitrum", "bsc", "avalanche"),
      ...defaultDeployments("unichain", "plume"),
      // override: retain this asset's reviewed primary-only supply profile.
      supplyProbeChain("sei", { fallbackRpcUrl: undefined }),
      ...defaultDeployments("worldchain", "katana", "hyperevm", "linea", "monad"),
      // override: retain this asset's reviewed primary-only supply profile.
      supplyProbeChain("pharos", { fallbackRpcUrl: undefined }),
      { chain: "solana" },
      // Reviewed 2026-10-25: complete the four issuer-listed OFT legs; their
      // stock is already escrowed on Ethereum. MegaETH is observed zero.
      supplyProbeChain("plasma"),
      supplyProbeChain("megaeth", { allowZeroSupply: true }),
      supplyProbeChain("tempo"),
      { chain: "xdc", rpcUrl: "https://rpc.xdcrpc.com" },
    ],
    canonicalSupplyChain: "ethereum",
  },
  // yUSD is canonical on Ethereum. Shares minted on the other nine chains are
  // mirrored into the Ethereum LockBox 0x659b5bc7F2F888dB3D5901b78Cdb34DF270E2231
  // (its sync() source), so Ethereum totalSupply already contains them and they
  // are reallocated, not added. Verified 2026-12-23: the LockBox held
  // 4,454,832.57 yUSD at block 26692010 against 199,409.85 on the nine chains;
  // the residual keeps the unmatched stock out of Ethereum free float.
  // Sonic, Plume, Katana and Plasma have no chain-registry RPC, so pin reviewed
  // public endpoints; any unreadable leg still fails the whole aggregate closed.
  "yusd-yieldfi": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "arbitrum", "base", "optimism"),
      ...defaultDeployments("sonic", "plume", "katana"),
      ...plainDeployments("bsc", "avalanche"),
      supplyProbeChain("plasma"),
    ],
    canonicalSupplyChain: "ethereum",
    // Linea (17.11 yUSD, paused at block 32978561) stays unselected: no lockbox share is confirmed for it.
    escrowResidual: {
      escrowAddress: "0x659b5bc7f2f888db3d5901b78cdb34df270e2231",
      unattributedChainLabel: "yUSD unattributed LockBox escrow",
    },
  },
  // savUSD is Avant's Avalanche-native staking vault mirrored by Chainlink CCIP
  // BurnMint pools. Verified 2026-07-29: the Avalanche CCIP LockRelease pool
  // 0x8FcC42c414E29e8e3dBFa1628CF45E8ed80C999D escrows 52,769,640.25 savUSD
  // against 52,761,208.00 minted on the destination chains, so the canonical
  // Avalanche totalSupply already contains them and is reallocated below rather
  // than summed. Katana currently reads exactly zero and BSC/MegaETH hold
  // reviewed dust, so those legs may contribute zero.
  // Reviewed 2026-12-24 (#2813): Base (3,777,633.84 at block 74585485) and Arbitrum
  // (0.90 at block 536253838, may read zero) complete the CCIP roster. With them the
  // remote supplies equal the pool's 30,594,940.32 (Avalanche block 103967326).
  // Stellar has its own escrow, and Movement stays inside the Avalanche row; see below.
  "savusd-avant": {
    aggregateContracts: [
      ...plainDeployments("avalanche", "ethereum"),
      ...defaultDeployments("linea", "plasma", "berachain"),
      { chain: "bsc", allowZeroSupply: true },
      supplyProbeChain("monad"),
      supplyProbeChain("katana", { allowZeroSupply: true }),
      supplyProbeChain("megaeth", { allowZeroSupply: true }),
      supplyProbeChain("sei"),
      { chain: "stellar" },
      { chain: "base" },
      { chain: "arbitrum", allowZeroSupply: true },
    ],
    canonicalSupplyChain: "avalanche",
    // Escrow stock of either bridge that no listed chain claims stays one separate row, outside
    // Avalanche free float; pool getToken() reverified 2026-12-24.
    // Stellar has its own LayerZero lock/mint adapter: 7,438,921.862003 savUSD
    // locked equals Stellar's supply (Avalanche 103967033, 2026-12-24). Movement's
    // adapter 0x3524609c4d8111d45afc912bf1e1270cd5a1bd85 holds 540.46 savUSD,
    // which stays in the Avalanche row.
    escrowResidual: {
      escrowAddress: "0x8fcc42c414e29e8e3dbfa1628cf45e8ed80c999d",
      dedicatedEscrowByChain: { stellar: "0x465eb8613fd6aab041ad92eef2abe72b2ae7e167" },
      unattributedChainLabel: "savUSD unattributed bridge escrow",
    },
  },
  // cUSDO runs an independent ERC-4626 wrapper on each chain over that chain's
  // own USDO, so nothing escrows anything. Verified 2026-07-29: every remote
  // vault's asset() is the local USDO and its totalAssets() equals its own USDO
  // balance, Ethereum cUSDO balanceOf(self) is 0, and CoinGecko's circulating
  // supply reproduces the Ethereum+Base+BSC sum exactly. The Solana mint adds
  // 817,113.90 cUSDO (+5.3%) that CoinGecko never indexes.
  "cusdo-openeden": {
    aggregateContracts: [
      { chain: "ethereum" }, { chain: "base" }, { chain: "bsc" }, { chain: "solana" },
      // Kaia cUSDO wraps its local USDO, like the other independent vaults.
      supplyProbeChain("klaytn"),
    ],
  },
  // sUSDai uses direct burn/mint across every deployment; the reviewed
  // preference includes additive Solana (6 decimals) and Arc stock omitted by CG.
  // Reviewed 2026-12-23: USD.AI's app also serves X Layer and Ink, burn/mint peers of the Arbitrum
  // OAdapter. X Layer 811,643.645065 (79215725), Ink 25,009.58345 (64486350). https://app.usd.ai/
  "susdai-usd-ai": {
    aggregateContracts: [
      ...plainDeployments("arbitrum", "ethereum", "base"),
      supplyProbeChain("plasma"),
      ...plainDeployments("solana", "arc"),
      supplyProbeChain("xlayer"),
      supplyProbeChain("ink"),
    ],
    preferMcap: true,
  },
  // sYUSD stakes each chain's own YUSD in a local ERC-4626 vault. Verified
  // 2026-07-29: the BSC vault's asset() is BSC YUSD and its totalAssets()
  // equals its own YUSD balance, so it is locally backed rather than escrowed
  // against Ethereum. BSC holds 0.0094% of supply, so allow it to read zero.
  "syusd-aegis": {
    aggregateContracts: [{ chain: "ethereum" }, { chain: "bsc", allowZeroSupply: true }],
  },
  // USDK and XO are single-deployment Solana assets that already resolve
  // through the single-contract probe. They are configured here only so the
  // aggregate lane publishes a per-chain row. The mint supply is unchanged
  // by this projection and does not establish the identity of backing assets.
  "usdk-kast": {
    aggregateContracts: [{ chain: "solana" }],
  },
  "xo-exodus": {
    aggregateContracts: [{ chain: "solana" }],
  },
  // hbUSDT's only deployment is on HyperEVM, a pin-only chain with no Worker
  // registry RPC, so the generic single-contract probe cannot read it. This
  // one-leg roster pins the reviewed HyperEVM supply endpoints; the vault-share
  // totalSupply is the whole global supply. Verified 2026-09-28 on both
  // endpoints: totalSupply 3,204,481.46 hbUSDT (18 decimals), within 0.3% of the
  // ~3.21M units implied by CoinGecko's last (09-26) market cap, so no holder
  // exclusion applies.
  "hbusdt-hyperbeat": {
    aggregateContracts: [supplyProbeChain("hyperevm")],
  },
  // sDOLA's four remote deployments share byte-identical owner-minted ERC-20
  // bytecode with no token()/l1Token()/bridge() surface and no Ethereum escrow,
  // so they sum. Every one of them carries deployment seed dust (Base 0.0212,
  // the rest wei-level), so all four legs must tolerate a zero read.
  "sdola-inverse-finance": {
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "base", allowZeroSupply: true },
      { chain: "optimism", allowZeroSupply: true },
      { chain: "arbitrum", allowZeroSupply: true },
      supplyProbeChain("berachain", { allowZeroSupply: true }),
    ],
  },
  // Reviewed 2026-12-24 (DEC-20261224-1, #2789): OnRe issues ONyc separately on
  // Solana and Ethereum, with no bridge between them, so both supplies add up.
  // CoinGecko's circulating count is about 6M ONyc below these two supplies and
  // does not say which wallets it leaves out.
  // https://docs.onre.finance/technical-resources/token-configuration-and-reference.md
  "onyc-onre": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "solana" }, { chain: "ethereum" }],
  },
  // thBILL is a LayerZero OFT mesh whose Ethereum leg is the MyOFTAdapter
  // lockbox 0xfDD22Ce6D1F66bc0Ec89b20BF16CcB6670F55A5a. Verified 2026-07-29:
  // it escrows 37,999,100.42 thBILL against 37,998,884.22 minted on Arbitrum,
  // Base, HyperEVM and Stable, so Ethereum totalSupply() is the conserved
  // global total and is reallocated below. The Stable-chain representation is
  // now a tracked deployment (chainId 988, 35,612,981.743756 thBILL read
  // 2026-07-29 on two independent endpoints), so it reallocates out of the
  // Ethereum bucket and the per-chain split is finally true.
  // Preferred since 2026-12-24 (DEC-20261224-1, #2789): CoinGecko still counts
  // about 116M thBILL while Ethereum holds 42.7M.
  "thbill-theo": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "arbitrum"),
      { chain: "base", allowZeroSupply: true },
      { chain: "hyperevm", fallbackRpcUrl: HYPEREVM_HISTORY_RPC_URL },
      ...defaultDeployments("stable"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // thUSD is a LayerZero OFT mesh whose Ethereum leg is the OFTAdapter lockbox
  // 0x9AA9Aa0530a6AF70EE7BC47cF1240100f514b065. Verified 2026-09-29 at Ethereum
  // block 26083731: the adapter escrows 50,106,870.731594 thUSD against
  // 49,916,245.786914 minted on Stable and 190,624.946680 on Arbitrum (sum
  // 50,106,870.733574, adapter escrow within rounding of the live reads), so
  // Ethereum totalSupply() 133,670,676.056526 is the conserved global total and
  // is reallocated below. CoinGecko lists theo-usd with a price but zero market
  // cap, so this aggregate is the market-cap admission path. Theo's address page
  // also lists the same OFT on BSC and Mantle, peered with the Ethereum adapter;
  // both read zero on 2026-12-23 (BSC 140927386, Mantle 104927375).
  "thusd-theo": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("stable"),
      { chain: "arbitrum" },
      { chain: "bsc", allowZeroSupply: true },
      supplyProbeChain("mantle", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // Reviewed 2026-11-25: wiTRY's Ethereum LayerZero OFTAdapter lockbox
  // 0x698b7518711bDe4832fDc19F5262DF705c713006 (approvalRequired()=true,
  // token()=wiTRY, peers(30398 & 30416)=0x15b2...de5) holds 63,394,914.393496
  // wiTRY at block 26491782, matching MegaETH 63,394,829.386790 (block 32807727)
  // + Robinhood 85.006706 (block 122992827) to the wei. Ethereum totalSupply()
  // 63,440,164.448328 matches CoinGecko and is conserved; Robinhood dust allows zero.
  "witry-brix": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("megaeth"),
      supplyProbeChain("robinhood", { allowZeroSupply: true }),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // KRWQ's five spokes are self-referencing LayerZero OFTs that all resolve
  // peers(30101) to the Ethereum OFT Adapter 0xbdc82654f3574a113cdbd62f39cbe02e5b522d57
  // (approvalRequired() === true). Verified 2026-07-29: that adapter escrows
  // 790,548,884.86 KRWQ against a 790,537,884.86 spoke total, so summing would
  // double count. Note: this drops the published supply from CoinGecko's
  // Ethereum+Base double count to the conserved 1,069,438,010.15 KRWQ. The
  // Codex leg is a 5 KRWQ seed mint, so allow it to read zero.
  // Re-verified 2026-11-27 (#2169 Wave 2): Ethereum totalSupply 780,683,266.039697
  // (block 26509823) is conserved; the adapter escrows 510,370,539.217545 against a
  // 510,359,539.217545 five-spoke total. The 11,000 KRWQ remainder (including the
  // uncataloged 1,000 KRWQ Solana OFT) publishes under a non-canonical escrow label.
  "krwq-iq": {
    preferMcap: true,
    requireStateClock: true,
    escrowResidual: {
      escrowAddress: "0xbdc82654f3574a113cdbd62f39cbe02e5b522d57",
      unattributedChainLabel: "KRWQ unattributed OFT escrow",
    },
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "polygon"),
      supplyProbeChain("fraxtal"),
      supplyProbeChain("codex", { allowZeroSupply: true }),
      supplyProbeChain("morph-l2"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // cUSD on MegaETH, Tempo and Katana is a LayerZero copy of cUSD locked in Ethereum lockbox
  // 0xa62571ebdffabc3051a2e5b9e1f57b23d830c8fd. DefiLlama adds the first two to the Ethereum total that
  // already holds the lock. Read 2026-12-24 on two operators per chain: Ethereum 47,549,494.285279 with
  // 55,157.433217 locked (block 26701748), MegaETH 4,243.404214 (block 35336793), Tempo 50,909.592840
  // (block 55451081), Katana 2.414163 (block 51395775). The other 2.02 stay in the Ethereum row (#2823).
  // https://docs.cap.app/developers/addresses
  "cusd-cap": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("megaeth"),
      supplyProbeChain("tempo"),
      supplyProbeChain("katana"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // syrupUSDT is an Ethereum ERC-4626 vault mirrored by Chainlink CCIP BurnMint
  // spokes. Verified 2026-12-24 (Ethereum block 26701371): CCIP 2.0 lockbox
  // 0x55d5cd350527a43b5061dc0dbdfcd3592560fadb escrows 52,561,236.47 of the
  // 186,971,482.81 shares against a 52,561,236.37 spoke total, so the canonical
  // total is reallocated rather than summed. The former escrow
  // 0xde76a096c5eadddf97af3fe15ee49d32aeda9822 holds none.
  "syrupusdt-maple": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("plasma"),
      { chain: "bsc" },
      ...defaultDeployments("mantle", "ink"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // syrupUSDC is an Ethereum ERC-4626 vault carried to eight Chainlink CCIP
  // representations. Chainlink's directory identifies Ethereum as the
  // LockRelease leg and every remote token as BurnMint, so Ethereum totalSupply
  // is the conserved global total and the remote supplies are reallocated out
  // of it. Verified 2026-08-23: Monad held 147,171,074.696779 shares at block
  // 98,551,586; the three routes absent from CoinGecko were live but immaterial
  // (Ink 0.000110, Robinhood 0.009000, Tempo 886.105125). Pin reviewed public
  // RPCs for chains outside buildChainRpcs(); any unreadable leg fails closed.
  // Arc joins the same reviewed BurnMint representation partition (2026-10-01),
  // and X Layer on 2026-12-23: 623,050.676382 syrupUSDC at block 79216030.
  "syrupusdc-maple": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "arbitrum", "solana"),
      supplyProbeChain("ink", { allowZeroSupply: true }),
      supplyProbeChain("monad"),
      supplyProbeChain("robinhood", { allowZeroSupply: true }),
      supplyProbeChain("tempo", { allowZeroSupply: true }),
      { chain: "arc" },
      supplyProbeChain("xlayer"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // srUSD has the same Reservoir shape as wsrUSD but a different adapter:
  // 0x316cd39632Cac4F4CdfC21757c4500FE12f64514 (SrusdOftAdapter). Verified
  // 2026-07-29: it escrows 6,882.636512 srUSD, exactly the Berachain
  // totalSupply(), so Ethereum is the conserved total and is reallocated.
  "srusd-reservoir": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("berachain"),
    ],
    canonicalSupplyChain: "ethereum",
  },
  // PGOLD is issuer-native on Arbitrum, which is the conserved global total:
  // its Chainlink CCIP LockRelease pool 0x5b5CE779709360A6B6906b79CAc5029A5B7CCdc4
  // escrows exactly the Ethereum + Pharos burn/mint supply (1,110.0 verified
  // 2026-07-29), and the LayerZero OFTAdapter 0xbfd47e6098017c04957ba218dade65e23f661793
  // escrows the ApeChain OFT representation. Reallocate rather than sum.
  // ApeChain and Pharos are absent from buildChainRpcs(), so pin reviewed
  // public endpoints; any unreadable leg still fails the aggregate closed.
  "pgold-pleasing": {
    aggregateContracts: [
      ...plainDeployments("arbitrum", "ethereum"),
      ...defaultDeployments("apechain", "pharos"),
    ],
    canonicalSupplyChain: "arbitrum",
  },
  // GLDY mints on Base; the Solana Token-2022 mint mirrors stock held there. Reviewed 2026-12-24
  // (#2807): Base totalSupply 3,815.091237 at block 74585485 (two operators), of which wallet
  // 0x02f73759d8f097cbb9b32eb91f8ffa3f56f16257 holds 2,567.545244, exactly the Solana supply at
  // slot 485369317 (two operators). Publish the Base total once and move the Solana part to its own
  // row. Streamex has not confirmed the wallet's role. CoinGecko's 3,077.73 has been
  // frozen for months while Base kept minting, so it is not a fallback.
  "gldy-streamex": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: plainDeployments("base", "solana"),
    canonicalSupplyChain: "base",
  },
  // Reviewed 2026-12-24 (DEC-20261224-3, #2813): two stocks belong to Goldfish, not to a holder. At
  // Ethereum block 26701242 (two operators) they were 6,997,292.89 of 24,998,976.79 GGBR.
  // 1. The loss reserve 0x590c0d2feb641136984ec250c7287c27fa1a05bb, 2,500,000 GGBR, named with its
  //    address on https://goldfishgold.com/transparency ("Aurum Safeguard").
  // 2. The treasury 0x33579c58e7a24f514823fdc549465708a89ec50c, 4,497,292.89 GGBR. No issuer page names
  //    this address. treasury() on the minting factory 0xeed4c1ab31bbb95f53c66dcf40c58880f6f070a6
  //    returns it, the verified source calls it the "reserve wallet", issueTokens() mints the base amount
  //    to it (fees go to separate wallets), and only the issuer's 48-hour timelock can change it.
  // Base is a CCIP copy of Ethereum stock and is empty.
  "ggbr-goldfish-gold": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", excludedHolders: ["0x33579c58e7a24f514823fdc549465708a89ec50c", "0x590c0d2feb641136984ec250c7287c27fa1a05bb"] },
      { chain: "base", allowZeroSupply: true },
    ],
    canonicalSupplyChain: "ethereum",
  },
  // Reviewed 2026-12-24 (#2813): each deployment is issued by IDRX itself, so the stocks add up. The
  // second Solana mint is retired, but the issuer still redeems it 1:1, so it counts (DEC-20261224-3).
  // The excluded wallet is one of the issuer's 2-of-7 minter Safes: MINTER_ROLE was true for it on these
  // six chains on the same day, and own holdings do not count (DEC-20261224-1). Gnosis and World Chain
  // are paused; their holders keep a claim.
  // https://docs.idrx.co/introduction/supported-chain-and-contract-address.md
  // Control record: shared/data/stablecoins/domains/mint-authority/idrx-idrx.json
  "idrx-idrx": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...["polygon", "base", "bsc", "celo"].map((chain) => ({ chain, excludedHolders: ["0x74fc44f2c470fe460f1943e83df689ef2ef2cdd2"] })),
      supplyProbeChain("klaytn", { excludedHolders: ["0x74fc44f2c470fe460f1943e83df689ef2ef2cdd2"] }),
      supplyProbeChain("monad", { excludedHolders: ["0x74fc44f2c470fe460f1943e83df689ef2ef2cdd2"] }),
      { chain: "gnosis" },
      supplyProbeChain("etherlink", { allowZeroSupply: true }),
      supplyProbeChain("worldchain"),
      { chain: "solana", address: "idrxZcP8xiKkYk6XGD4uz1dxEYCWSgKDHqgjsBbwDur" },
      { chain: "solana", address: "idrxTdNftk6tYedPv2M7tCFHBVCpk5rkiNRd8yUArhr" },
    ],
  },
  // XMD, reviewed 2026-12-24 (#2813): https://metaldollar.com/networks lists two live networks, each with
  // its own treasury that mints against deposits, so the two stocks add up. Metal Blockchain and Metal L2
  // are only announced. 2,151,798.00 on XPR Network (head block 420874546, two node operators) and 328.05
  // on Ethereum (block 26701605, three). CoinGecko's cap had stopped moving at about 0.83M XMD.
  // Two wallets do not count (DEC-20261224-1): fee.metal (1,186.02), which the treasury's xmdglobals table
  // names as its fee account and only Metallicus's 2-of-4 controls, and the Ethereum administrator (10.55).
  // Counted, since nothing public shows that the XMD is Metallicus's own: metalpayouts (32,381.03) and
  // metalpay.com (28.88), which users pay into and are paid from, and twelve accounts whose names start
  // with metallicus (300,244). Anyone can choose such a name; no authority links the twelve to Metallicus.
  "xmd-metal-dollar": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "xpr", rpcUrl: "https://proton.greymass.com", fallbackRpcUrl: "https://proton.eosusa.io", excludedHolders: ["fee.metal"] },
      { chain: "ethereum", allowZeroSupply: true, excludedHolders: ["0xa31282a32ea557eea738a392e433fdc5898abe00"] },
    ],
  },
  // KGST, reviewed 2026-12-24 (#2813): the issuer mints and burns on both chains, so the two stocks add up.
  // 764,364,946 on BNB Chain (block 141245743) and 61,460,952 on Tron (solidified block 89151119), two
  // operators each. The issuer's 2-of-5 Safe owns the BNB token and receives every new mint, so what it
  // still holds (1,998) is not counted (DEC-20261224-1). CoinGecko's cap covered BNB Chain only.
  "kgst-kyrgyz-som": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "bsc", excludedHolders: ["0xb94f9247bd181fc9aca4d8694fb3774ed99be5d5"] },
      { chain: "tron", allowZeroSupply: true, rpcUrl: "https://tron-rpc.publicnode.com", fallbackRpcUrl: "https://api.trongrid.io" },
    ],
  },
  // USDrf, reviewed 2026-12-24 (#2813): RealFi issues it apart on Cardano and Ethereum and no bridge can
  // mint it, so the two stocks add up. 5,056,588.95 on Cardano (block 14371384, Koios and AdaStat) and
  // 1,503,922.72 on Ethereum (block 26701315, two operators). DefiLlama's list row covers Cardano only.
  // RealFi's known Ethereum wallets hold none. The sUSDrf vault holds holders' own stakes, so it counts.
  "usdrf-realfi": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "cardano", rpcUrl: "https://api.koios.rest/api/v1" }, { chain: "ethereum" }],
  },
  // XAUm, reviewed 2026-12-24 (#2813): Matrixdock mints on seven chains, and HyperEVM only through a
  // messenger that burns on the source chain, so all eight stocks add up. 17,713.54 in all, the figure on
  // https://www.matrixdock.com/xaum: Ethereum 4,823.77 (block 26701401), BNB Chain 5,584.92 (141248044),
  // Sui 2,633.26 (checkpoint 359498055), Arc 1,703.84 (38072531), Solana 1,575.24 (slot 485463235),
  // Stellar 1,382.36, Plume 6.09 (114475235) and HyperEVM 4.05 (54770027). Two operators each except Sui.
  // The wallet that both EVM tokens name as operator() holds 2.22, which is not counted (DEC-20261224-1).
  // CoinGecko's cap was short by 353.63.
  "xaum-matrixdock": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", excludedHolders: ["0x89bb23e4a82e04a253d9f11767fedf321c127799"] },
      { chain: "bsc", excludedHolders: ["0x89bb23e4a82e04a253d9f11767fedf321c127799"] },
      { chain: "sui" },
      supplyProbeChain("plume", { allowZeroSupply: true }),
      { chain: "solana" },
      { chain: "stellar" },
      { chain: "hyperevm", allowZeroSupply: true, fallbackRpcUrl: HYPEREVM_HISTORY_RPC_URL },
      supplyProbeChain("arc"),
    ],
  },
  // xDAI is the native coin of Gnosis Chain (DEC-20261224-1 item 13). Bridge mints less bridge burns were
  // 38,735,266.09 at block 49956010 on 2026-12-24 (four operators); WXDAI wraps 32,311,183.72 of them.
  // Another 33,283 xDAI sent to the zero address outside the bridge stay counted, as on the bridge's books.
  "xdai-gnosis": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [{ chain: "gnosis", reader: "xdai-native" }],
  },
  // PAXG is issuer-native on Ethereum, Solana, Base and Robinhood Chain. The Ethereum LayerZero
  // OFTWrapper 0xd09ede557ef195983c9544a5724046fbd6e8a3c6 is a burn/mint
  // SupplyController (approvalRequired false; balanceOf 0), so Ethereum
  // totalSupply does not escrow the other chains' float and the legs sum.
  // KPMG's 2026-09-30 PAXG examination reconciles 235 Base PAXG among redeemable
  // tokens (liabilities Ethereum 432,506 / Solana 2,560 / Base 235 / Robinhood 5),
  // and the Base proxy is reviewed as Paxos issuer-native issuance rather than a
  // bridge representation. Explorer reads on 2026-11-01: Ethereum
  // 442,885.899659 + Solana 3,215.284434, with Base the ~235 oz remainder.
  // Robinhood Chain joined on 2026-12-23: 10.000802 PAXG at block 144498115, minted by its own
  // Paxos SupplyControl. https://docs.paxos.com/guides/path/supported-networks.md
  // Do not add CANONICAL_SUPPLY_CHAINS.
  "paxg-paxos": {
    requireStateClock: true,
    aggregateContracts: [{ chain: "ethereum" }, { chain: "solana" }, { chain: "base" }, supplyProbeChain("robinhood")],
  },
  // DGLD is independently gold-backed on Ethereum, Base and Solana after the
  // 2026-06-30 bridge close. Re-verified 2026-11-25: Ethereum 1,603.687 (block
  // 26491782) + Base 401.159 (block 62071814) + Solana Token-2022 812.343 (slot
  // 473723308) = 2,817.189 DGLD, matching CoinGecko (2,817.189) and Gold Token
  // SA's live bar registry (/v1/networks, gap 0) to the unit.
  "dgld-gold-token-sa": {
    aggregateContracts: [{ chain: "ethereum" }, { chain: "base" }, { chain: "solana" }],
  },
  // VNXAU is independently issuer-native across seven deployments. Reviewed
  // 2026-11-25: Ethereum + Polygon + Base + Etherlink + Solana sum to
  // 43,984.43777116 (-0.0354% vs CoinGecko 44,000), classic Stellar reads 0
  // (Horizon ledger 65663736), and Tezos FA2 KT1LSH97386CURN9FgRNqdQJoHaHY6e1vxUv
  // reads 0 (TzKT level 15967010) but is live (paused: false) with no supply
  // probe family. Withhold the whole roster and keep CoinGecko upstream.
  // Independent native Ethereum and Sui receipts. The Sui reader pins Ember's
  // vault and reads its embedded TreasuryCap (coinMetadata.supply is null).
  "eearn-ember": {
    aggregateContracts: [{ chain: "ethereum" }, { chain: "sui" }],
    // Prefer the complete native Ethereum + Sui receipt aggregate over a
    // CoinGecko row that historically covered only Sui.
    preferMcap: true,
  },
  // USTB is native on Ethereum and Solana; Plume is Superstate issuer-native
  // burn/mint (bridge() burns source, no lockbox). Verified 2026-08-19:
  // Ethereum 67,696,661.464479 + Plume 169,698.550490 + Solana 224,120.571877
  // = 68,090,480.586846, matching Superstate's token rows exactly. Superstate
  // book-entry 16,278,150.21 (19.29% of AUM) is not a token and stays outside
  // this token-stock fallback; never partition the book-entry-inclusive CG cap.
  // CG circulating 84,341,804.96 includes it. Plume is absent
  // from buildChainRpcs(), so pin the reviewed public endpoint.
  "ustb-superstate": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("plume"),
      { chain: "solana" },
    ],
  },
  // VBILL is Securitize-native on Avalanche, Ethereum, BSC and Solana (no
  // Wormhole lockbox). Verified 2026-08-19: Avalanche 136,217,752.38 +
  // Ethereum 21,684,333.099655 + BSC 21,501,301.39 + Solana 13,926,019.96
  // = 193,329,406.829655, equal to CoinGecko market cap at $1 NAV.
  "vbill-vaneck": {
    aggregateContracts: [
      ...plainDeployments("avalanche", "ethereum", "bsc", "solana"),
    ],
  },
  // spUSDC is a per-chain Spark ERC-4626 over local USDC. The reviewed
  // aggregate path replaces the former Ethereum-only fallback and publishes
  // a complete chainCirculating split. Verified
  // 2026-08-19: Ethereum 262,732,021.385906 (asset=USDC, totalAssets
  // 271,160,715.325800, convertToAssets(1e6)=1.032081) + Avalanche
  // 11,720,796.241001 (asset=0xb97e…8a6e, totalAssets 12,024,527.957899)
  // = 274,452,817.626907. Ethereum balanceOf(self)=0. X Layer is the same
  // local "Spark Savings USDC" vault shape (asset=0xb6ce…3061); verified
  // 2026-10-23: totalSupply 92,646,552.847606, totalAssets 92,926,672.078548.
  // Every registered contract must be probed, so this leg is required.
  // Reviewed 2026-12-24 (#2813): each vault accrues from its own launch, so one share is worth
  // 1.045305 USDC on Ethereum (block 26699589), 1.034412 on Avalanche (103967326) and
  // 1.009416 on X Layer (79338362). Two operators each.
  "susdc-spark": {
    shareRates: "erc4626",
    aggregateContracts: [{ chain: "ethereum" }, { chain: "avalanche" }, supplyProbeChain("xlayer")],
  },
  // spUSDT is a per-chain Spark ERC-4626 (USDT on Ethereum, USDT0 on Arbitrum
  // and X Layer). USDT0 is collateral, not a bridged spUSDT representation.
  // Verified 2026-08-19: Ethereum 364,164,245.855785 (totalAssets
  // 374,349,718.457184) + Arbitrum 1,273.135898 (totalAssets 1,276.509506)
  // = 364,165,518.991683. Ethereum balanceOf(self)=0. Arbitrum is dust; allow
  // a zero read.
  // Reviewed 2026-12-24 (#2813): one share is worth 1.041414 USDT on Ethereum (block 26699589),
  // 1.015763 USDT0 on Arbitrum (536253838) and 1.015296 on X Layer (79338362).
  "susdt-spark": {
    shareRates: "erc4626",
    aggregateContracts: [
      { chain: "ethereum" },
      { chain: "arbitrum", allowZeroSupply: true },
      supplyProbeChain("xlayer"),
    ],
  },
  // svZCHF is Frankencoin's SavingsVaultZCHF_2 on four chains, each over that chain's own ZCHF and
  // Savings module, so the shares add. Reviewed 2026-12-24 (#2813), two operators each: Ethereum
  // 825,625.09 shares at 1.032666 ZCHF (block 26699589), Gnosis 301,503.61 at 1.042767 (49952094),
  // Base 9,741.25 at 1.016230 (74585485), Optimism 870.65 at 1.011284 (161254318); 1,137,740.60
  // shares, 1,177,772.55 ZCHF. The three remote runtimes equal the verified Ethereum bytecode except
  // for the ZCHF and Savings immutables; every owner() is zero.
  // https://github.com/Frankencoin-ZCHF/Frankencoin/blob/main/exports/address.config.ts
  "svzchf-frankencoin": {
    shareRates: "erc4626",
    aggregateContracts: plainDeployments("ethereum", "gnosis", "base", "optimism"),
  },
  // sUSDD is an independent SavingsUsdd ERC-4626 on Ethereum and BSC over local USDD.
  // No Tron sUSDD token in issuer deployment/collateral pages or CoinGecko platforms.
  // Verified 2026-08-18: ETH 222,174,299.983810 + BSC 12,526,473.143741
  // = 234,700,773.127551 (−0.14% vs CoinGecko 235,033,744.23).
  "susdd-tron-dao-reserve": {
    aggregateContracts: [{ chain: "ethereum" }, { chain: "bsc" }],
  },
  // ZARP is issuer-native on Ethereum, Base, Polygon and Solana. Verified 2026-08-19:
  // Ethereum 41,826,590.83270887 + Base 15,729,937.39 + Polygon 10,020,000.00 +
  // Solana 6,403,393.992399 = 73,979,922.21510787, exactly CoinGecko's circulating.
  // A same-address Gnosis token exists and reads 0; the issuer contract list omits it.
  "zarp-zarp": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "polygon", "solana"),
    ],
  },
  // MXNB is an independently issuer-native FiatTokenV2_2 proxy across six EVMs, plus a
  // Solana Token-2022 mint with its own issuer minter (500 MXNB at slot 485370197).
  // Re-verified 2026-11-25: Ethereum 1,944,524.727714 + Polygon 36,547.877689 +
  // Arbitrum 45,764,259.249495 + Avalanche 2,306,288.787538 + Base 31,381,203.788630
  // + Arc 1,198,977.257144 (block 33065279) = 82,631,801.688210 MXNB, matching
  // CoinGecko circulating (82,631,801.68821) to the displayed unit.
  "mxnb-juno": {
    aggregateContracts: [
      ...plainDeployments("ethereum", "polygon", "arbitrum", "avalanche", "base", "solana"),
      supplyProbeChain("arc"),
    ],
  },
  // GBPe is issuer-native on six EVMs (official Monerium /tokens list). Verified
  // 2026-08-19: Ethereum 0 + Gnosis 422,355.12 + Linea 22,858.47 + Arbitrum 11.00
  // + Base 433.95 + Polygon 21.24 = 445,679.78. CoinGecko total 422,355.12 is
  // the Gnosis leg only. V1 TokenFrontends (Gnosis 0x5cb9…, Polygon 0x7579…)
  // report the same totalSupply as the v2 proxies — do not add them.
  "gbpe-monerium": {
    aggregateContracts: [
      { chain: "ethereum", allowZeroSupply: true },
      { chain: "gnosis" },
      supplyProbeChain("linea"),
      ...plainDeployments("arbitrum", "base", "polygon"),
    ],
  },
  // AxCNH is issuer-native FiatTokenV2 on Conflux and Ethereum (independent masterMinters).
  // Verified 2026-08-19: Ethereum 1,000,000.4 + Conflux 38,128,445.4 = 39,128,445.8,
  // exact CoinGecko circulating. Conflux is absent from buildChainRpcs(); pin the
  // official eSpace endpoint. Ethereum cannot escrow Conflux (1.00M < 38.13M).
  "axcnh-anchorx": {
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("conflux"),
    ],
  },
  // MYRC is Blox issuer-native on Ethereum, Arbitrum, Base and Solana.
  // Verified 2026-08-19: Ethereum 1,054,500 + Arbitrum 4,099,598.66 + Base 500,000
  // + Solana 711,199.990103 = 6,365,298.650103. CoinGecko 5,310,798.650103 equals
  // the three platforms it indexes and omits Ethereum (16.57% of the true total).
  // Reviewed 2026-12-24 (owner ruling DEC-20261224-4, #2823): the excluded wallet counts as Blox's own.
  // No Blox page names it, but Blox's monthly reports leave tokens "authorized but not issued" out of
  // circulation: 4,119,443.98 on 2026-10-31, when this wallet held 4,193,026.29.
  // https://cdn.blox.my/attestations/2026/Blox%20Attestation%20Report-2026-10-October.pdf
  "myrc-blox": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...["ethereum", "arbitrum", "base"].map((chain) => ({ chain, excludedHolders: ["0xce9370cfd7ebc429280d00c226b04593ba512377"] })),
      { chain: "solana" },
    ],
  },
  // EUROT is independently mintable on Avalanche, Ethereum and Polygon.
  // Verified 2026-08-19: Avalanche 160,000 + Ethereum 0 + Polygon 0 = 160,000,
  // exact CoinGecko circulating. Ethereum/Polygon are reviewed live zeros.
  "eurot-token-teknoloji": {
    aggregateContracts: [
      { chain: "avalanche" },
      { chain: "ethereum", allowZeroSupply: true },
      { chain: "polygon", allowZeroSupply: true },
    ],
  },
  // JPYT is minted natively on each OP-Stack chain by that chain's DepositManager.
  // Verified 2026-08-19: Optimism 6,641,129.778467 + Base 992,314.925958 =
  // 7,633,444.704425, exact CoinGecko circulating. Base is 13.00% of the total.
  "jpyt-dephaser": {
    aggregateContracts: [{ chain: "optimism" }, { chain: "base" }],
  },
  // BRLV is Crown's Base-native token. The Base BRLVCanonicalGateway's outbound
  // path calls BRLV burnAssets (and its inbound path mintAssets) rather than
  // escrowing, and the Ethereum bridgedBRLV is a relayer-minted representation,
  // so the two reviewed deployments sum. Verified 2026-09-01: Base
  // 373,483,803.832830 (block 50734266) + Ethereum 24.500000 (block 25881782)
  // = 373,483,828.332830, bit-for-bit CoinGecko's total supply
  // 373,483,828.3328299. The Ethereum leg is 0.0000066% of the total and can be
  // burned to nothing, so allow it to read zero.
  // Reviewed 2026-10-25: issuer-listed Tempo TIP-20 is 6 decimals; include its
  // burn/mint stock, with zero allowed after complete redemption.
  "brlv-crown": {
    aggregateContracts: [
      { chain: "base" },
      { chain: "ethereum", allowZeroSupply: true },
      supplyProbeChain("tempo", { allowZeroSupply: true }),
    ],
  },
  // syzUSD is natively issued on Plasma and carried to Ethereum and Monad by
  // Chainlink CCIP BurnMintTokenPool 1.6.1 spokes whose Plasma counterparty is
  // LockReleaseTokenPool 0x31672de4726227feb22f2dfbcfa985c71bea86b2. Verified
  // 2026-09-01: that pool escrows 23,243,788.814824 syzUSD at Plasma block
  // 31317318 against an Ethereum 809,744.184523 (block 25881782) + Monad
  // 10,153,703.107279 (block 101016246) spoke total of 10,963,447.291802, so the
  // Plasma totalSupply 53,725,933.522240 already contains the remote float and is
  // reallocated rather than summed. CoinGecko's total supply 63,879,636.629519 is
  // its Plasma+Monad platform sum to the wei (it does not index Ethereum) and
  // therefore double counts Monad; conserving the canonical total restates the
  // published supply by -15.82% (krwq-iq double-count precedent). Monad is in
  // buildChainRpcs() as a public-only chain (added for the Dwellir
  // provider-parity lane) and Plasma entered it for the reviewed Curve factory
  // capture, so both legs still pin reviewed public endpoints here and stay
  // independent of that registry.
  // The reviewed Aptos CCIP BurnMint representation joins this same canonical
  // partition (2026-10-01); its pinned-ledger reader is distinct from Movement.
  "syzusd-yuzu": {
    aggregateContracts: [
      supplyProbeChain("plasma"),
      { chain: "ethereum" },
      supplyProbeChain("monad"),
      supplyProbeChain("hyperevm", { allowZeroSupply: true }),
      // override: retain this asset's reviewed primary-only supply profile.
      supplyProbeChain("sei", { fallbackRpcUrl: undefined }),
      // override: pharos.drpc.org answers eth_call with -32601 (method not
      // available; re-checked 2026-09-28), so this leg reads the ZAN primary
      // alone rather than declaring a fallback that can never serve totalSupply.
      supplyProbeChain("pharos", { fallbackRpcUrl: undefined }),
      ...defaultDeployments("berachain", "aptos"),
      // Reciprocal Plasma/Base pool identity reviewed 2026-10-20. This is a
      // represented-stock census leg, not bridge-control or in-flight clearance.
      // totalSupply() read 0 on 2026-10-23; a zero leg is an observed zero, not
      // a failed read, so it must not void the whole partition.
      { chain: "base", allowZeroSupply: true },
    ],
    canonicalSupplyChain: "plasma",
  },
  // IDRT is minted natively on Ethereum, BSC and Polygon: each is an
  // upgradeable Ownable ERC-20 whose owner() is a chain-local PT Rupiah Token
  // Indonesia Safe with the same six signers, so no leg escrows another and the
  // deployments sum.
  // Historical four-ledger verification, 2026-09-01: Ethereum 44,876,696,516.00 (block
  // 25881782) + BSC 31,739,108,295.00 (block 119325993) + Polygon
  // 14,040,000,000.000000 (block 93035233) + Harmony 1,201,000.00 (block 93230607)
  // = 90,657,005,811.00. RESTATEMENT: CoinGecko's 173,856,905,811 reconciles to
  // the unit as (live Ethereum+BSC+Polygon totalSupply sum + a flat
  // 40,000,000,000 issuer-declared addend) - bit-exact against history through
  // 2025-08-30, when the series froze (the issuer's own supply API at
  // api-client.rupiahtoken.com/v1/supply is dead) - so 43,201,101,000 of
  // subsequent on-chain burns were never applied, and the Harmony 1,201,000 CG
  // never counted closes the 83,199,900,000 delta exactly. Known gap: the
  // issuer's own site names two further ledgers this aggregate cannot read -
  // IDRTB (BEP-2 IDRTB-178, chain sunset Jun 2024, ~90B with 98.98% parked in
  // one post-migration address) and IDRTL (permissioned Luniverse, no public
  // explorer); the flat 40B addend is issuer-declared supply on those unreadable
  // ledgers and stays outside this aggregate.
  // Publishing the pinned reads restates supply by -47.86%; even crediting
  // IDRTB/IDRTL at face value, CoinGecko's own basis would give ~130.7B today,
  // never the frozen 173.9B (owner-ratified 2026-09-01).
  // Reviewed 2026-11-12: Harmony shard 0 unreadable since 2026-11-11 (both
  // official endpoints HTTP 502; network closure proposed). Its frozen
  // 1,201,000 IDRT lock-mint representation (0.0014%) joins IDRTB/IDRTL outside
  // the readable perimeter, not as observed zero; the three issuer-native legs sum.
  "idrt-rupiah-token": {
    preferMcap: true,
    unreadableDeployments: [{ chain: "harmony", address: "0xcefbea899cfccdc653b171d063481b622086be3f" }],
    aggregateContracts: [
      ...plainDeployments("ethereum", "bsc", "polygon"),
    ],
  },
  // cNGN is issued separately on each network, and Bantu and ADI have no
  // supported supply reader. A partial sum cannot prove its global supply;
  // leave it on upstream supply until every network can be read.
  "usg-tangent": {
    // Reviewed 2026-11-02: USG's circulating stock is its issuer-native Ethereum
    // totalSupply less the two PegKeeper balances Tangent's own UI excludes
    // (`CURATED_ONCHAIN_SUPPLY_EXCLUSIONS`). The CoinGecko market cap counts that
    // keeper inventory, so it must never replace the adjusted read.
    // https://etherscan.io/token/0xB1c2Db5d6cA03FCe73dBd304d320bF76C55Ae1B1
    preferMcap: true,
    // Tangent mints USG inventory to PegKeeper contracts that deposit/withdraw
    // from protocol liquidity pools. Tangent's own UI excludes those live
    // balances from circulating USG, so Pharos mirrors that rule.
    excludedBalances: {
      chain: "ethereum",
      holderAddresses: [
        "0xf89615f75c8161dc185c03020240905f6b66bad9",
        "0x8a7f16508d1e8b48bdf36023f378cc04d9506d4e",
      ],
      supplySource: "onchain-circulating-supply",
      historicalBackfillStartDay: startOfUtcDaySec(new Date(Date.UTC(2026, 4, 7))),
    },
  },
  "sfrax-frax": {
    preferMcap: true,
  },
  // === #2169 Wave-1 non-USD reviewed on-chain supply checkpoints (clocked native DEWS velocity) ===
  // EURCV: SG-FORGE issuer-native across Ethereum, XRPL, Stellar and Solana (no lock/mint bridge).
  // Verified live 2026-11-22: Ethereum 141,867,733.95 + XRPL 10,000,000.00 (validated ledger
  // 108496941, zero frozen/locked) + Stellar 15,030,600.00 (Horizon classic EURCV) + Solana
  // 1,938,004.30 = 168,836,338.25 EURCV (-0.0535% vs DefiLlama implied 168,926,766.20;
  // SG-FORGE 22/11/2026 disclosure 169,866,718.22). Stellar metadata stores the bare issuer
  // G-account, so bind classic code EURCV explicitly.
  "eurcv-societe-generale-forge": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("xrpl"),
      { chain: "stellar", stellarAssetCode: "EURCV" },
      { chain: "solana" },
    ],
  },
  // BRLA: Avenia issuer-native OPERATOR_ROLE mint/redeem across EVM chains (no lockbox).
  // Verified live 2026-11-22 (Wave 1) and re-verified 2026-11-23 (D5 on-chain state clocks):
  // Moonbeam halted at final block 16796699 (2026-08-10T11:36:12Z); its frozen 4,294.09 BRLA
  // (0.0013% of 324.46M supply; DefiLlama reported 0) stays outside the live clocked perimeter in
  // unreadableDeployments so Polygon, Gnosis and Celo enforce fresh EIP-1898 block clocks.
  // 2026-12-24 (DEC-20261224-1, #2813): six more native Avenia contracts join. The same Avenia
  // keys hold their mint and upgrade roles. Avenia also supports BRLA on Solana but names no mint,
  // so Solana stock is not counted.
  "brla-brla-digital": {
    preferMcap: true,
    requireStateClock: true,
    unreadableDeployments: [{ chain: "moonbeam", address: "0xfeb25f3fddad13f82c4d6dbc1481516f62236429" }],
    aggregateContracts: [
      ...plainDeployments("polygon", "gnosis", "celo", "base", "ethereum", "bsc"),
      { chain: "avalanche", allowZeroSupply: true },
      supplyProbeChain("arc", { allowZeroSupply: true }),
      supplyProbeChain("tempo"),
    ],
  },
  // BRZ, reviewed 2026-12-24 (DEC-20261224-1, #2813): sum the ten contracts Transfero lists at
  // https://transfero.com/brz-stablecoin, each an independent native register. CoinGecko still
  // counts the retired 4-decimal BNB Chain and Avalanche tokens. Not counted: Stellar and Algorand
  // (issued in advance in round amounts, and the unissued part is not published), Moonbeam (halted
  // since 2026-08-10), and Gnosis and Optimism, which Transfero no longer lists (1,250,000 and 0 BRZ).
  // Chiliz has no shared supply route, so its two public endpoints sit here.
  "brz-transfero": {
    preferMcap: true,
    requireStateClock: true,
    unreadableDeployments: [
      { chain: "gnosis", address: "0x0a06c8354a6cc1a07549a38701eac205942e3ac6" },
      { chain: "optimism", address: "0xe9185ee218cae427af7b9764a011bb89fea761b4" },
      { chain: "moonbeam", address: "0x3225edCe8aD30Ae282e62fa32e7418E4b9cf197b" },
      { chain: "algorand", address: "112866019" },
      { chain: "stellar", address: "BRZ-GABMA6FPH3OJXNTGWO7PROF7I5WPQUZOB4BLTBTP4FK6QV7HWISLIEO2" },
    ],
    aggregateContracts: [
      ...plainDeployments("ethereum", "polygon", "bsc", "base", "arbitrum", "avalanche", "solana"),
      { chain: "celo", allowZeroSupply: true },
      { chain: "chiliz", rpcUrl: "https://rpc.chiliz.com", fallbackRpcUrl: "https://rpc.ankr.com/chiliz" },
      supplyProbeChain("tempo", { allowZeroSupply: true }),
    ],
  },
  // EURAU, reviewed 2026-12-24 (DEC-20261224-1, #2813): AllUnity's ten native registers. DefiLlama 319
  // leaves out Stellar, Arbitrum and Solana. Small registers may be redeemed to zero.
  "eurau-allunity": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "stellar"),
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "optimism", allowZeroSupply: true },
      { chain: "polygon", allowZeroSupply: true },
      { chain: "bsc", allowZeroSupply: true },
      { chain: "solana", allowZeroSupply: true },
      supplyProbeChain("arc", { allowZeroSupply: true }),
      supplyProbeChain("tempo", { allowZeroSupply: true }),
    ],
  },
  // ZARU, reviewed 2026-12-24 (DEC-20261224-1, #2813): four native registers. CoinGecko counts
  // Solana only. The issuer's November 30 report counts the Arc tokens as circulating.
  "zaru-blocktower": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("solana", "ethereum"),
      { chain: "base", allowZeroSupply: true },
      supplyProbeChain("arc"),
    ],
  },
  // AUDX, reviewed 2026-12-24 (DEC-20261224-1, #2813, #2823): twelve native registers. CoinGecko leaves
  // out Ink. XDC and Redbelly have no shared supply route. Redbelly has one public operator, so an
  // outage there keeps the last count. The last five hold 1 AUDX, on Solana.
  "audx-aussie-dollar-token": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "polygon", "base"),
      supplyProbeChain("ink"),
      supplyProbeChain("conflux", { allowZeroSupply: true }),
      { chain: "xdc", rpcUrl: "https://xdc.drpc.org", fallbackRpcUrl: "https://rpc.ankr.com/xdc" },
      { chain: "redbelly", rpcUrl: "https://governors.mainnet.redbelly.network" },
      { chain: "bsc", allowZeroSupply: true },
      { chain: "arbitrum", allowZeroSupply: true },
      supplyProbeChain("morph-l2", { allowZeroSupply: true }),
      supplyProbeChain("hyperevm", { allowZeroSupply: true }),
      { chain: "solana", allowZeroSupply: true },
    ],
  },
  // ZCHF: Frankencoin native Ethereum + seven Chainlink CCIP BurnMintTokenPool 1.5.1 L2 spokes.
  // Verified live 2026-11-22: Ethereum CCIP pool 0x9359cd75549DaE00Cdd8D22297BC9B13FbBe4B79 holds
  // 0 ZCHF (zero escrow double-count); Ethereum 27,751,496.09 + Optimism 1,960,211.88 + Gnosis
  // 1,201,882.65 + Base 1,608,214.90 + Arbitrum 15,054.19 + Polygon 1,133.02 + Avalanche 16.67 +
  // Sonic 4.00 = 32,538,013.40 ZCHF (-0.0050% vs DefiLlama implied 32,539,636.63).
  "zchf-frankencoin": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "optimism", "gnosis", "base", "arbitrum", "polygon"),
      { chain: "avalanche", allowZeroSupply: true },
      supplyProbeChain("sonic", { allowZeroSupply: true }),
    ],
  },
  // EURI: Banking Circle issuer-native deployments on Ethereum and BSC (no bridge lockbox).
  // Verified live 2026-11-22: Ethereum 25,539,092.81 + BSC 2,963,988.35 = 28,503,081.16 EURI
  // (bit-exact match to DefiLlama implied 28,503,081.16).
  "euri-banking-circle": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "bsc"),
    ],
  },
  // === #2169 D5: EURC reviewed on-chain circulating supply checkpoints ===
  // Circle issuer-native across ten chains; five lock/mint bridge representations (Polygon,
  // Sonic, Tempo, Cardano, Optimism) remain conserved in Ethereum totalSupply(). On Solana,
  // Circle holds unreleased pre-mint inventory in three published SPL token accounts
  // (circlefin/centre-ecosystem eurc/solana/minters.json) that must be subtracted atomically
  // at the same finalized slot. Verified live 2026-11-23: Ethereum 322,465,823.79 + Base
  // 48,557,235.90 + Avalanche 3,661,692.96 + World Chain 417,589.73 + Stellar 4,571,572.20 +
  // Solana 69,162,684.27 (115,017,211.83 gross - 45,854,527.56 pre-mint) + Cronos 274,243.04 +
  // Plasma 231,394.28 + Arc 10,418,885.19 = 459,761,121.36 EURC (-0.000055% vs Circle API
  // 459,761,376.36). Ink added 2026-12-22: FiatToken direct mints by authorized Circle minters,
  // no lock or bridge; 20,201,621.82 EURC at Ink block 64476216. The ten chains then match the
  // Circle API total of 490,375,864.26.
  "eurc-circle": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "avalanche"),
      supplyProbeChain("worldchain"),
      { chain: "stellar" },
      {
        chain: "solana",
        excludedTokenAccounts: [
          "89LjSs8wP3EZNCKcs8aCxngQaEuyhUyGE4STkFwNgRT3",
          "HQHDva1bR4vqxvz6Y8yaLvqkD4AeWCDso8aJ9v5rfLHY",
          "A6sLLUWebvoUUnQoCiB45ktetd34iamfD8kwTsBSReAb",
        ],
      },
      supplyProbeChain("cronos"),
      { chain: "plasma" },
      supplyProbeChain("arc"),
      supplyProbeChain("ink"),
    ],
  },
  // Reviewed 2026-12-22: USAT's Ethereum OFT adapter locks every remote token. Ethereum block
  // 26688604 stock 214,767,534.5 and adapter lock 37,898,785.755779 equal Avalanche
  // 37,560,288.629173 (103833258) plus Celo 338,497.126606 (86073869) to the unit, so the
  // total is conserved and only the chain split moves off DefiLlama's Ethereum-only row.
  // https://usat.io/supported-protocols
  "usat-tether": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [...plainDeployments("ethereum", "avalanche", "celo")],
    canonicalSupplyChain: "ethereum",
    escrowResidual: {
      escrowAddress: "0x18171f318a49051301c3422b6042fca2d8be43df",
      unattributedChainLabel: "USAT unattributed OFT escrow",
    },
  },
  // Reviewed 2026-12-22: yoUSD shares are independent liabilities of three local ERC-4626
  // vaults. Each mints only on a local USDC deposit and redeems only on its own chain; no
  // bridge or lock path exists. CoinGecko indexes Base alone. Base 3,062,196.801737 (73921025),
  // Ethereum 10,016,196.984477 (26688599), Arbitrum 113,990.448048 (535783413):
  // 13,192,384.234262 yoUSD. https://docs.yo.xyz/protocol/contract-addresses
  "yousd-yield-optimizer": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [...plainDeployments("base", "ethereum", "arbitrum")],
  },
  // Reviewed 2026-12-23: USDat's Ethereum CCIP LockBox backs every remote token. Ethereum block
  // 26689445 stock 73,779,443.919389; the LockBox held 57,529,349.268022 (26689456), equal to
  // Monad 20,279,868.084513 (133154245), BSC 1,137,750.169686 (140926728) and X Layer
  // 36,111,731.013823 (79215733) to the unit. The total is conserved; DefiLlama has no X Layer row.
  // https://saturncredit.gitbook.io/saturn-docs/operations-and-governance/key-addresses.md
  "usdat-saturn": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("monad"),
      { chain: "bsc" },
      supplyProbeChain("xlayer"),
    ],
    canonicalSupplyChain: "ethereum",
    escrowResidual: {
      escrowAddress: "0x294c10d55e6b7580ab88dff5a873572e8db6dedc",
      unattributedChainLabel: "USDat unattributed CCIP escrow",
    },
  },
  // Reviewed 2026-12-23: USDSC wraps the $M held on its own chain, and moving it burns one wrapper
  // and mints the other, so the two supplies sum. Soneium 4,566,432.880924 (32425007) and Ethereum
  // 63,733.972765 (26689445); DefiLlama and CoinGecko report Soneium only. https://app.startale.com/
  "usdsc-startale": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [supplyProbeChain("soneium"), { chain: "ethereum", allowZeroSupply: true }],
  },
  // Reviewed 2026-12-23: Hex Trust issues USDX natively on three chains with no escrow between them.
  // Ethereum 666,255.778994 (26689456), Flare 10,459,295.588549 (77454049) and Songbird 827,319.11
  // (140931813) match the issuer's all-chain figure of 11,952,870.48. DefiLlama 263 still reads the
  // replaced Ethereum contract 0x7a486f809c952a6f8dec8cb0ff68173f2b8ed56c.
  // https://api.htdigitalassets.com/alm-stablecoin-db/metrics/allchains_usdx_supply
  "usdx-hex-trust": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum" },
      supplyProbeChain("flare", { fallbackRpcUrl: "https://rpc.ankr.com/flare" }),
      { chain: "songbird", rpcUrl: "https://songbird-api.flare.network/ext/C/rpc", fallbackRpcUrl: "https://rpc.au.cc/songbird" },
    ],
  },
  // Reviewed 2026-12-23: both Midas funds mint natively per chain, and CoinGecko's cap already equals
  // the sum, so these rosters add the chain split and a native fallback without a preference.
  // mF-ONE: Ethereum 57,892,869.556476, Robinhood Chain 0.063348 (144495503). mGLOBAL: Ethereum
  // 49,133,828.856806, Avalanche 5 (103844924).
  // https://github.com/midas-apps/contracts/blob/main/config/constants/addresses.ts
  "mf-one-midas": {
    aggregateContracts: [{ chain: "ethereum" }, supplyProbeChain("robinhood", { allowZeroSupply: true })],
  },
  "mglobal-midas-fasanara": {
    aggregateContracts: [{ chain: "ethereum" }, { chain: "avalanche", allowZeroSupply: true }],
  },
  // === #2306: wM (wm-m0) 17-chain reviewed native on-chain supply plan (Option A2, owner decision A5 2026-11-25) ===
  // M0 Portal V2, Portal Lite (Plume), Portal V1, and Solana Portal V2 atomically unwrap (burn)
  // wM into $M on send and wrap (mint) $M into wM on delivery; only $M is locked in Ethereum
  // HubPortal, so every chain's wM.totalSupply() is distinct 1:1 $M-backed supply (zero wM
  // escrow deduction). Pinned EIP-1898 + finalized-Solana reads (2026-11-25): 17 CHAIN_META
  // deployments total 70,143,205.87 wM (~99.896% of global wM). Ethereum HubPortal (block
  // 26491774) proves Nexus (chainId 3946) is an isolated spoke (bridgedPrincipal == 1.380000,
  // bounding Nexus wM to <= 1.520478 wM while RPC stays down); Nexus is recorded in
  // unreadableDeployments. Mantra EVM (72,948.06 wM) and Moca (2.31 wM) stay outside this
  // perimeter as a permanent reviewed exclusion (owner ruling D6, #2370; re-open trigger in
  // docs/supply-snapshot.md#coverage-decisions).
  "wm-m0": {
    preferMcap: true,
    requireStateClock: true,
    unreadableDeployments: [
      { chain: "nexus", address: "0x437cc33344a0b27a429f795ff6b469c72698b291" },
    ],
    aggregateContracts: [
      ...plainDeployments("ethereum", "solana"),
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "base", allowZeroSupply: true },
      { chain: "plume", allowZeroSupply: true, fallbackRpcUrl: SUPPLY_RPC_DEFAULTS.plume.fallbackRpcUrl },
      { chain: "linea", allowZeroSupply: true, fallbackRpcUrl: SUPPLY_RPC_DEFAULTS.linea.rpcUrl },
      { chain: "bsc", allowZeroSupply: true },
      { chain: "hyperevm", allowZeroSupply: true, fallbackRpcUrl: HYPEREVM_HISTORY_RPC_URL },
      supplyProbeChain("soneium", { allowZeroSupply: true }),
      { chain: "plasma", allowZeroSupply: true },
      supplyProbeChain("citrea", { allowZeroSupply: true }),
      { chain: "monad", allowZeroSupply: true },
      { chain: "optimism", allowZeroSupply: true },
      supplyProbeChain("rise", { allowZeroSupply: true }),
      supplyProbeChain("0g", { allowZeroSupply: true }),
      supplyProbeChain("sei", { allowZeroSupply: true }),
      supplyProbeChain("fluent", { allowZeroSupply: true }),
    ],
  },
  // === #2169 Wave 2 non-USD reviewed native supply checkpoints (Pricing v7.2) ===
  // tGBP: issuer-native StableTokenV1OFT deployments on Ethereum, Base, BSC, Polygon,
  // Avalanche, Arbitrum, Gnosis and Arc plus a Solana SPL mint; LayerZero OFT moves burn
  // and mint, with no lockbox escrow. Pinned 2026-11-27 sum: 19,670,210.774473 tGBP
  // (Ethereum 14,042,025.54, Base 5,272,725.21, Solana 211,743.17, Polygon 62,933.45,
  // Arbitrum 58,003.01, BSC 21,279.15, Gnosis 1,485.16, Avalanche 16.08, Arc 0.000361),
  // matching DefiLlama 317 to the unit. Avalanche and Arc dust allow zero.
  "tgbp-tokenised": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      ...plainDeployments("ethereum", "base", "bsc", "polygon"),
      { chain: "avalanche", allowZeroSupply: true },
      ...plainDeployments("solana", "arbitrum", "gnosis"),
      supplyProbeChain("arc", { allowZeroSupply: true }),
    ],
  },
  // === #2393: CADC legacy + successor registers (owner ruling D10, Pricing v7.2) ===
  // CADC Reserve Trust reissued CADC on six-decimal Ethereum, Base, Polygon and Solana
  // contracts (loon.finance/cadc). The 1:1 migration closed 2026-11-26; legacy CADC stays
  // redeemable for CAD via Paytrie, so both registers are outstanding claims. Migration
  // burns the legacy tokens (Ethereum 53,826.49 and Base 26,422.02 burned through
  // intermediaries with no parked balance) and mints the successor to the holder, so the
  // registers add. Pinned 2026-11-27: legacy Ethereum 798,488.25 + Polygon 52,574.23 +
  // Arbitrum 15,100.00 + Base 1,213,884.19 + Linea 10,000.00 + Solana 10,001.00 =
  // 2,100,047.67; successor Ethereum 63,926.49 + Base 692,221.47 + Polygon 26,106.67 +
  // Solana 37,622.16 = 819,876.79; total 2,919,924.46 CADC. DefiLlama 145 counts only the
  // four legacy EVM registers. Closed legacy registers may redeem to zero.
  "cadc-cad-coin": {
    preferMcap: true,
    requireStateClock: true,
    aggregateContracts: [
      { chain: "ethereum", address: "0xcadc0acd4b445166f12d2c07eac6e2544fbe2eef", allowZeroSupply: true },
      { chain: "polygon", address: "0x9de41aff9f55219d5bf4359f167d1d0c772a396d", allowZeroSupply: true },
      { chain: "arbitrum", allowZeroSupply: true },
      { chain: "base", address: "0x043eb4b75d0805c43d7c834902e335621983cf03", allowZeroSupply: true },
      { chain: "linea", allowZeroSupply: true, fallbackRpcUrl: SUPPLY_RPC_DEFAULTS.linea.rpcUrl },
      { chain: "solana", address: "9ewjJpmD1ES83RDRFnHs7V2hUdH76WAVjdvu6UV6WNo7", allowZeroSupply: true },
      { chain: "ethereum", address: "0x49a6f6aeab68ea001beaa4815186eb22fbdccf2a" },
      { chain: "base", address: "0x5e63e9c06c3f2c779ef29a8071f94f5a724eb5e4" },
      { chain: "polygon", address: "0x74d9423a2886618522f7c992edf647ea707a38eb" },
      { chain: "solana", address: "52spLAAFjKMwhNJ3TL2PUAUGYGgXsbvipP4whRtBp82S" },
    ],
  },
  // Missing legs, reviewed 2026-12-24 (#2813) at pinned blocks on two operators each.
  // wARS: Ripio mints on every chain and its bridge burns at the source (deposit contract
  // 0x465e...5d47 holds 0 on Ethereum, Base, Arc and HyperEVM). DefiLlama lists seven chains.
  // HyperEVM 901,538,890.93 (54769146); Arc 128,849,892.84 (38070799) less 120,353,474.26 in the
  // distribution wallet. The two wallets are the ones DefiLlama leaves out on every chain (PR #996).
  "wars-argentine-peso": {
    missingLegs: [
      { chain: "hyperevm", fallbackRpcUrl: HYPEREVM_HISTORY_RPC_URL, excludedHolders: RIPIO_UNRELEASED_WALLETS, providerChain: "hyperliquid" },
      supplyProbeChain("arc", { excludedHolders: RIPIO_UNRELEASED_WALLETS }),
    ],
  },
  // frxUSD: burn-and-mint. The Fraxtal and Ethereum adapters hold 0 frxUSD. 3,207,965.63 (499716080);
  // 99.99% is in USDso's custodian (0xEBc8...66D9). USDso is a wrapper outside the market total, so it is counted once.
  "frxusd-frax": { missingLegs: [supplyProbeChain("somnia", { fallbackRpcUrl: "https://somnia.publicnode.com" })] },
  // UUSD: issued separately on each chain, no bridge. Robinhood Chain 100,000,000 less 99,574,251.12 in the issuer's inventory
  // Safe (145851574), the address DefiLlama leaves out on BNB Chain: 425,748.88. Ethereum and Base hold no supply.
  "uusd-anything-labs": {
    missingLegs: [supplyProbeChain("robinhood", { excludedHolders: ["0xd73ad673103c44649f40e0328b81391d34738804"] })],
  },
  // USDm: burn-and-mint (the NTT manager holds 0 USDm on Celo) plus a local reserve minter. 142,269.25 (99615362).
  "cusd-celo": { missingLegs: [{ chain: "polygon" }] },
};

export function reviewedMissingLegs(stablecoinId: string): readonly ReviewedMissingLeg[] {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[stablecoinId]?.missingLegs ?? [];
}

export function reviewedMissingLeg(stablecoinId: string, chainId: string | undefined): ReviewedMissingLeg | undefined {
  return reviewedMissingLegs(stablecoinId).find(({ chain }) => chain === chainId);
}

// These canonical-chain totalSupply values already include tokens escrowed for
// the listed lock/mint representations. Reallocate that supply across chains
// instead of adding representation supplies to the canonical total.
export const CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS).flatMap(([id, plan]) =>
    plan.canonicalSupplyChain ? [[id, plan.canonicalSupplyChain]] : []),
);

export { CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS };

export type CuratedAggregateEscrowResidualConfig = (
  | {
    escrowAddress: string;
    /** Chains locked in their own canonical-chain escrow instead of the shared pool; each must cover its leg. */
    dedicatedEscrowByChain?: Readonly<Record<string, string>>;
    escrowByChain?: never;
  }
  | { escrowByChain: Readonly<Record<string, string>>; escrowAddress?: never; dedicatedEscrowByChain?: never }
) & {
  /**
   * Deliberately non-canonical `chainCirculating` label for escrowed supply
   * that no configured representation leg claims. `resolveChainId()` must
   * return null for it so V9 pools it under the unmatched-chain-label route
   * instead of silently crediting it to the canonical chain.
   */
  unattributedChainLabel: string;
};

/**
 * Canonical-chain escrow reads that split a reallocating aggregate's canonical
 * row into free float and an explicit unattributed remainder. Without this the
 * remainder (untracked representations plus any escrow that matches no route)
 * hides inside the canonical chain's published supply and grows unobserved.
 */
export const CURATED_AGGREGATE_ESCROW_RESIDUALS: Readonly<Record<string, CuratedAggregateEscrowResidualConfig>> = Object.fromEntries(
  Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS).flatMap(([id, plan]) =>
    plan.escrowResidual ? [[id, plan.escrowResidual]] : []),
);

export function isZephyrScannerSupplyId(id: string): boolean {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[id]?.nativeWorkflow === "zephyr-scanner";
}

function reviewedSupplyLeg(meta: Pick<StablecoinMeta, "id">, contract: OnchainSupplyContract): ReviewedOnchainSupplyDeployment | undefined {
  return REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.aggregateContracts
    ?.find((deployment) => deployment.chain === contract.chain
      && (deployment.address == null || deployment.address === contract.address));
}

export function reviewedOnchainSupplyReader(
  meta: Pick<StablecoinMeta, "id">,
  contract: OnchainSupplyContract,
): ReviewedOnchainSupplyDeployment["reader"] {
  return reviewedSupplyLeg(meta, contract)?.reader;
}

/**
 * XPR, Tron and Cardano are read only as a leg of a reviewed plan. A coin without one gets no lone-contract
 * fallback and no raw dropout evidence from them: nobody has checked its issuer stock there.
 */
const PLAN_ONLY_SUPPLY_FAMILIES: ReadonlySet<OnchainSupplyProbeFamily> = new Set(["xpr", "tron", "cardano"]);

export function lacksReviewedSupplyLeg(meta: Pick<StablecoinMeta, "id">, contract: OnchainSupplyContract): boolean {
  const family = onchainSupplyProbeFamily(contract);
  return family != null && PLAN_ONLY_SUPPLY_FAMILIES.has(family) && !reviewedSupplyLeg(meta, contract);
}

/**
 * Resolve which supply reader can read a tracked deployment, or null when no
 * reader exists for that chain family or the address shape is wrong.
 */
export function onchainSupplyProbeFamily(
  contract: OnchainSupplyContract,
  stellarAssetCode?: string,
): OnchainSupplyProbeFamily | null {
  if (contract.chain === "sui") return contract.address === EEARN_SUI_COIN_TYPE || contract.address === XAUM_SUI_COIN_TYPE ? "sui" : null;
  switch (NON_EVM_PROBE_FAMILY_BY_CHAIN[contract.chain]) {
    case "solana":
      return contract.address.length > 0 ? "solana" : null;
    case "movement":
      return HEX32_ADDRESS_RE.test(contract.address) ? "movement" : null;
    case "aptos":
      return HEX32_ADDRESS_RE.test(contract.address) ? "aptos" : null;
    case "starknet":
      return HEX32_ADDRESS_RE.test(contract.address) ? "starknet" : null;
    case "icp":
      return ICP_CANISTER_ID_RE.test(contract.address) ? "icp" : null;
    case "stellar":
      // eslint-disable-next-line security/detect-unsafe-regex -- bounded optional code plus fixed-width StrKey; linear.
      return /^(?:[a-zA-Z0-9]{1,12}-)?C[A-Z2-7]{55}$/.test(contract.address)
        || /^[a-zA-Z0-9]{1,12}-G[A-Z2-7]{55}$/.test(contract.address)
        || (stellarAssetCode != null
          && /^[a-zA-Z0-9]{1,12}$/.test(stellarAssetCode)
          && /^G[A-Z2-7]{55}$/.test(contract.address)) ? "stellar" : null;
    case "xrpl": {
      const [currency, issuer, extra] = contract.address.split(".");
      return contract.decimals === null && contract.amountEncoding?.kind === "xrpl-issued-currency"
        && extra === undefined && XrplIssuedCurrencyAmountSchema.safeParse({ currency, issuer, value: "0" }).success
        ? "xrpl" : null;
    }
    // Policy id followed by the asset name, both in hex.
    case "cardano":
      return /^[0-9a-f]{58,120}$/.test(contract.address) && contract.address.length % 2 === 0 ? "cardano" : null;
    case "tron":
      return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(contract.address) ? "tron" : null;
    case "xpr":
      return /^[a-z1-5.]{1,12}$/.test(contract.address) ? "xpr" : null;
    default:
      break;
  }

  return CHAIN_META[contract.chain]?.type === "evm" && isEvmAddress(contract.address) ? "evm" : null;
}

// Test seam (keep exported): the per-chain address-format matrix is asserted
// directly; the resolver wrappers below are the production entry points.
export function supportsOnchainSupplyProbe(contract: OnchainSupplyContract): boolean {
  return onchainSupplyProbeFamily(contract) !== null;
}

export function selectSingleOnchainSupplyProbeContract(meta: Pick<StablecoinMeta, "id" | "contracts">): OnchainSupplyContract | null {
  if (getOnchainSupplyHoldReason(meta.id)) return null;
  const contracts = meta.contracts ?? [];
  if (contracts.length !== 1) return null;
  const [contract] = contracts;
  // One remaining contract away from the canonical chain is a bridge copy, not the coin's supply.
  const onCanonicalChain = (CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[meta.id] ?? contract?.chain) === contract?.chain;
  return contract && onCanonicalChain && supportsOnchainSupplyProbe(contract) && !lacksReviewedSupplyLeg(meta, contract) ? contract : null;
}

export function selectSupplementalOnchainSupplyProbeContract(meta: Pick<StablecoinMeta, "id" | "contracts">): OnchainSupplyContract | null {
  return selectSingleOnchainSupplyProbeContract(meta);
}

export function selectCuratedAggregateOnchainSupplyProbeContracts(
  meta: Pick<StablecoinMeta, "id" | "contracts">,
): readonly CuratedAggregateOnchainSupplyContract[] | null {
  if (getOnchainSupplyHoldReason(meta.id)) return null;
  const curatedContracts = REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.aggregateContracts;
  if (!curatedContracts || curatedContracts.length === 0) return null;

  const selected: CuratedAggregateOnchainSupplyContract[] = [];
  for (const { dropoutRepair: _dropoutRepair, reader: _reader, ...config } of curatedContracts) {
    const matches = meta.contracts?.filter((entry) => entry.chain === config.chain
      && (config.address == null || entry.address === config.address));
    const contract = matches?.length === 1 ? matches[0] : undefined;
    if (!contract || onchainSupplyProbeFamily(contract, config.stellarAssetCode) === null) return null;
    selected.push({ config, contract });
  }

  const representations = CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[meta.id] ?? [];
  const unreadable = REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.unreadableDeployments ?? [];
  if (representations.some((review) =>
    !selected.some(({ contract }) => contract.chain === review.canonicalChain)
    || !meta.contracts?.some((contract) => contract.chain === review.chain && contract.address === review.address)
    || selected.some(({ contract }) => contract.chain === review.chain))) return null;

  // A roster speaks for the whole asset only when every registered deployment
  // participates. A summed roster that skips one under-counts; a canonical
  // lock/mint roster conserves remote supply but attributes the unprobed
  // remainder to the canonical chain. Only shared lockboxes and explicit
  // reviewed exclusions excuse an unselected deployment.
  if (
    CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id]?.escrowAddress == null
    && meta.contracts?.some((contract) => !selected.some((entry) => entry.contract === contract)
      && ![...representations, ...unreadable].some((review) => review.chain === contract.chain && review.address === contract.address))
  ) {
    return null;
  }
  return selected;
}

export function hasRuntimeOnchainSupplyPath(meta: StablecoinMeta): boolean {
  return (
    getOnchainSupplyHoldReason(meta.id) != null ||
    isZephyrScannerSupplyId(meta.id) ||
    selectSupplementalOnchainSupplyProbeContract(meta) != null ||
    selectCuratedAggregateOnchainSupplyProbeContracts(meta) != null
  );
}
