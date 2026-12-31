import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";

const fixtures = createLatestSchemaFixtureTracker();
const options = { operatorTelegramCreds: { botToken: "bot", chatId: "ops" } };
const canaryOptions = { ...options, workerCanaryMode: "status" as const };
afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const { buildCacheStatusesMock, sendToChatMock, loadPublicationHealthMock } = vi.hoisted(() => ({
  buildCacheStatusesMock: vi.fn(),
  sendToChatMock: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  loadPublicationHealthMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
}));

vi.mock("../../lib/safety-score-v9/publication-health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/safety-score-v9/publication-health")>()),
  loadSafetyScoreV9PublicationHealth: loadPublicationHealthMock,
}));

vi.mock("../../lib/status/cache-freshness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/status/cache-freshness")>()),
  buildCacheStatuses: buildCacheStatusesMock,
}));

vi.mock("../../telegram/delivery/telegram", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../telegram/delivery/telegram")>()),
  sendToChat: sendToChatMock,
}));

import { CRON_JOB_DEFINITIONS } from "@shared/lib/cron-jobs";
import { CACHE_FRESHNESS_LANES } from "@shared/lib/api-freshness";
import { WORKER_ACTIVE_IDS, WORKER_READABLE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { CRON_RUNS_RETENTION_SEC } from "@shared/lib/retention-policy";
import { ACTIVE_CANARY_CHECK_IDS } from "../../lib/canary-checks";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import {
  CRON_STALENESS_ALERT_COOLDOWN_SEC as COOLDOWN_SEC,
  deriveCronFreshnessProducers,
  loadDetailWriteFailures,
  runCronStalenessWatchdog,
} from "../cron-staleness-watchdog";
import { ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import {
  buildSupplySnapshotCompletionMarker,
  buildSupplySnapshotCoverageExpectation,
} from "../../lib/supply-snapshot-completion";

interface FakeFailureRow {
  key: string;
  value: string;
  updated_at: number;
}

interface FakeOperatorWatchRows {
  canaryRows?: Array<Record<string, unknown>>;
  probeRow?: Record<string, unknown> | null;
  psiDailyRow?: { computed_at: number; input_snapshot: string } | null;
  blacklistReadError?: boolean;
  canaryReadError?: boolean;
}

function defaultBlacklistSyncState(nowSec: number) {
  return CONTRACT_CONFIGS
    .filter((config) => WORKER_ACTIVE_IDS.has(config.stablecoinId))
    .map((config) => ({
      config_key: config.configKey,
      last_block: 1,
      cursor_value: null,
      attempt_generation: 1,
      last_attempted_at: nowSec - 60,
      last_succeeded_at: nowSec - 60,
      last_skipped_at: null,
      last_failed_at: null,
      consecutive_skips: 0,
      consecutive_failures: 0,
      last_outcome: "attempted",
    }));
}

function staleBlacklistConfig() {
  const now = epochNow(), config = CONTRACT_CONFIGS.find((c) => WORKER_ACTIVE_IDS.has(c.stablecoinId))!, states = defaultBlacklistSyncState(now);
  for (const s of states) if (s.config_key === config.configKey) s.last_succeeded_at = now - 12 * 3600 - 1;
  return { config, states };
}

/** Latest-schema fixtures start with an empty blacklist state table; seed a healthy roster. */
function openFixture() {
  const opened = fixtures.open();
  const insert = opened.sqlite.prepare(
    `INSERT INTO blacklist_sync_state (config_key, last_block, last_attempted_at, last_succeeded_at, last_outcome)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(config_key) DO UPDATE SET
       last_attempted_at = excluded.last_attempted_at,
       last_succeeded_at = excluded.last_succeeded_at,
       last_outcome = excluded.last_outcome`,
  );
  const rows = new Map(
    defaultBlacklistSyncState(Math.floor(Date.now() / 1000)).map((row) => [row.config_key, row]),
  );
  for (const row of rows.values()) {
    insert.run(row.config_key, row.last_block, row.last_attempted_at, row.last_succeeded_at, row.last_outcome);
  }
  return opened;
}

function fakeDb(
  failureRows: FakeFailureRow[] = [],
  producerPublishedAt?: number,
  operatorWatch: FakeOperatorWatchRows = {},
  blacklistSyncState?: unknown[],
): D1Database {
  const cacheRows = new Map<string, { value: string; updated_at: number }>();
  const statement = (sql: string, args: unknown[]) => ({
    first: async () => {
      if (sql.startsWith("SELECT value, updated_at FROM cache WHERE key = ?")) {
        return cacheRows.get(args[0] as string) ?? null;
      }
      return null;
    },
    run: async () => {
      if (sql.startsWith("INSERT INTO cache")) {
        cacheRows.set(args[0] as string, { value: args[1] as string, updated_at: args[2] as number });
      } else if (sql.startsWith("DELETE")) {
        const cutoff = args[1] as number;
        for (let i = failureRows.length - 1; i >= 0; i -= 1) {
          if (failureRows[i].updated_at < cutoff && !WORKER_ACTIVE_IDS.has(failureRows[i].key.slice("detail-write-failure:".length))) failureRows.splice(i, 1);
        }
      }
      return { meta: { changes: 0 } };
    },
  });
  return {
    prepare: (sql: string) => {
      const all = async (args: unknown[]) => {
        if (sql.includes("AS last_liveness_at")) {
          const started_at = Math.floor(Date.now() / 1000);
          return { results: (JSON.parse(args[0] as string) as string[]).map((job) => ({
            job,
            last_success_at: producerPublishedAt ?? started_at,
            last_liveness_at: producerPublishedAt ?? started_at,
            last_run_at: started_at,
            last_status: "ok",
          })) };
        }
        if (sql.includes("FROM blacklist_sync_state")) {
          if (operatorWatch.blacklistReadError) throw new Error("D1 unavailable");
          return {
            results: blacklistSyncState ?? defaultBlacklistSyncState(Math.floor(Date.now() / 1000)),
          };
        }
        if (sql.startsWith("SELECT key, value, updated_at FROM cache WHERE key IN")) {
          return {
            results: (args as string[]).flatMap((key) => {
              const row = cacheRows.get(key);
              return row ? [{ key, value: row.value, updated_at: row.updated_at }] : [];
            }),
          };
        }
        if (sql.startsWith("SELECT key, updated_at FROM cache WHERE key IN")) {
          return { results: [] };
        }
        if (sql.includes("FROM worker_canary_runs")) {
          if (operatorWatch.canaryReadError) throw new Error("D1 unavailable");
          return { results: operatorWatch.canaryRows ?? [] };
        }
        if (sql.includes("FROM api_keys")) {
          return { results: [] };
        }
        if (sql.includes("supply-integrity-previous-rows") || sql.includes("FROM supply_history")) {
          return { results: [] };
        }
        if (sql.includes("'sync-yield-data'") || sql.includes("'sync-cl-exit-depth'")) {
          // No yield/measured-execution generations: the producer-quality
          // section stays unknown rather than claiming healthy coverage.
          return { results: [] };
        }
        if (sql.includes("FROM cron_runs")) {
          // No sync-stablecoins/charts run evidence: the supply dimensions
          // stay unknown rather than claiming healthy values.
          return { results: [] };
        }
        return { results: failureRows };
      };
      return {
        ...statement(sql, []),
        all: () => all([]),
        bind: (...args: unknown[]) => ({
          ...statement(sql, args),
          first: async () => {
            if (sql.startsWith("SELECT value, updated_at FROM cache WHERE key = ?")) {
              return cacheRows.get(args[0] as string) ?? null;
            }
            if (sql.includes("FROM status_probe_runs")) return operatorWatch.probeRow ?? null;
            if (sql.startsWith("SELECT computed_at, input_snapshot FROM stability_index")) {
              return operatorWatch.psiDailyRow ?? null;
            }
            return null;
          },
          all: () => all(args),
        }),
      };
    },
  } as unknown as D1Database;
}

function startClock(at: number | Date = new Date("2026-08-22T12:00:00Z")) {
  vi.useFakeTimers();
  vi.setSystemTime(at);
}

const mockCaches = (caches: Record<string, unknown>) =>
  buildCacheStatusesMock.mockResolvedValue({ caches, warnings: [], failures: [], diagnostics: [] });

function mockCacheStatus(ages: Record<string, number | null>) {
  mockCaches({
    stablecoins: { ageSeconds: ages.stablecoins ?? 0 },
    "fx-rates": { ageSeconds: ages["fx-rates"] ?? 0 },
    "dex-liquidity": { ageSeconds: ages["dex-liquidity"] ?? 0 },
    "yield-data": { ageSeconds: ages["yield-data"] ?? 0 },
    dews: { ageSeconds: ages.dews ?? 0 },
    "stablecoin-charts": { ageSeconds: ages["stablecoin-charts"] ?? 0 },
    "usds-status": { ageSeconds: ages["usds-status"] ?? 0 },
  });
}

function seedOtherFreshnessProducers(sqlite: ReturnType<typeof fixtures.open>["sqlite"], nowSec: number) {
  const runs = sqlite.prepare(
    "INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata) VALUES (?, ?, 1, 'ok', 1, ?)",
  );
  for (const definition of CRON_JOB_DEFINITIONS) {
    if (definition.freshnessSurface === "none"
      || definition.job === "sync-stablecoins"
      || definition.job === "sync-stablecoin-charts") continue;
    runs.run(definition.job, nowSec - 600, JSON.stringify({ published: true }));
  }
  // The control-plane liveness lane needs a completed dispatch run; the
  // freshnessSurface:none filter above omits it from the generic seed.
  runs.run("dispatch-telegram-alerts", nowSec - 60, JSON.stringify({ published: true }));
  return runs;
}

function seedStablecoinFreshness(runs: ReturnType<typeof seedOtherFreshnessProducers>, nowSec: number, observedCount: number) {
  for (const startedAt of [nowSec - 900, nowSec - 1_800]) {
    runs.run("sync-stablecoins", startedAt, JSON.stringify({
      priceSourceHealth: {
        active: { supplyCoverage: { complete: true, observedCount, unavailableCount: 0 } },
      },
    }));
  }
  runs.run("sync-stablecoin-charts", nowSec - 600, JSON.stringify({ reason: "published" }));
}

const expectSends = (count: number) => expect(sendToChatMock).toHaveBeenCalledTimes(count);
const epochNow = () => Math.floor(Date.now() / 1000);
const cacheInsert = (sqlite: ReturnType<typeof fixtures.open>["sqlite"], value = "?") =>
  sqlite.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, ${value}, ?)`);
const meta = (result: { metadata?: string | null }) => JSON.parse(result.metadata ?? "{}");
const runWatchdog = (db: D1Database, opts: Parameters<typeof runCronStalenessWatchdog>[2] = options) => runCronStalenessWatchdog(db, undefined, opts);
const runCanary = (db: D1Database) => runWatchdog(db, canaryOptions);

const cachedAssets = (ids: string[], supplyObservedAt: number, peggedUSD: number, carriedAt?: (id: string) => number | undefined) =>
  JSON.stringify({
    peggedAssets: ids.map((id) => ({
      id, symbol: id.slice(0, 4).toUpperCase(), name: id, price: 1,
      supplySource: "defillama", supplyObservedAt: carriedAt?.(id) ?? supplyObservedAt,
      ...(carriedAt?.(id) == null ? {} : { supplyRestored: true }),
      circulating: { peggedUSD },
    })),
  });

const completionMarker = (today: number, ids: string[]) => ({
  ...buildSupplySnapshotCompletionMarker({
    snapshotDate: today,
    coverage: buildSupplySnapshotCoverageExpectation(ids, []),
    accountedActiveCount: ids.length,
    ownedRowIds: ids,
    missingActiveIds: [],
    unavailableActiveIds: [],
  }),
  writtenRows: ids.length,
});

function expectSentMessage(count: number, index: number, text: string) {
  expectSends(count);
  expect(sendToChatMock.mock.calls[index]?.[1]).toContain(text);
}

describe("cron staleness watchdog", () => {
  beforeEach(() => {
    buildCacheStatusesMock.mockReset();
    sendToChatMock.mockClear();
    sendToChatMock.mockResolvedValue({ ok: true });
    loadPublicationHealthMock.mockReset();
    loadPublicationHealthMock.mockResolvedValue(null);
  });

  it("alerts detail write failures and reports their recovery once the marker clears", async () => {
    startClock();
    const failureRows = [{ key: "detail-write-failure:usdt-tether", value: '{"reason":"value-too-large"}', updated_at: epochNow() - 60 }];
    const db = fakeDb(failureRows); mockCacheStatus({});
    await runWatchdog(db); expectSentMessage(1, 0, "Detail cache write failures: usdt-tether (value-too-large)");
    failureRows.splice(0); vi.setSystemTime(new Date("2026-08-22T13:00:00Z"));
    const recovery = await runWatchdog(db); expectSentMessage(2, 1, "Detail cache writes recovered: usdt-tether (was: value-too-large)");
    expect(meta(recovery).alertTransitions).toMatchObject({ recovered: ["detail-write:usdt-tether"], sent: true });
  });

  it("alerts a blacklist config that has not succeeded for two producer intervals", async () => {
    startClock();
    const { config, states } = staleBlacklistConfig();
    const db = fakeDb([], undefined, {}, states); mockCacheStatus({});
    const raised = await runWatchdog(db); expectSentMessage(1, 0, "Stale blacklist configs");
    expect(sendToChatMock.mock.calls[0]?.[1]).toContain(config.stablecoin);
    expect(meta(raised).firedRuleIds).toContain("blacklist-config-stale");
    expect(meta(raised).quality.reasons).toContain("blacklist-config-stale");
    vi.setSystemTime(new Date("2026-08-22T13:00:00Z"));
    for (const s of states) s.last_succeeded_at = epochNow() - 60;
    const recovered = await runWatchdog(db); expectSentMessage(2, 1, "Blacklist configs recovered");
    expect(meta(recovered).alertTransitions).toMatchObject({ recovered: [`blacklist-config:${config.configKey}`], sent: true });
  });

  it("holds a stale blacklist config through a failed watch read and recovers it once", async () => {
    startClock();
    const { config, states } = staleBlacklistConfig();
    const operatorWatch: FakeOperatorWatchRows = {}, db = fakeDb([], undefined, operatorWatch, states); mockCacheStatus({});
    await runWatchdog(db); expectSends(1);
    vi.setSystemTime(new Date("2026-08-22T13:00:00Z")); operatorWatch.blacklistReadError = true;
    const blind = meta(await runWatchdog(db)); expectSends(1);
    expect(blind.alertTransitions.recovered).toEqual([]); expect(blind.quality.reasons).toContain("blacklist-config-watch-unavailable");
    operatorWatch.blacklistReadError = false;
    for (const s of states) s.last_succeeded_at = epochNow() - 60;
    const recovered = await runWatchdog(db); expectSends(2);
    expect(meta(recovered).alertTransitions).toMatchObject({ recovered: [`blacklist-config:${config.configKey}`], sent: true });
  });

  it("keeps a never-succeeded blacklist config raised while its next run is in flight or abandoned", async () => {
    startClock(); mockCacheStatus({});
    const config = CONTRACT_CONFIGS.find((c) => WORKER_ACTIVE_IDS.has(c.stablecoinId))!, key = `blacklist-config:${config.configKey}`;
    const states = defaultBlacklistSyncState(epochNow());
    const attempt = (outcome: string, attemptedAt: number) => {
      for (const s of states) {
        if (s.config_key === config.configKey) Object.assign(s, { last_succeeded_at: null, last_attempted_at: attemptedAt, last_outcome: outcome, consecutive_failures: 3 });
        else s.last_succeeded_at = epochNow() - 60;
      }
    };
    const db = fakeDb([], undefined, {}, states);
    attempt("provider_error", epochNow() - 60);
    expect(meta(await runWatchdog(db)).alertTransitions.stale).toEqual([key]); expectSends(1);
    vi.setSystemTime(new Date("2026-08-22T14:09:00Z")); const claimedAt = epochNow() - 360;
    attempt("running", claimedAt);
    const inFlight = meta(await runWatchdog(db));
    expect(inFlight.alertTransitions).toMatchObject({ stale: [], recovered: [] });
    expect(inFlight.quality?.reasons ?? []).not.toContain("blacklist-config-stale");
    vi.setSystemTime(new Date("2026-08-22T14:24:00Z")); attempt("running", claimedAt);
    const abandoned = meta(await runWatchdog(db));
    expect(abandoned.alertTransitions).toMatchObject({ stale: [], recovered: [] });
    expect(abandoned.quality.reasons).toContain("blacklist-config-stale");
    expectSends(1);
  });

  it("reports a stuck mint/burn config recovering once it advances again", async () => {
    startClock(); mockCacheStatus({});
    const { sqlite, db } = openFixture();
    const config = MINT_BURN_CONFIGS.find((c) => c.enabled !== false && WORKER_ACTIVE_IDS.has(c.stablecoinId))!;
    const configKey = mintBurnConfigKey(config), stateKey = "mint-burn:attempt-state:sync-mint-burn-extended";
    const attemptState = (consecutiveIncomplete: number) => JSON.stringify({
      version: 1, updatedAt: epochNow() - 60,
      entries: { [configKey]: { firstObservedAt: epochNow() - 86_400, lastAttemptedAt: epochNow() - 60, lastDisposition: "attempted", providerDeferredUntil: null, consecutiveIncomplete } },
    });
    cacheInsert(sqlite).run(stateKey, attemptState(2), epochNow() - 60);
    sqlite.prepare("INSERT INTO api_keys (id, key_prefix, secret_hash, name, created_at, updated_at, expires_at) VALUES (145, 'p', 'h', 'n', 1, 1, ?)").run(epochNow() + 86_400);
    const raised = await runWatchdog(db);
    expect(String(sendToChatMock.mock.calls)).toContain("expiring within 14 days: key 145 (no plan, ");
    expect(sendToChatMock.mock.calls.map((c) => String(c[1] ?? "")).join("\n")).toContain("Stuck mint/burn configs");
    expect(meta(raised).alertTransitions.stale).toContain(`mint-burn-config:${configKey}`);
    expect(meta(raised).firedRuleIds).toContain("api-key-expiry");
    expect(meta(raised).quality.reasons).toContain("api-key-expiry");
    expect(meta(raised).apiKeyExpiryWatch).toMatchObject({
      readFailed: false,
      conditions: [expect.objectContaining({ section: "api-key-expiry", id: "145", active: true })],
    });
    expect(raised.itemCount).toBeGreaterThanOrEqual(2);
    const before = sendToChatMock.mock.calls.length;
    vi.setSystemTime(new Date("2026-08-22T13:00:00Z"));
    sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?").run(attemptState(0), epochNow() - 60, stateKey);
    sqlite.exec("DROP TABLE api_keys");
    const recovered = await runWatchdog(db);
    expect(recovered.status).toBe("degraded");
    expect(meta(recovered).reason).toBe("api-key-expiry-watch-read-failed");
    expect(meta(recovered).itemCountPartial).toBe(true);
    expect(meta(recovered).apiKeyExpiryWatch).toMatchObject({ readFailed: true, activeCount: null });
    expect(meta(recovered).alertTransitions.recovered).not.toContain("api-key-expiry:145");
    expect(sendToChatMock.mock.calls.slice(before).map((c) => String(c[1] ?? "")).join("\n")).toContain("Mint/burn configs recovered");
    expect(meta(recovered).alertTransitions.recovered).toContain(`mint-burn-config:${configKey}`);
  });

  it("alerts a held Safety Score publication and keeps it pending while the health read fails", async () => {
    startClock(); const db = fakeDb(); mockCacheStatus({});
    loadPublicationHealthMock.mockResolvedValue({ status: "held", reasons: [{ code: "coverage-below-floor" }] });
    const held = await runWatchdog(db);
    expect(sendToChatMock.mock.calls[0]?.[1]).toContain("Safety Score publication held: v9 (coverage-below-floor)");
    expect(meta(held).firedRuleIds).toContain("safety-publication-held");
    vi.setSystemTime(new Date("2026-08-22T13:00:00Z")); loadPublicationHealthMock.mockRejectedValue(new Error("read failed"));
    await runWatchdog(db); expectSends(1);
    vi.setSystemTime(new Date("2026-08-22T14:00:00Z")); loadPublicationHealthMock.mockResolvedValue({ status: "accepted", reasons: [] });
    await runWatchdog(db); expectSentMessage(2, 1, "Safety Score publication released: v9 (was: coverage-below-floor)");
  });

  it("does not expect evidence from the retired Workflow observer", async () => {
    mockCacheStatus({});
    const metadata = JSON.parse((await runCronStalenessWatchdog(fakeDb())).metadata!);
    const job = "compute-safety-score-v9-workflow";
    expect(metadata.checkedProducers.includes(job)).toBe(false);
    expect(metadata.stale.some((o: { producerJob: string }) => o.producerJob === job)).toBe(false);
    expect(metadata.checkedProducers).toContain("compute-safety-score-v9");
  });

  it("treats a stalled dispatch-telegram-alerts run as a stale control-plane producer", async () => {
    startClock();
    mockCacheStatus({});
    const nowSec = Math.floor(Date.now() / 1000);
    const result = await runWatchdog(fakeDb([], nowSec - 700));
    const metadata = meta(result);
    expect(metadata.stale).toContainEqual(expect.objectContaining({
      producerJob: "dispatch-telegram-alerts",
      livenessOnly: true,
      thresholdSec: 600,
      ageSeconds: 700,
    }));
    expect(sendToChatMock.mock.calls[0]?.[1] ?? "")
      .toContain("dispatch-telegram-alerts (last completed run 700s; budget 600s)");
    expect(metadata.firedRuleIds).toContain("producer-stale");
  });

  it("raises and clears the daily PSI sample-coverage condition", async () => {
    startClock(new Date("2026-08-22T12:00:00Z"));
    mockCacheStatus({});
    const dailyRow = {
      computed_at: Math.floor(Date.parse("2026-08-21T00:00:00Z") / 1000),
      input_snapshot: JSON.stringify({ sampleCount: 10 }),
    };
    const db = fakeDb([], undefined, { psiDailyRow: dailyRow });

    const raised = await runWatchdog(db);
    const raisedMetadata = meta(raised);
    expect(raisedMetadata.psiDailyCoverage).toMatchObject({
      status: "shortfall",
      sampleCount: 10,
      expectedSampleCount: 48,
      minimumSampleCount: 39,
    });
    expect(raisedMetadata.firedRuleIds).toContain("psi-daily-coverage");
    expect(raisedMetadata.quality.reasons).toContain("psi-daily-sample-coverage");
    expect(sendToChatMock.mock.calls[0]?.[1] ?? "")
      .toContain("Daily PSI sample coverage low: daily PSI 10/48 samples (floor 39)");

    await runWatchdog(db);
    expectSends(1);

    dailyRow.input_snapshot = JSON.stringify({ sampleCount: 48 });
    vi.setSystemTime(new Date(Date.now() + COOLDOWN_SEC * 1_000));
    const recovered = await runWatchdog(db);
    expect(meta(recovered).alertTransitions.recovered)
      .toContain("psi-daily-coverage:daily");
    expect(sendToChatMock.mock.calls[1]?.[1] ?? "")
      .toContain("Daily PSI sample coverage restored: daily (was: PSI 10/48 samples (floor 39))");
  });

  it("retains assessed cache and cron generation clocks with the watchdog budgets", async () => {
    const now = 1_790_000_000;
    startClock(now * 1000);
    const publishedAt = now - 7 * 86400;
    mockCaches({ "dex-liquidity": { ageSeconds: now - publishedAt, publishedAt, generationId: "dex-generation:42" } });
    const result = await runCronStalenessWatchdog(fakeDb([], publishedAt));
    const metadata = JSON.parse(result.metadata!);
    expect(metadata.stale.find((observation: { cacheKey: string }) => observation.cacheKey === "dex-liquidity")).toMatchObject({
      publishedAt, generationId: "dex-generation:42", assessedAt: now,
      ageSeconds: now - publishedAt, thresholdSec: 2 * CACHE_FRESHNESS_LANES.dexLiquidity.producerIntervalSec,
    });
    const cron = metadata.stale.find((observation: { laneKey: string | null; publishedAt: number }) =>
      observation.laneKey === null && observation.publishedAt === publishedAt);
    expect(cron).toMatchObject({ publishedAt, generationId: null, assessedAt: now, ageSeconds: now - publishedAt });
    expect(cron.thresholdSec).toBeGreaterThan(0);
  });

  it("derives consumer freshness coverage from the canonical producer registry", () => {
    const added = { ...CRON_JOB_DEFINITIONS[0], job: "sync-new-consumer-surface", intervalSec: 600 };
    const producers = deriveCronFreshnessProducers([...CRON_JOB_DEFINITIONS, added]);
    expect(producers.map((p) => p.producerJob)).toEqual(expect.arrayContaining([
      "sync-stablecoin-charts", "sync-blacklist", "sync-mint-burn", "sync-live-reserves", "compute-safety-score-v9",
    ]));
    expect(producers).toContainEqual(expect.objectContaining({ producerJob: "sync-new-consumer-surface", thresholdSec: 1_800 }));
  });

  it("excludes producers whose staleness threshold exceeds cron_runs retention", () => {
    const monthly = { ...CRON_JOB_DEFINITIONS[0], job: "yield-coverage-audit-like", intervalSec: 30 * 86_400 };
    const jobs = deriveCronFreshnessProducers([...CRON_JOB_DEFINITIONS, monthly]).map((p) => p.producerJob);
    expect(jobs).not.toContain("yield-coverage-audit-like"); expect(jobs).not.toContain("yield-coverage-audit");
  });

  it.each([0, 1])("admits a producer only while its threshold fits retention (excess %s)", (excessSec) => {
    const p = { ...CRON_JOB_DEFINITIONS[0], job: "retention-boundary-producer", freshnessSurface: "consumer" as const, intervalSec: (CRON_RUNS_RETENTION_SEC + excessSec) / 3 };
    expect(deriveCronFreshnessProducers([p]).map(({ producerJob }) => producerJob)).toEqual(excessSec === 0 ? [p.job] : []);
  });

  it("flags watched freshness lanes beyond twice their producer interval", async () => {
    startClock();
    mockCacheStatus({ stablecoins: 1_801, "fx-rates": 1_799, "dex-liquidity": 14_401, "yield-data": 3_600, dews: 1_000 });
    expect(meta(await runWatchdog(fakeDb([]))).stale.map((e: { cacheKey: string }) => e.cacheKey)).toEqual(["stablecoins", "dex-liquidity"]);
  });

  it("treats missing or malformed watched cache freshness as stale", async () => {
    startClock();
    mockCaches({ stablecoins: { ageSeconds: Number.NaN }, "fx-rates": { ageSeconds: Number.POSITIVE_INFINITY }, "dex-liquidity": { ageSeconds: 0 }, dews: { ageSeconds: 0 }, "stablecoin-charts": { ageSeconds: 0 }, "usds-status": { ageSeconds: 0 } });
    expect(meta(await runWatchdog(fakeDb([]))).stale.map((e: { cacheKey: string }) => e.cacheKey)).toEqual(["stablecoins", "fx-rates", "yield-data"]);
  });

  it.each([-1, Number.NEGATIVE_INFINITY, 1_800])("keeps clamped or boundary cache age %s fresh", async (ageSeconds) => {
    startClock(); mockCacheStatus({ stablecoins: ageSeconds });
    expect(meta(await runWatchdog(fakeDb([]))).stale).toEqual([]);
  });

  it("alerts FX publication degradation and a missed daily slot, then reports recovery", async () => {
    startClock(new Date("2026-08-22T12:00:00Z"));
    const slotStart = Date.UTC(2026, 7, 22, 8, 0, 0) / 1000, db = fakeDb();
    const baseCaches = { stablecoins: { ageSeconds: 0 }, "dex-liquidity": { ageSeconds: 0 }, "yield-data": { ageSeconds: 0 }, dews: { ageSeconds: 0 }, "stablecoin-charts": { ageSeconds: 0 } };
    mockCaches({ ...baseCaches, "fx-rates": { ageSeconds: 60, publishedAt: epochNow() - 60, mode: "cached-fallback", sourceStatus: "stale", consecutiveFallbackRuns: 3, warning: "peggedEUR business-daily reference is 2 publishes behind" }, "usds-status": { ageSeconds: 1_000, publishedAt: slotStart - 86_400 } });
    const raised = await runWatchdog(db), text = String(sendToChatMock.mock.calls[0]?.[1] ?? "");
    expect(text).toContain("FX rate publication degraded"); expect(text).toContain("peggedEUR business-daily reference is 2 publishes behind");
    expect(text).toContain("FX rate publication degraded: source stale: "); expect(text).toContain("cached fallback (3 consecutive runs)");
    expect(text).toContain("Daily pricing lanes incomplete");
    expect(meta(raised).alertTransitions).toMatchObject({ stale: expect.arrayContaining(["fx-rates:source-stale", "fx-rates:cached-fallback"]) });
    expect(meta(raised).firedRuleIds).toEqual(expect.arrayContaining(["fx-source-stale", "fx-cached-fallback", "daily-lane-completion"]));
    vi.setSystemTime(new Date(Date.now() + COOLDOWN_SEC * 1_000));
    mockCaches({ ...baseCaches, "fx-rates": { ageSeconds: 60, publishedAt: epochNow() - 60, mode: "live", sourceStatus: "fresh", consecutiveFallbackRuns: 0 }, "usds-status": { ageSeconds: 60, publishedAt: slotStart + 60 } });
    await runWatchdog(db);
    const recoveryText = String(sendToChatMock.mock.calls[1]?.[1] ?? "");
    expect(recoveryText).toContain("FX rate publication recovered"); expect(recoveryText).toContain("Daily pricing lanes complete");
  });

  it("reports DEX-to-DEWS dependency recovery state", async () => {
    mockCacheStatus({ "dex-liquidity": 120, dews: 4_000 });
    const metadata = meta(await runCronStalenessWatchdog(fakeDb())) as { dependencyRecoveryChecks?: Array<{ root: string; dependent: string; state: string }> };
    expect(metadata.dependencyRecoveryChecks).toContainEqual(expect.objectContaining({ root: "dex-liquidity", dependent: "dews", state: "root-recovered-dependent-stale" }));
  });

  it("does not claim the DEX-to-DEWS dependency caught up when the root regresses while DEWS is still stale", async () => {
    startClock(); const db = fakeDb();
    mockCacheStatus({ "dex-liquidity": 120, dews: 4_000 });
    expect(meta(await runWatchdog(db)).alertTransitions).toMatchObject({ stale: expect.arrayContaining(["dependency:dex-liquidity->dews"]), sent: true });
    vi.setSystemTime(new Date(Date.now() + COOLDOWN_SEC * 1_000));
    mockCacheStatus({ "dex-liquidity": 9_000, dews: 4_000 });
    const metadata = meta(await runWatchdog(db)) as { dependencyRecoveryChecks?: Array<{ state: string }>; alertTransitions: { recovered: string[] } };
    expect(metadata.dependencyRecoveryChecks).toContainEqual(expect.objectContaining({ state: "both-stale" }));
    expect(metadata.alertTransitions.recovered).not.toContain("dependency:dex-liquidity->dews");
    expect(sendToChatMock.mock.calls.at(-1)?.[1] ?? "").not.toContain("Dependency caught up");
  });

  it("bounds a systemic detail-write alert below Telegram's message cap", async () => {
    startClock();
    const failureRows = [...WORKER_READABLE_IDS].slice(0, 200).map((stablecoinId) => ({
      key: `detail-write-failure:${stablecoinId}`,
      value: JSON.stringify({ reason: "write-error", bytes: 48_000 }),
      updated_at: Math.floor(Date.now() / 1000) - 60,
    }));
    const db = fakeDb(failureRows);
    mockCacheStatus({});
    loadPublicationHealthMock.mockResolvedValue({ status: "held", reasons: [{ code: "coverage-below-floor" }] });
    sendToChatMock.mockImplementation(async (...args: unknown[]) => ({
      ok: String(args[1] ?? "").length <= 4_096,
    }));

    const result = await runWatchdog(db);
    const alerts = sendToChatMock.mock.calls.map((call) => String(call[1] ?? ""));
    const alertText = alerts.join("\n");

    expect(alerts.every((text) => text.length <= 4_096)).toBe(true);
    expect(alertText).toContain("Detail cache write failures");
    expect(alertText).toContain("Safety Score publication held");
    expect(meta(result).alertTransitions).toMatchObject({ sent: true });
    expect(result.status).toBe("ok");
  });

  it("does not report aged unresolved detail-write markers as recovered", async () => {
    startClock();
    const startSec = Math.floor(Date.now() / 1000);
    mockCacheStatus({});
    const { sqlite, db } = openFixture();
    const insert = cacheInsert(sqlite);
    // The last successful detail row predates the failed write; the coin is not
    // requested again, so no later detail write can clear the marker.
    insert.run("detail:usdt-tether", JSON.stringify({ price: 1 }), startSec - 600);
    insert.run("detail-write-failure:usdt-tether", JSON.stringify({ reason: "value-too-large", bytes: 21_000_000 }), startSec);

    const raised = await runWatchdog(db);
    expect(meta(raised).alertTransitions.stale).toContain("detail-write:usdt-tether");
    expect(sendToChatMock.mock.calls.map((call) => String(call[1] ?? "")).join("\n")).toContain("Detail cache write failures");

    const fetchCountAfterRaise = sendToChatMock.mock.calls.length;
    // Past seven days, neither marker expiry nor a missing detail row proves recovery.
    vi.setSystemTime(new Date((startSec + 8 * 86_400) * 1_000));
    sqlite.prepare("DELETE FROM cache WHERE key = ?").run("detail:usdt-tether");
    const second = await runWatchdog(db);
    const transitions = meta(second).alertTransitions as { recovered: string[] };

    expect(sqlite.prepare("SELECT key FROM cache WHERE key = ?").all("detail-write-failure:usdt-tether"))
      .toEqual([{ key: "detail-write-failure:usdt-tether" }]);
    expect(transitions.recovered).not.toContain("detail-write:usdt-tether");
    expect(sendToChatMock.mock.calls.slice(fetchCountAfterRaise).map((call) => String(call[1] ?? "")).join("\n"))
      .not.toContain("Detail cache writes recovered");
    for (const offset of [0, 1]) {
      insert.run("detail:usdt-tether", "{}", startSec + offset);
      const recovery = await runWatchdog(db);
      expect(meta(recovery).alertTransitions.recovered.includes("detail-write:usdt-tether"))
        .toBe(offset > 0);
      sqlite.prepare("DELETE FROM cache WHERE key = ?").run("detail:usdt-tether");
    }
    expect(sqlite.prepare("SELECT key FROM cache WHERE key = ?").all("detail-write-failure:usdt-tether")).toEqual([]);
  });

  it("alerts a confirmed overdue supply snapshot and its recovery", async () => {
    vi.useFakeTimers();
    const nowSec = startOfUtcDaySec(new Date("2026-08-22T00:00:00Z")) + 3_600;
    vi.setSystemTime(nowSec * 1_000);
    mockCacheStatus({});
    const { sqlite, db } = openFixture();
    const today = startOfUtcDaySec(new Date(nowSec * 1000));
    const yesterday = today - 86_400;
    const ids = [...ACTIVE_IDS].slice(0, 12);
    cacheInsert(sqlite)
      .run("snapshot-supply:last-write", JSON.stringify(completionMarker(yesterday, ids)), nowSec - 3_600);
    cacheInsert(sqlite).run("stablecoins", cachedAssets(ids, nowSec - 3_600, 101), nowSec - 60);
    const history = sqlite.prepare(
      "INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, supply_provenance) VALUES (?, ?, ?, ?)",
    );
    for (const id of ids) {
      history.run(id, yesterday, 100, JSON.stringify({
        supplySource: "defillama",
        supplyObservedAt: yesterday,
        supplyChainGuard: null,
      }));
    }
    const runs = seedOtherFreshnessProducers(sqlite, nowSec);
    seedStablecoinFreshness(runs, nowSec, ids.length);

    await runWatchdog(db);
    expect(sendToChatMock).not.toHaveBeenCalled();

    const confirmed = await runWatchdog(db);
    expectSentMessage(1, 0, "Supply integrity findings");
    expect(sendToChatMock.mock.calls[0]?.[1]).toContain("snapshot overdue");
    expect(meta(confirmed).firedRuleIds).toContain("supply-snapshot-overdue");
    expect(confirmed.status).toBe("ok");
    expect(meta(confirmed).quality.reasons).toContain("supply-integrity-findings");

    const currentMarker = completionMarker(today, ids);
    sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
      .run(JSON.stringify(currentMarker), nowSec + 60, "snapshot-supply:last-write");
    for (const id of ids) history.run(id, today, 101, null);
    vi.setSystemTime((nowSec + 3_600) * 1_000);
    const recovered = await runWatchdog(db);
    expectSentMessage(2, 1, "Supply integrity recovered");
    expect(meta(recovered).alertTransitions.recovered).toContain("supply:snapshot-overdue");
  });

  it("does not re-alert or recover when carried membership changes above the threshold", async () => {
    vi.useFakeTimers();
    const nowSec = startOfUtcDaySec(new Date("2026-08-22T00:00:00Z")) + 12 * 3_600;
    vi.setSystemTime(nowSec * 1_000);
    mockCacheStatus({});
    const { sqlite, db } = openFixture();
    const ids = [...ACTIVE_IDS].slice(0, 12);
    const cachePayload = (carried: Set<string>) =>
      cachedAssets(ids, nowSec - 3_600, 100, (id) => carried.has(id) ? nowSec - 5 * 86_400 : undefined);
    const insertCache = cacheInsert(sqlite);
    insertCache.run("stablecoins", cachePayload(new Set(ids.slice(0, 5))), nowSec - 60);
    const today = startOfUtcDaySec(new Date(nowSec * 1000));
    insertCache.run("snapshot-supply:last-write", JSON.stringify(completionMarker(today, ids)), nowSec - 60);
    const history = sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd) VALUES (?, ?, 100)");
    for (const id of ids) history.run(id, today);
    const runs = seedOtherFreshnessProducers(sqlite, nowSec);
    seedStablecoinFreshness(runs, nowSec, ids.length);

    await runWatchdog(db);
    expect(sendToChatMock).not.toHaveBeenCalled();
    await runWatchdog(db);
    expect(sendToChatMock).not.toHaveBeenCalled();
    await runWatchdog(db);
    expectSends(1);
    expect(String(sendToChatMock.mock.calls[0]?.[1] ?? "")).toContain("carried supply");

    sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'stablecoins'")
      .run(cachePayload(new Set([ids[0], ids[1], ids[2], ids[3], ids[5]])));
    const unchanged = await runWatchdog(db);
    expectSends(1);
    expect(meta(unchanged).alertTransitions).toMatchObject({
      stale: [], recovered: [],
    });

    sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'stablecoins'")
      .run(cachePayload(new Set()));
    const recoverySec = nowSec + COOLDOWN_SEC;
    seedOtherFreshnessProducers(sqlite, recoverySec);
    seedStablecoinFreshness(runs, recoverySec, ids.length);
    vi.setSystemTime(recoverySec * 1_000);
    const recovered = await runWatchdog(db);
    expectSends(2);
    expect(String(sendToChatMock.mock.calls[1]?.[1] ?? "")).toContain("Supply integrity recovered");
    expect(meta(recovered).alertTransitions.recovered).toContain("supply:carry");
  });

  it("keeps an oversized supply label as usable text instead of only '+1 more'", async () => {
    vi.useFakeTimers();
    const nowSec = startOfUtcDaySec(new Date("2026-08-22T00:00:00Z")) + 3_600;
    vi.setSystemTime(nowSec * 1_000);
    mockCacheStatus({});
    const { sqlite, db } = openFixture();
    const ids = [...ACTIVE_IDS].slice(0, 12);
    cacheInsert(sqlite).run("stablecoins", cachedAssets(ids, nowSec - 3_600, 100), nowSec - 60);
    const runs = seedOtherFreshnessProducers(sqlite, nowSec);
    runs.run("sync-stablecoin-charts", nowSec - 600, JSON.stringify({
      reason: "chart-history-truncated",
      quality: { codes: ["point-count-collapse", "history-start-truncated"] },
    }));

    await runWatchdog(db);
    expect(sendToChatMock).not.toHaveBeenCalled();
    await runWatchdog(db);

    const text = String(sendToChatMock.mock.calls[0]?.[1] ?? "");
    expect(text).toContain("Supply integrity findings");
    expect(text).toContain("producer sync-stablecoin-charts");
    expect(text).toContain("generation 2026-08-2");
  });

  it("alerts only on stale and recovery transitions", async () => {
    startClock();
    const db = fakeDb();
    mockCacheStatus({ stablecoins: 2_000 });
    await runWatchdog(db);
    await runWatchdog(db);
    expectSends(1);

    vi.setSystemTime(new Date("2026-08-22T13:00:00Z"));
    mockCacheStatus({ stablecoins: 0 });
    await runWatchdog(db);
    await runWatchdog(db);
    expectSentMessage(2, 1, "Recovered producers");
    vi.useRealTimers();
  });

  it("sends the alert to the operator chat and suppresses it when unconfigured", async () => {
    startClock();
    mockCacheStatus({ stablecoins: 2_000 });
    await runCronStalenessWatchdog(fakeDb(), undefined, {
      operatorTelegramCreds: { botToken: "bot", chatId: "-1009999" },
    });
    expectSends(1);
    expect(sendToChatMock.mock.calls[0]?.[0]).toBe("-1009999");

    const unconfigured = await runCronStalenessWatchdog(fakeDb(), undefined, {});
    expectSends(1);
    expect(meta(unconfigured).alertTransitions).toMatchObject({
      stale: ["sync-stablecoins"],
      sent: false,
      cooldown: false,
    });
  });

  it("suppresses a flapping transition during the alert cooldown", async () => {
    startClock();
    const db = fakeDb();
    mockCacheStatus({ stablecoins: 2_000 });
    await runWatchdog(db);

    vi.setSystemTime(new Date((Date.now() + COOLDOWN_SEC * 1_000 - 1_000)));
    mockCacheStatus({ stablecoins: 0 });
    const recovery = await runWatchdog(db);
    expectSends(1);
    expect(meta(recovery).alertTransitions).toMatchObject({
      recovered: ["sync-stablecoins"],
      sent: false,
      cooldown: true,
    });
    vi.useRealTimers();
  });

  it("re-alerts a second stale producer after the shared cooldown", async () => {
    startClock();
    const db = fakeDb();
    mockCacheStatus({ stablecoins: 2_000 });
    await runWatchdog(db);

    vi.setSystemTime(new Date(Date.now() + 60_000));
    mockCacheStatus({ stablecoins: 2_000, "dex-liquidity": 15_000 });
    const during = await runWatchdog(db);
    expect(meta(during).alertTransitions).toMatchObject({
      stale: ["sync-dex-liquidity"], cooldown: true, sent: false,
    });

    vi.setSystemTime(new Date(Date.now() + COOLDOWN_SEC * 1_000));
    const after = await runWatchdog(db);
    expect(meta(after).alertTransitions).toMatchObject({
      stale: ["sync-dex-liquidity"], cooldown: false, sent: true,
    });
    expectSentMessage(2, 1, "sync-dex-liquidity");
  });

  it("retries a stale transition after alert delivery fails", async () => {
    startClock();
    sendToChatMock.mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
    const db = fakeDb();
    mockCacheStatus({ stablecoins: 2_000 });

    const first = await runWatchdog(db);
    expect(first.status).toBe("degraded");
    expect(meta(first).reason).toBe("operator-alert-delivery-failed");
    expect(meta(first).alertTransitions).toMatchObject({
      stale: ["sync-stablecoins"], sent: false,
    });
    const retry = await runWatchdog(db);
    expect(retry.status).toBe("ok");
    expect(meta(retry).alertTransitions).toMatchObject({
      stale: ["sync-stablecoins"], sent: true,
    });
    expectSends(2);
  });

  it("degrades when detail cache writes are failing", async () => {
    mockCacheStatus({ stablecoins: 0 });
    const result = await runWatchdog(fakeDb([{ key: "detail-write-failure:usdt-tether", value: JSON.stringify({ reason: "value-too-large", bytes: 21_000_000 }), updated_at: Math.floor(Date.now() / 1000) - 60 }]));
    const metadata = meta(result) as { detailWriteFailures: Array<{ stablecoinId: string }> };
    expect(result.status).toBe("ok");
    expect(meta(result).quality.reasons).toContain("detail-cache-write-failed");
    expect(metadata.detailWriteFailures.map((failure) => failure.stablecoinId)).toEqual(["usdt-tether"]);
  });

  it.each([[options, "ok", undefined, { disabled: true }], [canaryOptions, "degraded", "canary-watch-read-failed", { readFailed: true }]] as const)(
    "degrades only an enabled canary whose status read failed (%#)", async (runOptions, status, reason, canaryWatch) => {
      mockCacheStatus({});
      const result = await runCronStalenessWatchdog(fakeDb([], undefined, { canaryReadError: true }), undefined, runOptions);
      expect(result.status).toBe(status);
      const metadata = meta(result);
      expect(metadata.reason).toBe(reason);
      expect(metadata.canaryWatch).toEqual({ active: 0, unknown: true, ...canaryWatch });
    });

  it("treats a marker as recovered when the detail row was rewritten after it", async () => {
    const nowSec = 1_790_000_000;
    const { sqlite, db } = openFixture();
    const insert = cacheInsert(sqlite, "'{}'");
    for (let index = 0; index < 101; index += 1) {
      insert.run(`detail-write-failure:coin-${index}`, nowSec - 600);
      insert.run(`detail:coin-${index}`, nowSec - 60);
    }
    expect(await loadDetailWriteFailures(db, nowSec)).toEqual([]);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key LIKE 'detail-write-failure:%'").all()).toEqual([]);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cache WHERE key LIKE 'detail:%'").get()).toEqual({ count: 101 });
  });

  it("keeps markers whose detail row predates the failure", async () => {
    const nowSec = 1_790_000_000;
    const { sqlite, db } = openFixture();
    cacheInsert(sqlite)
      .run("detail-write-failure:usdt-tether", '{"reason":"write-error","bytes":500}', nowSec - 60);
    cacheInsert(sqlite, "'{}'")
      .run("detail:usdt-tether", nowSec - 600);
    expect(await loadDetailWriteFailures(db, nowSec)).toEqual([
      { stablecoinId: "usdt-tether", reason: "write-error", bytes: 500, ageSeconds: 60 },
    ]);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key LIKE 'detail-write-failure:%'").all())
      .toEqual([{ key: "detail-write-failure:usdt-tether" }]);
  });

  it.each([
    { name: "newer failure", replacementAt: 1_790_000_000 },
    { name: "same-second different-value failure", replacementAt: 1_789_999_400 },
    { name: "missing recovery evidence", replacementAt: null },
  ])("keeps an acknowledged failure when recovery races with $name", async ({ replacementAt }) => {
    const nowSec = 1_790_000_000;
    startClock(nowSec * 1_000);
    mockCacheStatus({});
    const key = "detail-write-failure:usdt-tether";
    const replacement = '{"reason":"value-too-large","bytes":21000000}';
    const { sqlite, db: initialDb } = openFixture();
    const insert = cacheInsert(sqlite, "'{}'");
    insert.run(key, nowSec - 600);
    const raised = await runCronStalenessWatchdog(initialDb, undefined, options);
    expect(meta(raised).alertTransitions).toMatchObject({
      stale: expect.arrayContaining(["detail-write:usdt-tether"]), sent: true,
    });
    vi.setSystemTime((nowSec + COOLDOWN_SEC) * 1_000);
    insert.run("detail:usdt-tether", nowSec - 60);
    insert.run("detail-write-failure:peer-coin", nowSec - 600);
    insert.run("detail:peer-coin", nowSec - 60);
    let replaced = false;
    const db = createSqliteD1(sqlite, { onAll: (sql) => {
      if (!replaced && sql.startsWith("SELECT key, updated_at FROM cache")) {
        replaced = true;
        if (replacementAt == null) sqlite.prepare("DELETE FROM cache WHERE key = ?").run("detail:usdt-tether");
        else sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?").run(replacement, replacementAt, key);
      }
    } });

    const result = await runWatchdog(db), metadata = meta(result);
    expect(metadata.alertTransitions.recovered).not.toContain("detail-write:usdt-tether");
    expect(metadata.detailWriteFailures).toEqual([{ stablecoinId: "usdt-tether", reason: replacementAt == null ? "unknown" : "value-too-large", bytes: replacementAt == null ? null : 21_000_000, ageSeconds: nowSec + COOLDOWN_SEC - (replacementAt ?? nowSec - 600) }]);
    expect(sendToChatMock.mock.calls.slice(1).map((c) => String(c[1] ?? "")).join("\n")).not.toContain("Detail cache writes recovered");
    expect(sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(key)).toEqual({ value: replacementAt == null ? "{}" : replacement, updated_at: replacementAt ?? nowSec - 600 });
    if (replacementAt === nowSec) expect(await loadDetailWriteFailures(db, nowSec)).toEqual([{ stablecoinId: "usdt-tether", reason: "value-too-large", bytes: 21_000_000, ageSeconds: 0 }]);
    if (replacementAt == null) expect(await loadDetailWriteFailures(db, nowSec)).toEqual([{ stablecoinId: "usdt-tether", reason: "unknown", bytes: null, ageSeconds: 600 }]);
  });

  it.each(["old-coin", [...WORKER_READABLE_IDS].find((id) => !WORKER_ACTIVE_IDS.has(id))!])("expires %s markers while retaining active-coin failures", async (id) => {
    expect(id).toBeDefined();
    const nowSec = 1_750_000_000, { sqlite, db } = openFixture(), insert = cacheInsert(sqlite, "'{}'");
    insert.run(`detail-write-failure:${id}`, nowSec - 8 * 86_400);
    insert.run("detail-write-failure:boundary-coin", nowSec - 7 * 86_400);
    insert.run("detail-write-failure:usdt-tether", nowSec - 8 * 86_400);
    expect(await loadDetailWriteFailures(db, nowSec)).toEqual([
      { stablecoinId: "boundary-coin", reason: "unknown", bytes: null, ageSeconds: 7 * 86_400 },
      { stablecoinId: "usdt-tether", reason: "unknown", bytes: null, ageSeconds: 8 * 86_400 },
    ]);
    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([{ key: "detail-write-failure:boundary-coin" }, { key: "detail-write-failure:usdt-tether" }]);
  });

  it.each(["error", "notice", "notice-first", "error-first", "same-run"])("alerts on canary transitions (%s)", async (kind) => {
    const notice = kind !== "error"; startClock();
    const now = epochNow(), clock = () => Math.floor(Date.now() / 1000), id = notice ? "depeg-open-coverage" : "stablecoins-cache-active-count";
    const canaryRows = (failingCheckId: string | null, error = false) => ACTIVE_CANARY_CHECK_IDS.map((checkId) => ({
      check_id: checkId,
      status: checkId === "stablecoins-cache-active-count" && (error || !notice && checkId === failingCheckId) ? "error" : "ok",
      severity: checkId === "stablecoins-cache-active-count" && (error || !notice && checkId === failingCheckId) ? "error" : "info",
      observed_at: clock(), duration_ms: 1, error: null,
      metadata_json: JSON.stringify({ executionStatus: "completed", unresolvedBlindEvents: notice && checkId === failingCheckId ? [{
        eventId: 7, stablecoinId: "usdt-tether", evidenceKind: "dex-aggregate", evaluatedAt: clock(), price: .992, deviationBps: -80,
        pricedTvlUsd: 2e6, publishedAt: clock(), aggregateObservedAt: clock(), contributorCount: 2,
        contributors: ["direct_api", "cg_onchain"].map((family) => ({ family, protocol: family, chain: "ethereum", price: .992,
          deviationBps: -80, tvlUsd: 1e6, observedAt: clock(), aggregateObservedAt: clock() })) }] : [] }),
    }));
    const watch = { canaryRows: canaryRows(kind === "error-first" ? null : id, ["error-first", "same-run"].includes(kind)), probeRow: { created_at: now, details_json: '{"persistentProbeFailures":[]}' } };
    const db = fakeDb([], undefined, watch); mockCacheStatus({});
    if (kind.includes("-")) {
      const first = await runCanary(db);
      if (kind === "notice-first") { expectSends(0); expect(meta(first).depegNoticeTransitions).toMatchObject({ queuedDigest: true, pending: false }); }
      else { expectSentMessage(1, 0, "Canary findings raised"); }
      vi.setSystemTime((now + (kind === "same-run" ? 0 : 900)) * 1000);
      watch.canaryRows = canaryRows(kind === "notice-first" ? null : id, true);
      const second = await runCanary(db); expectSends(1);
      if (kind === "notice-first") expect(sendToChatMock.mock.calls[0]?.[1]).toContain("Canary findings raised");
      else if (kind === "error-first") expect(meta(second).depegNoticeTransitions).toMatchObject({ queuedDigest: true, pending: false });
      return;
    }
    const raised = await runCanary(db);
    if (notice) {
      expectSends(0); expect(meta(raised).depegNoticeTransitions).toMatchObject({ queuedDigest: true, pending: false });
      expect((await db.prepare("SELECT value, updated_at FROM cache WHERE key = ?").bind("operator-alert:digest-queue:v1").first<{ value: string }>())?.value).toContain("unresolved dead-band event #7");
      expect(meta(raised).firedRuleIds.includes("canary-finding")).toBe(false);
      watch.canaryRows = canaryRows(null); await runCanary(db);
      expect((await db.prepare("SELECT value, updated_at FROM cache WHERE key = ?").bind("cron-staleness-watchdog:depeg-notice-state:v1").first<{ value: string }>())?.value).not.toContain("usdt-tether");
      return;
    }
    expectSentMessage(1, 0, "Canary findings raised"); expect(sendToChatMock.mock.calls[0]?.[1]).toContain(id);
    expect(meta(raised).firedRuleIds.includes("canary-finding")).toBe(true); expect(meta(raised).canaryWatch).toMatchObject({ active: 1, unknown: false });
    await runCanary(db); expectSends(1);
    watch.canaryRows = canaryRows(null); vi.setSystemTime(new Date((now + COOLDOWN_SEC + 1) * 1e3));
    await runCanary(db); expectSentMessage(2, 1, "Canary findings recovered");
  });

  it("holds a canary finding when its measurement fails instead of reporting recovery", async () => {
    startClock(); const now = epochNow(), failingCheckId = "stablecoins-cache-active-count";
    const canaryRows = (execution: "completed" | "failed") => ACTIVE_CANARY_CHECK_IDS.map((checkId) => ({
      check_id: checkId, status: checkId === failingCheckId ? "error" : "ok", severity: checkId === failingCheckId ? "error" : "info", observed_at: now, duration_ms: 1,
      metadata_json: JSON.stringify(checkId === failingCheckId ? { executionStatus: execution, executionFailureReason: execution === "failed" ? "canary-source-unavailable" : null } : { executionStatus: "completed" }),
      error: checkId === failingCheckId ? "aggregate read failed" : null,
    }));
    const watch = { canaryRows: canaryRows("completed"), probeRow: { created_at: now, details_json: '{"persistentProbeFailures":[]}' } };
    const db = fakeDb([], undefined, watch); mockCacheStatus({});
    await runCanary(db); expectSends(1);
    vi.setSystemTime(new Date((now + COOLDOWN_SEC + 1) * 1e3)); watch.canaryRows = canaryRows("failed");
    const held = await runCanary(db); expectSends(1); expect(meta(held).canaryWatch).toMatchObject({ active: 0 }); expect(meta(held).firedRuleIds).not.toContain("canary-finding");
    watch.canaryRows = ACTIVE_CANARY_CHECK_IDS.map((checkId) => ({ check_id: checkId, status: "ok", severity: "info", observed_at: now, duration_ms: 1, metadata_json: '{"executionStatus":"completed"}', error: null }));
    vi.setSystemTime(new Date((now + 2 * (COOLDOWN_SEC + 1)) * 1e3));
    await runCanary(db); expectSentMessage(2, 1, "Canary findings recovered");
  });

  it("alerts on a persistently failing probe path and keeps its prior state when evidence is unreadable", async () => {
    startClock(); const now = epochNow();
    const watch: FakeOperatorWatchRows = { canaryRows: [], probeRow: { created_at: now, details_json: JSON.stringify({ persistentProbeFailures: [{ plane: "external", lane: "external", origin: "https://api.pharos.watch", path: "/api/mint-burn-flows", failStreak: 2, lastProbedAt: now }] }) } };
    const db = fakeDb([], undefined, watch); mockCacheStatus({});
    await runWatchdog(db); expectSentMessage(1, 0, "Probe paths persistently failing"); expect(sendToChatMock.mock.calls[0]?.[1]).toContain("/api/mint-burn-flows");
    vi.setSystemTime(new Date((now + COOLDOWN_SEC + 1) * 1e3)); watch.probeRow = null;
    const unknown = await runWatchdog(db); expectSends(1); expect(meta(unknown).probeWatch).toMatchObject({ unknown: true });
  });

  it("keeps reserve and redemption probe-path failures out of the Telegram probe watch", async () => {
    startClock(); const now = epochNow();
    const fail = (path: string) => ({ plane: "external", lane: "external", origin: "https://api.pharos.watch", path, failStreak: 2, lastProbedAt: now });
    const watch: FakeOperatorWatchRows = { canaryRows: [], probeRow: { created_at: now, details_json: JSON.stringify({ persistentProbeFailures: [fail("/api/stablecoin-reserves/iusd-infinifi"), fail("/api/reserve-attempt-history?coin=usdc-circle&limit=10"), fail("/api/redemption-backstops")] }) } };
    const db = fakeDb([], undefined, watch); mockCacheStatus({});
    const quiet = await runWatchdog(db); expect(sendToChatMock).not.toHaveBeenCalled();
    expect(meta(quiet).probeWatch).toEqual({ active: 0, unknown: false }); expect(meta(quiet).firedRuleIds).not.toContain("probe-path-persistent-failure");
    watch.probeRow = { created_at: now, details_json: JSON.stringify({ persistentProbeFailures: [fail("/api/mint-burn-flows")] }) };
    await runWatchdog(db); expectSentMessage(1, 0, "/api/mint-burn-flows");
  });

  it("pages once when safety-score-v9-publication exceeds consumer max age and follows cooldown on recovery", async () => {
    startClock();
    const now = epochNow(), gen = `report-cards:v9:v1:${"b".repeat(64)}`;
    const rows = (err: string | null, at: number) => ACTIVE_CANARY_CHECK_IDS.map((id) => ({
      check_id: id, status: id === "safety-score-v9-publication" && err ? "error" : "ok",
      severity: id === "safety-score-v9-publication" && err ? "error" : "info",
      observed_at: at, duration_ms: 1, metadata_json: '{"executionStatus":"completed"}',
      error: id === "safety-score-v9-publication" ? err : null,
    }));
    const watch = { canaryRows: rows(`v9-publication-stale: age 7201s > budget 7200s; generation ${gen}`, now),
      probeRow: { created_at: now, details_json: '{"persistentProbeFailures":[]}' } };
    const db = fakeDb([], undefined, watch); mockCacheStatus({});
    expect(meta(await runCanary(db)).alertTransitions.stale).toEqual([]); expectSends(0);
    vi.setSystemTime((now + 900) * 1e3);
    watch.canaryRows = rows(`v9-publication-stale: age 8101s > budget 7200s; generation ${gen}`, now + 900);
    const raised = await runCanary(db); expectSends(1);
    const txt = String(sendToChatMock.mock.calls[0]?.[1] ?? "");
    expect(txt).toContain("Canary findings raised"); expect(txt).toContain("Safety Score V9 stale"); expect(txt).not.toContain(gen);
    expect(meta(raised).alertTransitions).toMatchObject({ stale: ["canary:safety-score-v9-publication"], sent: true });
    vi.setSystemTime((now + 1800) * 1e3);
    watch.canaryRows = rows(`v9-publication-stale: age 9001s > budget 7200s; generation ${gen}`, now + 1800);
    await runCanary(db); expectSends(1);
    const recAt = now + 900 + COOLDOWN_SEC + 1;
    vi.setSystemTime(recAt * 1e3); watch.canaryRows = rows(null, recAt);
    const firstClear = await runCanary(db); expectSends(1);
    expect(meta(firstClear).alertTransitions.recovered).toEqual([]);
    vi.setSystemTime((recAt + 900) * 1e3); watch.canaryRows = rows(null, recAt + 900);
    const rec = await runCanary(db); expectSends(2);
    expect(String(sendToChatMock.mock.calls[1]?.[1] ?? "")).toContain("Canary findings recovered: safety-score-v9-publication (was: Safety Score V9 stale");
    expect(meta(rec).alertTransitions).toMatchObject({ recovered: ["canary:safety-score-v9-publication"], sent: true });
  });

  const CANARY_ID = "pricing-provider-zero-yield";
  type CanaryStatusAt = "ok" | "degraded" | "error" | "skipped";
  const canaryRowsAt = (at: number, status: CanaryStatusAt, error: string | null = null) => ACTIVE_CANARY_CHECK_IDS.map((id) => ({
    check_id: id, status: id === CANARY_ID ? status : "ok",
    severity: id !== CANARY_ID || status === "ok" || status === "skipped" ? "info" : status === "error" ? "error" : "warning",
    observed_at: at, duration_ms: 1, metadata_json: '{"executionStatus":"completed"}', error: id === CANARY_ID ? error : null,
  }));
  const canaryTimeline = (start: Date) => {
    startClock(start); mockCacheStatus({});
    const watch: FakeOperatorWatchRows = { canaryRows: [], probeRow: { created_at: epochNow(), details_json: '{"persistentProbeFailures":[]}' } };
    const db = fakeDb([], undefined, watch);
    return async (iso: string, status: CanaryStatusAt, error: string | null = null) => {
      vi.setSystemTime(new Date(iso)); watch.canaryRows = canaryRowsAt(epochNow(), status, error);
      return meta(await runCanary(db));
    };
  };
  const sentText = (index: number) => String(sendToChatMock.mock.calls[index]?.[1] ?? "");

  it("defers a degraded canary overnight as P2 but pages at once when it worsens to error", async () => {
    const at = canaryTimeline(new Date("2026-12-22T00:00:00Z")); // 01:00 CET
    await at("2026-12-22T00:00:00Z", "degraded", "kraken resolved 10/30");
    expect((await at("2026-12-22T00:15:00Z", "degraded", "kraken resolved 10/30")).alertTransitions).toMatchObject({ stale: [`canary:${CANARY_ID}`], deferredQuietHours: true, sent: false });
    expectSends(0);
    expect((await at("2026-12-22T00:30:00Z", "error", "kraken cohort empty")).alertTransitions).toMatchObject({ stale: [`canary:${CANARY_ID}`], sent: true });
    expectSends(1); expect(sentText(0)).toContain("[P1 · Integrity]"); expect(sentText(0)).toContain("kraken cohort empty");
    // Easing and worsening again is the same episode, and the superseded P2 card is not flushed at 07:30.
    await at("2026-12-22T01:15:00Z", "degraded", "kraken resolved 10/30");
    await at("2026-12-22T02:00:00Z", "error", "kraken cohort empty");
    expect((await at("2026-12-22T06:45:00Z", "degraded", "kraken resolved 10/30")).p2Flush).toMatchObject({ sent: 0, pending: 0 });
    expectSends(1);
    // The recovery follows the tier that paged, on the second clean observation, and reads as past.
    await at("2026-12-22T22:00:00Z", "ok"); expectSends(1);
    await at("2026-12-22T22:15:00Z", "ok"); expectSends(2);
    expect(sentText(1)).toContain(`✅ <b>[Resolved · Integrity]`);
    expect(sentText(1)).toContain(`${CANARY_ID} (was: kraken resolved 10/30`);
  });

  it("holds a confirmed canary through one good run without recovering or re-paging", async () => {
    const at = canaryTimeline(new Date("2026-12-22T12:00:00Z"));
    await at("2026-12-22T12:00:00Z", "degraded", "x"); await at("2026-12-22T12:15:00Z", "degraded", "x");
    expectSends(1); expect(sentText(0)).toContain("[P2 · Integrity]");
    for (const [iso, status] of [["12:45", "ok"], ["13:15", "degraded"], ["13:45", "ok"], ["14:15", "degraded"]] as const) {
      expect((await at(`2026-12-22T${iso}:00Z`, status, status === "ok" ? null : "x")).alertTransitions).toMatchObject({ stale: [], recovered: [] });
    }
    expectSends(1);
  });

  it("holds a confirmed canary through skipped checks without announcing a recovery", async () => {
    const at = canaryTimeline(new Date("2026-12-22T12:00:00Z"));
    await at("2026-12-22T12:00:00Z", "degraded", "x"); await at("2026-12-22T12:15:00Z", "degraded", "x"); expectSends(1);
    for (const time of ["12:45", "13:15", "13:45"])
      expect((await at(`2026-12-22T${time}:00Z`, "skipped", "nothing to check")).alertTransitions).toMatchObject({ stale: [], recovered: [] });
    expectSends(1);
    await at("2026-12-22T14:15:00Z", "ok"); expectSends(1);
    expect((await at("2026-12-22T14:45:00Z", "ok")).alertTransitions).toMatchObject({ recovered: [`canary:${CANARY_ID}`] }); expectSends(2);
  });

  it("does not lose a page to seconds of jitter between 15-minute ticks", async () => {
    startClock(); const db = fakeDb(), start = Date.now();
    mockCacheStatus({ stablecoins: 2_000 }); await runWatchdog(db);
    vi.setSystemTime(start + (30 * 60 - 5) * 1_000);
    mockCacheStatus({ stablecoins: 2_000, "dex-liquidity": 15_000 });
    expect(meta(await runWatchdog(db)).alertTransitions).toMatchObject({ stale: ["sync-dex-liquidity"], cooldown: false, sent: true });
  });

  it("drops the retired review-expiry keys without announcing a recovery", async () => {
    startClock(new Date("2026-08-22T12:00:00Z")); mockCacheStatus({});
    const db = fakeDb();
    const stale = { state: "stale", label: "price-gap reviews: 1 expiring <48h (x)", tier: "P1", paged: true, raisedAt: epochNow() - 3_600 };
    await db.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").bind("cron-staleness-watchdog:producer-state:v1", JSON.stringify({
      "fx-rates:pricing-review-expiry:gap-reviews": stale, "fx-rates:pricing-review-expiry:market-hours-calendars": stale,
    }), 1).run();
    expect(meta(await runWatchdog(db)).alertTransitions.recovered).toEqual([]);
    expect(sendToChatMock.mock.calls.map((call) => String(call[1])).join("\n")).not.toContain("recovered");
  });

  it("defers P2 alerts during Paris quiet hours, flushes at 07:30, and retries failed 09:00 digest past 11:00", async () => {
    startClock(new Date("2026-12-21T22:00:00Z"));
    const db = fakeDb(); mockCacheStatus({});
    loadPublicationHealthMock.mockResolvedValue({ status: "held", reasons: [{ code: "coverage-below-floor" }] });
    expect(meta(await runWatchdog(db))).toMatchObject({ alertTransitions: { deferredQuietHours: true }, alerting: { pendingSince: null, lastDeliveredAt: null } });
    expectSends(0);
    vi.setSystemTime(new Date("2026-12-22T06:39:00Z"));
    expect(meta(await runWatchdog(db)).p2Flush).toMatchObject({ sent: 1, pruned: 0 });
    expectSends(1); expect(String(sendToChatMock.mock.calls[0]?.[1] ?? "")).toContain("[P2 · Safety Scores]");
    vi.setSystemTime(new Date("2026-12-22T08:09:00Z"));
    sendToChatMock.mockResolvedValueOnce({ ok: false });
    const failed = await runWatchdog(db);
    expect(failed.status).toBe("degraded");
    const firstPending = meta(failed).alerting.pendingSince;
    expect(firstPending).not.toBeNull();
    // Across Paris midnight (2026-12-23 02:00 CET) retry debt stays pending without waking overnight.
    vi.setSystemTime(new Date("2026-12-23T01:00:00Z"));
    const overnight = await runWatchdog(db);
    expect(meta(overnight).dailyDigest).toMatchObject({ sent: false, pending: true });
    expect(meta(overnight).alerting.pendingSince).toBe(firstPending);
    vi.setSystemTime(new Date("2026-12-23T06:35:00Z"));
    const retried = await runWatchdog(db);
    expect(meta(retried).dailyDigest).toMatchObject({ sent: true, skippedEmpty: false, pending: false });
    expect(meta(retried).alerting.pendingSince).toBeNull();
    expect(String(sendToChatMock.mock.calls[2]?.[1] ?? "")).toContain("[Daily Ops Digest · 2026-12-23]");
    expect(sendToChatMock.mock.calls[2]?.[3]).toMatchObject({ disableNotification: true });
    await db.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").bind("operator-alert:p2-queue:v1", "", 1).run();
    const corrupt = await runWatchdog(db);
    expect(corrupt.status).toBe("degraded"); expect(meta(corrupt).reason).toBe("operator-alert-queue-invalid");
  });

  it.each([
    ["malformed JSON", "{broken"],
    ["malformed individual entry", JSON.stringify({ "sync-stablecoins": { state: "bogus" } })],
  ])("holds queued P2 items and defers daily digest when producer freshness state has %s, then delivers after repair", async (_label, badState) => {
    // 08:09 UTC = 09:09 CET (inside the 09:00 Europe/Paris daily digest window).
    startClock(new Date("2026-12-22T08:09:00Z"));
    mockCacheStatus({});
    const { sqlite, db } = openFixture();
    sqlite.exec("DROP TABLE api_keys");
    const queuedP2 = JSON.stringify({
      version: 1,
      items: [{
        key: "freshness:api-key-expiry:145",
        source: "freshness",
        area: "API Keys",
        headline: "API keys expiring",
        details: ["key 145"],
        adminUrl: "https://ops.pharos.watch",
        queuedAtSec: epochNow() - 300,
        freshnessKey: "api-key-expiry:145",
      }],
    });
    cacheInsert(sqlite).run("cron-staleness-watchdog:producer-state:v1", badState, epochNow() - 60);
    cacheInsert(sqlite).run("operator-alert:p2-queue:v1", queuedP2, epochNow() - 60);
    cacheInsert(sqlite).run("operator-alert:digest-retry:v1", "2026-12-21", epochNow() - 3_600);

    const res = await runWatchdog(db);
    expect(res.status).toBe("degraded");
    expect(meta(res).alertTransitions.stateInvalid).toBe(true);
    expect(meta(res).alerting.reason).toBe("producer-freshness-state-invalid");
    expect(meta(res).p2Flush).toMatchObject({ pending: null, skippedReason: "producer-freshness-state-invalid" });
    expect(meta(res).dailyDigest).toMatchObject({ sent: false, skippedEmpty: false, pending: true, skippedReason: "producer-freshness-state-invalid" });
    // Corrupt state, valid-v1 queued P2 item, and existing digest retry debt remain untouched; today's digest is NOT marked sent.
    const storedState = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("cron-staleness-watchdog:producer-state:v1") as { value: string };
    const storedQueue = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("operator-alert:p2-queue:v1") as { value: string };
    const lastDigestDay = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("operator-alert:digest-last-day:v1") as { value: string } | undefined;
    const retryDigestDay = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("operator-alert:digest-retry:v1") as { value: string } | undefined;
    expect(storedState.value).toBe(badState);
    expect(storedQueue.value).toBe(queuedP2);
    expect(lastDigestDay).toBeUndefined();
    expect(retryDigestDay?.value).toBe("2026-12-21");

    // Repair state inside the same delivery window with a >6h standing stale item -> digest delivers and clears retry debt.
    const repairedState = JSON.stringify({
      "safety-publication:v9": {
        state: "stale",
        label: "v9 (held)",
        tier: "P2",
        paged: true,
        raisedAt: epochNow() - 7 * 3_600,
      },
    });
    loadPublicationHealthMock.mockResolvedValue({ status: "held", reasons: [{ code: "held" }] });
    sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
      .run(repairedState, epochNow(), "cron-staleness-watchdog:producer-state:v1");
    vi.setSystemTime(new Date("2026-12-22T08:20:00Z"));
    const afterRepair = await runWatchdog(db);
    expect(meta(afterRepair).dailyDigest).toMatchObject({ sent: true, skippedEmpty: false, pending: false });
    const retryAfterDelivery = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("operator-alert:digest-retry:v1") as { value: string } | undefined;
    expect(retryAfterDelivery?.value ?? "").toBe("");
  });

  it("does not replay orphan detail-write DELETE LIMIT past the 500-row budget on ambiguous commit", async () => {
    startClock();
    const nowSec = epochNow();
    const { sqlite, db } = openFixture();
    const insert = cacheInsert(sqlite);
    for (let i = 0; i < 650; i += 1) {
      insert.run(`detail-write-failure:orphan-coin-${i}`, JSON.stringify({ reason: "err" }), nowSec - 10 * 86_400);
    }
    const origPrepare = db.prepare.bind(db);
    let deleteCalls = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes("DELETE FROM cache WHERE rowid IN")) return stmt;
      const origBind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        const bound = origBind(...args);
        const origRun = bound.run.bind(bound);
        bound.run = async () => {
          deleteCalls += 1;
          // Commit the first 500-row batch, then simulate a lost acknowledgement.
          await origRun();
          throw new Error("Network connection lost");
        };
        return bound;
      };
      return stmt;
    });

    await expect(loadDetailWriteFailures(db, nowSec)).rejects.toThrow("retention-batch-outcome-unknown");
    expect(deleteCalls).toBe(1);
    const remaining = sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM cache WHERE key LIKE 'detail-write-failure:orphan-coin-%'")
      .get() as { cnt: number };
    expect(remaining.cnt).toBe(150);
  });
});
