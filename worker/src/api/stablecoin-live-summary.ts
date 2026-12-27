import { ApiMetaEnvelopeSchema } from "@pharos/contracts/api-meta";
import type { ApiMetaEnvelope } from "@pharos/contracts/api-meta";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { parseDetailSnapshotSourceClock } from "@shared/lib/detail-snapshot-inputs";
import { projectStablecoinLiveSummary } from "@shared/lib/stablecoin-live-summary";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { StablecoinDetailResponseSchema } from "@shared/types/supply";
import { buildFreshnessMeta } from "../lib/api-freshness";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import { errorResponse, jsonResponse } from "../lib/api-response";
import { resolveStablecoinDetail } from "./stablecoin-detail";
import { detailResponse } from "./stablecoin-detail/price";

/** The detail display contract without provider history or research passthrough fields. */
export async function handleStablecoinLiveSummary(
  db: D1Database,
  id: string,
  ctx: ExecutionContext,
  coingeckoApiKey?: string | null,
): Promise<Response> {
  // Share provider selection, single-flight refresh and canonical price/supply admission.
  // Do not replace this with the differently scoped stablecoin-summary list projection.
  const response = await resolveStablecoinDetail(db, id, ctx, coingeckoApiKey);
  if (response instanceof Response) return response;
  if (response.status < 200 || response.status >= 300) return detailResponse(response);
  if (response.detail === undefined) {
    return errorResponse(502, "Invalid stablecoin detail JSON", { noStore: true });
  }
  const parsed = StablecoinDetailResponseSchema.safeParse(response.detail);
  if (!parsed.success) return errorResponse(502, "Invalid stablecoin detail data", { noStore: true });
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  const sourceClock = headers.get("X-Data-Updated-At");
  const updatedAt = sourceClock === null ? null : parseDetailSnapshotSourceClock(sourceClock);
  const warning = headers.get("Warning");
  const inheritedStatus = headers.get("X-Data-Freshness");
  const bodyMeta = ApiMetaEnvelopeSchema.safeParse(parsed.data._meta);
  let inheritedVerdict = bodyMeta.success;
  let computedReason: string | undefined;
  let meta: ApiMetaEnvelope;
  if (bodyMeta.success) {
    // Retained history carries its own observation clock and assessment budgets.
    meta = bodyMeta.data;
    if (meta.updatedAt == null) headers.set("Cache-Control", "no-store");
    if (meta.updatedAt != null && updatedAt != null && updatedAt > 0 && updatedAt < meta.updatedAt) {
      // The overlay may depend on an older canonical publication.
      const composite = buildFreshnessMeta(updatedAt, API_FRESHNESS_MAX_AGE_SEC.stablecoins, "stablecoin-detail", meta);
      meta = { ...meta, ...composite, status: meta.status === "stale" || composite.status === "fresh"
        ? meta.status : composite.status };
      if (meta.status !== bodyMeta.data.status) computedReason = "outside-freshness-budget";
    }
  } else if (updatedAt == null || updatedAt <= 0) {
    headers.set("Cache-Control", "no-store");
    meta = { updatedAt: null, ageSeconds: null, status: "unknown", reason: "producer-timestamp-unavailable" };
  } else {
    const freshness = buildFreshnessMeta(updatedAt, API_FRESHNESS_MAX_AGE_SEC.stablecoins, "stablecoin-detail");
    meta = freshness;
    if (freshness.status !== "fresh") {
      computedReason = assessFreshnessTimestamp(freshness.assessedAt, updatedAt).reason ?? "outside-freshness-budget";
    }
  }
  // A verdict from another required input can only lower freshness.
  if (inheritedStatus === "unknown" && meta.status !== "unknown") {
    meta = { updatedAt: null, ageSeconds: null, status: "unknown",
      reason: headers.get("X-Data-Freshness-Reason") ?? "producer-timestamp-unavailable" };
  } else if (meta.status !== "unknown" && (inheritedStatus === "stale" ||
    (inheritedStatus === "degraded" && meta.status === "fresh"))) {
    meta = meta.updatedAt == null
      ? { ...meta, updatedAt: null, ageSeconds: null, status: "stale",
          reason: headers.get("X-Data-Freshness-Reason") ?? "unspecified-stale" }
      : { ...meta, status: inheritedStatus };
    inheritedVerdict = true;
  }
  if (meta.status !== "fresh") headers.set("Cache-Control", "no-store");
  if (warning) meta.warning = warning;
  // One verdict per response (R3): the generic freshness header names the body status.
  headers.set("X-Data-Freshness", meta.status);
  // An upstream header reason applies only to the verdict it accompanied.
  const reason = ("reason" in meta && meta.reason) || (
    inheritedVerdict && meta.status === inheritedStatus && meta.status !== "fresh"
      ? headers.get("X-Data-Freshness-Reason") : null
  ) || computedReason || (inheritedVerdict && meta.status !== "fresh" ? `unspecified-${meta.status}` : null);
  if (reason) headers.set("X-Data-Freshness-Reason", reason);
  else headers.delete("X-Data-Freshness-Reason");
  const summary = projectStablecoinLiveSummary(
    parsed.data, id, Math.floor(Date.now() / 1000), WORKER_TRACKED_META_BY_ID.get(id)?.detailProvider,
  );
  return jsonResponse({ ...summary, _meta: meta }, {
    status: response.status,
    headers: Object.fromEntries(headers.entries()),
  });
}
