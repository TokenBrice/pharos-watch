import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { createLazySchema } from "@shared/lib/schema-like";
import type { DependencyGraphResponse } from "@shared/types/dependency-graph";
import type { DdrResponse } from "@shared/types/depeg-resolver";
import type { DdrrResponse } from "@shared/types/depeg-resolver-review";
import type { PegSummaryResponse } from "@shared/types/peg";
import type { ReportCardsV9CurrentResponse, SafetyGradesResponse } from "@shared/types/report-cards-v9";
import type { ReportCardsV9DetailResponse, ReportCardsV9TableResponse } from "@shared/types/report-cards-v9-projections";
import type { SafetyScoreHistoryV2Response } from "@shared/types/safety-score-history";
import type { StressSignalDetailResponse, StressSignalsAllResponse } from "@shared/types/stress";
import { defineApiQuery, defineParameterizedApiQuery } from "@/lib/api-query-contract";
import { CRON_15MIN, CRON_SAFETY_GRADE_HISTORY } from "@/lib/cron-intervals";

const REPORT_CARDS_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.reportCards.producerIntervalSec * 1000;
const STRESS_SIGNALS_PRODUCER_INTERVAL_MS = DATA_SURFACE_DESCRIPTORS.stressSignals.producerIntervalSec * 1000;

export const SAFETY_API_QUERY_DESCRIPTORS = {
  pegSummary: defineApiQuery(
    {
      queryKey: ["peg-summary"] as const,
      path: API_PATHS.pegSummary(),
      producerIntervalMs: CRON_15MIN,
    },
    "meta",
    createLazySchema<PegSummaryResponse>(async () => (await import("@shared/types/peg")).PegSummaryResponseSchema),
  ),
  pegSummaryCoin: defineParameterizedApiQuery(
    "meta",
    createLazySchema<PegSummaryResponse>(async () => (await import("@shared/types/peg")).PegSummaryResponseSchema),
    (stablecoinId: string) => ({
      queryKey: ["peg-summary", stablecoinId] as const,
      path: API_PATHS.pegSummary(stablecoinId),
      producerIntervalMs: CRON_15MIN,
    }),
  ),
  reportCardsV9: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.reportCards.queryKey,
      path: `${DATA_SURFACE_DESCRIPTORS.reportCards.apiPath}?freshness=operands`,
      producerIntervalMs: REPORT_CARDS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<ReportCardsV9CurrentResponse>(
      async () => (await import("@shared/types/report-cards-v9")).ReportCardsV9BrowserResponseSchema,
    ),
  ),
  // Lazy schemas preserve the report family client chunk boundary.
  reportCardsV9Table: defineApiQuery(
    {
      queryKey: ["report-cards", "v9", "table", 1] as const,
      path: API_PATHS.reportCardsV9Table(),
      producerIntervalMs: REPORT_CARDS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<ReportCardsV9TableResponse>(
      async () => (await import("@shared/types/report-cards-v9-projections")).ReportCardsV9TableResponseSchema,
    ),
  ),
  reportCardsV9Detail: defineParameterizedApiQuery(
    "meta",
    createLazySchema<ReportCardsV9DetailResponse>(
      async () => (await import("@shared/types/report-cards-v9-projections")).ReportCardsV9DetailResponseSchema,
    ),
    (stablecoinId: string) => ({
      queryKey: ["report-cards", "v9", "detail", 1, stablecoinId] as const,
      path: `${API_PATHS.reportCardsV9Detail(stablecoinId)}&freshness=operands&payout=assets`,
      producerIntervalMs: REPORT_CARDS_PRODUCER_INTERVAL_MS,
    }),
  ),
  // Free no-key grade projection of the same V9 publication; `/api/` reads it
  // only when a visitor checks a donor wallet.
  safetyGrades: defineApiQuery(
    {
      queryKey: ["safety-grades"] as const,
      path: API_PATHS.safetyGrades(),
      producerIntervalMs: REPORT_CARDS_PRODUCER_INTERVAL_MS,
    },
    "plain",
    createLazySchema<SafetyGradesResponse>(
      async () => (await import("@shared/types/report-cards-v9")).SafetyGradesResponseSchema,
    ),
  ),
  // Lazy validators keep the report-card schema family out of the eager client bundle.
  dependencyGraph: defineApiQuery(
    {
      queryKey: ["dependency-graph", "v2"] as const,
      path: API_PATHS.dependencyGraph(),
      producerIntervalMs: REPORT_CARDS_PRODUCER_INTERVAL_MS,
    },
    "plain",
    createLazySchema<DependencyGraphResponse>(
      async () => (await import("@shared/types/dependency-graph")).DependencyGraphResponseSchema,
    ),
  ),
  depegResolver: defineApiQuery(
    {
      queryKey: ["depeg-resolver"] as const,
      path: API_PATHS.depegResolver(),
      producerIntervalMs: CRON_INTERVALS["compute-depeg-resolver"] * 1000,
    },
    "meta",
    createLazySchema<DdrResponse>(async () => (await import("@shared/types/depeg-resolver")).DdrResponseSchema),
  ),
  depegResolverReview: defineApiQuery(
    {
      queryKey: ["depeg-resolver-review"] as const,
      path: API_PATHS.depegResolverReview(),
      producerIntervalMs: CRON_INTERVALS["compute-depeg-resolver"] * 1000,
    },
    "meta",
    createLazySchema<DdrrResponse>(
      async () => (await import("@shared/types/depeg-resolver-review")).DdrrResponseSchema,
    ),
  ),
  safetyScoreHistoryV2: defineParameterizedApiQuery(
    "meta",
    createLazySchema<SafetyScoreHistoryV2Response>(
      async () => (await import("@shared/types/safety-score-history")).SafetyScoreHistoryV2ResponseSchema,
    ),
    (stablecoinId: string, days: number = 3650) => ({
      queryKey: ["safety-score-history-v2", stablecoinId, days] as const,
      path: API_PATHS.safetyScoreHistoryV2(stablecoinId, days),
      producerIntervalMs: CRON_SAFETY_GRADE_HISTORY,
    }),
  ),
  stressSignals: defineApiQuery(
    {
      queryKey: DATA_SURFACE_DESCRIPTORS.stressSignals.queryKey,
      path: DATA_SURFACE_DESCRIPTORS.stressSignals.apiPath,
      producerIntervalMs: STRESS_SIGNALS_PRODUCER_INTERVAL_MS,
    },
    "meta",
    createLazySchema<StressSignalsAllResponse>(
      async () => (await import("@shared/types/stress")).StressSignalsAllResponseSchema,
    ),
  ),
  stressSignalDetail: defineParameterizedApiQuery(
    "meta",
    createLazySchema<StressSignalDetailResponse>(
      async () => (await import("@shared/types/stress")).StressSignalDetailResponseSchema,
    ),
    (stablecoinId: string, days: number = 30) => ({
      queryKey: ["stress-signals", stablecoinId, days] as const,
      path: API_PATHS.stressSignals(stablecoinId, days),
      producerIntervalMs: STRESS_SIGNALS_PRODUCER_INTERVAL_MS,
    }),
  ),
} as const;
