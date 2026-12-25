import { readdirSync } from "node:fs";
import { resolve } from "node:path";

export const APP_DYNAMIC_ROUTE_REPRESENTATIVES = Object.freeze({
  "/admin/[workspace]/": "/admin/pipeline/",
  "/blog/[slug]/": "/blog/pharos-api-risk-gate-compliance-mcp/",
  "/chains/[chain]/": "/chains/ethereum/",
  "/changelog/archive/[month]/": "/changelog/archive/2026-12/",
  "/compare/[slug]/": "/compare/usdt-tether-vs-usdc-circle/",
  "/depeg/[event]/": "/depeg/eurs-2026-11-10/",
  "/digest/[date]/": "/digest/2026-10-17/",
  "/docs/[slug]/": "/docs/classification/",
  "/entities/[slug]/": "/entities/aave/",
  "/freezewatch/[coin]/": "/freezewatch/usdt/",
  "/learn/case-studies/[slug]/": "/learn/case-studies/usdc-svb-2023/",
  "/learn/mechanisms/[archetype]/": "/learn/mechanisms/fiat-cash/",
  "/learn/scenarios/[coinId]/": "/learn/scenarios/usdt-tether/",
  "/methodology/[slug]/": "/methodology/scoring-changelog/",
  "/methodology/[slug]/archive/[archive]/": "/methodology/scoring-changelog/archive/v10/",
  "/stablecoin/[id]/": "/stablecoin/usdt-tether/",
  "/stablecoins/[peg]/": "/stablecoins/usd/",
  "/stablecoins/backing/[backing]/": "/stablecoins/backing/rwa/",
  "/stablecoins/governance/[governance]/": "/stablecoins/governance/cefi-dependent/",
  "/stablecoins/infrastructure/[infrastructure]/": "/stablecoins/infrastructure/m0/",
});

export const APP_STATIC_ROUTE_OVERRIDES = Object.freeze({
  "/yield/coin/": "/yield/coin/?id=usdc-circle",
});

function isRouteGroupSegment(segment) {
  return segment.startsWith("(") && segment.endsWith(")");
}

export function discoverAppPageTemplates(appDir = resolve(process.cwd(), "src/app")) {
  const templates = [];
  const walk = (dir, segments) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || entry.name.startsWith("_") || entry.name === "__tests__") {
          continue;
        }
        const nextSegments = isRouteGroupSegment(entry.name) ? segments : [...segments, entry.name];
        walk(resolve(dir, entry.name), nextSegments);
      } else if (entry.isFile() && entry.name === "page.tsx") {
        templates.push(segments.length === 0 ? "/" : `/${segments.join("/")}/`);
      }
    }
  };
  walk(appDir, []);
  return templates.sort();
}

export function resolveAppRouteCatalog({ appDir = resolve(process.cwd(), "src/app"), strict = true } = {}) {
  const templates = discoverAppPageTemplates(appDir);
  const templateSet = new Set(templates);
  const entries = [];
  const unmappedTemplates = [];

  for (const template of templates) {
    const dynamic = template.includes("[");
    if (dynamic) {
      const representative = Object.hasOwn(APP_DYNAMIC_ROUTE_REPRESENTATIVES, template)
        ? APP_DYNAMIC_ROUTE_REPRESENTATIVES[template]
        : null;
      if (!representative) {
        unmappedTemplates.push(template);
        continue;
      }
      entries.push({ template, route: representative, dynamic: true });
    } else {
      const route = Object.hasOwn(APP_STATIC_ROUTE_OVERRIDES, template)
        ? APP_STATIC_ROUTE_OVERRIDES[template]
        : template;
      entries.push({ template, route, dynamic: false });
    }
  }

  const staleOverrides = [
    ...Object.keys(APP_DYNAMIC_ROUTE_REPRESENTATIVES),
    ...Object.keys(APP_STATIC_ROUTE_OVERRIDES),
  ].filter((template) => !templateSet.has(template));

  if (strict && (unmappedTemplates.length > 0 || staleOverrides.length > 0)) {
    const details = [];
    if (unmappedTemplates.length > 0) {
      details.push(`unmapped dynamic templates: ${unmappedTemplates.join(", ")}`);
    }
    if (staleOverrides.length > 0) {
      details.push(`stale route catalog overrides: ${staleOverrides.join(", ")}`);
    }
    throw new Error(`App route catalog coverage check failed (${details.join("; ")})`);
  }

  return {
    templates,
    entries,
    routes: entries.map((entry) => entry.route),
    unmappedTemplates,
    staleOverrides,
  };
}

export function getAllAppRoutes(options) {
  return resolveAppRouteCatalog(options).routes;
}
