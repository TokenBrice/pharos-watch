import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeWorkerSafetyScoreV9Publication as makePublication, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import { createSafetyScoreV9FullRegistryInput, FULL_REGISTRY_CLOCK_SEC } from "./fixtures/safety-score-v9-full-registry-input";
import { createReportCardsFixedInput } from "../../test-helpers/report-cards-fixed-input";
import { canonicalV9RouteKey } from "@shared/lib/safety-score-v9/facts";
import { normalizeSafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import type { SafetyScoreV9CompilerInput } from "../safety-score-v9/native-input";
import { makeV9FixedInput } from "../../test-helpers/v9-fixed-input";
import * as fixedInputCodec from "../report-cards-fixed-input-cache-codec";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { createLatestSchemaFixtureTracker, type createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { currentInput } from "./safety-score-v9-publication-store.test-support";
import * as publicMaterialization from "../report-cards-v9-materialization";
import { materializeV9AcceptedPublication } from "../report-cards-v9-materialization";
import { SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY, SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY } from "../safety-score-v9/publication-codec";
import type * as PublicationStore from "../safety-score-v9/publication-store";
import { loadSafetyScoreV9PublicationStoredRow } from "../safety-score-v9/publication-chunks";
import * as publicationHealth from "../safety-score-v9/publication-health";
import * as publicationAttempts from "../safety-score-v9/publication-attempts";
import type * as AcceptedProjectionReaders from "../safety-score-v9/accepted-projection-readers";
import { buildSafetyScoreV9AcceptedBaselineProjection } from "../safety-score-v9/accepted-projections";
import type { SafetyScoreV9CurrentResponse } from "@shared/types/safety-score-v9-public";
import { runSafetyScoreV9Publication as runPublication, getSafetyScoreV9PublicationBudgetMs } from "../safety-score-v9/publication-runner";
import { logPublicationGenerationDeltas, heldPublicationHealth, observationCoverageFloors, publicationAttempt, summarizeHoldReasons } from "../safety-score-v9/publication-lifecycle-helpers";
import { retryPendingSafetyScoreV9PublicMaterialization, recoverSafetyScoreV9PublicMaterialization } from "../safety-score-v9/publication-materialization";
import { safeFailure, SafetyScoreV9AcceptedBaselineProjectionError } from "../safety-score-v9/publication-failure";
import { V9_PUBLIC_MATERIALIZATION_CACHE_KEY } from "@shared/types/report-cards-v9-materialization";
import * as publicationCodec from "../safety-score-v9/publication-codec";
import * as evaluateSet from "@shared/lib/safety-score-v9/evaluate-set";
import { loadReviewedLaneEmitterCatalog } from "../safety-score-v9/lane-emitter-catalog";
import { persistLaneIncidentCertificates } from "../safety-score-v9/lane-incident-certificate-store";
import { V9LaneIncidentCertificateSchema } from "@shared/types/safety-score-v9-incidents";
import { parseSafetyScoreV9PublicationReplayCapture, replayLaneIncidentCertificates } from "../safety-score-v9/publication-replay-capture";

const mocks = vi.hoisted(() => ({
  assess: vi.fn(),
  build: vi.fn(),
  loadBaseline: vi.fn(),
  loadIdentity: vi.fn(),
  loadHealth: vi.fn(),
  persist: vi.fn(),
  persistAttempt: vi.fn(),
  persistAlertEnvelope: vi.fn(),
}));

vi.mock("../alert-safety-source-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../alert-safety-source-cache")>(),
  persistAlertSafetyV9SourceEnvelope: mocks.persistAlertEnvelope,
}));

vi.mock("../safety-score-v9/candidate", () => ({
  buildSafetyScoreV9PublicationFromOwnedInput: mocks.build,
}));
vi.mock("../safety-score-v9/publication-assessment", async (importOriginal) => ({
  ...await importOriginal<
    typeof import("../safety-score-v9/publication-assessment")
  >(),
  assessV9Publication: mocks.assess,
}));
vi.mock("../safety-score-v9/publication-store", async (importOriginal) => {
  const original = await importOriginal<typeof PublicationStore>();
  mocks.loadIdentity.mockImplementation(original.loadSafetyScoreV9PublicationIdentityEnvelope);
  return {
    ...original,
    persistSafetyScoreV9Publication: mocks.persist,
    persistSafetyScoreV9PublicationAttempt: mocks.persistAttempt,
    loadSafetyScoreV9PublicationIdentityEnvelope: mocks.loadIdentity,
  };
});
vi.mock("../safety-score-v9/publication-health", async (importOriginal) => {
  const original = await importOriginal<typeof publicationHealth>();
  mocks.loadHealth.mockImplementation(original.loadSafetyScoreV9PublicationHealth);
  return { ...original, loadSafetyScoreV9PublicationHealth: mocks.loadHealth };
});
vi.mock("../safety-score-v9/accepted-projection-readers", async (importOriginal) => ({
  ...await importOriginal<typeof AcceptedProjectionReaders>(),
  loadSafetyScoreV9AcceptedBaselineState: mocks.loadBaseline,
}));

// The unmocked store: cases persist through it while asserting on the mocked wrappers.
const store = await vi.importActual<typeof PublicationStore>("../safety-score-v9/publication-store");
const fixedInput = makeV9FixedInput({ assetId: "usdc-circle" });

const makeLargeCohortPublication = () => makePublication({
  baseInputGenerationId: fixedInput.baseInputGenerationId, publishedAtSec: fixedInput.clockSec,
  publicationGenerationId: "report-cards:v9:large-cohort",
  cards: Array.from({ length: 397 }, (_, index) => makeWorkerV9Card({
    id: index === 0 ? "usdc-circle" : `v9-staging-coin-${String(index).padStart(3, "0")}`,
    evidence: { level: "adequate", freshness: "current", reasons: [{
      code: "unresolved-control-identity", message: "\u00e9".repeat(6_000), path: "control:incidentState",
    }] },
  })),
});

const makePriorPublication = () => makePublication({
  publishedAtSec: fixedInput.clockSec - 100, publicationGenerationId: "report-cards:v9:prior",
});

const makeAcceptedPublication = (overrides: Partial<SafetyScoreV9CurrentResponse> = {}) => makePublication({
  baseInputGenerationId: fixedInput.baseInputGenerationId, publicationGenerationId: "report-cards:v9:accepted", publishedAtSec: fixedInput.clockSec - 30, ...overrides,
});

const makeCurrentPublication = () => makePublication({
  baseInputGenerationId: fixedInput.baseInputGenerationId, publishedAtSec: fixedInput.clockSec,
});
// Building the production-scale registry snapshot is the expensive part of the
// three full-registry cases; each takes a clone so no test observes another's
// mutations.
const fullRegistryInput = createSafetyScoreV9FullRegistryInput();
const noMeasuredExitExpiry = { assetIds: [], witnessesByAssetId: {} };
const missingLaneCertificateWarnings = loadReviewedLaneEmitterCatalog().descriptors
  .map((row) => `lane-incident-certificate-missing:${row.subjectDeploymentKey}`).sort();
const CACHE_KEYS = publicationHealth.SAFETY_SCORE_V9_CACHE_KEYS;
const ACCEPTED_CACHE_KEYS = [
  CACHE_KEYS.publication, CACHE_KEYS.scoreIndex, CACHE_KEYS.publicationHealth,
  CACHE_KEYS.acceptedBaseline, CACHE_KEYS.lenderCollateral,
];
const NOOP_DB = {} as D1Database;
const fixtures = createLatestSchemaFixtureTracker();
type SqliteDb = ReturnType<typeof createLatestSchemaSqlite>["sqlite"];

function makeBuildResult(candidate: SafetyScoreV9CurrentResponse = makeCurrentPublication(), overrides: Record<string, unknown> = {}) {
  return {
    candidate,
    compilerFactSchemaDigest: "1".repeat(64),
    producerCapabilityDigest: "2".repeat(64),
    quarantines: [],
    quarantineAffectedAssetIds: [],
    bridgeJoinDiagnostics: [],
    measuredExitExpiry: noMeasuredExitExpiry,
    ...overrides,
  };
}

function interceptAfterCacheCommit(db: D1Database, sqlite: SqliteDb, key: string, onCommit: () => void) {
  const batch = db.batch.bind(db);
  return vi.spyOn(db, "batch").mockImplementation(async (statements) => {
    const results = await batch(statements);
    if (sqlite.prepare("SELECT key FROM cache WHERE key = ?").get(key)) onCommit();
    return results;
  });
}

function expectFailedAttempt(
  stage: string,
  extraFailure: Record<string, unknown> = {},
  extraInput: Record<string, unknown> = {},
  extraAttempt: Record<string, unknown> = {},
) {
  expect(mocks.persistAttempt).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      ...extraInput,
      publicationAttempt: expect.objectContaining({
        outcome: "failed",
        failure: expect.objectContaining({ stage, ...extraFailure }),
        ...extraAttempt,
      }),
    }),
  );
}

function acceptedBaseline(publication: SafetyScoreV9CurrentResponse, held = false) {
  return {
    kind: "accepted" as const,
    projection: buildSafetyScoreV9AcceptedBaselineProjection(publication),
    health: {
      ...currentInput(publication).publicationHealth,
      ...(held ? { status: "held" as const, heldSinceSec: publication.publishedAtSec, reasons: [{ code: "dex-stale" as const }] } : {}),
    },
  };
}

async function expectAcceptedCurrent(db: D1Database) {
  expect((await store.loadSafetyScoreV9Publication(db))?.publishedAtSec).toBe(fixedInput.clockSec);
  expect((await publicationHealth.loadSafetyScoreV9PublicationHealth(db))?.status).toBe("current");
}

const liveManifests = (sqlite: SqliteDb, kind: "public" | "site", generationId: string) =>
  sqlite.prepare(`SELECT count(*) AS n FROM safety_score_${kind}_manifests WHERE generation_id = ? AND retired_at IS NULL`).get(generationId)!.n;

const persistDeferred = (db: D1Database, publication: SafetyScoreV9CurrentResponse) =>
  store.persistSafetyScoreV9Publication(db, { ...currentInput(publication), deferPublicMaterialization: true });

const restorePersistStore = () => mocks.persist.mockImplementation(store.persistSafetyScoreV9Publication);

async function runDelayedPublication(opts: {
  latencyMs: number;
  buildMs: number;
  deferPublicMaterialization: boolean;
  failOnSecondStaging?: boolean;
}) {
  const { sqlite, db } = fixtures.open();
  const prior = makePriorPublication();
  const candidate = makeLargeCohortPublication();
  const start = Date.now();
  let elapsedMs = 0;
  let stagingCalls = 0;
  const deadline = new AbortController();
  const stagingStatements = new WeakSet<D1PreparedStatement>();
  const delayedDb: D1Database = {
    ...db,
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      if (sql.startsWith("INSERT OR IGNORE INTO safety_score_")) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          stagingStatements.add(bound);
          return bound;
        };
      }
      return statement;
    },
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
      const result = await db.batch<T>(statements);
      if (statements.every((statement) => stagingStatements.has(statement))) {
        stagingCalls++;
        elapsedMs += opts.latencyMs;
        if (stagingCalls > 1 && opts.failOnSecondStaging) throw RangeError();
        if (elapsedMs >= getSafetyScoreV9PublicationBudgetMs(start, start + 180_000)) {
          deadline.abort(new DOMException("Staging exhausted the publication window", "TimeoutError"));
        }
      }
      return result;
    },
  };
  if (opts.deferPublicMaterialization) {
    const persistedPrior = await persistDeferred(db, prior);
    await materializeV9AcceptedPublication(db, persistedPrior.acceptedMaterialization!);
  } else {
    await store.persistSafetyScoreV9Publication(db, currentInput(prior));
  }
  const acceptedRows = sqlite.prepare("SELECT key, value, updated_at FROM cache WHERE key IN (?, ?, ?, ?, ?) ORDER BY key");
  const before = acceptedRows.all(...ACCEPTED_CACHE_KEYS);
  mocks.loadBaseline.mockResolvedValue(acceptedBaseline(prior));
  mocks.build.mockImplementationOnce(() => {
    elapsedMs = opts.buildMs;
    return makeBuildResult(candidate);
  });
  restorePersistStore();
  mocks.persistAttempt.mockImplementation(store.persistSafetyScoreV9PublicationAttempt);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => start + elapsedMs);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  try {
    const result = await runPublication({
      db: delayedDb, fixedInput, nowSec: fixedInput.clockSec, publicationDeadlineMs: start + 180_000,
      ...(opts.deferPublicMaterialization ? { deferPublicMaterialization: true } : {}),
    });
    expect(timeout).toHaveBeenNthCalledWith(1, 165_000);
    expect(stagingCalls).toBeGreaterThan(0);
    return { sqlite, db, prior, candidate, start, elapsedMs, stagingCalls, acceptedRows, before, result };
  } finally {
    clock.mockRestore();
    timeout.mockRestore();
  }
}

type Enrich = Extract<Parameters<typeof runPublication>[0], { capturedInput: unknown }>["capturedInput"]["enrich"];
const publishCaptured = (enrich: Enrich, input = fixedInput) => runPublication({
  db: NOOP_DB, nowSec: input.clockSec, capturedInput: { owner: { value: normalizeSafetyScoreV9CompilerInput(input) }, enrich },
});

/** A full-registry draft with current producers, judged by the real assessment. */
async function draftForRealAssessment(coverageRatio: number) {
  const { assessV9Publication } = await vi.importActual<typeof import("../safety-score-v9/publication-assessment")>("../safety-score-v9/publication-assessment");
  mocks.assess.mockImplementation(assessV9Publication);
  const { baseInputGenerationId: _baseId, ...draft } = structuredClone(fullRegistryInput);
  draft.v9PublicationInputHealth = {
    dex: { state: "current", generationId: draft.dexGenerationId, updatedAtSec: draft.clockSec },
    redemption: { state: "not-applicable", generationId: null, updatedAtSec: null },
    liveReserves: { state: "available", coverageRatio },
  };
  return draft;
}

const publish = (input: Omit<Extract<Parameters<typeof runPublication>[0], { fixedInput: unknown }>, "db">) => runPublication({ db: NOOP_DB, ...input });

describe("Safety Score V9 publication runner", () => {
  beforeEach(() => {
    mocks.assess.mockReset().mockReturnValue({ decision: "publish", reasons: [], affectedAssetIds: [] });
    mocks.build.mockReset().mockReturnValue(makeBuildResult());
    mocks.loadBaseline.mockReset().mockResolvedValue({ kind: "bootstrap", health: null });
    mocks.loadIdentity.mockClear();
    mocks.loadHealth.mockClear();
    mocks.persist.mockReset().mockResolvedValue(null);
    mocks.persistAttempt.mockReset().mockResolvedValue(undefined);
    mocks.persistAlertEnvelope.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    fixtures.closeAll();
    vi.useRealTimers();
  });

  it("retains exactly the compiled lane witnesses in the accepted replay capture", async () => {
    const { sqlite, db } = fixtures.open();
    const descriptors = loadReviewedLaneEmitterCatalog().descriptors;
    const descriptor = descriptors[0]!;
    const families = [...new Set(descriptor.emitters.flatMap((emitter) => emitter.families))];
    const certificate = V9LaneIncidentCertificateSchema.parse({
      schemaVersion: 1, certificateId: "lane-cert:runner-current", evidenceClass: "explorer-events",
      subjectDeploymentKey: descriptor.subjectDeploymentKey, fromBlock: 100, toBlock: 200,
      toBlockHash: `0x${"1".repeat(64)}`, windowStartSec: fixedInput.clockSec - 100,
      windowEndSec: fixedInput.clockSec - 60, observedAtSec: fixedInput.clockSec - 30,
      screeningPolicyDigest: descriptor.screeningPolicyDigest, logDigest: "d".repeat(64),
      emitters: descriptor.emitters.map((emitter) => ({
        address: emitter.address, families: emitter.families,
        expectedRuntimeCodeSha256: emitter.reviewedRuntimePin.split(":")[1],
        runtimeCodeSha256: emitter.reviewedRuntimePin.split(":")[1],
      })),
      screenedTopics: families.map((family) => ({ family, topic0: `0x${"2".repeat(64)}`, signature: `${family}()` })),
      eventCounts: Object.fromEntries(families.map((family) => [family, 0])), finding: "no-material-admin-event",
    });
    await persistLaneIncidentCertificates(db, [{ certificate, contributorControlIds: descriptor.contributorControlIds }], fixedInput.clockSec);
    restorePersistStore();
    const result = await runPublication({ db, fixedInput, fixedInputCacheValue: "exact-base" });
    expect(result.status).toBe("published");
    if (result.status !== "published") throw new Error("expected published");
    const compiled = mocks.build.mock.calls[0]![0];
    const expectedCertificates = new Map([[descriptor.subjectDeploymentKey, { screeningSetId: descriptor.screeningSetId, certificate }]]);
    expect(compiled.laneIncidentCertificates).toEqual(expectedCertificates);
    expect(compiled.laneEmitterDescriptors).toEqual(descriptors);
    const retained = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY)!;
    const capture = await parseSafetyScoreV9PublicationReplayCapture(String(retained.value), fixedInput);
    expect(capture.laneScreening).not.toBeNull();
    expect(replayLaneIncidentCertificates(capture.laneScreening!)).toEqual(expectedCertificates);
    expect(capture.laneScreening!.descriptors).toEqual(descriptors);
    expect(result.warnings).toEqual(missingLaneCertificateWarnings.filter((warning) => !warning.endsWith(descriptor.subjectDeploymentKey)));
  });

  it("ignores generation churn and warns beyond the sample", () => {
    const pub = makePublication({ cards: Array.from({ length: 22 }, (_, i) => makeWorkerV9Card({ id: `coin-${100 + i}` })) });
    const prior = acceptedBaseline(pub).projection.baseline;
    prior.cards.forEach((c, i) => {
      c.primaryRouteKey = i ? "dex:old:pool" : "redemption:old:reviewed";
      if (i === 21) c.pillarScores!.exit = 0;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logPublicationGenerationDeltas(pub, prior);
    expect(JSON.parse(warn.mock.calls[0]![0]).metadata.primaryRouteChurnCount).toBe(21);
    warn.mockRestore();
  });

  it.each([
    ["info", 1_000_000, 500_001], ["warn", 1_000_000, 500_000], ["info", 99_999, 1],
  ] as const)("logs %s when primary route capacity moves from %s to %s USD", (level, acceptedCapacityUsd, candidateCapacityUsd) => {
    const card = makeWorkerV9Card();
    Object.assign(card.breakdowns!.exit.primaryRoute!, { capacity: { executableUsd: candidateCapacityUsd } });
    const pub = makePublication({ cards: [card] });
    const prior = acceptedBaseline(pub).projection.baseline;
    prior.cards[0]!.primaryRouteCapacityUsd = acceptedCapacityUsd;
    const log = vi.spyOn(console, level).mockImplementation(() => {});
    logPublicationGenerationDeltas(pub, prior);
    expect(JSON.parse(log.mock.calls[0]![0]).metadata).toMatchObject({ capacityChangesCount: 1, primaryRouteChurnCount: 0,
      capacityChanges: [{ assetId: card.id, acceptedCapacityUsd, candidateCapacityUsd, deltaUsd: candidateCapacityUsd - acceptedCapacityUsd }] });
    log.mockRestore();
  });

  it("retries an unselected acceptance without changing canonical bytes", async () => {
    const { sqlite, db } = fixtures.open();
    const publication = makePublication();
    await persistDeferred(db, publication);
    const acceptedRows = sqlite.prepare("SELECT * FROM cache ORDER BY key").all();
    vi.useFakeTimers({ toFake: ["Date"] });
    const retry = await retryPendingSafetyScoreV9PublicMaterialization(db, undefined, Date.now() + 180_000);
    expect(retry).toMatchObject({ status: "materialized", publicationGenerationId: publication.publicationGenerationId, budgetMs: 175_000 });
    expect(Object.values(retry!).every((value) => value === null || typeof value === "string" || typeof value === "number")).toBe(true);
    for (const row of acceptedRows) expect(sqlite.prepare("SELECT * FROM cache WHERE key = ?").get(row.key)).toEqual(row);
    const decode = vi.spyOn(publicationCodec, "parseSafetyScoreV9Publication");
    const materialize = vi.spyOn(publicMaterialization, "materializeV9AcceptedPublication");
    try {
      expect(await retryPendingSafetyScoreV9PublicMaterialization(db, undefined, Date.now() + 180_000)).toBeNull();
      expect(decode).not.toHaveBeenCalled();
      expect(materialize).not.toHaveBeenCalled();
    } finally { decode.mockRestore(); materialize.mockRestore(); }
  });

  it("skips a generation with a recorded recovery failure when skipPriorFailedGeneration is enabled", async () => {
    const { sqlite, db } = fixtures.open();
    const publication = makePublication();
    await persistDeferred(db, publication);
    sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      CACHE_KEYS.publicMaterializationFailure,
      JSON.stringify({ publicationGenerationId: publication.publicationGenerationId, reason: "v9-public-materialization-retry-failed" }),
      publication.publishedAtSec,
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    const decode = vi.spyOn(publicationCodec, "parseSafetyScoreV9Publication");
    try {
      const result = await recoverSafetyScoreV9PublicMaterialization(
        db, new AbortController().signal, Date.now() + 180_000, { skipPriorFailedGeneration: true },
      );
      expect(result.status).toBe("skipped_neutral");
      expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "v9-public-materialization-retry-already-failed" });
      expect(decode).not.toHaveBeenCalled();
    } finally { decode.mockRestore(); }
  });

  it.each(["aborted", "ambiguous", "deadline"])("confirms committed selection after a late %s outcome", async (mode) => {
    const { sqlite, db } = fixtures.open();
    const publication = makePublication();
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["Date"] });
    const deadlineMs = Date.now() + 180_000;
    await persistDeferred(db, publication);
    const spy = interceptAfterCacheCommit(db, sqlite, V9_PUBLIC_MATERIALIZATION_CACHE_KEY, () => {
      if (mode === "deadline") vi.setSystemTime(deadlineMs + 1);
      else controller.abort(new DOMException("Late abort", "AbortError"));
      if (mode === "ambiguous") throw new Error("Acknowledgement lost after commit");
    });
    try {
      const result = await recoverSafetyScoreV9PublicMaterialization(db, controller.signal, deadlineMs);
      expect(result.status).toBe("ok");
      expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "v9-public-materialization-retry-materialized" });
    } finally { spy.mockRestore(); }
  });

  it.each(["failed", "timeout"])("records %s recovery without a candidate computation", async (mode) => {
    const error = mode === "timeout" ? new DOMException("Timeout", "TimeoutError") : new Error("D1 unavailable");
    const db = makeNoopD1({ prepare: () => { throw error; } });
    const result = await recoverSafetyScoreV9PublicMaterialization(db, new AbortController().signal, Date.now() + 180_000);
    expect(result.status).toBe("degraded");
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: `v9-public-materialization-retry-${mode}` });
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it.each([
    { remainingMs: 180_000, budgetMs: 175_000 },
    { remainingMs: 140_000, budgetMs: 135_000 },
    { remainingMs: 5_000, budgetMs: 0 },
  ])("caps retry at $budgetMs ms with $remainingMs ms remaining", async ({ remainingMs, budgetMs }) => {
    const { db } = fixtures.open();
    vi.useFakeTimers({ toFake: ["Date"] });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const prepare = vi.spyOn(db, "prepare");
    try {
      const result = await retryPendingSafetyScoreV9PublicMaterialization(db, undefined, Date.now() + remainingMs);
      if (budgetMs === 0) {
        expect(result).toMatchObject({ status: "skipped", budgetMs: 0, reason: "v9-public-materialization-retry-insufficient-budget" });
        expect(prepare).not.toHaveBeenCalled();
        expect(timeout).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ status: "skipped", reason: "v9-public-materialization-retry-source-unavailable" });
        expect(timeout).toHaveBeenCalledWith(budgetMs);
        expect(remainingMs - budgetMs).toBe(5_000);
      }
    } finally { timeout.mockRestore(); prepare.mockRestore(); }
  });

  it("stops before decode when metadata IO consumes the retry budget before its timer fires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const decode = vi.spyOn(publicationCodec, "parseSafetyScoreV9Publication");
    const db = makeNoopD1({ prepare: () => ({ bind: () => ({ first: async () => { vi.setSystemTime(now + 175_001); return null; } }) }) });
    try {
      await expect(retryPendingSafetyScoreV9PublicMaterialization(db, undefined, now + 180_000)).rejects.toMatchObject({ name: "TimeoutError" });
      expect(decode).not.toHaveBeenCalled();
    } finally { decode.mockRestore(); }
  });

  it("does not roll back accepted cards when the journal D1 read throws", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec("DROP TABLE safety_score_publication_journal");
    restorePersistStore();
    const result = await runPublication({ db, fixedInput, nowSec: fixedInput.clockSec });
    expect(result).toMatchObject({ status: "published", journal: { status: "failed", reason: "journal-write-failed", rows: 0 } });
    await expectAcceptedCurrent(db);
  });

  const runWithArchive = (db: D1Database, put: ReturnType<typeof vi.fn>, fixedInputCacheValue = "exact-base") =>
    runPublication({ db, fixedInput, fixedInputCacheValue, nowSec: fixedInput.clockSec, captureArchiveBucket: { put } as unknown as R2Bucket });

  it("publishes despite replay serialization failure and retains the previous generation pair", async () => {
    const { sqlite, db } = fixtures.open();
    const prior = makePriorPublication();
    const serialization = vi.spyOn(fixedInputCodec, "buildFixedInputCacheEntry").mockRejectedValueOnce(new Error("Replay delta exceeds byte ceiling"));
    const put = vi.fn().mockResolvedValue({ key: "stored" });
    try {
      await store.persistSafetyScoreV9Publication(db, { ...currentInput(prior), publicationReplayCaptureValue: "prior-delta", publicationReplayBaseValue: "prior-base" });
      restorePersistStore();
      const result = await runWithArchive(db, put, "current-base");
      expect(result).toMatchObject({ status: "published", captureArchive: { status: "skipped", reason: "accepted-replay-unavailable" } });
      expect(put).not.toHaveBeenCalled();
      expect((await store.loadSafetyScoreV9Publication(db))?.publishedAtSec).toBe(fixedInput.clockSec);
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY)?.value).toBe("prior-delta");
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY)?.value).toBe("prior-base");
    } finally { serialization.mockRestore(); }
  });

  it.each(["upload", "index"] as const)("never rolls back accepted publication on archive %s failure", async (failure) => {
    const { sqlite, db } = fixtures.open();
    const put = vi.fn().mockResolvedValue({ key: "stored" });
    if (failure === "upload") put.mockRejectedValue(new Error("R2 unavailable"));
    else sqlite.exec("DROP TABLE safety_score_capture_archive");
    restorePersistStore();
    const result = await runWithArchive(db, put);
    expect(result).toMatchObject({ status: "published", captureArchive: { status: "failed", reason: failure === "upload" ? "capture-upload-failed" : "capture-index-write-failed" } });
    await expectAcceptedCurrent(db);
    expect(put).toHaveBeenCalledOnce();
  });

  it.each(["held", "failed"] as const)("archives nothing when publication is %s", async (outcome) => {
    const { sqlite, db } = fixtures.open();
    const put = vi.fn().mockResolvedValue({ key: "stored" });
    restorePersistStore();
    if (outcome === "held") mocks.assess.mockReturnValue({ decision: "hold", reasons: [{ code: "dex-stale" }], affectedAssetIds: [] });
    else mocks.persist.mockRejectedValue(new Error("canonical write failed"));
    const result = await runWithArchive(db, put);
    expect(result).toMatchObject({ status: outcome, captureArchive: { status: "skipped", reason: `publication-${outcome}` } });
    expect(put).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT count(*) AS n FROM safety_score_capture_archive").get()?.n).toBe(0);
  });

  it("archives the newly accepted cache transports even when the journal fails", async () => {
    const { sqlite, db } = fixtures.open();
    const put = vi.fn().mockResolvedValue({ key: "stored" });
    sqlite.exec("DROP TABLE safety_score_publication_journal");
    restorePersistStore();
    const result = await runWithArchive(db, put);
    expect(result).toMatchObject({ status: "published", journal: { status: "failed" }, captureArchive: { status: "written" } });
    const object = JSON.parse(put.mock.calls[0]![1]);
    for (const row of [object.base, object.delta]) {
      expect(sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(row.key)).toEqual({ value: row.value, updated_at: row.updatedAt });
    }
    expect(await loadSafetyScoreV9PublicationStoredRow(db)).toEqual({ value: object.cards.value, updatedAt: object.cards.updatedAt });
    expect(sqlite.prepare("SELECT generation_id FROM safety_score_capture_archive").get())
      .toEqual({ generation_id: result.status === "published" ? result.publicationGenerationId : null });
  });

  it("fails before compiling when the accepted publication is missing its baseline projection", async () => {
    const { sqlite, db } = fixtures.open();
    const prior = makePublication({ publishedAtSec: fixedInput.clockSec - 100 });
    await store.persistSafetyScoreV9Publication(db, currentInput(prior));
    sqlite.prepare("DELETE FROM cache WHERE key = ?").run(CACHE_KEYS.acceptedBaseline);
    const before = sqlite.prepare("SELECT key, value, updated_at FROM cache ORDER BY key").all();
    const readers = await vi.importActual<typeof AcceptedProjectionReaders>("../safety-score-v9/accepted-projection-readers");
    mocks.loadBaseline.mockImplementation(readers.loadSafetyScoreV9AcceptedBaselineState);
    mocks.persistAttempt.mockImplementation(store.persistSafetyScoreV9PublicationAttempt);
    const result = await runPublication({ db, fixedInput, nowSec: fixedInput.clockSec });
    expect(result).toMatchObject({ status: "failed", stage: "publication-gate", code: "safety-score-v9-accepted-baseline-projection-missing" });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expect((await publicationAttempts.loadSafetyScoreV9FailedPublicationAttempt(db))?.failure?.code).toBe("safety-score-v9-accepted-baseline-projection-missing");
    for (const row of before) {
      if (row.key === CACHE_KEYS.publicationAttempt) continue;
      expect(sqlite.prepare("SELECT key, value, updated_at FROM cache WHERE key = ?").get(row.key)).toEqual(row);
    }
  });

  it("uses the retained baseline while publication health is held", async () => {
    const state = acceptedBaseline(makePublication({ publishedAtSec: fixedInput.clockSec - 100 }), true);
    mocks.loadBaseline.mockResolvedValue(state);
    expect((await publish({ fixedInput })).status).toBe("published");
    expect(mocks.assess).toHaveBeenCalledWith(expect.objectContaining({ acceptedPublication: state.projection.baseline }));
  });

  it.each([
    ["projection-missing", "missing"],
    ["projection-invalid", "invalid"],
    ["publication-invalid", "invalid"],
    ["publication-mismatch", "publication-mismatch"],
    ["health-unavailable", "invalid"],
    ["health-mismatch", "publication-mismatch"],
    ["read-failed", "read-failed"],
  ] as const)("records a named pre-compile failure for %s", async (reason, suffix) => {
    mocks.loadBaseline.mockResolvedValue({ kind: "unavailable", reason });
    const code = `safety-score-v9-accepted-baseline-projection-${suffix}`;
    const error = new SafetyScoreV9AcceptedBaselineProjectionError(reason);
    expect(error.code).toBe(code);
    expect(safeFailure(error, "publication-gate")).toEqual({
      code, message: `Accepted Safety Score v9 baseline projection unavailable: ${reason}`,
    });
    expect(await publish({ fixedInput })).toMatchObject({ status: "failed", stage: "publication-gate", code });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expectFailedAttempt("publication-gate", { code });
  });

  it("publishes an accepted canonical candidate", async () => {
    const result = await publish({ fixedInput, nowSec: 2_000_000_000 });
    expect(result.status).toBe("published");
    expect(mocks.persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      publication: expect.objectContaining({ model: "v9-critical-path" }),
      publicationHealth: expect.objectContaining({ status: "current" }),
      publicationAttempt: expect.objectContaining({ outcome: "published-clean" }),
    }));
    expect(mocks.persistAlertEnvelope).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      publishedAt: fixedInput.clockSec,
      safetyScoreIdentity: expect.objectContaining({ model: "v9" }),
      cards: expect.any(Array),
    }), expect.anything());
  });

  it("transfers input ownership and reloads complete retry facts without mutating the caller", async () => {
    const original = normalizeSafetyScoreV9CompilerInput(fixedInput);
    const expected = structuredClone(original);
    const owner = { value: original as typeof original | null };
    const pipeline = mocks.build.getMockImplementation()!();
    mocks.build.mockImplementationOnce(({ fixedInputOwner }) => {
      expect(owner.value).toBeNull();
      expect(fixedInputOwner.value).toBe(original);
      fixedInputOwner.value = null;
      const reloaded = fixedInputOwner.reload();
      expect(reloaded).not.toBe(original);
      expect(reloaded).toEqual(expected);
      return pipeline;
    });
    expect((await runPublication({ db: NOOP_DB, capturedInput: { owner }, nowSec: original.clockSec })).status).toBe("published");
    expect(original).toEqual(expected);
    expect(owner.value).toBeNull();
    expect(() => mocks.build.mock.calls[0]![0].fixedInputOwner.reload()).toThrow("compilation already completed");
  });

  it.each(["pegProvenanceById", "safetyScoreV9SupplyAttributionById", "dexDeploymentSupplyCoverageById"])(
    "preserves prepared %s admission and record order when reloading",
    async (field) => {
      const pipeline = mocks.build.getMockImplementation()!();
      mocks.build.mockImplementationOnce(({ fixedInputOwner }) => {
        const prepared = fixedInputOwner.value;
        fixedInputOwner.value = null;
        const reloaded = fixedInputOwner.reload();
        expect(reloaded).toStrictEqual(prepared);
        expect(JSON.stringify(reloaded)).toBe(JSON.stringify(prepared));
        return pipeline;
      });
      const result = await publishCaptured(async (input) => ({
        ...input, [field]: { "usdc-circle": { malformed: true } }, evidenceJournalById: { "usdt-tether": [], "usdc-circle": [] },
      } as SafetyScoreV9CompilerInput));
      expect(result.status).toBe("published");
    },
  );

  it("keeps malformed enrichment asset-local when an evaluation failure forces a retry", async () => {
    const candidate = await vi.importActual<typeof import("../safety-score-v9/candidate")>("../safety-score-v9/candidate");
    mocks.build.mockImplementation(candidate.buildSafetyScoreV9PublicationFromOwnedInput);
    const evaluate = vi.spyOn(evaluateSet, "evaluateValidatedV9FactSetForPublication").mockImplementationOnce((owner) => {
      expect(owner.factSet?.assets.find((asset) => asset.assetId === "audd-novatti")?.evidence)
        .toEqual(expect.arrayContaining([expect.objectContaining({ sourceId: "safety-score-v9-compiler", disposition: "rejected" })]));
      throw new evaluateSet.V9AssetEvaluationError("brz-transfero", { issues: [{ path: ["structuralSignals"] }] });
    });
    const input = createSafetyScoreV9FullRegistryInput(FULL_REGISTRY_CLOCK_SEC, ["audd-novatti", "brz-transfero", "usdc-circle"]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    try {
      const result = await publishCaptured(async (base) => ({
        ...base, safetyScoreV9SupplyAttributionById: { "audd-novatti": { model: "reviewed-economic-deployment-partition-v1" } },
      } as unknown as SafetyScoreV9CompilerInput), input);
      expect(result, JSON.stringify(result)).toMatchObject({ status: "published" });
      expect(evaluate).toHaveBeenCalledTimes(2);
      const pipeline = mocks.build.mock.results[0]!.value;
      expect(pipeline.quarantines).toEqual(expect.arrayContaining([
        expect.objectContaining({ assetId: "audd-novatti" }),
        expect.objectContaining({ assetId: "brz-transfero", code: "evaluation-failed" }),
      ]));
      for (const id of ["audd-novatti", "brz-transfero"]) {
        expect(pipeline.candidate.cards.find((card: { id: string }) => card.id === id))
          .toMatchObject({ ratingStatus: "pipeline-gap", score: null, grade: null });
      }
      expect(mocks.persist).toHaveBeenCalledTimes(1);
    } finally { evaluate.mockRestore(); clock.mockRestore(); timeout.mockRestore(); }
  }, 240_000);

  it("projects the accepted publication before compiling the next candidate", async () => {
    const order: string[] = [];
    const accepted = makeAcceptedPublication();
    mocks.loadBaseline.mockImplementation(async () => { order.push("accepted-loaded"); return acceptedBaseline(accepted); });
    mocks.build.mockImplementation(() => { order.push("candidate-compiled"); return makeBuildResult(); });
    await publish({ fixedInput });
    expect(order).toEqual(["accepted-loaded", "candidate-compiled"]);
    expect(mocks.assess).toHaveBeenCalledWith(expect.objectContaining({
      acceptedPublication: expect.objectContaining({
        publicationGenerationId: accepted.publicationGenerationId, policyId: accepted.policy.id,
        cards: expect.arrayContaining([expect.objectContaining({ id: accepted.cards[0]!.id })]),
      }),
    }));
  });

  it("retains the accepted grade for a one-publication band change before assessment and persistence (10.26)", async () => {
    const accepted = makeAcceptedPublication({ cards: [makeWorkerV9Card({ id: "xaut-tether", score: 55 })] });
    mocks.loadBaseline.mockResolvedValue(acceptedBaseline(accepted));
    mocks.build.mockReturnValue(makeBuildResult(makePublication({
      cards: [makeWorkerV9Card({ id: "xaut-tether", score: 50 })],
      baseInputGenerationId: fixedInput.baseInputGenerationId, publishedAtSec: fixedInput.clockSec,
    })));
    await publish({ fixedInput });
    const held = { score: 50, grade: "C", gradeHold: { rawGrade: "C-", heldFromGenerationId: "report-cards:v9:accepted" } };
    expect(mocks.assess).toHaveBeenCalledWith(expect.objectContaining({ candidate: expect.objectContaining({ cards: [expect.objectContaining(held)] }) }));
    expect(mocks.persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ publication: expect.objectContaining({ cards: [expect.objectContaining(held)] }) }));
  });

  it("holds an empty but fulfilled independent live-reserve map", async () => {
    const draft = await draftForRealAssessment(0);
    draft.liveReserveMap = {};
    const emptyReserveInput = createReportCardsFixedInput(draft);
    mocks.build.mockReturnValue(makeBuildResult(makePublication({
      cards: draft.activeAssetIds.map((id) => makeWorkerV9Card({ id })),
      baseInputGenerationId: emptyReserveInput.baseInputGenerationId,
      publishedAtSec: emptyReserveInput.clockSec,
      sourceGenerations: { dex: emptyReserveInput.dexGenerationId },
    })));
    await expect(publish({ fixedInput: emptyReserveInput })).resolves.toMatchObject({
      status: "held", reasons: [{ code: "live-reserves-coverage-below-floor" }],
    });
  });

  it("quarantines expired measured evidence per asset, retains its witness, and fails closed when compilation missed it (10.35)", async () => {
    const draft = await draftForRealAssessment(1);
    const assetId = draft.activeAssetIds[0]!;
    const observation = draft.dexLiqMap[assetId]!.exitRouteObservations![0]!;
    observation.evidenceKind = "measured-executable-depth";
    observation.confidence = "high";
    observation.observationHistory = {
      completeProducerCycleCount: 2, successfulObservationCount: 2, consecutiveSuccessCount: 2,
      observationWindowStartedAt: draft.clockSec - 12_601, observationWindowEndedAt: draft.clockSec - 10_801,
      latestOperationalFailureAt: null, conservativeStatistic: "pointwise-minimum",
      conservativeCapacityCurve: observation.capacityCurve ?? [],
    };
    const expiredInput = createReportCardsFixedInput(draft);
    const card = makeWorkerV9Card({ id: assetId, grade: "A-", score: 81 });
    card.breakdowns!.exit.primaryRoute!.key = canonicalV9RouteKey("dex", expiredInput.dexGenerationId, observation.routeId);
    const cards = draft.activeAssetIds.map((id) => id === assetId ? card : makeWorkerV9Card({ id }));
    const accepted = makePublication({
      cards, publishedAtSec: draft.clockSec - 1_800, sourceGenerations: { dex: expiredInput.dexGenerationId }, publicationGenerationId: "report-cards:v9:accepted",
    });
    mocks.loadBaseline.mockResolvedValue(acceptedBaseline(accepted));
    const stub = makeWorkerV9Card({ id: assetId, score: null, grade: null, ratingStatus: "pipeline-gap" });
    const witness = { routeId: observation.routeId, dexGenerationId: expiredInput.dexGenerationId, observationWindowEndedAt: draft.clockSec - 10_801, freshnessMaxSec: 10_800 };
    const candidateFor = (input: typeof expiredInput, row: typeof card) => {
      const pipelineGapIds = row.ratingStatus === "pipeline-gap" ? [assetId] : [];
      return makePublication({
        cards: cards.map((other) => other.id === assetId ? row : other),
        completeness: { ...accepted.completeness, ratedCount: cards.length - pipelineGapIds.length, pipelineGapCount: pipelineGapIds.length, pipelineGapIds },
        baseInputGenerationId: input.baseInputGenerationId, publishedAtSec: input.clockSec, sourceGenerations: { dex: input.dexGenerationId },
      });
    };
    mocks.build.mockReturnValue(makeBuildResult(candidateFor(expiredInput, stub), {
      quarantines: [{ assetId, code: "evaluation-failed", message: "dex-stale: fixture" }],
      quarantineAffectedAssetIds: [assetId],
      measuredExitExpiry: { assetIds: [assetId], witnessesByAssetId: { [assetId]: [witness] } },
    }));

    expect(await publish({ fixedInput: expiredInput })).toMatchObject({
      status: "published", outcome: "partial", affectedAssetIds: [assetId],
    });
    expect(mocks.build.mock.calls[0]![0].measuredExitExpiry).toMatchObject({
      acceptedPublication: { publicationGenerationId: accepted.publicationGenerationId },
      routes: { dexGenerationId: expiredInput.dexGenerationId, clockSec: expiredInput.clockSec },
    });
    const write = mocks.persist.mock.calls[0]![1];
    expect(JSON.parse(write.buildAcceptedProjections(write.publication).baseline).baseline.dexExpiryByAssetId).toEqual({ [assetId]: [witness] });

    mocks.persist.mockClear();
    mocks.build.mockReturnValue(makeBuildResult(candidateFor(expiredInput, { ...card, grade: "B", score: 72 })));
    expect(await publish({ fixedInput: expiredInput })).toMatchObject({
      status: "held", reasons: [{ code: "assessment-failed", detail: expect.stringContaining(`${assetId} is not quarantined`) }],
    });
    expect(mocks.persist.mock.calls[0]![1].publicationHealth).toMatchObject({
      status: "held", acceptedPublicationGenerationId: accepted.publicationGenerationId,
    });
  });

  it("publishes a bounded quarantine as a productive partial attempt", async () => {
    mocks.build.mockReturnValue(makeBuildResult(makeCurrentPublication(), {
      quarantines: [{ assetId: "alpha", code: "evaluation-failed", message: "fixture evaluation quarantine" }],
      quarantineAffectedAssetIds: ["alpha"],
    }));
    mocks.assess.mockReturnValue({ decision: "publish", reasons: [], affectedAssetIds: ["alpha"] });
    expect(await publish({ fixedInput })).toMatchObject({
      status: "published", outcome: "partial", affectedAssetIds: ["alpha"],
    });
    expect(mocks.persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      publicationAttempt: expect.objectContaining({ outcome: "published-partial", affectedAssetIds: ["alpha"] }),
    }));
  });

  it("fails before mutation when the override clock is invalid", async () => {
    expect(await publish({ fixedInput, nowSec: -1 })).toMatchObject({
      status: "failed", stage: "base-input", code: "safety-score-v9-publication-base-input-Error",
    });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expectFailedAttempt("base-input", {}, { publicationClockSec: expect.any(Number) }, { publicationGenerationId: null });
  });

  it.each([
    ["mutates the authoritative base input", () => ({
      fixedInput, prepareFixedInput: async (input: Readonly<SafetyScoreV9CompilerInput>) => ({ ...input, sourceGeneration: "mutated-source-generation" }),
    }), true],
    ["changes base content even when preserving claimed generation id", () => ({
      fixedInput, prepareFixedInput: async (input: Readonly<SafetyScoreV9CompilerInput>) => ({ ...input, clockSec: input.clockSec + 1 }),
    }), false],
    ["mutates base input when preparation declares itself pre-normalized", () => ({
      capturedInput: {
        owner: { value: normalizeSafetyScoreV9CompilerInput(fixedInput) },
        enrich: async (input: SafetyScoreV9CompilerInput) => ({ ...input, sourceGeneration: "mutated-source-generation" }),
      },
    }), false],
  ] as const)("fails when preparation %s", async (_label, makeInput, checkAttempt) => {
    const result = await runPublication({ db: NOOP_DB, nowSec: fixedInput.clockSec, ...makeInput() });
    expect(result).toMatchObject({ status: "failed", stage: "v9-enrichment" });
    expect(mocks.build).not.toHaveBeenCalled();
    if (checkAttempt) {
      expectFailedAttempt("v9-enrichment", {}, { publicationClockSec: fixedInput.clockSec }, { attemptedAtSec: fixedInput.clockSec });
    }
  });

  it("accepts a pre-normalized prepared input that keeps the base identity", async () => {
    const result = await publishCaptured(async (input) => ({ ...input, evidenceJournalById: { "usdc-circle": [] } }));
    expect(result.status).toBe("published");
    expect(mocks.persist).toHaveBeenCalledTimes(1);
  });

  it("records a failed attempt when compilation fails", async () => {
    expect(safeFailure(new Error("  compiler fixture failure  "), "compile")).toEqual({
      code: "safety-score-v9-publication-compile-Error", message: "compiler fixture failure",
    });
    mocks.build.mockImplementation(() => { throw new Error("compiler fixture failure"); });
    expect(await publish({ fixedInput, nowSec: fixedInput.clockSec })).toMatchObject({
      status: "failed", stage: "compile", message: "compiler fixture failure",
    });
    expectFailedAttempt("compile", { message: "compiler fixture failure" }, { publicationClockSec: fixedInput.clockSec });
  });

  it("holds with the retained identity when assessment itself fails", async () => {
    const accepted = makeAcceptedPublication();
    mocks.loadBaseline.mockResolvedValue(acceptedBaseline(accepted));
    mocks.assess.mockImplementation(() => { throw new Error("assessment failed"); });
    expect(await publish({ fixedInput })).toMatchObject({
      status: "held", reasons: [expect.objectContaining({ code: "assessment-failed" })],
    });
    expect(mocks.persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      publicationHealth: expect.objectContaining({
        status: "held", acceptedPublicationGenerationId: accepted.publicationGenerationId, acceptedAtSec: accepted.publishedAtSec,
      }),
    }));
    expect(mocks.persistAttempt).not.toHaveBeenCalled();
  });

  it("records a failed attempt when publication writing fails", async () => {
    mocks.persist.mockRejectedValue(new Error("write failed"));
    expect(await publish({ fixedInput })).toMatchObject({
      status: "failed", stage: "publication-write", message: "write failed",
    });
    expectFailedAttempt("publication-write", { message: "write failed" });
  });

  it("keeps the publication outcome when the alert envelope or failed-attempt write is lost", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.persistAlertEnvelope.mockRejectedValueOnce(new Error("envelope offline"));
    expect(await publish({ fixedInput })).toMatchObject({ status: "published" });
    mocks.persist.mockRejectedValueOnce(new Error("write failed"));
    mocks.persistAttempt.mockRejectedValueOnce(new Error("attempt offline"));
    expect(await publish({ fixedInput })).toMatchObject({ status: "failed", stage: "publication-write", message: "write failed" });
    const logged = warn.mock.calls.map(([line]) => JSON.parse(line));
    warn.mockRestore();
    expect(logged).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "safety_score_v9_alert_source_envelope_persist_failed", metadata: { error: "Error: envelope offline" } }),
      expect.objectContaining({ event: "safety_score_v9_failed_attempt_persist_failed", metadata: expect.objectContaining({ stage: "publication-write", message: "attempt offline" }) }),
    ]));
  });

  it("retains caller cancellation and persists the failed attempt with an independent signal", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("cancelled", "AbortError"));
    const { db } = fixtures.open();
    mocks.persistAttempt.mockImplementation(store.persistSafetyScoreV9PublicationAttempt);
    expect(await runPublication({ db, fixedInput, signal: controller.signal })).toMatchObject({
      status: "failed", stage: "base-input", abortCause: { source: "caller", name: "AbortError", message: "cancelled" },
    });
    expect(mocks.persistAttempt.mock.calls[0]![1].signal.aborted).toBe(false);
    expect(await publicationAttempts.loadSafetyScoreV9FailedPublicationAttempt(db)).toMatchObject({
      outcome: "failed", failure: { stage: "base-input", abortCause: { source: "caller", name: "AbortError" }, phaseElapsedMs: { compile: null } },
    });
  });

  it("does not mislabel a string caller cancellation as a publication timeout", async () => {
    expect(await publish({ fixedInput, signal: AbortSignal.abort("caller cancelled") })).toMatchObject({
      status: "failed", stage: "base-input", abortCause: { source: "caller", name: "AbortError", message: "caller cancelled" },
    });
  });

  it.each([
    [undefined, 120_000], [240_000, 225_000], [180_000, 165_000], [25_000, 10_000], [24_999, 0], [0, 0], [-1, 0],
  ])("derives the usable budget from remaining %s ms without extending the floor", (remaining, expected) => {
    expect(getSafetyScoreV9PublicationBudgetMs(1_000, remaining === undefined ? undefined : 1_000 + remaining)).toBe(expected);
  });

  it.each([
    { latencyMs: 400, expected: "published" },
    { latencyMs: 20_000, expected: "failed" },
  ] as const)("without deferral, keeps real 397-card staging $expected with $latencyMs ms D1 latency inside the inherited lane", async ({ latencyMs, expected }) => {
    const { sqlite, db, candidate, start, elapsedMs, stagingCalls, acceptedRows, before, result } =
      await runDelayedPublication({ latencyMs, buildMs: 16_000, deferPublicMaterialization: false });
    expect(result.status).toBe(expected);
    if (expected === "published") {
      expect(stagingCalls).toBeLessThanOrEqual(40);
      expect(elapsedMs).toBeLessThan(165_000);
      expect(result).toMatchObject({
        publicationGenerationId: candidate.publicationGenerationId, abortCause: null, phaseElapsedMs: { persist: expect.any(Number) },
      });
      expect(result.phaseElapsedMs.persist).toBeGreaterThan(0);
      expect(result.phaseElapsedMs.persist).toBeLessThanOrEqual(getSafetyScoreV9PublicationBudgetMs(start, start + 180_000));
      expect((await store.loadSafetyScoreV9PublicationIdentityEnvelope(db))?.publicationGenerationId).toBe(candidate.publicationGenerationId);
      expect(liveManifests(sqlite, "site", candidate.publicationGenerationId)).toBe(398);
    } else {
      expect(result).toMatchObject({
        stage: "publication-write",
        abortCause: { source: "publication-deadline", name: "TimeoutError" },
        journal: { status: "skipped", reason: "publication-failed" },
      });
      expect(acceptedRows.all(...ACCEPTED_CACHE_KEYS)).toEqual(before);
      expect(liveManifests(sqlite, "public", candidate.publicationGenerationId)).toBe(0);
      expect(liveManifests(sqlite, "site", candidate.publicationGenerationId)).toBe(0);
      expect(await publicationAttempts.loadSafetyScoreV9FailedPublicationAttempt(db)).toMatchObject({
        outcome: "failed", failure: { stage: "publication-write", abortCause: { source: "publication-deadline", name: "TimeoutError" } },
      });
    }
  });

  it.each([
    { latencyMs: 400, expected: "materialized", buildMs: 16e3 },
    { latencyMs: 20_000, expected: "failed", buildMs: 16e3 },
    { latencyMs: 400, expected: "materialized", buildMs: 119_600 },
    { latencyMs: 400, expected: "skipped", buildMs: 119_601 },
    { latencyMs: 400, expected: "failed", buildMs: 119_599 },
  ] as const)("accepts before real 397-card staging, which is $expected with $latencyMs ms D1 latency after $buildMs ms", async ({ latencyMs, expected, buildMs }) => {
    const { sqlite, db, prior, candidate, start, elapsedMs, stagingCalls, acceptedRows, before, result } =
      await runDelayedPublication({ latencyMs, buildMs, deferPublicMaterialization: true, failOnSecondStaging: Boolean(buildMs % 2) });
    expect(result.status).toBe("published");
    if (result.status !== "published") throw new Error("expected published");
    expect(acceptedRows.all(...ACCEPTED_CACHE_KEYS)).not.toEqual(before);
    expect((await store.loadSafetyScoreV9PublicationIdentityEnvelope(db))?.publicationGenerationId).toBe(candidate.publicationGenerationId);
    expect(result.subphaseElapsedMs.materializeStage! > 0).toBe(expected !== "skipped");
    expect(result.subphaseElapsedMs.persistCommit).toEqual(expect.any(Number));
    expect(result.work?.publisherDeadlineAtMs).toBe(start + 165e3);
    expect(mocks.persistAttempt).not.toHaveBeenCalled();
    if (expected === "materialized") {
      expect(stagingCalls).toBeLessThanOrEqual(40);
      expect(elapsedMs).toBeLessThan(165_000);
      expect(result).toMatchObject({
        publicationGenerationId: candidate.publicationGenerationId, abortCause: null, warnings: missingLaneCertificateWarnings,
        publicMaterialization: { status: "materialized", publicationGenerationId: candidate.publicationGenerationId, siteRepresentationCount: 398 },
      });
      expect(liveManifests(sqlite, "site", candidate.publicationGenerationId)).toBe(398);
    } else if (buildMs % 2) {
      expect(result).toMatchObject({
        abortCause: null,
        warnings: [...missingLaneCertificateWarnings, `public-materialization-${expected === "failed" ? expected : "deferred"}`],
        publicMaterialization: expected === "failed"
          ? { status: expected, attempts: 1, code: expect.stringContaining("RangeError") }
          : { status: expected, reason: "insufficient-budget", remainingMs: 44_999, requiredMs: 45e3 },
      });
    } else {
      expect(result).toMatchObject({
        abortCause: { source: "publication-deadline", name: "TimeoutError" },
        warnings: expect.arrayContaining(["public-materialization-failed", "publication-committed-before-abort"]),
        publicMaterialization: { status: "failed", publicationGenerationId: candidate.publicationGenerationId, attempts: 1 },
        postCommitFailure: null,
        journal: { status: "written" },
      });
      expect(sqlite.prepare("SELECT generation_id FROM safety_score_public_manifests WHERE retired_at IS NULL").all())
        .toEqual([{ generation_id: prior.publicationGenerationId }]);
      expect(liveManifests(sqlite, "site", candidate.publicationGenerationId)).toBe(0);
    }
  });

  it("refuses a slot below the usable floor before enrichment or compilation", async () => {
    expect(await publish({ fixedInput, publicationDeadlineMs: Date.now() + 24_000 })).toMatchObject({
      status: "failed", stage: "base-input", abortCause: { source: "publication-deadline" },
      message: "Insufficient publication window after settlement reserve",
    });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.persistAttempt).toHaveBeenCalledOnce();
  });

  it("uses more than 120 seconds when the inherited window authorizes it and records every phase", async () => {
    const clock = vi.spyOn(Date, "now");
    const start = Date.now();
    clock.mockReturnValue(start);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      mocks.build.mockImplementationOnce(() => { clock.mockReturnValue(start + 125_000); return makeBuildResult(); });
      const result = await publish({ fixedInput, publicationDeadlineMs: start + 240_000 });
      expect(timeout).toHaveBeenNthCalledWith(1, 225_000);
      expect(result).toMatchObject({
        status: "published",
        phaseElapsedMs: { enrichment: 0, baselineLoad: 0, compile: 125_000, assess: 0, serialize: 0, persist: 0, journal: 0, archive: 0 },
        abortCause: null, phaseTimingBasis: "workers-io-boundary-attributed",
      });
    } finally { clock.mockRestore(); timeout.mockRestore(); }
  });

  it("keeps compile as the failing phase when synchronous work overruns the deadline", async () => {
    const clock = vi.spyOn(Date, "now");
    const start = Date.now();
    clock.mockReturnValue(start);
    const pipeline = mocks.build.getMockImplementation()!();
    mocks.build.mockImplementationOnce(() => { clock.mockReturnValue(start + 166_000); return pipeline; });
    try {
      expect(await publish({ fixedInput, publicationDeadlineMs: start + 180_000 })).toMatchObject({
        status: "failed", stage: "compile", code: "safety-score-v9-publication-compile-TimeoutError",
        phaseElapsedMs: { compile: 166_000, assess: null }, abortCause: { source: "publication-deadline", name: "TimeoutError" },
      });
      expect(mocks.persistAttempt).toHaveBeenCalledOnce();
      expect(mocks.persist).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it("preserves the enrichment phase when the actual timeout signal aborts", async () => {
    const timeout = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
    try {
      const result = await runPublication({
        db: NOOP_DB, fixedInput,
        prepareFixedInput: async () => { timeout.abort(new DOMException("deadline", "TimeoutError")); throw timeout.signal.reason; },
      });
      expect(result).toMatchObject({
        status: "failed", stage: "v9-enrichment", phaseElapsedMs: { enrichment: expect.any(Number), baselineLoad: null },
        abortCause: { source: "publication-deadline", name: "TimeoutError", message: "deadline" },
      });
      expect(mocks.persistAttempt.mock.calls[0]![1].signal.aborted).toBe(false);
    } finally { timer.mockRestore(); }
  });

  it("reports published with a warning when cancellation follows the canonical batch commit", async () => {
    const { sqlite, db } = fixtures.open();
    const caller = new AbortController();
    const batchSpy = interceptAfterCacheCommit(db, sqlite, CACHE_KEYS.publication, () => {
      caller.abort(new DOMException("cancelled after commit", "AbortError"));
    });
    restorePersistStore();
    try {
      expect(await runPublication({ db, fixedInput, signal: caller.signal })).toMatchObject({
        status: "published",
        publicationGenerationId: mocks.build.mock.results[0]!.value.candidate.publicationGenerationId,
        warnings: [...missingLaneCertificateWarnings, "publication-committed-before-post-commit-failure"],
        abortCause: { source: "caller" }, phaseElapsedMs: { persist: expect.any(Number) },
      });
      expect((await publicationHealth.loadSafetyScoreV9PublicationHealth(db))?.status).toBe("current");
      expect(mocks.persistAttempt).not.toHaveBeenCalled();
    } finally { batchSpy.mockRestore(); }
  });

  it("keeps an accepted publication published when archive cancellation is non-fatal", async () => {
    const { db } = fixtures.open();
    const caller = new AbortController();
    restorePersistStore();
    const put = vi.fn(async () => { caller.abort(new DOMException("archive cancelled", "AbortError")); return { key: "stored" }; });
    expect(await runPublication({
      db, fixedInput, fixedInputCacheValue: "exact-base", signal: caller.signal, captureArchiveBucket: { put } as unknown as R2Bucket,
    })).toMatchObject({
      status: "published", warnings: [...missingLaneCertificateWarnings, "publication-committed-before-abort"],
      publicMaterialization: { status: "skipped", reason: "post-commit-interrupted" },
      postCommitFailure: { stage: "archive", message: "archive cancelled" },
      abortCause: { source: "caller", name: "AbortError" },
      phaseElapsedMs: { journal: expect.any(Number), archive: expect.any(Number) },
    });
    expect(mocks.persistAttempt).not.toHaveBeenCalled();
  });

  it("recovers an exact committed identity after a non-abort lost batch response", async () => {
    const { sqlite, db } = fixtures.open();
    const batchSpy = interceptAfterCacheCommit(db, sqlite, CACHE_KEYS.publication, () => {
      throw new Error("D1 response lost after commit");
    });
    restorePersistStore();
    try {
      expect(await runPublication({ db, fixedInput })).toMatchObject({
        status: "published", abortCause: null,
        warnings: [...missingLaneCertificateWarnings, "publication-committed-before-post-commit-failure"],
        postCommitFailure: { stage: "publication-write", message: "D1 response lost after commit" },
        phaseTimingBasis: "workers-io-boundary-attributed",
      });
      const recoverySignal = mocks.loadIdentity.mock.calls[0]![1];
      expect(recoverySignal).toBeInstanceOf(AbortSignal);
      expect(recoverySignal!.aborted).toBe(false);
      expect(mocks.loadHealth.mock.lastCall![1]).toBe(recoverySignal);
      expect(mocks.persistAttempt).not.toHaveBeenCalled();
    } finally { batchSpy.mockRestore(); }
  });

  it("honors the independent signal before and after the compact identity read", async () => {
    const controller = new AbortController();
    const first = vi.fn(async () => { controller.abort(new DOMException("recovery budget expired", "TimeoutError")); return null; });
    const prepare = vi.fn(() => ({ bind: () => ({ first }) }));
    const db = { prepare } as unknown as D1Database;
    await expect(store.loadSafetyScoreV9PublicationIdentityEnvelope(db, controller.signal)).rejects.toThrow("recovery budget expired");
    first.mockClear(); prepare.mockClear();
    await expect(store.loadSafetyScoreV9PublicationIdentityEnvelope(db, controller.signal)).rejects.toThrow("recovery budget expired");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("retains acknowledged held state when cancellation interrupts the later journal", async () => {
    const { db } = fixtures.open();
    const caller = new AbortController();
    mocks.assess.mockReturnValue({ decision: "hold", reasons: [{ code: "dex-stale" }], affectedAssetIds: [] });
    mocks.persist.mockImplementationOnce(async (database, input) => {
      const result = await store.persistSafetyScoreV9Publication(database, input);
      caller.abort(new DOMException("journal cancelled", "AbortError"));
      return result;
    });
    expect(await runPublication({ db, fixedInput, signal: caller.signal })).toMatchObject({
      status: "held", warnings: ["held-state-committed-before-journal-failure"],
      abortCause: { source: "caller" }, journal: { status: "skipped", reason: "post-commit-interrupted" },
    });
    expect((await publicationHealth.loadSafetyScoreV9PublicationHealth(db))?.status).toBe("held");
    expect(mocks.persistAttempt).not.toHaveBeenCalled();
  });

  it("does not treat an older accepted identity as a successful aborted write", async () => {
    const { db } = fixtures.open();
    const caller = new AbortController();
    await store.persistSafetyScoreV9Publication(db, currentInput(makePriorPublication()));
    mocks.persist.mockImplementationOnce(async () => {
      caller.abort(new DOMException("cancelled before commit", "AbortError"));
      throw caller.signal.reason;
    });
    expect(await runPublication({ db, fixedInput, signal: caller.signal })).toMatchObject({
      status: "failed", stage: "publication-write", abortCause: { source: "caller" },
    });
    expect(mocks.persistAttempt).toHaveBeenCalledOnce();
  });

  it("builds coverage floors, held health, and canonical sorted publication attempts via lifecycle helpers", () => {
    expect(observationCoverageFloors(400, 400, 400).every((floor) => floor.status === "pass")).toBe(true);
    expect(observationCoverageFloors(1, 100, 1).every((floor) => floor.status === "fail")).toBe(true);
    expect(summarizeHoldReasons([{ code: "dex-stale" }, { code: "assessment-failed", detail: "boom" }])).toBe("dex-stale,assessment-failed:boom");
    expect(heldPublicationHealth({
      attemptedAtSec: 2_000,
      reasons: [{ code: "dex-stale" }],
      acceptedPublication: null,
      previousHealth: { schemaVersion: 2, status: "held", acceptedPublicationGenerationId: null, acceptedAtSec: null, attemptedAtSec: 1_500, heldSinceSec: 1_000, reasons: [] },
    })).toMatchObject({ status: "held", heldSinceSec: 1_000, attemptedAtSec: 2_000 });
    expect(publicationAttempt({
      attemptedAtSec: 2_000, outcome: "failed", publicationGenerationId: null,
      quarantines: [{ assetId: "a-coin", code: "evaluation-failed", message: "m" }],
      affectedAssetIds: ["a-coin"],
      failure: { stage: "compile", code: "err", message: "boom" },
    })).toMatchObject({
      schemaVersion: 1,
      outcome: "failed",
      quarantines: [{ assetId: "a-coin" }],
      affectedAssetIds: ["a-coin"],
    });
  });
});
