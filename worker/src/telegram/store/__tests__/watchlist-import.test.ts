import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { emptyWatchlistDirectState } from "../../mini-app/watchlist-state";
import type { WatchlistDirectState } from "../types";
import { applyWatchlistDirectPatch, loadWatchlistPortableState } from "../watchlist-import";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isSubscribableCoin } from "../../common/eligibility";

const NOW = 1_783_680_000;


const fixtures = createLatestSchemaFixtureTracker();
afterEach(fixtures.closeAll);

function direct(stablecoinId: string, alertDews: boolean): WatchlistDirectState {
  return {
    stablecoinId,
    alertDews,
    alertDepeg: true,
    alertSafety: alertDews,
    alertLaunch: alertDews,
    alertReserve: !alertDews,
    alertFreeze: alertDews,
    overrideDews: true,
    overrideDepeg: true,
    overrideSafety: true,
    overrideLaunch: true,
    overrideReserve: true,
    overrideFreeze: true,
    dewsMinBand: alertDews ? "WARNING" : null,
    safetyMode: "downgrade-only",
    depegWorseningBpsStep: 250,
  };
}

function seed(sqlite: DatabaseSync) {
  const activeSnoozeUntilTs = NOW + 100_000;
  sqlite.prepare(`
    INSERT INTO telegram_subscribers (
      chat_id, username, created_at, last_active_at, preference_generation,
      quiet_hours_enabled, quiet_hours_start_utc, quiet_hours_end_utc,
      alert_snooze_until_ts
    ) VALUES ('chat', 'alice', ?, ?, ?, 1, 22, 6, ?)
  `).run(NOW, NOW, 5, NOW + 200_000);
  sqlite.prepare(`
    INSERT INTO telegram_subscriptions (
      chat_id, stablecoin_id, alert_dews, alert_depeg,
      alert_dews_override, alert_depeg_override,
      dews_min_band, depeg_worsening_bps_step, alert_snooze_until_ts
    ) VALUES
      ('chat', 'usdc-circle', 1, 1, 1, 1, 'ALERT', 100, ?),
      ('chat', 'dai-makerdao', 1, 0, 1, 1, 'WARNING', NULL, ?),
      ('chat', 'usdt-tether', 0, 0, 0, 0, NULL, NULL, ?),
      ('chat', 'frax-frax', 0, 0, 0, 0, NULL, NULL, ?)
  `).run(activeSnoozeUntilTs, activeSnoozeUntilTs, NOW - 1, activeSnoozeUntilTs);
  sqlite.prepare(`
    INSERT INTO telegram_preset_subscriptions (
      chat_id, preset_id, alert_dews, alert_depeg, alert_safety,
      depeg_worsening_bps_step, created_at, updated_at
    ) VALUES
      ('chat', 'usd-top25', 1, 0, 0, NULL, ?, ?),
      ('chat', 'eur-top10', 1, 1, 0, 250, ?, ?)
  `).run(NOW, NOW, NOW, NOW);
}

function readState(sqlite: DatabaseSync) {
  return [
    sqlite.prepare("SELECT * FROM telegram_subscribers").all(),
    sqlite.prepare("SELECT * FROM telegram_subscriptions ORDER BY stablecoin_id").all(),
    sqlite.prepare("SELECT * FROM telegram_preset_subscriptions ORDER BY preset_id").all(),
  ];
}

describe("generation-fenced watchlist direct patch", () => {
  it("distinguishes an absent subscriber from a retained empty generation-zero subscriber", async () => {
    const { sqlite, db } = fixtures.open();
    const absent = await loadWatchlistPortableState(db, "chat", "catalog-test", true);
    expect(absent).toEqual({
      state: { registryVersion: "catalog-test", direct: [], presets: [] },
      preferenceGeneration: null,
      directSnoozes: new Map(),
    });
    sqlite.prepare(`
        INSERT INTO telegram_subscribers (chat_id, created_at, last_active_at, preference_generation)
        VALUES ('chat', ?, ?, 0)
      `).run(NOW, NOW);
    expect(await loadWatchlistPortableState(db, "chat", "catalog-test", true))
      .toEqual({ ...absent, preferenceGeneration: 0 });
  });

  it("completes a 20-coin direct bulk patch atomically without changing preset intent", async () => {
    const { sqlite, db } = fixtures.open();
    const ids = [...TRACKED_META_BY_ID.keys()].filter(isSubscribableCoin).slice(0, 20);
    expect(ids).toHaveLength(20);
    sqlite.prepare(`
        INSERT INTO telegram_subscribers (chat_id, username, created_at, last_active_at, preference_generation)
        VALUES ('bulk-chat', 'alice', ?, ?, 9)
      `).run(NOW, NOW);
    sqlite.prepare(`
        INSERT INTO telegram_preset_subscriptions (
          chat_id, preset_id, alert_dews, alert_depeg, alert_safety, created_at, updated_at
        ) VALUES ('bulk-chat', 'usd-top25', 1, 1, 0, ?, ?)
      `).run(NOW, NOW);
    const outcome = await applyWatchlistDirectPatch(db, {
      chatId: "bulk-chat",
      expectedPreferenceGeneration: 9,
      generationLease: 4_100_000_000_000_020,
      directEntriesToUpsert: ids.map((stablecoinId) => direct(stablecoinId, true)),
      directRemoveIds: [],
    });
    expect(outcome).toBe("applied");
    expect(sqlite.prepare("SELECT preference_generation FROM telegram_subscribers WHERE chat_id = 'bulk-chat'").get()).toEqual({ preference_generation: 10 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions WHERE chat_id = 'bulk-chat'").get()).toEqual({ count: 20 });
    expect(sqlite.prepare("SELECT alert_dews, alert_depeg FROM telegram_preset_subscriptions WHERE chat_id = 'bulk-chat'").get()).toEqual({ alert_dews: 1, alert_depeg: 1 });
    await expect(applyWatchlistDirectPatch(db, {
      chatId: "bulk-chat",
      expectedPreferenceGeneration: 9,
      generationLease: 4_100_000_000_000_021,
      directEntriesToUpsert: [],
      directRemoveIds: ids,
    })).resolves.toBe("stale");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions WHERE chat_id = 'bulk-chat'").get()).toEqual({ count: 20 });
  });

  it("creates a first-time Mini App subscriber inside the guarded batch", async () => {
    const { sqlite, db } = fixtures.open();
    const desired = [direct("usdc-circle", true)];
    const outcome = await applyWatchlistDirectPatch(db, {
      chatId: "mini-app-chat",
      ensureSubscriber: { username: "alice" },
      expectedPreferenceGeneration: 0,
      generationLease: 4_100_000_000_000_010,
      directEntriesToUpsert: desired,
      directRemoveIds: [],
    });
    expect(outcome).toBe("applied");
    expect(sqlite.prepare("SELECT preference_generation FROM telegram_subscribers WHERE chat_id = 'mini-app-chat'").get()).toEqual({ preference_generation: 1 });
    expect(sqlite.prepare("SELECT stablecoin_id FROM telegram_subscriptions WHERE chat_id = 'mini-app-chat'").get()).toEqual({ stablecoin_id: "usdc-circle" });
  });

  it.each(["stale", "rollback", "unknown coin"])("preserves direct and preset state on %s", async (mode) => {
    const { sqlite, db } = fixtures.open();
    seed(sqlite);
    const before = readState(sqlite);
    if (mode === "rollback") sqlite.exec(`
      CREATE TRIGGER fail_generation_restore BEFORE UPDATE OF preference_generation ON telegram_subscribers
      WHEN NEW.preference_generation = 6
      BEGIN SELECT RAISE(ABORT, 'generation restore failed'); END;
    `);
    const patch = applyWatchlistDirectPatch(db, {
      chatId: "chat",
      expectedPreferenceGeneration: mode === "stale" ? 4 : 5,
      generationLease: 4_100_000_000_000_002,
      directEntriesToUpsert: [direct(mode === "unknown coin" ? "retired-stablecoin" : "usdc-circle", false)],
      directRemoveIds: ["dai-makerdao"],
    });
    if (mode === "stale") await expect(patch).resolves.toBe("stale");
    else await expect(patch).rejects.toThrow(mode === "rollback" ? "generation restore failed" : "failed validation");
    expect(readState(sqlite)).toEqual(before);
  });

  it("does not load expired snooze-only rows as watchlist intent", async () => {
    const { sqlite, db } = fixtures.open();
    seed(sqlite);
    sqlite.exec(`
        INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_freeze_override)
        VALUES ('chat', 'pyusd-paypal', 1);
        INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, safety_mode)
        VALUES ('chat', 'lusd-liquity', 'upgrade-only');
      `);
    const { state, preferenceGeneration, directSnoozes } = await loadWatchlistPortableState(db, "chat", "catalog-test");
    expect(preferenceGeneration).toBe(5);
    const empty = emptyWatchlistDirectState("");
    expect(state.direct).toEqual([
      { ...empty, stablecoinId: "dai-makerdao", alertDews: true, overrideDews: true, overrideDepeg: true, dewsMinBand: "WARNING" },
      { ...empty, stablecoinId: "lusd-liquity", safetyMode: "upgrade-only" },
      { ...empty, stablecoinId: "pyusd-paypal", overrideFreeze: true },
      { ...empty, stablecoinId: "usdc-circle", alertDews: true, alertDepeg: true, overrideDews: true, overrideDepeg: true, dewsMinBand: "ALERT", depegWorseningBpsStep: 100 },
    ]);
    expect(state.presets).toEqual([
      { presetId: "eur-top10", alertDews: true, alertDepeg: true, alertSafety: false, depegWorseningBpsStep: 250 },
      { presetId: "usd-top25", alertDews: true, alertDepeg: false, alertSafety: false, depegWorseningBpsStep: null },
    ]);
    expect([...directSnoozes]).toEqual([
      ["dai-makerdao", NOW + 100_000], ["frax-frax", NOW + 100_000],
      ["lusd-liquity", null], ["pyusd-paypal", null],
      ["usdc-circle", NOW + 100_000], ["usdt-tether", NOW - 1],
    ]);
  });
});
