import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshPagesReleaseData, shouldFailReleaseRefresh, type ReleaseRefreshDependencies } from "../maintenance/refresh-pages-release-data.ts";
import { SnapshotIntegrityError } from "../lib/sync-from-api";
import * as commandRunner from "../lib/command-runner.mts";
import { localBin } from "../lib/local-bin.mts";
import { PUBLIC_DATASETS_REQUIRE_CURRENT_SAFETY } from "../lib/public-dataset-projections";
import { runPagesReleaseChecks } from "../maintenance/run-pages-release-checks.ts";
import type { NpmScriptCommand } from "../lib/command-runner.mts";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { checkWorkerPackage } from "../ci/check-worker-package.ts";
import { runReleaseRehearsal } from "../maintenance/run-release-rehearsal.ts";
import { diffSitemaps, planPing, sendBatches } from "../ci/indexnow-ping.mjs";
import { openAutomatedRefreshPr } from "../ci/open-automated-refresh-pr";

const tempDirs: string[] = [];

function fixture() {
  const repoRoot = mkdtempSync(join(tmpdir(), "pages-release-refresh-test-"));
  tempDirs.push(repoRoot);
  for (const dir of ["data/depeg-events", "public/datasets", "src/lib/datasets"]) mkdirSync(join(repoRoot, dir), { recursive: true });
  writeFileSync(join(repoRoot, "data/digests.json"), JSON.stringify([{ id: 1 }, { id: 2 }]));
  writeFileSync(join(repoRoot, "data/depeg-events/index.json"), JSON.stringify([{ id: "old" }]));
  writeFileSync(join(repoRoot, "public/datasets/latest.json"), "committed\n");
  writeFileSync(join(repoRoot, "public/_redirects"), [
    "/candidate-authored /keep-me 301", "# BEGIN GENERATED PUBLIC DATASET ALIASES",
    "/datasets/top-stablecoins/latest.json /datasets/top-stablecoins/2026-10-18.json 200",
    "# END GENERATED PUBLIC DATASET ALIASES", "/another-authored /also-keep 302", "",
  ].join("\n"));
  writeFileSync(join(repoRoot, "src/lib/datasets/public-dataset-current.ts"),
    'import current from "../../../public/datasets/top-stablecoins/2026-10-18.json";\nexport { current };\n');
  return { repoRoot, refreshDir: join(repoRoot, "refresh"), summaryPath: join(repoRoot, "summary.md") };
}

const ok = (output = "") => Promise.resolve({ status: 0, aborted: false, output });
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v));
const run = (p: ReturnType<typeof fixture>, dependencies: Partial<ReleaseRefreshDependencies>, extra: Partial<Parameters<typeof refreshPagesReleaseData>[0]> = {}) =>
  refreshPagesReleaseData({ ...p, dependencies, env: { NODE_ENV: "test" }, ...extra });
const makeSnapshot = (snapshotDate: string) => ({
  snapshotDate, generatedAt: 1_779_000_000, methodologyVersions: {},
  stablecoins: [{ id: "usdc-circle", name: "USD Coin", symbol: "USDC", pegType: "peggedUSD", pegMechanism: "fiat-backed", price: 1, circulating: { peggedUSD: 1 }, chains: ["ethereum"] }],
  reportCards: null, dews: [], liquidity: [],
});

function concurrencyBarrier(parties: number) {
  let arrived = 0, release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  return async () => { if (++arrived >= parties) release(); await gate; };
}

describe("Pages release data refresh", () => {
  beforeEach(() => { vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it("requires current Safety before a prior-date release can replace the latest bundle", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-19T12:00:00Z"));
    const spawn = vi.spyOn(commandRunner, "runSpawnCommand").mockResolvedValue({
      status: 1, aborted: false, output: "Safety publication identity does not match the envelope identity\n",
    });
    const p = fixture(), redirects = readFileSync(join(p.repoRoot, "public/_redirects"));
    const result = await run(p, { digests: () => ok(), depegEvents: () => ok() });
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ executable: localBin("tsx"), args: ["scripts/maintenance/generate-public-datasets.ts", "--repoint-current"] }),
      { PUBLIC_DATASETS_DATE: "2026-10-18", [PUBLIC_DATASETS_REQUIRE_CURRENT_SAFETY]: "1" },
    );
    expect(result.publicDatasets).toMatchObject({ ok: false, rolledBack: true, durationMs: expect.any(Number) });
    expect(result.digests.durationMs).toEqual(expect.any(Number));
    expect(result.depegEvents.durationMs).toEqual(expect.any(Number));
    expect(readFileSync(join(p.repoRoot, "public/_redirects"))).toEqual(redirects);
    expect(readFileSync(join(p.repoRoot, "public/datasets/latest.json"), "utf8")).toBe("committed\n");
  });

  it("prefetches immutable snapshots concurrently and falls back cleanly when prefetch fails", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-19T12:00:00Z"));
    const p = fixture(), barrier = concurrencyBarrier(3), snap = join(p.refreshDir, "prefetched-snapshot.json");
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://site-api.pharos.watch/api/snapshots/2026-10-18.json");
      expect(new Headers(init?.headers).get("X-Pharos-Site-Proxy-Secret")).toBe("site-secret");
      await barrier();
      return Response.json(makeSnapshot("2026-10-18"));
    }));
    const spawn = vi.spyOn(commandRunner, "runSpawnCommand").mockImplementation(async () => {
      expect(readJson(join(p.repoRoot, "data/depeg-events/index.json"))).toEqual([{ id: "new" }]);
      return { status: 0, aborted: false, output: "ok\n" };
    });
    const res = await run(p, {
      digests: async () => { await barrier(); return ok(); },
      depegEvents: async ({ outputPath }) => { await barrier(); writeJson(outputPath!, [{ id: "new" }]); return ok(); },
    }, { env: { NODE_ENV: "test", PUBLIC_DATASETS_API_URL: "https://site-api.pharos.watch", SITE_API_SHARED_SECRET: "site-secret" } });
    expect(res.publicDatasets).toMatchObject({ ok: true, rolledBack: false, durationMs: expect.any(Number) });
    expect(existsSync(snap)).toBe(true);
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ executable: localBin("tsx"), args: ["scripts/maintenance/generate-public-datasets.ts", "--repoint-current", "--snapshot-file", snap] }),
      { PUBLIC_DATASETS_DATE: "2026-10-18", [PUBLIC_DATASETS_REQUIRE_CURRENT_SAFETY]: "1" },
    );

    const p2 = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    spawn.mockClear().mockResolvedValue({ status: 0, aborted: false, output: "fallback\n" });
    const res2 = await run(p2, { digests: () => ok(), depegEvents: () => ok() }, {
      env: { NODE_ENV: "test", PUBLIC_DATASETS_API_URL: "https://site-api.pharos.watch", PUBLIC_DATASETS_DATE: "2026-10-15" },
    });
    expect(res2.publicDatasets.ok).toBe(true);
    expect(existsSync(join(p2.refreshDir, "prefetched-snapshot.json"))).toBe(false);
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ executable: localBin("tsx"), args: ["scripts/maintenance/generate-public-datasets.ts"] }),
      { PUBLIC_DATASETS_DATE: "2026-10-15" },
    );
  });

  it("isolates a digest producer failure from successful depeg and dataset refreshes", async () => {
    const p = fixture();
    const result = await run(p, {
      digests: () => Promise.resolve({ status: 7, aborted: false, output: "digest failed\n" }),
      depegEvents: ({ outputPath }) => { writeJson(outputPath!, [{ id: "new" }]); return ok("depeg ok\n"); },
      publicDatasets: () => ok("datasets ok\n"),
      rollbackPublicDatasets: vi.fn(() => ok()),
    }, { env: { GITHUB_STEP_SUMMARY: p.summaryPath, NODE_ENV: "test" } });
    expect([result.digests.ok, result.depegEvents.ok, result.publicDatasets.ok]).toEqual([false, true, true]);
    expect(readJson(join(p.repoRoot, "data/digests.json"))).toHaveLength(2);
    expect(readJson(join(p.repoRoot, "data/depeg-events/index.json"))).toEqual([{ id: "new" }]);
    expect(readFileSync(p.summaryPath, "utf8")).toContain("- Digest refresh: false (2 entries)");
  });

  it("rejects a successful digest refresh when its row count shrinks", async () => {
    const p = fixture();
    const result = await run(p, {
      digests: ({ outputPath }) => { writeJson(outputPath!, [{ id: 1 }]); return ok(); },
      depegEvents: () => ok(), publicDatasets: () => ok(),
    });
    expect(shouldFailReleaseRefresh(result)).toBe(true);
    expect(result.digests).toMatchObject({ ok: false, refreshedCount: 1, shrinkRejected: true });
    expect(readJson(join(p.repoRoot, "data/digests.json"))).toHaveLength(2);
  });

  it("retains every committed depeg shard when pagination fails its integrity ceiling", async () => {
    const p = fixture(), shardPath = join(p.repoRoot, "data/depeg-events/2025.json"), indexPath = join(p.repoRoot, "data/depeg-events/index.json");
    writeJson(shardPath, [{ id: "historical" }]);
    const origIdx = readFileSync(indexPath, "utf8"), origShard = readFileSync(shardPath, "utf8");
    const result = await run(p, {
      digests: () => ok(),
      depegEvents: async () => { throw new SnapshotIntegrityError("Depeg pagination reached its safety ceiling with an outstanding cursor"); },
      publicDatasets: () => { expect(readFileSync(indexPath, "utf8")).toBe(origIdx); expect(readFileSync(shardPath, "utf8")).toBe(origShard); return ok(); },
    });
    expect(result.depegEvents.ok).toBe(false);
    expect(readFileSync(indexPath, "utf8")).toBe(origIdx);
    expect(readFileSync(shardPath, "utf8")).toBe(origShard);
    expect(readFileSync(join(p.refreshDir, "depeg.log"), "utf8")).toContain("using committed depeg snapshot");
  });

  it("rolls public datasets back without undoing successful snapshot refreshes", async () => {
    const p = fixture(), datasetPath = join(p.repoRoot, "public/datasets/latest.json");
    const rollback = vi.fn(() => { writeFileSync(datasetPath, "committed\n"); return ok("rolled back\n"); });
    const result = await run(p, {
      digests: ({ outputPath }) => { writeJson(outputPath!, [{ id: 1 }, { id: 2 }, { id: 3 }]); return ok(); },
      depegEvents: ({ outputPath }) => { writeJson(outputPath!, [{ id: "new" }]); return ok(); },
      publicDatasets: () => { writeFileSync(datasetPath, "partial\n"); return Promise.resolve({ status: 1, aborted: false, output: "dataset failed\n" }); },
      rollbackPublicDatasets: rollback,
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(result.publicDatasets).toMatchObject({ ok: false, rolledBack: true });
    expect(readFileSync(datasetPath, "utf8")).toBe("committed\n");
    expect(readJson(join(p.repoRoot, "data/digests.json"))).toHaveLength(3);
    expect(readJson(join(p.repoRoot, "data/depeg-events/index.json"))).toEqual([{ id: "new" }]);
  });

  it.each(["dated files", "aliases", "current module"] as const)("restores the complete pre-refresh bundle after failure following %s", async (boundary) => {
    const p = fixture(), topicDir = join(p.repoRoot, "public/datasets/top-stablecoins");
    mkdirSync(topicDir);
    const oldFiles = ["2026-07-01.json", "2026-10-18.csv", "2026-10-18.json", "2026-10-18.ndjson"];
    for (const name of oldFiles) writeFileSync(join(topicDir, name), `original ${name}\n`);
    const redirectsPath = join(p.repoRoot, "public/_redirects"), currentPath = join(p.repoRoot, "src/lib/datasets/public-dataset-current.ts");
    const prevRedirects = readFileSync(redirectsPath), prevCurrent = readFileSync(currentPath);
    const result = await run(p, {
      digests: ({ outputPath }) => { writeJson(outputPath!, [{ id: 1 }, { id: 2 }, { id: 3 }]); return ok(); },
      depegEvents: ({ outputPath }) => { writeJson(outputPath!, [{ id: "new" }]); return ok(); },
      publicDatasets: async () => {
        for (const ext of ["csv", "json", "ndjson"]) {
          writeFileSync(join(topicDir, `2026-10-19.${ext}`), `new ${ext}\n`);
          writeFileSync(join(topicDir, `2026-10-18.${ext}`), "overwritten\n");
        }
        rmSync(join(topicDir, "2026-07-01.json"));
        writeFileSync(join(p.repoRoot, "public/datasets/latest.json"), "partial\n");
        if (boundary === "dated files") throw new Error("dated write fault");
        writeFileSync(redirectsPath, prevRedirects.toString().replaceAll("2026-10-18", "2026-10-19"));
        if (boundary === "aliases") throw new Error("alias write fault");
        writeFileSync(currentPath, prevCurrent.toString().replaceAll("2026-10-18", "2026-10-19"));
        throw new Error("current module write fault");
      },
    });
    expect(result.publicDatasets).toMatchObject({ ok: false, rolledBack: true });
    expect(shouldFailReleaseRefresh(result)).toBe(false);
    expect(readdirSync(join(p.repoRoot, "public/datasets")).sort()).toEqual(["latest.json", "top-stablecoins"]);
    expect(readdirSync(topicDir).sort()).toEqual(oldFiles);
    for (const name of oldFiles) expect(readFileSync(join(topicDir, name), "utf8")).toBe(`original ${name}\n`);
    expect(readFileSync(join(p.repoRoot, "public/datasets/latest.json"), "utf8")).toBe("committed\n");
    expect(readFileSync(redirectsPath)).toEqual(prevRedirects);
    expect(readFileSync(currentPath)).toEqual(prevCurrent);
    expect(readJson(join(p.repoRoot, "data/digests.json"))).toHaveLength(3);
    expect(readJson(join(p.repoRoot, "data/depeg-events/index.json"))).toEqual([{ id: "new" }]);
  });

  it("removes newly created bundle targets when the pre-refresh workspace had none", async () => {
    const p = fixture(), targets = ["public/datasets", "public/_redirects", "src/lib/datasets/public-dataset-current.ts"];
    for (const t of targets) rmSync(join(p.repoRoot, t), { recursive: true, force: true });
    const result = await run(p, {
      digests: () => ok(), depegEvents: () => ok(),
      publicDatasets: async () => {
        mkdirSync(join(p.repoRoot, "public/datasets"));
        writeFileSync(join(p.repoRoot, "public/datasets/new.json"), "partial\n");
        writeFileSync(join(p.repoRoot, "public/_redirects"), "/new /missing 200\n");
        writeFileSync(join(p.repoRoot, "src/lib/datasets/public-dataset-current.ts"), "partial\n");
        return { status: 1, aborted: false };
      },
    });
    expect(result.publicDatasets).toMatchObject({ ok: false, rolledBack: true });
    for (const t of targets) expect(existsSync(join(p.repoRoot, t))).toBe(false);
  });

  it.each(["digests", "depegEvents"] as const)("isolates a rejected %s promise and persists the result", async (failed) => {
    const p = fixture(), digestPath = join(p.repoRoot, "data/digests.json"), depegPath = join(p.repoRoot, "data/depeg-events/index.json");
    const failedPath = failed === "digests" ? digestPath : depegPath, original = readFileSync(failedPath);
    const datasetPath = join(p.repoRoot, "public/datasets/latest.json"), resultPath = join(p.repoRoot, "custom-result.json");
    const result = await run(p, {
      digests: async ({ outputPath }) => { writeJson(outputPath!, [{ id: 3 }, { id: 4 }]); if (failed === "digests") throw new Error("producer sentinel"); return ok(); },
      depegEvents: async ({ outputPath }) => { writeJson(outputPath!, [{ id: "new" }]); if (failed === "depegEvents") throw new Error("producer sentinel"); return ok(); },
      publicDatasets: () => { writeFileSync(datasetPath, "refreshed\n"); return ok(); },
    }, { resultPath });
    expect(result[failed].ok).toBe(false);
    expect(shouldFailReleaseRefresh(result)).toBe(failed === "digests");
    expect(result[failed === "digests" ? "depegEvents" : "digests"].ok).toBe(true);
    expect(readFileSync(failedPath)).toEqual(original);
    expect(readJson(failed === "digests" ? depegPath : digestPath)).toEqual(failed === "digests" ? [{ id: "new" }] : [{ id: 3 }, { id: 4 }]);
    expect(result.publicDatasets).toMatchObject({ ok: true, rolledBack: false });
    expect(readFileSync(datasetPath, "utf8")).toBe("refreshed\n");
    expect(result.resultPath).toBe(resultPath);
    expect(readJson(resultPath)).toEqual(result);
    expect(readFileSync(join(p.refreshDir, failed === "digests" ? "digest.log" : "depeg.log"), "utf8")).toContain("producer sentinel");
  });

  it("reports a failed rollback without claiming the partial dataset was restored", async () => {
    const p = fixture(), datasetPath = join(p.repoRoot, "public/datasets/latest.json");
    const result = await run(p, {
      digests: () => ok(), depegEvents: () => ok(),
      publicDatasets: () => { writeFileSync(datasetPath, "partial\n"); return Promise.resolve({ status: 1, aborted: false }); },
      rollbackPublicDatasets: () => Promise.resolve({ status: 2, aborted: false, output: "rollback sentinel\n" }),
    });
    expect(result.publicDatasets).toMatchObject({ ok: false, rolledBack: false });
    expect(shouldFailReleaseRefresh(result)).toBe(true);
    expect(readFileSync(datasetPath, "utf8")).toBe("partial\n");
    expect(readJson(result.resultPath)).toEqual(result);
    expect(readFileSync(join(p.refreshDir, "datasets.log"), "utf8")).toContain("rollback sentinel");
  });

  it("still blocks release when all producers fail even after a complete dataset rollback", async () => {
    const failed = async () => ({ status: 1, aborted: false });
    const result = await run(fixture(), { digests: failed, depegEvents: failed, publicDatasets: failed });
    expect([result.digests.ok, result.depegEvents.ok]).toEqual([false, false]);
    expect(result.publicDatasets).toMatchObject({ ok: false, rolledBack: true });
    expect(shouldFailReleaseRefresh(result)).toBe(true);
  });

  it("refreshes both snapshots concurrently and defers public datasets until they land", async () => {
    const p = fixture(), datasetPath = join(p.repoRoot, "public/datasets/latest.json"), bothStarted = concurrencyBarrier(2), order: string[] = [];
    const result = await run(p, {
      digests: async ({ outputPath }) => { order.push("digests:start"); await bothStarted(); writeJson(outputPath!, [{ id: 1 }, { id: 2 }, { id: 3 }]); order.push("digests:settled"); return ok(); },
      depegEvents: async ({ outputPath }) => { order.push("depeg:start"); await bothStarted(); writeJson(outputPath!, [{ id: "new" }]); order.push("depeg:settled"); return ok(); },
      publicDatasets: () => {
        order.push("datasets:start");
        writeJson(datasetPath, { depegEvents: readJson(join(p.repoRoot, "data/depeg-events/index.json")), digests: readJson(join(p.repoRoot, "data/digests.json")) });
        return ok();
      },
    });
    expect([...order.slice(0, 2)].sort()).toEqual(["depeg:start", "digests:start"]);
    expect(order).toHaveLength(5);
    expect(order[4]).toBe("datasets:start");
    expect(readJson(datasetPath)).toEqual({ depegEvents: [{ id: "new" }], digests: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    expect(result.digests).toMatchObject({ ok: true, refreshedCount: 3, durationMs: expect.any(Number) });
    expect(result.depegEvents).toMatchObject({ ok: true, durationMs: expect.any(Number) });
    expect(result.publicDatasets).toMatchObject({ ok: true, rolledBack: false, durationMs: expect.any(Number) });
  });
});

describe("Pages artifact gate results", () => {
  it("runs all four gates in parallel and reports each independent outcome when one fails", async () => {
    const report = vi.fn();
    const runCommandImpl = vi.fn(async (command: NpmScriptCommand) => command.scriptName === "check:build-size" ? 1 : 0);
    expect(await runPagesReleaseChecks({ runCommandImpl, report, readSnapshots: () => [] })).toBe(1);
    expect(runCommandImpl.mock.calls.map(([command]) => command.scriptName)).toEqual([
      "check:feature-flag-inlining", "check:build-size", "check:phishing-signatures", "seo:check",
    ]);
    expect(report.mock.calls[0][0]).toContain("| build-size / CSS integrity | npm run check:build-size | failed | exit 1 |");
    expect(report.mock.calls[0][0]).toContain("| SEO / published archive continuity | npm run seo:check | passed | exit 0 |");
  });

  it("starts all four artifact gates concurrently and names a failing SEO gate", async () => {
    const report = vi.fn();
    const started: string[] = [];
    const pending: Array<() => void> = [];
    const promise = runPagesReleaseChecks({ report, readSnapshots: () => [], runCommandImpl: async (command) => {
      started.push(command.scriptName);
      if (command.scriptName === "seo:check") return 1;
      await new Promise<void>((resolve) => pending.push(resolve));
      return 0;
    } });
    expect(started).toEqual(["check:feature-flag-inlining", "check:build-size", "check:phishing-signatures", "seo:check"]);
    for (const resolve of pending) resolve();
    expect(await promise).toBe(1);
    expect(report.mock.calls[0][0]).toContain("| SEO / published archive continuity | npm run seo:check | failed | exit 1 |");
    expect(report.mock.calls[0][0]).toContain("| build-size / CSS integrity | npm run check:build-size | passed | exit 0 |");
  });

  it("passes only when all artifact gates pass", async () => {
    const report = vi.fn();
    const runCommandImpl = vi.fn(async (_command: NpmScriptCommand) => 0);
    expect(await runPagesReleaseChecks({ runCommandImpl, report, readSnapshots: () => [] })).toBe(0);
    expect(runCommandImpl).toHaveBeenCalledTimes(4);
    expect(report.mock.calls[0][0]).not.toContain("| failed |");
    expect(report.mock.calls[0][0]).not.toContain("| skipped |");
    expect(report.mock.calls[0][0]).toContain("| Snapshot producer age | local generated detail snapshots | advisory |");
    expect(report.mock.calls[0][0]).toContain("above UI stale budget 120 min:");
  });

  it("keeps unavailable snapshot-age evidence advisory rather than claiming freshness or changing the gate outcome", async () => {
    const report = vi.fn();
    const readSnapshots = vi.fn(() => { throw new Error("Missing stablecoin detail snapshot"); });
    expect(await runPagesReleaseChecks({
      report, readSnapshots, runCommandImpl: async () => 0,
    })).toBe(0);
    expect(report.mock.calls[0][0]).toContain("unavailable (snapshot-age-read-failed): Missing stablecoin detail snapshot");
    expect(report.mock.calls[0][0]).not.toContain("max=0");
  });
});

describe("offline release rehearsal", () => {
  it("uses committed offline inputs rather than enabling trusted retained-data replay", async () => {
    const runPages = vi.fn(async () => ({ dataStatus: "degraded-data" as const }));
    await runReleaseRehearsal({}, { runPages, runCommand: () => 0, report: () => {} });
    expect(runPages).toHaveBeenCalledWith({ acquireReleaseData: false, preserveTypecheck: true });
  });

  it.each(["check:migrations", "check:worker-package"])("fails closed when %s fails", async (failure) => {
    const calls: string[] = [];
    await expect(runReleaseRehearsal({}, {
      runCommand: (command) => {
        calls.push(command.scriptName);
        return command.scriptName === failure ? 1 : 0;
      },
      runPages: async () => { calls.push("pages"); return { dataStatus: "degraded-data" }; },
      report: () => {},
    })).rejects.toThrow(`${failure} failed`);
    expect(calls.at(-1)).toBe(failure);
  });

  it("does not claim migration or bundle proof after the Pages artifact gate fails", async () => {
    const calls: string[] = [];
    await expect(runReleaseRehearsal({}, {
      runCommand: (command) => { calls.push(command.scriptName); return 0; },
      runPages: async () => { throw new Error("artifact failure"); }, report: () => {},
    })).rejects.toThrow("artifact failure");
    expect(calls).toEqual([]);
  });
});

describe("Worker release packaging", () => {
  it("strictly dry-runs both production roles with the same strict/config contract as deploy", () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-strict-package-"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      mkdirSync(join(root, "worker"));
      const workflow = parseYaml(readFileSync(".github/workflows/deploy-cloudflare.yml", "utf8"));
      const deploySteps = workflow.jobs["deploy-worker"].steps as Array<{ id?: string; run?: string }>;
      // Each production role deploys immediately before its activation proof.
      // Execute those shell stages with npx intercepted, retaining actual argv
      // rather than comparing shell spelling or option order.
      const productionArgs = ["verify-heavy-deployment", "verify-worker-deployment"].map((id) => {
        const verificationIndex = deploySteps.findIndex((step) => step.id === id);
        expect(verificationIndex).toBeGreaterThan(0);
        const run = deploySteps[verificationIndex - 1].run;
        expect(run).toBeDefined();
        const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, GITHUB_SHA: "a".repeat(40) };
        const result = spawnSync("bash", ["-e", "-c", `npx() { printf '%s\\0' "$@"; }\n${run}`], {
          cwd: root, env, encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.split("\0").filter(Boolean);
      });
      const calls: string[][] = [];
      expect(checkWorkerPackage({ run: (command, args, options) => {
        expect(command).toBe("npx");
        expect(options.cwd).toBe(join(root, "worker"));
        calls.push(args);
        const outdir = args[args.indexOf("--outdir") + 1]!;
        mkdirSync(outdir, { recursive: true });
        writeFileSync(join(outdir, "index.js"), "export default {};\n");
        // Packaging now requires emitted reachability evidence for the heavy
        // role, just as real Wrangler dry-runs emit a nonempty source map.
        writeFileSync(join(outdir, "index.js.map"), JSON.stringify({
          version: 3, sources: ["../../src/index.heavy.ts", "../../src/handlers/scheduled.ts"],
        }));
        return { status: 0 };
      } }).status).toBe(0);
      expect(calls).toHaveLength(2);
      const contracts = [calls, productionArgs].map((commands) => commands.map((args) => {
        expect(args.slice(0, 3)).toEqual(["--no-install", "wrangler", "deploy"]);
        const { values } = parseArgs({
          args: args.slice(3), strict: true,
          options: {
            strict: { type: "boolean" }, config: { type: "string" },
            "dry-run": { type: "boolean" }, outdir: { type: "string" }, message: { type: "string" },
          },
        });
        return { strict: values.strict, config: values.config };
      }).sort((a, b) => String(a.config).localeCompare(String(b.config))));
      expect(contracts[0]).toEqual(contracts[1]);
      expect(contracts[0]).toEqual([
        { strict: true, config: "wrangler.heavy.toml" },
        { strict: true, config: "wrangler.toml" },
      ]);
      for (const args of calls) expect(args).toContain("--dry-run");
    } finally {
      cwd.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const O = "https://pharos.watch/";
const sm = (rows: Record<string, string>) =>
  `<urlset>${Object.entries(rows).map(([u, d]) => `<url><loc>${u.startsWith("http") ? u : O + u}</loc><lastmod>${d}</lastmod></url>`).join("")}</urlset>`;

describe("indexnow-ping", () => {
  const prev = sm({ a: "1", b: "1", c: "1" });
  it("returns new, removed and lastmod-changed canonical URLs only", () => {
    expect(diffSitemaps(prev, sm({ a: "1", b: "2", d: "1", "https://evil.test/x": "1" })).sort()).toEqual(["b", "c", "d"].map((u) => O + u));
  });
  it("skips incomplete or unchanged sitemaps", () => {
    const cut = sm({ a: "1", b: "2" }).slice(0, -12);
    for (const current of ["", sm({ "https://evil.test/x": "1" }), cut]) expect(planPing(prev, current).skip).toMatch(/current sitemap is incomplete/);
    for (const previous of ["", cut]) expect(planPing(previous, prev).skip).toMatch(/no complete previous/);
    expect(planPing(prev, prev).skip).toMatch(/no sitemap changes/);
    expect(planPing(prev, sm({ a: "1", b: "2", c: "1" })).batches).toEqual([[`${O}b`]]);
  });
  it("splits large diffs into bounded batches instead of dropping them", () => {
    const plan = planPing(prev, sm({ a: "2", b: "2", c: "2", d: "1", e: "1" }), 2);
    expect(plan.batches?.map((batch: string[]) => batch.length)).toEqual([2, 2, 1]);
    expect(plan.batches?.flat()).toEqual(plan.urls);
  });
  it("retries 429/5xx and resends the remainder next run", async () => {
    const statuses = [200, 429, 200, 503, 503, 503, 503];
    const fetchImpl = vi.fn(async () => new Response("", { status: statuses.shift() }));
    const result = await sendBatches([["a"], ["b"], [`${O}c`]], "k", { fetchImpl, wait: async () => {}, log: () => {} });
    expect([result.sent, result.remaining, fetchImpl.mock.calls.length]).toEqual([2, [`${O}c`], 7]);
    expect(result.error).toMatch(/batch 3\/3 after 2 URLs were accepted: HTTP 503/);
    expect(planPing(prev, prev, 500, [...result.remaining, "https://evil.test/x"]).batches).toEqual([[`${O}c`]]);
  });
});

const options = {
  autoMerge: false,
  body: "Automated refresh body.",
  branch: "automated/example-refresh",
  paths: ["generated/example/"],
  title: "chore: refresh example",
};

describe("open automated refresh PR", () => {
  it("rejects a missing automation token instead of falling back to GITHUB_TOKEN", () => {
    const exec = vi.fn(() => "");

    expect(() =>
      openAutomatedRefreshPr(options, {
        env: { GITHUB_TOKEN: "default-actions-token", NODE_ENV: "test" },
        exec,
      }),
    ).toThrow(/AUTOMATION_GITHUB_TOKEN is required/);
    expect(exec).not.toHaveBeenCalled();
  });

  it("force-pushes with lease and updates an existing open PR", () => {
    const exec = vi.fn((file: string, args: readonly string[]) => {
      if (file === "gh" && args[0] === "pr" && args[1] === "view") return "OPEN\n";
      return "";
    });
    const log = vi.fn();

    expect(openAutomatedRefreshPr({ ...options, autoMerge: true }, { automationToken: "pat", exec, log })).toBe("updated");
    expect(exec).toHaveBeenCalledWith(
      "git",
      ["push", "--force-with-lease", "-u", "origin", options.branch],
      expect.objectContaining({ env: expect.objectContaining({ GH_TOKEN: "pat" }) }),
    );
    expect(exec).not.toHaveBeenCalledWith("git", expect.arrayContaining(["--force"]), expect.anything());
    expect(exec).not.toHaveBeenCalledWith("gh", expect.arrayContaining(["create"]), expect.anything());
    expect(exec).not.toHaveBeenCalledWith("gh", expect.arrayContaining(["merge"]), expect.anything());
    expect(log).toHaveBeenCalledWith(expect.stringContaining("updated by force-push"));
  });

  it("uses the explicit automation credential without leaking conflicting GitHub tokens", () => {
    const exec = vi.fn((_file: string, _args: readonly string[], _options?: { env?: NodeJS.ProcessEnv }) => "");
    const env = { GH_TOKEN: "gh-default", GITHUB_TOKEN: "actions-default", AUTOMATION_GITHUB_TOKEN: "env-pat", NODE_ENV: "test" as const };
    expect(openAutomatedRefreshPr(options, { env, automationToken: "explicit-pat", exec })).toBe("created");
    const authenticated = exec.mock.calls.filter(([file, args]) => file === "gh" || args[0] === "push");
    expect(authenticated.map(([file, args]) => [file, ...args.slice(0, 2)])).toEqual([
      ["gh", "auth", "setup-git"], ["git", "push", "--force-with-lease"],
      ["gh", "pr", "view"], ["gh", "pr", "create"],
    ]);
    for (const [, , commandOptions] of authenticated) {
      expect(commandOptions?.env?.GH_TOKEN).toBe("explicit-pat");
      expect(commandOptions?.env).not.toHaveProperty("GITHUB_TOKEN");
    }
    expect(env.GITHUB_TOKEN).toBe("actions-default");
    expect(exec).not.toHaveBeenCalledWith("gh", expect.arrayContaining(["merge"]), expect.anything());
  });

  it.each(["commit", "push"])("stops publishing after a failed %s", (mutation) => {
    const failure = new Error(`${mutation} rejected`);
    const commands: string[] = [];
    const exec = vi.fn((file: string, args: readonly string[]) => {
      commands.push(`${file} ${args[0]}`);
      if (file === "git" && args[0] === mutation) throw failure;
      return "";
    });
    expect(() => openAutomatedRefreshPr({ ...options, autoMerge: true }, { automationToken: "pat", exec }))
      .toThrow(failure);
    expect(commands.at(-1)).toBe(`git ${mutation}`);
    expect(commands).not.toContain("gh pr");
    if (mutation === "commit") expect(commands).not.toContain("git push");
  });
});
