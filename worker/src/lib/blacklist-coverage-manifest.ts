import { resolveBlacklistStatuses } from "@shared/lib/report-card-blacklist-matchers";
import {
  type BlacklistStablecoin,
} from "@shared/types/blacklist";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { CONTRACT_CONFIGS, type ContractEventConfig } from "./blacklist-contracts";

// Runtime callers use the narrow accessors below. The full manifest builder is
// kept as a test-validated coverage guard over blacklist metadata/config drift.

export type BlacklistCoverageManifestStatus = "tracked" | "deferred" | "waived" | "out-of-scope";

export interface BlacklistCoverageManifestEntry {
  stablecoinId: string;
  symbol: string;
  chainId: string;
  contractAddress?: string;
  native?: boolean;
  status: BlacklistCoverageManifestStatus;
  reason: string;
  source: string;
  reviewer: string;
  reviewedAt: string;
  expectedSymbol: string;
}

export interface BlacklistDeferredCoverageEntry {
  symbol: BlacklistStablecoin;
  chainId: string;
  reason: string;
}

const REVIEWER = "Codex blacklist coverage pass";
const REVIEWED_AT = "2026-05-12";
const WAVE1_PILOT_REVIEWER = "FreezeWatch Wave-1 Ethereum pilot review";
const WAVE1_PILOT_REVIEWED_AT = "2026-11-26";
const WAVE2A_REVIEWER = "FreezeWatch Wave-2A Ethereum review";
const WAVE2A_REVIEWED_AT = "2026-12-04";
const WAVE2B1_REVIEWER = "FreezeWatch Wave-2B-1 Ethereum review";
const WAVE2B1_REVIEWED_AT = "2026-12-07";

const DEFERRED_BLACKLIST_COVERAGE_MANIFEST = [
  { symbol: "AID", stablecoinId: "aid-gaib", chainId: "base", reason: "deferred_contract_creation_verification" },
  { symbol: "TGBP", stablecoinId: "tgbp-tokenised", chainId: "base", reason: "deferred_contract_creation_verification" },
  { symbol: "TGBP", stablecoinId: "tgbp-tokenised", chainId: "bsc", reason: "deferred_contract_creation_verification" },
  { symbol: "TUSD", stablecoinId: "tusd-trueusd", chainId: "bsc", contractAddress: "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9", reason: "deferred_contract_creation_verification" },
  { symbol: "TUSD", stablecoinId: "tusd-trueusd", chainId: "avalanche", reason: "deferred_contract_creation_verification" },
  { symbol: "TUSD", stablecoinId: "tusd-trueusd", chainId: "polygon", reason: "bridged_token_without_blacklist_events" },
  { symbol: "TUSD", stablecoinId: "tusd-trueusd", chainId: "optimism", reason: "bridged_token_without_blacklist_events" },
  { symbol: "USDA", stablecoinId: "usda-avalon", chainId: "bsc", reason: "deferred_contract_creation_verification" },
  { symbol: "AEUR", stablecoinId: "aeur-anchored-coins", chainId: "bsc", reason: "deferred_contract_creation_verification" },
  { symbol: "JPYC", stablecoinId: "jpyc-jpyc", chainId: "avalanche", reason: "deferred_contract_creation_verification" },
  // A7A5 is 98.75% on Tron and the tracked token emitted Blacklisted/DestroyedBlackFunds,
  // but its Tron result-key and amount decoding still needs review.
  { symbol: "A7A5", stablecoinId: "a7a5-old-vector", chainId: "tron", reason: "deferred_tron_result_key_verification" },
  // Wave-1 Ethereum pilot non-Ethereum deployments (usdf-falcon CCIP representations and usdgo-osl native deployments).
  { symbol: "USDF", stablecoinId: "usdf-falcon", chainId: "bsc", reason: "deferred_contract_creation_verification", reviewer: WAVE1_PILOT_REVIEWER, reviewedAt: WAVE1_PILOT_REVIEWED_AT },
  { symbol: "USDF", stablecoinId: "usdf-falcon", chainId: "base", reason: "deferred_contract_creation_verification", reviewer: WAVE1_PILOT_REVIEWER, reviewedAt: WAVE1_PILOT_REVIEWED_AT },
  { symbol: "USDF", stablecoinId: "usdf-falcon", chainId: "xdc", reason: "deferred_unsupported_chain_scanner", reviewer: WAVE1_PILOT_REVIEWER, reviewedAt: WAVE1_PILOT_REVIEWED_AT },
  { symbol: "USDF", stablecoinId: "usdf-falcon", chainId: "solana", reason: "deferred_unsupported_chain_scanner", reviewer: WAVE1_PILOT_REVIEWER, reviewedAt: WAVE1_PILOT_REVIEWED_AT },
  { symbol: "USDGO", stablecoinId: "usdgo-osl", chainId: "solana", reason: "deferred_unsupported_chain_scanner", reviewer: WAVE1_PILOT_REVIEWER, reviewedAt: WAVE1_PILOT_REVIEWED_AT },
  { symbol: "USDGO", stablecoinId: "usdgo-osl", chainId: "morph-l2", reason: "deferred_unsupported_chain_scanner", reviewer: WAVE1_PILOT_REVIEWER, reviewedAt: WAVE1_PILOT_REVIEWED_AT },
  // Wave-2A usd0-usual ships Ethereum only; L2/BSC deployments need their own event and creation-block review.
  { symbol: "USD0", stablecoinId: "usd0-usual", chainId: "arbitrum", reason: "deferred_contract_creation_verification", reviewer: WAVE2A_REVIEWER, reviewedAt: WAVE2A_REVIEWED_AT },
  { symbol: "USD0", stablecoinId: "usd0-usual", chainId: "base", reason: "deferred_contract_creation_verification", reviewer: WAVE2A_REVIEWER, reviewedAt: WAVE2A_REVIEWED_AT },
  { symbol: "USD0", stablecoinId: "usd0-usual", chainId: "bsc", reason: "deferred_contract_creation_verification", reviewer: WAVE2A_REVIEWER, reviewedAt: WAVE2A_REVIEWED_AT },
  // Wave-2B-1 susde-ethena ships Ethereum StakedUSDeV2 FULL_RESTRICTED_STAKER_ROLE (RoleGranted/RoleRevoked) only;
  // LockedAmountRedistributed under destroy is intentionally deferred per owner decision D4 pending owner wording lock.
  // Supported-scanner EVM OFT deployments need their own event/creation-block review; Plasma is material (~19%) on an
  // unsupported scanner chain (remaining peripheral/unpeered OFT and non-EVM deployments stay out of scanner scope).
  { symbol: "SUSDE", stablecoinId: "susde-ethena", chainId: "arbitrum", reason: "deferred_contract_creation_verification", reviewer: WAVE2B1_REVIEWER, reviewedAt: WAVE2B1_REVIEWED_AT },
  { symbol: "SUSDE", stablecoinId: "susde-ethena", chainId: "avalanche", reason: "deferred_contract_creation_verification", reviewer: WAVE2B1_REVIEWER, reviewedAt: WAVE2B1_REVIEWED_AT },
  { symbol: "SUSDE", stablecoinId: "susde-ethena", chainId: "base", reason: "deferred_contract_creation_verification", reviewer: WAVE2B1_REVIEWER, reviewedAt: WAVE2B1_REVIEWED_AT },
  { symbol: "SUSDE", stablecoinId: "susde-ethena", chainId: "bsc", reason: "deferred_contract_creation_verification", reviewer: WAVE2B1_REVIEWER, reviewedAt: WAVE2B1_REVIEWED_AT },
  { symbol: "SUSDE", stablecoinId: "susde-ethena", chainId: "optimism", reason: "deferred_contract_creation_verification", reviewer: WAVE2B1_REVIEWER, reviewedAt: WAVE2B1_REVIEWED_AT },
  { symbol: "SUSDE", stablecoinId: "susde-ethena", chainId: "plasma", reason: "deferred_unsupported_chain_scanner", reviewer: WAVE2B1_REVIEWER, reviewedAt: WAVE2B1_REVIEWED_AT },
] as const satisfies ReadonlyArray<{
  symbol: BlacklistStablecoin;
  stablecoinId: string;
  chainId: string;
  contractAddress?: string;
  reason: string;
  reviewer?: string;
  reviewedAt?: string;
}>;

interface WaivedBlacklistCoverageEntry {
  readonly symbol: BlacklistStablecoin;
  readonly stablecoinId: string;
  readonly chainId: string;
  readonly contractAddress?: string;
  readonly reason: string;
  readonly reviewer?: string;
  readonly reviewedAt?: string;
}

export const WAIVED_BLACKLIST_COVERAGE_MANIFEST: readonly WaivedBlacklistCoverageEntry[] = [
  {
    symbol: "USDT",
    stablecoinId: "usdt-tether",
    chainId: "bsc",
    contractAddress: "0x55d398326f99059ff775485246999027b3197955",
    reason: "bridged_token_without_blacklist_events",
  },
  {
    symbol: "USDT",
    stablecoinId: "usdt-tether",
    chainId: "gnosis",
    contractAddress: "0x4ecaba5870353805a9f068101a40e0f32ed605c6",
    reason: "bridged_token_without_blacklist_events",
  },
  {
    symbol: "USDT",
    stablecoinId: "usdt-tether",
    chainId: "optimism",
    contractAddress: "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",
    reason: "bridged_token_without_blacklist_events",
  },
  {
    symbol: "USDC",
    stablecoinId: "usdc-circle",
    chainId: "bsc",
    contractAddress: "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",
    reason: "bridged_token_without_blacklist_events",
  },
  {
    symbol: "USDC",
    stablecoinId: "usdc-circle",
    chainId: "gnosis",
    contractAddress: "0xddafbb505ad214d7b80b1f830fccc89b60fb7a83",
    reason: "bridged_token_without_blacklist_events",
  },
  {
    symbol: "TUSD",
    stablecoinId: "tusd-trueusd",
    chainId: "bsc",
    contractAddress: "0x14016e85a25aeb13065688cafb43044c2ef86784",
    reason: "bridged_token_without_blacklist_events",
  },
];

export function getSupportedBlacklistChainIds(
  configs: readonly ContractEventConfig[] = CONTRACT_CONFIGS,
): Set<string> {
  return new Set(configs.map((config) => config.chain.chainId));
}

export function getSupportedBlacklistChainNames(
  configs: readonly ContractEventConfig[] = CONTRACT_CONFIGS,
): Set<string> {
  return new Set(configs.map((config) => config.chain.chainName));
}

function buildTrackedCoverageEntries(
  configs: readonly ContractEventConfig[] = CONTRACT_CONFIGS,
): BlacklistCoverageManifestEntry[] {
  return configs.map((config) => ({
    stablecoinId: config.stablecoinId,
    symbol: config.stablecoin,
    chainId: config.chain.chainId,
    contractAddress: config.contractAddress,
    status: "tracked",
    reason: "event_config_tracks_supported_blacklist_or_destroy_events",
    source: "worker/src/lib/blacklist-contracts.ts",
    reviewer: REVIEWER,
    reviewedAt: REVIEWED_AT,
    expectedSymbol: config.stablecoin,
  }));
}

function buildDeferredCoverageEntries(): BlacklistCoverageManifestEntry[] {
  return DEFERRED_BLACKLIST_COVERAGE_MANIFEST.map((entry) => ({
    stablecoinId: entry.stablecoinId,
    symbol: entry.symbol,
    chainId: entry.chainId,
    ...("contractAddress" in entry && entry.contractAddress ? { contractAddress: entry.contractAddress } : {}),
    status: "deferred",
    reason: entry.reason,
    source: "worker/src/lib/blacklist-coverage-manifest.ts",
    reviewer: "reviewer" in entry ? entry.reviewer : REVIEWER,
    reviewedAt: "reviewedAt" in entry ? entry.reviewedAt : REVIEWED_AT,
    expectedSymbol: entry.symbol,
  }));
}

function buildWaivedCoverageEntries(): BlacklistCoverageManifestEntry[] {
  return WAIVED_BLACKLIST_COVERAGE_MANIFEST.map((entry) => ({
    stablecoinId: entry.stablecoinId,
    symbol: entry.symbol,
    chainId: entry.chainId,
    ...(entry.contractAddress ? { contractAddress: entry.contractAddress } : {}),
    status: "waived",
    reason: entry.reason,
    source: "worker/src/lib/blacklist-coverage-manifest.ts",
    reviewer: entry.reviewer ?? REVIEWER,
    reviewedAt: entry.reviewedAt ?? REVIEWED_AT,
    expectedSymbol: entry.symbol,
  }));
}

export function getDeferredBlacklistCoverage(): BlacklistDeferredCoverageEntry[] {
  return DEFERRED_BLACKLIST_COVERAGE_MANIFEST.map(({ symbol, chainId, reason }) => ({
    symbol,
    chainId,
    reason,
  }));
}

function deploymentChainKey(stablecoinId: string, chainId: string): string {
  return `${stablecoinId}:${chainId}`;
}

function deploymentContractKey(stablecoinId: string, chainId: string, contractAddress: string): string {
  return `${stablecoinId}:${chainId}:${contractAddress.toLowerCase()}`;
}

function buildOutOfScopeCoverageEntries(
  metas: readonly StablecoinMeta[],
  configs: readonly ContractEventConfig[] = CONTRACT_CONFIGS,
): BlacklistCoverageManifestEntry[] {
  const resolved = resolveBlacklistStatuses(metas);
  const trackedChainKeys = new Set<string>(configs.map((config) => deploymentChainKey(config.stablecoinId, config.chain.chainId)));
  const trackedContractKeys = new Set<string>(
    configs.map((config) => deploymentContractKey(config.stablecoinId, config.chain.chainId, config.contractAddress)),
  );
  const deferredChainOnlyKeys = new Set<string>();
  const deferredContractKeys = new Set<string>();
  for (const entry of DEFERRED_BLACKLIST_COVERAGE_MANIFEST) {
    if ("contractAddress" in entry && entry.contractAddress) {
      deferredContractKeys.add(deploymentContractKey(entry.stablecoinId, entry.chainId, entry.contractAddress));
    } else {
      deferredChainOnlyKeys.add(deploymentChainKey(entry.stablecoinId, entry.chainId));
    }
  }
  const waivedChainOnlyKeys = new Set<string>();
  const waivedContractKeys = new Set<string>();
  for (const entry of WAIVED_BLACKLIST_COVERAGE_MANIFEST) {
    if (entry.contractAddress) {
      waivedContractKeys.add(deploymentContractKey(entry.stablecoinId, entry.chainId, entry.contractAddress));
    } else {
      waivedChainOnlyKeys.add(deploymentChainKey(entry.stablecoinId, entry.chainId));
    }
  }
  const coveredStablecoinIds = new Set<string>([
    ...configs.map((config) => config.stablecoinId),
    ...DEFERRED_BLACKLIST_COVERAGE_MANIFEST.map((entry) => entry.stablecoinId),
    ...WAIVED_BLACKLIST_COVERAGE_MANIFEST.map((entry) => entry.stablecoinId),
  ]);

  const entries: BlacklistCoverageManifestEntry[] = [];
  for (const meta of metas) {
    if (resolved.get(meta.id) !== true) continue;
    const contracts = meta.contracts ?? [];
    const source = meta.blacklistabilityReview?.sources?.[0]?.url ?? "shared stablecoin metadata";
    const reviewer = meta.blacklistabilityReview?.reviewer ?? REVIEWER;
    const reviewedAt = meta.blacklistabilityReview?.reviewedAt ?? REVIEWED_AT;

    if (contracts.length === 0) {
      if (coveredStablecoinIds.has(meta.id)) continue;
      entries.push({
        stablecoinId: meta.id,
        symbol: meta.symbol,
        chainId: "metadata-only",
        native: true,
        status: "out-of-scope",
        reason: "direct_freezable_assessment_without_supported_blacklist_event_config",
        source,
        reviewer,
        reviewedAt,
        expectedSymbol: meta.symbol,
      });
      continue;
    }

    const contractsPerChain = new Map<string, number>();
    for (const contract of contracts) {
      contractsPerChain.set(contract.chain, (contractsPerChain.get(contract.chain) ?? 0) + 1);
    }

    for (const contract of contracts) {
      const chainKey = deploymentChainKey(meta.id, contract.chain);
      const contractKey = deploymentContractKey(meta.id, contract.chain, contract.address);
      const multiContractOnChain = (contractsPerChain.get(contract.chain) ?? 0) > 1;

      const isTracked = trackedContractKeys.has(contractKey)
        || (!multiContractOnChain && trackedChainKeys.has(chainKey));
      const isWaived = waivedContractKeys.has(contractKey) || waivedChainOnlyKeys.has(chainKey);
      const isDeferred = deferredContractKeys.has(contractKey) || deferredChainOnlyKeys.has(chainKey);

      if (isTracked || isWaived || isDeferred) continue;

      entries.push({
        stablecoinId: meta.id,
        symbol: meta.symbol,
        chainId: contract.chain,
        contractAddress: contract.address,
        native: false,
        status: "out-of-scope",
        reason: "direct_freezable_assessment_without_supported_blacklist_event_config",
        source,
        reviewer,
        reviewedAt,
        expectedSymbol: meta.symbol,
      });
    }
  }
  return entries;
}

export function buildBlacklistCoverageManifest(
  metas: readonly StablecoinMeta[],
  configs: readonly ContractEventConfig[] = CONTRACT_CONFIGS,
): BlacklistCoverageManifestEntry[] {
  return [
    ...buildTrackedCoverageEntries(configs),
    ...buildDeferredCoverageEntries(),
    ...buildWaivedCoverageEntries(),
    ...buildOutOfScopeCoverageEntries(metas, configs),
  ];
}
