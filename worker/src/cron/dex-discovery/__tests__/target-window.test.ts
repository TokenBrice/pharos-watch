import { describe, expect, it } from "vitest";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import {
  DEX_DISCOVERY_PROVIDER_REGISTRY,
  getDexDiscoveryProviders,
  type DexDiscoveryProvider,
  type DexDiscoveryProviderAdapter,
} from "@shared/lib/dex-deployment-coverage";
import {
  classifyDexPlaceholderCoverage,
  type DexDeploymentCensusRow,
} from "../../dex-liquidity/deployment-census-coverage";
import {
  advanceDiscoveryTargetCursor,
  DEX_DISCOVERY_PER_COIN_BUDGET_MS,
  DISCOVERY_WINDOWED_CRAWL_INTERVAL_SEC,
  discoveryTargetCursorKey,
  estimateDeploymentCrawlCostMs,
  estimateDiscoverySweepPeriodSec,
  estimateDiscoverySweepWindowCount,
  selectDiscoveryTargetWindow,
} from "../target-window";

// CoinGecko on-chain chains are the cheap head of a crawl; the GeckoTerminal-only
// chains are the 2s-paced tail that used to be starved every run.
const CG_CHAINS = [
  "ethereum",
  "arbitrum",
  "base",
  "optimism",
  "polygon",
  "avalanche",
  "celo",
  "gnosis",
  "bsc",
  "fantom",
];
const GT_ONLY_CHAINS = [
  "linea",
  "scroll",
  "mantle",
  "mode",
  "manta",
  "zksync",
  "sonic",
  "taiko",
  "unichain",
  "worldchain",
];

function deployment(chain: string, index: number): ContractDeployment {
  return { chain, address: `0x${(index + 1).toString(16).padStart(40, "0")}`, decimals: 18 };
}

const megaFootprint: ContractDeployment[] = [...CG_CHAINS, ...GT_ONLY_CHAINS].map(deployment);

function windowCost(targets: readonly ContractDeployment[]): number {
  return targets.reduce((sum, target) => sum + estimateDeploymentCrawlCostMs(target.chain), 0);
}

function keysOf(targets: readonly ContractDeployment[]): string[] {
  return targets.map(discoveryTargetCursorKey);
}

function namedProvider(providerId: DexDiscoveryProvider): DexDiscoveryProviderAdapter {
  const provider = DEX_DISCOVERY_PROVIDER_REGISTRY.find((entry) => entry.providerId === providerId);
  if (!provider) throw new Error(`Discovery provider ${providerId} is not registered`);
  return provider;
}

/** Sum of the registry request costs of every provider supporting a deployment. */
function supportingProviderCostMs(chain: string, address?: string): number {
  return getDexDiscoveryProviders(chain, address)
    .reduce((sum, providerId) => sum + namedProvider(providerId).requestCostMs, 0);
}

/** Simulate consecutive runs where every windowed target is reached. */
function sweep(
  targets: readonly ContractDeployment[],
  runs: number,
  budgetMs = DEX_DISCOVERY_PER_COIN_BUDGET_MS,
): { windows: string[][]; cursors: (string | null)[] } {
  let cursor: string | null = null;
  const windows: string[][] = [];
  const cursors: (string | null)[] = [];
  for (let run = 0; run < runs; run++) {
    const selected = selectDiscoveryTargetWindow({ targets, cursor, budgetMs });
    windows.push(keysOf(selected.targets));
    cursor = advanceDiscoveryTargetCursor(selected.targets, new Set(keysOf(selected.targets)));
    cursors.push(cursor);
  }
  return { windows, cursors };
}

describe("estimateDeploymentCrawlCostMs", () => {
  it("charges nothing for chains with no registered discovery provider", () => {
    expect(estimateDeploymentCrawlCostMs("not-a-chain")).toBe(0);
  });

  it("prices native Horizon and Aquarius queries for Stellar", () => {
    const classicAsset = "EURC-GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
    const soroban = "CDWOB6T7SVSMMQN5V3P2OPTBAXOP7DAZHGVW3PYTZIKHVFKN6TBSXR6A";
    const horizon = namedProvider("horizon");
    const aquarius = namedProvider("aquarius");
    // The named providers must own these identities exclusively, or the derived sums are vacuous.
    expect(getDexDiscoveryProviders("stellar")).toEqual([horizon.providerId]);
    expect(getDexDiscoveryProviders("stellar", classicAsset)).toContain(horizon.providerId);
    expect(getDexDiscoveryProviders("stellar", classicAsset)).not.toContain(aquarius.providerId);
    expect(getDexDiscoveryProviders("stellar", soroban)).toContain(aquarius.providerId);
    expect(getDexDiscoveryProviders("stellar", soroban)).not.toContain(horizon.providerId);
    expect(horizon.requestCostMs).toBeGreaterThan(0);
    expect(aquarius.requestCostMs).toBeGreaterThan(horizon.requestCostMs);
    expect(estimateDeploymentCrawlCostMs("stellar")).toBe(horizon.requestCostMs);
    expect(estimateDeploymentCrawlCostMs("stellar", classicAsset)).toBe(
      supportingProviderCostMs("stellar", classicAsset),
    );
    expect(estimateDeploymentCrawlCostMs("stellar", soroban)).toBe(
      supportingProviderCostMs("stellar", soroban),
    );
  });

  it("charges every provider stage that visits a deployment, not just the first", () => {
    const address = "0x1111111111111111111111111111111111111111";
    const visitingStages = DEX_DISCOVERY_PROVIDER_REGISTRY
      .filter((provider) => provider.lifecycle === "active" && provider.supports("ethereum", address));
    // More than one stage must visit this deployment, or the pin is vacuous.
    expect(visitingStages.length).toBeGreaterThan(1);
    expect(estimateDeploymentCrawlCostMs("ethereum", address)).toBe(
      visitingStages.reduce((sum, provider) => sum + provider.requestCostMs, 0),
    );
  });

  it("prices only EVM-shaped MANTRA deployments for GeckoTerminal", () => {
    const evm = "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b";
    const ibc = "ibc/6749D16BC09F419C090C330FC751FFF1C96143DB7A4D2FCAEC2F348A3E17618A";
    const geckoterminal = namedProvider("geckoterminal");
    // GeckoTerminal must own the EVM-shaped identity, or the derived sum is vacuous.
    expect(getDexDiscoveryProviders("mantra", evm)).toContain(geckoterminal.providerId);
    expect(geckoterminal.requestCostMs).toBeGreaterThan(0);
    expect(estimateDeploymentCrawlCostMs("mantra", evm)).toBe(supportingProviderCostMs("mantra", evm));
    expect(estimateDeploymentCrawlCostMs("mantra", ibc)).toBe(0);
  });

});

describe("selectDiscoveryTargetWindow", () => {
  it("leaves a footprint that fits the per-coin budget untouched", () => {
    const targets = CG_CHAINS.slice(0, 3).map(deployment);
    const selected = selectDiscoveryTargetWindow({
      targets,
      cursor: null,
      budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
    });

    expect(selected.windowed).toBe(false);
    expect(keysOf(selected.targets)).toEqual(keysOf(targets));
  });

  it("windows an oversized footprint without exceeding the per-coin budget", () => {
    const selected = selectDiscoveryTargetWindow({
      targets: megaFootprint,
      cursor: null,
      budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
    });

    expect(selected.windowed).toBe(true);
    expect(selected.targets.length).toBeLessThan(megaFootprint.length);
    expect(windowCost(selected.targets)).toBeLessThanOrEqual(DEX_DISCOVERY_PER_COIN_BUDGET_MS);
    expect(selected.totalEstimatedCostMs).toBeGreaterThan(DEX_DISCOVERY_PER_COIN_BUDGET_MS);
  });

  it("resumes after the cursor so consecutive runs crawl different tails", () => {
    const { windows } = sweep(megaFootprint, 2);

    expect(windows[0]).not.toEqual(windows[1]);
    expect(windows[1]![0]).not.toBe(windows[0]![0]);
  });

  it("restarts the rotation from the first deployment when the cursor is unknown", () => {
    const fromMissingCursor = selectDiscoveryTargetWindow({
      targets: megaFootprint,
      cursor: "retired-chain:0xdead",
      budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
    });
    const fromNoCursor = selectDiscoveryTargetWindow({
      targets: megaFootprint,
      cursor: null,
      budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
    });

    expect(keysOf(fromMissingCursor.targets)).toEqual(keysOf(fromNoCursor.targets));
  });

  it("always admits at least one deployment even when it alone overruns the budget", () => {
    const selected = selectDiscoveryTargetWindow({
      targets: megaFootprint,
      cursor: null,
      budgetMs: 1,
    });

    expect(selected.targets).toHaveLength(1);
  });
});

describe("estimateDiscoverySweepWindowCount", () => {
  it("needs no window for an empty footprint", () => {
    expect(estimateDiscoverySweepWindowCount([])).toBe(0);
  });

  it("sweeps a footprint that fits the per-coin budget in one window", () => {
    expect(estimateDiscoverySweepWindowCount(CG_CHAINS.slice(0, 3).map(deployment))).toBe(1);
  });

  it("matches the runs one real rotation needs for an oversized footprint", () => {
    const windows = estimateDiscoverySweepWindowCount(megaFootprint);
    expect(windows).toBeGreaterThan(1);

    const full = sweep(megaFootprint, windows);
    expect(new Set(full.windows.flat())).toEqual(new Set(keysOf(megaFootprint)));

    const short = sweep(megaFootprint, windows - 1);
    expect(new Set(short.windows.flat()).size).toBeLessThan(megaFootprint.length);
  });

  it("prices a repeated deployment once, like the crawl footprint", () => {
    expect(estimateDiscoverySweepWindowCount([...megaFootprint, ...megaFootprint])).toBe(
      estimateDiscoverySweepWindowCount(megaFootprint),
    );
  });

});

describe("estimateDiscoverySweepPeriodSec", () => {
  it("spends one t3 cohort cadence per window", () => {
    // Eighty-four two-hour discovery runs between crawls of the same t3 cohort coin.
    expect(DISCOVERY_WINDOWED_CRAWL_INTERVAL_SEC).toBe(28 * 6 * 3600);
    expect(estimateDiscoverySweepPeriodSec(megaFootprint)).toBe(
      estimateDiscoverySweepWindowCount(megaFootprint) * DISCOVERY_WINDOWED_CRAWL_INTERVAL_SEC,
    );
  });
});

describe("advanceDiscoveryTargetCursor", () => {
  it("stops at the last deployment a provider actually reached", () => {
    const window = megaFootprint.slice(0, 5);
    const checked = new Set(keysOf(window.slice(0, 3)));

    expect(advanceDiscoveryTargetCursor(window, checked)).toBe(
      discoveryTargetCursorKey(window[2]!),
    );
  });

  it("holds the cursor when no provider reached the window", () => {
    expect(advanceDiscoveryTargetCursor(megaFootprint.slice(0, 5), new Set())).toBeNull();
  });

  it("skips past trailing deployments no provider can serve", () => {
    const window = [...megaFootprint.slice(0, 3), deployment("not-a-chain", 99)];

    expect(advanceDiscoveryTargetCursor(window, new Set())).toBe(
      discoveryTargetCursorKey(window[3]!),
    );
  });

  it("does not skip an unreached deployment that a provider should have served", () => {
    const window = megaFootprint.slice(0, 4);
    const checked = new Set(keysOf(window.slice(0, 2)));
    const cursor = advanceDiscoveryTargetCursor(window, checked);

    const next = selectDiscoveryTargetWindow({
      targets: megaFootprint,
      cursor,
      budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
    });

    expect(keysOf(next.targets)).toContain(discoveryTargetCursorKey(window[2]!));
  });
});

const CENSUS_NOW_SEC = 1_800_000_000;

function censusDeployment(index: number): ContractDeployment {
  return {
    chain: "osmosis",
    address: `ibc/${index.toString(16).padStart(64, "0").toUpperCase()}`,
    decimals: 6,
  };
}

function reviewedEmptyRow(target: ContractDeployment): DexDeploymentCensusRow {
  return {
    stablecoin_id: "synthetic-empty",
    chain: target.chain,
    contract_address: target.address,
    outcome: "verified_no_pools",
    provider_set_json: JSON.stringify(["osmosis-sqs"]),
    reason: "A provider completed the direct-token query with no eligible pool",
    observed_pool_count: 0,
    observed_at: CENSUS_NOW_SEC,
    discovery_last_crawl_at: CENSUS_NOW_SEC,
  };
}

describe("DEX census rotating sweep", () => {
  it("moves from discovery deferral to complete-empty only after the production sweep reviews every target", () => {
    const targets = Array.from({ length: 10 }, (_, index) => censusDeployment(index + 1));
    const expectedWindows = estimateDiscoverySweepWindowCount(targets);
    const rows = new Map<string, DexDeploymentCensusRow>();
    let cursor: string | null = null;
    expect(expectedWindows).toBeGreaterThan(1);

    for (let run = 0; run < expectedWindows; run++) {
      const window = selectDiscoveryTargetWindow({
        targets,
        cursor,
        budgetMs: DEX_DISCOVERY_PER_COIN_BUDGET_MS,
      });
      const checked = new Set(window.targets.map(discoveryTargetCursorKey));
      for (const target of window.targets) {
        rows.set(discoveryTargetCursorKey(target), reviewedEmptyRow(target));
      }
      cursor = advanceDiscoveryTargetCursor(window.targets, checked);
      const classification = classifyDexPlaceholderCoverage({
        deployments: targets,
        outcomeRows: [...rows.values()],
        nowSec: CENSUS_NOW_SEC,
      });
      if (run === 0) {
        expect(classification.state).toBe("discovery-deferral");
        expect(classification.census.missingOutcomeCount).toBeGreaterThan(0);
      }
    }

    expect(new Set(rows.keys())).toEqual(new Set(targets.map(discoveryTargetCursorKey)));
    expect(
      classifyDexPlaceholderCoverage({
        deployments: targets,
        outcomeRows: [...rows.values()],
        nowSec: CENSUS_NOW_SEC,
      }),
    ).toMatchObject({
      state: "complete-empty",
      census: { missingOutcomeCount: 0, staleOutcomeCount: 0, verifiedNoPoolsCount: targets.length },
    });
  });
});
