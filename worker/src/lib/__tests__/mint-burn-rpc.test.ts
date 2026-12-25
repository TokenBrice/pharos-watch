import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChainRpcs, type RpcEndpoint } from "../chain-registry";
import { createBudget } from "../evm-logs";
import { fetchMintBurnLogs, fetchMintBurnLogsMultiAddress, getMintBurnFinalizedHead, hasAdmittedMintBurnRpc, mintBurnRpcEndpoints, resolveMintBurnBlockTimestamps } from "../mint-burn-pipeline/rpc";
import { createMintBurnLogIdentityValidator } from "../mint-burn-log-identity";
import { syncMintBurnConfigWithRetries } from "../../cron/mint-burn/scan-with-retry";
import { fetchConservationBoundaries, getMintBurnConservationEligibility, getMintBurnConservationRuntimeEntry } from "../mint-burn-conservation";
import { MINT_BURN_CONFIGS } from "../mint-burn-contracts";
import { classifyBridgeBurnRows } from "../mint-burn-pipeline/classification";
import type { MintBurnRow } from "../mint-burn-pipeline/types";
import * as credits from "../rpc-provider-budget";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { syncMintBurnConfig } from "../../cron/mint-burn/sync-config";
import { runMintBurnConfigPhase } from "../../cron/mint-burn/run-configs";
import { loadMintBurnChainContexts } from "../../cron/mint-burn/chain-context";
import { DWELLIR_CHAINS } from "@shared/lib/dwellir-chains";
import type { AlchemyLogEntry } from "../alchemy-logs";
import { parseMintBurnLogs } from "../mint-burn-pipeline/parse";
import { MINT_BURN_TRANSFER_TOPIC } from "../mint-burn-log-identity";
import { buildAlchemyUrl } from "../alchemy-logs";
import type { DatabaseSync } from "node:sqlite";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { makeMintBurnConfig } from "../../test-helpers/__shared/mint-burn-config";
import { hasMintBurnScanCoverage, mintBurnScanFingerprint, type MintBurnScanCoverage } from "../mint-burn-pipeline/scan-coverage";
import { mintBurnConfigKey } from "../mint-burn-contract-identity";
import { upsertMintBurnSyncState } from "../mint-burn-pipeline/sync-state";

type Call = { id: number; method: string; params: unknown[] };
const word = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;
const RECENT_TIMESTAMP = Math.floor(Date.now() / 1000) - 60;
const RECENT_TIMESTAMP_HEX = `0x${RECENT_TIMESTAMP.toString(16)}`;
const unavailable = { error: { code: -32602, message: "provider unavailable" } };
function logRange(call: Call): { fromBlock: string; toBlock: string } {
  const range = call.params[0];
  if (!range || typeof range !== "object" || !("fromBlock" in range) || typeof range.fromBlock !== "string"
    || !("toBlock" in range) || typeof range.toBlock !== "string") throw new Error("invalid-test-log-range");
  return { fromBlock: range.fromBlock, toBlock: range.toBlock };
}
function recorder(answer: (url: string, call: Call) => object) {
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    const payload = JSON.parse(String(options.body)) as Call | Call[];
    const respond = (call: Call) => ({ jsonrpc: "2.0", id: call.id, ...answer(url, call) });
    return new Response(JSON.stringify(Array.isArray(payload) ? payload.map(respond) : respond(payload)));
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function admitted(chainId = "base"): readonly RpcEndpoint[] {
  return mintBurnRpcEndpoints(chainId, "alchemy-test", buildChainRpcs("alchemy-test", undefined, { dwellirApiKey: "dwellir-test" }));
}

function makeMintLog(address: string, decimals: number, blockNum: number, idx: number, hashOffset: number, txOffset: number): AlchemyLogEntry {
  return {
    address, topics: [MINT_BURN_TRANSFER_TOPIC, word(0), word(idx + 1)],
    data: `0x${(1_000n * 10n ** BigInt(decimals)).toString(16).padStart(64, "0")}`,
    blockNumber: `0x${blockNum.toString(16)}`, blockHash: word(hashOffset + idx),
    transactionHash: word(txOffset + idx), transactionIndex: "0x0", logIndex: "0x0", removed: false,
  };
}
const emptyPriceCtx = () => ({ priceObservations: new Map(), priceHistory: new Map() });
function baseSyncInput(overrides: Partial<Parameters<typeof syncMintBurnConfig>[0]> & Pick<Parameters<typeof syncMintBurnConfig>[0], "db" | "config" | "key" | "fromBlock" | "scanTo" | "chainHead" | "rpcEndpoints">): Parameters<typeof syncMintBurnConfig>[0] {
  return {
    tier: "critical", configBudgetLimit: 60, runTimestamp: RECENT_TIMESTAMP + 60,
    priceContext: emptyPriceCtx(), chainTimestampCache: new Map(), txContextCache: new Map(), affectedHours: new Map(),
    ...overrides,
  };
}

describe("mint/burn EVM response identity", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const config = MINT_BURN_CONFIGS.find((entry) => entry.stablecoinId === "dai-makerdao")!;
  const mint = config.events.find((event) => event.direction === "mint")!;
  const topics = [{ index: 0, value: mint.topicHash }, mint.filterTopic!];
  const endpoints = mintBurnRpcEndpoints("ethereum", "alchemy-test");
  const validLog = (): AlchemyLogEntry => ({ address: config.contractAddress,
    topics: [MINT_BURN_TRANSFER_TOPIC, word(0), word(1)],
    data: `0x${(20_000n * 10n ** BigInt(config.decimals)).toString(16).padStart(64, "0")}`,
    blockNumber: "0x66", blockHash: word(12), transactionHash: word(20),
    transactionIndex: "0x0", logIndex: "0x0", removed: false });

  it.each(["removed", "emitter", "direction", "topic0", "range", "duplicate", "block-hash"])(
    "fences and retries %s corruption without a supported conservation law", async (kind) => {
      expect(getMintBurnConservationEligibility(config).supported).toBe(false);
      const log = validLog();
      const logs = [log];
      if (kind === "removed") log.removed = true;
      if (kind === "emitter") log.address = `0x${"1".repeat(40)}`;
      if (kind === "direction") log.topics = [mint.topicHash, word(1), word(0)];
      if (kind === "topic0") log.topics[0] = word(99);
      if (kind === "range") log.blockNumber = "0x67";
      if (kind === "duplicate") logs.push({ ...log, data: word(1) });
      if (kind === "block-hash") logs.push({ ...log, transactionHash: word(21), blockHash: word(13) });
      let corrupted = true;
      recorder((_, call) => {
        if (call.method === "eth_getLogs") {
          const filter = call.params[0] as { topics: (string | null)[] };
          return { result: filter.topics[1] === word(0) ? corrupted ? logs : [validLog()] : [] };
        }
        return { result: { number: call.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: word(12) } };
      });
      const input = baseSyncInput({
        db: mockD1([{ match: "cache", rows: [] }, { match: "mint_burn_events", rows: [] },
          { match: "mint_burn_supply_proof_configs", rows: [] }, { match: "mint_burn_supply_proofs", rows: [] }]),
        config, key: "dai-identity", fromBlock: 101, scanTo: 102, chainHead: 102, rpcEndpoints: endpoints,
      });
      const failed = await syncMintBurnConfig(input);
      expect(failed.newLastBlock).toBeNull();
      expect(failed.scanCoverage).toBeUndefined();
      expect(failed.summary.rowsParsed).toBe(0);
      expect(failed.summary.eventCoverage.find((coverage) => coverage.eventDef.includes(":mint")))
        .toMatchObject({ complete: false, scannedToBlock: 100 });
      expect(failed.summary.sourceFailureReason).toBe(kind === "duplicate" ? "conflicting-duplicate-log"
        : kind === "block-hash" ? "inconsistent-log-block-hash" : "invalid-raw-log");
      corrupted = false;
      const retry = await syncMintBurnConfig(input);
      expect(retry.newLastBlock).toBe(102);
      expect(retry.scanCoverage).toMatchObject({ fromBlock: 101, toBlock: 102 });
      expect(retry.summary.rowsParsed).toBe(1);
    });

  it("rejects conflicting identities across directional queries", async () => {
    const prior = validLog();
    const burn = { ...prior, topics: [mint.topicHash, word(1), word(0)] };
    recorder(() => ({ result: [burn] }));
    const fetched = await fetchMintBurnLogs(endpoints, config.contractAddress,
      [{ index: 0, value: mint.topicHash }, { index: 2, value: word(0) }],
      101, 102, createBudget(20), undefined, { priorLogs: [prior] });
    expect(fetched).toMatchObject({ logs: [], complete: false, scannedToBlock: 100,
      failureReason: "conflicting-duplicate-log" });
  });

  it("deduplicates clean identities before parsing a standard event", async () => {
    recorder(() => ({ result: [validLog(), validLog()] }));
    const fetched = await fetchMintBurnLogs(endpoints, config.contractAddress, topics, 101, 102, createBudget(20));
    expect(fetched).toMatchObject({ complete: true, scannedToBlock: 102 });
    expect(fetched!.logs).toHaveLength(1);
    const parsed = parseMintBurnLogs(config, mint, fetched!.logs, new Map([[102, RECENT_TIMESTAMP]]),
      { priceObservations: new Map(), priceHistory: new Map() });
    expect(parsed.rows).toMatchObject([{ direction: "mint", amount: 20_000, flow_type: "standard" }]);
  });
});

describe("mint/burn ordered RPC fallback", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each(["ethereum", "arbitrum", "base"])("keeps unadmitted %s contexts and 50k windows byte-identical", async (chain) => {
    const endpoint = mintBurnRpcEndpoints(chain, "alchemy-test");
    const registry = mintBurnRpcEndpoints(chain, "alchemy-test", buildChainRpcs("alchemy-test"));
    expect(JSON.stringify(registry)).toBe(JSON.stringify(endpoint));
    const fetcher = recorder(() => ({ result: [] }));
    const budget = createBudget(20);
    expect(await fetchMintBurnLogs(endpoint, "0xabc", [], 1, 50_000, budget)).toMatchObject({ complete: true, calls: 1 });
    expect(budget.count).toBe(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).params[0]).toMatchObject({ fromBlock: "0x1", toBlock: "0xc350" });
  });

  it.each(["ethereum", "base", "arbitrum"])("falls back from Dwellir to incumbent Alchemy on %s", async (chain) => {
    const endpoints = admitted(chain);
    expect(endpoints.map((endpoint) => endpoint.operator)).toEqual(["dwellir", "alchemy"]);
    const meter = vi.spyOn(credits, "recordDwellirCredits");
    const fetcher = recorder((url, call) => call.method === "eth_blockNumber" ? { result: "0xc350" }
      : url === endpoints[0].url ? unavailable : { result: [] });
    const budget = createBudget(20);
    expect(await fetchMintBurnLogs(endpoints, "0xabc", [], 1, 50_000, budget))
      .toMatchObject({ complete: true, scannedToBlock: 50_000, calls: 2 });
    const pages = fetcher.mock.calls.map(([, options]) => JSON.parse(String(options.body)) as Call)
      .filter((call) => call.method === "eth_getLogs").map(logRange);
    expect(pages.map((page) => Number(page.toBlock) - Number(page.fromBlock) + 1)).toEqual([10_000, 50_000]);
    expect(budget.count).toBe(4);
    expect(meter.mock.calls).toEqual([[1], [1]]);
    expect(new Headers(fetcher.mock.calls[0][1].headers).get("X-Api-Key")).toBe("dwellir-test");
    expect(new Headers(fetcher.mock.calls[2][1].headers).get("X-Api-Key")).toBeNull();
  });

  it.each(["ethereum", "arbitrum", "base"])("keeps successful %s scans Dwellir-only with 10k pages", async (chain) => {
    const endpoints = admitted(chain);
    const meter = vi.spyOn(credits, "recordDwellirCredits");
    const fetcher = recorder((_, call) => ({ result: call.method === "eth_blockNumber" ? "0xc350" : [] }));
    expect(await fetchMintBurnLogs(endpoints, "0xabc", [], 1, 50_000, createBudget(20)))
      .toMatchObject({ complete: true, scannedToBlock: 50_000, calls: 5 });
    expect(fetcher.mock.calls.every(([url]) => url === endpoints[0].url)).toBe(true);
    expect(meter).toHaveBeenCalledTimes(6);
  });

  it("reuses preferred head, isolates lagging fallback head, and preserves partial frontier across provider switches", async () => {
    const eth = admitted("ethereum"), ethHeads = new Map<string, number>(), b1 = createBudget(1000);
    const f1 = recorder((_, c) => ({ result: c.method === "eth_blockNumber" ? "0xc350" : [] }));
    for (let i = 0; i < 130; i++) expect(await fetchMintBurnLogs(eth, "0xabc", [], 1, 50_000, b1, undefined, { endpointHeads: ethHeads })).toMatchObject({ complete: true, scannedToBlock: 50_000 });
    expect([b1.count, f1.mock.calls.filter(([, o]) => (JSON.parse(String(o.body)) as Call).method === "eth_blockNumber").length, f1.mock.calls.every(([u]) => u === eth[0].url)]).toEqual([651, 1, true]);

    const base = admitted(), baseHeads = new Map<string, number>([[base[0].url, 50_000]]);
    const f2 = recorder((u, c) => c.method === "eth_blockNumber" ? { result: "0xc2ec" } : u === base[0].url ? unavailable : { result: [] });
    const b2 = createBudget(25);
    for (let i = 0; i < 2; i++) expect(await fetchMintBurnLogs(base, "0xabc", [], 49_000, 50_000, b2, undefined, { endpointHeads: baseHeads })).toMatchObject({ complete: false, scannedToBlock: 49_900, failureReason: "provider-head-lag" });
    expect([baseHeads.get(base[0].url), baseHeads.get(base[1].url), f2.mock.calls.filter(([, o]) => (JSON.parse(String(o.body)) as Call).method === "eth_blockNumber").length]).toEqual([50_000, 49_900, 1]);

    const f3 = recorder((u, c) => c.method === "eth_blockNumber" ? { result: "0xc350" } : u === base[0].url && Number(logRange(c).fromBlock) === 1 ? { result: [] } : unavailable);
    expect(await fetchMintBurnLogs(base, "0xabc", [], 1, 50_000, createBudget(20))).toMatchObject({ complete: false, scannedToBlock: 10_000 });
    expect(f3.mock.calls.map(([, o]) => JSON.parse(String(o.body)) as Call).filter((c) => c.method === "eth_getLogs").map((c) => Number(logRange(c).fromBlock))).toEqual([1, 10_001, 10_001]);
  });

  it.each(["ethereum", "arbitrum", "base"])("does not advance %s's finalized scan cursor past a lagging fallback head", async (chain) => {
    const endpoints = admitted(chain);
    const fallbackHead = 49_900;
    const fetcher = recorder((url, call) => {
      if (call.method === "eth_blockNumber") {
        return { result: `0x${(url === endpoints[0].url ? 50_000 : fallbackHead).toString(16)}` };
      }
      if (call.method === "eth_getBlockByNumber" && url === endpoints[1].url) {
        return { result: { number: call.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: word(12) } };
      }
      // This provider would silently accept a future toBlock and return empty logs.
      return url === endpoints[0].url ? unavailable : { result: [] };
    });
    const config = MINT_BURN_CONFIGS.find((config) => config.chain.chainId === chain)!;
    const input = baseSyncInput({
      db: mockD1([{ match: "INSERT INTO cache", rows: [] }]), config, key: `${chain}-fixture`,
      fromBlock: 1, scanTo: 50_000, chainHead: 50_000, rpcEndpoints: endpoints,
    });
    const result = await syncMintBurnConfig(input);
    // A partial provider frontier alone is not proof, even when its head is safe.
    expect(result.newLastBlock).toBeNull();
    expect(result.scanCoverage).toBeUndefined();
    expect(result.summary.advanceReason).toBe("scan-coverage-unproven");
    expect(result.summary.coverageFrontier).toBe(fallbackHead);
    expect(result.summary.eventCoverage.every((coverage) => !coverage.complete && coverage.scannedToBlock === fallbackHead)).toBe(true);
    // A fully re-scanned range ending at that head can advance with real headers.
    const retry = await syncMintBurnConfig({ ...input, scanTo: fallbackHead });
    expect(retry.newLastBlock).toBe(fallbackHead);
    expect(retry.scanCoverage).toMatchObject({ fromBlock: 1, toBlock: fallbackHead, fromTimestamp: RECENT_TIMESTAMP, toTimestamp: RECENT_TIMESTAMP });
    const fallbackPages = fetcher.mock.calls.filter(([url]) => url === endpoints[1].url)
      .map(([, options]) => JSON.parse(String(options.body)) as Call).filter((call) => call.method === "eth_getLogs");
    expect(fallbackPages.every((call) => Number(logRange(call).toBlock) <= fallbackHead)).toBe(true);
  });

  it("resolves supply-proof boundary and event timestamps in ascending block order so budget-capped scans keep a retryable frontier", async () => {
    const swan = MINT_BURN_CONFIGS.find((entry) => entry.stablecoinId === "swanusd-swan")!;
    const fromBlock = swan.startBlock, scanTo = fromBlock + 100;
    const mintLogs = Array.from({ length: 60 }, (_, idx) => makeMintLog(swan.contractAddress, swan.decimals, fromBlock + 10 + idx, idx, 100, 1000));
    const timestampBatches: number[][] = [];
    recorder((_url, call) => {
      if (call.method === "eth_getLogs") {
        const filter = call.params[0] as { topics?: unknown[] };
        return { result: Array.isArray(filter.topics) && filter.topics[1] === word(0) ? mintLogs : [] };
      }
      if (call.method === "eth_getBlockByNumber") {
        const idx = Number(call.params[0]) - (fromBlock + 10);
        return { result: { number: call.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: idx >= 0 && idx < 60 ? word(100 + idx) : word(12) } };
      }
      return { result: null };
    });
    const origFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
      const parsed = JSON.parse(String(options?.body ?? "null")) as Call | Call[];
      if (Array.isArray(parsed) && parsed.every((c) => c.method === "eth_getBlockByNumber")) timestampBatches.push(parsed.map((c) => Number(c.params[0])));
      return origFetch(url, options);
    }));
    // Budget of 3 allows 2 eth_getLogs calls (mint + burn) and exactly 1 batch of 50 timestamps.
    const { db } = fixtures.open();
    try {
      const result = await syncMintBurnConfig(baseSyncInput({
        db, config: swan, key: mintBurnConfigKey(swan), tier: "extended", fromBlock, scanTo, chainHead: scanTo,
        rpcEndpoints: mintBurnRpcEndpoints("ethereum", "alchemy-test"), configBudgetLimit: 3,
      }));
      expect([timestampBatches.length, timestampBatches[0]![0], timestampBatches[0]!.at(-1), result.summary.missingTimestampCount, result.summary.earliestMissingTimestampBlock])
        .toEqual([1, fromBlock, fromBlock + 58, 12, fromBlock + 59]);
      expect(result.summary.earliestMissingTimestampBlock!).toBeGreaterThan(fromBlock);
    } finally { fixtures.closeAll(); }
  });

  it("certifies a shortened partial-frontier prefix for a paged pending config under the 25-request extended cap", async () => {
    const swan = MINT_BURN_CONFIGS.find((entry) => entry.stablecoinId === "swanusd-swan")!;
    const key = mintBurnConfigKey(swan), fromBlock = swan.startBlock, chainHead = fromBlock + 100_000, dwellir = admitted("ethereum")[0]!;
    const allMintLogs = Array.from({ length: 550 }, (_, idx) => makeMintLog(swan.contractAddress, swan.decimals, fromBlock + 100 + idx * 65, idx, 200, 2000));
    const hashByBlock = new Map(allMintLogs.map((log) => [Number(log.blockNumber), log.blockHash]));
    recorder((_url, call) => {
      if (call.method === "eth_getLogs") {
        const f = call.params[0] as { fromBlock: string; toBlock: string; topics?: unknown[] };
        const lo = Number(f.fromBlock), hi = Number(f.toBlock);
        return { result: Array.isArray(f.topics) && f.topics[1] === word(0) ? allMintLogs.filter((l) => Number(l.blockNumber) >= lo && Number(l.blockNumber) <= hi) : [] };
      }
      if (call.method === "eth_getBlockByNumber") return { result: { number: call.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: hashByBlock.get(Number(call.params[0])) ?? word(12) } };
      if (call.method === "eth_call") return { result: Number(call.params[1]) < fromBlock ? "0x" : word(10_000) };
      return { result: null };
    });
    const { db } = fixtures.open();
    try {
      const budget = { count: 0, limit: 200 }, pendingCursorUpdates = new Map<string, number>(), pendingScanCoverage = new Map<string, MintBurnScanCoverage>();
      const phase = await runMintBurnConfigPhase({
        db, configs: [swan], pendingAdmissionKeys: new Set([key]), lane: "extended", jobName: "sync-mint-burn-extended",
        budget, runTimestamp: RECENT_TIMESTAMP + 60, priceContext: emptyPriceCtx(), lastBlocksAfterRun: new Map(),
        chainContexts: new Map([["ethereum", { chainHead, rpcEndpoints: [dwellir], endpointHeads: new Map([[dwellir.url, chainHead]]), chainTimestampCache: new Map(), txContextCache: new Map() }]]),
        pendingCursorUpdates, pendingScanCoverage, maxScanRange: 50_000, criticalConfigBudgetLimit: 60, extendedConfigBudgetLimit: 25, affectedHours: new Map(),
      });
      const summary = phase.configBreakdown[0]!;
      expect(summary).toMatchObject({ attempted: true, advanceReason: "partial-frontier", requestBudgetLimit: 25 });
      expect(summary.scanAttempts).toBeGreaterThanOrEqual(2);
      expect(summary.advancedTo!).toBeGreaterThan(fromBlock);
      expect(summary.advancedTo!).toBeLessThan(fromBlock + 39_999);
      expect([pendingCursorUpdates.get(key), pendingScanCoverage.get(key)?.toBlock]).toEqual([summary.advancedTo, summary.advancedTo]);
      expect(summary.requestBudgetUsed).toBeLessThanOrEqual(25);
      expect(budget.count).toBeLessThanOrEqual(25);
    } finally { fixtures.closeAll(); }
  });

  it.each(["ethereum", "base", "arbitrum", "optimism"])("never reaches disabled %s Dwellir", async (chain) => {
    const map = buildChainRpcs("alchemy-test", undefined, { dwellirApiKey: "dwellir-test", dwellirRoutingDisabledChains: new Set(["ethereum", "base", "arbitrum", "optimism"]) });
    const endpoints = mintBurnRpcEndpoints(chain, "alchemy-test", map);
    expect(endpoints).toHaveLength(1);
    const fetcher = recorder(() => unavailable);
    expect(await getMintBurnFinalizedHead(chain, endpoints, createBudget(20))).toBeNull();
    await fetchMintBurnLogs(endpoints, "0xabc", [], 1, 50_000, createBudget(20));
    expect(fetcher.mock.calls.every(([url]) => !url.includes("dwellir"))).toBe(true);
  });

  it.each(DWELLIR_CHAINS.filter(chain => chain.logsHistory === "full" && buildAlchemyUrl(chain.chainId, "alchemy-test"))
    .map(chain => chain.chainId))("prefers supported full-history %s logs independently of state history", chain => {
    expect(admitted(chain).map(endpoint => endpoint.operator)).toEqual(["dwellir", "alchemy"]);
  });

  it("does not route unsupported log history through Dwellir", () => {
    const map = buildChainRpcs("alchemy-test", undefined, { dwellirApiKey: "dwellir-test" });
    const config = map.get("base")!;
    map.set("base", { ...config, endpoints: config.endpoints.map(endpoint =>
      endpoint.operator === "dwellir" ? { ...endpoint, logsHistory: "none" } : endpoint) });
    expect(mintBurnRpcEndpoints("base", "alchemy-test", map).map(endpoint => endpoint.operator)).toEqual(["alchemy"]);
  });

  it("falls back for heads and hash-bound timestamps, rejecting a mismatching fork", async () => {
    const endpoints = admitted();
    const meter = vi.spyOn(credits, "recordDwellirCredits");
    recorder((url, call) => {
      if (url === endpoints[0].url) return unavailable;
      return { result: call.method === "eth_blockNumber" ? "0x66" : { number: "0x66", timestamp: RECENT_TIMESTAMP_HEX, hash: word(12) } };
    });
    expect(await getMintBurnFinalizedHead("base", endpoints, createBudget(20))).toMatchObject({ number: 102 });
    expect(await resolveMintBurnBlockTimestamps(endpoints, [102], createBudget(20), { blockHashes: new Map([[102, word(12)]]) })).toEqual(new Map([[102, RECENT_TIMESTAMP]]));
    expect(await resolveMintBurnBlockTimestamps(endpoints, [102], createBudget(20), { blockHashes: new Map([[102, word(13)]]) })).toEqual(new Map());
    expect(meter).toHaveBeenCalled();
  });

  it.each([true, false])("honors the head preparation deadline before an EVM request or fallback (expired=%s)", async (expired) => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const deadlineMs = clock + (expired ? 0 : 1_000);
    const fetcher = recorder(() => { clock += 1_000; return unavailable; });
    const budget = createBudget(20);
    const contexts = await loadMintBurnChainContexts({
      configs: [MINT_BURN_CONFIGS.find((config) => config.chain.chainId === "base")!],
      apiKey: "alchemy-test", chainRpcs: buildChainRpcs("alchemy-test", undefined, { dwellirApiKey: "dwellir-test" }),
      budget, deadlineMs,
    });
    expect(contexts.get("base")?.chainHead).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(expired ? 0 : 1);
    expect(budget.count).toBe(expired ? 0 : 1);
  });

  it("uses the ordered fallback for pinned conservation boundaries", async () => {
    const endpoints = admitted();
    const original = MINT_BURN_CONFIGS.find((config) => config.stablecoinId === "gusd-gemini")!;
    const config = { ...original, chain: { ...original.chain, chainId: "base" } };
    const entry = { ...getMintBurnConservationRuntimeEntry(original)!, chainId: "base" };
    const meter = vi.spyOn(credits, "recordDwellirCredits");
    const fetcher = recorder((url, call) => {
      if (url === endpoints[0].url) return unavailable;
      if (call.method === "eth_getBlockByNumber") {
        const opening = call.params[0] === "0x64";
        return { result: { number: opening ? "0x64" : "0x66", timestamp: opening ? "0x3e8" : "0x400", hash: word(opening ? 10 : 12) } };
      }
      return { result: word(100) };
    });
    const budget = createBudget(20);
    const result = await fetchConservationBoundaries({ requests: [{ key: "one", config, fromBlock: 101, toBlock: 102 }],
      rpcEndpointsByChain: new Map([["base", endpoints]]), budget, checkedAt: 1100, lawFor: () => entry });
    expect(result.get("one")).toMatchObject({ status: "ready", fromBlockHash: word(10), toBlockHash: word(12) });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([endpoints[0].url, endpoints[1].url, endpoints[0].url, endpoints[1].url, endpoints[0].url, endpoints[1].url]);
    expect(budget.count).toBe(6);
    expect(meter.mock.calls).toEqual([[2], [2], [2]]);
  });

  it("uses a recent-only Dwellir endpoint for headers but not arbitrary historical conservation state", async () => {
    expect(admitted("bsc")[0]).toMatchObject({ operator: "dwellir", stateHistory: "archive", logsHistory: "full" });
    const baseEndpoints = admitted("base");
    const endpoints: RpcEndpoint[] = [{ ...baseEndpoints[0], stateHistory: "recent" }, ...baseEndpoints.slice(1)];
    const original = MINT_BURN_CONFIGS.find(config => config.stablecoinId === "gusd-gemini")!;
    const config = { ...original, chain: { ...original.chain, chainId: "base" } };
    const entry = { ...getMintBurnConservationRuntimeEntry(original)!, chainId: "base" };
    const fetcher = recorder((_, call) => {
      if (call.method === "eth_getBlockByNumber") {
        const opening = call.params[0] === "0x64";
        return { result: { number: opening ? "0x64" : "0x66", timestamp: opening ? "0x3e8" : "0x400",
          hash: word(opening ? 10 : 12) } };
      }
      return { result: word(100) };
    });
    const result = await fetchConservationBoundaries({ requests: [{ key: "recent", config, fromBlock: 101, toBlock: 102 }],
      rpcEndpointsByChain: new Map([["base", endpoints]]), budget: createBudget(20), checkedAt: 1100, lawFor: () => entry });
    expect(result.get("recent")).toMatchObject({ status: "ready" });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([endpoints[0].url, endpoints[1].url, endpoints[0].url]);
    for (const [url, options] of fetcher.mock.calls) {
      const calls = JSON.parse(String(options.body)) as Call[];
      if (url === endpoints[0].url) expect(calls.every(call => call.method === "eth_getBlockByNumber")).toBe(true);
      else expect(calls.every(call => call.params[1] !== "latest")).toBe(true);
    }
  });

  it.each(["budget", "deadline"])("preserves the conservation %s reason when fallback cannot start", async (kind) => {
    const endpoints = admitted();
    const original = MINT_BURN_CONFIGS.find((config) => config.stablecoinId === "gusd-gemini")!;
    const config = { ...original, chain: { ...original.chain, chainId: "base" } };
    const entry = { ...getMintBurnConservationRuntimeEntry(original)!, chainId: "base" };
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const fetcher = recorder(() => {
      if (kind === "deadline") clock.mockReturnValue(1100);
      return unavailable;
    });
    const result = await fetchConservationBoundaries({ requests: [{ key: "one", config, fromBlock: 101, toBlock: 102 }],
      rpcEndpointsByChain: new Map([["base", endpoints]]), budget: createBudget(kind === "budget" ? 1 : 20),
      checkedAt: 1100, deadlineMs: kind === "deadline" ? 1100 : undefined, lawFor: () => entry });
    expect(result.get("one")).toEqual({ status: "unavailable", reason: "audit-budget-or-deadline" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { logHash: 12, receiptHash: 12, shortfalls: 0 },
    { logHash: 13, receiptHash: 12, shortfalls: 1 },
    { logHash: 12, receiptHash: 13, shortfalls: 1 },
  ])("accepts only hash-consistent fallback receipts: $logHash/$receiptHash", async ({ logHash, receiptHash, shortfalls }) => {
    const endpoints = admitted();
    const config = MINT_BURN_CONFIGS.find((config) => config.bridgeDetection)!;
    const txHash = word(20);
    const row: MintBurnRow = {
      id: "event", stablecoin_id: config.stablecoinId, symbol: config.symbol, chain_id: "base",
      tx_hash: txHash, direction: "burn", counterparty: null, amount: 1, amount_raw: null, below_display_threshold: 0, amount_usd: null,
      price_used: null, price_timestamp: null, price_source: null, burn_type: null,
      burn_review_reason: null, flow_type: "standard", block_number: 102, timestamp: 1024,
      explorer_tx_url: "https://basescan.org/tx/" + txHash,
    };
    const fetcher = recorder((url, call) => {
      if (url === endpoints[0].url) return unavailable;
      return { result: call.method === "eth_getTransactionByHash" ? { hash: txHash, to: null, input: "0x", blockHash: word(receiptHash) }
        : { transactionHash: txHash, to: null, status: "0x1", blockHash: word(receiptHash), logs: [{ address: config.contractAddress, topics: [], data: word(1),
          blockNumber: "0x66", transactionHash: txHash, transactionIndex: "0x0", logIndex: "0x0", blockHash: word(logHash), removed: false }] } };
    });
    expect(await classifyBridgeBurnRows([row], config, endpoints, createBudget(20), new Map(), undefined,
      { blockHashesByTx: new Map([[txHash, word(12)]]) })).toMatchObject({ txContextShortfalls: shortfalls, deferredTxHashes: shortfalls ? [txHash] : [] });
    expect(fetcher.mock.calls.some(([url]) => url === endpoints[1].url)).toBe(true);
  });

  it("treats receipts omitting or conflicting with scanned logs as shortfalls across RPC and cache hits", async () => {
    const usdc = MINT_BURN_CONFIGS.find((c) => c.stablecoinId === "usdc-circle" && c.chain.chainId === "ethereum")!;
    const txHash = word(21), blockHash = word(12), zero = word(0);
    const scanned = { address: usdc.contractAddress, topics: [usdc.events[0]!.topicHash, zero, word(9)],
      data: word(500), blockNumber: "0x66", transactionHash: txHash, transactionIndex: "0x0", blockHash, logIndex: "0x1", removed: false };
    const unrelated = { address: "0x1111111111111111111111111111111111111111", topics: [word(7)], data: "0x",
      blockNumber: "0x66", transactionHash: txHash, transactionIndex: "0x0", blockHash, logIndex: "0x2", removed: false };
    const mkRow = (): MintBurnRow => ({ id: `ethereum-${txHash}-1`, stablecoin_id: usdc.stablecoinId, symbol: usdc.symbol, chain_id: "ethereum",
      tx_hash: txHash, direction: "mint", counterparty: "0x" + "0".repeat(39) + "9", amount: 1, amount_raw: "500", below_display_threshold: 0,
      amount_usd: 1, price_used: 1, price_timestamp: 1024, price_source: "supply-history", burn_type: null, burn_review_reason: null,
      flow_type: "standard", block_number: 102, timestamp: 1024, explorer_tx_url: "https://etherscan.io/tx/" + txHash });
    recorder((_u, call) => ({ result: call.method === "eth_getTransactionByHash"
      ? { hash: txHash, to: usdc.contractAddress, input: "0x", blockHash }
      : { transactionHash: txHash, to: usdc.contractAddress, status: "0x1", blockHash, logs: [unrelated] } }));
    const r1 = mkRow();
    expect(await classifyBridgeBurnRows([r1], usdc, admitted("ethereum"), createBudget(20), new Map(), undefined, { scannedLogs: [scanned] }))
      .toMatchObject({ txContextShortfalls: 1, deferredTxHashes: [txHash] });
    expect(r1.burn_type).toBe("review_required");
    const cache = new Map([[`${txHash}:${blockHash}`, { to: usdc.contractAddress, inputSelector: "0x", logTopics: [word(7)],
      logAddresses: [unrelated.address], receiptLogs: [{ address: unrelated.address, topics: unrelated.topics, data: unrelated.data, logIndex: "0x2" }] }]]);
    const r2 = mkRow();
    expect(await classifyBridgeBurnRows([r2], usdc, [], createBudget(20), cache, undefined, { scannedLogs: [scanned] }))
      .toMatchObject({ txContextShortfalls: 1, deferredTxHashes: [txHash] });
    expect(r2.burn_type).toBe("review_required");
  });

  it.each([...new Set(MINT_BURN_CONFIGS.filter(config => config.enabled !== false && config.chain.type === "evm")
    .map(config => config.chain.chainId))])
    ("uses %s's validated finalized header, not its raw tip or a common block margin", async (chain) => {
      const endpoints = admitted(chain);
      const fetcher = recorder((_url, call) => ({ result: call.method === "eth_blockNumber" ? "0xffff"
        : { number: "0x1234", timestamp: RECENT_TIMESTAMP_HEX, hash: word(12) } }));
      expect(await getMintBurnFinalizedHead(chain, endpoints, createBudget(20))).toEqual({
        number: 4660, timestamp: RECENT_TIMESTAMP, hash: word(12),
      });
      const calls = fetcher.mock.calls.map(([, options]) => JSON.parse(String(options.body)) as Call);
      expect(calls.every(call => call.method === "eth_getBlockByNumber" && call.params[0] === "finalized")).toBe(true);
    });

  it("validates finalized headers across freshness budgets, unsupported tags, and malformed replies", async () => {
    for (const [chain, ageSec] of [["ethereum", 31 * 60], ["base", 2 * 60 * 60 + 60]] as const) {
      const f = recorder(() => ({ result: { number: "0x66", timestamp: `0x${(Math.floor(Date.now() / 1000) - ageSec).toString(16)}`, hash: word(12) } }));
      expect([await getMintBurnFinalizedHead(chain, admitted(chain), createBudget(20)), f.mock.calls.length > 0]).toEqual([null, true]);
    }
    recorder(() => ({ result: { number: "0x66", timestamp: `0x${(Math.floor(Date.now() / 1000) - 45 * 60).toString(16)}`, hash: word(12) } }));
    expect(await getMintBurnFinalizedHead("base", admitted("base"), createBudget(20))).toMatchObject({ number: 102 });

    const eps = admitted().map((e, i) => i === 0 ? { ...e, finalizedTagUnsupported: true } : e);
    const f2 = recorder(() => ({ result: { number: "0x66", timestamp: RECENT_TIMESTAMP_HEX, hash: word(12) } }));
    expect([await getMintBurnFinalizedHead("base", eps, createBudget(20)), f2.mock.calls.map(([u]) => u)]).toEqual([expect.objectContaining({ number: 102 }), [eps[1]!.url]]);
    f2.mockClear();
    expect([await getMintBurnFinalizedHead("base", eps.map((e) => ({ ...e, finalizedTagUnsupported: true })), createBudget(20)), f2.mock.calls.length]).toEqual([null, 0]);

    for (const header of [null, { number: "0x66", timestamp: "0x400", hash: "0xbad" }, { number: "0x20000000000000", timestamp: "0x400", hash: word(12) }]) {
      const f3 = recorder(() => ({ result: header }));
      expect(await getMintBurnFinalizedHead("base", admitted(), createBudget(20))).toBeNull();
      expect(f3.mock.calls.every(([, o]) => { const c = JSON.parse(String(o.body)) as Call; return c.method === "eth_getBlockByNumber" && c.params[0] === "finalized"; })).toBe(true);
    }
  });
});

const fixtures = createLatestSchemaFixtureTracker();
// Keep an actual decoder definition so source-revision tests cannot map an empty event set.
const config = makeMintBurnConfig({ events: [{
  signature: "Transfer(address,address,uint256)",
  topicHash: `0x${"1".repeat(64)}`,
  direction: "mint",
  amountEncoding: "nth-data-uint256",
  dataSlot: 0,
}] });
const end = Date.parse("2026-10-20T00:00:00Z") / 1000;
const day = 86_400;

function proof(fromBlock = 100, toBlock = 200, fromTimestamp = end - day, toTimestamp = end,
  source = config): MintBurnScanCoverage {
  return {
    configKey: mintBurnConfigKey(source), configFingerprint: mintBurnScanFingerprint(source), chainId: source.chain.chainId,
    fromBlock, toBlock, fromTimestamp, toTimestamp, finalizedBlock: toBlock, acceptedAt: end + day,
  };
}

async function commit(db: D1Database, segment = proof()) {
  await upsertMintBurnSyncState(db, segment.configKey, segment.toBlock, "monotonic-max", segment);
}

function segments(sqlite: DatabaseSync) {
  return sqlite.prepare(`SELECT from_block, to_block, from_timestamp, to_timestamp
    FROM mint_burn_scan_coverage ORDER BY from_block`).all();
}

describe("durable finalized mint/burn scan coverage", () => {
  afterEach(() => fixtures.closeAll());

  it("merges ranges, fences dirty hours, rejects gaps, isolates revisions, resumes fresh, retries D1 loss, and requires exact boundaries", async () => {
    const f1 = fixtures.open();
    await commit(f1.db, proof(100, 110, end - 3 * day, end - 2 * day));
    await commit(f1.db, proof(121, 130, end - day, end));
    expect(segments(f1.sqlite)).toHaveLength(2);
    await commit(f1.db, proof(111, 120, end - 2 * day, end - day));
    await commit(f1.db, proof(105, 125, end - 3 * day + 100, end - 100));
    expect(segments(f1.sqlite)).toEqual([{ from_block: 100, to_block: 130, from_timestamp: end - 3 * day, to_timestamp: end }]);
    expect(f1.sqlite.prepare("SELECT last_block FROM mint_burn_sync_state").get()).toEqual({ last_block: 130 });
    expect(await hasMintBurnScanCoverage(f1.db, [config], end - day, end)).toBe(true);

    const ins = f1.sqlite.prepare("INSERT INTO mint_burn_dirty_hours (stablecoin_id, chain_id, hour_ts) VALUES (?, ?, ?)");
    ins.run(config.stablecoinId, config.chain.chainId, end - 3600);
    ins.run("other-coin", config.chain.chainId, end - day);
    expect([await hasMintBurnScanCoverage(f1.db, [config], end - day, end), await hasMintBurnScanCoverage(f1.db, [config], end - 2 * day, end - day)]).toEqual([false, true]);
    f1.sqlite.prepare("DELETE FROM mint_burn_dirty_hours WHERE stablecoin_id = ?").run(config.stablecoinId);
    expect(await hasMintBurnScanCoverage(f1.db, [config], end - day, end)).toBe(true);

    const f2 = fixtures.open();
    await commit(f2.db, proof(100, 110, end - 2 * day, end - day));
    await commit(f2.db, proof(112, 120, end - day, end));
    expect([segments(f2.sqlite).length, await hasMintBurnScanCoverage(f2.db, [config], end - 2 * day, end)]).toEqual([2, false]);

    const f3 = fixtures.open(), revised = { ...config, events: config.events.map((e) => ({ ...e, dataSlot: 1 })) };
    await commit(f3.db, proof(100, 110));
    await commit(f3.db, proof(111, 120, end, end + 100, revised));
    expect(f3.sqlite.prepare("SELECT COUNT(DISTINCT config_fingerprint) AS count FROM mint_burn_scan_coverage").get()).toEqual({ count: 2 });
    expect([await hasMintBurnScanCoverage(f3.db, [revised], end - day, end), await hasMintBurnScanCoverage(f3.db, [config], end - day, end)]).toEqual([false, true]);
    expect(mintBurnScanFingerprint({ ...config, startBlockSource: "new-source-revision" })).not.toBe(mintBurnScanFingerprint(config));

    const f4 = fixtures.open();
    await commit(f4.db, proof(100, 110, end - 2 * day, end - day));
    const restarted = createSqliteD1(f4.sqlite);
    await commit(restarted, proof(111, 120, end - day, end));
    expect([segments(f4.sqlite), await hasMintBurnScanCoverage(restarted, [config], end - 2 * day, end)]).toEqual([[{ from_block: 100, to_block: 120, from_timestamp: end - 2 * day, to_timestamp: end }], true]);

    const f5 = fixtures.open();
    await upsertMintBurnSyncState(f5.db, mintBurnConfigKey(config), 1_000_000, "monotonic-max");
    expect([await hasMintBurnScanCoverage(f5.db, [config], end - day, end), segments(f5.sqlite)]).toEqual([false, []]);

    const f6 = fixtures.open();
    await commit(f6.db, proof(100, 110, end - 2 * day, end - day));
    let batches = 0;
    const flaky = new Proxy(f6.db, { get(t, p, r) { return p !== "batch" ? Reflect.get(t, p, r) : async (s: D1PreparedStatement[]) => { const res = await t.batch(s); if (++batches === 1) throw new Error("D1_ERROR: Network connection lost.; cause: Network connection lost."); return res; }; } });
    await commit(flaky, proof(111, 120, end - day, end));
    expect([batches, f6.sqlite.prepare("SELECT last_block FROM mint_burn_sync_state").get(), segments(f6.sqlite)])
      .toEqual([2, { last_block: 120 }, [{ from_block: 100, to_block: 120, from_timestamp: end - 2 * day, to_timestamp: end }]]);

    const f7 = fixtures.open(), hourlyEnd = end + 12 * 3600;
    await commit(f7.db, proof(100, 200, hourlyEnd - day, hourlyEnd));
    expect(await hasMintBurnScanCoverage(f7.db, [config], hourlyEnd - day, hourlyEnd)).toBe(true);
    f7.sqlite.prepare("UPDATE mint_burn_scan_coverage SET to_timestamp = ?").run(hourlyEnd - 1);
    expect(await hasMintBurnScanCoverage(f7.db, [config], hourlyEnd - day, hourlyEnd)).toBe(false);
  });

  it.each(["proof", "cursor"])("rolls back cursor and proof together when the %s write fails", async (failure) => {
    const { sqlite, db } = fixtures.open();
    await commit(db, proof(100, 110, end - 2 * day, end - day));
    sqlite.exec(failure === "proof"
      ? `CREATE TRIGGER reject_scan_proof BEFORE INSERT ON mint_burn_scan_coverage BEGIN SELECT RAISE(ABORT, 'proof rejected'); END`
      : `CREATE TRIGGER reject_scan_cursor BEFORE UPDATE ON mint_burn_sync_state BEGIN SELECT RAISE(ABORT, 'cursor rejected'); END`);
    await expect(commit(db, proof(111, 120, end - day, end))).rejects.toThrow("rejected");
    expect([sqlite.prepare("SELECT last_block FROM mint_burn_sync_state").get(), segments(sqlite), await hasMintBurnScanCoverage(db, [config], end - day, end)])
      .toEqual([{ last_block: 110 }, [{ from_block: 100, to_block: 110, from_timestamp: end - 2 * day, to_timestamp: end - day }], false]);
  });

  it.each([1, 7, 30, 90])("requires exact closed %i-day UTC boundaries on every config and chain", async (days) => {
    const { sqlite, db } = fixtures.open(), other = makeMintBurnConfig({ chain: { chainId: "arbitrum" } }), start = end - days * day;
    await commit(db, proof(100, 200, start, end));
    expect([await hasMintBurnScanCoverage(db, [config], start, end), await hasMintBurnScanCoverage(db, [config, other], start, end)]).toEqual([true, false]);
    await commit(db, proof(100, 200, start, end, other));
    expect(await hasMintBurnScanCoverage(db, [config, other], start, end)).toBe(true);
    sqlite.prepare("UPDATE mint_burn_scan_coverage SET from_timestamp = ? WHERE chain_id = 'arbitrum'").run(start + 1);
    expect(await hasMintBurnScanCoverage(db, [config, other], start, end)).toBe(false);
    sqlite.prepare("UPDATE mint_burn_scan_coverage SET from_timestamp = ?, to_timestamp = ? WHERE chain_id = 'arbitrum'").run(start, end - 1);
    expect([await hasMintBurnScanCoverage(db, [config, other], start, end), await hasMintBurnScanCoverage(db, [config], start + 1, end), await hasMintBurnScanCoverage(db, [], start, end)]).toEqual([false, false, false]);
  });

  it.each([
    { finalizedBlock: 199 }, { fromTimestamp: 0 }, { toTimestamp: end + 2 * day },
    { fromTimestamp: end + 1 }, { toBlock: 99 }, { acceptedAt: Number.NaN },
  ])("rejects inadmissible boundaries without writing a cursor: %j", async (invalid) => {
    const { sqlite, db } = fixtures.open();
    await expect(commit(db, { ...proof(), ...invalid })).rejects.toThrow("Invalid mint/burn scan coverage");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM mint_burn_sync_state").get()).toEqual({ count: 0 });
    expect(segments(sqlite)).toEqual([]);
  });
});

describe("Dwellir-archive admission and prefetch", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("admits Dwellir chains, rejects monad/viction, honors failover spans, and validates prefetch/retry", async () => {
    const rpcs = buildChainRpcs("alchemy-test", undefined, { dwellirApiKey: "dwellir-test" });
    for (const c of ["gnosis", "celo", "tempo", "plasma", "mantle", "sonic", "linea", "scroll", "unichain", "worldchain", "astar", "taiko"]) {
      expect([mintBurnRpcEndpoints(c, "alchemy-test", rpcs).map((e) => e.operator), hasAdmittedMintBurnRpc(c, "", rpcs)]).toEqual([["dwellir"], true]);
    }
    expect([mintBurnRpcEndpoints("sonic", "", rpcs)[0]?.maxLogResults, mintBurnRpcEndpoints("ethereum", "", rpcs)[0]?.operator]).toEqual([5_000, "dwellir"]);
    for (const bad of ["monad", "viction", "hyperevm", "xdc", "elysium", "zksync", "flow"]) {
      expect(() => mintBurnRpcEndpoints(bad, "alchemy-test", rpcs)).toThrow(/No admitted/);
      expect(hasAdmittedMintBurnRpc(bad, "alchemy-test", rpcs)).toBe(false);
    }
    for (const [c, sp] of [["xlayer", 10_000], ["berachain", 1_000], ["ink", 1_000]] as const) {
      const eps = mintBurnRpcEndpoints(c, "alchemy-test", rpcs);
      expect([eps.map((e) => e.operator), eps[1]?.maxLogBlockSpan]).toEqual([["dwellir", "alchemy"], sp]);
    }
    const xl = mintBurnRpcEndpoints("xlayer", "alchemy-test", rpcs);
    const f = recorder((u, call) => call.method === "eth_blockNumber" ? { result: "0x61a8" } : u === xl[0].url ? unavailable : { result: [] });
    expect(await fetchMintBurnLogs(xl, "0xabc", [], 1, 25_000, createBudget(20))).toMatchObject({ complete: true, scannedToBlock: 25_000 });
    expect(f.mock.calls.filter(([u]) => u === xl[1].url).map(([, o]) => JSON.parse(String(o.body)) as Call).filter((c) => c.method === "eth_getLogs").map((c) => Number(logRange(c).toBlock) - Number(logRange(c).fromBlock) + 1)).toEqual([10_000, 10_000, 5_000]);
    recorder(() => ({ result: [] }));
    expect(await fetchMintBurnLogs(mintBurnRpcEndpoints("astar", "", rpcs), "0xabc", [], 1, 2_048, createBudget(10))).toMatchObject({ complete: true, calls: 2 });
    const astarEp = mintBurnRpcEndpoints("astar", "", rpcs), daiCfg = MINT_BURN_CONFIGS.find((e) => e.stablecoinId === "dai-makerdao")!;
    recorder((_u, c) => c.method === "eth_getLogs"
      ? { result: [makeMintLog(daiCfg.contractAddress, daiCfg.decimals, 50, 0, 10, 20)] }
      : { result: { number: c.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: word(10) } });
    const repRes = await syncMintBurnConfig(baseSyncInput({ db: mockD1([{ match: "cache", rows: [] }, { match: "mint_burn", rows: [] }]), config: daiCfg, key: "dai-repeat-page", fromBlock: 1, scanTo: 2_048, chainHead: 2_048, rpcEndpoints: astarEp }));
    expect([repRes.newLastBlock, repRes.scanCoverage, repRes.summary.sourceFailureReason]).toEqual([null, undefined, "invalid-raw-log"]);
    const [a, b] = [`0x${"a1".padStart(40, "0")}`, `0x${"b2".padStart(40, "0")}`], v = createMintBurnLogIdentityValidator(), h = new Map<string, number>(), eps = admitted("ethereum");
    const mk = (address: string, blockHash: string, m: boolean, i: number): AlchemyLogEntry => ({ address, topics: [MINT_BURN_TRANSFER_TOPIC, m ? word(0) : word(1), m ? word(1) : word(0)], data: word(100), blockNumber: "0x65", blockHash, transactionHash: word(50 + i), transactionIndex: "0x0", logIndex: `0x${i}`, removed: false });
    recorder((_u, c) => c.method === "eth_blockNumber" ? { result: "0x66" } : { result: [(c.params[0] as { topics: (string | null)[] }).topics[1] === word(0) ? mk(a, word(11), true, 0) : mk(b, word(12), false, 1)] });
    expect((await fetchMintBurnLogsMultiAddress(eps, [a, b], [{ index: 0, value: MINT_BURN_TRANSFER_TOPIC }, { index: 1, value: word(0) }], 100, 102, createBudget(20), undefined, { endpointHeads: h, validator: v, maxCalls: 10 })).resultsByAddress.get(a)?.logs).toHaveLength(1);
    expect(await fetchMintBurnLogsMultiAddress(eps, [a, b], [{ index: 0, value: MINT_BURN_TRANSFER_TOPIC }, { index: 2, value: word(0) }], 100, 102, createBudget(20), undefined, { endpointHeads: h, validator: v, maxCalls: 10 })).toMatchObject({ forkConflict: true, resultsByAddress: new Map() });
    const dai = MINT_BURN_CONFIGS.find((e) => e.stablecoinId === "dai-makerdao")!, calls: Array<{ fromBlock: string; toBlock: string }> = [];
    let failTop = true;
    recorder((_u, c) => c.method === "eth_getLogs" ? (calls.push(logRange(c)), { result: [] }) : failTop && Number(c.params[0]) > 103 ? { result: null } : { result: { number: c.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: word(12) } });
    const base = baseSyncInput({
      db: mockD1([{ match: "cache", rows: [] }, { match: "mint_burn", rows: [] }]), config: dai, key: "dai-pf",
      tier: "extended", fromBlock: 101, scanTo: 104, chainHead: 104, rpcEndpoints: mintBurnRpcEndpoints("ethereum", "alchemy-test"), configBudgetLimit: 25,
      prefetchedLogs: { fromBlock: 101, scanTo: 104, byEventLabel: new Map(dai.events.map((e) => [`${e.signature}:${e.direction}`, { logs: [], complete: true, scannedToBlock: 104, calls: 1, maxDepth: 0 }])) },
    });
    const r = await syncMintBurnConfigWithRetries(base);
    expect([r.summary.scanAttempts, r.newLastBlock, calls.length, calls.every((x) => Number(x.toBlock) === 103)]).toEqual([2, 103, 2, true]);
    calls.length = 0; failTop = false;
    const c = await syncMintBurnConfigWithRetries({ ...base, chainTimestampCache: new Map() });
    expect([c.newLastBlock, c.summary.scanAttempts, calls.length]).toEqual([104, 1, 0]);
  });

  it.each(["ok", "receipt-hash", "log-hash", "removed", "reverted"] as const)(
    "enforces single-endpoint receipt hash and log identity (%s)", async (mode) => {
      const cfg = MINT_BURN_CONFIGS.find((e) => e.stablecoinId === "usdai-usd-ai")!;
      const eps = [mintBurnRpcEndpoints("arbitrum", "alchemy-test")[0]!];
      expect(eps).toHaveLength(1);
      const tx = word(99), bHash = word(42), log = {
        address: cfg.contractAddress, topics: [MINT_BURN_TRANSFER_TOPIC, word(0), word(1)], data: word(1_000),
        blockNumber: "0x65", blockHash: bHash, transactionHash: tx, transactionIndex: "0x0", logIndex: "0x0", removed: false,
      };
      recorder((_u, call) => {
        if (call.method === "eth_getLogs") return { result: (call.params[0] as { topics: (string | null)[] }).topics[1] === word(0) ? [log] : [] };
        if (call.method === "eth_getBlockByNumber") return { result: { number: call.params[0], timestamp: RECENT_TIMESTAMP_HEX, hash: bHash } };
        if (call.method === "eth_getTransactionByHash") return { result: { hash: tx, to: null, input: "0x", blockHash: mode === "receipt-hash" ? word(43) : bHash } };
        return { result: { transactionHash: tx, to: null, status: mode === "reverted" ? "0x0" : "0x1", blockHash: mode === "receipt-hash" ? word(43) : bHash,
          logs: [{ ...log, blockHash: mode === "log-hash" ? word(43) : bHash, removed: mode === "removed" }] } };
      });
      const res = await syncMintBurnConfig(baseSyncInput({
        db: mockD1([{ match: "cache", rows: [] }, { match: "mint_burn", rows: [] }]), config: cfg, key: "usdai-single",
        fromBlock: 101, scanTo: 101, chainHead: 101, rpcEndpoints: eps,
      }));
      expect([res.summary.txContextShortfalls, res.newLastBlock]).toEqual(mode === "ok" ? [0, 101] : [1, null]);
    });
});
