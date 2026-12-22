import { MINT_BURN_RECONCILIATION_POLICY as POLICY } from "@shared/lib/mint-burn-reconciliation-policy";
import { sha256Hex } from "@shared/lib/sha256";
import {
  MintBurnSupplyReconciliationReceiptSchema,
  type MintBurnSupplyReconciliationReceipt as Receipt,
  type MintBurnSupplyReconciliationLeg as Leg,
} from "@shared/types/status";
import { z } from "zod";
import { throwIfAborted, rethrowIfAborted } from "./abort";
import { getCache, setCache, setCacheIfAbsent } from "./db-cache";
import { decimalNumberFromBigInt } from "./bigint";
import { parseJsonObject } from "./json-parse";
import { fetchEvmBlockHeader, fetchEvmUint256AtBlock, resolveClosestBlockAtOrBeforeTimestamp,
  type EvmBlockSearchCache, type EvmRpcOptions } from "./evm-rpc";
import { getMintBurnConservationEligibility, getMintBurnConservationRuntimeEntry, getMintBurnRangeProofEligibility,
  mintBurnConservationFingerprint, PROVEN_FALSE_ZERO_REVIEW_REASON } from "./mint-burn-conservation";
import { mintBurnSupplyProofExplicitAcceptedSql } from "./mint-burn-supply-proofs";
import type { MintBurnContractConfig } from "./mint-burn-contracts";
import { mintBurnConfigKey } from "./mint-burn-contract-identity";
import { mintBurnScanCoverageAdmits, decodeMintBurnScanCoverage, prepareMintBurnScanCoverage,
  mintBurnScanFingerprint, type MintBurnScanSegment } from "./mint-burn-pipeline/scan-coverage";
import { resolveMintBurnEventPrice, type loadMintBurnPriceContextBatch } from "./mint-burn-pipeline/context";
import type { MintBurnRow } from "./mint-burn-pipeline/types";
import type { RpcEndpoint } from "./chain-registry";
import type { SubrequestBudget } from "./evm-logs";
import { MINT_BURN_EVENT_RETENTION_SEC } from "./mint-burn-retention-config";
import { TOTAL_SUPPLY_SELECTOR } from "./evm-selectors";

const STATE_KEY = "mint-burn:daily-reconciliation-state";
const DailyReconciliationStateSchema = z.object({
  firstDay: z.number().int(),
  cursor: z.number().int().nonnegative(),
  recheckDays: z.record(z.string(), z.number()).optional(),
});

const MAX_CONFIGS = 8;
const MAX_REQUESTS = 24;
const MAX_ROWS = 20_000;
const MAX_RECEIPT_BYTES = 64 * 1024;
const WINDOW_DAYS = [1, 7, 30, 90] as const;
type Classes = NonNullable<Receipt["classes"]>;
type ClassTotal = Classes["counted"];
type Checkpoint = NonNullable<Receipt["opening"]>;
type LedgerRow = Pick<MintBurnRow, "amount_raw" | "direction" | "flow_type" | "burn_type" | "burn_review_reason">;
type StoredRow = { config_key: string; day_ts: number; checked_at: number; status: Receipt["status"]; receipt_json: string };

function emptyTotal(): ClassTotal { return { mintRaw: "0", burnRaw: "0", eventCount: 0 }; }
function emptyClasses(): Classes {
  return { counted: emptyTotal(), review: emptyTotal(), bridge: emptyTotal(), atomic: emptyTotal(), protocol_internal: emptyTotal() };
}
function addTotal(target: ClassTotal, source: ClassTotal): void {
  target.mintRaw = (BigInt(target.mintRaw) + BigInt(source.mintRaw)).toString();
  target.burnRaw = (BigInt(target.burnRaw) + BigInt(source.burnRaw)).toString();
  target.eventCount += source.eventCount;
}
function net(total: ClassTotal): bigint { return BigInt(total.mintRaw) - BigInt(total.burnRaw); }
function materialReview(total: ClassTotal, closing: Checkpoint, decimals: number, priceUsd: number | null): boolean {
  const review = BigInt(total.mintRaw) > BigInt(total.burnRaw) ? BigInt(total.mintRaw) : BigInt(total.burnRaw);
  return review * 100n > BigInt(closing.supplyRaw) * BigInt(POLICY.supplyPercent)
    || (priceUsd != null && decimalNumberFromBigInt(review, decimals) * priceUsd > POLICY.valueUsd);
}
function fingerprint(config: MintBurnContractConfig): string {
  return sha256Hex(JSON.stringify(["daily-ledger-v1", mintBurnScanFingerprint(config), mintBurnConservationFingerprint(config)]));
}
export function unresolvedMintBurnReviewTotal(
  review: ClassTotal,
  reviewByReason: Record<string, ClassTotal> | null | undefined,
  falseZeroLaw: boolean,
): ClassTotal {
  if (!falseZeroLaw || !reviewByReason || !Object.prototype.hasOwnProperty.call(reviewByReason, PROVEN_FALSE_ZERO_REVIEW_REASON)) {
    return review;
  }
  const provenFalseZero = reviewByReason[PROVEN_FALSE_ZERO_REVIEW_REASON];
  if (BigInt(provenFalseZero.mintRaw) !== 0n || BigInt(provenFalseZero.burnRaw) > BigInt(review.burnRaw)) return review;
  return {
    mintRaw: review.mintRaw,
    burnRaw: (BigInt(review.burnRaw) - BigInt(provenFalseZero.burnRaw)).toString(),
    eventCount: Math.max(0, review.eventCount - provenFalseZero.eventCount),
  };
}
/**
 * Range-proof tokens can emit a zero-recipient Transfer that destroys nothing. Such a
 * transfer stays in the review class, so every complementary-proven false-zero burn MUST
 * be added back to the law term first (even when raw remainder is 0, which exposes a
 * contradictory supply drop), and any additional unproven review burns may explain a
 * remaining positive gap up to `review.burnRaw`; anything else is an unexplained residual.
 */
function allowsFalseZeroTransfers(config: MintBurnContractConfig): boolean {
  return getMintBurnRangeProofEligibility(config).supported;
}
function lawTerm(residual: bigint, review: ClassTotal, reviewByReason: Record<string, ClassTotal>, falseZeroLaw: boolean): { term: bigint; invalid: boolean } {
  const provenFalseZero = Object.prototype.hasOwnProperty.call(reviewByReason, PROVEN_FALSE_ZERO_REVIEW_REASON)
    ? reviewByReason[PROVEN_FALSE_ZERO_REVIEW_REASON] : null;
  if (!falseZeroLaw) return { term: 0n, invalid: provenFalseZero != null };
  if (provenFalseZero && (BigInt(provenFalseZero.mintRaw) !== 0n || BigInt(provenFalseZero.burnRaw) > BigInt(review.burnRaw))) {
    return { term: 0n, invalid: true };
  }
  const minFalseZero = provenFalseZero ? BigInt(provenFalseZero.burnRaw) : 0n;
  const maxFalseZero = BigInt(review.burnRaw);
  const term = residual >= minFalseZero && residual <= maxFalseZero ? residual : minFalseZero;
  return { term, invalid: false };
}
function lawReason(config: MintBurnContractConfig): string | null {
  if (allowsFalseZeroTransfers(config)) return null;
  const eligible = getMintBurnConservationEligibility(config);
  if (!eligible.supported) return eligible.reason ?? "unreviewed-contract-or-event-semantics";
  const entry = getMintBurnConservationRuntimeEntry(config)!;
  // The economic rows do not retain vault yield, DestroyedBlackFunds or multiplier replay.
  if (entry.eventSet !== "transfer" || entry.invariant !== "transfer-supply" || entry.requiresNotDeprecated
    || entry.conservationOnlyEvents?.length || entry.invariantParams) return "reviewed-law-term-unavailable";
  return null;
}
function baseReceipt(config: MintBurnContractConfig, day: number, now: number): Receipt {
  return { configKey: mintBurnConfigKey(config), configFingerprint: fingerprint(config), chainId: config.chain.chainId,
    stablecoinId: config.stablecoinId, address: config.contractAddress, decimals: config.decimals,
    law: getMintBurnConservationRuntimeEntry(config)?.invariant ?? "unreviewed", day, checkedAt: now,
    status: "unavailable", reason: "daily-receipt-missing", opening: null, closing: null,
    classes: null, reviewByReason: null, lawTermRaw: null, residualRaw: null, priceUsd: null };
}

/** Exact arithmetic; materiality never absorbs a nonzero native residual. */
export function reconcileMintBurnSupplyReceipt(base: Receipt, rows: readonly LedgerRow[], falseZeroLaw = false): Receipt {
  if (!base.opening || !base.closing) return { ...base, status: "unavailable", reason: "boundary-evidence-missing" };
  const classes = emptyClasses();
  const reviewByReason: Record<string, ClassTotal> = {};
  for (const row of rows) {
    if (row.amount_raw == null || !/^[0-9]+$/.test(row.amount_raw) || BigInt(row.amount_raw) <= 0n
      || (row.direction !== "mint" && row.direction !== "burn")) {
      return { ...base, status: "unavailable", reason: "raw-event-amount-unavailable" };
    }
    const key = row.flow_type === "atomic_roundtrip" ? "atomic" : row.flow_type === "bridge_transfer" ? "bridge"
      : row.flow_type === "protocol_internal" ? "protocol_internal" : row.flow_type !== "standard" ? null
      : row.burn_type === "review_required" || (row.direction === "burn" && row.burn_type == null) ? "review"
      : row.direction === "burn" && row.burn_type === "bridge_burn" ? "bridge"
      : row.direction === "mint" || row.burn_type === "effective_burn" ? "counted" : null;
    if (key == null) return { ...base, status: "unavailable", reason: "event-class-unavailable" };
    const total = { mintRaw: row.direction === "mint" ? row.amount_raw : "0",
      burnRaw: row.direction === "burn" ? row.amount_raw : "0", eventCount: 1 };
    addTotal(classes[key], total);
    if (key === "review") {
      const reason = row.burn_review_reason ?? "review-reason-unrecorded";
      const bucket = Object.prototype.hasOwnProperty.call(reviewByReason, reason) ? reviewByReason[reason] : emptyTotal();
      addTotal(bucket, total);
      Object.defineProperty(reviewByReason, reason, { value: bucket, enumerable: true, configurable: true });
    }
  }
  const raw = BigInt(base.closing.supplyRaw) - BigInt(base.opening.supplyRaw)
    - Object.values(classes).reduce((sum, total) => sum + net(total), 0n);
  const { term, invalid: invalidLawTerm } = lawTerm(raw, classes.review, reviewByReason, falseZeroLaw);
  const residual = raw - term;
  const unresolved = unresolvedMintBurnReviewTotal(classes.review, reviewByReason, falseZeroLaw);
  const material = materialReview(unresolved, base.closing, base.decimals, base.priceUsd);
  const status = invalidLawTerm || residual !== 0n ? "unexplained-residual" : material ? "review-suppression"
    : unresolved.eventCount > 0 && base.priceUsd == null ? "unavailable" : "ok";
  return { ...base, classes, reviewByReason, lawTermRaw: term.toString(), residualRaw: residual.toString(), status,
    reason: status === "ok" ? "exact-native-equality" : status === "unavailable" ? "review-materiality-price-unavailable" : status };
}

function admitStored(row: StoredRow, config: MintBurnContractConfig, now: number): Receipt | null {
  try {
    const parsed = MintBurnSupplyReconciliationReceiptSchema.safeParse(JSON.parse(row.receipt_json));
    if (!parsed.success) return null;
    const receipt = parsed.data;
    if (receipt.configKey !== row.config_key || receipt.day !== row.day_ts || receipt.checkedAt !== row.checked_at || receipt.status !== row.status
      || receipt.configKey !== mintBurnConfigKey(config) || receipt.configFingerprint !== fingerprint(config)
      || receipt.chainId !== config.chain.chainId || receipt.stablecoinId !== config.stablecoinId
      || receipt.address.toLowerCase() !== config.contractAddress.toLowerCase() || receipt.decimals !== config.decimals
      || receipt.day % POLICY.daySec !== 0 || receipt.day + POLICY.daySec > now || receipt.checkedAt > now
      || receipt.checkedAt < receipt.day + POLICY.daySec) return null;
    if (receipt.status === "unavailable" || receipt.status === "unsupported-law") return receipt;
    if (lawReason(config) || !receipt.opening || !receipt.closing || !receipt.classes || !receipt.reviewByReason
      || receipt.lawTermRaw == null || receipt.residualRaw == null
      || receipt.opening.timestamp >= receipt.day || receipt.closing.timestamp >= receipt.day + POLICY.daySec
      || receipt.opening.number >= receipt.closing.number) return null;
    const falseZeroLaw = allowsFalseZeroTransfers(config);
    const raw = BigInt(receipt.closing.supplyRaw) - BigInt(receipt.opening.supplyRaw)
      - Object.values(receipt.classes).reduce((sum, total) => sum + net(total), 0n);
    const { term, invalid: invalidLawTerm } = lawTerm(raw, receipt.classes.review, receipt.reviewByReason, falseZeroLaw);
    if (term.toString() !== receipt.lawTermRaw) return null;
    const residual = raw - term;
    const review = emptyTotal();
    for (const total of Object.values(receipt.reviewByReason)) addTotal(review, total);
    const unresolved = unresolvedMintBurnReviewTotal(receipt.classes.review, receipt.reviewByReason, falseZeroLaw);
    const expected = invalidLawTerm || residual !== 0n ? "unexplained-residual"
      : materialReview(unresolved, receipt.closing, receipt.decimals, receipt.priceUsd) ? "review-suppression"
      : unresolved.eventCount > 0 && receipt.priceUsd == null ? "unavailable" : "ok";
    if (residual.toString() !== receipt.residualRaw || receipt.status !== expected
      || JSON.stringify(review) !== JSON.stringify(receipt.classes.review)) return null;
    return receipt;
  } catch { return null; }
}

function supersedingReceiptJson(receipt: Receipt, priorJson: string): string {
  const prior = parseJsonObject(priorJson);
  const { supersededReceipts, ...previous } = prior ?? {};
  const history: unknown[] = Array.isArray(supersededReceipts) ? supersededReceipts : [];
  return JSON.stringify({ ...receipt, supersededReceipts: [...history, prior ? previous : priorJson] });
}

function checkpointMatches(left: Checkpoint, right: Checkpoint): boolean {
  return left.number === right.number && left.hash === right.hash && left.timestamp === right.timestamp && left.supplyRaw === right.supplyRaw;
}
function windowSummary(receipts: readonly Receipt[], end: number, days: typeof WINDOW_DAYS[number], falseZeroLaw: boolean): Leg["windows"][number] {
  const fromDay = end - days * POLICY.daySec;
  const base = { days, fromDay, toDay: end, status: "unavailable" as const, reason: "daily-window-incomplete" };
  const byDay = new Map(receipts.map((receipt) => [receipt.day, receipt]));
  const classes = emptyClasses();
  const reviewByReason: Record<string, ClassTotal> = {};
  let previous: Checkpoint | null = null;
  let closingReceipt: Receipt | null = null;
  let supplyDelta = 0n;
  let residual = 0n;
  let status: Receipt["status"] = "ok";
  for (let day = fromDay; day < end; day += POLICY.daySec) {
    const receipt = byDay.get(day);
    if (!receipt) return base;
    if (receipt.status === "unsupported-law") return { ...base, status: receipt.status, reason: receipt.reason };
    if (!receipt.opening || !receipt.closing || !receipt.classes || !receipt.reviewByReason || receipt.residualRaw == null
      || receipt.status === "unavailable") return { ...base, reason: receipt.reason };
    if (previous && !checkpointMatches(previous, receipt.opening)) return { ...base, reason: "daily-checkpoint-chain-broken" };
    previous = receipt.closing;
    closingReceipt = receipt;
    supplyDelta += BigInt(receipt.closing.supplyRaw) - BigInt(receipt.opening.supplyRaw);
    residual += BigInt(receipt.residualRaw);
    for (const key of Object.keys(classes) as Array<keyof Classes>) addTotal(classes[key], receipt.classes[key]);
    for (const [reason, total] of Object.entries(receipt.reviewByReason)) {
      const bucket = Object.prototype.hasOwnProperty.call(reviewByReason, reason) ? reviewByReason[reason] : emptyTotal();
      addTotal(bucket, total);
      Object.defineProperty(reviewByReason, reason, { value: bucket, enumerable: true, configurable: true });
    }
    if (receipt.status === "unexplained-residual" || (status === "ok" && receipt.status === "review-suppression")) status = receipt.status;
  }
  if (status === "ok" && previous && closingReceipt
    && materialReview(unresolvedMintBurnReviewTotal(classes.review, reviewByReason, falseZeroLaw),
      previous, closingReceipt.decimals, closingReceipt.priceUsd)) status = "review-suppression";
  return { ...base, status, reason: status === "ok" ? "exact-native-equality" : status,
    supplyDeltaRaw: supplyDelta.toString(), residualRaw: residual.toString(), classes, reviewByReason };
}

/** No RPC on status/sentinel reads. A missing day cannot inherit yesterday's pass. */
export async function readMintBurnSupplyReconciliation(db: D1Database, configs: readonly MintBurnContractConfig[], now: number): Promise<Map<string, Leg>> {
  const result = new Map<string, Leg>();
  if (!configs.length) return result;
  const end = Math.floor(now / POLICY.daySec) * POLICY.daySec;
  // Bound retained JSON in memory; the projection keeps only the latest day and window totals.
  for (let offset = 0; offset < configs.length; offset += 20) {
    const batch = configs.slice(offset, offset + 20);
    const rows = await db.prepare(`SELECT config_key, day_ts, checked_at, status,
      CASE WHEN json_valid(receipt_json) THEN json_remove(receipt_json, '$.supersededReceipts') ELSE receipt_json END AS receipt_json
      FROM mint_burn_supply_reconciliation
      WHERE config_key IN (SELECT value FROM json_each(?)) AND day_ts >= ? AND day_ts < ? ORDER BY day_ts`)
      .bind(JSON.stringify(batch.map(mintBurnConfigKey)), end - POLICY.retentionSec, end).all<StoredRow>();
    for (const config of batch) {
      const configKey = mintBurnConfigKey(config);
      const receipts = rows.results.filter((row) => row.config_key === configKey)
        .flatMap((row) => { const receipt = admitStored(row, config, now); return receipt ? [receipt] : []; });
      const latest = receipts.find((receipt) => receipt.day === end - POLICY.daySec);
      const windows = WINDOW_DAYS.map((days) => windowSummary(receipts, end, days, allowsFalseZeroTransfers(config)));
      const unsupported = lawReason(config);
      const { configFingerprint: _fingerprint, ...projected } = latest ?? baseReceipt(config, end - POLICY.daySec, now);
      result.set(configKey, { configKey, chainId: config.chain.chainId, address: config.contractAddress, decimals: config.decimals,
        latestDay: latest?.day ?? null, checkedAt: latest?.checkedAt ?? null,
        status: latest?.status ?? (unsupported ? "unsupported-law" : "unavailable"),
        reason: latest?.reason ?? unsupported ?? "daily-receipt-missing", ...(latest ? { latest: projected } : {}),
        windows,
        activeFindings: [...receipts.flatMap((receipt) => receipt.status === "unexplained-residual" || receipt.status === "review-suppression"
          ? [{ day: receipt.day, status: receipt.status, reason: receipt.reason, residualRaw: receipt.residualRaw ?? undefined }] : []),
          ...windows.flatMap((window) => window.days > 1 && window.status === "review-suppression"
            ? [{ day: end - POLICY.daySec, status: "review-suppression" as const,
              reason: `window-${window.days}d-review-suppression`, residualRaw: window.residualRaw }] : [])] });
    }
  }
  return result;
}

interface PassInput {
  db: D1Database;
  configs: readonly MintBurnContractConfig[];
  now: number;
  budget: SubrequestBudget;
  rpcEndpointsByChain: ReadonlyMap<string, readonly RpcEndpoint[]>;
  heads: ReadonlyMap<string, number>;
  priceContext: Awaited<ReturnType<typeof loadMintBurnPriceContextBatch>>;
  signal?: AbortSignal;
  deadlineMs: number;
}

async function boundary(input: PassInput, config: MintBurnContractConfig, day: number,
  caches: Map<string, EvmBlockSearchCache>, pins: Map<string, Omit<Checkpoint, "supplyRaw">>,
  options: EvmRpcOptions, previous?: Checkpoint, anchor?: Checkpoint): Promise<Checkpoint | null> {
  const chainId = config.chain.chainId;
  const pinKey = `${chainId}:${day}`;
  const header = pins.get(pinKey) ?? (previous ? await fetchEvmBlockHeader(chainId, previous.number, options) : null);
  if (previous && (!header || header.hash !== previous.hash || header.timestamp !== previous.timestamp)) return null;
  let number = header?.number ?? previous?.number;
  if (number == null) {
    let cache = caches.get(pinKey);
    if (!cache) {
      const rows = await input.db.prepare(`WITH headers AS (
        SELECT block_number, timestamp FROM block_timestamp_cache WHERE chain_id = ? AND block_number <= ?)
        SELECT block_number, timestamp FROM headers WHERE block_number IN (
          SELECT block_number FROM (SELECT block_number FROM headers WHERE timestamp < ? ORDER BY timestamp DESC LIMIT 1)
          UNION SELECT block_number FROM (SELECT block_number FROM headers WHERE timestamp >= ? ORDER BY timestamp LIMIT 1)
          UNION SELECT block_number FROM (SELECT block_number FROM headers ORDER BY block_number DESC LIMIT 1))`)
        .bind(chainId, input.heads.get(chainId) ?? 0, day, day).all<{ block_number: number; timestamp: number }>();
      cache = { latestBlockNumber: input.heads.get(chainId), blockTimestampByNumber: new Map(rows.results.map((row) => [row.block_number, row.timestamp])) };
      caches.set(pinKey, cache);
    }
    // The day's opening checkpoint is an exact, already-validated header. Seeding it
    // skips the walk back from the head that fast-block chains cannot afford.
    if (anchor && !cache.blockTimestampByNumber.has(anchor.number)) {
      cache.blockTimestampByNumber.set(anchor.number, anchor.timestamp);
    }
    const hasLowerBound = [...cache.blockTimestampByNumber.values()].some((ts) => ts < day);
    let calibrationBlock: EvmRpcOptions["calibrationBlock"];
    if (!hasLowerBound && cache.blockTimestampByNumber.size > 0) {
      let maxBlock = -1;
      let maxTs = 0;
      for (const [blockNum, ts] of cache.blockTimestampByNumber.entries()) {
        if (blockNum > maxBlock) {
          maxBlock = blockNum;
          maxTs = ts;
        }
      }
      if (maxBlock >= 0 && maxTs > 0) {
        calibrationBlock = { blockNumber: maxBlock, timestamp: maxTs };
      }
    }
    number = await resolveClosestBlockAtOrBeforeTimestamp(
      chainId,
      day - 1,
      cache,
      calibrationBlock ? { ...options, calibrationBlock } : options,
    ) ?? undefined;
    // Persist probes even on a capped search: the next opportunity continues its bracket.
    if (cache.blockTimestampByNumber.size) await input.db.batch([...cache.blockTimestampByNumber].map(([block, timestamp]) =>
      input.db.prepare(`INSERT OR IGNORE INTO block_timestamp_cache
        (chain_id, block_number, timestamp, updated_at) VALUES (?, ?, ?, ?)`).bind(chainId, block, timestamp, input.now)));
  }
  if (number == null) return null;
  const pin = header ?? await fetchEvmBlockHeader(chainId, number, options);
  const next = pins.has(pinKey) ? null : await fetchEvmBlockHeader(chainId, number + 1, options);
  if (!pin || pin.timestamp >= day || (!pins.has(pinKey)
    && (!next || next.timestamp < day || next.number > (input.heads.get(chainId) ?? -1)))) return null;
  pins.set(pinKey, pin);
  if (next) {
    await input.db.batch([pin, next].map((block) => input.db.prepare(`INSERT OR REPLACE INTO block_timestamp_cache
      (chain_id, block_number, timestamp, updated_at, block_hash) VALUES (?, ?, ?, ?, ?)`)
      .bind(chainId, block.number, block.timestamp, input.now, block.hash)));
  }
  if (previous) return previous;
  const supply = await fetchEvmUint256AtBlock(chainId, config.contractAddress, TOTAL_SUPPLY_SELECTOR, number,
    { ...options, stateBlockHash: pin.hash as `0x${string}` });
  const recheck = await fetchEvmBlockHeader(chainId, number, options);
  if (supply == null || !recheck || recheck.hash !== pin.hash || recheck.timestamp !== pin.timestamp) return null;
  return { ...pin, supplyRaw: supply.toString() };
}

/** Bounded serialized maintenance inside the existing producer's request/deadline budget. */
export async function runMintBurnSupplyReconciliation(input: PassInput): Promise<{ processed: number; requests: number; reason?: string }> {
  const { db, now, configs, signal } = input;
  throwIfAborted(signal);
  await setCacheIfAbsent(db, STATE_KEY, JSON.stringify({ firstDay: Math.ceil(now / POLICY.daySec) * POLICY.daySec, cursor: 0 }), now, signal);
  const parsedState = DailyReconciliationStateSchema.safeParse(
    JSON.parse((await getCache(db, STATE_KEY, signal))!.value) as unknown,
  );
  if (!parsedState.success || parsedState.data.firstDay % POLICY.daySec !== 0) {
    throw new Error("daily-reconciliation-state-invalid");
  }
  const state = parsedState.data;
  const lastDay = Math.floor(now / POLICY.daySec) * POLICY.daySec - POLICY.daySec;
  if (state.firstDay > lastDay || !configs.length) return { processed: 0, requests: 0 };
  const ordered = [...configs].sort((a, b) => mintBurnConfigKey(a).localeCompare(mintBurnConfigKey(b)));
  const floor = Math.max(state.firstDay, Math.ceil((now - MINT_BURN_EVENT_RETENTION_SEC) / POLICY.daySec) * POLICY.daySec);
  const recheckDays = Object.fromEntries(Object.entries(state.recheckDays ?? {})
    .filter(([, day]) => Number.isSafeInteger(day) && day >= floor && day <= lastDay));
  const caches = new Map<string, EvmBlockSearchCache>();
  const pins = new Map<string, Omit<Checkpoint, "supplyRaw">>();
  const initialRequests = input.budget.count;
  const deadlineMs = Math.min(input.deadlineMs, Date.now() + 45_000);
  let budgetExhausted = false;
  const hasRequestBudget = () =>
    input.budget.count < input.budget.limit &&
    input.budget.count - initialRequests < MAX_REQUESTS &&
    Date.now() < deadlineMs;
  const optionsFor = (config: MintBurnContractConfig): EvmRpcOptions => ({
    chainRpcs: new Map([[config.chain.chainId, { chainId: config.chain.chainId, chainName: config.chain.chainId, type: "evm",
      explorerUrl: config.chain.explorerUrl, endpoints: [...(input.rpcEndpointsByChain.get(config.chain.chainId) ?? [])] }]]),
    signal, deadlineMs, timeoutMs: 5_000, maxRetries: 0, observedHeadBlock: input.heads.get(config.chain.chainId),
    beforeRequest: () => {
      if (!hasRequestBudget()) {
        budgetExhausted = true;
        return false;
      }
      input.budget.count++;
      return true;
    },
  });
  let processed = 0;
  let visited = 0;
  let reason: string | undefined;
  for (; visited < Math.min(MAX_CONFIGS, ordered.length); visited++) {
    throwIfAborted(signal);
    if (!hasRequestBudget()) break;
    const config = ordered[(state.cursor + visited) % ordered.length]!;
    const key = mintBurnConfigKey(config);
    const stored = await db.prepare(`SELECT config_key, day_ts, checked_at, status, receipt_json FROM mint_burn_supply_reconciliation
      WHERE config_key = ? AND day_ts >= ? AND day_ts <= ? ORDER BY day_ts`)
      .bind(key, Math.max(state.firstDay, floor - POLICY.daySec), lastDay).all<StoredRow>();
    const storedByDay = new Map(stored.results.map((row) => [row.day_ts, row]));
    const receipts = new Map(stored.results.flatMap((row) => { const r = admitStored(row, config, now); return r ? [[r.day, r] as const] : []; }));
    // Missing days take priority; rotate retries and rechecks so neither can starve the other.
    let day: number | undefined;
    for (let candidate = floor; candidate <= lastDay; candidate += POLICY.daySec) {
      if (!storedByDay.has(candidate)) { day = candidate; break; }
    }
    const unsupported = lawReason(config);
    const siblings = configs.filter((c) => c.stablecoinId === config.stablecoinId && c.chain.chainId === config.chain.chainId);
    const priorRecheckDay = recheckDays[key];
    const restoreRecheckDay = () => {
      if (priorRecheckDay === undefined) delete recheckDays[key];
      else recheckDays[key] = priorRecheckDay;
    };
    if (day == null) {
      const canRecheckSettled = !unsupported && siblings.length === 1;
      const candidates = stored.results.filter((row) => row.day_ts >= floor
        && (row.status === "unavailable" ? row.checked_at < now - 6 * 3600 : canRecheckSettled));
      const lastRecheck = priorRecheckDay ?? floor - POLICY.daySec;
      day = (candidates.find((row) => row.day_ts > lastRecheck) ?? candidates[0])?.day_ts;
      if (day != null) recheckDays[key] = day;
    }
    if (day == null) continue;
    const priorRow = storedByDay.get(day);
    if (priorRow && priorRow.checked_at > now) continue;
    const settled = priorRow != null && priorRow.status !== "unavailable";
    let receipt = baseReceipt(config, day, now);
    let ledgerSnapshot: string | null = null;
    let coverageSnapshot: string | null = null;
    if (unsupported) receipt = { ...receipt, status: "unsupported-law", reason: unsupported };
    else if (siblings.length > 1) receipt.reason = "contract-attribution-unavailable";
    else {
      try {
        // Both queries share one D1 transaction snapshot; no partial/paged event population.
        const effectiveReviewReasonSql = `CASE WHEN burn_review_reason = 'range-proven-false-zero-transfer'
          AND NOT ${mintBurnSupplyProofExplicitAcceptedSql("mint_burn_events")}
          THEN 'unproven-supply-destruction' ELSE burn_review_reason END`;
        const [coverage, events] = await db.batch([
          prepareMintBurnScanCoverage(db, [config], day, day + POLICY.daySec),
          db.prepare(`SELECT amount_raw, direction, flow_type, burn_type, ${effectiveReviewReasonSql} AS burn_review_reason FROM mint_burn_events
            WHERE stablecoin_id = ? AND chain_id = ? AND timestamp >= ? AND timestamp < ? ORDER BY id LIMIT ?`)
            .bind(config.stablecoinId, config.chain.chainId, day, day + POLICY.daySec, MAX_ROWS + 1),
        ]);
        const segments = decodeMintBurnScanCoverage(coverage as D1Result<MintBurnScanSegment>);
        if (!mintBurnScanCoverageAdmits([config], segments, day, day + POLICY.daySec)) {
          receipt.reason = "scan-coverage-incomplete-or-dirty";
        } else if (events.results.length > MAX_ROWS) receipt.reason = "daily-event-row-budget";
        else {
          const rows = events.results as LedgerRow[];
          const falseZeroLaw = allowsFalseZeroTransfers(config);
          const current = settled ? receipts.get(day) : undefined;
          if (current?.opening && current.closing
            && JSON.stringify(reconcileMintBurnSupplyReceipt(current, rows, falseZeroLaw)) === JSON.stringify(current)) continue;
          coverageSnapshot = JSON.stringify(segments.get(key));
          const options = optionsFor(config);
          const prior = receipts.get(day - POLICY.daySec);
          const previous = prior && prior.status !== "unavailable" && prior.status !== "unsupported-law" ? prior.closing ?? undefined : undefined;
          receipt.opening = await boundary(input, config, day, caches, pins, options, previous);
          if (!receipt.opening && (budgetExhausted || signal?.aborted)) {
            restoreRecheckDay();
            break;
          }
          receipt.closing = await boundary(input, config, day + POLICY.daySec, caches, pins, options, undefined,
            receipt.opening ?? undefined);
          if ((!receipt.opening || !receipt.closing) && (budgetExhausted || signal?.aborted)) {
            restoreRecheckDay();
            break;
          }
          receipt.priceUsd = current?.priceUsd ?? resolveMintBurnEventPrice(config.stablecoinId, now, input.priceContext)?.price ?? null;
          receipt = reconcileMintBurnSupplyReceipt(receipt, rows, falseZeroLaw);
          ledgerSnapshot = JSON.stringify(rows.map((row) =>
            [row.amount_raw, row.direction, row.flow_type, row.burn_type, row.burn_review_reason]));
        }
      } catch (error) {
        rethrowIfAborted(error, signal);
        if (budgetExhausted) {
          restoreRecheckDay();
          break;
        }
        receipt = { ...baseReceipt(config, day, now), reason: "daily-reconciliation-read-failed" };
      }
    }
    throwIfAborted(signal);
    const unavailable = receipt.status === "unavailable" || receipt.status === "unsupported-law";
    if (settled && unavailable) continue;
    const json = settled ? supersedingReceiptJson(receipt, priorRow.receipt_json) : JSON.stringify(receipt);
    if (settled && !admitStored({ ...priorRow, status: receipt.status, checked_at: now, receipt_json: json }, config, now)) continue;
    if (settled && new TextEncoder().encode(json).byteLength > MAX_RECEIPT_BYTES) {
      reason = "daily-reconciliation-supersession-budget";
      continue;
    }
    // Preserve prior evidence in the same write that installs its fenced replacement.
    const write = await db.prepare(`INSERT INTO mint_burn_supply_reconciliation (config_key, day_ts, status, checked_at, receipt_json)
      SELECT ?, ?, ?, ?, ? WHERE
      ((NOT EXISTS (SELECT 1 FROM mint_burn_dirty_hours
        WHERE stablecoin_id = ? AND chain_id = ? AND hour_ts >= ? AND hour_ts < ?)
        AND (SELECT COALESCE(MIN(EXISTS (SELECT 1 FROM mint_burn_scan_coverage AS c
          WHERE c.config_key = ? AND c.config_fingerprint = ? AND c.chain_id = ?
            AND c.finality_tag = 'finalized' AND c.finalized_block >= c.to_block AND c.accepted_at >= c.to_timestamp
            AND c.from_block = json_extract(proof.value, '$.from_block')
            AND c.to_block = json_extract(proof.value, '$.to_block')
            AND c.from_timestamp = json_extract(proof.value, '$.from_timestamp')
            AND c.to_timestamp = json_extract(proof.value, '$.to_timestamp')
        )), 0) FROM json_each(?) AS proof) = 1
        AND (SELECT json_group_array(json_array(amount_raw, direction, flow_type, burn_type, burn_review_reason))
          FROM (SELECT amount_raw, direction, flow_type, burn_type,
            CASE WHEN burn_review_reason = 'range-proven-false-zero-transfer'
              AND NOT ${mintBurnSupplyProofExplicitAcceptedSql("mint_burn_events")}
              THEN 'unproven-supply-destruction' ELSE burn_review_reason END AS burn_review_reason
            FROM mint_burn_events
            WHERE stablecoin_id = ? AND chain_id = ? AND timestamp >= ? AND timestamp < ? ORDER BY id LIMIT ?)) = ?)
      OR ? = 1)
      AND (SELECT receipt_json FROM mint_burn_supply_reconciliation WHERE config_key = ? AND day_ts = ?) IS ?
      ON CONFLICT(config_key, day_ts) DO UPDATE SET
      status = excluded.status, checked_at = excluded.checked_at, receipt_json = excluded.receipt_json`)
      .bind(key, day, receipt.status, now, json, config.stablecoinId,
        config.chain.chainId, day, day + POLICY.daySec, key, mintBurnScanFingerprint(config), config.chain.chainId, coverageSnapshot,
        config.stablecoinId, config.chain.chainId,
        day, day + POLICY.daySec, MAX_ROWS + 1, ledgerSnapshot, Number(unavailable),
        key, day, priorRow?.receipt_json ?? null).run();
    processed += write.meta.changes ?? 0;
  }
  await setCache(db, STATE_KEY, JSON.stringify({ firstDay: state.firstDay, cursor: (state.cursor + visited) % ordered.length, recheckDays }), signal);
  return { processed, requests: input.budget.count - initialRequests, ...(reason ? { reason } : {}) };
}
