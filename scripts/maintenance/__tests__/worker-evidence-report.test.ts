import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { summarizeWorkerEvidence, renderWorkerEvidenceTable } from "../worker-evidence-report.mjs";
import {
  assembleIncidentBundle,
  captureWorkerIncidentBundle,
  joinIncidentEvidence,
  restorePreviousIncidentArchive,
  validateArchiveProducerRun,
} from "../worker-incident-bundle.mjs";

const DAY = 86400;

describe("Worker evidence literal reporting", () => {
  it("keeps every stored status and unknown productivity separate", () => {
    const summary = summarizeWorkerEvidence(["ok", "degraded", "error", "skipped_neutral", "skipped_locked", "future-status"].map((status) => ({ status })));
    expect(summary.counts).toEqual({ ok: 1, degraded: 1, error: 1, skipped_neutral: 1, skipped_locked: 1, skipped_duplicate: 0, skipped_running: 0, "future-status": 1 });
    expect(summary).toMatchObject({ productiveUnknown: 6, publicationCount: 0, publicationUnknown: 6 });
    expect(renderWorkerEvidenceTable(summary)).toContain("| degraded | 1 |");
    expect(renderWorkerEvidenceTable(summary)).toContain("| skipped_neutral | 1 |");
  });

  it("groups one started and two not-started synthetic children without changing errors", () => {
    const summary = summarizeWorkerEvidence(["abandoned", "not_started", "not_started"].map((child_disposition, index) => ({
      job: `job-${index}`, status: "error", synthetic_reason: "stale-slot-reconciled", child_disposition,
      invocation_id: "invocation", schedule_key: "lane", slot_started_at: 100, productive: 0, publication_count: 0,
    })));
    expect(summary).toMatchObject({ counts: { error: 3, degraded: 0 }, synthetic: 3 });
    expect(summary.syntheticInvocations).toHaveLength(1);
    expect(summary.syntheticInvocations[0].presentation).toBe("1 started + 2 not-started");
  });

  it("does not combine missing identities or unknown executions into started children", () => {
    const summary = summarizeWorkerEvidence([1, 2].map(() => ({ job: "job", status: "error", synthetic_reason: "stale-slot-reconciled", child_disposition: "execution_unknown" })));
    expect(summary.syntheticInvocations).toHaveLength(2);
    expect(summary.syntheticInvocations[0].presentation).toBe("0 started + 0 not-started + 1 execution-unknown");
  });

  it("keeps productive terminals and publication manifests independent of status", () => {
    const summary = summarizeWorkerEvidence([{ status: "degraded", productive: 1, publication_count: 2 }, { status: "ok", productive: 0, publication_count: 0 }], { dex: [{ state: "published" }, { state: "failed" }] });
    expect(summary).toMatchObject({ productive: 1, publicationCount: 2 });
    expect(summary.publicationStates.dex).toEqual({ published: 1, failed: 1 });
  });
});

describe("21-day incident evidence", () => {
  const emptySources = () => ({ query: vi.fn().mockReturnValue([]), env: {}, now: new Date("2026-10-18T01:17:00Z"),
    deliveryReader: vi.fn().mockResolvedValue({ rows: [] }) });
  const delivery = { scriptName: "stablecoin-api", cron: "0 * * * *", scheduledDatetime: "2026-10-18T00:00:00Z" };
  const child = { job: "job", schedule_key: "lane", slot_started_at: Date.parse(delivery.scheduledDatetime) / 1000,
    invocation_id: "invocation", worker_version: "version", output_published_at: 100 };
  const deployment = { scriptName: delivery.scriptName, id: "deploy", versions: [{ version_id: child.worker_version, percentage: 100 }] };
  const definitions = { lane: { schedule: delivery.cron } };
  it("bounds daily shards and names missing history rather than inventing zero incidents", () => {
    const end = 30 * DAY;
    const day = (from: number) => ({ schemaVersion: 1, from, to: from + DAY, sources: {} });
    const bundle = assembleIncidentBundle([day(0), day(28 * DAY), day(29 * DAY)], end);
    expect(bundle.days).toHaveLength(2);
    expect(bundle.from).toBe(9 * DAY);
    expect(bundle.missingDays).toHaveLength(19);
    expect(bundle.coverage).toBe("partial");
    expect(bundle.reasons).toContain("daily-artifact-history-missing");
    expect(bundle.quarantinedDayCount).toBe(0);
  });

  it("quarantines malformed archived days instead of throwing or trusting them", () => {
    const end = 30 * DAY;
    const valid = {
      schemaVersion: 1, from: 29 * DAY, to: 30 * DAY,
      sources: { children: { coverage: "complete", reason: null, rows: [] } },
    };
    const noSources = { schemaVersion: 1, from: 28 * DAY, to: 29 * DAY };
    const nonObjectSource = { schemaVersion: 1, from: 27 * DAY, to: 28 * DAY, sources: { children: "complete" } };
    const bundle = assembleIncidentBundle([valid, noSources, null, nonObjectSource], end);
    expect(bundle.days).toHaveLength(1);
    expect(bundle.quarantinedDayCount).toBe(3);
    expect(bundle.missingDays).toHaveLength(20);
    expect(bundle.reasons).toContain("archived-day-quarantined");
    expect(bundle.coverage).toBe("partial");
  });

  it("refuses an over-long archived day list instead of merging it", async () => {
    const root = mkdtempSync(join(tmpdir(), "worker-incidents-archive-"));
    const archiveDir = join(root, "archive");
    const outDir = join(root, "out");
    mkdirSync(archiveDir, { recursive: true });
    const days = Array.from({ length: 22 }, (_, index) => ({
      schemaVersion: 1, from: index * DAY, to: (index + 1) * DAY, sources: {},
    }));
    writeFileSync(join(archiveDir, "bundle.json"), JSON.stringify({ schemaVersion: 1, days }));
    try {
      await captureWorkerIncidentBundle({ outDir, archiveDir, database: "db", remote: true }, emptySources());
      const bundle = JSON.parse(readFileSync(join(outDir, "bundle.json"), "utf8"));
      expect(bundle.days[0].sources.archive).toMatchObject({
        coverage: "partial", reason: "previous-artifact-unreadable",
      });
      expect(bundle.quarantinedDayCount).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("quarantines malformed archive days and preserves the current shard", async () => {
    const root = mkdtempSync(join(tmpdir(), "worker-incidents-archive-"));
    const archiveDir = join(root, "archive");
    const outDir = join(root, "out");
    mkdirSync(archiveDir, { recursive: true });
    const to = Date.parse("2026-10-18T00:00:00Z") / 1000;
    writeFileSync(join(archiveDir, "bundle.json"), JSON.stringify({
      schemaVersion: 1, days: [null, { schemaVersion: 1, from: to - 2 * DAY, to: to - DAY }],
    }));
    try {
      const result = await captureWorkerIncidentBundle({ outDir, archiveDir, database: "db", remote: true }, emptySources());
      expect(result.quarantinedDayCount).toBe(2);
      const bundle = JSON.parse(readFileSync(join(outDir, "bundle.json"), "utf8"));
      expect(bundle.days).toHaveLength(1);
      expect(bundle.days[0].from).toBe(Date.parse("2026-10-18T00:00:00Z") / 1000 - DAY);
      expect(bundle.reasons).toContain("archived-day-quarantined");
      expect(readFileSync(join(outDir, "report.md"), "utf8")).toContain("quarantined archived days: 2");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("joins only singleton invocation/version evidence and retains duplicate delivery uncertainty", () => {
    expect(joinIncidentEvidence([delivery, delivery], [child], [deployment], [], definitions)[0].children).toEqual([]);
  });

  it.each([
    { invocation_id: null }, { invocation_id: undefined }, { invocation_id: "" }, { invocation_id: " " },
    { worker_version: null }, { worker_version: undefined }, { worker_version: "" }, { worker_version: " " },
    { invocation_id: "other-invocation" }, { worker_version: "other-version" },
  ])("leaves the whole delivery unattributed when a child has incomplete or mixed identity %j", (unknownIdentity) => {
    const first = { ...child, job: "first" };
    const children = [first, { ...first, job: "second", ...unknownIdentity }];
    const joined = joinIncidentEvidence([delivery], children, [deployment], [{ published_at: 100 }], definitions);
    expect(joined[0]).toMatchObject({
      join: "unattributed", reason: "missing-or-ambiguous-identity",
      deployment: null, invocationId: null, children: [], publications: [],
    });
  });

  it("joins identified children to the exact deployment version", () => {
    const children = ["first", "second"].map((job) => ({ ...child, job }));
    const joined = joinIncidentEvidence([delivery], children, [deployment], [{ published_at: 100 }], definitions);
    expect(joined[0]).toMatchObject({ join: "singleton-version-match", invocationId: "invocation", deployment: "deploy", children });
    expect(joined[0].publications).toEqual([{ published_at: 100, correlation: "timestamp-only-not-causal-proof" }]);
    expect(joinIncidentEvidence([delivery], children, [{ ...deployment, versions: [{ version_id: "other-version", percentage: 100 }] }], [],
      definitions)[0].join).toBe("unattributed");
  });

  it("decodes Cloudflare deployments and leaves repeated or split versions unattributed", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "worker-incidents-"));
    try {
      const version = deployment.versions[0];
      const capture = async (deployments: object[]) => {
        await captureWorkerIncidentBundle({ outDir }, {
          now: new Date("2026-10-19T01:17:00Z"),
          env: { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "fixture" },
          query: (sql) => sql.includes("FROM cron_runs") ? [{ ...child, schedule_key: "quarterHourly" }] : [],
          deliveryReader: async ({ scriptName }) => ({ rows: scriptName === delivery.scriptName ? [delivery] : [] }),
          fetchImpl: async () => Response.json({ success: true, errors: [], messages: [], result: { deployments } }),
        });
        return JSON.parse(readFileSync(join(outDir, "bundle.json"), "utf8")).days[0].chains[0];
      };
      const row = { id: "deploy", created_on: "2026-10-17T10:00:00Z", versions: [version] };
      expect(await capture([row])).toMatchObject({ join: "singleton-version-match", deployment: row.id });
      for (const rows of [[row, { ...row, id: "rollback" }],
        [{ ...row, versions: [{ ...version, percentage: 50 }, { version_id: "other", percentage: 50 }] }],
        [{ ...row, versions: [{ id: child.worker_version, percentage: 100 }] }]]) {
        expect(await capture(rows)).toMatchObject({ join: "unattributed", deployment: null, children: [] });
      }
    } finally { rmSync(outDir, { recursive: true, force: true }); }
  });

  it("records safe D1 failure fields without command or SQL text", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "worker-incidents-"));
    try {
      const query = vi.fn().mockImplementation((sql: string) => {
        expect(sql.trim()).toMatch(/^SELECT/i);
        // Without this indexable range the day is a full cron_runs scan.
        if (sql.includes(`FROM cron_runs WHERE started_at >= ${Date.parse("2026-10-16T23:00:00Z") / 1000} AND started_at < ${Date.parse("2026-10-19T00:00:00Z") / 1000}\n`)) return [{ job: "job", status: "error", error: "secret-error", metadata: "secret-metadata" }];
        throw Object.assign(new Error(`Command failed: npx wrangler d1 execute --command "${sql}"\nsecret-stderr Bearer secret-token [code: 7429] overloaded`), { status: 1, signal: "SIGTERM", stderr: "secret-stderr" });
      });
      const offline = vi.fn().mockRejectedValue(new Error("secret-token"));
      const result = await captureWorkerIncidentBundle({ outDir, database: "db", remote: true }, {
        ...emptySources(), query, env: { CLOUDFLARE_API_TOKEN: "secret-token" }, fetchImpl: offline, deliveryReader: offline,
      });
      expect(result.collectionFailed).toBe(true);
      const text = readFileSync(join(outDir, "bundle.json"), "utf8");
      expect(text).not.toContain("secret-");
      const day = JSON.parse(text).days[0];
      expect(day.sources.surfacePublications.cause).toBe("Error; status=1; signal=SIGTERM; classification=7429");
      expect(text).not.toMatch(/Command failed|wrangler|SELECT|--command|stderr/);
      expect(text).toContain("scheduled-invocations-unavailable");
      expect(day.summary.counts.error).toBe(1);
      expect(day.sources.children.rows).toEqual([
        expect.objectContaining({ job: "job", status: "error", invocation_id: null, worker_version: null }),
      ]);
    } finally { rmSync(outDir, { recursive: true, force: true }); }
  });

  it("authenticates 21-day incident archive producer runs and fails closed on run lookup errors", () => {
    const repo = "TokenBrice/pharos-watch";
    const headSha = "a".repeat(40);
    const validRun = {
      path: ".github/workflows/worker-memory-monitor.yml",
      event: "schedule",
      status: "completed",
      conclusion: "failure",
      head_branch: "main",
      head_sha: headSha,
      head_repository: { full_name: repo },
    };
    const meta = { repo, artifactName: "worker-incidents-101-1", runId: 101, headSha };
    expect(validateArchiveProducerRun(validRun, meta)).toBe(true);
    for (const bad of [
      { path: ".github/workflows/other.yml" },
      { event: "pull_request" },
      { status: "in_progress" },
      { conclusion: "cancelled" },
      { head_branch: "feat" },
      { head_sha: "b".repeat(40) },
      { head_repository: { full_name: "attacker/pharos-watch" } },
    ]) {
      expect(validateArchiveProducerRun({ ...validRun, ...bad }, meta)).toBe(false);
    }

    const root = mkdtempSync(join(tmpdir(), "worker-incidents-restore-"));
    try {
      const archiveDir = join(root, "previous");
      const artifactsPayload = JSON.stringify([{
        artifacts: [
          { id: 1, name: "worker-incidents-200-1", expired: false, created_at: "2026-10-19T01:20:00Z", workflow_run: { id: 200, head_branch: "main", head_sha: headSha } },
          { id: 2, name: "worker-incidents-101-1", expired: false, created_at: "2026-10-18T01:20:00Z", workflow_run: { id: 101, head_branch: "main", head_sha: headSha } },
        ],
      }]);
      const extracted: string[] = [];
      const result = restorePreviousIncidentArchive({
        archiveDir,
        repo,
        ghText: (...args: string[]) => {
          if (args.at(-1)?.includes("/actions/artifacts")) return artifactsPayload;
          if (args.at(-1)?.endsWith("/runs/200")) return JSON.stringify({ ...validRun, event: "pull_request" });
          return JSON.stringify(validRun);
        },
        ghBuffer: () => Buffer.from("zip-bytes"),
        unzipList: () => "report.md\nbundle.json\n",
        unzipExtract: (_zip: string, dest: string) => { extracted.push(dest); },
        log: () => {},
      });
      expect(result).toEqual({ restored: true, artifact: { id: 2, name: "worker-incidents-101-1", runId: 101 }, rejected: 1 });
      expect(extracted).toHaveLength(1);

      expect(() => restorePreviousIncidentArchive({
        archiveDir,
        repo,
        ghText: (...args: string[]) => {
          if (args.at(-1)?.includes("/actions/artifacts")) return artifactsPayload;
          throw new Error("502");
        },
        log: () => {},
      })).toThrow(/Could not read producing run 200/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
