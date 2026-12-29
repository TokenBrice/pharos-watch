import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { sleepWithSignal } from "../../../lib/abort";
import { fetchGtTokenPools } from "../../../lib/dex-market-primitives/geckoterminal-shared";
import type { GtPool } from "../../dex-liquidity/types";
import { crawlGeckoTerminalPoolsStage } from "../crawl-geckoterminal-pools";
import { classifyDexDeploymentOutcomes } from "../deployment-outcomes";
import { createCrawlStageContext, knownPoolIdKey } from "../staged-pool";
import type { StagedPool } from "../types";
import { coinGeckoPool } from "./discovery.test-support";

const STACKS_TOKEN = "SP000000000000000000002Q6VF78.usdh";
afterEach(() => vi.restoreAllMocks());

function context(stablecoinId = "supplemental-fixture") {
  return createCrawlStageContext({
    stablecoinId,
    knownPoolIds: new Set(),
    nowSec: 1_800_000_000,
    pools: [],
  });
}

function target(stablecoinId: string, chain: string): ContractDeployment {
  const addresses: Record<string, string> = {
    "usdy-ondo-finance": "ibc/ABC",
    "usdh-hermetica": STACKS_TOKEN,
    "hchf-hedera-swiss-franc": "0.0.6070123",
    "bnusd-balanced": "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1qspaxnztkkzahvp6scq6xfpgafejmj2td83r9j",
    "usdc-circle": "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a",
  };
  return { chain, address: addresses[stablecoinId]!, decimals: 6 };
}

// Unreadable rows include thrown parses and missing/empty venue identities.
function malformedGtPage(): GtPool[] {
  return [null, {}, coinGeckoPool({ reserve: "bad" }), ...[null, { id: "", type: "dex" }, null, { id: 7 }, { id: " " }].map((data, index) => ({
    ...coinGeckoPool({ address: `0x${String(index + 1).repeat(40)}`, reserve: "75210", volume: "18400" }),
    relationships: { ...coinGeckoPool().relationships, dex: { data } },
  }))] as GtPool[];
}

function crawlSupplemental(
  coinTargets: Parameters<typeof crawlGeckoTerminalPoolsStage>[0]["coinTargets"],
  context: Parameters<typeof crawlGeckoTerminalPoolsStage>[0]["context"],
  fetchPools: typeof fetchGtTokenPools,
) {
  return crawlGeckoTerminalPoolsStage({
    coinTargets, cgPriceObservationTargets: new Set(), context,
    dependencies: { fetchGtTokenPools: fetchPools, sleepWithSignal: vi.fn<typeof sleepWithSignal>(async () => {}) },
  });
}

describe("supplemental GeckoTerminal deployment discovery", () => {
  it("stops before a request at deadline", async () => {
    const stage = context(), fetchPools = vi.fn<typeof fetchGtTokenPools>();
    stage.timeExceeded = () => true;
    await crawlSupplemental([target("usdc-circle", "ethereum")], stage, fetchPools);
    expect(fetchPools).not.toHaveBeenCalled();
  });

  it.each([
    ["ethereum", "0xabc", "0xabc", "curve", "0", 0],
    ["bsc", "0xabc", "0xabc", "curve-bsc", "0", 1],
    ["solana", "MintCase", "mintCase", "orca", "0", 0],
    ["solana", "MintCase", "MintCase", "orca", "5000000", 1],
    ["solana", "MintCase", "MintCase", "orca", "5000001", 0],
  ] as const)("checks venue, mint case and turnover on %s %s/%s %s %s", async (chain, address, baseToken, dex, volume, count) => {
    const stage = context("usdc-circle");
    const row = coinGeckoPool({ network: chain, baseToken, dex, volume, reserve: "100000", address: "PoolCase" });
    await crawlSupplemental([{ chain, address, decimals: 6 }], stage, async () => ({
      rows: [row], complete: true, cappedAtMaxPages: false, failedAfterRows: null,
    }));
    expect(stage.pools).toHaveLength(count);
    expect(stage.hasUsablePoolPrice).toBe(Boolean(count));
    if (count && chain === "solana") expect(stage.pools[0]?.poolId).toBe("solana:PoolCase");
  });

  it.each([null, "0.8", "1"])("checks quiet pool coherence before recording a price (ratio %s)", async (ratio) => {
    const stage = context("usdc-circle");
    const pool = coinGeckoPool({ volume: "0", basePrice: "1", quotePrice: "1" });
    Object.assign(pool.attributes, { base_token_price_quote_token: ratio });
    const result = await crawlSupplemental([{ chain: "ethereum", address: "0xabc", decimals: 6 }], stage,
      async () => ({ rows: [pool], complete: true, cappedAtMaxPages: false, failedAfterRows: null }));
    expect(result.providerChecks[0]).toMatchObject({ status: "success", providerReturnedRows: 1 });
    expect(stage.hasUsablePoolPrice).toBe(ratio === "1");
    expect(stage.pools).toHaveLength(ratio === "1" ? 1 : 0);
  });

  it("quarantines malformed TVL and keeps unreadable prices and volumes absent", async () => {
    const stage = context("usdc-circle");
    const rows = [coinGeckoPool({ reserve: "100000usd" }), coinGeckoPool({ basePrice: "1.001usd" }),
      coinGeckoPool({ address: "0xPool2", volume: "100usd" })];
    const result = await crawlSupplemental([{ chain: "ethereum", address: "0xabc", decimals: 6 }], stage,
      async () => ({ rows, complete: true, cappedAtMaxPages: false, failedAfterRows: null }));
    expect(result.providerChecks[0]?.status).toBe("degraded");
    expect(stage.pools).toMatchObject([{ priceUsd: null }, { volume24h: null }]);
  });

  it.each([
    ...[null, undefined, "bad", "NaN", "Infinity", "-1"].map((tvl) => [tvl, "1", false, false, 0, true] as const),
    ["bad", "1", true, false, 0, true],
    ...["0", "999", "blocked", "empty"].map((tvl) => [tvl, "1", false, false, 0, false] as const),
    ["75000", "", false, false, 1, false],
    ["49999", "1", false, false, 1, false],
    ["50000", "1", false, true, 1, false],
    ["75000", "99", false, false, 0, false],
    ["75000", "1", true, true, 0, false],
  ] as const)("retains GT admission/census for TVL=%s price=%s known=%s", async (tvl, price, known, usable, poolCount, degraded) => {
    const stageContext = context("usdc-circle");
    const row = coinGeckoPool({ network: "eth", basePrice: price, dex: tvl === "blocked" ? "near-intents" : undefined });
    Object.assign(row.attributes, { reserve_in_usd: tvl === "blocked" ? "75000" : tvl });
    if (known) stageContext.knownPoolIds.add(knownPoolIdKey("usdc-circle", "ethereum:0xpool"));
    const deployment = { chain: "ethereum", address: "0xabc", decimals: 6 };
    const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => ({
      rows: tvl === "empty" ? [] : [row], complete: true, cappedAtMaxPages: false, failedAfterRows: null,
    }));
    const result = await crawlSupplemental([deployment], stageContext, fetchPools);
    expect(stageContext.hasUsablePoolPrice).toBe(usable);
    expect(stageContext.pools).toHaveLength(poolCount);
    expect(result.providerChecks).toEqual([expect.objectContaining({
      status: degraded ? "degraded" : "success", paginationComplete: true,
    })]);
    expect(classifyDexDeploymentOutcomes({
      stablecoinId: "usdc-circle", deployments: [{ chain: "ethereum", address: "0xabc", decimals: 6 }],
      pools: stageContext.pools, providerChecks: result.providerChecks, nowSec: 1_800_000_000,
    })[0]).toMatchObject({
      outcome: poolCount ? "observed_pools" : degraded ? "provider_inaccessible" : "verified_no_pools",
      ...(degraded ? { reason: "Provider census is not exhaustive for this chain" } : {}),
    });
  });

  it.each([false, true])("degrades a completed page whose rows cannot be parsed, so it cannot certify an empty census (mixed=%s)", async (mixed) => {
    const deployment: ContractDeployment = { chain: "ethereum", address: "0xabc", decimals: 6 };
    const stageContext = context("usdc-circle");
    const stage = await crawlSupplemental([deployment], stageContext, vi.fn<typeof fetchGtTokenPools>(async () => ({
        rows: [...malformedGtPage(), ...(mixed ? [coinGeckoPool()] : [])],
        complete: true,
        cappedAtMaxPages: false,
        failedAfterRows: null,
      })));

    // A success + complete check would both suppress the DexScreener fallback
    // and give GT exhaustive authority over the census.
    expect(stage.providerChecks).toEqual([
      expect.objectContaining({ provider: "geckoterminal", status: "degraded", paginationComplete: true }),
    ]);
    const [outcome] = classifyDexDeploymentOutcomes({
      stablecoinId: "usdc-circle",
      deployments: [deployment],
      pools: stageContext.pools,
      providerChecks: stage.providerChecks,
      nowSec: 1_800_000_000,
    });
    expect(stageContext.hasUsablePoolPrice).toBe(mixed);
    expect(outcome).toMatchObject({
      outcome: mixed ? "observed_pools" : "provider_inaccessible", observedPoolCount: mixed ? 1 : 0,
      ...(mixed ? {} : { reason: "Provider census is not exhaustive for this chain" }),
    });
  });

  it.each([true, false])(
    "queries the exact Arc token and certifies empty only when pagination is complete (%s)",
    async (complete) => {
      const deployment: ContractDeployment = {
        chain: "arc",
        address: "0x8e357432cc12ff425c36432f312968aeb16112af",
        decimals: 18,
      };
      const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => ({
        rows: [],
        complete,
        cappedAtMaxPages: false,
        failedAfterRows: complete ? null : 0,
      }));
      const stage = await crawlSupplemental([deployment], context("arcusdc-galaxy"), fetchPools);
      expect(fetchPools.mock.calls.map(([address, network]) => [address, network])).toEqual([
        [deployment.address, "arc"],
      ]);
      const outcomes = classifyDexDeploymentOutcomes({
        stablecoinId: "arcusdc-galaxy",
        deployments: [deployment],
        pools: [],
        providerChecks: stage.providerChecks,
        nowSec: 1_800_000_000,
      });
      expect(outcomes).toEqual([
        expect.objectContaining({
          chain: "arc",
          address: deployment.address,
          outcome: complete ? "verified_no_pools" : "provider_inaccessible",
          providers: ["geckoterminal"],
        }),
      ]);
    },
  );

  it("queries fixed supplemental chain identities without admitting an IBC denom as EVM", async () => {
    const targets: ContractDeployment[] = [
      { chain: "starknet", address: "0xAbC", decimals: 6 },
      { chain: "stacks", address: STACKS_TOKEN, decimals: 6 },
      { chain: "mantra", address: "0xAbCd000000000000000000000000000000000001", decimals: 6 },
    ];
    // The same repo chain id also carries an IBC denom. It must not be sent to
    // MANTRA EVM or admitted as a checked deployment.
    const mantraIbc = target("usdy-ondo-finance", "mantra");
    const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => ({ rows: [], complete: true, cappedAtMaxPages: false, failedAfterRows: null }));

    const result = await crawlSupplemental([...targets, mantraIbc], context(), fetchPools);

    expect(fetchPools).toHaveBeenCalledTimes(3);
    expect(fetchPools.mock.calls.map(([address, network]) => [address, network])).toEqual([
      ["0x0000000000000000000000000000000000000000000000000000000000000abc", "starknet-alpha"],
      [STACKS_TOKEN, "stacks"],
      ["0xabcd000000000000000000000000000000000001", "mantra-evm"],
    ]);
    expect(result.providerChecks).toEqual(
      targets.map((deployment) => ({
        chain: deployment.chain,
        address: deployment.address,
        provider: "geckoterminal",
        status: "success",
        paginationComplete: true,
        providerReturnedRows: 0,
      })),
    );
    expect(result.providerChecks).not.toContainEqual(
      expect.objectContaining({ address: mantraIbc.address }),
    );
  });

  it("keeps a provider failure inaccessible instead of certifying a known-empty surface", async () => {
    const deployment = target("usdh-hermetica", "stacks");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => { throw new Error("provider unavailable"); });
    const stage = await crawlSupplemental([deployment], context("usdh-hermetica"), fetchPools);

    expect(stage.providerChecks).toEqual([
      {
        chain: deployment.chain,
        address: deployment.address,
        provider: "geckoterminal",
        status: "failure",
        retryable: true,
      },
    ]);
    expect(
      classifyDexDeploymentOutcomes({
        stablecoinId: "usdh-hermetica",
        deployments: [deployment],
        pools: [],
        providerChecks: stage.providerChecks,
        nowSec: 1_800_000_000,
      }),
    ).toEqual([
      expect.objectContaining({
        outcome: "provider_inaccessible",
        providers: ["geckoterminal"],
      }),
    ]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("queries fixed Hedera and Injective identities while preserving census keys", async () => {
    const hchf = target("hchf-hedera-swiss-franc", "hedera");
    const bnusd = target("bnusd-balanced", "injective");
    const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => ({ rows: [], complete: true, cappedAtMaxPages: false, failedAfterRows: null }));

    const result = await crawlSupplemental([hchf, bnusd], context(), fetchPools);

    expect(fetchPools.mock.calls.map(([address, network]) => [address, network])).toEqual([
      ["0x00000000000000000000000000000000005c9f6b", "hedera-hashgraph"],
      [
        "factory/inj14ejqjyq8um4p3xfqj74yld5waqljf88f9eneuk/inj1qspaxnztkkzahvp6scq6xfpgafejmj2td83r9j",
        "injective",
      ],
    ]);
    expect(result.providerChecks).toEqual(
      [hchf, bnusd].map((deployment) => ({
        chain: deployment.chain,
        address: deployment.address,
        provider: "geckoterminal",
        status: "success",
        paginationComplete: true,
        providerReturnedRows: 0,
      })),
    );
  });

  it("correlates a Hedera long-zero pool token back to its entity-id deployment", async () => {
    const deployment = target("hchf-hedera-swiss-franc", "hedera");
    const pools: StagedPool[] = [];
    const stageContext = createCrawlStageContext({
      stablecoinId: "hchf-hedera-swiss-franc",
      knownPoolIds: new Set(),
      nowSec: 1_800_000_000,
      pools,
    });
    const providerPool: GtPool = {
      id: "hedera-hashgraph_0x3a2a68e8edf6c97b6b6f8fdd4c139f968040cf84",
      type: "pool",
      attributes: {
        address: "0x3a2a68e8edf6c97b6b6f8fdd4c139f968040cf84",
        name: "HCHF / WHBAR",
        pool_created_at: "2024-01-01T00:00:00.000Z",
        base_token_price_usd: "",
        quote_token_price_usd: "",
        reserve_in_usd: "18259",
        volume_usd: { h24: "0" },
      },
      relationships: {
        base_token: {
          data: {
            id: "hedera-hashgraph_0x00000000000000000000000000000000005c9f6b",
            type: "token",
          },
        },
        quote_token: {
          data: {
            id: "hedera-hashgraph_0x0000000000000000000000000000000000163b5a",
            type: "token",
          },
        },
        dex: { data: { id: "saucerswap-v2", type: "dex" } },
      },
    };

    const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => ({
      rows: [providerPool], complete: true, cappedAtMaxPages: false, failedAfterRows: null,
    }));
    const stage = await crawlSupplemental([deployment], stageContext, fetchPools);

    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({
      source: "gecko_terminal",
      chain: "hedera",
      baseToken: "0x00000000000000000000000000000000005c9f6b",
      tvlUsd: 18259,
    });
    expect(
      classifyDexDeploymentOutcomes({
        stablecoinId: "hchf-hedera-swiss-franc",
        deployments: [deployment],
        pools,
        providerChecks: stage.providerChecks,
        nowSec: 1_800_000_000,
      }),
    ).toEqual([
      expect.objectContaining({
        address: "0.0.6070123",
        outcome: "observed_pools",
        providers: ["geckoterminal"],
        observedPoolCount: 1,
      }),
    ]);
  });

  it("correlates an Injective provider-native EVM token back to its registry deployment", async () => {
    const deployment = target("usdc-circle", "injective");
    const pools: StagedPool[] = [];
    const stageContext = createCrawlStageContext({
      stablecoinId: "usdc-circle",
      knownPoolIds: new Set(),
      nowSec: 1_800_000_000,
      pools,
    });
    const providerPool: GtPool = {
      id: "injective_inj19tynv2ufr2e6p5nn909z8rzp2apl3nj5zqseqj",
      type: "pool",
      attributes: {
        address: "inj19tynv2ufr2e6p5nn909z8rzp2apl3nj5zqseqj",
        name: "USDC / SAI",
        pool_created_at: "2026-07-30T11:23:13.000Z",
        base_token_price_usd: "0.9975663978",
        quote_token_price_usd: "0.0863532688871917",
        reserve_in_usd: "43475.8483",
        volume_usd: { h24: "435.9726933615" },
      },
      relationships: {
        base_token: {
          data: {
            id: "injective_erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
            type: "token",
          },
        },
        quote_token: {
          data: {
            id: "injective_factory/inj10aa0h5s0xwzv95a8pjhwluxcm5feeqygdk3lkm/SAI",
            type: "token",
          },
        },
        dex: { data: { id: "choice", type: "dex" } },
      },
    };
    const fetchPools = vi.fn<typeof fetchGtTokenPools>(async () => ({ rows: [providerPool], complete: true, cappedAtMaxPages: false, failedAfterRows: null }));

    const stage = await crawlSupplemental([deployment], stageContext, fetchPools);

    expect(fetchPools).toHaveBeenCalledWith(
      "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
      "injective",
      expect.any(AbortSignal),
      0,
      8_000,
    );
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({
      source: "gecko_terminal",
      chain: "injective",
      baseToken: "erc20:0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
      quoteToken: "factory/inj10aa0h5s0xwzv95a8pjhwluxcm5feeqygdk3lkm/SAI",
      tvlUsd: 43475.8483,
    });
    expect(
      classifyDexDeploymentOutcomes({
        stablecoinId: "usdc-circle",
        deployments: [deployment],
        pools,
        providerChecks: stage.providerChecks,
        nowSec: 1_800_000_000,
      }),
    ).toEqual([
      expect.objectContaining({
        address: "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a",
        outcome: "observed_pools",
        providers: ["geckoterminal"],
        observedPoolCount: 1,
      }),
    ]);
  });
});
