import { logWorkerEventArgs } from "../lib/structured-log";
import type { CronProgressReporter, CronResult } from "../lib/cron-logger";
import { createCronResult, createNeutralSkippedCronResult } from "../lib/cron-result";
import { throwIfAborted } from "../lib/abort";
import type { TwitterCreds } from "../lib/twitter";
import type { TelegramCreds } from "../telegram/delivery/telegram";
import { HOUR_SECONDS } from "@shared/lib/time-constants";
import { formatIsoDate } from "@shared/lib/format";
import { setCache } from "../lib/db-cache";
import { DEPEG_LIFECYCLE_FLAGS_CACHE_KEY } from "../lib/depeg-lifecycle";
import { buildDailyDigestInput, buildDigestSafetyMapCapture } from "./daily-digest/input";
import { buildUserPrompt, SYSTEM_PROMPT } from "./daily-digest/prompt";
import { reportCronProgress } from "../lib/cron-progress";
import { logDailyDigestLlmCall } from "./digest/editorial/runtime-helpers";
import { NON_BLOCKED_DIGEST_SQL_FILTER, NON_INTERNAL_DIGEST_SQL_FILTER, NON_WEEKLY_DIGEST_SQL_FILTER } from "../lib/digest-sql-filters";
import { buildCriticalDailyLeadRequirements } from "./daily-digest/critical-lead-requirements";
import { attachDigestEditorialAudit } from "./daily-digest/digest-intelligence";
import { comparableDepegs } from "./digest/editorial/digest-evidence";
import { logWorkerEvent } from "../lib/structured-log";
import {
  resolveDigestSafetyMap,
  type DigestSafetyMapResolution,
} from "../lib/digest-safety-map";
import {
  buildDailyTelegramPublication,
  buildDigestTwitterPublication,
  recoverDigestEdition,
  publishDigestEdition,
  readStoredDigest,
} from "./digest/publish";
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
import { DAILY_DIGEST_LLM_CONFIG, type DigestLlmConfig } from "./digest/llm-config";
import { resolveDigestStyleGateMode } from "../lib/digest-style-gate";
import { resolveDigestLlmProfile } from "../lib/digest-llm-profile";
import { dailyTwitterMarkerKey } from "../lib/twitter-digest-ledger";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";

export async function generateDailyDigest(
  db: D1Database,
  anthropicApiKey: string | null,
  twitterCreds: TwitterCreds | null = null,
  force = false,
  telegramCreds: TelegramCreds | null = null,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  credentialDiagnostics: DigestCredentialDiagnostics = {},
  llmConfig: DigestLlmConfig = DAILY_DIGEST_LLM_CONFIG,
): Promise<CronResult> {
  const resolvedLlmConfig = resolveDigestLlmConfig(DAILY_DIGEST_LLM_CONFIG, llmConfig);
  await reportCronProgress(reportProgress, {
    stage: "preflight",
    message: "Checking daily digest generation prerequisites",
    providerFamily: "digest",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      countTotals: {
        forceRun: force ? 1 : 0,
        configuredDeliveryChannels: Number(Boolean(twitterCreds)) + Number(Boolean(telegramCreds)),
      },
    },
  });
  if (!anthropicApiKey) {
    logWorkerEventArgs("handler", "info", "[daily-digest] No API key configured, skipping");
    return reportDigestMissingApiKey(reportProgress, "daily digest");
  }

  // Check if the latest publishable daily digest is <1h old and valid (not a broken code-block response)
  const latest = await db
    .prepare(
      `SELECT generated_at, digest_text FROM daily_digest
       WHERE (${NON_WEEKLY_DIGEST_SQL_FILTER})
         AND (${NON_INTERNAL_DIGEST_SQL_FILTER})
         AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
        ORDER BY generated_at DESC
        LIMIT 1`,
    )
    .first<{ generated_at: number; digest_text: string }>();

  if (latest) {
    const ageSec = Math.floor(Date.now() / 1000) - latest.generated_at;
    const isBroken = latest.digest_text.trimStart().startsWith("```");
    if (ageSec < HOUR_SECONDS && !isBroken && !force) {
      logWorkerEventArgs("handler", "info",
        `[daily-digest] Latest digest is ${Math.round(ageSec / 60)}min old, skipping`,
      );
      await reportCronProgress(reportProgress, {
        stage: "skipped",
        message: "Skipping daily digest because a recent digest exists",
        providerFamily: "digest",
        itemsDone: 0,
        itemsTotal: 1,
        metadata: {
          skipped: "recent-digest",
          ageSec,
        },
      });
      return createNeutralSkippedCronResult("recent-digest", { ageSec });
    }
    if (isBroken) {
      logWorkerEventArgs("handler", "info", "[daily-digest] Latest digest is malformed (code-block response), regenerating");
    }
  }

  await reportCronProgress(reportProgress, {
    stage: "input-collection",
    message: "Collecting daily digest market context",
    providerFamily: "pharos-d1",
    itemsDone: 0,
    itemsTotal: 1,
  });
  const digestInput = await buildDailyDigestInput(db);
  if (digestInput.kind === "unavailable") {
    const { stablecoinsCacheReason } = digestInput;
    await reportCronProgress(reportProgress, {
      stage: "input-unavailable",
      message: "Daily digest stablecoins cache is unavailable",
      providerFamily: "pharos-d1",
      itemsDone: 0,
      itemsTotal: 1,
      metadata: {
        stablecoinsCacheReason,
      },
    });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: { reason: "stablecoins-cache-unavailable", stablecoinsCacheReason, skipped: true },
    });
  }
  const { inputData, degradedReasons, recentMeta, previousInputData, recentLeadSignalIds, lifecycleFlags, recentTitles, llmSignals } = digestInput;
  const now = Math.floor(Date.now() / 1000);
  const digestDate = formatIsoDate(now);
  const safetyMap = await resolveDigestSafetyMap(digestDate, now, signal);
  const safetyMapCapture = buildDigestSafetyMapCapture(inputData, safetyMap);
  if (safetyMapCapture) inputData.safetyMap = safetyMapCapture;
  const leadRequirements = buildCriticalDailyLeadRequirements(inputData, {
    previousInputData,
    recentLeadSignalIds,
  });
  const styleGateMode = await resolveDigestStyleGateMode(db, "daily", signal);
  const llmProfile = await resolveDigestLlmProfile(db, "daily", signal);
  const userPromptContent = buildUserPrompt(inputData, recentMeta, { leadRequirements, recentLeadSignalIds, regime: digestInput.regime });
  await reportCronProgress(reportProgress, {
    stage: "input-collected",
    message: "Collected daily digest context",
    providerFamily: "pharos-d1",
    itemsDone: 1,
    itemsTotal: 1,
    metadata: {
      countTotals: {
        recentDigestMeta: recentMeta.length,
        activeDepegs: llmSignals.activeDepegCount,
        topDepegs: llmSignals.topDepegs.length,
        resolvedDepegs: llmSignals.resolvedDepegs.length,
        yieldAnomalies: llmSignals.yieldAnomalies.length,
        liquidityShifts: llmSignals.liquidityShifts.length,
        degradedReasons: degradedReasons.length,
      },
      leadRequirementCount: leadRequirements?.length ?? 0,
    },
  });
  logDailyDigestLlmCall({
    activeDepegCount: llmSignals.activeDepegCount,
    topDepegs: llmSignals.topDepegs,
    resolvedDepegs: llmSignals.resolvedDepegs,
    yieldAnomalies: llmSignals.yieldAnomalies,
    liquidityShifts: llmSignals.liquidityShifts,
    recentMeta,
    degradedReasons,
  });
  await reportCronProgress(reportProgress, {
    stage: "llm-generation",
    message: "Requesting daily digest copy from Anthropic",
    providerFamily: "anthropic",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      countTotals: {
        promptChars: userPromptContent.length,
        maxTokens: resolvedLlmConfig.maxTokens,
      },
    },
  });
  const blockedLeads = (inputData.editorialCandidates ?? []).filter((candidate) => candidate.suppressReason);
  const digestCopy = await requestDigestCopy({
    db,
    anthropicApiKey,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: userPromptContent,
    llmConfig: resolvedLlmConfig,
    signal,
    logPrefix: "daily-digest",
    llmProfile,
    reportAttempt: (llmAttempts) => reportDigestLlmAttempt(reportProgress, "daily digest", llmAttempts),
    validationProfile: {
      kind: "daily",
      styleGateMode,
      recentMeta: recentMeta.map((entry) => ({
        meta: entry.meta as Record<string, unknown> | null,
        title: entry.title,
        rawText: entry.rawText,
        extended: entry.extended,
      })),
      leadRequirements,
      depegFacts: llmSignals.topDepegs,
      prevDepegFacts: (previousInputData?.topDepegs ?? []).filter((previous) =>
        previousInputData != null && llmSignals.topDepegs.some((current) =>
          comparableDepegs(current, previous, inputData, previousInputData))),
      recentTitles,
      forbidSafetyClaims: inputData.safetyContext?.status !== "available",
      suppressedCandidateIds: blockedLeads.map(({ id }) => id),
      blockedYieldSymbols: blockedLeads.filter(({ kind }) => kind === "yield").flatMap(({ symbols }) => symbols),
      yieldFacts: inputData.yieldAnomalies,
    },
  });
  if (digestCopy.kind === "circuit-open") {
    return reportDigestCircuitOpen(reportProgress, "daily digest");
  }
  if (digestCopy.kind === "refusal") {
    return reportDigestRefusal(
      reportProgress,
      "daily digest",
      digestCopy.refusalCategory,
      digestCopy.llmAttempts,
    );
  }
  const {
    qualityIssues,
    safetyCopyIssues,
    hasBlockingQualityIssues,
  } = buildDigestQualityAssessment(inputData.safetyContext, digestCopy);
  if (safetyCopyIssues.length > 0) {
    degradedReasons.push("unbound-safety-copy");
  }
  await reportDigestGenerationComplete(
    reportProgress,
    "daily digest",
    digestCopy,
    qualityIssues.length,
    hasBlockingQualityIssues,
  );

  const storedInputData = attachDigestEditorialAudit({
    inputData,
    digestMeta: digestCopy.digestMeta,
    qualityIssues,
    leadRequirements,
  });
  const qualityGateStatus = hasBlockingQualityIssues ? "skipped: quality-gate" : null;
  const telegram = qualityGateStatus ? null : await buildDailyTelegramPublication(
    db, digestDate, telegramCreds, credentialDiagnostics.telegramMissing, degradedReasons,
  );
  const delivery = await publishDigestEdition({
    db,
    kind: "daily",
    generatedAt: now,
    digestDate,
    editionNumber: null,
    copy: {
      title: digestCopy.digestTitle,
      text: digestCopy.digestText,
      extended: digestCopy.digestExtended,
      meta: digestCopy.digestMeta,
    },
    inputData: storedInputData,
    safetyContext: inputData.safetyContext ?? null,
    qualityGateStatus,
    degradedReasons,
    safetyMap,
    twitter: buildDigestTwitterPublication(
      twitterCreds,
      dailyTwitterMarkerKey(digestDate),
      credentialDiagnostics.twitterMissing,
    ),
    telegram,
    signal,
    reportProgress,
  });
  const editionNumber = delivery.editionNumber;
  const tweetStatus = delivery.tweetStatus;
  const telegramStatus = delivery.telegramStatus;
  // Persist owner-review lifecycle flags (stalled collapses / chronic shallow
  // pegs needing a manual freeze-or-close ruling). Best-effort: a cache write
  // failure must not degrade an otherwise successful digest run. A failed
  // active-depeg read degrades to an empty flag list, and so does missing live
  // price, supply or current-reference evidence, so none may replace the prior
  // review queue with a fresh "nothing pending" observation.
  const lifecycleEvidenceDegraded = [
    "active-depegs-query",
    "stablecoins-cache-stale",
    "active-depeg-supply-unavailable",
    "active-depeg-reference-unavailable",
    "active-depeg-reference-market-closed",
  ].some((reason) =>
    degradedReasons.includes(reason) || (inputData.degradedSources ?? []).includes(reason),
  );
  if (!lifecycleEvidenceDegraded) {
    try {
      await setCache(
        db,
        DEPEG_LIFECYCLE_FLAGS_CACHE_KEY,
        JSON.stringify({ updatedAt: now, flags: lifecycleFlags }),
        signal,
      );
    } catch (err) {
      logWorkerEvent({
        scope: "lib",
        level: "error",
        event: "depeg_lifecycle_flags_persist_failed",
        job: "daily-digest",
        message: "Failed to persist depeg lifecycle flags",
        error: err,
      });
    }
  }
  const lifecycleMetadata = lifecycleFlags.length > 0
    ? `, lifecycle-review: ${lifecycleFlags.map((flag) => `${flag.symbol}:${flag.kind}`).join("|")}`
    : "";
  return finalizeDigestCronResult({
    reportProgress,
    completionMessage: "Completed daily digest generation",
    progressCountTotals: {
      editionNumber,
      textChars: digestCopy.digestText.length,
      extendedChars: digestCopy.digestExtended.length,
      degradedReasons: degradedReasons.length,
      qualityIssues: qualityIssues.length,
      lifecycleFlags: lifecycleFlags.length,
    },
    summaryBeforeQuality: `${digestCopy.digestText.length} chars, tweet: ${tweetStatus}, telegram: ${telegramStatus}${degradedReasons.length > 0 ? `, degraded: ${degradedReasons.join("|")}` : ""}`,
    summaryAfterQuality: lifecycleMetadata,
    publication: delivery,
    credentialDiagnostics,
    degradedReasons,
    qualityIssues,
    hasBlockingQualityIssues,
    llmConfig: resolvedLlmConfig,
    digestCopy,
    onQualityMetadata: (qualityMetadata) => {
      logWorkerEventArgs("handler", "info", `[daily-digest] Generated and stored digest: "${digestCopy.digestTitle}" (${digestCopy.digestText.length} chars + ${digestCopy.digestExtended.length} extended), tweet: ${tweetStatus}, telegram: ${telegramStatus}${qualityMetadata}`);
    },
  });
}

export type ResumeDailyDigestDeliveryOutcome =
  | ({ kind: "resumed" } & Awaited<ReturnType<typeof recoverDigestEdition>>)
  | { kind: "no-publishable-digest" };

/**
 * Delivery-only recovery for a day whose digest row exists but whose social
 * delivery is unresolved (for example a Twitter media-upload abort).
 * Regenerating through `generateDailyDigest` would mint a
 * duplicate edition; this path re-runs delivery from the stored copy instead.
 * Twitter stays duplicate-safe through the send-marker ledger, and a Telegram
 * edition already in the outbox is left to the drain slot.
 */
export async function resumeDailyDigestDelivery(
  db: D1Database,
  twitterCreds: TwitterCreds | null,
  telegramCreds: TelegramCreds | null,
  safetyMap: DigestSafetyMapResolution | null,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  credentialDiagnostics: DigestCredentialDiagnostics = {},
): Promise<ResumeDailyDigestDeliveryOutcome> {
  const row = await readStoredDigest(db, "daily", bucketUnixSecondsToUtcDay(Math.floor(Date.now() / 1000)));
  throwIfAborted(signal);
  if (!row) return { kind: "no-publishable-digest" };
  return {
    kind: "resumed",
    ...await recoverDigestEdition({
      db, kind: "daily", row, twitterCreds, telegramCreds, safetyMap, signal, reportProgress, credentialDiagnostics,
    }),
  };
}
