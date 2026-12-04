import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockD1Preset, findD1HistoryEntry, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { mockFetchRetry } from "../../test-helpers/cron";
import * as circuitBreaker from "../../lib/circuit-breaker";

vi.mock("../../lib/fetch-retry", () => mockFetchRetry());

import { syncUsdsStatus } from "../sync-usds-status";

const DEFAULT_USDS_D1_TABLES: MockTableConfig[] = [
  { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null },
  { match: "INSERT INTO cache", rows: [] },
];

const mockD1 = createMockD1Preset(DEFAULT_USDS_D1_TABLES);

const getCacheInsert = (db: MockD1Database) => findD1HistoryEntry(db, "INSERT INTO cache", [0, "usds-status"]);

const ALLOWLIST_SLOT = "0x0000000000000000000000001923dfee706a8e78157416c29cbccfde7cdf4102";
const CUSTOM_ADDR = `0x${"a".repeat(40)}`;
const CUSTOM_SLOT = `0x${"0".repeat(24)}${"a".repeat(40)}`;

const mockProbe = (call: { body: unknown; status?: number }) =>
  mockFetch([
    { match: "action=eth_getStorageAt", body: { result: CUSTOM_SLOT } },
    { match: "action=eth_call", ...call },
  ]);

describe("syncUsdsStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("writes USDS status cache on happy path", async () => {
    mockFetch([{ match: "action=eth_getStorageAt", body: { result: ALLOWLIST_SLOT } }]);
    const db = mockD1();
    const result = await syncUsdsStatus(db, "etherscan-key");
    const nowSec = Math.floor(Date.now() / 1000);
    expect(result.status).toBeUndefined();
    expect(result.itemCount).toBe(1);
    expect(result.metadata).toBe(
      `{"implementationAddress":"0x1923dfee706a8e78157416c29cbccfde7cdf4102","freezeCapabilityPresent":false,"cacheKey":"usds-status","syncStartSec":${nowSec},"cacheWriteMode":"published","casSkipped":false}`,
    );
    expect(JSON.parse(String(getCacheInsert(db)!.binds[1]))).toMatchObject({
      freezeCapabilityPresent: false,
      implementationAddress: "0x1923dfee706a8e78157416c29cbccfde7cdf4102",
      lastChecked: nowSec,
    });
  });

  it.each(["0".repeat(64), `${"0".repeat(63)}1`])("publishes freeze capability for valid probe word %s", async (word) => {
    mockProbe({ body: { result: `0x${word}` } });
    const db = mockD1();
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result.itemCount).toBe(1);
    expect(JSON.parse(String(getCacheInsert(db)!.binds[1]))).toMatchObject({
      freezeCapabilityPresent: true,
      implementationAddress: CUSTOM_ADDR,
    });
  });

  it("probes isBlocked(address) with its canonical selector", async () => {
    const expectedData = `0xfbac3951${"0".repeat(64)}`;
    mockFetch([
      { match: (req) => new URL(req.url).searchParams.get("action") === "eth_getStorageAt", body: { result: CUSTOM_SLOT } },
      {
        match: (req) => new URL(req.url).searchParams.get("action") === "eth_call" && new URL(req.url).searchParams.get("data") === expectedData,
        body: { result: `0x${"0".repeat(63)}1` },
      },
    ], { requireMatch: true });
    const db = mockD1();
    expect((await syncUsdsStatus(db, "etherscan-key")).itemCount).toBe(1);
    expect(JSON.parse(String(getCacheInsert(db)!.binds[1]))).toMatchObject({
      freezeCapabilityPresent: true,
      implementationAddress: CUSTOM_ADDR,
    });
  });

  it("skips fresh cached status without network or publication", async () => {
    const fetch = mockFetch([]);
    const db = mockD1([{ match: "SELECT value, updated_at FROM cache WHERE key = ?", first: { value: "{}", updated_at: Math.floor(Date.now() / 1000) }, rows: [] }]);
    expect(JSON.parse((await syncUsdsStatus(db, "etherscan-key")).metadata!)).toMatchObject({ reason: "cache-fresh" });
    expect(fetch).not.toHaveBeenCalled();
    expect(getCacheInsert(db)).toBeUndefined();
  });

  it("skips an open Etherscan circuit without network or publication", async () => {
    vi.spyOn(circuitBreaker, "shouldAttemptFetch").mockResolvedValue(false);
    const fetch = mockFetch([]);
    const db = mockD1();
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "etherscan-circuit-open" });
    expect(fetch).not.toHaveBeenCalled();
    expect(getCacheInsert(db)).toBeUndefined();
  });

  it("reports CAS loss without classifying the provider as failed", async () => {
    const outcome = vi.spyOn(circuitBreaker, "recordOutcomeSafe");
    mockFetch([{ match: "action=eth_getStorageAt", body: { result: ALLOWLIST_SLOT } }]);
    const db = mockD1([{ match: "INSERT INTO cache", rows: [], runMeta: { changes: 0 } }]);
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result.itemCount).toBe(0);
    expect(JSON.parse(result.metadata!)).toMatchObject({ cacheWriteMode: "skipped-newer", casSkipped: true });
    expect(outcome).toHaveBeenCalledWith(db, "etherscan", true);
    expect(outcome).not.toHaveBeenCalledWith(db, "etherscan", false);
  });

  it("publishes no freeze capability only for a bare empty-data isBlocked revert", async () => {
    const outcome = vi.spyOn(circuitBreaker, "recordOutcomeSafe");
    mockProbe({ body: { jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted", data: "0x" } } });
    const db = mockD1();
    expect((await syncUsdsStatus(db, "etherscan-key")).itemCount).toBe(1);
    expect(JSON.parse(String(getCacheInsert(db)!.binds[1]))).toMatchObject({ freezeCapabilityPresent: false });
    expect(outcome).not.toHaveBeenCalledWith(db, "etherscan", false);
  });

  it.each([
    ["non-bool word 2", { result: `0x${"0".repeat(63)}2` }],
    ["reasoned revert", { error: { code: 3, message: "execution reverted: zero address forbidden", data: `0x08c379a0${"0".repeat(64)}` } }],
    ["custom-error revert", { error: { code: 3, message: "execution reverted", data: "0xd92e233d" } }],
    ["revert without data", { error: { code: 3, message: "execution reverted" } }],
  ])("withholds a verdict without charging the circuit for %s", async (_label, body) => {
    const outcome = vi.spyOn(circuitBreaker, "recordOutcomeSafe");
    mockProbe({ body: { jsonrpc: "2.0", id: 1, ...body } });
    const db = mockD1();
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "freeze-probe-inconclusive" });
    expect(outcome).not.toHaveBeenCalled();
    expect(getCacheInsert(db)).toBeUndefined();
  });

  it("does not charge a missing API key to the Etherscan circuit", async () => {
    const attempt = vi.spyOn(circuitBreaker, "shouldAttemptFetch");
    const outcome = vi.spyOn(circuitBreaker, "recordOutcomeSafe");
    const fetch = mockFetch([]);
    const db = mockD1();
    const result = await syncUsdsStatus(db, null);
    expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "missing-api-key" });
    expect(fetch).not.toHaveBeenCalled();
    expect(attempt).not.toHaveBeenCalled();
    expect(outcome).not.toHaveBeenCalled();
    expect(getCacheInsert(db)).toBeUndefined();
  });

  it.each([
    ["fails", { body: { error: "upstream timeout" }, status: 500 }, true],
    ["payload is malformed", { body: { result: "0x01" } }, false],
  ])("returns degraded when the upstream probe %s", async (_label, call, chargesCircuit) => {
    const outcome = vi.spyOn(circuitBreaker, "recordOutcomeSafe");
    mockProbe(call);
    const db = mockD1();
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "freeze-probe-failed", implementationAddress: CUSTOM_ADDR });
    expect(getCacheInsert(db)).toBeUndefined();
    if (chargesCircuit) expect(outcome).toHaveBeenCalledWith(db, "etherscan", false);
  });

  it("returns degraded on invalid implementation-slot payload", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch([{ match: "action=eth_getStorageAt", body: { result: "0x" } }]);
    const db = mockD1();
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result).toMatchObject({ status: "degraded", itemCount: 0 });
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "implementation-slot-unavailable" });
    expect(JSON.parse(String(warnSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "implementation-slot-unavailable", job: "sync-usds-status", level: "warn", message: "Failed to read implementation slot",
    });
    expect(getCacheInsert(db)).toBeUndefined();
  });

  it("returns degraded when the cache write fails after a successful probe", async () => {
    mockFetch([{ match: "action=eth_getStorageAt", body: { result: ALLOWLIST_SLOT } }]);
    const db = mockD1([{ match: "INSERT INTO cache", rows: [], throwError: new Error("cache down") }]);
    const result = await syncUsdsStatus(db, "etherscan-key");
    expect(result.status).toBe("degraded");
    expect(JSON.parse(result.metadata!)).toMatchObject({ reason: "cache-write-failed" });
  });
});
