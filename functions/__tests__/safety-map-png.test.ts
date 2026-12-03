import { afterEach, describe, expect, it, vi } from "vitest";
import type { SafetyMapContext, SafetyMapEnv } from "../lib/safety-map";
import { makeKV, type TestKVNamespace } from "./helpers/mock-kv";
import { onRequest as manifestOnRequest } from "../safety-scores/map.json.ts";
import { onRequest } from "../safety-scores/map.png.ts";
import { onRequest as webpOnRequest } from "../safety-scores/map.webp";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const WEBP_MAGIC = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x04, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

function mapRequest(search = "", method = "GET"): Request {
  return new Request(`https://pharos.watch/safety-scores/map.png${search}`, { method });
}

function mapContext(request: Request, env: SafetyMapEnv): SafetyMapContext {
  return { request, env };
}

function seededKv(entries: Record<string, Uint8Array> = {}): TestKVNamespace {
  const kv = makeKV();
  for (const [key, bytes] of Object.entries(entries)) {
    kv.__putBinary(key, bytes);
  }
  return kv;
}

describe("GET /safety-scores/map.png", () => {
  afterEach(() => vi.restoreAllMocks());

  it("serves the published poster with a short edge TTL and a long grace window", async () => {
    const kv = seededKv({ "safety-map:latest.png": PNG_MAGIC });

    const response = await onRequest(mapContext(mapRequest(), { SELECTOR_SNAPSHOTS: kv }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=60, s-maxage=300, stale-while-revalidate=86400",
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_MAGIC);
  });

  it("serves a dated archive immutably from the prefixed key", async () => {
    const kv = seededKv({ "safety-map:2026-08-21.png": PNG_MAGIC });

    const response = await onRequest(
      mapContext(mapRequest("?date=2026-08-21"), { SELECTOR_SNAPSHOTS: kv }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, s-maxage=31536000, immutable",
    );
  });

  it.each<{ label: string; seed: Record<string, Uint8Array>; query: string }>([
    { label: "the latest object is missing, so the kill switch trips the digest", seed: {}, query: "" },
    { label: "a dated archive was never published", seed: { "safety-map:latest.png": PNG_MAGIC }, query: "?date=2020-01-01" },
    { label: "the object is zero-byte rather than an empty image", seed: { "safety-map:latest.png": new Uint8Array(0) }, query: "" },
  ])("404s with no-store when $label", async ({ seed, query }) => {
    const response = await onRequest(
      mapContext(mapRequest(query), { SELECTOR_SNAPSHOTS: seededKv(seed) }),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("404s with no-store when the namespace is not bound", async () => {
    const response = await onRequest(mapContext(mapRequest(), {}));

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  });

  it.each([
    ["2026-8-21", "unpadded month"],
    ["../latest", "traversal attempt"],
    ["", "empty value"],
  ])("rejects a malformed date (%s) without touching KV", async (date) => {
    const kv = seededKv({ "safety-map:latest.png": PNG_MAGIC });
    const getSpy = vi.spyOn(kv, "get");

    const response = await onRequest(
      mapContext(
        mapRequest(`?date=${encodeURIComponent(date)}`),
        { SELECTOR_SNAPSHOTS: kv },
      ),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("never enumerates the namespace", async () => {
    const kv = seededKv({ "safety-map:latest.png": PNG_MAGIC });
    const listSpy = vi.spyOn(kv, "list");

    await onRequest(mapContext(mapRequest(), { SELECTOR_SNAPSHOTS: kv }));

    expect(listSpy).not.toHaveBeenCalled();
  });

  it.each(["POST"])(
    "rejects %s with an Allow header",
    async (method) => {
      const kv = seededKv({ "safety-map:latest.png": PNG_MAGIC });

      const response = await onRequest(
        mapContext(mapRequest("", method), { SELECTOR_SNAPSHOTS: kv }),
      );

      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, HEAD");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  // Social platforms routinely probe an image URL with HEAD before fetching it,
  // so HEAD answers exactly as GET does, minus the body.
  describe("HEAD", () => {
    it("mirrors the GET headers for the published poster without a body", async () => {
      const kv = seededKv({ "safety-map:latest.png": PNG_MAGIC });

      const response = await onRequest(
        mapContext(mapRequest("", "HEAD"), { SELECTOR_SNAPSHOTS: kv }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Cache-Control")).toBe(
        "public, max-age=60, s-maxage=300, stale-while-revalidate=86400",
      );
      expect(response.headers.get("Content-Length")).toBe(String(PNG_MAGIC.byteLength));
      expect(response.body).toBeNull();
      expect((await response.arrayBuffer()).byteLength).toBe(0);
    });

  });

  it("reports a KV read failure as a transient 503 instead of throwing", async () => {
    const kv = seededKv();
    kv.__setReadHandler(() => {
      throw new Error("kv unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await onRequest(mapContext(mapRequest(), { SELECTOR_SNAPSHOTS: kv }));

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(warn).toHaveBeenCalled();
  });
});

describe("GET /safety-scores/map.webp", () => {
  // The teaser route shares every failure branch with map.png through
  // `functions/lib/safety-map.ts`; only its KV key and content type differ.
  const MOBILE_WEBP_MAGIC = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x05, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x01]);
  function webpRequest(search = "", method = "GET"): Request {
    return new Request(`https://pharos.watch/safety-scores/map.webp${search}`, { method });
  }

  it("serves the derivative rather than the full PNG, with matching HEAD headers", async () => {
    const kv = makeKV();
    kv.__putBinary("safety-map:latest.webp", WEBP_MAGIC);
    const get = await webpOnRequest({ request: webpRequest(), env: { SELECTOR_SNAPSHOTS: kv } });
    const head = await webpOnRequest({ request: webpRequest("", "HEAD"), env: { SELECTOR_SNAPSHOTS: kv } });
    expect(get.status).toBe(200);
    expect(get.headers.get("Content-Type")).toBe("image/webp");
    expect(get.headers.get("Cache-Control")).toBe("public, max-age=60, s-maxage=300, stale-while-revalidate=86400");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(WEBP_MAGIC);
    expect([...head.headers]).toEqual([...get.headers]);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves ?w=400 from latest-400.webp, falls back to latest.webp before first refresh, and 404s when both are absent", async () => {
    const kv = seededKv({ "safety-map:latest.webp": WEBP_MAGIC, "safety-map:latest-400.webp": MOBILE_WEBP_MAGIC });
    const get = await webpOnRequest({ request: webpRequest("?w=400"), env: { SELECTOR_SNAPSHOTS: kv } });
    const head = await webpOnRequest({ request: webpRequest("?w=400", "HEAD"), env: { SELECTOR_SNAPSHOTS: kv } });
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(MOBILE_WEBP_MAGIC);
    expect([...head.headers]).toEqual([...get.headers]);
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    const fallback = await webpOnRequest({ request: webpRequest("?w=400"), env: { SELECTOR_SNAPSHOTS: seededKv({ "safety-map:latest.webp": WEBP_MAGIC }) } });
    expect(fallback.status).toBe(200);
    expect(new Uint8Array(await fallback.arrayBuffer())).toEqual(WEBP_MAGIC);

    const empty = await webpOnRequest({ request: webpRequest("?w=400"), env: { SELECTOR_SNAPSHOTS: seededKv() } });
    expect(empty.status).toBe(404);
    expect(empty.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each(["999", "abc", ""])("rejects unsupported ?w=%s with 400 no-store without touching KV", async (w) => {
    const kv = seededKv({ "safety-map:latest.webp": WEBP_MAGIC });
    const getSpy = vi.spyOn(kv, "get");
    const res = await webpOnRequest({ request: webpRequest(`?w=${encodeURIComponent(w)}`), env: { SELECTOR_SNAPSHOTS: kv } });
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(getSpy).not.toHaveBeenCalled();
  });
});

describe("GET /safety-scores/map.json", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([16_384, 16_385])("bounds valid multibyte JSON at %i bytes", async (bytes) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const kv = makeKV();
    const manifest = { padding: "é".repeat(8_000) + "x".repeat(bytes - 16_014) };
    const json = JSON.stringify(manifest);
    expect(new TextEncoder().encode(json).byteLength).toBe(bytes);
    await kv.put("safety-map:latest.json", json);
    const response = await manifestOnRequest(mapContext(
      new Request("https://pharos.watch/safety-scores/map.json"),
      { SELECTOR_SNAPSHOTS: kv },
    ));
    expect(response.status).toBe(bytes === 16_384 ? 200 : 503);
    if (bytes === 16_384) expect(await response.json()).toEqual(manifest);
    else expect(await response.json()).toEqual({ error: "Safety map manifest is invalid" });
  });

  it("mirrors published GET headers and status for HEAD without a body", async () => {
    const kv = makeKV();
    await kv.put("safety-map:latest.json", '{"date":"2026-08-21"}');
    const get = await manifestOnRequest(mapContext(new Request("https://pharos.watch/safety-scores/map.json"), { SELECTOR_SNAPSHOTS: kv }));
    const head = await manifestOnRequest(mapContext(new Request("https://pharos.watch/safety-scores/map.json", { method: "HEAD" }), { SELECTOR_SNAPSHOTS: kv }));
    expect(head.headers.get("X-Robots-Tag")).toBe("noindex, follow");
    expect(get.status).toBe(200);
    expect(head.status).toBe(get.status);
    expect([...head.headers]).toEqual([...get.headers]);
    expect(head.body).toBeNull();
  });

  it("rejects unsupported methods with Allow", async () => {
    const response = await manifestOnRequest(mapContext(new Request("https://pharos.watch/safety-scores/map.json", { method: "POST" }), {}));
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
  });

  it("returns unavailable when the binding is absent", async () => {
    const response = await manifestOnRequest(mapContext(new Request("https://pharos.watch/safety-scores/map.json"), {}));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
  it("serves the published commit marker without cache retention", async () => {
    const kv = makeKV();
    const manifest = {
      date: "2026-08-21",
      asOfSec: 1_777_000_000,
      renderedAtSec: 1_777_001_000,
      edition: "daily",
      bytes: { png: 1_234_567 },
    };
    await kv.put("safety-map:latest.json", JSON.stringify(manifest));

    const response = await manifestOnRequest(mapContext(
      new Request("https://pharos.watch/safety-scores/map.json"),
      { SELECTOR_SNAPSHOTS: kv },
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(manifest);
  });

  it("fails closed on malformed or unavailable KV data", async () => {
    const malformed = makeKV();
    await malformed.put("safety-map:latest.json", "not-json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const malformedResponse = await manifestOnRequest(mapContext(
      new Request("https://pharos.watch/safety-scores/map.json"),
      { SELECTOR_SNAPSHOTS: malformed },
    ));
    expect(malformedResponse.status).toBe(503);

    const unavailable = makeKV();
    unavailable.__setReadHandler(() => { throw new Error("offline"); });
    const unavailableResponse = await manifestOnRequest(mapContext(
      new Request("https://pharos.watch/safety-scores/map.json"),
      { SELECTOR_SNAPSHOTS: unavailable },
    ));
    expect(unavailableResponse.status).toBe(503);
    warn.mockRestore();
  });
});
