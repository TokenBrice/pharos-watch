import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { HomepageSnapshotSchema } from "@shared/types/homepage";
import { ReportCardsV9TableResponseSchema } from "@shared/types/report-cards-v9-projections";
import { StablecoinListResponseSchema, StablecoinMcapsResponseSchema } from "@shared/types/supply";

import {
  assertHeroRequest,
  assertReplayDataRequests,
  createLighthouseChildEnv,
  loadSafetyScoresReplay,
  lcpElement,
  printScoreSummary,
} from "../maintenance/lighthouse-static-export";
import { createStaticExportServer } from "../maintenance/serve-static-export";

describe("createLighthouseChildEnv", () => {
  it("passes only runtime essentials to npx and omits loaded secrets", () => {
    const env = createLighthouseChildEnv({
      CHROME_PATH: "/usr/bin/chromium",
      LIGHTHOUSE_PACKAGE: "malicious-lighthouse",
      PATH: "/usr/bin",
      PHAROS_API_KEY: "secret",
      SITE_PROXY_SHARED_SECRET: "secret",
      STATIC_EXPORT_HOST: "127.0.0.1",
    });

    expect(env).toEqual({
      CHROME_PATH: "/usr/bin/chromium",
      PATH: "/usr/bin",
    });
  });
});

describe("Lighthouse step summary", () => {
  const directories: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });
  it("records measured scores and the threshold before reporting a below-threshold failure", () => {
    const directory = mkdtempSync(join(tmpdir(), "lighthouse-summary-"));
    directories.push(directory);
    const summary = join(directory, "summary.md");
    vi.stubEnv("GITHUB_STEP_SUMMARY", summary);
    expect(() => printScoreSummary({
      categories: { performance: { score: 0.6 } },
      audits: {
        "largest-contentful-paint": { displayValue: "4.2 s", numericValue: 4200 },
        "lcp-breakdown-insight": { details: { items: [{ type: "node", selector: "picture > img" }] } },
        "total-blocking-time": { displayValue: "150 ms", numericValue: 150 },
      },
    }, "/stablecoin/usdc-circle/", 70, "devtools", "mobile")).toThrow("score 60 is below threshold 70");
    const markdown = readFileSync(summary, "utf8");
    for (const row of ["| Score | 60 |", "| LCP | 4.2 s | fail (≤ 2500) |", "picture &#62; img",
      "| TBT | 150 ms | pass (≤ 200) |", "| CLS | unknown | unknown |", "score threshold: 70"]) {
      expect(markdown).toContain(row);
    }
  });
});

describe("Safety Scores Lighthouse replay", () => {
  it("serves admitted API shapes and both WebPs while rejecting the PNG fallback", async () => {
    const app = createStaticExportServer({ port: 0, lighthouseReplay: await loadSafetyScoresReplay(),
      apiBaseUrl: "http://127.0.0.1:1", siteApiBaseUrl: "http://127.0.0.1:1" });
    const server = await app.listen();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const [path, width, height, minimumBytes] of [
        ["/safety-scores/map.webp?w=400", 400, 225, 10_000],
        ["/safety-scores/map.webp", 800, 450, 35_000],
      ] as const) {
        const response = await fetch(base + path);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/webp");
        const buffer = Buffer.from(await response.arrayBuffer());
        expect(buffer.length).toBeGreaterThan(minimumBytes);
        expect((await sharp(buffer).raw().toBuffer({ resolveWithObject: true })).info).toMatchObject({ width, height });
      }
      for (const [path, schema] of [
        ["/api/report-cards/v9-table", ReportCardsV9TableResponseSchema],
        ["/_site-data/stablecoins", StablecoinListResponseSchema],
        ["/_site-data/stablecoin-mcaps", StablecoinMcapsResponseSchema],
        ["/_site-data/homepage-snapshot", HomepageSnapshotSchema],
      ] as const) {
        const response = await fetch(base + path);
        expect(response.status).toBe(200);
        expect(schema.safeParse(await response.json()).success).toBe(true);
      }
      for (const path of ["/safety-scores/map.png", "/safety-scores/map.webp?w=800", "/api/report-cards/v9-table?raw=1", "/_site-data/health"]) {
        expect((await fetch(base + path)).status).toBe(404);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses the measured trace candidate when the original LCP node was removed", () => {
    const report = { categories: { performance: { score: 1 } },
      audits: { metrics: { details: { items: [{ observedLargestContentfulPaintTs: 200 }] } } } };
    expect(lcpElement(report, [
      { name: "LargestImagePaint::Candidate", ts: 199, args: { frame: "main", data: { DOMNodeId: 12, imageUrl: "/safety-scores/map.webp?w=400" } } },
      { name: "largestContentfulPaint::Candidate", ts: 200, args: { frame: "main", data: { nodeId: 12, nodeName: "IMG" } } },
      { name: "largestContentfulPaint::Candidate", ts: 210, args: { frame: "other", data: { nodeId: 19, nodeName: "P" } } },
    ])).toBe("IMG (/safety-scores/map.webp?w=400)");
  });

  it("requires complete image and replay data responses in the measured run", () => {
    const base = "http://localhost:4173";
    const page = base + "/safety-scores/";
    const url = base + "/safety-scores/map.webp?w=400";
    const request = { url, statusCode: 200, finished: true, resourceSize: 12_896, mimeType: "image/webp" };
    const items = [request, ...["/_site-data/report-cards/v9-table", "/_site-data/stablecoin-mcaps"]
      .map((path) => ({ ...request, url: base + path }))];
    const report = { categories: { performance: { score: 1 } },
      audits: { "network-requests": { details: { items } } } };
    expect(() => assertReplayDataRequests(report, page)).not.toThrow();
    items[2].statusCode = 503;
    expect(() => assertReplayDataRequests(report, page)).toThrow("/_site-data/stablecoin-mcaps");
    expect(assertHeroRequest(report, page, "mobile")).toBe(url);
    expect(() => assertHeroRequest(report, page, "desktop")).toThrow("was not requested");
    request.statusCode = 404;
    items.push({ ...request, url: base + "/safety-scores/map.png", statusCode: 200 });
    expect(() => assertHeroRequest(report, page, "mobile")).toThrow("HTTP 404");
  });
});
