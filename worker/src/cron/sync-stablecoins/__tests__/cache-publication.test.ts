import * as policy from "../../../lib/stablecoin-intake-policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as currentPeg from "../../../lib/current-peg-observations";
import { buildPricingOperatorConditions } from "../../operator-watch-pricing";
import { FxSyncRunState } from "../../sync-fx-rates-helpers";
import { handleStablecoins } from "../../../api/cache-handlers";
import { handlePegSummary } from "../../../api/peg-summary";
import { CurrentPegSchema } from "@shared/types/current-peg";
import type { FxReferenceEvidenceMap } from "@shared/types/fx-reference";
import { projectStablecoinLiveSummary } from "@shared/lib/stablecoin-live-summary";
import { overlayCanonicalDetailForTest } from "../../../api/stablecoin-detail/__tests__/overlay.test-support";
import { DEX_PRICE_CHECK_FRESHNESS_SEC } from "../../../lib/dex-cron-constants";
import { getResponseReadyCacheKey } from "../../../lib/api-cache-read";
import { commitReplayPriceCache, validateAndWriteStablecoinsCache, type ValidateAndCacheInput } from "../cache-publication";
import { fxRatesCacheRows } from "../../../lib/__tests__/fx-rate-state.test-support";
import { loadFreshFxRates } from "../fx-loader";
import { loadPreviousStablecoinsById, mergeSupplementalLastKnownGood } from "../supply-restore";
import { normalizeStablecoinsPayload } from "../payload-normalize";
import { normalizeChainCirculating } from "../phase-helpers";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { getCache, prepareCacheUpsert } from "../../../lib/db-cache";
import { CHAIN_DROPOUT_STATE_KEY } from "../chain-dropout-guard";
import { isValidFxRate } from "../../../lib/fx-config";
import { loadFxRateState, persistFxRateState } from "../../../lib/fx-rate-state";
import { loadFxAdmissionCoverage } from "../../../lib/fx-admission-coverage";
import { loadStablecoinsCache, prepareStablecoinsGenerationCompanion } from "../../../lib/stablecoins-cache";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { FROZEN_IDS } from "@shared/lib/stablecoins/registry";
import { getPriceCache } from "../../../lib/price-cache";
import { makePeggedAsset } from "./_fixtures";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { StablecoinDetailResponseSchema, StablecoinListResponseSchema } from "@shared/types/supply";
import { pendingPriceChecks, type PeggedAsset } from "../../../lib/pegged-asset";

const fixtures = createLatestSchemaFixtureTracker();
const syncStartSec = 1_777_000_000;
const companionKey = getResponseReadyCacheKey("stablecoins");
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

function openAt(at: number) {
  vi.spyOn(Date, "now").mockReturnValue(at * 1000);
  return fixtures.open();
}

function* mockPublicationClock(start: number, lastInterval: number) {
  const clock = vi.spyOn(Date, "now");
  for (let interval = 0; interval <= lastInterval; interval++) {
    const at = start + interval * 900;
    clock.mockReturnValue(at * 1000);
    yield { at, interval };
  }
}

async function expectReferenceOutages(
  db: D1Database,
  nowSec: number,
  expected: Record<string, { active: boolean; label?: string }>,
) {
  const conditions = await buildPricingOperatorConditions(db, { nowSec, caches: {} });
  for (const [currency, outage] of Object.entries(expected)) {
    expect(conditions.find((row) => row.id === `reference-admission-outage:${currency}`))
      .toMatchObject({ ...outage, unknown: false });
  }
}

async function companionBody(db: D1Database): Promise<string> {
  return JSON.parse((await getCache(db, companionKey))!.value).body;
}

async function readCompanion(db: D1Database) {
  return JSON.parse(await companionBody(db));
}

async function readCompanionList(db: D1Database) {
  return StablecoinListResponseSchema.parse(await readCompanion(db));
}

function marketAsset(at: number, price: number, id = "eurc-circle", pegType = "peggedEUR", overrides: Partial<PeggedAsset> = {}) {
  return makePeggedAsset({ id, pegType, pegMechanism: "fiat-backed", price, priceSource: "coingecko",
    priceObservedAt: at, priceObservedAtMode: "upstream", circulating: { [pegType]: 1e8 }, chainCirculating: {}, chains: [], ...overrides });
}

const degradedResult = () => ({ status: "degraded" as const, itemCount: 0, metadata: "blocked" });

type Publication = Pick<ValidateAndCacheInput, "db" | "assets"> & Partial<ValidateAndCacheInput>;

function publish(input: Publication, blocked = () => ({ metadata: "blocked" })) {
  // Single-row and empty fixtures isolate downstream behavior from cohort admission.
  const threshold: { MIN_VALID_ASSET_COUNT: number } = policy;
  vi.spyOn(threshold, "MIN_VALID_ASSET_COUNT", "get").mockReturnValue(0);
  return publishCohort(input, blocked);
}

function publishCohort(input: Publication, blocked = () => ({ metadata: "blocked" })) {
  return validateAndWriteStablecoinsCache({ syncStartSec, validationContext: "main", ...input }, blocked);
}

async function expectPublished(input: Publication) {
  expect(await publish(input)).toMatchObject({ written: true });
}

describe("validateAndWriteStablecoinsCache", () => {
  const start = Date.parse("2026-11-17T12:00:00Z") / 1000;
  it("publishes an independent mark alongside an explicitly unavailable native quantity", async () => {
    const { db } = openAt(syncStartSec);
    const asset = marketAsset(syncStartSec, 1, "usdt-tether", "peggedUSD", { circulatingNative: null });
    await expectPublished({ db, assets: [asset] });
    const response = await overlayCanonicalDetailForTest(db, asset.id, Response.json({ price: 10, priceSource: "defillama" }));
    expect(projectStablecoinLiveSummary(StablecoinDetailResponseSchema.parse(await response.json()), asset.id)).toMatchObject({
      price: 1, circulating: { peggedUSD: 100_000_000 }, nativeSupply: { current: null },
    });
  });

  it.each([false, true])("measures two open hours and commits guard state with supply, lost acknowledgements %s", async (lostAck) => {
    const { db, sqlite } = fixtures.open();
    const batch = db.batch.bind(db);
    let lose = false;
    db.batch = async (statements) => {
      const results = await batch(statements);
      if (lose) { lose = false; throw new Error("Network connection lost"); }
      return results as never;
    };
    const guard = async () => (await getCache(db, CHAIN_DROPOUT_STATE_KEY));
    for (const { at, interval } of mockPublicationClock(start, 8)) {
      lose = lostAck && interval === 8;
      await expectPublished({ db, syncStartSec: at, assets: [marketAsset(at, 1.1)],
        fxReferenceObservations: {}, chainDropoutState: String(at) });
      expect([lose, await guard()]).toEqual([false, { value: String(at), updatedAt: at }]);
    }
    const served = await readCompanion(db);
    expect(served.fxReferenceObservations).toBeUndefined();
    expect(served.peggedAssets[0].currentPeg.referenceAdmission).toBeUndefined();
    await expectReferenceOutages(db, start + 7200, { EUR: { active: true } });
    const before = [await getCache(db, "stablecoins"), await guard()];
    sqlite.exec(`CREATE TRIGGER reject_guard BEFORE INSERT ON cache WHEN NEW.key = '${CHAIN_DROPOUT_STATE_KEY}'
      BEGIN SELECT RAISE(FAIL, 'guard failed'); END`);
    await expect(publish({ db, syncStartSec: start + 8100, assets: [], chainDropoutState: "new" })).rejects.toThrow("guard failed");
    expect([await getCache(db, "stablecoins"), await guard()]).toEqual(before);
  });
  it.each([false, true])("measures each legacy FX source separately with stale EUR = %s", async (staleEur) => {
    const { db, sqlite } = fixtures.open();
    for (const { at, interval } of mockPublicationClock(start, 9)) {
      for (const row of fxRatesCacheRows(at - 60, { peggedEUR: 1.1, peggedREAL: 0.2 }, {
        sourceUpdatedAtByPeg: { peggedEUR: staleEur ? start - 72 * 3600 : at - 60, peggedREAL: at - 60 },
      })) {
        sqlite.prepare("INSERT OR REPLACE INTO cache(key,value,updated_at) VALUES(?,?,?)").run(row.key, row.value, row.updated_at);
      }
      const selection = await loadFreshFxRates(db);
      expect(selection).not.toHaveProperty("fxReferenceObservations");
      expect(selection.validationReferences?.type).toBe(staleEur ? "stale" : "fresh");
      const assets = [marketAsset(at - 60, 1.122), marketAsset(at - 60, 0.2, "brz-transfero", "peggedREAL")];
      await expectPublished({ db, ...selection, assets, syncStartSec: at,
        publishFxReferenceEvidence: interval === 9 });
    }
    const served = await readCompanion(db);
    expect(served.fxReferenceObservations).toBeUndefined();
    expect(served.peggedAssets[0].currentPeg.currentDeviationBps).toBe(staleEur ? null : 200);
    await expectReferenceOutages(db, start + 9 * 900, { EUR: { active: staleEur }, BRL: { active: false } });
  });

  it("uses legacy EUR freshness with clocked GBP in the list, peg summary and watch", async () => {
    const { db, sqlite } = fixtures.open();
    const start = Date.parse("2026-11-18T10:00:00Z") / 1000;
    for (const row of fxRatesCacheRows(start - 60, { peggedEUR: 1.1 })) {
      sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run(row.key, row.value, row.updated_at);
    }
    for (const { at, interval } of mockPublicationClock(start, 9)) {
      if (interval % 2 === 0) {
        const state = new FxSyncRunState({ prevState: await loadFxRateState(db), syncStartSec: at,
          expectedPegKeys: ["peggedEUR", "peggedGBP"], initialSources: {}, validateRate: isValidFxRate });
        state.applyFrankfurterRates({ GBP: 0.8 }, "2026-11-17", { EUR: "peggedEUR", GBP: "peggedGBP" });
        state.enforcePublicationOrder();
        await persistFxRateState(db, state.usableRates, state.buildPersistedMeta(), at);
      }
      const asset = marketAsset(at - 60, 1.122);
      const selection = await loadFreshFxRates(db);
      expect(selection.fxReferenceObservations).toHaveProperty("peggedGBP");
      await expectPublished({ db, ...selection, assets: [asset], syncStartSec: at,
        publishFxReferenceEvidence: interval === 9 });
      if (interval < 8) continue;
      const served = await readCompanionList(db);
      expect(served.peggedAssets[0].currentPeg?.currentDeviationBps).toBe(200);
      const summary = await handlePegSummary(db);
      expect(summary.status).toBe(200);
      expect(await summary.json()).toMatchObject({ coins: expect.arrayContaining([
        expect.objectContaining({ id: asset.id, currentDeviationBps: 200 }),
      ]), summary: { totalTracked: 1 } });
      await expectReferenceOutages(db, at, {
        EUR: { active: false, label: "EUR without an admitted reference for 0 open-session minutes" },
      });
    }
  });

  it("keeps the verified legacy gold median in the list and peg summary when only GBP is clocked", async () => {
    const at = Date.parse("2026-11-18T15:00:00Z") / 1000;
    const { db } = openAt(at);
    await persistFxRateState(db, { peggedGOLD: 4_100, peggedGBP: 1.27 }, {
      usableSyncAt: at, mode: "live", consecutiveFallbackRuns: 0, legacyDetectionPegs: ["peggedGOLD"],
      sourceUpdatedAtByPeg: { peggedGOLD: at - 600, peggedGBP: at - 300 },
      sourceModeByPeg: { peggedGOLD: "live", peggedGBP: "live" },
      observations: { peggedGBP: { pegKey: "peggedGBP", usdPerUnit: 1.27,
        observedAtSec: at - 300, source: "openExchangeRates", cadence: "intraday" } },
    }, at);
    const assets = ["paxg-paxos", "xaut-tether", "kau-kinesis"].map((id, index) => {
      const meta = WORKER_TRACKED_META_BY_ID.get(id)!;
      const price = 4165.60 * (meta.commodityOunces ?? 1) * (index === 1 ? 0.9997 : 1);
      return marketAsset(at - 120, price, id, "peggedGOLD", {
        symbol: meta.symbol, pegMechanism: "rwa-backed", priceObservedAtMode: index === 2 ? "local_fetch" : "upstream",
      });
    });
    await expectPublished({ db, ...await loadFreshFxRates(db), assets, syncStartSec: at,
      publishFxReferenceEvidence: true });
    const served = await readCompanionList(db);
    expect(served.peggedAssets[0].currentPeg).toMatchObject({ legacyFxReference: true, currentDeviationBps: 0,
      pegReference: { source: "median", valueUsd: 4165.60, asOf: at } });
    expect(await (await handlePegSummary(db)).json()).toMatchObject({
      summary: { totalTracked: 3 },
      coins: expect.arrayContaining([
        expect.objectContaining({ id: "paxg-paxos", currentDeviationBps: 0, pegReference: expect.objectContaining({ valueUsd: 4165.60 }) }),
        expect.objectContaining({ id: "xaut-tether", currentDeviationBps: -3 }),
      ]),
    });
  });

  it("admits a legacy EUR peer median only while its original contributor clocks support the comparison", async () => {
    const { db } = fixtures.open();
    for (const { at, interval } of mockPublicationClock(start, 9)) {
      const assets = ["eurc-circle", "eure-monerium", "eurcv-societe-generale-forge", "eurs-stasis"].map((id, j) => ({
        ...marketAsset(at - 60, j === 0 ? 1.122 : 1.1, id),
        priceObservedAt: interval === 9 && j === 3 ? undefined : at - 60, priceUpdatedAt: at - 60,
      }));
      await expectPublished({ db, assets, syncStartSec: at });
      if (interval === 8) {
        const current = (await readCompanion(db)).peggedAssets[0].currentPeg;
        expect(current).toMatchObject({ currentDeviationBps: 200, pegReference: { source: "median", valueUsd: 1.1, contributorCount: 4 } });
        expect(current.referenceAdmission).toBeUndefined();
        await expectReferenceOutages(db, at, { EUR: { active: false } });
      }
    }
    const receipt = await getCache(db, "fx-reference-admission-coverage:v1");
    expect(JSON.parse(receipt!.value).currencies.EUR.missingSince).toBe(start + 9 * 900);
  });

  it.each([undefined, {}])("serves the equal-clock replacement after companion failure with FX evidence %j", async (fxReferenceObservations) => {
    const { db, sqlite } = openAt(syncStartSec);
    const asset = marketAsset(syncStartSec - 20, 1, "usdc-circle", "peggedUSD", { priceSource: "pyth" });
    const input = { db, assets: [asset], fxReferenceObservations };
    await expectPublished(input);
    const companion = (await getCache(db, companionKey))!;
    const restoreCompanion = (generation: string) =>
      prepareStablecoinsGenerationCompanion(db, companionKey, companion.value, syncStartSec, generation).run();
    const firstGeneration = (await readCompanion(db)).fxAdmissionCoverageGeneration;
    sqlite.exec(`CREATE TRIGGER reject_companion BEFORE INSERT ON cache WHEN NEW.key = '${companionKey}'
      BEGIN SELECT RAISE(FAIL, 'companion failed'); END`);
    expect(await publish({ ...input, assets: [{ ...asset, price: 0.98 }] })).toMatchObject({ written: true, responseReadyCacheError: "Error" });
    sqlite.exec("DROP TRIGGER reject_companion");
    const body = (await getCache(db, "stablecoins"))!.value, current = JSON.parse(body).fxAdmissionCoverageGeneration;
    expect(current).not.toBe(firstGeneration);
    expect(body.endsWith(`,"fxAdmissionCoverageGeneration":"${current}"}`)).toBe(true);
    await restoreCompanion(firstGeneration);
    expect(await getCache(db, companionKey)).toBeNull();
    expect(await (await handleStablecoins(db)).json()).toMatchObject({ peggedAssets: [{ price: 0.98 }] });
    expect(await loadFxAdmissionCoverage(db, syncStartSec)).not.toBeNull();
    // A rollback writer replaces only the body at the same clock (reordered keys take the parse fallback).
    const { fxAdmissionCoverageGeneration: _, ...rest } = JSON.parse(body);
    const legacy = crypto.randomUUID();
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'stablecoins'").run(JSON.stringify({ fxAdmissionCoverageGeneration: legacy, ...rest }));
    expect(await loadFxAdmissionCoverage(db, syncStartSec)).toBeNull();
    for (const [generation, installed] of [[current, false], [legacy, true]] as const) {
      await restoreCompanion(generation);
      expect(!!(await getCache(db, companionKey)), generation).toBe(installed);
    }
    // Malformed canonical JSON with a surviving generation suffix must fail closed on both paths.
    sqlite.prepare("DELETE FROM cache WHERE key = ?").run(companionKey);
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = 'stablecoins'")
      .run(`{malformed,"fxAdmissionCoverageGeneration":"${current}"}`);
    expect((await loadStablecoinsCache(db)).kind).toBe("error");
    expect(await loadFxAdmissionCoverage(db, syncStartSec)).toBeNull();
    await restoreCompanion(current);
    expect(await getCache(db, companionKey)).toBeNull();
  });
  it.each(["main", "fallback"] as const)("round trips the accepted prices, denominator, clocks and dated supply through %s", async (validationContext) => {
    const now = Date.parse("2027-03-29T16:00:00Z") / 1000;
    const { db } = openAt(now);
    const repricing = { sessionOpenedAtSec: Date.parse("2027-03-28T21:00:00Z") / 1000, preCloseUsdPerUnit: 0.19, source: "openExchangeRates" } as const;
    const fx = { pegKey: "peggedREAL", usdPerUnit: 0.2, cadence: "intraday", source: "openExchangeRates", observedAtSec: now - 120, repricing } as const;
    const contributors = ["a", "b", "c"].map((assetId, i) => ({
      assetId, derivation: "traded-market" as const, provenanceKey: assetId, observedAtSec: now - 180 + i,
    }));
    const silver = { pegKey: "peggedSILVER", usdPerUnit: 30, cadence: "intraday", source: "peer-median", observedAtSec: now - 180, contributors } as const;
    const baselines = { week: { observedAt: now - 7 * 86400, circulatingUsd: 2_000_000, circulatingNative: null } };
    const asset = marketAsset(now - 60, 0.204, "brz-transfero", fx.pegKey, {
      circulating: { peggedREAL: 2_000_000 }, supplyChangeBaselines: baselines,
    });
    const input = { assets: [asset], db, syncStartSec: now, validationContext, publishFxReferenceEvidence: true, fxFallbackRates: { [fx.pegKey]: fx.usdPerUnit } };
    const generations: FxReferenceEvidenceMap[] = [{ [fx.pegKey]: fx, [silver.pegKey]: silver }, {}];
    for (const evidence of generations) {
      await expectPublished({ ...input, fxReferenceObservations: evidence });
      for (const contract of ["published", "critical-fields"] as const) {
        const decoded = await loadStablecoinsCache(db, { contract });
        if (decoded.kind !== "ok") throw new Error(decoded.reason);
        expect(decoded.payload.fxReferenceObservations).toEqual(evidence);
        expect(decoded.payload.peggedAssets[0].supplyChangeBaselines).toEqual(baselines);
        const current = decoded.payload.peggedAssets[0].currentPeg!;
        expect(current.referenceAdmission).toMatchObject({ quoteObservedAtSec: now - 60, generation: `stablecoins:${now}` });
        if (evidence[fx.pegKey]) {
          expect(current.referenceAdmission).toMatchObject({ status: "admitted", referenceObservedAtSec: fx.observedAtSec });
          expect(current.admittedDeviationBps).toBeCloseTo(200);
          expect(decoded.payload.selectedPegReferences).toMatchObject({
            peggedREAL: { kind: "fx", repricing }, peggedSILVER: { kind: "median", contributors },
          });
        } else {
          expect(current.referenceAdmission?.reason).toBe("reference-clock-unavailable");
          expect(current).toMatchObject({ admittedDeviationBps: null, currentDeviationBps: null,
            pegReference: null, pegReferenceUnavailable: true, dexPriceCheck: null });
        }
      }
    }
    const undated = { ...asset, priceObservedAt: null, priceUpdatedAt: now - 60 };
    await publish({ ...input, assets: [undated], fxReferenceObservations: { [fx.pegKey]: fx } });
    const fromPages = await readCompanionList(db);
    expect(fromPages.peggedAssets[0]).toMatchObject({ priceObservedAt: null, currentPeg: {
      referenceAdmission: { reason: "quote-clock-unavailable", quoteObservedAtSec: null }, admittedDeviationBps: null,
    } });
  });

  it("publishes XAGm's quote and matched entitlement with an incomparable rollback peg", async () => {
    const id = "xagm-matrixdock", now = Date.parse("2027-03-30T14:00:00Z") / 1000;
    const { db, sqlite } = openAt(now);
    const config = WORKER_TRACKED_META_BY_ID.get(id)!.liveReservesConfig!;
    const ozPerToken = 0.998380822;
    const metadata = { freshnessMode: "not-applicable", observedBlock: { chain: "ethereum", number: 100, timestamp: now - 120 },
      details: { proofKind: "matrixdock-frs-fallback-reserve-feed", reserveUnit: "troy-oz", ozPerToken } };
    sqlite.prepare(`INSERT INTO reserve_composition (stablecoin_id, slices, fetched_at, source, attempt_id, metadata,
      adapter_source_model, adapter_evidence_class, config_fingerprint) VALUES (?, ?, ?, ?, 'a', ?, 'single-bucket', 'weak-live-probe', ?)`)
      .run(id, '[{"name":"Silver","risk":"medium","pct":100}]', now - 60, config.adapter, JSON.stringify(metadata), computeLiveReserveConfigFingerprint(config));
    sqlite.prepare(`INSERT INTO reserve_sync_state (stablecoin_id, adapter_key, breaker_key, last_attempted_at, last_success_at,
      last_status, warning_count, warnings, metadata, last_success_attempt_id) VALUES (?, ?, 'xagm', ?, ?, 'ok', 0, '[]', '{}', 'a')`)
      .run(id, config.adapter, now - 60, now - 60);
    const asset = marketAsset(now, ozPerToken * 30, id, "peggedSILVER", {
      pegMechanism: "commodity", circulating: { peggedSILVER: 2_000_000 },
    });
    const input = { db, assets: [asset], syncStartSec: now, fxFallbackRates: { peggedSILVER: 30 } };
    async function publishSilver(currentDeviationBps: 0 | null, tracked: number) {
      await publish(input);
      const [coin] = (await readCompanionList(db)).peggedAssets;
      expect(coin).toMatchObject({ pegType: "entitlement-priced", price: 29.95142466 });
      expect(await (await handlePegSummary(db)).json()).toMatchObject({
        coins: expect.arrayContaining([
          expect.objectContaining({ id, pegType: "peggedSILVER", price: 29.95142466, currentDeviationBps }),
        ]),
        summary: { totalTracked: tracked, coinsAtPeg: tracked },
      });
      return coin;
    }

    const matched = await publishSilver(0, 1);
    expect(matched.commodityEntitlement).toEqual({ ozPerToken, observedAtSec: now - 120, source: "matrixdock-frs", generation: "ethereum:100", quoteObservedAtSec: now });
    expect(matched.currentPeg?.currentDeviationBps).toBe(0);
    expect((await loadPreviousStablecoinsById(db)).previousAssetsById.get(id)?.pegType).toBe("peggedSILVER");

    sqlite.prepare("UPDATE reserve_sync_state SET last_success_attempt_id = 'different'").run();
    const mismatched = await publishSilver(null, 0);
    expect(mismatched.commodityEntitlement).toBeUndefined();
    expect(mismatched.currentPeg?.currentDeviationBps).toBeNull();
  });
  it.each(["defillama", "onchain-total-supply", "missing", "clock", "newer"])("fences bootstrap against %s", async (source) => {
    const { db, sqlite } = fixtures.open();
    const row = makePeggedAsset({ id: "buidl-blackrock", pegMechanism: "fiat-backed", circulating: { peggedUSD: 100 }, chainCirculating: {}, chains: [],
      supplySource: "defillama", supplyRestored: true, supplyObservedAt: 100 });
    const prior = JSON.stringify({ peggedAssets: [{ ...row, supplySource: source === "clock" ? "defillama" : source === "newer" ? "onchain-total-supply" : source,
      supplyObservedAt: source === "clock" ? 99 : 100 }] });
    if (source !== "missing") sqlite.prepare("INSERT INTO cache VALUES (?, ?, ?)").run("stablecoins", prior, source === "newer" ? 400 : 200);
    const result = await publish({ db, assets: [row], syncStartSec: 300 });
    expect(result).toMatchObject({ written: source === "defillama", skippedBecauseNewer: source === "newer" });
    const cached = await getCache(db, "stablecoins");
    if (source === "defillama") expect(cached?.updatedAt).toBe(300);
    else {
      expect(cached?.value).toBe(source === "missing" ? undefined : prior);
      if (source !== "newer") expect(JSON.parse((result as { blockedResult: { metadata: string } }).blockedResult.metadata).reason)
        .toBe("buidl-bootstrap-predecessor-unavailable");
    }
  });
  it.each(["main", "fallback", "overload", "missing", "masked", "intake", "stale", "restamped"])("binds published checks to the producer quote (%s)", async (mode) => {
    const now = syncStartSec + 100;
    const price = mode === "missing" ? null : 0.8;
    const source = mode === "masked" ? "protocol-par" : "coingecko";
    const unavailable = price == null || mode === "masked";
    const overload = mode === "overload";
    const derive = vi.spyOn(currentPeg, "deriveCurrentPegObservationMap");
    const { db, sqlite } = openAt(now);
    sqlite.prepare("INSERT INTO dex_prices (stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl, updated_at, price_sources_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("usdc-circle", "USDC", 0.8, 4, 10_000_000, now - 10,
        JSON.stringify({ aggregateObservedAt: now + 1 - DEX_PRICE_CHECK_FRESHNESS_SEC, sources: [] }));
    const prepare = db.prepare.bind(db);
    const dexRead = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (overload && sql.includes("FROM dex_prices")) throw new Error("D1 DB is overloaded: consumed within a 10 second window");
      return prepare(sql);
    });
    const chainPartition = {
      basis: "onchain-share", observedAt: syncStartSec, onchainUsd: 102, ratio: 1.02, admission: "carried",
    } as const;
    const syncedAt = mode === "stale" ? now - 1 : now;
    const checks = [{ kind: "jupiter", source: "jupiter", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      blockId: 42, liquidityUsd: 50000, priceUsd: 0.999, agrees: false, observedAt: now - 20, checkedAt: now, freshnessBudgetSec: 600 } as const];
    const asset = marketAsset(syncStartSec, 0.8, "usdc-circle", "peggedUSD", {
      symbol: "USDC", priceSource: source, priceConfidence: "single-source", priceSyncedAt: syncedAt,
      agreeSources: [source], consensusSources: [source],
      circulating: { peggedUSD: 2_000_000 }, circulatingPrevDay: { peggedUSD: 90 },
      supplySource: "coingecko-fallback", supplyObservedAt: now - 50,
      chainCirculating: { Ethereum: { chainId: "ethereum", current: 100 } }, chains: ["Ethereum"], chainPartition,
    });
    if (mode === "intake") Object.assign(asset, { priceChecks: checks });
    else asset[pendingPriceChecks] = { price: 0.8, source, observedAt: syncStartSec, syncedAt, checks };
    asset.price = price;
    if (mode === "restamped") asset.priceObservedAt = now;
    await publish({ assets: [asset], db, syncStartSec: now, validationContext: mode === "fallback" ? mode : "main" });
    dexRead.mockRestore();
    const canonical = JSON.parse((await getCache(db, "stablecoins"))!.value);
    expect(StablecoinListResponseSchema.parse(canonical).peggedAssets[0]).toMatchObject({
      chainPartition, circulating: asset.circulating, circulatingPrevDay: asset.circulatingPrevDay,
      supplySource: asset.supplySource, supplyObservedAt: asset.supplyObservedAt,
    });
    expect(await readCompanion(db)).toEqual(canonical);
    expect((await loadPreviousStablecoinsById(db)).previousAssetsById.get(asset.id)?.chainPartition).toEqual(chainPartition);
    const [published] = canonical.peggedAssets;
    const { currentPeg: peg } = published;
    const { dexPriceCheck, dexPriceCheckExpiresAt } = peg;
    expect(peg).toMatchObject({ currentDeviationBps: unavailable ? null : -2_000, currentPriceUnavailable: unavailable });
    expect(published.price).toBe(price);
    expect(dexPriceCheckExpiresAt).toBe(unavailable || overload ? null : now + 1);
    expect(dexPriceCheck?.agrees ?? null).toBe(unavailable || overload ? null : true);
    expect(derive).toHaveBeenCalledOnce();
    derive.mockClear();
    const summary = await (await handlePegSummary(db)).json() as { coins: { id: string }[] };
    const summaryCoin = summary.coins.find(({ id }) => id === asset.id);
    expect(CurrentPegSchema.parse({ ...summaryCoin, dexPriceCheck, dexPriceCheckExpiresAt })).toEqual(peg);
    expect(derive).toHaveBeenCalledTimes(2);
    const detail = await (await overlayCanonicalDetailForTest(db, asset.id, Response.json({ price: 1 }))).json();
    const live = projectStablecoinLiveSummary(StablecoinDetailResponseSchema.parse(detail));
    expect(live).toMatchObject({ price: unavailable ? null : price, currentPeg: peg });
    for (const row of [published, summaryCoin, live]) {
      expect(row.priceChecks).toEqual(mode === "main" || mode === "fallback" || overload ? checks : undefined);
      if (!unavailable) expect(row).toMatchObject({ priceConfidence: "single-source", agreeSources: ["coingecko"], consensusSources: ["coingecko"] });
    }
  });

  it.each(["main", "fallback"] as const)("withholds sFRAX current supply and retained chain quantities at %s publication", async (validationContext) => {
    const db = fixtures.open().db;
    const assets = [makePeggedAsset({
      id: "sfrax-frax", name: "Staked FRAX", symbol: "sFRAX", pegType: "peggedUSD", pegMechanism: "crypto-backed", price: 1.14,
      circulating: { peggedUSD: 64_000_000 }, circulatingPrevDay: { peggedUSD: 63_000_000 },
      supplySource: "onchain-total-supply", supplyObservedAt: 1_777_000_000, supplyRestored: true,
      chains: ["Ethereum", "Arbitrum"],
      chainCirculating: { Ethereum: { current: 63_900_000 }, Arbitrum: { current: 100_000 } },
    })];
    const result = await publish({
      assets, db, syncStartSec: 1_777_000_001, validationContext,
    });
    expect(result).toMatchObject({ written: true, quarantinedAssets: [] });
    const cached = await getCache(db, "stablecoins");
    const payload = StablecoinListResponseSchema.parse(JSON.parse(cached!.value));
    const held = payload.peggedAssets[0]!;
    expect(held).toMatchObject({
      id: "sfrax-frax", circulating: {}, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {},
      supplySource: "onchain-supply-withheld", supplyUnavailableReason: "economic-float-unreconciled", price: 1.14,
    });
    expect(getCirculatingRawOrNull(held)).toBeNull();
    expect(held.supplyObservedAt).toBeUndefined();
    expect(held.supplyRestored).toBeUndefined();
    expect(held.chainCirculating.Solana).toMatchObject({ chainId: "solana", current: null });
    expect(Object.values(held.chainCirculating)).toHaveLength(10);
    expect(Object.values(held.chainCirculating).every(({ current }) => current === null)).toBe(true);
    // Subsequent same-run consumers must see the refusal too, not the old input.
    expect(getCirculatingRawOrNull(assets[0])).toBeNull();
    expect(assets[0]!.supplyUnavailableReason).toBe("economic-float-unreconciled");
    expect(await readCompanion(db)).toEqual(JSON.parse(cached!.value));
  });

  it("does not resurrect a previously overstated sFRAX aggregate during supplemental carry", () => {
    const current = makePeggedAsset({ id: "sfrax-frax", circulating: {}, chainCirculating: {} });
    const previous = makePeggedAsset({
      id: "sfrax-frax", circulating: { peggedUSD: 64_000_000 }, supplySource: "coingecko-fallback", supplyObservedAt: 1_777_000_000,
    });
    const merged = mergeSupplementalLastKnownGood([current], new Map([[previous.id, previous]]), new Set(), 1_777_000_001);
    expect(merged.restoredCount).toBe(0);
    expect(getCirculatingRawOrNull(merged.assets[0])).toBeNull();
    expect(merged.assets[0]!.supplyUnavailableReason).toBe("economic-float-unreconciled");
  });

  it("publishes the same content with distinct generation IDs for main and fallback policies", async () => {
    const mainDb = fixtures.open().db;
    const fallbackDb = fixtures.open().db;

    for (const [db, validationContext, stagePrefix] of [
      [mainDb, "main", undefined],
      [fallbackDb, "fallback", "fallback-"],
    ] as const) {
      await publish({ assets: [], fxFallbackRates: { EUR: 1.1 }, db, validationContext });
      await commitReplayPriceCache({
        db, stagePrefix,
        entries: [{
          id: "fixture-usd", price: 1, source: "coingecko", confidence: "single-source",
          observedAt: syncStartSec - 30, observedAtMode: "upstream", syncedAt: syncStartSec,
          agreeSources: ["coingecko"], consensusSources: ["coingecko"],
        }],
      });
    }

    expect((await getCache(mainDb, "stablecoins"))!.value).not.toBe((await getCache(fallbackDb, "stablecoins"))!.value);
    for (const db of [mainDb, fallbackDb]) {
      const cached = (await getCache(db, "stablecoins"))!;
      expect(cached.updatedAt).toBe(syncStartSec);
      expect(JSON.parse(cached.value)).toEqual({ peggedAssets: [], fxFallbackRates: { EUR: 1.1 }, fxAdmissionCoverageGeneration: expect.any(String) });
      expect(await companionBody(db)).toBe(cached.value);
      expect([...(await getPriceCache(db))]).toEqual([["fixture-usd", {
        price: 1, source: "coingecko", confidence: "single-source",
        updatedAt: syncStartSec - 30, observedAt: syncStartSec - 30,
        observedAtMode: "upstream", syncedAt: syncStartSec,
        hasExplicitClocks: true,
        agreeSources: ["coingecko"], consensusSources: ["coingecko"],
      }]]);
    }
  });

  it.each(["invalid", "newer", "aborted"] as const)("preserves published generations when %s blocks publication", async (gate) => {
    const { db, sqlite } = fixtures.open();
    const seed = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    seed.run("stablecoins", "prior", 200);
    seed.run(companionKey, "companion", 50);
    const controller = new AbortController();
    if (gate === "aborted") controller.abort("cancelled before cache publication");
    const result = await (gate === "invalid" ? publishCohort : publish)({
      db, assets: gate === "invalid" ? [makePeggedAsset({ name: 42 as never })] : [],
      syncStartSec: gate === "newer" ? 100 : 300,
      signal: controller.signal, chainDropoutState: "unpublished",
    });
    expect(await getCache(db, CHAIN_DROPOUT_STATE_KEY)).toBeNull();
    expect(await getCache(db, "stablecoins")).toEqual({ value: "prior", updatedAt: 200 });
    expect(await getCache(db, companionKey)).toEqual({ value: "companion", updatedAt: 50 });
    if (gate === "invalid") {
      expect(result).toMatchObject({ written: false, blockedResult: { metadata: "blocked" } });
      expect(sqlite.prepare("SELECT key FROM cache WHERE key NOT IN (?, ?)").all("stablecoins", companionKey))
        .toEqual([expect.objectContaining({ key: expect.stringContaining("invalid") })]);
    } else if (gate === "newer") {
      expect(result).toMatchObject({ written: false, skippedBecauseNewer: true });
    } else {
      expect(result).toMatchObject({ aborted: true });
    }
  });

  it("preserves the replay generation when cancellation blocks persistence", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO price_cache (asset_id, price, updated_at, synced_at) VALUES (?, ?, ?, ?)")
      .run("fixture-usd", 0.99, 100, 100);
    const before = await getPriceCache(db);
    const result = await commitReplayPriceCache({
      db, entries: [{ id: "fixture-usd", price: 1, syncedAt: 200 }],
      signal: AbortSignal.abort("cancelled before replay persistence"),
    });
    expect(result).toMatchObject({ aborted: true });
    expect(JSON.parse(result!.metadata!)).toMatchObject({ stage: "save-price-cache", reason: "aborted" });
    expect(await getPriceCache(db)).toEqual(before);
  });

  it("normalizes every unusable price to explicit missing provenance", () => {
    const payload = normalizeStablecoinsPayload({
      peggedAssets: [makePeggedAsset({
        price: null, priceSource: "coingecko", priceSelectedSource: "coingecko", priceConfidence: "single-source",
        priceUpdatedAt: 1_700_000_000, priceObservedAt: 1_700_000_000, priceObservedAtMode: "upstream", priceSyncedAt: 1_700_000_010,
        consensusSources: ["coingecko"], agreeSources: ["coingecko"],
        priceSourceConfidenceProfile: { activeDexLanes: 1, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false },
      })],
    });

    expect(payload.peggedAssets[0]).toMatchObject({
      price: null, priceSource: "missing", priceSelectedSource: null, priceConfidence: null,
      priceUpdatedAt: null, priceObservedAt: null, priceObservedAtMode: null, priceSyncedAt: null,
      consensusSources: [], agreeSources: [], priceSourceConfidenceProfile: null, listingClass: "core-stablecoin",
    });
    expect(normalizeStablecoinsPayload({ peggedAssets: [
      makePeggedAsset({ id: "usdc-circle", listingClass: "excluded" }), makePeggedAsset({ id: "buidl-blackrock" }), makePeggedAsset({ id: "214", listingClass: "core-stablecoin" }),
    ] }).peggedAssets.map((a) => a.listingClass)).toEqual(["core-stablecoin", "tokenized-fund", null]);
  });

  it("keeps canonical stablecoins publication successful when response-ready cache write fails", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.exec(`CREATE TRIGGER reject_first_companion BEFORE INSERT ON cache WHEN NEW.key = '${companionKey}'
      BEGIN SELECT RAISE(FAIL, 'response-ready write failed'); END`);

    const result = await publish({ assets: [], db }, degradedResult);

    expect(result).toMatchObject({
      written: true,
      skippedBecauseNewer: false,
      cacheKey: "stablecoins",
      responseReadyCacheError: "Error",
    });
  });

  it("signals the commit before companion work, which a stopped run then skips", async () => {
    const { db } = fixtures.open();
    const controller = new AbortController();
    const onCommitted = vi.fn(() => controller.abort(new DOMException("soft deadline", "TimeoutError")));
    expect(await publish({ assets: [], db, signal: controller.signal, onCommitted }))
      .toMatchObject({ written: true, responseReadyCacheError: "TimeoutError" });
    expect(onCommitted).toHaveBeenCalledOnce();
    expect((await getCache(db, "stablecoins"))?.updatedAt).toBe(syncStartSec);
    expect(await getCache(db, companionKey)).toBeNull();
    expect(await getCache(db, "fx-reference-admission-coverage:v1")).toBeNull();

    const superseded = vi.fn();
    expect(await publish({ assets: [], db, syncStartSec: syncStartSec - 1, onCommitted: superseded })).toMatchObject({ written: false });
    expect(superseded).not.toHaveBeenCalled();
  });

  it.each(["main", "fallback"] as const)("keeps an acknowledged %s commit when cancellation lands before the acknowledgement", async (validationContext) => {
    const interrupted = (settle: (run: () => Promise<unknown>) => Promise<unknown>) => {
      const { db } = fixtures.open();
      const controller = new AbortController();
      const batch = db.batch.bind(db);
      const attempts = vi.fn(async (statements: D1PreparedStatement[]) => {
        try { return await settle(() => batch(statements)) as never; } finally { controller.abort(new DOMException("hard stop", "AbortError")); }
      });
      db.batch = attempts as typeof db.batch;
      const onCommitted = vi.fn();
      return { db, attempts, onCommitted, run: () => publish({ assets: [], db, signal: controller.signal, validationContext, onCommitted }) };
    };

    const won = interrupted((commit) => commit());
    expect(await won.run()).toMatchObject({ written: true, responseReadyCacheError: "AbortError" });
    expect(won.onCommitted).toHaveBeenCalledOnce();
    expect((await getCache(won.db, "stablecoins"))?.updatedAt).toBe(syncStartSec);

    const lost = interrupted((commit) => commit());
    await prepareCacheUpsert(lost.db, { key: "stablecoins", value: "newer", updatedAt: syncStartSec + 1 }, "if-newer").run();
    expect(await lost.run()).toMatchObject({ written: false, skippedBecauseNewer: true });
    expect(lost.onCommitted).not.toHaveBeenCalled();
    expect(await getCache(lost.db, "stablecoins")).toEqual({ value: "newer", updatedAt: syncStartSec + 1 });

    // A refused attempt committed nothing, so cancellation still stops the retry.
    const refused = interrupted(async () => { throw new Error("D1 DB is overloaded"); });
    await expect(refused.run()).rejects.toMatchObject({ name: "AbortError" });
    expect(refused.attempts).toHaveBeenCalledOnce();
    expect(refused.onCommitted).not.toHaveBeenCalled();
    expect(await getCache(refused.db, "stablecoins")).toBeNull();
  });

  it("quarantines a post-enrichment schema-invalid row per asset and publishes the healthy cohort", async () => {
    const { db, sqlite } = fixtures.open();
    const publishable = (id: string, overrides: Partial<PeggedAsset> = {}) => makePeggedAsset({
      id, name: id, symbol: id.toUpperCase(), pegMechanism: "fiat-backed", price: 1, priceSource: "defillama",
      circulating: { peggedUSD: 1000 }, chainCirculating: {}, chains: [], ...overrides,
    });
    const healthy = Array.from({ length: 50 }, (_, index) => publishable(`healthy-${index}`));
    healthy[0]!.chainCirculating = {
      Ethereum: { current: 5, circulatingPrevDay: {}, circulatingPrevWeek: {}, circulatingPrevMonth: {} },
      Tron: { current: {} },
      Base: { current: { peggedUSD: 0 }, circulatingPrevDay: { peggedUSD: 0 } },
    };
    normalizeChainCirculating(healthy);
    const invalid = publishable("negative-history", { circulatingPrevDay: { peggedUSD: -1 } });
    const unbound = publishable("changed-native-rows", {
      supplyObservedAt: syncStartSec, supplySource: "onchain-total-supply", chainCirculating: { Ethereum: { current: 1000 } },
      nativeChainPartition: { basis: "onchain-native", admission: "entered", observedAt: syncStartSec,
        onchainUsd: 1000, ratio: 1, chainRowsSha256: "a".repeat(64) },
    });
    const assets = [...healthy, invalid, unbound];

    const result = await publishCohort({ assets, db });

    expect(result).toMatchObject({ written: true, quarantinedAssets: [
      { id: invalid.id }, { id: unbound.id, issues: expect.stringContaining("nativeChainPartition") },
    ] });
    // Later stages (depeg, coverage) see only the published cohort.
    expect(assets.map((asset) => asset.id)).toEqual(healthy.map((asset) => asset.id));
    const canonical = JSON.parse((await getCache(db, "stablecoins"))!.value) as { peggedAssets: Array<{ id: string; chainCirculating: unknown }> };
    expect(canonical.peggedAssets.map((asset) => asset.id)).toEqual(healthy.map((asset) => asset.id));
    const expectedChains = {
      Ethereum: { current: 5, circulatingPrevDay: null, circulatingPrevWeek: null, circulatingPrevMonth: null },
      Tron: { current: null },
      Base: { current: 0, circulatingPrevDay: 0 },
    };
    expect(canonical.peggedAssets[0]?.chainCirculating).toEqual(expectedChains);
    expect((await readCompanion(db) as typeof canonical).peggedAssets[0]?.chainCirculating)
      .toEqual(expectedChains);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key = ?").all("stablecoins:invalid-last")).toHaveLength(1);

    const prior = await getCache(db, "stablecoins");
    const collapsed = Array.from({ length: 150 }, (_, i) => publishable(String(i), i < 100
      ? { supplyRestored: true, supplyObservedAt: syncStartSec - 60 }
      : { price: null, supplySource: "coingecko-fallback" }));
    for (const validationContext of ["main", "fallback"] as const) {
      expect(await publishCohort({ db, assets: collapsed, validationContext })).toMatchObject({ written: false });
      expect(await getCache(db, "stablecoins")).toEqual(prior);
    }

    const at = syncStartSec - 900;
    const fresh = healthy.map(({ id }) => marketAsset(syncStartSec, 1, id, "peggedUSD", {
      supplySource: "coingecko-fallback", supplyObservedAt: syncStartSec,
    }));
    vi.spyOn(Date, "now").mockReturnValue((syncStartSec + 1) * 1000);
    for (const field of ["priceObservedAt", "supplyObservedAt"] as const) {
      const blocked = vi.fn(degradedResult);
      await publishCohort({ db, validationContext: "fallback", assets: [{ ...fresh[0], [field]: at }, ...fresh.slice(1)] }, blocked);
      expect(blocked).toHaveBeenCalledWith(1, 49);
      expect(await getCache(db, "stablecoins")).toEqual(prior);
    }
    const floorDb = fixtures.open().db;
    const frozenId = [...FROZEN_IDS][0];
    const nonObserved = [
      publishable("eurc-circle", { pegType: "peggedEUR", supplySource: "onchain-supply-withheld", circulating: {}, price: null }),
      publishable("restored-peer", { supplyRestored: true, supplyObservedAt: syncStartSec - 60 }),
      ...(frozenId ? [publishable(frozenId, { frozen: true })] : []),
    ];
    const blocked = await publishCohort({
      assets: [...healthy.slice(0, 49), ...nonObserved, invalid],
      db: floorDb,
    });
    expect(blocked).toMatchObject({ written: false, blockedResult: { metadata: "blocked" }, quarantinedAssets: [] });
    expect(await getCache(floorDb, "stablecoins")).toBeNull();
    const diagnostic = await getCache(floorDb, "stablecoins:invalid-last");
    expect(diagnostic && JSON.parse(diagnostic.value).validationIssues).toContain("floor: 49 observed valid rows < 50");
  });
  it("strips upstream frozen fields from non-registry assets before publishing", async () => {
    const { db } = fixtures.open();
    const result = await publish({
      assets: [makePeggedAsset({
        id: "upstream-controlled-active-coin", pegMechanism: "fiat-backed", price: 1, priceSource: "defillama",
        circulating: { peggedUSD: 1000 }, chainCirculating: {}, chains: [], frozen: true, frozenAt: "2026-04-27",
      })],
      db,
    }, degradedResult);

    expect(result).toMatchObject({ written: true, skippedBecauseNewer: false });
    const published = StablecoinListResponseSchema.parse(JSON.parse((await getCache(db, "stablecoins"))!.value));
    expect(published.peggedAssets[0].frozen).toBeUndefined();
    expect(published.peggedAssets[0].frozenAt).toBeUndefined();
  });
});
