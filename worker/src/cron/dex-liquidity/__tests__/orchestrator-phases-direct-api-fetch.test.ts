import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DexApiPool } from "../../../lib/dex-api-types";
import { makeDexApiFetchResult } from "../../../lib/dex-api-pool-shaping";
import { recordOutcomeSafe, shouldAttemptFetch } from "../../../lib/circuit-breaker";
import { boundedWindowWait } from "../../../lib/d1-overload-retry";
import type { DirectApiFetcher } from "../orchestrator-phases/direct-api";
import { buildAttemptedProtocolChains, buildDexDirectApiFetchers, runDirectApiFetchPhase } from "../orchestrator-phases/direct-api";
import { buildAuthoritativeStagedPoolConfirmationIndex } from "../orchestrator-phases/authoritative";
import { DIRECT_API_PROVIDER_TIMEOUT_MS } from "../direct-api-policy";
import { buildChainAddressKey } from "../../../lib/dex-liquidity-token-resolution";

const defaultLookups = { chainAddressToId: new Map([["ethereum:0xtracked", "usdc-circle"]]), symbolToChainScopedIds: new Map<string, Map<string, string[]>>(), contractMetaByChainAddress: new Map() };
type MockCircuitRecord = { state: "closed" | "open" | "half-open"; consecutiveFailures: number; lastFailureAt: number | null; lastSuccessAt: number | null; openedAt: number | null };
const circuitStore = vi.hoisted(() => ({ nowSec: 1_800_000_000, records: new Map<string, MockCircuitRecord>() }));
vi.mock("../../../lib/circuit-breaker", () => {
  const defaultRecord = (): MockCircuitRecord => ({ state: "closed", consecutiveFailures: 0, lastFailureAt: null, lastSuccessAt: null, openedAt: null }); const cloneRecord = (record: MockCircuitRecord): MockCircuitRecord => ({ ...record });
  return {
    getCircuitRecord: vi.fn(async (_db: D1Database, source: string) => cloneRecord(circuitStore.records.get(source) ?? defaultRecord())),
    shouldAttemptFetch: vi.fn(async (_db: D1Database, source: string) => (circuitStore.records.get(source) ?? defaultRecord()).state !== "open"),
    recordOutcomeSafe: vi.fn(async (_db: D1Database, source: string, success: boolean) => {
      const current = cloneRecord(circuitStore.records.get(source) ?? defaultRecord());
      const after: MockCircuitRecord = success
        ? { ...current, state: "closed", consecutiveFailures: 0, lastSuccessAt: circuitStore.nowSec, openedAt: null }
        : { ...current, state: "open", consecutiveFailures: current.consecutiveFailures + 1, lastFailureAt: circuitStore.nowSec, openedAt: circuitStore.nowSec };
      circuitStore.records.set(source, after); return { before: current, after: cloneRecord(after) };
    }),
  };
});
const makeFetcher = (name: string, fn: DirectApiFetcher["fn"]): DirectApiFetcher => ({ name, circuitKey: `${name.toLowerCase()}-circuit`, normalizedProtocol: name.toLowerCase(), supportedChains: ["testnet"], censusScope: "exhaustive", fn });
const makeDeferred = (): { promise: Promise<void>; resolve: () => void } => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = () => r(); }); return { promise, resolve }; };
const runPhase = (fetchers: DirectApiFetcher[], signal?: AbortSignal) => runDirectApiFetchPhase({} as D1Database, fetchers, defaultLookups, signal);

describe("runDirectApiFetchPhase", () => {
  it.each(["success", "partial", "failed", "circuit-open", "exception"] as const)("returns one admitted envelope for %s", async (outcome) => {
    const counts = { rawPoolCount: 0, retainedPoolCount: 0, skippedInvalidUnitCount: 0, skippedUntrackedCount: 0 };
    if (outcome === "circuit-open") circuitStore.records.set("fixture-circuit", { state: "open", consecutiveFailures: 1, lastFailureAt: 1_800_000_000, lastSuccessAt: null, openedAt: 1_800_000_000 });
    const phase = await runPhase([makeFetcher("fixture", async () => {
      if (outcome === "exception") throw new Error("unavailable");
      return makeDexApiFetchResult([], { ok: outcome !== "failed", degraded: outcome === "partial" || outcome === "failed", errors: [] });
    })]);
    const failed = outcome !== "success" && outcome !== "partial";
    expect(phase).toEqual({
      results: [{ name: "fixture", circuitKey: "fixture-circuit", normalizedProtocol: "fixture", supportedChains: ["testnet"],
        censusScope: outcome === "circuit-open" || outcome === "exception" ? "bounded-sample" : "exhaustive",
        result: makeDexApiFetchResult([], { ok: !failed, degraded: outcome !== "success", errors: outcome === "exception" ? ["Provider dex-direct-api:fixture failed: unavailable"] : outcome === "circuit-open" ? ["circuit open"] : [] }),
        ...(outcome === "success" ? { authoritativeExactPoolKeys: new Set<string>() } : {}), counts, measuredExecutionPools: [] }],
      pools: [], measuredExecutionPools: [], counts, failedSources: failed ? ["fixture-circuit"] : [],
      degradedSources: outcome === "partial" ? ["fixture-circuit"] : [], attemptedProtocolChains: ["fixture:testnet"],
      fallbackSignals: outcome === "success" ? [] : [`fixture-circuit-${outcome === "failed" ? "unavailable" : outcome}`],
      sourceWarnings: outcome === "exception" ? ["fixture-circuit: Provider dex-direct-api:fixture failed: unavailable"] : [], circuitEvents: outcome === "failed" || outcome === "exception" ? [{ circuitKey: "fixture-circuit", from: "closed", to: "open", at: 1_800_000_000 }] : [],
    });
  });
  beforeEach(() => {
    circuitStore.records.clear(); vi.clearAllMocks();
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it("passes the job's overload bound and signal to each circuit read", async () => {
    const retry = { waitOutResourceWindow: true, windowWaitLimitMs: 1 }, { signal } = new AbortController();
    await runDirectApiFetchPhase({} as D1Database, [makeFetcher("fixture", async () => okRes())], defaultLookups, signal, retry);
    expect(shouldAttemptFetch).toHaveBeenCalledWith(expect.anything(), "fixture-circuit", { retry, signal });
  });

  it("stops the phase when the job aborts during a circuit read's overload wait", async () => {
    vi.useFakeTimers();
    try {
      const { shouldAttemptFetch: real } = await vi.importActual<typeof import("../../../lib/circuit-breaker")>("../../../lib/circuit-breaker");
      vi.mocked(shouldAttemptFetch).mockImplementationOnce(real);
      const prepare = vi.fn(() => { throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window"); });
      const controller = new AbortController(), fn = vi.fn(async () => okRes());
      const pending = runDirectApiFetchPhase({ prepare } as unknown as D1Database, [makeFetcher("fixture", fn)], defaultLookups,
        controller.signal, boundedWindowWait(Date.now() + 60_000)).catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort(new Error("lease lost"));
      expect(await pending).toBe("lease lost");
      await vi.advanceTimersByTimeAsync(15_000);
      expect([prepare.mock.calls.length, fn.mock.calls.length]).toEqual([1, 0]);
      expect(recordOutcomeSafe).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  const okRes = (pools: DexApiPool[] = [], o: Partial<Parameters<typeof makeDexApiFetchResult>[1]> = {}) =>
    makeDexApiFetchResult(pools, { ok: true, degraded: false, errors: [], ...o });

  it("keeps provider read clocks separate from quote observation clocks", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000); const pool: DexApiPool = { source: "balancer", chain: "ethereum", poolAddress: "0xpool", poolType: "balancer-stable", tokens: [{ address: "0xtracked", symbol: "USDC", decimals: 6 }, { address: "0xquote", symbol: "QUOTE", decimals: 6 }], price: 1, tvlUsd: 1e6, volume24hUsd: null, feeRate: null, balances: null };
    const phase = await runPhase([
      makeFetcher("first", async () => { now.mockReturnValue(1_700_000_100_000); return okRes([pool]); }),
      makeFetcher("second", async () => okRes([{ ...pool, poolAddress: "0xdated", priceObservedAt: 1_699_978_400 }, { ...pool, poolAddress: "0xundated", priceObservedAt: undefined }])),
    ]);
    expect(phase.results.map((e) => e.result.pools.map((q) => [q.readStartedAtSec, q.priceObservedAt]))).toEqual([[[1_700_000_000, undefined]], [[1_700_000_100, 1_699_978_400], [1_700_000_100, undefined]]]);
  });

  it.each([{ declared: "bounded-sample" as const, reported: "exhaustive" as const }, { declared: "exhaustive" as const, reported: "bounded-sample" as const }])("cannot upgrade a bounded census ($declared declaration, $reported result)", async ({ declared, reported }) => {
    const fetcher = { ...makeFetcher("census", async () => ({ ...okRes(), censusScope: reported })), censusScope: declared }; expect((await runPhase([fetcher])).results[0].censusScope).toBe("bounded-sample");
  });

  it("withholds authority from an untyped adapter with an omitted census declaration", async () => {
    const fetcher = makeFetcher("undeclared", async () => ({ ...okRes(), censusScope: "exhaustive" })); Reflect.deleteProperty(fetcher, "censusScope"); expect((await runPhase([fetcher])).results[0].censusScope).toBe("bounded-sample");
  });

  it("runs providers serially and completes each before starting the next", async () => {
    const names = ["one", "two", "three", "four"], starts = names.map(makeDeferred), releases = names.map(makeDeferred), started: string[] = [];
    const fetchers = names.map((name, i) => makeFetcher(name, async () => {
      started.push(name); starts[i].resolve(); await releases[i].promise; return okRes();
    }));
    const pending = runPhase(fetchers);
    try {
      for (let i = 0; i < names.length; i++) {
        await starts[i].promise; expect(started).toEqual(names.slice(0, i + 1)); releases[i].resolve();
      }
      const res = await pending; expect([res.results.map((e) => e.name), res.failedSources, res.fallbackSignals]).toEqual([names, [], []]);
    } finally { releases.forEach((r) => r.resolve()); await pending; }
  });

  it("compacts each provider before starting the next while retaining raw counts and exact-key evidence", async () => {
    const rawPoolCount = 4, trackedAddress = "0x1111111111111111111111111111111111111111"; const hex = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
    const makePool = (i: number, tracked: boolean): DexApiPool => ({ source: "balancer", chain: "ethereum", poolAddress: hex(i), poolType: "balancer-stable", tokens: [{ address: tracked ? trackedAddress : hex(i + 1e3), symbol: tracked ? "TRACKED" : "UNKNOWN", decimals: 6 }, { address: hex(i + 2e3), symbol: "QUOTE", decimals: 6 }], price: 1, tvlUsd: 1e6, volume24hUsd: 5e4, feeRate: null, balances: [5e5, 5e5] });
    const pagination = { state: "partial" as const, headRefreshed: true, pagesFetched: 50, cursor: "next", cycleCompleted: false }; const firstResult = okRes([makePool(1, true), ...Array.from({ length: rawPoolCount - 1 }, (_, i) => makePool(i + 2, false))], { pagination });
    firstResult.physicalPoolCensus = { exactPoolKeys: ["base:0xtail"], incompleteChains: ["base"] }; const lookups = { chainAddressToId: new Map([[buildChainAddressKey("ethereum", trackedAddress), "tracked-stablecoin"]]), symbolToChainScopedIds: new Map(), contractMetaByChainAddress: new Map() };
    let poolsAtSecond: number | undefined; const phase = await runDirectApiFetchPhase({} as D1Database, [{ ...makeFetcher("first", async () => firstResult), supportedChains: ["ethereum", "base"] }, makeFetcher("second", async () => { poolsAtSecond = firstResult.pools.length; return okRes(); })], lookups); const auth = buildAuthoritativeStagedPoolConfirmationIndex(phase.results);
    expect([phase.counts, poolsAtSecond, phase.results[1]?.result.ok, phase.failedSources, phase.pools.map((p) => p.poolAddress), phase.results[0]?.result.pagination]).toEqual([{ rawPoolCount, retainedPoolCount: 1, skippedInvalidUnitCount: 0, skippedUntrackedCount: rawPoolCount - 1 }, 1, true, [], [hex(1)], pagination]);
    expect(auth.enforcedChainsByProtocol.get("first")).toEqual(new Set(["ethereum"])); expect(auth.confirmedExactKeysByProtocol.get("first")).toContain(`ethereum:${hex(4)}`);
  });

  it("skips an open provider circuit without invoking its fetcher", async () => {
    circuitStore.records.set("blocked-circuit", { state: "open", consecutiveFailures: 3, lastFailureAt: 1_799_999_900, lastSuccessAt: null, openedAt: 1_799_999_900 }); const fn = vi.fn(async () => okRes()); const r = await runPhase([makeFetcher("blocked", fn)]); expect(fn).not.toHaveBeenCalled();
    expect([r.failedSources, r.fallbackSignals, r.results[0]?.result.errors]).toEqual([["blocked-circuit"], ["blocked-circuit-circuit-open"], ["circuit open"]]); expect(recordOutcomeSafe).not.toHaveBeenCalled();
  });

  it("records thrown provider failures and keeps them non-fatal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); const r = await runPhase([makeFetcher("broken", async () => { throw new Error("upstream broke"); })]);
    expect([r.failedSources, r.fallbackSignals, r.circuitEvents, r.results[0]?.result.errors]).toEqual([["broken-circuit"], ["broken-circuit-exception"], [{ circuitKey: "broken-circuit", from: "closed", to: "open", at: 1_800_000_000 }], ["Provider dex-direct-api:broken failed: upstream broke"]]); expect(warn).toHaveBeenCalledOnce();
  });

  it("records the outer provider timeout as a circuit failure", async () => {
    vi.useFakeTimers(); const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const started = makeDeferred();
      const pending = runPhase([makeFetcher("slow", async (sig) => {
        started.resolve(); return await new Promise((_, rej) => sig?.addEventListener("abort", () => rej(sig.reason), { once: true }));
      })]);
      await started.promise; await vi.advanceTimersByTimeAsync(DIRECT_API_PROVIDER_TIMEOUT_MS); const r = await pending; expect([r.failedSources, r.fallbackSignals]).toEqual([["slow-circuit"], ["slow-circuit-exception"]]); expect(r.circuitEvents[0]).toMatchObject({ circuitKey: "slow-circuit", from: "closed", to: "open" });
      expect(r.results[0]?.result.errors[0]).toContain(`provider dex-direct-api:slow timed out after ${DIRECT_API_PROVIDER_TIMEOUT_MS}ms`); expect(warn).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each(["throw", "failure", "success"])("rethrows a parent abort without recording a provider failure (%s)", async (outcome) => {
    const controller = new AbortController(), started = makeDeferred();
    const pending = runPhase([makeFetcher("aborted", async (sig) => {
      started.resolve(); await new Promise<void>((res, rej) => sig?.addEventListener("abort", () => outcome === "throw" ? rej(sig.reason) : res(), { once: true })); return okRes([], { ok: outcome === "success", degraded: outcome === "failure" });
    })], controller.signal);
    await started.promise; controller.abort(new Error("cron aborted")); await expect(pending).rejects.toThrow("cron aborted"); expect(recordOutcomeSafe).not.toHaveBeenCalled();
  });

  it.each([
    ["warning-only", { ok: true, degraded: false, errors: [], warnings: ["enrichment failed"] }, [], [], []],
    ["partially usable", { ok: true, degraded: true, errors: ["page 2 returned 503"], warnings: ["page 1 skipped 1 row"] }, [], ["source-circuit"], ["source-circuit-partial"]],
    ["partial without chain detail", { ok: true, degraded: true, errors: [], warnings: [] }, [], ["source-circuit"], ["source-circuit-partial"]],
    ["unavailable", { ok: false, degraded: true, errors: ["all pages returned 503"], warnings: [] }, ["source-circuit"], [], ["source-circuit-unavailable"]],
  ])("classifies a %s direct API result", async (_label, outcome, failedSources, degradedSources, fallbackSignals) => {
    const r = await runPhase([makeFetcher("source", async () => makeDexApiFetchResult([], outcome))]); expect(r).toMatchObject({ failedSources, degradedSources, fallbackSignals }); expect(r.sourceWarnings).toEqual([...outcome.warnings, ...outcome.errors].map((m) => `source-circuit: ${m}`)); expect(r.results[0]?.result).toMatchObject({ errors: outcome.errors, warnings: outcome.warnings });
    expect(recordOutcomeSafe).toHaveBeenCalledWith(expect.anything(), "source-circuit", outcome.ok);
  });

  it("names the chain that failed inside an otherwise usable source", async () => {
    const base: DirectApiFetcher = { name: "PancakeSwap", circuitKey: "pancakeswap-api", normalizedProtocol: "pancakeswap", supportedChains: ["bsc", "ethereum", "base"], censusScope: "bounded-sample", fn: async () => makeDexApiFetchResult([], { ok: true, degraded: true, errors: ["bsc: timeout"], degradedChains: ["bsc"] }) };
    const gap = async () => new Set([{ chain: "base" } as DexApiPool]); const run = (o: Partial<DirectApiFetcher>) => runPhase([{ ...base, ...o }]);
    const result = await run({}); expect([result.failedSources, result.degradedSources, result.fallbackSignals, result.attemptedProtocolChains]).toEqual([[], ["pancakeswap-api:bsc"], ["pancakeswap-api-partial"], ["pancakeswap:bsc", "pancakeswap:ethereum", "pancakeswap:base"]]);
    expect((await run({ boundValues: gap })).degradedSources).toEqual(["pancakeswap-api:bsc", "pancakeswap-api:base"]); expect((await run({ fn: async () => makeDexApiFetchResult([], { ok: true, degraded: false, errors: [] }), boundValues: gap })).degradedSources).toEqual(["pancakeswap-api:base"]);
    expect((await run({ fn: async () => makeDexApiFetchResult([], { ok: true, degraded: true, errors: ["x"] }), boundValues: gap })).degradedSources).toEqual(["pancakeswap-api"]);
    const inv = [{ source: "aerodrome-slipstream" as const, chain: "base", poolAddress: "0x0000000000000000000000000000000000000009" as `0x${string}`, tokenAddresses: ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002"] as const }]; const withInv = async () => makeDexApiFetchResult([], { ok: true, degraded: false, errors: [], confirmedPricingOnlyInvalidations: inv });
    expect((await run({ fn: withInv })).confirmedPricingOnlyInvalidations).toEqual(inv); expect((await run({ fn: withInv, boundValues: async () => { throw new Error("independent-token-prices-unavailable"); } })).confirmedPricingOnlyInvalidations).toEqual(inv);
    circuitStore.records.clear(); const down = await run({ fn: async () => makeDexApiFetchResult([], { ok: false, degraded: true, errors: ["bsc: down"], degradedChains: ["bsc"] }) }); expect([down.failedSources, down.degradedSources]).toEqual([["pancakeswap-api"], []]);
  });

  it("keys attempted coverage by the pool source family each adapter emits", () => {
    const fetchers = buildDexDirectApiFetchers({ db: {} as D1Database, graphApiKey: "graph-key", chainAddressToId: new Map(), symbolToChainScopedIds: new Map(), stablecoinPriceById: new Map() });
    expect(fetchers.map(({ name, circuitKey, censusScope }) => [name, circuitKey, censusScope])).toEqual([
      ["Fluid", "fluid-dex-api", "bounded-sample"],
      ["PancakeSwap", "pancakeswap-api", "exhaustive"],
      ["Meteora", "meteora-api", "bounded-sample"],
      ["Raydium", "raydium-api", "exhaustive"],
      ["Orca", "orca-api", "exhaustive"],
      ["Aerodrome Slipstream", "aerodrome-slipstream-api", "bounded-sample"],
      ["Uniswap V3 BSC shadow", "uniswap-v3-bsc-shadow", "bounded-sample"],
      ["Aero Slipstream", "aero-slipstream-api", "bounded-sample"],
      ["Aero Basic", "aero-basic-api", "bounded-sample"],
      ["TON DEX", "ton-dex-api", "bounded-sample"],
    ]);

    // Slipstream and CLMM adapters emit a `source` that differs from their
    // normalized protocol; attempted keys must match the counts that
    // `acceptedByProtocolChain` records for the same pools.
    const attempted = buildAttemptedProtocolChains(fetchers); expect(attempted).toEqual(expect.arrayContaining(["pancakeswap:ethereum", "pancakeswap:base", "aerodrome-slipstream:base", "raydium:solana", "orca:solana", "uniswap-v3-shadow:bsc", "aero-slipstream:base", "aero-slipstream:robinhood", "aero-slipstream:ink", "aero-slipstream:elysium", "aero-basic:arc", "aero-basic:ink", "aero-basic:elysium", "stonfi:ton", "dedust:ton"]));
    // The BSC subgraph is not fetched; claiming it would zero its telemetry
    // every run and let the census veto staged BSC Pancake pools.
    expect(attempted).not.toContain("pancakeswap:bsc");
  });
});
