import { afterEach, describe, expect, it, vi } from "vitest";
import * as hashing from "@shared/lib/sha256";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { MintBurnPerCoinResponseSchema } from "@shared/types/mint-burn";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { getMintBurnConfigsForStablecoin, MINT_BURN_CONFIGS, type MintBurnContractConfig } from "../mint-burn-contracts";
import { ACTIVE_MINT_BURN_CONFIGS } from "../mint-burn-pipeline/flow-aggregate";
import { withoutActiveMintBurn } from "../../api/__tests__/mint-burn-flows.test-support";
import { handleMintBurnFlows } from "../../api/mint-burn-flows";
import { makeMintBurnConfig } from "../../test-helpers/__shared/mint-burn-config";
import { mintBurnConfigKey } from "../mint-burn-contract-identity";
import { upsertMintBurnSyncState } from "../mint-burn-pipeline/sync-state";
import { MINT_BURN_LEGACY_CUTOVER, mintBurnScanFingerprint } from "../mint-burn-pipeline/scan-coverage";
import {
  MINT_BURN_WATERMARK_MAX_AGE_SEC,
  readMintBurnWindowContext as readContext,
  resolveMintBurnWatermark,
  finalizeMintBurnFlowResponse,
  buildCoinCoverageMap,
  buildHourlyFlowSeries,
  mintBurnScanWindow,
  ETHEREUM_CHAIN_ID,
  readMintBurnCronSnapshot,
} from "../mint-burn-flows-service";
import {
  compactMintBurnPublication,
  isGrandfatheredMintBurnConfig,
  mintBurnDisabledReason,
  resolveMintBurnDisabledSymbolPolicy,
  resolveMintBurnDisabledSymbols,
  syncMintBurnPublicationPolicy,
} from "../mint-burn-publication";
import { aggregateFlowCacheKey } from "../mint-burn-flow-cache-keys";
import { isMintBurnBridgeSpoke, isCanonicalMintBurnPair } from "../mint-burn-canonical-chain";
import { MINT_BURN_CONFIG_SPECS } from "../mint-burn-contracts-data";
import { buildChainRpcs, getRpcAuth } from "../chain-registry";
import { mintBurnRpcEndpoints } from "../mint-burn-pipeline/rpc";
import { DWELLIR_CHAINS } from "@shared/lib/dwellir-chains";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeMintBurnScanSegments } from "../../test-helpers/__shared/mint-burn";
import type { MintBurnScanSegment } from "../mint-burn-pipeline/scan-coverage";
import { computeMintBurnSyncFreshnessStatus, resolveMintBurnFreshnessConfig } from "../mint-burn-health-config";
import {
  getMintBurnTrackedChains,
  sumMcapForTrackedChains,
  sumWindowStartSupplyForTrackedChains,
} from "../mint-burn-mcap-weighting";
import {
  parsePublishedMintBurnGauge,
  readPublishedMintBurnGauge,
  PUBLISHED_GAUGE_MAX_AGE_SEC,
  PUBLISHED_GAUGE_STALE_AFTER_SEC,
} from "../mint-burn-published-gauge";

const fixtures = createLatestSchemaFixtureTracker();
const end = Date.parse("2027-02-01T12:00:00Z") / 1000;
const day = 86400;
const config = makeMintBurnConfig({ chain: MINT_BURN_CONFIGS.find((entry) => entry.chain.chainId === "base")!.chain });
const byId = (id: string) => getMintBurnConfigsForStablecoin(id).filter((entry) => entry.chain.chainId === "ethereum");
const usdc = byId("usdc-circle")[0];
const pausedKeys = (sqlite: ReturnType<typeof fixtures.open>["sqlite"]) => JSON.parse(String(
  (sqlite.prepare("SELECT paused_keys FROM mint_burn_publication_policy WHERE id = 1").get() as { paused_keys: string }).paused_keys));
const readScope = (db: D1Database, now: number, configs: readonly MintBurnContractConfig[]) => readContext(db, now,
  [...configs, ...ACTIVE_MINT_BURN_CONFIGS.filter((entry) => !configs.some((config) => mintBurnConfigKey(config) === mintBurnConfigKey(entry)))
    .map((entry) => ({ ...entry, enabled: false }))]);
async function proofFor(db: D1Database, entry: MintBurnContractConfig, days: number, to = end, fromBlock = 1, toBlock = 100) {
  await upsertMintBurnSyncState(db, mintBurnConfigKey(entry), toBlock, "monotonic-max", {
    configKey: mintBurnConfigKey(entry), configFingerprint: mintBurnScanFingerprint(entry), chainId: entry.chain.chainId,
    fromBlock, toBlock, fromTimestamp: to - days * day, toTimestamp: to, finalizedBlock: toBlock, acceptedAt: to + day,
  });
}
async function proof(db: D1Database, days: number, to = end, fromBlock = 1, toBlock = 100) {
  await proofFor(db, config, days, to, fromBlock, toBlock);
}

describe("mint/burn durable publication admission", () => {
  afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

  it("explicitly grandfathers every pre-gate key without fabricating scan coverage", async () => {
    const { db } = fixtures.open();
    const legacy = MINT_BURN_CONFIGS.filter(isGrandfatheredMintBurnConfig);
    expect(legacy).toHaveLength(120);
    const scope = await readContext(db, end, MINT_BURN_CONFIGS);
    const enabledLegacy = legacy.filter((entry) => !isMintBurnBridgeSpoke(entry.stablecoinId, entry.chain.chainId));
    expect(scope.configs).toEqual(enabledLegacy);
    expect(scope.diagnosticConfigs).toEqual(legacy);
    expect(scope.publication.legs.find((leg) => leg.stablecoinId === "meusd-mezo")).toMatchObject({
      chainId: "ethereum", status: "disabled", reason: "operator-disabled",
    });
    expect(scope.publication.legs.filter((leg) => leg.status === "admitted")
      .every((leg) => leg.reason === "legacy-grandfathered")).toBe(true);
    expect(scope.watermark).toEqual(resolveMintBurnWatermark(end, enabledLegacy, new Map()));
  });

  it("retries transient D1 overload in readMintBurnWindowContext with resource-window backoff only when opted in", async () => {
    vi.useFakeTimers();
    try {
      const { db } = fixtures.open();
      const err = new Error("D1_ERROR: Currently processing a long-running import.");
      for (const withCronSignal of [false, true]) {
        let attempts = 0;
        const flakyDb = {
          ...db,
          batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
            attempts++;
            if (attempts === 1) throw err;
            return db.batch<T>(statements);
          },
        } as D1Database;
        const pending = readContext(
          flakyDb,
          end,
          [usdc],
          withCronSignal ? { signal: new AbortController().signal } : undefined,
        );
        await vi.advanceTimersByTimeAsync(9_999);
        expect(attempts).toBe(withCronSignal ? 1 : 2);
        await vi.runAllTimersAsync();
        const scope = await pending;
        expect(scope.configs).toEqual([usdc]);
        expect(attempts).toBe(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires 90 days of current-fingerprint proof, persists admission, and retains a stalled admitted leg", async () => {
    const { db, sqlite } = fixtures.open();
    await proof(db, 31);
    let scope = await readScope(db, end + 60, [config]);
    expect(scope.configs).toEqual([]);
    expect(scope.diagnosticConfigs).toEqual([]);
    expect(scope.publication.legs[0]).toMatchObject({ status: "pending-admission", reason: "baseline-incomplete", coveredSeconds: 31 * day });
    await proof(db, 90);
    scope = await readScope(db, end + 60, [config]);
    expect(scope.configs).toEqual([config]);
    expect(sqlite.prepare("SELECT baseline_to - baseline_from AS seconds FROM mint_burn_admission").get()).toEqual({ seconds: 90 * day });
    await syncMintBurnPublicationPolicy(db, [], end);
    scope = await readScope(db, end + 10 * day, [config]);
    expect(scope.configs).toEqual([config]);
    expect(scope.watermark.unavailableReason).toBe("scan-watermark-stale");
    expect(pausedKeys(sqlite)).toEqual([]);
    sqlite.prepare("DELETE FROM mint_burn_scan_coverage").run();
    scope = await readScope(db, end, [config]);
    expect(scope.watermark.unavailableReason).toBe("scan-watermark-unavailable");
    expect(scope.configs).toEqual([config]);
    expect(pausedKeys(sqlite)).toEqual([]);
    const revised = { ...config, decimals: config.decimals + 1 };
    expect((await readScope(db, end + 60, [revised])).configs).toEqual([revised]);
  });

  it.each(["stale", "missing", "edited", "grandfathered"])("quarantines %s proof only through reactivation catch-up", async (defect) => {
    const { db, sqlite } = fixtures.open();
    let stalled = defect === "grandfathered" ? usdc : { ...usdc, chain: config.chain, contractAddress: "0x0000000000000000000000000000000000000002" };
    const freshKey = mintBurnConfigKey(config);
    const stalledKey = mintBurnConfigKey(stalled);
    await proof(db, 90);
    await proofFor(db, stalled, 90);
    expect((await readScope(db, end + 60, [config, stalled])).configs).toEqual([config, stalled]);
    await syncMintBurnPublicationPolicy(db, [], end + 60, [freshKey, stalledKey]);
    const now = end + MINT_BURN_WATERMARK_MAX_AGE_SEC + 3600;
    await proofFor(db, config, 1, now, 101, 200);
    if (defect === "missing") sqlite.prepare("DELETE FROM mint_burn_scan_coverage WHERE config_key = ?").run(stalledKey);
    if (defect === "edited") stalled = { ...stalled, decimals: stalled.decimals + 1 };
    const gated = await readScope(db, now, [config, stalled]);
    expect(gated.diagnosticConfigs).toEqual([config, stalled]);
    expect(gated.configs).toEqual([config]);
    expect(gated.watermark).toMatchObject({ timestamp: now, unavailableReason: null });
    expect(gated.publication.legs.find((leg) => leg.configKey === stalledKey))
      .toMatchObject({ status: "pending-admission", reason: "reactivation-pending" });
    // The quarantine is durable, so a fresher frontier alone cannot re-admit it.
    expect(pausedKeys(sqlite)).toContain(stalledKey);
    await proofFor(db, stalled, 1, now - 3600, 101, 200);
    expect((await readScope(db, now + 60, [config, stalled])).configs).toEqual([config]);
    await proofFor(db, stalled, 1, now, 201, 300);
    expect((await readScope(db, now + 120, [config, stalled])).configs).toEqual([config, stalled]);
    expect(pausedKeys(sqlite)).not.toContain(stalledKey);
  });

  it.each(["shared-only", "independent", "stale-sibling", "stale", "dirty", "gapped", "non-overlapping", "partial"])(
    "proves survivors after bucket closure: %s", async (defect) => {
      const { db, sqlite } = fixtures.open();
      const siblings = byId("buidl-blackrock");
      const roster = defect === "shared-only" ? siblings : [...siblings, config];
      if (defect === "non-overlapping" || defect === "partial") roster.push(usdc);
      for (const entry of roster) await proofFor(db, entry, 90);
      await readScope(db, end, roster);
      await syncMintBurnPublicationPolicy(db, [], end, roster.map(mintBurnConfigKey));
      const paused = pausedKeys(sqlite);
      sqlite.prepare("DELETE FROM mint_burn_scan_coverage WHERE config_key != ?").run(mintBurnConfigKey(siblings[1]));
      if (defect === "stale-sibling") sqlite.prepare("DELETE FROM mint_burn_scan_coverage").run();
      else roster[1] = siblings[1] = { ...siblings[1], decimals: siblings[1].decimals + 1 };
      await proofFor(db, siblings[0], 1);
      if (defect === "stale") await proof(db, 1, end - day);
      else if (defect === "dirty") {
        await proof(db, 1);
        for (let hour = end - 9 * 3600; hour < end; hour += 3600) sqlite.prepare(
          "INSERT INTO mint_burn_dirty_hours VALUES (?, ?, ?)").run(config.stablecoinId, config.chain.chainId, hour);
      } else if (defect === "gapped" || defect === "partial") {
        await proof(db, 0.5 / 24, end - 1800, 1, 10);
        await proof(db, 0.5 / 24, end, 12, 20);
        if (defect === "partial") await proofFor(db, usdc, 1);
      } else if (defect === "non-overlapping") {
        await proofFor(db, usdc, 1 / 24, end - 3600);
        await proof(db, 1 / 24);
      } else if (defect === "independent" || defect === "stale-sibling") {
        await proof(db, 1);
        if (defect === "stale-sibling") await proofFor(db, siblings[1], 1, end - day);
      }
      const scope = await readScope(db, end, roster);
      const isolated = defect === "independent" || defect === "stale-sibling";
      expect(scope.configs).toEqual(isolated ? [config] : roster);
      expect(scope.watermark.unavailableReason).toBe(isolated ? null : "scan-watermark-unavailable");
      if (defect === "partial") {
        await readContext(db, end, [...siblings, usdc]);
        expect((await readScope(db, end, roster)).watermark.unavailableReason).toBe("scan-watermark-unavailable");
      }
      expect(pausedKeys(sqlite).sort()).toEqual([...paused, ...(isolated ? siblings.map(mintBurnConfigKey) : [])].sort());
      if (defect === "independent") {
        const later = end + 3600;
        await proof(db, 1, later, 101, 200);
        await proofFor(db, siblings[1], 1, later, 101, 200);
        const held = await readScope(db, later, roster);
        expect(held.configs).toEqual([config]);
        expect(held.publication.legs.slice(0, 2).map((leg) => leg.reason)).toEqual(["reactivation-pending", "reactivation-pending"]);
        expect(pausedKeys(sqlite).sort()).toEqual([...paused, ...siblings.map(mintBurnConfigKey)].sort());
        await proofFor(db, siblings[0], 1, later, 101, 200);
        expect((await readScope(db, later, roster)).configs).toEqual(roster);
        expect(pausedKeys(sqlite).sort()).toEqual(paused.sort());
      }
    },
  );

  it("compacts publication diagnostics while retaining exact admitted pairs and non-admitted reasons", async () => {
    const { db } = fixtures.open();
    const { publication } = await readContext(db, end, MINT_BURN_CONFIGS);
    const compact = compactMintBurnPublication(publication);
    expect(compact).toMatchObject({ legsScope: "non-admitted", legCount: MINT_BURN_CONFIGS.length,
      admittedCount: publication.legs.filter((leg) => leg.status === "admitted").length,
      pendingAdmissionCount: publication.legs.filter((leg) => leg.status === "pending-admission").length,
      disabledCount: publication.legs.filter((leg) => leg.status === "disabled").length });
    expect(compact.legs).toEqual(publication.legs.filter((leg) => leg.status !== "admitted"));
    expect(new Set(compact.admittedPairs!.map((pair) => JSON.stringify(pair)))).toEqual(new Set(publication.legs
      .filter((leg) => leg.status === "admitted").map((leg) => JSON.stringify([leg.stablecoinId, leg.chainId]))));
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(publication).length / 4);
    expect(publication.legs).toHaveLength(MINT_BURN_CONFIGS.length);
  });

  it.each(["gap", "dirty", "stale"])("rejects %s proof without latching admission", async (defect) => {
    const { db, sqlite } = fixtures.open();
    if (defect === "gap") {
      await proof(db, 45, end - 45 * day, 1, 50);
      await proof(db, 45, end, 52, 100);
    } else {
      await proof(db, 90, defect === "stale" ? end - day : end);
      if (defect === "dirty") sqlite.prepare("INSERT INTO mint_burn_dirty_hours VALUES (?, ?, ?)")
        .run(config.stablecoinId, config.chain.chainId, end - 3600);
    }
    expect((await readContext(db, end + 60, [config])).configs).toEqual([]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mint_burn_admission").get()).toEqual({ n: 0 });
  });

  it("honors the ID, config-key, symbol and enabled switches through one ingestion authority", () => {
    expect(mintBurnDisabledReason(config, new Set([config.stablecoinId]), new Set())).toBe("id-disabled");
    expect(mintBurnDisabledReason(config, new Set([mintBurnConfigKey(config).toLowerCase()]), new Set())).toBe("id-disabled");
    expect(mintBurnDisabledReason(config, new Set(), new Set([config.symbol.toUpperCase()]))).toBe("symbol-disabled");
    expect(mintBurnDisabledReason({ ...config, enabled: false }, new Set(), new Set())).toBe("config-disabled");
  });

  it("honors a symbol switch only when the symbol names one stablecoin", () => {
    const idsBySymbol = new Map<string, Set<string>>();
    for (const entry of MINT_BURN_CONFIGS) {
      const symbol = entry.symbol.toUpperCase();
      const ids = idsBySymbol.get(symbol) ?? new Set<string>();
      ids.add(entry.stablecoinId);
      idsBySymbol.set(symbol, ids);
    }
    expect([...idsBySymbol.values()].some((ids) => ids.size > 1)).toBe(true);
    for (const [symbol, ids] of idsBySymbol) {
      expect(resolveMintBurnDisabledSymbols(MINT_BURN_CONFIGS, new Set([symbol])).has(symbol), symbol).toBe(ids.size === 1);
    }
  });

  it("retains prior durable keys for an ambiguous symbol and names why it was ignored", () => {
    const yusd = MINT_BURN_CONFIGS.filter((entry) => entry.symbol.toUpperCase() === "YUSD");
    const yusdKeys = yusd.map(mintBurnConfigKey);
    const resolution = resolveMintBurnDisabledSymbolPolicy(
      MINT_BURN_CONFIGS,
      new Set(["YUSD", "NOT-A-COIN"]),
      new Set([yusdKeys[0]!]),
    );
    expect([...resolution.symbols]).toEqual([]);
    expect([...resolution.retainedKeys]).toEqual([yusdKeys[0]]);
    expect(resolution.ignored).toEqual([
      { symbol: "NOT-A-COIN", reason: "unknown-symbol", stablecoinIds: [], retainedKeys: [] },
      {
        symbol: "YUSD",
        reason: "shared-symbol",
        stablecoinIds: [...new Set(yusd.map((entry) => entry.stablecoinId.toLowerCase()))].sort(),
        retainedKeys: [yusdKeys[0]],
      },
    ]);
  });

  it.each(["disabled", "inactive", "grandfathered"])("fences %s membership until reactivation catch-up", async (state) => {
    const { db, sqlite } = fixtures.open();
    const entry = state === "grandfathered" ? usdc : config;
    const entryKey = mintBurnConfigKey(entry), incumbentKey = mintBurnConfigKey(config);
    const roster = entry === config ? [config] : [config, entry];
    await proof(db, 90);
    expect((await readContext(db, end, [config])).configs).toEqual([config]);
    if (state === "grandfathered") {
      expect(isGrandfatheredMintBurnConfig(entry)).toBe(true);
      await proofFor(db, entry, 390, end - 10 * day);
    }
    const key = aggregateFlowCacheKey(24);
    sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(key, "{}", end);
    await syncMintBurnPublicationPolicy(db, state === "disabled" ? [entryKey] : [], end + 60,
      state === "disabled" ? undefined : state === "inactive" ? [] : [incumbentKey]);
    if (state === "disabled") {
      const disabled = await readContext(db, end + 61, roster);
      expect(disabled.configs).toEqual([]);
      expect(disabled.publication.legs[0].reason).toBe("operator-disabled");
      expect((await finalizeMintBurnFlowResponse(db, key, end + 62, {}, { status: "ok", timestamp: end }, "[]")).status).toBe(503);
      expect(sqlite.prepare("SELECT key FROM cache WHERE key = ?").get(key)).toBeUndefined();
      const coinKey = "mint-burn-flows:v8:coin:usdt-tether:24";
      sqlite.prepare("INSERT INTO cache VALUES (?, '{}', ?)").run(coinKey, end + 61);
      for (const [skippedKey, persist] of [[aggregateFlowCacheKey(720), true], [coinKey, false], [coinKey, true]] as const) {
        const response = await finalizeMintBurnFlowResponse(db, skippedKey, end + 62, {}, { status: "ok", timestamp: end }, "[]", persist);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ reason: "mint-burn-publication-scope-changed" });
      }
    }
    await syncMintBurnPublicationPolicy(db, [], end + 120, roster.map(mintBurnConfigKey));
    const now = state === "grandfathered" ? end + 120 : end + day;
    const stale = await readContext(db, now, roster);
    expect(stale.configs).toEqual(entry === config ? [] : [config]);
    expect(stale.publication.legs.find((leg) => leg.configKey === entryKey))
      .toMatchObject({ status: "pending-admission", reason: "reactivation-pending" });
    if (state === "grandfathered") expect(stale.watermark).toMatchObject({ timestamp: end, ageSec: 120, unavailableReason: null });
    expect(pausedKeys(sqlite)).toContain(entryKey);
    await proofFor(db, entry, 1, Math.floor(now / 3600) * 3600, 101, 200);
    expect((await readContext(db, now + 60, roster)).configs).toEqual(roster);
    expect(pausedKeys(sqlite)).not.toContain(entryKey);
    expect((await readContext(db, end + 2 * day, roster)).configs).toEqual(roster);
  });

  it.each([false, true])("retains edited membership; isolates BUIDL with survivor=%s", async (survivor) => {
    const { db } = fixtures.open();
    const existing = byId("usdt-tether")[0];
    const revised = { ...existing, decimals: existing.decimals + 1, startBlock: existing.startBlock + 1 };
    expect(isGrandfatheredMintBurnConfig(revised)).toBe(true);
    expect((await readContext(db, end, [revised])).configs).toEqual([revised]);
    const siblings = byId("buidl-blackrock");
    for (const entry of siblings) await proofFor(db, entry, 90);
    const edited = siblings.map((entry, i) => i ? entry : { ...entry, decimals: entry.decimals + 1 });
    if (survivor) { await proof(db, 90); await readContext(db, end, [config]); }
    const scope = await readScope(db, end, [...edited, ...(survivor ? [config] : [])]);
    expect(scope.configs).toEqual(survivor ? [config] : edited);
    expect(scope.publication.legs.slice(0, 2).every((leg) => leg.status === (survivor ? "pending-admission" : "admitted"))).toBe(true);
  });

  it("holds a shared BUIDL bucket together during stale re-enable", async () => {
    const { db } = fixtures.open();
    const siblings = byId("buidl-blackrock");
    await syncMintBurnPublicationPolicy(db, [mintBurnConfigKey(siblings[0])], end);
    await syncMintBurnPublicationPolicy(db, [], end + day);
    const scope = await readContext(db, end + day, siblings);
    expect(scope.configs).toEqual([]);
    expect(scope.publication.legs.map((leg) => leg.reason)).toEqual(["reactivation-pending", "reactivation-pending"]);
  });

  it("memoizes identical fingerprints but invalidates an edited source on the same object", () => {
    const hash = vi.spyOn(hashing, "sha256Hex");
    const edited = { ...makeMintBurnConfig(), decimals: 17 };
    const first = mintBurnScanFingerprint(edited);
    expect(mintBurnScanFingerprint(edited)).toBe(first);
    expect(hash).toHaveBeenCalledTimes(1);
    edited.decimals = 16;
    expect(mintBurnScanFingerprint(edited)).not.toBe(first);
    expect(hash).toHaveBeenCalledTimes(2);
  });

  it("retries a guarded cache write on D1 overload without bypassing the policy fence", async () => {
    const { db, sqlite } = fixtures.open();
    const prepare = db.prepare.bind(db);
    let attempts = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes("INSERT INTO cache")) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        const run = bound.run.bind(bound);
        bound.run = async () => {
          if (++attempts === 1) throw new Error("D1 DB is overloaded");
          return run();
        };
        return bound;
      };
      return statement;
    });
    const key = aggregateFlowCacheKey(24);
    const response = await finalizeMintBurnFlowResponse(db, key, end, {}, { status: "ok", timestamp: end }, "[]");
    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key = ?").get(key)).toEqual({ key });
  });

  it("keeps new sibling contracts pending and disables an indivisible legacy shared bucket", async () => {
    const { db } = fixtures.open();
    const legacy = byId("buidl-blackrock");
    expect(legacy).toHaveLength(2);
    const sibling = { ...legacy[0], contractAddress: `0x${"a".repeat(40)}` };
    const scope = await readContext(db, end, [...legacy, sibling]);
    expect(scope.configs).toEqual(legacy);
    expect(scope.diagnosticConfigs).toEqual(legacy);
    expect(scope.publication.legs[2].reason).toBe("unsupported-shared-bucket");
    await syncMintBurnPublicationPolicy(db, [mintBurnConfigKey(legacy[0])], end);
    const disabled = await readContext(db, end, legacy);
    expect(disabled.configs).toEqual([]);
    expect(disabled.diagnosticConfigs).toEqual([]);
    expect(disabled.publication.legs[1].reason).toBe("shared-bucket-disabled");
  });

  it("does not let a pending sibling change an incumbent's legacy coverage", async () => {
    const { db, sqlite } = fixtures.open();
    const legacy = byId("usdt-tether")[0];
    const key = mintBurnConfigKey(legacy);
    const now = MINT_BURN_LEGACY_CUTOVER + 3600;
    await upsertMintBurnSyncState(db, key, legacy.startBlock + 100, "monotonic-max", {
      configKey: key, configFingerprint: mintBurnScanFingerprint(legacy), chainId: legacy.chain.chainId,
      fromBlock: legacy.startBlock + 1, toBlock: legacy.startBlock + 100,
      fromTimestamp: MINT_BURN_LEGACY_CUTOVER - 3600, toTimestamp: now,
      finalizedBlock: legacy.startBlock + 100, acceptedAt: now,
    });
    sqlite.prepare(`INSERT INTO mint_burn_hourly
      (stablecoin_id, chain_id, hour_ts, mint_count, burn_count, mint_volume_usd, burn_volume_usd, net_flow_usd)
      VALUES (?, ?, ?, 1, 0, 1, 0, 1)`).run(legacy.stablecoinId, legacy.chain.chainId, MINT_BURN_LEGACY_CUTOVER - 30 * day);
    const before = await readContext(db, now, [legacy]);
    const sibling = { ...legacy, contractAddress: `0x${"a".repeat(40)}` };
    const after = await readContext(db, now, [legacy, sibling]);
    expect(before.legacy.get(key)?.start).toBe(MINT_BURN_LEGACY_CUTOVER - 30 * day);
    expect(after.legacy).toEqual(before.legacy);
    expect(after.watermark).toEqual(before.watermark);
  });

  it("keeps a quarantined grandfathered key readable after its operator switch is removed", () => withoutActiveMintBurn("tbill-openeden", async () => {
    const { db, sqlite } = fixtures.open();
    const quarantined = getMintBurnConfigsForStablecoin("tbill-openeden")[0]!;
    const key = mintBurnConfigKey(quarantined);
    expect(isGrandfatheredMintBurnConfig(quarantined)).toBe(true);
    expect(ACTIVE_MINT_BURN_CONFIGS.some((entry) => entry.stablecoinId === "tbill-openeden")).toBe(false);
    const nowSec = Math.floor(Date.now() / 1000);
    const hourTs = Math.floor(nowSec / 3600) * 3600 - 3600;
    sqlite.prepare(`INSERT INTO mint_burn_hourly (stablecoin_id, chain_id, hour_ts, mint_count, burn_count,
      mint_unpriced_event_count, burn_unpriced_event_count, mint_volume_usd, burn_volume_usd, net_flow_usd)
      VALUES (?, ?, ?, 1, 0, 0, 0, 1000000, 0, 1000000)`).run(quarantined.stablecoinId, quarantined.chain.chainId, hourTs);
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd, timestamp,
       flow_type, tx_hash, block_number, explorer_tx_url)
      VALUES ('retained', ?, ?, ?, 'mint', 1000000, 1000000, ?,
        'standard', '0xfeed', 1, 'https://example.com')`).run(quarantined.stablecoinId, quarantined.symbol, quarantined.chain.chainId, hourTs);
    const activeKeys = ACTIVE_MINT_BURN_CONFIGS.map(mintBurnConfigKey);
    await syncMintBurnPublicationPolicy(db, [key], hourTs, activeKeys);
    await syncMintBurnPublicationPolicy(db, [], hourTs + 60, activeKeys);
    expect(sqlite.prepare("SELECT disabled_keys FROM mint_burn_publication_policy WHERE id = 1").get()).toEqual({ disabled_keys: "[]" });
    expect(pausedKeys(sqlite)).toContain(key);
    const body = MintBurnPerCoinResponseSchema.parse(await readJsonResponse(
      await handleMintBurnFlows(db, new URL(`https://x/api/mint-burn-flows?stablecoin=${quarantined.stablecoinId}`)), 200));
    expect(body.chains.map((chain) => chain.chainId)).toEqual([quarantined.chain.chainId]);
    expect(body.mintCount).toBe(1);
    expect(body.mintVolumeUsd).toBe(1_000_000);
    expect(body.publication).toMatchObject({ admittedCount: 1, legs: [] });
  }));

  it("fails closed on an undecodable paused_keys value instead of lifting a pause", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare(`INSERT INTO mint_burn_publication_policy (id, disabled_keys, paused_keys, updated_at)
      VALUES (1, '[]', 'not-json', ?)`).run(end);
    // An unreadable reactivation gate cannot lift a pause.
    await expect(readContext(db, end, [config])).rejects.toThrow("Invalid mint/burn publication policy");
    await expect(syncMintBurnPublicationPolicy(db, [], end + 60, [mintBurnConfigKey(config)])).rejects.toThrow();
    expect(sqlite.prepare("SELECT paused_keys FROM mint_burn_publication_policy WHERE id = 1").get())
      .toEqual({ paused_keys: "not-json" });
  });
});

const NON_ETHEREUM_CANONICAL_CHAIN_EXCEPTIONS: Record<string, string> = {};

describe("isCanonicalMintBurnPair", () => {
  afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

  it.each([["usdai-usd-ai", "arbitrum"], ["meusd-mezo", "mezo"]])("uses %s's native chain %s", (id, chain) => {
    expect(isCanonicalMintBurnPair(id, chain)).toBe(true);
    expect(isCanonicalMintBurnPair(id, "ethereum")).toBe(false);
  });

  it("maps every configured non-Ethereum-only stablecoin to a canonical chain", () => {
    const chainIdsByStablecoin = new Map<string, Set<string>>();
    for (const spec of MINT_BURN_CONFIG_SPECS) {
      const chainIds = chainIdsByStablecoin.get(spec.stablecoinId) ?? new Set<string>();
      chainIds.add(spec.chain.chainId);
      chainIdsByStablecoin.set(spec.stablecoinId, chainIds);
    }

    for (const [stablecoinId, chainIds] of chainIdsByStablecoin) {
      if (chainIds.has("ethereum") || stablecoinId in NON_ETHEREUM_CANONICAL_CHAIN_EXCEPTIONS) continue;
      expect(
        [...chainIds].some((chainId) => isCanonicalMintBurnPair(stablecoinId, chainId)),
        `${stablecoinId} needs a canonical-chain mapping or documented exception`,
      ).toBe(true);
    }
  });

  it("defaults to ethereum for unspecified coins", () => {
    expect(isCanonicalMintBurnPair("usdc-circle", "ethereum")).toBe(true);
    expect(isCanonicalMintBurnPair("usdc-circle", "arbitrum")).toBe(false);
  });

  it("inventories finality capabilities and header authentication for every enabled issuance chain", () => {
    const chainRpcs = buildChainRpcs("alchemy-test", undefined, { dwellirApiKey: "dwellir-test" });
    const chains = new Set(MINT_BURN_CONFIGS.filter(config => config.enabled !== false).map(config => config.chain.chainId));
    expect(chains.size).toBeGreaterThan(0);
    for (const chain of chains) {
      const endpoints = mintBurnRpcEndpoints(chain, "alchemy-test", chainRpcs);
      if (chain === "tron") {
        expect(endpoints).toEqual([]); // Solidified native-reader admission is tested separately.
        continue;
      }
      expect(endpoints.length, `${chain} needs admitted log/finality endpoints`).toBeGreaterThan(0);
      expect(endpoints.some(endpoint => !endpoint.finalizedTagUnsupported), `${chain} lacks a finalized-tag authority`).toBe(true);
      for (const endpoint of endpoints) {
        expect(endpoint.keyed).toBe(true);
        const auth = getRpcAuth(endpoint.url);
        expect(auth?.provider).toBe(endpoint.operator);
        expect(new URL(endpoint.url).search).toBe("");
        if (endpoint.operator === "dwellir") {
          const capability = DWELLIR_CHAINS.find(entry => entry.chainId === chain)!;
          expect(endpoint.finalizedTagUnsupported).toBe(capability.finalizedTagUnsupported);
          expect(endpoint.logsHistory).toEqual(capability.logsHistory);
          expect(endpoint.stateHistory).toBe(capability.stateHistory);
          expect(auth?.headers["X-Api-Key"]).toBe("dwellir-test");
        } else {
          expect(endpoint.operator).toBe("alchemy");
          expect(auth?.headers.Authorization).toBe("Bearer alchemy-test");
        }
      }
    }
  });
});

const DAY = 86400;
const END = 200 * DAY + 12 * 3600;
function segmentMap(rows: MintBurnScanSegment[]) {
  const result = new Map<string, MintBurnScanSegment[]>();
  for (const row of rows) result.set(row.config_key, [...(result.get(row.config_key) ?? []), row]);
  return result;
}

describe("buildCoinCoverageMap", () => {
  it("does not treat an Ethereum-sized one-day block span as 24 hours on Base", () => {
    const config = MINT_BURN_CONFIGS.find((entry) => entry.chain.chainId === "base")!;
    const lastSyncedBlock = config.startBlock + (24 * 60 * 60) / 12;
    const coverage = buildCoinCoverageMap(END, new Map(),
      new Map([[mintBurnConfigKey(config), lastSyncedBlock]]), new Map([["base", lastSyncedBlock]]));
    expect(coverage.get(config.stablecoinId)?.has24hWindow).toBe(false);
  });

  const config = makeMintBurnConfig();
  const other = makeMintBurnConfig({ chain: { chainId: "arbitrum" } });
  const configs = [config, other];
  function coverage(rows: MintBurnScanSegment[]) {
    return buildCoinCoverageMap(END + 1799, segmentMap(rows), new Map(), new Map(), null, configs).get(config.stablecoinId)!;
  }

  it("never infers bootstrap or legacy windows from cursor positions", () => {
    const result = coverage([]);
    expect(result).toMatchObject({ has24hWindow: false, has7dWindow: false, has30dWindow: false, has90dWindow: false,
      historyStartAt: null, unavailableReason: "scan-coverage-incomplete" });
  });

  it("requires every configured contract and chain even when the scanned member is quiet", () => {
    expect(coverage(makeMintBurnScanSegments(END, 90, [config])).has24hWindow).toBe(false);
    const complete = coverage(makeMintBurnScanSegments(END, 90, configs));
    expect(complete).toMatchObject({ has24hWindow: true, has7dWindow: true, has30dWindow: true, has90dWindow: true,
      unavailableReason: null });
  });

  it("admits each closed window independently instead of promoting a recent scan into long history", () => {
    for (const days of [1, 7, 30, 90]) {
      const result = coverage(makeMintBurnScanSegments(END, days, configs));
      expect([result.has24hWindow, result.has7dWindow, result.has30dWindow, result.has90dWindow])
        .toEqual([1, 7, 30, 90].map((window) => window <= days));
    }
  });

  it("withholds a lagging last hour and an old gapped window without losing the complete 24h window", () => {
    const lagging = makeMintBurnScanSegments(END, 90, configs).map((row) => ({ ...row, to_timestamp: END - 1 }));
    expect(coverage(lagging).has24hWindow).toBe(false);
    const rows = configs.flatMap((source) => {
      const [recent] = makeMintBurnScanSegments(END, 1, [source]);
      return [{ ...recent, from_block: 300, to_block: 400 },
        { ...recent, from_block: 100, to_block: 298, from_timestamp: END - 90 * DAY, to_timestamp: END - DAY }];
    }).sort((a, b) => a.from_block - b.from_block);
    expect(coverage(rows)).toMatchObject({ has24hWindow: true, has7dWindow: false, has30dWindow: false, has90dWindow: false });
  });
});

describe("readMintBurnCronSnapshot chain heads", () => {
  it("reports an unavailable Ethereum head as unknown instead of lagging against a foreign chain head", async () => {
    // 2026-10-30T12:00:00Z, an hour boundary after the legacy cutover.
    const now = Date.UTC(2026, 9, 30, 12) / 1000;
    const arbitrumHead = 500_000_000;
    const ethereumCursor = 25_999_000;
    // The producer writes the cross-chain compatibility head when the Ethereum
    // head is unavailable, while chainHeads carries only the chains it could read.
    const db = mockD1([
      {
        match: "SELECT started_at, status, metadata",
        rows: [],
        first: {
          started_at: now - 600,
          status: "degraded",
          metadata: JSON.stringify({ chainHead: arbitrumHead, chainHeads: { arbitrum: arbitrumHead } }),
        },
      },
    ], { assertMatchesUsed: true });

    const snapshot = await readMintBurnCronSnapshot(db);
    const config = makeMintBurnConfig();
    const segments = makeMintBurnScanSegments(now, 1, [config])
      .map((row) => ({ ...row, to_block: ethereumCursor }));
    const coverage = buildCoinCoverageMap(
      now,
      new Map(segments.map((row) => [row.config_key, [row]])),
      new Map([[mintBurnConfigKey(config), ethereumCursor]]),
      snapshot.chainHeads,
      null,
      [config],
    ).get(config.stablecoinId)!;

    // The chain head needed to measure current lag is unavailable: "unknown",
    // not a lagging verdict measured in another chain's block units.
    expect(coverage).toMatchObject({ status: "unknown", lagBlocks: null, isPartial: true });
    expect(snapshot.chainHeads.has(ETHEREUM_CHAIN_ID)).toBe(false);
  });
});

describe("dense hourly series", () => {
  it.each(["gap", "quiet", "legacy-quiet", "legacy-review", "legacy-review-with-peer"])("emits an explicit %s hour", (kind) => {
    const complete = kind !== "gap";
    const quiet = kind.endsWith("quiet");
    const rows = kind.endsWith("peer") ? [{ stablecoin_id: "usdt-tether", chain_id: "ethereum", hour_ts: END - 3600,
      mint_count: 0, burn_count: 0, mint_volume_usd: 0, burn_volume_usd: 0, net_flow_usd: 0,
      mint_unpriced_event_count: 0, burn_unpriced_event_count: 0 }] : [];
    const series = buildHourlyFlowSeries(rows, () => ({ ...mintBurnScanWindow(complete),
      provenance: kind.startsWith("legacy") ? "legacy-pre-cutover" : "durable-v2" }),
      { start: END - 3 * 3600, end: END }, new Set(kind === "legacy-quiet" ? [] : ["review|ethereum"]));
    expect(series.map((b) => b.hourTs)).toEqual([END - 3 * 3600, END - 2 * 3600, END - 3600]);
    for (const bucket of series) expect(bucket).toMatchObject({ netFlowUsd: quiet ? 0 : null,
      mintVolumeUsd: 0, burnVolumeUsd: 0, scanCoverage: { complete: quiet },
      classification: { completeness: quiet ? "complete" : "unknown" } });
  });
});

describe("resolveMintBurnFreshnessConfig", () => {
  it("returns defaults with no env overrides", () => {
    const config = resolveMintBurnFreshnessConfig({});
    expect(config.majorSymbols).toContain("USDT");
    expect(config.majorSymbols).toContain("USDC");
    expect(config.staleWarnSec).toBeGreaterThan(0);
    expect(config.staleCritSec).toBeGreaterThan(config.staleWarnSec);
  });

  it("overrides major symbols from env", () => {
    const config = resolveMintBurnFreshnessConfig({
      MINT_BURN_MAJOR_SYMBOLS: "USDC,DAI",
    });
    expect(config.majorSymbols).toEqual(["USDC", "DAI"]);
  });
});

describe("computeMintBurnSyncFreshnessStatus", () => {
  it.each([
    [1800, "fresh"], [3600, "fresh"], [4200, "degraded"],
    [5400, "degraded"], [7200, "stale"], [null, "stale"],
  ] as const)("returns %s-age freshness %s", (age, expected) => {
    expect(computeMintBurnSyncFreshnessStatus(10000, age === null ? null : 10000 - age)).toBe(expected);
  });

  it("rejects clocks beyond the inclusive future allowance", () => {
    expect(computeMintBurnSyncFreshnessStatus(10000, 10060)).toBe("fresh");
    expect(computeMintBurnSyncFreshnessStatus(10000, 10061)).toBe("stale");
    expect(computeMintBurnSyncFreshnessStatus(10000, Infinity)).toBe("stale");
  });
});

describe("sumMcapForTrackedChains", () => {
  it("adds Tron supply only when its config is in the admitted publication scope", () => {
    const allUsdt = MINT_BURN_CONFIGS.filter((config) => config.stablecoinId === "usdt-tether");
    const ethereumOnly = allUsdt.filter((config) => config.chain.chainId === "ethereum");
    const supply = { Ethereum: { current: 60e9 }, Tron: { current: 80e9 }, Solana: { current: 2e9 } };
    expect(sumMcapForTrackedChains("usdt-tether", supply, { peggedUSD: 142e9 }, ethereumOnly)).toBe(60e9);
    expect(sumMcapForTrackedChains("usdt-tether", supply, { peggedUSD: 142e9 }, allUsdt)).toBe(140e9);
    expect(sumMcapForTrackedChains("usdt-tether", undefined, { peggedUSD: 142e9 }, ethereumOnly)).toBeNull();
  });

  it("preserves unavailable and measured zero Tron supply after admission", () => {
    // A partially observed scope must not silently shrink to Ethereum alone.
    expect(sumMcapForTrackedChains("usdt-tether", {
      Ethereum: { current: 100 },
    }, { peggedUSD: 140e9 })).toBeNull();
    expect(sumMcapForTrackedChains("usdt-tether", {
      Ethereum: { current: 100 }, Tron: { current: null },
    }, { peggedUSD: 140e9 })).toBeNull();
    expect(sumMcapForTrackedChains("usdt-tether", {
      Ethereum: { current: 60e9 }, Tron: { current: null },
    }, { peggedUSD: 140e9 })).toBeNull();
    expect(sumMcapForTrackedChains("usdt-tether", {
      Ethereum: { current: 60e9 }, Tron: { current: 0 },
    }, { peggedUSD: 140e9 })).toBe(60e9);
  });

  it("withholds global fallback when a publication excludes one configured chain", () => {
    const source = MINT_BURN_CONFIGS.find((config) => getMintBurnTrackedChains(config.stablecoinId).length > 1)!;
    expect(source).toBeDefined();
    const scope = MINT_BURN_CONFIGS.filter((config) => config.stablecoinId === source.stablecoinId
      && config.chain.chainId === source.chain.chainId);
    expect(sumMcapForTrackedChains(source.stablecoinId, undefined, { peggedUSD: 1000 }, scope)).toBeNull();
    expect(sumMcapForTrackedChains(source.stablecoinId,
      { [source.chain.chainId]: { current: 100 } }, { peggedUSD: 1000 }, scope)).toBe(100);
  });
  // Real DefiLlama payloads key chainCirculating by display name ("Ethereum",
  // "Arbitrum", "Solana"). The canonicalizer resolves these to lowercase
  // canonical chain ids before lookup.
  const chainCirculatingDL: Record<string, { current: number }> = {
    Ethereum: { current: 32_000_000_000 },
    Solana:   { current: 4_000_000_000 },
    Base:     { current: 1_000_000_000 },
  };
  const peggedTotal: Record<string, number> = { peggedUSD: 37_000_000_000 };

  it("sums only tracked chains for USDC (canonicalizes capitalized DL keys)", () => {
    expect(sumMcapForTrackedChains("usdc-circle", chainCirculatingDL, peggedTotal)).toBe(32_000_000_000);
  });

  it("also works when chainCirculating uses lowercase canonical keys", () => {
    const lowercase: Record<string, { current: number }> = {
      ethereum: { current: 32_000_000_000 },
      solana:   { current: 4_000_000_000 },
    };
    expect(sumMcapForTrackedChains("usdc-circle", lowercase, peggedTotal)).toBe(32_000_000_000);
  });

  it("falls back to peg-bucket total when chainCirculating has no tracked-chain key", () => {
    expect(sumMcapForTrackedChains("usdc-circle", { Solana: { current: 4e9 } }, peggedTotal)).toBe(37_000_000_000);
  });

  it("falls back to peg-bucket total when chainCirculating is undefined", () => {
    expect(sumMcapForTrackedChains("usdc-circle", undefined, peggedTotal)).toBe(37_000_000_000);
  });

  it("returns the circulating bucket total for an untracked coin id", () => {
    expect(sumMcapForTrackedChains("nonexistent", chainCirculatingDL, peggedTotal)).toBe(37_000_000_000);
  });

  it("returns null, not 0, when the fallback supply is absent, empty or wholly invalid", () => {
    expect(sumMcapForTrackedChains("usdc-circle", undefined, undefined)).toBeNull();
    expect(sumMcapForTrackedChains("usdc-circle", {}, {})).toBeNull();
    expect(sumMcapForTrackedChains("nonexistent", undefined, { peggedUSD: Number.NaN })).toBeNull();
  });

  it("keeps an explicit zero fallback bucket as a measured zero", () => {
    expect(sumMcapForTrackedChains("usdc-circle", undefined, { peggedUSD: 0 })).toBe(0);
  });

  it("treats current=0 as real data (contributes 0, does NOT trigger fallback)", () => {
    // If a tracked chain reports 0 supply (bootstrapping or burn-to-zero), weight is 0.
    // The canonicalizer retains the observed entry, so the result is 0.
    expect(sumMcapForTrackedChains("usdc-circle", { Ethereum: { current: 0 } }, peggedTotal)).toBe(0);
  });
});

describe("sumWindowStartSupplyForTrackedChains", () => {
  it("sums circulatingPrevDay/Week/Month strictly over admitted tracked chains and leaves 90d null", () => {
    const allUsdt = MINT_BURN_CONFIGS.filter((config) => config.stablecoinId === "usdt-tether");
    const ethereumOnly = allUsdt.filter((config) => config.chain.chainId === "ethereum");
    const supply = {
      Ethereum: {
        current: 66e9,
        circulatingPrevDay: 66.1e9,
        circulatingPrevWeek: 66.7e9,
        circulatingPrevMonth: 72.7e9,
      },
      Tron: {
        current: 91.5e9,
        circulatingPrevDay: 91.5e9,
        circulatingPrevWeek: 91.9e9,
        circulatingPrevMonth: 92.5e9,
      },
      Solana: {
        current: 2e9,
        circulatingPrevDay: 2e9,
        circulatingPrevWeek: 2e9,
        circulatingPrevMonth: 2e9,
      },
    };
    expect(sumWindowStartSupplyForTrackedChains("usdt-tether", supply, ethereumOnly)).toEqual({
      window24h: 66.1e9,
      window7d: 66.7e9,
      window30d: 72.7e9,
      window90d: null,
    });
    expect(sumWindowStartSupplyForTrackedChains("usdt-tether", supply, allUsdt)).toEqual({
      window24h: 157.6e9,
      window7d: 158.6e9,
      window30d: 165.2e9,
      window90d: null,
    });
  });

  it("fails closed when any admitted chain lacks a historical bucket and preserves observed zero", () => {
    const allUsdt = MINT_BURN_CONFIGS.filter((config) => config.stablecoinId === "usdt-tether");
    expect(sumWindowStartSupplyForTrackedChains("usdt-tether", {
      Ethereum: {
        current: 66e9,
        circulatingPrevDay: 66e9,
        circulatingPrevWeek: 67e9,
        circulatingPrevMonth: 70e9,
      },
      Tron: {
        current: 91e9,
        circulatingPrevDay: 0,
        circulatingPrevWeek: null,
        // circulatingPrevMonth omitted
      },
    }, allUsdt)).toEqual({
      window24h: 66e9,
      window7d: null,
      window30d: null,
      window90d: null,
    });
    expect(sumWindowStartSupplyForTrackedChains("usds-sky", {
      Ethereum: { current: 3.2e9, circulatingPrevDay: 0 },
    })).toEqual({
      window24h: 0,
      window7d: null,
      window30d: null,
      window90d: null,
    });
    expect(sumWindowStartSupplyForTrackedChains("usds-sky", undefined)).toEqual({
      window24h: null,
      window7d: null,
      window30d: null,
      window90d: null,
    });
  });
});

const NOW_SEC = 1_800_000_000;
const COMPLETE_VALUATION = {
  window24h: { completeness: "complete", mintCompleteness: "complete", burnCompleteness: "complete", unpricedMintEventCount: 0, unpricedBurnEventCount: 0 },
  baseline: "complete",
};

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    gauge: { score: -12.5, band: "CAUTIOUS" },
    coins: [
      { stablecoinId: "usdt-tether", symbol: "USDT", pressureShiftScore: null, netFlow24hUsd: -5_000_000 },
      { stablecoinId: "usdc-circle", symbol: "USDC", pressureShiftScore: -12.5, netFlow24hUsd: 1_000_000, valuation: COMPLETE_VALUATION },
    ],
    chains: [{ chainId: "ethereum", netFlow24hUsd: -4_000_000 }],
    ...overrides,
  };
}

function cacheTable(value: string | null, ageSec: number) {
  return {
    match: "SELECT value, updated_at FROM cache WHERE key = ?",
    matchBinds: ["mint-burn-flows:v8:aggregate:24"],
    rows: [],
    first: value === null ? null : { value, updated_at: NOW_SEC - ageSec },
  };
}

const UNKNOWN_VALUATION = {
  completeness: "unknown",
  mintCompleteness: "unknown",
  burnCompleteness: "unknown",
  unpricedMintEventCount: 0,
  unpricedBurnEventCount: 0,
};
const PARTIAL_MINT_VALUATION = {
  completeness: "partial",
  mintCompleteness: "partial",
  burnCompleteness: "complete",
  unpricedMintEventCount: 1,
  unpricedBurnEventCount: 0,
};
const COMPLETE_CLASSIFICATION = {
  completeness: "complete", mintCompleteness: "complete", burnCompleteness: "complete",
  unresolvedMintEventCount: 0, unresolvedBurnEventCount: 0, unavailableReason: null,
};

describe("parsePublishedMintBurnGauge", () => {
  it("carries classification into digest inputs and rejects an exact claim under unresolved classification", () => {
    const unresolved = { ...COMPLETE_CLASSIFICATION, completeness: "partial", burnCompleteness: "partial",
      unresolvedBurnEventCount: 1, unavailableReason: "classification-unresolved" };
    const classification = { window24h: unresolved, baseline: COMPLETE_CLASSIFICATION,
      netFlow7d: unresolved, netFlow30d: unresolved, netFlow90d: unresolved };
    const coin = { stablecoinId: "gho-aave", symbol: "GHO", pressureShiftScore: null,
      netFlow24hUsd: null, classification };
    expect(parsePublishedMintBurnGauge(payload({ coins: [coin], chains: [] }), NOW_SEC, false)?.coins[0])
      .toMatchObject({ classification24h: unresolved, baselineClassification: COMPLETE_CLASSIFICATION, net24hUsd: null });
    expect(parsePublishedMintBurnGauge(payload({ coins: [{ ...coin, netFlow24hUsd: 100 }] }), NOW_SEC, false)).toBeNull();
    expect(parsePublishedMintBurnGauge(payload({ coins: [{ ...coin, pressureShiftScore: 100 }] }), NOW_SEC, false)).toBeNull();
    expect(parsePublishedMintBurnGauge(payload({ chains: [{ chainId: "ethereum", netFlow24hUsd: 100, classification: unresolved }] }), NOW_SEC, false)).toBeNull();
  });
  it("reads a publication that predates valuation completeness as unknown, never complete", () => {
    const gauge = parsePublishedMintBurnGauge(payload({ coins: [
      { stablecoinId: "usdt-tether", symbol: "USDT", pressureShiftScore: null, netFlow24hUsd: -5_000_000 },
      { stablecoinId: "usdc-circle", symbol: "USDC", pressureShiftScore: null, netFlow24hUsd: 1_000_000 },
    ] }), NOW_SEC, false);
    expect(gauge).toEqual({
      score: -12.5,
      partialValuationInputs: null,
      partialValuationMcapUsd: null,
      scoredMcapUsd: null,
      coins: [
        {
          id: "usdt-tether", symbol: "USDT", intensity: null, net24hUsd: -5_000_000,
          gaugeWeightUsd: null,
          valuation24h: UNKNOWN_VALUATION, baselineValuation: "unknown",
          scanCoverage: null,
        },
        {
          id: "usdc-circle", symbol: "USDC", intensity: null, net24hUsd: 1_000_000,
          gaugeWeightUsd: null,
          valuation24h: UNKNOWN_VALUATION, baselineValuation: "unknown",
          scanCoverage: null,
        },
      ],
      chains: [{ chainId: "ethereum", net24hUsd: -4_000_000, valuation: "unknown" }],
      window: null,
      publication: null,
      updatedAt: null,
      publishedAt: NOW_SEC,
      stale: false,
    });
  });

  it.each([undefined, "unknown"] as const)("rejects scored pressure with %s baseline valuation", (baseline) => {
    const coin = { stablecoinId: "usdt-tether", symbol: "USDT", pressureShiftScore: -20,
      netFlow24hUsd: -5_000_000,
      ...(baseline == null ? {} : { valuation: { ...COMPLETE_VALUATION, baseline } }),
    };
    expect(parsePublishedMintBurnGauge(payload({ coins: [coin] }), NOW_SEC, false)).toBeNull();
    expect(parsePublishedMintBurnGauge(payload({ coins: [{ ...coin, pressureShiftScore: null }] }), NOW_SEC, false)?.coins[0])
      .toMatchObject({ intensity: null, baselineValuation: "unknown" });
  });

  it("reads valuation blocks and valuation-gated null nets", () => {
    const gauge = parsePublishedMintBurnGauge(payload({
      gauge: { score: -12.5, partialValuationInputs: 1, partialValuationMcapUsd: 5e6, scoredMcapUsd: 2e9 },
      coins: [{
        stablecoinId: "usdt-tether", symbol: "USDT", pressureShiftScore: null, netFlow24hUsd: null,
        valuation: {
          window24h: PARTIAL_MINT_VALUATION, baseline: "complete",
          netFlow7d: "partial", netFlow30d: "partial", netFlow90d: "unknown",
        },
      }],
      chains: [{ chainId: "ethereum", netFlow24hUsd: null, valuation: "partial" }],
    }), NOW_SEC, false);
    expect(gauge).toMatchObject({
      partialValuationInputs: 1,
      partialValuationMcapUsd: 5e6,
      scoredMcapUsd: 2e9,
      coins: [{ id: "usdt-tether", net24hUsd: null, valuation24h: PARTIAL_MINT_VALUATION, baselineValuation: "complete" }],
      chains: [{ chainId: "ethereum", net24hUsd: null, valuation: "partial" }],
    });
  });

  it.each([undefined, null, 0, 3_860_000])("preserves optional observed gauge weight %s", (gaugeWeightUsd) => {
    const gauge = parsePublishedMintBurnGauge(payload({ coins: [{
      stablecoinId: "usg-tangent", symbol: "USG", pressureShiftScore: -100,
      netFlow24hUsd: -36_850_000, gaugeWeightUsd, valuation: COMPLETE_VALUATION,
    }] }), NOW_SEC, false);
    expect(gauge?.coins[0].gaugeWeightUsd).toBe(gaugeWeightUsd ?? null);
  });

  it.each([-1, "3860000", Infinity, NaN])("rejects invalid observed gauge weight %s", (gaugeWeightUsd) => {
    expect(parsePublishedMintBurnGauge(payload({ coins: [{
      stablecoinId: "usg-tangent", symbol: "USG", pressureShiftScore: -100,
      netFlow24hUsd: -36_850_000, gaugeWeightUsd, valuation: COMPLETE_VALUATION,
    }] }), NOW_SEC, false)).toBeNull();
  });

  it.each([undefined, null, {}, { start: 0, end: 86400, semantics: "rolling" },
    { start: 3601, end: 90001, semantics: "closed-utc-hours" }])(
    "keeps absent or unreadable window provenance unavailable: %j", (window) => {
      expect(parsePublishedMintBurnGauge(payload({ window, updatedAt: "bad" }), NOW_SEC, false))
        .toMatchObject({ window: null, updatedAt: null, publishedAt: NOW_SEC, score: -12.5 });
    },
  );

  it("keeps a null gauge score (all coins NR) as a usable publication", () => {
    expect(parsePublishedMintBurnGauge(payload({ gauge: { score: null } }), NOW_SEC, false)?.score).toBeNull();
  });

  it("treats a publication written before the chain breakdown as chain-less", () => {
    const { chains, ...rest } = payload();
    expect(chains).toBeDefined();
    expect(parsePublishedMintBurnGauge(rest, NOW_SEC, false)?.chains).toEqual([]);
  });

  it.each([
    ["no gauge object", { coins: [] }],
    ["non-numeric score", payload({ gauge: { score: "12" } })],
    ["non-numeric partial valuation input count", payload({ gauge: { score: 1, partialValuationInputs: "1" } })],
    ["negative withheld weight", payload({ gauge: { score: 1, partialValuationInputs: 1, partialValuationMcapUsd: -1 } })],
    ["non-numeric scored weight", payload({ gauge: { score: 1, scoredMcapUsd: "1" } })],
    ["non-array coins", payload({ coins: {} })],
    ["coin without a net flow", payload({ coins: [{ stablecoinId: "a", symbol: "A" }] })],
    ["coin with an unparseable intensity", payload({
      coins: [{ stablecoinId: "a", symbol: "A", pressureShiftScore: "hot", netFlow24hUsd: 1 }],
    })],
    ["coin with a malformed valuation", payload({
      coins: [{ stablecoinId: "a", symbol: "A", pressureShiftScore: null, netFlow24hUsd: 1, valuation: { window24h: {} } }],
    })],
    ["chain without a net flow", payload({ chains: [{ chainId: "ethereum" }] })],
    ["chain with an unknown valuation label", payload({ chains: [{ chainId: "ethereum", netFlow24hUsd: 1, valuation: "maybe" }] })],
  ])("fails closed on %s", (_label, value) => {
    expect(parsePublishedMintBurnGauge(value, NOW_SEC, false)).toBeNull();
  });
});

describe("readPublishedMintBurnGauge", () => {
  it.each([["usdt-tether", 100], ["meusd-mezo", null], ["usdz-anzen", null], ["ousd-origin-protocol", null]])(
    "rejects a cached composite with superseded %s scope", async (stablecoinId, pressureShiftScore) => {
      const prior = payload({ coins: [{ stablecoinId, symbol: "SYM", pressureShiftScore, netFlow24hUsd: 1e9, valuation: COMPLETE_VALUATION }] });
      const db = mockD1([cacheTable(JSON.stringify(prior), 60)]);
      expect(await readPublishedMintBurnGauge(db, NOW_SEC)).toEqual({ kind: "unavailable", reason: "publication-scope-changed" });
    },
  );

  it("returns missing when nothing has been published", async () => {
    const result = await readPublishedMintBurnGauge(mockD1([cacheTable(null, 0)]), NOW_SEC);
    expect(result).toEqual({ kind: "unavailable", reason: "missing" });
  });

  it("returns expired past the max age", async () => {
    const db = mockD1([cacheTable(JSON.stringify(payload()), PUBLISHED_GAUGE_MAX_AGE_SEC + 1)]);
    expect(await readPublishedMintBurnGauge(db, NOW_SEC)).toEqual({ kind: "unavailable", reason: "expired" });
  });

  it("returns malformed on unparseable JSON", async () => {
    const db = mockD1([cacheTable("{not json", 60)]);
    expect(await readPublishedMintBurnGauge(db, NOW_SEC)).toEqual({ kind: "unavailable", reason: "malformed" });
  });

  it("flags staleness past the producer tolerance without rejecting the gauge", async () => {
    const db = mockD1([cacheTable(JSON.stringify(payload()), PUBLISHED_GAUGE_STALE_AFTER_SEC + 60)]);
    const result = await readPublishedMintBurnGauge(db, NOW_SEC);
    expect(result.kind).toBe("ok");
    expect(result.kind === "ok" && result.gauge.stale).toBe(true);
    expect(result.kind === "ok" && result.gauge.score).toBe(-12.5);
  });

  it("retains producer boundaries and both clocks across a delayed hour boundary", async () => {
    const window = { start: 1_799_899_200, end: 1_799_985_600, semantics: "closed-utc-hours" };
    const updatedAt = 1_799_982_000;
    const result = await readPublishedMintBurnGauge(mockD1([
      cacheTable(JSON.stringify(payload({ window, updatedAt })), 3 * 3600),
    ]), NOW_SEC);
    expect(result).toMatchObject({ kind: "ok", gauge: {
      window, updatedAt, publishedAt: NOW_SEC - 3 * 3600, stale: true,
    } });
    if (result.kind === "ok") expect(JSON.stringify(result.gauge.window)).toBe(JSON.stringify(window));
  });

  it("does not admit a publication clocked beyond the read-time skew as fresh", async () => {
    // A producer isolate running ahead, or a row written with a future syncStart,
    // leaves updated_at ahead of the read clock; setCacheIfNewer cannot replace it
    // until that clock passes. The reader must fail closed rather than pinning it.
    const db = mockD1([cacheTable(JSON.stringify(payload()), -6 * 3600)], { assertMatchesUsed: true });
    await expect(readPublishedMintBurnGauge(db, NOW_SEC))
      .resolves.toEqual({ kind: "unavailable", reason: "future-timestamp" });
  });
});
