import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEventArgs } from "../lib/structured-log";
import { formatIsoDate } from "@shared/lib/format";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import type { CronProgressReporter, CronResult } from "../lib/cron-logger";
import { createCronResult, createNeutralSkippedCronResult } from "../lib/cron-result";
import { SCHEDULED_EVENT_WALL_CLOCK_LIMIT_MS } from "../lib/cron-timeouts";
import type { TelegramCreds } from "../telegram/delivery/telegram";
import type { TwitterCreds } from "../lib/twitter";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { parseJsonObject } from "../lib/json-parse";
import {
  buildDigestQualityAssessment,
  type DigestCredentialDiagnostics,
  finalizeDigestCronResult,
  reportDigestCircuitOpen,
  reportDigestGenerationComplete,
  reportDigestLlmAttempt,
  reportDigestMissingApiKey,
  reportDigestRefusal,
} from "./digest/platform";
import { requestDigestCopy, resolveDigestLlmConfig } from "./digest/llm-request";
import { reportCronProgress } from "../lib/cron-progress";
import { DIGEST_META_TYPE_SQL, NON_BLOCKED_DIGEST_SQL_FILTER, NON_INTERNAL_DIGEST_SQL_FILTER, NON_WEEKLY_DIGEST_SQL_FILTER } from "../lib/digest-sql-filters";
import { isWatchdogCriticalDigestDegradedSource } from "./digest/editorial/digest-input-quality";
import { buildRecentDigestMeta } from "./digest/editorial/runtime-helpers";
import { buildWeeklyInputData } from "./weekly-recap/input-data";
import { collectWeeklyBlacklistPeriods } from "./weekly-recap/blacklist";
import { WEEKLY_SYSTEM_PROMPT, buildWeeklyLeadRequirements, buildWeeklyPrompt } from "./weekly-recap/prompt";
import type { DailyDigestSourceRow } from "./weekly-recap/types";
import type { DigestSafetyContext } from "@shared/types/digest";
import {
  loadDigestSafetyContext,
} from "../lib/digest-safety-context";
import { resolveDigestSafetyMap } from "../lib/digest-safety-map";
import {
  buildWeeklyTelegramPublication,
  buildDigestTwitterPublication,
  recoverDigestEdition,
  publishDigestEdition,
  readStoredDigest,
} from "./digest/publish";
import { WEEKLY_RECAP_LLM_CONFIG, type DigestLlmConfig } from "./digest/llm-config";
import { resolveDigestStyleGateMode } from "../lib/digest-style-gate";
import { resolveDigestLlmProfile } from "../lib/digest-llm-profile";
import { weeklyTwitterMarkerKey } from "../lib/twitter-digest-ledger";

export async function generateWeeklyRecap(
  db: D1Database,
  anthropicApiKey: string | null,
  twitterCreds: TwitterCreds | null = null,
  telegramCreds: TelegramCreds | null = null,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  scheduledAtSec = Math.floor(Date.now() / 1000),
  credentialDiagnostics: DigestCredentialDiagnostics = {},
  llmConfig: DigestLlmConfig = WEEKLY_RECAP_LLM_CONFIG,
): Promise<CronResult> {
  const resolvedLlmConfig = resolveDigestLlmConfig(WEEKLY_RECAP_LLM_CONFIG, llmConfig);
  await reportCronProgress(reportProgress, {
    stage: "preflight",
    message: "Checking weekly recap prerequisites",
    providerFamily: "digest",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      countTotals: {
        configuredDeliveryChannels: Number(Boolean(twitterCreds)) + Number(Boolean(telegramCreds)),
      },
    },
  });
  if (!anthropicApiKey) {
    return reportDigestMissingApiKey(reportProgress, "weekly recap");
  }

  // Calendar identity belongs to the scheduled slot, not delayed execution.
  const scheduledDate = new Date(scheduledAtSec * 1000);
  if (scheduledDate.getUTCDay() !== 1) {
    await reportCronProgress(reportProgress, {
      stage: "skipped",
      message: "Skipping weekly recap outside Monday UTC",
      providerFamily: "digest",
      itemsDone: 0,
      itemsTotal: 1,
      metadata: {
        skipped: "not-monday",
        utcDay: scheduledDate.getUTCDay(),
      },
    });
    return createNeutralSkippedCronResult("not-monday", {
      skipped: "not-monday",
      utcDay: scheduledDate.getUTCDay(),
    });
  }

  const digestDate = formatIsoDate(scheduledAtSec);
  const editionDayStart = bucketUnixSecondsToUtcDay(scheduledAtSec);
  // A manual generation before the primary slot cannot observe the full period.
  const eventCutoff = editionDayStart + CRON_SCHEDULE_CADENCES.daily0810Utc.offsetSec;
  if (scheduledAtSec < eventCutoff) {
    return createNeutralSkippedCronResult("weekly-event-cutoff-not-reached", { eventCutoff });
  }

  // A non-blocked edition with retryable channel state remains eligible for
  // duplicate-safe delivery recovery.
  const existing = await readStoredDigest(db, "weekly", editionDayStart);
  if (existing) {
    const recovered = await recoverDigestEdition({
      db, kind: "weekly", row: existing, twitterCreds, telegramCreds, credentialDiagnostics, signal, reportProgress,
    });
    if (recovered.alreadyDelivered) {
      return createNeutralSkippedCronResult("weekly-recap-exists", {
        skipped: "weekly-recap-exists", existingGeneratedAt: existing.generated_at,
      });
    }
    const { channels, degradedReasons, deliveryComplete, tweetStatus, telegramStatus } = recovered;
    return createCronResult({
      itemCount: 0,
      ...(degradedReasons.length || !deliveryComplete ? { status: "degraded" as const } : {}),
      metadata: {
        reason: degradedReasons[0] ?? (deliveryComplete ? "delivery-completed" : "delivery-not-completed"),
        summary: `weekly: existing recap delivery retry, tweet: ${tweetStatus}, telegram: ${telegramStatus}`,
        channels, degradedReasons,
      },
    });
  }

  const recentWeeklyRows = await db
    .prepare(
      `SELECT digest_title, digest_text, digest_meta, digest_extended
       FROM daily_digest
       WHERE ${DIGEST_META_TYPE_SQL} = 'weekly'
         AND (${NON_INTERNAL_DIGEST_SQL_FILTER})
         AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
       ORDER BY generated_at DESC LIMIT 4`,
    )
    .all<{ digest_title: string | null; digest_text: string; digest_meta: string | null; digest_extended: string | null }>();
  const recentWeeklyMeta = buildRecentDigestMeta(recentWeeklyRows.results ?? []).map((entry) => ({
    meta: entry.meta as Record<string, unknown> | null,
    title: entry.title,
    rawText: entry.rawText,
    extended: entry.extended,
  }));

  await reportCronProgress(reportProgress, {
    stage: "input-collection",
    message: "Collecting weekly recap source digests",
    providerFamily: "pharos-d1",
    itemsDone: 0,
    itemsTotal: 15,
    metadata: {
      countTotals: {
        recentWeeklyMeta: recentWeeklyMeta.length,
      },
    },
  });
  // Two seven-day UTC edition windows, bounded by the scheduled slot.
  const weekBoundary = editionDayStart - 6 * DAY_SECONDS;
  const cutoff = weekBoundary - 7 * DAY_SECONDS;
  const dailyRows = await db
    .prepare(
      `WITH latest_daily AS (
         SELECT generated_at, digest_title, digest_text, input_data,
                ROW_NUMBER() OVER (
                  PARTITION BY strftime('%Y-%m-%d', generated_at, 'unixepoch')
                  ORDER BY generated_at DESC
                ) AS row_rank
         FROM daily_digest
         WHERE generated_at >= ? AND generated_at <= ? AND (${NON_WEEKLY_DIGEST_SQL_FILTER}) AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
       )
       SELECT generated_at, digest_title, digest_text, input_data
       FROM latest_daily
       WHERE row_rank = 1
       ORDER BY generated_at ASC
       LIMIT 14`,
    )
    .bind(cutoff, scheduledAtSec)
    .all<DailyDigestSourceRow>();

  const allRows = dailyRows.results ?? [];
  const currentRows = allRows.filter((r) => r.generated_at >= weekBoundary);
  const priorRows = allRows.filter((r) => r.generated_at >= cutoff && r.generated_at < weekBoundary);
  await reportCronProgress(reportProgress, {
    stage: "input-collected",
    message: "Collected weekly recap source digests",
    providerFamily: "pharos-d1",
    itemsDone: allRows.length,
    itemsTotal: 15,
    metadata: {
      countTotals: {
        totalDailyRows: allRows.length,
        currentWeekRows: currentRows.length,
        priorWeekRows: priorRows.length,
        recentWeeklyMeta: recentWeeklyMeta.length,
      },
      cursor: {
        weekBoundary,
      },
    },
  });

  // The recovery poll excludes neutral skips from its generation budget.
  const missingMonday = !currentRows.some((row) => row.generated_at >= editionDayStart);
  const resumeAt = eventCutoff + SCHEDULED_EVENT_WALL_CLOCK_LIMIT_MS / 1_000;
  if (missingMonday && scheduledAtSec < resumeAt) {
    return createNeutralSkippedCronResult("weekly-daily-edition-pending", { digestDate, resumeAt });
  }

  if (currentRows.length < 5) {
    await reportCronProgress(reportProgress, {
      stage: "skipped",
      message: "Skipping weekly recap because current-week coverage is incomplete",
      providerFamily: "pharos-d1",
      itemsDone: currentRows.length,
      itemsTotal: 5,
      metadata: {
        skipped: "insufficient-current-week-digests",
        countTotals: {
          currentWeekRows: currentRows.length,
          requiredCurrentWeekRows: 5,
        },
      },
    });
    return createNeutralSkippedCronResult("insufficient-current-week-digests", {
      currentWeekRows: currentRows.length,
      requiredCurrentWeekRows: 5,
    });
  }

  let safetyContext: DigestSafetyContext;
  try {
    safetyContext = await loadDigestSafetyContext(db, signal);
  } catch (error) {
    logWorkerEventArgs("handler", "error", JSON.stringify({
      scope: "weekly-recap",
      message: "Failed to resolve active Safety Score source",
      error: toErrorMessage(error),
    }));
    safetyContext = {
      status: "unavailable",
      expectedModel: "v9",
      identity: null,
      publishedAt: null,
      reason: "source-load-failed",
    };
  }
  // Both event ledgers close at Monday midnight, independent of publication time.
  const eventPeriods = {
    current: { start: editionDayStart - 7 * DAY_SECONDS, end: editionDayStart },
    prior: { start: editionDayStart - 14 * DAY_SECONDS, end: editionDayStart - 7 * DAY_SECONDS },
  };
  const blacklist = await collectWeeklyBlacklistPeriods(db, eventPeriods, signal);
  const weeklyData = buildWeeklyInputData(currentRows, priorRows, safetyContext, eventPeriods, eventPeriods, blacklist);
  if (!weeklyData) {
    await reportCronProgress(reportProgress, {
      stage: "input-unavailable",
      message: "Failed to build weekly recap input data",
      providerFamily: "pharos-d1",
      itemsDone: currentRows.length,
      itemsTotal: currentRows.length,
    });
    return createNeutralSkippedCronResult("weekly-input-unavailable");
  }

  if (missingMonday) {
    const source = `weekly-daily-edition-missing:${digestDate}`;
    weeklyData.degradedSources = [...(weeklyData.degradedSources ?? []), source];
    weeklyData.degradedSourcesThisWeek = [...(weeklyData.degradedSourcesThisWeek ?? []), source];
  }
  const userPrompt = buildWeeklyPrompt(weeklyData, recentWeeklyMeta);
  const styleGateMode = await resolveDigestStyleGateMode(db, "weekly", signal);
  const llmProfile = await resolveDigestLlmProfile(db, "weekly", signal);
  await reportCronProgress(reportProgress, {
    stage: "llm-generation",
    message: "Requesting weekly recap copy from Anthropic",
    providerFamily: "anthropic",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      countTotals: {
        promptChars: userPrompt.length,
        currentWeekRows: currentRows.length,
        priorWeekRows: priorRows.length,
        weeklyRiskSignals: weeklyData.weeklySignals.riskLeaderboard.length,
        maxTokens: resolvedLlmConfig.maxTokens,
      },
    },
  });

  const { blockedLeads } = weeklyData.weeklySignals;
  const digestCopy = await requestDigestCopy({
    db,
    anthropicApiKey,
    systemPrompt: WEEKLY_SYSTEM_PROMPT,
    userPrompt,
    llmConfig: resolvedLlmConfig,
    signal,
    logPrefix: "weekly-recap",
    llmProfile,
    reportAttempt: (llmAttempts) => reportDigestLlmAttempt(reportProgress, "weekly recap", llmAttempts),
    parseOptions: {
      metaFactory: ({ parsedMeta, usedRawTextFallback: degraded }) => ({
        ...(parsedMeta ?? {}),
        type: "weekly",
        periodType: weeklyData.periodType,
        weekStart: weeklyData.weekStartDate,
        weekEnd: weeklyData.weekEndDate,
        ...(degraded ? { degraded: "raw-text-fallback" } : {}),
      }),
    },
    validationProfile: {
      kind: "weekly",
      styleGateMode,
      recentMeta: recentWeeklyMeta,
      recentTitles: recentWeeklyMeta.flatMap(({ title }) => title ? [title] : []),
      suppressedCandidateIds: blockedLeads.map(({ id }) => id),
      blockedYieldSymbols: blockedLeads.filter(({ kind }) => kind === "yield").flatMap(({ symbols }) => symbols),
      yieldFacts: weeklyData.dailyDigests.flatMap(({ inputData }) => inputData.yieldAnomalies ?? []),
      depegFacts: weeklyData.dailyDigests.at(-1)?.inputData.topDepegs,
      leadRequirements: buildWeeklyLeadRequirements(weeklyData),
      forbidSafetyClaims: safetyContext.status !== "available",
    },
  });
  if (digestCopy.kind === "circuit-open") {
    return reportDigestCircuitOpen(reportProgress, "weekly recap");
  }
  if (digestCopy.kind === "refusal") {
    return reportDigestRefusal(
      reportProgress,
      "weekly recap",
      digestCopy.refusalCategory,
      digestCopy.llmAttempts,
    );
  }
  const {
    qualityIssues,
    safetyCopyIssues,
    hasBlockingQualityIssues,
  } = buildDigestQualityAssessment(safetyContext, digestCopy);
  const degradedReasons: string[] = [];
  if (digestCopy.usedRawTextFallback) degradedReasons.push("raw-text-fallback");
  if (safetyContext.status === "unavailable") degradedReasons.push("safety-context-unavailable");
  if (safetyCopyIssues.length > 0) degradedReasons.push("unbound-safety-copy");
  // A week built from regime-critically degraded daily inputs is not a fully
  // observed week. Chronic partial-cohort metadata (supply-current-unavailable
  // and friends) stays recorded in `weeklyData.degradedSourcesThisWeek` for the
  // prompt and the publication watchdog, which own those signals; escalating
  // it here would hold the cron degraded permanently (f8a6cdbee).
  for (const source of weeklyData.degradedSourcesThisWeek ?? []) {
    if (isWatchdogCriticalDigestDegradedSource(source) && !degradedReasons.includes(source)) degradedReasons.push(source);
  }
  await reportDigestGenerationComplete(
    reportProgress,
    "weekly recap",
    digestCopy,
    qualityIssues.length,
    hasBlockingQualityIssues,
  );

  const publicationNowSec = Math.floor(Date.now() / 1000);
  const generatedAt = scheduledAtSec;
  const initialDigestMeta = JSON.stringify({
    type: "weekly",
    periodType: weeklyData.periodType,
    weekStart: weeklyData.weekStartDate,
    weekEnd: weeklyData.weekEndDate,
    safetyContext: weeklyData.safetyContext,
    ...parseJsonObject(digestCopy.digestMeta, "weekly-recap:digest_meta"),
  });

  const qualityGateStatus = hasBlockingQualityIssues ? "skipped: quality-gate" : null;
  const safetyMap = twitterCreds || telegramCreds
    ? await resolveDigestSafetyMap(digestDate, publicationNowSec, signal)
    : null;
  const publication = await publishDigestEdition({
    db,
    kind: "weekly",
    generatedAt,
    digestDate,
    editionNumber: null,
    copy: {
      title: digestCopy.digestTitle,
      text: digestCopy.digestText,
      extended: digestCopy.digestExtended,
      meta: initialDigestMeta,
    },
    inputData: weeklyData,
    safetyContext,
    qualityGateStatus,
    degradedReasons,
    safetyMap,
    twitter: buildDigestTwitterPublication(
      twitterCreds,
      weeklyTwitterMarkerKey(digestDate),
      credentialDiagnostics.twitterMissing,
    ),
    telegram: buildWeeklyTelegramPublication(digestDate, telegramCreds, credentialDiagnostics.telegramMissing),
    signal,
    reportProgress,
  });

  return finalizeDigestCronResult({
    reportProgress,
    completionMessage: "Completed weekly recap generation",
    progressCountTotals: {
      textChars: digestCopy.digestText.length,
      extendedChars: digestCopy.digestExtended.length,
      qualityIssues: qualityIssues.length,
    },
    progressMetadata: { usedRawTextFallback: digestCopy.usedRawTextFallback },
    summaryBeforeQuality: `weekly: ${digestCopy.digestText.length} chars, tweet: ${publication.tweetStatus}, telegram: ${publication.telegramStatus}${degradedReasons.length > 0 ? `, degraded: ${degradedReasons.join("|")}` : ""}`,
    metadataAfterSummary: { digestDate, scheduledAtSec },
    publication,
    credentialDiagnostics,
    degradedReasons,
    qualityIssues,
    hasBlockingQualityIssues,
    llmConfig: resolvedLlmConfig,
    digestCopy,
  });
}
