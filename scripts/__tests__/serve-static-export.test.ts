import { createServer, get, type Server } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseReleaseSaltManifest } from "@shared/lib/site-csp";

import { externalizeHtmlInlineScripts, markExportScripts } from "../maintenance/mark-export-scripts";
import { createStaticExportServer } from "../maintenance/serve-static-export";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((res, rej) => s.close((e) => (e ? rej(e) : res())))));
  await Promise.all(roots.splice(0).map((r) => rm(r, { force: true, recursive: true })));
  vi.unstubAllEnvs();
});

async function makeRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pharos-static-export-"));
  roots.push(root);
  return root;
}

async function listen(server: Server) {
  await new Promise<void>((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", () => { server.off("error", rej); res(); }));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

const listenJson = (payload: (req: IncomingMessage) => unknown) => listen(createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload(req)));
}));

async function startExport(rootDir: string, overrides: Parameters<typeof createStaticExportServer>[0] = {}) {
  return listen(createStaticExportServer({ port: 0, rootDir, apiBaseUrl: "http://127.0.0.1:1", ...overrides }).server);
}

function rawGet(baseUrl: string, requestPath: string, encoding = "identity") {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    get(`${baseUrl}${requestPath}`, { headers: { "Accept-Encoding": encoding } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

function directive(csp: string, name: string): string {
  return csp.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `)) ?? "";
}

describe("serve-static-export", () => {
  it.each([
    ["/digest/2026-10-31/", "/digest/#date=2026-10-31", 301],
    ["/digest/2026-11-01/?ref=x", "/digest/?ref=x#date=2026-11-01", 301],
    ["/stablecoin/usdc-circle/yield/?sources=a", "/yield/coin/?sources=a&id=usdc-circle", 302],
  ])("redirects %s on the assigned local port", async (route, location, expectedStatus) => {
    const root = await makeRoot();
    await mkdir(path.join(root, "digest"));
    await writeFile(path.join(root, "digest/retired-dates.json"), '["2026-10-31","2026-11-01"]');
    const base = await startExport(root);
    const res = await fetch(`${base}${route}`, { redirect: "manual" });
    expect(res.status).toBe(expectedStatus);
    expect(res.headers.get("Location")).toBe(location);
  });

  it("externalizes inline scripts, preserves JSON blocks, deduplicates shared scripts, and rejects bad markup", () => {
    const assets = new Map<string, string>();
    const theme = '((e)=>{e.classList.add("dark")})(document.documentElement)';
    const ld = '<script type="application/ld+json">{"@type":"WebSite"}</script>';
    const boot = '<script type="application/json" id="pharos-home-data-bootstrap">{"route":"/"}</script>';
    const first = externalizeHtmlInlineScripts(`<!doctype html><html><head><meta charset="utf-8"><script>${theme}</script></head><body>${ld}${boot}<div hidden id="S:0">x</div><script>$RC=function(){}</script><script>self.__next_f.push([1,"a"])</script><script>self.__next_f.push([1,"b"])</script></body></html>`, assets);
    expect(first.externalizedCount).toBe(4);
    expect(first.html).toContain(ld + boot);
    expect(first.html).toMatch(/<meta charset="utf-8"><link rel="preload" as="script" href="(\/_next\/static\/inline\/[a-f0-9]{20}\.js)"\/><script src="\1"><\/script><\/head>/);
    expect(first.html).toMatch(/<div hidden id="S:0">x<\/div><script src="\/_next\/static\/inline\/[a-f0-9]{20}\.js"><\/script><\/body>/);
    expect(assets.size).toBe(2);
    expect(externalizeHtmlInlineScripts(`<!doctype html><html><head><script>${theme}</script></head><body><script>self.__next_f.push([1,"c"])</script></body></html>`, assets).externalizedCount).toBe(2);
    expect(assets.size).toBe(3);
    for (const tag of ["template", "textarea", "noscript"]) expect(externalizeHtmlInlineScripts(`<${tag}><script>1</script></${tag}>`, new Map()).externalizedCount).toBe(0);
    for (const html of ["<script>", "<script NONCE></script>", "<script src=a src=b></script>", '<script type="module">1</script>']) expect(() => externalizeHtmlInlineScripts(html, new Map())).toThrow();
  });

  it("produces 100% byte-identical out/ files and releaseSalt across 1 vs 4 workers while enforcing CSP inside workers", async () => {
    const root1 = await makeRoot();
    const root4 = await makeRoot();
    const theme = '((e)=>{e.classList.add("dark")})(document.documentElement)';
    const pages: Array<[string, string]> = Array.from({ length: 12 }, (_, index) => {
      const padding = "x".repeat((index + 1) * 350);
      return [
        `route-${String(index).padStart(2, "0")}/index.html`,
        `<!doctype html><html><head><meta charset="utf-8"><script>${theme}</script></head><body><main>${padding}</main><script>$RC=function(){return ${index}}</script><script>self.__next_f.push([1,"p-${index}"])</script></body></html>`,
      ];
    });
    const extraFiles: Array<[string, string]> = [
      ["route-00/index.md", "# Route 00\n"],
      ["_headers", "/*\n  X-Test: parity\n"],
      ["__pharos_release.json", '{"release":"parity"}\n'],
    ];

    for (const root of [root1, root4]) {
      for (const [rel, content] of [...pages, ...extraFiles]) {
        await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
        await writeFile(path.join(root, rel), content, "utf8");
      }
    }

    const res1 = await markExportScripts(root1, { workers: 1 });
    const res4 = await markExportScripts(root4, { workers: 4 });
    expect(res4).toEqual(res1);

    const { readdir } = await import("node:fs/promises");
    const list1 = (await readdir(root1, { recursive: true })).sort();
    const list4 = (await readdir(root4, { recursive: true })).sort();
    expect(list4).toEqual(list1);

    for (const rel of list1) {
      const full1 = path.join(root1, rel);
      const full4 = path.join(root4, rel);
      const buf1 = await readFile(full1).catch(() => null);
      const buf4 = await readFile(full4).catch(() => null);
      if (buf1 === null && buf4 === null) continue;
      expect(buf1 && buf4 && buf1.equals(buf4), `byte mismatch for ${rel}`).toBe(true);
    }

    // Strict CSP check must still reject invalid inline scripts inside multi-worker batches.
    const badRoot = await makeRoot();
    for (let index = 0; index < 8; index += 1) {
      const dir = path.join(badRoot, `p-${index}`);
      await mkdir(dir, { recursive: true });
      const html = index === 5
        ? '<!doctype html><html><body><script type="module">alert(1)</script></body></html>'
        : `<!doctype html><html><body><script>self.__next_f.push([${index}])</script></body></html>`;
      await writeFile(path.join(dir, "index.html"), html, "utf8");
    }
    await expect(markExportScripts(badRoot, { workers: 4 })).rejects.toThrow("Unsupported inline script type: module");
  });

  it("serves Mini App HTML with static Telegram CSP and writes v2 releaseSalt manifest", async () => {
    const root = await makeRoot();
    const app = path.join(root, "pharoswatchbot", "app");
    await mkdir(app, { recursive: true });
    await writeFile(path.join(app, "index.html"), "<html><body>🌊é<script>self.__next_f.push([0])</script></body></html>");
    const { releaseSalt } = await markExportScripts(root);
    expect(parseReleaseSaltManifest(await readFile(path.join(root, "__pharos_csp.json"), "utf8")).releaseSalt).toBe(releaseSalt);
    await writeFile(path.join(app, "index.md"), "# Updated MD");
    const afterMd = (await markExportScripts(root)).releaseSalt;
    await writeFile(path.join(root, "_headers"), "/*\n  X-Test: 1\n");
    const afterHeaders = (await markExportScripts(root)).releaseSalt;
    vi.stubEnv("GITHUB_SHA", "f".repeat(40));
    expect(new Set([releaseSalt, afterMd, afterHeaders, (await markExportScripts(root)).releaseSalt]).size).toBe(4);
    const baseUrl = await startExport(root);
    const res = await fetch(`${baseUrl}/pharoswatchbot/app/`);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    const body = await res.text();
    expect([res.status, res.headers.get("X-Robots-Tag")]).toEqual([200, "noindex, nofollow"]);
    expect(csp).toContain("https://telegram.org/js/telegram-web-app.js");
    expect(csp).toContain("frame-ancestors https://telegram.org https://*.telegram.org");
    expect(csp).not.toContain("nonce-");
    const scriptPath = body.match(/🌊é<script src="(\/_next\/static\/inline\/[a-f0-9]{20}\.js)"><\/script><\/body>/)?.[1];
    expect(scriptPath).toBeTruthy();
    expect(await (await fetch(`${baseUrl}${scriptPath}`)).text()).toBe("self.__next_f.push([0])");
  });

  it("allows analytics image beacons in local static-export CSP", async () => {
    const root = await makeRoot();
    await writeFile(path.join(root, "index.html"), "<html><script>1</script></html>");
    const baseUrl = await startExport(root);
    const res = await fetch(`${baseUrl}/`);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    const imgSrc = directive(csp, "img-src");
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("nonce=");
    expect(imgSrc).toContain("https://www.googletagmanager.com");
    expect(imgSrc).toContain("https://*.googletagmanager.com");
  });

  it.each([
    { requestPath: "/api/peg-summary?range=7d", adminHeader: null },
    { requestPath: "/api/api-keys/audit-log?limit=1", adminHeader: "1" },
  ])("proxies nested $requestPath with its admin header", async ({ requestPath, adminHeader }) => {
    const upstream = await listenJson((req) => ({ url: req.url, adminHeader: req.headers["x-pharos-admin"] ?? null }));
    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstream });
    const res = await fetch(`${baseUrl}${requestPath}`, {
      headers: adminHeader ? { "X-Pharos-Admin": adminHeader } : {},
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ url: requestPath, adminHeader });
  });

  it("proxies allowlisted /_site-data paths to their API upstream paths", async () => {
    const upstream = await listenJson((req) => ({ url: req.url, siteSecret: req.headers["x-pharos-site-proxy-secret"] ?? null }));
    const baseUrl = await startExport(await makeRoot(), { siteApiBaseUrl: upstream });
    vi.stubEnv("STATIC_EXPORT_SITE_API_SHARED_SECRET", "site-secret");
    const res = await fetch(`${baseUrl}/_site-data/stablecoins?limit=1`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ url: "/api/stablecoins?limit=1", siteSecret: "site-secret" });
  });

  it("proxies POST bodies and headers for public write endpoints", async () => {
    const upstream = await listen(createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", (c) => { body += c; }).on("end", () => {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "X-Upstream-Method": req.method ?? "" });
        res.end(JSON.stringify({ method: req.method, url: req.url, contentType: req.headers["content-type"], body }));
      });
    }));
    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstream });
    for (const url of ["/api/donor-key-claims", "/api/feedback"]) {
      const r = await fetch(`${baseUrl}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not-json" });
      expect(r.status).toBe(400);
      await expect(r.json()).resolves.toEqual({ method: "POST", url, contentType: "application/json", body: "{not-json" });
    }
  });

  it("refuses encoded traversal and unallowlisted site data without contacting upstream", async () => {
    let requests = 0;
    const upstream = await listen(createServer((_req, res) => { requests++; res.end("unexpected"); }));
    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstream, siteApiBaseUrl: upstream });
    for (const requestPath of ["/..%2fsecret.txt", "/api/..%2f..%2fsecret.txt"]) {
      expect((await rawGet(baseUrl, requestPath)).status).toBe(403);
    }
    expect((await rawGet(baseUrl, "/_site-data/not-allowlisted")).status).toBe(404);
    expect(requests).toBe(0);
  });

  it("emulates the session bootstrap locally without proxying", () => {
    const { server } = createStaticExportServer();
    const response = { writeHead: vi.fn(), end: vi.fn() };
    server.emit("request", { method: "POST", url: "/_site-data/session" }, response);
    expect(response.writeHead).toHaveBeenCalledWith(204, { "X-Pharos-Session-Expires": expect.stringMatching(/^\d+$/) });
    expect(response.end).toHaveBeenCalledWith();
  });

  it("refuses POST to static and site-data routes", async () => {
    const baseUrl = await startExport(await makeRoot());
    for (const requestPath of ["/", "/_site-data/stablecoins"]) {
      const res = await fetch(`${baseUrl}${requestPath}`, { method: "POST" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  it("returns 502 when the upstream terminates the connection", async () => {
    const upstream = await listen(createServer((req) => req.socket.destroy()));
    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstream });
    expect((await fetch(`${baseUrl}/api/peg-summary`)).status).toBe(502);
  });
});
