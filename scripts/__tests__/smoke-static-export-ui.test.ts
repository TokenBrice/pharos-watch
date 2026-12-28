import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import type { Page, Route } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  collectRouteDomSnapshot,
  MANIFEST_FLAGSHIP_ROUTES,
  parseSmokeOptions,
  routeLoopbackOnly,
  shiftReplayTimestamps,
  verifyRoute,
  watchRuntime,
} from "../maintenance/smoke-static-export-ui";
import { createStaticExportServer, type StaticExportReplayEntry } from "../maintenance/serve-static-export";
import { withTempRepo } from "./helpers/test-state";

const originFor = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const close = (server: Server) => new Promise<void>((done) => {
  server.close(() => done());
  server.closeAllConnections();
});

describe("offline export smoke CLI", () => {
  it("requires explicit build data provenance and resolves the export directory", () => {
    expect(parseSmokeOptions(["--data-status", "degraded-data"])).toEqual({
      outDir: resolve("out"), dataStatus: "degraded-data",
    });
    expect(parseSmokeOptions(["--out-dir", "other", "--data-status=release-snapshot", "--manifest-out", ".tmp/manifest.json"])).toEqual({
      outDir: resolve("other"), dataStatus: "release-snapshot", manifestOut: resolve(".tmp/manifest.json"),
    });
    expect(MANIFEST_FLAGSHIP_ROUTES).toEqual(expect.arrayContaining([
      "/",
      "/stablecoin/usdt-tether/",
      "/stablecoin/usdc-circle/",
      "/stablecoin/usde-ethena/",
      "/learn/scenarios/",
      "/learn/scenarios/usdt-tether/",
      "/safety-scores/",
      "/depeg/",
      "/yield/",
      "/chains/",
      "/compare/",
      "/liquidity/",
      "/flows/",
      "/methodology/",
      "/docs/",
    ]));
    expect(collectRouteDomSnapshot.toString()).not.toContain("__name");
    expect(parseSmokeOptions(["--help"])).toBeNull();
    expect(() => parseSmokeOptions([])).toThrow("--data-status must be");
    expect(() => parseSmokeOptions(["--data-status", "live"])).toThrow("--data-status must be");
    expect(() => parseSmokeOptions(["--data-status", "degraded-data", "--out-dir"])).toThrow("--out-dir");
    expect(() => parseSmokeOptions(["--url", "https://example.com"])).toThrow("--url");
  });
});

describe("offline loopback replay", () => {
  it("serves only admitted API responses, preserves /api/ as HTML and never contacts upstream", async () => {
    await withTempRepo("static-export-replay", {
      "api/index.html": "<h1>API reference</h1>",
      "api/unknown.json": '{"servedFromExport":true}',
    }, async (rootDir) => {
      const upstream = vi.fn();
      const target = createServer((_req, res) => { upstream(); res.end("unexpected upstream"); });
      const replay = new Map<string, StaticExportReplayEntry>([
        ["/api/payload?a=1", { file: Buffer.from('{"sample":true}'), filePath: "payload.json" }],
        ["/_site-data/health", { status: 503, body: "{}", contentType: "application/json" }],
        ["/_site-data/accepted", { file: Buffer.from("accepted"), filePath: "data.json", contentType: "text/plain", status: 202 }],
      ]);
      await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
      const upstreamOrigin = originFor(target);
      const app = createStaticExportServer({
        port: 0, rootDir, offlineReplay: replay, apiBaseUrl: upstreamOrigin, siteApiBaseUrl: upstreamOrigin, compression: "none",
      });
      try {
        const origin = originFor(await app.listen());
        const request = (path: string, method = "GET") => fetch(origin + path, { method });
        const read = await request("/api/payload?a=1");
        expect(read.status).toBe(200);
        expect(read.headers.get("content-encoding")).toBeNull();
        expect(await read.json()).toEqual({ sample: true });
        const failure = await request("/_site-data/health");
        expect(failure.status).toBe(503);
        expect(await failure.json()).toEqual({});
        const head = await request("/_site-data/health", "HEAD");
        expect(head.status).toBe(503);
        expect(await head.text()).toBe("");
        const accepted = await request("/_site-data/accepted");
        expect(accepted.status).toBe(202);
        expect(accepted.headers.get("content-type")).toBe("text/plain");
        expect(await accepted.text()).toBe("accepted");
        for (const path of ["/api/payload?a=2", "/api/unknown.json", "/_site-data/peg-summary", "/_site-data/unmapped"]) {
          expect((await request(path)).status).toBe(404);
          expect((await request(path, "HEAD")).status).toBe(404);
          const disallowed = await request(path, "POST");
          expect(disallowed.status).toBe(405);
          expect(disallowed.headers.get("allow")).toBe("GET, HEAD");
        }
        expect((await request("/_site-data/session", "POST")).status).toBe(204);
        const page = await request("/api/");
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("API reference");
        expect(upstream).not.toHaveBeenCalled();
      } finally {
        await Promise.all([close(app.server), close(target)]);
      }
    });
  });

  it.each([
    ["http://127.0.0.1:4173/_next/static/main.js", "continue"],
    ["http://127.0.0.1:4174/_next/static/main.js", "abort"],
    ["http://localhost:4173/", "abort"],
    ["https://api.pharos.watch/api/health", "abort"],
  ] as const)("routes %s with %s", async (url, action) => {
    const route = { request: () => ({ url: () => url }), continue: vi.fn(), abort: vi.fn() };
    await routeLoopbackOnly("http://127.0.0.1:4173", route as unknown as Route);
    expect(route[action]).toHaveBeenCalledOnce();
    expect(route[action === "continue" ? "abort" : "continue"]).not.toHaveBeenCalled();
  });
  it("shifts fixture timestamps relative to the replay clock while keeping offsets intact", () => {
    const shifted = shiftReplayTimestamps({
      updatedAt: 1_796_256_000, prev: 1_796_169_600, expiresAt: 1_796_259_600, sync: 1_699_999_970, unchanged: 42,
    }, 1_800_000_000);
    expect(shifted).toEqual({
      updatedAt: 1_800_000_000, prev: 1_799_913_600, expiresAt: 1_800_003_600, sync: 1_799_999_940, unchanged: 42,
    });
  });
});

const origin = "http://127.0.0.1:4173";
const chunk = "/_next/static/chunks/smoke.js";
const request = (path: string, type: string, { method = "GET", redirectedFrom = null as unknown, fullUrl = origin + path } = {}) => ({
  url: () => fullUrl, resourceType: () => type, method: () => method, failure: () => ({ errorText: "net::ERR_FAILED" }),
  redirectedFrom: () => redirectedFrom,
});
const response = (path: string, type: string, status: number, opts?: Parameters<typeof request>[2]) => ({
  url: () => opts?.fullUrl ?? origin + path, request: () => request(path, type, opts), status: () => status,
});

describe("offline runtime errors", () => {
  it.each([
    ["/_site-data/health?unexpected=1", "fetch", "GET"],
    ["/_site-data/health", "script", "GET"],
    ["/_site-data/health", "image", "GET"],
    ["/_site-data/health", "fetch", "POST"],
  ])("observes the expected GET fetch 503 and rejects %s loaded as %s (%s)", async (path, type, method) => {
    const events = new EventEmitter();
    const runtime = await watchRuntime(events as unknown as Page, origin, new Set(["/_site-data/health"]));
    events.emit("response", response("/_site-data/health", "fetch", 503));
    expect(runtime.observed503s.has("/_site-data/health")).toBe(true);
    expect(() => runtime.assertClean()).not.toThrow();
    events.emit("response", response(path, type, 503, { method }));
    expect(() => runtime.assertClean()).toThrow(`HTTP 503 ${path}`);
  });

  it("rejects redirected cross-origin traffic and element-level asset load errors", async () => {
    const events = new EventEmitter();
    const page = Object.assign(events, {
      goto: async () => response("/", "document", 200),
      evaluate: async () => ["asset load error (link): /_next/static/style.css"],
    }) as unknown as Page;
    const runtime = await watchRuntime(page, origin, new Set());
    events.emit("request", request("/redir", "script", { redirectedFrom: {}, fullUrl: "https://evil.example/a.js" }));
    expect(() => runtime.assertClean()).toThrow("external redirect blocked: https://evil.example/a.js");
    const domEvents = new EventEmitter();
    const domPage = Object.assign(domEvents, {
      goto: async () => response("/", "document", 200),
      evaluate: async () => ["asset load error (link): /_next/static/style.css"],
    }) as unknown as Page;
    const domRuntime = await watchRuntime(domPage, origin, new Set());
    await expect(verifyRoute(domPage, origin, "/", domRuntime)).rejects.toThrow("asset load error (link): /_next/static/style.css");
  });

  it.each([
    ["pageerror", new Error("injected runtime crash"), "pageerror: injected runtime crash"],
    ["console", { text: () => "Hydration failed because the server rendered HTML didn't match" }, "fatal console: Hydration failed"],
    ["requestfailed", request("/_next/static/style.css", "stylesheet"), "request failed /_next/static/style.css: net::ERR_FAILED"],
    ["response", response("/missing-page/", "document", 404), "HTTP 404 /missing-page/"],
    ["response", response(chunk, "script", 404), `HTTP 404 ${chunk}`],
  ])("fails a route check on %s despite a 200 document", async (event, payload, diagnostic) => {
    const events = new EventEmitter();
    const page = Object.assign(events, { goto: async () => {
      events.emit(event, payload);
      return response("/", "document", 200);
    } }) as unknown as Page;
    const runtime = await watchRuntime(page, origin, new Set());
    await expect(verifyRoute(page, origin, "/", runtime)).rejects.toThrow(diagnostic);
  });

  it("collects hydrated flagship DOM landmarks, route layouts, key figures, charts, tables, and text lengths", () => {
    const dom = new JSDOM(`<!doctype html><html><body><main>
      <section id="report-card">Safety score B+</section>
      <section id="reserves">US Treasury bills</section>
      <section id="how-it-breaks">
        <section id="failure-scenario">
          <div aria-label="Key figures">$140B supply</div>
          <div data-route-layout="horizontal">Step 1</div>
          <div data-route-layout="vertical">Step 1</div>
        </section>
      </section>
      <div role="figure"><svg class="recharts-surface"></svg></div>
      <table><tbody><tr><td>Row</td></tr></tbody></table>
      <section id="hidden-sec" hidden><div data-route-layout="hidden">Ignore</div></section>
    </main></body></html>`);
    const prevDoc = globalThis.document;
    const prevStyle = globalThis.getComputedStyle;
    Object.assign(globalThis, { document: dom.window.document, getComputedStyle: dom.window.getComputedStyle });
    try {
      const snapshot = collectRouteDomSnapshot("/stablecoin/usdt-tether/");
      expect(snapshot.route).toBe("/stablecoin/usdt-tether/");
      expect(snapshot.landmarkIds).toEqual(["failure-scenario", "how-it-breaks", "report-card", "reserves"]);
      expect(snapshot.routeLayoutCount).toBe(2);
      expect(snapshot.chartCount).toBe(1);
      expect(snapshot.tableCount).toBe(1);
      expect(snapshot.hasKeyFigures).toBe(true);
      expect(snapshot.landmarkTextLengths["failure-scenario"]).toBeGreaterThan(10);
      expect(snapshot.landmarkTextLengths.main).toBeGreaterThan(snapshot.landmarkTextLengths["failure-scenario"]!);
    } finally {
      Object.assign(globalThis, { document: prevDoc, getComputedStyle: prevStyle });
      dom.window.close();
    }
  });
});
