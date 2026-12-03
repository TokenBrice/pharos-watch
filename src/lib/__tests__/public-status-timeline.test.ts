import { describe, expect, it } from "vitest";
import type {
  PublicStatusComponent,
  PublicStatusTransition,
  HealthResponse,
} from "@shared/types/status/public-health";
import { PUBLIC_STATUS_COMPONENT_IDS } from "@shared/types/status";
import {
  buildComponentDayCells,
  foldLegacyIncidents,
  foldPublicIncidents,
  getHeadlineSince,
} from "@/lib/status/public-status-timeline";
import { buildPublicHealthStatusCauses, normalizeStatusIssues } from "@/lib/status/issue-evidence-model";
import { countPublicImpactOpenCircuits, getCircuitImpactStatus, isPublicImpactCircuitKey } from "@shared/lib/public-health";
import { CIRCUIT_SOURCE_REGISTRY } from "@shared/lib/circuit-sources";
import { makeActivePriceCoverage, makeHealthyHealthResponse, makeMissingActiveAsset } from "@/test-utils/status-fixtures";
import {
  getAcknowledgedPriceGapNotice,
  describePublicHeadline,
  getAgeBandState,
  getPublicDivergenceNotice,
  getPublicHealthWarningPresentation,
  getPublicMintBurnStatus,
} from "@/lib/status/public-status";
import type { StatusTransition } from "@shared/types/status/core";
import {
  DEFAULT_INCIDENT_HISTORY_QUERY,
  buildIncidentHistoryView,
  foldIncidentEpisodes,
} from "@/lib/incident-history-view-model";

const DAY = 86_400;
// 2026-10-13T12:00:00Z
const NOW = Date.parse("2026-10-13T12:00:00Z") / 1000;
const TODAY = Math.floor(NOW / DAY) * DAY;

function row(id: number, at: number, components: PublicStatusTransition["components"], extra: Partial<PublicStatusTransition> = {}): PublicStatusTransition {
  const operational = (components ?? []).length === 0;
  return {
    id, at, source: "public", from: "healthy", to: operational ? "healthy" : "degraded",
    transitionType: operational ? "recover" : "degrade", reason: "public-projection-changed", components, ...extra,
  };
}

function live(overrides: Partial<Record<string, PublicStatusComponent["state"]>> = {}) {
  return PUBLIC_STATUS_COMPONENT_IDS.map((id) => ({ id, state: overrides[id] ?? "operational" as const }));
}

describe("buildComponentDayCells", () => {
  it("does not invent Safety Score history before its first observation", () => {
    const cells = buildComponentDayCells({
      transitions: [
        row(1, TODAY - 3 * DAY, [], { transitionType: "init", from: null }),
        row(2, TODAY - DAY + 3600, []),
      ],
      liveComponents: live(),
      liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 3 * DAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [
        id, id === "safety-scores" ? TODAY - DAY + 3600 : TODAY - 3 * DAY,
      ])),
      nowSec: NOW,
      days: 4,
    });
    expect(cells["safety-scores"].map((cell) => cell.state)).toEqual(["no-data", "no-data", "operational", "operational"]);
    expect(cells["risk-signals"].map((cell) => cell.state)).toEqual(["operational", "operational", "operational", "operational"]);
  });

  it("shows no past history when a component has no admitted monitoring start", () => {
    const cells = buildComponentDayCells({
      transitions: [row(1, TODAY - DAY, [])], liveComponents: live(),
      liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 3 * DAY, componentHistoryStartedAt: {},
      nowSec: NOW, days: 2,
    });
    expect(cells["safety-scores"].map((cell) => cell.state)).toEqual(["no-data", "operational"]);
  });

  it("renders days before public history started as no data, never operational", () => {
    const cells = buildComponentDayCells({
      transitions: [row(1, TODAY - DAY + 3600, [], { transitionType: "init", from: null })],
      liveComponents: live(),
      liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - DAY + 3600,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY - DAY + 3600])),
      nowSec: NOW,
      days: 4,
    });
    expect(cells.yield.map((cell) => cell.state)).toEqual(["no-data", "no-data", "operational", "operational"]);
    expect(cells.yield.at(-1)!.date).toBe("2026-10-13");
  });

  it("marks a day with the worst state the component held and leaves others operational", () => {
    const cells = buildComponentDayCells({
      transitions: [
        row(3, TODAY - DAY + 7200, []),
        row(2, TODAY - DAY + 3600, [{ id: "yield", state: "degraded", reasons: ["cache-stale:yield-data"] }]),
      ],
      liveComponents: live(),
      liveObservedAt: NOW,
      boundary: { at: TODAY - 10 * DAY, components: [] },
      publicHistoryStartedAt: TODAY - 10 * DAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY - 10 * DAY])),
      nowSec: NOW,
      days: 3,
    });
    // Only the admitted persisted boundary proves the earlier operational stretch.
    expect(cells.yield.map((cell) => cell.state)).toEqual(["operational", "degraded", "operational"]);
    expect(cells["mint-burn"].map((cell) => cell.state)).toEqual(["operational", "operational", "operational"]);
  });

  it("does not invent the state before the oldest loaded row when it left a non-operational state", () => {
    const cells = buildComponentDayCells({
      transitions: [row(5, TODAY - DAY, [], { from: "degraded" })],
      liveComponents: live(),
      liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 40 * DAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY - 40 * DAY])),
      nowSec: NOW,
      days: 3,
    });
    expect(cells.charts.map((cell) => cell.state)).toEqual(["no-data", "operational", "operational"]);
  });

  it("leaves days before the oldest loaded row unknown when the page was truncated", () => {
    const cells = buildComponentDayCells({
      transitions: [
        row(3, TODAY - DAY + 7200, []),
        row(2, TODAY - DAY + 3600, [{ id: "yield", state: "degraded", reasons: ["cache:yield-data:stale"] }]),
      ],
      liveComponents: live(),
      liveObservedAt: NOW,
      boundary: { at: TODAY - 10 * DAY, components: [] },
      publicHistoryStartedAt: TODAY - 10 * DAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY - 10 * DAY])),
      nowSec: NOW,
      days: 3,
      truncated: true,
    });
    expect(cells.yield.map((cell) => cell.state)).toEqual(["no-data", "degraded", "operational"]);
  });

  it("overlays today with the live projection", () => {
    const cells = buildComponentDayCells({
      transitions: [],
      liveComponents: live({ "mint-burn": "delayed" }),
      liveObservedAt: NOW,
      publicHistoryStartedAt: null,
      nowSec: NOW,
      days: 2,
    });
    expect(cells["mint-burn"].map((cell) => cell.state)).toEqual(["no-data", "delayed"]);
    expect(cells.yield.map((cell) => cell.state)).toEqual(["no-data", "operational"]);
  });

  it("HISTORY_SMEAR: keeps an empty window operational, with today's unpersisted outage brief", () => {
    const cells = buildComponentDayCells({
      transitions: [], boundary: { at: TODAY - 40 * DAY, components: [] },
      liveComponents: live({ yield: "outage" }), liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 40 * DAY,
      componentHistoryStartedAt: { yield: TODAY - 40 * DAY },
      nowSec: NOW, days: 3,
    });
    expect(cells.yield.map(({ state, brief }) => brief ?? state)).toEqual(["operational", "operational", "outage"]);
    expect(cells.yield[2].state).toBe("operational");
  });

  it("retains a pre-window incident when live health recovers without a persisted transition", () => {
    const cells = buildComponentDayCells({
      transitions: [],
      boundary: { at: TODAY - 40 * DAY, components: [{ id: "charts", state: "outage", reasons: [] }] },
      liveComponents: live(), liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 50 * DAY,
      componentHistoryStartedAt: { charts: TODAY - 50 * DAY },
      nowSec: NOW, days: 3,
    });
    // Today's recovery cannot erase an outage observed earlier in the same day.
    expect(cells.charts.map(({ state }) => state)).toEqual(["outage", "outage", "outage"]);
  });

  it("leaves an empty window unknown without a persisted boundary, even after monitoring began", () => {
    const cells = buildComponentDayCells({
      transitions: [], liveComponents: live({ yield: "outage" }), liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 40 * DAY, componentHistoryStartedAt: { yield: TODAY - 40 * DAY },
      nowSec: NOW, days: 3,
    });
    expect(cells.yield.map(({ state }) => state)).toEqual(["no-data", "no-data", "outage"]);
  });

  it("does not infer operational component history from the oldest row's healthy headline level", () => {
    const cells = buildComponentDayCells({
      transitions: [row(1, TODAY - DAY, [{ id: "yield", state: "delayed", reasons: [] }])],
      liveComponents: live(), liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 40 * DAY, componentHistoryStartedAt: { yield: TODAY - 40 * DAY },
      nowSec: NOW, days: 3,
    });
    expect(cells.yield.map(({ state }) => state)).toEqual(["no-data", "delayed", "delayed"]);
  });

  it("uses a pre-window incident seed only until its in-window recovery", () => {
    const cells = buildComponentDayCells({
      transitions: [row(2, TODAY - DAY + 3600, [], { from: "stale" })],
      boundary: { at: TODAY - 40 * DAY, components: [{ id: "yield", state: "outage", reasons: [] }] },
      liveComponents: live(), liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 50 * DAY, componentHistoryStartedAt: { yield: TODAY - 50 * DAY },
      nowSec: NOW, days: 3,
    });
    expect(cells.yield.map(({ state }) => state)).toEqual(["outage", "outage", "operational"]);
  });

  it("colours a day only for states held 60 minutes cumulatively, keeping shorter blips as brief", () => {
    const yieldDelayed = [{ id: "yield" as const, state: "delayed" as const, reasons: ["cache:yield-data:delayed"] }];
    const cells = buildComponentDayCells({
      transitions: [
        // Two days ago: a single 15-minute degraded evaluation.
        row(1, TODAY - 2 * DAY + 3600, [{ id: "stablecoin-data", state: "degraded", reasons: ["price-coverage-breadth"] }]),
        row(2, TODAY - 2 * DAY + 4500, []),
        // Yesterday: two 30-minute delayed stretches add up to 60 minutes.
        row(3, TODAY - DAY + 3600, yieldDelayed),
        row(4, TODAY - DAY + 5400, []),
        row(5, TODAY - DAY + 7200, yieldDelayed),
        row(6, TODAY - DAY + 9000, []),
      ],
      liveComponents: live(), liveObservedAt: NOW,
      boundary: { at: TODAY - 10 * DAY, components: [] },
      publicHistoryStartedAt: TODAY - 10 * DAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY - 10 * DAY])),
      nowSec: NOW, days: 3,
    });
    expect(cells["stablecoin-data"]).toEqual([
      { date: "2026-10-11", state: "operational", brief: "degraded" },
      { date: "2026-10-12", state: "operational" },
      { date: "2026-10-13", state: "operational" },
    ]);
    expect(cells.yield.map(({ state }) => state)).toEqual(["operational", "delayed", "operational"]);
  });

  it("counts worse states toward a milder band and keeps an outage under an hour brief", () => {
    const cells = buildComponentDayCells({
      transitions: [
        // 40 min delayed then 25 min degraded: 65 min at delayed-or-worse.
        row(1, TODAY - DAY + 3600, [{ id: "yield", state: "delayed", reasons: [] }]),
        row(2, TODAY - DAY + 6000, [{ id: "yield", state: "degraded", reasons: [] }]),
        row(3, TODAY - DAY + 7500, []),
        // A 15-minute outage is a blip like any other state.
        row(4, TODAY + 3600, [{ id: "yield", state: "outage", reasons: [] }]),
        row(5, TODAY + 4500, []),
      ],
      liveComponents: live(), liveObservedAt: NOW,
      boundary: { at: TODAY - 10 * DAY, components: [] },
      publicHistoryStartedAt: TODAY - 10 * DAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY - 10 * DAY])),
      nowSec: NOW, days: 2,
    });
    expect(cells.yield).toEqual([
      { date: "2026-10-12", state: "delayed", brief: "degraded" },
      { date: "2026-10-13", state: "operational", brief: "outage" },
    ]);
  });

  it("keeps a live non-outage blip brief when persisted history covers the day", () => {
    const cells = buildComponentDayCells({
      transitions: [], boundary: { at: TODAY - 40 * DAY, components: [] },
      liveComponents: live({ yield: "degraded" }), liveObservedAt: NOW,
      publicHistoryStartedAt: TODAY - 40 * DAY, componentHistoryStartedAt: { yield: TODAY - 40 * DAY },
      nowSec: NOW, days: 1,
    });
    expect(cells.yield).toEqual([{ date: "2026-10-13", state: "operational", brief: "degraded" }]);
  });

  it.each([undefined, NOW + 1, TODAY - 1, NaN])("does not renew live evidence from a missing, future or old clock (%s)", (liveObservedAt) => {
    const cells = buildComponentDayCells({
      transitions: [], liveComponents: live({ yield: "outage" }), liveObservedAt,
      publicHistoryStartedAt: null, nowSec: NOW, days: 2,
    });
    expect(cells.yield.map(({ state }) => state)).toEqual(["no-data", "no-data"]);
  });
});

describe("foldPublicIncidents", () => {
  it("retains component degradation without opening a service incident for a bounded listing notice", () => {
    const notice = row(1, NOW - 3600, [
      { id: "stablecoin-data", state: "degraded", reasons: ["publication-incomplete:asset-scoped"] },
    ], {
      to: "healthy",
      headline: { state: "operational", title: "Systems operational with notices", affected: ["stablecoin-data"] },
    });
    expect(foldPublicIncidents([notice])).toEqual([]);
    const cells = buildComponentDayCells({
      transitions: [notice], liveComponents: live({ "stablecoin-data": "degraded" }),
      liveObservedAt: NOW, publicHistoryStartedAt: TODAY,
      componentHistoryStartedAt: Object.fromEntries(PUBLIC_STATUS_COMPONENT_IDS.map((id) => [id, TODAY])),
      boundary: { at: TODAY, components: [] }, nowSec: NOW, days: 1,
    });
    expect(cells["stablecoin-data"][0].state).toBe("degraded");
    expect(cells["mint-burn"][0].state).toBe("operational");
  });

  it("folds degrade, escalation and recovery rows into one incident with affected components", () => {
    const incidents = foldPublicIncidents([
      row(3, NOW - 600, []),
      row(2, NOW - 1800, [
        { id: "yield", state: "outage", reasons: ["cache-stale:yield-data:outage"] },
        { id: "mint-burn", state: "delayed", reasons: ["mint-burn-sync-age:delayed"] },
      ]),
      row(1, NOW - 3600, [{ id: "yield", state: "degraded", reasons: ["cache-stale:yield-data"] }]),
    ]);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      startedAt: NOW - 3600,
      startKnown: true,
      resolvedAt: NOW - 600,
      worstState: "outage",
      components: [{ id: "yield", worstState: "outage" }, { id: "mint-burn", worstState: "delayed" }],
    });
    expect(incidents[0].reasons).toContain("public-projection-changed");
  });

  it("keeps an unresolved incident ongoing at its current state and flags a start before the loaded window", () => {
    const incidents = foldPublicIncidents([
      row(1, NOW - 3600, [{ id: "charts", state: "outage", reasons: [] }], { from: "degraded" }),
      row(2, NOW - 600, [{ id: "charts", state: "delayed", reasons: [] }]),
    ]);
    expect(incidents[0]).toMatchObject({
      resolvedAt: null, startKnown: false, worstState: "outage", currentState: "delayed", current: [{ id: "charts", state: "delayed" }],
    });
  });

  it("ignores legacy rows and lists incidents newest first", () => {
    const incidents = foldPublicIncidents([
      row(4, NOW - 100, []),
      row(3, NOW - 200, [{ id: "yield", state: "degraded", reasons: [] }]),
      row(2, NOW - 900, []),
      row(1, NOW - 1000, [{ id: "charts", state: "degraded", reasons: [] }]),
      { id: 9, at: NOW - 5000, source: "legacy", from: "healthy", to: "stale", transitionType: "degrade", reason: "raw-stale" },
    ]);
    expect(incidents.map((incident) => incident.id)).toEqual([3, 1]);
  });
});

describe("foldLegacyIncidents", () => {
  it("folds operator rows by overall state and keeps the worst level", () => {
    const incidents = foldLegacyIncidents([
      { id: 3, at: 300, source: "legacy", from: "stale", to: "healthy", transitionType: "recover", reason: "recovered" },
      { id: 2, at: 200, source: "legacy", from: "degraded", to: "stale", transitionType: "degrade", reason: "raw-stale" },
      { id: 1, at: 100, source: "legacy", from: "healthy", to: "degraded", transitionType: "degrade", reason: "raw-degraded-consecutive-threshold" },
    ]);
    expect(incidents).toEqual([{
      id: 1, startedAt: 100, startKnown: true, resolvedAt: 300, worstStatus: "stale",
      reasons: ["raw-degraded-consecutive-threshold", "raw-stale"],
    }]);
  });

  it("closes an operator incident still open at the cutover instead of leaving it ongoing", () => {
    const [incident] = foldLegacyIncidents(
      [{ id: 1, at: 100, source: "legacy", from: "healthy", to: "degraded", transitionType: "degrade", reason: "raw-degraded-consecutive-threshold" }],
      500,
    );
    expect(incident).toMatchObject({ resolvedAt: 500, handedOff: true });
  });

  it("treats rows without a source (pre-projection payloads) as operator rows, never as no incidents", () => {
    const incidents = foldLegacyIncidents([
      { id: 2, at: 200, from: "degraded", to: "healthy", transitionType: "recover", reason: "raw-healthy-recovery-threshold" },
      { id: 1, at: 100, from: "healthy", to: "degraded", transitionType: "degrade", reason: "raw-degraded-consecutive-threshold" },
    ]);
    expect(incidents).toHaveLength(1);
  });
});

describe("getHeadlineSince", () => {
  it("uses the earliest affected since, or the latest recovery when all are operational", () => {
    expect(getHeadlineSince([
      { state: "degraded", since: 500 }, { state: "delayed", since: 300 }, { state: "operational", since: 100 },
    ])).toBe(300);
    expect(getHeadlineSince([{ state: "operational", since: 100 }, { state: "operational", since: 400 }])).toBe(400);
    expect(getHeadlineSince([{ state: "operational", since: 100 }, { state: "operational", since: null }])).toBeNull();
  });
});

const BASE_HEALTH: HealthResponse = makeHealthyHealthResponse();

describe("public status helpers", () => {
  it.each([
    ["info", "watch", false],
    ["warning", "impacting", true],
  ] as const)("classifies publication causes by %s severity, not their code alone", (severity, kind, publicImpacting) => {
    const issues = normalizeStatusIssues({
      overall: [], availability: [], dataQuality: [{
        code: "stablecoin_publication_incomplete", severity, layer: "data-quality", message: "Missing listing",
      }],
    });
    expect(issues[0]).toMatchObject({ kind, publicImpacting });
  });

  it.each([96_534_823.01, 500_000_000])("keeps publication UI impact aligned for a last-known cap of %s", (cap) => {
    const health: HealthResponse = {
      ...BASE_HEALTH,
      warnings: ["stablecoin-publication-incomplete:hbd-hive"],
      stablecoinPublication: {
        status: "incomplete", missingActiveIds: ["hbd-hive"], expectedActiveCount: 396,
        presentActiveCount: 395, waivedActiveCount: 0, waivedActiveIds: [], expiredWaiverIds: [], observedAt: BASE_HEALTH.timestamp,
      },
      activePriceCoverage: makeActivePriceCoverage([makeMissingActiveAsset({
        stablecoinId: "hbd-hive", marketCapUsd: null, lastKnownMarketCapUsd: cap,
        lastKnownMarketCapObservedAt: BASE_HEALTH.timestamp, lastKnownMarketCapSource: "supply_history",
      })]),
    };
    const presentation = getPublicHealthWarningPresentation(health.warnings[0]!, health);
    expect(presentation.detail).toContain("hbd-hive");
    expect(presentation.detail).not.toBe(health.warnings[0]);
    expect(presentation.detail).toContain("component notices");
  });
  it("explains an unnamed publication count mismatch without asserting missing assets", () => {
    const health: HealthResponse = {
      ...BASE_HEALTH,
      stablecoinPublication: {
        status: "incomplete", missingActiveIds: [], expectedActiveCount: 1, presentActiveCount: 0,
        waivedActiveCount: 0, waivedActiveIds: [], expiredWaiverIds: [], observedAt: BASE_HEALTH.timestamp,
      },
    };
    const presentation = getPublicHealthWarningPresentation("stablecoin-publication-incomplete:count-mismatch", health);
    expect(presentation.detail).toContain("counts");
    expect(presentation.detail).not.toContain("missing active assets");
  });
  it.each([
    ["heavy_scheduled_delivery_stalled", "Heavy scheduled delivery stalled", "Public delivery can remain healthy"],
    ["heavy_scheduler_liveness_unavailable", "Heavy scheduled delivery evidence unavailable", "cannot be claimed healthy"],
  ])("explains %s independently of public delivery", (warning, title, detail) => {
    const presentation = getPublicHealthWarningPresentation(warning, BASE_HEALTH);
    expect(presentation.title).toBe(title);
    expect(presentation.detail).toContain(detail);
  });
  it("renders active-price warnings with impacted assets without a public surface incident", () => {
    const health: HealthResponse = {
      ...BASE_HEALTH,
      status: "healthy",
      warnings: ["active-price-coverage-incomplete:nxusd-nereus,test-dollar"],
      activePriceCoverage: makeActivePriceCoverage([
        makeMissingActiveAsset({
          stablecoinId: "nxusd-nereus",
          symbol: "NXUSD",
          marketCapUsd: 1_500_000,
          consecutiveMissingGenerations: 2,
          alertEligible: true,
        }),
        makeMissingActiveAsset(),
      ]),
    };

    const presentation = getPublicHealthWarningPresentation(health.warnings[0]!, health);
    expect(presentation.detail).toContain("unavailable for 2 active assets, including 1 persistent gap: NXUSD.");
    expect(presentation.detail).not.toContain("TUSD");
  });

  it("renders long-running price gaps as catalog reviews, never as the raw slug", () => {
    const health: HealthResponse = {
      ...BASE_HEALTH,
      status: "degraded",
      warnings: ["active-price-coverage-critical-duration:nxusd-nereus"],
      activePriceCoverage: makeActivePriceCoverage([
        makeMissingActiveAsset({
          stablecoinId: "nxusd-nereus",
          symbol: "NXUSD",
          marketCapUsd: 1_500_000,
          consecutiveMissingGenerations: 700,
          alertEligible: true,
        }),
        makeMissingActiveAsset({ stablecoinId: "usdaf-asymmetry", symbol: "USDaf", consecutiveMissingGenerations: 1, alertEligible: false }),
      ]),
    };

    const presentation = getPublicHealthWarningPresentation(health.warnings[0]!, health);
    expect(presentation.detail).toContain("NXUSD");
    expect(presentation.detail).not.toContain("USDaf");
  });

  it("keeps acknowledged assets out of warnings and exposes their review as informational evidence", () => {
    const acknowledgedGap = {
      owner: "ops", reason: "Venue suspended", sources: ["https://example.com/review"],
      reviewedAt: 1_790_121_600, expiresAt: 1_792_713_600,
    };
    const health: HealthResponse = {
      ...BASE_HEALTH,
      warnings: ["active-price-coverage-incomplete:reviewed,unreviewed"],
      activePriceCoverage: makeActivePriceCoverage([
        makeMissingActiveAsset({ stablecoinId: "reviewed", symbol: "REVIEWED", acknowledgedGap, alertEligible: true }),
        makeMissingActiveAsset({ stablecoinId: "unreviewed", symbol: "UNREVIEWED", alertEligible: true }),
      ]),
    };
    const detail = getPublicHealthWarningPresentation(health.warnings[0]!, health).detail;
    expect(detail).toContain("UNREVIEWED");
    expect(detail.replace("UNREVIEWED", "")).not.toContain("REVIEWED");
    const warning = buildPublicHealthStatusCauses(health)[0]!;
    expect(warning.severity).toBe("warning");
    expect(warning.message.replace("UNREVIEWED", "")).not.toContain("REVIEWED");
    expect(getAcknowledgedPriceGapNotice(health.activePriceCoverage)).toContain("2026-10-23");
    health.activePriceCoverage = makeActivePriceCoverage([
      makeMissingActiveAsset({ stablecoinId: "reviewed", acknowledgedGap, alertEligible: false }),
    ]);
    health.warnings = [];
    expect(buildPublicHealthStatusCauses(health)).toEqual([
      expect.objectContaining({ severity: "info", value: 1 }),
    ]);
  });


  it("names any lane's input-quality notice while retaining unknown warning evidence", () => {
    expect(getPublicHealthWarningPresentation("cache-quality-degraded: yield-data:risk-free-rate:EUR:ecb-failed-retained", BASE_HEALTH))
      .toMatchObject({ detail: expect.stringContaining("yield-data:risk-free-rate:EUR:ecb-failed-retained") });
    expect(getPublicHealthWarningPresentation("unknown-health-reason", BASE_HEALTH)).toEqual({
      title: "Health warning", detail: "unknown-health-reason",
    });
  });

  it("grades mint/burn by success age only, so a failed run inside budget stays healthy", () => {
    const sync = {
      ...BASE_HEALTH.mintBurn.sync,
      lastSuccessfulSyncAt: BASE_HEALTH.timestamp - 60,
      criticalLaneHealthy: false,
      warning: "Critical mint/burn lane last run errored; cached or partial data may be served.",
    };

    expect(getPublicMintBurnStatus(sync, BASE_HEALTH.timestamp)).toBe("healthy");
    expect(getPublicMintBurnStatus({ ...sync, criticalLaneHealthy: null }, BASE_HEALTH.timestamp)).toBe("degraded");
  });

  it("keeps dedicated outages scoped while shared source families degrade availability", () => {
    expect(isPublicImpactCircuitKey("live-reserves:ousg-ondo")).toBe(false);
    expect(isPublicImpactCircuitKey("unregistered-source")).toBe(true);

    const circuit = {
      state: "open",
      consecutiveFailures: 3,
      lastFailureAt: 1_700_000_000,
      lastSuccessAt: null,
      openedAt: 1_700_000_000,
    } as const;

    const dedicated = Object.fromEntries(
      Object.values(CIRCUIT_SOURCE_REGISTRY)
        .filter((entry) => entry.scope !== "source-wide")
        .map((entry) => [entry.key, circuit]),
    );
    expect(countPublicImpactOpenCircuits(dedicated)).toBe(0);
    expect(countPublicImpactOpenCircuits({ "coingecko-ticker": circuit })).toBe(0);
    // These dedicated routes formerly contributed four false source-wide outages.
    const dedicatedOutage = {
      "mento-fpmm": circuit,
      "bd-aerodrome": circuit,
      "usdv-jupiter": circuit,
      "susd-solayer-nav": circuit,
    };
    expect(getCircuitImpactStatus(countPublicImpactOpenCircuits(dedicatedOutage))).toBe("healthy");
    const sharedOutage = {
      ...dedicatedOutage,
      "defillama-stablecoins": circuit,
      "coingecko-prices": circuit,
      "protocol-redeem": circuit,
    };
    expect(countPublicImpactOpenCircuits(sharedOutage)).toBe(3);
    expect(getCircuitImpactStatus(countPublicImpactOpenCircuits(sharedOutage))).toBe("degraded");
  });
});

describe("getAgeBandState", () => {
  it("maps ages onto the public component bands, outage at twice the degraded band", () => {
    expect(getAgeBandState(600, 600, 1200)).toBe("operational");
    expect(getAgeBandState(601, 600, 1200)).toBe("delayed");
    expect(getAgeBandState(1201, 600, 1200)).toBe("degraded");
    expect(getAgeBandState(2400, 600, 1200)).toBe("degraded");
    expect(getAgeBandState(2401, 600, 1200)).toBe("outage");
  });

  it("describes the public headline for admin surfaces, loading before failure (R2)", () => {
    expect(describePublicHeadline(undefined, false)).toEqual({ state: null, label: "Loading", title: null });
    expect(describePublicHeadline(undefined, true).label).toBe("Unavailable");
    expect(describePublicHeadline(BASE_HEALTH, false)).toMatchObject({ state: "operational", label: "Operational" });
  });

});

describe("getPublicDivergenceNotice", () => {
  it("in-sync when equal", () => {
    expect(getPublicDivergenceNotice("healthy", "healthy").kind).toBe("in-sync");
    expect(getPublicDivergenceNotice("degraded", "degraded").kind).toBe("in-sync");
  });
  it("health-degraded-probes-ok when health > probes and probes healthy", () => {
    expect(getPublicDivergenceNotice("degraded", "healthy").kind).toBe("health-degraded-probes-ok");
  });
  it("probes-degraded-health-ok in the inverse", () => {
    expect(getPublicDivergenceNotice("healthy", "degraded").kind).toBe("probes-degraded-health-ok");
  });
  it("both-degraded-different-severity when both degraded but different", () => {
    expect(getPublicDivergenceNotice("degraded", "stale").kind).toBe("both-degraded-different-severity");
  });
});

describe("getPublicMintBurnStatus — additional fixtures", () => {
  it("grades the success age past 3x/6x the producer interval, whatever the worker freshness band says", () => {
    const sync = {
      ...BASE_HEALTH.mintBurn.sync,
      freshnessStatus: "stale" as const,
      criticalLaneHealthy: false,
    };
    const at = (age: number) => getPublicMintBurnStatus({ ...sync, lastSuccessfulSyncAt: BASE_HEALTH.timestamp - age }, BASE_HEALTH.timestamp);
    expect(at(5_400)).toBe("healthy");
    expect(at(5_401)).toBe("degraded");
    expect(at(10_801)).toBe("stale");
    expect(getPublicMintBurnStatus({ ...sync, lastSuccessfulSyncAt: null }, BASE_HEALTH.timestamp)).toBe("stale");
  });

  it("rejects a success clock past the 60-second read allowance instead of clamping it to healthy", () => {
    // docs/status-dashboard.md #timestamp-admission: a clock inside the
    // inclusive allowance yields age zero; past it the clock is rejected
    // evidence, never a clamped healthy age zero.
    const sync = BASE_HEALTH.mintBurn.sync;
    expect(getPublicMintBurnStatus(
      { ...sync, lastSuccessfulSyncAt: BASE_HEALTH.timestamp + 60 },
      BASE_HEALTH.timestamp,
    )).toBe("healthy");
    expect(getPublicMintBurnStatus(
      { ...sync, lastSuccessfulSyncAt: BASE_HEALTH.timestamp + 90 },
      BASE_HEALTH.timestamp,
    )).not.toBe("healthy");
  });
});

const NOW_SECONDS = 4_000;

function transitions(): StatusTransition[] {
  return [
    {
      id: 1,
      scope: "global",
      from: "healthy",
      to: "degraded",
      rawStatus: "degraded",
      transitionType: "degrade",
      reason: "Public cache degraded",
      confidence: 0.8,
      causes: [
        {
          code: "cache_ratio_degraded",
          layer: "availability",
          severity: "warning",
          message: "Cache coverage fell below target.",
        },
      ],
      at: 1_000,
    },
    {
      id: 4,
      scope: "global",
      from: "healthy",
      to: "degraded",
      rawStatus: "degraded",
      transitionType: "degrade",
      reason: "Persisted causes missing",
      confidence: 0.4,
      causes: [],
      at: 3_000,
    },
    {
      id: 2,
      scope: "global",
      from: "degraded",
      to: "stale",
      rawStatus: "stale",
      transitionType: "degrade",
      reason: "Database unavailable",
      confidence: 0.95,
      causes: [
        {
          code: "db_unhealthy",
          layer: "system",
          severity: "critical",
          message: "D1 health check failed.",
        },
      ],
      at: 1_600,
    },
    {
      id: 3,
      scope: "global",
      from: "stale",
      to: "healthy",
      rawStatus: "healthy",
      transitionType: "recover",
      reason: "Checks recovered",
      confidence: 0.99,
      causes: [
        {
          code: "reserve_sync_history_write_gap",
          layer: "data-quality",
          severity: "info",
          message: "Historical write debt remains informational.",
        },
      ],
      at: 2_200,
    },
  ];
}

describe("incident history view model", () => {
  it("cannot assess flapping from an unavailable transition count", () => {
    expect(buildIncidentHistoryView(transitions(), NOW_SECONDS, null, DEFAULT_INCIDENT_HISTORY_QUERY))
      .toMatchObject({ transitionsLast24h: null, isFlapping: null });
  });
});

function flap(id: number, at: number, to: StatusTransition["to"], subjects?: string[]): StatusTransition {
  const from: StatusTransition["from"] = to === "healthy" ? "degraded" : "healthy";
  return {
    id,
    scope: "global",
    from,
    to,
    rawStatus: to,
    transitionType: to === "healthy" ? "recover" : "degrade",
    reason: "fixture",
    confidence: 1,
    causes:
      to === "healthy"
        ? []
        : [
            {
              code: "unhealthy_crons_present",
              layer: "availability",
              severity: "warning",
              message: subjects ? "1 availability-impacting cron job(s) are unavailable/stale." : "1 cron job is stale. Jobs: sync-mint-burn.",
              ...(subjects ? { subjects } : {}),
            },
          ],
    at,
  };
}

describe("incident folding and recurrence", () => {
  it("keeps an incident that began before the loaded window with an unknown duration and unknown causes", () => {
    const [episode] = foldIncidentEpisodes([flap(9, 500, "healthy")], 4_000);
    expect(episode).toMatchObject({
      startedAt: null, durationSec: null, endedAt: 500, ongoing: false, causeCodes: null,
    });
  });

  it("derives a window-start recovery's worst state from the state it recovered from", () => {
    const [episode] = foldIncidentEpisodes([{
      ...flap(9, 500, "healthy"),
      from: "stale",
      causes: [{
        code: "onchain_monitor_low_sample",
        layer: "data-quality",
        severity: "info",
        message: "Recovery-time observation.",
      }],
    }], 4_000);
    expect(episode).toMatchObject({ startedAt: null, worstState: "stale", causeCodes: null });
  });

  it("treats an escalation as the oldest loaded row as an incident that began earlier", () => {
    const [episode] = foldIncidentEpisodes([{ ...flap(1, 3_000, "stale"), from: "degraded" }], 4_000);
    expect(episode).toMatchObject({ startedAt: null, durationSec: null, ongoing: true });
  });
});
