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

  it("returns an inexact lower-bound total by default without running COUNT(*)", async () => {
    const db = blacklistDb([row]);
    const res = await handleBlacklist(db, blacklistUrl());
    const body = (await readJsonResponse(res, 200)) as BlacklistResponse;
    expect(body.events).toHaveLength(1);
    expect(body.total).toBe(1);
    expect(body.totalExact).toBe(false);
    expect(db.getHistory().some((entry) => entry.sql.includes("COUNT(*)"))).toBe(false);
  });

  it("runs the exact count only when includeTotal=true", async () => {
    const db = mockD1([
      queryRows("COUNT", [{ total: 42 }]),
      queryRows("blacklist_events", [row]),
    ]);
    const res = await handleBlacklist(db, blacklistUrl("?includeTotal=true"));
    const body = (await res.json()) as BlacklistResponse;
    expect(body.total).toBe(42);
    expect(body.totalExact).toBe(true);
    expect(db.getHistory().some((entry) => entry.sql.includes("GROUP BY"))).toBe(true);
  });

  it("includes methodology version metadata", async () => {
    const db = blacklistDb([row]);
    const res = await handleBlacklist(db, blacklistUrl());
    const body = (await res.json()) as BlacklistResponse;
    expect(body.methodology).toHaveProperty("version");
    expect(body.methodology).toHaveProperty("versionLabel");
    expect(body.methodology).toHaveProperty("changelogPath");
  });

  it("derives response methodology from the latest returned event independent of sort order", async () => {
    const historicalRow = makeBlacklistRow({
      timestamp: 1771000000,
      methodology_version: "2.0",
    });
    const newerRow = makeBlacklistRow({
      id: "newer-methodology",
      stablecoin: "USDT",
      timestamp: 1772000000,
      methodology_version: "3.0",
    });
    const db = blacklistDb([historicalRow, newerRow]);
    const res = await handleBlacklist(db, blacklistUrl("?sortBy=stablecoin&sortDirection=asc"));
    const body = (await res.json()) as BlacklistResponse;
    expect(body.methodology!.version).toBe("3.0");
    expect(body.methodology!.isCurrent).toBe(false);
  });

  it("maps snake_case DB columns to camelCase", async () => {
    const db = blacklistDb([row]);
    const res = await handleBlacklist(db, blacklistUrl());
    const body = (await res.json()) as BlacklistResponse;
    const event = body.events[0];
    for (const field of [
      "chainId", "chainName", "eventType", "txHash", "blockNumber",
      "amountNative", "amountUsdAtEvent", "amountSource", "amountStatus", "contractAddress",
      "configKey", "explorerTxUrl", "explorerAddressUrl", "methodologyVersion",
    ]) expect(event).toHaveProperty(field);
    for (const field of ["chain_id", "event_type", "methodology_version"]) expect(event).not.toHaveProperty(field);
  });

  it("returns 200 with empty results when no data", async () => {
    const emptyDb = blacklistDb();
    const res = await handleBlacklist(emptyDb, blacklistUrl());
    const body = (await readJsonResponse(res, 200)) as BlacklistResponse;
    expect(body.events).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  it("rejects oversized address searches before reading D1", async () => {
    expect((await handleBlacklist(mockD1([]), blacklistUrl(`?q=${"a".repeat(129)}`))).status).toBe(400);
  });

  it.each([
    ["rejects invalid stablecoin ID with 400", "stablecoin=<script>"],
    ["rejects invalid chain parameter with 400", "chain=InvalidChain"],
    ["rejects invalid chainId parameter with 400", "chainId=unknown-chain"],
    ["rejects known chainIds outside blacklist tracker coverage", "chainId=fantom"],
    ["rejects mismatched chain and chainId parameters", "chain=Tron&chainId=ethereum"],
    ["rejects invalid eventType with 400", "eventType=hack"],
    ["rejects invalid sortBy with 400", "sortBy=amount"],
    ["rejects invalid sortDirection with 400", "sortDirection=sideways"],
  ])("%s", async (_title, query) => {
    const res = await handleBlacklist(mockD1([]), blacklistUrl(`?${query}`));
    expect(res.status).toBe(400);
  });

  it("accepts first-wave stablecoin symbol filters", async () => {
    for (const symbol of ["usdg", "rlusd", "u", "usdtb", "a7a5", "fdusd", "brz", "ausd", "euri", "usdq", "usdo", "usdx", "aid", "tgbp", "eurc", "buidl"]) {
      const db = blacklistDb();
      const res = await handleBlacklist(db, blacklistUrl(`?stablecoin=${symbol}`));
      expect(res.status, symbol).toBe(200);
    }
  });

  it.each([
    ["normalizes stablecoin filters before binding", "?stablecoin=usdt", "USDT", "usdt"],
    ["accepts chainId filters and normalizes them before binding", "?chainId=Ethereum", "ethereum", "Ethereum"],
  ] as const)("%s", async (_name, query, bound, raw) => {
    const db = blacklistDb();

    const res = await handleBlacklist(db, blacklistUrl(query));
    const dataBinds = findD1HistoryEntry(db, "FROM blacklist_events")?.binds ?? [];
    expect(res.status).toBe(200);
    expect(dataBinds).toContain(bound);
    expect(dataBinds).not.toContain(raw);
  });


  it.each([
    ["accepts valid eventType filters before pagination", "destroy", "?eventType=destroy"],
    // Cursor-capable feeds request one look-ahead row to decide nextCursor.
    ["maps limit=0 to default limit 1000", 1001, "?limit=0"],
  ] as const)("%s", async (_title, bind, query) => {
    const db = blacklistDb();

    const res = await handleBlacklist(db, blacklistUrl(query));
    const dataBinds = findD1HistoryEntry(db, "FROM blacklist_events")?.binds ?? [];
    expect(res.status).toBe(200);
    expect(dataBinds).toContain(bind);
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
    expect([emptyBody.events, emptyRes.headers.get("X-Data-Updated-At"), emptyBody.methodology?.asOf]).toEqual([[], String(now - 600), now - 600]);
  });


  it("rejects oversized limit values instead of silently clamping them", async () => {
    const res = await handleBlacklist(mockD1([]), blacklistUrl("?limit=999999"));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Invalid limit: must be between 0 and 1000" });
  });

  it("caps legacy offset pagination and accepts the maximum supported offset", async () => {
    const rejected = await handleBlacklist(mockD1([]), blacklistUrl("?offset=25001"));
    expect(rejected.status).toBe(400);

    const acceptedDb = blacklistDb();
    const accepted = await handleBlacklist(
      acceptedDb,
      blacklistUrl("?offset=25000"),
    );
    const dataBinds = findD1HistoryEntry(acceptedDb, "FROM blacklist_events")?.binds ?? [];
    expect(accepted.status).toBe(200);
    expect(dataBinds).toContain(25_000);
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
