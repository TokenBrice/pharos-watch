import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  buildCompactReviewQueues,
  DEFAULT_COMMAND_RUNNER,
  generateInProcessExpiryViews,
  GENERATOR_TIMEOUTS_MS,
  renderSweepIssueBody,
  resolveRenewalHorizon,
  runCurationExpirySweepGenerate,
  runCurationExpirySweepRender,
  runLiveReserveRatiosStep,
  SENTINEL_HEAP_NODE_OPTIONS,
  SWEEP_GENERATOR_IDS,
  type CommandInvocation,
  type SweepStatuses,
} from "../../../scripts/maintenance/run-curation-expiry-sweep";
import {
  renderMaintenanceCandidatesBody,
  runRenderMaintenanceCandidatesBody,
} from "../../../scripts/maintenance/render-maintenance-candidates-body";
import { overlaysInForce } from "../check-live-reserve-ratios";

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, string | number>;
  run?: string;
  env?: Record<string, string>;
  if?: string;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
};
const root = resolve(import.meta.dirname, "../../..");
const workflow = parse(readFileSync(resolve(root, ".github/workflows/curation-weekly.yml"), "utf8"));
const sweepSteps: Step[] = workflow.jobs["expiry-sweep"].steps;
const publishSteps: Step[] = workflow.jobs.publish.steps;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "curation-sweep-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function findStep(steps: Step[], id: string): Step {
  const found = steps.find((s) => s.id === id);
  if (!found) throw new Error(`Missing curation workflow step: ${id}`);
  return found;
}

describe("curation sweep workflow wiring and runner contract", () => {
  it("wires curation-weekly.yml expiry-sweep read-only and reconciles #945 in publish with policy report", () => {
    const job = workflow.jobs["expiry-sweep"];
    expect(job["timeout-minutes"]).toBe(40);
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain("github.event.schedule == '45 5 * * 2'");
    const setup = sweepSteps.find((s) => s.uses === "$/.github/actions/setup-workspace");
    expect(setup?.with?.["node-modules-cache"]).toBe("false");

    const capture = findStep(sweepSteps, "capture");
    expect(capture["continue-on-error"]).toBeUndefined();
    for (const token of [
      "--exact-cache-export agents/sweep/capture.raw.json",
      "--normalized-only --require-current",
      "set -euo pipefail",
      "SELECT value FROM cache",
    ]) {
      expect(capture.run).toContain(token);
    }

    const generate = findStep(sweepSteps, "generate");
    expect(generate.if).toContain("!cancelled() && steps.capture.outcome == 'success'");
    expect(generate.env?.RENEWAL_HORIZON).toBe("${{ inputs.renewal_horizon || '45' }}");
    expect(generate.run).toContain("scripts/maintenance/run-curation-expiry-sweep.ts");
    expect(generate.run).toContain("--phase generate");

    const snapshots = findStep(sweepSteps, "snapshots");
    const raw = findStep(sweepSteps, "raw");
    const render = findStep(sweepSteps, "render");
    expect(snapshots.with).toMatchObject({ name: "curation-queues", path: "agents/curation-queues/", "if-no-files-found": "error", overwrite: true, "retention-days": 30 });
    expect(raw.with).toMatchObject({ name: "curation-replay-raw", path: "agents/curation-replay-raw.tar.gz", "compression-level": 0, overwrite: true, "retention-days": 7 });
    for (const step of [snapshots, raw, render]) expect(step.if).toContain("always()");
    expect(sweepSteps.indexOf(snapshots)).toBeLessThan(sweepSteps.indexOf(render));
    expect(sweepSteps.indexOf(raw)).toBeLessThan(sweepSteps.indexOf(render));
    expect(render.env).toMatchObject({
      SNAPSHOT_URL: "${{ steps.snapshots.outputs.artifact-url }}",
      SNAPSHOT_STATUS: "${{ steps.snapshots.outcome }}",
      RAW_URL: "${{ steps.raw.outputs.artifact-url }}",
      RAW_STATUS: "${{ steps.raw.outcome }}",
    });

    const bodyUpload = sweepSteps.find((s) => s.name === "Upload sweep issue body");
    expect(bodyUpload?.with).toMatchObject({
      name: "curation-expiry-sweep-body-${{ github.run_id }}",
      overwrite: true,
    });
    expect(bodyUpload?.if).toContain("steps.render.outputs.body_ready == 'true'");

    const upsert = publishSteps.find((s) => s.with?.key === "curation-expiry-sweep");
    expect(upsert?.uses).toBe("$/.github/actions/upsert-incident-issue");
    expect(upsert?.with).toMatchObject({
      key: "curation-expiry-sweep",
      title: "Safety Score curation expiry sweep",
      policy: "report",
      "body-file": "${{ runner.temp }}/curation-expiry-sweep/curation-expiry-sweep.md",
    });
    expect(upsert?.if).toContain("!cancelled()");
    expect(upsert?.if).toContain("needs.expiry-sweep.outputs.body_ready == 'true'");
  });

  it("isolates every generator, enforces registry-before-live-withheld, 12GB sentinel heap, and scrubs Cloudflare secrets from non-ratio commands", async () => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    const queuesDir = join(dir, "agents/curation-queues");
    mkdirSync(sweepDir, { recursive: true });
    writeFileSync(join(sweepDir, "capture.json"), JSON.stringify({ clockSec: 1_793_059_200 }));

    const invocations: CommandInvocation[] = [];
    const statuses = await runCurationExpirySweepGenerate({
      sweepDir,
      queuesDir,
      repoRoot: dir,
      renewalHorizon: "45",
      env: {
        ...process.env,
        CLOUDFLARE_API_TOKEN: "secret-cf-token",
        CLOUDFLARE_ACCOUNT_ID: "secret-cf-account",
      },
      runner: (inv) => {
        invocations.push(inv);
        return { status: 0, stdout: "ok\n", stderr: "" };
      },
      runExpiryViews: () => ({ queue: 0, renewals: 0, calendar: 0 }),
    });

    expect(statuses).toEqual(Object.fromEntries(SWEEP_GENERATOR_IDS.map((id) => [id, 0])));
    expect(GENERATOR_TIMEOUTS_MS.live_withheld).toBe(25 * 60_000);
    expect(GENERATOR_TIMEOUTS_MS.sentinels).toBe(10 * 60_000);

    const findInv = (needle: string) => invocations.find((inv) => inv.args.join(" ").includes(needle));
    const registryIdx = invocations.findIndex((inv) => inv.args.includes("safety-score-v9:missing-data-registry"));
    const sentinelsIdx = invocations.findIndex((inv) => inv.args.some((a) => a.includes("check-safety-score-v9-ledger-sentinels.ts")));
    const worklistIdx = invocations.findIndex((inv) => inv.args.includes("safety-score-v9:curation-worklist"));
    const liveWithheldIdx = invocations.findIndex((inv) => inv.args.includes("safety-score-v9:live-withheld"));
    expect(registryIdx).toBeGreaterThan(-1);
    expect(sentinelsIdx).toBeGreaterThan(registryIdx);
    expect(registryIdx).toBeLessThan(liveWithheldIdx);
    expect(worklistIdx).toBeGreaterThan(sentinelsIdx);
    expect(invocations[worklistIdx]!.args).toContain("--registry");
    expect(invocations[worklistIdx]!.args).toContain(join(sweepDir, "missing-data-registry.json"));

    const sentinels = invocations[sentinelsIdx]!;
    expect(sentinels.env.NODE_OPTIONS).toBe(SENTINEL_HEAP_NODE_OPTIONS);
    expect(sentinels.timeoutMs).toBe(10 * 60_000);
    for (const flag of [
      "worker/scripts/check-safety-score-v9-ledger-sentinels.ts",
      "--ledger .github/artifacts/safety-score-missing-data-reviewed-ledger/",
    ]) {
      expect(sentinels.args.join(" ")).toContain(flag);
    }

    const liveWithheld = invocations[liveWithheldIdx]!;
    expect(liveWithheld.args.join(" ")).toContain("--workers 3");
    expect(liveWithheld.timeoutMs).toBe(25 * 60_000);

    // Only the wrangler D1 ratios read receives CLOUDFLARE_API_TOKEN.
    const wranglerInv = findInv("wrangler d1 execute");
    expect(wranglerInv?.env.CLOUDFLARE_API_TOKEN).toBe("secret-cf-token");
    for (const inv of invocations) {
      if (inv === wranglerInv) continue;
      expect(inv.env.CLOUDFLARE_API_TOKEN, inv.args.join(" ")).toBeUndefined();
      expect(inv.env.CLOUDFLARE_ACCOUNT_ID, inv.args.join(" ")).toBeUndefined();
    }
  });

  it("overlaps independent stages while keeping 12 GB sentinels strictly serialized", async () => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    const queuesDir = join(dir, "agents/curation-queues");
    mkdirSync(sweepDir, { recursive: true });
    writeFileSync(join(sweepDir, "capture.json"), JSON.stringify({ clockSec: 1_793_059_200 }));

    const active = new Set<string>();
    const overlaps: Array<[string, string]> = [];
    let sentinelMaxConcurrent = 0;

    const labelOf = (inv: CommandInvocation): string => {
      const joined = inv.args.join(" ");
      if (joined.includes("wrangler")) return "ratios-d1";
      if (joined.includes("check-live-reserve-ratios")) return "ratios-check";
      if (joined.includes("safety-score-v9:replay")) return "replay";
      if (joined.includes("safety-score-v9:missing-data-registry")) return "registry";
      if (joined.includes("check-safety-score-v9-ledger-sentinels")) return "sentinels";
      if (joined.includes("safety-score-v9:curation-worklist")) return "worklist";
      if (joined.includes("safety-score-v9:live-withheld")) return "live_withheld";
      return joined;
    };

    const statuses = await runCurationExpirySweepGenerate({
      sweepDir,
      queuesDir,
      repoRoot: dir,
      runner: async (inv) => {
        const label = labelOf(inv);
        for (const other of active) overlaps.push([other, label].sort() as [string, string]);
        active.add(label);
        if (label === "sentinels") sentinelMaxConcurrent = Math.max(sentinelMaxConcurrent, active.size);
        await new Promise((r) => setTimeout(r, 15));
        if (active.has("sentinels")) sentinelMaxConcurrent = Math.max(sentinelMaxConcurrent, active.size);
        active.delete(label);
        return { status: 0, stdout: "ok\n", stderr: "" };
      },
      runExpiryViews: () => ({ queue: 0, renewals: 0, calendar: 0 }),
    });

    expect(statuses).toEqual(Object.fromEntries(SWEEP_GENERATOR_IDS.map((id) => [id, 0])));
    expect(overlaps).toContainEqual(["ratios-d1", "replay"]);
    expect(overlaps).toContainEqual(["live_withheld", "worklist"]);
    expect(sentinelMaxConcurrent).toBe(1);
    expect(overlaps.some(([a, b]) => a === "sentinels" || b === "sentinels")).toBe(false);
  });

  it("skips ledger sentinels and records status=1 when missing-data registry fails", async () => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    const queuesDir = join(dir, "agents/curation-queues");
    mkdirSync(sweepDir, { recursive: true });
    writeFileSync(join(sweepDir, "capture.json"), JSON.stringify({ clockSec: 1_793_059_200 }));

    const seen: string[] = [];
    const statuses = await runCurationExpirySweepGenerate({
      sweepDir,
      queuesDir,
      repoRoot: dir,
      runner: (inv) => {
        seen.push(inv.args.join(" "));
        if (inv.args.includes("safety-score-v9:missing-data-registry")) {
          return { status: 17, stdout: "", stderr: "registry boom\n" };
        }
        return { status: 0, stdout: "ok\n", stderr: "" };
      },
      runExpiryViews: () => ({ queue: 0, renewals: 0, calendar: 0 }),
    });

    expect(statuses.registry).toBe(17);
    expect(statuses.sentinels).toBe(1);
    expect(seen.some((cmd) => cmd.includes("check-safety-score-v9-ledger-sentinels.ts"))).toBe(false);
    expect(readFileSync(join(sweepDir, "sentinel-resolutions-command.log"), "utf8")).toContain("Skipped ledger sentinel check");
  });

  it("resolves renewal horizons from both day offsets and explicit UTC dates", () => {
    const nowMs = Date.UTC(2026, 11, 1); // 2026-12-01
    expect(resolveRenewalHorizon(undefined, nowMs).date).toBe("2027-01-15");
    expect(resolveRenewalHorizon("45", nowMs).date).toBe("2027-01-15");
    expect(resolveRenewalHorizon("2027-02-01", nowMs).date).toBe("2027-02-01");
    expect(() => resolveRenewalHorizon("2027-02-30", nowMs)).toThrow();
  });

  // Runs the real check-live-reserve-ratios.ts CLI; only the Wrangler read is stubbed.
  const UNAVAIL = "live-ratios-unavailable";
  it.each([
    ["lists nothing for a clean set", [1], 0, 0, "1 current ratios checked, 0 below-1 to review"],
    ["lists a low ratio without failing", [0.5], 0, 0, "usdc-circle: live ratio 0.5"],
    ["lists CDP drift without failing", [3.5], 0, 0, "bold-liquity: CDP collateralization drift (ratio-divergence", "bold-liquity"],
    ["does not call a retained snapshot live", [1], 10, 0, /0 current ratios checked, 0 below-1.*Without admitted evidence, so they prove nothing about today: usdc-circle 1 \(stale; fetched/s],
    ["fails on empty rows", [], 0, 1, UNAVAIL],
    ["fails on a boolean ratio, even in a rejected snapshot", [true], 0, 1, UNAVAIL],
    ["fails on a row without columns", [undefined], 0, 1, UNAVAIL],
  ])("live reserve ratios: %s", async (_, ratios, ageDays, status, report, coinId = "usdc-circle") => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    mkdirSync(sweepDir, { recursive: true });
    const config = WORKER_TRACKED_META_BY_ID.get(coinId)!.liveReservesConfig!;
    const at = Math.floor(Date.now() / 1_000) - ageDays * 86_400;
    const results = ratios.map((collateralizationRatio) =>
      collateralizationRatio === undefined
        ? {}
        : {
            stablecoin_id: coinId,
            source: config.adapter,
            config_fingerprint: computeLiveReserveConfigFingerprint(config),
            fetched_at: at,
            last_success_at: at,
            attempt_id: "a",
            last_success_attempt_id: "a",
            slices: collateralizationRatio === true ? "[]" : '[{"name":"Cash","pct":100,"risk":"low"}]',
            metadata: JSON.stringify({
              freshnessMode: coinId === "bold-liquity" ? "not-applicable" : "verified",
              sourceTimestamp: at,
              collateralizationRatio,
            }),
          },
    );

    const exitCode = await runLiveReserveRatiosStep(sweepDir, root, process.env, (inv) => {
      if (inv.args.includes("wrangler")) {
        return { status: 0, stdout: JSON.stringify([{ success: true, results }]), stderr: "" };
      }
      const res = spawnSync(inv.command, inv.args, { cwd: inv.cwd, env: inv.env, encoding: "utf8" });
      return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    });

    expect(exitCode).toBe(status);
    const md = readFileSync(join(sweepDir, "live-ratios.md"), "utf8");
    if (typeof report === "string") expect(md).toContain(report);
    else expect(md).toMatch(report);
  }, 60_000);

  it("never leaks raw wrangler D1 errors or Cloudflare account IDs into live-ratios.md", async () => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    mkdirSync(sweepDir, { recursive: true });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const exitCode = await runLiveReserveRatiosStep(sweepDir, root, process.env, () => ({
        status: 1,
        stdout: "",
        stderr: "A request to the Cloudflare API (/accounts/acct-secret-999/d1/database/db-1/query) failed.",
      }));
      expect(exitCode).toBe(1);
      const md = readFileSync(join(sweepDir, "live-ratios.md"), "utf8");
      expect(md).toBe("D1 read failed; see run log.\n");
      expect(md).not.toContain("acct-secret-999");
      expect(stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain("acct-secret-999");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("ignores expired reviews and haircuts when it checks live ratios", () => {
    const overlay = (reviewedAt: string, measuredAt: string) => ({ reviewedAt, collateralizationMeasurement: { measuredAt } });
    const [current, old] = ["2026-12-01", "2024-12-01"];
    const inForce = overlaysInForce(
      [overlay(current, current), overlay(current, old), overlay(old, old)] as never,
      Date.UTC(2026, 11, 24) / 1_000,
    );
    expect(inForce.map((row) => row.collateralizationMeasurement?.measuredAt)).toEqual([current, undefined]);
  });

  it("compacts huge multibyte reports cleanly under the 2MB compact queue budget", () => {
    const cwd = tempDir();
    const source = join(cwd, "agents/sweep");
    const queues = join(cwd, "agents/curation-queues");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "worklist.md"), "🪙".repeat(510_000));
    writeFileSync(join(source, "replay.json"), "{}");
    writeFileSync(join(source, "queue-command.log"), "diagnostic");

    buildCompactReviewQueues(source, queues);
    expect(readdirSync(queues)).toEqual(["worklist.md"]);
    expect(statSync(join(queues, "worklist.md")).size).toBeLessThan(2_000_000);
    const content = readFileSync(join(queues, "worklist.md"), "utf8");
    expect(content).toContain("Excerpt only");
    expect(content).not.toContain("\uFFFD");
  });

  it("cleans partial compact queues, skips upload, still publishes #945, and fails render when packing throws", async () => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    const queuesDir = join(dir, "agents/curation-queues");
    const ghOut = join(dir, "gh-out");
    const bodyOut = join(dir, "issue-body.md");
    mkdirSync(sweepDir, { recursive: true });
    mkdirSync(queuesDir, { recursive: true });
    // Pre-existing files in queuesDir (including stale summaries) must survive a packing failure
    // untouched and must never leak into the rendered #945 body.
    const staleQueueJson = JSON.stringify({
      snapshot: {},
      summary: { openItemCount: 999, claimGroupCount: 99, compiledFactItemCount: 99, supplementalScoreItemCount: 0, affectedStablecoinCount: 9 },
      coins: [{ assetId: "stale-coin", domains: { exit: 1 } }],
    });
    const staleSentinelJson = JSON.stringify({
      summary: { verdictCounts: { closed: 9, "still-open": 0, "replaced-adversely": 0, unverifiable: 0 }, admissionCounts: { verified: 0, failed: 0, unverifiable: 0 }, closure: { groupsWithOpenItems: 0, derivedFactsClosed: 0 } },
      inputs: { registry: { missingDataRegistryFingerprint: "stale-fp" }, closureEvidence: "stale" },
    });
    writeFileSync(join(queuesDir, "keep.txt"), "do-not-delete");
    writeFileSync(join(queuesDir, "missing-data-queue.json"), staleQueueJson);
    writeFileSync(join(queuesDir, "sentinel-summary.json"), staleSentinelJson);
    writeFileSync(join(sweepDir, "capture.json"), JSON.stringify({ clockSec: 1_790_000_000 }));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runCurationExpirySweepGenerate({
        sweepDir,
        queuesDir,
        repoRoot: root,
        githubOutputPath: ghOut,
        runner: () => ({ status: 0, stdout: "[]", stderr: "" }),
        runExpiryViews: () => ({ queue: 0, renewals: 0, calendar: 0 }),
        packQueues: (_src, dst) => {
          mkdirSync(dst, { recursive: true });
          writeFileSync(join(dst, "partial-queue.json"), "{}");
          throw new Error("compact queues exceed 1950000 byte budget");
        },
      });
      expect(readFileSync(join(queuesDir, "keep.txt"), "utf8")).toBe("do-not-delete");
      expect(readFileSync(join(queuesDir, "missing-data-queue.json"), "utf8")).toBe(staleQueueJson);
      expect(readFileSync(join(queuesDir, "sentinel-summary.json"), "utf8")).toBe(staleSentinelJson);
      expect(existsSync(join(queuesDir, "partial-queue.json"))).toBe(false);
      expect(readFileSync(ghOut, "utf8")).toContain("queues_ready=false");
      const workflowYaml = readFileSync(join(root, ".github/workflows/curation-weekly.yml"), "utf8");
      expect(workflowYaml).toContain("steps.generate.outputs.queues_ready == 'true'");
      const rendered = runCurationExpirySweepRender({
        sweepDir,
        queuesDir,
        bodyOut,
        env: { GITHUB_SHA: "abc", GITHUB_RUN_ID: "1" },
        githubOutputPath: ghOut,
      });
      expect(rendered.failed).toBe(true);
      expect(readFileSync(ghOut, "utf8")).toContain("body_ready=true");
      expect(rendered.body).toContain("Compact queue packing failed: compact queues exceed 1950000 byte budget");
      expect(rendered.body).toContain("Registry summary unavailable.");
      expect(rendered.body).toContain("Sentinel summary unavailable.");
      expect(rendered.body).not.toContain("stale-coin");
      expect(rendered.body).not.toContain("stale-fp");
      expect(existsSync(bodyOut)).toBe(true);
    } finally {
      stderrSpy.mockRestore();
      logSpy.mockRestore();
    }

    // Direct buildCompactReviewQueues stages in isolation so pre-existing large files in queuesDir
    // neither trigger false budget failures nor get deleted.
    const isolatedDir = tempDir();
    const isolatedSweep = join(isolatedDir, "sweep");
    const isolatedQueues = join(isolatedDir, "queues");
    mkdirSync(isolatedSweep, { recursive: true });
    mkdirSync(isolatedQueues, { recursive: true });
    const unrelatedFixture = Buffer.alloc(2_000_000, 0x61);
    writeFileSync(join(isolatedQueues, "unrelated-2mb.bin"), unrelatedFixture);
    writeFileSync(join(isolatedSweep, "worklist.md"), "# Worklist\n");
    buildCompactReviewQueues(isolatedSweep, isolatedQueues);
    expect(readFileSync(join(isolatedQueues, "unrelated-2mb.bin")).equals(unrelatedFixture)).toBe(true);
    expect(readFileSync(join(isolatedSweep, "worklist.md"), "utf8")).toBe("# Worklist\n");
    expect(readFileSync(join(isolatedQueues, "worklist.md"), "utf8")).toBe("# Worklist\n");
  });

  const RUN_URL = "https://github.com/example/pharos/actions/runs/1";
  const SPK = "susdc-spark";

  function publishIssue(report: string, failedStatus?: (typeof SWEEP_GENERATOR_IDS)[number]): { failed: boolean; body: string } {
    const dir = tempDir();
    const sweep = join(dir, "agents/sweep");
    const queues = join(dir, "agents/curation-queues");
    mkdirSync(sweep, { recursive: true });
    const writeSweep = (name: string, content: string) => writeFileSync(join(sweep, name), content);
    for (const file of ["live-withheld.md", "expiry-queue.md", "worklist.md"]) writeSweep(file, report);
    writeSweep("missing-data-registry.json", JSON.stringify({
      snapshot: {},
      stablecoins: [{ assetId: SPK, missingItems: [{ ownerDomain: "exit" }, { ownerDomain: "exit" }] }],
      summary: { openItemCount: 42, claimGroupCount: 8, compiledFactItemCount: 35, supplementalScoreItemCount: 7, affectedStablecoinCount: 6 },
    }));
    writeSweep("renewals-next-14-days.md", [
      "| Week (Mon) | Boundary (UTC date) | Renew by | Lead-time class | Family | Asset | Scope | Supply (USD) | Disposition |",
      "|---|---|---|---|---|---|---|---|---|",
      `| 2026-11-23 | 2026-11-24 | 2026-11-10 | execution | execution-review | ${SPK} | a | 100 | admitted |`,
      `| 2026-11-23 | 2026-11-25 | 2026-11-11 | execution | execution-review | ${SPK} | b | 100 | admitted |`,
    ].join("\n"));
    writeSweep("sentinel-resolutions.json", JSON.stringify({
      summary: {
        verdictCounts: { closed: 3, "still-open": 5, "replaced-adversely": 1, unverifiable: 7 },
        admissionCounts: { verified: 2, failed: 1, "not-applicable": 11, unverifiable: 3 },
        closure: { groups: 3, groupsWithOpenItems: 1, openItemsInClosedGroups: 2, derivedFactsClosed: 4 },
      },
      inputs: { registry: { missingDataRegistryFingerprint: "abc123", binding: { asOfIso: "2026-10-29T17:17:24.000Z" } }, closureEvidence: "replay-verified" },
    }));
    writeSweep("sentinel-resolutions.md", "Verdicts: closed 3 · still-open 5.\n");
    for (const name of ["replay", "worklist", "queue", "live-withheld", "missing-data-registry", "renewals", "calendar", "sentinel-resolutions"]) {
      writeSweep(`${name}-command.log`, `${name} diagnostic`);
    }
    writeSweep("live-ratios.md", "live ratio diagnostic");

    const statuses = Object.fromEntries(
      SWEEP_GENERATOR_IDS.map((id) => [id, id === failedStatus ? 7 : 0]),
    ) as SweepStatuses;
    writeSweep("statuses.json", JSON.stringify(statuses));
    buildCompactReviewQueues(sweep, queues);

    const outputPath = join(dir, "github-output");
    const bodyOut = join(dir, "body.md");
    const result = runCurationExpirySweepRender({
      sweepDir: sweep,
      queuesDir: queues,
      bodyOut,
      githubOutputPath: outputPath,
      todayUtc: "2026-12-28",
      env: {
        GITHUB_SHA: "test-sha",
        GITHUB_RUN_ID: "1",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "example/pharos",
        SNAPSHOT_URL: `${RUN_URL}/artifacts/2`,
        SNAPSHOT_STATUS: "success",
        RAW_URL: `${RUN_URL}/artifacts/3`,
        RAW_STATUS: "success",
      },
    });
    expect(readFileSync(outputPath, "utf8")).toContain("body_ready=true");
    return { failed: result.failed, body: readFileSync(bodyOut, "utf8") };
  }

  it("caps a huge single-line multibyte report at 60,000 UTF-8 bytes including its footer", () => {
    const { failed, body } = publishIssue(`## Dependencies\n${"🪙".repeat(40_000)}`);
    expect(failed).toBe(false);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(60_000);
    expect(body).not.toContain("\uFFFD");
    for (const text of [
      "output truncated to fit the 60,000-byte issue body budget",
      "Open task rows: **42**",
      "Command status: replay=0, worklist=0, expiry queue=0, live-withheld=0, missing-data registry=0.",
      "Process status: renewals (next 14 days)=0, renewal calendar=0, ledger sentinels=0, reserve ratios=0.",
      "## Reserve ratios below 1 and CDP collateralization drift",
      "live ratio diagnostic",
      "## Renewals due next 14 days (by UTC week)",
      `${SPK} — exit ×2`,
      `| 2026-11-23 | ${SPK} | execution-review | 2026-11-24 | 2026-11-10 | 2 |`,
      "/artifacts/3",
      "## Ledger sentinel check",
      "Closure-bookable claim groups: **3**",
      "Missing-data registry fingerprint: abc123",
    ]) {
      expect(body).toContain(text);
    }
    const sections = ["Open task rows", "Command status:", "Full downloadable reports", "## Renewals due next 14 days", "## Live-withheld"];
    for (let i = 1; i < sections.length; i++) {
      expect(body.indexOf(sections[i - 1]!)).toBeLessThan(body.indexOf(sections[i]!));
    }
    expect(body.endsWith(`Run: ${RUN_URL}\n`)).toBe(true);
  });

  it.each([["inside", ""], ["outside", "```\n"]])("keeps the truncation note and footer outside code when cut %s a fence", (_, prefix) => {
    const { failed, body } = publishIssue(`${prefix}## Dependencies\n${"x".repeat(80_000)}`);
    expect(failed).toBe(false);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(60_000);
    expect((body.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect(body).toContain("\n... output truncated to fit the 60,000-byte issue body budget; download the full artifact ...\n");
    expect(body.endsWith(`Run: ${RUN_URL}\n`)).toBe(true);
  });

  it.each(SWEEP_GENERATOR_IDS)("publishes diagnostics and fails the run when %s failed", (statusName) => {
    const { failed, body } = publishIssue("small report", statusName);
    expect(failed).toBe(true);
    for (const text of ["## Generation failures", "(status 7)", "diagnostic"]) {
      expect(body).toContain(text);
    }
  });

  it("derives 10d, 14d, and horizon views in-process from one replay and writes labelled partial queues on missing joins", () => {
    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    mkdirSync(sweepDir, { recursive: true });
    writeFileSync(join(sweepDir, "replay.json"), JSON.stringify({
      pipeline: {
        fixedInput: { clockSec: 1_793_059_200, liveReserveMap: {}, liveToFallbackCoins: [] },
        evaluatedSet: { assets: [] },
      },
    }));
    const result = generateInProcessExpiryViews(sweepDir, "45", 1_793_059_200 * 1_000);
    expect(result).toEqual({ queue: 1, renewals: 1, calendar: 1 });
    for (const file of ["expiry-queue.md", "renewals-next-14-days.md", "expiry-queue-calendar.md"]) {
      const path = join(sweepDir, file);
      expect(existsSync(path)).toBe(true);
      const md = readFileSync(path, "utf8");
      expect(md).toContain("Report status: **partial**");
      expect(md).toContain("## Census diagnostics");
    }
    expect(readFileSync(join(sweepDir, "queue-command.log"), "utf8")).toContain("replay-field-missing:pipeline.compiledFacts.assets");
  });

  it("renders unavailable placeholders cleanly when optional reports are absent", () => {
    const dir = tempDir();
    const body = renderSweepIssueBody({
      sweepDir: dir,
      queuesDir: dir,
      statuses: Object.fromEntries(SWEEP_GENERATOR_IDS.map((id) => [id, 0])) as SweepStatuses,
      env: { GITHUB_SHA: "abc", GITHUB_RUN_ID: "9", GITHUB_REPOSITORY: "example/pharos" },
      todayUtc: "2026-12-28",
    });
    expect(body).toContain("Registry summary unavailable.");
    expect(body).toContain("Renewal view unavailable.");
    expect(body).toContain("Sentinel summary unavailable.");
  });

  it("wires maintenance-candidates body rendering through the pure TS helper with UTF-8 budgeting", () => {
    const maintSteps: Step[] = workflow.jobs["maintenance-candidates"].steps;
    const pub = findStep(maintSteps, "publication");
    expect(pub.run).toContain("scripts/maintenance/render-maintenance-candidates-body.ts");
    expect(pub.run).not.toContain("sed -n");
    expect(workflow.jobs["maintenance-candidates"].permissions).toEqual({ contents: "read" });

    const dir = tempDir();
    const agentsDir = join(dir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "curation-digest-2026-12-28.md"), "# Old digest\n");
    writeFileSync(join(agentsDir, "curation-digest-2026-12-29.md"), "# Latest digest\n" + "🪙".repeat(20_000));
    writeFileSync(join(agentsDir, "annotation-candidates.md"), "- row 1\n");
    writeFileSync(join(agentsDir, "ai-summary-candidates.md"), "- summary 1\n");
    writeFileSync(
      join(agentsDir, "annotation-candidates.json"),
      JSON.stringify({
        collection: {
          status: "degraded",
          unresolvedGaps: [{ source: "depeg", since: "2026-12-01", until: "2026-12-29", pages: 2, note: "rate limit" }],
          missingSources: ["feed-x"],
        },
      }),
    );
    writeFileSync(join(agentsDir, "ai-summary-command.log"), "line1\nsummary failed\n");

    const ghOut = join(dir, "gh-out");
    const bodyOut = join(dir, "candidates.md");
    const errors: string[] = [];
    const result = runRenderMaintenanceCandidatesBody({
      agentsDir,
      bodyOut,
      githubOutputPath: ghOut,
      todayUtc: "2026-12-29",
      env: {
        GITHUB_SHA: "deadbeef",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "example/pharos",
        ANNOTATION_STATUS: "0",
        ANNOTATION_COLLECTION: "degraded",
        SUMMARY_STATUS: "2",
        DIGEST_STATUS: "0",
        SNAPSHOT_URL: "https://example.test/artifact",
        SNAPSHOT_STATUS: "success",
      },
      log: (line) => errors.push(line),
    });

    expect(result.failed).toBe(true);
    expect(Buffer.byteLength(result.body, "utf8")).toBeLessThanOrEqual(60_000);
    expect(result.body).not.toContain("\uFFFD");
    expect((result.body.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect(result.body).toContain("<!-- agent-maintenance-candidates -->");
    expect(result.body).toContain("## Annotation collection degraded");
    expect(result.body).toContain("unresolved window: depeg 2026-12-01 through 2026-12-29; 2 page(s); rate limit");
    expect(result.body).toContain("missing source: feed-x");
    expect(result.body).toContain("# Latest digest");
    expect(result.body).not.toContain("# Old digest");
    expect(result.body).toContain("Pre-launch and funding research remain manual");
    expect(readFileSync(ghOut, "utf8")).toBe("body_ready=true\nfailed=true\n");
    expect(errors).toHaveLength(2);

    const clean = renderMaintenanceCandidatesBody({
      agentsDir: join(dir, "empty"),
      todayUtc: "2026-12-29",
      env: {
        GITHUB_SHA: "abc",
        ANNOTATION_STATUS: "0",
        ANNOTATION_COLLECTION: "complete",
        SUMMARY_STATUS: "0",
        DIGEST_STATUS: "0",
      },
    });
    expect(clean.failed).toBe(false);
    expect(clean.body).toContain("Digest unavailable.");
    expect(clean.body).toContain("Queue unavailable.");
    expect(clean.body).not.toContain("## Generation failures");
  });

  it("terminates timed-out subprocess groups including TERM-ignoring descendants with redirected pipes and aborts Stage B registry child on sibling error", async () => {
    const started = Date.now();
    const timed = await DEFAULT_COMMAND_RUNNER({
      command: "sh",
      args: ["-c", "sleep 30 & wait"],
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 80,
      killGraceMs: 150,
    });
    const elapsedMs = Date.now() - started;
    expect(timed.timedOut).toBe(true);
    expect(timed.status).toBe(124);
    expect(elapsedMs).toBeLessThan(3_000);

    // Even in a standalone Node subprocess with no other active handles, keep
    // cleanup timers referenced until SIGKILL completes and the promise resolves.
    const pidDir = tempDir();
    const pidFile = join(pidDir, "descendant.pid");
    const standalone = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { DEFAULT_COMMAND_RUNNER } from "./scripts/maintenance/run-curation-expiry-sweep.ts";
const res = await DEFAULT_COMMAND_RUNNER({
  command: "sh",
  args: ["-c", "(trap '' TERM; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $! > \\"$PID_FILE\\"; exec sleep 30"],
  cwd: process.env.PID_DIR,
  env: process.env,
  timeoutMs: 120,
  killGraceMs: 150,
});
process.stdout.write(JSON.stringify({ status: res.status, timedOut: res.timedOut }));`,
      ],
      { cwd: root, env: { ...process.env, PID_FILE: pidFile, PID_DIR: pidDir }, encoding: "utf8", timeout: 10_000 },
    );
    expect(standalone.stderr).toBe("");
    expect(standalone.status).toBe(0);
    expect(JSON.parse(standalone.stdout.trim())).toEqual({ status: 124, timedOut: true });
    const descendantPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
    expect(() => process.kill(descendantPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));

    const dir = tempDir();
    const sweepDir = join(dir, "agents/sweep");
    const queuesDir = join(dir, "agents/curation-queues");
    mkdirSync(sweepDir, { recursive: true });
    writeFileSync(join(sweepDir, "capture.json"), JSON.stringify({ clockSec: 1_793_059_200 }));
    let registryAborted = false;
    let registrySettledBeforeThrow = false;
    await expect(
      runCurationExpirySweepGenerate({
        sweepDir,
        queuesDir,
        repoRoot: dir,
        renewalHorizon: "45",
        env: process.env,
        runner: (inv) => {
          if (inv.args.includes("safety-score-v9:missing-data-registry")) {
            return new Promise((resolve) => {
              inv.signal?.addEventListener("abort", () => {
                registryAborted = true;
                setTimeout(() => {
                  registrySettledBeforeThrow = true;
                  resolve({ status: 1, stdout: "", stderr: "aborted" });
                }, 20);
              }, { once: true });
            });
          }
          return { status: 0, stdout: "ok\n", stderr: "" };
        },
        runExpiryViews: () => {
          throw new Error("expiry view failed");
        },
      }),
    ).rejects.toThrow("expiry view failed");
    expect(registryAborted).toBe(true);
    expect(registrySettledBeforeThrow).toBe(true);
  });
});
