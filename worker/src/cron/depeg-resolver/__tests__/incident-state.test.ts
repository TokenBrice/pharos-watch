import { describe, expect, it, vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { D1_MAX_BOUND_PARAMETERS } from "../../../lib/d1-primitives";
import { DDR_LOCK_ON_TIME_GRACE_SEC } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import { DDR_V2_EFFECTIVE_AT } from "@shared/lib/methodology-versions/windows.generated";
import {
  applyConfirmationTimes,
  computeLockTiming,
  ensureCanonicalIncidentsForEvents,
  loadPendingPromotionConfirmationTimes,
  recordSystemHealthDeferrals,
} from "../incident-state";
import { emptyLockMetadata } from "../../__tests__/depeg-public-projection.test-support";
import { toStructural } from "../utils";
import { makeEventRow, makeIncident, mockResolverD1 } from "./depeg-resolver.test-support";
import type { DdrResolverIncident } from "../../../lib/depeg-resolver-incident-store";
import type { DdrStoreOverrides } from "../storage-adapters";


describe("toStructural", () => {
  it("carries curated issuer evidence into DDR structural context", () => {
    const meta = {
      id: "fixture-usd",
      symbol: "FXD",
      name: "Fixture USD",
      flags: {
        pegCurrency: "USD",
        governance: "centralized",
      },
      mintAuthority: {
        mintPath: "issuer-direct-mint",
        authorityPosture: "concentrated-admin",
        mintIncidents: [
          { date: "2026-05-24", status: "active", summary: "Compromised minter minted unbacked supply." },
          { date: "2026-05-25", status: "resolved", resolvedAt: "2026-05-26", summary: "Follow-up reviewed mint incident." },
        ],
      },
      windDownAnnouncedAt: "2026-05-24",
    } as StablecoinMeta;

    expect(toStructural(meta, null)).toMatchObject({
      id: "fixture-usd",
      symbol: "FXD",
      mintPath: "issuer-direct-mint",
      authorityPosture: "concentrated-admin",
      mintIncidents: [
        { date: "2026-05-24", status: "active", resolvedAt: null },
        { date: "2026-05-25", status: "resolved", resolvedAt: "2026-05-26" },
      ],
      windDownAnnouncedAt: "2026-05-24",
    });
  });
});

describe("ensureCanonicalIncidentsForEvents", () => {
  it("excludes quarantined events instead of assigning fallback pseudo-incidents", async () => {
    const events = [makeEventRow({ id: 1 }), makeEventRow({ id: 2, stablecoin_id: "lusd-liquity", symbol: "LUSD" })];
    const ensureCanonicalIncidents: DdrStoreOverrides["ensureCanonicalIncidents"] =
      async (_db, inputs, options) => {
        // Event 2 needs an explicit repair migration; event 1 links cleanly.
        options.onRepairRequired?.(2, "overlaps nearby canonical incident; explicit repair required");
        const input = inputs.find((entry) => entry.eventId === 1)!;
        return [
          {
            incidentKey: "ddr2:test-incident-1",
            stablecoinId: input.stablecoinId,
            pegCurrency: input.pegCurrency,
            direction: input.direction,
            firstEventId: 1,
            currentEventId: 1,
            firstStartedAt: input.startedAt,
            currentStartedAt: input.startedAt,
            firstObservedPeakBucketBps: 200,
            incidentState: "active" as const,
            supersededByIncidentKey: null,
            sourceFingerprint: "fp",
            createdAt: input.startedAt,
            updatedAt: input.startedAt,
            eventId: 1,
            startedAt: input.startedAt,
            eligibleAt: input.startedAt,
            policyUniverseIncluded: true,
            rolloutActiveAtEnablement: false,
            confirmedAt: null,
            lockState: null,
          },
        ];
      };
    const stores = { ensureCanonicalIncidents } as DdrStoreOverrides;

    const { byEventId, quarantined } = await ensureCanonicalIncidentsForEvents(
      stores,
      {} as D1Database,
      events,
      { ddrRunId: "run-1", runAt: 1_750_000_100 },
    );

    expect(quarantined).toEqual([
      { eventId: 2, reason: "overlaps nearby canonical incident; explicit repair required" },
    ]);
    // Event 1 keeps its canonical incident; event 2 gets NO entry — not even a
    // fallback pseudo-incident — so downstream stages skip it for this run.
    expect(byEventId.get(1)?.incidentKey).toBe("ddr2:test-incident-1");
    expect(byEventId.has(2)).toBe(false);
  });

  it.each([
    { stablecoinId: "wrong-asset" },
    { pegCurrency: "EUR" },
    { direction: "above" as const },
    { currentEventId: 2 },
    { startedAt: 1_750_000_001 },
  ])("quarantines a genuine source identity mismatch and keeps other incidents: %j", async (mismatch) => {
    const healthy = makeIncident({ eventId: 3, currentEventId: 3, incidentKey: "ddr2:healthy" });
    const stores = {
      ensureCanonicalIncidents: vi.fn(async () => [makeIncident(mismatch), healthy]),
    } as unknown as DdrStoreOverrides;
    const result = await ensureCanonicalIncidentsForEvents(
      stores,
      {} as D1Database,
      [makeEventRow(), makeEventRow({ id: 3 })],
      { ddrRunId: "identity-check", runAt: 1_750_000_100 },
    );
    expect(result.quarantined).toEqual([
      { eventId: 1, reason: expect.stringContaining("canonical-event-identity-mismatch") },
    ]);
    expect(result.byEventId.has(1)).toBe(false);
    expect(result.byEventId.get(3)).toBe(healthy);
  });

  it.each(["BRL", "REAL"])("keeps BRZ #90801 eligible with canonical or legacy %s currency", async (pegCurrency) => {
    const incident = makeIncident({
      eventId: 90801,
      currentEventId: 90801,
      stablecoinId: "brz-transfero",
      pegCurrency,
      startedAt: 1791202581,
      incidentKey: "ddr2:3d5eaaedeac881a75c738939d446710f",
    });
    const stores = {
      ensureCanonicalIncidents: vi.fn(async () => [incident]),
    } as unknown as DdrStoreOverrides;
    const result = await ensureCanonicalIncidentsForEvents(
      stores,
      {} as D1Database,
      [makeEventRow({
        id: 90801,
        stablecoin_id: "brz-transfero",
        symbol: "BRZ",
        peg_type: "peggedREAL",
        started_at: 1791202581,
      })],
      { ddrRunId: "brz-production-state", runAt: 1791271718 },
    );
    expect(result.quarantined).toEqual([]);
    expect(result.byEventId.get(90801)).toBe(incident);
  });

  it("leaves an existing immutable public exposure outside the new-lock quarantine", async () => {
    const incident = makeIncident({
      pegCurrency: "EUR",
      lockState: { ...emptyLockMetadata, lastState: "frozen", eligibleAt: 1_750_000_000, deferralCount: 0, lastDeferralReason: null },
    });
    const stores = {
      ensureCanonicalIncidents: vi.fn(async () => [incident]),
    } as unknown as DdrStoreOverrides;
    const result = await ensureCanonicalIncidentsForEvents(
      stores,
      {} as D1Database,
      [makeEventRow()],
      { ddrRunId: "sealed-exposure", runAt: 1_750_000_100 },
    );
    expect(result.quarantined).toEqual([]);
    expect(result.byEventId.get(1)).toBe(incident);
  });

});

describe("loadPendingPromotionConfirmationTimes", () => {
  it("chunks the promoted-outcome read and joins every candidate across chunks", async () => {
    const events = Array.from({ length: 150 }, (_, index) => makeEventRow({
      id: 1_000 + index,
      stablecoin_id: `synthetic-${index}`,
      symbol: `SYN${index}`,
      pending_reason: "awaiting-confirmation",
    }));
    const db = mockResolverD1([
      {
        match: "FROM depeg_pending_outcomes",
        rows: events.map((event) => ({
          stablecoin_id: event.stablecoin_id,
          peg_type: event.peg_type,
          direction: event.direction,
          first_seen_at: event.started_at,
          outcome_at: event.started_at + 600,
        })),
      },
    ]);

    const { byEventId, error } = await loadPendingPromotionConfirmationTimes(db, events);

    expect(error).toBeNull();
    expect(byEventId.size).toBe(150);
    const statements = db.getHistory().filter((entry) => entry.sql.includes("FROM depeg_pending_outcomes"));
    expect(statements.length).toBeGreaterThan(1);
    for (const statement of statements) {
      expect(statement.binds.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
      expect(statement.binds.every((bind) => typeof bind === "string")).toBe(true);
    }
  });

  it("fails closed with an empty map when the promoted-outcome read errors", async () => {
    const events = [makeEventRow({ id: 7, pending_reason: "awaiting-confirmation" })];
    const db = mockResolverD1([{ match: "FROM depeg_pending_outcomes", rows: [], throwError: new Error("D1_ERROR: internal error") }]);

    const { byEventId, error } = await loadPendingPromotionConfirmationTimes(db, events);

    expect(byEventId.size).toBe(0);
    expect(error).toContain("D1_ERROR");
  });
});

describe("computeLockTiming", () => {
  it("labels a post-landmark lock beyond the cron grace window as late_freeze", () => {
    const incident = makeIncident({
      startedAt: DDR_V2_EFFECTIVE_AT + 3_600,
      eligibleAt: DDR_V2_EFFECTIVE_AT + 3_600,
      rolloutActiveAtEnablement: false,
    });

    expect(computeLockTiming(incident, incident.eligibleAt + DDR_LOCK_ON_TIME_GRACE_SEC)).toBe("on_time");
    expect(computeLockTiming(incident, incident.eligibleAt + DDR_LOCK_ON_TIME_GRACE_SEC + 1)).toBe("late_freeze");
  });
});

describe("applyConfirmationTimes", () => {

  it("reseats both alias keys to a single shared updated reference", () => {
    // The incident is aliased under eventId=1 and currentEventId=2.
    const incident = makeIncident({ eventId: 1, currentEventId: 2 });
    const incidentsByEventId = new Map<number, DdrResolverIncident>([
      [1, incident],
      [2, incident],
    ]);

    applyConfirmationTimes(incidentsByEventId, new Map([[1, 1_750_500_000]]));

    const underEventId = incidentsByEventId.get(1)!;
    const underCurrentEventId = incidentsByEventId.get(2)!;
    expect(underEventId.confirmedAt).toBe(1_750_500_000);
    // Order-independence: both keys must hold the SAME object reference, not
    // two separately-cloned objects that could drift.
    expect(underCurrentEventId).toBe(underEventId);
  });

  it("ignores confirmations for events with no loaded incident", () => {
    const incidentsByEventId = new Map<number, DdrResolverIncident>();
    applyConfirmationTimes(incidentsByEventId, new Map([[99, 1_750_500_000]]));
    expect(incidentsByEventId.size).toBe(0);
  });
});

describe("recordSystemHealthDeferrals", () => {

  it("skips incidents whose lock state is already sealed or in publication flow", async () => {
    const sealedStates = ["frozen", "no_call", "publication_retry_pending", "publication_failed", "published"] as const;
    const events = [
      makeEventRow({ id: 1 }),
      ...sealedStates.map((_, index) => makeEventRow({ id: 2 + index })),
      makeEventRow({ id: 10 }),
    ];
    const incidentsByEventId = new Map<number, DdrResolverIncident>([
      [1, makeIncident()],
      ...sealedStates.map((lastState, index): [number, DdrResolverIncident] => [
        2 + index,
        makeIncident({
          incidentKey: `ddr2:test-incident-${2 + index}`,
          eventId: 2 + index,
          currentEventId: 2 + index,
          lockState: { ...emptyLockMetadata, eligibleAt: 1_750_000_000, deferralCount: 0, lastDeferralReason: null, lastState },
        }),
      ]),
      [
        10,
        makeIncident({
          incidentKey: "ddr2:test-incident-10",
          eventId: 10,
          currentEventId: 10,
          lockState: { ...emptyLockMetadata, eligibleAt: 1_750_000_000, deferralCount: 1, lastDeferralReason: null, lastState: "lock_deferred" },
        }),
      ],
    ]);
    const recordLockDeferral = vi.fn(async () => undefined);
    const stores = { recordLockDeferral } as unknown as DdrStoreOverrides;

    const count = await recordSystemHealthDeferrals({
      stores,
      db: {} as D1Database,
      incidentsByEventId,
      activeRows: events,
      nowSec: 1_750_100_000,
      ddrRunId: "run-3",
      runAt: 1_750_100_000,
      reason: "stablecoins-cache-unsafe",
    });

    // Only the never-locked and lock_deferred incidents get a deferral write;
    // sealed/publication-flow incidents are immutable per the D1 lock-state trigger.
    expect(count).toBe(2);
    const deferredKeys = recordLockDeferral.mock.calls.map(
      (call) => (call as unknown as [unknown, { incidentKey: string }])[1].incidentKey,
    );
    expect(deferredKeys).toEqual(["ddr2:test-incident-1", "ddr2:test-incident-10"]);
  });
});
