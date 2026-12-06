import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CRON_JOB_DEFINITIONS, CRON_CONNECTION_BUDGET_ENTRIES } from "../../shared/lib/cron-jobs";
import { CONDITIONALLY_ADMITTED_SCHEDULED_TASKS, SCHEDULED_SLOT_PLANS, SHARED_SCHEDULED_JOB_IDENTITIES } from "../../shared/lib/scheduled-runner-registry";
import {
  buildNightWatchCoverage, collectD1Snapshot, createNightWatchCollectionIdentity as makeIdentity,
  loadNightWatchCheckpoint as loadCp, parseArgs, persistNightWatchCheckpoint as persistCp,
  renderNightWatchMarkdown as renderMd, runCli,
} from "../maintenance/night-watch-worker.mjs";
import { collectWorkerCronSnapshot } from "../maintenance/watch-worker-cron.mjs";

vi.mock("../maintenance/watch-worker-cron.mjs", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  collectWorkerCronSnapshot: vi.fn().mockRejectedValue(new Error("Unexpected D1 collection in offline resume test")),
}));

const generatedAt = "2026-06-24T10:00:00.000Z";
const tempDirs: string[] = [];
const mkTmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
const fakeOut = () => ({ write: vi.fn(() => true) }) as unknown as typeof process.stdout;

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  for (const p of tempDirs.splice(0)) rmSync(p, { recursive: true, force: true });
});

const scheduleMatrix = () => ({
  cronJobs: [
    { job: "sync-stablecoins", label: "Sync stablecoins", scheduleKey: "quarterHourly", intervalSec: 900, maxConnections: 2 },
    { job: "data-invariant-canary", label: "Data invariant canary", scheduleKey: "statusSelfCheckOffset", intervalSec: 900, maxConnections: 0 },
  ],
  budgetEntries: [{ job: "sync-stablecoins", scheduleKey: "quarterHourly", maxConnections: 2 }, { job: "digest-trigger-poll", scheduleKey: "digestTriggerPoll", maxConnections: 1 }],
  slotPlans: {
    quarterHourly: { scheduleKey: "quarterHourly", schedule: "*/15 * * * *", jobChains: [["sync-stablecoins"]] },
    statusSelfCheckOffset: { scheduleKey: "statusSelfCheckOffset", schedule: "9,24,39,54 * * * *", jobChains: [["data-invariant-canary"]] },
    digestTriggerPoll: { scheduleKey: "digestTriggerPoll", schedule: "*/5 * * * *", jobChains: [["daily-digest"]], budgetOnlyJobs: ["digest-trigger-poll"] },
  },
});

const unobservedPathCoverage = (scheduleKey: string, job: string) => buildNightWatchCoverage(
  { cronJobs: [{ job, scheduleKey }], budgetEntries: [], slotPlans: { [scheduleKey]: { scheduleKey, schedule: "*/15 * * * *", jobChains: [[job]] } } },
  [{ mode: "d1" }], { start: generatedAt, end: "2026-06-24T10:15:00.000Z" },
);

const evidence = () => ({
  generatedAt,
  options: parseArgs(["--start", generatedAt, "--end", "2026-06-24T14:00:00.000Z", "--include-status", "--include-d1"], new Date(generatedAt)),
  scheduleMatrix: scheduleMatrix(),
  snapshots: [{
    collectedAt: "2026-06-24T10:15:00.000Z", mode: "d1",
    probes: {
      health: { status: 200, ok: true, payload: { status: "healthy" } },
      status: {
        status: 200, ok: true,
        payload: {
          overallStatus: "degraded", crons: { "data-invariant-canary": { runs: [{ status: "ok", startedAt: 1_782_296_900 }] } },
          canaries: { errorCount: 1, degradedCount: 0, checks: { "dews-latest-signal": { checkId: "dews-latest-signal", status: "error" } } },
        },
      },
    },
    recentRuns: [{ job: "sync-stablecoins", status: "ok", started_at: 1_782_296_800 }],
    slots: [{ slot_key: "quarterHourly", state: "completed", updated_at: 1_782_296_850 }],
    leases: [], progress: [],
  }],
});
type TestEvidence = Omit<ReturnType<typeof evidence>, "snapshots"> & { snapshots: Array<Record<string, unknown>> };

describe("night-watch-worker", () => {
  it("preserves option defaults and maps strict equals-form evidence options", () => {
    const now = new Date(generatedAt);
    expect(parseArgs([], now)).toMatchObject({ cycles: 1, start: generatedAt, end: "2026-06-24T14:00:00.000Z", intervalMinutes: 15, resume: true, remote: true, includeStatus: false });
    expect(parseArgs(["--cycles=2", "--interval-minutes=30", "--include-status-history", "--no-resume", "--local", "--dry-run", "--sample-limit=10"], now))
      .toMatchObject({ cycles: 2, end: "2026-06-24T18:00:00.000Z", intervalMinutes: 30, includeStatus: true, includeStatusHistory: true, resume: false, remote: false, dryRun: true, sampleLimit: 10 });
  });

  it.each([["--unknown"], ["--output"], ["--cycles=1", "--cycles=2"], ["extra"], ["--cycles=3"], ["--interval-minutes=2x"], ["--start=invalid"], ["--start", generatedAt, "--end", generatedAt]])(
    "rejects invalid night-watch usage %j",
    (...argv) => { expect(() => parseArgs(argv, new Date(generatedAt))).toThrow(expect.objectContaining({ exitCode: 2 })); },
  );

  it.each(CONDITIONALLY_ADMITTED_SCHEDULED_TASKS)("does not grade unadmitted conditional path $scheduleKey:$job as missing", ({ scheduleKey, job }) => {
    const cov = unobservedPathCoverage(scheduleKey, job);
    expect(cov.jobPaths).toEqual([expect.objectContaining({ pathKey: `${scheduleKey}:${job}`, expectedDue: 0, observedSlots: 0, evidenceGrade: "not-due", notes: "conditional path; no invocation expected without admission evidence" })]);
    expect(cov.jobs).toEqual([expect.objectContaining({ job, expectedDue: 0, evidenceGrade: "not-due", notes: "" })]);
  });

  it.each([
    { scheduleKey: "quarterHourly", job: "sync-stablecoins" }, { scheduleKey: "daily0800Utc", job: "snapshot-psi" },
    { scheduleKey: "daily0800Utc", job: "snapshot-public-dataset" }, { scheduleKey: "fourHourlyYieldSupplemental", job: "sync-yield-supplemental" },
    { scheduleKey: "daily0800Utc", job: "fetch-tbill-rate" }, { scheduleKey: "daily0805Utc", job: "daily-digest" }, { scheduleKey: "daily0810Utc", job: "weekly-recap" },
  ])("still grades unobserved unconditional path $scheduleKey:$job as missing", ({ scheduleKey, job }) => {
    const cov = unobservedPathCoverage(scheduleKey, job);
    expect(cov.jobPaths).toEqual([expect.objectContaining({ pathKey: `${scheduleKey}:${job}`, expectedDue: 2, observedSlots: 0, evidenceGrade: "code-only", notes: "missing 2 of 2 due execution(s)" })]);
    expect(cov.jobs).toEqual([expect.objectContaining({ job, expectedDue: 2, evidenceGrade: "code-only", notes: "missing 2 of 2 due execution(s)" })]);
  });

  it("does not count stale latest rows as in-window coverage", () => {
    const ev = evidence();
    const snap = ev.snapshots[0]! as Omit<(typeof ev.snapshots)[number], "recentRuns"> & { recentRuns: Array<{ job: string; status: string; started_at: number; slot_started_at: number }> };
    snap.recentRuns = [{ job: "sync-stablecoins", status: "ok", started_at: 1_782_210_000, slot_started_at: 1_782_210_000 }];
    snap.probes.status.payload.crons["data-invariant-canary"].runs[0]!.startedAt = 1_782_210_000;
    const cov = buildNightWatchCoverage(ev.scheduleMatrix, ev.snapshots, ev.options) as { jobs: Array<{ job: string; observed: boolean; observedSlots: number; evidenceGrade: string }> };
    expect(cov.jobs.find((j) => j.job === "sync-stablecoins")).toMatchObject({ observed: false, observedSlots: 0, evidenceGrade: "code-only" });
    expect(cov.jobs.find((j) => j.job === "data-invariant-canary")).toMatchObject({ observed: false, evidenceGrade: "code-only" });
  });

  it.each(["quarterHourly", null, "wrong-schedule"])("attributes coincident supply rows only to their explicit schedule %s", (scheduleKey) => {
    const window = { start: "2026-06-24T08:00:00.000Z", end: "2026-06-24T08:01:00.000Z" }, slot = Date.parse(window.start) / 1000;
    const row = { job: "snapshot-supply", status: "error", schedule_key: scheduleKey, slot_started_at: slot, started_at: slot };
    const matrix = { cronJobs: CRON_JOB_DEFINITIONS, budgetEntries: CRON_CONNECTION_BUDGET_ENTRIES, slotPlans: SCHEDULED_SLOT_PLANS, sharedJobPaths: SHARED_SCHEDULED_JOB_IDENTITIES };
    const snapshots = [{ mode: "d1", recentRuns: [row], probes: { status: { payload: { crons: { "snapshot-supply": { runs: [{ startedAt: slot, status: "error" }] } } } } } }];
    const cov = buildNightWatchCoverage(matrix, snapshots, window);
    expect(cov.jobPaths.find((p: { pathKey: string }) => p.pathKey === "daily0800Utc:snapshot-supply")).toMatchObject({ expectedDue: 1, observedSlots: 0, evidenceGrade: "code-only", observed: false });
    expect(cov.jobPaths.find((p: { pathKey: string }) => p.pathKey === "quarterHourly:snapshot-supply"))
      .toMatchObject(scheduleKey === "quarterHourly" ? { observedSlots: 1, evidenceGrade: "confirmed", observed: true } : { observedSlots: 0, evidenceGrade: "code-only", observed: false });
    expect(cov.unattributedRuns).toEqual(scheduleKey === "quarterHourly" ? [] : [row]);
    const md = renderMd({ ...evidence(), options: { ...evidence().options, ...window }, scheduleMatrix: matrix, snapshots });
    expect(md).toContain("| error | 1 |");
    expect(md).toContain("| snapshot-supply | daily0800Utc | 1/0 | code-only |");
  });

  it("atomically checkpoints redacted samples and resumes only matching collection identity", () => {
    const dir = mkTmp("pharos-night-watch-checkpoint-"), cpPath = join(dir, "samples.jsonl"), opts = evidence().options, id = makeIdentity(opts);
    persistCp(cpPath, [{ version: 2, collectionIdentity: id, targetAt: generatedAt, snapshot: { collectedAt: generatedAt, apiKey: "private", recentRuns: [] } }]);
    const text = readFileSync(cpPath, "utf8");
    expect(text).not.toContain("private");
    expect([text, readdirSync(dir), loadCp(cpPath, opts).length, loadCp(cpPath, { ...opts, apiUrl: `${opts.apiUrl}/`, adminApiUrl: `${opts.adminApiUrl}/`, outputPath: "different-report.md", cfAccessClientSecret: "different-credential" }).length])
      .toEqual([expect.stringContaining("[redacted]"), ["samples.jsonl"], 1, 1]);
    for (const m of [
      { database: "other-db" }, { remote: false }, { apiUrl: "https://other.example" }, { adminApiUrl: "https://other-admin.example" },
      { includeD1: false }, { includeStatus: false }, { includeStatusHistory: true }, { includeWorkerTail: true }, { intervalMinutes: 30 },
      { start: "2026-06-25T10:00:00.000Z" }, { end: "2026-06-24T18:00:00.000Z" }, { cycles: 2 }, { sampleLimit: 1 }, { metadataBytes: 1 },
    ]) expect(() => loadCp(cpPath, { ...opts, ...m })).toThrow("identity mismatch");
    expect(readFileSync(cpPath, "utf8")).toBe(text);
    expect(makeIdentity({ ...opts, apiUrl: "https://user:private@api.pharos.watch/path?secret=private", cfAccessClientSecret: "private" })).toEqual(id);
  });

  it.each([true, false])("retains legacy and mixed-scope checkpoints without collecting (resume=%s)", async (resume) => {
    const cpPath = join(mkTmp("pharos-night-watch-legacy-"), "samples.jsonl"), opts = evidence().options;
    const rec = { version: 2, collectionIdentity: makeIdentity(opts), targetAt: generatedAt, snapshot: { mode: "d1", recentRuns: [{ status: "ok" }] } };
    for (const recs of [
      [{ version: 1, windowStart: opts.start, windowEnd: opts.end, snapshot: rec.snapshot }],
      [{ ...rec, collectionIdentity: undefined }],
      [{ ...rec, collectionIdentity: { ...rec.collectionIdentity, remote: false } }],
      [rec, { ...rec, collectionIdentity: { ...rec.collectionIdentity, remote: false } }],
    ]) {
      const orig = recs.map((e) => JSON.stringify(e)).join("\n");
      writeFileSync(cpPath, orig);
      await expect(runCli(["--start", opts.start, "--end", opts.end, "--include-status", "--include-d1", "--checkpoint-jsonl", cpPath, ...(resume ? [] : ["--no-resume"])], fakeOut())).rejects.toThrow("identity mismatch");
      expect(readFileSync(cpPath, "utf8")).toBe(orig);
    }
    expect(collectWorkerCronSnapshot).not.toHaveBeenCalled();
  });

  it("resumes completed matching local D1 targets without remote collection", async () => {
    const dir = mkTmp("pharos-night-watch-resume-"), cpPath = join(dir, "samples.jsonl"), reportPath = join(dir, "report.md"), evPath = join(dir, "evidence.json");
    const argv = ["--start", generatedAt, "--end", "2026-06-24T10:15:00.000Z", "--local", "--include-d1", "--checkpoint-jsonl", cpPath, "--output", reportPath, "--evidence-json", evPath];
    const opts = parseArgs(argv), id = makeIdentity(opts);
    persistCp(cpPath, [opts.start, opts.end].map((targetAt) => ({ version: 2, collectionIdentity: id, targetAt, snapshot: { mode: "d1", collectedAt: targetAt, recentRuns: [] } })));
    await expect(runCli(argv, fakeOut())).resolves.toBe(0);
    const written = JSON.parse(readFileSync(evPath, "utf8"));
    expect([written.snapshots.length, written.collectionIdentity, readFileSync(reportPath, "utf8")]).toEqual([2, id, expect.stringContaining("D1 local")]);
    expect(written.options).toMatchObject({ includeD1: true, remote: false });
    expect(collectWorkerCronSnapshot).not.toHaveBeenCalled();
  });

  it.each([["--start", generatedAt], ["--end", "2026-06-24T11:00:00Z"], ["--include-d1"], ["--local"]])("rejects fixture collection/window overrides %j", (...flags) => {
    expect(() => parseArgs(["--fixture", "saved.json", ...flags])).toThrow("preserves collection scope and window");
  });

  it("keeps completed capacity findings visible even when metadata previews are truncated", () => {
    const ev = evidence();
    Object.assign(ev.snapshots[0]!.recentRuns[0]!, { job: "cron-sentinel-daily", quality: JSON.stringify({ sources: { "mint-burn-growth-watchdog": { reason: "row-count-threshold" } } }), metadata_preview: '{"truncated":' });
    const md = renderMd(ev);
    expect(md).toContain("cron runs reported quality warnings");
    expect(md).toContain("mint-burn-growth-watchdog:row-count-threshold");
  });

  it("renders D1 child watcher failures as access gaps", () => {
    const ev = evidence() as TestEvidence;
    ev.snapshots.push({ collectedAt: "2026-06-24T10:30:00.000Z", mode: "d1-error", error: "wrangler auth failed", probes: {}, recentRuns: [], slots: [], leases: [], progress: [] });
    expect(renderMd(ev)).toContain("D1 snapshot failed (wrangler auth failed)");
  });

  it("consumes the single-watch collector directly for D1 samples", async () => {
    const args = parseArgs(["--start", generatedAt, "--include-d1", "--include-status-history", "--local", "--cf-access-client-secret", "secret"], new Date(generatedAt));
    type SnapshotCollector = NonNullable<Parameters<typeof collectD1Snapshot>[2]>;
    const mock = vi.fn(async (opts: Parameters<SnapshotCollector>[0]) => ({ generatedAt, scope: opts.remote ? "remote" : "local", probes: { statusHistory: { status: 200 } }, recentRuns: [], slots: [], leases: [], progress: [] }) as unknown as Awaited<ReturnType<SnapshotCollector>>);
    const snap = await collectD1Snapshot(args, 16, mock as unknown as SnapshotCollector);
    expect(mock).toHaveBeenCalledOnce();
    expect(mock.mock.calls[0]![0]).toMatchObject({ sinceMinutes: 16, limit: 120, remote: false, includeStatus: true, includeStatusHistory: true, cfAccessClientSecret: "secret" });
    expect(snap).toMatchObject({ mode: "d1", scope: "local" });
    expect(await collectD1Snapshot(args, 16, async () => { throw new Error("authentication failed for secret"); })).toMatchObject({ mode: "d1-error", error: "authentication failed for [redacted]" });
  });

  it("renders optional artifact gaps separately from access gaps", () => {
    const ev = evidence() as TestEvidence;
    ev.snapshots[0]!["artifactGaps"] = [{ artifact: "surfacePublicationGenerations", table: "surface_publication_generations", code: "missing_table", severity: "info", optional: true, message: "Optional D1 artifact table surface_publication_generations is not present." }];
    const md = renderMd(ev);
    expect(md).toContain("## Artifact Gaps");
    expect(md).toContain("surfacePublicationGenerations optional artifact gap");
    expect(md).not.toContain("surfacePublicationGenerations unavailable");
  });

  it("renders dependency root-cause group keys from status payloads", () => {
    const ev = evidence() as TestEvidence;
    const status = (ev.snapshots[0] as { probes?: { status?: { payload?: Record<string, unknown> } } }).probes?.status;
    if (!status) throw new Error("fixture status probe is missing");
    status.payload = { ...(status.payload ?? {}), dependencyHealth: { rootCauseGroups: [{ rootDependencyId: "dex-liquidity", rootStatus: "degraded" }] } };
    const md = renderMd(ev);
    expect(md).toContain("dependency root-cause group");
    expect(md).toContain("dex-liquidity: degraded");
  });

  it("preserves historical fixture scope, window, counts and findings across delayed rendering", async () => {
    const dir = mkTmp("pharos-night-watch-fixture-");
    const fixturePath = relative(process.cwd(), join(dir, "fixture.json")), reportPath = relative(process.cwd(), join(dir, "fixture-report.md")), evPath = relative(process.cwd(), join(dir, "fixture-evidence.json"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
    const fx = evidence();
    fx.options.remote = false;
    fx.snapshots[0]!.recentRuns[0]!.status = "error";
    fx.snapshots[0]!.recentRuns[0]!.started_at = Date.parse(generatedAt) / 1000 + 60;
    const id = makeIdentity(fx.options);
    writeFileSync(resolve(process.cwd(), fixturePath), JSON.stringify({ ...fx, collectionIdentity: id }), "utf8");

    await expect(runCli(["--fixture", fixturePath, "--output", reportPath, "--evidence-json", evPath, "--cf-access-client-id", "client", "--cf-access-client-secret", "secret"], fakeOut())).resolves.toBe(0);
    const written = JSON.parse(readFileSync(resolve(process.cwd(), evPath), "utf8"));
    expect([written.options.evidenceJsonPath, written.options.cfAccessClientId, written.options.cfAccessClientSecret, written.collectionIdentity, written.analysis.runEvidence.counts.error])
      .toEqual([evPath, "[redacted]", "[redacted]", id, 1]);
    expect(written.options).toMatchObject({ start: fx.options.start, end: fx.options.end, includeD1: true, remote: false, database: fx.options.database, includeStatus: true });
    expect(written.analysis.findings).toContainEqual(expect.objectContaining({ title: "1 non-ok cron run rows in collected window" }));

    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    await runCli(["--fixture", fixturePath, "--output", reportPath, "--evidence-json", evPath], fakeOut());
    const delayed = JSON.parse(readFileSync(resolve(process.cwd(), evPath), "utf8"));
    expect(delayed.options).toMatchObject({ start: fx.options.start, end: fx.options.end, includeD1: true, remote: false });
    expect([delayed.collectionIdentity, delayed.analysis.runEvidence, delayed.analysis.findings]).toEqual([id, written.analysis.runEvidence, written.analysis.findings]);
    const report = readFileSync(resolve(process.cwd(), reportPath), "utf8");
    for (const frag of [`${fx.options.start} to ${fx.options.end}`, "D1 local", "Canaries report 1 errors"]) expect(report).toContain(frag);
  });
});
