import { STATUS_OPERATOR_ALERT_PENDING_MAX_SEC } from "@shared/lib/status-thresholds";
import type { OperatorAlertHealth } from "@shared/types/status/public-health";
import { z } from "zod";
import { getCache, getCaches, setCache } from "../db-cache";
import { assessFreshnessTimestamp } from "../api-freshness-age";
import { parseJsonObjectWithSchema } from "../json-parse";

/**
 * Receipts prove the operator-alert channel itself still evaluates and
 * delivers. They are written by each sender on every run, so an external
 * monitor can distinguish "no alert was due" from "alerts are stuck".
 */
export const OPERATOR_ALERT_RECEIPT_KEYS = {
  freshness: "operator-alert:receipt:freshness:v1",
  digest: "operator-alert:receipt:digest:v1",
  turnover: "operator-alert:receipt:turnover:v1",
  telegramDelivery: "operator-alert:receipt:telegramDelivery:v1",
} as const;

/**
 * Daily-cadence operator alert receipts. Enforced whenever present with a 26h
 * freshness ceiling so deploying before the next 03:00 UTC daily slot never
 * trips `cron-liveness.yml` on missing-receipt bootstrap.
 */
const OPERATOR_ALERT_DAILY_RECEIPT_KEYS = {
  supplyReconciliation: "operator-alert:receipt:supplyReconciliation:v1",
} as const;

export type OperatorAlertProducer =
  | keyof typeof OPERATOR_ALERT_RECEIPT_KEYS
  | keyof typeof OPERATOR_ALERT_DAILY_RECEIPT_KEYS;

const ALL_RECEIPT_KEYS: Record<OperatorAlertProducer, string> = {
  ...OPERATOR_ALERT_RECEIPT_KEYS,
  ...OPERATOR_ALERT_DAILY_RECEIPT_KEYS,
};

const PRODUCER_MAX_RECEIPT_AGE_SEC: Record<OperatorAlertProducer, number> = {
  freshness: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC,
  digest: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC,
  turnover: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC,
  telegramDelivery: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC,
  supplyReconciliation: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC + 2 * 3600,
};

export interface OperatorAlertReceipt {
  version: 1;
  producer: OperatorAlertProducer;
  operatorConfigured: boolean;
  pendingSince: number | null;
  lastDeliveredAt: number | null;
  reason: string | null;
  updatedAt: number;
}

const OperatorAlertReceiptSchema = z.object({
  version: z.literal(1),
  producer: z.string(),
  operatorConfigured: z.boolean(),
  pendingSince: z.number().nullish(),
  lastDeliveredAt: z.number().nullish(),
  reason: z.string().nullish(),
  updatedAt: z.number().positive(),
});

function parseReceipt(value: string | undefined, producer: OperatorAlertProducer): OperatorAlertReceipt | null {
  const parsed = parseJsonObjectWithSchema(value, OperatorAlertReceiptSchema);
  if (!parsed || parsed.producer !== producer) return null;
  return {
    version: 1,
    producer,
    operatorConfigured: parsed.operatorConfigured,
    pendingSince: parsed.pendingSince ?? null,
    lastDeliveredAt: parsed.lastDeliveredAt ?? null,
    reason: parsed.reason ?? null,
    updatedAt: parsed.updatedAt,
  };
}

export async function recordOperatorAlertReceipt(
  db: D1Database,
  producer: OperatorAlertProducer,
  params: {
    nowSec: number;
    operatorConfigured: boolean;
    pending: boolean;
    delivered: boolean;
    reason: string | null;
  },
  signal?: AbortSignal,
): Promise<OperatorAlertReceipt> {
  const key = ALL_RECEIPT_KEYS[producer];
  const previous = parseReceipt((await getCache(db, key, signal))?.value, producer);
  const receipt: OperatorAlertReceipt = {
    version: 1,
    producer,
    operatorConfigured: params.operatorConfigured,
    pendingSince: params.pending ? previous?.pendingSince ?? params.nowSec : null,
    lastDeliveredAt: params.delivered ? params.nowSec : previous?.lastDeliveredAt ?? null,
    reason: params.reason,
    updatedAt: params.nowSec,
  };
  await setCache(db, key, JSON.stringify(receipt), signal);
  return receipt;
}

function unavailableHealth(unavailableReason: string): OperatorAlertHealth {
  return {
    status: "unavailable",
    operatorConfigured: null,
    lastDeliveredAt: null,
    pendingSince: null,
    pendingAgeSec: null,
    maxPendingSec: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC,
    pendingProducers: [],
    reason: null,
    unavailableReason,
  };
}

export async function loadOperatorAlertHealth(
  db: D1Database,
  now: number,
): Promise<OperatorAlertHealth> {
  try {
    const rows = await getCaches(db, Object.values(ALL_RECEIPT_KEYS));
    const receipts: OperatorAlertReceipt[] = [];
    const missing: string[] = [];
    const invalid: string[] = [];
    for (const [producer, key] of Object.entries(OPERATOR_ALERT_RECEIPT_KEYS) as Array<[OperatorAlertProducer, string]>) {
      const row = rows.get(key);
      if (!row) {
        missing.push(producer);
        continue;
      }
      const receipt = parseReceipt(row.value, producer);
      if (!receipt) invalid.push(producer);
      else receipts.push(receipt);
    }
    for (const [producer, key] of Object.entries(OPERATOR_ALERT_DAILY_RECEIPT_KEYS) as Array<[OperatorAlertProducer, string]>) {
      const row = rows.get(key);
      if (!row) continue;
      const receipt = parseReceipt(row.value, producer);
      if (!receipt) invalid.push(producer);
      else receipts.push(receipt);
    }
    // Absence of a receipt is unknown evidence, never proof that the channel works.
    if (invalid.length > 0) return unavailableHealth(`operator-alert-receipt-invalid:${invalid.join(",")}`);
    if (missing.length > 0) return unavailableHealth(`operator-alert-receipt-missing:${missing.join(",")}`);

    const skewedReceipts: string[] = [];
    const skewedPending: string[] = [];
    const stoppedProducers: string[] = [];
    for (const receipt of receipts) {
      const updatedAssessment = assessFreshnessTimestamp(now, receipt.updatedAt);
      if (updatedAssessment.reason != null) {
        skewedReceipts.push(receipt.producer);
      } else if (updatedAssessment.ageSeconds > PRODUCER_MAX_RECEIPT_AGE_SEC[receipt.producer]) {
        stoppedProducers.push(receipt.producer);
      }
      if (receipt.pendingSince != null && assessFreshnessTimestamp(now, receipt.pendingSince).reason != null) {
        skewedPending.push(receipt.producer);
      }
    }
    if (skewedReceipts.length > 0) {
      return unavailableHealth(`operator-alert-receipt-future-timestamp:${skewedReceipts.sort().join(",")}`);
    }
    if (skewedPending.length > 0) {
      return unavailableHealth(`operator-alert-pending-future-timestamp:${skewedPending.sort().join(",")}`);
    }

    const pending = receipts.filter((receipt) => receipt.pendingSince != null);
    const pendingSince = pending.length > 0
      ? Math.min(...pending.map((receipt) => receipt.pendingSince as number))
      : null;
    const delivered = receipts.flatMap((receipt) => receipt.lastDeliveredAt == null ? [] : [receipt.lastDeliveredAt]);
    const lastDeliveredAt = delivered.length > 0 ? Math.max(...delivered) : null;
    const pendingAgeSec = assessFreshnessTimestamp(now, pendingSince).ageSeconds;
    const operatorConfigured = receipts.every((receipt) => receipt.operatorConfigured);
    stoppedProducers.sort();
    const reason = !operatorConfigured
      ? "operator-alert-credentials-missing"
      : pendingAgeSec != null && pendingAgeSec > STATUS_OPERATOR_ALERT_PENDING_MAX_SEC
        ? "operator-alert-delivery-pending"
        : stoppedProducers.length > 0
          ? `operator-alert-receipt-stale:${stoppedProducers.join(",")}`
          : null;
    return {
      status: reason ? "stale" : "healthy",
      operatorConfigured,
      lastDeliveredAt,
      pendingSince,
      pendingAgeSec,
      maxPendingSec: STATUS_OPERATOR_ALERT_PENDING_MAX_SEC,
      pendingProducers: pending.map((receipt) => receipt.producer).sort(),
      reason,
      unavailableReason: null,
    };
  } catch {
    return unavailableHealth("operator-alert-receipt-read-failed");
  }
}
