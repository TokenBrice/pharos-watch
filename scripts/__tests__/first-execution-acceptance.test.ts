import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPostDeployCloudflareEvidence, runPostDeployFirstExecutionCheck, changedCronJobs, evaluatePostDeployFirstExecutions as monitor, renderPostDeployFirstExecutionSummary as render } from "../ci/check-post-deploy-first-execution";
import { evaluateFirstExecutionAcceptance as evaluate, runFirstExecutionAcceptanceCli as runCli } from "../lib/first-execution-acceptance.mts";

const notBefore = 1_800_000_000;
const startedAt = notBefore + 10;
const job = "sync-stablecoins";
const workerVersion = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const metadata = { workerVersion, syncStartSec: startedAt, cacheWriteMode: "published" };
const run = { startedAt, durationMs: 1_000, status: "ok", metadata };
const withRun = (attempt: unknown) => ({
  job, workerVersion, notBefore,
  status: { timestamp: notBefore + 100, job, cron: { runs: [attempt] } },
});
const input = withRun(run);
const publication = (updatedAt = startedAt) => ({ _meta: { updatedAt } });

describe("collected execution acceptance", () => {
  it("checks execution and publication", () => {
    expect(evaluate(input)).toEqual({ outcome: "passed", reason: "execution-confirmed" });
    expect(evaluate({ ...input, publishedStablecoins: publication() }))
      .toEqual({ outcome: "passed", reason: "execution-and-publication-confirmed" });
    expect(evaluate({ ...input, job: "other-job" }))
      .toEqual({ outcome: "pending", reason: "run-missing" });
  });

  it("keeps invalid evidence pending", () => {
    const patches = [
      { metadata: null }, { metadata: { workerVersion: "old" } }, { startedAt: notBefore - 1 }, { startedAt: NaN },
      ...[null, -1, Infinity, 999_999].map((durationMs) => ({ durationMs })),
      ...["running", "skipped", "deferred", null].map((status) => ({ status })),
    ];
    for (const attempt of [null, ...patches.map((patch) => ({ ...run, ...patch }))])
      expect(evaluate(withRun(attempt)).outcome).toBe("pending");
    expect(evaluate({ ...input, status: null }).outcome).toBe("pending");
    for (const publishedStablecoins of [undefined, null, {}, publication(startedAt - 1), publication(startedAt + 1)]) {
      expect(evaluate({ ...input, publishedStablecoins, requirePublication: true }).outcome).toBe("pending");
    }
    expect(evaluate({ ...withRun({ ...run, metadata: { workerVersion } }), publishedStablecoins: publication() }).outcome).toBe("pending");
  });

  it.each(["error", "failed", "degraded"])("fails a completed %s run", (status) => {
    expect(evaluate(withRun({ ...run, status })).outcome).toBe("failed");
  });

  it("requires a confirmed cache write", () => {
    for (const patch of [{ cacheWriteMode: undefined }, { cacheWriteMode: "no-write" },
      { cacheWriteMode: "skipped-newer" }, { cacheWriteSucceeded: false }]) {
      const saved = withRun({ ...run, metadata: { ...metadata, ...patch } });
      expect(evaluate({ ...saved, publishedStablecoins: publication() }).reason).toBe("publication-write-unconfirmed");
    }
    for (const fields of [{ cacheWriteSucceeded: true }, { persistenceCompaction: { overBudget: true } }]) {
      expect(evaluate({ ...withRun({ ...run, metadata: { ...metadata, ...fields } }),
        publishedStablecoins: publication() }).outcome).toBe("passed");
    }
  });

  it("rejects malformed acceptance targets", () => {
    for (const notBefore of [0, NaN, Infinity, 1.5]) expect(() => evaluate({ ...input, notBefore })).toThrow();
    expect(() => evaluate({ ...input, workerVersion: "" })).toThrow();
  });

  it("returns CLI exit codes", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/lib/first-execution-acceptance.mts", "--unexpected"]);
    expect(result.status).toBe(2);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.toString()).toBe("Acceptance input is invalid or unreadable. Use --help for required arguments.\n");
    const dir = mkdtempSync(join(tmpdir(), "pharos-acceptance-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const path = join(dir, "status.json");
      const args = ["--status", path, "--job", job, "--worker-version", workerVersion, "--not-before", String(notBefore)];
      writeFileSync(path, JSON.stringify(input.status));
      expect(runCli(args)).toBe(0);
      expect(runCli([...args, "--require-publication"])).toBe(2);
      writeFileSync(path, JSON.stringify(withRun({ ...run, status: "error" }).status));
      expect(runCli(args)).toBe(1);
      expect(() => runCli([...args, "--job", job])).toThrow();
    } finally { log.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("post-deploy first-execution monitor", () => {
  const heavy = workerVersion.replace("aaaa", "ffff");
  const deploy = (id: string, at = notBefore) => ({ id, created_on: new Date(at * 1_000).toISOString(),
    annotations: { "workers/message": "GitHub Actions deploy " + "a".repeat(40) },
    versions: [{ version_id: id, percentage: 100 }] });
  const coins = { job, started_at: startedAt, duration_ms: 1_000, status: "ok", metadata, worker_version: workerVersion };
  const dex = { ...coins, job: "sync-dex-liquidity", metadata: null, worker_version: heavy };
  const v9 = { ...dex, job: "compute-safety-score-v9" };
  const byJob = (...rows: Array<{ job: string; [key: string]: unknown }>) => Object.groupBy(rows, (row) => row.job);
  const deployments = { "stablecoin-api": [deploy(workerVersion)], "stablecoin-heavy": [deploy(heavy)] };
  const nowSec = notBefore + 120;
  const cronRuns = byJob(coins, dex, v9);
  const check = (patch: Partial<Parameters<typeof monitor>[0]> = {}) => {
    const input = { nowSec, lookbackSec: 22_500, deployments, cronRuns, publishedStablecoins: publication(), ...patch };
    const active = (input.deployments as typeof deployments)["stablecoin-api"]?.[0];
    const critical = ["sync-fx-rates", "reserve-recovery", "sync-blacklist", "sync-mint-burn", "sync-yield-data"];
    if (active && input.cronRuns) input.cronRuns = {
      ...Object.fromEntries(critical.map(name => [name, [{ ...coins, job: name, worker_version: active.id, metadata: null,
        started_at: Math.max(Date.parse(active.created_on) / 1000 + 1, input.nowSec - 10) }]])),
      "pharos-reserve-continuation": [], "pharos-v9-continuation": [], ...input.cronRuns,
    };
    return monitor(input);
  };

  it("checks changed jobs, critical producers and both event-driven consumers", () => {
    expect(check({ diffUnavailable: true })).toMatchObject({ status: "unavailable", reason: "deployment-diff-unavailable" });
    expect(changedCronJobs(["worker/src/cron/reserve-adapter-runner.ts"])).toContain("sync-live-reserves");
    expect(changedCronJobs(["worker/src/cron/tbill-sources/publication.ts"])).toContain("fetch-tbill-rate");
    expect(changedCronJobs(["worker/src/lib/tbill-sources/bcb.ts"])).toContain("fetch-tbill-rate");
    expect(changedCronJobs(["worker/src/lib/tbill-sources/benchmark.ts"])).toContain("fetch-tbill-rate");
    const changedFiles = ["worker/src/cron/digest/publish.ts", "worker/src/handlers/scheduled/daily-0800.ts"];
    const changed = check({ changedFiles, cronRuns: { ...cronRuns, "daily-digest": [] } });
    expect(changed.jobs).toEqual(expect.arrayContaining([
      expect.objectContaining({ job: "daily-digest", outcome: "pending" }),
      expect.objectContaining({ job: "fetch-tbill-rate", outcome: "unavailable" }),
      expect.objectContaining({ job: "sync-blacklist", outcome: "passed" }),
      expect.objectContaining({ job: "pharos-reserve-continuation", outcome: "skip" }),
    ]));
    const queue = "pharos-v9-continuation";
    const runs = (row: object) => ({ cronRuns: { ...cronRuns, [queue]: [{ ...v9, job: queue, ...row }] } });
    for (const status of ["error", "degraded"]) expect(check(runs({ delivery_id: "d", status })).status).toBe("failed");
    expect(rollout(() => [], runs({ worker_version: heavy.replace("bbbb", "0002"), started_at: notBefore + 10_795, duration_ms: 9_000 })).jobs)
      .toContainEqual(expect.objectContaining({ outcome: "superseded", reason: "queue-completion-outside-window" }));
    expect(check({ deploySha: "b".repeat(40) }).status).toBe("unavailable");
  });

  it("retains a recurrence marker only after three same-reason failures", () => {
    const rows = [1, 2, 3].map(id => ({ ...dex, id, status: "degraded", degraded_reason: "source-stale" }));
    const summary = (count: number) => render(check({ cronRuns: { ...cronRuns, [dex.job]: rows.slice(0, count) } }), nowSec);
    expect(summary(2)).not.toContain("<!-- recurring:");
    expect(summary(3)).toContain("<!-- recurring: stablecoin-heavy:sync-dex-liquidity:source-stale -->");
    rows[1].status = "ok";
    expect(summary(3)).not.toContain("<!-- recurring:");
  });

  it("clears recurring markers only once the active execution passes or the job is untracked", () => {
    const openIssue = {
      number: 2745,
      body: [
        "<!-- recurring: stablecoin-api:fetch-tbill-rate:cad:boc-corra-failed-retained -->",
        "<!-- recurring: stablecoin-api:reserve-recovery:reserve-config-recovery-deferred -->",
        "<!-- recurring: stablecoin-api:untracked-job:stale -->",
        "<!-- recurring: stablecoin-heavy:pharos-v9-continuation:queue-error -->",
        "<!-- post-deploy-failed-jobs: stablecoin-api:fetch-tbill-rate stablecoin-api:reserve-recovery stablecoin-heavy:sync-dex-liquidity stablecoin-heavy:pharos-v9-continuation -->",
      ].join("\n"),
    };
    const recurringDex = [1, 2, 3].map(id => ({ ...dex, id, status: "degraded", degraded_reason: "source-stale" }));
    const tbillOk = { ...coins, job: "fetch-tbill-rate", metadata: null };
    const cleared = render(check({ openIssue, cronRuns: { ...cronRuns, [dex.job]: recurringDex, "fetch-tbill-rate": [tbillOk] } }), nowSec);
    expect(cleared).toContain("<!-- recurring: stablecoin-heavy:sync-dex-liquidity:source-stale -->");
    expect(cleared).toContain("<!-- recurring: stablecoin-heavy:pharos-v9-continuation:queue-error -->");
    expect(cleared).not.toContain("fetch-tbill-rate:cad:boc-corra-failed-retained");
    expect(cleared).not.toContain("reserve-recovery:reserve-config-recovery-deferred");
    expect(cleared).not.toContain("untracked-job:stale");
    const unreadable = render(check({ openIssue, cronRuns: { ...cronRuns, [dex.job]: recurringDex } }), nowSec);
    expect(unreadable).toContain("<!-- recurring: stablecoin-api:fetch-tbill-rate:cad:boc-corra-failed-retained -->");
    expect(unreadable).toContain("<!-- recurring: stablecoin-heavy:pharos-v9-continuation:queue-error -->");
    expect(unreadable).not.toContain("reserve-recovery:reserve-config-recovery-deferred");
    expect(unreadable).not.toContain("untracked-job:stale");
    const tbill = (row: object) => check({ openIssue, cronRuns: { ...cronRuns, [dex.job]: recurringDex, "fetch-tbill-rate": [{ ...tbillOk, ...row }] } });
    for (const [row, outcome] of [
      [{ worker_version: "previous-version" }, "pending"],
      [{ status: "error" }, "failed"],
    ] as const) {
      const verdict = tbill(row);
      expect(verdict.jobs).toContainEqual(expect.objectContaining({ job: "fetch-tbill-rate", active: true, outcome }));
      expect(render(verdict, nowSec)).toContain("<!-- recurring: stablecoin-api:fetch-tbill-rate:cad:boc-corra-failed-retained -->");
    }
  });

  // An active version past the lookback stays graded until it records a confirmed execution.
  it.each([[4_499, "pending"], [4_500, "failed"], [22_501, "failed"]] as const)("grades missing runs at age %s", (age, status) => {
    expect(check({ nowSec: notBefore + age, cronRuns: byJob(coins, v9, { ...dex, worker_version: workerVersion }) }).status).toBe(status);
  });

  it("grades split first and latest pages beyond one 500-row page", () => {
    const page = (row: object, from: number) => Array.from({ length: 500 }, (_, i) => ({ ...row, started_at: from + i * 60 }));
    const now = startedAt + 100_000;
    const split = (row: object, first = row) => ({ first: page(first, startedAt), latest: page(row, now - 29_940) });
    const pages = { [job]: split(coins), [dex.job]: split(dex), [v9.job]: split(v9) };
    expect(check({ nowSec: now, lookbackSec: 129_600, cronRuns: pages }).status).toBe("passed");
    expect(check({ nowSec: now, lookbackSec: 129_600, cronRuns: { ...pages, [dex.job]: split(dex, { ...dex, worker_version: null }) } }).jobs)
      .toContainEqual(expect.objectContaining({ job: dex.job, outcome: "unavailable", reason: "cron-runs-truncated" }));
    // A confirmed aged version is not re-graded on later failures.
    expect(check({ nowSec: now, cronRuns: { ...pages, [dex.job]: split({ ...dex, status: "error" }, dex) } })).toMatchObject({ status: "skip", jobs: [] });
    // Its qualifying execution may lie between the pages when both hold only neutral rows.
    const neutral = { ...dex, status: "skipped_neutral", metadata: { reason: "liquidity-cadence-reuse" } };
    expect(check({ nowSec: now, cronRuns: { ...pages, [dex.job]: split(neutral) } }).jobs)
      .toEqual([expect.objectContaining({ job: dex.job, outcome: "unavailable", reason: "cron-runs-truncated" })]);
  });

  it("retires an aged version only after a qualifying execution and times recovery from the unconfirmed period", () => {
    const later = notBefore + 3 * 86_400;
    const unwritten = { ...coins, metadata: { ...metadata, cacheWriteSucceeded: false } };
    expect(check({ nowSec: later, cronRuns: byJob(coins, dex, v9) })).toMatchObject({ status: "skip", jobs: [] });
    expect(check({ nowSec: later, cronRuns: byJob(unwritten, dex, v9) }).jobs)
      .toEqual([expect.objectContaining({ job, outcome: "failed", reason: "publication-write-unconfirmed" })]);
    const openIssue = { number: 10, body: "<!-- post-deploy-failed-jobs: stablecoin-api:sync-stablecoins -->" };
    const newer = (at: number) => ({ ...coins, started_at: at, metadata: { ...metadata, syncStartSec: at, cacheWriteMode: "skipped-newer" } });
    const skips = Array.from({ length: 20 }, (_, i) => newer(later - 60 - i * 900));
    expect(check({ nowSec: later, openIssue, cronRuns: byJob(coins, ...skips, dex, v9) }).status).toBe("failed");
    const fresh = { nowSec: later, openIssue, publishedStablecoins: publication(later - 960) };
    expect(check({ ...fresh, cronRuns: byJob({ ...newer(later - 960), metadata: { ...metadata, syncStartSec: later - 960 } },
      newer(later - 60), dex, v9) }).status).toBe("pending");
  });

  it("uses the first eligible execution and the visible generation", () => {
    const skips = [
      { ...coins, status: "skipped_locked" },
      { ...dex, status: "skipped_neutral", metadata: { reason: "liquidity-cadence-reuse" } },
      { ...dex, status: "skipped_neutral", metadata: { reason: "scoring-stage-payload-version-mismatch" } },
      ...["v9-evaluator-changed-recapture-pending", "v9-publication-hourly-already-accepted"].map((reason) =>
        ({ ...v9, status: "skipped_neutral", metadata: { reason } })),
    ].map((row) => ({ ...row, started_at: notBefore + 1 }));
    const next = startedAt + 5;
    const publishedStablecoins = publication(next);
    expect(check({ publishedStablecoins }).status).toBe("pending");
    expect(check({ publishedStablecoins, cronRuns: byJob(...skips, coins, dex, v9,
      { ...coins, started_at: next, metadata: { ...metadata, syncStartSec: next } }) }).status).toBe("passed");
    expect(check({ cronRuns: byJob(coins, dex, v9, { ...skips[1], status: "skipped" }) }).status).toBe("failed");
  });

  it.each([
    ["active", null, "pending"], ["completed", "generation", "passed"], ["completed", null, "failed"],
    ["failed", null, "failed"], ["superseded", null, "failed"],
  ])("requires V9 seed terminal publication for %s / %s", (state, generation, status) => {
    const seed = { ...v9, productive: 0, metadata: { mode: "queue-seed", runId: "seed" }, v9_state: state,
      v9_generation: generation, v9_finished_at: state === "active" ? null : startedAt + 5, v9_worker_version: heavy };
    expect(check({ cronRuns: byJob(coins, dex, seed) }).status).toBe(status);
    expect(check({ cronRuns: byJob(coins, dex, { ...seed, v9_worker_version: workerVersion }) }).status).toBe("pending");
    if (state === "active") {
      expect(check({ nowSec: notBefore + 4_500, cronRuns: byJob(coins, dex, { ...seed, started_at: notBefore + 3_500 }) }).status).toBe("pending");
      expect(check({ nowSec: startedAt + 3_600, cronRuns: byJob(coins, dex, seed) }).status).toBe("failed");
    }
    if (state === "superseded") {
      const rep = heavy.replace("bbbb", "0000");
      const history = { ...deployments, "stablecoin-heavy": [deploy(rep, notBefore + 4_600), deploy(heavy)] };
      const lateSeed = { ...seed, started_at: notBefore + 3_500, v9_finished_at: notBefore + 4_602 };
      const repDex = { ...dex, worker_version: rep, started_at: notBefore + 4_601 };
      expect(check({ nowSec: notBefore + 4_610, deployments: history, cronRuns: byJob(coins, dex, lateSeed, repDex) }).status).toBe("pending");
      const repV9 = { ...v9, worker_version: rep, started_at: notBefore + 4_605 };
      expect(check({ nowSec: notBefore + 4_610, deployments: history, cronRuns: byJob(coins, dex, lateSeed, repDex, repV9) }).status).toBe("passed");
    }
  });

  it("retains failures before and after a success and redacts metadata", () => {
    const error = { ...dex, started_at: startedAt - 1, status: "error", metadata: '{"detail":"private-row"}' };
    const runWith = (row: object) => check({ cronRuns: byJob(coins, dex, v9, { ...error, ...row }) });
    expect(runWith({ worker_version: null }).jobs).toContainEqual(expect.objectContaining({
      outcome: "failed", reason: "unattributed-post-activation-failure",
    }));
    expect(runWith({ worker_version: workerVersion }).status).toBe("passed");
    const body = render(runWith({ started_at: startedAt + 1, status: "degraded" }), nowSec);
    expect(body).toContain("**failed**");
    expect(body).toContain("Due: 2027-01-16");
    expect(body).not.toContain("private-row");
  });

  // Four deployments an hour apart, oldest first; the last one is active and has not run yet.
  const rollout = (rows: (window: number) => object[], patch = {}, worker = "stablecoin-heavy") => {
    const ids = [0, 1, 2, 3].map((i) => heavy.replace("bbbb", `000${i}`));
    const at = (i: number) => notBefore + i * 3_600;
    return check({ nowSec: at(3) + 60, lookbackSec: 129_600, publishedStablecoins: publication(),
      deployments: { ...deployments, [worker]: ids.map((id, i) => deploy(id, at(i))).reverse() },
      cronRuns: { ...byJob(coins, ...ids.flatMap((id, i) => rows(i).map((row, n) =>
        ({ ...dex, worker_version: id, started_at: at(i) + 10 + n, ...row })))), [v9.job]: [] }, ...patch });
  };
  const dexRows = (result: ReturnType<typeof check>, name = dex.job) => result.jobs.filter((entry) => entry.job === name).map((entry) => entry.outcome);

  it("shows a superseded failure for information only", () => {
    const failed = { status: "degraded", degraded_reason: "source-stale" };
    const once = rollout((i) => i === 2 ? [failed] : i === 3 ? [] : [{}]);
    expect(once).toMatchObject({ status: "pending", canCloseIssue: false });
    expect(dexRows(once)).toEqual(["pending", "superseded", "passed", "passed"]);
    expect(render(once, nowSec)).toContain("(degraded_reason: `source-stale`)");
    expect(rollout((i) => i === 3 ? [failed] : [{}]).status).toBe("failed");
    // Missing evidence for a replaced version is information too.
    expect(dexRows(rollout(() => [{}], { cronRuns: { ...cronRuns, [dex.job]: null, [v9.job]: [] } }))).toEqual(["unavailable", "superseded", "superseded", "superseded"]);
  });

  it("never re-files superseded failures, even after three repeats", () => {
    const failed = { status: "degraded", degraded_reason: "source-stale" };
    const openIssue = { number: 1, body: "<!-- post-deploy-failed-jobs: stablecoin-heavy:sync-dex-liquidity -->" };
    const pending = rollout(i => i < 3 ? [failed] : []);
    expect(pending).toMatchObject({ status: "pending", canCloseIssue: false,
      pendingWarning: expect.stringContaining("Repeated superseded failures: stablecoin-heavy:sync-dex-liquidity:source-stale") });
    expect(render(pending, nowSec)).toContain(pending.pendingWarning);
    const waiting = rollout(i => i < 3 ? [failed] : [], { openIssue });
    expect(waiting).toMatchObject({ status: "pending", canCloseIssue: false });
    expect(render(waiting, nowSec)).toContain("retained: sync-dex-liquidity");
    expect(dexRows(rollout((i) => i < 3 ? [failed] : [{}]))).toEqual(["passed", "superseded", "superseded", "superseded"]);
    expect(rollout((i) => i < 3 ? [failed, ...(i === 2 ? [{}] : [])] : []).status).toBe("pending");
    expect(rollout((i) => i < 3 ? [{ ...failed, degraded_reason: `reason-${i}` }] : []).pendingWarning).toBe("First execution pending.");
  });

  it("recovers only reviewed degradations followed by an attributed pass", () => {
    const job = "sync-blacklist", degraded_reason = "blacklist-source-coverage-incomplete";
    const row = { ...coins, job, status: "degraded", degraded_reason };
    const openIssue = { number: 1, body: `<!-- post-deploy-failed-jobs: stablecoin-api:${job} -->` };
    const grade = (patch = {}, last = {}) => check({ openIssue, cronRuns: byJob(coins, dex, v9,
      { ...row, ...patch }, { ...coins, job, started_at: startedAt + 2, ...last }) });
    expect(grade()).toMatchObject({ status: "recovered", canCloseIssue: true });
    expect(grade({}, { worker_version: null, metadata: null }).status).toBe("failed");
    expect(grade({ metadata: { reasons: [degraded_reason, "other"] } }).status).toBe("failed");
  });

  it("recovers non-transient attributed degradations only after 2 consecutive qualifying passes without recurrence, unread gaps, or queue delegation", () => {
    const degradedRow = (id: number, offset: number, reason = "source-stale", patch: object = {}) => ({
      ...dex, id, started_at: startedAt + offset, status: "degraded", degraded_reason: reason, ...patch,
    });
    const okRow = (id: number, offset: number, patch: object = {}) => ({
      ...dex, id, started_at: startedAt + offset, status: "ok", ...patch,
    });
    const openDexIssue = { number: 77, body: "<!-- post-deploy-failed-jobs: stablecoin-heavy:sync-dex-liquidity -->" };

    // 1 qualifying pass after non-transient degraded -> stays failed.
    expect(check({
      openIssue: openDexIssue,
      cronRuns: { ...cronRuns, [dex.job]: [degradedRow(1, 0), okRow(2, 10)] },
    })).toMatchObject({ status: "failed", canCloseIssue: false });

    // 2 consecutive attributed qualifying passes -> recovers and can close open issue.
    const recovered = check({
      openIssue: openDexIssue,
      cronRuns: { ...cronRuns, [dex.job]: [degradedRow(1, 0), okRow(2, 10), okRow(3, 20)] },
    });
    expect(recovered).toMatchObject({ status: "recovered", canCloseIssue: true });
    expect(recovered.jobs).toContainEqual(expect.objectContaining({
      job: dex.job, outcome: "recovered", reason: "subsequent-executions-confirmed", degradedReason: "source-stale",
    }));

    // Flapping degraded -> pass -> degraded -> pass (even followed by 2 trailing passes: FPFPFPFPP and FFPFFPP) -> stays failed.
    expect(check({
      openIssue: openDexIssue,
      cronRuns: { ...cronRuns, [dex.job]: [degradedRow(1, 0), okRow(2, 10), degradedRow(3, 20), okRow(4, 30)] },
    })).toMatchObject({ status: "failed", canCloseIssue: false });
    expect(check({
      openIssue: openDexIssue,
      cronRuns: {
        ...cronRuns,
        [dex.job]: [
          degradedRow(1, 0), okRow(2, 10), degradedRow(3, 20), okRow(4, 30),
          degradedRow(5, 40), okRow(6, 50), degradedRow(7, 60), okRow(8, 70), okRow(9, 80),
        ],
      },
    })).toMatchObject({ status: "failed", canCloseIssue: false });
    expect(check({
      openIssue: openDexIssue,
      cronRuns: {
        ...cronRuns,
        [dex.job]: [
          degradedRow(1, 0), degradedRow(2, 10), okRow(3, 20),
          degradedRow(4, 30), degradedRow(5, 40), okRow(6, 50), okRow(7, 60),
        ],
      },
    })).toMatchObject({ status: "failed", canCloseIssue: false });

    // An excused known-outage / pre-existing degradation between two passes (F -> P -> K -> P) breaks the 2-pass streak.
    expect(check({
      openIssue: openDexIssue,
      knownOutages: [{ worker: "stablecoin-heavy", job: dex.job, reason: "known-upstream", issue: 2353, expiresAt: "2027-01-16" }],
      cronRuns: {
        ...cronRuns,
        [dex.job]: [degradedRow(1, 0, "source-stale"), okRow(2, 10), degradedRow(3, 20, "known-upstream"), okRow(4, 30)],
      },
    })).toMatchObject({ status: "failed", canCloseIssue: false });

    // Recurring reason (3 consecutive identical degradations) followed by 2 passes -> stays failed.
    expect(check({
      openIssue: openDexIssue,
      cronRuns: {
        ...cronRuns,
        [dex.job]: [degradedRow(1, 0), degradedRow(2, 10), degradedRow(3, 20), okRow(4, 30), okRow(5, 40)],
      },
    })).toMatchObject({ status: "failed", canCloseIssue: false });

    // Unread gap between split pages -> stays failed even with 2 trailing passes.
    const filler = Array.from({ length: 499 }, (_, i) => okRow(10 + i, 10 + i));
    const nowLater = startedAt + 100_000;
    const latestPage = Array.from({ length: 500 }, (_, i) => okRow(900 + i, nowLater - startedAt - 500 + i));
    expect(check({
      nowSec: nowLater,
      lookbackSec: 129_600,
      openIssue: openDexIssue,
      cronRuns: {
        ...cronRuns,
        [dex.job]: {
          first: [degradedRow(1, 0), ...filler],
          latest: latestPage,
        },
      },
    })).toMatchObject({ status: "failed", canCloseIssue: false });

    // Hard failure (error) or unattributed degraded followed by 2 passes -> stays failed.
    expect(check({
      openIssue: openDexIssue,
      cronRuns: { ...cronRuns, [dex.job]: [{ ...dex, id: 1, status: "error" }, okRow(2, 10), okRow(3, 20)] },
    })).toMatchObject({ status: "failed", canCloseIssue: false });
    expect(check({
      openIssue: openDexIssue,
      cronRuns: { ...cronRuns, [dex.job]: [degradedRow(1, 0, "source-stale", { worker_version: null }), okRow(2, 10), okRow(3, 20)] },
    })).toMatchObject({ status: "failed", canCloseIssue: false });

    // Queue-delegated child job stays failed even after 2 subsequent passes.
    const queue = { ...coins, job: "pharos-reserve-continuation", delivery_id: "d-1" };
    const child = "sync-live-reserves";
    const childDegraded = {
      ...coins, id: 1, job: child, started_at: startedAt,
      status: "degraded", degraded_reason: "reserve-persist-failed", metadata: { reserveQueue: { deliveryId: "d-1" } },
    };
    const childOk1 = { ...coins, id: 2, job: child, started_at: startedAt + 10, status: "ok", metadata: null };
    const childOk2 = { ...coins, id: 3, job: child, started_at: startedAt + 20, status: "ok", metadata: null };
    const queueVerdict = check({
      cronRuns: {
        ...cronRuns,
        [queue.job]: [{
          ...queue,
          status: "degraded",
          metadata: { jobs: [{ job: child, outcome: "degraded", reason: "reserve-persist-failed" }] },
        }],
        [child]: [childDegraded, childOk1, childOk2],
      },
    });
    expect(queueVerdict.status).toBe("failed");
    expect(queueVerdict.jobs).toContainEqual(expect.objectContaining({ job: child, outcome: "failed" }));

    // A healthy first queue delivery followed by a later degraded delivery enrolls even an untracked child AND blocks 2-pass recovery.
    const laterDelegatedVerdict = check({
      cronRuns: {
        ...cronRuns,
        [queue.job]: [
          { ...queue, id: 1, started_at: startedAt, delivery_id: "d-0", status: "ok", metadata: null },
          {
            ...queue,
            id: 2,
            started_at: startedAt + 5,
            delivery_id: "d-1",
            status: "degraded",
            metadata: { jobs: [{ job: child, outcome: "degraded", reason: "reserve-persist-failed" }] },
          },
        ],
        [child]: [childDegraded, childOk1, childOk2],
      },
    });
    expect(laterDelegatedVerdict).toMatchObject({ status: "failed", canCloseIssue: false });
    expect(laterDelegatedVerdict.jobs).toContainEqual(expect.objectContaining({ job: child, outcome: "failed" }));

    // A superseded version's degraded queue delivery must not block independent 2-pass recovery on a newer active version.
    const oldApiVersion = workerVersion.replace("aaaa", "0000");
    const activeStart = startedAt + 1_000;
    const oldStart = startedAt;
    const scopedDelegationVerdict = check({
      nowSec: activeStart + 60,
      publishedStablecoins: publication(activeStart),
      openIssue: { number: 79, body: `<!-- post-deploy-failed-jobs: stablecoin-api:${child} -->` },
      deployments: {
        ...deployments,
        "stablecoin-api": [deploy(workerVersion, activeStart - 5), deploy(oldApiVersion, oldStart - 5)],
      },
      cronRuns: {
        ...cronRuns,
        [job]: [
          { ...coins, id: 1, started_at: oldStart, worker_version: oldApiVersion, metadata: { ...metadata, workerVersion: oldApiVersion, syncStartSec: oldStart } },
          { ...coins, id: 2, started_at: activeStart, worker_version: workerVersion, metadata: { ...metadata, workerVersion, syncStartSec: activeStart } },
        ],
        [queue.job]: [
          {
            ...queue,
            id: 1,
            started_at: oldStart,
            worker_version: oldApiVersion,
            delivery_id: "d-old",
            status: "degraded",
            metadata: { workerVersion: oldApiVersion, jobs: [{ job: child, outcome: "degraded", reason: "reserve-persist-failed" }] },
          },
        ],
        [child]: [
          { ...coins, id: 1, job: child, started_at: oldStart, worker_version: oldApiVersion, status: "degraded", degraded_reason: "reserve-persist-failed", metadata: { workerVersion: oldApiVersion, reserveQueue: { deliveryId: "d-old" } } },
          { ...coins, id: 2, job: child, started_at: activeStart, worker_version: workerVersion, status: "degraded", degraded_reason: "source-timeout", metadata: null },
          { ...coins, id: 3, job: child, started_at: activeStart + 10, worker_version: workerVersion, status: "ok", metadata: null },
          { ...coins, id: 4, job: child, started_at: activeStart + 20, worker_version: workerVersion, status: "ok", metadata: null },
        ],
      },
    });
    expect(scopedDelegationVerdict).toMatchObject({ status: "recovered", canCloseIssue: true });
    expect(scopedDelegationVerdict.jobs).toContainEqual(expect.objectContaining({
      job: child,
      active: true,
      outcome: "recovered",
      reason: "subsequent-executions-confirmed",
    }));
  });

  it("excuses only a known outage's own reason, until its row expires", () => {
    const degraded_reason = "circuit-open:xsgd", down = { ...dex, status: "degraded", degraded_reason };
    const verdict = (rows: object[], expiresAt = "2027-01-16") => check({
      cronRuns: { ...cronRuns, [dex.job]: rows },
      knownOutages: [{ worker: "stablecoin-heavy", job: dex.job, reason: degraded_reason, issue: 2353, expiresAt }],
    });
    expect(verdict([down])).toMatchObject({ status: "passed", canCloseIssue: false });
    expect(verdict([down]).jobs).toContainEqual(expect.objectContaining({ outcome: "known-outage", reason: "#2353 until 2027-01-16", degradedReason: degraded_reason }));
    expect(dexRows(verdict([down, { ...dex, started_at: startedAt + 1 }]))).toEqual(["passed"]);
    expect(dexRows(verdict([down, { ...down, degraded_reason: "circuit-open:other", started_at: startedAt + 1 }]))).toEqual(["failed"]);
    for (const expiresAt of ["2027-01-15", "soon"]) {
      expect(verdict([{ ...dex }], expiresAt)).toMatchObject({ status: "failed", jobs: expect.arrayContaining([
        expect.objectContaining({ job: dex.job, outcome: "failed", reason: "known-outage-expired" })]) });
    }
  });

  it("grades a queue on delivery and its degraded child on the child's own runs", () => {
    const queue = { ...coins, job: "pharos-reserve-continuation", delivery_id: "d" };
    const child = "sync-live-reserves", degraded_reason = "reserve-persist-failed";
    const jobs = (status: string, metadata: object, evidence = {}) => check({ cronRuns: { ...cronRuns, ...evidence, [queue.job]: [{ ...queue, status, metadata }] } }).jobs
      .filter((entry) => entry.job === queue.job || entry.job === child).map((entry) => [entry.outcome, entry.reason, entry.degradedReason]);
    const degraded = { jobs: [{ job: child, outcome: "degraded", reason: degraded_reason }, { job: "cron-sentinel", outcome: "skipped" }] };
    const delivered = ["passed", "queue-delivery-confirmed", degraded_reason];
    // The child is not tracked otherwise, so the degraded delivery brings its own verdict in.
    const failed = (deliveryId: string) => ({ job: child, metadata: { reserveQueue: { deliveryId } }, status: "degraded", degraded_reason });
    const childRun = (deliveryId: string) => ({ [child]: [{ ...coins, ...failed(deliveryId) }] });
    expect(dexRows(rollout((i) => i < 3 ? [{ job: queue.job, delivery_id: "d", status: "degraded", metadata: degraded }, failed("d")] : [], {}, "stablecoin-api"), child))
      .toEqual(["pending", "superseded", "superseded", "superseded"]);
    expect(jobs("degraded", degraded, childRun("d"))).toEqual([delivered, ["failed", "run-degraded", degraded_reason]]);
    expect(jobs("degraded", degraded, childRun("other"))).toEqual([["failed", "queue-delivery-failed", degraded_reason]]);
    expect(jobs("degraded", degraded)).toEqual([["unavailable", "queue-child-evidence-unavailable", degraded_reason]]);
    expect(jobs("degraded", { jobs: [{ job: "unknown", outcome: "degraded" }] })).toEqual([["failed", "queue-delivery-failed", undefined]]);
    expect(jobs("error", { reason: "reserve-queue-consumer-failed" })).toEqual([["failed", "queue-delivery-failed", "reserve-queue-consumer-failed"]]);
  });

  it("rechecks aged issue scopes, preserves Due, and requires all scoped jobs to recover", () => {
    const later = notBefore + 23_000;
    const ages = { ...deployments, "stablecoin-api": [deploy(workerVersion, later)] };
    const openIssue = { number: 10, body: "Due: 2027-01-01\n" +
      "<!-- post-deploy-failed-jobs: stablecoin-heavy:sync-dex-liquidity -->" };
    const recent = { ...coins, started_at: later, metadata: { ...metadata, syncStartSec: later } };
    const args = { deployments: ages, openIssue, nowSec: later + 30, publishedStablecoins: publication(later) };
    const error = { ...dex, started_at: later, status: "error" };
    const state = (rows: typeof cronRuns) => check({ ...args, cronRuns: rows });
    expect(state({ ...byJob(recent), [dex.job]: [], [v9.job]: [] }).canCloseIssue).toBe(false);
    const failure = state(byJob(recent, error, { ...v9, started_at: later }));
    expect(failure.status).toBe("failed");
    expect(render(failure, later)).toContain(openIssue.body.split("\n")[0]);
    expect(render(failure, later)).toContain(openIssue.body.split("\n")[1]);
    const healthy = { ...dex, started_at: later + 1 };
    // Even for a DEX-only issue, every tracked job on the affected Worker must pass before closing.
    expect(state({ ...byJob(recent, error, healthy), [v9.job]: [] }).canCloseIssue).toBe(false);
    expect(state(byJob(recent, error, healthy, { ...v9, started_at: later })).canCloseIssue).toBe(true);
    expect(state({ ...byJob(healthy, { ...v9, started_at: later }), [job]: [] }))
      .toMatchObject({ status: "pending", canCloseIssue: true, pendingWarning: "First execution pending." });
    // Same-second runs follow D1's id order: a newer error outranks an older success.
    expect(state(byJob(recent, error, { ...healthy, id: 2, status: "error" }, { ...healthy, id: 1 }, { ...v9, started_at: later })))
      .toMatchObject({ status: "failed", canCloseIssue: false });
    // Same-second higher-ID skipped-newer after a confirmed write starts the recovery timer immediately.
    const apiIssue = { number: 11, body: "<!-- post-deploy-failed-jobs: stablecoin-api:sync-stablecoins -->" };
    const skippedNewer = (id: number, at: number) => ({ ...coins, id, started_at: at, metadata: { ...metadata, syncStartSec: at, cacheWriteSucceeded: false, cacheWriteReason: "skipped-newer" } });
    const aged = { openIssue: apiIssue, nowSec: later + 2_000, publishedStablecoins: publication(later) };
    expect(check({ ...aged,
      cronRuns: byJob({ ...recent, id: 1 }, skippedNewer(2, later), { ...dex, started_at: later }, { ...v9, started_at: later }),
    })).toMatchObject({ status: "failed", canCloseIssue: false });
    // An unread gap between split pages that makes recovery overdue-vs-pending ambiguous reports cron-runs-truncated.
    const page = (length: number, id: number, from: number, row: object) => Array.from({ length }, (_, i) => ({ ...row, id: id + i, started_at: from + i }));
    const locked = { ...coins, status: "skipped_locked", metadata: { workerVersion } };
    expect(check({ ...aged,
      cronRuns: { ...byJob({ ...dex, started_at: later }, { ...v9, started_at: later }),
        [job]: { first: page(500, 1, notBefore, locked), latest: [...page(499, 1000, later, locked), skippedNewer(2000, later + 500)] } },
    })).toMatchObject({ status: "unavailable", canCloseIssue: false, jobs: expect.arrayContaining([expect.objectContaining({ job, reason: "cron-runs-truncated" })]) });
    expect(check({ ...args, publishedStablecoins: null, cronRuns: byJob(recent, error, healthy, { ...v9, started_at: later }) }))
      .toMatchObject({ status: "unavailable", reason: "publication-input-unavailable", canCloseIssue: false });
    // A historical queue pagination gap strictly older than the active deploy does not mark it truncated.
    const delivery = { job: "pharos-v9-continuation", status: "ok", duration_ms: 100, worker_version: heavy, metadata: null };
    const oldQueueGap = { first: page(500, 1, notBefore, delivery), latest: page(500, 501, later - 500, delivery) };
    const freshHeavy = workerVersion.replace("aaaa", "dddd");
    const onFresh = { started_at: later + 20, worker_version: freshHeavy };
    const freshVerdict = check({
      deployments: { ...deployments, "stablecoin-heavy": [deploy(freshHeavy, later + 10), deploy(heavy, later - 1000)] },
      nowSec: later + 30, publishedStablecoins: publication(later + 20),
      cronRuns: { ...byJob({ ...coins, started_at: later + 20, metadata: { ...metadata, syncStartSec: later + 20 } }, { ...dex, ...onFresh }, { ...v9, ...onFresh }),
        [delivery.job]: oldQueueGap },
    });
    expect(freshVerdict.jobs.find((entry) => entry.deployment?.workerVersion === freshHeavy && entry.job === delivery.job))
      .toMatchObject({ outcome: "skip", reason: "no-queue-delivery" });
  });

  describe("publication whose run has no history row yet", () => {
    const cadence = 900;
    const generation = startedAt + cadence;
    const recorded = (at: number, patch: object = {}, fields: object = {}) =>
      ({ ...coins, started_at: at, ...patch, metadata: { ...metadata, syncStartSec: at, ...fields } });
    const verdict = (nowSec: number, updatedAt: number, runs: unknown, patch = {}) => {
      const result = check({ nowSec, lookbackSec: 129_600, publishedStablecoins: publication(updatedAt),
        cronRuns: { ...byJob(dex, v9), [job]: runs }, ...patch });
      return result.jobs.filter((entry) => entry.job === job).map(({ outcome, reason }) => [outcome, reason]);
    };
    const pending = [["pending", "publication-run-unrecorded"]];
    const failed = [["failed", "publication-generation-unconfirmed"]];

    it("waits less than one cadence and fails at exactly one", () => {
      expect(verdict(generation + cadence - 1, generation, [coins])).toEqual(pending);
      expect(verdict(generation + cadence, generation, [coins])).toEqual(failed);
      // A long-lived version gets the same single cadence, also while its issue is open. Pending never closes that issue.
      const openIssue = { number: 1, body: "<!-- post-deploy-failed-jobs: stablecoin-api:sync-stablecoins -->" };
      const last = startedAt + 200 * cadence, now = last + cadence + 300;
      for (const issue of [undefined, openIssue]) {
        expect(verdict(now, last + cadence, [recorded(last)], { openIssue: issue })).toEqual(pending);
        expect(verdict(last + 2 * cadence, last + cadence, [recorded(last)], { openIssue: issue })).toEqual(failed);
      }
      expect(check({ nowSec: now, lookbackSec: 129_600, openIssue, publishedStablecoins: publication(last + cadence),
        cronRuns: byJob(recorded(last), dex, v9) })).toMatchObject({ status: "pending", canCloseIssue: false });
    });

    it("passes once the matching run is recorded", () => {
      expect(verdict(generation + 400, generation, [coins, recorded(generation, { duration_ms: 390_000 })]))
        .toEqual([["passed", "execution-and-publication-confirmed"]]);
    });

    it("rejects recorded evidence that contradicts an unrecorded run", () => {
      const now = generation + cadence - 1;
      for (const run of [
        { ...recorded(generation, { worker_version: null }), metadata: { syncStartSec: generation } },
        recorded(generation, { worker_version: heavy }),
        recorded(generation + 60, { status: "skipped_locked" }),
        // Started earlier, but it names a later generation or was still running at the published one.
        recorded(generation - 5, {}, { syncStartSec: generation + 1 }),
        recorded(generation - 5, { duration_ms: 60_000 }),
      ]) {
        expect(verdict(now, generation, [coins, run])).toEqual(failed);
      }
      expect(verdict(now, generation, [coins, recorded(generation, {}, { cacheWriteMode: "skipped-newer" })]))
        .toEqual([["failed", "publication-write-unconfirmed"]]);
      // A run recorded as failed at that generation stays a failure.
      expect(verdict(now, generation, [coins, recorded(generation, { status: "error" })])).toEqual([["failed", "run-failed"]]);
      // Without a recorded write there is nothing to wait on.
      expect(verdict(now, generation, [])).toEqual([["failed", "run-missing"]]);
      expect(verdict(now, generation, [recorded(startedAt, {}, { cacheWriteSucceeded: false })])).toEqual([["failed", "publication-write-unconfirmed"]]);
    });

    it("keeps unread rows between split pages unavailable", () => {
      const page = (id: number, from: number, length = 500) => Array.from({ length }, (_, i) => recorded(from + i * 2, { id: id + i }));
      const latestFrom = startedAt + 2_000, last = latestFrom + 499 * 2, next = last + cadence;
      const split = { first: page(1, startedAt), latest: page(1_001, latestFrom) };
      expect(verdict(next + 60, next, split)).toEqual([["unavailable", "cron-runs-truncated"]]);
      // Overlapping pages leave no unread rows.
      expect(verdict(next + 60, next, { ...split, latest: [...split.first.slice(-1), ...split.latest.slice(1)] })).toEqual(pending);
    });

    it("never lets advancing generations or replaced versions hide missing run records", () => {
      // The next slot may wait. Every later one proves that a row is missing, however fresh its generation is.
      expect(verdict(generation + 890, generation, [coins])).toEqual(pending);
      for (let slot = 2; slot <= 8; slot++) for (const jitter of [-9, 0, 60]) {
        const updatedAt = startedAt + slot * cadence + jitter;
        expect(verdict(updatedAt + 1, updatedAt, [coins])).toEqual(failed);
      }
      // Rows that record no write do not restart the wait.
      const skipped = Array.from({ length: 8 }, (_, i) => recorded(startedAt + (i + 1) * cadence, {}, { cacheWriteMode: "skipped-newer" }));
      const after = startedAt + 9 * cadence;
      expect(verdict(after + 1, after, [coins, ...skipped])).toEqual(failed);
      // Clockless or temporally inconsistent published rows never advance the anchor.
      const clockless = Array.from({ length: 5 }, (_, i) => recorded(startedAt + (i + 1) * cadence, {}, { syncStartSec: undefined }));
      const sixth = startedAt + 6 * cadence;
      expect(verdict(sixth + 1, sixth, [coins, ...clockless])).toEqual(failed);
      const staleClock = Array.from({ length: 5 }, (_, i) => recorded(startedAt + (i + 1) * cadence, {}, { syncStartSec: startedAt - 60 }));
      expect(verdict(sixth + 1, sixth, [coins, ...staleClock])).toEqual(failed);
      // A replacement version cannot borrow its predecessor's recorded write.
      const next = workerVersion.replace("bbbb", "0002"), activation = startedAt + 600;
      const rollout = { deployments: { ...deployments, "stablecoin-api": [deploy(next, activation), deploy(workerVersion)] } };
      const replaced = (nowSec: number, updatedAt: number) => verdict(nowSec, updatedAt, [coins], rollout)[0];
      expect(replaced(activation + 1_799, activation + 1_790)).toEqual(["pending", "run-missing"]);
      for (const age of [1_800, 2_700, 9_000]) expect(replaced(activation + age, activation + age - 1)).toEqual(["failed", "run-missing"]);
    });
  });

  it("keeps known failures actionable when publication evidence is unavailable", () => {
    const openIssue = { number: 10, body: "<!-- post-deploy-failed-jobs: stablecoin-heavy:sync-dex-liquidity -->" };
    const patch = { openIssue, publishedStablecoins: null };
    const result = check({ ...patch, cronRuns: byJob(coins, { ...dex, status: "degraded", degraded_reason: "source-stale" }, v9) });
    expect(result).toMatchObject({ status: "failed", canCloseIssue: false, reason: "publication-input-unavailable" });
    expect(result.jobs.filter(entry => [job, dex.job, v9.job].includes(entry.job))).toMatchObject([
      { job, outcome: "unavailable" }, { job: dex.job, outcome: "failed", degradedReason: "source-stale" },
      { job: v9.job, outcome: "passed" },
    ]);
    expect(render(result, nowSec)).toContain("degraded_reason: `source-stale`");
    expect(check({ ...patch, cronRuns: byJob({ ...coins, status: "error" }, dex, v9) }).status).toBe("failed");
    expect(check(patch)).toMatchObject({ status: "unavailable", canCloseIssue: false });
  });

  it("accepts Worker deployments without a CI SHA", () => {
    const verdict = check({ deployments: { ...deployments, "stablecoin-heavy": [{ ...deploy(heavy), annotations: {} }] } });
    expect(verdict.status).toBe("passed");
    expect(render(verdict, nowSec)).toContain("Worker deploy SHA unavailable");
  });

  it.each([{ deployments: {} }, { openIssue: {} }, { cronRuns: null }, { cronRuns: { ...cronRuns, [job]: [{ ...coins, metadata: "broken" }] } },
    { cronRuns: { ...cronRuns, [job]: Array(500).fill(coins) } }, { publishedStablecoins: null }])("reports unavailable evidence %#", (patch) => {
    expect(check(patch)).toMatchObject({ status: "unavailable", canCloseIssue: false });
  });

  it("reports a missing Cloudflare file at the CLI boundary", () => {
    using output = vi.spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "pharos-missing-evidence-"));
    try {
      runPostDeployFirstExecutionCheck(directory);
      expect(JSON.parse(output.mock.lastCall![0])).toMatchObject({
        status: "unavailable", reason: "deployment-input-unavailable", canCloseIssue: false,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("classifies chronic pre-deploy degradations as pre-existing while failing on any new degradation or hard failure", () => {
    const blJob = "sync-blacklist";
    const priorVersion = workerVersion.replace("aaaa", "1111");
    const chronic = "blacklist-budget-exhausted";
    const preRun = (offset: number, patch: object = {}) => ({
      ...coins, job: blJob, worker_version: priorVersion, metadata: null, started_at: notBefore - offset, ...patch,
    });
    const postRun = (patch: object = {}) => ({
      ...coins, job: blJob, worker_version: workerVersion, metadata: null, started_at: startedAt, ...patch,
    });
    const degraded = (reason = chronic, patch: object = {}) => ({ status: "degraded", degraded_reason: reason, ...patch });
    const grade = (preDeploy: object[], post: object[], extra: Partial<Parameters<typeof monitor>[0]> = {}) =>
      check({ cronRuns: { ...cronRuns, [blJob]: { first: post, latest: [], preDeploy } }, ...extra });

    // 3/3 chronic pre-deploy degradation -> classified pre-existing, does not fail deploy.
    const allThree = grade(
      [preRun(7_200, degraded()), preRun(3_600, degraded()), preRun(1_800, degraded())],
      [postRun(degraded())],
    );
    expect(allThree.status).toBe("passed");
    expect(allThree.jobs).toContainEqual(expect.objectContaining({
      job: blJob, outcome: "pre-existing", reason: "pre-existing-degradation", degradedReason: chronic,
    }));
    expect(render(allThree, nowSec)).toContain("| sync-blacklist | pre-existing | `pre-existing-degradation` (degraded_reason: `blacklist-budget-exhausted`) |");

    // 2/3 intermittent chronic (even when the single run immediately before deploy was ok) -> pre-existing.
    const twoOfThree = grade(
      [preRun(7_200, degraded()), preRun(3_600, degraded()), preRun(1_800)],
      [postRun(degraded())],
    );
    expect(twoOfThree.status).toBe("passed");
    expect(twoOfThree.jobs).toContainEqual(expect.objectContaining({ job: blJob, outcome: "pre-existing", degradedReason: chronic }));

    // Active on the immediately preceding run ([ok, ok, degraded]) -> pre-existing.
    const latestActive = grade(
      [preRun(7_200), preRun(3_600), preRun(1_800, degraded())],
      [postRun(degraded())],
    );
    expect(latestActive.status).toBe("passed");

    // Single historical blip that already recovered before deploy ([degraded, ok, ok] / [ok, degraded, ok]) -> fails.
    for (const seq of [
      [preRun(7_200, degraded()), preRun(3_600), preRun(1_800)],
      [preRun(7_200), preRun(3_600, degraded()), preRun(1_800)],
    ]) {
      expect(grade(seq, [postRun(degraded())]).status).toBe("failed");
    }

    // No pre-deploy baseline or all-ok baseline -> fails closed.
    expect(grade([], [postRun(degraded())]).status).toBe("failed");
    expect(grade([preRun(7_200), preRun(3_600), preRun(1_800)], [postRun(degraded())]).status).toBe("failed");

    // Any new degraded_reason, extra reason in metadata.reasons, hard failure, or unattributed failure -> fails.
    const baseline = [preRun(7_200, degraded()), preRun(3_600, degraded()), preRun(1_800, degraded())];
    expect(grade(baseline, [postRun(degraded("blacklist-rpc-timeout"))]).status).toBe("failed");
    expect(grade(baseline, [postRun(degraded(chronic, { metadata: { workerVersion, reasons: [chronic, "new-cause"] } }))]).status).toBe("failed");
    expect(grade(baseline, [postRun({ status: "error", degraded_reason: chronic })]).status).toBe("failed");
    expect(grade(baseline, [postRun({ status: "failed", degraded_reason: chronic })]).status).toBe("failed");
    expect(grade(baseline, [postRun(degraded(chronic, { worker_version: null }))]).status).toBe("failed");
    // Pre-existing followed by a clean ok run passes; followed by a new degradation fails.
    expect(grade(baseline, [postRun(degraded()), postRun({ started_at: startedAt + 10 })]).jobs)
      .toContainEqual(expect.objectContaining({ job: blJob, outcome: "passed" }));
    expect(grade(baseline, [postRun(degraded()), postRun({ started_at: startedAt + 10, ...degraded("other-reason") })]).status).toBe("failed");

    // Pre-existing never closes an open failure issue for that job.
    const openIssue = { number: 42, body: `<!-- post-deploy-failed-jobs: stablecoin-api:${blJob} -->` };
    expect(grade(baseline, [postRun(degraded())], { openIssue })).toMatchObject({ status: "pending", canCloseIssue: false });

    // A pre-deploy run that started before activation but finished after activation cannot prove pre-existing degradation.
    const overlappingPreRun = preRun(1, degraded(chronic, { duration_ms: 20_000 }));
    expect(grade([overlappingPreRun], [postRun(degraded())]).status).toBe("failed");

    // A degraded reserve queue delivery with no matching child run must NEVER be excused by pre-deploy baseline.
    const reserveQueue = "pharos-reserve-continuation";
    const queuePre = {
      id: 1, job: reserveQueue, delivery_id: "d-old", started_at: notBefore - 1_200, duration_ms: 1_000,
      status: "degraded", degraded_reason: "reserve-child-timeout", metadata: JSON.stringify({ workerVersion: priorVersion, childJobs: ["sync-live-reserves"] }),
      worker_version: priorVersion,
    };
    const queuePost = {
      id: 2, job: reserveQueue, delivery_id: "d-new", started_at: startedAt, duration_ms: 1_000,
      status: "degraded", degraded_reason: "reserve-child-timeout", metadata: JSON.stringify({ workerVersion, childJobs: ["sync-live-reserves"] }),
      worker_version: workerVersion,
    };
    const missingChildVerdict = check({
      cronRuns: {
        ...cronRuns,
        "sync-live-reserves": [],
        [reserveQueue]: { first: [queuePost], latest: [], preDeploy: [queuePre] },
      },
    });
    expect(missingChildVerdict.status).toBe("failed");
    expect(missingChildVerdict.jobs).toContainEqual(expect.objectContaining({
      job: reserveQueue, outcome: "failed", reason: "queue-delivery-failed",
    }));

    // Superseded-version handling is preserved when active version sees the same chronic degradation.
    const failedDex = { status: "degraded", degraded_reason: "source-stale" };
    const chronicRollout = rollout(() => [failedDex]);
    expect(chronicRollout.status).toBe("pending"); // compute-safety-score-v9 has [] in rollout helper
    expect(dexRows(chronicRollout)).toEqual(["pre-existing", "superseded", "superseded", "superseded"]);
  });

  it("collects up to 3 pre-deploy baseline runs per job in collectPostDeployCloudflareEvidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-collect-predeploy-"));
    const d1Queries: Array<{ sql: string; params: string[] }> = [];
    const priorVersion = workerVersion.replace("aaaa", "1111");
    const preRows = (jobName: string) => [3, 2, 1].map((n) => ({
      id: n, job: jobName, started_at: notBefore - n * 600, duration_ms: 1000, status: "degraded",
      degraded_reason: "blacklist-budget-exhausted", metadata: null, worker_version: priorVersion, productive: 0,
    }));
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target.includes("/workers/scripts/stablecoin-api/deployments")) {
        return Response.json({ success: true, result: { deployments: [{ ...deploy(workerVersion), annotations: {} }] } });
      }
      if (target.includes("/workers/scripts/stablecoin-heavy/deployments")) {
        return Response.json({ success: true, result: { deployments: [{ ...deploy(heavy), annotations: {} }] } });
      }
      if (target.includes("/d1/database/")) {
        const body = JSON.parse(String(init?.body)) as { sql: string; params: string[] };
        d1Queries.push(body);
        const [jobName] = body.params;
        const rows = body.sql.includes("started_at < ?")
          ? (jobName === "sync-blacklist" ? preRows(jobName) : [])
          : [];
        return Response.json({ success: true, result: [{ success: true, results: rows }] });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });
    try {
      await collectPostDeployCloudflareEvidence(dir, undefined, [], {
        fetchImpl,
        nowSec,
        env: { NODE_ENV: "test", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "tok-test" },
      });
      const preQueries = d1Queries.filter((q) => q.sql.includes("started_at < ?"));
      expect(preQueries.length).toBeGreaterThan(0);
      expect(preQueries.every((q) => q.params[3] === "3" && q.params[1] === String(notBefore) && q.params[2] === String(notBefore))).toBe(true);
      expect(preQueries.every((q) => q.sql.includes("finished_at < ?") || q.sql.includes("(c.started_at * 1000 + c.duration_ms) < (? * 1000)"))).toBe(true);
      const saved = JSON.parse(readFileSync(join(dir, "cloudflare.json"), "utf8")) as {
        cronRuns: Record<string, { first: unknown[]; latest: unknown[]; preDeploy: unknown[] }>;
      };
      expect(saved.cronRuns["sync-blacklist"].preDeploy).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
