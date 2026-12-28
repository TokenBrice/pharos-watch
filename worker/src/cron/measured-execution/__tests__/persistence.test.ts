import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { createDexMeasuredValuationAdmission, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, hasCurveFiatMarketValuation } from "../valuation-admission";
import { buildFxReferenceClosureMarks } from "../../../lib/dex-api-token-pricing";
import { buildMeasuredExecutionTargetValue } from "../inventory";
import { captureNativeDexPublisherFence, publishNativeDexGeneration, pruneNativeDexGenerations } from "../native-generation-store";
import { joinDexMeasuredExecutionEvidence } from "../join";
import { CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, encodeCurveCryptoSwapGetDy } from "../curve-cryptoswap";
import { DEX_MEASURED_FRESHNESS_MAX_SEC, validateDexMeasuredExecutionProfile, type DexMeasuredExecutionTarget as MeasuredTarget } from "@shared/types/measured-execution";
import { isOperationalDexMeasuredFailure, loadLatestPublishedDexMeasuredQuoteEvidence, materializeDexMeasuredQuoteProfile } from "../evidence-reader";
import { DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES, DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES, streamTargetCohortRows, packMeasuredCohortParts, utf8ByteLength, type PersistedMeasuredQuoteCohortRecord } from "../cohort-store";
import { publishDexMeasuredQuoteGeneration, publishDexMeasuredTargetInventory, pruneDexMeasuredExecutionGenerations, loadLatestPublishedDexMeasuredTargets, loadPricingProbeTargets, PRICING_CATALOG_TTL_SEC, rememberPricingProbeTargets, loadAeroPricingCarry, rememberAeroPricingProbeTargets, loadPositiveEmptyPoolQuarantines, readPositiveEmptyPoolProof, DEX_MEASURED_EMPTY_POOL_REPROBE_SEC } from "../persistence";
import { buildDexMeasuredExecutionProfile } from "../profiles";
import { aeroTarget, makeV3Target } from "./measured-execution.test-support";
import { makeJoinPool, makeObservationHistory } from "./join.test-support";
import { databases, evidenceDb, failedQuote, fixtureProfile, fixtureTarget, lkgProfile, loadEvidenceAt2010, readNativePublication, makeNativeGenerationFixture as generation, NATIVE_TEST_PROFILE as PROFILE, patchQuoteCohorts, quoteIdentity, seedGeneration, seedMeasuredProducerAttempt, seedTargetCandidate } from "./persistence.test-support";
afterEach(() => databases.closeAll());
const quoteCohorts = "dex_measured_execution_quote_cohorts", targetCohorts = "dex_measured_execution_target_cohorts", ledger = "surface_publication_generations";
const cycles = (completeProducerCycleCount: number, successfulObservationCount: number) => ({ completeProducerCycleCount, successfulObservationCount });
const latestFailure = { status: "failed", resolution: "latest" }, latestQuoteId = "quote-generation-latest", lastGood = { status: "measured", resolution: "last-known-good" };
const iso = (s: string) => Date.parse(s) / 1000, CLOSED_AT = iso("2026-11-14T01:00:00Z"), CLOSED_EUR = "eurc-circle", CLOSED_CK = "coingecko+kraken";
type Mark = NonNullable<MeasuredTarget["tokenIn"]["marketMark"]>;
const closedMark = (source = CLOSED_CK, id = CLOSED_EUR, priceUsd = 1): Mark => ({ stablecoinId: id, priceUsd, observedAtSec: CLOSED_AT - 60, source, observedAtMode: "upstream" });
const closedAdmission = (now: number, xs: Array<[string, Mark]>) => createDexMeasuredValuationAdmission(now, new Set(), new Map(xs));
type QuoteInput = Parameters<typeof publishDexMeasuredQuoteGeneration>[0];
const readEvidence = (db: D1Database, clock: number, options?: Parameters<typeof loadLatestPublishedDexMeasuredQuoteEvidence>[3]) => loadLatestPublishedDexMeasuredQuoteEvidence(db, clock, undefined, options);
const entryFor = (evidence: Awaited<ReturnType<typeof readEvidence>>, target: MeasuredTarget) => evidence?.byTargetId.get(target.targetId);
const latestEntry = async (db: D1Database, target: MeasuredTarget) => entryFor(await loadEvidenceAt2010(db), target);
const ethereumTarget = () => fixtureTarget("ethereum"), openEthereum = () => ({ ...databases.open(), target: ethereumTarget() });
const publishTargets = (db: D1Database, targets: MeasuredTarget[], capturedAt = 1_000) => publishDexMeasuredTargetInventory({ db, targets, capturedAt });
async function stageTargets(db: D1Database, targets: MeasuredTarget[], capturedAt = 1_000) { const { generationId } = await publishTargets(db, targets, capturedAt); return { generationId, targets, publishedAt: capturedAt }; }
async function stageEthereum(capturedAt = 1_000) { const fixture = openEthereum(); return { ...fixture, inventory: await stageTargets(fixture.db, [fixture.target], capturedAt) }; }
const fail = (target: MeasuredTarget, failureReason = "pool-revert", rawPayload?: unknown) => ({ target, status: "failed" as const, failureReason, ...(rawPayload === undefined ? {} : { rawPayload }) });
const profileRow = (target: MeasuredTarget, inventoryId: string, generationId: string, quotedAt: number) => ({ target, profile: fixtureProfile(target, quoteIdentity(inventoryId, generationId, quotedAt)) });
const measured = (...args: Parameters<typeof profileRow>) => ({ ...profileRow(...args), status: "measured" as const });
const latestMeasured = (target: MeasuredTarget) => ({ status: "measured" as const, failureReason: null, profile: fixtureProfile(target, quoteIdentity("target-generation-latest", latestQuoteId, 2_000)) });
const lastKnownGood = (target: MeasuredTarget) => [{ target, profile: lkgProfile(target) }];
const failureDb = (target: MeasuredTarget, reason: string, historical: Parameters<typeof evidenceDb>[0]["historical"]) => evidenceDb({ target, latest: failedQuote(reason), historical }).db;
const priorRevert = () => { const target = ethereumTarget(); return { ...evidenceDb({ target, latest: failedQuote("pool-revert") }), target }; };
const targetCoins = (...targets: MeasuredTarget[]) => new Map(targets.map((target) => [target.targetId, target.stablecoinId]));
const targetBatch = (prefix: string, length: number) => Array.from({ length }, (_, index) => fixtureTarget(`${prefix}-${index}`));
const publishQuotes = (db: D1Database, generationId: string, targetGeneration: QuoteInput["targetGeneration"], quotedAt: number, outcomes: QuoteInput["outcomes"]) => publishDexMeasuredQuoteGeneration({ db, generationId, targetGeneration, quotedAt, outcomes });
const emptyProof = (target: MeasuredTarget, sourceQuoteGenerationId: string, fill = "22", observedAtSec = 1_700, blockNumber = 12, sqrtPriceX96 = "1") => ({
  adapterProfileId: target.adapterProfileId, targetId: target.targetId, emptyPoolObservation: { observedAtSec, sourceQuoteGenerationId, blockNumber, poolId: `0x${fill.repeat(32)}`, liquidity: "0", sqrtPriceX96 },
  reprobeEligibleAtSec: observedAtSec + DEX_MEASURED_EMPTY_POOL_REPROBE_SEC, reused: false,});
const quoteRecords = (sqlite: DatabaseSync, generationId: string) => (sqlite.prepare(`SELECT payload_json FROM ${quoteCohorts} WHERE generation_id = ?`).all(generationId) as Array<{ payload_json: string }>).flatMap((row) => JSON.parse(row.payload_json) as PersistedMeasuredQuoteCohortRecord[]);
const cohortCount = (sqlite: DatabaseSync, kind: "quote" | "target") => sqlite.prepare(`SELECT COUNT(*) AS count FROM dex_measured_execution_${kind}_cohorts`).get()!.count;
const expectRowCount = (sqlite: DatabaseSync, table: string, n: number, where = "") => expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get(), table).toEqual({ n });
const prunedTargets = (deletedTargetRows: number, deletedGenerationRows: number) => ({ deletedTargetRows, deletedGenerationRows, error: null });
const prunedRows = (deletedQuoteRows: number, deletedTargetRows: number, deletedGenerationRows: number) => ({ deletedQuoteRows, ...prunedTargets(deletedTargetRows, deletedGenerationRows) });
describe("measured execution publication", () => {it("classifies StableSwap transport outages as operational but not semantic drift", () => {
    for (const r of ["rpc-failure", "block-timestamp-unavailable", "runtime-code-unavailable", "registry-code-unavailable", "block-header-unavailable", "factory-code-unavailable", "ng-kill-probe-unavailable", "admission-coin-group-oversized", "dependency-code-unavailable", "quoter-rpc-unavailable"]) expect(isOperationalDexMeasuredFailure(r)).toBe(true);
    for (const r of ["ng-kill-method-not-proven-absent", "runtime-code-absent", "registry-code-absent", "pool-manager-code-absent", "state-view-code-absent", "quoter-code-absent", "code-absent", "block-header-mismatch", "block-hash-invalid", "factory-code-absent", "factory-code-hash-mismatch", "factory-membership-mismatch", "runtime-code-hash-mismatch", "registry-membership-mismatch", "pool-revert"]) expect(isOperationalDexMeasuredFailure(r)).toBe(false);
  });
  it("rejects empty target and quote generations before touching the publication pointer", async () => {const prepare = vi.fn(), db = { prepare } as Pick<D1Database, "prepare"> as D1Database;
    await expect(publishTargets(db, [], 1_700_000_000)).rejects.toThrow("empty DEX measured target generation");
    await expect(publishDexMeasuredQuoteGeneration({ db, targetGeneration: { generationId: "targets", targets: [], publishedAt: 1_700_000_000 }, outcomes: [], quotedAt: 1_700_000_100 })).rejects.toThrow("empty DEX measured quote generation");
    expect(prepare).not.toHaveBeenCalled();});});
describe("measured execution durable publication", () => {const pubGen = (db: D1Database, id: string, at: number) =>
    db.prepare("INSERT INTO dex_liquidity_publication_generations(generation_id,started_at,state,expected_row_count,written_row_count,current_row_count,created_at,published_at) VALUES(?,?,'published',1,1,1,?,?)").bind(id, at, at, at).run();
  it("preserves the original Slipstream generation and expiry across carried inventory", async () => {const { db } = databases.open();
    const target = aeroTarget({ chain: "base", pricingFactoryAddress: "0x9cb220581b91b0c83223012fe69688b92ad07a76" });
    const { generationId } = await publishTargets(db, [target]);
    await publishTargets(db, [{ ...target, carriedFromSnapshot: true }], target.capturedAt + 3600);
    const expiry = target.capturedAt + PRICING_CATALOG_TTL_SEC;
    const rows = await loadPricingProbeTargets(db, expiry);
    expect(rows.telemetry.expired).toBe(0);
    expect(rows.targets).toEqual([target]);
    expect(rows.generationByTargetId.get(target.targetId)).toBe(generationId);
    expect((await loadPricingProbeTargets(db, expiry + 1)).targets).toEqual([]);
    const badDb = { prepare: (sql: string) => sql.includes("cache") ? db.prepare(sql) : (() => { throw new Error("d1-down"); })() } as unknown as D1Database;
    const poTarget = makeV3Target({ stablecoinId: "usd0-usual", capturedAt: expiry, tokenIn: { ...target.tokenIn, trackedAssetId: "usd0-usual" } });
    await rememberPricingProbeTargets(db, "liq", [poTarget], expiry);
    expect((await loadPricingProbeTargets(badDb, expiry)).telemetry).toMatchObject({ status: "partial", laneFailures: ["measured-active-read-error", "measured-shadow-read-error"] });
    expect((await loadPricingProbeTargets(db, expiry)).targets.some((x) => x.stablecoinId === "usd0-usual")).toBe(true);
    await rememberPricingProbeTargets(db, "liq2", [], expiry + 1, undefined, [`usd0-usual|${poTarget.poolId}`]);
    expect((await loadPricingProbeTargets(db, expiry + 1)).targets.some((x) => x.stablecoinId === "usd0-usual")).toBe(false);
    const write = (t: MeasuredTarget[]) => rememberAeroPricingProbeTargets(db, "dex-liquidity-2000", t, 2000);
    const read = () => loadPricingProbeTargets(db, 5000, undefined, new Set(["usdt-tether"]));
    const valid = aeroTarget();
    expect(await write([valid, { ...valid, tickSpacing: 32768 }, { ...valid, protocol: "aero" }, aeroTarget({ pricingFactoryAddress: valid.tokenIn.address })])).toBe("invalid-descriptor");
    expect((await read()).telemetry).toMatchObject({ status: "ok", aeroPricing: "missing-generation" });
    expect((await loadAeroPricingCarry(db, ["aero-slipstream-api"], 5000))?.entries).toEqual([]);
    await pubGen(db, "dex-liquidity-2000", 2000);
    expect((await read()).generationByTargetId.get(valid.targetId)).toBe("dex-liquidity-2000");
    await db.prepare("UPDATE cache SET value='!' WHERE key='dex-measured-aero-pricing-catalog:v1'").run();
    expect((await read()).telemetry).toMatchObject({ status: "partial", aeroPricing: "read-error" });
    await db.prepare("DROP TABLE cache").run();
    expect(await write([])).toBe("write-error");});
  it("carries failed Aero chains and fences withdrawn pools", async () => {const { db, sqlite } = databases.open(), eth = aeroTarget(), source = "aero-slipstream-api";
    const eth2 = aeroTarget({ poolId: "ethereum:0x" + "9".repeat(40) }), eth3 = aeroTarget({ poolId: "ethereum:0x" + "8".repeat(40) });
    const base = aeroTarget({ chain: "base", pricingFactoryAddress: "0x9cb220581b91b0c83223012fe69688b92ad07a76" });
    const id = (n: number) => "dex-liquidity-" + n;
    const publish = async (at: number, targets: MeasuredTarget[], failure = "", observed?: string[], noCarry = false) => {const prior = await loadAeroPricingCarry(db, [failure], at);
      await pubGen(db, id(at), at);
      return rememberAeroPricingProbeTargets(db, id(at), targets, at, undefined, prior, observed, noCarry);};
    const read = (at = 5000) => loadPricingProbeTargets(db, at);
    await publish(1000, [eth, eth2, eth3, base]);
    expect(await publish(2000, [], source)).toBe("source-unavailable");
    expect((await read()).targets).toEqual([eth, eth2, eth3, base]);
    expect(await publish(3000, [{ ...base, capturedAt: 3000 }, { ...eth2, capturedAt: 3000 }], source + ":ethereum", [eth2.poolId, eth3.poolId])).toBe("partial");
    expect(await read()).toMatchObject({ targets: [{ capturedAt: 3000 }, { capturedAt: 3000 }, { capturedAt: 1000 }],
      generationByTargetId: new Map([[eth.targetId, id(1000)], [eth2.targetId, id(3000)], [base.targetId, id(3000)]]) });
    expect((await read(88000)).telemetry).toMatchObject({ expired: 1, invalid: 0 });
    sqlite.exec("UPDATE cache SET value=json_insert(value,'$.targets[#]',0) WHERE key='dex-measured-aero-pricing-catalog:v1'");
    expect((await read(88000)).telemetry).toMatchObject({ expired: 1, invalid: 1, aeroPricing: "invalid-descriptor" });
    sqlite.exec("CREATE TRIGGER fail BEFORE UPDATE ON cache BEGIN SELECT raise(FAIL,'down'); END");
    expect(await publish(4000, [])).toBe("write-error");
    expect(await read()).toMatchObject({ targets: [], telemetry: { aeroPricing: "stale-generation" } });
    sqlite.exec("DROP TRIGGER fail");
    expect(await publish(5000, [])).toBe("ok");
    sqlite.prepare("INSERT OR REPLACE INTO cache(key,value,updated_at) VALUES('dex-measured-pricing-only-catalog:v1',?,?)")
      .run(JSON.stringify([{ target: aeroTarget({ capturedAt: 5000 }), generationId: id(5000) }]), 5000);
    expect(await read()).toMatchObject({ targets: [], telemetry: { aeroPricing: "ok", pricingOnly: "ok" } });
    sqlite.prepare("UPDATE cache SET value='!' WHERE key='dex-measured-pricing-only-catalog:v1'").run();
    expect(await read()).toMatchObject({ targets: [], telemetry: { status: "read-error", aeroPricing: "ok", pricingOnly: "read-error" } });
    await publish(6000, [eth, base]);
    expect(await read(6000)).toMatchObject({ targets: [{ targetId: eth.targetId }, { targetId: base.targetId }], telemetry: { status: "partial", aeroPricing: "ok", pricingOnly: "read-error" } });
    sqlite.exec("DELETE FROM cache WHERE key='dex-measured-pricing-only-catalog:v1'");
    expect(await publish(7000, [{ ...base, capturedAt: 7000 }], source + ":ethereum", undefined, true)).toBe("carry-disabled");
    expect((await read(7000)).targets).toEqual([{ ...base, capturedAt: 7000 }]);});
  it("matches a closed-session leg from inventory through published quote history before scoring", async () => {
    const { db } = databases.open(), at = CLOSED_AT, mark = closedMark(), { stablecoinId: _stablecoinId, ...rawMark } = mark;
    const marketMarks = new Map([[CLOSED_EUR, rawMark]]), base = ethereumTarget();
    const target = buildMeasuredExecutionTargetValue({ ...base, capturedAt: at, tokenOut: { ...base.tokenOut, trackedAssetId: CLOSED_EUR, symbol: "EURC" } }, { tokenOut: Object.assign(new Map([[CLOSED_EUR, 1]]), { marketMarks }) });
    await publishTargets(db, [target], at);
    const inventory = (await loadLatestPublishedDexMeasuredTargets(db))!, [quotedTarget] = inventory.targets, identity = quoteIdentity(inventory.generationId, "closed-quote", at + 60);
    await publishQuotes(db, identity.quoteGenerationId, inventory, identity.quotedAt, [{ target: quotedTarget!, status: "measured", profile: fixtureProfile(quotedTarget!, identity) }]);
    const entry = entryFor(await readEvidence(db, at + 90), target)!;
    expect(entry.observationHistory?.valuationObservations).toEqual([{ quoteGenerationId: identity.quoteGenerationId, quotedAt: identity.quotedAt, targetCapturedAt: at, tokenOut: mark }]);
    const admission = closedAdmission(at + 90, [[CLOSED_EUR, mark]]);
    expect(admission.rejectsQuotedTarget(entry.quotedTarget, entry.observationHistory)).toBe(false);
    const olderMark = { ...mark, observedAtMode: undefined }, history = entry.observationHistory!;
    expect(admission.rejectsQuotedTarget({ ...quotedTarget!, tokenOut: { ...quotedTarget!.tokenOut, marketMark: olderMark } }, history)).toBe(true);
    expect(admission.rejectsQuotedTarget(entry.quotedTarget, { ...history, valuationObservations: history.valuationObservations!.map((row) => ({ ...row, tokenOut: olderMark })) })).toBe(true);
    expect(admission.rejectsQuotedTarget(entry.quotedTarget)).toBe(true);
    const revised = closedAdmission(at + 90, [[CLOSED_EUR, { ...mark, observedAtSec: at }]]), rejectsHistory = revised.rejectsQuotedTarget.bind(revised, entry.quotedTarget);
    expect(rejectsHistory(history)).toBe(false);
    const prior = { ...history.valuationObservations![0]!, quoteGenerationId: "prior", quotedAt: at - 900, targetCapturedAt: at - 3000, tokenOut: { ...mark, observedAtSec: at - 3060, priceUsd: 1.002 } };
    type StoredMark = Omit<typeof prior.tokenOut, "observedAtMode"> & { observedAtMode?: "upstream"; corroboration?: "multi-source" };
    const historyWith = (tokenOut: StoredMark) => ({ ...history, ...cycles(2, 2), consecutiveSuccessCount: 2, valuationObservations: [...history.valuationObservations!, { ...prior, tokenOut }] });
    expect(rejectsHistory(historyWith(prior.tokenOut))).toBe(false);
    const { observedAtMode: _mode, ...fetchedClock } = prior.tokenOut;
    expect(rejectsHistory(historyWith({ ...fetchedClock, corroboration: "multi-source" }))).toBe(false);
    expect(rejectsHistory(historyWith(fetchedClock))).toBe(true);
    const fixing = iso("2026-11-13T13:10:00Z");
    const fxMarks = buildFxReferenceClosureMarks(new Map(), { rates: { peggedEUR: 1.09 }, type: "fresh", updatedAt: fixing, updatedAtByPeg: { peggedEUR: fixing }, typeByPeg: { peggedEUR: "fresh" }, sourceModeByPeg: { peggedEUR: "live" }, sourceCadenceByPeg: { peggedEUR: "business-daily" }, sourceDateByPeg: { peggedEUR: "2026-11-13" } }, at, ["eurcv-societe-generale-forge"]);
    const fxTarget = buildMeasuredExecutionTargetValue({ ...base, capturedAt: at, tokenOut: { ...base.tokenOut, trackedAssetId: "eurcv-societe-generale-forge", symbol: "EURCV", referencePriceUsd: 1.09 } }, { tokenOut: Object.assign(new Map<string, number>(), { marketMarks: fxMarks }) });
    expect(fxTarget.tokenOut.marketMark).toMatchObject({ source: "fx-reference:peggedEUR" });
    expect(createDexMeasuredValuationAdmission(at + 90, new Set(), fxMarks).rejectsStagedTarget(fxTarget)).toBe(false);
    const quoteBeforeTarget = historyWith(prior.tokenOut);
    quoteBeforeTarget.valuationObservations[1]!.quotedAt = prior.targetCapturedAt - 1;
    expect(rejectsHistory(quoteBeforeTarget)).toBe(true);
    for (const overrides of [{ source: "other" }, { stablecoinId: "other" }, { observedAtSec: at - 899 }, { observedAtSec: iso("2026-11-13T21:59:59Z") }]) {
      expect(rejectsHistory(historyWith({ ...prior.tokenOut, ...overrides }))).toBe(true);}});
  it("records the supplemental producer on the shared active quote surface", async () => {const { db, sqlite, target, inventory: targetGeneration } = await stageEthereum();
    await publishDexMeasuredQuoteGeneration({ db, targetGeneration, outcomes: [fail(target)], generationId: "supplemental-quotes", quotedAt: 1_060, producerScheduleKey: "halfHourlyMeasuredExecutionSupplemental" });
    expect(sqlite.prepare(`SELECT surface, producer_schedule_key, producer_job, producer_path, state FROM ${ledger} WHERE generation_id = ?`).get("supplemental-quotes")).toEqual({
      surface: "dex-measured-execution-quotes", producer_schedule_key: "halfHourlyMeasuredExecutionSupplemental",
      producer_job: "sync-cl-exit-depth", producer_path: "halfHourlyMeasuredExecutionSupplemental", state: "published",});});
  it("retains the original empty-read clock and clears quarantine on the latest non-empty outcome", async () => {const { db, sqlite, target, inventory: targetGeneration } = await stageEthereum();
    const quarantine = (scope: "active" | "shadow" = "active", id = target.targetId) => loadPositiveEmptyPoolQuarantines(db, scope, [id]);
    const proof = emptyProof(target, "empty-first", "11", 1_060, 123, "10");
    await publishQuotes(db, "empty-first", targetGeneration, 1_060, [fail(target, "pool-uninitialized-or-empty", proof)]);
    expect((await quarantine()).get(target.targetId)).toEqual(proof);
    expect([await quarantine("shadow"), await quarantine("active", "not-current")]).toEqual([new Map(), new Map()]);
    await publishQuotes(db, "empty-reused", targetGeneration, 1_800, [{ ...fail(target, "pool-uninitialized-or-empty", { ...proof, reused: true }), observedThisRun: false }]);
    expect([(await quarantine()).get(target.targetId)?.emptyPoolObservation.observedAtSec, quoteRecords(sqlite, "empty-reused")[0]?.quotedAt]).toEqual([1_060, null]);
    await publishQuotes(db, "refilled", targetGeneration, 2_000, [measured(target, targetGeneration.generationId, "refilled", 2_000)]);
    expect(await quarantine()).toEqual(new Map());
    expect([readPositiveEmptyPoolProof({ ...proof, reprobeEligibleAtSec: proof.reprobeEligibleAtSec + 1 }), readPositiveEmptyPoolProof({ ...proof, emptyPoolObservation: { ...proof.emptyPoolObservation, liquidity: "malformed" } })]).toEqual([null, null]);
  });
  it("skips cohort blob reads when all in-window generations record positiveEmptyPoolCount === 0 and respects the published_at cutoff", async () => {
    const { db, target, inventory: targetGeneration } = await stageEthereum(10_000);
    await publishQuotes(db, "old-empty", targetGeneration, 10_060, [fail(target, "pool-uninitialized-or-empty", emptyProof(target, "old-empty", "22", 10_060, 100, "0"))]);
    const recentQuotedAt = 10_060 + DEX_MEASURED_EMPTY_POOL_REPROBE_SEC + 600;
    await publishQuotes(db, "recent-clean", targetGeneration, recentQuotedAt, [measured(target, targetGeneration.generationId, "recent-clean", recentQuotedAt)]);
    const cohortSqlReads: string[] = [];
    const spyingDb = { ...db, prepare(sql: string) { if (sql.includes(`FROM ${quoteCohorts}`) || sql.includes(`CROSS JOIN ${quoteCohorts}`)) cohortSqlReads.push(sql); return db.prepare(sql); } } as D1Database;
    expect(await loadPositiveEmptyPoolQuarantines(spyingDb, "active", [target.targetId], undefined, targetCoins(target), recentQuotedAt + 60)).toEqual(new Map());
    expect(cohortSqlReads.every((sql) => sql.includes(`FROM ${ledger}`))).toBe(true);});
  function profileFor(inventory: QuoteInput["targetGeneration"], target = inventory.targets[0]!) {return fixtureProfile(target, { targetGenerationId: inventory.generationId });}
  it("persists profiles only for measured outcomes and raw payloads only for failures", async () => {const { db, sqlite, target: measuredTarget } = openEthereum(), failedTarget = fixtureTarget("base");
    const inventory = await stageTargets(db, [measuredTarget, failedTarget]), profile = profileFor(inventory);
    await publishQuotes(db, "quote-generation", inventory, 1_060, [{ target: measuredTarget, status: "measured", profile, rawPayload: { secret: "discard" } },
      fail(failedTarget, "pool-revert", { reason: "execution reverted" }),]);
    const recs = quoteRecords(sqlite, "quote-generation").sort((a, b) => a.chain.localeCompare(b.chain));
    expect(recs.map((r) => ({ target_id: r.targetId, profile: r.profile, rawPayload: r.rawPayload }))).toEqual([{ target_id: failedTarget.targetId, profile: null, rawPayload: { reason: "execution reverted" } },
      { target_id: measuredTarget.targetId, profile, rawPayload: null },]);
    expectRowCount(sqlite, "dex_measured_execution_quotes", 0);
    expect(JSON.parse((sqlite.prepare(`SELECT validation_summary_json FROM ${ledger} WHERE generation_id = 'quote-generation'`).get() as { validation_summary_json: string }).validation_summary_json).storageFormat).toBe("cohort-json");
    const evidence = await loadEvidenceAt2010(db);
    expect(entryFor(evidence, measuredTarget)?.profile).toEqual(profile);
    expect(entryFor(evidence, failedTarget)).not.toHaveProperty("rawPayload");});
  it("publishes a complete quote generation when the post-insert COUNT readback hits transient D1 overload", async () => {
    const opened = await stageEthereum(), { target, inventory } = opened, profile = profileFor(inventory);
    let overloaded = false;
    const flakyDb = { ...opened.db, prepare(sql: string) {
      if (!overloaded && sql.includes(`FROM ${quoteCohorts} WHERE generation_id = ?`)) { overloaded = true; throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."); }
      return opened.db.prepare(sql);} } as D1Database;
    await publishQuotes(flakyDb, "quote-generation", inventory, 1_060, [{ target, status: "measured", profile }]);
    expect(overloaded).toBe(true);
    expect(opened.sqlite.prepare(`SELECT state, published_rows FROM ${ledger} WHERE generation_id = 'quote-generation'`).get()).toEqual({ state: "published", published_rows: 1 });});
  it("reconstructs sparse and all-deferred generations and rejects a tampered manifest", async () => {
    const { db, sqlite } = databases.open(), targets = [ethereumTarget(), fixtureTarget("base")], inventory = await stageTargets(db, targets), profile = profileFor(inventory);
    for (const allDeferred of [false, true]) {const generationId = allDeferred ? "all-deferred" : "quote-generation";
      await publishQuotes(db, generationId, inventory, allDeferred ? 1_100 : 1_060, targets.map((t, i) => !allDeferred && i === 0 ? { target: t, status: "measured", profile } : fail(t, "budget-deferred")));
      expect(quoteRecords(sqlite, generationId).map((r) => r.targetId)).toEqual(allDeferred ? [] : [targets[0]!.targetId]);
      const evidence = await loadEvidenceAt2010(db);
      expect(evidence?.quoteGenerationId).toBe(generationId);
      expect(entryFor(evidence, targets[1]!)).toMatchObject(failedQuote("budget-deferred"));
      expect([...evidence!.byTargetId.keys()].sort()).toEqual(targets.map((t) => t.targetId).sort());}
    sqlite.prepare(`UPDATE ${ledger} SET dependency_snapshot_json = json_set(dependency_snapshot_json, '$.targetIdsSha256', ?) WHERE generation_id = 'all-deferred'`).run("0".repeat(64));
    await expect(loadEvidenceAt2010(db)).rejects.toThrow("incomplete");});
  it("rejects the same torn terminal row in full and selected evidence scans", async () => {const { db, sqlite, target, inventory } = await stageEthereum();
    await publishQuotes(db, "torn-quotes", inventory, 1_060, [fail(target)]);
    patchQuoteCohorts(sqlite, "torn-quotes", (r) => ({ ...r, status: "measured", failureReason: null }));
    for (const options of [undefined, { targetIds: [target.targetId] }]) await expect(readEvidence(db, 2_010, options)).rejects.toThrow("torn terminal identity");});
  it("loads all identities across multi-coin cohorts with deferred profiles", async () => {
    const { db } = databases.open(), targets = targetBatch("test-chain", 65), inventory = await stageTargets(db, targets), profiles = targets.map((t) => profileFor(inventory, t));
    await publishQuotes(db, "quote-generation", inventory, 1_060, targets.map((target, i) => ({ target, status: "measured", profile: profiles[i]! })));
    const evidence = await readEvidence(db, 2_010, { deferProfiles: true });
    expect([...evidence!.byTargetId.keys()]).toEqual(targets.map((t) => t.targetId).sort());
    for (const [i, t] of targets.entries()) {const entry = evidence!.byTargetId.get(t.targetId)!;
      expect([entry.profile, materializeDexMeasuredQuoteProfile(entry)]).toEqual([null, profiles[i]]);}});
  it("rejects failed or candidate historical target generations during LKG recovery", async () => {for (const badState of ["failed", "candidate"] as const) {
      const target = ethereumTarget(), { db, sqlite } = evidenceDb({ target, latest: failedQuote("rpc-failure"), historical: lastKnownGood(target) });
      sqlite.prepare("UPDATE surface_publication_generations SET state = ? WHERE generation_id = 'target-generation-lkg'").run(badState);
      expect(entryFor(await loadEvidenceAt2010(db), target)).toMatchObject({ status: "failed", resolution: "latest", failureReason: "rpc-failure" });}});
  it("blocks concurrent first target publications from admitting two published generations", async () => {const { db, sqlite, target } = openEthereum();
    const results = await Promise.allSettled([publishTargets(db, [target], 1_000), publishTargets(db, [target], 1_001)]);
    expect([results.filter((r) => r.status === "fulfilled").length, results.filter((r) => r.status === "rejected").length]).toEqual([1, 1]);
    expectRowCount(sqlite, ledger, 1, "WHERE surface = 'dex-measured-execution-targets' AND state = 'published'");});
  it("rejects duplicate target inventories without replacing the published inventory", async () => {const { db, target, inventory: prior } = await stageEthereum();
    await expect(publishTargets(db, [target, target], 1_100)).rejects.toThrow("duplicate target ids");
    expect(await loadLatestPublishedDexMeasuredTargets(db)).toEqual(prior);});
  it("reads 33 small pricing cohorts in two bounded pages without changing ordinary inventory scans", async () => {
    const { db } = databases.open();
    const targets = Array.from({ length: 33 }, (_, i) => {
      const stablecoinId = "coin-" + i;
      return makeV3Target({ chain: "test-" + i, stablecoinId,
        tokenIn: { ...makeV3Target().tokenIn, trackedAssetId: stablecoinId } });
    });
    await publishTargets(db, targets);
    const prepare = vi.spyOn(db, "prepare");
    const pages = () => prepare.mock.calls.filter(([sql]) => sql.includes(`CROSS JOIN ${targetCohorts}`)).length;
    const prices = await loadPricingProbeTargets(db, 1001, undefined, new Set(targets.map(t => t.stablecoinId)));
    expect(targetCoins(...prices.targets)).toEqual(targetCoins(...targets));
    expect(pages()).toBe(2);
    prepare.mockClear();
    await loadLatestPublishedDexMeasuredTargets(db);
    expect(pages()).toBe(3);
  });
  it("rejects oversized or incomplete target subsets before reading any payload", async () => {const { db, target, inventory: { generationId } } = await stageEthereum(), onRow = vi.fn();
    for (const expectedCount of [1, 2]) {await expect(streamTargetCohortRows({ db, generationId, subset: { stablecoinIds: new Set([target.stablecoinId]), expectedCount, maxBytes: 1 }, onRow, label: "price" }))
        .rejects.toThrow(expectedCount === 1 ? "read limit" : "incomplete");}
    expect(onRow).not.toHaveBeenCalled();});
  it("rejects duplicate, missing and foreign quote outcomes without replacing prior evidence", async () => {const { db } = priorRevert(), targets = [ethereumTarget(), fixtureTarget("base")];
    for (const outcomes of [[fail(targets[0]!), fail(targets[0]!)], [fail(targets[0]!)], [fail(targets[0]!), fail(fixtureTarget("polygon"))]]) {
      await expect(publishDexMeasuredQuoteGeneration({ db, targetGeneration: { generationId: "candidate-targets", targets, publishedAt: 2_100 }, outcomes, quotedAt: 2_200 })).rejects.toThrow("exactly cover");
      expect((await loadEvidenceAt2010(db))?.quoteGenerationId).toBe(latestQuoteId);}});
  async function expectRejectedOutcome(db: D1Database, target: MeasuredTarget, outcome: QuoteInput["outcomes"][number], error: string) {
    await expect(publishQuotes(db, "quote-generation", { generationId: "target-generation", targets: [target], publishedAt: 2_100 }, 2_200, [outcome])).rejects.toThrow(error);
    expect((await loadEvidenceAt2010(db))?.quoteGenerationId).toBe(latestQuoteId);}
  it("rejects incoherent terminal states without replacing prior evidence", async () => {const { db, target } = priorRevert(), profile = fixtureProfile(target);
    for (const outcome of [{ target, status: "measured" as const }, { target, status: "measured" as const, profile, failureReason: "pool-revert" }, { target, status: "failed" as const, profile, failureReason: "pool-revert" }, { target, status: "failed" as const, failureReason: "   " }]) {
      await expectRejectedOutcome(db, target, outcome, "invalid terminal state");}});
  it("rejects profile target and generation identity disagreement", async () => {const { db, target } = priorRevert();
    for (const profile of [fixtureProfile(fixtureTarget("base")), fixtureProfile(target, { targetGenerationId: "foreign-targets" }), fixtureProfile(target, { quoteGenerationId: "foreign-quotes" })]) {
      await expectRejectedOutcome(db, target, { target, status: "measured", profile }, "mismatched generation identity");}});
  it("rejects post-write count mismatches and preserves both publication pointers", async () => {const { db, sqlite, target, inventory: targetGeneration } = await stageEthereum();
    await publishQuotes(db, "prior-quotes", targetGeneration, 1_060, [fail(target)]);
    for (const kind of ["target", "quote"]) {const table = `dex_measured_execution_${kind}_cohorts`;
      sqlite.exec(`CREATE TRIGGER drop_candidate_${kind} AFTER INSERT ON ${table}
        BEGIN DELETE FROM ${table} WHERE generation_id = NEW.generation_id; END;`);
    }
    await expect(publishTargets(db, [target], 2_000)).rejects.toThrow("row mismatch");
    await expect(publishQuotes(db, "broken-quotes", targetGeneration, 2_060, [fail(target)])).rejects.toThrow("row mismatch");
    expect(await loadLatestPublishedDexMeasuredTargets(db)).toEqual(targetGeneration);
    const evidence = await loadEvidenceAt2010(db);
    expect(evidence?.quoteGenerationId).toBe("prior-quotes");
    expect([...evidence!.byTargetId.keys()]).toEqual([target.targetId]);
    expect(sqlite.prepare(`SELECT state FROM ${ledger} WHERE generation_id = 'broken-quotes'`).get()).toEqual({ state: "failed" });
    expect(sqlite.prepare(`SELECT COALESCE(SUM(record_count), 0) AS count FROM ${targetCohorts}`).get()).toEqual({ count: 1 });
    expect(sqlite.prepare(`SELECT COALESCE(SUM(record_count), 0) AS count FROM ${quoteCohorts}`).get()).toEqual({ count: 1 });});
  it("splits cohorts >192KiB, rejects oversized/partial/tampered/legacy cohorts, prunes cohorts only, and uses indexed PK plans", async () => {
    const qL = "dex_measured_execution_quotes", tL = "dex_measured_execution_targets", maxB = DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES;
    const loadT = loadLatestPublishedDexMeasuredTargets, loadQ = loadPositiveEmptyPoolQuarantines;
    const corruptPart = (s: DatabaseSync, genId: string, part: number) => s.exec(`UPDATE ${quoteCohorts} SET payload_json='{bad', payload_bytes=4 WHERE generation_id='${genId}' AND part=${part}`);
    const dropGen = (s: DatabaseSync, genId: string) => s.exec(`DELETE FROM ${quoteCohorts} WHERE generation_id='${genId}'; DELETE FROM ${ledger} WHERE generation_id='${genId}'`);
    // 1. Multi-part split >192KiB, oversized refusal, SUM/envelope/JSON/part-gap/format tamper rejection.
    {const { db, sqlite: s } = databases.open(), ts = targetBatch("split", 4);
      const tg = await publishTargets(db, ts), pubInv = (await loadT(db))!;
      expect(pubInv.targets).toEqual(ts.slice().sort((a, b) => (a.targetId < b.targetId ? -1 : 1)));
      const rev = (over = false) => ts.map((t, i) => fail(t, "pool-revert", over ? (i === 0 ? { pad: "y".repeat(DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES) } : undefined) : { pad: "x".repeat(70_000) }));
      await publishQuotes(db, "mp-q", pubInv, 1_060, rev());
      const parts = s.prepare(`SELECT part, payload_bytes, record_count FROM ${quoteCohorts} WHERE generation_id='mp-q' ORDER BY part`).all() as Array<Record<string, number>>;
      expect([parts.length > 1, parts.map((p) => p.part), parts.every((p) => p.payload_bytes > 0 && p.payload_bytes <= DEX_MEASURED_COHORT_MAX_PAYLOAD_BYTES), parts.reduce((sum, p) => sum + p.record_count, 0), [...(await loadEvidenceAt2010(db))!.byTargetId.keys()]])
        .toEqual([true, parts.map((_, i) => i), true, 4, ts.map((t) => t.targetId).sort()]);
      await expect(publishQuotes(db, "too-big", pubInv, 1_100, rev(true))).rejects.toThrow(/exceeds 196608 bytes/);
      expect(rowIds(s, ledger, "WHERE generation_id='too-big'")).toEqual([]);
      expect(() => packMeasuredCohortParts([{ c: "a", id: "1" }], { getStablecoinId: (x) => x.c, getTargetId: (x) => x.id, label: "t", maxPayloadBytes: 2 })).toThrow();
      s.exec(`CREATE TRIGGER drop_p1 AFTER INSERT ON ${quoteCohorts} WHEN NEW.part=1 BEGIN DELETE FROM ${quoteCohorts} WHERE generation_id=NEW.generation_id AND part=1; END;`);
      await expect(publishQuotes(db, "part-drop", pubInv, 1_120, rev())).rejects.toThrow("row mismatch");
      expect((await loadEvidenceAt2010(db))?.quoteGenerationId).toBe("mp-q");
      const p0 = s.prepare(`SELECT payload_json, payload_bytes, record_count FROM ${quoteCohorts} WHERE generation_id='mp-q' AND part=0`).get() as { payload_json: string; payload_bytes: number; record_count: number };
      const w0 = `WHERE generation_id='mp-q' AND part=0`, w1 = `WHERE generation_id='mp-q' AND part=1`;
      for (const [sql, err] of [[`UPDATE ${quoteCohorts} SET part=2 ${w1}`, "part sequence gap"],
        [`UPDATE ${quoteCohorts} SET part=1 WHERE generation_id='mp-q' AND part=2; UPDATE ${quoteCohorts} SET payload_json='{bad', payload_bytes=4 ${w0}`, "Invalid"],
      ] as const) { s.exec(sql); await expect(loadEvidenceAt2010(db)).rejects.toThrow(err); }
      s.prepare(`UPDATE ${quoteCohorts} SET payload_json=?, payload_bytes=? ${w0}`).run(p0.payload_json, p0.payload_bytes + 1);
      await expect(loadEvidenceAt2010(db)).rejects.toThrow("integrity check");
      s.exec(`UPDATE ${quoteCohorts} SET payload_bytes=${p0.payload_bytes}, record_count=${p0.record_count + 1} ${w0}; UPDATE ${quoteCohorts} SET record_count=record_count-1 ${w1}`);
      await expect(loadEvidenceAt2010(db)).rejects.toThrow("record count mismatch");
      s.exec(`UPDATE ${quoteCohorts} SET record_count=${p0.record_count} ${w0}; UPDATE ${quoteCohorts} SET record_count=record_count+1 ${w1}; UPDATE ${targetCohorts} SET payload_bytes=payload_bytes+1`);
      await expect(loadT(db)).rejects.toThrow("integrity check");
      s.exec(`UPDATE ${targetCohorts} SET payload_bytes=payload_bytes-1; UPDATE ${ledger} SET validation_summary_json='{"storageFormat":"future-v9"}' WHERE generation_id='mp-q'`);
      await expect(loadEvidenceAt2010(db)).rejects.toThrow("Unsupported");
      expect(tg.rowCount).toBe(4);}
    // 2. Legacy row-format generations fail closed; cohort history and quarantine parity hold.
    {const { db, sqlite: s, target: tE } = openEthereum(), tB = fixtureTarget("base"), proof = emptyProof(tB, "coh-q1");
      s.prepare(`INSERT INTO ${ledger} (surface, generation_id, started_at, published_at, state, expected_rows, published_rows) VALUES ('dex-measured-execution-targets', 'leg-t1', 1690, 1690, 'published', 1, 1)`).run();
      await expect(loadT(db)).rejects.toThrow("Unsupported");
      s.exec(`DELETE FROM ${ledger} WHERE generation_id='leg-t1'`);
      const t1 = await stageTargets(db, [tE, tB], 1_690), coins = targetCoins(tE, tB);
      await publishQuotes(db, "coh-q1", t1, 1_700, [measured(tE, t1.generationId, "coh-q1", 1_700), fail(tB, "pool-uninitialized-or-empty", proof)]);
      await publishQuotes(db, "coh-q2", t1, 1_850, [measured(tE, t1.generationId, "coh-q2", 1_850), fail(tB, "budget-deferred")]);
      expect(entryFor(await readEvidence(db, 1_900, { targetIds: [tE.targetId] }), tE)).toMatchObject({ quoteGenerationId: "coh-q2", targetGenerationId: t1.generationId, observationHistory: cycles(2, 2) });
      expect((await loadQ(db, "active", [tB.targetId], undefined, coins)).get(tB.targetId)).toEqual(proof);
      const t3 = await stageTargets(db, [tE, tB], 1_950);
      await publishQuotes(db, "coh-q3", t3, 2_000, [fail(tE, "rpc-failure"), measured(tB, t3.generationId, "coh-q3", 2_000)]);
      expect(entryFor(await readEvidence(db, 2_010, { deferProfiles: true }), tE)).toMatchObject({ ...lastGood, quoteGenerationId: "coh-q2", targetGenerationId: t1.generationId, latestFailureReason: "rpc-failure",
          observationHistory: { ...cycles(3, 2), consecutiveSuccessCount: 0 } });
      expect((await loadQ(db, "active", [tB.targetId], undefined, coins)).size).toBe(0);}
    // 3. Cohort-only prune (leaving legacy row tables untouched), in-window all-deferred protection, rollback orphan recovery, and PK plans.
    {const { db, sqlite: s, target: tE } = openEthereum(), tB = fixtureTarget("base"), now = 100_000, old = now - 20_000, q1At = now - 10_000;
      const meta = [tE.targetId, tE.stablecoinId, tE.adapterProfileId, tE.protocol, tE.chain, tE.poolId];
      // Orphaned rows in legacy tables are no longer read or deleted by Worker runtime (F1b Stage 1).
      s.prepare(`INSERT INTO ${tL} (generation_id, target_id, stablecoin_id, adapter_profile_id, protocol, chain, pool_id, captured_at, target_json) VALUES ('leg-t', ?, ?, ?, ?, ?, ?, ?, '{}')`).run(...meta, old);
      s.prepare(`INSERT INTO ${qL} (generation_id, target_generation_id, target_id, stablecoin_id, adapter_profile_id, protocol, chain, pool_id, status, failure_reason) VALUES ('leg-q', 'leg-t', ?, ?, ?, ?, ?, ?, 'failed', 'pool-revert')`).run(...meta);
      const cohT = await stageTargets(db, [tE, tB], old); await publishQuotes(db, "coh-q", cohT, old + 10, [fail(tE), fail(tB)]);
      const defT = await stageTargets(db, [tE], old); await publishQuotes(db, "def-q1", defT, q1At, [fail(tE, "budget-deferred")]);
      const liveT = await stageTargets(db, [tE], now - 60); await publishQuotes(db, "live-q", liveT, now - 30, [fail(tE)]);
      expect(await pruneDexMeasuredExecutionGenerations(db, now)).toMatchObject(prunedRows(1, 1, 2));
      expect([rowIds(s, qL), rowIds(s, tL), rowIds(s, quoteCohorts), rowIds(s, targetCohorts)]).toEqual([["leg-q"], ["leg-t"], ["live-q"], [defT.generationId, liveT.generationId].sort()]);
      expect(await pruneDexMeasuredExecutionGenerations(db, q1At + 14_401)).toMatchObject(prunedTargets(1, 2));
      expect(rowIds(s, targetCohorts)).toEqual([liveT.generationId]);
      const rbT = await stageTargets(db, [tE], old); await publishQuotes(db, "rb-q", rbT, old + 10, [fail(tE)]);
      s.prepare(`DELETE FROM ${ledger} WHERE generation_id IN (?,'rb-q')`).run(rbT.generationId);
      s.prepare(`INSERT INTO ${quoteCohorts} VALUES ('fresh-orphan','usdc-circle',0,'[]',2,1,?)`).run(now - 10);
      expect(await pruneDexMeasuredExecutionGenerations(db, now)).toMatchObject({ deletedQuoteRows: 1, deletedTargetRows: 1, error: null });
      expect([rowIds(s, targetCohorts), rowIds(s, quoteCohorts, "WHERE generation_id IN ('rb-q','fresh-orphan')")]).toEqual([[liveT.generationId], ["fresh-orphan"]]);
      const pSql = (tbl: string) => `SELECT c.* FROM json_each(?) r CROSS JOIN ${tbl} c WHERE c.generation_id=CAST(json_extract(r.value,'$[0]') AS TEXT) AND c.stablecoin_id=CAST(json_extract(r.value,'$[1]') AS TEXT) AND c.part=CAST(json_extract(r.value,'$[2]') AS INTEGER)`;
      for (const [sql, binds] of [[`SELECT COALESCE(SUM(record_count),0) FROM ${quoteCohorts} WHERE generation_id=?`, ["live-q"]], [pSql(targetCohorts), [JSON.stringify([[liveT.generationId, "usdc-circle", 0]])]], [pSql(quoteCohorts), [JSON.stringify([["live-q", "usdc-circle", 0]])]]] as const) {
        const plan = s.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds).map((r) => String(r.detail)).join("\n");
        expect(plan, sql).toMatch(/SEARCH (c|dex_measured_execution_(target|quote)_cohorts) USING (COVERING )?INDEX sqlite_autoindex_/);
        expect(plan, sql).not.toMatch(/SCAN (c|dex_measured_execution_(target|quote)_cohorts)/);}}
    // 4. Atomic multi-part history barrier, strict target format, quarantine drop, and <=384KiB paging.
    {const { db, sqlite: s } = databases.open(), [t0, t1] = [fixtureTarget("chain-a"), fixtureTarget("chain-b")];
      const [inv1, inv2] = [await stageTargets(db, [t0, t1], 1_650), await stageTargets(db, [t0, t1], 1_800)];
      await publishQuotes(db, "h-g1", inv1, 1_700, [measured(t0, inv1.generationId, "h-g1", 1_700), fail(t1, "rpc-failure")]);
      await publishQuotes(db, "h-g2", inv2, 1_850, [measured(t0, inv2.generationId, "h-g2", 1_850), fail(t1, "rpc-failure", { pad: "x".repeat(194_500) })]);
      await publishQuotes(db, "h-g3", inv2, 2_000, [fail(t0, "rpc-failure"), fail(t1, "rpc-failure")]);
      const get0 = () => latestEntry(db, t0);
      expect([rowIds(s, quoteCohorts, "WHERE generation_id='h-g2'").length, (await get0())?.quoteGenerationId]).toEqual([2, "h-g2"]);
      const p1 = s.prepare(`SELECT payload_json, payload_bytes FROM ${quoteCohorts} WHERE generation_id='h-g2' AND part=1`).get() as { payload_json: string; payload_bytes: number };
      corruptPart(s, "h-g2", 1);
      expect(await get0()).toMatchObject({ ...latestFailure, failureReason: "rpc-failure" });
      await publishQuotes(db, "h-g4", inv2, 2_005, [measured(t0, inv2.generationId, "h-g4", 2_005), fail(t1, "rpc-failure")]);
      expect((await get0())?.observationHistory).toMatchObject({ ...cycles(3, 1), observationWindowStartedAt: 1_850 });
      s.prepare(`UPDATE ${quoteCohorts} SET payload_json=?, payload_bytes=?, part=2 WHERE generation_id='h-g2' AND part=1`).run(p1.payload_json, p1.payload_bytes);
      dropGen(s, "h-g4"); s.exec(`UPDATE ${ledger} SET state='published' WHERE generation_id='h-g3'`);
      expect(await get0()).toMatchObject(latestFailure);
      dropGen(s, "h-g2");
      s.prepare(`UPDATE ${ledger} SET validation_summary_json='{"storageFormat":"future-v9"}' WHERE generation_id=?`).run(inv1.generationId);
      expect(await get0()).toMatchObject(latestFailure);}
    {const { db, sqlite: s } = databases.open(), tA = makeV3Target({ chain: "arbitrum" }), tA2 = makeV3Target({ chain: "ethereum" }), tB = makeV3Target({ stablecoinId: "usdt-tether", chain: "base" });
      const inv = await stageTargets(db, [tA, tA2, tB], 1_650), ids = [tA.targetId, tB.targetId], coins = targetCoins(tA, tB);
      await publishQuotes(db, "ep-q1", inv, 1_700, [fail(tA, "pool-uninitialized-or-empty", emptyProof(tA, "ep-q1", "33")), fail(tA2, "rpc-failure"),
        fail(tB, "pool-uninitialized-or-empty", emptyProof(tB, "ep-q1", "33")),]);
      await publishQuotes(db, "ep-q2", inv, 1_800, [fail(tA, "pool-uninitialized-or-empty", emptyProof(tA, "ep-q2", "33")), fail(tA2, "rpc-failure", { pad: "z".repeat(195_500) }), fail(tB, "budget-deferred"),]);
      expect(rowIds(s, quoteCohorts, "WHERE generation_id='ep-q2'")).toHaveLength(2);
      corruptPart(s, "ep-q2", 1);
      expect([[...(await loadQ(db, "active", ids, undefined, coins)).keys()], (await loadQ(db, "active", ids)).size]).toEqual([[tB.targetId], 0]);
      s.exec(`UPDATE ${quoteCohorts} SET part=2 WHERE generation_id='ep-q2' AND part=1`);
      expect([...(await loadQ(db, "active", ids, undefined, coins)).keys()]).toEqual([tB.targetId]);
      // Deleting the final part makes persisted_rows < expected_rows -> fail closed (no older quarantine revived).
      s.exec(`DELETE FROM ${quoteCohorts} WHERE generation_id='ep-q2' AND part=2`);
      expect((await loadQ(db, "active", ids, undefined, coins)).size).toBe(0);}
    // Schema-invalid part 1 ([{}]) in a 2-part historical target cohort must invalidate part 0's LKG.
    {const { db, sqlite: s } = databases.open(), ts = targetBatch("si", 420);
      const tg = await stageTargets(db, ts, 1_750), tg2 = await stageTargets(db, [ts[0]!], 1_900);
      expect(rowIds(s, targetCohorts, `WHERE generation_id='${tg.generationId}'`).length).toBeGreaterThan(1);
      await publishQuotes(db, "si-q1", tg, 1_850, ts.map((t, i) => (i === 0 ? measured(t, tg.generationId, "si-q1", 1_850) : fail(t, "budget-deferred"))));
      await publishQuotes(db, "si-q2", tg2, 2_000, [fail(ts[0]!, "rpc-failure")]);
      const p1 = s.prepare(`SELECT record_count FROM ${targetCohorts} WHERE generation_id=? AND part=1`).get(tg.generationId) as { record_count: number };
      const badJson = JSON.stringify(Array.from({ length: p1.record_count }, () => ({})));
      s.prepare(`UPDATE ${targetCohorts} SET payload_json=?, payload_bytes=? WHERE generation_id=? AND part=1`).run(badJson, Buffer.byteLength(badJson, "utf8"), tg.generationId);
      expect(await latestEntry(db, ts[0]!)).toMatchObject({ ...latestFailure, failureReason: "rpc-failure" });}
    {const { db, sqlite: s } = databases.open(), ts = targetBatch("p", 600), tg = await stageTargets(db, ts, 1_750);
      const outcomes = ts.map((t, i) => fail(t, i < 6 ? "rpc-failure" : "budget-deferred", i < 6 ? { pad: "p".repeat(120_000) } : undefined));
      await publishQuotes(db, "big-hist", tg, 1_850, outcomes); await publishQuotes(db, "big-curr", tg, 2_000, outcomes);
      let maxBytes = 0, totalBytes = 0, maxBinds = 0;
      const wrapped = { ...db, prepare(sql: string) {
        const wrap = (st: D1PreparedStatement, n: number): D1PreparedStatement => ({ ...st, bind: (...a: unknown[]) => wrap(st.bind(...a), a.length), all: async <T = Record<string, unknown>>() => {
          maxBinds = Math.max(maxBinds, n);
          const r = await st.all<T>(), b = (r.results ?? []).reduce((sum, x) => { const o = x as Record<string, unknown>; return typeof o.payload_json === "string" && typeof o.payload_bytes === "number" ? sum + o.payload_bytes : sum; }, 0);
          maxBytes = Math.max(maxBytes, b); totalBytes += b; return r;} }) as D1PreparedStatement;
        return wrap(db.prepare(sql), 0);} } as D1Database;
      expect([(await loadT(wrapped))?.targets.length, [...(await loadEvidenceAt2010(wrapped))!.byTargetId.keys()], (s.prepare(`SELECT SUM(payload_bytes) AS b FROM ${targetCohorts}`).get() as { b: number }).b > maxB, totalBytes > 2_000_000, maxBytes > 0 && maxBytes <= maxB, maxBinds <= 100])
        .toEqual([600, ts.map((t) => t.targetId).sort(), true, true, true, true]);}});});
describe("closed-session valuation", () => {const at = CLOSED_AT, close = iso("2026-11-13T22:00:00Z");
  const eur = CLOSED_EUR, ck = CLOSED_CK, bd = "business-daily" as const, cd = "calendar-daily" as const, ms = "multi-source" as const, gb = "peggedGBP", px = "paxg-paxos";
  const mk = closedMark, adm = closedAdmission;
  const fx = (cadence: typeof bd | typeof cd, pegKey = "peggedEUR", id = eur): Mark => ({ stablecoinId: id, priceUsd: 1.09, observedAtSec: iso("2026-11-13T13:10:00Z"), source: `fx-reference:${pegKey}`, fxReference: { pegKey, cadence, mode: "live" } });
  const out = makeV3Target().tokenOut, leg = (m: Mark, capturedAt = at) => makeV3Target({ capturedAt, tokenOut: { ...out, trackedAssetId: m.stablecoinId, referencePriceUsd: m.priceUsd, marketMark: m } });
  const h = (id: string, tokenOut: Mark, quotedAt = at + 60, targetCapturedAt = at) =>
    makeObservationHistory(fixtureProfile(ethereumTarget()), { ...cycles(1, 1), consecutiveSuccessCount: 1, valuationObservations: [{ quoteGenerationId: id, quotedAt, targetCapturedAt, tokenOut }] });
  const rej = (c: Mark, p: Mark) => adm(at + 90, [[c.stablecoinId, c]]).rejectsQuotedTarget(leg(c), h("p", p));
  it("admits switches & rejects bad marks", () => {const cur = mk("coinbase+" + ck);
    for (const s of [ck, "binance+kraken"]) expect(adm(at + 90, [[eur, cur]]).rejectsQuotedTarget(leg(cur), h("p", { ...mk(s), priceUsd: 1.01, observedAtSec: at - 600, corroboration: ms }, at - 540, at - 560))).toBe(false);
    for (const cad of [bd, cd]) {const f = fx(cad, "peggedEUR", "eurcv-societe-generale-forge"), m: Mark = { ...mk(ck, f.stablecoinId, 1.09), corroboration: ms };
      expect([rej(f, m), rej(m, f)]).toEqual([false, false]);}
    for (const b of [...["", "binance+", "coingecko-low-volume+", "cg-ticker+", "cached+"].map((p) => mk(p + "kraken")), mk("coingecko+defillama"),
      { ...mk(), valuationPolicy: "independent-token-market-v1" as const }, fx(bd, gb), { ...fx(bd), source: `fx-reference:${gb}` },
      { ...fx(bd), corroboration: ms }, fx(bd, "peggedGOLD", px), fx(bd, "peggedCNH", "axcnh-anchorx"),]) expect(rej(mk(ck, b.stablecoinId), b)).toBe(true);});
  it("fences current, gen, start, drift & dual-market", () => {
    const cur = mk("coinbase+" + ck), lc = leg(cur), obs = h("cur", cur), { rejectsQuotedTarget: rq, rejectsStagedTarget: rs, getQuotedTargetRejectionReason: rr } = adm(at + 90, [[eur, cur]]);
    for (const bad of [mk("kraken"), fx(bd, gb), null]) {const v = adm(at + 90, bad ? [[bad.stablecoinId, bad]] : []);
      expect([v.rejectedQuoteAssetIds.has(eur), v.rejectsQuotedTarget(lc, obs), v.rejectsStagedTarget(lc)]).toEqual([true, true, true]);}
    expect([rq(lc, obs, "cur"), rq(lc, obs, "other"), rq(lc, h("lag", cur, close - 1, close + 60), "lag"), rq(leg({ ...cur, priceUsd: 1.019 }), obs), rs(lc), rs(leg(mk())), rs(leg(cur, close - 1)),
      rr(lc, h("pre", fx(bd), close - 1, close - 60)), rr(leg({ ...cur, priceUsd: 1.021 }), obs),
    ]).toEqual([false, true, true, false, false, true, true, "reference-market-closed-valuation-unavailable", "token-reference-price-mismatch"]);
    const bf = iso("2026-11-27T22:30:00Z"), bm = (id: string): Mark => ({ ...mk(ck, id), observedAtSec: bf - 600 });
    const g = leg(bm(px), bf), start = adm(bf, [[eur, bm(eur)], [px, bm(px)]]).getClosedSessionStartSec;
    expect([start(g), start({ ...g, tokenIn: { ...g.tokenIn, address: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c", trackedAssetId: undefined } }),
      start({ ...leg(bm("cjpy-yamato"), bf), adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, poolId: "ethereum:0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0" })])
      .toEqual([iso("2026-11-27T19:45:00Z"), iso("2026-11-27T22:00:00Z"), null]);});
  it("judges staged marks at the stage clock only inside the same closure", () => {const m = { ...mk("coinbase+" + ck), observedAtSec: at }, now = at + 1_900, ok = leg(m, at + 600), late = leg(m, at + 1_850);
    const v = (assessedAt?: number, nowSec = now) => createDexMeasuredValuationAdmission(nowSec, new Set(), new Map([[eur, m]]), assessedAt);
    expect([at + 600, close - 60, now + 1, at + 600.5, -1, undefined].map((a) => v(a).rejectsStagedTarget(ok))).toEqual([false, true, true, true, true, true]);
    expect([3_300, 3_301].map((age) => v(at + 600, at + 600 + age).rejectsStagedTarget(ok))).toEqual([false, true]);
    const { rejectsQuotedTarget: rq, rejectsStagedTarget: rs } = v(at + 600);
    expect([rq(ok, h("q", m, at + 660, at + 600)), rq(late, h("q", m, at + 1_860, at + 1_850)), rs(late)]).toEqual([false, true, true]);});
  it("admits Friday close & retains historical revert", async () => {const { db } = databases.open();
    const t = (c: string) => iso(`2026-11-13T${c}Z`), shut = t("22:16:00");
    const stage = async (x: MeasuredTarget, qs: Array<[string, number, string?]>) => {const inv = await stageTargets(db, [x], x.capturedAt);
      for (const [id, quotedAt, reason] of qs) {const outcome = reason ? fail(x, reason) : measured(x, inv.generationId, id, quotedAt);
        await publishQuotes(db, id, inv, quotedAt, [outcome]);}};
    const read = async (now: number, m: Mark) => {const a = adm(now, [[eur, m]]);
      const evidence = await readEvidence(db, now, { getClosedSessionStartSec: a.getClosedSessionStartSec });
      const r = evidence!.byTargetId.values().next().value!;
      return [a.rejectsQuotedTarget(r.quotedTarget, r.observationHistory, r.quoteGenerationId), r.observationHistory];};
    const o = { ...mk(), observedAtSec: t("21:00:00") }, c = { ...o, source: "coinbase+coingecko", observedAtSec: t("22:10:00") }, x = leg(c, shut), end = t("23:16:00");
    await stage(leg(o, t("21:16:00")), [["o1", t("21:50:00")], ["o2", t("22:05:00")]]);
    expect(await read(shut, c)).toEqual([true, undefined]);
    await stage(x, [["c1", t("22:20:00")], ["c2", t("22:35:00")]]);
    expect(await read(end, { ...o, observedAtSec: t("23:00:00") })).toMatchObject([false, { successfulObservationCount: 2, valuationObservations: ["c2", "c1"].map((g) => ({ quoteGenerationId: g, targetCapturedAt: shut })) }]);
    const hf = async () => (await readEvidence(db, end))?.historicalDeterministicFailuresByStablecoin;
    await stage(x, [["rev", t("22:45:00"), "pool-revert"]]);
    await stage({ ...fixtureTarget("arbitrum"), capturedAt: t("22:55:00") }, [["omit", t("22:55:00")]]);
    expect((await hf())?.get(x.stablecoinId)?.get(x.poolId)).toBe("pool-revert");
    await stage(x, [["rec", t("23:05:00")]]);
    expect(await hf()).toBeUndefined();});});
describe("measured execution last-known-good selection", () => {
  it.each([["crvusd-curve", "cjpy-yamato", "0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0"], ["frxusd-frax", "krwq-iq", "0x26d85588b9ed20aba4fa8fb9b3c8977c4aad133c"]] as const)("scores both %s/%s directions after hourly mark-age misses", async (usdId, fiatId, address) => {
    const { db, sqlite } = databases.open(), capturedAt = Date.parse("2026-11-27T12:16:00Z") / 1000, reason = DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE;
    const { targetId: _baseTargetId, ...base } = ethereumTarget();
    const prices = Object.assign(new Map([[fiatId, 0.01]]), { marketMarks: new Map([[fiatId, { priceUsd: 0.01, source: "coingecko", observedAtSec: capturedAt - 360, observedAtMode: "upstream" as const, upstreamKeys: ["ethereum:0x1111111111111111111111111111111111111111"] }]]) });
    const usd = { ...base.tokenIn, trackedAssetId: usdId }, fiat = { ...base.tokenOut, trackedAssetId: fiatId, referencePriceUsd: 0.02 };
    const descriptors = [false, true].map((reverse) => ({ ...base, poolId: `ethereum:${address}`, protocol: "curve", feePips: undefined, adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, capturedAt, stablecoinId: reverse ? fiatId : usdId, tokenIn: reverse ? fiat : usd, tokenOut: reverse ? usd : fiat, retainedPoolPriceUsd: reverse ? fiat.referencePriceUsd : usd.referencePriceUsd }));
    const targets = descriptors.map((d) => buildMeasuredExecutionTargetValue(d, { tokenIn: prices, tokenOut: prices }));
    for (const minute of [4, 19, 34, 49]) {const quotedAt = capturedAt + minute * 60, quoteGenerationId = `quotes-${minute}`;
      const rows = targets.map((target, inputIndex) => {const admitted = hasCurveFiatMarketValuation(target, capturedAt, quotedAt);
        expect(admitted).toBe(minute <= 19);
        if (!admitted) return { target, status: "failed" as const, failureReason: reason };
        const points = [1_000, 100_000].map((notional) => {const amountInRaw = BigInt(notional * (inputIndex === 0 ? 1e6 : 1e8)), amountOutRaw = BigInt(notional * (inputIndex === 0 ? 1e8 : 1e6));
          return { amountInRaw: String(amountInRaw), amountOutRaw: String(amountOutRaw), callData: encodeCurveCryptoSwapGetDy({ inputIndex: inputIndex as 0 | 1, outputIndex: inputIndex === 0 ? 1 : 0, amountInRaw }), returnData: `0x${amountOutRaw.toString(16).padStart(64, "0")}`, inputUsd: notional, outputUsd: notional, costBps: 0, passesCostBound: true };
        });
        return { target, profile: buildDexMeasuredExecutionProfile({ target, quotedAt, quoteGenerationId, targetGenerationId: "targets-16", points, blockNumber: 1, blockHash: `0x${"ab".repeat(32)}`, endpointAddress: address, endpointCodeHash: `0x${"cd".repeat(32)}` }) };
      });
      seedGeneration(sqlite, { generationId: quoteGenerationId, targetGenerationId: "targets-16", publishedAt: quotedAt, state: minute === 49 ? "published" : "superseded", rows });}
    for (const hours of [1, 4]) {const nowSec = capturedAt + hours * 3600, evidence = await readEvidence(db, nowSec, { deferProfiles: true }), rejected = vi.fn();
      for (const descriptor of descriptors) {const target = buildMeasuredExecutionTargetValue({ ...descriptor, capturedAt: nowSec }), pool = makeJoinPool(target, { poolType: "curve-cryptoswap" });
        joinDexMeasuredExecutionEvidence({ nowSec, evidence, poolsByStablecoin: new Map([[target.stablecoinId, [pool]]]), onCurveFiatValuationRejected: rejected });
        const routes = buildP4DexExitRouteObservations({ stablecoinId: target.stablecoinId, retainedPools: [pool], observedAt: nowSec });
        if (hours === 1) {
          expect(entryFor(evidence, target)).toMatchObject({ quoteGenerationId: "quotes-19", latestFailureReason: reason, observationHistory: { successfulObservationCount: 2, latestOperationalFailureAt: capturedAt + 49 * 60 } });
          expect(routes.observations[0]).toMatchObject({ observedAt: capturedAt + 19 * 60 });
          expect(routes.observations[0]?.executableUsd).toBeGreaterThan(0);} else {expect(routes.observations).toEqual([]);
          expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ poolId: target.poolId, stablecoinId: target.stablecoinId }));}}}
    patchQuoteCohorts(sqlite, "quotes-19", (record) => {if (!record.profile) return record;
      const p = structuredClone(record.profile) as Record<string, unknown>;
      for (const side of ["tokenIn", "tokenOut"]) delete (p[side] as { marketMark?: { valuationPolicy?: unknown } })?.marketMark?.valuationPolicy;
      return { ...record, profile: p as typeof record.profile };});
    const evidence = await readEvidence(db, capturedAt + 3600);
    for (const target of targets) expect(entryFor(evidence, target)).toMatchObject({ quoteGenerationId: "quotes-4", observationHistory: { successfulObservationCount: 1 } });});
  it.each([false, true])("refuses retained number-only JSON without renewing it (deferred=%s)", async (deferProfiles) => {
    const target = ethereumTarget(), latest = latestMeasured(target), { db, sqlite } = evidenceDb({ target, latest });
    const { blockHash: _blockHash, ...legacy } = latest.profile;
    const [retainedJson] = patchQuoteCohorts(sqlite, latestQuoteId, (r) => ({ ...r, profile: legacy as unknown as typeof r.profile }));
    await expect(readEvidence(db, 2_010, { deferProfiles })).rejects.toThrow(/blockHash/);
    expect(sqlite.prepare(`SELECT payload_json FROM ${quoteCohorts} WHERE generation_id = ?`).get(latestQuoteId)).toEqual({ payload_json: retainedJson });});
  it("selects only complete superseded history inside the inclusive lookback", async () => {const { db, sqlite, target } = openEthereum();
    seedGeneration(sqlite, { generationId: "latest", targetGenerationId: "latest-targets", publishedAt: 20_000, state: "published", rows: [fail(target)] });
    for (const name of ["complete", "cutoff", "old", "failed", "candidate", "missing-row", "wrong-count"]) {
      const historicalTarget = fixtureTarget(name), publishedAt = name === "cutoff" ? 9_200 : name === "old" ? 9_199 : 19_000;
      seedGeneration(sqlite, { generationId: name, targetGenerationId: `targets-${name}`, publishedAt, state: name === "failed" || name === "candidate" ? name : "superseded", rows: [profileRow(historicalTarget, `targets-${name}`, name, publishedAt)] });
    }
    sqlite.exec(`DELETE FROM ${quoteCohorts} WHERE generation_id = 'missing-row'`);
    sqlite.exec(`UPDATE ${ledger} SET published_rows = 2 WHERE generation_id = 'wrong-count'`);
    const evidence = await readEvidence(db, 20_000);
    expect([...evidence!.byTargetId.keys()].sort()).toEqual([target.targetId, fixtureTarget("complete").targetId, fixtureTarget("cutoff").targetId].sort());
    expect(evidence?.byTargetId.get(fixtureTarget("cutoff").targetId)).toMatchObject({ quoteGenerationId: "cutoff", resolution: "last-known-good" });});
  it("retains original source time across a latest request-budget-exhausted operational failure", async () => {const target = ethereumTarget(), db = failureDb(target, "request-budget-exhausted", lastKnownGood(target));
    const entry = entryFor(await readEvidence(db, 2_010, { deferProfiles: true }), target)!;
    expect(entry).toMatchObject({ ...lastGood, failureReason: null, quoteGenerationId: "quote-generation-lkg", targetGenerationId: "target-generation-lkg", latestFailureReason: "request-budget-exhausted" });
    expect(entry.profile).toBeNull();
    const retained = materializeDexMeasuredQuoteProfile(entry)!;
    expect([retained.quotedAt, retained.quoteGenerationId]).toEqual([1_900, "quote-generation-lkg"]);
    expect(validateDexMeasuredExecutionProfile({profile: retained, quotedTarget: target, currentTarget: target, expectedTargetGenerationId: "target-generation-lkg", expectedQuoteGenerationId: "quote-generation-lkg",
      nowSec: retained.quotedAt + DEX_MEASURED_FRESHNESS_MAX_SEC + 1,})).toContain("stale-observation");
    expect(entry.observationHistory).toMatchObject({ ...cycles(2, 1), consecutiveSuccessCount: 0, latestOperationalFailureAt: 2_010 });});
  it("logs an LKG enrichment read failure while returning current evidence", async () => {const t = ethereumTarget(), cur = failureDb(t, "request-budget-exhausted", []), prep = cur.prepare.bind(cur);
    const db = makeNoopD1({ prepare: vi.fn((q: string) => q.includes("SELECT history_generation.generation_id") ? { bind: () => ({ all: async () => { throw new Error("forced LKG D1 read failure"); } }) } : prep(q)) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await latestEntry(db, t)).toMatchObject({ ...latestFailure, failureReason: "request-budget-exhausted" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"measured_execution.lkg_enrichment_failed"'));
    warn.mockRestore();});
  it("preserves mature conservative history across a latest quoter-rpc-unavailable operational failure", async () => {const t = ethereumTarget();
    const db = failureDb(t, "quoter-rpc-unavailable", [profileRow(t, "target-generation-g2", "quote-generation-g2", 1_900), profileRow(t, "target-generation-g1", "quote-generation-g1", 1_800),]);
    expect(await latestEntry(db, t)).toMatchObject({ resolution: "last-known-good", quoteGenerationId: "quote-generation-g2",
      observationHistory: { ...cycles(3, 2), consecutiveSuccessCount: 0, latestOperationalFailureAt: 2_010, conservativeStatistic: "pointwise-minimum" } });});
  it("does not mask deterministic pool-revert or search past a historical deterministic failure", async () => {const t = ethereumTarget();
    const e1 = await latestEntry(failureDb(t, "pool-revert", lastKnownGood(t)), t);
    expect(e1).toMatchObject({ ...latestFailure, quoteGenerationId: latestQuoteId, targetGenerationId: "target-generation-latest", failureReason: "pool-revert" });
    expect(e1?.profile).toBeNull();
    const e2 = await latestEntry(failureDb(t, "request-budget-exhausted", [{ ...fail(t), generationId: "quote-generation-g2", targetGenerationId: "target-generation-g2", publishedAt: 1_900 },
      { ...profileRow(t, "target-generation-g1", "quote-generation-g1", 1_800), publishedAt: 1_800 },]), t);
    expect(e2).toMatchObject({ ...latestFailure, failureReason: "request-budget-exhausted", quoteGenerationId: latestQuoteId });
    expect([e2?.profile, e2?.observationHistory]).toEqual([null, undefined]);});
  it("keeps a latest measured-zero profile instead of substituting older evidence", async () => {const t = ethereumTarget(), { db } = evidenceDb({ target: t, latest: latestMeasured(t), historical: lastKnownGood(t) });
    const e = await latestEntry(db, t);
    expect(e).toMatchObject({ status: "measured", quoteGenerationId: latestQuoteId, targetGenerationId: "target-generation-latest", resolution: "latest", latestFailureReason: null });
    expect(e?.profile?.capacityCurve.every((p) => p.executableUsd === 0)).toBe(true);
    expect(e?.observationHistory?.conservativeCapacityCurve.every((p) => p.executableUsd === 0)).toBe(true);});
  it("exposes exact-identity historical evidence for targets absent from latest and loads large sets in bounded batches", async () => {const tE = ethereumTarget(), tB = fixtureTarget("base");
    const ev1 = await loadEvidenceAt2010(failureDb(tE, "pool-revert", lastKnownGood(tB)));
    expect(entryFor(ev1, tE)).toMatchObject({ ...latestFailure, failureReason: "pool-revert" });
    expect(entryFor(ev1, tB)).toMatchObject({ ...lastGood, latestFailureReason: "quote-missing", quoteGenerationId: "quote-generation-lkg", targetGenerationId: "target-generation-lkg" });
    const hist = targetBatch("history", 65).map((target, i) => ({ ...profileRow(target, `target-generation-${i}`, `quote-generation-${i}`, 1_900), publishedAt: 1_900 }));
    const ev2 = await loadEvidenceAt2010(failureDb(tE, "pool-revert", hist));
    expect(ev2?.byTargetId).toHaveLength(66);
    expect(ev2?.byTargetId.get(hist[64]!.target.targetId)).toMatchObject({ ...lastGood, quoteGenerationId: "quote-generation-64" });});});
const CLOCKED_COHORTS = [{ generationId: "quote-generation-admitted", publishedAt: 1_300, state: "superseded" as const, quotedAt: 1_000 },
  { generationId: "quote-generation-displaced", publishedAt: 1_600, state: "superseded" as const, quotedAt: 1_240 }, { generationId: latestQuoteId, publishedAt: 1_900, state: "published" as const, quotedAt: 1_600 },];
describe("measured execution clock-bounded cohort reads", () => {const readAtClock = (db: D1Database, clock: number, deferProfiles = false) =>
    readEvidence(db, clock, { publishedAtCeilingSec: clock, ...(deferProfiles ? { deferProfiles } : {}) });
  it.each([false, true])("ages source clocks independently of publication with history=%s", async (withHistory) => {const { db, sqlite, target } = openEthereum();
    for (const generationId of withHistory ? ["current", "prior"] : ["current"]) {const targetGenerationId = `${generationId}-targets`, current = generationId === "current";
      seedGeneration(sqlite, { generationId, targetGenerationId, publishedAt: current ? 20_000 : 19_000, state: current ? "published" : "superseded", rows: [profileRow(target, targetGenerationId, generationId, current ? 9_200 : 9_199)] });
    }
    for (const deferProfiles of [false, true]) {const options = { deferProfiles, publishedAtCeilingSec: 20_000 };
      expect(entryFor(await readEvidence(db, 20_000, options), target)?.observationHistory).toMatchObject({ ...cycles(withHistory ? 2 : 1, 1), consecutiveSuccessCount: 1, latestOperationalFailureAt: null });
      const expired = await readEvidence(db, 20_001, options), entry = entryFor(expired, target);
      expect([expired?.publishedAt, entry?.observationHistory, materializeDexMeasuredQuoteProfile(entry!)?.quotedAt]).toEqual([20_000, undefined, 9_200]);
      expect(entry).toMatchObject({ status: "measured", latestFailureReason: null });}
    expect(quoteRecords(sqlite, "current")[0]).toMatchObject({ status: "measured", quotedAt: 9_200 });});
  it("retains twelve quarter-hour observations without leaking later supplemental history", async () => {const { db, sqlite, target } = openEthereum(), tg = "quarter-hour-targets";
    for (let i = 0; i < 12; i++) {const g = `quarter-hour-quotes-${i}`, qAt = 1_000 + i * 900;
      seedGeneration(sqlite, { generationId: g, targetGenerationId: tg, publishedAt: qAt + 60, state: i === 11 ? "published" : "superseded", rows: [profileRow(target, tg, g, qAt)] });}
    const latest = await readEvidence(db, 10_960), clocked = await readAtClock(db, 5_560);
    expect([latest?.quoteGenerationId, clocked?.quoteGenerationId]).toEqual(["quarter-hour-quotes-11", "quarter-hour-quotes-5"]);
    expect(entryFor(latest, target)?.observationHistory).toMatchObject({ ...cycles(12, 12), observationWindowStartedAt: 1_060, observationWindowEndedAt: 10_960 });
    expect(entryFor(clocked, target)?.observationHistory).toMatchObject({ ...cycles(6, 6), observationWindowEndedAt: 5_560 });});
  it("reads the newest cohort and LKG resolution inside the consumer clock", async () => {const { db, sqlite, target } = openEthereum(), deferred = fixtureTarget("base"), tg = "target-generation-clocked";
    for (const { generationId, publishedAt, state, quotedAt } of CLOCKED_COHORTS) {
      // The deferred direction is only ever measured by the displaced cohort, so a clock-pinned read has no admissible evidence for it.
      seedGeneration(sqlite, { generationId, targetGenerationId: tg, publishedAt, state, rows: [profileRow(target, tg, generationId, quotedAt),
        generationId === "quote-generation-displaced" ? profileRow(deferred, tg, generationId, quotedAt) : fail(deferred, "budget-deferred"),] });}
    const clockSec = 1_400, unbounded = await loadEvidenceAt2010(db), clocked = await readAtClock(db, clockSec), entry = entryFor(clocked, target);
    expect(unbounded?.quoteGenerationId).toBe(latestQuoteId);
    expect(entryFor(unbounded, target)?.observationHistory?.observationWindowEndedAt).toBeGreaterThan(clockSec);
    expect(entryFor(unbounded, deferred)).toMatchObject({ ...lastGood, quoteGenerationId: "quote-generation-displaced" });
    expect([clocked?.quoteGenerationId, entry?.profile?.quoteGenerationId]).toEqual(["quote-generation-admitted", "quote-generation-admitted"]);
    expect(entry?.observationHistory?.observationWindowEndedAt).toBeLessThanOrEqual(clockSec);
    expect(entryFor(clocked, deferred)).toMatchObject(latestFailure);
    expect(materializeDexMeasuredQuoteProfile(entryFor(await readAtClock(db, clockSec, true), target)!)?.quoteGenerationId).toBe("quote-generation-admitted");});});
const rowIds = (sqlite: DatabaseSync, table: string, where = "") => sqlite.prepare(`SELECT generation_id FROM ${table} ${where} ORDER BY generation_id`).all().map((row) => row.generation_id);
function seedProducer(sqlite: DatabaseSync, kind: "target" | "quote", invocationId: string, clockSec: number, terminal = false) {seedMeasuredProducerAttempt(sqlite, {...(kind === "target"
      ? { job: "sync-dex-liquidity", scheduleKey: "halfHourlyChartsOffset" } : { job: "sync-cl-exit-depth", scheduleKey: "halfHourlyMeasuredExecution" }), invocationId, clockSec, terminal,});}
describe("measured execution generation prune", () => {const nowSec = 100_000, expiredAt = nowSec - 14_401;
  const prune = (db: D1Database, clock = nowSec) => pruneDexMeasuredExecutionGenerations(db, clock);
  const emptyParts = (sqlite: DatabaseSync, kind: "target" | "quote", generationId: string, createdAt: number) => {
    const insert = sqlite.prepare(`INSERT INTO dex_measured_execution_${kind}_cohorts (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at) VALUES (?, 'usdc-circle', ?, '[]', 2, 1, ?)`);
    return (index: number) => insert.run(generationId, index, createdAt);};
  it("prunes terminal rows in bounded batches while retaining referenced and cutoff generations", async () => {const { db, sqlite, target } = openEthereum(), cutoff = nowSec - 14_400;
    for (let i = 0; i < 18; i++) {seedGeneration(sqlite, { generationId: `old-${i}`, targetGenerationId: `targets-${i}`, publishedAt: cutoff - 100 + i, state: i % 2 ? "failed" : "rejected", rows: [fail(target)] });}
    for (const [generationId, publishedAt, state] of [["published", cutoff - 200, "published"], ["candidate", cutoff - 190, "candidate"], ["cutoff", cutoff, "superseded"], ["recent", cutoff + 1, "superseded"],
    ] as const) {seedGeneration(sqlite, { generationId, targetGenerationId: `targets-${generationId}`, publishedAt, state, rows: [fail(target)] });}
    expect(await prune(db)).toMatchObject({ cutoff, deletedQuoteRows: 16, deletedTargetRows: 16, deletedGenerationRows: 16, deletedRows: 48, error: null });
    expect(rowIds(sqlite, quoteCohorts)).toEqual(["candidate", "cutoff", "old-16", "old-17", "published", "recent"]);
    for (let pass = 0; pass < 3; pass++) await prune(db);
    const kept = ["candidate", "cutoff", "published", "recent"];
    expect(rowIds(sqlite, quoteCohorts)).toEqual(kept);
    expect(rowIds(sqlite, targetCohorts)).toEqual(kept.map((id) => `targets-${id}`));
    expect(rowIds(sqlite, ledger)).toEqual([...kept, ...kept.map((id) => `targets-${id}`)]);});
  it("drains a provenance-known abandoned active candidate by physical rows, then its empty ledger", async () => {const { db, sqlite } = databases.open(), generationId = "abandoned-active-targets";
    seedProducer(sqlite, "target", "invocation", expiredAt, true);
    sqlite.prepare(`INSERT INTO cron_leases VALUES ('sync-dex-liquidity', 'unrelated-owner', ?, ?, ?)`).run(nowSec + 900, nowSec, nowSec);
    seedTargetCandidate(sqlite, generationId, expiredAt, 2037);
    const insert = emptyParts(sqlite, "target", generationId, expiredAt);
    for (let i = 0; i < 2_037; i++) insert(i);
    const count = () => Number(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${targetCohorts} WHERE generation_id = ?`).get(generationId)!.count);
    const ledgerQuery = sqlite.prepare(`SELECT state FROM ${ledger} WHERE generation_id = ?`);
    expect(await prune(db)).toMatchObject(prunedTargets(2_000, 0));
    expect(count()).toBe(37);
    expect(ledgerQuery.get(generationId)).toMatchObject({ state: "candidate" });
    expect(await prune(db)).toMatchObject(prunedTargets(37, 1));
    expect(count()).toBe(0);
    expect(ledgerQuery.get(generationId)).toBeUndefined();});
  it.each(["lease", "progress", "slot", "child", "quote-reference", "ledger-reference", "malformed-reference", "unknown-owner", "missing-terminal", "cutoff", "validated", "published", "shadow"] as const)(
    "retains an old candidate without positive no-owner/no-reference proof: %s", async (protection) => {const { db, sqlite, target } = openEthereum(), generationId = "protected-active-targets";
      seedProducer(sqlite, "target", "invocation", expiredAt, true);
      seedTargetCandidate(sqlite, generationId, expiredAt, 1);
      const targetPayload = JSON.stringify([target]);
      sqlite.prepare(`INSERT INTO ${targetCohorts} (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at) VALUES (?, ?, 0, ?, ?, 1, ?)`)
        .run(generationId, target.stablecoinId, targetPayload, utf8ByteLength(targetPayload), expiredAt);
      const updateLedger = (assignments: string, ...values: number[]) => sqlite.prepare(`UPDATE ${ledger} SET ${assignments} WHERE generation_id = ?`).run(...values, generationId);
      if (protection === "lease") sqlite.prepare(`INSERT INTO cron_leases VALUES ('sync-dex-liquidity', 'owner', ?, ?, ?)`).run(nowSec, nowSec, nowSec);
      if (protection === "progress") sqlite.prepare(`INSERT INTO cron_run_progress (job, started_at, updated_at, lease_owner) VALUES ('sync-dex-liquidity', ?, ?, 'owner')`).run(nowSec - 20_000, nowSec - 20_000);
      if (protection === "slot" || protection === "child") sqlite.prepare(`INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, execution_owner, started_at, updated_at, invocation_id) VALUES ('halfHourlyChartsOffset', ?, ?, 'owner', ?, ?, 'invocation')`).run(nowSec, protection === "slot" ? "running" : "completed", nowSec, nowSec);
      if (protection === "child") sqlite.prepare(`INSERT INTO scheduled_child_attempts (attempt_key, schedule_key, slot_started_at, job, producer_path, producer_kind, invocation_id, attempt_no, execution_schedule_key, execution_slot_started_at, execution_invocation_id, execution_generation, execution_owner) VALUES ('attempt', 'halfHourlyChartsOffset', ?, 'sync-dex-liquidity', 'halfHourlyChartsOffset', 'scheduled-job', 'invocation', 1, 'halfHourlyChartsOffset', ?, 'invocation', 1, 'owner')`).run(nowSec, nowSec);
      if (protection === "quote-reference") seedGeneration(sqlite, { generationId: "current-quote-reference", targetGenerationId: generationId, publishedAt: nowSec, state: "published", rows: [fail(target)] });
      if (protection === "ledger-reference" || protection === "malformed-reference") sqlite.prepare(`INSERT INTO ${ledger} (surface, generation_id, started_at, state, dependency_snapshot_json) VALUES ('dex-measured-execution-quotes', 'empty-quote-reference', ?, 'published', ?)`).run(nowSec, protection === "ledger-reference" ? JSON.stringify({ targetGenerationId: generationId }) : "{invalid");
      if (protection === "unknown-owner") updateLedger("producer_job = NULL");
      if (protection === "missing-terminal") sqlite.prepare("DELETE FROM cron_runs WHERE invocation_id = 'invocation'").run();
      if (protection === "cutoff") updateLedger("started_at = ?", nowSec - 14_400);
      if (protection === "validated") updateLedger("validated_at = ?", expiredAt);
      if (protection === "published") updateLedger("state = 'published', published_at = ?", expiredAt);
      if (protection === "shadow") updateLedger("surface = 'dex-shadow-measured-execution-targets'");
      expect(await prune(db)).toMatchObject(prunedTargets(0, 0));
      expect(sqlite.prepare(`SELECT generation_id FROM ${targetCohorts} WHERE generation_id = ?`).get(generationId)).toBeDefined();
      expect(sqlite.prepare(`SELECT generation_id FROM ${ledger} WHERE generation_id = ?`).get(generationId)).toBeDefined();},);
  it("attributes target and quote candidates to their exact fenced scheduled producer", async () => {const { db, sqlite, target } = openEthereum();
    const invOf = (id: string) => sqlite.prepare(`SELECT invocation_id FROM ${ledger} WHERE generation_id = ?`).get(id)!.invocation_id;
    seedProducer(sqlite, "target", "target-invocation", nowSec);
    const targets = await stageTargets(db, [target], nowSec);
    expect(invOf(targets.generationId)).toBe("target-invocation");
    seedProducer(sqlite, "quote", "quote-invocation", nowSec);
    const quotes = await publishDexMeasuredQuoteGeneration({ db, targetGeneration: targets, outcomes: [fail(target)], quotedAt: nowSec });
    expect(invOf(quotes.generationId)).toBe("quote-invocation");});
  it("bounds a dense terminal generation delete to physical rows rather than generation count", async () => {const { db, sqlite } = databases.open();
    sqlite.prepare(`INSERT INTO ${ledger} (surface, generation_id, started_at, published_at, state, expected_rows, published_rows, validation_summary_json) VALUES ('dex-measured-execution-targets', 'dense-targets', 9990, 9990, 'superseded', 2037, 2037, '{"storageFormat":"cohort-json"}')`).run();
    sqlite.prepare(`INSERT INTO ${ledger} (surface, generation_id, started_at, published_at, state, expected_rows, published_rows, dependency_snapshot_json, validation_summary_json) VALUES ('dex-measured-execution-quotes', 'dense-quotes', 10000, 10000, 'failed', 2037, 2037, '{"targetGenerationId":"dense-targets","storageFormat":"cohort-json"}', '{"storageFormat":"cohort-json"}')`).run();
    const insertTarget = emptyParts(sqlite, "target", "dense-targets", 9_990), insertQuote = emptyParts(sqlite, "quote", "dense-quotes", 10_000);
    for (let i = 0; i < 2_037; i++) { insertTarget(i); insertQuote(i); }
    expect(await prune(db)).toMatchObject(prunedRows(2_000, 0, 0));
    expect([cohortCount(sqlite, "quote"), cohortCount(sqlite, "target")]).toEqual([37, 2_037]);
    expect(await prune(db)).toMatchObject(prunedRows(37, 2_000, 1));
    expect(await prune(db)).toMatchObject(prunedRows(0, 37, 1));});
  it("keeps up with recurring 600-target cohorts without accumulating expired rows", async () => {const { db, sqlite, target } = openEthereum();
    const rows = Array.from({ length: 600 }, (_, i) => fail({ ...target, targetId: `recurring-${i}` }));
    for (let cycle = 0; cycle < 4; cycle++) {seedGeneration(sqlite, { generationId: `quotes-${cycle}`, targetGenerationId: `targets-${cycle}`, publishedAt: 10_000 + cycle * 900, state: "superseded", rows });
      const quoteCohortCount = Number(cohortCount(sqlite, "quote")), targetCohortCount = Number(cohortCount(sqlite, "target"));
      expect(await prune(db, nowSec + cycle * 900)).toMatchObject(prunedRows(quoteCohortCount, targetCohortCount, 2));
      expect([cohortCount(sqlite, "quote"), cohortCount(sqlite, "target")]).toEqual([0, 0]);}});
  it("reports cleanup errors without throwing after publication", async () => {const db = makeNoopD1({ prepare: () => ({ bind: () => ({ run: async () => { throw new Error("retention unavailable"); } }) }) });
    const retention = await prune(db, 1_700_000_000);
    expect(retention).toMatchObject({ deletedRows: 0, error: "retention unavailable" });});});
describe("authoritative native diagnostic generations", () => {const openNative = () => {const { db, sqlite } = databases.open();
    return { db, sqlite, publish: publishNativeDexGeneration.bind(null, db), current: () => readNativePublication(db, PROFILE) };};
  it("atomically publishes original native bank, proof and local-output references without EVM writes", async () => {const { db, sqlite, publish, current } = openNative(), value = generation();
    expect(await publish(value)).toBe(true);
    expect(await current()).toEqual(value);
    expect(await readNativePublication(db, "raydium-clmm-exact-v1")).toBeNull();
    for (const table of ["dex_measured_execution_quotes", "dex_measured_execution_targets", quoteCohorts, targetCohorts, ledger]) expectRowCount(sqlite, table, 0);
    expect(() => sqlite.prepare("UPDATE dex_native_generations SET score_eligible = 1").run()).toThrow();});
  it.each(["missing-bank", "missing-mint", "missing-array", "mixed-slot", "wrong-program", "foreign-proof", "foreign-output", "source-missing", "cetus"])("rejects %s before publication", async (kind) => {
    const { sqlite, publish } = openNative(), value = generation(), quote = value.quotes[0]!;
    if (kind === "missing-bank") quote.bank = null;
    if (kind === "missing-mint") quote.bank!.accounts = quote.bank!.accounts.filter((entry) => entry.address !== quote.target.tokenMintIn);
    if (kind === "missing-array") quote.bank!.accounts.find((entry) => entry.address === quote.arrayAddresses[0])!.account = null;
    if (kind === "mixed-slot") quote.bank!.slot++;
    if (kind === "wrong-program") quote.programId = quote.target.tokenMintIn;
    if (kind === "foreign-proof") quote.proofRef = "evm-proof";
    if (kind === "foreign-output" && quote.points[0]!.status === "full-fill") quote.points[0]!.outputRef = "old-native-success";
    if (kind === "source-missing") value.sourceGenerationId = null;
    if (kind === "cetus") Object.assign(value, { profileId: "cetus-clmm-exact-v1" });
    await expect(publish(value)).rejects.toThrow();
    expectRowCount(sqlite, "dex_native_generations", 0);});
  it("rolls back a torn quote batch and preserves the previous pointer", async () => {const { sqlite, publish, current } = openNative();
    await publish(generation("prior"));
    sqlite.exec(`CREATE TRIGGER tear_native_quote AFTER INSERT ON dex_native_generation_quotes WHEN NEW.generation_id = 'torn' BEGIN DELETE FROM dex_native_generation_quotes WHERE generation_id = NEW.generation_id; END;`);
    await expect(publish(generation("torn", 2_000))).rejects.toThrow("native-generation-incomplete");
    expect((await current())?.generationId).toBe("prior");
    expectRowCount(sqlite, "dex_native_generations", 0, "WHERE generation_id = 'torn'");});
  it("ignores unpointed newer rows and fences an older or equal-clock late writer", async () => {const { publish, current } = openNative();
    expect([await publish(generation("new", 2_000)), await publish(generation("old", 1_000)), await publish(generation("same-clock", 2_000))]).toEqual([true, false, false]);
    expect((await current())?.generationId).toBe("new");});
  it("fences a scheduled publisher whose captured lease no longer owns the execution", async () => {const { db, sqlite, publish, current } = openNative(), clockSec = Math.floor(Date.now() / 1_000);
    seedProducer(sqlite, "quote", "native-owner", clockSec);
    const fence = await captureNativeDexPublisherFence(db, "native-owner", 1, clockSec);
    sqlite.prepare("UPDATE cron_leases SET lease_owner = 'replacement' WHERE job = 'sync-cl-exit-depth'").run();
    expect(await publish(generation(), undefined, fence)).toBe(false);
    expect(await current()).toBeNull();});
  it("keeps current failed/unavailable outcomes, never falls back to a successful generation", async () => {const { publish, current } = openNative();
    await publish(generation("good"));
    const value = generation("failed", 2_000);
    value.quotes[0]!.points = [{ status: "failed", reason: "native-array-exhausted", notionalUsd: 1_000, quotedAt: 2_010 },
      { status: "unavailable", reason: "native-bank-unavailable", notionalUsd: 100_000, quotedAt: 2_010 }];
    await publish(value);
    expect(await current()).toEqual(value);});
  it("uses bounded indexed seven-day retention, cascades quote rows, and protects stale current pointers", async () => {const { db, sqlite, publish, current } = openNative();
    for (let i = 0; i < 20; i++) await publish(generation(`old-${i}`, 1_000 + i * 100));
    await pruneNativeDexGenerations(db, 2_000_000);
    expectRowCount(sqlite, "dex_native_generations", 4);
    expectRowCount(sqlite, "dex_native_generation_quotes", 4);
    await pruneNativeDexGenerations(db, 2_000_000);
    expect((await current())?.generationId).toBe("old-19");
    expectRowCount(sqlite, "dex_native_generations", 1);
    expect(JSON.stringify(sqlite.prepare(`EXPLAIN QUERY PLAN SELECT generation_id FROM dex_native_generations WHERE published_at < ? ORDER BY published_at, generation_id LIMIT 16`).all(2_000_000))).toContain("idx_dex_native_generations_retention");
  });
  it("rolls back the entire publication when a quote insert fails", async () => {const { sqlite } = databases.open();
    const db = createSqliteD1(sqlite, { onRun: (sql) => { if (sql.startsWith("INSERT INTO dex_native_generation_quotes")) throw new Error("quote-write-failed"); } });
    await expect(publishNativeDexGeneration(db, generation())).rejects.toThrow("quote-write-failed");
    expectRowCount(sqlite, "dex_native_generations", 0);
    expectRowCount(sqlite, "dex_native_publication_pointers", 0);});});
