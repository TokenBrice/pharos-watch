import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { makeMintBurnConfig } from "../../../test-helpers/__shared/mint-burn-config";
import * as evmRpc from "../../../lib/evm-rpc";
import { fetchConservationBoundaries } from "../../../lib/mint-burn-conservation";
import { MINT_BURN_CONFIGS } from "../../../lib/mint-burn-contracts";
import { collectAffectedHours, recalcAffectedHours } from "../../../lib/mint-burn-pipeline/persistence";
import { commitMintBurnMaterializedCoverage, mintBurnScanFingerprint } from "../../../lib/mint-burn-pipeline/scan-coverage";
import { runMintBurnSupplyReconciliation } from "../../../lib/mint-burn-supply-reconciliation";
import { mintBurnTapeEligibleSql } from "../../../lib/mint-burn-tape-claim";
import { createMintBurnConfigSummary } from "../sync-config";
import { mintBurnScanRequestFloor, syncMintBurnConfigWithRetries } from "../scan-with-retry";
import { mintBurnConfigKey as configKey } from "../../../lib/mint-burn-contract-identity";
import { MINT_BURN_MULTI_ADDRESS_BATCH_SIZE, runMintBurnConfigPhase } from "../run-configs";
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

  it("leaves pending work unstarted when admitted scans exhaust the allowance", async () => {
    const args = input();
    args.budget.count = 184;
    const result = await runMintBurnConfigPhase(args);
    expect(order).toEqual([`boundaries:${configKey(admitted)}`, `scan:${configKey(admitted)}`]);
    expect(result.configBreakdown[1]).toMatchObject({ attempted: false, skippedReason: "global-budget-exhausted" });
    expect(result.criticalContractsUnsatisfied).toBe(0);
    expect(args.budget.count).toBe(199);
  });

  it.each([false, true])("shares extended capacity with reactivation and preserves the admitted tail after expiry=%s", async (expired) => {
    const args = input();
    const roster = [3, 4, 5, 6].map((id) => ({ ...admitted, tier: "extended" as const,
      contractAddress: `0x${String(id).repeat(40)}` }));
    const returning = { ...pending, tier: "extended" as const };
    const cold = { ...returning, contractAddress: `0x${"7".repeat(40)}` };
    args.configs = [cold, returning, ...roster];
    args.pendingAdmissionKeys = new Set([configKey(returning), configKey(cold)]);
    args.reactivationKeys = new Set([configKey(returning)]);
    args.lane = "extended";
    args.budget.limit = 50;
    if (expired) args.reportProgress = async (progress) => {
      if (progress.metadata?.configKey === configKey(roster[1]!)) vi.setSystemTime((NOW + 330) * 1000);
    };
    const result = await runMintBurnConfigPhase(args);
    expect(vi.mocked(syncMintBurnConfigWithRetries).mock.calls.map(([scan]) => scan.key)).toEqual(
      (expired ? roster.slice(0, 3) : [...roster.slice(0, 2), returning]).map(configKey));
    expect(result.configBreakdown.find((row) => row.key === configKey(returning))).toMatchObject(
      expired ? { attempted: false, skippedReason: "runtime-budget-exhausted" } : { attempted: true });
    expect(args.pendingCursorUpdates.has(configKey(cold))).toBe(false);
    expect(args.budget.count).toBeLessThanOrEqual(50);
  });

  it("does not degrade admitted coverage when only pending work misses the deadline", async () => {
    const args = input();
    args.preparePendingConfigs = vi.fn();
    args.reportProgress = async (progress) => {
      if (progress.metadata?.configKey === configKey(admitted)) vi.setSystemTime((NOW + 5 * 60 + 30) * 1000);
    };
    const result = await runMintBurnConfigPhase(args);
    expect(result.configBreakdown[1]).toMatchObject({ attempted: false, skippedReason: "runtime-budget-exhausted" });
    expect(result.runtimeBudgetHit).toBe(true);
    expect(result.criticalContractsUnsatisfied).toBe(0);
    expect(args.preparePendingConfigs).not.toHaveBeenCalled();
    expect(args.pendingCursorUpdates.get(configKey(admitted))).toBe(50_000);
  });

  it("holds pending scans after slow head preparation reaches its earlier deadline", async () => {
    const args = input();
    args.preparePendingConfigs = async (_budget, deadlineMs) => {
      expect(deadlineMs).toBe((NOW + 6 * 60) * 1000);
      vi.setSystemTime(deadlineMs);
    };
    const result = await runMintBurnConfigPhase(args);
    expect(result.configBreakdown[1]).toMatchObject({ attempted: false, skippedReason: "runtime-budget-exhausted" });
    expect(syncMintBurnConfigWithRetries).toHaveBeenCalledTimes(1);
    expect(args.pendingCursorUpdates.get(configKey(admitted))).toBe(50_000);
    expect(result.criticalContractsUnsatisfied).toBe(0);
  });

  it("keeps the extended per-config cap, reserving budget for its deferred conservation reads and retry prefix", async () => {
    const args = input();
    const extended = { ...pending, tier: "extended" as const };
    args.configs = [extended];
    args.lane = "extended";
    const result = await runMintBurnConfigPhase(args);
    expect(result.configBreakdown[0]).toMatchObject({ requestBudgetLimit: 25, requestBudgetUsed: 13 });
    expect(args.pendingCursorUpdates.get(configKey(pending))).toBe(40_000);
    expect(args.budget.count).toBe(14);
  });

  it("catches a moving 90-day frontier in seventeen half-hour runs without starving the admitted leg", async () => {
    const args = input();
    args.lastBlocksAfterRun.set(configKey(admitted), 2_591_600);
    let runs = 0;
    do {
      args.budget.count = 1;
      await runMintBurnConfigPhase(args);
      for (const [key, block] of args.pendingCursorUpdates) args.lastBlocksAfterRun.set(key, block);
      const head = args.chainContexts.get("synthetic")!.chainHead!;
      expect(args.lastBlocksAfterRun.get(configKey(admitted))).toBe(head);
      expect(args.budget.count).toBeLessThanOrEqual(200);
      runs++;
      if (args.lastBlocksAfterRun.get(configKey(pending)) === head) break;
      args.chainContexts.get("synthetic")!.chainHead = head + 600;
    } while (runs < 20);
    expect(runs).toBe(17);
    expect(args.lastBlocksAfterRun.get(configKey(pending))).toBe(args.chainContexts.get("synthetic")!.chainHead);
  });

  it("prepares pending chain heads only after admitted scans, charging the phase budget", async () => {
    const args = input();
    const remotePending = { ...pending, chain: { ...pending.chain, chainId: "pending-synthetic" } };
    args.configs = [remotePending, admitted];
    args.pendingAdmissionKeys = new Set([configKey(remotePending)]);
    args.preparePendingConfigs = async (budget) => {
      expect(budget).toBe(args.budget);
      order.push("pending-head");
      budget.count++;
      args.chainContexts.set("pending-synthetic", { ...args.chainContexts.get("synthetic")! });
    };
    await runMintBurnConfigPhase(args);
    expect(order).toEqual([
      `boundaries:${configKey(admitted)}`, `scan:${configKey(admitted)}`, "pending-head",
      `boundaries:${configKey(remotePending)}`, `scan:${configKey(remotePending)}`,
    ]);
    expect(args.budget.count).toBe(54);
  });

  it("retains pending API failures without charging admitted health", async () => {
    const scan = vi.mocked(syncMintBurnConfigWithRetries).getMockImplementation()!;
    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (request) => {
      const result = await scan(request);
      return request.key === configKey(pending) ? { ...result, apiErrors: 3, newLastBlock: null,
        summary: { ...result.summary, errors: 3, advanceReason: "scan-coverage-unproven" } } : result;
    });
    const result = await runMintBurnConfigPhase(input());
    expect(result.apiErrors).toBe(3);
    expect(result.admittedApiErrors).toBe(0);
    expect(result.criticalContractsUnsatisfied).toBe(0);
  });

  it.each(["scan", "conservation"])("isolates a pending %s exception and preserves staged admitted progress", async (stage) => {
    const args = input();
    const sibling = { ...pending, contractAddress: `0x${"3".repeat(40)}` };
    args.configs = [pending, sibling, admitted];
    args.pendingAdmissionKeys = new Set([configKey(pending), configKey(sibling)]);
    const scan = vi.mocked(syncMintBurnConfigWithRetries).getMockImplementation()!;
    const boundaries = vi.mocked(fetchConservationBoundaries).getMockImplementation()!;
    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (request) => {
      if (stage === "scan" && request.key === configKey(pending)) {
        request.affectedHours.set("partial", { stablecoinId: "synthetic-coin", chainId: "synthetic", hourTs: NOW - 3600 });
        throw new Error("synthetic pending scan failed after a partial write");
      }
      return scan(request);
    });
    vi.mocked(fetchConservationBoundaries).mockImplementation(async (request) => {
      if (stage === "conservation" && request.requests[0]?.key === configKey(pending)) {
        request.budget.count++;
        throw new Error("synthetic pending conservation failed");
      }
      return boundaries(request);
    });
    const result = await runMintBurnConfigPhase(args);
    expect(result.configBreakdown[1]).toMatchObject({
      key: configKey(pending), attempted: true, errors: 1, failedEventDefs: ["pending-scan-exception"],
      advanceReason: "scan-coverage-unproven", advancedTo: null, requestBudgetLimit: 60, requestBudgetUsed: 60,
    });
    expect(args.budget.count).toBe(113);
    expect(result.criticalContractsSatisfied).toBe(1);
    expect(result.criticalContractsUnsatisfied).toBe(0);
    expect(result.admittedApiErrors).toBe(0);
    expect(args.pendingCursorUpdates.has(configKey(pending))).toBe(false);
    expect(args.pendingScanCoverage?.has(configKey(pending))).toBe(false);
    expect(args.pendingCursorUpdates.get(configKey(admitted))).toBe(50_000);
    expect(args.pendingCursorUpdates.get(configKey(sibling))).toBe(160_000);
    expect(args.lastBlocksAfterRun.size).toBe(0);
    expect(args.affectedHours.has("partial")).toBe(stage === "scan");
  });

  it("still throws an admitted scan exception", async () => {
    vi.mocked(syncMintBurnConfigWithRetries).mockRejectedValue(new Error("admitted scan failed"));
    await expect(runMintBurnConfigPhase(input())).rejects.toThrow("admitted scan failed");
    expect(syncMintBurnConfigWithRetries).toHaveBeenCalledTimes(1);
  });

  it.each(["signal", "abort-error"])("preserves %s cancellation during pending scans", async (kind) => {
    const args = input();
    const controller = new AbortController();
    args.signal = controller.signal;
    const scan = vi.mocked(syncMintBurnConfigWithRetries).getMockImplementation()!;
    const stop = new Error("stop pending work");
    if (kind === "abort-error") stop.name = "AbortError";
    vi.mocked(syncMintBurnConfigWithRetries).mockImplementation(async (request) => {
      if (request.key === configKey(pending)) {
        if (kind === "signal") controller.abort(stop);
        throw stop;
      }
      return scan(request);
    });
    await expect(runMintBurnConfigPhase(args)).rejects.toBe(stop);
  });

  it("isolates pending chain preparation exceptions without spending admitted allowance", async () => {
    const args = input();
    args.preparePendingConfigs = async (budget) => {
      budget.count++;
      throw new Error("synthetic pending head failed");
    };
    const result = await runMintBurnConfigPhase(args);
    expect(result.configBreakdown[1]).toMatchObject({ attempted: false, errors: 1, skippedReason: "pending-chain-context-failed" });
    expect(result.criticalContractsSatisfied).toBe(1);
    expect(result.criticalContractsUnsatisfied).toBe(0);
    expect(args.budget.count).toBeLessThan(args.budget.limit);
    expect(args.pendingCursorUpdates.get(configKey(admitted))).toBe(50_000);
    expect(args.pendingCursorUpdates.has(configKey(pending))).toBe(false);
    expect(syncMintBurnConfigWithRetries).toHaveBeenCalledTimes(1);
  });

  it("preserves cancellation during pending chain preparation", async () => {
    const args = input();
    const controller = new AbortController();
    args.signal = controller.signal;
    const stop = new Error("stop pending preparation");
    args.preparePendingConfigs = async () => {
      controller.abort(stop);
      throw stop;
    };
    await expect(runMintBurnConfigPhase(args)).rejects.toBe(stop);
  });

  it("chunks <=16 prefetch calls, honors prefetchMaxCalls, and discounts attempt-0 floor", async () => {
    const cfgs = Array.from({ length: 18 }, (_, i) => makeMintBurnConfig({ chain: { chainId: "ethereum" }, events: transferMintBurn(),
      asset: { stablecoinId: `c-${i}`, startBlock: 1, contractAddress: `0x${(i + 1).toString(16).padStart(40, "0")}`, tier: "extended" } }));
    const sizes: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u, o: RequestInit) => {
      const b = JSON.parse(String(o.body)) as { id: number; method: string; params: [{ address: string | string[] }] };
      if (b.method === "eth_getLogs") sizes.push(Array.isArray(b.params[0].address) ? b.params[0].address.length : 1);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: b.method === "eth_getLogs" ? [] : "0x1000" }));
    }));
    const ep = { url: "https://e.test", operator: "alchemy" as const, keyed: true, position: "registry" as const, stateHistory: "archive" as const, logsHistory: "full" as const };
    const run = (prefetchMaxCalls: number) => runMintBurnConfigPhase({ ...input(), configs: cfgs, pendingAdmissionKeys: new Set(),
      lane: "extended", budget: { count: 0, limit: 200 }, prefetchMaxCalls,
      chainContexts: new Map([["ethereum", { chainHead: 100, rpcEndpoints: [ep], endpointHeads: new Map([[ep.url, 100]]), chainTimestampCache: new Map(), txContextCache: new Map() }]]) });
    expect((await run(4)).contractsProcessed).toBe(18);
    expect([sizes, vi.mocked(syncMintBurnConfigWithRetries).mock.calls.every(([s]) => s.prefetchedLogs?.byEventLabel.size === 2),
      mintBurnScanRequestFloor({ config: cfgs[0]!, fromBlock: 1, scanTo: 100, rpcEndpoints: [ep] }),
      mintBurnScanRequestFloor({ config: cfgs[0]!, fromBlock: 1, scanTo: 100, rpcEndpoints: [ep], prefetchedEventCount: 2 })])
      .toEqual([[MINT_BURN_MULTI_ADDRESS_BATCH_SIZE, MINT_BURN_MULTI_ADDRESS_BATCH_SIZE, 2, 2], true, 4, 2]);
    sizes.length = 0; vi.mocked(syncMintBurnConfigWithRetries).mockClear();
    await run(2);
    expect([sizes, vi.mocked(syncMintBurnConfigWithRetries).mock.calls.slice(16).every(([s]) => s.prefetchedLogs == null)])
      .toEqual([[MINT_BURN_MULTI_ADDRESS_BATCH_SIZE, MINT_BURN_MULTI_ADDRESS_BATCH_SIZE], true]);
  });
});
