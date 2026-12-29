import { makeScheduledEnv } from "../../../test-helpers/scheduled-runtime.test-support";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

import { createScheduledRuntimeContext, getRuntimeProducerIdentity, parseStablecoinsCapabilities, type ScheduledRuntimeContext } from "../context";
import { createSlotDeadline } from "../../../lib/cron-timeouts";
import { makeCaptureDb, type DbCall } from "../../../lib/__tests__/cron-progress.test-support";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { getCronSlotStartedAtForSchedule } from "@shared/lib/cron-jobs";
import type { ScheduledExecutionFence } from "../../../lib/scheduled-execution-contract";
import type { Env, HeavyEnv } from "../../../lib/env";
import { loadProducerHeads } from "../../../lib/producer-history";
import { DWELLIR_CHAINS, dwellirRpcUrl } from "@shared/lib/dwellir-chains";
import { CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import {
  buildChainRpcs,
  DWELLIR_ONLY_REGISTRY_CHAINS,
  hasRegistryRpc,
  logScanRpcEndpoints,
  registryRpcUrls,
  type ChainRpcConfig,
} from "../../../lib/chain-registry";
import type { CronResult } from "../../../lib/cron-logger";
import { recordDwellirCredits } from "../../../lib/rpc-provider-budget";
import { createWorkerEnv } from "../../../test-helpers/__shared/worker-env";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
const dbEnv = (DB: unknown) => ({ DB }) as Parameters<typeof createScheduledRuntimeContext>[0];
const EXEC = {} as ExecutionContext;

const fixtures = createLatestSchemaFixtureTracker();

describe("scheduled runtime context", () => {
  afterEach(() => { fixtures.closeAll(); vi.useRealTimers(); });
  it("creates one event-entry deadline independent of source identity and later waits", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const runtime = createScheduledRuntimeContext(
      dbEnv(makeCaptureDb([])),
      EXEC,
      {
        cron: "10 * * * *",
        scheduleKey: "halfHourlyOffset",
        scheduledTimeMs: 600_000,
        slotStartedAt: 600,
        slotBudgetStartedAtMs: 900_000,
      },
    );
    expect(runtime.deadline.eventEntryMs).toBe(900_000);
    const deadline = runtime.deadline;
    const remainingMs = deadline.remainingMs();
    vi.setSystemTime(1_030_000);
    expect(runtime.deadline).toBe(deadline);
    expect(deadline.remainingMs()).toBe(remainingMs - 30_000);
  });

  it("derives the canonical budget-only producer kind instead of the scheduled-job default", () => {
    const runtime = createScheduledRuntimeContext(
      dbEnv(makeCaptureDb([])),
      EXEC,
      { cron: "*/5 * * * *", scheduleKey: "digestTriggerPoll", scheduledTimeMs: null, slotStartedAt: 1_800_000_000 },
    );
    expect(getRuntimeProducerIdentity(runtime, "digest-trigger-poll")).toMatchObject({
      scheduleKey: "digestTriggerPoll",
      job: "digest-trigger-poll",
      producerPath: "digestTriggerPoll",
      producerKind: "budget-only",
    });
  });

  it("keeps an explicit non-default producer kind for a status-tracked task", () => {
    const runtime = createScheduledRuntimeContext(
      dbEnv(makeCaptureDb([])),
      EXEC,
      {
        cron: "11 */4 * * *", scheduleKey: "fourHourlyReserveSync", scheduledTimeMs: null,
        slotStartedAt: 1_800_000_000, producerKind: "scheduled-recovery",
      },
    );
    expect(getRuntimeProducerIdentity(runtime, "sync-live-reserves")).toMatchObject({
      producerKind: "scheduled-recovery",
    });
  });

  it("inherits the same executing deadline for a reconstructed runtime", () => {
    const deadline = createSlotDeadline(900_000);
    const executionFence: ScheduledExecutionFence = {
      scheduleKey: "fiveMinuteReserveRecovery", slotStartedAt: 1_000, invocationId: "executing",
      owner: "owner", generation: 7, workerRole: "public",
    };
    const runtime = createScheduledRuntimeContext(
      dbEnv(makeCaptureDb([])),
      EXEC,
      {
        cron: "11 */4 * * *",
        scheduleKey: "fourHourlyReserveSync",
        scheduledTimeMs: 600_000,
        slotStartedAt: 600,
        deadline,
        executionFence,
      },
    );
    expect(runtime.deadline).toBe(deadline);
    expect(runtime.executionFence).toBe(executionFence);
    expect(runtime.slotBudgetStartedAtMs).toBe(deadline.eventEntryMs);
  });

  it.each(["hourlyYieldSync", "fourHourlyYieldSupplemental"] as const)(
    "preserves the independent supplemental allowance in %s",
    async (scheduleKey) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-20T08:25:00Z"));
      const { db } = fixtures.open();
      const runtime = createScheduledRuntimeContext(makeScheduledEnv({ DB: db }), EXEC, {
        cron: scheduleKey === "hourlyYieldSync" ? "55 * * * *" : "25 */4 * * *",
        scheduleKey, scheduledTimeMs: Date.now(), slotStartedAt: Math.floor(Date.now() / 1000),
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let signal: AbortSignal | undefined;
      const pending = runtime.runLeasedCron("sync-yield-supplemental", async (childSignal) => {
        signal = childSignal;
        await held;
        return { status: "ok", itemCount: 1 };
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(signal?.aborted).toBe(false);
      expect(runtime.fetchBudget?.snapshot().allocated).toBe(3);
      release();
      expect(await pending).toMatchObject({ status: "ok", itemCount: 1 });
    },
  );

  it.each([["full", 0, 480_000], ["shortened", 800_000, 40_000]] as const)(
    "passes the %s slot's absolute child deadline unchanged by a slow lease acquisition", async (_slot, elapsedMs, budgetMs) => {
      vi.useFakeTimers({ now: 1_800_000_000_000 });
      const startedAtMs = Date.now();
      const { db } = fixtures.open();
      const prepare = db.prepare.bind(db);
      let waited = false;
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (!waited && sql.includes("INSERT INTO cron_leases")) { waited = true; vi.advanceTimersByTime(21_000); }
        return prepare(sql);
      });
      const runtime = createScheduledRuntimeContext(makeScheduledEnv({ DB: db }), EXEC, {
        cron: "*/15 * * * *", scheduleKey: "quarterHourly", scheduledTimeMs: null,
        slotStartedAt: startedAtMs / 1000, slotBudgetStartedAtMs: startedAtMs - elapsedMs,
      });
      let received: number | undefined;
      let admittedAtMs: number | undefined;
      await runtime.runLeasedCron("sync-stablecoins", async (_signal, _report, deadlineMs) => {
        received = deadlineMs; admittedAtMs = Date.now();
        return { itemCount: 1 };
      });
      expect(admittedAtMs).toBe(startedAtMs + 21_000);
      expect(received).toBe(startedAtMs + budgetMs);
    });

  it("writes one initial progress row after acquiring the job lease", async () => {
    const calls: DbCall[] = [];
    const db = makeCaptureDb(calls);
    const runtime = createScheduledRuntimeContext(
      dbEnv(db),
      EXEC,
      {
        cron: "*/15 * * * *",
        scheduleKey: "quarterHourly",
        scheduledTimeMs: null,
        slotStartedAt: Math.floor(Date.now() / 1000),
      },
    );

    await runtime.runLeasedCron("sync-stablecoins", async () => ({ itemCount: 1 }));

    const leaseIndex = calls.findIndex(({ sql }) => sql.includes("INSERT INTO cron_leases"));
    const progressIndex = calls.findIndex(
      ({ sql, args }) => sql.includes("INSERT INTO cron_run_progress") && args[4] === "lease-acquired",
    );
    expect(leaseIndex).toBeGreaterThanOrEqual(0);
    expect(progressIndex).toBeGreaterThan(leaseIndex);
    expect(calls.filter(({ sql }) => sql.includes("INSERT INTO cron_run_progress")).map(({ args }) => args[4]))
      .toEqual(["lease-acquired", "completed"]);
  });

  it.each([null, 0])("persists measured or unknown producer counters (%s) without itemCount inference", async (measurement) => {
    const { db, sqlite } = fixtures.open();
    const slotStartedAt = getCronSlotStartedAtForSchedule("quarterHourly", Date.now());
    const runtime = createScheduledRuntimeContext(
      dbEnv(db), EXEC,
      { cron: "*/15 * * * *", scheduleKey: "quarterHourly", scheduledTimeMs: Date.now(), slotStartedAt },
    );
    const measurements = {
      rowsRead: measurement, rowsWritten: measurement, rowsDropped: measurement, validationFailures: measurement,
    };
    await runtime.runLeasedCron("sync-stablecoins", async () => ({
      itemCount: 99, metadata: JSON.stringify({ ...measurements, reason: "observed-producer-evidence" }),
    }));
    const rows = sqlite.prepare("SELECT item_count, metadata FROM cron_runs WHERE job = 'sync-stablecoins'").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.item_count).toBe(99);
    expect(JSON.parse(rows[0]!.metadata as string)).toMatchObject({
      ...measurements, reason: "observed-producer-evidence", leaseOwner: expect.any(String),
      scheduleKey: "quarterHourly", slotStartedAt,
    });
  });

  it("waits for the genuine scheduled reserve head and emits only one final cron row", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-07T01:00:00Z"));
    const { db, sqlite } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    sqlite.prepare(`INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
      VALUES ('sync-live-reserves', 'existing-recovery', ?, ?, ?)`).run(now + 30, now, now);
    const runtime = createScheduledRuntimeContext(dbEnv(db), EXEC, {
      cron: "11 */4 * * *", scheduleKey: "fourHourlyReserveSync", scheduledTimeMs: Date.now(),
      slotStartedAt: getCronSlotStartedAtForSchedule("fourHourlyReserveSync", Date.now()),
    });
    const work = vi.fn(async () => ({ status: "ok" as const, itemCount: 1 }));
    const pending = runtime.runLeasedCron("sync-live-reserves", work);
    await vi.advanceTimersByTimeAsync(31000);
    expect(await pending).toMatchObject({ status: "ok" });
    expect(work).toHaveBeenCalledTimes(1);
    const rows = sqlite.prepare("SELECT status, metadata FROM cron_runs WHERE job = 'sync-live-reserves'").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("ok");
    expect(JSON.parse(rows[0]!.metadata as string)).toMatchObject({ leaseWaitDurationMs: 31000, leaseAcquisitionAttempts: 4 });
  });

  it.each([["fourHourlyReserveSync", "11 */4 * * *", "ok", 4], ["statusSelfCheckOffset", "9,24,39,54 * * * *", "skipped_locked", 1]] as const)(
    "bounds the cron-sentinel lease wait to non-status modes (%s)", async (scheduleKey, cron, status, attempts) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-07T00:11:00Z"));
      const { db, sqlite } = fixtures.open();
      const now = Math.floor(Date.now() / 1000);
      sqlite.prepare(`INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
        VALUES ('cron-sentinel', 'status-sentinel', ?, ?, ?)`).run(now + 5, now, now);
      const runtime = createScheduledRuntimeContext(dbEnv(db), EXEC, {
        cron, scheduleKey, scheduledTimeMs: Date.now(), slotStartedAt: getCronSlotStartedAtForSchedule(scheduleKey, Date.now()),
      });
      const pending = runtime.runLeasedCron("cron-sentinel", async () => ({ status: "ok" as const, itemCount: 1 }));
      await vi.advanceTimersByTimeAsync(7000);
      expect(await pending).toMatchObject({ status });
      const row = sqlite.prepare("SELECT metadata FROM cron_runs WHERE job = 'cron-sentinel'").get()!;
      expect(JSON.parse(row.metadata as string)).toMatchObject({ leaseAcquisitionAttempts: attempts });
    });

  it.each([false, true])("never waits for a non-natural scheduled reserve runtime (%s)", async (recovery) => {
    const { db, sqlite } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    sqlite.prepare(`INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
      VALUES ('sync-live-reserves', 'existing-recovery', ?, ?, ?)`).run(now + 900, now, now);
    const runtime = createScheduledRuntimeContext(dbEnv(db), EXEC, {
      cron: "11 */4 * * *", scheduleKey: "fourHourlyReserveSync", scheduledTimeMs: Date.now(),
      slotStartedAt: getCronSlotStartedAtForSchedule("fourHourlyReserveSync", Date.now()),
      producerKind: recovery ? "scheduled-recovery" : "operator",
    });
    const work = vi.fn(async () => ({ itemCount: 1 }));
    expect(await runtime.runLeasedCron("sync-live-reserves", work)).toMatchObject({ status: "skipped_locked" });
    expect(work).not.toHaveBeenCalled();
    const row = sqlite.prepare("SELECT metadata FROM cron_runs WHERE job = 'sync-live-reserves'").get()!;
    expect(JSON.parse(row.metadata as string)).toMatchObject({ leaseAcquisitionAttempts: 1 });
  });

  it("marks every child against the executing fence while preserving replay attempt identity", async () => {
    const { db, sqlite } = fixtures.open();
    const executionFence: ScheduledExecutionFence = {
      scheduleKey: "fiveMinuteReserveRecovery", slotStartedAt: 1_000, invocationId: "executing",
      owner: "owner", generation: 7, workerRole: "public",
    };
    sqlite.prepare(`INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, execution_owner,
      execution_generation, invocation_id, started_at, updated_at, child_marker_version)
      VALUES ('fiveMinuteReserveRecovery', 1000, 'running', 'owner', 7, 'executing', 1000, 1000, 1)`).run();
    const runtime = createScheduledRuntimeContext(dbEnv(db), EXEC, {
      cron: "11 */4 * * *", scheduleKey: "fourHourlyReserveSync", scheduledTimeMs: 600_000, slotStartedAt: 600,
      executionFence, jobAttemptNo: 2, producerKind: "scheduled-recovery", deadline: createSlotDeadline(Date.now()),
    });
    await runtime.runLeasedCron("cron-sentinel", async () => {
      expect(sqlite.prepare("SELECT * FROM scheduled_child_attempts").get()).toMatchObject({
        schedule_key: "fourHourlyReserveSync", slot_started_at: 600, attempt_no: 2,
        execution_schedule_key: "fiveMinuteReserveRecovery", execution_slot_started_at: 1000,
        execution_generation: 7, execution_owner: "owner", execution_invocation_id: "executing",
      });
      return { itemCount: 1 };
    });
    expect(sqlite.prepare("SELECT terminal_source FROM scheduled_child_attempts").get()).toEqual({ terminal_source: "real" });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cron_run_progress").get()).toEqual({ count: 0 });
    expect(await loadProducerHeads(db)).toEqual([expect.objectContaining({ invocationCount: 1 })]);
  });

  it.each(["public", "heavy"] as const)("captures the %s deadline origin before lazy imports", async (role) => {
    vi.useFakeTimers();
    const entryMs = 1_800_000_000_000;
    vi.setSystemTime(entryMs);
    vi.resetModules();
    const handleScheduledEvent = vi.fn(async () => {});
    vi.doMock("../../../handlers/scheduled", () => {
      vi.setSystemTime(entryMs + 2_000);
      return { handleScheduledEvent };
    });
    vi.doMock("../../../handlers/scheduled/public-runners", () => ({ PUBLIC_SLOT_RUNNER_LOADERS: {} }));
    vi.doMock("../../../handlers/scheduled/heavy-runners", () => ({ HEAVY_SLOT_RUNNER_LOADERS: {} }));
    try {
      // Dynamic imports are deliberate: this fixture exercises lazy initialization.
      const entry = role === "public" ? await import("../../../index") : await import("../../../index.heavy");
      const event = { cron: "0 * * * *", scheduledTime: entryMs } as ScheduledEvent;
      const env = { DB: makeCaptureDb([]) } as Env & HeavyEnv;
      const ctx = {} as ExecutionContext;
      await entry.default.scheduled(event, env, ctx);
      expect(Date.now()).toBe(entryMs + 2_000);
      expect(handleScheduledEvent).toHaveBeenCalledWith(event, env, ctx, role, {}, entryMs);
    } finally {
      vi.doUnmock("../../../handlers/scheduled");
      vi.doUnmock("../../../handlers/scheduled/public-runners");
      vi.doUnmock("../../../handlers/scheduled/heavy-runners");
      vi.resetModules();
    }
  });

  it("reads capabilities independently and only falls back to downstreamSafe when stablecoinsCache is nullish", () => {
    expect(parseStablecoinsCapabilities({
      itemCount: 1,
      metadata: JSON.stringify({ downstreamSafe: true, capabilities: null }),
    })).toEqual({ stablecoinsCache: true, depegPipeline: false });

    expect(parseStablecoinsCapabilities({
      itemCount: 1,
      metadata: JSON.stringify({ downstreamSafe: true, capabilities: { stablecoinsCache: "bad", depegPipeline: true } }),
    })).toEqual({ stablecoinsCache: false, depegPipeline: true });
  });
});

const ALCHEMY_API_KEY = "alchemy-test-key-placeholder";
const DRPC_API_KEY = "drpc-test-key-placeholder";
const DWELLIR_API_KEY = "dwellir-test-key-placeholder";
const LEDGER_KEY_PREFIX = "rpc:dwellir:credits:v1";
const CIRCUIT_CACHE_KEY = "circuit:dwellir-evm";
const JOB = "sync-stablecoins";

function currentWindow(): string {
  return new Date().toISOString().slice(0, 7);
}

function ledgerCacheKey(): string {
  return `${LEDGER_KEY_PREFIX}:${currentWindow()}`;
}

function ledgerRow(usedCredits: number): string {
  return JSON.stringify({ window: currentWindow(), usedCredits });
}

/** D1 double: records statements, serves seeded cache rows, and can fault cache reads. */
function makeContextDb(
  options: { cacheRows?: Record<string, string>; failCacheReadsFor?: readonly string[] } = {},
) {
  const calls: DbCall[] = [];
  const cacheRows = new Map<string, string>(Object.entries(options.cacheRows ?? {}));
  const failCacheReadsFor = options.failCacheReadsFor ?? [];

  const db = makeNoopD1({
    prepare: (sql: string) => {
      const statement = (args: unknown[] = []): D1PreparedStatement => ({
        bind: (...nextArgs: unknown[]) => statement(nextArgs),
        run: async () => {
          calls.push({ sql, args });
          if (sql.includes("INSERT INTO cache")) {
            const [key, value] = args;
            if (typeof key === "string" && typeof value === "string") {
              if (sql.includes("ON CONFLICT(key) DO NOTHING") && cacheRows.has(key)) {
                return { success: true, meta: { changes: 0 } } as D1Result<unknown>;
              }
              cacheRows.set(key, value);
            }
            return { success: true, meta: { changes: 1 } } as D1Result<unknown>;
          }
          if (sql.includes("UPDATE cache")) {
            const [value, _updatedAt, key, expectedValue] = args;
            if (typeof key === "string" && typeof value === "string") {
              const existing = cacheRows.get(key);
              if (existing == null || (typeof expectedValue === "string" && existing !== expectedValue)) {
                return { success: true, meta: { changes: 0 } } as D1Result<unknown>;
              }
              cacheRows.set(key, value);
              return { success: true, meta: { changes: 1 } } as D1Result<unknown>;
            }
          }
          return { success: true, meta: { changes: 1 } } as D1Result<unknown>;
        },
        all: async <T>() => ({ results: [] as T[], success: true, meta: {} }),
        first: async <T>() => {
          calls.push({ sql, args });
          if (!sql.includes("FROM cache")) return null as T | null;
          const key = String(args[0]);
          if (failCacheReadsFor.some((needle) => key.includes(needle))) {
            throw new Error("cache read unavailable");
          }
          const value = cacheRows.get(key);
          return (value == null ? null : { value, updated_at: Math.floor(Date.now() / 1000) }) as T | null;
        },
      } as unknown as D1PreparedStatement);
      return statement();
    },
    batch: async (statements: D1PreparedStatement[]) => Promise.all(statements.map((item) => item.run())),
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  });

  return {
    db,
    cacheRows,
    cacheReadsFor: (keyPrefix: string) =>
      calls.filter(({ sql, args }) => sql.includes("FROM cache") && String(args[0]).startsWith(keyPrefix)).length,
  };
}

function buildRuntime(options: {
  db: D1Database;
  dwellirApiKey?: string;
  maxCreditsPerMonth?: string;
  disabledChains?: string;
}): ScheduledRuntimeContext {
  return createScheduledRuntimeContext(
    createWorkerEnv({
      DB: options.db,
      ALCHEMY_API_KEY,
      DRPC_API_KEY,
      ...(options.dwellirApiKey ? { DWELLIR_API_KEY: options.dwellirApiKey } : {}),
      ...(options.maxCreditsPerMonth ? { DWELLIR_MAX_CREDITS_PER_MONTH: options.maxCreditsPerMonth } : {}),
      DWELLIR_ROUTING_DISABLED_CHAINS: options.disabledChains,
    }),
    {} as ExecutionContext,
    {
      cron: "*/15 * * * *",
      scheduleKey: "quarterHourly",
      scheduledTimeMs: null,
      slotStartedAt: Math.floor(Date.now() / 1000),
    },
  );
}

function dwellirUrls(chainRpcs: Map<string, ChainRpcConfig>): string[] {
  // Every denial case using this helper also proves required inventory survived.
  for (const chain of DWELLIR_ONLY_REGISTRY_CHAINS) expect(hasRegistryRpc(chainRpcs.get(chain)), chain).toBe(true);
  return [...chainRpcs.values()].flatMap((config) =>
    config.endpoints.filter((endpoint) => endpoint.operator === "dwellir").map((endpoint) => endpoint.url),
  );
}

function runJob(
  runtime: ScheduledRuntimeContext,
  fn: () => Promise<CronResult | void> = async () => ({ itemCount: 1 }),
): Promise<CronResult | void> {
  return runtime.runLeasedCron(JOB, async () => fn());
}

const dwellirRuntime = (db: Parameters<typeof buildRuntime>[0]["db"]) => buildRuntime({ db, dwellirApiKey: DWELLIR_API_KEY });

describe("scheduled runtime Dwellir enablement", () => {
  const warnings: string[] = [];

  beforeEach(() => {
    warnings.length = 0;
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("builds chainRpcs registry-only until a job runs", () => {
    const { db } = makeContextDb();
    const runtime = dwellirRuntime(db);
    const registryOnly = buildChainRpcs(ALCHEMY_API_KEY, DRPC_API_KEY);

    expect(dwellirUrls(runtime.chainRpcs)).toEqual([]);
    expect(runtime.dwellirNative).toBeUndefined();
    expect([...runtime.chainRpcs.keys()].sort()).toEqual([...registryOnly.keys()].sort());
    expect(runtime.chainRpcs.get("ethereum")?.endpoints).toEqual(registryOnly.get("ethereum")?.endpoints);
  });

  it("admits reviewed placement and adds supplemental-only chains on missing-record boot", async () => {
    const { db } = makeContextDb();
    const runtime = dwellirRuntime(db);
    const registryOnly = buildChainRpcs(ALCHEMY_API_KEY, DRPC_API_KEY);

    await runJob(runtime);

    expect(dwellirUrls(runtime.chainRpcs).sort()).toEqual(DWELLIR_CHAINS.map(dwellirRpcUrl).sort());
    expect(runtime.dwellirNative).toBeDefined();
    for (const [chainId, registryConfig] of registryOnly) {
      const endpoints = runtime.chainRpcs.get(chainId)?.endpoints ?? [];
      const dwellir = endpoints.filter((endpoint) => endpoint.operator === "dwellir");
      expect(dwellir.length).toBeLessThanOrEqual(1);
      expect(endpoints.filter((endpoint) => endpoint.operator !== "dwellir")).toEqual(registryConfig.endpoints);
    }
    for (const chain of ["ethereum", "mantle", "sonic", "gnosis", "tempo", "plasma", "base", "arbitrum", "optimism", "avalanche", "polygon"]) {
      expect(runtime.chainRpcs.get(chain)?.endpoints[0]).toMatchObject({ operator: "dwellir", position: "registry" });
    }
    expect(runtime.chainRpcs.get("base")?.endpoints.slice(0, 2).map((endpoint) => endpoint.operator))
      .toEqual(["dwellir", "alchemy"]);

    const ethereumEndpoints = runtime.chainRpcs.get("ethereum")?.endpoints ?? [];
    expect(ethereumEndpoints[0]).toMatchObject({
      url: "https://api-ethereum-mainnet.n.dwellir.com",
      operator: "dwellir",
      keyed: true,
      position: "registry",
      stateHistory: "archive",
    });
    expect(ethereumEndpoints.slice(1).map((endpoint) => endpoint.operator)).toEqual(["alchemy", "public"]);
    expect(logScanRpcEndpoints(runtime.chainRpcs.get("ethereum"))).toEqual(ethereumEndpoints);
    expect(logScanRpcEndpoints(runtime.chainRpcs.get("arbitrum")).map((endpoint) => endpoint.operator))
      .toEqual(["dwellir", "alchemy", "public"]);

    // Reviewed inventory exists before runtime admission; only routes are conditional.
    expect(hasRegistryRpc(registryOnly.get("megaeth"))).toBe(true);
    expect(registryRpcUrls(registryOnly.get("megaeth"))).toEqual([]);
    const megaeth = runtime.chainRpcs.get("megaeth");
    expect(hasRegistryRpc(megaeth)).toBe(true);
    expect((megaeth?.endpoints.filter((endpoint) => endpoint.position === "supplemental") ?? []).map((endpoint) => endpoint.operator)).toEqual(["alchemy"]);

    for (const chainId of DWELLIR_ONLY_REGISTRY_CHAINS) {
      expect(hasRegistryRpc(registryOnly.get(chainId)), chainId).toBe(true);
      expect(registryRpcUrls(registryOnly.get(chainId)), chainId).toEqual([]);
      const config = runtime.chainRpcs.get(chainId);
      expect(hasRegistryRpc(config), chainId).toBe(true);
      expect(registryRpcUrls(config), chainId).toHaveLength(1);
    }
  });

  it.each(["not-json", "{}", '{"state":"closed"}'])("denies malformed circuit %s without changing the map", async (value) => {
    const { db } = makeContextDb({ cacheRows: { [CIRCUIT_CACHE_KEY]: value } });
    const runtime = dwellirRuntime(db);
    const before = [...runtime.chainRpcs];
    await runJob(runtime);
    expect([...runtime.chainRpcs]).toEqual(before);
    expect(JSON.stringify([...runtime.chainRpcs])).toBe(JSON.stringify(before));
    expect(runtime.dwellirNative).toBeUndefined();
  });

  it("parses the runtime rollback CSV without withholding supplemental fallback", async () => {
    const { db } = makeContextDb();
    const runtime = buildRuntime({ db, dwellirApiKey: DWELLIR_API_KEY, disabledChains: " ETHEREUM, Arbitrum, MANTLE, Base,GNOSIS ,Sonic, Linea, typo,TYPO " });
    await runJob(runtime);
    for (const chain of ["ethereum", "arbitrum", "mantle", "base", "gnosis", "sonic", "linea"]) {
      const endpoints = runtime.chainRpcs.get(chain)!.endpoints;
      expect(endpoints[endpoints.length - 1]).toMatchObject({
        operator: "dwellir", position: DWELLIR_ONLY_REGISTRY_CHAINS.has(chain) ? "registry" : "supplemental", routingDisabled: true,
      });
    }
    expect(warnings.filter((line) => line.includes("dwellir_routing_disabled_unknown_chains"))).toHaveLength(1);
  });

  it("propagates native rollback IDs through the same runtime admission", async () => {
    const { db } = makeContextDb();
    const runtime = buildRuntime({ db, dwellirApiKey: DWELLIR_API_KEY,
      disabledChains: "Aptos, Movement, Tron, Starknet" });
    await runJob(runtime);
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    for (const network of ["aptos", "movement", "tron", "starknet"] as const) {
      await expect(runtime.dwellirNative!.readJson(network, "", new AbortController().signal))
        .rejects.toThrow("routing disabled");
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(warnings.filter((line) => line.includes("dwellir_routing_disabled_unknown_chains"))).toHaveLength(0);
  });

  it("withholds Dwellir and never reads the ledger without a key", async () => {
    const { db, cacheReadsFor } = makeContextDb();
    const runtime = buildRuntime({ db });
    const registryOnly = buildChainRpcs(ALCHEMY_API_KEY, DRPC_API_KEY);

    await runJob(runtime);

    expect(dwellirUrls(runtime.chainRpcs)).toEqual([]);
    expect(JSON.stringify([...runtime.chainRpcs])).toBe(JSON.stringify([...registryOnly]));
    expect(runtime.dwellirNative).toBeUndefined();
    expect([...runtime.chainRpcs.keys()].sort()).toEqual([...registryOnly.keys()].sort());
    expect(cacheReadsFor(LEDGER_KEY_PREFIX)).toBe(0);
    expect(cacheReadsFor(CIRCUIT_CACHE_KEY)).toBe(0);
  });

  it("withholds Dwellir once the monthly credit budget is exhausted", async () => {
    const { db, cacheReadsFor } = makeContextDb({
      cacheRows: { [ledgerCacheKey()]: ledgerRow(1_000) },
    });
    const runtime = buildRuntime({ db, dwellirApiKey: DWELLIR_API_KEY, maxCreditsPerMonth: "1000" });
    const before = JSON.stringify([...runtime.chainRpcs]);

    await runJob(runtime);

    expect(dwellirUrls(runtime.chainRpcs)).toEqual([]);
    expect(JSON.stringify([...runtime.chainRpcs])).toBe(before);
    expect(runtime.dwellirNative).toBeUndefined();
    expect(cacheReadsFor(LEDGER_KEY_PREFIX)).toBe(1);
    // The circuit is never probed when the budget already forbids Dwellir.
    expect(cacheReadsFor(CIRCUIT_CACHE_KEY)).toBe(0);
  });

  it("withholds Dwellir when the credit ledger cannot be read", async () => {
    const { db } = makeContextDb({ cacheRows: { [ledgerCacheKey()]: "not-json" } });
    const runtime = dwellirRuntime(db);
    const before = JSON.stringify([...runtime.chainRpcs]);

    await runJob(runtime);

    expect(dwellirUrls(runtime.chainRpcs)).toEqual([]);
    expect(JSON.stringify([...runtime.chainRpcs])).toBe(before);
    expect(runtime.dwellirNative).toBeUndefined();
  });

  it("withholds Dwellir while the circuit is open within its cooldown window", async () => {
    const openedAtSec = Math.floor(Date.now() / 1000);
    const circuitRow = JSON.stringify({
      state: "open",
      consecutiveFailures: 3,
      lastFailureAt: openedAtSec,
      lastSuccessAt: null,
      openedAt: openedAtSec,
    });
    const { db, cacheReadsFor, cacheRows } = makeContextDb({
      cacheRows: { [ledgerCacheKey()]: ledgerRow(0), [CIRCUIT_CACHE_KEY]: circuitRow },
    });
    const runtime = dwellirRuntime(db);
    const before = JSON.stringify([...runtime.chainRpcs]);

    await runJob(runtime);
    await runJob(runtime);

    expect(dwellirUrls(runtime.chainRpcs)).toEqual([]);
    expect(JSON.stringify([...runtime.chainRpcs])).toBe(before);
    expect(runtime.dwellirNative).toBeUndefined();
    expect(cacheReadsFor(LEDGER_KEY_PREFIX)).toBe(1);
    expect(cacheReadsFor(CIRCUIT_CACHE_KEY)).toBe(1);
    expect(cacheRows.get(CIRCUIT_CACHE_KEY)).toBe(circuitRow);
  });

  it("preview-admits Dwellir once cooldown elapses without claiming a probe on non-Dwellir jobs, then recovers on live traffic", async () => {
    const openedAtSec = Math.floor(Date.now() / 1000) - (CIRCUIT_PROBE_INTERVAL_SEC + 1);
    const circuitRow = JSON.stringify({
      state: "open",
      consecutiveFailures: 3,
      lastFailureAt: openedAtSec,
      lastSuccessAt: null,
      openedAt: openedAtSec,
    });
    const { db, cacheRows } = makeContextDb({
      cacheRows: { [ledgerCacheKey()]: ledgerRow(0), [CIRCUIT_CACHE_KEY]: circuitRow },
    });
    const runtime = dwellirRuntime(db);

    // Non-Dwellir job makes no Dwellir requests and leaves the open row untouched for the next caller.
    await runJob(runtime);
    expect(dwellirUrls(runtime.chainRpcs).length).toBeGreaterThan(0);
    expect(runtime.dwellirNative).toBeDefined();
    expect(cacheRows.get(CIRCUIT_CACHE_KEY)).toBe(circuitRow);

    // Live Dwellir native traffic claims the half-open probe and closes the circuit on success.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ledger_version: "1" })));
    await runJob(runtime, async () => {
      await runtime.dwellirNative!.readJson("aptos", "", new AbortController().signal);
      return { itemCount: 1 };
    });

    expect(JSON.parse(String(cacheRows.get(CIRCUIT_CACHE_KEY)))).toMatchObject({
      state: "closed",
      consecutiveFailures: 0,
      openedAt: null,
    });
  });

  it("reads the budget once for concurrently started jobs", async () => {
    const { db, cacheReadsFor } = makeContextDb({ cacheRows: { [ledgerCacheKey()]: ledgerRow(0) } });
    const runtime = dwellirRuntime(db);

    await Promise.all([runJob(runtime), runJob(runtime)]);

    expect(dwellirUrls(runtime.chainRpcs).length).toBeGreaterThan(0);
    expect(cacheReadsFor(LEDGER_KEY_PREFIX)).toBe(1);
  });

  it("fails closed, logs once, and keeps the job running when enablement errors", async () => {
    const { db } = makeContextDb({
      cacheRows: { [ledgerCacheKey()]: ledgerRow(0) },
      failCacheReadsFor: [CIRCUIT_CACHE_KEY],
    });
    const runtime = dwellirRuntime(db);

    const first = await runJob(runtime, async () => ({ itemCount: 5 }));
    const second = await runJob(runtime, async () => ({ itemCount: 6 }));

    expect(first).toMatchObject({ itemCount: 5 });
    expect(second).toMatchObject({ itemCount: 6 });
    expect(dwellirUrls(runtime.chainRpcs)).toEqual([]);
    expect(warnings.filter((line) => line.includes("dwellir_runtime_enablement_failed"))).toHaveLength(1);
  });

  it("flushes credits accrued by a successful job body into the monthly ledger", async () => {
    const { db, cacheRows } = makeContextDb();
    const runtime = dwellirRuntime(db);

    const result = await runJob(runtime, async () => {
      recordDwellirCredits(3);
      return { itemCount: 7 };
    });

    expect(result).toMatchObject({ itemCount: 7 });
    expect(JSON.parse(String(cacheRows.get(ledgerCacheKey())))).toEqual({
      window: currentWindow(),
      usedCredits: 3,
    });
  });

  it("flushes credits accrued by a throwing job body and preserves the failure", async () => {
    const { db, cacheRows } = makeContextDb();
    const runtime = dwellirRuntime(db);

    await expect(
      runJob(runtime, async () => {
        recordDwellirCredits(2);
        throw new Error("job body failed");
      }),
    ).rejects.toThrow("job body failed");

    expect(JSON.parse(String(cacheRows.get(ledgerCacheKey())))).toEqual({
      window: currentWindow(),
      usedCredits: 2,
    });
  });
});
