import { createServer, get, type Server } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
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
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function makeRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pharos-static-export-"));
  roots.push(root);
  return root;
}

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Server did not bind to a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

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
  return (
    csp
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name} `)) ?? ""
  );
}

describe("serve-static-export", () => {

  it.each([
    ["/digest/2026-10-31/", "/digest/#date=2026-10-31"],
    ["/digest/2026-11-01/?ref=x", "/digest/?ref=x#date=2026-11-01"],
    ["/stablecoin/usdc-circle/yield/?sources=a", "/yield/coin/?sources=a&id=usdc-circle"],
  ])("redirects %s on the assigned local port", async (route, location) => {
    const root = await makeRoot();
    await mkdir(path.join(root, "digest"));
    await writeFile(path.join(root, "digest/retired-dates.json"), '["2026-10-31","2026-11-01"]');
    const base = await startExport(root);
    const response = await fetch(`${base}${route}`, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(location);
  });

  it("externalizes inline scripts, preserves JSON blocks, deduplicates shared scripts, and rejects bad markup", () => {
    const assets = new Map<string, string>();
    const theme = '((e)=>{e.classList.add("dark")})(document.documentElement)';
    const ld = '<script type="application/ld+json">{"@type":"WebSite"}</script>';
    const boot = '<script type="application/json" id="pharos-home-data-bootstrap">{"route":"/"}</script>';
    const first = externalizeHtmlInlineScripts(`<!doctype html><html><head><script>${theme}</script></head><body>${ld}${boot}<div hidden id="S:0">x</div><script>$RC=function(){}</script><script>self.__next_f.push([1,"a"])</script><script>self.__next_f.push([1,"b"])</script></body></html>`, assets);
    expect(first.externalizedCount).toBe(4);
    expect(first.html).toContain(ld + boot);
    expect(first.html).toMatch(/<head><script src="\/_next\/static\/inline\/[a-f0-9]{20}\.js"><\/script><\/head>/);
    expect(first.html).toMatch(/<div hidden id="S:0">x<\/div><script src="\/_next\/static\/inline\/[a-f0-9]{20}\.js"><\/script><\/body>/);
    expect(assets.size).toBe(2);
    expect(externalizeHtmlInlineScripts(`<!doctype html><html><head><script>${theme}</script></head><body><script>self.__next_f.push([1,"c"])</script></body></html>`, assets).externalizedCount).toBe(2);
    expect(assets.size).toBe(3);
    for (const tag of ["template", "textarea", "noscript"]) expect(externalizeHtmlInlineScripts(`<${tag}><script>1</script></${tag}>`, new Map()).externalizedCount).toBe(0);
    for (const html of ["<script>", "<script NONCE></script>", "<script src=a src=b></script>", '<script type="module">1</script>']) expect(() => externalizeHtmlInlineScripts(html, new Map())).toThrow();
  });

  it("serves Mini App HTML with static Telegram CSP and writes v2 releaseSalt manifest", async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, "pharoswatchbot", "app"), { recursive: true });
    await writeFile(path.join(root, "pharoswatchbot", "app", "index.html"), "<html><body>🌊é<script>self.__next_f.push([0])</script></body></html>");
    const { releaseSalt } = await markExportScripts(root);
    expect(parseReleaseSaltManifest(await readFile(path.join(root, "__pharos_csp.json"), "utf8")).releaseSalt).toBe(releaseSalt);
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

    const response = await fetch(`${baseUrl}/`);
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    const imgSrc = directive(csp, "img-src");

    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("nonce=");
    expect(imgSrc).toContain("https://www.googletagmanager.com");
    expect(imgSrc).toContain("https://*.googletagmanager.com");
  });

  it.each([
    { requestPath: "/api/peg-summary?range=7d", adminHeader: null },
    { requestPath: "/api/api-keys/audit-log?limit=1", adminHeader: "1" },
  ])("proxies nested $requestPath with its admin header", async ({ requestPath, adminHeader }) => {
    const upstreamBaseUrl = await listen(createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ url: req.url, adminHeader: req.headers["x-pharos-admin"] ?? null }));
    }));
    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstreamBaseUrl });
    const response = await fetch(`${baseUrl}${requestPath}`, {
      headers: adminHeader ? { "X-Pharos-Admin": adminHeader } : {},
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ url: requestPath, adminHeader });
  });

  it("proxies allowlisted /_site-data paths to their API upstream paths", async () => {
    const upstream = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          url: req.url,
          siteSecret: req.headers["x-pharos-site-proxy-secret"] ?? null,
        }),
      );
    });
    const upstreamBaseUrl = await listen(upstream);

    const baseUrl = await startExport(await makeRoot(), { siteApiBaseUrl: upstreamBaseUrl });
    const previousSecret = process.env.STATIC_EXPORT_SITE_API_SHARED_SECRET;
    process.env.STATIC_EXPORT_SITE_API_SHARED_SECRET = "site-secret";

    try {
      const response = await fetch(`${baseUrl}/_site-data/stablecoins?limit=1`);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        url: "/api/stablecoins?limit=1",
        siteSecret: "site-secret",
      });
    } finally {
      if (previousSecret == null) {
        delete process.env.STATIC_EXPORT_SITE_API_SHARED_SECRET;
      } else {
        process.env.STATIC_EXPORT_SITE_API_SHARED_SECRET = previousSecret;
      }
    }
  });

  it("proxies POST bodies and headers for public write endpoints", async () => {
    const upstream = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        res.writeHead(400, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Upstream-Method": req.method ?? "",
        });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            contentType: req.headers["content-type"],
            body,
          }),
        );
      });
    });
    const upstreamBaseUrl = await listen(upstream);

    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstreamBaseUrl });

    const claimResponse = await fetch(`${baseUrl}/api/donor-key-claims`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    const feedbackResponse = await fetch(`${baseUrl}/api/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });

    expect(claimResponse.status).toBe(400);
    await expect(claimResponse.json()).resolves.toEqual({
      method: "POST",
      url: "/api/donor-key-claims",
      contentType: "application/json",
      body: "{not-json",
    });
    expect(feedbackResponse.status).toBe(400);
    await expect(feedbackResponse.json()).resolves.toEqual({
      method: "POST",
      url: "/api/feedback",
      contentType: "application/json",
      body: "{not-json",
    });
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
      const response = await fetch(`${baseUrl}${requestPath}`, { method: "POST" });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  it("returns 502 when the upstream terminates the connection", async () => {
    const upstream = await listen(createServer((req) => req.socket.destroy()));
    const baseUrl = await startExport(await makeRoot(), { apiBaseUrl: upstream });
    expect((await fetch(`${baseUrl}/api/peg-summary`)).status).toBe(502);
  });

});
