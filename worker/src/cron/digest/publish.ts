import { z } from "zod";
import { DigestStandingConditionSchema } from "@shared/types/digest";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { formatIsoDate } from "@shared/lib/format";
import { parseDigestSafetyMapCapture } from "@shared/types/digest-safety-map-contract";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import type { DigestKind, DigestSafetyContext } from "@shared/types/digest";
import { throwIfAborted } from "../../lib/abort";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { recordCronFailure, type CronProgressReporter } from "../../lib/cron-logger";
import {
  buildDigestSafetyMapCaptions,
  digestMapTweetHook,
  resolveDigestSafetyMap,
  type DigestSafetyMapResolution,
} from "../../lib/digest-safety-map";
import {
  checkDigestSafetyContextForDelivery,
  digestSafetyContextFromPersistedInput,
  DigestMentionedCoinsSchema,
  findUnboundDigestSafetyClaimMarkers,
  LEGACY_UNBOUND_DIGEST_SAFETY_REASON,
  type DigestMentionedCoins,
} from "../../lib/digest-safety-context";
import type { TelegramCreds } from "../../telegram/delivery/telegram";
import { prepareTelegramDigestAppendices, type PreparedTelegramDigestAppendices, type TelegramDigestSuccessAction } from "../../telegram/digest/digest-appendices";
import {
  deliverTelegramDigestEdition,
  enqueueTelegramDigestEdition,
  type TelegramDigestOutboxState,
} from "../../telegram/outbox/digest-outbox";
import { postDigestLinkReply, postDigestTweet, type TwitterCreds } from "../../lib/twitter";
import { buildTweetText } from "../../lib/twitter-digest-text";
import { buildTelegramMessage } from "../../telegram/delivery/telegram";
import {
  deliverTwitterDigestWithLedger,
  dailyTwitterMarkerKey,
  weeklyTwitterMarkerKey,
  readTwitterDigestDeliveryStatus,
  queueTwitterDigestDelivery,
  TwitterDigestLedgerPersistenceError,
} from "../../lib/twitter-digest-ledger";
import { logWorkerEvent } from "../../lib/structured-log";
import { parseJsonObject, tryParseJson } from "../../lib/json-parse";
import { reportCronProgress } from "../../lib/cron-progress";
import { DIGEST_META_TYPE_SQL, NON_INTERNAL_DIGEST_SQL_FILTER, NON_BLOCKED_DIGEST_SQL_FILTER, NON_WEEKLY_DIGEST_SQL_FILTER } from "../../lib/digest-sql-filters";
import {
  classifyDigestChannelStatus,
  hasNonDeliveringDisposition,
  insertDigestRecord,
  markDigestMetaBlocked,
  runDigestChannelDelivery,
  type DigestChannelDisposition,
} from "./platform";
import {
  mapTelegramDigestPermittedDelivery,
  runTelegramDigestDeliveryWithPermit,
} from "./telegram-transport";
import {
  scanTelegramDigestWrapper,
  scanTwitterDigestWrapper,
  type DigestWrapperEditorialFinding,
} from "./wrapper-style-gate";

export interface DigestCredentialDiagnostics {
  twitterMissing?: readonly string[];
  telegramMissing?: readonly string[];
}

export interface DigestTwitterPublication {
  creds: TwitterCreds | null;
  markerKey: string;
  required?: boolean;
  missingCredentialNames?: readonly string[];
}

export interface DigestTelegramPublication {
  creds: TelegramCreds | null;
  editionKey: string;
  title?: string;
  routeDate?: string;
  appendixHtml?: string | null;
  cemeteryAppendixHtml?: string | null;
  successActions?: readonly TelegramDigestSuccessAction[];
  required?: boolean;
  missingCredentialNames?: readonly string[];
  successStatus?: string;
  alreadySentStatus?: string;
}

/** Keep credential-gated channel shape construction out of each edition path. */
export function buildDigestTwitterPublication(
  creds: TwitterCreds | null,
  markerKey: string,
  missingCredentialNames?: readonly string[],
): DigestTwitterPublication | null {
  if (!creds && missingCredentialNames == null) return null;
  return {
    creds,
    markerKey,
    required: missingCredentialNames != null,
    missingCredentialNames,
  };
}

type DigestTelegramPublicationOptions = Omit<
  DigestTelegramPublication,
  "creds" | "required" | "missingCredentialNames"
>;

export function buildDigestTelegramPublication(
  creds: TelegramCreds | null,
  missingCredentialNames: readonly string[] | undefined,
  options: DigestTelegramPublicationOptions,
): DigestTelegramPublication | null {
  if (!creds && missingCredentialNames == null) return null;
  return {
    creds,
    ...options,
    required: missingCredentialNames != null,
    missingCredentialNames,
  };
}

/** A stored Telegram edition belongs to the drain, never to a rebuilt enqueue. */
export async function readDigestTelegramOutboxState(
  db: D1Database,
  editionKey: string,
): Promise<TelegramDigestOutboxState | null> {
  const row = await db.prepare("SELECT state FROM telegram_digest_outbox WHERE edition_key = ?")
    .bind(editionKey).first<{ state: TelegramDigestOutboxState }>();
  return row?.state ?? null;
}

interface DigestEditionDeliveryInput {
  db: D1Database;
  kind: DigestKind;
  generatedAt: number;
  inputData?: unknown;
  digestDate: string;
  editionNumber: number | null;
  /**
   * `meta` carries the model's declared editorial choices as a JSON string.
   * Twitter uses `meta.leadSignalId` to prefer the edition's actual subject
   * when choosing which single tracked ticker gets the `$` cashtag, instead of
   * tagging whichever ticker happens to appear first.
   */
  copy: { title: string; text: string; extended: string; meta?: string | null };
  safetyContext: DigestSafetyContext | null;
  qualityGateStatus: string | null;
  degradedReasons: string[];
  safetyMap: DigestSafetyMapResolution | null;
  twitter: DigestTwitterPublication | null;
  telegram: DigestTelegramPublication | null;
  signal?: AbortSignal;
  reportProgress?: CronProgressReporter;
}

export interface PublishDigestEditionInput extends DigestEditionDeliveryInput {
  copy: DigestEditionDeliveryInput["copy"] & { meta: string | null };
  inputData: unknown;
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

function unavailableSafetyContext(): DigestSafetyContext {
  return {
    status: "unavailable",
    expectedModel: "v9",
    identity: null,
    publishedAt: null,
    reason: "source-load-failed",
  };
}

function resolveDisposition(
  status: string,
  channel: { creds: unknown | null; required?: boolean } | null,
): DigestChannelDisposition {
  const classified = classifyDigestChannelStatus(status);
  return classified === "not-configured" && channel?.required && !channel.creds
    ? "terminal-unsent"
    : classified;
}

function recordTerminalChannelOutcome(
  kind: DigestKind,
  channel: "twitter" | "telegram",
  status: string,
  missingCredentialNames: readonly string[] = [],
): void {
  logWorkerEvent({
    scope: "handler",
    level: "error",
    event: "digest_channel_terminal_unsent",
    job: kind === "daily" ? "daily-digest" : "weekly-recap",
    provider: channel === "twitter" ? "twitter-api" : "telegram-api",
    message: `${kind} digest ${channel} delivery reached a terminal unsent state`,
    metadata: {
      channel,
      status,
      ...(missingCredentialNames.length > 0 ? { missingCredentialNames } : {}),
    },
  });
}

const count = z.number().int().nonnegative();
const TelegramInputSchema = z.object({
  stabilityIndex: z.object({ score: z.number(), band: z.string() }).nullish(),
  mintBurnFlows: z.object({ gaugeScore: z.number() }).nullish(),
  dewsStress: z.object({ bandCounts: z.object({ alert: count, warning: count, danger: count }) }).nullish(),
  standingConditions: z.array(DigestStandingConditionSchema).nullish(),
  dataNotes: z.array(z.string()).nullish(),
});

function telegramDetails(raw: unknown) {
  const input = TelegramInputSchema.safeParse(raw).data;
  const tape: string[] = [];
  const psi = input?.stabilityIndex;
  if (psi) tape.push(`PSI ${psi.score.toFixed(1)} ${psi.band}`);
  const gauge = input?.mintBurnFlows?.gaugeScore;
  if (gauge != null) tape.push(`Gauge ${gauge > 0 ? "+" : ""}${gauge.toFixed(1)}`);
  const counts = input?.dewsStress?.bandCounts;
  if (counts) tape.push(`${counts.alert + counts.warning + counts.danger} ALERT+`);
  const standing = input?.standingConditions?.slice(0, 5).map(({ symbol, ageDays, currentBps }) =>
    `${symbol} d${ageDays}${currentBps == null ? "" : ` ${currentBps > 0 ? "+" : ""}${currentBps}bps`}`,
  ).join(" · ");
  return { tape, standing, dataNotes: input?.dataNotes ?? [] };
}

const GradeTransitionEvidenceSchema = z.array(z.object({
  stablecoinId: z.string().min(1).optional(),
  symbol: z.string().min(1),
  toGrade: z.string().min(1),
})).nullish();

const DeliveryEvidenceSchema = z.object({
  safetyScores: z.object({ mentionedCoins: DigestMentionedCoinsSchema }).nullish(),
  gradeTransitions: GradeTransitionEvidenceSchema,
  weeklySignals: z.object({ topGradeTransitions: GradeTransitionEvidenceSchema }).nullish(),
});

function collectCitedSafetyCoins(data: z.infer<typeof DeliveryEvidenceSchema> | undefined): DigestMentionedCoins {
  if (!data) return [];
  const seen = new Set<string>();
  const coins: DigestMentionedCoins = [];
  const add = (coin: DigestMentionedCoins[number]) => {
    const key = `${coin.stablecoinId ?? coin.symbol.toUpperCase()}|${coin.grade}`;
    if (seen.has(key)) return;
    seen.add(key);
    coins.push(coin);
  };
  for (const coin of data.safetyScores?.mentionedCoins ?? []) add(coin);
  for (const row of data.gradeTransitions ?? []) {
    add({ ...(row.stablecoinId ? { stablecoinId: row.stablecoinId } : {}), symbol: row.symbol, grade: row.toGrade });
  }
  for (const row of data.weeklySignals?.topGradeTransitions ?? []) {
    add({ ...(row.stablecoinId ? { stablecoinId: row.stablecoinId } : {}), symbol: row.symbol, grade: row.toGrade });
  }
  return coins;
}

export async function deliverDigestEdition(
  input: DigestEditionDeliveryInput,
): Promise<DigestPublicationOutcome> {
  const job = input.kind === "daily" ? "daily-digest" : "weekly-recap";
  const map = input.safetyMap?.kind === "available" ? input.safetyMap : null;
  const mapCaptions = map && input.safetyContext?.status === "available"
    ? buildDigestSafetyMapCaptions(
        map.manifest.mapSummary,
        map.freshness,
        map.ageDays,
      )
    : null;
  const mapHook = map ? digestMapTweetHook(map.manifest.date, map.freshness) || null : null;
  const evidence = DeliveryEvidenceSchema.safeParse(input.inputData ?? {});
  const mentionedCoins = collectCitedSafetyCoins(evidence.data);
  const context = input.safetyContext ?? unavailableSafetyContext();
  const unbound = findUnboundDigestSafetyClaimMarkers(context, input.copy);
  const safetyGate = !evidence.success || unbound.length > 0
    ? "skipped: unbound-safety-copy"
    : context.reason === LEGACY_UNBOUND_DIGEST_SAFETY_REASON ? "skipped: stale-safety-identity" : null;
  if (safetyGate && !input.qualityGateStatus && (input.twitter?.creds || input.telegram?.creds)) {
    input.degradedReasons.push("unbound-safety-copy");
  }
  let replyStatus: DigestPublicationOutcome["replyStatus"];
  const wrapperEditorialAlerts: DigestPublicationOutcome["wrapperEditorialAlerts"] = {
    twitter: [],
    telegram: [],
  };

  if (!input.qualityGateStatus && input.twitter?.creds) {
    const renderedTweet = buildTweetText(
      input.copy.title,
      input.copy.text,
      input.editionNumber,
      mapHook,
      tryParseJson(input.copy.meta, { onFailure: () => undefined }) ?? undefined,
    );
    wrapperEditorialAlerts.twitter = scanTwitterDigestWrapper({
      rendered: renderedTweet,
      title: input.copy.title,
      editionNumber: input.editionNumber,
      mapHook,
    });
  }

  throwIfAborted(input.signal);
  await reportCronProgress(input.reportProgress, {
    stage: "twitter-delivery",
    message: `Delivering ${input.kind} digest to Twitter/X`,
    providerFamily: "twitter-api",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: { qualityGateStatus: input.qualityGateStatus },
  });
  if (wrapperEditorialAlerts.twitter.length > 0) {
    input.degradedReasons.push("twitter-editorial-style-wrapper");
    recordCronFailure(job, new Error("Twitter digest delivery wrapper failed editorial style gate"), {
      metadata: { channel: "twitter", findings: wrapperEditorialAlerts.twitter },
    });
  }
  const twitterGateStatus = input.qualityGateStatus ?? (input.twitter?.creds ? safetyGate : "skipped: no-creds")
    ?? (wrapperEditorialAlerts.twitter.length > 0 ? "skipped: editorial-style-wrapper" : null);
  const tweetStatus = twitterGateStatus ?? await runDigestChannelDelivery({
    db: input.db,
    circuitSource: CIRCUIT_SOURCE.TWITTER_API,
    creds: input.twitter?.creds ?? null,
    logPrefix: job,
    channelLabel: "Twitter",
    deliver: async (creds) => {
      if (input.safetyContext) {
        let safetyCheck;
        try {
          safetyCheck = await checkDigestSafetyContextForDelivery(
            input.db, input.safetyContext, input.signal, Math.floor(Date.now() / 1000), input.generatedAt, mentionedCoins,
          );
        } catch (error) {
          recordCronFailure(job, error, { metadata: { stage: "twitter-safety-context", fatal: false } });
          safetyCheck = { kind: "unavailable" as const };
        }
        if (safetyCheck.kind !== "ok") {
          const reason = safetyCheck.kind === "stale"
            ? "stale-safety-identity"
            : "safety-identity-unavailable";
          input.degradedReasons.push(reason);
          return `skipped: ${reason}`;
        }
      }
      if (!input.twitter) return "skipped: no-creds";
      try {
        const delivery = await deliverTwitterDigestWithLedger(
          input.db,
          input.twitter.markerKey,
          input.editionNumber,
          Math.floor(Date.now() / 1000),
          () => postDigestTweet(
            input.copy.title,
            input.copy.text,
            creds,
            input.editionNumber,
            map?.imageUrl ?? null,
            mapHook,
            tryParseJson(input.copy.meta, { onFailure: () => undefined }) ?? undefined,
            input.signal,
          ),
          input.signal,
        );
        if (delivery.status === "skipped") return `skipped: ${delivery.reason}`;
        const slug = input.kind === "weekly" ? `${input.digestDate}-weekly` : input.digestDate;
        try {
          await postDigestLinkReply(creds, delivery.post.tweetId, slug, input.signal);
          replyStatus = "sent";
        } catch {
          replyStatus = "failed";
          logWorkerEvent({ scope: "handler", level: "warn", event: "digest_twitter_reply_failed", job,
            message: "Digest posted without a confirmed link reply", metadata: { slug, tweetId: delivery.post.tweetId } });
        }
        return "ok";
      } catch (error) {
        if (error instanceof TwitterDigestLedgerPersistenceError) {
          input.degradedReasons.push("twitter-send-marker-write");
          recordCronFailure(job, error, { metadata: { stage: "twitter-send-marker-write" } });
          return "failed: twitter-send-marker-write";
        }
        throw error;
      }
    },
  });

  // Only proven pre-send holds can establish unsent evidence. Preserve any
  // earlier attempt, including uncertain outcomes, with INSERT OR IGNORE.
  if (input.twitter?.creds && (tweetStatus === "skipped: circuit-open" || tweetStatus === "queued: transport-control-unavailable"
    || tweetStatus === "skipped: stale-safety-identity" || tweetStatus === "skipped: safety-identity-unavailable")) {
    try {
      await queueTwitterDigestDelivery(input.db, input.twitter.markerKey, input.editionNumber,
        Math.floor(Date.now() / 1000), input.signal);
    } catch (error) {
      input.degradedReasons.push("twitter-send-marker-write");
      recordCronFailure(job, error, { metadata: { stage: "twitter-send-marker-write" } });
    }
  }

  throwIfAborted(input.signal);
  await reportCronProgress(input.reportProgress, {
    stage: "telegram-delivery",
    message: `Delivering ${input.kind} digest to Telegram`,
    providerFamily: "telegram-api",
    itemsDone: 0,
    itemsTotal: 1,
    metadata: {
      qualityGateStatus: input.qualityGateStatus,
      twitterStatus: tweetStatus,
    },
  });
  let telegramOutboxReady = false;
  if (!input.qualityGateStatus && !safetyGate && input.telegram?.creds) {
    const details = telegramDetails(input.inputData);
    const renderedTelegram = buildTelegramMessage(
      input.telegram.title ?? input.copy.title,
      input.copy.extended,
      input.telegram.routeDate ?? input.digestDate,
      input.editionNumber,
      input.telegram.appendixHtml ?? null,
      details,
    );
    wrapperEditorialAlerts.telegram = scanTelegramDigestWrapper({
      rendered: [renderedTelegram, mapCaptions?.telegramAppendixHtml].filter(Boolean).join("\n\n"),
      modelTitle: input.copy.title,
      modelExtended: input.copy.extended,
      cemeteryAppendixHtml: input.telegram.cemeteryAppendixHtml ?? null,
    });
    if (wrapperEditorialAlerts.telegram.length > 0) {
      input.degradedReasons.push("telegram-editorial-style-wrapper");
      recordCronFailure(job, new Error("Telegram digest delivery wrapper failed editorial style gate"), {
        metadata: { channel: "telegram", findings: wrapperEditorialAlerts.telegram },
      });
    } else {
      try {
        const enqueueResult = await enqueueTelegramDigestEdition(input.db, {
          editionKey: input.telegram.editionKey,
          digestKind: input.kind,
          digestGeneratedAt: input.generatedAt,
          targetChatId: input.telegram.creds.chatId,
          title: input.telegram.title ?? input.copy.title,
          extended: input.copy.extended,
          date: input.telegram.routeDate ?? input.digestDate,
          editionNumber: input.editionNumber,
          appendixHtml: input.telegram.appendixHtml ?? null,
          mapImageUrl: map?.imageUrl ?? null,
          mapDate: map?.manifest.date ?? null,
          details,
          mentionedCoins,
          caption: mapCaptions?.telegramAppendixHtml,
          successActions: input.telegram.successActions ?? [],
          safetyContext: context,
        }, input.signal);
        if (!enqueueResult.payloadMatched && enqueueResult.state !== "sent") {
          input.degradedReasons.push("telegram-outbox-payload-mismatch");
          recordCronFailure(job, new Error("Immutable Telegram digest edition differs"), {
            metadata: {
              stage: "telegram-outbox-payload-mismatch",
              editionKey: input.telegram.editionKey,
            },
          });
        }
        telegramOutboxReady = true;
      } catch (error) {
        input.degradedReasons.push("telegram-outbox-write");
        recordCronFailure(job, error, { metadata: { stage: "telegram-outbox-write" } });
      }
    }
  }
  const telegramGateStatus = input.qualityGateStatus ?? (input.telegram?.creds ? safetyGate : "skipped: no-creds")
    ?? (input.degradedReasons.includes("telegram-outbox-write") ? "failed: telegram-outbox-write" : null)
    ?? (wrapperEditorialAlerts.telegram.length > 0 ? "skipped: editorial-style-wrapper" : null);
  const telegramStatus = telegramGateStatus ?? await runTelegramDigestDeliveryWithPermit({
    db: input.db,
    creds: input.telegram?.creds ?? null,
    owner: job,
    editionKey: input.telegram?.editionKey ?? `${input.kind}:${input.digestDate}`,
    signal: input.signal,
    deliver: async (creds): Promise<string> => {
      if (!input.telegram || !telegramOutboxReady) {
        throw new Error("Telegram digest outbox was not persisted");
      }
      const delivery = await deliverTelegramDigestEdition(
        input.db,
        creds,
        input.telegram.editionKey,
        input.signal,
      );
      return mapTelegramDigestPermittedDelivery(delivery, {
        success: input.telegram.successStatus ?? "ok",
        alreadySent: input.telegram.alreadySentStatus ?? "skipped: already-sent",
      });
    },
  });

  const dispositions = {
    twitter: resolveDisposition(tweetStatus, input.twitter),
    telegram: resolveDisposition(telegramStatus, input.telegram),
  } satisfies Record<"twitter" | "telegram", DigestChannelDisposition>;
  if (dispositions.twitter === "terminal-unsent") {
    recordTerminalChannelOutcome(
      input.kind,
      "twitter",
      tweetStatus,
      input.twitter?.missingCredentialNames,
    );
  }
  if (dispositions.telegram === "terminal-unsent") {
    recordTerminalChannelOutcome(
      input.kind,
      "telegram",
      telegramStatus,
      input.telegram?.missingCredentialNames,
    );
  }
  return {
    editionNumber: input.editionNumber,
    tweetStatus,
    replyStatus,
    telegramStatus,
    dispositions,
    wrapperEditorialAlerts,
  };
}

/**
 * The one owner of the published daily edition number. Blocked editions never
 * reached readers, so they are excluded here exactly as they are excluded from
 * every public read; a second counter over a different row set silently gaps
 * the public series the first time a daily edition is quality-gate blocked.
 */
export async function resolveDailyDigestEditionNumber(db: D1Database, kind: DigestKind = "daily"): Promise<number | null> {
  const filter = kind === "weekly" ? `${DIGEST_META_TYPE_SQL} = 'weekly'` : NON_WEEKLY_DIGEST_SQL_FILTER;
  // SAFETY: both filters are hardcoded SQL fragments, not user input.
  const countResult = await db
    .prepare(
      `SELECT COUNT(*) as cnt FROM daily_digest WHERE (${filter}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})`,
    )
    .all<{ cnt: number }>();
  return countResult.results?.[0]?.cnt ?? null;
}

export async function publishDigestEdition(
  input: PublishDigestEditionInput,
): Promise<DigestPublicationOutcome> {
  await reportCronProgress(input.reportProgress, {
    stage: "persistence",
    message: `Persisting ${input.kind} digest row`,
    providerFamily: "d1",
    itemsDone: 0,
    itemsTotal: 1,
  });
  const storedMeta = input.qualityGateStatus
    ? markDigestMetaBlocked(input.copy.meta)
    : input.copy.meta;
  let stored = false;
  await insertDigestRecord({
    db: input.db,
    generatedAt: input.generatedAt,
    digestText: input.copy.text,
    digestTitle: input.copy.title || null,
    inputData: input.inputData,
    digestExtended: input.copy.extended || null,
    digestMeta: storedMeta,
    signal: input.signal,
    onStored: () => { stored = true; },
  });
  throwIfAborted(input.signal);

  let editionNumber = input.editionNumber;
  if (editionNumber == null && (input.kind === "daily" || input.telegram?.creds)) {
    try {
      editionNumber = await resolveDailyDigestEditionNumber(input.db, input.kind);
    } catch (error) {
      input.degradedReasons.push("edition-number-unavailable");
      recordCronFailure(input.kind === "daily" ? "daily-digest" : "weekly-recap", error, {
        metadata: { stage: "edition-number", fatal: false },
      });
    }
    throwIfAborted(input.signal);
  }

  const publication = await deliverDigestEdition({
    ...input,
    editionNumber,
  });
  publication.outputPublishedAt = stored && !input.qualityGateStatus ? input.generatedAt : null;
  return publication;
}

export async function buildDailyTelegramPublication(
  db: D1Database,
  digestDate: string,
  creds: TelegramCreds | null,
  missingCredentialNames: readonly string[] | undefined,
  degradedReasons: string[],
) {
  let appendices: PreparedTelegramDigestAppendices | null = null;
  if (creds) {
    try {
      appendices = await prepareTelegramDigestAppendices(db);
    } catch (error) {
      degradedReasons.push("telegram-appendix-state");
      recordCronFailure("daily-digest", error, { metadata: { stage: "telegram-appendix-state" } });
    }
  }
  const appendixSuffix = appendices?.metadata.hasAppendix
    ? `+appendix(cemetery=${appendices.metadata.cemeteryDetected},tracked=${appendices.metadata.trackedDetected},prelaunch=${appendices.metadata.preLaunchDetected},launched=${appendices.metadata.launchedDetected},frozen=${appendices.metadata.frozenDetected})`
    : "";
  return buildDigestTelegramPublication(creds, missingCredentialNames, {
    editionKey: `daily:${digestDate}`,
    appendixHtml: appendices?.appendixHtml ?? null,
    cemeteryAppendixHtml: appendices?.cemeteryAppendixHtml,
    successActions: appendices?.successActions ?? [],
    successStatus: `ok${appendixSuffix}`,
    alreadySentStatus: "skipped: already-sent",
  });
}

export function buildWeeklyTelegramPublication(
  date: string,
  creds: TelegramCreds | null,
  missing?: readonly string[],
) {
  return buildDigestTelegramPublication(creds, missing, {
    editionKey: `weekly:${date}`,
    routeDate: `${date}-weekly`,
    alreadySentStatus: "ok+already-sent",
  });
}

interface StoredDigestRow {
  generated_at: number;
  digest_title: string | null;
  digest_text: string;
  digest_extended: string | null;
  digest_meta: string | null;
  input_data: string | null;
}

export async function readStoredDigest(db: D1Database, kind: DigestKind, dayStart: number) {
  const kindFilter = kind === "daily" ? NON_WEEKLY_DIGEST_SQL_FILTER : `${DIGEST_META_TYPE_SQL} = 'weekly'`;
  return db.prepare(
    `SELECT generated_at, digest_text, digest_title, digest_extended, digest_meta, input_data FROM daily_digest
     WHERE generated_at >= ? AND generated_at < ? AND (${kindFilter})
       AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
     ORDER BY generated_at DESC, id DESC LIMIT 1`,
  ).bind(dayStart, dayStart + DAY_SECONDS).first<StoredDigestRow>();
}

/** Recover either channel from immutable copy, never invoking the model. */
export async function recoverDigestEdition(options: {
  db: D1Database;
  kind: DigestKind;
  row: StoredDigestRow;
  twitterCreds: TwitterCreds | null;
  telegramCreds: TelegramCreds | null;
  credentialDiagnostics?: DigestCredentialDiagnostics;
  safetyMap?: DigestSafetyMapResolution | null;
  signal?: AbortSignal;
  reportProgress?: CronProgressReporter;
}) {
  const { db, kind, row, twitterCreds, telegramCreds, credentialDiagnostics = {}, signal, reportProgress } = options;
  const digestDate = formatIsoDate(row.generated_at);
  const markerKey = kind === "daily" ? dailyTwitterMarkerKey(digestDate) : weeklyTwitterMarkerKey(digestDate);
  const editionKey = `${kind}:${digestDate}`;
  const priorTwitter = twitterCreds ? await readTwitterDigestDeliveryStatus(db, markerKey) : null;
  const priorTelegram = telegramCreds ? await readDigestTelegramOutboxState(db, editionKey) : null;
  throwIfAborted(signal);
  const needsTwitter = twitterCreds && priorTwitter == null;
  const needsTelegram = telegramCreds && priorTelegram == null;
  const inputData = parseJsonObject(row.input_data, `${kind}-digest:recovery`);
  const safetyContext = digestSafetyContextFromPersistedInput(inputData);
  const degradedReasons: string[] = [];
  const captured = parseDigestSafetyMapCapture(inputData?.safetyMap, "canonical");
  const safetyMap = needsTwitter || needsTelegram
    ? options.safetyMap ?? (captured && captured.imageUrl === `${SITE_ORIGIN}/safety-scores/map.png?date=${captured.manifest.date}`
      ? { ...captured, kind: "available" as const }
      : await resolveDigestSafetyMap(digestDate, Math.floor(Date.now() / 1000), signal))
    : null;
  const telegram = priorTelegram ? null : kind === "daily"
    ? await buildDailyTelegramPublication(db, digestDate, telegramCreds, credentialDiagnostics.telegramMissing, degradedReasons)
    : buildWeeklyTelegramPublication(digestDate, telegramCreds, credentialDiagnostics.telegramMissing);
  const delivery = await deliverDigestEdition({
    db, kind, generatedAt: row.generated_at, digestDate, inputData, safetyMap, safetyContext, degradedReasons,
    editionNumber: needsTwitter || needsTelegram ? await resolveDailyDigestEditionNumber(db, kind) : null,
    copy: {
      title: row.digest_title ?? "", text: row.digest_text, extended: row.digest_extended ?? row.digest_text, meta: row.digest_meta,
    },
    qualityGateStatus: null,
    twitter: priorTwitter ? null : buildDigestTwitterPublication(twitterCreds, markerKey, credentialDiagnostics.twitterMissing),
    telegram, signal, reportProgress,
  });
  const tweetStatus = priorTwitter ?? delivery.tweetStatus;
  const telegramStatus = priorTelegram
    ? `outbox-${await readDigestTelegramOutboxState(db, editionKey) ?? "execution_unknown"}`
    : delivery.telegramStatus;
  const dispositions = {
    twitter: priorTwitter ? classifyDigestChannelStatus(tweetStatus) : delivery.dispositions.twitter,
    telegram: priorTelegram ? classifyDigestChannelStatus(telegramStatus) : delivery.dispositions.telegram,
  };
  const channels = {
    twitter: { status: tweetStatus, disposition: dispositions.twitter, replyStatus: delivery.replyStatus ?? null },
    telegram: { status: telegramStatus, disposition: dispositions.telegram },
  };
  const deliveryComplete = !hasNonDeliveringDisposition(dispositions);
  logWorkerEvent({
    scope: "handler", level: deliveryComplete ? "info" : "warn",
    event: `${kind}_digest_delivery_resumed`, job: kind === "daily" ? "daily-digest" : "weekly-recap",
    message: "Checked delivery of stored digest", metadata: { digestDate, channels, deliveryComplete, degradedReasons },
  });
  return {
    tweetStatus, telegramStatus, channels, degradedReasons, deliveryComplete,
    alreadyDelivered: !needsTwitter && !needsTelegram && deliveryComplete && (!priorTelegram || priorTelegram === "sent"),
  };
}
