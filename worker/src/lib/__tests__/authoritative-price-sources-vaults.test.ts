import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  asset,
  fetchEvmCallHexAtBlockMock,
  fetchEvmMulticall3Aggregate3AtBlockMock,
  fetchEvmRpcBatchMock,
  fetchLiveOverrides,
  freshParent,
  makeCircuitCacheRow,
  resetAuthoritativePriceSourceMocks,
  unpricedChild,
} from "./authoritative-price-sources.test-support";


import { AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS, createAuthoritativeLivePriceOverrideStats } from "../authoritative-price-sources";
import { observeVaultNavBatchShadow, resolveVaultNavSupplyPrice } from "../authoritative-price-sources/erc4626-nav";
import { CIRCUIT_SOURCE } from "../constants";
import { PRICING_SOURCE_REGISTRY } from "@shared/lib/pricing-source-registry";
import { matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import { encodeUint256, fetchVaultAssetsPerShareViaSelector, type Erc4626NavVaultConfig } from "../authoritative-price-sources/helpers";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";

const IUSD_QUOTE_HEX = "0x00000000000000000000000000000000000000000000000000000000000f4240";
const ZERO_WORD_HEX = `0x${"0".repeat(64)}` as `0x${string}`;

/** gtUSDC (Gauntlet) at its fixture $128M circulating supply. */
const gtusdc = () => asset("gtusdc-gauntlet", { circulating: { peggedUSD: 128_000_000 } });

const currentTimeSec = () => Math.floor(Date.now() / 1000);
const REDEEMED = { source: "protocol-redeem", confidence: "high" } as const;
const expectVaultRead = (vault: string, calldata = /^0x07a2d13a/, chain = "ethereum") =>
  expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledWith(chain, vault, expect.stringMatching(calldata), "latest", expect.any(Object));
const ONE_SHARE_USDC_HEX = `0x${encodeUint256(1_010_000n)}`;
const gtusdcPair = (nowSec: number) => [gtusdc(), freshParent("usdc-circle", 0.9999, "coingecko+pyth", { nowSec })];
const corroboratedUsdc = (nowSec: number) =>
  freshParent("usdc-circle", 0.9999, "bitstamp+coingecko+coingecko-onchain-address+kraken+pyth+redstone", {
    nowSec,
    priceObservedAtMode: "local_fetch",
  });
const emptyCacheRead = () => ({ match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null });
const cachedVaultRate = (observedAt: number) => matchRows("FROM authoritative_vault_rates", [{ stablecoin_id: "gtusdc-gauntlet", rate: 1.0221, observed_at: observedAt }]);

describe("authoritative-price-sources", () => {
  beforeEach(() => {
    resetAuthoritativePriceSourceMocks();
  });

  describe("fetchVaultAssetsPerShareViaSelector", () => {
    const vaultConfig = {
      id: "test-vault",
      parentId: "usdc-circle",
      chain: "ethereum",
      vault: "0xvault",
      vaultDecimals: 18,
      assetDecimals: 6,
      rpcUrls: ["https://rpc.example"],
    } satisfies Erc4626NavVaultConfig;

    it("returns an assets-per-share ratio from a selector quote", async () => {
      const signal = new AbortController().signal;
      fetchEvmCallHexAtBlockMock.mockResolvedValue(IUSD_QUOTE_HEX);

      await expect(fetchVaultAssetsPerShareViaSelector(vaultConfig, "0x12345678", "previewRedeem", 123, signal)).resolves.toBe(1);

      expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledWith(
        "ethereum",
        "0xvault",
        `0x12345678${encodeUint256(10n ** 18n)}`,
        123,
        { signal, extraRpcUrls: ["https://rpc.example"], chainRpcs: undefined },
      );
    });

    it("rejects null, zero, and out-of-bounds selector quotes", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      for (const [quote, problem] of [
        [null, "returned null"], [ZERO_WORD_HEX, "returned zero or invalid output"],
        [`0x${encodeUint256(11_000_000)}`, "ratio 11 outside trusted bounds"],
      ] as const) {
        fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(quote);
        await expect(fetchVaultAssetsPerShareViaSelector(vaultConfig, "0x12345678", "previewRedeem", "latest")).resolves.toBeNull();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`[authoritative-price-sources] test-vault: previewRedeem() ${problem}`));
      }
    });
  });
  describe("batched vault reads in shadow mode", () => {
    type Row = { label: string; success: boolean; returnData: string };
    const ok = (label: string, value: bigint): Row => ({ label, success: true, returnData: `0x${encodeUint256(value)}` });
    const reply = (change: (rows: Row[]) => Row[] | null = (rows) => rows) =>
      fetchEvmMulticall3Aggregate3AtBlockMock.mockImplementation(async (_chain: string, calls: { label: string }[]) => change(calls.map(({ label }) =>
        ok(label, label === "block-timestamp" ? BigInt(currentTimeSec() - 12) : label === "block-number" ? 100n : 1_010_000n))));
    const observe = (rate: number | undefined, stablecoinIds: string[] = ["gtusdc-gauntlet"], stageDeadlineMs = Infinity) => observeVaultNavBatchShadow({
      stablecoinIds, stageDeadlineMs, chainRpcs: new Map(),
      directRates: new Map(rate === undefined ? [] : [["gtusdc-gauntlet", { rate, observedAt: currentTimeSec() }]]),
    });
    const swap = (index: number, row: Partial<Row>) => (rows: Row[]) => rows.map((value, at) => at === index ? { ...value, ...row } : value);
    const word = (value: bigint) => ({ returnData: ok("", value).returnData });
    const unread = (reason: string) => ({ indeterminateVaults: 1, indeterminateChains: { ethereum: reason }, matched: 0, mismatched: 0, unpaired: 0, failedCalls: 0, successfulZero: 0 });

    it.each([
      ["an equal rate", 1.01, undefined, { matched: 1, maxDeltaBps: 0, indeterminateVaults: 0 }],
      ["a different rate", 1, undefined, { mismatched: 1, maxDeltaBps: expect.closeTo(100, 6) }],
      ["a vault without a direct read", undefined, undefined, { unpaired: 1, maxDeltaBps: null }],
      ["a zero both paths reject", 0, swap(2, word(0n)), { successfulZero: 1, matched: 1, failedCalls: 0 }],
      ["a zero against a live rate", 1.01, swap(2, word(0n)), { successfulZero: 1, mismatched: 1 }],
      ["an out-of-bounds rate", 1.01, swap(2, word(11_000_000n)), { outOfBounds: 1, mismatched: 1, successfulZero: 0 }],
      ["a reverted call", 1.01, swap(2, { success: false }), { failedCalls: 1, successfulZero: 0, matched: 0, mismatched: 0 }],
      ["an empty success", 1.01, swap(2, { returnData: "0x" }), { failedCalls: 1, successfulZero: 0 }],
      ["a missing row", 1.01, (rows: Row[]) => rows.slice(0, 2), unread("identity-mismatch")],
      ["another vault's row", 1.01, swap(2, { label: "other" }), unread("identity-mismatch")],
      ["no timestamp", 1.01, swap(0, { success: false }), unread("metadata-missing")],
      ["a zero block number", 1.01, swap(1, word(0n)), unread("metadata-impossible")],
      ["a future timestamp", 1.01, swap(0, word(BigInt(currentTimeSec() + 3600))), unread("timestamp-future")],
      ["no reply", 1.01, () => null, unread("batch-unavailable")],
      ["a thrown transport", 1.01, () => { throw new Error("rpc down"); }, unread("batch-unavailable")],
    ] as const)("classifies %s", async (_title, rate, change, expected) => {
      reply(change);
      expect(await observe(rate)).toMatchObject({ vaults: 1, aggregates: 1, ...expected });
    });

    it("keeps RPC sets apart, never splits an aggregate, and reports one failure per chain", async () => {
      let active = 0, peak = 0;
      fetchEvmMulticall3Aggregate3AtBlockMock.mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        return null;
      });
      const others = ["sparkusdc-spark", "steakusdg-steakhouse", "arcusdc-galaxy", "hyperusdca-hyperithm", "gpyusdse-galaxy"];
      const stats = await observe(undefined, [...others, ...Array<string>(100).fill("gtusdc-gauntlet")]);
      expect(stats).toMatchObject({ vaults: 105, aggregates: 7, indeterminateVaults: 105 });
      expect(Object.keys(stats.indeterminateChains).sort()).toEqual(["arc", "base", "ethereum", "monad", "robinhood", "stable"]);
      expect(peak).toBe(4);
      const calls = fetchEvmMulticall3Aggregate3AtBlockMock.mock.calls;
      expect(calls.map(([, rows]) => rows.length)).toEqual([100, 4, 3, 3, 3, 3, 3]);
      for (const [chain, rows, block, options] of calls) {
        expect([block, options.multicallBatchSize, options.maxRetries, options.chainRpcs === undefined]).toEqual(["latest", rows.length, 0, chain === "stable"]);
      }
      expect(await observe(1.01, undefined, Date.now() - 1)).toMatchObject({ indeterminateChains: { ethereum: "budget-exhausted" } });
      expect(calls).toHaveLength(7);
    });

    it.each([1_010_000n, 0n])("leaves prices, cached rates and the circuit to the direct reads (batch %s)", async (output) => {
      const { db, sqlite: handle } = createLatestSchemaSqlite();
      using sqlite = handle;
      reply(swap(2, word(output)));
      fetchEvmCallHexAtBlockMock.mockResolvedValue(ONE_SHARE_USDC_HEX);
      const stats = createAuthoritativeLivePriceOverrideStats();
      const overrides = await fetchLiveOverrides(gtusdcPair(currentTimeSec()), { db, stats });
      expect(overrides.get("gtusdc-gauntlet")?.price).toBeCloseTo(1.01 * 0.9999, 8);
      expect(stats.vaultNavBatchShadow).toMatchObject(output ? { matched: 1 } : { mismatched: 1, successfulZero: 1 });
      expect(sqlite.prepare("SELECT stablecoin_id, rate FROM authoritative_vault_rates").all()).toEqual([{ stablecoin_id: "gtusdc-gauntlet", rate: 1.01 }]);
      expect(sqlite.prepare("SELECT key FROM cache WHERE value LIKE '%\"consecutiveFailures\":1%'").all()).toEqual([]);
      // Untrusted parents never reach a vault read, and the shadow stage does not price them either.
      const untrusted = createAuthoritativeLivePriceOverrideStats();
      expect((await fetchLiveOverrides([gtusdc(), asset("usdc-circle")], { db, stats: untrusted })).size).toBe(0);
      expect(untrusted.vaultNavBatchShadow).toMatchObject({ unpaired: 1, matched: 0 });
    });
  });

  // The corroborated rows reproduce the 2026-07-19 outage: the exact-address augmentation lane joined the USDC
  // winning cluster, and the every-member replay-safety rule rejected the parent for every unscoped wrapper.
  it.each([
    ["an ERC-4626 NAV vault from convertToAssets()", "gtusdc-gauntlet", false, 1.01],
    ["an ERC-4626 NAV vault under an agreeing non-replay-safe corroborator", "gtusdc-gauntlet", true, 1.01],
    // ONED has no on-chain leg, so only the parent gate can leave it unpriced.
    ["an inheritance wrapper under an agreeing non-replay-safe corroborator", "oned-gennius", true, 1],
  ] as const)("prices %s x parent price", async (_title, id, corroborated, rate) => {
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(ONE_SHARE_USDC_HEX);
    const nowSec = currentTimeSec();
    const [, parent] = gtusdcPair(nowSec);
    const override = (await fetchLiveOverrides([unpricedChild(id), corroborated ? corroboratedUsdc(nowSec) : parent!])).get(id);

    expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledTimes(rate === 1 ? 0 : 1);
    if (rate !== 1) expectVaultRead("0xdd0f28e19c1780eb6396170735d45153d261490d");
    expect(override).toMatchObject({
      ...REDEEMED,
      metadata: {
        inheritedFrom: "usdc-circle", parentReplaySafe: true, parentConfidence: "high",
        ...(!corroborated && { parentSource: "coingecko+pyth" }),
      },
    });
    expect(override?.price).toBeCloseTo(rate * 0.9999, 6);
  });

  it.each([301, 900, 86400])("withholds a NAV vault when a composite parent is %ss old despite a recent sync", async (ageSec) => {
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(`0x${encodeUint256(1_115_989n)}`);
    const nowSec = currentTimeSec();

    const overrides = await fetchLiveOverrides([
      gtusdc(),
      freshParent("usdc-circle", 0.9999, "coingecko+pyth", { nowSec, observedAt: nowSec - ageSec, priceSyncedAt: nowSec - 60 }),
    ]);

    expect(overrides.has("gtusdc-gauntlet")).toBe(false);
    expect(fetchEvmCallHexAtBlockMock).not.toHaveBeenCalled();
  });

  it("preserves the original source clock at the composite parent's age boundary", async () => {
    const nowSec = currentTimeSec();
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    try {
      fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(ONE_SHARE_USDC_HEX);
      const overrides = await fetchLiveOverrides([
        gtusdc(),
        freshParent("usdc-circle", 0.9999, "coingecko+pyth", { nowSec, observedAt: nowSec - 300, priceSyncedAt: nowSec - 60 }),
      ]);
      expect(overrides.get("gtusdc-gauntlet")).toMatchObject({ price: 1.01 * 0.9999, observedAt: nowSec - 300, observedAtMode: "upstream" });
    } finally {
      clock.mockRestore();
    }
  });

  it("prices audited ERC-4626 NAV vaults from their configured parent assets", async () => {
    const nowSec = currentTimeSec();
    const cases: ReadonlyArray<readonly [string, string, string, number, bigint, number]> = [
      ["susdt-spark", "usdt-tether", "0xe2e7a17dff93280dec073c995595155283e3c372", 6, 1_020_856n, 1.020856],
      ["susdc-spark", "usdc-circle", "0x28b3a8fb53b741a8fd78c0fb9a6b2393d896a43d", 6, 1_022_324n, 1.022324],
      ["gtusdcp-gauntlet", "usdc-circle", "0x8c106eedad96553e64287a5a6839c3cc78afa3d0", 18, 1_021_717n, 1.021717],
      ["steakusdt-steakhouse", "usdt-tether", "0xbeef003c68896c7d2c3c60d363e8d71a49ab2bf9", 18, 1_013_670n, 1.01367],
      ["steakusdc-steakhouse", "usdc-circle", "0xbeef088055857739c12cd3765f20b7679def0f51", 18, 1_029_307n, 1.029307],
      ["bbqusdc-steakhouse", "usdc-circle", "0xbeefff209270748ddd194831b3fa287a5386f5bc", 18, 1_114_859n, 1.114859],
      ["susds-sky", "usds-sky", "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd", 18, 1_107_520_438_997_439_491n, 1.10752043],
      ["susde-ethena", "usde-ethena", "0x9d39a5de30e57443bff2a8307a4256c8797a3497", 18, 1_245_114_135_085_881_836n, 1.24511413],
      ["srusde-strata", "usde-ethena", "0x3d7d6fdf07ee548b939a80edbc9b2256d0cdc003", 18, 1_020_871_205_300_000_000n, 1.0208712],
      ["autousd-auto-finance", "usdc-circle", "0xa7569a44f348d3d70d8ad5889e50f78e33d80d35", 18, 1_089_794n, 1.089794],
      ["eearn-ember", "usdc-circle", "0x9be9294722f8aad37b11a9792be2c782182cafa2", 6, 1_026_816n, 1.026816],
      ["syusd-aegis", "yusd-aegis", "0xfe0ccc9942e98c963fe6b4e5194eb6e3baa4cb64", 18, 1_041_919_601_032_091_731n, 1.0419196],
      ["sbold-k3-capital", "bold-liquity", "0x50bd66d59911f5e086ec87ae43c811e0d059dd11", 18, 1_041_000_000_000_000_000n, 1.041],
      ["ybold-yearn", "bold-liquity", "0x9f4330700a36b29952869fac9b33f45eedd8a3d8", 18, 1_000_000_000_000_000_000n, 1],
      ["stusds-sky", "usds-sky", "0x99cd4ec3f88a45940936f469e4bb72a2a701eeb9", 18, 1_091_926_607_975_342_696n, 1.0919266],
      ["steakeurcv-steakhouse", "eurcv-societe-generale-forge", "0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f", 18, 1_029_725_808_929_638_800n, 1.0297258],
    ];

    for (const [id, parentId, vault, vaultDecimals, outputRaw, expectedRatio] of cases) {
      fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(`0x${encodeUint256(outputRaw)}`);
      const overrides = await fetchLiveOverrides([
        asset(id, { circulating: { peggedUSD: 1_000_000 } }),
        freshParent(parentId, 1, parentId === "eurcv-societe-generale-forge" ? "coingecko+kraken" : "coingecko+pyth", { nowSec }),
      ]);
      expect(fetchEvmCallHexAtBlockMock).toHaveBeenLastCalledWith(
        "ethereum", vault, `0x07a2d13a${encodeUint256(10n ** BigInt(vaultDecimals))}`, "latest", expect.any(Object),
      );
      expect(overrides.get(id)).toMatchObject({ ...REDEEMED, metadata: { inheritedFrom: parentId } });
      expect(overrides.get(id)?.price).toBeCloseTo(expectedRatio, 6);
    }
  });

  it("normalizes legacy Spark's 18-decimal shares into 6-decimal USDC without changing V2", async () => {
    const nowSec = currentTimeSec();
    const reads = new Map([
      [`0xbc65ad17c5c0a2a4d159fa5a503f4992c7b545fe:0x07a2d13a${encodeUint256(10n ** 18n)}`, 1_111_493n],
      [`0x28b3a8fb53b741a8fd78c0fb9a6b2393d896a43d:0x07a2d13a${encodeUint256(10n ** 6n)}`, 1_022_324n],
    ]);
    fetchEvmCallHexAtBlockMock.mockImplementation(async (_chain, vault, calldata) => {
      const assets = reads.get(`${vault}:${calldata}`);
      return assets === undefined ? null : `0x${encodeUint256(assets)}`;
    });
    const overrides = await fetchLiveOverrides([
      unpricedChild("susdc-spark-v1"),
      unpricedChild("susdc-spark"),
      freshParent("usdc-circle", 0.9999, "coingecko+pyth", { nowSec }),
    ]);

    expect(overrides.get("susdc-spark-v1")?.price).toBeCloseTo(1.111493 * 0.9999, 8);
    expect(overrides.get("susdc-spark")?.price).toBeCloseTo(1.022324 * 0.9999, 8);
  });

  it("allows scoped BOLD ERC-4626 wrappers to use a fresh high-confidence address-composite parent", async () => {
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(`0x${encodeUint256(1_062_000_000_000_000_000n)}`);
    const composite = (id: string, price: number) =>
      freshParent(id, price, "alchemy-address+coingecko+moralis-address", { nowSec: currentTimeSec(), priceObservedAtMode: "local_fetch" });
    const overrides = await fetchLiveOverrides([
      gtusdc(), composite("usdc-circle", 0.9999), unpricedChild("sbold-k3-capital"), composite("bold-liquity", 1.0001),
    ]);

    expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledTimes(1);
    expectVaultRead("0x50bd66d59911f5e086ec87ae43c811e0d059dd11");
    expect(overrides.has("gtusdc-gauntlet")).toBe(false);
    expect(overrides.get("sbold-k3-capital")).toMatchObject({ ...REDEEMED, metadata: { inheritedFrom: "bold-liquity", parentReplaySafe: false } });
    expect(overrides.get("sbold-k3-capital")?.price).toBeCloseTo(1.062 * 1.0001, 6);
  });

  it("keeps a trusted composite parent trusted when any registered non-replay-safe lane joins its label", async () => {
    // Agreeing corroborators never downgrade a parent whose replay-safe core is trusted on its own.
    // Nominal references are not corroborating observations.
    const softLanes = PRICING_SOURCE_REGISTRY.filter(
      (entry) => !entry.isReplaySafe && entry.trustTier !== "cached_replay" && entry.trustTier !== "nominal_reference",
    ).map((entry) => entry.key);
    expect(softLanes.length).toBeGreaterThan(0);
    fetchEvmCallHexAtBlockMock.mockResolvedValue(ONE_SHARE_USDC_HEX);
    const nowSec = currentTimeSec();

    for (const lane of softLanes) {
      const overrides = await fetchLiveOverrides([gtusdc(), freshParent("usdc-circle", 0.9999, `coingecko+pyth+${lane}`, { nowSec })]);

      expect(overrides.has("gtusdc-gauntlet"), lane).toBe(true);
    }
  });

  it("passes configured RPC routing through the authoritative stage to vault readers", async () => {
    const chainRpcs = new Map();
    fetchEvmCallHexAtBlockMock.mockResolvedValue(`0x${encodeUint256(1_000_000n)}`);
    await fetchLiveOverrides([
      asset("gtusdc-gauntlet"),
      freshParent("usdc-circle", 1, "coingecko+kraken", { nowSec: currentTimeSec() }),
    ], { chainRpcs });
    const options = fetchEvmCallHexAtBlockMock.mock.lastCall?.[4];
    expect(options.chainRpcs).toBe(chainRpcs);
    expect(options.extraRpcUrls).toContain("https://ethereum-rpc.publicnode.com");
  });

  it("records a provider stage rejection without leaking it into the next missing quote", async () => {
    fetchEvmRpcBatchMock.mockResolvedValue(null);
    fetchEvmCallHexAtBlockMock.mockResolvedValue(null);
    const stats = createAuthoritativeLivePriceOverrideStats();
    await fetchLiveOverrides([
      asset("deuro-deuro"),
      asset("cusd-cap"),
      freshParent("usdc-circle", 1, "coingecko+pyth"),
      freshParent("eurc-circle", 1.15, "coingecko+kraken", { nowSec: currentTimeSec() }),
    ], { stats });
    expect(stats.assetAttempts.find((row) => row.assetId === "deuro-deuro")).toMatchObject({
      result: "empty", rejectionClass: "deuro-eurc-bridge:head-unavailable",
    });
    expect(stats.assetAttempts.find((row) => row.assetId === "cusd-cap")).toMatchObject({ result: "empty", rejectionClass: "missing-quote" });
  });

  it("still rejects a thin replay-safe core padded to high confidence and names the parent in the attempt ledger", async () => {
    // No-upgrade guard: a single replay-safe member padded to "high" by a soft
    // corroborator must not become a trusted composite for unscoped vaults, and
    // the rejection must be attributable in the persisted attempt ledger.
    const stats = createAuthoritativeLivePriceOverrideStats();
    const parent = freshParent("usdc-circle", 0.9999, "coingecko+coingecko-onchain-address", { priceObservedAtMode: "local_fetch" });
    expect((await fetchLiveOverrides([gtusdc(), parent], { stats })).has("gtusdc-gauntlet")).toBe(false);
    expect(fetchEvmCallHexAtBlockMock).not.toHaveBeenCalled();
    expect(stats.assetAttempts).toEqual([expect.objectContaining({
      assetId: "gtusdc-gauntlet", state: "attempted", result: "empty", rejectionClass: "untrusted-parent:usdc-circle:thin-replay-safe-core",
    })]);
  });

  it("publishes a cached-rate degradation price when the live vault read fails for a missing asset", async () => {
    fetchEvmCallHexAtBlockMock.mockRejectedValue(new Error("rpc down"));
    const nowSec = currentTimeSec();
    const db = mockD1([emptyCacheRead(), cachedVaultRate(nowSec - 3600)], { assertMatchesUsed: true });
    const stats = createAuthoritativeLivePriceOverrideStats();

    const overrides = await fetchLiveOverrides(gtusdcPair(nowSec), { db, stats });

    const override = overrides.get("gtusdc-gauntlet");
    expect(override).toMatchObject({
      source: "protocol-redeem-cached-rate", confidence: "low", observedAt: nowSec - 3600,
      metadata: { inheritedFrom: "usdc-circle", cachedVaultRate: { rate: 1.0221, rateObservedAt: nowSec - 3600 } },
    });
    // A cached rate is not a successful method read.
    expect(override?.metadata).not.toHaveProperty("navMethod");
    expect(override?.price).toBeCloseTo(1.0221 * 0.9999, 6);
    expect(stats.cachedRateFallbacks).toBe(1);
    const circuitWrite = db.getHistory().find((entry) =>
      entry.sql.includes("INSERT INTO cache") && entry.binds[0] === `circuit:${CIRCUIT_SOURCE.PROTOCOL_REDEEM}`);
    expect(JSON.parse(String(circuitWrite?.binds[1]))).toMatchObject({ consecutiveFailures: 1 });
    expect(stats.assetAttempts).toEqual([
      expect.objectContaining({ assetId: "gtusdc-gauntlet", result: "resolved", source: "protocol-redeem-cached-rate" }),
    ]);
  });

  it("keeps a rejected sBOLD supply-valuation rate unavailable to subsequent price enrichment", async () => {
    const { db, sqlite: handle } = createLatestSchemaSqlite();
    using sqlite = handle;
    const id = "sbold-k3-capital";
    const at = currentTimeSec() - 60;
    const parent = freshParent("bold-liquity", 1, "coingecko+pyth");
    sqlite.prepare("INSERT INTO authoritative_vault_rates (stablecoin_id, rate, observed_at, updated_at) VALUES (?, ?, ?, ?)").run(id, 1.09, at, at);
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(ZERO_WORD_HEX).mockRejectedValueOnce(new Error("RPC unavailable"));
    expect(await resolveVaultNavSupplyPrice(id, new Map([[parent.id, parent]]), db)).toBeNull();
    expect(sqlite.prepare("SELECT rate FROM authoritative_vault_rates WHERE stablecoin_id = ?").get(id)).toEqual({ rate: 0 });
    const overrides = await fetchLiveOverrides([unpricedChild(id), parent], { db });
    expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledTimes(2);
    expect(overrides.has(id)).toBe(false);
  });

  it.each(["fresh", "stale", "incumbent"] as const)("evaluates the bounded offline vault rate with an open circuit (%s)", async (kind) => {
    const { db, sqlite: handle } = createLatestSchemaSqlite();
    using sqlite = handle;
    const nowSec = currentTimeSec();
    const circuit = JSON.stringify({ state: "open", consecutiveFailures: 3, openedAt: nowSec, lastFailureAt: nowSec, lastSuccessAt: null });
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(`circuit:${CIRCUIT_SOURCE.PROTOCOL_REDEEM}`, circuit, nowSec);
    const observedAt = nowSec - (kind === "stale" ? 25 : 1) * 3600;
    sqlite.prepare("INSERT INTO authoritative_vault_rates (stablecoin_id, rate, observed_at, updated_at) VALUES (?, ?, ?, ?)").run(
      "gtusdc-gauntlet", 1.0221, observedAt, observedAt,
    );
    const child = kind === "incumbent" ? freshParent("gtusdc-gauntlet", 1.01, "coingecko+pyth") : unpricedChild("gtusdc-gauntlet");
    const overrides = await fetchLiveOverrides([child, freshParent("usdc-circle", 0.9, "coingecko+pyth")], { db });
    if (kind === "fresh") {
      expect(overrides.get(child.id)).toMatchObject({
        price: 1.0221 * 0.9, source: "protocol-redeem-cached-rate", confidence: "low",
        observedAt, metadata: { cachedVaultRate: { rate: 1.0221, rateObservedAt: observedAt } },
      });
    } else {
      expect(overrides.has(child.id)).toBe(false);
    }
    expect(fetchEvmCallHexAtBlockMock).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(`circuit:${CIRCUIT_SOURCE.PROTOCOL_REDEEM}`)).toEqual({ value: circuit });
  });

  it("keeps a cached-rate rescue of a candidate timeout circuit-neutral", async () => {
    vi.useFakeTimers();
    try {
      fetchEvmCallHexAtBlockMock.mockImplementation(
        (_chain, _target, _data, _block, options) => new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
        }),
      );
      const nowSec = currentTimeSec();
      const db = mockD1([makeCircuitCacheRow(CIRCUIT_SOURCE.PROTOCOL_REDEEM), cachedVaultRate(nowSec - 3600)], { assertMatchesUsed: true });
      const pending = fetchLiveOverrides([
        unpricedChild("gtusdc-gauntlet"),
        freshParent("usdc-circle", 1, "coingecko+pyth", { nowSec }),
      ], { db, wallClockBudgetMs: 10_000 });
      await vi.advanceTimersByTimeAsync(AUTHORITATIVE_LIVE_CANDIDATE_TIMEOUT_MS);
      expect((await pending).get("gtusdc-gauntlet")?.source).toBe("protocol-redeem-cached-rate");
      expect(db.getHistory().filter((entry) =>
        entry.sql.includes("INSERT INTO cache") && entry.binds[0] === `circuit:${CIRCUIT_SOURCE.PROTOCOL_REDEEM}`,
      )).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps failing hard when the cached vault rate is too old to trust", async () => {
    fetchEvmCallHexAtBlockMock.mockRejectedValue(new Error("rpc down"));
    const nowSec = currentTimeSec();
    const db = mockD1([
      emptyCacheRead(),
      // The 24h read-side WHERE bound excludes this row, and even a returned
      // stale row would fail the in-memory trust check.
      cachedVaultRate(nowSec - 25 * 3600),
    ], { assertMatchesUsed: true });
    const stats = createAuthoritativeLivePriceOverrideStats();

    const overrides = await fetchLiveOverrides(gtusdcPair(nowSec), { db, stats });

    expect(overrides.size).toBe(0);
    expect(stats.cachedRateFallbacks).toBe(0);
    expect(stats.failedCount).toBe(1);
  });

  it("persists fresh live vault rates for the durable cache after a successful read", async () => {
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(ONE_SHARE_USDC_HEX);
    const nowSec = currentTimeSec();
    const db = mockD1([emptyCacheRead(), matchRows("INSERT INTO authoritative_vault_rates")], { assertMatchesUsed: true });

    const overrides = await fetchLiveOverrides(gtusdcPair(nowSec), { db });

    expect(overrides.get("gtusdc-gauntlet")).toMatchObject({ source: "protocol-redeem" });
    const rateWrite = db.getHistory().find((entry) => entry.sql.includes("INSERT INTO authoritative_vault_rates"));
    expect(rateWrite?.binds[0]).toBe("gtusdc-gauntlet");
    expect(rateWrite?.binds[1]).toBeCloseTo(1.01, 8);
  });

  const aidVaultWord = 1_059_200_000_000_000_000n;
  it.each([
    {
      title: "prices senpathUSD from its observed vault NAV and a fresh single-source pathUSD parent without upgrading trust",
      child: "senpathusd-sentora", parent: "pathusd-bridge", parentPrice: 1.0056651906974041,
      parentSource: "coingecko", parentConfidence: "single-source",
      word: "0x00000000000000000000000000000000000000000000000000000000001e82f6",
      rpc: ["tempo", "0x9a044ae05e5e6290dcf56afd69548565e957a626", /^0x07a2d13a/],
      checksObservedAt: true,
      expected: { price: expect.closeTo(1.999606 * 1.0056651906974041, 8), source: "coingecko", confidence: "single-source",
        metadata: { parentSource: "coingecko", parentConfidence: "single-source", parentReplaySafe: true, navMethod: "convertToAssets" } },
    },
    {
      title: "prices syzUSD from its Plasma vault NAV and a fresh single-source yzUSD parent without upgrading trust",
      child: "syzusd-yuzu", parent: "yzusd-yuzu", parentPrice: 0.9985,
      parentSource: "coingecko", parentConfidence: "single-source", word: 1_090_290_000_000_000_000n,
      checksObservedAt: true,
      expected: { price: expect.closeTo(1.09029 * 0.9985, 8), source: "coingecko", confidence: "single-source",
        metadata: { parentConfidence: "single-source", parentReplaySafe: true } },
    },
    {
      title: "prices sYUSD before GT hardening from a fresh replay-safe single-source YUSD parent",
      child: "syusd-aegis", parent: "yusd-aegis", parentPrice: 0.99896,
      parentSource: "coingecko", parentConfidence: "single-source", word: 1_044_572_348_140_406_493n,
      rpc: ["ethereum", "0xfe0ccc9942e98c963fe6b4e5194eb6e3baa4cb64", /^0x07a2d13a/],
      expected: { price: expect.closeTo(1.043486, 6), source: "coingecko", confidence: "single-source",
        metadata: { parentSource: "coingecko", parentConfidence: "single-source", parentReplaySafe: true } },
    },
    {
      title: "prices Aave sGHO from the registry vault previewRedeem() x tracked GHO price",
      child: "sgho-aave", parent: "gho-aave", parentPrice: 0.9997, supply: 4_000_000,
      parentSource: "coingecko+pyth", word: 1_000_000_000_000_000_000n,
      rpc: ["ethereum", "0xe1753f2e00940cc31213dd92013cf019dfe4ca1d", /^0x4cdad506/],
      expected: { price: 0.9997, ...REDEEMED, metadata: { navMethod: "previewRedeem" } },
    },
    {
      title: "prices GAIB sAID from its registry ERC-4626 vault x tracked AID price",
      child: "said-gaib", parent: "aid-gaib", parentPrice: 1, parentSource: "coingecko+defillama-list", word: aidVaultWord,
      rpc: ["ethereum", "0xb3b3c527ba57cd61648e2ec2f5e006a0b390a9f8", /^0x07a2d13a/],
      expected: { price: 1.0592, ...REDEEMED },
    },
    {
      title: "allows sAID to use a fresh high-confidence non-replay-safe AID parent in the same run",
      child: "said-gaib", parent: "aid-gaib", parentPrice: 0.9998, word: aidVaultWord,
      parentSource: "alchemy-address+coingecko+moralis-address", parentMode: "local_fetch", parentSyncAgeSec: 30,
      oneCall: true,
      expected: { price: 1.05898816, ...REDEEMED, metadata: { parentReplaySafe: false } },
    },
    {
      title: "allows sAID to use a fresh replay-safe single-source AID parent",
      child: "said-gaib", parent: "aid-gaib", parentPrice: 0.998441, word: aidVaultWord,
      parentSource: "coingecko", parentConfidence: "single-source", parentSyncAgeSec: 30,
      oneCall: true,
      expected: { price: 1.0575487072, source: "coingecko", confidence: "single-source", metadata: { parentReplaySafe: true } },
    },
  ] as const)("$title", async (row) => {
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(typeof row.word === "bigint" ? `0x${encodeUint256(row.word)}` : row.word);
    const nowSec = currentTimeSec();
    const observedAt = nowSec - 60;
    const overrides = await fetchLiveOverrides([
      row.supply === undefined ? unpricedChild(row.child) : asset(row.child, { circulating: { peggedUSD: row.supply } }),
      freshParent(row.parent, row.parentPrice, row.parentSource, {
        nowSec,
        ...(row.parentConfidence !== undefined ? { priceConfidence: row.parentConfidence } : {}),
        ...(row.checksObservedAt ? { priceObservedAt: observedAt, priceUpdatedAt: observedAt } : {}),
        ...(row.parentMode !== undefined ? { priceObservedAtMode: row.parentMode } : {}),
        ...(row.parentSyncAgeSec !== undefined ? { priceSyncedAt: nowSec - row.parentSyncAgeSec } : {}),
      }),
    ]);

    if (row.rpc) {
      const [chain, address, calldata] = row.rpc;
      expectVaultRead(address, calldata, chain);
    }
    expect(overrides.get(row.child)).toMatchObject({
      ...row.expected,
      ...(row.checksObservedAt ? { observedAt } : {}),
      metadata: { inheritedFrom: row.parent, ...row.expected.metadata },
    });
    if (row.oneCall) expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { priceSource: "coingecko", priceConfidence: "fallback" as const },
    { priceSource: "dexscreener", priceConfidence: "single-source" as const },
    { priceSource: "cached", priceConfidence: "single-source" as const },
    { priceSource: "coingecko", priceConfidence: "single-source" as const, stale: true },
  ])("keeps senpathUSD missing for an untrusted pathUSD parent (%j)", async (input) => {
    const nowSec = currentTimeSec();
    const overrides = await fetchLiveOverrides([
      unpricedChild("senpathusd-sentora"),
      freshParent("pathusd-bridge", 1, input.priceSource, {
        nowSec, priceConfidence: input.priceConfidence,
        ...(input.stale ? { priceObservedAt: nowSec - 86400, priceUpdatedAt: nowSec - 86400 } : {}),
      }),
    ]);
    expect(overrides.has("senpathusd-sentora")).toBe(false);
    expect(fetchEvmCallHexAtBlockMock).not.toHaveBeenCalled();
  });

  it("still rejects cached, stale, or low-confidence non-replay-safe AID parents for sAID", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const nowSec = currentTimeSec();
    const priceSource = "alchemy-address+coingecko+moralis-address", priceConfidence = "high" as const;
    for (const parentCase of [
      { priceSource: "cached+alchemy-address+moralis-address" },
      { priceObservedAt: nowSec - 20 * 60 },
      { priceObservedAt: nowSec - 20 * 60, priceSyncedAt: nowSec - 30 },
      { priceConfidence: "low" as const },
    ]) {
      const overrides = await fetchLiveOverrides([
        unpricedChild("said-gaib"),
        asset("aid-gaib", {
          price: 0.9998, priceObservedAtMode: "local_fetch", priceSource, priceConfidence, priceObservedAt: nowSec - 60, ...parentCase,
        }),
      ]);

      expect(overrides.has("said-gaib")).toBe(false);
    }
    expect(fetchEvmCallHexAtBlockMock).not.toHaveBeenCalled();
  });

  it.each([
    { childId: "gtusdc-gauntlet", parentId: "usdc-circle" },
    { childId: "susds-sky", parentId: "usds-sky" },
    { childId: "susde-ethena", parentId: "usde-ethena" },
  ])("keeps $childId unpriced when its parent is stale or untrusted", async ({ childId, parentId }) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nowSec = currentTimeSec();
    const parents = [
      freshParent(parentId, 1, "coingecko+pyth", { nowSec, priceConfidence: "low" }),
      freshParent(parentId, 1, "coingecko+pyth", { nowSec, observedAt: nowSec - 24 * 60 * 60 }),
    ];

    for (const parent of parents) {
      const overrides = await fetchLiveOverrides([unpricedChild(childId), parent]);
      expect(overrides.has(childId)).toBe(false);
    }

    expect(fetchEvmCallHexAtBlockMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("prices an Idle CDO senior tranche from virtualPrice() x parent USDC price", async () => {
    // virtualPrice returns 1_081_076 (= 1.081076 USDC per AA share, 6 decimals)
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(`0x${encodeUint256(1_081_076n)}`);
    const nowSec = currentTimeSec();

    const overrides = await fetchLiveOverrides([
      asset("aa-falconx-mev-capital", { circulating: { peggedUSD: 117_450_000 } }),
      freshParent("usdc-circle", 0.9999, "coingecko+pyth", { nowSec }),
    ]);

    expect(fetchEvmCallHexAtBlockMock).toHaveBeenCalledTimes(1);
    expectVaultRead("0x433d5b175148da32ffe1e1a37a939e1b7e79be4d", new RegExp("^0x9290d427000000000000000000000000c26a6fa2c37b38e549a4a1807543801db684f99c$"));

    const override = overrides.get("aa-falconx-mev-capital");
    expect(override).toMatchObject({...REDEEMED, metadata: { inheritedFrom: "usdc-circle" } });
    expect(override?.price).toBeCloseTo(1.081076 * 0.9999, 4);
  });

  it.each([
    ["zero", ZERO_WORD_HEX],
    ["out-of-bounds", `0x${encodeUint256(100_000_000n)}`],
  ])("rejects ERC-4626 NAV override when convertToAssets ratio is %s", async (_label, raw) => {
    fetchEvmCallHexAtBlockMock.mockResolvedValueOnce(raw);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nowSec = currentTimeSec();
    const stats = createAuthoritativeLivePriceOverrideStats();

    const overrides = await fetchLiveOverrides(gtusdcPair(nowSec), { stats });

    expect(overrides.has("gtusdc-gauntlet")).toBe(false);
    expect(stats.assetAttempts).toEqual([
      expect.objectContaining({ assetId: "gtusdc-gauntlet", result: "empty", rejectionClass: "vault-rate-rejected" }),
    ]);
    warnSpy.mockRestore();
  });
});
