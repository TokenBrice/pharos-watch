import fs from "node:fs";
import path from "node:path";
import { readJsonFile } from "./inputs.mjs";
import { getRobotsDirectives, isIndexable } from "./robots.mjs";
import { isEvergreenImageHash } from "./runtime.mjs";

const REQUIRED_STATIC_HEADER_RULES = [
  { route: "/*.txt", header: "X-Robots-Tag", directives: ["noindex", "nofollow"], label: "raw .txt payloads" },
  { route: "/yield/coin/", header: "X-Robots-Tag", directives: ["noindex"], label: "yield workbench" },
  { route: "/yield/coin/*", header: "X-Robots-Tag", directives: ["noindex"], label: "yield workbench assets" },
  { route: "/openapi.json", header: "X-Robots-Tag", directives: ["noindex", "follow"], label: "OpenAPI artifact" },
  { route: "/datasets/*.json", header: "X-Robots-Tag", directives: ["noindex", "follow"], label: "JSON datasets" },
  { route: "/datasets/*.csv", header: "X-Robots-Tag", directives: ["noindex", "follow"], label: "CSV datasets" },
  { route: "/datasets/*.ndjson", header: "X-Robots-Tag", directives: ["noindex", "follow"], label: "NDJSON datasets" },
  { route: "/sheets/*.csv", header: "X-Robots-Tag", directives: ["noindex", "follow"], label: "Sheets CSV exports" },
  { route: "/postman/*.json", header: "X-Robots-Tag", directives: ["noindex", "follow"], label: "Postman artifacts" },
];
const REQUIRED_STATIC_HEADER_RESETS = [
  { route: "/llms.txt", header: "X-Robots-Tag", label: "LLM-facing index" },
  { route: "/robots.txt", header: "X-Robots-Tag", label: "crawler policy" },
];
const REQUIRED_DOCUMENT_CACHE_DIRECTIVES = ["max-age=0", "must-revalidate"];
const FORBIDDEN_DOCUMENT_CACHE_DIRECTIVES = ["s-maxage", "stale-while-revalidate"];

function parseStaticHeadersFile(text) {
  const blocks = [];
  let current = null;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^\S/.test(line)) {
      current = {
        route: trimmed,
        headers: new Map(),
        resets: new Set(),
      };
      blocks.push(current);
      continue;
    }

    if (!current) continue;
    if (trimmed.startsWith("!")) {
      current.resets.add(trimmed.slice(1).trim().toLowerCase());
      continue;
    }

    const match = trimmed.match(/^([^:]+):\s*(.*)$/);
    if (!match) continue;
    const name = match[1].trim().toLowerCase();
    const value = match[2].trim();
    current.headers.set(name, [...(current.headers.get(name) ?? []), value]);
  }

  return blocks;
}

export function redirectSourceKey(source) {
  if (!source.startsWith("/")) return null;
  if (source.includes("*") || source.includes(":")) return null;

  const pathname = source.split(/[?#]/)[0];
  if (!pathname || !pathname.startsWith("/")) return null;
  if (pathname === "/") return "/";
  return pathname.replace(/\/+$/, "");
}

export function collectRedirectEntries(outDir) {
  const redirectsPath = path.join(outDir, "_redirects");
  if (!fs.existsSync(redirectsPath)) return [];

  const rules = [];
  for (const line of fs.readFileSync(redirectsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [source, destination, status] = trimmed.split(/\s+/);
    if (source) rules.push({ source, destination, status: status ?? "" });
  }
  return rules;
}

function redirectPathTemplate(value) {
  if (!value.startsWith("/")) return null;
  const pathname = value.split(/[?#]/)[0];
  const withoutSplat = pathname.replace(/\/:splat$/, "").replace(/\/\*$/, "");
  return withoutSplat === "/" ? "/" : withoutSplat.replace(/\/+$/, "");
}

function redirectSourceMatchesPath(source, pathname) {
  const sourcePath = redirectPathTemplate(source);
  if (!sourcePath) return false;
  const wildcard = source.includes("*") || source.includes(":splat");
  if (!wildcard) return sourcePath === pathname;
  return sourcePath === "/" || pathname === sourcePath || pathname.startsWith(`${sourcePath}/`);
}

function isPublicDatasetRewrite(rule) {
  if (rule.status !== "200") return false;
  const destination = /^\/datasets\/([^/]+)\/\d{4}-\d{2}-\d{2}\.(csv|json|ndjson)$/.exec(rule.destination);
  if (!destination) return false;
  const latest = /^\/datasets\/([^/]+)\/latest\.(csv|json|ndjson)$/.exec(rule.source);
  if (latest) {
    return latest[1] === destination[1] && latest[2] === destination[2];
  }
  const sheet = /^\/sheets\/([^/]+)\.csv$/.exec(rule.source);
  return sheet != null && sheet[1] === destination[1] && destination[2] === "csv";
}

// Cloudflare Pages caps static rules at 2,000 and dynamic (splat/placeholder)
// rules at 100, counting every rule after the first dynamic one as dynamic;
// rules past either cap are silently ignored in production.
const MAX_STATIC_REDIRECTS = 2_000;
const MAX_DYNAMIC_REDIRECTS = 100;

function isDynamicRedirectSource(source) {
  return source.includes("*") || source.includes(":");
}

function validateRedirectOrdering(rules, errors) {
  const firstDynamic = rules.findIndex((rule) => isDynamicRedirectSource(rule.source));
  const staticCount = firstDynamic === -1 ? rules.length : firstDynamic;
  if (staticCount > MAX_STATIC_REDIRECTS) {
    errors.push(`_redirects has ${staticCount} static rules; Cloudflare Pages ignores rules past ${MAX_STATIC_REDIRECTS}`);
  }
  if (firstDynamic === -1) return;
  const lateStatic = rules.slice(firstDynamic).filter((rule) => !isDynamicRedirectSource(rule.source));
  for (const rule of lateStatic) {
    errors.push(`_redirects static rule ${rule.source} follows a dynamic rule; move it above every splat/placeholder rule`);
  }
  if (rules.length - firstDynamic > MAX_DYNAMIC_REDIRECTS) {
    errors.push(`_redirects has ${rules.length - firstDynamic} dynamic-counted rules; Cloudflare Pages ignores rules past ${MAX_DYNAMIC_REDIRECTS}`);
  }
}

export function validateStaticRedirects(rules, errors) {
  validateRedirectOrdering(rules, errors);
  for (const rule of rules) {
    const destinationPath = redirectPathTemplate(rule.destination);
    if (!destinationPath) continue;
    if (rule.status !== "301" && !isPublicDatasetRewrite(rule)) {
      errors.push(`_redirects internal rule must be permanent (301): ${rule.source} ${rule.destination} ${rule.status}`);
    }
    const nextRule = rules.find((candidate) => redirectSourceMatchesPath(candidate.source, destinationPath));
    if (nextRule) {
      errors.push(
        `_redirects source ${rule.source} targets another redirect source ${nextRule.source} via ${rule.destination}; collapse to one hop`,
      );
    }
  }
}

/** A concrete internal path the export serves: a directory index or a file with an extension. */
function exportServesPath(outDir, destination) {
  const pathname = destination.split(/[?#]/)[0];
  if (!pathname.startsWith("/") || /[*:]/.test(pathname)) return true;
  const relative = pathname.replace(/^\/+/, "");
  return fs.existsSync(path.join(outDir, relative, "index.html"))
    || (/\.[a-z0-9]+$/i.test(relative) && fs.existsSync(path.join(outDir, relative)));
}

// Every concrete internal 301 must land on an exported page; a retired coin's
// peg hub exists only while that currency has an active coin, so its alias
// falls back to /coverage/ rather than a 404. Placeholder destinations are
// validated by their source pattern, not here. Legacy /og-*.png rules target R2
// identities the export never bundles; the map parity check owns them.
export function validateRedirectDestinations(rules, outDir, errors, legacyOgRules) {
  for (const rule of rules) {
    if (rule.status !== "301" || legacyOgRules.has(rule) || exportServesPath(outDir, rule.destination)) continue;
    const hint = rule.destination.startsWith("/stablecoins/") ? "; redirect it to /coverage/" : "";
    errors.push(`_redirects source ${rule.source} targets ${rule.destination}, which the build does not export${hint}`);
  }
}

// Legacy /og-*.png cards 301 to permanent R2 evergreen identities (D2). The
// checked-in map and the /og-* rules match exactly in both directions: an
// unlisted rule fails even when it targets a mapped identity. Returns every
// /og-* rule, since this check owns their destinations.
export function checkLegacyOgRules(mapPath, rules, errors) {
  const owned = new Set(rules.filter((rule) => rule.source.startsWith("/og-")));
  const map = mapPath ? readJsonFile(mapPath) : {};
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    errors.push(`legacy OG redirect map unreadable at ${path.relative(process.cwd(), mapPath)}`);
    return owned;
  }
  for (const [file, entry] of Object.entries(map)) {
    const hash = entry && typeof entry === "object" && !Array.isArray(entry) ? entry.sha256 : null;
    if (!/^og-[a-z0-9-]+\.png$/.test(file) || typeof hash !== "string" || !isEvergreenImageHash(hash)) {
      errors.push(`legacy OG map entry ${file} is not an /og-*.png to /og/v2/ identity`);
      continue;
    }
    const target = `/og/v2/image-${hash}.png`;
    const matches = [...owned].filter((candidate) => candidate.source === `/${file}`);
    if (matches.length !== 1 || matches[0].destination !== target || matches[0].status !== "301") {
      errors.push(`legacy OG map entry /${file} needs the _redirects rule /${file} ${target} 301`);
    }
  }
  for (const rule of owned) {
    if (!Object.hasOwn(map, rule.source.slice(1))) {
      errors.push(`_redirects legacy OG rule ${rule.source} ${rule.destination} ${rule.status} is not in the checked-in map`);
    }
  }
  return owned;
}

// The generated legacy map is enforced by the /stablecoin/[[path]] Function,
// so each of its destinations must also be exported.
export function validateLegacyRedirectMap(mapPath, outDir, errors, warnings) {
  if (!mapPath) return;
  const map = readJsonFile(mapPath);
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    warnings.push(`legacy stablecoin redirect map unavailable at ${path.relative(process.cwd(), mapPath)}; Function redirect targets not checked`);
    return;
  }
  for (const [alias, destination] of Object.entries(map)) {
    if (typeof destination !== "string" || !exportServesPath(outDir, destination)) {
      errors.push(`legacy Function redirect /stablecoin/${alias}/ targets ${String(destination)}, which the build does not export`);
    }
  }
}

export function validateStaticHeaders(outDir, errors) {
  const headersPath = path.join(outDir, "_headers");
  if (!fs.existsSync(headersPath)) {
    errors.push("static headers missing _headers file");
    return;
  }

  const blocks = parseStaticHeadersFile(fs.readFileSync(headersPath, "utf8"));
  const blockByRoute = new Map(blocks.map((block) => [block.route, block]));

  for (const rule of REQUIRED_STATIC_HEADER_RULES) {
    const block = blockByRoute.get(rule.route);
    if (!block) {
      errors.push(`static headers missing ${rule.label} rule for ${rule.route}`);
      continue;
    }

    const values = block.headers.get(rule.header.toLowerCase()) ?? [];
    if (values.length === 0) {
      errors.push(`static headers missing ${rule.header} on ${rule.label} rule ${rule.route}`);
      continue;
    }

    const directives = getRobotsDirectives(values);
    for (const directive of rule.directives) {
      if (!directives.has(directive)) {
        errors.push(`static headers ${rule.label} rule ${rule.route} missing ${rule.header} directive ${directive}`);
      }
    }
  }

  for (const reset of REQUIRED_STATIC_HEADER_RESETS) {
    const block = blockByRoute.get(reset.route);
    if (!block) {
      errors.push(`static headers missing ${reset.label} rule for ${reset.route}`);
      continue;
    }

    if (!block.resets.has(reset.header.toLowerCase())) {
      errors.push(`static headers ${reset.label} rule ${reset.route} must reset ${reset.header}`);
    }
  }

  const catchAll = blockByRoute.get("/*");
  const cacheValues = catchAll?.headers.get("cache-control") ?? [];
  const cacheDirectives = cacheValues
    .flatMap((value) => value.split(","))
    .map((directive) => directive.trim().toLowerCase())
    .filter(Boolean);
  if (cacheValues.length === 0) {
    errors.push("static headers missing Cache-Control on catch-all document rule /*");
  }
  for (const required of REQUIRED_DOCUMENT_CACHE_DIRECTIVES) {
    if (!cacheDirectives.includes(required)) {
      errors.push(`static headers catch-all document rule /* missing Cache-Control directive ${required}`);
    }
  }
  for (const forbidden of FORBIDDEN_DOCUMENT_CACHE_DIRECTIVES) {
    if (cacheDirectives.some((directive) => directive === forbidden || directive.startsWith(`${forbidden}=`))) {
      errors.push(`static headers catch-all document rule /* must not use Cache-Control directive ${forbidden}`);
    }
  }
}

export function collectNoindexHeaderRoutes(outDir) {
  const headersPath = path.join(outDir, "_headers");
  if (!fs.existsSync(headersPath)) return [];

  const blocks = parseStaticHeadersFile(fs.readFileSync(headersPath, "utf8"));
  const routes = [];
  for (const block of blocks) {
    const values = block.headers.get("x-robots-tag") ?? [];
    if (values.length > 0 && !isIndexable(values)) {
      routes.push(block.route);
    }
  }
  return routes;
}

export function headerRouteMatchesPath(routePattern, pathname) {
  // Cloudflare Pages _headers rules match the full path; `*` is a splat that
  // crosses path segments.
  const parts = routePattern.split("*");
  if (parts.length === 1) return pathname === routePattern;
  if (!pathname.startsWith(parts[0]) || !pathname.endsWith(parts.at(-1))) return false;
  let offset = parts[0].length;
  for (const literal of parts.slice(1, -1)) {
    const index = pathname.indexOf(literal, offset);
    if (index === -1) return false;
    offset = index + literal.length;
  }
  return offset <= pathname.length - parts.at(-1).length;
}
