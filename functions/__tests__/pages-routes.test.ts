import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import routes from "../../public/_routes.json";
import { findPublicAssetGaps, findSiteHeaderDrift, invokesPagesFunctions } from "../../scripts/ci/check-site-csp-sync";

const headersFile = readFileSync(resolve(process.cwd(), "public/_headers"), "utf8");
const redirectsFile = readFileSync(resolve(process.cwd(), "public/_redirects"), "utf8");

const invokesFunctions = (path: string) => invokesPagesFunctions(path, routes);

function activeRedirectLines(): string[] {
  return redirectsFile
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function effectiveRedirect(path: string) {
  for (const line of activeRedirectLines()) {
    const [source, target, status] = line.split(/\s+/);
    const wildcard = source.indexOf("*");
    if (source === path || (wildcard >= 0 && path.startsWith(source.slice(0, wildcard)))) {
      return { target: target.replace(":splat", wildcard < 0 ? "" : path.slice(wildcard)), status: Number(status) };
    }
  }
  return null;
}

describe("Pages function routes", () => {
  it("routes document responses through middleware so nonce CSP is applied", () => {
    expect(routes.include).toContain("/*");
  });

  it("does not exclude static HTML route families from middleware nonce handling", () => {
    for (const path of ["/chains/*", "/stablecoin/*", "/stablecoins/*", "/compare/*", "/docs/*", "/methodology/*"]) {
      expect(routes.exclude).not.toContain(path);
    }
  });

  it("stays within the Pages invocation-rule limits", () => {
    const rules = [...routes.include, ...routes.exclude];
    expect(rules.length).toBeLessThanOrEqual(100);
    expect(rules.every((rule) => rule.startsWith("/") && rule.length <= 100)).toBe(true);
  });

  it.each([
    "/index.txt",
    "/__next._tree.txt",
    "/__next._head.txt",
    "/stablecoin/usyc-hashnote/index.txt",
    "/stablecoin/usyc-hashnote/__next._tree.txt",
    "/stablecoin/usyc-hashnote/yield/index.txt",
    "/api/index.txt",
    "/api/__next._tree.txt",
    "/api/__next._head.txt",
    "/critical-css-loader.js",
    "/data-bootstrap.js",
    "/portfolio-bootstrap.js",
    "/media/defi-dad.jpg",
    "/openapi.json",
    "/datasets/scores-latest/latest.csv",
    "/datasets/stablecoin-cemetery.json",
  ])("serves public static asset %s without Functions", (path) => {
    expect(invokesFunctions(path)).toBe(false);
  });

  it.each([
    "/",
    "/stablecoin/usyc-hashnote/",
    "/stablecoin/237/",
    "/stablecoin/usyc-hashnote/yield/",
    "/api/",
    "/api/admin/status",
    "/api/admin/index.txt",
    "/api/other.txt",
    "/__nextX_tree.txt",
    "/admin",
    "/admin/",
    "/admin/index.txt",
    "/admin/__next._tree.txt",
    "/admin-api/",
    "/admin-api/index.txt",
    "/admin-api/__next._tree.txt",
    "/safety-scores/map.png",
    "/safety-scores/map.webp",
    "/safety-scores/map.json",
    "/social-posts/2026-10-18.png",
    "/social-posts/2026-10-18.json",
    "/selector-snapshot/example",
    "/datasets/scores-latest/2026-12-01.json",
    "/_site-data/selector-snapshot",
    "/og/v2/example.png",
    "/share/scorecard/example.png",
    "/digest/2026-10-18",
    "/blog/safety-score-v10/",
  ])("retains middleware, redirects or Function-backed handling for %s", (path) => {
    expect(invokesFunctions(path)).toBe(true);
  });

  it("reports public files without an invocation exclusion or cache rule", () => {
    const headers = "/*\n  Cache-Control: no-cache\n/a/*.png\n  Cache-Control: public\n";
    expect(findPublicAssetGaps(["/a/x.png", "/a/x.svg", "/b.png", "/_headers"], { include: ["/*"], exclude: ["/a/*"] }, headers)).toEqual([
      "/a/x.svg: add a Cache-Control rule to public/_headers",
      "/b.png: add an exclude rule to public/_routes.json",
      "/b.png: add a Cache-Control rule to public/_headers",
    ]);
    expect(findPublicAssetGaps(["/datasets/scores-latest/2026-12-01.json"], { include: ["/*"], exclude: ["/datasets/*"] }, headersFile)).toEqual([
      "/datasets/scores-latest/2026-12-01.json: remove the exclude rule from public/_routes.json",
    ]);
  });
});

describe("Pages static headers", () => {
  it("rejects HSTS overrides and missing or unexpected noindex HTML prefixes", () => {
    expect(findSiteHeaderDrift(headersFile)).toEqual([]);
    for (const changed of [
      headersFile.replace("63072000", "31536000"),
      headersFile + "\n/admin/*\n  ! Strict-Transport-Security",
      headersFile.replace("/portfolio/*", "/portfolios/*"),
      headersFile.replace("/yield/coin/\n  X-Robots-Tag: noindex, follow", "/yield/coin/"),
      headersFile + "\n/extra/*\n  X-Robots-Tag: noindex, follow",
    ]) expect(findSiteHeaderDrift(changed).length).toBeGreaterThan(0);
  });

  it("requires the shared HSTS import and one direct use in each API header set", () => {
    const cors = readFileSync("worker/src/handlers/http/cors.ts", "utf8");
    const assignment = '"Strict-Transport-Security": SITE_HSTS,';
    for (const changed of [
      cors.replace("@shared/lib/site-csp", "./local-policy"),
      cors.replace("import { SITE_HSTS }", "import { OTHER as SITE_HSTS }"),
      cors.replace(assignment, '"Strict-Transport-Security": "max-age=31536000; includeSubDomains",'),
      cors.replace(assignment, ""),
      cors.replace(assignment, assignment + assignment),
      cors.replace("function mcpCorsHeaders(", "function anotherPolicy("),
    ]) {
      const source = ts.createSourceFile("cors.ts", changed, ts.ScriptTarget.Latest, true);
      expect(findSiteHeaderDrift(headersFile, source)).toEqual(expect.arrayContaining([expect.stringContaining("HSTS")]));
    }
  });

  it("keeps private operator HTML out of the static fallback cache", () => {
    expect(headersFile).toContain(
      "/admin/*\n  X-Robots-Tag: noindex, nofollow\n  ! Cache-Control\n  Cache-Control: private, no-store",
    );
    expect(headersFile).toContain(
      "/admin-api/*\n  X-Robots-Tag: noindex, nofollow\n  ! Cache-Control\n  Cache-Control: private, no-store",
    );
  });

  it("keeps chain route HTML out of immutable asset cache rules", () => {
    expect(headersFile).not.toMatch(/^\/chains\/\*\s*$/m);
    expect(headersFile).toContain(
      "/chains/*.png\n  ! Cache-Control\n  Cache-Control: public, max-age=604800, immutable",
    );
    expect(headersFile).toContain(
      "/chains/*.svg\n  ! Cache-Control\n  Cache-Control: public, max-age=604800, immutable",
    );
  });

});

describe("Pages legacy redirects", () => {
  it.each([
    ["/report-cards", "/safety-scores/"],
    ["/report-cards/usdc/", "/safety-scores/"],
    ["/risk-lab/", "/safety-scores/"],
    ["/stability-index-alt", "/stability-index/"],
    ["/mica", "/compliance/mica/"],
    ["/mica/", "/compliance/mica/"],
    ["/mica/archive/", "/compliance/mica/"],
  ])("resolves the first active redirect for %s", (path, target) => {
    expect(effectiveRedirect(path)).toEqual({ target, status: 301 });
  });

});
