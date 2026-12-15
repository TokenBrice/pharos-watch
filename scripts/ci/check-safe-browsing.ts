#!/usr/bin/env node
/**
 * Queries Google's Safe Browsing v4 threatMatches:find API for pharos.watch
 * and key public URLs. Prints any matches and exits non-zero on a flag, so
 * the monthly CI monitor and manual runs share one verdict.
 *
 * Requires GOOGLE_SAFE_BROWSING_API_KEY. The Safe Browsing API is free for
 * the volumes we need (thousands of lookups per day). Get a key at:
 * https://console.cloud.google.com/apis/library/safebrowsing.googleapis.com
 *
 * Threat lists checked: MALWARE, SOCIAL_ENGINEERING (deceptive/phishing),
 * UNWANTED_SOFTWARE, and POTENTIALLY_HARMFUL_APPLICATION with
 * platformTypes: ANY_PLATFORM (covers all platforms) for URL targets.
 */

import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { runDirectCli } from "../lib/cli-args.mjs";
import { z } from "zod";

const API_KEY = process.env.GOOGLE_SAFE_BROWSING_API_KEY;

// One Lookup API v4 request (500 URLs maximum). Keep inputs public and query-free.
const URLS_TO_CHECK = [
  ...[
    "/", "/api/", "/api/key-pickup/", "/funding/", "/stablecoins/", "/methodology/",
    "/stablecoin/usdt-tether/", "/stablecoin/usdc-circle/",
    "/screener/", "/compare/", "/portfolio/", "/safety-scores/", "/depeg/",
    "/stability-index/", "/liquidity/", "/yield/", "/flows/", "/chains/",
    "/freezewatch/", "/dependency-map/", "/digest/", "/docs/", "/status/",
    "/pharoswatchbot/", "/pharoswatchbot/app/",
  ].map((path) => SITE_ORIGIN + path),
  "https://pharosville.pharos.watch/",
  `${API_ORIGIN}/`,
  API_ORIGIN + API_PATHS.health(),
  API_ORIGIN + API_PATHS.stablecoins(),
];

const THREAT_TYPES = [
  "MALWARE",
  "SOCIAL_ENGINEERING",
  "UNWANTED_SOFTWARE",
  "POTENTIALLY_HARMFUL_APPLICATION",
];

const PLATFORM_TYPES = ["ANY_PLATFORM"];

const SafeBrowsingThreatMatchSchema = z.object({
  threat: z.object({ url: z.string().optional() }).optional(),
  threatType: z.string().optional(),
  platformType: z.string().optional(),
  cacheDuration: z.string().optional(),
});
type SafeBrowsingThreatMatch = z.output<typeof SafeBrowsingThreatMatchSchema>;

const SafeBrowsingResponseSchema = z.object({
  matches: z.array(SafeBrowsingThreatMatchSchema).optional(),
}).strict();

const SAFE_BROWSING_TIMEOUT_MS = 15_000;

export async function findThreats(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = SAFE_BROWSING_TIMEOUT_MS,
): Promise<SafeBrowsingThreatMatch[]> {
  const endpoint = `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(apiKey)}`;
  const body = {
    client: { clientId: "pharos-watch-ci", clientVersion: "1.0" },
    threatInfo: {
      threatTypes: THREAT_TYPES,
      platformTypes: PLATFORM_TYPES,
      threatEntryTypes: ["URL"],
      threatEntries: URLS_TO_CHECK.map((url) => ({ url })),
    },
  };

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Safe Browsing API error ${response.status}: ${text.slice(0, 400)}`);
  }

  const payload = SafeBrowsingResponseSchema.parse(await response.json());
  return payload.matches ?? [];
}

async function main() {
  if (!API_KEY) {
    console.error("[check:safe-browsing] GOOGLE_SAFE_BROWSING_API_KEY is not set.");
    console.error("Get a free key: https://console.cloud.google.com/apis/library/safebrowsing.googleapis.com");
    process.exit(2);
  }

  const matches = await findThreats(API_KEY);
  if (matches.length === 0) {
    console.log(`OK: ${URLS_TO_CHECK.length} URLs clean against Google Safe Browsing (${THREAT_TYPES.join(", ")}).`);
    return;
  }

  console.error("");
  console.error(`✗ Google Safe Browsing reports ${matches.length} threat match(es):`);
  console.error("");
  for (const match of matches) {
    console.error(`  URL:    ${match.threat?.url ?? "<unknown>"}`);
    console.error(`  Type:   ${match.threatType}`);
    console.error(`  Platform: ${match.platformType}`);
    console.error(`  Cache TTL: ${match.cacheDuration ?? "<unset>"}`);
    console.error("");
  }
  console.error("Open Search Console → Security & Manual Actions for the verdict and");
  console.error("review-request path. Playbook: docs/incident-response/safe-browsing-flag.md");
  process.exit(1);
}

runDirectCli(import.meta.url, () => {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[check:safe-browsing] ${message}`);
    process.exitCode = 2;
  });
});
