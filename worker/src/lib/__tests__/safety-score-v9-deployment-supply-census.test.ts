import {
  SafetyScoreV9DeploymentSupplyCensusSchema,
  type SafetyScoreV9DeploymentSupplyCensus,
  SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MODEL,
  type V9DeploymentSupplyCensusRow,
} from "@shared/types/safety-score-v9-deployment-supply-census";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChainRpcConfig } from "../chain-registry";
import { buildChainRpcs } from "../chain-registry";
import {
  DEPLOYMENT_SUPPLY_CENSUS_MAX_ASSETS,
  DEPLOYMENT_SUPPLY_CENSUS_MAX_DEPLOYMENTS_PER_RUN,
  observeSafetyScoreV9DeploymentSupplyCensusGeneration,
  safetyScoreV9DeploymentSupplyCensusById,
  type DeploymentSupplyCensusAssemblyDependencies,
  type DeploymentSupplyCensusAssemblyInput,
  type DeploymentSupplyCensusRegistryMeta,
} from "../safety-score-v9/deployment-supply-census";
import type { DeploymentSupplyCensusNonEvmDependencies } from "../safety-score-v9/deployment-supply-census-nonevm";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { RecordedCensusGeneration } from "./safety-score-v9-supply-observation.test-support";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_GENERATION_CACHE_KEY,
  SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MAX_AGE_SEC,
  createSafetyScoreV9DeploymentSupplyCensusGeneration,
  readSafetyScoreV9DeploymentSupplyCensus,
  serializeSafetyScoreV9DeploymentSupplyCensusGeneration,
  writeSafetyScoreV9DeploymentSupplyCensusGeneration,
} from "../safety-score-v9/deployment-supply-census-store";
import type { SafetyScoreV9SolanaRpcFetcher } from "../safety-score-v9/supply-observation-primitives";
import type { MoveFungibleAssetSupplyObservation } from "../chain-observation";
import {
  deploymentSupplyCensusChainReadKind,
  deploymentSupplyCensusPinAgeIssue,
  deploymentSupplyCensusPinSkewIssue,
  observeDeploymentSupplyCensusNonEvmChain,
} from "../safety-score-v9/deployment-supply-census-nonevm";
import type {
  DeploymentSupplyCensusChainRead,
  DeploymentSupplyCensusReadTarget,
} from "../safety-score-v9/deployment-supply-census-evm";
import { runDeploymentSupplyCensusShadow } from "../../cron/sync-v9-supply-attribution";

const rpcGeneration = readGzipJsonFixture<RecordedCensusGeneration>(
  new URL("./fixtures/deployment-supply-census-evm/rpc-generation.json.gz", import.meta.url),
);

const CLOCK = 1_793_300_238;
const PRICE_OBSERVED_AT = 1_793_300_178;
const REGISTRY_FINGERPRINT = "a".repeat(64);
const SOURCE_GENERATION = "fixture-source";
const BASE_INPUT_GENERATION = `report-cards-input:v1:${"b".repeat(64)}`;
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SOLANA_BLOCK_HASH = "1".repeat(32);
const SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const EVM_ETHLIKE = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const EVM_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const APTOS_METADATA = `0x${"a".repeat(64)}`;
const SUI_TYPE = `0x${"b".repeat(64)}::usdc::USDC`;


interface RouteSpec {
  readonly chain: string;
  readonly address: string;
  readonly reviewed?: boolean;
}

function fixtureRoute(spec: RouteSpec) {
  const reviewed = spec.reviewed !== false;
  return {
    id: `${spec.chain}:${spec.address}`,
    destinationChain: spec.chain,
    contractAddress: spec.address,
    protocol: "fixture-bridge",
    issuanceModel: reviewed ? "bridge-representation" : "unknown",
    routeClass: reviewed ? "canonical" : "unknown",
    riskTier: reviewed ? "canonical-rollup-bridge" : "opaque-or-unknown",
    semantics: reviewed ? "lock-mint" : "unknown",
    scope: reviewed ? "canonical" : "unknown",
    reviewDisposition: reviewed ? "reviewed" : "unresolved",
    reviewNote: "Fixture route review",
    observedAt: "2026-10-29",
    sources: [{ label: "Fixture", url: "https://example.com" }],
  } as const;
}

function fixtureMeta(
  assetId: string,
  routes: readonly RouteSpec[],
  decimals: number | null = 6,
): DeploymentSupplyCensusRegistryMeta {
  return {
    id: assetId,
    contracts: routes
      .filter(route => route.chain !== "xrpl")
      .map(route => ({ chain: route.chain, address: route.address, decimals })),
    bridgeRouteRisk: {
      tier: "canonical-rollup-bridge",
      summary: "Fixture bridge route review.",
      reviewedAt: "2026-10-29",
      reviewer: "fixture",
      confidence: "verified",
      routes: routes.map(fixtureRoute),
    },
  } as unknown as DeploymentSupplyCensusRegistryMeta;
}

interface AssetEconomics {
  readonly aggregateUsd: number | null;
  readonly chainUsd?: Readonly<Record<string, number>>;
  readonly priceUsd?: number;
  readonly priceObservedAtSec?: number;
  readonly peg?: { readonly valueUsd: number; readonly asOf: number } | null;
}

function fixtureFixedInput(
  assetIds: readonly string[],
  economics: Readonly<Record<string, AssetEconomics>>,
  clockSec = CLOCK,
): DeploymentSupplyCensusAssemblyInput["fixedInput"] {
  return {
    baseInputGenerationId: BASE_INPUT_GENERATION,
    sourceGeneration: SOURCE_GENERATION,
    registryFingerprint: REGISTRY_FINGERPRINT,
    clockSec,
    activeAssetIds: [...assetIds],
    aggregateCirculatingById: Object.fromEntries(assetIds.map(assetId => {
      const aggregate = economics[assetId]?.aggregateUsd ?? null;
      return [assetId, aggregate === null
        ? { circulating: {} as Record<string, number>, observedAtSec: null }
        : { circulating: { usd: aggregate }, observedAtSec: clockSec - 600 }];
    })),
    chainCirculatingById: Object.fromEntries(assetIds.map(assetId => [
      assetId,
      Object.fromEntries(Object.entries(economics[assetId]?.chainUsd ?? {})
        .map(([chain, current]) => [chain, { current }])),
    ])),
    navPriceById: Object.fromEntries(assetIds.flatMap(assetId => {
      const asset = economics[assetId];
      if (asset?.priceUsd === undefined) return [];
      return [[assetId, {
        priceUsd: asset.priceUsd,
        sourceId: "fixture-price",
        observedAtSec: asset.priceObservedAtSec ?? clockSec - 60,
        confidence: "high" as const,
      }]];
    })),
    pegDataById: Object.fromEntries(assetIds.flatMap(assetId => {
      const peg = economics[assetId]?.peg;
      return peg == null ? [] : [[assetId, { pegReference: peg }]];
    })),
  };
}

function run(
  assetIds: readonly string[],
  metas: readonly DeploymentSupplyCensusRegistryMeta[],
  economics: Readonly<Record<string, AssetEconomics>>,
  options: {
    readonly clockSec?: number;
    readonly observationClockSec?: number;
    readonly dependencies?: DeploymentSupplyCensusAssemblyDependencies;
    readonly chainRpcs?: Map<string, ChainRpcConfig>;
  } = {},
) {
  return observeSafetyScoreV9DeploymentSupplyCensusGeneration({
    fixedInput: fixtureFixedInput(assetIds, economics, options.clockSec ?? CLOCK),
    observationClockSec: options.observationClockSec ?? options.clockSec ?? CLOCK,
    assetIds,
    chainRpcs: options.chainRpcs ?? new Map(),
    metaById: new Map(metas.map(meta => [meta.id, meta])),
  }, options.dependencies ?? {});
}

function packet(generation: { censusById: Record<string, SafetyScoreV9DeploymentSupplyCensus> }, assetId: string) {
  return generation.censusById[assetId]!;
}

/**
 * Replay of SA-2a's recorded generation: chains are read concurrently, so
 * match by (url, method, params) rather than recording order. Every recorded
 * exchange must be consumed exactly once.
 */
function replayRecordedRpc(): () => void {
  const queues = new Map<string, { status: number; body: string }[]>();
  for (const exchange of rpcGeneration.exchanges) {
    const key = `${exchange.url}\u0000${exchange.method}:${JSON.stringify(exchange.params)}`;
    queues.set(key, [...(queues.get(key) ?? []), { status: exchange.status, body: exchange.body }]);
  }
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    const key = `${String(input)}\u0000${body.method}:${JSON.stringify(body.params)}`;
    const exchange = queues.get(key)?.shift();
    if (exchange === undefined) throw new Error(`unrecorded RPC ${key}`);
    return new Response(exchange.body, {
      status: exchange.status,
      headers: { "content-type": "application/json" },
    });
  });
  return () => {
    for (const [key, queue] of queues) expect(queue.length, `unused RPC ${key}`).toBe(0);
  };
}

function solanaRpc(options: {
  readonly supply?: string;
  readonly decimals?: number;
  readonly blockTimeSec?: number;
  readonly slot?: number;
} = {}): DeploymentSupplyCensusNonEvmDependencies["fetchSafetyScoreV9SolanaRpc"] {
  return (async <T>(method: string, params: unknown[]): Promise<T | null> => {
    if (method === "getMultipleAccounts") {
      const addresses = params[0] as string[];
      return {
        context: { slot: options.slot ?? 500 },
        value: addresses.map(() => ({
          owner: TOKEN_PROGRAM,
          data: {
            parsed: {
              type: "mint",
              info: { supply: options.supply ?? "1000000", decimals: options.decimals ?? 6 },
            },
          },
        })),
      } as T;
    }
    if (method === "getBlocks") return [(options.slot ?? 500) - 1] as T;
    if (method === "getBlock") {
      return {
        blockTime: options.blockTimeSec ?? CLOCK - 60,
        blockhash: SOLANA_BLOCK_HASH,
      } as T;
    }
    return null;
  }) as DeploymentSupplyCensusNonEvmDependencies["fetchSafetyScoreV9SolanaRpc"];
}

function moveSupply(options: {
  readonly rawSupply: bigint;
  readonly decimals?: number;
  readonly ledgerTimeSec?: number;
}): DeploymentSupplyCensusNonEvmDependencies["fetchMoveFungibleAssetSupply"] {
  return ((async () => ({
    rawSupply: options.rawSupply,
    decimals: options.decimals ?? 6,
    ledgerVersion: "1000",
    ledgerTimestampSec: options.ledgerTimeSec ?? CLOCK - 60,
  })) as unknown) as DeploymentSupplyCensusNonEvmDependencies["fetchMoveFungibleAssetSupply"];
}

/** Minimal EVM dependencies: one `totalSupply()` per address at a fixed header. */
function evmDeps(
  supplies: Readonly<Record<string, bigint>>,
  options: { readonly blockTimeSec?: number; readonly codeStatus?: "available" | "absent" } = {},
): Partial<DeploymentSupplyCensusAssemblyDependencies["evm"]> {
  return {
    resolveClosestBlockAtOrBeforeTimestamp: async () => 100,
    fetchEvmBlockHeader: async () => ({
      number: 100, hash: `0x${"ab".repeat(32)}`, timestamp: options.blockTimeSec ?? CLOCK - 60,
    }) as never,
    fetchEvmCodeStatusAtBlock: async () => (options.codeStatus === "absent"
      ? { status: "absent" as const }
      : { status: "available" as const, code: "0x6000" as `0x${string}` }),
    fetchEvmMulticall3Aggregate3AtBlock: async (
      _chain: string | undefined,
      calls: readonly { label: string; target: string; callData: string }[],
    ) => calls.map(call => ({
      label: call.label,
      success: true,
      returnData: `0x${(call.callData === "0x18160ddd"
        ? supplies[call.target] ?? 0n
        : 6n).toString(16).padStart(64, "0")}`,
    })),
    sha256Hex: async () => "f".repeat(64),
  };
}

describe("deployment supply census assembly", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pins a finalized non-EVM snapshot against the census clock, not the fixed-input clock", async () => {
    const meta = fixtureMeta("cngn-compliant-naira", [{ chain: "solana", address: SOLANA_MINT }]);
    const economics = {
      "cngn-compliant-naira": { aggregateUsd: 1_000_000, chainUsd: { solana: 1_000_000 }, priceUsd: 1 },
    };
    // The lane runs later than the prepared input: the finalized anchor is
    // observed after the fixed clock but before the census clock.
    const dependencies = {
      nonEvm: { fetchSafetyScoreV9SolanaRpc: solanaRpc({ blockTimeSec: CLOCK + 940 }) },
    };

    const late = await run(["cngn-compliant-naira"], [meta], economics, {
      dependencies,
      observationClockSec: CLOCK + 1_000,
    });
    const packet = late.censusById["cngn-compliant-naira"]!;
    expect(packet.conservation).toMatchObject({ rosterComplete: true, conserved: true, aggregateSupplyUsd: 1_000_000 });
    expect(packet.rejected).toEqual([]);
    expect(packet.observedAtSec).toBe(CLOCK + 1_000);
    expect(packet.deployments[0]!.pin).toMatchObject({ kind: "solana-finalized-slot", blockTimeSec: CLOCK + 940 });
    expect(late.capturedAtSec).toBe(CLOCK + 1_000);

    // The same read aged against the fixed-input clock is future-dated: that was
    // the first-cycle failure, never a missing quantity.
    const atInputClock = await run(["cngn-compliant-naira"], [meta], economics, { dependencies });
    expect(atInputClock.censusById["cngn-compliant-naira"]!.rejected).toEqual([
      { routeId: `solana:${SOLANA_MINT}`, code: "census-rejected:future-dated-pin" },
    ]);
  });

  it("measures the EVM legs even when a non-EVM leg already rejected", async () => {
    const evmRoute = `0x${"e".repeat(40)}`;
    const meta = fixtureMeta("multi-leg", [
      { chain: "ethereum", address: evmRoute },
      { chain: "solana", address: SOLANA_MINT },
    ]);
    const generation = await run(["multi-leg"], [meta], {
      "multi-leg": { aggregateUsd: 1_000_000, chainUsd: { ethereum: 400_000, solana: 600_000 }, priceUsd: 1 },
    }, {
      dependencies: {
        evm: evmDeps({ [evmRoute]: 400_000_000_000n }, { codeStatus: "absent" }),
        nonEvm: { fetchSafetyScoreV9SolanaRpc: solanaRpc({ blockTimeSec: CLOCK + 600 }) },
      },
    });

    const packet = generation.censusById["multi-leg"]!;
    // The packet stays rejected (a partial partition proves nothing), but the
    // EVM leg was attempted and names its own failure instead of being skipped.
    expect(packet.deployments).toEqual([]);
    expect(packet.conservation.rosterComplete).toBe(false);
    expect(packet.rejected).toEqual([
      { routeId: `ethereum:${evmRoute}`, code: "census-rejected:missing-code-hash" },
      { routeId: `solana:${SOLANA_MINT}`, code: "census-rejected:future-dated-pin" },
    ]);
  });

  it("values a deployment with the peg reference when the NAV authority has no entry", async () => {
    const evmRoute = `0x${"f".repeat(40)}`;
    const meta = fixtureMeta("peg-priced", [{ chain: "ethereum", address: evmRoute }]);
    const economics = {
      "peg-priced": {
        aggregateUsd: 1_000_000, chainUsd: { ethereum: 600_000 },
        peg: { valueUsd: 1.02, asOf: CLOCK - 30 },
      },
    };
    const generation = await run(["peg-priced"], [meta], economics, {
      dependencies: { evm: evmDeps({ [evmRoute]: 500_000_000_000n }) },
    });
    const packet = generation.censusById["peg-priced"]!;
    expect(packet.rejected).toEqual([]);
    expect(packet.deployments[0]).toMatchObject({
      referencePriceUsd: 1.02,
      referencePriceObservedAtSec: CLOCK - 30,
    });
    expect(packet.deployments[0]!.shareUpper).toBeCloseTo(0.51, 12);

    // Neither authority: the datum stays unavailable, never valued at 1.
    const unpriced = await run(["peg-priced"], [meta], {
      "peg-priced": { aggregateUsd: 1_000_000, chainUsd: { ethereum: 600_000 }, peg: null },
    }, { dependencies: { evm: evmDeps({ [evmRoute]: 500_000_000_000n }) } });
    expect(unpriced.censusById["peg-priced"]!.rejected).toEqual([
      { routeId: `ethereum:${evmRoute}`, code: "census-rejected:reference-price-unavailable" },
    ]);
  });


  it("assembles the recorded EVM generation into one conserved packet with a deterministic id", async () => {
    const meta = fixtureMeta("usdc-circle", [
      { chain: "ethereum", address: EVM_ETHLIKE },
      { chain: "base", address: EVM_BASE },
    ]);
    const economics = {
      "usdc-circle": {
        aggregateUsd: rpcGeneration.aggregateSupplyUsd,
        chainUsd: rpcGeneration.chainSupplyUsdByChainId,
        priceUsd: 1,
        priceObservedAtSec: PRICE_OBSERVED_AT,
      },
    };
    const input = {
      assetIds: ["usdc-circle"],
      clockSec: rpcGeneration.clockSec,
      chainRpcs: buildChainRpcs(),
    } as const;

    const replay = replayRecordedRpc();
    const first = await run([input.assetIds[0]], [meta], economics, {
      clockSec: input.clockSec,
      chainRpcs: input.chainRpcs,
    });
    replay();

    const census = packet(first, "usdc-circle");
    // The packet is exactly the reader rows plus the row-derived conservation
    // block; no share is rewritten between the reader and the packet.
    expect(census.deployments).toEqual(rpcGeneration.census.rows);
    expect(census.rejected).toEqual([]);
    expect(census.conservation).toMatchObject({
      aggregateSupplyUsd: rpcGeneration.aggregateSupplyUsd,
      rosterComplete: true,
      conserved: true,
    });
    expect(census.conservation.measuredSupplyUsd).toBeCloseTo(
      census.deployments.reduce((sum, row) => sum + row.supplyUsdUpper, 0), 6,
    );
    expect(census.conservation.measuredShareSum).toBeCloseTo(
      census.deployments.reduce((sum, row) => sum + row.shareUpper, 0), 12,
    );
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(census)).toEqual(census);
    expect(first.capturedAtSec).toBe(rpcGeneration.clockSec);
    expect(safetyScoreV9DeploymentSupplyCensusById(first)).toEqual(first.censusById);

    // Same inputs and clock produce the same content-addressed generation.
    const replayAgain = replayRecordedRpc();
    const second = await run([input.assetIds[0]], [meta], economics, {
      clockSec: input.clockSec,
      chainRpcs: input.chainRpcs,
    });
    replayAgain();
    expect(second.generationId).toBe(first.generationId);
    expect(safetyScoreV9DeploymentSupplyCensusById(second)).toEqual(first.censusById);
  });

  it("rejects a 100.4% partition as conservation-breach and names the deployment", async () => {
    const route = `0x${"c".repeat(64)}`;
    const meta = fixtureMeta("usdcx-movement", [{ chain: "movement", address: route }]);
    const generation = await run(["usdcx-movement"], [meta], {
      "usdcx-movement": {
        aggregateUsd: 1_000_000_000,
        chainUsd: { movement: 1_100_000_000 },
        priceUsd: 1,
        priceObservedAtSec: PRICE_OBSERVED_AT,
      },
    }, {
      dependencies: { nonEvm: { fetchMoveFungibleAssetSupply: moveSupply({ rawSupply: 1_004_000_000_000_000n }) } },
    });

    const census = packet(generation, "usdcx-movement");
    expect(census.deployments).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: true, conserved: false });
    expect(census.rejected).toEqual([{
      routeId: `movement:${route}`,
      code: "census-rejected:conservation-breach",
    }]);
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(census)).toEqual(census);
  });

  it("leaves an unsupported chain null instead of inventing a quantity", async () => {
    const solana = vi.fn(solanaRpc());
    const move = vi.fn(moveSupply({ rawSupply: 1n }));
    const meta = fixtureMeta("sui-asset", [{ chain: "sui", address: SUI_TYPE }]);
    const generation = await run(["sui-asset"], [meta], {
      "sui-asset": { aggregateUsd: 1_000_000_000, chainUsd: { sui: 1_000_000_000 }, priceUsd: 1 },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solana.mock as unknown as DeploymentSupplyCensusNonEvmDependencies["fetchSafetyScoreV9SolanaRpc"],
        fetchMoveFungibleAssetSupply: move,
      } },
    });

    const census = packet(generation, "sui-asset");
    expect(census.deployments).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: false, conserved: false });
    expect(census.rejected).toEqual([{
      routeId: `sui:${SUI_TYPE}`,
      code: "census-rejected:read-unavailable",
    }]);
    // No reader is asked for a chain family it does not support.
    expect(solana).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
  });

  it("reads no sibling when one reviewed roster route cannot be measured", async () => {
    const solana = vi.fn(solanaRpc());
    const meta = fixtureMeta("mixed-asset", [
      { chain: "solana", address: SOLANA_MINT },
      { chain: "ethereum", address: EVM_ETHLIKE, reviewed: false },
    ]);
    const generation = await run(["mixed-asset"], [meta], {
      "mixed-asset": { aggregateUsd: 1_000_000_000, priceUsd: 1 },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solana.mock as unknown as DeploymentSupplyCensusNonEvmDependencies["fetchSafetyScoreV9SolanaRpc"],
      } },
    });

    const census = packet(generation, "mixed-asset");
    expect(census.deployments).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: false, conserved: false });
    expect(census.rejected).toEqual([{
      routeId: `ethereum:${EVM_ETHLIKE}`,
      code: "census-rejected:route-unreviewed",
    }]);
    // A partial packet is not worth spending the shared read budget.
    expect(solana).not.toHaveBeenCalled();
  });

  it("rejects an over-cap roster whole rather than truncating it", async () => {
    const routes = Array.from({ length: 65 }, (_, index) => ({
      chain: "solana",
      address: `${SOLANA_MINT.slice(0, -2)}${index.toString(36).padStart(2, "0")}`,
    }));
    const meta = fixtureMeta("over-cap", routes);
    const solana = vi.fn(solanaRpc());
    const generation = await run(["over-cap"], [meta], {
      "over-cap": { aggregateUsd: 1_000_000_000, priceUsd: 1 },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solana.mock as unknown as DeploymentSupplyCensusNonEvmDependencies["fetchSafetyScoreV9SolanaRpc"],
      } },
    });

    const census = packet(generation, "over-cap");
    expect(census.deployments).toEqual([]);
    expect(census.rejected).toEqual([{
      routeId: null,
      code: "census-rejected:deployment-over-cap",
    }]);
    expect(solana).not.toHaveBeenCalled();
  });

  it("names a missing aggregate denominator as an unavailable read and measures nothing", async () => {
    const meta = fixtureMeta("no-aggregate", [{ chain: "solana", address: SOLANA_MINT }]);
    const solana = vi.fn(solanaRpc());
    const generation = await run(["no-aggregate"], [meta], {
      "no-aggregate": { aggregateUsd: null, priceUsd: 1 },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solana as unknown as DeploymentSupplyCensusNonEvmDependencies["fetchSafetyScoreV9SolanaRpc"],
      } },
    });

    const census = packet(generation, "no-aggregate");
    expect(census.deployments).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: false, conserved: false });
    expect(census.rejected).toEqual([{ routeId: null, code: "census-rejected:read-unavailable" }]);
    expect(solana).not.toHaveBeenCalled();
  });

  it("admits Solana and Move bounds with their own pins inside the conservation budget", async () => {
    const meta = fixtureMeta("ausd-agora", [
      { chain: "solana", address: SOLANA_MINT },
      { chain: "aptos", address: APTOS_METADATA },
    ]);
    const generation = await run(["ausd-agora"], [meta], {
      "ausd-agora": {
        aggregateUsd: 1_000_000_000,
        chainUsd: { solana: 100_000_000, aptos: 100_000_000 },
        priceUsd: 1,
        priceObservedAtSec: PRICE_OBSERVED_AT,
      },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solanaRpc({ supply: "10000000" }),
        fetchMoveFungibleAssetSupply: moveSupply({ rawSupply: 20_000_000_000n }),
      } },
    });

    const census = packet(generation, "ausd-agora");
    expect(census.rejected).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: true, conserved: true });
    expect(census.deployments.map(row => row.routeId)).toEqual([
      `aptos:${APTOS_METADATA}`,
      `solana:${SOLANA_MINT}`,
    ]);
    for (const row of census.deployments) {
      expect(row.evidenceKind).toBe("upper-bound");
      expect(row.pin.blockTimeSec).toBe(CLOCK - 60);
    }
    expect(SafetyScoreV9DeploymentSupplyCensusSchema.parse(census)).toEqual(census);
  });

  it("bounds a non-EVM chain by its provider allocation before admission", async () => {
    const meta = fixtureMeta("ausd-agora", [{ chain: "solana", address: SOLANA_MINT }]);
    const generation = await run(["ausd-agora"], [meta], {
      "ausd-agora": {
        aggregateUsd: 1_000_000_000,
        // 10 USD measured against a 5 USD provider allocation on the chain.
        chainUsd: { solana: 5 },
        priceUsd: 1,
        priceObservedAtSec: PRICE_OBSERVED_AT,
      },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solanaRpc({ supply: "10000000" }),
      } },
    });

    const census = packet(generation, "ausd-agora");
    expect(census.deployments).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: true, conserved: false });
    expect(census.rejected).toEqual([{
      routeId: `solana:${SOLANA_MINT}`,
      code: "census-rejected:conservation-breach",
    }]);
  });

  it("rejects a cross-family pin skew above the one skew authority", async () => {
    const meta = fixtureMeta("usdc-circle", [
      { chain: "ethereum", address: EVM_ETHLIKE },
      { chain: "base", address: EVM_BASE },
      { chain: "solana", address: SOLANA_MINT },
    ]);
    const replay = replayRecordedRpc();
    const generation = await run(["usdc-circle"], [meta], {
      "usdc-circle": {
        aggregateUsd: 100_000_000_000,
        chainUsd: { ethereum: 100_000_000_000, base: 20_000_000_000, solana: 10_000_000_000 },
        priceUsd: 1,
        priceObservedAtSec: PRICE_OBSERVED_AT,
      },
    }, {
      clockSec: rpcGeneration.clockSec,
      chainRpcs: buildChainRpcs(),
      dependencies: { nonEvm: {
        // A finalized Solana anchor 200 s behind the EVM header outruns the 120 s allowance.
        fetchSafetyScoreV9SolanaRpc: solanaRpc({ supply: "1000000", blockTimeSec: rpcGeneration.clockSec - 200 }),
      } },
    });
    replay();

    const census = packet(generation, "usdc-circle");
    expect(census.deployments).toEqual([]);
    expect(census.conservation).toMatchObject({ rosterComplete: true, conserved: false });
    expect(census.rejected.map(entry => entry.code)).toEqual([
      "census-rejected:cross-chain-skew",
      "census-rejected:cross-chain-skew",
      "census-rejected:cross-chain-skew",
    ]);
    expect(census.rejected.map(entry => entry.routeId).sort()).toEqual([
      `base:${EVM_BASE}`,
      `ethereum:${EVM_ETHLIKE}`,
      `solana:${SOLANA_MINT}`,
    ].sort());
  });

  it("carries a sub-1% Solana bound and keeps >=1% rows for the consumer's escrow outcome", async () => {
    const meta = fixtureMeta("ausd-agora", [{ chain: "solana", address: SOLANA_MINT }]);
    const generation = await run(["ausd-agora"], [meta], {
      "ausd-agora": {
        aggregateUsd: 1_000_000_000,
        chainUsd: { solana: 1_000_000_000 },
        priceUsd: 1,
        priceObservedAtSec: PRICE_OBSERVED_AT,
      },
    }, {
      dependencies: { nonEvm: {
        fetchSafetyScoreV9SolanaRpc: solanaRpc({ supply: "5000000" }),
      } },
    });
    const row = packet(generation, "ausd-agora").deployments[0]!;
    expect(row.shareUpper).toBeLessThan(0.01);
    expect(row.shareUpper).toBeGreaterThan(0);
  });

  it("emits no packet for an asset with no bridge route inventory", async () => {
    const meta = { id: "no-routes", contracts: [] } as unknown as DeploymentSupplyCensusRegistryMeta;
    const generation = await run(["no-routes"], [meta], {
      "no-routes": { aggregateUsd: 1_000_000_000 },
    });
    expect(generation.censusById).toEqual({});
  });

  it("refuses a cohort or run beyond the transfer-materiality census budget", async () => {
    const assetIds = Array.from({ length: DEPLOYMENT_SUPPLY_CENSUS_MAX_ASSETS + 1 }, (_, index) => `asset-${index}`);
    await expect(run(assetIds, [], {})).rejects.toThrow(
      `Deployment supply census cohort exceeds ${DEPLOYMENT_SUPPLY_CENSUS_MAX_ASSETS} assets`,
    );
    const routes = Array.from({ length: 60 }, (_, index) => ({
      chain: "solana",
      address: `${SOLANA_MINT.slice(0, -2)}${index.toString(36).padStart(2, "0")}`,
    }));
    const metas = Array.from({ length: 5 }, (_, index) => fixtureMeta(`asset-${index}`, routes));
    const economics = Object.fromEntries(metas.map(meta => [meta.id, { aggregateUsd: 1_000_000_000 }]));
    await expect(run(metas.map(meta => meta.id), metas, economics)).rejects.toThrow(
      `Deployment supply census run exceeds ${DEPLOYMENT_SUPPLY_CENSUS_MAX_DEPLOYMENTS_PER_RUN} deployments`,
    );
  });
});

const fixtures = createLatestSchemaFixtureTracker();

const STORE_CLOCK = 1_800_000_000;
const BASE_INPUT_GENERATION_ID = `report-cards-input:v1:${"d".repeat(64)}`;
const STORE_REGISTRY_FINGERPRINT = "e".repeat(64);
const RUNTIME_CODE_SHA256 = "a".repeat(64);
const BLOCK_HASH = `0x${"b".repeat(64)}`;
const TOKEN_ADDRESS = `0x${"c".repeat(40)}`;

function censusRow(overrides: Partial<V9DeploymentSupplyCensusRow> = {}): V9DeploymentSupplyCensusRow {
  return {
    routeId: `ethereum:${TOKEN_ADDRESS}`,
    chainId: "ethereum",
    tokenAddress: TOKEN_ADDRESS,
    readKind: "evm-total-supply",
    pin: {
      kind: "evm-header",
      blockNumber: 20_000_000,
      blockHash: BLOCK_HASH,
      blockTimeSec: STORE_CLOCK - 60,
      runtimeCodeSha256: RUNTIME_CODE_SHA256,
    },
    decimals: 6,
    totalSupplyRaw: "1000000",
    referencePriceUsd: 1,
    referencePriceObservedAtSec: STORE_CLOCK - 30,
    supplyUsdUpper: 1,
    shareUpper: 0.000001,
    evidenceKind: "upper-bound",
    ...overrides,
  };
}

function censusPacket(
  overrides: Partial<SafetyScoreV9DeploymentSupplyCensus> = {},
): SafetyScoreV9DeploymentSupplyCensus {
  const supply = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
  return {
    model: SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MODEL,
    observedAtSec: STORE_CLOCK,
    deployments: [censusRow()],
    conservation: {
      aggregateSupplyUsd: 1_000_000,
      measuredSupplyUsd: 1,
      measuredShareSum: 0.000001,
      relativeTolerance: supply.conservationRelativeTolerance,
      absoluteToleranceUsd: supply.conservationAbsoluteToleranceUsd,
      rosterComplete: true,
      conserved: true,
    },
    rejected: [],
    ...overrides,
  };
}

function censusGeneration(
  input: {
    capturedAtSec?: number;
    censusById?: Record<string, SafetyScoreV9DeploymentSupplyCensus>;
  } = {},
) {
  return createSafetyScoreV9DeploymentSupplyCensusGeneration({
    schemaVersion: 1,
    kind: "safety-score-v9-deployment-supply-census-generation",
    sourceBaseInputGenerationId: BASE_INPUT_GENERATION_ID,
    registryFingerprint: STORE_REGISTRY_FINGERPRINT,
    capturedAtSec: input.capturedAtSec ?? STORE_CLOCK,
    censusById: input.censusById ?? { "usdc-circle": censusPacket() },
  });
}

describe("deployment supply census generation store", () => {
  afterEach(() => fixtures.closeAll());

  it("round-trips one cohort generation through its cache row", async () => {
    const { sqlite, db } = fixtures.open();
    const created = censusGeneration();

    const written = await writeSafetyScoreV9DeploymentSupplyCensusGeneration(db, created);
    expect(written).toMatchObject({
      generationId: created.generationId,
      capturedAtSec: STORE_CLOCK,
      assetIds: ["usdc-circle"],
      written: true,
      skippedBecauseNewer: false,
    });
    expect(written.storedBytes).toBeGreaterThan(0);
    expect(sqlite.prepare("SELECT updated_at FROM cache WHERE key = ?").get(
      SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_GENERATION_CACHE_KEY,
    )).toEqual({ updated_at: STORE_CLOCK });

    const read = await readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: STORE_CLOCK });
    expect(read).toMatchObject({
      state: "ok",
      generationId: created.generationId,
      capturedAtSec: STORE_CLOCK,
      registryFingerprint: created.registryFingerprint,
      sourceBaseInputGenerationId: created.sourceBaseInputGenerationId,
      maxAgeSec: SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MAX_AGE_SEC,
      byId: { "usdc-circle": censusPacket() },
      excluded: [],
    });
  });

  it("returns missing, never an empty census, before any generation is stored", async () => {
    const { db } = fixtures.open();
    expect(await readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: STORE_CLOCK })).toMatchObject({
      state: "missing",
      generationId: null,
      registryFingerprint: null,
      sourceBaseInputGenerationId: null,
      byId: {},
      excluded: [],
    });
  });

  it("refuses a non-integer read clock instead of serving bounds", async () => {
    const { db } = fixtures.open();
    await writeSafetyScoreV9DeploymentSupplyCensusGeneration(db, censusGeneration());
    await expect(readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: Number.NaN }))
      .rejects.toThrow("nonnegative integer clock");
    await expect(readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: 1.5 }))
      .rejects.toThrow("nonnegative integer clock");
  });

  it("serves a bound through the chain-supply ceiling and omits it afterwards without re-dating", async () => {
    const { db } = fixtures.open();
    const observedAtSec = STORE_CLOCK;
    await writeSafetyScoreV9DeploymentSupplyCensusGeneration(db, censusGeneration({
      capturedAtSec: observedAtSec + V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.observationMaxAgeSec,
      censusById: {
        "usdc-circle": censusPacket({ observedAtSec }),
        "usdt-tether": censusPacket({ observedAtSec }),
      },
    }));

    const atCeiling = await readSafetyScoreV9DeploymentSupplyCensus(db, {
      clockSec: observedAtSec + SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MAX_AGE_SEC,
    });
    expect(atCeiling.state).toBe("ok");
    expect(atCeiling.byId["usdc-circle"]?.observedAtSec).toBe(observedAtSec);

    const expired = await readSafetyScoreV9DeploymentSupplyCensus(db, {
      clockSec: observedAtSec + SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_MAX_AGE_SEC + 1,
    });
    expect(expired.byId).toEqual({});
    expect(expired.excluded).toEqual([
      { assetId: "usdc-circle", reason: "observation-stale" },
      { assetId: "usdt-tether", reason: "observation-stale" },
    ]);
  });

  it("rejects a malformed or tampered stored row instead of serving an empty census", async () => {
    const { sqlite, db } = fixtures.open();
    const key = SAFETY_SCORE_V9_DEPLOYMENT_SUPPLY_CENSUS_GENERATION_CACHE_KEY;
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");

    insert.run(key, "{not-json", STORE_CLOCK);
    expect(await readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: STORE_CLOCK })).toMatchObject({
      state: "invalid",
      generationId: null,
      byId: {},
    });

    const created = censusGeneration();
    const tampered = JSON.parse(serializeSafetyScoreV9DeploymentSupplyCensusGeneration(created)) as Record<string, unknown>;
    tampered.capturedAtSec = STORE_CLOCK + 1;
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(JSON.stringify(tampered), key);
    expect(await readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: STORE_CLOCK + 2 })).toMatchObject({
      state: "invalid",
      byId: {},
    });
  });

  it("refuses packets that postdate the generation clock or are already stale at capture", () => {
    expect(() => censusGeneration({ capturedAtSec: STORE_CLOCK - 1 })).toThrow();
    expect(() => censusGeneration({ capturedAtSec: STORE_CLOCK + 1_801 })).toThrow();
    expect(censusGeneration({ capturedAtSec: STORE_CLOCK + 1_800 }).censusById["usdc-circle"]?.observedAtSec)
      .toBe(STORE_CLOCK);
  });

  it("rejects a packet whose deployment row lost its pinned header", () => {
    const row = censusRow();
    expect(() => censusGeneration({
      censusById: {
        "usdc-circle": censusPacket({ deployments: [{ ...row, pin: undefined } as never] }),
      },
    })).toThrow();
  });

  it("rejects a packet that misstates its own row conservation", () => {
    const declared = censusPacket();
    expect(() => censusGeneration({
      censusById: {
        "usdc-circle": censusPacket({
          conservation: { ...declared.conservation, measuredSupplyUsd: declared.conservation.measuredSupplyUsd + 1 },
        }),
      },
    })).toThrow();
    expect(() => censusGeneration({
      censusById: {
        "usdc-circle": censusPacket({
          rejected: [{ routeId: null, code: "census-rejected:roster-incomplete" }],
        }),
      },
    })).toThrow();
  });

  it("replaces the cohort wholesale and lets no older clock regress the stored generation", async () => {
    const { db } = fixtures.open();
    const first = censusGeneration({
      censusById: { "usdc-circle": censusPacket(), "usdt-tether": censusPacket() },
    });
    await writeSafetyScoreV9DeploymentSupplyCensusGeneration(db, first);

    const second = censusGeneration({
      capturedAtSec: STORE_CLOCK + 60,
      censusById: { "usdc-circle": censusPacket({ observedAtSec: STORE_CLOCK + 60 }) },
    });
    expect((await writeSafetyScoreV9DeploymentSupplyCensusGeneration(db, second)).written).toBe(true);

    const afterSecond = await readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: STORE_CLOCK + 60 });
    expect(Object.keys(afterSecond.byId)).toEqual(["usdc-circle"]);
    expect(afterSecond.generationId).toBe(second.generationId);

    const stale = await writeSafetyScoreV9DeploymentSupplyCensusGeneration(db, first);
    expect(stale).toMatchObject({ written: false, skippedBecauseNewer: true });
    expect((await readSafetyScoreV9DeploymentSupplyCensus(db, { clockSec: STORE_CLOCK + 60 })).generationId)
      .toBe(second.generationId);
  });
});

const CENSUS = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.deploymentSupplyCensus;
const SUPPLY = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
const NON_EVM_CLOCK = 1_793_294_244;
const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SOLANA_PIN_HASH = "1".repeat(32);
const APTOS_ADDRESS = `0x${"a".repeat(64)}`;
const MOVE_PACKAGE = `0x${"b".repeat(64)}`;

interface SolanaAccountFixture {
  owner?: string;
  decimals?: number;
  supply?: string;
  parsedType?: string;
}

function solanaMint(overrides: SolanaAccountFixture = {}): SolanaAccountFixture {
  return { owner: SPL_TOKEN_PROGRAM, decimals: 6, supply: "1000000", parsedType: "mint", ...overrides };
}

function solanaTarget(
  address: string,
  overrides: Partial<DeploymentSupplyCensusReadTarget> = {},
): DeploymentSupplyCensusReadTarget {
  return {
    assetId: "ausd-agora",
    chainId: "solana",
    tokenAddress: address,
    routeId: `solana:${address}`,
    expectedDecimals: 6,
    ...overrides,
  };
}

function moveTarget(
  address: string,
  overrides: Partial<DeploymentSupplyCensusReadTarget> = {},
): DeploymentSupplyCensusReadTarget {
  return {
    assetId: "sfrxusd-frax",
    chainId: "aptos",
    tokenAddress: address,
    routeId: `aptos:${address}`,
    expectedDecimals: 6,
    ...overrides,
  };
}

interface SolanaFixtureOptions {
  slot?: number;
  slots?: number[] | null;
  blockTime?: number;
  blockHash?: string;
  accounts?: (SolanaAccountFixture | null)[];
  calls?: [string, unknown[]][];
}

function solanaAccountRpc(options: SolanaFixtureOptions = {}): SafetyScoreV9SolanaRpcFetcher {
  return async <T>(method: string, params: unknown[]): Promise<T | null> => {
    options.calls?.push([method, params]);
    if (method === "getMultipleAccounts") {
      const addresses = params[0] as string[];
      return {
        context: { slot: options.slot ?? 500 },
        value: addresses.map((_, index) => {
          const account = options.accounts === undefined ? solanaMint() : options.accounts[index] ?? null;
          if (account === null) return null;
          return {
            owner: account.owner ?? SPL_TOKEN_PROGRAM,
            data: {
              parsed: {
                type: account.parsedType ?? "mint",
                info: { supply: account.supply ?? "1000000", decimals: account.decimals ?? 6 },
              },
            },
          };
        }),
      } as T;
    }
    if (method === "getBlocks") return (options.slots === undefined ? [499] : options.slots) as T;
    if (method === "getBlock") {
      return {
        blockTime: options.blockTime ?? NON_EVM_CLOCK - 60,
        blockhash: options.blockHash ?? SOLANA_PIN_HASH,
      } as T;
    }
    return null;
  };
}

function measured(
  result: DeploymentSupplyCensusChainRead,
): Extract<DeploymentSupplyCensusChainRead, { kind: "measured" }> {
  if (result.kind !== "measured") throw new Error(`expected measured chain read, received ${result.reason}`);
  return result;
}

describe("non-EVM census chain family", () => {
  it("reads Solana and Aptos-framework Move, routes EVM to the EVM reader and leaves every other family null", () => {
    expect(deploymentSupplyCensusChainReadKind("solana")).toBe("solana-mint");
    expect(deploymentSupplyCensusChainReadKind("aptos")).toBe("move-fa-supply");
    expect(deploymentSupplyCensusChainReadKind("movement")).toBe("move-fa-supply");
    expect(deploymentSupplyCensusChainReadKind("ethereum")).toBe("evm-total-supply");
    for (const chainId of ["sui", "starknet", "cosmos", "tron", "stellar", "near", "hyperliquid"]) {
      expect(deploymentSupplyCensusChainReadKind(chainId), chainId).toBeNull();
    }
  });

  it("returns an asset-level read-unavailable rejection for a chain without a reviewed reader, never zero", async () => {
    const suiTarget: DeploymentSupplyCensusReadTarget = {
      assetId: "ausd-agora", chainId: "sui", tokenAddress: `0x${"1".repeat(64)}::ausd::AUSD`,
      routeId: "sui:ausd", expectedDecimals: 6,
    };
    for (const chainId of ["sui", "starknet", "stellar"]) {
      const result = await observeDeploymentSupplyCensusNonEvmChain({
        chainId,
        targets: [suiTarget],
        scoringClockSec: NON_EVM_CLOCK,
        chainRpcs: new Map(),
      });
      expect(result).toEqual({ kind: "rejected", reason: "read-unavailable" });
    }
  });
});

describe("Solana finalized-slot census", () => {
  it("pins one produced finalized block for a batch of mints", async () => {
    const calls: [string, unknown[]][] = [];
    const rpc = solanaAccountRpc({
      calls,
      accounts: [solanaMint({ supply: "1000000" }), solanaMint({ supply: "2000000", owner: TOKEN_2022_PROGRAM })],
    });
    const result = measured(await observeDeploymentSupplyCensusNonEvmChain({
      chainId: "solana",
      targets: [solanaTarget("MintA"), solanaTarget("MintB")],
      scoringClockSec: NON_EVM_CLOCK,
      chainRpcs: new Map(),
    }, { fetchSafetyScoreV9SolanaRpc: rpc }));

    const accountsCall = calls.find(([method]) => method === "getMultipleAccounts");
    expect(accountsCall?.[1]).toEqual([
      ["MintA", "MintB"],
      { commitment: "finalized", encoding: "jsonParsed" },
    ]);
    expect(calls.filter(([method]) => method === "getBlocks")).toHaveLength(1);
    expect(calls.filter(([method]) => method === "getBlock")).toHaveLength(1);
    expect(calls.find(([method]) => method === "getBlocks")?.[1]).toEqual([
      436, 500, { commitment: "finalized", minContextSlot: 500 },
    ]);

    expect(result.rows.get("solana:MintA")).toEqual({
      decimals: 6,
      totalSupplyRaw: "1000000",
      pin: {
        kind: "solana-finalized-slot",
        slot: 499,
        blockHash: SOLANA_PIN_HASH,
        blockTimeSec: NON_EVM_CLOCK - 60,
        mintProgramOwner: SPL_TOKEN_PROGRAM,
      },
    });
    const mintBPin = result.rows.get("solana:MintB")?.pin;
    expect(mintBPin?.kind === "solana-finalized-slot" ? mintBPin.mintProgramOwner : null).toBe(TOKEN_2022_PROGRAM);
    expect(result.rejected.size).toBe(0);
  });

  it("batches mint reads by the policy account cap", async () => {
    const batchSizes: number[] = [];
    const rpc: SafetyScoreV9SolanaRpcFetcher = async <T>(method: string, params: unknown[]): Promise<T | null> => {
      if (method === "getMultipleAccounts") {
        const addresses = params[0] as string[];
        batchSizes.push(addresses.length);
        expect(params[1]).toEqual({ commitment: "finalized", encoding: "jsonParsed" });
        return {
          context: { slot: 900 },
          value: addresses.map(() => ({
            owner: SPL_TOKEN_PROGRAM,
            data: { parsed: { type: "mint", info: { supply: "1", decimals: 6 } } },
          })),
        } as T;
      }
      if (method === "getBlocks") return [899] as T;
      if (method === "getBlock") return { blockTime: NON_EVM_CLOCK - 10, blockhash: SOLANA_PIN_HASH } as T;
      return null;
    };
    const targets = Array.from({ length: CENSUS.solanaMaxAccountsPerRequest + 1 }, (_, index) =>
      solanaTarget(`Mint${index}`));
    const result = measured(await observeDeploymentSupplyCensusNonEvmChain({
      chainId: "solana", targets, scoringClockSec: NON_EVM_CLOCK, chainRpcs: new Map(),
    }, { fetchSafetyScoreV9SolanaRpc: rpc }));

    expect(batchSizes).toEqual([CENSUS.solanaMaxAccountsPerRequest, 1]);
    expect(result.rows.size).toBe(targets.length);
    expect(result.rejected.size).toBe(0);
  });

  it("admits the observation boundary and rejects a future or stale pin", async () => {
    const read = (blockTime: number) => observeDeploymentSupplyCensusNonEvmChain({
      chainId: "solana",
      targets: [solanaTarget("MintA")],
      scoringClockSec: NON_EVM_CLOCK,
      chainRpcs: new Map(),
    }, { fetchSafetyScoreV9SolanaRpc: solanaAccountRpc({ blockTime }) });

    expect(measured(await read(NON_EVM_CLOCK)).rows.get("solana:MintA")?.pin.blockTimeSec).toBe(NON_EVM_CLOCK);
    expect(measured(await read(NON_EVM_CLOCK - SUPPLY.observationMaxAgeSec)).rows.size).toBe(1);
    expect(measured(await read(NON_EVM_CLOCK - SUPPLY.observationMaxAgeSec - 1)).rejected.get("solana:MintA"))
      .toBe("observation-stale");
    expect(measured(await read(NON_EVM_CLOCK + 1)).rejected.get("solana:MintA")).toBe("future-dated-pin");
  });

  it("rejects malformed or unreviewed mint reads without publishing a quantity", async () => {
    const read = async (account: SolanaAccountFixture | null, target = solanaTarget("MintA")) =>
      measured(await observeDeploymentSupplyCensusNonEvmChain({
        chainId: "solana", targets: [target], scoringClockSec: NON_EVM_CLOCK, chainRpcs: new Map(),
      }, { fetchSafetyScoreV9SolanaRpc: solanaAccountRpc({ accounts: [account] }) }));

    const missing = await read(null);
    expect(missing.rows.size).toBe(0);
    expect(missing.rejected.get("solana:MintA")).toBe("read-unavailable");

    expect((await read(solanaMint({ owner: "NotATokenProgram" }))).rejected.get("solana:MintA"))
      .toBe("read-unavailable");
    expect((await read(solanaMint({ parsedType: "account" }))).rejected.get("solana:MintA"))
      .toBe("read-unavailable");
    expect((await read(solanaMint({ supply: "01" }))).rejected.get("solana:MintA"))
      .toBe("read-unavailable");
    expect((await read(solanaMint({ decimals: 9 }))).rejected.get("solana:MintA"))
      .toBe("route-unreviewed");
    const reviewedToken2022 = solanaTarget("MintA", { programOwner: TOKEN_2022_PROGRAM });
    expect((await read(solanaMint({ owner: SPL_TOKEN_PROGRAM }), reviewedToken2022)).rejected.get("solana:MintA"))
      .toBe("route-unreviewed");
  });

  it("fails closed when the finalized anchor cannot be proven", async () => {
    const read = async (options: SolanaFixtureOptions) =>
      measured(await observeDeploymentSupplyCensusNonEvmChain({
        chainId: "solana", targets: [solanaTarget("MintA")], scoringClockSec: NON_EVM_CLOCK, chainRpcs: new Map(),
      }, { fetchSafetyScoreV9SolanaRpc: solanaAccountRpc(options) }));

    const noBlock = await read({ slots: [] });
    expect(noBlock.rows.size).toBe(0);
    expect(noBlock.rejected.get("solana:MintA")).toBe("missing-block-pin");

    expect((await read({ slots: [499], blockHash: "not-a-blockhash" })).rejected.get("solana:MintA"))
      .toBe("missing-block-pin");
    expect((await read({ slots: null })).rejected.get("solana:MintA")).toBe("read-unavailable");
  });
});

describe("Move ledger-version census", () => {
  const observation: MoveFungibleAssetSupplyObservation = {
    rawSupply: 123456789n,
    decimals: 6,
    ledgerVersion: "9876543210",
    ledgerTimestampSec: NON_EVM_CLOCK - 45,
  };

  it("pins the fungible-asset ledger version read at or before the census clock", async () => {
    const calls: { address: string; url: string; options: unknown }[] = [];
    const result = measured(await observeDeploymentSupplyCensusNonEvmChain({
      chainId: "aptos",
      targets: [moveTarget(APTOS_ADDRESS)],
      scoringClockSec: NON_EVM_CLOCK,
      chainRpcs: new Map(),
    }, {
      fetchMoveFungibleAssetSupply: async (address, _signal, url, _ctx, options) => {
        calls.push({ address, url, options });
        return observation;
      },
    }));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.mainnet.aptoslabs.com/v1");
    expect(calls[0]!.options).toMatchObject({
      clockSec: NON_EVM_CLOCK,
      expectedChainId: 1,
      expectedDecimals: 6,
      identityKind: "metadata-address",
    });
    expect(result.rows.get(`aptos:${APTOS_ADDRESS}`)).toEqual({
      decimals: 6,
      totalSupplyRaw: "123456789",
      pin: {
        kind: "move-ledger-version",
        ledgerVersion: "9876543210",
        blockTimeSec: NON_EVM_CLOCK - 45,
        packageAddress: APTOS_ADDRESS,
      },
    });
  });

  it("reads a reviewed OFT package through its metadata and pins the package address", async () => {
    const calls: { address: string; options: unknown }[] = [];
    const metadata = `0x${"c".repeat(64)}`;
    const result = measured(await observeDeploymentSupplyCensusNonEvmChain({
      chainId: "movement",
      targets: [moveTarget(metadata, {
        chainId: "movement",
        routeId: `movement:${MOVE_PACKAGE}`,
        packageAddress: MOVE_PACKAGE,
      })],
      scoringClockSec: NON_EVM_CLOCK,
      chainRpcs: new Map(),
    }, {
      fetchMoveFungibleAssetSupply: async (address, _signal, _url, _ctx, options) => {
        calls.push({ address, options });
        return observation;
      },
    }));

    expect(calls[0]!.address).toBe(MOVE_PACKAGE);
    expect(calls[0]!.options).toMatchObject({
      expectedChainId: 126,
      identityKind: "oft-package",
      expectedMetadataAddress: metadata,
    });
    expect(result.rows.get(`movement:${MOVE_PACKAGE}`)?.pin).toMatchObject({
      kind: "move-ledger-version",
      packageAddress: MOVE_PACKAGE,
    });
  });

  it("admits the observation boundary and rejects a future or stale ledger timestamp", async () => {
    const read = (ledgerTimestampSec: number) => observeDeploymentSupplyCensusNonEvmChain({
      chainId: "aptos", targets: [moveTarget(APTOS_ADDRESS)], scoringClockSec: NON_EVM_CLOCK, chainRpcs: new Map(),
    }, { fetchMoveFungibleAssetSupply: async () => ({ ...observation, ledgerTimestampSec }) });

    expect(measured(await read(NON_EVM_CLOCK)).rows.size).toBe(1);
    expect(measured(await read(NON_EVM_CLOCK - SUPPLY.observationMaxAgeSec)).rows.size).toBe(1);
    expect(measured(await read(NON_EVM_CLOCK - SUPPLY.observationMaxAgeSec - 1)).rejected.get(`aptos:${APTOS_ADDRESS}`))
      .toBe("observation-stale");
    expect(measured(await read(NON_EVM_CLOCK + 1)).rejected.get(`aptos:${APTOS_ADDRESS}`)).toBe("future-dated-pin");
  });

  it("rejects a missing pin, an unreviewed unit basis or an unrepresentable quantity", async () => {
    const read = async (value: MoveFungibleAssetSupplyObservation | null) =>
      measured(await observeDeploymentSupplyCensusNonEvmChain({
        chainId: "aptos", targets: [moveTarget(APTOS_ADDRESS)], scoringClockSec: NON_EVM_CLOCK, chainRpcs: new Map(),
      }, { fetchMoveFungibleAssetSupply: async () => value }));
    const key = `aptos:${APTOS_ADDRESS}`;

    const unavailable = await read(null);
    expect(unavailable.rows.size).toBe(0);
    expect(unavailable.rejected.get(key)).toBe("read-unavailable");

    expect((await read({ ...observation, ledgerTimestampSec: undefined })).rejected.get(key))
      .toBe("missing-block-pin");
    expect((await read({ ...observation, ledgerVersion: "" })).rejected.get(key)).toBe("missing-block-pin");
    expect((await read({ ...observation, decimals: 8 })).rejected.get(key)).toBe("route-unreviewed");
    expect((await read({ ...observation, rawSupply: -1n })).rejected.get(key)).toBe("read-unavailable");
  });
});

describe("census pin admission helpers", () => {
  it("bounds pin age at the policy window", () => {
    expect(deploymentSupplyCensusPinAgeIssue(NON_EVM_CLOCK, { blockTimeSec: NON_EVM_CLOCK })).toBeNull();
    expect(deploymentSupplyCensusPinAgeIssue(NON_EVM_CLOCK, { blockTimeSec: NON_EVM_CLOCK - SUPPLY.observationMaxAgeSec }))
      .toBeNull();
    expect(deploymentSupplyCensusPinAgeIssue(NON_EVM_CLOCK, { blockTimeSec: NON_EVM_CLOCK - SUPPLY.observationMaxAgeSec - 1 }))
      .toBe("observation-stale");
    expect(deploymentSupplyCensusPinAgeIssue(NON_EVM_CLOCK, { blockTimeSec: NON_EVM_CLOCK + 1 })).toBe("future-dated-pin");
  });

  it("bounds cross-chain skew at the policy window", () => {
    const newest = NON_EVM_CLOCK - 60;
    expect(deploymentSupplyCensusPinSkewIssue([])).toBeNull();
    expect(deploymentSupplyCensusPinSkewIssue([{ blockTimeSec: newest }])).toBeNull();
    expect(deploymentSupplyCensusPinSkewIssue([
      { blockTimeSec: newest },
      { blockTimeSec: newest - SUPPLY.observationMaxSkewSec },
    ])).toBeNull();
    expect(deploymentSupplyCensusPinSkewIssue([
      { blockTimeSec: newest },
      { blockTimeSec: newest - SUPPLY.observationMaxSkewSec - 1 },
    ])).toBe("cross-chain-skew");
  });
});

const LANE_CLOCK = 1_793_355_466;

function source(projection: boolean) {
  return {
    schemaVersion: 1 as const,
    kind: "safety-score-v9-supply-attribution-source" as const,
    baseInputGenerationId: `report-cards-input:v1:${"a".repeat(64)}`,
    sourceGeneration: "fixture-source",
    registryFingerprint: "b".repeat(64),
    clockSec: LANE_CLOCK,
    activeAssetIds: ["witry-brix"],
    aggregateCirculatingById: {},
    chainCirculatingById: {},
    navPriceById: {},
    ...(projection ? {
      censusProjection: {
        activeAssetIds: [] as string[],
        aggregateCirculatingById: {},
        chainCirculatingById: {},
        navPriceById: {},
        pegReferenceById: {},
      },
    } : {}),
  };
}

describe("deployment supply census lane", () => {
  it("skips by name when the prepared source carries no census projection", async () => {
    const carry: { value: null } = { value: null };
    const outcome = await runDeploymentSupplyCensusShadow({
      db: {} as D1Database,
      fixedInput: source(false) as never,
      chainRpcs: new Map([["ethereum", {
        chainId: "ethereum", chainName: "Ethereum", type: "evm" as const, endpoints: [], explorerUrl: "",
      }]]),
      executionWindow: { slotStartedAtSec: LANE_CLOCK, deadlineMs: Date.now() + 120_000, minimumRemainingMs: 60_000 },
      carry,
    });
    // The attribution allowlist is never a census population: the lane reports
    // the missing population data instead of an empty cohort.
    expect(outcome).toMatchObject({
      status: "skipped",
      reason: "deployment-supply-census-projection-missing",
      cohortAssetIds: [],
      estimatedRequests: 0,
    });
    expect(carry.value).toBeNull();
  });
});
