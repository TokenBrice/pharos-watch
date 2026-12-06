import { describe, expect, it, vi } from "vitest";
import {
  adaptUsddLatestCollateral,
  matchUsddCollateralHistoryTimestamp,
  reconcileUsddItemizedCollateral,
  USDD_HISTORY_TIMEOUT_MS,
} from "../usdd-data-platform";
import {
  expectValidAdapterOutput,
  expectWarningEffect,
  expectWarnings,
  runAdapter,
  runAdapterWithFakeTimers,
  type AdapterNetworkSpec,
} from "./reserve-adapter.test-support";
import { DWELLIR_NATIVE_ENDPOINTS } from "@shared/lib/dwellir-native-endpoints";
import { createDwellirNativeCapability } from "../../../lib/dwellir-native";

const TRON_LATEST = "https://app-api.usdd.io/data-platform/latest-collateral?chain=tron";
const ETHEREUM_LATEST = "https://app-api.usdd.io/data-platform/latest-collateral?chain=ethereum";
const TRON_GRID = "https://api.trongrid.io/wallet/triggerconstantcontract";

const NOW_SEC = 1_774_281_600 + 3_600;
const historyUrl = (chain: string) =>
  `https://app-api.usdd.io/data-platform/collateral-history?chain=${chain}&startTime=${NOW_SEC * 1000 - 86_400_000}&endTime=${NOW_SEC * 1000}`;
const TRON_HISTORY = historyUrl("tron");
const ETHEREUM_HISTORY = historyUrl("ethereum");
const EMPTY_HISTORY = { code: 0, data: { items: [] } };
// Live-bucket statisticTime is the UTC+8 day start, in milliseconds.
const BUCKET_START_SEC = 1_774_281_600 - 8 * 3_600;

// Most cases exercise the single-feed behavior; clear the production
// per-chain params unless the case supplies its own aggregation list.
const runUsdd = (options: NonNullable<Parameters<typeof runAdapter>[2]>) =>
  runAdapter("usdd-data-platform", "usdd-tron-dao-reserve", {
    ...options,
    config: { params: {}, ...options.config },
  });

function collateralResponse(items: Array<{ vaultType: string; lockedValue: number }>) {
  const totalCollateralValue = items.reduce((sum, item) => sum + item.lockedValue, 0);
  return { code: 0, data: { items, totalCollateralValue, totalSupplyValue: 1_000 } };
}

const GEM_JOIN_WORD = "000000000000000000000000b50eb419ebeba06c80df5e9aaec494cef4297879";
const USDD_WORD = "000000000000000000000000e91a7411e56ce79e83570570f49b9fc35b7727c5";
const GEM_JOIN_BALANCE_RAW = 33_195_883_987_282n;

type TronCallBody = {
  contract_address?: string;
  function_selector?: string;
  parameter?: string;
};

function toWord(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function defaultPsmWords(): Record<string, string | null> {
  return {
    "gemJoin()": GEM_JOIN_WORD,
    "usdd()": USDD_WORD,
    "buyEnabled()": toWord(1n),
    "tout()": toWord(0n),
    "balanceOf(address)": toWord(GEM_JOIN_BALANCE_RAW),
  };
}

function tronNetwork(options: {
  words?: Record<string, string | null>;
  fail?: boolean;
} = {}): {
  spec: AdapterNetworkSpec;
  calls: TronCallBody[];
} {
  const calls: TronCallBody[] = [];
  const words = options.words ?? defaultPsmWords();
  return {
    spec: {
      json: {
        [TRON_LATEST]: collateralResponse([{ vaultType: "PSM-USDT-A", lockedValue: 100 }]),
        [TRON_HISTORY]: EMPTY_HISTORY,
        [TRON_GRID]: async (request: Request) => {
          if (options.fail) throw new Error("trongrid down");
          const body = await request.clone().json() as TronCallBody;
          calls.push(body);
          const word = words[body.function_selector ?? ""];
          return word == null
            ? { result: { result: false } }
            : { result: { result: true }, constant_result: [word] };
        },
      },
    },
    calls,
  };
}

describe("adaptUsddLatestCollateral", () => {
  it("maps the USDD collateral feed into detail-page reserve slices", () => {
    const result = adaptUsddLatestCollateral(
      {
        code: 0,
        data: {
          items: [
            { vaultType: "TRX-A", lockedValue: 201_173_223.24 },
            { vaultType: "TRX-B", lockedValue: 100_178_816.93 },
            { vaultType: "TRX-C", lockedValue: 108_374_409.0 },
            { vaultType: "USDT-A", lockedValue: 672_966.59 },
            { vaultType: "STRX-A", lockedValue: 18_896_312.13 },
            { vaultType: "PSM-USDT-A", lockedValue: 82_309_862.43 },
            { vaultType: "SA001-A", lockedValue: 519_698_996.0 },
          ],
        },
      },
    );

    expect(result.slices).toEqual([
      { sourceKey: "usdd-data-platform:smart-allocator", name: "Smart Allocator (stablecoin DeFi via Aave/JustLend)", pct: expect.closeTo(50.39238677823006, 8), risk: "medium" },
      { sourceKey: "usdd-data-platform:trx", name: "TRX", pct: expect.closeTo(39.72894667636699, 8), risk: "high" },
      { sourceKey: "usdd-data-platform:psm-usdt", name: "USDT (PSM vaults)", pct: expect.closeTo(7.981139958245113, 8), risk: "low", coinId: "usdt-tether", depType: "collateral" },
      { sourceKey: "usdd-data-platform:staked-trx", name: "sTRX (direct vaults)", pct: expect.closeTo(1.8322726748872153, 8), risk: "high" },
      { sourceKey: "usdd-data-platform:direct-usdt", name: "USDT (direct vaults)", pct: expect.closeTo(0.06525391227060706, 8), risk: "high", coinId: "usdt-tether", depType: "collateral" },
    ]);
    expect(result.metadata).toMatchObject({
      vaultCount: 7,
      trackedVaultCount: 6,
      freshnessMode: "unverified",
      stableVaultUsd: expect.closeTo(82_982_829.02, 2),
    });
    expect(result.metadata?.redemption).toBeUndefined();
    expectValidAdapterOutput("usdd-data-platform", result);
  });

  it("maps PSM-USDC-A vaults to canonical USDC without triggering unknown exposure", () => {
    const result = adaptUsddLatestCollateral(collateralResponse([
      { vaultType: "PSM-USDT-A", lockedValue: 35_505_369.7 },
      { vaultType: "PSM-USDC-A", lockedValue: 0.06 },
      { vaultType: "SA001-A", lockedValue: 285_509_896 },
    ]));

    expect(result.slices).toEqual([
      { sourceKey: "usdd-data-platform:smart-allocator", name: "Smart Allocator (stablecoin DeFi via Aave/JustLend)", pct: expect.closeTo((285_509_896 / 321_015_265.76) * 100, 8), risk: "medium" },
      { sourceKey: "usdd-data-platform:psm-usdt", name: "USDT (PSM vaults)", pct: expect.closeTo((35_505_369.7 / 321_015_265.76) * 100, 8), risk: "low", coinId: "usdt-tether", depType: "collateral" },
      { sourceKey: "usdd-data-platform:psm-usdc", name: "USDC (PSM vaults)", pct: expect.closeTo((0.06 / 321_015_265.76) * 100, 12), risk: "low", coinId: "usdc-circle", depType: "collateral" },
    ]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      vaultCount: 3,
      trackedVaultCount: 6,
      stableVaultUsd: expect.closeTo(35_505_369.76, 2),
      itemizedCollateralReconciled: true,
    });
    expect(result.metadata).not.toHaveProperty("unknownVaultCount");
    expect(result.metadata).not.toHaveProperty("unknownVaultTypes");
    expectValidAdapterOutput("usdd-data-platform", result);
  });

  it("preserves unknown vault types as an explicit high-risk slice and warning", () => {
    const result = adaptUsddLatestCollateral({
      code: 0,
      data: {
        items: [
          { vaultType: "SA001-A", lockedValue: 75 },
          { vaultType: "RWA-A", lockedValue: 25 },
        ],
      },
    });

    expect(result.slices).toEqual([
      { sourceKey: "usdd-data-platform:smart-allocator", name: "Smart Allocator (stablecoin DeFi via Aave/JustLend)", pct: 75, risk: "medium" },
      { sourceKey: "usdd-data-platform:unknown", name: "Unknown / unmapped collateral vaults", pct: 25, risk: "high" },
    ]);
    expectWarnings(result, ["unknown-vault-type"]);
    expectWarningEffect(result, "unknown-vault-type", "degraded");
    expect(result.metadata).toMatchObject({
      vaultCount: 2,
      trackedVaultCount: 6,
      unknownVaultCount: 1,
      unknownVaultTypes: ["RWA-A"],
      unknownExposurePct: 25,
      freshnessMode: "unverified",
      details: {
        freshnessSource: "latest-collateral",
        freshnessReason: "composition timestamp unavailable; collateral-history is not joined to this snapshot",
      },
    });
  });

  it("throws when the USDD feed reports a non-success code", () => {
    expect(() => adaptUsddLatestCollateral({ code: 500 })).toThrow("returned code");
  });

  it("keeps undated composition unverified without a source timestamp", () => {
    const result = adaptUsddLatestCollateral(
      collateralResponse([{ vaultType: "PSM-USDT-A", lockedValue: 100 }]),
    );
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.details).not.toHaveProperty("historyTimestamp");
  });
});

describe("fetchUsddDataPlatformReserves", () => {
  it("fetches current collateral and same-chain collateral-history, staying unverified without an exact match", async () => {
    const { result, network } = await runUsdd({
      config: {
        inputs: {
          primary: { kind: "http-json", url: ETHEREUM_LATEST },
        },
        params: {},
      },
      network: {
        json: {
          [ETHEREUM_LATEST]: collateralResponse([{ vaultType: "USDT-A", lockedValue: 100 }]),
          [ETHEREUM_HISTORY]: EMPTY_HISTORY,
        },
      },
      nowSec: NOW_SEC,
    });

    expect(result.slices).toEqual([
      { sourceKey: "usdd-data-platform:direct-usdt", name: "USDT (direct vaults)", pct: 100, risk: "high", coinId: "usdt-tether", depType: "collateral" },
    ]);
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(network.fetchSpy.getHistory().map(request => request.url)).toEqual([ETHEREUM_LATEST, ETHEREUM_HISTORY]);
  });

  it("fails closed when the provider drops the response status field", async () => {
    await expect(runUsdd({
      network: {
        json: {
          [TRON_LATEST]: { data: { items: [{ vaultType: "PSM-USDT-A", lockedValue: 100 }] } },
        },
      },
      nowSec: NOW_SEC,
      validate: false,
    })).rejects.toThrow("returned code");
  });
  it("fails closed when a collateral row drops lockedValue", async () => {
    await expect(runUsdd({
      network: {
        json: {
          [TRON_LATEST]: { code: 0, data: { items: [{ vaultType: "PSM-USDT-A" }] } },
        },
      },
      nowSec: NOW_SEC,
      validate: false,
    })).rejects.toThrow("collateral item 0 lockedValue");
  });

  const BSC_LATEST = "https://app-api.usdd.io/data-platform/latest-collateral?chain=bsc";
  const BSC_HISTORY = historyUrl("bsc");
  const chainFeeds = {
    [ETHEREUM_LATEST]: collateralResponse([{ vaultType: "SA001-A", lockedValue: 200 }]),
    [TRON_LATEST]: collateralResponse([
      { vaultType: "TRX-A", lockedValue: 100 },
      { vaultType: "SA001-A", lockedValue: 300 },
    ]),
    [BSC_LATEST]: collateralResponse([{ vaultType: "PSM-USDT-A", lockedValue: 50 }]),
  };
  const chainConfig = {
    inputs: { primary: { kind: "http-json" as const, url: ETHEREUM_LATEST } },
    params: { additionalCollateralUrls: [TRON_LATEST, BSC_LATEST] },
  };
  const chainRow = (collateralValue: number, statisticSec: number) => ({
    code: 0,
    data: { items: [{ collateralValue, totalSupplyValue: 1_000, statisticTime: statisticSec * 1000 }] },
  });

  it("aggregates every configured chain feed into one whole-coin book", async () => {
    const { result, network } = await runUsdd({
      config: chainConfig,
      network: {
        json: {
          ...chainFeeds,
          [ETHEREUM_HISTORY]: EMPTY_HISTORY,
          [TRON_HISTORY]: EMPTY_HISTORY,
          [BSC_HISTORY]: EMPTY_HISTORY,
        },
      },
      nowSec: NOW_SEC,
    });

    expect(result.slices).toEqual([
      { sourceKey: "usdd-data-platform:smart-allocator", name: "Smart Allocator (stablecoin DeFi via Aave/JustLend)", pct: expect.closeTo(500 / 650 * 100, 8), risk: "medium" },
      { sourceKey: "usdd-data-platform:trx", name: "TRX", pct: expect.closeTo(100 / 650 * 100, 8), risk: "high" },
      { sourceKey: "usdd-data-platform:psm-usdt", name: "USDT (PSM vaults)", pct: expect.closeTo(50 / 650 * 100, 8), risk: "low", coinId: "usdt-tether", depType: "collateral" },
    ]);
    expect(result.metadata).toMatchObject({ vaultCount: 4, freshnessMode: "unverified" });
    // Each chain is joined only to its own history; no exact match keeps the book undated.
    expect(network.fetchSpy.getHistory().map((request) => request.url).sort()).toEqual([
      ETHEREUM_LATEST, TRON_LATEST, BSC_LATEST, ETHEREUM_HISTORY, TRON_HISTORY, BSC_HISTORY,
    ].sort());
  });

  it("dates an aggregated book by its oldest chain clock", async () => {
    const { result } = await runUsdd({
      config: chainConfig,
      network: {
        json: {
          ...chainFeeds,
          [ETHEREUM_HISTORY]: chainRow(200, BUCKET_START_SEC),
          [TRON_HISTORY]: chainRow(400, BUCKET_START_SEC - 86_400),
          [BSC_HISTORY]: chainRow(50, BUCKET_START_SEC),
        },
      },
      nowSec: NOW_SEC,
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp: BUCKET_START_SEC - 86_400,
      freshnessMode: "verified",
      details: { freshnessSource: "collateral-history" },
    });
  });

  it("keeps an aggregated book unverified when one chain cannot be dated", async () => {
    const { result } = await runAdapterWithFakeTimers(() => runUsdd({
      config: chainConfig,
      network: {
        json: {
          ...chainFeeds,
          [ETHEREUM_HISTORY]: chainRow(200, BUCKET_START_SEC),
          [TRON_HISTORY]: chainRow(400, BUCKET_START_SEC),
          [BSC_HISTORY]: { status: 503, body: "upstream down" },
        },
      },
      nowSec: NOW_SEC,
    }));
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.metadata?.freshnessMode).toBe("unverified");
  });

  it("fails closed instead of publishing a surviving chain as the whole book", async () => {
    await expect(runAdapterWithFakeTimers(() => runUsdd({
      config: {
        inputs: { primary: { kind: "http-json", url: ETHEREUM_LATEST } },
        params: { additionalCollateralUrls: [TRON_LATEST, BSC_LATEST] },
      },
      network: {
        json: {
          [ETHEREUM_LATEST]: collateralResponse([{ vaultType: "SA001-A", lockedValue: 200 }]),
          [TRON_LATEST]: { status: 503, body: "upstream down" },
          [BSC_LATEST]: collateralResponse([{ vaultType: "PSM-USDT-A", lockedValue: 50 }]),
        },
      },
      nowSec: NOW_SEC,
      validate: false,
    }))).rejects.toThrow(/503/);
  });

  // A 200/{code:0} body without its collateral payload is a failed chain read,
  // not a chain holding no collateral: merging the survivors would renormalize
  // them into the whole-coin composition.
  it.each([
    { label: "no data envelope", payload: { code: 0 }, error: "collateral feed missing data" },
    { label: "a renamed data body", payload: { code: 0, data: { vaults: [], total: 50 } }, error: "collateral feed missing its collateral book" },
    { label: "a non-array items field", payload: { code: 0, data: { items: {} } }, error: /collateral feed items is not an array|data\.items/ },
  ])("fails closed when a configured chain feed carries $label", async ({ payload, error }) => {
    await expect(runUsdd({
      config: {
        inputs: { primary: { kind: "http-json", url: ETHEREUM_LATEST } },
        params: { additionalCollateralUrls: [TRON_LATEST, BSC_LATEST] },
      },
      network: {
        json: {
          [ETHEREUM_LATEST]: collateralResponse([{ vaultType: "SA001-A", lockedValue: 200 }]),
          [TRON_LATEST]: payload,
          [BSC_LATEST]: collateralResponse([{ vaultType: "PSM-USDT-A", lockedValue: 50 }]),
        },
      },
      nowSec: NOW_SEC,
      validate: false,
    })).rejects.toThrow(error);
  });
});

describe("USDD collateral-history freshness join", () => {
  const latest = {
    code: 0,
    data: {
      items: [
        { vaultType: "PSM-USDT-A", lockedValue: 1_000_000_000 },
        { vaultType: "TRX-A", lockedValue: 1_019_887_765.02 },
      ],
      totalCollateralValue: 2_019_887_765.02,
      totalSupplyValue: 1_323_474_423.1566734,
    },
  };
  const liveRow = {
    collateralValue: 2_019_887_765.02,
    totalSupplyValue: 1_323_474_423.1566734,
    statisticTime: BUCKET_START_SEC * 1000,
  };

  it("dates the snapshot by the matching row's bucket start", () => {
    expect(matchUsddCollateralHistoryTimestamp(latest, {
      code: 0,
      data: { items: [{ ...liveRow, collateralValue: 1, statisticTime: (BUCKET_START_SEC - 86_400) * 1000 }, liveRow] },
    }, NOW_SEC)).toBe(BUCKET_START_SEC);
  });

  it.each([
    ["collateral differs", { ...liveRow, collateralValue: 2_019_887_765.03 }],
    ["supply differs", { ...liveRow, totalSupplyValue: 1_323_474_423 }],
    ["statisticTime missing", { ...liveRow, statisticTime: undefined }],
    ["statisticTime in the future", { ...liveRow, statisticTime: (NOW_SEC + 60) * 1000 }],
  ])("returns null when %s", (_label, row) => {
    expect(matchUsddCollateralHistoryTimestamp(latest, { code: 0, data: { items: [row] } }, NOW_SEC)).toBeNull();
  });

  it("returns null for a non-success history payload", () => {
    expect(matchUsddCollateralHistoryTimestamp(latest, { code: 500, data: { items: [liveRow] } }, NOW_SEC)).toBeNull();
  });

  it("publishes verified freshness when the history join matches", async () => {
    const { result } = await runUsdd({
      config: { inputs: { primary: { kind: "http-json", url: ETHEREUM_LATEST } }, params: {} },
      network: { json: { [ETHEREUM_LATEST]: latest, [ETHEREUM_HISTORY]: { code: 0, data: { items: [liveRow] } } } },
      nowSec: NOW_SEC,
    });
    expect(result.metadata).toMatchObject({
      sourceTimestamp: BUCKET_START_SEC,
      freshnessMode: "verified",
      details: { freshnessSource: "collateral-history" },
    });
  });

  it("withholds the history clock and degrades a truncated itemized book", async () => {
    const truncated = { ...latest, data: { ...latest.data, items: [{ vaultType: "PSM-USDT-A", lockedValue: 100 }] } };
    const { result, network } = await runUsdd({
      config: { inputs: { primary: { kind: "http-json", url: ETHEREUM_LATEST } }, params: {} },
      network: { json: { [ETHEREUM_LATEST]: truncated, [ETHEREUM_HISTORY]: { code: 0, data: { items: [liveRow] } } } },
      nowSec: NOW_SEC,
    });
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata).toMatchObject({ itemizedCollateralUsd: 100, itemizedCollateralReconciled: false });
    expect(result.warnings).toEqual([expect.objectContaining({ code: "itemized-collateral-mismatch", effect: "degraded" })]);
    expect(network.fetchSpy.getHistory().map(request => request.url)).toEqual([ETHEREUM_LATEST]);
  });

  it("reconciles the itemized book within one cent per row", () => {
    expect(reconcileUsddItemizedCollateral(latest)?.reconciled).toBe(true);
    expect(reconcileUsddItemizedCollateral({ ...latest, data: { ...latest.data, totalCollateralValue: 2_019_887_765.05 } })?.reconciled).toBe(false);
    expect(reconcileUsddItemizedCollateral({ ...latest, data: { ...latest.data, totalCollateralValue: 0 } })).toBeNull();
  });

  it("falls back to unverified after one bounded hanging history attempt and still reads the PSM", async () => {
    const { spec } = tronNetwork();
    const reconciled = { ...latest, data: { ...latest.data } };
    // The join is one short attempt: a budget near the adapter deadline would
    // starve the PSM reads that follow it.
    expect(USDD_HISTORY_TIMEOUT_MS).toBeLessThan(9_000);
    vi.useFakeTimers();
    try {
      let settled = false;
      const outcome = runUsdd({
        network: { ...spec, json: {
          ...spec.json,
          [TRON_LATEST]: reconciled,
          [TRON_HISTORY]: (request: Request) => new Promise((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
          }),
        } },
        nowSec: NOW_SEC,
      });
      void outcome.then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(USDD_HISTORY_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const { result, network } = await outcome;
      expect(result.metadata?.sourceTimestamp).toBeUndefined();
      expect(result.metadata?.freshnessMode).toBe("unverified");
      expect(network.fetchSpy.getHistory().filter(request => request.url === TRON_HISTORY)).toHaveLength(1);
      expect(result.metadata?.redemption).toMatchObject({ capacityKind: "live-direct" });
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it("keeps unverified freshness when collateral-history fails", async () => {
    const { result } = await runAdapterWithFakeTimers(() => runUsdd({
      config: { inputs: { primary: { kind: "http-json", url: ETHEREUM_LATEST } }, params: {} },
      network: { json: { [ETHEREUM_LATEST]: latest } },
      nowSec: NOW_SEC,
      allowUnmatched: true,
    }));
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    expect(result.metadata?.freshnessMode).toBe("unverified");
  });
});

describe("fetchUsddDataPlatformReserves Tron PSM redemption telemetry", () => {
  it.each(["success", "fallback", "disabled", "pinned"] as const)(
    "keeps native PSM constant routing operation-scoped: %s", async mode => {
      const base = DWELLIR_NATIVE_ENDPOINTS.find(endpoint => endpoint.network === "tron")!.baseUrl;
      const { spec } = tronNetwork();
      const words = defaultPsmWords();
      const { result, network } = await runUsdd({
        network: { ...spec, json: { ...spec.json, [`${base}/wallet/triggerconstantcontract`]: async (request: Request) => {
          expect(request.headers.get("X-Api-Key")).toBe("native-test-key-placeholder");
          expect(request.headers.get("TRON-PRO-API-KEY")).toBeNull();
          const body = await request.clone().json() as TronCallBody;
          return mode === "fallback" ? { result: { result: false } }
            : { result: { result: true }, constant_result: [words[body.function_selector!]] };
        } } },
        ctx: {
          dwellirNative: createDwellirNativeCapability("native-test-key-placeholder",
            mode === "disabled" ? new Set(["tron"]) : undefined),
          trongridApiKey: "tron-test-key",
          ...(mode === "pinned" ? { observedBlock: { chain: "tron", number: 100, timestamp: 1000 } } : {}),
        },
        nowSec: NOW_SEC,
      });
      expect(network.fetchSpy.getHistory().filter(request => request.url.includes("/collateral-history"))).toHaveLength(1);
      const calls = network.fetchSpy.getHistory().filter(request => request.url.includes("triggerconstantcontract"));
      const nativeCalls = calls.filter(request => request.url.startsWith(base));
      const incumbentCalls = calls.filter(request => request.url === TRON_GRID);
      expect(nativeCalls).toHaveLength(mode === "success" || mode === "fallback" ? 5 : 0);
      expect(incumbentCalls).toHaveLength(mode === "fallback" || mode === "disabled" ? 5 : 0);
      expect(incumbentCalls.every(request => request.headers["tron-pro-api-key"] === "tron-test-key" &&
        !request.headers["x-api-key"])).toBe(true);
      if (mode === "pinned") expect(result.metadata?.redemption).toBeUndefined();
      else expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 33_195_883.987282, capacityKind: "live-direct" });
      for (const selector of Object.keys(words)) {
        const attempts = calls.filter(request => JSON.parse(request.body!).function_selector === selector);
        if (mode === "success" || mode === "fallback") expect(attempts[0]?.url).toBe(`${base}/wallet/triggerconstantcontract`);
      }
    },
  );

  it("publishes the GemJoin's USDT balance as live-direct PSM capacity", async () => {
    const { spec } = tronNetwork();
    const { result, network } = await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });
    expect(network.fetchSpy.getHistory().map(request => request.url)).toEqual([
      TRON_LATEST,
      TRON_HISTORY,
      ...Array(5).fill(TRON_GRID),
    ]);
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.sourceTimestamp).toBeUndefined();

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 33_195_883.987282,
      capacityKind: "live-direct",
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      holderEligibility: "any-holder",
      settlementDelaySec: 0,
      feeBps: 0,
    });
    expect(result.metadata?.redemption?.routeStatusReason).toContain("TSUYvQ5tdd3DijCD1uGunGLpftHuSZ12sQ");
    expect(result.metadata?.redemption?.sourceUrls).toEqual([
      "https://docs.usdd.io/user-guide/psm-peg-stability-module",
    ]);
    expect(result.metadata?.psmGemJoinBalanceRaw).toBe("33195883987282");
    expectValidAdapterOutput("usdd-data-platform", result);
  });

  it("reads the balance of the address the PSM itself reports as its GemJoin", async () => {
    const { spec, calls } = tronNetwork();
    await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });

    const balanceCall = calls.find((call) => call.function_selector === "balanceOf(address)");
    expect(balanceCall?.contract_address).toBe("41a614f803b6fd780986a42c78ec9c7f77e6ded13c");
    expect(balanceCall?.parameter).toBe(
      GEM_JOIN_WORD,
    );
  });

  it("converts a nonzero WAD tout into basis points", async () => {
    const { spec } = tronNetwork({
      words: { ...defaultPsmWords(), "tout()": toWord(1_000_000_000_000_000n) },
    });
    const { result } = await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });

    expect(result.metadata?.redemption).toMatchObject({ feeBps: 10 });
    expect(result.metadata).not.toHaveProperty("redemptionFeeBps");
  });

  it("reports a zero GemJoin balance as an open route with no capacity", async () => {
    const { spec } = tronNetwork({
      words: { ...defaultPsmWords(), "balanceOf(address)": toWord(0n) },
    });
    const { result } = await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });

    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "open" });
  });

  it("marks the route paused when buyGem is disabled", async () => {
    const { spec } = tronNetwork({
      words: { ...defaultPsmWords(), "buyEnabled()": toWord(0n) },
    });
    const { result } = await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 33_195_883.987282,
      routeStatus: "paused",
    });
  });

  it("withholds redemption telemetry when a read fails", async () => {
    const { spec } = tronNetwork({
      words: { ...defaultPsmWords(), "balanceOf(address)": null },
    });
    const { result } = await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });

    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.psmGemJoinBalanceRaw).toBeUndefined();
    expect(result.slices).toHaveLength(1);
  });

  it("withholds redemption telemetry when the PSM no longer points at the pinned GemJoin", async () => {
    const { spec } = tronNetwork({
      words: {
        ...defaultPsmWords(),
        "gemJoin()": "0000000000000000000000001111111111111111111111111111111111111111",
      },
    });
    const { result } = await runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    });

    expect(result.metadata?.redemption).toBeUndefined();
  });

  it("withholds redemption telemetry when the request throws", async () => {
    const { spec } = tronNetwork({ fail: true });
    const { result } = await runAdapterWithFakeTimers(() => runUsdd({
      network: spec,
      nowSec: NOW_SEC,
    }));

    expect(result.metadata?.redemption).toBeUndefined();
  });

});
