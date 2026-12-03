import { afterEach, describe, expect, it } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { reconcileBlacklistIdentities } from "../identity-reconciliation";
import { buildBlacklistContractBalanceKey } from "@shared/lib/blacklist";
import { encodeAbiParameters } from "viem/utils";
import type { BlacklistEventDef } from "../../blacklist-contracts";
import { decodeBlacklistEvmPayload } from "../evm-payload";

const fixtures = createLatestSchemaFixtureTracker();

describe("reconcileBlacklistIdentities", () => {
  afterEach(() => fixtures.closeAll());

  it("bounds each inventory page to 100 rows, resumes and remains idempotent", async () => {
    const { db, sqlite } = fixtures.open();
    const event = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
       timestamp, explorer_tx_url, explorer_address_url)
      VALUES (?, 'USDT', 'tron', 'Tron', 'blacklist', ?, ?, 1, 100, '', '')`);
    const balance = sqlite.prepare(`INSERT INTO blacklist_current_balances
      (id, stablecoin, chain_id, address, amount_native, amount_usd, source, status, observed_at)
      VALUES (?, 'USDT', 'tron', ?, 42, 42, 'current_balance', 'resolved', 100)`);
    for (let index = 1; index <= 101; index++) {
      const suffix = index.toString().padStart(3, "0");
      const address = `41${index.toString(16).padStart(40, "0")}`;
      event.run(`event${suffix}`, address, suffix);
      balance.run(`snapshot${suffix}`, address);
    }
    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM blacklist_events WHERE address LIKE '41%'").get()).toEqual({ n: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM blacklist_current_balances WHERE id LIKE 'snapshot%'").get()).toEqual({ n: 1 });
    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM blacklist_events WHERE address LIKE '41%'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n, SUM(amount_native) AS amount FROM blacklist_current_balances").get()).toEqual({ n: 101, amount: 4242 });
    const before = sqlite.prepare("SELECT * FROM blacklist_current_balances ORDER BY id").all();
    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT * FROM blacklist_current_balances ORDER BY id").all()).toEqual(before);
  });
  it("avoids no-op row writes after wrapping while still reconciling operator imports", async () => {
    const { db, sqlite } = fixtures.open();
    const address = `0x${"a".repeat(40)}`;
    const legacyAddress = `41${address.slice(2)}`;
    const balanceId = buildBlacklistContractBalanceKey("USDT", "tron", address);
    const event = sqlite.prepare(`INSERT INTO blacklist_events
      (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
       timestamp, explorer_tx_url, explorer_address_url)
      VALUES (?, 'USDT', ?, '', 'blacklist', ?, ?, 1, 100, '', '')`);
    const balance = sqlite.prepare(`INSERT INTO blacklist_current_balances
      (id, stablecoin, chain_id, address, amount_native, amount_usd, source, status, observed_at)
      VALUES (?, 'USDT', 'tron', ?, ?, ?, 'current_balance', 'resolved', ?)`);
    event.run("tron-tx-0", "tron", legacyAddress, "tx");
    event.run("ethereum-0xabc-0x1", "ethereum", address, "0xabc");
    balance.run("legacy-snapshot", legacyAddress, 42, 42, 100);
    sqlite.exec(`CREATE TEMP TABLE reconciliation_writes (kind TEXT);
      CREATE TEMP TRIGGER event_reconciled AFTER UPDATE ON blacklist_events
        BEGIN INSERT INTO reconciliation_writes VALUES ('event'); END;
      CREATE TEMP TRIGGER balance_inserted AFTER INSERT ON blacklist_current_balances
        BEGIN INSERT INTO reconciliation_writes VALUES ('balance'); END;
      CREATE TEMP TRIGGER balance_deleted AFTER DELETE ON blacklist_current_balances
        BEGIN INSERT INTO reconciliation_writes VALUES ('balance'); END;`);

    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM reconciliation_writes").get()?.n).toBeGreaterThan(0);
    sqlite.exec("DELETE FROM reconciliation_writes");
    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM reconciliation_writes").get()).toEqual({ n: 0 });

    event.run("ethereum-0xabc-1", "ethereum", address, "0xabc");
    balance.run("operator-snapshot", legacyAddress, 50, 50, 200);
    sqlite.exec("DELETE FROM reconciliation_writes");
    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT suppression_reason FROM blacklist_events WHERE id = 'ethereum-0xabc-1'").get())
      .toEqual({ suppression_reason: "duplicate_log_identity" });
    expect(sqlite.prepare("SELECT id, address, amount_native FROM blacklist_current_balances").all())
      .toEqual([{ id: balanceId, address, amount_native: 50 }]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM reconciliation_writes").get()?.n).toBeGreaterThan(0);
    sqlite.exec("DELETE FROM reconciliation_writes");
    await reconcileBlacklistIdentities(db);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM reconciliation_writes").get()).toEqual({ n: 0 });
  });
});

const address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const caller = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const word = (value: string) => "0x" + "0".repeat(24) + value.slice(2);
const amount = "0x" + (5_000_000n).toString(16).padStart(64, "0");
const event: BlacklistEventDef = {
  signature: "DestroyedBlackFunds(address,uint256)", topicHash: "0xdestroy", eventType: "destroy", hasAmount: true,
};

describe("decodeBlacklistEvmPayload", () => {
  it("extracts indexed uint256 amounts from configured amount topics", () => {
    expect(decodeBlacklistEvmPayload({ ...event, amountTopicIndex: 2 }, {
      topics: [event.topicHash, word(address), amount, word(caller)], data: "0x",
    }, 6)).toEqual({ address, amount: 5, eventType: "destroy" });
  });

  it("extracts address and amount from configured data slots when indexed topics are not the subject", () => {
    expect(decodeBlacklistEvmPayload({ ...event, addressDataIndex: 0, amountDataIndex: 1 }, {
      topics: [event.topicHash, word(caller)],
      data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "string" }, { type: "uint8" }],
        [address, 25_000_000n, "test", 0]),
    }, 6)).toEqual({ address, amount: 25, eventType: "destroy" });
  });

  it.each([false, true])("decodes the default scalar payload with indexed=%s", (indexed) => {
    expect(decodeBlacklistEvmPayload(event, {
      topics: indexed ? [event.topicHash, word(address)] : [event.topicHash],
      data: indexed ? amount : word(address) + amount.slice(2),
    }, 6)).toEqual({ address, amount: 5, eventType: "destroy" });
  });

  it("rejects an amount-bearing data fallback that carries no amount word", () => {
    // A lone data word cannot prove the legacy (address, amount) layout: it may
    // be the amount, so the log must quarantine rather than fabricate an address.
    expect(() => decodeBlacklistEvmPayload(event, {
      topics: [event.topicHash],
      data: "0x" + (5_000_000_000n).toString(16).padStart(64, "0"),
    }, 6)).toThrow("invalid-address");
  });

  it.each(["topic", "data", "override"])("rejects malformed %s address padding", (source) => {
    const malformed = "0x" + "1".repeat(24) + address.slice(2);
    expect(() => decodeBlacklistEvmPayload({ ...event, ...(source === "override" ? { addressDataIndex: 0 } : {}) }, {
      topics: source === "topic" ? [event.topicHash, malformed] : [event.topicHash],
      data: malformed + amount.slice(2),
    }, 6)).toThrow("invalid-address");
  });

  it("keeps amountless destroy quantities unavailable even when extra amount data is present", () => {
    expect(decodeBlacklistEvmPayload({ ...event, hasAmount: false }, {
      topics: [event.topicHash, word(address)], data: amount,
    }, 6).amount).toBeNull();
  });

  it.each(["0x", "0x" + "0".repeat(64)])("distinguishes missing amount data from observed zero %s", (data) => {
    expect(decodeBlacklistEvmPayload(event, { topics: [event.topicHash, word(address)], data }, 6).amount)
      .toBe(data === "0x" ? null : 0);
  });

  it.each([
    ["one", "1".padStart(64, "0"), "blacklist"], ["zero", "0".repeat(64), "unblacklist"],
  ] as const)("decodes the %s bool word", (_name, data, eventType) => {
    expect(decodeBlacklistEvmPayload({ ...event, hasAmount: false, eventTypeFromDataBoolIndex: 0 }, {
      topics: [event.topicHash, word(address)], data: "0x" + data,
    }, 6)).toEqual({ address, amount: null, eventType });
  });

  it.each(["0x", "0x" + "ff".repeat(32)])("fences absent or invalid direction evidence %s", (data) => {
    expect(() => decodeBlacklistEvmPayload({ ...event, eventTypeFromDataBoolIndex: 0 }, {
      topics: [event.topicHash, word(address)], data,
    }, 6)).toThrow("invalid-direction-bool");
  });

  it.each([{ addresses: [] }, { addresses: [address, caller] }] as const)("preserves every address in an ABI batch $addresses", ({ addresses }) => {
    expect(decodeBlacklistEvmPayload({ ...event, addressArrayData: true }, {
      topics: [event.topicHash], data: encodeAbiParameters([{ type: "address[]" }], [addresses]),
    }, 6)).toEqual({ address: addresses, amount: null, eventType: "destroy" });
  });

  it("rejects malformed ABI batches", () => {
    expect(() => decodeBlacklistEvmPayload({ ...event, addressArrayData: true }, {
      topics: [event.topicHash], data: "0xdeadbeef",
    }, 6)).toThrow("invalid-address-array");
  });
});
