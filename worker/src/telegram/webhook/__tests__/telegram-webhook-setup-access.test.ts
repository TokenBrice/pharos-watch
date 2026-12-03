import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchSpy,
  handleTelegramWebhook,
  TELEGRAM_GROUP_ADMIN_GATING,
  makeWebhookRequest,
  makeCallbackRequest,
  sentMessageBody,
  latestSendMessageBody,
  inlineButtons,
  resetTelegramWebhookTest,
  makeTelegramWebhookDb,
  fixtureTelegramApiCallBody,
} from "./telegram-webhook.test-support.ts";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { TELEGRAM_LANDING_LINK_CATALOG } from "@shared/lib/telegram-landing-links";
import { TELEGRAM_SUBSCRIBABLE_STABLECOINS } from "../../store/subscription-eligibility";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());


describe("handleTelegramWebhook", () => {
  beforeEach(resetTelegramWebhookTest);
  it.each([["sub_depeg_usdc-circle", false], ["sub_depeg_all", true]] as const)(
    "runs subscription deep link %s without pending state",
    async (payload, confirms) => {
      const { sqlite, db } = fixtures.open();
      const response = await handleTelegramWebhook(
        db, makeWebhookRequest(123, `/start ${payload}`, "test-secret", { updateId: 2 }), "test-secret", "bot-token",
      );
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
    const res = await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/help@PharosWatchBot", "test-secret", { chatType: "group" }),
      "test-secret",
      "bot-token",
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentMessageBody().text).toContain("Pharos Watch help");
    expect(sentMessageBody().text).toContain("/subscribe@PharosWatchBot");
  });

  it("rejects channel-originated mutating commands without changing subscriptions", async () => {
    const db = makeTelegramWebhookDb([]);
    const res = await handleTelegramWebhook(
      db,
      makeWebhookRequest(-100123, "/subscribe dews USDC", "test-secret", {
        chatType: "channel",
        fromId: 222,
      }),
      "test-secret",
      "bot-token",
    );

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

    const coverageRes = await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/coverage@PharosWatchBot USDC", "test-secret", { chatType: "group", fromId: 222 }),
      "test-secret",
      "bot-token",
    );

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
    const res = await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/help@pharoswatch", "test-secret", { chatType: "supergroup" }),
      "test-secret",
      "bot-token",
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.getHistory()).toEqual([]);
  });

  it("handles /subscribe validation: no tickers", async () => {
    const db = makeTelegramWebhookDb([]);
    await handleTelegramWebhook(db, makeWebhookRequest(123, "/subscribe dews"), "test-secret", "bot-token");

    expect(sentMessageBody().text.toLowerCase()).toContain("ticker");
  });


  it("allows non-admin group users to view /list without an admin lookup", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM telegram_subscribers", rows: [], first: null },
      { match: "FROM telegram_subscriptions", rows: [] },
    ]);

    await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/list@PharosWatchBot", "test-secret", {
        chatType: "supergroup",
        fromId: 7,
      }),
      "test-secret",
      "bot-token",
    );

    expect(sentMessageBody().text).toContain("You don't follow any stablecoins yet.");
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("getChatMember"))).toBe(false);
    expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("getChatAdministrators"))).toBe(false);
  });

  it("allows non-admin group users to open the read-only group /settings view", async () => {
    const db = makeTelegramWebhookDb([
      { match: "FROM telegram_subscribers", rows: [], first: null },
    ]);

    await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/settings@PharosWatchBot", "test-secret", {
        chatType: "supergroup",
        fromId: 7,
      }),
      "test-secret",
      "bot-token",
    );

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

    await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/unsubscribe@PharosWatchBot all", "test-secret", {
        chatType: "supergroup",
        includeFrom: false,
      }),
      "test-secret",
      "bot-token",
    );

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

    await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/pause@PharosWatchBot", "test-secret", {
        chatType: "supergroup",
        fromId: 7,
      }),
      "test-secret",
      "bot-token",
    );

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

    await handleTelegramWebhook(
      db,
      makeWebhookRequest(-123, "/unsubscribe@PharosWatchBot all", "test-secret", {
        chatType: "supergroup",
        fromId: 7,
      }),
      "test-secret",
      "bot-token",
    );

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

      await handleTelegramWebhook(
        db,
        makeWebhookRequest(-123, "/subscribe@PharosWatchBot dews USDC", "test-secret", {
          chatType: "supergroup",
          fromId: 7,
        }),
        "test-secret",
        "bot-token",
      );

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

    await handleTelegramWebhook(db, makeWebhookRequest(123, "/list"), "test-secret", "bot-token");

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

    await handleTelegramWebhook(db, makeWebhookRequest(123, "/list"), "test-secret", "bot-token");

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
      const response = await handleTelegramWebhook(
        db, makeWebhookRequest(123, `/start ${token}`, "test-secret", { updateId: 1 }), "test-secret", "bot-token",
      );
      expect(response.status).toBe(200);
      expect(latestSendMessageBody().text).not.toContain("Something went wrong");
    },
  );

  it("prompts on bare /subscribe with the one-tap choices and records outcome prompted", async () => {
    const { sqlite, db } = fixtures.open();
    await handleTelegramWebhook(db, makeWebhookRequest(123, "/subscribe", "test-secret", { updateId: 1 }), "test-secret", "bot-token");
    const body = latestSendMessageBody();
    expect(body.text).toContain("What do you want to follow?");
    expect(JSON.stringify(body.reply_markup)).toContain("setup:top25");
    expect(sqlite.prepare("SELECT outcome, failure_class FROM telegram_usage_daily WHERE event_type = 'subscribe'").all())
      .toEqual([{ outcome: "prompted", failure_class: "" }]);
  });

  it("defaults /subscribe <ticker> to DEWS and depeg", async () => {
    const { sqlite, db } = fixtures.open();
    await handleTelegramWebhook(db, makeWebhookRequest(123, "/subscribe USDC", "test-secret", { updateId: 1 }), "test-secret", "bot-token");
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
    await handleTelegramWebhook(db, makeWebhookRequest(123, "/start pw1_landing_setup", "test-secret", { updateId: 9601 }), "test-secret", "bot-token");
    const callback = callbackFromLatest("setup:top25");
    for (let i = 0; i < 2; i += 1) {
      await handleTelegramWebhook(db, makeCallbackRequest(callback, { updateId: 9602 }), "test-secret", "bot-token");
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
    expect((await handleTelegramWebhook(db, request, "test-secret", "bot-token")).status).toBe(200);
    expect(sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '123'").get())
      .toEqual({ first_follow_at: now });
  });
  it("records a first global follow on the stateless bulk confirmation, not the prompt or a replay", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    await handleTelegramWebhook(db, makeWebhookRequest(123, "/subscribe dews all", "test-secret", { updateId: 9801 }), "test-secret", "bot-token");
    expect((sqlite.prepare("SELECT first_follow_at FROM telegram_subscribers WHERE chat_id = '123'").get() as
      { first_follow_at: number | null } | undefined)?.first_follow_at ?? null).toBeNull();
    const callback = callbackFromLatest("bulk:sa:");
    await handleTelegramWebhook(db, makeCallbackRequest(callback, { updateId: 9802 }), "test-secret", "bot-token");
    await handleTelegramWebhook(db, makeCallbackRequest(callback, { updateId: 9802 }), "test-secret", "bot-token");
    expect(sqlite.prepare("SELECT first_follow_at, global_alert_dews FROM telegram_subscribers WHERE chat_id = '123'").get())
      .toEqual({ first_follow_at: now, global_alert_dews: 1 });
  });

  it("applies an 11-coin /subscribe at once without a confirmation", async () => {
    const { sqlite, db } = fixtures.open();
    const coins = TELEGRAM_SUBSCRIBABLE_STABLECOINS.slice(0, 11).map((coin) => coin.id).join(" ");
    await handleTelegramWebhook(db, makeWebhookRequest(123, `/subscribe dews ${coins}`, "test-secret", { updateId: 9803 }), "test-secret", "bot-token");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions WHERE chat_id = '123'").get()).toEqual({ count: 11 });
  });

  it("keeps every stateless keyboard producer within the 64-byte callback limit", async () => {
    const { db } = fixtures.open();
    const commands = ["/start", "/subscribe dews USDC", "/subscribe depeg USDF", "/unsubscribe USDF", "/status USDF", "/subscribe dews,depeg,safety all", "/unsubscribe all", "/forget"];
    for (const [index, text] of commands.entries()) {
      await handleTelegramWebhook(db, makeWebhookRequest(123, text, "test-secret", { updateId: 9900 + index }), "test-secret", "bot-token");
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

    const res = await handleTelegramWebhook(db, makeCallbackRequest("status:usdc-circle"), "test-secret", "bot-token");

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

    const res = await handleTelegramWebhook(
      db,
      makeCallbackRequest("quicksub:usdc-circle"),
      "test-secret",
      "bot-token",
    );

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

    const res = await handleTelegramWebhook(
      db,
      makeCallbackRequest("quicksub:usdc-circle", { chatId: -100123, chatType: "channel" }),
      "test-secret",
      "bot-token",
    );

    expect(res.status).toBe(200);
    const answerBody = fixtureTelegramApiCallBody<{ text?: string }>(fetchSpy, "answerCallbackQuery", { last: false });
    expect(answerBody.text).toBe("Channel-originated actions are not supported.");
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT INTO telegram_subscriptions"))).toBe(false);
  });

  it("bulk:ua removes every follow and bulk:no changes nothing", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews) VALUES ('123', 'usdc-circle', 1)");
    const expiry = (Math.floor(Date.now() / 1000) + 600).toString(36);
    await handleTelegramWebhook(db, makeCallbackRequest("bulk:no", { updateId: 9950 }), "test-secret", "bot-token");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions").get()).toEqual({ count: 1 });
    await handleTelegramWebhook(db, makeCallbackRequest(`bulk:ua:${expiry}`, { updateId: 9951 }), "test-secret", "bot-token");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_subscriptions").get()).toEqual({ count: 0 });
  });
});
