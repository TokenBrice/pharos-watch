import fs from "node:fs";
import path from "node:path";
import { findDuplicateSitemapLocs, parseSitemapLocs } from "../seo-sitemap.mjs";
import { isIndexable } from "./robots.mjs";
import {
  PHAROS_HOSTNAME,
  PHAROS_ORIGIN,
  buildRedirectedRouteMatchers,
  normalizeHref,
  redirectedInternalRouteMatch,
  retiredInternalRouteMatch,
  slashlessInternalRouteMatch,
} from "./routes.mjs";
import { collectNoindexHeaderRoutes, headerRouteMatchesPath, redirectSourceKey } from "./static-host.mjs";

// Sitemap entries should resolve to exported HTML. Keep this list explicit if
// a future sitemap intentionally points at a Pages Function or non-HTML asset.
const SITEMAP_LOCAL_HTML_EXCEPTIONS = new Set([]);

// A withdrawn failure-scenario dossier stays as a noindex notice, so it leaves
// the sitemap but keeps resolving like a noindexed digest.
const DURABLE_ARCHIVE_ROUTE_PATTERN = /^\/(?:depeg|digest|learn\/scenarios)\/[^/]+\/$/;

function normalizeSitemapUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin !== PHAROS_ORIGIN || url.username || url.password || url.search || url.hash) return null;
    const pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    return `${PHAROS_ORIGIN}${pathname}`;
  } catch {
    return null;
  }
}

export function findPublishedArchiveContinuityErrors(
  previousSitemapXml,
  currentSitemapXml,
  redirectRules = [],
  currentHtmlRoutes = new Set(),
) {
  const previousUrls = new Set(parseSitemapLocs(previousSitemapXml).map(normalizeSitemapUrl).filter(Boolean));
  if (!previousUrls.size) return ["Previous sitemap has no admitted <loc> URLs"];
  const currentUrls = new Set(parseSitemapLocs(currentSitemapXml).map(normalizeSitemapUrl).filter(Boolean));
  const missing = [];

  for (const previousUrl of previousUrls) {
    const pathname = new URL(previousUrl).pathname;
    if (!DURABLE_ARCHIVE_ROUTE_PATTERN.test(pathname) || currentUrls.has(previousUrl)) continue;
    // A deliberately noindexed archive page (e.g. a daily digest past its
    // index window) leaves the sitemap but still resolves; only a vanished
    // page needs a 301.
    if (currentHtmlRoutes.has(pathname)) continue;

    const sourceKey = redirectSourceKey(pathname);
    const hasCanonicalRedirect = redirectRules.some((rule) => {
      if (rule.status !== "301" || redirectSourceKey(rule.source) !== sourceKey) return false;
      const destination = normalizeSitemapUrl(new URL(rule.destination, PHAROS_ORIGIN).toString());
      return destination !== null && currentUrls.has(destination);
    });
    if (!hasCanonicalRedirect) missing.push(previousUrl);
  }

  if (missing.length === 0) return [];
  return [
    `published archive URLs missing from the current sitemap without a direct 301 to a submitted URL: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? " ..." : ""}`,
  ];
}

/**
 * Lastmod churn per first-segment route family against the previous sitemap,
 * so a family-wide re-stamp (a shared template date or a build-time clock)
 * is visible in release logs. Reported, never a failure.
 */
export function summarizeSitemapLastmodChurn(previousSitemapXml, currentSitemapXml) {
  const lastmods = (xml) => new Map([...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].flatMap(([, body]) => {
    const loc = normalizeSitemapUrl(/<loc>([^<]+)<\/loc>/.exec(body)?.[1]?.trim() ?? "");
    return loc ? [[loc, /<lastmod>([^<]+)<\/lastmod>/.exec(body)?.[1]?.trim() ?? ""]] : [];
  }));
  const previous = lastmods(previousSitemapXml);
  const families = new Map();
  for (const [loc, lastmod] of lastmods(currentSitemapXml)) {
    const segment = new URL(loc).pathname.split("/")[1];
    const family = segment ? `/${segment}/` : "/";
    const counts = families.get(family) ?? { changed: 0, total: 0 };
    counts.total += 1;
    if (previous.has(loc) && previous.get(loc) !== lastmod) counts.changed += 1;
    families.set(family, counts);
  }
  return [...families]
    .filter(([, counts]) => counts.changed > 0)
    .sort(([, a], [, b]) => b.changed - a.changed)
    .map(([family, { changed, total }]) => {
      const excessive = changed >= 10 && changed >= total / 2;
      return `${family} ${changed}/${total}${excessive ? " (excessive lastmod churn, check shared template dates)" : ""}`;
    });
}

function sitemapRouteFromPharosUrl(loc) {
  if (SITEMAP_LOCAL_HTML_EXCEPTIONS.has(loc)) return null;

  let parsed;
  try {
    parsed = new URL(loc);
  } catch {
    return { error: `sitemap.xml has invalid URL: ${loc}` };
  }

  if (parsed.hostname !== PHAROS_HOSTNAME) return null;
  if (parsed.protocol !== "https:") {
    return { error: `sitemap.xml pharos.watch URL must use https: ${loc}` };
  }
  if (parsed.search || parsed.hash) {
    return { error: `sitemap.xml pharos.watch URL must not include query or hash: ${loc}` };
  }

  const route = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  return { route };
}

function crawlDepth(graph) {
  const depth = new Map();
  const queue = ["/"];
  depth.set("/", 0);

  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    const currentDepth = depth.get(current) ?? 0;
    for (const next of graph.get(current) ?? []) {
      if (!depth.has(next)) {
        depth.set(next, currentDepth + 1);
        queue.push(next);
      }
    }
  }

  return depth;
}

export function warnMobileReachability(pageRecords, warnings) {
  const graph = new Map(pageRecords.map(({ route, mobileHrefs }) => [
    route, new Set((mobileHrefs ?? []).map(normalizeHref).filter(Boolean)),
  ]));
  const depth = crawlDepth(graph);
  const missing = pageRecords.filter((page) => page.indexable && !depth.has(page.route));
  if (missing.length) {
    warnings.push(`${missing.length} indexable pages unreachable via mobile-visible links from home (hidden, inert and closed details excluded), e.g. ${missing.slice(0, 10).map((page) => page.route).join(", ")}`);
  }
}

export function validateCrawlGraph(pageRecords, redirectEntries, redirectRules, outDir, errors) {
  const routeSet = new Set(pageRecords.map((p) => p.route));
  const redirectedRouteMatchers = buildRedirectedRouteMatchers(redirectRules);
  const graph = new Map();
  for (const route of routeSet) {
    graph.set(route, new Set());
  }

  for (const record of pageRecords) {
    for (const href of record.hrefs) {
      const slashlessRoute = slashlessInternalRouteMatch(href, routeSet);
      if (slashlessRoute) {
        errors.push(
          `${record.route}: internal anchor href omits canonical trailing slash: ${href} (use ${slashlessRoute})`,
        );
      }

      const normalized = normalizeHref(href);
      if (!normalized) continue;

      const retiredRoute = retiredInternalRouteMatch(normalized);
      if (retiredRoute) {
        errors.push(
          `${record.route}: internal anchor href points to retired route prefix ${retiredRoute.prefix}: ${href} (use ${retiredRoute.replacement})`,
        );
      } else {
        const redirectedRoute = redirectedInternalRouteMatch(normalized, redirectedRouteMatchers);
        if (redirectedRoute) {
          errors.push(
            `${record.route}: internal anchor href points to _redirects source ${redirectedRoute.source}: ${href} (use ${redirectedRoute.destination})`,
          );
        }
      }

      if (routeSet.has(normalized)) {
        graph.get(record.route).add(normalized);
      }
    }
  }

  const depth = crawlDepth(graph);
  for (const record of pageRecords) {
    if (record.retired || !isIndexable(record.robotsTags)) continue;

    const d = depth.get(record.route);
    if (d === undefined) {
      errors.push(`${record.route}: indexable page is unreachable from homepage`);
      continue;
    }
    if (d > 3) {
      errors.push(`${record.route}: indexable page depth is ${d} clicks (must be <= 3)`);
    }

  }

  const sitemapPath = path.join(outDir, "sitemap.xml");
  if (!fs.existsSync(sitemapPath)) {
    errors.push("out/sitemap.xml missing");
  } else {
    const sitemapXml = fs.readFileSync(sitemapPath, "utf8");
    const locList = parseSitemapLocs(sitemapXml);
    const duplicateLocs = findDuplicateSitemapLocs(locList);
    if (duplicateLocs.length > 0) {
      errors.push(
        `sitemap.xml contains duplicate <loc> entries: ${duplicateLocs.slice(0, 10).join(", ")}${duplicateLocs.length > 10 ? " ..." : ""}`,
      );
    }
    const locs = new Set(locList);
    const stabilityIndexUrl = `${PHAROS_ORIGIN}/stability-index/`;
    const alternateStabilityIndexUrl = `${PHAROS_ORIGIN}/stability-index-alt/`;
    if (!locs.has(stabilityIndexUrl)) {
      errors.push(`sitemap.xml missing ${stabilityIndexUrl}`);
    }
    if (locs.has(alternateStabilityIndexUrl)) {
      errors.push(`sitemap.xml should not include ${alternateStabilityIndexUrl}`);
    }

    const pageUrlSet = new Set(
      pageRecords
        .filter((p) => p.indexable)
        .map((p) => `https://pharos.watch${p.route === "/" ? "/" : p.route}`),
    );

    const missingFromSitemap = [...pageUrlSet].filter((url) => !locs.has(url));
    if (missingFromSitemap.length > 0) {
      errors.push(
        `indexable pages missing from sitemap.xml: ${missingFromSitemap.slice(0, 10).join(", ")}${missingFromSitemap.length > 10 ? " ..." : ""}`,
      );
    }

    const pageByRoute = new Map(pageRecords.map((page) => [page.route, page]));
    for (const loc of locs) {
      const sitemapRoute = sitemapRouteFromPharosUrl(loc);
      if (!sitemapRoute) continue;
      if (sitemapRoute.error) {
        errors.push(sitemapRoute.error);
        continue;
      }
      if (!routeSet.has(sitemapRoute.route)) {
        errors.push(`sitemap.xml URL has no local static HTML artifact: ${loc} (expected ${sitemapRoute.route})`);
      }
      const page = pageByRoute.get(sitemapRoute.route);
      if (page && !page.indexable) {
        errors.push(`sitemap.xml URL ${loc} conflicts with non-indexable HTML metadata; drop one of the two signals`);
      }
    }

    const redirectSourceByKey = new Map(
      redirectEntries.flatMap(({ source }) => {
        const key = redirectSourceKey(source);
        return key ? [[key, source]] : [];
      }),
    );
    if (redirectSourceByKey.size > 0) {
      for (const loc of locs) {
        const sitemapRoute = sitemapRouteFromPharosUrl(loc);
        if (!sitemapRoute || sitemapRoute.error) continue;
        const source = redirectSourceByKey.get(redirectSourceKey(sitemapRoute.route));
        if (source) {
          errors.push(`sitemap.xml URL ${loc} conflicts with _redirects source ${source}; drop one of the two signals`);
        }
      }
    }

    // A sitemap entry signals "index this"; an X-Robots-Tag noindex header on
    // the same route wins over meta robots and silently deindexes it. The
    // /compare/ hub shipped with exactly this three-way conflict (header
    // noindex + meta index + sitemap entry) for weeks.
    const noindexHeaderRoutes = collectNoindexHeaderRoutes(outDir);
    if (noindexHeaderRoutes.length > 0) {
      for (const loc of locs) {
        const sitemapRoute = sitemapRouteFromPharosUrl(loc);
        if (!sitemapRoute || sitemapRoute.error) continue;
        const pathname = new URL(loc).pathname;
        for (const routePattern of noindexHeaderRoutes) {
          if (headerRouteMatchesPath(routePattern, pathname)) {
            errors.push(
              `sitemap.xml URL ${loc} conflicts with _headers noindex rule ${routePattern}; drop one of the two signals`,
            );
          }
        }
      }
    }
  }
}
