import { vi } from "vitest";
import { mockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import type * as AlchemyLogsModule from "../../lib/alchemy-logs";
import type * as MintBurnRpcModule from "../../lib/mint-burn-pipeline/rpc";
import type * as MintBurnMaterializationDebtModule from "../../lib/mint-burn-pipeline/materialization-debt";
import type { DatabaseSync } from "node:sqlite";
import type { MintBurnContractConfig } from "../../lib/mint-burn-contracts-types";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { mintBurnScanFingerprint } from "../../lib/mint-burn-pipeline/scan-coverage";

export const MINT_BURN_ZERO_TOPIC = "0x0000000000000000000000000000000000000000000000000000000000000000";
export const MINT_BURN_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const USDT_CONTRACT = "0xdac17f958d2ee523a2206206994597c13d831ec7";

/** `INSERT OR IGNORE INTO mint_burn_events` bind tuples seen by either batch path. */
export const mintBurnEventInsertBinds: unknown[][] = [];

// --- Module-level mocks shared by every syncMintBurn suite ---
// `MINT_BURN_CONFIGS` stays per-suite: each suite pins its own config fixture.

vi.mock("../../lib/alchemy-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof AlchemyLogsModule>()),
  buildAlchemyUrl: vi.fn((chainId: string) => `https://${chainId}.g.alchemy.example/v2/`),
  getAlchemyBlockNumber: vi.fn(async (url: string) => (url.includes("ethereum") ? 22_000_000 : 250_000_000)),
  getAlchemyTransactionContextBatchMany: vi.fn(async (_url: string, txHashes: string[]) =>
    new Map(txHashes.map((txHash) => [txHash, defaultTxContext(txHash)])),
  ),
  fetchAlchemyLogs: vi.fn(async () => ({ logs: [], complete: true, scannedToBlock: 22_000_000, calls: 1, maxDepth: 0 })),
  resolveBlockTimestamps: vi.fn(async () => new Map()),
}));

vi.mock("../../lib/mint-burn-pipeline/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof MintBurnRpcModule>()),
  getMintBurnFinalizedHead: vi.fn(),
}));

vi.mock("../../lib/evm-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/evm-logs")>()),
  createBudget: vi.fn((limit = 200) => ({ count: 0, limit })),
  budgetExhausted: vi.fn((budget: { count: number; limit: number }) => budget.count >= budget.limit),
  decodeUint256AtSlotOrNull: vi.fn(() => 50_000),
  decodeAddress: vi.fn((hex: string) => "0x" + hex.slice(-40)),
}));

vi.mock("../../lib/db", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/db")>();
  return { ...orig, batchExecute: vi.fn(recordMintBurnBatch) };
});

vi.mock("../../lib/mint-burn-pipeline/persistence", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/mint-burn-pipeline/persistence")>();
  return { ...orig, recalcAffectedHours: vi.fn(async () => undefined) };
});

vi.mock("../../lib/mint-burn-pipeline/price-heal", () => ({
  getNullPriceBacklog: vi.fn(async () => ({ recent: 0, historical: 0 })),
  healNullPrices: vi.fn(async () => ({ healed: 0, affectedHours: new Map() })),
}));

vi.mock("../../lib/mint-burn-pipeline/roundtrip-sweep", () => ({
  sweepRecentRoundtrips: vi.fn(async () => ({ reclassified: 0, affectedHours: new Map(), saturated: false })),
}));

vi.mock("../../lib/mint-burn-pipeline/materialization-debt", async (importOriginal) => {
  const orig = await importOriginal<typeof MintBurnMaterializationDebtModule>();
  return { ...orig, drainMintBurnMaterializationDebt: vi.fn(async () => 0) };
});

import { batchExecute } from "../../lib/db";
import {
  buildAlchemyUrl,
  fetchAlchemyLogs,
  getAlchemyBlockNumber,
  getAlchemyTransactionContextBatchMany,
  resolveBlockTimestamps,
} from "../../lib/alchemy-logs";
import { createBudget, decodeUint256AtSlotOrNull } from "../../lib/evm-logs";
import { recalcAffectedHours } from "../../lib/mint-burn-pipeline/persistence";
import { getNullPriceBacklog, healNullPrices } from "../../lib/mint-burn-pipeline/price-heal";
import { sweepRecentRoundtrips } from "../../lib/mint-burn-pipeline/roundtrip-sweep";
import { getMintBurnFinalizedHead } from "../../lib/mint-burn-pipeline/rpc";
import { drainMintBurnMaterializationDebt } from "../../lib/mint-burn-pipeline/materialization-debt";

async function recordMintBurnBatch(_db: D1Database, statements: D1PreparedStatement[]): Promise<number> {
  for (const statement of statements) {
    const { sql = "", boundValues = [] } = statement as unknown as { sql?: string; boundValues?: unknown[] };
    if (sql.includes("INSERT OR IGNORE INTO mint_burn_events")) mintBurnEventInsertBinds.push([...boundValues]);
  }
  return statements.length;
}

/** Restores every shared boundary mock to its neutral default. */
export function resetMintBurnMocks(): void {
  mintBurnEventInsertBinds.length = 0;
  vi.mocked(buildAlchemyUrl).mockClear();
  vi.mocked(createBudget).mockReset().mockImplementation((limit = 200) => ({ count: 0, limit }));
  vi.mocked(decodeUint256AtSlotOrNull).mockReset().mockReturnValue(50_000);
  vi.mocked(getAlchemyBlockNumber)
    .mockReset()
    .mockImplementation(async (url: string) => (url.includes("ethereum") ? 22_000_000 : 250_000_000));
  vi.mocked(getMintBurnFinalizedHead).mockReset().mockImplementation(async (_chain, endpoints, budget, signal) => {
    const number = await getAlchemyBlockNumber(endpoints[0]!.url, budget, signal);
    return number == null ? null : { number, timestamp: 1_700_000_000, hash: `0x${"a".repeat(64)}` };
  });
  vi.mocked(getAlchemyTransactionContextBatchMany).mockReset().mockImplementation(async (_url, txHashes: string[]) =>
    new Map(txHashes.map((txHash) => [txHash, defaultTxContext(txHash)])),
  );
  vi.mocked(fetchAlchemyLogs).mockReset().mockResolvedValue({
    logs: [],
    complete: true,
    scannedToBlock: 22_000_000,
    calls: 1,
    maxDepth: 0,
  });
  vi.mocked(resolveBlockTimestamps).mockReset().mockImplementation(async (_url, blocks) =>
    new Map(blocks.map((block) => [block, 1_718_650_752])));
  vi.mocked(batchExecute).mockReset().mockImplementation(recordMintBurnBatch);
  vi.mocked(recalcAffectedHours).mockReset().mockResolvedValue(undefined);
  vi.mocked(getNullPriceBacklog).mockReset().mockResolvedValue({ recent: 0, historical: 0 });
  vi.mocked(healNullPrices).mockReset().mockResolvedValue({ healed: 0, affectedHours: new Map() });
  vi.mocked(drainMintBurnMaterializationDebt).mockReset().mockResolvedValue(0);
  vi.mocked(sweepRecentRoundtrips)
    .mockReset()
    .mockResolvedValue({ reclassified: 0, affectedHours: new Map(), saturated: false });
}

export interface MintBurnDbOptions {
  runState?: { degradedStreak: number; lastConfigKey?: string | null } | null;
  syncRows?: Array<{ last_block: number; config_key?: string }>;
  cacheRows?: Array<{ key: string; value: string; updated_at: number }>;
  priceRows?: Array<{ asset_id: string; price: number }>;
  admittedConfigs?: readonly MintBurnContractConfig[];
}

function admissionRows(configs: readonly MintBurnContractConfig[]) {
  const now = Math.floor(Date.now() / 1000);
  return configs.map((config) => ({
    config_key: mintBurnConfigKey(config), config_fingerprint: mintBurnScanFingerprint(config),
    admitted_at: now - 86_400, baseline_from: now - 91 * 86_400, baseline_to: now - 86_400,
  }));
}

/** Existing scanner fixtures model already-admitted legs; scan proof itself remains independently tested. */
export function seedMintBurnAdmissions(sqlite: DatabaseSync, configs: readonly MintBurnContractConfig[]): void {
  const insert = sqlite.prepare(`INSERT OR IGNORE INTO mint_burn_admission
    (config_key, config_fingerprint, admitted_at, baseline_from, baseline_to) VALUES (?, ?, ?, ?, ?)`);
  for (const row of admissionRows(configs)) {
    insert.run(row.config_key, row.config_fingerprint, row.admitted_at, row.baseline_from, row.baseline_to);
  }
}

/** The table set every syncMintBurn run touches, with per-suite price rows. */
export function makeMintBurnDb(options: MintBurnDbOptions = {}): D1Database {
  const runState = options.runState === undefined ? { degradedStreak: 0, lastConfigKey: null } : options.runState;
  const runStateRow = runState
    ? { degraded_streak: runState.degradedStreak, last_config_key: runState.lastConfigKey ?? null }
    : null;
  const db = mockD1([
    { match: "SELECT config_key, config_fingerprint FROM mint_burn_supply_proof_configs", rows: [] },
    { match: "SELECT config_fingerprint FROM mint_burn_supply_proof_configs", rows: [] },
    { match: "INSERT OR IGNORE INTO mint_burn_supply_proof_configs", rows: [] },
    { match: "pharos:mint-burn:proof-retention-delete", rows: [], runMeta: { changes: 0 } },
    { match: "oldest_remaining_at FROM mint_burn_supply_proofs proof", rows: [{ oldest_remaining_at: null }] },
    { match: "oldest_eligible_at FROM mint_burn_supply_proofs proof", rows: [{ oldest_eligible_at: null }] },
    { match: "mint_burn_admission", rows: admissionRows(options.admittedConfigs ?? []) },
    { match: "mint_burn_publication_policy", rows: [] },
    { match: "pharos:mint-burn-scan-coverage:read", rows: [] },
    { match: "pharos:mint-burn-legacy-evidence", rows: [] },
    { match: "mint_burn_run_state", rows: runStateRow ? [runStateRow] : [], first: runStateRow },
    { match: "mint_burn_sync_state", rows: options.syncRows ?? [] },
    { match: "pharos:mint-burn-scan-coverage:merge", rows: [] },
    { match: "pharos:mint-burn-scan-coverage:compact", rows: [] },
    { match: "pharos:mint-burn-writer-epoch:merge", rows: [] },
    { match: "pharos:mint-burn-writer-epoch:compact", rows: [] },
    { match: "pharos:mint-burn-writer-epoch:certify-hours", rows: [] },
    { match: "pharos:mint-burn-coverage-gaps", rows: [] },
    { match: "pharos:mint-burn-decode-quarantine-receipts", rows: [] },
    {
      match: "price_cache",
      rows: options.priceRows ?? [
        { asset_id: "usdt-tether", price: 1.0 },
        { asset_id: "usdc-circle", price: 0.999 },
      ],
    },
    { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: options.cacheRows ?? [] },
    { match: "INSERT INTO cache", rows: [] },
    { match: "DELETE FROM cache WHERE key >= ? AND key < ?", rows: [] },
    { match: "supply_history", rows: [] },
    { match: "mint_burn_hourly", rows: [] },
    { match: "mint_burn_writer_epoch_hours", rows: [] },
    { match: "mint_burn_events", rows: [] },
    { match: "SELECT config_key, deferred_until FROM mint_burn_config_deferral", rows: [] },
    { match: "INSERT OR REPLACE INTO mint_burn_config_deferral", rows: [] },
    ...(options.cacheRows ? ([{ match: "cache", rows: options.cacheRows }] satisfies MockTableConfig[]) : []),
  ]);
  const batch = db.batch.bind(db);
  db.batch = async <T = unknown>(statements: D1PreparedStatement[]) => {
    for (const statement of statements) {
      const { sql = "", boundValues = [] } = statement as unknown as { sql?: string; boundValues?: unknown[] };
      if (sql.includes("INSERT OR IGNORE INTO mint_burn_events")) mintBurnEventInsertBinds.push([...boundValues]);
    }
    return batch<T>(statements);
  };
  return db;
}

function defaultTxContext(txHash: string) {
  return {
    tx: { hash: txHash, to: "0xrouter", input: "0x96f4e9f9", blockHash: mintBurnTestHash(2) },
    receipt: { transactionHash: txHash, to: "0xrouter", status: "0x1", blockHash: mintBurnTestHash(2), logs: [makeMintBurnMintLog({ txHash })] },
  };
}

/** A zero-address `Transfer` log (a mint) for `contract`. */
export function mintBurnTestHash(value: number): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

export function makeMintBurnMintLog(
  options: { contract?: string; blockNumber?: number; txHash?: string; logIndex?: number } = {},
) {
  const block = options.blockNumber ?? 22_000_000;
  return {
    address: options.contract ?? USDT_CONTRACT,
    topics: [
      MINT_BURN_TRANSFER_TOPIC,
      MINT_BURN_ZERO_TOPIC,
      "0x000000000000000000000000abcdef1234567890abcdef1234567890abcdef12",
    ],
    data: "0x00000000000000000000000000000000000000000000000000000002540be400",
    blockNumber: "0x" + block.toString(16),
    transactionHash: options.txHash ?? mintBurnTestHash(1),
    transactionIndex: "0x0",
    blockHash: mintBurnTestHash(2),
    logIndex: "0x" + (options.logIndex ?? 0).toString(16),
    removed: false,
  };
}

export function mintBurnScanResult(
  scannedToBlock: number, logs: AlchemyLogsModule.AlchemyLogEntry[] = [],
  overrides: { complete?: boolean; calls?: number; maxDepth?: number } = {},
) {
  return { logs, complete: true, scannedToBlock, calls: 1, maxDepth: 0, ...overrides };
}

export async function restoreMintBurnBatch(): Promise<void> {
  vi.mocked(batchExecute).mockImplementation((await vi.importActual<typeof import("../../lib/db")>("../../lib/db")).batchExecute);
}
