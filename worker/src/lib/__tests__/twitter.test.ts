import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTweetText, postDigestTweet, TwitterPostError } from "../twitter";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import type { DatabaseSync } from "node:sqlite";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  reconcileAbandonedTwitterClaims,
  deliverTwitterDigestWithLedger,
  readTwitterDigestDeliveryStatus,
  type TwitterDigestDeliveryRecord,
} from "../twitter-digest-ledger";

const creds = {
  apiKey: "api-key",
  apiSecret: "api-secret",
  accessToken: "access-token",
  accessTokenSecret: "access-secret",
};

describe("twitter helpers", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", {
      randomUUID: () => "12345678-1234-1234-1234-1234567890ab",
      subtle: {
        importKey: vi.fn(async () => "key"),
        sign: vi.fn(async () => Uint8Array.from([1, 2, 3]).buffer),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("builds tweet text with title stripping, subject-only cashtag, and truncation", () => {
    // Only declared digest subjects earn a `$` cashtag; undeclared tickers stay plain text.
    expect(buildTweetText("Daily Digest", "Daily Digest: USDT held while usdt volume rose and USDC followed.", null, null, { coins: ["USDT", "USDC"] })).toBe(
      "Daily Digest\n\n$USDT held while usdt volume rose and USDC followed.",
    );
    expect(buildTweetText("", "usdc traded above usdt today.", null, null, { coins: ["USDC"] })).toBe("$USDC traded above usdt today.");
    expect(buildTweetText("", "USDT held steady without metadata.")).toBe("USDT held steady without metadata.");

    const longWord = buildTweetText("", "x".repeat(400));
    expect(longWord).toHaveLength(270);
    expect(longWord.endsWith("…")).toBe(true);
  });

  it("skips prose-word and single-letter tickers unless metadata names them", () => {
    expect(buildTweetText("", "The U.S. dollar peg held while USDT drifted.", null, null, { coins: ["U", "USDT"] })).toBe(
      "The U.S. dollar peg held while $USDT drifted.",
    );
    expect(buildTweetText("", "money-market funds held cash-like.", null, null, { coins: ["CASH"] })).toBe(
      "money-market funds held cash-like.",
    );
    expect(buildTweetText("", "CASH led gains.", null, null, { coins: ["CASH"] })).toBe(
      "$CASH led gains.",
    );
  });

  it("keeps exactly one cashtag when the copy already tags a non-selected ticker", () => {
    const result = buildTweetText(
      "",
      "$USDT fell while USDC rose and USDT stabilized.",
      undefined,
      null,
      { leadSignalId: "liquidity:usdc", coins: ["USDC", "USDT"] },
    );

    expect(result).toBe("USDT fell while $USDC rose and USDT stabilized.");
    expect(result.match(/\$[A-Z]/g) ?? []).toHaveLength(1);
  });

  it("keeps a carried-forward map hook inside 270 chars and drops edition numbers", () => {
    const hook = "Map: 24 Apr";
    const result = buildTweetText(
      "Calm Drift",
      "USDT moved through a deliberately long digest sentence ".repeat(8),
      22,
      hook,
      { coins: ["USDT"] },
    );

    expect(result.length).toBeLessThanOrEqual(270);
    expect(result).not.toContain("#22");
    expect(result.endsWith(hook)).toBe(true);
    expect(result).toContain("$USDT");
    expect(result.match(/\$/g)).toHaveLength(1);
    expect(result.slice(0, -hook.length).trimEnd()).toMatch(/\w…$/u);
  });

  it("posts a digest tweet with an OAuth header", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    vi.spyOn(console, "log").mockImplementation(() => {});

    const response = new Response(JSON.stringify({ data: { id: "1" } }), { status: 201 });
    const fetchSpy = mockFetch([{ match: () => true, respond: () => response }]);

    await expect(postDigestTweet("Daily Digest", "Daily Digest: USDT outpaced USDC.", creds, null, null, null, { coins: ["USDT"] })).resolves.toMatchObject({
      tweetId: "1",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.twitter.com/2/tweets");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toContain('oauth_consumer_key="api-key"');
    expect((init?.headers as Record<string, string>).Authorization).toContain(
      'oauth_nonce="123456781234123412341234567890ab"',
    );
    expect((init?.headers as Record<string, string>).Authorization).toContain('oauth_signature="AQID"');
    expect((init?.headers as Record<string, string>).Authorization).toContain('oauth_timestamp="1700000000"');
    expect(JSON.parse(String(init?.body))).toEqual({
      text: "Daily Digest\n\n$USDT outpaced USDC.",
    });
    expect(response.bodyUsed).toBe(true);
  });

  it("uploads and attaches the daily Safety Score map", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("pharos.watch/safety-scores/map.png")) {
        return new Response(image, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (url === "https://upload.twitter.com/1.1/media/upload.json") {
        expect(init?.body).toBeInstanceOf(FormData);
        expect((init?.headers as Record<string, string>).Authorization).toContain('oauth_consumer_key="api-key"');
        return new Response(JSON.stringify({ media_id_string: "1234567890123456789" }), { status: 200 });
      }
      const payload = JSON.parse(String(init?.body));
      expect(payload.media).toEqual({ media_ids: ["1234567890123456789"] });
      expect(payload.text).toContain("Map: 21 Aug");
      return new Response(JSON.stringify({ data: { id: "1" } }), { status: 201 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    await expect(postDigestTweet(
      "Daily Digest",
      "USDT held steady.",
      creds,
      42,
      "https://pharos.watch/safety-scores/map.png?date=2026-08-21",
      "Map: 21 Aug",
    )).resolves.toEqual({ tweetId: "1", mediaAttached: true });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
  it("rejects streamed image overflow and never attempts a tweet from partial bytes", async () => {
    const fetchSpy = vi.fn(async () => new Response(new Uint8Array(5 * 1024 * 1024 + 1), {
      headers: { "Content-Type": "image/png", "Content-Length": "1" },
    }));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(postDigestTweet("Daily Digest", "USDT steady", creds, null,
      "https://pharos.watch/safety-scores/map.png", "See the map.",
    )).rejects.toMatchObject({
      name: "TwitterPostError", twitterDeliveryFailureKind: "definitive_failure",
      message: expect.stringContaining("Response body exceeded 5242880 bytes"),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });


  it("retries the map upload once, then aborts the tweet instead of degrading to text-only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("pharos.watch/safety-scores/map.png")) {
        return new Response("missing", { status: 404 });
      }
      throw new Error("tweet endpoint must not be reached when the map upload fails");
    });
    vi.stubGlobal("fetch", fetchSpy);

    await expect(postDigestTweet(
      "Daily Digest",
      "USDT held steady.",
      creds,
      null,
      "https://pharos.watch/safety-scores/map.png?date=2026-08-21",
      "See the map.",
    )).rejects.toThrow("HTTP 404");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("throws when the Twitter API responds with an error", async () => {
    const response = new Response("denied", { status: 403 });
    mockFetch([{ match: () => true, respond: () => response }]);

    await expect(postDigestTweet("", "USDT stumbled against USDC.", creds)).rejects.toThrow("Twitter API 403: denied");
    expect(response.bodyUsed).toBe(true);
  });

  it("classifies a clear 4xx rejection as definitively retryable", async () => {
    mockFetch([{ match: () => true, respond: () => new Response('{"detail":"denied"}', { status: 403 }) }]);

    const error = await postDigestTweet("", "USDT stumbled.", creds).catch((caught) => caught);
    expect(error).toBeInstanceOf(TwitterPostError);
    expect(error).toMatchObject({ twitterDeliveryFailureKind: "definitive_failure", statusCode: 403 });
  });

  it("classifies network and ambiguous 5xx failures as execution unknown", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("connection reset");
    }));
    const networkError = await postDigestTweet("", "USDT stumbled.", creds).catch((caught) => caught);
    expect(networkError).toMatchObject({ twitterDeliveryFailureKind: "execution_unknown", statusCode: null });

    mockFetch([{ match: () => true, respond: () => new Response("upstream timeout", { status: 503 }) }]);
    const serverError = await postDigestTweet("", "USDT stumbled.", creds).catch((caught) => caught);
    expect(serverError).toMatchObject({ twitterDeliveryFailureKind: "execution_unknown", statusCode: 503 });
  });
});

const KEY = "daily-digest:twitter-sent:2026-08-22";
const NOW_SEC = 1_787_360_000;
const fixtures = createLatestSchemaFixtureTracker();

function loadRecord(sqlite: DatabaseSync): TwitterDigestDeliveryRecord {
  const row = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(KEY) as { value: string };
  return JSON.parse(row.value) as TwitterDigestDeliveryRecord;
}

/**
 * D1 can commit a fenced UPDATE and then lose its acknowledgement. The overload
 * retry replays the statement, whose WHERE now compares the pre-write value and
 * matches zero rows.
 */
function makeCommitThenTimeoutDb(db: D1Database): D1Database {
  let ambiguousWrites = 0;
  return {
    prepare: (query: string) => {
      const statement = db.prepare(query);
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            run: async () => {
              const result = await bound.run();
              if (ambiguousWrites === 0 && query.startsWith("UPDATE cache SET value = ?")) {
                ambiguousWrites += 1;
                throw new Error("D1 DB storage operation exceeded timeout");
              }
              return result;
            },
            first: () => bound.first(),
            all: () => bound.all(),
          };
        },
      };
    },
  } as unknown as D1Database;
}

describe("Twitter digest delivery ledger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    fixtures.closeAll();
  });

  it("retains execution_unknown after a throw-after-send error and never reposts automatically", async () => {
    const { sqlite, db } = fixtures.open();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const post = vi.fn(async () => {
      throw new Error("connection closed after request transmission");
    });

    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC, post)).rejects.toThrow(
      "connection closed after request transmission",
    );
    expect(loadRecord(sqlite)).toMatchObject({ state: "execution_unknown", attempts: 1 });

    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC + 300, post)).resolves.toEqual({
      status: "skipped",
      reason: "execution-unknown",
    });
    expect(post).toHaveBeenCalledTimes(1);
    const executionUnknownLog = errorSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { level?: string; event?: string })
      .find((line) => line.event === "twitter_digest_execution_unknown");
    expect(executionUnknownLog).toMatchObject({ level: "error" });
  });

  it("logs an error when a stale sending claim is reconciled as execution_unknown", async () => {
    const { sqlite, db } = fixtures.open();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sqlite
      .prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(
        KEY,
        JSON.stringify({
          schemaVersion: 1,
          state: "sending",
          editionNumber: 17,
          attempts: 1,
          createdAt: NOW_SEC - 200,
          updatedAt: NOW_SEC - 121,
          sendingAt: NOW_SEC - 121,
        }),
        NOW_SEC - 121,
      );

    await reconcileAbandonedTwitterClaims(db, NOW_SEC - 2);
    expect(loadRecord(sqlite)).toMatchObject({ state: "sending" });
    await reconcileAbandonedTwitterClaims(db, NOW_SEC);
    expect(loadRecord(sqlite)).toMatchObject({ state: "execution_unknown", lastError: "delivery_owner_lost" });
    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC, vi.fn())).resolves.toEqual({
      status: "skipped",
      reason: "execution-unknown",
    });
    const staleLog = errorSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { level?: string; event?: string; metadata?: Record<string, unknown> })
      .find((line) => line.event === "twitter_digest_execution_unknown");
    expect(staleLog).toMatchObject({
      level: "error",
      metadata: { error: "delivery_owner_lost" },
    });
  });

  it("allows bounded retries after definitive rejection", async () => {
    const { sqlite, db } = fixtures.open();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rejection = Object.assign(new Error("Twitter API 403: denied"), {
      twitterDeliveryFailureKind: "definitive_failure",
    });
    const post = vi.fn(async () => {
      throw rejection;
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC + attempt, post)).rejects.toThrow("denied");
    }
    expect(loadRecord(sqlite)).toMatchObject({ state: "failed", attempts: 3 });

    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC + 3, post)).resolves.toEqual({
      status: "skipped",
      reason: "attempt-limit",
    });
    expect(post).toHaveBeenCalledTimes(3);
    const attemptsExhaustedLog = errorSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { level?: string; event?: string; metadata?: Record<string, unknown> })
      .find((line) => line.event === "twitter_digest_attempts_exhausted");
    expect(attemptsExhaustedLog).toMatchObject({
      level: "error",
      metadata: { attempts: 3, maxAttempts: 3 },
    });
  });

  it("records sent state and the returned tweet id", async () => {
    const { sqlite, db } = fixtures.open();
    const post = vi.fn(async () => ({
      tweetId: "1900000000000000001",
      mediaAttached: true,
    }));

    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC, post)).resolves.toMatchObject({
      status: "sent",
      post: { tweetId: "1900000000000000001" },
    });
    expect(loadRecord(sqlite)).toMatchObject({
      state: "sent",
      attempts: 1,
      tweetId: "1900000000000000001",
    });
  });

  it("treats a committed claim whose acknowledgement was lost as claimed, not lost", async () => {
    const { sqlite, db } = fixtures.open();
    const post = vi.fn(async () => ({ tweetId: "1900000000000000002", mediaAttached: false }));

    await expect(deliverTwitterDigestWithLedger(makeCommitThenTimeoutDb(db), KEY, 17, NOW_SEC, post))
      .resolves.toMatchObject({ status: "sent", post: { tweetId: "1900000000000000002" } });
    expect(post).toHaveBeenCalledTimes(1);
    expect(loadRecord(sqlite)).toMatchObject({ state: "sent", attempts: 1 });
  });

  it.each([
    ["a partial repair record", '{"state":"failed","attempts":1}'],
    ["a foreign schema record", '{"schemaVersion":2,"state":"execution_unknown","attempts":1,"createdAt":1,"updatedAt":1}'],
  ])("does not publish %s as already sent", async (_label, value) => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(KEY, value, NOW_SEC);
    const post = vi.fn();

    await expect(readTwitterDigestDeliveryStatus(db, KEY)).resolves.toBe("skipped: execution-unknown");
    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC, post)).resolves.toEqual({
      status: "skipped",
      reason: "execution-unknown",
    });
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps the known legacy delivery marker duplicate-safe", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(KEY, JSON.stringify({ sentAt: 1, editionNumber: 17 }), NOW_SEC);
    const post = vi.fn();

    await expect(readTwitterDigestDeliveryStatus(db, KEY)).resolves.toBe("skipped: already-sent");
    await expect(deliverTwitterDigestWithLedger(db, KEY, 17, NOW_SEC, post))
      .resolves.toEqual({ status: "skipped", reason: "already-sent" });
    expect(post).not.toHaveBeenCalled();
  });
});
