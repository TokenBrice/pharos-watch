import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  mintBurnEventInsertBinds,
  makeMintBurnDb,
  mintBurnScanResult,
  mintBurnTestHash,
  makeMintBurnMintLog as makeMintLog,
  resetMintBurnMocks,
  seedMintBurnAdmissions,
  MINT_BURN_TRANSFER_TOPIC as TRANSFER_TOPIC,
  MINT_BURN_ZERO_TOPIC as ZERO_TOPIC,
  USDT_CONTRACT,
  type MintBurnDbOptions,
} from "./mint-burn.test-support";

const CCIP_BURNED_TOPIC = "0x696de425f79f4a40bc6d2122ca50507f0efbeabbff86a84871b7196ab8ea8df7";

vi.mock("../../lib/mint-burn-contracts", async () => {
  // The hoisted factory runs before static bindings; use the registry-free builder to avoid a mock import cycle.
  const { makeMintBurnConfig } = await import("../../test-helpers/__shared/mint-burn-config");
  const transferEvent = (direction: "mint" | "burn") => ({
    signature: "Transfer(address,address,uint256)",
    topicHash: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    direction, amountEncoding: "transfer-value" as const,
    filterTopic: { index: direction === "mint" ? 1 : 2,
      value: "0x0000000000000000000000000000000000000000000000000000000000000000" },
  });
  return {
    buildMintBurnScope: vi.fn((configs: Array<{ chain: { chainId: string } }>) => ({
      chainIds: [...new Set(configs.map((config) => config.chain.chainId))],
      label: "Ethereum",
    })),
    getMintBurnConfigsForStablecoin: vi.fn((stablecoinId: string) =>
      stablecoinId === "usdt-tether"
        ? [makeMintBurnConfig({
            asset: {
              contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
              tier: "critical",
            },
            adapter: "mixed",
          })]
        : [],
    ),
    getMintBurnTrackedPairs: vi.fn(() => new Set([
      "usdt-tether|ethereum",
      "usdc-circle|ethereum",
    ])),
    MINT_BURN_CONFIGS: [
      makeMintBurnConfig({
        asset: {
          contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
          tier: "critical",
        },
        adapter: "mixed",
        events: [
          transferEvent("mint"),
          transferEvent("burn"),
        ],
        bridgeDetection: {
          protocol: "ccip",
          knownBridgePoolAddresses: ["0x9359cd75549dae00cdd8d22297bc9b13fbbe4b79"],
          tokenAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
        },
      }),
      makeMintBurnConfig({
        asset: {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
          startBlockSource: "default-coverage-floor-2026-03-24",
          startBlockConfidence: "low",
          tier: "extended",
        },
        adapter: "transfer-zero-address",
        events: [
          transferEvent("mint"),
        ],
      }),
    ],
  };
});

import { syncMintBurn } from "../sync-mint-burn";
import { MintBurnRun } from "../mint-burn/run";
import { getMintBurnFinalizedHead, mintBurnAlchemyEndpoint } from "../../lib/mint-burn-pipeline/rpc";
import { mintBurnScanFingerprint } from "../../lib/mint-burn-pipeline/scan-coverage";
import { syncMintBurnConfig } from "../mint-burn/sync-config";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";
import { batchExecute } from "../../lib/db";
import { recalcAffectedHours } from "../../lib/mint-burn-pipeline/persistence";
import { getNullPriceBacklog } from "../../lib/mint-burn-pipeline/price-heal";
import { sweepRecentRoundtrips } from "../../lib/mint-burn-pipeline/roundtrip-sweep";
import {
  fetchAlchemyLogs,
  getAlchemyTransactionContextBatchMany,
  resolveBlockTimestamps,
} from "../../lib/alchemy-logs";
import { createBudget, decodeUint256AtSlotOrNull } from "../../lib/evm-logs";
import * as mintBurnConservation from "../../lib/mint-burn-conservation";
import * as mintBurnReconciliation from "../../lib/mint-burn-supply-reconciliation";
import * as coverageRepair from "../mint-burn/repair-coverage";
import * as supplyRepair from "../mint-burn/repair-supply-proofs";
import * as phases from "../mint-burn/run-configs";
import type * as DbModule from "../../lib/db";
import type * as PersistenceModule from "../../lib/mint-burn-pipeline/persistence";
import { withRpcRequestObserver } from "../../lib/rpc-request-observer";

const USDT_CONFIG_KEY = `ethereum-${USDT_CONTRACT}`;

// Keep the default event fixtures inside one inclusive 50k request ending at finality.
function makeDb(options: MintBurnDbOptions = {}) {
  return makeMintBurnDb({
    admittedConfigs: MINT_BURN_CONFIGS,
    syncRows: [
      { config_key: USDT_CONFIG_KEY, last_block: 21_950_000 },
      { config_key: "ethereum-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", last_block: 21_950_000 },
    ],
    ...options,
  });
}

const sqliteFixtures = createLatestSchemaFixtureTracker();

function scanConfig(overrides: Pick<Parameters<typeof syncMintBurnConfig>[0], "db" | "config" | "fromBlock" | "scanTo">) {
  return syncMintBurnConfig({
    key: USDT_CONFIG_KEY, tier: "critical", chainHead: 22_000_000,
    rpcEndpoints: [mintBurnAlchemyEndpoint("https://eth-mainnet.g.alchemy.com/v2/")],
    configBudgetLimit: 200, runTimestamp: 1_718_650_752,
    priceContext: {
      priceObservations: new Map([["usdt-tether", { price: 1, observedAt: 1_718_650_752, source: "binance", observedAtMode: "local_fetch" }]]),
      priceHistory: new Map(),
    },
    chainTimestampCache: new Map(), txContextCache: new Map(), affectedHours: new Map(),
    ...overrides,
  });
}


function topicAddress(address: string): string {
  const raw = address.toLowerCase().replace(/^0x/, "");
  return `0x${"0".repeat(24)}${raw}`;
}

function makeBurnLog(opts: { blockNumber?: number; txHash?: string; logIndex?: number; sender?: string } = {}) {
  const sender = opts.sender ?? "0x1234000000000000000000000000000000000000";
  return { ...makeMintLog({ ...opts, txHash: opts.txHash ?? mintBurnTestHash(10) }),
    topics: [TRANSFER_TOPIC, topicAddress(sender), ZERO_TOPIC] };
}

function makeReceiptLog(txHash: string, topics: string[]) {
  return {
    address: "0x80226fc0ee2b096224eeac085bb9a8cba1146f7d",
    topics,
    data: "0x",
    blockNumber: "0x14fb180",
    transactionHash: txHash,
    transactionIndex: "0x0",
    blockHash: mintBurnTestHash(2),
    logIndex: "0x0",
    removed: false,
  };
}

const mockUsdtBlockTimestamp = () => vi.mocked(resolveBlockTimestamps).mockResolvedValueOnce(new Map([[22_000_000, 1_718_650_752]]));

async function runMintBurn(db: D1Database) {
  const result = await syncMintBurn(db, "alchemy-key");
  const meta = JSON.parse(result.metadata);
  return { meta, result };
}

/** Answers the next log scans in this order. */
const mockScans = (...scans: Parameters<typeof mintBurnScanResult>[]) =>
  scans.forEach((scan) => vi.mocked(fetchAlchemyLogs).mockResolvedValueOnce(mintBurnScanResult(...scan)));

describe("syncMintBurn", () => {
  beforeEach(() => {
    resetMintBurnMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sqliteFixtures.closeAll();
  });

  it("reports inserted rows (not parsed rows) through the MintBurnRun aggregate", async () => {
    const db = makeDb();

    mockScans([22_000_000, [makeMintLog(), makeMintLog({ txHash: mintBurnTestHash(11), logIndex: 1 })]], [22_000_000], [22_000_000]);

    mockUsdtBlockTimestamp();

    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      if (statements.some((statement) => (statement as unknown as { sql: string }).sql.includes("INSERT OR IGNORE INTO mint_burn_events"))) {
        return (await batch(statements)).map((result, index) => ({ ...result, meta: { ...result.meta, changes: index === 1 ? 1 : 0 } }));
      }
      return batch(statements);
    });

    const result = await new MintBurnRun(db, "alchemy-key").execute();

    expect(result.itemCount).toBe(1);
    const meta = JSON.parse(result.metadata);
    expect(meta.rowsParsed).toBe(2);
    expect(meta.rowsInserted).toBe(1);
    expect(meta.rowsIgnored).toBe(1);
  });

  it("applies disabled symbols and reports configsDisabled", async () => {
    const db = makeDb();

    const result = await syncMintBurn(db, "alchemy-key", {
      disabledSymbols: ["USDC"],
    });

    const meta = JSON.parse(result.metadata);
    expect(meta.configsDisabled).toBe(1);
    expect(meta.sourceCoverage.contractsEnabled).toBe(1);
  });

  it("returns an empty disabled run before requiring the API key", async () => {
    const result = await new MintBurnRun(makeDb(), null, {
      lane: "extended",
      disabledSymbols: ["USDT", "USDC"],
    }).execute();

    expect(result).toMatchObject({ itemCount: 0, status: "ok" });
    expect(JSON.parse(result.metadata)).toMatchObject({
      lane: "extended",
      jobName: "sync-mint-burn-extended",
      outputPublishedAt: null,
      sourceCoverage: { contractsEnabled: 0, contractsDisabled: 1 },
    });
    expect(fetchAlchemyLogs).not.toHaveBeenCalled();
  });

  it.each([
    { disabledSymbols: ["USDT"], disabledConfigIds: [], protectedRows: 1 },
    { disabledSymbols: ["USDT", "USDC"], disabledConfigIds: [], protectedRows: 0 },
    { disabledSymbols: ["USDT"], disabledConfigIds: ["usdc-circle"], protectedRows: 0 },
    { disabledSymbols: ["USDT"], disabledConfigIds: ["ethereum-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], protectedRows: 0 },
  ])("applies all-lane runtime enablement to critical retention: %j", async (scenario) => {
    const { sqlite, db } = sqliteFixtures.open();
    seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
    const nowSec = Math.floor(Date.now() / 1000);
    const timestamp = nowSec - 10 * 86_400;
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd, tx_hash, block_number, timestamp, explorer_tx_url)
      VALUES ('extended-frontier', 'usdc-circle', 'USDC', 'ethereum', 'mint', 1, 1, '0xextended', 1, ?, 'https://etherscan.io/tx/0xextended')`)
      .run(timestamp);
    sqlite.prepare("INSERT INTO mint_burn_hourly (stablecoin_id, chain_id, hour_ts) VALUES ('usdc-circle', 'ethereum', ?)")
      .run(Math.floor(timestamp / 3600) * 3600);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('tape-projector:cursor:mint_burn.large_flow', ?, ?)")
      .run(String(nowSec), nowSec);

    const result = await syncMintBurn(db, "alchemy-key", { lane: "critical", ...scenario });
    const metadata = JSON.parse(result.metadata);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM mint_burn_events").get())
      .toEqual({ count: scenario.protectedRows });
    expect(metadata.retention.eventRows.deletedRows).toBe(1 - scenario.protectedRows);
    expect(metadata.retention.frontierProtection.configs).toHaveLength(scenario.protectedRows);
    if (scenario.protectedRows) {
      expect(metadata.retention.frontierProtection.configs[0]).toMatchObject({
        stablecoinId: "usdc-circle", lastBlock: null, lagBlocks: null,
      });
    }
    expect(metadata.retention.error).toBeNull();
  });

  it("uses exact scan range (maxRange blocks inclusive)", async () => {
    const db = makeDb();

    await syncMintBurn(db, "alchemy-key");

    const firstCall = vi.mocked(fetchAlchemyLogs).mock.calls[0];
    const fromBlock = firstCall[3] as number;
    const toBlock = firstCall[4] as number;
    expect(toBlock - fromBlock + 1).toBe(50_000);
  });

  it("advances full-success event scans across the complete finalized range", async () => {
    const db = makeDb();
    const config = MINT_BURN_CONFIGS[0]!;

    mockScans([21_949_999, [makeMintLog({ blockNumber: 21_910_000 })]], [21_949_999]);
    vi.mocked(resolveBlockTimestamps).mockResolvedValueOnce(new Map([[21_910_000, 1_718_650_752]]));

    const result = await scanConfig({ db, config, fromBlock: 21_900_000, scanTo: 21_949_999 });

    expect(result.summary.maxBlockSeen).toBe(21_910_000);
    expect(result.summary.advanceReason).toBe("full-success-events");
    expect(result.summary.advancedTo).toBe(21_949_999);
    expect(result.newLastBlock).toBe(21_949_999);
  });

  it("fences provider logs outside the requested scan range", async () => {
    const db = makeDb();
    const config = MINT_BURN_CONFIGS[0]!;

    mockScans([21_960_000, [makeMintLog({ blockNumber: 21_910_000 })]], [21_960_000]);
    vi.mocked(resolveBlockTimestamps).mockResolvedValueOnce(new Map([
      [21_955_001, 1_718_650_750], [21_960_000, 1_718_650_752],
    ]));

    const result = await scanConfig({ db, config, fromBlock: 21_955_001, scanTo: 21_960_000 });

    expect(result.summary.rowsRead).toBe(0);
    expect(result.summary.rowsParsed).toBe(0);
    expect(result.summary.rowsDropped).toBe(0);
    expect(result.summary.maxBlockSeen).toBe(0);
    expect(result.summary.sourceFailureReason).toBe("invalid-raw-log");
    expect(result.summary.advancedTo).toBeNull();
    expect(result.newLastBlock).toBeNull();
    expect(result.scanCoverage).toBeUndefined();
  });

  it("counts truncated amount data as decode failure instead of dust", async () => {
    const db = makeDb();
    const config = MINT_BURN_CONFIGS[0]!;
    const failedBlock = 21_910_000;
    vi.mocked(decodeUint256AtSlotOrNull).mockReturnValue(null);
    mockScans([21_960_000, [makeMintLog({ blockNumber: failedBlock })]], [21_960_000]);

    const result = await scanConfig({ db, config, fromBlock: 21_900_000, scanTo: 21_960_000 });

    expect(result.summary.rowsDropped).toBe(0);
    expect(result.summary.rowsDroppedDecode).toBe(1);
    expect(result.summary.earliestDecodeFailureBlock).toBe(failedBlock);
    expect(result.rpcEvidenceIncomplete).toBe(false);
    expect(result.newLastBlock).toBeNull();
  });

  it("withholds the scan proof when a decodable non-dust log has a malformed event identity", async () => {
    const db = makeDb();
    const config = MINT_BURN_CONFIGS[0]!;
    const malformedBlock = 21_910_000;
    mockScans([21_960_000, [{ ...makeMintLog({ blockNumber: malformedBlock }), logIndex: "0x" }]], [21_960_000]);

    const result = await scanConfig({ db, config, fromBlock: 21_900_000, scanTo: 21_960_000 });

    // Identity is rejected at the fetch boundary, before decoding or parsing.
    expect(result.summary.rowsRead).toBe(0);
    expect(result.summary.rowsDropped).toBe(0);
    expect(result.summary.rowsDroppedDecode).toBe(0);
    expect(result.summary.sourceFailureReason).toBe("invalid-rpc-quantity");
    expect(result.newLastBlock).toBeNull();
    expect(result.scanCoverage).toBeUndefined();
    expect(result.summary.advanceReason).not.toBe("full-success-empty");
  });

  it.each(["receipt", "stored", "same-observation", "write-failure"])("advances past a durable decode receipt without scan proof (%s)", async (kind) => {
    const config = MINT_BURN_CONFIGS[0]!;
    const failedBlock = 21_910_000;
    const failedLog = makeMintLog({ blockNumber: failedBlock });
    const retryKey = `mint-burn:decode-retry:${USDT_CONFIG_KEY}:${failedLog.blockNumber}:${failedLog.transactionHash}:${failedLog.logIndex}`;
    const db = makeDb({
      cacheRows: [{
        key: retryKey,
        // A retry inside the same scan observation is not new evidence.
        value: JSON.stringify(kind === "stored" ? { attempts: 3, quarantined: true, disposition: "decode-retry-exhausted",
          blockTimestamp: 1_718_650_752 } : { attempts: 2, quarantined: false, reason: "amount-decode-retry",
          ...(kind === "same-observation" ? { observation: 1_718_650_752 } : {}) }),
        updated_at: 1_718_650_000,
      }],
    }) as ReturnType<typeof makeDb> & { getHistory(): Array<{ sql: string; binds: unknown[] }> };
    if (kind === "write-failure") {
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("INSERT INTO cache")) throw new Error("D1 write failed");
        return prepare(sql);
      });
    }
    vi.mocked(decodeUint256AtSlotOrNull).mockReturnValue(null);
    mockScans([21_960_000, [failedLog]], [21_960_000]);

    const result = await scanConfig({ db, config, fromBlock: failedBlock, scanTo: 21_960_000 });

    expect(result.scanCoverage).toBeUndefined();
    expect(result.rpcEvidenceIncomplete).toBe(false);
    if (kind !== "receipt" && kind !== "stored") {
      // Fail closed: without a new durable receipt the log stays an unproved retry frontier.
      expect(result.newLastBlock).toBeNull();
      expect(result.summary.rowsQuarantinedDecode).toBe(0);
      expect(result.summary.advanceReason).not.toBe("decode-quarantine-advance");
      return;
    }
    expect(result.newLastBlock).toBe(21_960_000);
    expect(result.summary).toMatchObject({ advancedTo: 21_960_000, advanceReason: "decode-quarantine-advance",
      rowsDroppedDecode: 1, rowsQuarantinedDecode: 1 });
    expect(result.summary.decodeQuarantines).toEqual([expect.objectContaining({
      blockNumber: failedBlock, reason: "amount-decode-retry-exhausted", attempts: 3,
      disposition: "decode-retry-exhausted", blockTimestamp: 1_718_650_752,
    })]);
    const write = db.getHistory().find((entry) => entry.sql.includes("INSERT INTO cache") && entry.binds[0] === retryKey);
    // A stored durable receipt is reused as-is on rescan, never rewritten.
    if (kind === "stored") return expect(write).toBeUndefined();
    expect(JSON.parse(write!.binds[1] as string)).toMatchObject({ attempts: 3, observation: 1_718_650_752, quarantined: true,
      disposition: "decode-retry-exhausted", blockNumber: failedBlock, blockTimestamp: 1_718_650_752,
      evidence: { transactionHash: failedLog.transactionHash, logIndex: failedLog.logIndex }, evidenceTruncated: false });
  });

  it("commits a receipted run cursor without scan proof and reports the advance", async () => {
    const failedLog = makeMintLog({ blockNumber: 21_960_000 });
    const retryKey = `mint-burn:decode-retry:${USDT_CONFIG_KEY}:${failedLog.blockNumber}:${failedLog.transactionHash}:${failedLog.logIndex}`;
    const db = makeDb({ cacheRows: [{ key: retryKey, updated_at: 0,
      value: JSON.stringify({ attempts: 2, quarantined: false, reason: "amount-decode-retry" }) }] }) as
      ReturnType<typeof makeDb> & { getHistory(): Array<{ sql: string; binds: unknown[] }> };
    vi.mocked(decodeUint256AtSlotOrNull).mockReturnValue(null);
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_url, address, topics, from, to) =>
      mintBurnScanResult(to, address.toLowerCase() === USDT_CONTRACT && topics.some((topic) => topic.index === 1)
        && from <= 21_960_000 && to >= 21_960_000 ? [failedLog] : []));

    const metadata = JSON.parse((await syncMintBurn(db, "alchemy-key")).metadata);

    expect(metadata).toMatchObject({ decodeQuarantineAdvances: 1,
      quality: { reasons: expect.arrayContaining(["mint-burn-decode-quarantine-advanced"]) } });
    const usdtWrites = db.getHistory().filter((entry) => entry.binds[0] === USDT_CONFIG_KEY);
    expect(usdtWrites.some((entry) => entry.sql.includes("INSERT INTO mint_burn_sync_state")
      && entry.binds[1] === 22_000_000)).toBe(true);
    expect(usdtWrites.some((entry) => entry.sql.includes("pharos:mint-burn-scan-coverage:merge"))).toBe(false);
  });

  it("holds the durable sync-state frontier through a config-phase rejection and advances it on the retry run", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
    sqlite
      .prepare("INSERT INTO mint_burn_sync_state (config_key, last_block) VALUES (?, ?)")
      .run(USDT_CONFIG_KEY, 21_950_000);
    const readFrontier = (): number | null => {
      const row = sqlite
        .prepare("SELECT last_block FROM mint_burn_sync_state WHERE config_key = ?")
        .get(USDT_CONFIG_KEY) as { last_block: number } | undefined;
      return row?.last_block ?? null;
    };

    vi.mocked(fetchAlchemyLogs).mockRejectedValueOnce(new Error("eth_getLogs transport failure"));

    await expect(syncMintBurn(db, "alchemy-key")).rejects.toThrow("eth_getLogs transport failure");

    expect(readFrontier()).toBe(21_950_000);

    const retry = await syncMintBurn(db, "alchemy-key");
    const retryUsdt = (JSON.parse(retry.metadata).configSamples as Array<Record<string, unknown>>)
      .find((row) => row.symbol === "USDT");

    expect(retry.status).toBe("ok");
    expect(retryUsdt?.scanFrom).toBe(21_950_001);
    // The supplied chain head is finalized; no chain-agnostic block margin.
    expect(retryUsdt?.advancedTo).toBe(22_000_000);
    expect(readFrontier()).toBe(22_000_000);
  });

  it("holds a cursor after recalc failure, protects retained inputs, and rebuilds a complete bucket on duplicate replay", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
    const actualDb = await vi.importActual<typeof DbModule>("../../lib/db");
    const actualPersistence = await vi.importActual<typeof PersistenceModule>(
      "../../lib/mint-burn-pipeline/persistence",
    );
    vi.mocked(batchExecute).mockImplementation(actualDb.batchExecute);
    vi.spyOn(mintBurnConservation, "fetchConservationBoundaries").mockResolvedValue(new Map());
    const timestamp = Math.floor((Date.now() / 1000 - 10 * 86_400) / 3600) * 3600 + 60;
    const hourTs = Math.floor(timestamp / 3600) * 3600;
    sqlite.prepare("INSERT INTO mint_burn_sync_state (config_key, last_block) VALUES (?, ?)")
      .run(USDT_CONFIG_KEY, 21_950_000);
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd, tx_hash, block_number, timestamp, explorer_tx_url)
      VALUES ('prior-event', 'usdt-tether', 'USDT', 'ethereum', 'mint', 50000, 50000, '0xprior', 21950000, ?, 'https://etherscan.io/tx/0xprior')`)
      .run(timestamp);
    const affected = new Map([["hour", { stablecoinId: "usdt-tether", chainId: "ethereum", hourTs }]]);
    await actualPersistence.recalcAffectedHours(db, affected);
    sqlite.prepare(`INSERT INTO supply_history
      (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at)
      VALUES ('usdt-tether', ?, 1000000, 1, ?)`).run(Math.floor(timestamp / 86_400) * 86_400, timestamp);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('tape-projector:cursor:mint_burn.large_flow', ?, ?)")
      .run(String(Math.floor(Date.now() / 1000)), Math.floor(Date.now() / 1000));
    const scanStarts: number[] = [];
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_url, _contract, topics, fromBlock) => {
      scanStarts.push(fromBlock);
      return mintBurnScanResult(22_000_000, topics.some((topic) => topic.index === 1 && topic.value === ZERO_TOPIC) ? [makeMintLog()] : []);
    });
    vi.mocked(resolveBlockTimestamps).mockResolvedValue(new Map([[21_950_001, timestamp], [22_000_000, timestamp + 1]]));
    vi.mocked(recalcAffectedHours)
      .mockRejectedValueOnce(new Error("D1 hourly rebuild failed"))
      .mockImplementation(actualPersistence.recalcAffectedHours);
    const frontier = sqlite.prepare("SELECT last_block FROM mint_burn_sync_state WHERE config_key = ?");
    const bucket = sqlite.prepare("SELECT mint_count, mint_volume_usd, mint_unpriced_event_count FROM mint_burn_hourly WHERE hour_ts = ?");

    const first = await new MintBurnRun(db, "alchemy-key", { lane: "critical" }).execute();
    expect(first.status).toBe("degraded");
    expect(frontier.get(USDT_CONFIG_KEY)).toEqual({ last_block: 21_950_000 });
    expect(bucket.get(hourTs)).toEqual({ mint_count: 1, mint_volume_usd: 50000, mint_unpriced_event_count: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM mint_burn_events").get()).toEqual({ count: 2 });
    expect(JSON.parse(first.metadata).retention.eventRows.deletedRows).toBe(0);

    scanStarts.length = 0;
    const retry = await syncMintBurn(db, "alchemy-key", { lane: "critical" });
    expect(retry.status).toBe("ok");
    expect(scanStarts[0]).toBe(21_950_001);
    expect(frontier.get(USDT_CONFIG_KEY)).toEqual({ last_block: 22_000_000 });
    expect(bucket.get(hourTs)).toEqual({ mint_count: 2, mint_volume_usd: 100000, mint_unpriced_event_count: 0 });
    expect(JSON.parse(retry.metadata).rowsIgnored).toBe(1);
    expect(JSON.parse(retry.metadata).retention.eventRows.deletedRows).toBe(2);
  });

  it("keeps a reactivation-pending leg's mid-hour prefix protected from retention", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const actualDb = await vi.importActual<typeof DbModule>("../../lib/db");
    vi.mocked(batchExecute).mockImplementation(actualDb.batchExecute);
    seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
    const nowSec = Math.floor(Date.now() / 1000);
    const hourTs = Math.floor((nowSec - 9 * 86_400) / 3600) * 3600;
    const cursorBlock = 21_950_123;
    const config = MINT_BURN_CONFIGS[0]!;
    const fingerprint = mintBurnScanFingerprint(config);
    // Re-enabled after an operator pause: the prior admission survives, the leg is
    // pending-admission with `reactivation-pending` until its frontier is fresh.
    sqlite.prepare(`INSERT INTO mint_burn_publication_policy (id, disabled_keys, paused_keys, updated_at)
      VALUES (1, '[]', ?, ?)`)
      .run(JSON.stringify([USDT_CONFIG_KEY]), nowSec - 86_400);
    sqlite.prepare("INSERT INTO mint_burn_sync_state (config_key, last_block) VALUES (?, ?)")
      .run(USDT_CONFIG_KEY, cursorBlock);
    // The catch-up cursor stopped mid-hour: the scanned prefix is priced and
    // materialized while the rest of this >8-day-old hour is still unscanned.
    sqlite.prepare(`INSERT INTO mint_burn_scan_coverage
      (config_key, config_fingerprint, chain_id, from_block, to_block, from_timestamp,
       to_timestamp, finality_tag, finalized_block, accepted_at)
      VALUES (?, ?, 'ethereum', ?, ?, ?, ?, 'finalized', ?, ?)`)
      .run(USDT_CONFIG_KEY, fingerprint, cursorBlock - 1000, cursorBlock,
        hourTs - 1800, hourTs + 1800, cursorBlock + 1000, hourTs + 1800);
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd, tx_hash, block_number,
       timestamp, explorer_tx_url)
      VALUES ('prefix-event', 'usdt-tether', 'USDT', 'ethereum', 'mint', 12.5, 12.5, '0xfeed', ?,
        ?, 'https://etherscan.io/tx/0xfeed')`)
      .run(cursorBlock - 10, hourTs + 10);
    sqlite.prepare(`INSERT INTO mint_burn_hourly
      (stablecoin_id, chain_id, hour_ts, mint_count, mint_volume_usd, mint_unpriced_event_count)
      VALUES ('usdt-tether', 'ethereum', ?, 1, 12.5, 0)`).run(hourTs);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run("tape-projector:cursor:mint_burn.large_flow", String(nowSec), nowSec);
    // No finalized head, so this run cannot re-scan the leg and can only prune.
    vi.mocked(getMintBurnFinalizedHead).mockResolvedValue(null);

    const result = await new MintBurnRun(db, "alchemy-key", { lane: "critical" }).execute();
    const metadata = JSON.parse(result.metadata);

    expect(metadata.publication.legs).toContainEqual(expect.objectContaining({
      configKey: USDT_CONFIG_KEY, status: "pending-admission", reason: "reactivation-pending",
    }));
    expect(metadata.retention.error).toBeNull();
    expect(metadata.retention.eventRows.deletedRows).toBe(0);
    expect(sqlite.prepare("SELECT id FROM mint_burn_events ORDER BY id").all())
      .toEqual([{ id: "prefix-event" }]);
  });

  it("prioritizes critical configs even when rotation starts with extended", async () => {
    const db = makeDb({ runState: { degradedStreak: 0, lastConfigKey: USDT_CONFIG_KEY } });

    await syncMintBurn(db, "alchemy-key");

    const firstCall = vi.mocked(fetchAlchemyLogs).mock.calls[0];
    const firstContract = firstCall[1] as string;
    expect(firstContract).toBe("0xdac17f958d2ee523a2206206994597c13d831ec7"); // USDT critical first
  });

  it("filters to the extended lane and reports lane metadata", async () => {
    const db = makeDb();

    const result = await syncMintBurn(db, "alchemy-key", {
      lane: "extended",
      jobName: "sync-mint-burn-extended",
    });
    const firstCall = vi.mocked(fetchAlchemyLogs).mock.calls[0];
    const firstContract = firstCall[1] as string;
    const meta = JSON.parse(result.metadata);

    expect(firstContract).toBe("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"); // USDC extended-only lane
    expect(meta.lane).toBe("extended");
    expect(meta.jobName).toBe("sync-mint-burn-extended");
    expect(meta.criticalCoverage.contractsEnabled).toBe(0);
    expect(meta.sourceCoverage.contractsEnabled).toBe(1);
    expect(meta.retention).toBeUndefined();
  });

  it("retries a failed event definition and commits a newly certified smaller prefix", async () => {
    const db = makeDb();

    vi.mocked(fetchAlchemyLogs)
      .mockResolvedValueOnce(null as unknown as never)
      .mockResolvedValueOnce(mintBurnScanResult(22_000_000, [makeBurnLog()]))
      .mockResolvedValueOnce(mintBurnScanResult(22_000_000));

    mockUsdtBlockTimestamp();

    const { meta } = await runMintBurn(db);
    const usdt = (meta.configSamples as Array<Record<string, unknown>>).find((row) => row.symbol === "USDT");

    expect(usdt?.failedEventDefs).toBeTruthy();
    expect(usdt?.advancedTo).toBe(21_975_000);
    expect(usdt?.advanceReason).toBe("partial-frontier");
    expect(usdt?.scanAttempts).toBe(2);
  });

  it("re-scans partial event coverage before accepting a prefix proof", async () => {
    const db = makeDb();

    mockScans([21_960_000, [], { complete: false, calls: 3, maxDepth: 1 }], [22_000_000, [makeBurnLog({ blockNumber: 22_000_000 })]], [22_000_000]);

    mockUsdtBlockTimestamp();

    const { meta } = await runMintBurn(db);
    const usdt = (meta.configSamples as Array<Record<string, unknown>>).find((row) => row.symbol === "USDT");

    expect(usdt?.advancedTo).toBe(21_960_000);
    expect(usdt?.coverageFrontier).toBe(21_960_000);
    expect(usdt?.advanceReason).toBe("partial-frontier");
  });

  it("retries missing event timestamps before advancing a certified prefix", async () => {
    const db = makeDb();

    mockScans([22_000_000, [
          makeMintLog({ blockNumber: 21_950_002, txHash: mintBurnTestHash(12), logIndex: 0 }),
          makeMintLog({ blockNumber: 22_000_000, txHash: mintBurnTestHash(13), logIndex: 1 }),
        ]], [22_000_000], [22_000_000]);

    mockUsdtBlockTimestamp();

    const { meta } = await runMintBurn(db);
    const usdt = (meta.configSamples as Array<Record<string, unknown>>).find((row) => row.symbol === "USDT");

    expect(usdt?.missingTimestampCount).toBe(1);
    expect(usdt?.earliestMissingTimestampBlock).toBe(21_950_002);
    expect(usdt?.advancedTo).toBe(21_950_001);
    expect(usdt?.coverageFrontier).toBe(21_950_001);
    expect(usdt?.advanceReason).toBe("partial-frontier");
  });

  it("resolves dust timestamps and persists dust rows in the accounting ledger", async () => {
    const db = makeDb();

    vi.mocked(decodeUint256AtSlotOrNull).mockReturnValue(1);
    mockScans([22_000_000, [{ ...makeMintLog({ blockNumber: 21_950_001 }), data: `0x${(1_000_000n).toString(16).padStart(64, "0")}` }]], [22_000_000, [{ ...makeBurnLog({ blockNumber: 21_950_002 }), data: `0x${(1_000_000n).toString(16).padStart(64, "0")}` }]]);

    const result = await syncMintBurn(db, "alchemy-key", { lane: "critical" });
    const meta = JSON.parse(result.metadata);
    const usdt = (meta.configSamples as Array<Record<string, unknown>>).find((row) => row.symbol === "USDT");

    expect(vi.mocked(resolveBlockTimestamps).mock.calls[0]?.[1]).toEqual([21_950_001, 21_950_002]);
    expect(usdt?.missingTimestampCount).toBe(0);
    expect(usdt?.rowsDropped).toBe(0);
    expect(meta.rowsParsed).toBe(2);
    expect(mintBurnEventInsertBinds.flat().filter((_, i) => i % 21 === 19)).toEqual([1, 1]);
    expect(usdt?.advanceReason).toBe("full-success-events");
    expect(usdt?.advancedTo).toBe(22_000_000);
    expect(meta.retention).toMatchObject({
      error: null,
      eventRows: { error: null },
      hourlyRows: { error: null },
    });
    expect(meta.retention.eventRows.deletedRows).toEqual(expect.any(Number));
    expect(meta.retention.hourlyRows.deletedRows).toEqual(expect.any(Number));
  });

  it("degrades a successful critical run when retention reports an error", async () => {
    const baseDb = makeDb();
    const db = new Proxy(baseDb, {
      get(target, property, receiver) {
        if (property !== "prepare") return Reflect.get(target, property, receiver);
        return (sql: string) => {
          if (!sql.includes("pharos:mint-burn:event-retention-delete")) {
            return target.prepare(sql);
          }
          const statement = {
            bind: () => statement as unknown as D1PreparedStatement,
            run: async () => {
              throw new Error("retention write failed");
            },
          };
          return statement as unknown as D1PreparedStatement;
        };
      },
    }) as D1Database;

    const result = await syncMintBurn(db, "alchemy-key", { lane: "critical" });
    const meta = JSON.parse(result.metadata);

    expect(result.status).toBe("degraded");
    expect(meta.retention.error).toContain("eventRows: retention write failed");
    expect(meta.retention.hourlyRows.error).toBeNull();
  });

  it("marks run as degraded after consecutive degraded streak", async () => {
    const db = makeDb({ runState: { degradedStreak: 1 } });

    vi.mocked(fetchAlchemyLogs)
      .mockResolvedValueOnce(null as unknown as never)
      .mockResolvedValueOnce(null as unknown as never)
      .mockResolvedValueOnce(null as unknown as never);

    const result = await syncMintBurn(db, "alchemy-key");

    expect(result.status).toBe("degraded");
  });

  it("reports bridge burn classification counters in metadata", async () => {
    const db = makeDb();

    mockScans([22_000_000], [22_000_000, [
          makeBurnLog({
            txHash: mintBurnTestHash(14),
            sender: "0x9359cd75549dae00cdd8d22297bc9b13fbbe4b79",
          }),
          makeBurnLog({
            txHash: mintBurnTestHash(15),
            sender: "0x1234000000000000000000000000000000000000",
            logIndex: 1,
          }),
        ]], [22_000_000]);

    mockUsdtBlockTimestamp();
    vi.mocked(getAlchemyTransactionContextBatchMany).mockImplementation(async (_url, txHashes: string[]) =>
      new Map(txHashes.map((txHash) => [txHash, txHash === mintBurnTestHash(14)
        ? {
            tx: { hash: txHash, to: "0x80226fc0ee2b096224eeac085bb9a8cba1146f7d", input: "0x96f4e9f9", blockHash: mintBurnTestHash(2) },
            receipt: {
              transactionHash: txHash, to: "0x80226fc0ee2b096224eeac085bb9a8cba1146f7d", status: "0x1", blockHash: mintBurnTestHash(2),
              logs: [makeBurnLog({ txHash, sender: "0x9359cd75549dae00cdd8d22297bc9b13fbbe4b79" }), {
                ...makeReceiptLog(txHash, [CCIP_BURNED_TOPIC, topicAddress("0x80226fc0ee2b096224eeac085bb9a8cba1146f7d")]),
                address: "0x9359cd75549dae00cdd8d22297bc9b13fbbe4b79",
                data: makeBurnLog().data, logIndex: "0x1",
              }],
            },
          }
        : {
            tx: { hash: txHash, to: "0x1111111111111111111111111111111111111111", input: "0xdeadbeef", blockHash: mintBurnTestHash(2) },
            receipt: { transactionHash: txHash, to: "0x1111111111111111111111111111111111111111", status: "0x1", blockHash: mintBurnTestHash(2), logs: [makeBurnLog({ txHash, sender: "0x1234000000000000000000000000000000000000", logIndex: 1 })] },
          }])),
    );

    const { meta } = await runMintBurn(db);

    expect(meta.burnClassification.bridgeBurns).toBe(1);
    expect(meta.burnClassification.effectiveBurns).toBe(1);
    expect(meta.burnClassification.reviewBurns).toBe(0);
  });

  it("withholds tx-context shortfall rows and keeps the frontier retryable", async () => {
    const db = makeDb();

    mockScans([22_000_000, [makeMintLog({ txHash: mintBurnTestHash(16) })]], [22_000_000], [22_000_000]);
    mockUsdtBlockTimestamp();
    vi.mocked(getAlchemyTransactionContextBatchMany).mockResolvedValueOnce(new Map());

    const { meta, result } = await runMintBurn(db);
    const usdt = meta.configSamples.find((entry: { symbol: string }) => entry.symbol === "USDT");

    expect(result.status).toBe("ok");
    expect(result.itemCount).toBe(0);
    expect(meta.rowsParsed).toBe(1);
    expect(meta.rowsInserted).toBe(0);
    expect(meta.apiErrors).toBe(1);
    expect(meta.bridgeClassification.txContextShortfalls).toBe(1);
    expect(meta.bridgeClassification.deferredRows).toBe(1);
    expect(meta.degradedSignal).toBe(true);
    expect(usdt?.txContextShortfalls).toBe(1);
    expect(usdt?.bridgeClassificationDeferredRows).toBe(1);
    expect(usdt?.failedEventDefs).toContain("tx-context:1");
    expect(usdt?.advancedTo).toBe(21_999_999);
    expect(usdt?.advanceReason).toBe("partial-frontier");
  });

  it("isolates an Alchemy circuit-denied transaction context and continues another config", async () => {
    const actualAlchemy = await vi.importActual<typeof import("../../lib/alchemy-logs")>("../../lib/alchemy-logs");
    vi.mocked(getAlchemyTransactionContextBatchMany).mockImplementation(actualAlchemy.getAlchemyTransactionContextBatchMany);
    mockScans([22_000_000, [makeMintLog({ txHash: mintBurnTestHash(17) })]], [22_000_000], [22_000_000]);
    mockUsdtBlockTimestamp();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const result = await withRpcRequestObserver({ beforeRequest: () => false, onOutcome: vi.fn() }, () =>
      syncMintBurn(makeDb(), "alchemy-key"));
    const meta = JSON.parse(result.metadata);
    const affected = meta.configSamples.find((entry: { symbol: string }) => entry.symbol === "USDT");
    expect(affected.failedEventDefs).toContain("tx-context-request-not-started:1");
    expect(affected.bridgeClassificationDeferredRows).toBe(1);
    expect(meta.sourceCoverage.contractsProcessed).toBe(2);
    expect(vi.mocked(fetchAlchemyLogs).mock.calls.some(([, address]) => address === MINT_BURN_CONFIGS[1].contractAddress)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps status ok when only extended configs are deferred", async () => {
    const db = makeDb({ runState: { degradedStreak: 2 } });
    vi.mocked(createBudget).mockImplementation(() => ({ count: 190, limit: 200 }));

    const { meta, result } = await runMintBurn(db);

    expect(result.status).toBe("ok");
    expect(meta.criticalCoverage.contractsEnabled).toBe(1);
    expect(meta.criticalCoverage.contractsSatisfied).toBe(1);
    expect(meta.criticalCoverage.ratio).toBe(1);
    expect(meta.degradedSignal).toBe(false);
  });

  it("caps per-config budget so a hot config cannot consume the whole cron budget", async () => {
    const db = makeDb();

    vi.mocked(fetchAlchemyLogs)
      .mockImplementationOnce(async (_url, _contract, _topics, fromBlock, _toBlock, budget) => {
        budget.count = budget.limit;
        return mintBurnScanResult(fromBlock - 1, [], { complete: false, calls: budget.limit });
      })
      .mockResolvedValueOnce(mintBurnScanResult(22_000_000))
      .mockResolvedValueOnce(mintBurnScanResult(22_000_000));

    const { meta } = await runMintBurn(db);
    const fetchedContracts = vi.mocked(fetchAlchemyLogs).mock.calls.map((call) => call[1] as string);

    expect(fetchedContracts[0]).toBe("0xdac17f958d2ee523a2206206994597c13d831ec7");
    expect(fetchedContracts).toContain("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    expect(meta.configSamples[0].requestBudgetUsed).toBeLessThanOrEqual(meta.configSamples[0].requestBudgetLimit);
    expect(meta.configSamples[0].scanAttempts).toBe(2);
  });

  it("stops before starting another config when the runtime budget tail is reserved", async () => {
    const db = makeDb();

    vi.mocked(fetchAlchemyLogs).mockImplementation(async () => {
      vi.setSystemTime(new Date("2026-03-04T12:08:31Z"));
      return mintBurnScanResult(22_000_000);
    });

    const { meta } = await runMintBurn(db);
    const usdc = (meta.configSamples as Array<Record<string, unknown>>).find((row) => row.symbol === "USDC");

    expect(meta.runtimeBudgetHit).toBe(true);
    expect(usdc?.attempted).toBe(false);
    expect(usdc?.skippedReason).toBe("runtime-budget-exhausted");
    expect(vi.mocked(fetchAlchemyLogs).mock.calls[0]?.[7]).toMatchObject({
      deadlineMs: expect.any(Number),
    });
  });

  it("allows bridge-aware critical configs to use the larger tx-context budget", async () => {
    const db = makeDb();

    mockScans([22_000_000, Array.from({ length: 70 }, (_, index) =>
          makeMintLog({ blockNumber: 21_960_000, txHash: mintBurnTestHash(100 + index), logIndex: index }),
        )], [22_000_000], [22_000_000]);
    vi.mocked(resolveBlockTimestamps).mockResolvedValueOnce(new Map([[21_960_000, 1_718_650_752]]));

    const { meta } = await runMintBurn(db);
    const usdt = meta.configSamples.find((entry: { symbol: string }) => entry.symbol === "USDT");

    expect(usdt?.requestBudgetLimit).toBe(150);
    expect(usdt?.txContextShortfalls).toBe(0);
    expect(usdt?.advanceReason).toBe("full-success-events");
    expect(vi.mocked(getAlchemyTransactionContextBatchMany)).toHaveBeenCalledTimes(4);
  });

  it("rejects when ALCHEMY_API_KEY is missing", async () => {
    const db = makeDb();
    await expect(syncMintBurn(db, null)).rejects.toThrow("No ALCHEMY_API_KEY configured");
  });

  it("invalidates mint-burn-flows cache rows after a successful run", async () => {
    const db = makeDb();

    const result = await syncMintBurn(db, "alchemy-key");

    expect(result.status).toBe("ok");
    const history = (db as ReturnType<typeof makeDb> & { getHistory(): Array<{ sql: string; binds: unknown[] }> }).getHistory();
    const invalidation = history.find(
      (entry) =>
        entry.sql.includes("DELETE FROM cache")
        && entry.binds[0] === "mint-burn-flows:v8:"
        && entry.binds[1] === "mint-burn-flows:v8:\uffff",
    );
    expect(invalidation).toBeDefined();
  });

  it("keeps the published aggregate gauge cache row when the extended lane invalidates", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
    const aggregateKey = "mint-burn-flows:v8:aggregate:24";
    const coinKey = "mint-burn-flows:v8:coin:usdt-tether:24";
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, '{}', ?)");
    insert.run(aggregateKey, Math.floor(Date.now() / 1000));
    insert.run(coinKey, Math.floor(Date.now() / 1000));

    await syncMintBurn(db, "alchemy-key", { lane: "extended", jobName: "sync-mint-burn-extended" });

    expect(sqlite.prepare("SELECT key FROM cache WHERE key IN (?, ?)").all(aggregateKey, coinKey))
      .toEqual([{ key: aggregateKey }]);
  });

  it("reserves extended requests for a rotating proof-only repair when admitted holes are absent", async () => {
    const live = phases.runMintBurnConfigPhase;
    vi.mocked(fetchAlchemyLogs).mockImplementation(async (_url, _contract, _topics, _from, to, budget) => {
      budget.count++;
      return mintBurnScanResult(to);
    });
    for (const [lane, hole, proof] of [["extended", false, false], ["extended", false, true],
      ["extended", true, true], ["critical", true, true]] as const) {
      const { sqlite, db } = sqliteFixtures.open();
      seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
      const config = MINT_BURN_CONFIGS[1]!, proofConfig = { ...config, contractAddress: "0x" + "01".repeat(20) };
      const fromBlock = 21_999_999, toBlock = 22_000_000;
      vi.spyOn(coverageRepair, "loadMintBurnCoverageGaps").mockResolvedValue(hole ? [{ config, fromBlock, toBlock }] : []);
      vi.spyOn(supplyRepair, "loadMintBurnSupplyProofRepairRanges").mockResolvedValue(proof
        ? [{ config: proofConfig, fromBlock, toBlock }] : []);
      const repair = vi.spyOn(coverageRepair, "repairMintBurnCoverage");
      let limit = 0;
      vi.spyOn(phases, "runMintBurnConfigPhase").mockImplementation(async (input) => {
        limit = input.budget.limit;
        const result = await live(input);
        input.budget.count = limit - phases.MINT_BURN_REQUEST_RESERVE;
        return result;
      });
      const meta = JSON.parse((await syncMintBurn(db, "alchemy-key", { lane })).metadata), options = repair.mock.lastCall![4];
      const reserve = lane === "extended" && proof;
      expect([limit, meta.budgetLimit, options?.leadAllowance ?? 0]).toEqual(reserve ? [176, 200, 24] : [200, 200, 0]);
      expect(meta.budgetUsed).toBeLessThanOrEqual(200);
      if (reserve) {
        const key = `ethereum-${(hole ? config : proofConfig).contractAddress}`;
        expect([...options!.leadKeys!]).toEqual([key]);
        expect(meta.coverageRepairs[0]).toMatchObject({ key, attempted: true, requestBudgetLimit: 24 });
        expect(meta.coverageRepairs[0].requestBudgetUsed).toBeGreaterThan(0);
      }
    }
  });

  it("rotates two admitted repair leaders independently of eight pending repairs", async () => {
    const configs = Array.from({ length: 10 }, (_, index) => ({
      ...MINT_BURN_CONFIGS[1]!, contractAddress: "0x" + (index + 1).toString(16).padStart(40, "0"),
    }));
    const keys = configs.map(mintBurnConfigKey);
    const gaps = configs.map((config) => ({ config, fromBlock: 21_999_999, toBlock: 22_000_000 }));
    const input: Parameters<typeof coverageRepair.repairMintBurnCoverage>[0] = {
      db: makeDb(), configs, lane: "extended", jobName: "sync-mint-burn-extended",
      pendingAdmissionKeys: new Set(keys.slice(2)), budget: { count: 188, limit: 200 },
      chainContexts: new Map(), runTimestamp: 0, priceContext: { priceObservations: new Map(), priceHistory: new Map() },
      lastBlocksAfterRun: new Map(), pendingCursorUpdates: new Map(), affectedHours: new Map(),
      maxScanRange: 50_000, criticalConfigBudgetLimit: 150, extendedConfigBudgetLimit: 25,
    };
    for (let run = 0; run < 10; run++) {
      input.runTimestamp = run * CRON_SCHEDULE_CADENCES.halfHourlyMintBurnExtended.intervalSec;
      const repairs = await coverageRepair.repairMintBurnCoverage(input, gaps, [], new Map(),
        { leadKeys: new Set(keys.slice(0, 2)), leadAllowance: 12 });
      expect(repairs.slice(0, 3).map(({ key }) => key)).toEqual([keys[run % 2], keys[1 - run % 2], keys[2 + run % 8]]);
    }
  });

  it("emits nullPriceBacklog and roundtripsBacklogSaturated in metadata", async () => {
    const db = makeDb();

    vi.mocked(getNullPriceBacklog).mockResolvedValueOnce({ recent: 12, historical: 45 });
    vi.mocked(sweepRecentRoundtrips).mockResolvedValueOnce({
      reclassified: 200,
      affectedHours: new Map(),
      saturated: true,
    });

    mockScans([22_000_000, [makeMintLog({ txHash: mintBurnTestHash(18), logIndex: 0 })]], [22_000_000, [makeBurnLog({ txHash: mintBurnTestHash(18), logIndex: 1 })]], [22_000_000]);

    mockUsdtBlockTimestamp();

    const { meta } = await runMintBurn(db);

    expect(meta.nullPriceBacklogRecent).toBe(12);
    expect(meta.nullPriceBacklogHistorical).toBe(45);
    expect(meta.roundtripsBacklogSaturated).toBe(true);
    // This mock has no persisted transaction population to prove a roundtrip.
    expect(meta.atomicRoundtripsDetected).toBe(0);
  });

  it("emits budgetUsed and budgetLimit in metadata via withBudgetMetadata", async () => {
    const db = makeDb();

    const { meta } = await runMintBurn(db);

    expect(meta.budgetLimit).toBe(200);
    expect(typeof meta.budgetUsed).toBe("number");
    expect(meta.budgetUsed).toBeGreaterThanOrEqual(0);
    expect(meta.budgetUsed).toBeLessThanOrEqual(meta.budgetLimit);
  });

  it("downgrades to degraded and flags metadata when recalcAffectedHours throws", async () => {
    const db = makeDb();

    mockScans([22_000_000, [makeMintLog()]], [22_000_000], [22_000_000]);

    mockUsdtBlockTimestamp();
    // Insert path must succeed so affectedHours gets populated before recalc runs.
    vi.mocked(batchExecute)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);

    vi.mocked(recalcAffectedHours).mockRejectedValueOnce(new Error("D1 timeout during hourly recalc"));

    const { meta, result } = await runMintBurn(db);

    expect(vi.mocked(recalcAffectedHours)).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("degraded");
    expect(meta.recalcFailed).toBe(true);
    expect(meta.outputPublishedAt).toBeNull();
    expect(typeof meta.recalcError).toBe("string");
    expect(meta.recalcError).toContain("D1 timeout during hourly recalc");
  });

  it("bounds diagnostic-only supply_history reads to runTimestamp while keeping scanned configs unbounded", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    seedMintBurnAdmissions(sqlite, MINT_BURN_CONFIGS);
    const actualDb = await vi.importActual<typeof DbModule>("../../lib/db");
    vi.mocked(batchExecute).mockImplementation(actualDb.batchExecute);
    const nowSec = Math.floor(Date.now() / 1000);
    const today = Math.floor(nowSec / 86_400) * 86_400;
    const oldDay = today - 30 * 86_400;
    for (const [id, day, price, obs] of [
      ["usdt-tether", oldDay, 0.999, oldDay + 60],
      ["usdc-circle", oldDay, 0.998, oldDay + 60],
      ["usdc-circle", today, 1.001, nowSec - 60],
    ] as const) {
      sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price, price_observed_at) VALUES (?, ?, 1000000, ?, ?)").run(id, day, price, obs);
    }

    const historyQueries: Array<{ sql: string; binds: unknown[] }> = [];
    const trackedDb = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args: unknown[]) => {
          if (sql.includes("FROM supply_history")) historyQueries.push({ sql, binds: args });
          return origBind(...args);
        };
        return stmt;
      },
    } as unknown as D1Database;

    const reconSpy = vi.spyOn(mintBurnReconciliation, "runMintBurnSupplyReconciliation").mockResolvedValueOnce({ processed: 0, requests: 0 });
    const first = await new MintBurnRun(trackedDb, "alchemy-key", { lane: "critical" }).execute();
    expect(first.status).toBe("ok");
    expect(historyQueries).toHaveLength(2);
    expect(historyQueries[0]?.sql).not.toContain("snapshot_date >=");
    expect(historyQueries[0]?.binds).toEqual(["usdt-tether"]);
    expect(historyQueries[1]?.sql).toContain("snapshot_date >= ? AND snapshot_date <= ?");
    expect(historyQueries[1]?.binds[0]).toBe("usdc-circle");
    const passedCtx = reconSpy.mock.calls[0]?.[0].priceContext;
    expect(passedCtx?.priceHistory.get("usdt-tether")?.map((p) => p.snapshotDate)).toEqual([oldDay]);
    expect(passedCtx?.priceHistory.get("usdc-circle")?.map((p) => p.snapshotDate)).toEqual([today]);

    // Exhausted D1 failure on diagnostic-only price load must not abort the critical lane.
    const failingDiagnosticDb = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args: unknown[]) => {
          const bound = origBind(...args);
          if (sql.includes("FROM supply_history") && sql.includes("snapshot_date >=")) {
            bound.all = async () => { throw new Error("diagnostic-history-unavailable"); };
          }
          return bound;
        };
        return stmt;
      },
    } as unknown as D1Database;
    const second = await new MintBurnRun(failingDiagnosticDb, "alchemy-key", { lane: "critical" }).execute();
    expect(second.status).toBe("ok");
    expect(JSON.parse(second.metadata).dailyReconciliation).toMatchObject({ reason: "daily-reconciliation-maintenance-failed" });
  });
});
