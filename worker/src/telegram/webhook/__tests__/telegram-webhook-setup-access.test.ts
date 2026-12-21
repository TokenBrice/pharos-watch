import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deliverUpdate,
  deliverMessage,
  deliverCallback,
  expectOnlyUpdateFence,
  fetchSpy,
  TELEGRAM_GROUP_ADMIN_GATING,
  makeWebhookRequest,
  makeCallbackRequest,
  sentMessageBody,
  latestSendMessageBody,
  inlineButtons,
  resetTelegramWebhookTest,
  makeTelegramWebhookDb,
  fixtureTelegramApiCallBody,
  handleTelegramWebhook,
  makeMyChatMemberRequest,
  makeChatMigrationRequest,
} from "./telegram-webhook.test-support.ts";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { TELEGRAM_LANDING_LINK_CATALOG } from "@shared/lib/telegram-landing-links";
import { TELEGRAM_SUBSCRIBABLE_STABLECOINS } from "../../store/subscription-eligibility";
import { makeJsonRequest } from "../../../test-helpers/__shared/auth";
import { handleMyChatMember, type TelegramChatMemberUpdated } from "../telegram-webhook-group-welcome";
import * as cache from "../../../lib/db-cache";
import { TELEGRAM_GROUP_WELCOME_CACHE_TTL_SEC, TELEGRAM_PROCESSING_STALE_SEC } from "../../common/constants";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());


describe("handleTelegramWebhook", () => {
  beforeEach(resetTelegramWebhookTest);
  it.each([["sub_depeg_usdc-circle", false], ["sub_depeg_all", true]] as const)(
    "runs subscription deep link %s without pending state",
    async (payload, confirms) => {
      const { sqlite, db } = fixtures.open();
      const response = await deliverMessage(db, 123, `/start ${payload}`, { updateId: 2 });
      expect(response.status).toBe(200);
      if (confirms) {
        expect(latestSendMessageBody().text).toContain("Confirm");
        expect(JSON.stringify(latestSendMessageBody().reply_markup)).toContain("bulk:sa:");
      } else {
        expect(sqlite.prepare("SELECT stablecoin_id, alert_depeg FROM telegram_subscriptions WHERE chat_id = '123'").get())
          .toEqual({ stablecoin_id: "usdc-circle", alert_depeg: 1 });
      }
    },
  );

  it("handles addressed commands in group chats", async () => {
    const db = makeTelegramWebhookDb([]);
    const res = await deliverMessage(db, -123, "/help@PharosWatchBot", { chatType: "group" });

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentMessageBody().text).toContain("Pharos Watch help");
    expect(sentMessageBody().text).toContain("/subscribe@PharosWatchBot");
  });

  it("rejects channel-originated mutating commands without changing subscriptions", async () => {
    const db = makeTelegramWebhookDb([]);
    const res = await deliverMessage(db, -100123, "/subscribe dews USDC", { chatType: "channel", fromId: 222 });

    expect(res.status).toBe(200);
    expect(sentMessageBody().text).toContain("Channel-originated mutations are not supported");
    const history = db.getHistory();
    expect(history.some((entry) => entry.sql.includes("INSERT INTO telegram_subscriptions"))).toBe(false);
    expect(history.some((entry) => entry.sql.includes("INSERT INTO telegram_subscribers"))).toBe(false);
  });

  it("answers addressed /coverage in groups with the status card and a Follow button", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM depeg_events", rows: [] },
      { match: "FROM dex_liquidity", rows: [] },
      { match: "FROM cache WHERE key = ?", rows: [] },
    ]);

    const coverageRes = await deliverMessage(db, -123, "/coverage@PharosWatchBot USDC", { chatType: "group", fromId: 222 });

    expect(coverageRes.status).toBe(200);
    // Coverage now reads the served yield snapshot, never the raw yield table.
    expect(db.getHistory().some((entry) => entry.sql.includes("FROM yield_data"))).toBe(false);
    // Missing accepted DEWS scope must not fall through to diagnostic row reads.
    expect(db.getHistory().some((entry) => entry.sql.includes("FROM stress_signals"))).toBe(false);
    const sentBodies = fetchSpy.mock.calls
      .filter((call) => String(call[0]).includes("/sendMessage"))
      .map(([, init]) => JSON.parse((init?.body as string) ?? "{}") as { text: string; reply_markup?: unknown });
    const coverageBody = sentBodies.find((body) => body.text.includes("<b>USDC</b>"));
    expect(coverageBody).toBeDefined();
    const coverageButtons = inlineButtons(coverageBody!);
    expect(coverageButtons).toEqual([
      { text: "Follow USDC", callback_data: "quicksub:usdc-circle" },
      { text: "USDC settings", callback_data: "settings:o:usdc-circle" },
    ]);
    expect(coverageButtons.some((button) => button.web_app)).toBe(false);
  });

  it("ignores commands addressed to the channel handle in group chats", async () => {
    const db = makeTelegramWebhookDb([]);
    const res = await deliverMessage(db, -123, "/help@pharoswatch", { chatType: "supergroup" });

    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expectOnlyUpdateFence(db);
  });

  it("handles /subscribe validation: no tickers", async () => {
    const db = makeTelegramWebhookDb([]);
    await deliverMessage(db, 123, "/subscribe dews");

    expect(sentMessageBody().text.toLowerCase()).toContain("ticker");
  });


  it("allows non-admin group users to view /list without an admin lookup", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM telegram_subscribers", rows: [], first: null },
      { match: "FROM telegram_subscriptions", rows: [] },
    ]);

    await deliverMessage(db, -123, "/list@PharosWatchBot", { chatType: "supergroup", fromId: 7 });

    expect(sentMessageBody().text).toContain("You don't follow any stablecoins yet.");
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("getChatMember"))).toBe(false);
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("getChatAdministrators"))).toBe(false);
  });

  it("allows non-admin group users to open the read-only group /settings view", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM telegram_subscribers", rows: [], first: null },
    ]);

    await deliverMessage(db, -123, "/settings@PharosWatchBot", { chatType: "supergroup", fromId: 7 });

    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("getChatMember"))).toBe(false);
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("getChatAdministrators"))).toBe(false);
    const sentBodies = fetchSpy.mock.calls
      .filter((call) => String(call[0]).includes("sendMessage"))
      .map((call) => JSON.parse((call[1]?.body as string) ?? "{}") as { text: string; reply_markup?: unknown });
    expect(sentBodies.some((body) => body.text.includes("<b>Settings</b>"))).toBe(true);
  });

  it("denies mutating group commands when Telegram omits from.id", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM cache WHERE key = ?", rows: [], first: null },
    ]);
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes("getChatAdministrators")) {
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await deliverMessage(db, -123, "/unsubscribe@PharosWatchBot all", { chatType: "supergroup", includeFrom: false });

    expect(latestSendMessageBody().text).toMatch(/Only group admins/i);
    expect(
      db.getHistory().some((entry) => /INSERT INTO telegram_subscribers|UPDATE telegram_subscribers/i.test(entry.sql)),
    ).toBe(false);
  });

  it("denies /pause for non-admin group users", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM cache WHERE key = ?", rows: [], first: null },
    ]);
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes("getChatMember")) {
        return new Response(
          JSON.stringify({ ok: true, result: { user: { id: 7, first_name: "member" }, status: "member" } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await deliverMessage(db, -123, "/pause@PharosWatchBot", { chatType: "supergroup", fromId: 7 });

    expect(latestSendMessageBody().text).toMatch(/Only group admins/i);
    expect(
      db.getHistory().some((entry) => /INSERT INTO telegram_subscribers|UPDATE telegram_subscribers/i.test(entry.sql)),
    ).toBe(false);
  });

  it("does not grant group mutation access from a stale cached admin membership", async () => {
    const cachedAdmin = JSON.stringify({
      status: "administrator",
      userId: "7",
      username: "oldadmin",
      firstName: "Old Admin",
    });
    const db = makeTelegramWebhookDb([
      {
        match: "FROM cache WHERE key = ?",
        rows: [
          {
            key: "telegram:chat-member:-123:7",
            value: cachedAdmin,
            updated_at: Math.floor(Date.now() / 1000),
          },
        ],
        first: null,
      },
    ]);
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes("getChatMember")) {
        return new Response(
          JSON.stringify({ ok: true, result: { user: { id: 7, first_name: "demoted" }, status: "member" } }),
          { status: 200 },
        );
      }
      if (String(url).includes("getChatAdministrators")) {
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await deliverMessage(db, -123, "/unsubscribe@PharosWatchBot all", { chatType: "supergroup", fromId: 7 });

    expect(latestSendMessageBody().text).toMatch(/Only group admins/i);
    expect(db.getHistory().some((entry) => entry.binds.includes("telegram:chat-member:-123:7"))).toBe(false);
    expect(
      db.getHistory().some((entry) => /INSERT INTO telegram_subscribers|UPDATE telegram_subscribers/i.test(entry.sql)),
    ).toBe(false);
  });

  it("soft gating mode warns a non-admin but still executes the gated mutation", async () => {
    const original = TELEGRAM_GROUP_ADMIN_GATING.mode;
    TELEGRAM_GROUP_ADMIN_GATING.mode = "soft";
    try {
      const db = makeTelegramWebhookDb([
          { match: "FROM cache WHERE key = ?", rows: [], first: null },
        { match: "INSERT INTO telegram_subscribers", rows: [] },
      ]);
      fetchSpy.mockImplementation(async (url) => {
        if (String(url).includes("getChatMember")) {
          return new Response(
            JSON.stringify({ ok: true, result: { user: { id: 7, first_name: "member" }, status: "member" } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

      await deliverMessage(db, -123, "/subscribe@PharosWatchBot dews USDC", { chatType: "supergroup", fromId: 7 });

      expect(db.getHistory().some((entry) => /INSERT INTO telegram_subscribers/i.test(entry.sql))).toBe(true);
      const usageRow = db
        .getHistory()
        .find(
          (entry) =>
            entry.sql.includes("INSERT INTO telegram_usage_daily") &&
            entry.binds[1] === "group_admin_denial" &&
            entry.binds[3] === "/subscribe",
        );
      expect(usageRow).toBeDefined();
      expect(usageRow!.binds[4]).toBe("warned");
    } finally {
      TELEGRAM_GROUP_ADMIN_GATING.mode = original;
    }
  });

  it("caps long /list replies at 15 coins with an overflow pointer to Manage Alerts", async () => {
    const subscriptions = Array.from({ length: 220 }, (_, index) => ({
      stablecoin_id: `synthetic-stablecoin-${String(index).padStart(3, "0")}-with-a-long-portfolio-label`,
      alert_dews: 1,
      alert_depeg: 1,
      alert_safety: 1,
      alert_launch: 1,
      dews_min_band: "WARNING",
      safety_mode: "downgrade-only",
      depeg_worsening_bps_step: 250,
    }));
    const db = makeTelegramWebhookDb([
      {
        match: "FROM telegram_subscribers",
        rows: [],
        first: {
          global_alert_dews: 1,
          global_alert_depeg: 1,
          global_alert_safety: 1,
          global_alert_launch: 0,
          global_depeg_worsening_bps_step: 250,
          quiet_hours_enabled: 0,
          quiet_hours_start_utc: null,
          quiet_hours_end_utc: null,
        },
      },
      { match: "FROM telegram_subscriptions", rows: subscriptions },
    ]);

    await deliverMessage(db, 123, "/list");

    expect(fetchSpy.mock.calls).toHaveLength(1);
    const body = sentMessageBody();
    expect(body.text.length).toBeLessThanOrEqual(4000);
    expect(body.text).toContain("<b>Coins (220):</b>");
    expect(body.text).toContain("…and 205 more in Manage Alerts.");
  });

  it("attaches the Manage Alerts button to /list in private chats", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM telegram_subscribers", rows: [], first: null },
      {
        match: "FROM telegram_subscriptions",
        rows: [
          {
            stablecoin_id: "usdc-circle",
            alert_dews: 1,
            alert_depeg: 0,
            alert_safety: 0,
            alert_launch: 0,
            dews_min_band: null,
            safety_mode: null,
            depeg_worsening_bps_step: null,
          },
        ],
      },
    ]);

    await deliverMessage(db, 123, "/list");

    const body = sentMessageBody() as {
      text: string;
      reply_markup?: { inline_keyboard?: Array<Array<{ text: string; web_app?: { url: string } }>> };
    };
    const buttons = (body.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.map((button) => button.text)).toEqual(["Manage Alerts"]);
  });
});

describe("landing deep links and bare /subscribe", () => {
  beforeEach(resetTelegramWebhookTest);

  it.each(TELEGRAM_LANDING_LINK_CATALOG.map((entry) => entry.token))(
    "answers /start %s with onboarding, never the generic error",
    async (token) => {
      const { db } = fixtures.open();
      const response = await deliverMessage(db, 123, `/start ${token}`, { updateId: 1 });
      expect(response.status).toBe(200);
      expect(latestSendMessageBody().text).not.toContain("Something went wrong");
    },
  );

  it("prompts on bare /subscribe with the one-tap choices and records outcome prompted", async () => {
    const { sqlite, db } = fixtures.open();
    await deliverMessage(db, 123, "/subscribe", { updateId: 1 });
    const body = latestSendMessageBody();
    expect(body.text).toContain("What do you want to follow?");
    expect(JSON.stringify(body.reply_markup)).toContain("setup:top25");
    expect(sqlite.prepare("SELECT outcome, failure_class FROM telegram_usage_daily WHERE event_type = 'subscribe'").all())
      .toEqual([{ outcome: "prompted", failure_class: "" }]);
  });

  it("defaults /subscribe <ticker> to DEWS and depeg", async () => {
    const { sqlite, db } = fixtures.open();
    await deliverMessage(db, 123, "/subscribe USDC", { updateId: 1 });
    expect(sqlite.prepare("SELECT stablecoin_id, alert_dews, alert_depeg FROM telegram_subscriptions WHERE chat_id = '123'").get())
      .toMatchObject({ stablecoin_id: "usdc-circle", alert_depeg: 1 });
  });
});

function callbackFromLatest(prefix: string): string {
  const data = inlineButtons(latestSendMessageBody()).find((button) => button.callback_data?.startsWith(prefix))?.callback_data;
  if (!data) throw new Error(`Missing emitted callback ${prefix}`);
  return data;
}

describe("handleTelegramWebhook", () => {
  beforeEach(resetTelegramWebhookTest);
  afterEach(() => vi.restoreAllMocks());
  it("claims the first follow once from the one-tap setup on replay", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', ?, ?)").run(
      JSON.stringify({ peggedAssets: [{ id: "usdc-circle", symbol: "USDC", name: "USD Coin", circulating: { peggedUSD: 1_000_000 } }] }), now,
    );
    await deliverMessage(db, 123, "/start pw1_landing_setup", { updateId: 9601 });
    const callback = callbackFromLatest("setup:top25");
    for (let i = 0; i < 2; i += 1) {
      await deliverCallback(db, callback, { updateId: 9602 });
    }
    expect(sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '123'").get())
      .toEqual({ first_follow_at: now });
    expect(sqlite.prepare("SELECT preset_id FROM telegram_preset_subscriptions WHERE chat_id = '123'").all())
      .toEqual([{ preset_id: "usd-top25" }]);
  });
  it.each([
    { command: "/subscribe dews usdc-circle", feature: "direct" },
    { callback: "quicksub:usdc-circle", feature: "direct" },
    { callback: "settings:c:usdc-circle:db:A", feature: "direct" },
    { callback: "settings:gt:depeg:1", feature: "global" },
  ])("records route-independent first enable for $feature", async (route) => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const request = route.command
      ? makeWebhookRequest(123, route.command, "test-secret", { updateId: 9701 })
      : makeCallbackRequest(route.callback!, { updateId: 9701 });
    expect((await deliverUpdate(db, request)).status).toBe(200);
    expect(sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '123'").get())
      .toEqual({ first_follow_at: now });
  });
  it("records a first global follow on the stateless bulk confirmation, not the prompt or a replay", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    await deliverMessage(db, 123, "/subscribe dews all", { updateId: 9801 });
    expect((sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '123'").get() as
      { first_follow_at: number | null } | undefined)?.first_follow_at ?? null).toBeNull();
    const callback = callbackFromLatest("bulk:sa:");
    await deliverCallback(db, callback, { updateId: 9802 });
    await deliverCallback(db, callback, { updateId: 9802 });
    expect(sqlite.prepare("SELECT first_follow_at, global_alert_dews FROM telegram_subscribers WHERE chat_id = '123'").get())
      .toEqual({ first_follow_at: now, global_alert_dews: 1 });
  });

  it("applies an 11-coin /subscribe at once without a confirmation", async () => {
    const { sqlite, db } = fixtures.open();
    const coins = TELEGRAM_SUBSCRIBABLE_STABLECOINS.slice(0, 11).map((coin) => coin.id).join(" ");
    await deliverMessage(db, 123, `/subscribe dews ${coins}`, { updateId: 9803 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions WHERE chat_id = '123'").get()).toEqual({ count: 11 });
  });

  it("keeps every stateless keyboard producer within the 64-byte callback limit", async () => {
    const { db } = fixtures.open();
    const commands = ["/start", "/subscribe dews USDC", "/subscribe depeg USDF", "/unsubscribe USDF", "/status USDF", "/subscribe dews,depeg,safety all", "/unsubscribe all", "/forget"];
    for (const [index, text] of commands.entries()) {
      await deliverMessage(db, 123, text, { updateId: 9900 + index });
    }
    const callbacks = fetchSpy.mock.calls.flatMap(([, init]) => {
      const body = JSON.parse(String(init?.body)) as { reply_markup?: unknown };
      return inlineButtons(body).flatMap((button) => button.callback_data ? [button.callback_data] : []);
    });
    for (const prefix of ["setup:", "pick:su:", "pick:un:", "pick:st:", "bulk:sa:", "bulk:ua:", "forget:yes:"]) {
      expect(callbacks.some((data) => data.startsWith(prefix))).toBe(true);
    }
    for (const data of callbacks) expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
  });

  it("drops callback taps over the ingress flood cap before callback handlers run", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const db = makeTelegramWebhookDb([
      {
        match: "RETURNING value",
        rows: [{ value: "21" }],
      },
    ]);

    const res = await deliverCallback(db, "status:usdc-circle");

    expect(res.status).toBe(200);
    const answerBody = fixtureTelegramApiCallBody<{ text?: string }>(fetchSpy, "answerCallbackQuery");
    expect(answerBody.text).toContain("Too many button taps");
    expect(db.getHistory().some((entry) => entry.sql.includes("FROM stress_signals"))).toBe(false);
    expect(db.getHistory().some((entry) => entry.binds.includes("callback:status"))).toBe(true);
    nowSpy.mockRestore();
  });

  it("executes private quicksub through the webhook with the expected mutations and Telegram transcript", async () => {
    const db = makeTelegramWebhookDb([
      { match: "INSERT INTO telegram_subscribers", rows: [] },
      { match: "INSERT INTO telegram_subscriptions", rows: [] },
    ]);

    const res = await deliverCallback(db, "quicksub:usdc-circle");

    expect(res.status).toBe(200);
    const history = db.getHistory();
    const subscriberUpsert = history.find((entry) => entry.sql.includes("INSERT INTO telegram_subscribers"));
    expect(subscriberUpsert?.binds.slice(0, 6)).toEqual(["123", "requester", 1, 1, 0, 0]);
    const subscriptionInsert = history.find((entry) => entry.sql.includes("INSERT INTO telegram_subscriptions"));
    expect(subscriptionInsert?.binds.slice(0, 6)).toEqual(["123", "usdc-circle", 1, 1, 0, 0]);
    expect(
      fetchSpy.mock.calls.map(([url, init]) => [
        new URL(String(url)).pathname.split("/").pop(),
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      [
        "sendMessage",
        {
          chat_id: "123",
          text: "Subscribed to DEWS + depeg for USDC.",
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "Manage USDC",
                  web_app: { url: "https://pharos.watch/pharoswatchbot/app/?startapp=coin_usdc-circle" },
                },
              ],
            ],
          },
        },
      ],
      [
        "answerCallbackQuery",
        {
          callback_query_id: "cb1",
          text: "Subscribed to DEWS + depeg for USDC.",
          show_alert: false,
        },
      ],
    ]);
  });

  it("rejects channel-originated mutating callbacks before callback handlers run", async () => {
    const db = makeTelegramWebhookDb();

    const res = await deliverCallback(db, "quicksub:usdc-circle", { chatId: -100123, chatType: "channel" });

    expect(res.status).toBe(200);
    const answerBody = fixtureTelegramApiCallBody<{ text?: string }>(fetchSpy, "answerCallbackQuery", { last: false });
    expect(answerBody.text).toBe("Channel-originated actions are not supported.");
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT INTO telegram_subscriptions"))).toBe(false);
  });

  it("bulk:ua removes every follow and bulk:no changes nothing", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews) VALUES ('123', 'usdc-circle', 1)");
    const expiry = (Math.floor(Date.now() / 1000) + 600).toString(36);
    await deliverCallback(db, "bulk:no", { updateId: 9950 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions").get()).toEqual({ count: 1 });
    await deliverCallback(db, `bulk:ua:${expiry}`, { updateId: 9951 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions").get()).toEqual({ count: 0 });
  });
});

const LIFECYCLE_MIGRATION_FALLBACKS = [
  { match: "INSERT INTO telegram_subscriptions", rows: [] },
  { match: "INSERT INTO telegram_preset_subscriptions", rows: [] },
  { match: "DELETE FROM telegram_chat_delivery_diagnostics", rows: [] },
  { match: "DELETE FROM telegram_subscriptions", rows: [] },
  { match: "DELETE FROM telegram_preset_subscriptions", rows: [] },
  { match: "DELETE FROM telegram_subscribers", rows: [] },
  { match: "UPDATE OR IGNORE telegram_deliveries", rows: [] },
  { match: "DELETE FROM telegram_deliveries", rows: [] },
  { match: "DELETE FROM telegram_jobs", rows: [] },
  { match: "UPDATE telegram_jobs SET payload_json", rows: [] },
  { match: "SET cursor = COALESCE", rows: [] },
  { match: "UPDATE telegram_change_log", rows: [] },
  { match: "INSERT INTO telegram_rollup_state", rows: [] },
  { match: "DELETE FROM telegram_rollup_state", rows: [] },
];

const makeLifecycleDb = (
  tables: Parameters<typeof makeTelegramWebhookDb>[0] = [],
  options: Parameters<typeof makeTelegramWebhookDb>[1] = {},
) => makeTelegramWebhookDb(tables, {
  ...options,
  fallbackTables: [...(options.fallbackTables ?? []), ...LIFECYCLE_MIGRATION_FALLBACKS],
}, "lifecycle");

describe("handleTelegramWebhook", () => {
  beforeEach(resetTelegramWebhookTest);
  it("returns 200 for invalid secret", async () => {
    const db = makeLifecycleDb([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await handleTelegramWebhook(
      db,
      makeWebhookRequest(123, "/start", "wrong-secret"),
      "test-secret",
      "bot-token",
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const record = JSON.parse(String(warn.mock.calls[0]?.[0] ?? "{}")) as {
      action?: string;
      signal?: string;
      invalidSecretWindowCount?: number;
    };
    expect(record.action).toBe("auth-invalid-secret");
    expect(record.signal).toBe("invalid_secret");
    expect(record.invalidSecretWindowCount).toBe(1);
    warn.mockRestore();
  });

  it("returns 200 for missing secret without logging timing-safe compare misconfiguration", async () => {
    const db = makeLifecycleDb([]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = makeJsonRequest("https://x/api/telegram-webhook", { message: { chat: { id: 123 }, text: "/start" } }, {
      headers: {},
    });

    const res = await deliverUpdate(db, request);

    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalledWith(
      "[auth] timingSafeCompare called with empty string — possible misconfiguration",
    );
    expect(warn).not.toHaveBeenCalledWith(
      "[telegram-webhook] auth validation failed — returning 200 to prevent retry storm",
    );
  });

  it("rate-limits a loud warning when the bot token is missing while acknowledging updates", async () => {
    const db = makeLifecycleDb([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await handleTelegramWebhook(
      db,
      makeWebhookRequest(123, "/start"),
      "test-secret",
    );
    const second = await handleTelegramWebhook(
      db,
      makeWebhookRequest(123, "/help"),
      "test-secret",
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    const missingTokenWarnings = warn.mock.calls
      .map(([record]) => JSON.parse(String(record)) as { action?: string })
      .filter((record) => record.action === "webhook-missing-bot-token");
    expect(missingTokenWarnings).toHaveLength(1);
    warn.mockRestore();
  });

  it("acknowledges malformed authenticated update bodies without creating an effect fence", async () => {
    const db = makeLifecycleDb([]);
    const request = new Request("https://x/api/telegram-webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "test-secret",
      },
      body: "{",
    });

    const response = await deliverUpdate(db, request);

    expect(response.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.getHistory()).toHaveLength(0);
  });

  it.each([undefined, null, "42", 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "discards authenticated commands and callbacks with invalid update_id %s before any effects",
    async (updateId) => {
      const db = makeLifecycleDb();
      const message = { chat: { id: 123, type: "private" }, text: "/pause" };
      for (const payload of [{ message }, { callback_query: { id: "cb", data: "forget:yes", message } }]) {
        const request = makeJsonRequest("https://x/api/telegram-webhook", { ...payload, update_id: updateId }, {
          headers: { "X-Telegram-Bot-Api-Secret-Token": "test-secret" },
        });
        expect((await deliverUpdate(db, request)).status).toBe(200);
      }
      expect(db.getHistory()).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("ignores ordinary private non-command DMs with zero D1 calls and zero replies", async () => {
    const db = makeLifecycleDb([]);
    const prepare = vi.spyOn(db, "prepare");
    const res = await deliverMessage(db, 123, "hello there", { updateId: 501 });
    expect(res.status).toBe(200);
    expect(prepare).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("accepts the previous webhook secret during the overlap window", async () => {
    const db = makeLifecycleDb();
    const res = await handleTelegramWebhook(
      db,
      makeWebhookRequest(123, "/start", "old-secret"),
      "test-secret",
      "bot-token",
      "old-secret",
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentMessageBody().text).toBeTruthy();
  });

  it.each(["processed", "processing"])("acknowledges only completed duplicate updates (%s)", async status => {
    const db = makeLifecycleDb([
      { match: "INSERT INTO telegram_processed_updates", rows: [], runMeta: { changes: 0 } },
      { match: "SELECT status, received_at FROM telegram_processed_updates", rows: [],
        first: { status, received_at: Math.floor(Date.now() / 1000) } },
    ]);
    const res = await deliverMessage(db, 123, "/help", { updateId: 502 });
    expect(res.status).toBe(status === "processed" ? 200 : 503);
    if (status === "processing") expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.getHistory().some(entry => entry.sql.includes("FROM telegram_pending_disambiguation"))).toBe(false);
  });

  it("releases the claim when the processed marker fails so Telegram's retry is processed", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      sqlite.exec(`CREATE TRIGGER fail_terminal_marker
        BEFORE UPDATE OF status ON telegram_processed_updates
        WHEN NEW.status = 'processed'
        BEGIN SELECT RAISE(ABORT, 'processed marker unavailable'); END`);
      const first = await deliverMessage(db, 123, "/help", { updateId: 5_500 });
      expect(first.status).toBe(500);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_processed_updates").get()).toEqual({ count: 0 });

      sqlite.exec("DROP TRIGGER fail_terminal_marker");
      const retry = await deliverMessage(db, 123, "/help", { updateId: 5_500 });
      expect(retry.status).toBe(200);
      // The accepted trade-off: the reply may repeat once on redelivery.
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(sqlite.prepare("SELECT status FROM telegram_processed_updates WHERE update_id = 5500").get())
        .toEqual({ status: "processed" });

      const duplicate = await deliverMessage(db, 123, "/help", { updateId: 5_500 });
      expect(duplicate.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      sqlite.close();
      errorSpy.mockRestore();
    }
  });

  it("processes a my_chat_member update left stuck in effect-fence 'planned' state", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      sqlite.prepare(`INSERT INTO telegram_processed_updates
        (update_id, received_at, update_type, chat_id, status, effect_state, claim_owner, claim_generation, intent_kind)
        VALUES (5600, ?, 'my_chat_member', '123', 'processing', 'planned', 'old-owner', 1, 'member:lifecycle')`)
        .run(Math.floor(Date.now() / 1000) - 3_600);

      const res = await deliverMessage(db, 123, "/help", { updateId: 5_600 });

      expect(res.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare("SELECT status, update_type FROM telegram_processed_updates WHERE update_id = 5600").get())
        .toEqual({ status: "processed", update_type: "message" });
    } finally {
      sqlite.close();
    }
  });

  it.each([false, true])("cleans up only the failed welcome's owner (replaced: %s)", async (replaced) => {
    const { sqlite, db } = createLatestSchemaSqlite();
    fetchSpy.mockImplementationOnce(async () => {
      if (replaced) sqlite.exec("UPDATE cache SET value = 'pending:replacement'");
      return new Response("blocked", { status: 403 });
    });
    try {
      expect((await deliverUpdate(db, makeMyChatMemberRequest())).status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare("SELECT value FROM cache").all()).toEqual(replaced ? [{ value: "pending:replacement" }] : []);
    } finally { sqlite.close(); }
  });

  it.each(["empty", "sent", "expired", "INSERT INTO cache", "UPDATE cache SET updated_at", "UPDATE cache SET value"])("welcome claim: %s", async (mode) => {
    vi.useFakeTimers();
    let threw = false, reads = 0;
    const fault = mode.includes("cache"), readCache = cache.getCache;
    const { sqlite, db } = createLatestSchemaSqlite({ rowsWritten: (sql, changes) => {
      if (fault && !threw && sql.includes(mode)) { threw = true; throw new Error("Network connection lost"); }
      if (sql.includes("INSERT INTO cache") && changes > 0) claimed();
      return changes;
    } });
    let claimed!: () => void;
    const acquired = new Promise<void>((resolve) => { claimed = resolve; });
    const read = vi.spyOn(cache, "getCache").mockImplementation(async (...args) => {
      const row = await readCache(...args);
      if (++reads === 2) await acquired; // Return the contender's stale read after the first acquisition.
      return row;
    });
    try {
      const payload = (await makeMyChatMemberRequest().json() as { my_chat_member: TelegramChatMemberUpdated }).my_chat_member;
      if (mode !== "empty") sqlite.prepare("INSERT INTO cache VALUES (?, '1', ?)")
        .run("telegram:group-welcome:-123", Math.floor(Date.now() / 1000) - (mode === "sent" ? 0 : TELEGRAM_GROUP_WELCOME_CACHE_TTL_SEC));
      const first = handleMyChatMember(db, "bot-token", payload);
      const deliveries = Promise.allSettled(fault || mode === "sent" ? [first] : [first, handleMyChatMember(db, "bot-token", payload)]);
      await vi.runAllTimersAsync();
      await deliveries;
      expect(fetchSpy).toHaveBeenCalledTimes(mode === "sent" ? 0 : 1);
      if (mode !== "sent") {
        const welcome = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
          reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> };
        };
        expect(welcome.reply_markup?.inline_keyboard?.[0]?.map((b) => b.callback_data))
          .toEqual(["setup:top25", "settings:home"]);
      }
      expect(threw).toBe(fault);
      expect(sqlite.prepare("SELECT value FROM cache").all()).toEqual([{ value: "1" }]);
    } finally {
      read.mockRestore(); sqlite.close(); vi.useRealTimers();
    }
  });

  it.each([1, 59])("crash redelivery: welcome starts %is after ingress", async (lag) => {
    vi.useFakeTimers();
    const { sqlite, db } = createLatestSchemaSqlite(), now = Math.floor(Date.now() / 1000);
    const deliver = () => deliverUpdate(db, makeMyChatMemberRequest({ updateId: 5610 }));
    try {
      sqlite.prepare("INSERT INTO telegram_processed_updates (update_id, received_at, status) VALUES (5610, ?, 'processing')")
        .run(now - TELEGRAM_PROCESSING_STALE_SEC);
      sqlite.prepare("INSERT INTO cache VALUES ('telegram:group-welcome:-123', 'pending:crashed', ?)")
        .run(now - TELEGRAM_PROCESSING_STALE_SEC + lag);
      const busy = await deliver();
      expect([busy.status, busy.headers.get("Retry-After")]).toEqual([503, String(lag)]);
      expect(sqlite.prepare("SELECT status FROM telegram_processed_updates").all()).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(lag * 1000);
      expect((await deliver()).status).toBe(200);
      expect((await deliver()).status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sqlite.prepare("SELECT status FROM telegram_processed_updates").all()).toEqual([{ status: "processed" }]);
    } finally { sqlite.close(); vi.useRealTimers(); }
  });

  it.each([
    ["1", 100, "pending:new", 200, true], ["pending:old", 200, "1", 100, false],
    ["pending:old", 90000, "1", 100, true], ["1", 100, "pending:new", 90000, false],
  ] as const)("merge welcome deadlines: %s/%i, %s/%i", async (old, oldAt, next, nextAt, oldWins) => {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      sqlite.prepare("INSERT INTO cache VALUES ('telegram:group-welcome:-123', ?, ?), ('telegram:group-welcome:-100123', ?, ?)")
        .run(old, oldAt, next, nextAt);
      expect((await deliverUpdate(db, makeChatMigrationRequest({ chatId: -123, migrateToChatId: -100123 }))).status).toBe(200);
      expect(sqlite.prepare("SELECT value, updated_at FROM cache").all())
        .toEqual([{ value: oldWins ? old : next, updated_at: oldWins ? oldAt : nextAt }]);
    } finally { sqlite.close(); }
  });

  it("returns ok when a my_chat_member welcome cache read fails", async () => {
    const db = makeLifecycleDb([
      {
        match: "FROM cache WHERE key = ?",
        rows: [],
        throwError: new Error("cache unavailable"),
      },
    ]);

    const res = await deliverUpdate(db, makeMyChatMemberRequest({ from: { id: 999, first_name: "Alice <Ops>" } }));

    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.getHistory().some((entry) => entry.sql.includes("FROM cache WHERE key = ?"))).toBe(true);
  });

  it.each([
    { chatId: 123, chatType: "private" as const },
    { oldStatus: "member", newStatus: "administrator" },
  ])("ignores member updates outside bot-added group transitions: %j", async patch => {
    const db = makeLifecycleDb([]);
    await deliverUpdate(db, makeMyChatMemberRequest(patch));
    expect(fetchSpy).not.toHaveBeenCalled();
    expectOnlyUpdateFence(db);
  });

  it.each([
    [-123, "group", "member"], [-100123, "channel", "administrator"],
  ] as const)("cleans subscriber and lifecycle caches when removed from %s (%s)", async (chatId, chatType, oldStatus) => {
    const db = makeLifecycleDb();
    const res = await deliverUpdate(db, makeMyChatMemberRequest({ chatId, chatType, oldStatus, newStatus: "left" }));
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    const history = db.getHistory();
    expect(history.some(entry => entry.sql.includes("DELETE FROM telegram_subscribers") && entry.binds.includes(String(chatId)))).toBe(true);
    for (const key of [`telegram:group-welcome:${chatId}`, `telegram:chat-admins:${chatId}`]) {
      expect(history.some(entry => entry.sql.includes("DELETE FROM cache WHERE key = ?") && entry.binds.includes(key))).toBe(true);
    }
  });

  it.each(["to", "from"] as const)("migrates stored chat state on migrate_%s_chat_id service messages", async direction => {
    const db = makeLifecycleDb([{ match: "INSERT INTO telegram_subscribers", rows: [] }]);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const res = await deliverUpdate(db, makeChatMigrationRequest(direction === "to"
      ? { chatId: -123, migrateToChatId: -100123, updateId: 700 }
      : { chatId: -100123, migrateFromChatId: -123, updateId: 701 }));
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    const history = db.getHistory();
    expect(history.find(entry => entry.sql.includes("INSERT INTO telegram_subscribers"))?.binds.slice(0, 2)).toEqual(["-100123", "-123"]);
    expect(history.some(entry => entry.sql.includes("INSERT INTO cache") &&
      entry.binds[0] === "telegram:group-welcome:-100123" && entry.binds[1] === "telegram:group-welcome:-123")).toBe(true);
    expect(history.some(entry => entry.sql.includes("DELETE FROM telegram_subscribers WHERE chat_id = ?") && entry.binds[0] === "-123")).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('"action":"chat-migration"'));
    expect(info).toHaveBeenCalledWith(expect.stringContaining('"message":"telegram chat id migrated"'));
    info.mockRestore();
  });

  it.each([
    ["a transient D1 failure", "D1 DB is overloaded. Requests queued for too long.", 500],
    ["a deterministic failure", "D1_ERROR: UNIQUE constraint failed: telegram_subscribers.chat_id", 200],
  ] as const)("handles %s during chat migration", async (_label, message, status) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeLifecycleDb([
      {
        match: "INSERT INTO telegram_subscribers",
        rows: [],
        throwError: new Error(message),
      },
    ]);

    const response = await deliverUpdate(db, makeChatMigrationRequest({ chatId: -123, migrateToChatId: -100123, updateId: 504 }));

    expect(response.status).toBe(status);
    const history = db.getHistory();
    const released = history.some((entry) =>
      entry.sql.includes("DELETE FROM telegram_processed_updates") && entry.binds.includes(504));
    const marked = history.find((entry) => entry.sql.includes("status = 'processed'"));
    // Transient: release so Telegram redelivers. Deterministic: ack with an error class
    // instead of failing forever and holding back later updates.
    expect(released).toBe(status === 500);
    expect(marked?.binds.includes("chat-migration") ?? false).toBe(status === 200);
    const record = JSON.parse(String(error.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(record).toMatchObject({ action: "chat-migration" });
    error.mockRestore();
  });

  it("processes older out-of-order update ids without using the old high-watermark cache", async () => {
    const db = makeLifecycleDb([
      {
        match: "INSERT INTO telegram_processed_updates",
        rows: [],
        runMeta: { changes: 1 },
      },
      {
        match: "UPDATE telegram_processed_updates",
        rows: [],
        runMeta: { changes: 1 },
      },
    ]);

    const res = await deliverMessage(db, 123, "/help", { updateId: 100 });

    expect(res.status).toBe(200);
    expect(sentMessageBody().text).toBeTruthy();
    expect(db.getHistory().some((entry) => entry.binds.includes("telegram:last-update-id"))).toBe(false);
  });
});
