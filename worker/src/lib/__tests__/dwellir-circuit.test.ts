import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CIRCUIT_OPEN_THRESHOLD, CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";
import { buildChainRpcs } from "../chain-registry";
import { CIRCUIT_SOURCE } from "../constants";
import {
  getCircuitRecord,
  recordOutcome,
  resetCircuitBreakerStateForTests,
} from "../circuit-breaker";
import {
  admitDwellirRuntime,
  classifyDwellirJsonRpcOutcome,
  classifyDwellirRpcError,
  createDwellirCircuitScope,
  flushDwellirCircuitScope,
  runWithDwellirCircuitScope,
  summarizeDwellirCircuitScope,
} from "../dwellir-circuit";
import { createDwellirNativeCapability } from "../dwellir-native";
import { fetchEvmBlockNumber, fetchEvmRpcBatch, type JsonRpcTransportOutcome } from "../evm-rpc";
import { makeNoopD1 } from "../../test-helpers/noop-d1";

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
            writes++;
            const [key, value, updatedAt] = args;
            rows.set(String(key), {
              value: String(value),
              updated_at: typeof updatedAt === "number" ? updatedAt : nowSec(),
            });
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

    expect(classifyDwellirJsonRpcOutcome({
      status: "response",
      response: okResponse,
      body: { id: 1, result: "0x10" },
      rows: new Map([[1, { result: "0x10" }]]),
      invalidRows: 0,
    })).toBe("success");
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
});
