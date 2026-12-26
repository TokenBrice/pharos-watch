import { describe, expect, it } from "vitest";
import { getCronJobMeta } from "@shared/lib/cron-jobs";
import { CACHE_FRESHNESS_LANES } from "@shared/lib/api-freshness";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { ACTIVE_CANARY_CHECK_IDS } from "../../lib/canary-checks";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { includeActiveTrackedIds } from "../shared/exclude-frozen";
import { BLACKLIST_CONFIG_STALE_AGE_SEC, loadBlacklistConfigWatchConditions } from "../operator-watch-blacklist";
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

  function probeDb(details: Record<string, unknown> | null): D1Database {
    return {
      prepare: () => ({
        bind: () => ({
          first: async () => (details == null ? null : {
            created_at: NOW,
            details_json: JSON.stringify(details),
          }),
        }),
      }),
    } as unknown as D1Database;
  }

  function persistentFailure(path: string) {
    return {
      plane: "external", lane: "external", origin: "https://api.pharos.watch",
      path, failStreak: 2, lastProbedAt: NOW,
    };
  }

  it("turns a persistent probe failure into an operator condition", async () => {
    const evidence = await loadProbeOperatorWatch(probeDb({
      persistentProbeFailures: [persistentFailure("/api/mint-burn-flows")],
    }), NOW);
    expect(evidence.unknown).toBe(false);
    expect(evidence.conditions).toEqual([expect.objectContaining({
      id: "external:/api/mint-burn-flows",
      active: true,
    })]);
  });

  it("keeps every reserve, live-reserve and redemption probe path status-level only", async () => {
    const evidence = await loadProbeOperatorWatch(probeDb({
      persistentProbeFailures: [
        persistentFailure("/api/stablecoin-reserves/iusd-infinifi"),
        persistentFailure("/api/reserve-attempt-history?coin=usdc-circle&limit=10"),
        persistentFailure("/api/redemption-backstops"),
        persistentFailure("/api/redemption-backstop-coin?stablecoin=usdc-circle"),
        persistentFailure("/api/mint-burn-flows"),
      ],
    }), NOW);
    expect(evidence.unknown).toBe(false);
    expect(evidence.conditions.map((condition) => condition.id)).toEqual([
      "external:/api/mint-burn-flows",
    ]);
  });
});

describe("blacklist config watch conditions", () => {
  const NOW = 1_775_900_000;
  const config = CONTRACT_CONFIGS.find((candidate) => WORKER_ACTIVE_IDS.has(candidate.stablecoinId))!;

  function syncStateRow(lastSucceededAt: number | null, lastAttemptedAt: number | null) {
    return {
      config_key: config.configKey,
      last_block: 100,
      cursor_value: null,
      attempt_generation: 1,
      last_attempted_at: lastAttemptedAt,
      last_succeeded_at: lastSucceededAt,
      last_skipped_at: null,
      last_failed_at: null,
      consecutive_skips: 0,
      consecutive_failures: 0,
      last_outcome: "attempted",
    };
  }

  it.each([
    ["raises the config that has not succeeded for two producer intervals", NOW - BLACKLIST_CONFIG_STALE_AGE_SEC - 1, config.stablecoin],
    ["leaves a config that succeeded inside the budget recoverable", NOW - 60, null],
    ["raises a config that has never succeeded once it has been attempted", null, "never succeeded"],
    ["does not treat a future last-success clock as fresh evidence", NOW + 10 * 86_400, "in the future"],
  ])("%s", async (_title, lastSucceededAt, label) => {
    const db = mockD1([matchRows("FROM blacklist_sync_state", [syncStateRow(lastSucceededAt, NOW - 60)])]);
    const result = await loadBlacklistConfigWatchConditions(db, NOW);
    expect(result.readFailed).toBe(false);
    expect(result.conditions.find((condition) => condition.id === config.configKey)).toMatchObject(
      label === null ? { active: false } : { section: "blacklist-config", active: true, label: expect.stringContaining(label) });
  });

  it("reports a failed config-state read instead of healthy conditions", async () => {
    const db = mockD1([matchRows("FROM blacklist_sync_state", [], { throwError: new Error("D1 unavailable") })]);

    await expect(loadBlacklistConfigWatchConditions(db, NOW)).resolves.toEqual({
      conditions: [],
      readFailed: true,
    });
  });
});

describe("loadCanaryOperatorWatch", () => {
  const NOW = 1_750_000_000;
  const [ERROR_ID, FAILED_ID, HEALTHY_ID, LEGACY_ID] = ACTIVE_CANARY_CHECK_IDS;

  function unreadableDb(): D1Database {
    return {
      prepare: () => {
        throw new Error("worker_canary_runs unavailable");
      },
    } as unknown as D1Database;
  }

  /** Persist one fresh row per active check, then override the cases under test. */
  function seedCanaryChecks() {
    const { db, sqlite } = createLatestSchemaSqlite();
    const insert = sqlite.prepare(`INSERT INTO worker_canary_runs
      (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode)
      VALUES (?, ?, ?, 'ok', 'info', ?, 1, ?, NULL, 'status')`);
    for (const checkId of ACTIVE_CANARY_CHECK_IDS) {
      insert.run(`canary:${checkId}:${NOW}`, checkId, `${checkId}:${NOW}`, NOW,
        JSON.stringify({ executionStatus: "completed" }));
    }
    const update = sqlite.prepare(
      "UPDATE worker_canary_runs SET status = ?, severity = ?, metadata_json = ?, error = ? WHERE check_id = ?",
    );
    update.run("error", "error", JSON.stringify({ executionStatus: "completed" }), "e".repeat(800), ERROR_ID);
    update.run("error", "error",
      JSON.stringify({ executionStatus: "failed", executionFailureReason: "canary-source-unavailable" }),
      "D1 read failed", FAILED_ID);
    update.run("ok", "info", "{}", null, LEGACY_ID);
    return { db, sqlite };
  }

  it.each([undefined, "off", "shadow"] as const)(
    "keeps a disabled canary unknown instead of reporting recovery (%s)",
    async (mode) => {
      // A disabled canary evaluates nothing: prior findings must hold their
      // state rather than being reported as recovered (R2).
      expect(await loadCanaryOperatorWatch(unreadableDb(), NOW, mode)).toEqual({
        conditions: [], unknown: true, disabled: true,
      });
    },
  );
  it("keeps an unreadable canary status unknown", async () => {
    expect(await loadCanaryOperatorWatch(unreadableDb(), NOW, "status")).toEqual({
      conditions: [], unknown: true, readFailed: true,
    });
  });
  it.each([[60, false], [86_400 * 30, true], [-1, true]] as const)(
    "holds notice membership when depeg coverage is stale (age %ss)",
    async (age, noticesUnknown) => {
      const { db, sqlite } = seedCanaryChecks();
      try {
        const evidence = await loadCanaryOperatorWatch(db, NOW + age, "status");
        expect(evidence).toMatchObject({ noticesUnknown, unknown: false });
        if (noticesUnknown) expect(evidence.conditions).toContainEqual({ id: ERROR_ID, active: false, unknown: true });
      } finally {
        sqlite.close();
      }
    },
  );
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
      expect(second.conditions.find(degraded)?.active).toBe(true);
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
});

describe("mint/burn stuck config watch conditions", () => {
  const NOW = 1_775_900_000;
  const config = MINT_BURN_CONFIGS.find(
    (candidate) => candidate.enabled !== false && WORKER_ACTIVE_IDS.has(candidate.stablecoinId),
  )!;
  const configKey = mintBurnConfigKey(config);

  function attemptState(consecutiveIncomplete: number) {
    return JSON.stringify({
      version: 1,
      updatedAt: NOW - 60,
      entries: {
        [configKey]: {
          firstObservedAt: NOW - 86_400,
          lastAttemptedAt: NOW - 60,
          lastDisposition: "attempted",
          providerDeferredUntil: null,
          consecutiveIncomplete,
        },
      },
    });
  }

  function cacheRow(value: string) {
    return {
      match: "SELECT value, updated_at FROM cache WHERE key = ?",
      matchBinds: [MINT_BURN_EXTENDED_ATTEMPT_STATE_KEY],
      rows: [{ key: MINT_BURN_EXTENDED_ATTEMPT_STATE_KEY, value, updated_at: NOW - 60 }],
    };
  }

  it("raises a config attempted twice without advancing", async () => {
    const db = mockD1([cacheRow(attemptState(2))]);

    const result = await loadMintBurnStuckConfigWatchConditions(db);

    expect(result.readFailed).toBe(false);
    expect(result.conditions).toEqual([{
      // A dedicated section lets the absent condition report a recovery.
      section: "mint-burn-config",
      id: configKey,
      label: expect.stringContaining("2 incomplete attempts"),
      active: true,
    }]);
  });

  it("reads every stuck config in stored order, beyond the diagnostic sample cap", async () => {
    const entries = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [
      `config-${index}`, { consecutiveIncomplete: index + 2 },
    ]));
    const db = mockD1([cacheRow(JSON.stringify({ entries }))]);
    const result = await loadMintBurnStuckConfigs(db);
    expect(result).toEqual({
      configs: Object.keys(entries).map((configKey, index) => ({ configKey, streak: index + 2 })),
      readFailed: false,
    });
  });

  it("does not raise a single incomplete attempt", async () => {
    const db = mockD1([cacheRow(attemptState(1))]);

    const result = await loadMintBurnStuckConfigWatchConditions(db);

    expect(result).toMatchObject({ conditions: [], readFailed: false });
  });

  it("reports a missing or unreadable attempt state instead of healthy configs", async () => {
    await expect(loadMintBurnStuckConfigWatchConditions(mockD1([]))).resolves.toEqual({
      conditions: [],
      readFailed: true,
    });
    const unreadable = mockD1([cacheRow("{not-json")]);
    await expect(loadMintBurnStuckConfigWatchConditions(unreadable)).resolves.toEqual({
      conditions: [],
      readFailed: true,
    });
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

  it("pages on two measured FX hours, resetting across missing, superseded, and admitted generations", async () => {
    const { db, sqlite } = createLatestSchemaSqlite();
    try {
      const start = Date.parse("2026-11-16T12:00:00Z") / 1000;
      const put = sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES ('stablecoins', ?, ?)");
      const publish = async (slot: number, id: string, admitted = false, quoteOffset = 0) => {
        const at = start + slot * 900;
        const asset = makeAsset({ id: "brz-transfero", price: 0.18, priceSource: "coinbase",
          pegType: "peggedREAL", priceObservedAt: at + quoteOffset, priceObservedAtMode: "upstream" });
        asset.currentPeg = deriveCurrentPegObservationMap({
          peggedAssets: [asset], asOf: at, generation: `stablecoins:${at}`, fxFallbackRates: { peggedREAL: 0.18 },
          fxReferenceObservations: admitted ? { peggedREAL: { pegKey: "peggedREAL", usdPerUnit: 0.18,
            source: "openExchangeRates", cadence: "intraday", observedAtSec: at, repricing: {
              sessionOpenedAtSec: Date.parse("2026-11-15T22:00:00Z") / 1000, preCloseUsdPerUnit: 0.179,
            } } } : {},
        }).get(asset.id);
        await prepareFxAdmissionSuccessor(db, id).run();
        put.run(JSON.stringify({ fxAdmissionCoverageGeneration: id }), at);
        await recordFxAdmissionCoverage(db, [asset], at, id);
        return (await buildPricingOperatorConditions(db, { caches: {}, nowSec: at }))
          .find((condition) => condition.id === "reference-admission-outage:BRL");
      };
      for (let i = 0; i <= 8; i++) {
        expect(await publish(i, String(i))).toMatchObject({ active: i === 8, unknown: false });
      }
      put.run(JSON.stringify({ fxAdmissionCoverageGeneration: "9a" }), start + 8_100);
      expect(await publish(9, "9b")).toMatchObject({ active: false });
      expect(await publish(10, "10", true)).toMatchObject({ active: false, unknown: false });
      put.run(JSON.stringify({ fxAdmissionCoverageGeneration: "other" }), start + 9_000);
      expect((await buildPricingOperatorConditions(db, { caches: {}, nowSec: start + 9_000 }))
        .find((condition) => condition.id === "reference-admission-outage:BRL")).toMatchObject({ unknown: true });
      expect(await publish(11, "11", false, 60)).toMatchObject({ active: false, unknown: true });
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

  it("stays quiet for a healthy FX cache and completed daily lanes", async () => {
    const conditions = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: { publishedAt: NOW - 60, mode: "live", sourceStatus: "fresh", consecutiveFallbackRuns: 0 },
      [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: SLOT_START + 60 },
    });
    expect(conditions.every((condition) => !condition.active)).toBe(true);
    expect(conditions.map((condition) => condition.id)).toEqual(expect.arrayContaining([
      "source-stale",
      "cached-fallback",
      "sync-usds-status-slot",
    ]));
    expect(pricingOperatorRuleIds(conditions)).toEqual([]);
  });

  it("raises the FX source and cached-fallback conditions with the producer detail", async () => {
    const conditions = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: {
        publishedAt: NOW - 60,
        mode: "cached-fallback",
        sourceStatus: "stale",
        consecutiveFallbackRuns: 3,
        warning: "peggedEUR business-daily reference is 2 publishes behind (latest 2026-08-18, expected 2026-08-21)",
      },
    });
    const fx = conditions.filter((condition) => condition.section === "fx-rates" && condition.active);
    expect(fx).toEqual([
      expect.objectContaining({
        id: "source-stale",
        active: true,
        label: expect.stringContaining("peggedEUR business-daily reference is 2 publishes behind"),
      }),
      expect.objectContaining({
        id: "cached-fallback",
        active: true,
        label: expect.stringContaining("3 consecutive runs"),
      }),
    ]);
    expect(pricingOperatorRuleIds(conditions)).toEqual(
      expect.arrayContaining(["fx-source-stale", "fx-cached-fallback"]),
    );
  });

  it("only alerts a stale source, not a degraded one", async () => {
    const conditions = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: {
        publishedAt: NOW - 60,
        mode: "live",
        sourceStatus: "degraded",
        consecutiveFallbackRuns: 0,
        warning: "peggedCHF intraday reference is 8h old",
      },
    });
    expect(conditions.filter((condition) => condition.section === "fx-rates" && condition.active)).toEqual([]);
  });

  it("raises a daily lane that has not published since its slot, after the grace period", async () => {
    const missed = await conditionsFor({
      [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: SLOT_START - 86_400 + 60 },
    });
    const usds = missed.find((condition) => condition.id === "sync-usds-status-slot");
    expect(usds).toMatchObject({ section: "daily-lane", active: true, unknown: false });
    expect(usds?.label).toContain("sync-usds-status");
    expect(pricingOperatorRuleIds(missed)).toContain("daily-lane-completion");

    const early = await buildPricingOperatorConditions(pricingDb(), {
      caches: { [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: SLOT_START - 86_400 + 60 } },
      nowSec: SLOT_START + getCronJobMeta("sync-usds-status")!.operatorCompletionGraceSec!,
    });
    expect(early.find((condition) => condition.id === "sync-usds-status-slot")?.active).toBe(false);
  });

  it("does not page for a missing publication clock", async () => {
    const conditions = await conditionsFor({
      [CACHE_FRESHNESS_LANES.usdsStatus.cacheKey]: { publishedAt: null },
    });
    expect(conditions.find((condition) => condition.id === "sync-usds-status-slot")).toMatchObject({
      active: false,
      unknown: true,
    });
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
    const conditions = await conditionsFor({
      [CACHE_FRESHNESS_LANES.fxRates.cacheKey]: { publishedAt: null },
    });
    expect(conditions.filter((condition) => condition.section === "fx-rates")).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "source-stale", active: false, unknown: true }),
      expect.objectContaining({ id: "cached-fallback", active: false, unknown: true }),
    ]));
    expect(pricingOperatorRuleIds(conditions)).toEqual([]);
  });

  it("watches GOLD/SILVER, skips zero-coin FX, flags 2-cycle tier-1 circuits, and scans reviews", async () => {
    const wd = Date.UTC(2026, 10, 18, 14) / 1000;
    const conds = await buildPricingOperatorConditions(mockD1([
      { match: "FROM cache WHERE key IN", rows: [{ key: "circuit:kraken-prices", value: JSON.stringify({ state: "open", consecutiveFailures: 4, lastFailureAt: wd - 60, lastSuccessAt: null, openedAt: wd - 1900 }), updated_at: wd - 60 }] },
      { match: "FROM cache AS coverage", rows: [] },
    ]), { caches: {}, nowSec: wd });
    const ids = conds.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["reference-admission-outage:GOLD", "reference-admission-outage:SILVER"]));
    expect(ids).not.toContain("reference-admission-outage:CZK");
    expect(pricingOperatorRuleIds(conds)).toContain("tier1-pricing-circuit-open");
    expect(pricingOperatorRuleIds(await buildPricingOperatorConditions(pricingDb(), { caches: {}, nowSec: Date.UTC(2027, 0, 7, 12) / 1000 }))).toContain("pricing-review-expiry");
  });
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
  }) {
    return {
      started_at: 1_700_000_000,
      published_ranking_count: counts.rankings,
      published_tracked_count: counts.tracked ?? 200,
      published_opportunity_count: counts.opportunity ?? 40,
      quality_reasons: counts.reasons ? JSON.stringify(counts.reasons) : null,
      metadata_valid: counts.metadataValid ?? 1,
    };
  }

  it("activates yield coverage only after two consecutive generations below the pre-event baseline", async () => {
    const options = {
      yieldRuns: [yieldRow({ rankings: 86 }), yieldRow({ rankings: 100 })],
    };
    const { db } = fakeDb(options);
    const first = await loadYieldDataCoverageWatch(db, 1_700_000_000);
    expect(first.conditions.find((condition) => condition.id === "yield-data-coverage")).toMatchObject({
      active: false,
    });

    options.yieldRuns = [yieldRow({ rankings: 80 }), yieldRow({ rankings: 86 })];
    const second = await loadYieldDataCoverageWatch(db, 1_700_000_900);
    const coverage = second.conditions.find((condition) => condition.id === "yield-data-coverage");
    expect(coverage).toMatchObject({ active: true });
    expect(coverage?.label).toContain("rankings 80 vs 100");
    expect(coverage?.label).toContain("budget 90%");

    options.yieldRuns = [yieldRow({ rankings: 95 }), yieldRow({ rankings: 80 })];
    const recovered = await loadYieldDataCoverageWatch(db, 1_700_001_800);
    expect(recovered.conditions.find((condition) => condition.id === "yield-data-coverage")).toMatchObject({
      active: false,
    });
  });

  it("keeps a confirmed coverage loss active until the level recovers", async () => {
    const state = {
      version: 1,
      series: { rankings: { baseline: 100, active: true } },
    };
    const { db } = fakeDb({
      cache: {
        "operator-watch:yield-data-coverage:v1": { value: JSON.stringify(state), updated_at: 1_700_000_000 },
      },
      yieldRuns: [yieldRow({ rankings: 70 }), yieldRow({ rankings: 72 })],
    });
    const result = await loadYieldDataCoverageWatch(db, 1_700_000_900);
    expect(result.conditions.find((condition) => condition.id === "yield-data-coverage")).toMatchObject({
      active: true,
    });
  });

  it("reports unknown when a yield coverage count cannot be read", async () => {
    const { db } = fakeDb({
      yieldRuns: [yieldRow({ rankings: null }), yieldRow({ rankings: 100 })],
    });
    const result = await loadYieldDataCoverageWatch(db, 1_700_000_000);
    expect(result.conditions.find((condition) => condition.id === "yield-data-coverage")).toMatchObject({
      active: false,
      unknown: true,
    });
  });

  it("names a degraded supplemental family from the latest successful yield publication", async () => {
    const { db } = fakeDb({
      yieldRuns: [
        yieldRow({ rankings: 90, reasons: ["yield-supplemental:family-degraded:morpho:family-count-drop"] }),
        yieldRow({ rankings: 90 }),
      ],
    });
    const result = await loadYieldDataCoverageWatch(db, 1_700_000_000);
    const family = result.conditions.find((condition) => condition.id === "yield-supplemental-family-degraded");
    expect(family).toMatchObject({ active: true });
    expect(family?.label).toContain("morpho:family-count-drop");
  });

  it("reports unknown when the yield history read fails", async () => {
    const { db } = fakeDb({ failQuery: "'sync-yield-data'" });
    const result = await loadDexYieldWatchConditions(db, 1_700_000_000);
    expect(result.conditions.find((condition) => condition.id === "yield-data-coverage")?.unknown).toBe(true);
    expect(result.conditions.find((condition) => condition.id === "yield-supplemental-family-degraded")?.unknown)
      .toBe(true);
    // A sibling detector whose own read succeeded keeps its own evidence.
    expect(result.conditions.find((condition) => condition.id === "measured-execution-chain-coverage"))
      .toMatchObject({ active: false, unknown: true });
  });

  it("reports the supplemental family unknown when no successful yield generation exists", async () => {
    const { db } = fakeDb({ yieldRuns: [] });
    const result = await loadYieldDataCoverageWatch(db, 1_700_000_000);
    expect(result.conditions.find((condition) => condition.id === "yield-supplemental-family-degraded"))
      .toMatchObject({ active: false, unknown: true });
  });

  it("reports the supplemental family unknown when the latest metadata is unreadable", async () => {
    const { db } = fakeDb({
      yieldRuns: [{ ...yieldRow({ rankings: 90 }), metadata_valid: 0 }],
    });
    const result = await loadYieldDataCoverageWatch(db, 1_700_000_000);
    expect(result.conditions.find((condition) => condition.id === "yield-supplemental-family-degraded"))
      .toMatchObject({ active: false, unknown: true });
  });

  it("flags a chain with score-eligible targets and no measured quote across two generations", async () => {
    const chains = { base: { scoreEligibleTargets: 4, measured: 0, failed: 4, deferred: 0 } };
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 2, chains_json: JSON.stringify(chains) },
        { started_at: 1, chains_json: JSON.stringify(chains) },
      ],
    });
    const result = await loadMeasuredExecutionChainWatch(db);
    const condition = result.conditions[0];
    expect(condition).toMatchObject({ active: true });
    expect(condition.label).toContain("base 0/4");
  });

  it("does not flag a chain that measured in either generation", async () => {
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 2, chains_json: JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 0, failed: 4, deferred: 0 } }) },
        { started_at: 1, chains_json: JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 2, failed: 2, deferred: 0 } }) },
      ],
    });
    expect(await firstMeasured(db)).toMatchObject({ active: false });
  });

  it("does not flag chains whose targets were budget-deferred at production scale", async () => {
    const deferredChains = Object.fromEntries(
      ["base", "ethereum", "arbitrum", "polygon", "bsc", "optimism"].map((chain) => [
        chain,
        { scoreEligibleTargets: 60, measured: 0, failed: 0, deferred: 60 },
      ]),
    );
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 2, lane: "active", chains_json: JSON.stringify(deferredChains) },
        { started_at: 1, lane: "active", chains_json: JSON.stringify(deferredChains) },
      ],
    });
    const result = await loadMeasuredExecutionChainWatch(db);
    expect(result.conditions[0]).toMatchObject({ active: false });
    expect(result.conditions[0].unknown).toBeUndefined();
  });

  it("does not flag a chain whose zero is partly explained by budget deferrals", async () => {
    const chains = { base: { scoreEligibleTargets: 10, measured: 0, failed: 2, deferred: 8 } };
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 2, lane: "active", chains_json: JSON.stringify(chains) },
        { started_at: 1, lane: "active", chains_json: JSON.stringify(chains) },
      ],
    });
    expect(await firstMeasured(db)).toMatchObject({ active: false });
  });

  it("reports unknown when chain evidence is missing from a generation", async () => {
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 2, chains_json: null },
        { started_at: 1, chains_json: JSON.stringify({ base: { scoreEligibleTargets: 4, measured: 2, failed: 2, deferred: 0 } }) },
      ],
    });
    expect(await firstMeasured(db)).toMatchObject({ active: false, unknown: true });
  });

  it("reports unknown when a generation carries no chain evidence", async () => {
    const { db } = fakeDb({
      measuredRuns: [
        { started_at: 2, chains_json: "{}" },
        { started_at: 1, chains_json: "{}" },
      ],
    });
    expect(await firstMeasured(db)).toMatchObject({ active: false, unknown: true });
  });

  it("reports unknown until two active generations exist", async () => {
    const chains = { base: { scoreEligibleTargets: 4, measured: 2, failed: 2, deferred: 0 } };
    const { db } = fakeDb({
      measuredRuns: [{ started_at: 1, lane: "active", chains_json: JSON.stringify(chains) }],
    });
    expect(await firstMeasured(db)).toMatchObject({ active: false, unknown: true });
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
