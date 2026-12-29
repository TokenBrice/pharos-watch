import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { CIRCUIT_PROBE_INTERVAL_SEC } from "@shared/lib/ops-limits";

vi.mock("../../../lib/digest-safety-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/digest-safety-context")>();
  return {
    ...actual,
    checkDigestSafetyContextForDelivery: vi.fn(),
  };
});

vi.mock("../../delivery/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../delivery/telegram")>();
  return { ...actual, sendToChat: vi.fn(actual.sendToChat) };
});

import {
  TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC,
  deliverTelegramDigestEdition,
  drainTelegramDigestOutbox,
  enqueueTelegramDigestEdition,
} from "../digest-outbox";
import { checkDigestSafetyContextForDelivery } from "../../../lib/digest-safety-context";
import { sendToChat } from "../../delivery/telegram";
import { buildTelegramMessage, type DigestTelegramDetails } from "../digest-message";
import { prepareTelegramDigestAppendices, queuePendingTrackedStablecoinAdditions } from "../digest-appendices";

interface StoredEdition {
  payload_chunks_json: string;
  success_actions_json: string;
  safety_context_json: string;
  map_image_url: string | null;
  map_date: string | null;
  media_state: string;
  state: string;
  next_chunk_index: number;
  attempts: number;
  next_attempt_at: number | null;
  delivery_owner: string | null;
  delivery_generation: number;
  last_error_class: string | null;
  last_status_code: number | null;
}

const creds = { botToken: "bot-token", chatId: "channel-1" };
const safetyContext = {
  status: "unavailable" as const,
  expectedModel: "v9" as const,
  identity: null,
  publishedAt: null,
  reason: "safety-section-omitted",
};
const fixtures = createLatestSchemaFixtureTracker();
let ownerSequence = 0;


function loadEdition(sqlite: DatabaseSync, editionKey = "daily:2026-07-10"): StoredEdition {
  return sqlite
    .prepare(
      `SELECT payload_chunks_json, success_actions_json, safety_context_json,
              map_image_url, map_date, media_state, state, next_chunk_index,
              attempts, next_attempt_at, delivery_owner, delivery_generation,
              last_error_class, last_status_code
         FROM telegram_digest_outbox
        WHERE edition_key = ?`,
    )
    .get(editionKey) as unknown as StoredEdition;
}

async function enqueueDaily(
  db: D1Database,
  overrides: Partial<Parameters<typeof enqueueTelegramDigestEdition>[1]> & {
    title?: string; extended?: string; editionNumber?: number; appendixHtml?: string | null; details?: DigestTelegramDetails;
  } = {},
) {
  const { title = "Daily Signal", extended = "PSI held steady while USDC remained near peg.",
    editionNumber, appendixHtml, details, ...options } = overrides;
  return enqueueTelegramDigestEdition(db, {
    editionKey: "daily:2026-07-10",
    digestKind: "daily",
    digestGeneratedAt: 1_783_660_800,
    targetChatId: creds.chatId,
    message: buildTelegramMessage(title, extended, "2026-07-10", editionNumber, appendixHtml, details),
    safetyContext,
    ...options,
  });
}

async function enqueueWeeklyWithActions(db: D1Database, sqlite: DatabaseSync) {
  const generatedAt = Math.floor(Date.now() / 1000);
  const digestMeta = JSON.stringify({
    type: "weekly",
    telegramDelivered: false,
    telegramDeliveryStatus: "pending",
  });
  sqlite.prepare(
    "INSERT INTO daily_digest (generated_at, digest_text, input_data, digest_meta) VALUES (?, '', '{}', ?)",
  ).run(generatedAt, digestMeta);
  sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
    .run("telegram:appendix-pointer", "previous-edition", generatedAt - 60);
  sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
    .run("telegram:tracked-stablecoins-pending", '["usdt-tether"]', generatedAt - 60);
  const successActions = [
    { key: "telegram:appendix-pointer", value: "weekly-edition" },
    { key: "telegram:new-appendix-pointer", value: "new-weekly-edition" },
    { key: "telegram:tracked-stablecoins-consumed", value: '["usdt-tether"]' },
  ];
  await enqueueTelegramDigestEdition(db, {
    editionKey: "weekly:2026-07-10",
    digestKind: "weekly",
    digestGeneratedAt: generatedAt,
    targetChatId: creds.chatId,
    message: buildTelegramMessage("Weekly Recap", "The exact weekly payload.", "2026-07-10-weekly"),
    safetyContext,
    successActions,
  });
  return { generatedAt, digestMeta };
}

function loadFinalizationEffects(sqlite: DatabaseSync, generatedAt: number) {
  return {
    appendix: sqlite.prepare(
      "SELECT key, value, updated_at FROM cache WHERE key IN (?, ?, ?) ORDER BY key",
    ).all("telegram:appendix-pointer", "telegram:new-appendix-pointer", "telegram:tracked-stablecoins-pending"),
    weekly: sqlite.prepare("SELECT digest_meta FROM daily_digest WHERE generated_at = ?").get(generatedAt),
  };
}

function telegramRequestText(call: unknown[]): string {
  const init = call[1] as RequestInit;
  const body = JSON.parse(String(init.body)) as { text: string };
  return body.text;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-10T08:00:00Z"));
  ownerSequence = 0;
  vi.stubGlobal("crypto", {
    randomUUID: () => `00000000-0000-4000-8000-${String(++ownerSequence).padStart(12, "0")}`,
  });
  vi.mocked(checkDigestSafetyContextForDelivery).mockReset().mockResolvedValue({ kind: "ok" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fixtures.closeAll();
});

const mapUrl = (date = "2026-07-10") => `https://pharos.watch/safety-scores/map.png?date=${date}`;
const pngRes = () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "Content-Type": "image/png" } });
const deliverDaily = (db: D1Database) => deliverTelegramDigestEdition(db, creds, "daily:2026-07-10");

async function expectPermanentFailure(db: D1Database, sqlite: DatabaseSync, errorClass: string) {
  const fetchMock = mockFetch([], { requireMatch: true });

  const result = await deliverDaily(db);

  expect(result).toMatchObject({
    outcome: "failed_permanent",
    errorClass,
  });
  expect(loadEdition(sqlite)).toMatchObject({
    state: "failed_permanent",
    last_error_class: errorClass,
  });
  expect(fetchMock).not.toHaveBeenCalled();
}

describe("Telegram digest outbox", () => {
  it.each(["current", "previous", "legacy", "launch"] as const)("preserves later announcements with the %s finalizer/payload", async (mode) => {
    const { sqlite, db } = fixtures.open();
    const pendingKey = "telegram:tracked-stablecoins-pending";
    await prepareTelegramDigestAppendices(db);
    await queuePendingTrackedStablecoinAdditions(db, ["usdc-circle"], ["usdc-circle", "usdt-tether"]);
    if (mode === "launch") {
      sqlite.exec(`UPDATE cache SET value = json_insert(value, '$[#]', 'usdt-tether')
        WHERE key = 'telegram:prelaunch-stablecoins-snapshot'`);
    }
    const prepared = await prepareTelegramDigestAppendices(db);
    expect(prepared.metadata).toMatchObject({ launchedDetected: mode === "launch" ? 1 : 0, trackedDetected: mode === "launch" ? 0 : 1 });
    const successActions = prepared.successActions!.map((action) => mode === "legacy"
      && action.key === "telegram:tracked-stablecoins-consumed"
      ? { key: pendingKey, value: "[]" } : action);
    await enqueueDaily(db, { appendixHtml: prepared.appendixHtml, successActions });
    const stored = loadEdition(sqlite);
    await queuePendingTrackedStablecoinAdditions(db, ["usdt-tether"], ["usdt-tether", "usdc-circle"]);

    if (mode === "previous") {
      // Previous Workers apply stored cache actions verbatim.
      for (const action of successActions) {
        sqlite.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(action.key, action.value, 1);
      }
    } else {
      mockFetch([{ match: () => true, body: { ok: true } }]);
      expect((await deliverDaily(db)).outcome).toBe("sent");
    }
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(pendingKey)).toEqual({
      value: JSON.stringify(mode === "previous" || mode === "legacy" ? ["usdt-tether", "usdc-circle"] : ["usdc-circle"]),
    });
    expect(loadEdition(sqlite).success_actions_json).toBe(stored.success_actions_json);
    expect(loadEdition(sqlite).payload_chunks_json).toBe(stored.payload_chunks_json);
  });

  it("pushes the headline before a silent map with its own caption", async () => {
    const { sqlite, db } = fixtures.open();
    const caption = "<b>Safety Score map · 2026-07-10</b>\n$100B graded across 318 coins";
    await enqueueDaily(db, {
      mapImageUrl: mapUrl(), mapDate: "2026-07-10", caption, editionNumber: 8,
      details: { tape: ["PSI 94.5 BEDROCK"], dataNotes: ["A & B", "supply-7d-baseline-partial: 300 of 321 observed core coins carry a prior-week baseline"] },
      appendixHtml: "<blockquote expandable><b>Tracking Changes</b>\nbC3M grade</blockquote>",
    });
    const spy = mockFetch([
      { match: (req) => req.url === mapUrl(), respond: pngRes },
      { match: () => true, body: { ok: true } },
    ]);
    expect(await deliverDaily(db)).toMatchObject({ outcome: "sent", chunksSent: 1 });
    expect(spy.mock.calls.map(([url]) => String(url).split("/").pop())).toEqual([
      "sendMessage", "map.png?date=2026-07-10", "sendPhoto",
    ]);
    const body = JSON.parse(String(spy.mock.calls[0]![1]?.body));
    expect(body.text).toMatch(/^<b>Daily Signal<\/b>\nDaily #8 · PSI 94.5 BEDROCK/);
    expect(body.text).toContain("<blockquote expandable><b>Data notes</b>\nA &amp; B\nThe 7-day supply change covers 300 of 321 core coins.</blockquote>");
    expect(body.text).not.toContain(caption);
    expect(body.link_preview_options).toEqual({ is_disabled: true });
    const photo = spy.mock.calls[2]![1]!.body as FormData;
    expect([photo.get("caption"), photo.get("disable_notification"), photo.get("parse_mode"), (photo.get("photo") as File).name])
      .toEqual([caption, "true", "HTML", "safety-map-2026-07-10.png"]);
    expect(loadEdition(sqlite)).toMatchObject({ media_state: "sent", state: "sent", next_chunk_index: 1 });
  });

  it.each([0, 1])("retries only unaccepted effects after failure at cursor %i", async (cursor) => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db, { mapImageUrl: mapUrl(), mapDate: "2026-07-10" });
    const ok = { body: { ok: true } };
    const failure = { body: { ok: false, description: "server unavailable" }, status: 503 };
    const spy = mockFetch([
      { match: (req) => req.url === mapUrl(), respond: pngRes },
      { match: () => true, outcomes: cursor ? [ok, failure, ok] : [failure, ok, ok] },
    ]);
    expect(await deliverDaily(db)).toMatchObject({ outcome: "pending", chunksSent: cursor, nextChunkIndex: cursor });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", media_state: "pending", next_chunk_index: cursor });
    vi.setSystemTime(loadEdition(sqlite).next_attempt_at! * 1_000);
    expect(await drainTelegramDigestOutbox(db, creds)).toMatchObject({ due: 1, attempted: 1, sent: 1 });
    const photo = ["map.png?date=2026-07-10", "sendPhoto"];
    expect(spy.mock.calls.map(([url]) => String(url).split("/").pop())).toEqual(
      cursor ? ["sendMessage", ...photo, ...photo] : ["sendMessage", "sendMessage", ...photo],
    );
    expect(loadEdition(sqlite)).toMatchObject({ state: "sent", media_state: "sent", next_chunk_index: 1, attempts: 2 });
  });

  it.each([
    ["non-200", () => new Response("err", { status: 502 }), "network"],
    ["non-PNG", () => new Response("<html/>", { status: 200, headers: { "Content-Type": "text/html" } }), "network"],
    ["timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError")), "timeout"],
  ] as const)("returns pre-connect map fetch %s to pending after accepted text", async (_label, respond, errorClass) => {
    const { sqlite, db } = fixtures.open();
    const mapImageUrl = mapUrl();
    await enqueueDaily(db, { mapImageUrl, mapDate: "2026-07-10" });
    const fetchMock = mockFetch([{ match: (req) => req.url === mapImageUrl, respond }, { match: () => true, body: { ok: true } }]);
    expect(await deliverDaily(db)).toMatchObject({ outcome: "pending", state: "pending", chunksSent: 1, nextChunkIndex: 1, errorClass });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", media_state: "pending", next_chunk_index: 1, last_status_code: null, last_error_class: errorClass });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("releases cancelled pre-send claims and finalizes accepted cursors without sending", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const spy = mockFetch([], { requireMatch: true });
    vi.mocked(checkDigestSafetyContextForDelivery).mockRejectedValueOnce(new DOMException("stop", "AbortError"));
    await expect(deliverDaily(db)).rejects.toThrow("stop");
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", attempts: 0, delivery_owner: null });
    sqlite.exec("UPDATE telegram_digest_outbox SET next_chunk_index=1");
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (sql) => { await batch(sql); return batch(sql); });
    expect((await deliverDaily(db)).state).toBe("sent");
    expect(spy).not.toHaveBeenCalled();
  });

  it("sends a text-only edition with media_state none", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const fetchMock = mockFetch([{ match: () => true, body: { ok: true } }]);

    const result = await deliverDaily(db);

    expect(result).toMatchObject({ outcome: "sent", chunksSent: 1 });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/sendMessage");
    expect(loadEdition(sqlite)).toMatchObject({
      media_state: "none",
      map_image_url: null,
      map_date: null,
      state: "sent",
    });
  });

  it("persists sending before the Bot API effect and commits success actions with sent", async () => {
    const { sqlite, db } = fixtures.open();
    const successActions = [{ key: "telegram:appendix-pointer", value: "edition-42" }];
    await enqueueDaily(db, { successActions });
    const statesAtFetch: string[] = [];
    mockFetch([{
      match: () => true,
      respond: () => {
        statesAtFetch.push(loadEdition(sqlite).state);
        expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(successActions[0]!.key)).toBeUndefined();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }]);

    const result = await deliverDaily(db);

    expect(statesAtFetch).toEqual(["sending"]);
    expect(result).toMatchObject({ outcome: "sent", state: "sent", chunksSent: 1 });
    expect(loadEdition(sqlite)).toMatchObject({
      state: "sent",
      next_chunk_index: 1,
      attempts: 1,
      delivery_generation: 1,
      last_error_class: null,
      last_status_code: 200,
    });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(successActions[0]!.key))
      .toMatchObject({ value: "edition-42" });
  });

  it("stops on token rejection and retains both editions", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    await enqueueWeeklyWithActions(db, sqlite);
    mockFetch([{ match: () => true, outcomes: [{ status: 401, body: {} }] }]);
    expect(await drainTelegramDigestOutbox(db, creds)).toMatchObject({ attempted: 1, pending: 1, skipped: 1 });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", attempts: 0, last_error_class: "auth_error" });
    expect(await drainTelegramDigestOutbox(db, creds)).toMatchObject({ attempted: 0, skipped: 1 });
  });

  it("honors Telegram retry_after and retries the identical stored payload", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const storedPayload = (JSON.parse(loadEdition(sqlite).payload_chunks_json) as string[])[0]!;
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [
        { body: { ok: false, description: "flood", parameters: { retry_after: 45 } }, status: 429, headers: { "Retry-After": "45" } },
        { body: { ok: true } },
      ],
    }]);

    const first = await deliverDaily(db);
    expect(first).toMatchObject({ outcome: "pending", errorClass: "rate_limit", retryAfterSec: 45 });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", attempts: 1 });
    const retryAt = loadEdition(sqlite).next_attempt_at!;

    vi.setSystemTime((retryAt - 1) * 1_000);
    const early = await drainTelegramDigestOutbox(db, creds);
    expect(early).toMatchObject({ due: 0, attempted: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(retryAt * 1_000);
    const retry = await drainTelegramDigestOutbox(db, creds);
    expect(retry).toMatchObject({ due: 1, attempted: 1, sent: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(telegramRequestText(fetchMock.mock.calls[0]!)).toBe(storedPayload);
    expect(telegramRequestText(fetchMock.mock.calls[1]!)).toBe(storedPayload);
    expect(loadEdition(sqlite)).toMatchObject({ state: "sent", attempts: 2 });
  });

  it("keeps a due edition queued while the Telegram API circuit is open", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const nowSec = Math.floor(Date.now() / 1000);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('circuit:telegram-api', ?, ?)").run(
      JSON.stringify({ state: "open", consecutiveFailures: 3, lastFailureAt: nowSec, lastSuccessAt: null, openedAt: nowSec }),
      nowSec,
    );
    const fetchMock = mockFetch([], { requireMatch: true });

    const summary = await drainTelegramDigestOutbox(db, creds);

    expect(summary).toMatchObject({ due: 1, attempted: 0, sent: 0, skipped: 1 });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", attempts: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.setSystemTime((nowSec + CIRCUIT_PROBE_INTERVAL_SEC) * 1000);
    mockFetch([{ match: () => true, body: { ok: true } }]);
    expect((await drainTelegramDigestOutbox(db, creds)).sent).toBe(1);
    expect(sqlite.prepare("SELECT json_extract(value, '$.state') AS state FROM cache WHERE key='circuit:telegram-api'").get())
      .toEqual({ state: "closed" });
  });

  it("resumes a split appendix from the first unconfirmed chunk without replaying accepted chunks", async () => {
    const { sqlite, db } = fixtures.open();
    const successActions = [{ key: "telegram:appendix-pointer", value: "large-edition" }];
    const enqueue = await enqueueDaily(db, {
      appendixHtml: `<b>Tracking Changes</b>\n\n${"long appendix line\n".repeat(500)}`,
      successActions,
    });
    expect(enqueue.chunks.length).toBeGreaterThan(1);
    expect(enqueue.chunks.every((chunk) => chunk.length <= 4000)).toBe(true);
    const storedChunks = [...enqueue.chunks];
    const fetchMock = mockFetch([{
      match: () => true,
      outcomes: [
        { body: { ok: true } },
        { body: { ok: false, parameters: { retry_after: 30 } }, status: 429 },
      ],
    }]);

    const first = await deliverDaily(db);
    expect(first).toMatchObject({ outcome: "pending", chunksSent: 1, nextChunkIndex: 1 });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", next_chunk_index: 1 });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(successActions[0]!.key)).toBeUndefined();

    const retryAt = loadEdition(sqlite).next_attempt_at!;
    vi.setSystemTime(retryAt * 1_000);
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const retry = await drainTelegramDigestOutbox(db, creds);

    expect(retry.sent).toBe(1);
    expect(telegramRequestText(fetchMock.mock.calls[0]!)).toBe(storedChunks[0]);
    expect(telegramRequestText(fetchMock.mock.calls[1]!)).toBe(storedChunks[1]);
    expect(telegramRequestText(fetchMock.mock.calls[2]!)).toBe(storedChunks[1]);
    expect(fetchMock.mock.calls.slice(2).map(telegramRequestText)).toEqual(storedChunks.slice(1));
    expect(loadEdition(sqlite)).toMatchObject({ state: "sent", next_chunk_index: storedChunks.length });
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(successActions[0]!.key))
      .toMatchObject({ value: "large-edition" });
  });

  it("fences network ambiguity and never replays it automatically", async () => {
    const { sqlite, db } = fixtures.open();
    const successActions = [{ key: "telegram:appendix-pointer", value: "uncertain-edition" }];
    await enqueueDaily(db, { successActions });
    const fetchMock = mockFetch([{ match: () => true, outcomes: [new DOMException("timed out after request start", "TimeoutError")] }]);

    const result = await deliverDaily(db);
    expect(result).toMatchObject({ outcome: "execution_unknown", errorClass: "timeout" });
    expect(loadEdition(sqlite)).toMatchObject({ state: "execution_unknown", next_chunk_index: 0 });

    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    const retry = await drainTelegramDigestOutbox(db, creds);
    expect(retry).toMatchObject({ due: 0, attempted: 0, retainedExecutionUnknown: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(successActions[0]!.key)).toBeUndefined();
  });

  it("returns a positively unsent request to pending instead of fencing it", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    vi.mocked(sendToChat).mockResolvedValueOnce({
      ok: false, blocked: false, retryable: true, permanentFailure: false, statusCode: null,
      errorClass: "timeout", delivery: "retryable_failure", retryAfterSec: null, definitelyUnsent: true,
    });

    expect(await deliverDaily(db)).toMatchObject({ outcome: "pending", errorClass: "timeout" });
    expect(loadEdition(sqlite)).toMatchObject({ state: "pending", next_chunk_index: 0, last_status_code: null });
  });

  it("bounds retained review counts to the terminal operator-review window while keeping forensic totals", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = Math.floor(Date.now() / 1000);
    const insertTerminalRow = (
      editionKey: string,
      state: "execution_unknown" | "failed_permanent",
      updatedAtAgoSec: number,
    ) => {
      sqlite.prepare(
        `INSERT INTO telegram_digest_outbox (
           edition_key, digest_kind, digest_generated_at, target_chat_id,
           payload_chunks_json, success_actions_json, safety_context_json, state, next_attempt_at,
           last_error_class, created_at, updated_at
         ) VALUES (?, 'daily', ?, ?, '[]', '[]', ?, ?, NULL, 'stale_safety_identity:identity-mismatch', ?, ?)`,
      ).run(
        editionKey,
        nowSec,
        creds.chatId,
        JSON.stringify(safetyContext),
        state,
        nowSec - updatedAtAgoSec,
        nowSec - updatedAtAgoSec,
      );
    };
    insertTerminalRow("daily:2026-06-10", "failed_permanent", 30 * 86_400);
    insertTerminalRow("daily:2026-06-11", "execution_unknown", 30 * 86_400);
    insertTerminalRow("daily:2026-07-09", "failed_permanent", 86_400);
    const fetchMock = mockFetch([], { requireMatch: true });

    const summary = await drainTelegramDigestOutbox(db, creds);

    expect(summary).toMatchObject({
      due: 0,
      attempted: 0,
      retainedExecutionUnknown: 0,
      retainedFailedPermanent: 1,
      retainedExecutionUnknownTotal: 1,
      retainedFailedPermanentTotal: 2,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM telegram_digest_outbox WHERE state IN ('execution_unknown', 'failed_permanent')")
        .get(),
    ).toEqual({ count: 3 });
  });

  it("terminalizes a daily edition that exhausts its retry budget", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const fetchMock = mockFetch([{
      match: () => true,
      body: { ok: false, description: "server unavailable" },
      status: 503,
    }]);

    for (let attempt = 1; attempt <= 13; attempt++) {
      const result = await deliverDaily(db);
      const row = loadEdition(sqlite);
      expect(row.attempts).toBe(attempt);
      if (attempt < 13) {
        expect(result).toMatchObject({ outcome: "pending", errorClass: "server_error" });
        expect(row.state).toBe("pending");
        vi.setSystemTime(row.next_attempt_at! * 1_000);
      } else {
        expect(result).toMatchObject({
          outcome: "failed_permanent",
          state: "failed_permanent",
          errorClass: "retry_budget_exhausted:server_error",
          retryAfterSec: null,
        });
      }
    }

    expect(fetchMock).toHaveBeenCalledTimes(13);
    expect(loadEdition(sqlite)).toMatchObject({
      state: "failed_permanent",
      last_error_class: "retry_budget_exhausted:server_error",
      last_status_code: 503,
      attempts: 13,
    });
  });

  it("terminalizes an aged daily edition on its next retryable failure", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db, { digestGeneratedAt: Math.floor(Date.now() / 1000) - 25 * 60 * 60 });
    const fetchMock = mockFetch([{
      match: () => true,
      body: { ok: false, description: "server unavailable" },
      status: 503,
    }]);

    const result = await deliverDaily(db);

    expect(result).toMatchObject({
      outcome: "failed_permanent",
      errorClass: "edition_age_exceeded:server_error",
    });
    expect(loadEdition(sqlite)).toMatchObject({
      state: "failed_permanent",
      last_error_class: "edition_age_exceeded:server_error",
      attempts: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("turns an expired sending owner into execution_unknown without replay", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const nowSec = Math.floor(Date.now() / 1000);
    sqlite.prepare(
      `UPDATE telegram_digest_outbox
          SET state = 'sending', delivery_owner = 'abandoned', delivery_generation = 1,
              delivery_claim_expires_at = ?`,
    ).run(nowSec - 1);
    const fetchMock = mockFetch([], { requireMatch: true });

    const summary = await drainTelegramDigestOutbox(db, creds);

    expect(summary).toMatchObject({ due: 0, attempted: 0, staleSendingReconciled: 1 });
    expect(loadEdition(sqlite)).toMatchObject({
      state: "execution_unknown",
      last_error_class: "delivery_owner_lost",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([null, "{}", "[1]", "invalid"])("terminalizes an unreadable stored payload before opening a send claim (%s)", async (consumed) => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    // Rows are immutable delivery input and outlive deploys, so a stored
    // edition can carry more success actions than the delivery reader admits.
    const overBoundActions = Array.from({ length: 21 }, (_, index) => ({
      key: `telegram:appendix-pointer-${index + 1}`,
      value: `edition-${index + 1}`,
    }));
    sqlite
      .prepare("UPDATE telegram_digest_outbox SET success_actions_json = ? WHERE edition_key = ?")
      .run(JSON.stringify(consumed == null ? overBoundActions : [
        { key: "telegram:tracked-stablecoins-consumed", value: consumed },
      ]), "daily:2026-07-10");
    const fetchMock = mockFetch([], { requireMatch: true });

    const result = await deliverDaily(db);

    expect(result).toMatchObject({ outcome: "failed_permanent", chunksSent: 0, chunkCount: 0 });
    expect(result.errorClass).toMatch(/^invalid_stored_payload:/);
    expect(loadEdition(sqlite)).toMatchObject({
      state: "failed_permanent",
      attempts: 0,
      delivery_owner: null,
      delivery_generation: 0,
      last_error_class: expect.stringMatching(/^invalid_stored_payload:/),
    });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(Date.now() + (TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC + 60) * 1_000));
    const summary = await drainTelegramDigestOutbox(db, creds);
    expect(summary).toMatchObject({
      attempted: 0,
      retainedExecutionUnknown: 0,
      retainedFailedPermanent: 1,
    });
    expect(loadEdition(sqlite)).toMatchObject({ state: "failed_permanent" });

    // A later run of the same edition reports the named terminal state instead
    // of throwing while reading a payload it can never send.
    const replay = await deliverDaily(db);
    expect(replay).toMatchObject({
      outcome: "skipped",
      state: "failed_permanent",
      chunkCount: 1,
      errorClass: expect.stringMatching(/^invalid_stored_payload:/),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects more success actions than the delivery reader admits", async () => {
    const { sqlite, db } = fixtures.open();
    const overBoundActions = Array.from({ length: 21 }, (_, index) => ({
      key: `telegram:appendix-pointer-${index + 1}`,
      value: `edition-${index + 1}`,
    }));

    await expect(enqueueDaily(db, { successActions: overBoundActions }))
      .rejects.toThrow("delivery limit");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_digest_outbox").get())
      .toEqual({ count: 0 });
  });

  it("does not let a stale accepted-chunk writer overwrite a newer owner generation", async () => {
    const { sqlite, db: baseDb } = fixtures.open();
    await enqueueDaily(baseDb);
    let replacedOwner = false;
    const db = {
      ...baseDb,
      prepare(sql: string) {
        const statement = baseDb.prepare(sql);
        if (!sql.includes("SET next_chunk_index = ?")) return statement;
        return {
          ...statement,
          bind: (...binds: unknown[]) => {
            const bound = statement.bind(...binds);
            return {
              ...bound,
              run: async () => {
                if (!replacedOwner) {
                  replacedOwner = true;
                  sqlite.prepare(
                    `UPDATE telegram_digest_outbox
                        SET delivery_owner = 'new-owner', delivery_generation = delivery_generation + 1
                      WHERE edition_key = 'daily:2026-07-10'`,
                  ).run();
                }
                throw new Error("fault after Telegram acceptance");
              },
            } as unknown as D1PreparedStatement;
          },
        } as D1PreparedStatement;
      },
    } as D1Database;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockFetch([{ match: () => true, body: { ok: true } }]);

    await expect(deliverDaily(db))
      .rejects.toThrow("fault after Telegram acceptance");

    expect(loadEdition(sqlite)).toMatchObject({
      state: "sending",
      delivery_owner: "new-owner",
      delivery_generation: 2,
    });
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "telegram_digest_ambiguity_persistence_lost",
      metadata: { editionKey: "daily:2026-07-10" },
    });
  });

  it("keeps confirmed permanent rejection distinct from ambiguous execution", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const fetchMock = mockFetch([{
      match: () => true,
      body: { ok: false, description: "Bad Request: can't parse entities" },
      status: 400,
    }]);

    const result = await deliverDaily(db);
    expect(result).toMatchObject({ outcome: "failed_permanent", errorClass: "formatting_error" });
    expect(loadEdition(sqlite)).toMatchObject({
      state: "failed_permanent",
      last_error_class: "formatting_error",
      last_status_code: 400,
    });

    await drainTelegramDigestOutbox(db, creds);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves the first immutable edition and reports a later payload mismatch", async () => {
    const { sqlite, db } = fixtures.open();
    const first = await enqueueDaily(db);
    const second = await enqueueDaily(db, { extended: "Different regenerated copy." });

    expect(first).toMatchObject({ created: true, payloadMatched: true });
    expect(second).toMatchObject({ created: false, payloadMatched: false });
    expect(JSON.parse(loadEdition(sqlite).payload_chunks_json)).toEqual(first.chunks);
  });

  it("delivers an earlier policy's immutable chunks without re-splitting or replacing them", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    const retained = ["<b>Retained first chunk</b>", "<u>Retained second chunk</u>"];
    sqlite.prepare("UPDATE telegram_digest_outbox SET payload_chunks_json = ? WHERE edition_key = ?")
      .run(JSON.stringify(retained), "daily:2026-07-10");
    const candidate = await enqueueDaily(db);
    expect(candidate).toMatchObject({ created: false, payloadMatched: false });
    expect(JSON.parse(loadEdition(sqlite).payload_chunks_json)).toEqual(retained);
    const fetchMock = mockFetch([{ match: () => true, body: { ok: true } }]);
    expect(await deliverDaily(db))
      .toMatchObject({ outcome: "sent", chunksSent: 2 });
    expect(fetchMock.mock.calls.map(telegramRequestText)).toEqual(retained);
    expect(JSON.parse(loadEdition(sqlite).payload_chunks_json)).toEqual(retained);
  });

  it("includes the typed map identity in immutable edition equality", async () => {
    const { sqlite, db } = fixtures.open();
    const first = await enqueueDaily(db, {
      mapImageUrl: "https://pharos.watch/safety-scores/map.png?date=2026-07-10",
      mapDate: "2026-07-10",
    });
    const second = await enqueueDaily(db, {
      mapImageUrl: "https://pharos.watch/safety-scores/map.png?date=2026-07-09",
      mapDate: "2026-07-09",
    });

    expect(first).toMatchObject({ created: true, payloadMatched: true });
    expect(second).toMatchObject({ created: false, payloadMatched: false });
    expect(loadEdition(sqlite)).toMatchObject({
      map_image_url: "https://pharos.watch/safety-scores/map.png?date=2026-07-10",
      map_date: "2026-07-10",
      media_state: "pending",
    });
  });

  it("keeps the migration compatible with the previous Worker's insert shape", () => {
    const { sqlite } = fixtures.open();
    const nowSec = Math.floor(Date.now() / 1000);
    sqlite.prepare(
      `INSERT INTO telegram_digest_outbox (
         edition_key, digest_kind, digest_generated_at, target_chat_id,
         payload_chunks_json, success_actions_json, safety_context_json, state, next_attempt_at,
         created_at, updated_at
       ) VALUES (?, 'daily', ?, ?, ?, '[]', ?, 'pending', ?, ?, ?)`,
    ).run(
      "daily:legacy-worker",
      nowSec,
      creds.chatId,
      JSON.stringify(["Legacy Worker payload"]),
      JSON.stringify(safetyContext),
      nowSec,
      nowSec,
      nowSec,
    );

    expect(loadEdition(sqlite, "daily:legacy-worker")).toMatchObject({
      map_image_url: null,
      map_date: null,
      media_state: "none",
      state: "pending",
      next_chunk_index: 0,
    });
    expect(() => sqlite.prepare(
      "UPDATE telegram_digest_outbox SET media_state = 'invalid' WHERE edition_key = ?",
    ).run("daily:legacy-worker")).toThrow();
  });

  it("refuses to enqueue safety claims without an identified publication", async () => {
    const { sqlite, db } = fixtures.open();

    await expect(enqueueDaily(db, {
      title: "USDT Safety Score",
      extended: "USDT retained an A grade.",
    })).rejects.toThrow("without an identified publication");
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_digest_outbox").get(),
    ).toEqual({ count: 0 });
  });

  it("terminalizes an unbound safety claim restored from persisted chunks before sending", async () => {
    const { sqlite, db } = fixtures.open();
    await enqueueDaily(db);
    sqlite
      .prepare("UPDATE telegram_digest_outbox SET payload_chunks_json = ? WHERE edition_key = ?")
      .run(
        JSON.stringify(["USDT's Safety Score remains A."]),
        "daily:2026-07-10",
      );
    await expectPermanentFailure(db, sqlite, "unbound_safety_copy:safety-score");
    expect(checkDigestSafetyContextForDelivery).not.toHaveBeenCalled();
  });

  it("terminalizes a queued edition authored under a stale exact safety identity before sending", async () => {
    const { sqlite, db } = fixtures.open();
    const authoredIdentity = {
      model: "v9" as const,
      schemaVersion: 1 as const,
      methodologyVersion: "9.0",
      policyId: "safety-score-v9",
      policyDigest: "a".repeat(64),
      evaluationBuildDigest: "b".repeat(64),
      baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
      publicationGenerationId: "report-cards:v9:old",
    };
    await enqueueDaily(db, {
      safetyContext: {
        status: "available",
        expectedModel: "v9",
        identity: authoredIdentity,
        publishedAt: Math.floor(Date.now() / 1000) - 60,
        reason: null,
      },
    });
    vi.mocked(checkDigestSafetyContextForDelivery).mockResolvedValueOnce({
      kind: "stale",
      reason: "identity-mismatch",
    });
    await expectPermanentFailure(db, sqlite, "stale_safety_identity:identity-mismatch");
  });

  it.each([
    ["owner", "delivery_owner = 'new-owner'"],
    ["generation", "delivery_generation = delivery_generation + 1"],
    ["state", "state = 'execution_unknown'"],
    ["media", "media_state = 'pending'"],
    ["cursor", "next_chunk_index = next_chunk_index - 1"],
  ])("leaves appendix, weekly metadata and edition unchanged when finalization loses its %s fence", async (_name, mutation) => {
    const { sqlite, db } = fixtures.open();
    const { generatedAt } = await enqueueWeeklyWithActions(db, sqlite);
    const beforeEffects = loadFinalizationEffects(sqlite, generatedAt);
    const batch = db.batch.bind(db);
    let beforeEdition: StoredEdition | undefined;
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      sqlite.prepare(
        `UPDATE telegram_digest_outbox SET ${mutation} WHERE edition_key = ?`,
      ).run("weekly:2026-07-10");
      beforeEdition = loadEdition(sqlite, "weekly:2026-07-10");
      return batch(statements);
    });
    const fetchMock = mockFetch([{ match: () => true, body: { ok: true } }]);

    await expect(deliverTelegramDigestEdition(db, creds, "weekly:2026-07-10"))
      .rejects.toThrow("terminal batch strict statement failed");

    expect(beforeEdition).toBeDefined();
    expect(loadEdition(sqlite, "weekly:2026-07-10")).toEqual(beforeEdition);
    expect(loadFinalizationEffects(sqlite, generatedAt)).toEqual(beforeEffects);
    const replay = await deliverTelegramDigestEdition(db, creds, "weekly:2026-07-10");
    expect(replay.outcome).toBe("skipped");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rolls back every success action on terminal SQL failure without touching historical metadata or replaying acceptance", async () => {
    const { sqlite, db } = fixtures.open();
    const { generatedAt } = await enqueueWeeklyWithActions(db, sqlite);
    const beforeEffects = loadFinalizationEffects(sqlite, generatedAt);
    sqlite.exec(`
      CREATE TRIGGER fail_digest_terminal BEFORE UPDATE OF state ON telegram_digest_outbox
      WHEN NEW.state = 'sent'
      BEGIN SELECT RAISE(ABORT, 'terminal SQL failure'); END;
    `);
    const fetchMock = mockFetch([{ match: () => true, body: { ok: true } }]);

    await expect(deliverTelegramDigestEdition(db, creds, "weekly:2026-07-10"))
      .rejects.toThrow("terminal SQL failure");

    expect(loadFinalizationEffects(sqlite, generatedAt)).toEqual(beforeEffects);
    expect(loadEdition(sqlite, "weekly:2026-07-10")).toMatchObject({
      state: "execution_unknown",
      next_chunk_index: 1,
      last_error_class: expect.stringContaining("accepted_edition_persistence_failed:"),
    });
    sqlite.exec("DROP TRIGGER fail_digest_terminal");
    const replay = await deliverTelegramDigestEdition(db, creds, "weekly:2026-07-10");
    expect(replay.outcome).toBe("skipped");
    expect(loadFinalizationEffects(sqlite, generatedAt)).toEqual(beforeEffects);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, "{}", "[1]", "invalid"])("commits exact-owner appendix actions once with sent, isolating malformed pending state (%s)", async (pending) => {
    const { sqlite, db } = fixtures.open();
    const { generatedAt, digestMeta } = await enqueueWeeklyWithActions(db, sqlite);
    if (pending === null) sqlite.prepare("DELETE FROM cache WHERE key = ?").run("telegram:tracked-stablecoins-pending");
    if (typeof pending === "string") {
      const batch = db.batch.bind(db);
      vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
        sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'telegram:tracked-stablecoins-pending'").run(pending);
        return batch(statements);
      });
    }
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = mockFetch([{ match: () => true, body: { ok: true } }]);

    await deliverTelegramDigestEdition(db, creds, "weekly:2026-07-10");

    const row = sqlite.prepare("SELECT digest_meta FROM daily_digest WHERE generated_at = ?").get(generatedAt) as {
      digest_meta: string;
    };
    expect(row.digest_meta).toBe(digestMeta);
    expect(loadEdition(sqlite, "weekly:2026-07-10")).toMatchObject({
      state: "sent",
      next_chunk_index: 1,
      delivery_generation: 1,
      media_state: "none",
    });
    expect(loadFinalizationEffects(sqlite, generatedAt).appendix).toEqual([
      { key: "telegram:appendix-pointer", value: "weekly-edition", updated_at: generatedAt },
      { key: "telegram:new-appendix-pointer", value: "new-weekly-edition", updated_at: generatedAt },
      { key: "telegram:tracked-stablecoins-pending", value: pending ?? "[]", updated_at: typeof pending === "string" ? generatedAt - 60 : generatedAt },
    ]);
    if (typeof pending === "string") expect(warning).toHaveBeenCalledWith(expect.stringContaining('"reason":"invalid_tracked_pending"'));
    const committed = loadFinalizationEffects(sqlite, generatedAt);
    await enqueueDaily(db, {
      successActions: [{ key: "telegram:appendix-pointer", value: "newer-pending-edition" }],
    });
    vi.setSystemTime(Date.now() + 60_000);
    const replay = await deliverTelegramDigestEdition(db, creds, "weekly:2026-07-10");
    expect(replay).toMatchObject({ outcome: "skipped", state: "sent" });
    expect(loadFinalizationEffects(sqlite, generatedAt)).toEqual(committed);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the claim TTL above one Bot API timeout", () => {
    expect(TELEGRAM_DIGEST_OUTBOX_CLAIM_TTL_SEC).toBeGreaterThan(10);
  });
});
