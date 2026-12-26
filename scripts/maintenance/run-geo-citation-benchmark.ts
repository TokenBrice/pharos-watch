#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import { isNegotiableMarkdownRoute } from "@shared/lib/markdown-route-policy";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { PUBLIC_ROUTE_PATHS } from "../../src/lib/public-route-inventory";
import {
  assertCliUsage,
  parseCliInteger,
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
  writeFileResolved,
} from "../lib/cli-args.mjs";
import { serviceAccountAccessToken } from "../lib/google-service-account.mjs";
import { crawlerStatusSelection } from "./collect-http-telemetry";
import { loadRepoEnvLocal } from "../lib/smoke-runtime.mjs";

export const DEFAULT_QUERIES_PATH = "scripts/maintenance/geo-citation-benchmark-queries.json";
export const DEFAULT_OUT_DIR = "out";
export const AI_REFERRAL_DOMAINS = [
  "chatgpt.com",
  "perplexity.ai",
  "claude.ai",
  "copilot.microsoft.com",
  "gemini.google.com",
  "bing.com",
] as const;
export const AI_CRAWLER_USER_AGENTS = [
  "GPTBot",
  "OAI-SearchBot",
  "ClaudeBot",
  "PerplexityBot",
  "Bingbot",
  "ChatGPT-User",
  "Perplexity-User",
  "Claude-User",
] as const;
export const UNOBSERVABLE_AI_ROBOTS_DIRECTIVES = [
  "Google-Extended",
  "Applebot-Extended",
] as const;

const GA4_BASE = "https://analyticsdata.googleapis.com/v1beta/properties/";
const GA4_ROW_LIMIT = 10_000;
const GA4_EXPECTED_DIMENSIONS = ["sessionSource", "landingPagePlusQueryString"] as const;
const GA4_EXPECTED_METRICS = ["sessions", "engagedSessions", "screenPageViews"] as const;

function isNonNegativeDecimal(value: string): boolean {
  if (!value) return false;
  const dot = value.indexOf(".");
  if (dot === -1) return /^\d+$/.test(value);
  return dot > 0 && dot < value.length - 1
    && /^\d+$/.test(value.slice(0, dot))
    && /^\d+$/.test(value.slice(dot + 1));
}
const CLOUDFLARE_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const CLOUDFLARE_ZONE_LOOKUP_URL = "https://api.cloudflare.com/client/v4/zones?name=pharos.watch&per_page=2";
const REQUEST_TIMEOUT_MS = 30_000;
const INGESTION_LAG_MS = 300_000;

const USAGE = `Usage: npm run geo:benchmark -- [--queries <path>] [--out-dir <path>] [--json] [--write-json <path>] [--write-md <path>] [--measure-referrals] [--measure-crawlers] [--days <1-365>] [--crawler-hours <1-24>]
Validate Pharos's 75-question GEO citation benchmark offline against public routes, public/llms.txt, and (when out/ exists) exported HTML, Markdown twins (index.md), and JSON-LD.
Optional live telemetry modes (fail closed with missing-env diagnostics when credentials are absent):
  --measure-referrals  GA4 AI-referral slicing (${AI_REFERRAL_DOMAINS.join(", ")}). Requires GA4_PROPERTY_ID plus GA4_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS.
  --measure-crawlers   Cloudflare GraphQL AI-crawler UAs (${AI_CRAWLER_USER_AGENTS.join(", ")}) & text/markdown negotiation telemetry. Requires CLOUDFLARE_ZONE_ANALYTICS_READ (optional CLOUDFLARE_ZONE_ID).
Exits: 0 when all requested checks pass, 1 on readiness failures or unavailable live measurements, 2 on usage errors; --help exits 0.`;

export const GeoBenchmarkQuerySchema = z.strictObject({
  id: z.string().min(1),
  category: z.string().min(1),
  query: z.string().min(10),
  intentType: z.enum(["factual", "comparative", "regulatory", "forensic", "mechanism"]),
  expectedRoute: z.string().refine((v) => v.startsWith("/") && v.endsWith("/") && !/[\s?#]/.test(v), "Expected canonical route path"),
  expectedMarkdownTwin: z.boolean(),
  requiredFacts: z.array(z.string().min(1)).min(1),
});

export const GeoBenchmarkFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  description: z.string().min(1),
  queries: z.array(GeoBenchmarkQuerySchema).min(1),
});

export type GeoBenchmarkQuery = z.output<typeof GeoBenchmarkQuerySchema>;
export type GeoBenchmarkFile = z.output<typeof GeoBenchmarkFileSchema>;

export interface QueryExportCheck {
  htmlPresent: boolean;
  jsonLdCount: number;
  jsonLdTypes: string[];
  markdownAlternateLinked: boolean;
  markdownTwinPresent: boolean | null;
  markdownTwinBytes: number | null;
  htmlFactsMatched: string[];
  htmlFactsMissing: string[];
  markdownFactsMatched: string[] | null;
  markdownFactsMissing: string[] | null;
  factCoverage: number;
}

export interface QueryReadinessResult {
  id: string;
  category: string;
  intentType: GeoBenchmarkQuery["intentType"];
  expectedRoute: string;
  expectedMarkdownTwin: boolean;
  routeInInventory: boolean;
  markdownTwinPolicyMatch: boolean;
  llmsExactMatch: boolean;
  llmsSectionMatch: boolean;
  exportCheck: QueryExportCheck | null;
  readinessScore: number;
  issues: string[];
}

export interface CategoryReadinessSummary {
  category: string;
  totalQueries: number;
  routesValid: number;
  markdownPolicyMatched: number;
  llmsExactListed: number;
  llmsDiscoverable: number;
  avgReadinessScore: number;
  avgFactCoverage: number | null;
}

export interface OfflineReadinessReport {
  status: "pass" | "fail";
  queriesPath: string;
  totalQueries: number;
  routesValid: number;
  markdownPolicyMatched: number;
  llmsExactListed: number;
  llmsDiscoverable: number;
  avgReadinessScore: number;
  exportInspection:
    | { status: "available"; outDir: string; pagesInspected: number; avgFactCoverage: number }
    | { status: "unavailable"; reason: "out-dir-missing"; outDir: string };
  categories: CategoryReadinessSummary[];
  results: QueryReadinessResult[];
}

export interface Ga4ReferralDomainRow {
  domain: string;
  sessions: number;
  engagedSessions: number;
  screenPageViews: number;
  topLandingPages: { path: string; sessions: number }[];
}

export interface Ga4ReferralMeasurement {
  status: "available" | "unavailable";
  reason: string | null;
  missingEnv?: string[];
  detail?: string;
  days: number;
  propertyId: string | null;
  domains: Ga4ReferralDomainRow[];
  totalSessions: number | null;
}

export interface CrawlerUaRow {
  crawler: string;
  estimatedRequests: number;
  statusCounts: { "200": number; "401": number; other: number };
}

export interface UnobservableCrawlerDirectiveRow {
  directive: string;
  reason: "robots-txt-directive-not-http-ua";
}

export interface CloudflareCrawlerMeasurement {
  status: "available" | "unavailable";
  reason: string | null;
  missingEnv?: string[];
  detail?: string;
  window: { from: string; to: string };
  zoneId: string | null;
  crawlers: CrawlerUaRow[];
  unobservableDirectives: UnobservableCrawlerDirectiveRow[];
  markdownNegotiation: {
    estimatedTextMarkdownResponses: number | null;
    estimatedIndexMdRequests: number | null;
  };
}

export interface GeoBenchmarkReport {
  schemaVersion: 1;
  generatedAt: string;
  offline: OfflineReadinessReport;
  referrals: Ga4ReferralMeasurement | null;
  crawlers: CloudflareCrawlerMeasurement | null;
}

export interface ParsedGeoBenchmarkArgs {
  help: boolean;
  queriesPath: string;
  outDir: string;
  json: boolean;
  writeJson: string | null;
  writeMd: string | null;
  measureReferrals: boolean;
  measureCrawlers: boolean;
  days: number;
  crawlerHours: number;
}

export function parseGeoBenchmarkArgs(argv: readonly string[]): ParsedGeoBenchmarkArgs {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      queries: { type: "string", default: DEFAULT_QUERIES_PATH },
      "out-dir": { type: "string", default: DEFAULT_OUT_DIR },
      json: { type: "boolean" },
      "write-json": { type: "string" },
      "write-md": { type: "string" },
      "measure-referrals": { type: "boolean" },
      "measure-crawlers": { type: "boolean" },
      days: { type: "string", default: "7" },
      "crawler-hours": { type: "string", default: "24" },
    },
  });
  if (values.help === true) {
    return {
      help: true,
      queriesPath: DEFAULT_QUERIES_PATH,
      outDir: DEFAULT_OUT_DIR,
      json: false,
      writeJson: null,
      writeMd: null,
      measureReferrals: false,
      measureCrawlers: false,
      days: 7,
      crawlerHours: 24,
    };
  }
  const days = parseCliInteger(values.days, { name: "--days", min: 1, max: 365 });
  const crawlerHours = parseCliInteger(values["crawler-hours"], { name: "--crawler-hours", min: 1, max: 24 });
  return {
    help: false,
    queriesPath: String(values.queries ?? DEFAULT_QUERIES_PATH),
    outDir: String(values["out-dir"] ?? DEFAULT_OUT_DIR),
    json: values.json === true,
    writeJson: typeof values["write-json"] === "string" ? values["write-json"] : null,
    writeMd: typeof values["write-md"] === "string" ? values["write-md"] : null,
    measureReferrals: values["measure-referrals"] === true,
    measureCrawlers: values["measure-crawlers"] === true,
    days,
    crawlerHours,
  };
}

export function loadGeoBenchmarkQueries(queriesPath = DEFAULT_QUERIES_PATH, cwd = process.cwd()): GeoBenchmarkFile {
  const raw = readFileSync(resolve(cwd, queriesPath), "utf8");
  const parsed = GeoBenchmarkFileSchema.parse(JSON.parse(raw));
  const ids = new Set<string>();
  for (const entry of parsed.queries) {
    if (ids.has(entry.id)) throw new Error(`Duplicate GEO benchmark query id: ${entry.id}`);
    ids.add(entry.id);
  }
  return parsed;
}

function routeToExportFile(outDir: string, route: string, filename: "index.html" | "index.md"): string {
  const segments = route.split("/").filter(Boolean);
  return join(outDir, ...segments, filename);
}

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlChildNode = DefaultTreeAdapterTypes.ChildNode;

function walkHtmlTree(node: HtmlNode, visit: (current: HtmlNode) => boolean | void): void {
  if (visit(node) === false) return;
  if ("childNodes" in node && Array.isArray(node.childNodes)) {
    for (const child of node.childNodes as HtmlChildNode[]) {
      walkHtmlTree(child, visit);
    }
  }
}

function getElementAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return el.attrs.find((attr) => attr.name.toLowerCase() === name)?.value;
}

function stripHtmlForTextSearch(html: string): string {
  const chunks: string[] = [];
  walkHtmlTree(parse(html), (node) => {
    if ("tagName" in node && (node.tagName === "script" || node.tagName === "style")) {
      return false;
    }
    if (node.nodeName === "#text" && "value" in node && typeof node.value === "string") {
      chunks.push(node.value);
    }
  });
  return chunks.join(" ").replace(/\s+/g, " ");
}

function extractJsonLdTypes(html: string): { count: number; types: string[] } {
  const types = new Set<string>();
  let count = 0;
  const collectTypes = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) collectTypes(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const rawType = record["@type"];
    if (typeof rawType === "string") types.add(rawType);
    else if (Array.isArray(rawType)) {
      for (const t of rawType) if (typeof t === "string") types.add(t);
    }
    if (Array.isArray(record["@graph"])) collectTypes(record["@graph"]);
  };
  walkHtmlTree(parse(html), (node) => {
    if (!("tagName" in node) || node.tagName !== "script") return;
    const typeAttr = getElementAttr(node as DefaultTreeAdapterTypes.Element, "type");
    if (typeAttr?.toLowerCase() !== "application/ld+json") return false;
    const body = ((node as DefaultTreeAdapterTypes.Element).childNodes ?? [])
      .map((child) => (child.nodeName === "#text" && "value" in child ? child.value : ""))
      .join("")
      .trim();
    if (!body) return false;
    try {
      collectTypes(JSON.parse(body));
      count += 1;
    } catch {
      // Malformed JSON-LD block does not count as valid structured data.
    }
    return false;
  });
  return { count, types: [...types].sort() };
}

function hasMarkdownAlternateLink(html: string, route: string): boolean {
  const expectedHref = `${route}index.md`;
  for (const match of html.matchAll(/<link\b([^>]+)>/gi)) {
    const attrs = match[1] ?? "";
    if (!/\brel=["']alternate["']/i.test(attrs) || !/\btype=["']text\/markdown["']/i.test(attrs)) continue;
    if (attrs.includes(`"${expectedHref}"`) || attrs.includes(`'${expectedHref}'`) || attrs.includes(`${SITE_ORIGIN}${expectedHref}`)) {
      return true;
    }
  }
  return false;
}

function matchFacts(haystack: string, requiredFacts: readonly string[]): { matched: string[]; missing: string[] } {
  const lower = haystack.toLowerCase();
  const matched: string[] = [];
  const missing: string[] = [];
  for (const fact of requiredFacts) {
    if (lower.includes(fact.toLowerCase())) matched.push(fact);
    else missing.push(fact);
  }
  return { matched, missing };
}

function parentRoutePrefix(route: string): string {
  const parts = route.split("/").filter(Boolean);
  if (parts.length <= 1) return route;
  return `/${parts[0]}/`;
}

export function evaluateOfflineReadiness({
  cwd = process.cwd(),
  queriesPath = DEFAULT_QUERIES_PATH,
  outDir = DEFAULT_OUT_DIR,
  routeInventory = PUBLIC_ROUTE_PATHS,
  llmsTxt,
}: {
  cwd?: string;
  queriesPath?: string;
  outDir?: string;
  routeInventory?: readonly string[];
  llmsTxt?: string;
} = {}): OfflineReadinessReport {
  const loaded = loadGeoBenchmarkQueries(queriesPath, cwd);
  const routeSet = new Set(routeInventory);
  const llmsContent = llmsTxt ?? (existsSync(resolve(cwd, "public/llms.txt")) ? readFileSync(resolve(cwd, "public/llms.txt"), "utf8") : "");
  const resolvedOutDir = resolve(cwd, outDir);
  const hasOutDir = existsSync(resolvedOutDir);

  const results: QueryReadinessResult[] = [];
  let pagesInspected = 0;

  for (const query of loaded.queries) {
    const issues: string[] = [];
    const routeInInventory = routeSet.has(query.expectedRoute);
    if (!routeInInventory) issues.push(`expectedRoute ${query.expectedRoute} not in PUBLIC_ROUTE_PATHS`);

    const policyTwin = isNegotiableMarkdownRoute(query.expectedRoute);
    const markdownTwinPolicyMatch = policyTwin === query.expectedMarkdownTwin;
    if (!markdownTwinPolicyMatch) {
      issues.push(`expectedMarkdownTwin=${String(query.expectedMarkdownTwin)} disagrees with route policy (${String(policyTwin)})`);
    }

    const canonicalUrl = `${SITE_ORIGIN}${query.expectedRoute}`;
    const llmsExactMatch = llmsContent.includes(canonicalUrl);
    const llmsSectionMatch = llmsExactMatch || llmsContent.includes(`${SITE_ORIGIN}${parentRoutePrefix(query.expectedRoute)}`);

    let exportCheck: QueryExportCheck | null = null;
    if (hasOutDir) {
      pagesInspected += 1;
      const htmlPath = routeToExportFile(resolvedOutDir, query.expectedRoute, "index.html");
      const htmlPresent = existsSync(htmlPath);
      const html = htmlPresent ? readFileSync(htmlPath, "utf8") : "";
      const jsonLd = htmlPresent ? extractJsonLdTypes(html) : { count: 0, types: [] };
      const markdownAlternateLinked = htmlPresent && hasMarkdownAlternateLink(html, query.expectedRoute);
      const htmlText = htmlPresent ? stripHtmlForTextSearch(html) : "";
      const htmlFacts = matchFacts(htmlText, query.requiredFacts);

      let markdownTwinPresent: boolean | null = null;
      let markdownTwinBytes: number | null = null;
      let markdownFactsMatched: string[] | null = null;
      let markdownFactsMissing: string[] | null = null;
      if (query.expectedMarkdownTwin) {
        const mdPath = routeToExportFile(resolvedOutDir, query.expectedRoute, "index.md");
        markdownTwinPresent = existsSync(mdPath);
        if (markdownTwinPresent) {
          const mdText = readFileSync(mdPath, "utf8");
          markdownTwinBytes = Buffer.byteLength(mdText, "utf8");
          const mdFacts = matchFacts(mdText, query.requiredFacts);
          markdownFactsMatched = mdFacts.matched;
          markdownFactsMissing = mdFacts.missing;
        } else {
          markdownFactsMatched = [];
          markdownFactsMissing = [...query.requiredFacts];
          issues.push(`missing exported Markdown twin ${query.expectedRoute}index.md`);
        }
        if (htmlPresent && !markdownAlternateLinked) {
          issues.push(`missing <link rel="alternate" type="text/markdown"> for ${query.expectedRoute}`);
        }
      }
      if (!htmlPresent) issues.push(`missing exported HTML page ${query.expectedRoute}index.html`);

      const bestMatched = markdownFactsMatched
        ? new Set([...htmlFacts.matched, ...markdownFactsMatched]).size
        : htmlFacts.matched.length;
      const factCoverage = query.requiredFacts.length > 0 ? bestMatched / query.requiredFacts.length : 1;

      exportCheck = {
        htmlPresent,
        jsonLdCount: jsonLd.count,
        jsonLdTypes: jsonLd.types,
        markdownAlternateLinked,
        markdownTwinPresent,
        markdownTwinBytes,
        htmlFactsMatched: htmlFacts.matched,
        htmlFactsMissing: htmlFacts.missing,
        markdownFactsMatched,
        markdownFactsMissing,
        factCoverage,
      };
    }

    // Scoring: static mode (0-100 across route, policy, llms.txt); with export inspection
    // adds HTML/JSON-LD, Markdown twin, and fact coverage weighting.
    let readinessScore: number;
    if (exportCheck) {
      readinessScore = Math.round(
        (routeInInventory ? 15 : 0)
        + (markdownTwinPolicyMatch ? 10 : 0)
        + (llmsExactMatch ? 15 : llmsSectionMatch ? 8 : 0)
        + (exportCheck.htmlPresent ? 15 : 0)
        + (exportCheck.jsonLdCount > 0 ? 10 : 0)
        + (!query.expectedMarkdownTwin || (exportCheck.markdownTwinPresent && exportCheck.markdownAlternateLinked) ? 15 : 0)
        + exportCheck.factCoverage * 20,
      );
    } else {
      readinessScore = Math.round(
        (routeInInventory ? 45 : 0)
        + (markdownTwinPolicyMatch ? 30 : 0)
        + (llmsExactMatch ? 25 : llmsSectionMatch ? 15 : 0),
      );
    }

    results.push({
      id: query.id,
      category: query.category,
      intentType: query.intentType,
      expectedRoute: query.expectedRoute,
      expectedMarkdownTwin: query.expectedMarkdownTwin,
      routeInInventory,
      markdownTwinPolicyMatch,
      llmsExactMatch,
      llmsSectionMatch,
      exportCheck,
      readinessScore,
      issues,
    });
  }

  const byCategory = new Map<string, QueryReadinessResult[]>();
  for (const row of results) {
    const list = byCategory.get(row.category) ?? [];
    list.push(row);
    byCategory.set(row.category, list);
  }
  const categories: CategoryReadinessSummary[] = [...byCategory.entries()].map(([category, rows]) => {
    const exportRows = rows.filter((r) => r.exportCheck !== null);
    return {
      category,
      totalQueries: rows.length,
      routesValid: rows.filter((r) => r.routeInInventory).length,
      markdownPolicyMatched: rows.filter((r) => r.markdownTwinPolicyMatch).length,
      llmsExactListed: rows.filter((r) => r.llmsExactMatch).length,
      llmsDiscoverable: rows.filter((r) => r.llmsSectionMatch).length,
      avgReadinessScore: Math.round((rows.reduce((s, r) => s + r.readinessScore, 0) / rows.length) * 10) / 10,
      avgFactCoverage: exportRows.length
        ? Math.round((exportRows.reduce((s, r) => s + (r.exportCheck?.factCoverage ?? 0), 0) / exportRows.length) * 1000) / 1000
        : null,
    };
  });

  const routesValid = results.filter((r) => r.routeInInventory).length;
  const markdownPolicyMatched = results.filter((r) => r.markdownTwinPolicyMatch).length;
  const llmsExactListed = results.filter((r) => r.llmsExactMatch).length;
  const llmsDiscoverable = results.filter((r) => r.llmsSectionMatch).length;
  const avgReadinessScore = Math.round((results.reduce((s, r) => s + r.readinessScore, 0) / results.length) * 10) / 10;
  const hasFailures = results.some((r) => r.issues.length > 0);

  const exportInspection: OfflineReadinessReport["exportInspection"] = hasOutDir
    ? {
        status: "available",
        outDir,
        pagesInspected,
        avgFactCoverage: Math.round(
          (results.reduce((s, r) => s + (r.exportCheck?.factCoverage ?? 0), 0) / results.length) * 1000,
        ) / 1000,
      }
    : { status: "unavailable", reason: "out-dir-missing", outDir };

  return {
    status: hasFailures ? "fail" : "pass",
    queriesPath,
    totalQueries: results.length,
    routesValid,
    markdownPolicyMatched,
    llmsExactListed,
    llmsDiscoverable,
    avgReadinessScore,
    exportInspection,
    categories,
    results,
  };
}

const Ga4ReportSchema = z.object({
  kind: z.literal("analyticsData#runReport").optional(),
  dimensionHeaders: z.array(z.object({ name: z.string() })).min(2),
  metricHeaders: z.array(z.object({ name: z.string() })).min(3),
  rowCount: z.number().int().nonnegative().optional(),
  rows: z.array(z.object({
    dimensionValues: z.array(z.object({ value: z.string() })).min(2),
    metricValues: z.array(z.object({ value: z.string() })).min(3),
  })).optional(),
});

export async function collectGa4AiReferrals({
  env = process.env,
  days = 7,
  fetchImpl = fetch,
}: {
  env?: Readonly<Record<string, string | undefined>>;
  days?: number;
  fetchImpl?: typeof fetch;
} = {}): Promise<Ga4ReferralMeasurement> {
  const missingEnv: string[] = [];
  const propertyId = env.GA4_PROPERTY_ID?.trim() ?? "";
  if (!propertyId || !/^\d+$/.test(propertyId)) missingEnv.push("GA4_PROPERTY_ID");
  if (!env.GA4_ACCESS_TOKEN?.trim() && !env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) {
    missingEnv.push("GA4_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS");
  }
  if (missingEnv.length > 0) {
    return {
      status: "unavailable",
      reason: "missing-credentials",
      missingEnv,
      detail: `Missing required GA4 environment variable(s): ${missingEnv.join(", ")}`,
      days,
      propertyId: propertyId && /^\d+$/.test(propertyId) ? propertyId : null,
      domains: [],
      totalSessions: null,
    };
  }

  let token: string;
  try {
    token = env.GA4_ACCESS_TOKEN?.trim()
      ? env.GA4_ACCESS_TOKEN.trim()
      : await serviceAccountAccessToken(
          env.GOOGLE_APPLICATION_CREDENTIALS as string,
          "https://www.googleapis.com/auth/analytics.readonly",
          "GA4",
        );
  } catch (error) {
    return {
      status: "unavailable",
      reason: "ga4-auth-failed",
      detail: error instanceof Error ? error.message : String(error),
      days,
      propertyId,
      domains: [],
      totalSessions: null,
    };
  }

  try {
    const response = await fetchImpl(`${GA4_BASE}${propertyId}:runReport`, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        dateRanges: [{ startDate: `${days}daysAgo`, endDate: "yesterday" }],
        dimensions: [{ name: "sessionSource" }, { name: "landingPagePlusQueryString" }],
        metrics: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "screenPageViews" }],
        dimensionFilter: {
          orGroup: {
            expressions: AI_REFERRAL_DOMAINS.map((domain) => ({
              filter: {
                fieldName: "sessionSource",
                stringFilter: { matchType: "CONTAINS", value: domain, caseSensitive: false },
              },
            })),
          },
        },
        limit: GA4_ROW_LIMIT,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        status: "unavailable",
        reason: `ga4-http-${response.status}`,
        detail: `GA4 Data API returned HTTP ${response.status}`,
        days,
        propertyId,
        domains: [],
        totalSessions: null,
      };
    }
    const parsedEnvelope = Ga4ReportSchema.safeParse(await response.json());
    if (!parsedEnvelope.success) {
      return {
        status: "unavailable",
        reason: "ga4-invalid-envelope",
        detail: "GA4 runReport response did not match expected headers/rows envelope",
        days,
        propertyId,
        domains: [],
        totalSessions: null,
      };
    }
    const payload = parsedEnvelope.data;
    const dimNames = payload.dimensionHeaders.slice(0, 2).map((header) => header.name);
    const metricNames = payload.metricHeaders.slice(0, 3).map((header) => header.name);
    if (
      dimNames.some((name, idx) => name !== GA4_EXPECTED_DIMENSIONS[idx])
      || metricNames.some((name, idx) => name !== GA4_EXPECTED_METRICS[idx])
    ) {
      return {
        status: "unavailable",
        reason: "ga4-invalid-envelope",
        detail: "GA4 runReport headers did not match requested dimensions/metrics",
        days,
        propertyId,
        domains: [],
        totalSessions: null,
      };
    }
    const rows = payload.rows ?? [];
    if ((payload.rowCount ?? 0) >= GA4_ROW_LIMIT || rows.length >= GA4_ROW_LIMIT) {
      return {
        status: "unavailable",
        reason: "ga4-result-truncated",
        detail: `GA4 runReport hit or exceeded the ${GA4_ROW_LIMIT}-row cap (rows=${rows.length}, rowCount=${payload.rowCount ?? "unspecified"})`,
        days,
        propertyId,
        domains: [],
        totalSessions: null,
      };
    }
    if (payload.rowCount !== undefined && payload.rowCount !== rows.length) {
      return {
        status: "unavailable",
        reason: "ga4-row-count-mismatch",
        detail: `GA4 runReport declared ${payload.rowCount} rows but returned ${rows.length}`,
        days,
        propertyId,
        domains: [],
        totalSessions: null,
      };
    }
    const byDomain = new Map<string, { sessions: number; engagedSessions: number; screenPageViews: number; pages: Map<string, number> }>();
    for (const domain of AI_REFERRAL_DOMAINS) {
      byDomain.set(domain, { sessions: 0, engagedSessions: 0, screenPageViews: 0, pages: new Map() });
    }
    for (const row of rows) {
      const rawMetrics = [row.metricValues[0].value, row.metricValues[1].value, row.metricValues[2].value];
      if (!rawMetrics.every(isNonNegativeDecimal)) {
        return {
          status: "unavailable",
          reason: "ga4-invalid-metric-value",
          detail: `Non-numeric GA4 metric value encountered: ${rawMetrics.join(", ")}`,
          days,
          propertyId,
          domains: [],
          totalSessions: null,
        };
      }
      const sessions = Number(rawMetrics[0]);
      const engaged = Number(rawMetrics[1]);
      const views = Number(rawMetrics[2]);
      if (!Number.isFinite(sessions) || !Number.isFinite(engaged) || !Number.isFinite(views)) {
        return {
          status: "unavailable",
          reason: "ga4-invalid-metric-value",
          detail: "Non-finite GA4 metric value encountered",
          days,
          propertyId,
          domains: [],
          totalSessions: null,
        };
      }
      const source = row.dimensionValues[0].value.toLowerCase();
      const landing = row.dimensionValues[1].value.split("?", 1)[0] || "/";
      const matched = AI_REFERRAL_DOMAINS.find((d) => source.includes(d));
      if (!matched) continue;
      const bucket = byDomain.get(matched)!;
      bucket.sessions += sessions;
      bucket.engagedSessions += engaged;
      bucket.screenPageViews += views;
      bucket.pages.set(landing, (bucket.pages.get(landing) ?? 0) + sessions);
    }
    const domains: Ga4ReferralDomainRow[] = [...byDomain.entries()].map(([domain, stats]) => ({
      domain,
      sessions: stats.sessions,
      engagedSessions: stats.engagedSessions,
      screenPageViews: stats.screenPageViews,
      topLandingPages: [...stats.pages.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([path, sessions]) => ({ path, sessions })),
    }));
    const totalSessions = domains.reduce((sum, d) => sum + d.sessions, 0);
    return { status: "available", reason: null, days, propertyId, domains, totalSessions };
  } catch (error) {
    return {
      status: "unavailable",
      reason: "ga4-request-failed",
      detail: error instanceof Error ? error.message : String(error),
      days,
      propertyId,
      domains: [],
      totalSessions: null,
    };
  }
}

const CfEnvelopeSchema = z.object({
  errors: z.array(z.object({ message: z.string() }).passthrough()).nullish(),
  data: z.object({
    viewer: z.object({
      zones: z.array(z.object({ zoneTag: z.string() }).passthrough()),
    }),
  }).nullish(),
});
const CfCountRow = z.object({ count: z.number().finite().nonnegative() });
const CfCountRowsSchema = z.array(CfCountRow).max(1);
const CfCrawlerRowsSchema = z.array(CfCountRow.extend({
  dimensions: z.object({ edgeResponseStatus: z.number().int().min(0).max(999) }),
})).max(999);

export async function collectCloudflareAiCrawlers({
  env = process.env,
  hours = 24,
  nowMs = Date.now(),
  fetchImpl = fetch,
}: {
  env?: Readonly<Record<string, string | undefined>>;
  hours?: number;
  nowMs?: number;
  fetchImpl?: typeof fetch;
} = {}): Promise<CloudflareCrawlerMeasurement> {
  const toMs = nowMs - INGESTION_LAG_MS;
  const fromMs = toMs - hours * 3_600_000;
  const window = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };

  const unobservableDirectives: UnobservableCrawlerDirectiveRow[] = UNOBSERVABLE_AI_ROBOTS_DIRECTIVES.map((directive) => ({
    directive,
    reason: "robots-txt-directive-not-http-ua",
  }));

  const token = env.CLOUDFLARE_ZONE_ANALYTICS_READ?.trim() ?? "";
  const explicitZone = env.CLOUDFLARE_ZONE_ID?.trim();
  if (!token) {
    return {
      status: "unavailable",
      reason: "missing-credentials",
      missingEnv: ["CLOUDFLARE_ZONE_ANALYTICS_READ"],
      detail: "Missing required Cloudflare environment variable: CLOUDFLARE_ZONE_ANALYTICS_READ (Zone / Analytics / Read)",
      window,
      zoneId: explicitZone ?? null,
      crawlers: [],
      unobservableDirectives,
      markdownNegotiation: { estimatedTextMarkdownResponses: null, estimatedIndexMdRequests: null },
    };
  }
  if (explicitZone && !/^[a-f0-9]{32}$/i.test(explicitZone)) {
    return {
      status: "unavailable",
      reason: "invalid-zone-id",
      detail: "CLOUDFLARE_ZONE_ID must be a 32-character hex zone ID",
      window,
      zoneId: null,
      crawlers: [],
      unobservableDirectives,
      markdownNegotiation: { estimatedTextMarkdownResponses: null, estimatedIndexMdRequests: null },
    };
  }

  let zoneId = explicitZone ?? null;
  try {
    if (!zoneId) {
      const zoneRes = await fetchImpl(CLOUDFLARE_ZONE_LOOKUP_URL, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!zoneRes.ok) {
        await zoneRes.body?.cancel();
        throw new Error(`zone-lookup-http-${zoneRes.status}`);
      }
      const resolved = z.object({
        success: z.literal(true),
        result: z.array(z.object({ id: z.string().regex(/^[a-f0-9]{32}$/i), name: z.literal("pharos.watch") })).length(1),
      }).parse(await zoneRes.json());
      zoneId = resolved.result[0].id;
    }

    const baseFilter = `datetime_geq: $from, datetime_lt: $to, clientRequestHTTPHost: "pharos.watch", requestSource: "eyeball"`;
    const crawlerSelections = AI_CRAWLER_USER_AGENTS.map(
      (ua, idx) => crawlerStatusSelection(ua, idx, baseFilter, ""),
    ).join("\n");
    const markdownSelection = [
      `mdType: httpRequestsAdaptiveGroups(limit: 1, filter: {${baseFilter}, edgeResponseContentTypeName: "md"}) { count }`,
      `mdPath: httpRequestsAdaptiveGroups(limit: 1, filter: {${baseFilter}, clientRequestPath_like: "%/index.md"}) { count }`,
    ].join("\n");

    const gqlRes = await fetchImpl(CLOUDFLARE_GRAPHQL_URL, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query GeoCrawlerTelemetry($zone: string!, $from: Time!, $to: Time!) {
          viewer { zones(filter: {zoneTag: $zone}) { zoneTag ${crawlerSelections}\n${markdownSelection} } }
        }`,
        variables: { zone: zoneId, ...window },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!gqlRes.ok) {
      await gqlRes.body?.cancel();
      throw new Error(`cloudflare-http-${gqlRes.status}`);
    }
    const parsed = CfEnvelopeSchema.parse(await gqlRes.json());
    if (parsed.errors?.length) {
      const msg = parsed.errors.map((e) => e.message.replaceAll(token, "[redacted]")).join("; ");
      throw new Error(`cloudflare-graphql-errors: ${msg.slice(0, 300)}`);
    }
    const zone = parsed.data?.viewer.zones[0];
    if (!zone || zone.zoneTag !== zoneId) throw new Error("zone-unavailable");

    const sumCount = (raw: unknown): number =>
      CfCountRowsSchema.parse(raw).reduce((sum, row) => sum + row.count, 0);

    const crawlers: CrawlerUaRow[] = AI_CRAWLER_USER_AGENTS.map((crawler, idx) => {
      const statusCounts = { "200": 0, "401": 0, other: 0 };
      for (const { count, dimensions: { edgeResponseStatus: status } } of CfCrawlerRowsSchema.parse(zone[`c${idx}`])) {
        statusCounts[status === 200 || status === 401 ? status : "other"] += count;
      }
      return { crawler, estimatedRequests: statusCounts[200] + statusCounts[401] + statusCounts.other, statusCounts };
    });
    const estimatedTextMarkdownResponses = sumCount(zone.mdType);
    const estimatedIndexMdRequests = sumCount(zone.mdPath);

    return {
      status: "available",
      reason: null,
      window,
      zoneId,
      crawlers,
      unobservableDirectives,
      markdownNegotiation: { estimatedTextMarkdownResponses, estimatedIndexMdRequests },
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: "cloudflare-query-failed",
      detail: error instanceof Error ? error.message : String(error),
      window,
      zoneId,
      crawlers: [],
      unobservableDirectives,
      markdownNegotiation: { estimatedTextMarkdownResponses: null, estimatedIndexMdRequests: null },
    };
  }
}

export function renderGeoBenchmarkMarkdown(report: GeoBenchmarkReport): string {
  const { offline, referrals, crawlers } = report;
  const lines = [
    "# Pharos GEO Citation Benchmark Report",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Queries:** ${offline.totalQueries} (${offline.routesValid}/${offline.totalQueries} routes in inventory, ${offline.markdownPolicyMatched}/${offline.totalQueries} Markdown twin policy parity)`,
    `- **llms.txt coverage:** ${offline.llmsExactListed}/${offline.totalQueries} exact URL matches, ${offline.llmsDiscoverable}/${offline.totalQueries} discoverable via section/exact links`,
    `- **Average readiness score:** ${offline.avgReadinessScore}/100`,
    offline.exportInspection.status === "available"
      ? `- **Static export inspection (${offline.exportInspection.outDir}):** ${offline.exportInspection.pagesInspected} pages inspected, average fact coverage ${(offline.exportInspection.avgFactCoverage * 100).toFixed(1)}%`
      : `- **Static export inspection:** unavailable (${offline.exportInspection.reason}: \`${offline.exportInspection.outDir}\` not built)`,
    "",
    "## Readiness by Category",
    "",
    "| Category | Queries | Routes OK | MD Policy OK | llms.txt Exact | llms.txt Discoverable | Avg Score | Fact Coverage |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...offline.categories.map(
      (cat) =>
        `| ${cat.category} | ${cat.totalQueries} | ${cat.routesValid} | ${cat.markdownPolicyMatched} | ${cat.llmsExactListed} | ${cat.llmsDiscoverable} | ${cat.avgReadinessScore} | ${cat.avgFactCoverage === null ? "n/a" : `${(cat.avgFactCoverage * 100).toFixed(1)}%`} |`,
    ),
  ];

  const failures = offline.results.filter((r) => r.issues.length > 0);
  if (failures.length > 0) {
    lines.push("", "## Offline Readiness Issues", "");
    for (const fail of failures) {
      lines.push(`- \`${fail.id}\` (${fail.expectedRoute}): ${fail.issues.join("; ")}`);
    }
  }

  if (referrals) {
    lines.push("", "## Live GA4 AI Referrals", "");
    if (referrals.status !== "available") {
      lines.push(`Status: **unavailable** (\`${referrals.reason}\`) — ${referrals.detail ?? ""}`);
    } else {
      lines.push(`Window: last ${referrals.days} days ending yesterday. Total AI-referred sessions: **${referrals.totalSessions}**.`, "");
      lines.push("| Domain | Sessions | Engaged | Pageviews |", "| --- | ---: | ---: | ---: |");
      for (const row of referrals.domains) {
        lines.push(`| ${row.domain} | ${row.sessions} | ${row.engagedSessions} | ${row.screenPageViews} |`);
      }
    }
  }

  if (crawlers) {
    lines.push("", "## Live Cloudflare AI Crawler & Markdown Negotiation Telemetry", "");
    if (crawlers.status !== "available") {
      lines.push(`Status: **unavailable** (\`${crawlers.reason}\`) — ${crawlers.detail ?? ""}`);
    } else {
      lines.push(
        `Window: \`${crawlers.window.from}\` to \`${crawlers.window.to}\` (eyeball adaptive estimates).`,
        `- \`text/markdown\` edge responses: **${crawlers.markdownNegotiation.estimatedTextMarkdownResponses}**`,
        `- \`*/index.md\` direct twin requests: **${crawlers.markdownNegotiation.estimatedIndexMdRequests}**`,
        "",
        "| AI Crawler UA | Estimated requests | HTTP 200 | HTTP 401 | Other |",
        "| --- | ---: | ---: | ---: | ---: |",
        ...crawlers.crawlers.map((row) => `| ${row.crawler} | ${row.estimatedRequests} | ${row.statusCounts[200]} | ${row.statusCounts[401]} | ${row.statusCounts.other} |`),
        "",
        `Unobservable robots.txt directives (not emitted as HTTP User-Agent headers): ${crawlers.unobservableDirectives.map((row) => `\`${row.directive}\``).join(", ")}.`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

runDirectCli(import.meta.url, async () => {
  const args = parseGeoBenchmarkArgs(process.argv.slice(2));
  if (writeCliHelpIfRequested({ help: args.help }, USAGE)) return;

  assertCliUsage(existsSync(resolve(args.queriesPath)), `Queries file not found: ${args.queriesPath}`);
  if (args.measureReferrals || args.measureCrawlers) loadRepoEnvLocal();

  const offline = evaluateOfflineReadiness({ queriesPath: args.queriesPath, outDir: args.outDir });
  const referrals = args.measureReferrals ? await collectGa4AiReferrals({ days: args.days }) : null;
  const crawlers = args.measureCrawlers ? await collectCloudflareAiCrawlers({ hours: args.crawlerHours }) : null;

  const report: GeoBenchmarkReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    offline,
    referrals,
    crawlers,
  };

  const markdown = renderGeoBenchmarkMarkdown(report);
  const serializedJson = `${JSON.stringify(report, null, 2)}\n`;
  if (args.writeJson) writeFileResolved(args.writeJson, serializedJson);
  if (args.writeMd) writeFileResolved(args.writeMd, markdown);

  process.stdout.write(args.json ? serializedJson : markdown);

  if (
    offline.status !== "pass"
    || (referrals && referrals.status !== "available")
    || (crawlers && crawlers.status !== "available")
  ) {
    process.exitCode = 1;
  }
}, { label: "geo:benchmark", usage: USAGE });
