import { afterEach, describe, expect, it, vi } from "vitest";
import type { EvmBlockHeader, EvmCodeAtBlockResult, EvmMulticall3Call, EvmMulticall3Result, EvmRpcOptions } from "../evm-rpc";
import { TOTAL_SUPPLY_SELECTOR } from "../evm-selectors";
import { buildChainRpcs } from "../chain-registry";
import { supplyAttributionPinMaxAgeSec } from "@shared/lib/safety-score-v9/policy";
import { SafetyScoreV9DeploymentSupplyCensusSchema, V9DeploymentSupplyCensusRowSchema } from "@shared/types/safety-score-v9-deployment-supply-census";
import {
  observeDeploymentSupplyCensusEvm,
  observeDeploymentSupplyCensusEvmChain,
  resolveDeploymentSupplyCensusEvmPins,
  type DeploymentSupplyCensusEvmChainAnchor,
  type DeploymentSupplyCensusEvmDependencies,
  type DeploymentSupplyCensusEvmPinResolution,
  type DeploymentSupplyCensusReadTarget,
  type DeploymentSupplyCensusReferencePrice,
  DEPLOYMENT_SUPPLY_CENSUS_EVM_BUDGET,
} from "../safety-score-v9/deployment-supply-census-evm";
import { expectRecentPinRouting } from "../../test-helpers/recent-pin-routing";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { CensusShareBoundaryRows, RecordedCensusGeneration } from "./safety-score-v9-supply-observation.test-support";
import type { ChainRpcConfig } from "../chain-registry";
import {
  observeSafetyScoreV9DeploymentSupplyCensusGeneration,
  type DeploymentSupplyCensusAssemblyDependencies,
  type DeploymentSupplyCensusRegistryMeta,
} from "../safety-score-v9/deployment-supply-census";

const rpcGeneration = readGzipJsonFixture<RecordedCensusGeneration>(
  new URL("./fixtures/deployment-supply-census-evm/rpc-generation.json.gz", import.meta.url),
);
const shareBoundary = readGzipJsonFixture<CensusShareBoundaryRows>(
  new URL("./fixtures/deployment-supply-census-evm/share-boundary-rows.json.gz", import.meta.url),
);

function censusLane(targets: Parameters<typeof observeDeploymentSupplyCensusEvmChain>[0]["targets"]) {
  return { chainId: ETHEREUM, targets, anchor: anchor(), scoringClockSec: CLOCK, chainRpcs: new Map() };
}

const CLOCK = 1_793_294_244;
const AGGREGATE_USD = 1_000_000_000;
const ETHEREUM = "ethereum";
const BASE = "base";

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function anchor(
  blockTimeSec = CLOCK - 60,
  blockNumber = 100,
  blockHash: `0x${string}` = `0x${"ab".repeat(32)}`,
): DeploymentSupplyCensusEvmChainAnchor {
  return { blockNumber, blockHash, blockTimeSec };
}

function target(routeKey: string, overrides: Partial<DeploymentSupplyCensusReadTarget> = {}): DeploymentSupplyCensusReadTarget {
  return {
    assetId: "fixture-asset",
    chainId: ETHEREUM,
    tokenAddress: address(1),
    routeId: routeKey,
    expectedDecimals: 6,
    ...overrides,
  };
}

function word(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

interface SupplyFixture {
  readonly raw: bigint;
  readonly decimals: bigint;
}

function evmDependencies(options: {
  codes?: ReadonlyMap<string, EvmCodeAtBlockResult>;
  supplies?: ReadonlyMap<string, SupplyFixture>;
} = {}) {
  const code = vi.fn(async (_chain: string | undefined, tokenAddress: string): Promise<EvmCodeAtBlockResult> =>
    options.codes?.get(tokenAddress.toLowerCase()) ?? { status: "available", code: "0x6000" });
  const multicall = vi.fn(async (
    _chain: string | undefined,
    calls: readonly { label: string; target: string; callData: string }[],
  ) => calls.map((call) => {
    const supply = options.supplies?.get(call.target.toLowerCase()) ?? { raw: 1_000_000n, decimals: 6n };
    return {
      label: call.label,
      success: true,
      returnData: word(call.callData === TOTAL_SUPPLY_SELECTOR ? supply.raw : supply.decimals),
    };
  }));
  const dependencies: Partial<DeploymentSupplyCensusEvmDependencies> = {
    fetchEvmCodeStatusAtBlock: code,
    fetchEvmMulticall3Aggregate3AtBlock: multicall,
    sha256Hex: async () => `f`.repeat(64),
  };
  return { dependencies, code, multicall };
}

function pinned(chainAnchor: DeploymentSupplyCensusEvmChainAnchor): DeploymentSupplyCensusEvmPinResolution {
  return { kind: "pinned", anchor: chainAnchor };
}

function optionCapturingDependencies(): {
  dependencies: Partial<DeploymentSupplyCensusEvmDependencies>;
  codeOptions: EvmRpcOptions[];
  multicallOptions: EvmRpcOptions[];
} {
  const base = evmDependencies();
  const codeOptions: EvmRpcOptions[] = [];
  const multicallOptions: EvmRpcOptions[] = [];
  return {
    dependencies: {
      ...base.dependencies,
      fetchEvmCodeStatusAtBlock: (async (...args: Parameters<DeploymentSupplyCensusEvmDependencies["fetchEvmCodeStatusAtBlock"]>) => {
        codeOptions.push(args[3] ?? {});
        return base.code(args[0], args[1]);
      }) as DeploymentSupplyCensusEvmDependencies["fetchEvmCodeStatusAtBlock"],
      fetchEvmMulticall3Aggregate3AtBlock: (async (...args: Parameters<DeploymentSupplyCensusEvmDependencies["fetchEvmMulticall3Aggregate3AtBlock"]>) => {
        multicallOptions.push(args[3] ?? {});
        return base.multicall(args[0], args[1]);
      }) as DeploymentSupplyCensusEvmDependencies["fetchEvmMulticall3Aggregate3AtBlock"],
    },
    codeOptions,
    multicallOptions,
  };
}

function readCensus(
  input: {
    targets: readonly DeploymentSupplyCensusReadTarget[];
    pins?: Map<string, DeploymentSupplyCensusEvmPinResolution>;
    chainSupplyUsdByChainId?: Map<string, number>;
    referencePrices?: Map<string, DeploymentSupplyCensusReferencePrice | null>;
    aggregateSupplyUsd?: number;
  },
  dependencies: Partial<DeploymentSupplyCensusEvmDependencies> = {},
) {
  return observeDeploymentSupplyCensusEvm({
    targets: input.targets,
    scoringClockSec: CLOCK,
    aggregateSupplyUsd: input.aggregateSupplyUsd ?? AGGREGATE_USD,
    chainSupplyUsdByChainId: input.chainSupplyUsdByChainId ?? new Map(),
    referencePrices: input.referencePrices ?? new Map(input.targets.map(row =>
      [row.routeId, { priceUsd: 1000, observedAtSec: CLOCK - 60 }])),
    pins: input.pins ?? new Map([...new Set(input.targets.map(row => row.chainId))]
      .map(chainId => [chainId, pinned(anchor())])),
    chainRpcs: new Map(),
  }, dependencies);
}

function codes(entries: readonly (readonly [string, EvmCodeAtBlockResult])[]): ReadonlyMap<string, EvmCodeAtBlockResult> {
  return new Map(entries.map(([tokenAddress, result]) => [tokenAddress.toLowerCase(), result]));
}

function supplies(entries: readonly (readonly [string, SupplyFixture])[]): ReadonlyMap<string, SupplyFixture> {
  return new Map(entries.map(([tokenAddress, result]) => [tokenAddress.toLowerCase(), result]));
}


describe("deployment supply census EVM rows", () => {
  it("admits a measured deployment as one upper-bound row with its per-row code hash and pin", async () => {
    const { dependencies } = evmDependencies({
      supplies: supplies([[address(1), { raw: 9_999_000_000n, decimals: 6n }]]),
    });
    const census = await readCensus({ targets: [target("ethereum:0x01")] }, dependencies);

    expect(census.rejected).toEqual([]);
    expect(census.rows).toHaveLength(1);
    expect(V9DeploymentSupplyCensusRowSchema.parse(census.rows[0])).toEqual(census.rows[0]);
    expect(census.rows[0]).toMatchObject({
      routeId: "ethereum:0x01",
      chainId: ETHEREUM,
      tokenAddress: address(1),
      readKind: "evm-total-supply",
      decimals: 6,
      totalSupplyRaw: "9999000000",
      referencePriceUsd: 1000,
      referencePriceObservedAtSec: CLOCK - 60,
      evidenceKind: "upper-bound",
      pin: {
        kind: "evm-header",
        blockNumber: 100,
        blockHash: `0x${"ab".repeat(32)}`,
        blockTimeSec: CLOCK - 60,
        runtimeCodeSha256: "f".repeat(64),
      },
    });
    // Rounded up in the last ULPs: the row is a bound, never a spot value.
    expect(census.rows[0]!.supplyUsdUpper).toBeCloseTo(9_999_000, 6);
    expect(census.rows[0]!.shareUpper).toBeCloseTo(0.009999, 12);
    expect(census.rows[0]!.shareUpper).toBeLessThan(0.01);
  });

  it("rejects the whole chain's partition when measured USD exceeds the tier-0 chain bound", async () => {
    const { dependencies } = evmDependencies({
      supplies: supplies([
        [address(1), { raw: 9_999_000_000n, decimals: 6n }],
        [address(2), { raw: 1_000_000n, decimals: 6n }],
      ]),
    });
    const census = await readCensus({
      targets: [target("ethereum:0x01"), target("ethereum:0x02", { tokenAddress: address(2) })],
      // 9,999,000 + 1,000 measured against a 9,000,000 chain bound.
      chainSupplyUsdByChainId: new Map([[ETHEREUM, 9_000_000]]),
    }, dependencies);

    expect(census.rows).toEqual([]);
    expect(census.rejected.map(row => [row.routeId, row.code])).toEqual([
      ["ethereum:0x01", "census-rejected:conservation-breach"],
      ["ethereum:0x02", "census-rejected:conservation-breach"],
    ]);
  });

  it("admits a partition that fits the chain bound exactly at the conservation ceiling", async () => {
    const { dependencies } = evmDependencies({
      supplies: supplies([[address(1), { raw: 9_000_000_000n, decimals: 6n }]]),
    });
    const census = await readCensus({
      targets: [target("ethereum:0x01")],
      chainSupplyUsdByChainId: new Map([[ETHEREUM, 9_000_000]]),
    }, dependencies);
    expect(census.rejected).toEqual([]);
    expect(census.rows).toHaveLength(1);
  });

  it("rejects 121 seconds of cross-chain skew and admits exactly 120", async () => {
    const skewDependencies = evmDependencies().dependencies;
    const targets = [
      target("ethereum:0x01"),
      target("base:0x02", { chainId: BASE, tokenAddress: address(2) }),
    ];
    const rejected = await readCensus({
      targets,
      pins: new Map([
        [ETHEREUM, pinned(anchor(CLOCK - 180))],
        [BASE, pinned(anchor(CLOCK - 59))],
      ]),
    }, skewDependencies);
    expect(rejected.rows).toEqual([]);
    expect(rejected.rejected.map(row => row.code)).toEqual([
      "census-rejected:cross-chain-skew",
      "census-rejected:cross-chain-skew",
    ]);

    const admitted = await readCensus({
      targets,
      pins: new Map([
        [ETHEREUM, pinned(anchor(CLOCK - 180))],
        [BASE, pinned(anchor(CLOCK - 60))],
      ]),
    }, skewDependencies);
    expect(admitted.rejected).toEqual([]);
    expect(admitted.rows.map(row => row.chainId)).toEqual([BASE, ETHEREUM]);
  });

  it("rejects a deployment without runtime code and one whose code read is unavailable", async () => {
    const { dependencies } = evmDependencies({
      codes: codes([
        [address(1), { status: "absent" }],
        [address(2), { status: "unavailable" }],
      ]),
    });
    const census = await readCensus({
      targets: [target("ethereum:0x01"), target("ethereum:0x02", { tokenAddress: address(2) })],
    }, dependencies);
    expect(census.rows).toEqual([]);
    expect(census.rejected.map(row => [row.routeId, row.code])).toEqual([
      ["ethereum:0x01", "census-rejected:missing-code-hash"],
      ["ethereum:0x02", "census-rejected:read-unavailable"],
    ]);
  });

  it("rejects the whole asset when its roster exceeds 64 deployments, without any read", async () => {
    const { dependencies, code, multicall } = evmDependencies();
    const targets = Array.from({ length: 65 }, (_, index) => target(`ethereum:0x${index}`, { tokenAddress: address(index + 1) }));
    const census = await readCensus({ targets }, dependencies);
    expect(census).toEqual({
      rows: [],
      rejected: [{ routeId: null, code: "census-rejected:deployment-over-cap" }],
    });
    expect(code).not.toHaveBeenCalled();
    expect(multicall).not.toHaveBeenCalled();
  });

  it("rejects every deployment on a chain whose pin was rejected", async () => {
    const { dependencies, code } = evmDependencies();
    const census = await readCensus({
      targets: [target("ethereum:0x01")],
      pins: new Map([[ETHEREUM, { kind: "rejected", reason: "observation-stale" }]]),
    }, dependencies);
    expect(census).toEqual({
      rows: [],
      rejected: [{ routeId: "ethereum:0x01", code: "census-rejected:observation-stale" }],
    });
    expect(code).not.toHaveBeenCalled();
  });

  it("clamps caller-supplied chain concurrency to the census connection budget", async () => {
    let inFlight = 0;
    let peak = 0;
    const code = vi.fn(async (): Promise<EvmCodeAtBlockResult> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return { status: "available", code: "0x6000" };
    });
    const targets = ["ethereum", "base", "arbitrum", "optimism"].map((chainId, index) =>
      target(`${chainId}:0x0${index + 1}`, { chainId, tokenAddress: address(index + 1) }));
    const run = async (chainConcurrency?: number) => {
      peak = 0;
      const census = await observeDeploymentSupplyCensusEvm({
        targets,
        scoringClockSec: CLOCK,
        aggregateSupplyUsd: AGGREGATE_USD,
        chainSupplyUsdByChainId: new Map(),
        referencePrices: new Map(targets.map((row) => [row.routeId, { priceUsd: 1, observedAtSec: CLOCK - 60 }])),
        pins: new Map(targets.map((row) => [row.chainId, pinned(anchor())])),
        chainRpcs: new Map(),
        ...(chainConcurrency === undefined ? {} : { chainConcurrency }),
      }, { ...evmDependencies().dependencies, fetchEvmCodeStatusAtBlock: code });
      expect(census.rows.map((row) => row.routeId)).toEqual([
        "arbitrum:0x03", "base:0x02", "ethereum:0x01", "optimism:0x04",
      ]);
      return peak;
    };
    expect(await run(1)).toBe(1);
    // 9 clamps to the budget's 3; an unclamped 9 would read all four chains at once.
    expect(await run(9)).toBe(3);
    expect(await run()).toBe(3);
  });

  it("rejects an unusable USD bound instead of publishing infinity", async () => {
    const census = await readCensus({
      targets: [target("ethereum:0x01", { expectedDecimals: 0 })],
      referencePrices: new Map([["ethereum:0x01", { priceUsd: Number.MAX_VALUE, observedAtSec: CLOCK - 60 }]]),
    }, evmDependencies({
      supplies: supplies([[address(1), { raw: 10n ** 70n, decimals: 0n }]]),
    }).dependencies);
    expect(census).toEqual({
      rows: [],
      rejected: [{ routeId: "ethereum:0x01", code: "census-rejected:read-unavailable" }],
    });
  });

  it("stops at the caller's abort between pin resolution and chain reads", async () => {
    const { dependencies, code } = evmDependencies();
    await expect(observeDeploymentSupplyCensusEvm({
      targets: [target("ethereum:0x01")],
      scoringClockSec: CLOCK,
      aggregateSupplyUsd: AGGREGATE_USD,
      chainSupplyUsdByChainId: new Map(),
      referencePrices: new Map([["ethereum:0x01", { priceUsd: 1, observedAtSec: CLOCK - 60 }]]),
      pins: new Map([[ETHEREUM, pinned(anchor())]]),
      chainRpcs: new Map(),
      signal: AbortSignal.abort(),
    }, dependencies)).rejects.toThrow(/aborted/i);
    expect(code).not.toHaveBeenCalled();
  });

  it("serializes two same-chain deployments with different code hashes into one packet", async () => {
    const { dependencies } = evmDependencies({
      codes: codes([
        [address(1), { status: "available", code: "0x6001" }],
        [address(2), { status: "available", code: "0x6002" }],
      ]),
      supplies: supplies([[address(1), { raw: 1_000_000n, decimals: 6n }]]),
    });
    const census = await readCensus({
      targets: [target("ethereum:0x01"), target("ethereum:0x02", { tokenAddress: address(2) })],
    }, {
      ...dependencies,
      sha256Hex: async (value) => String(value).replace("0x", "").padStart(64, "0"),
    });
    expect(census.rows).toHaveLength(2);
    expect(new Set(census.rows.map(row => row.pin.kind === "evm-header" ? row.pin.runtimeCodeSha256 : ""))).toEqual(
      new Set(["0".repeat(60) + "6001", "0".repeat(60) + "6002"]),
    );
    const packet = {
      model: "deployment-supply-census-v1",
      observedAtSec: CLOCK,
      deployments: census.rows,
      conservation: {
        aggregateSupplyUsd: AGGREGATE_USD,
        measuredSupplyUsd: census.rows.reduce((sum, row) => sum + row.supplyUsdUpper, 0),
        measuredShareSum: census.rows.reduce((sum, row) => sum + row.shareUpper, 0),
        relativeTolerance: 1e-12,
        absoluteToleranceUsd: 0.000001,
        rosterComplete: true,
        conserved: true,
      },
      rejected: census.rejected,
    };
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.safeParse(packet).success).toBe(true);
  });

  it("admits a 64-deployment roster at the cap", async () => {
    const { dependencies } = evmDependencies();
    const targets = Array.from({ length: 64 }, (_, index) => target(`ethereum:0x${index}`, { tokenAddress: address(index + 1) }));
    const census = await readCensus({ targets }, dependencies);
    expect(census.rejected).toEqual([]);
    expect(census.rows).toHaveLength(64);
  });

  it("admits the 1,800-second pin boundary and rejects 1,801 or a future pin", async () => {
    const dependencies = evmDependencies().dependencies;
    const fresh = await readCensus({
      targets: [target("ethereum:0x01")],
      pins: new Map([[ETHEREUM, pinned(anchor(CLOCK - 1800))]]),
    }, dependencies);
    expect(fresh.rows).toHaveLength(1);

    const stale = await readCensus({
      targets: [target("ethereum:0x01")],
      pins: new Map([[ETHEREUM, pinned(anchor(CLOCK - 1801))]]),
    }, dependencies);
    expect(stale.rows).toEqual([]);
    expect(stale.rejected).toEqual([
      { routeId: "ethereum:0x01", code: "census-rejected:observation-stale" },
    ]);

    const future = await readCensus({
      targets: [target("ethereum:0x01")],
      pins: new Map([[ETHEREUM, pinned(anchor(CLOCK + 1))]]),
    }, dependencies);
    expect(future.rejected).toEqual([
      { routeId: "ethereum:0x01", code: "census-rejected:future-dated-pin" },
    ]);
  });

  it("rejects decimals that disagree with the reviewed route and unusable decimal scales", async () => {
    const { dependencies } = evmDependencies({
      supplies: supplies([
        [address(1), { raw: 1_000_000n, decimals: 18n }],
        [address(2), { raw: 1_000_000n, decimals: 37n }],
      ]),
    });
    const census = await readCensus({
      targets: [target("ethereum:0x01"), target("ethereum:0x02", { tokenAddress: address(2) })],
    }, dependencies);
    expect(census.rows).toEqual([]);
    expect(census.rejected.map(row => row.code)).toEqual([
      "census-rejected:route-unreviewed",
      "census-rejected:read-unavailable",
    ]);
  });

  it("rejects missing, stale, and future reference prices instead of sharing a spot value", async () => {
    const { dependencies } = evmDependencies();
    const targets = [
      target("ethereum:0x01"),
      target("ethereum:0x02", { tokenAddress: address(2) }),
      target("ethereum:0x03", { tokenAddress: address(3) }),
    ];
    const census = await readCensus({
      targets,
      referencePrices: new Map([
        ["ethereum:0x01", null],
        ["ethereum:0x02", { priceUsd: 1, observedAtSec: CLOCK - 1801 }],
        ["ethereum:0x03", { priceUsd: 1, observedAtSec: CLOCK + 1 }],
      ]),
    }, dependencies);
    expect(census.rows).toEqual([]);
    expect(census.rejected.map(row => row.code)).toEqual([
      "census-rejected:reference-price-unavailable",
      "census-rejected:reference-price-unavailable",
      "census-rejected:future-dated-pin",
    ]);
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY])("names an unusable aggregate denominator (%s) as an unavailable read", async (aggregateSupplyUsd) => {
    const { dependencies } = evmDependencies();
    const census = await readCensus({ targets: [target("ethereum:0x01")], aggregateSupplyUsd }, dependencies);
    expect(census).toEqual({
      rows: [],
      rejected: [{ routeId: null, code: "census-rejected:read-unavailable" }],
    });
  });

  it("rejects a duplicated route key as an inconsistent roster", async () => {
    const { dependencies } = evmDependencies();
    const census = await readCensus({
      targets: [target("ethereum:0x01"), target("ethereum:0x01")],
    }, dependencies);
    expect(census).toEqual({
      rows: [],
      rejected: [{ routeId: null, code: "census-rejected:roster-incomplete" }],
    });
  });

  it("rejects a target on a chain without an EVM census read kind", async () => {
    const { dependencies } = evmDependencies();
    const census = await readCensus({
      targets: [target("solana:mint", { chainId: "solana", tokenAddress: "So11111111111111111111111111111111111111112" })],
    }, dependencies);
    expect(census.rejected).toEqual([
      { routeId: "solana:mint", code: "census-rejected:read-unavailable" },
    ]);
  });

  it("keeps the share boundary fixtures: 0.009999 documents, 0.01 stays required", async () => {
    const documents = await readCensus({
      targets: [target("ethereum:0x01")],
    }, evmDependencies({
      supplies: supplies([[address(1), { raw: 9_999_000_000n, decimals: 6n }]]),
    }).dependencies);
    const required = await readCensus({
      targets: [target("ethereum:0x01")],
    }, evmDependencies({
      supplies: supplies([[address(1), { raw: 10_000_000_000n, decimals: 6n }]]),
    }).dependencies);

    expect(documents.rows[0]!.shareUpper).toBe(shareBoundary.documents.shareUpper);
    expect(required.rows[0]!.shareUpper).toBe(shareBoundary.required.shareUpper);
    // The consumer treats the strict `< 1%` predicate as documentation; the
    // fixture pins both sides of that boundary for the SA-6 consumer tests.
    for (const row of [shareBoundary.documents, shareBoundary.required]) {
      expect(V9DeploymentSupplyCensusRowSchema.safeParse(row).success).toBe(true);
    }
    expect(shareBoundary.documents.shareUpper).toBeLessThan(shareBoundary.thresholdShare);
    expect(shareBoundary.required.shareUpper).toBeGreaterThanOrEqual(shareBoundary.thresholdShare);
  });
});

describe("pinned EVM chain reads", () => {
  it("reports a missing pin when the header cannot resolve, and never reads at latest", async () => {
    const resolveBlock = vi.fn(async () => null);
    const header = vi.fn(async () => null);
    const chainRead = await observeDeploymentSupplyCensusEvmChain(censusLane([target("ethereum:0x01")]), { fetchEvmBlockHeader: header } as Partial<DeploymentSupplyCensusEvmDependencies>);
    expect(chainRead.kind).toBe("measured");
    expect(resolveBlock).not.toHaveBeenCalled();

    const pins = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: [ETHEREUM, "solana"],
      scoringClockSec: CLOCK,
      chainRpcs: new Map(),
    }, {
      resolveClosestBlockAtOrBeforeTimestamp: resolveBlock as unknown as DeploymentSupplyCensusEvmDependencies["resolveClosestBlockAtOrBeforeTimestamp"],
      fetchEvmBlockHeader: header as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmBlockHeader"],
    });
    expect(pins.get(ETHEREUM)).toEqual({ kind: "rejected", reason: "missing-block-pin" });
    expect(pins.get("solana")).toEqual({ kind: "rejected", reason: "read-unavailable" });
    expect(resolveBlock).toHaveBeenCalledTimes(1);
  });

  it("pins on the chain's finalized header when the bracket search cannot resolve", async () => {
    // A pruned or rate-limited endpoint cannot bracket the observation clock;
    // the chain's own finalized header is a real hashed block behind the tip.
    const header = vi.fn(async (_chain: unknown, block: unknown) => (block === "finalized"
      ? { number: 99, hash: `0x${"cd".repeat(32)}`, timestamp: CLOCK - 300 }
      : null));
    const pins = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: [ETHEREUM],
      scoringClockSec: CLOCK,
      chainRpcs: new Map(),
    }, {
      resolveClosestBlockAtOrBeforeTimestamp: async () => null,
      fetchEvmBlockHeader: header as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmBlockHeader"],
    });
    expect(pins.get(ETHEREUM)).toEqual({
      kind: "pinned",
      anchor: { blockNumber: 99, blockHash: `0x${"cd".repeat(32)}`, blockTimeSec: CLOCK - 300 },
    });
    expect(header.mock.calls.map(([, block]) => block)).toEqual(["finalized"]);

    const future = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: [ETHEREUM],
      scoringClockSec: CLOCK,
      chainRpcs: new Map(),
    }, {
      resolveClosestBlockAtOrBeforeTimestamp: async () => null,
      // A finalized header that still postdates the observation clock is
      // future-dated, never silently re-dated to the clock.
      fetchEvmBlockHeader: (async () => ({
        number: 100, hash: `0x${"ef".repeat(32)}`, timestamp: CLOCK + 1,
      })) as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmBlockHeader"],
    });
    expect(future.get(ETHEREUM)).toEqual({ kind: "rejected", reason: "future-dated-pin" });
  });

  it("keeps one multicall request per 64 calls at the policy batch cap", async () => {
    const requests: number[] = [];
    const dependencies = evmDependencies();
    const multicall = dependencies.multicall;
    const chainRead = await observeDeploymentSupplyCensusEvmChain(censusLane(Array.from({ length: 40 }, (_, index) => target(`ethereum:0x${index}`, { tokenAddress: address(index + 1) }))), {
      ...dependencies.dependencies,
      fetchEvmMulticall3Aggregate3AtBlock: (async (...args: Parameters<typeof multicall>) => {
        requests.push((args[1] as readonly unknown[]).length);
        return multicall(...args);
      }) as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmMulticall3Aggregate3AtBlock"],
    });
    expect(chainRead.kind).toBe("measured");
    expect(requests).toEqual([80]);
  });

  it("falls back to the finalized header when the bracketed block header is unavailable", async () => {
    const header = vi.fn(async (_chain: unknown, block: unknown) => (block === "finalized"
      ? { number: 99, hash: `0x${"cd".repeat(32)}`, timestamp: CLOCK - 300 }
      : null));
    const pins = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: [ETHEREUM],
      scoringClockSec: CLOCK,
      chainRpcs: new Map(),
    }, {
      resolveClosestBlockAtOrBeforeTimestamp: async () => 98,
      fetchEvmBlockHeader: header as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmBlockHeader"],
    });
    expect(pins.get(ETHEREUM)).toEqual({
      kind: "pinned",
      anchor: { blockNumber: 99, blockHash: `0x${"cd".repeat(32)}`, blockTimeSec: CLOCK - 300 },
    });
    expect(header.mock.calls.map(([, block]) => block)).toEqual([98, "finalized"]);
  });

  it("keeps an unpinned chain when the bracketing search fails without an abort", async () => {
    const pins = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: [ETHEREUM],
      scoringClockSec: CLOCK,
      chainRpcs: new Map(),
    }, {
      resolveClosestBlockAtOrBeforeTimestamp: async () => {
        throw new Error("archive endpoint pruned the exponential walk-back");
      },
    });
    expect(pins.get(ETHEREUM)).toEqual({ kind: "rejected", reason: "missing-block-pin" });
  });

  it("fetches the authenticated finalized head only for a recent-state-only Dwellir route", async () => {
    const chainRpcs = buildChainRpcs("alchemy-key", undefined, { dwellirApiKey: "dwellir-key" });
    const anchorHeader: EvmBlockHeader = {
      number: 100, hash: `0x${"ab".repeat(32)}`, timestamp: CLOCK - 60,
    };
    const finalizedHeader: EvmBlockHeader = {
      number: 99, hash: `0x${"cd".repeat(32)}`, timestamp: CLOCK - 300,
    };
    const header = vi.fn(async (_chain: string, block: number | "finalized") =>
      block === "finalized" ? finalizedHeader : anchorHeader);
    const resolve = vi.fn(async (
      _chain: string, _clock: number, cache: { latestBlockNumber?: number },
    ) => {
      cache.latestBlockNumber = 120;
      return 100;
    });
    const dependencies = {
      resolveClosestBlockAtOrBeforeTimestamp: resolve as unknown as DeploymentSupplyCensusEvmDependencies["resolveClosestBlockAtOrBeforeTimestamp"],
      fetchEvmBlockHeader: header as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmBlockHeader"],
    };

    const recent = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: ["monad"],
      scoringClockSec: CLOCK,
      chainRpcs,
    }, dependencies);
    expect(header).toHaveBeenCalledWith("monad", 100, expect.objectContaining({ observedHeadBlock: 120 }));
    expect(header).toHaveBeenCalledWith("monad", "finalized", expect.anything());
    expect(recent.get("monad")).toEqual({
      kind: "pinned",
      anchor: { blockNumber: 100, blockHash: anchorHeader.hash, blockTimeSec: anchorHeader.timestamp },
      finalized: finalizedHeader,
    });

    header.mockClear();
    const archive = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: ["ethereum"],
      scoringClockSec: CLOCK,
      chainRpcs,
    }, dependencies);
    expect(archive.get("ethereum")).toEqual({
      kind: "pinned",
      anchor: { blockNumber: 100, blockHash: anchorHeader.hash, blockTimeSec: anchorHeader.timestamp },
    });
    expect(header).not.toHaveBeenCalledWith("ethereum", "finalized", expect.anything());

    header.mockClear();
    const absent = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: ["monad"],
      scoringClockSec: CLOCK,
      chainRpcs: new Map(),
    }, dependencies);
    expect(absent.get("monad")).toEqual({
      kind: "pinned",
      anchor: { blockNumber: 100, blockHash: anchorHeader.hash, blockTimeSec: anchorHeader.timestamp },
    });
    expect(header).not.toHaveBeenCalledWith("monad", "finalized", expect.anything());
  });

  it.each([
    { label: "still canonical", canonicalHash: `0x${"ab".repeat(32)}`, keeps: true },
    { label: "orphaned by a reorg", canonicalHash: `0x${"ef".repeat(32)}`, keeps: false },
  ] as const)("re-authenticates an anchor below the finalized head when it is $label", async ({ canonicalHash, keeps }) => {
    const chainRpcs = buildChainRpcs("alchemy-key", undefined, { dwellirApiKey: "dwellir-key" });
    const anchorHeader: EvmBlockHeader = { number: 100, hash: `0x${"ab".repeat(32)}`, timestamp: CLOCK - 60 };
    const finalizedHeader: EvmBlockHeader = { number: 110, hash: `0x${"cd".repeat(32)}`, timestamp: CLOCK - 30 };
    let numberedReads = 0;
    const header = vi.fn(async (_chain: string, block: number | "finalized", _options?: unknown) => {
      if (block === "finalized") return finalizedHeader;
      numberedReads += 1;
      return numberedReads === 1 ? anchorHeader : { ...anchorHeader, hash: canonicalHash as `0x${string}` };
    });
    const resolve = vi.fn(async (
      _chain: string, _clock: number, cache: { latestBlockNumber?: number },
    ) => {
      cache.latestBlockNumber = 120;
      return 100;
    });
    const pins = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: ["monad"],
      scoringClockSec: CLOCK,
      chainRpcs,
    }, {
      resolveClosestBlockAtOrBeforeTimestamp: resolve as unknown as DeploymentSupplyCensusEvmDependencies["resolveClosestBlockAtOrBeforeTimestamp"],
      fetchEvmBlockHeader: header as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmBlockHeader"],
    });

    expect(header).toHaveBeenLastCalledWith("monad", 100, expect.objectContaining({ observedHeadBlock: 110 }));
    expect(pins.get("monad")).toEqual({
      kind: "pinned",
      anchor: { blockNumber: 100, blockHash: anchorHeader.hash, blockTimeSec: anchorHeader.timestamp },
      ...(keeps ? { finalized: finalizedHeader } : {}),
    });
  });

  it("attaches a valid recent-state pin so a recent-only Dwellir route can serve the census reads", async () => {
    const now = Math.floor(Date.now() / 1000);
    const blockHash: `0x${string}` = `0x${"ab".repeat(32)}`;
    const finalized: EvmBlockHeader = { number: 100, hash: blockHash, timestamp: now - 60 };
    const chainRpcs = buildChainRpcs("alchemy-key", undefined, { dwellirApiKey: "dwellir-key" });
    const { dependencies, codeOptions, multicallOptions } = optionCapturingDependencies();

    const chainRead = await observeDeploymentSupplyCensusEvmChain({
      chainId: "monad",
      targets: [target("monad:0x01", { chainId: "monad" })],
      anchor: { blockNumber: 100, blockHash, blockTimeSec: now - 60 },
      finalized,
      scoringClockSec: now,
      chainRpcs,
    }, dependencies);

    expect(chainRead.kind).toBe("measured");
    const expectedPin = {
      chainId: "monad",
      header: { number: 100, hash: blockHash, timestamp: now - 60 },
      finalized,
      observedAtSec: expect.any(Number),
      maxAgeSec: supplyAttributionPinMaxAgeSec(["monad"]),
    };
    expect(codeOptions[0]).toMatchObject({
      recentStatePin: expectedPin, observedHeadBlock: 100, stateBlockHash: blockHash,
    });
    expect(multicallOptions[0]).toMatchObject({
      recentStatePin: expectedPin, observedHeadBlock: 100, stateBlockHash: blockHash,
    });
    await expectRecentPinRouting(codeOptions[0]!);
  });

  it.each([
    ["finalized is below the anchor", (now: number) => ({
      finalized: { number: 99, hash: `0x${"ab".repeat(32)}` as `0x${string}`, timestamp: now - 60 },
      anchorTime: now - 60,
    })],
    ["hashes differ at an equal height", (now: number) => ({
      finalized: { number: 100, hash: `0x${"cd".repeat(32)}` as `0x${string}`, timestamp: now - 60 },
      anchorTime: now - 60,
    })],
    ["the pin would expire before the chain deadline", (now: number) => ({
      finalized: { number: 100, hash: `0x${"ab".repeat(32)}` as `0x${string}`, timestamp: now - 1795 },
      anchorTime: now - 1795,
      deadlineMs: Date.now() + 10_000,
    })],
  ] as const)("keeps today's historical read when %s", async (_label, buildCase) => {
    const now = Math.floor(Date.now() / 1000);
    const { finalized, anchorTime, ...deadlines } = buildCase(now);
    const blockHash: `0x${string}` = `0x${"ab".repeat(32)}`;
    const chainRpcs = buildChainRpcs("alchemy-key", undefined, { dwellirApiKey: "dwellir-key" });
    const { dependencies, codeOptions, multicallOptions } = optionCapturingDependencies();

    const chainRead = await observeDeploymentSupplyCensusEvmChain({
      chainId: "monad",
      targets: [target("monad:0x01", { chainId: "monad" })],
      anchor: { blockNumber: 100, blockHash, blockTimeSec: anchorTime },
      finalized,
      scoringClockSec: now,
      chainRpcs,
      ...deadlines,
    }, dependencies);

    expect(chainRead.kind).toBe("measured");
    expect(codeOptions[0]?.recentStatePin).toBeUndefined();
    expect(codeOptions[0]?.observedHeadBlock).toBeUndefined();
    expect(multicallOptions[0]?.recentStatePin).toBeUndefined();
    expect(multicallOptions[0]?.observedHeadBlock).toBeUndefined();
  });

  it("rejects a malformed token address before any code or multicall read", async () => {
    const { dependencies, code, multicall } = evmDependencies();
    const malformed = target("ethereum:0xbad", { tokenAddress: "not-an-address" });
    const chainRead = await observeDeploymentSupplyCensusEvmChain(censusLane([malformed]), dependencies);
    expect(chainRead).toEqual({
      kind: "measured",
      rows: new Map(),
      rejected: new Map([["ethereum:0xbad", "route-unreviewed"]]),
    });
    expect(code).not.toHaveBeenCalled();
    expect(multicall).not.toHaveBeenCalled();
  });

  it("retries a failed multicall only against the pinned header hash", async () => {
    const fallbackOptions: unknown[] = [];
    let round = 0;
    const multicall = vi.fn(async (
      _chain: string | undefined,
      calls: readonly EvmMulticall3Call[],
      _block: unknown,
      options: unknown,
    ): Promise<EvmMulticall3Result[] | null> => {
      round += 1;
      if (round === 1) return null;
      fallbackOptions.push(options);
      return calls.map((call) => ({
        label: call.label,
        success: true,
        returnData: word(call.callData === TOTAL_SUPPLY_SELECTOR ? 2_000_000n : 6n),
      }));
    });
    const chainRead = await observeDeploymentSupplyCensusEvmChain(censusLane([target("ethereum:0x01")]), {
      ...evmDependencies().dependencies,
      fetchEvmMulticall3Aggregate3AtBlock: multicall as unknown as DeploymentSupplyCensusEvmDependencies["fetchEvmMulticall3Aggregate3AtBlock"],
    });
    expect(chainRead.kind).toBe("measured");
    if (chainRead.kind !== "measured") throw new Error(`Expected a measured chain read, got ${chainRead.reason}`);
    expect(chainRead.rows.get("ethereum:0x01")).toMatchObject({ totalSupplyRaw: "2000000", decimals: 6 });
    expect(multicall).toHaveBeenCalledTimes(2);
    expect(fallbackOptions).toEqual([expect.objectContaining({ multicallFallbackBlockHash: anchor().blockHash })]);
  });

  it("rejects every read on the chain when the multicall cannot be authenticated", async () => {
    const chainRead = await observeDeploymentSupplyCensusEvmChain(censusLane([target("ethereum:0x01")]), {
      ...evmDependencies().dependencies,
      fetchEvmMulticall3Aggregate3AtBlock: async () => null,
    });
    expect(chainRead).toEqual({
      kind: "measured",
      rows: new Map(),
      rejected: new Map([["ethereum:0x01", "read-unavailable"]]),
    });
  });

  it("rejects the whole chain read when an unexpected dependency error escapes", async () => {
    const chainRead = await observeDeploymentSupplyCensusEvmChain(censusLane([target("ethereum:0x01")]), {
      ...evmDependencies().dependencies,
      sha256Hex: () => {
        throw new Error("hash unavailable");
      },
    });
    expect(chainRead).toEqual({ kind: "rejected", reason: "read-unavailable" });
  });
});

describe("recorded census generation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("regenerates the recorded RPC bodies byte-identically", async () => {
    const chainRpcs = buildChainRpcs();
    const exchanges = rpcGeneration.exchanges;
    // Chains are read concurrently and each chain has its own endpoint, so
    // replay matches by (url, method, params) instead of recording order.
    const queues = new Map<string, { status: number; body: string }[]>();
    for (const exchange of exchanges) {
      const key = `${exchange.url}\u0000${exchange.method}:${JSON.stringify(exchange.params)}`;
      queues.set(key, [...(queues.get(key) ?? []), { status: exchange.status, body: exchange.body }]);
    }
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = String(init?.body);
      const body = JSON.parse(raw) as { method: string; params: unknown[] };
      const key = `${String(input)}\u0000${body.method}:${JSON.stringify(body.params)}`;
      const queue = queues.get(key);
      const exchange = queue?.shift();
      expect(exchange, `unrecorded RPC ${key}`).toBeDefined();
      sent.push(raw);
      return new Response(exchange!.body, {
        status: exchange!.status,
        headers: { "content-type": "application/json" },
      });
    });

    const pins = await resolveDeploymentSupplyCensusEvmPins({
      chainIds: rpcGeneration.chainIds,
      scoringClockSec: rpcGeneration.clockSec,
      chainRpcs,
    });
    const census = await observeDeploymentSupplyCensusEvm({
      targets: rpcGeneration.targets,
      scoringClockSec: rpcGeneration.clockSec,
      aggregateSupplyUsd: rpcGeneration.aggregateSupplyUsd,
      chainSupplyUsdByChainId: new Map(Object.entries(rpcGeneration.chainSupplyUsdByChainId)),
      referencePrices: new Map(Object.entries(rpcGeneration.referencePrices)),
      pins,
      chainRpcs,
    });

    // Every recorded request is replayed once, byte for byte.
    expect(sent.sort()).toEqual(exchanges.map(exchange => exchange.request).sort());
    expect([...queues.values()].every(queue => queue.length === 0)).toBe(true);
    expect(census).toEqual(rpcGeneration.census);
    expect(pins.size).toBe(rpcGeneration.chainIds.length);
    for (const resolution of pins.values()) expect(resolution.kind).toBe("pinned");
  });
});

const MIRROR_CLOCK = 1_793_300_238;
const REGISTRY_FINGERPRINT = "a".repeat(64);
const BASE_INPUT_GENERATION = `report-cards-input:v1:${"b".repeat(64)}`;
const CANONICAL = `0x${"1".repeat(40)}`;
const MIRROR = `0x${"2".repeat(40)}`;

function rpcWord(value: bigint): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

type RouteFacts = {
  readonly chain: string;
  readonly address: string;
  readonly scope: "canonical" | "peripheral";
  readonly semantics: "native-mint" | "lock-mint" | "burn-mint";
};

function route(facts: RouteFacts) {
  return {
    id: `${facts.chain}:${facts.address}`,
    destinationChain: facts.chain,
    contractAddress: facts.address,
    ...(facts.scope === "peripheral" ? { canonicalChain: "ethereum" } : {}),
    protocol: "fixture-route",
    issuanceModel: facts.scope === "canonical" ? "native-issuance" : "bridge-representation",
    routeClass: facts.scope === "canonical" ? "native" : "third-party",
    riskTier: "external-lock-mint",
    semantics: facts.semantics,
    scope: facts.scope,
    reviewDisposition: "reviewed",
    reviewNote: "Fixture route review",
    observedAt: "2026-10-29",
    sources: [{ label: "Fixture", url: "https://example.com" }],
  } as const;
}

function meta(assetId: string, routes: readonly RouteFacts[]): DeploymentSupplyCensusRegistryMeta {
  return {
    id: assetId,
    contracts: routes.map(row => ({ chain: row.chain, address: row.address, decimals: 6 })),
    bridgeRouteRisk: {
      tier: "external-lock-mint",
      summary: "Fixture bridge route review.",
      reviewedAt: "2026-10-29",
      reviewer: "fixture",
      confidence: "verified",
      routes: routes.map(route),
    },
  } as unknown as DeploymentSupplyCensusRegistryMeta;
}

function fixedInput(assetId: string, aggregateUsd: number) {
  return {
    baseInputGenerationId: BASE_INPUT_GENERATION,
    sourceGeneration: "fixture-source",
    registryFingerprint: REGISTRY_FINGERPRINT,
    clockSec: MIRROR_CLOCK,
    activeAssetIds: [assetId],
    aggregateCirculatingById: {
      [assetId]: { circulating: { peggedUSD: aggregateUsd }, observedAtSec: MIRROR_CLOCK - 600 },
    },
    chainCirculatingById: { [assetId]: {} },
    navPriceById: {
      [assetId]: {
        priceUsd: 1, sourceId: "fixture-price", confidence: "high" as const,
        observedAtSec: MIRROR_CLOCK - 60,
      },
    },
  };
}

function evm(
  supplies: Readonly<Record<string, bigint>>,
  observeOptions?: (options: { maxResponseBytes?: number; maxRetries?: number }) => void,
): Partial<DeploymentSupplyCensusAssemblyDependencies["evm"]> {
  return {
    resolveClosestBlockAtOrBeforeTimestamp: async (
      _chain: unknown, _target: unknown, _cache: unknown, options?: { maxResponseBytes?: number; maxRetries?: number },
    ) => {
      if (options) observeOptions?.(options);
      return 100;
    },
    fetchEvmBlockHeader: async (
      _chain: unknown, _block: unknown, options?: { maxResponseBytes?: number; maxRetries?: number },
    ) => {
      if (options) observeOptions?.(options);
      return { number: 100, hash: `0x${"ab".repeat(32)}`, timestamp: MIRROR_CLOCK - 60 } as never;
    },
    fetchEvmCodeStatusAtBlock: async () => ({ status: "available" as const, code: "0x6000" as `0x${string}` }),
    fetchEvmMulticall3Aggregate3AtBlock: async (
      _chain: string | undefined,
      calls: readonly { label: string; target: string; callData: string }[],
    ) => calls.map(call => ({
      label: call.label,
      success: true,
      returnData: rpcWord(call.callData === TOTAL_SUPPLY_SELECTOR
        ? supplies[call.target] ?? 0n
        : 6n),
    })),
    sha256Hex: async () => "f".repeat(64),
  };
}

const CHAIN_RPCS = new Map([["ethereum", {
  chainId: "ethereum", chainName: "Ethereum", type: "evm" as const, endpoints: [], explorerUrl: "",
}], ["megaeth", {
  chainId: "megaeth", chainName: "MegaETH", type: "evm" as const, endpoints: [], explorerUrl: "",
}]] as [string, ChainRpcConfig][]);

const LOCK_MINT_ROUTES: readonly RouteFacts[] = [
  { chain: "ethereum", address: CANONICAL, scope: "canonical", semantics: "native-mint" },
  { chain: "megaeth", address: MIRROR, scope: "peripheral", semantics: "lock-mint" },
];

function run(
  routes: readonly RouteFacts[],
  aggregateUsd: number,
  dependencies: DeploymentSupplyCensusAssemblyDependencies = {},
  chainUsd: Readonly<Record<string, number>> = {},
) {
  return observeSafetyScoreV9DeploymentSupplyCensusGeneration({
    fixedInput: {
      ...fixedInput("wi-mirror", aggregateUsd),
      chainCirculatingById: {
        "wi-mirror": Object.fromEntries(Object.entries(chainUsd).map(([chain, current]) => [chain, { current }])),
      },
    },
    observationClockSec: MIRROR_CLOCK,
    assetIds: ["wi-mirror"],
    chainRpcs: CHAIN_RPCS,
    metaById: new Map([["wi-mirror", meta("wi-mirror", routes)]]),
  }, dependencies);
}

describe("deployment supply census lock-mint mirror", () => {
  it.each([
    [1, 99, null], [0.99, 99, "ethereum"], [1, 98, "megaeth"],
  ] as const)("nets mirrors before checking chain bounds %s/%s", async (ethereum, megaeth, breached) => {
    const generation = await run(LOCK_MINT_ROUTES, 100, {
      evm: evm({ [CANONICAL]: 100_000_000n, [MIRROR]: 99_000_000n }),
    }, { ethereum, megaeth });

    const packet = generation.censusById["wi-mirror"]!;
    if (breached !== null) {
      expect(packet.conservation.conserved).toBe(false);
      expect(packet.deployments).toEqual([]);
      expect(packet.rejected).toEqual([{
        routeId: `${breached}:${breached === "ethereum" ? CANONICAL : MIRROR}`,
        code: "census-rejected:conservation-breach",
      }]);
      return;
    }
    expect(packet.conservation).toMatchObject({ conserved: true });
    expect(packet.rejected).toEqual([]);
    expect(packet.deployments.map(row => row.routeId)).toEqual([
      `ethereum:${CANONICAL}`, `megaeth:${MIRROR}`,
    ]);
    const canonical = packet.deployments.find(row => row.chainId === "ethereum")!;
    const mirror = packet.deployments.find(row => row.chainId === "megaeth")!;
    // 100 units total, 99 mirrored: the canonical free float is 1 unit.
    expect(canonical.totalSupplyRaw).toBe("1000000");
    expect(canonical.supplyUsdUpper).toBeCloseTo(1, 6);
    expect(canonical.shareUpper).toBeCloseTo(0.01, 9);
    expect(mirror.totalSupplyRaw).toBe("99000000");
    expect(mirror.shareUpper).toBeCloseTo(0.99, 9);
    expect(canonical.shareUpper + mirror.shareUpper).toBeCloseTo(1, 9);
  });

  it.each([
    ["burn-mint", 99_000_000n, 100], ["lock-mint", 120_000_000n, 200],
  ] as const)("rejects %s overcounting or mirrors exceeding canonical supply", async (semantics, mirrored, aggregate) => {
    const generation = await run([
      LOCK_MINT_ROUTES[0]!,
      { chain: "megaeth", address: MIRROR, scope: "peripheral", semantics },
    ], aggregate, { evm: evm({ [CANONICAL]: 100_000_000n, [MIRROR]: mirrored }) });

    const packet = generation.censusById["wi-mirror"]!;
    expect(packet.conservation).toMatchObject({ conserved: false, rosterComplete: true, measuredSupplyUsd: 0 });
    expect(packet.deployments).toEqual([]);
    expect(packet.rejected).toEqual([
      { routeId: `ethereum:${CANONICAL}`, code: "census-rejected:conservation-breach" },
      { routeId: `megaeth:${MIRROR}`, code: "census-rejected:conservation-breach" },
    ]);
  });
});

describe("deployment supply census pin budget", () => {
  it("pins with the header body budget and one retry instead of the state-read cap", async () => {
    const seen: { maxResponseBytes?: number; maxRetries?: number }[] = [];
    await run(LOCK_MINT_ROUTES, 100, {
      evm: evm({ [CANONICAL]: 100_000_000n, [MIRROR]: 99_000_000n }, options => seen.push(options)),
    });
    // Base blocks exceed the 128 KiB state cap; a pin read is a full block body.
    expect(DEPLOYMENT_SUPPLY_CENSUS_EVM_BUDGET.headerResponseBytes)
      .toBeGreaterThan(DEPLOYMENT_SUPPLY_CENSUS_EVM_BUDGET.maxResponseBytes);
    expect(seen.length).toBeGreaterThan(0);
    for (const options of seen) {
      expect(options.maxResponseBytes).toBe(DEPLOYMENT_SUPPLY_CENSUS_EVM_BUDGET.headerResponseBytes);
      expect(options.maxRetries).toBe(DEPLOYMENT_SUPPLY_CENSUS_EVM_BUDGET.pinRetries);
    }
  });
});
