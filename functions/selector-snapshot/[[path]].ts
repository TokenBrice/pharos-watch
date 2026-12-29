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
import { NOINDEX_HEADER_VALUE } from "../lib/noindex";
import { jsonError } from "../lib/proxy-utils";
import { applySecurityHeaders } from "../lib/security-headers";
import { recomputeVerifiedSelectorSnapshot, type SelectorCanonicalSnapshotEnv } from "../lib/selector-canonical-snapshot";
import { rejectIfNotSiteDataUiOrigin } from "../lib/site-data-origin";
import { limitSiteDataWrite, rejectSiteDataWrite, reserveDailyWriteQuota } from "../lib/site-data-write-gate";
import type { SiteSessionAdmissionEnv } from "../lib/site-session-admission";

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

const postTimestampsByIpHash = new Map<string, number[]>();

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
  const denied = await rejectSiteDataWrite(request, env);
  if (denied) return denied;
  if (!env.SELECTOR_SNAPSHOTS) return jsonError(500, "Selector snapshot store is not configured");
  const secret = env.SELECTOR_SNAPSHOT_IP_HASH_SECRET?.trim();
  if (!secret) return jsonError(500, "Snapshot write limiter is not configured");
  const networkHash = await limitSiteDataWrite(request, request.headers.get("CF-Connecting-IP"), secret, postTimestampsByIpHash, "snapshot");
  if (networkHash instanceof Response) return networkHash;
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

  // The canonical recomputation makes six internal API fetches. Bound it before starting.
  const reservation = await reserveDailyWriteQuota({ kind: "snapshot", db: env.DB, networkHash });
  if (reservation instanceof Response) return reservation;

  let snapshot: Awaited<ReturnType<typeof recomputeVerifiedSelectorSnapshot>>;
  try {
    snapshot = await recomputeVerifiedSelectorSnapshot(inputValidation.input, request, env);
  } catch (error) {
    console.warn("[selector-snapshot] canonical recomputation failure", error);
    await reservation.refund().catch((refundError: unknown) => {
      console.warn("[selector-snapshot] quota refund failure", refundError);
    });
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
