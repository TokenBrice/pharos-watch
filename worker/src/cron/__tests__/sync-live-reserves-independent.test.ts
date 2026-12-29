import { evaluateReserveAttempt } from "../sync-live-reserves-evaluate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { computeLiveReserveConfigFingerprint, LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapters";
import { CONFIGURED_COINS, type ConfiguredCoin } from "../sync-live-reserves-shared";
import type { LiveReserveSnapshotMetadata, ReserveSyncStatus } from "@shared/types/live-reserves";
import { RedemptionHoldBlockedError, RedemptionHoldLimitedError, RedemptionReadUnavailableError, type ReserveAdapterDefinition } from "../reserve-adapters/types";
import { redemptionRouteFingerprint } from "../../lib/redemption-backstop/reserve-reading";
import { PRIOR_REDEMPTION_HOLD_FINGERPRINTS } from "../../lib/redemption-backstop/prior-route-fingerprints";
import { bindReserveRedemption } from "../../lib/redemption-backstop/live-metadata";
import { buildReserveAdapterAttemptChainError } from "../sync-live-reserves-shared";
import { createReserveAdapterRunner, PRIMARY_FALLBACK_USED_WARNING_CODE } from "../reserve-adapter-runner";
import { createAdapterLatencyCollector, syncReserveCoin } from "../sync-live-reserves-core";
import { readRedemptionReserveEvidence } from "../../lib/redemption-backstop/live-metadata";
import { getLatestSuccessfulReserveSnapshotMetadata, getReserveSyncState, computeReserveCompositionOverview, loadFreshIndependentLiveReserveMap, loadReserveSyncStateMap } from "../../lib/live-reserves/store";
import { resolveReserveResult } from "../../lib/live-reserves/store-views";
import { resolveScheduledSlotPolicy } from "../../lib/scheduled-slot-policy";
import { buildDocumentedRedemptionTelemetry } from "../reserve-adapters/redemption";
import { verifiedFreshnessMetadata } from "../reserve-adapters/freshness";
import { runReservePostSyncWatchdog } from "../reserve-post-sync-watchdog";
import {
  mockLiveReserveD1,
  recordOutcomeSafeMock,
  recoverNoCandidateMock,
  shouldAttemptFetchMock,
} from "./live-reserves.test-support";

function configuredCoinWith(adapter: string, warningCode: string) {
  const coin = CONFIGURED_COINS.find((candidate) =>
    candidate.liveReservesConfig?.adapter === adapter
    && candidate.liveReservesConfig.scoring?.allowedDegradedWarningCodes?.includes(warningCode)
  ) as ConfiguredCoin | undefined;
  expect(coin).toBeDefined();
  const db = mockLiveReserveD1();
  return { db, coin };
}

const adapterWarning = (code: string, message: string, severity: "warning" | "info", effect: "info" | "degraded" | "fatal") => ({
  code,
  message,
  severity: severity,
  effect: effect,
});

describe("syncLiveReserves", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  const priorSlices = [{ name: "Prior verified reserves", pct: 100, risk: "low" }];
  afterEach(() => {
    fixtures.closeAll();
    vi.restoreAllMocks();
  });

  function getIndependentConfiguredCoin(): ConfiguredCoin {
    const coin = CONFIGURED_COINS.find((candidate) => {
      const config = candidate.liveReservesConfig;
      if (!config) return false;
      return LIVE_RESERVE_ADAPTER_DEFINITIONS[config.adapter]?.evidenceClass === "independent";
    });
    expect(coin).toBeDefined();
    if (!coin) throw new Error("Missing independent configured live-reserve feed");
    return coin;
  }

  it("rejects an invalid composition before consulting retained redemption evidence", async () => {
    const coin = getIndependentConfiguredCoin();
    const readRetained = vi.fn();
    const decision = await evaluateReserveAttempt({
      coin, adapter: adapterForCoin(coin), previousState: null, readRetained,
      breakerKey: "test", signal: new AbortController().signal, attemptStartedAt: 100, attemptId: "test", durationMs: 9,
      result: { slices: [{ name: "Cash", pct: -1, risk: "low" }] },
    });
    expect(decision).toMatchObject({
      kind: "reject", attemptStatus: "error", reason: "validation-failed", metadata: { durationMs: 9 },
    });
    expect(readRetained).not.toHaveBeenCalled();
  });

  function adapterForCoin(coin: ConfiguredCoin): ReserveAdapterDefinition {
    const definition = LIVE_RESERVE_ADAPTER_DEFINITIONS[coin.liveReservesConfig.adapter];
    const validation = "validation" in definition ? definition.validation : undefined;
    return {
      key: coin.liveReservesConfig.adapter,
      fetch: vi.fn(),
      sourceModel: definition.sourceModel,
      evidenceClass: definition.evidenceClass,
      sharedSourceMode: definition.sharedSourceMode,
      redemptionTelemetry: definition.redemptionTelemetry,
      ...(validation ? { validation } : {}),
    };
  }

  function findSuccessWrite(db: ReturnType<typeof mockLiveReserveD1>) {
    return db.getHistory().find((entry) => (
      entry.sql.includes("UPDATE reserve_sync_state")
      && entry.sql.includes("last_success_at = ?")
    ));
  }

  function bindIncludes(entry: ReturnType<typeof findSuccessWrite>, ...texts: string[]) {
    return entry?.binds.some((bind) => typeof bind === "string" && texts.every((text) => bind.includes(text)));
  }

  function fixtureBreakerKey(coin: ConfiguredCoin) {
    return `live-reserves:${coin.liveReservesConfig.breakerScope ?? coin.liveReservesConfig.adapter}`;
  }

  function syncInputs(db: D1Database, coin: ConfiguredCoin, canFetch = true) {
    return {
      db,
      coin,
      signal: new AbortController().signal,
      adapter: adapterForCoin(coin),
      breakerCanFetch: new Map([[fixtureBreakerKey(coin), canFetch]]),
      d1FinalizeTimeoutMs: 30_000,
      previousState: null,
    };
  }

  function previousSuccess(coin: ConfiguredCoin, lastSuccessAt: number, attemptId: string) {
    return {
      stablecoinId: coin.id,
      adapterKey: coin.liveReservesConfig.adapter,
      breakerKey: fixtureBreakerKey(coin),
      lastAttemptedAt: lastSuccessAt,
      lastSuccessAt,
      lastStatus: "ok" as const,
      warningCount: 0,
      warnings: [],
      lastError: null,
      metadata: {},
      lastAttemptId: attemptId,
      pendingAttemptId: null,
      lastSuccessAttemptId: attemptId,
    };
  }

  function buildPreviousLiveReserveRows(args: {
    coin: ConfiguredCoin;
    lastStatus: ReserveSyncStatus;
    lastAttemptedAt: number;
    lastSuccessAt: number;
    lastError?: string | null;
    failureCategory?: string;
  }) {
    const adapterDefinition = LIVE_RESERVE_ADAPTER_DEFINITIONS[args.coin.liveReservesConfig.adapter];
    const lastSuccessAttemptId = `${args.coin.id}:previous-success`;
    return {
      syncState: {
        stablecoin_id: args.coin.id,
        adapter_key: args.coin.liveReservesConfig.adapter,
        breaker_key: `live-reserves:${args.coin.liveReservesConfig.breakerScope ?? args.coin.liveReservesConfig.adapter}`,
        last_attempted_at: args.lastAttemptedAt,
        last_success_at: args.lastSuccessAt,
        last_status: args.lastStatus,
        warning_count: 0,
        warnings: null,
        last_error: args.lastError ?? null,
        metadata: JSON.stringify(args.failureCategory ? { failureCategory: args.failureCategory } : {}),
        last_attempt_id: `${args.coin.id}:latest-attempt`,
        pending_attempt_id: null,
        last_success_attempt_id: lastSuccessAttemptId,
      },
      composition: {
        stablecoin_id: args.coin.id,
        slices: JSON.stringify([{ name: "Prior verified reserves", pct: 100, risk: "low" }]),
        fetched_at: args.lastSuccessAt,
        source: args.coin.liveReservesConfig.adapter,
        attempt_id: lastSuccessAttemptId,
        metadata: JSON.stringify({ freshnessMode: "verified", sourceTimestamp: args.lastSuccessAt }),
        warning_count: 0,
        warnings: null,
        adapter_source_model: adapterDefinition.sourceModel,
        adapter_evidence_class: adapterDefinition.evidenceClass,
        config_fingerprint: computeLiveReserveConfigFingerprint(args.coin.liveReservesConfig),
      },
    };
  }

  function dbWithPreviousLiveReserveRows(rows: ReturnType<typeof buildPreviousLiveReserveRows>) {
    const { sqlite, db } = fixtures.open();
    for (const [table, row] of [
      ["reserve_sync_state", rows.syncState],
      ["reserve_composition", rows.composition],
    ] as const) {
      const columns = Object.keys(row);
      sqlite.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...Object.values(row));
    }
    return db;
  }

  function dbWithPriorSuccess(coin: ConfiguredCoin, at: number) {
    return dbWithPreviousLiveReserveRows(buildPreviousLiveReserveRows({
      coin, lastStatus: "ok", lastAttemptedAt: at, lastSuccessAt: at,
    }));
  }

  async function expectFailureAttemptDoesNotRewriteLastSuccess(args: {
    coin: ConfiguredCoin;
    error: Error;
    previousLastSuccessAt: number;
    previousLastSuccessAttemptId: string;
  }) {
    const db = dbWithPriorSuccess(args.coin, args.previousLastSuccessAt);
    const result = await syncReserveCoin({
      ...syncInputs(db, args.coin),
      runAdapter: async () => {
        throw args.error;
      },
      previousState: previousSuccess(args.coin, args.previousLastSuccessAt, args.previousLastSuccessAttemptId),
    });

    expect(result.status).toBe("failed");
    const persisted = await db.prepare("SELECT last_success_at, last_success_attempt_id FROM reserve_sync_state WHERE stablecoin_id = ?")
      .bind(args.coin.id).first();
    expect(persisted).toEqual({
      last_success_at: args.previousLastSuccessAt,
      last_success_attempt_id: args.previousLastSuccessAttemptId,
    });
    return db;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    shouldAttemptFetchMock.mockResolvedValue(true);
    recordOutcomeSafeMock.mockResolvedValue(undefined);
    recoverNoCandidateMock.mockClear();
  });

  it.each([
    ["keeps recent prior reserve detail visible after a network failure while marking current sync error",
      60, "fetch failed: network unreachable", "network"],
    ["keeps recent prior reserve detail visible after an upstream HTTP failure while marking current sync error",
      90, "HTTP 503 from reserve source", "upstream-http"],
  ] as const)("%s", async (_name, ageMinutes, lastError, failureCategory) => {
    const now = 1_900_000_000;
    const coin = getIndependentConfiguredCoin();
    const lastSuccessAt = now - ageMinutes * 60;
    const db = await expectFailureAttemptDoesNotRewriteLastSuccess({
      coin,
      error: new Error(lastError),
      previousLastSuccessAt: lastSuccessAt,
      previousLastSuccessAttemptId: `${coin.id}:previous-success`,
    });

    const resolved = await resolveReserveResult(db, coin.id, now);

    expect(resolved?.mode).toBe("live");
    expect(resolved?.reserves).toEqual(priorSlices);
    expect(resolved?.sync).toMatchObject({
      enabled: true,
      status: "error",
      stale: false,
      lastSuccessAt,
      lastError,
      failureCategory,
    });
  });

  it("keeps the fresh prior snapshot scoring after a parser or validation failure", async () => {
    const now = 1_900_000_000;
    const coin = getIndependentConfiguredCoin();
    const lastSuccessAt = now - 30 * 60;
    const db = dbWithPriorSuccess(coin, lastSuccessAt);
    const previousLastSuccessAttemptId = `${coin.id}:previous-success`;
    const result = await syncReserveCoin({
      ...syncInputs(db, coin),
      runAdapter: async () => ({
        slices: [{ name: "Broken parser output", pct: 80, risk: "low" as const }],
        metadata: { freshnessMode: "not-applicable" as const },
      }),
      previousState: previousSuccess(coin, lastSuccessAt, previousLastSuccessAttemptId),
    });
    expect(result.status).toBe("failed");

    const resolved = await resolveReserveResult(db, coin.id, now);
    const scoringMap = await loadFreshIndependentLiveReserveMap(db, now);

    expect(resolved?.mode).toBe("live");
    expect(resolved?.reserves).toEqual(priorSlices);
    expect(resolved?.sync?.status).toBe("error");
    // The failed attempt wrote no snapshot. The prior one was validated when it
    // was observed and is still inside the freshness bound, so it keeps scoring;
    // only the bound retires it.
    expect(resolved?.provenance?.scoringEligible).toBe(true);
    expect(scoringMap.get(coin.id)).toEqual(priorSlices);
  });

  it("keeps stale source-age warnings degrading even when the warning code is allowlisted", async () => {
    const configuredCoin = CONFIGURED_COINS.find((candidate) =>
      candidate.liveReservesConfig?.adapter === "mento"
      || candidate.liveReservesConfig?.adapter === "accountable"
    ) as ConfiguredCoin | undefined;
    expect(configuredCoin).toBeDefined();
    const baseDefinition = LIVE_RESERVE_ADAPTER_DEFINITIONS[configuredCoin!.liveReservesConfig.adapter];
    const adapterMaxSourceAgeSec = "validation" in baseDefinition && "maxSourceAgeSec" in baseDefinition.validation
      ? baseDefinition.validation.maxSourceAgeSec
      : undefined;
    expect(adapterMaxSourceAgeSec).toBeDefined();
    const coin = {
      ...configuredCoin!,
      liveReservesConfig: {
        ...configuredCoin!.liveReservesConfig,
        scoring: {
          ...configuredCoin!.liveReservesConfig.scoring,
          // Per-coin caps may only tighten the adapter cap, so derive the
          // synthetic cap from the adapter definition instead of the registry.
          maxSourceAgeSec: adapterMaxSourceAgeSec,
          allowedDegradedWarningCodes: [
            ...(configuredCoin!.liveReservesConfig.scoring?.allowedDegradedWarningCodes ?? []),
            "stale-source-data",
          ],
        },
      },
    } as ConfiguredCoin;
    const db = mockLiveReserveD1();
    const result = await syncReserveCoin({
      ...syncInputs(db, coin),
      runAdapter: async () => ({
        slices: [{ name: "Mento reserve", pct: 100, risk: "low" as const }],
        metadata: {
          freshnessMode: "verified" as const,
          sourceTimestamp: Math.floor(Date.now() / 1000) - 35 * 24 * 60 * 60,
        },
      }),
    });

    expect(result.status).toBe("synced");
    const finalizeSuccess = findSuccessWrite(db);
    expect(finalizeSuccess?.binds).toContain("degraded");
    expect(bindIncludes(finalizeSuccess, "stale-source-data")).toBe(true);
  });

  it.each([["onAttemptStarted", 0], ["onAttemptPending", 1]] as const)("never reads once aborted at %s", async (hook, begun) => {
    const { db, sqlite } = fixtures.open(), job = new AbortController(), runAdapter = vi.fn();
    await expect(syncReserveCoin({
      ...syncInputs(db, getIndependentConfiguredCoin()), signal: job.signal, runAdapter,
      [hook]: async () => job.abort(new Error("lost")),
    })).rejects.toThrow("lost");
    expect(runAdapter).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT * FROM reserve_sync_state").all()).toHaveLength(begun);
  });

  it("classifies transport outages across the eligible reserve cohort", async () => {
    const { db } = fixtures.open();
    const { getReserveAdapter } = await vi.importActual<typeof import("../reserve-adapters/index")>("../reserve-adapters/index");
    vi.spyOn(await import("../../lib/abort"), "sleepWithSignal").mockResolvedValue(undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    const cohort = CONFIGURED_COINS.filter(c => redemptionRouteFingerprint(c.id));
    expect(cohort).toHaveLength(82);
    for (const coin of cohort) {
      const args = syncInputs(db, coin);
      await syncReserveCoin({
        ...args, adapter: getReserveAdapter(coin.liveReservesConfig.adapter)!,
        previousState: previousSuccess(coin, 1, "first"),
        runAdapter: createReserveAdapterRunner({ signal: args.signal, adapterCtx: {}, adapterTimeoutMs: 20000, telemetry: createAdapterLatencyCollector() }),
      });
      const state = await getReserveSyncState(db, coin.id);
      expect.soft(state?.metadata.redemptionReadFailed, coin.id + " " + state?.lastError).toBe(true);
    }
  });

  it("keeps feUSD's original redemption through a debt outage and partial commits only until hour 13", async () => {
    const { db, sqlite } = fixtures.open();
    const id = "feusd-felix", coin = CONFIGURED_COINS.find(c => c.id === id)!;
    const start = Math.floor(Date.now() / 1000);
    const time = vi.spyOn(Date, "now");
    async function run(hour: number, redemption?: LiveReserveSnapshotMetadata["redemption"]) {
      const now = start + hour * 3600;
      time.mockReturnValue(now * 1000);
      const result = await syncReserveCoin({
        ...syncInputs(db, coin), previousState: await getReserveSyncState(db, id),
        runAdapter: async () => {
          if (hour === 15) throw new Error("redemption contract mismatch");
          if (hour === 4 || hour === 16) throw new RedemptionReadUnavailableError("WHYPE debt unavailable");
          return {
            slices: [{ name: String(hour), pct: 100, risk: "low" }],
            metadata: { freshnessMode: "not-applicable", redemption },
            warnings: redemption ? [] : [adapterWarning("redemption-route-status-unreadable", "unreadable", "warning", "degraded")],
          };
        },
      });
      expect(result.status).toBe([4, 15, 16].includes(hour) ? "failed" : "synced");
      return readRedemptionReserveEvidence(id, await getLatestSuccessfulReserveSnapshotMetadata(db, id, now), now);
    }
    const packet = { capacityUsd: 5e6, feeBps: 50, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" } as const;
    const initial = await run(0, packet);
    const attemptId = initial.snapshot!.admission!.freshness!.attemptId;
    for (const hour of [4, 8, 12]) {
      const { live, telemetry, snapshot } = await run(hour);
      expect(telemetry?.heldReading).toMatchObject({ attemptId, observedAt: start, maxAgeSec: 46800 });
      expect(live).toMatchObject({ canUseCapacity: true, canUseFee: true, evidenceObservedAt: start, immediateRedeemableUsd: 5e6 });
      if (hour > 4) {
        expect(snapshot!.admission!.freshness!.attemptId).not.toBe(attemptId);
        expect(sqlite.prepare("SELECT json_extract(slices, '$[0].name') n FROM reserve_composition").get()).toEqual({ n: String(hour) });
      }
    }
    expect((await run(13)).telemetry).toBeNull();
    await run(14, packet);
    await run(15);
    expect((await run(16)).live.canUseCapacity).toBe(false);
    expect((await run(17)).telemetry).toBeNull();
  });

  it.each([
    [new RedemptionHoldBlockedError("HTTP 503"), true],
    [new RedemptionHoldLimitedError("HTTP 503", { capacityUsd: 4 }), true],
    [new RedemptionHoldLimitedError("HTTP 503", { capacityUsd: 5, feeBps: 50 }), undefined],
    [new RedemptionHoldLimitedError("fx on-chain collateral read failed for wstETH", { capacityUsd: 6 }, { cause: new RedemptionReadUnavailableError("fx") }), undefined],
    [new RedemptionHoldLimitedError("fx on-chain collateral read failed for wstETH", { capacityUsd: 4 }, { cause: new RedemptionReadUnavailableError("fx") }), true],
  ])("ends a hold only on what the failed book's sibling probe disproved (%#)", async (error, blocked) => {
    const { db } = fixtures.open();
    const coin = CONFIGURED_COINS.find(c => c.id === "feusd-felix")!;
    const redemption = { capacityUsd: 5, feeBps: 50, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" } as const;
    const inputs = syncInputs(db, coin);
    await syncReserveCoin({ ...inputs, runAdapter: async () => ({
      slices: [{ name: "a", pct: 100, risk: "low" }], metadata: { freshnessMode: "not-applicable", redemption },
    }) });
    await syncReserveCoin({ ...inputs, previousState: await getReserveSyncState(db, coin.id), runAdapter: async () => { throw error; } });
    const { metadata } = (await getReserveSyncState(db, coin.id))!;
    expect([metadata.redemptionHoldBlocked, metadata.redemptionReadFailed]).toEqual([blocked, blocked ? undefined : true]);
  });

  it("keeps null multicall failures ineligible for redemption holds and blocks holds after observed zero-debt or pause constraints", async () => {
    const { db } = fixtures.open();
    const coin = CONFIGURED_COINS.find((c) => c.id === "reusd-resupply")!;
    const redemption = { capacityUsd: 100, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain", routeStatus: "open" } as const;
    const inputs = syncInputs(db, coin);
    await syncReserveCoin({
      ...inputs,
      runAdapter: async () => ({
        slices: [{ name: "a", pct: 100, risk: "low" }],
        metadata: { freshnessMode: "not-applicable", redemption },
      }),
    });

    // Null multicall failure from executeMulticallObservationPlan must not be classified as transport/network or set redemptionReadFailed.
    const { executeMulticallObservationPlan } = await import("../reserve-adapters/onchain");
    await syncReserveCoin({
      ...inputs,
      previousState: await getReserveSyncState(db, coin.id),
      runAdapter: async () => {
        await executeMulticallObservationPlan({
          adapterKey: "resupply-pairs",
          chain: "ethereum",
          signal: new AbortController().signal,
          fields: [],
          multicallErrorMessage: "resupply-pairs collateral conversion multicall failed",
          read: async () => null,
        });
        return { slices: [] };
      },
    });
    const afterNullMulticall = (await getReserveSyncState(db, coin.id))!;
    expect(afterNullMulticall.metadata.redemptionReadFailed).toBeUndefined();
    expect(afterNullMulticall.metadata.failureCategory).toBe("unknown");

    // A transport outage after recording a blocked constraint (e.g. Parallelizer paused or Resupply zero debt) must block the hold.
    await syncReserveCoin({
      ...inputs,
      runAdapter: async () => ({
        slices: [{ name: "a", pct: 100, risk: "low" }],
        metadata: { freshnessMode: "not-applicable", redemption },
      }),
    });
    const runner = createReserveAdapterRunner({
      signal: new AbortController().signal,
      adapterCtx: {},
      adapterTimeoutMs: 1_000,
      telemetry: { recordAttempt() {} } as unknown as Parameters<typeof createReserveAdapterRunner>[0]["telemetry"],
    });
    await syncReserveCoin({
      ...inputs,
      previousState: await getReserveSyncState(db, coin.id),
      runAdapter: () => runner(coin, coin.liveReservesConfig, {
        ...adapterForCoin(coin),
        fetch: async (_c, _cfg, _sig, ctx) => {
          ctx?.recordRedemptionHoldConstraint?.({ blocked: true });
          throw new Error("HTTP 503 upstream timeout");
        },
      }),
    });
    const afterBlockedTransport = (await getReserveSyncState(db, coin.id))!;
    expect(afterBlockedTransport.metadata.redemptionHoldBlocked).toBe(true);
    expect(afterBlockedTransport.metadata.redemptionReadFailed).toBeUndefined();
  });

  it("bridges legacy fingerprints in bindReserveRedemption, merges fallback limits, and closes withheld fallbacks on tighter limits", async () => {
    const id = "lusd-liquity", now = 1_800_000_000, [semantic, legacy] = PRIOR_REDEMPTION_HOLD_FINGERPRINTS[id]!;
    const mkSnap = (attemptId: string, redemption?: Record<string, unknown>) => ({
      stablecoinId: id, fetchedAt: now, attemptId, syncStatus: "ok" as const, source: "liquity-v1", warningCount: 0,
      sourceModel: "single-bucket" as const, evidenceClass: "independent" as const, slices: [{ name: "a", pct: 100, risk: "low" as const }],
      metadata: { freshnessMode: "not-applicable" as const, ...(redemption ? { redemption } : {}) }, warnings: [],
      admission: { eligible: true, reasons: [], freshness: { attemptId, fetchedAt: now, assessedAt: now, freshnessMode: "not-applicable" as const, sourceTimestamp: null } },
    }) as unknown as Parameters<typeof bindReserveRedemption>[0];
    const base = { capacityUsd: 5e6, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain", routeStatus: "open", routeStatusSource: "onchain", outputAssetKeys: ["asset:eth"], routeFingerprint: legacy };
    const seeded = await bindReserveRedemption(mkSnap("cur"), now, async () => mkSnap("prev", base));
    expect(seeded).toMatchObject({ routeFingerprint: semantic, heldReading: { attemptId: "prev", routeFingerprint: semantic } });
    const sustained = await bindReserveRedemption(mkSnap("cur2"), now, async () => mkSnap("prev2", { ...base, heldReading: { attemptId: "orig", observedAt: now, routeFingerprint: legacy, maxAgeSec: 46800 } }));
    expect(sustained).toMatchObject({ routeFingerprint: semantic, heldReading: { attemptId: "orig", routeFingerprint: semantic } });
    const coin = CONFIGURED_COINS.find(c => c.id === "feusd-felix")!;
    const chainErr = buildReserveAdapterAttemptChainError(coin.liveReservesConfig, new RedemptionHoldLimitedError("p", { capacityUsd: 10 }), [{ input: coin.liveReservesConfig.inputs.primary, error: new RedemptionHoldLimitedError("f", { capacityUsd: 3 }), index: 0 }]);
    expect(chainErr.cause).toMatchObject({ constructor: RedemptionHoldLimitedError, limits: { capacityUsd: 3 } });
    const mixedErr = buildReserveAdapterAttemptChainError(coin.liveReservesConfig, new RedemptionHoldLimitedError("p", { capacityUsd: 10 }, { cause: new RedemptionReadUnavailableError("p") }), [{ input: coin.liveReservesConfig.inputs.primary, error: new Error("Invalid payload schema"), index: 0 }]);
    expect((mixedErr.cause as Error)?.cause).toBeUndefined();
    const runner = createReserveAdapterRunner({ signal: new AbortController().signal, adapterCtx: {}, adapterTimeoutMs: 25, telemetry: { recordAttempt() {} } as unknown as Parameters<typeof createReserveAdapterRunner>[0]["telemetry"] });
    await expect(runner(coin, coin.liveReservesConfig, {
      ...adapterForCoin(coin),
      fetch: async (_c, _cfg, sig, ctx) => {
        ctx?.recordRedemptionHoldConstraint?.({ blocked: true });
        await new Promise((_res, rej) => sig.addEventListener("abort", () => rej(sig.reason), { once: true }));
        return { slices: [] };
      },
    })).rejects.toMatchObject({ cause: expect.any(RedemptionHoldBlockedError) });
    const { db } = fixtures.open();
    const inputs = syncInputs(db, coin);
    await syncReserveCoin({ ...inputs, runAdapter: async () => ({
      slices: [{ name: "a", pct: 100, risk: "low" }], metadata: { freshnessMode: "not-applicable", redemption: { capacityUsd: 5, feeBps: 50, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain" } },
    }) });
    await syncReserveCoin({ ...inputs, previousState: await getReserveSyncState(db, coin.id), runAdapter: async () => ({
      slices: [{ name: "a", pct: 100, risk: "low" }], metadata: { freshnessMode: "unverified" },
      redemptionHoldLimits: { capacityUsd: 4 },
      warnings: [{ code: PRIMARY_FALLBACK_USED_WARNING_CODE, message: "primary failed", severity: "info", effect: "info" }],
    }) });
    expect((await getReserveSyncState(db, coin.id))?.metadata.redemptionHoldBlocked).toBe(true);
  });

  it("publishes honestly stale reserve-only wARS detail without invented redemption", async () => {
    const coin = CONFIGURED_COINS.find((candidate) => candidate.id === "wars-argentine-peso") as ConfiguredCoin;
    const { sqlite, db } = fixtures.open();
    // Past the 150-day lagged-quarterly cap the wFIAT report is honestly stale.
    const timestamp = Math.floor(Date.now() / 1000) - 160 * 86400;
    const result = await syncReserveCoin({
      ...syncInputs(db, coin),
      runAdapter: async () => ({
        slices: [{ name: "Reviewed ARS deposits", pct: 100, risk: "high" }],
        metadata: {
          freshnessMode: "verified", sourceTimestamp: timestamp,
        },
      }),
    });
    expect(result).toMatchObject({ status: "synced", breakerOutcome: true });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_composition").get()).toEqual({ count: 1 });
    const snapshot = sqlite.prepare("SELECT metadata, warnings FROM reserve_composition WHERE stablecoin_id = ?").get(coin.id);
    if (!snapshot || typeof snapshot.metadata !== "string" || typeof snapshot.warnings !== "string") {
      throw new Error("Missing persisted stale reserve evidence");
    }
    expect(JSON.parse(snapshot.metadata)).toHaveProperty("sourceTimestamp", timestamp);
    expect(JSON.parse(snapshot.metadata)).not.toHaveProperty("redemption");
    expect(JSON.parse(snapshot.warnings)).toContainEqual(expect.objectContaining({ code: "stale-source-data", effect: "degraded" }));
    const overview = await computeReserveCompositionOverview(db, Math.floor(Date.now() / 1000), resolveScheduledSlotPolicy("fourHourlyReserveSync"));
    expect(overview.staleCoins).toBe(0);
    expect(overview.degradedCoins).toBe(1);
    expect(overview.errorCoins).toBe(0);
    expect(overview.freshCoins).toBe(0);
  });

  it("still rejects genuine separately observed stale redemption evidence", async () => {
    const coin = getIndependentConfiguredCoin();
    const { sqlite, db } = fixtures.open();
    const timestamp = Math.floor(Date.now() / 1000) - 100 * 86400;
    const result = await syncReserveCoin({
      ...syncInputs(db, coin),
      runAdapter: async () => ({
        slices: [{ name: "Observed reserves", pct: 100, risk: "low" }],
        metadata: {
          freshnessMode: "verified", sourceTimestamp: Math.floor(Date.now() / 1000),
          redemption: buildDocumentedRedemptionTelemetry(timestamp, { holderEligibility: "verified-customer" }),
        },
      }),
    });
    expect(result).toMatchObject({ status: "failed", breakerOutcome: true });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM reserve_composition").get()).toEqual({ count: 0 });
    const state = sqlite.prepare("SELECT warnings FROM reserve_sync_state WHERE stablecoin_id = ?").get(coin.id);
    if (!state || typeof state.warnings !== "string") throw new Error("Missing stale redemption warning");
    expect(JSON.parse(state.warnings)).toContainEqual(expect.objectContaining({
      code: "stale-redemption-source-timestamp", effect: "fatal",
    }));
  });

  it("keeps an allowlisted degraded warning recorded while admitting the snapshot to scoring", async () => {
    // Admission to the independent scoring map requires scoring-eligible
    // freshness, i.e. a `verified` source timestamp (or latest-state
    // `not-applicable`). Reservoir can only ever attest `unverified` freshness,
    // so the allowlist case is exercised on a verified-freshness adapter whose
    // coin allowlists a degraded code.
    const { db, coin } = configuredCoinWith("chainlink-por", "partial-supply-read-failure");
    const now = Math.floor(Date.now() / 1000);
    const result = await syncReserveCoin({
      ...syncInputs(db, coin!),
      runAdapter: async () => ({
        slices: [{ name: "Aggregated reserve", pct: 100, risk: "low" as const }],
        metadata: { freshnessMode: "verified" as const, sourceTimestamp: now },
        warnings: [adapterWarning("partial-supply-read-failure", "Supply aggregation omits chains whose totalSupply() read failed: fixture-chain", "warning", "degraded")],
      }),
    });

    expect(result.status).toBe("synced");
    const finalizeSuccess = findSuccessWrite(db);
    const compositionWrite = db.getHistory().find((entry) => (
      entry.sql.includes("INSERT INTO reserve_composition (")
    ));
    expect(finalizeSuccess?.binds).toContain("ok");
    expect(bindIncludes(finalizeSuccess, "partial-supply-read-failure")).toBe(true);
    expect(bindIncludes(compositionWrite, "partial-supply-read-failure")).toBe(true);

    expect(finalizeSuccess).toBeDefined();
    expect(compositionWrite).toBeDefined();
    const persistedDb = mockLiveReserveD1([
      {
        match: "FROM reserve_sync_state",
        rows: [{
          stablecoin_id: coin!.id,
          adapter_key: finalizeSuccess!.binds[0],
          breaker_key: finalizeSuccess!.binds[1],
          last_attempted_at: finalizeSuccess!.binds[2],
          last_success_at: finalizeSuccess!.binds[3],
          last_status: finalizeSuccess!.binds[4],
          warning_count: finalizeSuccess!.binds[5],
          warnings: finalizeSuccess!.binds[6],
          last_error: finalizeSuccess!.binds[7],
          metadata: finalizeSuccess!.binds[8],
          last_attempt_id: finalizeSuccess!.binds[9],
          pending_attempt_id: null,
          last_success_attempt_id: finalizeSuccess!.binds[10],
        }],
      },
      {
        match: "FROM reserve_composition",
        rows: [{
          stablecoin_id: compositionWrite!.binds[0],
          slices: compositionWrite!.binds[1],
          fetched_at: compositionWrite!.binds[2],
          source: compositionWrite!.binds[3],
          attempt_id: compositionWrite!.binds[4],
          metadata: compositionWrite!.binds[5],
          warning_count: compositionWrite!.binds[6],
          warnings: compositionWrite!.binds[7],
          adapter_source_model: compositionWrite!.binds[8],
          adapter_evidence_class: compositionWrite!.binds[9],
          config_fingerprint: compositionWrite!.binds[10],
        }],
      },
    ]);
    const scoringMap = await loadFreshIndependentLiveReserveMap(persistedDb, now);
    expect(scoringMap.has(coin!.id)).toBe(true);
  });

  function unverifiedReservoirBalanceSheet() {
    return {
      slices: [{ name: "Reservoir reserve", pct: 100, risk: "low" as const }],
      metadata: {
        freshnessMode: "unverified" as const,
        details: {
          freshnessSource: "protocol-balance-sheet-api",
          freshnessReason: "fixture balance sheet carries no timestamp",
        },
      },
    };
  }

  it("keeps the sync degraded when an allowlisted warning accompanies an unallowlisted warning", async () => {
    const { db, coin } = configuredCoinWith("reservoir", "unknown-position");
    const result = await syncReserveCoin({
      ...syncInputs(db, coin!),
      runAdapter: async () => ({
        ...unverifiedReservoirBalanceSheet(),
        warnings: [
          adapterWarning("unknown-position", "Unmapped reserve position: reviewed-farm", "warning", "degraded"),
          adapterWarning("unreviewed-position", "Unmapped reserve position: new-farm", "warning", "degraded"),
        ],
      }),
    });

    expect(result.status).toBe("synced");
    const finalizeSuccess = findSuccessWrite(db);
    expect(finalizeSuccess?.binds).toContain("degraded");
    expect(bindIncludes(finalizeSuccess, "unknown-position", "unreviewed-position")).toBe(true);
  });

  it("keeps the sync degraded for a scoring-neutral newer-unreviewed-report warning", async () => {
    const coin = CONFIGURED_COINS.find((candidate) =>
      candidate.liveReservesConfig?.adapter === "reservoir"
    ) as ConfiguredCoin | undefined;
    expect(coin).toBeDefined();
    const db = mockLiveReserveD1();
    await syncReserveCoin({
      ...syncInputs(db, coin!),
      runAdapter: async () => ({
        ...unverifiedReservoirBalanceSheet(),
        warnings: [adapterWarning("newer-unreviewed-report", "A newer report is listed on the official index", "warning", "degraded")],
      }),
    });

    const finalizeSuccess = findSuccessWrite(db);
    expect(finalizeSuccess?.binds).toContain("degraded");
  });

  it("fails on a fatal warning even when its code is allowlisted", async () => {
    const { db, coin } = configuredCoinWith("reservoir", "unknown-position");
    const result = await syncReserveCoin({
      ...syncInputs(db, coin!),
      runAdapter: async () => ({
        slices: [{ name: "Reservoir reserve", pct: 100, risk: "low" as const }],
        metadata: { freshnessMode: "verified" as const, sourceTimestamp: Math.floor(Date.now() / 1000) },
        warnings: [adapterWarning("unknown-position", "Fatal reserve telemetry failure", "warning", "fatal")],
      }),
    });

    expect(result.status).toBe("failed");
    const finalizeFailure = db.getHistory().find((entry) => (
      entry.sql.includes("UPDATE reserve_sync_state")
      && entry.binds.includes("error")
    ));
    expect(bindIncludes(finalizeFailure, "unknown-position")).toBe(true);
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT INTO reserve_composition ("))).toBe(false);
  });

  it("keeps expired prior reserve detail stale and unscoreable after a transient failure", async () => {
    const now = 1_900_000_000;
    const coin = getIndependentConfiguredCoin();
    const lastSuccessAt = now - 3 * 24 * 60 * 60;
    const rows = buildPreviousLiveReserveRows({
      coin,
      lastStatus: "error",
      lastAttemptedAt: now,
      lastSuccessAt,
      lastError: "fetch failed: network timeout",
      failureCategory: "network",
    });
    const db = dbWithPreviousLiveReserveRows(rows);
    const resolved = await resolveReserveResult(db, coin.id, now);
    const scoringMap = await loadFreshIndependentLiveReserveMap(db, now);

    expect(resolved?.mode).toBe("live-stale");
    expect(resolved?.sync).toMatchObject({
      status: "error",
      stale: true,
      lastSuccessAt,
    });
    expect(scoringMap.has(coin.id)).toBe(false);
  });

  class AbruptTermination extends Error {}

  function abruptFault(killPoint: "after_pending_begin" | "after_authoritative_write", targetItemKey: string) {
    return new AbruptTermination(`abrupt termination at ${killPoint} for ${targetItemKey}`);
  }

  it("leaves the exact domain attempt pending when injection fires after pending begin", async () => {
    const coin = getIndependentConfiguredCoin();
    const db = mockLiveReserveD1();

    await expect(syncReserveCoin({
      ...syncInputs(db, coin),
      runAdapter: vi.fn(),
      breakerCanFetch: new Map(),
      onAttemptPending: async () => {
        throw abruptFault("after_pending_begin", coin.id);
      },
    })).rejects.toBeInstanceOf(AbruptTermination);

    expect(db.getHistory().some((entry) => entry.sql.includes("pending_attempt_id = excluded.pending_attempt_id"))).toBe(true);
    expect(db.getHistory().some((entry) => entry.sql.includes("pending_attempt_id = NULL"))).toBe(false);
  });

  it("keeps authority and atomic history intact when the post-commit hook throws", async () => {
    const coin = getIndependentConfiguredCoin();
    const db = mockLiveReserveD1();

    const result = await syncReserveCoin({
      ...syncInputs(db, coin),
      runAdapter: async () => ({
        slices: [{ name: "Preview reserve", pct: 100, risk: "low" as const }],
        metadata: { freshnessMode: "not-applicable" as const },
      }),
      onAuthoritativeWrite: async () => {
        throw abruptFault("after_authoritative_write", coin.id);
      },
    });

    expect(result.status).toBe("failed");
    expect(db.getHistory().some((entry) => entry.sql.includes("INSERT INTO reserve_composition ("))).toBe(true);
    expect(db.getHistory().some((entry) => entry.sql.includes("reserve_composition_history"))).toBe(true);
  });

  it("preserves prior reserve detail and keeps it scoring when the circuit is open", async () => {
    const now = 1_900_000_000;
    const coin = getIndependentConfiguredCoin();
    const lastSuccessAt = now - 45 * 60;
    const db = dbWithPriorSuccess(coin, lastSuccessAt);
    const runAdapter = vi.fn(async () => ({
      slices: [{ name: "Should not run", pct: 100, risk: "low" as const }],
      metadata: { freshnessMode: "not-applicable" as const },
    }));

    const result = await syncReserveCoin({
      ...syncInputs(db, coin, false),
      runAdapter,
      previousState: previousSuccess(coin, lastSuccessAt, `${coin.id}:previous-success`),
    });
    expect(result.status).toBe("skipped");
    expect(runAdapter).not.toHaveBeenCalled();

    const resolved = await resolveReserveResult(db, coin.id, now);
    const scoringMap = await loadFreshIndependentLiveReserveMap(db, now);

    expect(resolved?.mode).toBe("live");
    expect(resolved?.reserves).toEqual(priorSlices);
    expect(resolved?.sync).toMatchObject({
      status: "skipped",
      stale: false,
      lastSuccessAt,
    });
    expect(scoringMap.has(coin.id)).toBe(true);
  });

  describe("fallback snapshot admission guard", () => {
    async function syncFallbackResult(args: {
      storedAgeSec: number;
      fallbackMetadata: LiveReserveSnapshotMetadata;
    }) {
      const coin = getIndependentConfiguredCoin();
      const now = Math.floor(Date.now() / 1000);
      const lastSuccessAt = now - args.storedAgeSec;
      const previousLastSuccessAttemptId = `${coin.id}:previous-success`;
      const db = dbWithPriorSuccess(coin, lastSuccessAt);
      const result = await syncReserveCoin({
        ...syncInputs(db, coin),
        // Shape of the orchestrator runner's output after the primary threw.
        runAdapter: async () => ({
          slices: [{ name: "Fallback API reserves", pct: 100, risk: "low" as const }],
          metadata: args.fallbackMetadata,
          warnings: [adapterWarning("primary-fallback-used", "Primary reserve source failed; fell through to fallback. Primary error: adapter-timeout", "info", "info")],
        }),
        previousState: previousSuccess(coin, lastSuccessAt, previousLastSuccessAttemptId),
      });
      const readNow = Math.floor(Date.now() / 1000);
      return {
        result,
        lastSuccessAt,
        previousLastSuccessAttemptId,
        resolved: await resolveReserveResult(db, coin.id, readNow),
        scoringReserves: (await loadFreshIndependentLiveReserveMap(db, readNow)).get(coin.id),
        state: await db.prepare(
          "SELECT last_status, last_success_at, last_success_attempt_id, warnings, metadata FROM reserve_sync_state WHERE stablecoin_id = ?",
        ).bind(coin.id).first<{
          last_status: string; last_success_at: number; last_success_attempt_id: string; warnings: string | null; metadata: string;
        }>(),
        attemptStatuses: (await db.prepare(
          "SELECT status FROM reserve_sync_attempt_history WHERE stablecoin_id = ? ORDER BY attempted_at",
        ).bind(coin.id).all<{ status: string }>()).results.map((row) => row.status),
      };
    }

    const unverifiedFallback: LiveReserveSnapshotMetadata = {
      freshnessMode: "unverified",
      details: { freshnessSource: "fallback-api", freshnessReason: "Fallback API publishes no source timestamp" },
    };
    const fallbackSlices = [{ name: "Fallback API reserves", pct: 100, risk: "low" }];

    it("withholds a score-ineligible fallback read while the stored snapshot still scores", async () => {
      const outcome = await syncFallbackResult({ storedAgeSec: 4 * 60 * 60, fallbackMetadata: unverifiedFallback });

      expect(outcome.result).toMatchObject({ status: "synced", attemptStatus: "degraded" });
      expect(outcome.result.publishedAt).toBeUndefined();
      expect(outcome.result.persistedFailure).toBeUndefined();
      expect(outcome.resolved?.reserves).toEqual(priorSlices);
      expect(outcome.resolved?.provenance?.scoringEligible).toBe(true);
      expect(outcome.scoringReserves).toEqual(priorSlices);
      expect(outcome.state).toMatchObject({
        last_status: "degraded",
        last_success_at: outcome.lastSuccessAt,
        last_success_attempt_id: outcome.previousLastSuccessAttemptId,
      });
      const warnings = JSON.parse(outcome.state!.warnings ?? "[]") as Array<{ code: string; effect: string }>;
      expect(warnings.map((warning) => warning.code)).toEqual(expect.arrayContaining([
        "primary-fallback-used",
        "fallback-withheld-score-grade-retained",
      ]));
      expect(warnings.find((warning) => warning.code === "fallback-withheld-score-grade-retained")?.effect).toBe("degraded");
      expect(JSON.parse(outcome.state!.metadata)).toMatchObject({
        reason: "fallback-withheld-score-grade-retained",
        withheldFallback: {
          admissionReasons: expect.arrayContaining(["invalid-freshness"]),
          retainedSnapshotAttemptId: outcome.previousLastSuccessAttemptId,
          retainedSnapshotFetchedAt: outcome.lastSuccessAt,
        },
      });
      expect(outcome.attemptStatuses).toEqual(["degraded"]);
    });

    it("writes the fallback read once the stored snapshot has aged out of admission", async () => {
      const outcome = await syncFallbackResult({ storedAgeSec: 3 * 24 * 60 * 60, fallbackMetadata: unverifiedFallback });

      expect(outcome.result.status).toBe("synced");
      expect(outcome.result.publishedAt).toBe(outcome.state?.last_success_at);
      expect(outcome.resolved?.reserves).toEqual(fallbackSlices);
      expect(outcome.resolved?.provenance?.scoringEligible).toBe(false);
      expect(outcome.scoringReserves).toBeUndefined();
      expect(outcome.state?.last_success_attempt_id).not.toBe(outcome.previousLastSuccessAttemptId);
    });

    it("lets a score-grade fallback read replace the stored snapshot", async () => {
      const outcome = await syncFallbackResult({
        storedAgeSec: 4 * 60 * 60,
        fallbackMetadata: { freshnessMode: "verified", sourceTimestamp: Math.floor(Date.now() / 1000) - 60 },
      });

      expect(outcome.result).toMatchObject({ status: "synced", attemptStatus: "ok" });
      expect(outcome.resolved?.reserves).toEqual(fallbackSlices);
      expect(outcome.scoringReserves).toEqual(fallbackSlices);
      expect(outcome.state?.last_status).toBe("ok");
    });
  });

  describe("attempt ledger provenance", () => {
    // The independent source keeps republishing one as-of clock. By the second
    // read that clock is past the adapter's 6h source budget, so both attempts
    // settle degraded while still carrying verified provenance.
    const coinId = "iusd-infinifi";
    const sourceClockStallBudgetSec = 6 * 60 * 60;
    const firstRunAtSec = 1_900_000_000;
    const secondRunAtSec = firstRunAtSec + 4 * 60 * 60;
    const frozenSourceTimestamp = firstRunAtSec - 7 * 60 * 60;

    it("persists the verified source clock that the post-sync clock-stall alert reads", async () => {
      vi.useFakeTimers();
      try {
        const coin = CONFIGURED_COINS.find((candidate) => candidate.id === coinId);
        expect(coin?.liveReservesConfig).toBeDefined();
        const configuredCoin = coin as ConfiguredCoin;
        const config = configuredCoin.liveReservesConfig!;
        const definition = LIVE_RESERVE_ADAPTER_DEFINITIONS[config.adapter];
        expect(definition.evidenceClass).toBe("independent");
        expect((definition.validation as { maxSourceAgeSec?: number } | undefined)?.maxSourceAgeSec)
          .toBe(sourceClockStallBudgetSec);

        const runAdapter = async () => ({
          slices: [{ name: "Staked USD", pct: 100, risk: "low" as const }],
          metadata: verifiedFreshnessMetadata(frozenSourceTimestamp),
        });
        const { sqlite, db } = fixtures.open();

        vi.setSystemTime(firstRunAtSec * 1_000);
        const first = await syncReserveCoin({
          ...syncInputs(db, configuredCoin),
          runAdapter,
        });
        expect(first.status).toBe("synced");
        const firstState = (await loadReserveSyncStateMap(db, [coinId])).get(coinId) ?? null;
        expect(firstState?.lastStatus).toBe("degraded");

        vi.setSystemTime(secondRunAtSec * 1_000);
        const second = await syncReserveCoin({
          ...syncInputs(db, configuredCoin),
          runAdapter,
          previousState: firstState,
        });
        expect(second.status).toBe("synced");
        expect((await loadReserveSyncStateMap(db, [coinId])).get(coinId)?.lastStatus).toBe("degraded");

        // Both cycles were admitted successes, so the alert reader sees them as
        // successful verified attempts carrying the same as-of clock.
        expect(sqlite.prepare(
          "SELECT status FROM reserve_sync_attempt_history WHERE stablecoin_id = ? ORDER BY attempted_at ASC",
        ).all(coinId)).toEqual([{ status: "degraded" }, { status: "degraded" }]);

        const watchdog = await runReservePostSyncWatchdog(db);
        const metadata = JSON.parse(watchdog.metadata ?? "{}") as {
          firedRuleIds: string[];
          reserveAdapterAlert: {
            raised: string[];
            stalledSources: Array<{
              stablecoinId: string;
              sourceTimestamp: number;
              sourceAgeSec: number;
              sourceAgeBudgetSec: number;
            }>;
          } | null;
        };

        expect(metadata.reserveAdapterAlert?.stalledSources).toEqual([{
          stablecoinId: coinId,
          sourceTimestamp: frozenSourceTimestamp,
          sourceAgeSec: secondRunAtSec - frozenSourceTimestamp,
          sourceAgeBudgetSec: sourceClockStallBudgetSec,
        }]);
        expect(metadata.reserveAdapterAlert?.raised).toContain("reserve-source-clock-stalled");
        expect(metadata.firedRuleIds).toContain("reserve-source-clock-stalled");
      } finally {
        vi.useRealTimers();
      }
    });
  });

});
