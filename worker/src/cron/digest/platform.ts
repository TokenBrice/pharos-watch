import type {
  DigestStyleGateMode,
  DigestValidationIssue,
} from "./editorial/validate";
import type { DigestLlmProfile, DigestSafetyContext } from "@shared/types/digest";
import { throwIfAborted } from "../../lib/abort";
import {
  type DigestEffort,
  type DigestLlmConfig,
} from "./llm-config";
import {
  recordCronFailure,
  type CronProgressReporter,
  type CronResult,
} from "../../lib/cron-logger";
import { reportCronProgress } from "../../lib/cron-progress";
import { createCronResult, type CronMetadataRecord, createNeutralSkippedCronResult } from "../../lib/cron-result";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { recordOutcomeSafe, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { findUnboundDigestSafetyClaimMarkers } from "../../lib/digest-safety-context";
import type { AnthropicFallbackHandoff, AnthropicRefusalCategory, AnthropicUsageIteration } from "./anthropic-stream";
import { tryParseJson } from "../../lib/json-parse";
import type { DigestWrapperEditorialFinding } from "./wrapper-style-gate";
import type { DigestHeavyTelemetry } from "./heavy-review";

export interface DigestCredentialDiagnostics {
  twitterMissing?: readonly string[];
  telegramMissing?: readonly string[];
}

export interface DigestPublicationOutcome {
  editionNumber: number | null;
  tweetStatus: string;
  replyStatus?: "sent" | "failed";
  telegramStatus: string;
  dispositions: Record<"twitter" | "telegram", DigestChannelDisposition>;
  wrapperEditorialAlerts: Record<"twitter" | "telegram", DigestWrapperEditorialFinding[]>;
  outputPublishedAt?: number | null;
}

/** `audit` and `revise` run only under the heavy profile. */
export type DigestLlmRequestKind = "original" | "corrective" | "audit" | "revise";

export interface DigestLlmAttemptTelemetry {
  attemptNumber: number;
  requestKind: DigestLlmRequestKind;
  httpAttempt: number;
  requestedModel: string;
  servedModel: string | null;
  effort: DigestEffort;
  maxTokens: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
  refusalCategory: AnthropicRefusalCategory | null;
  /** Server-side fallback handoffs on this attempt; `servedModel` is the last `to`. */
  fallbacks: AnthropicFallbackHandoff[];
  /** Per-model billed usage from `usage.iterations` (one null-model entry when no fallback ran). */
  iterations: AnthropicUsageIteration[] | null;
  latencyMs: number;
  costUsd: number | null;
  httpStatus: number | null;
}

export interface DigestEditorialStyleGateFinding {
  ruleId: string;
  field: string | null;
  excerpt: string;
  originalSeverity: "hard" | "advisory";
}

export interface DigestEditorialStyleGateTelemetry {
  mode: DigestStyleGateMode;
  firstPassWouldBlock: boolean;
  firstPassFindings: DigestEditorialStyleGateFinding[];
  firstPassFindingCount: number;
  firstPassFindingsTruncated: boolean;
  retry: {
    eligible: boolean;
    attempted: boolean;
    outcome:
      | "not-needed"
      | "shadow-observed"
      | "skipped-time-budget"
      | "skipped-token-budget"
      | "resolved"
      | "unresolved";
  };
  finalUnresolvedFindings: DigestEditorialStyleGateFinding[];
  finalUnresolvedFindingCount: number;
  finalUnresolvedFindingsTruncated: boolean;
}

export interface RequestDigestCopyResult {
  kind: "ok" | "circuit-open" | "refusal";
  digestTitle: string;
  digestText: string;
  digestExtended: string;
  digestMeta: string | null;
  usedRawTextFallback: boolean;
  qualityIssues: DigestValidationIssue[];
  hasBlockingQualityIssues: boolean;
  llmAttempts: DigestLlmAttemptTelemetry[];
  refusalCategory: AnthropicRefusalCategory | null;
  editorialStyleGate?: DigestEditorialStyleGateTelemetry;
  llmProfile?: DigestLlmProfile;
  /** Model that produced the published copy; heavy audit attempts never do. */
  copyServedModel?: string | null;
  heavy?: DigestHeavyTelemetry;
}

interface InsertDigestRecordOptions {
  db: D1Database;
  generatedAt: number;
  digestText: string;
  digestTitle: string | null;
  inputData: unknown;
  digestExtended: string | null;
  digestMeta: string | null;
  signal?: AbortSignal;
  /** Fired once the exact edition row is durably present (inserted or deduped). */
  onStored?: () => void;
}

interface RunDigestChannelDeliveryOptions<TCreds> {
  db: D1Database;
  circuitSource: string;
  creds: TCreds | null;
  logPrefix: string;
  channelLabel: string;
  deliver: (creds: TCreds) => Promise<DigestChannelOutcome>;
  /** Classify a thrown delivery error. Defaults to fail-closed `"terminal-unsent"`. */
  classifyError?: (error: unknown) => "retryable" | "terminal-unsent";
}

export type DigestChannelDisposition =
  | "delivered"
  | "retryable"
  | "terminal-unsent"
  | "not-configured";

const skipDispositions = {
  "already-sent": "delivered",
  "no-creds": "not-configured",
  "in-flight": "retryable",
  "circuit-open": "retryable",
  "stale-safety-identity": "retryable",
  "safety-identity-unavailable": "retryable",
  "execution-unknown": "terminal-unsent",
  "attempt-limit": "terminal-unsent",
  "quality-gate": "terminal-unsent",
  "unbound-safety-copy": "terminal-unsent",
  "editorial-style-wrapper": "terminal-unsent",
} as const satisfies Record<string, DigestChannelDisposition>;

export type DigestChannelOutcome =
  | { kind: "sent"; label: string; disposition: "delivered" }
  | { kind: "skipped"; reason: keyof typeof skipDispositions; label?: string; disposition: DigestChannelDisposition }
  | { kind: "queued" | "failed"; reason: string; disposition: "retryable" | "terminal-unsent" };

export function skippedDigestDelivery(reason: keyof typeof skipDispositions, label?: string): DigestChannelOutcome {
  return { kind: "skipped", reason, label, disposition: skipDispositions[reason] ?? "terminal-unsent" };
}

/** Format only for cron metadata and logging. Delivery decisions use the structured result. */
export function digestChannelStatus(result: DigestChannelOutcome): string {
  if (result.kind === "sent") return result.label;
  if (result.kind === "skipped" && result.label != null) return result.label;
  return `${result.kind}: ${result.reason}`;
}

export function hasNonDeliveringDisposition(
  dispositions: Record<"twitter" | "telegram", DigestChannelDisposition>,
): boolean {
  return Object.values(dispositions).some(
    (disposition) => disposition === "retryable" || disposition === "terminal-unsent",
  );
}

/**
 * Worker-only scaffolding shared by the daily and weekly digest entrypoints.
 * It stays beside the Anthropic platform path because these helpers carry
 * CronResult/CronProgressReporter and worker safety-validation contracts.
 */
export type DigestEditionLabel = "daily digest" | "weekly recap";

export interface DigestQualityCopy {
  digestTitle: string;
  digestText: string;
  digestExtended: string;
  qualityIssues: DigestValidationIssue[];
  hasBlockingQualityIssues: boolean;
}

export interface DigestQualityAssessment {
  safetyCopyIssues: DigestValidationIssue[];
  qualityIssues: DigestValidationIssue[];
  hasBlockingQualityIssues: boolean;
}

export interface DigestLlmTelemetry {
  model: string;
  effort: DigestEffort;
  maxTokens: number;
  profile: DigestLlmProfile;
  copyServedModel: string | null;
  attempts: DigestLlmAttemptTelemetry[];
}

interface FinalizeDigestCronResultOptions {
  reportProgress?: CronProgressReporter;
  completionMessage: string;
  progressCountTotals: Record<string, unknown>;
  progressMetadata?: Record<string, unknown>;
  summaryBeforeQuality: string;
  summaryAfterQuality?: string;
  metadataAfterSummary?: Record<string, unknown>;
  publication: DigestPublicationOutcome;
  credentialDiagnostics: DigestCredentialDiagnostics;
  degradedReasons: readonly string[];
  qualityIssues: readonly DigestValidationIssue[];
  hasBlockingQualityIssues: boolean;
  llmConfig: DigestLlmConfig;
  digestCopy: Pick<RequestDigestCopyResult, "llmAttempts" | "editorialStyleGate" | "llmProfile" | "copyServedModel" | "heavy">;
  onQualityMetadata?: (qualityMetadata: string) => void;
}

export async function finalizeDigestCronResult(
  options: FinalizeDigestCronResultOptions,
): Promise<CronResult> {
  const qualityMetadata = options.qualityIssues.length > 0
    ? `, quality: ${options.qualityIssues.map((issue) => `${issue.code}:${issue.severity}`).join("|")}`
    : "";
  await reportCronProgress(options.reportProgress, {
    stage: "complete",
    message: options.completionMessage,
    providerFamily: "digest",
    itemsDone: 1,
    itemsTotal: 1,
    metadata: {
      countTotals: options.progressCountTotals,
      twitterStatus: options.publication.tweetStatus,
      telegramStatus: options.publication.telegramStatus,
      ...options.progressMetadata,
      llmAttempts: options.digestCopy.llmAttempts,
      editorialStyleGate: options.digestCopy.editorialStyleGate,
    },
  });
  options.onQualityMetadata?.(qualityMetadata);
  const channels = {
    twitter: {
      status: options.publication.tweetStatus,
      replyStatus: options.publication.replyStatus,
      disposition: options.publication.dispositions.twitter,
      missingCredentialNames: options.credentialDiagnostics.twitterMissing ?? [],
    },
    telegram: {
      status: options.publication.telegramStatus,
      disposition: options.publication.dispositions.telegram,
      missingCredentialNames: options.credentialDiagnostics.telegramMissing ?? [],
    },
  };
  const degradedReason = options.degradedReasons[0]
    ?? (options.hasBlockingQualityIssues
      ? "blocking-quality-issues"
      : hasNonDeliveringDisposition(options.publication.dispositions)
        ? "channel-not-delivered"
        : null);
  // Editorial quality findings travel beside a delivered edition: only a
  // pipeline failure, a blocking quality gate or an undelivered channel is
  // work that did not happen.
  const quality = options.qualityIssues.map((issue) => `${issue.code}:${issue.severity}`);
  return {
    itemCount: 1,
    ...(degradedReason ? { status: "degraded" as const } : {}),
    metadata: JSON.stringify({
      outputPublishedAt: options.publication.outputPublishedAt ?? null,
      ...(degradedReason ? { reason: degradedReason } : {}),
      summary: `${options.summaryBeforeQuality}${qualityMetadata}${options.summaryAfterQuality ?? ""}`,
      ...options.metadataAfterSummary,
      ...(quality.length > 0 ? { quality: { issues: quality } } : {}),
      channels,
      llm: buildDigestLlmTelemetry(options.llmConfig, options.digestCopy.llmAttempts, options.digestCopy),
      ...(options.digestCopy.heavy ? { heavy: { ...options.digestCopy.heavy, draft: undefined } } : {}),
      editorialStyleGate: options.digestCopy.editorialStyleGate,
      wrapperEditorialAlerts: options.publication.wrapperEditorialAlerts,
    }),
  };
}

export async function reportDigestMissingApiKey(
  reportProgress: CronProgressReporter | undefined,
  edition: DigestEditionLabel,
): Promise<CronResult> {
  await reportCronProgress(reportProgress, {
    stage: "skipped",
    message: `Skipping ${edition} because Anthropic credentials are missing`,
    providerFamily: "anthropic",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      skipped: "missing-api-key",
    },
  });
  return createNeutralSkippedCronResult("missing-api-key");
}

export async function reportDigestCircuitOpen(
  reportProgress: CronProgressReporter | undefined,
  edition: DigestEditionLabel,
): Promise<CronResult> {
  await reportCronProgress(reportProgress, {
    stage: "skipped",
    message: `Skipping ${edition} because Anthropic circuit is open`,
    providerFamily: "anthropic",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      skipped: "anthropic-circuit-open",
    },
  });
  return createCronResult({
    status: "degraded",
    itemCount: 0,
    metadata: { reason: "anthropic-circuit-open" },
  });
}

export async function reportDigestRefusal(
  reportProgress: CronProgressReporter | undefined,
  edition: DigestEditionLabel,
  refusalCategory: AnthropicRefusalCategory | null,
  llmAttempts: DigestLlmAttemptTelemetry[],
): Promise<CronResult> {
  const metadata = {
    reason: "anthropic-refusal",
    skipped: "anthropic-refusal" as const,
    refusalCategory,
    llmAttempts,
  };
  await reportCronProgress(reportProgress, {
    stage: "skipped",
    message: `Skipping ${edition} because Anthropic refused the request`,
    providerFamily: "anthropic",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: { ...metadata },
  });
  return createCronResult({
    status: "degraded",
    itemCount: 0,
    metadata: metadata as unknown as CronMetadataRecord & { reason: string },
  });
}

export async function reportDigestLlmAttempt(
  reportProgress: CronProgressReporter | undefined,
  edition: DigestEditionLabel,
  llmAttempts: DigestLlmAttemptTelemetry[],
): Promise<void> {
  await reportCronProgress(reportProgress, {
    stage: "llm-attempt",
    message: `Recorded ${edition} Anthropic attempt telemetry`,
    providerFamily: "anthropic",
    itemsDone: llmAttempts.length,
    itemsTotal: llmAttempts.length,
    metadata: { llmAttempts },
  });
}

export function buildDigestQualityAssessment(
  safetyContext: DigestSafetyContext | undefined,
  digestCopy: DigestQualityCopy,
): DigestQualityAssessment {
  const unboundSafetyClaimMarkers = findUnboundDigestSafetyClaimMarkers(
    safetyContext,
    {
      title: digestCopy.digestTitle,
      text: digestCopy.digestText,
      extended: digestCopy.digestExtended,
    },
  );
  const safetyCopyIssues: DigestValidationIssue[] = unboundSafetyClaimMarkers.length > 0
    ? [{
        code: "unbound-safety-copy",
        severity: "hard",
        message: `Safety Score copy requires an identified publication (${unboundSafetyClaimMarkers.join(", ")})`,
      }]
    : [];
  return {
    safetyCopyIssues,
    qualityIssues: [...digestCopy.qualityIssues, ...safetyCopyIssues],
    hasBlockingQualityIssues:
      digestCopy.hasBlockingQualityIssues || safetyCopyIssues.length > 0,
  };
}

export async function reportDigestGenerationComplete(
  reportProgress: CronProgressReporter | undefined,
  edition: DigestEditionLabel,
  digestCopy: Pick<DigestQualityCopy, "digestText" | "digestExtended">,
  qualityIssueCount: number,
  hasBlockingQualityIssues: boolean,
): Promise<void> {
  await reportCronProgress(reportProgress, {
    stage: "llm-generation-complete",
    message: `Received ${edition} copy from Anthropic`,
    providerFamily: "anthropic",
    itemsDone: 1,
    itemsTotal: 1,
    metadata: {
      countTotals: {
        textChars: digestCopy.digestText.length,
        extendedChars: digestCopy.digestExtended.length,
        qualityIssues: qualityIssueCount,
      },
      blockingQualityIssues: hasBlockingQualityIssues,
    },
  });
}

export function buildDigestLlmTelemetry(
  config: DigestLlmConfig,
  attempts: DigestLlmAttemptTelemetry[],
  copy: Pick<RequestDigestCopyResult, "llmProfile" | "copyServedModel"> = {},
): DigestLlmTelemetry {
  return {
    model: config.model,
    effort: config.effort,
    maxTokens: config.maxTokens,
    profile: copy.llmProfile ?? "standard",
    copyServedModel: copy.copyServedModel ?? attempts[attempts.length - 1]?.servedModel ?? null,
    attempts,
  };
}

/**
 * Flag a digest_meta payload as blocked by the quality gate. Blocked rows are
 * stored for operator inspection but excluded from every public read surface
 * and from edition numbering (see NON_BLOCKED_DIGEST_SQL_FILTER).
 */
export function markDigestMetaBlocked(digestMeta: string | null): string {
  let parsed: Record<string, unknown> = {};
  if (digestMeta) {
    const decoded = tryParseJson(digestMeta, { onFailure: () => undefined });
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      parsed = decoded as Record<string, unknown>;
    }
  }
  parsed.qualityGate = "blocked";
  return JSON.stringify(parsed);
}

export async function insertDigestRecord(options: InsertDigestRecordOptions): Promise<void> {
  throwIfAborted(options.signal);
  const inputDataJson = JSON.stringify(options.inputData);

  await runWithOverloadRetry(() =>
    options.db
      .prepare(
        `INSERT INTO daily_digest (generated_at, digest_text, digest_title, input_data, digest_extended, digest_meta)
         SELECT ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1
              FROM daily_digest
             WHERE generated_at = ?
               AND digest_text = ?
               AND digest_title IS ?
               AND input_data = ?
               AND digest_extended IS ?
               AND digest_meta IS ?
          )`,
      )
      .bind(
        options.generatedAt,
        options.digestText,
        options.digestTitle,
        inputDataJson,
        options.digestExtended,
        options.digestMeta,
        options.generatedAt,
        options.digestText,
        options.digestTitle,
        inputDataJson,
        options.digestExtended,
        options.digestMeta,
      )
      .run(),
    3,
    options.signal,
  );
  throwIfAborted(options.signal);
  // A successful statement always leaves the exact row present: `changes > 0`
  // inserted it, and `changes === 0` means the NOT EXISTS guard matched an
  // identical row (a first attempt that committed before a retriable error, or
  // an already-stored edition). Both are durable publication facts.
  options.onStored?.();
}

export async function runDigestChannelDelivery<TCreds>(
  options: RunDigestChannelDeliveryOptions<TCreds>,
): Promise<DigestChannelOutcome> {
  if (!options.creds) {
    return skippedDigestDelivery("no-creds");
  }
  try {
    if (!await shouldAttemptFetch(options.db, options.circuitSource)) return skippedDigestDelivery("circuit-open");
  } catch (error) {
    recordCronFailure(options.logPrefix, error, {
      metadata: { stage: "channel-permit", channel: options.channelLabel, fatal: false },
    });
    return { kind: "queued", reason: "transport-control-unavailable", disposition: "retryable" };
  }

  try {
    const result = await options.deliver(options.creds);
    // A non-throwing skip (for example already-sent, in-flight, or a safety
    // identity hold) did not make a provider request succeed. Leave the
    // breaker untouched unless the channel explicitly reports delivery.
    if (result.kind === "sent") {
      await recordOutcomeSafe(options.db, options.circuitSource, true);
    }
    return result;
  } catch (err) {
    await recordOutcomeSafe(options.db, options.circuitSource, false);
    recordCronFailure(options.logPrefix, err, {
      metadata: { stage: "channel-delivery", channel: options.channelLabel, fatal: false },
    });
    return {
      kind: "failed",
      reason: String(err).slice(0, 100),
      disposition: options.classifyError ? options.classifyError(err) : "terminal-unsent",
    };
  }
}
