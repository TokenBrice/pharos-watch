import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { formatCompactUsdWithOptions } from "@shared/lib/format";
import { toErrorMessage } from "@shared/lib/error-utils";
import {
  parseDigestSafetyMapManifest,
  parseDigestSafetyMapUtcDateMs as parseUtcDateMs,
  type DigestSafetyMapManifest as SafetyMapManifest,
  type DigestSafetyMapSummary,
  type DigestSafetyMapTierSummary,
} from "@shared/types/digest-safety-map-contract";
import { fetchWithRetry } from "./fetch-retry";
import { throwIfAborted } from "./abort";
import { cancelResponseBodyQuietly, readResponseBytesWithinLimitWithSignal, readResponseTextBoundedWithSignal, readResponseTextWithinLimitWithSignal } from "./response-body";

const MANIFEST_URL = `${SITE_ORIGIN}/safety-scores/map.json`;
const IMAGE_PATH = "/safety-scores/map.png";
const SAFETY_MAP_PHASE_TIMEOUT_MS = 8_000;
const MANIFEST_MAX_BYTES = 16_384;
const DIGEST_MAP_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const UTC_DAY_SEC = 86_400;
const MANIFEST_DATE_PROBE_TIMEOUT_MS = 3_000;

/** Maximum whole days a carried-forward map may lag the requested date. */
export const MAX_SAFETY_MAP_CARRY_FORWARD_DAYS = 2;
const MAX_DATA_AGE_SEC = (MAX_SAFETY_MAP_CARRY_FORWARD_DAYS + 1) * 86400;
const MAP_DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

export interface DigestSafetyMapCaptions {
  tweetHook: string;
  telegramAppendixHtml: string;
}

export function digestMapTweetHook(date: string, freshness: "current" | "carried-forward"): string {
  if (freshness === "current") return "";
  const parsedMs = parseUtcDateMs(date);
  return parsedMs === null ? "" : `Map: ${MAP_DATE_FORMATTER.format(new Date(parsedMs))}`;
}

export type DigestSafetyMapResolution =
  | {
      kind: "available";
      imageUrl: string;
      manifest: SafetyMapManifest;
      freshness: "current" | "carried-forward";
      ageDays: number;
    }
  | { kind: "unavailable"; reason: string };

function formatSharePct(mcapUsd: number, totalMcapUsd: number): string {
  return ((mcapUsd / totalMcapUsd) * 100).toFixed(1);
}

function formatUsdCompact(value: number): string {
  return formatCompactUsdWithOptions(value, {
    decimals: { trillion: 1, billion: 1, million: 1, thousand: 0, unit: 0 },
    compactNegative: false,
    invalidFallback: "N/A",
    minimumTier: "million",
    trimTrailingZeros: true,
    useGrouping: true,
    signPosition: "after-currency",
  });
}

export function buildDigestSafetyMapCaptions(
  summary: DigestSafetyMapSummary | undefined,
  freshness: "current" | "carried-forward",
  _ageDays?: number,
): DigestSafetyMapCaptions | null {
  if (!summary || summary.totalMcapUsd <= 0) return null;
  const byTier = new Map(summary.tiers.map((tier) => [tier.tier, tier]));
  const aTier = byTier.get("A");
  const outerTiers = ["C", "D", "F"]
    .map((tier) => byTier.get(tier as DigestSafetyMapTierSummary["tier"]))
    .filter((tier): tier is DigestSafetyMapTierSummary => Boolean(tier));
  if (!aTier || outerTiers.length !== 3) return null;
  const outerCount = outerTiers.reduce((sum, tier) => sum + tier.count, 0);
  const outerMcapUsd = outerTiers.reduce((sum, tier) => sum + tier.mcapUsd, 0);
  const aSharePct = formatSharePct(aTier.mcapUsd, summary.totalMcapUsd);
  const outerSharePct = formatSharePct(outerMcapUsd, summary.totalMcapUsd);
  const mappedSupply = formatUsdCompact(summary.totalMcapUsd);
  // Carried maps name the UTC day they depict so a delayed publication is
  // never presented as today's.
  return {
    tweetHook: digestMapTweetHook(summary.date, freshness),
    telegramAppendixHtml: `<b>Safety Score map · ${summary.date}</b>\n`
      + `${mappedSupply} graded across ${summary.gradedCount} coins · A: ${aTier.count} (${aSharePct}%) · C/D/F: ${outerCount} (${outerSharePct}%)`,
  };
}

/** Consume or cancel the whole bounded download before either channel uploads. */
export async function fetchDigestMapPng(imageUrl: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  throwIfAborted(signal);
  const timeout = AbortSignal.timeout(10_000);
  const imageSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const imageResponse = await fetchWithRetry(imageUrl, { signal: imageSignal }, 0, { retryMode: "network-only", throwOnFinalNetworkError: true });
  if (!imageResponse) throw new Error("Safety map image download failed");
  if (imageResponse.status !== 200) {
    await cancelResponseBodyQuietly(imageResponse);
    throw new Error(`Safety map image HTTP ${imageResponse.status}`);
  }
  const contentType = imageResponse.headers.get("Content-Type")?.toLowerCase() ?? "";
  if (contentType.split(";")[0].trim() !== "image/png") {
    await cancelResponseBodyQuietly(imageResponse);
    throw new Error(`Safety map image has unsupported content type: ${contentType || "missing"}`);
  }
  const declaredLength = Number(imageResponse.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > DIGEST_MAP_IMAGE_MAX_BYTES) {
    await cancelResponseBodyQuietly(imageResponse);
    throw new Error(`Safety map image exceeds ${DIGEST_MAP_IMAGE_MAX_BYTES} bytes`);
  }
  const imageBytes = await readResponseBytesWithinLimitWithSignal(imageResponse, DIGEST_MAP_IMAGE_MAX_BYTES, imageSignal);
  if (imageBytes.byteLength === 0 || imageBytes.byteLength > DIGEST_MAP_IMAGE_MAX_BYTES) {
    throw new Error(`Safety map image size is invalid: ${imageBytes.byteLength}`);
  }

  return imageBytes;
}

export async function resolveDigestSafetyMap(
  date: string,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DigestSafetyMapResolution> {
  const manifestTimeoutSignal = AbortSignal.timeout(SAFETY_MAP_PHASE_TIMEOUT_MS);
  const manifestSignal = signal
    ? AbortSignal.any([signal, manifestTimeoutSignal])
    : manifestTimeoutSignal;
  try {
    const manifestResponse = await fetch(MANIFEST_URL, {
      headers: { Accept: "application/json" },
      signal: manifestSignal,
    });
    throwIfAborted(signal);
    if (!manifestResponse.ok) {
      await manifestResponse.body?.cancel().catch(() => undefined);
      throwIfAborted(signal);
      return { kind: "unavailable", reason: `manifest-http-${manifestResponse.status}` };
    }
    const raw = await readResponseTextBoundedWithSignal(
      manifestResponse,
      MANIFEST_MAX_BYTES,
      manifestSignal,
    );
    throwIfAborted(signal);
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return { kind: "unavailable", reason: "manifest-invalid-json" };
    }
    const manifest = parseDigestSafetyMapManifest(decoded, "canonical");
    if (!manifest) return { kind: "unavailable", reason: "manifest-invalid" };
    let freshness: "current" | "carried-forward";
    let ageDays: number;
    if (manifest.date === date) {
      freshness = "current";
      ageDays = 0;
    } else {
      const requestedMs = parseUtcDateMs(date);
      const manifestMs = parseUtcDateMs(manifest.date);
      if (requestedMs === null || manifestMs === null) {
        return { kind: "unavailable", reason: "manifest-too-old" };
      }
      const lagSec = (requestedMs - manifestMs) / 1000;
      ageDays = Math.floor(lagSec / UTC_DAY_SEC);
      if (
        !Number.isFinite(lagSec)
        || !Number.isSafeInteger(ageDays)
        || ageDays < 0
        || ageDays > MAX_SAFETY_MAP_CARRY_FORWARD_DAYS
      ) {
        return { kind: "unavailable", reason: "manifest-too-old" };
      }
      freshness = "carried-forward";
    }
    const ageSec = nowSec - manifest.asOfSec;
    if (ageSec < 0 || ageSec >= MAX_DATA_AGE_SEC) {
      return { kind: "unavailable", reason: "manifest-data-stale" };
    }

    const imageUrl = `${SITE_ORIGIN}${IMAGE_PATH}?date=${encodeURIComponent(manifest.date)}`;
    const imageTimeoutSignal = AbortSignal.timeout(SAFETY_MAP_PHASE_TIMEOUT_MS);
    const imageSignal = signal
      ? AbortSignal.any([signal, imageTimeoutSignal])
      : imageTimeoutSignal;
    const imageResponse = await fetch(imageUrl, { method: "HEAD", signal: imageSignal });
    throwIfAborted(signal);
    if (!imageResponse.ok) {
      await imageResponse.body?.cancel().catch(() => undefined);
      throwIfAborted(signal);
      return { kind: "unavailable", reason: `image-http-${imageResponse.status}` };
    }
    const contentType = imageResponse.headers.get("Content-Type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("image/png")) {
      await imageResponse.body?.cancel().catch(() => undefined);
      throwIfAborted(signal);
      return { kind: "unavailable", reason: "image-content-type" };
    }
    await imageResponse.body?.cancel().catch(() => undefined);
    throwIfAborted(signal);
    return { kind: "available", imageUrl, manifest, freshness, ageDays };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: "unavailable", reason: `read-failed:${toErrorMessage(error).slice(0, 80)}` };
  }
}

/** Date the live manifest commits to, or the bounded reason it could not be read. */
export interface SafetyMapManifestDateObservation {
  date: string | null;
  reason: string | null;
  /** Accepted data clock when the body satisfies the digest's manifest contract. */
  asOfSec: number | null;
  /** False when the digest resolver would reject the body as manifest-invalid. */
  manifestValid: boolean;
}

/** Same 72-hour data budget the digest resolver applies before attaching the map. */
export function isSafetyMapManifestDataCurrent(asOfSec: number | null, nowSec: number): boolean {
  return asOfSec != null && nowSec >= asOfSec && nowSec - asOfSec < MAX_DATA_AGE_SEC;
}

/**
 * Lightweight probe of the live manifest's `date`, shared by the publication
 * watchdog and the pre-digest producer kick. It never checks the image: a
 * `date` equal to today is the only positive claim either caller acts on.
 */
export async function readSafetyMapManifestDate(
  signal?: AbortSignal,
): Promise<SafetyMapManifestDateObservation> {
  const timeoutSignal = AbortSignal.timeout(MANIFEST_DATE_PROBE_TIMEOUT_MS);
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  try {
    const response = await fetch(MANIFEST_URL, {
      headers: { Accept: "application/json" },
      signal: requestSignal,
    });
    if (!response.ok) {
      await cancelResponseBodyQuietly(response);
      return { date: null, reason: `manifest-http-${response.status}`, asOfSec: null, manifestValid: false };
    }
    const raw = await readResponseTextWithinLimitWithSignal(
      response,
      MANIFEST_MAX_BYTES,
      requestSignal,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { date: null, reason: "manifest-invalid-json", asOfSec: null, manifestValid: false };
    }
    const manifestDate = parsed && typeof parsed === "object" && "date" in parsed
      ? parsed.date
      : null;
    if (typeof manifestDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(manifestDate)) {
      return { date: null, reason: "manifest-invalid", asOfSec: null, manifestValid: false };
    }
    const manifest = parseDigestSafetyMapManifest(parsed, "canonical");
    if (!manifest) {
      return { date: manifestDate, reason: "manifest-invalid", asOfSec: null, manifestValid: false };
    }
    return { date: manifestDate, reason: null, asOfSec: manifest.asOfSec, manifestValid: true };
  } catch (error) {
    throwIfAborted(signal);
    const reason = error instanceof Error && error.message
      ? error.message.slice(0, 80)
      : "read-failed";
    return { date: null, reason: `manifest-read-failed:${reason}`, asOfSec: null, manifestValid: false };
  }
}
