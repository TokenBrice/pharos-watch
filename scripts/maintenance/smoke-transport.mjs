#!/usr/bin/env node

import { parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { assert, ensureHttpUrl, readEnvFirst, readPositiveIntEnv } from "../lib/smoke-runtime.mjs";

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_API_URL = "http://api.pharos.watch/api/health?smoke=transport";
const DEFAULT_SITE_API_URL = "http://site-api.pharos.watch/api/stablecoins?limit=1&smoke=transport";

function parseArgs(argv) {
  const args = {
    apiUrl: readEnvFirst("SMOKE_TRANSPORT_API_URL", DEFAULT_API_URL),
    siteApiUrl: readEnvFirst("SMOKE_TRANSPORT_SITE_API_URL", DEFAULT_SITE_API_URL),
    timeoutMs: readPositiveIntEnv("SMOKE_TRANSPORT_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
  };

  const { values } = parseStrictCliArgs(argv, {
    options: {
      "api-url": { type: "string" },
      "site-api-url": { type: "string" },
      "timeout-ms": { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, "Usage: smoke-transport [--api-url value] [--site-api-url value] [--timeout-ms value]")) return;
  if (values["api-url"] !== undefined) args.apiUrl = values["api-url"];
  if (values["site-api-url"] !== undefined) args.siteApiUrl = values["site-api-url"];
  if (values["timeout-ms"] !== undefined) args.timeoutMs = parseCliInteger(values["timeout-ms"], { name: "--timeout-ms", min: 1 });
  return args;
}

function ensureTransportUrl(input, label) {
  const url = new URL(ensureHttpUrl(input, `Missing ${label} URL.`));
  assert(url.protocol === "http:", `${label} URL must use http:// so the edge redirect is exercised.`);
  return url;
}

function buildExpectedLocation(url) {
  const expected = new URL(url.toString());
  expected.protocol = "https:";
  return expected.toString();
}

async function fetchRedirect(url, timeoutMs) {
  const response = await fetch(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });

  await response.body?.cancel();
  return {
    status: response.status,
    location: response.headers.get("location") ?? "",
  };
}

async function runCheck(label, rawUrl, timeoutMs) {
  const url = ensureTransportUrl(rawUrl, label);
  const expectedLocation = buildExpectedLocation(url);

  const result = await fetchRedirect(url.toString(), timeoutMs);

  assert(
    result.status === 308,
    `${label} expected 308 before application auth, got ${result.status} for ${url.toString()}`,
  );
  assert(result.location, `${label} redirect response omitted the Location header`);
  assert(
    result.location === expectedLocation,
    `${label} redirect Location mismatch: expected ${expectedLocation}, got ${result.location}`,
  );

  console.log(`[smoke-transport] OK ${label} ${url.toString()} -> ${result.location}`);
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) return;

  await Promise.all([
    runCheck("api", args.apiUrl, args.timeoutMs),
    runCheck("site-api", args.siteApiUrl, args.timeoutMs),
  ]);

  console.log("[smoke-transport] All checks passed.");
}

runDirectCli(import.meta.url, run, { label: "smoke-transport" });
