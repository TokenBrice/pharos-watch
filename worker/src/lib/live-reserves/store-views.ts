import { LIVE_RESERVE_FRESHNESS_SEC } from "../live-reserve-policy";
import {
  buildReserveDisplayBadge,
  getReserveDisplayBadgeKindForAdapter,
  hasReserveDisplayBadgeForAdapter,
} from "@shared/lib/live-reserve-display";
import { inferReserveDisplayBadgeKindFromEvidenceClass } from "@shared/lib/live-reserve-adapter-descriptors";
import { getExpiredReviewedCompositionAgeSec, isExpiredCuratedReviewedComposition } from "@shared/lib/live-reserve-freshness";
import { getReserves, type ReserveResult } from "@shared/lib/reserve-templates";
import { WORKER_TRACKED_META_BY_ID, hasWorkerLiveReserves } from "@shared/lib/stablecoins/worker-runtime-registry";
import type {
  LiveReserveSnapshotMetadata,
  ReserveDisplayBadgeView,
  ReserveFreshnessView,
  ReserveProvenanceView,
  ReserveSyncStateView,
  ReserveSyncStatus,
} from "@shared/types/live-reserves";
import { getReserveCompositionRow, getReserveSyncState } from "./store-read";
import { matchReserveFeedReview } from "../reserve-feed-reviews";
import { parseReserveCompositionRow } from "./store-row-decoding";
import {
  hasFatalReserveWarnings,
  type ReserveCompositionRecord,
  type ReserveSyncStateRecord,
  type SnapshotIntegrityIssue,
} from "./store-shared";
import {
  assessReserveFetchFreshness,
  hasConsistentSnapshotState,
  evaluateLiveReserveAdmission,
  type LiveReserveAdmissionResult,
} from "./store-snapshot-state";

function buildReserveProvenanceView(
  record: Pick<ReserveCompositionRecord, "adapterEvidenceClass" | "adapterSourceModel" | "metadata" | "warnings">,
  admission: LiveReserveAdmissionResult,
): ReserveProvenanceView {
  const freshnessMode = record.metadata.freshnessMode;
  return {
    evidenceClass: record.adapterEvidenceClass,
    sourceModel: record.adapterSourceModel,
    ...(freshnessMode ? { freshnessMode } : {}),
    scoringEligible: admission.eligible,
    scoringRejectionReasons: admission.reasons,
  };
}

function buildReserveDisplayBadgeView(
  record: Pick<ReserveCompositionRecord, "source" | "adapterEvidenceClass">,
): ReserveDisplayBadgeView {
  const kind = hasReserveDisplayBadgeForAdapter(record.source)
    ? getReserveDisplayBadgeKindForAdapter(record.source)
    : inferReserveDisplayBadgeKindFromEvidenceClass(record.adapterEvidenceClass);
  return buildReserveDisplayBadge(kind);
}

function extractReserveEvidenceUrls(
  metadata: LiveReserveSnapshotMetadata | undefined,
  displayUrl: string | undefined,
): string[] | undefined {
  const sourceUrls = metadata?.redemption?.sourceUrls;
  if (!Array.isArray(sourceUrls) || sourceUrls.length === 0) return undefined;

  const seen = new Set<string>();
  const evidenceUrls: string[] = [];

  for (const url of sourceUrls) {
    if (typeof url !== "string") continue;
    const trimmed = url.trim();
    if (trimmed.length === 0 || trimmed === displayUrl || seen.has(trimmed)) continue;
    seen.add(trimmed);
    evidenceUrls.push(trimmed);
  }

  return evidenceUrls.length > 0 ? evidenceUrls : undefined;
}

function buildSyncView(
  syncState: ReserveSyncStateRecord | null,
  freshness: ReserveFreshnessView,
  overrides: {
    enabled: boolean;
    defaultStatus: ReserveSyncStatus;
    bootstrap: boolean;
    statusOverride?: ReserveSyncStatus;
    extraWarnings?: string[];
    lastErrorOverride?: string | null;
    acknowledgedFeed: ReserveSyncStateView["acknowledgedFeed"] | null;
  },
): ReserveSyncStateView {
  const warningMessages = [
    ...(syncState?.warnings.map((warning) => warning.message) ?? []),
    ...(overrides.extraWarnings ?? []),
  ];
  // Keep the bounded snapshot diagnosis ahead of a potentially long upstream error.
  const lastError = [overrides.lastErrorOverride, syncState?.lastError].filter(Boolean).join(" | ");
  const failureCategory = typeof syncState?.metadata.failureCategory === "string"
    ? syncState.metadata.failureCategory
    : undefined;
  const uncertainWrite = syncState?.metadata.uncertainWrite === true;
  return {
    enabled: overrides.enabled,
    status: overrides.statusOverride ?? syncState?.lastStatus ?? overrides.defaultStatus,
    stale: freshness.stale,
    bootstrap: overrides.bootstrap,
    ...(syncState?.lastAttemptedAt != null ? { lastAttemptedAt: syncState.lastAttemptedAt } : {}),
    ...(syncState?.lastSuccessAt != null ? { lastSuccessAt: syncState.lastSuccessAt } : {}),
    ...(warningMessages.length > 0 ? { warnings: warningMessages } : {}),
    ...(lastError ? { lastError: lastError.slice(0, 200) } : {}),
    ...(failureCategory ? { failureCategory } : {}),
    ...(uncertainWrite ? { uncertainWrite: true } : {}),
    ...(overrides.acknowledgedFeed ? { acknowledgedFeed: overrides.acknowledgedFeed } : {}),
    freshness,
  };
}

function describeSnapshotIssue(issue: SnapshotIntegrityIssue): string {
  switch (issue.code) {
    case "invalid-json":
    case "invalid-payload":
      return "Stored live reserve snapshot is unreadable";
    case "empty-slices":
      return "Stored live reserve snapshot is empty";
    case "invalid-slice":
      return "Stored live reserve snapshot contains invalid slices";
    case "invalid-sum":
      return issue.message;
    case "unknown-adapter-source":
      return "Stored live reserve snapshot has unknown adapter provenance";
    default:
      return "Stored live reserve snapshot is invalid";
  }
}

export async function resolveReserveResult(
  db: D1Database,
  stablecoinId: string,
  now = Math.floor(Date.now() / 1000),
  freshnessSec = LIVE_RESERVE_FRESHNESS_SEC,
): Promise<ReserveResult | null> {
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  if (!meta) return null;

  const [compositionRow, syncState] = await Promise.all([
    getReserveCompositionRow(db, stablecoinId),
    getReserveSyncState(db, stablecoinId),
  ]);
  const acknowledgedFeed = await matchReserveFeedReview(db, syncState, now);

  const displayUrl = meta.liveReservesConfig?.display?.url;
  const consistentRow = compositionRow && hasConsistentSnapshotState(syncState, {
    fetchedAt: compositionRow.fetched_at,
    attemptId: compositionRow.attempt_id ?? null,
  })
    ? compositionRow
    : null;
  const consistentSnapshot = consistentRow
    ? parseReserveCompositionRow(consistentRow, syncState)
    : { record: null, issue: null };
  const admission = evaluateLiveReserveAdmission(consistentSnapshot.record, syncState, meta, now, freshnessSec);
  const fatalSnapshot = consistentSnapshot.record != null && hasFatalReserveWarnings(consistentSnapshot.record.warnings);
  // A reviewed mix past its attestation budget stays stored but is never
  // projected as the current composition, not even as `live-stale`.
  const expiredComposition = consistentSnapshot.record != null
    && getExpiredReviewedCompositionAgeSec(consistentSnapshot.record.metadata.details, now) != null;
  const inconsistent = admission.reasons.includes("inconsistent-snapshot");
  const liveSnapshot = admission.reasons.includes("config-mismatch") || inconsistent || fatalSnapshot || expiredComposition
    ? null
    : consistentSnapshot.record;
  // The served live snapshot is judged by admission's own assessment (same
  // record, clock, and budgets); every other path judges the newest known
  // generation by fetch age alone.
  const freshness = (liveSnapshot && admission.freshness) ?? assessReserveFetchFreshness(
    consistentRow
      ? { fetchedAt: consistentRow.fetched_at, attemptId: consistentRow.attempt_id ?? null }
      : { fetchedAt: syncState?.lastSuccessAt ?? null, attemptId: syncState?.lastSuccessAttemptId ?? null },
    now,
    freshnessSec,
  );

  // Prior live detail deliberately stays visible when the *current* sync attempt
  // failed: the earlier snapshot was validly observed, and scoring judges it on
  // its own warnings, not on the later attempt's status. Fatal or config-invalid
  // evidence is withheld above; genuinely stale valid evidence stays visible
  // as `live-stale`.
  if (liveSnapshot) {
    const provenance = buildReserveProvenanceView(liveSnapshot, admission);
    const adapterBadge = buildReserveDisplayBadgeView(liveSnapshot);
    const displayBadge = meta.liveReservesConfig?.semantics === "attestation-mix" && adapterBadge.kind === "live"
      ? { ...buildReserveDisplayBadge("proof"), label: "Attestation" }
      : adapterBadge;
    const evidenceUrls = extractReserveEvidenceUrls(liveSnapshot.metadata, displayUrl);
    const { diag: _diag, ...publicMetadata } = liveSnapshot.metadata;
    return {
      reserves: liveSnapshot.slices,
      estimated: false,
      mode: freshness.stale ? "live-stale" : "live",
      liveAt: liveSnapshot.fetchedAt,
      source: liveSnapshot.source,
      displayUrl,
      evidenceUrls,
      displayBadge,
      metadata: publicMetadata,
      provenance,
      sync: buildSyncView(syncState, freshness, {
        enabled: !!meta.liveReservesConfig,
        defaultStatus: "ok",
        bootstrap: false,
        acknowledgedFeed,
      }),
    };
  }

  // Configured feeds retain their complete display slice. Internal callers may
  // also request a retired feed's fallback: defer its full metadata until no
  // historical snapshot can be displayed, preserving that legacy contract.
  const fallbackMeta = hasWorkerLiveReserves(meta)
    ? meta
    : WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  // The curated baseline authors the same dated reviewed mix, so it is judged
  // by the same budget on its own composition date: an expired mix must not
  // resurface through it (with or without a stored row), while a newer curated
  // mix qualifies on its own evidence.
  const expiredCuratedComposition = fallbackMeta != null && isExpiredCuratedReviewedComposition(
    fallbackMeta, fallbackMeta.reserveReview?.compositionAsOf, now,
  );
  const staticFallback = fallbackMeta && !expiredCuratedComposition ? getReserves(fallbackMeta) : null;
  const curatedExpiryWarning = expiredCuratedComposition
    ? "Curated reserve composition is past its reviewed attestation budget"
    : null;

  const snapshotIntegrityWarning = consistentSnapshot.issue
    ? describeSnapshotIssue(consistentSnapshot.issue)
    : inconsistent ? "Stored snapshot has inconsistent evidence"
    : fatalSnapshot ? "Stored live reserve snapshot contains fatal warnings"
      : expiredComposition ? "Stored live reserve composition is past its reviewed attestation budget" : null;
  const statusOverride = snapshotIntegrityWarning
    ? (syncState?.lastStatus === "error" ? "error" : "degraded")
    : undefined;
  const lastErrorOverride = snapshotIntegrityWarning
    ? `Stored live reserve snapshot rejected: ${snapshotIntegrityWarning}`
    : null;

  if (staticFallback) {
    return {
      ...staticFallback,
      displayUrl,
      sync: meta.liveReservesConfig
        ? buildSyncView(syncState, freshness, {
            enabled: true,
            defaultStatus: "skipped",
            bootstrap: !syncState?.lastSuccessAt,
            statusOverride,
            extraWarnings: snapshotIntegrityWarning ? [snapshotIntegrityWarning] : undefined,
            lastErrorOverride,
            acknowledgedFeed,
          })
        : undefined,
    };
  }

  return meta.liveReservesConfig
    ? {
        reserves: [],
        estimated: false,
        mode: "unavailable",
        displayUrl,
        sync: buildSyncView(syncState, freshness, {
          enabled: true,
          defaultStatus: "skipped",
          bootstrap: !syncState?.lastSuccessAt,
          statusOverride,
          extraWarnings: [snapshotIntegrityWarning, curatedExpiryWarning].filter((warning) => warning != null),
          lastErrorOverride,
          acknowledgedFeed,
        }),
      }
    : null;
}
