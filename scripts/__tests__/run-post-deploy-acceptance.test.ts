import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  PAGES_SHELL_URL,
  checkSiteApiCanary,
  verifyDeployQueues,
  type PostDeployAcceptanceDependencies,
  runPostDeployAcceptance,
  runPostDeployAcceptanceCli,
  WORKER_API_URL,
} from "../ci/run-post-deploy-acceptance.ts";
import { getProbePaths } from "@shared/lib/api-endpoints/selectors";
import {
  POST_DEPLOY_ACCEPTANCE_OUTCOMES,
  POST_DEPLOY_ROUTE_SWEEP_CONCURRENCY,
  POST_DEPLOY_ROUTE_SWEEP_DEADLINE_MS,
  POST_DEPLOY_ROUTE_SWEEP_PATHS,
  POST_DEPLOY_ROUTE_SWEEP_TIMEOUT_MS,
  selectPostDeployProbes,
  summarizePostDeployAcceptance,
  summarizePostDeployRouteSweep,
} from "../lib/post-deploy-acceptance.mts";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  accessHeaders,
  fetchJsonProbe,
} from "../lib/worker-http-probes.mts";

interface ProbeResponse {
  latencyMs: number;
  ok: boolean;
  payload: unknown;
  retryAfterSec?: number | null;
  status: number;
  url: string;
}

const RELEASE_URL = `${PAGES_SHELL_URL}/__pharos_release.json`;
const HEALTH_URL = `${WORKER_API_URL}/api/health`;
const RELEASE_COMMIT = "abc123";
const WORKER_VERSION = "worker-version-2";
const tempDirs: string[] = [];
const resetAcceptanceFixtures = () => {
  vi.restoreAllMocks();
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
};

function pagesRelease({ ok = true, payload = { commit: RELEASE_COMMIT } as unknown, status = 200 } = {}): ProbeResponse {
  return { latencyMs: 12, ok, payload, status, url: RELEASE_URL };
}

function workerHealth({
  ok = true,
  payload = { status: "healthy" } as unknown,
  status = 200,
} = {}): ProbeResponse {
  return { latencyMs: 8, ok, payload, status, url: HEALTH_URL };
}

function routeResponse(path: string, status = 200): ProbeResponse {
  return { latencyMs: 3, ok: status >= 200 && status < 300, payload: null, status, url: `${WORKER_API_URL}${path}` };
}

function dependencies({
  shell = pagesRelease(),
  health = workerHealth() as ProbeResponse | null,
  routes = {} as Record<string, ProbeResponse>,
} = {}) {
  const probes: Record<string, ProbeResponse> = health ? { health } : {};
  return {
    collectWorkerProbes: vi.fn(async () => probes),
    fetchJson: vi.fn(async (_args: unknown, path: string) =>
      path === "/__pharos_release.json" ? shell : routes[path] ?? routeResponse(path)),
  } satisfies PostDeployAcceptanceDependencies;
}

function summaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "post-deploy-acceptance-"));
  tempDirs.push(dir);
  return dir;
}

const workerOpts = (overrides: Record<string, unknown> = {}) => ({
  workerDeployed: true,
  expectedWorkerVersion: WORKER_VERSION,
  observedWorkerVersion: WORKER_VERSION,
  apiKey: "ci-key",
  ...overrides,
});

const runWorker = (opts: Record<string, unknown> = {}, depOpts?: Parameters<typeof dependencies>[0]) =>
  runPostDeployAcceptance({ ...dependencies(depOpts), ...workerOpts(opts) });

const runPages = (depOpts?: Parameters<typeof dependencies>[0], opts: Record<string, unknown> = {}) =>
  runPostDeployAcceptance({ ...dependencies(depOpts), pagesDeployed: true, expectedPagesCommit: RELEASE_COMMIT, ...opts });

describe("runPostDeployAcceptance", () => {
  afterEach(resetAcceptanceFixtures);

  it("passes when both deployed surfaces answer their read-only probes", async () => {
    const run = await runWorker({ pagesDeployed: true, expectedPagesCommit: RELEASE_COMMIT });
    expect(run.acceptance.outcome).toBe("passed");
    expect(run.exitCode).toBe(0);
    expect(run.probes.map((probe) => [probe.id, probe.surface, probe.outcome])).toEqual([
      ["pages-shell", "pages", "passed"],
      ["worker-health", "worker", "passed"],
      ["worker-route-sweep", "worker", "passed"],
    ]);
    expect(run.summary).toContain(`| pages-shell | pages | passed | GET ${RELEASE_URL} returned 200; release commit ${RELEASE_COMMIT}. |`);
    expect(run.summary).toContain(`| worker-health | worker | passed | GET ${HEALTH_URL} returned 200 (healthy); active version ${WORKER_VERSION}. Baseline unavailable. |`);
  });

  it("starts the sweep before health completes and keeps evidence in registry order", async () => {
    const deps = dependencies();
    const health = Promise.withResolvers<Record<string, ProbeResponse>>();
    deps.collectWorkerProbes.mockImplementation(() => health.promise);
    const pending = runPostDeployAcceptance({ ...deps, ...workerOpts() });
    expect(deps.fetchJson).toHaveBeenCalled();
    health.resolve({ health: workerHealth() });
    expect((await pending).probes.map(row => row.id)).toEqual(["worker-health", "worker-route-sweep"]);
  });

  it("probes only the Pages shell for a Pages-only release", async () => {
    const deps = dependencies();
    const run = await runPostDeployAcceptance({ ...deps, pagesDeployed: true, expectedPagesCommit: RELEASE_COMMIT });
    expect(deps.fetchJson).toHaveBeenCalledWith({ apiUrl: PAGES_SHELL_URL, noCache: true, timeoutMs: 10_000 }, "/__pharos_release.json");
    expect(deps.collectWorkerProbes).not.toHaveBeenCalled();
    expect(run.probes.map((probe) => probe.id)).toEqual(["pages-shell"]);
    expect(run.acceptance.outcome).toBe("passed");
  });

  it("probes Worker health and sweeps public routes with the CI key for a Worker-only release", async () => {
    const deps = dependencies();
    deps.fetchJson.mockRejectedValueOnce(new Error("cold Worker"));
    const run = await runPostDeployAcceptance({ ...deps, ...workerOpts() });

    expect(deps.collectWorkerProbes).toHaveBeenCalledWith({ apiUrl: WORKER_API_URL, noCache: true, timeoutMs: 10_000 }, { includeHealth: true });
    expect(deps.fetchJson).toHaveBeenCalledWith(
      { apiUrl: WORKER_API_URL, apiKey: "ci-key", timeoutMs: 10_000, noCache: true },
      "/api/stablecoins",
    );
    expect(run.probes.map((probe) => probe.id)).toEqual(["worker-health", "worker-route-sweep"]);
    expect(deps.fetchJson.mock.calls.slice(0, 3)).toEqual(["stablecoin-charts", "report-cards/v9", "redemption-backstops"].map((route) => [
      { apiUrl: WORKER_API_URL, apiKey: "ci-key", timeoutMs: 20_000, noCache: true }, `/api/${route}`,
    ]));
    expect(run.acceptance.outcome).toBe("passed");
    expect(deps.fetchJson.mock.calls.slice(3).map(([, path]) => path).sort()).toEqual(getProbePaths("public").sort());
  });

  it("fails a healthy Worker when the active deployment version is stale", async () => {
    const run = await runWorker({ observedWorkerVersion: "worker-version-1", apiKey: undefined });
    expect(run.probes[0]).toMatchObject({ outcome: "failed" });
    expect(run.acceptance.failureKind).toBe("deployment");
    expect(run.acceptance.reason).toContain("worker active version");
    expect(run.exitCode).toBe(1);
  });

  it("reports pending without probing when no surface completed deployment", async () => {
    const deps = dependencies();
    const run = await runPostDeployAcceptance(deps);
    expect(run.acceptance).toEqual({ outcome: "pending", reason: "No production surface completed deployment." });
    expect(run.exitCode).toBe(0);
    expect(run.probes).toEqual([]);
    expect(run.summary).not.toContain("| pages-shell |");
    expect(deps.fetchJson).not.toHaveBeenCalled();
    expect(deps.collectWorkerProbes).not.toHaveBeenCalled();
  });

  it("fails the acceptance job when Pages serves a stale release marker", async () => {
    const run = await runPages({ shell: pagesRelease({ payload: { commit: "prior-release" } }) });
    expect(run.probes.map((probe) => [probe.id, probe.outcome])).toEqual([["pages-shell", "failed"]]);
    expect(run.acceptance.outcome).toBe("failed");
    expect(run.acceptance.failureKind).toBe("deployment");
    expect(run.exitCode).toBe(1);
  });

  it("fails when the Pages release marker responds with an error status", async () => {
    const run = await runPages({ shell: pagesRelease({ ok: false, status: 503 }) });
    expect(run.probes[0]).toMatchObject({ detail: `GET ${RELEASE_URL} returned 503; release commit ${RELEASE_COMMIT}.`, outcome: "failed" });
    expect(run.exitCode).toBe(1);
  });

  it.each(["degraded", "stale"])("compares %s causes against the saved pre-deploy evidence", async status => {
    const output = join(summaryDir(), "output");
    const payload = { status, warnings: ["old"], components: [{ id: "yield", reasons: ["held"] }] };
    await runPostDeployAcceptanceCli({ NODE_ENV: "test", CAPTURE_PRE_DEPLOY_HEALTH: "true", GITHUB_OUTPUT: output },
      dependencies({ health: workerHealth({ payload }) }));
    const preDeployHealth = JSON.parse(readFileSync(output, "utf8").slice(7));
    const check = () => runWorker({ preDeployHealth }, { health: workerHealth({ payload }) });
    expect((await check()).acceptance.outcome).toBe("passed");
    payload.components[0].reasons.push("new");
    expect((await check()).acceptance).toMatchObject({ failureKind: "operational", reason: expect.stringContaining("yield:new") });
  });

  it("compares all open sources while ignoring operational price gaps", async () => {
    const keys = Array.from({ length: 12 }, (_, i) => `s${i}`);
    const snapshot = (last: string, state = "operational") => ({
      status: "degraded", warnings: [`active-price-coverage-incomplete:${last}`],
      components: [{ id: "stablecoin-data", state, reasons: ["price-coverage-incomplete:asset-scoped"] },
        { id: "data-refresh", reasons: [`upstream-circuits-open:13:${keys}`] }],
      circuits: Object.fromEntries([...keys, last].map(key => [key, { state: "open" }])),
    });
    const preDeployHealth = snapshot("x");
    const check = (payload: unknown) => runWorker({ preDeployHealth }, { health: workerHealth({ payload }) });
    const current = snapshot("y");
    expect((await check(current)).acceptance.reason).toContain("upstream-circuit-open:y");
    current.circuits = { ...preDeployHealth.circuits, "hive-market": { state: "open" } };
    expect((await check(current)).exitCode).toBe(0);
    current.components[0].state = "degraded";
    expect((await check(current)).exitCode).toBe(1);
  });

  it("compares impaired health by affected ID and keeps healthy notices informational", async () => {
    const before = { status: "degraded", warnings: [
      "active-price-coverage-incomplete:a,b", "stablecoin-publication-incomplete:a,b",
      "cache-quality-degraded: x:held, y:held", "cache-freshness-query-failed: x, y",
    ] };
    const check = (status: string, warnings: string[], preDeployHealth = before) =>
      runWorker({ preDeployHealth }, { health: workerHealth({ payload: { status, warnings } }) });
    const smaller = before.warnings.map(warning => warning.split(",")[0]);
    expect((await check("degraded", smaller)).exitCode).toBe(0);
    const added = await check("degraded", ["active-price-coverage-incomplete:b,c,a"]);
    expect(added.exitCode).toBe(1);
    expect(added.acceptance.reason).toContain("new or unverified: active-price-coverage-incomplete:c");
    const notices = ["active-price-coverage-critical-duration:c", "cache-quality-unknown: z:unknown"];
    expect((await check("healthy", notices)).exitCode).toBe(0);
    expect((await check("degraded", smaller, { ...before, status: "healthy" })).exitCode).toBe(1);
    expect((await check("stale", smaller)).exitCode).toBe(1);
  });

  it("normalizes volatile FX warning counts/ages and splits list-valued component reasons", async () => {
    const before = {
      status: "degraded",
      warnings: [
        "fx-rates: using cached fallback FX rates (3 consecutive runs); peggedEUR business-daily reference is 2 publishes behind (latest 2026-12-20, expected 2026-12-23); peggedUSD intraday reference is 7h old; peggedGBP calendar-daily reference is 2 days behind (latest 2026-12-24, expected 2026-12-26); missing expected FX rates: peggedCHF, peggedJPY",
        "cache-quality-degraded: fx-rates:incomplete-expected-fx-coverage:peggedCHF,peggedJPY, yield-data:held",
      ],
      components: [{
        id: "stablecoin-data",
        reasons: ["cache:fx-rates:cached-fallback", "cache:fx-rates:quality:incomplete-expected-fx-coverage:peggedCHF,peggedJPY"],
      }],
    };
    const probe = (warnings: string[], reasons: string[]) =>
      runWorker({ preDeployHealth: before }, { health: workerHealth({ payload: { status: "degraded", warnings, components: [{ id: "stablecoin-data", reasons }] } }) });
    const unchanged = await probe(
      [
        "fx-rates: using cached fallback FX rates (4 consecutive runs); peggedEUR business-daily reference is 3 publishes behind (latest 2026-12-20, expected 2026-12-24); peggedUSD intraday reference is 8h old; peggedGBP calendar-daily reference is 3 days behind (latest 2026-12-24, expected 2026-12-27); missing expected FX rates: peggedJPY",
        "cache-quality-degraded: fx-rates:incomplete-expected-fx-coverage:peggedJPY, yield-data:held",
      ],
      ["cache:fx-rates:cached-fallback", "cache:fx-rates:quality:incomplete-expected-fx-coverage:peggedJPY"],
    );
    expect(unchanged.exitCode).toBe(0);
    const addedPeg = await probe(
      ["fx-rates: using cached fallback FX rates (4 consecutive runs); peggedEUR business-daily reference is 3 publishes behind (latest 2026-12-20, expected 2026-12-24); peggedSEK intraday reference is 7h old"],
      ["cache:fx-rates:cached-fallback"],
    );
    expect(addedPeg.exitCode).toBe(1);
    expect(addedPeg.acceptance.reason).toContain("fx-rates:intraday-reference-aged:peggedSEK");
    const addedComp = await probe(
      ["fx-rates: using cached fallback FX rates (4 consecutive runs)", "cache-quality-degraded: fx-rates:incomplete-expected-fx-coverage:peggedJPY,peggedAUD"],
      ["cache:fx-rates:cached-fallback", "cache:fx-rates:quality:incomplete-expected-fx-coverage:peggedJPY,peggedAUD"],
    );
    expect(addedComp.exitCode).toBe(1);
    expect(addedComp.acceptance.reason).toContain("cache-quality-degraded:fx-rates:incomplete-expected-fx-coverage:peggedAUD");
    expect(addedComp.acceptance.reason).toContain("stablecoin-data:cache:fx-rates:quality:incomplete-expected-fx-coverage:peggedAUD");
  });

  it("distinguishes a proven replacement from a UUID mismatch", async () => {
    const run = await runWorker({ observedWorkerVersion: "v3", workerSupersededBy: "a".repeat(40) });
    expect([run.acceptance.outcome, run.exitCode]).toEqual(["superseded", 0]);
  });

  it("fails a reachable Worker whose health endpoint reports the surface stale", async () => {
    const run = await runWorker({}, { health: workerHealth({ payload: { status: "stale" } }) });
    expect(run.probes[0]).toMatchObject({ detail: `GET ${HEALTH_URL} returned 200 (stale); active version ${WORKER_VERSION}. Baseline unavailable.`, outcome: "failed" });
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "operational" });
    expect(run.acceptance.reason.startsWith("activated; operational acceptance failed")).toBe(true);
    for (const token of ["worker-health", "stale", "200"]) expect(run.acceptance.reason).toContain(token);
    expect(run.exitCode).toBe(1);
  });

  it("fails with a zero status when the Worker health probe never completed", async () => {
    const run = await runWorker({}, { health: null });
    expect(run.probes[0]).toMatchObject({ detail: `GET ${HEALTH_URL} returned 0; active version ${WORKER_VERSION}. Baseline unavailable.`, outcome: "failed" });
    expect(run.exitCode).toBe(1);
  });

  it("names health components without confusing successful markers with deployment failure", async () => {
    const warnings = ["db-unhealthy", "yield-data:coverage", "prices:stale", "DEWS sentinel:future"];
    const run = await runWorker(
      { pagesDeployed: true, expectedPagesCommit: RELEASE_COMMIT, expectedHeavyWorkerVersion: "heavy-version", observedHeavyWorkerVersion: "heavy-version" },
      { health: workerHealth({ payload: { status: "stale", warnings } }) },
    );
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "operational" });
    expect(run.exitCode).toBe(1);
    for (const warning of warnings) expect(run.summary).toContain(warning);
    expect(run.acceptance.reason).toContain("activated; operational acceptance failed:");
    expect(run.probes.map((probe) => probe.id)).toEqual(["pages-shell", "worker-health", "worker-route-sweep"]);
  });

  it("classifies a heavy identity mismatch as deployment failure even if health is stale", async () => {
    const run = await runWorker(
      { apiKey: undefined, expectedHeavyWorkerVersion: "heavy-version", observedHeavyWorkerVersion: "prior-heavy-version" },
      { health: workerHealth({ payload: { status: "stale" } }) },
    );
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "deployment" });
    expect(run.acceptance.reason).toContain("heavy worker active version");
    expect(run.exitCode).toBe(1);
    expect(run.probes.map((probe) => probe.id)).toEqual(["worker-health", "worker-route-sweep"]);
  });

  it.each([503, 0])("retries status %s once before passing the route sweep", async (status) => {
    const deps = dependencies();
    let attempts = 0;
    deps.fetchJson.mockImplementation(async (_args: unknown, path: string) =>
      path !== "/api/depeg-events" ? routeResponse(path) : routeResponse(path, ++attempts === 1 ? status : 200));
    const run = await runPostDeployAcceptance({ ...deps, ...workerOpts() });
    expect(attempts).toBe(2);
    expect(run.probes.find((probe) => probe.id === "worker-route-sweep")).toMatchObject({ outcome: "passed" });
    expect(run.acceptance.outcome).toBe("passed");
    expect(run.exitCode).toBe(0);
  });

  it("sleeps a bounded Retry-After delay before retrying a 503 route", async () => {
    const deps = dependencies();
    const sleep = vi.fn(async (_ms: number) => {});
    const attemptsByPath = new Map<string, number>();
    deps.fetchJson.mockImplementation(async (_args: unknown, path: string) => {
      if (path !== "/api/blacklist-summary" && path !== "/api/depeg-events") return routeResponse(path);
      const count = (attemptsByPath.get(path) ?? 0) + 1;
      attemptsByPath.set(path, count);
      return count === 1 ? { ...routeResponse(path, 503), retryAfterSec: path === "/api/blacklist-summary" ? 5 : 60 } : routeResponse(path, 200);
    });
    const run = await runPostDeployAcceptance({ ...deps, sleep, ...workerOpts() });
    expect(sleep.mock.calls.map(([ms]) => ms).sort((a, b) => a - b)).toEqual([5_000, 10_000]);
    expect(run.acceptance.outcome).toBe("passed");
    expect(run.exitCode).toBe(0);
  });

  it.each([
    [503, 2, "failed", 1, "http-5xx"],
    [0, 2, "failed", 1, "transport-error"],
    [429, 1, "pending", 0, "rate-limited"],
    [404, 1, "failed", 1, "unexpected-status"],
  ] as const)("reports a required route's HTTP %s", async (status, attempts, outcome, exit, reason) => {
    const path = "/api/depeg-events";
    const deps = dependencies({ routes: { [path]: routeResponse(path, status) } });
    const run = await runPostDeployAcceptance({ ...deps, ...workerOpts() });

    expect(deps.fetchJson.mock.calls.filter(([, route]) => route === path)).toHaveLength(attempts);
    expect(run.probes[0].outcome).toBe("passed");
    expect(run.probes.find((probe) => probe.id === "worker-route-sweep")).toMatchObject({ outcome });
    expect(run.acceptance.outcome).toBe(outcome);
    expect(run.exitCode).toBe(exit);
    expect(run.summary).toContain(`| worker-route-sweep | worker | ${outcome} |`);
    expect(run.summary).toContain(`${path} (${reason}, HTTP ${status})`);
    if (outcome === "failed") {
      expect(run.acceptance.failureKind).toBe("operational");
      for (const token of [path, reason, `HTTP ${status}`]) expect(run.acceptance.reason).toContain(token);
    }
  });

  it("charges warm-up time to the sweep deadline and starts no late requests or retries", async () => {
    const deps = dependencies();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    deps.fetchJson.mockImplementation(async (_args, path) => {
      if (path === "/api/redemption-backstops") { await Promise.resolve(); now += 20_000; }
      if (path === "/api/stablecoins") now += 85_000;
      return routeResponse(path, 503);
    });
    const run = await runPostDeployAcceptance({ ...deps, ...workerOpts() });
    expect(deps.fetchJson).toHaveBeenCalledTimes(4);
    expect(run.acceptance.reason).toContain("/api/stablecoins (http-5xx, HTTP 503)");
    expect(run.acceptance.reason).toContain("sweep-not-run");
    expect(run.exitCode).toBe(1);
  });

  it("fails the route sweep when the CI API key is missing instead of treating anonymous 401s as healthy", async () => {
    const deps = dependencies();
    const run = await runPostDeployAcceptance({ ...deps, ...workerOpts({ apiKey: undefined }) });
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "operational" });
    expect(run.acceptance.reason).toContain("missing PHAROS_API_KEY");
    expect(deps.fetchJson).not.toHaveBeenCalled();
    expect(run.exitCode).toBe(1);
  });
});

describe("run-post-deploy-acceptance CLI", () => {
  afterEach(resetAcceptanceFixtures);

  it.each<[string, string | undefined, string | undefined, number]>([
    ["verified API identity matches", WORKER_VERSION, WORKER_VERSION, 0],
    ["observed API identity is missing", WORKER_VERSION, undefined, 1],
    ["expected deploy identity is missing", undefined, WORKER_VERSION, 1],
    ["active API version changed", WORKER_VERSION, "another-version", 1],
  ])("preserves the Worker identity gate when %s", async (_case, expected, observed, expectedExit) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const exitCode = await runPostDeployAcceptanceCli({
      NODE_ENV: "test", PAGES_DEPLOYED: "false", WORKER_DEPLOYED: "true",
      EXPECTED_WORKER_VERSION: expected, OBSERVED_WORKER_VERSION: observed, PHAROS_API_KEY: "ci-key",
    }, dependencies());
    expect(exitCode).toBe(expectedExit);
    const { acceptance } = JSON.parse(String(log.mock.calls[0][0]));
    expect(acceptance.outcome).toBe(expectedExit === 0 ? "passed" : "failed");
    if (expectedExit === 0) expect(acceptance.failureKind).toBeUndefined();
    else {
      expect(acceptance.failureKind).toBe("deployment");
      expect(acceptance.reason).toContain("worker active version");
    }
  });

  it("returns a failing exit code, writes outcome=failed to GITHUB_OUTPUT, and summarizes failed probes", async () => {
    const workDir = summaryDir();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const outputPath = join(workDir, "github-output.txt");
    const summaryPath = join(workDir, "summary.md");

    const exitCode = await runPostDeployAcceptanceCli(
      { GITHUB_OUTPUT: outputPath, GITHUB_STEP_SUMMARY: summaryPath, NODE_ENV: "test", PAGES_DEPLOYED: "false", WORKER_DEPLOYED: "true",
        EXPECTED_WORKER_VERSION: WORKER_VERSION, OBSERVED_WORKER_VERSION: WORKER_VERSION, PHAROS_API_KEY: "ci-key" },
      dependencies({ health: workerHealth({ ok: false, payload: null, status: 502 }) }),
    );
    expect(exitCode).toBe(1);
    expect(readFileSync(outputPath, "utf8")).toBe("outcome=failed\n");
    const summary = readFileSync(summaryPath, "utf8");
    for (const token of ["- Outcome: failed", "activated; operational acceptance failed", "worker-health", "unreadable", "502", "| Probe | Surface | Outcome | Evidence |"]) {
      expect(summary).toContain(token);
    }
  });
});

describe("post-deploy acceptance outcomes", () => {
  it.each([
    ["passed", "passed", "passed"],
    ["passed", "pending", "pending"],
    ["failed", "passed", "failed"],
    ["failed", "pending", "failed"],
    ["pending", "failed", "failed"],
  ] as const)("summarizes %s plus %s as %s", (first, second, outcome) => {
    expect(summarizePostDeployAcceptance([
      { id: "pages-shell", outcome: first },
      { id: "worker-health", outcome: second },
    ]).outcome).toBe(outcome);
    expect(POST_DEPLOY_ACCEPTANCE_OUTCOMES).toEqual(["passed", "failed", "pending", "superseded"]);
  });

  it("rejects invalid outcomes with the responsible probe identity", () => {
    expect(() => summarizePostDeployAcceptance([
      { id: "pages-shell", outcome: "failed" },
      { id: "worker-health", outcome: "invalid" as "passed" },
    ])).toThrow(/worker-health.*invalid outcome/);
  });
});

describe("post-deploy route sweep", () => {
  it("sweeps exactly the public status-probe registry with its representative parameters", () => {
    expect([...POST_DEPLOY_ROUTE_SWEEP_PATHS]).toEqual(getProbePaths("public"));
    expect(POST_DEPLOY_ROUTE_SWEEP_CONCURRENCY).toBeLessThanOrEqual(4);
    expect(POST_DEPLOY_ROUTE_SWEEP_DEADLINE_MS + POST_DEPLOY_ROUTE_SWEEP_TIMEOUT_MS).toBeLessThan(120_000);
  });

  it("selects the sweep only for a deployed Worker", () => {
    expect(selectPostDeployProbes({ pagesDeployed: true }).map((p) => p.id)).toEqual(["pages-shell"]);
    expect(selectPostDeployProbes({ workerDeployed: true }).map((p) => p.id)).toEqual(["worker-health", "worker-route-sweep"]);
  });

  it.each([
    [200, true], [204, true], [299, true],
    [199, false], [300, false], [400, false], [404, false], [405, false], [410, false],
  ] as const)("requires 2xx for Telegram (HTTP %s)", (status, passed) => {
    const result = summarizePostDeployRouteSweep(
      POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({ path, status: path === "/api/telegram-pulse" ? status : 200 })),
    );
    expect(result.outcome).toBe(passed ? "passed" : "failed");
    expect(result.failures).toEqual(passed ? [] : [{ path: "/api/telegram-pulse", status, reason: "unexpected-status" }]);
    expect(result.detail).toContain(`${passed ? POST_DEPLOY_ROUTE_SWEEP_PATHS.length : 1}/${POST_DEPLOY_ROUTE_SWEEP_PATHS.length}`);
  });

  it("fails when every required route returns 404", () => {
    const result = summarizePostDeployRouteSweep(POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({ path, status: 404 })));
    expect(result.outcome).toBe("failed");
    expect(result.failures).toEqual(POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({ path, status: 404, reason: "unexpected-status" })));
  });

  it("records a 429 as unknown, neither a pass nor a release failure", () => {
    const result = summarizePostDeployRouteSweep(
      POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({ path, status: path === "/api/telegram-pulse" ? 429 : 200 })),
    );
    expect(result.outcome).toBe("pending");
    expect(result.failures).toEqual([{ path: "/api/telegram-pulse", status: 429, reason: "rate-limited" }]);
    expect(result.detail).toContain("rate-limited");
    expect(result.detail).not.toContain("routes failed");
  });

  it("fails a 5xx, an auth rejection, a transport failure and a route that never ran", () => {
    const probes: { path: string; status: number; error?: string }[] = POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({ path, status: 200 }));
    probes[0] = { path: probes[0]!.path, status: 503 };
    probes[1] = { path: probes[1]!.path, status: 401 };
    probes[2] = { path: probes[2]!.path, status: 0, error: "offline" };
    probes.splice(3, 1);
    const result = summarizePostDeployRouteSweep(probes);
    expect(result.outcome).toBe("failed");
    expect(result.failures.map((f) => f.reason)).toEqual(["http-5xx", "auth-rejected", "transport-error", "sweep-not-run"]);
    expect(result.detail).toContain("503");
  });
});

const args = {
  apiUrl: "https://api.example.test",
  adminApiUrl: "https://ops.example.test",
  cfAccessClientId: "client-id",
  cfAccessClientSecret: "client-secret",
};

describe("worker HTTP probes", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const mockHealthFetch = (route: Record<string, unknown>, path = "/api/health") => {
    mockFetch([{ match: `https://api.example.test${path}`, ...route } as NonNullable<Parameters<typeof mockFetch>[0]>[number]], { requireMatch: true });
    return fetchJsonProbe(args, path);
  };

  it("adds Access headers only when both service-token credentials are present", () => {
    expect(accessHeaders(args)).toEqual({ "CF-Access-Client-Id": "client-id", "CF-Access-Client-Secret": "client-secret" });
    expect(accessHeaders({ ...args, cfAccessClientSecret: "" })).toEqual({});
  });

  it("adds the public API key only when configured", () => {
    expect(accessHeaders({ apiUrl: "https://api.example.test" })).toEqual({});
    expect(accessHeaders({ apiUrl: "https://api.example.test", apiKey: "key-1" })).toEqual({ "X-API-Key": "key-1" });
    expect(accessHeaders({ apiUrl: "https://api.example.test", noCache: true })).toEqual({ "Cache-Control": "no-cache" });
  });

  it("reads the producer clock header when the route publishes one", async () => {
    await expect(mockHealthFetch({ body: { peggedAssets: [] }, headers: { "X-Data-Updated-At": "1799999000" } }, "/api/stablecoins"))
      .resolves.toMatchObject({ status: 200, ok: true, updatedAt: 1_799_999_000 });
  });

  it("returns bounded text payloads and network errors without throwing", async () => {
    const text = "not-json:".repeat(150);
    await expect(mockHealthFetch({ body: text, status: 502 })).resolves.toMatchObject({ status: 502, ok: false, payload: text.slice(0, 1000) });
    await expect(mockHealthFetch({ outcomes: [new Error("offline")] })).resolves.toMatchObject({ status: 0, ok: false, error: "offline" });
  });

  it("normalizes unsuccessful JSON and empty responses", async () => {
    await expect(mockHealthFetch({ respond: () => Response.json({ error: "unavailable" }, { status: 503, headers: { "Retry-After": "5" } }) }))
      .resolves.toMatchObject({ status: 503, ok: false, payload: { error: "unavailable" }, retryAfterSec: 5 });
    await expect(mockHealthFetch({ respond: () => new Response(null, { status: 204 }) }))
      .resolves.toMatchObject({ status: 204, ok: true, payload: null, retryAfterSec: null });
  });
});

describe("deploy-cloudflare parallel acceptance and dependency-free canaries", () => {
  it("checks all four queues with a single bounded read and refuses incomplete, contradictory, or truncated evidence", async () => {
    const names = ["pharos-reserve-continuation", "pharos-v9-continuation"].flatMap(name => [name, name + "-dlq"]);
    const accountId = "a".repeat(32);
    const env = { NODE_ENV: "test" as const, CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: "secret-token" };
    const request = vi.fn(async () => Response.json({
      success: true,
      errors: [],
      result: names.map(queue_name => ({ queue_name })),
      result_info: { page: 1, per_page: 500, total_pages: 1, count: names.length, total_count: names.length },
    }));
    await verifyDeployQueues(env, request);
    expect(request).toHaveBeenCalledExactlyOnceWith(`https://api.cloudflare.com/client/v4/accounts/${accountId}/queues?per_page=500`,
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }));
    // Rejects invalid/traversal account IDs, contradictory errors, truncated/inconsistent/malformed pagination, and redacts raw transport errors.
    await expect(verifyDeployQueues({ ...env, CLOUDFLARE_ACCOUNT_ID: "../bad" }, request)).rejects.toThrow(/Invalid Cloudflare account/);
    await expect(verifyDeployQueues(env, async () => Response.json({
      success: true, errors: [{ code: 1000, message: "partial failure" }], result: names.map(queue_name => ({ queue_name })),
    }))).rejects.toThrow("Cloudflare queue list unavailable");
    await expect(verifyDeployQueues(env, async () => Response.json({
      success: true, errors: [], result: names.map(queue_name => ({ queue_name })),
    }))).rejects.toThrow(/missing required pagination metadata/);
    for (const badInfo of [
      {},
      { page: 1, per_page: 1, total_pages: 1, count: 4, total_count: 4 },
      { page: 1, per_page: 500, total_pages: 2, count: 4, total_count: 5 },
      { page: 2, per_page: 500, total_pages: 1, count: 4, total_count: 4 },
      { page: 1, per_page: 500, total_pages: 1, count: 4, total_count: 2 },
      { page: 1, per_page: 500, total_pages: "2", count: 4, total_count: 4 },
      "not-an-object",
    ]) {
      await expect(verifyDeployQueues(env, async () => Response.json({
        success: true, errors: [], result: names.map(queue_name => ({ queue_name })), result_info: badInfo,
      }))).rejects.toThrow(/truncated|inconsistent|malformed|missing/);
    }
    await expect(verifyDeployQueues(env, async () => { throw new Error("Authorization: Bearer secret-token"); }))
      .rejects.toThrow(/^Cloudflare queue list request failed$/);
    names.pop();
    await expect(verifyDeployQueues(env, request)).rejects.toThrow("pharos-v9-continuation-dlq");
    const error = new Response("bad gateway", { status: 502 });
    await expect(verifyDeployQueues(env, async () => error)).rejects.toThrow("502");
    expect(error.bodyUsed).toBe(true);
  });

  it("collects parallel probe failure reasons deterministically in registry order regardless of completion timing", async () => {
    const result = await runPostDeployAcceptance({
      pagesDeployed: true,
      workerDeployed: true,
      expectedPagesCommit: "abc",
      requirePagesRefreshComplete: true,
      expectedWorkerVersion: "v1",
      observedWorkerVersion: "v1",
      apiKey: "test-key",
      fetchJson: async (opts, path) => {
        if (path === "/__pharos_release.json") {
          await new Promise((r) => setTimeout(r, 30));
          return { ok: true, status: 200, latencyMs: 30, url: `${opts.apiUrl}${path}`, payload: { commit: "abc", refreshComplete: false } };
        }
        return { ok: false, status: 503, latencyMs: 1, url: `${opts.apiUrl}${path}`, payload: null, error: "HTTP 503" };
      },
      collectWorkerProbes: async () => ({
        health: { ok: false, status: 503, latencyMs: 1, url: `${WORKER_API_URL}/api/health`, payload: null },
      }),
      sleep: async () => {},
    });
    expect(result.acceptance.outcome).toBe("failed");
    expect(result.acceptance.reason).toMatch(/pages-shell refresh incomplete; worker-health:.*worker-route-sweep:/);
  });

  it("requires a nonempty authenticated site response when both secrets exist", async () => {
    const request = vi.fn(async () => Response.json({ peggedAssets: [] }));
    const env = { NODE_ENV: "test" as const, SITE_API_SHARED_SECRET: "secret", SITE_SESSION_SIGNING_KEY: "key" };
    await checkSiteApiCanary({ ...env, SITE_SESSION_SIGNING_KEY: "" }, request);
    expect(request).not.toHaveBeenCalled();
    await expect(checkSiteApiCanary(env, request)).rejects.toThrow("Invalid site-api");
    expect(request).toHaveBeenCalledWith("https://site-api.pharos.watch/api/stablecoins",
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }));
  });

  it("runs worker-acceptance and pages-acceptance in parallel with folded dependency-free canaries and explicit surface verdicts", () => {
    type WorkflowJob = {
      needs?: string | string[];
      if?: string;
      outputs?: Record<string, string>;
      steps?: Array<{ id?: string; name?: string; uses?: string; run?: string; if?: string }>;
    };
    const workflow = parseYaml(readFileSync(".github/workflows/deploy-cloudflare.yml", "utf8")) as {
      jobs: Record<string, WorkflowJob>;
    };
    expect(workflow.jobs["post-deploy-acceptance"]).toBeUndefined();
    expect(workflow.jobs["worker-canaries"]).toBeUndefined();

    const workerAcc = workflow.jobs["worker-acceptance"];
    const pagesAcc = workflow.jobs["pages-acceptance"];
    expect(workerAcc).toBeDefined();
    expect(pagesAcc).toBeDefined();
    expect(workerAcc.needs).toEqual(["plan", "deploy-worker"]);
    expect(pagesAcc.needs).toEqual(["plan", "pages-release"]);
    expect(workerAcc.outputs?.verdict).toBe("${{ steps.verdict.outputs.verdict }}");
    expect(pagesAcc.outputs?.verdict).toBe("${{ steps.verdict.outputs.verdict }}");

    for (const [label, job] of [["worker-acceptance", workerAcc], ["pages-acceptance", pagesAcc]] as const) {
      const steps = job.steps ?? [];
      expect(steps.some((step) => step.uses?.includes("setup-workspace")), label).toBe(false);
      expect(steps.some((step) => step.uses?.startsWith("actions/cache")), label).toBe(false);
      expect(steps.some((step) => /\b(npm\s+ci|tsx)\b/.test(step.run ?? "")), label).toBe(false);
    }

    const workerSteps = workerAcc.steps ?? [];
    expect(workerSteps.map((step) => step.id).filter(Boolean)).toEqual([
      "node",
      "verify-worker-identity",
      "verify-heavy-identity",
      "worker-probes",
      "ops-canary",
      "site-api-canary",
      "verdict",
    ]);
    // Identity rechecks and operational probes run unconditionally even if an earlier identity check fails.
    for (const id of ["verify-heavy-identity", "worker-probes", "ops-canary", "site-api-canary"]) {
      expect(workerSteps.find((step) => step.id === id)?.if).toContain("always()");
    }
    expect(workerSteps.find((step) => step.id === "ops-canary")?.run).toContain("node scripts/maintenance/smoke-ops.mjs");
    expect(workerSteps.find((step) => step.id === "site-api-canary")?.run).toContain("--experimental-strip-types");
    expect(workerSteps.find((step) => step.id === "site-api-canary")?.run).toContain("run-post-deploy-acceptance.ts --site-api-canary");
    const pagesVerdict = (pagesAcc.steps ?? []).find((step) => step.id === "verdict");
    expect(pagesVerdict?.run).toContain("PAGES_PROBES_VERDICT");
  });

  it("writes the structured acceptance outcome (including superseded) to GITHUB_OUTPUT", async () => {
    const output = join(summaryDir(), "github-output");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const ancestor = spawnSync("git", ["rev-parse", "HEAD~1"], { encoding: "utf8" }).stdout.trim();
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    try {
      const code = await runPostDeployAcceptanceCli(
        {
          NODE_ENV: "test",
          PAGES_DEPLOYED: "true",
          WORKER_DEPLOYED: "false",
          EXPECTED_PAGES_COMMIT: ancestor,
          GITHUB_OUTPUT: output,
        },
        dependencies({
          shell: pagesRelease({ payload: { commit: head } }),
        }),
      );
      expect(code).toBe(0);
      expect(readFileSync(output, "utf8")).toContain("outcome=superseded\n");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("enforces same-SHA runId/runAttempt activation, same-SHA supersession, and scheduled refreshComplete", async () => {
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const noSleep = async () => {};

    // Older same-SHA run fails after polling instead of falsely passing against yesterday's export.
    let olderCalls = 0;
    const staleSameSha = await runPostDeployAcceptance({
      pagesDeployed: true,
      workerDeployed: false,
      expectedPagesCommit: head,
      expectedPagesRunId: "200",
      expectedPagesRunAttempt: "1",
      requirePagesRefreshComplete: true,
      sleep: noSleep,
      fetchJson: async () => {
        olderCalls += 1;
        return pagesRelease({ payload: { commit: head, runId: "199", runAttempt: "1", refreshComplete: true } });
      },
    });
    expect(olderCalls).toBe(6);
    expect(staleSameSha.acceptance.outcome).toBe("failed");
    expect(staleSameSha.exitCode).toBe(1);

    // Same-SHA alias flipping from older runId to expected runId on retry passes when refreshComplete is true.
    let flipCalls = 0;
    const flipped = await runPostDeployAcceptance({
      pagesDeployed: true,
      workerDeployed: false,
      expectedPagesCommit: head,
      expectedPagesRunId: "200",
      expectedPagesRunAttempt: "2",
      requirePagesRefreshComplete: true,
      sleep: noSleep,
      fetchJson: async () => {
        flipCalls += 1;
        return pagesRelease({
          payload: flipCalls === 1
            ? { commit: head, runId: "199", runAttempt: "1", refreshComplete: false }
            : { commit: head, runId: "200", runAttempt: "2", refreshComplete: true },
        });
      },
    });
    expect(flipCalls).toBe(2);
    expect(flipped.acceptance.outcome).toBe("passed");
    expect(flipped.exitCode).toBe(0);

    // Scheduled rebuild with matching runId/runAttempt but refreshComplete=false fails operational acceptance.
    const incompleteRefresh = await runPostDeployAcceptance({
      pagesDeployed: true,
      workerDeployed: false,
      expectedPagesCommit: head,
      expectedPagesRunId: "200",
      expectedPagesRunAttempt: "1",
      requirePagesRefreshComplete: true,
      sleep: noSleep,
      fetchJson: async () => pagesRelease({ payload: { commit: head, runId: "200", runAttempt: "1", refreshComplete: false } }),
    });
    expect(incompleteRefresh.acceptance.outcome).toBe("failed");
    expect(incompleteRefresh.acceptance.failureKind).toBe("operational");

    // Newer same-SHA runId or attempt returns superseded (so scheduled incident stands down as unavailable).
    const newerRun = await runPostDeployAcceptance({
      pagesDeployed: true,
      workerDeployed: false,
      expectedPagesCommit: head,
      expectedPagesRunId: "200",
      expectedPagesRunAttempt: "1",
      requirePagesRunIdentity: true,
      requirePagesRefreshComplete: true,
      sleep: noSleep,
      fetchJson: async () => pagesRelease({ payload: { commit: head, runId: "201", runAttempt: "1", refreshComplete: false } }),
    });
    expect(newerRun.acceptance.outcome).toBe("superseded");
    expect(newerRun.exitCode).toBe(0);

    // Empty or missing expected release outputs fail closed even when a newer run or successor commit is live,
    // and supplying only expectedPagesRunId without expectedPagesRunAttempt also fails closed.
    const ancestor = spawnSync("git", ["rev-parse", "HEAD~1"], { encoding: "utf8" }).stdout.trim();
    for (const [label, opts, livePayload] of [
      ["empty runId", { expectedPagesCommit: head, expectedPagesRunId: "", expectedPagesRunAttempt: "1", requirePagesRunIdentity: true }, { commit: head, runId: "201", runAttempt: "1", refreshComplete: true }],
      ["missing runId", { expectedPagesCommit: head, expectedPagesRunId: undefined, expectedPagesRunAttempt: "1", requirePagesRunIdentity: true }, { commit: head, runId: "201", runAttempt: "1", refreshComplete: true }],
      ["empty attempt vs newer run", { expectedPagesCommit: head, expectedPagesRunId: "200", expectedPagesRunAttempt: "", requirePagesRunIdentity: true }, { commit: head, runId: "201", runAttempt: "1", refreshComplete: true }],
      ["missing attempt vs successor commit", { expectedPagesCommit: ancestor, expectedPagesRunId: "200", expectedPagesRunAttempt: undefined, requirePagesRunIdentity: true }, { commit: head, runId: "201", runAttempt: "1", refreshComplete: true }],
      ["runId alone without flag", { expectedPagesCommit: head, expectedPagesRunId: "200", expectedPagesRunAttempt: undefined, requirePagesRunIdentity: false }, { commit: head, runId: "200", runAttempt: "1", refreshComplete: true }],
    ] as const) {
      const res = await runPostDeployAcceptance({
        pagesDeployed: true,
        workerDeployed: false,
        ...opts,
        requirePagesRefreshComplete: true,
        sleep: noSleep,
        fetchJson: async () => pagesRelease({ payload: livePayload }),
      });
      expect(res.acceptance.outcome, label).toBe("failed");
      expect(res.exitCode, label).toBe(1);
    }
  });

  it("loads every acceptance and canary runtime module under plain Node strip-types without tsx", () => {
    const check = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--input-type=module",
        "-e",
        [
          'await import("./scripts/ci/verify-worker-deployment.ts");',
          'await import("./scripts/ci/run-post-deploy-acceptance.ts");',
          'await import("./scripts/maintenance/smoke-ops.mjs");',
          'const s = await import("./shared/lib/site-session-token.ts");',
          'const t = await s.mintSiteSessionToken({ key: "k", kind: "automation", nowSec: 1800000000 });',
          'if (!t || !s.SITE_DATA_PROXY_SECRET_HEADER || !s.SITE_SESSION_HEADER) process.exit(1);',
        ].join(" "),
      ],
      { encoding: "utf8" },
    );
    expect(check.status, check.stderr).toBe(0);
  });
});
