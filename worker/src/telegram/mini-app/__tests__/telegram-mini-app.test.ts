import { readJsonResponse } from "../../../test-helpers/__shared/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_TOKEN,
  NOW_SEC,
  historyMatches,
  makeMiniAppDb,
  makeMiniAppRequest,
  makeStreamedMiniAppRequest,
  makeVersionedMiniAppRequest,
  privateInitData,
  signedInitData,
  stateReadTables,
} from "./telegram-mini-app.test-support.ts";
import {
  TELEGRAM_MINI_APP_CATALOG_VERSION,
  TELEGRAM_MINI_APP_CONTRACT_VERSION,
  TelegramMiniAppContextResponseSchema,
  TelegramMiniAppSnapshotSchema,
} from "@shared/lib/telegram-mini-app-contract";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { WORKER_ACTIVE_STABLECOINS, WORKER_PRE_LAUNCH_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { buildDewsStablecoinIdsDigest, DEWS_PUBLICATION_POINTER_CACHE_KEY } from "../../../lib/dews-publication-pointer";
import * as safetyScoreIndex from "../../../lib/safety-score-index";
import { createMiniAppSqlite } from "../../webhook/__tests__/telegram-sqlite.test-support.ts";
import type { DatabaseSync } from "node:sqlite";
import type { SqliteD1Options } from "@shared/test-utils/sqlite-d1";
import { PAUSE_SENTINEL_TS } from "@shared/lib/telegram-delivery-policy";
import { FROZEN_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isQuietHoursActive } from "../../common/quiet-hours";

const { handleTelegramMiniAppMutation, handleTelegramMiniAppSession } = await import("../telegram-mini-app");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_SEC * 1000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SESSION_PATH = "/api/telegram-mini-app/session";
type SessionDb = Parameters<typeof handleTelegramMiniAppSession>[0];

function postSession(db: SessionDb, body: unknown, botTokenPrevious?: string, execCtx?: ExecutionContext): Promise<Response> {
  return handleTelegramMiniAppSession(db, makeMiniAppRequest(SESSION_PATH, body), BOT_TOKEN, botTokenPrevious, execCtx);
}

function postVersionedSession(db: SessionDb, body: unknown, versions?: { contractVersion?: string; catalogVersion?: string }): Promise<Response> {
  return handleTelegramMiniAppSession(db, makeVersionedMiniAppRequest(SESSION_PATH, body, versions), BOT_TOKEN);
}

function chatInitData(chatType: string, ageSec = 60, token?: string): Promise<string> {
  return signedInitData({ auth_date: String(NOW_SEC - ageSec), chat_type: chatType, user: JSON.stringify({ id: 42, username: "alice" }) }, token);
}

function unsignedInitData(hash: string, user: Record<string, unknown> = { id: 42, username: "alice" }): string {
  return new URLSearchParams({ auth_date: String(NOW_SEC - 60), hash, user: JSON.stringify(user) }).toString();
}

function usageRows(db: ReturnType<typeof makeMiniAppDb>, eventType: string) {
  return db.getHistory().filter((entry) => entry.sql.includes("INSERT INTO telegram_usage_daily") && entry.binds.includes(eventType));
}

function cooldownTables(cooldownKey: string, windowStartSec: number) {
  return [
    { match: "INSERT INTO cache (key, value, updated_at)", matchBinds: [cooldownKey, "1", NOW_SEC, windowStartSec], rows: [], runMeta: { changes: 0 } },
    { match: "SELECT updated_at FROM cache WHERE key = ?", matchBinds: [cooldownKey], rows: [{ updated_at: NOW_SEC - 1 }] },
  ];
}

async function staleMutationCooldown(): Promise<{ initData: string; cooldownKey: string }> {
  const initData = await chatInitData("private", 301);
  const hashPrefix = new URLSearchParams(initData).get("hash")!.slice(0, 16);
  return { initData, cooldownKey: `telegram:command-cooldown:42:mini-app:stale:mini_app_mutation_denied:${hashPrefix}` };
}

async function postContext(db: SessionDb, initData: string, contextRequest: unknown) {
  return TelegramMiniAppContextResponseSchema.parse(await readJsonResponse(await postVersionedSession(db, { initData, contextRequest }), 200)).context;
}

async function postCoinsContext(db: SessionDb, initData: string, stablecoinIds: string[]) {
  const context = await postContext(db, initData, { kind: "coins", stablecoinIds });
  if (context.kind !== "coins") throw new Error("Expected coins");
  return context;
}

type MiniAppSqlite = ReturnType<typeof createMiniAppSqlite>["sqlite"];

function usdAsset(id: string, symbol: string, name: string, price: number, circulating: number, observedAgoSec = 30) {
  return { id, symbol, name, pegType: "peggedUSD", price, priceSource: "coingecko", priceObservedAt: NOW_SEC - observedAgoSec, circulating: { peggedUSD: circulating } };
}

function seedStablecoins(sqlite: MiniAppSqlite, peggedAssets: object[], updatedAgoSec = 30): void {
  sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = 'stablecoins'").run(JSON.stringify({ peggedAssets }), NOW_SEC - updatedAgoSec);
}

function seedCensus(sqlite: MiniAppSqlite, count: number): void {
  sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata) VALUES ('sync-stablecoins', ?, 1000, 'ok', 150, ?)").run(NOW_SEC - 30, JSON.stringify({
    cacheWriteMode: "published",
    capabilities: { depegPipeline: true },
    quality: { depegObservation: { scope: "psi-non-nav-before-supply-floor", evaluatedAt: NOW_SEC - 30, eligibleCount: count, observedCount: count, unavailableCount: 0, belowFloorCount: 0, reasonCounts: {} } },
  }));
}

function insertDepeg(sqlite: MiniAppSqlite, id: string, symbol: string, peakBps: number, startedAt: number, price: number): void {
  sqlite.prepare("INSERT INTO depeg_events (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peak_price, peg_reference, source) VALUES (?, ?, 'peggedUSD', 'below', ?, ?, ?, ?, 1, 'live')").run(id, symbol, peakBps, startedAt, price, price);
}

function mockSafetyIndex(kind: "v9" | "held", publicationGenerationId: string, expectedCount: number, cards: object[]): void {
  vi.spyOn(safetyScoreIndex, "loadActiveSafetyScoreIndex").mockResolvedValue({
    kind,
    ...(kind === "held" ? { reason: "v9-publication-held", detail: "held" } : {}),
    snapshot: {
      lifecycle: "active",
      safetyScoreIdentity: { publicationGenerationId, methodologyVersion: "9.0" } as never,
      methodology: { version: "9.0" },
      asOfSec: NOW_SEC - 60,
      updatedAt: NOW_SEC - 60,
      publicationHealth: {} as never,
      completeness: { expectedCount },
      cards: cards as never,
    },
  } as never);
}

describe("handleTelegramMiniAppSession", () => {
  it("returns a compact versioned snapshot while legacy clients retain the full catalog", async () => {
    const initData = await privateInitData();
    const compactResponse = await postVersionedSession(makeMiniAppDb(stateReadTables()), { initData });
    const compactText = await compactResponse.text();
    const compact = TelegramMiniAppSnapshotSchema.parse(JSON.parse(compactText));
    const legacyText = await (await postSession(makeMiniAppDb(stateReadTables()), { initData })).text();
    const legacy = JSON.parse(legacyText) as {
      viewer?: Record<string, unknown>;
      catalog?: { searchableCoins?: unknown[] };
    };

    expect(compactResponse.status).toBe(200);
    expect(compact).toMatchObject({
      contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION,
      catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      serverNowSec: NOW_SEC,
      stateRevision: expect.stringMatching(/^state-v1-/),
    });
    expect(compact.state.viewer.mutationAuthExpiresAt).toBe(NOW_SEC - 60 + 301);
    expect(compact.state.directStateProof).toEqual({
      preferenceGeneration: 0,
      directFingerprint: expect.stringMatching(/^direct-v1-[0-9]+-[0-9a-f]{8}$/),
    });
    expect(compact).not.toHaveProperty("catalog");
    expect(compact.state).not.toHaveProperty("catalog");
    expect(legacy).not.toHaveProperty("serverNowSec");
    expect(legacy).not.toHaveProperty("directStateProof");
    expect(legacy.viewer).not.toHaveProperty("mutationAuthExpiresAt");
    expect(legacy.catalog?.searchableCoins?.length).toBeGreaterThan(300);
    expect(compactText.length).toBeLessThan(legacyText.length / 10);
  });

  it("rejects version skew before auth, cooldown, or analytics writes", async () => {
    const db = makeMiniAppDb();
    expect(await readJsonResponse(await postVersionedSession(db, { initData: "not-signed" }, { catalogVersion: "catalog-v0-stale" }), 409)).toMatchObject({
      code: "catalog-version-mismatch",
      contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION,
      catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
    });
    expect(db.getHistory()).toEqual([]);
  });

  it("returns private-chat state", async () => {
    const db = makeMiniAppDb(stateReadTables({
      subscriber: { global_alert_dews: 1, global_alert_depeg: 0, global_alert_safety: 0, global_alert_launch: 0, global_depeg_worsening_bps_step: 250, quiet_hours_enabled: 0, quiet_hours_start_utc: null, quiet_hours_end_utc: null, timezone: null, alert_snooze_until_ts: null },
      subscriptions: [{ stablecoin_id: "usdc-circle", alert_dews: 1, alert_depeg: 1, alert_safety: 0, alert_launch: 0, alert_dews_override: 1, alert_depeg_override: 1, dews_min_band: "ALERT", safety_mode: null, depeg_worsening_bps_step: 250, alert_snooze_until_ts: null }],
    }));

    const response = await postSession(db, { initData: await privateInitData() });
    const body = await readJsonResponse<{ subscriber: object; catalog: { searchableCoins: unknown[] } }>(response, 200);

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toMatchObject({
      viewer: { canMutate: true, chatId: "42" },
      subscriber: { exists: true, snoozeUntilTs: null },
    });
    expect(body.subscriber).not.toHaveProperty("recap");
    expect(body).toHaveProperty("subscriptions.0", expect.objectContaining({
      stablecoinId: "usdc-circle",
      symbol: "USDC",
      alertTypes: expect.objectContaining({ dews: true, depeg: true }),
      alertOverrides: expect.objectContaining({ dews: true, depeg: true }),
    }));
    expect(body.catalog.searchableCoins.length).toBeGreaterThan(0);
  });

  it.each([
    ["available when the chat has no diagnostics row", undefined, true],
    ["unavailable when the diagnostics read fails", { match: "FROM telegram_chat_delivery_diagnostics", error: new Error("diagnostics unavailable") }, false],
  ] as const)("publishes health diagnostics as %s", async (_case, failOn, diagnosticsAvailable) => {
    const db = makeMiniAppDb(stateReadTables(), failOn ? { failOn } : undefined);
    expect(await readJsonResponse(await postSession(db, { initData: await privateInitData() }), 200)).toMatchObject({
      health: { diagnosticsAvailable, lastSuccessfulDeliveryAt: null, lastSuccessfulReplyAt: null },
    });
  });

  it("reports followed-group membership as unknown, never empty, when the market-cap cache is unreadable", async () => {
    const db = makeMiniAppDb(stateReadTables({
      presets: [{ preset_id: "usd-top25", alert_dews: 1, alert_depeg: 1, alert_safety: 0, depeg_worsening_bps_step: null }],
    }));
    const body = await readJsonResponse<{ presets: unknown[] }>(await postSession(db, { initData: await privateInitData() }), 200);
    expect(body.presets).toEqual([expect.objectContaining({ id: "usd-top25", memberIds: null })]);
  });

  it("hides inert rows but keeps marker-backed local-off and snooze-only rows", async () => {
    const inert = { alert_dews: 0, alert_depeg: 0, alert_safety: 0, alert_launch: 0, dews_min_band: null, safety_mode: null, depeg_worsening_bps_step: null, alert_snooze_until_ts: null };
    const db = makeMiniAppDb(stateReadTables({
      subscriptions: [
        { ...inert, stablecoin_id: "usdt-tether" },
        { ...inert, stablecoin_id: "pyusd-paypal", alert_dews_override: 1 },
        { ...inert, stablecoin_id: "usdc-circle", alert_snooze_until_ts: NOW_SEC + 3600 },
        { ...inert, stablecoin_id: "eurc-circle", alert_dews: 1, dews_min_band: "ALERT" },
      ],
    }));
    const body = await readJsonResponse<{ subscriptions: Array<{ stablecoinId: string }> }>(await postSession(db, { initData: await privateInitData() }), 200);

    expect(body.subscriptions.map((row) => row.stablecoinId)).toEqual(["pyusd-paypal", "usdc-circle", "eurc-circle"]);
    expect(body.subscriptions[0]).toMatchObject({ stablecoinId: "pyusd-paypal", alertOverrides: { dews: true } });
    expect(body.subscriptions[1]).toMatchObject({ stablecoinId: "usdc-circle", snoozeUntilTs: NOW_SEC + 3600 });
  });

  it("keeps stale-but-valid sessions read-only", async () => {
    const body = await readJsonResponse(await postSession(makeMiniAppDb(stateReadTables()), { initData: await privateInitData(3_600) }), 200);
    expect(body).toMatchObject({ viewer: { canMutate: false, mutationBlockReason: "stale-auth" } });
  });

  it("marks group launches read-only", async () => {
    const initData = await chatInitData("supergroup");
    expect(await readJsonResponse(await postSession(makeMiniAppDb(), { initData }), 200)).toMatchObject({
      viewer: { canMutate: false, mutationBlockReason: "not-private" },
    });
    const v10Group = TelegramMiniAppSnapshotSchema.parse(await readJsonResponse(await postVersionedSession(makeMiniAppDb(), { initData }), 200));
    expect(v10Group.state.viewer.mutationAuthExpiresAt).toBeNull();
    expect(v10Group.state.directStateProof).toBeNull();
  });

  it.each([
    ["treats direct-link sender launches as mutable private-chat state", "sender", { chatId: "42", chatType: "sender", canMutate: true, mutationBlockReason: null }],
    ["marks channel launches read-only without loading channel-scoped rows", "channel", { chatId: null, chatType: "channel", canMutate: false, mutationBlockReason: "not-private" }],
  ] as const)("%s", async (_name, chatType, viewer) => {
    const db = makeMiniAppDb(chatType === "sender" ? stateReadTables() : []);
    expect(await readJsonResponse(await postSession(db, { initData: await chatInitData(chatType) }), 200)).toMatchObject({ viewer });
    if (chatType === "channel") expect(db.getHistory().some((entry) => entry.sql.includes("FROM telegram_subscribers"))).toBe(false);
  });

  it("validates session initData with the previous bot token during rotation overlap", async () => {
    const previousToken = "previous-bot-token";
    const initData = await chatInitData("private", 60, previousToken);
    expect(await readJsonResponse(await postSession(makeMiniAppDb(stateReadTables()), { initData }, previousToken), 200)).toMatchObject({
      viewer: { chatId: "42", canMutate: true },
    });
  });

  it("rate-limits repeated session opens after successful auth", async () => {
    const db = makeMiniAppDb(cooldownTables("telegram:command-cooldown:42:mini-app:session", NOW_SEC - 2));

    expect(await readJsonResponse(await postSession(db, { initData: await privateInitData() }), 429)).toMatchObject({ error: "Mini App session rate limited" });
    // P1.3: cooldown denials must emit `mini_app_session_invalid` with the
    // `rate_limited` failure class so abuse signals are visible on dashboards.
    const deniedRows = usageRows(db, "mini_app_session_invalid");
    expect(deniedRows).toHaveLength(1);
    expect(deniedRows[0].binds).toContain("rate_limited");
  });

  it("rejects oversized session bodies with 413 before parsing JSON", async () => {
    const db = makeMiniAppDb();
    const req = new Request(`https://api.pharos.watch${SESSION_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(20 * 1024) },
      body: JSON.stringify({ initData: "x" }),
    });

    const response = await handleTelegramMiniAppSession(db, req, BOT_TOKEN);

    expect(response.status).toBe(413);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    // No state SELECT, cooldown INSERT, HMAC validation, or analytics write fires pre-auth.
    expect(db.getHistory()).toHaveLength(0);
  });

  it("rejects malformed session JSON without pre-auth analytics writes", async () => {
    const db = makeMiniAppDb();
    const req = new Request(`https://api.pharos.watch${SESSION_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(await readJsonResponse(await handleTelegramMiniAppSession(db, req, BOT_TOKEN), 400)).toMatchObject({ code: "validation-error" });
    expect(db.getHistory()).toHaveLength(0);
  });

  it.each([
    ["without relying on Content-Length", {}],
    ["with a lying-small Content-Length through the bounded reader", { "Content-Length": "12" }],
  ])("rejects oversized streamed session bodies %s", async (_case, headers) => {
    const db = makeMiniAppDb();
    const req = makeStreamedMiniAppRequest(SESSION_PATH, ["{\"initData\":\"", "x".repeat(17 * 1024), "\"}"], headers);
    expect(await readJsonResponse(await handleTelegramMiniAppSession(db, req, BOT_TOKEN), 413)).toMatchObject({ code: "body-too-large" });
    // No state SELECT, cooldown INSERT, HMAC validation, or analytics write fires pre-auth.
    expect(db.getHistory()).toHaveLength(0);
  });

  it("rejects malformed hash with 401 and oversized initData via schema with 400, both before HMAC compute", async () => {
    const malformedDb = makeMiniAppDb();
    expect((await postSession(malformedDb, { initData: unsignedInitData("0".repeat(63), { id: 42 }) })).status).toBe(401);
    expect(malformedDb.getHistory()).toHaveLength(0);

    const oversizedDb = makeMiniAppDb();
    const initData = "auth_date=1&hash=" + "a".repeat(64) + "&user=" + encodeURIComponent(JSON.stringify({ id: 42 }));
    expect((await postSession(oversizedDb, { initData: initData + "&padding=" + "x".repeat(8 * 1024) })).status).toBe(400);
    // Schema-validation failures happen before HMAC and must not write analytics.
    expect(oversizedDb.getHistory()).toHaveLength(0);
  });

  it("rejects an unsigned start_param body override", async () => {
    const response = await postSession(makeMiniAppDb(stateReadTables()), { initData: await privateInitData(), startParam: "evil" });
    expect(response.status).toBe(400);
  });

  it("emits mini_app_session_invalid on stale auth but not on invalid signature", async () => {
    // T-63: stale-auth has already passed the HMAC check, so emitting a
    // usage event does not create an unauthenticated-write gate. Invalid
    // signature stays silent.
    // 24h session window + 1s gives stale-auth from the session handler.
    const staleDb = makeMiniAppDb();
    expect((await postSession(staleDb, { initData: await chatInitData("private", 24 * 60 * 60 + 1) })).status).toBe(401);
    const staleInvalidRows = usageRows(staleDb, "mini_app_session_invalid");
    expect(staleInvalidRows).toHaveLength(1);
    expect(staleInvalidRows[0].binds).toContain("stale-auth");

    // Invalid signature: zero-byte hash. Must not write any analytics row.
    const invalidDb = makeMiniAppDb();
    expect((await postSession(invalidDb, { initData: unsignedInitData("0".repeat(64)) })).status).toBe(401);
    expect(invalidDb.getHistory()).toHaveLength(0);
  });

  it("records stale auth telemetry once per expired initData and still returns stale-auth on retry", async () => {
    const { initData, cooldownKey } = await staleMutationCooldown();
    const db = makeMiniAppDb(cooldownTables(cooldownKey, NOW_SEC - 7 * 24 * 60 * 60));

    const response = await handleTelegramMiniAppMutation(db, makeMiniAppRequest("/api/telegram-mini-app/mutate", { initData, operation: { kind: "clear-snooze" } }), BOT_TOKEN);

    // F6: a retry inside the dedupe window must keep the relaunch path, not 429.
    expect(await readJsonResponse(response, 401)).toMatchObject({ code: "stale-auth" });
    expect(historyMatches(db, "INSERT INTO cache (key, value, updated_at)", { 0: cooldownKey })).toBe(true);
    expect(historyMatches(db, "INSERT INTO telegram_usage_daily", {1:"mini_app_mutation_denied"})).toBe(false);
  });

  it("returns 401 stale-auth even when the telemetry dedupe write fails", async () => {
    const { initData, cooldownKey } = await staleMutationCooldown();
    const db = makeMiniAppDb([{
      // The stale-auth telemetry dedupe is a best-effort cache write; a
      // transient D1 failure must not replace the auth verdict.
      match: "INSERT INTO cache (key, value, updated_at)",
      matchBinds: [cooldownKey, "1", NOW_SEC, NOW_SEC - 7 * 24 * 60 * 60],
      rows: [],
      throwError: new Error("D1 DB is overloaded. Requests queued for too long."),
    }]);

    const response = await handleTelegramMiniAppMutation(db, makeMiniAppRequest("/api/telegram-mini-app/mutate", { initData, operation: { kind: "clear-snooze" } }), BOT_TOKEN);

    expect(await readJsonResponse(response, 401)).toMatchObject({ code: "stale-auth" });
  });

  it("does not interpret retired recap launch tokens as an action", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postSession(db, { initData: await privateInitData(60, "recap_watchlist") })).status).toBe(200);
    const row = usageRows(db, "mini_app_session_valid")[0];
    expect(row?.binds).not.toContain("recap_view_watchlist");
    expect(row?.binds).not.toContain("42");
    expect(row?.binds).not.toContain("alice");
  });

  it("offloads post-auth session telemetry to execCtx.waitUntil without invoking it pre-auth", async () => {
    const initData = await privateInitData();
    const waitUntilPromises: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil: vi.fn((promise: Promise<unknown>) => { waitUntilPromises.push(promise); }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    expect((await postSession(makeMiniAppDb(), { initData: "auth_date=1&hash=" + "0".repeat(64) }, undefined, execCtx)).status).toBe(401);
    expect(execCtx.waitUntil).not.toHaveBeenCalled();

    const db = makeMiniAppDb(stateReadTables());
    expect((await postSession(db, { initData }, undefined, execCtx)).status).toBe(200);
    expect(execCtx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilPromises);
    expect(historyMatches(db, "INSERT INTO telegram_usage_daily", { 1: "mini_app_session_valid" })).toBe(true);
  });

  it("enforces v10 negotiation, private-chat boundary, and coin allowlist on scoped contextRequest", async () => {
    const initData = await privateInitData();
    const groupInit = await signedInitData({ auth_date: String(NOW_SEC - 60), chat_type: "supergroup", user: JSON.stringify({ id: 42 }) });
    for (const [request, status, code, extra] of [
      [makeMiniAppRequest(SESSION_PATH, { initData, contextRequest: { kind: "presets" } }), 409, "contract-version-mismatch", { contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION }],
      [makeVersionedMiniAppRequest(SESSION_PATH, { initData, contextRequest: { kind: "presets" } }, { contractVersion: "9" }), 409, "contract-version-mismatch", {}],
      [makeVersionedMiniAppRequest(SESSION_PATH, { initData: groupInit, contextRequest: { kind: "coins", stablecoinIds: ["usdc-circle"] } }), 403, "not-private", {}],
    ] as const) {
      const db = makeMiniAppDb();
      expect(await readJsonResponse(await handleTelegramMiniAppSession(db, request, BOT_TOKEN), status)).toMatchObject({ code, ...extra });
      expect(db.getHistory()).toEqual([]);
    }
    expect(await readJsonResponse(
      await postVersionedSession(makeMiniAppDb(), { initData, contextRequest: { kind: "coins", stablecoinIds: ["removed-from-registry"] } }),
      400,
    )).toMatchObject({ code: "unknown-coin" });
  });

  it("serves scoped coins and presets context with R1-R8 provenance, independent 1s cooldown, and zero duplicate session telemetry", async () => {
    const { db, sqlite } = createMiniAppSqlite();
    try {
      const initData = await privateInitData();
      seedStablecoins(sqlite, [
        usdAsset("usdt-tether", "USDT", "Tether", 0.9999, 2_000_000_000),
        usdAsset("usdc-circle", "USDC", "USD Coin", 0.9871, 1_000_000_000),
        usdAsset("dai-makerdao", "DAI", "Dai", -5, 500_000_000),
      ].map(({ pegType: _legacyRowsOmitPegType, ...asset }) => asset));
      seedCensus(sqlite, 3);
      insertDepeg(sqlite, "usdc-circle", "USDC", -150, NOW_SEC - 600, 0.985);
      const dewsIds = ["usdc-circle", "usdt-tether"];
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
        DEWS_PUBLICATION_POINTER_CACHE_KEY,
        JSON.stringify({
          updatedAt: NOW_SEC - 60,
          source: "compute-dews",
          publishStatus: "published",
          coverageVersion: 2,
          expectedRowCount: dewsIds.length,
          stablecoinIdsDigest: buildDewsStablecoinIdsDigest(dewsIds),
        }),
        NOW_SEC - 60,
      );
      const insertPubDews = sqlite.prepare("INSERT INTO stress_signal_publication_rows (stablecoin_id, computed_at, score, band, signals_json) VALUES (?, ?, ?, ?, '{}')");
      insertPubDews.run("usdc-circle", NOW_SEC - 60, 68, "WARNING");
      insertPubDews.run("usdt-tether", NOW_SEC - 60, 12, "CALM");
      // Older row in stress_signals_latest must NEVER be served for an exact v2 pointer.
      sqlite.prepare("INSERT INTO stress_signals_latest (stablecoin_id, score, band, signals_json, computed_at, updated_at) VALUES ('dai-makerdao', 80, 'DANGER', '{}', ?, ?)").run(NOW_SEC - 300, NOW_SEC - 300);
      mockSafetyIndex("v9", "v9-gen-1", 3, [
        {
          id: "usdc-circle", ratingStatus: "rated", grade: "A-", score: 86,
          partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["exit"], causes: ["A"] },
        },
        { id: "usdt-tether", ratingStatus: "not-rated", grade: "NR", score: null, partialEvidence: null },
        // Malformed rated card gets quarantined per-asset without failing the rest.
        { id: "dai-makerdao", ratingStatus: "rated", grade: "B", score: 999, partialEvidence: null },
      ]);

      // Normal session open followed immediately by context request succeeds (independent cooldown buckets).
      expect((await postVersionedSession(db, { initData })).status).toBe(200);
      const coins = await postCoinsContext(db, initData, ["usdc-circle", "usdt-tether", "dai-makerdao"]);
      expect(coins.activeDepegs.provenance.status).toBe("ok");
      expect(coins.activeDepegs.events).toEqual([expect.objectContaining({
        stablecoinId: "usdc-circle", direction: "below", peakDeviationBps: -150, currentDeviationBps: -129, currentDirection: "below", priceUsd: 0.9871,
      })]);
      expect(coins.coinSignals["usdc-circle"]).toMatchObject({
        price: { provenance: { status: "ok", budgetSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC }, priceUsd: 0.9871 },
        dews: { provenance: { status: "ok" }, band: "WARNING", score: 68 },
        safety: { provenance: { status: "ok" }, ratingStatus: "rated", grade: "A-", score: 86, held: false, partialEvidence: true },
        pegStatus: "off-peg",
      });
      expect(coins.coinSignals["usdt-tether"]).toMatchObject({
        safety: { partialEvidence: false },
        pegStatus: "on-peg",
      });
      // Per-asset quarantine: DAI bad price, missing DEWS (no stale fallback), and invalid safety card become unavailable while USDC/USDT remain ok.
      expect(coins.coinSignals["dai-makerdao"]).toMatchObject({
        price: { provenance: { status: "unavailable", reason: "price-missing" } },
        dews: { provenance: { status: "unavailable", reason: "dews-unobserved" } },
        safety: { provenance: { status: "unavailable", reason: "safety-card-invalid" }, held: false },
        pegStatus: "unavailable",
      });
      // Only the initial session open wrote `mini_app_session_valid`, not the context read.
      expect(sqlite.prepare("SELECT count FROM telegram_usage_daily WHERE event_type = 'mini_app_session_valid'").get()).toEqual({ count: 1 });

      // Immediate back-to-back context call hits the 1s `mini-app:context` cooldown.
      expect(await readJsonResponse(await postVersionedSession(db, { initData, contextRequest: { kind: "presets" } }), 429)).toMatchObject({ code: "rate-limited" });

      // After cooldown, presets returns exact memberCount + max 3 topSymbols.
      vi.setSystemTime((NOW_SEC + 2) * 1000);
      expect(await postContext(db, initData, { kind: "presets" })).toMatchObject({
        kind: "presets",
        provenance: { status: "ok", budgetSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC },
        presets: expect.arrayContaining([
          expect.objectContaining({ id: "usd-top25", memberCount: 3, topSymbols: ["USDT", "USDC", "DAI"] }),
        ]),
      });

      // Missing cache + missing cron output yields explicit unavailable provenance (never fabricated zeros or "on-peg").
      vi.restoreAllMocks();
      sqlite.prepare("DELETE FROM cache WHERE key IN ('stablecoins', ?)").run(DEWS_PUBLICATION_POINTER_CACHE_KEY);
      sqlite.prepare("DELETE FROM cron_runs").run();
      vi.setSystemTime((NOW_SEC + 4) * 1000);
      expect(await postContext(db, initData, { kind: "presets" })).toMatchObject({ kind: "presets", provenance: { status: "unavailable", reason: expect.any(String) }, presets: [] });

      vi.setSystemTime((NOW_SEC + 6) * 1000);
      const unavailable = await postCoinsContext(db, initData, ["usdt-tether"]);
      expect(unavailable.activeDepegs.provenance).toMatchObject({ status: "unavailable", reason: "depeg-producer-history-missing" });
      expect(unavailable.coinSignals["usdt-tether"]).toMatchObject({
        price: { provenance: { status: "unavailable" } },
        dews: { provenance: { status: "unavailable", reason: "dews-publication-missing" } },
        safety: { provenance: { status: "unavailable" } },
        pegStatus: "unavailable",
      });
    } finally {
      sqlite.close();
    }
  });

  it("enforces pegStatus/quarantine, non-USD latest freshness, scoped DEWS errors, and held-without-card guard", async () => {
    const { db, sqlite } = createMiniAppSqlite();
    try {
      const initData = await privateInitData();
      const nav = WORKER_ACTIVE_STABLECOINS.find((c) => c.navToken || c.flags.navToken)!;
      const pre = WORKER_PRE_LAUNCH_STABLECOINS[0]!;
      const eurc = (price: number, extra: Record<string, unknown> = {}) => ({ ...usdAsset("eurc-circle", "EURC", "EURC", price, 0), pegType: "peggedEUR", circulating: { peggedEUR: 1e8 }, ...extra });
      seedStablecoins(sqlite, [
        usdAsset("usdt-tether", "USDT", "Tether", 1, 2e9),
        eurc(1.08),
        usdAsset("dai-makerdao", "DAI", "Dai", 1, 5e8),
        usdAsset(nav.id, nav.symbol, nav.name, 1.15, 5e8),
      ]);
      seedCensus(sqlite, 4);
      insertDepeg(sqlite, "dai-makerdao", "DAI", -200, -1, 0.98);
      sqlite.prepare("INSERT INTO depeg_events (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peak_price, peg_reference, source, peer_basis_json) VALUES ('eurc-circle', 'EURC', 'peggedEUR', 'below', -180, ?, 1.05, 1.05, 1.08, 'live', ?)").run(
        NOW_SEC - 4_000, JSON.stringify({ latest: { basis: "native-peg", observedAt: NOW_SEC - STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC - 10, price: 1.06, pegReference: 1.08, bps: -185 } }),
      );
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
        DEWS_PUBLICATION_POINTER_CACHE_KEY, JSON.stringify({ updatedAt: NOW_SEC + 300, source: "compute-dews", publishStatus: "published" }), NOW_SEC + 300,
      );
      mockSafetyIndex("held", "v9-held-1", 2, [
        { id: "usdt-tether", ratingStatus: "rated", grade: "B+", score: 78, partialEvidence: null },
        { id: "dai-makerdao", ratingStatus: "rated", grade: "A", score: 150, partialEvidence: null },
      ]);

      const first = await postCoinsContext(db, initData, ["usdt-tether", "dai-makerdao", "eurc-circle", nav.id, pre.id]);
      expect(first.activeDepegs).toMatchObject({ provenance: { status: "ok" }, events: [expect.objectContaining({ stablecoinId: "eurc-circle", currentDeviationBps: null, currentDirection: null })] });
      expect(first.coinSignals["usdt-tether"]).toMatchObject({ pegStatus: "on-peg", dews: { provenance: { status: "unavailable", reason: "payload updatedAt is in the future" } }, safety: { held: true, partialEvidence: false } });
      expect(first.coinSignals["dai-makerdao"]).toMatchObject({ pegStatus: "unavailable", safety: { provenance: { status: "unavailable", reason: "safety-card-invalid" }, held: false } });
      expect(first.coinSignals["eurc-circle"]?.pegStatus).toBe("off-peg");
      expect(first.coinSignals[nav.id]?.pegStatus).toBe("not-monitored");
      expect(first.coinSignals[pre.id]).toMatchObject({ pegStatus: "not-monitored", safety: { provenance: { status: "unavailable", reason: "safety-card-missing" }, held: false } });

      sqlite.prepare("UPDATE depeg_events SET peer_basis_json = ? WHERE stablecoin_id = 'eurc-circle'").run(JSON.stringify({
        latest: { basis: "native-peg", observedAt: NOW_SEC - 20, price: 1.095, pegReference: 1.08, bps: 138.6 },
      }));
      sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?").run(
        JSON.stringify({ updatedAt: NOW_SEC - 60, source: "compute-dews", publishStatus: "published" }), NOW_SEC - 60, DEWS_PUBLICATION_POINTER_CACHE_KEY,
      );
      sqlite.prepare("INSERT INTO stress_signals_latest (stablecoin_id, score, band, signals_json, computed_at, updated_at) VALUES ('usdt-tether', 25, 'CALM', '{}', ?, ?), ('eurc-circle', 70, 'WARNING', '{}', ?, ?)").run(NOW_SEC - 60, NOW_SEC - 60, NOW_SEC - 120, NOW_SEC - 120);
      vi.setSystemTime((NOW_SEC + 2) * 1000);
      const second = await postCoinsContext(db, initData, ["usdt-tether", "eurc-circle"]);
      expect(second.activeDepegs.events).toEqual([expect.objectContaining({ stablecoinId: "eurc-circle", direction: "below", currentDeviationBps: 139, currentDirection: "above" })]);
      expect(second.coinSignals["usdt-tether"]?.dews).toMatchObject({ provenance: { status: "ok" }, band: "CALM", score: 25 });
      expect(second.coinSignals["eurc-circle"]?.dews.provenance).toMatchObject({ status: "unavailable", reason: "dews-unobserved" });

      // Sub-$1M floor, $0.90 unlogged quote, unavailable FX, null priceObservedAt, malformed priceSource, and degraded depegPipeline never certify on-peg.
      sqlite.prepare("DELETE FROM depeg_events").run();
      seedStablecoins(sqlite, [
        usdAsset("usdc-circle", "USDC", "USD Coin", 0.90, 2e9, 20),
        { ...usdAsset("usdt-tether", "USDT", "Tether", 1.0, 2e9), priceObservedAt: null, priceUpdatedAt: NOW_SEC - 20 },
        usdAsset("dai-makerdao", "DAI", "Dai", 0.90, 500_000, 20),
        eurc(1.08, { priceObservedAt: NOW_SEC - 20, currentPeg: { pegReferenceUnavailable: true } }),
        { ...usdAsset("pyusd-paypal", "PYUSD", "PayPal USD", 1.0, 5e8, 20), priceSource: { bad: true } },
      ], 20);
      vi.setSystemTime((NOW_SEC + 4) * 1000);
      const third = await postCoinsContext(db, initData, ["usdc-circle", "usdt-tether", "dai-makerdao", "eurc-circle", "pyusd-paypal"]);
      expect(third.coinSignals["usdc-circle"]?.pegStatus).toBe("unavailable");
      expect(third.coinSignals["usdt-tether"]).toMatchObject({ price: { provenance: { status: "unavailable", reason: "price-clock-invalid" } }, pegStatus: "unavailable" });
      expect(third.coinSignals["dai-makerdao"]?.pegStatus).toBe("not-monitored");
      expect(third.coinSignals["eurc-circle"]?.pegStatus).toBe("unavailable");
      expect(third.coinSignals["pyusd-paypal"]).toMatchObject({ price: { provenance: { status: "unavailable", reason: "price-source-invalid" } }, pegStatus: "unavailable" });

      sqlite.prepare("DELETE FROM cron_runs").run();
      sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata) VALUES ('sync-stablecoins', ?, 1000, 'degraded', 150, '{\"cacheWriteMode\":\"published\",\"capabilities\":{\"depegPipeline\":false}}')").run(NOW_SEC - 10);
      insertDepeg(sqlite, "usdc-circle", "USDC", -200, NOW_SEC - 600, 0.98);
      vi.setSystemTime((NOW_SEC + 6) * 1000);
      const degraded = await postCoinsContext(db, initData, ["usdc-circle"]);
      expect(degraded.activeDepegs).toMatchObject({ provenance: { status: "unavailable", reason: "depeg-pipeline-unavailable" }, events: [] });
      expect(degraded.coinSignals["usdc-circle"]?.pegStatus).toBe("unavailable");
    } finally {
      sqlite.close();
    }
  });
});

const MUTATE_PATH = "/api/telegram-mini-app/mutate";
const sqliteFixtures: Array<{ sqlite: DatabaseSync; db: D1Database }> = [];

function persistedDb(options: SqliteD1Options = {}) {
  const fixture = createMiniAppSqlite(options);
  sqliteFixtures.push(fixture);
  return fixture;
}

async function postMutate(
  db: D1Database,
  operation: object,
  opts: {
    initData?: string;
    versioned?: boolean;
    contractVersion?: string;
    botToken?: string | undefined;
    previousBotToken?: string;
    execCtx?: ExecutionContext;
  } = {},
) {
  const initData = opts.initData ?? (await privateInitData());
  const req = opts.versioned || opts.contractVersion
    ? makeVersionedMiniAppRequest(MUTATE_PATH, { initData, operation }, opts.contractVersion ? { contractVersion: opts.contractVersion } : undefined)
    : makeMiniAppRequest(MUTATE_PATH, { initData, operation });
  const token = "botToken" in opts ? opts.botToken : BOT_TOKEN;
  return handleTelegramMiniAppMutation(db, req, token, opts.previousBotToken, opts.execCtx);
}

function seedPreset(sqlite: DatabaseSync, dews: number, depeg: number, safety: number, step: number | null, ts = NOW_SEC) {
  sqlite.prepare(`
    INSERT INTO telegram_preset_subscriptions
      (chat_id, preset_id, alert_dews, alert_depeg, alert_safety, depeg_worsening_bps_step, created_at, updated_at)
    VALUES ('42', 'usd-top10', ?, ?, ?, ?, ?, ?)
  `).run(dews, depeg, safety, step, ts, ts);
}

const hasBurstKey = (db: ReturnType<typeof makeMiniAppDb>, prefix = "telegram:mini-app-mutation-burst:") =>
  db.getHistory().some((e) => e.binds.some((v) => typeof v === "string" && v.startsWith(prefix)));

describe("handleTelegramMiniAppMutation", () => {
  afterEach(() => {
    for (const { sqlite } of sqliteFixtures.splice(0)) sqlite.close();
  });

  it.each([
    { kind: "set-global", alertType: "depeg", enabled: true },
    { kind: "set-global-depeg-step", depegStepBps: 250 },
    { kind: "set-coin", stablecoinId: "usdc-circle", patch: { dewsMinBand: null } },
    { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: true } },
  ])("records one attributed first follow for $kind", async (operation) => {
    const { db, sqlite } = persistedDb();
    sqlite.prepare("DELETE FROM telegram_preset_subscriptions").run();
    sqlite.prepare("DELETE FROM telegram_subscriptions").run();
    sqlite.prepare(`UPDATE telegram_subscribers SET first_follow_at = NULL,
      global_alert_dews = 0, global_alert_depeg = 0, global_alert_safety = 0,
      global_alert_launch = 0, global_alert_reserve = 0, global_alert_freeze = 0`).run();
    const initData = await privateInitData(60, "pw1_landing_miniapp_home");
    for (let i = 0; i < 2; i += 1) {
      expect((await postMutate(db, operation, { initData })).status).toBe(200);
    }
    expect(sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '42'").get())
      .toEqual({ first_follow_at: NOW_SEC });
  });

  it("does not claim a first follow for an off-only coin patch", async () => {
    const { db, sqlite } = persistedDb();
    const res = await postMutate(db, { kind: "set-coin", stablecoinId: "usdc-circle", patch: { alertTypes: { dews: false } } });
    expect(res.status).toBe(200);
    expect(sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '42'").get()).toEqual({ first_follow_at: null });
  });

  it.each(["5", "6", "9"])("rejects retired contract %s before database access", async (contractVersion) => {
    const db = makeMiniAppDb();
    const res = await handleTelegramMiniAppSession(
      db, makeVersionedMiniAppRequest("/api/telegram-mini-app/session", { initData: await privateInitData() }, { contractVersion }), BOT_TOKEN,
    );
    expect(await readJsonResponse(res, 409)).toMatchObject({ code: "contract-version-mismatch", contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION });
    expect(db.getHistory()).toEqual([]);
  });

  it.each([
    { family: "dews", expected: { dews: false, depeg: true, safety: true } },
    { family: "safety", expected: { dews: true, depeg: true, safety: false } },
  ])("turns preset $family Off without changing other families or the depeg step", async ({ family, expected }) => {
    const { db, sqlite } = persistedDb();
    seedPreset(sqlite, 1, 1, 1, 250);
    const res = await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { [family]: false } }, { versioned: true });
    expect(res.status).toBe(200);
    expect(TelegramMiniAppSnapshotSchema.parse(await res.json()).state.presets[0]).toMatchObject({ alertTypes: expected, depegStepBps: 250 });
    expect(sqlite.prepare("SELECT alert_dews, alert_depeg, alert_safety, depeg_worsening_bps_step FROM telegram_preset_subscriptions").get()).toEqual({
      alert_dews: expected.dews ? 1 : 0, alert_depeg: 1, alert_safety: expected.safety ? 1 : 0, depeg_worsening_bps_step: 250,
    });
  });

  it.each([TELEGRAM_MINI_APP_CONTRACT_VERSION])("persists preset Off with absent families unchanged for contract %s", async (contractVersion) => {
    const { db, sqlite } = persistedDb();
    seedPreset(sqlite, 1, 1, 1, 250, NOW_SEC - 60);
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews, dews_min_band) VALUES ('42', 'usdc-circle', 1, 'DANGER')").run();
    const directBefore = sqlite.prepare("SELECT * FROM telegram_subscriptions").all();
    const genBefore = (sqlite.prepare("SELECT preference_generation FROM telegram_subscribers WHERE chat_id = '42'").get() as { preference_generation: number }).preference_generation;
    const res = await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { depeg: false }, depegStepBps: 250 }, { contractVersion });
    expect(res.status).toBe(200);
    expect(TelegramMiniAppSnapshotSchema.parse(await res.json())).toMatchObject({
      contractVersion,
      state: { presets: [{ id: "usd-top10", alertTypes: { dews: true, depeg: false, safety: true }, depegStepBps: null }] },
    });
    expect(sqlite.prepare("SELECT alert_dews, alert_depeg, alert_safety, depeg_worsening_bps_step FROM telegram_preset_subscriptions WHERE chat_id = '42' AND preset_id = 'usd-top10'").get())
      .toEqual({ alert_dews: 1, alert_depeg: 0, alert_safety: 1, depeg_worsening_bps_step: null });
    expect(sqlite.prepare("SELECT * FROM telegram_subscriptions").all()).toEqual(directBefore);
    expect(sqlite.prepare("SELECT last_active_at, preference_generation FROM telegram_subscribers WHERE chat_id = '42'").get())
      .toEqual({ last_active_at: NOW_SEC, preference_generation: genBefore + 1 });
  });

  it.each([1, 0])("merges interleaved partial preset edits against the transaction row (depeg=%s)", async (depeg) => {
    const { db, sqlite } = persistedDb();
    seedPreset(sqlite, 1, depeg, 1, depeg ? 250 : null);
    const initData = await privateInitData();
    const batch = db.batch.bind(db);
    let interleaved = false;
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      if (!interleaved) {
        interleaved = true;
        expect((await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { safety: false } }, { initData, versioned: true })).status).toBe(200);
      }
      return batch(statements);
    });
    const res = await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: false } }, { initData, versioned: true });
    expect(interleaved).toBe(true);
    expect(res.status).toBe(depeg ? 200 : 400);
    expect(sqlite.prepare("SELECT alert_dews, alert_depeg, alert_safety, depeg_worsening_bps_step FROM telegram_preset_subscriptions WHERE chat_id = '42' AND preset_id = 'usd-top10'").get()).toEqual({
      alert_dews: depeg ? 0 : 1, alert_depeg: depeg, alert_safety: 0, depeg_worsening_bps_step: depeg ? 250 : null,
    });
  });

  it("rejects disabling the final followed-preset family without changing its intent", async () => {
    const { db, sqlite } = persistedDb();
    seedPreset(sqlite, 1, 0, 0, null);
    const before = sqlite.prepare("SELECT * FROM telegram_preset_subscriptions").all();
    const res = await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: false } }, { versioned: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid-alert-types" });
    expect(sqlite.prepare("SELECT * FROM telegram_preset_subscriptions").all()).toEqual(before);
  });

  it("rejects a stale v5 bulk preview before mutation or telemetry", async () => {
    const { db, sqlite } = persistedDb();
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews, alert_dews_override) VALUES ('42', 'usdc-circle', 1, 1)").run();
    const res = await postMutate(db, { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdt-tether"], removeStablecoinIds: [] }, { contractVersion: "5" });
    expect(await readJsonResponse(res, 409)).toMatchObject({ code: "contract-version-mismatch" });
    expect(sqlite.prepare("SELECT count(*) AS count FROM telegram_usage_daily").get()).toEqual({ count: 0 });
  });

  it.each([
    { name: "snoozed", enabled: 1, override: 1, band: null, mode: null, step: null, snooze: NOW_SEC + 14_400 },
    { name: "snooze-only", enabled: 0, override: 0, band: null, mode: null, step: null, snooze: NOW_SEC + 14_400 },
    { name: "explicit-off", enabled: 0, override: 1, band: null, mode: null, step: null, snooze: null },
    { name: "tuned", enabled: 1, override: 1, band: "DANGER", mode: "downgrade-only", step: 250, snooze: NOW_SEC + 3_600 },
  ])("round-trips an exact $name row through signed remove and fenced undo", async (row) => {
    const { db, sqlite } = persistedDb();
    sqlite.prepare(`INSERT INTO telegram_subscriptions (
      chat_id, stablecoin_id, alert_dews, alert_depeg, alert_safety, alert_launch, alert_reserve, alert_freeze,
      alert_dews_override, alert_depeg_override, alert_safety_override, alert_launch_override, alert_reserve_override, alert_freeze_override,
      dews_min_band, safety_mode, depeg_worsening_bps_step, alert_snooze_until_ts
    ) VALUES ('42', 'usdc-circle', ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.enabled, row.enabled, row.enabled, row.override, row.override, row.override,
      row.override, row.override, row.override, row.band, row.mode, row.step, row.snooze,
    );
    const before = sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42'").all();
    const initData = await privateInitData();
    const removed = await postMutate(db, { kind: "remove-coin", stablecoinId: "usdc-circle" }, { initData, versioned: true });
    expect(removed.status).toBe(200);
    const snapshot = TelegramMiniAppSnapshotSchema.parse(await removed.json());
    expect(snapshot.state.subscriptions).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42'").all()).toEqual([]);
    expect(snapshot.undo?.restoreDirectRows[0]?.snoozeUntilTs).toBe(row.snooze);
    const restored = await postMutate(db, { kind: "undo-bulk-watchlist", ...snapshot.undo }, { initData, versioned: true });
    expect(restored.status).toBe(200);
    expect(sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42'").all()).toEqual(before);
    expect(TelegramMiniAppSnapshotSchema.parse(await restored.json()).state.subscriptions[0]?.snoozeUntilTs).toBe(row.snooze);
  });

  it.each(["invalid-fingerprint", "concurrent-edit"] as const)("rejects %s undo without changing persisted preferences", async (scenario) => {
    const { db, sqlite } = persistedDb();
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews, alert_dews_override) VALUES ('42', 'usdc-circle', 1, 1)").run();
    const initData = await privateInitData();
    const removed = await postMutate(db, { kind: "remove-coin", stablecoinId: "usdc-circle" }, { initData, versioned: true });
    expect(removed.status).toBe(200);
    const { undo } = TelegramMiniAppSnapshotSchema.parse(await removed.json());
    if (!undo) throw new Error("Missing server-derived undo");
    if (scenario === "concurrent-edit") {
      expect((await postMutate(db, { kind: "set-coin", stablecoinId: "usdc-circle", patch: { alertTypes: { safety: true }, safetyMode: "upgrade-only" } }, { initData, versioned: true })).status).toBe(200);
    } else {
      undo.expectedFingerprint = "preview-v1-1-deadbeef";
    }
    const beforeRows = sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42'").all();
    const beforePrefs = sqlite.prepare("SELECT * FROM telegram_subscribers WHERE chat_id = '42'").get();
    const rejected = await postMutate(db, { kind: "undo-bulk-watchlist", ...undo }, { initData, versioned: true });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: "stale-bulk-preview" });
    expect(sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42'").all()).toEqual(beforeRows);
    expect(sqlite.prepare("SELECT * FROM telegram_subscribers WHERE chat_id = '42'").get()).toEqual(beforePrefs);
  });

  it("returns only mutable state and revision for a routine versioned mutation", async () => {
    const res = await postMutate(makeMiniAppDb(stateReadTables()), { kind: "set-global", alertType: "safety", enabled: true }, { versioned: true });
    const text = await res.text();
    const body = TelegramMiniAppSnapshotSchema.parse(JSON.parse(text));
    expect(res.status).toBe(200);
    expect(body.stateRevision).toMatch(/^state-v1-/);
    expect(body).not.toHaveProperty("catalog");
    expect(body.state).not.toHaveProperty("catalog");
    expect(text.length).toBeLessThan(8 * 1024);
  });

  it("rejects version skew before burst admission, analytics, or mutation writes", async () => {
    const db = makeMiniAppDb();
    const res = await postMutate(db, { kind: "set-global", alertType: "safety", enabled: true }, { initData: "not-signed", contractVersion: "1" });
    expect(await readJsonResponse(res, 409)).toMatchObject({
      code: "contract-version-mismatch", contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION, catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
    });
    expect(db.getHistory()).toEqual([]);
  });

  it.each([true, false])("rejects retired recap mutations before any database access (enabled=%s)", async (enabled) => {
    const db = makeMiniAppDb();
    const res = await postMutate(db, { kind: "set-recap", enabled, deliveryHourLocal: 9 });
    expect(await readJsonResponse(res, 400)).toMatchObject({ code: "validation-error" });
    expect(db.getHistory()).toEqual([]);
  });

  it("routes a stale signed bulk preview through the read-only path without consuming burst capacity", async () => {
    const db = makeMiniAppDb(stateReadTables());
    const res = await postMutate(db, { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdt-tether"], removeStablecoinIds: [] }, { initData: await privateInitData(60 * 60) });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ result: { kind: "bulk-watchlist-preview", adds: ["usdt-tether"], removes: [] } });
    expect(hasBurstKey(db)).toBe(false);
    expect(historyMatches(db, "INSERT INTO telegram_usage_daily", { 1: "mini_app_portability", 3: "bulk_watchlist_preview" })).toBe(true);
  });

  it("rate-limits repeated read-only bulk previews on their own 1s cooldown without colliding with session open", async () => {
    const cooldownKey = "telegram:command-cooldown:42:mini-app:bulk-preview";
    const db = makeMiniAppDb([
      { match: "INSERT INTO cache (key, value, updated_at)", matchBinds: [cooldownKey, "1", NOW_SEC, NOW_SEC - 1], rows: [], runMeta: { changes: 0 } },
      { match: "SELECT updated_at FROM cache WHERE key = ?", matchBinds: [cooldownKey], first: { updated_at: NOW_SEC }, rows: [{ updated_at: NOW_SEC }] },
    ]);
    const res = await postMutate(db, { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdt-tether"], removeStablecoinIds: [] });
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({ code: "rate-limited", retryAfterSec: 1 });
    expect(historyMatches(db, "INSERT INTO telegram_usage_daily", { 1: "mini_app_portability", 3: "bulk_watchlist_preview", 4: "rate_limited" })).toBe(true);

    // Same-second session open + bulk preview use distinct cooldown keys and do not collide.
    const { db: liveDb } = persistedDb();
    const initData = await privateInitData();
    expect((await handleTelegramMiniAppSession(liveDb, makeMiniAppRequest("/api/telegram-mini-app/session", { initData }), BOT_TOKEN)).status).toBe(200);
    expect((await postMutate(liveDb, { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdt-tether"], removeStablecoinIds: [] }, { initData })).status).toBe(200);
    expect((await postMutate(liveDb, { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdt-tether"], removeStablecoinIds: [] }, { initData })).status).toBe(429);
  });

  it("applies global depeg-step mutations", async () => {
    const db = makeMiniAppDb(stateReadTables());
    const res = await postMutate(db, { kind: "set-global-depeg-step", depegStepBps: 500 });
    expect(res.status).toBe(200);
    expect(db.getHistory().some((e) => e.sql.includes("global_alert_depeg = MAX(telegram_subscribers.global_alert_depeg, excluded.global_alert_depeg)"))).toBe(true);
    expect(historyMatches(db, "global_depeg_worsening_bps_step = ?", { 0: 500, 1: NOW_SEC, 2: "42" })).toBe(true);
  });

  it("retains a custom quiet window across omitted-hour toggles and replaces it only with explicit hours", async () => {
    const initData = await privateInitData();
    const { db, sqlite } = persistedDb();
    const ops = [
      { kind: "set-quiet-hours", enabled: true, startHourUtc: 1, endHourUtc: 9 },
      { kind: "set-quiet-hours", enabled: false },
      { kind: "set-quiet-hours", enabled: true },
      { kind: "set-quiet-hours", enabled: true, startHourUtc: 22, endHourUtc: 7 },
    ];
    for (const [i, op] of ops.entries()) {
      expect((await postMutate(db, op, { initData })).status).toBe(200);
      expect(sqlite.prepare("SELECT quiet_hours_enabled, quiet_hours_start_utc, quiet_hours_end_utc FROM telegram_subscribers WHERE chat_id = '42'").get()).toEqual({
        quiet_hours_enabled: op.enabled ? 1 : 0, quiet_hours_start_utc: i === 3 ? 22 : 1, quiet_hours_end_utc: i === 3 ? 7 : 9,
      });
    }
  });

  it.each([
    { label: "start only", operation: { kind: "set-quiet-hours", enabled: true, startHourUtc: 7 } },
    { label: "end only", operation: { kind: "set-quiet-hours", enabled: true, endHourUtc: 22 } },
  ] as const)("never persists an enabled quiet window that suppresses every hour ($label)", async ({ operation }) => {
    const { db, sqlite } = persistedDb();
    const res = await postMutate(db, operation);
    const row = sqlite.prepare("SELECT quiet_hours_enabled, quiet_hours_start_utc, quiet_hours_end_utc FROM telegram_subscribers WHERE chat_id = '42'").get() as {
      quiet_hours_enabled: number; quiet_hours_start_utc: number | null; quiet_hours_end_utc: number | null;
    };
    const enabled = row.quiet_hours_enabled === 1;
    const suppressesSomeHour = Array.from({ length: 24 }, (_, h) => isQuietHoursActive(h * 3600, enabled, row.quiet_hours_start_utc, row.quiet_hours_end_utc)).some(Boolean);
    expect(res.status).not.toBe(500);
    expect(enabled && !suppressesSomeHour).toBe(false);
  });

  it("clears subscriber snooze through the Mini App mutation path", async () => {
    const { db, sqlite } = persistedDb();
    sqlite.exec("UPDATE telegram_subscribers SET alert_snooze_until_ts = 2000000000");
    expect((await postMutate(db, { kind: "clear-snooze" })).status).toBe(200);
    expect(sqlite.prepare("SELECT alert_snooze_until_ts FROM telegram_subscribers WHERE chat_id = '42'").get()).toEqual({ alert_snooze_until_ts: null });
  });

  it("does not re-enable an explicitly disabled coin alert family", async () => {
    const db = makeMiniAppDb(stateReadTables());
    const batchSizes: number[] = [];
    const originalBatch = db.batch.bind(db);
    (db as { batch: D1Database["batch"] }).batch = async (stmts: D1PreparedStatement[]) => {
      batchSizes.push(stmts.length);
      return originalBatch(stmts);
    };
    const res = await postMutate(db, {
      kind: "set-coin", stablecoinId: "usdc-circle",
      patch: { alertTypes: { dews: false, depeg: true }, dewsMinBand: "WARNING", safetyMode: "downgrade-only", launch: true },
    });
    expect(res.status).toBe(200);
    expect(historyMatches(db, "alert_dews = excluded.alert_dews", { 0: "42", 1: "usdc-circle", 2: 0, 3: null })).toBe(true);
    expect(historyMatches(db, "alert_dews = excluded.alert_dews", { 0: "42", 1: "usdc-circle", 2: 1, 3: "WARNING" })).toBe(false);
    expect(historyMatches(db, "alert_safety = excluded.alert_safety", { 0: "42", 1: "usdc-circle", 2: 1, 3: "downgrade-only" })).toBe(true);
    expect(historyMatches(db, "alert_launch = excluded.alert_launch", { 0: "42", 1: "usdc-circle", 2: 1 })).toBe(false);
    expect(batchSizes[0]).toBeGreaterThan(1);
  });

  it("enables per-coin depeg alerts when setting a worsening step", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "set-coin", stablecoinId: "usdc-circle", patch: { depegStepBps: 250 } })).status).toBe(200);
    expect(historyMatches(db, "alert_depeg = 1", { 0: "42", 1: "usdc-circle", 2: 250 })).toBe(true);
    expect(historyMatches(db, "depeg_worsening_bps_step = excluded.depeg_worsening_bps_step", { 0: "42", 1: "usdc-circle", 2: 250 })).toBe(true);
  });

  it("applies reserve alert mutations through direct and alert-type patches", async () => {
    const initData = await privateInitData();
    const enableDb = makeMiniAppDb(stateReadTables());
    expect((await postMutate(enableDb, { kind: "set-coin", stablecoinId: "usdc-circle", patch: { reserve: true } }, { initData })).status).toBe(200);
    expect(historyMatches(enableDb, "alert_reserve = excluded.alert_reserve", { 0: "42", 1: "usdc-circle", 2: 1 })).toBe(true);
    expect(historyMatches(enableDb, "alert_reserve = MAX(telegram_subscribers.alert_reserve, excluded.alert_reserve)", { 0: "42", 1: "alice", 17: NOW_SEC })).toBe(true);

    const disableDb = makeMiniAppDb(stateReadTables());
    expect((await postMutate(disableDb, { kind: "set-coin", stablecoinId: "usdc-circle", patch: { alertTypes: { reserve: false }, reserve: true } }, { initData })).status).toBe(200);
    expect(historyMatches(disableDb, "alert_reserve = excluded.alert_reserve", { 0: "42", 1: "usdc-circle", 2: 0 })).toBe(true);
    expect(historyMatches(disableDb, "alert_reserve = excluded.alert_reserve", { 0: "42", 1: "usdc-circle", 2: 1 })).toBe(false);
  });

  it("returns a marker-backed local opt-out after disabling the last alert", async () => {
    const { db, sqlite } = persistedDb();
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews, alert_depeg, alert_safety, alert_depeg_override) VALUES ('42', 'usdc-circle', 0, 1, 0, 0)").run();
    const res = await postMutate(db, { kind: "set-coin", stablecoinId: "usdc-circle", patch: { alertTypes: { depeg: false } } });
    const body = await readJsonResponse(res, 200) as { subscriptions: Array<{ stablecoinId: string; alertOverrides: { depeg: boolean } }> };
    expect(sqlite.prepare("SELECT alert_depeg, alert_depeg_override FROM telegram_subscriptions WHERE chat_id = '42' AND stablecoin_id = 'usdc-circle'").get()).toEqual({ alert_depeg: 0, alert_depeg_override: 1 });
    expect(body.subscriptions).toEqual([expect.objectContaining({ stablecoinId: "usdc-circle", alertOverrides: expect.objectContaining({ depeg: true }) })]);
  });

  it("writes recommended setup as preset provenance without materializing coin rows", async () => {
    const { db, sqlite } = persistedDb();
    expect((await postMutate(db, { kind: "recommended-setup", presetId: "usd-top25", alertTypes: ["dews", "depeg"] })).status).toBe(200);
    expect(sqlite.prepare("SELECT stablecoin_id FROM telegram_subscriptions WHERE chat_id = '42'").all()).toEqual([]);
    expect(sqlite.prepare("SELECT preset_id, alert_dews, alert_depeg, alert_safety FROM telegram_preset_subscriptions WHERE chat_id = '42'").all())
      .toEqual([{ preset_id: "usd-top25", alert_dews: 1, alert_depeg: 1, alert_safety: 0 }]);
  });

  it("keeps authenticated transient failures inside the bounded mutation budget", async () => {
    const db = makeMiniAppDb([{ match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["stablecoins"], rows: [], first: null }]);
    const res = await postMutate(db, { kind: "recommended-setup", presetId: "usd-top25", alertTypes: ["dews", "depeg"] });
    expect(await readJsonResponse(res, 503)).toMatchObject({ code: "preset-unavailable" });
    expect(hasBurstKey(db, "telegram:mini-app-mutation-burst:anon:")).toBe(true);
    expect(historyMatches(db, "DELETE FROM cache WHERE key = ?")).toBe(false);
  });

  it("follows and unfollows presets through exact preset tables", async () => {
    const initData = await privateInitData();
    const { db, sqlite } = persistedDb();
    expect((await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: true, depeg: true }, depegStepBps: 250 }, { initData })).status).toBe(200);
    expect(sqlite.prepare("SELECT stablecoin_id FROM telegram_subscriptions WHERE chat_id = '42'").all()).toEqual([]);
    expect(sqlite.prepare("SELECT preset_id, alert_dews, alert_depeg, alert_safety, depeg_worsening_bps_step FROM telegram_preset_subscriptions WHERE chat_id = '42'").all())
      .toEqual([{ preset_id: "usd-top10", alert_dews: 1, alert_depeg: 1, alert_safety: 0, depeg_worsening_bps_step: 250 }]);

    expect((await postMutate(db, { kind: "unfollow-preset", presetId: "usd-top10" }, { initData })).status).toBe(200);
    expect(sqlite.prepare("SELECT preset_id FROM telegram_preset_subscriptions WHERE chat_id = '42'").all()).toEqual([]);
  });

  it("accepts non-USD preset ids through Mini App follow mutations", async () => {
    const { db, sqlite } = persistedDb();
    expect((await postMutate(db, { kind: "follow-preset", presetId: "non-usd-top10", alertTypes: { dews: true } })).status).toBe(200);
    expect(sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42'").all()).toEqual([]);
    expect(sqlite.prepare("SELECT preset_id, alert_dews, alert_depeg, alert_safety FROM telegram_preset_subscriptions WHERE chat_id = '42'").all())
      .toEqual([{ preset_id: "non-usd-top10", alert_dews: 1, alert_depeg: 0, alert_safety: 0 }]);
  });

  it("does not persist subscription, preset, or analytics rows when D1 fails mid-batch", async () => {
    let injected = false;
    const { db, sqlite } = persistedDb({ onRun(sql) {
      if (sql.includes("INSERT INTO telegram_preset_subscriptions")) { injected = true; throw new Error("mid-batch D1 failure"); }
    } });
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id) VALUES ('42', 'usdc-circle')").run();
    const before = sqlite.prepare("SELECT * FROM telegram_subscribers").all();
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await postMutate(db, { kind: "recommended-setup", presetId: "usd-top25", alertTypes: ["dews", "depeg"] })).status).toBe(500);
    expect(injected).toBe(true);
    expect(sqlite.prepare("SELECT * FROM telegram_subscribers").all()).toEqual(before);
    expect(sqlite.prepare("SELECT stablecoin_id FROM telegram_subscriptions").all()).toEqual([{ stablecoin_id: "usdc-circle" }]);
    expect(sqlite.prepare("SELECT * FROM telegram_preset_subscriptions").all()).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM telegram_usage_daily").all()).toEqual([]);
  });

  it("denies group mutations", async () => {
    const initData = await signedInitData({ auth_date: String(NOW_SEC - 60), chat_type: "group", user: JSON.stringify({ id: 42 }) });
    const res = await postMutate(makeMiniAppDb(), { kind: "set-global", alertType: "dews", enabled: true }, { initData });
    expect(await readJsonResponse(res, 403)).toMatchObject({ code: "not-private" });
  });

  it("allows direct-link sender mutations", async () => {
    const initData = await signedInitData({ auth_date: String(NOW_SEC - 60), chat_type: "sender", user: JSON.stringify({ id: 42, username: "alice" }) });
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "clear-snooze" }, { initData })).status).toBe(200);
    expect(historyMatches(db, "ON CONFLICT(key) DO NOTHING")).toBe(false);
  });

  it("allows multiple mutations from the same fresh Mini App launch", async () => {
    const initData = await privateInitData();
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "clear-snooze" }, { initData })).status).toBe(200);
    expect((await postMutate(db, { kind: "set-global", alertType: "safety", enabled: true }, { initData })).status).toBe(200);
    const history = db.getHistory();
    expect(history.some((e) => e.sql.includes("global_alert_safety = excluded.global_alert_safety"))).toBe(true);
    expect(history.some((e) => e.sql.includes("ON CONFLICT(key) DO NOTHING"))).toBe(false);
  });

  it("rejects stale mutation auth at the 5-minute boundary", async () => {
    const initData = await signedInitData({ auth_date: String(NOW_SEC - 301), chat_type: "private", user: JSON.stringify({ id: 42 }) });
    expect(await readJsonResponse(await postMutate(makeMiniAppDb(), { kind: "clear-snooze" }, { initData }), 401)).toMatchObject({ code: "stale-auth" });
  });

  it("shares the mutation burst budget across operation kinds", async () => {
    const initData = await privateInitData();
    const { db, sqlite } = persistedDb();
    for (let i = 0; i < 12; i += 1) expect((await postMutate(db, { kind: "clear-snooze" }, { initData })).status).toBe(200);
    vi.setSystemTime((NOW_SEC + 17) * 1000);
    const res = await postMutate(db, { kind: "remove-coin", stablecoinId: "usdc-circle" }, { initData });
    expect(res.headers.get("Retry-After")).toBe("13");
    expect(await readJsonResponse(res, 429)).toMatchObject({ code: "rate-limited", retryAfterSec: 13 });
    expect(sqlite.prepare("SELECT failure_class, count FROM telegram_usage_daily WHERE event_type = 'mini_app_mutation_denied'").all())
      .toEqual([{ failure_class: "rate_limited", count: 1 }]);
  });

  it("rejects oversized mutation bodies with 413 before parsing JSON", async () => {
    const req = new Request(`https://api.pharos.watch${MUTATE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(20 * 1024) },
      body: JSON.stringify({ initData: "x", operation: { kind: "clear-snooze" } }),
    });
    const db = makeMiniAppDb();
    const res = await handleTelegramMiniAppMutation(db, req, BOT_TOKEN);
    expect(await readJsonResponse(res, 413)).toMatchObject({ code: "body-too-large" });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(db.getHistory()).toHaveLength(0);
  });

  it("rejects oversized streamed mutation bodies without relying on Content-Length", async () => {
    const db = makeMiniAppDb();
    const req = makeStreamedMiniAppRequest(MUTATE_PATH, [
      "{\"initData\":\"x\",\"operation\":{\"kind\":\"set-timezone\",\"timezone\":\"", "x".repeat(17 * 1024), "\"}}",
    ]);
    expect(await readJsonResponse(await handleTelegramMiniAppMutation(db, req, BOT_TOKEN), 413)).toMatchObject({ code: "body-too-large" });
    expect(db.getHistory()).toHaveLength(0);
  });

  it("rejects strict-schema violations on mutation payloads", async () => {
    const db = makeMiniAppDb();
    expect(await readJsonResponse(await postMutate(db, { kind: "clear-snooze", evil: 1 }), 400)).toMatchObject({ code: "validation-error" });
    expect(db.getHistory()).toHaveLength(0);
  });

  it("rejects empty set-coin patches", async () => {
    const db = makeMiniAppDb();
    expect((await postMutate(db, { kind: "set-coin", stablecoinId: "usdc-circle", patch: {} })).status).toBe(400);
    expect(db.getHistory()).toHaveLength(0);
  });

  it("rejects set-quiet-hours with equal start and end hours", async () => {
    expect((await postMutate(makeMiniAppDb(), { kind: "set-quiet-hours", enabled: true, startHourUtc: 3, endHourUtc: 3 })).status).toBe(400);
  });

  it("rejects non-canonical recommended-setup payloads", async () => {
    expect((await postMutate(makeMiniAppDb(), { kind: "recommended-setup", presetId: "usd-top10", alertTypes: ["dews", "depeg"] })).status).toBe(400);
  });

  it("returns no-store on internal server errors", async () => {
    const db = makeMiniAppDb();
    (db as { batch: D1Database["batch"] }).batch = async () => { throw new Error("transient D1 failure"); };
    const res = await postMutate(db, { kind: "pause" });
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(db.getHistory().some((e) => e.sql.includes("ON CONFLICT(key) DO NOTHING"))).toBe(false);
    expect(hasBurstKey(db, "telegram:mini-app-mutation-burst:anon:")).toBe(true);
    expect(historyMatches(db, "DELETE FROM cache WHERE key = ?")).toBe(false);
  });

  it("validates initData with the previous bot token when current rejects", async () => {
    const PREVIOUS_TOKEN = "previous-bot-token";
    const initData = await signedInitData({ auth_date: String(NOW_SEC - 60), chat_type: "private", user: JSON.stringify({ id: 42, username: "alice" }) }, PREVIOUS_TOKEN);
    expect((await postMutate(makeMiniAppDb(stateReadTables()), { kind: "clear-snooze" }, { initData, previousBotToken: PREVIOUS_TOKEN })).status).toBe(200);
  });

  it("applies a chat-wide snooze with the duration token offset", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "set-snooze", durationToken: "4h" })).status).toBe(200);
    expect(historyMatches(db, "alert_snooze_until_ts = excluded.alert_snooze_until_ts", { 0: "42", 1: "alice", 2: NOW_SEC + 14400 })).toBe(true);
  });

  it("writes the durable Paused sentinel via the pause op", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "pause" })).status).toBe(200);
    expect(historyMatches(db, "alert_snooze_until_ts = excluded.alert_snooze_until_ts", { 0: "42", 1: "alice", 2: PAUSE_SENTINEL_TS })).toBe(true);
  });

  it("snoozes a single coin via set-coin-snooze and clears via the clear token", async () => {
    const initData = await privateInitData();
    const setDb = makeMiniAppDb(stateReadTables());
    expect((await postMutate(setDb, { kind: "set-coin-snooze", stablecoinId: "usdc-circle", durationToken: "1h" }, { initData })).status).toBe(200);
    expect(historyMatches(setDb, "INSERT INTO telegram_subscribers", { 0: "42", 1: null, 17: NOW_SEC })).toBe(true);
    expect(historyMatches(setDb, "INSERT INTO telegram_subscriptions", { 0: "42", 1: "usdc-circle", 2: NOW_SEC + 3600 })).toBe(true);

    const clearDb = makeMiniAppDb(stateReadTables());
    expect((await postMutate(clearDb, { kind: "set-coin-snooze", stablecoinId: "usdc-circle", durationToken: "clear" }, { initData })).status).toBe(200);
    expect(historyMatches(clearDb, "UPDATE telegram_subscriptions", { 0: "42", 1: "usdc-circle" })).toBe(true);
    expect(historyMatches(clearDb, "DELETE FROM telegram_subscriptions", { 0: "42", 1: "usdc-circle" })).toBe(true);
    expect(historyMatches(clearDb, "INSERT INTO telegram_subscriptions", { 0: "42", 1: "usdc-circle" })).toBe(false);
  });

  it("rejects new frozen-coin state but still permits frozen cleanup", async () => {
    const frozen = FROZEN_STABLECOINS[0];
    if (!frozen) throw new Error("Expected a frozen stablecoin fixture");
    const initData = await privateInitData();

    const setDb = makeMiniAppDb();
    expect(await readJsonResponse(await postMutate(setDb, { kind: "set-coin", stablecoinId: frozen.id, patch: { alertTypes: { dews: true } } }, { initData }), 400)).toMatchObject({ code: "unknown-coin" });
    expect(historyMatches(setDb, "INSERT INTO telegram_subscriptions", { 1: frozen.id })).toBe(false);

    const snoozeDb = makeMiniAppDb();
    expect(await readJsonResponse(await postMutate(snoozeDb, { kind: "set-coin-snooze", stablecoinId: frozen.id, durationToken: "1h" }, { initData }), 400)).toMatchObject({ code: "unknown-coin" });
    expect(historyMatches(snoozeDb, "INSERT INTO telegram_subscriptions", { 1: frozen.id })).toBe(false);

    const clearDb = makeMiniAppDb(stateReadTables());
    expect((await postMutate(clearDb, { kind: "set-coin-snooze", stablecoinId: frozen.id, durationToken: "clear" }, { initData })).status).toBe(200);
    expect(historyMatches(clearDb, "UPDATE telegram_subscriptions", { 0: "42", 1: frozen.id })).toBe(true);

    const { db: removeDb, sqlite } = persistedDb();
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews, alert_dews_override) VALUES ('42', ?, 1, 1)").run(frozen.id);
    expect((await postMutate(removeDb, { kind: "remove-coin", stablecoinId: frozen.id }, { initData })).status).toBe(200);
    expect(sqlite.prepare("SELECT * FROM telegram_subscriptions WHERE chat_id = '42' AND stablecoin_id = ?").get(frozen.id)).toBeUndefined();
  });

  it("rejects set-coin-snooze with a stable unknown-coin code on unknown coin", async () => {
    expect(await readJsonResponse(await postMutate(makeMiniAppDb(), { kind: "set-coin-snooze", stablecoinId: "not-a-coin", durationToken: "1h" }), 400))
      .toMatchObject({ error: "Unknown stablecoin", code: "unknown-coin" });
  });

  it("persists a valid IANA timezone via set-timezone", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "set-timezone", timezone: "Europe/Paris" })).status).toBe(200);
    expect(historyMatches(db, "timezone = excluded.timezone", { 0: "42", 1: "alice", 2: "Europe/Paris" })).toBe(true);
  });

  it("clears the timezone to UTC default when null is passed", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "set-timezone", timezone: null })).status).toBe(200);
    expect(historyMatches(db, "timezone = excluded.timezone", { 0: "42", 1: "alice", 2: null })).toBe(true);
  });

  it("rejects invalid IANA timezones with a stable invalid-timezone code", async () => {
    expect(await readJsonResponse(await postMutate(makeMiniAppDb(), { kind: "set-timezone", timezone: "Not/AZone" }), 400))
      .toMatchObject({ error: "Unknown timezone", code: "invalid-timezone" });
  });

  it("unsubscribe-all clears subscriptions, presets, and global flags in one batch", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "unsubscribe-all" })).status).toBe(200);
    expect(historyMatches(db, "DELETE FROM telegram_subscriptions", { 0: "42" })).toBe(true);
    expect(historyMatches(db, "DELETE FROM telegram_preset_subscriptions", { 0: "42" })).toBe(true);
    expect(historyMatches(db, "global_depeg_worsening_bps_step = NULL", { 0: NOW_SEC, 1: "42" })).toBe(true);
    expect(historyMatches(db, "alert_reserve = 0", { 0: NOW_SEC, 1: "42" })).toBe(true);
    expect(historyMatches(db, "global_alert_reserve = 0", { 0: NOW_SEC, 1: "42" })).toBe(true);
  });

  it("cannot reset authenticated admission by repeatedly recreating and forgetting the profile", async () => {
    const { db, sqlite } = persistedDb();
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_depeg) VALUES ('42', 'usdc-circle', 1)").run();
    const initData = await privateInitData();
    vi.setSystemTime((NOW_SEC + 17) * 1000);
    for (let i = 0; i < 6; i += 1) {
      expect((await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: true } }, { initData })).status).toBe(200);
      expect((await postMutate(db, { kind: "forget-me" }, { initData })).status).toBe(200);
      for (const table of ["telegram_subscribers", "telegram_subscriptions", "telegram_preset_subscriptions"]) {
        expect(sqlite.prepare(`SELECT count(*) AS count FROM ${table} WHERE chat_id = '42'`).get()).toEqual({ count: 0 });
      }
    }
    vi.setSystemTime((NOW_SEC + 30) * 1000);
    for (let i = 0; i < 3; i += 1) {
      const denied = await postMutate(db, { kind: "forget-me" }, { initData });
      expect(denied.headers.get("Retry-After")).toBe("17");
      expect(await readJsonResponse(denied, 429)).toMatchObject({ code: "rate-limited", retryAfterSec: 17 });
    }
    expect(sqlite.prepare("SELECT key, value, updated_at FROM cache WHERE key LIKE 'telegram:mini-app-mutation-burst:%'").all()).toEqual([{
      key: expect.stringMatching(/^telegram:mini-app-mutation-burst:anon:[a-f0-9]{64}$/), value: "12", updated_at: NOW_SEC + 17,
    }]);
    vi.setSystemTime((NOW_SEC + 47) * 1000);
    expect((await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: true } }, { initData })).status).toBe(200);
    expect(sqlite.prepare("SELECT chat_id, preset_id FROM telegram_preset_subscriptions").all()).toEqual([{ chat_id: "42", preset_id: "usd-top10" }]);
  });

  it("forget-me deletes subscriber-owned rows but retains processed_updates", async () => {
    const db = makeMiniAppDb(stateReadTables());
    expect((await postMutate(db, { kind: "forget-me" })).status).toBe(200);
    expect(historyMatches(db, "DELETE FROM telegram_subscriptions WHERE chat_id = ?", { 0: "42" })).toBe(true);
    expect(historyMatches(db, "DELETE FROM telegram_preset_subscriptions WHERE chat_id = ?", { 0: "42" })).toBe(true);
    expect(historyMatches(db, "DELETE FROM telegram_chat_delivery_diagnostics WHERE chat_id = ?", { 0: "42" })).toBe(true);
    expect(historyMatches(db, "DELETE FROM telegram_subscribers WHERE chat_id = ?", { 0: "42" })).toBe(true);
    expect(historyMatches(db, "DELETE FROM cache WHERE key = ?", { 0: "telegram:mini-app-mutation-burst:42" })).toBe(true);
    expect(db.getHistory().some((e) => e.sql.includes("DELETE FROM telegram_processed_updates"))).toBe(false);
  });

  it("applies the same mutation burst budget to destructive operation kinds", async () => {
    const initData = await privateInitData();
    const { db, sqlite } = persistedDb();
    for (let i = 0; i < 12; i += 1) expect((await postMutate(db, { kind: "clear-snooze" }, { initData })).status).toBe(200);
    vi.setSystemTime((NOW_SEC + 29) * 1000);
    expect(await readJsonResponse(await postMutate(db, { kind: "forget-me" }, { initData }), 429)).toMatchObject({ code: "rate-limited", retryAfterSec: 1 });
    expect(sqlite.prepare("SELECT chat_id FROM telegram_subscribers").all()).toEqual([{ chat_id: "42" }]);
  });

  it("reuses the strict stablecoins publication across follow-preset and post-mutation state, and offloads telemetry to waitUntil", async () => {
    const { db, sqlite } = persistedDb();
    const prepareSpy = vi.spyOn(db, "prepare");
    const waitUntilPromises: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil: vi.fn((p: Promise<unknown>) => { waitUntilPromises.push(p); }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;
    const res = await postMutate(db, { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: true } }, { versioned: true, execCtx });
    const snapshot = TelegramMiniAppSnapshotSchema.parse(await readJsonResponse(res, 200));
    const stablecoinsReads = prepareSpy.mock.calls.filter(
      ([sql]) => sql.includes("SELECT") && sql.includes("value") && sql.includes("cache") && !sql.includes("INSERT INTO cache"),
    ).length;
    expect(stablecoinsReads).toBe(1);
    expect(snapshot.state.presets[0]?.memberIds?.length).toBeGreaterThan(0);
    expect(execCtx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilPromises);
    expect(sqlite.prepare("SELECT count FROM telegram_usage_daily WHERE event_type = 'mini_app_mutation'").get()).toEqual({ count: 1 });
  });

  it("returns not-configured when the bot token is missing", async () => {
    expect(await readJsonResponse(await postMutate(makeMiniAppDb(), { kind: "clear-snooze" }, { initData: "x", botToken: undefined }), 503))
      .toMatchObject({ code: "not-configured" });
  });

  it("gates apply-bulk-watchlist on v10 negotiation, returns bulkResult + undo, and suppresses undo on post-write drift", async () => {
    const legacyDb = makeMiniAppDb();
    const unversioned = await postMutate(legacyDb, {
      kind: "apply-bulk-watchlist",
      addStablecoinIds: ["usdt-tether"],
      removeStablecoinIds: [],
      expectedPreferenceGeneration: 0,
      expectedDirectFingerprint: "direct-v1-10-deadbeef",
    });
    expect(await readJsonResponse(unversioned, 409)).toMatchObject({
      code: "contract-version-mismatch",
      contractVersion: TELEGRAM_MINI_APP_CONTRACT_VERSION,
    });
    expect(legacyDb.getHistory()).toEqual([]);

    const initData = await privateInitData();
    const { db } = persistedDb();
    const sessionRes = await handleTelegramMiniAppSession(
      db,
      makeVersionedMiniAppRequest("/api/telegram-mini-app/session", { initData }),
      BOT_TOKEN,
    );
    const session = TelegramMiniAppSnapshotSchema.parse(await readJsonResponse(sessionRes, 200));
    expect(session.state.directStateProof).toBeTruthy();

    const applyRes = await postMutate(db, {
      kind: "apply-bulk-watchlist",
      addStablecoinIds: ["usdt-tether"],
      removeStablecoinIds: [],
      expectedPreferenceGeneration: session.state.directStateProof!.preferenceGeneration,
      expectedDirectFingerprint: session.state.directStateProof!.directFingerprint,
    }, { initData, versioned: true });
    const applied = TelegramMiniAppSnapshotSchema.parse(await readJsonResponse(applyRes, 200));
    expect(applied.serverNowSec).toBe(NOW_SEC);
    expect(applied.bulkResult).toMatchObject({ adds: ["usdt-tether"], removes: [], unchanged: [] });
    expect(applied.undo).toMatchObject({ expectedPreferenceGeneration: 1, removeStablecoinIds: ["usdt-tether"] });

    // Interleave a concurrent generation bump right before the post-write state read so undo is suppressed.
    let bumped = false;
    const { db: driftDb, sqlite: driftSqlite } = persistedDb({
      onRun(sql) {
        if (!bumped && sql.includes("FROM telegram_subscribers") && !sql.includes("WITH subscriber AS")) {
          const row = driftSqlite.prepare("SELECT preference_generation FROM telegram_subscribers WHERE chat_id = '42'").get() as { preference_generation: number } | undefined;
          if (row && row.preference_generation === 1) {
            bumped = true;
            driftSqlite.prepare("UPDATE telegram_subscribers SET preference_generation = 2 WHERE chat_id = '42'").run();
          }
        }
      },
    });
    const driftSessionRes = await handleTelegramMiniAppSession(
      driftDb,
      makeVersionedMiniAppRequest("/api/telegram-mini-app/session", { initData }),
      BOT_TOKEN,
    );
    const driftProof = TelegramMiniAppSnapshotSchema.parse(await readJsonResponse(driftSessionRes, 200)).state.directStateProof!;
    const driftedRes = await postMutate(driftDb, {
      kind: "apply-bulk-watchlist",
      addStablecoinIds: ["usdc-circle"],
      removeStablecoinIds: [],
      expectedPreferenceGeneration: driftProof.preferenceGeneration,
      expectedDirectFingerprint: driftProof.directFingerprint,
    }, { initData, versioned: true });
    const drifted = TelegramMiniAppSnapshotSchema.parse(await readJsonResponse(driftedRes, 200));
    expect(bumped).toBe(true);
    expect(drifted.bulkResult).toMatchObject({ adds: ["usdc-circle"] });
    expect(drifted.state.directStateProof?.preferenceGeneration).toBe(2);
    expect(drifted.undo).toBeUndefined();
  });
});
