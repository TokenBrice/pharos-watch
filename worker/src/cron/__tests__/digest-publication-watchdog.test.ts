import { jsonResponse } from "@shared/test-utils/mock-fetch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";

const { sendToChatMock } = vi.hoisted(() => ({
  sendToChatMock: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
}));

vi.mock("../../telegram/delivery/telegram", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../telegram/delivery/telegram")>()),
  sendToChat: sendToChatMock,
}));

import {
  runDigestPublicationWatchdog,
} from "../digest-publication-watchdog";
import { DIGEST_META_TYPE_SQL } from "../../lib/digest-sql-filters";

const DATE = "2026-08-31";
const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  vi.unstubAllGlobals();
});

function at(iso: string): number {
  return Math.floor(Date.parse(iso) / 1_000);
}

interface FixtureOptions {
  dailyRow?: boolean;
  weeklyRow?: boolean;
  dailyTelegram?: string;
  weeklyTelegram?: string;
  twitterState?: string;
  /** Defaults to `twitterState` so a healthy fixture stays healthy on Mondays. */
  weeklyTwitterState?: string;
  dailyCriticalSources?: string[];
  weeklyCriticalSources?: string[];
}

function fakeDb(options: FixtureOptions = {}): D1Database & {
  cache: Map<string, { value: string; updated_at: number }>;
  set: (next: FixtureOptions) => void;
} {
  const cache = new Map<string, { value: string; updated_at: number }>();
  if (options.twitterState) {
    for (const date of [DATE, "2026-09-01"]) {
      cache.set(`daily-digest:twitter-sent:${date}`, {
        value: options.twitterState,
        updated_at: 1,
      });
    }
  }
  const weeklyTwitterState = options.weeklyTwitterState ?? options.twitterState;
  if (weeklyTwitterState) {
    for (const date of [DATE, "2026-09-01"]) {
      cache.set(`weekly-recap:twitter-sent:${date}`, {
        value: weeklyTwitterState,
        updated_at: 1,
      });
    }
  }
  const fixture = {
    dailyRow: options.dailyRow ?? true,
    weeklyRow: options.weeklyRow ?? true,
    dailyTelegram: options.dailyTelegram ?? "sent",
    weeklyTelegram: options.weeklyTelegram ?? "sent",
    dailyCriticalSources: options.dailyCriticalSources ?? [],
    weeklyCriticalSources: options.weeklyCriticalSources ?? [],
  };

  const db = {
    cache,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (sql.includes("FROM daily_digest")) {
                const isWeekly = sql.includes(`${DIGEST_META_TYPE_SQL} = 'weekly'`);
                const present = isWeekly ? fixture.weeklyRow : fixture.dailyRow;
                if (!present) return null;
                if (sql.includes("sources_json")) {
                  const sources = (isWeekly
                    ? fixture.weeklyCriticalSources
                    : fixture.dailyCriticalSources
                  );
                  return {
                    input_type: "object",
                    parent_type: "object",
                    sources_type: "array",
                    sources_json: JSON.stringify(sources),
                  } as T;
                }
                if (sql.includes("SELECT 1 AS present")) {
                  return { present: 1 } as T;
                }
                return null;
              }
              if (sql.includes("FROM telegram_digest_outbox")) {
                const editionKey = String(args[0]);
                const state = editionKey.startsWith("weekly:") ? fixture.weeklyTelegram : fixture.dailyTelegram;
                return state ? ({ state } as T) : null;
              }
              if (sql.startsWith("SELECT value, updated_at FROM cache WHERE key = ?")) {
                return (cache.get(String(args[0])) ?? null) as T | null;
              }
              return null;
            },
            async run() {
              if (sql.startsWith("INSERT INTO cache")) {
                cache.set(String(args[0]), {
                  value: String(args[1]),
                  updated_at: Number(args[2]),
                });
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    set(next: FixtureOptions) {
      if (next.dailyRow != null) fixture.dailyRow = next.dailyRow;
      if (next.weeklyRow != null) fixture.weeklyRow = next.weeklyRow;
      if (next.dailyTelegram != null) fixture.dailyTelegram = next.dailyTelegram;
      if (next.weeklyTelegram != null) fixture.weeklyTelegram = next.weeklyTelegram;
      if (next.dailyCriticalSources != null) fixture.dailyCriticalSources = next.dailyCriticalSources;
      if (next.weeklyCriticalSources != null) fixture.weeklyCriticalSources = next.weeklyCriticalSources;
    },
  };
  return db as unknown as D1Database & {
    cache: Map<string, { value: string; updated_at: number }>;
    set: (next: FixtureOptions) => void;
  };
}

function healthyDigestDb(): ReturnType<typeof fakeDb> {
  return fakeDb({
    dailyRow: true,
    weeklyRow: true,
    dailyTelegram: "sent",
    weeklyTelegram: "sent",
    twitterState: JSON.stringify({ state: "sent" }),
  });
}

function mockCurrentMap(date = DATE): void {
  const asOfSec = Math.floor(Date.parse(`${date}T08:00:00Z`) / 1000);
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
    date,
    asOfSec,
    renderedAtSec: asOfSec + 30,
    edition: "daily",
    bytes: { png: 1 },
  })));
}

const OPS_CREDS = { operatorTelegramCreds: { botToken: "bot", chatId: "ops" } };

describe("digest publication watchdog", () => {
  beforeEach(() => {
    sendToChatMock.mockClear();
    sendToChatMock.mockResolvedValue({ ok: true });
    mockCurrentMap();
  });

  it("stays healthy before the daily and weekly cutoffs", async () => {
    const result = await runDigestPublicationWatchdog(
      healthyDigestDb(),
      at("2026-08-31T08:10:00Z"),
      OPS_CREDS,
    );
    expect(result.status).toBe("ok");
    expect(result.itemCount).toBe(0);
    expect(sendToChatMock).not.toHaveBeenCalled();
  });

  it("reports an unevaluated condition set instead of claiming health", async () => {
    const result = await runDigestPublicationWatchdog(healthyDigestDb(), at("2026-08-31T03:00:00Z"));
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ checked: 0, healthy: null, conditions: {} });
  });

  it("alerts when the daily row is missing after 08:54 UTC", async () => {
    const result = await runDigestPublicationWatchdog(
      fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) }),
      at("2026-08-31T08:55:00Z"),
      OPS_CREDS,
    );
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}").conditions["daily-row"].state).toBe("stale");
    expect(JSON.parse(result.metadata ?? "{}").quality).toEqual({ reason: "digest-publication-findings" });
    expect(JSON.parse(result.metadata ?? "{}").firedRuleIds).toContain("daily-row");
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
  });

  it("publishes a machine-readable condition when a regime-critical collector was degraded", async () => {
    const result = await runDigestPublicationWatchdog(
      fakeDb({
        dailyCriticalSources: ["active-depegs-query", "yield-anomalies-query"],
        twitterState: JSON.stringify({ state: "sent" }),
      }),
      at("2026-08-31T08:55:00Z"),
      OPS_CREDS,
    );
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(metadata.conditions["daily-inputs"]).toMatchObject({
      state: "stale",
      detail: "degraded: active-depegs-query",
      advisory: false,
    });
    expect(metadata.firedRuleIds).toContain("daily-inputs");
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
    expect(sendToChatMock.mock.calls[0]?.[1] ?? "")
      .toContain("Late daily input completeness: degraded: active-depegs-query");
    expect(sendToChatMock.mock.calls[0]?.[1] ?? "")
      .toContain("https://ops.pharos.watch/admin/comms/");
  });

  it("ignores non-regime degraded collector keys", async () => {
    const result = await runDigestPublicationWatchdog(
      fakeDb({ dailyCriticalSources: ["yield-anomalies-query"], twitterState: JSON.stringify({ state: "sent" }) }),
      at("2026-08-31T08:55:00Z"),
      OPS_CREDS,
    );
    expect(JSON.parse(result.metadata ?? "{}").conditions["daily-inputs"]).toMatchObject({
      state: "ok",
      detail: "no regime-critical degraded source",
    });
    expect(sendToChatMock).not.toHaveBeenCalled();
  });

  it("checks weekly input completeness against degradedSourcesThisWeek", async () => {
    const result = await runDigestPublicationWatchdog(
      fakeDb({
        weeklyCriticalSources: ["safety-canonical-snapshot:v9-publication-held"],
        twitterState: JSON.stringify({ state: "sent" }),
      }),
      at("2026-08-31T08:59:00Z"),
      OPS_CREDS,
    );
    const conditions = JSON.parse(result.metadata ?? "{}").conditions;
    expect(conditions["weekly-inputs"]).toMatchObject({
      state: "stale",
      detail: "degraded: safety-canonical-snapshot:v9-publication-held",
    });
    expect(String(sendToChatMock.mock.calls[0]?.[1])).toContain("weekly input completeness");
  });

  it("reads degraded sources from persisted input_data against SQLite", async () => {
    const { sqlite, db } = fixtures.open();
    const now = at(`${DATE}T09:00:00Z`);
    sqlite.prepare(
      "INSERT INTO daily_digest (generated_at, digest_text, input_data, digest_meta) VALUES (?, 'digest', ?, ?)",
    ).run(
      now,
      JSON.stringify({ dataQuality: { degradedSources: ["active-depegs-query"] } }),
      JSON.stringify({ type: "daily" }),
    );
    const metadata = JSON.parse((await runDigestPublicationWatchdog(db, now)).metadata ?? "{}");
    expect(metadata.conditions["daily-inputs"]).toMatchObject({
      state: "stale",
      detail: "degraded: active-depegs-query",
    });
  });

  it.each(["daily", "weekly"].flatMap((type) => [
    "{", "null", "[]",
    ...[null, {}, "psi-unavailable", [1], ["psi-unavailable", 1]].map((sources) => JSON.stringify(
      type === "daily" ? { dataQuality: { degradedSources: sources } } : { degradedSourcesThisWeek: sources },
    )),
    ...(type === "daily" ? ['{"dataQuality":null}', '{"dataQuality":[]}'] : []),
  ].map((input) => [type, input])))("does not recover %s inputs from unreadable %s", async (type, input) => {
    const { sqlite, db } = fixtures.open();
    const now = at(`${DATE}T09:00:00Z`);
    const condition = `${type}-inputs`;
    const options = { operatorTelegramCreds: { botToken: "bot", chatId: "ops" } };
    sqlite.prepare(
      "INSERT INTO daily_digest (generated_at, digest_text, input_data, digest_meta) VALUES (?, 'digest', ?, ?)",
    ).run(now, JSON.stringify({
      dataQuality: { degradedSources: ["psi-unavailable"] }, degradedSourcesThisWeek: ["psi-unavailable"],
    }), JSON.stringify({ type }));
    await runDigestPublicationWatchdog(db, now, options);
    sqlite.prepare("UPDATE daily_digest SET generated_at = ?").run(now + 3600);
    const missing = JSON.parse((await runDigestPublicationWatchdog(db, now + 1, options)).metadata ?? "{}");
    expect(missing.conditions[condition].state).toBe("unknown");
    expect(missing.alertTransitions.recovered).not.toContain(condition);
    sqlite.prepare("UPDATE daily_digest SET generated_at = ?, input_data = ?").run(now, input);
    const metadata = JSON.parse((await runDigestPublicationWatchdog(db, now + 1800, options)).metadata ?? "{}");
    expect(metadata.conditions[condition]).toMatchObject({ state: "stale", detail: "digest-input-data-unreadable" });
    expect(metadata.alertTransitions.recovered).not.toContain(condition);
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
    sqlite.prepare("UPDATE daily_digest SET input_data = '{}'").run();
    const clean = JSON.parse((await runDigestPublicationWatchdog(db, now + 3600, options)).metadata ?? "{}");
    expect(clean.conditions[condition].state).toBe("ok");
    expect(clean.alertTransitions.recovered).toContain(condition);
  });

  it("ignores a later blocked edition when reading daily degraded sources", async () => {
    const { sqlite, db } = fixtures.open();
    const now = at(`${DATE}T10:00:00Z`);
    const insert = sqlite.prepare(
      "INSERT INTO daily_digest (generated_at, digest_text, input_data, digest_meta) VALUES (?, 'digest', ?, ?)",
    );
    insert.run(
      at(`${DATE}T09:00:00Z`),
      JSON.stringify({ dataQuality: { degradedSources: ["active-depegs-query"] } }),
      JSON.stringify({ type: "daily" }),
    );
    insert.run(
      at(`${DATE}T09:30:00Z`),
      JSON.stringify({ dataQuality: { degradedSources: [] } }),
      JSON.stringify({ type: "daily", qualityGate: "blocked" }),
    );
    const metadata = JSON.parse((await runDigestPublicationWatchdog(db, now)).metadata ?? "{}");
    expect(metadata.conditions["daily-inputs"]).toMatchObject({
      state: "stale",
      detail: "degraded: active-depegs-query",
    });
  });

  it("alerts when the Telegram edition is not sent", async () => {
    const result = await runDigestPublicationWatchdog(
      fakeDb({ dailyTelegram: "pending", twitterState: JSON.stringify({ state: "sent" }) }),
      at("2026-08-31T08:55:00Z"),
      OPS_CREDS,
    );
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}").conditions["daily-telegram"].state).toBe("stale");
    expect(sendToChatMock.mock.calls[0]?.[1]).toContain("daily Telegram edition");
  });

  it("alerts when the Twitter ledger is not delivered", async () => {
    const result = await runDigestPublicationWatchdog(
      fakeDb({ twitterState: JSON.stringify({ state: "execution_unknown" }) }),
      at("2026-08-31T08:55:00Z"),
      OPS_CREDS,
    );
    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}").conditions["daily-twitter"].state).toBe("stale");
  });

  it("queues a producer-lag advisory into P3 daily digest without paging or degrading publication health", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ date: "2026-08-30" })));
    const db = healthyDigestDb();
    const result = await runDigestPublicationWatchdog(
      db,
      at("2026-08-31T08:00:00Z"),
      OPS_CREDS,
    );
    expect(result.status).toBe("ok");
    const parsed = JSON.parse(result.metadata ?? "{}");
    expect(parsed.conditions["map-producer-lag"].advisory).toBe(true);
    expect(parsed.alertTransitions.queuedDigest).toBe(true);
    expect(sendToChatMock).not.toHaveBeenCalled();
    expect(db.cache.get("operator-alert:digest-queue:v1")?.value).toContain("Safety Score map producer lagging");
  });

  it("does not certify a today-dated manifest the digest would reject as data-stale", async () => {
    const nowSec = at(`${DATE}T08:10:00Z`);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      date: DATE,
      asOfSec: nowSec - 80 * 3600,
      renderedAtSec: nowSec - 80 * 3600 + 30,
      edition: "daily",
      bytes: { png: 1 },
    })));

    const db = healthyDigestDb();
    const result = await runDigestPublicationWatchdog(
      db,
      nowSec,
      OPS_CREDS,
    );
    const condition = JSON.parse(result.metadata ?? "{}").conditions["map-producer-lag"];
    expect(condition.state).toBe("stale");
    expect(condition.detail).toContain("72h budget");
    expect(db.cache.get("operator-alert:digest-queue:v1")?.value).toContain("72h budget");
  });

  it("does not certify a today-dated manifest the digest would reject as invalid", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ date: DATE })));

    const result = await runDigestPublicationWatchdog(
      healthyDigestDb(),
      at(`${DATE}T08:10:00Z`),
      OPS_CREDS,
    );
    const condition = JSON.parse(result.metadata ?? "{}").conditions["map-producer-lag"];
    expect(condition.state).toBe("stale");
    expect(condition.detail).toContain("rejected by the digest");
  });

  it("does not let the advisory cooldown hide a later blocking daily failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ date: "2026-08-30" })));
    const db = healthyDigestDb();
    await runDigestPublicationWatchdog(db, at("2026-08-31T08:00:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    db.set({ dailyRow: false });
    await runDigestPublicationWatchdog(db, at("2026-08-31T08:55:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
    expect(sendToChatMock.mock.calls[0]?.[1]).toContain("Late daily digest row");
  });

  it("re-checks weekly publication against the current Monday after Monday", async () => {
    const monday = await runDigestPublicationWatchdog(
      fakeDb({ weeklyRow: false, weeklyTelegram: "pending", twitterState: JSON.stringify({ state: "sent" }) }),
      at("2026-08-31T08:59:00Z"),
      OPS_CREDS,
    );
    expect(monday.status).toBe("ok");
    const metadata = JSON.parse(monday.metadata ?? "{}");
    expect(metadata.conditions["weekly-row"].state).toBe("stale");
    expect(metadata.conditions["weekly-telegram"].state).toBe("stale");

    sendToChatMock.mockClear();
    mockCurrentMap("2026-09-01");
    const tuesday = await runDigestPublicationWatchdog(
      fakeDb({ dailyRow: true, weeklyRow: false, weeklyTelegram: "pending", twitterState: JSON.stringify({ state: "sent" }) }),
      at("2026-09-01T08:59:00Z"),
      OPS_CREDS,
    );
    expect(tuesday.status).toBe("ok");
    expect(JSON.parse(tuesday.metadata ?? "{}").conditions["weekly-row"].state).toBe("stale");
    expect(JSON.parse(tuesday.metadata ?? "{}").conditions["weekly-twitter"].state).toBe("ok");
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
  });

  it("alerts when the weekly recap never reached X", async () => {
    // Weekly-on-X is a distinct ledger key from the daily's, so a delivered
    // daily tweet must not mask an undelivered weekly one.
    const result = await runDigestPublicationWatchdog(
      fakeDb({
        twitterState: JSON.stringify({ state: "sent" }),
        weeklyTwitterState: JSON.stringify({ state: "execution_unknown" }),
      }),
      at("2026-08-31T08:59:00Z"),
      OPS_CREDS,
    );
    expect(result.status).toBe("ok");
    const conditions = JSON.parse(result.metadata ?? "{}").conditions;
    expect(conditions["daily-twitter"].state).toBe("ok");
    expect(conditions["weekly-twitter"].state).toBe("stale");
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
    expect(String(sendToChatMock.mock.calls[0]?.[1])).toContain("weekly Twitter edition");
  });

  it("deduplicates a persistent condition within a UTC day", async () => {
    const db = fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) });
    await runDigestPublicationWatchdog(db, at("2026-08-31T08:55:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    await runDigestPublicationWatchdog(db, at("2026-08-31T09:10:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
  });

  it("sends a recovery notice when the publication condition clears", async () => {
    const db = fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) });
    await runDigestPublicationWatchdog(db, at("2026-08-31T08:55:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    // Move beyond the alert cooldown before the successful publication.
    db.set({ dailyRow: true });
    await runDigestPublicationWatchdog(db, at("2026-08-31T09:30:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(2);
    expect(sendToChatMock.mock.calls[1]?.[1]).toContain("Recovered: daily digest row");
  });

  it("starts each daily, weekly, and map check at its exact cutoff second", async () => {
    for (const [time, condition, options] of [
      ["07:15:00", "map-producer-lag", {}],
      ["08:54:00", "daily-row", { dailyRow: false }],
      ["08:58:00", "weekly-row", { weeklyRow: false }],
    ] as const) {
      mockCurrentMap("2026-08-30");
      const db = fakeDb({ twitterState: JSON.stringify({ state: "sent" }), ...options });
      const cutoff = at(`${DATE}T${time}Z`);
      const before = await runDigestPublicationWatchdog(db, cutoff - 1);
      expect(JSON.parse(before.metadata ?? "{}").conditions[condition]).toBeUndefined();
      const exact = await runDigestPublicationWatchdog(db, cutoff);
      expect(JSON.parse(exact.metadata ?? "{}").conditions[condition].state).toBe("stale");
    }
  });

  it("resets both alerted and recovered ledgers on the next UTC day", async () => {
    const db = fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) });
    const options = { operatorTelegramCreds: { botToken: "bot", chatId: "ops" } };
    await runDigestPublicationWatchdog(db, at(`${DATE}T08:55:00Z`), options);
    db.set({ dailyRow: true });
    await runDigestPublicationWatchdog(db, at(`${DATE}T09:31:00Z`), options);
    db.set({ dailyRow: false });
    mockCurrentMap("2026-09-01");
    await runDigestPublicationWatchdog(db, at("2026-09-01T08:55:00Z"), options);
    db.set({ dailyRow: true });
    await runDigestPublicationWatchdog(db, at("2026-09-01T09:31:00Z"), options);
    expect(sendToChatMock).toHaveBeenCalledTimes(4);
    const state = JSON.parse(db.cache.get("digest-publication-watchdog:state:v1")?.value ?? "{}");
    expect(state).toMatchObject({ date: "2026-09-01", alerted: ["daily-row"], recovered: ["daily-row"] });
  });

  it("retries a failed delivery without consuming its transition", async () => {
    sendToChatMock.mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
    const db = fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) });
    const first = await runDigestPublicationWatchdog(db, at(`${DATE}T08:55:00Z`), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    expect(first.status).toBe("degraded");
    expect(JSON.parse(first.metadata ?? "{}").reason).toBe("operator-alert-delivery-failed");
    expect(JSON.parse(first.metadata ?? "{}").alertTransitions).toMatchObject({
      stale: ["daily-row"], sent: false,
    });
    expect(db.cache.has("digest-publication-watchdog:alert:v1")).toBe(false);

    const retry = await runDigestPublicationWatchdog(db, at(`${DATE}T08:56:00Z`), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    expect(retry.status).toBe("ok");
    expect(JSON.parse(retry.metadata ?? "{}").alertTransitions).toMatchObject({
      stale: ["daily-row"], sent: true,
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(2);
  });

  it("re-alerts a second blocking condition after the shared cooldown", async () => {
    const db = fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) });
    const options = { operatorTelegramCreds: { botToken: "bot", chatId: "ops" } };
    await runDigestPublicationWatchdog(db, at(`${DATE}T08:55:00Z`), options);
    db.set({ weeklyRow: false });
    const during = await runDigestPublicationWatchdog(db, at(`${DATE}T08:58:00Z`), options);
    expect(JSON.parse(during.metadata ?? "{}").alertTransitions).toMatchObject({
      stale: ["weekly-row"], cooldown: true, sent: false,
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(1);

    const after = await runDigestPublicationWatchdog(db, at(`${DATE}T09:30:00Z`), options);
    expect(JSON.parse(after.metadata ?? "{}").alertTransitions).toMatchObject({
      stale: ["weekly-row"], cooldown: false, sent: true,
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(2);
    expect(sendToChatMock.mock.calls[1]?.[1]).toContain("weekly recap row");
  });

  it("executes publication time, internal, blocked, and edition filters against SQLite", async () => {
    const { sqlite, db } = fixtures.open();
    const now = at(`${DATE}T09:00:00Z`);
    const insert = sqlite.prepare("INSERT INTO daily_digest (generated_at, digest_text, input_data, digest_meta) VALUES (?, 'digest', '{}', ?)");
    for (const type of ["daily", "weekly"]) {
      insert.run(at(`${DATE}T00:00:00Z`) - 1, JSON.stringify({ type }));
      insert.run(now + 1, JSON.stringify({ type }));
      insert.run(now, JSON.stringify({ type, internal: true }));
      insert.run(now, JSON.stringify({ type, qualityGate: "blocked" }));
    }
    const conditions = async () => JSON.parse((await runDigestPublicationWatchdog(db, now)).metadata ?? "{}").conditions;
    expect(await conditions()).toMatchObject({ "daily-row": { state: "stale" }, "weekly-row": { state: "stale" } });
    insert.run(at(`${DATE}T00:00:00Z`), JSON.stringify({ type: "weekly" }));
    expect(await conditions()).toMatchObject({ "daily-row": { state: "stale" }, "weekly-row": { state: "ok" } });
    insert.run(now, null);
    expect(await conditions()).toMatchObject({ "daily-row": { state: "ok" }, "weekly-row": { state: "ok" } });
    // Unconstrained TEXT: a malformed row must not abort the weekly reads.
    insert.run(now, "{");
    expect(await conditions()).toMatchObject({
      "daily-row": { state: "ok" }, "weekly-row": { state: "ok" }, "weekly-inputs": { state: "ok" },
    });
  });

  it("leaves a transition pending when operator credentials are null", async () => {
    const db = fakeDb({ dailyRow: false, twitterState: JSON.stringify({ state: "sent" }) });
    const result = await runDigestPublicationWatchdog(db, at("2026-08-31T08:55:00Z"), {
      operatorTelegramCreds: null,
    });
    expect(sendToChatMock).not.toHaveBeenCalled();
    expect(db.cache.has("digest-publication-watchdog:state:v1")).toBe(false);
    expect(result.status).toBe("degraded");
    expect(JSON.parse(result.metadata ?? "{}").reason).toBe("operator-alert-credentials-missing");
    expect(JSON.parse(db.cache.get("operator-alert:receipt:digest:v1")!.value)).toMatchObject({
      operatorConfigured: false,
      pendingSince: at("2026-08-31T08:55:00Z"),
      reason: "operator-alert-credentials-missing",
    });

    const retry = await runDigestPublicationWatchdog(db, at("2026-08-31T08:56:00Z"), {
      operatorTelegramCreds: { botToken: "bot", chatId: "ops" },
    });
    expect(JSON.parse(retry.metadata ?? "{}").alertTransitions).toMatchObject({
      stale: ["daily-row"], sent: true,
    });
    expect(JSON.parse(db.cache.get("operator-alert:receipt:digest:v1")!.value)).toMatchObject({
      operatorConfigured: true,
      pendingSince: null,
      lastDeliveredAt: at("2026-08-31T08:56:00Z"),
    });
  });
});
