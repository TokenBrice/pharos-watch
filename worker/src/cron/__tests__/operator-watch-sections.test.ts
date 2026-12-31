import { describe, expect, it, vi } from "vitest";
import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { CACHE_FRESHNESS_LANES } from "@shared/lib/api-freshness";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC } from "@shared/lib/status-thresholds";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { matchCacheLookup, matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { ACTIVE_CANARY_CHECK_IDS } from "../../lib/canary-checks";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";
import { STABLECOIN_MARKET_HOURS_CALENDARS, STABLECOIN_PRICE_GAP_REVIEWS } from "../../lib/stablecoin-publication-reviews";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { includeActiveTrackedIds } from "../../lib/exclude-frozen";
import { BLACKLIST_CONFIG_STALE_AGE_SEC, BLACKLIST_RUN_WINDOW_SEC, loadBlacklistConfigWatchConditions } from "../operator-watch-blacklist";
import { loadApiKeyExpiryWatchConditions } from "../operator-watch-api-keys";
import { loadCanaryOperatorWatch, OPERATOR_CANARY_LABEL_MAX_CHARS } from "../operator-watch-canary";
import {
  loadDexYieldWatchConditions,
  loadMeasuredExecutionChainWatch,
  loadYieldDataCoverageWatch,
} from "../operator-watch-dex-yield";
import {
  loadMintBurnStuckConfigWatchConditions,
} from "../operator-watch-mintburn";
import {
  buildPricingOperatorConditions,
  FX_EVIDENCE_UNAVAILABLE_ID,
  FX_OPERATOR_RULE_BY_CONDITION,
  pricingOperatorRuleIds,
  pricingOperatorUnknownSections,
} from "../operator-watch-pricing";
import { CRON_SENTINEL_RULE_IDS } from "../cron-sentinel-rules";
import { loadMintBurnStuckConfigs, MINT_BURN_EXTENDED_ATTEMPT_STATE_KEY } from "../mint-burn/run-state";
import { loadProbeOperatorWatch } from "../operator-watch-probe";
import { prepareFxAdmissionSuccessor, recordFxAdmissionCoverage } from "../../lib/fx-admission-coverage";
import { deriveCurrentPegObservationMap } from "../../lib/current-peg-observations";
import { makeAsset } from "../../test-helpers/__shared/fixtures";

describe("loadProbeOperatorWatch", () => {
  const NOW = 1_750_000_000;
  const probeDb = (details: Record<string, unknown> | null) => ({
    prepare: () => ({ bind: () => ({ first: async () => (details == null ? null : { created_at: NOW, details_json: JSON.stringify(details) }) }) }),
  }) as unknown as D1Database;
  const persistentFailure = (path: string) => ({ plane: "external", lane: "external", origin: "https://api.pharos.watch", path, failStreak: 2, lastProbedAt: NOW });

  it("turns persistent failures into operator conditions while keeping reserve/redemption paths status-level only", async () => {
    const single = await loadProbeOperatorWatch(probeDb({ persistentProbeFailures: [persistentFailure("/api/mint-burn-flows")] }), NOW);
    expect([single.unknown, single.conditions]).toEqual([false, [expect.objectContaining({ id: "external:/api/mint-burn-flows", active: true })]]);
    const filtered = await loadProbeOperatorWatch(probeDb({
      persistentProbeFailures: [
        "/api/stablecoin-reserves/iusd-infinifi", "/api/reserve-attempt-history?coin=usdc-circle&limit=10",
        "/api/redemption-backstops", "/api/redemption-backstop-coin?stablecoin=usdc-circle", "/api/mint-burn-flows",
      ].map(persistentFailure),
    }), NOW);
    expect([filtered.unknown, filtered.conditions.map((c) => c.id)]).toEqual([false, ["external:/api/mint-burn-flows"]]);
  });
});

describe("blacklist config watch conditions", () => {
  const NOW = 1_775_900_000;
  const config = CONTRACT_CONFIGS.find((candidate) => WORKER_ACTIVE_IDS.has(candidate.stablecoinId))!;

  const syncStateRow = (lastSucceededAt: number | null, lastAttemptedAt: number | null, over: Record<string, unknown> = {}) => ({
    config_key: config.configKey, last_block: 100, cursor_value: null, attempt_generation: 1,
    last_attempted_at: lastAttemptedAt, last_succeeded_at: lastSucceededAt, last_skipped_at: null,
    last_failed_at: null, consecutive_skips: 0, consecutive_failures: 0, last_outcome: "attempted", ...over,
  });
  const PROGRESS_KEY = "operator-watch:blacklist-onboarding:v1";
  const watchDb = (row: Record<string, unknown>, cache = matchCacheLookup()) =>
    mockD1([matchRows("FROM blacklist_sync_state", [row]), cache, matchRows("INSERT INTO cache", [], { allowUnused: true })]);
  const storedProgress = (value: unknown) =>
    matchCacheLookup([{ key: PROGRESS_KEY, value: typeof value === "string" ? value : JSON.stringify(value), updated_at: NOW - 60 }]);
  const watched = async (db: D1Database, now = NOW) =>
    (await loadBlacklistConfigWatchConditions(db, now)).conditions.find((c) => c.id === config.configKey);

  it.each([
    ["stale", NOW - BLACKLIST_CONFIG_STALE_AGE_SEC - 1, config.stablecoin],
    ["fresh", NOW - 60, null],
    ["future", NOW + 10 * 86_400, "in the future"],
  ])("evaluates blacklist config (%s)", async (_title, lastSucceededAt, label) => {
    const result = await loadBlacklistConfigWatchConditions(watchDb(syncStateRow(lastSucceededAt, NOW - 60)), NOW);
    expect(result.readFailed).toBe(false);
    expect(result.conditions.find((c) => c.id === config.configKey)).toMatchObject(
      label === null ? { active: false } : { section: "blacklist-config", active: true, label: expect.stringContaining(label) });
  });

  it.each([
    ["recent clean attempt", NOW - 60, {}, false],
    ["incomplete onboarding backfill", NOW - 60, { consecutive_failures: 15, last_outcome: "incomplete" }, false],
    ["attempt at the stale boundary", NOW - BLACKLIST_CONFIG_STALE_AGE_SEC, {}, false],
    ["attempt past the stale boundary", NOW - BLACKLIST_CONFIG_STALE_AGE_SEC - 1, {}, true],
    ["stale incomplete onboarding backfill", NOW - BLACKLIST_CONFIG_STALE_AGE_SEC - 1, { consecutive_failures: 15, last_outcome: "incomplete" }, true],
    ["future attempt", NOW + 86_400, {}, true],
    ["never attempted", null, {}, true],
    ["cursor not started", NOW - 60, { last_block: 0 }, true],
    ["failing unknown outcome", NOW - 60, { consecutive_failures: 1 }, true],
    ["failing provider error", NOW - 60, { consecutive_failures: 1, last_outcome: "provider_error" }, true],
    ["partial provider gap", NOW - 60, { consecutive_failures: 1, last_outcome: "partial" }, true],
    ["skipped", NOW - 60, { consecutive_skips: 1 }, true],
  ])("grants a never-succeeded config onboarding grace only while it progresses (%s)", async (_title, attemptedAt, over, active) => {
    expect(await watched(watchDb(syncStateRow(null, attemptedAt, over)))).toMatchObject({ active, label: expect.stringContaining(active ? "never succeeded" : "onboarding") });
  });

  it.each([
    ["just claimed", NOW - 60, true],
    ["at the run window", NOW - BLACKLIST_RUN_WINDOW_SEC, true],
    ["past the run window", NOW - BLACKLIST_RUN_WINDOW_SEC - 1, false],
    ["without a claim clock", null, false],
    ["claimed in the future", NOW + 86_400, false],
  ])("holds prior state for a running attempt only while it can still be in flight (%s)", async (_title, attemptedAt, held) => {
    const onboardingCondition = await watched(watchDb(syncStateRow(null, attemptedAt, { last_outcome: "running" })));
    if (held) expect(onboardingCondition).toEqual({ section: "blacklist-config", id: config.configKey, active: false, unknown: true });
    else {
      expect(onboardingCondition).toMatchObject({ active: true, label: expect.stringContaining("latest run abandoned") });
      expect(onboardingCondition).not.toHaveProperty("unknown");
    }

    // Established configs fall back to their 12h freshness budget once an attempt exceeds the in-flight window.
    const establishedFresh = await watched(watchDb(syncStateRow(NOW - 3_600, attemptedAt, { last_outcome: "running" })));
    if (held) expect(establishedFresh).toEqual({ section: "blacklist-config", id: config.configKey, active: false, unknown: true });
    else {
      expect(establishedFresh).toMatchObject({ active: false });
      expect(establishedFresh).not.toHaveProperty("unknown");
    }

    const establishedStale = await watched(watchDb(syncStateRow(NOW - BLACKLIST_CONFIG_STALE_AGE_SEC - 1, attemptedAt, { last_outcome: "running" })));
    if (held) expect(establishedStale).toEqual({ section: "blacklist-config", id: config.configKey, active: false, unknown: true });
    else expect(establishedStale).toMatchObject({ active: true });
  });

  it("expires onboarding grace twelve hours after the cursor last advanced, however recent the attempts", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const write = sqlite.prepare(`INSERT OR REPLACE INTO blacklist_sync_state
        (config_key, last_block, cursor_value, last_attempted_at, last_succeeded_at, consecutive_failures, last_outcome) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const saved = () => (JSON.parse((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(PROGRESS_KEY) as { value: string }).value) as Record<string, unknown>)[config.configKey];
      const observe = async (now: number, cursor: number, outcome = "incomplete", succeededAt: number | null = null) => {
        write.run(config.configKey, cursor, cursor, now - 60, succeededAt, succeededAt == null ? 9 : 0, outcome);
        return watched(db, now);
      };
      const HOUR = 3_600, firstAttempt = NOW - 60;
      expect(await observe(NOW, 100)).toMatchObject({ active: false, label: expect.stringContaining("onboarding") });
      expect(saved()).toEqual({ cursor: 100, advancedAt: firstAttempt });
      // Fresh attempts that never move the cursor do not renew the clock.
      for (let hours = 2; hours < 12; hours += 2) expect(await observe(NOW + hours * HOUR, 100)).toMatchObject({ active: false });
      expect(await observe(firstAttempt + BLACKLIST_CONFIG_STALE_AGE_SEC, 100)).toMatchObject({ active: false });
      expect(await observe(firstAttempt + BLACKLIST_CONFIG_STALE_AGE_SEC + 1, 100)).toMatchObject({ active: true, label: expect.stringContaining("never succeeded") });
      expect(saved()).toEqual({ cursor: 100, advancedAt: firstAttempt });
      const advancedAt = NOW + 14 * HOUR;
      expect(await observe(advancedAt, 101)).toMatchObject({ active: false });
      expect(saved()).toEqual({ cursor: 101, advancedAt });
      // A reset cursor renews nothing itself, but its next advance counts.
      expect(await observe(advancedAt + HOUR, 50)).toMatchObject({ active: false });
      expect(saved()).toEqual({ cursor: 50, advancedAt });
      expect(await observe(advancedAt + 13 * HOUR, 50)).toMatchObject({ active: true });
      expect(await observe(advancedAt + 14 * HOUR, 51)).toMatchObject({ active: false });
      const done = advancedAt + 15 * HOUR;
      expect(await observe(done, 60, "complete", done - 60)).toMatchObject({ active: false, label: expect.stringContaining("last succeeded") });
      expect(saved()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it("grants no onboarding grace on a progress clock ahead of the watchdog", async () => {
    const row = syncStateRow(null, NOW - 60, { consecutive_failures: 9, last_outcome: "incomplete" });
    const at = (advancedAt: number) => watched(watchDb(row, storedProgress({ [config.configKey]: { cursor: 100, advancedAt } })));
    expect(await at(NOW)).toMatchObject({ active: false });
    expect(await at(NOW + 1)).toMatchObject({ active: true });
  });

  it("reports a failed read when config state or onboarding progress cannot be read or saved", async () => {
    const failed = { conditions: [], readFailed: true }, down = { throwError: new Error("D1 unavailable") };
    const row = syncStateRow(null, NOW - 60, { last_outcome: "incomplete" }), key = config.configKey;
    const load = (db: D1Database) => loadBlacklistConfigWatchConditions(db, NOW);
    expect(await load(mockD1([matchRows("FROM blacklist_sync_state", [], down), matchCacheLookup([], { allowUnused: true })]))).toEqual(failed);
    expect(await load(watchDb(row, matchCacheLookup([], down)))).toEqual(failed);
    expect(await load(mockD1([matchRows("FROM blacklist_sync_state", [row]), matchCacheLookup(), matchRows("INSERT INTO cache", [], down)]))).toEqual(failed);
    for (const bad of ["{bad", [], { [key]: null }, { [key]: { cursor: 100 } }, { [key]: { cursor: -1, advancedAt: NOW } }, { [key]: { cursor: 100, advancedAt: "1" } }])
      expect(await load(watchDb(row, storedProgress(bad))), JSON.stringify(bad)).toEqual(failed);
  });

  it("writes onboarding progress only when it changes", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const prepare = vi.spyOn(db, "prepare");
      const writes = () => prepare.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO cache")).length;
      await loadBlacklistConfigWatchConditions(db, NOW);
      expect(writes()).toBe(1);
      await loadBlacklistConfigWatchConditions(db, NOW + 900);
      expect(writes()).toBe(1);
    } finally { sqlite.close(); }
  });
});

describe("loadCanaryOperatorWatch", () => {
  const NOW = 1_750_000_000;
  const [ERROR_ID, FAILED_ID, HEALTHY_ID, LEGACY_ID] = ACTIVE_CANARY_CHECK_IDS;
  const unreadableDb = () => ({ prepare: () => { throw new Error("worker_canary_runs unavailable"); } }) as unknown as D1Database;

  function seedCanaryChecks() {
    const { db, sqlite } = createLatestSchemaSqlite();
    const insert = sqlite.prepare("INSERT INTO worker_canary_runs (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode) VALUES (?, ?, ?, 'ok', 'info', ?, 1, ?, NULL, 'status')");
    for (const id of ACTIVE_CANARY_CHECK_IDS) insert.run(`canary:${id}:${NOW}`, id, `${id}:${NOW}`, NOW, '{"executionStatus":"completed"}');
    const update = sqlite.prepare("UPDATE worker_canary_runs SET status = ?, severity = ?, metadata_json = ?, error = ? WHERE check_id = ?");
    update.run("error", "error", '{"executionStatus":"completed"}', "e".repeat(800), ERROR_ID);
    update.run("error", "error", '{"executionStatus":"failed","executionFailureReason":"canary-source-unavailable"}', "D1 read failed", FAILED_ID);
    update.run("ok", "info", "{}", null, LEGACY_ID);
    return { db, sqlite };
  }

  it.each([undefined, "off", "shadow"] as const)("keeps disabled canary (%s) unknown", async (mode) => {
    expect(await loadCanaryOperatorWatch(unreadableDb(), NOW, mode)).toEqual({ conditions: [], unknown: true, disabled: true });
  });
  it("keeps an unreadable canary status unknown", async () => {
    expect(await loadCanaryOperatorWatch(unreadableDb(), NOW, "status")).toEqual({ conditions: [], unknown: true, readFailed: true });
  });
  it.each([[60, false], [86_400 * 30, true], [-1, true]] as const)("holds notice membership when depeg coverage is stale (age %ss)", async (age, noticesUnknown) => {
    const { db, sqlite } = seedCanaryChecks();
    try {
      const evidence = await loadCanaryOperatorWatch(db, NOW + age, "status");
      expect(evidence).toMatchObject({ noticesUnknown, unknown: false });
      if (noticesUnknown) expect(evidence.conditions).toContainEqual({ id: ERROR_ID, active: false, unknown: true });
    } finally { sqlite.close(); }
  });
  it("raises only a completed error finding and holds failed or unknown measurements", async () => {
    const { db, sqlite } = seedCanaryChecks();
    try {
      const evidence = await loadCanaryOperatorWatch(db, NOW + 60, "status");
      expect(evidence.unknown).toBe(false);
      expect(evidence.conditions.find((condition) => condition.id === "cohort")).toBeUndefined();
      expect(evidence.conditions.find((condition) => condition.id === ERROR_ID)).toMatchObject({ active: true });
      expect(evidence.conditions.find((condition) => condition.id === FAILED_ID)).toEqual({
        id: FAILED_ID, active: false, unknown: true,
      });
      expect(evidence.conditions.find((condition) => condition.id === LEGACY_ID)).toEqual({
        id: LEGACY_ID, active: false, unknown: true,
      });
      expect(evidence.conditions.find((condition) => condition.id === HEALTHY_ID)).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });
  it("keeps a whole missing cohort visible instead of overflowing the section line", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const { conditions } = await loadCanaryOperatorWatch(db, NOW, "status");
      expect(conditions).toContainEqual({ id: ERROR_ID, active: false, unknown: true });
      const cohort = conditions.find((condition) => condition.id === "cohort");
      expect(cohort?.active).toBe(true);
      expect(cohort?.label?.startsWith("missing checks:")).toBe(true);
      expect((cohort?.label ?? "").length).toBeLessThanOrEqual(83);
    } finally {
      sqlite.close();
    }
  });
  it("keeps the check id and truncates an over-long error detail", async () => {
    const { db, sqlite } = seedCanaryChecks();
    try {
      const generationId = `report-cards:v9:v1:${"a".repeat(64)}`;
      sqlite.prepare("UPDATE worker_canary_runs SET status = 'error', severity = 'error', error = ? WHERE check_id = ?")
        .run(`v9-publication-stale: age 7201s > budget 7200s; generation ${generationId}`, "safety-score-v9-publication");
      sqlite.prepare("UPDATE worker_canary_runs SET status = 'degraded' WHERE check_id = ?").run(HEALTHY_ID);
      const evidence = await loadCanaryOperatorWatch(db, NOW + 60, "status");
      const label = evidence.conditions.find((entry) => entry.id === ERROR_ID)?.label ?? "";
      // The section helper drops any label too long for its line budget, so the
      // id must survive truncation while structured V9 stale details fit intact.
      expect(label.startsWith(ERROR_ID)).toBe(true);
      expect(label).toContain("...");
      expect(label.length).toBeLessThanOrEqual(OPERATOR_CANARY_LABEL_MAX_CHARS);
      const v9 = evidence.conditions.find((entry) => entry.id === "safety-score-v9-publication");
      expect(v9).toMatchObject({ active: false, unknown: true });
      expect(v9?.label).toContain("Safety Score V9 stale");
      expect(v9?.label).not.toContain(generationId);
      // Re-reading one observation confirms nothing; a second degraded or stale one pages.
      const degraded = (entry: { id: string }) => entry.id === HEALTHY_ID;
      expect((await loadCanaryOperatorWatch(db, NOW + 60, "status")).conditions.find(degraded)).toMatchObject({ active: false, unknown: true });
      sqlite.prepare("UPDATE worker_canary_runs SET observed_at = ? WHERE check_id IN (?, ?)")
        .run(NOW + 900, "safety-score-v9-publication", HEALTHY_ID);
      const second = await loadCanaryOperatorWatch(db, NOW + 960, "status");
      expect(second.conditions.find((entry) => entry.id === "safety-score-v9-publication")?.active).toBe(true);
      expect(second.conditions.find((entry) => entry.id === "safety-score-v9-publication")?.severity).toBe("error");
      expect(second.conditions.find(degraded)).toMatchObject({ active: true, severity: "degraded" });
      // Corrupt confirmation state holds prior state (unknown: true) and surfaces readFailed.
      sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run("cron-staleness-watchdog:canary-confirm:v1", "{bad", NOW + 960);
      const badConfirm = await loadCanaryOperatorWatch(db, NOW + 960, "status");
      expect(badConfirm.readFailed).toBe(true);
      expect(badConfirm.conditions.find((entry) => entry.id === "safety-score-v9-publication")).toMatchObject({ active: false, unknown: true });
    } finally {
      sqlite.close();
    }
  });

  it("blocks premature recovery when an intervening non-ok canary run existed after a failed confirm write", async () => {
    const { db, sqlite } = seedCanaryChecks();
    try {
      const insert = sqlite.prepare("INSERT INTO worker_canary_runs (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode) VALUES (?, ?, ?, ?, ?, ?, 1, '{\"executionStatus\":\"completed\"}', NULL, 'status')");
      // Seed confirm cache as if t1=degraded, t2=degraded, t3=ok (clearRuns=1), then t4=degraded failed setCache!
      const t3 = NOW + 1_800, t4 = NOW + 2_700, t5 = NOW + 3_600;
      insert.run(`canary:${HEALTHY_ID}:${t3}`, HEALTHY_ID, `${HEALTHY_ID}:${t3}`, "ok", "info", t3);
      insert.run(`canary:${HEALTHY_ID}:${t4}`, HEALTHY_ID, `${HEALTHY_ID}:${t4}`, "degraded", "warning", t4);
      insert.run(`canary:${HEALTHY_ID}:${t5}`, HEALTHY_ID, `${HEALTHY_ID}:${t5}`, "ok", "info", t5);
      sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run("cron-staleness-watchdog:canary-confirm:v1", JSON.stringify({ [HEALTHY_ID]: { runs: 2, lastObservedAt: NOW + 900, kind: "degraded", clearRuns: 1, lastClearObservedAt: t3 } }), t3);
      // t5 sees t4's intervening degraded row in worker_canary_runs and resets clearRuns to 1 instead of recovering!
      const atT5 = await loadCanaryOperatorWatch(db, t5 + 60, "status");
      expect(atT5.conditions.find((c) => c.id === HEALTHY_ID)).toEqual({ id: HEALTHY_ID, active: false, unknown: true });
      // A subsequent consecutive ok at t6 with no intervening completed non-ok now recovers cleanly
      // even if an unmeasured failed execution occurred between t5 and t6.
      const t5b = NOW + 4_000, t6 = NOW + 4_500;
      sqlite.prepare("INSERT INTO worker_canary_runs (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode) VALUES (?, ?, ?, 'error', 'error', ?, 1, '{\"executionStatus\":\"failed\"}', 'canary-source-unavailable', 'status')")
        .run(`canary:${HEALTHY_ID}:${t5b}`, HEALTHY_ID, `${HEALTHY_ID}:${t5b}`, t5b);
      insert.run(`canary:${HEALTHY_ID}:${t6}`, HEALTHY_ID, `${HEALTHY_ID}:${t6}`, "ok", "info", t6);
      const atT6 = await loadCanaryOperatorWatch(db, t6 + 60, "status");
      expect(atT6.conditions.find((c) => c.id === HEALTHY_ID)).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  const CONFIRM_KEY = "cron-staleness-watchdog:canary-confirm:v1";
  function confirmedCanary(prior: Record<string, unknown> | null, id = HEALTHY_ID!) {
    const { db, sqlite } = seedCanaryChecks();
    const put = (value: string) => sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(CONFIRM_KEY, value, NOW);
    if (prior) put(JSON.stringify({ [id]: prior }));
    const entry = () => (JSON.parse((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(CONFIRM_KEY) as { value: string } | undefined)?.value ?? "{}") as Record<string, unknown>)[id];
    const observe = async (offset: number, status: "ok" | "degraded" | "error" | "skipped", finding = "finding") => {
      sqlite.prepare("UPDATE worker_canary_runs SET status = ?, severity = ?, error = ?, observed_at = ? WHERE check_id = ?")
        .run(status, status === "ok" || status === "skipped" ? "info" : status === "error" ? "error" : "warning", status === "ok" ? null : finding, NOW + offset, id);
      const evidence = await loadCanaryOperatorWatch(db, NOW + offset + 1, "status");
      return { evidence, condition: evidence.conditions.find((c) => c.id === id) };
    };
    return { db, sqlite, put, entry, observe };
  }
  const HELD = { active: false, unknown: true };

  it("clears a confirmed finding only on its second distinct clean observation", async () => {
    // A pre-hysteresis entry carries no clear fields.
    const { sqlite, entry, observe } = confirmedCanary({ runs: 2, lastObservedAt: NOW - 900 });
    try {
      expect((await observe(0, "ok")).condition).toMatchObject(HELD);
      expect(entry()).toEqual({ runs: 2, lastObservedAt: NOW - 900, clearRuns: 1, lastClearObservedAt: NOW });
      expect((await observe(0, "ok")).condition).toMatchObject(HELD);
      expect(entry()).toMatchObject({ clearRuns: 1 });
      expect((await observe(900, "ok")).condition).toBeUndefined();
      expect(entry()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it.each(["degraded", "error"] as const)("restarts the recovery dwell when the finding returns as %s", async (status) => {
    const { sqlite, entry, observe } = confirmedCanary({ runs: 2, lastObservedAt: NOW - 900 });
    try {
      await observe(0, "ok");
      expect((await observe(900, status)).condition).toMatchObject({ active: true, severity: status });
      expect(entry()).not.toHaveProperty("clearRuns");
      expect((await observe(1_800, "ok")).condition).toMatchObject(HELD);
      expect((await observe(2_700, "ok")).condition).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it("holds a finding and its dwell through a skipped check", async () => {
    const { sqlite, entry, observe } = confirmedCanary(null);
    try {
      expect((await observe(0, "degraded")).condition).toMatchObject(HELD);
      expect((await observe(900, "skipped", "no current rows")).condition).toEqual({ id: HEALTHY_ID, ...HELD });
      expect(entry()).toEqual({ runs: 1, lastObservedAt: NOW, kind: "degraded" });
      expect((await observe(1_800, "degraded")).condition).toMatchObject({ active: true });
      expect((await observe(2_700, "skipped", "no current rows")).condition).toEqual({ id: HEALTHY_ID, ...HELD });
      expect(entry()).toEqual({ runs: 2, lastObservedAt: NOW + 1_800, kind: "degraded" });
      // A skipped check is not a clean one: recovery still takes two.
      expect((await observe(3_600, "ok")).condition).toMatchObject(HELD);
      expect((await observe(4_500, "skipped", "no current rows")).condition).toMatchObject(HELD);
      expect((await observe(5_400, "ok")).condition).toBeUndefined();
      expect(entry()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  const V9_ID = "safety-score-v9-publication", STALE = "v9-publication-stale: age 7201s > budget 7200s";

  it("starts a new dwell when a held V9 publication goes stale", async () => {
    const { sqlite, entry, observe } = confirmedCanary(null, V9_ID);
    try {
      expect((await observe(0, "degraded")).condition).toMatchObject(HELD);
      expect((await observe(900, "degraded")).condition).toMatchObject({ active: true, severity: "degraded" });
      expect((await observe(1_800, "error", STALE)).condition).toMatchObject(HELD);
      expect(entry()).toEqual({ runs: 1, lastObservedAt: NOW + 1_800, kind: "v9-stale", confirmedEarlier: true });
      expect((await observe(1_800, "error", STALE)).condition).toMatchObject(HELD);
      expect((await observe(2_700, "error", STALE)).condition).toMatchObject({ active: true, severity: "error" });
      // The reverse change dwells too, and the episode keeps its two-observation recovery.
      expect((await observe(3_600, "degraded")).condition).toMatchObject(HELD);
      expect((await observe(4_500, "ok")).condition).toMatchObject(HELD);
      expect((await observe(5_400, "ok")).condition).toBeUndefined();
      expect(entry()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it("reads a confirmation entry without a kind as degraded", async () => {
    const { sqlite, observe } = confirmedCanary({ runs: 5, lastObservedAt: NOW - 900 }, V9_ID);
    try {
      expect((await observe(0, "error", STALE)).condition).toMatchObject(HELD);
      expect((await observe(900, "error", STALE)).condition).toMatchObject({ active: true });
    } finally { sqlite.close(); }
  });

  it.each([
    ["clear count without its clock", { clearRuns: 1 }],
    ["clear clock without its count", { lastClearObservedAt: NOW - 900 }],
    ["zero clear count", { clearRuns: 0, lastClearObservedAt: NOW - 900 }],
    ["future clear clock", { clearRuns: 1, lastClearObservedAt: NOW + 2 }],
    ["future finding clock", { lastObservedAt: NOW + 2 }],
    ["unknown kind", { kind: "other" }],
    ["unknown confirmation mark", { confirmedEarlier: false }],
  ])("holds instead of recovering on a contradictory confirmation entry (%s)", async (_title, over) => {
    const { sqlite, observe } = confirmedCanary({ runs: 2, lastObservedAt: NOW - 900, ...over });
    try {
      const { evidence, condition } = await observe(0, "ok");
      expect(condition).toMatchObject(HELD); expect(evidence.readFailed).toBe(true);
    } finally { sqlite.close(); }
  });

  it("drops an unconfirmed finding on its first clean observation", async () => {
    const { sqlite, entry, observe } = confirmedCanary({ runs: 1, lastObservedAt: NOW - 900 });
    try {
      expect((await observe(0, "ok")).condition).toBeUndefined();
      expect(entry()).toBeUndefined();
    } finally { sqlite.close(); }
  });

  it("holds a clean canary when the confirmation row is unreadable or its clear cannot be saved", async () => {
    const { db, sqlite, put, observe } = confirmedCanary({ runs: 2, lastObservedAt: NOW - 900, clearRuns: 1, lastClearObservedAt: NOW - 1 });
    try {
      const prepare = db.prepare.bind(db);
      const failWrites = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (sql.startsWith("INSERT INTO cache")) throw new Error("D1 write failed");
        return prepare(sql);
      });
      const unsaved = await observe(0, "ok");
      expect(unsaved.condition).toMatchObject(HELD); expect(unsaved.evidence.readFailed).toBe(true);
      failWrites.mockRestore();
      put(JSON.stringify({ [HEALTHY_ID]: { runs: 2, lastObservedAt: NOW, clearRuns: -1 } }));
      const corrupt = await observe(900, "ok");
      expect(corrupt.condition).toMatchObject(HELD); expect(corrupt.evidence.readFailed).toBe(true);
    } finally { sqlite.close(); }
  });
});

describe("mint/burn stuck config watch conditions", () => {
  const NOW = 1_775_900_000;
  const config = MINT_BURN_CONFIGS.find((c) => c.enabled !== false && WORKER_ACTIVE_IDS.has(c.stablecoinId))!;
  const configKey = mintBurnConfigKey(config);
  const attemptState = (consecutiveIncomplete: number) => JSON.stringify({
    version: 1, updatedAt: NOW - 60,
    entries: { [configKey]: { firstObservedAt: NOW - 86_400, lastAttemptedAt: NOW - 60, lastDisposition: "attempted", providerDeferredUntil: null, consecutiveIncomplete } },
  });
  const cacheRow = (value: string) => ({
    match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: [MINT_BURN_EXTENDED_ATTEMPT_STATE_KEY],
    rows: [{ key: MINT_BURN_EXTENDED_ATTEMPT_STATE_KEY, value, updated_at: NOW - 60 }],
  });

  it("raises configs attempted twice, reads beyond the sample cap, ignores single attempts, and reports unreadable state", async () => {
    const raised = await loadMintBurnStuckConfigWatchConditions(mockD1([cacheRow(attemptState(2))]));
    expect(raised).toEqual({
      readFailed: false,
      conditions: [{ section: "mint-burn-config", id: configKey, label: expect.stringContaining("2 incomplete attempts"), active: true }],
    });
    const entries = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`config-${i}`, { consecutiveIncomplete: i + 2 }]));
    expect(await loadMintBurnStuckConfigs(mockD1([cacheRow(JSON.stringify({ entries }))]))).toEqual({
      configs: Object.keys(entries).map((k, i) => ({ configKey: k, streak: i + 2 })), readFailed: false,
    });
    expect(await loadMintBurnStuckConfigWatchConditions(mockD1([cacheRow(attemptState(1))]))).toMatchObject({ conditions: [], readFailed: false });
    await expect(loadMintBurnStuckConfigWatchConditions(mockD1([]))).resolves.toEqual({ conditions: [], readFailed: true });
    await expect(loadMintBurnStuckConfigWatchConditions(mockD1([cacheRow("{not-json")]))).resolves.toEqual({ conditions: [], readFailed: true });
  });
});

it("names active non-donor keys that expire within 14 days and reports a failed read", async () => {
  const now = Date.UTC(2027, 1, 2) / 1000;
  const { sqlite, db } = createLatestSchemaSqlite();
  const add = sqlite.prepare(`INSERT INTO api_keys (id, key_prefix, secret_hash, name, tier, is_active, created_at, updated_at, expires_at)
    VALUES (?1, ?1, 'h', 'n', ?2, ?3, 1, 1, ?4)`);
  for (const [id, days, tier, active] of [[1, 14, "standard", 1], [2, 1, "standard", 1], [3, 15, "standard", 1],
    [4, 0, "standard", 1], [5, 7, "donor", 1], [6, 7, "standard", 0]] as const) add.run(id, tier, active, now + days * 86_400);
  expect((await loadApiKeyExpiryWatchConditions(db, now)).conditions.map(({ label }) => label))
    .toEqual(["key 2 (no plan, expires 2027-02-03)", "key 1 (no plan, expires 2027-02-16)"]);
  sqlite.close();
  expect(await loadApiKeyExpiryWatchConditions(db, now)).toEqual({ conditions: [], readFailed: true });
});

describe("pricing operator conditions", () => {
  const NOW = Date.UTC(2026, 7, 22, 12, 0, 0) / 1000;
  const SLOT_START = Date.UTC(2026, 7, 22, 8, 0, 0) / 1000;
  function pricingDb() {
    return mockD1([{ match: "FROM cache WHERE key IN", rows: [] }, { match: "FROM cache AS coverage", rows: [] }]);
  }

  function conditionsFor(caches: Parameters<typeof buildPricingOperatorConditions>[1]["caches"]) {
    return buildPricingOperatorConditions(pricingDb(), { caches, nowSec: NOW });
  }

  it("pages on two measured FX and metal hours, resetting across missing, superseded, and admitted generations", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const start = Date.parse("2026-11-16T12:00:00Z") / 1000;
      const put = sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES ('stablecoins', ?, ?)");
      const publish = async (slot: number, id: string, admitted = false, quoteOffset = 0) => {
        const at = start + slot * 900;
        const assets = [
          makeAsset({ id: "brz-transfero", price: 0.18, priceSource: "coinbase", pegType: "peggedREAL", priceObservedAt: at + quoteOffset, priceObservedAtMode: "upstream" }),
          makeAsset({ id: "paxg-paxos", price: 2900, priceSource: "coinbase", pegType: "peggedGOLD", priceObservedAt: at + quoteOffset, priceObservedAtMode: "upstream" }),
          makeAsset({ id: "kag-kinesis", price: 32, priceSource: "coinbase", pegType: "peggedSILVER", priceObservedAt: at + quoteOffset, priceObservedAtMode: "upstream" }),
        ];
        const pegMap = deriveCurrentPegObservationMap({
          peggedAssets: assets, asOf: at, generation: `stablecoins:${at}`,
          fxFallbackRates: { peggedREAL: 0.18, peggedGOLD: 2900, peggedSILVER: 32 },
          fxReferenceObservations: admitted ? {
            peggedREAL: { pegKey: "peggedREAL", usdPerUnit: 0.18, source: "openExchangeRates", cadence: "intraday", observedAtSec: at, repricing: { sessionOpenedAtSec: Date.parse("2026-11-15T22:00:00Z") / 1000, preCloseUsdPerUnit: 0.179 } },
            peggedGOLD: { pegKey: "peggedGOLD", usdPerUnit: 2900, source: "gold-api.com", cadence: "intraday", observedAtSec: at, repricing: { sessionOpenedAtSec: Date.parse("2026-11-15T23:00:00Z") / 1000, preCloseUsdPerUnit: 2895 } },
            peggedSILVER: { pegKey: "peggedSILVER", usdPerUnit: 32, source: "gold-api.com", cadence: "intraday", observedAtSec: at, repricing: { sessionOpenedAtSec: Date.parse("2026-11-15T23:00:00Z") / 1000, preCloseUsdPerUnit: 31.9 } },
          } : {},
        });
        for (const a of assets) a.currentPeg = pegMap.get(a.id);
        await prepareFxAdmissionSuccessor(db, id).run();
        put.run(JSON.stringify({ fxAdmissionCoverageGeneration: id }), at);
        await recordFxAdmissionCoverage(db, assets, at, id);
        return buildPricingOperatorConditions(db, { caches: {}, nowSec: at });
      };
      const byCcy = (conds: Awaited<ReturnType<typeof publish>>, ccy: string) => conds.find((c) => c.id === `reference-admission-outage:${ccy}`);
      for (let i = 0; i <= 8; i++) {
        const conds = await publish(i, String(i));
        for (const ccy of ["BRL", "GOLD", "SILVER"]) expect(byCcy(conds, ccy)).toMatchObject({ active: i === 8, unknown: false });
      }
      put.run(JSON.stringify({ fxAdmissionCoverageGeneration: "9a" }), start + 8_100);
      expect(byCcy(await publish(9, "9b"), "BRL")).toMatchObject({ active: false });
      const adm = await publish(10, "10", true);
      for (const ccy of ["BRL", "GOLD", "SILVER"]) expect(byCcy(adm, ccy)).toMatchObject({ active: false, unknown: false });
      put.run(JSON.stringify({ fxAdmissionCoverageGeneration: "other" }), start + 9_000);
      expect(byCcy(await buildPricingOperatorConditions(db, { caches: {}, nowSec: start + 9_000 }), "BRL")).toMatchObject({ unknown: true });
      expect(byCcy(await publish(11, "11", false, 60), "BRL")).toMatchObject({ active: false, unknown: true });
    } finally { sqlite.close(); }
  });

  it("routes measured OXR restriction, recovery, and only committed publication events", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const put = sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
      const event = (eventType: string, metadata: Record<string, unknown>) =>
        put.run(`cron:event:sync-fx-rates:${eventType}`, JSON.stringify({ job: "sync-fx-rates", eventType, metadata }), NOW);
      const conditions = () => buildPricingOperatorConditions(db, { caches: {}, nowSec: NOW });
      const read = async () => pricingOperatorRuleIds(await conditions());
      const quota = async () => (await conditions()).find(({ id }) => id === "openexchange-rates-quota-limited");
      expect(await quota()).toMatchObject({ active: false, unknown: false });
      event("openexchange-rates-quota-limited", {});
      expect(await quota()).toMatchObject({ active: false, unknown: true, label: "Open Exchange Rates access restriction" });
      event("openexchange-rates-quota-limited", { attemptedAt: NOW - 30, statusCode: 403 });
      event("fx-regime-shift-confirmed", { generation: NOW, pegKey: "peggedTRY" });
      expect(await read()).toEqual(["openexchange-rates-quota-limited"]);
      put.run("fx-oxr-last-success", String(NOW - 10), NOW);
      for (const type of ["fx-regime-shift-confirmed", "fx-reference-regression"]) {
        event(type, { generation: NOW, publishedGeneration: NOW, pegKey: "peggedTRY" });
      }
      expect(await read()).toEqual(["fx-regime-shift-confirmed", "fx-reference-regression"]);
    } finally { sqlite.close(); }
  });

  it("handles healthy/stale/degraded FX caches and daily-lane completion grace windows", async () => {
    const quiet = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: { publishedAt: NOW - 60, mode: "live", sourceStatus: "fresh", consecutiveFallbackRuns: 0 },
      [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: SLOT_START + 60 },
    });
    expect(quiet.every((c) => !c.active)).toBe(true);
    expect(quiet.map((c) => c.id)).toEqual(expect.arrayContaining(["source-stale", "cached-fallback", "sync-usds-status-slot"]));
    expect(pricingOperatorRuleIds(quiet)).toEqual([]);

    const stale = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: {
        publishedAt: NOW - 60, mode: "cached-fallback", sourceStatus: "stale", consecutiveFallbackRuns: 3,
        warning: "peggedEUR business-daily reference is 2 publishes behind (latest 2026-08-18, expected 2026-08-21)",
      },
    });
    expect(stale.filter((c) => c.section === "fx-rates" && c.active)).toEqual([
      expect.objectContaining({ id: "source-stale", active: true, label: expect.stringContaining("peggedEUR business-daily reference is 2 publishes behind") }),
      expect.objectContaining({ id: "cached-fallback", active: true, label: expect.stringContaining("3 consecutive runs") }),
    ]);
    expect(pricingOperatorRuleIds(stale)).toEqual(expect.arrayContaining(["fx-source-stale", "fx-cached-fallback"]));

    const deg = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: { publishedAt: NOW - 60, mode: "live", sourceStatus: "degraded", consecutiveFallbackRuns: 0, warning: "peggedCHF intraday reference is 8h old" },
    });
    expect(deg.filter((c) => c.section === "fx-rates" && c.active)).toEqual([]);

    const missed = await conditionsFor({ [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: SLOT_START - 86_400 + 60 } });
    const usds = missed.find((c) => c.id === "sync-usds-status-slot");
    expect(usds).toMatchObject({ section: "daily-lane", active: true, unknown: false });
    expect(usds?.label).toContain("sync-usds-status");
    expect(pricingOperatorRuleIds(missed)).toContain("daily-lane-completion");
    const early = await buildPricingOperatorConditions(pricingDb(), {
      caches: { [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: SLOT_START - 86_400 + 60 } },
      nowSec: SLOT_START + getCronJobMeta("sync-usds-status")!.operatorCompletionGraceSec!,
    });
    expect(early.find((c) => c.id === "sync-usds-status-slot")?.active).toBe(false);
    const missingClock = await conditionsFor({ [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: null } });
    expect(missingClock.find((c) => c.id === "sync-usds-status-slot")).toMatchObject({ active: false, unknown: true });
  });

  it("holds fx-rates on unreadable FX evidence; every raisable rule is registered", async () => {
    const db = mockD1([{ match: "FROM cache WHERE key IN", rows: [], throwError: new Error("D1") }, { match: "FROM cache AS", rows: [] }]);
    const held = await buildPricingOperatorConditions(db, { caches: {}, nowSec: NOW });
    expect(held).toContainEqual(expect.objectContaining({ id: FX_EVIDENCE_UNAVAILABLE_ID, unknown: true }));
    expect(pricingOperatorUnknownSections(held)).toEqual(["fx-rates"]);
    const keys = Object.keys(FX_OPERATOR_RULE_BY_CONDITION);
    for (const { id } of (await conditionsFor({ [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: { publishedAt: NOW } })).filter((c) => c.section === "fx-rates")) {
      expect(keys).toContain(id.split(":")[0]);
    }
    const fired = pricingOperatorRuleIds([...keys, "d"].map((id) => ({ section: id === "d" ? "daily-lane" as const : "fx-rates" as const, id, active: true })));
    expect(fired).toHaveLength(keys.length + 1);
    expect(CRON_SENTINEL_RULE_IDS.freshness).toEqual(expect.arrayContaining(fired));
  });

  it("keeps both FX conditions unknown when the cache carries no parsed state", async () => {
    const conds = await conditionsFor({ [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: { publishedAt: null } });
    expect(conds.filter((c) => c.section === "fx-rates")).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "source-stale", active: false, unknown: true }),
      expect.objectContaining({ id: "cached-fallback", active: false, unknown: true }),
    ]));
    expect(pricingOperatorRuleIds(conds)).toEqual([]);
  });

  it("watches GOLD/SILVER, skips zero-coin FX, flags 2-cycle tier-1 circuits across probes, and scans reviews", async () => {
    const wd = Date.UTC(2026, 10, 18, 14) / 1000;
    const conds = await buildPricingOperatorConditions(mockD1([
      { match: "FROM cache WHERE key IN", rows: [
        { key: "circuit:kraken-prices", value: JSON.stringify({ state: "open", consecutiveFailures: 4, lastFailureAt: wd - 60, lastSuccessAt: null, openedAt: wd - 1900 }), updated_at: wd - 60 },
        { key: "circuit:fx-frankfurter", value: JSON.stringify({ state: "half-open", consecutiveFailures: 5, lastFailureAt: wd - 1800, lastSuccessAt: null, openedAt: wd - 60, firstOpenedAt: wd - 3700 }), updated_at: wd - 60 },
        { key: "circuit:chainlink-feeds", value: JSON.stringify({ state: "open", consecutiveFailures: 5, lastFailureAt: wd - 60, lastSuccessAt: null, openedAt: wd - 60, firstOpenedAt: wd - 3700 }), updated_at: wd - 60 },
      ] },
      { match: "FROM cache AS coverage", rows: [] },
    ]), { caches: {}, nowSec: wd });
    const ids = conds.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["reference-admission-outage:GOLD", "reference-admission-outage:SILVER"]));
    expect(ids).not.toContain("reference-admission-outage:CZK");
    for (const k of ["kraken-prices", "fx-frankfurter", "chainlink-feeds"]) expect(conds.find((c) => c.id === `tier1-pricing-circuit-open:${k}`)?.active).toBe(true);
    expect(pricingOperatorRuleIds(conds)).toContain("tier1-pricing-circuit-open");
    const firstGapExpiry = Math.min(...STABLECOIN_PRICE_GAP_REVIEWS.map((r) => r.expiresAt));
    expect(pricingOperatorRuleIds(await buildPricingOperatorConditions(pricingDb(), { caches: {}, nowSec: firstGapExpiry + 3600 }))).toContain("pricing-review-expiry");
  });
});

it("raises an expired review as its own condition instead of relabelling the expiring one", async () => {
  const db = () => mockD1([{ match: "FROM cache WHERE key IN", rows: [] }, { match: "FROM cache AS coverage", rows: [] }]);
  for (const [registry, entries] of [
    ["gap-reviews", STABLECOIN_PRICE_GAP_REVIEWS.map((r) => ({ id: r.stablecoinId, from: r.reviewedAt, until: r.expiresAt }))],
    ["market-hours-calendars", STABLECOIN_MARKET_HOURS_CALENDARS.map((c) => ({ id: c.calendarId, from: c.reviewedAt, until: c.reviewDeadline }))],
  ] as const) {
    const first = [...entries].sort((a, b) => a.until - b.until)[0]!;
    const at = async (nowSec: number) => {
      const conditions = await buildPricingOperatorConditions(db(), { caches: {}, nowSec });
      return (["expired", "expiring"] as const).map((state) => conditions.find((c) => c.id === `pricing-review-expiry:${registry}-${state}`));
    };
    const [notExpired, expiring] = await at(Math.max(first.from, first.until - STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC));
    expect(notExpired).toMatchObject({ section: "fx-rates", active: false });
    expect(expiring).toMatchObject({ active: true, label: expect.stringContaining("expiring <48h") });
    const [expired] = await at(first.until);
    expect(expired).toMatchObject({ active: true, label: expect.stringMatching(/\d+ expired \(/) });
    expect(expired!.label).toContain(first.id);
  }
});

const firstMeasured = async (db: D1Database) => (await loadMeasuredExecutionChainWatch(db)).conditions[0];

describe("dex/yield operator watch", () => {
  interface CacheRow {
    value: string;
    updated_at: number;
  }

  function fakeDb(options: {
    yieldRuns?: Record<string, unknown>[];
    measuredRuns?: Record<string, unknown>[];
    cache?: Record<string, CacheRow>;
    failQuery?: string;
  }): { db: D1Database; cache: Map<string, CacheRow> } {
    const cache = new Map(Object.entries(options.cache ?? {}));
    const firstFor = async (sql: string, args: unknown[]) => {
      if (sql.includes("FROM cache WHERE key = ?")) {
        const row = cache.get(args[0] as string);
        return row ? { value: row.value, updated_at: row.updated_at } : null;
      }
      return null;
    };
    const allFor = async (sql: string) => {
      if (options.failQuery && sql.includes(options.failQuery)) throw new Error("d1 down");
      if (sql.includes("'sync-yield-data'")) return { results: options.yieldRuns ?? [] };
      if (sql.includes("'sync-cl-exit-depth'")) {
        const rows = options.measuredRuns ?? [];
        // The production query keeps only active-lane generations; apply the same
        // predicate only when the query actually asks for the lane.
        return {
          results: sql.includes("$.lane")
            ? rows.filter((row) => (row as { lane?: string }).lane !== "shadow")
            : rows,
        };
      }
      return { results: [] };
    };
    const runFor = async (sql: string, args: unknown[]) => {
      if (sql.startsWith("INSERT INTO cache")) {
        cache.set(args[0] as string, { value: args[1] as string, updated_at: args[2] as number });
      }
      return { meta: { changes: 1 } };
    };
    const db = {
      prepare(sql: string) {
        return {
          bind: (...args: unknown[]) => ({
            first: () => firstFor(sql, args),
            all: () => allFor(sql),
            run: () => runFor(sql, args),
          }),
          first: () => firstFor(sql, []),
          all: () => allFor(sql),
          run: () => runFor(sql, []),
        };
      },
    } as unknown as D1Database;
    return { db, cache };
  }

  function yieldRow(counts: {
    rankings: number | null;
    tracked?: number | null;
    opportunity?: number | null;
    reasons?: string[];
    metadataValid?: number;
    at?: number;
    methodology?: string | null;
  }) {
    return {
      started_at: counts.at ?? 1_700_000_000,
      methodology_version: counts.methodology ?? null,
      published_ranking_count: counts.rankings,
      published_tracked_count: counts.tracked ?? 200,
      published_opportunity_count: counts.opportunity ?? 40,
      quality_reasons: counts.reasons ? JSON.stringify(counts.reasons) : null,
      metadata_valid: counts.metadataValid ?? 1,
    };
  }

  const YIELD_KEY = "operator-watch:yield-data-coverage:v2", T0 = 1_700_000_000, HOUR = 3_600, DAY = 86_400;
  const window = (values: number[], active = false, end = T0) => ({ active, samples: values.map((value, i) => ({ at: end - (values.length - i) * HOUR, value })) });
  const yieldState = (rankings: unknown, methodologyVersion: string | null = null) => ({ [YIELD_KEY]: { value: JSON.stringify({ version: 1, methodologyVersion, series: { rankings } }), updated_at: T0 } });
  const coverage = async (db: D1Database, now: number) => (await loadYieldDataCoverageWatch(db, now)).conditions.find((c) => c.id === "yield-data-coverage");
  const savedYield = (cache: Map<string, CacheRow>) => JSON.parse(cache.get(YIELD_KEY)!.value) as { methodologyVersion: string | null; series: Record<string, ReturnType<typeof window>> };

  it("activates yield coverage only after two consecutive generations below the rolling median", async () => {
    const opts = { cache: yieldState(window([100, 100, 100])), yieldRuns: [yieldRow({ rankings: 86, at: T0 }), yieldRow({ rankings: 100, at: T0 - HOUR })] };
    const { db, cache } = fakeDb(opts);
    expect(await coverage(db, T0)).toMatchObject({ active: false });
    expect(savedYield(cache).series.tracked!.samples.map((s) => s.value)).toEqual([200]);
    // The unconfirmed drop never enters the window it is judged against.
    expect(savedYield(cache).series).not.toMatchObject({ rankings: { samples: expect.arrayContaining([{ at: T0, value: 86 }]) } });
    opts.yieldRuns = [yieldRow({ rankings: 80, at: T0 + HOUR }), yieldRow({ rankings: 86, at: T0 })];
    expect(await coverage(db, T0 + HOUR)).toMatchObject({ active: true, label: expect.stringMatching(/rankings 80 vs 100.*budget 90%/) });
    opts.yieldRuns = [yieldRow({ rankings: 95, at: T0 + 2 * HOUR }), yieldRow({ rankings: 80, at: T0 + HOUR })];
    expect(await coverage(db, T0 + 2 * HOUR)).toMatchObject({ active: false });
  });

  it("keeps a confirmed coverage loss active past the seven-day window until the level recovers", async () => {
    const at = T0 + 30 * DAY;
    const { db } = fakeDb({ cache: yieldState(window([100, 100], true)), yieldRuns: [yieldRow({ rankings: 70, at }), yieldRow({ rankings: 72, at: at - HOUR })] });
    expect(await coverage(db, at)).toMatchObject({ active: true });
  });

  it("ignores one outlier peak and forgets healthy levels older than seven days", async () => {
    const peak = fakeDb({ cache: yieldState(window([139, 139, 202, 139])), yieldRuns: [yieldRow({ rankings: 139, at: T0 }), yieldRow({ rankings: 139, at: T0 - HOUR })] });
    expect(await coverage(peak.db, T0)).toMatchObject({ active: false });
    const at = T0 + 8 * DAY;
    const aged = fakeDb({ cache: yieldState(window([202, 202])), yieldRuns: [yieldRow({ rankings: 139, at }), yieldRow({ rankings: 139, at: at - HOUR })] });
    expect(await coverage(aged.db, at)).toMatchObject({ active: false });
    expect(savedYield(aged.cache).series.rankings!.samples).toEqual([{ at, value: 139, sum: 278, count: 2 }]);
  });

  it("migrates active legacy v1 yield baselines and holds prior state on future-dated runs", async () => {
    const legacyV1 = { "operator-watch:yield-data-coverage:v1": { value: JSON.stringify({ version: 1, checkedAt: T0 - HOUR, series: { rankings: { baseline: 100, active: true }, tracked: { baseline: 80, active: false }, opportunity: { baseline: 40, active: false } } }), updated_at: T0 - HOUR } };
    const migrated = fakeDb({ cache: legacyV1, yieldRuns: [yieldRow({ rankings: 85, at: T0 }), yieldRow({ rankings: 85, at: T0 - HOUR })] });
    expect(await coverage(migrated.db, T0)).toMatchObject({ active: true, label: expect.stringContaining("rankings 85 vs 100") });
    // Future-dated yield evidence holds prior state without clearing an active loss or writing cache.
    const futureRun = fakeDb({ cache: yieldState(window([100, 100], true)), yieldRuns: [yieldRow({ rankings: 100, at: T0 + HOUR }), yieldRow({ rankings: 85, at: T0 - HOUR })] });
    expect(await coverage(futureRun.db, T0)).toMatchObject({ active: false, unknown: true });
    // An existing empty-string legacy row is malformed, not absent: hold unknown and write no v2 row.
    const emptyLegacy = fakeDb({ cache: { "operator-watch:yield-data-coverage:v1": { value: "", updated_at: T0 - HOUR } }, yieldRuns: [yieldRow({ rankings: 85, at: T0 }), yieldRow({ rankings: 85, at: T0 - HOUR })] });
    expect(await coverage(emptyLegacy.db, T0)).toMatchObject({ active: false, unknown: true });
    expect(emptyLegacy.cache.has(YIELD_KEY)).toBe(false);
  });

  it("raises a loss that lands on the first comparison instead of averaging it in", async () => {
    const opts = { yieldRuns: [yieldRow({ rankings: 86, at: T0 }), yieldRow({ rankings: 100, at: T0 - HOUR })] };
    const { db, cache } = fakeDb(opts);
    expect(await coverage(db, T0)).toMatchObject({ active: false });
    expect(savedYield(cache).series.rankings).toEqual({ active: false, samples: [{ at: T0 - HOUR, value: 100 }] });
    opts.yieldRuns = [yieldRow({ rankings: 86, at: T0 + HOUR }), yieldRow({ rankings: 86, at: T0 })];
    expect(await coverage(db, T0 + HOUR)).toMatchObject({ active: true, label: expect.stringContaining("rankings 86 vs 100") });
  });

  it("prunes a future sample, and holds an active loss whose only level is one", async () => {
    const yieldRuns = [yieldRow({ rankings: 86, at: T0 }), yieldRow({ rankings: 86, at: T0 - HOUR })];
    const future = { at: T0 + HOUR, value: 90 };
    const pruned = fakeDb({ yieldRuns, cache: yieldState({ active: false, samples: [{ at: T0 - DAY, value: 100 }, future, { ...future, at: T0 + DAY }] }) });
    expect(await coverage(pruned.db, T0)).toMatchObject({ active: true, label: expect.stringContaining("86 vs 100") });
    expect(savedYield(pruned.cache).series.rankings!.samples).toEqual([{ at: T0 - DAY, value: 100 }]);
    expect(await coverage(fakeDb({ yieldRuns, cache: yieldState({ active: true, samples: [future] }) }).db, T0)).toMatchObject({ active: false, unknown: true });
  });

  it("starts a new window when the yield methodology changes, never when a run omits it", async () => {
    const run = async (stored: string | null, latest: string | null, previous: string | null) => {
      const { db, cache } = fakeDb({ cache: yieldState(window([202, 202], true), stored), yieldRuns: [
        yieldRow({ rankings: 139, at: T0, methodology: latest }), yieldRow({ rankings: 139, at: T0 - HOUR, methodology: previous }),
      ] });
      return { condition: await coverage(db, T0), saved: savedYield(cache) };
    };
    const changed = await run("8.9", "9.0", "8.9");
    expect(changed.condition).toMatchObject({ active: false });
    // The previous run used the old methodology, so it seeds nothing.
    expect(changed.saved).toMatchObject({ methodologyVersion: "9.0", series: { rankings: { active: false, samples: [{ at: T0, value: 139 }] } } });
    expect((await run("9.0", "9.0", "9.0")).condition).toMatchObject({ active: true });
    expect((await run("9.0", null, null)).condition).toMatchObject({ active: true });
    expect(await run(null, "9.0", null)).toMatchObject({ condition: { active: true }, saved: { methodologyVersion: "9.0" } });
  });

  it("reports unknown on a malformed baseline instead of silently re-anchoring", async () => {
    for (const rankings of [{ baseline: 100, active: true }, { active: true, samples: [{ at: 2, value: 1 }, { at: 1, value: 1 }] }]) {
      const { db } = fakeDb({ cache: yieldState(rankings), yieldRuns: [yieldRow({ rankings: 70, at: T0 }), yieldRow({ rankings: 70, at: T0 - HOUR })] });
      expect(await coverage(db, T0)).toMatchObject({ active: false, unknown: true });
    }
  });

  it("reports unknown when a yield coverage count cannot be read", async () => {
    const { db } = fakeDb({ yieldRuns: [yieldRow({ rankings: null }), yieldRow({ rankings: 100 })] });
    expect((await loadYieldDataCoverageWatch(db, 1_700_000_000)).conditions.find((c) => c.id === "yield-data-coverage")).toMatchObject({ active: false, unknown: true });
  });

  it("names a degraded supplemental family from the latest successful yield publication", async () => {
    const { db } = fakeDb({ yieldRuns: [yieldRow({ rankings: 90, reasons: ["yield-supplemental:family-degraded:morpho:family-count-drop"] }), yieldRow({ rankings: 90 })] });
    expect((await loadYieldDataCoverageWatch(db, 1_700_000_000)).conditions.find((c) => c.id === "yield-supplemental-family-degraded")).toMatchObject({ active: true, label: expect.stringContaining("morpho:family-count-drop") });
  });

  it("reports unknown when the yield history read fails", async () => {
    const { db } = fakeDb({ failQuery: "'sync-yield-data'" }), res = await loadDexYieldWatchConditions(db, 1_700_000_000);
    expect(res.conditions.find((c) => c.id === "yield-data-coverage")?.unknown).toBe(true);
    expect(res.conditions.find((c) => c.id === "yield-supplemental-family-degraded")?.unknown).toBe(true);
    expect(res.conditions.find((c) => c.id === "measured-execution-chain-coverage")).toMatchObject({ active: false, unknown: true });
  });

  it("reports the supplemental family unknown when no successful yield generation exists", async () => {
    const { db } = fakeDb({ yieldRuns: [] });
    expect((await loadYieldDataCoverageWatch(db, 1_700_000_000)).conditions.find((c) => c.id === "yield-supplemental-family-degraded")).toMatchObject({ active: false, unknown: true });
  });

  it("reports the supplemental family unknown when the latest metadata is unreadable", async () => {
    const { db } = fakeDb({ yieldRuns: [{ ...yieldRow({ rankings: 90 }), metadata_valid: 0 }] });
    expect((await loadYieldDataCoverageWatch(db, 1_700_000_000)).conditions.find((c) => c.id === "yield-supplemental-family-degraded")).toMatchObject({ active: false, unknown: true });
  });

  it("flags a chain with score-eligible targets and no measured quote across two generations", async () => {
    const c = JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 0, failed: 4, deferred: 0 } });
    const { db } = fakeDb({ measuredRuns: [{ started_at: 2, chains_json: c }, { started_at: 1, chains_json: c }] });
    expect((await loadMeasuredExecutionChainWatch(db)).conditions[0]).toMatchObject({ active: true, label: expect.stringContaining("base 0/4") });
  });

  it("does not flag a chain that measured in either generation", async () => {
    const { db } = fakeDb({ measuredRuns: [
      { started_at: 2, chains_json: JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 0, failed: 4, deferred: 0 } }) },
      { started_at: 1, chains_json: JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 2, failed: 2, deferred: 0 } }) },
    ] });
    expect(await firstMeasured(db)).toMatchObject({ active: false });
  });

  it("does not flag chains whose targets were budget-deferred at production scale", async () => {
    const c = JSON.stringify(Object.fromEntries(["base", "ethereum", "arbitrum", "polygon", "bsc", "optimism"].map((k) => [k, { scoreEligibleTargets: 60, measured: 0, failed: 0, deferred: 60 }])));
    const { db } = fakeDb({ measuredRuns: [{ started_at: 2, lane: "active", chains_json: c }, { started_at: 1, lane: "active", chains_json: c }] });
    const res = await firstMeasured(db);
    expect(res).toMatchObject({ active: false });
    expect(res.unknown).toBeUndefined();
  });

  it("does not flag a chain whose zero is partly explained by budget deferrals", async () => {
    const c = JSON.stringify({ base: { scoreEligibleTargets: 10, measured: 0, failed: 2, deferred: 8 } });
    const { db } = fakeDb({ measuredRuns: [{ started_at: 2, lane: "active", chains_json: c }, { started_at: 1, lane: "active", chains_json: c }] });
    expect(await firstMeasured(db)).toMatchObject({ active: false });
  });

  it("reports unknown when chain evidence is missing, empty, or fewer than two active generations", async () => {
    const ok = JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 2, failed: 2, deferred: 0 } });
    for (const measuredRuns of [
      [{ started_at: 2, chains_json: null }, { started_at: 1, chains_json: ok }],
      [{ started_at: 2, chains_json: "{}" }, { started_at: 1, chains_json: "{}" }],
      [{ started_at: 1, lane: "active", chains_json: ok }],
    ]) expect(await firstMeasured(fakeDb({ measuredRuns }).db)).toMatchObject({ active: false, unknown: true });
  });

  it("pairs active generations instead of the daily shadow generation", async () => {
    const starved = { base: { scoreEligibleTargets: 4, measured: 0, failed: 4, deferred: 0 } };
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 3, lane: "shadow", chains_json: "{}" },
        { started_at: 2, lane: "active", chains_json: JSON.stringify(starved) },
        { started_at: 1, lane: "active", chains_json: JSON.stringify(starved) },
      ],
    });
    const result = await loadMeasuredExecutionChainWatch(db);
    expect(result.conditions[0]).toMatchObject({ active: true });
    expect(result.conditions[0].label).toContain("base 0/4");
  });
});

describe("includeActiveTrackedIds", () => {
  it("keeps only IDs in the active producer universe", () => {
    const items = [
      { stablecoinId: "usdt-tether", status: "active" },
      { stablecoinId: "benji-franklin-templeton", status: "quarantined" },
      { stablecoinId: "bfusd-binance", status: "delisted" },
      { stablecoinId: "bd-basedollar", status: "frozen" },
    ];

    expect(includeActiveTrackedIds(
      items,
      (item) => item.stablecoinId,
      new Set(["usdt-tether"]),
    )).toEqual([{ stablecoinId: "usdt-tether", status: "active" }]);
  });
});
