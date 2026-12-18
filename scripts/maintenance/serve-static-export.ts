#!/usr/bin/env node

import { RETIRED_DIGEST_DATES_PATH, resolveRetiredDigestLocation } from "../../functions/digest/[[path]]";
import { siteSessionHeaders } from "../lib/site-session";
import { SITE_SESSION_EXPIRES_HEADER, SITE_SESSION_BROWSER_TTL_SEC } from "@shared/lib/site-session-token";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { text } from "node:stream/consumers";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { brotliCompress, gzip } from "node:zlib";
import { promisify } from "node:util";
import {
  CSP_INVENTORY_FILE,
  CSP_INVENTORY_MAX_BYTES,
  parseCspInventory,
  type CspInventory,
  addNonceToInlineScripts,
  buildContentSecurityPolicy,
  createCspNonce,
  isTelegramMiniAppPath,
} from "@shared/lib/site-csp.ts";
import canonicalOrder from "@shared/data/stablecoins/canonical-order.json" with { type: "json" };
import origins from "@shared/lib/runtime-origins.json" with { type: "json" };
import { resolveMissingYieldWorkbenchRedirect } from "../../functions/stablecoin/[[path]]";
import { isDirectRun } from "../lib/smoke-runtime.mjs";

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ndjson": "application/x-ndjson; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
};

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const KNOWN_STABLECOIN_IDS = new Set(canonicalOrder);

const COMPRESSIBLE_CONTENT_TYPES = [
  "application/javascript",
  "application/json",
  "application/rss+xml",
  "application/xml",
  "image/svg+xml",
  "text/css",
  "text/csv",
  "text/html",
  "text/plain",
];

function isCompressibleContentType(contentType: string): boolean {
  return COMPRESSIBLE_CONTENT_TYPES.some((candidate) => contentType.startsWith(candidate));
}

function pickAcceptedCompression(acceptEncoding = ""): "br" | "gzip" | null {
  const qualities = new Map<string, number>();
  for (const entry of acceptEncoding.toLowerCase().split(",")) {
    const [coding, ...parameters] = entry.trim().split(";");
    const qualityParameter = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith("q="));
    const quality = qualityParameter === undefined ? 1 : Number(qualityParameter.slice(2));
    qualities.set(coding, Number.isFinite(quality) && quality >= 0 && quality <= 1 ? quality : 0);
  }
  const brotliQuality = qualities.get("br") ?? qualities.get("*") ?? 0;
  const gzipQuality = qualities.get("gzip") ?? qualities.get("*") ?? 0;
  if (brotliQuality > 0 && brotliQuality >= gzipQuality) return "br";
  if (gzipQuality > 0) return "gzip";
  return null;
}

async function maybeCompressStaticBody(
  body: Buffer,
  contentType: string,
  acceptEncoding: string | string[] | undefined,
): Promise<{ body: Buffer; encoding: "br" | "gzip" | null }> {
  if (body.byteLength < 1024 || !isCompressibleContentType(contentType)) {
    return { body, encoding: null };
  }

  const encoding = pickAcceptedCompression(
    Array.isArray(acceptEncoding) ? acceptEncoding.join(", ") : acceptEncoding,
  );
  if (encoding === "br") {
    return { body: await brotliCompressAsync(body), encoding };
  }
  if (encoding === "gzip") {
    return { body: await gzipAsync(body), encoding };
  }
  return { body, encoding: null };
}

const EXCLUDED_PROXY_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

export function resolveStaticFilePath(rootDir: string, requestPathname: string): string {
  const decodedPath = decodeURIComponent(requestPathname);
  const relativePath = decodedPath.replace(/^\/+/, "");
  let candidate = path.resolve(rootDir, relativePath);

  if (decodedPath.endsWith("/")) {
    candidate = path.join(candidate, "index.html");
  } else if (!path.extname(candidate)) {
    candidate = path.join(candidate, "index.html");
  }

  const relativeCandidatePath = path.relative(rootDir, candidate);
  if (relativeCandidatePath.startsWith("..") || path.isAbsolute(relativeCandidatePath)) {
    throw new Error(`Path escapes static export root: ${requestPathname}`);
  }

  return candidate;
}

export function resolveMissingYieldWorkbenchLocation(
  requestUrl: URL,
  knownStablecoinIds: ReadonlySet<string> = KNOWN_STABLECOIN_IDS,
): string | null {
  const location = resolveMissingYieldWorkbenchRedirect(requestUrl, 404, knownStablecoinIds);
  if (!location) return null;

  const target = new URL(location);
  return `${target.pathname}${target.search}${target.hash}`;
}

function buildContentType(filePath: string, requestPathname = ""): string {
  if (requestPathname.startsWith("/feed/") && requestPathname.endsWith(".xml")) {
    return "application/rss+xml; charset=utf-8";
  }
  return CONTENT_TYPES[path.extname(filePath)] ?? "application/octet-stream";
}

function getProxyBaseUrl() {
  const configured = (process.env.STATIC_EXPORT_API_BASE ?? "").trim();
  return configured || origins.apiOrigin;
}

function getSiteProxyBaseUrl() {
  const configured = (process.env.STATIC_EXPORT_SITE_API_BASE ?? "").trim();
  return configured || getProxyBaseUrl();
}

let siteDataResolverPromise: Promise<(pathname: string) => string | null> | undefined;

async function getSiteDataResolver() {
  if (!siteDataResolverPromise) {
    siteDataResolverPromise = import("@shared/lib/site-data-lane.ts").then(
      (module) => module.resolveSiteDataUpstreamPath,
    );
  }
  return siteDataResolverPromise;
}

function getProxyApiKey() {
  return (process.env.STATIC_EXPORT_API_KEY ?? "").trim();
}

async function readRequestBody(req: IncomingMessage, method: string): Promise<Buffer | undefined> {
  if (method === "GET" || method === "HEAD") {
    return undefined;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function buildForwardedRequestHeaders(
  req: IncomingMessage,
  extraHeaders: Record<string, string> = {},
): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const name of ["accept", "content-type", "idempotency-key", "x-pharos-admin"]) {
    const value = req.headers[name];
    if (Array.isArray(value)) {
      forwarded[name] = value.join(", ");
    } else if (value) {
      forwarded[name] = value;
    }
  }
  return {
    Accept: "application/json",
    "User-Agent": "pharos-static-export-smoke/1.0",
    ...forwarded,
    ...extraHeaders,
  };
}

async function proxyApiRequest(
  targetUrl: string,
  method: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<Response> {
  const apiKey = getProxyApiKey();
  return fetch(targetUrl, {
    method,
    headers: {
      ...(apiKey ? { "X-API-Key": apiKey } : {}),
      ...headers,
    },
    body: body as BodyInit | undefined,
  });
}

async function readStaticExportFile(rootDir: string, requestPathname: string) {
  const filePath = resolveStaticFilePath(rootDir, requestPathname);
  const file = await readFile(filePath);
  return { file, filePath };
}

async function sendStaticExportFile(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  { file, filePath, status = 200, contentType: replayContentType }: StaticExportFixture,
  requestPathname: string,
  inventory: Promise<CspInventory | undefined>,
  compress = true,
): Promise<void> {
  const contentType = replayContentType ?? buildContentType(filePath, requestPathname);
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    Vary: "Accept-Encoding",
  };
  let body = file;

  if (contentType.startsWith("text/html")) {
    const nonce = createCspNonce();
    const original = new TextDecoder().decode(file);
    const html = await addNonceToInlineScripts(original, nonce, await inventory);
    body = Buffer.from(html, "utf8");
    headers["Content-Security-Policy"] = buildContentSecurityPolicy(html === original ? undefined : nonce, {
      operatorHost: /^\/admin(?:-api)?(?:\/|$)/.test(requestPathname),
      telegramMiniApp: isTelegramMiniAppPath(requestPathname),
    });
    headers["Cloudflare-CDN-Cache-Control"] = "no-store";
    headers["CDN-Cache-Control"] = "no-store";
    if (isTelegramMiniAppPath(requestPathname)) {
      headers["X-Robots-Tag"] = "noindex, nofollow";
    }
  }

  if (compress) {
    const compressed = await maybeCompressStaticBody(body, contentType, req.headers["accept-encoding"]);
    body = compressed.body;
    if (compressed.encoding) {
      headers["Content-Encoding"] = compressed.encoding;
    }
  }

  res.writeHead(status, {
    ...headers,
    "Content-Length": String(body.byteLength),
  });
  if (method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
}

function isPathEscapeError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Path escapes static export root:");
}

interface StaticExportFixture {
  file: Buffer;
  filePath: string;
  status?: number;
  contentType?: string;
}

export type StaticExportReplayEntry = StaticExportFixture | {
  status: 503;
  body?: string | Buffer;
  contentType?: string;
};

export function createStaticExportServer({
  apiBaseUrl = getProxyBaseUrl(),
  siteApiBaseUrl = getSiteProxyBaseUrl(),
  host = process.env.STATIC_EXPORT_HOST ?? "127.0.0.1",
  port = Number.parseInt(process.env.STATIC_EXPORT_PORT ?? "4173", 10),
  rootDir = path.resolve(process.cwd(), process.env.STATIC_EXPORT_ROOT ?? "out"),
  lighthouseReplay,
  offlineReplay,
  compression = "default",
}: {
  apiBaseUrl?: string;
  siteApiBaseUrl?: string;
  host?: string;
  port?: number;
  rootDir?: string;
  lighthouseReplay?: ReadonlyMap<string, { file: Buffer; filePath: string }>;
  offlineReplay?: ReadonlyMap<string, StaticExportReplayEntry>;
  compression?: "default" | "none";
} = {}) {
  const normalizedRoot = path.resolve(rootDir);
  // Inclusive end reads one extra byte to reject oversized inventories.
  const inventory = text(createReadStream(path.join(normalizedRoot, CSP_INVENTORY_FILE), { end: CSP_INVENTORY_MAX_BYTES }))
    .then(parseCspInventory).catch(() => undefined);
  const replay = offlineReplay ?? lighthouseReplay;
  const compress = compression !== "none";
  const server = createServer(async (req, res) => {
    const requestUrl = new URL(req.url ?? "/", `http://${host}:${port}`);
    const method = req.method ?? "GET";

    if (requestUrl.pathname === `/${CSP_INVENTORY_FILE}`) {
      res.writeHead(404, { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
      res.end();
      return;
    }

    if (method === "POST" && requestUrl.pathname === "/_site-data/session") {
      res.writeHead(204, { [SITE_SESSION_EXPIRES_HEADER]: String(Math.floor(Date.now() / 1000) + SITE_SESSION_BROWSER_TTL_SEC) });
      res.end();
      return;
    }

    const isNestedApiPath = requestUrl.pathname.startsWith("/api/") && requestUrl.pathname !== "/api/";
    const isSiteDataPath = requestUrl.pathname.startsWith("/_site-data/");
    const canServeStaticMethod = method === "GET" || method === "HEAD";

    if (replay && (isNestedApiPath || isSiteDataPath || /^\/safety-scores\/map\.(webp|png)$/.test(requestUrl.pathname))) {
      const entry = canServeStaticMethod && replay.get(requestUrl.pathname + requestUrl.search);
      if (!entry) {
        res.writeHead(canServeStaticMethod ? 404 : 405, canServeStaticMethod ? undefined : { Allow: "GET, HEAD" });
        res.end();
      } else if ("file" in entry) {
        await sendStaticExportFile(req, res, method, entry, requestUrl.pathname, inventory, compress);
      } else {
        res.writeHead(entry.status, { "Content-Type": entry.contentType ?? CONTENT_TYPES[".txt"] });
        res.end(method === "HEAD" ? undefined : entry.body);
      }
      return;
    }

    if (isNestedApiPath && canServeStaticMethod) {
      try {
        const staticFile = await readStaticExportFile(normalizedRoot, requestUrl.pathname);
        await sendStaticExportFile(req, res, method, staticFile, requestUrl.pathname, inventory, compress);
        return;
      } catch (error) {
        if (isPathEscapeError(error)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden");
          return;
        }
      }
    }

    if (isNestedApiPath || isSiteDataPath) {
      if (isSiteDataPath && !canServeStaticMethod) {
        res.writeHead(405, { Allow: "GET, HEAD" });
        res.end();
        return;
      }

      try {
        const resolveSiteDataUpstreamPath = isSiteDataPath ? await getSiteDataResolver() : null;
        const upstreamPath = isSiteDataPath
          ? resolveSiteDataUpstreamPath!(requestUrl.pathname)
          : requestUrl.pathname;
        if (!upstreamPath) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }

        const siteProxySecret = (process.env.STATIC_EXPORT_SITE_API_SHARED_SECRET ?? "").trim();
        const proxyHeaders = buildForwardedRequestHeaders(
          req,
          isSiteDataPath && siteProxySecret
            ? { "X-Pharos-Site-Proxy-Secret": siteProxySecret, ...await siteSessionHeaders(`${siteApiBaseUrl}${upstreamPath}${requestUrl.search}`) } : {},
        );
        const requestBody = await readRequestBody(req, method);
        const upstream = await proxyApiRequest(
          `${isSiteDataPath ? siteApiBaseUrl : apiBaseUrl}${upstreamPath}${requestUrl.search}`,
          method,
          proxyHeaders,
          requestBody,
        );
        const body = method === "HEAD" ? null : Buffer.from(await upstream.arrayBuffer());
        const headers: Record<string, string> = {};

        for (const [key, value] of upstream.headers) {
          if (EXCLUDED_PROXY_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
          headers[key] = value;
        }

        if (body) {
          headers["Content-Length"] = String(body.byteLength);
        }

        res.writeHead(upstream.status, headers);
        if (body) {
          res.end(body);
        } else {
          res.end();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown proxy failure";
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Proxy request failed: ${message}`);
      }
      return;
    }

    if (!canServeStaticMethod) {
      res.writeHead(405, { Allow: "GET, HEAD" });
      res.end();
      return;
    }

    const retiredDigestLocation = await resolveRetiredDigestLocation(requestUrl, async () =>
      JSON.parse(await readFile(path.join(normalizedRoot, RETIRED_DIGEST_DATES_PATH), "utf8")),
    );
    if (retiredDigestLocation) {
      res.writeHead(302, { Location: retiredDigestLocation });
      res.end();
      return;
    }

    try {
      const staticFile = await readStaticExportFile(normalizedRoot, requestUrl.pathname);
      await sendStaticExportFile(req, res, method, staticFile, requestUrl.pathname, inventory, compress);
      return;
    } catch (error) {
      if (isPathEscapeError(error)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      const redirectLocation = resolveMissingYieldWorkbenchLocation(requestUrl);
      if (redirectLocation) {
        res.writeHead(302, {
          "Cache-Control": "no-store",
          Location: redirectLocation,
        });
        res.end();
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
  });

  return {
    host,
    listen() {
      return new Promise<typeof server>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve(server);
        });
      });
    },
    port,
    rootDir: normalizedRoot,
    siteApiBaseUrl,
    server,
  };
}

async function main(): Promise<void> {
  const app = createStaticExportServer();
  await app.listen();
  console.log(
    `[serve-static-export] Serving ${app.rootDir} on http://${app.host}:${app.port} with /api proxy ${getProxyBaseUrl()} and /_site-data proxy ${getSiteProxyBaseUrl()}`,
  );
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(`[serve-static-export] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
