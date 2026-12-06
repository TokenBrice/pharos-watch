import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { restoreSolanaAccountDataTuple } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { SolanaDexBankCaptureSchema, type SolanaDexNativeGeneration } from "@shared/types/solana-dex-bank";
import nativeFixture from "../../dex-liquidity/__tests__/fixtures/whirlpool-slot-449058549.json";
import { decodeWhirlpool } from "../../dex-liquidity/solana/whirlpool-quote";
import { createDexMeasuredValuationAdmission, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, hasCurveFiatMarketValuation } from "../valuation-admission";
import { buildFxReferenceClosureMarks } from "../../../lib/dex-api-token-pricing";
import { buildMeasuredExecutionTargetValue, buildNativeDexExecutionTarget } from "../inventory";
import { captureNativeDexPublisherFence, loadCurrentNativeDexGeneration, publishNativeDexGeneration, pruneNativeDexGenerations } from "../native-generation-store";
import { joinDexMeasuredExecutionEvidence, loadNativeDexExecutionDiagnostic } from "../join";
import { CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, encodeCurveCryptoSwapGetDy } from "../curve-cryptoswap";

import {
  DEX_MEASURED_FRESHNESS_MAX_SEC,
  validateDexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import {
  DEX_MEASURED_CURRENT_EVIDENCE_PAGE_SIZE,
  isOperationalDexMeasuredFailure,
  loadLatestPublishedDexMeasuredQuoteEvidence,
  materializeDexMeasuredQuoteProfile,
} from "../evidence-reader";
import {
  publishDexMeasuredQuoteGeneration, publishDexMeasuredTargetInventory, pruneDexMeasuredExecutionGenerations,
  loadLatestPublishedDexMeasuredTargets,
  loadPositiveEmptyPoolQuarantines, readPositiveEmptyPoolProof, DEX_MEASURED_EMPTY_POOL_REPROBE_SEC,
} from "../persistence";
import { buildDexMeasuredExecutionProfile } from "../profiles";
import { makeV3Target } from "./measured-execution.test-support";
import { makeJoinPool, makeObservationHistory } from "./join.test-support";
import { databases, evidenceDb, seedGeneration, seedMeasuredProducerAttempt } from "./persistence.test-support";

afterEach(() => databases.closeAll());

const fixtureTarget = (chain: string): DexMeasuredExecutionTarget =>
  makeV3Target({ chain });

function seedTargetCandidate(sqlite: DatabaseSync, generationId: string, startedAt: number, expectedRows: number) {
  sqlite.prepare(`INSERT INTO surface_publication_generations
    (surface, generation_id, started_at, state, expected_rows, producer_schedule_key, producer_job, producer_path, producer_kind, invocation_id)
    VALUES ('dex-measured-execution-targets', ?, ?, 'candidate', ?,
      'halfHourlyChartsOffset', 'sync-dex-liquidity', 'halfHourlyChartsOffset', 'scheduled-job', 'invocation')`)
    .run(generationId, startedAt, expectedRows);
}

function fixtureProfile(
  target: DexMeasuredExecutionTarget,
  identity: { targetGenerationId?: string; quoteGenerationId?: string; quotedAt?: number } = {},
) {
  return buildDexMeasuredExecutionProfile({
    blockHash: `0x${"ab".repeat(32)}`,
    target,
    targetGenerationId: identity.targetGenerationId ?? "target-generation",
    quoteGenerationId: identity.quoteGenerationId ?? "quote-generation",
    quotedAt: identity.quotedAt ?? 1_060,
    blockNumber: 25_536_894,
    endpointAddress: `0x${"44".repeat(20)}`,
    endpointCodeHash: `0x${"55".repeat(32)}`,
    points: [
      {
        amountInRaw: "1000000000",
        amountOutRaw: "970000000",
        callData: "0x01",
        returnData: "0x01",
        inputUsd: 1_000,
        outputUsd: 970,
        costBps: 300,
        passesCostBound: false,
      },
    ],
  });
}


function quoteIdentity(targetGenerationId: string, quoteGenerationId: string, quotedAt: number) {
  return { targetGenerationId, quoteGenerationId, quotedAt };
}

function lkgProfile(target: DexMeasuredExecutionTarget) {
  return fixtureProfile(target, quoteIdentity("target-generation-lkg", "quote-generation-lkg", 1_900));
}



function failedQuote(failureReason: string) {
  return { status: "failed" as const, failureReason, profile: null };
}

const loadEvidenceAt2010 = (db: D1Database) => loadLatestPublishedDexMeasuredQuoteEvidence(db, 2_010);

describe("measured execution publication", () => {
  it("classifies StableSwap transport outages as operational but not semantic drift", () => {
    expect(isOperationalDexMeasuredFailure("rpc-failure")).toBe(true);
    expect(isOperationalDexMeasuredFailure("block-timestamp-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("runtime-code-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("registry-code-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("block-header-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("factory-code-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("ng-kill-probe-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("ng-kill-method-not-proven-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("runtime-code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("registry-code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("pool-manager-code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("state-view-code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("quoter-code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("admission-coin-group-oversized")).toBe(true);
    expect(isOperationalDexMeasuredFailure("dependency-code-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("block-header-mismatch")).toBe(false);
    expect(isOperationalDexMeasuredFailure("block-hash-invalid")).toBe(false);
    expect(isOperationalDexMeasuredFailure("factory-code-absent")).toBe(false);
    expect(isOperationalDexMeasuredFailure("factory-code-hash-mismatch")).toBe(false);
    expect(isOperationalDexMeasuredFailure("factory-membership-mismatch")).toBe(false);
    expect(isOperationalDexMeasuredFailure("runtime-code-hash-mismatch")).toBe(false);
    expect(isOperationalDexMeasuredFailure("registry-membership-mismatch")).toBe(false);
    expect(isOperationalDexMeasuredFailure("quoter-rpc-unavailable")).toBe(true);
    expect(isOperationalDexMeasuredFailure("pool-revert")).toBe(false);
  });

  it("rejects an empty target generation before touching the publication pointer", async () => {
    const prepare = vi.fn();

    await expect(
      publishDexMeasuredTargetInventory({
        db: { prepare } as Pick<D1Database, "prepare"> as D1Database,
        targets: [],
        capturedAt: 1_700_000_000,
      }),
    ).rejects.toThrow("empty DEX measured target generation");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("rejects an empty quote generation before touching the publication pointer", async () => {
    const prepare = vi.fn();

    await expect(
      publishDexMeasuredQuoteGeneration({
        db: { prepare } as Pick<D1Database, "prepare"> as D1Database,
        targetGeneration: { generationId: "targets", targets: [], publishedAt: 1_700_000_000 },
        outcomes: [],
        quotedAt: 1_700_000_100,
      }),
    ).rejects.toThrow("empty DEX measured quote generation");
    expect(prepare).not.toHaveBeenCalled();
  });

});

describe("measured execution durable publication", () => {
  it("matches a closed-session leg from inventory through published quote history before scoring", async () => {
    const { db } = databases.open();
    const at = Date.parse("2026-11-14T01:00:00Z") / 1000;
    const mark = { source: "coingecko+kraken", priceUsd: 1, observedAtSec: at - 60, observedAtMode: "upstream" as const };
    const marketMarks = new Map([["eurc-circle", mark]]);
    const prices = Object.assign(new Map([["eurc-circle", 1]]), { marketMarks });
    const base = fixtureTarget("ethereum");
    const target = buildMeasuredExecutionTargetValue({ ...base, capturedAt: at,
      tokenOut: { ...base.tokenOut, trackedAssetId: "eurc-circle", symbol: "EURC" },
    }, { tokenOut: prices });
    await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: at });
    const inventory = (await loadLatestPublishedDexMeasuredTargets(db))!;
    const [quotedTarget] = inventory.targets;
    const identity = quoteIdentity(inventory.generationId, "closed-quote", at + 60 );
    await publishDexMeasuredQuoteGeneration({ db, targetGeneration: inventory, generationId: identity.quoteGenerationId,
      quotedAt: identity.quotedAt, outcomes: [{ target: quotedTarget!, status: "measured", profile: fixtureProfile(quotedTarget!, identity) }] });
    const evidence = await loadLatestPublishedDexMeasuredQuoteEvidence(db, at + 90);
    const entry = evidence?.byTargetId.get(target.targetId);
    expect(entry?.observationHistory?.valuationObservations).toEqual([{
      quoteGenerationId: identity.quoteGenerationId, quotedAt: identity.quotedAt, targetCapturedAt: at,
      tokenOut: { stablecoinId: "eurc-circle", ...mark },
    }]);
    const admission = createDexMeasuredValuationAdmission(at + 90, new Set(), marketMarks);
    expect(admission.rejectsQuotedTarget(entry!.quotedTarget, entry!.observationHistory)).toBe(false);
    const olderMark = { stablecoinId: "eurc-circle", ...mark, observedAtMode: undefined };
    const olderTarget = { ...quotedTarget!, tokenOut: { ...quotedTarget!.tokenOut, marketMark: olderMark } };
    expect(admission.rejectsQuotedTarget(olderTarget, entry!.observationHistory)).toBe(true);
    const history = entry!.observationHistory!;
    expect(admission.rejectsQuotedTarget(entry!.quotedTarget, {
      ...history, valuationObservations: history.valuationObservations!.map((row) => ({ ...row, tokenOut: olderMark })),
    })).toBe(true);
    expect(admission.rejectsQuotedTarget(entry!.quotedTarget)).toBe(true);
    const revised = createDexMeasuredValuationAdmission(at + 90, new Set(), new Map([["eurc-circle", { ...mark, observedAtSec: at }]]));
    expect(revised.rejectsQuotedTarget(entry!.quotedTarget, entry!.observationHistory)).toBe(false);
    const prior = { ...history.valuationObservations![0]!, quoteGenerationId: "prior", quotedAt: at - 900, targetCapturedAt: at - 3000,
      tokenOut: { stablecoinId: "eurc-circle", ...mark, observedAtSec: at - 3060, priceUsd: 1.002 } };
    type StoredMark = Omit<typeof prior.tokenOut, "observedAtMode"> & { observedAtMode?: "upstream"; corroboration?: "multi-source" };
    const historyWith = (tokenOut: StoredMark) => ({
      ...history, completeProducerCycleCount: 2, successfulObservationCount: 2, consecutiveSuccessCount: 2,
      valuationObservations: [...history.valuationObservations!, { ...prior, tokenOut }],
    });
    expect(revised.rejectsQuotedTarget(entry!.quotedTarget, historyWith(prior.tokenOut))).toBe(false);
    const { observedAtMode: _mode, ...fetchedClock } = prior.tokenOut;
    const fetched: StoredMark = { ...fetchedClock, corroboration: "multi-source" };
    expect(revised.rejectsQuotedTarget(entry!.quotedTarget, historyWith(fetched))).toBe(false);
    expect(revised.rejectsQuotedTarget(entry!.quotedTarget, historyWith(fetchedClock))).toBe(true);
    // An untracked-price leg keeps its open-session FX basis through the closure (v7.53).
    const fixing = Date.parse("2026-11-13T13:10:00Z") / 1000;
    const fxMarks = buildFxReferenceClosureMarks(new Map(), { rates: { peggedEUR: 1.09 }, type: "fresh", updatedAt: fixing,
      updatedAtByPeg: { peggedEUR: fixing }, typeByPeg: { peggedEUR: "fresh" }, sourceModeByPeg: { peggedEUR: "live" },
      sourceCadenceByPeg: { peggedEUR: "business-daily" }, sourceDateByPeg: { peggedEUR: "2026-11-13" } }, at, ["eurcv-societe-generale-forge"]);
    const fxTarget = buildMeasuredExecutionTargetValue({ ...base, capturedAt: at, tokenOut: { ...base.tokenOut,
      trackedAssetId: "eurcv-societe-generale-forge", symbol: "EURCV", referencePriceUsd: 1.09 } },
    { tokenOut: Object.assign(new Map<string, number>(), { marketMarks: fxMarks }) });
    expect(fxTarget.tokenOut.marketMark).toMatchObject({ source: "fx-reference:peggedEUR" });
    expect(createDexMeasuredValuationAdmission(at + 90, new Set(), fxMarks).rejectsStagedTarget(fxTarget)).toBe(false);
    const quoteBeforeTarget = historyWith(prior.tokenOut);
    quoteBeforeTarget.valuationObservations[1]!.quotedAt = prior.targetCapturedAt - 1;
    expect(revised.rejectsQuotedTarget(entry!.quotedTarget, quoteBeforeTarget)).toBe(true);
    for (const overrides of [
      { source: "other" }, { stablecoinId: "other" }, { observedAtSec: at - 899 },
      { observedAtSec: Date.parse("2026-11-13T21:59:59Z") / 1000 },
    ]) {
      expect(revised.rejectsQuotedTarget(entry!.quotedTarget, historyWith({ ...prior.tokenOut, ...overrides }))).toBe(true);
    }
  });

  it("records the supplemental producer on the shared active quote surface", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const inventory = await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: 1_000 });
    await publishDexMeasuredQuoteGeneration({
      db,
      targetGeneration: { ...inventory, targets: [target], publishedAt: 1_000 },
      outcomes: [{ target, status: "failed", failureReason: "pool-revert" }],
      generationId: "supplemental-quotes",
      quotedAt: 1_060,
      producerScheduleKey: "halfHourlyMeasuredExecutionSupplemental",
    });
    expect(sqlite.prepare(
      "SELECT surface, producer_schedule_key, producer_job, producer_path, state FROM surface_publication_generations WHERE generation_id = ?",
    ).get("supplemental-quotes")).toEqual({
      surface: "dex-measured-execution-quotes",
      producer_schedule_key: "halfHourlyMeasuredExecutionSupplemental",
      producer_job: "sync-cl-exit-depth",
      producer_path: "halfHourlyMeasuredExecutionSupplemental",
      state: "published",
    });
  });

  it("retains the original empty-read clock and clears quarantine on the latest non-empty outcome", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const inventory = await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: 1_000 });
    const targetGeneration = { ...inventory, targets: [target], publishedAt: 1_000 };
    const proof = { adapterProfileId: target.adapterProfileId, targetId: target.targetId,
      emptyPoolObservation: { observedAtSec: 1_060, sourceQuoteGenerationId: "empty-first", blockNumber: 123,
        poolId: `0x${"11".repeat(32)}`, liquidity: "0", sqrtPriceX96: "10" },
      reprobeEligibleAtSec: 1_060 + DEX_MEASURED_EMPTY_POOL_REPROBE_SEC, reused: false };
    await publishDexMeasuredQuoteGeneration({ db, targetGeneration, generationId: "empty-first", quotedAt: 1_060,
      outcomes: [{ target, status: "failed", failureReason: "pool-uninitialized-or-empty", rawPayload: proof }] });
    const first = await loadPositiveEmptyPoolQuarantines(db, "active", [target.targetId]);
    expect(first.get(target.targetId)).toEqual(proof);
    expect(await loadPositiveEmptyPoolQuarantines(db, "shadow", [target.targetId])).toEqual(new Map());
    expect(await loadPositiveEmptyPoolQuarantines(db, "active", ["not-current"])).toEqual(new Map());
    await publishDexMeasuredQuoteGeneration({ db, targetGeneration, generationId: "empty-reused", quotedAt: 1_800,
      outcomes: [{ target, status: "failed", failureReason: "pool-uninitialized-or-empty", rawPayload: { ...proof, reused: true }, observedThisRun: false }] });
    expect((await loadPositiveEmptyPoolQuarantines(db, "active", [target.targetId])).get(target.targetId)?.emptyPoolObservation.observedAtSec).toBe(1_060);
    expect(sqlite.prepare("SELECT quoted_at FROM dex_measured_execution_quotes WHERE generation_id = ?").get("empty-reused")).toEqual({ quoted_at: null });
    await publishDexMeasuredQuoteGeneration({ db, targetGeneration, generationId: "refilled", quotedAt: 2_000,
      outcomes: [{ target, status: "measured", profile: fixtureProfile(target, quoteIdentity(inventory.generationId, "refilled", 2_000)) }] });
    expect(await loadPositiveEmptyPoolQuarantines(db, "active", [target.targetId])).toEqual(new Map());
    expect(readPositiveEmptyPoolProof({ ...proof, reprobeEligibleAtSec: proof.reprobeEligibleAtSec + 1 })).toBeNull();
    expect(readPositiveEmptyPoolProof({ ...proof, emptyPoolObservation: { ...proof.emptyPoolObservation, liquidity: "malformed" } })).toBeNull();
  });
  it("persists profiles only for measured outcomes and raw payloads only for failures", async () => {
    const { db, sqlite } = databases.open();
    const measuredTarget = fixtureTarget("ethereum");
    const failedTarget = fixtureTarget("base");
    const targetGeneration = await publishDexMeasuredTargetInventory({ db, targets: [measuredTarget, failedTarget], capturedAt: 1_000 });
    const profile = fixtureProfile(measuredTarget, { targetGenerationId: targetGeneration.generationId });
    await publishDexMeasuredQuoteGeneration({ db, generationId: "quote-generation",
      targetGeneration: { ...targetGeneration, targets: [measuredTarget, failedTarget], publishedAt: 1_000 },
      outcomes: [
        { target: measuredTarget, status: "measured", profile, rawPayload: { secret: "discard" } },
        { target: failedTarget, status: "failed", failureReason: "pool-revert", rawPayload: { reason: "execution reverted" } },
      ], quotedAt: 1_060 });
    const rows = sqlite.prepare("SELECT target_id, quote_profile_json, raw_quote_payload_json FROM dex_measured_execution_quotes ORDER BY chain").all();
    expect(rows).toEqual([
      { target_id: failedTarget.targetId, quote_profile_json: null, raw_quote_payload_json: JSON.stringify({ reason: "execution reverted" }) },
      { target_id: measuredTarget.targetId, quote_profile_json: JSON.stringify(profile), raw_quote_payload_json: null },
    ]);
    const evidence = await loadEvidenceAt2010(db);
    expect(evidence?.byTargetId.get(measuredTarget.targetId)?.profile).toEqual(profile);
    expect(evidence?.byTargetId.get(failedTarget.targetId)).not.toHaveProperty("rawPayload");
  });

  it("publishes a complete quote generation when the post-insert COUNT readback hits transient D1 overload", async () => {
    const opened = databases.open();
    const target = fixtureTarget("ethereum");
    const published = await publishDexMeasuredTargetInventory({ db: opened.db, targets: [target], capturedAt: 1_000 });
    const profile = fixtureProfile(target, { targetGenerationId: published.generationId });
    let overloaded = false;
    const flakyDb = {
      ...opened.db,
      prepare(sql: string) {
        if (!overloaded && sql.includes("SELECT COUNT(*) AS count FROM dex_measured_execution_quotes")) {
          overloaded = true;
          throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        }
        return opened.db.prepare(sql);
      },
    } as D1Database;

    await publishDexMeasuredQuoteGeneration({ db: flakyDb, generationId: "quote-generation",
      targetGeneration: { generationId: published.generationId, targets: [target], publishedAt: 1_000 },
      outcomes: [{ target, status: "measured", profile }], quotedAt: 1_060 });

    expect(overloaded).toBe(true);
    expect(opened.sqlite.prepare(
      "SELECT state, published_rows FROM surface_publication_generations WHERE generation_id = 'quote-generation'",
    ).get()).toEqual({ state: "published", published_rows: 1 });
  });

  it("reconstructs sparse and all-deferred generations and rejects a tampered manifest", async () => {
    const { db, sqlite } = databases.open();
    const targets = [fixtureTarget("ethereum"), fixtureTarget("base")];
    const published = await publishDexMeasuredTargetInventory({ db, targets, capturedAt: 1_000 });
    const targetGeneration = { generationId: published.generationId, targets, publishedAt: 1_000 };
    const profile = fixtureProfile(targets[0]!, { targetGenerationId: published.generationId });
    for (const allDeferred of [false, true]) {
      const generationId = allDeferred ? "all-deferred" : "quote-generation";
      await publishDexMeasuredQuoteGeneration({ db, targetGeneration, generationId, quotedAt: allDeferred ? 1_100 : 1_060,
        outcomes: targets.map((target, index) => !allDeferred && index === 0
          ? { target, status: "measured" as const, profile }
          : { target, status: "failed" as const, failureReason: "budget-deferred" }) });
      expect(sqlite.prepare("SELECT target_id FROM dex_measured_execution_quotes WHERE generation_id = ?").all(generationId))
        .toEqual(allDeferred ? [] : [{ target_id: targets[0]!.targetId }]);
      const evidence = await loadEvidenceAt2010(db);
      expect(evidence?.quoteGenerationId).toBe(generationId);
      expect(evidence?.byTargetId.get(targets[1]!.targetId)).toMatchObject(failedQuote("budget-deferred"));
      expect([...evidence!.byTargetId.keys()].sort()).toEqual(targets.map((target) => target.targetId).sort());
    }
    sqlite.prepare("UPDATE surface_publication_generations SET dependency_snapshot_json = json_set(dependency_snapshot_json, '$.targetIdsSha256', ?) WHERE generation_id = 'all-deferred'")
      .run("0".repeat(64));
    await expect(loadEvidenceAt2010(db)).rejects.toThrow("incomplete");
  });

  it("rejects the same torn terminal row in full and selected evidence scans", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const published = await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: 1_000 });
    await publishDexMeasuredQuoteGeneration({
      db,
      generationId: "torn-quotes",
      targetGeneration: { ...published, targets: [target], publishedAt: 1_000 },
      outcomes: [{ target, status: "failed", failureReason: "pool-revert" }],
      quotedAt: 1_060,
    });
    sqlite.prepare(
      "UPDATE dex_measured_execution_quotes SET status = 'measured', failure_reason = NULL WHERE generation_id = ?",
    ).run("torn-quotes");

    for (const options of [undefined, { targetIds: [target.targetId] }]) {
      await expect(loadLatestPublishedDexMeasuredQuoteEvidence(db, 2_010, undefined, options))
        .rejects.toThrow("torn terminal identity");
    }
  });

  it("loads all identities across current keyset pages with deferred profiles", async () => {
    const { db } = databases.open();
    const targets = Array.from({ length: DEX_MEASURED_CURRENT_EVIDENCE_PAGE_SIZE * 2 + 1 }, (_, index) => fixtureTarget(`test-chain-${index}`));
    const published = await publishDexMeasuredTargetInventory({ db, targets, capturedAt: 1_000 });
    const profiles = targets.map((target) => fixtureProfile(target, { targetGenerationId: published.generationId }));
    await publishDexMeasuredQuoteGeneration({ db, generationId: "quote-generation", quotedAt: 1_060,
      targetGeneration: { generationId: published.generationId, targets, publishedAt: 1_000 },
      outcomes: targets.map((target, index) => ({ target, status: "measured", profile: profiles[index]! })) });
    const evidence = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 2_010, undefined, { deferProfiles: true });
    expect([...evidence!.byTargetId.keys()]).toEqual(targets.map((target) => target.targetId).sort());
    for (const [index, target] of targets.entries()) {
      const entry = evidence!.byTargetId.get(target.targetId)!;
      expect(entry.profile).toBeNull();
      expect(materializeDexMeasuredQuoteProfile(entry)).toEqual(profiles[index]);
    }
  });

  it("rejects duplicate target inventories without replacing the published inventory", async () => {
    const { db } = databases.open();
    const target = fixtureTarget("ethereum");
    const prior = await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: 1_000 });
    await expect(publishDexMeasuredTargetInventory({ db, targets: [target, target], capturedAt: 1_100 })).rejects.toThrow("duplicate target ids");
    expect(await loadLatestPublishedDexMeasuredTargets(db)).toEqual({ generationId: prior.generationId, targets: [target], publishedAt: 1_000 });
  });

  it("rejects duplicate, missing and foreign quote outcomes without replacing prior evidence", async () => {
    const { db } = evidenceDb({ target: fixtureTarget("ethereum"), latest: failedQuote("pool-revert") });
    const targets = [fixtureTarget("ethereum"), fixtureTarget("base")];
    const failed = (target: DexMeasuredExecutionTarget) => ({ target, status: "failed" as const, failureReason: "pool-revert" });
    for (const outcomes of [[failed(targets[0]!), failed(targets[0]!)], [failed(targets[0]!)], [failed(targets[0]!), failed(fixtureTarget("polygon"))]]) {
      await expect(publishDexMeasuredQuoteGeneration({ db, targetGeneration: { generationId: "candidate-targets", targets, publishedAt: 2_100 }, outcomes, quotedAt: 2_200 }))
        .rejects.toThrow("exactly cover");
      expect((await loadEvidenceAt2010(db))?.quoteGenerationId).toBe("quote-generation-latest");
    }
  });

  it("rejects incoherent terminal states without replacing prior evidence", async () => {
    const target = fixtureTarget("ethereum");
    const { db } = evidenceDb({ target, latest: failedQuote("pool-revert") });
    const profile = fixtureProfile(target);
    for (const outcome of [
      { target, status: "measured" as const },
      { target, status: "measured" as const, profile, failureReason: "pool-revert" },
      { target, status: "failed" as const, profile, failureReason: "pool-revert" },
      { target, status: "failed" as const, failureReason: "   " },
    ]) {
      await expect(publishDexMeasuredQuoteGeneration({ db, generationId: "quote-generation", targetGeneration: { generationId: "target-generation", targets: [target], publishedAt: 2_100 }, outcomes: [outcome], quotedAt: 2_200 }))
        .rejects.toThrow("invalid terminal state");
      expect((await loadEvidenceAt2010(db))?.quoteGenerationId).toBe("quote-generation-latest");
    }
  });

  it("rejects profile target and generation identity disagreement", async () => {
    const target = fixtureTarget("ethereum");
    const { db } = evidenceDb({ target, latest: failedQuote("pool-revert") });
    for (const profile of [
      fixtureProfile(fixtureTarget("base")),
      fixtureProfile(target, { targetGenerationId: "foreign-targets" }),
      fixtureProfile(target, { quoteGenerationId: "foreign-quotes" }),
    ]) {
      await expect(publishDexMeasuredQuoteGeneration({ db, generationId: "quote-generation", targetGeneration: { generationId: "target-generation", targets: [target], publishedAt: 2_100 }, outcomes: [{ target, status: "measured", profile }], quotedAt: 2_200 }))
        .rejects.toThrow("mismatched generation identity");
      expect((await loadEvidenceAt2010(db))?.quoteGenerationId).toBe("quote-generation-latest");
    }
  });

  it("rejects post-write count mismatches and preserves both publication pointers", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const prior = await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: 1_000 });
    const targetGeneration = { generationId: prior.generationId, targets: [target], publishedAt: 1_000 };
    await publishDexMeasuredQuoteGeneration({ db, generationId: "prior-quotes", targetGeneration,
      outcomes: [{ target, status: "failed", failureReason: "pool-revert" }], quotedAt: 1_060 });
    sqlite.exec(`CREATE TRIGGER drop_candidate_target AFTER INSERT ON dex_measured_execution_targets
      BEGIN DELETE FROM dex_measured_execution_targets WHERE generation_id = NEW.generation_id; END;
      CREATE TRIGGER drop_candidate_quote AFTER INSERT ON dex_measured_execution_quotes
      BEGIN DELETE FROM dex_measured_execution_quotes WHERE generation_id = NEW.generation_id; END;`);
    await expect(publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: 2_000 })).rejects.toThrow("row mismatch");
    await expect(publishDexMeasuredQuoteGeneration({ db, generationId: "broken-quotes", targetGeneration,
      outcomes: [{ target, status: "failed", failureReason: "pool-revert" }], quotedAt: 2_060 })).rejects.toThrow("row mismatch");
    expect(await loadLatestPublishedDexMeasuredTargets(db)).toEqual(targetGeneration);
    const evidence = await loadEvidenceAt2010(db);
    expect(evidence?.quoteGenerationId).toBe("prior-quotes");
    expect([...evidence!.byTargetId.keys()]).toEqual([target.targetId]);
    expect(sqlite.prepare("SELECT state FROM surface_publication_generations WHERE generation_id = 'broken-quotes'").get()).toEqual({ state: "failed" });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_targets").get()).toEqual({ count: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_quotes").get()).toEqual({ count: 1 });
  });
});

describe("closed-session valuation", () => {
  const iso = (s: string) => Date.parse(s) / 1000, at = iso("2026-11-14T01:00:00Z"), close = iso("2026-11-13T22:00:00Z");
  const eur = "eurc-circle", ck = "coingecko+kraken", bd = "business-daily" as const, cd = "calendar-daily" as const, ms = "multi-source" as const, gb = "peggedGBP", px = "paxg-paxos";
  type Mark = NonNullable<DexMeasuredExecutionTarget["tokenIn"]["marketMark"]>;
  const mk = (source = ck, id = eur, priceUsd = 1): Mark => ({ stablecoinId: id, priceUsd, observedAtSec: at - 60, source, observedAtMode: "upstream" });
  const fx = (cadence: typeof bd | typeof cd, pegKey = "peggedEUR", id = eur): Mark => ({ stablecoinId: id, priceUsd: 1.09, observedAtSec: iso("2026-11-13T13:10:00Z"), source: `fx-reference:${pegKey}`, fxReference: { pegKey, cadence, mode: "live" } });
  const out = makeV3Target().tokenOut, leg = (m: Mark, capturedAt = at) => makeV3Target({ capturedAt, tokenOut: { ...out, trackedAssetId: m.stablecoinId, referencePriceUsd: m.priceUsd, marketMark: m } });
  const h = (id: string, tokenOut: Mark, quotedAt = at + 60, targetCapturedAt = at) =>
    makeObservationHistory(fixtureProfile(fixtureTarget("ethereum")), { completeProducerCycleCount: 1, successfulObservationCount: 1, consecutiveSuccessCount: 1, valuationObservations: [{ quoteGenerationId: id, quotedAt, targetCapturedAt, tokenOut }] });
  const adm = (now: number, xs: Array<[string, Mark]>) => createDexMeasuredValuationAdmission(now, new Set(), new Map(xs));
  const rej = (c: Mark, p: Mark) => adm(at + 90, [[c.stablecoinId, c]]).rejectsQuotedTarget(leg(c), h("p", p));

  it("admits switches & rejects bad marks", () => {
    const cur = mk("coinbase+" + ck);
    for (const s of [ck, "binance+kraken"]) expect(adm(at + 90, [[eur, cur]]).rejectsQuotedTarget(leg(cur), h("p", { ...mk(s), priceUsd: 1.01, observedAtSec: at - 600, corroboration: ms }, at - 540, at - 560))).toBe(false);
    for (const cad of [bd, cd]) {
      const f = fx(cad, "peggedEUR", "eurcv-societe-generale-forge"), m: Mark = { ...mk(ck, f.stablecoinId, 1.09), corroboration: ms };
      expect([rej(f, m), rej(m, f)]).toEqual([false, false]);
    }
    for (const b of [
      ...["", "binance+", "coingecko-low-volume+", "cg-ticker+", "cached+"].map((p) => mk(p + "kraken")), mk("coingecko+defillama"),
      { ...mk(), valuationPolicy: "independent-token-market-v1" as const }, fx(bd, gb), { ...fx(bd), source: `fx-reference:${gb}` },
      { ...fx(bd), corroboration: ms }, fx(bd, "peggedGOLD", px), fx(bd, "peggedCNH", "axcnh-anchorx"),
    ]) expect(rej(mk(ck, b.stablecoinId), b)).toBe(true);
  });

  it("fences current, gen, start, drift & dual-market", () => {
    const cur = mk("coinbase+" + ck), lc = leg(cur), obs = h("cur", cur), { rejectsQuotedTarget: rq, rejectsStagedTarget: rs, getQuotedTargetRejectionReason: rr } = adm(at + 90, [[eur, cur]]);
    for (const bad of [mk("kraken"), fx(bd, gb), null]) {
      const v = adm(at + 90, bad ? [[bad.stablecoinId, bad]] : []);
      expect([v.rejectedQuoteAssetIds.has(eur), v.rejectsQuotedTarget(lc, obs), v.rejectsStagedTarget(lc)]).toEqual([true, true, true]);
    }
    expect([rq(lc, obs, "cur"), rq(lc, obs, "other"), rq(lc, h("lag", cur, close - 1, close + 60), "lag"),
      rq(leg({ ...cur, priceUsd: 1.019 }), obs), rs(lc), rs(leg(mk())), rs(leg(cur, close - 1)),
      rr(lc, h("pre", fx(bd), close - 1, close - 60)), rr(leg({ ...cur, priceUsd: 1.021 }), obs),
    ]).toEqual([false, true, true, false, false, true, true, "reference-market-closed-valuation-unavailable", "token-reference-price-mismatch"]);
    const bf = iso("2026-11-27T22:30:00Z"), bm = (id: string): Mark => ({ ...mk(ck, id), observedAtSec: bf - 600 });
    const g = leg(bm(px), bf), start = adm(bf, [[eur, bm(eur)], [px, bm(px)]]).getClosedSessionStartSec;
    expect([start(g), start({ ...g, tokenIn: { ...g.tokenIn, address: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c", trackedAssetId: undefined } }),
      start({ ...leg(bm("cjpy-yamato"), bf), adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, poolId: "ethereum:0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0" })])
      .toEqual([iso("2026-11-27T19:45:00Z"), iso("2026-11-27T22:00:00Z"), null]);
  });

  it("judges staged marks at the stage clock only inside the same closure", () => {
    const m = { ...mk("coinbase+" + ck), observedAtSec: at }, now = at + 1_900, ok = leg(m, at + 600), late = leg(m, at + 1_850);
    const v = (assessedAt?: number, nowSec = now) => createDexMeasuredValuationAdmission(nowSec, new Set(), new Map([[eur, m]]), assessedAt);
    expect([at + 600, close - 60, now + 1, at + 600.5, -1, undefined].map((a) => v(a).rejectsStagedTarget(ok))).toEqual([false, true, true, true, true, true]);
    expect([3_300, 3_301].map((age) => v(at + 600, at + 600 + age).rejectsStagedTarget(ok))).toEqual([false, true]);
    const { rejectsQuotedTarget: rq, rejectsStagedTarget: rs } = v(at + 600);
    expect([rq(ok, h("q", m, at + 660, at + 600)), rq(late, h("q", m, at + 1_860, at + 1_850)), rs(late)]).toEqual([false, true, true]);
  });

  it("admits Friday close & retains historical revert", async () => {
    const { db } = databases.open(), t = (c: string) => iso(`2026-11-13T${c}Z`), shut = t("22:16:00"), load = loadLatestPublishedDexMeasuredQuoteEvidence;
    const stage = async (x: DexMeasuredExecutionTarget, qs: Array<[string, number, string?]>) => {
      const inv = { ...await publishDexMeasuredTargetInventory({ db, targets: [x], capturedAt: x.capturedAt }), targets: [x], publishedAt: x.capturedAt };
      for (const [id, q, fail] of qs) await publishDexMeasuredQuoteGeneration({ db, targetGeneration: inv, generationId: id, quotedAt: q, outcomes: [fail ? { target: x, status: "failed", failureReason: fail } : { target: x, status: "measured", profile: fixtureProfile(x, quoteIdentity(inv.generationId, id, q)) }] });
    };
    const read = async (now: number, m: Mark) => {
      const a = adm(now, [[eur, m]]), r = (await load(db, now, undefined, { getClosedSessionStartSec: a.getClosedSessionStartSec }))!.byTargetId.values().next().value!;
      return [a.rejectsQuotedTarget(r.quotedTarget, r.observationHistory, r.quoteGenerationId), r.observationHistory];
    };
    const o = { ...mk(), observedAtSec: t("21:00:00") }, c = { ...o, source: "coinbase+coingecko", observedAtSec: t("22:10:00") }, x = leg(c, shut), end = t("23:16:00");
    await stage(leg(o, t("21:16:00")), [["o1", t("21:50:00")], ["o2", t("22:05:00")]]);
    expect(await read(shut, c)).toEqual([true, undefined]);
    await stage(x, [["c1", t("22:20:00")], ["c2", t("22:35:00")]]);
    expect(await read(end, { ...o, observedAtSec: t("23:00:00") })).toMatchObject([false, { successfulObservationCount: 2, valuationObservations: ["c2", "c1"].map((g) => ({ quoteGenerationId: g, targetCapturedAt: shut })) }]);
    const hf = async () => (await load(db, end))?.historicalDeterministicFailuresByStablecoin;
    await stage(x, [["rev", t("22:45:00"), "pool-revert"]]);
    await stage({ ...fixtureTarget("arbitrum"), capturedAt: t("22:55:00") }, [["omit", t("22:55:00")]]);
    expect((await hf())?.get(x.stablecoinId)?.get(x.poolId)).toBe("pool-revert");
    await stage(x, [["rec", t("23:05:00")]]);
    expect(await hf()).toBeUndefined();
  });
});

describe("measured execution last-known-good selection", () => {
  it.each([
    ["crvusd-curve", "cjpy-yamato", "0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0"],
    ["frxusd-frax", "krwq-iq", "0x26d85588b9ed20aba4fa8fb9b3c8977c4aad133c"],
  ] as const)("scores both %s/%s directions after hourly mark-age misses", async (usdId, fiatId, address) => {
    const { db, sqlite } = databases.open();
    const capturedAt = Date.parse("2026-11-27T12:16:00Z") / 1000;
    const reason = DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE;
    const { targetId: _baseTargetId, ...base } = fixtureTarget("ethereum");
    const prices = Object.assign(new Map([[fiatId, 0.01]]), { marketMarks: new Map([[fiatId, {
      priceUsd: 0.01, source: "coingecko", observedAtSec: capturedAt - 360, observedAtMode: "upstream" as const,
      upstreamKeys: ["ethereum:0x1111111111111111111111111111111111111111"],
    }]]) });
    const usd = { ...base.tokenIn, trackedAssetId: usdId };
    const fiat = { ...base.tokenOut, trackedAssetId: fiatId, referencePriceUsd: 0.02 };
    const descriptors = [false, true].map((reverse) => ({
      ...base, poolId: `ethereum:${address}`, protocol: "curve", feePips: undefined,
      adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, capturedAt,
      stablecoinId: reverse ? fiatId : usdId, tokenIn: reverse ? fiat : usd, tokenOut: reverse ? usd : fiat,
      retainedPoolPriceUsd: reverse ? fiat.referencePriceUsd : usd.referencePriceUsd,
    }));
    const targets = descriptors.map((descriptor) =>
      buildMeasuredExecutionTargetValue(descriptor, { tokenIn: prices, tokenOut: prices }));
    for (const minute of [4, 19, 34, 49]) {
      const quotedAt = capturedAt + minute * 60;
      const quoteGenerationId = `quotes-${minute}`;
      const rows = targets.map((target, inputIndex) => {
        const admitted = hasCurveFiatMarketValuation(target, capturedAt, quotedAt);
        expect(admitted).toBe(minute <= 19);
        if (!admitted) return { target, status: "failed" as const, failureReason: reason };
        const points = [1_000, 100_000].map((notional) => {
          const amountInRaw = BigInt(notional * (inputIndex === 0 ? 1e6 : 1e8));
          const amountOutRaw = BigInt(notional * (inputIndex === 0 ? 1e8 : 1e6));
          return {
            amountInRaw: String(amountInRaw), amountOutRaw: String(amountOutRaw),
            callData: encodeCurveCryptoSwapGetDy({ inputIndex: inputIndex as 0 | 1, outputIndex: inputIndex === 0 ? 1 : 0, amountInRaw }),
            returnData: `0x${amountOutRaw.toString(16).padStart(64, "0")}`,
            inputUsd: notional, outputUsd: notional, costBps: 0, passesCostBound: true,
          };
        });
        return { target, profile: buildDexMeasuredExecutionProfile({
          target, quotedAt, quoteGenerationId, targetGenerationId: "targets-16", points,
          blockNumber: 1, blockHash: `0x${"ab".repeat(32)}`,
          endpointAddress: address, endpointCodeHash: `0x${"cd".repeat(32)}`,
        }) };
      });
      seedGeneration(sqlite, { generationId: quoteGenerationId, targetGenerationId: "targets-16",
        publishedAt: quotedAt, state: minute === 49 ? "published" : "superseded", rows });
    }
    for (const hours of [1, 4]) {
      const nowSec = capturedAt + hours * 3600;
      const evidence = await loadLatestPublishedDexMeasuredQuoteEvidence(db, nowSec, undefined, { deferProfiles: true });
      const rejected = vi.fn();
      for (const descriptor of descriptors) {
        const target = buildMeasuredExecutionTargetValue({ ...descriptor, capturedAt: nowSec });
        const pool = makeJoinPool(target, { poolType: "curve-cryptoswap" });
        joinDexMeasuredExecutionEvidence({ nowSec, evidence, poolsByStablecoin: new Map([[target.stablecoinId, [pool]]]),
          onCurveFiatValuationRejected: rejected });
        const routes = buildP4DexExitRouteObservations({ stablecoinId: target.stablecoinId, retainedPools: [pool], observedAt: nowSec });
        if (hours === 1) {
          expect(evidence?.byTargetId.get(target.targetId)).toMatchObject({
            quoteGenerationId: "quotes-19", latestFailureReason: reason,
            observationHistory: { successfulObservationCount: 2, latestOperationalFailureAt: capturedAt + 49 * 60 },
          });
          expect(routes.observations[0]).toMatchObject({ observedAt: capturedAt + 19 * 60 });
          expect(routes.observations[0]?.executableUsd).toBeGreaterThan(0);
        } else {
          expect(routes.observations).toEqual([]);
          expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ poolId: target.poolId, stablecoinId: target.stablecoinId }));
        }
      }
    }
    sqlite.exec(`UPDATE dex_measured_execution_quotes SET quote_profile_json = json_remove(quote_profile_json,
      '$.tokenIn.marketMark.valuationPolicy', '$.tokenOut.marketMark.valuationPolicy') WHERE generation_id = 'quotes-19'`);
    const evidence = await loadLatestPublishedDexMeasuredQuoteEvidence(db, capturedAt + 3600);
    for (const target of targets) {
      expect(evidence?.byTargetId.get(target.targetId)).toMatchObject({
        quoteGenerationId: "quotes-4", observationHistory: { successfulObservationCount: 1 },
      });
    }
  });

  it.each([false, true])("refuses retained number-only JSON without renewing it (deferred=%s)", async (deferProfiles) => {
    const target = fixtureTarget("ethereum");
    const profile = fixtureProfile(target, quoteIdentity("target-generation-latest", "quote-generation-latest", 2_000));
    const { db, sqlite } = evidenceDb({ target, latest: { status: "measured", failureReason: null, profile } });
    const { blockHash: _blockHash, ...legacy } = profile;
    const retainedJson = JSON.stringify(legacy);
    sqlite.prepare("UPDATE dex_measured_execution_quotes SET quote_profile_json = ? WHERE generation_id = ?")
      .run(retainedJson, "quote-generation-latest");
    await expect(loadLatestPublishedDexMeasuredQuoteEvidence(db, 2_010, undefined, { deferProfiles }))
      .rejects.toThrow(/blockHash/);
    expect(sqlite.prepare("SELECT quote_profile_json, quoted_at FROM dex_measured_execution_quotes WHERE generation_id = ?")
      .get("quote-generation-latest")).toEqual({ quote_profile_json: retainedJson, quoted_at: 2_000 });
  });

  it("selects only complete superseded history inside the inclusive lookback", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    seedGeneration(sqlite, { generationId: "latest", targetGenerationId: "latest-targets",
      publishedAt: 20_000, state: "published", rows: [{ target, status: "failed", failureReason: "pool-revert" }] });
    const candidates = ["complete", "cutoff", "old", "failed", "candidate", "missing-row", "wrong-count"];
    for (const name of candidates) {
      const historicalTarget = fixtureTarget(name);
      const publishedAt = name === "cutoff" ? 9_200 : name === "old" ? 9_199 : 19_000;
      seedGeneration(sqlite, { generationId: name, targetGenerationId: `targets-${name}`, publishedAt,
        state: name === "failed" || name === "candidate" ? name : "superseded",
        rows: [{ target: historicalTarget, profile: fixtureProfile(historicalTarget, quoteIdentity(`targets-${name}`, name, publishedAt)) }] });
    }
    sqlite.exec("DELETE FROM dex_measured_execution_quotes WHERE generation_id = 'missing-row'");
    sqlite.exec("UPDATE surface_publication_generations SET published_rows = 2 WHERE generation_id = 'wrong-count'");
    const evidence = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 20_000);
    expect([...evidence!.byTargetId.keys()].sort()).toEqual([
      target.targetId, fixtureTarget("complete").targetId, fixtureTarget("cutoff").targetId,
    ].sort());
    expect(evidence?.byTargetId.get(fixtureTarget("cutoff").targetId)).toMatchObject({
      quoteGenerationId: "cutoff", resolution: "last-known-good",
    });
  });
  it("retains original source time across a latest request-budget-exhausted operational failure", async () => {
    const failureReason = "request-budget-exhausted";
    const measuredTarget = fixtureTarget("ethereum");
    const historicalProfile = lkgProfile(measuredTarget);
    const { db } = evidenceDb({
      target: measuredTarget,
      latest: failedQuote(failureReason),
      historical: [{ target: measuredTarget, profile: historicalProfile }],
    });

    const evidence = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 2_010, undefined, {
      deferProfiles: true,
    });
    const entry = evidence?.byTargetId.get(measuredTarget.targetId);

    expect(entry).toMatchObject({
      status: "measured",
      failureReason: null,
      quoteGenerationId: "quote-generation-lkg",
      targetGenerationId: "target-generation-lkg",
      resolution: "last-known-good",
      latestFailureReason: failureReason,
    });
    expect(entry?.profile).toBeNull();
    expect(materializeDexMeasuredQuoteProfile(entry!)?.quotedAt).toBe(1_900);
    expect(materializeDexMeasuredQuoteProfile(entry!)?.quoteGenerationId).toBe("quote-generation-lkg");
    const retainedProfile = materializeDexMeasuredQuoteProfile(entry!)!;
    expect(validateDexMeasuredExecutionProfile({
      profile: retainedProfile,
      quotedTarget: measuredTarget,
      currentTarget: measuredTarget,
      expectedTargetGenerationId: "target-generation-lkg",
      expectedQuoteGenerationId: "quote-generation-lkg",
      nowSec: retainedProfile.quotedAt + DEX_MEASURED_FRESHNESS_MAX_SEC + 1,
    })).toContain("stale-observation");
    expect(entry?.observationHistory).toMatchObject({
      completeProducerCycleCount: 2,
      successfulObservationCount: 1,
      consecutiveSuccessCount: 0,
      latestOperationalFailureAt: 2_010,
    });
  });

  it("does not resurrect a measured profile after pool-manager-code-absent proves the runtime absent", async () => {
    const failureReason = "pool-manager-code-absent";
    const measuredTarget = fixtureTarget("ethereum");
    const historicalProfile = lkgProfile(measuredTarget);
    const { db } = evidenceDb({
      target: measuredTarget,
      latest: failedQuote(failureReason),
      historical: [{ target: measuredTarget, profile: historicalProfile }],
    });

    const entry = (await loadEvidenceAt2010(db))
      ?.byTargetId.get(measuredTarget.targetId);

    expect(entry).toMatchObject({ status: "failed", resolution: "latest", failureReason });
  });

  it("logs an LKG enrichment read failure while returning current evidence", async () => {
    const measuredTarget = fixtureTarget("ethereum");
    const { db: currentDb } = evidenceDb({
      target: measuredTarget,
      latest: failedQuote("request-budget-exhausted"),
      historical: [],
    });
    const prepareCurrent = currentDb.prepare.bind(currentDb);
    const db = makeNoopD1({
      prepare: vi.fn((query: string) => {
        if (query.includes("SELECT history_generation.generation_id")) {
          return {
            bind: () => ({
              all: async () => {
                throw new Error("forced LKG D1 read failure");
              },
            }),
          };
        }
        return prepareCurrent(query);
      }),
    });
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const evidence = await loadEvidenceAt2010(db);

    expect(evidence?.byTargetId.get(measuredTarget.targetId)).toMatchObject({
      status: "failed",
      failureReason: "request-budget-exhausted",
      resolution: "latest",
    });
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"measured_execution.lkg_enrichment_failed"'),
    );
    consoleWarn.mockRestore();
  });

  it("preserves mature conservative history across a latest quoter-rpc-unavailable operational failure", async () => {
    const failureReason = "quoter-rpc-unavailable";
    const measuredTarget = fixtureTarget("ethereum");
    const newerProfile = fixtureProfile(measuredTarget, quoteIdentity("target-generation-g2", "quote-generation-g2", 1_900));
    const olderProfile = fixtureProfile(measuredTarget, quoteIdentity("target-generation-g1", "quote-generation-g1", 1_800));
    const { db } = evidenceDb({
      target: measuredTarget,
      latest: failedQuote(failureReason),
      historical: [
        { target: measuredTarget, profile: newerProfile },
        { target: measuredTarget, profile: olderProfile },
      ],
    });

    const entry = (await loadEvidenceAt2010(db))?.byTargetId.get(measuredTarget.targetId);

    expect(entry).toMatchObject({
      resolution: "last-known-good",
      quoteGenerationId: "quote-generation-g2",
      observationHistory: {
        completeProducerCycleCount: 3,
        successfulObservationCount: 2,
        consecutiveSuccessCount: 0,
        latestOperationalFailureAt: 2_010,
        conservativeStatistic: "pointwise-minimum",
      },
    });
  });

  it("does not mask deterministic pool-revert with older evidence", async () => {
    const failureReason = "pool-revert";
    const measuredTarget = fixtureTarget("ethereum");
    const historicalProfile = lkgProfile(measuredTarget);
    const { db } = evidenceDb({
      target: measuredTarget,
      latest: failedQuote(failureReason),
      historical: [{ target: measuredTarget, profile: historicalProfile }],
    });

    const evidence = await loadEvidenceAt2010(db);
    const entry = evidence?.byTargetId.get(measuredTarget.targetId);

    expect(entry).toMatchObject({
      status: "failed",
      failureReason,
      quoteGenerationId: "quote-generation-latest",
      targetGenerationId: "target-generation-latest",
      resolution: "latest",
    });
    expect(entry?.profile).toBeNull();
  });

  it("does not search past a historical deterministic failure for LKG evidence", async () => {
    const measuredTarget = fixtureTarget("ethereum");
    const olderProfile = fixtureProfile(measuredTarget, quoteIdentity("target-generation-g1", "quote-generation-g1", 1_800));
    const { db } = evidenceDb({
      target: measuredTarget,
      latest: failedQuote("request-budget-exhausted"),
      historical: [
        {
          target: measuredTarget,
          status: "failed",
          failureReason: "pool-revert",
          generationId: "quote-generation-g2",
          targetGenerationId: "target-generation-g2",
          publishedAt: 1_900,
        },
        { target: measuredTarget, profile: olderProfile, publishedAt: 1_800 },
      ],
    });

    const entry = (await loadEvidenceAt2010(db))?.byTargetId.get(measuredTarget.targetId);

    expect(entry).toMatchObject({
      status: "failed",
      failureReason: "request-budget-exhausted",
      resolution: "latest",
      quoteGenerationId: "quote-generation-latest",
    });
    expect(entry?.profile).toBeNull();
    expect(entry?.observationHistory).toBeUndefined();
  });

  it("keeps a latest measured-zero profile instead of substituting older evidence", async () => {
    const measuredTarget = fixtureTarget("ethereum");
    const latestProfile = fixtureProfile(measuredTarget, quoteIdentity("target-generation-latest", "quote-generation-latest", 2_000));
    const historicalProfile = lkgProfile(measuredTarget);
    const { db } = evidenceDb({
      target: measuredTarget,
      latest: {
        status: "measured",
        failureReason: null,
        profile: latestProfile,
      },
      historical: [{ target: measuredTarget, profile: historicalProfile }],
    });

    const evidence = await loadEvidenceAt2010(db);
    const entry = evidence?.byTargetId.get(measuredTarget.targetId);

    expect(entry).toMatchObject({
      status: "measured",
      quoteGenerationId: "quote-generation-latest",
      targetGenerationId: "target-generation-latest",
      resolution: "latest",
      latestFailureReason: null,
    });
    expect(entry?.profile?.capacityCurve.every((point) => point.executableUsd === 0)).toBe(true);
    expect(
      entry?.observationHistory?.conservativeCapacityCurve.every((point) => point.executableUsd === 0),
    ).toBe(true);
  });

  it("exposes exact-identity historical evidence for a target absent from the latest quote generation", async () => {
    const latestTarget = fixtureTarget("ethereum");
    const historicalTarget = fixtureTarget("base");
    const historicalProfile = lkgProfile(historicalTarget);
    const { db } = evidenceDb({
      target: latestTarget,
      latest: failedQuote("pool-revert"),
      historical: [{ target: historicalTarget, profile: historicalProfile }],
    });

    const evidence = await loadEvidenceAt2010(db);
    const latestEntry = evidence?.byTargetId.get(latestTarget.targetId);
    const historicalEntry = evidence?.byTargetId.get(historicalTarget.targetId);

    expect(latestEntry).toMatchObject({ status: "failed", failureReason: "pool-revert", resolution: "latest" });
    expect(historicalEntry).toMatchObject({
      status: "measured",
      resolution: "last-known-good",
      latestFailureReason: "quote-missing",
      quoteGenerationId: "quote-generation-lkg",
      targetGenerationId: "target-generation-lkg",
    });
  });

  it("loads and summarizes large historical target sets in bounded batches", async () => {
    const latestTarget = fixtureTarget("ethereum");
    const historical = Array.from({ length: 65 }, (_, index) => {
      const target = fixtureTarget(`history-${index}`);
      return {
        target,
        profile: fixtureProfile(target, quoteIdentity(`target-generation-${index}`, `quote-generation-${index}`, 1_900)),
        publishedAt: 1_900,
      };
    });
    const { db } = evidenceDb({
      target: latestTarget,
      latest: failedQuote("pool-revert"),
      historical,
    });

    const evidence = await loadEvidenceAt2010(db);

    expect(evidence?.byTargetId).toHaveLength(66);
    expect(evidence?.byTargetId.get(historical[64]!.target.targetId)).toMatchObject({
      status: "measured",
      resolution: "last-known-good",
      quoteGenerationId: "quote-generation-64",
    });
  });
});

const CLOCKED_COHORTS = [
  { generationId: "quote-generation-admitted", publishedAt: 1_300, state: "superseded" as const, quotedAt: 1_000 },
  { generationId: "quote-generation-displaced", publishedAt: 1_600, state: "superseded" as const, quotedAt: 1_240 },
  { generationId: "quote-generation-latest", publishedAt: 1_900, state: "published" as const, quotedAt: 1_600 },
];

describe("measured execution clock-bounded cohort reads", () => {
  it.each([false, true])("ages source clocks independently of publication with history=%s", async (withHistory) => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    for (const generationId of withHistory ? ["current", "prior"] : ["current"]) {
      seedGeneration(sqlite, {
        generationId, targetGenerationId: `${generationId}-targets`,
        publishedAt: generationId === "current" ? 20_000 : 19_000,
        state: generationId === "current" ? "published" : "superseded",
        rows: [{ target, profile: fixtureProfile(target, quoteIdentity(`${generationId}-targets`, generationId, generationId === "current" ? 9_200 : 9_199)) }],
      });
    }
    for (const deferProfiles of [false, true]) {
      const options = { deferProfiles, publishedAtCeilingSec: 20_000 };
      const nearExpiry = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 20_000, undefined, options);
      expect(nearExpiry?.byTargetId.get(target.targetId)?.observationHistory).toMatchObject({
        completeProducerCycleCount: withHistory ? 2 : 1,
        successfulObservationCount: 1, consecutiveSuccessCount: 1,
        latestOperationalFailureAt: null,
      });
      const expired = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 20_001, undefined, options);
      const entry = expired?.byTargetId.get(target.targetId);
      expect(expired?.publishedAt).toBe(20_000);
      expect(entry).toMatchObject({ status: "measured", latestFailureReason: null });
      expect(entry?.observationHistory).toBeUndefined();
      expect(materializeDexMeasuredQuoteProfile(entry!)?.quotedAt).toBe(9_200);
    }
    expect(sqlite.prepare(
      "SELECT status, quoted_at FROM dex_measured_execution_quotes WHERE generation_id = 'current'",
    ).get()).toEqual({ status: "measured", quoted_at: 9_200 });
  });

  it("retains twelve quarter-hour observations without leaking later supplemental history", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const targetGenerationId = "quarter-hour-targets";
    for (let opportunity = 0; opportunity < 12; opportunity++) {
      const generationId = `quarter-hour-quotes-${opportunity}`;
      const quotedAt = 1_000 + opportunity * 900;
      seedGeneration(sqlite, {
        generationId, targetGenerationId, publishedAt: quotedAt + 60,
        state: opportunity === 11 ? "published" : "superseded",
        rows: [{ target, profile: fixtureProfile(target, { targetGenerationId, quoteGenerationId: generationId, quotedAt }) }],
      });
    }
    const latest = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 10_960);
    expect(latest?.quoteGenerationId).toBe("quarter-hour-quotes-11");
    expect(latest?.byTargetId.get(target.targetId)?.observationHistory).toMatchObject({
      completeProducerCycleCount: 12, successfulObservationCount: 12,
      observationWindowStartedAt: 1_060, observationWindowEndedAt: 10_960,
    });
    const clocked = await loadLatestPublishedDexMeasuredQuoteEvidence(db, 5_560, undefined, { publishedAtCeilingSec: 5_560 });
    expect(clocked?.quoteGenerationId).toBe("quarter-hour-quotes-5");
    expect(clocked?.byTargetId.get(target.targetId)?.observationHistory).toMatchObject({
      completeProducerCycleCount: 6, successfulObservationCount: 6,
      observationWindowEndedAt: 5_560,
    });
  });

  it("reads the newest cohort published at or before the consumer clock", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const targetGenerationId = "target-generation-clocked";

    for (const cohort of CLOCKED_COHORTS) {
      seedGeneration(sqlite, { generationId: cohort.generationId, targetGenerationId,
        publishedAt: cohort.publishedAt, state: cohort.state,
        rows: [{ target, profile: fixtureProfile(target, {
          targetGenerationId,
          quoteGenerationId: cohort.generationId,
          quotedAt: cohort.quotedAt,
        }) }] });
    }

    // The consumer's pinned observation clock: the hourly DEX scoring run pins
    // routeObservedAt to its source slot, which measured cohort publication can
    // land after.
    const clockSec = 1_400;
    const unbounded = await loadEvidenceAt2010(db);
    expect(unbounded?.quoteGenerationId).toBe("quote-generation-latest");
    expect(unbounded?.byTargetId.get(target.targetId)?.observationHistory?.observationWindowEndedAt)
      .toBeGreaterThan(clockSec);

    const clocked = await loadLatestPublishedDexMeasuredQuoteEvidence(db, clockSec, undefined, {
      publishedAtCeilingSec: clockSec,
    });
    expect(clocked?.quoteGenerationId).toBe("quote-generation-admitted");
    const entry = clocked?.byTargetId.get(target.targetId);
    expect(entry?.profile?.quoteGenerationId).toBe("quote-generation-admitted");
    // Admitting the cohort is not enough: a cohort published after the clock
    // must not re-enter the observation history either, or its window end is
    // what the no-lookahead `future-history` guard rejects.
    expect(entry?.observationHistory?.observationWindowEndedAt).toBeLessThanOrEqual(clockSec);

    const deferred = await loadLatestPublishedDexMeasuredQuoteEvidence(db, clockSec, undefined, {
      deferProfiles: true,
      publishedAtCeilingSec: clockSec,
    });
    const deferredEntry = deferred?.byTargetId.get(target.targetId);
    expect(deferredEntry && materializeDexMeasuredQuoteProfile(deferredEntry)?.quoteGenerationId)
      .toBe("quote-generation-admitted");
  });

  it("keeps last-known-good resolution inside the consumer clock", async () => {
    const { db, sqlite } = databases.open();
    const measured = fixtureTarget("ethereum");
    const deferred = fixtureTarget("base");
    const targetGenerationId = "target-generation-lkg-clocked";

    for (const cohort of CLOCKED_COHORTS) {
      seedGeneration(sqlite, { generationId: cohort.generationId, targetGenerationId,
        publishedAt: cohort.publishedAt, state: cohort.state,
        rows: [
          { target: measured, profile: fixtureProfile(measured, {
            targetGenerationId, quoteGenerationId: cohort.generationId, quotedAt: cohort.quotedAt,
          }) },
          // The deferred direction is only ever measured by the displaced cohort,
          // so a clock-pinned read has no admissible evidence for it at all.
          cohort.generationId === "quote-generation-displaced"
            ? { target: deferred, profile: fixtureProfile(deferred, {
              targetGenerationId, quoteGenerationId: cohort.generationId, quotedAt: cohort.quotedAt,
            }) }
            : { target: deferred, status: "failed" as const, failureReason: "budget-deferred" },
        ] });
    }

    const clockSec = 1_400;
    expect((await loadEvidenceAt2010(db))?.byTargetId.get(deferred.targetId))
      .toMatchObject({ status: "measured", resolution: "last-known-good", quoteGenerationId: "quote-generation-displaced" });

    expect((await loadLatestPublishedDexMeasuredQuoteEvidence(db, clockSec, undefined, {
      publishedAtCeilingSec: clockSec,
    }))?.byTargetId.get(deferred.targetId))
      .toMatchObject({ status: "failed", resolution: "latest" });
  });
});

describe("measured execution generation prune", () => {
  it("prunes terminal rows in bounded batches while retaining referenced and cutoff generations", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const nowSec = 100_000;
    const cutoff = nowSec - 14_400;
    for (let index = 0; index < 18; index++) {
      seedGeneration(sqlite, { generationId: `old-${index}`, targetGenerationId: `targets-${index}`,
        publishedAt: cutoff - 100 + index, state: index % 2 ? "failed" : "rejected",
        rows: [{ target, status: "failed", failureReason: "pool-revert" }] });
    }
    for (const [generationId, publishedAt, state] of [
      ["published", cutoff - 200, "published"], ["candidate", cutoff - 190, "candidate"],
      ["cutoff", cutoff, "superseded"], ["recent", cutoff + 1, "superseded"],
    ] as const) {
      seedGeneration(sqlite, { generationId, targetGenerationId: `targets-${generationId}`,
        publishedAt, state, rows: [{ target, status: "failed", failureReason: "pool-revert" }] });
    }
    const quoteIds = () => sqlite.prepare("SELECT generation_id FROM dex_measured_execution_quotes ORDER BY generation_id")
      .all().map((row: Record<string, unknown>) => row.generation_id);
    const first = await pruneDexMeasuredExecutionGenerations(db, nowSec);
    expect(first).toMatchObject({ cutoff, deletedQuoteRows: 16, deletedTargetRows: 14,
      deletedGenerationRows: 16, deletedRows: 46, error: null });
    expect(quoteIds()).toEqual(["candidate", "cutoff", "old-16", "old-17", "published", "recent"]);
    for (let pass = 0; pass < 3; pass++) await pruneDexMeasuredExecutionGenerations(db, nowSec);
    expect(quoteIds()).toEqual(["candidate", "cutoff", "published", "recent"]);
    expect(sqlite.prepare("SELECT generation_id FROM dex_measured_execution_targets ORDER BY generation_id").all()
      .map((row: Record<string, unknown>) => row.generation_id)).toEqual(["targets-candidate", "targets-cutoff", "targets-published", "targets-recent"]);
    expect(sqlite.prepare("SELECT generation_id FROM surface_publication_generations ORDER BY generation_id").all()
      .map((row: Record<string, unknown>) => row.generation_id)).toEqual([
        "candidate", "cutoff", "published", "recent",
        "targets-candidate", "targets-cutoff", "targets-published", "targets-recent",
      ]);
  });

  it("drains a provenance-known abandoned active candidate by physical rows, then its empty ledger", async () => {
    const { db, sqlite } = databases.open();
    const nowSec = 100_000;
    const generationId = "abandoned-active-targets";
    seedMeasuredProducerAttempt(sqlite, { job: "sync-dex-liquidity", scheduleKey: "halfHourlyChartsOffset",
      invocationId: "invocation", clockSec: nowSec - 14_401 });
    // Cleanup may run beside a newer invocation of the same producer job.
    sqlite.prepare(`INSERT INTO cron_leases VALUES ('sync-dex-liquidity', 'unrelated-owner', ?, ?, ?)`).run(nowSec + 900, nowSec, nowSec);
    seedTargetCandidate(sqlite, generationId, nowSec - 14_401, 2037);
    const targetInsert = sqlite.prepare(`INSERT INTO dex_measured_execution_targets
      (generation_id, target_id, stablecoin_id, adapter_profile_id, protocol, chain, pool_id, captured_at, target_json)
      VALUES (?, ?, 'usdc-circle', 'uniswap-v3-quoter-v2', 'uniswap-v3', 'ethereum', ?, ?, '{}')`);
    for (let index = 0; index < 2_037; index++) targetInsert.run(generationId, `target-${index}`, `pool-${index}`, nowSec - 14_401);
    const count = () => Number(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_targets WHERE generation_id = ?").get(generationId)!.count);
    const ledgerQuery = sqlite.prepare("SELECT state FROM surface_publication_generations WHERE generation_id = ?");
    expect(await pruneDexMeasuredExecutionGenerations(db, nowSec)).toMatchObject({
      deletedTargetRows: 2_000, deletedGenerationRows: 0, error: null,
    });
    expect(count()).toBe(37);
    expect(ledgerQuery.get(generationId)).toMatchObject({ state: "candidate" });
    expect(await pruneDexMeasuredExecutionGenerations(db, nowSec)).toMatchObject({
      deletedTargetRows: 37, deletedGenerationRows: 1, error: null,
    });
    expect(count()).toBe(0);
    expect(ledgerQuery.get(generationId)).toBeUndefined();
  });

  it.each(["lease", "progress", "slot", "child", "quote-reference", "ledger-reference", "malformed-reference", "unknown-owner", "missing-terminal", "cutoff", "validated", "published", "shadow"] as const)(
    "retains an old candidate without positive no-owner/no-reference proof: %s",
    async (protection) => {
      const { db, sqlite } = databases.open();
      const nowSec = 100_000;
      const generationId = "protected-active-targets";
      seedMeasuredProducerAttempt(sqlite, { job: "sync-dex-liquidity", scheduleKey: "halfHourlyChartsOffset",
        invocationId: "invocation", clockSec: nowSec - 14_401 });
      seedTargetCandidate(sqlite, generationId, nowSec - 14_401, 1);
      const target = fixtureTarget("ethereum");
      sqlite.prepare(`INSERT INTO dex_measured_execution_targets
        (generation_id, target_id, stablecoin_id, adapter_profile_id, protocol, chain, pool_id, captured_at, target_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(generationId, target.targetId, target.stablecoinId, target.adapterProfileId, target.protocol,
          target.chain, target.poolId, target.capturedAt, JSON.stringify(target));
      if (protection === "lease") sqlite.prepare(`INSERT INTO cron_leases VALUES ('sync-dex-liquidity', 'owner', ?, ?, ?)`).run(nowSec, nowSec, nowSec);
      if (protection === "progress") sqlite.prepare(`INSERT INTO cron_run_progress (job, started_at, updated_at, lease_owner) VALUES ('sync-dex-liquidity', ?, ?, 'owner')`).run(nowSec - 20_000, nowSec - 20_000);
      if (protection === "slot" || protection === "child") {
        sqlite.prepare(`INSERT INTO cron_slot_executions
          (slot_key, slot_started_at, state, execution_owner, started_at, updated_at, invocation_id)
          VALUES ('halfHourlyChartsOffset', ?, ?, 'owner', ?, ?, 'invocation')`)
          .run(nowSec, protection === "slot" ? "running" : "completed", nowSec, nowSec);
      }
      if (protection === "child") sqlite.prepare(`INSERT INTO scheduled_child_attempts
        (attempt_key, schedule_key, slot_started_at, job, producer_path, producer_kind, invocation_id, attempt_no,
         execution_schedule_key, execution_slot_started_at, execution_invocation_id, execution_generation, execution_owner)
        VALUES ('attempt', 'halfHourlyChartsOffset', ?, 'sync-dex-liquidity', 'halfHourlyChartsOffset', 'scheduled-job', 'invocation', 1,
          'halfHourlyChartsOffset', ?, 'invocation', 1, 'owner')`).run(nowSec, nowSec);
      if (protection === "quote-reference") seedGeneration(sqlite, {
        generationId: "current-quote-reference", targetGenerationId: generationId, publishedAt: nowSec,
        state: "published", rows: [{ target, status: "failed", failureReason: "pool-revert" }],
      });
      if (protection === "ledger-reference" || protection === "malformed-reference") {
        sqlite.prepare(`INSERT INTO surface_publication_generations
          (surface, generation_id, started_at, state, dependency_snapshot_json)
          VALUES ('dex-measured-execution-quotes', 'empty-quote-reference', ?, 'published', ?)`)
          .run(nowSec, protection === "ledger-reference" ? JSON.stringify({ targetGenerationId: generationId }) : "{invalid");
      }
      if (protection === "unknown-owner") sqlite.prepare("UPDATE surface_publication_generations SET producer_job = NULL WHERE generation_id = ?").run(generationId);
      if (protection === "missing-terminal") sqlite.prepare("DELETE FROM cron_runs WHERE invocation_id = 'invocation'").run();
      if (protection === "cutoff") sqlite.prepare("UPDATE surface_publication_generations SET started_at = ? WHERE generation_id = ?").run(nowSec - 14_400, generationId);
      if (protection === "validated") sqlite.prepare("UPDATE surface_publication_generations SET validated_at = ? WHERE generation_id = ?").run(nowSec - 14_401, generationId);
      if (protection === "published") sqlite.prepare("UPDATE surface_publication_generations SET state = 'published', published_at = ? WHERE generation_id = ?").run(nowSec - 14_401, generationId);
      if (protection === "shadow") sqlite.prepare("UPDATE surface_publication_generations SET surface = 'dex-shadow-measured-execution-targets' WHERE generation_id = ?").run(generationId);
      expect(await pruneDexMeasuredExecutionGenerations(db, nowSec)).toMatchObject({ deletedTargetRows: 0, deletedGenerationRows: 0, error: null });
      expect(sqlite.prepare("SELECT generation_id FROM dex_measured_execution_targets WHERE generation_id = ?").get(generationId)).toBeDefined();
      expect(sqlite.prepare("SELECT generation_id FROM surface_publication_generations WHERE generation_id = ?").get(generationId)).toBeDefined();
    },
  );

  it("attributes target and quote candidates to their exact fenced scheduled producer", async () => {
    const { db, sqlite } = databases.open();
    const clockSec = 100_000;
    seedMeasuredProducerAttempt(sqlite, { job: "sync-dex-liquidity", scheduleKey: "halfHourlyChartsOffset",
      invocationId: "target-invocation", clockSec, terminal: false });
    const target = fixtureTarget("ethereum");
    const targets = await publishDexMeasuredTargetInventory({ db, targets: [target], capturedAt: clockSec });
    expect(sqlite.prepare("SELECT invocation_id FROM surface_publication_generations WHERE generation_id = ?").get(targets.generationId)!.invocation_id).toBe("target-invocation");
    seedMeasuredProducerAttempt(sqlite, { job: "sync-cl-exit-depth", scheduleKey: "halfHourlyMeasuredExecution",
      invocationId: "quote-invocation", clockSec, terminal: false });
    const quotes = await publishDexMeasuredQuoteGeneration({ db,
      targetGeneration: { ...targets, targets: [target], publishedAt: clockSec },
      outcomes: [{ target, status: "failed", failureReason: "pool-revert" }], quotedAt: clockSec });
    expect(sqlite.prepare("SELECT invocation_id FROM surface_publication_generations WHERE generation_id = ?").get(quotes.generationId)!.invocation_id).toBe("quote-invocation");
  });

  it("bounds a dense terminal generation delete to physical rows rather than generation count", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const rows = Array.from({ length: 2_037 }, (_, index) => ({
      target: { ...target, targetId: `dense-${index}` }, status: "failed" as const, failureReason: "pool-revert",
    }));
    seedGeneration(sqlite, { generationId: "dense-quotes", targetGenerationId: "dense-targets",
      publishedAt: 10_000, state: "failed", rows });
    const result = await pruneDexMeasuredExecutionGenerations(db, 100_000);
    expect(result).toMatchObject({ deletedQuoteRows: 2_000, deletedTargetRows: 0, deletedGenerationRows: 0, error: null });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_quotes").get()!.count).toBe(37);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_targets").get()!.count).toBe(2_037);
    expect(await pruneDexMeasuredExecutionGenerations(db, 100_000)).toMatchObject({
      deletedQuoteRows: 37, deletedTargetRows: 2_000, deletedGenerationRows: 1, error: null,
    });
    expect(await pruneDexMeasuredExecutionGenerations(db, 100_000)).toMatchObject({
      deletedQuoteRows: 0, deletedTargetRows: 37, deletedGenerationRows: 1, error: null,
    });
  });

  it("keeps up with recurring 600-target cohorts without accumulating expired rows", async () => {
    const { db, sqlite } = databases.open();
    const target = fixtureTarget("ethereum");
    const rows = Array.from({ length: 600 }, (_, index) => ({
      target: { ...target, targetId: `recurring-${index}` }, status: "failed" as const, failureReason: "pool-revert",
    }));
    for (let cycle = 0; cycle < 4; cycle++) {
      seedGeneration(sqlite, { generationId: `quotes-${cycle}`, targetGenerationId: `targets-${cycle}`,
        publishedAt: 10_000 + cycle * 900, state: "superseded", rows });
      expect(await pruneDexMeasuredExecutionGenerations(db, 100_000 + cycle * 900)).toMatchObject({
        deletedQuoteRows: 600, deletedTargetRows: 600, deletedGenerationRows: 2, error: null,
      });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_quotes").get()!.count).toBe(0);
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_measured_execution_targets").get()!.count).toBe(0);
    }
  });

  it("reports cleanup errors without throwing after publication", async () => {
    const db = makeNoopD1({
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error("retention unavailable");
          },
        }),
      }),
    });

    const retention = await pruneDexMeasuredExecutionGenerations(db, 1_700_000_000);

    expect(retention.deletedRows).toBe(0);
    expect(retention.error).toBe("retention unavailable");
  });
});

const PROFILE = "orca-whirlpool-exact-v1";
const nativeFixtureAccounts = Object.fromEntries(Object.entries(nativeFixture.accounts).map(([address, account]) => [address, {
  ...account, data: restoreSolanaAccountDataTuple([account.data[0], account.data[1]]),
}]));

function generation(generationId = "native-current", startedAt = 1_000): SolanaDexNativeGeneration {
  const pool = decodeWhirlpool(Uint8Array.from(Buffer.from(nativeFixtureAccounts[nativeFixture.poolAddress].data[0], "base64")), nativeFixture.slot);
  const target = buildNativeDexExecutionTarget({ chain: "solana", profileId: PROFILE, poolAddress: nativeFixture.poolAddress,
    stablecoinId: "usx-solstice", tokenMintIn: nativeFixture.tokenMintIn,
    tokenMintOut: nativeFixture.tokenMintIn === pool.tokenMintA ? pool.tokenMintB : pool.tokenMintA });
  const mintBytes = new Uint8Array(82); mintBytes[44] = 6; mintBytes[45] = 1;
  const accounts = Object.entries(nativeFixtureAccounts).map(([address, account]) => ({ address,
    account: { owner: account.owner, dataBase64: account.data[0] } }));
  for (const address of [pool.tokenMintA, pool.tokenMintB]) accounts.push({ address,
    account: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", dataBase64: Buffer.from(mintBytes).toString("base64") } });
  const bank = SolanaDexBankCaptureSchema.parse({ schemaVersion: "solana-dex-bank-v1", chain: "solana",
    profileId: PROFILE, poolAddress: nativeFixture.poolAddress, slot: nativeFixture.slot, scoreEligible: false,
    programClosureComplete: false, independentExecution: false, accounts });
  const bankRef = `${generationId}:${target.targetId}:bank:${nativeFixture.slot}`;
  return { schemaVersion: "solana-dex-generation-v1", generationId, profileId: PROFILE,
    sourceGenerationId: "original-retained-generation", startedAt, publishedAt: startedAt + 60, scoreEligible: false,
    quotes: [{ target, scoreEligible: false, bank, bankRef, proofRef: `${bankRef}:local-model`,
      programId: nativeFixtureAccounts[nativeFixture.poolAddress].owner,
      arrayAddresses: accounts.filter((account) => account.address !== nativeFixture.poolAddress && account.account.owner === nativeFixtureAccounts[nativeFixture.poolAddress].owner).map((account) => account.address),
      dependencyAddresses: [],
      inputPriceUsd: 1, inputDecimals: 6, points: [{ status: "full-fill", notionalUsd: 1_000, quotedAt: startedAt + 30,
        slot: nativeFixture.slot, amountInRaw: nativeFixture.amountIn, amountOutRaw: nativeFixture.amountOut, outputRef: `${bankRef}:quote:1000` }] }] };
}

describe("authoritative native diagnostic generations", () => {
  it("atomically publishes original native bank, proof and local-output references without EVM writes", async () => {
    const { db, sqlite } = databases.open();
    const value = generation();
    expect(await publishNativeDexGeneration(db, value)).toBe(true);
    expect(await loadCurrentNativeDexGeneration(db, PROFILE)).toEqual(value);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_measured_execution_quotes").get()).toEqual({ n: 0 });
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: PROFILE, nowSec: value.publishedAt }))
      .toMatchObject({ status: "current", scoreEligible: false, generationId: value.generationId,
        quotes: [{ status: "current", slot: nativeFixture.slot }] });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM surface_publication_generations").get()).toEqual({ n: 0 });
    expect(() => sqlite.prepare("UPDATE dex_native_generations SET score_eligible = 1").run()).toThrow();
  });

  it.each(["missing-bank", "missing-mint", "missing-array", "mixed-slot", "wrong-program", "foreign-proof", "foreign-output", "source-missing", "cetus"])("rejects %s before publication", async (kind) => {
    const { db, sqlite } = databases.open();
    const value = generation();
    const quote = value.quotes[0]!;
    if (kind === "missing-bank") quote.bank = null;
    if (kind === "missing-mint") quote.bank!.accounts = quote.bank!.accounts.filter((entry) => entry.address !== quote.target.tokenMintIn);
    if (kind === "missing-array") quote.bank!.accounts.find((entry) => entry.address === quote.arrayAddresses[0])!.account = null;
    if (kind === "mixed-slot") quote.bank!.slot++;
    if (kind === "wrong-program") quote.programId = quote.target.tokenMintIn;
    if (kind === "foreign-proof") quote.proofRef = "evm-proof";
    if (kind === "foreign-output" && quote.points[0]!.status === "full-fill") quote.points[0]!.outputRef = "old-native-success";
    if (kind === "source-missing") value.sourceGenerationId = null;
    if (kind === "cetus") Object.assign(value, { profileId: "cetus-clmm-exact-v1" });
    await expect(publishNativeDexGeneration(db, value)).rejects.toThrow();
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_generations").get()).toEqual({ n: 0 });
  });

  it("rolls back a torn quote batch and preserves the previous pointer", async () => {
    const { db, sqlite } = databases.open();
    await publishNativeDexGeneration(db, generation("prior"));
    sqlite.exec(`CREATE TRIGGER tear_native_quote AFTER INSERT ON dex_native_generation_quotes
      WHEN NEW.generation_id = 'torn' BEGIN DELETE FROM dex_native_generation_quotes WHERE generation_id = NEW.generation_id; END;`);
    await expect(publishNativeDexGeneration(db, generation("torn", 2_000))).rejects.toThrow("native-generation-incomplete");
    expect((await loadCurrentNativeDexGeneration(db, PROFILE))?.generationId).toBe("prior");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_generations WHERE generation_id = 'torn'").get()).toEqual({ n: 0 });
  });

  it("ignores unpointed newer rows and fences an older or equal-clock late writer", async () => {
    const { db } = databases.open();
    expect(await publishNativeDexGeneration(db, generation("new", 2_000))).toBe(true);
    expect(await publishNativeDexGeneration(db, generation("old", 1_000))).toBe(false);
    expect(await publishNativeDexGeneration(db, generation("same-clock", 2_000))).toBe(false);
    expect((await loadCurrentNativeDexGeneration(db, PROFILE))?.generationId).toBe("new");
  });

  it("fences a scheduled publisher whose captured lease no longer owns the execution", async () => {
    const { db, sqlite } = databases.open();
    const clockSec = Math.floor(Date.now() / 1_000);
    seedMeasuredProducerAttempt(sqlite, { job: "sync-cl-exit-depth", scheduleKey: "halfHourlyMeasuredExecution",
      invocationId: "native-owner", clockSec, terminal: false });
    const fence = await captureNativeDexPublisherFence(db, "native-owner", 1, clockSec);
    sqlite.prepare("UPDATE cron_leases SET lease_owner = 'replacement' WHERE job = 'sync-cl-exit-depth'").run();
    expect(await publishNativeDexGeneration(db, generation(), undefined, fence)).toBe(false);
    expect(await loadCurrentNativeDexGeneration(db, PROFILE)).toBeNull();
  });

  it("keeps current failed/unavailable outcomes, never falls back to a successful generation", async () => {
    const { db } = databases.open();
    await publishNativeDexGeneration(db, generation("good"));
    const value = generation("failed", 2_000);
    value.quotes[0]!.points = [{ status: "failed", reason: "native-array-exhausted", notionalUsd: 1_000, quotedAt: 2_010 },
      { status: "unavailable", reason: "native-bank-unavailable", notionalUsd: 100_000, quotedAt: 2_010 }];
    await publishNativeDexGeneration(db, value);
    expect(await loadCurrentNativeDexGeneration(db, PROFILE)).toEqual(value);
  });

  it("isolates both family pointers and rejects a retained row count mismatch on read", async () => {
    const { db, sqlite } = databases.open();
    await publishNativeDexGeneration(db, generation());
    expect(await loadCurrentNativeDexGeneration(db, "raydium-clmm-exact-v1")).toBeNull();
    sqlite.prepare("DELETE FROM dex_native_generation_quotes").run();
    await expect(loadCurrentNativeDexGeneration(db, PROFILE)).rejects.toThrow("native-generation-incomplete");
  });

  it("uses bounded indexed seven-day retention, cascades quote rows, and protects stale current pointers", async () => {
    const { db, sqlite } = databases.open();
    for (let i = 0; i < 20; i++) await publishNativeDexGeneration(db, generation(`old-${i}`, 1_000 + i * 100));
    await pruneNativeDexGenerations(db, 2_000_000);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_generations").get()).toEqual({ n: 4 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_generation_quotes").get()).toEqual({ n: 4 });
    await pruneNativeDexGenerations(db, 2_000_000);
    expect((await loadCurrentNativeDexGeneration(db, PROFILE))?.generationId).toBe("old-19");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_generations").get()).toEqual({ n: 1 });
    expect(JSON.stringify(sqlite.prepare(`EXPLAIN QUERY PLAN SELECT generation_id FROM dex_native_generations
      WHERE published_at < ? ORDER BY published_at, generation_id LIMIT 16`).all(2_000_000))).toContain("idx_dex_native_generations_retention");
  });

  it("rolls back the entire publication when a quote insert fails", async () => {
    const { sqlite } = databases.open();
    const db = createSqliteD1(sqlite, { onRun: (sql) => { if (sql.startsWith("INSERT INTO dex_native_generation_quotes")) throw new Error("quote-write-failed"); } });
    await expect(publishNativeDexGeneration(db, generation())).rejects.toThrow("quote-write-failed");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_generations").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_native_publication_pointers").get()).toEqual({ n: 0 });
  });
});
