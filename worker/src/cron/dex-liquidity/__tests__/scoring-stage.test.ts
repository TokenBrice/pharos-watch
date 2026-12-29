import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { DexMeasuredExecutionTargetSchema } from "@shared/types/measured-execution";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import type { DexLiquidityPoolState as PoolState, DexLiquidityScoringSourceState as SourceState } from "../scoring-stage-contract";
import { initSourcePoolGraph } from "../pool-helpers";
import {MissingDexLiquidityScoringStageError as MissingStageError, DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES as MAX_CHUNK_BYTES, DEX_LIQUIDITY_SCORING_STAGE_WRITE_BATCH_SIZE as WRITE_BATCH_SIZE,
  decodeDexLiquidityScoringStageChunks as decode, encodeDexLiquidityScoringStageChunks as encodeChunks, loadDexLiquidityScoringStage as loadStage, loadDexLiquidityScoringStageWhenReady as waitForStage,
  persistDexLiquidityScoringStage as persistStage, probeDexLiquidityScoringStageSlot as probeStage, pruneScoringStages, type DexLiquidityScoringStageChunk as StageChunk, type DexLiquidityScoringStageInput as StageInput,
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
import { aeroTarget, makeV3Target } from "../../measured-execution/__tests__/measured-execution.test-support";
import { makeDexRouteHoldFixture } from "../../__tests__/dex-liquidity-persistence.test-support";
const openDatabases: ReturnType<typeof createLatestSchemaSqlite>["sqlite"][] = [];
const textEncoder = new TextEncoder();
function openDatabase() {const harness = createLatestSchemaSqlite(); openDatabases.push(harness.sqlite); return harness;}
function persistAt(db: D1Database, slot: number, pools = 20, overrides: Partial<StageInput> = {}) {return persistStage(db, {sourceSlotStartedAt: slot, syncStartSec: slot + 10, sourceState: sourceState(), poolState: poolState(pools), ...overrides,});}
function loadAt(db: D1Database, slot: number, nowSec = slot + 6 * 60) {return loadStage(db, { nowSec, expectedSourceSlotStartedAt: slot });}
function setStageState(sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"], id: string, state: string) {
  sqlite.prepare("UPDATE dex_liquidity_scoring_stages SET state = ? WHERE generation_id = ?").run(state, id);}
function encode(source: SourceState, pool: PoolState, maxBytes?: number, consume?: boolean) {return [...encodeChunks(source, pool, maxBytes, consume)];}
function injectAmbiguousScoringStageCommits(db: D1Database) {const underlying = new WeakMap<object, D1PreparedStatement>(), binds = new WeakMap<object, unknown[]>(), sqls = new WeakMap<object, string>(); const chunkRunBindings: unknown[][] = []; let ambiguousChunkCommitCount = 0, ambiguousFinalizationCommitCount = 0;
  const wrap = (stmt: D1PreparedStatement, sql: string, args: unknown[] = []): D1PreparedStatement => {const wrapped = {
      bind: (...a: unknown[]) => wrap(stmt.bind(...a), sql, a), all: <T>() => stmt.all<T>(), first: <T>() => stmt.first<T>(), run: async <T>() => {const res = await stmt.run<T>();
        if (sql.includes("INSERT INTO dex_liquidity_scoring_stage_chunks")) {chunkRunBindings.push([...(binds.get(wrapped as object) ?? [])]);
          if (ambiguousChunkCommitCount === 0) { ambiguousChunkCommitCount++; throw new Error("D1 DB is overloaded after committed scoring-stage chunk write"); }}
        if (ambiguousFinalizationCommitCount === 0 && sql.includes("UPDATE dex_liquidity_scoring_stages") && sql.includes("SET state = 'ready'")) {
          ambiguousFinalizationCommitCount++; throw new Error("D1 DB is overloaded after committed scoring-stage finalization");}
        return res;},} as unknown as D1PreparedStatement;
    underlying.set(wrapped as object, stmt); binds.set(wrapped as object, args); sqls.set(wrapped as object, sql); return wrapped;};
  return {db: makeNoopD1({prepare: (sql: string) => wrap(db.prepare(sql), sql), batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
        const res = await db.batch<T>(stmts.map((s) => underlying.get(s as object) ?? s)); const chunks = stmts.filter((s) => sqls.get(s as object)?.includes("INSERT INTO dex_liquidity_scoring_stage_chunks"));
        for (const s of chunks) chunkRunBindings.push([...(binds.get(s as object) ?? [])]);
        if (chunks.length > 0 && ambiguousChunkCommitCount === 0) { ambiguousChunkCommitCount++; throw new Error("D1 DB is overloaded after committed scoring-stage chunk batch"); }
        return res;},}), ambiguousChunkCommits: () => ambiguousChunkCommitCount, ambiguousFinalizationCommits: () => ambiguousFinalizationCommitCount, chunkRunBindings: () => chunkRunBindings,};}
function makePool(index: number): PoolEntry {const source = index < 5_051 ? "direct_api" : "cg_onchain";
  return {poolId: `ethereum:0x${index.toString(16).padStart(40, "0")}`, project: `protocol-${index % 19}`,
    chain: index % 2 === 0 ? "Ethereum" : "Base", tvlUsd: 50_000 + index, symbol: `USD${index % 17}-PAIR${index % 23}`,
    volumeUsd1d: 5_000 + index, volumeUsd7d: 35_000 + index, poolType: index % 3 === 0 ? "stable" : "volatile", source,
    ...(source === "cg_onchain" ? { volumeReading: { volume24hUsd: index % 5 === 0 ? 0 : 5_000 + index, volume7dUsd: null, observedAtSec: 1_000, ...(index % 5 === 0 ? { deadPoolSignature: true as const } : {}) } } : {}),
    price: 1 + (index % 7) / 100_000,
    extra: { qualityAdjustedTvl: 45_000 + index, measuredExecutionDiagnostic: { adapterProfileId: "production-shape-fixture", targetId: `target-${index}`, detail: `ordered-production-shape-${index}-${"x".repeat(240)}` } },
  };}
function populateMetric(metric: SourcePoolGraph, pools: PoolEntry[]): SourcePoolGraph {return { ...metric, pools };}
function sourceState(): SourceState {return {
    validationReferences: { rates: { peggedEUR: 1.15 }, type: "fresh", updatedAt: 1_000, updatedAtByPeg: { peggedEUR: 1_000 }, typeByPeg: { peggedEUR: "fresh" }, sourceModeByPeg: { peggedEUR: "cached" }, sourceCadenceByPeg: { peggedEUR: "business-daily" }, sourceDateByPeg: { peggedEUR: "1970-01-01" }, maxAgeSec: 21_600 },
    stablecoinPriceById: new Map([["major", 1.0001], ["minor", 0.9998]]), primaryPriceById: new Map([["major", 1.0001], ["minor", 0.9998], ["soft-only", 0.92]]),
    stablecoinMcapById: new Map([["major", 100_000_000_000], ["minor", 5_000_000]]), protocolTvlCaps: new Map([["curve", 25_000_000_000], ["uniswap", 15_000_000_000]]),
    priceObservations: new Map([["major", [{ price: 1.0001, tvl: 2_000_000, chain: "Ethereum", protocol: "curve" }]], ["minor", []]]),
    sourceMode: "native", dlProtocolsAvailable: true, primaryRawPoolCount: 12_345, failedSources: [], criticalSourceFailures: [],
    fallbackSignals: ["fixture-fallback"], directApiSourceSummary: { circuitEvents: [], sourceWarnings: ["fixture warning"], pagination: [] },};}
function poolState(totalPools = 7_402): PoolState {const pools = Array.from({ length: totalPools }, (_, index) => makePool(index)), majorCount = Math.min(6_181, totalPools); const metrics = new Map<string, SourcePoolGraph>([["major", populateMetric(initSourcePoolGraph("major", "MAJOR"), pools.slice(0, majorCount))], ["minor", populateMetric(initSourcePoolGraph("minor", "MINOR"), pools.slice(majorCount))],]);
  return {registryEvaluatedAtSec: 1_087, graphApiKeyConfigured: true,
    targetEnrichment: [{ adapterProfileId: "uniswap-v3-quoter-v2", chain: "ethereum", candidates: 128, attempted: 100, enriched: 90, dropReasons: { "enrichment-cap": 28, "descriptor-builder-unresolved": 10 } }],
    fallback: { weakCoverageCoinsBeforeFallback: 7 }, metrics, poolRejections: [], pancakeMeasuredExecutionTargets: new Map(), slipstreamMeasuredExecutionTargets: new Map(),
    stagedMergedCount: 12, stagedSkippedCount: 3, stagedSkippedByExactIdentityCount: 1, stagedSkippedByUniqueDerivedIdentityCount: 1,
    stagedSkippedByOptionalWildcardIdentityCount: 0, stagedSkippedByAuthoritativeProtocolCount: 1, stagedSkipDimensions: [{ reason: "duplicate_exact_identity", protocol: "curve", chain: "ethereum", count: 1 }],
    directApiIntegration: {directApiDedupSkippedByAddress: 2, directApiDedupSkippedByDerivedIdentity: 1, directApiDedupSkippedByOptionalWildcardIdentity: 0, directApiSkippedUntracked: 4, directApiSkippedInvalidUnits: 0, directApiSkippedBelowTvlThreshold: 5, directApiSkippedAboveTvlSanityCap: 0, acceptedByProtocolChain: { "fluid:ethereum": 12 }, excludedByReason: { "below-tvl-threshold": 5 },},};}
function populateMeasuredTargets(state: PoolState): void {const evmTarget = (lane: "pancake" | "slipstream", index: number) => DexMeasuredExecutionTargetSchema.parse({
    schemaVersion: "dex-measured-target-v1", targetId: `fixture-${lane}-target`, stablecoinId: "major", adapterProfileId: `fixture-${lane}-v1`,
    protocol: lane, chain: "ethereum", poolId: `0x${index.toString(16).padStart(40, "0")}`,
    tokenIn: { address: "0x0000000000000000000000000000000000000001", symbol: "MAJOR", decimals: 18, referencePriceUsd: 1.0001, trackedAssetId: "major" },
    tokenOut: { address: "0x0000000000000000000000000000000000000002", symbol: "USDC", decimals: 6, referencePriceUsd: 1 }, retainedTvlUsd: 1_000_000 + index, retainedPoolPriceUsd: 1.0001, capturedAt: 1_000,});
  const row = state.metrics.get("major")!.pools[1]; Object.assign(row, { project: "aero", source: "direct_api" }); const aero = aeroTarget({ stablecoinId: "major", poolId: row.poolId, tokenIn: { ...makeV3Target().tokenIn, trackedAssetId: "major" } }); state.aeroPricing = { targets: new Map([["major|" + row.poolId, aero]]), observedPoolIds: [row.poolId, "ethereum:0x" + "9".repeat(40)] };
  const pancake = evmTarget("pancake", 1), slipstream = evmTarget("slipstream", 3); state.pancakeMeasuredExecutionTargets.set(pancake.targetId, pancake); state.slipstreamMeasuredExecutionTargets.set(slipstream.targetId, slipstream);}
function withPayload(payload: string): StageChunk {return { payload, payloadBytes: textEncoder.encode(payload).byteLength, recordCount: payload.split("\n").length };}
afterEach(() => {for (const sqlite of openDatabases.splice(0)) sqlite.close();});
describe("DEX liquidity scoring stage", () => {it("passes the scoring assessment clock independently of the measured publication ceiling", async () => {
    const { db } = openDatabase(), loadEvidence = vi.spyOn(measuredExecutionJoin, "loadDexMeasuredExecutionJoinEvidence").mockResolvedValue(null), signal = new AbortController().signal;
    try {await computeStablecoinScores(db, new Map(), new Map(), new Map(), 20_999.75, new Map(), signal, new Map(), "none", 1_000); expect(loadEvidence).toHaveBeenCalledWith(db, 20_999, signal, { publishedAtCeilingSec: 20_999, getClosedSessionStartSec: expect.any(Function) });} finally { loadEvidence.mockRestore(); }});
  it("vetoes carry on revert or drift", async () => {const { db } = openDatabase(), at = Date.parse("2026-11-14T01:00:00Z") / 1000, eur = "eurc-circle", pr = "pool-revert", mm = "token-reference-price-mismatch"; const mk = { stablecoinId: eur, priceUsd: 1, observedAtSec: at - 60, source: "coinbase+coingecko", observedAtMode: "upstream" as const };
    const t = makeV3Target({ stablecoinId: eur, capturedAt: at, tokenIn: { ...makeV3Target().tokenIn, trackedAssetId: eur } }), adm = { ...t, tokenIn: { ...t.tokenIn, marketMark: mk } }; const { candidate: cand, observation: obs, coverage } = makeDexRouteHoldFixture();
    cand.exitRouteObservations = [obs("thin", 1e3, at)]; const prev = JSON.stringify({ exitRouteAdmissionPolicyVersion: 1, exitRouteObservationCoverage: coverage, exitRouteObservations: [{ ...obs("v3", 24.6e6, at - 600), evidenceKind: "measured-executable-depth", scope: { kind: "chain-contract", chain: "ethereum", protocol: "uniswap-v3", contractOrPoolId: t.poolId.slice(9) } }] });
    const hold = (m: Map<string, string>) => { let d = ""; return [selectStillFreshDexRouteSetHold(cand, prev, at, (x) => { d = x; }, { stablecoinId: eur, rejectedAssetIds: new Set(), poolReasons: m, upstreamReadFailures: ["univ3-subgraph:ethereum"] }), d] as const; }; expect(hold(new Map())[1]).toBe("held"); const qm = { quoteGenerationId: "q", targetGenerationId: "tg" };
    for (const [x, inG, st, p, want, inv] of [[t, 1, "failed", 0, pr, 0], [t, 1, "measured", 1.08, mm, 0], [adm, 1, "failed", 1, pr, 1], [t, 0, "failed", 1, pr, 0], [t, 0, "measured", 1.08, mm, 0], [t, 0, "hist", 1, pr, 0],] as const) {const g = initSourcePoolGraph(eur, "EURC"), evData = st === "hist"
        ? { byTargetId: new Map(), historicalDeterministicFailuresByStablecoin: new Map([[eur, new Map([[x.poolId, pr]])]]) }
        : { byTargetId: new Map([[x.targetId, { quotedTarget: x, status: st, failureReason: st === "failed" ? pr : null, latestFailureReason: null, profile: null, ...qm, resolution: "latest" as const }]]) };
      if (inG) g.pools.push({ poolId: x.poolId, project: "uniswap-v3", chain: "ethereum", tvlUsd: 1e6, symbol: "E-U", volumeUsd1d: 1e5, poolType: "uniswap-v3", source: "direct_api", price: 1, extra: { measuredExecutionTarget: x } });
      const spy = vi.spyOn(measuredExecutionJoin, "loadDexMeasuredExecutionJoinEvidence").mockResolvedValue({ ...qm, publishedAt: at, ...evData });
      try {const r = await computeStablecoinScores(db, new Map([[eur, g]]), new Map(), new Map(), at, new Map(), undefined, new Map(), "active", at, new Set(), p ? new Map([[eur, { ...mk, priceUsd: p }]]) : new Map()); const ev = r.diagnostics.routeRemovalEvidence.get(eur)!, ur = (r.scores.get(eur) as typeof cand).exitRouteObservationCoverage?.unsupportedReasons;
        expect([r.measuredTargetInventory.active.length, ev.poolReasons.get(x.poolId), ...hold(ev.poolReasons), inG && !inv ? ur?.[want] : 1]).toEqual([inv, want, null, want, 1]);} finally { spy.mockRestore(); }}});
  it.each(archivedSolidly)("retains original state/reference clocks while retiring stored $poolId augmentation", (fixture) => {const pool = poolState(1); const entry = pool.metrics.get("major")!.pools[0]!;
    const rawModel = {source: "solidly-v2", invariant: fixture.state.stable ? "solidly-stable" : "constant-product",
      trackedTokenIndex: 0, feeRate: Number(fixture.state.fee) / (fixture.state.variant === "shadow" ? 1_000_000 : 10_000), tokens: [fixture.token0, fixture.token1].map((address, index) => ({
        address, symbol: index === 0 ? "INPUT" : "OUTPUT", decimals: index === 0 ? fixture.state.decimals0 : fixture.state.decimals1,
        balance: Number(index === 0 ? fixture.state.reserve0 : fixture.state.reserve1) / 10 ** (index === 0 ? fixture.state.decimals0 : fixture.state.decimals1),
        referencePriceUsd: 1, referencePriceSource: "tracked-market", referencePriceSourceId: "coingecko", referencePriceObservedAt: 940, trackedAssetId: index === 0 ? "major" : "minor",})),
      solidlyState: { ...fixture.state, fee: Number(fixture.state.fee), blockNumber: fixture.blockNumber, blockHash: fixture.blockHash, blockTimestamp: 1000, sourceGenerationId: "historical-solidly-generation",
        poolAddress: fixture.poolId.split(":")[1]!, factoryAddress: fixture.factory, verifiedQuoteCount: 4, quoteChecks: fixture.points.filter((point) => point.tokenInIndex === 0).map((point) => ({ tokenInIndex: 0, amountIn: point.amountIn, amountOut: point.amountOut!,})),},};
    // Replay a stored pre-retirement wire shape, not a new producer model.
    entry.extra = JSON.parse(JSON.stringify({ ammExecutionModel: rawModel })); const decoded = decode(encode(sourceState(), pool)); const decodedEntry = decoded.poolState.metrics.get("major")!.pools[0]!; expect(decodedEntry.tvlUsd).toBe(entry.tvlUsd); const model = decodedEntry.extra!.ammExecutionModel!; expect(model.tokens[0]!.referencePriceObservedAt).toBe(940);
    if (fixture.state.variant === "shadow" || !fixture.state.stable) {expect(model.source).toBe("retired-solidly-v2");
      if (model.source !== "retired-solidly-v2") throw new Error("Stored retired augmentation must be unavailable");
      expect(model.unavailableReason).toBe("retired-solidly-variant"); expect(model.retiredSolidlyState).toMatchObject({ blockTimestamp: 1000, blockHash: fixture.blockHash, sourceGenerationId: "historical-solidly-generation" });} else {expect(model.source).toBe("solidly-v2");
      expect(model.solidlyState).toMatchObject({ blockTimestamp: 1000, blockHash: fixture.blockHash, sourceGenerationId: "historical-solidly-generation" });}});
  it("preserves carried identity and independent output valuation through the source-stage handoff", () => {const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", eurc = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c"; const candidates = new Map<string, UniV3ExecutionCandidate[]>();
    mergeUniV3CandidateSnapshot(candidates, [{chain: "ethereum", poolAddress: "0x95dbb3c7546f22bce375900abfdd64a4e5bd73d6", feePips: 500, tvlUsd: 5_000_000, token0Price: 1.25, token1Price: 1 / 1.25, tokens: [{ address: usdc, symbol: "USDC", decimals: 6 }, { address: eurc, symbol: "EURC", decimals: 6 }],}]); const candidate = [...candidates.values()][0]![0]!;
    const input = {stablecoinId: "usdc-circle", candidate, chainAddressToId: new Map([[`ethereum:${usdc}`, "usdc-circle"], [`ethereum:${eurc}`, "eurc-circle"]]), stablecoinPriceById: new Map([["usdc-circle", 1]]), retainedTvlUsd: 4_000_000, capturedAt: Date.parse("2026-11-16T13:00:00Z") / 1000,}; expect(buildUniV3MeasuredExecutionTarget(input)).toBeNull(); input.stablecoinPriceById.set("eurc-circle", 1.08);
    const target = buildUniV3MeasuredExecutionTarget(input)!; expect(target).toMatchObject({ carriedFromSnapshot: true, tokenOut: { referencePriceUsd: 1.08 } }); const pool = poolState(1); pool.metrics.get("major")!.pools[0]!.extra = { measuredExecutionTarget: target };
    const decoded = decode(encode(sourceState(), pool)); const staged = DexMeasuredExecutionTargetSchema.parse(decoded.poolState.metrics.get("major")!.pools[0]!.extra!.measuredExecutionTarget); expect(staged.carriedFromSnapshot).toBe(true); expect(staged.tokenOut.referencePriceUsd).toBe(1.08);
    // The real QuoterV2 plan's USD materializer values raw EURC output using the independently admitted reference, never the stored candidate spot.
    const point = materializeEvmQuotePoint({amountInRaw: 1_080_000_000n, amountOutRaw: 1_000_000_000n, callData: encodeQuoterV2ExactInputSingle(staged, 1_080_000_000n), returnData: "0x", tokenIn: staged.tokenIn, tokenOut: staged.tokenOut, adapterMetadata: {},}); expect(point).toMatchObject({ inputUsd: 1_080, outputUsd: 1_080, costBps: 0 });});
  it("round-trips the production-shaped 7,402-pool graph in bounded ordered chunks", () => {const source = sourceState(), pool = poolState();
    pool.priceRefresh = {sourceStartedAtSec: 1, freshnessBudgetSec: 4500, demand: { networks: [], pools: 0, requests: 0, unsupportedAttributions: 0, observedThisRun: 0 },
      requests: 0, tradeRequests: 0, secondProtocolTradeRequests: 0, breakerWrites: 0, refreshed: 0, unchangedByReason: { "not-returned": 1 },
      elapsedMs: 0, stopReason: "completed", byCoin: {}, byCoinOmitted: 0, batchFailures: {}, batchSplits: 0, failures: [], failuresOmitted: 0,};
    const opaquePool = pool.metrics.get("major")!.pools[0]!; opaquePool.poolId = "ethereum:defillama:10000000-0000-4000-8000-000000000000"; opaquePool.candidateFingerprint = "fp:ethereum:uniswap-v3:token-a:token-b"; const chunks = encode(source, pool);
    const metricHeaders = chunks.flatMap((c) => c.payload.split("\n").map((l) => JSON.parse(l))).filter((r) => r.kind === "metric"); expect(metricHeaders.map((r) => Object.keys(r.metric))).toEqual([["stablecoinId", "symbol"], ["stablecoinId", "symbol"]]); expect(chunks.length).toBeGreaterThan(10); expect(chunks.every((c) => c.payloadBytes <= MAX_CHUNK_BYTES)).toBe(true);
    expect(chunks.every((c) => textEncoder.encode(c.payload).byteLength === c.payloadBytes)).toBe(true); const decoded = decode(chunks); expect([...decoded.sourceState.stablecoinPriceById]).toEqual([...source.stablecoinPriceById]); expect(decoded.sourceState.primaryPriceById).toEqual(source.primaryPriceById);
    expect(decoded.sourceState.stablecoinPriceById.has("soft-only")).toBe(false); expect([...decoded.sourceState.stablecoinMcapById]).toEqual([...source.stablecoinMcapById]); expect([...decoded.sourceState.protocolTvlCaps]).toEqual([...source.protocolTvlCaps]); expect([...decoded.sourceState.priceObservations]).toEqual([...source.priceObservations]);
    expect([...decoded.poolState.metrics.keys()]).toEqual(["major", "minor"]); expect(decoded.poolState.targetEnrichment).toEqual(pool.targetEnrichment); expect(decoded.poolState.priceRefresh).toEqual(pool.priceRefresh); expect(decoded.poolState.graphApiKeyConfigured).toBe(true);
    const originalMajor = pool.metrics.get("major")!, decodedMajor = decoded.poolState.metrics.get("major")!; expect(decodedMajor.pools).toHaveLength(6_181); expect(decodedMajor.pools.every((e, i) => e.poolId === originalMajor.pools[i]?.poolId)).toBe(true); expect(decodedMajor.pools[0]?.candidateFingerprint).toBe(opaquePool.candidateFingerprint);
    expect(Object.keys(decodedMajor)).toEqual(["stablecoinId", "symbol", "pools"]); expectTypeOf<SourcePoolGraph>().toEqualTypeOf<{ stablecoinId: string; symbol: string; pools: PoolEntry[] }>(); const decodedPools = [...decoded.poolState.metrics.values()].flatMap((m) => m.pools); expect(decodedPools).toHaveLength(7_402);
    expect(decodedPools.filter((e) => e.source === "direct_api")).toHaveLength(5_051); expect(decodedPools.filter((e) => e.source === "cg_onchain")).toHaveLength(2_351); const signedIds = (ps: readonly PoolEntry[]) => ps.filter((e) => e.volumeReading?.deadPoolSignature === true).map((e) => e.poolId);
    const originalPools = [...pool.metrics.values()].flatMap((m) => m.pools); expect(signedIds(decodedPools)).toHaveLength(470); expect(signedIds(decodedPools)).toEqual(signedIds(originalPools));});
  it("preserves multibyte records across a partial encodeInto boundary and enforces exact byte caps", () => {const source = sourceState(); source.stablecoinMcapById = new Map([["boundary-😀-asset", 123]]); const pool = poolState(3), lines = encode(source, pool, MAX_CHUNK_BYTES).flatMap((c) => c.payload.split("\n"));
    const header = lines[0]!, unicodeLine = lines.find((l) => l.includes("😀"))!; const boundaryBytes = textEncoder.encode(header).byteLength + 1 + textEncoder.encode(unicodeLine.slice(0, unicodeLine.indexOf("😀"))).byteLength + 1; expect(boundaryBytes).toBeGreaterThan(textEncoder.encode(unicodeLine).byteLength); const boundaryChunks = encode(source, pool, boundaryBytes);
    expect(boundaryChunks[0]?.payload).toBe(header); expect(boundaryChunks.every((c) => c.payloadBytes <= boundaryBytes)).toBe(true); expect(decode(boundaryChunks).sourceState.stablecoinMcapById.get("boundary-😀-asset")).toBe(123); const maxRecordBytes = Math.max(...lines.map((l) => textEncoder.encode(l).byteLength));
    expect(() => encode(source, pool, maxRecordBytes)).not.toThrow(); expect(() => encode(source, pool, maxRecordBytes - 1)).toThrow(`record exceeds ${maxRecordBytes - 1} bytes`);});
  it("can release the source graph incrementally while producing the same payload", () => {
    const retainedSource = sourceState(), retainedPool = poolState(40), consumingSource = sourceState(), consumingPool = poolState(40); populateMeasuredTargets(retainedPool); populateMeasuredTargets(consumingPool); const retained = encode(retainedSource, retainedPool), consumed = encode(consumingSource, consumingPool, MAX_CHUNK_BYTES, true); expect(consumed).toEqual(retained);
    const decoded = decode(consumed); expect([...decoded.poolState.pancakeMeasuredExecutionTargets]).toEqual([...retainedPool.pancakeMeasuredExecutionTargets]); expect([...decoded.poolState.slipstreamMeasuredExecutionTargets]).toEqual([...retainedPool.slipstreamMeasuredExecutionTargets]); expect(decoded.poolState.aeroPricing).toEqual(retainedPool.aeroPricing);
    const records = consumed.flatMap((c) => c.payload.split("\n")).map((l) => JSON.parse(l) as { kind: string }); expect(records.findIndex((r) => r.kind === "target")).toBeGreaterThan(0); expect(records.findIndex((r) => r.kind === "target")).toBeLessThan(records.findIndex((r) => r.kind === "metric"));
    expect([consumingSource.stablecoinPriceById.size, consumingSource.primaryPriceById?.size, consumingSource.stablecoinMcapById.size,
      consumingSource.protocolTvlCaps.size, consumingSource.priceObservations.size, consumingPool.metrics.size, consumingPool.pancakeMeasuredExecutionTargets.size, consumingPool.slipstreamMeasuredExecutionTargets.size,
      consumingPool.aeroPricing?.targets.size, consumingPool.aeroPricing?.observedPoolIds?.length,]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const huge = poolState(1); huge.aeroPricing = { targets: new Map(), observedPoolIds: Array.from({ length: 5000 }, (_, i) => "ethereum:0x" + i.toString(16).padStart(40, "0")) }; expect(decode(encode(sourceState(), huge)).poolState.aeroPricing).toEqual({ targets: new Map(), carryDisabled: true }); const full = poolState(0);
    full.aeroPricing = { targets: new Map(), observedPoolIds: Array.from({ length: 500 }, (_, i) => "ethereum:0x" + i.toString(16).padStart(40, "0")) }; const orphans = Array.from({ length: 64 }, (_, i) => makeV3Target({ stablecoinId: "c" + i, poolId: `bsc:0x${i.toString(16).padStart(40, "0")}`, chain: "bsc" }));
    const evicts = Array.from({ length: 512 }, (_, i) => `e${i}|ethereum:0x${i.toString(16).padStart(40, "0")}`); expect(decode([...encodeChunks(sourceState(), full, 100_000, false, orphans, evicts)]).poolState.aeroPricing).toEqual({ targets: new Map(), carryDisabled: true });});
  it("persists bounded single-row chunks and loads only the exact preferred slot", async () => {const harness = openDatabase(), source = sourceState(), pool = poolState(40), sourceSlotStartedAt = 10_000; const pricingOnlyTargets = [makeV3Target({ stablecoinId: "shadow-only", poolId: "bsc:0x2222222222222222222222222222222222222222", chain: "bsc" }), makeV3Target({ stablecoinId: "major" })];
    const expectedMajorPoolIds = pool.metrics.get("major")?.pools.map((e) => e.poolId); const onChunkBatchPersisted = vi.fn(async (_p: { chunkCount: number; recordCount: number; payloadBytes: number; }) => {}); const evictedPricingOnlyKeys = ["usd0-usual|ethereum:0x1111111111111111111111111111111111111111"]; const previous = await persistAt(harness.db, sourceSlotStartedAt - 30 * 60, 40);
    const stored = await persistAt(harness.db, sourceSlotStartedAt, 40, { sourceState: source, poolState: pool, onChunkBatchPersisted, pricingOnlyTargets, evictedPricingOnlyKeys }); expect(stored.chunkCount).toBeGreaterThan(0);
    expect(onChunkBatchPersisted).toHaveBeenLastCalledWith({ chunkCount: stored.chunkCount, recordCount: stored.recordCount, payloadBytes: stored.payloadBytes }); let prevProg = { chunkCount: 0, recordCount: 0, payloadBytes: 0 };
    for (const [p] of onChunkBatchPersisted.mock.calls) {
      for (const k of ["chunkCount", "recordCount", "payloadBytes"] as const) { expect(p[k]).toBeGreaterThan(prevProg[k]); expect(p[k]).toBeLessThanOrEqual(stored[k]); }
      prevProg = p;}
    const loaded = await loadAt(harness.db, sourceSlotStartedAt); expect(loaded.generationId).toBe(stored.generationId); expect(loaded.syncStartSec).toBe(sourceSlotStartedAt + 10); expect(loaded.pricingOnlyTargets).toEqual(pricingOnlyTargets); expect(loaded.evictedPricingOnlyKeys).toEqual(evictedPricingOnlyKeys); expect(JSON.stringify([...loaded.poolState.metrics])).not.toContain(pricingOnlyTargets[0].targetId);
    expect(loaded.sourceState.validationReferences).toMatchObject({ updatedAtByPeg: { peggedEUR: 1_000 }, sourceModeByPeg: { peggedEUR: "cached" }, sourceCadenceByPeg: { peggedEUR: "business-daily" }, sourceDateByPeg: { peggedEUR: "1970-01-01" }, maxAgeSec: 21_600 }); expect(loaded.poolState.metrics.get("major")?.pools.map((e) => e.poolId)).toEqual(expectedMajorPoolIds);
    setStageState(harness.sqlite, stored.generationId, "consumed"); const retried = await loadAt(harness.db, sourceSlotStartedAt); expect(retried.generationId).toBe(stored.generationId); expect(retried.sourceSlotStartedAt).toBe(sourceSlotStartedAt);
    await expect(loadAt(harness.db, sourceSlotStartedAt, sourceSlotStartedAt + 56 * 60)).rejects.toThrow("stale"); setStageState(harness.sqlite, stored.generationId, "writing"); await expect(loadAt(harness.db, sourceSlotStartedAt)).rejects.toBeInstanceOf(MissingStageError); expect(previous.generationId).not.toBe(stored.generationId);});
  it("batches bounded chunks without changing decoded output or generation totals", async () => {const harness = openDatabase(), widths: number[] = []; const db = makeNoopD1({ prepare: harness.db.prepare.bind(harness.db), batch: async <T>(s: D1PreparedStatement[]) => { widths.push(s.length); return harness.db.batch<T>(s); } });
    const expected = decode(encode(sourceState(), poolState(6_800))), stored = await persistAt(db, 11_000, 6_800); expect(stored.chunkCount).toBeGreaterThan(WRITE_BATCH_SIZE); expect(widths.every((w) => w <= WRITE_BATCH_SIZE)).toBe(true); expect(widths.filter((w) => w === WRITE_BATCH_SIZE).length).toBe(Math.floor(stored.chunkCount / WRITE_BATCH_SIZE));
    expect(widths.length).toBeLessThan(stored.chunkCount); const loaded = await loadAt(harness.db, 11_000); expect(loaded.sourceState).toEqual(expected.sourceState); expect(loaded.poolState).toEqual(expected.poolState); expect(stored.recordCount).toBe(expected.recordCount);});
  it("waits for the exact source slot to become ready without accepting an older stage", async () => {
    const harness = openDatabase(), slot = 12_000, previous = await persistAt(harness.db, slot - 30 * 60), stored = await persistAt(harness.db, slot); setStageState(harness.sqlite, stored.generationId, "writing");
    const wait = vi.fn(async () => setStageState(harness.sqlite, stored.generationId, "ready")), observedNowMs = (slot + 6 * 60) * 1_000; const loaded = await waitForStage(harness.db, { expectedSourceSlotStartedAt: slot, readyDeadlineMs: observedNowMs + 90_000, nowMs: () => observedNowMs, wait }); expect(wait).toHaveBeenCalledTimes(1); expect(loaded.generationId).toBe(stored.generationId);
    expect(loaded.generationId).not.toBe(previous.generationId);});
  it("fails when the exact source slot is still absent at the readiness deadline", async () => {const harness = openDatabase(), slot = 14_000, deadlineMs = (slot + 6 * 60) * 1_000, wait = vi.fn(async () => {}); await expect(waitForStage(harness.db, { expectedSourceSlotStartedAt: slot, readyDeadlineMs: deadlineMs, nowMs: () => deadlineMs, wait })).rejects.toBeInstanceOf(MissingStageError);
    expect(wait).not.toHaveBeenCalled();});
  it("lets a caller stop waiting on a missing stage regardless of its diagnostic wording", async () => {const error = new MissingStageError(15_000); error.message = "Source generation has not arrived"; const db = makeNoopD1({ prepare: () => ({ bind: () => ({ first: async () => { throw error; } }) }) }); const wait = vi.fn(async () => {}), onMissing = vi.fn(() => "stop" as const);
    await expect(waitForStage(db, { expectedSourceSlotStartedAt: 15_000, readyDeadlineMs: 16_000_000, nowMs: () => 15_000_000, wait, onMissing })).rejects.toBe(error); expect(onMissing).toHaveBeenCalledOnce(); expect(wait).not.toHaveBeenCalled();});
  it("keeps waiting while the caller reports the producer as live", async () => {const harness = openDatabase(), slot = 15_500, deadlineMs = (slot + 6 * 60) * 1_000, staged = await persistAt(harness.db, slot); setStageState(harness.sqlite, staged.generationId, "writing");
    const onMissing = vi.fn(() => "wait" as const), wait = vi.fn(async () => setStageState(harness.sqlite, staged.generationId, "ready")); const loaded = await waitForStage(harness.db, { expectedSourceSlotStartedAt: slot, readyDeadlineMs: deadlineMs, nowMs: () => deadlineMs - 30_000, wait, onMissing }); expect(loaded.generationId).toBe(staged.generationId); expect(onMissing).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledOnce();});
  it("probes run terminality for the exact source slot", async () => {const harness = openDatabase(), slot = 16_000; expect(await probeStage(harness.db, slot)).toEqual({ manifestState: "missing", syncStartedAt: null, activeStageRun: false, lastStageRunStatus: null });
    const stored = await persistAt(harness.db, slot), nowSec = Math.floor(Date.now() / 1000); harness.sqlite.prepare("INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES ('sync-dex-liquidity-stage', 'stage-owner', ?, ?, ?)").run(nowSec + 60, nowSec, nowSec);
    harness.sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, slot_started_at) VALUES ('sync-dex-liquidity-stage', ?, 83_449, 'error', ?)").run(slot + 13, slot);
    // A live lease keeps the slot non-terminal even though its last run errored.
    expect(await probeStage(harness.db, slot)).toEqual({ manifestState: "ready", syncStartedAt: slot + 10, activeStageRun: true, lastStageRunStatus: "error" }); harness.sqlite.prepare("UPDATE cron_leases SET lease_until = ? WHERE job = 'sync-dex-liquidity-stage'").run(nowSec - 1);
    setStageState(harness.sqlite, stored.generationId, "failed"); expect(await probeStage(harness.db, slot)).toEqual({ manifestState: "failed", syncStartedAt: slot + 10, activeStageRun: false, lastStageRunStatus: "error" });});
  it("recovers exact chunks and finalization after ambiguous committed D1 responses", async () => {const harness = openDatabase(), injected = injectAmbiguousScoringStageCommits(harness.db), slot = 15_000; const stored = await persistAt(injected.db, slot, 40), loaded = await loadAt(injected.db, slot);
    expect([injected.ambiguousChunkCommits(), injected.ambiguousFinalizationCommits()]).toEqual([1, 1]); expect(injected.chunkRunBindings()).toHaveLength(stored.chunkCount + Math.min(stored.chunkCount, WRITE_BATCH_SIZE));
    expect(injected.chunkRunBindings().every((b) => b.length === 6 && typeof b[2] === "string" && textEncoder.encode(b[2]).byteLength <= MAX_CHUNK_BYTES)).toBe(true); expect(new Set(injected.chunkRunBindings().map((b) => `${String(b[0])}:${String(b[1])}`)).size).toBe(stored.chunkCount); expect(loaded.generationId).toBe(stored.generationId); expect(loaded.poolState.metrics.get("major")?.pools).toHaveLength(40);
    expect(harness.sqlite.prepare("SELECT state, expected_chunk_count, written_chunk_count FROM dex_liquidity_scoring_stages WHERE generation_id = ?").get(stored.generationId)).toEqual({ state: "ready", expected_chunk_count: stored.chunkCount, written_chunk_count: stored.chunkCount });
  });
  it.each([7, 8, 9, 10, 19, 20, 22])("round-trips closure valuation provenance and rejects an otherwise-ready v%s producer", async (legacy) => {const harness = openDatabase(); const sourceSlotStartedAt = 20_000; const stored = await persistAt(harness.db, sourceSlotStartedAt);
    const pool = {...poolState(0), closureValuationRejectedAssetIds: ["cadc-cad-coin"], closureValuationMarketMarks: [["eurc-circle", { priceUsd: 1.13, observedAtSec: 19_980, source: "kraken" }]] as NonNullable<PoolState["closureValuationMarketMarks"]>, closureValuationAssessedAtSec: 20_100,}; const chunks = encode(sourceState(), pool);
    expect(decode(chunks).poolState).toMatchObject({closureValuationRejectedAssetIds: pool.closureValuationRejectedAssetIds, closureValuationMarketMarks: pool.closureValuationMarketMarks, closureValuationAssessedAtSec: 20_100,});
    for (const bad of [-1, 1.5, "x"]) {expect(() => decode(encode(sourceState(), { ...pool, closureValuationAssessedAtSec: bad as number }))).toThrow("invalid closure valuation assessment clock");}
    await expect(loadAt(harness.db, sourceSlotStartedAt, 20_360)).resolves.toMatchObject({ generationId: stored.generationId }); const current = JSON.parse(chunks[0]!.payload.split("\n")[0]!).schemaVersion; const bytesRemoved = String(current).length - String(legacy).length;
    expect(harness.sqlite.prepare(
      `UPDATE dex_liquidity_scoring_stage_chunks
          SET payload_json = replace(payload_json, ?, ?), payload_bytes = payload_bytes - ?
        WHERE generation_id = ? AND chunk_index = 0`,
    ).run(`"schemaVersion":${current}`, `"schemaVersion":${legacy}`, bytesRemoved, stored.generationId).changes).toBe(1);
    harness.sqlite.prepare("UPDATE dex_liquidity_scoring_stages SET payload_bytes = payload_bytes - ? WHERE generation_id = ?").run(bytesRemoved, stored.generationId); await expect(loadAt(harness.db, sourceSlotStartedAt, 20_360)).rejects.toThrow(`Unsupported DEX liquidity scoring stage payload version ${legacy}`);});
  const decodeReplay = (chunks: StageChunk[]) => decode(chunks, { allowLegacyReplay: true });
  it("accepts affirmative v21 reserve proof only and strips unsupported legacy evidence", () => {
    const pool = poolState(3);
    populateMeasuredTargets(pool);
    pool.metrics.get("major")!.pools[0]!.reserveVerified = true;
    const [chunk] = encode(sourceState(), pool);
    const read = (payload: string) => decodeReplay([withPayload(payload)]).poolState.metrics.get("major")!.pools[0]!;
    expect(read(chunk!.payload).reserveVerified).toBe(true);
    for (const value of [false, 1, "true", null, {}]) {
      const malformed = chunk!.payload.replace('"reserveVerified":true', `"reserveVerified":${JSON.stringify(value)}`);
      expect(() => read(malformed)).toThrow(/reserveVerified/);
    }
    const legacy = chunk!.payload.replace('"schemaVersion":21', '"schemaVersion":19')
      .replace('"sourceMode":"native"', '"dlYieldsAvailable":true');
    expect(read(legacy).reserveVerified).toBeUndefined();
    const [header, ...records] = legacy.split("\n");
    for (const kind of ["source-number", "metric", "pool", "target"]) {
      const first = records.find((line) => JSON.parse(line).kind === kind);
      expect(first).toBeDefined();
      expect(() => decode([withPayload(first!), withPayload(header!)])).toThrow(/validated header/);
    }
    expect(() => decode([withPayload(records.join("\n")), withPayload(header!)])).toThrow(/validated header/);
  });

  it.each([19, 20])("rejects missing or malformed source evidence in v%i headers", (schemaVersion) => {
    const [line, ...rest] = encode(sourceState(), poolState(0))[0]!.payload.split("\n");
    for (const invalid of [
      { criticalSourceFailures: {} }, { criticalSourceFailures: [null] }, { criticalSourceFailures: undefined },
      { dlProtocolsAvailable: undefined }, { dlProtocolsAvailable: "yes" }, { dlProtocolsAvailable: false },
      { dlYieldsAvailable: 1 }, { failedSources: undefined }, { failedSources: [null] },
      { primaryRawPoolCount: 0 }, { primaryRawPoolCount: -1 }, { primaryRawPoolCount: "1000" },
      { failedSources: ["defillama-yields"] }, { criticalSourceFailures: ["defillama-yields"] },
      { dlYieldsDisabled: true }, { sourceModeReason: "disabled" },
      { primaryRawPoolCount: 1_000 - 1 },
      { sourceModeReason: "http-410" }, { sourceModeReason: "short-payload" },
      { sourceModeReason: "no-usable-tracked-pools" }, { sourceModeReason: "error:TypeError" },
      { fallbackSignals: ["fixture-fallback", "dl-yields-unavailable"] },
      { fallbackSignals: "dl-yields-unavailable" }, { fallbackSignals: [null] },
      { primaryRawPoolCount: 0, failedSources: ["defillama-yields"], dlYieldsAvailable: true },
    ]) {
      const header = JSON.parse(line!);
      header.schemaVersion = schemaVersion;
      Object.assign(header.source, { sourceMode: "full", dlYieldsAvailable: true });
      Object.assign(header.source, invalid);
      expect(() => decodeReplay([withPayload([JSON.stringify(header), ...rest].join("\n"))])).toThrow("invalid source");
    }
    for (const invalid of [
      { registryRowsRead: "3" }, { stagedMergedCount: undefined }, { stagedMergedCount: -2 },
      { directApiIntegration: { acceptedByProtocolChain: { a: -1, b: 2 } } },
    ]) {
      const header = JSON.parse(line!);
      header.schemaVersion = schemaVersion;
      Object.assign(header.source, { sourceMode: "full", dlYieldsAvailable: true });
      Object.assign(header.pool, invalid);
      expect(() => decodeReplay([withPayload([JSON.stringify(header), ...rest].join("\n"))])).toThrow("invalid source counts");
    }
  });

  it.each(["full", "yields-absent", "direct-only"] as const)("round trips v20 %s and derives legacy v19 mode", (sourceMode) => {
    const full = sourceMode === "full";
    const source = { ...sourceState(), sourceMode, dlYieldsAvailable: full,
      primaryRawPoolCount: full ? 1_000 : 0,
      sourceModeReason: full ? undefined : sourceMode === "direct-only" ? "disabled" : "http-410",
      fallbackSignals: full ? ["fixture-fallback"] : ["dl-yields-unavailable"],
    };
    const [line, ...rest] = encode(sourceState(), poolState(0))[0]!.payload.split("\n");
    const header = JSON.parse(line!);
    expect(header.schemaVersion).toBe(21);
    expect(header.source.sourceMode).toBe("native");
    expect(header.source).not.toHaveProperty("dlYieldsAvailable");
    const read = () => decodeReplay([withPayload([JSON.stringify(header), ...rest].join("\n"))]);
    header.schemaVersion = 20;
    Object.assign(header.source, { sourceMode, dlYieldsAvailable: full, primaryRawPoolCount: source.primaryRawPoolCount,
      sourceModeReason: source.sourceModeReason, fallbackSignals: source.fallbackSignals });
    const live = () => decode([withPayload([JSON.stringify(header), ...rest].join("\n"))]);
    expect(live).toThrow(/payload version 20/);
    expect(read().sourceState.sourceMode).toBe(sourceMode);
    delete header.source.sourceMode;
    expect(read).toThrow("invalid source mode");
    header.schemaVersion = 19;
    header.source.criticalSourceFailures = source.dlYieldsAvailable
      ? ["defillama-protocols"] : ["defillama-yields", "defillama-protocols"];
    expect(live).toThrow(/payload version 19/);
    expect(read().sourceState).toMatchObject({
      sourceMode: source.dlYieldsAvailable ? "full" : "yields-absent", criticalSourceFailures: ["defillama-protocols"],
    });
  });

  it("rejects a legacy header or pool relabelled as native", () => {
    expect(() => encode({ ...sourceState(), sourceMode: "full" }, poolState(0))).toThrow(/Cannot stage legacy/);
    const [chunk] = encode(sourceState(), poolState(1));
    for (const value of ['"sourceMode":"full"', '"sourceMode":"native","dlYieldsAvailable":false']) {
      expect(() => decode([withPayload(chunk!.payload.replace('"sourceMode":"native"', value))])).toThrow(/invalid native/);
    }
    expect(() => decode([withPayload(chunk!.payload.replace('"observation":{', '"observation":{"sourceFamily":"dl",'))])).toThrow(/retired price/);
    expect(() => decode([withPayload(chunk!.payload.replace('"source":"direct_api"', '"source":"dl"'))])).toThrow(/retired pool/);
  });

  it("rejects missing chunks, unknown records and lanes, and non-finite values", async () => {const harness = openDatabase(), stored = await persistAt(harness.db, 20_000); harness.sqlite.prepare("DELETE FROM dex_liquidity_scoring_stage_chunks WHERE generation_id = ? AND chunk_index = 0").run(stored.generationId);
    await expect(loadAt(harness.db, 20_000, 20_360)).rejects.toThrow("missing chunk"); const base = encode(sourceState(), poolState(0)); expect(base).toHaveLength(1); expect(() => decode([withPayload(`${base[0]!.payload}\n${JSON.stringify({ kind: "garbage" })}`)])).toThrow("unknown record kind");
    expect(() => decode([withPayload(`${base[0]!.payload}\n${JSON.stringify({ kind: "target", lane: "bogus", key: "bad", target: { bad: true } })}`)])).toThrow("unknown target lane"); const [header, ...rest] = base[0]!.payload.split("\n"), legacyHeader = JSON.parse(header!);
    delete legacyHeader.source.primaryPrices; expect(decode([withPayload([JSON.stringify(legacyHeader), ...rest].join("\n"))]).sourceState.primaryPriceById).toBeUndefined();
    for (const primaryPrices of [null, {}, [["bad", 0]], [["bad", -1]], [["bad"]], [["same", 1], ["same", 2]]]) {const invalidHeader = JSON.parse(header!); invalidHeader.source.primaryPrices = primaryPrices; expect(() => decode([withPayload([JSON.stringify(invalidHeader), ...rest].join("\n"))])).toThrow(/primary price/);}
    for (const schemaVersion of [1, 2, 3, 4, 5, 6, 12, 13, 14, 15, 18]) {
      expect(() => decode([withPayload([JSON.stringify({ ...JSON.parse(header!), schemaVersion }), ...rest].join("\n"))])).toThrow(`payload version ${schemaVersion}`);}
    const missingClockHeader = JSON.parse(header!); delete missingClockHeader.pool.registryEvaluatedAtSec; expect(() => decode([withPayload([JSON.stringify(missingClockHeader), ...rest].join("\n"))])).toThrow("registryEvaluatedAtSec"); const invalidPool = poolState(1); invalidPool.metrics.get("major")!.pools[0]!.tvlUsd = Number.NaN; expect(() => encode(sourceState(), invalidPool)).toThrow("non-finite");});
  it("deletes consumed stages on the next bounded pass and abandons only rows older than two hours", async () => {const harness = openDatabase(), nowSec = 100_000, cutoff = nowSec - 2 * 60 * 60;
    const insertStage = harness.sqlite.prepare("INSERT INTO dex_liquidity_scoring_stages (generation_id, schema_version, state, source_slot_started_at, sync_started_at, created_at, expected_chunk_count, written_chunk_count, expected_record_count, payload_bytes) VALUES (?, 1, ?, ?, ?, ?, 3, 3, 3, 6)");
    const insertChunk = harness.sqlite.prepare("INSERT INTO dex_liquidity_scoring_stage_chunks (generation_id, chunk_index, payload_json, payload_bytes, record_count, created_at) VALUES (?, ?, '{}', 2, 1, ?)");
    const seed = (id: string, state: string, at: number, slot: number) => {insertStage.run(id, state, slot, slot, at);
      for (let i = 0; i < 3; i++) insertChunk.run(id, i, at);};
    seed("consumed-a", "consumed", cutoff + 100, 1); seed("consumed-b", "consumed", cutoff + 101, 2); seed("consumed-c", "consumed", cutoff + 102, 3); seed("ready-old", "ready", cutoff - 1, 4); seed("failed-old", "failed", cutoff - 2, 5);
    seed("ready-boundary", "ready", cutoff, 6); seed("writing-recent", "writing", nowSec - 60, 7); seed("current-ready", "ready", cutoff - 100, 8); expect(await pruneScoringStages(harness.db, "current-ready", nowSec)).toMatchObject({ cutoff, deletedChunkRows: 6, deletedStageRows: 2, deletedRows: 8, error: null });
    expect((await pruneScoringStages(harness.db, "current-ready", nowSec)).deletedStageRows).toBe(2); expect((await pruneScoringStages(harness.db, "current-ready", nowSec)).deletedStageRows).toBe(1); expect(harness.sqlite.prepare("SELECT generation_id FROM dex_liquidity_scoring_stages ORDER BY generation_id").all().map((row) => row.generation_id)).toEqual(["current-ready", "ready-boundary", "writing-recent"]);
  });
  it("reports scoring-stage cleanup errors without throwing", async () => {const db = makeNoopD1({ prepare: () => ({ bind: () => ({ run: async () => { throw new Error("scoring-stage retention unavailable"); } }) }) }); expect(await pruneScoringStages(db, "current-ready", 100_000)).toMatchObject({ deletedRows: 0, error: "scoring-stage retention unavailable" });});
  it("quarantines malformed staged price observations per coin without aborting sibling assets", () => {const source = sourceState();
    source.priceObservations = new Map([["stusds-sky", [{price: 1.07, tvl: 2_500_000, chain: "ethereum", protocol: "curve", sourceFamily: "direct_api",
        identityConfidence: "exact", poolKey: "ethereum:0x2c7c98a3b1582d83c43987202aeff638312478ae", observedAt: 19_900, curveNavSpotQuote: {
          policyId: "curve-stableswap-ng-nav-spot", poolId: "ethereum:0x2c7c98a3b1582d83c43987202aeff638312478ae",
          blockNumber: 26_500_642, blockHash: `0x${"11".repeat(32)}`, poolRatioObservedAt: 19_900, quoteMarkObservedAt: 19_900,
          captureEvaluatedAtSec: 19_940, sourceGenerationId: "dex-stage:fixture", admissionMode: "sole-venue",},}]],
      ["usdc-circle", [{ price: 1, tvl: 5_000_000, chain: "ethereum", protocol: "uniswap-v3", sourceFamily: "direct_api", poolKey: "ethereum:0x0000000000000000000000000000000000000005", observedAt: 19_950 }]],]);
    const decoded = decode(encode(source, poolState(1)).map((c) => ({ ...c, payload: c.payload.replace('"observedAt":19900', '"observedAt":"bad"') }))); expect(decoded.sourceState.priceObservations.get("stusds-sky")).toEqual([]);
    expect(decoded.sourceState.priceObservations.get("usdc-circle")).toHaveLength(1); expect(decoded.sourceState.curveNavStageRejections).toEqual([{ stablecoinId: "stusds-sky", poolKey: "ethereum:0x2c7c98a3b1582d83c43987202aeff638312478ae", chain: "ethereum", reason: "invalid-clock" }]);});
  it("preserves later-coin evictions across >512 noisy keys via per-metric slots and round-robin orphans", () => {const drain = "usde-ethena|ethereum:0x" + "aa".repeat(32); const flood = [...Array.from({ length: 520 }, (_, i) => `usdc-circle|base:0x${i.toString(16).padStart(40, "0")}`), drain];
    const orphanOut = decode([...encodeChunks(sourceState(), poolState(0), MAX_CHUNK_BYTES, false, [], flood)]); expect(orphanOut.evictedPricingOnlyKeys).toContain(drain); expect(orphanOut.evictedPricingOnlyKeys.length).toBe(512); const withMetrics = poolState(0);
    withMetrics.metrics.set("usdc-circle", { stablecoinId: "usdc-circle", symbol: "USDC", pools: [] }); withMetrics.metrics.set("usde-ethena", { stablecoinId: "usde-ethena", symbol: "USDe", pools: [] }); const metricOut = decode([...encodeChunks(sourceState(), withMetrics, MAX_CHUNK_BYTES, false, [], flood)]); expect(metricOut.evictedPricingOnlyKeys).toContain(drain);
    expect(metricOut.evictedPricingOnlyKeys.length).toBe(65);});
  it("waits out a 10-second resource window and paces slow chunk batches in flushChunks", async () => {vi.useFakeTimers();
    try {const { db } = openDatabase(); const windowErr = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window"); let chunkBatchCalls = 0;
      const wrappedDb = makeNoopD1({prepare: (sql: string) => db.prepare(sql), batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
          if (stmts.length === WRITE_BATCH_SIZE) { chunkBatchCalls++; if (chunkBatchCalls === 1) throw windowErr; vi.setSystemTime(Date.now() + 250); }
          return db.batch<T>(stmts);},});
      const pending = persistAt(wrappedDb, 1_780_000_000, 1_800); await vi.advanceTimersByTimeAsync(9_999); expect(chunkBatchCalls).toBe(1); await vi.runAllTimersAsync(); expect((await pending).chunkCount).toBeGreaterThan(WRITE_BATCH_SIZE); expect(chunkBatchCalls).toBeGreaterThanOrEqual(2);} finally { vi.useRealTimers(); }});});
describe("DEX source-slot lifecycle", () => {it.each([["writing", true, null, false, "wait"], ["failed", true, null, true, "wait"], ["failed", false, null, false, "recover"], ["missing", false, null, true, "recover"],
    ["ready", false, null, false, "consume"], ["consumed", false, "dex-liquidity-10", false, "reuse"], ["ready", false, "dex-liquidity-10", false, "reuse"],
  ] as const)("decides source state %s with live=%s and accepted=%s", (manifestState, activeStageRun, accepted, expired, action) => {
    expect(decideDexLiquiditySourceSlot({ manifestState, activeStageRun, syncStartedAt: 10, lastStageRunStatus: null }, accepted, expired)).toMatchObject({ action });});
  it.each([16, 46])("maps the :%i consumer to the same hour's :10 producer", (minute) => {
    expect(dexLiquidityStageSourceSlotForConsumerSlot(Date.UTC(2026, 9, 18, 10, minute) / 1000)).toBe(Date.UTC(2026, 9, 18, 10, 10) / 1000);});});
