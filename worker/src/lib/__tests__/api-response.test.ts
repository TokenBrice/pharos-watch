import { safetyScoreResponsePolicy } from "../safety-score-v9/http-response";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  errorResponse,
  jsonFreshDegradedResponse,
  jsonFreshResponse,
  jsonResponse,
  jsonResponseWithHeaders,
  methodNotAllowedResponse,
  noStoreResponse,
  withResponseHeaders,
  conditionalGetResponse,
  finalizeProducerClockResponse,
  scopeResponseEtag,
  withRepresentationEtag,
} from "../api-response";
import { addCorsHeaders } from "../../handlers/http/cors";

describe("conditional GET representations", () => {
  const now = 1_800_000_000;
  afterEach(() => vi.restoreAllMocks());
  function representation(generation = "generation-1", overlay = "current", attemptedAt = now - 5) {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    return scopeResponseEtag(withRepresentationEtag(new Response('{"cards":[]}', {
      headers: {
        "Cache-Control": overlay === "held" ? "no-store" : "public, s-maxage=60, max-age=10",
        Date: new Date((now - 5) * 1000).toUTCString(),
        Age: "5",
        "Content-Length": "12",
        "X-Safety-Score-Status": overlay,
        "X-Data-Updated-At": String(now - 30),
        "X-Data-Freshness-Budget": "120",
      },
    }), { version: 1, generation, overlay, attemptedAt }), "/api/report-cards/v9", false, { cacheable: overlay !== "held", identity: overlay });
  }

  it("returns empty 304 for unchanged generations with weak/list matching and preserves CORS and clocks", async () => {
    const first = representation();
    const etag = first.headers.get("ETag")!;
    expect(etag).toBe('W/"bc7c42b1df019c3d83b23e9cdd0f5f88c17a2bf8da75a4f1144c6c5eb989465f"');
    const response = addCorsHeaders(conditionalGetResponse(new Request("https://site-api.pharos.watch/api/report-cards/v9", {
      headers: { "If-None-Match": `"another", ${etag.replace(/^W\//, "")}` },
    }), first), "https://pharos.watch");
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    await expect(response.text()).resolves.toBe("");
    expect(response.headers.get("ETag")).toBe(etag);
    expect(response.headers.get("Age")).toBe("5");
    expect(response.headers.get("Date")).toBe(new Date((now - 5) * 1000).toUTCString());
    expect(response.headers.get("X-Data-Updated-At")).toBe(String(now - 30));
    expect(response.headers.get("X-Data-Freshness-Budget")).toBe("120");
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60, max-age=10");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://pharos.watch");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("ETag");
  });

  it("returns 200 with a new validator for changed generation or mutable health", () => {
    const etag = representation().headers.get("ETag")!;
    for (const changed of [representation("generation-2"), representation("generation-1", "current", now - 1)]) {
      const response = conditionalGetResponse(new Request("https://site-api.pharos.watch/api/report-cards/v9", {
        headers: { "If-None-Match": etag },
      }), changed);
      expect(response.status).toBe(200);
      expect(response.headers.get("ETag")).not.toBe(etag);
    }
  });

  it("returns held 200/no-store without inherited reusable validators", () => {
    const etag = representation().headers.get("ETag")!;
    const held = representation("generation-1", "held");
    held.headers.set("ETag", etag);
    held.headers.set("Last-Modified", new Date(now * 1000).toUTCString());
    const response = conditionalGetResponse(new Request("https://site-api.pharos.watch/api/report-cards/v9", {
      headers: { "If-None-Match": etag },
    }), held, safetyScoreResponsePolicy(held));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("ETag")).toBeNull();
    expect(response.headers.get("Last-Modified")).toBeNull();
  });

  it.each(["http-date", "http-age", "producer-budget"])("never resurrects expired %s", (kind) => {
    const response = representation();
    const etag = response.headers.get("ETag")!;
    if (kind === "http-date") response.headers.set("Date", new Date((now - 60) * 1000).toUTCString());
    if (kind === "http-age") response.headers.set("Age", "60");
    if (kind === "producer-budget") response.headers.set("X-Data-Freshness-Budget", "30");
    expect(conditionalGetResponse(new Request("https://site-api.pharos.watch/api/report-cards/v9", {
      headers: { "If-None-Match": etag },
    }), response).status).toBe(200);
  });

  it("does not collide full, projected or coin-specific representations", () => {
    const base = representation();
    const tags = ["/api/feed", "/api/feed?projection=summary", "/api/feed-coin?stablecoin=usdt", "/api/feed-coin?stablecoin=usdc"]
      .map((path) => scopeResponseEtag(base.clone(), path, true).headers.get("ETag"));
    expect(new Set(tags).size).toBe(4);
  });

  it("uses a unique stored response publication when no complete producer identity exists", () => {
    const first = scopeResponseEtag(new Response("first", { headers: { "Cache-Control": "public, max-age=60" } }), "/api/feed", true);
    const second = scopeResponseEtag(new Response("second", { headers: { "Cache-Control": "public, max-age=60" } }), "/api/feed", true);
    expect(first.headers.get("ETag")).not.toBe(second.headers.get("ETag"));
    const response = conditionalGetResponse(new Request("https://site-api.pharos.watch/api/feed", {
      headers: { "If-None-Match": first.headers.get("ETag")! },
    }), first);
    expect(response.status).toBe(304);
  });
});

describe("errorResponse", () => {
  it("returns JSON error with given status", async () => {
    const res = errorResponse(400, "Bad request");
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const body = await res.json();
    expect(body).toEqual({ error: "Bad request" });
  });

});

describe("JSON and header helpers", () => {
  it("builds JSON responses from options or an explicit header record", async () => {
    const res = jsonResponse({ ok: true });
    expect([res.status, res.headers.get("Content-Type")]).toEqual([200, "application/json"]);
    await expect(res.json()).resolves.toEqual({ ok: true });
    const opts = jsonResponse({ ok: true }, { status: 202, noStore: true, retryAfterSec: 3 });
    expect([opts.status, opts.headers.get("Cache-Control"), opts.headers.get("Retry-After")]).toEqual([202, "no-store", "3"]);
    const merged = jsonResponseWithHeaders({}, { "Cache-Control": "no-store", "content-type": "application/json" });
    expect([merged.headers.get("Cache-Control"), merged.headers.get("Content-Type")]).toEqual(["no-store", "application/json"]);
    // The retired options-sniffing signature read this record as options and dropped every header.
    const sniffed = jsonResponseWithHeaders({ ok: true }, { status: "503", headers: "x", noStore: "1" });
    expect([sniffed.status, sniffed.headers.get("status"), sniffed.headers.get("headers"), sniffed.headers.get("noStore")])
      .toEqual([200, "503", "x", "1"]);
  });

  it("replaces headers, adds no-store once, and advertises Allow on 405", async () => {
    const res = withResponseHeaders(jsonResponse({ ok: true }, { status: 202, headers: { "X-Test": "old" } }), { "X-Test": "new", "X-Extra": "1" });
    expect([res.status, res.headers.get("X-Test"), res.headers.get("X-Extra")]).toEqual([202, "new", "1"]);
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(noStoreResponse(jsonResponse({ ok: true })).headers.get("Cache-Control")).toBe("no-store");
    const alreadyNoStore = jsonResponse({ ok: true }, { noStore: true });
    expect(noStoreResponse(alreadyNoStore)).toBe(alreadyNoStore);
    const notAllowed = methodNotAllowedResponse("Use GET", ["GET", "HEAD"]);
    expect([notAllowed.status, notAllowed.headers.get("Allow")]).toEqual([405, "GET, HEAD"]);
    await expect(notAllowed.json()).resolves.toEqual({ error: "Use GET" });
  });

  it("returns plain JSON from jsonFreshResponse without freshness metadata", () => {
    const res = jsonFreshResponse({ ok: true }, { cacheControl: "public, max-age=60", headers: { "X-Test": "1" } });
    expect([res.status, res.headers.get("Content-Type"), res.headers.get("Cache-Control"), res.headers.get("X-Test"), res.headers.get("X-Data-Age")])
      .toEqual([200, "application/json", "public, max-age=60", "1", null]);
  });
});

describe("jsonFreshDegradedResponse", () => {
  afterEach(() => vi.useRealTimers());
  it.each([
    { degraded: false, cacheControl: "public, s-maxage=300, max-age=60" },
    { degraded: true, cacheControl: "no-store" },
  ])("returns freshness headers with $cacheControl caching", async ({ degraded, cacheControl }) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const updatedAt = Math.floor(Date.now() / 1_000) - 5;
    const payload = { ok: true, _meta: { degraded } };

    const res = jsonFreshDegradedResponse(payload, updatedAt, 60);

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(cacheControl);
    expect(res.headers.get("X-Data-Age")).toBe("5");
    await expect(res.json()).resolves.toEqual(payload);
  });
});

describe("finalizeProducerClockResponse", () => {
  const N = 1_800_000_000;
  const PB = "public, s-maxage=300, max-age=60, stale-while-revalidate=300";
  const W199 = '199 - "advisory"';
  const finalize = (headers: Record<string, string>, status = 200) =>
    finalizeProducerClockResponse(new Response("{}", { status, headers: { ETag: 'W/"x"', ...headers } }), N + 0.5);
  it.each<[string, Record<string, string>, string]>([
    ["clock-free policies", { "Cache-Control": "public, max-age=31536000, immutable" }, "public, max-age=31536000, immutable"],
    ["runway bounds every TTL", { "Cache-Control": PB, "X-Data-Updated-At": String(N - 100), "X-Data-Freshness-Budget": "400" },
      "public, s-maxage=299, max-age=60, stale-while-revalidate=0"],
    ["199 caps the shared TTL", { "Cache-Control": PB, Warning: W199 }, "public, s-maxage=15, max-age=60, stale-while-revalidate=300"],
    ["199 within a shorter runway", { "Cache-Control": PB, Warning: `110 - "x", ${W199}`, "X-Data-Updated-At": String(N),
      "X-Data-Freshness-Budget": "40" }, "public, s-maxage=15, max-age=39, stale-while-revalidate=0"],
    ["199 adds a shared ceiling", { "Cache-Control": "public, max-age=60", Warning: W199 }, "public, max-age=60, s-maxage=15"],
    ["missing clock", { "Cache-Control": PB, "X-Data-Freshness-Budget": "60" }, "no-store"],
    ["invalid clock", { "Cache-Control": PB, "X-Data-Updated-At": "unknown" }, "no-store"],
    ["invalid budget", { "Cache-Control": PB, "X-Data-Updated-At": String(N), "X-Data-Freshness-Budget": "0" }, "no-store"],
    ["spent runway", { "Cache-Control": PB, "X-Data-Updated-At": String(N - 60), "X-Data-Freshness-Budget": "60" }, "no-store"],
    ["explicit private", { "Cache-Control": "private, max-age=60", Warning: W199 }, "private, max-age=60"],
  ])("finalizes %s", (_label, headers, expected) => {
    const response = finalize(headers);
    expect(response.headers.get("Cache-Control")).toBe(expected);
    expect(response.headers.get("ETag")).toBe(expected === "no-store" ? null : 'W/"x"');
  });
  it("leaves non-200 responses to their own policy", () => {
    expect(finalize({ "Cache-Control": PB, "X-Data-Updated-At": "unknown" }, 404).headers.get("Cache-Control")).toBe(PB);
  });
});
