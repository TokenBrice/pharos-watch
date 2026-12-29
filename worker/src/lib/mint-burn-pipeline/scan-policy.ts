import type { AlchemyLogEntry } from "../alchemy-logs";
import { recordLogDecodeFailure } from "../log-decode-quarantine";
import { logWorkerEventArgs } from "../structured-log";

export const DECODE_QUARANTINE_REASON = "amount-decode-retry-exhausted" as const;
const DECODE_RETRY_PREFIX = "mint-burn:decode-retry:";

export type MintBurnDecodeRetryDisposition = "decode-retry" | "decode-retry-exhausted" | "receipt-unavailable";

/** A durable, un-pruned receipt for one permanently undecodable log. */
export interface MintBurnDecodeQuarantineReceipt {
  configKey: string;
  blockNumber: number;
  blockTimestamp: number;
}

/** Both quiet and eventful scans share the same already-finalized ceiling. */
export function mintBurnSuccessfulScanFrontier(
  fromBlock: number,
  scanTo: number,
  chainHead: number,
): number {
  return Math.max(fromBlock - 1, Math.min(scanTo, chainHead));
}

function isReceiptTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Only an exhausted receipt that names its block hour may stand in for proof of that log. */
export function isDurableMintBurnDecodeReceipt(quarantine: { disposition?: string; blockTimestamp?: number | null }): boolean {
  return quarantine.disposition === "decode-retry-exhausted" && isReceiptTimestamp(quarantine.blockTimestamp);
}

export async function shouldQuarantineDecodeFailure(
  db: D1Database,
  configKey: string,
  log: AlchemyLogEntry,
  observation: number,
  blockTimestamp: number | null,
): Promise<{ quarantined: boolean; attempts: number; disposition: MintBurnDecodeRetryDisposition }> {
  const cacheKey = `${DECODE_RETRY_PREFIX}${configKey}:${log.blockNumber}:${log.transactionHash}:${log.logIndex}`;
  try {
    const blockNumber = parseInt(log.blockNumber, 16);
    return await recordLogDecodeFailure(db, cacheKey, log, observation, {
      updatedAt: observation,
      isDurable: isDurableMintBurnDecodeReceipt,
      reason: (quarantined) => quarantined ? DECODE_QUARANTINE_REASON : "amount-decode-retry",
      block: {
        blockNumber: Number.isSafeInteger(blockNumber) ? blockNumber : null,
        blockTimestamp: isReceiptTimestamp(blockTimestamp) ? blockTimestamp : null,
      },
    });
  } catch (error) {
    // A failed durable write is not permission to consume the malformed log.
    logWorkerEventArgs("handler", "warn", "[mint-burn] decode retry state unavailable:", error);
    return { quarantined: false, attempts: 0, disposition: "receipt-unavailable" };
  }
}

// Keep the prefix range indexed. A corrupt cache value must not hide other durable receipts.
export const MINT_BURN_RECEIPT_BOUNDS = [DECODE_RETRY_PREFIX, "mint-burn:decode-retry;"] as const;
export const MINT_BURN_DECODE_RECEIPTS_SQL = `
  SELECT substr(suffix, 1, instr(suffix, ':') - 1) AS configKey,
    json_extract(receipt, '$.blockNumber') AS blockNumber,
    json_extract(receipt, '$.blockTimestamp') AS blockTimestamp
  FROM (
    SELECT substr(key, ${DECODE_RETRY_PREFIX.length + 1}) AS suffix,
      CASE WHEN json_valid(value) THEN value END AS receipt
    FROM cache WHERE key >= ? AND key < ?
  )
  WHERE json_type(receipt, '$.quarantined') = 'true'
    AND json_extract(receipt, '$.disposition') = 'decode-retry-exhausted'
    AND json_type(receipt, '$.blockNumber') = 'integer' AND blockNumber BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    AND json_type(receipt, '$.blockTimestamp') = 'integer' AND blockTimestamp BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}`;

export async function loadMintBurnDecodeQuarantineReceipts(
  db: D1Database,
  configKeys: ReadonlySet<string>,
): Promise<MintBurnDecodeQuarantineReceipt[]> {
  if (configKeys.size === 0) return [];
  const rows = await db.prepare(`/* pharos:mint-burn-decode-quarantine-receipts */ ${MINT_BURN_DECODE_RECEIPTS_SQL}`)
    .bind(...MINT_BURN_RECEIPT_BOUNDS).all<MintBurnDecodeQuarantineReceipt>();
  return rows.results.filter((row) => configKeys.has(row.configKey));
}
