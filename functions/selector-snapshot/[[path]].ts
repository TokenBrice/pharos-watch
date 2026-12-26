import { SELECTOR_SNAPSHOT_DAILY_QUOTA } from "@shared/lib/pages-storage";
import { isSlidingWindowRateLimited } from "../lib/sliding-window-rate-limit";
import type { D1Database, KVNamespace } from "@shared/types/cloudflare-runtime";
import {
  SELECTOR_SNAPSHOT_MAX_PAYLOAD_BYTES,
  SELECTOR_SNAPSHOT_TTL_SECONDS,
  SELECTOR_SNAPSHOT_UNREAD_TTL_SECONDS,
  computeSelectorSnapshotSid,
  isSelectorSnapshotSid,
  validateSelectorSnapshot,
  validateSelectorSnapshotInput,
  validateVerifiedSelectorSnapshot,
} from "@shared/lib/selector/snapshot";
import { SELECTOR_SNAPSHOT_VERIFICATION_KIND } from "@shared/lib/selector/types";
import { readBoundedRequestBody } from "../lib/bounded-request-body";
import { clientAddressLimiterSubject, hashClientIp } from "@shared/lib/client-ip-hash";
import { NOINDEX_HEADER_VALUE } from "../lib/noindex";
import { jsonError } from "../lib/proxy-utils";
import { applySecurityHeaders } from "../lib/security-headers";
import { recomputeVerifiedSelectorSnapshot, type SelectorCanonicalSnapshotEnv } from "../lib/selector-canonical-snapshot";
import { rejectIfNotSiteDataUiOrigin } from "../lib/site-data-origin";
import { rejectWithoutSiteSession, type SiteSessionAdmissionEnv } from "../lib/site-session-admission";

/**
 * Pages Function: `/selector-snapshot/*`
 *
 * - `GET /selector-snapshot/:sid` returns the frozen SelectorOutput or 404.
 * - `createSelectorSnapshot` recomputes SelectorOutput from canonical sources.
 *   It is mounted at `POST /_site-data/selector-snapshot`, the only path the
 *   browser-session cookie is sent to.
 *
 * The shared selector snapshot module owns the replay contract, validation,
 * canonicalization, and sid computation. This function owns only origin/method
 * gates, body handling, KV persistence, and HTTP responses.
 */

const STANDARD_RESPONSE_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": NOINDEX_HEADER_VALUE,
} as const;
const SNAPSHOT_BODY_DECODER = new TextDecoder("utf-8", { fatal: true });

function jsonOk(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: applySecurityHeaders(new Headers(STANDARD_RESPONSE_HEADERS)),
  });
}

/**
 * Per-isolate hashed-IP sliding-window limiter for snapshot POSTs.
 * One browser session can be replayed, the origin gate is spoofable and the zone WAF rate limits only cover
 * `api.pharos.watch/api/*`, so this path needs its own write throttle.
 * Isolate-local state is best-effort (resets on isolate recycle, not shared
 * across colos) but bounds the realistic single-source write-spam case.
 * Legitimate use is 1-2 snapshot creations per session.
 * The durable daily quota uses D1 conditional upsert semantics because KV
 * read-modify-write counters are not atomic across isolates/colos. It is
 * reserved before the canonical recomputation so over-quota requests never
 * reach the expensive work, and refunded when that recomputation fails.
 * Accepted residual risk and KV cost ceiling: see docs/screener-page.md#snapshot-sharing.
 */
const POST_RATE_LIMIT_WINDOW_MS = 60_000;
const POST_RATE_LIMIT_MAX_PER_WINDOW = 10;
const POST_RATE_LIMIT_MAX_TRACKED_IPS = 5_000;
const POST_DAILY_QUOTA_MAX_PER_IP = 100;
// All-callers ceiling on the same D1 table. It bounds the total canonical
// recomputation (six upstream reads) an attacker can force per UTC day.
// Real use is 1-2 creations per session; 2,000/day matches the dated-scorecard
// global cap and leaves generous headroom.
const POST_DAILY_QUOTA_MAX_GLOBAL = 2_000;
/** D1 row key for the all-callers bucket; HMAC hex identities can never equal it. */
const POST_DAILY_QUOTA_GLOBAL_KEY = "global";
const postTimestampsByIpHash = new Map<string, number[]>();

async function getClientIpHash(request: Request, env: SelectorSnapshotEnv): Promise<string | null> {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return null;
  const secret = env.SELECTOR_SNAPSHOT_IP_HASH_SECRET?.trim();
  if (!secret) return null;
  // Hash the same limiter subject the Worker gates use (IPv6 grouped by /64):
  // hashing the full address would let one holder of a /64 mint a fresh per-IP
  // daily bucket per address and drain the global cap alone. This key feeds
  // both the per-IP daily bucket and the per-isolate burst limiter.
  return hashClientIp(clientAddressLimiterSubject(ip) ?? ip.trim(), secret);
}

function dailyQuotaDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function isPostRateLimited(key: string | null): boolean {
  if (!key) return false;
  return isSlidingWindowRateLimited(
    postTimestampsByIpHash, key, Date.now(),
    POST_RATE_LIMIT_WINDOW_MS, POST_RATE_LIMIT_MAX_PER_WINDOW, POST_RATE_LIMIT_MAX_TRACKED_IPS,
  );
}

function dailyQuotaKeys(ipHash: string | null): string[] {
  return ipHash ? [POST_DAILY_QUOTA_GLOBAL_KEY, ipHash] : [POST_DAILY_QUOTA_GLOBAL_KEY];
}

async function consumeDailyPostQuota(
  env: SelectorSnapshotEnv,
  ipHash: string | null,
  bucketDate: string,
): Promise<Response | null> {
  // Preserve the pre-existing missing-store behavior per caller: identified
  // clients fail closed, unidentified clients stay unmetered.
  if (!env.DB) return ipHash ? jsonError(503, "Snapshot quota store is not configured") : null;

  const nowSec = Math.floor(Date.now() / 1000);
  const quotaKeys = dailyQuotaKeys(ipHash);
  const quotaLimits = ipHash
    ? [POST_DAILY_QUOTA_MAX_GLOBAL, POST_DAILY_QUOTA_MAX_PER_IP]
    : [POST_DAILY_QUOTA_MAX_GLOBAL];

  try {
    // D1 batches are transactional. The all-callers bucket and the per-IP
    // bucket reserve before any canonical recomputation, so concurrent
    // isolates cannot exceed either durable daily ceiling.
    const results = await env.DB.batch(
      quotaKeys.map((key, index) => env.DB!.prepare(
        SELECTOR_SNAPSHOT_DAILY_QUOTA.consumeSql,
      ).bind(bucketDate, key, nowSec, nowSec, quotaLimits[index])),
    );
    if (results.length !== quotaKeys.length || results.some((result) => !result.success)) {
      throw new Error("Unknown snapshot quota reservation");
    }

    const reservedKeys = quotaKeys.filter((_, index) => (results[index]!.meta.changes ?? 0) === 1);
    if (reservedKeys.length === quotaKeys.length) return null;

    // A rejected request pays nothing: release the half that did reserve.
    await refundDailyPostQuota(env, reservedKeys, bucketDate);
    return jsonError(429, "Daily snapshot write quota exceeded", { "Retry-After": "86400" });
  } catch (error) {
    console.warn("[selector-snapshot] quota write failure", error);
    return jsonError(503, "Snapshot quota store temporarily unavailable");
  }
}

/**
 * Best-effort refund of a reservation whose canonical recomputation failed.
 * Refunds the buckets the reservation charged — recomputation can outlive a
 * UTC midnight rollover, and re-deriving the date at refund time would
 * decrement the wrong (new) day's rows. The decrement is guarded so concurrent
 * refunds cannot underflow the counters, and a failed refund costs the client
 * one quota unit at most — never quota it did not spend.
 */
async function refundDailyPostQuota(
  env: SelectorSnapshotEnv,
  quotaKeys: readonly string[],
  bucketDate: string,
): Promise<void> {
  if (quotaKeys.length === 0 || !env.DB) return;
  try {
    await env.DB.batch(quotaKeys.map((key) => env.DB!.prepare(
      SELECTOR_SNAPSHOT_DAILY_QUOTA.refundSql,
    ).bind(bucketDate, key)));
  } catch (error) {
    console.warn("[selector-snapshot] quota refund failure", error);
  }
}

export interface SelectorSnapshotEnv extends SelectorCanonicalSnapshotEnv, SiteSessionAdmissionEnv {
  SELECTOR_SNAPSHOTS?: KVNamespace;
  DB?: D1Database;
  SITE_ORIGIN?: string;
  OPS_UI_ORIGIN?: string;
  SELECTOR_SNAPSHOT_IP_HASH_SECRET?: string;
}

interface SelectorSnapshotKvMetadata {
  extended?: boolean;
  legacySid?: string;
  /** Certifies server recomputation, not freshness; source evidence stays in the body. */
  trust?: typeof SELECTOR_SNAPSHOT_VERIFICATION_KIND;
}

interface SelectorSnapshotContext {
  request: Request;
  env: SelectorSnapshotEnv;
  waitUntil?: (promise: Promise<unknown>) => void;
  params: {
    path?: string | string[];
  };
}

function resolveSidFromParams(params: SelectorSnapshotContext["params"]): string | null {
  const raw = params.path;
  if (raw === undefined || raw === null) return null;
  const segments = Array.isArray(raw) ? raw : [raw];
  if (segments.length !== 1) return null;
  const candidate = (segments[0] ?? "").trim().toLowerCase();
  if (candidate.length === 0) return null;
  return isSelectorSnapshotSid(candidate) ? candidate : null;
}

async function readSnapshotBody(request: Request): Promise<string | Response> {
  const result = await readBoundedRequestBody(request, SELECTOR_SNAPSHOT_MAX_PAYLOAD_BYTES);
  if (result.status === "too-large") {
    return jsonError(413, "Payload too large");
  }
  if (result.status === "unreadable") {
    return jsonError(400, "Could not read request body");
  }
  try {
    return SNAPSHOT_BODY_DECODER.decode(result.bytes);
  } catch {
    return jsonError(400, "Could not read request body");
  }
}

function responseForValidationFailure(error: "unsafe" | "shape"): Response {
  if (error === "unsafe") {
    return jsonError(400, "Payload nesting or reserved keys not permitted");
  }
  return jsonError(400, "Invalid selector input shape");
}

export async function createSelectorSnapshot(request: Request, env: SelectorSnapshotEnv): Promise<Response> {
  const originDenied = rejectIfNotSiteDataUiOrigin(request, env, () => jsonError(404, "Not found"));
  if (originDenied) return originDenied;
  if (request.method !== "POST") return jsonError(405, "Method not allowed", { Allow: "POST" });
  const sessionDenied = await rejectWithoutSiteSession(request, env);
  if (sessionDenied) return sessionDenied;

  if (!env.SELECTOR_SNAPSHOTS) {
    return jsonError(500, "Selector snapshot store is not configured");
  }

  if (!env.SELECTOR_SNAPSHOT_IP_HASH_SECRET?.trim()) {
    return jsonError(500, "Snapshot write limiter is not configured");
  }

  const ipHash = await getClientIpHash(request, env);
  if (isPostRateLimited(ipHash)) {
    return jsonError(429, "Too many snapshot writes; retry later", { "Retry-After": "60" });
  }

  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return jsonError(415, "Expected application/json");
  }
  const raw = await readSnapshotBody(request);
  if (raw instanceof Response) return raw;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonError(400, "Invalid JSON payload");
  }

  const inputValidation = validateSelectorSnapshotInput(parsed);
  if (!inputValidation.ok) {
    return responseForValidationFailure(inputValidation.error);
  }

  // Reserve the durable daily quota before the canonical recomputation: the
  // recomputation makes six internal API fetches and runs the selector, and
  // an over-quota client must be cut off before that work, not after it. The
  // bucket date is captured here so a refund after a midnight rollover still
  // targets the bucket this request charged.
  const quotaBucketDate = dailyQuotaDate();
  const quotaRejected = await consumeDailyPostQuota(env, ipHash, quotaBucketDate);
  if (quotaRejected) return quotaRejected;

  let snapshot: Awaited<ReturnType<typeof recomputeVerifiedSelectorSnapshot>>;
  try {
    snapshot = await recomputeVerifiedSelectorSnapshot(inputValidation.input, request, env);
  } catch (error) {
    console.warn("[selector-snapshot] canonical recomputation failure", error);
    // Refund the reservation so a canonical outage does not spend a client's
    // daily POSTs on the retries the outage itself provoked, locking them out
    // for the UTC day.
    await refundDailyPostQuota(env, dailyQuotaKeys(ipHash), quotaBucketDate);
    return jsonError(503, "Canonical selector data temporarily unavailable");
  }

  const sid = computeSelectorSnapshotSid(snapshot);
  const kvKey = `s:${sid}`;

  try {
    const existing = await env.SELECTOR_SNAPSHOTS.getWithMetadata<SelectorSnapshotKvMetadata>(kvKey, "text");
    if (
      existing.value !== null &&
      existing.value !== "" &&
      existing.metadata?.trust === SELECTOR_SNAPSHOT_VERIFICATION_KIND
    ) {
      const validation = validateVerifiedSelectorSnapshot(JSON.parse(existing.value) as unknown);
      if (validation.ok && computeSelectorSnapshotSid(validation.snapshot) === sid) {
        return jsonOk({ sid, ev: SELECTOR_SNAPSHOT_VERIFICATION_KIND });
      }
    }
  } catch {
    // Treat malformed values or read failures as best-effort; overwrite with
    // the freshly recomputed, trusted snapshot below.
  }

  try {
    // Unread snapshots expire on the short TTL; the first successful read
    // extends them to the full retention TTL (see handleGet).
    await env.SELECTOR_SNAPSHOTS.put(kvKey, JSON.stringify(snapshot), {
      expirationTtl: SELECTOR_SNAPSHOT_UNREAD_TTL_SECONDS,
      metadata: { trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND },
    });
  } catch (error) {
    console.warn("[selector-snapshot] KV write failure", error);
    return jsonError(503, "Snapshot store temporarily unavailable");
  }

  return jsonOk({ sid, ev: SELECTOR_SNAPSHOT_VERIFICATION_KIND });
}

async function handleGet(context: SelectorSnapshotContext, sid: string): Promise<Response> {
  const { env } = context;
  if (!env.SELECTOR_SNAPSHOTS) {
    return jsonError(500, "Selector snapshot store is not configured");
  }

  const kvKey = `s:${sid}`;
  let stored: string | null;
  let retentionExtended = false;
  let recordedLegacySid: string | undefined;
  let trust: SelectorSnapshotKvMetadata["trust"];
  let normalizedSid = sid;
  try {
    const result = await env.SELECTOR_SNAPSHOTS.getWithMetadata<SelectorSnapshotKvMetadata>(kvKey, "text");
    stored = result.value;
    retentionExtended = result.metadata?.extended === true;
    recordedLegacySid = result.metadata?.legacySid;
    trust = result.metadata?.trust;
  } catch (error) {
    console.warn("[selector-snapshot] KV read failure", error);
    return jsonError(503, "Snapshot store temporarily unavailable");
  }
  if (stored === null || stored === "") {
    return jsonError(404, "Snapshot not found");
  }

  let responseBody = stored;
  let normalizedStored = stored;
  try {
    const decoded = JSON.parse(stored) as unknown;
    const validation =
      trust === SELECTOR_SNAPSHOT_VERIFICATION_KIND
        ? validateVerifiedSelectorSnapshot(decoded)
        : validateSelectorSnapshot(decoded);
    if (!validation.ok) {
      console.warn("[selector-snapshot] stored payload failed shape check", { sid });
      return jsonError(502, "Snapshot value is malformed");
    }

    const storedSid = computeSelectorSnapshotSid(validation.snapshot);
    normalizedSid = storedSid;
    const legacyStoredSid = trust === SELECTOR_SNAPSHOT_VERIFICATION_KIND ? null : computeSelectorSnapshotSid(decoded);
    const isRecognizedLegacySnapshot = recordedLegacySid === sid || legacyStoredSid === sid;
    if (storedSid !== sid && !isRecognizedLegacySnapshot) {
      console.warn("[selector-snapshot] stored payload sid mismatch", {
        requestedSid: sid,
        storedSid,
      });
      return jsonError(502, "Snapshot value is malformed");
    }

    normalizedStored = JSON.stringify(validation.snapshot);
    responseBody = normalizedStored;
  } catch (error) {
    console.warn("[selector-snapshot] stored payload decode failure", error);
    return jsonError(502, "Snapshot value is malformed");
  }

  if (!retentionExtended) {
    // First successful read: extend the unread TTL to the full retention TTL.
    // Re-put the normalized replay snapshot so legacy debug/prose fields are
    // removed while preserving the content-addressed sid contract.
    //
    // Best effort by construction: the snapshot below was already read, shape
    // checked and sid-verified, so a transient KV write failure must not throw
    // it away. Off the response path entirely where `waitUntil` exists.
    const extendRetention = env.SELECTOR_SNAPSHOTS.put(kvKey, normalizedStored, {
      expirationTtl: SELECTOR_SNAPSHOT_TTL_SECONDS,
      metadata: {
        extended: true,
        ...(trust ? { trust } : {}),
        ...(normalizedSid === sid ? {} : { legacySid: sid }),
      },
    }).catch((error: unknown) => {
      console.warn("[selector-snapshot] retention extension failure", error);
    });
    if (context.waitUntil) {
      context.waitUntil(extendRetention);
    } else {
      await extendRetention;
    }
  }

  return new Response(responseBody, {
    status: 200,
    headers: applySecurityHeaders(new Headers({
      ...STANDARD_RESPONSE_HEADERS,
      "Cache-Control": "private, no-store",
    })),
  });
}

export const onRequest = async (context: SelectorSnapshotContext): Promise<Response> => {
  const { request, env } = context;
  const rejected = rejectIfNotSiteDataUiOrigin(request, env, () => jsonError(404, "Not found"));
  if (rejected) {
    return rejected;
  }

  const method = request.method.toUpperCase();
  if (method === "GET") {
    const sid = resolveSidFromParams(context.params);
    if (!sid) return jsonError(404, "Not found");
    return handleGet(context, sid);
  }
  return jsonError(405, "Method not allowed", { Allow: "GET" });
};
