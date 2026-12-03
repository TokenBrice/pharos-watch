import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { getCronQualityReasons } from "@shared/lib/cron-quality-reasons";
import { logCronRun, type CronResult } from "../../cron-logger";
import {
  confirmedCronOutputAt,
  CONFIRMED_CRON_OUTPUT_AT_SQL as OUTPUT,
  LATEST_CONFIRMED_CRON_OUTPUT_SQL as LATEST,
} from "../../cron-output";
import { compactCronMetadataForPersistence } from "../../cron-metadata-persistence";
import {
  loadProducerFreshnessFacts,
  classifyFreshness,
  type FreshnessThreshold,
  type ProducerFreshnessFact,
} from "../freshness-oracle";
import { loadCronHealth } from "../cron-health";
import { getDatasetFreshness } from "../derived-data";
import { getLatestSuccessfulCronTimestampResult, buildCronFreshnessHeaders } from "../../api-freshness";
import { assessPublicHealth } from "../../public-health-assessment";

const NOW = 1_800_000_000;
const fixtures = createLatestSchemaFixtureTracker();

describe("confirmed output versus attempted work", () => {
  afterEach(() => { fixtures.closeAll(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("uses productive degraded output rather than a newer ok no-publication attempt in public health and headers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare("INSERT INTO cron_runs(job,started_at,duration_ms,status,item_count,metadata) VALUES ('sync-mint-burn',?,1000,?,1,?)");
    insert.run(NOW - 7200, "ok", JSON.stringify({ outputPublishedAt: NOW - 7200 }));
    insert.run(NOW - 10, "degraded", JSON.stringify({ outputPublishedAt: NOW - 10, reason: "partial-coverage" }));
    insert.run(NOW - 1, "ok", JSON.stringify({ outputPublishedAt: null }));
    const lookup = await getLatestSuccessfulCronTimestampResult(db, "sync-mint-burn");
    expect(lookup).toEqual({ timestamp: NOW - 10, status: "ok" });
    expect(buildCronFreshnessHeaders(lookup, 3600, "public, max-age=60")["X-Data-Age"]).toBe("10");
    const health = await assessPublicHealth(db, NOW);
    expect(health.mintBurn.sync).toMatchObject({ lastSuccessfulSyncAt: NOW - 10, freshnessStatus: "fresh" });
  });
  it.each([
    ["held", { status: "degraded", itemCount: 60, metadata: JSON.stringify({ reason: "rankings-payload-shrunk" }) }],
    ["failed write", { status: "degraded", itemCount: 60, metadata: JSON.stringify({ reason: "db_write_failed", cacheWriteSucceeded: false }) }],
    ["no rows", { status: "degraded", itemCount: 0, metadata: JSON.stringify({ reason: "all_coins_zero_supply" }) }],
    ["empty ok attempt", { status: "ok", itemCount: 0 }],
    ["blocked invalid payload", { status: "degraded", itemCount: 60, metadata: JSON.stringify({ cacheWriteMode: "blocked-invalid-payload", reason: "invalid-payload" }) }],
    ["CAS skip", { status: "skipped_neutral", itemCount: 0, metadata: JSON.stringify({ reason: "cache-write-skipped-newer", cacheWriteMode: "skipped-newer", lastWriteAdvanced: true }) }],
  ] satisfies Array<[string, CronResult]>)("does not renew a producer clock after %s", async (_name, result) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const { db, sqlite } = fixtures.open();
    const oldOutput = NOW - 4 * 86400;
    sqlite.prepare("INSERT INTO cron_runs(job,started_at,duration_ms,status,item_count,metadata) VALUES ('snapshot-supply',?,1,'ok',10,?)")
      .run(oldOutput, JSON.stringify({ outputPublishedAt: oldOutput }));
    await logCronRun(db, "snapshot-supply", async () => result);
    const [fact] = await loadProducerFreshnessFacts(db, NOW, [getCronJobMeta("snapshot-supply")!]);
    expect(fact).toMatchObject({ lastSuccessAt: oldOutput, lastRunAt: NOW, lastStatus: result.status });
    expect((await loadCronHealth(db, NOW)).crons["snapshot-supply"].healthy).toBe(false);
  });

  it("keeps a quality-degraded publication's producing clock through logger, status, and dataset readers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = fixtures.open();
    const publishedAt = NOW - 60;
    await logCronRun(db, "sync-blacklist", async () => ({
      status: "degraded", itemCount: 3,
      metadata: JSON.stringify({ reason: "partial-provider-coverage", outputPublishedAt: publishedAt }),
      productivity: { productive: true },
    }));
    const [fact] = await loadProducerFreshnessFacts(db, NOW, [getCronJobMeta("sync-blacklist")!]);
    expect(fact).toMatchObject({ lastSuccessAt: publishedAt, lastRunAt: NOW });
    expect((await loadCronHealth(db, NOW)).crons["sync-blacklist"].healthy).toBe(true);
    expect((await getDatasetFreshness(db)).blacklist).toBe(publishedAt);
  });

  it("retains successful-run operator quality warnings separately from availability", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const { db } = fixtures.open();
    await logCronRun(db, "cron-sentinel", async () => ({
      status: "ok", itemCount: 2_400_000,
      metadata: JSON.stringify({ quality: { sources: { growth: { reason: "row-count-threshold" } } } }),
    }));
    const health = await loadCronHealth(db, NOW);
    expect(health.crons["cron-sentinel"].healthy).toBe(true);
    expect(health.degradedCronRuns).toBe(0);
    vi.setSystemTime((NOW + 1) * 1000);
    await logCronRun(db, "cron-sentinel", async () => ({
      status: "skipped_neutral", metadata: JSON.stringify({ reason: "not-due" }),
    }));
    const inherited = await loadCronHealth(db, NOW + 1);
    expect(inherited.crons["cron-sentinel"].healthy).toBe(true);
    expect(inherited.degradedCronRuns).toBe(0);
  });

  it("does not let compaction lose a no-publication marker or reset an actual generation clock", () => {
    for (const outputPublishedAt of [null, NOW - 120]) {
      const metadata = compactCronMetadataForPersistence(JSON.stringify({
        // Array padding forces compaction without a single huge string (string redaction cost grows superlinearly).
        outputPublishedAt, padding: Array.from({ length: 20_000 }, () => "xxxx"), quality: { reason: "row-count-threshold" },
      }));
      expect(metadata.compacted).toBe(true);
      const parsed = JSON.parse(metadata.metadata!);
      expect(parsed.outputPublishedAt).toBe(outputPublishedAt);
      // D14 preserves consumer-read evidence verbatim; normalization belongs to its shared reader.
      expect(parsed.quality).toEqual({ reason: "row-count-threshold" });
      expect(getCronQualityReasons(parsed)).toEqual(["row-count-threshold"]);
      expect(confirmedCronOutputAt({ status: "ok", itemCount: 100 }, parsed, NOW)).toBe(outputPublishedAt);
    }
    expect(confirmedCronOutputAt({ status: "degraded", itemCount: 10, productivity: {
      productive: true, publications: [{ surface: "stablecoins", generationId: "old", publishedAt: NOW - 120 }],
    } }, {}, NOW)).toBe(NOW - 120);
  });
});

const ORACLE_NOW = 1_800_000_000;
const FACT: ProducerFreshnessFact = {
  job: "producer",
  lastSuccessAt: ORACLE_NOW,
  lastRunAt: ORACLE_NOW,
  expectedIntervalSec: 900,
  lastStatus: "ok",
};

describe("classifyFreshness parity boundaries", () => {
  const policy = (watchAt: FreshnessThreshold, staleAt = watchAt) => ({ watchAt, staleAt });
  const policies = [
    ["status x2", policy({ multiplier: 2 }), 1_800, 1_800],
    ["watchdog x2/x3", policy({ multiplier: 2 }, { multiplier: 3 }), 1_800, 2_700],
    ["canary 4h", policy({ absoluteSec: 14_400 }), 14_400, 14_400],
    ["canary 48h", policy({ absoluteSec: 172_800 }), 172_800, 172_800],
    ["digest 8.5h due-after", policy({ absoluteSec: 30_599 }), 30_599, 30_599],
    ["DEWS 2h", policy({ absoluteSec: 7_200 }), 7_200, 7_200],
  ] as const;

  it.each(policies)("matches %s immediately around each threshold", (_name, policy, watchAt, staleAt) => {
    const state = (age: number | null) => classifyFreshness({
      ...FACT, lastSuccessAt: age == null ? null : ORACLE_NOW - age,
    }, policy, ORACLE_NOW).state;
    expect(state(watchAt)).toBe("fresh");
    if (staleAt > watchAt) {
      expect(state(watchAt + 1)).toBe("watch");
      expect(state(staleAt)).toBe("watch");
    }
    expect(state(staleAt + 1)).toBe("stale");
    expect(state(null)).toBe("stale");
  });

  it.each([
    [ORACLE_NOW, "fresh", null],
    [ORACLE_NOW + 60, "fresh", null],
    [ORACLE_NOW + 61, "stale", "future-timestamp"],
    [ORACLE_NOW + 86400, "stale", "future-timestamp"],
    [NaN, "stale", "invalid-timestamp"],
    [null, "stale", "missing-timestamp"],
  ] as const)("admits timestamp %s without inventing a fresh age", (lastSuccessAt, state, timestampReason) => {
    expect(classifyFreshness({ ...FACT, lastSuccessAt }, policies[0][1], ORACLE_NOW)).toMatchObject({ state, timestampReason, ageSec: timestampReason == null ? 0 : null });
  });

  it.each([
    [120, ORACLE_NOW + 120, undefined, "fresh", 0, null],
    [181, ORACLE_NOW + 120, undefined, "stale", null, "future-timestamp"],
    [120, undefined, 120, "fresh", 0, null],
  ] as const)("admits overlap +%s (read %s, skew %s)", (offset, readAtSec, allowedFutureSkewSec, state, ageSec, timestampReason) => {
    expect(classifyFreshness({ ...FACT, lastSuccessAt: ORACLE_NOW + offset }, policies[0][1], ORACLE_NOW, {
      readAtSec, allowedFutureSkewSec,
    })).toMatchObject({ state, ageSec, timestampReason });
  });
});

describe("loadProducerFreshnessFacts", () => {
  it("range-prunes MAX history without changing facts", async () => {
    const sql: string[] = [];
    const { sqlite, db } = createLatestSchemaSqlite({ onAll: (query) => sql.push(query) });
    try {
      sqlite.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000)
        INSERT INTO cron_runs(job,started_at,duration_ms,status,item_count)
        SELECT 'alpha', ?-86400-x, 0, 'ok', 1 FROM n`).run(ORACLE_NOW);
      const insert = sqlite.prepare("INSERT INTO cron_runs(job,started_at,duration_ms,status,item_count,metadata) VALUES (?,?,?,?,1,?)");
      insert.run("alpha", ORACLE_NOW - 30, 0, "ok", null);
      insert.run("alpha", ORACLE_NOW - 10, 0, "error", null);
      // Older overlapping publication wins.
      insert.run("alpha", ORACLE_NOW - 900, 900000, "ok", JSON.stringify({ outputPublishedAt: ORACLE_NOW - 20 }));
      insert.run("other", ORACLE_NOW, 0, "ok", null);
      const jobs = ["alpha", "beta"];
      const prepare = vi.spyOn(db, "prepare");
      const facts = await loadProducerFreshnessFacts(db, ORACLE_NOW, jobs.map((job, i) => ({
        ...getCronJobMeta("snapshot-supply")!, job, intervalSec: 60 * (i + 1),
      })));
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(sql).toHaveLength(1);
      expect(sql[0]).toContain("last_liveness_at");
      expect(facts).toEqual([
        { job: "alpha", lastSuccessAt: ORACLE_NOW - 20, lastLivenessAt: ORACLE_NOW - 30, lastRunAt: ORACLE_NOW - 10,
          expectedIntervalSec: 60, lastStatus: "error" },
        { job: "beta", lastSuccessAt: null, lastLivenessAt: null, lastRunAt: null,
          expectedIntervalSec: 120, lastStatus: null },
      ]);
      // Frozen 588fe3bd8^ shapes; shared output evidence.
      const legacy = `SELECT job,started_at AS last_run_at,status AS last_status,last_success_at,last_liveness_at
FROM (SELECT job,started_at,status,MAX(${OUTPUT}) OVER (PARTITION BY job) AS last_success_at,
MAX(CASE WHEN status IN ('ok','degraded') AND COALESCE(json_extract(
CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,'$.childDisposition'),'')!='not_started'
THEN started_at END) OVER (PARTITION BY job) AS last_liveness_at,
ROW_NUMBER() OVER (PARTITION BY job ORDER BY started_at DESC,id DESC) AS row_number
FROM cron_runs WHERE job IN (?,?)) WHERE row_number=1`;
      const scalar = `SELECT MAX(${OUTPUT}) AS started_at FROM cron_runs WHERE job = ?1`;
      expect(sqlite.prepare(legacy).all(...jobs)).toEqual(
        sqlite.prepare(sql[0]).all(JSON.stringify(jobs)).filter((row) => row.last_run_at != null),
      );
      // Match MAX history, never the floor_run seek.
      const range = /SEARCH cron_runs USING INDEX idx_cron_runs_job_started \(job=\? AND started_at>\?\)/;
      const plan = (query: string, ...bindings: string[]) => sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`)
        .all(...bindings).some((row) => range.test(String(row.detail)));
      expect(plan(sql[0], JSON.stringify(jobs))).toBe(true);
      expect(plan(legacy, ...jobs)).toBe(false);
      for (const job of [...jobs, "other"]) {
        expect(sqlite.prepare(LATEST).get(job)).toEqual(sqlite.prepare(scalar).get(job));
        expect(plan(LATEST, job)).toBe(true);
        expect(plan(scalar, job)).toBe(false);
      }
    } finally {
      vi.restoreAllMocks();
      sqlite.close();
    }
  });
});
