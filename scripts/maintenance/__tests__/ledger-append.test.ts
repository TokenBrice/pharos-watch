import fs, { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CURATION_LEDGER_DECISION_FIELDS,
  LedgerAppendError,
  appendCurationLedgerDecisions,
  assertCurationLedgerAppendOnly,
  compactCurationLedger,
  curationLedgerParkState,
  hasDurableLedgerEvidence,
  indexLatestCurationDecisions,
  isAgentsOnlyLedgerEvidence,
  listAgentsOnlyEvidenceQueue,
  parseCurationLedger,
  readCurationLedger,
  recoverInterruptedCompaction,
  runLedgerAppendCli,
  serializeCurationLedger,
  serializeCurationLedgerSegment,
  sha256Hex,
  writeCompactedCurationLedger,
  writeCurationLedger,
  type CurationLedger,
  type LedgerAppendFailureReason,
} from "../ledger-append";
import { createTempRepoTracker } from "../../__tests__/helpers/test-state";

const FIXTURE_GROUP = "RESERVE_SLICE:fixture";

function fixtureDecision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claimGroupId: FIXTURE_GROUP,
    taskIds: ["V9G-aaaaaaaaaaaaaaaa"],
    workType: "RESERVE_SLICE",
    resolutionMode: "agent-curation",
    decision: "defer",
    reviewedAt: "2026-10-01",
    reviewer: "fixture/reviewer",
    evidence: ["https://issuer.example/fixture-source"],
    rationale: "Fixture rationale.",
    changeRefs: [],
    sentinels: [{ doneWhenGapIdAbsent: "fixture:gap:1", doneWhenScoreReasonAbsent: null }],
    nextReviewTrigger: "Re-review on fresh evidence.",
    factsClosed: 0,
    ...overrides,
  };
}

function ledgerEnvelope(decisions: unknown[]) {
  return {
    schemaVersion: 1,
    description: "Fixture curation ledger",
    decisionFields: [...CURATION_LEDGER_DECISION_FIELDS],
    allowedDecisions: ["promote", "reject", "defer"],
    decisions,
  };
}

const makeLedger = (decisions: unknown[]): CurationLedger => parseCurationLedger(ledgerEnvelope(decisions));

function datedDecision(day: number, overrides: Record<string, unknown> = {}) {
  return fixtureDecision({ reviewedAt: `2026-10-0${day}`, evidence: [`https://issuer.example/source-${day}`], ...overrides });
}

function duplicate(decision: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(decision)) as Record<string, unknown>;
}

function expectAppendReason(run: () => unknown, reason: LedgerAppendFailureReason): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(LedgerAppendError);
    expect((error as LedgerAppendError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected a LedgerAppendError with reason ${reason}`);
}

const tempRepo = createTempRepoTracker("pharos-ledger-append");
const temporaryDirectory = tempRepo.makeRoot;

afterEach(() => {
  vi.restoreAllMocks();
  tempRepo.cleanup();
});

describe("curation ledger append", () => {
  it("appends a decision after the existing history without changing it", () => {
    const previous = fixtureDecision();
    const ledger = makeLedger([previous]);
    const promote = fixtureDecision({
      decision: "promote",
      reviewedAt: "2026-10-02",
      evidence: ["shared/data/stablecoins/coins/usdc-circle.json replay 2026-10-02"],
      factsClosed: 2,
    });

    const result = appendCurationLedgerDecisions({ ledger, decisions: [promote] });
    expect(result.appended).toHaveLength(1);
    expect(result.ledger.decisions).toHaveLength(2);
    expect(result.ledger.decisions[0]).toEqual(ledger.decisions[0]);
    const written = result.ledger.decisions[1] as Record<string, unknown>;
    expect(Object.keys(written)).toEqual(CURATION_LEDGER_DECISION_FIELDS.filter((field) => field !== "deferState"));
    expect(written).toMatchObject({ claimGroupId: FIXTURE_GROUP, decision: "promote", factsClosed: 2 });
  });

  it("rejects a decision already present in the ledger and duplicates inside one batch", () => {
    const existing = fixtureDecision();
    const ledger = makeLedger([existing]);
    const newDecision = fixtureDecision({ reviewedAt: "2026-10-03", evidence: ["https://issuer.example/new-source"] });
    for (const decisions of [[duplicate(existing)], [newDecision, duplicate(newDecision)]]) {
      expectAppendReason(() => appendCurationLedgerDecisions({ ledger, decisions }), "duplicate-decision");
    }
  });

  it("rejects schema drift, unknown vocabulary and blank provenance", () => {
    const ledger = makeLedger([fixtureDecision()]);
    const invalid: [Record<string, unknown>, LedgerAppendFailureReason][] = [
      [{ extraField: true }, "decision-schema-invalid"],
      [{ rationale: "" }, "decision-schema-invalid"],
      [{ evidence: [] }, "decision-schema-invalid"],
      [{ factsClosed: -1 }, "decision-schema-invalid"],
      [{ reviewedAt: "not-a-date" }, "decision-schema-invalid"],
      [{ workType: "WRAPPER_EXIT_FACTS" }, "unknown-work-type"],
      [{ resolutionMode: "legacy-mode" }, "unknown-resolution-mode"],
      [{ claimGroupId: "MINT_AUTHORITY:fixture" }, "claim-group-work-type-mismatch"],
    ];
    for (const [overrides, reason] of invalid) {
      expectAppendReason(() => appendCurationLedgerDecisions({ ledger, decisions: [fixtureDecision(overrides)] }), reason);
    }
    const drifted = { ...ledgerEnvelope([]), decisionFields: CURATION_LEDGER_DECISION_FIELDS.filter((field) => field !== "factsClosed") };
    expectAppendReason(() => parseCurationLedger(drifted), "ledger-envelope-invalid");
  });

  it("requires a sentinel on new defers but not on promote or reject", () => {
    const ledger = makeLedger([]);
    const append = (overrides: Record<string, unknown>) =>
      appendCurationLedgerDecisions({ ledger, decisions: [fixtureDecision(overrides)] }).ledger.decisions;
    expectAppendReason(() => append({ sentinels: [] }), "defer-requires-sentinel");
    expect(append({ decision: "promote", sentinels: [], factsClosed: 1 })).toHaveLength(1);
    expect(append({ reviewedAt: "2026-10-02", sentinels: ["watch the next filing"] })).toHaveLength(1);
  });

  it("parks a fourth identical outcome unless unpark evidence or a fired trigger is recorded", () => {
    const history = [1, 2, 3].map((day) => datedDecision(day));
    const ledger = makeLedger(history);
    const append = (overrides: Record<string, unknown> = {}, triggerFiredGroups: string[] = []) =>
      appendCurationLedgerDecisions({ ledger, decisions: [datedDecision(4, overrides)], triggerFiredGroups }).appended;
    expectAppendReason(() => append(), "parked-repeated-outcome");
    expect(append({}, [FIXTURE_GROUP])).toHaveLength(1);
    expect(append({ unpark: { rationale: "New issuer disclosure", evidence: ["https://issuer.example/filing-2026-10-03"] } })).toHaveLength(1);
    expect(append({ decision: "promote", factsClosed: 1 })).toHaveLength(1);
    // Unpark evidence the group already cited is not new evidence.
    expectAppendReason(() => append({ unpark: { rationale: "Repeat", evidence: ["https://issuer.example/source-1"] } }), "unpark-evidence-not-new");
  });

  it("refuses to modify, reorder or shrink history", () => {
    const first = fixtureDecision();
    const second = datedDecision(2);
    const previous = makeLedger([first, second]);

    const assertAppendOnly = (decisions: unknown[]) => assertCurationLedgerAppendOnly(previous, makeLedger(decisions));
    for (const decisions of [[first], [second, first], [first, { ...second, rationale: "edited" }]]) {
      expectAppendReason(() => assertAppendOnly(decisions), "append-only-violation");
    }
    expect(assertAppendOnly([first, second, fixtureDecision({ reviewedAt: "2026-10-03" })])).toBeUndefined();
  });

  it("preserves historical key order and unknown fields across a read/write cycle", () => {
    const raw = ledgerEnvelope([
      {
        decision: "defer",
        deferState: "structured-pending-production",
        evidence: ["source"],
        rationale: "Historical row order.",
        nextReviewTrigger: "Later.",
        claimGroupId: FIXTURE_GROUP,
        taskIds: ["V9G-aaaaaaaaaaaaaaaa"],
        workType: "RESERVE_SLICE",
        resolutionMode: "agent-curation",
        reviewedAt: "2026-10-01",
        reviewer: "fixture/reviewer",
        changeRefs: [],
        sentinels: ["prose sentinel"],
        factsClosed: 0,
        family: "legacy-family",
      },
    ]);
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    expect(serializeCurationLedger(parseCurationLedger(JSON.parse(text)))).toBe(text);
  });

  it("writes atomically, refuses concurrent or rewriting writes, and is idempotent", () => {
    const path = join(temporaryDirectory(), "ledger.json");
    const ledger = makeLedger([fixtureDecision()]);
    writeCurationLedger({ path, ledger });
    const bytes = readFileSync(path, "utf8");
    writeCurationLedger({ path, ledger });
    expect(readFileSync(path, "utf8")).toBe(bytes);

    const appended = appendCurationLedgerDecisions({ ledger, decisions: [datedDecision(2)] }).ledger;
    writeCurationLedger({ path, ledger: appended, expectedSha256: undefined });
    expect(parseCurationLedger(JSON.parse(readFileSync(path, "utf8"))).decisions).toHaveLength(2);

    expectAppendReason(() => writeCurationLedger({ path, ledger, expectedSha256: "0".repeat(64) }), "ledger-changed");
    expectAppendReason(() => writeCurationLedger({ path, ledger }), "append-only-violation");
  });

  it("validates segment envelopes in order and refuses stale or stray segments", () => {
    const head = makeLedger([fixtureDecision()]);
    const segment = (index: number, overrides = {}) =>
      ({ ...JSON.parse(serializeCurationLedgerSegment(index, head, [datedDecision(index + 1)])), ...overrides });
    expect(parseCurationLedger([ledgerEnvelope([fixtureDecision()]), segment(1), segment(2)]).decisions
      .map((d) => d.reviewedAt)).toEqual(["2026-10-01", "2026-10-02", "2026-10-03"]);
    expectAppendReason(() => parseCurationLedger([ledgerEnvelope([]), segment(2)]), "ledger-segment-invalid");
    const typo = fixtureDecision({ claimGroupId: "DEPLOYMENT_CONTROLS:x", workType: "DEPLOYMENT_CONTROL" });
    expect(parseCurationLedger([ledgerEnvelope([typo])]).decisions[0]!.workType).toBe("DEPLOYMENT_CONTROL");
    for (const bad of [ledgerEnvelope([fixtureDecision()]), segment(1, { historicalWorkTypeAliases: {} }), segment(1, { decisions: [] }),
      segment(1, { decisions: [typo] })]) {
      expectAppendReason(() => parseCurationLedger([ledgerEnvelope([]), bad]), "ledger-envelope-invalid");
    }

    const dir = temporaryDirectory();
    const bytes = serializeCurationLedger(head);
    writeFileSync(join(dir, "0000.json"), bytes);
    const options = { segment0000Sha256: sha256Hex(bytes) };
    const read = readCurationLedger(dir, options);
    const ledger = appendCurationLedgerDecisions({ ledger: read.ledger, decisions: [datedDecision(2)] }).ledger;
    const write = () => writeCurationLedger({ ...options, path: dir, ledger, expectedSha256: read.sha256 });
    const realWrite = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((p, data, opts) => {
      realWrite(p, String(data).slice(0, 8), opts);
      throw Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
    });
    expect(write).toThrow("EFBIG");
    expect(readdirSync(dir)).toEqual(["0000.json"]);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((p, data, opts) => {
      realWrite(p, data, opts);
      expect(dirname(String(p))).toBe(dirname(dir));
      expect(readCurationLedger(dir, options).ledger.decisions).toHaveLength(1);
    });
    write();
    expect(readCurationLedger(dir, options).ledger.decisions).toHaveLength(2);
    // Same-device bind mount (EXDEV on link): retries staged inside dir under strict UUID temp name.
    const mountDir = join(temporaryDirectory(), "bind-mount");
    mkdirSync(mountDir);
    writeFileSync(join(mountDir, "0000.json"), bytes);
    vi.spyOn(fs, "linkSync").mockImplementationOnce(() => { throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); });
    const stageSpy = vi.spyOn(fs, "writeFileSync").mockClear().mockImplementationOnce(realWrite).mockImplementationOnce((p, data, opts) => {
      realWrite(p, data, opts);
      expect(dirname(String(p))).toBe(mountDir);
      expect(readCurationLedger(mountDir, options).ledger.decisions).toHaveLength(1);
    });
    writeCurationLedger({ ...options, path: mountDir, ledger, expectedSha256: read.sha256 });
    expect(stageSpy).toHaveBeenCalledTimes(2);
    expect(readCurationLedger(mountDir, options).ledger.decisions).toHaveLength(2);
    writeFileSync(join(mountDir, ".ledger-append-0001-123-a.tmp"), "");
    expectAppendReason(() => readCurationLedger(mountDir, options), "ledger-segment-invalid");
    rmSync(join(dir, "0001.json"));
    writeFileSync(join(dir, "0001.json"), serializeCurationLedgerSegment(1, head, [datedDecision(3)]));
    expectAppendReason(write, "ledger-changed");
    writeFileSync(join(dir, "notes.md"), "");
    expectAppendReason(() => readCurationLedger(dir, options), "ledger-segment-invalid");
    for (const text of ["[]", `[${bytes}]`]) {
      writeFileSync(join(dir, "legacy.json"), text);
      expectAppendReason(() => readCurationLedger(join(dir, "legacy.json")), "ledger-envelope-invalid");
    }
  });

  it("reports parked state for the worklist without file I/O", () => {
    const history = [1, 2, 3].map((day) => datedDecision(day));
    const parked = makeLedger(history);
    expect(curationLedgerParkState(parked.decisions).get(FIXTURE_GROUP)).toBe("parked");

    const unparked = makeLedger([
      ...history.slice(0, 2),
      datedDecision(3, { unpark: { rationale: "Fresh evidence", evidence: ["https://issuer.example/filing-2026-10-03"] } }),
    ]);
    expect(curationLedgerParkState(unparked.decisions).get(FIXTURE_GROUP)).toBe("active");
  });

  it("previews without writing and appends only with an explicit --write", () => {
    const directory = temporaryDirectory();
    const ledgerPath = join(directory, "ledger.json");
    const decisionsPath = join(directory, "decisions.json");
    writeFileSync(ledgerPath, serializeCurationLedger(makeLedger([fixtureDecision()])));
    writeFileSync(decisionsPath, JSON.stringify([datedDecision(2)]));

    const output = { lines: [] as string[], write(text: string) { this.lines.push(text); return true; } };
    const argv = ["--decisions", decisionsPath, "--ledger", ledgerPath];
    const run = (...flags: string[]) => runLedgerAppendCli([...argv, ...flags], { stdout: output });
    const decisionCount = () => readCurationLedger(ledgerPath).ledger.decisions.length;
    expect(run()).toBe(1);
    expect(output.lines.join("")).toContain("pass --write to append");
    expect(run("--dry-run")).toBe(1);
    expect(() => run("--write", "--dry-run")).toThrow(/cannot be used together/);
    expect(decisionCount()).toBe(1);
    expect(run("--write")).toBe(1);
    expect(decisionCount()).toBe(2);
    writeFileSync(decisionsPath, readFileSync(ledgerPath, "utf8"));
    expectAppendReason(() => run("--write"), "decision-input-invalid");
  });

  it("selects each group's latest decision by reviewedAt, ties to the later append", () => {
    const otherGroup = "MINT_AUTHORITY:fixture";
    const ledger = makeLedger([
      fixtureDecision({ reviewedAt: "2026-10-05", evidence: ["newest"] }),
      fixtureDecision({ reviewedAt: "2026-10-01", evidence: ["backdated"] }),
      fixtureDecision({ claimGroupId: otherGroup, workType: "MINT_AUTHORITY", reviewedAt: "2026-10-03", evidence: ["tie a"] }),
      fixtureDecision({ claimGroupId: otherGroup, workType: "MINT_AUTHORITY", reviewedAt: "2026-10-03", evidence: ["tie b"] }),
    ]);

    const latest = indexLatestCurationDecisions(ledger.decisions);
    expect(latest.get(FIXTURE_GROUP)).toMatchObject({ index: 0 });
    expect(latest.get(otherGroup)).toMatchObject({ index: 3 });
  });

  it("compacts to one row per claimGroupId while preserving trailingOutcomeCount and park state", () => {
    const parkedGroup = FIXTURE_GROUP;
    const twoRunGroup = "MINT_AUTHORITY:two-run";
    const unparkedGroup = "ORACLE_PROFILE:unparked";
    const singleGroup = "ACCESS_REVIEW:single";
    const full = makeLedger([
      datedDecision(1, { claimGroupId: parkedGroup }),
      datedDecision(2, { claimGroupId: parkedGroup }),
      datedDecision(3, { claimGroupId: parkedGroup }),
      datedDecision(1, { claimGroupId: twoRunGroup, workType: "MINT_AUTHORITY" }),
      datedDecision(2, { claimGroupId: twoRunGroup, workType: "MINT_AUTHORITY" }),
      datedDecision(1, { claimGroupId: unparkedGroup, workType: "ORACLE_PROFILE" }),
      datedDecision(2, { claimGroupId: unparkedGroup, workType: "ORACLE_PROFILE" }),
      datedDecision(3, { claimGroupId: unparkedGroup, workType: "ORACLE_PROFILE" }),
      datedDecision(4, {
        claimGroupId: unparkedGroup,
        workType: "ORACLE_PROFILE",
        unpark: { rationale: "Fresh source", evidence: ["https://issuer.example/source-4-fresh"] },
      }),
      datedDecision(1, { claimGroupId: singleGroup, workType: "ACCESS_REVIEW" }),
      datedDecision(2, { claimGroupId: singleGroup, workType: "ACCESS_REVIEW", decision: "promote", factsClosed: 1 }),
    ]);

    const compacted = compactCurationLedger(full, {
      compactedAt: "2026-12-28",
      sourceCommit: "7a57a0eb4e",
      sourceSegments: ["0000.json", "0001.json"],
    });
    expect(compacted.decisions).toHaveLength(4);
    expect(compacted.compactedFrom).toEqual({
      compactedAt: "2026-12-28",
      sourceCommit: "7a57a0eb4e",
      sourceSegments: ["0000.json", "0001.json"],
      sourceDecisionCount: 11,
      retainedClaimGroupCount: 4,
      supersededDecisionCount: 7,
    });
    expect(curationLedgerParkState(compacted.decisions)).toEqual(curationLedgerParkState(full.decisions));
    expect(compacted.decisions.find((d) => d.claimGroupId === parkedGroup)?.trailingOutcomeCount).toBe(3);
    expect(compacted.decisions.find((d) => d.claimGroupId === twoRunGroup)?.trailingOutcomeCount).toBe(2);
    expect(compacted.decisions.find((d) => d.claimGroupId === unparkedGroup)?.trailingOutcomeCount).toBe(4);
    expect(compacted.decisions.find((d) => d.claimGroupId === singleGroup)?.trailingOutcomeCount).toBeUndefined();

    // Churn parking still refuses a 4th identical outcome on the compacted parked group.
    expectAppendReason(
      () => appendCurationLedgerDecisions({ ledger: compacted, decisions: [datedDecision(4, { claimGroupId: parkedGroup })] }),
      "parked-repeated-outcome",
    );
    // Appending a 3rd defer to a compacted 2-run group transitions it to parked.
    const withThird = appendCurationLedgerDecisions({
      ledger: compacted,
      decisions: [datedDecision(3, { claimGroupId: twoRunGroup, workType: "MINT_AUTHORITY" })],
    }).ledger;
    expect(curationLedgerParkState(withThird.decisions).get(twoRunGroup)).toBe("parked");
    expectAppendReason(
      () => appendCurationLedgerDecisions({ ledger: withThird, decisions: [datedDecision(4, { claimGroupId: twoRunGroup, workType: "MINT_AUTHORITY" })] }),
      "parked-repeated-outcome",
    );
    // Re-compacting preserves the summed streak (2 + 1 = 3) and round-trips through serialization.
    const recompacted = parseCurationLedger(JSON.parse(serializeCurationLedger(compactCurationLedger(withThird, { compactedAt: "2026-12-29" }))));
    expect(recompacted.decisions.find((d) => d.claimGroupId === twoRunGroup)?.trailingOutcomeCount).toBe(3);
    expect(curationLedgerParkState(recompacted.decisions).get(twoRunGroup)).toBe("parked");

    // Replaying the exact latest original row OR any superseded historical row is rejected as duplicate-decision.
    expectAppendReason(
      () => appendCurationLedgerDecisions({ ledger: compacted, decisions: [datedDecision(2, { claimGroupId: twoRunGroup, workType: "MINT_AUTHORITY" })] }),
      "duplicate-decision",
    );
    expectAppendReason(
      () => appendCurationLedgerDecisions({ ledger: compacted, decisions: [datedDecision(1, { claimGroupId: twoRunGroup, workType: "MINT_AUTHORITY" })] }),
      "duplicate-decision",
    );
    expectAppendReason(
      () => appendCurationLedgerDecisions({ ledger: compacted, decisions: [datedDecision(3, { claimGroupId: parkedGroup })] }),
      "duplicate-decision",
    );

    // Unparking a compacted parked group citing only superseded prior evidence is rejected as unpark-evidence-not-new.
    expectAppendReason(
      () => appendCurationLedgerDecisions({
        ledger: compacted,
        decisions: [datedDecision(5, {
          claimGroupId: parkedGroup,
          evidence: ["https://issuer.example/source-1"],
          unpark: { rationale: "Re-citing old superseded source", evidence: ["https://issuer.example/source-1"] },
        })],
      }),
      "unpark-evidence-not-new",
    );
    // Unparking with genuinely new evidence still succeeds after compaction.
    expect(appendCurationLedgerDecisions({
      ledger: compacted,
      decisions: [datedDecision(5, {
        claimGroupId: parkedGroup,
        evidence: ["https://issuer.example/brand-new-source"],
        unpark: { rationale: "New primary filing", evidence: ["https://issuer.example/brand-new-source"] },
      })],
    }).appended).toHaveLength(1);

    // Backdated append-tail: a promote followed by three backdated defers preserves the append-tail streak.
    const backdatedGroup = "RESERVE_SLICE:backdated";
    const backdatedFull = makeLedger([
      datedDecision(9, { claimGroupId: backdatedGroup, workType: "RESERVE_SLICE", decision: "promote", sentinels: [] }),
      datedDecision(1, { claimGroupId: backdatedGroup, workType: "RESERVE_SLICE", decision: "defer" }),
      datedDecision(2, { claimGroupId: backdatedGroup, workType: "RESERVE_SLICE", decision: "defer" }),
      datedDecision(3, { claimGroupId: backdatedGroup, workType: "RESERVE_SLICE", decision: "defer" }),
    ]);
    const backdatedCompacted = compactCurationLedger(backdatedFull, { compactedAt: "2026-12-28" });
    expect(curationLedgerParkState(backdatedCompacted.decisions)).toEqual(curationLedgerParkState(backdatedFull.decisions));
    expect(backdatedCompacted.decisions[0]).toMatchObject({
      decision: "promote",
      trailingOutcomeDecision: "defer",
      trailingOutcomeCount: 3,
    });
    expectAppendReason(
      () => appendCurationLedgerDecisions({
        ledger: backdatedFull,
        decisions: [datedDecision(4, { claimGroupId: backdatedGroup, workType: "RESERVE_SLICE", decision: "defer" })],
      }),
      "parked-repeated-outcome",
    );
    expectAppendReason(
      () => appendCurationLedgerDecisions({
        ledger: backdatedCompacted,
        decisions: [datedDecision(4, { claimGroupId: backdatedGroup, workType: "RESERVE_SLICE", decision: "defer" })],
      }),
      "parked-repeated-outcome",
    );
  });

  it("stages, locks, validates, coordinates pin updates, and recovers cleanly on writeCompactedCurationLedger", () => {
    const directory = temporaryDirectory();
    const segmentedDir = join(directory, "ledger");
    mkdirSync(segmentedDir);
    const baseLedger = makeLedger([datedDecision(1), datedDecision(2)]);
    const baseSerialized = serializeCurationLedger(baseLedger);
    const baseSha = sha256Hex(baseSerialized);
    writeFileSync(join(segmentedDir, "0000.json"), baseSerialized);
    const appendedLedger = appendCurationLedgerDecisions({ ledger: baseLedger, decisions: [datedDecision(3)] }).ledger;
    writeCurationLedger({ path: segmentedDir, ledger: appendedLedger, segment0000Sha256: baseSha });

    const before = readCurationLedger(segmentedDir, { segment0000Sha256: baseSha });
    expect(before.segments).toHaveLength(2);
    const compacted = compactCurationLedger(before.ledger, { compactedAt: "2026-12-28" });

    // Concurrent append between read and compaction fails closed as ledger-changed without touching disk.
    const racing = appendCurationLedgerDecisions({
      ledger: before.ledger,
      decisions: [datedDecision(4, { claimGroupId: "ACCESS_REVIEW:race", workType: "ACCESS_REVIEW" })],
    }).ledger;
    writeCurationLedger({ path: segmentedDir, ledger: racing, segment0000Sha256: baseSha });
    expectAppendReason(
      () => writeCompactedCurationLedger({
        path: segmentedDir,
        ledger: compacted,
        expectedSha256: before.sha256,
        segment0000Sha256: baseSha,
      }),
      "ledger-changed",
    );
    expect(readdirSync(segmentedDir).sort()).toEqual(["0000.json", "0001.json", "0002.json"]);

    // Rollback on post-swap error (e.g. failed pin write) restores original segmented directory intact.
    const fresh = readCurationLedger(segmentedDir, { segment0000Sha256: baseSha });
    const freshCompacted = compactCurationLedger(fresh.ledger, { compactedAt: "2026-12-28" });
    const pinFile = join(directory, "pin.ts");
    writeFileSync(pinFile, `export const CURATION_LEDGER_SEGMENT_0000_SHA256 =\n  "${baseSha}";\n`);
    expect(() => writeCompactedCurationLedger({
      path: segmentedDir,
      ledger: freshCompacted,
      expectedSha256: fresh.sha256,
      segment0000Sha256: baseSha,
      pinSourcePath: pinFile,
      onAfterSwap: () => { throw new Error("simulated post-swap crash"); },
    })).toThrow("simulated post-swap crash");
    expect(readdirSync(segmentedDir).sort()).toEqual(["0000.json", "0001.json", "0002.json"]);
    expect(readFileSync(pinFile, "utf8")).toContain(baseSha);

    // Interrupted backup removal leaves live directory with only the validated single segment and updated pin.
    let observedBackup = "";
    expect(() => writeCompactedCurationLedger({
      path: segmentedDir,
      ledger: freshCompacted,
      expectedSha256: fresh.sha256,
      segment0000Sha256: baseSha,
      pinSourcePath: pinFile,
      onAfterValidateStage: () => {
        // An interleaved writeCurationLedger must fail closed under the shared exclusive lock.
        expectAppendReason(
          () => writeCurationLedger({
            path: segmentedDir,
            ledger: appendCurationLedgerDecisions({
              ledger: fresh.ledger,
              decisions: [datedDecision(6, { claimGroupId: "ACCESS_REVIEW:interleaved", workType: "ACCESS_REVIEW" })],
            }).ledger,
            segment0000Sha256: baseSha,
          }),
          "ledger-changed",
        );
      },
      onBeforeRemoveBackup: (backupDir) => {
        observedBackup = backupDir;
        throw new Error("interrupted backup cleanup");
      },
    })).toThrow("interrupted backup cleanup");
    expect(observedBackup).toBeTruthy();
    expect(readdirSync(segmentedDir)).toEqual(["0000.json"]);
    const newSha = sha256Hex(readFileSync(join(segmentedDir, "0000.json")));
    expect(readFileSync(pinFile, "utf8")).toContain(newSha);
    expect(readCurationLedger(segmentedDir, { segment0000Sha256: newSha }).ledger.decisions).toHaveLength(2);
    // Journal recovery cleans up leftover backup directory cleanly.
    expect(recoverInterruptedCompaction(segmentedDir)).toBe("completed");
    expect(fs.existsSync(observedBackup)).toBe(false);

    // Crash recovery: SIGKILL between rename 1 & rename 2 (live dir absent) + dead-PID lockfile restores backup.
    const crashDir = join(directory, "crash-between-renames");
    const crashStage = join(directory, ".crash-between-renames.compact-stage-dead");
    const crashBackup = join(directory, ".crash-between-renames.compact-prev-dead");
    mkdirSync(crashBackup);
    mkdirSync(crashStage);
    writeFileSync(join(crashBackup, "0000.json"), baseSerialized);
    const nextSerialized = serializeCurationLedger(freshCompacted);
    const nextCrashSha = sha256Hex(nextSerialized);
    writeFileSync(join(crashStage, "0000.json"), nextSerialized);
    const crashPin = join(directory, "crash-pin.ts");
    writeFileSync(crashPin, `export const CURATION_LEDGER_SEGMENT_0000_SHA256 =\n  "${baseSha}";\n`);
    writeFileSync(join(directory, ".crash-between-renames.lock"), JSON.stringify({ pid: 999_999_999, host: hostname() }));
    writeFileSync(
      join(directory, ".crash-between-renames.compact.journal.json"),
      JSON.stringify({
        schemaVersion: 1,
        targetAbs: crashDir,
        stageDir: crashStage,
        backupDir: crashBackup,
        prevSha: baseSha,
        nextSha: nextCrashSha,
        pinSourcePath: crashPin,
      }),
    );
    expect(recoverInterruptedCompaction(crashDir)).toBe("rolled-back");
    expect(readCurationLedger(crashDir, { segment0000Sha256: baseSha }).ledger.decisions).toHaveLength(2);
    expect(fs.existsSync(crashStage)).toBe(false);
    expect(fs.existsSync(crashBackup)).toBe(false);

    // Crash recovery: SIGKILL after rename 2 before pin write completes pin atomically and cleans backup.
    renameSync(crashDir, crashBackup);
    mkdirSync(crashDir);
    writeFileSync(join(crashDir, "0000.json"), nextSerialized);
    writeFileSync(join(directory, ".crash-between-renames.lock"), JSON.stringify({ pid: 999_999_999, host: hostname() }));
    writeFileSync(
      join(directory, ".crash-between-renames.compact.journal.json"),
      JSON.stringify({
        schemaVersion: 1,
        targetAbs: crashDir,
        stageDir: crashStage,
        backupDir: crashBackup,
        prevSha: baseSha,
        nextSha: nextCrashSha,
        pinSourcePath: crashPin,
      }),
    );
    expect(recoverInterruptedCompaction(crashDir)).toBe("completed");
    expect(readFileSync(crashPin, "utf8")).toContain(nextCrashSha);
    expect(readCurationLedger(crashDir, { segment0000Sha256: nextCrashSha }).ledger.decisions).toHaveLength(2);
    expect(fs.existsSync(crashBackup)).toBe(false);

    // Crash recovery: SIGKILL between journal publication and rename 1 (prevSha live, no backup) cleans stage & journal.
    const preRenameDir = join(directory, "crash-pre-rename");
    const preRenameStage = join(directory, ".crash-pre-rename.compact-stage-dead");
    const preRenameBackup = join(directory, ".crash-pre-rename.compact-prev-dead");
    mkdirSync(preRenameDir);
    mkdirSync(preRenameStage);
    writeFileSync(join(preRenameDir, "0000.json"), baseSerialized);
    writeFileSync(join(preRenameStage, "0000.json"), nextSerialized);
    const preRenamePin = join(directory, "pre-rename-pin.ts");
    writeFileSync(preRenamePin, `export const CURATION_LEDGER_SEGMENT_0000_SHA256 =\n  "${baseSha}";\n`);
    writeFileSync(join(directory, ".crash-pre-rename.lock"), JSON.stringify({ pid: 999_999_999, host: hostname(), token: "dead-1" }));
    writeFileSync(
      join(directory, ".crash-pre-rename.compact.journal.json"),
      JSON.stringify({
        schemaVersion: 1,
        targetAbs: preRenameDir,
        stageDir: preRenameStage,
        backupDir: preRenameBackup,
        prevSha: baseSha,
        nextSha: nextCrashSha,
        pinSourcePath: preRenamePin,
      }),
    );
    expect(recoverInterruptedCompaction(preRenameDir)).toBe("rolled-back");
    expect(readCurationLedger(preRenameDir, { segment0000Sha256: baseSha }).ledger.decisions).toHaveLength(2);
    expect(fs.existsSync(preRenameStage)).toBe(false);
    expect(fs.existsSync(join(directory, ".crash-pre-rename.compact.journal.json"))).toBe(false);
    expect(recoverInterruptedCompaction(preRenameDir)).toBe("none");

    // Competing dead-PID reclaimers: if another process already replaced the dead lock with a live lock,
    // stale takeover refuses to unlink the new live owner's lockfile.
    const lockPath = join(directory, ".crash-pre-rename.lock");
    const reclaimPath = `${lockPath}.reclaim`;
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, host: hostname(), token: "dead-2" }));
    writeFileSync(reclaimPath, "held-by-contender");
    expectAppendReason(() => recoverInterruptedCompaction(preRenameDir), "ledger-changed");
    expect(fs.existsSync(lockPath)).toBe(true);
    rmSync(reclaimPath);
    // Replace dead lock with live lock mid-check (simulating contender acquiring between read and reclaim).
    const livePayload = `${JSON.stringify({ pid: process.pid, host: hostname(), token: "live-winner" })}\n`;
    const realOpen = fs.openSync.bind(fs);
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, ...rest) => {
      const fd = realOpen(p, flags, ...(rest as []));
      if (String(p) === reclaimPath) writeFileSync(lockPath, livePayload);
      return fd;
    });
    try {
      expectAppendReason(() => recoverInterruptedCompaction(preRenameDir), "ledger-changed");
      expect(readFileSync(lockPath, "utf8")).toBe(livePayload);
    } finally {
      openSpy.mockRestore();
      rmSync(lockPath, { force: true });
    }

    // Explicit CLI --recover reconciles an interrupted swap before any ledger read.
    renameSync(crashDir, crashBackup);
    writeFileSync(join(directory, ".crash-between-renames.lock"), JSON.stringify({ pid: 999_999_999, host: hostname(), token: "dead-3" }));
    writeFileSync(
      join(directory, ".crash-between-renames.compact.journal.json"),
      JSON.stringify({
        schemaVersion: 1,
        targetAbs: crashDir,
        stageDir: crashStage,
        backupDir: crashBackup,
        prevSha: nextCrashSha,
        nextSha: nextCrashSha,
        pinSourcePath: null,
      }),
    );
    const recoverLines: string[] = [];
    expect(runLedgerAppendCli(["--recover", "--ledger", crashDir], { stdout: { write: (t) => recoverLines.push(t) } })).toBe(0);
    expect(recoverLines.join("")).toContain("rolled-back");
    expect(readCurationLedger(crashDir, { segment0000Sha256: nextCrashSha }).ledger.decisions).toHaveLength(2);

    // CLI refuses --update-pin against a non-canonical copy directory or cross-worktree cwd ledger.
    const copyDir = join(directory, "copy-ledger");
    mkdirSync(copyDir);
    writeFileSync(join(copyDir, "0000.json"), baseSerialized);
    const out = { write: () => true };
    expect(() => runLedgerAppendCli(["--compact", "--write", "--update-pin", "--ledger", copyDir], { stdout: out }))
      .toThrow(/canonical default ledger directory/);
    const fakeCheckout = join(directory, "other-checkout");
    const fakeDefault = join(fakeCheckout, ".github/artifacts/safety-score-missing-data-reviewed-ledger");
    mkdirSync(fakeDefault, { recursive: true });
    writeFileSync(join(fakeDefault, "0000.json"), baseSerialized);
    const prevCwd = process.cwd();
    process.chdir(fakeCheckout);
    try {
      expect(() => runLedgerAppendCli(["--compact", "--write", "--update-pin"], { stdout: out }))
        .toThrow(/canonical default ledger directory/);
      expect(() => runLedgerAppendCli(["--compact", "--write"], { stdout: out }))
        .toThrow(/another checkout's default ledger/);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("supports --compact preview and --write on a single-file ledger", () => {
    const directory = temporaryDirectory();
    const ledgerPath = join(directory, "ledger.json");
    writeFileSync(ledgerPath, serializeCurationLedger(makeLedger([datedDecision(1), datedDecision(2), datedDecision(3)])));
    const output = { lines: [] as string[], write(text: string) { this.lines.push(text); return true; } };
    expect(runLedgerAppendCli(["--compact", "--compacted-at", "2026-12-28", "--ledger", ledgerPath], { stdout: output })).toBe(1);
    expect(readCurationLedger(ledgerPath).ledger.decisions).toHaveLength(3);
    expect(runLedgerAppendCli(["--compact", "--compacted-at", "2026-12-28", "--ledger", ledgerPath, "--write"], { stdout: output })).toBe(1);
    const after = readCurationLedger(ledgerPath).ledger;
    expect(after.decisions).toHaveLength(1);
    expect(after.decisions[0]?.trailingOutcomeCount).toBe(3);
    expect(curationLedgerParkState(after.decisions).get(FIXTURE_GROUP)).toBe("parked");
  });

  it("rejects new ledger rows whose sole evidence is a gitignored agents/ path or non-durable prose", () => {
    const ledger = makeLedger([]);
    const sha = "a".repeat(64);
    for (const badEvidence of [
      ["agents/v9-captures/replay-20261001.json"],
      [`agents/ssc-drain/results/w1-s001/result.md sha256:${sha}`],
      ["free-form note without URL or tracked file"],
      ["captures/lusd-liquity/2026-10-01.json.gz without-sha256"],
      ["http://localhost:3000/local-only"],
      ["http://localhost./sweep"],
      ["https://service.internal./sweep"],
      ["https://printer.local./status"],
      ["https://a..b.example/malformed"],
      ["http://127.0.0.1:8787/local-loopback"],
      ["http://[::1]:8787/local-ipv6"],
      ["http://0.0.0.0/zero"],
      ["https://10.0.0.5/private-lan"],
      ["docs/no-such-file.md"],
      ["docs/../agents/local-note.md"],
      ["shared/data/stablecoins/coins.client.list.generated.json"],
    ]) {
      expectAppendReason(
        () => appendCurationLedgerDecisions({ ledger, decisions: [fixtureDecision({ evidence: badEvidence })] }),
        "evidence-not-durable",
      );
    }
    // Unpark evidence must also reject nonexistent, gitignored, traversal, and dotted loopback/private URLs.
    const parked = makeLedger([1, 2, 3].map((day) => datedDecision(day)));
    for (const badUnpark of [
      ["agents/local-note.md"],
      ["docs/no-such-file.md"],
      ["shared/data/stablecoins/coins.client.list.generated.json"],
      ["http://127.0.0.1/unpark"],
      ["http://localhost./unpark"],
      ["https://service.internal./unpark"],
    ]) {
      expectAppendReason(
        () => appendCurationLedgerDecisions({
          ledger: parked,
          decisions: [datedDecision(4, { unpark: { rationale: "Local file", evidence: badUnpark } })],
        }),
        "evidence-not-durable",
      );
    }

    // Accepts durable URL, tracked repo path, R2 key + SHA-256, and mixed agents/ + durable evidence.
    for (const [day, goodEvidence] of [
      [1, ["https://issuer.example/reserve-report.pdf"]],
      [2, ["shared/data/stablecoins/domains/reserves/usdc-circle.json"]],
      [3, [`captures/lusd-liquity/2026-10-01.json.gz sha256:${sha}`]],
      [4, ["agents/scratch/notes.md", "https://issuer.example/attestation.html"]],
    ] as const) {
      expect(hasDurableLedgerEvidence(goodEvidence)).toBe(true);
      expect(isAgentsOnlyLedgerEvidence(goodEvidence)).toBe(false);
      expect(
        appendCurationLedgerDecisions({
          ledger,
          decisions: [fixtureDecision({ reviewedAt: `2026-10-0${day}`, evidence: [...goodEvidence] })],
        }).appended,
      ).toHaveLength(1);
    }
  });

  it("exposes historical agents/-only rows as a passive re-verification queue without mutating segment 0000", () => {
    const historicalLedger = makeLedger([
      fixtureDecision({
        claimGroupId: "RESERVE_SLICE:ephemeral",
        reviewedAt: "2026-09-21",
        evidence: ["agents/v9-captures/replay-before.json", "agents/v9-captures/replay-after.json"],
      }),
      fixtureDecision({
        claimGroupId: "RESERVE_SLICE:upgraded",
        reviewedAt: "2026-09-21",
        evidence: ["agents/v9-captures/old.json"],
      }),
      fixtureDecision({
        claimGroupId: "RESERVE_SLICE:upgraded",
        reviewedAt: "2026-10-01",
        evidence: ["https://issuer.example/durable-proof.pdf"],
      }),
      fixtureDecision({
        claimGroupId: "RESERVE_SLICE:object-only",
        reviewedAt: "2026-09-22",
        evidence: [{ source: "agents/v9-captures/redemption-routes.json", assetId: "object-only" }],
      }),
    ]);
    const queue = listAgentsOnlyEvidenceQueue(historicalLedger.decisions);
    expect(queue.map((entry) => [entry.claimGroupId, entry.agentsPaths])).toEqual([
      ["RESERVE_SLICE:ephemeral", ["agents/v9-captures/replay-after.json", "agents/v9-captures/replay-before.json"]],
      ["RESERVE_SLICE:object-only", ["agents/v9-captures/redemption-routes.json"]],
    ]);

    // Passive queue against the committed immutable 0000.json ledger is deterministic
    // and agrees between library and CLI without coupling to future unrelated doc renames.
    const committed = readCurationLedger();
    const committedQueue = listAgentsOnlyEvidenceQueue(committed.ledger.decisions);
    expect(committedQueue.length).toBeGreaterThanOrEqual(500);
    expect(committedQueue.every((entry) => entry.agentsPaths.length > 0)).toBe(true);
    // Fixed trackedFiles set pins exact deterministic classification independent of live tree changes.
    expect(listAgentsOnlyEvidenceQueue(historicalLedger.decisions, { trackedFiles: new Set() })).toHaveLength(2);
    const out: string[] = [];
    const count = runLedgerAppendCli(["--ephemeral-evidence-queue", "--json"], {
      stdout: { write: (text) => out.push(text) },
    });
    expect(count).toBe(committedQueue.length);
    const parsed = JSON.parse(out.join("")) as { count: number; entries: unknown[] };
    expect(parsed.count).toBe(committedQueue.length);
    expect(parsed.entries).toHaveLength(committedQueue.length);
  });

  it("computes curationLedgerParkState in one O(N) pass matching naive semantics across the committed ledger", () => {
    const committed = readCurationLedger().ledger.decisions;
    const fast = curationLedgerParkState(committed);
    const latest = indexLatestCurationDecisions(committed);
    expect(fast.size).toBe(latest.size);
    // Cross-check against mixed edge cases: ties, backdated rows, compacted weights, unpark.
    const mixed = makeLedger([
      datedDecision(5, { claimGroupId: "RESERVE_SLICE:a", decision: "promote", sentinels: [] }),
      datedDecision(1, { claimGroupId: "RESERVE_SLICE:a", decision: "defer" }),
      datedDecision(2, { claimGroupId: "RESERVE_SLICE:a", decision: "defer" }),
      datedDecision(3, { claimGroupId: "RESERVE_SLICE:a", decision: "defer" }),
      datedDecision(1, { claimGroupId: "RESERVE_SLICE:b", decision: "defer", trailingOutcomeCount: 2 }),
      datedDecision(2, { claimGroupId: "RESERVE_SLICE:b", decision: "defer" }),
      datedDecision(1, { claimGroupId: "RESERVE_SLICE:c", decision: "defer", trailingOutcomeCount: 3 }),
      datedDecision(2, {
        claimGroupId: "RESERVE_SLICE:c",
        decision: "defer",
        unpark: { rationale: "Fresh", evidence: ["https://issuer.example/new"] },
      }),
    ]).decisions;
    expect(Object.fromEntries(curationLedgerParkState(mixed))).toEqual({
      "RESERVE_SLICE:a": "active",
      "RESERVE_SLICE:b": "parked",
      "RESERVE_SLICE:c": "active",
    });
  });
});
