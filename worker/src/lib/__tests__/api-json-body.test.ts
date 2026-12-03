import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  parseOptionalRequestJsonObject,
  parseRequestJsonWithSchema,
} from "../api-json-body";
import {
  createCacheHandler,
  encodeResponseReadyCacheValue,
  getResponseReadyCacheKey,
  getCacheJsonParseFailureCountersForTests,
  readCachedJson,
  resetCacheJsonParseFailureCountersForTests,
  safeJsonParse,
} from "../api-cache-read";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { conditionalGetResponse } from "../api-response";
import {
  handleStablecoinHistoryRequest,
  parseStablecoinHistoryQuery,
} from "../api-history";

describe("parseOptionalRequestJsonObject", () => {
  it("returns an empty object when no request is provided", async () => {
    await expect(parseOptionalRequestJsonObject()).resolves.toEqual({});
  });

  it("returns an empty object for empty post bodies", async () => {
    const request = new Request("https://api.pharos.watch/api/admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "",
    });

    await expect(parseOptionalRequestJsonObject(request)).resolves.toEqual({});
  });

  it("returns the parsed object for valid JSON objects", async () => {
    const request = new Request("https://api.pharos.watch/api/admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true, limit: 10 }),
    });

    await expect(parseOptionalRequestJsonObject(request)).resolves.toEqual({ dryRun: true, limit: 10 });
  });

  it("returns 400 for malformed json", async () => {
    const request = new Request("https://api.pharos.watch/api/admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });

    const response = await parseOptionalRequestJsonObject(request);
    expect(response).toBeInstanceOf(Response);
    await expect((response as Response).json()).resolves.toEqual({ error: "Invalid JSON body" });
  });

  it("returns 400 for non-object json", async () => {
    const request = new Request("https://api.pharos.watch/api/admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(["not-an-object"]),
    });

    const response = await parseOptionalRequestJsonObject(request);
    expect(response).toBeInstanceOf(Response);
    await expect((response as Response).json()).resolves.toEqual({ error: "Invalid JSON body" });
  });
});

describe("parseRequestJsonWithSchema", () => {
  const schema = z.object({ ok: z.boolean() });

  it("returns parsed schema data for valid JSON", async () => {
    const request = new Request("https://api.pharos.watch/api/test", {
      method: "POST",
      body: JSON.stringify({ ok: true }),
    });

    await expect(parseRequestJsonWithSchema(request, schema)).resolves.toEqual({ ok: true });
  });

  it("returns configured schema errors", async () => {
    const request = new Request("https://api.pharos.watch/api/test", {
      method: "POST",
      body: JSON.stringify({ ok: "yes" }),
    });

    const response = await parseRequestJsonWithSchema(request, schema, {
      formatSchemaError: () => "Custom schema error",
      responseOptions: { noStore: true },
    });
    expect(response).toBeInstanceOf(Response);
    if (response instanceof Response) {
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({ error: "Custom schema error" });
    }
  });

  it("returns invalid JSON errors before schema validation", async () => {
    const request = new Request("https://api.pharos.watch/api/test", {
      method: "POST",
      body: "{",
    });

    const response = await parseRequestJsonWithSchema(request, schema);
    expect(response).toBeInstanceOf(Response);
    if (response instanceof Response) {
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" });
    }
  });
});

describe("response-ready publication validators", () => {
  afterEach(() => vi.restoreAllMocks());
  it("keeps a producer digest across assessments and changes it for same-clock replacement", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const handler = createCacheHandler("test", "test", "public, max-age=60", 60, {
      responseReadyCache: "json-object", responseReadySchemaId: "test:v1",
    });
    const makeDb = (value: number) => mockD1([{ match: "cache", rows: [
      { key: "test", value: "{malformed", updated_at: now },
      { key: getResponseReadyCacheKey("test"), updated_at: now,
        value: encodeResponseReadyCacheValue(JSON.stringify({ value }), "test:v1") },
    ] }]);
    const db = makeDb(1);
    const first = await handler(db);
    const etag = first.headers.get("ETag")!;
    expect(etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
    clock.mockReturnValue((now + 2) * 1000);
    const repeat = await handler(db);
    expect(repeat.headers.get("ETag")).toBe(etag);
    expect(conditionalGetResponse(new Request("https://site-api.pharos.watch/api/test", {
      headers: { "If-None-Match": etag },
    }), repeat).status).toBe(304);
    const changed = await handler(makeDb(2));
    expect(changed.headers.get("ETag")).not.toBe(etag);
    clock.mockReturnValue((now + 480) * 1000);
    const expired = await handler(db);
    expect(expired.headers.get("Cache-Control")).toBe("no-store");
    expect(expired.headers.get("ETag")).toBeNull();
  });
});

describe("readCachedJson", () => {
  beforeEach(() => {
    resetCacheJsonParseFailureCountersForTests();
    vi.restoreAllMocks();
  });

  it("returns missing when the cache row is absent", () => {
    expect(readCachedJson("status", "stablecoins", null)).toEqual({ status: "missing" });
  });

  it("returns parsed data for valid cached json", () => {
    expect(readCachedJson<{ ok: boolean }>("status", "stablecoins", {
      value: JSON.stringify({ ok: true }),
    })).toEqual({
      status: "ok",
      data: { ok: true },
    });
  });

  it("returns malformed when the cached json is invalid", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = readCachedJson("status", "stablecoins", { value: "{bad-json" });
    expect(result.status).toBe("malformed");
    if (result.status === "malformed") {
      expect(result.message).toMatch(/Unexpected|JSON|Expected/i);
    }
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[cache] Failed to parse persisted JSON (status:stablecoins); count=1:"),
    );
    expect(getCacheJsonParseFailureCountersForTests()["status:stablecoins"]?.count).toBe(1);
  });

  it("logs and counts safe JSON parse fallback failures", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(safeJsonParse("{bad-json", { fallback: true }, "daily-digest:input")).toEqual({ fallback: true });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[cache] Failed to parse persisted JSON (daily-digest:input); count=1:"),
    );
    expect(getCacheJsonParseFailureCountersForTests()["daily-digest:input"]?.count).toBe(1);
  });
});

describe("parseStablecoinHistoryQuery", () => {
  it("returns 400 with stable message when stablecoin is missing", async () => {
    const result = parseStablecoinHistoryQuery(
      new URL("https://x/api/supply-history"),
      { defaultDays: 365, minDays: 1, maxDays: 1825 },
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Missing ?stablecoin= parameter" });
  });

  it("returns 404 with stable message when stablecoin ID is unknown", async () => {
    const result = parseStablecoinHistoryQuery(
      new URL("https://x/api/supply-history?stablecoin=DROP TABLE"),
      { defaultDays: 365, minDays: 1, maxDays: 1825 },
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Unknown stablecoin" });
  });

  it("applies endpoint-specific defaults and keeps legacy clamp behavior unless reject mode is requested", () => {
    const bounded = parseStablecoinHistoryQuery(
      new URL("https://x/api/supply-history?stablecoin=usdt-tether&days=9999"),
      { defaultDays: 365, minDays: 1, maxDays: 1825 },
    );
    if (bounded instanceof Response) {
      throw new Error("expected parsed query");
    }
    expect(bounded.days).toBe(1825);

    const withDefault = parseStablecoinHistoryQuery(
      new URL("https://x/api/yield-history?stablecoin=usdt-tether"),
      { defaultDays: 90, minDays: 1, maxDays: 365 },
    );
    if (withDefault instanceof Response) {
      throw new Error("expected parsed query");
    }
    expect(withDefault.days).toBe(90);
  });

  it("rejects out-of-range days when a public endpoint opts into reject mode", async () => {
    const result = parseStablecoinHistoryQuery(
      new URL("https://x/api/yield-history?stablecoin=usdt-tether&days=9999"),
      { defaultDays: 90, minDays: 1, maxDays: 365, rangePolicy: "reject" },
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid days: must be between 1 and 365" });
  });

  it("returns 400 when days is malformed", async () => {
    const result = parseStablecoinHistoryQuery(
      new URL("https://x/api/yield-history?stablecoin=usdt-tether&days=abc"),
      { defaultDays: 90, minDays: 1, maxDays: 365 },
    );
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid days: must be a number" });
  });
});

describe("handleStablecoinHistoryRequest", () => {
  it("returns mapped history with cache and extra headers when freshness is omitted", async () => {
    const db = {} as D1Database;
    const fetchRows = vi.fn(async () => [
      { timestamp: 100, value: 1.25 },
      { timestamp: 200, value: 1.5 },
    ]);

    const response = await handleStablecoinHistoryRequest(
      db,
      new URL("https://x/api/yield-history?stablecoin=usdt-tether&days=30"),
      {
        query: { defaultDays: 90, minDays: 1, maxDays: 365, rangePolicy: "reject" },
        cacheControl: "public, max-age=300",
        fetchRows,
        mapRow: (row) => ({ at: row.timestamp, value: row.value }),
        buildHeaders: ({ stablecoinId, history }) => ({
          "X-Stablecoin-Id": stablecoinId,
          "X-History-Count": String(history.length),
        }),
      },
    );

    expect(fetchRows).toHaveBeenCalledWith(expect.objectContaining({
      db,
      stablecoinId: "usdt-tether",
      cutoff: expect.any(Number),
    }));
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("X-Stablecoin-Id")).toBe("usdt-tether");
    expect(response.headers.get("X-History-Count")).toBe("2");
    expect(await response.json()).toEqual([
      { at: 100, value: 1.25 },
      { at: 200, value: 1.5 },
    ]);
  });

  it("adds freshness headers when the handler supplies updatedAt metadata", async () => {
    const nowSec = 1_765_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);

    try {
      const response = await handleStablecoinHistoryRequest(
        {} as D1Database,
        new URL("https://x/api/supply-history?stablecoin=usdt-tether&days=7"),
        {
          query: { defaultDays: 365, minDays: 1, maxDays: 1825, rangePolicy: "reject" },
          cacheControl: "public, max-age=60",
          fetchRows: async () => [{ timestamp: nowSec - 5, value: 100 }],
          mapRow: (row) => row,
          freshness: ({ stablecoinId, cutoff, rows, history }) => {
            expect(stablecoinId).toBe("usdt-tether");
            expect(cutoff).toBe(nowSec - 7 * 86_400);
            expect(rows).toEqual([{ timestamp: nowSec - 5, value: 100 }]);
            expect(history).toEqual([{ timestamp: nowSec - 5, value: 100 }]);
            return {
              updatedAt: nowSec - 10,
              maxAgeSec: 60,
            };
          },
        },
      );

      expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(response.headers.get("X-Data-Age")).toBe("10");
      expect(response.headers.get("Warning")).toBeNull();
      expect(await response.json()).toEqual([{ timestamp: nowSec - 5, value: 100 }]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
