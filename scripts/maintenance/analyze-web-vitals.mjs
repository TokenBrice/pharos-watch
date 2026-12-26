#!/usr/bin/env node

import { loadRepoEnvLocal } from "../lib/smoke-runtime.mjs";
import { appendFileSync } from "node:fs";
import { serviceAccountAccessToken } from "../lib/google-service-account.mjs";
import { parseCliInteger, parseStrictCliArgs, runDirectCli, writeFileResolved } from "../lib/cli-args.mjs";

export const VITAL_BUDGETS = { LCP: 2500, INP: 200, CLS: 0.1, TTFB: 800, FCP: 1800, "fresh_data_ready:home-hero": 10_000, "fresh_data_ready:detail-summary": 10_000 };
const GA4_BASE = "https://analyticsdata.googleapis.com/v1beta/properties/";
const RATING_DIMENSIONS = ["pagePath", "deviceCategory", "customEvent:name", "customEvent:rating"];
const EXACT_DIMENSIONS = ["eventName", "pagePath", "customEvent:name", "customEvent:value", "customEvent:id", "customEvent:navigation_type"];
const GOOD_SHARE = 0.75;
const DIMENSION_GUIDANCE = "Do not register raw unique id as a GA4 dimension. Use rating mode or an event-level export for exact p75.";
const CRUX_METRICS = {
  LCP: "largest_contentful_paint", INP: "interaction_to_next_paint", CLS: "cumulative_layout_shift",
};
const CRUX_URLS = ["https://pharos.watch/", "https://pharos.watch/safety-scores/"];

export function routeFamily(path) {
  if (path === "/") return "home";
  if (/^\/stablecoin\/[^/]+\/?$/.test(path)) return "stablecoin-detail";
  if (/^\/(?:docs|methodology|privacy|about)(?:\/|$)/.test(path)) return "prose";
  return path.split("/").filter(Boolean)[0] || "unknown";
}

export function summarizeVitals(rows) {
  const finalMetrics = new Map();
  for (const row of rows) {
    const [event, path, name, raw, id, navigation, surface] = row.dimensionValues.map((cell) => cell.value);
    if ([path, name, raw, id, surface, navigation].includes("(other)")) {
      throw new Error("GA4 report contains cardinality-limited (other) rows; p75 cannot be computed reliably");
    }
    if ((event === "web_vital" && name === "(not set)")
      || (event === "fresh_data_ready" && surface === "(not set)")) {
      throw new Error("Missing GA4 event dimensions: verify name and surface. " + DIMENSION_GUIDANCE);
    }
    const metric = event === "fresh_data_ready" ? `${event}:${surface}` : name;
    if (!Object.hasOwn(VITAL_BUDGETS, metric)) continue;
    if (!path?.startsWith("/") || !id || id === "(not set)" || !raw?.trim() || raw === "(not set)" || !navigation || navigation === "(not set)") {
      throw new Error("Missing GA4 event dimensions: verify pagePath, name, value, navigation_type and readiness surface. " + DIMENSION_GUIDANCE);
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid numeric value for ${metric}`);
    const key = JSON.stringify([event, path, metric, id, navigation]);
    const previous = finalMetrics.get(key);
    // web-vitals can update a metric ID; retain the final/worst cumulative value.
    if (!previous || value > previous.value) finalMetrics.set(key, { family: routeFamily(path), metric, value, navigation });
  }
  const groups = new Map();
  for (const row of finalMetrics.values()) {
    const key = `${row.family}|${row.metric}|${row.navigation}`;
    if (!groups.has(key)) groups.set(key, { ...row, values: [] });
    groups.get(key).values.push(row.value);
  }
  return [...groups.values()].map(({ family, metric, navigation, values }) => {
    values.sort((a, b) => a - b);
    const p75 = values[Math.ceil(values.length * 0.75) - 1];
    return { family, metric, navigation, samples: values.length, p75, budget: VITAL_BUDGETS[metric], overBudget: p75 > VITAL_BUDGETS[metric] };
  }).sort((a, b) => `${a.family}/${a.metric}/${a.navigation}`.localeCompare(`${b.family}/${b.metric}/${b.navigation}`));
}

export function summarizeRatings(rows, byFamily = false) {
  const groups = new Map();
  for (const row of rows) {
    const [path, device, metric, rating] = row.dimensionValues.map((cell) => cell.value);
    if (!Object.hasOwn(VITAL_BUDGETS, metric) || !path?.startsWith("/")) continue;
    const rawCount = row.metricValues?.[0]?.value;
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : NaN;
    if (!Number.isSafeInteger(count)) throw new Error("Invalid GA4 eventCount");
    const route = byFamily ? routeFamily(path) : path;
    const key = JSON.stringify([route, device, metric]);
    const group = groups.get(key) ?? { path: route, device, metric, good: 0, needsImprovement: 0, poor: 0, unknown: 0 };
    const bin = rating === "good" ? "good" : rating === "needs-improvement" ? "needsImprovement" : rating === "poor" ? "poor" : "unknown";
    group[bin] += count;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const rated = group.good + group.needsImprovement + group.poor;
    const total = rated + group.unknown;
    const ratedGoodShare = rated > 0 ? group.good / rated : null;
    const verdict = group.good / total >= GOOD_SHARE ? "pass"
      : (group.good + group.unknown) / total < GOOD_SHARE ? "fail" : "unknown";
    return { ...group, rated, total, ratedGoodShare, verdict };
  }).sort((a, b) => `${a.path}/${a.device}/${a.metric}`.localeCompare(`${b.path}/${b.device}/${b.metric}`));
}

async function ga4Response(response) {
  if (!response.ok) throw new Error(`GA4 Data API HTTP ${response.status}: ${await response.text()}`);
  return response.json();
}

export async function readGa4Report(property, accessToken, days, mode = "auto", fetcher = fetch) {
  const url = `${GA4_BASE}${property}`;
  const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };
  const readFailure = (error) => ({ status: "unknown", reason: "ga4-read-failed", detail: error.message });
  let available;
  try {
    const metadata = await ga4Response(await fetcher(`${url}/metadata`, {
      headers, redirect: "error", signal: AbortSignal.timeout(60_000),
    }));
    if (!Array.isArray(metadata.dimensions)) throw new Error("Invalid GA4 property metadata");
    available = new Set(metadata.dimensions.map(({ apiName }) => apiName));
  } catch (error) {
    const failure = readFailure(error);
    return { ratings: mode === "exact" ? null : failure, exact: mode === "rating" ? null : failure };
  }
  const includeReadiness = available.has("customEvent:surface");
  const webVital = ["web_vital"];
  return {
    ratings: mode === "exact" ? null : await run(RATING_DIMENSIONS, webVital, summarizeRatings),
    exact: mode === "rating" ? null : await run(
      includeReadiness ? [...EXACT_DIMENSIONS, "customEvent:surface"] : EXACT_DIMENSIONS,
      includeReadiness ? [...webVital, "fresh_data_ready"] : webVital,
      summarizeVitals,
    ),
  };

  async function run(dimensions, events, summarize) {
    const missingDimensions = dimensions.filter((name) => !available.has(name));
    if (missingDimensions.length > 0) return { status: "unknown", reason: "unregistered-dimensions", missingDimensions, detail: DIMENSION_GUIDANCE };
    let rows, quality;
    try {
      ({ rows, quality } = await readGa4Rows(url, headers, days, dimensions, events, fetcher));
    } catch (error) {
      return readFailure(error);
    }
    if (quality.cardinalityLoss || quality.thresholded || quality.sampling.length) {
      return { status: "unknown", reason: "incomplete-ga4-report", quality, rowsRead: rows.length };
    }
    let groups;
    try {
      groups = summarize(rows);
    } catch (error) {
      return { status: "unknown", reason: "invalid-observations", detail: error.message, quality, rowsRead: rows.length };
    }
    return groups.length
      ? { status: "ok", quality, rowsRead: rows.length, groups, ...(summarize === summarizeRatings && { families: summarizeRatings(rows, true) }) }
      : { status: "unknown", reason: "no-data", quality, rowsRead: rows.length };
  }
}

async function readGa4Rows(url, headers, days, dimensions, events, fetcher) {
  const rows = [];
  const quality = { cardinalityLoss: false, thresholded: false, sampling: [] };
  let count;
  do {
    const report = await ga4Response(await fetcher(`${url}:runReport`, {
      method: "POST", redirect: "error", headers,
      body: JSON.stringify({ dateRanges: [{ startDate: `${days}daysAgo`, endDate: "yesterday" }],
        dimensions: dimensions.map((name) => ({ name })), metrics: [{ name: "eventCount" }],
        dimensionFilter: { filter: { fieldName: "eventName", inListFilter: { values: events } } },
        orderBys: dimensions.map((dimensionName) => ({ dimension: { dimensionName } })),
        limit: 100_000, offset: rows.length }), signal: AbortSignal.timeout(60_000),
    }));
    const page = report.rows ?? [];
    if (!Number.isSafeInteger(report.rowCount ?? 0) || (report.rowCount ?? 0) < 0 || !Array.isArray(page)) {
      throw new Error("Invalid GA4 report shape");
    }
    if (count !== undefined && count !== report.rowCount) throw new Error("GA4 rowCount changed during pagination");
    count = report.rowCount ?? 0;
    if (rows.length < count && !page.length) throw new Error("GA4 report pagination ended before rowCount");
    quality.cardinalityLoss ||= Boolean(report.metadata?.dataLossFromOtherRow)
      || page.some((row) => row.dimensionValues.some((cell) => cell.value === "(other)"));
    quality.thresholded ||= Boolean(report.metadata?.subjectToThresholding);
    for (const sample of report.metadata?.samplingMetadatas ?? []) {
      if (!quality.sampling.some((prior) => JSON.stringify(prior) === JSON.stringify(sample))) quality.sampling.push(sample);
    }
    rows.push(...page);
    if (rows.length > count) throw new Error("GA4 returned more rows than rowCount");
  } while (rows.length < count);
  return { rows, quality };
}

export async function queryCrux(key, fetcher = fetch) {
  const endpoint = new URL("https://chromeuxreport.googleapis.com/v1/records:queryRecord");
  endpoint.searchParams.set("key", key);
  return Promise.all(CRUX_URLS.map(async (url) => {
    const target = { url, formFactor: "PHONE" };
    let record;
    try {
      const response = await fetcher(endpoint, {
        method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, metrics: Object.values(CRUX_METRICS) }),
        signal: AbortSignal.timeout(30_000),
      });
      const payload = await response.json();
      if (!response.ok) {
        const reason = response.status === 404 && payload.error?.status === "NOT_FOUND" ? "no data" : `crux-http-${response.status}`;
        return { ...target, status: "unknown", reason };
      }
      record = payload.record;
    } catch {
      return { ...target, status: "unknown", reason: "crux-read-failed" };
    }
    const metrics = Object.entries(CRUX_METRICS).map(([metric, field]) => {
      const raw = record?.metrics?.[field]?.percentiles?.p75;
      const value = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
      const p75 = Number.isFinite(value) && value >= 0 ? value : null;
      const budget = VITAL_BUDGETS[metric];
      return { metric, p75, budget, verdict: p75 === null ? "unknown" : p75 <= budget ? "pass" : "fail" };
    });
    const hasData = metrics.some(({ p75 }) => p75 !== null);
    return { ...target, status: hasData ? "ok" : "unknown", reason: hasData ? null : "no data",
      collectionPeriod: record?.collectionPeriod ?? null, metrics };
  }));
}

export function hasBudgetFailure({ ratings, exact, crux }) {
  return Boolean(ratings?.families?.some((group) => group.verdict === "fail")
    || exact?.groups?.some((group) => group.overBudget)
    || crux?.some((row) => row.metrics?.some((metric) => metric.verdict === "fail")));
}

async function accessToken(env) {
  if (env.GA4_ACCESS_TOKEN) return env.GA4_ACCESS_TOKEN;
  if (!env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error("Missing GA4 credentials: set GA4_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS (service-account JSON file with property Viewer access)");
  return serviceAccountAccessToken(env.GOOGLE_APPLICATION_CREDENTIALS, "https://www.googleapis.com/auth/analytics.readonly", "GA4");
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    days: { type: "string", default: "7" }, mode: { type: "string", default: "auto" }, out: { type: "string" }, "fail-on-budget": { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: npm run analyze:web-vitals -- [--days 7] [--mode auto|rating|exact] [--out report.json] [--fail-on-budget]\nRead-only GA4 Data API report. Requires GA4_PROPERTY_ID plus GA4_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS. Optional CRUX_API_KEY checks the homepage and Safety Scores on phones. --fail-on-budget exits 1 for failing route-family ratings, exact p75 or CrUX metrics.");
    return;
  }
  const mode = values.mode;
  if (!["auto", "rating", "exact"].includes(mode)) throw new Error("--mode must be auto, rating or exact");
  loadRepoEnvLocal();
  const property = process.env.GA4_PROPERTY_ID;
  if (!property || !/^\d+$/.test(property)) throw new Error("Missing/invalid GA4_PROPERTY_ID: set the numeric GA4 property ID (not the G- measurement ID)");
  const days = parseCliInteger(values.days, { name: "--days", min: 1, max: 365 });
  const ga4 = await readGa4Report(property, await accessToken(process.env), days, mode);
  const crux = process.env.CRUX_API_KEY ? await queryCrux(process.env.CRUX_API_KEY) : null;
  const report = { generatedAt: new Date().toISOString(), days, ending: "yesterday", ...ga4, crux };
  if (values.out) writeFileResolved(String(values.out), JSON.stringify(report, null, 2));

  const lines = [values["fail-on-budget"] ? "## GA4 observed Web Vitals" : "## GA4 observed Web Vitals (advisory)", `Previous ${days} complete days ending yesterday in the GA property timezone.`];
  const cell = (value) => String(value).replace(/[|<>\r\n]/g, (char) => `&#${char.charCodeAt(0)};`);
  for (const [title, result] of [["Rating distribution", ga4.ratings], ["Unique-ID p75", ga4.exact]]) {
    if (!result) continue;
    lines.push("", `### ${title}`);
    if (result.quality) lines.push(`${result.rowsRead} report rows. Cardinality loss: ${result.quality.cardinalityLoss}. Thresholded: ${result.quality.thresholded}. Sampling: ${JSON.stringify(result.quality.sampling)}.`);
    if (result.status !== "ok") {
      lines.push(`Unknown (${result.reason}). ${cell([result.missingDimensions?.join(", "), result.detail].filter(Boolean).join(". "))}`);
      continue;
    }
    if (result === ga4.ratings) {
      lines.push("Event counts include repeated emissions. The verdict is unknown if missing ratings could change the 75% result.");
      for (const [label, groups] of [["Route family", result.families], ["Page", result.groups]]) {
        lines.push("", `#### ${label} by device`,
          `| ${label} | Device | Metric | Good | Needs improvement | Poor | Unknown | Rated | Total | Rated good share | Verdict |`,
          "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
          ...groups.map((g) => `| ${cell(g.path)} | ${cell(g.device)} | ${g.metric} | ${g.good} | ${g.needsImprovement} | ${g.poor} | ${g.unknown} | ${g.rated} | ${g.total} | ${g.ratedGoodShare === null ? "unknown" : (g.ratedGoodShare * 100).toFixed(1) + "%"} | ${g.verdict} |`));
      }
    } else {
      lines.push("Nearest-rank p75 uses the maximum value per metric ID. CLS is unitless. Other values are milliseconds.",
        "| Route family | Metric | Navigation | n | p75 | Budget | Verdict |", "| --- | --- | --- | ---: | ---: | ---: | --- |",
        ...result.groups.map((g) => `| ${cell(g.family)} | ${g.metric} | ${cell(g.navigation)} | ${g.samples} | ${g.p75.toFixed(g.metric === "CLS" ? 4 : 0)} | ${g.budget} | ${g.overBudget ? "over budget" : "within budget"} |`));
    }
  }
  if (crux) {
    lines.push("", "### CrUX phone p75", ...crux.map((row) =>
      `- ${row.url} — ${row.status === "unknown" ? `unknown (${row.reason})` : row.metrics.map(
        (m) => `${m.metric} ${m.p75 ?? "unknown"} (${m.verdict})`).join(", ")}`));
  }
  const summary = lines.join("\n") + "\n";
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (values["fail-on-budget"] && hasBudgetFailure(report)) process.exitCode = 1;
  const modes = [ga4.ratings, ga4.exact];
  const failedRead = modes.find((result) => result?.reason === "ga4-read-failed");
  if (failedRead && !modes.some((result) => result?.status === "ok")) {
    throw new Error(failedRead.detail);
  }
});
