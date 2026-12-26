import { z } from "zod";
import { logWorkerEventArgs } from "../structured-log";
import {
  computeBlacklistAmountUsdAtEvent,
  getBlacklistPriceAssetId,
  isBlacklistStablecoin,
} from "@shared/lib/blacklist";
import type { BlacklistAmountStatus } from "@shared/types/blacklist";
import { loadEventTimePriceContextBatch, type EventTimePriceContext } from "../event-time-price";
import { resolveBlacklistEventTimePrice } from "./d1-historical-usd";
import { rethrowIfAborted, throwIfAborted } from "../abort";
import {
  getBlacklistConfigByContract,
  getBlacklistConfigByKey,
  getBlacklistConfigsForSymbolAndChain,
  getBlacklistEventByTopic,
  type ContractEventConfig,
} from "../blacklist-contracts";
import { executeAtomicBatch } from "../db";
import {
  type RateLimitedFetch,
  type SubrequestBudget,
  budgetExhausted,
  decodeUint256Word,
} from "../evm-logs";
import { ETHERSCAN_V2_BASE } from "../constants";
import { toErrorMessage } from "@shared/lib/error-utils";
import { fetchJsonWithRetry } from "../fetch-retry";
import type { BlacklistRow, TRON_RELEASE_AMOUNT_NOT_TRACKED_REASON } from "./shared";
import {
  blacklistRuntimeBudgetReached,
  blacklistSubrequestBudgetReached,
  createCappedBlacklistSubrequestBudget,
  type BlacklistRunBudget,
} from "./run-budget";
import { buildBlacklistAmountRepairQueueUpdate, refreshBlacklistAmountRepairQueue, MAX_LEGACY_EVM_REVIEW_ATTEMPTS } from "./amount-repair-queue";
import {
  buildBlacklistAmountAttemptUpdate, buildRecoveredBlacklistAmountPersistence,
  type BlacklistAmountSelectedState,
} from "./amount-persistence";

import { decodeBlacklistEvmPayload, type BlacklistEvmPayload } from "./evm-payload";
import { BlacklistDecodeError } from "./decode-quarantine";
import type { ChainRpcConfig } from "../chain-registry";
import {
  evmBracketProofAdmitted,
  evmBracketProofSubrequestCeiling,
  recoverEvmBracketAmount,
  TRANSFER_TOPIC,
} from "./evm-amount-recovery";

// Read candidates one D1 batch chunk at a time.
const BACKFILL_BATCH_SIZE = 100;
const MAX_DERIVED_RECOVERY_ATTEMPTS = 3;
// Budget and deadline admission normally stop repair before this runaway ceiling.
const MAX_EVM_REPAIR_ROWS_PER_RUN = 500;

export type BlacklistRecoveryErrorClass =
  | "provider_null"
  | "provider_timeout"
  | "provider_http_error"
  | "provider_unsupported"
  | "config_missing"
  | "ambiguous_config"
  | "ambiguous"
  | "evidence_mismatch"
  | "event_time_unproven"
  | "event_time_unreconciled"
  | "history_over_cap"
  | "state_raced"
  | "runtime_budget"
  | "budget_exhausted"
  | typeof TRON_RELEASE_AMOUNT_NOT_TRACKED_REASON;

export type BlacklistRecoveryProvider =
  "etherscan" | "drpc" | "chain_rpc" | "event_receipt" | "trongrid" | "none";


function markRecoveryAttempt(
  row: Pick<
    BlacklistRow,
    "amount_attempt_count" | "amount_last_attempted_at" | "amount_last_error_class" | "amount_last_provider"
  >,
  provider: BlacklistRecoveryProvider,
  errorClass: BlacklistRecoveryErrorClass | null,
  nowSec = Math.floor(Date.now() / 1000),
): void {
  row.amount_attempt_count = (row.amount_attempt_count ?? 0) + 1;
  row.amount_last_attempted_at = nowSec;
  row.amount_last_provider = provider;
  row.amount_last_error_class = errorClass;
}

function inferErrorClass(error: unknown): BlacklistRecoveryErrorClass {
  const message = toErrorMessage(error).toLowerCase();
  if (message.includes("timeout") || message.includes("timed out")) return "provider_timeout";
  if (/\b[45]\d{2}\b/.test(message)) return "provider_http_error";
  return "provider_null";
}

function recoveryAmountStatus(
  amount: number | null, eventType: string, errorClass: BlacklistRecoveryErrorClass | null,
): RecoverBlacklistAmountForRowResult["amountStatus"] {
  if (amount != null) return "resolved";
  return eventType !== "destroy" && (errorClass === "event_time_unproven" || errorClass === "event_time_unreconciled")
    ? "permanently_unavailable" : "provider_failed";
}

export async function enrichRowBalances(opts: {
  rows: BlacklistRow[];
  config: ContractEventConfig;
  etherscanApiKey: string | null;
  drpcApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  etherscanLimiter: RateLimitedFetch;
  runBudget: BlacklistRunBudget;
  signal?: AbortSignal;
  eventTimePriceContext?: EventTimePriceContext;
}): Promise<{ attempted: number; succeeded: number; failed: number }> {
  const { rows, config, etherscanApiKey, etherscanLimiter, runBudget, signal } =
    opts;
  const counters = { attempted: 0, succeeded: 0, failed: 0 };
  let bracketProofs = 0;
  for (const row of [...rows].sort((a, b) => b.timestamp - a.timestamp || b.block_number - a.block_number)) {
    throwIfAborted(signal);
    if (blacklistRuntimeBudgetReached(runBudget)) break;
    if (blacklistSubrequestBudgetReached(runBudget)) break;
    if (row.amount_native != null) {
      const eventPrice = resolveBlacklistEventTimePrice(config.stablecoin, row.timestamp, opts.eventTimePriceContext);
      row.amount_usd_at_event ??= computeBlacklistAmountUsdAtEvent(config.stablecoin, row.amount_native, eventPrice);
      continue;
    }
    if (row.amount_status === "permanently_unavailable") continue;
    if (row.event_type !== "blacklist" && row.event_type !== "unblacklist" && row.event_type !== "destroy") continue;
    if (config.chain.type === "tron") {
      // Tron freeze events do not contain event-time balances and wait for
      // confirmed transfer-ledger replay; amountless Tron releases are already
      // terminalized as permanently_unavailable above.
      continue;
    } else if (config.chain.evmChainId != null) {
      // Deferred rows keep their pending status and attempt clock for post-scan repair.
      if (row.event_type !== "destroy") {
        if (bracketProofs >= 10 || !evmBracketProofAdmitted(runBudget)) continue;
        bracketProofs++;
      }
      counters.attempted++;
      markRecoveryAttempt(row, "none", null);
      try {
        const { amount, amountSource, lastErrorClass, lastProvider } = await recoverEvmEventAmount({
          row,
          config,
          etherscanApiKey,
          drpcApiKey: opts.drpcApiKey,
          chainRpcs: opts.chainRpcs,
          etherscanLimiter,
          runBudget,
          signal,
          onProviderAttempt: (provider) => { row.amount_last_provider = provider; },
        });

        row.amount_native = amount;
        const eventPrice = resolveBlacklistEventTimePrice(config.stablecoin, row.timestamp, opts.eventTimePriceContext);
        row.amount_usd_at_event = computeBlacklistAmountUsdAtEvent(config.stablecoin, amount, eventPrice);
        row.amount_source = amountSource;
        row.amount_status = recoveryAmountStatus(amount, row.event_type, lastErrorClass);
        row.amount_last_error_class = lastErrorClass;
        row.amount_last_provider = lastProvider;
        if (amount != null) {
          counters.succeeded++;
        } else {
          counters.failed++;
        }
      } catch (error) {
        rethrowIfAborted(error, signal);
        row.amount_status = "provider_failed";
        row.amount_last_error_class = inferErrorClass(error);
        counters.failed++;
      }
    }
  }
  return counters;
}

function normalizeEvmAddress(address: string): string | null {
  const value = address.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(value)) return null;
  return value;
}


// Keyed by `${chainId}:${contractAddress.toLowerCase()}` so Paxos contracts on any chain
// and decimal scale decode with `config.decimals` and `config.chain.chainId` row IDs.
const PAXOS_WIPE_CONTRACTS: ReadonlySet<string> = new Set([
  // PAXG (Ethereum, 18 dec)
  "ethereum:0x45804880de22913dafe09f4980848ece6ecbaf78",
  // USDP (Ethereum, 18 dec)
  "ethereum:0x8e870d67f660d95d5be530380d0ec0bd388289e1",
  // PYUSD (Ethereum / Arbitrum / Ink, 6 dec — live wipe proven on Ethereum tx 0x2e681c28)
  "ethereum:0x6c3ea9036406852006290770bedfcaba0e23a0e8",
  "arbitrum:0x46850ad61c2b7d64d08c9c754f45254596696984",
  "ink:0x142cdc44890978b506e745bb3bd11607b7f7faef",
  // USDG (Ethereum / Arbitrum / Mantle / Robinhood, 6 dec — source-proven TokenAdminFacet, no live wipe observed yet)
  "ethereum:0xe343167631d89b6ffc58b88d6b7fb0228795491d",
  "arbitrum:0x004b506865409877c9fa29bfb1eba929984b9bbc",
  "mantle:0x063c1d1ef6e9099ce3e8e9ad5c6173d12c49c086",
  "robinhood:0x5fc5360d0400a0fd4f2af552add042d716f1d168",
]);

function isPaxosWipeContract(config: ContractEventConfig): boolean {
  return PAXOS_WIPE_CONTRACTS.has(`${config.chain.chainId}:${config.contractAddress.toLowerCase()}`);
}
const PAXOS_SUPPLY_DECREASED = "0x1b7e18241beced0d7f41fbab1ea8ed468732edbcb74ec4420151654ca71c8a63";
const ZERO_WORD = `0x${"0".repeat(64)}`;

/** One log of an `eth_getTransactionReceipt` reply: RPC-shaped, so no Etherscan `timeStamp`. */
const ReceiptLogSchema = z.object({
  address: z.string(),
  topics: z.array(z.string()),
  data: z.string(),
  blockNumber: z.string(),
  transactionHash: z.string(),
  logIndex: z.string(),
});
type ReceiptLog = z.infer<typeof ReceiptLogSchema>;
const TransactionReceiptSchema = z.object({
  result: z.object({ logs: z.array(ReceiptLogSchema) }).nullable().optional(),
});

function paxosWipeAmount(
  config: ContractEventConfig, logs: readonly ReceiptLog[], account: string, row: RecoverableAmountRow,
): number | null {
  const contract = config.contractAddress.toLowerCase();
  const byIndex = new Map<number, ReceiptLog>();
  let wipe: ReceiptLog | undefined;
  for (const log of logs) {
    if (!/^0x[0-9a-f]+$/i.test(log.logIndex)) return null;
    const index = Number(log.logIndex);
    if (!Number.isSafeInteger(index) || byIndex.has(index)) return null;
    byIndex.set(index, log);
    if (log.address.toLowerCase() === contract
      && getBlacklistEventByTopic(config, log.topics[0], log.topics)?.signature === "FrozenAddressWiped(address)") {
      if (wipe) return null;
      wipe = log;
    }
  }

  const accountWord = `0x${account.slice(2).padStart(64, "0")}`;
  if (!wipe || wipe.topics.length !== 2 || wipe.topics[1].toLowerCase() !== accountWord || wipe.data !== "0x") return null;
  const index = Number(wipe.logIndex);
  if (row.id !== `${config.chain.chainId}-${row.tx_hash.toLowerCase()}-0x${index.toString(16)}`) return null;
  const decrease = byIndex.get(index + 1), burn = byIndex.get(index + 2);
  const sameEvent = (log: ReceiptLog) => log.address.toLowerCase() === contract
    && log.transactionHash.toLowerCase() === row.tx_hash.toLowerCase() && Number(log.blockNumber) === row.block_number
    && log.topics[1]?.toLowerCase() === accountWord;
  if (!decrease || !burn || !sameEvent(wipe) || !sameEvent(decrease) || !sameEvent(burn)
    || decrease.topics.length !== 2 || decrease.topics[0]?.toLowerCase() !== PAXOS_SUPPLY_DECREASED
    || burn.topics.length !== 3 || burn.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || burn.topics[2]?.toLowerCase() !== ZERO_WORD
    || !/^0x[0-9a-f]{64}$/i.test(decrease.data) || decrease.data.toLowerCase() !== burn.data?.toLowerCase()) return null;
  return decodeUint256Word(decrease.data, config.decimals);
}

export function extractDestroyAmountFromReceiptLogs<L extends ReceiptLog>(
  config: ContractEventConfig,
  logs: readonly L[],
  affectedAddress: string,
  row?: RecoverableAmountRow,
): number | null {
  const normalizedAffectedAddress = normalizeEvmAddress(affectedAddress);
  if (!normalizedAffectedAddress) return null;
  const contract = config.contractAddress.toLowerCase();
  if (isPaxosWipeContract(config)) {
    return row ? paxosWipeAmount(config, logs, normalizedAffectedAddress, row) : null;
  }
  let recovered: number | null = null;
  let matches = 0;

  for (const log of logs) {
    if (log.address.toLowerCase() !== contract) continue;
    const matchingEvent = getBlacklistEventByTopic(config, log.topics[0], log.topics);
    if (matchingEvent?.eventType !== "destroy") continue;

    let payload: BlacklistEvmPayload;
    try {
      payload = decodeBlacklistEvmPayload(matchingEvent, log, config.decimals);
    } catch (error) {
      if (!(error instanceof BlacklistDecodeError)) throw error;
      continue;
    }
    if (payload.address !== normalizedAffectedAddress) continue;

    // A receipt can contain several wipes of the same account. Without an
    // exact target log identity, neither another wipe nor a burn-shaped Transfer
    // proves this event's quantity.
    matches++;
    if (matches > 1 || !matchingEvent.hasAmount) return null;
    recovered = payload.amount;
  }

  return recovered;
}

async function fetchDestroyAmountFromLog(
  row: RecoverableAmountRow,
  config: ContractEventConfig,
  apiKey: string | null,
  rateLimit: RateLimitedFetch,
  budget: SubrequestBudget,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<number | null> {
  if (budgetExhausted(budget)) return null;

  const params = new URLSearchParams({
    chainid: config.chain.evmChainId!.toString(),
    module: "proxy",
    action: "eth_getTransactionReceipt",
    txhash: row.tx_hash,
  });
  if (apiKey) params.set("apikey", apiKey);

  try {
    const json = await rateLimit(async () => {
      throwIfAborted(signal);
      const remainingMs = deadlineMs == null ? 10_000 : deadlineMs - Date.now();
      if (budgetExhausted(budget) || remainingMs <= 0) return null;
      budget.count++;
      const result = await fetchJsonWithRetry<unknown>(
        `${ETHERSCAN_V2_BASE}?${params}`,
        signal ? { signal } : undefined,
        0,
        { deadlineMs, timeoutMs: Math.min(10_000, remainingMs) },
      );
      if (!result?.response.ok) return null;
      const receipt = TransactionReceiptSchema.safeParse(result.body);
      return receipt.success ? receipt.data : null;
    });

    const logs = json?.result?.logs;
    if (!logs) return null;
    return extractDestroyAmountFromReceiptLogs(config, logs, row.address, row);
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("lib", "warn", "[sync-blacklist] fetchDestroyAmountFromLog failed:", error);
    return null;
  }
}

type RecoverableAmountRow = {
  id: string;
  event_type: string;
  address: string;
  block_number: number;
  tx_hash: string;
  timestamp?: number;
};


export interface RecoverBlacklistAmountForRowOptions {
  etherscanApiKey: string | null;
  drpcApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  etherscanLimiter: RateLimitedFetch;
  runBudget: BlacklistRunBudget;
  signal?: AbortSignal;
  eventTimePriceContext?: EventTimePriceContext;
}

export interface RecoverBlacklistAmountForRowResult {
  amount: number | null;
  amountUsd: number | null;
  amountSource: "event" | "historical_balance" | "unavailable";
  amountStatus: "resolved" | "provider_failed" | "permanently_unavailable";
  lastErrorClass: BlacklistRecoveryErrorClass | null;
  lastProvider: BlacklistRecoveryProvider;
}

export interface BlacklistAmountBackfillResult {
  runtimeBudgetReached: boolean;
  repairWindowExhausted?: true;
  attempted: number;
  resolved: number;
  retried: number;
  unrecoverable: number;
}

export interface BlacklistAmountBackfillOptions {
  maxRows?: number;
  /** Stop repair early enough for the remaining maintenance stages. */
  attemptDeadlineMs?: number;
  /** Explicit subrequest ceiling for EVM repair; defaults to the 1/6th post-EVM reserve. */
  attemptSubrequestLimit?: number;
  /** The caller already refreshed the repair queue this run. */
  queueRefreshed?: boolean;
  /** Latest instant a queue refresh may wait out a D1 resource window. */
  queueWaitLimitMs?: number;
  drpcApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
}


type EvmAmountRecoveryResult = {
  amount: number | null;
  amountSource: "event" | "historical_balance" | "unavailable";
  lastErrorClass: BlacklistRecoveryErrorClass | null;
  lastProvider: BlacklistRecoveryProvider;
};

async function recoverEvmEventAmount(opts: {
  row: RecoverableAmountRow;
  config: ContractEventConfig;
  etherscanApiKey: string | null;
  drpcApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  etherscanLimiter: RateLimitedFetch;
  runBudget: BlacklistRunBudget;
  signal?: AbortSignal;
  onProviderAttempt?: (provider: BlacklistRecoveryProvider) => void;
}): Promise<EvmAmountRecoveryResult> {
  const {
    row,
    config,
    etherscanApiKey,
    etherscanLimiter,
    runBudget,
    signal,
    onProviderAttempt,
  } = opts;
  throwIfAborted(signal);
  let amount: number | null = null;
  let lastProvider: BlacklistRecoveryProvider = "none";

  if (row.event_type === "destroy") {
    if (blacklistRuntimeBudgetReached(runBudget)) {
      return { amount: null, amountSource: "unavailable", lastErrorClass: "runtime_budget", lastProvider };
    }
    if (blacklistSubrequestBudgetReached(runBudget)) {
      return { amount: null, amountSource: "unavailable", lastErrorClass: "budget_exhausted", lastProvider };
    }
    lastProvider = "event_receipt";
    onProviderAttempt?.(lastProvider);
    const countBefore = runBudget.subrequestBudget.count;
    amount = await fetchDestroyAmountFromLog(
      row,
      config,
      etherscanApiKey,
      etherscanLimiter,
      runBudget.subrequestBudget,
      signal,
      runBudget.deadlineMs,
    );
    throwIfAborted(signal);
    if (amount != null) {
      return {
        amount,
        amountSource: "event",
        lastErrorClass: null,
        lastProvider,
      };
    }
    if (runBudget.subrequestBudget.count === countBefore) {
      if (blacklistRuntimeBudgetReached(runBudget)) {
        return { amount: null, amountSource: "unavailable", lastErrorClass: "runtime_budget", lastProvider };
      }
      if (blacklistSubrequestBudgetReached(runBudget)) {
        return { amount: null, amountSource: "unavailable", lastErrorClass: "budget_exhausted", lastProvider };
      }
    }
  }

  if (row.event_type === "blacklist" || row.event_type === "unblacklist") {
    const recovered = await recoverEvmBracketAmount(opts);
    return { ...recovered, amountSource: recovered.amount == null ? "unavailable" : "historical_balance" };
  }
  return {
    amount: null,
    amountSource: "unavailable",
    lastErrorClass: "event_time_unproven",
    lastProvider,
  };
}

export async function recoverBlacklistAmountForRow(
  row: RecoverableAmountRow,
  config: ContractEventConfig,
  options: RecoverBlacklistAmountForRowOptions,
): Promise<RecoverBlacklistAmountForRowResult> {
  if (config.chain.type !== "evm" || config.chain.evmChainId == null) {
    return {
      amount: null,
      amountUsd: null,
      amountSource: "unavailable",
      amountStatus: "provider_failed",
      lastErrorClass: "provider_unsupported",
      lastProvider: "none",
    };
  }

  const { amount, amountSource, lastErrorClass, lastProvider } = await recoverEvmEventAmount({
    row,
    config,
    etherscanApiKey: options.etherscanApiKey,
    drpcApiKey: options.drpcApiKey,
    chainRpcs: options.chainRpcs,
    etherscanLimiter: options.etherscanLimiter,
    runBudget: options.runBudget,
    signal: options.signal,
  });

  const eventPrice = row.timestamp != null
    ? resolveBlacklistEventTimePrice(config.stablecoin, row.timestamp, options.eventTimePriceContext)
    : null;
  return {
    amount,
    amountUsd: computeBlacklistAmountUsdAtEvent(config.stablecoin, amount, eventPrice),
    amountSource,
    amountStatus: recoveryAmountStatus(amount, row.event_type, lastErrorClass),
    lastErrorClass,
    lastProvider,
  };
}

export async function backfillAmounts(
  db: D1Database,
  etherscanApiKey: string | null,
  etherscanLimiter: RateLimitedFetch,
  runBudget: BlacklistRunBudget,
  signal?: AbortSignal,
  options: BlacklistAmountBackfillOptions = {},
): Promise<BlacklistAmountBackfillResult> {
  const maxRows = Math.max(
    1,
    Math.min(MAX_EVM_REPAIR_ROWS_PER_RUN, Math.floor(options.maxRows ?? MAX_EVM_REPAIR_ROWS_PER_RUN)),
  );
  const repairSubrequestLimit = options.attemptSubrequestLimit != null
    ? Math.min(runBudget.subrequestBudget.limit, Math.floor(options.attemptSubrequestLimit))
    : evmBracketProofSubrequestCeiling(runBudget);
  const repairRunBudget: BlacklistRunBudget = {
    ...runBudget,
    subrequestBudget: createCappedBlacklistSubrequestBudget(
      runBudget.subrequestBudget,
      repairSubrequestLimit,
    ),
    deadlineMs: Math.min(runBudget.deadlineMs, options.attemptDeadlineMs ?? runBudget.deadlineMs),
  };
  if (blacklistRuntimeBudgetReached(runBudget)) {
    return { runtimeBudgetReached: true, attempted: 0, resolved: 0, retried: 0, unrecoverable: 0 };
  }

  if (!options.queueRefreshed) {
    await refreshBlacklistAmountRepairQueue(db, Math.floor(Date.now() / 1000), signal, options.queueWaitLimitMs);
  }

  const buildAttemptUpdate = (
    row: BlacklistAmountSelectedState & { id: string },
    attemptAtSec: number,
    errorClass: BlacklistRecoveryErrorClass | null,
    provider: BlacklistRecoveryProvider,
    status?: BlacklistAmountStatus,
  ): D1PreparedStatement =>
    buildBlacklistAmountAttemptUpdate(db, {
      eventId: row.id,
      attemptedAt: attemptAtSec,
      errorClass,
      lastProvider: provider,
      amountStatus: status,
    }, { selectedState: row });

  let processedRepairRows = 0;
  let resolvedRepairRows = 0;
  let retriedRepairRows = 0;
  let unrecoverableRepairRows = 0;
  let runtimeBudgetHit = false;
  let repairWindowExhausted = false;
  const seenIds = new Set<string>();
  let stopPaging = false;
  while (seenIds.size < maxRows && !stopPaging) {
    throwIfAborted(signal);
    if (blacklistRuntimeBudgetReached(repairRunBudget)) {
      runtimeBudgetHit = blacklistRuntimeBudgetReached(runBudget);
      repairWindowExhausted = !runtimeBudgetHit;
      break;
    }
    if (blacklistSubrequestBudgetReached(repairRunBudget)) break;
    const result = await db
      .prepare(
        `/* blacklist-amount-recovery-evm-candidates */
         SELECT events.id, events.chain_id, events.event_type, events.address, events.block_number,
                events.stablecoin, events.tx_hash, events.timestamp, events.config_key, events.contract_address,
                events.amount_attempt_count, events.amount_last_attempted_at,
                events.amount_last_error_class, events.amount_last_provider, events.amount_source,
                events.amount_native, events.amount_usd_at_event, events.amount_status,
                events.provenance_source, events.provenance_observed_at,
                COALESCE(queue.attempt_count, 0) AS queue_attempt_count
         FROM blacklist_events AS events
         LEFT JOIN blacklist_amount_repair_queue AS queue ON queue.event_id = events.id
         WHERE events.event_type IN ('blacklist', 'unblacklist', 'destroy')
           AND chain_id != 'tron'
           AND events.suppression_reason IS NULL
           AND (
                 events.amount_status IN ('recoverable_pending', 'provider_failed', 'ambiguous')
                 OR (
                   events.amount_status = 'permanently_unavailable'
                   AND events.amount_last_error_class = 'event_time_unproven'
                   AND events.event_type IN ('blacklist', 'unblacklist')
                   AND COALESCE(queue.attempt_count, 0) < ${MAX_LEGACY_EVM_REVIEW_ATTEMPTS}
                 )
                 OR (
                   events.amount_source = 'derived'
                   AND events.amount_native = 0
                   AND events.amount_status = 'resolved'
                   AND (
                     COALESCE(events.amount_attempt_count, 0) < ?
                     OR events.amount_last_error_class IN ('runtime_budget', 'budget_exhausted')
                   )
                 )
               )
           AND COALESCE(queue.status, 'pending') IN ('pending', 'retry')
           AND COALESCE(queue.available_at, 0) <= unixepoch()
           AND events.id NOT IN (SELECT value FROM json_each(?))
         ORDER BY
           COALESCE(queue.priority, 100) ASC,
           COALESCE(queue.attempt_count, 0) ASC,
           CASE WHEN events.amount_status IN ('recoverable_pending', 'provider_failed', 'ambiguous') THEN 0 ELSE 1 END ASC,
           events.timestamp DESC
         LIMIT ?`,
      )
      .bind(MAX_DERIVED_RECOVERY_ATTEMPTS, JSON.stringify([...seenIds]), Math.min(BACKFILL_BATCH_SIZE, maxRows - seenIds.size))
      .all<{
        id: string;
        chain_id: string;
        event_type: string;
        address: string;
        block_number: number;
        stablecoin: string;
        tx_hash: string;
        timestamp: number;
        config_key: string | null;
        contract_address: string | null;
        amount_attempt_count: number | null;
        amount_last_attempted_at: number | null;
        amount_last_error_class: string | null;
        amount_last_provider: string | null;
        amount_source: string;
        amount_native: number | null;
        amount_usd_at_event: number | null;
        amount_status: string;
        provenance_source: string | null;
        provenance_observed_at: number | null;
        queue_attempt_count: number;
      }>();

    if (!result.results?.length) break;

    const nonUsdAssetIds = new Set<string>();
    let earliestTimestamp = Number.POSITIVE_INFINITY;
    for (const row of result.results) {
      if (!isBlacklistStablecoin(row.stablecoin)) continue;
      const assetId = getBlacklistPriceAssetId(row.stablecoin);
      if (!assetId) continue;
      nonUsdAssetIds.add(assetId);
      if (typeof row.timestamp === "number" && Number.isFinite(row.timestamp) && row.timestamp < earliestTimestamp) {
        earliestTimestamp = row.timestamp;
      }
    }
    const pagePriceContext = nonUsdAssetIds.size > 0
      ? await loadEventTimePriceContextBatch(
          db,
          [...nonUsdAssetIds],
          undefined,
          Number.isFinite(earliestTimestamp) ? earliestTimestamp : undefined,
          undefined,
          { signal, windowWaitLimitMs: repairRunBudget.deadlineMs },
        )
      : undefined;

    const stmts: D1PreparedStatement[] = [];
    const outcomes: Array<"resolved" | "retry" | "unrecoverable"> = [];

    const processedBeforePage = processedRepairRows;
    for (const row of result.results) {
      throwIfAborted(signal);
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      if (blacklistRuntimeBudgetReached(repairRunBudget)) {
        runtimeBudgetHit = blacklistRuntimeBudgetReached(runBudget);
        repairWindowExhausted = !runtimeBudgetHit;
        break;
      }
      if (blacklistSubrequestBudgetReached(repairRunBudget)) break;

      const attemptAt = Math.floor(Date.now() / 1000);
      const legacyReview = row.amount_status === "permanently_unavailable"
        && row.amount_last_error_class === "event_time_unproven";
      const legacyRetryExhausted = legacyReview && row.queue_attempt_count + 1 >= MAX_LEGACY_EVM_REVIEW_ATTEMPTS;
      const symbol = row.stablecoin as ContractEventConfig["stablecoin"];
      const config = row.config_key
        ? getBlacklistConfigByKey(row.config_key)
        : row.contract_address
          ? getBlacklistConfigByContract(row.chain_id, row.contract_address)
          : (() => {
              const matches = getBlacklistConfigsForSymbolAndChain(symbol, row.chain_id);
              return matches.length === 1 ? matches[0] : undefined;
            })();
      if (!config) {
        const wasLegacyDerived = row.amount_source === "derived";
        const derivedRetryExhausted =
          wasLegacyDerived &&
          row.amount_last_error_class !== "runtime_budget" &&
          row.amount_last_error_class !== "budget_exhausted" &&
          (row.amount_attempt_count ?? 0) + 1 >= MAX_DERIVED_RECOVERY_ATTEMPTS;
        stmts.push(
          buildAttemptUpdate(
            row,
            attemptAt,
            legacyReview ? "event_time_unproven" : row.contract_address == null && row.config_key == null ? "config_missing" : "ambiguous_config",
            "none",
            derivedRetryExhausted ? "permanently_unavailable" : undefined,
          ),
        );
        stmts.push(
          buildBlacklistAmountRepairQueueUpdate(db, {
            eventId: row.id,
            outcome: derivedRetryExhausted || legacyRetryExhausted ? "unrecoverable" : "retry",
            attemptedAt: attemptAt,
            priorAttempts: row.queue_attempt_count ?? 0,
            errorClass: row.contract_address == null && row.config_key == null ? "config_missing" : "ambiguous_config",
            requireChangedEvent: true,
          }),
        );
        outcomes.push(derivedRetryExhausted || legacyRetryExhausted ? "unrecoverable" : "retry");
        continue;
      }


      // Destroy receipts share the reserve with freeze/release proofs.
      if (config.chain.evmChainId != null && blacklistSubrequestBudgetReached(repairRunBudget)) {
        stopPaging = true;
        break;
      }

      let amount: number | null = null;
      let amountSource: EvmAmountRecoveryResult["amountSource"] = "unavailable";
      let amountStatus: BlacklistAmountStatus = "provider_failed";
      let lastErrorClass: BlacklistRecoveryErrorClass | null = "provider_null";
      let lastProvider: BlacklistRecoveryProvider = "none";

      // Tron rows remain unresolved because no historical balance provider is available.
      if (config.chain.evmChainId != null) {
        const recovered = await recoverEvmEventAmount({
          row,
          config,
          etherscanApiKey,
          drpcApiKey: options.drpcApiKey,
          chainRpcs: options.chainRpcs,
          etherscanLimiter,
          runBudget: repairRunBudget,
          signal,
        });
        amount = recovered.amount;
        amountSource = recovered.amountSource;
        lastErrorClass = recovered.lastErrorClass;
        lastProvider = recovered.lastProvider;
      }

      if (lastErrorClass === "runtime_budget" || (amount == null && repairRunBudget.deadlineMs < runBudget.deadlineMs
        && blacklistRuntimeBudgetReached(repairRunBudget))) {
        runtimeBudgetHit = repairRunBudget.deadlineMs === runBudget.deadlineMs || blacklistRuntimeBudgetReached(runBudget);
        repairWindowExhausted = !runtimeBudgetHit;
        break;
      }
      if (lastErrorClass === "budget_exhausted") {
        stopPaging = true;
        break;
      }

      amountStatus = recoveryAmountStatus(amount, row.event_type, lastErrorClass);
      if (amount != null) {
        const eventPrice = typeof row.timestamp === "number" && Number.isFinite(row.timestamp)
          ? resolveBlacklistEventTimePrice(config.stablecoin, row.timestamp, pagePriceContext)
          : null;
        const persistence = buildRecoveredBlacklistAmountPersistence(db, {
          eventId: row.id,
          eventType: row.event_type,
          config,
          amount,
          amountUsd: computeBlacklistAmountUsdAtEvent(config.stablecoin, amount, eventPrice),
          amountSource,
          amountStatus: "resolved",
          attemptedAt: attemptAt,
          lastErrorClass,
          lastProvider,
        }, { selectedState: row });
        const { targetStatus } = persistence;
        stmts.push(persistence.statement);
        stmts.push(
          buildBlacklistAmountRepairQueueUpdate(db, {
            eventId: row.id,
            outcome: targetStatus === "permanently_unavailable" ? "unrecoverable" : "resolved",
            attemptedAt: attemptAt,
            priorAttempts: row.queue_attempt_count ?? 0,
            errorClass: lastErrorClass,
            requireChangedEvent: true,
          }),
        );
        outcomes.push(targetStatus === "permanently_unavailable" ? "unrecoverable" : "resolved");
      } else {
        const wasLegacyDerived = row.amount_source === "derived";
        const derivedRetryExhausted =
          wasLegacyDerived &&
          row.amount_last_error_class !== "runtime_budget" &&
          row.amount_last_error_class !== "budget_exhausted" &&
          (row.amount_attempt_count ?? 0) + 1 >= MAX_DERIVED_RECOVERY_ATTEMPTS;
        const unrecoverable = derivedRetryExhausted || legacyRetryExhausted || amountStatus === "permanently_unavailable";
        if (legacyReview) {
          stmts.push(buildAttemptUpdate(row, attemptAt,
            amountStatus === "permanently_unavailable" ? lastErrorClass : "event_time_unproven", lastProvider));
        } else if (wasLegacyDerived) {
          stmts.push(
            buildAttemptUpdate(
              row,
              attemptAt,
              lastErrorClass,
              lastProvider,
              unrecoverable ? "permanently_unavailable" : undefined,
            ),
          );
        } else {
          stmts.push(buildAttemptUpdate(row, attemptAt, lastErrorClass, lastProvider, amountStatus));
        }
        stmts.push(
          buildBlacklistAmountRepairQueueUpdate(db, {
            eventId: row.id,
            outcome: unrecoverable ? "unrecoverable" : "retry",
            attemptedAt: attemptAt,
            priorAttempts: row.queue_attempt_count ?? 0,
            errorClass: lastErrorClass,
            requireChangedEvent: true,
          }),
        );
        outcomes.push(unrecoverable ? "unrecoverable" : "retry");
      }
    }

    // Keep each event CAS and its changes()-guarded queue transition together.
    for (let offset = 0; offset < stmts.length; offset += BACKFILL_BATCH_SIZE) {
      const results = await executeAtomicBatch(db, stmts.slice(offset, offset + BACKFILL_BATCH_SIZE), {
        signal, returnResults: true,
      });
      for (let index = 0; index < results.length; index += 2) {
        if (Number(results[index]?.meta?.changes ?? 0) === 0) continue;
        processedRepairRows++;
        const outcome = outcomes[(offset + index) / 2];
        if (outcome === "resolved") resolvedRepairRows++;
        else if (outcome === "unrecoverable") unrecoverableRepairRows++;
        else retriedRepairRows++;
      }
    }
    if (runtimeBudgetHit || repairWindowExhausted || processedRepairRows === processedBeforePage) break;
  }
  if (processedRepairRows > 0) {
    logWorkerEventArgs("lib", "info", `[sync-blacklist] Backfilled amounts for ${processedRepairRows} events`);
  }

  return {
    runtimeBudgetReached: runtimeBudgetHit,
    ...(repairWindowExhausted ? { repairWindowExhausted: true } : {}),
    attempted: processedRepairRows,
    resolved: resolvedRepairRows,
    retried: retriedRepairRows,
    unrecoverable: unrecoverableRepairRows,
  };
}

