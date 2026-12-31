import { getActiveChainIds } from "@shared/lib/chains";
import { SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC } from "@shared/lib/chains/public-observation-cutoff";
import { CHAIN_META } from "@shared/types/chain-identity";
import { BACKING_LABELS_SHORT, GOVERNANCE_LABELS_SHORT, PEG_LABELS_SHORT } from "@shared/lib/classification";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { PEG_TAXONOMY_PAGES } from "@/lib/peg-taxonomy";
import {
  BACKING_TAXONOMY_PAGES,
  GOVERNANCE_TAXONOMY_PAGES,
  INFRASTRUCTURE_TAXONOMY_PAGES,
} from "@/lib/stablecoin-taxonomy";
import { buildStablecoinUrl } from "@shared/lib/urls";

export interface ChainDirectoryEntry {
  id: string;
  name: string;
  href: string;
  type: string;
  evmChainId: number | null;
  explorerUrl: string;
  deploymentCount: number;
}

export interface ChainTrackedDeployment {
  id: string;
  name: string;
  symbol: string;
  href: string;
  pegLabel: string;
  backingLabel: string;
  governanceLabel: string;
  contractCount: number;
  /** This coin's recorded deployments on the chain, in registry order. */
  contracts: NonNullable<StablecoinMeta["contracts"]>;
  /** NAV token or variant of another tracked coin (e.g. sUSDe, spUSDT): ranked after base coins in titles. */
  isNavOrVariant: boolean;
}

export interface ChainTaxonomyLink {
  href: string;
  title: string;
  count: number;
}

export interface ChainFeatureLink {
  href: string;
  title: string;
  description: string;
}

/** Source-backed chain-wide notice shared by the HTML profile and its Markdown twin. */
const scrollCutoff = new Date(SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC * 1000);
const scrollCutoffDate = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
}).format(scrollCutoff);
const scrollCutoffTime = scrollCutoff.toISOString().slice(11, 16);

export const SCROLL_PUBLIC_ACCESS_NOTICE = {
  title: "Scroll public network transition",
  message: `Scroll advised DeFi users to close positions and move assets before January 1, 2027. Public data access is scheduled to end on ${scrollCutoffDate} at ${scrollCutoffTime} UTC. After that cutoff, previously observed data may remain accessible without being current. Bridge availability is asset-specific.`,
  asOf: "2026-12-30",
  sources: [
    {
      label: "Scroll: approved proposal",
      url: "https://gov.scroll.io/proposals/90097104780413001128752993492709906833045081283593428807507400957199009605274",
    },
    {
      label: "CoinGecko: data cutoff",
      url: "https://docs.coingecko.com/changelog#upcoming-change-notice-scroll-data-will-stop-updating",
    },
    {
      label: "Ankr: RPC cutoff",
      url: "https://www.ankr.com/docs/changelog/scroll-end-of-support/",
    },
  ],
} as const;

const RELATED_TAXONOMY_LIMIT = 12;

export const CHAIN_STABLECOIN_FEATURE_LINKS: readonly ChainFeatureLink[] = [
  {
    href: "/stablecoins/",
    title: "Stablecoin taxonomies",
    description: "Browse by peg currency, backing, governance, and shared infrastructure.",
  },
  {
    href: "/safety-scores/",
    title: "Safety Scores",
    description: "Compare peg, liquidity, resilience, decentralization, and dependency risk.",
  },
  {
    href: "/liquidity/",
    title: "Liquidity",
    description: "Inspect DEX liquidity depth and concentration for tracked stablecoins.",
  },
  {
    href: "/freezewatch/",
    title: "FreezeWatch",
    description: "Review issuer-control and blacklist event monitoring.",
  },
];

let trackedDeploymentsByChainCache: Map<string, readonly ChainTrackedDeployment[]> | null = null;

function getTrackedDeploymentsByChain(): Map<string, readonly ChainTrackedDeployment[]> {
  if (trackedDeploymentsByChainCache) return trackedDeploymentsByChainCache;

  const byChain = new Map<string, ChainTrackedDeployment[]>();
  for (const stablecoin of ACTIVE_STABLECOINS) {
    const contracts = stablecoin.contracts;
    if (!contracts || contracts.length === 0) continue;

    const contractsByChain = new Map<string, NonNullable<StablecoinMeta["contracts"]>>();
    for (const contract of contracts) {
      let list = contractsByChain.get(contract.chain);
      if (!list) {
        list = [];
        contractsByChain.set(contract.chain, list);
      }
      list.push(contract);
    }

    const base = {
      id: stablecoin.id,
      name: stablecoin.name,
      symbol: stablecoin.symbol,
      href: buildStablecoinUrl(stablecoin.id),
      pegLabel: PEG_LABELS_SHORT[stablecoin.flags.pegCurrency] ?? stablecoin.flags.pegCurrency,
      backingLabel: BACKING_LABELS_SHORT[stablecoin.flags.backing] ?? stablecoin.flags.backing,
      governanceLabel: GOVERNANCE_LABELS_SHORT[stablecoin.flags.governance] ?? stablecoin.flags.governance,
      isNavOrVariant: stablecoin.flags.navToken || stablecoin.variantOf != null,
    };

    for (const [chainId, chainContracts] of contractsByChain) {
      let deployments = byChain.get(chainId);
      if (!deployments) {
        deployments = [];
        byChain.set(chainId, deployments);
      }
      deployments.push({
        ...base,
        contractCount: chainContracts.length,
        contracts: chainContracts,
      });
    }
  }

  trackedDeploymentsByChainCache = byChain;
  return byChain;
}

/**
 * One entry per tracked coin with at least one recorded deployment on the
 * chain. The filtered contract records travel with the entry so consumers can
 * render address rows without a second registry scan; the coin stays the unit
 * of the directory, metadata and JSON-LD lists.
 */
export function getTrackedDeploymentsForChain(chainId: string): ChainTrackedDeployment[] {
  return [...(getTrackedDeploymentsByChain().get(chainId) ?? [])];
}

/**
 * One chain-cohort ranking for titles, editorial and the compare CTA: base
 * coins lead and NAV tokens/variants only fill spare slots.
 */
export function rankChainDeployments<T extends { isNavOrVariant: boolean }>(
  deployments: readonly T[],
): T[] {
  return [
    ...deployments.filter((deployment) => !deployment.isNavOrVariant),
    ...deployments.filter((deployment) => deployment.isNavOrVariant),
  ];
}

/**
 * Count tracked stablecoin contracts per chain in a single O(stablecoins ×
 * contracts) pass so callers iterating every chain don't re-scan
 * ACTIVE_STABLECOINS per chain. Tokenized funds share the registry but are
 * never counted as stablecoins. [audit S-020]
 */
function buildChainContractCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const stablecoin of ACTIVE_STABLECOINS) {
    if (isTokenizedFundId(stablecoin.id)) continue;
    for (const contract of stablecoin.contracts ?? []) {
      counts.set(contract.chain, (counts.get(contract.chain) ?? 0) + 1);
    }
  }
  return counts;
}

export function getChainDirectoryEntries(): ChainDirectoryEntry[] {
  const contractCounts = buildChainContractCounts();
  return getActiveChainIds()
    .map((id) => {
      const meta = CHAIN_META[id];
      return {
        id,
        name: meta?.name ?? id,
        href: `/chains/${id}/`,
        type: meta?.type ?? "other",
        evmChainId: meta?.evmChainId ?? null,
        explorerUrl: meta?.explorerUrl ?? "",
        deploymentCount: contractCounts.get(id) ?? 0,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

const ALL_CHAIN_TAXONOMY_PAGES = [
  ...PEG_TAXONOMY_PAGES,
  ...BACKING_TAXONOMY_PAGES,
  ...GOVERNANCE_TAXONOMY_PAGES,
  ...INFRASTRUCTURE_TAXONOMY_PAGES,
];

export function getRelatedChainTaxonomyLinks(deployments: readonly ChainTrackedDeployment[]): ChainTaxonomyLink[] {
  const deployedIds = new Set(deployments.map((deployment) => deployment.id));
  if (deployedIds.size === 0) {
    return [];
  }

  return ALL_CHAIN_TAXONOMY_PAGES
    .map((page) => ({
      href: page.href,
      title: page.title,
      count: page.coins.filter((coin) => deployedIds.has(coin.id)).length,
    }))
    .filter((page) => page.count > 0)
    .sort((left, right) => right.count - left.count || left.title.localeCompare(right.title))
    .slice(0, RELATED_TAXONOMY_LIMIT);
}
