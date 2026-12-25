import { z } from "zod";
import { FreshnessAssessmentSchema, FreshnessStatusSchema } from "@pharos/contracts/api-meta";
import { PsiConditionBandSchema } from "./stability";

const nullableUsd = z.number().finite().nonnegative().nullable();
export const HomepageCohortSchema = z.object({
  ts: z.number().finite(),
  usdt: nullableUsd,
  usdc: nullableUsd,
  sky: nullableUsd,
  others: nullableUsd,
  nonUsd: nullableUsd,
  total: nullableUsd,
});

/** Every verdict names its served generation, assessment and effective budgets. */
const HomepageLaneAssessmentSchema = FreshnessAssessmentSchema.extend({
  source: z.string(),
  reason: z.string().nullable(),
  warning: z.string().nullable(),
});
export const HomepageLaneMetaSchema = z.union([
  HomepageLaneAssessmentSchema.extend({
    updatedAt: z.number().finite().nonnegative(),
    ageSeconds: z.number().finite().nonnegative(),
    status: FreshnessStatusSchema,
  }),
  HomepageLaneAssessmentSchema.extend({
    updatedAt: z.null(),
    ageSeconds: z.null(),
    status: z.enum(["stale", "unknown"]),
    reason: z.string(),
  }),
]).refine((meta) => meta.status === "fresh" || !!meta.reason, "Non-fresh lanes require a reason");

export const HomepageHistorySchema = z.object({
  rows: z.array(HomepageCohortSchema),
  sources: z.object({
    total: HomepageLaneMetaSchema,
    usdt: HomepageLaneMetaSchema,
    usdc: HomepageLaneMetaSchema,
    usds: HomepageLaneMetaSchema,
    dai: HomepageLaneMetaSchema,
  }),
});

export const HomepageHeroSnapshotSchema = z.object({
  asOfISO: z.string().nullable(),
  totalUsd: nullableUsd,
  nonUsdUsd: nullableUsd,
  nonUsdShare: z.number().finite().nonnegative().nullable(),
  supplyUnavailableCount: z.number().int().nonnegative(),
  supplyObservedCount: z.number().int().nonnegative(),
  supplyExpectedCount: z.number().int().nonnegative(),
  supplyMissingCount: z.number().int().nonnegative(),
  /**
   * Observed members whose amount excludes unavailable chains / whose chain coverage was not recorded. Both
   * are counted within `supplyObservedCount`. Only the partial count qualifies completeness; unrecorded
   * coverage (legacy rows, or an absent count in old payloads) keeps the observed-count verdict.
   */
  supplyPartialCount: z.number().int().nonnegative().optional(),
  supplyCoverageUnknownCount: z.number().int().nonnegative().optional(),
  cohort: HomepageCohortSchema,
  history: HomepageHistorySchema.optional(),
});

export const HomepagePulseSchema = z.object({
  observedAtSec: z.number().int().nonnegative().optional(),
  nextExpiryAtMs: z.number().int().nonnegative().nullable().optional(),
  activeDepegs: z.object({
    activeCount: z.number().int().nonnegative(),
    hasLongRunning: z.boolean(),
    recentCount: z.number().int().nonnegative().nullable(),
    hasOpenIncidents: z.boolean(),
    observedAtSec: z.number().int().nonnegative().optional(),
    horizonExpiryAtMs: z.number().int().nonnegative().nullable().optional(),
    lead: z.object({
      symbol: z.string(),
      pegCurrency: z.string(),
      bps: z.number().finite().nullable(),
      referenceNote: z.string().nullable(),
      evidence: z.enum(["outside", "inside", "unconfirmed"]),
      isLongRunning: z.boolean(),
      referenceExpiryAtMs: z.number().int().nonnegative().nullable().optional(),
      evidenceExpiryAtMs: z.number().int().nonnegative().nullable().optional(),
    }).nullable(),
  }).nullable(),
  pegHealth: z.object({
    coinsAtPeg: z.number().int().nonnegative(),
    totalTracked: z.number().int().nonnegative(),
    medianDeviationBps: z.number().finite().nullable(),
    buckets: z.object({
      healthy: z.number().int().nonnegative(),
      mild: z.number().int().nonnegative(),
      moderate: z.number().int().nonnegative(),
      severe: z.number().int().nonnegative(),
    }),
    referenceExpiryAtMs: z.number().int().nonnegative().nullable().optional(),
  }).nullable(),
  mintBurn: z.object({
    data: z.object({
      band: z.string().nullable(),
      netFlow24hUsd: z.number().finite().nullable(),
      netFlow24hSubtotal: z.object({
        valueUsd: z.number().finite(),
        included: z.number().int().nonnegative(),
        total: z.number().int().positive(),
        coverageUnknown: z.boolean().optional(),
      }).nullable().optional(),
      has24hActivity: z.boolean().nullable(),
    }).nullable(),
    meta: HomepageLaneMetaSchema,
  }),
  supplyMoves: z.object({
    evaluated: z.boolean(),
    upCount: z.number().int().nonnegative(),
    downCount: z.number().int().nonnegative(),
    peak: z.object({
      symbol: z.string(),
      pctChange: z.number().finite(),
    }).nullable(),
  }).nullable(),
  freezable: z.object({
    freezableShare: z.number().finite().nonnegative().nullable(),
    coverage: z.enum(["complete", "partial", "unavailable"]),
    freezeCount24h: z.number().int().nonnegative().nullable(),
    blacklistMeta: HomepageLaneMetaSchema,
  }),
});

export const HomepageSnapshotSchema = z.object({
  market: z.object({
    data: HomepageHeroSnapshotSchema.omit({ history: true }).nullable(),
    meta: HomepageLaneMetaSchema,
  }),
  psi: z.object({
    data: z.object({ score: z.number().finite(), band: PsiConditionBandSchema, computedAt: z.number().finite().nonnegative() }).nullable(),
    meta: HomepageLaneMetaSchema,
  }),
  incidents: z.object({
    data: z.object({
      activeDepegCount: z.number().int().nonnegative(),
      recentActiveDepegCount: z.number().int().nonnegative().optional(),
      longRunningActiveDepegCount: z.number().int().nonnegative().optional(),
    }).nullable(),
    meta: HomepageLaneMetaSchema,
  }),
  pulse: HomepagePulseSchema.optional(),
}).refine(
  (snapshot) =>
    [snapshot.market, snapshot.psi, snapshot.incidents].every((lane) => lane.data !== null || !!lane.meta.reason)
    && (!snapshot.pulse || (
      (snapshot.pulse.mintBurn.data !== null || !!snapshot.pulse.mintBurn.meta.reason)
      && (snapshot.pulse.freezable.freezeCount24h !== null || !!snapshot.pulse.freezable.blacklistMeta.reason)
    )),
  "Unavailable lanes require a reason",
);

export type HomepageHeroSnapshot = z.output<typeof HomepageHeroSnapshotSchema>;
export type HomepageHeroCohort = z.output<typeof HomepageCohortSchema>;
export type HomepageLaneMeta = z.output<typeof HomepageLaneMetaSchema>;
export type HomepageHistory = z.output<typeof HomepageHistorySchema>;
export type HomepagePulse = z.output<typeof HomepagePulseSchema>;
export type HomepageSnapshot = z.output<typeof HomepageSnapshotSchema>;
