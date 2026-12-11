import { bytesToBase64 } from "@shared/lib/base64";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  formatSafetyBadgeAsOfDate,
  renderSafetyBadgeSvg,
  type SafetyBadgeState,
  type SafetyBadgeStyle,
  type SafetyBadgeTheme,
} from "@shared/lib/safety-badge-svg";
import { getRegisteredLogoPath } from "@shared/lib/registered-logos";
import { isTrustedLogoSvg } from "@shared/lib/social-card/tokens";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { TOKENIZED_FUND_NOT_GRADED_REASON_CODE } from "@shared/lib/safety-score-v9/public";
import { errorResponse } from "../lib/api-response";
import { cancelResponseBodyQuietly, readResponseBytesWithinLimitWithSignal } from "../lib/response-body";
import { loadActiveSafetyScoreIndex } from "../lib/safety-score-index";
import {
  isSafetyScoreV9SnapshotFresh,
  SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC,
} from "../lib/safety-score-v9/consumer-freshness";

const SVG_CONTENT_TYPE = "image/svg+xml; charset=utf-8";
const BADGE_LOGO_TIMEOUT_MS = 2_000;
const BADGE_LOGO_MAX_BYTES = 64 * 1024;
const BADGE_LOGO_CACHE_MAX_ENTRIES = 256;
const BADGE_LOGO_HIT_TTL_MS = 60 * 60 * 1000;
const BADGE_LOGO_MISS_TTL_MS = 5 * 60 * 1000;

const BADGE_LOGO_SIGNATURES: Readonly<Record<string, (bytes: Uint8Array) => boolean>> = {
  "image/webp": (bytes) =>
    bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50,
  "image/png": (bytes) =>
    bytes.byteLength >= 4
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47,
  "image/jpeg": (bytes) =>
    bytes.byteLength >= 3
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  "image/svg+xml": (bytes) => isTrustedLogoSvg(new TextDecoder().decode(bytes)),
};

interface BadgeLogoCacheEntry {
  dataUri: string | null;
  expiresAtMs: number;
}

const badgeLogoCache = new Map<string, BadgeLogoCacheEntry>();

export function resetBadgeLogoCacheForTest(): void {
  badgeLogoCache.clear();
}

function candidateLogoPaths(registeredPath: string): string[] {
  const rasterMatch = /^\/logos\/([^/]+)\.(?:png|jpe?g)$/i.exec(registeredPath);
  if (rasterMatch) {
    // Prefer compact 100px WebP (~1-4 KB) to keep card SVGs lightweight; fall back to the original small raster.
    return [`/logos/compact/${rasterMatch[1]}-100.webp`, registeredPath];
  }
  return [registeredPath];
}

async function tryFetchBadgeLogoCandidate(logoPath: string, signal: AbortSignal): Promise<string | null> {
  const response = await fetch(`${SITE_ORIGIN}${logoPath}`, { signal });
  const contentType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ?? "";
  const admits = BADGE_LOGO_SIGNATURES[contentType];
  if (!response.ok || !admits) {
    await cancelResponseBodyQuietly(response);
    return null;
  }
  const bytes = await readResponseBytesWithinLimitWithSignal(response, BADGE_LOGO_MAX_BYTES, signal);
  if (bytes.byteLength === 0 || !admits(bytes)) return null;
  return `data:${contentType};base64,${bytesToBase64(bytes)}`;
}

async function fetchBadgeLogoDataUri(canonicalId: string): Promise<string | undefined> {
  const registeredPath = getRegisteredLogoPath(canonicalId);
  if (!registeredPath) return undefined;

  const nowMs = Date.now();
  const cached = badgeLogoCache.get(canonicalId);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.dataUri ?? undefined;
  }

  let dataUri: string | null = null;
  const signal = AbortSignal.timeout(BADGE_LOGO_TIMEOUT_MS);
  try {
    for (const candidatePath of candidateLogoPaths(registeredPath)) {
      dataUri = await tryFetchBadgeLogoCandidate(candidatePath, signal);
      if (dataUri) break;
    }
  } catch {
    dataUri = null;
  }

  if (badgeLogoCache.size >= BADGE_LOGO_CACHE_MAX_ENTRIES && !badgeLogoCache.has(canonicalId)) {
    const oldestKey = badgeLogoCache.keys().next().value;
    if (oldestKey !== undefined) badgeLogoCache.delete(oldestKey);
  }
  badgeLogoCache.set(canonicalId, {
    dataUri,
    expiresAtMs: nowMs + (dataUri ? BADGE_LOGO_HIT_TTL_MS : BADGE_LOGO_MISS_TTL_MS),
  });
  return dataUri ?? undefined;
}

export function parseSafetyBadgeOptions(url: URL): {
  style: SafetyBadgeStyle;
  theme: SafetyBadgeTheme;
} {
  const rawStyle = url.searchParams.get("style")?.trim().toLowerCase();
  const rawTheme = url.searchParams.get("theme")?.trim().toLowerCase();
  return {
    style: rawStyle === "card" ? "card" : "flat",
    theme: rawTheme === "light" ? "light" : "dark",
  };
}

export function buildUnavailableSafetyBadgeResponse(options: {
  symbol?: string;
  name?: string;
  style: SafetyBadgeStyle;
  theme: SafetyBadgeTheme;
  safetyStatus: "current" | "held" | "stale" | "unavailable";
  reason: string;
  retryAfterSec?: number;
  headOnly?: boolean;
}): Response {
  const svg = renderSafetyBadgeSvg(
    { kind: "unavailable", symbol: options.symbol, name: options.name },
    { style: options.style, theme: options.theme },
  );
  const headers: Record<string, string> = {
    "Content-Type": SVG_CONTENT_TYPE,
    "Cache-Control": "no-store",
    "X-Safety-Score-Status": options.safetyStatus,
    "X-Badge-Reason": options.reason,
  };
  if (options.retryAfterSec != null) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(options.retryAfterSec)));
  }
  return new Response(options.headOnly ? null : svg, { status: 200, headers });
}

export async function handleSafetyBadge(
  db: D1Database,
  canonicalId: string,
  url: URL,
  method: string = "GET",
): Promise<Response> {
  const meta = WORKER_ACTIVE_META_BY_ID.get(canonicalId);
  if (!meta) {
    return errorResponse(404, `Unknown or inactive stablecoin: ${canonicalId}`);
  }

  const { style, theme } = parseSafetyBadgeOptions(url);
  const headOnly = method === "HEAD";
  const resolveCardLogo = () => (style === "card" && !headOnly ? fetchBadgeLogoDataUri(canonicalId) : Promise.resolve(undefined));

  if (isTokenizedFundId(canonicalId)) {
    const logoDataUri = await resolveCardLogo();
    const svg = renderSafetyBadgeSvg(
      { kind: "tokenized-fund", symbol: meta.symbol, name: meta.name, ...(logoDataUri ? { logoDataUri } : {}) },
      { style, theme },
    );
    return new Response(headOnly ? null : svg, {
      status: 200,
      headers: {
        "Content-Type": SVG_CONTENT_TYPE,
        "Cache-Control": "public, s-maxage=3600, max-age=300",
        "X-Badge-Reason": TOKENIZED_FUND_NOT_GRADED_REASON_CODE,
      },
    });
  }
  const index = await loadActiveSafetyScoreIndex(db);

  if (index.kind === "error") {
    return buildUnavailableSafetyBadgeResponse({
      symbol: meta.symbol,
      name: meta.name,
      style,
      theme,
      safetyStatus: "unavailable",
      reason: index.reason,
      headOnly,
    });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (index.kind === "held") {
    return buildUnavailableSafetyBadgeResponse({
      symbol: meta.symbol,
      name: meta.name,
      style,
      theme,
      safetyStatus: "held",
      reason: "v9-publication-held",
      headOnly,
    });
  }

  if (!isSafetyScoreV9SnapshotFresh(index.snapshot, nowSec)) {
    return buildUnavailableSafetyBadgeResponse({
      symbol: meta.symbol,
      name: meta.name,
      style,
      theme,
      safetyStatus: "stale",
      reason: "safety-score-publication-age",
      headOnly,
    });
  }

  const card = index.snapshot.cards.find((entry) => entry.id === canonicalId);
  if (!card || card.ratingStatus === "pipeline-gap") {
    return buildUnavailableSafetyBadgeResponse({
      symbol: meta.symbol,
      name: meta.name,
      style,
      theme,
      safetyStatus: "current",
      reason: card ? "pipeline-gap" : "not-in-safety-index",
      headOnly,
    });
  }

  const logoDataUri = await resolveCardLogo();
  const asOfDate = formatSafetyBadgeAsOfDate(index.snapshot.asOfSec);
  const isUngradedFund = isTokenizedFundId(canonicalId) || card.notRatedReason === TOKENIZED_FUND_NOT_GRADED_REASON_CODE;
  let badgeState: SafetyBadgeState;
  if (isUngradedFund) {
    badgeState = {
      kind: "tokenized-fund",
      symbol: meta.symbol,
      name: meta.name,
      ...(logoDataUri ? { logoDataUri } : {}),
    };
  } else if (card.ratingStatus === "not-rated" || card.score == null || card.grade == null || card.grade === "NR") {
    badgeState = {
      kind: "not-rated",
      symbol: meta.symbol,
      name: meta.name,
      ...(asOfDate ? { asOfDate } : {}),
      ...(logoDataUri ? { logoDataUri } : {}),
    };
  } else {
    badgeState = {
      kind: "rated",
      symbol: meta.symbol,
      name: meta.name,
      grade: card.grade,
      score: card.score,
      ...(asOfDate ? { asOfDate } : {}),
      ...(logoDataUri ? { logoDataUri } : {}),
    };
  }

  const remainingRunway = Math.floor(
    index.snapshot.updatedAt + SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC - nowSec,
  );
  const sMaxage = remainingRunway > 1 ? Math.min(300, remainingRunway - 1) : 0;
  const maxAge = Math.min(60, sMaxage);
  const cacheControl = sMaxage > 0
    ? `public, s-maxage=${sMaxage}, max-age=${maxAge}`
    : "no-store";

  const svg = renderSafetyBadgeSvg(badgeState, { style, theme });
  const headers: Record<string, string> = {
    "Content-Type": SVG_CONTENT_TYPE,
    "Cache-Control": cacheControl,
    "X-Safety-Score-Status": "current",
    "X-Safety-Score-Generation": index.snapshot.safetyScoreIdentity.publicationGenerationId,
    "X-Data-Updated-At": String(index.snapshot.updatedAt),
    "X-Data-Freshness-Budget": String(SAFETY_SCORE_V9_CONSUMER_MAX_AGE_SEC),
    ...(isUngradedFund ? { "X-Badge-Reason": TOKENIZED_FUND_NOT_GRADED_REASON_CODE } : {}),
    ...(sMaxage > 0 ? { Date: new Date(nowSec * 1000).toUTCString() } : {}),
  };

  return new Response(headOnly ? null : svg, { status: 200, headers });
}
