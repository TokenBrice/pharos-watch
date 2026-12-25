import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { makeMintBurnConfig } from "../../../test-helpers/__shared/mint-burn-config";
import * as evmRpc from "../../../lib/evm-rpc";
import * as mintBurnRpc from "../../../lib/mint-burn-pipeline/rpc";
import { fetchConservationBoundaries, MINT_BURN_CONSERVATION_PREPASS_MAX_MS } from "../../../lib/mint-burn-conservation";
import { MINT_BURN_CONFIGS } from "../../../lib/mint-burn-contracts";
import { collectAffectedHours, recalcAffectedHours } from "../../../lib/mint-burn-pipeline/persistence";
import { commitMintBurnMaterializedCoverage, mintBurnScanFingerprint } from "../../../lib/mint-burn-pipeline/scan-coverage";
import { runMintBurnSupplyReconciliation } from "../../../lib/mint-burn-supply-reconciliation";
import { mintBurnTapeEligibleSql } from "../../../lib/mint-burn-tape-claim";
import { createMintBurnConfigSummary } from "../sync-config";
import { mintBurnScanRequestFloor, syncMintBurnConfigWithRetries } from "../scan-with-retry";
import { mintBurnConfigKey as configKey } from "../../../lib/mint-burn-contract-identity";
import { runMintBurnConfigPhase } from "../run-configs";
import { transferMintBurn } from "../../../lib/mint-burn-contracts-helpers";
import type * as ScanRetryModule from "../scan-with-retry";

vi.mock("../scan-with-retry", async (importOriginal) => ({
  ...await importOriginal<typeof ScanRetryModule>(), syncMintBurnConfigWithRetries: vi.fn(),
}));
vi.mock("../../../lib/mint-burn-conservation", async (importOriginal) => ({
  ...await importOriginal<object>(),
  fetchConservationBoundaries: vi.fn(),
  conservationOnlyEventDefsFor: () => [],
  getMintBurnConservationEligibility: () => ({ supported: true }),
  needsMintBurnConservationBoundaries: () => true,
  MINT_BURN_CONSERVATION_PREPASS_MAX_MS: 45_000,
}));
vi.mock("../run-state", () => ({
  loadActiveConfigDeferrals: async () => new Map(),
  shouldDeferConfig: () => false,
  deferConfig: vi.fn(),
}));

const NOW = 1_800_000_000;
const fixtures = createLatestSchemaFixtureTracker();
const events = ["mint", "burn"].map((direction, index) => ({
  signature: `${direction}(uint256)`, topicHash: `0x${String(index + 1).repeat(64)}`,
  direction: direction as "mint" | "burn", amountEncoding: "first-data-uint256" as const,
}));
const admitted = makeMintBurnConfig({ chain: { chainId: "synthetic" }, events,
  asset: { stablecoinId: "synthetic-coin", startBlock: 1, contractAddress: `0x${"1".repeat(40)}`, tier: "critical" } });
const pending = { ...admitted, contractAddress: `0x${"2".repeat(40)}` };
const order: string[] = [];

function input(): Parameters<typeof runMintBurnConfigPhase>[0] {
  const endpoint = { url: "https://synthetic.example", operator: "dwellir" as const, keyed: true,
    position: "registry" as const, stateHistory: "archive" as const, logsHistory: "full" as const, maxLogBlockSpan: 10_000 };
  return {
    db: {} as D1Database, configs: [pending, admitted], pendingAdmissionKeys: new Set([configKey(pending)]),
    lane: "all", jobName: "sync-mint-burn", budget: { count: 1, limit: 200 }, runTimestamp: NOW,
    chainContexts: new Map([["synthetic", { chainHead: 2_592_000, rpcEndpoints: [endpoint],
      endpointHeads: new Map(), chainTimestampCache: new Map(), txContextCache: new Map() }]]),
    priceContext: { priceObservations: new Map(), priceHistory: new Map() }, lastBlocksAfterRun: new Map(),
    pendingCursorUpdates: new Map(), pendingScanCoverage: new Map(), maxScanRange: 50_000,
    criticalConfigBudgetLimit: 60, criticalBridgeConfigBudgetLimit: 150, extendedConfigBudgetLimit: 25,
    affectedHours: new Map(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  order.length = 0;
  vi.mocked(fetchConservationBoundaries).mockReset().mockImplementation(async ({ requests, budget }) => {
    if (requests.length) {
      order.push(`boundaries:${requests.map(({ key }) => key).join(",")}`);
      budget.count += Math.min(3, budget.limit - budget.count);
    }
    return new Map();
  });
  vi.mocked(syncMintBurnConfigWithRetries).mockReset().mockImplementation(async (scan) => {
    order.push(`scan:${scan.key}`);
    const used = mintBurnScanRequestFloor(scan);
    expect(used).toBeLessThanOrEqual(scan.configBudgetLimit);
    return {
      summary: { ...createMintBurnConfigSummary(scan.config, scan.key, scan.tier, {
        attempted: true, scanFrom: scan.fromBlock, scanTo: scan.scanTo, requestBudgetLimit: scan.configBudgetLimit,
      }), advanceReason: "full-success-empty", advancedTo: scan.scanTo, requestBudgetUsed: used },
      apiErrors: 0, effectiveBurns: 0, bridgeBurns: 0, reviewBurns: 0, atomicRoundtripsDetected: 0,
      newLastBlock: scan.scanTo,
      scanCoverage: { configKey: scan.key, configFingerprint: "synthetic", chainId: scan.config.chain.chainId,
        fromBlock: scan.fromBlock, toBlock: scan.scanTo, fromTimestamp: NOW - 100, toTimestamp: NOW - 1,
        finalizedBlock: scan.chainHead, acceptedAt: NOW },
    };
  });
});
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("mint/burn retained coverage", () => {
  it("keeps a settled receipt when coverage is invalidated during the archive read", async () => {
    const { db, sqlite } = fixtures.open();
    const config = MINT_BURN_CONFIGS.find((entry) => entry.stablecoinId === "usds-sky")!;
    const day = 86_400;
    const start = Math.floor(NOW / day) * day - day;
    sqlite.prepare("INSERT INTO cache (key,value,updated_at) VALUES (?,?,?)")
      .run("mint-burn:daily-reconciliation-state", JSON.stringify({ firstDay: start, cursor: 0 }), NOW);
    sqlite.prepare(`INSERT INTO mint_burn_scan_coverage
      (config_key, config_fingerprint, chain_id, from_block, to_block, from_timestamp, to_timestamp, finality_tag, finalized_block, accepted_at)
      VALUES (?, ?, 'ethereum', 99, 103, ?, ?, 'finalized', 103, ?)`)
      .run(configKey(config), mintBurnScanFingerprint(config), start - 1, start + day, NOW);
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id,stablecoin_id,symbol,chain_id,direction,amount,amount_raw,flow_type,tx_hash,block_number,timestamp,explorer_tx_url)
      VALUES ('event','usds-sky','USDS','ethereum','mint',1,'20','standard','tx',101,?,'url')`).run(start + 10);
    vi.spyOn(evmRpc, "resolveClosestBlockAtOrBeforeTimestamp").mockImplementation(async (_chain, timestamp) =>
      timestamp < start ? 100 : 102);
    vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockImplementation(async (_chain, number) => typeof number === "number"
      ? { number, timestamp: start - 1 + (number - 100) * day / 2, hash: `0x${number.toString(16).padStart(64, "0")}` }
      : null);
    const supply = (number: number | "latest" = 100) => 1_000n + BigInt((Number(number) - 100) * 5);
    const boundaryRead = vi.spyOn(evmRpc, "fetchEvmUint256AtBlock").mockImplementation(async (_chain, _address, _selector, number) => supply(number));
    const args = { db, configs: [config], now: NOW, budget: { count: 0, limit: 24 }, deadlineMs: Date.now() + 30_000,
      rpcEndpointsByChain: new Map(), heads: new Map([["ethereum", 103]]), priceContext: { priceObservations: new Map(), priceHistory: new Map() } };
    const receipt = () => sqlite.prepare("SELECT status, receipt_json FROM mint_burn_supply_reconciliation").get();
    await runMintBurnSupplyReconciliation(args);
    const original = receipt();
    expect(original).toMatchObject({ status: "unexplained-residual" });
    sqlite.exec("UPDATE mint_burn_events SET amount_raw = '10'");
    boundaryRead.mockImplementationOnce(async (_chain, _address, _selector, number) => {
      sqlite.exec("DELETE FROM mint_burn_scan_coverage");
      return supply(number);
    });
    expect(await runMintBurnSupplyReconciliation({ ...args, now: NOW + 1 })).toMatchObject({ processed: 0 });
    expect(receipt()).toEqual(original);
  });

  it.each([["ousd-origin-protocol", "protocol_internal"]] as const)("gates large %s claims on current clean-hour proof", async (id, excludedClass) => {
    const { db, sqlite } = fixtures.open();
    const config = MINT_BURN_CONFIGS.find((entry) => entry.stablecoinId === id)!;
    const hour = Math.floor(NOW / 3600) * 3600 - 3600;
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id,stablecoin_id,symbol,chain_id,direction,amount,amount_usd,flow_type,tx_hash,block_number,timestamp,explorer_tx_url)
      VALUES ('event',?,?,'ethereum','mint',1,50000000,'standard','tx',101,?,'url')`).run(id, config.symbol, hour + 10);
    const hours = collectAffectedHours([{ stablecoin_id: id, chain_id: "ethereum", timestamp: hour }]);
    const certify = async (revision: string) => {
      await recalcAffectedHours(db, hours, { materializationRevision: revision });
      await commitMintBurnMaterializedCoverage(db, {
        configKey: configKey(config), configFingerprint: mintBurnScanFingerprint(config), chainId: "ethereum",
        fromBlock: 100, toBlock: 102, fromTimestamp: hour, toTimestamp: hour + 3600, finalizedBlock: 102,
        acceptedAt: NOW, materializedStablecoinId: id, materialization: { hours: [hour], revision },
      }, []);
    };
    const claims = () => sqlite.prepare(`SELECT id FROM mint_burn_events AS e WHERE ${mintBurnTapeEligibleSql("e")}`).all();
    await certify("initial");
    sqlite.exec("UPDATE mint_burn_scan_coverage SET config_fingerprint = 'old'");
    expect(claims()).toEqual([]);
    sqlite.prepare("UPDATE mint_burn_scan_coverage SET config_fingerprint = ?").run(mintBurnScanFingerprint(config));
    sqlite.prepare("INSERT INTO mint_burn_dirty_hours VALUES (?, 'ethereum', ?)").run(id, hour);
    expect(claims()).toEqual([]);
    sqlite.exec("DELETE FROM mint_burn_dirty_hours");
    expect(claims()).toEqual([]);
    await certify("recovered");
    expect(claims()).toEqual([{ id: "event" }]);
    sqlite.prepare("UPDATE mint_burn_events SET flow_type = ?").run(excludedClass);
    expect(claims()).toEqual([]);
  });
});

describe("pending-admission catch-up budget", () => {
  it("serves admitted scans before pending conservation, with larger bounded pending ranges", async () => {
    const args = input();
    const result = await runMintBurnConfigPhase(args);
    expect(order).toEqual([
      `boundaries:${configKey(admitted)}`, `scan:${configKey(admitted)}`,
      `boundaries:${configKey(pending)}`, `scan:${configKey(pending)}`,
    ]);
    expect(vi.mocked(syncMintBurnConfigWithRetries).mock.calls.map(([scan]) => scan.scanTo - scan.fromBlock + 1))
      .toEqual([50_000, 160_000]);
    expect(vi.mocked(syncMintBurnConfigWithRetries).mock.calls.map(([scan]) => scan.deadlineMs))
      .toEqual([(NOW + 9 * 60) * 1000, (NOW + 6 * 60) * 1000]);
    expect(result.configBreakdown[1]).toMatchObject({ requestBudgetLimit: 60, requestBudgetUsed: 37 });
    expect(args.budget.count).toBe(53);
    expect(result.criticalContractsSatisfied).toBe(1);
    expect(result.criticalContractsUnsatisfied).toBe(0);
    expect(args.pendingCursorUpdates.get(configKey(pending))).toBe(160_000);
    expect(args.pendingScanCoverage?.get(configKey(pending))?.toBlock).toBe(160_000);
  });

  it("handles admitted-exhausted allowance, deadline boundaries, extended cap, and pending head prep", async () => {
    const a1 = input(); a1.budget.count = 184;
    const r1 = await runMintBurnConfigPhase(a1);
    expect([order, r1.criticalContractsUnsatisfied, a1.budget.count]).toEqual([[`boundaries:${configKey(admitted)}`, `scan:${configKey(admitted)}`], 0, 199]);
    expect(r1.configBreakdown[1]).toMatchObject({ attempted: false, skippedReason: "global-budget-exhausted" });

    order.length = 0; vi.mocked(syncMintBurnConfigWithRetries).mockClear();
    const a2 = input(); a2.preparePendingConfigs = vi.fn();
    a2.reportProgress = async (p) => { if (p.metadata?.configKey === configKey(admitted)) vi.setSystemTime((NOW + 330) * 1000); };
    const r2 = await runMintBurnConfigPhase(a2);
    expect(r2.configBreakdown[1]).toMatchObject({ attempted: false, skippedReason: "runtime-budget-exhausted" });
    expect([r2.runtimeBudgetHit, r2.criticalContractsUnsatisfied, a2.pendingCursorUpdates.get(configKey(admitted))]).toEqual([true, 0, 50_000]);
    expect(a2.preparePendingConfigs).not.toHaveBeenCalled();

    vi.setSystemTime(NOW * 1000); vi.mocked(syncMintBurnConfigWithRetries).mockClear();
    const a3 = input();
    a3.preparePendingConfigs = async (_b, d) => { expect(d).toBe((NOW + 360) * 1000); vi.setSystemTime(d); };
    const r3 = await runMintBurnConfigPhase(a3);
    expect(r3.configBreakdown[1]).toMatchObject({ attempted: false, skippedReason: "runtime-budget-exhausted" });
    expect([vi.mocked(syncMintBurnConfigWithRetries).mock.calls.length, a3.pendingCursorUpdates.get(configKey(admitted)), r3.criticalContractsUnsatisfied]).toEqual([1, 50_000, 0]);

    vi.setSystemTime(NOW * 1000);
    const a4 = input(); a4.configs = [{ ...pending, tier: "extended" }]; a4.lane = "extended";
    expect((await runMintBurnConfigPhase(a4)).configBreakdown[0]).toMatchObject({ requestBudgetLimit: 25, requestBudgetUsed: 13 });
    expect([a4.pendingCursorUpdates.get(configKey(pending)), a4.budget.count]).toEqual([40_000, 14]);

    order.length = 0;
    const a5 = input(), remote = { ...pending, chain: { ...pending.chain, chainId: "pending-synthetic" } };
    a5.configs = [remote, admitted]; a5.pendingAdmissionKeys = new Set([configKey(remote)]);
    a5.preparePendingConfigs = async (b) => { expect(b).toBe(a5.budget); order.push("pending-head"); b.count++; a5.chainContexts.set("pending-synthetic", { ...a5.chainContexts.get("synthetic")! }); };
    await runMintBurnConfigPhase(a5);
    expect([order, a5.budget.count]).toEqual([[`boundaries:${configKey(admitted)}`, `scan:${configKey(admitted)}`, "pending-head", `boundaries:${configKey(remote)}`, `scan:${configKey(remote)}`], 54]);
  });

  it.each([false, true])("shares extended capacity with reactivation and preserves admitted tail (expired=%s)", async (expired) => {
    const args = input(), roster = [3, 4, 5, 6].map((id) => ({ ...admitted, tier: "extended" as const, contractAddress: `0x${String(id).repeat(40)}` }));
    const returning = { ...pending, tier: "extended" as const }, cold = { ...returning, contractAddress: `0x${"7".repeat(40)}` };
    args.configs = [cold, returning, ...roster]; args.pendingAdmissionKeys = new Set([configKey(returning), configKey(cold)]);
    args.reactivationKeys = new Set([configKey(returning)]); args.lane = "extended"; args.budget.limit = 50;
    if (expired) args.reportProgress = async (p) => { if (p.metadata?.configKey === configKey(roster[1]!)) vi.setSystemTime((NOW + 330) * 1000); };
    const result = await runMintBurnConfigPhase(args);
    expect(vi.mocked(syncMintBurnConfigWithRetries).mock.calls.map(([s]) => s.key)).toEqual((expired ? roster.slice(0, 3) : [...roster.slice(0, 2), returning]).map(configKey));
    expect(result.configBreakdown.find((r) => r.key === configKey(returning))).toMatchObject(expired ? { attempted: false, skippedReason: "runtime-budget-exhausted" } : { attempted: true });
    expect([args.pendingCursorUpdates.has(configKey(cold)), args.budget.count <= 50]).toEqual([false, true]);
  });

  it("catches a moving 90-day frontier in 17 runs without starving admitted leg", async () => {
    const args = input(); args.lastBlocksAfterRun.set(configKey(admitted), 2_591_600);
    let runs = 0;
    do {
      args.budget.count = 1; await runMintBurnConfigPhase(args);
      for (const [k, b] of args.pendingCursorUpdates) args.lastBlocksAfterRun.set(k, b);
      const head = args.chainContexts.get("synthetic")!.chainHead!;
      expect([args.lastBlocksAfterRun.get(configKey(admitted)), args.budget.count <= 200]).toEqual([head, true]);
      runs++;
      if (args.lastBlocksAfterRun.get(configKey(pending)) === head) break;
      args.chainContexts.get("synthetic")!.chainHead = head + 600;
    } while (runs < 20);
    expect([runs, args.lastBlocksAfterRun.get(configKey(pending))]).toEqual([17, args.chainContexts.get("synthetic")!.chainHead]);
  });

  it.each(["scan", "conservation"])("isolates a pending %s exception and preserves staged admitted progress", async (stage) => {
    const args = input(), sibling = { ...pending, contractAddress: `0x${"3".repeat(40)}` };
    args.configs = [pending, sibling, admitted]; args.pendingAdmissionKeys = new Set([configKey(pending), configKey(sibling)]);
    const scan = vi.mocked(syncMintBurnConfigWithRetries).getMockImplementation()!;
    const boundaries = vi.mocked(fetchConservationBoundaries).getMockImplementation()!;
    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (req) => {
      if (stage === "scan" && req.key === configKey(pending)) { req.affectedHours.set("partial", { stablecoinId: "synthetic-coin", chainId: "synthetic", hourTs: NOW - 3600 }); throw new Error("pending scan failed"); }
      return scan(req);
    });
    vi.mocked(fetchConservationBoundaries).mockImplementation(async (req) => {
      if (stage === "conservation" && req.requests[0]?.key === configKey(pending)) { req.budget.count++; throw new Error("pending conservation failed"); }
      return boundaries(req);
    });
    const r = await runMintBurnConfigPhase(args);
    expect(r.configBreakdown[1]).toMatchObject({ key: configKey(pending), attempted: true, errors: 1, failedEventDefs: ["pending-scan-exception"], advanceReason: "scan-coverage-unproven", advancedTo: null, requestBudgetLimit: 60, requestBudgetUsed: 60 });
    expect([args.budget.count, r.criticalContractsSatisfied, r.criticalContractsUnsatisfied, r.admittedApiErrors, args.pendingCursorUpdates.has(configKey(pending)), args.pendingScanCoverage?.has(configKey(pending)), args.pendingCursorUpdates.get(configKey(admitted)), args.pendingCursorUpdates.get(configKey(sibling)), args.lastBlocksAfterRun.size, args.affectedHours.has("partial")])
      .toEqual([113, 1, 0, 0, false, false, 50_000, 160_000, 0, stage === "scan"]);
  });

  it("retains pending API failures, isolates prep/scan errors, and preserves admitted throws and aborts", async () => {
    const baseScan = vi.mocked(syncMintBurnConfigWithRetries).getMockImplementation()!;
    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (req) => {
      const res = await baseScan(req);
      return req.key === configKey(pending) ? { ...res, apiErrors: 3, newLastBlock: null, summary: { ...res.summary, errors: 3, advanceReason: "scan-coverage-unproven" } } : res;
    });
    expect(await runMintBurnConfigPhase(input())).toMatchObject({ apiErrors: 3, admittedApiErrors: 0, criticalContractsUnsatisfied: 0 });

    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(baseScan);
    const prepErr = input();
    prepErr.preparePendingConfigs = async (b) => { b.count++; throw new Error("synthetic pending head failed"); };
    const rPrep = await runMintBurnConfigPhase(prepErr);
    expect(rPrep.configBreakdown[1]).toMatchObject({ attempted: false, errors: 1, skippedReason: "pending-chain-context-failed" });
    expect([rPrep.criticalContractsSatisfied, rPrep.criticalContractsUnsatisfied, prepErr.budget.count < prepErr.budget.limit, prepErr.pendingCursorUpdates.get(configKey(admitted)), prepErr.pendingCursorUpdates.has(configKey(pending))])
      .toEqual([1, 0, true, 50_000, false]);

    const prepAbort = input(), pc = new AbortController(), pStop = new Error("stop pending preparation");
    prepAbort.signal = pc.signal; prepAbort.preparePendingConfigs = async () => { pc.abort(pStop); throw pStop; };
    await expect(runMintBurnConfigPhase(prepAbort)).rejects.toBe(pStop);

    vi.mocked(syncMintBurnConfigWithRetries).mockRejectedValueOnce(new Error("admitted scan failed"));
    await expect(runMintBurnConfigPhase(input())).rejects.toThrow("admitted scan failed");

    for (const kind of ["signal", "abort-error"] as const) {
      const a = input(), ctl = new AbortController(), stop = new Error("stop pending work");
      if (kind === "abort-error") stop.name = "AbortError";
      a.signal = ctl.signal;
      vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (req) => {
        if (req.key === configKey(pending)) { if (kind === "signal") ctl.abort(stop); throw stop; }
        return baseScan(req);
      });
      await expect(runMintBurnConfigPhase(a)).rejects.toBe(stop);
    }
  });

  const prefetchEp = { url: "https://e.test", operator: "alchemy" as const, keyed: true, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "full" as const };
  const prefetchCtx = (chainId: string) => new Map([[chainId, { chainHead: 100, rpcEndpoints: [prefetchEp], endpointHeads: new Map([[prefetchEp.url, 100]]), chainTimestampCache: new Map(), txContextCache: new Map() }]]);
  const mkXfer = (chainId: string, id: string, hex: number) => makeMintBurnConfig({ chain: { chainId }, events: transferMintBurn(),
    asset: { stablecoinId: id, startBlock: 1, contractAddress: `0x${hex.toString(16).padStart(40, "0")}`, tier: "extended" } });
  const stubLogs = (onLogs: (addrs: string[]) => unknown[]) => vi.stubGlobal("fetch", vi.fn(async (_u, o: RequestInit) => {
    const b = JSON.parse(String(o.body)) as { id: number; method: string; params: [{ address: string | string[] }] };
    const result = b.method === "eth_getLogs" ? onLogs(Array.isArray(b.params[0].address) ? b.params[0].address : [b.params[0].address]) : "0x1000";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }));
  }));

  it("chunks <=16 prefetch calls, honors prefetchMaxCalls, and discounts attempt-0 floor", async () => {
    const cfgs = Array.from({ length: 18 }, (_, i) => mkXfer("ethereum", `c-${i}`, i + 1));
    const sizes: number[] = [];
    stubLogs((a) => { sizes.push(a.length); return []; });
    const run = (prefetchMaxCalls: number) => runMintBurnConfigPhase({ ...input(), configs: cfgs, pendingAdmissionKeys: new Set(),
      lane: "extended", budget: { count: 0, limit: 200 }, prefetchMaxCalls, chainContexts: prefetchCtx("ethereum") });
    expect((await run(4)).contractsProcessed).toBe(18);
    expect([sizes, vi.mocked(syncMintBurnConfigWithRetries).mock.calls.every(([s]) => s.prefetchedLogs?.byEventLabel.size === 2),
      mintBurnScanRequestFloor({ config: cfgs[0]!, fromBlock: 1, scanTo: 100, rpcEndpoints: [prefetchEp] }),
      mintBurnScanRequestFloor({ config: cfgs[0]!, fromBlock: 1, scanTo: 100, rpcEndpoints: [prefetchEp], prefetchedEventCount: 2 })])
      .toEqual([[16, 16, 2, 2], true, 4, 2]);
    sizes.length = 0; vi.mocked(syncMintBurnConfigWithRetries).mockClear();
    await run(2);
    expect([sizes, vi.mocked(syncMintBurnConfigWithRetries).mock.calls.slice(16).every(([s]) => s.prefetchedLogs == null)]).toEqual([[16, 16], true]);
  });

  it("bounds interleaved prefetch retained cache to <=16 and enforces prefetch wall-clock deadline", async () => {
    const cfgs = Array.from({ length: 32 }, (_, i) => mkXfer("ethereum", `i-${i}`, i + 1));
    const lastBlocks = new Map(cfgs.map((c, i) => [configKey(c), i % 2 === 0 ? 0 : 50]));
    const retained = new Set<string>();
    let maxRetained = 0, prefetchCalls = 0, expireClock = false;
    const baseScan = vi.mocked(syncMintBurnConfigWithRetries).getMockImplementation()!;
    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (scan) => { retained.delete(scan.config.contractAddress.toLowerCase()); return baseScan(scan); });
    stubLogs((addrs) => {
      prefetchCalls++;
      for (const a of addrs) retained.add(a.toLowerCase());
      maxRetained = Math.max(maxRetained, retained.size);
      if (expireClock) vi.setSystemTime(Date.now() + MINT_BURN_CONSERVATION_PREPASS_MAX_MS);
      return [];
    });
    await runMintBurnConfigPhase({ ...input(), configs: cfgs, pendingAdmissionKeys: new Set(), lane: "extended", budget: { count: 0, limit: 200 }, lastBlocksAfterRun: new Map(lastBlocks), chainContexts: prefetchCtx("ethereum") });
    expect([maxRetained <= 16, maxRetained, retained.size]).toEqual([true, 16, 0]);
    prefetchCalls = 0; expireClock = true;
    await runMintBurnConfigPhase({ ...input(), configs: cfgs.slice(0, 4).filter((_, i) => i % 2 === 0), pendingAdmissionKeys: new Set(), lane: "extended", budget: { count: 0, limit: 200 }, lastBlocksAfterRun: new Map(), chainContexts: prefetchCtx("ethereum") });
    expect(prefetchCalls).toBe(1);
  });

  it("batches same-range pending legs separately from admitted legs, respecting deadline, fork conflict, and priority turns", async () => {
    const adm = [mkXfer("bsc", "a1", 1), mkXfer("bsc", "a2", 2)], ret = [mkXfer("bsc", "r1", 3), mkXfer("bsc", "r2", 4)], pend = [mkXfer("bsc", "p1", 5), mkXfer("bsc", "p2", 6), mkXfer("bsc", "p3", 7)];
    const batches: string[][] = []; let fork = false;
    stubLogs((addrs) => {
      batches.push(addrs);
      return fork ? addrs.map((address, idx) => ({
        address, topics: [transferMintBurn()[0]!.topicHash, `0x${"0".repeat(64)}`, `0x${"1".repeat(64)}`], data: `0x${"0".repeat(63)}1`,
        blockNumber: "0x1", blockHash: `0x${(idx + 1).toString(16).padStart(64, "0")}`, transactionHash: `0x${(idx + 1).toString(16).padStart(64, "0")}`,
        transactionIndex: "0x0", logIndex: "0x0", removed: false,
      })) : [];
    });
    const run = (extra: Partial<Parameters<typeof runMintBurnConfigPhase>[0]> = {}) => runMintBurnConfigPhase({
      ...input(), configs: [...adm, ...ret, ...pend], lane: "extended", budget: { count: 0, limit: 200 },
      pendingAdmissionKeys: new Set([...ret, ...pend].map(configKey)), reactivationKeys: new Set(ret.map(configKey)),
      chainContexts: prefetchCtx("bsc"), ...extra,
    });
    const r = await run(), admSet = new Set(adm.map((c) => c.contractAddress.toLowerCase()));
    expect([r.contractsProcessed, r.phaseDurationsMs, batches.map((b) => b.length)]).toEqual([7, { conservationPrepass: 0, configPhase: 0 }, [3, 3, 2, 2]]);
    expect(batches.every((b) => b.every((a) => !admSet.has(a)) || b.every((a) => admSet.has(a)))).toBe(true);
    expect(vi.mocked(syncMintBurnConfigWithRetries).mock.calls.filter(([s]) => !admSet.has(s.config.contractAddress.toLowerCase())).every(([s]) => s.prefetchedLogs?.byEventLabel.size === 2)).toBe(true);
    batches.length = 0; vi.mocked(syncMintBurnConfigWithRetries).mockClear(); fork = true;
    await run({ configs: [...pend], pendingAdmissionKeys: new Set(pend.map(configKey)), reactivationKeys: new Set() });
    expect(vi.mocked(syncMintBurnConfigWithRetries).mock.calls.every(([s]) => s.prefetchedLogs == null)).toBe(true);
    batches.length = 0; vi.mocked(syncMintBurnConfigWithRetries).mockClear(); fork = false; vi.setSystemTime((NOW + 330) * 1000);
    const expired = await run({ configs: [...pend], pendingAdmissionKeys: new Set(pend.map(configKey)), reactivationKeys: new Set() });
    expect([batches.length, expired.contractsProcessed, expired.contractsSkipped]).toEqual([0, 0, 3]);
    vi.setSystemTime(NOW * 1000);
    const many = Array.from({ length: 20 }, (_, i) => mkXfer("bsc", `q${i}`, i + 20));
    const spy = vi.spyOn(mintBurnRpc, "fetchMintBurnLogsMultiAddress").mockImplementation(async (_ep, _a, _t, _f, _to, b) => {
      b.count += 1; throw new Error("boom");
    });
    await run({ configs: many, pendingAdmissionKeys: new Set(many.map(configKey)), reactivationKeys: new Set(), prefetchMaxCalls: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
