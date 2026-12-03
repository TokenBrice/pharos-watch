#!/usr/bin/env node
// Pings IndexNow with only the sitemap URLs that changed in this release.
// Usage: node scripts/ci/indexnow-ping.mjs --previous <sitemap.xml> [--current out/sitemap.xml] [--max 500] [--pending-file <path>] [--dry-run]
// Large diffs go out in sequential batches of at most --max URLs (never above
// the protocol's 10,000-URL request limit) instead of being dropped. 429/5xx
// answers retry with bounded backoff; with --pending-file, URLs still
// unacknowledged are saved and merged into the next run's submission.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

const HOST = "pharos.watch";
const ENDPOINT = "https://api.indexnow.org/indexnow";
const USAGE = "Usage: node scripts/ci/indexnow-ping.mjs --previous <sitemap.xml> [--current out/sitemap.xml] [--max 500] [--pending-file <path>] [--dry-run]";
/** IndexNow accepts at most 10,000 URLs per POST. */
export const INDEXNOW_PROTOCOL_MAX_URLS = 10_000;
/** Retries per batch after a 429, 5xx or network failure; waits double from the base, capped by Retry-After at 60 s. */
const RETRIES = 3;
const RETRY_BASE_MS = 2_000;

/** The IndexNow key is public by design: it is the name of the key file served at /<key>.txt. */
function indexNowKey() {
  const file = readdirSync("public").find((name) => /^[0-9a-f]{32}\.txt$/.test(name));
  if (!file) throw new Error("No IndexNow key file found (public/<32 hex characters>.txt)");
  return file.slice(0, -".txt".length);
}

const isCanonicalUrl = (value) => typeof value === "string" && value.startsWith(`https://${HOST}/`);

/** Canonical `https://pharos.watch/...` locs only; any other host is never submitted. */
function sitemapDates(xml) {
  const dates = new Map();
  for (const [, body] of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = /<loc>([^<]+)<\/loc>/.exec(body)?.[1]?.trim();
    if (isCanonicalUrl(loc)) dates.set(loc, /<lastmod>([^<]+)<\/lastmod>/.exec(body)?.[1] ?? "");
  }
  return dates;
}

/**
 * A whole sitemap document: it closes `</urlset>`, every `<url>` closes, and
 * it carries canonical locs. A truncated download would otherwise announce
 * every URL past the cut as removed.
 */
export function isCompleteSitemap(xml) {
  if (!xml || !/<\/urlset>\s*$/.test(xml)) return false;
  if ((xml.match(/<url>/g) ?? []).length !== (xml.match(/<\/url>/g) ?? []).length) return false;
  return sitemapDates(xml).size > 0;
}

/** New, removed, or lastmod-changed URLs between two sitemap documents. */
export function diffSitemaps(previousXml, currentXml) {
  const previous = sitemapDates(previousXml);
  const current = sitemapDates(currentXml);
  const urls = [];
  for (const [loc, lastmod] of current) if (previous.get(loc) !== lastmod) urls.push(loc);
  for (const loc of previous.keys()) if (!current.has(loc)) urls.push(loc);
  return urls;
}

/**
 * Returns { urls, batches } to send, or { skip } naming why nothing is sent.
 * The current sitemap must be complete; the diff needs a complete previous
 * sitemap too. Pending URLs left unacknowledged by an earlier run are merged
 * in even when the diff is empty.
 */
export function planPing(previousXml, currentXml, max = 500, pending = []) {
  if (!isCompleteSitemap(currentXml)) return { skip: "current sitemap is incomplete or has no canonical URLs" };
  const previousComplete = isCompleteSitemap(previousXml);
  const urls = [...new Set([...(previousComplete ? diffSitemaps(previousXml, currentXml) : []), ...pending.filter(isCanonicalUrl)])];
  if (urls.length === 0) return { skip: previousComplete ? "no sitemap changes" : "no complete previous sitemap available" };
  const size = Math.min(max, INDEXNOW_PROTOCOL_MAX_URLS);
  const batches = [];
  for (let start = 0; start < urls.length; start += size) batches.push(urls.slice(start, start + size));
  return { urls, batches };
}

function retryDelayMs(response, attempt) {
  const retryAfter = Number(response?.headers.get("retry-after"));
  return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1_000, 60_000) : RETRY_BASE_MS * 2 ** attempt;
}

/**
 * Posts batches in order, retrying 429/5xx and network failures. Stops at the
 * first batch that still fails and returns it with every later URL as `remaining`.
 */
export async function sendBatches(batches, key, { fetchImpl = fetch, wait = (/** @type {number} */ ms) => sleep(ms), log = console.log } = {}) {
  let sent = 0;
  for (const [index, urlList] of batches.entries()) {
    let failure = "";
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ host: HOST, key, keyLocation: `https://${HOST}/${key}.txt`, urlList }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      if (response?.ok) {
        failure = "";
        log(`[indexnow] batch ${index + 1}/${batches.length}: sent ${urlList.length} URLs, HTTP ${response.status}`);
        break;
      }
      if (response) failure = `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`;
      const retryable = !response || response.status === 429 || response.status >= 500;
      if (!retryable || attempt === RETRIES) break;
      await wait(retryDelayMs(response, attempt));
    }
    if (failure) {
      return { sent, remaining: batches.slice(index).flat(), error: `IndexNow failed batch ${index + 1}/${batches.length} after ${sent} URLs were accepted: ${failure}` };
    }
    sent += urlList.length;
  }
  return { sent, remaining: [], error: null };
}

function readPending(path) {
  if (!path) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed.filter(isCanonicalUrl) : [];
  } catch {
    return [];
  }
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      previous: { type: "string" },
      current: { type: "string", default: "out/sitemap.xml" },
      max: { type: "string", default: "500" },
      "pending-file": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    console.log("Sends only new, removed or lastmod-changed sitemap URLs (plus any saved in --pending-file) to IndexNow, in batches of at most --max (<= 10000); never the whole sitemap.");
    return;
  }
  let previousXml = "";
  try {
    previousXml = values.previous ? readFileSync(values.previous, "utf8") : "";
  } catch {
    // a missing or unreadable previous sitemap contributes no diff
  }
  const max = Number(values.max);
  if (!Number.isInteger(max) || max < 1 || max > INDEXNOW_PROTOCOL_MAX_URLS) {
    throw new Error(`--max must be an integer from 1 to ${INDEXNOW_PROTOCOL_MAX_URLS}`);
  }
  const pendingFile = values["pending-file"];
  const plan = planPing(previousXml, readFileSync(values.current, "utf8"), max, readPending(pendingFile));
  if (plan.skip) return console.log(`[indexnow] nothing sent: ${plan.skip}`);
  const key = indexNowKey();
  if (values["dry-run"]) {
    return console.log(`[indexnow] dry run, would send ${plan.urls.length} URLs in ${plan.batches.length} batch(es):\n${plan.urls.join("\n")}`);
  }
  const result = await sendBatches(plan.batches, key);
  if (pendingFile) {
    if (result.remaining.length > 0) writeFileSync(pendingFile, `${JSON.stringify(result.remaining, null, 2)}\n`);
    else rmSync(pendingFile, { force: true });
  }
  if (result.error) {
    throw new Error(`${result.error}${pendingFile ? `; ${result.remaining.length} URLs saved to ${pendingFile}` : ""}`);
  }
  console.log(`[indexnow] sent ${result.sent} URLs`);
});
