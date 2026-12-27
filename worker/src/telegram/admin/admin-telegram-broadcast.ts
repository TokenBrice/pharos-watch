import {
  adminErrorResponse,
  adminJsonResponse,
  type AdminRouteContext,
  makeIdempotentAdminRoute,
} from "../../lib/route-wrappers";
import { parseRequestJsonWithSchema } from "../../lib/api-json-body";
import { logAdminAction } from "../../lib/admin-action-audit";
import { enqueueTelegramJob } from "../delivery/jobs";
import {
  estimateTelegramDrainTimeSec,
  readTelegramPendingCapacitySnapshot,
} from "../outbox/pending-capacity";
import { TELEGRAM_PENDING_DRAIN_BUDGET } from "../common/constants";
import {
  TELEGRAM_DISPATCH_INTERVAL_SEC,
  TELEGRAM_FANOUT_MAX_PAGES_PER_RUN,
  TELEGRAM_FANOUT_PAGE_CHATS,
} from "@shared/lib/telegram-delivery-policy";
import {
  PENDING_NEAR_TTL_WINDOW_SEC,
  TELEGRAM_ALERT_TTL_SEC,
} from "../common/constants";
import { splitMessage } from "../common/alerts-formatting";
import {
  summarizeBroadcastTargets,
  type TelegramBroadcastJobPayload,
} from "../delivery/broadcast-targets";
import { sendToChat } from "../delivery/telegram";
import {
  TelegramBroadcastRequestSchema,
  type TelegramBroadcastRequest,
} from "@shared/lib/telegram-broadcast-contract";
import { recordOutcome, recordOutcomeSafe, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { sha256Hex } from "../../lib/hash";
import { toErrorMessage } from "@shared/lib/error-utils";

const SAMPLE_SIZE = 5;
const TELEGRAM_HTML_ALLOWED_TAGS = new Set([
  "a",
  "b",
  "blockquote",
  "code",
  "del",
  "em",
  "i",
  "ins",
  "pre",
  "s",
  "strike",
  "strong",
  "tg-spoiler",
  "u",
]);
const TELEGRAM_HTML_VOID_TAGS = new Set<string>();

interface BroadcastContext extends AdminRouteContext {
  telegramBotToken?: string;
}

async function parseBody(request: Request): Promise<TelegramBroadcastRequest | Response> {
  return parseRequestJsonWithSchema(request, TelegramBroadcastRequestSchema, {
    formatSchemaError: (issues) => {
      const first = issues[0];
      return first?.path.length === 0
        ? "Body must be a JSON object"
        : first?.message ?? "Invalid broadcast request body";
    },
  });
}

function maskBroadcastChatId(chatId: string): string {
  const kind = chatId.startsWith("-") ? "group" : "private";
  const suffix = chatId.replace(/^-/, "").length >= 6 ? chatId.slice(-3) : "";
  return `${kind}:***${suffix}`;
}

function preflightTelegramHtml(html: string): { ok: true } | { ok: false; error: string; position: number } {
  const stack: Array<{ tag: string; position: number }> = [];
  const tagPattern = /<[^>]*>/g;
  let textCursor = 0;
  for (const match of html.matchAll(tagPattern)) {
    const raw = match[0];
    const position = match.index ?? 0;
    const strayOpen = html.slice(textCursor, position).indexOf("<");
    if (strayOpen >= 0) {
      return { ok: false, error: "Raw < must be escaped as &lt; in Telegram HTML", position: textCursor + strayOpen };
    }
    textCursor = position + raw.length;
    if (/^<!--/.test(raw) || /^<!\[CDATA\[/i.test(raw) || /^<!DOCTYPE/i.test(raw)) {
      return { ok: false, error: "Comments, CDATA, and doctypes are not supported by Telegram HTML", position };
    }
    const parsed = raw.match(/^<\/?\s*([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>$/);
    if (!parsed) return { ok: false, error: "Malformed HTML tag", position };
    const closing = /^<\//.test(raw);
    const tag = parsed[1].toLowerCase();
    const attrs = parsed[2] ?? "";
    const selfClosing = /\/\s*>$/.test(raw);
    if (!TELEGRAM_HTML_ALLOWED_TAGS.has(tag)) {
      return { ok: false, error: `Unsupported Telegram HTML tag <${tag}>`, position };
    }
    if (!selfClosing && (attrs.trim().length > 0 || (tag === "a" && !closing))) {
      if (tag === "a") {
        const href = attrs.trim().match(/^href=(?:"([^"]+)"|'([^']+)')$/i);
        const url = href?.[1] ?? href?.[2];
        if (closing || !url || !/^(?:https|tg):/i.test(url) || !URL.canParse(url)) {
          return { ok: false, error: "Telegram links require an https: or tg: href", position };
        }
      } else if (tag === "blockquote") {
        const allowed = attrs.trim() === "expandable";
        if (!allowed) return { ok: false, error: "Only expandable is allowed on Telegram <blockquote> tags", position };
      } else {
        return { ok: false, error: `Attributes are not allowed on Telegram <${tag}> tags`, position };
      }
    }
    if (selfClosing && !TELEGRAM_HTML_VOID_TAGS.has(tag)) {
      return { ok: false, error: `Telegram HTML tag <${tag}> must be closed explicitly`, position };
    }
    if (closing) {
      const last = stack.pop();
      if (!last || last.tag !== tag) {
        return { ok: false, error: `Unbalanced closing tag </${tag}>`, position };
      }
    } else if (!selfClosing) {
      stack.push({ tag, position });
    }
  }
  const trailingStrayOpen = html.slice(textCursor).indexOf("<");
  if (trailingStrayOpen >= 0) {
    return { ok: false, error: "Raw < must be escaped as &lt; in Telegram HTML", position: textCursor + trailingStrayOpen };
  }
  if (stack.length > 0) {
    const last = stack[stack.length - 1];
    return { ok: false, error: `Unclosed Telegram HTML tag <${last.tag}>`, position: last.position };
  }

  const badEntity = html.match(/&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/);
  if (badEntity?.index != null) {
    return { ok: false, error: "Malformed or unsupported HTML entity", position: badEntity.index };
  }
  return { ok: true };
}

/**
 * Delivery v2 timing: the job fans out from the next dispatch run (one
 * interval), at most `TELEGRAM_FANOUT_PAGE_CHATS × TELEGRAM_FANOUT_MAX_PAGES_PER_RUN`
 * chats per run, while the drain sends the projected backlog at the
 * conservative per-run rate. The slower of the two bounds the finish time.
 */
function buildDeliveryEstimate(currentPendingActive: number, targetMessageCount: number, targetChatCount: number) {
  const projectedPendingMessages = currentPendingActive + targetMessageCount;
  const fanoutRuns = Math.ceil(targetChatCount / (TELEGRAM_FANOUT_PAGE_CHATS * TELEGRAM_FANOUT_MAX_PAGES_PER_RUN));
  const estimatedDrainTimeSec = TELEGRAM_DISPATCH_INTERVAL_SEC + Math.max(
    estimateTelegramDrainTimeSec(projectedPendingMessages, TELEGRAM_PENDING_DRAIN_BUDGET),
    fanoutRuns * TELEGRAM_DISPATCH_INTERVAL_SEC,
  );
  const adminBroadcastTtlSec = TELEGRAM_ALERT_TTL_SEC.adminBroadcast;
  const minimumTtlReserveSec = PENDING_NEAR_TTL_WINDOW_SEC;
  const remainingTtlReserveSec = adminBroadcastTtlSec - estimatedDrainTimeSec;
  return {
    currentPendingActive,
    projectedPendingMessages,
    drainBudgetPerRun: TELEGRAM_PENDING_DRAIN_BUDGET,
    fanoutRuns,
    adminBroadcastTtlSec,
    estimatedDrainTimeSec,
    minimumTtlReserveSec,
    remainingTtlReserveSec,
    hasMaterialTtlReserve: remainingTtlReserveSec >= minimumTtlReserveSec,
    fitsWithinMinutes: {
      5: estimatedDrainTimeSec <= 5 * 60,
      15: estimatedDrainTimeSec <= 15 * 60,
      30: estimatedDrainTimeSec <= 30 * 60,
      60: estimatedDrainTimeSec <= 60 * 60,
    },
  };
}

export const handleAdminTelegramBroadcast = makeIdempotentAdminRoute<BroadcastContext>(
  "route-admin-telegram-broadcast",
  "admin-telegram-broadcast",
  async ({ db, request, telegramBotToken }) => {
    const parsed = await parseBody(request);
    if (parsed instanceof Response) return parsed;
    const { messageHtml, scope, dryRun, canaryChatId } = parsed;
    const htmlPreflight = preflightTelegramHtml(messageHtml);
    if (!htmlPreflight.ok) {
      await logAdminAction(
        db,
        {
          action: "admin-telegram-broadcast",
          target: scope,
          result: "error",
          httpStatus: 422,
          details: {
            scope,
            dryRun,
            messageLength: messageHtml.length,
            rejectedReason: "html-preflight",
            htmlError: htmlPreflight.error,
            htmlErrorPosition: htmlPreflight.position,
          },
        },
        request,
      );
      return adminJsonResponse(
        {
          error: htmlPreflight.error,
          position: htmlPreflight.position,
        },
        { status: 422 },
      );
    }

    let chunks: string[];
    try {
      chunks = splitMessage(messageHtml);
    } catch (error) {
      // The message is deterministic validation input: nothing has been sent
      // or enqueued, so a split failure is a 4xx rejection, not an unknown
      // execution outcome.
      await logAdminAction(
        db,
        {
          action: "admin-telegram-broadcast",
          target: scope,
          result: "error",
          httpStatus: 422,
          details: {
            scope,
            dryRun,
            messageLength: messageHtml.length,
            rejectedReason: "message-not-splittable",
          },
        },
        request,
      );
      return adminJsonResponse(
        { error: toErrorMessage(error), reason: "message-not-splittable" },
        { status: 422 },
      );
    }
    const { total: targetChatCount, fleet, sample } = await summarizeBroadcastTargets(db, scope, canaryChatId ?? null, SAMPLE_SIZE);
    const targetMessageCount = fleet * chunks.length;
    const nowSec = Math.floor(Date.now() / 1000);
    const pendingCapacity = await readTelegramPendingCapacitySnapshot(db, nowSec);
    const deliveryEstimate = buildDeliveryEstimate(pendingCapacity.active, targetMessageCount, fleet);

    if (dryRun) {
      await logAdminAction(
        db,
        {
          action: "admin-telegram-broadcast",
          target: scope,
          result: "ok",
          httpStatus: 200,
          details: {
            scope,
            dryRun: true,
            targetChatCount,
            chunkCount: chunks.length,
            targetMessageCount,
            deliveryEstimate,
            messageLength: messageHtml.length,
          },
        },
        request,
      );
      return adminJsonResponse(
        {
          targetChatCount,
          chunkCount: chunks.length,
          targetMessageCount,
          pendingCapacity,
          deliveryEstimate,
          htmlPreflight: "ok",
          canary: {
            requiredForLive: true,
            chatId: canaryChatId ? maskBroadcastChatId(canaryChatId) : null,
            wouldSendChunkCount: chunks.length,
          },
          sample: sample.map(maskBroadcastChatId),
        },
        { status: 200 },
      );
    }

    if (!deliveryEstimate.hasMaterialTtlReserve) {
      await logAdminAction(
        db,
        {
          action: "admin-telegram-broadcast",
          target: scope,
          result: "error",
          httpStatus: 409,
          details: {
            scope,
            dryRun: false,
            targetChatCount,
            chunkCount: chunks.length,
            targetMessageCount,
            deliveryEstimate,
            messageLength: messageHtml.length,
            rejectedReason: "insufficient-ttl-reserve",
          },
        },
        request,
      );
      return adminJsonResponse(
        {
          error: "Projected admin broadcast backlog does not retain the required TTL reserve",
          targetChatCount,
          chunkCount: chunks.length,
          targetMessageCount,
          pendingCapacity,
          deliveryEstimate,
        },
        { status: 409 },
      );
    }

    if (!canaryChatId) {
      return adminErrorResponse(400, "Live broadcast requires canaryChatId for a private Telegram parse/send canary");
    }
    if (!telegramBotToken) {
      return adminErrorResponse(500, "TELEGRAM_BOT_TOKEN is not configured");
    }

    if (!await shouldAttemptFetch(db, CIRCUIT_SOURCE.TELEGRAM_API)) {
      await logAdminAction(
        db,
        {
          action: "admin-telegram-broadcast",
          target: scope,
          result: "error",
          httpStatus: 409,
          details: {
            scope,
            dryRun: false,
            targetChatCount,
            targetMessageCount,
            rejectedReason: "transport-outage",
          },
        },
        request,
      );
      return adminJsonResponse(
        {
          error: "Telegram admin delivery is temporarily unavailable",
          reason: "transport-outage",
        },
        { status: 409 },
      );
    }

    const canaryResults = [];
    for (const chunk of chunks) {
      const result = await sendToChat(canaryChatId, chunk, telegramBotToken, {
        disableWebPagePreview: true,
        disableNotification: true,
      });
      canaryResults.push(result);
      if (!result.ok) break;
    }
    // One accepted request proves recovery, even if a later chunk fails.
    if (canaryResults[0]?.ok) await recordOutcomeSafe(db, CIRCUIT_SOURCE.TELEGRAM_API, true);
    const canaryFailure = canaryResults.find((result) => !result.ok);
    if (canaryFailure || canaryResults.length !== chunks.length) {
      if (canaryFailure?.errorClass === "auth_error") {
        await recordOutcome(db, CIRCUIT_SOURCE.TELEGRAM_API, false, { openImmediately: true });
      }
      const status = canaryFailure?.errorClass === "bad_request"
          || canaryFailure?.errorClass === "formatting_error"
        ? 422
        : 503;
      await logAdminAction(db, {
        action: "admin-telegram-broadcast",
        target: scope,
        result: "error",
        httpStatus: status,
        details: {
          scope,
          dryRun: false,
          rejectedReason: "telegram-canary-failed",
          canaryChunksAttempted: canaryResults.length,
          canaryErrorClass: canaryFailure?.errorClass ?? "incomplete",
        },
      }, request);
      return adminJsonResponse({
        error: "Telegram rejected the private broadcast canary; fleet fanout was not enqueued",
        errorClass: canaryFailure?.errorClass ?? "incomplete",
        canaryChunksAttempted: canaryResults.length,
        fleetEnqueued: 0,
      }, { status });
    }

    // The fleet fan-out runs in the dispatcher (CPU-bounded pages), so the
    // request only records one durable job.
    const jobDigest = await sha256Hex(JSON.stringify({ messageHtml, scope, canaryChatId, nowSec }));
    const jobId = `broadcast:${jobDigest.slice(0, 32)}`;
    await enqueueTelegramJob(db, {
      jobId,
      kind: "broadcast",
      payload: { messageHtml, scope, excludeChatId: canaryChatId } satisfies TelegramBroadcastJobPayload,
      createdAt: nowSec,
      expiresAt: nowSec + TELEGRAM_ALERT_TTL_SEC.adminBroadcast,
    });

    await logAdminAction(
      db,
      {
        action: "admin-telegram-broadcast",
        target: scope,
        result: "ok",
        httpStatus: 200,
        details: {
          scope,
          targetChatCount,
          chunkCount: chunks.length,
          targetMessageCount,
          deliveryEstimate,
          enqueued: targetMessageCount,
          jobId,
          canaryChatId: maskBroadcastChatId(canaryChatId),
          canaryChunksSent: canaryResults.length,
          messageLength: messageHtml.length,
        },
      },
      request,
    );

    return adminJsonResponse({
      enqueued: targetMessageCount,
      jobId,
      deliveryEstimate,
      canary: { chatId: maskBroadcastChatId(canaryChatId), chunksSent: canaryResults.length },
    }, { status: 200 });
  },
);
