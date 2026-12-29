#!/usr/bin/env tsx

import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import ts from "typescript";
import { parseSourceFile, readSourceText, walkAst } from "../lib/ts-ast.mts";
import { readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { datasetEditionIdentity } from "@shared/lib/dataset-edition-storage";
import { buildStaticContentSecurityPolicy, NOINDEX_FOLLOW_HTML_PREFIXES, SITE_HSTS } from "@shared/lib/site-csp";
import { applyDocumentSecurityHeaders } from "../../functions/lib/document-security";
import { applySecurityHeaders } from "../../functions/lib/security-headers";

const HEADERS_PATH = resolve(process.cwd(), "public/_headers");
const CSP_HEADER_NAME = "Content-Security-Policy:";
const MANAGED_CSP_BY_SECTION = new Map([
  ["/*", buildStaticContentSecurityPolicy()],
  ["/pharoswatchbot/app", buildStaticContentSecurityPolicy({ telegramMiniApp: true })],
  ["/pharoswatchbot/app/*", buildStaticContentSecurityPolicy({ telegramMiniApp: true })],
]);

function replaceManagedCspLines(contents: string): { next: string; errors: string[]; changed: boolean } {
  const lines = contents.split("\n");
  const errors: string[] = [];
  let currentSection: string | null = null;
  let changed = false;
  const seen = new Set<string>();

  const nextLines = lines.map((line) => {
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
      currentSection = line.trim();
      return line;
    }

    if (!currentSection || !MANAGED_CSP_BY_SECTION.has(currentSection)) {
      return line;
    }

    const trimmed = line.trimStart();
    if (!trimmed.startsWith(CSP_HEADER_NAME)) {
      return line;
    }

    seen.add(currentSection);
    const indent = line.slice(0, line.length - trimmed.length);
    const expected = `${indent}${CSP_HEADER_NAME} ${MANAGED_CSP_BY_SECTION.get(currentSection)}`;
    if (line !== expected) {
      errors.push(`${currentSection}: CSP does not match shared site-csp policy`);
      changed = true;
    }
    return expected;
  });

  for (const [section, policy] of MANAGED_CSP_BY_SECTION) {
    const scripts = policy.split("; ").find((part) => part.startsWith("script-src "))?.split(" ").slice(1);
    if (!scripts?.length || scripts.some((source) => source !== "'self'" && !/^https:\/\/[a-z0-9.-]+\/[\w./-]*[\w.-]$/i.test(source))) {
      errors.push(`${section}: script-src must pin each third-party script to an exact path`);
    }
    if (!seen.has(section)) {
      errors.push(`${section}: missing managed Content-Security-Policy header`);
    }
  }

  return { next: nextLines.join("\n"), errors, changed };
}

const HSTS = "Strict-Transport-Security";
const ROBOTS = "X-Robots-Tag";

export function findSiteHeaderDrift(
  contents: string,
  corsSource = parseSourceFile("worker/src/handlers/http/cors.ts").sourceFile,
): string[] {
  const errors: string[] = [];
  const expected = new Map([["/*", `${HSTS}: ${SITE_HSTS}`]]);
  for (const prefix of NOINDEX_FOLLOW_HTML_PREFIXES) {
    for (const suffix of ["", "/", "/*"]) {
      const section = prefix + suffix;
      expected.set(section, `${ROBOTS}: noindex, follow`);
      const headers = new Headers();
      applyDocumentSecurityHeaders(headers, { pathname: section.replace("*", "example"), format: "html", cspOptions: {} });
      if (headers.get(ROBOTS) !== "noindex, follow" || headers.get(HSTS) !== SITE_HSTS) {
        errors.push(`${section}: Pages document security policy drift`);
      }
    }
  }
  const managedSections = new Set(expected.keys());
  let section = "";
  for (const line of contents.split(/\r?\n/)) {
    if (/^\S/.test(line)) section = line.trim();
    const value = line.trim();
    const name = value.split(":", 1)[0].replace(/^!/, "").trim().toLowerCase();
    if (value === expected.get(section)) {
      expected.delete(section);
    } else if (name === "strict-transport-security"
      || (name === "x-robots-tag" && managedSections.has(section))
      || (/^X-Robots-Tag:\s*noindex,\s*follow$/i.test(value) && !/\.[a-z]+$/i.test(section))) {
      errors.push(`${section}: unexpected or duplicate ${value}`);
    }
  }
  for (const [path, header] of expected) errors.push(`${path}: missing ${header}`);
  if (applySecurityHeaders(new Headers()).get(HSTS) !== SITE_HSTS) errors.push("Pages synthetic response HSTS drift");

  // ADR-2 keeps Worker imports out of scripts. Require the shared binding
  // in each CORS policy and exercise the actual responses in cors.test.ts.
  const importsSiteHsts = corsSource.statements.some((node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)
      || node.moduleSpecifier.text !== "@shared/lib/site-csp" || node.importClause?.isTypeOnly) return false;
    const bindings = node.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) && bindings.elements.some((specifier) =>
      !specifier.isTypeOnly && !specifier.propertyName && specifier.name.text === "SITE_HSTS");
  });
  const policies = new Set(["corsHeaders", "badgeCorsHeaders", "mcpCorsHeaders"]);
  if (!importsSiteHsts || SITE_HSTS !== "max-age=63072000; includeSubDomains; preload") {
    errors.push("API HSTS must import the two-year SITE_HSTS preload policy from @shared/lib/site-csp (DEC-20261229-4)");
  }
  walkAst(corsSource, (node) => {
    if (!ts.isPropertyAssignment(node) || !ts.isStringLiteral(node.name)
      || node.name.text.toLowerCase() !== HSTS.toLowerCase()) return;
    const policy = ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text;
    if (!policy || !policies.delete(policy) || !ts.isIdentifier(node.initializer) || node.initializer.text !== "SITE_HSTS") {
      errors.push(`Unexpected API HSTS assignment in ${policy ?? "cors.ts"}, expected SITE_HSTS`);
    }
  });
  for (const policy of policies) errors.push(`${policy}: missing API HSTS header`);
  return errors;
}

interface PagesRoutes {
  include: readonly string[];
  exclude: readonly string[];
}

/** Read by Pages at deploy time, never served. */
const PAGES_CONTROL_FILES = new Set(["/_headers", "/_redirects", "/_routes.json"]);
/** Local-only render output (gitignored); production serves it from a Function backed by R2. */
const FUNCTION_BACKED_PREFIX = "/og/v2/";
/** Static files that deliberately keep the revalidating `/*` cache rule. */
const REVALIDATED_ASSETS = new Set(["/portfolio-bootstrap.js", "/fce37558ad19b24e90b37a7e5c2b5a57.txt"]);

/**
 * Pages wildcards span slashes, including when followed by a literal suffix.
 * https://developers.cloudflare.com/pages/functions/routing/#functions-invocation-routes
 */
function matchesPagesRule(rule: string, path: string): boolean {
  const pattern = rule.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${pattern}$`).test(path);
}

export function invokesPagesFunctions(path: string, routes: PagesRoutes): boolean {
  return routes.include.some((rule) => matchesPagesRule(rule, path))
    && !routes.exclude.some((rule) => matchesPagesRule(rule, path));
}

/**
 * Every file in `public/` must skip Functions and own a cache rule beyond the `/*` fallback.
 * Dated dataset editions are the reverse: an exclusion would hide the permanent R2 archive.
 */
export function findPublicAssetGaps(paths: readonly string[], routes: PagesRoutes, headers: string): string[] {
  const cacheRules: string[] = [];
  let section = "";
  for (const line of headers.split("\n")) {
    if (line.startsWith("/")) section = line.trim();
    else if (line.trim().startsWith("Cache-Control:") && section !== "/*") cacheRules.push(section);
  }
  return paths.flatMap((path) => {
    if (PAGES_CONTROL_FILES.has(path) || path.startsWith(FUNCTION_BACKED_PREFIX) || path.endsWith("/.gitkeep")) return [];
    const gaps: string[] = [];
    const functionBacked = datasetEditionIdentity(path) !== null;
    if (invokesPagesFunctions(path, routes) !== functionBacked) {
      gaps.push(`${path}: ${functionBacked ? "remove the" : "add an"} exclude rule ${functionBacked ? "from" : "to"} public/_routes.json`);
    }
    if (!REVALIDATED_ASSETS.has(path) && !cacheRules.some((rule) => matchesPagesRule(rule, path))) {
      gaps.push(`${path}: add a Cache-Control rule to public/_headers`);
    }
    return gaps;
  });
}

function listPublicPaths(): string[] {
  const root = resolve(process.cwd(), "public");
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/${relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/")}`)
    .sort();
}

export function runSiteCspSyncCheck(argv = process.argv.slice(2)): void {
  const { values } = parseStrictCliArgs(argv, { options: { write: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: tsx scripts/ci/check-site-csp-sync.ts [--write]")) return;
  const contents = readSourceText(HEADERS_PATH);
  let result = replaceManagedCspLines(contents);

  if (values.write && result.changed) {
    writeFileSync(HEADERS_PATH, result.next);
    console.log("Updated public/_headers CSP lines from shared site-csp policy.");
    result = replaceManagedCspLines(result.next);
  }

  result.errors.push(...findSiteHeaderDrift(result.next));
  if (result.errors.length > 0) {
    console.error("Site CSP/static header drift detected:");
    for (const error of result.errors) {
      console.error(`  ${error}`);
    }
    if (result.changed) {
      console.error("Regenerate managed CSP lines with npx --no-install tsx scripts/ci/check-site-csp-sync.ts --write");
    }
    process.exitCode = 1;
    return;
  }

  const routes = JSON.parse(readSourceText(resolve(process.cwd(), "public/_routes.json"))) as PagesRoutes;
  const gaps = findPublicAssetGaps(listPublicPaths(), routes, contents);
  if (gaps.length > 0) {
    console.error("Public assets missing Pages routing or cache rules:");
    for (const gap of gaps) console.error(`  ${gap}`);
    process.exitCode = 1;
    return;
  }

  console.log("Site CSP/static header and public asset routing check passed.");
}

runDirectCli(import.meta.url, () => runSiteCspSyncCheck());
