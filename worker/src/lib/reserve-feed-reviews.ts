import { LIVE_RESERVE_FRESHNESS_SEC } from "./live-reserve-policy";
import { ReserveFeedReviewSchema, type ReserveFeedReview } from "@shared/types/live-reserves";
import { RESERVE_FEED_REVIEW_MAX_AGE_SEC, RESERVE_FEED_STRUCTURAL_REVIEW_MAX_AGE_SEC } from "@shared/lib/status-thresholds";
import { getLiveReserveAdapterMetadata, getLiveReserveAdapterValidationPolicy } from "@shared/lib/live-reserve-adapter-metadata";
import { resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import { getConfiguredLiveReserveCoins, type ReserveSyncStateRecord } from "./live-reserves/store-shared";
import { loadLatestNonSkippedReserveAttempt, type ReserveSyncAttemptTimelineEntry } from "./live-reserves/store-history-read";
import { hasScoringEligibleLiveReserveFreshness } from "./live-reserves/store-snapshot-state";

/** Dated operational acknowledgements: no snapshot, scoring, or freshness authority. */
export const RESERVE_FEED_REVIEWS: readonly ReserveFeedReview[] = [
  ...(["xsgd", "xusd"] as const).map((product): ReserveFeedReview => ({
    stablecoinId: `${product}-straitsx`, adapterKey: "straitsx-independent-assurance", failureCategory: "upstream-http",
    warningCodes: [], errorPrefix: null, errorClass: "http-403",
    owner: "ops", reason: `Re-reviewed 2026-12-24 (#2353): the Worker still receives HTTP 403 on https://www.straitsx.com/${product} (upstream-http, no warnings), while an external non-Worker read at 10:37 UTC returned HTTP 200 with October 2026 as the newest reserve account report. The 403 remains Worker-egress-specific. Acknowledge only this primary-endpoint 403 class; stored snapshots, clocks, quarantine and scoring are unchanged. Another status, endpoint, fallback cause or any warning needs a new review.`,
    sources: [{ url: `https://www.straitsx.com/${product}`, evidenceDate: "2026-12-24" }],
    reviewedAt: Date.UTC(2026, 11, 24, 10, 45) / 1000,
    expiresAt: Date.UTC(2027, 0, 7, 10, 45) / 1000,
  })),
  {
    stablecoinId: "xgld-unitas", adapterKey: "accountable", failureCategory: "schema-shape",
    warningCodes: [],
    errorPrefix: "primary:http-json: Accountable dashboard returned an invalid response: non-ok res status (err) (HTTP 200, JSON)",
    owner: "ops",
    reason: "Re-reviewed 2026-12-24 (#2353): Worker requests to https://api-accountable.unitas.so/v1/dashboard?type=xgld still receive a non-ok JSON envelope (schema-shape, no warnings), while an external non-Worker read at 10:37 UTC returned HTTP 200 with res \"ok\" and a source clock of 10:35 UTC, and https://accountable.unitas.so/ returned HTTP 200. The failure remains a Worker-egress block rather than upstream payload drift. Acknowledge only this exact envelope failure; stored snapshots, clocks, quarantine and scoring are unchanged. Another status text, content type, warning, or a Worker-side recovery needs a new review.",
    sources: [
      { url: "https://api-accountable.unitas.so/v1/dashboard?type=xgld", evidenceDate: "2026-12-24" },
      { url: "https://accountable.unitas.so/", evidenceDate: "2026-12-24" },
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 10, 45) / 1000,
    expiresAt: Date.UTC(2027, 0, 7, 10, 45) / 1000,
  },
  {
    stablecoinId: "apxusd-apyx",
    adapterKey: "accountable",
    failureCategory: "upstream-http",
    warningCodes: [],
    errorPrefix: null,
    errorClass: "http-530",
    owner: "ops",
    reason: "Reviewed 2026-12-24 (#2353): https://api.accountable.apyx.fi/dashboard returned HTTP 503 to the Worker from 2026-12-19 and HTTP 530 since 2026-12-23 (upstream-http, no warnings; last success 2026-12-19). On 2026-12-24 at 10:37 UTC two public DNS resolvers returned no address for the host, so the issuer has taken the endpoint down. The issuer's app.apyx.fi answers automated reads with an HTTP 429 checkpoint, and no reviewed replacement source exists. Acknowledge only this primary-endpoint 530 class; stored snapshots, clocks, quarantine and scoring are unchanged. Another status, endpoint, or warning requires a new review.",
    sources: [
      { url: "https://api.accountable.apyx.fi/dashboard", evidenceDate: "2026-12-24" },
      { url: "https://app.apyx.fi/", evidenceDate: "2026-12-24" },
    ],
    reviewedAt: Date.UTC(2026, 11, 24, 10, 45) / 1000,
    expiresAt: Date.UTC(2027, 0, 7, 10, 45) / 1000,
  },
  {
    stablecoinId: "iusd-initia", adapterKey: "initia-wrapper-vault", failureCategory: "unknown",
    warningCodes: [],
    errorPrefix: "primary:http-json: initia-wrapper-vault: latest block clock exceeds the latest-state budget at height 24692814",
    owner: "ops",
    reason: "DEC-20261226-7. On 2026-12-26 the Initia LCD and RPC still reported interwoven-1 at block 24,692,814 from 2026-12-16 12:56:45 UTC. Acknowledge only the stale head at this height. Reserve evidence stays quarantined and the separate price-gap review is unchanged.",
    sources: [
      { url: "https://rest.initia.xyz/cosmos/base/tendermint/v1beta1/blocks/latest", evidenceDate: "2026-12-26" },
      { url: "https://rpc.initia.xyz/status", evidenceDate: "2026-12-26" },
    ],
    reviewedAt: Date.UTC(2026, 11, 26, 10, 9) / 1000,
    expiresAt: Date.UTC(2027, 0, 7, 10, 45) / 1000,
  },
];

export function resolveReserveFeedReviews(
  now: number,
  reviews: readonly ReserveFeedReview[] = RESERVE_FEED_REVIEWS,
) {
  const configured = new Map(getConfiguredLiveReserveCoins().map((coin) => [coin.id, coin]));
  const activeById = new Map<string, ReserveFeedReview>();
  const expiredIds: string[] = [];
  const invalidIds: string[] = [];
  const duplicateIds = new Set(reviews.filter((review, index) =>
    reviews.findIndex((other) => other.stablecoinId === review.stablecoinId) !== index).map((review) => review.stablecoinId));
  for (const review of reviews) {
    const parsed = ReserveFeedReviewSchema.safeParse(review);
    const config = configured.get(review.stablecoinId)?.liveReservesConfig;
    const evidenceClass = config ? getLiveReserveAdapterMetadata(config.adapter)?.evidenceClass : null;
    const maxAgeSec = review.durability === "structural" ? RESERVE_FEED_STRUCTURAL_REVIEW_MAX_AGE_SEC : RESERVE_FEED_REVIEW_MAX_AGE_SEC;
    const validDates = parsed.success && review.sources.every(({ evidenceDate }) => {
      const time = Date.parse(`${evidenceDate}T00:00:00Z`);
      return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === evidenceDate && time / 1000 <= review.reviewedAt;
    });
    if (!parsed.success || duplicateIds.has(review.stablecoinId) || config?.adapter !== review.adapterKey
      || (evidenceClass !== "independent" && evidenceClass !== "static-validated"
        && !(evidenceClass === "weak-live-probe" && review.sourceTimestamp != null))
      || !validDates || review.reviewedAt > now || review.expiresAt <= review.reviewedAt
      || review.expiresAt - review.reviewedAt > maxAgeSec) {
      invalidIds.push(review.stablecoinId);
    } else if (now >= review.expiresAt) {
      expiredIds.push(review.stablecoinId);
    } else {
      activeById.set(review.stablecoinId, review);
    }
  }
  return { activeById, expiredIds: [...new Set(expiredIds)], invalidIds: [...new Set(invalidIds)] };
}

/**
 * Dated acknowledgements match the adapter, category, complete warning set and
 * exact error, configured-endpoint HTTP class or original stalled clock.
 * Unreadable evidence and circuit history never suppress an alert.
 */
export async function resolveAcknowledgedReserveFeedIds(
  db: D1Database,
  states: Iterable<ReserveSyncStateRecord>,
  now: number,
): Promise<Set<string>> {
  const activeById = resolveReserveFeedReviews(now).activeById;
  const acknowledged = new Set<string>();
  for (const state of states) {
    if (!activeById.has(state.stablecoinId)) continue;
    try {
      const review = await matchReserveFeedReview(db, state, now, activeById);
      if (review !== null && now < review.expiresAt) acknowledged.add(state.stablecoinId);
    } catch {
      // Fail closed: the alert stays eligible rather than inheriting a review.
    }
  }
  return acknowledged;
}

export async function matchReserveFeedReview(
  db: D1Database,
  state: ReserveSyncStateRecord | null,
  now: number,
  reviewsById = resolveReserveFeedReviews(now).activeById,
): Promise<Omit<ReserveFeedReview, "durability"> | null> {
  if (!state || state.metadata.uncertainWrite === true) return null;
  // Unreadable stored warnings are not an empty set: the strict decoder could
  // not corroborate the review's exact-warning match, so the alert stays eligible.
  if (state.warningIntegrityIssue || state.warningCount !== state.warnings.length
    || state.warnings.some((warning) => warning.effect === "fatal")) return null;
  const review = reviewsById.get(state.stablecoinId);
  if (!review || review.adapterKey !== state.adapterKey || now < review.reviewedAt || now >= review.expiresAt) return null;
  if (state.metadata.failureCategory != null && typeof state.metadata.failureCategory !== "string") return null;
  let failure: Pick<ReserveSyncAttemptTimelineEntry, "adapterKey" | "status" | "failureCategory" | "warningCodes" | "lastError"> = {
    adapterKey: state.adapterKey, status: state.lastStatus,
    failureCategory: typeof state.metadata.failureCategory === "string" ? state.metadata.failureCategory : null,
    warningCodes: state.warnings.map((warning) => warning.code), lastError: state.lastError,
  };
  if (state.lastStatus === "skipped" && state.metadata.failureCategory === "circuit-open") {
    if (review.failureCategory === null) return null;
    try {
      const prior = await loadLatestNonSkippedReserveAttempt(db, state.stablecoinId);
      if (!prior) return null;
      failure = prior;
    } catch { return null; }
  }
  if (failure.status !== "error" && failure.status !== "degraded"
    && !(review.sourceTimestamp != null && failure.status === "ok")) return null;
  if (failure.status === "ok" && state.warnings.some((warning) => warning.effect === "degraded")) return null;
  if (failure.failureCategory === "adapter-timeout" || failure.failureCategory === "run-budget-exhausted"
    || failure.lastError?.includes("future-portfolio-timestamp")) return null;
  if (failure.adapterKey !== review.adapterKey || failure.failureCategory !== review.failureCategory) return null;
  // Exact warning set prevents a new fatal condition inheriting an old review.
  if (failure.warningCodes === null || failure.warningCodes.length !== review.warningCodes.length
    || failure.warningCodes.some((code) => !review.warningCodes.includes(code))) return null;
  if (review.failureCategory === null && (failure.status === "error" || failure.lastError !== null
    || state.lastAttemptedAt == null || state.lastSuccessAt !== state.lastAttemptedAt
    || !hasScoringEligibleLiveReserveFreshness(state.metadata, now))) return null;
  if (review.failureCategory === null && review.sourceTimestamp == null
    && !state.warnings.some((warning) => warning.effect === "degraded")) return null;
  const config = getConfiguredLiveReserveCoins().find((coin) => coin.id === state.stablecoinId)?.liveReservesConfig;
  if (review.sourceTimestamp != null) {
    const budget = config && resolveLiveReserveSourceAgeBudget(config.scoring?.maxSourceAgeSec,
      getLiveReserveAdapterValidationPolicy(config.adapter)?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC).sourceAgeBudgetSec;
    if (state.metadata.freshnessMode !== "verified" || state.metadata.sourceTimestamp !== review.sourceTimestamp
      || budget == null || now - review.sourceTimestamp <= budget) return null;
  }
  if (review.errorClass != null) {
    // Only the single primary failure may inherit a class; mixed fallback causes remain unreviewed.
    const http = /^primary:(http-json|http-html|onchain-evm): HTTP ([45]\d{2}) for (https:\/\/\S+)$/.exec(failure.lastError ?? "");
    if (!config || !http || http[1] !== config.inputs.primary.kind || `http-${http[2]}` !== review.errorClass) return null;
    const endpoint = "url" in config.inputs.primary ? config.inputs.primary.url : config.params?.historicalSourceUrl;
    if (typeof endpoint !== "string") return null;
    try {
      const expected = new URL(endpoint);
      const observed = new URL(http[3]);
      if (observed.origin !== expected.origin || observed.pathname !== expected.pathname
        || observed.username || observed.password || observed.hash) return null;
    } catch { return null; }
  } else if (failure.lastError !== review.errorPrefix) return null;
  const { durability: _durability, ...acknowledgement } = review;
  return acknowledgement;
}
