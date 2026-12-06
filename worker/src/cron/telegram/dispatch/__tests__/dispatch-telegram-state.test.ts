import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_RESERVE_SOURCE_GENERATION,
  buildAlertReserveSourceEnvelope,
} from "../../../../lib/alert-reserve-source-cache";
import {
  loadActiveAlertSafetySourceAssessment,
  buildAlertSafetyV9SourceEnvelopeFromParts,
  ALERT_SAFETY_V9_SOURCE_GENERATION,
} from "../../../../lib/alert-safety-source-cache";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { ReportCardsV9CurrentResponse } from "@shared/types/report-cards-v9";
import { TELEGRAM_ALERT_TYPES } from "@shared/types/status";
import {
  makeWorkerReportCardsV9Response,
  makeWorkerV9Card,
} from "../../../../test-helpers/report-cards-v9";
import { TELEGRAM_ALERT_POLICY } from "@shared/lib/telegram-delivery-policy";
import { buildReserveTransitions, buildSafetyChanges, planDewsAlerts } from "../../sources/telegram-alert-changes";
import type { TelegramFanoutPlanEvents } from "../../sources/dispatch-telegram-events";
import {
  buildDispatchSnapshotState,
  loadDewsRows,
  loadDispatchSourceData,
  readPresetFailureCount,
  type DispatchSourceData,
} from "../dispatch-telegram-state";
import { buildDispatchResult, shouldRecordTelegramDispatchFailure } from "../dispatch-telegram-result";
import { buildTelegramAlertsByChat } from "../dispatch-telegram-fanout-plan";
import { loadFanoutSubscriptionInputs, type FanoutSubscriptionInputs } from "../dispatch-telegram-alerts-fanout";
import { loadGlobalSubscriberRows, loadPerCoinExplicitlyOffMap, loadSubscriberRowsBatch } from "../dispatch-telegram-subscribers";
import type { ConsolidatedAlerts, DepegAlertPayload, DewsChange, SafetyChange } from "../../../../telegram/common/alerts-formatting";
import {
  expandSubscriberChunks,
  formatPlannedSubscribers,
  planSubscriberQueue,
  routeAlertEvents,
  strictestAlertTtlSec,
  type AlertsByChatEntry,
  type RoutedSubscriberAlert,
} from "../dispatch-telegram-routing";
import {
  emptyPendingCapacitySnapshot,
  readTelegramPendingCapacity,
} from "../../../../telegram/outbox/pending-capacity";
import { TelegramSendOriginatedError } from "../../../../telegram/delivery/transport-errors";
import { presetFailureCountCache } from "../../sources/__tests__/dispatch-telegram-events.test-support";
import { insertTelegramSubscriber, makeSubscriberRow as subscriber } from "./telegram-subscriber.test-support";

const nowSec = Math.floor(Date.now() / 1000);
const completedDewsAt = nowSec - 60;
const signalsJson = JSON.stringify({
  supply: { value: 10, available: true },
});

function cache(value: unknown, updatedAt = nowSec - 60) {
  return { value: JSON.stringify(value), updatedAt };
}

function reserveSource(
  driftIds: string[],
  overrides: Partial<{
    generation: string;
    publishedAt: number;
    continuous: boolean;
  }> = {},
) {
  return cache({
    generation: ALERT_RESERVE_SOURCE_GENERATION,
    publishedAt: nowSec - 60,
    continuous: true,
    driftIds,
    observedSince: Object.fromEntries(driftIds.map((id) => [id, nowSec - 120])),
    unavailableIds: [],
    ...overrides,
  });
}

function sourceData(
  overrides: Partial<DispatchSourceData> = {},
): DispatchSourceData {
  return {
    chatsWithActiveSnooze: 0,
    dewsRows: [],
    activeDepegRows: [],
    dewsCache: cache({}),
    dewsAlertableCache: cache({}),
    depegCache: cache({}),
    safetyCache: null,
    reserveCache: reserveSource([]),
    reserveDispatchedCache: cache([]),
    ...overrides,
  };
}

function safetyBaseline(
  response: ReportCardsV9CurrentResponse,
  grade: string,
  score: number,
  pending: Record<string, unknown> = {},
) {
  const source = buildAlertSafetyV9SourceEnvelopeFromParts({
    cards: response.cards, safetyScoreIdentity: response.safetyScoreIdentity, publishedAt: response.updatedAt,
  });
  return cache({
    generation: ALERT_SAFETY_V9_SOURCE_GENERATION,
    safetyScoreIdentity: response.safetyScoreIdentity,
    snapshot: {
      ...source.snapshot,
      "usdc-circle": {
        ...source.snapshot["usdc-circle"],
        grade,
        score,
        ...pending,
      },
    },
  });
}

async function safetyAssessment(response: ReportCardsV9CurrentResponse | null) {
  const { sqlite, db } = createLatestSchemaSqlite();
  try {
    if (response) {
      const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
      insert.run("alert-safety-v9-source", JSON.stringify(buildAlertSafetyV9SourceEnvelopeFromParts({
        cards: response.cards, safetyScoreIdentity: response.safetyScoreIdentity, publishedAt: response.updatedAt,
      })), response.updatedAt);
      insert.run("report-cards:v9:publication-health", stableJsonStringifyV1(response.publicationHealth), response.updatedAt);
    }
    return await loadActiveAlertSafetySourceAssessment(db, nowSec);
  } finally {
    sqlite.close();
  }
}

it.each([
  [null, 0], ["0", 0], ["7", 7], ["9007199254740991", Number.MAX_SAFE_INTEGER],
  ["bad", null], ["", null], [" ", null], ["-1", null], ["1.5", null],
  ["1e-9999", null], ["1.0000000000000001", null], ["Infinity", null],
  ["9007199254740992", null], [new Error("preset-count-read-failed"), null],
] as const)("reads preset failure count %s as %s", async (value, expected) => {
  await expect(readPresetFailureCount(mockD1([presetFailureCountCache(value)]))).resolves.toBe(expected);
});

describe("loadDewsRows", () => {
  it("uses the published DEWS generation pointer as the reader cutoff", async () => {
    const row = {
      stablecoin_id: "usdt-tether",
      score: 12,
      band: "CALM",
      signals_json: signalsJson,
      computed_at: completedDewsAt,
    };
    const pointer = {
      key: "dews:published-generation",
      value: JSON.stringify({
        updatedAt: completedDewsAt,
        source: "compute-dews",
        publishStatus: "published",
      }),
      updated_at: completedDewsAt,
    };
    const db = mockD1([
      {
        match: "FROM cache WHERE key = ?",
        matchBinds: ["dews:published-generation"],
        rows: [pointer],
        first: pointer,
      },
      {
        match: "pharos:telegram-dispatch:dews-latest",
        matchBinds: [completedDewsAt],
        rows: [],
      },
      {
        match: "pharos:telegram-dispatch:dews-legacy",
        matchBinds: [completedDewsAt],
        rows: [row],
      },
    ]);

    await expect(loadDewsRows(db, nowSec)).resolves.toEqual([row]);
  });
});

describe("loadDispatchSourceData", () => {
  it("reads one effective fragment per active incident and drops reviewed false positives", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const event = sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction,
        peak_deviation_bps, started_at, start_price, peg_reference) VALUES (?, ?, 'DPG', 'peggedUSD', 'below', 300, ?, 0.97, 1)`);
      const link = sqlite.prepare(`INSERT INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, linked_at)
        VALUES (?, ?, 'observed', 2000)`);
      const incident = sqlite.prepare(`INSERT INTO depeg_resolver_incidents (incident_key, stablecoin_id, peg_currency,
        direction, first_event_id, current_event_id, first_started_at, current_started_at, first_observed_peak_bucket_bps,
        incident_state, superseded_by_incident_key, source_fingerprint, created_at, updated_at)
        VALUES (?, 'coin-a', 'USD', 'below', ?, ?, ?, ?, 300, ?, ?, ?, 1000, 2000)`);
      const [root, alias] = [`ddr2:${"a".repeat(32)}`, `ddr2:${"b".repeat(32)}`];
      event.run(1, "coin-a", 1000);
      event.run(2, "coin-a", 2000);
      event.run(3, "coin-b", 2000);
      event.run(4, "coin-c", 2000);
      link.run(alias, 1);
      link.run(root, 2);
      incident.run(root, 2, 2, 2000, 2000, "active", null, "a".repeat(64));
      incident.run(alias, 1, 1, 1000, 1000, "superseded", root, "b".repeat(64));
      sqlite.exec(`INSERT INTO depeg_event_provenance (event_id, source_kind, audit_verdict, created_at, updated_at)
        VALUES (3, 'live', 'false_positive', 2000, 2000)`);
      const { activeDepegRows } = await loadDispatchSourceData(db);
      expect(activeDepegRows.map((row) => row.event_id).sort()).toEqual([2, 4]);
    } finally {
      sqlite.close();
    }
  });
});

describe("buildDispatchSnapshotState", () => {
  it("cold-seeds the first fresh reserve generation after a gap", () => {
    const envelope = buildAlertReserveSourceEnvelope(
      ["usdc-circle"],
      null,
      {
        nowSec,
        producerIntervalSec: CRON_INTERVALS["sync-live-reserves"],
        observedIds: ["usdc-circle"], unavailableIds: [],
      },
    );
    const state = buildDispatchSnapshotState(
      sourceData({
        reserveCache: cache(envelope, nowSec),
        reserveDispatchedCache: cache([]),
      }),
      nowSec,
    );

    expect(state.reserveSourceAssessment.state).toBe("recovering");
    expect(state.currentSnapshots.reserveDispatched).toEqual(["usdc-circle"]);
  });

  it.each([true, false])("cold-seeds per-asset recovery after prior drift=%s while peers keep alerting", (initialDrift) => {
    const interval = CRON_INTERVALS["sync-live-reserves"];
    const producerOptions = { producerIntervalSec: interval, observedIds: ["coin", "peer"], unavailableIds: [] };
    const first = buildAlertReserveSourceEnvelope(initialDrift ? ["coin"] : [], null, { ...producerOptions, nowSec: nowSec - 2 * interval });
    const baseline = buildDispatchSnapshotState(sourceData({ reserveCache: cache(first), reserveDispatchedCache: null }), nowSec - 2 * interval);
    const gap = buildAlertReserveSourceEnvelope([], cache(first), { ...producerOptions, nowSec: nowSec - interval, observedIds: ["peer"], unavailableIds: ["coin"] });
    const gapState = buildDispatchSnapshotState(sourceData({
      reserveCache: cache(gap), reserveDispatchedCache: cache(baseline.currentSnapshots.reserveDispatched),
      reserveObservedCache: cache(baseline.currentSnapshots.reserveObserved),
    }), nowSec - interval);
    const recovery = buildAlertReserveSourceEnvelope(["coin", "peer"], cache(gap), { ...producerOptions, nowSec });
    const recovered = buildDispatchSnapshotState(sourceData({
      reserveCache: cache(recovery), reserveDispatchedCache: cache(gapState.currentSnapshots.reserveDispatched),
      reserveObservedCache: cache(gapState.currentSnapshots.reserveObserved),
    }), nowSec);
    const transitions = buildReserveTransitions(new Set(recovered.previousReserveDriftIds), new Set(recovered.currentReserveDriftIds),
      new Map([["coin", { symbol: "COIN", name: "Coin" }], ["peer", { symbol: "PEER", name: "Peer" }]]));
    expect(transitions.map((entry) => entry.stablecoinId)).toEqual(["peer"]);
    // The continuity epoch also protects a dispatcher which missed the gap.
    const missedGap = buildDispatchSnapshotState(sourceData({
      reserveCache: cache(recovery), reserveDispatchedCache: cache(baseline.currentSnapshots.reserveDispatched),
      reserveObservedCache: cache(baseline.currentSnapshots.reserveObserved),
    }), nowSec);
    expect(missedGap.previousReserveDriftIds).toContain("coin");
  });

  it("alerts true observed clear to new drift, accepts enriched or legacy reserve scores, and accepts a complete no-drift result", () => {
    const observedSince = { coin: nowSec - 120 };
    const legacyState = buildDispatchSnapshotState(sourceData({
      reserveCache: cache({ generation: ALERT_RESERVE_SOURCE_GENERATION, publishedAt: nowSec, continuous: true, driftIds: ["coin"], observedSince, unavailableIds: [] }),
      reserveDispatchedCache: cache([]), reserveObservedCache: cache(observedSince),
    }), nowSec);
    expect(legacyState.previousReserveDriftIds).toEqual([]);
    expect(legacyState.currentReserveDriftIds).toEqual(["coin"]);
    expect(legacyState.currentReserveDriftScores).toEqual({});

    const enrichedState = buildDispatchSnapshotState(sourceData({
      reserveCache: cache({
        generation: ALERT_RESERVE_SOURCE_GENERATION, publishedAt: nowSec, continuous: true,
        driftIds: ["coin"], observedSince, unavailableIds: [],
        driftScores: { coin: { liveScore: 62, curatedScore: 84 } },
      }),
      reserveDispatchedCache: cache([]), reserveObservedCache: cache(observedSince),
    }), nowSec);
    expect(enrichedState.reserveSourceAssessment.state).toBe("ok");
    expect(enrichedState.currentReserveDriftScores).toEqual({ coin: { liveScore: 62, curatedScore: 84 } });
    expect(buildReserveTransitions(
      new Set(enrichedState.previousReserveDriftIds),
      new Set(enrichedState.currentReserveDriftIds),
      new Map([["coin", { symbol: "COIN", name: "Coin" }]]),
      enrichedState.currentReserveDriftScores,
    )).toEqual([{ stablecoinId: "coin", symbol: "COIN", name: "Coin", liveScore: 62, curatedScore: 84 }]);

    const clear = buildDispatchSnapshotState(sourceData({ reserveCache: reserveSource([]) }), nowSec);
    expect(clear.reserveSourceAssessment.state).toBe("ok");
    expect(clear.currentReserveDriftIds).toEqual([]);
  });

  it("fails closed when canonical V9 is unavailable without blocking DEWS", async () => {
    const state = buildDispatchSnapshotState(
      sourceData({
        safetySourceAssessment: await safetyAssessment(null),
        dewsRows: [{
          stablecoin_id: "usdc-circle",
          score: 72,
          band: "ALERT",
          signals_json: signalsJson,
          computed_at: completedDewsAt,
        }],
        dewsCache: cache({ "usdc-circle": "CALM" }),
        dewsAlertableCache: cache({ "usdc-circle": "CALM" }),
        dewsCandidatesCache: cache({ "usdc-circle": { computedAt: completedDewsAt - 1800, computations: 1 } }),
      }),
      nowSec,
    );

    expect(state.safetySourceAssessment).toMatchObject({
      state: "missing",
      failureReason: "v9-snapshot-unavailable",
    });
    expect(state.currentSafetySnapshot).toBeNull();
    expect(planDewsAlerts(
      sourceData().dewsRows.concat({
        stablecoin_id: "usdc-circle",
        score: 72,
        band: "ALERT",
        signals_json: signalsJson,
        computed_at: completedDewsAt,
      }),
      state.safeDewsAlertable,
      state.safeDewsSnapshot,
      state.safeDewsCandidates,
      () => "USDC",
      nowSec,
    ).changes).toHaveLength(1);
    expect(state.currentSnapshots.dewsAlertable["usdc-circle"]).toBe("ALERT");
    expect(state.currentSnapshots.dewsCandidates["usdc-circle"]).toBeUndefined();
  });

  it("holds a first-seen DEWS escalation and keeps the prior alertable band", () => {
    const row = {
      stablecoin_id: "usdc-circle",
      score: 60,
      band: "WARNING",
      signals_json: signalsJson,
      computed_at: completedDewsAt,
    };
    const state = buildDispatchSnapshotState(sourceData({
      dewsRows: [row],
      dewsCache: cache({ "usdc-circle": "ALERT" }),
      dewsAlertableCache: cache({ "usdc-circle": "ALERT" }),
    }), nowSec);
    expect(state.safeDewsCandidates).toEqual({});
    expect(state.currentSnapshots.dews["usdc-circle"]).toBe("WARNING");
    expect(state.currentSnapshots.dewsAlertable["usdc-circle"]).toBe("ALERT");
    expect(state.currentSnapshots.dewsCandidates["usdc-circle"]).toEqual({ computedAt: completedDewsAt, computations: 1, fromBand: "ALERT" });

    // The persisted candidate round-trips; the next distinct computation alerts.
    const next = buildDispatchSnapshotState(sourceData({
      dewsRows: [{ ...row, computed_at: completedDewsAt + 1800 }],
      dewsCache: cache(state.currentSnapshots.dews),
      dewsAlertableCache: cache(state.currentSnapshots.dewsAlertable),
      dewsCandidatesCache: cache(state.currentSnapshots.dewsCandidates),
    }), nowSec + 1800);
    expect(next.safeDewsCandidates).toEqual(state.currentSnapshots.dewsCandidates);
    expect(next.currentSnapshots.dewsAlertable["usdc-circle"]).toBe("WARNING");
    expect(next.currentSnapshots.dewsCandidates["usdc-circle"]).toBeUndefined();
  });

  it.each(["entering", "recovering"] as const)("suppresses %s pipeline-gap grade alerts", async (transition) => {
    const rated = makeWorkerReportCardsV9Response({
      updatedAt: nowSec - 60, asOfSec: nowSec - 120,
      cards: [makeWorkerV9Card({ id: "usdc-circle", grade: "D", score: 44 })],
    });
    const gap = makeWorkerReportCardsV9Response({
      updatedAt: nowSec - 60, asOfSec: nowSec - 120,
      cards: [makeReportCardsV9PipelineGapCard("control", "A", { id: "usdc-circle" })],
    });
    const priorResponse = transition === "entering" ? rated : gap;
    const previous = buildAlertSafetyV9SourceEnvelopeFromParts({
      cards: priorResponse.cards, safetyScoreIdentity: priorResponse.safetyScoreIdentity, publishedAt: priorResponse.updatedAt,
    });
    const current = transition === "entering" ? gap : rated;
    const state = buildDispatchSnapshotState(sourceData({
      safetyCache: cache(previous),
      safetySourceAssessment: await safetyAssessment(current),
    }), nowSec);
    expect(state.safetySnapshotNeedsSeed).toBe(false);
    expect(state.currentSafetySnapshot?.["usdc-circle"]?.ratingStatus).toBe(transition === "entering" ? "pipeline-gap" : "rated");
    expect(buildSafetyChanges(state.currentSafetySnapshot, state.safeSafetySnapshot, () => "USDC").changes).toEqual([]);
  });

  it("adopts current DEWS bands on a reseed so an existing condition never alerts afterwards", () => {
    const warning = { stablecoin_id: "usdc-circle", score: 60, band: "WARNING", signals_json: signalsJson, computed_at: completedDewsAt };
    const seeded = buildDispatchSnapshotState(sourceData({
      dewsRows: [warning],
      dewsCache: null,
      dewsAlertableCache: null,
    }), nowSec);
    expect(seeded.mustSeedSnapshots).toBe(true);
    expect(seeded.currentSnapshots).toMatchObject({
      dews: { "usdc-circle": "WARNING" },
      dewsAlertable: { "usdc-circle": "WARNING" },
      dewsCandidates: {},
    });
    const next = buildDispatchSnapshotState(sourceData({
      dewsRows: [{ ...warning, computed_at: completedDewsAt + 1800 }],
      dewsCache: cache(seeded.currentSnapshots.dews),
      dewsAlertableCache: cache(seeded.currentSnapshots.dewsAlertable),
      dewsCandidatesCache: cache(seeded.currentSnapshots.dewsCandidates),
    }), nowSec + 1800);
    expect(planDewsAlerts([{ ...warning, computed_at: completedDewsAt + 1800 }],
      next.safeDewsAlertable, next.safeDewsSnapshot, next.safeDewsCandidates, (id) => id, nowSec + 1800).changes).toEqual([]);
  });

  it("stays silent on the first run after deploy, before the DEWS candidate key exists", () => {
    // Production state before PR B: raw observed and alertable snapshots, no candidate key.
    const rows = [
      { stablecoin_id: "usdc-circle", score: 60, band: "WARNING", signals_json: signalsJson, computed_at: completedDewsAt },
      { stablecoin_id: "usdt-tether", score: 80, band: "DANGER", signals_json: signalsJson, computed_at: completedDewsAt },
      { stablecoin_id: "dai-makerdao", score: 40, band: "ALERT", signals_json: signalsJson, computed_at: completedDewsAt },
    ];
    const state = buildDispatchSnapshotState(sourceData({
      dewsRows: rows,
      dewsCache: cache({ "usdc-circle": "WARNING", "usdt-tether": "WARNING", "dai-makerdao": "WATCH" }),
      dewsAlertableCache: cache({ "usdc-circle": "WARNING", "usdt-tether": "WARNING", "dai-makerdao": "DANGER" }),
    }), nowSec);
    expect(state.mustSeedSnapshots).toBe(false);
    expect(state.safeDewsCandidates).toEqual({});
    const plan = planDewsAlerts(rows, state.safeDewsAlertable, state.safeDewsSnapshot, state.safeDewsCandidates, (id) => id, nowSec);
    expect(plan.changes).toEqual([]);
    expect(state.currentSnapshots.dewsCandidates).toEqual(plan.nextCandidates);
  });

  it("keeps DEWS baselines and does not block depeg when the DEWS read is unavailable", () => {
    const staleAt = nowSec - 2 * 24 * 3600;
    const state = buildDispatchSnapshotState(sourceData({
      dewsRows: [],
      dewsCache: cache({ "usdc-circle": "WARNING" }, staleAt),
      dewsAlertableCache: cache({ "usdc-circle": "WARNING" }, staleAt),
      dewsCandidatesCache: cache({ "usdc-circle": { computedAt: 1, computations: 1, fromBand: "ALERT" } }, staleAt),
    }), nowSec);
    expect(state.mustSeedSnapshots).toBe(false);
    expect(state.currentSnapshots).toMatchObject({
      dewsUnavailable: true,
      dews: { "usdc-circle": "WARNING" },
      dewsAlertable: { "usdc-circle": "WARNING" },
      dewsCandidates: { "usdc-circle": { computedAt: 1, computations: 1, fromBand: "ALERT" } },
    });
  });

  it.each([
    ["continuity loss (comparable identity)", false, "B"],
    ["a methodology identity change", true, "D"],
  ] as const)("reseeds the safety baseline across %s", async (_label, changeIdentity, expectedGrade) => {
    const response = makeWorkerReportCardsV9Response({
      updatedAt: nowSec - 60, asOfSec: nowSec - 120,
      cards: [makeWorkerV9Card({ grade: "D", score: 44 })],
    });
    const previous = JSON.parse(safetyBaseline(response, "B", 72, {
      pendingKind: "severe-downgrade", pendingSinceSec: nowSec - 3600, lastAlertedAtSec: nowSec - 2 * 24 * 3600,
    }).value);
    if (changeIdentity) previous.safetyScoreIdentity = { ...previous.safetyScoreIdentity, methodologyVersion: "10.25" };
    // Older than two dispatch intervals: continuity is lost either way.
    const state = buildDispatchSnapshotState(sourceData({
      safetyCache: cache(previous, nowSec - 3600),
      safetySourceAssessment: await safetyAssessment(response),
    }), nowSec);
    expect(state.safetySnapshotNeedsSeed).toBe(true);
    const row = state.currentSnapshots.safety?.snapshot["usdc-circle"];
    expect(row).toMatchObject({ grade: expectedGrade, lastAlertedAtSec: nowSec - 2 * 24 * 3600 });
    expect(row?.pendingKind).toBe(changeIdentity ? undefined : "severe-downgrade");
  });

  it("preserves a pending recovery when stale snapshots are reseeded", () => {
    const pending = { stablecoinId: "usdc-circle", eventId: 7, recoveryPending: true };
    const state = buildDispatchSnapshotState(sourceData({
      depegCache: cache({ "usdc-circle": pending }, nowSec - 2 * 24 * 3600),
    }), nowSec);
    expect(state.mustSeedSnapshots).toBe(true);
    expect(state.currentSnapshots.depeg).toEqual({ "usdc-circle": pending });
    const staleAt = nowSec - 2 * 24 * 3600;
    const separateRetry = { depegCache: cache({}, staleAt), depegRecoveriesCache: cache({ "usdc-circle": pending }, staleAt) };
    expect(buildDispatchSnapshotState(sourceData(separateRetry), nowSec).currentSnapshots.depeg)
      .toEqual({ "usdc-circle": pending });
    expect(buildDispatchSnapshotState(sourceData({ ...separateRetry, depegCache: cache({}) }), nowSec).safeDepegSnapshot)
      .toEqual({});
    const replacement = { event_id: 8, stablecoin_id: "usdc-circle", symbol: "USDC", direction: "below" as const,
      peak_deviation_bps: 190, start_price: 0.981, peak_price: 0.981, peg_reference: 1, started_at: nowSec - 120 };
    expect(buildDispatchSnapshotState(sourceData({ ...separateRetry, activeDepegRows: [replacement] }), nowSec)
      .currentSnapshots.depeg["usdc-circle"]).toMatchObject({ eventId: 8 });
  });

  it("defers a due safety alert and a new depeg through a seed run that sends nothing", async () => {
    const response = makeWorkerReportCardsV9Response({
      updatedAt: nowSec - 60, asOfSec: nowSec - 120,
      cards: [makeWorkerV9Card({ grade: "D", score: 44 })],
    });
    const due = { pendingKind: "severe-downgrade", pendingSinceSec: nowSec - TELEGRAM_ALERT_POLICY.safety.dwellSec };
    const staleAt = nowSec - 2 * 24 * 3600;
    const depegRow = {
      event_id: 7, stablecoin_id: "usdc-circle", symbol: "USDC", direction: "below" as const,
      peak_deviation_bps: 150, start_price: 0.985, peak_price: 0.985, peg_reference: 1, started_at: nowSec - 120,
    };
    const state = buildDispatchSnapshotState(sourceData({
      // A DEWS cache older than 24 h forces a global seed run.
      dewsRows: [{ stablecoin_id: "usdc-circle", score: 10, band: "CALM", signals_json: signalsJson, computed_at: completedDewsAt }],
      dewsCache: cache({}, staleAt),
      dewsAlertableCache: cache({}, staleAt),
      activeDepegRows: [depegRow],
      safetySourceAssessment: await safetyAssessment(response),
      safetyCache: safetyBaseline(response, "B", 72, due),
    }), nowSec);
    expect(state.mustSeedSnapshots).toBe(true);
    expect(state.safetySnapshotNeedsSeed).toBe(false);
    expect(state.currentSnapshots.safety?.snapshot["usdc-circle"]).toMatchObject({ grade: "B", ...due });
    expect(state.currentSnapshots.safety?.snapshot["usdc-circle"]?.lastAlertedAtSec).toBeUndefined();
    expect(state.currentSnapshots.depeg).toEqual({});

    // The next normal run still sees both changes.
    const next = buildDispatchSnapshotState(sourceData({
      dewsRows: [{ stablecoin_id: "usdc-circle", score: 10, band: "CALM", signals_json: signalsJson, computed_at: completedDewsAt }],
      dewsCache: cache(state.currentSnapshots.dews),
      dewsAlertableCache: cache(state.currentSnapshots.dewsAlertable),
      activeDepegRows: [depegRow],
      depegCache: cache(state.currentSnapshots.depeg),
      safetySourceAssessment: await safetyAssessment(response),
      safetyCache: cache(state.currentSnapshots.safety),
    }), nowSec + 300);
    expect(next.mustSeedSnapshots).toBe(false);
    expect(buildSafetyChanges(next.currentSafetySnapshot, next.safeSafetySnapshot, () => "USDC", nowSec + 300).changes).toHaveLength(1);
    expect(next.safeDepegSnapshot).toEqual({});
  });

  it("compares consecutive canonical V9 publications", async () => {
    const response = makeWorkerReportCardsV9Response({
      updatedAt: nowSec - 60,
      asOfSec: nowSec - 120,
      cards: [makeWorkerV9Card({ grade: "D", score: 44 })],
    });
    const state = buildDispatchSnapshotState(
      sourceData({
        safetySourceAssessment: await safetyAssessment(response),
        safetyCache: safetyBaseline(response, "A+", 91, {
          pendingKind: "severe-downgrade",
          pendingSinceSec: nowSec - TELEGRAM_ALERT_POLICY.safety.dwellSec,
        }),
      }),
      nowSec,
    );

    expect(state.safetySnapshotNeedsSeed).toBe(false);
    expect(state.currentSafetySnapshot?.["usdc-circle"]).toMatchObject({
      grade: "D",
      score: 44,
    });
    expect(
      buildSafetyChanges(
        state.currentSafetySnapshot,
        state.safeSafetySnapshot,
        () => "USDC",
      ).changes,
    ).toHaveLength(1);
  });

  it("marks affected rows from matching partial-publication metadata", async () => {
    const response = makeWorkerReportCardsV9Response({
      updatedAt: nowSec - 60,
      asOfSec: nowSec - 120,
      cards: [makeWorkerV9Card({ grade: "NR", score: null })],
    });
    const state = buildDispatchSnapshotState(
      sourceData({
        safetySourceAssessment: await safetyAssessment(response),
        publicationAttempt: {
          schemaVersion: 1,
          attemptedAtSec: response.updatedAt,
          outcome: "published-partial",
          publicationGenerationId:
            response.safetyScoreIdentity.publicationGenerationId,
          quarantines: [
            {
              assetId: "usdc-circle",
              code: "fact-build-failed",
              message: "fixture quarantine",
            },
          ],
          affectedAssetIds: ["usdc-circle"],
        },
      }),
      nowSec,
    );

    expect(
      state.currentSafetySnapshot?.["usdc-circle"],
    ).toMatchObject({
      grade: "NR",
      operationallyAffected: true,
    });
  });
});

describe("shouldRecordTelegramDispatchFailure", () => {
  it.each([
    [new Error("snapshot write failed"), false],
    [new TelegramSendOriginatedError("send threw"), true],
  ])("attributes only transport-originated errors (%s)", (error, recorded) => {
    expect(shouldRecordTelegramDispatchFailure(error, undefined, true)).toBe(recorded);
  });
});

describe("capacity projections", () => {
  const observed = {
    ...emptyPendingCapacitySnapshot(),
    total: 7,
    active: 5,
    due: 3,
    deferred: 1,
    expired: 2,
    nearTtl: 1,
    oldestPendingAgeSec: 90,
    oldestDuePendingAgeSec: 60,
    estimatedDrainTimeSec: 600,
    drainBudgetPerRun: 900,
  };

  it("publishes the flattened fields on the built result", () => {
    const result = buildDispatchResult({
      snapshotSeeded: false,
      sourcesLoaded: true,
      capacity: { before: emptyPendingCapacitySnapshot(), after: observed },
    });

    expect(result).toMatchObject({
      suppressedSafetyChangesAtSeed: 0,
      eventsDetected: { dews: 0, freeze: 0 },
      pendingTotal: 5,
      pendingDue: 3,
      pendingDeferredCount: 1,
      pendingExpiredCount: 2,
      pendingNearTtlCount: 1,
      oldestPendingAgeSec: 90,
      oldestDuePendingAgeSec: 60,
      estimatedDrainTimeSec: 600,
      pendingDrainBudgetPerRun: 900,
      pendingCapacityBefore: emptyPendingCapacitySnapshot(),
      pendingCapacityAfter: observed,
    });
  });

  it("defaults an unread queue to the zeroed snapshot", () => {
    const result = buildDispatchResult({ snapshotSeeded: true });

    expect(result.pendingCapacityBefore).toBeNull();
    expect(result.pendingCapacityAfter).toEqual(emptyPendingCapacitySnapshot());
    expect(result.pendingTotal).toBe(0);
    expect(result).toMatchObject({ chatsWithActiveSnooze: null, suppressedSafetyChangesAtSeed: null,
      safetyAlertSourceState: null, reserveAlertSourceState: null, reserveSourceUnavailable: true,
      safetyAlertsSuppressed: true, reserveAlertsSuppressed: true });
    expect(result.eventsDetected).toEqual({ dews: null, depeg: null, depegTriggered: null,
      depegResolved: null, depegWorsening: null, safety: null, launch: null, reserve: null,
      suppressedMethodologyChanges: null, freeze: 0 });
  });

  it("publishes real pending work without synthetic fresh-send or family metrics", () => {
    const result = buildDispatchResult({
      snapshotSeeded: false,
      capacity: { before: observed, after: observed },
      overrides: { messagesSent: 3, pendingAttempted: 4, pendingDrained: 3 },
    });
    expect(result).toMatchObject({ messagesSent: 3, pendingAttempted: 4, pendingDrained: 3, pendingTotal: 5 });
    for (const key of [
      "perAlertType", "perAlertTypeTargets", "freshAttempted", "freshSent", "freshRetryQueued",
      "freshPermanentFailures", "freshDeferredPerChat", "freshCandidateChats", "freshCandidateCount", "freshOverflow",
    ]) expect(result).not.toHaveProperty(key);
  });
});

describe("Telegram delivery lifecycle capacity SQL", () => {
  it("separates claimable, deferred, sending, execution-unknown, cleanup, and expired work in telegram_deliveries", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    const now = 2_000_000;
    try {
      const insertDelivery = sqlite.prepare(
        `INSERT INTO telegram_deliveries
           (job_id, kind, chat_id, body_hash, state, next_attempt_at, expires_at, created_at, sending_at, done_at)
         VALUES ('alert:cap', 'alert', ?, 'h', ?, ?, ?, ?, ?, ?)`,
      );
      insertDelivery.run("due", "pending", now - 300, now + 3_600, now - 300, null, null);
      insertDelivery.run("deferred", "retry", now + 600, now + 3_600, now - 200, null, null);
      insertDelivery.run("expired", "pending", now - 4_000, now - 1, now - 4_000, null, null);
      insertDelivery.run("sending-recent", "sending", now - 120, now + 3_600, now - 120, now - 60, null);
      insertDelivery.run("sending-aged", "sending", now - 1_500, now + 3_600, now - 1_500, now - 1_200, null);
      insertDelivery.run("sent-cleanup", "sent", now - 100, now + 3_600, now - 100, now - 90, now - 90);
      insertDelivery.run("unknown", "unknown", now - 180, now + 3_600, now - 180, now - 120, now - 120);

      const result = await readTelegramPendingCapacity(db, now);

      expect(result.status).toBe("available");
      if (result.status !== "available") throw new Error("capacity unexpectedly unavailable");
      expect(result.value).toMatchObject({
        total: 3,
        active: 2,
        due: 1,
        deferred: 1,
        expired: 1,
        sending: 1,
        pendingExecutionUnknown: 2,
        freshExecutionUnknown: 0,
        executionUnknown: 2,
        sentCleanup: 1,
        oldestExecutionUnknownAgeSec: 1_200,
        executionUnknownLowerBound: false,
        oldestDuePendingAgeSec: 300,
      });
    } finally {
      sqlite.close();
    }
  });
});

function emptyAlerts(overrides: Partial<ConsolidatedAlerts> = {}): ConsolidatedAlerts {
  return {
    dews: [],
    depegTriggered: [],
    depegResolved: [],
    depegWorsening: [],
    safety: [],
    reserve: [],
    ...overrides,
  };
}

const DEWS_WARNING: DewsChange = {
  stablecoinId: "usdc-circle",
  symbol: "USDC",
  oldBand: "WATCH",
  newBand: "WARNING",
  score: 42,
  topSignals: [{ name: "Supply", value: 74 }],
};

const DEPEG_TRIGGERED: DepegAlertPayload = {
  stablecoinId: "usdc-circle",
  symbol: "USDC",
  direction: "below",
  deviationBps: 250,
  price: 0.975,
  pegReference: 1,
};

const SAFETY_DOWNGRADE: SafetyChange = {
  stablecoinId: "usdc-circle",
  symbol: "USDC",
  oldGrade: "B+",
  newGrade: "C",
  oldScore: 78,
  newScore: 66,
};


function alertsEntry(overrides: Partial<AlertsByChatEntry>): AlertsByChatEntry {
  return {
    lastActiveAt: 1_800_000_000,
    alerts: emptyAlerts(),
    quietHoursEnabled: false,
    quietHoursStartUtc: null,
    quietHoursEndUtc: null,
    timezone: null,
    ...overrides,
  };
}

function routedAlert(
  chatId: string,
  chunks: string[],
  overrides: Partial<RoutedSubscriberAlert> = {},
): RoutedSubscriberAlert {
  return {
    chatId,
    lastActiveAt: 1_800_000_000,
    alerts: emptyAlerts({ safety: [SAFETY_DOWNGRADE] }),
    canonicalHtml: "<b>Safety Grade Change</b>",
    chunks,
    disableNotification: false,
    alertType: "safety",
    alertTypes: ["safety"],
    ...overrides,
  };
}

describe("dispatch telegram routing helpers", () => {

  it("fails closed when a planned alert has no alert types", () => {
    expect(() => strictestAlertTtlSec([])).toThrow("Telegram alert type list cannot be empty");
  });

  it("lets a per-coin row suppress the same chat's global fallback", () => {
    const alertsByChat = new Map<string, AlertsByChatEntry>();
    const specificRows = new Map([
      [
        "usdc-circle",
        [
          subscriber({
            chat_id: "same-chat",
            last_active_at: 100,
            dews_min_band: "DANGER",
          }),
        ],
      ],
    ]);
    const globalRows = [
      subscriber({
        chat_id: "same-chat",
        last_active_at: 200,
        dews_min_band: "WARNING",
        isGlobal: true,
      }),
      subscriber({
        chat_id: "global-only",
        last_active_at: 300,
        dews_min_band: "WARNING",
        isGlobal: true,
      }),
    ];

    routeAlertEvents(
      [DEWS_WARNING],
      specificRows,
      globalRows,
      alertsByChat,
      (alerts) => alerts.dews,
      (sub) => sub.dews_min_band === "WARNING",
    );

    expect([...alertsByChat.keys()]).toEqual(["global-only"]);
    expect(alertsByChat.get("global-only")?.alerts.dews).toEqual([DEWS_WARNING]);
  });

  it("records the union of follow sources per chat for the Via footer", () => {
    const alertsByChat = new Map<string, AlertsByChatEntry>();
    const preset = (presetIds: string[]) =>
      subscriber({ chat_id: "mixed", isGlobal: false, hasLocalOverride: false, presetIds });
    routeAlertEvents([DEWS_WARNING], new Map([["usdc-circle", [preset(["usd-top25"])]]]), [], alertsByChat, (alerts) => alerts.dews);
    routeAlertEvents(
      [{ ...DEWS_WARNING, stablecoinId: "dai-makerdao", symbol: "DAI" }],
      new Map([["dai-makerdao", [preset(["usd-top10"]), subscriber({ chat_id: "direct" })]]]),
      [subscriber({ chat_id: "global", isGlobal: true })],
      alertsByChat,
      (alerts) => alerts.dews,
    );

    expect(alertsByChat.get("mixed")?.via).toEqual({ presetIds: ["usd-top10", "usd-top25"], watchlist: false, allStablecoins: false });
    expect(alertsByChat.get("direct")?.via).toEqual({ presetIds: [], watchlist: true, allStablecoins: false });
    expect(alertsByChat.get("global")?.via).toEqual({ presetIds: [], watchlist: false, allStablecoins: true });
  });

  it("applies per-coin off rows to preset/specific and global fan-out", () => {
    const alertsByChat = new Map<string, AlertsByChatEntry>();
    const specificRows = new Map([
      ["usdc-circle", [subscriber({ chat_id: "preset-chat" }), subscriber({ chat_id: "specific-on" })]],
    ]);
    const globalRows = [
      subscriber({ chat_id: "global-chat", isGlobal: true }),
      subscriber({ chat_id: "global-on", isGlobal: true }),
    ];

    routeAlertEvents(
      [DEWS_WARNING],
      specificRows,
      globalRows,
      alertsByChat,
      (alerts) => alerts.dews,
      undefined,
      undefined,
      new Map([["usdc-circle", new Set(["preset-chat", "global-chat"])]]),
    );

    expect([...alertsByChat.keys()]).toEqual(["specific-on", "global-on"]);
  });

  it("formats the selected newest-first plan with dominant alert type and notification flags", () => {
    const planned = planSubscriberQueue(
      new Map([
        [
          "older",
          alertsEntry({
            lastActiveAt: 100,
            alerts: emptyAlerts({ safety: [SAFETY_DOWNGRADE] }),
            quietHoursEnabled: false,
          }),
        ],
        [
          "newer",
          alertsEntry({
            lastActiveAt: 200,
            alerts: emptyAlerts({
              dews: [DEWS_WARNING],
              depegTriggered: [DEPEG_TRIGGERED],
            }),
            quietHoursEnabled: true,
          }),
        ],
      ]),
    );
    const queue = formatPlannedSubscribers(planned, (entry) => entry.quietHoursEnabled);
    expect(queue.map((entry) => entry.chatId)).toEqual(["newer", "older"]);
    expect(queue[0].alertType).toBe("depeg");
    expect(queue[0].alertTypes).toEqual(["depeg", "dews"]);
    expect(expandSubscriberChunks([queue[0]])[0]).not.toHaveProperty("alertType");
    expect(queue[0].disableNotification).toBe(true);
    expect(queue[0].canonicalHtml).toMatch(/^▼ <b>USDC<\/b> lost its peg/);
    expect(queue[0].chunks.length).toBeGreaterThan(0);
    expect(queue[1].alertType).toBe("safety");
    expect(queue[1].disableNotification).toBe(false);
  });

  it("counts reserve alerts in the cheap pre-format chunk estimate", () => {
    const reserveAlerts = Array.from({ length: 17 }, (_, index) => ({
      stablecoinId: `reserve-${index}`,
      symbol: `R${index}`,
      name: `Reserve ${index}`,
    })) as NonNullable<ConsolidatedAlerts["reserve"]>;
    const planned = planSubscriberQueue(
      new Map([
        [
          "older-dews",
          alertsEntry({
            lastActiveAt: 100,
            alerts: emptyAlerts({ dews: [DEWS_WARNING] }),
          }),
        ],
        [
          "newer-reserve",
          alertsEntry({
            lastActiveAt: 200,
            alerts: emptyAlerts({ reserve: reserveAlerts }),
          }),
        ],
      ]),
    );

    expect(planned.map((entry) => [entry.chatId, entry.estimatedChunks])).toEqual([
      ["newer-reserve", 2],
      ["older-dews", 1],
    ]);
  });

  it("expands chunks with private-chat Mini App markup and skips blocked chats", () => {
    const privateChat = routedAlert("123", ["first", "second"]);
    const groupChat = routedAlert("-100123", ["group"]);
    const blockedChat = routedAlert("456", ["blocked"]);

    const messages = expandSubscriberChunks([privateChat, groupChat, blockedChat], new Set(["456"]));

    expect(messages.map((message) => [message.chatId, message.chunkIndex])).toEqual([
      ["123", 0],
      ["123", 1],
      ["-100123", 0],
    ]);

    const privateFirst = messages[0];
    const privateSecond = messages[1];
    const groupFirst = messages[2];
    expect(JSON.stringify(privateFirst.replyMarkup)).toContain("web_app");
    expect(JSON.stringify(privateSecond.replyMarkup)).not.toContain("web_app");
    expect(JSON.stringify(groupFirst.replyMarkup)).not.toContain("web_app");
    expect(privateFirst.linkPreviewOptions).toMatchObject({
      is_disabled: false,
      url: "https://pharos.watch/stablecoin/usdc-circle",
    });
    expect(privateSecond.linkPreviewOptions).toBeUndefined();
  });
});

describe("Fewer button target value", () => {
  it("carries the next quieter value from the row that routed the event", () => {
    const alertsByChat = new Map<string, AlertsByChatEntry>();
    routeAlertEvents(
      [DEPEG_TRIGGERED],
      new Map([["usdc-circle", [subscriber({ chat_id: "1", depeg_worsening_bps_step: 100 })]]]),
      [subscriber({ chat_id: "2", depeg_worsening_bps_step: 500, isGlobal: true })],
      alertsByChat,
      (alerts) => alerts.depegTriggered,
      () => true,
      undefined,
      undefined,
      "depeg",
    );
    const routed = formatPlannedSubscribers(planSubscriberQueue(alertsByChat), () => false);
    const fewerByChat = Object.fromEntries(expandSubscriberChunks(routed).map((message) => [
      message.chatId,
      JSON.stringify(message.replyMarkup).match(/fewer:[^"]+/)?.[0] ?? null,
    ]));
    // Chat 1 steps 100 -> 250; chat 2 is already at 500 so no permanent-Off button is emitted.
    expect(fewerByChat).toEqual({ "1": "fewer:usdc-circle:ds:250", "2": null });
  });
});

const NOW_SEC = 1_800_000_000;

const FANOUT_DEWS_WARNING: DewsChange = {
  stablecoinId: "usdc-circle",
  symbol: "USDC",
  oldBand: "WATCH",
  newBand: "WARNING",
  score: 42,
  topSignals: [{ name: "Supply", value: 74 }],
};

function emptyExplicitlyOffMaps(): FanoutSubscriptionInputs["perCoinExplicitlyOffMaps"] {
  return {
    dews: new Map(),
    depeg: new Map(),
    safety: new Map(),
    reserve: new Map(),
  };
}

function fanoutInputs(overrides: Partial<FanoutSubscriptionInputs> = {}): FanoutSubscriptionInputs {
  return {
    direct: { dews: new Map(), depeg: new Map(), safety: new Map(), reserve: new Map() },
    preset: {
      dews: { kind: "ok", rows: new Map() },
      depeg: { kind: "ok", rows: new Map() },
      safety: { kind: "ok", rows: new Map() },
    },
    global: { dews: [], depeg: [], safety: [], reserve: [] },
    perCoinSnoozeMap: new Map(),
    perCoinExplicitlyOffMaps: emptyExplicitlyOffMaps(),
    ...overrides,
  };
}

function fanoutEvents(overrides: Partial<TelegramFanoutPlanEvents> = {}): TelegramFanoutPlanEvents {
  return {
    dewsChanges: [],
    depegTriggered: [],
    depegResolved: [],
    depegWorsening: [],
    safetyChanges: [],
    reservePromoted: [],
    ...overrides,
  };
}

describe("dispatch telegram fanout planning", () => {
  it("assembles distinct subscriber families and omits inactive families", async () => {
    const direct = vi.fn(async (_db: D1Database, ids: string[], type: string) =>
      new Map(ids.map((id) => [id, [subscriber({ chat_id: `direct-${type}` })]])));
    const preset = vi.fn(async (_db: D1Database, ids: string[], type: string) => ({
      kind: "ok" as const,
      rows: new Map(ids.map((id) => [id, [subscriber({ chat_id: `preset-${type}` })]])),
    }));
    const global = vi.fn(async (_db: D1Database, type: string) =>
      [subscriber({ chat_id: `global-${type}`, isGlobal: true })]);
    const snooze = vi.fn(async () => new Map([["dews-coin", new Set(["snoozed"])]]));
    const explicitlyOff = vi.fn(async (_db: D1Database, ids: readonly string[], type: string) =>
      new Map(ids.map((id) => [id, new Set([`off-${type}`])])));

    const inputs = await loadFanoutSubscriptionInputs(
      {} as D1Database,
      {
        dewsIds: ["dews-coin"],
        depegIds: ["depeg-coin"],
        safetyIds: ["safety-coin"],
        reserveIds: [],
      },
      {
        loadSubscriberRowsBatch: direct,
        loadPresetSubscribers: preset,
        loadGlobalSubscriberRows: global,
        loadPerCoinSnoozeMap: snooze,
        loadPerCoinExplicitlyOffMap: explicitlyOff,
      },
      NOW_SEC,
    );

    for (const family of ["dews", "depeg", "safety"] as const) {
      expect(inputs.direct[family].get(`${family}-coin`)?.map((row) => row.chat_id))
        .toEqual([`direct-${family}`]);
      expect(inputs.global[family].map((row) => row.chat_id)).toEqual([`global-${family}`]);
      expect(inputs.perCoinExplicitlyOffMaps[family].get(`${family}-coin`)).toEqual(new Set([`off-${family}`]));
    }
    for (const family of ["dews", "depeg", "safety"] as const) {
      expect(inputs.preset[family]).toEqual({
        kind: "ok",
        rows: new Map([[`${family}-coin`, [subscriber({ chat_id: `preset-${family}` })]]]),
      });
    }
    expect(inputs.direct.reserve).toEqual(new Map());
    expect(inputs.global.reserve).toEqual([]);
    expect(inputs.perCoinExplicitlyOffMaps.reserve).toEqual(new Map());
    expect(inputs.perCoinSnoozeMap).toEqual(new Map([["dews-coin", new Set(["snoozed"])]]));
    const routing = buildTelegramAlertsByChat({
      events: fanoutEvents({ dewsChanges: [{ ...FANOUT_DEWS_WARNING, stablecoinId: "dews-coin" }] }),
      inputs,
    });
    expect([...routing.alertsByChat.keys()].sort()).toEqual(["direct-dews", "global-dews", "preset-dews"]);
  });

  it("does not treat failed preset queries as subscribers", () => {
    const inputs = fanoutInputs({
      preset: {
        dews: { kind: "query-failed", error: new Error("d1 unavailable") },
        depeg: {
          kind: "partial",
          rows: new Map(),
          queryFailures: 0,
          resolutionFailures: 1,
        },
        safety: { kind: "ok", rows: new Map() },
      },
    });
    const routing = buildTelegramAlertsByChat({
      events: fanoutEvents({ dewsChanges: [FANOUT_DEWS_WARNING] }),
      inputs,
    });
    expect(routing).toEqual({ alertsByChat: new Map() });
  });

  it("exposes capture eligibility from routing without building rendered messages", () => {
    const routing = buildTelegramAlertsByChat({
      events: fanoutEvents({ dewsChanges: [FANOUT_DEWS_WARNING] }),
      inputs: fanoutInputs({
        direct: {
          ...fanoutInputs().direct,
          dews: new Map([
            ["usdc-circle", [subscriber({ chat_id: "eligible" })]],
          ]),
        },
      }),
    });

    expect([...routing.alertsByChat.keys()]).toEqual(["eligible"]);
    expect(routing.alertsByChat.get("eligible")?.alerts.dews).toEqual([FANOUT_DEWS_WARNING]);
    expect("subscriberQueue" in routing).toBe(false);
  });
});

const subscriberFixtures = createLatestSchemaFixtureTracker();

describe("dispatch telegram subscriber loaders", () => {
  afterEach(() => subscriberFixtures.closeAll());

  it.each(TELEGRAM_ALERT_TYPES)("selects only %s direct, global, and explicit-off recipients", async (family) => {
    const { sqlite, db } = subscriberFixtures.open();
    for (const chatId of ["direct", "global", "off", "inactive"]) {
      insertTelegramSubscriber(sqlite, { chatId, global: { [family]: chatId === "global" } });
    }
    sqlite.prepare(`INSERT INTO telegram_subscriptions
      (chat_id, stablecoin_id, alert_${family}, alert_${family}_override)
      VALUES ('direct', 'coin', 1, 1), ('off', 'coin', 0, 1), ('inactive', 'coin', 0, 0)`).run();
    const direct = await loadSubscriberRowsBatch(db, ["coin"], family, 1_800_000_000);
    expect(direct.get("coin")?.map((row) => row.chat_id)).toEqual(["direct"]);
    expect((await loadGlobalSubscriberRows(db, family, 1_800_000_000)).map((row) => row.chat_id)).toEqual(["global"]);
    expect(await loadPerCoinExplicitlyOffMap(db, ["coin"], family)).toEqual(new Map([["coin", new Set(["off"])]]));
  });

  it.each(["depeg"] as const)("executes %s explicit-off eligibility across coin and chat chunks", async (type) => {
    const { sqlite, db } = subscriberFixtures.open();
    const insert = sqlite.prepare(`INSERT INTO telegram_subscriptions
      (chat_id, stablecoin_id, alert_${type}, alert_${type}_override) VALUES (?, ?, ?, ?)`);
    const chats = Array.from({ length: 46 }, (_, index) => `chat-${index}`);
    for (const chatId of [...chats, "outside", "implicit", "enabled", "enabled-override"]) {
      insertTelegramSubscriber(sqlite, { chatId });
    }
    const coins = Array.from({ length: 101 }, (_, index) => `coin-${index}`);
    for (const coin of coins) {
      for (const chat of chats) insert.run(chat, coin, 0, 1);
    }
    insert.run("outside", coins[0], 0, 1);
    insert.run(chats[0], "other-coin", 0, 1);
    insert.run("implicit", coins[0], 0, 0);
    insert.run("enabled", coins[0], 1, 0);
    insert.run("enabled-override", coins[0], 1, 1);

    const result = await loadPerCoinExplicitlyOffMap(db, [...coins, coins[0]], type, {
      chatIds: [...chats, "implicit", "enabled", "enabled-override"],
    });
    expect(result).toEqual(new Map(coins.map((coin) => [coin, new Set(chats)])));
    expect(await loadPerCoinExplicitlyOffMap(db, [coins[0]], type))
      .toEqual(new Map([[coins[0], new Set([...chats, "outside"])]]));
    expect(await loadPerCoinExplicitlyOffMap(db, coins, type, { chatIds: [] })).toEqual(new Map());
    expect(await loadPerCoinExplicitlyOffMap(db, [], type)).toEqual(new Map());
  });
});
