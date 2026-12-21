import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { parseRetryAfterSeconds } from "@shared/lib/retry-after";
import { cancelResponseBodyQuietly, readResponseTextBoundedWithSignal } from "../../lib/response-body";
import { parseJsonObject } from "../../lib/json-parse";
import { escapeHtml } from "../common/html";
import { logTelegramEvent } from "../common/log";
import {
  classifyTelegramCaughtFailure,
  classifyTelegramRejectionReason,
  classifyTelegramResponseFailure,
  type TelegramTransportErrorClass,
} from "./transport-errors";

export interface TelegramCreds {
  botToken: string;
  chatId: string;
}

/** Telegram Bot API inline keyboard button shape. */
export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
}

/** Telegram Bot API inline keyboard markup. */
export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

/** Telegram Bot API force-reply markup. */
export interface ForceReplyMarkup {
  force_reply: true;
  input_field_placeholder?: string;
  selective?: boolean;
}

export interface TelegramBotApiPostOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Everything before `fetch`: a throw here proves the request never left the Worker. */
function buildTelegramBotApiRequest(
  botToken: string,
  method: string,
  payload: unknown,
  options: TelegramBotApiPostOptions,
): [string, RequestInit] {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 10_000)])
    : AbortSignal.timeout(options.timeoutMs ?? 10_000);
  if (payload instanceof FormData) {
    return [`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      body: payload,
      signal,
    }];
  }
  return [`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  }];
}

export async function postTelegramBotApi(
  botToken: string,
  method: string,
  payload: unknown,
  options: TelegramBotApiPostOptions = {},
): Promise<Response> {
  return fetch(...buildTelegramBotApiRequest(botToken, method, payload, options));
}

export { escapeHtml } from "../common/html";


/**
 * Render the model-owned digest body. A `Standing:` paragraph is lifted into
 * the expandable blockquote, so callers that mask model copy must use these
 * spans rather than the unrendered extended text.
 */
export function renderTelegramDigestBody(extended: string): { bodyHtml: string; standingHtml: string } {
  const extendedSections = extended.split("\n\n");
  let standingLine: string | null = null;
  const editorialSections: string[] = [];
  for (const section of extendedSections) {
    const trimmed = section.trim();
    if (standingLine == null && /^Standing: [^\n]+$/.test(trimmed)) {
      standingLine = trimmed;
    } else {
      editorialSections.push(section);
    }
  }
  return {
    bodyHtml: escapeHtml(editorialSections.join("\n\n")).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"),
    standingHtml: standingLine == null
      ? ""
      : `<blockquote expandable>${escapeHtml(standingLine)}</blockquote>`,
  };
}

export interface DigestTelegramDetails {
  tape?: readonly string[];
  dataNotes?: readonly string[];
  standing?: string;
}

export function buildTelegramMessage(
  title: string,
  extended: string,
  date: string,
  editionNumber?: number | null,
  appendixHtml?: string | null,
  details?: DigestTelegramDetails | null,
): string {
  // Escape HTML first, then convert markdown bold **text** to <b>text</b>
  const { bodyHtml: body, standingHtml: standing } = renderTelegramDigestBody(extended);
  const weekly = date.endsWith("-weekly");
  const label = weekly ? "Weekly Recap" : "Daily";
  const tape = [editionNumber ? `${label} #${editionNumber}` : weekly ? label : "", ...(details?.tape ?? [])]
    .filter(Boolean).join(" · ");
  const notes = details?.dataNotes?.filter(Boolean).join("\n");
  const sections = [
    `<b>${escapeHtml(title)}</b>${tape ? `\n${escapeHtml(tape)}` : ""}`,
    body,
    notes ? `<blockquote expandable><b>Data notes</b>\n${escapeHtml(notes)}</blockquote>` : "",
    details?.standing ? `<blockquote expandable><b>Standing</b>\n${escapeHtml(details.standing)}</blockquote>` : standing,
    appendixHtml ?? "",
    `<a href="${SITE_ORIGIN}/digest/${date}/">Read on Pharos →</a>`,
  ].filter((section) => section.trim().length > 0);
  return sections.join("\n\n");
}

/**
 * Telegram `link_preview_options` payload (Bot API 7.0+, Mar 2024).
 * Replaces the older `disable_web_page_preview` flag with a richer object.
 * When both are provided to `sendToChat`, `linkPreviewOptions` wins because
 * the Bot API ignores `disable_web_page_preview` whenever `link_preview_options`
 * is present.
 */
export interface LinkPreviewOptions {
  /** `true` disables previews entirely. */
  is_disabled?: boolean;
  /** Optional URL to preview instead of the first link in the message. */
  url?: string;
  /** Force a small preview thumbnail (mobile-friendly for inline keyboards). */
  prefer_small_media?: boolean;
  /** Force a large preview thumbnail. */
  prefer_large_media?: boolean;
  /** Render the preview above the message text. Defaults to below. */
  show_above_text?: boolean;
}

export interface SendToChatOpts {
  disableWebPagePreview?: boolean;
  /**
   * Bot API 7.0+ link-preview controls. Takes precedence over
   * `disableWebPagePreview` when both are set.
   */
  linkPreviewOptions?: LinkPreviewOptions;
  disableNotification?: boolean;
  replyMarkup?: unknown;
  signal?: AbortSignal;
}

const TELEGRAM_PHOTO_CAPTION_MAX_LENGTH = 1_024;
const TELEGRAM_PHOTO_UPLOAD_TIMEOUT_MS = 15_000;

export interface SendPhotoBytesInput {
  bytes: Uint8Array<ArrayBuffer> | ArrayBuffer;
  filename: string;
  contentType?: string;
}

export type TelegramSendErrorClass = TelegramTransportErrorClass;

export interface SendToChatResult {
  ok: boolean;
  blocked: boolean;
  retryable: boolean;
  permanentFailure: boolean;
  statusCode: number | null;
  errorClass: TelegramSendErrorClass | null;
  delivery: "sent" | "blocked" | "retryable_failure" | "permanent_failure";
  retryAfterSec: number | null;
  rateLimitScope?: "chat" | "global";
  migrateToChatId?: string;
  /**
   * Positive pre-connect evidence: the caller had already aborted or the
   * request could not be built, so nothing reached Telegram. Absent on every
   * other status-less failure, which may have been accepted.
   */
  definitelyUnsent?: true;
}

async function sendTelegramPayload(
  method: "sendMessage" | "sendPhoto",
  payload: unknown | (() => unknown),
  botToken: string,
  callerSignal?: AbortSignal,
  timeoutMs?: number,
): Promise<SendToChatResult> {
  let request: [string, RequestInit];
  try {
    // The request builder owns the timeout (its own default when none is
    // supplied); composing a second timeout here would race two independent
    // deadlines against the same fetch.
    callerSignal?.throwIfAborted();
    const resolvedPayload = typeof payload === "function" ? (payload as () => unknown)() : payload;
    request = buildTelegramBotApiRequest(botToken, method, resolvedPayload, { signal: callerSignal, timeoutMs });
  } catch (error) {
    return { ok: false, ...classifyTelegramCaughtFailure(error), statusCode: null, definitelyUnsent: true };
  }
  try {
    const res = await fetch(...request);

    if (!res.ok) {
      const retryAfterSec = parseRetryAfterSeconds(res.headers.get("Retry-After"), {
        allowNumericPrefix: true,
        numericRounding: "floor",
      });
      const body = await readResponseTextBoundedWithSignal(res, 16_384, callerSignal).catch(() => "");
      const failure = classifyTelegramResponseFailure(
        res.status,
        body,
        retryAfterSec,
      );
      if (!failure.blocked) {
        const reason = classifyTelegramRejectionReason(res.status, body, failure);
        logTelegramEvent({
          level: "warn",
          message: `${method} rejected`,
          action: method,
          statusCode: res.status,
          errorClass: failure.errorClass,
          reason,
        });
      }
      return {
        ok: false,
        ...failure,
        statusCode: res.status,
      };
    }
    await cancelResponseBodyQuietly(res);
    return {
      ok: true,
      blocked: false,
      retryable: false,
      permanentFailure: false,
      statusCode: res.status,
      errorClass: null,
      delivery: "sent",
      retryAfterSec: null,
    };
  } catch (error) {
    return {
      ok: false,
      ...classifyTelegramCaughtFailure(error),
      statusCode: null,
    };
  }
}

function classifyCallbackAcknowledgementFailure(statusCode: number): TelegramSendErrorClass {
  if (statusCode === 429) return "rate_limit";
  if (statusCode >= 500) return "server_error";
  if (statusCode === 401 || statusCode === 403) return "auth_error";
  if (statusCode === 400 || statusCode === 404 || statusCode === 413) return "bad_request";
  return "unknown";
}

/** Send an HTML message to a specific Telegram chat. */
export async function sendToChat(
  chatId: string,
  text: string,
  botToken: string,
  opts?: SendToChatOpts,
): Promise<SendToChatResult> {
  return sendTelegramPayload(
    "sendMessage",
    {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      // `link_preview_options` (Bot API 7.0+) takes precedence over the legacy
      // boolean. We only emit the legacy field when the richer object is absent
      // so older callers keep their existing behavior.
      ...(opts?.linkPreviewOptions
        ? { link_preview_options: opts.linkPreviewOptions }
        : opts?.disableWebPagePreview && { disable_web_page_preview: true }),
      ...(opts?.disableNotification && { disable_notification: true }),
      ...(opts?.replyMarkup != null && { reply_markup: opts.replyMarkup }),
    },
    botToken,
    opts?.signal,
  );
}

/** Send a photo attachment with an HTML caption to a specific Telegram chat. */
export async function sendPhotoToChat(
  chatId: string,
  photoUrl: string,
  caption: string,
  botToken: string,
  opts?: SendToChatOpts,
): Promise<SendToChatResult> {
  return sendTelegramPayload(
    "sendPhoto",
    {
      chat_id: chatId,
      photo: photoUrl,
      caption: caption.slice(0, TELEGRAM_PHOTO_CAPTION_MAX_LENGTH),
      parse_mode: "HTML",
      ...(opts?.disableNotification && { disable_notification: true }),
      ...(opts?.replyMarkup != null && { reply_markup: opts.replyMarkup }),
    },
    botToken,
    opts?.signal,
  );
}

/** Upload photo bytes directly via multipart/form-data to bypass Telegram remote URL fetching. */
export async function sendPhotoBytesToChat(
  chatId: string,
  photo: SendPhotoBytesInput,
  caption: string,
  botToken: string,
  opts?: SendToChatOpts,
): Promise<SendToChatResult> {
  return sendTelegramPayload(
    "sendPhoto",
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append(
        "photo",
        new Blob([photo.bytes], { type: photo.contentType ?? "image/png" }),
        photo.filename,
      );
      form.append("caption", caption.slice(0, TELEGRAM_PHOTO_CAPTION_MAX_LENGTH));
      form.append("parse_mode", "HTML");
      if (opts?.disableNotification) form.append("disable_notification", "true");
      if (opts?.replyMarkup != null) form.append("reply_markup", JSON.stringify(opts.replyMarkup));
      return form;
    },
    botToken,
    opts?.signal,
    TELEGRAM_PHOTO_UPLOAD_TIMEOUT_MS,
  );
}

export interface BatchMessage {
  chatId: string;
  html: string;
  disableNotification: boolean;
  /** Persisted parse-mode policy for durable pending delivery. */
  disableWebPagePreview?: boolean;
  replyMarkup?: unknown;
  chunkIndex?: number;
  /**
   * Pre-split canonical message body used to derive a stable dedupe key for the
   * pending queue. Production routing populates it for every chunk so the key
   * survives unrelated changes to `splitMessage`; legacy queued rows may omit it.
   */
  canonicalHtml?: string;
  /**
   * Dominant alert type for the consolidated message this chunk belongs to.
   * Set by the dispatch router for fresh sends so the delivery loop can
   * aggregate per-type delivery metrics. Pending-queue replays do not carry
   * a type because the persisted row only stores the rendered HTML.
   */
  alertType?: import("@shared/types/status").TelegramAlertType;
  /**
   * Per-chunk Bot API 7.0+ link-preview override forwarded by the durable drain
   * to `sendToChat`. Used by the dispatch router to enable a small preview
   * card for the "View on Pharos" link on the first chunk of single-coin alerts.
   */
  linkPreviewOptions?: LinkPreviewOptions;
}

export interface BatchResult extends SendToChatResult {
  chatId: string;
  attempted?: boolean;
  skippedReason?:
    | "predecessor_failure"
    | "global_rate_limit"
    | "aborted"
    | "soft_deadline"
    | "pre_send";
}

export type PreSendBatchResult = Omit<BatchResult, "chatId" | "attempted">;

/**
 * One input selected for a distinct-chat send wave. `index` always refers to
 * the item's position in the original input, even when the scheduler moves a
 * different chat forward to fill a concurrency slot.
 */
export interface ScheduledBatchEntry<T> {
  index: number;
  item: T;
}

interface PerChatBatchScheduleOptions<T> {
  signal?: AbortSignal;
  softDeadlineAtMs?: number | null;
  beforeSendBatch?: (
    entries: readonly ScheduledBatchEntry<T>[],
  ) => Promise<ReadonlyMap<number, PreSendBatchResult> | void>;
  afterSendBatch?: (entries: readonly ScheduledBatchEntry<T>[], results: readonly BatchResult[]) => Promise<void>;
}

function buildUnsentRetryResult(
  chatId: string,
  errorClass: TelegramSendErrorClass,
  retryAfterSec: number | null,
  rateLimitScope?: "chat" | "global",
  skippedReason?: BatchResult["skippedReason"],
): BatchResult {
  return {
    chatId,
    ok: false,
    blocked: false,
    retryable: true,
    permanentFailure: false,
    statusCode: errorClass === "rate_limit" ? 429 : null,
    errorClass,
    delivery: "retryable_failure",
    retryAfterSec,
    ...(rateLimitScope ? { rateLimitScope } : {}),
    attempted: false,
    ...(skippedReason ? { skippedReason } : {}),
  };
}

function buildPredecessorFailureResult(chatId: string, predecessor: BatchResult): BatchResult {
  return {
    ...predecessor,
    chatId,
    attempted: false,
    skippedReason: "predecessor_failure",
  };
}

interface PerChatQueue {
  chatId: string;
  indexes: number[];
  nextIndex: number;
}

/**
 * Run at most one item per chat in each bounded-concurrency wave. Chat queues
 * are round-robin, so a multi-chunk chat cannot monopolize the available
 * connection slots. A failed predecessor classifies the untouched same-chat
 * tail without launching it; successful chunks advance in stable input order.
 */
export async function schedulePerChatBatches<T extends { chatId: string }>(
  items: readonly T[],
  batchSize: number,
  send: (item: T) => Promise<SendToChatResult>,
  options: PerChatBatchScheduleOptions<T> = {},
): Promise<BatchResult[]> {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new RangeError(`schedulePerChatBatches requires a positive integer batchSize (received ${batchSize})`);
  }
  if (items.length === 0) return [];

  const results = new Array<BatchResult | undefined>(items.length);
  const queueByChat = new Map<string, PerChatQueue>();
  const readyQueues: PerChatQueue[] = [];
  for (const [index, item] of items.entries()) {
    let queue = queueByChat.get(item.chatId);
    if (!queue) {
      queue = { chatId: item.chatId, indexes: [], nextIndex: 0 };
      queueByChat.set(item.chatId, queue);
      readyQueues.push(queue);
    }
    queue.indexes.push(index);
  }

  const fillQueueTail = (queue: PerChatQueue, buildResult: (item: T) => BatchResult): void => {
    while (queue.nextIndex < queue.indexes.length) {
      const index = queue.indexes[queue.nextIndex++];
      results[index] = buildResult(items[index]);
    }
  };
  const fillAllReady = (buildResult: (item: T) => BatchResult): void => {
    for (const queue of readyQueues) fillQueueTail(queue, buildResult);
    readyQueues.length = 0;
  };

  while (readyQueues.length > 0) {
    if (options.signal?.aborted) {
      fillAllReady((item) => buildUnsentRetryResult(item.chatId, "timeout", null, undefined, "aborted"));
      break;
    }
    if (options.softDeadlineAtMs != null && Date.now() >= options.softDeadlineAtMs) {
      fillAllReady((item) => buildUnsentRetryResult(item.chatId, "timeout", null, undefined, "soft_deadline"));
      break;
    }

    const waveQueues = readyQueues.splice(0, batchSize);
    const entries = waveQueues.map((queue): ScheduledBatchEntry<T> => {
      const index = queue.indexes[queue.nextIndex++];
      return { index, item: items[index] };
    });
    const preSendResults = await options.beforeSendBatch?.(entries);

    const waveResults = await Promise.all(
      entries.map(async ({ index, item }) => {
        const preSendResult = preSendResults?.get(index);
        if (preSendResult) {
          return {
            ...preSendResult,
            chatId: item.chatId,
            attempted: false,
            skippedReason: preSendResult.skippedReason ?? "pre_send",
          } satisfies BatchResult;
        }
        const result = await send(item);
        return { chatId: item.chatId, ...result, attempted: true } satisfies BatchResult;
      }),
    );
    for (const [waveIndex, entry] of entries.entries()) {
      results[entry.index] = waveResults[waveIndex];
    }
    await options.afterSendBatch?.(entries, waveResults);

    const globalRateLimitedResult = waveResults.find(
      (result) =>
        result.attempted !== false && result.errorClass === "rate_limit" && result.rateLimitScope === "global",
    );
    if (globalRateLimitedResult) {
      const buildGlobalResult = (item: T) =>
        buildUnsentRetryResult(
          item.chatId,
          "rate_limit",
          globalRateLimitedResult?.retryAfterSec ?? null,
          "global",
          "global_rate_limit",
        );
      for (const queue of waveQueues) fillQueueTail(queue, buildGlobalResult);
      fillAllReady(buildGlobalResult);
      break;
    }

    for (const [waveIndex, queue] of waveQueues.entries()) {
      const result = waveResults[waveIndex];
      if (!result.ok) {
        fillQueueTail(queue, (item) => buildPredecessorFailureResult(item.chatId, result));
      } else if (queue.nextIndex < queue.indexes.length) {
        readyQueues.push(queue);
      }
    }
  }

  return results.map((result, index) => {
    if (result) return result;
    return buildUnsentRetryResult(items[index].chatId, "unknown", null);
  });
}

export interface EditMessageOpts {
  disableWebPagePreview?: boolean;
  replyMarkup?: unknown;
}

function isNotModifiedDescription(description: unknown): boolean {
  return typeof description === "string" && /is not modified/i.test(description);
}

/**
 * Edit a previously sent message in place. Used by inline-keyboard flows
 * (e.g. /settings) so a tap mutates the visible message rather than appending
 * a fresh reply. Returns `true` on success, `false` on any Telegram error so
 * the caller can fall back to `sendToChat`. The response body is read through a
 * bounded reader so an oversized edit response is truncated instead of buffered
 * in full.
 */
export async function editMessage(
  chatId: string,
  messageId: number,
  text: string,
  botToken: string,
  opts?: EditMessageOpts,
): Promise<boolean> {
  try {
    const res = await postTelegramBotApi(botToken, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      ...(opts?.disableWebPagePreview && { disable_web_page_preview: true }),
      ...(opts?.replyMarkup != null && { reply_markup: opts.replyMarkup }),
    });
    const responseText = await readResponseTextBoundedWithSignal(res, 16_384);
    if (res.ok) return true;
    const parsed = parseJsonObject(responseText);
    return parsed ? isNotModifiedDescription(parsed.description) : false;
  } catch {
    return false;
  }
}

/**
 * Answer a Telegram callback_query. Required to dismiss the spinner on the
 * user's tapped button within a few seconds. The unused body is cancelled
 * without allocating response bytes.
 */
export async function answerCallbackQuery(
  callbackQueryId: string,
  botToken: string,
  options: { text?: string; showAlert?: boolean } = {},
): Promise<void> {
  const res = await postTelegramBotApi(botToken, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text: options.text,
    show_alert: options.showAlert ?? false,
  });
  await cancelResponseBodyQuietly(res);
  if (!res.ok) {
    logTelegramEvent({
      level: "warn",
      message: "callback acknowledgement rejected",
      action: "answer-callback-query",
      statusCode: res.status,
      errorClass: classifyCallbackAcknowledgementFailure(res.status),
    });
  }
}
