import { newestErratumFirst } from "@shared/lib/depeg-resolver/errata";
import { describe, expect, it } from "vitest";
import { DDR_SNAPSHOT_CACHE_GENERATION } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import {
  DdrResponseSchema,
  type DdrPredictionErratum,
  type DdrRow,
} from "@shared/types/depeg-resolver";
import {
  attachDdrPublicRowHash,
  computeDdrPublicRowHash,
  validateDdrPublicCacheContract,
} from "@shared/lib/depeg-resolver/public-contract";
import type { DdrResolverIncident } from "../../lib/depeg-resolver-incident-store";
import type { DdrFirstPublication, DdrSealedPublicPrediction } from "../../lib/depeg-resolver-publication-store";
import {
  buildDdrResponse,
  buildDiagnosticSnapshot,
  buildV2PublicationBasePayload,
} from "../depeg-resolver/public-projection";
import {
  makeDdrCanonicalIncident,
  makeDdrPublicationManifest,
  makeDdrResolverRow,
  makeDdrSealedPublicPrediction,
} from "./depeg-public-projection.test-support";

describe("depeg-resolver public projection", () => {
  const NOW_SEC = 1_779_984_600;
  const DAY_SEC = 24 * 3600;
  const READINESS_BACKSTOP_SEC = 72 * 3600;
  const LINEAGE = {
    trainingWindow: { start: NOW_SEC - 30 * DAY_SEC, end: NOW_SEC - DAY_SEC },
    eventCount: 8,
    incidentCount: 5,
    coinCount: 4,
    quarantinedCoins: 0,
  };

  function hashFor(seed: string): string {
    return seed.repeat(64).slice(0, 64);
  }

  function resolverRow(overrides: Partial<DdrRow> = {}): DdrRow {
    return makeDdrResolverRow(overrides, { nowSec: NOW_SEC });
  }

  function insufficientSignalRow(overrides: Partial<DdrRow> = {}): DdrRow {
    return resolverRow({
      currentDeviationBps: null,
      resolution: {
        tier: "insufficient_signal",
        factors: [],
        insufficientReasons: ["missing live price"],
      },
      duration: {
        suppressed: true,
        suppressedReason: "insufficient_signal",
        stratum: null,
        medianSec: null,
        iqrSec: null,
        ageStatus: "data_issue",
        horizons: [],
      },
      ...overrides,
    });
  }

  function canonicalIncident(row: DdrRow, overrides: Partial<DdrResolverIncident> = {}): DdrResolverIncident {
    return makeDdrCanonicalIncident(row, { eligibleAt: row.startedAt + DAY_SEC, ...overrides });
  }

  function sealedPrediction(
    row: DdrRow,
    incident: DdrResolverIncident,
    id: number,
    overrides: Partial<DdrSealedPublicPrediction> = {},
  ): DdrSealedPublicPrediction {
    const lockedAt = overrides.lockedAt ?? NOW_SEC - 60;
    const policyDelaySec = overrides.policyDelaySec ?? DAY_SEC;
    return makeDdrSealedPublicPrediction({
      id,
      incidentKey: incident.incidentKey,
      eventId: row.eventId,
      assessmentId: id * 10,
      outcomeKind: "prediction",
      predictionPolicyVersion: "sticky-24h-v1",
      predictionMethodologyVersion: "2.0",
      policyDelaySec,
      eligibleAt: incident.eligibleAt,
      lockedAt,
      eventAgeAtLockSec: lockedAt - row.startedAt,
      lockTiming: "late_freeze",
      lockTrigger: "forecast_readiness",
      rowHash: hashFor(String(id)),
      sealedPayload: {
        eventId: row.eventId,
        incidentKey: incident.incidentKey,
        stablecoinId: row.stablecoinId,
        symbol: row.symbol,
        name: row.name,
        pegCurrency: row.pegCurrency,
        governance: row.governance,
        status: row.status,
        direction: row.direction,
        startedAt: row.startedAt,
        frozen: {
          resolution: row.resolution,
          duration: {
            ...row.duration,
            remainingAsOf: lockedAt,
            medianResolveAt: lockedAt + 3600,
            iqrResolveAt: [lockedAt + 1800, lockedAt + 7200],
            horizons: row.duration.horizons.map((cell) => ({
              ...cell,
              horizonEndAt: lockedAt + ({ "6h": 21600, "24h": 86400, "7d": 604800, "30d": 2592000 } as const)[cell.horizon],
              anchoredLabel: `within ${cell.horizon} of lock`,
            })),
          },
          relatedContext: row.relatedContext,
          sourceRow: row,
        },
        kind: "prediction",
        prediction: {
          incidentKey: incident.incidentKey,
          eligibleAt: incident.eligibleAt,
          lockedAt,
          eventAgeAtLockSec: lockedAt - row.startedAt,
          lockTiming: "late_freeze",
          lockTrigger: "forecast_readiness",
          policyDelaySec,
          predictionPolicyVersion: "sticky-24h-v1",
          predictionMethodologyVersion: "2.0",
        },
      },
      ...overrides,
    });
  }

  function firstPublication(
    sealed: DdrSealedPublicPrediction,
    overrides: Partial<DdrFirstPublication> = {},
  ): DdrFirstPublication {
    return {
      publicPredictionId: sealed.id,
      incidentKey: sealed.incidentKey,
      snapshotToken: "ddr-public-original",
      snapshotGeneration: DDR_SNAPSHOT_CACHE_GENERATION,
      publishedAt: NOW_SEC - 120,
      ...overrides,
    };
  }

  function erratumFor(sealed: DdrSealedPublicPrediction): DdrPredictionErratum {
    return {
      id: 99,
      state: "invalidated",
      publicPredictionId: sealed.id,
      incidentKey: sealed.incidentKey,
      eventId: sealed.eventId,
      assessmentId: sealed.assessmentId,
      reason: "event_identity_error",
      createdAt: NOW_SEC - 30,
      operatorNote: "Source event was repaired after first publication",
      rowHashBefore: sealed.rowHash,
      replacementAssessmentId: null,
      replacementRowHash: null,
      createdBy: "operator",
    };
  }

  it("projects pending readiness and sealed publication fallbacks", () => {
    const backstopStartedAt = NOW_SEC - READINESS_BACKSTOP_SEC;
    const backstopPending = resolverRow({
      eventId: 1,
      startedAt: backstopStartedAt,
      ageSec: READINESS_BACKSTOP_SEC,
    });
    const scheduledPending = insufficientSignalRow({
      eventId: 2,
      startedAt: NOW_SEC - 1800,
      ageSec: 1800,
    });
    const retryRow = resolverRow({ eventId: 3 });
    const invalidatedRow = resolverRow({ eventId: 4 });
    const publishedRow = resolverRow({ eventId: 5 });

    const backstopIncident = canonicalIncident(backstopPending);
    const scheduledIncident = canonicalIncident(scheduledPending);
    const retryIncident = canonicalIncident(retryRow);
    const invalidatedIncident = canonicalIncident(invalidatedRow);
    const publishedIncident = canonicalIncident(publishedRow);
    const retrySealed = sealedPrediction(retryRow, retryIncident, 10, { rowHash: hashFor("a") });
    const publishedSealed = sealedPrediction(publishedRow, publishedIncident, 20, { rowHash: hashFor("b") });
    const invalidatedSealed = sealedPrediction(invalidatedRow, invalidatedIncident, 30, { rowHash: hashFor("c") });

    const response = buildDdrResponse({
      candidateRows: [backstopPending, scheduledPending, retryRow, invalidatedRow, publishedRow],
      incidentsByEventId: new Map([
        [1, backstopIncident],
        [2, scheduledIncident],
        [3, retryIncident],
        [4, invalidatedIncident],
        [5, publishedIncident],
      ]),
      sealed: [invalidatedSealed, retrySealed, publishedSealed],
      firstPublication: [firstPublication(publishedSealed)],
      manifest: makeDdrPublicationManifest({
        snapshotToken: "ddr-public-manifest",
        snapshotGeneration: DDR_SNAPSHOT_CACHE_GENERATION,
        snapshotSequence: 7,
        publishedAt: NOW_SEC - 60,
        basePayloadHash: hashFor("d"),
        publicPredictionIds: [20, 30],
      }),
      errata: [erratumFor(invalidatedSealed)],
      lineage: LINEAGE,
      nowSec: NOW_SEC,
    });

    const byEventId = new Map(response.rows.map((row) => [row.eventId, row]));
    expect(response._meta.publicPredictionIds).toEqual([10, 20, 30]);
    expect(response._meta.publicPredictionRowHashes).toEqual({
      "10": retrySealed.rowHash,
      "20": publishedSealed.rowHash,
      "30": invalidatedSealed.rowHash,
    });

    expect(byEventId.get(1)).toMatchObject({
      kind: "pending",
      prediction: {
        state: "lock_deferred",
        lockTrigger: "readiness_backstop",
        eligibleAt: backstopStartedAt + READINESS_BACKSTOP_SEC,
        policyDelaySec: READINESS_BACKSTOP_SEC,
        backstop: { reached: true },
      },
    });
    expect(byEventId.get(2)).toMatchObject({
      kind: "pending",
      prediction: {
        state: "pending_lock",
        lockTrigger: "scheduled_24h",
        policyDelaySec: READINESS_BACKSTOP_SEC,
      },
    });
    expect(byEventId.get(3)).toMatchObject({
      kind: "pending",
      prediction: {
        state: "publication_retry_pending",
        publicPredictionId: 10,
        deferralReason: "publication-retry-pending",
        modelAsOf: retrySealed.lockedAt,
      },
    });
    expect(byEventId.get(4)).toMatchObject({
      kind: "invalidated_prediction",
      originalKind: "prediction",
      prediction: {
        state: "invalidated",
        publicPredictionId: 30,
        publicationSnapshotToken: "ddr-public-manifest",
        latestErratum: { id: 99 },
        errataCount: 1,
      },
      frozen: {
        duration: { remainingAsOf: invalidatedSealed.lockedAt },
      },
      originalOutcome: {
        duration: { remainingAsOf: invalidatedSealed.lockedAt },
      },
    });
    expect(byEventId.get(5)).toMatchObject({
      kind: "prediction",
      prediction: {
        state: "frozen",
        publicPredictionId: 20,
        publicationSnapshotToken: "ddr-public-original",
      },
      frozen: {
        duration: { remainingAsOf: publishedSealed.lockedAt },
      },
    });
  });

  function projectSealed(
    row: DdrRow,
    incident: DdrResolverIncident,
    sealed: DdrSealedPublicPrediction,
    publication = firstPublication(sealed),
  ) {
    return buildDdrResponse({
      candidateRows: [row], incidentsByEventId: new Map([[row.eventId, incident]]),
      sealed: [sealed], firstPublication: [publication], manifest: null, errata: [],
      lineage: LINEAGE, nowSec: NOW_SEC,
    });
  }

  it("orders corrections by time then id and deduplicates membership across both lookups", () => {
    const row = resolverRow({ eventId: 9 });
    const incident = canonicalIncident(row);
    const sealed = sealedPrediction(row, incident, 9);
    const correction = erratumFor(sealed);
    const errata = [correction, { ...correction, id: 101, createdAt: correction.createdAt - 1 }, { ...correction, id: 100 }];
    const ordered = [...errata].sort(newestErratumFirst);
    expect(ordered.map(({ id }) => id)).toEqual([100, 99, 101]);
    const response = buildDdrResponse({
      candidateRows: [row], incidentsByEventId: new Map([[row.eventId, incident]]),
      sealed: [sealed], firstPublication: [firstPublication(sealed)], manifest: null,
      errata, lineage: LINEAGE, nowSec: NOW_SEC,
    });
    expect(response.rows[0].prediction).toMatchObject({ latestErratum: ordered[0], errataHistory: ordered, errataCount: 3 });
  });

  it("keeps the overlay fresh exactly at the frozen median", () => {
    const row = resolverRow({ eventId: 9 });
    const incident = canonicalIncident(row);
    const sealed = sealedPrediction(row, incident, 9, { lockedAt: NOW_SEC - 3600 });
    expect(projectSealed(row, incident, sealed).rows[0].live).toMatchObject({ stale: false, degradedReason: null });
  });

  it("flags a frozen prediction whose median duration has been outlived as stale", () => {
    const row = resolverRow({ eventId: 9 });
    const incident = canonicalIncident(row);
    // lockedAt two hours ago with a one-hour median remaining duration means the
    // predicted median resolution is already in the past at NOW_SEC.
    const sealed = sealedPrediction(row, incident, 9, { lockedAt: NOW_SEC - 2 * 3600 });
    const response = projectSealed(row, incident, sealed);
    const projected = response.rows[0];
    if (projected?.kind !== "prediction") {
      throw new Error("Expected projected prediction");
    }
    expect(projected.frozen.duration.medianResolveAt).toBe(NOW_SEC - 3600);
    expect(projected.live.stale).toBe(true);
    expect(projected.live.degradedReason).toBe("duration-exceeded");
  });

  it("keeps a frozen prediction whose median duration is still ahead fresh", () => {
    const row = resolverRow({ eventId: 10 });
    const incident = canonicalIncident(row);
    // Default lock (NOW_SEC - 60) plus the one-hour median stays in the future.
    const sealed = sealedPrediction(row, incident, 10);
    const response = projectSealed(row, incident, sealed);
    const projected = response.rows[0];
    if (projected?.kind !== "prediction") {
      throw new Error("Expected projected prediction");
    }
    expect(projected.frozen.duration.medianResolveAt).toBeGreaterThan(NOW_SEC);
    expect(projected.live.stale).toBe(false);
    expect(projected.live.degradedReason).toBeNull();
  });

  it("preserves hash-addressed retired safety contexts in immutable sealed predictions", () => {
    const row = resolverRow({ eventId: 6 });
    const incident = canonicalIncident(row);
    const sealed = sealedPrediction(row, incident, 6);
    if (sealed.outcomeKind !== "prediction") throw new Error("Expected prediction seal");
    const publication = firstPublication(sealed);
    const fallback = projectSealed(row, incident, sealed, publication).rows[0];
    if (fallback?.kind !== "prediction") {
      throw new Error("Expected sealed prediction fixture");
    }
    const retiredContext = {
      status: "retired-identified",
      reason: null,
      identity: null,
    };
    const frozen = {
      ...fallback.frozen,
      relatedContext: {
        ...fallback.frozen.relatedContext,
        safetyContext: retiredContext,
      },
      sourceRow: {
        ...fallback.frozen.sourceRow,
        relatedContext: {
          ...fallback.frozen.sourceRow.relatedContext,
          safetyContext: retiredContext,
        },
      },
    };
    const { live: _live, ...sealedPayloadWithoutHash } = {
      ...fallback,
      frozen,
    };
    const rowHash = computeDdrPublicRowHash(sealedPayloadWithoutHash);
    const sealedWithRetiredContext = {
      ...sealed,
      rowHash,
      sealedPayload: attachDdrPublicRowHash(
        sealedPayloadWithoutHash,
        rowHash,
      ),
    };

    const response = projectSealed(row, incident, sealedWithRetiredContext, publication);
    const projected = response.rows[0];
    if (projected?.kind !== "prediction") {
      throw new Error("Expected projected prediction");
    }

    expect(projected.frozen.relatedContext.safetyContext).toEqual(
      retiredContext,
    );
    expect(
      projected.frozen.sourceRow.relatedContext.safetyContext,
    ).toEqual(retiredContext);
    expect(DdrResponseSchema.safeParse(response).success).toBe(true);
    expect(validateDdrPublicCacheContract(response)).toMatchObject({
      ok: true,
    });
  });

  it.each(["prediction", "no_call"] as const)("keeps the admitted %s outcome and hash independent of later live inputs", (kind) => {
    const row = resolverRow();
    const incident = canonicalIncident(row);
    const sealed = sealedPrediction(row, incident, 7, { outcomeKind: kind });
    const project = (candidate: DdrRow) => buildDdrResponse({
      candidateRows: [candidate], incidentsByEventId: new Map([[row.eventId, incident]]),
      sealed: [sealed], firstPublication: [firstPublication(sealed)],
      manifest: null, errata: [], lineage: LINEAGE, nowSec: NOW_SEC,
    }).rows[0]!;
    const before = project(row);
    const after = project(insufficientSignalRow({
      eventId: row.eventId, symbol: "CHANGED", name: "Changed live name",
      currentDeviationBps: -900, peakDeviationBps: -1200,
    }));
    expect(after.kind).toBe(kind);
    expect(after.symbol).toBe(row.symbol);
    expect(after.name).toBe(row.name);
    expect(after.frozen).toEqual(before.frozen);
    if (after.kind === "no_call" && before.kind === "no_call") expect(after.noCall).toEqual(before.noCall);
    expect(after.live.currentDeviationBps).toBe(-900);
    expect(computeDdrPublicRowHash(after)).toBe(computeDdrPublicRowHash(before));
    expect(DdrResponseSchema.shape.rows.safeParse([after]).success).toBe(true);
  });

  it("sorts public prediction ids in v2 publication base payloads", () => {
    const firstRow = resolverRow({ eventId: 7 });
    const secondRow = resolverRow({ eventId: 8 });
    const firstIncident = canonicalIncident(firstRow);
    const secondIncident = canonicalIncident(secondRow);
    const secondSealed = sealedPrediction(secondRow, secondIncident, 3, { rowHash: hashFor("e") });
    const firstSealed = sealedPrediction(firstRow, firstIncident, 2, { rowHash: hashFor("f") });
    const snapshot = buildDiagnosticSnapshot({ rows: [firstRow, secondRow], lineage: LINEAGE, nowSec: NOW_SEC });

    const basePayload = buildV2PublicationBasePayload({
      snapshot,
      incidentsByEventId: new Map([
        [7, firstIncident],
        [8, secondIncident],
      ]),
      sealed: [secondSealed, firstSealed],
      firstPublication: [firstPublication(secondSealed), firstPublication(firstSealed)],
      errata: [],
      snapshotToken: "ddr-public-next",
      nowSec: NOW_SEC,
    }) as { _meta: { publicPredictionIds: number[]; publicPredictionRowHashes: Record<string, string> } };

    expect(basePayload._meta.publicPredictionIds).toEqual([2, 3]);
    expect(basePayload._meta.publicPredictionRowHashes).toEqual({
      "2": firstSealed.rowHash,
      "3": secondSealed.rowHash,
    });
  });
});
