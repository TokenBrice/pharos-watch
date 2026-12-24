import { queryRows, queryFirst } from "./p4-route-response.test-support";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, it, expect, vi } from "vitest";
import { createMockD1Preset, mockD1 as createMockD1 } from "@shared/test-utils/mock-d1";
import { makeApiRequest, stubCryptoForAuth } from "../../test-helpers/__shared/auth";
import { registerUnauthorizedEndpointContract } from "../../test-helpers/__shared/endpoint-contracts";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { type StatusHistoryResponse, StatusHistoryResponseSchema } from "@shared/types/status";
import { getStatusSectionMessage } from "../../lib/status/section-errors";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

stubCryptoForAuth();

const statusDependencies = [
  queryRows("FROM reserve_sync_state"),
  queryRows("FROM reserve_composition"),
  queryFirst("FROM worker_scheduled_checkpoints", null),
  queryRows("JOIN reserve_sync_state"),
  queryFirst("SELECT value, updated_at FROM cache WHERE key = ?", null),
];
const mockD1 = createMockD1Preset([
  queryFirst("FROM status_state", null),
  queryFirst("FROM status_probe_runs", null),
  queryFirst("FROM status_discrepancy_state", null),
  queryRows("FROM status_transitions"),
  ...statusDependencies,
]);

const { handleStatusHistoryRoute } = await import("../status-history");

function statusHistory(db: D1Database, query = "") {
  const request = makeApiRequest(`/api/status-history${query}`, { adminKey: "secret-key" });
  return handleStatusHistoryRoute({ db, trustedAdmin: true, request });
}

describe("handleStatusHistoryRoute", () => {
  registerUnauthorizedEndpointContract({
    name: "status history",
    invoke: () => handleStatusHistoryRoute({
      db: createMockD1(statusDependencies),
      trustedAdmin: false,
      request: makeApiRequest("/api/status-history"),
    }),
  });

  it("returns machine-readable history payload when authorized", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = mockD1([
      queryFirst("FROM status_state", {
        scope: "global",
        current_status: "healthy",
        raw_status: "healthy",
        last_evaluated_at: now - 10,
        last_changed_at: now - 100,
        consecutive_healthy: 3,
        consecutive_degraded: 0,
        consecutive_stale: 0,
        confidence: 0.99,
        causes_json: "[]",
      }),
      queryFirst("FROM status_probe_runs", {
        created_at: now - 20,
        status: "healthy",
        sample_count: 10,
        pass_count: 10,
        fail_count: 0,
        p95_latency_ms: 210,
      }),
      queryFirst("FROM status_discrepancy_state", { consecutive_divergent: 0 }),
      queryRows("FROM status_transitions", [{
        id: 1,
        scope: "global",
        previous_status: "degraded",
        next_status: "healthy",
        raw_status: "healthy",
        transition_type: "recover",
        reason: "raw-healthy-recovery-threshold",
        confidence: 0.95,
        causes_json: "[]",
        created_at: now - 100,
      }]),
    ]);

    const res = await statusHistory(db, "?limit=5");
    const body = await readJsonResponse<StatusHistoryResponse>(res, 200);

    expect(body.state?.currentStatus).toBe("healthy");
    expect(body.probe.status).toBe("healthy");
    expect(body.probe.sampleCount).toBe(10);
    expect(body.discrepancy.hasDivergence).toBe(false);
    expect(body.transitions[0]?.transitionType).toBe("recover");
    expect(body.hasMore).toBe(false);
    expect(body.reserveComposition).toMatchObject({
      deferredCoins: 0,
      runBudgetTruncated: false,
      inProgressCoins: 0,
    });
    expect(body.sectionErrors?.reserveComposition).toBeUndefined();
  });

  it("keeps reserve history unavailable when checkpoint evidence cannot be read", async () => {
    const db = mockD1([
      { match: "FROM worker_scheduled_checkpoints", rows: [], throwError: new Error("checkpoint unavailable") },
    ]);
    const res = await statusHistory(db);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const body = await readJsonResponse<StatusHistoryResponse>(res, 200);
    expect(body.reserveComposition).toBeNull();
    expect(body.sectionErrors!.reserveComposition).toEqual({
      code: "reserve_composition_query_failed",
      message: getStatusSectionMessage("reserveComposition"),
    });
    expect(body.transitions).toEqual([]);
    expect(body.hasMore).toBe(false);
    expect(body.probe).toBeDefined();
    expect(StatusHistoryResponseSchema.safeParse(body).success).toBe(true);
  });

  it("exposes unknown streak and an issue when discrepancy evidence cannot be read", async () => {
    const db = mockD1([
      { match: "FROM status_discrepancy_state", rows: [], throwError: new Error("discrepancy unavailable") },
    ]);
    const res = await statusHistory(db);
    const body = await readJsonResponse<StatusHistoryResponse>(res, 200);
    expect(body.discrepancy.consecutiveDivergent).toBeNull();
    expect(body.sectionErrors!.discrepancy.code).toBe("status_discrepancy_streak_failed");
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT INTO status_discrepancy_state"))).toBe(false);
  });

  it("does not publish a failed probe read as probe-missing with a zero delta", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = mockD1([
      queryFirst("FROM status_state", {
        scope: "global", current_status: "healthy", raw_status: "healthy",
        last_evaluated_at: now - 10, last_changed_at: now - 100,
        consecutive_healthy: 3, consecutive_degraded: 0, consecutive_stale: 0,
        confidence: 0.99, causes_json: "[]",
      }),
      // The probe authority is unreadable while the status authority reads fine.
      { match: "FROM status_probe_runs", rows: [], first: null, throwError: new Error("probe unavailable") },
      queryFirst("FROM status_discrepancy_state", { consecutive_divergent: 0 }),
    ]);
    const res = await statusHistory(db);
    const body = await readJsonResponse<StatusHistoryResponse>(res, 200);
    // The failed read is disclosed as a section error...
    expect(body.sectionErrors!.probe?.code).toBe("status_probe_read_failed");
    // ...so it must not become "the probe never ran" plus a numeric no-difference delta.
    expect(body.discrepancy.discrepancyReason).toBe("probe-unreadable");
    expect(body.discrepancy.severityDelta).toBeNull();
    expect(body.discrepancy.hasDivergence).toBe(false);
  });

  it.each([false, true])("keeps status comparison unavailable when authority is absent (read failure: %s)", async (failed) => {
    const now = Math.floor(Date.now() / 1000);
    const db = mockD1([
      { match: "FROM status_state", rows: [], first: null, ...(failed ? { throwError: new Error("state unavailable") } : {}) },
      queryFirst("FROM status_probe_runs", {
        created_at: now - 1, status: "healthy", sample_count: 1, pass_count: 1, fail_count: 0, p95_latency_ms: 1,
      }),
    ]);
    const res = await statusHistory(db);
    const body = await readJsonResponse<StatusHistoryResponse>(res, 200);
    expect(body.discrepancy).toMatchObject({
      discrepancyReason: failed ? "status-unreadable" : "status-missing", statusSeverity: null, severityDelta: null,
    });
    expect(body.sectionErrors!.state?.code).toBe(failed ? "status_state_snapshot_failed" : undefined);
  });

  it("returns one page plus truthful hasMore evidence", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO status_transitions
      (id, scope, next_status, raw_status, transition_type, reason, confidence, causes_json, created_at)
      VALUES (?, 'global', 'healthy', 'healthy', 'init', 'fixture', 1, '[]', ?)`);
    for (let id = 1; id <= 201; id++) insert.run(id, 1700000000 + id);
    const request = makeApiRequest("/api/status-history?limit=200", { adminKey: "secret-key" });
    const read = async () => StatusHistoryResponseSchema.parse(await readJsonResponse(
      await handleStatusHistoryRoute({ db, trustedAdmin: true, request }), 200,
    ));
    const body = await read();
    expect(body.transitions.map((row) => row.id)).toEqual(Array.from({ length: 200 }, (_, i) => 201 - i));
    expect(body.hasMore).toBe(true);
    sqlite.prepare("DELETE FROM status_transitions WHERE id = 1").run();
    expect((await read()).hasMore).toBe(false);
  });

  it("returns indeterminate completeness when the transition query fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = mockD1([
      { match: "FROM status_transitions", rows: [], throwError: new Error("history unavailable") },
    ]);

    const res = await statusHistory(db, "?limit=5");
    const body = (await readJsonResponse(res, 200)) as { transitions: unknown[]; hasMore: boolean | null };

    expect(body.transitions).toEqual([]);
    expect(body.hasMore).toBeNull();
    errorSpy.mockRestore();
  });

  it("filters transitions inclusively with parsed ISO and numeric timestamps", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO status_transitions
      (id, scope, next_status, raw_status, transition_type, reason, confidence, causes_json, created_at)
      VALUES (?, ?, 'healthy', 'healthy', 'init', 'fixture', 1, '[]', ?)`);
    for (const [id, scope, timestamp] of [
      [1, "global", 1735689599],
      [2, "global", 1735689600],
      [3, "global", 1735732800],
      [4, "global", 1735776000],
      [5, "global", 1735776001],
      [6, "other", 1735732800],
    ] as const) insert.run(id, scope, timestamp);
    const res = await statusHistory(db, "?from=2025-01-01T00:00:00Z&to=1735776000");
    const body = await readJsonResponse(res, 200) as { transitions: Array<{ id: number }>; hasMore: boolean };
    expect(body.transitions.map((row) => row.id)).toEqual([4, 3, 2]);
    expect(body.hasMore).toBe(false);
  });
});
