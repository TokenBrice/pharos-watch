import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it, vi } from "vitest";
import {
  buildCapacityHeadroom,
  classifyCronCpuClass,
  collectWorkerMemory,
  evaluateCapacityWorkflowDecision,
  evaluateCollectionWorkflowVerdict,
  evaluateHeavyKillWorkflowDecision,
  evaluateMemoryObservation,
  evaluateWorkerMemoryWorkflowVerdicts,
  joinScheduledMemory,
  parseWorkerMemoryArgs,
  probeDeadLetterQueues,
  renderCapacityMarkdown,
  renderWorkerMemoryMarkdown,
  resolveCapacityIssueAction,
  WORKER_CAPACITY_POLICY,
  writeWorkerMemoryReport,
} from "../monitor-worker-memory";
import fixtures from "./fixtures/worker-memory/october-kills.json";

const from = "2026-10-14T00:00:00Z";
const to = "2026-10-15T00:00:00Z";
const now = new Date("2026-10-15T00:15:00Z");
const scheduled = fixtures.scheduled[0]!;
// Original captures omit per-second sampling and P999. They remain unknown in
// the committed fixture; explicit test variants below exercise new query fields.
function adaptive(overrides: Record<string, unknown> = {}) {
  return { ...fixtures.adaptive[0]!, avg: { sampleInterval: 1 }, quantiles: { ...fixtures.adaptive[0]!.quantiles, memoryUsageBytesP999: null }, ...overrides };
}
function telemetryResponse(events: unknown[]) {
  return new Response(JSON.stringify({ success: true, errors: [], result: { run: { status: "COMPLETED" }, events: { events } } }));
}
function injectedFetch(handler: (query: string, variables: { s: string; f: string; t: string }) => Response | unknown[]) {
  return vi.fn<typeof fetch>(async (url, options) => {
    expect(options?.method).toBe("POST");
    expect(options?.redirect).toBe("error");
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith("/telemetry/query")) {
      expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/workers/observability/telemetry/query");
      expect(body).toMatchObject({ dry: true, view: "events", limit: 2000 });
      expect(body.parameters.filters).toEqual([
        { key: "$workers.scriptName", operation: "eq", type: "string", value: expect.any(String) },
        { key: "$workers.eventType", operation: "in", type: "string", value: "scheduled,cron" },
        { key: "$metadata.type", operation: "eq", type: "string", value: "cf-worker-event" },
      ]);
      const script = body.parameters.filters.find((filter: { key: string }) => filter.key === "$workers.scriptName").value;
      const result = handler("scheduled", { s: script, f: new Date(body.timeframe.from).toISOString(), t: new Date(body.timeframe.to).toISOString() });
      if (result instanceof Response) return result;
      const rows = result as (typeof scheduled)[];
      return telemetryResponse(rows.map((row: typeof scheduled, index: number) => ({
        timestamp: Date.parse(row.datetime), $metadata: { id: String(index), type: "cf-worker-event", trigger: row.cron },
        $workers: { scriptName: script, eventType: "scheduled", cpuTimeMs: row.cpuTimeUs / 1000, outcome: row.status, event: { cron: row.cron, scheduledTime: Date.parse(row.scheduledDatetime) } },
      })));
    }
    expect(url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(body.query).not.toContain("mutation");
    const kind = body.query.includes('status:"exceededMemory"') ? "kills" : body.query.includes("datetime scriptVersion") ? "samples" : "role-day";
    const result = handler(kind, body.variables);
    return result instanceof Response ? result : new Response(JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: result }] } } }));
  });
}
const emptyFetch = () => injectedFetch(() => []);
const collect = (input: Parameters<typeof collectWorkerMemory>[0]) => collectWorkerMemory({ from, to, now, token: "test-only-token", accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", wait: async () => {}, clock: () => now.getTime(), ...input });

// Parse through the collector boundary so tests use the same nullable row shape.
async function capture(rows: unknown[], scheduledRows: unknown[] = [scheduled], includeBroad = false) {
  return collect({ fetchImpl: injectedFetch((query, variables) => {
    const isScheduled = query === "scheduled";
    const selected = isScheduled ? scheduledRows : (query === "kills") || (includeBroad && (query === "samples")) ? rows : [];
    return selected.filter((value) => {
      const row = value as { datetime?: string; dimensions?: { datetime: string; scriptName: string } };
      const datetime = row.datetime ?? row.dimensions?.datetime;
      return (!row.dimensions || row.dimensions.scriptName === variables.s) && (!isScheduled || variables.s === "stablecoin-heavy") && datetime !== undefined && Date.parse(datetime) >= Date.parse(variables.f) && Date.parse(datetime) < Date.parse(variables.t);
    });
  }) });
}

async function withReport(report: Awaited<ReturnType<typeof collect>>, check: (root: string, dir: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "worker-memory-"));
  const dir = join(root, "worker-memory");
  try { await writeWorkerMemoryReport(report, dir); await check(root, dir); }
  finally { await rm(root, { recursive: true, force: true }); }
}

const expectHeadroom = (root: string, event: string, decision: string, collectOutcome = "success") =>
  expect(evaluateCapacityWorkflowDecision(join(root, "worker-memory"), { EVENT_NAME: event, COLLECT_OUTCOME: collectOutcome }).decision).toBe(decision);

describe("sampled Worker memory correlation", () => {
  it.each(["internalError", "clientDisconnected"])("uses Adaptive kill authority despite Scheduled %s", async (status) => {
    const report = await capture([adaptive()], [{ ...scheduled, status }]);
    expect(report.exceededMemory.groups).toHaveLength(1);
    const kill = report.exceededMemory.groups[0]!;
    expect(kill.lane).toMatchObject({ cron: "16 * * * *", scheduleKey: "halfHourlyChartsOffset", slotStartedAt: Date.parse("2026-10-14T01:16:00Z") / 1000, executionConfirmed: false, expectedJob: null });
    expect(kill.lane?.candidateJobChains.flat()).toContain("prepare-safety-score-v9-input");
    expect(kill.lane?.candidateJobChains.flat()).not.toContain("compute-safety-score-v9");
    expect(kill.scheduledStatus).toBe(status);
    expect(report.samples).toEqual([]);
    expect(report.verdict).toMatchObject({ heavyKillObserved: true, exitCode: 1 });
  });
  it("keeps missing sampling unknown and unassigned", async () => {
    const report = await capture(fixtures.adaptive);
    expect(report.exceededMemory.groups[0]).toMatchObject({ correlation: "grouped", lane: null, adaptive: { avg: { sampleInterval: null }, quantiles: { memoryUsageBytesP999: null } } });
    expect(report.exceededMemory.groups[0]?.candidates[0]?.cron).toBe("16 * * * *");
    expect(report.verdict.heavyKillObserved).toBe(true);
  });
  it.each([null, 1, 2])("requires both requests=1 and sampleInterval=1 (%s)", async (sampleInterval) => {
    const report = await capture([adaptive({ avg: { sampleInterval } })]);
    expect(report.exceededMemory.groups[0]?.correlation).toBe(sampleInterval === 1 ? "unique-singleton" : "grouped");
  });
  it("leaves grouped and colliding evidence unassigned", async () => {
    const report = await capture([adaptive()]);
    const row = report.exceededMemory.groups[0]!.adaptive;
    expect(joinScheduledMemory([{ ...row, sum: { ...row.sum, requests: 2 } }], [scheduled], "heavy")[0]?.correlation).toBe("grouped");
    expect(joinScheduledMemory([row], [scheduled, { ...scheduled }], "heavy")[0]?.correlation).toBe("ambiguous");
    expect(joinScheduledMemory([row, { ...row }], [scheduled], "heavy").map((result) => result.correlation)).toEqual(["ambiguous", "ambiguous"]);
  });
  it("matches strictly under 2 microseconds, same script and same second only", async () => {
    const report = await capture([adaptive()]);
    const row = report.exceededMemory.groups[0]!.adaptive;
    expect(joinScheduledMemory([row], [{ ...scheduled, cpuTimeUs: scheduled.cpuTimeUs + 1.999 }], "heavy")[0]?.correlation).toBe("unique-singleton");
    expect(joinScheduledMemory([row], [{ ...scheduled, cpuTimeUs: scheduled.cpuTimeUs + 2 }], "heavy")[0]?.correlation).toBe("unmatched");
    expect(joinScheduledMemory([row], [{ ...scheduled, datetime: "2026-10-14T01:16:40Z" }], "heavy")[0]?.correlation).toBe("unmatched");
    expect(joinScheduledMemory([row], [scheduled], "public")[0]?.lane).toBeNull();
  });
  it("normalizes explicit scheduled clocks without execution proof", async () => {
    const report = await capture([adaptive()]);
    const row = report.exceededMemory.groups[0]!.adaptive;
    const result = joinScheduledMemory([row], [{ ...scheduled, cron: "22 * * * *", scheduledDatetime: "2026-10-14T00:22:37Z" }], "heavy")[0]!;
    expect(result.lane).toMatchObject({ expectedJob: "compute-safety-score-v9", jobBasis: "registry-plan", executionConfirmed: false, slotStartedAt: Date.parse("2026-10-14T00:22:00Z") / 1000 });
    expect(joinScheduledMemory([row], [{ ...scheduled, cron: "unknown" }], "heavy")[0]?.correlation).toBe("registry-unmapped");
    expect(joinScheduledMemory([row], [{ ...scheduled, cron: "10 * * * *" }], "heavy")[0]?.correlation).toBe("registry-owner-mismatch");
  });
  it("keeps the public DEX kill report-only and unattributed", async () => {
    const report = await collect({ from: "2026-10-15T00:00:00Z", to: "2026-10-16T00:00:00Z", now: new Date("2026-10-16T00:15:00Z"), fetchImpl: injectedFetch((query, variables) => (query === "kills") && variables.s === "stablecoin-api" && variables.f <= "2026-10-15T05:10:15Z" && variables.t > "2026-10-15T05:10:15Z" ? [fixtures.adaptive[1]] : []) });
    expect(report.exceededMemory.groups).toHaveLength(1);
    expect(report.exceededMemory.groups[0]?.lane).toBeNull();
    expect(report.verdict).toMatchObject({ status: "observed-kills", heavyKillObserved: false, collectionIncomplete: false, exitCode: 0, knownPublicRequests: 1 });
  });
  it("retains Adaptive colo in reports and NDJSON", async () => {
    const report = await capture([adaptive({ dimensions: { ...fixtures.adaptive[0]!.dimensions, coloCode: "MEL" } })]);
    const kill = report.exceededMemory.groups[0]!;
    expect(kill).toMatchObject({ adaptive: { dimensions: { coloCode: "MEL" } }, correlation: "unique-singleton" });
    expect(report.queries.find((query) => query.kind === "kills")!.query).toContain("coloCode");
    await withReport(report, async (_root, dir) => {
      const retained = (await readFile(join(dir, "exceeded-memory.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(retained[0].adaptive.dimensions.coloCode).toBe("MEL");
      expect(await readFile(join(dir, "report.md"), "utf8")).toContain("MEL");
    });
  });
  it("keeps role-day quantiles colo-free and lane samples separate", async () => {
    const base = adaptive({ dimensions: { ...fixtures.adaptive[0]!.dimensions, status: "success" } });
    const mel = { ...base, dimensions: { ...base.dimensions, datetime: "2026-10-14T01:16:39Z", coloCode: "MEL" }, quantiles: { ...base.quantiles, memoryUsageBytesP50: 10 * 1048576 } };
    const fra = { ...base, dimensions: { ...base.dimensions, datetime: "2026-10-14T01:16:40Z", coloCode: "FRA" }, quantiles: { ...base.quantiles, memoryUsageBytesP50: 20 * 1048576 } };
    const version = base.dimensions.scriptVersion;
    const report = await collect({ fetchImpl: injectedFetch((query, variables) => {
      const isScheduled = query === "scheduled";
      const broadAdaptive = query === "samples";
      const rows = isScheduled
        ? [{ ...scheduled }, { ...scheduled, datetime: "2026-10-14T01:16:40Z" }]
        : broadAdaptive ? [mel, fra] : [];
      return variables.s === "stablecoin-heavy" ? rows : [];
    }) });
    expect(report.queries.find((query) => query.kind === "role-day")!.query).not.toContain("coloCode");
    const lanes = report.laneDays.filter((row) => row.rollup === "logical" && row.scriptVersion === version);
    expect(lanes.map((row) => row.coloCode).sort()).toEqual(["FRA", "MEL"]);
    expect(lanes.map((row) => row.sampledRowMemoryP50DistributionBytes?.p50 ?? null).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([10 * 1048576, 20 * 1048576]);
    expect(lanes.every((row) => row.memoryMeasuredRows === 1)).toBe(true);
  });
  it("never infers missing colo", async () => {
    const report = await capture([adaptive()], [scheduled], true);
    expect(report.laneDays.length).toBeGreaterThan(0);
    expect(report.laneDays.every((row) => row.coloCode === null)).toBe(true);
    expect(report.samples.every((row) => row.adaptive.dimensions.coloCode === undefined)).toBe(true);
    expect(report.exceededMemory.groups[0]!.adaptive.dimensions.coloCode).toBeUndefined();
  });
});

describe("bounded Analytics collection and unavailable evidence", () => {
  it("discards capped Adaptive parents and owns boundaries once", async () => {
    const caps: string[] = [];
    const report = await collect({ from: "2026-10-14T01:00:00Z", to: "2026-10-14T02:00:00Z", fetchImpl: injectedFetch((query, variables) => {
      if (variables.s === "stablecoin-heavy" && (query === "kills") && Date.parse(variables.t) - Date.parse(variables.f) > 1800_000) {
        caps.push(variables.f);
        return Array.from({ length: 10000 }, () => adaptive());
      }
      const datetime = scheduled.datetime;
      return variables.s === "stablecoin-heavy" && variables.f <= datetime && variables.t > datetime && (query === "scheduled" || (query === "kills")) ? [query === "scheduled" ? scheduled : adaptive()] : [];
    }) });
    expect(caps).toHaveLength(1);
    expect(report.queries.filter((query) => query.result === "split")).toHaveLength(1);
    expect(report).toMatchObject({ exceededMemory: { knownReturnedGroups: 1, complete: true } });
  });
  it("bisects capped Telemetry windows and excludes inclusive end-boundary logs", async () => {
    const boundary = { ...scheduled, datetime: "2026-10-14T01:30:00Z", scheduledDatetime: "2026-10-14T00:16:00Z" };
    const report = await collect({ from: "2026-10-14T01:00:00Z", to: "2026-10-14T02:00:00Z", fetchImpl: injectedFetch((query, variables) => {
      if (query !== "scheduled" || variables.s !== "stablecoin-heavy") return [];
      const span = Date.parse(variables.t) - Date.parse(variables.f);
      return span > 1800_000 ? Array.from({ length: 2000 }, () => boundary) : [boundary, { ...boundary }];
    }) });
    const source = report.sources.find((row) => row.kind === "scheduled" && row.workerRole === "heavy")!;
    expect(source).toMatchObject({ queryComplete: true, returnedRows: 2 });
  });
  it("keeps evidence unavailable on the request and deadline ceilings", async () => {
    const fetchImpl = injectedFetch((query) => (query === "kills") ? Array.from({ length: 10000 }, () => null) : []);
    const budget = await collect({ fetchImpl });
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(240);
    expect(budget.verdict.reasons).toContain("analytics-request-budget");
    let tick = now.getTime();
    const deadline = await collect({ fetchImpl: emptyFetch(), clock: () => { tick += 360_000; return tick; } });
    expect(deadline.verdict.reasons).toContain("analytics-deadline");
    expect(deadline.exceededMemory.reportedRequests).toBeNull();
  });
  it("marks one-second caps unavailable rather than counting capped parents", async () => {
    const report = await collect({ from: "2026-10-14T01:16:39Z", to: "2026-10-14T01:16:40Z", fetchImpl: injectedFetch((query) => (query === "kills") ? Array.from({ length: 10000 }, () => adaptive()) : []) });
    expect(report).toMatchObject({ exceededMemory: { reportedRequests: null, knownReportedRequests: 0 } });
    expect(report.verdict.reasons).toContain("analytics-result-cap");
  });
  it.each([401, 429, 503])("retains a heavy kill and writes evidence when a sibling returns HTTP %s", async (status) => {
    const report = await collect({ fetchImpl: injectedFetch((query, variables) => variables.s === "stablecoin-api" ? new Response("provider error must not leak", { status }) : ((query === "kills") && variables.f <= scheduled.datetime && variables.t > scheduled.datetime ? [adaptive()] : [])) });
    expect(report).toMatchObject({ verdict: { exitCode: 1, heavyKillObserved: true }, exceededMemory: { reportedRequests: null, knownReportedRequests: 1 } });
    await withReport(report, async (_root, dir) => {
      expect(JSON.parse(await readFile(join(dir, "report.json"), "utf8")).exceededMemory.knownReportedRequests).toBe(1);
      expect(await readFile(join(dir, "exceeded-memory.ndjson"), "utf8")).toContain("exceededMemory");
      expect(await readFile(join(dir, "queries.json"), "utf8")).not.toContain("provider error");
      expect(JSON.stringify(report)).not.toContain("test-only-token");
    });
  });
  it("public broad failure is report-only, but heavy broad failure is incomplete", async () => {
    for (const target of ["stablecoin-api", "stablecoin-heavy"]) {
      const report = await collect({ fetchImpl: injectedFetch((query, variables) => query === "samples" && variables.s === target ? new Response("denied", { status: 403 }) : ([])) });
      expect(report.verdict.collectionIncomplete).toBe(target === "stablecoin-heavy");
    }
  });
  it("distinguishes unknown memory from observed zero without alerting on >128 MiB samples", async () => {
    for (const memory of [null, 0, 220 * 1048576]) {
      const row = adaptive({ dimensions: { ...fixtures.adaptive[0]!.dimensions, status: "success" }, quantiles: { ...adaptive().quantiles, memoryUsageBytesP50: memory } });
      const report = await collect({ fetchImpl: injectedFetch((query, variables) => variables.s === "stablecoin-heavy" && variables.f <= scheduled.datetime && variables.t > scheduled.datetime ? (query === "scheduled") ? [scheduled] : query === "samples" ? [row] : [] : []) });
      expect(report.verdict.exitCode).toBe(0);
      const lane = report.laneDays.find((day) => day.scriptVersion !== null)!;
      expect(lane.sampledRowMemoryP50DistributionBytes?.p50 ?? null).toBe(memory);
      expect(renderWorkerMemoryMarkdown(report)).toContain("not phase peaks or headroom");
    }
  });
  it("missing credentials never transport and preserve unavailable null counts", async () => {
    const fetchImpl = emptyFetch();
    const report = await collect({ token: undefined, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(report.exceededMemory.reportedRequests).toBeNull();
    expect(report.verdict).toMatchObject({ collectionIncomplete: true, exitCode: 1 });
  });
  it("rejects HTTP-200 GraphQL and malformed row evidence", async () => {
    for (const body of [{ errors: [{ message: "secret provider detail" }] }, { data: { viewer: { accounts: [] } } }, { data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ ...adaptive(), sum: { requests: null } }] }] } } }]) {
      const report = await collect({ fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body))) });
      expect(report).toMatchObject({ verdict: { collectionIncomplete: true }, exceededMemory: { reportedRequests: null } });
      expect(JSON.stringify(report)).not.toContain("secret provider detail");
    }
  });
  it.each(["default", "explicit"] as const)("labels stale %s coverage separately from collection completeness", async (mode) => {
    const report = await collect({ from: mode === "default" ? undefined : from, to: mode === "default" ? undefined : to, fetchImpl: emptyFetch() });
    expect(report.window.mode).toBe(mode);
    const boundary = new Date(Date.parse(report.window.to) + 8100_000);
    expect(evaluateMemoryObservation(report, boundary)).toMatchObject({ collectionIncomplete: false, freshnessFailed: false, exitCode: 0 });
    const stale = evaluateMemoryObservation(report, new Date(boundary.getTime() + 1));
    expect(stale.reasons).toContain("coverage-stale");
    expect(stale).toMatchObject({ collectionIncomplete: false, freshnessFailed: mode === "default", exitCode: mode === "default" ? 1 : 0 });
  });
  it("reports a complete historical forensic window as stale without failing it", async () => {
    const report = await collect({ now: new Date("2026-10-16T00:15:00Z"), fetchImpl: emptyFetch() });
    expect(report.freshness).toMatchObject({ status: "stale", reason: "coverage-stale" });
    expect(report.verdict).toMatchObject({ status: "no-observed-kills", reasons: ["coverage-stale"], collectionIncomplete: false, freshnessFailed: false, exitCode: 0 });
    expect(report.policy).not.toHaveProperty("maxReportAgeSec");
    expect(report.freshness).not.toHaveProperty("reportAgeSec");
    expect(renderWorkerMemoryMarkdown(report)).not.toContain("7200");
    const killReport = await capture([adaptive()]);
    expect(evaluateMemoryObservation(killReport, new Date("2026-10-16T00:15:00Z"))).toMatchObject({
      heavyKillObserved: true, collectionIncomplete: false, freshnessFailed: false, exitCode: 1,
    });
  });
  it("uses exact trailing-window boundaries even for historical observations", async () => {
    const report = await capture([adaptive()]);
    const event = Date.parse(scheduled.datetime);
    expect(evaluateMemoryObservation({ ...report, window: { ...report.window, to: new Date(event + 86400_000).toISOString() } }, now).heavyKillObserved).toBe(true);
    expect(evaluateMemoryObservation({ ...report, window: { ...report.window, to: new Date(event + 86400_000 + 1).toISOString() } }, now).heavyKillObserved).toBe(false);
  });
});

function scheduledRows(cron: string, count: number, cpuTimeUs: number, status = "success") {
  return Array.from({ length: count }, (_, index) => ({
    ...scheduled, cron, cpuTimeUs, status,
    datetime: new Date(Date.parse(from) + index * 60_000).toISOString(),
    scheduledDatetime: new Date(Date.parse(from) + index * 60_000).toISOString(),
  }));
}
function roleDay(workerRole: "heavy" | "public", memoryP99: number | null, queryComplete = true) {
  return {
    workerRole, from, to, basis: "Cloudflare-sampled-role-day-quantiles" as const, queryComplete,
    rows: [{ ...adaptive(),
      dimensions: { date: "2026-10-14", scriptName: workerRole === "heavy" ? "stablecoin-heavy" : "stablecoin-api", status: "success" },
      quantiles: { ...adaptive().quantiles, memoryUsageBytesP99: memoryP99 },
    }],
  };
}
const killsOk = () => (["heavy", "public"] as const).map((workerRole) => ({ workerRole, requests: 0, complete: true }));
const memoryOk = () => [roleDay("heavy", 1048576), roleDay("public", 1048576)];
function headroom(rows: ReturnType<typeof scheduledRows>, complete = true, roleDays = memoryOk(), kills = killsOk(), window = reportWindow) {
  return buildCapacityHeadroom({ window, roleDays, kills, scheduled: [{ workerRole: "heavy", rows, complete }] });
}
const reportWindow = { from, to, fromInclusive: true as const, toExclusive: true as const, mode: "default" as const };
function sparseFetch(override?: (query: string, variables: { s: string; f: string; t: string }) => Response | unknown[] | undefined) {
  return injectedFetch((query, variables) => {
    const custom = override?.(query, variables);
    if (custom !== undefined) return custom;
    if (query === "scheduled") {
      const row = scheduledRows(variables.s === "stablecoin-heavy" ? "16 * * * *" : "0 * * * *", 1, 1_000)[0]!;
      return Date.parse(variables.f) <= Date.parse(row.datetime) && Date.parse(row.datetime) < Date.parse(variables.t) ? [row] : [];
    }
    if (query === "role-day") return [adaptive({ dimensions: { date: "2026-10-14", scriptName: variables.s, status: "success" }, quantiles: { ...adaptive().quantiles, memoryUsageBytesP99: 64 * 1048576 } })];
    return [];
  });
}

describe("capacity headroom against platform limits", () => {
  it.each([401, 403, 503, 200, "invalid"] as const)("keeps log source %s unavailable with its reason", async (status) => {
    const report = await collect({ fetchImpl: async (url, init) => String(url).endsWith("/telemetry/query")
      ? status === "invalid" ? telemetryResponse([null]) : status === 200 ? telemetryResponse([]) : new Response("secret provider detail", { status })
      : emptyFetch()(url, init) });
    expect(report.capacity.status).toBe("unavailable");
    expect(report.capacity.triggers[0]).toMatchObject({ status: "unavailable", reason: status === "invalid" ? "cpu-source-schema-invalid" : status === 200 ? "scheduled-logs-absent" : status === 503 ? "cpu-source-error" : "cpu-source-permission-denied" });
    expect(JSON.stringify(report)).not.toContain("secret provider detail");
  });
  it("reads log CPU/outcomes and requires explicit scheduled clocks", async () => {
    const report = await collect({ fetchImpl: async (url, init) => {
      if (!String(url).endsWith("/telemetry/query")) return emptyFetch()(url, init);
      const body = JSON.parse(String(init?.body));
      const scriptName = body.parameters.filters[0].value;
      return telemetryResponse([{ timestamp: body.timeframe.from, $metadata: { id: "event", type: "cf-worker-event", trigger: "16 * * * *" },
        $workers: { scriptName, eventType: "scheduled", cpuTimeMs: 12.5, outcome: "exceededCpu" } }]);
    } });
    expect(report.capacity.triggers[0]).toMatchObject({ samples: 4, p50Us: 12500, exceededCpu: 4, status: "warn" });
    expect(report.capacity.triggers.find((row) => row.workerRole === "public" && row.cron === "16 * * * *")?.samples).toBe(4);
    expect(report.sources.find((source) => source.kind === "scheduled")?.samplingBasis).toBe("workers-logs-head-sampled");
    expect(renderCapacityMarkdown(report.capacity, report.window)).toContain("public=10%");
    expect(joinScheduledMemory([adaptive()], [{ ...scheduled, scheduledDatetime: null }], "heavy")[0]?.lane).toBeNull();
  });
  it.each([
    ["*/5 * * * *", "sub-hourly"],
    ["26,56 * * * *", "sub-hourly"],
    ["2,7,12,17,22,27,32,37,42,47,52,57 * * * *", "sub-hourly"],
    ["0 * * * *", "hourly-or-longer"],
    ["3 */6 * * *", "hourly-or-longer"],
    ["0 8 * * *", "hourly-or-longer"],
    ["0 6 1 * *", "hourly-or-longer"],
  ])("derives the Cloudflare CPU class from %s", (expression, expected) => {
    expect(classifyCronCpuClass(expression)).toBe(expected);
  });
  it.each(["0 * * *", "61 * * * *", "*/5 25 * * *", "0-* * * * *", "every hour"])("leaves unparseable expressions unknown (%s)", (expression) => {
    expect(classifyCronCpuClass(expression)).toBeNull();
  });
  it("bounds the CPU class limits by the configured Worker cpu_ms", () => {
    // Both classes resolve to the explicit 300000 ms cpu_ms, not the 30 s unset-default.
    expect(WORKER_CAPACITY_POLICY.cpuLimitUs["sub-hourly"]).toBe(300_000_000);
    expect(WORKER_CAPACITY_POLICY.cpuLimitUs["hourly-or-longer"]).toBe(300_000_000);
  });
  it("warns strictly above 70% of the class limit", () => {
    const at = (cpuTimeUs: number) => headroom(scheduledRows("*/5 * * * *", 100, cpuTimeUs)).triggers[0]!;
    expect(at(210_000_000)).toMatchObject({ cpuClass: "sub-hourly", limitUs: 300_000_000, samples: 100, status: "ok", reason: null });
    expect(at(210_000_001)).toMatchObject({ status: "warn", reason: "cpu-p99-over-warn-threshold" });
    expect(headroom(scheduledRows("16 * * * *", 100, 210_000_001)).triggers[0]).toMatchObject({
      cpuClass: "hourly-or-longer", limitUs: 300_000_000, p99Ratio: 210_000_001 / 300_000_000, status: "warn",
    });
  });
  it.each([
    [scheduledRows("0 8 * * *", 3, 500_000), { samples: 3, p99Us: 500_000, status: "insufficient-samples", reason: "insufficient-samples" }],
    [scheduledRows("0 8 * * *", 1, 240_000_000), { samples: 1, p99Ratio: 0.8, status: "insufficient-samples", reason: "insufficient-samples" }],
    [scheduledRows("0 8 * * *", 1, 1_000_000, "exceededCpu"), { samples: 1, exceededCpu: 1, status: "warn", reason: "cpu-exceeded-cpu-observed" }],
    [[...scheduledRows("16 * * * *", 100, 1_000_000), ...scheduledRows("16 * * * *", 1, 2_000_000, "exceededCpu")],
      { samples: 101, exceededCpu: 1, status: "warn", reason: "cpu-exceeded-cpu-observed" }],
  ])("preserves sample floors and CPU outcomes (%#)", (rows, expected) => {
    expect(headroom(rows).triggers[0]).toMatchObject(expected);
  });
  it("never clears capacity with missing due triggers", () => {
    expect(headroom(scheduledRows("55 */2 * * *", 12, 1_000_000)).status).toBe("unavailable");
    const capacity = headroom(scheduledRows("16 * * * *", 20, 1000));
    expect(capacity.triggers.find((row) => row.cron === "22 * * * *")).toMatchObject({ status: "unavailable", reason: "trigger-logs-absent" });
    expect(capacity.triggers.some((row) => row.cron === "0 6 1 * *")).toBe(false);
    expect(capacity.status).toBe("unavailable");
    expect(headroom([], true, memoryOk(), killsOk(), { ...reportWindow, from: "2026-10-14T00:07:59Z", to: "2026-10-14T00:08:00Z" }).triggers).toHaveLength(0);
  });
  it("never reports ok for partial or unclassifiable CPU evidence", () => {
    expect(headroom(scheduledRows("16 * * * *", 50, 1_000_000), false).triggers[0]).toMatchObject({ samples: 50, status: "unavailable", reason: "cpu-source-error" });
    expect(headroom([]).triggers[0]).toMatchObject({ samples: 0, p99Us: null, status: "unavailable", reason: "scheduled-logs-absent" });
    expect(headroom(scheduledRows("every hour", 50, 1000)).triggers[0]).toMatchObject({ cpuClass: null, limitUs: null, p99Ratio: null, status: "unavailable", reason: "cpu-class-unknown" });
  });
  it.each([
    [1048576, true, { p99Bytes: 1048576, limitBytes: WORKER_CAPACITY_POLICY.memoryLimitBytes, status: "ok", reason: null }],
    [Math.floor(0.7 * WORKER_CAPACITY_POLICY.memoryLimitBytes), true, { status: "ok" }],
    [153 * 1048576, true, { p99Bytes: 153 * 1048576, status: "ok", reason: null }],
    [null, true, { p99Bytes: null, p99Ratio: null, status: "unavailable", reason: "memory-p99-unavailable" }],
    [90 * 1048576, false, { p99Bytes: null, status: "unavailable" }],
    [90 * 1048576, true, { basis: "max-of-cloudflare-sampled-role-day-p99" }],
  ] as const)("keeps memory p99 %s informational (complete=%s)", (p99, complete, expected) => {
    expect(headroom([], true, [roleDay("heavy", p99, complete), roleDay("public", null)]).memory[0]).toMatchObject(expected);
  });
  it.each([0, 1])("preserves partial memory evidence (%s kills)", (requests) => {
    const capacity = headroom([], true, [{ ...roleDay("heavy", null, false), from: "2026-10-13T00:00:00Z", to: from }, ...memoryOk()],
      [{ workerRole: "heavy", requests, complete: false }, killsOk()[1]!]);
    expect(capacity.memory[0]).toMatchObject({ p99Bytes: 1048576, status: requests ? "warn" : "unavailable",
      reason: requests ? "memory-exceeded-memory-observed" : "memory-kills-source-incomplete" });
    expect(capacity.status).toBe(requests ? "warn" : "unavailable");
    if (!requests) expect(headroom([], true, [{ ...roleDay("heavy", null, false) }, ...memoryOk()]).memory[0]).toMatchObject({
      p99Bytes: 1048576, status: "unavailable", reason: "role-day-source-incomplete",
    });
  });
  it.each(["heavy", "public"] as const)("uses %s kills independently of p99", (workerRole) => {
    for (const complete of [true, false]) for (const requests of [0, 1]) {
      const row = headroom([], true, memoryOk(), [{ workerRole, requests, complete }]).memory.find((value) => value.workerRole === workerRole)!;
      expect(row).toMatchObject({ killsComplete: complete, status: requests ? "warn" : complete ? "ok" : "unavailable",
        reason: requests ? "memory-exceeded-memory-observed" : complete ? null : "memory-kills-source-incomplete" });
    }
  });
  it("renders unavailable evidence instead of a zero statistic", () => {
    const markdown = renderCapacityMarkdown(headroom([], false, [roleDay("heavy", null), roleDay("public", null)]), reportWindow);
    expect(markdown).toContain("| Role | Cron trigger |");
    expect(markdown).toContain("| heavy | 8 * * * * | hourly-or-longer | 0 | unavailable | unavailable | unavailable | 300.00 | unavailable | 0 | unavailable (cpu-source-error) |");
    expect(markdown).not.toContain("| 0.00 |");
  });
  it("retains capacity JSON and Markdown", async () => {
    const report = await capture([adaptive()]);
    expect(report.outputFiles).toContain("capacity.md");
    expect(report.capacity.triggers.map((row) => row.cron)).toContain("16 * * * *");
    expect(renderWorkerMemoryMarkdown(report)).toContain(`Capacity headroom: **${report.capacity.status}**`);
    await withReport(report, async (_root, dir) => {
      const summary = await readFile(join(dir, "capacity.md"), "utf8");
      expect(summary).toContain("## Worker capacity headroom");
      expect(summary).toContain("| heavy | 16 * * * * | hourly-or-longer |");
      expect(JSON.parse(await readFile(join(dir, "report.json"), "utf8")).capacity).toEqual(report.capacity);
    });
  });
  it.each([["open-or-update", false], ["close", true], ["no-mutation", false]] as const)("maps a %s issue action onto the workflow decision", async (action, warningCleared) => {
    const report = await capture([adaptive()]);
    report.capacity.issueAction = action;
    report.capacity.warningCleared = warningCleared;
    report.window = { ...report.window, mode: "default" };
    await withReport(report, async (root) => {
      const expectedOutcome = report.verdict.exitCode === 0 ? "success" : "failure";
      expect(evaluateCapacityWorkflowDecision(join(root, "worker-memory"), { EVENT_NAME: "schedule", COLLECT_OUTCOME: expectedOutcome }).decision).toBe(action);
      expectHeadroom(root, "workflow_dispatch", "report-only", expectedOutcome);
      if (action === "close") {
        // Missing required collector files or collection failure must block capacity closure without blocking open-or-update.
        await rm(join(root, "worker-memory/samples.ndjson"));
        expect(evaluateCapacityWorkflowDecision(join(root, "worker-memory"), { EVENT_NAME: "schedule", COLLECT_OUTCOME: "failure" })).toMatchObject({
          decision: "no-mutation",
          outcome: "",
        });
        const warnReport = { ...report, capacity: { ...report.capacity, issueAction: "open-or-update", warningCleared: false } };
        await writeFile(join(root, "worker-memory/report.json"), JSON.stringify(warnReport));
        expect(evaluateCapacityWorkflowDecision(join(root, "worker-memory"), { EVENT_NAME: "schedule", COLLECT_OUTCOME: "failure" })).toMatchObject({
          decision: "open-or-update",
          outcome: "failure",
        });
        await writeWorkerMemoryReport(report, join(root, "worker-memory"));
      }
      if (action === "no-mutation") {
        const malformed = JSON.parse(await readFile(join(root, "worker-memory/report.json"), "utf8"));
        delete malformed.capacity.warningCleared;
        await writeFile(join(root, "worker-memory/report.json"), JSON.stringify(malformed));
        expectHeadroom(root, "schedule", "unknown", expectedOutcome);
      }
      report.window = { ...report.window, mode: "explicit" };
      await writeWorkerMemoryReport(report, join(root, "worker-memory"));
      expectHeadroom(root, "schedule", "report-only", expectedOutcome);
    });
  });
  it("closes a complete fresh sparse-sampled window with zero warn rows", async () => {
    const report = await collect({ from: undefined, to: undefined, fetchImpl: sparseFetch() });
    expect(report).toMatchObject({ verdict: { collectionIncomplete: false, freshnessFailed: false }, capacity: { status: "unavailable", warningCleared: true, issueAction: "close" } });
    expect(report.capacity.reasons).toEqual(expect.arrayContaining(["insufficient-samples", "trigger-logs-absent"]));
    expect([...report.capacity.triggers, ...report.capacity.memory].some((row) => row.status === "warn")).toBe(false);
    for (const evidence of [{ collectionIncomplete: true, freshnessFailed: false }, { collectionIncomplete: false, freshnessFailed: true }]) expect(resolveCapacityIssueAction(report.capacity, evidence).issueAction).toBe("no-mutation");
    await withReport(report, async (root) => expectHeadroom(root, "schedule", "close"));
  });
  it("keeps genuine telemetry errors and incomplete sources non-mutating", async () => {
    const failures = [
      sparseFetch((query) => query === "scheduled" ? new Response("denied", { status: 403 }) : undefined),
      sparseFetch((query) => query === "scheduled" ? [] : undefined),
      sparseFetch((query) => query === "kills" ? new Response(JSON.stringify({ errors: [{ message: "denied" }] })) : undefined),
      sparseFetch((query) => query === "role-day" ? [] : undefined),
    ];
    for (const fetchImpl of failures) {
      const report = await collect({ from: undefined, to: undefined, fetchImpl });
      expect(report.capacity).toMatchObject({ status: "unavailable", warningCleared: false, issueAction: "no-mutation" });
    }
    const at0117 = new Date("2026-10-15T01:17:00Z");
    const partialDay = await collect({
      from: undefined, to: undefined, now: at0117, clock: () => at0117.getTime(),
      fetchImpl: sparseFetch((query, v) => query === "role-day" && v.s === "stablecoin-heavy" && v.f.startsWith("2026-10-14") ? [] : undefined),
    });
    expect(partialDay.capacity).toMatchObject({ status: "unavailable", warningCleared: false, issueAction: "no-mutation" });
    expect(partialDay.capacity.memory.find((row) => row.workerRole === "heavy")).toMatchObject({ p99Bytes: 64 * 1048576, status: "unavailable", reason: "memory-p99-unavailable" });
    await withReport(await collect({ from: undefined, to: undefined, fetchImpl: failures[0]! }), async (root) => {
      expectHeadroom(root, "schedule", "no-mutation");
    });
  });
  it("keeps warn rows on the open-or-update path", async () => {
    const report = await capture([adaptive()]); report.window = { ...report.window, mode: "default" };
    expect(report.capacity).toMatchObject({ status: "warn", warningCleared: false, issueAction: "open-or-update" });
    await withReport(report, async (root) => expectHeadroom(root, "schedule", "open-or-update"));
  });
});

describe("memory operator and evidence-retaining workflow", () => {
  it("exits 1 after retaining reports on runtime unavailability and exits 2 for usage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "worker-memory-cli-"));
    const env = { ...process.env };
    delete env.CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
    try {
      const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/maintenance/monitor-worker-memory.ts"), "--from", from, "--to", to, "--out-dir", dir], { env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(await readFile(join(dir, "report.json"), "utf8")).verdict.collectionIncomplete).toBe(true);
      const invalid = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/maintenance/monitor-worker-memory.ts"), "--unknown"], { env, encoding: "utf8" });
      expect(invalid.status).toBe(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it.each(["default", "explicit"] as const)("gates stale %s coverage in the workflow without calling it incomplete", async (mode) => {
    const args = parseWorkerMemoryArgs(mode === "default" ? [] : ["--from", from, "--to", to], now);
    expect(args.help).toBe(false);
    const collectArgs = !args.help && args.mode === "collect" ? { from: args.from, to: args.to } : {};
    const report = await collect({ ...collectArgs, fetchImpl: emptyFetch() });
    report.verdict = evaluateMemoryObservation(report, new Date(Date.parse(report.window.to) + 8100_001));
    await withReport(report, async (_root, dir) => {
      const verdict = evaluateCollectionWorkflowVerdict(dir, { COLLECT_OUTCOME: mode === "default" ? "failure" : "success" });
      expect(verdict.ok).toBe(mode !== "default");
      expect(verdict.errors.join("\n")).not.toContain("collection-incomplete");
      if (mode === "default") expect(verdict.errors.join("\n")).toContain("coverage-stale;");
      else expect(verdict.errors).toEqual([]);
    });
  });
  it("includes only alert-window heavy lanes in the heavy-kill verdict and closes only on complete fresh evidence", async () => {
    const report = await capture([adaptive()]);
    report.window = { ...report.window, mode: "default" };
    const kill = report.exceededMemory.groups[0]!;
    report.exceededMemory.groups.unshift(
      { ...kill, workerRole: "public", lane: { ...kill.lane!, cron: "public-lane" } },
      { ...kill, adaptive: { ...kill.adaptive, dimensions: { ...kill.adaptive.dimensions, datetime: "2026-10-13T00:00:00Z" } }, lane: { ...kill.lane!, cron: "old-lane" } },
    );
    await withReport(report, async (_root, dir) => {
      const runV = (co: string) => evaluateHeavyKillWorkflowDecision(dir, {
        EVENT_NAME: "schedule",
        COLLECT_OUTCOME: co,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "example/repo",
        GITHUB_RUN_ID: "99",
      });
      const decision = runV("failure");
      expect(decision.outcome).toBe("failure");
      expect(decision.observed).toBe(true);
      expect(decision.summary).toContain("lane=16 * * * * schedule=halfHourlyChartsOffset correlation=unique-singleton requests=1");
      expect(decision.summary).not.toContain("public-lane");
      expect(decision.summary).not.toContain("old-lane");
      expect(evaluateCollectionWorkflowVerdict(dir, { COLLECT_OUTCOME: "failure" }).ok).toBe(true);
      kill.lane!.cron = "bad::lane\n%0A::error::injected";
      await writeWorkerMemoryReport(report, dir);
      const sanitized = runV("failure");
      expect(sanitized.summary).toContain("lane=bad: :lane %250A: :error: :injected");
      const wf = parseYaml(readFileSync(".github/workflows/worker-memory-monitor.yml", "utf8"));
      const enforceStep = wf.jobs.memory.steps.find((s: { name?: string }) => s.name === "Enforce memory and DLQ verdicts");
      const ann = spawnSync("bash", ["-c", enforceStep.run], {
        encoding: "utf8",
        env: {
          ...process.env,
          HEAVY_KILL_OBSERVED: "true",
          HEAVY_KILL_SUMMARY: sanitized.summary,
          COLLECTION_OK: "true",
          COLLECTION_ERRORS: "",
          DLQ_OUTCOME: "success",
          DLQ_ERROR: "",
        },
      });
      expect(ann.status).toBe(1);
      expect(ann.stdout.match(/::error::/g)).toHaveLength(1);
      for (const [inc, stale, exitCode, co, close] of [[false, false, 0, "success", true], [true, false, 1, "failure", false], [false, true, 1, "failure", false], [false, false, 0, "failure", false]] as const) {
        report.verdict = { ...report.verdict, heavyKillObserved: false, collectionIncomplete: inc, freshnessFailed: stale, exitCode };
        await writeWorkerMemoryReport(report, dir);
        expect(runV(co).outcome).toBe(close ? "success" : "");
      }
      // Verify step summary and issue file emission through evaluateWorkerMemoryWorkflowVerdicts.
      const summaryFile = join(dir, "step-summary.md");
      await writeFile(summaryFile, "");
      const combined = evaluateWorkerMemoryWorkflowVerdicts(dir, {
        EVENT_NAME: "schedule",
        COLLECT_OUTCOME: "failure",
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_RUN_ID: "99",
      });
      expect(combined.collection.ok).toBe(false);
      expect(await readFile(summaryFile, "utf8")).toContain("## Worker capacity headroom");
      expect(await readFile(join(dir, "issues/collection-issue.md"), "utf8")).toContain("collection-incomplete");
    });
  });
  it("quarantines DLQ API and credential errors into unavailable without throwing or aborting alerting", async () => {
    const missing = await probeDeadLetterQueues({ token: undefined, accountId: undefined });
    expect(missing).toMatchObject({ outcome: "unavailable", reason: "missing-credentials" });
    expect(missing.markdown).toContain("left untouched");

    const httpFail = await probeDeadLetterQueues({
      token: "tok",
      accountId: "acct",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response("boom", { status: 503 })),
    });
    expect(httpFail).toMatchObject({ outcome: "unavailable", reason: "list" });

    const okFetch = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      if (target.endsWith("/queues?per_page=500")) {
        return Response.json({
          success: true,
          result: [
            { queue_name: "pharos-reserve-continuation-dlq", queue_id: "q-res" },
            { queue_name: "pharos-v9-continuation-dlq", queue_id: "q-v9" },
          ],
        });
      }
      if (target.includes("/q-res/metrics")) {
        return Response.json({ success: true, result: { backlog_count: 0, oldest_message_timestamp_ms: null } });
      }
      return Response.json({ success: true, result: { backlog_count: 2, oldest_message_timestamp_ms: 1_790_000_000_000 } });
    });
    const flagged = await probeDeadLetterQueues({ token: "tok", accountId: "acct", fetchImpl: okFetch });
    expect(flagged).toMatchObject({ outcome: "failure", reason: null });
    expect(flagged.markdown).toContain("| `pharos-v9-continuation-dlq` | 2 |");
  });
  it("uploads retained evidence before verdicts, isolates issues:write, and scopes tokens per step", () => {
    const workflow = parseYaml(readFileSync(".github/workflows/worker-memory-monitor.yml", "utf8"));
    const steps = workflow.jobs.memory.steps;
    const collection = steps.findIndex((step: { id?: string }) => step.id === "collect");
    const upload = steps.findIndex((step: { name?: string }) => step.name === "Preserve memory evidence before verdicts");
    const dlq = steps.findIndex((step: { id?: string }) => step.id === "dlq");
    const verdicts = steps.findIndex((step: { id?: string }) => step.id === "verdicts");
    const issueUpload = steps.findIndex((step: { name?: string }) => step.name === "Upload Worker memory issue evidence");
    const enforce = steps.findIndex((step: { name?: string }) => step.name === "Enforce memory and DLQ verdicts");
    expect(steps[collection]["continue-on-error"]).toBe(true);
    expect(upload).toBeGreaterThan(collection);
    expect(dlq).toBeGreaterThan(upload);
    expect(verdicts).toBeGreaterThan(dlq);
    expect(issueUpload).toBeGreaterThan(verdicts);
    expect(enforce).toBeGreaterThan(issueUpload);
    expect(steps[upload].if).toContain("always()");
    expect(steps[upload].with["retention-days"]).toBe(30);
    expect(steps[upload].with.path).toContain("capacity.md");
    expect(steps[verdicts].env?.EVENT_NAME).toBe("${{ github.event_name }}");
    expect(steps[verdicts].env?.COLLECT_OUTCOME).toBe("${{ steps.collect.outcome }}");
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.memory.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.incident.permissions).toEqual({ contents: "read", issues: "write" });
    expect(workflow.jobs.incident.needs).toEqual(["memory"]);
    expect(workflow.jobs.incident.if).toContain("github.event_name == 'schedule'");
    expect(workflow.jobs.incident.concurrency).toEqual({
      group: "worker-memory-monitor-incident",
      "cancel-in-progress": false,
    });
    for (const [index, step] of steps.entries()) {
      if (index !== collection) expect(step.env?.CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN).toBeUndefined();
      if (index !== dlq) expect(step.env?.CLOUDFLARE_API_TOKEN).toBeUndefined();
    }
    for (const jobName of ["memory", "incidents"]) {
      const setup = workflow.jobs[jobName].steps.find((s: { uses?: string }) => s.uses === "$/.github/actions/setup-workspace");
      expect(setup?.with?.["node-modules-cache"]).toBe("false");
      expect(workflow.jobs[jobName].if).toContain("refs/heads/main");
      expect(workflow.jobs[jobName].concurrency["cancel-in-progress"]).toBe(false);
    }
  });
});
