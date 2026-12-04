import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PAGES_SHELL_URL,
  type PostDeployAcceptanceDependencies,
  runPostDeployAcceptance,
  runPostDeployAcceptanceCli,
  WORKER_API_URL,
} from "../ci/run-post-deploy-acceptance.ts";
import { getProbePaths } from "@shared/lib/api-endpoints";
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

describe("runPostDeployAcceptance", () => {
  afterEach(resetAcceptanceFixtures);

  it("passes when both deployed surfaces answer their read-only probes", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies(),
      pagesDeployed: true,
      workerDeployed: true,
      expectedPagesCommit: RELEASE_COMMIT,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

    expect(run.acceptance.outcome).toBe("passed");
    expect(run.exitCode).toBe(0);
    expect(run.probes.map((probe) => [probe.id, probe.surface, probe.outcome])).toEqual([
      ["pages-shell", "pages", "passed"],
      ["worker-health", "worker", "passed"],
      ["worker-route-sweep", "worker", "passed"],
    ]);
    expect(run.summary).toContain(`| pages-shell | pages | passed | GET ${RELEASE_URL} returned 200; release commit ${RELEASE_COMMIT}. |`);
    expect(run.summary).toContain(`| worker-health | worker | passed | GET ${HEALTH_URL} returned 200 (healthy); active version ${WORKER_VERSION}. |`);
  });

  it("probes only the Pages shell for a Pages-only release", async () => {
    const deps = dependencies();
    const run = await runPostDeployAcceptance({
      ...deps,
      pagesDeployed: true,
      expectedPagesCommit: RELEASE_COMMIT,
    });

    expect(deps.fetchJson).toHaveBeenCalledWith({ apiUrl: PAGES_SHELL_URL }, "/__pharos_release.json");
    expect(deps.collectWorkerProbes).not.toHaveBeenCalled();
    expect(run.probes.map((probe) => probe.id)).toEqual(["pages-shell"]);
    expect(run.acceptance.outcome).toBe("passed");
  });

  it("probes Worker health and sweeps public routes with the CI key for a Worker-only release", async () => {
    const deps = dependencies();
    deps.fetchJson.mockRejectedValueOnce(new Error("cold Worker"));
    const run = await runPostDeployAcceptance({
      ...deps,
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

    expect(deps.collectWorkerProbes).toHaveBeenCalledWith({ apiUrl: WORKER_API_URL }, { includeHealth: true });
    expect(deps.fetchJson).toHaveBeenCalledWith(
      { apiUrl: WORKER_API_URL, apiKey: "ci-key", timeoutMs: 10_000, noCache: true },
      "/api/stablecoins",
    );
    expect(run.probes.map((probe) => probe.id)).toEqual(["worker-health", "worker-route-sweep"]);
    const warmup = deps.fetchJson.mock.calls.slice(0, 3);
    expect(warmup).toEqual(["stablecoin-charts", "report-cards/v9", "redemption-backstops"].map((route) => [
      { apiUrl: WORKER_API_URL, apiKey: "ci-key", timeoutMs: 20_000, noCache: true }, `/api/${route}`,
    ]));
    expect(run.acceptance.outcome).toBe("passed");
    expect(deps.fetchJson.mock.calls.slice(3).map(([, path]) => path).sort()).toEqual(`
      stablecoins stablecoin/pyusd-paypal stablecoin-summary/usdt-tether stablecoin-reserves/iusd-infinifi
      stablecoin-charts peg-summary health public-status-history blacklist blacklist-summary
      depeg-events events usds-status dex-liquidity
      dex-liquidity-history?stablecoin=usdt-tether supply-history?stablecoin=usdt-tether
      daily-digest digest-archive snapshots/index yield-rankings yield-adapter-manifest
      yield-history?stablecoin=usdt-tether safety-score-history?stablecoin=usdt-tether
      safety-score-history-v2?stablecoin=usdt-tether&days=3650 stability-index report-cards/v9
      report-cards/v9-detail?stablecoin=usdt-tether safety-grades dependency-graph/v1 dependency-scenarios/v1 compliance compliance/usdc-circle
      resolve?chain=ethereum&address=0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48
      risk-check?ids=usdc-circle%2Cusdt-tether depeg-resolver depeg-resolver-review
      redemption-backstops mint-burn-flows mint-burn-events?stablecoin=usdt-tether stress-signals
      chains non-usd-share?days=90 telegram-pulse
    `.trim().split(/\s+/).map((path) => `/api/${path}`).sort());
  });

  it("fails a healthy Worker when the active deployment version is stale", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies(),
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: "worker-version-1",
    });

    expect(run.probes[0]).toMatchObject({ outcome: "failed" });
    expect(run.acceptance.failureKind).toBe("deployment");
    expect(run.acceptance.reason).toContain("worker active version");
    expect(run.exitCode).toBe(1);
  });

  it("reports pending without probing when no surface completed deployment", async () => {
    const deps = dependencies();
    const run = await runPostDeployAcceptance(deps);

    expect(run.acceptance).toEqual({
      outcome: "pending",
      reason: "No production surface completed deployment.",
    });
    expect(run.exitCode).toBe(0);
    expect(run.probes).toEqual([]);
    expect(run.summary).not.toContain("| pages-shell |");
    expect(deps.fetchJson).not.toHaveBeenCalled();
    expect(deps.collectWorkerProbes).not.toHaveBeenCalled();
  });

  it("fails the acceptance job when Pages serves a stale release marker", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies({ shell: pagesRelease({ payload: { commit: "prior-release" } }) }),
      pagesDeployed: true,
      expectedPagesCommit: RELEASE_COMMIT,
    });

    expect(run.probes.map((probe) => [probe.id, probe.outcome])).toEqual([
      ["pages-shell", "failed"],
    ]);
    expect(run.acceptance.outcome).toBe("failed");
    expect(run.acceptance.failureKind).toBe("deployment");
    expect(run.exitCode).toBe(1);
  });

  it("fails when the Pages release marker responds with an error status", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies({ shell: pagesRelease({ ok: false, status: 503 }) }),
      pagesDeployed: true,
      expectedPagesCommit: RELEASE_COMMIT,
    });

    expect(run.probes[0]).toMatchObject({ detail: `GET ${RELEASE_URL} returned 503; release commit ${RELEASE_COMMIT}.`, outcome: "failed" });
    expect(run.exitCode).toBe(1);
  });

  it("passes a reachable Worker whose health is degraded and records its warnings", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies({ health: workerHealth({ payload: { status: "degraded", warnings: ["cache-quality-degraded: yield-data:producer-degraded-since-last-clean-run"] } }) }),
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

    expect(run.probes[0]).toMatchObject({
      detail: `GET ${HEALTH_URL} returned 200 (degraded); active version ${WORKER_VERSION}. Warnings: cache-quality-degraded: yield-data:producer-degraded-since-last-clean-run`,
      outcome: "passed",
    });
    expect(run.exitCode).toBe(0);
  });

  it("fails a reachable Worker whose health endpoint reports the surface stale", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies({ health: workerHealth({ payload: { status: "stale" } }) }),
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

    expect(run.probes[0]).toMatchObject({
      detail: `GET ${HEALTH_URL} returned 200 (stale); active version ${WORKER_VERSION}.`,
      outcome: "failed",
    });
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "operational" });
    expect(run.acceptance.reason.startsWith("activated; operational acceptance failed")).toBe(true);
    expect(run.acceptance.reason).toContain("worker-health");
    expect(run.acceptance.reason).toContain("stale");
    expect(run.acceptance.reason).toContain("200");
    expect(run.exitCode).toBe(1);
  });

  it("fails with a zero status when the Worker health probe never completed", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies({ health: null }),
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

    expect(run.probes[0]).toMatchObject({
      detail: `GET ${HEALTH_URL} returned 0; active version ${WORKER_VERSION}.`,
      outcome: "failed",
    });
    expect(run.exitCode).toBe(1);
  });
  it("names health components without confusing successful markers with deployment failure", async () => {
    const warnings = ["db-unhealthy", "yield-data:coverage", "prices:stale", "DEWS sentinel:future"];
    const run = await runPostDeployAcceptance({
      ...dependencies({ health: workerHealth({ payload: { status: "stale", warnings } }) }),
      pagesDeployed: true,
      workerDeployed: true,
      expectedPagesCommit: RELEASE_COMMIT,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      expectedHeavyWorkerVersion: "heavy-version",
      observedHeavyWorkerVersion: "heavy-version",
      apiKey: "ci-key",
    });
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "operational" });
    expect(run.exitCode).toBe(1);
    for (const warning of warnings) expect(run.summary).toContain(warning);
    expect(run.acceptance.reason).toContain("activated; operational acceptance failed:");
    expect(run.probes.map((probe) => probe.id)).toEqual(["pages-shell", "worker-health", "worker-route-sweep"]);
  });

  it("classifies a heavy identity mismatch as deployment failure even if health is stale", async () => {
    const run = await runPostDeployAcceptance({
      ...dependencies({ health: workerHealth({ payload: { status: "stale" } }) }),
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      expectedHeavyWorkerVersion: "heavy-version",
      observedHeavyWorkerVersion: "prior-heavy-version",
    });
    expect(run.acceptance).toMatchObject({ outcome: "failed", failureKind: "deployment" });
    expect(run.acceptance.reason).toContain("heavy worker active version");
    expect(run.exitCode).toBe(1);
    expect(run.probes.map((probe) => probe.id)).toEqual(["worker-health", "worker-route-sweep"]);
  });

  it.each([503, 0])("retries status %s once before passing the route sweep", async (status) => {
    const deps = dependencies();
    let attempts = 0;
    deps.fetchJson.mockImplementation(async (_args: unknown, path: string) => {
      if (path !== "/api/depeg-events") return routeResponse(path);
      attempts += 1;
      return routeResponse(path, attempts === 1 ? status : 200);
    });
    const run = await runPostDeployAcceptance({
      ...deps,
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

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
      return count === 1
        ? { ...routeResponse(path, 503), retryAfterSec: path === "/api/blacklist-summary" ? 5 : 60 }
        : routeResponse(path, 200);
    });
    const run = await runPostDeployAcceptance({
      ...deps,
      sleep,
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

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
    const run = await runPostDeployAcceptance({
      ...deps,
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
      apiKey: "ci-key",
    });

    expect(deps.fetchJson.mock.calls.filter(([, route]) => route === path)).toHaveLength(attempts);
    expect(run.probes[0].outcome).toBe("passed");
    expect(run.probes.find((probe) => probe.id === "worker-route-sweep")).toMatchObject({ outcome });
    expect(run.acceptance.outcome).toBe(outcome);
    expect(run.exitCode).toBe(exit);
    expect(run.summary).toContain(`| worker-route-sweep | worker | ${outcome} |`);
    expect(run.summary).toContain(`${path} (${reason}, HTTP ${status})`);
    if (outcome === "failed") {
      expect(run.acceptance.failureKind).toBe("operational");
      expect(run.acceptance.reason).toContain(path);
      expect(run.acceptance.reason).toContain(reason);
      expect(run.acceptance.reason).toContain(`HTTP ${status}`);
    }
  });

  it("charges warm-up time to the sweep deadline and starts no late requests or retries", async () => {
    const deps = dependencies();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    deps.fetchJson.mockImplementation(async (_args, path) => {
      if (path === "/api/redemption-backstops") {
        await Promise.resolve();
        now += 20_000;
      }
      if (path === "/api/stablecoins") now += 85_000;
      return routeResponse(path, 503);
    });
    const run = await runPostDeployAcceptance({
      ...deps, workerDeployed: true, apiKey: "ci-key",
      expectedWorkerVersion: WORKER_VERSION, observedWorkerVersion: WORKER_VERSION,
    });
    expect(deps.fetchJson).toHaveBeenCalledTimes(4);
    expect(run.acceptance.reason).toContain("/api/stablecoins (http-5xx, HTTP 503)");
    expect(run.acceptance.reason).toContain("sweep-not-run");
    expect(run.exitCode).toBe(1);
  });

  it("fails the route sweep when the CI API key is missing instead of treating anonymous 401s as healthy", async () => {
    const deps = dependencies();
    const run = await runPostDeployAcceptance({
      ...deps,
      workerDeployed: true,
      expectedWorkerVersion: WORKER_VERSION,
      observedWorkerVersion: WORKER_VERSION,
    });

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
    const exitCode = await runPostDeployAcceptanceCli(
      {
        NODE_ENV: "test",
        PAGES_DEPLOYED: "false",
        WORKER_DEPLOYED: "true",
        EXPECTED_WORKER_VERSION: expected,
        OBSERVED_WORKER_VERSION: observed,
        PHAROS_API_KEY: "ci-key",
      },
      dependencies(),
    );
    expect(exitCode).toBe(expectedExit);
    const { acceptance } = JSON.parse(String(log.mock.calls[0][0]));
    expect(acceptance.outcome).toBe(expectedExit === 0 ? "passed" : "failed");
    if (expectedExit === 0) {
      expect(acceptance.failureKind).toBeUndefined();
    } else {
      expect(acceptance.failureKind).toBe("deployment");
      expect(acceptance.reason).toContain("worker active version");
    }
  });

  it("returns a failing exit code and summarizes failed probes without writing Actions outputs", async () => {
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
    expect(existsSync(outputPath)).toBe(false);
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("- Outcome: failed");
    expect(summary).toContain("activated; operational acceptance failed");
    expect(summary).toContain("worker-health");
    expect(summary).toContain("unreadable");
    expect(summary).toContain("502");
    expect(summary).toContain("| Probe | Surface | Outcome | Evidence |");
  });
});

describe("post-deploy acceptance outcomes", () => {
  it.each([
    ["passed", "pending", "pending"],
    ["failed", "pending", "failed"],
    ["pending", "failed", "failed"],
  ] as const)("summarizes %s plus %s as %s", (first, second, outcome) => {
    expect(summarizePostDeployAcceptance([
      { id: "pages-shell", outcome: first },
      { id: "worker-health", outcome: second },
    ]).outcome).toBe(outcome);
  });

  it("rejects invalid outcomes with the responsible probe identity", () => {
    expect(() => summarizePostDeployAcceptance([
      { id: "pages-shell", outcome: "failed" },
      // Exercise malformed runtime input despite the typed producer contract.
      { id: "worker-health", outcome: "invalid" as "passed" },
    ])).toThrow(/worker-health.*invalid outcome/);
  });

  it("makes a failed smoke probe dominate other outcomes", () => {
    expect(
      summarizePostDeployAcceptance([
        { id: "pages-shell", outcome: "failed" },
        { id: "worker-health", outcome: "passed" },
      ]),
    ).toMatchObject({ outcome: "failed" });
  });

  it("passes only when every selected probe passed", () => {
    expect(
      summarizePostDeployAcceptance([
        { id: "pages-shell", outcome: "passed" },
        { id: "worker-health", outcome: "passed" },
      ]),
    ).toMatchObject({ outcome: "passed" });
    expect(POST_DEPLOY_ACCEPTANCE_OUTCOMES).toEqual(["passed", "failed", "pending"]);
  });
});

describe("post-deploy route sweep", () => {
  it("sweeps exactly the public status-probe registry with its representative parameters", () => {
    expect([...POST_DEPLOY_ROUTE_SWEEP_PATHS]).toEqual(getProbePaths("public"));
    expect(POST_DEPLOY_ROUTE_SWEEP_CONCURRENCY).toBeLessThanOrEqual(4);
    expect(POST_DEPLOY_ROUTE_SWEEP_DEADLINE_MS + POST_DEPLOY_ROUTE_SWEEP_TIMEOUT_MS).toBeLessThan(120_000);
  });

  it("selects the sweep only for a deployed Worker", () => {
    expect(selectPostDeployProbes({ pagesDeployed: true }).map((probe) => probe.id)).toEqual(["pages-shell"]);
    expect(selectPostDeployProbes({ workerDeployed: true }).map((probe) => probe.id)).toEqual([
      "worker-health",
      "worker-route-sweep",
    ]);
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
    const probes = POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({
      path,
      status: path === "/api/telegram-pulse" ? 429 : 200,
    }));
    const result = summarizePostDeployRouteSweep(probes);
    expect(result.outcome).toBe("pending");
    expect(result.failures).toEqual([{ path: "/api/telegram-pulse", status: 429, reason: "rate-limited" }]);
    expect(result.detail).toContain("rate-limited");
    expect(result.detail).not.toContain("routes failed");
  });

  it("fails a 5xx, an auth rejection, a transport failure and a route that never ran", () => {
    const probes: { path: string; status: number; error?: string }[] =
      POST_DEPLOY_ROUTE_SWEEP_PATHS.map((path) => ({ path, status: 200 }));
    probes[0] = { path: probes[0]!.path, status: 503 };
    probes[1] = { path: probes[1]!.path, status: 401 };
    probes[2] = { path: probes[2]!.path, status: 0, error: "offline" };
    probes.splice(3, 1);
    const result = summarizePostDeployRouteSweep(probes);
    expect(result.outcome).toBe("failed");
    expect(result.failures.map((failure) => failure.reason)).toEqual([
      "http-5xx",
      "auth-rejected",
      "transport-error",
      "sweep-not-run",
    ]);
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
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adds Access headers only when both service-token credentials are present", () => {
    expect(accessHeaders(args)).toEqual({
      "CF-Access-Client-Id": "client-id",
      "CF-Access-Client-Secret": "client-secret",
    });
    expect(accessHeaders({ ...args, cfAccessClientSecret: "" })).toEqual({});
  });

  it("adds the public API key only when configured", () => {
    expect(accessHeaders({ apiUrl: "https://api.example.test" })).toEqual({});
    expect(accessHeaders({ apiUrl: "https://api.example.test", apiKey: "key-1" })).toEqual({
      "X-API-Key": "key-1",
    });
    expect(accessHeaders({ apiUrl: "https://api.example.test", noCache: true })).toEqual({
      "Cache-Control": "no-cache",
    });
  });

  it("reads the producer clock header when the route publishes one", async () => {
    mockFetch([{
      match: "https://api.example.test/api/stablecoins",
      body: { peggedAssets: [] },
      headers: { "X-Data-Updated-At": "1799999000" },
    }], { requireMatch: true });
    await expect(fetchJsonProbe(args, "/api/stablecoins")).resolves.toMatchObject({
      status: 200,
      ok: true,
      updatedAt: 1_799_999_000,
    });
  });


  it("returns bounded text payloads and network errors without throwing", async () => {
    const text = "not-json:".repeat(150);
    mockFetch([{
      match: "https://api.example.test/api/health",
      body: text,
      status: 502,
    }], { requireMatch: true });
    await expect(fetchJsonProbe(args, "/api/health")).resolves.toMatchObject({
      status: 502,
      ok: false,
      payload: text.slice(0, 1000),
    });

    mockFetch([{
      match: "https://api.example.test/api/health",
      outcomes: [new Error("offline")],
    }], { requireMatch: true });
    await expect(fetchJsonProbe(args, "/api/health")).resolves.toMatchObject({
      status: 0,
      ok: false,
      error: "offline",
    });
  });

  it("normalizes unsuccessful JSON and empty responses", async () => {
    mockFetch([{
      match: "https://api.example.test/api/health",
      respond: () => Response.json({ error: "unavailable" }, { status: 503, headers: { "Retry-After": "5" } }),
    }], { requireMatch: true });
    await expect(fetchJsonProbe(args, "/api/health")).resolves.toMatchObject({
      status: 503, ok: false, payload: { error: "unavailable" }, retryAfterSec: 5,
    });
    mockFetch([{
      match: "https://api.example.test/api/health",
      respond: () => new Response(null, { status: 204 }),
    }], { requireMatch: true });
    await expect(fetchJsonProbe(args, "/api/health")).resolves.toMatchObject({
      status: 204, ok: true, payload: null, retryAfterSec: null,
    });
  });

});
