import { pathToFileURL } from "node:url";
import { createPublicClient, http, toHex } from "viem";
import { mainnet } from "viem/chains";
import { runCliEntrypoint, writeCliHelpIfRequested } from "../../scripts/lib/cli-args.mjs";
import { buildBlacklistEventInsert } from "../src/lib/blacklist/event-insert";
import { BLACKLIST_DERIVED_GENERATION_ROTATION_SQL, getBlacklistDerivedCacheKeys } from "../src/lib/blacklist-cache-keys";
import { createBackfillDatabase } from "./lib/backfill-d1";
import { parseEvmLogsWithCoverage } from "../src/lib/blacklist/evm-log-parser";
import type { BlacklistRow } from "../src/lib/blacklist/shared";
import {
  getBlacklistConfigsForSymbolAndChain,
  type ContractEventConfig,
} from "../src/lib/blacklist-contracts";
import {
  fetchKycRipRows,
  kycRipSummaryPrefix,
  formatKycRipCliUsage,
  parseKycRipCliArgs,
  type KycRipCliOptions,
  type KycRipEventRow,
  type KycRipValidationStats,
} from "./lib/kyc-rip";
import {
  createRemoteD1Client,
  type RemoteD1Client,
} from "./lib/remote-d1";

type ExistingRow = {
  stablecoin: "USDT" | "USDC";
  chain_id: "ethereum";
  address: string;
  contract_address: string | null;
  tx_hash: string;
};

type ParsedReceiptLog = {
  address: `0x${string}`;
  topics: `0x${string}`[];
  data: `0x${string}`;
  blockNumber: `0x${string}`;
  transactionHash: `0x${string}`;
  logIndex: `0x${string}`;
  timeStamp: `0x${string}`;
};

type ReceiptClient = {
  getTransactionReceipt(args: { hash: `0x${string}` }): Promise<{
    blockNumber: bigint;
    logs: Array<{
      address: `0x${string}`;
      topics: readonly `0x${string}`[];
      data: `0x${string}`;
      blockNumber: bigint;
      transactionHash: `0x${string}`;
      logIndex: number;
    }>;
  }>;
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
};

export type EventCliOptions = KycRipCliOptions;

const EVENT_CLI_HELP = {
  scriptName: "worker/scripts/reconcile-blacklist-events-from-kyc-rip.ts",
  applyDescription: "Execute remote D1 reads and inserts",
  minRowsDescription: "Minimum accepted rows before reconciliation",
} as const;
const EVENT_CLI_USAGE = formatKycRipCliUsage(EVENT_CLI_HELP);

export type EventReconcileDependencies = {
  fetchImpl?: typeof fetch;
  d1?: RemoteD1Client;
  client?: ReceiptClient;
  log?: (message: string) => void;
};

export function parseEventArgs(argv: string[]): EventCliOptions {
  return parseKycRipCliArgs(argv, EVENT_CLI_HELP);
}

function buildEventKey(stablecoin: "USDT" | "USDC", chainId: string, contractAddress: string | null, txHash: string, address: string): string {
  return `${stablecoin}:${chainId}:${contractAddress?.toLowerCase() ?? ""}:${txHash.toLowerCase()}:${address.toLowerCase()}`;
}

function loadExistingEthereumBlacklistSet(d1: RemoteD1Client): Set<string> {
  const rows = d1.query<ExistingRow>(
    `SELECT stablecoin, chain_id, contract_address, tx_hash, address
     FROM blacklist_events
     WHERE chain_id = 'ethereum'
       AND stablecoin IN ('USDT', 'USDC')
       AND event_type = 'blacklist'`,
  );

  return new Set(rows.map((row) => buildEventKey(row.stablecoin, row.chain_id, row.contract_address, row.tx_hash, row.address)));
}

function getEthereumConfig(stablecoin: "USDT" | "USDC"): ContractEventConfig {
  const config = getBlacklistConfigsForSymbolAndChain(stablecoin, "ethereum")[0];
  if (!config) throw new Error(`Missing ethereum blacklist config for ${stablecoin}`);
  return config;
}

async function fetchReceiptRow(
  client: ReceiptClient,
  config: ContractEventConfig,
  address: string,
  txHash: `0x${string}`,
): Promise<BlacklistRow | null> {
  const receipt = await client.getTransactionReceipt({ hash: txHash });
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const parsed = parseEvmLogsWithCoverage(
    config,
    receipt.logs.filter((log) => log.address.toLowerCase() === config.contractAddress.toLowerCase()).map((log) => ({
      address: log.address,
      topics: [...log.topics],
      data: log.data,
      blockNumber: toHex(log.blockNumber),
      transactionHash: log.transactionHash,
      logIndex: toHex(log.logIndex),
      timeStamp: toHex(Number(block.timestamp)),
    })) satisfies ParsedReceiptLog[],
  );

  return parsed.rows.find((row) =>
    row.event_type === "blacklist"
    && row.address.toLowerCase() === address.toLowerCase()
    && row.tx_hash.toLowerCase() === txHash.toLowerCase(),
  ) ?? null;
}

function redactUrlSecrets(message: string): string {
  return message.replace(/https?:\/\/[^\s)'",]+/g, (rawUrl) => {
    try {
      const url = new URL(rawUrl);
      return `${url.origin}/[redacted]`;
    } catch {
      return "[redacted-url]";
    }
  });
}

function formatRpcErrorForLog(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${redactUrlSecrets(error.message)}`;
  }
  return redactUrlSecrets(String(error));
}

async function insertEvents(d1: RemoteD1Client, rows: BlacklistRow[]): Promise<BlacklistRow[]> {
  if (rows.length === 0) return [];
  const db = createBackfillDatabase(d1, { atomicImports: true });
  const writes = rows.map((row) => {
    const { sql, bindings } = buildBlacklistEventInsert(row);
    return db.prepare(sql).bind(...bindings);
  });
  const receipts = await db.batch([
    ...writes,
    db.prepare("DELETE FROM cache WHERE key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(getBlacklistDerivedCacheKeys())),
    db.prepare(BLACKLIST_DERIVED_GENERATION_ROTATION_SQL),
  ]);
  return rows.filter((_, index) => receipts[index]!.meta.changes === 1);
}

function buildSummary(
  options: EventCliOptions,
  providerUrl: string,
  stats: KycRipValidationStats,
  candidates: KycRipEventRow[],
  insertedRows: BlacklistRow[],
  attempted = 0,
): Record<string, unknown> {
  return {
    ...kycRipSummaryPrefix(options, providerUrl, stats),
    skippedUnsupportedRows: stats.skippedUnsupportedRows,
    malformedRows: stats.malformedRows,
    malformedExamples: stats.malformedExamples,
    candidates: candidates.length,
    attempted,
    inserted: insertedRows.length,
    dryRunD1Skipped: options.apply ? undefined : true,
    byStablecoin: insertedRows.reduce<Record<string, number>>((acc, row) => {
      acc[row.stablecoin] = (acc[row.stablecoin] ?? 0) + 1;
      return acc;
    }, {}),
  };
}

export async function runEventReconciliation(
  options: EventCliOptions,
  dependencies: EventReconcileDependencies = {},
): Promise<Record<string, unknown>> {
  const { rows, stats, providerUrl } = await fetchKycRipRows<KycRipEventRow>({
    mode: "events",
    timeoutMs: options.timeoutMs,
    minRows: options.minRows,
    providerUrl: options.providerUrl,
    fetchImpl: dependencies.fetchImpl,
  });

  if (!options.apply) {
    const summary = buildSummary(options, providerUrl, stats, rows, []);
    dependencies.log?.(JSON.stringify(summary, null, 2));
    return summary;
  }

  const d1 = dependencies.d1 ?? createRemoteD1Client(options.database);
  const existing = loadExistingEthereumBlacklistSet(d1);
  const candidates = rows.filter((row) => {
    const config = getEthereumConfig(row.asset);
    const key = buildEventKey(row.asset, config.chain.chainId, config.contractAddress, row.tx_hash, row.address);
    if (existing.has(key)) return false;
    existing.add(key);
    return true;
  });
  const rpcUrl = process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
  const client = dependencies.client ?? createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
  const plannedRows: BlacklistRow[] = [];

  for (const candidate of candidates) {
    const config = getEthereumConfig(candidate.asset);
    try {
      const row = await fetchReceiptRow(
        client,
        config,
        candidate.address.toLowerCase(),
        candidate.tx_hash.toLowerCase() as `0x${string}`,
      );
      if (row) {
        plannedRows.push(row);
      }
    } catch (error) {
      dependencies.log?.(
        `Skipping ${candidate.asset} ${candidate.tx_hash}: receipt fetch failed (${formatRpcErrorForLog(error)})`,
      );
    }
  }

  const insertedRows = await insertEvents(d1, plannedRows);
  const summary = buildSummary(options, providerUrl, stats, candidates, insertedRows, plannedRows.length);
  dependencies.log?.(JSON.stringify(summary, null, 2));
  return summary;
}

async function main(): Promise<void> {
  const options = parseEventArgs(process.argv.slice(2));
  if (writeCliHelpIfRequested(options, EVENT_CLI_USAGE)) return;
  await runEventReconciliation(options, { log: console.log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCliEntrypoint(() => main(), {
    label: "reconcile-blacklist-events-from-kyc-rip",
    usage: EVENT_CLI_USAGE,
  });
}
