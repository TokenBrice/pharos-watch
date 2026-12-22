import { z } from "zod";
import type { StatusHealthValue } from "./core";
import { ActivePriceCoverageHealthSchema, StablecoinPublicationHealthSchema, StatusHealthValueSchema, StatusTransitionSchema } from "./core";
import { CacheStatusSchema } from "./schema-primitives";
import { FreshnessStatusSchema } from "@pharos/contracts/api-meta";
import { V9PublicationHealthSchema } from "../report-cards-v9";
import {
  RESERVE_ALERT_SOURCE_STATE_VALUES,
  SAFETY_ALERT_SOURCE_STATE_VALUES,
  TelegramPendingDeliveryBacklogSchema,
} from "./telegram";

const SafetyAlertFieldsNullableSchemaShape = {
  safetyAlertSourceState: z.enum(SAFETY_ALERT_SOURCE_STATE_VALUES).nullable(),
  safetyAlertSourceAgeSeconds: z.number().nullable(),
  safetyAlertsSuppressed: z.boolean().nullable(),
  safetyAlertSourceGeneration: z.string().nullable(),
} as const;

const ReserveAlertFieldsNullableSchemaShape = {
  reserveAlertSourceState: z.enum(RESERVE_ALERT_SOURCE_STATE_VALUES).nullable().optional(),
  reserveAlertSourceAgeSeconds: z.number().nullable().optional(),
  reserveAlertsSuppressed: z.boolean().nullable().optional(),
  reserveAlertSourceGeneration: z.string().nullable().optional(),
} as const;

export const PUBLIC_STATUS_HISTORY_WINDOWS = ["24h", "7d", "30d"] as const;

export type PublicStatusHistoryWindow = (typeof PUBLIC_STATUS_HISTORY_WINDOWS)[number];

/**
 * Public status components: the reader-facing projection of the public health
 * inputs (`shared/lib/public-status-components.ts` owns the mapping). The
 * component vocabulary and state ladder live here once; labels and colours
 * live in `shared/lib/classification/operational-status.ts`.
 */
export const PUBLIC_STATUS_COMPONENT_IDS = [
  "website-api",
  "stablecoin-data",
  "charts",
  "risk-signals",
  "safety-scores",
  "liquidity",
  "yield",
  "mint-burn",
  "blacklist",
  "data-refresh",
] as const;
export type PublicStatusComponentId = (typeof PUBLIC_STATUS_COMPONENT_IDS)[number];

/** Ordered by severity: delayed is inside its grace budget, outage is past it or unservable. */
export const PUBLIC_COMPONENT_STATES = ["operational", "delayed", "degraded", "outage"] as const;
export type PublicComponentState = (typeof PUBLIC_COMPONENT_STATES)[number];

export const PUBLIC_HEADLINE_STATES = ["operational", "delayed", "degraded", "partial-outage", "major-outage"] as const;
export type PublicHeadlineState = (typeof PUBLIC_HEADLINE_STATES)[number];

/** Age budgets for a freshness-graded component, named so the verdict carries its basis (R3). */
export const PublicComponentBudgetSchema = z.object({
  delayedAfterSec: z.number().positive(),
  degradedAfterSec: z.number().positive(),
  outageAfterSec: z.number().positive(),
});
export type PublicComponentBudget = z.output<typeof PublicComponentBudgetSchema>;

/**
 * Evidence for this component could not be read (ADR-42). A failed read
 * neither colours nor clears the state shown. `expired` is true once
 * `confirmedAt` is unknown or older than the status freshness bound: the state
 * is then "not confirmed", never re-graded.
 */
export const PublicComponentHeldSchema = z.object({
  /** First evaluation of the current hold. */
  since: z.number(),
  /**
   * Last run that read every evidence section of the component; null when
   * unknown. A worsening proven by the readable sections can be published
   * after it, so it is not when the shown state was confirmed.
   */
  confirmedAt: z.number().nullable(),
  /** The unreadable evidence sections (`PUBLIC_EVIDENCE_SECTIONS` ids). */
  sections: z.array(z.string().max(64)).max(32),
  expired: z.boolean(),
});
export type PublicComponentHeld = z.output<typeof PublicComponentHeldSchema>;

export const PublicStatusComponentSchema = z.object({
  id: z.enum(PUBLIC_STATUS_COMPONENT_IDS),
  state: z.enum(PUBLIC_COMPONENT_STATES),
  /** One plain sentence on what readers see; empty only when operational. */
  summary: z.string(),
  /** Machine-readable reasons behind a non-operational state (R4); empty when operational. */
  reasons: z.array(z.string()),
  /** Age of the freshest-graded input in seconds; null when not age-graded or unreadable. */
  ageSeconds: z.number().nonnegative().nullable(),
  budget: PublicComponentBudgetSchema.nullable(),
  /** When this state began, from the persisted public projection; null when unknown. */
  since: z.number().nullable(),
  /** Additive: present only while evidence for this component cannot be read. */
  held: PublicComponentHeldSchema.optional(),
});
export type PublicStatusComponent = z.output<typeof PublicStatusComponentSchema>;

export const PublicStatusHeadlineSchema = z.object({
  state: z.enum(PUBLIC_HEADLINE_STATES),
  title: z.string(),
  /** Non-operational component ids, worst first. */
  affected: z.array(z.enum(PUBLIC_STATUS_COMPONENT_IDS)),
});
export type PublicStatusHeadline = z.output<typeof PublicStatusHeadlineSchema>;

export const PublicStatusTransitionComponentSchema = z.object({
  id: z.enum(PUBLIC_STATUS_COMPONENT_IDS),
  state: z.enum(PUBLIC_COMPONENT_STATES),
  reasons: z.array(z.string()),
});
export type PublicStatusTransitionComponent = z.output<typeof PublicStatusTransitionComponentSchema>;

export const PublicStatusTransitionSchema = z
  .object({
    id: z.number(),
    from: StatusHealthValueSchema.nullable(),
    to: StatusHealthValueSchema,
    transitionType: z.enum(StatusTransitionSchema.shape.transitionType.options),
    reason: z.string(),
    at: z.number(),
    /**
     * `public` rows are persisted public-projection changes; `legacy` rows are
     * operator state-machine transitions filtered to public-impact causes,
     * served only for the period before the first public row.
     */
    source: z.enum(["public", "legacy"]).optional(),
    /** Public rows only: the headline after this change. */
    headline: PublicStatusHeadlineSchema.optional(),
    /** Public rows only: every non-operational component after this change. */
    components: z.array(PublicStatusTransitionComponentSchema).optional(),
  })
  .passthrough();
export type PublicStatusTransition = z.output<typeof PublicStatusTransitionSchema>;

export const PublicStatusHistoryBoundarySchema = z.object({
  /** Observation clock of the latest admitted public row at or before the requested window. */
  at: z.number().finite().nonnegative(),
  /** Complete non-operational set at that observation; monitoring starts still gate absent ids. */
  components: z.array(PublicStatusTransitionComponentSchema),
});
export type PublicStatusHistoryBoundary = z.output<typeof PublicStatusHistoryBoundarySchema>;

export const PublicStatusHistoryResponseSchema = z
  .object({
    timestamp: z.number(),
    currentStatus: StatusHealthValueSchema,
    lastChangedAt: z.number().nullable(),
    transitions: z.array(PublicStatusTransitionSchema),
    /** Earliest persisted public-projection row; legacy rows cover only time before it. */
    publicHistoryStartedAt: z.number().nullable().optional(),
    /** First actual observation per component; absent entries have no known history. */
    componentHistoryStartedAt: z.record(z.string(), z.number()).optional(),
    /** Null/absent when persisted boundary evidence or the intervening page is incomplete. */
    boundary: PublicStatusHistoryBoundarySchema.nullable().optional(),
    /** True when the window holds more rows than `limit` returned (R7). */
    hasMore: z.boolean().optional(),
  })
  .passthrough();
export type PublicStatusHistoryResponse = z.output<typeof PublicStatusHistoryResponseSchema>;

export const CircuitRecordSchema = z.object({
  state: z.enum(["closed", "half-open", "open"]),
  consecutiveFailures: z.number(),
  lastFailureAt: z.number().nullable(),
  lastSuccessAt: z.number().nullable(),
  openedAt: z.number().nullable(),
});
export type CircuitRecord = z.infer<typeof CircuitRecordSchema>;

const TelegramHealthSummarySchema = z.object({
  totalChats: z.number(),
  pendingDeliveries: z.number().nullable(),
  pendingDeliveryLifecycleStatus: z.enum(["available", "unknown"]).optional(),
  pendingDeliveryBacklog: TelegramPendingDeliveryBacklogSchema.required({ claimable: true }).optional(),
  lastDispatchAt: z.number().nullable(),
  lastDispatchStatus: z.string().nullable(),
  ...SafetyAlertFieldsNullableSchemaShape,
  ...ReserveAlertFieldsNullableSchemaShape,
});
export type TelegramHealthSummary = z.output<typeof TelegramHealthSummarySchema>;

const MintBurnHealthQueryErrorsSchema = z.object({
  latestSuccessfulSyncAt: z.string().nullable(),
  rowCount: z.string().nullable(),
});

const SchedulerStateSchema = z.enum(["healthy", "degraded", "stale", "unavailable"]);

export const SchedulerLivenessSchema = z.object({
  status: SchedulerStateSchema,
  observedAt: z.number().finite(),
  /** Permanent context subject to clock validity; never renews either role's freshness. */
  lastAnyStartedAt: z.number().finite().nullable(),
  lastFiveMinuteStartedAt: z.number().finite().nullable(),
  ageSeconds: z.number().finite().nonnegative().nullable(),
  warningAfterSec: z.number().positive(),
  staleAfterSec: z.number().positive(),
  lanes: z.array(z.object({
    scheduleKey: z.string(),
    lastStartedAt: z.number().finite().nullable(),
  })),
  unavailableReason: z.string().nullable(),
  /** Additive: the slot-start query was rejected (an invalid clock that was read is not). */
  readFailed: z.literal(true).optional(),
  heavy: z.object({
    scheduleKey: z.string().nullable(),
    lastStartedAt: z.number().finite().nullable(),
    ageSeconds: z.number().finite().nonnegative().nullable(),
    warningAfterSec: z.number().positive(),
    staleAfterSec: z.number().positive(),
    status: SchedulerStateSchema,
    unavailableReason: z.string().nullable(),
    readFailed: z.literal(true).optional(),
  }),
  /**
   * Registry-derived expected-vs-observed starts for every slot plan whose 3x
   * cadence fits slot-start retention. Additive: older Workers omit it.
   */
  expectedLanes: z.array(z.object({
    scheduleKey: z.string(),
    lastStartedAt: z.number().finite().nullable(),
    ageSeconds: z.number().finite().nonnegative().nullable(),
    warningAfterSec: z.number().positive(),
    staleAfterSec: z.number().positive(),
    status: SchedulerStateSchema,
    unavailableReason: z.string().nullable(),
  })).optional(),
});
export type SchedulerLiveness = z.output<typeof SchedulerLivenessSchema>;

/**
 * Operator alert delivery receipt projected onto public health so an external
 * monitor can prove the Telegram operator channel still evaluates and delivers.
 */
export const OperatorAlertHealthSchema = z.object({
  status: z.enum(["healthy", "stale", "unavailable"]),
  operatorConfigured: z.boolean().nullable(),
  lastDeliveredAt: z.number().finite().nullable(),
  pendingSince: z.number().finite().nullable(),
  pendingAgeSec: z.number().finite().nonnegative().nullable(),
  maxPendingSec: z.number().positive(),
  pendingProducers: z.array(z.string()),
  reason: z.string().nullable(),
  unavailableReason: z.string().nullable(),
});
export type OperatorAlertHealth = z.output<typeof OperatorAlertHealthSchema>;

export const HealthResponseSchema = z.object({
  status: StatusHealthValueSchema,
  timestamp: z.number(),
  /** Original evidence assessment time; `timestamp` is the response/request clock. */
  assessedAt: z.number().finite().nonnegative().optional(),
  warnings: z.array(z.string()),
  caches: z.record(z.string(), CacheStatusSchema),
  blacklist: z.object({
    totalEvents: z.number().nullable(),
    missingAmounts: z.number().nullable(),
    recentMissingAmounts: z.number().nullable(),
    recentWindowSec: z.number().nullable(),
    missingRatio: z.number().nullable(),
    unavailableReason: z.enum(["db-unavailable", "blacklist-read-failed"]).nullable().optional(),
  }),
  mintBurn: z.object({
    totalEvents: z.number().nullable(),
    latestEventTs: z.number().nullable(),
    latestHourlyTs: z.number().nullable(),
    freshnessAgeSec: z.number().nullable(),
    majorStaleCount: z.number().nullable(),
    staleMajorSymbols: z.array(z.string()).nullable(),
    unavailableReason: z.enum(["db-unavailable", "mint-burn-read-failed", "mint-burn-output-read-failed"]).nullable().optional(),
    queryErrors: MintBurnHealthQueryErrorsSchema.optional(),
    sync: z.object({
      lastSuccessfulSyncAt: z.number().nullable(),
      freshnessStatus: FreshnessStatusSchema.nullable(),
      warning: z.string().nullable(),
      criticalLaneHealthy: z.boolean().nullable(),
    }),
  }),
  circuits: z.record(z.string(), CircuitRecordSchema).nullable(),
  circuitsUnavailableReason: z.enum(["db-unavailable", "circuits-read-failed"]).nullable().optional(),
  stablecoinPublication: StablecoinPublicationHealthSchema.optional(),
  activePriceCoverage: ActivePriceCoverageHealthSchema.optional(),
  safetyScorePublication: V9PublicationHealthSchema.nullable().optional(),
  safetyScorePublicationUnavailableReason: z.string().nullable().optional(),
  schedulerLiveness: SchedulerLivenessSchema.optional(),
  operatorAlerts: OperatorAlertHealthSchema.optional(),
  telegramSummary: TelegramHealthSummarySchema.nullable().optional(),
  /**
   * Reader-facing verdict. `status` stays the worst raw input (compatibility);
   * `headline` and `components` are the public projection the status page shows.
   */
  headline: PublicStatusHeadlineSchema.optional(),
  components: z.array(PublicStatusComponentSchema).optional(),
});
export type HealthResponse = z.output<typeof HealthResponseSchema>;

export interface EndpointProbeResult {
  path: string;
  status: number | null;
  latencyMs: number;
  error?: string;
  semanticStatus?: StatusHealthValue;
  semanticDetail?: string | null;
  semanticScope?: "health" | "status" | "freshness";
}
