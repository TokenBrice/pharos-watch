import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CURATION_LEDGER_DECISION_FIELDS,
  CURATION_LEDGER_PATH,
  LedgerAppendError,
  appendCurationLedgerDecisions,
  assertCurationLedgerAppendOnly,
  curationLedgerParkState,
  indexLatestCurationDecisions,
  parseCurationLedger,
  readCurationLedger,
  runLedgerAppendCli,
  serializeCurationLedger,
  serializeCurationLedgerSegment,
  sha256Hex,
  writeCurationLedger,
  type CurationLedger,
  type LedgerAppendFailureReason,
} from "../ledger-append";

const fault = vi.hoisted(() => ({ armed: false, afterStage: null as ((p: string) => void) | null, exdevOnce: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const writeFileSync: typeof fs.writeFileSync = (path, data, options) => {
    if (fault.armed) {
      fault.armed = false;
      fs.writeFileSync(path, String(data).slice(0, 8), options);
      throw Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
    }
    const res = fs.writeFileSync(path, data, options);
    const hook = fault.afterStage;
    if (hook) { fault.afterStage = null; hook(String(path)); }
    return res;
  };
  const linkSync: typeof fs.linkSync = (src, dst) => {
    if (fault.exdevOnce) { fault.exdevOnce = false; throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }); }
    return fs.linkSync(src, dst);
  };
  return { ...fs, linkSync, writeFileSync };
});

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
    evidence: ["fixture source"],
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
  return fixtureDecision({ reviewedAt: `2026-10-0${day}`, evidence: [`source ${day}`], ...overrides });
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

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pharos-ledger-append-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("curation ledger append", () => {
  it("appends a decision after the existing history without changing it", () => {
    const previous = fixtureDecision();
    const ledger = makeLedger([previous]);
    const promote = fixtureDecision({
      decision: "promote",
      reviewedAt: "2026-10-02",
      evidence: ["registry replay 2026-10-02"],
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
    const newDecision = fixtureDecision({ reviewedAt: "2026-10-03", evidence: ["new source"] });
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
    expect(append({ unpark: { rationale: "New issuer disclosure", evidence: ["issuer filing 2026-10-03"] } })).toHaveLength(1);
    expect(append({ decision: "promote", factsClosed: 1 })).toHaveLength(1);
    // Unpark evidence the group already cited is not new evidence.
    expectAppendReason(() => append({ unpark: { rationale: "Repeat", evidence: ["source 1"] } }), "unpark-evidence-not-new");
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
    fault.armed = true;
    expect(write).toThrow("EFBIG");
    expect(readdirSync(dir)).toEqual(["0000.json"]);
    fault.afterStage = (p) => { expect(dirname(p)).toBe(dirname(dir)); expect(readCurationLedger(dir, options).ledger.decisions).toHaveLength(1); };
    write();
    expect(readCurationLedger(dir, options).ledger.decisions).toHaveLength(2);
    // Same-device bind mount (EXDEV on link): retries staged inside dir under strict UUID temp name.
    const mountDir = join(temporaryDirectory(), "bind-mount");
    mkdirSync(mountDir);
    writeFileSync(join(mountDir, "0000.json"), bytes);
    fault.exdevOnce = true;
    fault.afterStage = () => {
      fault.afterStage = (p) => { expect(dirname(p)).toBe(mountDir); expect(readCurationLedger(mountDir, options).ledger.decisions).toHaveLength(1); };
    };
    writeCurationLedger({ ...options, path: mountDir, ledger, expectedSha256: read.sha256 });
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
      datedDecision(3, { unpark: { rationale: "Fresh evidence", evidence: ["filing 2026-10-03"] } }),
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

  it("keeps the #945 syrupusdt X Layer defer free of closed task ids, dead citations and unconfirmed owners", () => {
    const { decisions } = readCurationLedger(resolve(import.meta.dirname, "../../..", CURATION_LEDGER_PATH)).ledger;
    // Select the 2026-11-20 defer itself, not the group's latest decision: a valid
    // later promotion must leave this historical entry's assertions untouched.
    const defer = decisions.find(({ claimGroupId, reviewedAt, decision }) =>
      claimGroupId === "DEPLOYMENT_CONTROLS:syrupusdt-maple" && reviewedAt === "2026-11-20" && decision === "defer");
    expect(defer).toMatchObject({ taskIds: [] });
    const trigger = defer?.nextReviewTrigger;
    for (const text of ["Manual completion", "2026-11-26T16:54:13Z"]) expect(trigger).toContain(text);
    // The ledger designates the owner but never self-certifies it ("confirmed
    // 2026-11-20" passed with all four live #945 comments acknowledging no owner):
    // the acknowledgment is the lead's comment, which every existing comment
    // (latest 2026-10-28, re-checked 2026-11-20) still lacks.
    for (const text of [
      "Owner: the 2026-11-24 weekly curation-expiry sweep operator lane",
      "designated 2026-11-20",
      "acknowledges this owner",
      "none of the four existing comments",
    ]) expect(trigger).toContain(text);
    for (const text of ["confirmed 2026-11-20", "assignment pending"]) expect(trigger).not.toContain(text);
    // The posted #945 comment carries the assignment and the dated sDOLA/srUSD
    // waits; the trigger stays their durable carrier until the comment lands.
    expect(trigger).toContain("dated sDOLA and srUSD issuer waits");
    // Each of the three checks ends its own clause with a dated recheck: the
    // lapse operator must not depend on one entry-level trailing date.
    const recheck = "recheck 2026-11-26T16:54:13Z lapse, then each weekly sweep until closed";
    for (const text of [`emitted sentinel (${recheck})`, `not an event of TokenPool); ${recheck}`, `0x3b59f232 filter was void); ${recheck}`]) {
      expect(trigger).toContain(text);
    }
    // The waits' checks ride this entry too (the sDOLA group is churn-parked and
    // scratch is not durable): the lapse operator must find them here until posted.
    for (const text of [
      "ChainAdded/ChainRemoved/RemotePoolAdded/RemotePoolRemoved",
      "mill 396",
      "0xee94a30e topic filter was void",
    ]) expect(trigger).toContain(text);
    // Full topic hash: a corrupted suffix passes a prefix assertion while the
    // filtered scan silently comes back empty and misses real history.
    for (const text of [
      "PeerSet(uint32,bytes32) topic0 0x238399d427b947898edb290f5ff0f9109849b1c3ba196a42e35f00c50a54b98b",
      "0x316cd39632cac4f4cdfc21757c4500fe12f64514",
      "0x5475611dffb8ef4d697ae39df9395513b6e947d7",
    ]) expect(trigger).toContain(text);
    // Each scan's own clause starts at the 2026-10-27 prior-review clock: a global
    // occurrence count passes when the sDOLA clause carries both dates and the
    // srUSD scan starts after the review window.
    for (const scan of ["ChainAdded/ChainRemoved/RemotePoolAdded/RemotePoolRemoved", "0x5475611dffb8ef4d697ae39df9395513b6e947d7"]) {
      expect(trigger).toContain(`${scan} since 2026-10-27T16:54:13Z`);
    }
    // sDOLA reconciles pinned token/pool identity before scanning, and the scan
    // covers every reconciled pair: listing both Arbitrum pools as evidence is not
    // scanning them — a census-pools-only trigger skips the directory pool's events.
    for (const text of [
      "pinned token/pool identity reconciliation",
      "on every further pair the reconciliation surfaces, never census pools alone",
      "scan both pools where they disagree",
      "0xe24c58d2e4dfd043766c0fcb6895f0dc46e114ff",
      "0xbbc28db61df26b76d5f7d5eed17ed4d6c278460e",
    ]) expect(trigger).toContain(text);
    // The directory delta stays observation-only: a cached five-network response
    // then a fresh three-network one looks identical to real churn, so the trigger
    // keeps the dated three-network read without asserting an intraday change.
    for (const text of [
      "read 2026-11-20, three networks",
      "an earlier same-day read showed five",
      "cached-then-fresh response sequence looks the same",
    ]) expect(trigger).toContain(text);
    expect(trigger).not.toContain("intraday");
    const evidence = (defer?.evidence ?? []).map(String);
    const cites = (text: string) => evidence.some((line) => line.includes(text));
    expect([cites("syrupusd-crosschain.md"), cites("six networks including X Layer")]).toEqual([true, true]);
    for (const text of ["syrupusdt-crosschain.md", "still lists five networks without X Layer", "churns intraday"]) {
      expect(cites(text)).toBe(false);
    }
    // Same pinned-evidence provenance for the X Layer reads: a reviewer replaying
    // the deployment-timing eth_getCode reads must hit the exact blocks that dated
    // the deployment, so both pins carry the keyless URL and full block hashes.
    const xlayerState = evidence.find((line) => line.includes("76367070"));
    for (const text of [
      "https://rpc.xlayer.tech",
      "0x7eca75d94d48354e1bb0be914385d8ee630cc873e8e1ddfd2fb780580fbbccb3",
      "eth_call typeAndVersion()/getSupportedChains()/getToken()",
    ]) expect(xlayerState).toContain(text);
    // The observation window opens at the first successful call (03:53:53Z): the
    // 03:53:45Z batch reverted with no results. The state block's own timestamp
    // is pinned, and totalSupply() is bound to the token — the pool call reverts.
    for (const text of [
      "observedAt 2026-11-20T03:53:53Z–03:54:06Z",
      "block timestamp 2026-11-20T00:55:06Z",
      "eth_call totalSupply() on token 0xd7f1eb70a6a471548a2fab5e0af5eb8cb289d547",
    ]) expect(xlayerState).toContain(text);
    const xlayerTiming = evidence.find((line) => line.includes("Deployment timing"));
    for (const text of [
      "https://rpc.xlayer.tech",
      "eth_getCode",
      "0x0a04a99b49b820e63280f4430a34cce7f74667c8b7dfd1b63d02b9cb136f7f09",
      "0xce30442b40b9881e3842d2a252af1028ecfc066185abcf34faf371594db33332",
    ]) expect(xlayerTiming).toContain(text);
    // Each pin binds its block to its own block timestamp and observation time:
    // a shared "observedAt 03:53" prefix passes when the second time disappears
    // or the state timestamp drifts to an observation time.
    expect(xlayerTiming).toMatch(/block 74351017[^;]*timestamp 2026-10-27T16:54:13Z[^;]*observedAt 2026-11-20T03:53:23Z/);
    expect(xlayerTiming).toMatch(/block 74525375[^;]*timestamp 2026-10-29T17:20:11Z[^;]*observedAt 2026-11-20T03:53:25Z/);
    // Pinned-evidence provenance (docs/process/agent-artifacts.md): the Arbitrum
    // reads cite the keyless endpoint, the pinned block hash and the exact methods,
    // so the next reviewer can reproduce the same pinned state.
    const arbReads = evidence.find((line) => line.includes("Arbitrum pinned reads"));
    for (const text of [
      "https://api-arbitrum-mainnet-archive.n.dwellir.com",
      "0x01bb113328dbf74ee9c81621f859b8d722f15669c9f08456cf195b98ea98d097",
      "eth_call symbol()/totalSupply() + eth_getCode",
    ]) expect(arbReads).toContain(text);
  });
});
