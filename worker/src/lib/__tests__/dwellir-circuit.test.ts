import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CIRCUIT_OPEN_THRESHOLD, CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { buildChainRpcs } from "../chain-registry";
import { CIRCUIT_SOURCE } from "../constants";
import {
  getCircuitRecord,
  recordOutcome,
  resetCircuitBreakerStateForTests,
} from "../circuit-breaker";
import {
  admitDwellirRuntime,
  admitDwellirTransportRequest,
  classifyDwellirJsonRpcOutcome,
  classifyDwellirRpcError,
  createDwellirCircuitScope,
  flushDwellirCircuitScope,
  runWithDwellirCircuitScope,
  summarizeDwellirCircuitScope,
} from "../dwellir-circuit";
import { createDwellirNativeCapability } from "../dwellir-native";
import {
  fetchEvmBlockNumber,
  fetchEvmRpcBatch,
  requestJsonRpcAtUrl,
  type JsonRpcTransportOutcome,
} from "../evm-rpc";
import { makeNoopD1 } from "../../test-helpers/noop-d1";

const fixtures = createLatestSchemaFixtureTracker();

const CIRCUIT_KEY = `circuit:${CIRCUIT_SOURCE.DWELLIR_EVM}`;
const DWELLIR_KEY = "dwellir-circuit-test-key";
const ALCHEMY_KEY = "alchemy-circuit-test-key";

function makeCacheDb(initial: Record<string, string> = {}) {
  const rows = new Map<string, { value: string; updated_at: number }>();
  const nowSec = () => Math.floor(Date.now() / 1000);
  for (const [key, value] of Object.entries(initial)) {
    rows.set(key, { value, updated_at: nowSec() });
  }
  let writes = 0;
  const db = makeNoopD1({
    prepare: (sql: string) => {
      const stmt = (args: unknown[] = []): D1PreparedStatement => ({
        bind: (...next: unknown[]) => stmt(next),
        first: async <T>() => {
          if (!sql.includes("FROM cache")) return null as T | null;
          const row = rows.get(String(args[0]));
          return (row ?? null) as T | null;
        },
        run: async () => {
          if (sql.includes("INSERT INTO cache")) {
            const [key, value, updatedAt] = args;
            const k = String(key);
            if (sql.includes("ON CONFLICT(key) DO NOTHING") && rows.has(k)) {
              return { success: true, meta: { changes: 0 } } as D1Result<unknown>;
            }
            writes++;
            rows.set(k, {
              value: String(value),
              updated_at: typeof updatedAt === "number" ? updatedAt : nowSec(),
            });
            return { success: true, meta: { changes: 1 } } as D1Result<unknown>;
          }
          if (sql.includes("UPDATE cache")) {
            const [value, updatedAt, key, expectedValue, expectedUpdatedAt] = args;
            const k = String(key);
            const existing = rows.get(k);
            if (!existing || existing.value !== String(expectedValue)) {
              return { success: true, meta: { changes: 0 } } as D1Result<unknown>;
            }
            if (expectedUpdatedAt !== undefined && existing.updated_at !== expectedUpdatedAt) {
              return { success: true, meta: { changes: 0 } } as D1Result<unknown>;
            }
            writes++;
            rows.set(k, {
              value: String(value),
              updated_at: typeof updatedAt === "number" ? updatedAt : nowSec(),
            });
            return { success: true, meta: { changes: 1 } } as D1Result<unknown>;
          }
          return { success: true, meta: { changes: 1 } } as D1Result<unknown>;
        },
        all: async <T>() => ({ results: [] as T[], success: true, meta: {} }),
      } as unknown as D1PreparedStatement);
      return stmt();
    },
  });
  return { db, rows, getWrites: () => writes };
}

function openCircuitRow(ageSec: number, state: "open" | "half-open" = "open", consecutiveFailures = CIRCUIT_OPEN_THRESHOLD): string {
  const openedAt = Math.floor(Date.now() / 1000) - ageSec;
  return JSON.stringify({
    state,
    consecutiveFailures,
    lastFailureAt: openedAt,
    lastSuccessAt: null,
    openedAt,
    firstOpenedAt: openedAt,
  });
}

describe("live Dwellir circuit classification and run summary", () => {
  it("classifies JSON-RPC transport, HTTP, and RPC outcomes without blaming local or semantic errors", () => {
    const okResponse = new Response("{}", { status: 200 });
    expect(classifyDwellirJsonRpcOutcome({ status: "control-error", error: new Error("aborted") })).toBe("neutral");
    expect(classifyDwellirJsonRpcOutcome({ status: "transport-error", error: null, responseReceived: true })).toBe("neutral");
    expect(classifyDwellirJsonRpcOutcome({ status: "transport-error", error: new Error("reset") })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome({ status: "parse-error", response: okResponse, error: new SyntaxError("bad") })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome({
      status: "invalid-envelope", response: okResponse, body: null, rows: new Map(), invalidRows: 1,
    })).toBe("failure");

    expect(classifyDwellirJsonRpcOutcome({
      status: "http-error",
      response: new Response("{}", { status: 503 }),
      body: null,
      rows: new Map([[1, { error: { code: -32603, message: "service unavailable" } }]]),
      invalidRows: 0,
    })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome({
      status: "http-error",
      response: new Response("{}", { status: 400 }),
      body: null,
      rows: new Map([[1, { error: { code: -32602, message: "Invalid params" } }]]),
      invalidRows: 0,
    })).toBe("neutral");
    expect(classifyDwellirJsonRpcOutcome({
      status: "http-error",
      response: new Response("{}", { status: 429 }),
      body: null,
      rows: new Map([[1, { error: { code: -32602, message: "Invalid params" } }]]),
      invalidRows: 0,
    })).toBe("failure");

    const rpcOutcome = (error: { code?: number; message?: string }): JsonRpcTransportOutcome => ({
      status: "rpc-error",
      response: okResponse,
      body: { id: 1, error },
      rows: new Map([[1, { error }]]),
      invalidRows: 0,
    });
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: -32005, message: "Rate limit exceeded" }))).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: -32000, message: "batch did not execute" }))).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: -32603, message: "Internal error" }))).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: 3, message: "execution reverted" }))).toBe("neutral");
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: -32601, message: "Method not found" }))).toBe("neutral");
    expect(classifyDwellirRpcError({ code: -32005, message: "Block range limit exceeded" })).toBe("neutral");
    expect(classifyDwellirRpcError({ code: -32000, message: "query timeout exceeded" }, { method: "eth_getLogs" })).toBe("neutral");
    expect(classifyDwellirRpcError({ code: -32000, message: "query timeout exceeded" }, { method: "eth_call" })).toBe("failure");
    expect(classifyDwellirRpcError({ code: -32002, message: "query timeout exceeded" }, { method: "eth_call" })).toBe("failure");
    expect(classifyDwellirRpcError({ code: -32603, message: "query timeout exceeded" }, { method: "eth_blockNumber" })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: -32000, message: "query timeout exceeded" }), { method: "eth_getLogs" })).toBe("neutral");
    expect(classifyDwellirJsonRpcOutcome(rpcOutcome({ code: -32000, message: "query timeout exceeded" }), { method: "eth_call" })).toBe("failure");
    expect(classifyDwellirRpcError({ code: -32000, message: "upstream gateway timed out" }, { method: "eth_getLogs" })).toBe("failure");

    // Strict batch envelope validation rejects members with both result & error, neither, or malformed errors.
    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: [{ id: 1, result: "0x10" }, { id: 2, result: "0x20", error: {} }],
      rows: new Map<number, { result?: unknown; error?: { code?: number; message?: string } }>([
        [1, { result: "0x10" }],
        [2, { result: "0x20", error: {} }],
      ]),
      invalidRows: 0,
      expectedCount: 2,
    })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: [{ id: 1, result: "0x10" }, { id: 2 }],
      rows: new Map<number, { result?: unknown; error?: { code?: number; message?: string } }>([
        [1, { result: "0x10" }],
        [2, {}],
      ]),
      invalidRows: 0,
      expectedCount: 2,
    })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: [{ id: 1, result: "0x10" }, { id: 2, error: {} }],
      rows: new Map<number, { result?: unknown; error?: { code?: number; message?: string } }>([
        [1, { result: "0x10" }],
        [2, { error: {} }],
      ]),
      invalidRows: 0,
      expectedCount: 2,
    })).toBe("failure");

    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: { id: 1, result: "0x10" },
      rows: new Map([[1, { result: "0x10" }]]),
      invalidRows: 0,
      expectedCount: 1,
    })).toBe("success");
    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: [{ id: 1, result: "0x10" }],
      rows: new Map([[1, { result: "0x10" }]]),
      invalidRows: 0,
      expectedCount: 2,
    })).toBe("failure");
    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: { id: 1, result: null },
      rows: new Map([[1, { result: null }]]),
      invalidRows: 0,
    })).toBe("neutral");
  });

  it("aggregates run-level scope decisions without emitting writes for idle non-Dwellir jobs", () => {
    expect(summarizeDwellirCircuitScope({ successes: 0, failures: 0, probeClaimed: false })).toBeNull();
    expect(summarizeDwellirCircuitScope({ successes: 0, failures: 0, probeClaimed: true })).toBe("neutral");
    expect(summarizeDwellirCircuitScope({ successes: 3, failures: 1, probeClaimed: false })).toBe("success");
    expect(summarizeDwellirCircuitScope({ successes: 1, failures: 1, probeClaimed: true })).toBe("success");
    expect(summarizeDwellirCircuitScope({ successes: 1, failures: 2, probeClaimed: false })).toBe("failure");
  });
});

describe("live Dwellir circuit open -> half-open -> closed/re-open lifecycle", () => {
  beforeEach(() => {
    resetCircuitBreakerStateForTests();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fixtures.closeAll();
  });

  it("denies admission while open within cooldown", async () => {
    const { db, getWrites } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(60) });
    expect(await admitDwellirRuntime(db)).toEqual({ admitted: false, needsProbeClaim: false });
    expect(getWrites()).toBe(0);
  });

  it("previews open-past-cooldown without writing D1 when a non-Dwellir job runs", async () => {
    const initial = openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 5);
    const { db, rows, getWrites } = makeCacheDb({ [CIRCUIT_KEY]: initial });

    const admission = await admitDwellirRuntime(db);
    expect(admission).toEqual({ admitted: true, needsProbeClaim: true });
    expect(getWrites()).toBe(0);

    const scope = createDwellirCircuitScope(db, admission);
    await runWithDwellirCircuitScope(scope, async () => "non-dwellir-job");
    expect(await flushDwellirCircuitScope(scope)).toBeNull();
    expect(getWrites()).toBe(0);
    expect(rows.get(CIRCUIT_KEY)?.value).toBe(initial);
  });

  it("transitions open -> half-open -> closed when a live Dwellir EVM probe succeeds", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    let observedStateDuringFetch: string | null = null;

    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      expect(url).toContain("dwellir.com");
      observedStateDuringFetch = (await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state;
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x64" });
    }));

    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);
    const block = await runWithDwellirCircuitScope(scope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs, maxRetries: 0 }));

    expect(block).toBe(100);
    expect(observedStateDuringFetch).toBe("half-open");

    const settled = await flushDwellirCircuitScope(scope);
    expect(settled?.after).toMatchObject({ state: "closed", consecutiveFailures: 0, openedAt: null });
    expect(admission.needsProbeClaim).toBe(false);
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("closed");
  });

  it("transitions open -> half-open -> open when a live Dwellir EVM probe fails and fails over to incumbent", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    const calledUrls: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.includes("dwellir.com")) {
        return new Response("upstream down", { status: 503 });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x65" });
    }));

    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);
    const block = await runWithDwellirCircuitScope(scope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs, maxRetries: 0 }));

    expect(block).toBe(101);
    expect(calledUrls.some((url) => url.includes("dwellir.com"))).toBe(true);
    expect(calledUrls.some((url) => url.includes("alchemy.com"))).toBe(true);

    const settled = await flushDwellirCircuitScope(scope);
    expect(settled?.after).toMatchObject({ state: "open", consecutiveFailures: CIRCUIT_OPEN_THRESHOLD + 1 });
    expect(admission.needsProbeClaim).toBe(true);
    // Subsequent runtime during cooldown withholds Dwellir immediately.
    expect(await admitDwellirRuntime(db)).toEqual({ admitted: false, needsProbeClaim: false });
  });

  it("reverts a neutral half-open probe back to open without inflating consecutiveFailures", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });

    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("dwellir.com")) {
        return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x66" });
    }));

    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);
    await runWithDwellirCircuitScope(scope, () => fetchEvmBlockNumber("ethereum", { chainRpcs, maxRetries: 0 }));

    const settled = await flushDwellirCircuitScope(scope);
    expect(settled?.after).toMatchObject({ state: "open", consecutiveFailures: CIRCUIT_OPEN_THRESHOLD });
  });

  it("opens a closed circuit after consecutive live Dwellir failure runs and denies further probes", async () => {
    const { db } = makeCacheDb();
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });

    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("dwellir.com")) return new Response("bad gateway", { status: 502 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7b" });
    }));

    for (let attempt = 1; attempt <= CIRCUIT_OPEN_THRESHOLD; attempt++) {
      const admission = await admitDwellirRuntime(db);
      expect(admission).toEqual({ admitted: true, needsProbeClaim: false });
      const scope = createDwellirCircuitScope(db, admission);
      const block = await runWithDwellirCircuitScope(scope, () =>
        fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }));
      expect(block).toBe(123);
      await flushDwellirCircuitScope(scope);
    }

    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("open");
    expect(await admitDwellirRuntime(db)).toEqual({ admitted: false, needsProbeClaim: false });

    // Even if a scope with needsProbeClaim still holds Dwellir endpoints,
    // both single and batch EVM RPC calls fail over to Alchemy without calling Dwellir.
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain("alchemy.com");
      const parsed = JSON.parse(String(init?.body));
      if (Array.isArray(parsed)) {
        return Response.json(parsed.map((item: { id: number }) => ({ jsonrpc: "2.0", id: item.id, result: "0x7c" })));
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7c" });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const staleScope = createDwellirCircuitScope(db, { admitted: true, needsProbeClaim: true });
    expect(await runWithDwellirCircuitScope(staleScope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs, maxRetries: 0 }))).toBe(124);
    const batchChainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    expect(await runWithDwellirCircuitScope(staleScope, () =>
      fetchEvmRpcBatch("ethereum", [{ method: "eth_blockNumber", params: [] }], { chainRpcs: batchChainRpcs, maxRetries: 0 }))).toEqual(["0x7c"]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("closes and re-opens the circuit through live Dwellir native transport outcomes", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const native = createDwellirNativeCapability(DWELLIR_KEY);

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ledger_version: "10" })));
    const admission = await admitDwellirRuntime(db);
    const okScope = createDwellirCircuitScope(db, admission);
    await runWithDwellirCircuitScope(okScope, () => native.readJson("aptos", "", new AbortController().signal));
    await flushDwellirCircuitScope(okScope);
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("closed");

    // Seed open-past-cooldown again and verify a native 503 re-opens the breaker.
    await recordOutcome(db, CIRCUIT_SOURCE.DWELLIR_EVM, false, { openImmediately: true });
    const reOpenDb = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    const failAdmission = await admitDwellirRuntime(reOpenDb.db);
    const failScope = createDwellirCircuitScope(reOpenDb.db, failAdmission);
    await expect(runWithDwellirCircuitScope(failScope, () =>
      native.readJson("aptos", "", new AbortController().signal))).rejects.toThrow();
    const settled = await flushDwellirCircuitScope(failScope);
    expect(settled?.after.state).toBe("open");
  });

  it("never lets an overlapping closed-era job's delayed success close a newly opened circuit", async () => {
    const { db } = fixtures.open();
    const admissionA = await admitDwellirRuntime(db);
    expect(admissionA).toEqual({ admitted: true, needsProbeClaim: false });
    const scopeA = createDwellirCircuitScope(db, admissionA);

    // Job A starts while closed and succeeds on its Dwellir call.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x10" })));
    await runWithDwellirCircuitScope(scopeA, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }));
    expect(scopeA.successes).toBe(1);

    // Before Job A settles, 3 sibling jobs fail and open the circuit.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("dwellir.com")) return new Response("bad gateway", { status: 502 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x11" });
    }));
    for (let i = 0; i < CIRCUIT_OPEN_THRESHOLD; i++) {
      const siblingAdmission = await admitDwellirRuntime(db);
      const siblingScope = createDwellirCircuitScope(db, siblingAdmission);
      await runWithDwellirCircuitScope(siblingScope, () =>
        fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }));
      await flushDwellirCircuitScope(siblingScope);
    }
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("open");

    // Job A's delayed success settles now — generation fence MUST reject it.
    const settledA = await flushDwellirCircuitScope(scopeA);
    expect(settledA).toBeNull();
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("open");
  });

  it("denies Dwellir requests in an active job with cached closed admission once the circuit opens during cooldown", async () => {
    const { db } = fixtures.open();
    const cachedAdmission = await admitDwellirRuntime(db);
    expect(cachedAdmission).toEqual({ admitted: true, needsProbeClaim: false });
    const activeScope = createDwellirCircuitScope(db, cachedAdmission);

    // First request runs while closed and hits Dwellir.
    const calledUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calledUrls.push(url);
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x20" });
    }));
    expect(await runWithDwellirCircuitScope(activeScope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }))).toBe(32);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain("dwellir.com");

    // Circuit opens in D1 while the active job is still running.
    await recordOutcome(db, CIRCUIT_SOURCE.DWELLIR_EVM, false, { openImmediately: true });
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("open");

    // Second request in the SAME scope (and a new scope sharing cachedAdmission)
    // must revalidate, deny Dwellir, and fail over directly to Alchemy.
    calledUrls.length = 0;
    expect(await runWithDwellirCircuitScope(activeScope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }))).toBe(32);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain("alchemy.com");

    const siblingScopeWithCachedAdmission = createDwellirCircuitScope(db, cachedAdmission);
    calledUrls.length = 0;
    expect(await runWithDwellirCircuitScope(siblingScopeWithCachedAdmission, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }))).toBe(32);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain("alchemy.com");
  });

  it("prevents a stale half-open probe from generation 1 from closing generation 2", async () => {
    const { db, sqlite } = fixtures.open();
    const pastCooldown = Math.floor(Date.now() / 1000) - CIRCUIT_PROBE_INTERVAL_SEC - 10;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      CIRCUIT_KEY,
      JSON.stringify({
        state: "open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
        lastFailureAt: pastCooldown,
        lastSuccessAt: null,
        openedAt: pastCooldown,
        firstOpenedAt: pastCooldown,
      }),
      pastCooldown,
    );

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x30" })));

    // Generation 1 claims half-open and records a success, but has not flushed yet.
    const admission1 = await admitDwellirRuntime(db);
    const scope1 = createDwellirCircuitScope(db, admission1);
    await runWithDwellirCircuitScope(scope1, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }), maxRetries: 0 }));
    const gen1Record = await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM);
    expect(gen1Record.state).toBe("half-open");
    expect(gen1Record.stateToken).toBeTruthy();

    // Circuit re-opens, cools down, and Generation 2 claims a newer half-open probe.
    await recordOutcome(db, CIRCUIT_SOURCE.DWELLIR_EVM, false);
    const reopened = await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM);
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(
      JSON.stringify({ ...reopened, openedAt: pastCooldown }),
      CIRCUIT_KEY,
    );
    resetCircuitBreakerStateForTests();

    const admission2 = await admitDwellirRuntime(db);
    const scope2 = createDwellirCircuitScope(db, admission2);
    await runWithDwellirCircuitScope(scope2, () => admitDwellirTransportRequest());
    const gen2Record = await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM);
    expect(gen2Record.state).toBe("half-open");
    expect(gen2Record.stateToken).not.toBe(gen1Record.stateToken);

    // Generation 1 cannot make further Dwellir requests nor close Generation 2.
    expect(await runWithDwellirCircuitScope(scope1, () => admitDwellirTransportRequest())).toBe(false);
    expect(await flushDwellirCircuitScope(scope1)).toBeNull();
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("half-open");
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).stateToken).toBe(gen2Record.stateToken);
  });

  it("treats native HTTP 200 empty {} (tron-rpc-invalid-envelope) as failure and keeps half-open from closing", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const native = createDwellirNativeCapability(DWELLIR_KEY);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));

    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);
    const body = await runWithDwellirCircuitScope(scope, () =>
      native.readJson("tron", "/jsonrpc", new AbortController().signal, undefined, {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_blockNumber",
        params: [],
      }));

    expect(body).toEqual({});
    expect(scope.successes).toBe(0);
    expect(scope.failures).toBe(1);
    const settled = await flushDwellirCircuitScope(scope);
    expect(settled?.after.state).toBe("open");
    expect(settled?.after.consecutiveFailures).toBe(CIRCUIT_OPEN_THRESHOLD + 1);
  });

  it("treats native semantic HTTP 404 (e.g. Aptos resource missing) as neutral while 429/403 remain failures", async () => {
    const { db } = makeCacheDb();
    const native = createDwellirNativeCapability(DWELLIR_KEY);
    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error_code: "resource_not_found" }), { status: 404 })));
    await expect(runWithDwellirCircuitScope(scope, () =>
      native.readJson("aptos", "/accounts/0x1/resource/0x1::coin::CoinInfo?ledger_version=10", new AbortController().signal)))
      .rejects.toThrow("HTTP 404");
    expect(scope.neutral).toBe(1);
    expect(scope.failures).toBe(0);
    expect(await flushDwellirCircuitScope(scope)).toBeNull();

    for (const status of [401, 402, 403, 408, 429]) {
      const errScope = createDwellirCircuitScope(db, admission);
      vi.stubGlobal("fetch", vi.fn(async () => new Response("denied", { status })));
      await expect(runWithDwellirCircuitScope(errScope, () =>
        native.readJson("aptos", "", new AbortController().signal))).rejects.toThrow(`HTTP ${status}`);
      expect(errScope.failures).toBe(1);
      expect(errScope.neutral).toBe(0);
    }
  });

  it("treats an incomplete 2-call batch returning only 1 valid row as failure and does not close half-open", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    const incompleteReports: boolean[] = [];

    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("dwellir.com")) {
        // 2 calls sent, only 1 valid row returned.
        return Response.json([{ jsonrpc: "2.0", id: 1, result: "0x1" }]);
      }
      // Incumbent also fails so we observe Dwellir's incomplete-batch outcome cleanly.
      return new Response("down", { status: 503 });
    }));

    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);
    const result = await runWithDwellirCircuitScope(scope, () =>
      fetchEvmRpcBatch(
        "ethereum",
        [
          { method: "eth_blockNumber", params: [] },
          { method: "eth_chainId", params: [] },
        ],
        {
          chainRpcs,
          maxRetries: 0,
          onIncompleteBatch: (droppedRevert) => { incompleteReports.push(droppedRevert); },
        },
      ));

    expect(result).toBeNull();
    expect(incompleteReports).toEqual([false]);
    expect(scope.successes).toBe(0);
    expect(scope.failures).toBe(1);
    const settled = await flushDwellirCircuitScope(scope);
    expect(settled?.after.state).toBe("open");
    expect(settled?.after.consecutiveFailures).toBe(CIRCUIT_OPEN_THRESHOLD + 1);
  });

  it("does not restart cooldown on expired batch deadline or beforeRequest() === false after probe claim", async () => {
    const initial = openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 30);
    const initialOpenedAt = (JSON.parse(initial) as { openedAt: number }).openedAt;
    const { db, rows, getWrites } = makeCacheDb({ [CIRCUIT_KEY]: initial });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const admission = await admitDwellirRuntime(db);
    const expiredScope = createDwellirCircuitScope(db, admission);
    const expiredResult = await runWithDwellirCircuitScope(expiredScope, () =>
      fetchEvmRpcBatch(
        "ethereum",
        [{ method: "eth_blockNumber", params: [] }],
        {
          chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
          deadlineMs: Date.now() - 1,
          maxRetries: 0,
        },
      ));
    expect(expiredResult).toBeNull();
    expect(await flushDwellirCircuitScope(expiredScope)).toBeNull();
    expect(getWrites()).toBe(0);
    expect(rows.get(CIRCUIT_KEY)?.value).toBe(initial);

    // Caller beforeRequest() === false runs after Dwellir admission; physicalFetchStarted stays false
    // so flush restores preClaimOpenedAt instead of restarting the 30m cooldown.
    const deniedScope = createDwellirCircuitScope(db, admission);
    expect(await runWithDwellirCircuitScope(deniedScope, () =>
      fetchEvmBlockNumber("ethereum", {
        chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
        beforeRequest: () => false,
        maxRetries: 0,
      }))).toBeNull();
    expect(await runWithDwellirCircuitScope(deniedScope, () =>
      fetchEvmRpcBatch("ethereum", [{ method: "eth_blockNumber", params: [] }], {
        chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
        beforeRequest: () => false,
        maxRetries: 0,
      }))).toBeNull();
    expect(deniedScope.probeClaimed).toBe(true);
    expect(deniedScope.physicalFetchStarted).toBe(false);
    const restored = await flushDwellirCircuitScope(deniedScope);
    expect(restored?.after).toMatchObject({ state: "open", openedAt: initialOpenedAt });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Next real probe is NOT starved and immediately transitions open -> half-open -> closed.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x42" })));
    const realScope = createDwellirCircuitScope(db, await admitDwellirRuntime(db));
    expect(await runWithDwellirCircuitScope(realScope, () =>
      fetchEvmBlockNumber("ethereum", {
        chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
        maxRetries: 0,
      }))).toBe(66);
    const settled = await flushDwellirCircuitScope(realScope);
    expect(settled?.after.state).toBe("closed");
  });

  it("returns control-error instead of throwing when signal aborts during D1 half-open admission in requestJsonRpcAtUrl", async () => {
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const initial = openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10);
    const inner = makeCacheDb({ [CIRCUIT_KEY]: initial });
    let delayNextRead = false;
    const gatedDb = makeNoopD1({
      prepare: (sql: string) => {
        const innerStmt = inner.db.prepare(sql);
        const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
          ...stmt,
          bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
          first: async <T>() => {
            if (delayNextRead && sql.includes("FROM cache")) {
              await readGate;
            }
            return stmt.first<T>();
          },
          run: () => stmt.run(),
          all: <T>() => stmt.all<T>(),
        } as unknown as D1PreparedStatement);
        return wrap(innerStmt);
      },
    });

    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    const dwellirUrl = chainRpcs.get("ethereum")!.endpoints.find((ep) => ep.operator === "dwellir")!.url;
    const admission = await admitDwellirRuntime(gatedDb);
    resetCircuitBreakerStateForTests();
    delayNextRead = true;
    const scope = createDwellirCircuitScope(gatedDb, admission);
    const controller = new AbortController();

    const pending = runWithDwellirCircuitScope(scope, () =>
      requestJsonRpcAtUrl(
        dwellirUrl,
        { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
        { signal: controller.signal, maxRetries: 0 },
      ));

    await Promise.resolve();
    controller.abort(new Error("request cancelled during D1 admission"));
    const outcome = await pending;
    releaseRead();

    expect(outcome.status).toBe("control-error");
    if (outcome.status === "control-error") {
      expect(String(outcome.error)).toContain("request cancelled during D1 admission");
    }
  });

  it("isolates shared claimPromise aborts so caller A aborting leaves sibling caller B succeeding or failing over cleanly", async () => {
    let releaseClaimWrite!: () => void;
    const claimWriteGate = new Promise<void>((resolve) => { releaseClaimWrite = resolve; });
    const initial = openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10);
    const inner = makeCacheDb({ [CIRCUIT_KEY]: initial });
    const gatedDb = makeNoopD1({
      prepare: (sql: string) => {
        const innerStmt = inner.db.prepare(sql);
        const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
          ...stmt,
          bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
          first: <T>() => stmt.first<T>(),
          run: async () => {
            if (sql.includes("INSERT INTO cache") || sql.includes("UPDATE cache")) {
              await claimWriteGate;
            }
            return stmt.run();
          },
          all: <T>() => stmt.all<T>(),
        } as unknown as D1PreparedStatement);
        return wrap(innerStmt);
      },
    });

    const calledUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.includes("dwellir.com")) return new Response("service unavailable", { status: 503 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x99" });
    }));

    const admission = await admitDwellirRuntime(gatedDb);
    const scope = createDwellirCircuitScope(gatedDb, admission);
    const controllerA = new AbortController();
    const controllerB = new AbortController();

    const [resultA, resultB] = await runWithDwellirCircuitScope(scope, async () => {
      const pA = fetchEvmBlockNumber("ethereum", {
        chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
        signal: controllerA.signal,
        maxRetries: 0,
      }).then(() => "ok", (error: unknown) => `aborted:${String(error)}`);
      const pB = fetchEvmBlockNumber("ethereum", {
        chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
        signal: controllerB.signal,
        maxRetries: 0,
      });

      // Let both callers enter the shared half-open probe claim.
      await new Promise((resolve) => setTimeout(resolve, 10));
      controllerA.abort(new Error("caller-a-aborted"));
      releaseClaimWrite();
      return Promise.all([pA, pB]);
    });

    expect(resultA).toContain("caller-a-aborted");
    // Caller B was NOT aborted: it ran the Dwellir probe and failed over cleanly to Alchemy.
    expect(resultB).toBe(0x99);
    expect(calledUrls.some((url) => url.includes("dwellir.com"))).toBe(true);
    expect(calledUrls.some((url) => url.includes("alchemy.com"))).toBe(true);
  });

  it("preserves caller budget=1 across Dwellir circuit denial so incumbent failover runs", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(60) });
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    const calledUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calledUrls.push(url);
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x55" });
    }));

    let remainingBudget = 1;
    const beforeRequest = vi.fn(() => {
      if (remainingBudget <= 0) return false;
      remainingBudget--;
      return true;
    });

    const scope = createDwellirCircuitScope(db, { admitted: true, needsProbeClaim: false });
    const block = await runWithDwellirCircuitScope(scope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs, maxRetries: 0, beforeRequest }));

    expect(block).toBe(0x55);
    expect(remainingBudget).toBe(0);
    expect(beforeRequest).toHaveBeenCalledTimes(1);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain("alchemy.com");
  });

  it("revalidates Dwellir admission before retry attempt 2 and fails over immediately when circuit opened during attempt 1", async () => {
    vi.useFakeTimers();
    const { db } = fixtures.open();
    const chainRpcs = buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY });
    const calledUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.includes("dwellir.com")) {
        // Circuit opens in D1 while attempt 1 is in flight.
        await recordOutcome(db, CIRCUIT_SOURCE.DWELLIR_EVM, false, { openImmediately: true });
        throw new TypeError("socket hang up");
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x77" });
    }));

    const admission = await admitDwellirRuntime(db);
    const scope = createDwellirCircuitScope(db, admission);
    const pending = runWithDwellirCircuitScope(scope, () =>
      fetchEvmBlockNumber("ethereum", { chainRpcs, maxRetries: 1 }));
    await vi.runAllTimersAsync();
    const block = await pending;
    vi.useRealTimers();

    expect(block).toBe(0x77);
    expect(calledUrls.filter((url) => url.includes("dwellir.com"))).toHaveLength(1);
    expect(calledUrls.filter((url) => url.includes("alchemy.com"))).toHaveLength(1);
  });

  it("forbids closed-era scope promotion even if the circuit opens and cools down during the same job", async () => {
    const { db, sqlite } = fixtures.open();
    const admission = await admitDwellirRuntime(db);
    expect(admission).toEqual({ admitted: true, needsProbeClaim: false });
    const closedEraScope = createDwellirCircuitScope(db, admission);

    // Seed an open-past-cooldown circuit in D1 while the closed-era scope is still running.
    const pastCooldown = Math.floor(Date.now() / 1000) - CIRCUIT_PROBE_INTERVAL_SEC - 30;
    sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      CIRCUIT_KEY,
      JSON.stringify({
        state: "open",
        consecutiveFailures: CIRCUIT_OPEN_THRESHOLD,
        lastFailureAt: pastCooldown,
        lastSuccessAt: null,
        openedAt: pastCooldown,
        firstOpenedAt: pastCooldown,
      }),
      pastCooldown,
    );
    resetCircuitBreakerStateForTests();

    const calledUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calledUrls.push(url);
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x88" });
    }));

    const block = await runWithDwellirCircuitScope(closedEraScope, () =>
      fetchEvmBlockNumber("ethereum", {
        chainRpcs: buildChainRpcs(ALCHEMY_KEY, undefined, { dwellirApiKey: DWELLIR_KEY }),
        maxRetries: 0,
      }));

    expect(block).toBe(0x88);
    expect(closedEraScope.probeClaimed).toBe(false);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain("alchemy.com");
    expect((await getCircuitRecord(db, CIRCUIT_SOURCE.DWELLIR_EVM)).state).toBe("open");
  });

  it("drains pending claimPromise in flushDwellirCircuitScope and restores preClaimOpenedAt when no fetch started", async () => {
    let releaseClaimWrite!: () => void;
    const claimWriteGate = new Promise<void>((resolve) => { releaseClaimWrite = resolve; });
    const initial = openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 45);
    const initialOpenedAt = (JSON.parse(initial) as { openedAt: number }).openedAt;
    const inner = makeCacheDb({ [CIRCUIT_KEY]: initial });
    const gatedDb = makeNoopD1({
      prepare: (sql: string) => {
        const innerStmt = inner.db.prepare(sql);
        const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
          ...stmt,
          bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
          first: <T>() => stmt.first<T>(),
          run: async () => {
            if (sql.includes("UPDATE cache") && !inner.getWrites()) {
              await claimWriteGate;
            }
            return stmt.run();
          },
          all: <T>() => stmt.all<T>(),
        } as unknown as D1PreparedStatement);
        return wrap(innerStmt);
      },
    });

    const admission = await admitDwellirRuntime(gatedDb);
    const scope = createDwellirCircuitScope(gatedDb, admission);
    const controller = new AbortController();

    const pendingAdmit = runWithDwellirCircuitScope(scope, () => admitDwellirTransportRequest(controller.signal))
      .catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error("aborted-before-fetch"));
    expect(await pendingAdmit).toBeInstanceOf(Error);

    // Flush starts while claimPromise is STILL pending; releasing the gate lets flush drain it and restore preClaimOpenedAt.
    const flushPromise = flushDwellirCircuitScope(scope);
    releaseClaimWrite();
    const settled = await flushPromise;

    expect(scope.probeClaimed).toBe(true);
    expect(scope.physicalFetchStarted).toBe(false);
    expect(settled?.after).toMatchObject({ state: "open", openedAt: initialOpenedAt });
  });

  it("distinguishes aborted in-flight fetch (normal neutral, restarts cooldown) from pre-fetch abort (restores preClaimOpenedAt)", async () => {
    // 1. Aborted in-flight native fetch: physicalFetchStarted === true -> restarts cooldown (openedAt >= now).
    const initial = openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 60);
    const initialOpenedAt = (JSON.parse(initial) as { openedAt: number }).openedAt;
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: initial });
    const native = createDwellirNativeCapability(DWELLIR_KEY);
    const inFlightController = new AbortController();

    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      inFlightController.abort(new Error("aborted-in-flight"));
    })));

    const admission = await admitDwellirRuntime(db);
    const inFlightScope = createDwellirCircuitScope(db, admission);
    await expect(runWithDwellirCircuitScope(inFlightScope, () =>
      native.readJson("aptos", "", inFlightController.signal))).rejects.toThrow("aborted-in-flight");
    expect(inFlightScope.probeClaimed).toBe(true);
    expect(inFlightScope.physicalFetchStarted).toBe(true);
    const inFlightSettled = await flushDwellirCircuitScope(inFlightScope);
    expect(inFlightSettled?.after.state).toBe("open");
    expect(inFlightSettled?.after.openedAt).toBeGreaterThan(initialOpenedAt);

    // 2. Native abort before fetch starts after probe claim: physicalFetchStarted === false -> restores preClaimOpenedAt.
    const preFetchDb = makeCacheDb({ [CIRCUIT_KEY]: initial });
    const preFetchScope = createDwellirCircuitScope(preFetchDb.db, await admitDwellirRuntime(preFetchDb.db));
    const preFetchController = new AbortController();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await runWithDwellirCircuitScope(preFetchScope, async () => {
      // Claim probe first, then abort before native readJson starts fetch.
      expect(await admitDwellirTransportRequest()).toBe(true);
      preFetchController.abort(new Error("aborted-before-native-fetch"));
      await expect(native.readJson("aptos", "", preFetchController.signal)).rejects.toThrow("aborted-before-native-fetch");
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(preFetchScope.physicalFetchStarted).toBe(false);
    expect(preFetchScope.neutral).toBe(0);
    const preFetchSettled = await flushDwellirCircuitScope(preFetchScope);
    expect(preFetchSettled?.after).toMatchObject({ state: "open", openedAt: initialOpenedAt });
  });

  it("validates TRON /jsonrpc method shapes and treats TRON constant-call code/empty returns as neutral", async () => {
    const { db } = makeCacheDb({ [CIRCUIT_KEY]: openCircuitRow(CIRCUIT_PROBE_INTERVAL_SEC + 10) });
    const native = createDwellirNativeCapability(DWELLIR_KEY);

    // TRON eth_blockNumber returning {} instead of hex string is a failure, not success.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: {} })));
    const badBlockScope = createDwellirCircuitScope(db, await admitDwellirRuntime(db));
    await runWithDwellirCircuitScope(badBlockScope, () =>
      native.readJson("tron", "/jsonrpc", new AbortController().signal, undefined, {
        jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [],
      }));
    expect(badBlockScope.successes).toBe(0);
    expect(badBlockScope.failures).toBe(1);

    // TRON triggerconstantcontract with string result.code (no result.result boolean) or constant_result: [""] is neutral.
    const neutralDb = makeCacheDb();
    const neutralScope = createDwellirCircuitScope(neutralDb.db, await admitDwellirRuntime(neutralDb.db));
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ result: { code: "CONTRACT_VALIDATE_ERROR", message: "revert" } }))
      .mockResolvedValueOnce(Response.json({ result: { result: true }, constant_result: [""] })));
    await runWithDwellirCircuitScope(neutralScope, async () => {
      await native.readJson("tron", "/wallet/triggerconstantcontract", new AbortController().signal, undefined, { contract_address: "T1" });
      await native.readJson("tron", "/wallet/triggerconstantcontract", new AbortController().signal, undefined, { contract_address: "T1" });
    });
    expect(neutralScope.failures).toBe(0);
    expect(neutralScope.neutral).toBe(2);
  });
});
