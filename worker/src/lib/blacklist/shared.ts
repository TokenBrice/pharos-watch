import type {
  BlacklistAmountSource,
  BlacklistAmountStatus,
  BlacklistEventType,
  BlacklistStablecoin,
} from "@shared/types/blacklist";
import { computeBlacklistAmountUsdAtEvent } from "@shared/lib/blacklist";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import type { ChainConfig } from "../chain-config";
import { blacklistCanonicalEventFilterSql } from "@shared/lib/blacklist-event-order";

export const BLACKLIST_PUBLIC_EVENT_SQL = blacklistCanonicalEventFilterSql();

/** Chains that prefer Etherscan v2 explorer log scans before RPC failover. */
const EXPLORER_PRIMARY_CHAIN_IDS: ReadonlySet<string> = new Set([
  "ethereum", "arbitrum", "polygon", "linea", "mantle", "plasma", "celo",
]);

export function shouldPreferRpcLogScan(chainId: string): boolean {
  return chainId !== "tron" && !EXPLORER_PRIMARY_CHAIN_IDS.has(chainId);
}

/** Celo RPCs can answer `eth_getLogs` below this block with empty pages instead of errors.
 * https://docs.celo.org/operate/specification/deployments */
export const CELO_L2_FIRST_BLOCK = 31_056_500;

export function requiresExplorerLogs(chainId: string, fromBlock: number): boolean {
  return chainId === "celo" && fromBlock < CELO_L2_FIRST_BLOCK;
}

/** Event indexes answer separately from the chain head, so an empty answer may be stale. Every scan
 * re-reads this much history behind its cursor in the same request instead of trusting one answer. */
export const BLACKLIST_INDEX_REREAD_SEC = DAY_SECONDS;

/** Terminal reason for amountless Tron unblacklist events: transfer replay is freeze-only. */
export const TRON_RELEASE_AMOUNT_NOT_TRACKED_REASON = "tron_release_amount_not_tracked" as const;

export function shouldSuppressAsMirrorZero(
  stablecoin: string,
  eventType: string,
  amountNative: number | null,
  amountSource: string | null,
): boolean {
  return stablecoin === "EURC" && (eventType === "blacklist" || eventType === "unblacklist")
    && amountNative === 0 && amountSource === "event";
}

export interface BlacklistPersistedRow {
  id: string;
  stablecoin: BlacklistStablecoin;
  chain_id: string;
  chain_name: string;
  event_type: BlacklistEventType;
  address: string;
  amount_native: number | null;
  amount_usd_at_event: number | null;
  amount_source: BlacklistAmountSource;
  amount_status: BlacklistAmountStatus;
  tx_hash: string;
  block_number: number;
  transaction_index?: number | null;
  timestamp: number;
  methodology_version: string;
  contract_address: string | null;
  config_key: string | null;
  event_signature: string | null;
  event_topic0: string | null;
  suppression_reason?: string | null;
  amount_attempt_count: number;
  amount_last_attempted_at: number | null;
  amount_last_error_class: string | null;
  amount_last_provider: string | null;
  explorer_tx_url: string;
  explorer_address_url: string;
}

export type BlacklistRow = BlacklistPersistedRow;

export interface TronScanTelemetry {
  source: "dwellir-jsonrpc" | "trongrid-jsonrpc" | "mixed-jsonrpc" | "trongrid-events" | "unavailable";
  dwellirCalls: number;
  trongridRpcCalls: number;
  eventApiCalls: number;
  fallbackReason: string | null;
  trongridFailureReason: string | null;
  orderRepairSkippedRows: number;
  orderRepairSkipReason: string | null;
  amountRepairSkippedRows: number;
  amountRepairSkipReason: string | null;
}

export interface BlacklistScanResult {
  rows: BlacklistRow[];
  latestCursor: number;
  nextCursor: number | null;
  apiError: boolean;
  incomplete: boolean;
  /** Local budget/deadline admission stopped the scan before provider evidence. */
  localBudgetStop?: boolean;
  usedRpcLogs: boolean;
  scannedToCursor: number | null;
  safeHead: number | null;
  coverageOutcome: BlacklistScanCoverageOutcome;
  topicCount: number;
  coveredTopicCount: number;
  providerCalls: number;
  maxSplitDepth: number;
  failureSamples: string[];
  tronRpc?: TronScanTelemetry;
}

export type BlacklistScanCoverageOutcome =
  "complete" | "quiet" | "partial" | "provider_error" | "missing_topic" | "incomplete" | "cursor_ahead";

interface BuildBlacklistRowOptions {
  id: string;
  stablecoin: BlacklistStablecoin;
  chain: ChainConfig;
  eventType: BlacklistEventType;
  address: string;
  amount: number | null;
  txHash: string;
  blockNumber: number;
  timestamp: number;
  contractAddress: string | null;
  configKey: string | null;
  eventSignature: string | null;
  eventTopic0: string | null;
}

export function buildBlacklistRow({
  id,
  stablecoin,
  chain,
  eventType,
  address,
  amount,
  txHash,
  blockNumber,
  timestamp,
  contractAddress,
  configKey,
  eventSignature,
  eventTopic0,
}: BuildBlacklistRowOptions): BlacklistRow {
  const amountResolved = amount != null;
  const tronReleaseUntracked = !amountResolved && chain.type === "tron" && eventType === "unblacklist";

  return {
    id,
    stablecoin,
    chain_id: chain.chainId,
    chain_name: chain.chainName,
    event_type: eventType,
    address,
    amount_native: amount,
    amount_usd_at_event: computeBlacklistAmountUsdAtEvent(stablecoin, amount),
    amount_source: amountResolved ? "event" : "unavailable",
    amount_status: amountResolved
      ? "resolved"
      : tronReleaseUntracked
        ? "permanently_unavailable"
        : "recoverable_pending",
    tx_hash: txHash,
    block_number: blockNumber,
    timestamp,
    methodology_version: getMethodologyVersionAt("blacklist-tracker", timestamp),
    contract_address: contractAddress,
    config_key: configKey,
    event_signature: eventSignature,
    event_topic0: eventTopic0,
    suppression_reason: null,
    amount_attempt_count: 0,
    amount_last_attempted_at: null,
    amount_last_error_class: tronReleaseUntracked ? TRON_RELEASE_AMOUNT_NOT_TRACKED_REASON : null,
    amount_last_provider: null,
    explorer_tx_url: buildExplorerTxUrl(chain, txHash),
    explorer_address_url: buildExplorerAddressUrl(chain, address),
  };
}

function buildExplorerTxUrl(chain: ChainConfig, txHash: string): string {
  return (
    buildExplorerUrl({
      chainType: chain.type,
      explorerUrl: chain.explorerUrl,
      entityType: "tx",
      value: txHash,
    }) ?? `${chain.explorerUrl}/tx/${txHash}`
  );
}

function buildExplorerAddressUrl(chain: ChainConfig, address: string): string {
  return (
    buildExplorerUrl({
      chainType: chain.type,
      explorerUrl: chain.explorerUrl,
      entityType: "address",
      value: address,
    }) ?? `${chain.explorerUrl}/address/${address}`
  );
}
