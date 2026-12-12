import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { DexMeasuredExecutionTargetSchema } from "@shared/types/measured-execution";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import type {
  DexLiquidityPoolState as PoolState,
  DexLiquidityScoringSourceState as SourceState,
} from "../scoring-stage-contract";
import { initSourcePoolGraph } from "../pool-helpers";
import {
  MissingDexLiquidityScoringStageError as MissingStageError,
  DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES as MAX_CHUNK_BYTES,
  DEX_LIQUIDITY_SCORING_STAGE_WRITE_BATCH_SIZE as WRITE_BATCH_SIZE,
  decodeDexLiquidityScoringStageChunks as decode,
  encodeDexLiquidityScoringStageChunks as encodeChunks,
  loadDexLiquidityScoringStage as loadStage,
  loadDexLiquidityScoringStageWhenReady as waitForStage,
  persistDexLiquidityScoringStage as persistStage,
  probeDexLiquidityScoringStageSlot as probeStage,
  pruneScoringStages,
  type DexLiquidityScoringStageChunk as StageChunk,
  type DexLiquidityScoringStageInput as StageInput,
} from "../scoring-stage";
import type { SourcePoolGraph, PoolEntry } from "../types";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import archivedSolidly from "./fixtures/solidly-v2-2026-10-05-archive.json";
import * as measuredExecutionJoin from "../../measured-execution/join";
import { computeStablecoinScores } from "../scoring";
import { selectStillFreshDexRouteSetHold } from "../persistence";
import { mergeUniV3CandidateSnapshot } from "../univ3-candidate-snapshot";
import { buildUniV3MeasuredExecutionTarget, type UniV3ExecutionCandidate } from "../../measured-execution/inventory";
import { materializeEvmQuotePoint } from "../../measured-execution/evm-quote-plan";
import { encodeQuoterV2ExactInputSingle } from "../../measured-execution/quoter-v2";
import { decideDexLiquiditySourceSlot, dexLiquidityStageSourceSlotForConsumerSlot } from "../lifecycle/source-slot";
import { makeV3Target } from "../../measured-execution/__tests__/measured-execution.test-support";
import { makeDexRouteHoldFixture } from "../../__tests__/dex-liquidity-persistence.test-support";

const openDatabases: ReturnType<typeof createLatestSchemaSqlite>["sqlite"][] = [];
const textEncoder = new TextEncoder();

function openDatabase() {
  const harness = createLatestSchemaSqlite();
  openDatabases.push(harness.sqlite);
  return harness;
}

function persistAt(db: D1Database, slot: number, pools = 20, overrides: Partial<StageInput> = {}) {
  return persistStage(db, {
    sourceSlotStartedAt: slot, syncStartSec: slot + 10,
    sourceState: sourceState(), poolState: poolState(pools), ...overrides,
  });
}

function loadAt(db: D1Database, slot: number, nowSec = slot + 6 * 60) {
  return loadStage(db, { nowSec, expectedSourceSlotStartedAt: slot });
}

function setStageState(sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"], id: string, state: string) {
  sqlite.prepare("UPDATE dex_liquidity_scoring_stages SET state = ? WHERE generation_id = ?").run(state, id);
}

function encode(source: SourceState, pool: PoolState, maxBytes?: number, consume?: boolean) {
  return [...encodeChunks(source, pool, maxBytes, consume)];
}

function injectAmbiguousScoringStageCommits(db: D1Database): {
  db: D1Database;
  ambiguousChunkCommits: () => number;
  ambiguousFinalizationCommits: () => number;
  chunkRunBindings: () => unknown[][];
} {
  const underlyingByStatement = new WeakMap<object, D1PreparedStatement>();
  const bindingsByStatement = new WeakMap<object, unknown[]>();
  const sqlByStatement = new WeakMap<object, string>();
  const chunkRunBindings: unknown[][] = [];
  let ambiguousChunkCommitCount = 0;
  let ambiguousFinalizationCommitCount = 0;

  const wrapStatement = (
    statement: D1PreparedStatement,
    sql: string,
    bindings: unknown[] = [],
  ): D1PreparedStatement => {
    const wrapped = {
      bind: (...args: unknown[]) => wrapStatement(statement.bind(...args), sql, args),
      all: <T>() => statement.all<T>(),
      first: <T>() => statement.first<T>(),
      run: async <T>() => {
        const result = await statement.run<T>();
        if (sql.includes("INSERT INTO dex_liquidity_scoring_stage_chunks")) {
          chunkRunBindings.push([...(bindingsByStatement.get(wrapped as object) ?? [])]);
          if (ambiguousChunkCommitCount === 0) {
            ambiguousChunkCommitCount++;
            throw new Error("D1 DB is overloaded after committed scoring-stage chunk write");
          }
        }
        if (
          ambiguousFinalizationCommitCount === 0
          && sql.includes("UPDATE dex_liquidity_scoring_stages")
          && sql.includes("SET state = 'ready'")
        ) {
          ambiguousFinalizationCommitCount++;
          throw new Error("D1 DB is overloaded after committed scoring-stage finalization");
        }
        return result;
      },
    } as unknown as D1PreparedStatement;
    underlyingByStatement.set(wrapped as object, statement);
    bindingsByStatement.set(wrapped as object, bindings);
    sqlByStatement.set(wrapped as object, sql);
    return wrapped;
  };

  const injectedDb = makeNoopD1({
    prepare: (sql: string) => wrapStatement(db.prepare(sql), sql),
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
      const result = await db.batch<T>(
        statements.map((statement) => underlyingByStatement.get(statement as object) ?? statement),
      );
      const chunks = statements.filter((statement) =>
        sqlByStatement.get(statement as object)?.includes("INSERT INTO dex_liquidity_scoring_stage_chunks"),
      );
      for (const statement of chunks) {
        chunkRunBindings.push([...(bindingsByStatement.get(statement as object) ?? [])]);
      }
      if (chunks.length > 0 && ambiguousChunkCommitCount === 0) {
        ambiguousChunkCommitCount++;
        throw new Error("D1 DB is overloaded after committed scoring-stage chunk batch");
      }
      return result;
    },
  });

  return {
    db: injectedDb,
    ambiguousChunkCommits: () => ambiguousChunkCommitCount,
    ambiguousFinalizationCommits: () => ambiguousFinalizationCommitCount,
    chunkRunBindings: () => chunkRunBindings,
  };
}

function makePool(index: number): PoolEntry {
  const source = index < 3_565
    ? "dl"
    : index < 3_565 + 1_486
      ? "direct_api"
      : "cg_onchain";
  return {
    poolId: `ethereum:0x${index.toString(16).padStart(40, "0")}`,
    project: `protocol-${index % 19}`,
    chain: index % 2 === 0 ? "Ethereum" : "Base",
    tvlUsd: 50_000 + index,
    symbol: `USD${index % 17}-PAIR${index % 23}`,
    volumeUsd1d: 5_000 + index,
    volumeUsd7d: 35_000 + index,
    poolType: index % 3 === 0 ? "stable" : "volatile",
    source,
    ...(source === "cg_onchain"
      ? {
          volumeReading: {
            volume24hUsd: index % 5 === 0 ? 0 : 5_000 + index,
            volume7dUsd: null,
            observedAtSec: 1_000,
            ...(index % 5 === 0 ? { deadPoolSignature: true as const } : {}),
          },
        }
      : {}),
    price: 1 + (index % 7) / 100_000,
    extra: {
      qualityAdjustedTvl: 45_000 + index,
      measuredExecutionDiagnostic: {
        adapterProfileId: "production-shape-fixture",
        targetId: `target-${index}`,
        detail: `ordered-production-shape-${index}-${"x".repeat(240)}`,
      },
    },
  };
}

function populateMetric(metric: SourcePoolGraph, pools: PoolEntry[]): SourcePoolGraph {
  return { ...metric, pools };
}

function sourceState(): SourceState {
  return {
    validationReferences: {
      rates: { peggedEUR: 1.15 },
      type: "fresh",
      updatedAt: 1_000,
      updatedAtByPeg: { peggedEUR: 1_000 },
      typeByPeg: { peggedEUR: "fresh" },
      sourceModeByPeg: { peggedEUR: "cached" },
      sourceCadenceByPeg: { peggedEUR: "business-daily" },
      sourceDateByPeg: { peggedEUR: "1970-01-01" },
      maxAgeSec: 21_600,
    },
    stablecoinPriceById: new Map([
      ["major", 1.0001],
      ["minor", 0.9998],
    ]),
    primaryPriceById: new Map([["major", 1.0001], ["minor", 0.9998], ["soft-only", 0.92]]),
    stablecoinMcapById: new Map([
      ["major", 100_000_000_000],
      ["minor", 5_000_000],
    ]),
    protocolTvlCaps: new Map([
      ["curve", 25_000_000_000],
      ["uniswap", 15_000_000_000],
    ]),
    priceObservations: new Map([
      ["major", [{ price: 1.0001, tvl: 2_000_000, chain: "Ethereum", protocol: "curve" }]],
      ["minor", []],
    ]),
    dlYieldsAvailable: true,
    dlProtocolsAvailable: true,
    primaryRawPoolCount: 12_345,
    failedSources: [],
    criticalSourceFailures: [],
    fallbackSignals: ["fixture-fallback"],
    directApiSourceSummary: {
      circuitEvents: [],
      sourceWarnings: ["fixture warning"],
      pagination: [],
    },
  };
}

function poolState(totalPools = 7_402): PoolState {
  const pools = Array.from({ length: totalPools }, (_, index) => makePool(index));
  const majorCount = Math.min(6_181, totalPools);
  const metrics = new Map<string, SourcePoolGraph>([
    ["major", populateMetric(initSourcePoolGraph("major", "MAJOR"), pools.slice(0, majorCount))],
    ["minor", populateMetric(initSourcePoolGraph("minor", "MINOR"), pools.slice(majorCount))],
  ]);
  return {
    registryEvaluatedAtSec: 1_087,
    graphApiKeyConfigured: true,
    targetEnrichment: [{ adapterProfileId: "uniswap-v3-quoter-v2", chain: "ethereum", candidates: 128, attempted: 100, enriched: 90, dropReasons: { "enrichment-cap": 28, "descriptor-builder-unresolved": 10 } }],
    fallback: {
      weakCoverageCoinsBeforeFallback: 7,
    },
    metrics,
    poolRejections: [],
    pancakeMeasuredExecutionTargets: new Map(),
    slipstreamMeasuredExecutionTargets: new Map(),
    stagedMergedCount: 12,
    stagedSkippedCount: 3,
    stagedSkippedByExactIdentityCount: 1,
    stagedSkippedByUniqueDerivedIdentityCount: 1,
    stagedSkippedByOptionalWildcardIdentityCount: 0,
    stagedSkippedByAuthoritativeProtocolCount: 1,
    stagedSkipDimensions: [
      {
        reason: "duplicate_exact_identity",
        protocol: "curve",
        chain: "ethereum",
        count: 1,
      },
    ],
    directApiIntegration: {
      directApiDedupSkippedByAddress: 2,
      directApiDedupSkippedByDerivedIdentity: 1,
      directApiDedupSkippedByOptionalWildcardIdentity: 0,
      directApiSkippedUntracked: 4,
      directApiSkippedInvalidUnits: 0,
      directApiSkippedBelowTvlThreshold: 5,
      directApiSkippedAboveTvlSanityCap: 0,
      acceptedByProtocolChain: { "fluid:ethereum": 12 },
      excludedByReason: { "below-tvl-threshold": 5 },
    },
  };
}

function populateMeasuredTargets(state: PoolState): void {
  const evmTarget = (lane: "pancake" | "slipstream", index: number) =>
    DexMeasuredExecutionTargetSchema.parse({
      schemaVersion: "dex-measured-target-v1",
      targetId: `fixture-${lane}-target`,
      stablecoinId: "major",
      adapterProfileId: `fixture-${lane}-v1`,
      protocol: lane,
      chain: "ethereum",
      poolId: `0x${index.toString(16).padStart(40, "0")}`,
      tokenIn: {
        address: "0x0000000000000000000000000000000000000001",
        symbol: "MAJOR",
        decimals: 18,
        referencePriceUsd: 1.0001,
        trackedAssetId: "major",
      },
      tokenOut: {
        address: "0x0000000000000000000000000000000000000002",
        symbol: "USDC",
        decimals: 6,
        referencePriceUsd: 1,
      },
      retainedTvlUsd: 1_000_000 + index,
      retainedPoolPriceUsd: 1.0001,
      capturedAt: 1_000,
    });

  const pancake = evmTarget("pancake", 1);
  const slipstream = evmTarget("slipstream", 3);

  state.pancakeMeasuredExecutionTargets.set(pancake.targetId, pancake);
  state.slipstreamMeasuredExecutionTargets.set(slipstream.targetId, slipstream);
}

function withPayload(payload: string): StageChunk {
  return {
    payload,
    payloadBytes: textEncoder.encode(payload).byteLength,
    recordCount: payload.split("\n").length,
  };
}

afterEach(() => {
  for (const sqlite of openDatabases.splice(0)) sqlite.close();
});

describe("DEX liquidity scoring stage", () => {
  it("passes the scoring assessment clock independently of the measured publication ceiling", async () => {
    const { db } = openDatabase();
    const loadEvidence = vi.spyOn(measuredExecutionJoin, "loadDexMeasuredExecutionJoinEvidence").mockResolvedValue(null);
    const signal = new AbortController().signal;
    try {
      await computeStablecoinScores(
        db, new Map(), new Map(), new Map(), 20_999.75,
        new Map(), signal, new Map(), "none", 1_000,
      );
      expect(loadEvidence).toHaveBeenCalledWith(db, 20_999, signal, {
        publishedAtCeilingSec: 20_999,
        getClosedSessionStartSec: expect.any(Function),
      });
    } finally {
      loadEvidence.mockRestore();
    }
  });

  it("vetoes carry on revert or drift", async () => {
    const { db } = openDatabase(), at = Date.parse("2026-11-14T01:00:00Z") / 1000, eur = "eurc-circle", pr = "pool-revert", mm = "token-reference-price-mismatch";
    const mk = { stablecoinId: eur, priceUsd: 1, observedAtSec: at - 60, source: "coinbase+coingecko", observedAtMode: "upstream" as const };
    const t = makeV3Target({ stablecoinId: eur, capturedAt: at, tokenIn: { ...makeV3Target().tokenIn, trackedAssetId: eur } }), adm = { ...t, tokenIn: { ...t.tokenIn, marketMark: mk } };
    const { candidate: cand, observation: obs, coverage } = makeDexRouteHoldFixture();
    cand.exitRouteObservations = [obs("thin", 1e3, at)];
    const prev = JSON.stringify({ exitRouteAdmissionPolicyVersion: 1, exitRouteObservationCoverage: coverage, exitRouteObservations: [{ ...obs("v3", 24.6e6, at - 600), evidenceKind: "measured-executable-depth", scope: { kind: "chain-contract", chain: "ethereum", protocol: "uniswap-v3", contractOrPoolId: t.poolId.slice(9) } }] });
    const hold = (m: Map<string, string>) => { let d = ""; return [selectStillFreshDexRouteSetHold(cand, prev, at, (x) => { d = x; }, { stablecoinId: eur, rejectedAssetIds: new Set(), poolReasons: m }), d] as const; };
    expect(hold(new Map())[1]).toBe("held");
    const qm = { quoteGenerationId: "q", targetGenerationId: "tg" };
    for (const [x, inG, st, p, want, inv] of [
      [t, 1, "failed", 0, pr, 0], [t, 1, "measured", 1.08, mm, 0], [adm, 1, "failed", 1, pr, 1],
      [t, 0, "failed", 1, pr, 0], [t, 0, "measured", 1.08, mm, 0], [t, 0, "hist", 1, pr, 0],
    ] as const) {
      const g = initSourcePoolGraph(eur, "EURC"), evData = st === "hist"
        ? { byTargetId: new Map(), historicalDeterministicFailuresByStablecoin: new Map([[eur, new Map([[x.poolId, pr]])]]) }
        : { byTargetId: new Map([[x.targetId, { quotedTarget: x, status: st, failureReason: st === "failed" ? pr : null, latestFailureReason: null, profile: null, ...qm, resolution: "latest" as const }]]) };
      if (inG) g.pools.push({ poolId: x.poolId, project: "uniswap-v3", chain: "ethereum", tvlUsd: 1e6, symbol: "E-U", volumeUsd1d: 1e5, poolType: "uniswap-v3", source: "dl", price: 1, extra: { measuredExecutionTarget: x } });
      const spy = vi.spyOn(measuredExecutionJoin, "loadDexMeasuredExecutionJoinEvidence").mockResolvedValue({ ...qm, publishedAt: at, ...evData });
      try {
        const r = await computeStablecoinScores(db, new Map([[eur, g]]), new Map(), new Map(), at, new Map(), undefined, new Map(), "active", at, new Set(), p ? new Map([[eur, { ...mk, priceUsd: p }]]) : new Map());
        const ev = r.diagnostics.routeRemovalEvidence.get(eur)!, ur = (r.scores.get(eur) as typeof cand).exitRouteObservationCoverage?.unsupportedReasons;
        expect([r.measuredTargetInventory.active.length, ev.poolReasons.get(x.poolId), ...hold(ev.poolReasons), inG && !inv ? ur?.[want] : 1]).toEqual([inv, want, null, want, 1]);
      } finally { spy.mockRestore(); }
    }
  });

  it.each(archivedSolidly)("retains original state/reference clocks while retiring stored $poolId augmentation", (fixture) => {
    const pool = poolState(1);
    const entry = pool.metrics.get("major")!.pools[0]!;
    const rawModel = {
      source: "solidly-v2", invariant: fixture.state.stable ? "solidly-stable" : "constant-product",
      trackedTokenIndex: 0, feeRate: Number(fixture.state.fee) / (fixture.state.variant === "shadow" ? 1_000_000 : 10_000),
      tokens: [fixture.token0, fixture.token1].map((address, index) => ({
        address, symbol: index === 0 ? "INPUT" : "OUTPUT", decimals: index === 0 ? fixture.state.decimals0 : fixture.state.decimals1,
        balance: Number(index === 0 ? fixture.state.reserve0 : fixture.state.reserve1) / 10 ** (index === 0 ? fixture.state.decimals0 : fixture.state.decimals1),
        referencePriceUsd: 1, referencePriceSource: "tracked-market", referencePriceSourceId: "coingecko",
        referencePriceObservedAt: 940, trackedAssetId: index === 0 ? "major" : "minor",
      })),
      solidlyState: { ...fixture.state, fee: Number(fixture.state.fee), blockNumber: fixture.blockNumber,
        blockHash: fixture.blockHash, blockTimestamp: 1000, sourceGenerationId: "historical-solidly-generation",
        poolAddress: fixture.poolId.split(":")[1]!, factoryAddress: fixture.factory, verifiedQuoteCount: 4,
        quoteChecks: fixture.points.filter((point) => point.tokenInIndex === 0).map((point) => ({
          tokenInIndex: 0, amountIn: point.amountIn, amountOut: point.amountOut!,
        })),
      },
    };
    // Replay a stored pre-retirement wire shape, not a new producer model.
    entry.extra = JSON.parse(JSON.stringify({ ammExecutionModel: rawModel }));
    const decoded = decode(encode(sourceState(), pool));
    const decodedEntry = decoded.poolState.metrics.get("major")!.pools[0]!;
    expect(decodedEntry.tvlUsd).toBe(entry.tvlUsd);
    const model = decodedEntry.extra!.ammExecutionModel!;
    expect(model.tokens[0]!.referencePriceObservedAt).toBe(940);
    if (fixture.state.variant === "shadow" || !fixture.state.stable) {
      expect(model.source).toBe("retired-solidly-v2");
      if (model.source !== "retired-solidly-v2") throw new Error("Stored retired augmentation must be unavailable");
      expect(model.unavailableReason).toBe("retired-solidly-variant");
      expect(model.retiredSolidlyState).toMatchObject({ blockTimestamp: 1000, blockHash: fixture.blockHash, sourceGenerationId: "historical-solidly-generation" });
    } else {
      expect(model.source).toBe("solidly-v2");
      expect(model.solidlyState).toMatchObject({ blockTimestamp: 1000, blockHash: fixture.blockHash, sourceGenerationId: "historical-solidly-generation" });
    }
  });

  it("preserves carried identity and independent output valuation through the source-stage handoff", () => {
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const eurc = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c";
    const candidates = new Map<string, UniV3ExecutionCandidate[]>();
    mergeUniV3CandidateSnapshot(candidates, [{
      chain: "ethereum", poolAddress: "0x95dbb3c7546f22bce375900abfdd64a4e5bd73d6",
      feePips: 500, tvlUsd: 5_000_000, token0Price: 1.25, token1Price: 1 / 1.25,
      tokens: [{ address: usdc, symbol: "USDC", decimals: 6 }, { address: eurc, symbol: "EURC", decimals: 6 }],
    }]);
    const candidate = [...candidates.values()][0]![0]!;
    const input = {
      stablecoinId: "usdc-circle", candidate,
      chainAddressToId: new Map([[`ethereum:${usdc}`, "usdc-circle"], [`ethereum:${eurc}`, "eurc-circle"]]),
      stablecoinPriceById: new Map([["usdc-circle", 1]]),
      retainedTvlUsd: 4_000_000, capturedAt: Date.parse("2026-11-16T13:00:00Z") / 1000,
    };
    expect(buildUniV3MeasuredExecutionTarget(input)).toBeNull();
    input.stablecoinPriceById.set("eurc-circle", 1.08);
    const target = buildUniV3MeasuredExecutionTarget(input)!;
    expect(target).toMatchObject({ carriedFromSnapshot: true, tokenOut: { referencePriceUsd: 1.08 } });
    const pool = poolState(1);
    pool.metrics.get("major")!.pools[0]!.extra = { measuredExecutionTarget: target };
    const decoded = decode(
      encode(sourceState(), pool),
    );
    const staged = DexMeasuredExecutionTargetSchema.parse(
      decoded.poolState.metrics.get("major")!.pools[0]!.extra!.measuredExecutionTarget,
    );
    expect(staged.carriedFromSnapshot).toBe(true);
    expect(staged.tokenOut.referencePriceUsd).toBe(1.08);
    // The real QuoterV2 plan's USD materializer values raw EURC output using
    // the independently admitted reference, never the stored candidate spot.
    const point = materializeEvmQuotePoint({
      amountInRaw: 1_080_000_000n, amountOutRaw: 1_000_000_000n,
      callData: encodeQuoterV2ExactInputSingle(staged, 1_080_000_000n), returnData: "0x",
      tokenIn: staged.tokenIn, tokenOut: staged.tokenOut, adapterMetadata: {},
    });
    expect(point).toMatchObject({ inputUsd: 1_080, outputUsd: 1_080, costBps: 0 });
  });

  it("round-trips the production-shaped 7,402-pool graph in bounded ordered chunks", () => {
    const source = sourceState();
    const pool = poolState();
    pool.priceRefresh = {
      sourceStartedAtSec: 1, freshnessBudgetSec: 4500,
      demand: { networks: [], pools: 0, requests: 0, unsupportedAttributions: 0, observedThisRun: 0 },
      requests: 0, tradeRequests: 0, breakerWrites: 0, refreshed: 0, unchangedByReason: { "not-returned": 1 },
      elapsedMs: 0, stopReason: "completed", byCoin: {}, byCoinOmitted: 0,
      batchFailures: {}, batchSplits: 0, failures: [], failuresOmitted: 0,
    };
    const opaquePool = pool.metrics.get("major")!.pools[0]!;
    opaquePool.poolId = "ethereum:defillama:10000000-0000-4000-8000-000000000000";
    opaquePool.candidateFingerprint = "fp:ethereum:uniswap-v3:token-a:token-b";
    const chunks = encode(source, pool);
    const metricHeaders = chunks.flatMap((chunk) => chunk.payload.split("\n").map((line) => JSON.parse(line)))
      .filter((record) => record.kind === "metric");
    expect(metricHeaders.map((record) => Object.keys(record.metric))).toEqual([
      ["stablecoinId", "symbol"], ["stablecoinId", "symbol"],
    ]);

    expect(chunks.length).toBeGreaterThan(10);
    expect(chunks.every((chunk) => chunk.payloadBytes <= MAX_CHUNK_BYTES))
      .toBe(true);
    expect(chunks.every((chunk) => textEncoder.encode(chunk.payload).byteLength === chunk.payloadBytes))
      .toBe(true);

    const decoded = decode(chunks);
    expect([...decoded.sourceState.stablecoinPriceById]).toEqual([...source.stablecoinPriceById]);
    expect(decoded.sourceState.primaryPriceById).toEqual(source.primaryPriceById);
    expect(decoded.sourceState.stablecoinPriceById.has("soft-only")).toBe(false);
    expect([...decoded.sourceState.stablecoinMcapById]).toEqual([...source.stablecoinMcapById]);
    expect([...decoded.sourceState.protocolTvlCaps]).toEqual([...source.protocolTvlCaps]);
    expect([...decoded.sourceState.priceObservations]).toEqual([...source.priceObservations]);
    expect([...decoded.poolState.metrics.keys()]).toEqual(["major", "minor"]);
    expect(decoded.poolState.targetEnrichment).toEqual(pool.targetEnrichment);
    expect(decoded.poolState.priceRefresh).toEqual(pool.priceRefresh);
    expect(decoded.poolState.graphApiKeyConfigured).toBe(true);

    const originalMajor = pool.metrics.get("major")!;
    const decodedMajor = decoded.poolState.metrics.get("major")!;
    expect(decodedMajor.pools).toHaveLength(6_181);
    expect(decodedMajor.pools.every((entry, index) => entry.poolId === originalMajor.pools[index]?.poolId))
      .toBe(true);
    expect(decodedMajor.pools[0]?.candidateFingerprint).toBe(opaquePool.candidateFingerprint);
    expect(Object.keys(decodedMajor)).toEqual(["stablecoinId", "symbol", "pools"]);
    expectTypeOf<SourcePoolGraph>().toEqualTypeOf<{ stablecoinId: string; symbol: string; pools: PoolEntry[] }>();

    const decodedPools = [...decoded.poolState.metrics.values()].flatMap((metric) => metric.pools);
    expect(decodedPools).toHaveLength(7_402);
    expect(decodedPools.filter((entry) => entry.source === "dl")).toHaveLength(3_565);
    expect(decodedPools.filter((entry) => entry.source === "direct_api")).toHaveLength(1_486);
    expect(decodedPools.filter((entry) => entry.source === "cg_onchain")).toHaveLength(2_351);
    // The consumer scores the dead-pool floor from signatures the staged merge wrote.
    const signedIds = (pools: readonly PoolEntry[]) =>
      pools.filter((entry) => entry.volumeReading?.deadPoolSignature === true).map((entry) => entry.poolId);
    const originalPools = [...pool.metrics.values()].flatMap((metric) => metric.pools);
    expect(signedIds(decodedPools)).toHaveLength(470);
    expect(signedIds(decodedPools)).toEqual(signedIds(originalPools));
  });

  it("preserves multibyte records across a partial encodeInto boundary and enforces exact byte caps", () => {
    const source = sourceState();
    source.stablecoinMcapById = new Map([["boundary-😀-asset", 123]]);
    const pool = poolState(3);
    const wideChunks = encode(source, pool, MAX_CHUNK_BYTES);
    const lines = wideChunks.flatMap((chunk) => chunk.payload.split("\n"));
    const header = lines[0]!;
    const unicodeLine = lines.find((line) => line.includes("😀"))!;
    const unicodeIndex = unicodeLine.indexOf("😀");
    const boundaryBytes =
      textEncoder.encode(header).byteLength
      + 1
      + textEncoder.encode(unicodeLine.slice(0, unicodeIndex)).byteLength
      + 1;

    expect(boundaryBytes).toBeGreaterThan(textEncoder.encode(unicodeLine).byteLength);
    const boundaryChunks = encode(source, pool, boundaryBytes);
    expect(boundaryChunks[0]?.payload).toBe(header);
    expect(boundaryChunks.every((chunk) => chunk.payloadBytes <= boundaryBytes)).toBe(true);
    expect(
      decode(boundaryChunks).sourceState.stablecoinMcapById.get(
        "boundary-😀-asset",
      ),
    ).toBe(123);

    const maxRecordBytes = Math.max(...lines.map((line) => textEncoder.encode(line).byteLength));
    expect(() => encode(source, pool, maxRecordBytes)).not.toThrow();
    expect(() => encode(source, pool, maxRecordBytes - 1)).toThrow(`record exceeds ${maxRecordBytes - 1} bytes`);
  });

  it("can release the source graph incrementally while producing the same payload", () => {
    const retainedSource = sourceState();
    const retainedPool = poolState(40);
    const consumingSource = sourceState();
    const consumingPool = poolState(40);
    populateMeasuredTargets(retainedPool);
    populateMeasuredTargets(consumingPool);

    const retained = encode(retainedSource, retainedPool);
    const consumed = encode(consumingSource, consumingPool, MAX_CHUNK_BYTES, true);

    expect(consumed).toEqual(retained);
    const decoded = decode(consumed);
    expect([...decoded.poolState.pancakeMeasuredExecutionTargets]).toEqual(
      [...retainedPool.pancakeMeasuredExecutionTargets],
    );
    expect([...decoded.poolState.slipstreamMeasuredExecutionTargets]).toEqual(
      [...retainedPool.slipstreamMeasuredExecutionTargets],
    );
    const records = consumed
      .flatMap((chunk) => chunk.payload.split("\n"))
      .map((line) => JSON.parse(line) as { kind: string });
    expect(records.findIndex((record) => record.kind === "target")).toBeGreaterThan(0);
    expect(records.findIndex((record) => record.kind === "target")).toBeLessThan(
      records.findIndex((record) => record.kind === "metric"),
    );
    expect(consumingSource.stablecoinPriceById.size).toBe(0);
    expect(consumingSource.primaryPriceById?.size).toBe(0);
    expect(consumingSource.stablecoinMcapById.size).toBe(0);
    expect(consumingSource.protocolTvlCaps.size).toBe(0);
    expect(consumingSource.priceObservations.size).toBe(0);
    expect(consumingPool.metrics.size).toBe(0);
    expect(consumingPool.pancakeMeasuredExecutionTargets.size).toBe(0);
    expect(consumingPool.slipstreamMeasuredExecutionTargets.size).toBe(0);
  });

  it("persists bounded single-row chunks and loads only the exact preferred slot", async () => {
    const harness = openDatabase();
    const source = sourceState();
    const pool = poolState(40);
    const expectedMajorPoolIds = pool.metrics.get("major")?.pools.map((entry) => entry.poolId);
    const sourceSlotStartedAt = 10_000;
    const previousSlotStartedAt = sourceSlotStartedAt - 30 * 60;
    const onChunkBatchPersisted = vi.fn(async (_progress: {
      chunkCount: number;
      recordCount: number;
      payloadBytes: number;
    }) => {});

    const previous = await persistAt(harness.db, previousSlotStartedAt, 40);
    const stored = await persistAt(harness.db, sourceSlotStartedAt, 40, {
      sourceState: source, poolState: pool, onChunkBatchPersisted,
    });
    expect(stored.chunkCount).toBeGreaterThan(0);
    expect(onChunkBatchPersisted).toHaveBeenLastCalledWith({
      chunkCount: stored.chunkCount,
      recordCount: stored.recordCount,
      payloadBytes: stored.payloadBytes,
    });
    let previousProgress = { chunkCount: 0, recordCount: 0, payloadBytes: 0 };
    for (const [progress] of onChunkBatchPersisted.mock.calls) {
      for (const key of ["chunkCount", "recordCount", "payloadBytes"] as const) {
        expect(progress[key]).toBeGreaterThan(previousProgress[key]);
        expect(progress[key]).toBeLessThanOrEqual(stored[key]);
      }
      previousProgress = progress;
    }

    const loaded = await loadAt(harness.db, sourceSlotStartedAt);
    expect(loaded.generationId).toBe(stored.generationId);
    expect(loaded.syncStartSec).toBe(sourceSlotStartedAt + 10);
    expect(loaded.sourceState.validationReferences).toMatchObject({
      updatedAtByPeg: { peggedEUR: 1_000 },
      sourceModeByPeg: { peggedEUR: "cached" },
      sourceCadenceByPeg: { peggedEUR: "business-daily" },
      sourceDateByPeg: { peggedEUR: "1970-01-01" },
      maxAgeSec: 21_600,
    });
    expect(loaded.poolState.metrics.get("major")?.pools.map((entry) => entry.poolId)).toEqual(
      expectedMajorPoolIds,
    );

    setStageState(harness.sqlite, stored.generationId, "consumed");
    const retried = await loadAt(harness.db, sourceSlotStartedAt);
    expect(retried.generationId).toBe(stored.generationId);
    expect(retried.sourceSlotStartedAt).toBe(sourceSlotStartedAt);

    await expect(loadAt(harness.db, sourceSlotStartedAt, sourceSlotStartedAt + 56 * 60)).rejects.toThrow("stale");

    setStageState(harness.sqlite, stored.generationId, "writing");
    await expect(loadAt(harness.db, sourceSlotStartedAt)).rejects.toBeInstanceOf(MissingStageError);
    expect(previous.generationId).not.toBe(stored.generationId);
  });

  it("batches bounded chunks without changing decoded output or generation totals", async () => {
    const harness = openDatabase();
    const widths: number[] = [];
    const db = makeNoopD1({
      prepare: harness.db.prepare.bind(harness.db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        widths.push(statements.length);
        return harness.db.batch<T>(statements);
      },
    });
    const expected = decode(encode(sourceState(), poolState(6_800)));
    const stored = await persistAt(db, 11_000, 6_800);
    // Count durable chunks using manifest totals; all write batches are bounded,
    // including the initial two-statement manifest transaction.
    expect(stored.chunkCount).toBeGreaterThan(WRITE_BATCH_SIZE);
    expect(widths.every((width) => width <= WRITE_BATCH_SIZE)).toBe(true);
    expect(widths.filter((width) => width === WRITE_BATCH_SIZE).length).toBe(
      Math.floor(stored.chunkCount / WRITE_BATCH_SIZE),
    );
    expect(widths.length).toBeLessThan(stored.chunkCount);
    const loaded = await loadAt(harness.db, 11_000);
    expect(loaded.sourceState).toEqual(expected.sourceState);
    expect(loaded.poolState).toEqual(expected.poolState);
    expect(stored.recordCount).toBe(expected.recordCount);
  });

  it("waits for the exact source slot to become ready without accepting an older stage", async () => {
    const harness = openDatabase();
    const sourceSlotStartedAt = 12_000;
    const previous = await persistAt(harness.db, sourceSlotStartedAt - 30 * 60);
    const stored = await persistAt(harness.db, sourceSlotStartedAt);
    setStageState(harness.sqlite, stored.generationId, "writing");
    const wait = vi.fn(async () => {
      setStageState(harness.sqlite, stored.generationId, "ready");
    });
    const observedNowMs = (sourceSlotStartedAt + 6 * 60) * 1_000;

    const loaded = await waitForStage(harness.db, {
      expectedSourceSlotStartedAt: sourceSlotStartedAt,
      readyDeadlineMs: observedNowMs + 90_000,
      nowMs: () => observedNowMs,
      wait,
    });

    expect(wait).toHaveBeenCalledTimes(1);
    expect(loaded.generationId).toBe(stored.generationId);
    expect(loaded.generationId).not.toBe(previous.generationId);
  });

  it("fails when the exact source slot is still absent at the readiness deadline", async () => {
    const harness = openDatabase();
    const sourceSlotStartedAt = 14_000;
    const deadlineMs = (sourceSlotStartedAt + 6 * 60) * 1_000;
    const wait = vi.fn(async () => {});

    await expect(waitForStage(harness.db, {
      expectedSourceSlotStartedAt: sourceSlotStartedAt,
      readyDeadlineMs: deadlineMs,
      nowMs: () => deadlineMs,
      wait,
    })).rejects.toBeInstanceOf(MissingStageError);
    expect(wait).not.toHaveBeenCalled();
  });

  it("recognizes a missing stage independently of its diagnostic wording", async () => {
    const error = new MissingStageError(15_000);
    error.message = "Source generation has not arrived";
    const db = makeNoopD1({
      prepare: () => ({ bind: () => ({ first: async () => { throw error; } }) }),
    });
    const onMissing = vi.fn(() => "stop" as const);
    await expect(waitForStage(db, {
      expectedSourceSlotStartedAt: 15_000,
      readyDeadlineMs: 16_000_000,
      nowMs: () => 15_000_000,
      onMissing,
    })).rejects.toBe(error);
    expect(onMissing).toHaveBeenCalledOnce();
  });

  it("lets a caller stop waiting on a missing stage instead of burning the deadline", async () => {
    const harness = openDatabase();
    const sourceSlotStartedAt = 15_000;
    const deadlineMs = (sourceSlotStartedAt + 6 * 60) * 1_000;
    const wait = vi.fn(async () => {});
    const onMissing = vi.fn(() => "stop" as const);

    await expect(waitForStage(harness.db, {
      expectedSourceSlotStartedAt: sourceSlotStartedAt,
      readyDeadlineMs: deadlineMs,
      nowMs: () => deadlineMs - 30_000,
      wait,
      onMissing,
    })).rejects.toBeInstanceOf(MissingStageError);
    expect(onMissing).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
  });

  it("keeps waiting while the caller reports the producer as live", async () => {
    const harness = openDatabase();
    const sourceSlotStartedAt = 15_500;
    const deadlineMs = (sourceSlotStartedAt + 6 * 60) * 1_000;
    const staged = await persistAt(harness.db, sourceSlotStartedAt);
    setStageState(harness.sqlite, staged.generationId, "writing");
    const onMissing = vi.fn(() => "wait" as const);
    const wait = vi.fn(async () => {
      setStageState(harness.sqlite, staged.generationId, "ready");
    });

    const loaded = await waitForStage(harness.db, {
      expectedSourceSlotStartedAt: sourceSlotStartedAt,
      readyDeadlineMs: deadlineMs,
      nowMs: () => deadlineMs - 30_000,
      wait,
      onMissing,
    });

    expect(loaded.generationId).toBe(staged.generationId);
    expect(onMissing).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledOnce();
  });

  it("probes run terminality for the exact source slot", async () => {
    const harness = openDatabase();
    const sourceSlotStartedAt = 16_000;

    const empty = await probeStage(harness.db, sourceSlotStartedAt);
    expect(empty).toEqual({
      manifestState: "missing",
      syncStartedAt: null,
      activeStageRun: false,
      lastStageRunStatus: null,
    });

    const stored = await persistAt(harness.db, sourceSlotStartedAt);
    const nowSec = Math.floor(Date.now() / 1000);
    harness.sqlite.prepare(
      `INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
       VALUES ('sync-dex-liquidity-stage', 'stage-owner', ?, ?, ?)`,
    ).run(nowSec + 60, nowSec, nowSec);
    harness.sqlite.prepare(
      `INSERT INTO cron_runs (job, started_at, duration_ms, status, slot_started_at)
       VALUES ('sync-dex-liquidity-stage', ?, 83_449, 'error', ?)`,
    ).run(sourceSlotStartedAt + 13, sourceSlotStartedAt);

    // A live lease keeps the slot non-terminal even though its last run errored.
    const liveProducer = await probeStage(harness.db, sourceSlotStartedAt);
    expect(liveProducer).toEqual({
      manifestState: "ready",
      syncStartedAt: sourceSlotStartedAt + 10,
      activeStageRun: true,
      lastStageRunStatus: "error",
    });

    harness.sqlite
      .prepare(`UPDATE cron_leases SET lease_until = ? WHERE job = 'sync-dex-liquidity-stage'`)
      .run(nowSec - 1);
    setStageState(harness.sqlite, stored.generationId, "failed");

    const terminal = await probeStage(harness.db, sourceSlotStartedAt);
    expect(terminal).toEqual({
      manifestState: "failed",
      syncStartedAt: sourceSlotStartedAt + 10,
      activeStageRun: false,
      lastStageRunStatus: "error",
    });
  });

  it("recovers exact chunks and finalization after ambiguous committed D1 responses", async () => {
    const harness = openDatabase();
    const injected = injectAmbiguousScoringStageCommits(harness.db);
    const sourceSlotStartedAt = 15_000;

    const stored = await persistAt(injected.db, sourceSlotStartedAt, 40);
    const loaded = await loadAt(injected.db, sourceSlotStartedAt);

    expect(injected.ambiguousChunkCommits()).toBe(1);
    expect(injected.ambiguousFinalizationCommits()).toBe(1);
    expect(injected.chunkRunBindings()).toHaveLength(
      stored.chunkCount + Math.min(stored.chunkCount, WRITE_BATCH_SIZE),
    );
    expect(injected.chunkRunBindings().every((bindings) =>
      bindings.length === 6
      && typeof bindings[2] === "string"
      && textEncoder.encode(bindings[2] as string).byteLength <= MAX_CHUNK_BYTES
    )).toBe(true);
    expect(new Set(
      injected.chunkRunBindings().map((bindings) => `${String(bindings[0])}:${String(bindings[1])}`),
    ).size).toBe(stored.chunkCount);
    expect(loaded.generationId).toBe(stored.generationId);
    expect(loaded.poolState.metrics.get("major")?.pools).toHaveLength(40);
    expect(harness.sqlite.prepare(
      `SELECT state, expected_chunk_count, written_chunk_count
         FROM dex_liquidity_scoring_stages
        WHERE generation_id = ?`,
    ).get(stored.generationId)).toEqual({
      state: "ready",
      expected_chunk_count: stored.chunkCount,
      written_chunk_count: stored.chunkCount,
    });
  });

  it.each([7, 8, 9, 10])("round-trips closure valuation provenance and rejects an otherwise-ready v%s producer", async (legacy) => {
    const harness = openDatabase();
    const sourceSlotStartedAt = 20_000;
    const stored = await persistAt(harness.db, sourceSlotStartedAt);
    const pool = {
      ...poolState(0), closureValuationRejectedAssetIds: ["cadc-cad-coin"],
      closureValuationMarketMarks: [["eurc-circle", { priceUsd: 1.13, observedAtSec: 19_980, source: "kraken" }]] as NonNullable<PoolState["closureValuationMarketMarks"]>,
      closureValuationAssessedAtSec: 20_100,
    };
    const chunks = encode(sourceState(), pool);
    expect(decode(chunks).poolState).toMatchObject({
      closureValuationRejectedAssetIds: pool.closureValuationRejectedAssetIds,
      closureValuationMarketMarks: pool.closureValuationMarketMarks,
      closureValuationAssessedAtSec: 20_100,
    });
    for (const bad of [-1, 1.5, "x"]) {
      expect(() => decode(encode(sourceState(), { ...pool, closureValuationAssessedAtSec: bad as number }))).toThrow("invalid closure valuation assessment clock");
    }
    await expect(loadAt(harness.db, sourceSlotStartedAt, 20_360)).resolves.toMatchObject({ generationId: stored.generationId });
    const current = JSON.parse(chunks[0]!.payload.split("\n")[0]!).schemaVersion;
    const bytesRemoved = String(current).length - String(legacy).length;
    expect(harness.sqlite.prepare(
      `UPDATE dex_liquidity_scoring_stage_chunks
          SET payload_json = replace(payload_json, ?, ?), payload_bytes = payload_bytes - ?
        WHERE generation_id = ? AND chunk_index = 0`,
    ).run(`"schemaVersion":${current}`, `"schemaVersion":${legacy}`, bytesRemoved, stored.generationId).changes).toBe(1);
    harness.sqlite.prepare("UPDATE dex_liquidity_scoring_stages SET payload_bytes = payload_bytes - ? WHERE generation_id = ?")
      .run(bytesRemoved, stored.generationId);
    await expect(loadAt(harness.db, sourceSlotStartedAt, 20_360)).rejects
      .toThrow(`Unsupported DEX liquidity scoring stage payload version ${legacy}`);
  });

  it("rejects missing chunks, unknown records and lanes, and non-finite values", async () => {
    const harness = openDatabase();
    const stored = await persistAt(harness.db, 20_000);
    harness.sqlite.prepare(
      `DELETE FROM dex_liquidity_scoring_stage_chunks
        WHERE generation_id = ?
          AND chunk_index = 0`,
    ).run(stored.generationId);
    await expect(loadAt(harness.db, 20_000, 20_360)).rejects.toThrow("missing chunk");

    const base = encode(sourceState(), poolState(0));
    expect(base).toHaveLength(1);
    expect(() =>
      decode([
        withPayload(`${base[0]!.payload}\n${JSON.stringify({ kind: "garbage" })}`),
      ])
    ).toThrow("unknown record kind");
    expect(() =>
      decode([
        withPayload(
          `${base[0]!.payload}\n${JSON.stringify({
            kind: "target",
            lane: "bogus",
            key: "bad",
            target: { bad: true },
          })}`,
        ),
      ])
    ).toThrow("unknown target lane");
    // Old payloads lack the current volume, registry, provider identity or
    // carried-reference/raw-TVL admission basis; never relabel their evidence.
    const [header, ...rest] = base[0]!.payload.split("\n");
    const legacyHeader = JSON.parse(header!);
    delete legacyHeader.source.primaryPrices;
    expect(decode([
      withPayload([JSON.stringify(legacyHeader), ...rest].join("\n")),
    ]).sourceState.primaryPriceById).toBeUndefined();
    for (const primaryPrices of [null, {}, [["bad", 0]], [["bad", -1]], [["bad"]], [["same", 1], ["same", 2]]]) {
      const invalidHeader = JSON.parse(header!);
      invalidHeader.source.primaryPrices = primaryPrices;
      expect(() => decode([
        withPayload([JSON.stringify(invalidHeader), ...rest].join("\n")),
      ])).toThrow(/primary price/);
    }
    for (const schemaVersion of [1, 2, 3, 4, 5, 6, 12, 13, 14, 15]) {
      expect(() =>
        decode([
          withPayload([JSON.stringify({ ...JSON.parse(header!), schemaVersion }), ...rest].join("\n")),
        ])
      ).toThrow(`payload version ${schemaVersion}`);
    }
    const missingClockHeader = JSON.parse(header!);
    delete missingClockHeader.pool.registryEvaluatedAtSec;
    expect(() => decode([
      withPayload([JSON.stringify(missingClockHeader), ...rest].join("\n")),
    ])).toThrow("registryEvaluatedAtSec");

    const invalidPool = poolState(1);
    invalidPool.metrics.get("major")!.pools[0]!.tvlUsd = Number.NaN;
    expect(() => encode(sourceState(), invalidPool))
      .toThrow("non-finite");
  });

  it("deletes consumed stages on the next bounded pass and abandons only rows older than two hours", async () => {
    const harness = openDatabase();
    const nowSec = 100_000;
    const cutoff = nowSec - 2 * 60 * 60;
    const insertStage = harness.sqlite.prepare(
      `INSERT INTO dex_liquidity_scoring_stages (
         generation_id, schema_version, state, source_slot_started_at,
         sync_started_at, created_at, expected_chunk_count, written_chunk_count,
         expected_record_count, payload_bytes
       ) VALUES (?, 1, ?, ?, ?, ?, 3, 3, 3, 6)`,
    );
    const insertChunk = harness.sqlite.prepare(
      `INSERT INTO dex_liquidity_scoring_stage_chunks (
         generation_id, chunk_index, payload_json, payload_bytes, record_count, created_at
       ) VALUES (?, ?, '{}', 2, 1, ?)`,
    );
    const seed = (generationId: string, state: string, createdAt: number, slot: number) => {
      insertStage.run(generationId, state, slot, slot, createdAt);
      for (let i = 0; i < 3; i++) insertChunk.run(generationId, i, createdAt);
    };
    seed("consumed-a", "consumed", cutoff + 100, 1);
    seed("consumed-b", "consumed", cutoff + 101, 2);
    seed("consumed-c", "consumed", cutoff + 102, 3);
    seed("ready-old", "ready", cutoff - 1, 4);
    seed("failed-old", "failed", cutoff - 2, 5);
    seed("ready-boundary", "ready", cutoff, 6);
    seed("writing-recent", "writing", nowSec - 60, 7);
    seed("current-ready", "ready", cutoff - 100, 8);

    const first = await pruneScoringStages(harness.db, "current-ready", nowSec);
    const second = await pruneScoringStages(harness.db, "current-ready", nowSec);
    const third = await pruneScoringStages(harness.db, "current-ready", nowSec);

    expect(first).toMatchObject({
      cutoff,
      deletedChunkRows: 6,
      deletedStageRows: 2,
      deletedRows: 8,
      error: null,
    });
    expect(second.deletedStageRows).toBe(2);
    expect(third.deletedStageRows).toBe(1);
    expect(
      harness.sqlite
        .prepare("SELECT generation_id FROM dex_liquidity_scoring_stages ORDER BY generation_id")
        .all()
        .map((row) => row.generation_id),
    ).toEqual(["current-ready", "ready-boundary", "writing-recent"]);
  });

  it("reports scoring-stage cleanup errors without throwing", async () => {
    const db = makeNoopD1({
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error("scoring-stage retention unavailable");
          },
        }),
      }),
    });

    const retention = await pruneScoringStages(db, "current-ready", 100_000);

    expect(retention.deletedRows).toBe(0);
    expect(retention.error).toBe("scoring-stage retention unavailable");
  });

  it("quarantines malformed staged price observations per coin without aborting sibling assets", () => {
    const source = sourceState();
    source.priceObservations = new Map([
      ["stusds-sky", [{
        price: 1.07,
        tvl: 2_500_000,
        chain: "ethereum",
        protocol: "curve",
        sourceFamily: "direct_api",
        identityConfidence: "exact",
        poolKey: "ethereum:0x2c7c98a3b1582d83c43987202aeff638312478ae",
        observedAt: 19_900,
        curveNavSpotQuote: {
          policyId: "curve-stableswap-ng-nav-spot",
          poolId: "ethereum:0x2c7c98a3b1582d83c43987202aeff638312478ae",
          blockNumber: 26_500_642,
          blockHash: `0x${"11".repeat(32)}`,
          poolRatioObservedAt: 19_900,
          quoteMarkObservedAt: 19_900,
          captureEvaluatedAtSec: 19_940,
          sourceGenerationId: "dex-stage:fixture",
          admissionMode: "sole-venue",
        },
      }]],
      ["usdc-circle", [{
        price: 1,
        tvl: 5_000_000,
        chain: "ethereum",
        protocol: "uniswap-v3",
        sourceFamily: "direct_api",
        poolKey: "ethereum:0x0000000000000000000000000000000000000005",
        observedAt: 19_950,
      }]],
    ]);
    const chunks = encode(source, poolState(1));
    const corrupted = chunks.map((chunk) => ({
      ...chunk,
      payload: chunk.payload.replace('"observedAt":19900', '"observedAt":"bad"'),
    }));
    const decoded = decode(corrupted);
    expect(decoded.sourceState.priceObservations.get("stusds-sky")).toEqual([]);
    expect(decoded.sourceState.priceObservations.get("usdc-circle")).toHaveLength(1);
    expect(decoded.sourceState.curveNavStageRejections).toEqual([{
      stablecoinId: "stusds-sky",
      poolKey: "ethereum:0x2c7c98a3b1582d83c43987202aeff638312478ae",
      chain: "ethereum",
      reason: "invalid-clock",
    }]);
  });

  it("waits out a 10-second resource window and paces slow chunk batches in flushChunks", async () => {
    vi.useFakeTimers();
    try {
      const { db } = openDatabase();
      const windowErr = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window");
      let chunkBatchCalls = 0;
      const wrappedDb = makeNoopD1({
        prepare: (sql: string) => db.prepare(sql),
        batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
          if (statements.length === WRITE_BATCH_SIZE) {
            chunkBatchCalls++;
            if (chunkBatchCalls === 1) throw windowErr;
            vi.setSystemTime(Date.now() + 250);
          }
          return db.batch<T>(statements);
        },
      });
      const pending = persistAt(wrappedDb, 1_780_000_000, 1_800);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(chunkBatchCalls).toBe(1);
      await vi.runAllTimersAsync();
      const persisted = await pending;
      expect(persisted.chunkCount).toBeGreaterThan(WRITE_BATCH_SIZE);
      expect(chunkBatchCalls).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DEX source-slot lifecycle", () => {
  it.each([
    ["writing", true, null, false, "wait"],
    ["failed", true, null, true, "wait"],
    ["failed", false, null, false, "recover"],
    ["missing", false, null, true, "recover"],
    ["ready", false, null, false, "consume"],
    ["consumed", false, "dex-liquidity-10", false, "reuse"],
    ["ready", false, "dex-liquidity-10", false, "reuse"],
  ] as const)("decides source state %s with live=%s and accepted=%s", (manifestState, activeStageRun, accepted, expired, action) => {
    expect(decideDexLiquiditySourceSlot({
      manifestState, activeStageRun, syncStartedAt: 10, lastStageRunStatus: null,
    }, accepted, expired)).toMatchObject({ action });
  });

  it.each([16, 46])("maps the :%i consumer to the same hour's :10 producer", (minute) => {
    const consumerSlot = Date.UTC(2026, 9, 18, 10, minute) / 1000;
    const sourceSlot = Date.UTC(2026, 9, 18, 10, 10) / 1000;

    expect(dexLiquidityStageSourceSlotForConsumerSlot(consumerSlot)).toBe(sourceSlot);
  });
});
