import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { DexExitEvidenceKind, ExitRouteObservationCoverage } from "@shared/types/exit-route";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { OPERATOR_ALERT_RECEIPT_KEYS } from "../../../lib/status/operator-alert-health";
import { matchFirst, matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import {
  DEX_EXIT_ROUTE_TURNOVER_ALERT_STATE_CACHE_KEY as ALERT_STATE_KEY,
  DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD,
  DEX_EXIT_ROUTE_TURNOVER_SNAPSHOT_CACHE_KEY as SNAPSHOT_KEY,
  runDexExitRouteTurnoverWatchdog,
} from "../../dex-exit-route-turnover-watchdog";
import { OPERATOR_DIGEST_QUEUE_KEY } from "../../operator-alert-policy";

const sendToChatMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ ok: true })));
vi.mock("../../../telegram/delivery/telegram", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../telegram/delivery/telegram")>()),
  sendToChat: sendToChatMock,
}));

const CURRENT = "dex-liquidity-current";
const PREVIOUS = "dex-liquidity-previous";
const RECOVERY = "dex-liquidity-recovery";
const SUSTAINED = "dex-liquidity-sustained";
const AFTER = "dex-liquidity-after";
const LEGACY_SNAPSHOT_KEY = "dex-exit-route-turnover-watchdog:snapshot:v1";
const OUTPUT_ASSET_KEY = "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

function canonicalRouteId(poolId: string) {
  return JSON.stringify([`ethereum:${poolId}`, [OUTPUT_ASSET_KEY]]);
}

function observation(routeId: string, evidenceKind: DexExitEvidenceKind = "reserve-based-amm-simulation", poolId = routeId) {
  return {
    routeId, routeFamily: "dex-amm",
    scope: { kind: "chain-contract", chain: "Ethereum", contractOrPoolId: poolId, protocol: "test-dex" },
    requestedNotionalUsd: 25_000_000, settlementHorizonSec: 300, maxCostBps: 200, executableUsd: 1_000_000, completionRatio: 0.04,
    output: { kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"], assetKeys: [OUTPUT_ASSET_KEY] },
    evidenceKind, confidence: "high", scoreEligible: true, observedAt: 1_000, freshnessSeconds: 300, commonModeKeys: [],
  };
}

function publishedRow(
  stablecoinId: string,
  routes: Array<{ routeId: string; evidenceKind?: DexExitEvidenceKind; poolId?: string }>,
  coverageStatus: ExitRouteObservationCoverage["status"] = "populated",
  coverageOverrides: Partial<ExitRouteObservationCoverage> = {},
  liquidity: { symbol?: string; totalTvlUsd?: number; effectiveTvlUsd?: number } = {},
) {
  return {
    stablecoin_id: stablecoinId, symbol: liquidity.symbol ?? stablecoinId.toUpperCase(),
    total_tvl_usd: liquidity.totalTvlUsd ?? 1_500_000, effective_tvl_usd: liquidity.effectiveTvlUsd ?? 1_000_000,
    score_components_json: JSON.stringify({
      exitRouteObservations: routes.map((r) => observation(r.routeId, r.evidenceKind, r.poolId)),
      exitRouteObservationCoverage: {
        status: coverageStatus, capabilityMatrixVersion: "test", retainedPoolCount: routes.length,
        observationCount: routes.length, scoreEligibleObservationCount: routes.length, unsupportedPoolCount: 0,
        evidenceCounts: {}, unsupportedReasons: {}, ...coverageOverrides,
      },
    }),
  };
}

interface SnapshotRoute {
  routeId: string;
  evidenceKind?: DexExitEvidenceKind;
}

interface SnapshotCoin {
  stablecoinId: string;
  routes: SnapshotRoute[];
}

interface SnapshotCandidate {
  stablecoinId: string;
  jaccardDistance: number;
  addedRouteCount: number;
  removedRouteCount: number;
}

function routes(...routeIds: string[]): SnapshotRoute[] {
  return routeIds.map((routeId) => ({ routeId }));
}

function previousSnapshot(
  coins: SnapshotCoin[],
  options: {
    generationId?: string;
    candidates?: SnapshotCandidate[];
  } = {},
): string {
  const generationId = options.generationId ?? PREVIOUS;
  return JSON.stringify({
    schemaVersion: 1,
    generationId,
    coins: coins.map((coin) => ({
      stablecoinId: coin.stablecoinId,
      routes: coin.routes.map((route) => ({
        routeId: canonicalRouteId(route.routeId),
        evidenceKind: route.evidenceKind ?? "reserve-based-amm-simulation",
      })),
    })),
    ...(options.candidates
      ? { candidates: options.candidates.map((candidate) => ({ generationId, ...candidate })) }
      : {}),
  });
}

function watchdogDb(
  currentRows: Record<string, unknown>[],
  previousValue: string | null,
  generationId: string = CURRENT,
  options: { alertStateValue?: string | null } = {},
) {
  return mockD1([
    matchFirst("FROM dex_liquidity_publication_generations", { generation_id: generationId, published_at: 2_000 }),
    matchRows("FROM dex_liquidity_run_rows", currentRows, { matchBinds: [generationId] }),
    {
      match: "SELECT value, updated_at FROM cache WHERE key = ?",
      matchBinds: [SNAPSHOT_KEY],
      rows: [],
      first: previousValue === null ? null : { value: previousValue, updated_at: 1_000 },
    },
    ...(previousValue === null ? [matchRows("SELECT value, updated_at FROM cache WHERE key = ?", [], {
      matchBinds: ["dex-exit-route-turnover-watchdog:snapshot:v2"],
    })] : []),
    {
      match: "SELECT value, updated_at FROM cache WHERE key = ?",
      matchBinds: [ALERT_STATE_KEY],
      rows: [],
      first: options.alertStateValue == null ? null : { value: options.alertStateValue, updated_at: 1_000 },
    },
    ...(options.alertStateValue == null ? [matchRows("SELECT value, updated_at FROM cache WHERE key = ?", [], {
      matchBinds: ["dex-exit-route-turnover-watchdog:alert:v1"],
    })] : []),
    matchRows("SELECT value, updated_at FROM cache WHERE key = ?", [], { matchBinds: [OPERATOR_ALERT_RECEIPT_KEYS.turnover] }),
    matchRows("INSERT INTO cache", [], { runMeta: { changes: 1 } }),
  ], { assertMatchesUsed: true });
}

function lastSnapshotWrite(db: { getHistory: () => Array<{ sql: string; binds: unknown[] }> }): string | null {
  const writes = db.getHistory().filter((entry) => entry.sql.includes("INSERT INTO cache")
    && entry.binds[0] === SNAPSHOT_KEY);
  const value = writes[writes.length - 1]?.binds[1];
  return typeof value === "string" ? value : null;
}

function snapshotOf(db: Parameters<typeof lastSnapshotWrite>[0]) {
  return JSON.parse(lastSnapshotWrite(db) ?? "{}");
}
function metadataOf(result: { metadata?: string }) {
  return JSON.parse(String(result.metadata));
}

function lossDb(previousValue = previousSnapshot([
  { stablecoinId: "coin-a", routes: routes("route-a", "route-b", "route-c", "route-d") },
]), generationId = CURRENT) {
  return watchdogDb([publishedRow("coin-a", routes("route-a"))], previousValue, generationId);
}

function sqliteWatchdogReplay() {
  const { db, sqlite } = createLatestSchemaSqlite();
  onTestFinished(() => { sqlite.close(); vi.restoreAllMocks(); });
  const read = (key: string) => JSON.parse(String(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key)?.value ?? "null"));
  const publish = (id: string, remaining: string[], effectiveTvlUsd = 1_000_000) => {
    sqlite.exec("UPDATE dex_liquidity_publication_generations SET state = 'staged'");
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, started_at, state, expected_row_count, created_at, published_at)
      VALUES (?, 1, 'published', 1, 1, 1)`).run(id);
    sqlite.prepare(`INSERT INTO dex_liquidity_run_rows
      (generation_id, stablecoin_id, symbol, total_tvl_usd, effective_tvl_usd, updated_at, score_components_json)
      VALUES (?, 'coin-a', 'A', ?, ?, 1, ?)`).run(
      id, effectiveTvlUsd, effectiveTvlUsd, publishedRow("coin-a", routes(...remaining)).score_components_json,
    );
  };
  const run = (configured = true) => runDexExitRouteTurnoverWatchdog(db, undefined, {
    operatorTelegramCreds: configured ? { botToken: "bot-token", chatId: "ops-chat" } : null,
  });
  return { sqlite, read, publish, run };
}

describe("DEX exit-route turnover watchdog", () => {
  beforeEach(() => {
    sendToChatMock.mockClear();
    sendToChatMock.mockResolvedValue({ ok: true });
  });
  it("stays healthy when the published route set does not turn over", async () => {
    const coinRoutes = routes("route-a", "route-b");
    const result = await runDexExitRouteTurnoverWatchdog(watchdogDb(
      [publishedRow("coin-a", coinRoutes)],
      previousSnapshot([{ stablecoinId: "coin-a", routes: coinRoutes }]),
    ));

    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({
      changedCoinCount: 0,
      alertingCoinCount: 0,
      candidateCoinCount: 0,
      highestObservedTurnover: 0,
      worstOffenders: [],
    });
  });

  it("reports partial turnover and evidence-kind changes below the alert threshold", async () => {
    const result = await runDexExitRouteTurnoverWatchdog(watchdogDb(
      [publishedRow("coin-a", [
        { routeId: "route-a" },
        { routeId: "route-b" },
        { routeId: "route-c", evidenceKind: "measured-executable-depth" },
        { routeId: "route-e" },
      ])],
      previousSnapshot([{ stablecoinId: "coin-a", routes: [
        { routeId: "route-a" },
        { routeId: "route-b" },
        { routeId: "route-c" },
        { routeId: "route-d" },
      ] }]),
    ));

    const metadata = metadataOf(result);
    expect(result.status).toBe("ok");
    expect(metadata.highestObservedTurnover).toBe(0.4);
    expect(metadata.changedCoinCount).toBe(1);
    expect(metadata.evidenceKindChangedRouteCount).toBe(1);
    expect(metadata.alertingCoinCount).toBe(0);
    expect(metadata.candidateCoinCount).toBe(0);
  });

  it("opens a candidate instead of alerting when the snapshot has none", async () => {
    const db = watchdogDb([publishedRow("coin-a", routes("route-a", "route-b", "route-e", "route-f"))],
      previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a", "route-b", "route-c", "route-d") }]));
    const result = await runDexExitRouteTurnoverWatchdog(db), write = snapshotOf(db);
    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({ baselineCreated: false, comparedCoinCount: 1, alertingCoinCount: 0, candidateCoinCount: 1 });
    expect(metadataOf(result).candidates[0]).toMatchObject({ stablecoinId: "coin-a", generationId: CURRENT, jaccardDistance: 0.666667, addedRouteCount: 2, removedRouteCount: 2 });
    expect(write.coins[0].routes.map((r: { routeId: string }) => r.routeId)).toEqual(["route-a", "route-b", "route-c", "route-d"].map(canonicalRouteId));
    expect(write.candidates).toHaveLength(1); expect(write.pendingPartialAlert).toBeUndefined();
  });

  it("degrades and names the coin when divergence sustains across two published generations", async () => {
    const db = watchdogDb([publishedRow("coin-a", routes("route-a", "route-b", "route-e", "route-f"))],
      previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a", "route-b", "route-c", "route-d") }],
        { candidates: [{ stablecoinId: "coin-a", jaccardDistance: 0.666667, addedRouteCount: 2, removedRouteCount: 2 }] }));
    const result = await runDexExitRouteTurnoverWatchdog(db), write = snapshotOf(db);
    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({ turnoverAlertThreshold: DEX_EXIT_ROUTE_TURNOVER_ALERT_THRESHOLD, alertingCoinCount: 1, candidateCoinCount: 0 });
    expect(metadataOf(result).worstOffenders).toEqual([expect.objectContaining({ stablecoinId: "coin-a", jaccardDistance: 0.666667, addedRouteCount: 2, removedRouteCount: 2 })]);
    expect(write.coins[0].routes.map((r: { routeId: string }) => r.routeId)).toEqual(["route-a", "route-b", "route-e", "route-f"].map(canonicalRouteId));
    expect(write.candidates).toBeUndefined();
    expect(write.pendingPartialAlert.worstOffenders[0]).toMatchObject({ stablecoinId: "coin-a" });
  });

  it("creates a baseline without alerting on the first-ever run", async () => {
    const db = watchdogDb([publishedRow("coin-a", routes("route-a"))], null);
    const result = await runDexExitRouteTurnoverWatchdog(db);
    const write = db.getHistory().find((e) => e.sql.includes("INSERT INTO cache"));
    expect(result.status).toBe("ok");
    expect(metadataOf(result)).toMatchObject({ baselineCreated: true, previousGenerationId: null, alertingCoinCount: 0 });
    expect(JSON.parse(String(write?.binds[1])).coins[0].routes[0].routeId).toBe(canonicalRouteId("route-a"));
    expect(String(write?.binds[1])).not.toContain("requestedNotionalUsd");
  });

  it("treats two provider replacements as the same physical pool and output", async () => {
    const previous = previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a", "route-b", "route-c") }]);
    const current = publishedRow("coin-a", [
      { routeId: "provider-two-a", poolId: "Ethereum:ROUTE-A", evidenceKind: "measured-executable-depth" },
      { routeId: "provider-two-b", poolId: "route-b" }, { routeId: "route-c" },
    ]);
    const db = watchdogDb([current], previous);
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(db))).toMatchObject({ comparedCoinCount: 1, candidateCoinCount: 0, highestObservedTurnover: 0, evidenceKindChangedRouteCount: 1 });
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(watchdogDb([current], lastSnapshotWrite(db), SUSTAINED)))).toMatchObject({ alertingCoinCount: 0 });
  });

  it.each(["unknown", "unsupported"] as const)("retains the baseline without confirming loss through %s coverage", async (status) => {
    const baseline = previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a") }]);
    const candidateDb = watchdogDb([publishedRow("coin-a", [])], baseline, CURRENT);
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(candidateDb)).candidateCoinCount).toBe(1);
    let previous = lastSnapshotWrite(candidateDb);
    for (const generation of [SUSTAINED, AFTER]) {
      const gapDb = watchdogDb([publishedRow("coin-a", [], status)], previous, generation);
      expect(metadataOf(await runDexExitRouteTurnoverWatchdog(gapDb))).toMatchObject({
        comparedCoinCount: 0, candidateCoinCount: 0, alertingCoinCount: 0, coverageGapCoinCount: 1, coverageGapReasons: { [`coverage-${status}`]: 1 },
      });
      expect(snapshotOf(gapDb).coins).toEqual(JSON.parse(baseline).coins);
      previous = lastSnapshotWrite(gapDb);
    }
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(watchdogDb([publishedRow("coin-a", [])], previous, RECOVERY))))
      .toMatchObject({ comparedCoinCount: 1, candidateCoinCount: 1, alertingCoinCount: 0 });
  });

  it.each([
    "executionCapabilityGate:measured-execution:quote-failed",
    "executionCapabilityGate:measured-execution:target-unresolved",
    "executionCapabilityGate:measured-execution:quote-missing",
    "executionCapabilityGate:measured-execution:budget-deferred",
    "executionCapabilityGate:measured-execution:generation-mismatch",
    "executionCapabilityGate:measured-execution:stale-observation",
    "executionCapabilityGate:curve-stableswap:transport-unavailable",
  ])("does not count two partial outages as sustained turnover (%s)", async (reason) => {
    const baseline = previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a", "route-b", "route-c") }]);
    const partial = publishedRow("coin-a", routes("route-a"), "populated", { retainedPoolCount: 3, unsupportedPoolCount: 2, unsupportedReasons: { [reason]: 2 } });
    let previous: string | null = baseline;
    for (const generation of [CURRENT, SUSTAINED]) {
      const db = watchdogDb([partial], previous, generation);
      expect(metadataOf(await runDexExitRouteTurnoverWatchdog(db))).toMatchObject({
        comparedCoinCount: 0, candidateCoinCount: 0, alertingCoinCount: 0, coverageGapCoinCount: 1, coverageGapReasons: { [reason]: 1 },
      });
      expect(snapshotOf(db).coins).toEqual(JSON.parse(baseline).coins);
      expect(snapshotOf(db).pendingPartialAlert).toBeUndefined();
      previous = lastSnapshotWrite(db);
    }
    const certifiedEmpty = publishedRow("coin-a", [], "populated", { unsupportedReasons: { deploymentCensusUnsupportedMethod: 1 } });
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(watchdogDb([certifiedEmpty], previous, AFTER))))
      .toMatchObject({ comparedCoinCount: 1, candidateCoinCount: 1, alertingCoinCount: 0 });
  });

  it("never alerts on a one-generation lane blip that vanishes and returns", async () => {
    const coinRoutes = routes("route-a", "route-b", "route-c", "route-d");
    const blipDb = watchdogDb([publishedRow("coin-a", [])], previousSnapshot([{ stablecoinId: "coin-a", routes: coinRoutes }]), CURRENT);
    const blip = await runDexExitRouteTurnoverWatchdog(blipDb);
    expect(blip.status).toBe("ok");
    expect(metadataOf(blip)).toMatchObject({ changedCoinCount: 1, highestObservedTurnover: 1, alertingCoinCount: 0, candidateCoinCount: 1 });
    const recoveryDb = watchdogDb([publishedRow("coin-a", coinRoutes)], lastSnapshotWrite(blipDb), RECOVERY);
    const recovery = await runDexExitRouteTurnoverWatchdog(recoveryDb);
    expect(recovery.status).toBe("ok");
    expect(metadataOf(recovery)).toMatchObject({ alertingCoinCount: 0, candidateCoinCount: 0, clearedCandidateCount: 1 });
    expect(snapshotOf(recoveryDb).candidates).toBeUndefined(); expect(snapshotOf(recoveryDb).pendingWipeoutAlert).toBeUndefined();
  });

  it("retains sustained 3-of-4 route removal without credentials after comparison advances", async () => {
    const firstDb = lossDb();
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(firstDb))).toMatchObject({ candidateCoinCount: 1 });
    const secondDb = lossDb(lastSnapshotWrite(firstDb)!, SUSTAINED);
    const second = await runDexExitRouteTurnoverWatchdog(secondDb), secondMetadata = metadataOf(second);
    expect(second.status).toBe("ok");
    expect(secondMetadata.worstOffenders[0]).toMatchObject({ stablecoinId: "coin-a", previousRouteCount: 4, currentRouteCount: 1, removedRouteCount: 3, jaccardDistance: 0.75 });
    const thirdDb = lossDb(lastSnapshotWrite(secondDb)!, AFTER);
    const third = await runDexExitRouteTurnoverWatchdog(thirdDb), thirdMetadata = metadataOf(third);
    expect(third.status).toBe("ok");
    expect(thirdMetadata).toMatchObject({ alertingCoinCount: 0, pendingAlertCleared: false });
    expect(thirdMetadata.reason).toBeUndefined(); expect(thirdMetadata.quality).toBeUndefined();
    expect(secondMetadata.quality).toEqual({ reason: "dex-route-turnover-threshold" });
    expect(snapshotOf(thirdDb).pendingPartialAlert).toEqual(snapshotOf(secondDb).pendingPartialAlert);
  });

  it("queues partial turnover without advancing lastDeliveredAt, keeps 24h coin cooldown, and pages coin-B wipeout", async () => {
    const { sqlite, read, publish, run } = sqliteWatchdogReplay();
    const dayClock = Date.UTC(2026, 7, 22, 12, 0, 0);
    const clock = vi.spyOn(Date, "now").mockReturnValue(dayClock);
    const step = async (id: string, rem: string[], tvl: number) => { publish(id, rem, tvl); return run(); };
    await step(PREVIOUS, ["a", "b", "c", "d"], 100_000);
    await step(CURRENT, ["a"], 100_000);
    expect(metadataOf(await step(SUSTAINED, ["a"], 100_000)).alertingCoinCount).toBe(0);
    await step("dex-mat-0", ["a", "b", "c", "d"], 1_000_000);
    await step("dex-mat-1", ["a"], 1_000_000);
    expect(metadataOf(await step("dex-mat-2", ["a"], 1_000_000)).operatorAlert).toMatchObject({ episodeActive: true, queuedDigest: true, sent: false });
    expect(sendToChatMock).not.toHaveBeenCalled();
    expect(read(OPERATOR_ALERT_RECEIPT_KEYS.turnover)?.lastDeliveredAt).toBeNull();
    expect(read(OPERATOR_DIGEST_QUEUE_KEY)?.items[0]?.headline).toContain("exit-route turnover");
    clock.mockReturnValue(dayClock + 3_600 * 1_000);
    await step("dex-cool-1", ["a", "b", "c", "d"], 1_000_000);
    await step("dex-cool-2", [], 1_000_000);
    expect(metadataOf(await step("dex-cool-3", [], 1_000_000))).toMatchObject({ alertingCoinCount: 0, cooldownSuppressedCoinCount: 1 });
    // Distinct coin-b wipeout must NOT be suppressed while coin-a's episode is active.
    const pair = (id: string, a: string[], b: string[]) => {
      sqlite.exec("UPDATE dex_liquidity_publication_generations SET state = 'staged'");
      sqlite.prepare("INSERT INTO dex_liquidity_publication_generations (generation_id, started_at, state, expected_row_count, created_at, published_at) VALUES (?, 1, 'published', 2, 1, 1)").run(id);
      for (const [cid, rs] of [["coin-a", a], ["coin-b", b]] as const) {
        const r = publishedRow(cid, routes(...rs), "populated", {}, { effectiveTvlUsd: 1e6, totalTvlUsd: 1e6 });
        sqlite.prepare("INSERT INTO dex_liquidity_run_rows (generation_id, stablecoin_id, symbol, total_tvl_usd, effective_tvl_usd, updated_at, score_components_json) VALUES (?, ?, ?, ?, ?, 1, ?)").run(id, r.stablecoin_id, r.symbol, r.total_tvl_usd, r.effective_tvl_usd, r.score_components_json);
      }
    };
    pair("dex-b-0", ["a"], ["x", "y", "z"]); await run();
    pair("dex-b-1", ["a"], []); await run();
    pair("dex-b-2", ["a"], []);
    expect(metadataOf(await run()).operatorAlert).toMatchObject({ sent: true, deliveryFailed: false });
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
    const body = String(sendToChatMock.mock.calls[0]?.[1] ?? "");
    expect(body).toContain("COIN-B (coin-b)"); expect(body).toContain("lost all DEX exit routes");
    expect(body).toContain("https://ops.pharos.watch/admin/pipeline/"); expect(body).not.toContain("Historical published generation");
  });

  it.each([false, true])("replays original failed delivery through newer, duplicate, absent and recovered observations (recover=%s)", async (recover) => {
    const { sqlite, read, publish, run } = sqliteWatchdogReplay();
    // Daytime Europe/Paris (12:00 UTC = 14:00 CEST) so P2 wipeout attempts immediate delivery.
    const startSec = Date.UTC(2026, 7, 22, 12, 0, 0) / 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(startSec * 1_000);
    const snapshot = () => read(SNAPSHOT_KEY);
    const receipt = () => read(OPERATOR_ALERT_RECEIPT_KEYS.turnover);
    for (const [id, remaining] of [
      [PREVIOUS, ["a", "b", "c", "d"]], [CURRENT, []],
    ] as const) {
      publish(id, [...remaining]);
      await run(false);
      expect(receipt()).toMatchObject({ version: 1, producer: "turnover", pendingSince: null, operatorConfigured: false });
    }
    publish(SUSTAINED, []);
    sendToChatMock.mockImplementation(async () => {
      expect(snapshot().pendingWipeoutAlert.generationId).toBe(SUSTAINED);
      expect(read(LEGACY_SNAPSHOT_KEY)).toBeNull();
      expect(receipt().pendingSince).toBe(startSec);
      return { ok: false };
    });
    const failed = await run();
    expect(failed.status).toBe("degraded");
    expect(metadataOf(failed)).toMatchObject({
      reason: "operator-alert-delivery-failed",
      operatorAlert: { episodeActive: true, sent: false, deliveryFailed: true, deliveryErrorClass: "unknown" },
    });
    const original = snapshot().pendingWipeoutAlert;
    const pendingReceipt = receipt();
    const update = sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?");
    for (const key of [SNAPSHOT_KEY, ALERT_STATE_KEY]) {
      const stored = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key);
      sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, 1)").run(key, "{");
      await expect(run()).rejects.toThrow("Invalid DEX exit-route turnover");
      expect(receipt()).toEqual(pendingReceipt);
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key)?.value).toBe("{");
      if (stored) update.run(stored.value, key);
      else sqlite.prepare("DELETE FROM cache WHERE key = ?").run(key);
    }
    expect(sendToChatMock).toHaveBeenCalledTimes(1);
    for (const id of [AFTER, null, RECOVERY]) {
      clock.mockReturnValue(Date.now() + 60_000);
      if (id) publish(id, recover ? ["a", "b", "c", "d"] : ["a"]);
      else sqlite.exec("UPDATE dex_liquidity_publication_generations SET state = 'staged'");
      let calls = sendToChatMock.mock.calls.length;
      for (const configured of [true, false, true]) {
        await run(configured);
        if (configured) calls++;
        expect(sendToChatMock).toHaveBeenCalledTimes(calls);
        expect(snapshot().pendingWipeoutAlert).toEqual(original);
        expect(receipt()).toMatchObject({
          pendingSince: startSec, lastDeliveredAt: null,
          reason: configured ? "operator-alert-delivery-failed" : "operator-alert-credentials-missing",
        });
      }
      if (id) expect(snapshot().generationId).toBe(id);
    }
    sendToChatMock.mockResolvedValue({ ok: true });
    const callsBeforeAcceptance = sendToChatMock.mock.calls.length;
    const accepted = await run();
    expect(read(ALERT_STATE_KEY)).toMatchObject({
      active: true,
      generationId: SUSTAINED,
      sentAtSec: Date.now() / 1000,
      coinSentAtSec: { "coin-a": Date.now() / 1000 },
    });
    expect(sendToChatMock).toHaveBeenCalledTimes(callsBeforeAcceptance + 1);
    expect(metadataOf(accepted).operatorAlert).toMatchObject({
      episodeActive: true, sent: true, deliveryFailed: false,
    });
    expect(String(sendToChatMock.mock.calls[0]?.[1] ?? "")).not.toContain("Historical published generation");
    expect(String(sendToChatMock.mock.calls.at(-1)?.[1] ?? "")).toContain(`Historical published generation (${SUSTAINED})`);
    expect(snapshot().pendingWipeoutAlert).toBeUndefined();
    expect(receipt()).toMatchObject({ pendingSince: null, lastDeliveredAt: Date.now() / 1000 });
    const calls = sendToChatMock.mock.calls.length;
    await run();
    expect(sendToChatMock).toHaveBeenCalledTimes(calls);
    publish("quiet", recover ? ["a", "b", "c", "d"] : []);
    await run();
    expect(sendToChatMock).toHaveBeenCalledTimes(calls);
  });

  it("does not alert on single-route flaps of tiny route sets, even a lone route briefly vanishing", async () => {
    const flapDb = watchdogDb([publishedRow("coin-a", routes("route-a", "route-b")), publishedRow("coin-b", [])],
      previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a") }, { stablecoinId: "coin-b", routes: routes("route-a") }]), CURRENT);
    const flap = await runDexExitRouteTurnoverWatchdog(flapDb);
    expect(flap.status).toBe("ok");
    expect(metadataOf(flap)).toMatchObject({ changedCoinCount: 2, highestObservedTurnover: 1, alertingCoinCount: 0, candidateCoinCount: 1 });
    const back = await runDexExitRouteTurnoverWatchdog(watchdogDb([publishedRow("coin-a", routes("route-a")), publishedRow("coin-b", routes("route-a"))], lastSnapshotWrite(flapDb), RECOVERY));
    expect(back.status).toBe("ok");
    expect(metadataOf(back)).toMatchObject({ alertingCoinCount: 0, candidateCoinCount: 0 });
  });

  it("never alerts on sustained pure route additions, including a coin gaining its first routes", async () => {
    const rows = [publishedRow("coin-a", routes("route-a", "route-b", "route-c")), publishedRow("coin-b", routes("route-x", "route-y"))];
    const firstDb = watchdogDb(rows, previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a") }, { stablecoinId: "coin-b", routes: [] }]), CURRENT);
    const first = await runDexExitRouteTurnoverWatchdog(firstDb);
    expect(first.status).toBe("ok");
    expect(metadataOf(first)).toMatchObject({ alertingCoinCount: 0, candidateCoinCount: 0, highestObservedTurnover: 1 });
    const firstWrite = snapshotOf(firstDb);
    expect(firstWrite.candidates).toBeUndefined();
    expect(firstWrite.coins).toEqual(expect.arrayContaining([expect.objectContaining({
      stablecoinId: "coin-a", routes: ["route-a", "route-b", "route-c"].map((p) => expect.objectContaining({ routeId: canonicalRouteId(p) })),
    })]));
    const secondDb = watchdogDb(rows, lastSnapshotWrite(firstDb), SUSTAINED);
    const second = await runDexExitRouteTurnoverWatchdog(secondDb);
    expect(second.status).toBe("ok");
    expect(metadataOf(second)).toMatchObject({ alertingCoinCount: 0, candidateCoinCount: 0 });
    expect(snapshotOf(secondDb).pendingPartialAlert).toBeUndefined();
  });

  it("never alerts on a sustained one-for-one route swap of a single-route coin", async () => {
    const firstDb = watchdogDb([publishedRow("coin-a", routes("route-new"))], previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-old") }]), CURRENT);
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(firstDb))).toMatchObject({ alertingCoinCount: 0, candidateCoinCount: 0, highestObservedTurnover: 1 });
    expect(snapshotOf(firstDb).candidates).toBeUndefined();
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(watchdogDb([publishedRow("coin-a", routes("route-new"))], lastSnapshotWrite(firstDb), SUSTAINED))))
      .toMatchObject({ alertingCoinCount: 0, candidateCoinCount: 0 });
  });

  it.each([[["route-a"]], [["route-a", "route-b"]]])("treats a coin losing all %j routes as complete turnover only when sustained", async (lost) => {
    const firstDb = watchdogDb([publishedRow("coin-a", [])], previousSnapshot([{ stablecoinId: "coin-a", routes: routes(...lost) }]), CURRENT);
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(firstDb))).toMatchObject({ candidateCoinCount: 1 });
    const second = await runDexExitRouteTurnoverWatchdog(watchdogDb([publishedRow("coin-a", [])], lastSnapshotWrite(firstDb), SUSTAINED));
    expect(second.status).toBe("ok");
    expect(metadataOf(second).worstOffenders[0]).toMatchObject({ stablecoinId: "coin-a", previousRouteCount: lost.length, currentRouteCount: 0, jaccardDistance: 1, removedRouteCount: lost.length });
  });

  it("keeps the baseline and does not alert when a tracked coin leaves the active roster", async () => {
    const previous = previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a1", "route-a2") }, { stablecoinId: "coin-x", routes: routes("route-x1", "route-x2", "route-x3") }]);
    const rosterRows = [publishedRow("coin-a", routes("route-a1", "route-a2"))];
    const firstDb = watchdogDb(rosterRows, previous, CURRENT);
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(firstDb))).toMatchObject({ comparedCoinCount: 1, changedCoinCount: 0, alertingCoinCount: 0, candidateCoinCount: 0, worstOffenders: [] });
    expect(snapshotOf(firstDb).coins.find((c: { stablecoinId: string }) => c.stablecoinId === "coin-x").routes)
      .toEqual(["route-x1", "route-x2", "route-x3"].map((r) => ({ routeId: canonicalRouteId(r), evidenceKind: "reserve-based-amm-simulation" })));
    const secondDb = watchdogDb(rosterRows, lastSnapshotWrite(firstDb), RECOVERY);
    expect(metadataOf(await runDexExitRouteTurnoverWatchdog(secondDb))).toMatchObject({ alertingCoinCount: 0, worstOffenders: [] });
    expect(snapshotOf(secondDb).pendingPartialAlert).toBeUndefined();
  });

  it("skips a rerun against the same published generation without changing comparison state", async () => {
    const db = watchdogDb([publishedRow("coin-a", routes("route-a", "route-b", "route-e", "route-f"))],
      previousSnapshot([{ stablecoinId: "coin-a", routes: routes("route-a", "route-b", "route-c", "route-d") }], { generationId: CURRENT }), CURRENT);
    const result = await runDexExitRouteTurnoverWatchdog(db);
    expect(result.status).toBe("skipped_neutral");
    expect(metadataOf(result)).toMatchObject({ reason: "no-new-published-dex-generation" });
    expect(lastSnapshotWrite(db)).toBeNull();
    expect(db.getHistory().some((e) => e.binds[0] === OPERATOR_ALERT_RECEIPT_KEYS.turnover && e.sql.includes("INSERT INTO cache"))).toBe(true);
  });
});
