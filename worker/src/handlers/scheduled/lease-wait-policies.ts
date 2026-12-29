import type { CronScheduleKey } from "@shared/lib/cron-jobs";
import { resolveLiveReserveSyncBudgetConfig } from "../../lib/live-reserves/sync-budget-config";
import type { CronLeaseOptions } from "../../lib/cron-lease-primitives";
import type { CronProgressReporter } from "../../lib/cron-logger";
import type { SlotDeadline } from "../../lib/cron-timeouts";
import {
  RESERVE_PRODUCER_FINALIZATION_MARGIN_MS,
  RESERVE_PRODUCER_WAIT_MAX_MS,
} from "../../lib/reserve-producer-priority";

/** Bounded lease wait for non-status cron-sentinel modes (see the scheduled job lease options). */
const CRON_SENTINEL_LEASE_WAIT_MAX_MS = 25_000;
const CRON_SENTINEL_LEASE_POLL_MS = 2_500;

type WaitPolicy = (context: {
  scheduleKey: CronScheduleKey;
  producerKind: string;
  recovery: boolean;
  deadline: SlotDeadline;
  effectiveTimeoutMs: number;
  leaseOwner: string;
  slotMeta: Record<string, unknown>;
  reportProgress: CronProgressReporter;
}) => CronLeaseOptions["acquisitionWait"];

export const JOB_LEASE_WAIT_POLICIES: ReadonlyMap<string, WaitPolicy> = new Map<string, WaitPolicy>([
  ["cron-sentinel", ({ scheduleKey, deadline, leaseOwner, slotMeta, reportProgress }) => {
    // Only once-per-slot modes wait for the shared lease. Status can skip immediately.
    if (scheduleKey === "statusSelfCheckOffset") return;
    return {
      deadlineMs: Math.min(Date.now() + CRON_SENTINEL_LEASE_WAIT_MAX_MS, deadline.latestAdmissionMs(0, 0)),
      pollIntervalMs: CRON_SENTINEL_LEASE_POLL_MS,
      onWait: (blockedBy, attempts) => reportProgress({
        stage: "waiting-for-sentinel-lease", message: "Waiting for the running cron sentinel to settle",
        leaseOwner, metadata: { ...slotMeta, blockedBy, leaseAcquisitionAttempts: attempts },
      }),
    };
  }],
  ["sync-live-reserves", ({ scheduleKey, producerKind, recovery, deadline, effectiveTimeoutMs, leaseOwner, slotMeta, reportProgress }) => {
    if (scheduleKey !== "fourHourlyReserveSync" || producerKind !== "scheduled-job" || recovery) return;
    const nowMs = Date.now();
    const reservationMs = resolveLiveReserveSyncBudgetConfig().runBudgetMs + RESERVE_PRODUCER_FINALIZATION_MARGIN_MS;
    return {
      deadlineMs: Math.min(nowMs + RESERVE_PRODUCER_WAIT_MAX_MS,
        nowMs + effectiveTimeoutMs - reservationMs, deadline.latestAdmissionMs(0, reservationMs)),
      onWait: (blockedBy, attempts) => reportProgress({
        stage: "waiting-for-reserve-lease", message: "Waiting for the existing reserve writer to settle",
        leaseOwner, metadata: { ...slotMeta, blockedBy, leaseAcquisitionAttempts: attempts },
      }),
    };
  }],
]);
