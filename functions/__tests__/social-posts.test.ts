import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import type { KVNamespace } from "@shared/types/cloudflare-runtime";
import { buildDailySocialTweetText, buildDailySocialAltText, type DailySocialSnapshot } from "@shared/lib/daily-social";
import { getDailySocialEdition } from "@shared/lib/daily-social-schedule";
import { onRequest } from "../social-posts/[[path]]";
import { onRequest as serveEvergreenPreview } from "../og/v2/[[path]]";
import { onRequest as serveDatasetEdition } from "../datasets/[[path]]";
import { SOCIAL_PREVIEW_ASSET_OBJECT_PREFIX } from "@shared/lib/social-preview-storage";

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
function stubEdgeCache() {
  const store = new Map<string, { b: Uint8Array; s: number; h: Headers }>(), pending: Promise<unknown>[] = [];
  const match = vi.fn(async (r: Request) => { const e = store.get(r.url); return e ? new Response(e.b.slice(), { status: e.s, headers: new Headers(e.h) }) : undefined; });
  const put = vi.fn(async (r: Request, res: Response) => { store.set(r.url, { b: new Uint8Array(await res.arrayBuffer()), s: res.status, h: new Headers(res.headers) }); });
  vi.stubGlobal("caches", { default: { match, put } });
  return { store, match, put, pending, waitUntil: vi.fn((p: Promise<unknown>) => { pending.push(p); }) };
}
async function context(path: string, bytes = png, overrides: Record<string, unknown> = {}) {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(path)?.[0] ?? "2026-09-14";
  const at = (Date.parse(`${date}T12:00:00Z`) || Date.UTC(2026, 8, 14, 12)) / 1000;
  const snapshot: DailySocialSnapshot = {
    schemaVersion: 1, ...getDailySocialEdition(at), editionDate: date,
    scheduledAt: at, capturedAt: at - 600, asOf: at - 900,
    title: "Growth", subtitle: "Seven-day change", unit: "usd",
    rows: [{ id: "usdc-circle", name: "USD Coin", symbol: "USDC", value: 1000000, context: "+1%" }],
    highlights: [], source: "Pharos", methodology: "Seven-day dollar growth.",
  };
  const imageSha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", png)), (b) => b.toString(16).padStart(2, "0")).join("");
  const manifest = { schemaVersion: 1, snapshot, imageSha256, tweetText: buildDailySocialTweetText(snapshot), altText: buildDailySocialAltText(snapshot), ...overrides };
  const get = vi.fn(async (key: string): Promise<ReadableStream<unknown> | null> => new Response(key.endsWith(".json") ? JSON.stringify(manifest) : new Uint8Array(bytes)).body);
  return { request: new Request(`https://pharos.watch/social-posts/${path}`), env: { SELECTOR_SNAPSHOTS: { get } as unknown as KVNamespace }, get, imageSha256 };
}
describe("daily social artifacts", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each(["2026-09-14", "2026-09-15", "2026-09-20"])("serves immutable committed graphics for any day: %s", async (date) => {
    const ctx = await context(`${date}.png`);
    const response = await onRequest(ctx);
    expect([response.status, response.headers.get("content-type"), response.headers.get("etag"), response.headers.get("x-frame-options")])
      .toEqual([200, "image/png", `"${ctx.imageSha256}"`, "DENY"]);
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(ctx.get).toHaveBeenNthCalledWith(1, `daily-social:${date}.json`, "stream");
    expect(ctx.get).toHaveBeenNthCalledWith(2, `daily-social:${date}:${ctx.imageSha256}.png`, "stream");
  });
  it.each(["png", "json"] as const)("caches .%s via caches.default and answers 304/HEAD", async (ext) => {
    const ctx = await context(`2026-09-14.${ext}`), { pending, waitUntil } = stubEdgeCache(), u = ctx.request.url;
    const miss = await onRequest({ ...ctx, request: new Request(`${u}?u=1`), waitUntil }), etag = miss.headers.get("etag")!;
    expect([miss.status, ext === "png" ? etag === `"${ctx.imageSha256}"` : /^"[a-f0-9]{64}"$/.test(etag)]).toEqual([200, true]);
    await Promise.all(pending); ctx.get.mockClear();
    const [hit, nm, hd] = await Promise.all([
      onRequest({ ...ctx, request: new Request(`${u}?v=2`) }),
      onRequest({ ...ctx, request: new Request(u, { headers: { "If-None-Match": etag } }) }),
      onRequest({ ...ctx, request: new Request(u, { method: "HEAD" }) }),
    ]);
    expect([hit.status, nm.status, hd.status, await hd.text(), ctx.get.mock.calls.length]).toEqual([200, 304, 200, "", 0]);
  });
  it.each(["2026-02-30.png", "latest.png", "2026-09-14.svg"])("rejects invalid edition paths: %s", async (path) => {
    const ctx = await context(path);
    expect((await onRequest(ctx)).status).toBe(404);
    expect(ctx.get).not.toHaveBeenCalled();
  });
  it("never serves an uncommitted orphan PNG", async () => {
    const ctx = await context("2026-09-14.png");
    ctx.get.mockResolvedValueOnce(null);
    expect((await onRequest(ctx)).status).toBe(404);
    expect(ctx.get).toHaveBeenCalledTimes(1);
  });
  it("serves manifests without fetching the image", async () => {
    const ctx = await context("2026-09-14.json");
    expect((await onRequest(ctx)).status).toBe(200);
    expect(ctx.get).toHaveBeenCalledTimes(1);
  });
  it("rejects oversized streams, non-PNG content and checksum mismatches", async () => {
    for (const bytes of [new Uint8Array(5 * 1024 * 1024 + 1), new TextEncoder().encode("<html>error</html>"), new Uint8Array([...png, 1])]) {
      const response = await onRequest(await context("2026-09-14.png", bytes));
      expect(response.status).toBe(502);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
  it.each(["manifest", "image"])("rejects malformed %s stream chunks", async (artifact) => {
    const ctx = await context("2026-09-14.png");
    const cancel = vi.fn();
    const malformed = new ReadableStream<unknown>({
      start(controller) { controller.enqueue("not bytes"); },
      cancel,
    });
    if (artifact === "image") {
      const manifest = await ctx.get(`daily-social:2026-09-14.json`);
      ctx.get.mockClear();
      ctx.get.mockResolvedValueOnce(manifest);
    }
    ctx.get.mockResolvedValueOnce(malformed);
    const response = await onRequest(ctx);
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(cancel).toHaveBeenCalledOnce();
    expect(ctx.get).toHaveBeenCalledTimes(artifact === "manifest" ? 1 : 2);
  });
  it("rejects corrupted manifest copy", async () => {
    expect((await onRequest(await context("2026-09-14.json", png, { tweetText: "manipulated" }))).status).toBe(502);
  });
});

const LEGACY_METADATA = { "png-sha256": "a".repeat(64), "source-fingerprint": "b".repeat(64), "semantic-hash": "c".repeat(64), kind: "rendered" };
async function evergreenContext(customMetadata: Record<string, string> = LEGACY_METADATA) {
  // A tEXt chunk stands in for the source stamp older objects carry; it is never parsed.
  const plain = await sharp({ create: { width: 1200, height: 630, channels: 4, background: "#15283b" } }).png().toBuffer();
  const text = Buffer.from("pharos-source-sha256\0legacy");
  const chunk = Buffer.alloc(text.length + 12);
  chunk.writeUInt32BE(text.length);
  chunk.write("tEXt", 4);
  text.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const bytes = Buffer.concat([plain.subarray(0, -12), chunk, plain.subarray(-12)]);
  const hash = createHash("sha256").update(bytes).digest("hex"), filename = `image-${"d".repeat(64)}.png`;
  const stored = { arrayBuffer: async () => Uint8Array.from(bytes).buffer, text: async () => "", customMetadata };
  const get = vi.fn(async () => stored as typeof stored | null);
  const put = vi.fn(async () => { throw new Error("reader must never write"); });
  const next = vi.fn(async (_input?: Request | string, _init?: RequestInit) => new Response(null, { status: 404 }));
  return { request: new Request(`https://pharos.watch/og/v2/${filename}`), env: { SOCIAL_PREVIEWS: { get, put } }, next, get, bytes, hash, filename };
}

describe("permanent evergreen preview assets", () => {
  it("reads R2 first without probing static, falling back on miss or absent binding", async () => {
    const ctx = await evergreenContext(), r2 = await serveEvergreenPreview(ctx);
    expect([r2.status, r2.headers.get("etag"), r2.headers.has("x-robots-tag"), r2.headers.get("x-frame-options")]).toEqual([200, `"${ctx.hash}"`, false, "DENY"]);
    expect([Buffer.from(await r2.arrayBuffer()), r2.headers.get("cache-control"), ctx.next.mock.calls.length]).toEqual([ctx.bytes, expect.stringContaining("immutable"), 0]);
    ctx.next.mockImplementation(async () => new Response(Uint8Array.from(ctx.bytes), { headers: { "Content-Type": "image/png" } }));
    ctx.get.mockResolvedValueOnce(null);
    expect([(await serveEvergreenPreview(ctx)).status, (await serveEvergreenPreview({ ...ctx, env: {} })).status, ctx.next.mock.calls.length]).toEqual([200, 200, 2]);
  });

  it.each([["legacy", LEGACY_METADATA], ["current", { "png-sha256": "e".repeat(64) }], ["no", {}]])("resolves a removed/rolled-back identity from R2 whatever its metadata (%s)", async (_generation, metadata) => {
    const ctx = await evergreenContext(metadata);
    const response = await serveEvergreenPreview(ctx);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(ctx.bytes);
    expect(ctx.get).toHaveBeenCalledExactlyOnceWith(`${SOCIAL_PREVIEW_ASSET_OBJECT_PREFIX}${ctx.filename}`);
    expect(ctx.env.SOCIAL_PREVIEWS.put).not.toHaveBeenCalled();
  });

  it("preserves verified GET/HEAD and weak/list/wildcard ETag semantics", async () => {
    const ctx = await evergreenContext();
    ctx.get.mockResolvedValue(null);
    ctx.next.mockImplementation(async () => new Response(Uint8Array.from(ctx.bytes), { headers: { "Content-Type": "image/png" } }));
    const head = await serveEvergreenPreview({ ...ctx, request: new Request(ctx.request, { method: "HEAD" }) });
    expect([head.status, await head.text(), head.headers.get("content-length"), (ctx.next.mock.calls[0][0] as Request).method]).toEqual([200, "", String(ctx.bytes.length), "GET"]);
    for (const method of ["GET", "HEAD"]) {
      for (const etag of [`"${ctx.hash}"`, `"other", W/"${ctx.hash}"`, "*"]) {
        const res = await serveEvergreenPreview({ ...ctx, request: new Request(ctx.request.url, { method, headers: { "If-None-Match": etag } }) });
        expect([res.status, await res.text(), res.headers.get("etag"), (ctx.next.mock.calls.at(-1)?.[0] as Request).headers.has("if-none-match")]).toEqual([304, "", `"${ctx.hash}"`, false]);
      }
    }
  });

  it.each(["nested/file", "../secret", "home-deadbeef.png", `home-${"a".repeat(64)}.svg`, `home-${"A".repeat(64)}.png`])("rejects noncanonical or unsafe filenames (%s)", async (path) => {
    const ctx = await evergreenContext();
    ctx.request = new Request(`https://pharos.watch/og/v2/${path}`);
    expect((await serveEvergreenPreview(ctx)).status).toBe(404);
    expect(ctx.next).not.toHaveBeenCalled();
    expect(ctx.get).not.toHaveBeenCalled();
  });

  it("returns explicit no-store failures without root/live/corruption fallback", async () => {
    const ctx = await evergreenContext(), method = await serveEvergreenPreview({ ...ctx, request: new Request(ctx.request, { method: "POST" }) });
    expect([method.status, method.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    expect((await serveEvergreenPreview({ ...ctx, env: {} })).status).toBe(503);
    ctx.get.mockResolvedValueOnce(null);
    expect((await serveEvergreenPreview(ctx)).status).toBe(404);
    ctx.get.mockResolvedValueOnce(null);
    ctx.next.mockImplementationOnce(async () => new Response("<html>root</html>", { headers: { "Content-Type": "text/html" } }));
    const corrupt = await serveEvergreenPreview(ctx);
    expect([corrupt.status, corrupt.headers.get("cache-control")]).toEqual([502, "no-store"]);
    ctx.get.mockResolvedValueOnce(null);
    ctx.next.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    expect((await serveEvergreenPreview(ctx)).status).toBe(502);
  });

  it.each(["static", "stored"])("rejects corrupted or truncated %s PNG bytes", async (source) => {
    for (const corrupt of [(bytes: Buffer) => { bytes[0] = 0; return bytes; }, (bytes: Buffer) => bytes.subarray(0, -12)]) {
      const ctx = await evergreenContext();
      const bytes = Uint8Array.from(corrupt(ctx.bytes));
      if (source === "static") {
        ctx.get.mockResolvedValue(null);
        ctx.next.mockImplementation(async () => new Response(bytes, { headers: { "Content-Type": "image/png" } }));
      } else ctx.get.mockResolvedValue({ arrayBuffer: async () => bytes.buffer, text: async () => "", customMetadata: {} });
      const response = await serveEvergreenPreview(ctx);
      expect(response.status).toBe(502);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  afterEach(() => vi.unstubAllGlobals());

  it("serves POP caches.default hits, populates via waitUntil, and fails open on cache errors", async () => {
    const ctx = await evergreenContext(), { store, match, put, pending, waitUntil } = stubEdgeCache(), u = ctx.request.url;
    const miss = await serveEvergreenPreview({ ...ctx, request: new Request(`${u}?utm=1`), waitUntil });
    expect([miss.status, Buffer.from(await miss.arrayBuffer()), waitUntil.mock.calls.length]).toEqual([200, ctx.bytes, 1]);
    await Promise.all(pending);
    expect([put.mock.calls.length, put.mock.calls[0][0].url]).toEqual([1, u]);
    ctx.next.mockClear(); ctx.get.mockClear();
    const hit = await serveEvergreenPreview({ ...ctx, request: new Request(`${u}?other=2`) });
    expect([hit.status, Buffer.from(await hit.arrayBuffer()), ctx.next.mock.calls.length, ctx.get.mock.calls.length]).toEqual([200, ctx.bytes, 0, 0]);
    const notMod = await serveEvergreenPreview({ ...ctx, request: new Request(u, { headers: { "If-None-Match": `W/"${ctx.hash}"` } }) });
    expect([notMod.status, await notMod.text()]).toEqual([304, ""]);
    store.get(u)!.h.set("etag", `W/"${ctx.hash}"`);
    expect((await serveEvergreenPreview({ ...ctx, request: new Request(u, { headers: { "If-None-Match": `"${ctx.hash}"` } }) })).status).toBe(304);
    store.get(u)!.h.set("etag", `"${ctx.hash}"`);
    const head = await serveEvergreenPreview({ ...ctx, request: new Request(u, { method: "HEAD" }) });
    expect([head.status, await head.text(), head.headers.get("etag"), ctx.next.mock.calls.length]).toEqual([200, "", `"${ctx.hash}"`, 0]);
    match.mockRejectedValueOnce(new Error("read")); put.mockRejectedValueOnce(new Error("write"));
    const fb = await serveEvergreenPreview({ ...ctx, waitUntil });
    expect([fb.status, Buffer.from(await fb.arrayBuffer())]).toEqual([200, ctx.bytes]);
    await Promise.all(pending);
    expect(ctx.get).toHaveBeenCalledOnce();
  });
});

describe("dated dataset editions", () => {
  const path = "scores-latest/2026-12-01.json";
  const exported = (asOfISO: string) => JSON.stringify({ _meta: { endpoint: "scores-latest", asOfISO, rowCount: 0 }, rows: [] });
  const archived = { arrayBuffer: async () => new TextEncoder().encode("archived").buffer, text: async () => "", customMetadata: { sha256: "abc" } };
  const down = async () => { throw new Error("down"); };
  it.each([
    ["the archive over the current export", path, async () => archived, 200, 200, "archived", {}],
    ["a conditional read", path, async () => archived, 200, 304, "", { "If-None-Match": '"abc"' }],
    ["the export when the archive has no copy", path, async () => null, 200, 200, "export", {}],
    ["a verified export when the archive fails", path, down, 200, 200, exported("2026-12-01T08:00:00Z"), {}],
    ["no export from another day when the archive fails", path, down, 200, 503, "", {}, exported("2026-11-07T08:00:00Z")],
    ["no export that fails to load", path, down, 200, 503, "", {}, down],
    ["no export cut mid-read", path, down, 200, 503, "", {}, async () => new Response(new ReadableStream({ start: down }))],
    ["a proven absence", path, async () => null, 404, 404, "", {}],
    ["an unproven absence", path, down, 404, 503, "", {}],
    ["an impossible date from the export only", "scores-latest/2026-02-30.json", async () => archived, 404, 404, "export", {}],
  ])("serves %s", async (_case, name, read, exportStatus, status, body, headers, bundled = body.startsWith("{") ? body : "export") => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const get = vi.fn(read as () => Promise<typeof archived | null>);
    const response = await serveDatasetEdition({
      request: new Request(`https://pharos.watch/datasets/${name}`, { headers: headers as Record<string, string> }),
      env: { SOCIAL_PREVIEWS: { get, put: vi.fn() } }, next: typeof bundled === "string" ? async () => new Response(bundled, { status: exportStatus }) : bundled,
    });
    expect([response.status, await response.text()]).toEqual([status, body]);
    if (body === "archived") {
      expect(get).toHaveBeenCalledWith("datasets/v1/scores-latest/2026-12-01.json");
      expect([response.headers.get("content-type"), response.headers.get("access-control-allow-origin"), response.headers.get("x-frame-options")]).toEqual(["application/json; charset=utf-8", "*", "DENY"]);
    }
    if ((body === "" && status !== 304) || body.startsWith("{")) expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
