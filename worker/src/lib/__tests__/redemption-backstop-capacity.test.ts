import { describe, expect, it } from "vitest";
import { resolveCapacityBasis, resolveRedemptionCapacity } from "../redemption-backstop/capacity";
import { liveSnapshot } from "./redemption-backstop-sources.test-support";
import { getRedemptionBackstopConfig, resolveV9RedemptionRouteCostBpsAtNotional, type RedemptionCapacityModel } from "@shared/lib/redemption-backstops";
import { adaptCapVaultState } from "../../cron/reserve-adapters/cap-vault";
import { makeCapAsset } from "../../cron/reserve-adapters/__tests__/reserve-adapter.test-support";
import { resolveFeeConfidence, resolveFeeModelKind } from "@shared/lib/redemption-backstop-confidence";
import { evaluateV9Exit, projectV9ExitEvaluationRoute } from "@shared/lib/safety-score-v9/exit";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { buildRedemptionExitRouteObservation, deriveSupplyModelExitRouteObservation } from "../redemption-exit-route-observations";
import { buildSafetyScoreV9RetainedRedemptionRoutes, buildSafetyScoreV9RouteReviews } from "../safety-score-v9/extension-routes";
import { makeSupplyFullRedemption } from "./redemption-backstops-store.test-support";
import { makeV9FixedInput, makeV9Extension } from "../../test-helpers/v9-fixed-input";
import { rebuildFixed } from "./safety-score-v9-fact-set.test-support";
import { compileSafetyScoreV9FactSetFromFixedInput } from "../safety-score-v9/fact-set";
import type { ReportCardsFixedInput } from "../report-cards-fixed-input";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import { buildRedemptionBackstopEntry } from "../redemption-backstop/sources";
import type { ExecutableRedemptionObservation } from "../../cron/reserve-adapters/executable-redemption-read-client";
import type { CapacityResolverContext } from "../redemption-backstop-capacity/profile";
import { resolveExecutableObserverCapacity } from "../redemption-backstop-capacity/executable-observer";
import { EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/redemption-backstop-capacity";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { RedemptionCapacityRejectionReasonSchema } from "@shared/types/redemption";

function redemptionSnapshot(redemption: Record<string, unknown>) {
  return baseSnapshot({ freshnessMode: "not-applicable", redemption });
}

const now = 1_780_000_000;
const baseSnapshot = (metadata: Record<string, unknown>) => liveSnapshot("lusd-liquity", metadata, {
  fetchedAt: now - 60,
  source: "liquity-v1",
  sourceModel: "single-bucket",
});

describe("resolveCapacityBasis", () => {
  it.each([
    ["queue-redeem", { kind: "unquantified" }, undefined, undefined],
    ["stablecoin-redeem", { kind: "reserve-sync-metadata", basis: "daily-limit" }, "live-direct", "live-direct-telemetry"],
    ["collateral-redeem", { kind: "reserve-sync-metadata", basis: "daily-limit" }, "live-proxy", "live-proxy-buffer"],
    ["stablecoin-redeem", { kind: "reserve-sync-metadata", basis: "daily-limit" }, "dynamic", "daily-limit"],
    ["stablecoin-redeem", { kind: "reserve-sync-metadata" }, "dynamic", "hot-buffer"],
    ["psm-swap", { kind: "reserve-sync-metadata" }, "documented-bound", "psm-balance-share"],
    ["queue-redeem", { kind: "reserve-sync-metadata" }, "heuristic", "strategy-buffer"],
    ["stablecoin-redeem", { kind: "supply-full", basis: "daily-limit" }, undefined, "daily-limit"],
    ["psm-swap", { kind: "supply-ratio", ratio: 0.1, basis: "strategy-buffer" }, undefined, "strategy-buffer"],
    ["psm-swap", { kind: "fixed-usd", amountUsd: 5_000_000 }, undefined, "fixed-buffer"],
    ["offchain-issuer", { kind: "supply-full" }, undefined, "issuer-term-redemption"],
    ["stablecoin-redeem", { kind: "supply-full" }, undefined, "issuer-term-redemption"],
    ["basket-redeem", { kind: "supply-full" }, undefined, "full-system-eventual"],
    [null, { kind: "supply-full" }, undefined, "full-system-eventual"],
    ["psm-swap", { kind: "supply-ratio", ratio: 0.2 }, undefined, "psm-balance-share"],
    ["queue-redeem", { kind: "supply-ratio", ratio: 0.05 }, undefined, "strategy-buffer"],
    ["collateral-redeem", { kind: "supply-ratio", ratio: 0.1 }, undefined, "hot-buffer"],
    [null, { kind: "supply-ratio", ratio: 0.1 }, undefined, "hot-buffer"],
  ] as const)("resolves %s with %j and %s to %s", (route, model, confidence, expected) => {
    expect(resolveCapacityBasis(route, model, confidence)).toBe(expected);
  });
});

describe("resolveRedemptionCapacity — unquantified route", () => {
  it.each([null, 0, 100_000_000])("does not borrow supply or reserve balances as executable/eventual capacity (%j)", async (supplyUsd) => {
    const db = { prepare: () => { throw new Error("Unquantified route must not query capacity"); } } as unknown as D1Database;
    const result = await resolveRedemptionCapacity(db, "susdat-saturn", { kind: "unquantified" }, supplyUsd, now, {
      reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 50_000_000, capacityKind: "live-direct", freshnessKind: "same-run-onchain" }),
    });
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.immediateCapacityRatio).toBeNull();
    expect(result.scoringCapacityUsd).toBeNull();
    expect(result.scoringCapacityRatio).toBeNull();
    expect(result.eventualCapacityUsd).toBeNull();
    expect(result.eventualCapacityRatio).toBeNull();
    expect(result.capacityProfile?.scoringHorizon).toBe("unknown");
    expect(result.capacitySemantics).toBe("eventual-only");
    expect(result.resolutionState).toBe("missing-capacity");
    expect(result.notes).toContain("redemption-capacity-unquantified");
  });
});

describe("resolveRedemptionCapacity — fixed USD capacity", () => {
  const now = 1_780_000_000;
  const db = {} as D1Database;

  it("keeps fixed USD capacity visible when supply is missing", async () => {
    const result = await resolveRedemptionCapacity(
      db,
      "dusd-alto",
      { kind: "fixed-usd", amountUsd: 5_000_000, confidence: "documented-bound" },
      null,
      now,
    );

    expect(result.resolutionState).toBe("resolved");
    expect(result.immediateCapacityUsd).toBe(5_000_000);
    expect(result.immediateCapacityRatio).toBeNull();
    expect(result.capacityScoreMode).toBe("tier-floor");
    expect(result.notes).toContain(
      "Stablecoins cache missing current supply; fixed USD capacity is visible with conservative bounded scoring",
    );
  });
});

describe("resolveRedemptionCapacity — supply ratio capacity", () => {
  const now = 1_780_000_000;
  const db = {} as D1Database;

  it.each([0, -1])("leaves non-positive supply %s unrated", async (supplyUsd) => {
    const result = await resolveRedemptionCapacity(
      db,
      "test-stablecoin",
      { kind: "supply-ratio", ratio: 0.1 },
      supplyUsd,
      now,
    );

    expect(result).toMatchObject({
      immediateCapacityUsd: null,
      immediateCapacityRatio: null,
      scoringCapacityUsd: null,
      scoringCapacityRatio: null,
      resolutionState: "missing-capacity",
    });
  });

});

describe("resolveRedemptionCapacity — reserve-sync over-provisioned clamp", () => {
  it.each([null, true, false])("admits only measured Cap pause/capacity evidence (%s)", async (paused) => {
    const result = adaptCapVaultState({
      contractAddress: "0xcccc62962d17b8914c62d74ffb843d73b2a3cccc", supplyUsd: 100,
      assets: [makeCapAsset({ paused, pausedStatusUnavailable: paused == null, available: 0 })],
    });
    const capacity = await resolveRedemptionCapacity(
      {} as D1Database, "cusd-cap", { kind: "reserve-sync-metadata" }, 100, now,
      { reserveSnapshotMetadata: liveSnapshot("cusd-cap", result.metadata, {
        fetchedAt: now - 60, source: "cap-vault", warnings: result.warnings ?? [],
        warningCount: result.warnings?.length ?? 0,
      }) },
    );
    if (paused == null) {
      expect(capacity.immediateCapacityUsd).toBeNull();
      expect(capacity.scoringCapacityUsd).toBeNull();
      expect(capacity.consumedReserveRouteStatus).not.toBe(true);
      expect(capacity.routeStatus).toBeUndefined();
    } else {
      // Observed pauses retain the adverse route but do not bypass existing
      // blocking-warning admission. A readable unpaused zero remains measured.
      expect(capacity.immediateCapacityUsd).toBe(paused ? null : 0);
      expect(capacity.scoringCapacityUsd).toBe(paused ? null : 0);
      expect(capacity.routeStatus).toBe(paused ? "paused" : "degraded");
    }
  });

  it.each([
    { id: "usdcx-movement", codes: ["escrow-balance-zero"], amount: 0, source: "escrow-balance", expected: 0 },
    { id: "usdso-somnia", codes: ["escrow-balance-zero", "reserve-undercollateralized"], amount: 0, source: "escrow-balance", expected: 0 },
    { id: "usdcx-movement", codes: ["escrow-balance-zero", "reserve-undercollateralized"], amount: 0, source: "escrow-balance", expected: null },
    { id: "usdcx-movement", codes: ["escrow-balance-zero", "unexpected-source-gap"], amount: 0, source: "escrow-balance", expected: null },
    { id: "usdcx-movement", codes: ["escrow-balance-zero"], amount: 100, source: "escrow-balance", expected: null },
    { id: "usdcx-movement", codes: ["escrow-balance-zero"], amount: 0, source: "cap-vault", expected: null },
  ])("limits the observed-zero escrow exception to its measured/configured evidence ($id $codes $amount $source)", async ({
    id, codes, amount, source, expected,
  }) => {
    const warnings = codes.map((code) => ({ code, message: "adverse fixture", severity: "warning" as const, effect: "degraded" as const }));
    const capacity = await resolveRedemptionCapacity(
      {} as D1Database, id, { kind: "reserve-sync-metadata" }, 100, now,
      { reserveSnapshotMetadata: liveSnapshot(id, {
        freshnessMode: "not-applicable", escrowBalanceUsd: amount,
        redemption: { capacityUsd: amount, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain",
          routeStatus: "open", routeStatusSource: "onchain", settlementDelaySec: 0 },
      }, { fetchedAt: now - 60, source, syncStatus: "degraded", warnings, warningCount: warnings.length }) },
    );
    expect(capacity.immediateCapacityUsd).toBe(expected);
    expect(capacity.scoringCapacityUsd).toBe(expected);
    expect(capacity.consumedReserveCapacity === true).toBe(expected === 0);
  });

  it("rejects ratio-only live capacity above supply ratio bounds", async () => {
    const db = {} as D1Database;
    const supplyUsd = 1_000_000;
    const result = await resolveRedemptionCapacity(
      db,
      "lusd-liquity",
      { kind: "reserve-sync-metadata" },
      supplyUsd,
      now,
      {
        reserveSnapshotMetadata: redemptionSnapshot({ capacityRatioOfSupply: 1.5 }),
      },
    );
    expect(result.resolutionState).toBe("missing-capacity");
    expect(result.scoringCapacityUsd).toBeNull();
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.immediateCapacityRatio).toBeNull();
    expect(result.scoringCapacityRatio).toBeNull();
    expect(result.consumedReserveCapacity).not.toBe(true);
  });

  it("downgrades a direct-capacity claim when live settlement requires a cooldown", async () => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata" }, 1_000_000, now,
      { reserveSnapshotMetadata: redemptionSnapshot({
          capacityUsd: 1_000_000, capacityRatioOfSupply: 1,
          capacityKind: "live-direct", freshnessKind: "same-run-onchain",
          settlementDelaySec: 86_400, routeStatus: "open", routeStatusSource: "onchain",
        }) },
    );
    expect(result).toMatchObject({
      capacityKind: "documented-bound", capacityConfidence: "documented-bound",
      settlementDelaySec: 86_400, immediateCapacityUsd: null, immediateCapacityRatio: null,
      capacityProfile: {
        capacityProfileConfidence: "documented-bound",
        scoringHorizon: "eventual", eventualUsd: 1_000_000, scoringUsd: 1_000_000,
      },
    });
  });

  it("withholds a retained CHFm quote when a holiday closure lies between two open clocks", async () => {
    const stablecoinId = "chfm-mento";
    const observedAt = Date.parse("2025-12-31T21:59:00Z") / 1_000;
    const assessment = Date.parse("2026-01-02T00:10:00Z") / 1_000;
    const snapshot = liveSnapshot(stablecoinId, {
      freshnessMode: "not-applicable", redemption: {
        capacityUsd: 10_000, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain",
        sourceTimestamp: observedAt, settlementDelaySec: 0, routeStatus: "open", routeStatusSource: "onchain",
      },
    }, { fetchedAt: observedAt, source: "mento" });
    const result = await resolveRedemptionCapacity(
      {} as D1Database, stablecoinId, { kind: "reserve-sync-metadata" }, 100_000, assessment,
      { reserveSnapshotMetadata: snapshot },
    );
    expect(result).toMatchObject({
      resolutionState: "missing-capacity", immediateCapacityUsd: null,
      capacityRejectionReason: "redeemable-capacity-unobserved",
    });
  });

  it.each([
    [1_000_000, 800_000, 0.9, undefined, 800_000, 800_000],
    [500_000, 800_000, 0.9, undefined, 500_000, 500_000],
    [1_000_000, undefined, 0.4, undefined, 400_000, 400_000],
    [1_000_000, 800_000, undefined, undefined, 800_000, 800_000],
    [1_000_000, 800_000, 0.9, 250_000, 800_000, 250_000],
    [1_000_000, 800_000, 0.9, 900_000, 800_000, 800_000],
  ] as const)("uses the same supply denominator for finalized capacity (%j)", async (
    supply, amount, ratio, dailyLimit, immediate, scoring,
  ) => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata" }, supply!, now,
      { reserveSnapshotMetadata: redemptionSnapshot({
          ...(amount != null ? { capacityUsd: amount } : {}),
          ...(ratio != null ? { capacityRatioOfSupply: ratio } : {}),
          ...(dailyLimit != null ? { dailyLimitUsd: dailyLimit } : {}),
          capacityKind: "live-direct-bounded",
          freshnessKind: "same-run-onchain",
        }) },
    );
    expect(result.immediateCapacityUsd).toBe(immediate);
    expect(result.immediateCapacityRatio).toBe(immediate! / supply!);
    expect(result.scoringCapacityUsd).toBe(scoring);
    expect(result.scoringCapacityRatio).toBe(scoring! / supply!);
  });

  it("treats an unproven settlement bound as unestablished capacity", async () => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database,
      "lusd-liquity",
      { kind: "reserve-sync-metadata" },
      1_000_000,
      now,
      {
        reserveSnapshotMetadata: redemptionSnapshot({
            capacityUsd: 0,
            capacityKind: "live-direct-bounded",
            freshnessKind: "same-run-onchain",
            settlementBoundUnproven: true,
            settlementDelaySec: 2_592_000,
            routeStatus: "open",
            routeStatusSource: "onchain",
          }),
      },
    );

    expect(result).toMatchObject({
      immediateCapacityUsd: null,
      immediateCapacityRatio: null,
      scoringCapacityUsd: null,
      scoringCapacityRatio: null,
      resolutionState: "missing-capacity",
      settlementBoundUnproven: true,
      capacityProfile: {
        immediateUsd: null,
        scoringUsd: null,
        scoringHorizon: "unknown",
        settlementBoundUnproven: true,
      },
      settlementDelaySec: 2_592_000,
      routeStatus: "open",
      routeStatusSource: "onchain",
    });
    expect(result.eventualCapacityUsd).toBeUndefined();
    expect(result.eventualCapacityRatio).toBeUndefined();
  });

  it("blocks unverified nested redemption freshness unless a route is explicitly allowlisted", async () => {
    const db = {} as D1Database;
    const result = await resolveRedemptionCapacity(
      db,
      "lusd-liquity",
      { kind: "reserve-sync-metadata" },
      1_000_000,
      now,
      {
        reserveSnapshotMetadata: redemptionSnapshot({
            capacityUsd: 800_000,
            capacityKind: "live-direct-bounded",
            freshnessKind: "unverified",
          }),
      },
    );

    expect(result.resolutionState).toBe("missing-capacity");
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.notes).toContain("Live redemption capacity has unverified freshness; route-specific approval required");
  });

  it("caps configured fallback-ratio scoring capacity by the live daily limit", async () => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database,
      "lusd-liquity",
      { kind: "reserve-sync-metadata", fallbackRatio: 0.8 },
      1_000_000,
      now,
      {
        reserveSnapshotMetadata: redemptionSnapshot({ dailyLimitUsd: 250_000 }),
      },
    );

    expect(result.immediateCapacityUsd).toBe(800_000);
    expect(result.immediateCapacityRatio).toBe(0.8);
    expect(result.scoringCapacityUsd).toBe(250_000);
    expect(result.scoringCapacityRatio).toBe(0.25);
    expect(result.capacityProfile).toMatchObject({
      immediateUsd: 800_000,
      dailyLimitUsd: 250_000,
      scoringUsd: 250_000,
      scoringHorizon: "daily",
    });
  });

  it.each([
    ["paused", "onchain", "Vault redemptions are paused"],
    ["degraded", "protocol-api", "Redemptions are degraded"],
  ] as const)(
    "preserves live %s route impairment without configured fallback rescue",
    async (routeStatus, routeStatusSource, routeStatusReason) => {
      const db = {} as D1Database;
      const result = await resolveRedemptionCapacity(
        db,
        "lusd-liquity",
        { kind: "reserve-sync-metadata", fallbackUsd: 250_000 },
        1_000_000,
        now,
        {
          reserveSnapshotMetadata: redemptionSnapshot({
              routeStatus,
              routeStatusSource,
              routeStatusReason,
              routeStatusReviewedAt: "2026-05-17",
            }),
        },
      );

      expect(result.resolutionState).toBe("missing-capacity");
      expect(result.provider).toBe("reserve-sync-metadata");
      expect(result.immediateCapacityUsd).toBeNull();
      expect(result.scoringCapacityUsd).toBeNull();
      expect(result.routeStatus).toBe(routeStatus);
      expect(result.routeStatusSource).toBe(routeStatusSource);
      expect(result.routeStatusReason).toBe(routeStatusReason);
      expect(result.routeStatusReviewedAt).toBe("2026-05-17");
      expect(result.capacityRejectionReason).toBe("redeemable-capacity-unobserved");
    },
  );

  it("preserves exact fallback USD output and the positive-capacity daily-limit guard", async () => {
    const db = {} as D1Database;
    const result = await resolveRedemptionCapacity(
      db,
      "lusd-liquity",
      { kind: "reserve-sync-metadata", fallbackUsd: 0 },
      1_000_000,
      now,
      {
        reserveSnapshotMetadata: redemptionSnapshot({
            dailyLimitUsd: 250_000,
          }),
      },
    );

    expect(result).toEqual({
      consumedReserveCapacity: true,
      consumedReserveRouteStatus: false,
      immediateCapacityUsd: 0,
      immediateCapacityRatio: 0,
      scoringCapacityUsd: 0,
      scoringCapacityRatio: 0,
      dailyLimitUsd: 250_000,
      capacityScoreMode: "interpolated",
      capacityProfile: {
        immediateUsd: 0,
        dailyLimitUsd: 250_000,
        scoringUsd: 0,
        scoringHorizon: "immediate",
        capacityProfileConfidence: "heuristic",
      },
      provider: "reserve-sync-fallback",
      sourceMode: "estimated",
      resolutionState: "resolved",
      capacityConfidence: "heuristic",
      capacityBasis: "hot-buffer",
      capacitySemantics: "immediate-bounded",
      capacityRejectionReason: "redeemable-capacity-unobserved",
      notes: [
        "Live reserve metadata lacks redeemable-capacity amount; using configured fallback USD capacity",
      ],
    });
  });

});

describe("resolveRedemptionCapacity — reserve-sync live capacity confidence override", () => {
  const liveRedemptionSnapshot = () =>
    redemptionSnapshot({
        capacityUsd: 800_000,
        capacityRatioOfSupply: 0.8,
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
        routeStatusSource: "onchain",
      });

  it("labels the adapter's live-direct capacity as live-direct with no override", async () => {
    const db = {} as D1Database;
    const result = await resolveRedemptionCapacity(db, "lusd-liquity", { kind: "reserve-sync-metadata" }, 1_000_000, now, {
      reserveSnapshotMetadata: liveRedemptionSnapshot(),
    });
    expect(result.capacityConfidence).toBe("live-direct");
    expect(result.immediateCapacityUsd).toBe(800_000);
  });

  it("re-labels the measured live capacity to documented-bound when liveCapacityConfidence is set, preserving the capacity value", async () => {
    const db = {} as D1Database;
    // Mirrors the sBOLD SP-withdrawable read: a bounded proxy for redeemability
    // whose measured capacity still scores, but at documented-bound confidence so
    // deriveModelConfidence lands on "medium" rather than the live-direct "high".
    const result = await resolveRedemptionCapacity(
      db,
      "lusd-liquity",
      { kind: "reserve-sync-metadata", liveCapacityConfidence: "documented-bound", basis: "strategy-buffer" },
      1_000_000,
      now,
      { reserveSnapshotMetadata: liveRedemptionSnapshot() },
    );
    expect(result.capacityConfidence).toBe("documented-bound");
    expect(result.capacityProfile?.capacityProfileConfidence).toBe("documented-bound");
    expect(result.capacityBasis).toBe("strategy-buffer");
    expect(result.immediateCapacityUsd).toBe(800_000);
  });
});

describe("Theo no-fallback measured capacity", () => {
  it.each([220400, 0])("preserves measured %s and uses the canonical supply denominator", async (capacityUsd) => {
    const supplyUsd = 132370676.056526;
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "thusd-theo", { kind: "reserve-sync-metadata", basis: "hot-buffer", fallbackRatio: 0.005 }, supplyUsd, now,
      { reserveSnapshotMetadata: liveSnapshot("thusd-theo", {
        freshnessMode: "not-applicable",
        redemption: {
          capacityUsd, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain",
          routeStatus: "open", routeStatusSource: "onchain", settlementDelaySec: 0,
        },
      }, { fetchedAt: now - 60, source: "theo-thusd-redemption", sourceModel: "validated-static", evidenceClass: "static-validated" }) },
    );
    expect(result).toMatchObject({
      resolutionState: "resolved", immediateCapacityUsd: capacityUsd, scoringCapacityUsd: capacityUsd,
      immediateCapacityRatio: capacityUsd / supplyUsd, scoringCapacityRatio: capacityUsd / supplyUsd,
      capacityConfidence: "live-direct",
    });
  });

  it.each(["missing", "stale"] as const)("does not invent a cash floor for %s telemetry", async (state) => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "thusd-theo", { kind: "reserve-sync-metadata", basis: "hot-buffer" }, 132370676.056526, now,
      { reserveSnapshotMetadata: state === "missing" ? null : liveSnapshot("thusd-theo", {
        freshnessMode: "not-applicable",
        redemption: { capacityUsd: 220400, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" },
      }, { fetchedAt: now - 3 * 86400, source: "theo-thusd-redemption", sourceModel: "validated-static", evidenceClass: "static-validated" }) },
    );
    expect(result).toMatchObject({
      resolutionState: "missing-capacity", immediateCapacityUsd: null, scoringCapacityUsd: null,
    });
  });
});

describe("Theo rejected producer admission", () => {
  it.each(["config-mismatch", "inconsistent-snapshot", "invalid-freshness"] as const)("cannot reuse telemetry rejected for %s", async (reason) => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "thusd-theo", { kind: "reserve-sync-metadata", basis: "hot-buffer" }, 132370676.056526, now,
      { reserveSnapshotMetadata: liveSnapshot("thusd-theo", {
        freshnessMode: "not-applicable",
        redemption: { capacityUsd: 220400, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" },
      }, {
        fetchedAt: now - 60, source: "theo-thusd-redemption", sourceModel: "validated-static",
        evidenceClass: "static-validated", admission: { eligible: false, reasons: [reason], freshness: null },
      }) },
    );
    expect(result).toMatchObject({
      resolutionState: "missing-capacity", immediateCapacityUsd: null, scoringCapacityUsd: null,
    });
  });
});

describe("bounded capacity arithmetic across admitted models", () => {
  it.each([
    [40, 40, "daily"],
    [80, 80, "immediate"],
    [100, 80, "immediate"],
  ] as const)("retains raw capacity with a %s day limit and %s scoring capacity", async (dailyLimitUsd, scoringUsd, horizon) => {
    for (const model of [
      { kind: "fixed-usd", amountUsd: 80, dailyLimitUsd },
      { kind: "supply-ratio", ratio: 0.8, dailyLimitUsd },
      { kind: "reserve-sync-metadata" },
    ] as const) {
      const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity", model, 100, now, {
        reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 80, dailyLimitUsd, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" }),
      });
      expect(result).toMatchObject({
        immediateCapacityUsd: 80, immediateCapacityRatio: 0.8,
        scoringCapacityUsd: scoringUsd, scoringCapacityRatio: scoringUsd / 100,
        capacityProfile: { immediateUsd: 80, dailyLimitUsd, scoringUsd, scoringHorizon: horizon },
      });
    }
  });

  it.each([
    [null, 80, null],
    [0, 0, null],
    [40, 40, 1],
    [100, 80, 0.8],
  ] as const)("retains the absolute buffer/supply boundary for %s supply", async (supplyUsd, immediateUsd, ratio) => {
    for (const model of [
      { kind: "fixed-usd", amountUsd: 80 },
      { kind: "reserve-sync-metadata" },
    ] as const) {
      const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity", model, supplyUsd, now, {
        reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 80, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" }),
      });
      expect(result).toMatchObject({
        immediateCapacityUsd: immediateUsd, immediateCapacityRatio: ratio,
        scoringCapacityUsd: immediateUsd, scoringCapacityRatio: ratio,
        capacityProfile: { immediateUsd, scoringUsd: immediateUsd, scoringHorizon: "immediate" },
      });
      expect(result.capacityProfile).not.toHaveProperty("eventualUsd");
    }
  });

  it.each([
    [0, 0, "daily"],
    [40, 40, "daily"],
    [80, 80, "queued"],
    [100, 80, "queued"],
  ] as const)("preserves queue/day precedence at a %s day limit", async (dailyLimitUsd, scoringUsd, horizon) => {
    const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata" }, 100, now, {
      reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 80, dailyLimitUsd, queueDepthUsd: 10, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" }),
    });
    expect(result.capacityProfile).toMatchObject({ immediateUsd: 80, queuedUsd: 10, dailyLimitUsd, scoringUsd, scoringHorizon: horizon });
  });

  it.each([null, 0, 100])("publishes eventual supply only when explicitly approved (%s)", async (supplyUsd) => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata", eventualCapacityModel: "supply-full" }, supplyUsd, now,
      { reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 80, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" }) },
    );
    if (supplyUsd == null) {
      expect(result.eventualCapacityUsd).toBeUndefined();
      expect(result.capacityProfile).not.toHaveProperty("eventualUsd");
    } else {
      expect(result.eventualCapacityUsd).toBe(supplyUsd);
      expect(result.capacityProfile?.eventualUsd).toBe(supplyUsd);
    }
    expect(result.eventualCapacityRatio).toBe(supplyUsd != null && supplyUsd > 0 ? 1 : undefined);
  });

  it("keeps observed zero distinct from absent capacity and absent supply", async () => {
    const measuredZero = await resolveRedemptionCapacity(
      {} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata" }, 100, now,
      { reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 0, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" }) },
    );
    expect(measuredZero).toMatchObject({
      resolutionState: "resolved", immediateCapacityUsd: 0, scoringCapacityUsd: 0,
      immediateCapacityRatio: 0, scoringCapacityRatio: 0,
    });
    const absent = await resolveRedemptionCapacity(
      {} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata" }, 100, now,
      { reserveSnapshotMetadata: null },
    );
    expect(absent).toMatchObject({ resolutionState: "missing-capacity", immediateCapacityUsd: null, scoringCapacityUsd: null });
    const fullZero = await resolveRedemptionCapacity({} as D1Database, "test-coin", { kind: "supply-full" }, 0, now);
    const ratioZero = await resolveRedemptionCapacity({} as D1Database, "test-coin", { kind: "supply-ratio", ratio: 0.5 }, 0, now);
    expect(fullZero).toMatchObject({ resolutionState: "resolved", eventualCapacityUsd: 0, eventualCapacityRatio: null });
    expect(ratioZero).toMatchObject({ resolutionState: "missing-capacity", immediateCapacityUsd: null });
    for (const model of [{ kind: "supply-full" }, { kind: "supply-ratio", ratio: 0.5 }] as const) {
      const missingSupply = await resolveRedemptionCapacity({} as D1Database, "test-coin", model, null, now);
      expect(missingSupply).toMatchObject({ resolutionState: "missing-cache", immediateCapacityUsd: null, scoringCapacityUsd: null });
      expect(missingSupply.eventualCapacityUsd ?? null).toBeNull();
    }
  });

  it("cannot admit a positive capacity from a quarantined malformed nested packet", async () => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "lusd-liquity", { kind: "reserve-sync-metadata" }, 100, now,
      { reserveSnapshotMetadata: redemptionSnapshot({ capacityUsd: 80, dailyLimitUsd: -1, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" }) },
    );
    expect(result).toMatchObject({ resolutionState: "missing-capacity", immediateCapacityUsd: null, scoringCapacityUsd: null });
  });
});

describe("unbounded crosschain capacity admission", () => {
  it.each([undefined, 80])("keeps unbounded diagnostics unavailable even with capacity %s and static fallback", async (capacityUsd) => {
    const result = await resolveRedemptionCapacity(
      {} as D1Database, "sfrxusd-frax", { kind: "reserve-sync-metadata", fallbackUsd: 50 }, 100, now,
      { reserveSnapshotMetadata: liveSnapshot("sfrxusd-frax", {
        freshnessMode: "not-applicable",
        redemption: {
          ...(capacityUsd != null ? { capacityUsd } : {}), capacityKind: "documented-bound", freshnessKind: "same-run-onchain",
          settlementBoundUnproven: true, routeStatus: "open", routeStatusSource: "onchain",
        },
      }, { fetchedAt: now - 60, source: "erc4626-single-asset" }) },
    );
    expect(result).toMatchObject({
      resolutionState: "missing-capacity",
      immediateCapacityUsd: null, immediateCapacityRatio: null,
      scoringCapacityUsd: null, scoringCapacityRatio: null,
      capacityConfidence: "heuristic",
      routeStatus: "open",
      capacityProfile: { immediateUsd: null, scoringUsd: null, scoringHorizon: "unknown", settlementBoundUnproven: true },
    });
    expect(result.eventualCapacityUsd ?? null).toBeNull();
  });
});

describe("capacity admission reasons and confidence honesty", () => {
  const nested = {
    capacityUsd: 100, capacityKind: "live-direct", freshnessKind: "same-run-onchain",
    sourceTimestamp: now - 12, blockNumber: 26_142_993, outputAssetKeys: ["usdc-circle"],
    routeStatus: "open", routeStatusSource: "onchain", holderEligibility: "any-holder",
  };

  it.each([100, 0])("admits independently pinned Reservoir capacity %d without upgrading composition", async (capacityUsd) => {
    const input = liveSnapshot("rusd-reservoir", {
      freshnessMode: "unverified", redemption: { ...nested, capacityUsd },
    }, { fetchedAt: now - 10, admission: { eligible: false, reasons: ["invalid-freshness"], freshness: null } });
    const result = await resolveRedemptionCapacity({} as D1Database, "rusd-reservoir",
      { kind: "reserve-sync-metadata", fallbackRatio: 0.0025, confidence: "documented-bound" }, 1_000, now,
      { reserveSnapshotMetadata: input });
    expect(result.immediateCapacityUsd).toBe(capacityUsd);
    expect(result.capacityConfidence).toBe("live-direct");
    expect(result.consumedReserveCapacity).toBe(true);
    expect(result.capacityRejectionReason).toBeUndefined();
    expect(input.admission?.eligible).toBe(false);
  });

  it("preserves a fresh measured pause as zero rather than the configured fallback", async () => {
    const input = liveSnapshot("rusd-reservoir", { freshnessMode: "unverified",
      redemption: { ...nested, capacityUsd: 0, routeStatus: "paused" },
    }, { fetchedAt: now - 10 });
    const result = await resolveRedemptionCapacity({} as D1Database, "rusd-reservoir",
      { kind: "reserve-sync-metadata", fallbackRatio: 0.0025 }, 1_000, now, { reserveSnapshotMetadata: input });
    expect(result.immediateCapacityUsd).toBe(0);
    expect(result.provider).toBe("reserve-sync-metadata");
    expect(result.routeStatus).toBe("paused");
  });

  it("retains a documented fallback and the actual nested rejection cause", async () => {
    const input = liveSnapshot("rusd-reservoir", { freshnessMode: "unverified",
      redemption: { ...nested, sourceTimestamp: now - 172_801 },
    }, { fetchedAt: now - 10 });
    const result = await resolveRedemptionCapacity({} as D1Database, "rusd-reservoir",
      { kind: "reserve-sync-metadata", fallbackRatio: 0.0025, confidence: "documented-bound" }, 1_000, now,
      { reserveSnapshotMetadata: input });
    expect(result.immediateCapacityUsd).toBe(2.5);
    expect(result.capacityConfidence).toBe("documented-bound");
    expect(result.capacityRejectionReason).toBe("stale-source-timestamp");
    expect(result.consumedReserveCapacity).toBe(false);
    expect(result.capacityKind).toBeUndefined();
  });

  it.each([
    ["dllr-sovryn", { ...nested, capacityUsd: undefined }, "redeemable-capacity-unobserved"],
    ["srusde-strata", { ...nested, outputAssetKeys: undefined }, "route-output-identity-unobserved"],
    ["usdr-rise", { ...nested, outputAssetKeys: ["m-m0"] }, "route-output-identity-unobserved"],
    ["dusd-dialectic", { ...nested, sourceTimestamp: now - 172_801 }, "stale-source-timestamp"],
    ["eearn-ember", { ...nested, settlementBoundUnproven: true }, "settlement-bound-unproven"],
  ] as const)("publishes %s missing measurement cause %s honestly", async (stablecoinId, redemption, cause) => {
    const input = liveSnapshot(stablecoinId, { freshnessMode: "not-applicable", redemption }, { fetchedAt: now - 10 });
    const result = await resolveRedemptionCapacity({} as D1Database, stablecoinId,
      { kind: "reserve-sync-metadata" }, 1_000, now, { reserveSnapshotMetadata: input });
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.scoringCapacityUsd).toBeNull();
    expect(result.capacityConfidence).toBe("heuristic");
    expect(result.capacityRejectionReason).toBe(cause);
  });

  it.each(["config-mismatch", "inconsistent-snapshot", "stale"] as const)(
    "preserves snapshot rejection %s instead of replacing it with a missing amount", async (reason) => {
      const input = baseSnapshot({ freshnessMode: "not-applicable", redemption: nested });
      input.admission = { eligible: false, reasons: [reason], freshness: null };
      const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity",
        { kind: "reserve-sync-metadata" }, 1_000, now, { reserveSnapshotMetadata: input });
      expect(result.capacityRejectionReason).toBe(reason);
      expect(result.capacityConfidence).toBe("heuristic");
      expect(result.consumedReserveCapacity).not.toBe(true);
    },
  );

  it.each(["onyc-onre", "nusd-neutrl"])("retains registered %s unquantified capacity without execution evidence", async (id) => {
    const config = getRedemptionBackstopConfig(id);
    expect(config).not.toBeNull();
    const result = await resolveRedemptionCapacity({} as D1Database, id, config!.capacityModel, 1_000_000, now);
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.scoringCapacityUsd).toBeNull();
    expect(result.eventualCapacityUsd).toBeNull();
    expect(result.resolutionState).toBe("missing-capacity");
  });
});

describe("async settlement flag survives every reserve capacity branch", () => {
  it.each([
    { status: "open", amount: 100, model: { kind: "reserve-sync-metadata" as const }, state: "missing-capacity", capacity: null },
    { status: "unknown", amount: 100, model: { kind: "reserve-sync-metadata" as const }, state: "missing-capacity", capacity: null },
    { status: "paused", amount: 0, model: { kind: "reserve-sync-metadata" as const }, state: "resolved", capacity: 0 },
    { status: "paused", amount: 100, model: { kind: "reserve-sync-metadata" as const }, state: "missing-capacity", capacity: null },
    { status: "paused", amount: undefined, model: { kind: "reserve-sync-metadata" as const, fallbackRatio: 0.1 }, state: "missing-capacity", capacity: null },
    { status: "unknown", amount: undefined, model: { kind: "reserve-sync-metadata" as const, fallbackRatio: 0.1 }, state: "missing-capacity", capacity: null },
    { status: "unknown", amount: undefined, model: { kind: "reserve-sync-metadata" as const, fallbackUsd: 50 }, state: "missing-capacity", capacity: null },
    { status: "unknown", amount: undefined, model: { kind: "reserve-sync-metadata" as const }, state: "missing-capacity", capacity: null },
  ])("retains settlement guard for $status/$amount/$capacity", async ({ status, amount, model, state, capacity }) => {
    const input = redemptionSnapshot({ capacityUsd: amount, settlementBoundUnproven: true,
        capacityKind: "live-queue", freshnessKind: "same-run-onchain",
        routeStatus: status, routeStatusSource: "onchain" });
    const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity", model, 1_000, now,
      { reserveSnapshotMetadata: input });
    expect(result.resolutionState).toBe(state);
    expect(result.immediateCapacityUsd).toBe(capacity);
    expect(result.settlementBoundUnproven).toBe(true);
    if (result.capacityProfile) expect(result.capacityProfile.settlementBoundUnproven).toBe(true);
    if (state === "missing-capacity") {
      expect(result.capacityProfile?.scoringUsd).toBeNull();
      expect(result.capacityRejectionReason).toBe("settlement-bound-unproven");
    }
  });
});

describe("registered executable observer dispatch", () => {
  it.each([null, 1_000_000_000])("cannot fill absent USDfr executable observation from supply/reserves (%s)", async (supplyUsd) => {
    const stablecoinId = "usdfr-forest-road";
    const config = getRedemptionBackstopConfig(stablecoinId);
    expect(config?.capacityModel.kind).toBe("executable-observer");
    if (!config || config.capacityModel.kind !== "executable-observer") throw new Error("USDfr executable route must be registered");
    const db = { prepare: () => { throw new Error("Executable observer must not borrow reserve capacity"); } } as unknown as D1Database;
    const result = await resolveRedemptionCapacity(db, stablecoinId, config.capacityModel, supplyUsd, now, {
      reserveSnapshotMetadata: liveSnapshot(stablecoinId, {
        freshnessMode: "not-applicable",
        redemption: { capacityUsd: 500_000_000, capacityKind: "live-direct", freshnessKind: "same-run-onchain" },
      }, { fetchedAt: now - 10 }),
    });
    expect(result.resolutionState).toBe("missing-capacity");
    expect(result.capacityConfidence).toBe("heuristic");
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.immediateCapacityRatio).toBeNull();
    expect(result.scoringCapacityUsd).toBeNull();
    expect(result.scoringCapacityRatio).toBeNull();
    expect(result.eventualCapacityUsd ?? null).toBeNull();
  });

  it.each([
    ["receipt guard failed", null],
    ["output unvalued", null],
    ["funded receipt valued", 1_000],
  ] as const)("keeps apyUSD %s separate from generic asynchronous idle cash", async (scenario, eventualCapacityUsd) => {
    const stablecoinId = "apyusd-apyx";
    const config = getRedemptionBackstopConfig(stablecoinId)!;
    const result = await resolveRedemptionCapacity({} as D1Database, stablecoinId, config.capacityModel, 10_000, now, {
      reserveSnapshotMetadata: liveSnapshot(stablecoinId, {
        freshnessMode: "not-applicable",
        redemption: {
          capacityUsd: 500_000_000,
          capacityKind: "live-direct-bounded",
          freshnessKind: "same-run-onchain",
          outputAssetKeys: ["apxusd-apyx"],
          settlementBoundUnproven: true,
        },
      }, { fetchedAt: now - 10 }),
      executableRedemptionObservation: scenario === "receipt guard failed" ? null : {
        capacityRaw: 1_000n * 10n ** 18n,
        capacitySource: "apyusd-funded-unlock-receipt",
        capacityState: "measured",
        underlyingDecimals: 18,
        outputAssetKeys: ["apxusd-apyx"],
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        blockNumber: 26_142_848,
        sourceTimestamp: now,
        sourceUrls: ["https://docs.apyx.fi/product-overview/apyusd-overview"],
        routeStatus: "open",
        routeStatusSource: "onchain",
        routeStatusReason: "Funded receipt claim guards admitted",
        holderEligibility: "whitelisted-primary",
        settlementDelaySec: 259_200,
        feeBps: 10,
        allInFeeBps: 12,
        diagnostics: {},
      },
      executableObserverValuation: scenario === "output unvalued" ? null : {
        outputAssetKey: "apxusd-apyx",
        priceUsd: 1,
        observedAt: now,
      },
    });
    expect(result.provider).toBe("executable-observer");
    expect(result.immediateCapacityUsd).toBeNull();
    expect(result.immediateCapacityRatio).toBeNull();
    expect(result.scoringCapacityUsd).toBeNull();
    expect(result.scoringCapacityRatio).toBeNull();
    expect(result.eventualCapacityUsd).toBe(eventualCapacityUsd);
    expect(result.consumedReserveCapacity).not.toBe(true);
    if (eventualCapacityUsd === null) {
      expect(result.capacityRejectionReason).toBe(
        scenario === "output unvalued" ? "output-valuation-unobserved" : "redeemable-capacity-unobserved",
      );
    }
  });
});

describe("configured fallback cannot rescue adverse live routes", () => {
  it.each(["paused", "degraded", "cohort-limited", "unknown"])("withholds fallback after non-allowlisted degraded %s", async (routeStatus) => {
    const input = liveSnapshot("lusd-liquity", { freshnessMode: "not-applicable",
      redemption: { capacityUsd: 100, capacityKind: "live-direct", freshnessKind: "same-run-onchain",
        routeStatus, routeStatusSource: "onchain", dailyLimitUsd: 5 },
    }, { fetchedAt: now - 60, syncStatus: "degraded" });
    for (const model of [
      { kind: "reserve-sync-metadata", fallbackRatio: 0.1 },
      { kind: "reserve-sync-metadata", fallbackUsd: 50 },
    ] as const) {
      const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity", model, 1_000, now,
        { reserveSnapshotMetadata: input });
      expect(result.resolutionState).toBe("missing-capacity");
      expect(result.immediateCapacityUsd).toBeNull();
      expect(result.scoringCapacityUsd).toBeNull();
      expect(result.capacityConfidence).toBe("heuristic");
      expect(result.routeStatus).toBe(routeStatus);
      expect(result.consumedReserveRouteStatus).toBe(true);
    }
  });

  it("retains a limiting daily cap when rejected positive telemetry uses a documented fallback", async () => {
    const input = liveSnapshot("lusd-liquity", { freshnessMode: "not-applicable",
      redemption: { capacityUsd: 100, capacityKind: "live-direct", freshnessKind: "same-run-onchain",
        routeStatus: "open", routeStatusSource: "onchain", dailyLimitUsd: 5 },
    }, { fetchedAt: now - 60, syncStatus: "degraded" });
    const result = await resolveRedemptionCapacity({} as D1Database, "lusd-liquity",
      { kind: "reserve-sync-metadata", fallbackRatio: 0.1, confidence: "documented-bound" }, 1_000, now,
      { reserveSnapshotMetadata: input });
    expect(result.scoringCapacityUsd).toBe(5);
    expect(result.capacityConfidence).toBe("documented-bound");
    expect(result.dailyLimitUsd).toBe(5);
  });
});

const rd2Now = Date.UTC(2026, 9, 12, 12) / 1_000;
const supplyUsd = 100_000_000;
const db = {} as D1Database;
const eventualClaims = [
  ["eurw-newrails", "institutional-eligible"],
  ["usdsm-stable-mint", "institutional-eligible"],
  ["usdu-universal", "allowlisted"],
  ["zaru-blocktower", "allowlisted"],
] as const;

function fixedInput(row: RedemptionBackstopEntry, clockSec = rd2Now): ReportCardsFixedInput {
  return {
    clockSec,
    dexGenerationId: "dex-liquidity-rd2",
    redemptionGenerationId: "redemption-backstops-rd2",
    dexLiqMap: {},
    redemptionBackstopMap: { [row.stablecoinId]: row },
    pegDataById: {},
  } as unknown as ReportCardsFixedInput;
}

async function resolve(id: string, supply: number | null = supplyUsd, clockSec = rd2Now) {
  const config = getRedemptionBackstopConfig(id)!;
  const capacity = await resolveRedemptionCapacity(db, id, config.capacityModel, supply, clockSec);
  const row = makeSupplyFullRedemption({
    stablecoinId: id,
    updatedAt: clockSec,
    ...capacity,
    routeFamily: config.routeFamily,
    accessModel: config.accessModel,
    holderEligibility: config.holderEligibility,
    settlementModel: config.settlementModel,
    executionModel: config.executionModel,
    outputAssetType: config.outputAssetType,
    feeBps: resolveV9RedemptionRouteCostBpsAtNotional(config, 5_000_000),
    feeConfidence: resolveFeeConfidence(config.costModel),
    feeModelKind: resolveFeeModelKind(config.costModel),
    capacityProfile: capacity.capacityProfile && { ...capacity.capacityProfile, modeledExitSizeUsd: 5_000_000 },
    docs: { ...config.docs![0], reviewedAt: config.reviewedAt },
  });
  return { config, capacity, row };
}

function assertConsumerGaps(row: RedemptionBackstopEntry, clockSec = rd2Now) {
  const assetId = row.stablecoinId;
  const draft = makeV9FixedInput({ assetId, clockSec });
  draft.redemptionBackstopMap = { [assetId]: row };
  draft.redemptionStale = false;
  draft.redemptionGenerationId = "redemption:rd2";
  draft.inputFreshness.redemptionBackstops = { updatedAt: clockSec, ageSeconds: 0, stale: false };
  const fixed = rebuildFixed(draft);
  const extension = structuredClone(makeV9Extension({ assetId, clockSec, registryFingerprint: fixed.registryFingerprint }));
  extension.assets[0]!.routeReviews = buildSafetyScoreV9RouteReviews(fixed, assetId);
  extension.assets[0]!.retainedRoutes = buildSafetyScoreV9RetainedRedemptionRoutes(fixed, assetId);
  const asset = compileSafetyScoreV9FactSetFromFixedInput(fixed, extension).assets[0]!;
  const redemptionRoutes = asset.exitRoutes.filter((route) => route.lane === "redemption");
  expect(redemptionRoutes).toHaveLength(1);
  for (const factor of ["capacity", "settlement", "cost"] as const) {
    expect(redemptionRoutes[0]!.factorStatuses[factor]?.observationState).toBe("missing");
  }
  expect(redemptionRoutes[0]!.capacityCurve).toEqual([]);
  expect(redemptionRoutes[0]!.request).toBeNull();
  expect(redemptionRoutes[0]).toMatchObject({
    status: { observationState: "missing" }, coverageClass: "diagnostic", scoreEligible: false,
  });
  const evaluated = evaluateV9Exit({
    circulatingUsd: asset.supply.circulatingUsd,
    routes: redemptionRoutes.map(projectV9ExitEvaluationRoute),
    gaps: asset.gaps,
  }, V9_CANDIDATE_POLICY_V1);
  expect(evaluated.primaryRouteKey).toBeNull();
  expect(evaluated.diversificationRouteKey).toBeNull();
}

describe("RD2 legal entitlement remains eventual diagnostic evidence", () => {
  it.each([
    ["fusd-finchain", "usdt-tether"],
    ["usdk-kast", "m-m0"],
  ])("preserves %s's reviewed token endpoint through the real producer and Safety review", async (id, outputId) => {
    const config = getRedemptionBackstopConfig(id)!;
    const row = await buildRedemptionBackstopEntry(
      mockD1Strict([]), id, config, supplyUsd, null, rd2Now,
      { reserveSnapshotMetadata: null, exitExecutionReviews: [] },
    );
    expect(row.outputAssetType).toBe("stable-single");
    expect(row.immediateCapacityUsd).toBeNull();
    expect(row.capacityProfile?.scoringUsd).toBeNull();
    const observation = row.capacityProfile?.exitRouteObservations?.[0] ??
      deriveSupplyModelExitRouteObservation(row, rd2Now, undefined, config);
    expect(observation?.output).toEqual({ kind: "tracked-stablecoin", trackedAssetIds: [outputId] });
    const fixed = fixedInput(row);
    const unpriced = buildSafetyScoreV9RouteReviews(fixed, id);
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]!.output).toEqual({
      kind: "tracked-stablecoin", assetKeys: [outputId], basketWeights: [], valuation: null,
    });
    fixed.pegDataById[outputId] = {
      ...makeV9FixedInput({ assetId: outputId, clockSec: rd2Now }).pegDataById[outputId]!,
      currentDeviationBps: -100, pegCurrency: "USD", priceObservedAt: rd2Now,
    };
    const priced = buildSafetyScoreV9RouteReviews(fixed, id);
    expect(priced[0]!.output).toMatchObject({
      kind: "tracked-stablecoin", assetKeys: [outputId],
      valuation: { referenceAssetKey: outputId },
    });
    expect(priced[0]!.output?.assetKeys).not.toContain("fiat:USD");
  });

  it("retains Noble's reviewed wM endpoint without fabricating a funded quote or USDC payout", async () => {
    const id = "usdn-noble";
    const config = getRedemptionBackstopConfig(id)!;
    const row = await buildRedemptionBackstopEntry(
      mockD1Strict([]), id, config, supplyUsd, null, rd2Now,
      { reserveSnapshotMetadata: null, exitExecutionReviews: [] },
    );
    expect(config.outputAssets).toEqual(["wm-m0"]);
    expect(config.capacityModel).toEqual({ kind: "unquantified" });
    expect(row).toMatchObject({ outputAssetType: "stable-single", resolutionState: "missing-capacity", immediateCapacityUsd: null });
    expect(row.capacityProfile?.scoringUsd).toBeNull();
    expect(row.capacityProfile?.eventualUsd).toBeNull();
    expect(buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput(row), id)).toEqual([]);
    expect(buildSafetyScoreV9RouteReviews(fixedInput(row), id)).toEqual([]);
  });

  it("withdraws only the reviewed ordinary YieldFi yUSD channel even with retained positive telemetry", () => {
    const id = "yusd-yieldfi";
    const config = getRedemptionBackstopConfig(id)!;
    const profile = {
      scoringUsd: 10_000_000, scoringHorizon: "immediate" as const,
      capacityProfileConfidence: "documented-bound" as const, modeledExitSizeUsd: 5_000_000,
    };
    const observation = buildRedemptionExitRouteObservation({
      stablecoinId: id, config, capacityProfile: profile,
      scoringCapacityUsd: 10_000_000, supplyUsd, routeStatus: "suspended",
      resolutionState: "resolved", sourceMode: "static", capacityConfidence: "documented-bound",
      resolvedFeeBps: 0, now: rd2Now,
    })!;
    expect(observation.scoreEligible).toBe(false);
    const row = makeSupplyFullRedemption({
      stablecoinId: id, updatedAt: rd2Now, routeFamily: config.routeFamily,
      accessModel: config.accessModel, settlementModel: config.settlementModel,
      executionModel: config.executionModel, routeStatus: "suspended",
      capacityProfile: { ...profile, exitRouteObservations: [observation] },
      docs: { ...config.docs![0], reviewedAt: config.reviewedAt },
    });
    const reviews = buildSafetyScoreV9RouteReviews(fixedInput(row), id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      routeId: "redemption:yusd-yieldfi:stablecoin-redeem",
      coverageClass: "diagnostic", physicalResourceKeys: [],
      routeSuspension: { routeId: "redemption:yusd-yieldfi:stablecoin-redeem", reviewedAt: "2026-10-11" },
    });
    const draft = makeV9FixedInput({ assetId: id, clockSec: rd2Now });
    draft.redemptionBackstopMap = { [id]: row };
    draft.redemptionStale = false;
    draft.redemptionGenerationId = "redemption:wave-g";
    draft.inputFreshness.redemptionBackstops = { updatedAt: rd2Now, ageSeconds: 0, stale: false };
    const fixed = rebuildFixed(draft);
    const extension = structuredClone(makeV9Extension({ assetId: id, clockSec: rd2Now, registryFingerprint: fixed.registryFingerprint }));
    extension.assets[0]!.routeReviews = buildSafetyScoreV9RouteReviews(fixed, id);
    const asset = compileSafetyScoreV9FactSetFromFixedInput(fixed, extension).assets[0]!;
    const evaluated = evaluateV9Exit({
      circulatingUsd: asset.supply.circulatingUsd,
      routes: asset.exitRoutes.filter((route) => route.lane === "redemption").map(projectV9ExitEvaluationRoute),
    }, V9_CANDIDATE_POLICY_V1);
    expect(evaluated.primaryRouteKey).toBeNull();
    expect(evaluated.diversificationRouteKey).toBeNull();
    const withIndependentDex = evaluateV9Exit({
      circulatingUsd: asset.supply.circulatingUsd,
      routes: asset.exitRoutes.map(projectV9ExitEvaluationRoute),
    }, V9_CANDIDATE_POLICY_V1);
    expect(withIndependentDex.primaryRouteKey).toMatch(/^dex:/);
  });

  it("keeps unavailable wave-G capacity absent despite documented holder access and outputs", async () => {
    for (const id of ["mantrausd-mantra", "usdxl-last", "usdm-moneta", "iusd-initia"]) {
      const { capacity, row } = await resolve(id);
      expect(capacity).toMatchObject({
        resolutionState: "missing-capacity",
        immediateCapacityUsd: null, scoringCapacityUsd: null, eventualCapacityUsd: null,
      });
      expect(buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput(row), id)).toEqual([]);
    }
  });

  it.each(["usdv-solomon-v2", "bnusd-balanced"])(
    "does not create retained routes for the unconfigured %s composite path",
    (id) => {
      expect(getRedemptionBackstopConfig(id)).toBeNull();
      const fixed = { ...fixedInput(makeSupplyFullRedemption()), redemptionBackstopMap: {} };
      expect(buildSafetyScoreV9RetainedRedemptionRoutes(fixed, id)).toEqual([]);
      expect(buildSafetyScoreV9RouteReviews(fixed, id)).toEqual([]);
    },
  );

  it.each(eventualClaims)("documents %s without immediate/scoring promotion or broader holder access", async (id, holderAccess) => {
    // Current terms must admit at their real review date, never the older fixture clock.
    const termsDate = getRedemptionBackstopConfig(id)!.v9RouteReviewTerms?.reviewedAt;
    const clockSec = termsDate ? Math.max(rd2Now, Date.parse(termsDate) / 1000 + 86400) : rd2Now;
    const { capacity, row } = await resolve(id, supplyUsd, clockSec);
    expect(capacity).toMatchObject({
      eventualCapacityUsd: supplyUsd,
      eventualCapacityRatio: 1,
      immediateCapacityUsd: null,
      immediateCapacityRatio: null,
      scoringCapacityUsd: null,
      scoringCapacityRatio: null,
      capacityConfidence: "documented-bound",
      capacitySemantics: "eventual-only",
      capacityProfile: { eventualUsd: supplyUsd, immediateUsd: null, scoringUsd: null, scoringHorizon: "eventual" },
    });
    const retained = buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput(row, clockSec), id);
    expect(retained).toHaveLength(1);
    expect(retained[0]!.observation).toMatchObject({ routeFamily: "eventual-redemption", scoreEligible: false });
    expect(buildSafetyScoreV9RouteReviews(fixedInput(row, clockSec), id)).toMatchObject([
      { capacityScoringHorizon: "eventual", holderAccess, settlementSlaSec: null },
    ]);
    // A sourced eventual entitlement is not executable capacity at the
    // stress request; its synthetic supply-sized curve remains uncredited.
    assertConsumerGaps(row, clockSec);
    for (const routeStatus of ["suspended", "unknown"] as const) {
      expect(deriveSupplyModelExitRouteObservation({ ...row, routeStatus }, clockSec)).toBeNull();
    }
  });

  it.each(eventualClaims)("leaves %s missing-cache instead of inventing zero when supply is unavailable", async (id) => {
    const { capacity, row } = await resolve(id, null);
    expect(capacity).toMatchObject({ resolutionState: "missing-cache", immediateCapacityUsd: null, scoringCapacityUsd: null });
    expect(capacity.eventualCapacityUsd).toBeUndefined();
    expect(buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput(row), id)).toEqual([]);
  });

  it.each(["xgz-goldzip", "stbt-matrixdock", "gldy-streamex"])(
    "does not convert %s supply/backing/token quantities into executable or eventual USD", async (id) => {
      for (const supply of [null, supplyUsd]) {
        const { capacity, row } = await resolve(id, supply);
        expect(capacity).toMatchObject({
          resolutionState: "missing-capacity", immediateCapacityUsd: null, immediateCapacityRatio: null,
          scoringCapacityUsd: null, scoringCapacityRatio: null, eventualCapacityUsd: null, eventualCapacityRatio: null,
        });
        expect(buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput(row), id)).toEqual([]);
      }
    },
  );

  it.each(["pyusdx-moonpay", "oned-gennius", "mxnt-tether"])(
    "does not promote %s from conditional, historical, different-product or account-conversion context", async (id) => {
      const { capacity, row } = await resolve(id);
      expect(capacity).toMatchObject({ capacityConfidence: "heuristic", immediateCapacityUsd: null, scoringCapacityUsd: null });
      expect(buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput(row), id)).toEqual([]);
    },
  );
});

describe("RD2 issuer-fee and output boundaries", () => {
  // A captured positive capacity point is deliberately retained as diagnostic evidence.
  // It cannot erase current missing-factor reviews or certify an alternative payout.
  async function captured(id: string, clockSec = rd2Now) {
    const { config, row } = await resolve(id, supplyUsd, clockSec);
    if (!row.capacityProfile) throw new Error("Expected configured route capacity profile");
    const observation = buildRedemptionExitRouteObservation({
      stablecoinId: id, config, capacityProfile: { scoringUsd: supplyUsd, scoringHorizon: "immediate", capacityProfileConfidence: row.capacityConfidence, modeledExitSizeUsd: 5_000_000 },
      scoringCapacityUsd: supplyUsd, supplyUsd, routeStatus: "open", resolutionState: "resolved", sourceMode: "static",
      capacityConfidence: row.capacityConfidence, resolvedFeeBps: row.feeBps, now: clockSec,
    })!;
    const capturedRow = { ...row, capacityProfile: { ...row.capacityProfile, exitRouteObservations: [observation] } };
    assertConsumerGaps(capturedRow, clockSec);
    return { config, observation, reviews: buildSafetyScoreV9RouteReviews(fixedInput(capturedRow, clockSec), id) };
  }

  it("publishes MoonPay's zero issuer fee without an all-in cost bound or downstream-holder entitlement", async () => {
    const { config, observation, reviews } = await captured("pyusdx-moonpay");
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config, 1_000_000)).toBe(0);
    expect(observation).toMatchObject({ scoreEligible: false, output: { kind: "tracked-stablecoin", trackedAssetIds: ["pyusd-paypal"] } });
    expect(reviews).toMatchObject([{ holderAccess: "allowlisted", settlementSlaSec: null }]);
  });

  it("does not turn GLDY's secondary-source fee or secondary liquidity into a funded USD redemption", async () => {
    const { config, observation, reviews } = await captured("gldy-streamex");
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config, 1_000_000)).toBeNull();
    expect(observation).toMatchObject({
      scoreEligible: false,
      output: { kind: "unresolved-asset", assetKeys: ["fiat:USD", "stablecoin:identity-unspecified", "physical:XAU"] },
    });
    expect(reviews).toMatchObject([{ settlementSlaSec: null }]);
  });

  it("retains GoldZip physical delivery without inventing USD proceeds or free delivery", async () => {
    // Admit the current October 20 source review only after its reviewed UTC day ends.
    const { config, observation, reviews } = await captured("xgz-goldzip", Date.UTC(2026, 9, 21, 12) / 1_000);
    expect(observation).toMatchObject({
      scoreEligible: false, output: { kind: "physical-commodity-delivery", assetKeys: ["commodity:xau"], sameNotionalEligible: false },
    });
    expect(reviews).toMatchObject([{ settlementSlaSec: null }]);
    expect(resolveFeeModelKind(config.costModel)).toBe("documented-variable");
    expect(config.capacityModel).toEqual({ kind: "unquantified" });
    expect(config.physicalToUsd).toBeUndefined();
    expect(config.outputAssets).toBeUndefined();
    for (const notional of [1_000, 1_000_000, 25_000_000]) {
      expect(resolveV9RedemptionRouteCostBpsAtNotional(config, notional)).toBeNull();
    }
  });
});

const observerNow = 1_791_155_000;
const measuredModel = {
  kind: "executable-observer", observerId: "usdfr-par-controller", capacityUse: "measured",
  requiredOutputAssetKeys: ["usdc-circle"],
} satisfies Extract<RedemptionCapacityModel, { kind: "executable-observer" }>;
const observation: ExecutableRedemptionObservation = {
  capacityRaw: 500_000_000n, capacitySource: "forest-road-controller", capacityState: "measured",
  outputAssetKeys: ["usdc-circle"], underlyingDecimals: 6, capacityKind: "live-direct-bounded",
  freshnessKind: "same-run-onchain", routeStatus: "open", routeStatusSource: "onchain",
  routeStatusReason: "Pinned controller route", holderEligibility: "any-holder", feeBps: 0,
  allInFeeBps: 1, settlementDelaySec: 0, blockNumber: 26_143_056,
  sourceTimestamp: observerNow, sourceUrls: ["https://www.usdfr.com/"], diagnostics: {},
};
function context(overrides: Partial<ExecutableRedemptionObservation> = {}): CapacityResolverContext {
  return { db: mockD1Strict([]), stablecoinId: "usdfr-forest-road", supplyUsd: 1_000, now: observerNow,
    options: { executableRedemptionObservation: { ...observation, ...overrides },
      executableObserverValuation: { outputAssetKey: "usdc-circle", priceUsd: 0.98, observedAt: observerNow } } };
}

describe("standalone executable observer capacity admission", () => {
  it("never borrows decoy reserve capacity or supply when the registered direct observer is absent", () => {
    const model = getRedemptionBackstopConfig("usdfr-forest-road")!.capacityModel;
    if (model.kind !== "executable-observer") throw new Error("Expected direct observer configuration");
    const input = context();
    input.options.executableRedemptionObservation = null;
    input.options.reserveSnapshotMetadata = {
      metadata: { redemption: { capacityUsd: 9_000_000 } },
    } as CapacityResolverContext["options"]["reserveSnapshotMetadata"];
    expect(resolveExecutableObserverCapacity(model, input)).toMatchObject({
      immediateCapacityUsd: null, scoringCapacityUsd: null, eventualCapacityUsd: null,
    });
  });
  it("keeps APY's funded receipt bound queued rather than immediate same-notional capacity", () => {
    const model = getRedemptionBackstopConfig("apyusd-apyx")!.capacityModel;
    if (model.kind !== "executable-observer") throw new Error("Expected direct observer configuration");
    const input = context({ outputAssetKeys: ["apxusd-apyx"], settlementDelaySec: 20 * 86400 });
    input.stablecoinId = "apyusd-apyx";
    input.options.executableObserverValuation = { outputAssetKey: "apxusd-apyx", priceUsd: 0.98, observedAt: observerNow };
    expect(resolveExecutableObserverCapacity(model, input)).toMatchObject({
      immediateCapacityUsd: null, scoringCapacityUsd: null, eventualCapacityUsd: 490,
      capacityConfidence: "documented-bound", capacitySemantics: "eventual-only",
      capacityProfile: { scoringHorizon: "queued", scoringUsd: null, eventualUsd: 490 },
    });
    input.options.executableObserverValuation = null;
    expect(resolveExecutableObserverCapacity(model, input).eventualCapacityUsd).toBeNull();
    input.options.executableObserverValuation = { outputAssetKey: "apxusd-apyx", priceUsd: 0.98, observedAt: observerNow };
    input.options.executableRedemptionObservation = { ...input.options.executableRedemptionObservation!, allInFeeBps: null };
    expect(resolveExecutableObserverCapacity(model, input).eventualCapacityUsd).toBeNull();
  });
  it("values exact native output at the admitted generation price and clamps only after admission", () => {
    const admitted = resolveExecutableObserverCapacity(measuredModel, context());
    expect(admitted).toMatchObject({ immediateCapacityUsd: 490, immediateCapacityRatio: 0.49,
      scoringCapacityUsd: 490, capacityConfidence: "live-direct", sourceMode: "dynamic", provider: "executable-observer" });
    const capped = context(); capped.supplyUsd = 100;
    expect(resolveExecutableObserverCapacity(measuredModel, capped).immediateCapacityUsd).toBe(100);
  });
  it("distinguishes a measured zero from a placeholder zero", () => {
    expect(resolveExecutableObserverCapacity(measuredModel, context({ capacityRaw: 0n })).scoringCapacityUsd).toBe(0);
    expect(resolveExecutableObserverCapacity(measuredModel, context({ capacityRaw: 0n, capacityState: "unquantified" })).scoringCapacityUsd).toBeNull();
    expect(resolveExecutableObserverCapacity(measuredModel, context({ capacityRaw: 0n, capacityState: "closed", routeStatus: "paused" })).scoringCapacityUsd).toBe(0);
  });
  it("never values diagnostic Lido liquidity even if a producer reports positive raw amounts", () => {
    const diagnostic = { ...measuredModel, observerId: "lido-earnusd-queue", capacityUse: "diagnostic-only" } as const;
    const input = context({ settlementBoundUnproven: true }); input.stablecoinId = "earnusd-lido";
    const result = resolveExecutableObserverCapacity(diagnostic, input);
    expect(result).toMatchObject({ immediateCapacityUsd: null, scoringCapacityUsd: null, eventualCapacityUsd: null,
      capacityConfidence: "heuristic", settlementBoundUnproven: true, routeStatus: "open" });
  });
  it.each([
    { outputAssetKeys: ["usdt-tether"] },
    { sourceTimestamp: observerNow - EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC - 1 },
    { sourceTimestamp: observerNow + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1 },
    { blockNumber: 0 }, { underlyingDecimals: 37 }, { capacityRaw: -1n },
    { feeBps: null, allInFeeBps: null }, { feeBps: 0, allInFeeBps: null },
    { settlementDelaySec: undefined }, { settlementBoundUnproven: true },
  ] satisfies Partial<ExecutableRedemptionObservation>[]) ("withholds unavailable or inadmissible evidence %#", (overrides) => {
    expect(resolveExecutableObserverCapacity(measuredModel, context(overrides)).scoringCapacityUsd).toBeNull();
  });
  it.each([
    { outputAssetKey: "usdt-tether", priceUsd: 1, observedAt: observerNow },
    { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: observerNow - STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC - 1 },
    { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: observerNow + 1 },
    { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: 0 },
    { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: observerNow - 0.5 },
    { outputAssetKey: "usdc-circle", priceUsd: 1, observedAt: Number.NaN },
    { outputAssetKey: "usdc-circle", priceUsd: 0, observedAt: observerNow },
    { outputAssetKey: "usdc-circle", priceUsd: Number.NaN, observedAt: observerNow },
    null,
  ])("withholds mismatched, stale or absent output valuation %#", (valuation) => {
    const input = context(); input.options.executableObserverValuation = valuation;
    expect(resolveExecutableObserverCapacity(measuredModel, input)).toMatchObject({
      scoringCapacityUsd: null, capacityRejectionReason: "output-valuation-unobserved",
      notes: ["output-valuation-unobserved"],
    });
  });
  it.each([null, undefined, Number.NaN, -1, 10_001])("names unavailable all-in execution cost independently (%s)", (allInFeeBps) => {
    expect(RedemptionCapacityRejectionReasonSchema.parse("all-in-cost-unobserved")).toBe("all-in-cost-unobserved");
    expect(resolveExecutableObserverCapacity(measuredModel, context({ allInFeeBps }))).toMatchObject({
      immediateCapacityUsd: null, eventualCapacityUsd: null, scoringCapacityUsd: null,
      capacityRejectionReason: "all-in-cost-unobserved", notes: ["all-in-cost-unobserved"],
    });
  });
  it.each([observerNow, observerNow - 1, observerNow - STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC])(
    "admits fresh positive cached-generation clocks without relabelling them as the run clock (%s)", (observedAt) => {
      const input = context();
      input.options.executableObserverValuation = { outputAssetKey: "usdc-circle", priceUsd: 0.98, observedAt };
      expect(resolveExecutableObserverCapacity(measuredModel, input).scoringCapacityUsd).toBe(490);
    },
  );
  it.each([
    observerNow - EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC,
    observerNow + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC,
  ])("uses shared source-age and source-skew boundaries (%s)", (sourceTimestamp) => {
    expect(resolveExecutableObserverCapacity(measuredModel, context({ sourceTimestamp })).scoringCapacityUsd).toBe(490);
  });
});
