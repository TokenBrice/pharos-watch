import type { BlacklistResponse } from "@shared/types/blacklist";
import { queryRows } from "./p4-route-response.test-support";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mockD1, findD1HistoryEntry } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { makeBlacklistRow } from "../../test-helpers/__shared/fixtures";
import { CONTRACT_CONFIGS } from "../../lib/blacklist-contracts";
import { includeActiveTrackedIds } from "../../lib/exclude-frozen";
import { handleBlacklist } from "../blacklist";

const ACTIVE_KEYS = includeActiveTrackedIds(CONTRACT_CONFIGS, (c) => c.stablecoinId).map((c) => c.configKey);
const syncStateRows = (ts: number) => ACTIVE_KEYS.map((config_key) => ({ config_key, last_block: 1, cursor_value: 1, attempt_generation: 1, last_succeeded_at: ts }));

const fixtures = createLatestSchemaFixtureTracker();
function insertEvent(sqlite: ReturnType<typeof fixtures.open>["sqlite"], row: ReturnType<typeof makeBlacklistRow>) {
  const columns = Object.keys(row);
  sqlite.prepare(`INSERT INTO blacklist_events (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

afterEach(() => {
  vi.useRealTimers();
  fixtures.closeAll();
});

function blacklistUrl(query = "") {
  return new URL(`https://x/api/blacklist${query}`);
}

function blacklistDb(rows: Record<string, unknown>[] = []) {
  return mockD1([{ match: "blacklist_events", rows }]);
}

describe("handleBlacklist", () => {
  const row = makeBlacklistRow();

  it("handles defaults, includeTotal, methodology derivation, camelCase mapping, empty pages, and parameter validation", async () => {
    const db1 = blacklistDb([row]), b1 = await readJsonResponse<BlacklistResponse>(await handleBlacklist(db1, blacklistUrl()), 200);
    expect([b1.events.length, b1.total, b1.totalExact, db1.getHistory().some((e) => e.sql.includes("COUNT(*)"))]).toEqual([1, 1, false, false]);
    expect(b1.methodology).toMatchObject({ version: expect.any(String), versionLabel: expect.any(String), changelogPath: expect.any(String) });
    for (const f of ["chainId", "chainName", "eventType", "txHash", "blockNumber", "amountNative", "amountUsdAtEvent", "amountSource", "amountStatus", "contractAddress", "configKey", "explorerTxUrl", "explorerAddressUrl", "methodologyVersion"]) expect(b1.events[0]).toHaveProperty(f);
    for (const f of ["chain_id", "event_type", "methodology_version"]) expect(b1.events[0]).not.toHaveProperty(f);

    const dbTot = mockD1([queryRows("COUNT", [{ total: 42 }]), queryRows("blacklist_events", [row])]);
    const bTot = (await (await handleBlacklist(dbTot, blacklistUrl("?includeTotal=true"))).json()) as BlacklistResponse;
    expect([bTot.total, bTot.totalExact, dbTot.getHistory().some((e) => e.sql.includes("GROUP BY"))]).toEqual([42, true, true]);

    const bMeth = (await (await handleBlacklist(blacklistDb([makeBlacklistRow({ timestamp: 1771000000, methodology_version: "2.0" }), makeBlacklistRow({ id: "newer-methodology", stablecoin: "USDT", timestamp: 1772000000, methodology_version: "3.0" })]), blacklistUrl("?sortBy=stablecoin&sortDirection=asc"))).json()) as BlacklistResponse;
    expect([bMeth.methodology!.version, bMeth.methodology!.isCurrent]).toEqual(["3.0", false]);

    expect(await readJsonResponse<BlacklistResponse>(await handleBlacklist(blacklistDb(), blacklistUrl()), 200)).toMatchObject({ events: [], total: 0 });

    for (const q of [`q=${"a".repeat(129)}`, "stablecoin=<script>", "chain=InvalidChain", "chainId=unknown-chain", "chainId=fantom", "chain=Tron&chainId=ethereum", "eventType=hack", "sortBy=amount", "sortDirection=sideways", "offset=25001"]) {
      expect((await handleBlacklist(mockD1([]), blacklistUrl(`?${q}`))).status, q).toBe(400);
    }
    const limRes = await handleBlacklist(mockD1([]), blacklistUrl("?limit=999999"));
    expect([limRes.status, await limRes.json()]).toEqual([400, { error: "Invalid limit: must be between 0 and 1000" }]);

    for (const s of ["usdg", "rlusd", "u", "usdtb", "a7a5", "fdusd", "brz", "ausd", "euri", "usdq", "usdo", "usdx", "aid", "tgbp", "eurc", "buidl"]) {
      expect((await handleBlacklist(blacklistDb(), blacklistUrl(`?stablecoin=${s}`))).status, s).toBe(200);
    }
    for (const [q, bound, raw] of [["?stablecoin=usdt", "USDT", "usdt"], ["?chainId=Ethereum", "ethereum", "Ethereum"], ["?eventType=destroy", "destroy", null], ["?limit=0", 1001, null], ["?offset=25000", 25_000, null]] as const) {
      const db = blacklistDb(), res = await handleBlacklist(db, blacklistUrl(q)), binds = findD1HistoryEntry(db, "FROM blacklist_events")?.binds ?? [];
      expect([res.status, binds.includes(bound), raw == null ? false : binds.includes(raw)], q).toEqual([200, true, false]);
    }
  });

  it.each(["a".repeat(48), "a".repeat(49), "a".repeat(128), "%", "_", "\\", "\u8cc7\u7523"])(
    "matches literal address substrings up to the q length cap for %j", async (q) => {
      const { sqlite, db } = fixtures.open();
      const rows = [`before-${q.toUpperCase()}-after`, `before-${q}-after`, `before-${q.slice(0, -1)}-after`]
        .map((address, index) => makeBlacklistRow({
          id: `literal-${index}`, address, tx_hash: `tx-${index}`, timestamp: 1_700_000_000 + index,
        }));
      for (const row of rows) insertEvent(sqlite, row);
      const url = blacklistUrl("?includeTotal=true");
      url.searchParams.set("q", ` ${q.toUpperCase()} `);
      const body = await readJsonResponse<BlacklistResponse>(
        await handleBlacklist(db, url), 200,
      );
      expect(body.events.map((event) => event.id)).toEqual(["literal-1", "literal-0"]);
      expect(body.total).toBe(2);
      expect(body.totalExact).toBe(true);

      url.searchParams.set("q", `${q.slice(0, -1)}!`);
      const missing = await readJsonResponse<BlacklistResponse>(await handleBlacklist(db, url), 200);
      expect(missing.events).toEqual([]);
      expect(missing.total).toBe(0);
    },
  );

  it("matches checksum-valid Tron Base58", async () => {
    const { sqlite, db } = fixtures.open();
    const address = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
    insertEvent(sqlite, makeBlacklistRow({ address, chain_id: "tron" }));
    const url = blacklistUrl(`?includeTotal=true&q=${address}`);
    expect(await readJsonResponse(await handleBlacklist(db, url), 200)).toMatchObject({ total: 1 });
    url.searchParams.set("q", address.replace("Hq", "HQ"));
    expect((await handleBlacklist(db, url)).status).toBe(400);
  });

  it("dates freshness from roster-wide oldest success across fresh, partial-shard, missed-slot, and empty pages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const now = Math.floor(Date.now() / 1000), eventTs = now - 14 * 86400;
    const freshRes = await handleBlacklist(mockD1([
      queryRows("blacklist_events", [makeBlacklistRow({ timestamp: eventTs })]),
      { match: "blacklist_sync_state", rows: syncStateRows(now - 30) },
    ]), blacklistUrl());
    expect([freshRes.headers.get("X-Data-Age"), freshRes.headers.get("X-Data-Updated-At"), ((await freshRes.json()) as BlacklistResponse).methodology!.asOf])
      .toEqual(["30", String(now - 30), eventTs]);

    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO cron_runs (job,started_at,duration_ms,status,metadata) VALUES ('sync-blacklist',?,100,'ok',?)")
      .run(now - 30, JSON.stringify({ outputPublishedAt: now - 30 }));
    const put = sqlite.prepare("INSERT OR REPLACE INTO blacklist_sync_state (config_key,last_succeeded_at) VALUES (?,?)");
    for (const [lag, partial] of [[3 * 86400, true], [4 * 86400, false]] as const) {
      for (const [i, k] of ACTIVE_KEYS.entries()) put.run(k, !partial || i === 0 ? now - lag : now - 30);
      const res = await handleBlacklist(db, blacklistUrl());
      expect([res.headers.get("X-Data-Updated-At"), res.headers.get("X-Data-Age"), res.headers.get("Cache-Control")]).toEqual([String(now - lag), String(lag), "no-store"]);
    }
    for (const k of ACTIVE_KEYS) put.run(k, now - 600);
    const emptyRes = await handleBlacklist(db, blacklistUrl("?stablecoin=AID&eventType=destroy"));
    const emptyBody = await emptyRes.json() as BlacklistResponse;
    expect([emptyBody.events, emptyRes.headers.get("X-Data-Updated-At"), emptyBody.methodology?.asOf, emptyBody.coverage]).toEqual([[], String(now - 600), now - 600, { onboardingConfigCount: 0 }]);

    for (const [i, k] of ACTIVE_KEYS.entries()) put.run(k, i < 2 ? null : now - 120);
    const onboardRes = await handleBlacklist(db, blacklistUrl());
    expect([onboardRes.headers.get("X-Data-Updated-At"), onboardRes.headers.get("X-Data-Age"), ((await onboardRes.json()) as BlacklistResponse).coverage]).toEqual([String(now - 120), "120", { onboardingConfigCount: 2 }]);
    for (const k of ACTIVE_KEYS) put.run(k, null);
    const allObRes = await handleBlacklist(db, blacklistUrl());
    expect([allObRes.headers.get("X-Data-Age"), allObRes.headers.get("Cache-Control"), ((await allObRes.json()) as BlacklistResponse).coverage]).toEqual(["unavailable", "no-store", { onboardingConfigCount: ACTIVE_KEYS.length }]);

    vi.useFakeTimers();
    let stateReads = 0;
    const overloadedDb = mockD1([queryRows("blacklist_events", [makeBlacklistRow({ timestamp: eventTs })])]);
    const origPrep = overloadedDb.prepare.bind(overloadedDb);
    overloadedDb.prepare = (sql: string) => sql.includes("blacklist_sync_state")
      ? ({ all: async () => { stateReads++; throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window"); } } as unknown as D1PreparedStatement)
      : origPrep(sql);
    const failRes = await handleBlacklist(overloadedDb, blacklistUrl());
    expect([stateReads, failRes.status, failRes.headers.get("Cache-Control"), failRes.headers.get("X-Data-Age")])
      .toEqual([1, 200, "no-store", "unavailable"]);
    vi.useRealTimers();
  });

  it("continues the selected sort order without repeats or omissions", async () => {
    const { db, sqlite } = fixtures.open();
    for (const [id, stablecoin, timestamp] of [
      ["b", "USDC", 200], ["a", "USDC", 200], ["older", "USDC", 100], ["usdt", "USDT", 300],
    ] as const) {
      insertEvent(sqlite, makeBlacklistRow({ id, stablecoin, timestamp, tx_hash: id }));
    }
    const url = blacklistUrl("?limit=1&sortBy=stablecoin&sortDirection=asc");
    const ids: string[] = [];
    for (let page = 0; page < 4; page++) {
      const body = await readJsonResponse<BlacklistResponse>(await handleBlacklist(db, url), 200);
      expect(body.events).toHaveLength(1);
      ids.push(body.events[0]!.id);
      if (page < 3) expect(body.nextCursor).toEqual(expect.any(String));
      else expect(body.nextCursor).toBeNull();
      url.searchParams.set("cursor", body.nextCursor ?? "");
    }
    expect(ids).toEqual(["b", "a", "older", "usdt"]);
  });

  it("continues the default date sort across timestamp and id ties", async () => {
    const { db, sqlite } = fixtures.open();
    for (const [id, timestamp] of [["b", 200], ["a", 200], ["older", 100]] as const) {
      insertEvent(sqlite, makeBlacklistRow({ id, timestamp, tx_hash: id }));
    }
    const url = blacklistUrl("?limit=1");
    for (const [page, id] of ["b", "a", "older"].entries()) {
      const body = await readJsonResponse<BlacklistResponse>(await handleBlacklist(db, url), 200);
      expect(body.events.map((event) => event.id)).toEqual([id]);
      if (page < 2) expect(body.nextCursor).toEqual(expect.any(String));
      else expect(body.nextCursor).toBeNull();
      url.searchParams.set("cursor", body.nextCursor ?? "");
    }
  });
});
