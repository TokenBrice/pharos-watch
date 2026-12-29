import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSentinelResolutionReport,
  runV9LedgerSentinelCheckCli,
  stringifySentinelResolutionReport,
} from "../../../worker/scripts/check-safety-score-v9-ledger-sentinels";
import {
  CURATION_LEDGER_DECISION_FIELDS,
  compactCurationLedger,
  parseCurationLedger,
  serializeCurationLedger,
  serializeCurationLedgerSegment,
  sha256Hex,
  type CurationLedger,
} from "../ledger-append";
import {
  SentinelApplyError,
  applySentinelClosures,
  parseSentinelResolutions,
  runApplySentinelClosuresCli,
  type SentinelApplyFailureReason,
} from "../apply-sentinel-closures";
import { SENTINEL_CHECKER_VERSION } from "../../lib/sentinel-resolution-contract";

const CLOCK = 1_793_294_244;
const FIXTURE_GROUP = "RESERVE_SLICE:fixture";
const PRIMARY_TASK = "V9G-aaaaaaaaaaaaaaaa";
const SECONDARY_TASK = "V9G-bbbbbbbbbbbbbbbb";
const TERTIARY_TASK = "V9G-cccccccccccccccc";
const REVIEWED_AT = new Date(CLOCK * 1000).toISOString().slice(0, 10);
const REGISTRY_PATH = "fixture/missing-data-registry.json";
const LEDGER_PATH = "fixture/ledger.json";
const RESERVE_REASON = "material-reserve-slice-unstructured";
const RESERVE_SENTINEL = { reasonCode: RESERVE_REASON, path: "reserveComposition" };
const gapSentinel = (id: string) => ({ doneWhenGapIdAbsent: id, doneWhenScoreReasonAbsent: null });
const GAP_ONE = gapSentinel("fixture:gap:1");
const GAP_TWO = gapSentinel("fixture:gap:2");
const PATHLESS_RESERVE = { doneWhenScoreReasonAbsent: { reasonCode: RESERVE_REASON, path: null } };
const RESERVE_PROJECTION = { doneWhenScoreReasonAbsent: RESERVE_SENTINEL };

function fixtureDecision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claimGroupId: FIXTURE_GROUP,
    taskIds: [PRIMARY_TASK, SECONDARY_TASK],
    workType: "RESERVE_SLICE",
    resolutionMode: "agent-curation",
    decision: "defer",
    reviewedAt: "2026-10-01",
    reviewer: "fixture/reviewer",
    evidence: ["fixture source"],
    rationale: "Fixture rationale.",
    changeRefs: [],
    // One sentinel per recorded task row: the one-to-one mapping factsClosed
    // derivation relies on.
    sentinels: [GAP_ONE, GAP_TWO],
    nextReviewTrigger: "Re-review on fresh evidence.",
    factsClosed: 0,
    ...overrides,
  };
}

function makeLedger(decisions: unknown[]): CurationLedger {
  return parseCurationLedger({
    schemaVersion: 1,
    description: "Fixture curation ledger",
    decisionFields: [...CURATION_LEDGER_DECISION_FIELDS],
    allowedDecisions: ["promote", "reject", "defer"],
    decisions,
  });
}

function fixtureItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: SECONDARY_TASK,
    claimGroupId: FIXTURE_GROUP,
    workType: "RESERVE_SLICE",
    gapId: "fixture:gap:2",
    reasonCode: RESERVE_REASON,
    cause: null,
    doneWhenScoreReasonAbsent: null,
    ...overrides,
  };
}

function reserveProjection(coveredByTaskIds: string[], path = "reserveComposition") {
  return { reasonCode: RESERVE_REASON, workType: "RESERVE_SLICE", path, coveredByTaskIds };
}

function makeRegistry(
  assets: {
    assetId: string;
    ratingStatus?: string | null;
    items?: unknown[];
    projectionGaps?: unknown[];
  }[],
  schemaVersion: 2 | 3 = 2,
): Record<string, unknown> {
  return {
    schemaVersion,
    snapshot: { asOfSec: CLOCK, candidateId: "safety-score-v9:v1:fixture", publicationGenerationId: "generation:fixture" },
    workTypeDefinitions: { RESERVE_SLICE: { description: "Fixture work type" } },
    stablecoins: assets.map(({ assetId, ratingStatus = "rated", items = [], projectionGaps = [] }) => ({
      assetId,
      currentScore: { ratingStatus },
      missingItems: items,
      ...(schemaVersion === 3 ? { scoreProjectionGaps: projectionGaps } : {}),
    })),
  };
}

function fixtureReplay(): unknown {
  return {
    pipeline: { candidate: { candidateId: "safety-score-v9:v1:fixture", asOfSec: CLOCK, publicationGenerationId: "generation:fixture" } },
  };
}

function registryBytes(registry: Record<string, unknown>): string {
  return `${JSON.stringify(registry, null, 2)}\n`;
}

// Exercise the checker's serialized contract, including replay provenance.
function check(ledger: CurationLedger, registry: Record<string, unknown>, replay = true) {
  const report = buildSentinelResolutionReport({
    registry,
    registrySha256: sha256Hex(registryBytes(registry)),
    ledger,
    registryPath: REGISTRY_PATH,
    ledgerPath: LEDGER_PATH,
    ...(replay ? { replay: { value: fixtureReplay(), path: "fixture/replay.json" } } : {}),
  });
  return JSON.parse(stringifySentinelResolutionReport(report)) as Record<string, unknown>;
}

function checkerRow(artifact: Record<string, unknown>): Record<string, unknown> {
  const groups = artifact.groups as Record<string, unknown>[];
  return groups[0]!;
}

function markArtifactClosed(artifact: Record<string, unknown>, markMatchesAbsent = false) {
  const row = checkerRow(artifact);
  const matches = row.matches as { status: string }[];
  return {
    ...artifact,
    groups: [{
      ...row,
      verdict: "closed",
      reason: "sentinels-absent",
      ...(markMatchesAbsent ? { matches: matches.map((match) => ({ ...match, status: "absent" })) } : {}),
    }],
  };
}

const FIXTURE_EVIDENCE_REF = "captures/sweeps/2026-10-28/missing-data-registry.json.gz";

function apply(
  ledger: CurationLedger,
  registry: Record<string, unknown>,
  artifact: unknown,
  registryFingerprint?: string,
  evidenceRef: string | undefined = FIXTURE_EVIDENCE_REF,
) {
  return applySentinelClosures({
    ledger,
    registry,
    resolutions: artifact,
    registryFingerprint: registryFingerprint ?? sha256Hex(registryBytes(registry)),
    ...(evidenceRef === undefined ? {} : { evidenceRef }),
  });
}

const fixtureLedger = (overrides?: Record<string, unknown>) => makeLedger([fixtureDecision(overrides)]);
const fixtureRegistry = (overrides: Omit<Parameters<typeof makeRegistry>[0][number], "assetId"> = {}, schema?: 2 | 3) =>
  makeRegistry([{ assetId: "fixture", ...overrides }], schema);

function expectBooked(
  ledger: CurationLedger,
  registry: Record<string, unknown>,
  recordMatch: Record<string, unknown>,
  verdictMatch?: Record<string, unknown>,
) {
  const artifact = check(ledger, registry);
  if (verdictMatch) expect(checkerRow(artifact)).toMatchObject(verdictMatch);
  const result = apply(ledger, registry, artifact);
  expect(result.skipped).toEqual([]);
  expect(result.booked).toHaveLength(1);
  expect(result.booked[0]!.decisionRecord).toMatchObject(recordMatch);
  return result;
}

function expectSkipped(
  ledger: CurationLedger,
  registry: Record<string, unknown>,
  skipMatch: Record<string, unknown>,
  verdictMatch?: Record<string, unknown>,
  tamper?: { markAbsent?: boolean },
) {
  const artifact = check(ledger, registry);
  if (verdictMatch) expect(checkerRow(artifact)).toMatchObject(verdictMatch);
  const result = apply(ledger, registry, tamper ? markArtifactClosed(artifact, tamper.markAbsent) : artifact);
  expect(result.booked).toEqual([]);
  expect(result.skipped[0]).toMatchObject(skipMatch);
  return result;
}

function expectApplyReason(run: () => unknown, reason: SentinelApplyFailureReason): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SentinelApplyError);
    expect((error as SentinelApplyError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected a SentinelApplyError with reason ${reason}`);
}

describe("sentinel closure applier", () => {
  it("consumes the checker's emitted artifact and books a closed verdict", () => {
    const ledger = fixtureLedger();
    const registry = fixtureRegistry();
    const registrySha256 = sha256Hex(registryBytes(registry));
    const artifact = check(ledger, registry);

    expect(checkerRow(artifact)).toMatchObject({
      claimGroupId: FIXTURE_GROUP, verdict: "closed", reason: "sentinels-absent-group-clear",
      admission: "not-applicable", ledgerDecisionIndex: 0, openItemCount: 0,
    });
    expect((artifact.inputs as Record<string, unknown>).closureEvidence).toBe("replay-verified");

    const parsed = parseSentinelResolutions(artifact);
    expect(parsed).toMatchObject({ registrySha256, captureClockSec: CLOCK, ledgerDecisionCount: 1 });

    const result = apply(ledger, registry, artifact);
    expect(result.skipped).toEqual([]);
    expect(result.booked).toHaveLength(1);
    const record = result.booked[0]!.decisionRecord;
    expect(record).toMatchObject({
      claimGroupId: FIXTURE_GROUP, decision: "promote", taskIds: [], sentinels: [],
      factsClosed: 2, reviewer: `sentinel-sweep/${CLOCK}`, reviewedAt: REVIEWED_AT,
    });
    expect(record.evidence[0]).toContain(`registry ${registrySha256} @ ${CLOCK}`);
    expect(record.evidence[0]).toContain(`missing-data identity ${parsed.identityFingerprint}`);
    expect(record.evidence[0]).toContain("closed verdict; factsClosed 2 re-derived");
    expect(record.evidence[0]).toContain(FIXTURE_EVIDENCE_REF);
    expect(record.evidence[0]).not.toContain("worker/scripts/check-safety-score-v9-ledger-sentinels.ts");
    expect(result.ledger.decisions).toHaveLength(2);
    expect(result.ledger.decisions[0]).toEqual(ledger.decisions[0]);
  });

  it("books a closed verdict from a schema-3 missing-data registry", () => {
    expectBooked(fixtureLedger(), fixtureRegistry({}, 3), { factsClosed: 2 });
  });

  it("refuses registry-snapshot artifacts that no replay verified", () => {
    const ledger = fixtureLedger();
    const registry = fixtureRegistry();
    const artifact = check(ledger, registry, false);
    expect((artifact.inputs as Record<string, unknown>).closureEvidence).toBe("registry-snapshot");
    expectApplyReason(() => parseSentinelResolutions(artifact), "closure-evidence-insufficient");
    expectApplyReason(() => apply(ledger, registry, artifact), "closure-evidence-insufficient");
  });

  it("refuses archived checker artifacts that predate the current checker version", () => {
    const ledger = fixtureLedger();
    const registry = fixtureRegistry();
    const artifact = check(ledger, registry);
    expect((artifact.inputs as Record<string, unknown>).checkerVersion).toBe(SENTINEL_CHECKER_VERSION);
    const { checkerVersion: _omitted, ...archivedInputs } = artifact.inputs as Record<string, unknown>;
    const archived = { ...artifact, inputs: archivedInputs };
    expectApplyReason(() => parseSentinelResolutions(archived), "checker-version-mismatch");
    expectApplyReason(() => apply(ledger, registry, archived), "checker-version-mismatch");
  });

  it("skips structured-pending-production admission failures as a wait state, never a reject", () => {
    const openRegistry = fixtureRegistry({ items: [fixtureItem({ gapId: "fixture:gap:1", taskId: PRIMARY_TASK })] });
    const blocked = expectSkipped(
      fixtureLedger({ deferState: "structured-pending-production" }),
      openRegistry,
      { reason: "spp-admission-failed", verdict: "still-open" },
      { verdict: "still-open", admission: "failed" },
    );
    expect(blocked.skipped).toHaveLength(1);
    expect(blocked.ledger.decisions).toHaveLength(1);

    expectSkipped(
      fixtureLedger({ deferState: "structured-pending-production", sentinels: [GAP_ONE, { doneWhenGapIdAbsent: "fixture:gap:2" }] }),
      openRegistry,
      { reason: "spp-admission-failed" },
      { verdict: "still-open", reason: "sentinels-partially-absent", admission: "failed" },
    );

    expectBooked(
      fixtureLedger({ deferState: "structured-pending-production" }),
      fixtureRegistry(),
      { decision: "promote" },
      { verdict: "closed", admission: "verified" },
    );
  });

  it("books a still-open split as a partial promote that carries the outstanding sentinels", () => {
    expectBooked(
      fixtureLedger({ sentinels: [GAP_ONE, { doneWhenGapIdAbsent: "fixture:gap:2" }] }),
      fixtureRegistry({ items: [fixtureItem()] }),
      { decision: "promote", taskIds: [SECONDARY_TASK], factsClosed: 1, sentinels: [{ doneWhenGapIdAbsent: "fixture:gap:2", doneWhenScoreReasonAbsent: null }] },
      { verdict: "still-open", reason: "sentinels-partially-absent", admission: "not-applicable", openItemCount: 1 },
    );
  });

  it("skips a closure whose recorded task stays open on an unmapped obligation", () => {
    expectSkipped(
      fixtureLedger({ taskIds: [PRIMARY_TASK], sentinels: [GAP_ONE] }),
      fixtureRegistry({ items: [fixtureItem({ taskId: PRIMARY_TASK, gapId: "fixture:gap:2" })] }),
      { reason: "ambiguous-task-mapping", verdict: "closed" },
      { verdict: "closed", reason: "sentinels-absent" },
    );
  });

  it("carries a projection-backed split on the projection's single covering task", () => {
    const compiled = { taskId: TERTIARY_TASK, gapId: "fixture:gap:compiled", reasonCode: "compiled-cause" };
    const ledger = fixtureLedger({ sentinels: [GAP_ONE, RESERVE_PROJECTION] });
    const registry = fixtureRegistry({ items: [fixtureItem(compiled)], projectionGaps: [reserveProjection([TERTIARY_TASK])] }, 3);
    const result = expectBooked(ledger, registry, { factsClosed: 1, taskIds: [TERTIARY_TASK], sentinels: [RESERVE_PROJECTION] }, { verdict: "still-open", reason: "sentinels-partially-absent" });
    expectBooked(result.ledger, fixtureRegistry({}, 3), { decision: "promote", factsClosed: 1, taskIds: [] }, { verdict: "closed" });

    expectSkipped(ledger, fixtureRegistry({
      items: [fixtureItem(compiled), fixtureItem({ ...compiled, taskId: SECONDARY_TASK, gapId: "fixture:gap:compiled2" })],
      projectionGaps: [reserveProjection([TERTIARY_TASK, SECONDARY_TASK])],
    }, 3), { reason: "ambiguous-task-mapping" });

    const movedSentinel = { doneWhenScoreReasonAbsent: { reasonCode: RESERVE_REASON, path: "reserveCompositionRetired" } };
    expectBooked(
      fixtureLedger({ taskIds: [PRIMARY_TASK, SECONDARY_TASK, TERTIARY_TASK], sentinels: [GAP_ONE, GAP_TWO, movedSentinel] }),
      fixtureRegistry({ items: [fixtureItem(compiled), fixtureItem()], projectionGaps: [reserveProjection([TERTIARY_TASK], "reserveCompositionMoved")] }, 3),
      { factsClosed: 1, taskIds: [SECONDARY_TASK, TERTIARY_TASK], sentinels: [GAP_TWO, movedSentinel] },
    );
  });

  it("skips a split whose successor scopes share one task and one reason spans two", () => {
    const childOne = "fixture:gap:route:a:field";
    const childTwo = "fixture:gap:route:b:field";
    const reasonRow = (taskId: string, scorePath: string) =>
      fixtureItem({ taskId, gapId: null, reasonCode: "shared-reason-code", path: { kind: "score-projection", scorePath } });
    const ledger = fixtureLedger({
      taskIds: [PRIMARY_TASK, SECONDARY_TASK, TERTIARY_TASK, "V9G-dddddddddddddddd"],
      sentinels: [gapSentinel(childOne), gapSentinel(childTwo), { doneWhenScoreReasonAbsent: "shared-reason-code" }, GAP_ONE],
    });
    const registry = fixtureRegistry({
      items: [fixtureItem({ taskId: "V9G-successor", gapId: "fixture:gap:route", reasonCode: "route-cause" }), reasonRow("V9G-reasonone", "alpha"), reasonRow("V9G-reasontwo", "beta")],
    });
    const artifact = check(ledger, registry);
    expect(checkerRow(artifact).matches).toEqual([
      expect.objectContaining({ identity: childOne, status: "successor" }),
      expect.objectContaining({ identity: childTwo, status: "successor" }),
      expect.objectContaining({ identity: "shared-reason-code|*", status: "present" }),
      expect.objectContaining({ identity: "fixture:gap:1", status: "absent" }),
    ]);
    const result = apply(ledger, registry, artifact);
    expect(result.booked).toEqual([]);
    expect(result.skipped[0]).toMatchObject({ reason: "ambiguous-task-mapping", verdict: "still-open" });
  });

  it("carries a split on a covering task the decision already records", () => {
    expectBooked(
      fixtureLedger({ taskIds: [PRIMARY_TASK, TERTIARY_TASK], sentinels: [GAP_ONE, RESERVE_PROJECTION] }),
      fixtureRegistry({ items: [fixtureItem({ taskId: TERTIARY_TASK, gapId: "fixture:gap:compiled", reasonCode: "compiled-cause" })], projectionGaps: [reserveProjection([TERTIARY_TASK])] }, 3),
      { factsClosed: 1, taskIds: [TERTIARY_TASK], sentinels: [RESERVE_PROJECTION] },
      { verdict: "still-open", reason: "sentinels-partially-absent" },
    );
  });

  it("resolves a projection's covering task across work types and carries it on later sweeps", () => {
    const foreignTask = "V9G-foreignworktype";
    const foreignItem = fixtureItem({ taskId: foreignTask, claimGroupId: "DEPLOYMENT_CONTROLS:fixture", workType: "DEPLOYMENT_CONTROLS", gapId: "fixture:gap:controls", reasonCode: "compiled-cause" });
    const first = expectBooked(
      fixtureLedger({ taskIds: [PRIMARY_TASK, SECONDARY_TASK, TERTIARY_TASK], sentinels: [GAP_ONE, GAP_TWO, RESERVE_PROJECTION] }),
      fixtureRegistry({ items: [fixtureItem(), foreignItem], projectionGaps: [reserveProjection([foreignTask])] }, 3),
      { factsClosed: 1, taskIds: [SECONDARY_TASK, foreignTask], sentinels: [GAP_TWO, RESERVE_PROJECTION] },
    );
    expectSkipped(first.ledger, fixtureRegistry({ items: [foreignItem] }, 3), { reason: "ambiguous-task-mapping" }, { verdict: "closed" });
    expectBooked(first.ledger, fixtureRegistry({}, 3), { factsClosed: 2, taskIds: [] });
  });

  it("skips partial promotions on assets the checker holds not rated", () => {
    expectSkipped(
      fixtureLedger(),
      fixtureRegistry({ ratingStatus: "not-rated", items: [fixtureItem()] }),
      { reason: "asset-not-rated" },
      { verdict: "still-open", reason: "sentinels-partially-absent" },
    );
  });

  it("derives factsClosed from verified-absent sentinels and carries rotated task ids forward", () => {
    const result = expectBooked(
      fixtureLedger(),
      fixtureRegistry({ items: [fixtureItem({ taskId: "V9G-rotated" })] }),
      { factsClosed: 1, taskIds: ["V9G-rotated"], sentinels: [GAP_TWO] },
      { verdict: "still-open", reason: "sentinels-partially-absent" },
    );
    expect(result.booked[0]!.decisionRecord.evidence[0]).toContain("1 of 2 recorded task rows map to verified-absent sentinels");
  });

  it("matches the checker's path-agnostic identity for a reason object without a path", () => {
    expectBooked(fixtureLedger({ taskIds: [SECONDARY_TASK], sentinels: [PATHLESS_RESERVE] }), fixtureRegistry(), { factsClosed: 1, taskIds: [] }, { verdict: "closed" });
    expectBooked(
      fixtureLedger({ sentinels: [GAP_ONE, PATHLESS_RESERVE] }),
      fixtureRegistry({ items: [fixtureItem({ taskId: SECONDARY_TASK, gapId: null, reasonCode: RESERVE_REASON, path: { kind: "score-projection", scorePath: "reserveComposition" }, doneWhenScoreReasonAbsent: RESERVE_SENTINEL })] }),
      { factsClosed: 1, taskIds: [SECONDARY_TASK], sentinels: [PATHLESS_RESERVE] },
    );
  });

  it("skips scoped closures whose task rows cannot be mapped one-to-one to sentinels", () => {
    expectSkipped(fixtureLedger({ sentinels: [GAP_ONE] }), fixtureRegistry(), { reason: "ambiguous-task-mapping", verdict: "closed" }, { verdict: "closed" });
    expectSkipped(
      fixtureLedger({ sentinels: [GAP_ONE, GAP_ONE] }),
      fixtureRegistry({ items: [fixtureItem({ gapId: "fixture:gap:3", taskId: TERTIARY_TASK })] }),
      { reason: "ambiguous-task-mapping", verdict: "closed" },
      { verdict: "closed", reason: "sentinels-absent" },
    );
  });

  it("requires a checker-confirmed absent match for a split and preserves successor obligations", () => {
    const concentrationGap = "fixture:gap:reserve:slice:obligorConcentration";
    const items = [fixtureItem({ taskId: "V9G-successor", gapId: "fixture:gap:reserve:slice" }), fixtureItem()];
    const ledger = fixtureLedger({ taskIds: [PRIMARY_TASK, SECONDARY_TASK, TERTIARY_TASK], sentinels: [GAP_ONE, gapSentinel(concentrationGap), GAP_TWO] });
    const registry = fixtureRegistry({ items });
    const artifact = check(ledger, registry);
    expect(checkerRow(artifact)).toMatchObject({ verdict: "still-open", reason: "sentinels-partially-absent" });
    expect(checkerRow(artifact).matches).toEqual([
      expect.objectContaining({ identity: "fixture:gap:1", status: "absent" }),
      expect.objectContaining({ identity: concentrationGap, status: "successor" }),
      expect.objectContaining({ identity: "fixture:gap:2", status: "present" }),
    ]);

    const result = apply(ledger, registry, artifact);
    expect(result.skipped).toEqual([]);
    expect(result.booked[0]!.decisionRecord).toMatchObject({ factsClosed: 1, taskIds: [SECONDARY_TASK, "V9G-successor"], sentinels: [gapSentinel(concentrationGap), GAP_TWO] });
    expectBooked(result.ledger, fixtureRegistry(), { decision: "promote", factsClosed: 2, taskIds: [] }, { verdict: "closed" });

    expectSkipped(
      fixtureLedger({ sentinels: [gapSentinel(concentrationGap), GAP_TWO] }),
      fixtureRegistry({ items }),
      { reason: "sentinel-still-open" },
      { verdict: "still-open", reason: "sentinels-partially-absent" },
    );
  });

  it("selects the latest decision by reviewedAt like the checker, not by append order", () => {
    const ledger = makeLedger([
      fixtureDecision({ reviewedAt: "2026-10-05", evidence: ["newer source"] }),
      fixtureDecision({ reviewedAt: "2026-10-01", taskIds: [PRIMARY_TASK], evidence: ["backdated source"] }),
    ]);
    expectBooked(ledger, fixtureRegistry(), { factsClosed: 2, reviewer: `sentinel-sweep/${CLOCK}` }, { ledgerDecisionIndex: 0, verdict: "closed" });
  });

  it("is idempotent across repeat runs and refuses a stale ledger basis", () => {
    const ledger = fixtureLedger();
    const registry = fixtureRegistry();
    const artifact = check(ledger, registry);

    const first = apply(ledger, registry, artifact);
    expect(first.booked).toHaveLength(1);

    const second = apply(first.ledger, registry, artifact);
    expect(second.booked).toEqual([]);
    expect(second.skipped.map((entry) => entry.reason)).toEqual(["already-applied"]);
    expect(second.ledger.decisions).toHaveLength(first.ledger.decisions.length);

    const grown = makeLedger([fixtureDecision(), fixtureDecision({ claimGroupId: "MINT_AUTHORITY:another", workType: "MINT_AUTHORITY", taskIds: [] })]);
    const stale = apply(grown, registry, artifact);
    expect(stale.booked).toEqual([]);
    expect(stale.skipped[0]!.reason).toBe("stale-ledger-basis");
  });

  it("re-verifies the artifact against the registry instead of trusting its verdicts", () => {
    expectSkipped(
      fixtureLedger(),
      fixtureRegistry({ items: [fixtureItem({ gapId: "fixture:gap:1", taskId: PRIMARY_TASK })] }),
      { reason: "sentinel-still-open" },
      { verdict: "still-open" },
      { markAbsent: false },
    );
    expectSkipped(
      fixtureLedger({ sentinels: ["watch the next filing"] }),
      fixtureRegistry(),
      { reason: "non-machine-sentinel" },
      undefined,
      { markAbsent: false },
    );
  });

  it.each([
    [RESERVE_PROJECTION, "reserveComposition", "still-open", "sentinels-still-present"],
    [PATHLESS_RESERVE, "reserveComposition", "still-open", "sentinels-still-present"],
    [{ doneWhenScoreReasonAbsent: { reasonCode: RESERVE_REASON, path: "reserveCompositionRetired" } }, "reserveCompositionMoved", "replaced-adversely", "sibling-sentinel-successor"],
  ] as const)("refuses a claimed reason absence scoreProjectionGaps still lists (%s -> %s)", (sentinel, projectionPath, openVerdict, openReason) => {
    const refused = expectSkipped(
      fixtureLedger({ taskIds: [PRIMARY_TASK], sentinels: [sentinel] }),
      fixtureRegistry({ projectionGaps: [reserveProjection([TERTIARY_TASK], projectionPath)] }, 3),
      { reason: "sentinel-still-open", detail: expect.stringContaining("scoreProjectionGaps") },
      { verdict: openVerdict, reason: openReason },
      { markAbsent: true },
    );
    expect(refused.skipped[0]!.detail).toContain("scoreProjectionGaps");
  });

  it("refuses a claimed gap absence whose scope a rotated child gap still occupies", () => {
    const parent = "fixture:gap:route:redemption:11111111-1111-4111-8111-111111111111:output";
    const child = "fixture:gap:route:redemption:22222222-2222-4222-8222-222222222222:output:refined";
    expectSkipped(
      fixtureLedger({ taskIds: [PRIMARY_TASK], sentinels: [gapSentinel(parent)] }),
      fixtureRegistry({ items: [fixtureItem({ taskId: SECONDARY_TASK, gapId: child, reasonCode: "route-cause" })] }),
      { reason: "sentinel-still-open", detail: expect.stringContaining("occupied") },
      { verdict: "replaced-adversely", reason: "sibling-sentinel-successor" },
      { markAbsent: true },
    );
  });

  it("refuses artifacts with the wrong registry, clock or ledger basis and unbookable rows", () => {
    const ledger = fixtureLedger();
    const registry = fixtureRegistry();
    const artifact = check(ledger, registry);

    const inputs = artifact.inputs as Record<string, unknown>;
    const registryBinding = inputs.registry as Record<string, unknown>;
    const shiftedGroup = { ...checkerRow(artifact), asOfSec: CLOCK - 1 };
    const withRegistryBinding = (overrides: Record<string, unknown>) => ({ ...artifact, inputs: { ...inputs, registry: { ...registryBinding, ...overrides } } });
    const shiftedClock = { ...withRegistryBinding({ binding: { asOfSec: CLOCK - 1 } }), groups: [shiftedGroup] };
    for (const [run, reason] of [
      [() => apply(ledger, registry, artifact, "b".repeat(64)), "registry-fingerprint-mismatch"],
      [() => parseSentinelResolutions({ ...artifact, groups: [shiftedGroup] }), "resolutions-schema-invalid"],
      [() => apply(ledger, registry, shiftedClock), "capture-clock-mismatch"],
      [() => parseSentinelResolutions(withRegistryBinding({ registrySha256: undefined })), "resolutions-schema-invalid"],
    ] as [() => unknown, SentinelApplyFailureReason][]) expectApplyReason(run, reason);

    expectSkipped(ledger, fixtureRegistry({ items: [fixtureItem({ gapId: "fixture:gap:1", taskId: PRIMARY_TASK, cause: "D" })] }), { reason: "verdict-not-bookable" }, { verdict: "replaced-adversely", reason: "measured-adverse-successor" });
    expectSkipped(fixtureLedger({ sentinels: ["watch the next filing"] }), registry, { reason: "verdict-not-bookable" }, { verdict: "unverifiable", reason: "narrative-only-sentinels" });
    expectSkipped(ledger, fixtureRegistry({ ratingStatus: "pipeline-gap" }), { reason: "quarantined-or-missing-asset" });
    expectSkipped(fixtureLedger({ claimGroupId: "RESERVE_SLICE:another", reviewedAt: "2026-10-01" }), registry, { reason: "quarantined-or-missing-asset" });
    expect(apply(ledger, registry, { ...artifact, groups: [{ ...checkerRow(artifact), admission: "verified" }] }).skipped[0]!.reason).toBe("spp-state-mismatch");
    expectSkipped(fixtureLedger({ taskIds: [] }), registry, { reason: "no-derived-closure" });
  });

  it("applies once through the checker's reader for single-file and segmented ledgers", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-sentinel-"));
    const at = (name: string) => join(dir, name);
    const read = (path: string) => readFileSync(path, "utf8");
    try {
      mkdirSync(at("l"));
      const head = makeLedger([fixtureDecision({ reviewedAt: "2026-09-01" })]);
      const segs = [serializeCurationLedger(head), serializeCurationLedgerSegment(1, head, [fixtureDecision()])];
      segs.forEach((bytes, i) => writeFileSync(at(`l/000${i}.json`), bytes));
      writeFileSync(at("f.json"), segs[0]!);
      writeFileSync(at("reg.json"), registryBytes(fixtureRegistry()));
      writeFileSync(at("replay.json"), JSON.stringify(fixtureReplay()));
      const output = { lines: [] as string[], write(text: string) { this.lines.push(text); return true; } };
      const ledgerReadOptions = { segment0000Sha256: sha256Hex(segs[0]!) };
      const reg = ["--registry", at("reg.json"), "--ledger"];
      const runBoth = (ledger: string, ...flags: string[]) => {
        runV9LedgerSentinelCheckCli([...reg, ledger, "--replay", at("replay.json"), "--output", at("out.json")], {
          readJson: (path) => ({ value: JSON.parse(read(path)), sha256: sha256Hex(read(path)) }),
          writeText: writeFileSync, stdout: output, stderr: output, ledgerReadOptions,
        });
        return runApplySentinelClosuresCli(
          ["--resolutions", at("out.json"), ...reg, ledger, "--evidence-ref", FIXTURE_EVIDENCE_REF, ...flags],
          { stdout: output, ledgerReadOptions },
        );
      };
      expect(runBoth(at("f.json"))).toMatchObject({ booked: 1, dryRun: true });
      expect(output.lines.join("")).toContain("pass --write to append");
      expect(read(at("f.json"))).toBe(segs[0]);
      expect(runBoth(at("f.json"), "--write")).toMatchObject({ booked: 1, ledgerDecisions: 2, dryRun: false });
      const afterFirst = read(at("f.json"));
      expect(runBoth(at("f.json"), "--write").booked).toBe(0);
      expect(read(at("f.json"))).toBe(afterFirst);
      // A missing `l.json` reads `l/`.
      expect(runBoth(at("l.json"), "--write")).toMatchObject({ booked: 1, ledgerDecisions: 3 });
      expect(checkerRow(JSON.parse(read(at("out.json")))).ledgerDecisionIndex).toBe(1);
      expect(runBoth(at("l"), "--write").booked).toBe(0);
      expect(readdirSync(at("l"))).toEqual(["0000.json", "0001.json", "0002.json"]);
      segs.forEach((bytes, i) => expect(read(at(`l/000${i}.json`))).toBe(bytes));
      expect(() => runBoth(at("l/0000.json"))).toThrow("ledger-segment-invalid");
      writeFileSync(at("l/0000.json"), `${segs[0]} `);
      expect(() => runBoth(at("l"))).toThrow("does not match the pinned");
      writeFileSync(at("l.json"), segs[0]!);
      expect(() => runBoth(at("l.json"))).toThrow("both exist");
      expect(() => runBoth(at("l"))).toThrow("both exist");

      // Compacted base 0000.json -> sentinel check -> closure apply writes 0001.json cleanly.
      mkdirSync(at("c"));
      const full = makeLedger([
        fixtureDecision({ reviewedAt: "2026-09-01", evidence: ["s1"] }),
        fixtureDecision({ reviewedAt: "2026-09-15", evidence: ["s2"] }),
        fixtureDecision({ reviewedAt: "2026-10-01", evidence: ["s3"] }),
      ]);
      const compactedBytes = serializeCurationLedger(compactCurationLedger(full, { compactedAt: "2026-12-28" }));
      writeFileSync(at("c/0000.json"), compactedBytes);
      const compactedOpts = { segment0000Sha256: sha256Hex(compactedBytes) };
      runV9LedgerSentinelCheckCli([...reg, at("c"), "--replay", at("replay.json"), "--output", at("out-c.json")], {
        readJson: (path) => ({ value: JSON.parse(read(path)), sha256: sha256Hex(read(path)) }),
        writeText: writeFileSync, stdout: output, stderr: output, ledgerReadOptions: compactedOpts,
      });
      expect(runApplySentinelClosuresCli([
        "--resolutions", at("out-c.json"), ...reg, at("c"), "--evidence-ref", FIXTURE_EVIDENCE_REF, "--write",
      ], {
        stdout: output, ledgerReadOptions: compactedOpts,
      })).toMatchObject({ booked: 1, ledgerDecisions: 2, dryRun: false });
      expect(readdirSync(at("c"))).toEqual(["0000.json", "0001.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a durable registry/replay evidenceRef tied to the digest and refuses tool self-citations", () => {
    const ledger = fixtureLedger();
    const registry = fixtureRegistry();
    const artifact = check(ledger, registry);
    expectApplyReason(
      () =>
        applySentinelClosures({
          ledger,
          registry,
          resolutions: artifact,
          registryFingerprint: sha256Hex(registryBytes(registry)),
        }),
      "closure-evidence-not-durable",
    );
    for (const badRef of [
      "",
      "agents/sweep/missing-data-registry.json",
      "docs/no-such-file.md",
      "docs/README.md",
      "shared/data/safety-score-v9/AGENTS.md",
      ".github/artifacts/safety-score-missing-data-reviewed-ledger/0000.json",
      "scripts/maintenance/run-curation-expiry-sweep.ts",
      "worker/scripts/check-safety-score-v9-ledger-sentinels.ts",
      "scripts/maintenance/apply-sentinel-closures.ts",
      "http://issuer.example/sweep",
      "http://localhost./sweep",
      "https://service.internal./sweep",
      "note https://issuer.example/embedded-in-prose",
      `captures/sweeps/2026-10-28/missing-data-registry.json.gz sha256:${"b".repeat(64)}`,
    ]) {
      expectApplyReason(() => apply(ledger, registry, artifact, undefined, badRef), "closure-evidence-not-durable");
    }
    const exactDigest = sha256Hex(registryBytes(registry));
    expect(
      apply(ledger, registry, artifact, undefined, `captures/sweeps/2026-10-28/missing-data-registry.json.gz sha256:${exactDigest}`).booked,
    ).toHaveLength(1);
    expect(
      apply(ledger, registry, artifact, undefined, "shared/data/safety-score-v9/mechanism-measurements/alusd-alchemix/2026-07-27-block-25627228.summary.json").booked,
    ).toHaveLength(1);
    const booked = apply(ledger, registry, artifact, undefined, "https://github.com/TokenBrice/pharos-watch/actions/runs/42");
    expect(booked.booked).toHaveLength(1);
    const primaryEvidence = String(booked.booked[0]!.decisionRecord.evidence[0]);
    expect(primaryEvidence).toContain("https://github.com/TokenBrice/pharos-watch/actions/runs/42");
    expect(primaryEvidence).toContain(`registry sha256:${sha256Hex(registryBytes(registry))}`);
    expect(primaryEvidence).not.toContain("check-safety-score-v9-ledger-sentinels.ts");
  });
});
