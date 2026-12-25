import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { overlaysInForce } from "../check-live-reserve-ratios";

type Step = { id?: string; name?: string; uses?: string; with?: Record<string, string | number>; run?: string; env?: Record<string, string>; if?: string; "continue-on-error"?: boolean; "timeout-minutes"?: number };
const root = resolve(import.meta.dirname, "../../..");
const workflow = parse(readFileSync(resolve(root, ".github/workflows/curation-expiry-sweep.yml"), "utf8"));
const steps: Step[] = workflow.jobs.sweep.steps;
const GENERATORS: Record<string, string> = {
  replay: "replay", worklist: "curation-worklist", queue: "expiry-queue", registry: "missing-data-registry",
  renewals: "expiry-queue", calendar: "expiry-queue", live_withheld: "live-withheld",
};
const REPORTS = [...Object.keys(GENERATORS), "sentinels", "ratios"];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "curation-sweep-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function findStep(id: string): Step {
  const found = steps.find((s) => s.id === id);
  if (!found) throw new Error(`Missing curation workflow step: ${id}`);
  return found;
}

function stepRun(id: string): string {
  const run = findStep(id).run;
  if (!run) throw new Error(`Missing curation workflow run step: ${id}`);
  return run;
}

function runStep(id: string, cwd: string, env?: NodeJS.ProcessEnv) {
  return spawnSync("bash", ["-c", stepRun(id)], { cwd, encoding: "utf8", ...(env ? { env } : {}) });
}

describe("curation sweep executable workflow contract", () => {
  it("isolates every generator and retains failure status after a timed-out report", () => {
    const collect = findStep("generate");
    expect(workflow.jobs.sweep["timeout-minutes"]).toBe(40);
    expect(findStep("live_withheld")["timeout-minutes"]).toBe(25);
    expect(stepRun("live_withheld")).toContain("--workers 3");
    expect(steps.indexOf(findStep("registry"))).toBeLessThan(steps.indexOf(findStep("live_withheld")));
    for (const [id, command] of Object.entries(GENERATORS)) expect(stepRun(id)).toContain(`npm run safety-score-v9:${command} --`);
    for (const id of REPORTS) {
      expect(findStep(id)["continue-on-error"]).toBe(true);
      expect(collect.env?.[`${id}_status`]).toBe(`\${{ steps.${id}.outputs.status || '1' }}`);
      expect(collect.run).toContain(`echo "${id}_status=$${id}_status" >> "$GITHUB_OUTPUT"`);
    }
    expect(collect.if).toContain("!cancelled()");
    const sentinels = findStep("sentinels");
    expect(sentinels["timeout-minutes"]).toBe(10);
    expect(sentinels.env?.NODE_OPTIONS).toBe("--max-old-space-size=12288");
    // A sentinel verdict on a missing or unbound registry is not a closure claim.
    expect(sentinels.if).toContain("steps.registry.outcome == 'success'");
    for (const flag of [
      "worker/scripts/check-safety-score-v9-ledger-sentinels.ts",
      "--registry agents/sweep/missing-data-registry.json",
      "--ledger .github/artifacts/safety-score-missing-data-reviewed-ledger/",
      "--replay agents/sweep/replay.json",
      "--output agents/sweep/sentinel-resolutions.json",
      "--markdown agents/sweep/sentinel-resolutions.md",
    ]) expect(sentinels.run).toContain(flag);
    const issue = findStep("publication");
    const upsert = steps.find((step) => step.uses === "$/.github/actions/upsert-incident-issue")!;
    expect(issue.run).toContain("Curation sweep incomplete");
    expect(upsert.with).toMatchObject({ key: "curation-expiry-sweep", "body-file": "${{ steps.publication.outputs.body }}" });
    // The sweep is process-only: a green run never writes the ledger or the repo.
    expect(issue.run).not.toContain("git push");
    expect(issue.run).not.toContain("gh pr merge");
  });

  it.each(Object.keys(GENERATORS))(
    "preserves %s failure through the successful tee", (id) => {
      const dir = tempDir();
      mkdirSync(join(dir, "agents/sweep"), { recursive: true });
      const npmPath = join(dir, "npm");
      writeFileSync(npmPath, "#!/bin/bash\necho generator-failed\nexit 17\n");
      chmodSync(npmPath, 0o755);
      const output = join(dir, "outputs");
      const result = runStep(id, dir, { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output, CLOCK_SEC: "1" });
      expect(result.status).toBe(17);
      expect(readFileSync(output, "utf8")).toBe("status=17\n");
      expect(result.stdout).toContain("generator-failed");
    },
  );

  // Runs the real step and check; only the Wrangler read is a stub.
  const UNAVAIL = "live-ratios-unavailable";
  it.each([
    ["lists nothing for a clean set", [1], 0, 0, "1 current ratios checked, 0 below-1 to review"],
    ["lists a low ratio without failing", [0.5], 0, 0, "usdc-circle: live ratio 0.5"],
    ["lists CDP drift without failing", [3.5], 0, 0, "bold-liquity: CDP collateralization drift (ratio-divergence", "bold-liquity"],
    ["does not call a retained snapshot live", [1], 10, 0, /0 current ratios checked, 0 below-1.*Without admitted evidence, so they prove nothing about today: usdc-circle 1 \(stale; fetched/s],
    ["fails on empty rows", [], 0, 1, UNAVAIL],
    ["fails on a boolean ratio, even in a rejected snapshot", [true], 0, 1, UNAVAIL],
    ["fails on a row without columns", [undefined], 0, 1, UNAVAIL],
  ])("live reserve ratios: %s", (_, ratios, ageDays, status, report, coinId = "usdc-circle") => {
    const dir = tempDir();
    for (const path of ["agents/sweep", "worker"]) mkdirSync(join(dir, path), { recursive: true });
    const config = WORKER_TRACKED_META_BY_ID.get(coinId)!.liveReservesConfig!;
    const at = Math.floor(Date.now() / 1_000) - ageDays * 86_400;
    const results = ratios.map((collateralizationRatio) => collateralizationRatio === undefined ? {} : ({
      stablecoin_id: coinId, source: config.adapter, config_fingerprint: computeLiveReserveConfigFingerprint(config),
      fetched_at: at, last_success_at: at, attempt_id: "a", last_success_attempt_id: "a", slices: collateralizationRatio === true ? "[]" : '[{"name":"Cash","pct":100,"risk":"low"}]',
      metadata: JSON.stringify({ freshnessMode: coinId === "bold-liquity" ? "not-applicable" : "verified", sourceTimestamp: at, collateralizationRatio }),
    }));
    writeFileSync(join(dir, "npx"), `#!/bin/bash
[ "$2" = wrangler ] && { echo '${JSON.stringify([{ success: true, results }])}'; exit; }
args=("\${@/#agents/$PWD/agents}"); cd "$ROOT"; export PATH="$REAL_PATH"; exec npx "\${args[@]}"\n`, { mode: 0o755 });
    const output = join(dir, "outputs");
    const result = runStep("ratios", dir, { ...process.env, ROOT: root, REAL_PATH: process.env.PATH, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output });
    expect(result.status, result.stdout + result.stderr).toBe(status);
    expect(readFileSync(output, "utf8")).toBe(`status=${status}\n`);
    const md = readFileSync(join(dir, "agents/sweep/live-ratios.md"), "utf8");
    if (typeof report === "string") expect(md).toContain(report);
    else expect(md).toMatch(report);
  }, 60_000);

  it("ignores expired reviews and haircuts when it checks live ratios", () => {
    const overlay = (reviewedAt: string, measuredAt: string) => ({ reviewedAt, collateralizationMeasurement: { measuredAt } });
    const [current, old] = ["2026-12-01", "2024-12-01"];
    const inForce = overlaysInForce(
      [overlay(current, current), overlay(current, old), overlay(old, old)] as never, Date.UTC(2026, 11, 24) / 1_000);
    expect(inForce.map((row) => row.collateralizationMeasurement?.measuredAt)).toEqual([current, undefined]);
  });

  it("opts the scheduled capture into the current-input guard before emitting the replay clock", () => {
    const run = stepRun("capture");
    for (const token of ["--exact-cache-export agents/sweep/capture.raw.json", "--normalized-only --require-current", "set -euo pipefail", "SELECT value FROM cache"])
      expect(run).toContain(token);
    expect(run.indexOf("--require-current")).toBeLessThan(run.indexOf("clock_sec="));
    // Acquisition failure stops the job before any report publication, and the
    // replay keeps the capture's original clock as the published-at pin.
    expect(findStep("capture")["continue-on-error"]).toBeUndefined();
    expect(findStep("replay").env?.CLOCK_SEC).toBe("${{ steps.capture.outputs.clock_sec }}");
    expect(stepRun("replay")).toContain('--published-at "$CLOCK_SEC"');
  });

  it("retains every report and command log even when a generator fails", () => {
    const upload = findStep("snapshots"), raw = findStep("raw"), issue = findStep("publication");
    const upsert = steps.find((step) => step.uses === "$/.github/actions/upsert-incident-issue")!;
    expect(upload.with).toMatchObject({ name: "curation-queues", path: "agents/curation-queues/", "if-no-files-found": "error", "retention-days": 30 });
    expect(raw.with).toMatchObject({ name: "curation-replay-raw", path: "agents/curation-replay-raw.tar.gz", "compression-level": 0, "retention-days": 7 });
    for (const step of [upload, raw]) expect(step.if).toContain("always()");
    expect(steps.indexOf(upload)).toBeLessThan(steps.indexOf(issue));
    expect(steps.indexOf(issue)).toBeLessThan(steps.indexOf(upsert));
    expect(issue.if).toBe("always() && steps.generate.outcome == 'success'");
    expect(upsert.if).toBe("always() && steps.publication.outputs.body != ''");
    expect(issue.env).toMatchObject({
      SNAPSHOT_URL: "${{ steps.snapshots.outputs.artifact-url }}",
      SNAPSHOT_STATUS: "${{ steps.snapshots.outcome }}",
      RAW_URL: "${{ steps.raw.outputs.artifact-url }}",
    });
    const cwd = tempDir(), source = join(cwd, "agents/sweep"), queues = join(cwd, "agents/curation-queues");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "worklist.md"), "🪙".repeat(510_000));
    writeFileSync(join(source, "replay.json"), "{}");
    writeFileSync(join(source, "queue-command.log"), "diagnostic");
    for (const step of ["compact", "archive"]) {
      const result = runStep(step, cwd);
      expect(result.status, result.stderr).toBe(0);
    }
    expect(readdirSync(queues)).toEqual(["worklist.md"]);
    expect(statSync(join(queues, "worklist.md")).size).toBeLessThan(2_000_000);
    expect(readFileSync(join(queues, "worklist.md"), "utf8")).toContain("Excerpt only");
    const files = spawnSync("tar", ["-tzf", raw.with!.path as string], { cwd, encoding: "utf8" }).stdout;
    for (const file of readdirSync(source)) expect(files).toContain(file);
  });

  const RUN_URL = "https://github.com/example/pharos/actions/runs/1", SPK = "susdc-spark";

  function publishIssue(report: string, failedStatus?: string): { status: number | null; body: string } {
    const dir = tempDir(), sweep = join(dir, "agents/sweep");
    mkdirSync(sweep, { recursive: true });
    const writeSweep = (name: string, content: string) => writeFileSync(join(sweep, name), content);
    for (const file of ["live-withheld.md", "expiry-queue.md", "worklist.md"]) writeSweep(file, report);
    writeSweep("missing-data-registry.json", JSON.stringify({
      snapshot: {}, stablecoins: [{ assetId: SPK, missingItems: [{ ownerDomain: "exit" }, { ownerDomain: "exit" }] }],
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
    for (const name of ["replay", "worklist", "queue", "live-withheld", "missing-data-registry", "renewals", "calendar", "sentinel-resolutions"])
      writeSweep(`${name}-command.log`, `${name} diagnostic`);
    writeSweep("live-ratios.md", "live ratio diagnostic");
    const compact = runStep("compact", dir);
    expect(compact.status, compact.stderr).toBe(0);
    const outputPath = join(dir, "github-output");
    const result = runStep("publication", dir, {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: outputPath,
      GITHUB_SHA: "test-sha", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "example/pharos",
      SNAPSHOT_URL: `${RUN_URL}/artifacts/2`, SNAPSHOT_STATUS: "success",
      RAW_URL: `${RUN_URL}/artifacts/3`, RAW_STATUS: "success",
      ...Object.fromEntries(REPORTS.map((id) => [`${id.toUpperCase()}_STATUS`, "0"])),
      ...(failedStatus ? { [`${failedStatus.toUpperCase()}_STATUS`]: "7" } : {}),
    });
    expect(result.stderr).toBe("");
    const bodyFile = readFileSync(outputPath, "utf8").split("\n").find((line) => line.startsWith("body="))?.slice(5);
    if (!bodyFile) throw new Error("Missing body output from publication step");
    try { return { status: result.status, body: readFileSync(bodyFile, "utf8") }; } finally { rmSync(bodyFile, { force: true }); }
  }

  it("caps a huge single-line multibyte report at 60,000 UTF-8 bytes including its footer", () => {
    const { status, body } = publishIssue(`## Dependencies\n${"🪙".repeat(40_000)}`);
    expect(status).toBe(0);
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
    ]) expect(body).toContain(text);
    const sections = ["Open task rows", "Command status:", "Full downloadable reports", "## Renewals due next 14 days", "## Live-withheld"];
    for (let i = 1; i < sections.length; i++) expect(body.indexOf(sections[i - 1]!)).toBeLessThan(body.indexOf(sections[i]!));
    expect(body.endsWith(`Run: ${RUN_URL}\n`)).toBe(true);
  });

  it.each([["inside", ""], ["outside", "```\n"]])("keeps the truncation note and footer outside code when cut %s a fence", (_, prefix) => {
    const { status, body } = publishIssue(`${prefix}## Dependencies\n${"x".repeat(80_000)}`);
    expect(status).toBe(0);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(60_000);
    // Complete excerpts before the cut keep their fences paired; a cut inside a
    // fence is closed before the marker, so the marker and footer stay outside code.
    expect((body.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect(body).toContain("\n... output truncated to fit the 60,000-byte issue body budget; download the full artifact ...\n");
    expect(body.endsWith(`Run: ${RUN_URL}\n`)).toBe(true);
  });

  it.each(REPORTS)("publishes diagnostics and fails the run when %s failed", (statusName) => {
    const { status, body } = publishIssue("small report", statusName);
    expect(status).toBe(1);
    for (const text of ["## Generation failures", "(status 7)", "diagnostic"]) expect(body).toContain(text);
  });

  it("writes a labelled partial queue and exits nonzero when a required replay join is missing", () => {
    const dir = tempDir();
    const replayPath = join(dir, "replay.json");
    const outputPath = join(dir, "expiry-queue.md");
    writeFileSync(replayPath, JSON.stringify({
      pipeline: { fixedInput: { clockSec: 1_793_059_200, liveReserveMap: {}, liveToFallbackCoins: [] }, evaluatedSet: { assets: [] } },
    }));
    const result = spawnSync(process.execPath,
      ["--import", "tsx", "worker/scripts/list-curation-expiry-queue.ts", "--replay", replayPath, "--output", outputPath],
      { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("replay-field-missing:pipeline.compiledFacts.assets");
    expect(existsSync(outputPath)).toBe(true);
    const markdown = readFileSync(outputPath, "utf8");
    expect(markdown).toContain("Report status: **partial**");
    expect(markdown).toContain("## Census diagnostics");
  }, 120_000);
});
