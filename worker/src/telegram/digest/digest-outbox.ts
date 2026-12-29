import { z } from "zod";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { recordOutcome, recordOutcomeSafe, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { executeAtomicBatch } from "../../lib/db";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { toErrorMessage } from "@shared/lib/error-utils";
import { parseJson } from "../../lib/json-parse";
import { fetchDigestMapPng } from "../../lib/digest-safety-map";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { sendPhotoBytesToChat, sendToChat, type SendToChatResult, type TelegramCreds } from "../delivery/telegram";
import { defaultDigestMapCaption, type RenderedTelegramMessage } from "./digest-message";
import { splitMessage } from "../common/alerts-formatting";
import {
  TRACKED_CONSUMED_CACHE_KEY,
  TRACKED_PENDING_CACHE_KEY,
  type TelegramDigestSuccessAction,
} from "./digest-appendices";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  DigestSafetyContextSchema,
  type DigestSafetyContext,
} from "@shared/types/digest";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  checkDigestSafetyContextForDelivery,
  findUnboundDigestSafetyClaimMarkers,
  DIGEST_DELIVERY_MAX_AGE_SEC,
  DigestMentionedCoinsSchema,
  type DigestMentionedCoins,
} from "../../lib/digest-safety-context";

export const TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC = 120;
const TELEGRAM_DIGEST_OUTBOX_DRAIN_LIMIT = 4;
const TELEGRAM_DIGEST_OUTBOX_SENT_RETENTION_SEC = 90 * 86_400;
/**
 * Operator-review window for retained terminal rows. `execution_unknown` /
 * `failed_permanent` rows updated within this window keep the
 * `telegram-digest-outbox-drain` surface degraded; older rows stay in the table
 * for audit (the runbook forbids resetting them) and remain visible through the
 * drain summary's all-time totals, but no longer degrade the surface.
 */
const TELEGRAM_DIGEST_OUTBOX_TERMINAL_REVIEW_SEC = 7 * 86_400;
const TELEGRAM_DIGEST_OUTBOX_MAX_SUCCESS_ACTIONS = 20;
const TELEGRAM_DIGEST_OUTBOX_MAX_BACKOFF_SEC = 60 * 60;
const SAFETY_MAP_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type TelegramDigestKind = "daily" | "weekly";
export type TelegramDigestMediaState = "none" | "pending" | "sent";
export type TelegramDigestOutboxState =
  | "pending"
  | "sending"
  | "sent"
  | "execution_unknown"
  | "failed_permanent";

/**
 * Retry budget for edition failures. A bot-wide token rejection bypasses it. An edition that keeps failing
 * retryably is terminalized as `failed_permanent` once it exhausts either
 * bound: the attempt bound counts claims, so a daily edition observes 12
 * retryable outcomes before the 13th terminalizes it, and the age bound is
 * measured from `digest_generated_at` so an edition that stopped being useful
 * cannot hold one of the four drain slots and its transport permits
 * indefinitely. Ambiguous (`execution_unknown`) editions never enter this path.
 */
const TELEGRAM_DIGEST_RETRY_BUDGET: Record<TelegramDigestKind, { maxAttempts: number; maxAgeSec: number }> = {
  daily: { maxAttempts: 12, maxAgeSec: DIGEST_DELIVERY_MAX_AGE_SEC },
  weekly: { maxAttempts: 12, maxAgeSec: DIGEST_DELIVERY_MAX_AGE_SEC },
};

interface TelegramDigestOutboxRow {
  edition_key: string;
  digest_kind: TelegramDigestKind;
  digest_generated_at: number;
  target_chat_id: string;
  payload_chunks_json: string;
  success_actions_json: string;
  safety_context_json: string;
  map_image_url: string | null;
  map_date: string | null;
  media_state: TelegramDigestMediaState;
  state: TelegramDigestOutboxState;
  next_chunk_index: number;
  attempts: number;
  next_attempt_at: number | null;
  delivery_owner: string | null;
  delivery_generation: number;
  delivery_claim_expires_at: number | null;
  last_error_class: string | null;
  last_status_code: number | null;
}

interface TelegramDigestOutboxClaim extends ParsedStoredEdition {
  row: TelegramDigestOutboxRow;
  owner: string;
  generation: number;
}

export interface EnqueueTelegramDigestEditionInput {
  editionKey: string;
  digestKind: TelegramDigestKind;
  digestGeneratedAt: number;
  targetChatId: string;
  message: RenderedTelegramMessage;
  mapImageUrl?: string | null;
  mapDate?: string | null;
  successActions?: readonly TelegramDigestSuccessAction[];
  safetyContext: DigestSafetyContext;
  mentionedCoins?: DigestMentionedCoins;
  caption?: string;
}

export interface EnqueueTelegramDigestEditionResult {
  created: boolean;
  payloadMatched: boolean;
  editionKey: string;
  state: TelegramDigestOutboxState;
  chunks: readonly string[];
}

export interface TelegramDigestDeliveryResult {
  editionKey: string;
  state: TelegramDigestOutboxState;
  outcome: "sent" | "pending" | "execution_unknown" | "failed_permanent" | "skipped";
  chunksSent: number;
  nextChunkIndex: number;
  chunkCount: number;
  errorClass: string | null;
  retryAfterSec: number | null;
}

export interface TelegramDigestOutboxDrainSummary {
  due: number;
  attempted: number;
  sent: number;
  pending: number;
  executionUnknown: number;
  failedPermanent: number;
  skipped: number;
  staleSendingReconciled: number;
  /** Terminal rows updated within the operator-review window; these degrade the drain surface. */
  retainedExecutionUnknown: number | null;
  retainedFailedPermanent: number | null;
  /** All-time retained terminal rows; audit visibility only, never degrades the drain surface. */
  retainedExecutionUnknownTotal: number | null;
  retainedFailedPermanentTotal: number | null;
  prunedSent: number;
}

function parseStringArray(raw: string, label: string): string[] {
  const result = parseJson(raw);
  if (!result.ok) throw new Error(`${label} must be valid JSON`);
  const parsed = result.value;
  if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return parsed;
}

function parseSuccessActions(raw: string): TelegramDigestSuccessAction[] {
  const result = parseJson(raw);
  if (!result.ok) throw new Error("Telegram digest success actions must be valid JSON");
  const parsed = result.value;
  if (
    !Array.isArray(parsed)
    || parsed.length > TELEGRAM_DIGEST_OUTBOX_MAX_SUCCESS_ACTIONS
    || !parsed.every((value) => (
      value != null
      && typeof value === "object"
      && typeof (value as { key?: unknown }).key === "string"
      && typeof (value as { value?: unknown }).value === "string"
    ))
  ) {
    throw new Error("Telegram digest success actions are invalid");
  }
  const actions = parsed as TelegramDigestSuccessAction[];
  for (const action of actions) {
    if (action.key === TRACKED_CONSUMED_CACHE_KEY) {
      parseStringArray(action.value, "Telegram digest consumed tracked IDs");
    }
  }
  return actions;
}

const StoredDeliveryContext = z.object({
  safetyContext: DigestSafetyContextSchema,
  mentionedCoins: DigestMentionedCoinsSchema.optional(),
  caption: z.string().optional(),
  appendixOffset: z.number().int().nonnegative().optional(),
}).strict();

// Chunk splitting closes and reopens tags, but preserves all rendered text.
function withoutTags(value: string): string {
  let out = "";
  let pos = 0;
  while (pos < value.length) {
    const open = value.indexOf("<", pos);
    if (open === -1) {
      out += value.slice(pos);
      break;
    }
    const close = value.indexOf(">", open + 1);
    if (close === -1) {
      out += value.slice(pos);
      break;
    }
    out += value.slice(pos, open);
    pos = close + 1;
  }
  return out;
}

function parseStoredSafetyContext(raw: string) {
  const result = parseJson(raw);
  if (!result.ok) throw new Error("Telegram digest safety context must be valid JSON");
  const legacy = DigestSafetyContextSchema.safeParse(result.value);
  if (legacy.success) return { safetyContext: legacy.data };
  const parsed = StoredDeliveryContext.safeParse(result.value);
  if (!parsed.success) throw new Error("Telegram digest safety context is invalid");
  return parsed.data;
}

interface ParsedStoredEdition {
  chunks: string[];
  successActions: TelegramDigestSuccessAction[];
  safetyContext: DigestSafetyContext;
  mentionedCoins?: DigestMentionedCoins;
  caption?: string;
  appendixOffset?: number;
}

/**
 * Delivery input is immutable and may predate the current reader. Parse it
 * before opening a send claim so a stored-format defect terminalizes as an
 * input verdict instead of an ambiguous external effect.
 */
function parseStoredEdition(row: TelegramDigestOutboxRow): ParsedStoredEdition {
  const chunks = parseStringArray(row.payload_chunks_json, "Telegram digest payload");
  if (!chunks.length || !Number.isInteger(row.next_chunk_index)
    || row.next_chunk_index < 0 || row.next_chunk_index > chunks.length) {
    throw new Error("Telegram digest chunk cursor is invalid");
  }
  if (row.media_state === "pending" && (!row.map_image_url || !row.map_date)) {
    throw new Error("Telegram digest pending media is invalid");
  }
  return {
    chunks,
    successActions: parseSuccessActions(row.success_actions_json),
    ...parseStoredSafetyContext(row.safety_context_json),
  };
}

function invalidStoredPayloadClass(error: unknown): string {
  return `invalid_stored_payload:${toErrorMessage(error).slice(0, 120)}`;
}

function createDeliveryOwner(): string {
  const cryptoObject = (globalThis as typeof globalThis & {
    crypto?: { randomUUID?: () => string };
  }).crypto;
  if (!cryptoObject?.randomUUID) {
    throw new Error("Web Crypto randomUUID is required for Telegram digest delivery ownership");
  }
  return `digest-${cryptoObject.randomUUID()}`;
}

function retryDelaySec(attempts: number, retryAfterSec: number | null): number {
  const exponential = Math.min(
    TELEGRAM_DIGEST_OUTBOX_MAX_BACKOFF_SEC,
    30 * (2 ** Math.max(0, Math.min(7, attempts - 1))),
  );
  return Math.max(exponential, retryAfterSec ?? 0);
}

async function loadEdition(
  db: D1Database,
  editionKey: string,
): Promise<TelegramDigestOutboxRow | null> {
  return runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT edition_key, digest_kind, digest_generated_at, target_chat_id,
                payload_chunks_json, success_actions_json, safety_context_json,
                map_image_url, map_date, media_state, state, next_chunk_index,
                attempts, next_attempt_at, delivery_owner, delivery_generation,
                delivery_claim_expires_at, last_error_class, last_status_code
           FROM telegram_digest_outbox
          WHERE edition_key = ?`,
      )
      .bind(editionKey)
      .first<TelegramDigestOutboxRow>(),
  );
}

export async function enqueueTelegramDigestEdition(
  db: D1Database,
  input: EnqueueTelegramDigestEditionInput,
  signal?: AbortSignal,
): Promise<EnqueueTelegramDigestEditionResult> {
  throwIfAborted(signal);
  if ((input.successActions?.length ?? 0) > TELEGRAM_DIGEST_OUTBOX_MAX_SUCCESS_ACTIONS) {
    throw new Error(
      `Telegram digest success actions exceed the ${TELEGRAM_DIGEST_OUTBOX_MAX_SUCCESS_ACTIONS} entry delivery limit`,
    );
  }
  const mapImageUrl = input.mapImageUrl ?? null;
  const mapDate = input.mapDate ?? null;
  if ((mapImageUrl == null) !== (mapDate == null)) {
    throw new Error("Telegram digest map image URL and map date must be provided together");
  }
  if (mapDate != null && !SAFETY_MAP_DATE_PATTERN.test(mapDate)) {
    throw new Error("Telegram digest map date must use YYYY-MM-DD");
  }
  const expectedImageUrl = mapDate == null
    ? null
    : `${SITE_ORIGIN}/safety-scores/map.png?date=${encodeURIComponent(mapDate)}`;
  if (mapImageUrl != null && mapImageUrl !== expectedImageUrl) {
    throw new Error("Telegram digest image URL must be the canonical dated Safety Score map");
  }
  const { html, appendixStart, title, extended } = input.message;
  const chunks = splitMessage(html);
  const payloadJson = JSON.stringify(chunks);
  const successActionsJson = JSON.stringify(input.successActions ?? []);
  const safetyContext = DigestSafetyContextSchema.parse(input.safetyContext);
  const unboundSafetyClaimMarkers = findUnboundDigestSafetyClaimMarkers(
    safetyContext,
    { title, extended },
  );
  if (unboundSafetyClaimMarkers.length > 0) {
    throw new Error(
      `Telegram digest copy has Safety Score claims without an identified publication (${unboundSafetyClaimMarkers.join(", ")})`,
    );
  }
  const safetyContextJson = JSON.stringify(StoredDeliveryContext.parse({
    appendixOffset: withoutTags(html.slice(0, appendixStart)).length,
    safetyContext,
    mentionedCoins: input.mentionedCoins,
    caption: input.caption,
  }));
  const nowSec = Math.floor(Date.now() / 1000);
  const insert = await runWithOverloadRetry(() =>
    db
      .prepare(
        `INSERT OR IGNORE INTO telegram_digest_outbox (
           edition_key, digest_kind, digest_generated_at, target_chat_id,
           payload_chunks_json, success_actions_json, safety_context_json,
           map_image_url, map_date, media_state, state, next_attempt_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .bind(
        input.editionKey,
        input.digestKind,
        input.digestGeneratedAt,
        input.targetChatId,
        payloadJson,
        successActionsJson,
        safetyContextJson,
        mapImageUrl,
        mapDate,
        mapImageUrl == null ? "none" : "pending",
        nowSec,
        nowSec,
        nowSec,
      )
      .run(),
    3,
    signal,
  );
  throwIfAborted(signal);
  const row = await loadEdition(db, input.editionKey);
  if (!row) throw new Error(`Telegram digest outbox insert was not confirmed (${input.editionKey})`);
  const payloadMatched = row.payload_chunks_json === payloadJson
    && row.success_actions_json === successActionsJson
    && row.safety_context_json === safetyContextJson
    && row.map_image_url === mapImageUrl
    && row.map_date === mapDate
    && row.target_chat_id === input.targetChatId;
  if (!payloadMatched) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "telegram_digest_immutable_edition_preserved", message: "Preserving immutable existing Telegram digest edition", metadata: { editionKey: input.editionKey } });
  }
  return {
    created: Number(insert.meta?.changes ?? 0) > 0,
    payloadMatched,
    editionKey: input.editionKey,
    state: row.state,
    chunks: parseStringArray(row.payload_chunks_json, "Telegram digest payload"),
  };
}

async function reconcileStaleSending(db: D1Database, nowSec: number): Promise<number> {
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `UPDATE telegram_digest_outbox
            SET state = CASE WHEN media_state != 'pending' AND json_valid(payload_chunks_json)
                  AND next_chunk_index = json_array_length(payload_chunks_json) THEN 'pending' ELSE 'execution_unknown' END,
                delivery_completed_at = COALESCE(delivery_completed_at, ?),
                delivery_claim_expires_at = NULL,
                last_error_class = COALESCE(last_error_class, 'delivery_owner_lost'),
                updated_at = ?
          WHERE state = 'sending'
            AND delivery_claim_expires_at IS NOT NULL
            AND delivery_claim_expires_at <= ?`,
      )
      .bind(nowSec, nowSec, nowSec)
      .run(),
  );
  return Number(result.meta?.changes ?? 0);
}

async function terminalizeUnclaimableEdition(
  db: D1Database,
  row: TelegramDigestOutboxRow,
  nowSec: number,
  errorClass: string,
): Promise<boolean> {
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `UPDATE telegram_digest_outbox
            SET state = 'failed_permanent',
                delivery_completed_at = ?,
                delivery_claim_expires_at = NULL,
                last_error_class = ?,
                last_status_code = NULL,
                updated_at = ?
          WHERE edition_key = ?
            AND state = 'pending'
            AND delivery_generation = ?`,
      )
      .bind(nowSec, errorClass, nowSec, row.edition_key, row.delivery_generation)
      .run(),
  );
  return Number(result.meta?.changes ?? 0) === 1;
}

// A replay after a lost D1 acknowledgement can report zero changes. Accept
// only our exact owner/generation and both intended delivery cursors.
async function confirmsWrite(
  db: D1Database,
  expected: TelegramDigestOutboxRow,
  changes?: number,
): Promise<boolean> {
  if (changes === 1) return true;
  const row = await loadEdition(db, expected.edition_key);
  return row?.state === expected.state && row.delivery_owner === expected.delivery_owner
    && row.delivery_generation === expected.delivery_generation
    && row.media_state === expected.media_state && row.next_chunk_index === expected.next_chunk_index;
}

type ClaimEditionResult =
  | { kind: "claimed"; claim: TelegramDigestOutboxClaim }
  | { kind: "not-claimable" }
  | { kind: "invalid-stored-payload"; errorClass: string };

async function claimEdition(
  db: D1Database,
  editionKey: string,
  nowSec: number,
  signal?: AbortSignal,
): Promise<ClaimEditionResult> {
  throwIfAborted(signal);
  const candidate = await loadEdition(db, editionKey);
  if (!candidate || candidate.state !== "pending") {
    return { kind: "not-claimable" };
  }
  let parsed: ParsedStoredEdition;
  try {
    parsed = parseStoredEdition(candidate);
  } catch (error) {
    // The row is immutable delivery input, not an external effect. Classify an
    // unreadable payload at the input boundary before any claim exists.
    const errorClass = invalidStoredPayloadClass(error);
    return await terminalizeUnclaimableEdition(db, candidate, nowSec, errorClass)
      ? { kind: "invalid-stored-payload", errorClass }
      : { kind: "not-claimable" };
  }
  if ((candidate.next_attempt_at ?? 0) > nowSec) {
    return { kind: "not-claimable" };
  }
  // Once the CAS starts, settle its outcome even if the lease is cancelled.
  throwIfAborted(signal);
  const owner = createDeliveryOwner();
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `UPDATE telegram_digest_outbox
            SET state = 'sending',
                delivery_owner = ?,
                delivery_generation = delivery_generation + 1,
                delivery_claimed_at = ?,
                delivery_started_at = ?,
                delivery_completed_at = NULL,
                delivery_claim_expires_at = ?,
                attempts = attempts + 1,
                last_error_class = NULL,
                last_status_code = NULL,
                updated_at = ?
          WHERE edition_key = ?
            AND state = 'pending'
            AND delivery_generation = ?
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
      )
      .bind(
        owner,
        nowSec,
        nowSec,
        nowSec + TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC,
        nowSec,
        editionKey,
        candidate.delivery_generation,
        nowSec,
      )
      .run(),
  );
  const row: TelegramDigestOutboxRow = {
    ...candidate,
    state: "sending",
    delivery_owner: owner,
    delivery_generation: candidate.delivery_generation + 1,
    attempts: candidate.attempts + 1,
  };
  if (!await confirmsWrite(db, row, result.meta?.changes)) return { kind: "not-claimable" };
  return {
    kind: "claimed",
    claim: {
      row,
      owner,
      generation: Number(row.delivery_generation),
      ...parsed,
    },
  };
}

type ClaimedDigestTransition =
  | { state: "execution_unknown"; transitionAt: number; updatedAt: number; confirmation: "ambiguity" }
  | { state: "pending"; transitionAt: number; updatedAt: number; confirmation: "retry" }
  | { state: "failed_permanent"; transitionAt: number; updatedAt: number; confirmation: "permanent failure" };

async function transitionClaimedDigestEdition(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  transition: ClaimedDigestTransition,
  errorClass: string,
  statusCode: number | null,
): Promise<void> {
  const transitionSql = transition.state === "pending"
    ? `state = 'pending',
                attempts = attempts - ${errorClass === "aborted_before_send" || errorClass === "auth_error" ? 1 : 0},
                next_attempt_at = ?,
                delivery_owner = NULL,
                delivery_claim_expires_at = NULL,
                last_error_class = ?,
                last_status_code = ?,
                updated_at = ?`
    : `state = '${transition.state}',
                delivery_completed_at = ?,
                delivery_claim_expires_at = NULL,
                last_error_class = ?,
                last_status_code = ?,
                updated_at = ?`;
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `UPDATE telegram_digest_outbox
            SET ${transitionSql}
          WHERE edition_key = ?
            AND state = 'sending'
            AND delivery_owner = ?
            AND delivery_generation = ?`,
      )
      .bind(
        transition.transitionAt,
        errorClass,
        statusCode,
        transition.updatedAt,
        claim.row.edition_key,
        claim.owner,
        claim.generation,
      )
      .run(),
  );
  if (!await confirmsWrite(db, {
    ...claim.row, state: transition.state, delivery_owner: transition.state === "pending" ? null : claim.owner,
  }, result.meta?.changes)) {
    throw new Error(`Telegram digest ${transition.confirmation} state was not confirmed (${claim.row.edition_key})`);
  }
}

async function markExecutionUnknown(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  nowSec: number,
  errorClass: string,
  statusCode: number | null,
): Promise<void> {
  return transitionClaimedDigestEdition(
    db,
    claim,
    { state: "execution_unknown", transitionAt: nowSec, updatedAt: nowSec, confirmation: "ambiguity" },
    errorClass,
    statusCode,
  );
}

async function bestEffortMarkExecutionUnknown(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  nowSec: number,
  errorClass: string,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `UPDATE telegram_digest_outbox
            SET state = 'execution_unknown',
                delivery_completed_at = COALESCE(delivery_completed_at, ?),
                delivery_claim_expires_at = NULL,
                last_error_class = COALESCE(last_error_class, ?),
                updated_at = ?
          WHERE edition_key = ?
            AND state = 'sending'
            AND delivery_owner = ?
            AND delivery_generation = ?`,
      )
      .bind(
        nowSec,
        errorClass,
        nowSec,
        claim.row.edition_key,
        claim.owner,
        claim.generation,
      )
      .run();
    if (Number(result.meta?.changes ?? 0) === 0) {
      logWorkerEvent({ scope: "lib", level: "error", event: "telegram_digest_ambiguity_persistence_lost", message: "Could not persist Telegram digest delivery ambiguity", metadata: { editionKey: claim.row.edition_key } });
    }
  } catch (error) {
    logWorkerEvent({ scope: "lib", level: "error", event: "telegram_digest_ambiguity_persistence_failed", message: "Failed to persist Telegram digest delivery ambiguity", error, metadata: { editionKey: claim.row.edition_key } });
  }
}

interface PendingRetryResolution {
  state: "pending" | "failed_permanent";
  errorClass: string;
}

/**
 * Return a claim to `pending`, unless the edition has exhausted its attempt or
 * age retry budget — then terminalize it as `failed_permanent` with an explicit
 * reason class instead of deferring it forever.
 */
async function returnToPending(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  nowSec: number,
  errorClass: string,
  statusCode: number | null,
  retryAfterSec: number | null,
): Promise<PendingRetryResolution> {
  const budget = TELEGRAM_DIGEST_RETRY_BUDGET[claim.row.digest_kind];
  const exhaustedClass = claim.row.attempts > budget.maxAttempts
    ? `retry_budget_exhausted:${errorClass}`
    : nowSec - claim.row.digest_generated_at >= budget.maxAgeSec
      ? `edition_age_exceeded:${errorClass}`
      : null;
  if (exhaustedClass != null) {
    await markPermanentFailure(db, claim, nowSec, exhaustedClass, statusCode);
    return { state: "failed_permanent", errorClass: exhaustedClass };
  }
  const delaySec = retryDelaySec(claim.row.attempts, retryAfterSec);
  await transitionClaimedDigestEdition(
    db,
    claim,
    { state: "pending", transitionAt: nowSec + delaySec, updatedAt: nowSec, confirmation: "retry" },
    errorClass,
    statusCode,
  );
  return { state: "pending", errorClass };
}

async function markPermanentFailure(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  nowSec: number,
  errorClass: string,
  statusCode: number | null,
): Promise<void> {
  return transitionClaimedDigestEdition(
    db,
    claim,
    { state: "failed_permanent", transitionAt: nowSec, updatedAt: nowSec, confirmation: "permanent failure" },
    errorClass,
    statusCode,
  );
}

async function advanceAcceptedChunk(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  chunkIndex: number,
  nowSec: number,
): Promise<void> {
  try {
    const result = await runWithOverloadRetry(() =>
      db
        .prepare(
          `UPDATE telegram_digest_outbox
              SET next_chunk_index = ?,
                  delivery_claim_expires_at = ?,
                  updated_at = ?
            WHERE edition_key = ?
              AND state = 'sending'
              AND delivery_owner = ?
              AND delivery_generation = ?
              AND next_chunk_index = ?`,
        )
        .bind(
          chunkIndex + 1,
          nowSec + TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC,
          nowSec,
          claim.row.edition_key,
          claim.owner,
          claim.generation,
          chunkIndex,
        )
        .run(),
    );
    if (!await confirmsWrite(db, { ...claim.row, next_chunk_index: chunkIndex + 1 }, result.meta?.changes)) {
      throw new Error("owner or cursor changed");
    }
    claim.row.next_chunk_index = chunkIndex + 1;
  } catch (error) {
    await bestEffortMarkExecutionUnknown(
      db,
      claim,
      nowSec,
      `accepted_chunk_persistence_failed:${toErrorMessage(error).slice(0, 120)}`,
    );
    throw error;
  }
}

async function advanceAcceptedMedia(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  nowSec: number,
): Promise<void> {
  try {
    const result = await runWithOverloadRetry(() =>
      db
        .prepare(
          `UPDATE telegram_digest_outbox
              SET media_state = 'sent',
                  delivery_claim_expires_at = ?,
                  updated_at = ?
            WHERE edition_key = ?
              AND state = 'sending'
              AND delivery_owner = ?
              AND delivery_generation = ?
              AND media_state = 'pending'`,
        )
        .bind(
          nowSec + TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC,
          nowSec,
          claim.row.edition_key,
          claim.owner,
          claim.generation,
        )
        .run(),
    );
    if (!await confirmsWrite(db, { ...claim.row, media_state: "sent" }, result.meta?.changes)) {
      throw new Error("owner or media state changed");
    }
    claim.row.media_state = "sent";
  } catch (error) {
    await bestEffortMarkExecutionUnknown(
      db,
      claim,
      nowSec,
      `accepted_media_persistence_failed:${toErrorMessage(error).slice(0, 120)}`,
    );
    throw error;
  }
}

async function finalizeSentEdition(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  nowSec: number,
): Promise<void> {
  const eligibilityPredicate = `edition_key = ?
            AND state = 'sending'
            AND delivery_owner = ?
            AND delivery_generation = ?
            AND media_state IN ('none', 'sent')
            AND next_chunk_index = ?`;
  const eligibilityBindings = [
    claim.row.edition_key,
    claim.owner,
    claim.generation,
    claim.chunks.length,
  ] as const;
  // Side effects leave this predicate unchanged until the last, terminal CAS.
  const eligibleEdition = `EXISTS (
    SELECT 1 FROM telegram_digest_outbox WHERE ${eligibilityPredicate}
  )`;
  // Legacy replacements lack an announced-ID baseline; retain notices for a safe repeat.
  const statements = claim.successActions.filter((action) => action.key !== TRACKED_PENDING_CACHE_KEY).map((action) => {
    if (action.key === TRACKED_CONSUMED_CACHE_KEY) {
      return db.prepare(
        `INSERT INTO cache (key, value, updated_at)
         SELECT ?, (
           SELECT CASE
             WHEN NOT json_valid(pending.value) THEN pending.value
             WHEN json_type(pending.value) != 'array'
               OR EXISTS (SELECT 1 FROM json_each(pending.value) WHERE type != 'text')
             THEN pending.value
             ELSE (SELECT json_group_array(value) FROM json_each(pending.value)
               WHERE value NOT IN (SELECT value FROM json_each(?)))
           END
           FROM (SELECT COALESCE((SELECT value FROM cache WHERE key = ?), '[]') AS value) pending
         ), ? WHERE ${eligibleEdition}
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           updated_at = CASE WHEN cache.value = excluded.value THEN cache.updated_at ELSE excluded.updated_at END
         RETURNING CASE
           WHEN NOT json_valid(value) THEN 1
           WHEN json_type(value) != 'array'
             OR EXISTS (SELECT 1 FROM json_each(cache.value) WHERE type != 'text') THEN 1
           ELSE 0 END AS pending_invalid`,
      ).bind(TRACKED_PENDING_CACHE_KEY, action.value, TRACKED_PENDING_CACHE_KEY, nowSec, ...eligibilityBindings);
    }
    return db
      .prepare(
        `INSERT INTO cache (key, value, updated_at)
         SELECT ?, ?, ? WHERE ${eligibleEdition}
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(action.key, action.value, nowSec, ...eligibilityBindings);
  });
  statements.push(
    db
      .prepare(
        `UPDATE telegram_digest_outbox
            SET state = 'sent',
                next_attempt_at = NULL,
                delivery_completed_at = ?,
                delivery_claim_expires_at = NULL,
                last_error_class = NULL,
                last_status_code = 200,
                updated_at = ?
          WHERE ${eligibilityPredicate}`,
      )
      .bind(
        nowSec,
        nowSec,
        ...eligibilityBindings,
      ),
  );
  let results: D1Result[];
  try {
    results = await executeAtomicBatch(db, statements, { returnResults: true });
  } catch (error) {
    await bestEffortMarkExecutionUnknown(
      db,
      claim,
      nowSec,
      `accepted_edition_persistence_failed:${toErrorMessage(error).slice(0, 120)}`,
    );
    throw error;
  }
  const failedStrictStatementIndex = results.findIndex((result) => Number(result.meta?.changes ?? 0) !== 1);
  // This confirms the result; safety comes from the identical SQL guards, not
  // from an exception after the batch has already committed.
  if (results.length !== statements.length || failedStrictStatementIndex !== -1) {
    if (results.length === statements.length && results.every((result) => result.meta?.changes === 0)
      && await confirmsWrite(db, { ...claim.row, state: "sent" })) return;
    throw new Error(
      `terminal batch strict statement failed (${results.length}/${statements.length} results, index ${failedStrictStatementIndex})`,
    );
  }
  if (results.some((result) => result.results?.some((row) => row != null && typeof row === "object"
    && "pending_invalid" in row && row.pending_invalid === 1))) {
    logWorkerEvent({ scope: "lib", level: "warn", event: "telegram_digest_pending_unavailable", message: "Preserved invalid tracked announcement queue during digest finalization", metadata: { editionKey: claim.row.edition_key, reason: "invalid_tracked_pending" } });
  }
}

function buildDeliveryResult(
  claim: TelegramDigestOutboxClaim,
  state: TelegramDigestOutboxState,
  outcome: TelegramDigestDeliveryResult["outcome"],
  params: {
    chunksSent: number;
    nextChunkIndex: number;
    errorClass?: string | null;
    retryAfterSec?: number | null;
  },
): TelegramDigestDeliveryResult {
  return {
    editionKey: claim.row.edition_key,
    state,
    outcome,
    chunksSent: params.chunksSent,
    nextChunkIndex: params.nextChunkIndex,
    chunkCount: claim.chunks.length,
    errorClass: params.errorClass ?? null,
    retryAfterSec: params.retryAfterSec ?? null,
  };
}

function preConnectRetryableMediaFailure(
  errorClass: "network" | "timeout",
): SendToChatResult {
  return {
    ok: false,
    blocked: false,
    retryable: true,
    permanentFailure: false,
    statusCode: null,
    errorClass,
    delivery: "retryable_failure",
    retryAfterSec: null,
    definitelyUnsent: true,
  };
}

async function releaseAbortedClaim(db: D1Database, claim: TelegramDigestOutboxClaim): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await transitionClaimedDigestEdition(db, claim,
    { state: "pending", transitionAt: now, updatedAt: now, confirmation: "retry" }, "aborted_before_send", null);
}

async function transitionFailedDigestSend(
  db: D1Database,
  claim: TelegramDigestOutboxClaim,
  completedAt: number,
  result: SendToChatResult,
  chunksSent: number,
  nextChunkIndex: number,
): Promise<TelegramDigestDeliveryResult> {
  const transportErrorClass = result.errorClass ?? "unknown";
  let state: "execution_unknown" | "pending" | "failed_permanent";
  let errorClass: string = transportErrorClass;
  // Only a positively unsent request may retry; any other status-less failure
  // may have been accepted and stays fenced for operator review.
  if (result.statusCode == null && !result.definitelyUnsent) {
    await markExecutionUnknown(db, claim, completedAt, transportErrorClass, null);
    state = "execution_unknown";
  } else if (transportErrorClass === "auth_error") {
    state = "pending";
    await transitionClaimedDigestEdition(db, claim, {
      state, transitionAt: completedAt + retryDelaySec(claim.row.attempts, null), updatedAt: completedAt, confirmation: "retry",
    }, errorClass, result.statusCode);
    await recordOutcome(db, CIRCUIT_SOURCE.TELEGRAM_API, false, { openImmediately: true });
  } else if (result.retryable) {
    const retry = await returnToPending(
      db,
      claim,
      completedAt,
      transportErrorClass,
      result.statusCode,
      result.retryAfterSec,
    );
    state = retry.state;
    errorClass = retry.errorClass;
  } else {
    await markPermanentFailure(db, claim, completedAt, transportErrorClass, result.statusCode);
    state = "failed_permanent";
  }
  return buildDeliveryResult(claim, state, state, {
    chunksSent,
    nextChunkIndex,
    errorClass,
    retryAfterSec: state === "pending" ? result.retryAfterSec : null,
  });
}

export async function deliverTelegramDigestEdition(
  db: D1Database,
  creds: TelegramCreds,
  editionKey: string,
  signal?: AbortSignal,
  reconciled = false,
): Promise<TelegramDigestDeliveryResult> {
  throwIfAborted(signal);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!reconciled) await reconcileStaleSending(db, nowSec);
  const claimResult = await claimEdition(db, editionKey, nowSec, signal);
  if (claimResult.kind === "invalid-stored-payload") {
    return {
      editionKey,
      state: "failed_permanent",
      outcome: "failed_permanent",
      chunksSent: 0,
      nextChunkIndex: 0,
      chunkCount: 0,
      errorClass: claimResult.errorClass,
      retryAfterSec: null,
    };
  }
  if (claimResult.kind === "not-claimable") {
    const row = await loadEdition(db, editionKey);
    if (!row) throw new Error(`Telegram digest outbox edition is missing (${editionKey})`);
    let chunkCount = 0;
    try {
      chunkCount = parseStringArray(row.payload_chunks_json, "Telegram digest payload").length;
    } catch (error) {
      // A terminal row may already carry an unreadable payload; report the
      // stored state instead of throwing from a non-delivery path.
      logWorkerEvent({ scope: "lib", level: "warn", event: "telegram_digest_stored_payload_invalid", message: "Stored Telegram digest edition payload cannot be read", error, metadata: { editionKey } });
    }
    return {
      editionKey,
      state: row.state,
      outcome: "skipped",
      chunksSent: 0,
      nextChunkIndex: row.next_chunk_index,
      chunkCount,
      errorClass: row.last_error_class,
      retryAfterSec: null,
    };
  }
  const claim = claimResult.claim;
  if (claim.row.next_chunk_index === claim.chunks.length && claim.row.media_state !== "pending") {
    await finalizeSentEdition(db, claim, nowSec);
    return buildDeliveryResult(claim, "sent", "sent", { chunksSent: 0, nextChunkIndex: claim.chunks.length });
  }
  async function beforeSend() {
    if (!signal?.aborted) return;
    await releaseAbortedClaim(db, claim);
    throwIfAborted(signal);
  }

  if (claim.row.target_chat_id !== creds.chatId) {
    await markPermanentFailure(db, claim, nowSec, "target_chat_mismatch", null);
    return buildDeliveryResult(claim, "failed_permanent", "failed_permanent", {
      chunksSent: 0,
      nextChunkIndex: claim.row.next_chunk_index,
      errorClass: "target_chat_mismatch",
    });
  }

  // Deployment notices can contain "grade" in a coin name. New editions
  // retain the exact boundary even when a chunk splits a heading. Legacy
  // rows used standalone bold headings before each appendix.
  const storedText = withoutTags(claim.chunks.join(""));
  const storedCopy = claim.appendixOffset == null
    ? storedText.split(/\n\n(?:Tracking Changes|Launched|New Cemetery Entries|Newly Frozen Stablecoins)\n/, 1)[0]
    : storedText.slice(0, claim.appendixOffset);
  const unboundSafetyClaimMarkers = findUnboundDigestSafetyClaimMarkers(
    claim.safetyContext,
    { extended: storedCopy },
  );
  if (unboundSafetyClaimMarkers.length > 0) {
    const errorClass = `unbound_safety_copy:${unboundSafetyClaimMarkers.join(",")}`;
    await markPermanentFailure(db, claim, nowSec, errorClass, null);
    return buildDeliveryResult(claim, "failed_permanent", "failed_permanent", {
      chunksSent: 0,
      nextChunkIndex: claim.row.next_chunk_index,
      errorClass,
    });
  }

  let safetyCheck;
  try {
    throwIfAborted(signal);
    safetyCheck = await checkDigestSafetyContextForDelivery(
      db, claim.safetyContext, signal, nowSec, claim.row.digest_generated_at, claim.mentionedCoins,
    );
    throwIfAborted(signal);
  } catch (error) {
    if (signal?.aborted || (error && typeof error === "object" && "name" in error && error.name === "AbortError")) {
      await releaseAbortedClaim(db, claim);
      rethrowIfAborted(error, signal);
    }
    const retry = await returnToPending(
      db,
      claim,
      nowSec,
      `safety_identity_check_failed:${toErrorMessage(error).slice(0, 120)}`,
      null,
      null,
    );
    return buildDeliveryResult(claim, retry.state, retry.state, {
      chunksSent: 0,
      nextChunkIndex: claim.row.next_chunk_index,
      errorClass: retry.errorClass,
    });
  }

  if (safetyCheck.kind === "stale") {
    await markPermanentFailure(db, claim, nowSec, `stale_safety_identity:${safetyCheck.reason}`, null);
    return buildDeliveryResult(claim, "failed_permanent", "failed_permanent", {
      chunksSent: 0,
      nextChunkIndex: claim.row.next_chunk_index,
      errorClass: `stale_safety_identity:${safetyCheck.reason}`,
    });
  }
  if (safetyCheck.kind === "unavailable") {
    const retry = await returnToPending(
      db,
      claim,
      nowSec,
      `safety_identity_unavailable:${safetyCheck.reason}`,
      null,
      null,
    );
    return buildDeliveryResult(claim, retry.state, retry.state, {
      chunksSent: 0,
      nextChunkIndex: claim.row.next_chunk_index,
      errorClass: retry.errorClass,
    });
  }

  let chunksSent = 0;
  for (let chunkIndex = claim.row.next_chunk_index; chunkIndex < claim.chunks.length; chunkIndex++) {
    await beforeSend();
    const chunk = claim.chunks[chunkIndex]!;
    const result = await sendToChat(
      claim.row.target_chat_id,
      chunk,
      creds.botToken,
      { signal, ...(claim.row.map_image_url ? { linkPreviewOptions: { is_disabled: true } } : {}) },
    );
    const completedAt = Math.floor(Date.now() / 1000);
    if (result.ok) {
      await advanceAcceptedChunk(db, claim, chunkIndex, completedAt);
      // One accepted request proves recovery, even if a later chunk must retry.
      if (chunksSent === 0) await recordOutcomeSafe(db, CIRCUIT_SOURCE.TELEGRAM_API, true);
      chunksSent++;
      continue;
    }

    return transitionFailedDigestSend(db, claim, completedAt, result, chunksSent, chunkIndex);
  }

  if (claim.row.media_state === "pending" && claim.row.map_image_url) {
    await beforeSend();
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await fetchDigestMapPng(claim.row.map_image_url, signal);
    } catch (error) {
      await beforeSend();
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      logWorkerEvent({ scope: "lib", level: "warn", event: "telegram_digest_map_fetch_failed",
        message: "Map download failed before Telegram upload", error, metadata: { editionKey } });
      return transitionFailedDigestSend(db, claim, Math.floor(Date.now() / 1000),
        preConnectRetryableMediaFailure(timeout ? "timeout" : "network"), chunksSent, claim.row.next_chunk_index);
    }
    await beforeSend();
    const photoResult = await sendPhotoBytesToChat(
      claim.row.target_chat_id,
      { bytes, filename: `safety-map-${claim.row.map_date}.png`, contentType: "image/png" },
      claim.caption ?? defaultDigestMapCaption(claim.row.map_date!),
      creds.botToken,
      { signal, disableNotification: true },
    );
    const completedAt = Math.floor(Date.now() / 1000);
    if (!photoResult.ok) {
      return transitionFailedDigestSend(db, claim, completedAt, photoResult, chunksSent, claim.row.next_chunk_index);
    }
    await advanceAcceptedMedia(db, claim, completedAt);
    if (chunksSent === 0) await recordOutcomeSafe(db, CIRCUIT_SOURCE.TELEGRAM_API, true);
  }

  const completedAt = Math.floor(Date.now() / 1000);
  await finalizeSentEdition(db, claim, completedAt);
  return buildDeliveryResult(claim, "sent", "sent", {
    chunksSent,
    nextChunkIndex: claim.chunks.length,
  });
}

async function listDueEditionKeys(
  db: D1Database,
  nowSec: number,
  limit: number,
): Promise<string[]> {
  const result = await runWithOverloadRetry(() =>
    db
      .prepare(
        `SELECT edition_key
           FROM telegram_digest_outbox
          WHERE state = 'pending'
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY next_attempt_at ASC, created_at ASC
          LIMIT ?`,
      )
      .bind(nowSec, limit)
      .all<{ edition_key: string }>(),
  );
  return (result.results ?? []).map((row) => row.edition_key);
}

interface TelegramDigestOutboxTerminalCounts {
  execution_unknown_review_count: number;
  failed_permanent_review_count: number;
  execution_unknown_total_count: number;
  failed_permanent_total_count: number;
}

async function countTerminalRows(
  db: D1Database,
  nowSec: number,
): Promise<TelegramDigestOutboxTerminalCounts> {
  const reviewCutoffSec = nowSec - TELEGRAM_DIGEST_OUTBOX_TERMINAL_REVIEW_SEC;
  return (await db
    .prepare(
      `SELECT
         SUM(CASE WHEN state = 'execution_unknown' AND updated_at >= ? THEN 1 ELSE 0 END) AS execution_unknown_review_count,
         SUM(CASE WHEN state = 'failed_permanent' AND updated_at >= ? THEN 1 ELSE 0 END) AS failed_permanent_review_count,
         SUM(CASE WHEN state = 'execution_unknown' THEN 1 ELSE 0 END) AS execution_unknown_total_count,
         SUM(CASE WHEN state = 'failed_permanent' THEN 1 ELSE 0 END) AS failed_permanent_total_count
       FROM telegram_digest_outbox
       WHERE state IN ('execution_unknown', 'failed_permanent')`,
    )
    .bind(reviewCutoffSec, reviewCutoffSec)
    .first<TelegramDigestOutboxTerminalCounts>()) ?? {
      execution_unknown_review_count: 0,
      failed_permanent_review_count: 0,
      execution_unknown_total_count: 0,
      failed_permanent_total_count: 0,
    };
}

async function pruneSentRows(db: D1Database, nowSec: number): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM telegram_digest_outbox
        WHERE edition_key IN (
          SELECT edition_key
            FROM telegram_digest_outbox
           WHERE state = 'sent' AND updated_at < ?
           ORDER BY updated_at ASC
           LIMIT 50
        )`,
    )
    .bind(nowSec - TELEGRAM_DIGEST_OUTBOX_SENT_RETENTION_SEC)
    .run();
  return Number(result.meta?.changes ?? 0);
}

export async function drainTelegramDigestOutbox(
  db: D1Database,
  creds: TelegramCreds,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<TelegramDigestOutboxDrainSummary> {
  const nowSec = Math.floor(Date.now() / 1000);
  const staleSendingReconciled = await reconcileStaleSending(db, nowSec);
  const editionKeys = await listDueEditionKeys(
    db,
    nowSec,
    Math.max(1, Math.min(TELEGRAM_DIGEST_OUTBOX_DRAIN_LIMIT, options.limit ?? TELEGRAM_DIGEST_OUTBOX_DRAIN_LIMIT)),
  );
  const summary: TelegramDigestOutboxDrainSummary = {
    due: editionKeys.length,
    attempted: 0,
    sent: 0,
    pending: 0,
    executionUnknown: 0,
    failedPermanent: 0,
    skipped: 0,
    staleSendingReconciled,
    retainedExecutionUnknown: null,
    retainedFailedPermanent: null,
    retainedExecutionUnknownTotal: null,
    retainedFailedPermanentTotal: null,
    prunedSent: 0,
  };
  // The shared Telegram API circuit gates
  // every send; while it is open, due editions stay queued.
  const transportAllowed = editionKeys.length > 0 && await shouldAttemptFetch(db, CIRCUIT_SOURCE.TELEGRAM_API);
  if (!transportAllowed) summary.skipped = editionKeys.length;
  for (const editionKey of transportAllowed ? editionKeys : []) {
    throwIfAborted(options.signal);
    const result = await deliverTelegramDigestEdition(db, creds, editionKey, options.signal, true);
    summary.attempted++;
    if (result.outcome === "sent") summary.sent++;
    else if (result.outcome === "pending") summary.pending++;
    else if (result.outcome === "execution_unknown") summary.executionUnknown++;
    else if (result.outcome === "failed_permanent") summary.failedPermanent++;
    else summary.skipped++;
    if (result.outcome === "pending" && result.errorClass === "auth_error") {
      summary.skipped += editionKeys.length - summary.attempted;
      break;
    }
  }
  const maintenanceDue = nowSec % 3600 < CRON_SCHEDULE_CADENCES.digestTriggerPoll.intervalSec;
  if (!maintenanceDue && !editionKeys.length && !staleSendingReconciled) return summary;
  const terminal = await countTerminalRows(db, nowSec);
  summary.retainedExecutionUnknown = Number(terminal.execution_unknown_review_count ?? 0);
  summary.retainedFailedPermanent = Number(terminal.failed_permanent_review_count ?? 0);
  summary.retainedExecutionUnknownTotal = Number(terminal.execution_unknown_total_count ?? 0);
  summary.retainedFailedPermanentTotal = Number(terminal.failed_permanent_total_count ?? 0);
  summary.prunedSent = await pruneSentRows(db, nowSec);
  return summary;
}
