import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { hydrateBlacklistEvents } from "../../lib/dews/source-state/hydration";
import { collectBlacklistActivity } from "../daily-digest/collectors-market";

const fixtures = createLatestSchemaFixtureTracker();
const NOW = 1_800_000_000;
afterEach(fixtures.closeAll);

describe("public blacklist analytics eligibility", () => {
  it("excludes two suppressed EURC zero rows from DEWS and digest candidacy, retaining NULL rows", async () => {
    const { sqlite, db } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number, timestamp, amount_usd_at_event, suppression_reason, explorer_tx_url, explorer_address_url)
      VALUES (?, 'EURC', 'ethereum', 'Ethereum', 'blacklist', '0x1', ?, 1, ?, 0, ?, '', '')`);
    insert.run("suppressed-1", "0xtx1", NOW - 10, "circle_mirror_zero_balance");
    insert.run("suppressed-2", "0xtx2", NOW - 20, "circle_mirror_zero_balance");
    const registerSourceFailure = vi.fn();
    const hydrate = () => hydrateBlacklistEvents({ db, nowSec: NOW,
      registerSourceFailure, registerMalformedPersistedInput: vi.fn() });
    const collect = () => collectBlacklistActivity({ db, nowSec: NOW, todayTs: NOW, yesterdayTs: NOW - 86400,
      trackedStablecoinAssets: [], trackedStablecoinIds: new Set(), coreAggregateStablecoinAssets: [],
      coreAggregateStablecoinIds: new Set(), stablecoinAssetById: new Map(), mcapById: new Map(),
      currentPegObservationById: new Map(), stablecoinsCacheIsFresh: true });
    const scans = CONTRACT_CONFIGS.filter((c) => c.stablecoinId === "eurc-circle");
    const stamp = sqlite.prepare("INSERT INTO blacklist_sync_state (config_key,last_succeeded_at) VALUES (?,?)");
    for (const [i, c] of scans.entries()) stamp.run(c.configKey, NOW - i);
    expect((await hydrate()).scanAgeSecById.get("eurc-circle")).toBe(scans.length - 1);
    sqlite.prepare("UPDATE blacklist_sync_state SET last_succeeded_at=0 WHERE config_key=?").run(scans[0].configKey);
    expect((await hydrate()).scanAgeSecById.get("eurc-circle")).toBeNull();
    expect.soft(await hydrate()).toMatchObject({ blacklistCounts: new Map(), blacklistSourceOk: true, rowsRead: 0 });
    expect.soft(await collect()).toEqual({
      value: { eventCount: 0, totalAmountUsd: 0, unpricedEventCount: 0, editorialEligible: false, topEvents: [] },
      degradedReasons: [],
    });
    expect(registerSourceFailure).not.toHaveBeenCalled();

    insert.run("public-1", "0xtx3", NOW - 30, null);
    insert.run("public-2", "0xtx4", NOW - 40, null);
    expect(await hydrate()).toMatchObject({
      blacklistCounts: new Map([["eurc-circle", { count24h: 2, count7d: 2 }]]),
      blacklistSourceOk: true,
      rowsRead: 2,
    });
    expect(await collect()).toMatchObject({
      value: { eventCount: 2, totalAmountUsd: 0, unpricedEventCount: 0, editorialEligible: true },
      degradedReasons: [],
    });
  });

  it("resolves a config-less event by its chain and contract address, not its symbol", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number, timestamp, amount_usd_at_event,
       suppression_reason, explorer_tx_url, explorer_address_url, contract_address)
      VALUES (?, 'USDC.E', 'ethereum', 'Ethereum', 'blacklist', '0x1', ?, 1, ?, 0, NULL, '', '', ?)`)
      .run("contract-address-1", "0xtx1", NOW - 30, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    const registerSourceFailure = vi.fn();
    const hydrated = await hydrateBlacklistEvents({ db, nowSec: NOW,
      registerSourceFailure, registerMalformedPersistedInput: vi.fn() });
    // "USDC.E" is not a tracked symbol, so only the contract-address lookup can name the asset.
    expect(hydrated).toMatchObject({
      blacklistCounts: new Map([["usdc-circle", { count24h: 1, count7d: 1 }]]),
      blacklistSourceOk: true,
      rowsRead: 1,
    });
    expect(registerSourceFailure).not.toHaveBeenCalled();
  });
});
