import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleDepegResolver } from "../depeg-resolver";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  DDR_METHODOLOGY_VERSION,
  DDR_METHODOLOGY_VERSION_LABEL,
  DDR_PREDICTION_POLICY_VERSION,
  DDR_SNAPSHOT_CACHE_GENERATION as DDR_PUBLIC_SNAPSHOT_CACHE_GENERATION,
} from "@shared/lib/methodology-versions/depeg-resolver";
import {
  buildDdrManifestBasePayload,
  computeDdrManifestBasePayloadHash,
  computeDdrPublicRowHash,
} from "@shared/lib/depeg-resolver/public-contract";
import { DDR_SNAPSHOT_CACHE_GENERATION as DDR_CACHE_ENVELOPE_GENERATION, loadDepegResolverSnapshot } from "../../lib/depeg-resolver-snapshot-cache";
import { DDR_DURATION_BAND_META, DdrResponseSchema } from "@shared/types/depeg-resolver";
import type {
  DdrPredictionMeta,
  DdrResponse,
  DdrV2LiveOverlay,
  DdrV2PredictionRow,
  DdrV2ResponseRow,
} from "@shared/types/depeg-resolver";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";

afterEach(() => {
  vi.useRealTimers();
});

const INCIDENT_1 = "ddr2:11111111111111111111111111111111";
const INCIDENT_2 = "ddr2:22222222222222222222222222222222";
const EMPTY_RELATED_CONTEXT = {
  dewsBand: null, dewsScore: null, liquidityScore: null, safetyGrade: null, safetyScore: null,
  supplyChange7dPct: null, supplyChange30dPct: null, mintSurge: null,
};

function atTime(sec: number) {
  vi.useFakeTimers();
  vi.setSystemTime(sec * 1000);
}

async function getResolver(db: D1Database) {
  const res = await handleDepegResolver(db);
  return { res, body: await readJsonResponse<DdrResponse>(res, 200) };
}

function basePredictionMeta(computedAt: number, overrides: Partial<DdrPredictionMeta> = {}): DdrPredictionMeta {
  return {
    state: "frozen", publicPredictionId: 7, incidentKey: INCIDENT_1,
    predictionPolicyVersion: DDR_PREDICTION_POLICY_VERSION,
    predictionMethodologyVersion: DDR_METHODOLOGY_VERSION,
    predictionMethodologyVersionLabel: DDR_METHODOLOGY_VERSION_LABEL,
    resolutionRubricVersion: "resolution-rubric-v1", durationModelVersion: "duration-landmark-v1",
    incidentGroupingVersion: "incident-group-v1", supportRulesVersion: "support-rules-v1",
    eligibleAt: computedAt - 24 * 3600, policyDelaySec: 24 * 3600,
    lockedAt: computedAt - 23 * 3600, publishedAt: computedAt - 22 * 3600,
    publicationSnapshotToken: "ddrpub_001", snapshotGeneration: DDR_PUBLIC_SNAPSHOT_CACHE_GENERATION,
    eventAgeAtLockSec: 24 * 3600, lockTiming: "on_time", lockTrigger: "scheduled_24h",
    readiness: null, backstop: null, source: "public_prediction",
    deferralReason: null, deferralCount: null, rowHash: null, lineage: null,
    modelAsOf: computedAt, latestErratum: null, errataCount: 0, errataHistory: [],
    ...overrides,
  };
}

function live(computedAt: number, overrides: Partial<DdrV2LiveOverlay> = {}): DdrV2LiveOverlay {
  return {
    currentEventId: 1, ageSec: 3600, peakDeviationBps: -300, currentDeviationBps: -250,
    eventState: "active", updatedAt: computedAt, stale: false, degradedReason: null, ...overrides,
  };
}

function predictionRow(computedAt: number): DdrV2PredictionRow & { live: DdrV2LiveOverlay } {
  const baseDuration = {
    suppressed: false, suppressedReason: null, stratum: "below - moderate - robust - USD",
    medianSec: 3600, iqrSec: [1800, 7200] as [number, number], ageStatus: "ordinary" as const,
  };
  const identity = {
    stablecoinId: "lusd-liquity", symbol: "LUSD", name: "Liquity USD", pegCurrency: "USD",
    governance: "decentralized" as const, status: null, eventId: 1, startedAt: computedAt - 27 * 3600, direction: "below" as const,
  };
  const row: DdrV2PredictionRow & { live: DdrV2LiveOverlay } = {
    ...identity, incidentKey: INCIDENT_1, kind: "prediction",
    prediction: { ...basePredictionMeta(computedAt), state: "frozen" as const },
    frozen: {
      resolution: { tier: "at_risk", factors: [] },
      duration: {
        ...baseDuration,
        remainingAsOf: computedAt - 23 * 3600, medianResolveAt: computedAt - 22 * 3600,
        iqrResolveAt: [computedAt - 22.5 * 3600, computedAt - 21 * 3600],
        horizons: [{
          horizon: "6h", state: "thin_support", probability: 0.5, probabilityDisplay: "35-65%",
          probabilityInterval: { lower: 0.35, upper: 0.65 }, rawAtRisk: 12, uniqueCoins: 6,
          intervalClosures: 6, intervalNonClosures: 6, horizonEndAt: computedAt - 17 * 3600,
          anchoredLabel: "within 6h of lock",
        }],
      },
      relatedContext: { ...EMPTY_RELATED_CONTEXT },
      sourceRow: {
        ...identity, ageSec: 24 * 3600, peakDeviationBps: -300, currentDeviationBps: -250,
        resolution: { tier: "at_risk", factors: [] },
        duration: { ...baseDuration, horizons: [] },
        relatedContext: { ...EMPTY_RELATED_CONTEXT },
      },
    },
    live: live(computedAt),
  };
  row.prediction.rowHash = computeDdrPublicRowHash(row);
  return row;
}

type PendingPredictionMeta = Extract<DdrV2ResponseRow, { kind: "pending" }>["prediction"];

function pendingPredictionRow(
  computedAt: number,
  predOverrides: Partial<PendingPredictionMeta> = {},
  rowOverrides: Partial<Extract<DdrV2ResponseRow, { kind: "pending" }>> = {},
): DdrV2ResponseRow {
  const base = predictionRow(computedAt);
  return {
    ...base,
    kind: "pending",
    frozen: null,
    prediction: {
      ...basePredictionMeta(computedAt),
      state: "pending_lock", publicPredictionId: null, rowHash: null, source: "pending",
      lockedAt: null, publishedAt: null, eventAgeAtLockSec: null,
      ...predOverrides,
    } as PendingPredictionMeta,
    ...rowOverrides,
  };
}

function lockStateRow(overrides: Record<string, unknown> = {}) {
  return {
    incident_key: INCIDENT_2, stablecoin_id: "lusd-liquity", peg_currency: "USD", direction: "below",
    current_started_at: 1_910_000, current_event_id: 2, eligible_at: 1_999_500, deferral_count: 3,
    last_deferral_reason: "stablecoins-cache-unsafe", last_attempted_at: 1_999_500, updated_at: 1_999_500,
    symbol: "LUSD", peg_type: "peggedUSD", peak_deviation_bps: -420, started_at: 1_910_000, ended_at: null,
    ...overrides,
  };
}

function snapshot(computedAt: number, expiresAt: number, rows: DdrResponse["rows"] = [predictionRow(computedAt)]): DdrResponse {
  const publicPredictionIds = rows
    .map((row) => row.prediction.publicPredictionId)
    .filter((id): id is number => id != null)
    .sort((left, right) => left - right);
  const publicPredictionRowHashes = Object.fromEntries(
    rows
      .map((row) => row.prediction.publicPredictionId != null && row.prediction.rowHash
        ? ([String(row.prediction.publicPredictionId), row.prediction.rowHash] as const) : null)
      .filter((entry): entry is readonly [string, string] => entry != null)
      .sort(([left], [right]) => Number(left) - Number(right)),
  );
  const payload: DdrResponse = {
    _meta: {
      schemaVersion: 2, dataAsOf: computedAt, modelAsOf: computedAt, computedAt, expiresAt,
      snapshotToken: "ddrpub_001", snapshotGeneration: DDR_PUBLIC_SNAPSHOT_CACHE_GENERATION,
      publicPredictionIds, publicPredictionRowHashes, basePayloadHash: null,
      readOverlay: { degradedLockDeferralIncidentKeys: [], closedPendingReviewIncidentKeys: [], suppressedIncidentKeys: [] },
      degraded: false, degradedReason: null, publicWarning: "warning",
      resolutionRubricVersion: "resolution-rubric-v1", durationModelVersion: "duration-landmark-v1",
      durationBand: DDR_DURATION_BAND_META, incidentGroupingVersion: "incident-group-v1",
      supportRulesVersion: "support-rules-v1", lineage: null,
    },
    rows,
    methodology: {
      version: DDR_METHODOLOGY_VERSION, versionLabel: DDR_METHODOLOGY_VERSION_LABEL,
      currentVersion: DDR_METHODOLOGY_VERSION, currentVersionLabel: DDR_METHODOLOGY_VERSION_LABEL,
      changelogPath: "/methodology/depeg-resolver-changelog/", asOf: computedAt, isCurrent: true,
    },
  };
  payload._meta.basePayloadHash = computeDdrManifestBasePayloadHash(payload);
  return payload;
}

const EMPTY_SECONDARY_TABLES = [
  { match: "FROM depeg_resolver_publication_snapshots", rows: [] },
  { match: "FROM depeg_resolver_publication_snapshot_refs", rows: [] },
  { match: "FROM depeg_resolver_prediction_errata", rows: [] },
  { match: "FROM depeg_resolver_prediction_lock_state", rows: [] },
  { match: "FROM depeg_events WHERE id IN", rows: [] },
];

function cacheRows(payload: DdrResponse) {
  return [
    {
      match: "FROM cache WHERE key = ?",
      rows: [{
        key: "depeg-resolver:snapshot",
        value: JSON.stringify({ generation: DDR_CACHE_ENVELOPE_GENERATION, methodologyVersion: DDR_METHODOLOGY_VERSION, payload }),
        updated_at: payload._meta.computedAt,
      }],
    },
    ...EMPTY_SECONDARY_TABLES,
  ];
}

function manifestRow(payload: DdrResponse, sequence = 1) {
  return {
    snapshot_token: payload._meta.snapshotToken, snapshot_kind: "ddr_public", snapshot_sequence: sequence,
    snapshot_generation: payload._meta.snapshotGeneration, published_at: payload._meta.computedAt,
    base_payload_hash: payload._meta.basePayloadHash, public_prediction_ids_hash: "a".repeat(64),
    public_prediction_ids_json: JSON.stringify(payload._meta.publicPredictionIds),
    public_prediction_row_hashes_json: JSON.stringify(payload._meta.publicPredictionRowHashes),
    base_payload_json: JSON.stringify(buildDdrManifestBasePayload(payload)),
    base_row_count: payload.rows.length, public_prediction_count: payload._meta.publicPredictionIds.length,
    created_at: payload._meta.computedAt, finalized_at: payload._meta.computedAt, validator_version: "vitest",
  };
}

function snapshotResolvingAt(computedAt: number, medianResolveAt: number): DdrResponse {
  const row = predictionRow(computedAt);
  row.frozen.duration.medianResolveAt = medianResolveAt;
  row.prediction.rowHash = computeDdrPublicRowHash(row);
  return snapshot(computedAt, computedAt + 900, [row]);
}

describe("handleDepegResolver", () => {
  it.each([[NaN, "invalid-timestamp"], [2_001_000, "future-timestamp"]] as const)("rejects cache clock %s", async (updatedAt, reason) => {
    atTime(2_000_000);
    const row = cacheRows(snapshot(1_998_000, 2_001_000))[0];
    row.rows[0].updated_at = updatedAt;
    const db = mockD1([row]);
    expect(await loadDepegResolverSnapshot(db)).toEqual({ kind: "error", reason, updatedAt });
    expect(db.getHistory().every(({ sql }) => !sql.includes("DELETE"))).toBe(true);
  });

  it.each([
    ["FROM depeg_resolver_prediction_errata", "errata-overlay-read-failed"],
    ["FROM depeg_resolver_prediction_lock_state", "lock-deferral-overlay-read-failed"],
  ])("retains frozen history after failed read %s", async (match, reason) => {
    const now = 2_000_000;
    atTime(now);
    const payload = snapshotResolvingAt(now, now + 3600);
    const { res, body: raw } = await getResolver(mockD1([
      { match, rows: [], throwError: new Error("secondary dependency read failed") },
      ...cacheRows(payload),
    ]));
    const body = DdrResponseSchema.parse(raw);
    expect(body._meta).toMatchObject({ degraded: true, degradedReason: "secondary-overlay-unavailable", computedAt: now });
    expect(body._meta.degradedReasonDetail).toContain(reason);
    expect(body.rows[0].live.degradedReason).toBe(reason);
    expect(body.rows[0].kind).toBe("prediction");
    if (body.rows[0].kind === "prediction") expect(body.rows[0].frozen).toEqual(payload.rows[0].kind === "prediction" ? payload.rows[0].frozen : null);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps successful empty errata and deferral reads current", async () => {
    const now = 2_000_000;
    atTime(now);
    const { res, body: raw } = await getResolver(mockD1(cacheRows(snapshotResolvingAt(now, now + 3600))));
    const body = DdrResponseSchema.parse(raw);
    expect(body._meta.degraded).toBe(false);
    expect(body._meta.degradedReasonDetail ?? null).toBeNull();
    expect(body.rows[0].kind).toBe("prediction");
    expect(res.headers.get("Cache-Control")).not.toBe("no-store");
  });

  it("retains frozen duration in degraded stale snapshots", async () => {
    atTime(2_000_000);
    const payload = snapshot(1_998_000, 1_999_000);
    Object.assign(payload._meta, {
      degraded: true, degradedReason: "stale-cache", degradedReasonDetail: "stablecoins-cache-unsafe", lastRefreshAttemptAt: 1_999_900,
    });
    const { res, body } = await getResolver(mockD1(cacheRows(payload)));
    const parsed = DdrResponseSchema.parse(body);

    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(parsed._meta).toMatchObject({
      schemaVersion: 2, degraded: true, degradedReason: "stale-cache",
      degradedReasonDetail: "stablecoins-cache-unsafe", lastRefreshAttemptAt: 1_999_900, computedAt: 1_998_000,
    });
    expect(body.rows[0].kind).toBe("prediction");
    expect(body.rows[0].live.stale).toBe(true);
    expect(body._meta.durationBand).toEqual(DDR_DURATION_BAND_META);
    if (body.rows[0].kind !== "prediction") throw new Error("expected prediction row");
    expect(body.rows[0].frozen.duration.medianSec).toBe(3600);
    expect(body.rows[0].frozen.duration.horizons).toHaveLength(1);
  });

  it.each([[59, false], [61, true]] as const)("checks frozen duration at %ss", async (age, stale) => {
    const computedAt = 1_998_000;
    atTime(computedAt + age);
    const { body } = await getResolver(mockD1(cacheRows(snapshotResolvingAt(computedAt, computedAt + 60))));
    expect(body._meta.degradedReason).toBeNull();
    expect(body.rows[0].live.stale).toBe(stale);
    expect(body.rows[0].live.degradedReason).toBe(stale ? "duration-exceeded" : null);
    if (body.rows[0].kind !== "prediction") throw new Error("expected prediction row");
    expect(body.rows[0].frozen.duration.medianResolveAt).toBe(computedAt + 60);
  });

  it("marks stale closed rows as awaiting DDRR handoff", async () => {
    atTime(2_000_000);
    const { body } = await getResolver(mockD1([
      { match: "FROM depeg_events WHERE id IN", rows: [{ id: 1, ended_at: 1_999_500 }] },
      ...cacheRows(snapshot(1_998_000, 1_999_000)),
    ]));
    expect(body.rows[0].live.eventState).toBe("closed_pending_review");
    expect(body._meta.readOverlay.closedPendingReviewIncidentKeys).toContain(INCIDENT_1);
  });

  it("overlays append-only errata as invalidated public rows", async () => {
    atTime(2_000_000);
    const payload = snapshot(1_998_000, 2_001_000);
    const { body } = await getResolver(mockD1([
      {
        match: "FROM depeg_resolver_prediction_errata",
        rows: [{
          id: 11, public_prediction_id: 7, incident_key: INCIDENT_1, event_id: 1, assessment_id: 17,
          reason: "input_corruption", operator_note: "source input corrected",
          replacement_assessment_id: null, replacement_row_hash: null,
          row_hash_before: payload.rows[0].prediction.rowHash, created_at: 1_999_500, created_by: "operator",
        }],
      },
      ...cacheRows(payload),
    ]));
    expect(body.rows[0].kind).toBe("invalidated_prediction");
    if (body.rows[0].kind !== "invalidated_prediction") throw new Error("expected invalidated row");
    expect(body.rows[0].originalKind).toBe("prediction");
    expect(body.rows[0].prediction).toMatchObject({ state: "invalidated", source: "erratum", errataCount: 1 });
    expect(body.rows[0].prediction.latestErratum?.reason).toBe("input_corruption");
    expect(body.rows[0].originalOutcome).toEqual(body.rows[0].frozen);
    expect(body._meta.basePayloadHash).toBeNull();
  });

  it("overlays v3 lock deferrals and clears the base hash", async () => {
    atTime(2_000_000);
    const computedAt = 1_998_000;
    const pendingRow = pendingPredictionRow(computedAt, {
      incidentKey: INCIDENT_2, predictionMethodologyVersion: null, predictionMethodologyVersionLabel: null,
      resolutionRubricVersion: null, durationModelVersion: null, incidentGroupingVersion: null, supportRulesVersion: null,
      eligibleAt: 2_169_200, policyDelaySec: 259200, publicationSnapshotToken: null, snapshotGeneration: null, lockTiming: null,
      readiness: { version: "readiness-72h-v1", score: 0.82, threshold: 0.75, strictEarlyLockReady: true, reasons: [], components: [] },
      backstop: { version: "readiness-72h-v1", delaySec: 259200, backstopAt: 2_169_200, reached: false },
    }, { eventId: 2, incidentKey: INCIDENT_2, startedAt: 1_910_000, live: live(computedAt, { currentEventId: 2 }) });
    const { body } = await getResolver(mockD1([
      {
        match: "FROM depeg_resolver_prediction_lock_state",
        rows: [lockStateRow({
          prediction_policy_version: DDR_PREDICTION_POLICY_VERSION,
          lock_trigger: "forecast_readiness", forecast_readiness_score: 0.82, forecast_readiness_version: "readiness-72h-v1",
          readiness_threshold: 0.75, backstop_at: 2_169_200, backstop_delay_sec: 259200,
        })],
      },
      ...cacheRows(snapshot(computedAt, 2_001_000, [pendingRow])),
    ]));

    expect(body._meta).toMatchObject({ basePayloadHash: null, degraded: false, degradedReason: null });
    expect(body._meta.readOverlay.degradedLockDeferralIncidentKeys).toContain(INCIDENT_2);
    expect(body.rows[0].kind).toBe("pending");
    if (body.rows[0].kind !== "pending") throw new Error("expected pending row");
    expect(body.rows[0].prediction).toMatchObject({
      state: "lock_deferred", lockTrigger: "forecast_readiness", eligibleAt: 1_999_500, deferralCount: 3,
    });
    expect(body.rows[0].prediction.backstop?.backstopAt).toBe(2_169_200);
  });

  it("falls back to the latest finalized manifest when cache metadata is behind", async () => {
    atTime(2_000_000);
    const cached = snapshot(1_998_000, 2_001_000);
    const latest = snapshot(1_999_000, 2_002_000);
    latest._meta.snapshotToken = "ddrpub_002";
    latest.rows[0].prediction.publicationSnapshotToken = "ddrpub_002";
    latest._meta.basePayloadHash = computeDdrManifestBasePayloadHash(latest);
    const { res, body } = await getResolver(mockD1([
      { match: "FROM depeg_resolver_publication_snapshots", rows: [manifestRow(latest, 2)] },
      { match: "FROM depeg_resolver_publication_snapshot_refs", rows: [] },
      ...cacheRows(cached),
    ]));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body._meta).toMatchObject({
      snapshotToken: "ddrpub_002", degradedReason: "manifest-fallback:cache-manifest-token-behind",
      expiresAt: latest._meta.computedAt + API_FRESHNESS_MAX_AGE_SEC.depegResolver,
    });
    expect(body.rows[0].live).toMatchObject({
      currentEventId: null, eventState: "source_event_missing", ageSec: null, peakDeviationBps: -300,
    });
  });

  it.each([null, 1_999_500])("keeps unavailable manifest facts and original expiry (%s) on an invalid cache contract", async (persistedExpiry) => {
    atTime(2_010_000);
    const computedAt = 1_999_000;
    const manifest = manifestRow(snapshot(computedAt, computedAt + 900, [pendingPredictionRow(computedAt)]));
    if (persistedExpiry != null) {
      const base = JSON.parse(manifest.base_payload_json);
      base._meta.expiresAt = persistedExpiry;
      manifest.base_payload_json = JSON.stringify(base);
    }
    const cached = snapshot(computedAt, computedAt + 900);
    cached._meta.basePayloadHash = "0".repeat(64);
    const { body } = await getResolver(mockD1([
      { match: "FROM depeg_resolver_publication_snapshots", rows: [manifest] },
      ...cacheRows(cached),
    ]));
    expect(body.rows[0].live).toMatchObject({
      ageSec: null, peakDeviationBps: null, currentDeviationBps: null,
      updatedAt: computedAt, stale: true, eventState: "source_event_missing",
    });
    expect(body._meta.computedAt).toBe(computedAt);
    expect(body._meta.expiresAt).toBe(persistedExpiry ?? computedAt + API_FRESHNESS_MAX_AGE_SEC.depegResolver);
  });

  it("returns degraded when the cache base payload hash does not match", async () => {
    atTime(2_000_000);
    const payload = snapshot(1_998_000, 1_999_000);
    payload._meta.basePayloadHash = "0".repeat(64);
    const { res, body } = await getResolver(mockD1(cacheRows(payload)));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body._meta).toMatchObject({ degraded: true, degradedReason: "base-payload-hash-mismatch" });
    expect(body.rows).toEqual([]);
  });

  it("appends degraded lock-deferral rows when no usable cache exists", async () => {
    atTime(2_000_000);
    const { res, body } = await getResolver(mockD1([
      {
        match: "FROM depeg_resolver_prediction_lock_state",
        rows: [lockStateRow({ eligible_at: 1_996_400, deferral_count: 2, last_attempted_at: 1_999_000, updated_at: 1_999_000 })],
      },
      { match: "FROM cache WHERE key = ?", rows: [], first: null },
      ...EMPTY_SECONDARY_TABLES,
    ]));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(body._meta.degraded).toBe(true);
    expect(body._meta.readOverlay.degradedLockDeferralIncidentKeys).toContain(INCIDENT_2);
    expect(body.rows[0].kind).toBe("pending");
    if (body.rows[0].kind !== "pending") throw new Error("expected pending row");
    expect(body.rows[0].prediction).toMatchObject({ state: "lock_deferred", deferralCount: 2 });
    expect(body.rows[0].frozen).toBeNull();
    expect(body.rows[0].live.degradedReason).toBe("stablecoins-cache-unsafe");
  });

  it("keeps publication-retry-pending placeholders free of frozen payloads", async () => {
    const computedAt = 1_998_000;
    atTime(computedAt);
    const pendingRow = pendingPredictionRow(computedAt, {
      state: "publication_retry_pending",
      lockedAt: computedAt - 23 * 3600,
      eventAgeAtLockSec: 24 * 3600,
      publicationSnapshotToken: null,
      snapshotGeneration: null,
    });
    const { body } = await getResolver(mockD1(cacheRows(snapshot(computedAt, computedAt + 3600, [pendingRow]))));
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].kind).toBe("pending");
    expect(body.rows[0].prediction.state).toBe("publication_retry_pending");
    expect(body.rows[0].frozen).toBeNull();
    expect(body.rows[0]).not.toHaveProperty("resolution");
    expect(body.rows[0]).not.toHaveProperty("duration");
  });
});
